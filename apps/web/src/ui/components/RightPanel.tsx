import { Show } from 'solid-js';
import type { WorkbenchStore } from '../stores/workbench-types';
import {
  computeFrontAxleShareOrFallback,
  computeLeftSideShareOrFallback,
  computeTotalNormalLoad,
  summarizeBalanceVerdict,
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

  const balanceSummary = () => summarizeBalanceVerdict(sf(), formatSigned);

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

  const renderCornerCard = (idx: 0 | 1 | 2 | 3) => {
    const code = CORNER_NAMES[idx];
    const load = () => t.normalLoad[idx]();
    const rem = () => t.remGapMm[idx]();
    const bumpF = () => t.bumpForce[idx]();
    const delta = () => load() - levelLoadAt(idx);
    const scale = () => {
      const l = load();
      return l > 0 ? clamp(l / maxCornerLoad(), 0.02, 1) : 0;
    };
    const status = () => tireStatusText(t.tireStatusCode[idx]());
    const cardClass = () => {
      const bottomed = rem() <= 0 || bumpF() > 1;
      if (bottomed) return 'corner-card is-bottomed';
      const l = load();
      const maxL = maxCornerLoad();
      if (l >= maxL - 1e-3 && l > 0) return 'corner-card is-max';
      if (l < sumLoads() * 0.195) return 'corner-card is-low';
      return 'corner-card';
    };
    const deltaClass = () => {
      const d = delta();
      if (Math.abs(d) < 0.5) return 'corner-delta';
      return d > 0 ? 'corner-delta is-up' : 'corner-delta is-down';
    };

    return (
      <article id={`corner${code}`} class={cardClass()}>
        <div class="corner-head">
          <span class="corner-code">
            <i aria-hidden="true" />
            {code}
          </span>
          <span id={`gap${code}`} class="corner-gap">
            {rem() <= 0 || bumpF() > 1 ? `触底 ${Math.abs(rem()).toFixed(1)}mm` : `余 ${Math.round(rem())}mm`}
          </span>
        </div>
        <div class="corner-value">
          <b id={`load${code}`}>{formatLoad(load(), unit())}</b>
          <span class="corner-unit">{unit()}</span>
          <span id={`delta${code}`} class={deltaClass()}>
            {Math.abs(delta()) < 0.5 ? '±0' : `Δ${formatSignedLoad(delta(), unit())}`}
          </span>
        </div>
        <div class="corner-sub">
          <span>
            {Math.round(t.wheelSpeedKph[idx]())} km/h · {Math.round(t.brakeDiscTempC[idx]())}℃
          </span>
          <span class={status().cls ? `tire-pill ${status().cls}` : 'tire-pill'}>
            {status().label}
          </span>
        </div>
        <div class="corner-bar">
          <i id={`bar${code}`} style={{ transform: `scaleX(${scale().toFixed(3)})` }} />
        </div>
      </article>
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
        {/* ==================== STATIC SETUP FEATURES CARD ==================== */}
        <section id="garageFeatureCard" class="garage-card" aria-label="静态调校特征卡">
          <div class="garage-head">
            <span class="garage-title">静态调校特征</span>
            <span
              id="garageBalanceTag"
              class={
                balanceSummary().oversteer
                  ? 'garage-balance-tag is-oversteer'
                  : 'garage-balance-tag'
              }
            >
              {balanceSummary().text}
            </span>
          </div>

          <div class="balance-rulers">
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
            </div>

            <div class="ruler-row">
              <span class="ruler-label">前侧倾刚度</span>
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
            </div>
          </div>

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

          <KinematicsChart sweep={() => sf()?.suspKinematicsSweep ?? null} />
        </section>

        {/* ==================== LIVE ATTITUDE / RIDE HEIGHT / AERO ==================== */}
        <div class="motion-strip" aria-label="车身实时姿态">
          <div>
            <span>升沉</span>
            <div class="motion-val">
              <b id="dynHeave">{formatSigned(t.heaveMm(), 1)}</b>
              <small>mm</small>
            </div>
          </div>
          <div>
            <span>俯仰</span>
            <div class="motion-val">
              <b id="dynPitch">{formatSigned(t.pitchDeg(), 2)}</b>
              <small>°</small>
            </div>
          </div>
          <div>
            <span>侧倾</span>
            <div class="motion-val">
              <b id="dynRoll">{formatSigned(t.rollDeg(), 2)}</b>
              <small>°</small>
            </div>
          </div>
          <div>
            <span>横摆率</span>
            <div class="motion-val">
              <b id="dynYawRate">{formatSigned(t.yawRateDeg(), 1)}</b>
              <small>°/s</small>
            </div>
          </div>
        </div>

        <div class="compact-telemetry-row">
          <div class="rh-strip" aria-label="动态前后车高">
            <span>车高</span>
            <b>
              <em id="dynRhF">{t.rideHeightFrontMm().toFixed(1)}</em>/
              <em id="dynRhR">{t.rideHeightRearMm().toFixed(1)}</em>mm
            </b>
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
          </div>
        </div>

        {/* ==================== 4-CORNER WHEEL LOAD BARS ==================== */}
        <div class="corner-grid" aria-label="四角动态轮载">
          {renderCornerCard(0)}
          {renderCornerCard(1)}
          {renderCornerCard(2)}
          {renderCornerCard(3)}
        </div>

        {/* ==================== ELASTIC TRANSIENT CARD ==================== */}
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

        {/* ==================== DYNAMICS & AXLE DISTRIBUTION ==================== */}
        <div class="dynamics-strip" aria-label="车速与加速度遥测">
          <div>
            <span>车速</span>
            <b id="dynSpeedKph">{t.speedKph().toFixed(1)} km/h</b>
          </div>
          <div>
            <span>纵向 Gx</span>
            <b id="dynAccelLong">{formatSigned(t.accelLongG(), 2)} G</b>
          </div>
          <div>
            <span>侧向 Gy</span>
            <b id="dynAccelLat">{formatSigned(t.accelLatG(), 2)} G</b>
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
            <span>左 / 右</span>
            <b>
              {(leftShare() * 100).toFixed(1)}% / {((1 - leftShare()) * 100).toFixed(1)}%
            </b>
          </div>
          <div class="dist-track left-right">
            <i style={{ transform: `scaleX(${leftShare().toFixed(3)})` }} />
          </div>
        </div>

        <div class="total-strip">
          <div>
            <span>动态总法向</span>
            <b id="totalNormal">
              {formatLoad(sumLoads(), unit())} {unit()}
            </b>
          </div>
          <div>
            <span>总质量</span>
            <b>{Math.round(s.spec().dryMass + s.setup().fuelMass)} kg</b>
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
