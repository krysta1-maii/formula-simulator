import { Show, createEffect, createSignal, onCleanup, onMount } from 'solid-js';
import type { Label3DSignal } from '../stores/telemetry-store';
import type { WorkbenchStore } from '../stores/workbench-types';
import { formatLoad } from './format';
import { pickNearestLabelSignal } from './viewport-labels';

export interface ViewportOverlayProps {
  store: WorkbenchStore;
}

const CORNER_TITLES = ['左前轮', '右前轮', '左后轮', '右后轮'] as const;

export function ViewportOverlay(props: ViewportOverlayProps) {
  let viewportRef: HTMLElement | undefined;
  let hostRef: HTMLDivElement | undefined;
  const [hoveredLabelId, setHoveredLabelId] = createSignal<Label3DSignal['id'] | null>(null);

  onMount(() => {
    if (hostRef) {
      void props.store.mountViewport(hostRef);
    }
  });

  onCleanup(() => {
    if (hostRef) {
      props.store.unmountViewport(hostRef);
    }
  });

  const s = props.store;
  const t = s.telemetry;
  const [cgLabel, copLabel, flLabel, frLabel, rlLabel, rrLabel] = s.labels3D;

  // Lightweight 2D screen-space nearest-neighbor hover (zero Raycaster, local state only).
  // Attached passively to the viewport host only while `view.showLabels` is enabled so
  // 3D orbit/pan pointer interactions on the canvas are never obstructed.
  createEffect(() => {
    const enabled = s.view().showLabels;
    if (!enabled) {
      setHoveredLabelId(null);
      return;
    }

    const el = viewportRef;
    if (!el) return;

    let rafId: number | null = null;
    let pendingClientX = 0;
    let pendingClientY = 0;

    const cancelPending = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const clearHover = () => {
      cancelPending();
      setHoveredLabelId(null);
    };

    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerType === 'touch' || e.buttons !== 0) {
        clearHover();
        return;
      }
      pendingClientX = e.clientX;
      pendingClientY = e.clientY;
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        const rect = el.getBoundingClientRect();
        const localX = pendingClientX - rect.left;
        const localY = pendingClientY - rect.top;
        setHoveredLabelId(pickNearestLabelSignal(s.labels3D, localX, localY));
      });
    };

    el.addEventListener('pointermove', onPointerMove, { passive: true });
    el.addEventListener('pointerdown', clearHover, { passive: true });
    el.addEventListener('pointerleave', clearHover, { passive: true });
    el.addEventListener('pointercancel', clearHover, { passive: true });

    onCleanup(() => {
      el.removeEventListener('pointermove', onPointerMove);
      el.removeEventListener('pointerdown', clearHover);
      el.removeEventListener('pointerleave', clearHover);
      el.removeEventListener('pointercancel', clearHover);
      clearHover();
    });
  });

  const activeHoveredId = () => {
    const id = hoveredLabelId();
    if (id === null) return null;
    const match = s.labels3D.find((item) => item.id === id);
    return match && match.visible() ? id : null;
  };

  const labelClass = (label: Label3DSignal, extraClass?: string) => {
    const base = extraClass ? `scene-label ${extraClass}` : 'scene-label';
    if (!label.visible()) return `${base} is-hidden`;
    return hoveredLabelId() === label.id ? `${base} is-hovered` : base;
  };

  const isLabelHovered = (label: Label3DSignal) => label.visible() && hoveredLabelId() === label.id;
  const cornerValue = (idx: 0 | 1 | 2 | 3) => formatLoad(t.normalLoad[idx](), s.view().units);
  const unitText = () => (s.view().units === 'kg' ? 'kg' : 'N');

  const renderCornerLabel = (
    labelSignal: Label3DSignal | undefined,
    code: 'FL' | 'FR' | 'RL' | 'RR',
    idx: 0 | 1 | 2 | 3,
  ) => (
    <Show when={labelSignal}>
      {(label) => (
        <div
          class={labelClass(label())}
          data-label-id={label().id}
          data-hovered={isLabelHovered(label()) ? 'true' : undefined}
          style={{
            transform: `translate3d(${label().x().toFixed(1)}px, ${label().y().toFixed(1)}px, 0)`,
          }}
        >
          <span class="sl-dot" />
          <span class="sl-leader" />
          <div class="sl-callout">
            <div class="sl-head">
              <span class="sl-code">{code}</span>
              <Show when={isLabelHovered(label())}>
                <span class="sl-title">{CORNER_TITLES[idx]}</span>
              </Show>
            </div>
            <Show when={isLabelHovered(label())}>
              <div class="sl-detail">
                <div class="sl-primary">
                  <span class="sl-val">{cornerValue(idx)}</span>
                  <span class="sl-unit">{unitText()}</span>
                </div>
                <span class="sl-meta">
                  抓地 {(t.tireUsage[idx]() * 100).toFixed(0)}% · 余量 {t.remGapMm[idx]().toFixed(1)} mm
                </span>
              </div>
            </Show>
          </div>
        </div>
      )}
    </Show>
  );

  return (
    <main ref={viewportRef} id="viewport" class="viewport-host" aria-label="三维动态底盘实验场景">
      <div ref={hostRef} id="viewportCanvasHost" class="viewport-canvas-mount" />

      <div
        id="labelLayer"
        class={activeHoveredId() !== null ? 'label-layer has-hover' : 'label-layer'}
        aria-hidden="true"
      >
        <Show when={s.view().showLabels}>
          <Show when={cgLabel}>
            {(label) => (
              <div
                class={labelClass(label(), 'cg-label')}
                data-label-id={label().id}
                data-hovered={isLabelHovered(label()) ? 'true' : undefined}
                style={{
                  transform: `translate3d(${label().x().toFixed(1)}px, ${label().y().toFixed(1)}px, 0)`,
                }}
              >
                <span class="sl-dot" />
                <span class="sl-leader" />
                <div class="sl-callout">
                  <div class="sl-head">
                    <span class="sl-code">CG</span>
                    <Show when={isLabelHovered(label())}>
                      <span class="sl-title">重心高度</span>
                    </Show>
                  </div>
                  <Show when={isLabelHovered(label())}>
                    <div class="sl-detail">
                      <div class="sl-primary">
                        <span class="sl-val">{s.setup().cgHeight.toFixed(3)}</span>
                        <span class="sl-unit">m</span>
                      </div>
                      <span class="sl-meta">前轴配重 {s.setup().frontWeightPct.toFixed(1)}%</span>
                    </div>
                  </Show>
                </div>
              </div>
            )}
          </Show>

          <Show when={copLabel}>
            {(label) => (
              <div
                class={labelClass(label(), 'cop-label')}
                data-label-id={label().id}
                data-hovered={isLabelHovered(label()) ? 'true' : undefined}
                style={{
                  transform: `translate3d(${label().x().toFixed(1)}px, ${label().y().toFixed(1)}px, 0)`,
                }}
              >
                <span class="sl-dot" />
                <span class="sl-leader" />
                <div class="sl-callout">
                  <div class="sl-head">
                    <span class="sl-code">CoP</span>
                    <Show when={isLabelHovered(label())}>
                      <span class="sl-title">气动压力中心</span>
                    </Show>
                  </div>
                  <Show when={isLabelHovered(label())}>
                    <div class="sl-detail">
                      <div class="sl-primary">
                        <span class="sl-val">
                          {t.downforceN() > 15
                            ? (t.downforceN() / 1000).toFixed(2)
                            : s.setup().aeroBalance.toFixed(1)}
                        </span>
                        <span class="sl-unit">{t.downforceN() > 15 ? 'kN' : '%'}</span>
                      </div>
                      <span class="sl-meta">气动平衡 {s.setup().aeroBalance.toFixed(1)}% 前</span>
                    </div>
                  </Show>
                </div>
              </div>
            )}
          </Show>

          {renderCornerLabel(flLabel, 'FL', 0)}
          {renderCornerLabel(frLabel, 'FR', 1)}
          {renderCornerLabel(rlLabel, 'RL', 2)}
          {renderCornerLabel(rrLabel, 'RR', 3)}
        </Show>
      </div>

      <Show when={!s.appReady() && !s.bootError()}>
        <div class="viewport-loading-pill" id="viewportLoading" role="status" aria-live="polite">
          <span class="loading-spinner" aria-hidden="true" />
          <span>{s.shellReady() ? '正在初始化 3D 视口与压缩纹理…' : '正在启动物理内核…'}</span>
        </div>
      </Show>

      <Show when={s.bootError()}>
        {(err) => (
          <div class="viewport-error-banner" role="alert">
            <b>实验台初始化异常</b>
            <p>{err()}</p>
          </div>
        )}
      </Show>
    </main>
  );
}
