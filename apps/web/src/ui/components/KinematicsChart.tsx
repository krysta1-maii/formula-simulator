import { Show, createEffect, createSignal, onCleanup, onMount } from 'solid-js';
import type { KinematicsSamplePoint, SuspKinematicsSweep } from '@fs01/protocol';

export type KinematicsMetric = 'motionRatio' | 'camberDeltaDeg' | 'bumpSteerDeg';

export interface KinematicsChartProps {
  sweep: () => SuspKinematicsSweep | null;
}

const METRIC_META: Record<KinematicsMetric, { label: string; unit: string; digits: number }> = {
  motionRatio: { label: '运动比 i(δ)', unit: '', digits: 2 },
  camberDeltaDeg: { label: '外倾 Δγ', unit: '°', digits: 2 },
  bumpSteerDeg: { label: '跳动转向', unit: '°', digits: 2 },
};

interface KinematicsPalette {
  readonly bg: string;
  readonly grid: string;
  readonly front: string;
  readonly rear: string;
  readonly axis: string;
  readonly legend: string;
}

const EMPTY_PALETTE: KinematicsPalette = {
  bg: '',
  grid: '',
  front: '',
  rear: '',
  axis: '',
  legend: '',
};

let cachedPalette: KinematicsPalette | null = null;

function resolveKinematicsPalette(): KinematicsPalette {
  if (cachedPalette) return cachedPalette;
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  if (!root || typeof getComputedStyle !== 'function') return EMPTY_PALETTE;

  const style = getComputedStyle(root);
  const read = (token: string) => style.getPropertyValue(token).trim();
  const resolved: KinematicsPalette = {
    bg: read('--viz-canvas-bg'),
    grid: read('--line-strong'),
    front: read('--data'),
    rear: read('--accent'),
    axis: read('--muted'),
    legend: read('--text-soft'),
  };

  if (
    resolved.bg
    && resolved.grid
    && resolved.front
    && resolved.rear
    && resolved.axis
    && resolved.legend
  ) {
    cachedPalette = resolved;
  }
  return resolved;
}

