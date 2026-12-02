import { For, Show } from 'solid-js';
import type {
  CameraMode,
  ExcitationKind,
  QualityPreset,
  Regime,
  RenderBackend,
  TireCompound,
  Venue,
} from '@fs01/protocol';
import type { LeftPanelTab, WorkbenchStore } from '../stores/workbench';
import { isTauriDesktop } from '../desktop';
import { ParamSlider } from './ParamSlider';
import { PARAM_DEFAULTS, formatSigned } from './format';

export interface LeftPanelProps {
  store: WorkbenchStore;
}

const TABS: ReadonlyArray<{ id: LeftPanelTab; btnId: string; panelId: string; label: string }> = [
  { id: 'setup', btnId: 'tabBtnSetup', panelId: 'tabSetup', label: '调校 Setup' },
  { id: 'condition', btnId: 'tabBtnCondition', panelId: 'tabCondition', label: '工况 Input' },
  { id: 'view', btnId: 'tabBtnView', panelId: 'tabView', label: '显示 View' },
];

const COMPOUNDS: ReadonlyArray<{ id: TireCompound; label: string; dot: string }> = [
  { id: 'C1', label: 'C1 硬', dot: 'is-c1' },
  { id: 'C3', label: 'C3 中', dot: 'is-c3' },
  { id: 'C5', label: 'C5 软', dot: 'is-c5' },
  { id: 'Inter', label: 'Inter', dot: 'is-inter' },
];

const ROAD_PRESETS = [
  { id: 'level', label: '水平', slope: 0, bank: 0, grip: 1.4 },
  { id: 'slope', label: '纵坡 8°', slope: 8, bank: 0, grip: 1.4 },
  { id: 'bank', label: '横坡 7°', slope: 0, bank: 7, grip: 1.4 },
  { id: 'mixed', label: '复合坡', slope: 6, bank: 5, grip: 1.4 },
  { id: 'lowGrip', label: '低附着', slope: 10, bank: 10, grip: 0.2 },
] as const;

const RIG_EXCITATIONS: ReadonlyArray<{ kind: ExcitationKind; label: string }> = [
  { kind: 'kerbStrike', label: '单侧吃路肩' },
  { kind: 'kerbSawtooth', label: '锯齿路肩' },
  { kind: 'heaveSweep', label: '升沉扫频 1-8Hz' },
  { kind: 'rollWarp', label: '反相侧倾' },
];

const IMPULSES: ReadonlyArray<{ kind: ExcitationKind; label: string }> = [
  { kind: 'impulseHeave', label: '垂向脉冲' },
  { kind: 'impulseRoll', label: '侧倾脉冲' },
  { kind: 'impulsePitch', label: '俯仰脉冲' },
];

const MANEUVERS: ReadonlyArray<{ kind: ExcitationKind; label: string }> = [
  { kind: 'launch', label: '起步加速' },
  { kind: 'heavyBrake', label: '高速重刹' },
  { kind: 'trailBrake', label: '带刹入弯' },
  { kind: 'stepSteer', label: '阶跃转向' },
  { kind: 'chicaneFlick', label: 'S 弯翻身' },
  { kind: 'exitPower', label: '出弯给油' },
];

const AERO_EXPERIMENTS: ReadonlyArray<{ kind: ExcitationKind; label: string; title: string }> = [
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
  { id: 'performance', label: 'Performance' },
  { id: 'balanced', label: 'Balanced' },
  { id: 'ultra', label: 'High' },
];

const BACKEND_OPTIONS: ReadonlyArray<{ id: RenderBackend; label: string }> = [
  { id: 'auto', label: 'Auto' },
  { id: 'webgpu', label: 'WebGPU' },
  { id: 'webgl2', label: 'WebGL2' },
];

