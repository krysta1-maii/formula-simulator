import { For, Show, createSignal } from 'solid-js';
import type {
  CameraMode,
  ExcitationKind,
  QualityPreset,
  Regime,
  RenderBackend,
  TireCompound,
  Venue,
} from '@fs01/protocol';
import type { LeftPanelTab, WorkbenchStore } from '../stores/workbench-types';
import {
  resolveRegimeSwitchPatch,
  resolveSpeedInputPatch,
  resolveTargetLatGInputPatch,
  resolveVenueSwitchPatch,
} from '../../domain/rules';
import {
  CHASSIS_PRESETS,
  MANEUVER_SETUP_PRESETS,
  RIG_DEFAULTS,
} from '../../domain/persistence/defaults';
import {
  LAYOUT_PANEL_WIDTH_DEFAULT,
  LAYOUT_PANEL_WIDTH_RANGE,
} from '../../domain/persistence/storage';
import {
  computeResizedPanelWidth,
  createAxisResizeDrag,
} from '../hooks/resize-drag';
import { BoundParamSlider } from './BoundParamSlider';
import { VIEW_TOGGLE_SECTIONS } from './param-metadata';

export interface LeftPanelProps {
  store: WorkbenchStore;
}

const TABS: ReadonlyArray<{ id: LeftPanelTab; btnId: string; panelId: string; label: string }> = [
  { id: 'setup', btnId: 'tabBtnSetup', panelId: 'tabSetup', label: '调校' },
  { id: 'condition', btnId: 'tabBtnCondition', panelId: 'tabCondition', label: '工况' },
  { id: 'view', btnId: 'tabBtnView', panelId: 'tabView', label: '显示' },
];

const COMPOUNDS: ReadonlyArray<{ id: TireCompound; label: string; dot: string }> = [
  { id: 'C1', label: 'C1 硬', dot: 'is-c1' },
  { id: 'C3', label: 'C3 中', dot: 'is-c3' },
  { id: 'C5', label: 'C5 软', dot: 'is-c5' },
  { id: 'Inter', label: 'Inter', dot: 'is-inter' },
];

const CHASSIS_PRESET_OPTIONS: ReadonlyArray<{ id: 'modern' | 'lightweight'; label: string }> = [
  { id: 'modern', label: '2026 新规 F1' },
  { id: 'lightweight', label: '轻量化短轴 F1' },
];

const VENUE_OPTIONS: ReadonlyArray<{ id: Venue; btnId: string; label: string }> = [
  { id: 'rig', btnId: 'btnVenueRig', label: '七柱倾斜台' },
  { id: 'provingGround', btnId: 'btnVenuePG', label: '开阔试验场' },
];

const REGIME_OPTIONS: ReadonlyArray<{ id: Regime; label: string }> = [
  { id: 'static', label: '静止' },
  { id: 'cruise', label: '直道巡航' },
  { id: 'corner', label: '稳态定弯' },
];

const ROAD_PRESETS = [
  { id: 'level', label: '水平', slope: 0, bank: 0, grip: 1.4 },
  { id: 'slope', label: '纵坡 8°', slope: 8, bank: 0, grip: 1.4 },
  { id: 'bank', label: '横坡 7°', slope: 0, bank: 7, grip: 1.4 },
  { id: 'mixed', label: '复合坡', slope: 6, bank: 5, grip: 1.4 },
  { id: 'lowGrip', label: '低附着', slope: 10, bank: 10, grip: 0.2 },
] as const;

interface ExcitationButtonItem {
  readonly kind: ExcitationKind;
  readonly label: string;
  readonly title?: string;
}

const RIG_EXCITATIONS: readonly ExcitationButtonItem[] = [
  { kind: 'kerbStrike', label: '单侧吃路肩' },
  { kind: 'kerbSawtooth', label: '锯齿路肩' },
  { kind: 'heaveSweep', label: '升沉扫频 1-8Hz' },
  { kind: 'rollWarp', label: '反相侧倾' },
];

const IMPULSES: readonly ExcitationButtonItem[] = [
  { kind: 'impulseHeave', label: '垂向脉冲' },
  { kind: 'impulseRoll', label: '侧倾脉冲' },
  { kind: 'impulsePitch', label: '俯仰脉冲' },
];