function metricValue(pt: KinematicsSamplePoint, metric: KinematicsMetric): number | null {
  if (!pt.ok) return null;
  const v = pt[metric];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function KinematicsChart(props: KinematicsChartProps) {
  const [metric, setMetric] = createSignal<KinematicsMetric>('motionRatio');
  const [open, setOpen] = createSignal(true);
  let canvasRef: HTMLCanvasElement | undefined;
  let resizeObserver: ResizeObserver | null = null;
  let disposed = false;

  const draw = () => {
    if (disposed) return;
    const canvas = canvasRef;
    const curve = props.sweep();
    if (!canvas || !curve || !curve.front?.length || !curve.rear?.length || !open()) return;

    const activeMetric = metric();
    const meta = METRIC_META[activeMetric];
    const rect = canvas.getBoundingClientRect();
    const cssW = Math.max(200, Math.round(rect.width || 298));
    const cssH = Math.max(96, Math.round(rect.height || 112));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.round(cssW * dpr);
    const targetH = Math.round(cssH * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const palette = resolveKinematicsPalette();

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.fillStyle = palette.bg;
    ctx.fillRect(0, 0, cssW, cssH);

    const padL = 36;
    const padR = 8;
    const padT = 18;
    const padB = 18;
    const plotW = cssW - padL - padR;
    const plotH = cssH - padT - padB;
    if (plotW <= 0 || plotH <= 0) {
      ctx.restore();
      return;
    }

    let vMin = Infinity;
    let vMax = -Infinity;
    for (const list of [curve.front, curve.rear]) {
      for (const pt of list) {
        if (!Number.isFinite(pt.bumpMm)) continue;
        const v = metricValue(pt, activeMetric);
        if (v !== null) {
          if (v < vMin) vMin = v;
          if (v > vMax) vMax = v;
        }
      }
    }
    if (!Number.isFinite(vMin) || !Number.isFinite(vMax)) {
      vMin = activeMetric === 'motionRatio' ? 0.5 : -1.0;
      vMax = activeMetric === 'motionRatio' ? 1.5 : 1.0;
    }
    const span = Math.max(activeMetric === 'motionRatio' ? 0.16 : 0.25, vMax - vMin);
    vMin -= span * 0.15;
    vMax += span * 0.15;

    const xOf = (mm: number) => padL + ((mm + 30) / 60) * plotW;
    const yOf = (val: number) => padT + plotH - ((val - vMin) / (vMax - vMin)) * plotH;

    // Grid lines (x = 0 mm and mid y)
    ctx.strokeStyle = palette.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(xOf(0), padT);
    ctx.lineTo(xOf(0), padT + plotH);
    ctx.moveTo(padL, padT + plotH * 0.5);
    ctx.lineTo(padL + plotW, padT + plotH * 0.5);
    if (vMin < 0 && vMax > 0) {
      const yZero = yOf(0);
      ctx.moveTo(padL, yZero);
      ctx.lineTo(padL + plotW, yZero);
    }
    ctx.stroke();

    const drawSeries = (list: readonly KinematicsSamplePoint[], color: string) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.75;
      ctx.beginPath();
      let started = false;
      for (const pt of list) {
        const val = metricValue(pt, activeMetric);
        if (val === null || !Number.isFinite(pt.bumpMm)) {
          started = false;
          continue;
        }
        const x = xOf(pt.bumpMm);
        const y = yOf(val);
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          started = false;
          continue;
        }
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
    };

    drawSeries(curve.front, palette.front);
    drawSeries(curve.rear, palette.rear);

    // Axis ticks
    ctx.fillStyle = palette.axis;
    ctx.font = '9px ui-monospace, SFMono-Regular, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${vMax.toFixed(meta.digits)}${meta.unit}`, padL - 4, padT + 2);
    ctx.fillText(`${vMin.toFixed(meta.digits)}${meta.unit}`, padL - 4, padT + plotH - 2);

    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText('-30', xOf(-30), padT + plotH + 4);
    ctx.fillText('0 mm', xOf(0), padT + plotH + 4);
    ctx.fillText('+30', xOf(30), padT + plotH + 4);

    // Legend
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = palette.front;
    ctx.fillRect(padL, 6, 8, 2.5);
    ctx.fillStyle = palette.legend;
    ctx.fillText(`前轴 ${meta.label}`, padL + 11, 7.5);
    ctx.fillStyle = palette.rear;
    ctx.fillRect(padL + 108, 6, 8, 2.5);
    ctx.fillStyle = palette.legend;
    ctx.fillText('后轴', padL + 119, 7.5);
    ctx.restore();
  };

  createEffect(() => {
    // Track sweep, metric, and open state
    props.sweep();
    metric();
    open();
    queueMicrotask(draw);
  });

  onMount(() => {
    draw();
    if (canvasRef && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        draw();
      });
      resizeObserver.observe(canvasRef);
    }
  });

  onCleanup(() => {
    disposed = true;
    resizeObserver?.disconnect();
    resizeObserver = null;
    if (canvasRef) {
      canvasRef.width = 0;
      canvasRef.height = 0;
    }
  });

  const endSummary = () => {
    const curve = props.sweep();
    if (!curve || !curve.front.length || !curve.rear.length) return null;
    const fTop = curve.front[curve.front.length - 1];
    const rTop = curve.rear[curve.rear.length - 1];
    if (!fTop || !rTop || !fTop.ok || !rTop.ok) return null;
    if (
      !Number.isFinite(fTop.camberDeltaDeg)
      || !Number.isFinite(rTop.camberDeltaDeg)
      || !Number.isFinite(fTop.bumpSteerDeg)
      || !Number.isFinite(rTop.bumpSteerDeg)
    ) {
      return null;
    }
    return {
      fCamber: fTop.camberDeltaDeg,
      rCamber: rTop.camberDeltaDeg,
      fToe: fTop.bumpSteerDeg,
      rToe: rTop.bumpSteerDeg,
    };
  };

  return (
    <details
      class="kinematics-details"
      id="kinematicsDetails"
      open={open()}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>
        <span>±30 mm 悬架运动学曲线</span>
      </summary>
      <div class="preset-row" style={{ 'margin-top': '6px', 'margin-bottom': '4px' }} role="group" aria-label="运动学曲线通道">
        {(['motionRatio', 'camberDeltaDeg', 'bumpSteerDeg'] as const).map((key) => (
          <button
            type="button"
            class={`chip${metric() === key ? ' is-active' : ''}`}
            style={{ height: '22px', 'font-size': '10px', padding: '0 6px' }}
            aria-pressed={metric() === key}
            onClick={() => setMetric(key)}
          >
            {METRIC_META[key].label}
          </button>
        ))}
      </div>
      <canvas
        ref={canvasRef}
        id="kinematicsCanvas"
        class="kinematics-canvas"
        width="298"
        height="112"
        aria-label="±30 mm 悬架运动学曲线（运动比、外倾变化、跳动转向）"
      />
      <Show when={endSummary()}>
        {(s) => (
          <div class="garage-stats-2" style={{ 'margin-top': '4px' }}>
            <div>
              <span>+30 mm 外倾变化 F/R</span>
              <b>
                {s().fCamber >= 0 ? '+' : ''}
                {s().fCamber.toFixed(2)}° / {s().rCamber >= 0 ? '+' : ''}
                {s().rCamber.toFixed(2)}°
              </b>
            </div>
            <div>
              <span>+30 mm 跳动转向 F/R</span>
              <b>
                {s().fToe >= 0 ? '+' : ''}
                {s().fToe.toFixed(2)}° / {s().rToe >= 0 ? '+' : ''}
                {s().rToe.toFixed(2)}°
              </b>
            </div>
          </div>
        )}
      </Show>
    </details>
  );
}
