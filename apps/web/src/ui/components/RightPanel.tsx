import { Show, createSignal } from 'solid-js';
import type { WorkbenchStore } from '../stores/workbench-types';
import {
  baselineDeltaTone,
  computeBaselineTotalNormalLoad,
  computeFrontAxleShareOrFallback,
  computeLeftSideShareOrFallback,
  computeTotalNormalLoad,
  formatBaselineDelta,
  formatBaselineLoadDelta,
  getBaselineCornerLoad,
} from '../../domain/rules';
import {
  LAYOUT_PANEL_WIDTH_DEFAULT,
  LAYOUT_PANEL_WIDTH_RANGE,
} from '../../domain/persistence/storage';
import {
  computeResizedPanelWidth,
  createAxisResizeDrag,
} from '../hooks/resize-drag';
import { KinematicsChart } from './KinematicsChart';
import { buildRightPanelExplanation, buildRightPanelVerdict } from './panel-readouts';
import { clamp, formatInt, formatLoad, formatSigned, formatSignedLoad, tireStatusText } from './format';

export interface RightPanelProps {
  store: WorkbenchStore;
}

const CORNER_NAMES = ['FL', 'FR', 'RL', 'RR'] as const;

export function RightPanel(props: RightPanelProps) {
  const s = props.store;
  const t = s.telemetry;

  const resizeDrag = createAxisResizeDrag({
    axis: 'x',
    getStartValue: () => s.rightPanelWidth(),
    computeValue: (startWidth, startX, currentX) =>
      computeResizedPanelWidth(startWidth, startX, currentX, 'right-panel'),
    onUpdate: (nextWidth) => s.setRightPanelWidth(nextWidth),
  });

  const isOpen = () =>
    s.isMobileLayout()
      ? s.mobileDrawerOpen() && s.mobileDrawerSide() === 'right'
      : s.rightPanelOpen();

  const unit = () => s.view().units;

  // Static features helpers (only update on BackendReady / ConfigAck, never per frame)
  const sf = () => s.staticFeatures();
  const levelLoadAt = (idx: 0 | 1 | 2 | 3) => sf()?.levelLoads?.[idx] ?? 0;

  const verdict = () => buildRightPanelVerdict(sf());
  const verdictExplanation = () => buildRightPanelExplanation(sf());
  const [explainOpen, setExplainOpen] = createSignal(false);

  // Hot 60 Hz zero-alloc helpers
  const maxCornerLoad = () =>
    Math.max(t.normalLoad[0](), t.normalLoad[1](), t.normalLoad[2](), t.normalLoad[3](), 1);

  const sumLoads = () =>
    computeTotalNormalLoad(t.normalLoad[0](), t.normalLoad[1](), t.normalLoad[2](), t.normalLoad[3]());

  const frontShare = () =>
    computeFrontAxleShareOrFallback(
      t.normalLoad[0](),
      t.normalLoad[1](),
      t.normalLoad[2](),
      t.normalLoad[3](),
    );

  const leftShare = () =>
    computeLeftSideShareOrFallback(
      t.normalLoad[0](),
      t.normalLoad[1](),
      t.normalLoad[2](),
      t.normalLoad[3](),
    );

  const deltaChipClass = (current: number, baseline: number, zeroEps?: number) => {
    const tone = baselineDeltaTone(current, baseline, zeroEps);
    if (tone === 'up') return 'delta-chip is-up';
    if (tone === 'down') return 'delta-chip is-down';
    return 'delta-chip';
  };

  const renderCornerRow = (idx: 0 | 1 | 2 | 3) => {
    const code = CORNER_NAMES[idx];
    const load = () => t.normalLoad[idx]();
    const rem = () => t.remGapMm[idx]();
    const bumpF = () => t.bumpForce[idx]();
    const delta = () => load() - levelLoadAt(idx);
    const status = () => tireStatusText(t.tireStatusCode[idx]());
    const bottomed = () => rem() <= 0 || bumpF() > 1;
    const rowClass = () => {
      if (bottomed()) return 'loads-row is-bottomed';
      const l = load();
      const maxL = maxCornerLoad();
      if (l >= maxL - 1e-3 && l > 0) return 'loads-row is-max';
      if (l < sumLoads() * 0.195) return 'loads-row is-low';
      return 'loads-row';
    };
    const deltaClass = () => {
      const d = delta();
      if (Math.abs(d) < 0.5) return 'loads-delta';
      return d > 0 ? 'loads-delta is-up' : 'loads-delta is-down';
    };

    return (
      <div id={`corner${code}`} class={rowClass()} role="row">
        <span class="loads-corner" role="cell">
          {code}
        </span>
        <span class="loads-val-cell" role="cell">
          <b id={`load${code}`} class="loads-val">
            {formatLoad(load(), unit())}
          </b>
          <Show when={s.globalBaseline()}>
            {(base) => (
              <span
                class={deltaChipClass(load(), getBaselineCornerLoad(base().scalars, idx), 0.5)}
                data-ab-delta={`load${code}`}
              >
                {formatBaselineLoadDelta(load(), getBaselineCornerLoad(base().scalars, idx), unit())}
              </span>
            )}
          </Show>
        </span>
        <span id={`delta${code}`} class={deltaClass()} role="cell">
          {Math.abs(delta()) < 0.5 ? '0' : formatSignedLoad(delta(), unit())}
        </span>
        <span
          id={`gap${code}`}
          class={bottomed() ? 'loads-gap is-bottomed' : 'loads-gap'}
          role="cell"
          title={bottomed() ? `触底 ${Math.abs(rem()).toFixed(1)} mm` : `余行程 ${Math.round(rem())} mm`}
        >
          {bottomed() ? `−${Math.abs(rem()).toFixed(0)}` : String(Math.round(rem()))}
        </span>
        <span class="loads-spd" role="cell">
          {Math.round(t.wheelSpeedKph[idx]())}
        </span>
        <span class="loads-temp" role="cell">
          {Math.round(t.brakeDiscTempC[idx]())}°
        </span>
        <span class="loads-status" role="cell">
          <span class={status().cls ? `tire-pill ${status().cls}` : 'tire-pill'}>
            {status().label}
          </span>
        </span>
      </div>
    );
  };

  const renderElasticRow = (idx: 0 | 1 | 2 | 3) => {
    const code = CORNER_NAMES[idx];
    const bumpN = () => t.bumpForce[idx]();
    return (
      <div class="elastic-row" role="row">
        <span class="el-corner">{code}</span>
        <b id={`elTb${code}`}>
          {Math.round(t.torsionTorqueNm[idx]())}N·m · {formatSigned(t.torsionTwistDeg[idx](), 1)}°
        </b>
        <b id={`elDamp${code}`}>
          {formatSignedLoad(t.springForce[idx]() + t.damperForce[idx](), unit())}{unit()} ·{' '}
          {(t.damperLenM[idx]() * 1000).toFixed(1)}mm
        </b>
        <b id={`elBump${code}`} class={bumpN() > 1 ? 'is-active-bump' : ''}>
          {formatLoad(bumpN(), unit())} {unit()}
        </b>
      </div>
    );
  };

  const arbClass = (torque: number, force: number) => {
    const active = Math.abs(torque) >= 1 || Math.abs(force) >= 15;
    if (!active) return 'elastic-arb-item';
    const pol = Math.abs(torque) >= 1e-3 ? torque : force;
    return pol > 0 ? 'elastic-arb-item is-arb-pos' : 'elastic-arb-item is-arb-neg';
  };

  return (
    <aside
      id="panelTelemetry"
      class={isOpen() ? 'panel panel-right is-open' : 'panel panel-right'}
      aria-label="实验台实时遥测与静态调校特征"
      aria-hidden={!isOpen()}
    >
      <div class="panel-head">
        <div>
          <h2>实验遥测</h2>
        </div>
        <div class="panel-head-right">
          <div class="unit-toggle" role="group" aria-label="载荷显示单位">
            <button
              type="button"
              class={unit() === 'N' ? 'is-active' : ''}
              data-units="N"
              aria-pressed={unit() === 'N'}
              onClick={() => s.updateView({ units: 'N' })}
            >
              N
            </button>
            <button
              type="button"
              class={unit() === 'kg' ? 'is-active' : ''}
              data-units="kg"
              aria-pressed={unit() === 'kg'}
              onClick={() => s.updateView({ units: 'kg' })}
            >
              kg
            </button>
          </div>
          <button
            type="button"
            class="panel-close"
            aria-label="收起右侧遥测面板"
            onClick={() => s.setRightPanelOpen(false)}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>
      </div>

      <div class="panel-scroll">
        {/* ==================== 1. ONE-LINE CONCLUSION + 3 BALANCE BARS ==================== */}
        <section id="garageFeatureCard" class="verdict-card" aria-label="平衡结论与三项比例条">
          <div class="verdict-head">
            <strong class="verdict-headline">{verdict().headline}</strong>
            {/* P4-F global A/B actions */}
            <div class="ab-baseline-actions" role="group" aria-label="全局 A/B 基准对比">
              <button
                type="button"
                id="btnGlobalBaselineLock"
                class={s.globalBaseline() ? 'ab-btn is-active' : 'ab-btn'}
                title="锁定当前静态特征与实时遥测为全局基准 A"
                aria-pressed={s.globalBaseline() !== null}
                onClick={() => s.setGlobalBaseline()}
              >
                {s.globalBaseline() ? '更新基准 A' : '锁定基准 A'}
              </button>
              <Show when={s.globalBaseline()}>
                <button
                  type="button"
                  id="btnGlobalBaselineClear"
                  class="ab-btn ab-btn-clear"
                  title="清除全局基准 A"
                  onClick={() => s.clearGlobalBaseline()}
                >
                  清除基准
                </button>
              </Show>
            </div>
          </div>
          <p
            id="garageBalanceTag"
            class={verdict().oversteer ? 'verdict-sub is-oversteer' : 'verdict-sub'}
          >
            {verdict().detail}
          </p>

          <div class="verdict-explain-wrap">
            <button
              type="button"
              class="verdict-explain-toggle"
              aria-expanded={explainOpen()}
              aria-controls="verdictExplainBody"
              onClick={() => setExplainOpen((prev) => !prev)}
            >
              <span>{explainOpen() ? '收起白话解读' : '展开白话解读'}</span>
              <span aria-hidden="true">{explainOpen() ? '▾' : '▸'}</span>
            </button>
            <p
              id="verdictExplainBody"
              class={explainOpen() ? 'verdict-explain-body' : 'verdict-explain-body is-collapsed'}
            >
              {verdictExplanation()}
            </p>
          </div>

          <div class="balance-rulers" aria-label="平衡比例指标">
            <div class="ruler-row">
              <span class="ruler-label">静载前轴比</span>
              <div class="ruler-track">
                <i
                  class="ruler-fill is-weight"
                  style={{
                    transform: `scaleX(${clamp((sf()?.frontWeightPct ?? 45.5) / 100, 0, 1).toFixed(3)})`,
                  }}
                />
                <em class="ruler-mid" />
              </div>
              <b class="ruler-val">{(sf()?.frontWeightPct ?? s.setup().frontWeightPct).toFixed(1)}%</b>
              <Show when={s.globalBaseline()}>
                {(base) => (
                  <Show when={base().staticFeatures}>
                    {(bsf) => (
                      <span
                        class={deltaChipClass(
                          sf()?.frontWeightPct ?? s.setup().frontWeightPct,
                          bsf().frontWeightPct,
                          0.05,
                        )}
                        data-ab-delta="frontWeightPct"
                      >
                        {formatBaselineDelta(
                          sf()?.frontWeightPct ?? s.setup().frontWeightPct,
                          bsf().frontWeightPct,
                          1,
                        )}
                      </span>
                    )}
                  </Show>
                )}
              </Show>
            </div>

            <div class="ruler-row">
              <span class="ruler-label">前轴刚度比</span>
              <div class="ruler-track">
                <i
                  class="ruler-fill is-roll"
                  style={{
                    transform: `scaleX(${clamp((sf()?.frontRollStiffnessPct ?? 50) / 100, 0, 1).toFixed(3)})`,
                  }}
                />
                <em class="ruler-mid" />
              </div>
              <b class="ruler-val">{(sf()?.frontRollStiffnessPct ?? 0).toFixed(1)}%</b>
              <Show when={s.globalBaseline()}>
                {(base) => (
                  <Show when={base().staticFeatures}>
                    {(bsf) => (
                      <span
                        class={deltaChipClass(
                          sf()?.frontRollStiffnessPct ?? 0,
                          bsf().frontRollStiffnessPct,
                          0.05,
                        )}
                        data-ab-delta="frontRollStiffnessPct"
                      >
                        {formatBaselineDelta(
                          sf()?.frontRollStiffnessPct ?? 0,
                          bsf().frontRollStiffnessPct,
                          1,
                        )}
                      </span>
                    )}
                  </Show>
                )}
              </Show>
            </div>

            <div class="ruler-row">
              <span class="ruler-label">气动平衡</span>
              <div class="ruler-track">
                <i
                  class="ruler-fill is-aero"
                  style={{
                    transform: `scaleX(${clamp((sf()?.aeroBalancePct ?? 44) / 100, 0, 1).toFixed(3)})`,
                  }}
                />
                <em class="ruler-mid" />
              </div>
              <b class="ruler-val">{(sf()?.aeroBalancePct ?? s.setup().aeroBalance).toFixed(1)}%</b>
              <Show when={s.globalBaseline()}>
                {(base) => (
                  <Show when={base().staticFeatures}>
                    {(bsf) => (
                      <span
                        class={deltaChipClass(
                          sf()?.aeroBalancePct ?? s.setup().aeroBalance,
                          bsf().aeroBalancePct,
                          0.05,
                        )}
                        data-ab-delta="aeroBalancePct"
                      >
                        {formatBaselineDelta(
                          sf()?.aeroBalancePct ?? s.setup().aeroBalance,
                          bsf().aeroBalancePct,
                          1,
                        )}
                      </span>
                    )}
                  </Show>
                )}
              </Show>
            </div>
          </div>

          {/* Takes over .topbar-stat (total normal load + front axle ratio) + live speed */}
          <div class="live-summary-strip" aria-label="实时总法向、前轴占比与车速">
            <div>
              <span>动态总法向</span>
              <div class="live-summary-val">
                <b id="totalNormal">
                  {formatLoad(sumLoads(), unit())} {unit()}
                </b>
                <Show when={s.globalBaseline()}>
                  {(base) => (
                    <span
                      class={deltaChipClass(
                        sumLoads(),
                        computeBaselineTotalNormalLoad(base().scalars),
                        0.5,
                      )}
                      data-ab-delta="totalNormal"
                    >
                      {formatBaselineLoadDelta(
                        sumLoads(),
                        computeBaselineTotalNormalLoad(base().scalars),
                        unit(),
                      )}
                    </span>
                  )}
                </Show>
              </div>
            </div>
            <div>
              <span>前轴占比</span>
              <b id="liveFrontShare">{(frontShare() * 100).toFixed(1)}%</b>
            </div>
            <div>
              <span>车速</span>
              <div class="live-summary-val">
                <b id="dynSpeedKph">{t.speedKph().toFixed(1)} km/h</b>
                <Show when={s.globalBaseline()}>
                  {(base) => (
                    <span
                      class={deltaChipClass(t.speedKph(), base().scalars.speedKph, 0.05)}
                      data-ab-delta="dynSpeedKph"
                    >
                      {formatBaselineDelta(t.speedKph(), base().scalars.speedKph, 1)}
                    </span>
                  )}
                </Show>
              </div>
            </div>
          </div>
        </section>

        {/* ==================== 2. COMPACT 4-CORNER LOAD TABLE (300px FIT) ==================== */}
        <section class="loads-section" aria-label="四角动态轮载表">
          <div class="loads-section-head">
            <h3>四角动态轮载</h3>
            <span class="loads-section-meta">载荷 {unit()} · 余行程 mm · 轮速 km/h</span>
          </div>

          <div class="loads-table" role="table" aria-label="FL FR RL RR 实时轮载与状态">
            <div class="loads-row loads-row-head" role="row">
              <span role="columnheader">轮</span>
              <span role="columnheader">载荷</span>
              <span role="columnheader">Δ</span>
              <span role="columnheader">余</span>
              <span role="columnheader">速</span>
              <span role="columnheader">温</span>
              <span role="columnheader">状态</span>
            </div>
            {renderCornerRow(0)}
            {renderCornerRow(1)}
            {renderCornerRow(2)}
            {renderCornerRow(3)}
          </div>
        </section>

        {/* ==================== 3. KINEMATICS CHART (DEFAULT EXPANDED, > 80px) ==================== */}
        <section class="kinematics-section" aria-label="悬架运动学曲线">
          <KinematicsChart sweep={() => sf()?.suspKinematicsSweep ?? null} />
        </section>

        {/* ==================== 4. COLLAPSIBLE DETAILS (ALL PARITY IDS ALWAYS MOUNTED) ==================== */}
        <details class="telemetry-details">
          <summary>
            <span>姿态、车高、气动与加速度</span>
            <span class="details-hint">展开</span>
          </summary>

          <div class="motion-strip" aria-label="车身实时姿态">
            <div>
              <span>升沉</span>
              <div class="motion-val">
                <b id="dynHeave">{formatSigned(t.heaveMm(), 1)}</b>
                <small>mm</small>
              </div>
              <Show when={s.globalBaseline()}>
                {(base) => (
                  <span
                    class={deltaChipClass(t.heaveMm(), base().scalars.heave, 0.05)}
                    data-ab-delta="dynHeave"
                  >
                    {formatBaselineDelta(t.heaveMm(), base().scalars.heave, 1)}
                  </span>
                )}
              </Show>
            </div>
            <div>
              <span>俯仰</span>
              <div class="motion-val">
                <b id="dynPitch">{formatSigned(t.pitchDeg(), 2)}</b>
                <small>°</small>
              </div>
              <Show when={s.globalBaseline()}>
                {(base) => (
                  <span
                    class={deltaChipClass(t.pitchDeg(), base().scalars.pitch, 0.005)}
                    data-ab-delta="dynPitch"
                  >
                    {formatBaselineDelta(t.pitchDeg(), base().scalars.pitch, 2)}
                  </span>
                )}
              </Show>
            </div>
            <div>
              <span>侧倾</span>
              <div class="motion-val">
                <b id="dynRoll">{formatSigned(t.rollDeg(), 2)}</b>
                <small>°</small>
              </div>
              <Show when={s.globalBaseline()}>
                {(base) => (
                  <span
                    class={deltaChipClass(t.rollDeg(), base().scalars.roll, 0.005)}
                    data-ab-delta="dynRoll"
                  >
                    {formatBaselineDelta(t.rollDeg(), base().scalars.roll, 2)}
                  </span>
                )}
              </Show>
            </div>
            <div>
              <span>横摆率</span>
              <div class="motion-val">
                <b id="dynYawRate">{formatSigned(t.yawRateDeg(), 1)}</b>
                <small>°/s</small>
              </div>
              <Show when={s.globalBaseline()}>
                {(base) => (
                  <span
                    class={deltaChipClass(t.yawRateDeg(), base().scalars.yawRate, 0.05)}
                    data-ab-delta="dynYawRate"
                  >
                    {formatBaselineDelta(t.yawRateDeg(), base().scalars.yawRate, 1)}
                  </span>
                )}
              </Show>
            </div>
          </div>

          <div class="compact-telemetry-row">
            <div class="rh-strip" aria-label="动态前后车高">
              <span>车高</span>
              <b>
                <em id="dynRhF">{t.rideHeightFrontMm().toFixed(1)}</em>/
                <em id="dynRhR">{t.rideHeightRearMm().toFixed(1)}</em>mm
              </b>
              <Show when={s.globalBaseline()}>
                {(base) => (
                  <span class="ab-pair-deltas">
                    <span
                      class={deltaChipClass(t.rideHeightFrontMm(), base().scalars.rhF, 0.05)}
                      data-ab-delta="dynRhF"
                    >
                      {formatBaselineDelta(t.rideHeightFrontMm(), base().scalars.rhF, 1)}
                    </span>
                    <span
                      class={deltaChipClass(t.rideHeightRearMm(), base().scalars.rhR, 0.05)}
                      data-ab-delta="dynRhR"
                    >
                      {formatBaselineDelta(t.rideHeightRearMm(), base().scalars.rhR, 1)}
                    </span>
                  </span>
                )}
              </Show>
              <Show when={t.isBottomed()}>
                <span class="rh-badge" id="bumpBadge">
                  触底
                </span>
              </Show>
            </div>
            <div class="aero-strip" aria-label="实时气动下压力与阻力">
              <span>气动</span>
              <b>
                D <em id="dynAeroDown">{formatInt(t.downforceN())}</em> · F{' '}
                <em id="dynAeroDrag">{formatInt(t.dragN())}</em>N
              </b>
              <Show when={s.globalBaseline()}>
                {(base) => (
                  <span class="ab-pair-deltas">
                    <span
                      class={deltaChipClass(t.downforceN(), base().scalars.aeroDown, 0.5)}
                      data-ab-delta="dynAeroDown"
                    >
                      {formatBaselineDelta(t.downforceN(), base().scalars.aeroDown, 0)}
                    </span>
                    <span
                      class={deltaChipClass(t.dragN(), base().scalars.aeroDrag, 0.5)}
                      data-ab-delta="dynAeroDrag"
                    >
                      {formatBaselineDelta(t.dragN(), base().scalars.aeroDrag, 0)}
                    </span>
                  </span>
                )}
              </Show>
            </div>
          </div>

          <div class="dynamics-strip" aria-label="加速度与总质量">
            <div>
              <span>纵向 Gx</span>
              <b id="dynAccelLong">{formatSigned(t.accelLongG(), 2)} G</b>
            </div>
            <div>
              <span>侧向 Gy</span>
              <b id="dynAccelLat">{formatSigned(t.accelLatG(), 2)} G</b>
            </div>
            <div>
              <span>最高盘温</span>
              <b>
                {Math.round(
                  Math.max(
                    t.brakeDiscTempC[0](),
                    t.brakeDiscTempC[1](),
                    t.brakeDiscTempC[2](),
                    t.brakeDiscTempC[3](),
                  ),
                )}
                ℃
              </b>
            </div>
          </div>

          <div class="telemetry-block" aria-label="轴荷与左右荷载比例">
            <div class="dist-head">
              <span>前轴 / 后轴</span>
              <b>
                {(frontShare() * 100).toFixed(1)}% / {((1 - frontShare()) * 100).toFixed(1)}%
              </b>
            </div>
            <div class="dist-track front-rear">
              <i style={{ transform: `scaleX(${frontShare().toFixed(3)})` }} />
            </div>

            <div class="dist-head dist-head-secondary">
              <span>左 / 右 · 总质量 {Math.round(s.spec().dryMass + s.setup().fuelMass)} kg</span>
              <b>
                {(leftShare() * 100).toFixed(1)}% / {((1 - leftShare()) * 100).toFixed(1)}%
              </b>
            </div>
            <div class="dist-track left-right">
              <i style={{ transform: `scaleX(${leftShare().toFixed(3)})` }} />
            </div>
          </div>
        </details>

        <details class="telemetry-details">
          <summary>
            <span>静态特征详表（频率 / 阻尼 / 基准载）</span>
            <span class="details-hint">展开</span>
          </summary>

          <div class="garage-stats">
            <div>
              <span>固有频 h/φ/θ</span>
              <b id="garageFreq">
                {sf()
                  ? `${sf()!.frequencies.heave.toFixed(1)}/${sf()!.frequencies.roll.toFixed(1)}/${sf()!.frequencies.pitch.toFixed(1)} Hz`
                  : '—'}
              </b>
            </div>
            <div>
              <span>阻尼 ζh (F/R)</span>
              <b id="garageDamp">
                {sf()
                  ? `${sf()!.heaveDampingRatio.toFixed(2)} (${sf()!.dampingRatio.front.toFixed(2)}/${sf()!.dampingRatio.rear.toFixed(2)})`
                  : '—'}
              </b>
            </div>
            <div>
              <span>300km/h 下压/阻</span>
              <b id="garageAero300">
                {sf()
                  ? `${(sf()!.downforceAt300N / 1000).toFixed(2)}/${(sf()!.dragAt300N / 1000).toFixed(2)} kN`
                  : '—'}
              </b>
            </div>
          </div>

          <div class="garage-stats-2">
            <div>
              <span>静态车高 F / R</span>
              <b>
                {sf()
                  ? `${sf()!.rideHeightStaticMm.front.toFixed(0)} / ${sf()!.rideHeightStaticMm.rear.toFixed(0)} mm`
                  : `${s.setup().rideHeightF} / ${s.setup().rideHeightR} mm`}
              </b>
            </div>
            <div>
              <span>限位间隙 F / R</span>
              <b>
                {sf()
                  ? `${sf()!.bumpStopGapMm.front.toFixed(0)} / ${sf()!.bumpStopGapMm.rear.toFixed(0)} mm`
                  : `${s.setup().bumpStopGapF} / ${s.setup().bumpStopGapR} mm`}
              </b>
            </div>
          </div>

          <Show when={sf()?.levelLoads?.length === 4}>
            <div class="level-loads-row" aria-label="四角水平基准载荷">
              <div>
                <span>基准 FL</span>
                <b>{formatLoad(levelLoadAt(0), unit())}</b>
              </div>
              <div>
                <span>基准 FR</span>
                <b>{formatLoad(levelLoadAt(1), unit())}</b>
              </div>
              <div>
                <span>基准 RL</span>
                <b>{formatLoad(levelLoadAt(2), unit())}</b>
              </div>
              <div>
                <span>基准 RR</span>
                <b>{formatLoad(levelLoadAt(3), unit())}</b>
              </div>
            </div>
          </Show>
        </details>

        <details class="telemetry-details">
          <summary>
            <span>弹性件与阻尼瞬态</span>
            <span class="details-hint">展开</span>
          </summary>

          <section
            id="elasticCard"
            class={t.isReplayFrame() ? 'elastic-card is-replay' : 'elastic-card'}
            aria-label="弹性件与阻尼瞬态"
          >
            <div class="elastic-head">
              <span class="garage-title">弹性件与阻尼瞬态</span>
              <span class="elastic-meta">
                转向 <b>{formatSigned(s.input().steerDeg, 1)}°</b> ·{' '}
                <em>
                  {t.isReplayFrame()
                    ? `定格 ${t.simTime().toFixed(3)}s`
                    : s.running()
                      ? '实时'
                      : `暂停 ${t.simTime().toFixed(3)}s`}
                </em>
              </span>
            </div>

            <div class="elastic-table" role="table" aria-label="四角扭杆、弹性阻尼与限位力">
              <div class="elastic-row elastic-row-head" role="row">
                <span role="columnheader">角</span>
                <span role="columnheader">扭杆 T / φ</span>
                <span role="columnheader">弹阻合力 / 减震长</span>
                <span role="columnheader">限位</span>
              </div>
              {renderElasticRow(0)}
              {renderElasticRow(1)}
              {renderElasticRow(2)}
              {renderElasticRow(3)}
            </div>

            <div class="elastic-arb-grid" aria-label="前后防倾杆瞬态">
              <div class={arbClass(t.arbTorqueFrontNm(), t.arbForce[1]())}>
                <span>前 ARB</span>
                <b id="elArbFront">
                  {formatSigned(t.arbTwistFrontDeg(), 1)}° · {formatSigned(t.arbTorqueFrontNm(), 0)} N·m ·{' '}
                  {formatSignedLoad(t.arbForce[1](), unit())} {unit()}
                </b>
              </div>
              <div class={arbClass(t.arbTorqueRearNm(), t.arbForce[3]())}>
                <span>后 ARB</span>
                <b id="elArbRear">
                  {formatSigned(t.arbTwistRearDeg(), 1)}° · {formatSigned(t.arbTorqueRearNm(), 0)} N·m ·{' '}
                  {formatSignedLoad(t.arbForce[3](), unit())} {unit()}
                </b>
              </div>
            </div>
          </section>
        </details>
      </div>
      <div
        class={
          resizeDrag.dragging()
            ? 'panel-resize-handle panel-resize-handle-left is-dragging'
            : 'panel-resize-handle panel-resize-handle-left'
        }
        role="separator"
        aria-orientation="vertical"
        aria-label="调整右侧遥测面板宽度"
        aria-valuemin={LAYOUT_PANEL_WIDTH_RANGE[0]}
        aria-valuemax={LAYOUT_PANEL_WIDTH_RANGE[1]}
        aria-valuenow={s.rightPanelWidth()}
        data-resize-handle="right-panel"
        tabIndex={0}
        onPointerDown={resizeDrag.onPointerDown}
        onDblClick={() => s.setRightPanelWidth(LAYOUT_PANEL_WIDTH_DEFAULT)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft') {
            e.preventDefault();
            s.setRightPanelWidth(s.rightPanelWidth() + 16);
          } else if (e.key === 'ArrowRight') {
            e.preventDefault();
            s.setRightPanelWidth(s.rightPanelWidth() - 16);
          } else if (e.key === 'Home') {
            e.preventDefault();
            s.setRightPanelWidth(LAYOUT_PANEL_WIDTH_DEFAULT);
          }
        }}
      />
    </aside>
  );
}
