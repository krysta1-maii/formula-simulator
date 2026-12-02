import { Show, onCleanup, onMount } from 'solid-js';
import type { WorkbenchStore } from '../stores/workbench';
import { formatLoad } from './format';

export interface ViewportOverlayProps {
  store: WorkbenchStore;
}

export function ViewportOverlay(props: ViewportOverlayProps) {
  let hostRef: HTMLDivElement | undefined;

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

  const cornerValue = (idx: 0 | 1 | 2 | 3) => formatLoad(t.normalLoad[idx](), s.view().units);
  const unitText = () => (s.view().units === 'kg' ? 'kg' : 'N');

  return (
    <main id="viewport" class="viewport-host" aria-label="三维动态底盘实验场景">
      <div ref={hostRef} id="viewportCanvasHost" class="viewport-canvas-mount" />

      <div id="labelLayer" class="label-layer" aria-hidden="true">
        <Show when={s.view().showLabels}>
          <Show when={cgLabel}>
            {(label) => (
              <div
                class={label().visible() ? 'scene-label cg-label' : 'scene-label cg-label is-hidden'}
                style={{
                  transform: `translate(-50%, -120%) translate3d(${label().x().toFixed(1)}px, ${label().y().toFixed(1)}px, 0)`,
                }}
              >
                <span class="sl-code">CG</span>
                <span class="sl-val">{s.setup().cgHeight.toFixed(3)} m</span>
              </div>
            )}
          </Show>

          <Show when={copLabel}>
            {(label) => (
              <div
                class={label().visible() ? 'scene-label cop-label' : 'scene-label cop-label is-hidden'}
                style={{
                  transform: `translate(-50%, -150%) translate3d(${label().x().toFixed(1)}px, ${label().y().toFixed(1)}px, 0)`,
                }}
              >
                <span class="sl-code">CoP</span>
                <span class="sl-val">
                  {t.downforceN() > 15
                    ? `${(t.downforceN() / 1000).toFixed(2)} kN`
                    : `${s.setup().aeroBalance.toFixed(1)}%`}
                </span>
              </div>
            )}
          </Show>

          <Show when={flLabel}>
            {(label) => (
              <div
                class={label().visible() ? 'scene-label load-label' : 'scene-label load-label is-hidden'}
                style={{
                  transform: `translate(-50%, -50%) translate3d(${label().x().toFixed(1)}px, ${label().y().toFixed(1)}px, 0)`,
                }}
              >
                <span class="sl-code">FL</span>
                <span class="sl-val">{cornerValue(0)}</span>
                <span class="sl-unit">{unitText()}</span>
              </div>
            )}
          </Show>

          <Show when={frLabel}>
            {(label) => (
              <div
                class={label().visible() ? 'scene-label load-label' : 'scene-label load-label is-hidden'}
                style={{
                  transform: `translate(-50%, -50%) translate3d(${label().x().toFixed(1)}px, ${label().y().toFixed(1)}px, 0)`,
                }}
              >
                <span class="sl-code">FR</span>
                <span class="sl-val">{cornerValue(1)}</span>
                <span class="sl-unit">{unitText()}</span>
              </div>
            )}
          </Show>

          <Show when={rlLabel}>
            {(label) => (
              <div
                class={label().visible() ? 'scene-label load-label' : 'scene-label load-label is-hidden'}
                style={{
                  transform: `translate(-50%, -50%) translate3d(${label().x().toFixed(1)}px, ${label().y().toFixed(1)}px, 0)`,
                }}
              >
                <span class="sl-code">RL</span>
                <span class="sl-val">{cornerValue(2)}</span>
                <span class="sl-unit">{unitText()}</span>
              </div>
            )}
          </Show>

          <Show when={rrLabel}>
            {(label) => (
              <div
                class={label().visible() ? 'scene-label load-label' : 'scene-label load-label is-hidden'}
                style={{
                  transform: `translate(-50%, -50%) translate3d(${label().x().toFixed(1)}px, ${label().y().toFixed(1)}px, 0)`,
                }}
              >
                <span class="sl-code">RR</span>
                <span class="sl-val">{cornerValue(3)}</span>
                <span class="sl-unit">{unitText()}</span>
              </div>
            )}
          </Show>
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
