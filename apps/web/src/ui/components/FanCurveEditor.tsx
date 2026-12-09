import { For, Index, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from 'solid-js';
import {
  CURVE_SEGMENT_KINDS,
  WHEEL_DISPATCH_MODES,
  type CurveSegmentKind,
  type CurveSegmentV1,
  type PiecewiseCurveV1,
  type WheelDispatchMode,
} from '@fs01/protocol';
import { EXCITATION_ENVELOPE_LIMITS } from '../../domain/machines';
import {
  evaluatePiecewiseCurve,
  isCornerEditableForDispatch,
  moveCurveKeyframe,
  resolveEditableCornerForDispatch,
  useExcitationTabs,
  usePhysics,
  type CurveTargetRef,
  type ExcitationDimensionId,
} from '../../domain/workstation';
import { NumericScrubber, snapScrubberValue } from './NumericScrubber';

const CORNER_LABELS = ['FL', 'FR', 'RL', 'RR'] as const;

const DISPATCH_LABELS: Readonly<Record<WheelDispatchMode, string>> = {
  all: '四轮同步',
  left: '仅左侧',
  right: '仅右侧',
  antiPhase: '左右反相',
  independent: '四轮独立',
};

const SEGMENT_LABELS: Readonly<Record<CurveSegmentKind, string>> = {
  smooth: 'S平滑',
  linear: '直线',
  bump: '凸包',
  sawtooth: '锯齿',
  chirp: 'Chirp',
};

const DEFAULT_VB_W = 540;
const DEFAULT_VB_H = 196;
const PAD_L = 42;
const PAD_R = 14;
const PAD_T = 16;
const PAD_B = 26;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function getTargetMeta(target: CurveTargetRef): {
  label: string;
  unit: string;
  range: readonly [number, number];
  step: number;
  decimals: number;
  color: string;
  baseline: number;
} {
  switch (target.dimension) {
    case 'road':
      return {
        label: `路面垂向 z (${CORNER_LABELS[target.corner]})`,
        unit: 'mm',
        range: EXCITATION_ENVELOPE_LIMITS.roadMm,
        step: 1,
        decimals: 0,
        color: '#D99B16',
        baseline: 0,
      };
    case 'grip':
      return {
        label: `附着系数倍率 (${CORNER_LABELS[target.corner]})`,
        unit: '×',
        range: EXCITATION_ENVELOPE_LIMITS.gripScale,
        step: 0.02,
        decimals: 2,
        color: '#2B9E62',
        baseline: 1.0,
      };
    case 'aero':
      return target.channel === 'clScale'
        ? {
            label: '气动下压力倍率 Cl',
            unit: '×',
            range: EXCITATION_ENVELOPE_LIMITS.clScale,
            step: 0.02,
            decimals: 2,
            color: '#1F6FD6',
            baseline: 1.0,
          }
        : {
            label: '压力中心 CoP 漂移',
            unit: '%',
            range: EXCITATION_ENVELOPE_LIMITS.copDeltaPct,
            step: 0.5,
            decimals: 1,
            color: '#9B74D6',
            baseline: 0,
          };
    case 'driver':
      if (target.channel === 'steerDeg') {
        return {
          label: '方向盘转角',
          unit: '°',
          range: EXCITATION_ENVELOPE_LIMITS.steerDeg,
          step: 0.5,
          decimals: 1,
          color: '#E6E7EA',
          baseline: 0,
        };
      }
      if (target.channel === 'throttle') {
        return {
          label: '油门踏板开度',
          unit: '',
          range: EXCITATION_ENVELOPE_LIMITS.throttle,
          step: 0.02,
          decimals: 2,
          color: '#2B9E62',
          baseline: 0,
        };
      }
      return {
        label: '制动踏板压力',
        unit: '',
        range: EXCITATION_ENVELOPE_LIMITS.brake,
        step: 0.02,
        decimals: 2,
        color: '#D93829',
        baseline: 0,
      };
  }
}

export interface FanCurveEditorProps {
  readonly dimension: ExcitationDimensionId;
}

export interface KeyframeDragPreview {
  readonly index: number;
  readonly x: number;
  readonly y: number;
}

export interface FanCurveDragControllerOptions {
  readonly isReadonly: () => boolean;
  readonly getSvgEl: () => SVGSVGElement | undefined;
  readonly getCommittedCurve: () => PiecewiseCurveV1 | null;
  readonly getDraggingIdx: () => number | null;
  readonly setDraggingIdx: (idx: number | null) => void;
  readonly getDragPreview: () => KeyframeDragPreview | null;
  readonly setDragPreview: (preview: KeyframeDragPreview | null) => void;
  readonly setSelectedKf: (idx: number) => void;
  readonly setSelectedSeg: (idx: number) => void;
  readonly clientToCurvePoint: (clientX: number, clientY: number) => { x: number; y: number } | null;
  readonly onCommitMove: (index: number, x: number, y: number) => void;
}

export interface FanCurveDragController {
  readonly handleHandlePointerDown: (idx: number, e: PointerEvent) => void;
  readonly handleSvgPointerMove: (e: PointerEvent) => void;
  readonly handleSvgPointerUp: (e: PointerEvent) => void;
  readonly handleSvgPointerCancel: (e: PointerEvent) => void;
  readonly consumeDidDrag: () => boolean;
}

export function createFanCurveDragController(
  options: FanCurveDragControllerOptions,
): FanCurveDragController {
  let activePointerId: number | null = null;
  let didDrag = false;

  const releaseCaptureOnSvg = (pointerId: number) => {
    const svg = options.getSvgEl();
    if (!svg) return;
    try {
      if (typeof svg.hasPointerCapture !== 'function' || svg.hasPointerCapture(pointerId)) {
        svg.releasePointerCapture?.(pointerId);
      }
    } catch {
    }
  };

  const handleHandlePointerDown = (idx: number, e: PointerEvent) => {
    e.stopPropagation();
    didDrag = false;
    options.setSelectedKf(idx);
    const c = options.getCommittedCurve();
    if (c && c.segments.length > 0) {
      options.setSelectedSeg(Math.min(idx, c.segments.length - 1));
    }
    if (options.isReadonly() || e.button !== 0) return;
    activePointerId = e.pointerId;
    options.setDraggingIdx(idx);
    options.setDragPreview(null);
    const svg = options.getSvgEl();
    if (svg) {
      try {
        svg.setPointerCapture?.(e.pointerId);
      } catch {
      }
    }
  };

  const handleSvgPointerMove = (e: PointerEvent) => {
    if (options.isReadonly()) return;
    const idx = options.getDraggingIdx();
    if (idx === null || activePointerId !== e.pointerId) return;
    didDrag = true;
    const pt = options.clientToCurvePoint(e.clientX, e.clientY);
    if (!pt) return;
    options.setDragPreview({ index: idx, x: pt.x, y: pt.y });
  };

  const handleSvgPointerUp = (e: PointerEvent) => {
    const idx = options.getDraggingIdx();
    if (idx === null || activePointerId !== e.pointerId) return;
    const pending = options.getDragPreview();
    const hadDrag = didDrag;
    const pointerId = activePointerId;
    activePointerId = null;
    options.setDraggingIdx(null);
    options.setDragPreview(null);
    releaseCaptureOnSvg(pointerId);
    if (hadDrag && pending && e.button === 0) {
      options.onCommitMove(pending.index, pending.x, pending.y);
      setTimeout(() => {
        didDrag = false;
      }, 0);
    } else {
      didDrag = false;
    }
  };

  const handleSvgPointerCancel = (e: PointerEvent) => {
    if (activePointerId !== e.pointerId) return;
    const pointerId = activePointerId;
    activePointerId = null;
    options.setDraggingIdx(null);
    options.setDragPreview(null);
    didDrag = false;
    releaseCaptureOnSvg(pointerId);
  };

  const consumeDidDrag = (): boolean => {
    if (!didDrag) return false;
    didDrag = false;
    return true;
  };

  return {
    handleHandlePointerDown,
    handleSvgPointerMove,
    handleSvgPointerUp,
    handleSvgPointerCancel,
    consumeDidDrag,
  };
}

export function FanCurveEditor(props: FanCurveEditorProps) {
  const exc = useExcitationTabs();
  const physics = usePhysics();

  const [selectedCorner, setSelectedCorner] = createSignal<0 | 1 | 2 | 3>(0);
  const [aeroChannel, setAeroChannel] = createSignal<'clScale' | 'copDeltaPct'>('clScale');
  const [driverChannel, setDriverChannel] = createSignal<'steerDeg' | 'throttle' | 'brake'>('steerDeg');

  createEffect(() => {
    const dim = props.dimension;
    const prog = exc.excitation();
    if (dim === 'driver' && prog?.driver) {
      const cur = driverChannel();
      if (!prog.driver[cur]) {
        if (prog.driver.brake) setDriverChannel('brake');
        else if (prog.driver.steerDeg) setDriverChannel('steerDeg');
        else if (prog.driver.throttle) setDriverChannel('throttle');
      }
    } else if (dim === 'aero' && prog?.aero) {
      const cur = aeroChannel();
      if (!prog.aero[cur]) {
        if (prog.aero.clScale) setAeroChannel('clScale');
        else if (prog.aero.copDeltaPct) setAeroChannel('copDeltaPct');
      }
    }
  });
  const [selectedKf, setSelectedKf] = createSignal(1);
  const [selectedSeg, setSelectedSeg] = createSignal(0);
  const [draggingIdx, setDraggingIdx] = createSignal<number | null>(null);
  const [dragPreview, setDragPreview] = createSignal<KeyframeDragPreview | null>(null);
  const [svgSize, setSvgSize] = createSignal<{ w: number; h: number }>({ w: DEFAULT_VB_W, h: DEFAULT_VB_H });
  let wrapRef: HTMLDivElement | undefined;
  let svgRef: SVGSVGElement | undefined;

  onMount(() => {
    if (!wrapRef) return;
    const measure = () => {
      if (!wrapRef) return;
      const rect = wrapRef.getBoundingClientRect();
      const w = Math.max(200, Math.round(rect.width));
      const h = Math.max(110, Math.round(rect.height));
      setSvgSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure);
      ro.observe(wrapRef);
      onCleanup(() => ro.disconnect());
    }
  });

  const vbW = () => svgSize().w;
  const vbH = () => svgSize().h;
  const plotW = () => Math.max(60, vbW() - PAD_L - PAD_R);
  const plotH = () => Math.max(40, vbH() - PAD_T - PAD_B);

  const isReadonly = () => physics.sourceKind() === 'imported-file';
  const excitation = () => exc.excitation();
  const domain = () => excitation()?.domain ?? 'time_t';
  const domainUnit = () => (domain() === 'distance_x' ? 'm' : 's');
  const span = () => {
    const raw = excitation()?.span ?? (domain() === 'distance_x' ? 100 : 2.5);
    return Math.max(EXCITATION_ENVELOPE_LIMITS.minSpan, raw);
  };
  const preview = () => exc.preview();

  const currentDispatch = (): WheelDispatchMode => {
    const prog = excitation();
    if (props.dimension === 'road') return prog?.road?.dispatchMode ?? 'all';
    if (props.dimension === 'grip') return prog?.grip?.dispatchMode ?? 'right';
    return 'all';
  };

  createEffect(() => {
    if (props.dimension !== 'road' && props.dimension !== 'grip') return;
    const mode = currentDispatch();
    const cur = selectedCorner();
    const resolved = resolveEditableCornerForDispatch(cur, mode);
    if (resolved !== cur) {
      setSelectedCorner(resolved);
    }
  });

  const target = createMemo<CurveTargetRef>(() => {
    const dim = props.dimension;
    if (dim === 'road') {
      return {
        dimension: 'road',
        corner: resolveEditableCornerForDispatch(selectedCorner(), currentDispatch()),
      };
    }
    if (dim === 'grip') {
      return {
        dimension: 'grip',
        corner: resolveEditableCornerForDispatch(selectedCorner(), currentDispatch()),
      };
    }
    if (dim === 'aero') return { dimension: 'aero', channel: aeroChannel() };
    return { dimension: 'driver', channel: driverChannel() };
  });

  const meta = createMemo(() => getTargetMeta(target()));
  const committedCurve = createMemo<PiecewiseCurveV1 | null>(() => exc.getCurve(target()));

  const displayCurve = createMemo<PiecewiseCurveV1 | null>(() => {
    const base = committedCurve();
    const dp = dragPreview();
    if (!base || !dp) return base;
    const [minY, maxY] = meta().range;
    return moveCurveKeyframe(base, dp.index, dp.x, dp.y, {
      minX: 0,
      maxX: span(),
      minY,
      maxY,
    });
  });

  createEffect(() => {
    const c = displayCurve();
    if (!c || c.keyframes.length === 0) return;
    if (selectedKf() >= c.keyframes.length) {
      setSelectedKf(Math.max(0, c.keyframes.length - 1));
    }
    const maxSeg = Math.max(0, c.segments.length - 1);
    if (selectedSeg() > maxSeg) {
      setSelectedSeg(maxSeg);
    }
  });

  const xToPx = (x: number) => PAD_L + (clamp(x, 0, span()) / span()) * plotW();
  const yToPx = (y: number) => {
    const [lo, hi] = meta().range;
    const norm = hi > lo ? (clamp(y, lo, hi) - lo) / (hi - lo) : 0.5;
    return PAD_T + (1 - norm) * plotH();
  };
  const pxToX = (px: number) => clamp(((px - PAD_L) / plotW()) * span(), 0, span());
  const pxToY = (py: number) => {
    const [lo, hi] = meta().range;
    const norm = clamp(1 - (py - PAD_T) / plotH(), 0, 1);
    return lo + norm * (hi - lo);
  };

  const sampledPolyline = createMemo(() => {
    const c = displayCurve();
    if (!c || c.keyframes.length === 0) return { line: '', fill: '' };
    const samples = 180;
    const pts: string[] = [];
    const s = span();
    const range = meta().range;
    for (let i = 0; i <= samples; i += 1) {
      const x = (i / samples) * s;
      const ev = evaluatePiecewiseCurve(c, x, range);
      pts.push(`${xToPx(x).toFixed(1)},${yToPx(ev.y).toFixed(1)}`);
    }
    const line = pts.join(' ');
    const basePy = yToPx(meta().baseline).toFixed(1);
    const fill = `${xToPx(0).toFixed(1)},${basePy} ${line} ${xToPx(s).toFixed(1)},${basePy}`;
    return { line, fill };
  });

  const activeSegment = createMemo<CurveSegmentV1 | null>(() => {
    const c = displayCurve();
    if (!c || c.segments.length === 0) return null;
    const idx = clamp(selectedSeg(), 0, c.segments.length - 1);
    return c.segments[idx] ?? null;
  });

  const activeKeyframe = createMemo(() => {
    const c = displayCurve();
    if (!c || c.keyframes.length === 0) return null;
    const idx = clamp(selectedKf(), 0, c.keyframes.length - 1);
    return { index: idx, kf: c.keyframes[idx]! };
  });

  const selectedSegmentBounds = createMemo(() => {
    const c = displayCurve();
    const segIdx = selectedSeg();
    if (!c || segIdx < 0 || c.keyframes.length <= segIdx + 1) return null;
    const k0 = c.keyframes[segIdx]!;
    const k1 = c.keyframes[segIdx + 1]!;
    const x0 = xToPx(k0.x);
    const x1 = xToPx(k1.x);
    return {
      x0,
      width: Math.max(1, x1 - x0),
    };
  });

  const clientToSvg = (clientX: number, clientY: number): [number, number] | null => {
    if (!svgRef) return null;
    const rect = svgRef.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const sx = ((clientX - rect.left) / rect.width) * vbW();
    const sy = ((clientY - rect.top) / rect.height) * vbH();
    return [sx, sy];
  };

  const dragController = createFanCurveDragController({
    isReadonly,
    getSvgEl: () => svgRef,
    getCommittedCurve: committedCurve,
    getDraggingIdx: draggingIdx,
    setDraggingIdx,
    getDragPreview: dragPreview,
    setDragPreview,
    setSelectedKf,
    setSelectedSeg,
    clientToCurvePoint: (clientX, clientY) => {
      const pt = clientToSvg(clientX, clientY);
      if (!pt) return null;
      const x = Math.round(pxToX(pt[0]) * 50) / 50;
      const m = meta();
      const y = snapScrubberValue(pxToY(pt[1]), m.range[0], m.range[1], m.step, m.decimals);
      return { x, y };
    },
    onCommitMove: (index, x, y) => {
      exc.moveKeyframe(target(), index, x, y);
    },
  });

  const handlePlotClick = (e: MouseEvent) => {
    if (isReadonly()) return;
    if (dragController.consumeDidDrag()) {
      return;
    }
    if (draggingIdx() !== null) return;
    if ((e.target as Element | null)?.closest('.kp-handle')) return;
    const pt = clientToSvg(e.clientX, e.clientY);
    if (!pt) return;
    const [sx, sy] = pt;
    if (sx < PAD_L || sx > vbW() - PAD_R || sy < PAD_T || sy > vbH() - PAD_B) return;
    const x = Math.round(pxToX(sx) * 20) / 20;
    const m = meta();
    const y = snapScrubberValue(pxToY(sy), m.range[0], m.range[1], m.step, m.decimals);
    exc.addKeyframe(target(), x, y);
  };

  const handleHandlePointerDown = dragController.handleHandlePointerDown;
  const handleSvgPointerMove = dragController.handleSvgPointerMove;
  const handleSvgPointerUp = dragController.handleSvgPointerUp;
  const handleSvgPointerCancel = dragController.handleSvgPointerCancel;

  const handleDispatchChange = (mode: WheelDispatchMode) => {
    if (isReadonly()) return;
    setSelectedCorner((prev) => resolveEditableCornerForDispatch(prev, mode));
    if (props.dimension === 'road') exc.setRoadDispatchMode(mode);
    else if (props.dimension === 'grip') exc.setGripDispatchMode(mode);
  };

  const yTicks = createMemo(() => {
    const [lo, hi] = meta().range;
    const mid = (lo + hi) * 0.5;
    return [hi, mid, lo];
  });

  const xTicks = createMemo(() => {
    const s = span();
    return [0, s * 0.25, s * 0.5, s * 0.75, s];
  });

  const isZeroSpeed = () => exc.boundary().speedKph <= 0.5;

  return (
    <div class="bench-body" id="excitationBenchBody">
      <div class="curve-pane">
        <div class="curve-toolbar">
          <div class="curve-toolbar-group">
            <Show when={props.dimension === 'road' || props.dimension === 'grip'}>
              <select
                id="curveDispatchSelect"
                class="cond-select"
                aria-label="四轮分发模式"
                disabled={isReadonly()}
                value={currentDispatch()}
                onChange={(e) => handleDispatchChange(e.currentTarget.value as WheelDispatchMode)}
              >
                <For each={WHEEL_DISPATCH_MODES}>
                  {(m) => <option value={m}>{DISPATCH_LABELS[m]}</option>}
                </For>
              </select>
              <span class="grp-cap">车轮</span>
              <div class="seg-selector" role="group" aria-label="编辑车轮角位">
                <For each={CORNER_LABELS}>
                  {(cLabel, idx) => {
                    const cornerIdx = () => idx() as 0 | 1 | 2 | 3;
                    const cornerEditable = () => isCornerEditableForDispatch(cornerIdx(), currentDispatch());
                    return (
                      <button
                        type="button"
                        data-corner={cLabel}
                        disabled={!cornerEditable()}
                        aria-disabled={!cornerEditable()}
                        title={
                          !cornerEditable()
                            ? `当前分发模式（${DISPATCH_LABELS[currentDispatch()]}）下 ${cLabel} 角位未激活`
                            : undefined
                        }
                        class={selectedCorner() === idx() ? 'seg-btn active' : 'seg-btn'}
                        onClick={() => {
                          if (cornerEditable()) setSelectedCorner(cornerIdx());
                        }}
                      >
                        {cLabel}
                      </button>
                    );
                  }}
                </For>
              </div>
            </Show>

            <Show when={props.dimension === 'aero'}>
              <span class="grp-cap">通道</span>
              <div class="seg-selector" role="group" aria-label="气动扰动通道">
                <button
                  type="button"
                  class={aeroChannel() === 'clScale' ? 'seg-btn active' : 'seg-btn'}
                  onClick={() => setAeroChannel('clScale')}
                >
                  Cl 倍率
                </button>
                <button
                  type="button"
                  class={aeroChannel() === 'copDeltaPct' ? 'seg-btn active' : 'seg-btn'}
                  onClick={() => setAeroChannel('copDeltaPct')}
                >
                  CoP 漂移
                </button>
              </div>
            </Show>

            <Show when={props.dimension === 'driver'}>
              <span class="grp-cap">通道</span>
              <div class="seg-selector" role="group" aria-label="车手操作通道">
                <button
                  type="button"
                  class={driverChannel() === 'brake' ? 'seg-btn active' : 'seg-btn'}
                  onClick={() => setDriverChannel('brake')}
                >
                  制动
                </button>
                <button
                  type="button"
                  class={driverChannel() === 'throttle' ? 'seg-btn active' : 'seg-btn'}
                  onClick={() => setDriverChannel('throttle')}
                >
                  油门
                </button>
                <button
                  type="button"
                  class={driverChannel() === 'steerDeg' ? 'seg-btn active' : 'seg-btn'}
                  onClick={() => setDriverChannel('steerDeg')}
                >
                  转向
                </button>
              </div>
            </Show>

            <span class="grp-cap">波形</span>
            <div id="segWaveformBar" class="seg-selector" role="group" aria-label="区间波形选择">
              <For each={CURVE_SEGMENT_KINDS}>
                {(kind) => (
                  <button
                    type="button"
                    data-wf={kind}
                    disabled={isReadonly()}
                    class={activeSegment()?.kind === kind ? 'seg-btn active' : 'seg-btn'}
                    onClick={() => {
                      if (isReadonly()) return;
                      const c = committedCurve();
                      if (!c || c.segments.length === 0) return;
                      const segIdx = clamp(selectedSeg(), 0, c.segments.length - 1);
                      const [rangeMin, rangeMax] = meta().range;
                      const rangeSpan = Math.abs(rangeMax - rangeMin);
                      const maxAmp = rangeSpan * 0.5;
                      const scaledAmp = Math.max(0.05, Number((rangeSpan * 0.15).toPrecision(2)));
                      const existingAmp = activeSegment()?.amplitude;
                      const nextAmp = existingAmp !== undefined && Math.abs(existingAmp) <= maxAmp
                        ? existingAmp
                        : scaledAmp;
                      const defaults: Partial<CurveSegmentV1> =
                        kind === 'bump'
                          ? { kind, amplitude: nextAmp }
                          : kind === 'sawtooth'
                            ? { kind, amplitude: nextAmp, cycles: activeSegment()?.cycles ?? 5 }
                            : kind === 'chirp'
                              ? { kind, amplitude: nextAmp, freqStart: activeSegment()?.freqStart ?? 1, freqEnd: activeSegment()?.freqEnd ?? 12 }
                              : { kind };
                      exc.setSegment(target(), segIdx, defaults);
                    }}
                  >
                    {SEGMENT_LABELS[kind]}
                  </button>
                )}
              </For>
            </div>
          </div>

          <div class="curve-toolbar-group">
            <Show when={preview()}>
              {(est) => (
                <div
                  id="xtPreviewBadge"
                  class={est().truncatedByStop ? 'xt-preview-badge truncated' : 'xt-preview-badge'}
                >
                  {domain() === 'distance_x' ? 'x→t 有效激励: ' : '有效激励: '}
                  <b>T_exc = {est().activeDurationS.toFixed(2)} s</b>
                  {' · 自动收敛尾窗 ≤ '}
                  <b>{est().maxDecayTailS.toFixed(1)} s</b>
                  {' · 末速 '}
                  <b>{est().endSpeedKph.toFixed(0)} km/h</b>
                  <Show when={est().truncatedByStop}> · 刹停转收敛</Show>
                </div>
              )}
            </Show>
          </div>
        </div>

        <div
          ref={(el) => {
            wrapRef = el;
          }}
          class="curve-canvas-wrap"
        >
          <svg
            ref={(el) => {
              svgRef = el;
            }}
            id="fanCurveSvg"
            class="fan-curve-svg"
            viewBox={`0 0 ${vbW()} ${vbH()}`}
            onClick={handlePlotClick}
            onPointerMove={handleSvgPointerMove}
            onPointerUp={handleSvgPointerUp}
            onPointerCancel={handleSvgPointerCancel}
            onLostPointerCapture={handleSvgPointerCancel}
          >
            <rect x={PAD_L} y={PAD_T} width={plotW()} height={plotH()} fill="#0D0E10" stroke="#24272E" stroke-width="1" />
            <For each={yTicks()}>
              {(val) => (
                <g>
                  <line
                    x1={PAD_L}
                    y1={yToPx(val)}
                    x2={vbW() - PAD_R}
                    y2={yToPx(val)}
                    stroke="#1D2026"
                    stroke-width="1"
                  />
                  <text
                    x={PAD_L - 6}
                    y={yToPx(val) + 3}
                    text-anchor="end"
                    fill="#6C717B"
                    font-family="JetBrains Mono, monospace"
                    font-size="9"
                  >
                    {val.toFixed(meta().decimals)}
                  </text>
                </g>
              )}
            </For>
            <For each={xTicks()}>
              {(val) => (
                <g>
                  <line
                    x1={xToPx(val)}
                    y1={PAD_T}
                    x2={xToPx(val)}
                    y2={vbH() - PAD_B}
                    stroke="#1D2026"
                    stroke-width="1"
                  />
                  <text
                    x={xToPx(val)}
                    y={vbH() - 9}
                    text-anchor="middle"
                    fill="#6C717B"
                    font-family="JetBrains Mono, monospace"
                    font-size="9"
                  >
                    {val.toFixed(1)}
                    {domainUnit()}
                  </text>
                </g>
              )}
            </For>

            <line
              x1={PAD_L}
              y1={yToPx(meta().baseline)}
              x2={vbW() - PAD_R}
              y2={yToPx(meta().baseline)}
              stroke="#3C4049"
              stroke-width="1"
              stroke-dasharray="4 3"
            />

            <Show when={selectedSegmentBounds()}>
              {(b) => (
                <rect
                  x={b().x0}
                  y={PAD_T}
                  width={b().width}
                  height={plotH()}
                  fill="rgba(217, 155, 22, 0.07)"
                  stroke="rgba(217, 155, 22, 0.25)"
                  stroke-width="0.8"
                />
              )}
            </Show>

            <Show when={sampledPolyline().line}>
              <polygon points={sampledPolyline().fill} fill={meta().color} fill-opacity="0.14" />
              <polyline
                points={sampledPolyline().line}
                fill="none"
                stroke={meta().color}
                stroke-width="2"
                stroke-linejoin="round"
              />
            </Show>

            <Show when={displayCurve()}>
              {(c) => (
                <Index each={c().keyframes}>
                  {(kf, idx) => {
                    const cx = () => xToPx(kf().x);
                    const cy = () => yToPx(kf().y);
                    const isSel = () => selectedKf() === idx;
                    return (
                      <g
                        class="kp-handle"
                        data-kf-index={idx}
                        onPointerDown={(e) => handleHandlePointerDown(idx, e)}
                        onDblClick={(e) => {
                          e.stopPropagation();
                          if (isReadonly()) return;
                          exc.deleteKeyframe(target(), idx);
                        }}
                      >
                        <circle cx={cx()} cy={cy()} r="9" fill="transparent" />
                        <rect
                          x={cx() - (isSel() ? 4.5 : 3.5)}
                          y={cy() - (isSel() ? 4.5 : 3.5)}
                          width={isSel() ? 9 : 7}
                          height={isSel() ? 9 : 7}
                          fill={isSel() ? '#D99B16' : '#E6E7EA'}
                          stroke="#0D0E10"
                          stroke-width="1.5"
                        />
                        <text
                          x={cx()}
                          y={cy() - 8}
                          text-anchor="middle"
                          fill={isSel() ? '#D99B16' : '#9EA3AC'}
                          font-family="JetBrains Mono, monospace"
                          font-size="8.5"
                        >
                          P{idx}
                        </text>
                      </g>
                    );
                  }}
                </Index>
              )}
            </Show>

            <text
              x={PAD_L + 6}
              y={PAD_T + 12}
              fill="#9EA3AC"
              font-family="JetBrains Mono, monospace"
              font-size="9.5"
            >
              {meta().label}
            </text>
          </svg>
        </div>
      </div>

      <div class="scrubber-pane">
        <div class="scrubber-pane-head">
          <span id="kpInspectorTitle">关键点与区间参数</span>
          <span class="mono scrubber-pane-sub" style={{ 'font-size': '9.5px', color: 'var(--text-muted)' }}>
            松手提交 · 单击加点 / 双击删点
          </span>
        </div>

        <div id="excScrubberList" class="scrubber-list">
          <NumericScrubber
            id="scrubberProgramSpan"
            label={domain() === 'distance_x' ? '激励行程跨度' : '激励时间跨度'}
            value={span()}
            min={EXCITATION_ENVELOPE_LIMITS.minSpan}
            max={domain() === 'distance_x' ? 300 : 20}
            step={domain() === 'distance_x' ? 5 : 0.2}
            decimals={1}
            unit={domainUnit()}
            disabled={isReadonly()}
            onChange={(v) => exc.setSpan(v)}
          />

          <Show when={activeKeyframe()}>
            {(item) => (
              <>
                <NumericScrubber
                  id="scrubberKfX"
                  label={`关键点 P${item().index} 坐标`}
                  value={item().kf.x}
                  min={0}
                  max={span()}
                  step={domain() === 'distance_x' ? 0.5 : 0.05}
                  decimals={2}
                  unit={domainUnit()}
                  disabled={isReadonly()}
                  onChange={(v) => exc.moveKeyframe(target(), item().index, v, item().kf.y)}
                />
                <NumericScrubber
                  id="scrubberKfY"
                  label={`关键点 P${item().index} 幅值`}
                  value={item().kf.y}
                  baseline={meta().baseline}
                  min={meta().range[0]}
                  max={meta().range[1]}
                  step={meta().step}
                  decimals={meta().decimals}
                  unit={meta().unit}
                  disabled={isReadonly()}
                  onChange={(v) => exc.moveKeyframe(target(), item().index, item().kf.x, v)}
                />
              </>
            )}
          </Show>

          <Show when={activeSegment() && (activeSegment()!.kind === 'bump' || activeSegment()!.kind === 'sawtooth' || activeSegment()!.kind === 'chirp')}>
            <NumericScrubber
              id="scrubberSegAmp"
              label="区间波形幅值"
              value={activeSegment()?.amplitude ?? 0}
              min={-Math.abs(meta().range[1] - meta().range[0]) * 0.5}
              max={Math.abs(meta().range[1] - meta().range[0]) * 0.5}
              step={meta().step}
              decimals={meta().decimals}
              unit={meta().unit}
              disabled={isReadonly()}
              onChange={(v) => exc.setSegment(target(), selectedSeg(), { amplitude: v })}
            />
          </Show>

          <Show when={activeSegment()?.kind === 'sawtooth'}>
            <NumericScrubber
              id="scrubberSegCycles"
              label="锯齿周期数"
              value={activeSegment()?.cycles ?? 4}
              min={1}
              max={EXCITATION_ENVELOPE_LIMITS.maxCycles}
              step={0.5}
              decimals={1}
              unit="cyc"
              disabled={isReadonly()}
              onChange={(v) => exc.setSegment(target(), selectedSeg(), { cycles: v })}
            />
          </Show>

          <Show when={activeSegment()?.kind === 'chirp'}>
            <NumericScrubber
              id="scrubberSegFreqStart"
              label="扫频起始频率"
              value={activeSegment()?.freqStart ?? 1}
              min={0.5}
              max={EXCITATION_ENVELOPE_LIMITS.maxFreq}
              step={0.5}
              decimals={1}
              unit="Hz"
              disabled={isReadonly()}
              onChange={(v) => exc.setSegment(target(), selectedSeg(), { freqStart: v })}
            />
            <NumericScrubber
              id="scrubberSegFreqEnd"
              label="扫频截止频率"
              value={activeSegment()?.freqEnd ?? 12}
              min={0.5}
              max={EXCITATION_ENVELOPE_LIMITS.maxFreq}
              step={0.5}
              decimals={1}
              unit="Hz"
              disabled={isReadonly()}
              onChange={(v) => exc.setSegment(target(), selectedSeg(), { freqEnd: v })}
            />
          </Show>

          <Show when={isZeroSpeed()}>
            <div class="scrubber-row">
              <div class="scrubber-meta">
                <span class="scrubber-name">原地模态锤击脉冲</span>
                <span class="scrubber-delta">v0=0</span>
              </div>
              <div class="seg-selector">
                <button
                  type="button"
                  class="seg-btn"
                  style={{ flex: 1 }}
                  disabled={isReadonly()}
                  onClick={() => exc.applyModalHammerPulse('heave', 20)}
                >
                  升沉
                </button>
                <button
                  type="button"
                  class="seg-btn"
                  style={{ flex: 1 }}
                  disabled={isReadonly()}
                  onClick={() => exc.applyModalHammerPulse('roll', 20)}
                >
                  侧倾
                </button>
                <button
                  type="button"
                  class="seg-btn"
                  style={{ flex: 1 }}
                  disabled={isReadonly()}
                  onClick={() => exc.applyModalHammerPulse('pitch', 20)}
                >
                  俯仰
                </button>
              </div>
            </div>
          </Show>
        </div>
      </div>
    </div>
  );
}