const MANEUVERS: readonly ExcitationButtonItem[] = [
  { kind: 'launch', label: '起步加速' },
  { kind: 'heavyBrake', label: '高速重刹' },
  { kind: 'trailBrake', label: '带刹入弯' },
  { kind: 'stepSteer', label: '阶跃转向' },
  { kind: 'chicaneFlick', label: 'S 弯翻身' },
  { kind: 'exitPower', label: '出弯给油' },
];

const AERO_EXPERIMENTS: readonly ExcitationButtonItem[] = [
  { kind: 'aeroHeavyBrake', label: '300→80 重刹', title: '300 km/h 高速重刹' },
  {
    kind: 'aeroHighSpeedKerb',
    label: '290 吃路肩',
    title: '临时非破坏套用高下压力预设（车高 24/38 mm、翼片 80%、气动平衡 46%），可一键还原',
  },
  { kind: 'aeroSlowSteer', label: '90 慢弯阶跃', title: '90 km/h 低速弯阶跃转向' },
  { kind: 'aeroFastSteer', label: '240 快弯阶跃', title: '240 km/h 高速弯阶跃转向' },
];

const QUALITY_OPTIONS: ReadonlyArray<{ id: QualityPreset; label: string }> = [
  { id: 'performance', label: '性能' },
  { id: 'balanced', label: '均衡' },
  { id: 'ultra', label: '高画质' },
];

const BACKEND_OPTIONS: ReadonlyArray<{ id: RenderBackend; label: string }> = [
  { id: 'auto', label: '自动' },
  { id: 'webgpu', label: 'WebGPU' },
  { id: 'webgl2', label: 'WebGL2' },
];

const CAMERA_MODE_OPTIONS: ReadonlyArray<{ id: CameraMode; label: string }> = [
  { id: 'preset', label: '预设视角' },
  { id: 'followOrbit', label: '环绕跟随' },
  { id: 'chase', label: '追尾' },
];

type ChipDataAttr =
  | 'chassisPreset'
  | 'venue'
  | 'regime'
  | 'qualityPreset'
  | 'renderBackend'
  | 'none';

type SetupIntentGroupKey = 'balance' | 'stiffness' | 'tire' | 'geometry';

const VIEW_SECTION_DESCRIPTIONS: readonly string[] = [
  '基于实时热模型、载荷与气流状态渲染物理同源视觉反馈。',
  '透明剖视与受力矢量叠加，用于检查悬架连杆与载荷分布。',
];

const VIEW_CORE_TOGGLE_IDS: ReadonlySet<string> = new Set([
  'showBrakeGlow',
  'showAeroFlow',
  'xray',
  'showLoads',
  'showTireForces',
  'showLabels',
]);

