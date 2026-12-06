import { For, Show, onCleanup, onMount } from 'solid-js';
import {
  OSCILLOSCOPE_CHANNEL_GROUPS,
  OSCILLOSCOPE_CHANNEL_GROUP_IDS,
  type OscilloscopeChannelGroupId,
  type OscilloscopePalette,
} from '@fs01/oscilloscope';
import type { OscilloscopeViewModel } from '../../domain/replay/oscilloscope-view-model';

export interface DetachedOscilloscopeHost {
  readonly viewModel: OscilloscopeViewModel;
  connect(): Promise<unknown> | void;
  dispose(): void;
  redock(): Promise<unknown> | void;
}

export interface DetachedOscilloscopeAppProps {
  readonly palette: OscilloscopePalette;
  readonly createController: () => DetachedOscilloscopeHost;
}

/**
 * Independent secondary Tauri WebviewWindow oscilloscope UI (v0.9.0 Option A matte charcoal).
 * Shares binary `ipc::Channel` transport with `detached-osc-controller.ts` and supports
 * full 19-channel group selection, zoom/cursor inspection, Pin A comparison, and 2x2
 * breathing friction circles in a dedicated second-screen shell.
 */
export function DetachedOscilloscopeApp(props: DetachedOscilloscopeAppProps) {
  const controller = props.createController();
  const vm = controller.viewModel;
  let waveformCanvasRef: HTMLCanvasElement | undefined;
  let frictionCanvasRef: HTMLCanvasElement | undefined;

  onMount(() => {
    const cleanups: Array<() => void> = [];
    if (waveformCanvasRef) {
      cleanups.push(vm.mountWaveformCanvas(waveformCanvasRef));
    }
    if (frictionCanvasRef) {
      cleanups.push(vm.mountFrictionCanvas(frictionCanvasRef));
    }
    void controller.connect();
    onCleanup(() => {
      for (const fn of cleanups) fn();
      controller.dispose();
    });
  });

  const modeLabel = () => {
    if (vm.sourceMode() === 'file') return '文件回放';
    if (vm.isReplay()) return '回放';
    return vm.running() ? '实时 · 二进制' : '已定格';
  };

  const statsText = () => {
    const vp = vm.viewport();
    const win = vp ? vp.viewWindowSec : Math.max(0.5, vm.durationSec() || 60);
    const rx = vm.framesReceived();
    return `${win.toFixed(1)}s · ${vm.sampleCount()} 帧${rx !== null ? ` · rx ${rx}` : ''}`;
  };

  return (
    <main id="detachedOscRoot" class="detached-osc-shell" aria-label="FS-01 独立副屏示波器">
      <header class="detached-osc-topbar">
        <div style={{ display: 'flex', 'align-items': 'center', gap: '8px' }}>
          <div class="brand-mark">F1</div>
          <span class="mono" style={{ 'font-weight': 600 }}>FS-01 副屏示波器</span>
          <span id="detachedOscModeBadge" class="cond-tag">
            {modeLabel()}
          </span>
          <select
            class="lane-group-select"
            aria-label="副屏示波通道组"
            value={vm.channelGroup()}
            onChange={(e) => vm.setChannelGroup(e.currentTarget.value as OscilloscopeChannelGroupId)}
          >
            <For each={OSCILLOSCOPE_CHANNEL_GROUP_IDS}>
              {(gid) => (
                <option value={gid}>
                  {OSCILLOSCOPE_CHANNEL_GROUPS[gid].label} ({OSCILLOSCOPE_CHANNEL_GROUPS[gid].unit})
                </option>
              )}
            </For>
          </select>
        </div>

        <div style={{ display: 'flex', 'align-items': 'center', gap: '6px' }}>
          <span id="detachedOscStats" class="caliper-readout">
            {statsText()}
          </span>
          <button
            id="btnDetachedOscPinA"
            type="button"
            class="osc-mini-btn"
            onClick={() => vm.pinBaselineA()}
          >
            钉选基线 A
          </button>
          <Show when={vm.baseline()}>
            <button
              id="btnDetachedOscCompareToggle"
              type="button"
              class={vm.compareEnabled() ? 'osc-mini-btn active' : 'osc-mini-btn'}
              onClick={() => vm.setCompareEnabled(!vm.compareEnabled())}
            >
              A/B 对比
            </button>
            <button
              id="btnDetachedOscClearA"
              type="button"
              class="osc-mini-btn"
              onClick={() => vm.clearBaselineA()}
            >
              清除 A
            </button>
          </Show>
          <button
            id="btnDetachedOscZoomIn"
            type="button"
            class="osc-mini-btn"
            onClick={() => vm.zoomIn()}
          >
            +
          </button>
          <button
            id="btnDetachedOscZoomOut"
            type="button"
            class="osc-mini-btn"
            onClick={() => vm.zoomOut()}
          >
            −
          </button>
          <button
            id="btnDetachedOscResetView"
            type="button"
            class="osc-mini-btn"
            onClick={() => vm.resetView()}
          >
            复位
          </button>
          <Show when={vm.isReplay() || vm.sourceMode() === 'file'}>
            <button
              id="btnDetachedOscReturnLive"
              type="button"
              class="osc-mini-btn active"
              onClick={() => void vm.returnToLive()}
            >
              返回实时
            </button>
          </Show>
          <button
            id="btnDetachedRedock"
            type="button"
            class="btn-primary-sq"
            onClick={() => void controller.redock()}
          >
            收回主窗口
          </button>
        </div>
      </header>

      <div class="detached-osc-body">
        <Show when={vm.bridgeError()}>
          {(err) => (
            <div class="rig-boot-error" style={{ position: 'static', margin: '8px' }}>
              示波桥异常：{err()}
            </div>
          )}
        </Show>

        {/* Primary Waveform Canvas */}
        <div class="osc-lane" style={{ flex: 3 }}>
          <div class="lane-header">
            <span class="lane-title">
              <span class="lane-idx">L1</span>
              {OSCILLOSCOPE_CHANNEL_GROUPS[vm.channelGroup()].label}
            </span>
            <div id="detachedOscCursorReadout" class="lane-readouts">
              <Show
                when={vm.cursorReadout()}
                fallback={<span style={{ color: 'var(--text-muted)' }}>滚轮缩放 · 点击定格游标</span>}
              >
                {(r) => (
                  <For each={r().traces.slice(0, 4)}>
                    {(tr) => (
                      <span class="ch-val">
                        <span class="ch-dot" style={{ background: tr.color }} />
                        <span>{tr.label}</span>
                        <b style={{ color: 'var(--text-primary)' }}>
                          {Number.isFinite(tr.valueB) ? tr.valueB.toFixed(1) : '—'}
                        </b>
                      </span>
                    )}
                  </For>
                )}
              </Show>
            </div>
          </div>
          <div class="lane-plot">
            <canvas ref={waveformCanvasRef} id="detachedOscWaveform" />
          </div>
        </div>

        {/* Bottom 2x2 Friction Circles */}
        <div class="state-space-panel" style={{ height: '190px' }}>
          <div class="ss-header">
            <span class="mono" style={{ 'font-size': '10.5px', color: 'var(--text-primary)' }}>
              2×2 呼吸摩擦圆 · 二进制同步
            </span>
            <div id="detachedOscScorecard" class="ss-summary">
              <Show when={vm.frictionState()} fallback={<span>等待数据…</span>}>
                {(fs) => (
                  <For each={fs().corners}>
                    {(c) => (
                      <span>
                        {c.key} <b style={{ color: 'var(--text-primary)' }}>{Math.round(c.usage * 100)}%</b>
                      </span>
                    )}
                  </For>
                )}
              </Show>
            </div>
          </div>
          <div class="ss-body">
            <canvas ref={frictionCanvasRef} id="detachedOscFriction" class="ss-canvas" />
          </div>
        </div>
      </div>
    </main>
  );
}