export function LeftPanel(props: LeftPanelProps) {
  const s = props.store;
  let fileInputRef: HTMLInputElement | undefined;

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

  const handleVenue = (venue: Venue) => {
    if (venue === 'rig') {
      void s.updateCondition({ venue: 'rig', regime: 'static', speedKph: 0, speedHold: false });
    } else {
      void s.updateCondition({ venue: 'provingGround', slope: 0, bank: 0 });
    }
  };

  const handleRegime = (regime: Regime) => {
    if (regime === 'cruise') {
      const spd = s.condition().speedKph < 20 ? 240 : s.condition().speedKph;
      void s.updateCondition({ venue: 'provingGround', regime: 'cruise', speedKph: spd, targetLatG: 0 });
    } else if (regime === 'corner') {
      const spd = s.condition().speedKph < 40 ? 180 : s.condition().speedKph;
      const lat = Math.abs(s.condition().targetLatG) < 0.2 ? 1.6 : s.condition().targetLatG;
      void s.updateCondition({ venue: 'provingGround', regime: 'corner', speedKph: spd, targetLatG: lat });
    } else {
      void s.updateCondition({ regime: 'static', speedKph: 0, targetLatG: 0, speedHold: false });
    }
  };

  const activeExcitationKind = () => s.input().excitation?.kind ?? null;

  const handleImportFile = async (e: Event) => {
    const inputEl = e.currentTarget as HTMLInputElement;
    const file = inputEl.files?.[0];
    inputEl.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      await s.importSetupJson(text);
    } catch (err) {
      s.showToast(`导入失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleResetNotice = (label: string) => {
    s.showToast(`已恢复默认：${label}`);
  };

  return (
    <aside
      id="panelControls"
      class={isOpen() ? 'panel panel-left is-open' : 'panel panel-left'}
      aria-label="五层实验台配置面板"
      aria-hidden={!isOpen()}
    >
      <div class="panel-head">
        <div>
          <div class="panel-kicker">5-LAYER RIG · SETUP / INPUT / VIEW</div>
          <h2>实验台配置</h2>
        </div>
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
        {/* ==================== TAB 1: SETUP & SPEC ==================== */}
        <div
          id="tabSetup"
          role="tabpanel"
          aria-labelledby="tabBtnSetup"
          hidden={s.activeLeftTab() !== 'setup'}
        >
          <section class="panel-section">
            <div class="section-head">
              <h3>轮胎、制动与气动平衡</h3>
              <span class="section-hint">02 · AERO &amp; TIRE</span>
            </div>

            <div class="compound-row" role="group" aria-label="轮胎配方">
              <For each={COMPOUNDS}>
                {(comp) => (
                  <button
                    type="button"
                    class={
                      s.setup().tireCompound === comp.id
                        ? 'chip compound-chip is-active'
                        : 'chip compound-chip'
                    }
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

            <ParamSlider
              id="brakeBias"
              label="前轴制动分配"
              note="Brake Bias"
              value={() => s.setup().brakeBias}
              defaultValue={PARAM_DEFAULTS.brakeBias}
              min={48}
              max={68}
              step={0.5}
              format={(v) => `${v.toFixed(1)}%`}
              onInput={(v) => void s.updateSetup({ brakeBias: v })}
              onReset={() => handleResetNotice('前轴制动分配')}
            />

            <div class="split-2">
              <ParamSlider
                id="aeroLevel"
                label="翼片下压力"
                value={() => s.setup().aeroLevel}
                defaultValue={PARAM_DEFAULTS.aeroLevel}
                min={0}
                max={100}
                step={1}
                format={(v) => `${Math.round(v)}%`}
                onInput={(v) => void s.updateSetup({ aeroLevel: v })}
                onReset={() => handleResetNotice('翼片下压力')}
              />
              <ParamSlider
                id="aeroBalance"
                label="前气动平衡"
                value={() => s.setup().aeroBalance}
                defaultValue={PARAM_DEFAULTS.aeroBalance}
                min={38}
                max={52}
                step={0.5}
                format={(v) => `${v.toFixed(1)}%`}
                onInput={(v) => void s.updateSetup({ aeroBalance: v })}
                onReset={() => handleResetNotice('前气动平衡')}
              />
            </div>
          </section>

          <section class="panel-section">
            <div class="section-head">
              <h3>悬架刚度、阻尼与车高</h3>
              <span class="section-hint">02 · SUSPENSION</span>
            </div>

            <div class="split-2">
              <ParamSlider
                id="wheelRateF"
                label="前轮心率"
                value={() => s.setup().wheelRateF}
                defaultValue={PARAM_DEFAULTS.wheelRateF}
                min={50}
                max={320}
                step={1}
                format={(v) => `${Math.round(v)} N/mm`}
                onInput={(v) => void s.updateSetup({ wheelRateF: v })}
                onReset={() => handleResetNotice('前轮心率')}
              />
              <ParamSlider
                id="wheelRateR"
                label="后轮心率"
                value={() => s.setup().wheelRateR}
                defaultValue={PARAM_DEFAULTS.wheelRateR}
                min={50}
                max={320}
                step={1}
                format={(v) => `${Math.round(v)} N/mm`}
                onInput={(v) => void s.updateSetup({ wheelRateR: v })}
                onReset={() => handleResetNotice('后轮心率')}
              />
            </div>

            <div class="split-2">
              <ParamSlider
                id="dampingF"
                label="前阻尼比"
                value={() => s.setup().dampingF}
                defaultValue={PARAM_DEFAULTS.dampingF}
                min={0.05}
                max={1.2}
                step={0.01}
                format={(v) => `${v.toFixed(2)} ζ`}
                onInput={(v) => void s.updateSetup({ dampingF: v })}
                onReset={() => handleResetNotice('前阻尼比')}
              />
              <ParamSlider
                id="dampingR"
                label="后阻尼比"
                value={() => s.setup().dampingR}
                defaultValue={PARAM_DEFAULTS.dampingR}
                min={0.05}
                max={1.2}
                step={0.01}
                format={(v) => `${v.toFixed(2)} ζ`}
                onInput={(v) => void s.updateSetup({ dampingR: v })}
                onReset={() => handleResetNotice('后阻尼比')}
              />
            </div>

            <div class="split-2">
              <ParamSlider
                id="arbFront"
                label="前防倾杆"
                value={() => s.setup().arbFront}
                defaultValue={PARAM_DEFAULTS.arbFront}
                min={0}
                max={100}
                step={1}
                format={(v) => `${Math.round(v)}%`}
                onInput={(v) => void s.updateSetup({ arbFront: v })}
                onReset={() => handleResetNotice('前防倾杆')}
              />
              <ParamSlider
                id="arbRear"
                label="后防倾杆"
                value={() => s.setup().arbRear}
                defaultValue={PARAM_DEFAULTS.arbRear}
                min={0}
                max={100}
                step={1}
                format={(v) => `${Math.round(v)}%`}
                onInput={(v) => void s.updateSetup({ arbRear: v })}
                onReset={() => handleResetNotice('后防倾杆')}
              />
            </div>

            <div class="split-2">
              <ParamSlider
                id="rideHeightF"
                label="前静态车高"
                value={() => s.setup().rideHeightF}
                defaultValue={PARAM_DEFAULTS.rideHeightF}
                min={15}
                max={60}
                step={1}
                format={(v) => `${Math.round(v)} mm`}
                onInput={(v) => void s.updateSetup({ rideHeightF: v })}
                onReset={() => handleResetNotice('前静态车高')}
              />
              <ParamSlider
                id="rideHeightR"
                label="后静态车高"
                value={() => s.setup().rideHeightR}
                defaultValue={PARAM_DEFAULTS.rideHeightR}
                min={20}
                max={80}
                step={1}
                format={(v) => `${Math.round(v)} mm`}
                onInput={(v) => void s.updateSetup({ rideHeightR: v })}
                onReset={() => handleResetNotice('后静态车高')}
              />
            </div>

            <div class="split-2">
              <ParamSlider
                id="bumpStopGapF"
                label="前限位间隙"
                value={() => s.setup().bumpStopGapF}
                defaultValue={PARAM_DEFAULTS.bumpStopGapF}
                min={15}
                max={55}
                step={1}
                format={(v) => `${Math.round(v)} mm`}
                onInput={(v) => void s.updateSetup({ bumpStopGapF: v })}
                onReset={() => handleResetNotice('前限位间隙')}
              />
              <ParamSlider
                id="bumpStopGapR"
                label="后限位间隙"
                value={() => s.setup().bumpStopGapR}
                defaultValue={PARAM_DEFAULTS.bumpStopGapR}
                min={15}
                max={55}
                step={1}
                format={(v) => `${Math.round(v)} mm`}
                onInput={(v) => void s.updateSetup({ bumpStopGapR: v })}
                onReset={() => handleResetNotice('后限位间隙')}
              />
            </div>
          </section>

          <section class="panel-section">
            <div class="section-head">
              <h3>质量、载油与质心分配</h3>
              <span class="section-hint">02 · MASS &amp; CG</span>
            </div>

            <div class="split-2">
              <ParamSlider
                id="dryMass"
                label="干重"
                value={() => s.spec().dryMass}
                defaultValue={PARAM_DEFAULTS.dryMass}
                min={580}
                max={1000}
                step={1}
                format={(v) => `${Math.round(v)} kg`}
                onInput={(v) => void s.updateSpec({ dryMass: v })}
                onReset={() => handleResetNotice('干重')}
              />
              <ParamSlider
                id="fuelMass"
                label="载油量"
                value={() => s.setup().fuelMass}
                defaultValue={PARAM_DEFAULTS.fuelMass}
                min={0}
                max={110}
                step={1}
                format={(v) => `${Math.round(v)} kg`}
                onInput={(v) => void s.updateSetup({ fuelMass: v })}
                onReset={() => handleResetNotice('载油量')}
              />
            </div>

            <ParamSlider
              id="frontWeightPct"
              label="前轴静载比"
              note="CG 纵向位置"
              value={() => s.setup().frontWeightPct}
              defaultValue={PARAM_DEFAULTS.frontWeightPct}
              min={40}
              max={55}
              step={0.1}
              format={(v) => `${v.toFixed(1)}%`}
              onInput={(v) => void s.updateSetup({ frontWeightPct: v })}
              onReset={() => handleResetNotice('前轴静载比')}
            />

            <div class="split-2">
              <ParamSlider
                id="cgHeight"
                label="质心高度"
                value={() => s.setup().cgHeight}
                defaultValue={PARAM_DEFAULTS.cgHeight}
                min={0.15}
                max={0.6}
                step={0.005}
                format={(v) => `${v.toFixed(3)} m`}
                onInput={(v) => void s.updateSetup({ cgHeight: v })}
                onReset={() => handleResetNotice('质心高度')}
              />
              <ParamSlider
                id="cgLateral"
                label="质心横偏"
                value={() => s.setup().cgLateral}
                defaultValue={PARAM_DEFAULTS.cgLateral}
                min={-0.12}
                max={0.12}
                step={0.005}
                format={(v) => `${formatSigned(v, 3)} m`}
                onInput={(v) => void s.updateSetup({ cgLateral: v })}
                onReset={() => handleResetNotice('质心横偏')}
              />
            </div>
          </section>

          <section class="panel-section">
            <div class="section-head">
              <h3>底盘原型与几何规格</h3>
              <span class="section-hint">01 · SPEC</span>
            </div>

            <div class="pill-row-venue" role="group" aria-label="底盘原型预设">
              <button
                type="button"
                class={s.spec().chassisPreset === 'modern' ? 'chip is-active' : 'chip'}
                data-chassis-preset="modern"
                aria-pressed={s.spec().chassisPreset === 'modern'}
                onClick={() => void s.applyChassisPreset('modern')}
              >
                2026 新规 F1
              </button>
              <button
                type="button"
                class={s.spec().chassisPreset === 'lightweight' ? 'chip is-active' : 'chip'}
                data-chassis-preset="lightweight"
                aria-pressed={s.spec().chassisPreset === 'lightweight'}
                onClick={() => void s.applyChassisPreset('lightweight')}
              >
                轻量化短轴 F1
              </button>
            </div>

            <ParamSlider
              id="wheelbase"
              label="轴距"
              value={() => s.spec().wheelbase}
              defaultValue={PARAM_DEFAULTS.wheelbase}
              min={3.2}
              max={3.9}
              step={0.01}
              format={(v) => `${v.toFixed(3)} m`}
              onInput={(v) => void s.updateSpec({ wheelbase: v, chassisPreset: 'custom' })}
              onReset={() => handleResetNotice('轴距')}
            />

            <div class="split-2">
              <ParamSlider
                id="trackFront"
                label="前轮距"
                value={() => s.spec().trackFront}
                defaultValue={PARAM_DEFAULTS.trackFront}
                min={1.45}
                max={1.75}
                step={0.005}
                format={(v) => `${v.toFixed(3)} m`}
                onInput={(v) => void s.updateSpec({ trackFront: v, chassisPreset: 'custom' })}
                onReset={() => handleResetNotice('前轮距')}
              />
              <ParamSlider
                id="trackRear"
                label="后轮距"
                value={() => s.spec().trackRear}
                defaultValue={PARAM_DEFAULTS.trackRear}
                min={1.4}
                max={1.72}
                step={0.005}
                format={(v) => `${v.toFixed(3)} m`}
                onInput={(v) => void s.updateSpec({ trackRear: v, chassisPreset: 'custom' })}
                onReset={() => handleResetNotice('后轮距')}
              />
            </div>

            <div class="split-2">
              <ParamSlider
                id="wheelRadius"
                label="轮胎半径"
                value={() => s.spec().wheelRadius}
                defaultValue={PARAM_DEFAULTS.wheelRadius}
                min={0.31}
                max={0.39}
                step={0.005}
                format={(v) => `${v.toFixed(3)} m`}
                onInput={(v) => void s.updateSpec({ wheelRadius: v, chassisPreset: 'custom' })}
                onReset={() => handleResetNotice('轮胎半径')}
              />
              <ParamSlider
                id="inertiaScale"
                label="惯量集中系数"
                value={() => s.spec().inertiaScale}
                defaultValue={PARAM_DEFAULTS.inertiaScale}
                min={0.8}
                max={1.2}
                step={0.01}
                format={(v) => `${v.toFixed(2)}×`}
                onInput={(v) => void s.updateSpec({ inertiaScale: v })}
                onReset={() => handleResetNotice('惯量集中系数')}
              />
            </div>

            <div class="split-2">
              <ParamSlider
                id="maxDriveTorque"
                label="后轴驱动扭矩"
                value={() => s.spec().maxDriveTorque}
                defaultValue={PARAM_DEFAULTS.maxDriveTorque}
                min={2000}
                max={6000}
                step={100}
                format={(v) => `${Math.round(v)} N·m`}
                onInput={(v) => void s.updateSpec({ maxDriveTorque: v })}
                onReset={() => handleResetNotice('后轴驱动扭矩')}
              />
              <ParamSlider
                id="maxBrakeTorque"
                label="峰值制动矩"
                value={() => s.spec().maxBrakeTorque}
                defaultValue={PARAM_DEFAULTS.maxBrakeTorque}
                min={8000}
                max={22000}
                step={500}
                format={(v) => `${Math.round(v)} N·m`}
                onInput={(v) => void s.updateSpec({ maxBrakeTorque: v })}
                onReset={() => handleResetNotice('峰值制动矩')}
              />
            </div>

            <div class="split-2">
              <ParamSlider
                id="aeroRefClA"
                label="基准 ClA"
                value={() => s.spec().aeroRefClA}
                defaultValue={PARAM_DEFAULTS.aeroRefClA}
                min={1}
                max={6}
                step={0.05}
                format={(v) => `${v.toFixed(2)} m²`}
                onInput={(v) => void s.updateSpec({ aeroRefClA: v })}
                onReset={() => handleResetNotice('基准 ClA')}
              />
              <ParamSlider
                id="aeroRefCdA"
                label="基准 CdA"
                value={() => s.spec().aeroRefCdA}
                defaultValue={PARAM_DEFAULTS.aeroRefCdA}
                min={0.4}
                max={2}
                step={0.02}
                format={(v) => `${v.toFixed(2)} m²`}
                onInput={(v) => void s.updateSpec({ aeroRefCdA: v })}
                onReset={() => handleResetNotice('基准 CdA')}
              />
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
          <section class="panel-section">
            <div class="section-head">
              <h3>场地、工况与实时激励</h3>
              <span class="section-hint">04 · INPUT</span>
            </div>

            <div class="pill-row-venue" role="group" aria-label="实验场地模式">
              <button
                type="button"
                id="btnVenueRig"
                class={s.condition().venue === 'rig' ? 'chip is-active' : 'chip'}
                data-venue="rig"
                aria-pressed={s.condition().venue === 'rig'}
                onClick={() => handleVenue('rig')}
              >
                七柱倾斜台
              </button>
              <button
                type="button"
                id="btnVenuePG"
                class={s.condition().venue === 'provingGround' ? 'chip is-active' : 'chip'}
                data-venue="provingGround"
                aria-pressed={s.condition().venue === 'provingGround'}
                onClick={() => handleVenue('provingGround')}
              >
                开阔试验场
              </button>
            </div>

            <div class="pill-row-regime" role="group" aria-label="稳态工况配平">
              <button
                type="button"
                class={s.condition().regime === 'static' ? 'chip is-active' : 'chip'}
                data-regime="static"
                aria-pressed={s.condition().regime === 'static'}
                onClick={() => handleRegime('static')}
              >
                静止
              </button>
              <button
                type="button"
                class={s.condition().regime === 'cruise' ? 'chip is-active' : 'chip'}
                data-regime="cruise"
                aria-pressed={s.condition().regime === 'cruise'}
                onClick={() => handleRegime('cruise')}
              >
                直道巡航
              </button>
              <button
                type="button"
                class={s.condition().regime === 'corner' ? 'chip is-active' : 'chip'}
                data-regime="corner"
                aria-pressed={s.condition().regime === 'corner'}
                onClick={() => handleRegime('corner')}
              >
                稳态定弯
              </button>
            </div>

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
                <button
                  type="button"
                  id="btnStopLoop"
                  class="link-btn"
                  onClick={() => void s.stopExcitation()}
                >
                  停止
                </button>
              </Show>
            </div>

            <div class="group-caption">
              <span>七柱台架激励</span>
              <span class="section-hint">RIG · INPUT</span>
            </div>
            <div class="exc-grid" role="group" aria-label="七柱台路面激励">
              <For each={RIG_EXCITATIONS}>
                {(item) => (
                  <button
                    type="button"
                    class={activeExcitationKind() === item.kind ? 'btn btn-exc is-running' : 'btn btn-exc'}
                    data-excitation={item.kind}
                    onClick={() => void s.triggerExcitationPreset(item.kind)}
                  >
                    {item.label}
                  </button>
                )}
              </For>
            </div>

            <div class="sim-grid sim-grid-3">
              <For each={IMPULSES}>
                {(item) => (
                  <button
                    type="button"
                    class={activeExcitationKind() === item.kind ? 'btn btn-ghost is-running' : 'btn btn-ghost'}
                    data-impulse-kind={item.kind}
                    onClick={() => void s.triggerExcitationPreset(item.kind)}
                  >
                    {item.label}
                  </button>
                )}
              </For>
            </div>

            <div class="group-caption">
              <span>试验场机动与高速气动实验</span>
              <span class="section-hint">TRACK · MANEUVER</span>
            </div>
            <div class="maneuver-grid" role="group" aria-label="开环极限机动">
              <For each={MANEUVERS}>
                {(item) => (
                  <button
                    type="button"
                    class={
                      activeExcitationKind() === item.kind
                        ? 'btn btn-maneuver is-running'
                        : 'btn btn-maneuver'
                    }
                    data-maneuver={item.kind}
                    onClick={() => void s.triggerExcitationPreset(item.kind)}
                  >
                    {item.label}
                  </button>
                )}
              </For>
            </div>

            <div class="aero-maneuver-grid" role="group" aria-label="高速气动复合实验">
              <For each={AERO_EXPERIMENTS}>
                {(item) => (
                  <button
                    type="button"
                    class={
                      activeExcitationKind() === item.kind ? 'btn btn-aero is-running' : 'btn btn-aero'
                    }
                    data-maneuver={item.kind}
                    title={item.title}
                    onClick={() => void s.triggerExcitationPreset(item.kind)}
                  >
                    {item.label}
                  </button>
                )}
              </For>
            </div>

            <ParamSlider
              id="steerDeg"
              param="steer"
              label="前轮转角"
              note="实时输入"
              value={() => s.input().steerDeg}
              defaultValue={PARAM_DEFAULTS.steerDeg}
              min={-18}
              max={18}
              step={0.5}
              format={(v) => `${Math.abs(v) < 0.05 ? '0.0' : formatSigned(v, 1)}°`}
              extraRight={
                <label class="mini-check" title="取消勾选时松手自动回零">
                  <input
                    type="checkbox"
                    id="steerHold"
                    checked={s.input().steerHold}
                    onChange={(e) => void s.updateInput({ steerHold: e.currentTarget.checked })}
                  />
                  <span>Hold</span>
                </label>
              }
              onInput={(v) => void s.updateInput({ steerDeg: v })}
              onPointerUp={() => {
                if (!s.input().steerHold && Math.abs(s.input().steerDeg) > 1e-6) {
                  void s.updateInput({ steerDeg: 0 });
                }
              }}
              onReset={() => handleResetNotice('前轮转角')}
            />

            <div class="split-2">
              <ParamSlider
                id="throttle"
                label="油门"
                value={() => s.input().throttle}
                defaultValue={PARAM_DEFAULTS.throttle}
                min={0}
                max={1}
                step={0.01}
                isPercent
                format={(v) => `${Math.round(v * 100)}%`}
                onInput={(v) => void s.updateInput({ throttle: v })}
                onReset={() => handleResetNotice('油门')}
              />
              <ParamSlider
                id="brake"
                label="制动"
                value={() => s.input().brake}
                defaultValue={PARAM_DEFAULTS.brake}
                min={0}
                max={1}
                step={0.01}
                isPercent
                format={(v) => `${Math.round(v * 100)}%`}
                onInput={(v) => void s.updateInput({ brake: v })}
                onReset={() => handleResetNotice('制动')}
              />
            </div>
          </section>

          <section class="panel-section">
            <div class="section-head">
              <h3>车速配平与路面坡度</h3>
              <span class="section-hint">03 · CONDITION</span>
            </div>

            <ParamSlider
              id="speedKph"
              label="巡航车速"
              value={() => s.condition().speedKph}
              defaultValue={PARAM_DEFAULTS.speedKph}
              min={0}
              max={330}
              step={5}
              format={(v) => `${Math.round(v)} km/h`}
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
              onInput={(v) => {
                const nextRegime: Regime =
                  v > 0 ? (s.condition().regime === 'corner' ? 'corner' : 'cruise') : 'static';
                const nextVenue: Venue = v > 0 ? 'provingGround' : s.condition().venue;
                void s.updateCondition({
                  speedKph: v,
                  regime: nextRegime,
                  venue: nextVenue,
                  ...(v <= 0 ? { speedHold: false } : {}),
                });
              }}
              onReset={() => handleResetNotice('巡航车速')}
            />

            <ParamSlider
              id="targetLatG"
              label="定弯目标侧向 G"
              note="正右 / 负左"
              value={() => s.condition().targetLatG}
              defaultValue={PARAM_DEFAULTS.targetLatG}
              min={-4.5}
              max={4.5}
              step={0.1}
              format={(v) => `${Math.abs(v) < 0.05 ? '0.0' : formatSigned(v, 1)} G`}
              onInput={(v) => {
                const active = Math.abs(v) > 0.05;
                const nextSpeed = active && s.condition().speedKph < 40 ? 180 : s.condition().speedKph;
                void s.updateCondition({
                  targetLatG: v,
                  speedKph: nextSpeed,
                  regime: active ? 'corner' : nextSpeed > 0 ? 'cruise' : 'static',
                  venue: active ? 'provingGround' : s.condition().venue,
                });
              }}
              onReset={() => handleResetNotice('目标侧向 G')}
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
                        void s.updateCondition({
                          slope: rp.slope,
                          bank: rp.bank,
                          surfaceGrip: rp.grip,
                        })
                      }
                    >
                      {rp.label}
                    </button>
                  );
                }}
              </For>
            </div>

            <div class="split-2">
              <ParamSlider
                id="slope"
                label="纵坡角"
                value={() => s.condition().slope}
                defaultValue={PARAM_DEFAULTS.slope}
                min={-10}
                max={10}
                step={0.1}
                format={(v) => `${Math.abs(v) < 0.05 ? '0.0' : formatSigned(v, 1)}°`}
                onInput={(v) => void s.updateCondition({ slope: v })}
                onReset={() => handleResetNotice('纵坡角')}
              />
              <ParamSlider
                id="bank"
                label="横坡角"
                value={() => s.condition().bank}
                defaultValue={PARAM_DEFAULTS.bank}
                min={-10}
                max={10}
                step={0.1}
                format={(v) => `${Math.abs(v) < 0.05 ? '0.0' : formatSigned(v, 1)}°`}
                onInput={(v) => void s.updateCondition({ bank: v })}
                onReset={() => handleResetNotice('横坡角')}
              />
            </div>

            <ParamSlider
              id="surfaceGrip"
              param="friction"
              label="路面附着系数"
              note="μ"
              value={() => s.condition().surfaceGrip}
              defaultValue={PARAM_DEFAULTS.surfaceGrip}
              min={0.2}
              max={1.8}
              step={0.01}
              format={(v) => v.toFixed(2)}
              onInput={(v) => void s.updateCondition({ surfaceGrip: v })}
              onReset={() => handleResetNotice('路面附着系数')}
            />
          </section>
        </div>

        {/* ==================== TAB 3: VIEW & 3D FX ==================== */}
        <div
          id="tabView"
          role="tabpanel"
          aria-labelledby="tabBtnView"
          hidden={s.activeLeftTab() !== 'view'}
        >
          <section class="panel-section">
            <div class="section-head">
              <h3>画质预设与渲染后端</h3>
              <span class="section-hint">05 · RENDER</span>
            </div>

            <div class="pill-row-3" role="group" aria-label="画质预设">
              <For each={QUALITY_OPTIONS}>
                {(q) => (
                  <button
                    type="button"
                    class={s.view().qualityPreset === q.id ? 'chip is-active' : 'chip'}
                    data-quality-preset={q.id}
                    aria-pressed={s.view().qualityPreset === q.id}
                    onClick={() => s.setQualityPreset(q.id)}
                  >
                    {q.label}
                  </button>
                )}
              </For>
            </div>

            <div class="pill-row-3" role="group" aria-label="图形渲染后端">
              <For each={BACKEND_OPTIONS}>
                {(b) => (
                  <button
                    type="button"
                    class={s.view().renderBackend === b.id ? 'chip is-active' : 'chip'}
                    data-render-backend={b.id}
                    aria-pressed={s.view().renderBackend === b.id}
                    onClick={() => void s.setRenderBackend(b.id)}
                  >
                    {b.label}
                  </button>
                )}
              </For>
            </div>

            <div class="pill-row-3" role="group" aria-label="相机跟踪模式">
              {(
                [
                  { id: 'preset', label: '预设视角' },
                  { id: 'followOrbit', label: 'Follow Orbit' },
                  { id: 'chase', label: 'Chase' },
                ] as ReadonlyArray<{ id: CameraMode; label: string }>
              ).map((m) => (
                <button
                  type="button"
                  class={s.cameraMode() === m.id ? 'chip is-active' : 'chip'}
                  aria-pressed={s.cameraMode() === m.id}
                  onClick={() => s.selectCameraMode(m.id)}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </section>

          <section class="panel-section">
            <div class="section-head">
              <h3>次世代物理同源 3D 特效</h3>
              <span class="section-hint">05 · FX (R3-4)</span>
            </div>

            <label class="switch-row">
              <span>
                <b>制动盘热辐射</b>
                <small>热模型驱动暗红→亮橙黑体自发光</small>
              </span>
              <span class="switch">
                <input
                  type="checkbox"
                  id="showBrakeGlow"
                  checked={s.view().showBrakeGlow}
                  onChange={(e) => s.updateView({ showBrakeGlow: e.currentTarget.checked })}
                />
                <i />
              </span>
            </label>

            <label class="switch-row">
              <span>
                <b>底板擦地火花</b>
                <small>bumpStopForce &gt; 0 触发钛合金滑块火花</small>
              </span>
              <span class="switch">
                <input
                  type="checkbox"
                  id="showSparks"
                  checked={s.view().showSparks}
                  onChange={(e) => s.updateView({ showSparks: e.currentTarget.checked })}
                />
                <i />
              </span>
            </label>

            <label class="switch-row">
              <span>
                <b>动态胎印与锁死青烟</b>
                <small>轮胎 LOCK / SPIN / SLIDE 驱动胎印与青烟</small>
              </span>
              <span class="switch">
                <input
                  type="checkbox"
                  id="showTireMarks"
                  checked={s.view().showTireMarks}
                  onChange={(e) => s.updateView({ showTireMarks: e.currentTarget.checked })}
                />
                <i />
              </span>
            </label>

            <label class="switch-row">
              <span>
                <b>三维气动流线</b>
                <small>前后翼 / 扩散器 CoP 动态气流丝带</small>
              </span>
              <span class="switch">
                <input
                  type="checkbox"
                  id="showAeroFlow"
                  checked={s.view().showAeroFlow}
                  onChange={(e) => s.updateView({ showAeroFlow: e.currentTarget.checked })}
                />
                <i />
              </span>
            </label>
          </section>

          <section class="panel-section">
            <div class="section-head">
              <h3>工程矢量与剖视叠加层</h3>
              <span class="section-hint">05 · OVERLAY</span>
            </div>

            <label class="switch-row">
              <span>
                <b>车身 X-Ray 透视剖视</b>
                <small>透明车壳，检查摇臂、扭杆、减震筒与 ARB</small>
              </span>
              <span class="switch">
                <input
                  type="checkbox"
                  id="xray"
                  checked={s.view().xray}
                  onChange={(e) => s.updateView({ xray: e.currentTarget.checked })}
                />
                <i />
              </span>
            </label>

            <label class="switch-row">
              <span>
                <b>轮载法向矢量</b>
                <small>显示四角法向力箭头</small>
              </span>
              <span class="switch">
                <input
                  type="checkbox"
                  id="showLoads"
                  checked={s.view().showLoads}
                  onChange={(e) => s.updateView({ showLoads: e.currentTarget.checked })}
                />
                <i />
              </span>
            </label>

            <label class="switch-row">
              <span>
                <b>轮胎切向力矢量</b>
                <small>接地点驱动、制动与侧偏合力</small>
              </span>
              <span class="switch">
                <input
                  type="checkbox"
                  id="showTireForces"
                  checked={s.view().showTireForces}
                  onChange={(e) => s.updateView({ showTireForces: e.currentTarget.checked })}
                />
                <i />
              </span>
            </label>

            <label class="switch-row">
              <span>
                <b>气动压力中心 CoP</b>
                <small>显示下压力作用点与压力中心标注</small>
              </span>
              <span class="switch">
                <input
                  type="checkbox"
                  id="showAeroCoP"
                  checked={s.view().showAeroCoP}
                  onChange={(e) => s.updateView({ showAeroCoP: e.currentTarget.checked })}
                />
                <i />
              </span>
            </label>

            <label class="switch-row">
              <span>
                <b>质心与重力线 CG</b>
                <small>世界竖直投影线与 CG 高度标注</small>
              </span>
              <span class="switch">
                <input
                  type="checkbox"
                  id="showCG"
                  checked={s.view().showCG}
                  onChange={(e) => s.updateView({ showCG: e.currentTarget.checked })}
                />
                <i />
              </span>
            </label>

            <label class="switch-row">
              <span>
                <b>三维浮动载荷标注</b>
                <small>无模糊轻量 HUD 实时数值标签</small>
              </span>
              <span class="switch">
                <input
                  type="checkbox"
                  id="showLabels"
                  checked={s.view().showLabels}
                  onChange={(e) => s.updateView({ showLabels: e.currentTarget.checked })}
                />
                <i />
              </span>
            </label>

            <label class="switch-row">
              <span>
                <b>机构名称标注</b>
                <small>剖视时显示转向、传动与 ARB 标注</small>
              </span>
              <span class="switch">
                <input
                  type="checkbox"
                  id="showParts"
                  checked={s.view().showParts}
                  onChange={(e) => s.updateView({ showParts: e.currentTarget.checked })}
                />
                <i />
              </span>
            </label>

            <label class="switch-row">
              <span>
                <b>渲染轮胎与轮辋</b>
                <small>关闭可无遮挡观察悬架立柱与制动卡钳</small>
              </span>
              <span class="switch">
                <input
                  type="checkbox"
                  id="showTires"
                  checked={s.view().showTires}
                  onChange={(e) => s.updateView({ showTires: e.currentTarget.checked })}
                />
                <i />
              </span>
            </label>
          </section>
        </div>
      </div>

      <div class="panel-foot">
        <button
          type="button"
          id="btnResetAll"
          class="btn btn-ghost"
          onClick={() => void s.resetAllDefaults()}
        >
          恢复默认
        </button>
        <button
          type="button"
          id="btnExportJson"
          class="btn btn-ghost"
          onClick={() => s.exportSetupJson(true)}
        >
          导出 JSON
        </button>
        <button
          type="button"
          id="btnImportJson"
          class="btn btn-accent"
          onClick={() => {
            if (isTauriDesktop()) {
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
    </aside>
  );
}