export function LeftPanel(props: LeftPanelProps) {
  const s = props.store;
  let fileInputRef: HTMLInputElement | undefined;

  const [expandedSetupGroups, setExpandedSetupGroups] = createSignal<Record<SetupIntentGroupKey, boolean>>({
    balance: false,
    stiffness: false,
    tire: false,
    geometry: false,
  });
  const [roadSecondaryOpen, setRoadSecondaryOpen] = createSignal(false);
  const [viewSecondaryOpen, setViewSecondaryOpen] = createSignal(false);
  const [presetPickerOpen, setPresetPickerOpen] = createSignal(false);

  const highDownforcePreset = MANEUVER_SETUP_PRESETS.aeroHighSpeedKerb;
  const isHighDownforceActive = () => {
    if (!highDownforcePreset) return false;
    const cur = s.setup();
    return (
      cur.rideHeightF === highDownforcePreset.rideHeightF &&
      cur.rideHeightR === highDownforcePreset.rideHeightR &&
      cur.aeroLevel === highDownforcePreset.aeroLevel &&
      cur.aeroBalance === highDownforcePreset.aeroBalance
    );
  };
  const isBaselineSetupActive = () => {
    const cur = s.setup();
    const def = RIG_DEFAULTS.setup;
    return (
      cur.rideHeightF === def.rideHeightF &&
      cur.rideHeightR === def.rideHeightR &&
      cur.aeroLevel === def.aeroLevel &&
      cur.aeroBalance === def.aeroBalance
    );
  };

  const isSetupGroupExpanded = (key: SetupIntentGroupKey) => expandedSetupGroups()[key];
  const toggleSetupGroup = (key: SetupIntentGroupKey) => {
    setExpandedSetupGroups((prev) => ({ ...prev, [key]: !prev[key] }));
  };
  const allSetupExpanded = () => {
    const g = expandedSetupGroups();
    return g.balance && g.stiffness && g.tire && g.geometry;
  };
  const toggleAllSetupGroups = () => {
    const next = !allSetupExpanded();
    setExpandedSetupGroups({
      balance: next,
      stiffness: next,
      tire: next,
      geometry: next,
    });
  };

  const resizeDrag = createAxisResizeDrag({
    axis: 'x',
    getStartValue: () => s.leftPanelWidth(),
    computeValue: (startWidth, startX, currentX) =>
      computeResizedPanelWidth(startWidth, startX, currentX, 'left-panel'),
    onUpdate: (nextWidth) => s.setLeftPanelWidth(nextWidth),
  });

  const isOpen = () =>
    s.isMobileLayout()
      ? s.mobileDrawerOpen() && s.mobileDrawerSide() === 'left'
      : s.leftPanelOpen();

  const handleTabKeyDown = (idx: number, e: KeyboardEvent) => {
    let targetIdx = -1;
    if (e.key === 'ArrowRight') targetIdx = (idx + 1) % TABS.length;
    else if (e.key === 'ArrowLeft') targetIdx = (idx - 1 + TABS.length) % TABS.length;
    else if (e.key === 'Home') targetIdx = 0;
    else if (e.key === 'End') targetIdx = TABS.length - 1;
    if (targetIdx >= 0) {
      e.preventDefault();
      const target = TABS[targetIdx]!;
      s.setActiveLeftTab(target.id);
      document.getElementById(target.btnId)?.focus();
    }
  };

  const activeExcitationKind = () => s.input().excitation?.kind ?? null;

  const handleImportFile = async (e: Event) => {
    const inputEl = e.currentTarget as HTMLInputElement;
    const file = inputEl.files?.[0];
    inputEl.value = '';
    if (!file) return;
    try {
      await s.importSetupJson(await file.text());
    } catch (err) {
      s.showToast(`导入失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  function renderChipRow<T extends string>(
    options: ReadonlyArray<{ id: T; label: string; btnId?: string }>,
    rowClass: string,
    ariaLabel: string,
    activeValue: () => string,
    onSelect: (id: T) => void,
    dataAttr: ChipDataAttr,
  ) {
    return (
      <div class={rowClass} role="group" aria-label={ariaLabel}>
        <For each={options}>
          {(opt) => (
            <button
              type="button"
              id={opt.btnId}
              class={activeValue() === opt.id ? 'chip is-active' : 'chip'}
              data-chassis-preset={dataAttr === 'chassisPreset' ? opt.id : undefined}
              data-venue={dataAttr === 'venue' ? opt.id : undefined}
              data-regime={dataAttr === 'regime' ? opt.id : undefined}
              data-quality-preset={dataAttr === 'qualityPreset' ? opt.id : undefined}
              data-render-backend={dataAttr === 'renderBackend' ? opt.id : undefined}
              aria-pressed={activeValue() === opt.id}
              onClick={() => onSelect(opt.id)}
            >
              {opt.label}
            </button>
          )}
        </For>
      </div>
    );
  }

  const renderExcitationGrid = (
    items: readonly ExcitationButtonItem[],
    gridClass: string,
    btnClass: string,
    dataAttr: 'excitation' | 'impulse' | 'maneuver',
    ariaLabel?: string,
  ) => (
    <div class={gridClass} role={ariaLabel ? 'group' : undefined} aria-label={ariaLabel}>
      <For each={items}>
        {(item) => (
          <button
            type="button"
            class={activeExcitationKind() === item.kind ? `${btnClass} is-running` : btnClass}
            data-excitation={dataAttr === 'excitation' ? item.kind : undefined}
            data-impulse-kind={dataAttr === 'impulse' ? item.kind : undefined}
            data-maneuver={dataAttr === 'maneuver' ? item.kind : undefined}
            title={item.title}
            onClick={() => void s.triggerExcitationPreset(item.kind)}
          >
            {item.label}
          </button>
        )}
      </For>
    </div>
  );

  return (
    <aside
      id="panelControls"
      class={isOpen() ? 'panel panel-left is-open' : 'panel panel-left'}
      aria-label="五层实验台配置面板"
      aria-hidden={!isOpen()}
    >
      <div class="panel-head">
        <div>
          <h2>实验台配置</h2>
        </div>
        <div class="panel-head-right">
          <button
            type="button"
            class={presetPickerOpen() ? 'guide-preset-btn is-active' : 'guide-preset-btn'}
            aria-expanded={presetPickerOpen()}
            aria-controls="leftPresetStrip"
            onClick={() => setPresetPickerOpen((prev) => !prev)}
          >
            预设
          </button>
          <button
            type="button"
            class="panel-close"
            aria-label="收起左侧配置面板"
            onClick={() => s.setLeftPanelOpen(false)}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>
      </div>

      <div
        id="leftPresetStrip"
        class={presetPickerOpen() ? 'preset-strip is-open' : 'preset-strip'}
        role="region"
        aria-label="快速底盘与调校预设"
      >
        <div class="preset-strip-row">
          <span class="preset-strip-label">底盘</span>
          <div class="preset-strip-actions" role="group" aria-label="快捷底盘原型预设">
            <button
              type="button"
              class={s.spec().chassisPreset === 'modern' ? 'chip is-active' : 'chip'}
              aria-pressed={s.spec().chassisPreset === 'modern'}
              onClick={() => void s.applyChassisPreset('modern')}
            >
              {CHASSIS_PRESETS.modern.label}
            </button>
            <button
              type="button"
              class={s.spec().chassisPreset === 'lightweight' ? 'chip is-active' : 'chip'}
              aria-pressed={s.spec().chassisPreset === 'lightweight'}
              onClick={() => void s.applyChassisPreset('lightweight')}
            >
              {CHASSIS_PRESETS.lightweight.label}
            </button>
          </div>
        </div>
        <div class="preset-strip-row">
          <span class="preset-strip-label">方案</span>
          <div class="preset-strip-actions" role="group" aria-label="快捷调校方案预设">
            <button
              type="button"
              class={isBaselineSetupActive() ? 'chip is-active' : 'chip'}
              aria-pressed={isBaselineSetupActive()}
              onClick={() => {
                void s.updateSetup({ ...RIG_DEFAULTS.setup });
                s.showToast('已套用标准均衡调校');
              }}
            >
              标准均衡
            </button>
            <button
              type="button"
              class={isHighDownforceActive() ? 'chip is-active' : 'chip'}
              aria-pressed={isHighDownforceActive()}
              title="套用高下压力预设（车高 24/38 mm、翼片 80%、气动平衡 46%）"
              onClick={() => {
                if (highDownforcePreset) {
                  void s.updateSetup({ ...highDownforcePreset });
                  s.showToast('已套用高下压力推荐调校');
                }
              }}
            >
              高下压力
            </button>
          </div>
        </div>
      </div>

      <div class="panel-tabs" role="tablist" aria-label="实验台配置分组">
        <For each={TABS}>
          {(tab, idx) => (
            <button
              type="button"
              id={tab.btnId}
              class={s.activeLeftTab() === tab.id ? 'panel-tab is-active' : 'panel-tab'}
              role="tab"
              data-panel-tab={tab.id}
              aria-controls={tab.panelId}
              aria-selected={s.activeLeftTab() === tab.id}
              tabIndex={s.activeLeftTab() === tab.id ? 0 : -1}
              onClick={() => s.setActiveLeftTab(tab.id)}
              onKeyDown={(e) => handleTabKeyDown(idx(), e)}
            >
              {tab.label}
            </button>
          )}
        </For>
      </div>

      <Show when={s.tempPreset()}>
        {(preset) => (
          <div id="presetOverrideBanner" class="preset-override-banner" role="status">
            <span id="presetOverrideText">已临时套用「{preset().label}」推荐调校</span>
            <button
              type="button"
              id="btnRestoreUserSetup"
              class="link-btn"
              onClick={() => void s.restoreTempPreset()}
            >
              还原原调校
            </button>
          </div>
        )}
      </Show>

      <div class="panel-scroll">
        {/* ==================== TAB 1: SETUP & SPEC (4 TUNING-INTENT GROUPS) ==================== */}
        <div id="tabSetup" role="tabpanel" aria-labelledby="tabBtnSetup" hidden={s.activeLeftTab() !== 'setup'}>
          <div class="intent-toolbar">
            <span class="intent-toolbar-hint">按调校意图分组 · 次要项默认折叠</span>
            <button
              type="button"
              class="intent-toggle-btn"
              aria-pressed={allSetupExpanded()}
              onClick={toggleAllSetupGroups}
            >
              {allSetupExpanded() ? '仅看核心' : '全部展开'}
            </button>
          </div>

          <section class="panel-section intent-group" data-intent-group="balance">
            <div class="section-head intent-group-head">
              <h3>平衡</h3>
              <span class="intent-group-cnt">8 项</span>
            </div>
            <p class="intent-group-desc">决定前后载荷分配、防倾刚度比与气动平衡，主导稳态转向特性。</p>

            <BoundParamSlider id="frontWeightPct" store={s} />
            <BoundParamSlider id="aeroBalance" store={s} />
            <BoundParamSlider id="aeroLevel" store={s} />
            <BoundParamSlider id="arbFront" store={s} />
            <BoundParamSlider id="arbRear" store={s} />

            <button
              type="button"
              class="intent-more-btn"
              aria-expanded={isSetupGroupExpanded('balance')}
              onClick={() => toggleSetupGroup('balance')}
            >
              <span>{isSetupGroupExpanded('balance') ? '收起次要项' : '展开其余 3 项（制动分配 / 质心位置）'}</span>
              <span class="intent-more-arrow" aria-hidden="true">
                {isSetupGroupExpanded('balance') ? '▾' : '▸'}
              </span>
            </button>
            <div class={isSetupGroupExpanded('balance') ? 'intent-secondary' : 'intent-secondary is-collapsed'}>
              <BoundParamSlider id="brakeBias" store={s} />
              <BoundParamSlider id="cgHeight" store={s} />
              <BoundParamSlider id="cgLateral" store={s} />
            </div>
          </section>

          <section class="panel-section intent-group" data-intent-group="stiffness">
            <div class="section-head intent-group-head">
              <h3>刚度与阻尼</h3>
              <span class="intent-group-cnt">8 项</span>
            </div>
            <p class="intent-group-desc">决定垂向与侧倾固有频率、阻尼衰减与悬架可用行程。</p>

            <BoundParamSlider id="wheelRateF" store={s} />
            <BoundParamSlider id="wheelRateR" store={s} />
            <BoundParamSlider id="dampingF" store={s} />
            <BoundParamSlider id="dampingR" store={s} />

            <button
              type="button"
              class="intent-more-btn"
              aria-expanded={isSetupGroupExpanded('stiffness')}
              onClick={() => toggleSetupGroup('stiffness')}
            >
              <span>{isSetupGroupExpanded('stiffness') ? '收起次要项' : '展开其余 4 项（静态车高 / 限位间隙）'}</span>
              <span class="intent-more-arrow" aria-hidden="true">
                {isSetupGroupExpanded('stiffness') ? '▾' : '▸'}
              </span>
            </button>
            <div class={isSetupGroupExpanded('stiffness') ? 'intent-secondary' : 'intent-secondary is-collapsed'}>
              <BoundParamSlider id="rideHeightF" store={s} />
              <BoundParamSlider id="rideHeightR" store={s} />
              <BoundParamSlider id="bumpStopGapF" store={s} />
              <BoundParamSlider id="bumpStopGapR" store={s} />
            </div>
          </section>

          <section class="panel-section intent-group" data-intent-group="tire">
            <div class="section-head intent-group-head">
              <h3>轮胎</h3>
              <span class="intent-group-cnt">2 项</span>
            </div>
            <p class="intent-group-desc">选择轮胎配方附着特性与滚动半径，决定抓地力上限。</p>

            <div class="compound-row" role="group" aria-label="轮胎配方">
              <For each={COMPOUNDS}>
                {(comp) => (
                  <button
                    type="button"
                    class={s.setup().tireCompound === comp.id ? 'chip compound-chip is-active' : 'chip compound-chip'}
                    data-compound={comp.id}
                    aria-pressed={s.setup().tireCompound === comp.id}
                    onClick={() => void s.updateSetup({ tireCompound: comp.id })}
                  >
                    <i class={`comp-dot ${comp.dot}`} aria-hidden="true" />
                    {comp.label}
                  </button>
                )}
              </For>
            </div>

            <button
              type="button"
              class="intent-more-btn"
              aria-expanded={isSetupGroupExpanded('tire')}
              onClick={() => toggleSetupGroup('tire')}
            >
              <span>{isSetupGroupExpanded('tire') ? '收起次要项' : '展开其余 1 项（轮胎半径）'}</span>
              <span class="intent-more-arrow" aria-hidden="true">
                {isSetupGroupExpanded('tire') ? '▾' : '▸'}
              </span>
            </button>
            <div class={isSetupGroupExpanded('tire') ? 'intent-secondary' : 'intent-secondary is-collapsed'}>
              <BoundParamSlider id="wheelRadius" store={s} />
            </div>
          </section>

          <section class="panel-section intent-group" data-intent-group="geometry">
            <div class="section-head intent-group-head">
              <h3>几何</h3>
              <span class="intent-group-cnt">11 项</span>
            </div>
            <p class="intent-group-desc">底盘原型规格、质量载油、轮距轴距与动力/气动基准面。</p>

            {renderChipRow(
              CHASSIS_PRESET_OPTIONS,
              'pill-row-venue',
              '底盘原型预设',
              () => s.spec().chassisPreset,
              (id) => void s.applyChassisPreset(id),
              'chassisPreset',
            )}

            <BoundParamSlider id="dryMass" store={s} />
            <BoundParamSlider id="fuelMass" store={s} />

            <button
              type="button"
              class="intent-more-btn"
              aria-expanded={isSetupGroupExpanded('geometry')}
              onClick={() => toggleSetupGroup('geometry')}
            >
              <span>
                {isSetupGroupExpanded('geometry')
                  ? '收起次要项'
                  : '展开其余 8 项（轴距 / 轮距 / 惯量 / 动力与气动基准）'}
              </span>
              <span class="intent-more-arrow" aria-hidden="true">
                {isSetupGroupExpanded('geometry') ? '▾' : '▸'}
              </span>
            </button>
            <div class={isSetupGroupExpanded('geometry') ? 'intent-secondary' : 'intent-secondary is-collapsed'}>
              <BoundParamSlider id="wheelbase" store={s} />
              <BoundParamSlider id="trackFront" store={s} />
              <BoundParamSlider id="trackRear" store={s} />
              <BoundParamSlider id="inertiaScale" store={s} />
              <BoundParamSlider id="maxDriveTorque" store={s} />
              <BoundParamSlider id="maxBrakeTorque" store={s} />
              <BoundParamSlider id="aeroRefClA" store={s} />
              <BoundParamSlider id="aeroRefCdA" store={s} />
            </div>

            <p class="inline-note">
              <i class="note-dot" aria-hidden="true" />
              <span>点击任意参数数值可直接键入精调，双击滑块轨道可单项恢复默认值。</span>
            </p>
          </section>
        </div>

        {/* ==================== TAB 2: CONDITION & INPUT ==================== */}
        <div
          id="tabCondition"
          role="tabpanel"
          aria-labelledby="tabBtnCondition"
          hidden={s.activeLeftTab() !== 'condition'}
        >
          <section class="panel-section intent-group">
            <div class="section-head intent-group-head">
              <h3>场地与标准激励</h3>
              <span class="intent-group-cnt">核心</span>
            </div>
            <p class="intent-group-desc">切换台架或开阔试验场，触发标准路面激励与开环极限机动。</p>

            {renderChipRow(
              VENUE_OPTIONS,
              'pill-row-venue',
              '实验场地模式',
              () => s.condition().venue,
              (id) => void s.updateCondition(resolveVenueSwitchPatch(id)),
              'venue',
            )}

            {renderChipRow(
              REGIME_OPTIONS,
              'pill-row-regime',
              '稳态工况配平',
              () => s.condition().regime,
              (id) => void s.updateCondition(resolveRegimeSwitchPatch(id, s.condition())),
              'regime',
            )}

            <div class="loop-bar">
              <label class="mini-check">
                <input
                  type="checkbox"
                  id="excitationLoop"
                  checked={s.input().excitationLoop}
                  onChange={(e) => void s.updateInput({ excitationLoop: e.currentTarget.checked })}
                />
                <span>循环工况</span>
              </label>
              <span
                class={s.input().excitation ? 'loop-status is-active' : 'loop-status'}
                id="excitationLoopStatus"
              >
                {s.input().excitation
                  ? `${s.input().excitation!.kind}${s.input().excitation!.loop ? ' · 循环中' : ''}`
                  : s.input().excitationLoop
                    ? '已启用 · 点击触发'
                    : '单次触发'}
              </span>
              <Show when={s.input().excitation !== null}>
                <button type="button" id="btnStopLoop" class="link-btn" onClick={() => void s.stopExcitation()}>
                  停止
                </button>
              </Show>
            </div>

            <div class="group-caption">
              <span>七柱台架激励</span>
            </div>
            {renderExcitationGrid(RIG_EXCITATIONS, 'exc-grid', 'btn btn-exc', 'excitation', '七柱台路面激励')}
            {renderExcitationGrid(IMPULSES, 'sim-grid sim-grid-3', 'btn btn-ghost', 'impulse')}

            <div class="group-caption">
              <span>试验场机动与高速气动实验</span>
            </div>
            {renderExcitationGrid(MANEUVERS, 'maneuver-grid', 'btn btn-maneuver', 'maneuver', '开环极限机动')}
            {renderExcitationGrid(AERO_EXPERIMENTS, 'aero-maneuver-grid', 'btn btn-aero', 'maneuver', '高速气动复合实验')}
          </section>

          <section class="panel-section intent-group">
            <div class="section-head intent-group-head">
              <h3>实时驾驶与路面条件</h3>
              <span class="intent-group-cnt">8 项</span>
            </div>
            <p class="intent-group-desc">实时调节转向、踏板与稳态巡航配平；展开可微调坡度与附着 μ。</p>

            <BoundParamSlider
              id="steerDeg"
              store={s}
              extraRight={
                <label class="mini-check" title="取消勾选时松手自动回零">
                  <input
                    type="checkbox"
                    id="steerHold"
                    checked={s.input().steerHold}
                    onChange={(e) => void s.updateInput({ steerHold: e.currentTarget.checked })}
                  />
                  <span>定角</span>
                </label>
              }
              onPointerUp={() => {
                if (!s.input().steerHold && Math.abs(s.input().steerDeg) > 1e-6) {
                  void s.updateInput({ steerDeg: 0 });
                }
              }}
            />

            <div class="split-2">
              <BoundParamSlider id="throttle" store={s} />
              <BoundParamSlider id="brake" store={s} />
            </div>

            <BoundParamSlider
              id="speedKph"
              store={s}
              extraRight={
                <label class="mini-check" title="后轮闭环维持车速">
                  <input
                    type="checkbox"
                    id="speedHold"
                    checked={s.condition().speedHold}
                    onChange={(e) => void s.updateCondition({ speedHold: e.currentTarget.checked })}
                  />
                  <span>定速</span>
                </label>
              }
              onInput={(v) => void s.updateCondition(resolveSpeedInputPatch(v, s.condition()))}
            />

            <BoundParamSlider
              id="targetLatG"
              store={s}
              onInput={(v) => void s.updateCondition(resolveTargetLatGInputPatch(v, s.condition()))}
            />

            <div class="preset-row" role="group" aria-label="路面坡度预设">
              <For each={ROAD_PRESETS}>
                {(rp) => {
                  const active = () =>
                    Math.abs(s.condition().slope - rp.slope) < 0.01 &&
                    Math.abs(s.condition().bank - rp.bank) < 0.01 &&
                    Math.abs(s.condition().surfaceGrip - rp.grip) < 0.01;
                  return (
                    <button
                      type="button"
                      class={active() ? 'chip is-active' : 'chip'}
                      data-road-preset={rp.id}
                      aria-pressed={active()}
                      onClick={() =>
                        void s.updateCondition({ slope: rp.slope, bank: rp.bank, surfaceGrip: rp.grip })
                      }
                    >
                      {rp.label}
                    </button>
                  );
                }}
              </For>
            </div>

            <button
              type="button"
              class="intent-more-btn"
              aria-expanded={roadSecondaryOpen()}
              onClick={() => setRoadSecondaryOpen((prev) => !prev)}
            >
              <span>{roadSecondaryOpen() ? '收起坡度与附着微调' : '展开其余 3 项（纵坡 / 横坡 / 附着 μ）'}</span>
              <span class="intent-more-arrow" aria-hidden="true">
                {roadSecondaryOpen() ? '▾' : '▸'}
              </span>
            </button>
            <div class={roadSecondaryOpen() ? 'intent-secondary' : 'intent-secondary is-collapsed'}>
              <div class="split-2">
                <BoundParamSlider id="slope" store={s} />
                <BoundParamSlider id="bank" store={s} />
              </div>
              <BoundParamSlider id="surfaceGrip" store={s} />
            </div>
          </section>
        </div>

        {/* ==================== TAB 3: VIEW & 3D FX ==================== */}
        <div id="tabView" role="tabpanel" aria-labelledby="tabBtnView" hidden={s.activeLeftTab() !== 'view'}>
          <div class="intent-toolbar">
            <span class="intent-toolbar-hint">渲染画质与工程叠加层</span>
            <button
              type="button"
              class="intent-toggle-btn"
              aria-pressed={viewSecondaryOpen()}
              onClick={() => setViewSecondaryOpen((prev) => !prev)}
            >
              {viewSecondaryOpen() ? '仅看核心' : '全部展开'}
            </button>
          </div>

          <section class="panel-section intent-group">
            <div class="section-head intent-group-head">
              <h3>画质与视角</h3>
              <span class="intent-group-cnt">3 项</span>
            </div>
            <p class="intent-group-desc">选择渲染画质档位、图形后端与相机跟踪模式。</p>

            {renderChipRow(
              QUALITY_OPTIONS,
              'pill-row-3',
              '画质预设',
              () => s.view().qualityPreset,
              (id) => s.setQualityPreset(id),
              'qualityPreset',
            )}

            {renderChipRow(
              BACKEND_OPTIONS,
              'pill-row-3',
              '图形渲染后端',
              () => s.view().renderBackend,
              (id) => void s.setRenderBackend(id),
              'renderBackend',
            )}

            {renderChipRow(
              CAMERA_MODE_OPTIONS,
              'pill-row-3',
              '相机跟踪模式',
              () => s.cameraMode(),
              (id) => s.selectCameraMode(id),
              'none',
            )}
          </section>

          <For each={VIEW_TOGGLE_SECTIONS}>
            {(section, idx) => (
              <section class="panel-section intent-group">
                <div class="section-head intent-group-head">
                  <h3>{section.title}</h3>
                  <span class="intent-group-cnt">{section.items.length} 项</span>
                </div>
                <p class="intent-group-desc">{VIEW_SECTION_DESCRIPTIONS[idx()] ?? ''}</p>

                <For each={section.items}>
                  {(item) => {
                    const isSecondaryItem = () => !VIEW_CORE_TOGGLE_IDS.has(item.id);
                    return (
                      <label
                        class={
                          isSecondaryItem() && !viewSecondaryOpen()
                            ? 'switch-row is-collapsed'
                            : 'switch-row'
                        }
                      >
                        <span>
                          <b>{item.title}</b>
                          <small>{item.desc}</small>
                        </span>
                        <span class="switch">
                          <input
                            type="checkbox"
                            id={item.id}
                            checked={s.view()[item.id]}
                            onChange={(e) => s.updateView({ [item.id]: e.currentTarget.checked })}
                          />
                          <i />
                        </span>
                      </label>
                    );
                  }}
                </For>
              </section>
            )}
          </For>
        </div>
      </div>

      <div class="panel-foot">
        <button type="button" id="btnResetAll" class="btn btn-ghost" onClick={() => void s.resetAllDefaults()}>
          恢复默认
        </button>
        <button type="button" id="btnExportJson" class="btn btn-ghost" onClick={() => s.exportSetupJson(true)}>
          导出 JSON
        </button>
        <button
          type="button"
          id="btnImportJson"
          class="btn btn-accent"
          onClick={() => {
            if (s.capabilities().nativeFileDialog) {
              void s.importSetupJsonFromNativeDialog().catch((err) => {
                s.showToast(`导入失败：${err instanceof Error ? err.message : String(err)}`);
              });
            } else {
              fileInputRef?.click();
            }
          }}
        >
          导入 JSON
        </button>
        <input
          ref={fileInputRef}
          id="setupJsonFileInput"
          type="file"
          accept=".json,application/json"
          hidden
          onChange={(e) => void handleImportFile(e)}
        />
      </div>
      <div
        class={
          resizeDrag.dragging()
            ? 'panel-resize-handle panel-resize-handle-right is-dragging'
            : 'panel-resize-handle panel-resize-handle-right'
        }
        role="separator"
        aria-orientation="vertical"
        aria-label="调整左侧配置面板宽度"
        aria-valuemin={LAYOUT_PANEL_WIDTH_RANGE[0]}
        aria-valuemax={LAYOUT_PANEL_WIDTH_RANGE[1]}
        aria-valuenow={s.leftPanelWidth()}
        data-resize-handle="left-panel"
        tabIndex={0}
        onPointerDown={resizeDrag.onPointerDown}
        onDblClick={() => s.setLeftPanelWidth(LAYOUT_PANEL_WIDTH_DEFAULT)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight') {
            e.preventDefault();
            s.setLeftPanelWidth(s.leftPanelWidth() + 16);
          } else if (e.key === 'ArrowLeft') {
            e.preventDefault();
            s.setLeftPanelWidth(s.leftPanelWidth() - 16);
          } else if (e.key === 'Home') {
            e.preventDefault();
            s.setLeftPanelWidth(LAYOUT_PANEL_WIDTH_DEFAULT);
          }
        }}
      />
    </aside>
  );
}
