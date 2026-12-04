import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js';
import type { CameraPresetName } from '@fs01/renderer';
import type { WorkbenchStore } from '../stores/workbench-types';
import {
  cyclePlaybackRate,
  isPlaybackRateActive,
  stepPlaybackRate,
} from '../../domain/rules';

export interface TopBarProps {
  store: WorkbenchStore;
}

const CAMERA_PRESETS: ReadonlyArray<{ id: CameraPresetName; label: string; key: string }> = [
  { id: 'threeQuarter', label: '三分之四', key: '1' },
  { id: 'side', label: '侧视', key: '2' },
  { id: 'front', label: '前视', key: '3' },
  { id: 'rear', label: '后视', key: '4' },
  { id: 'top', label: '顶视', key: '5' },
];

const CUTAWAY_PRESETS: ReadonlyArray<{ id: CameraPresetName; label: string }> = [
  { id: 'inspectSteering', label: '转向剖视' },
  { id: 'inspectDrivetrain', label: '传动剖视' },
  { id: 'inspectArb', label: '前ARB剖视' },
  { id: 'inspectArbRear', label: '后ARB剖视' },
];

export function TopBar(props: TopBarProps) {
  const s = props.store;
  const t = s.telemetry;

  const [moreOpen, setMoreOpen] = createSignal(false);
  let overflowWrapRef: HTMLDivElement | undefined;

  createEffect(() => {
    if (!moreOpen()) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (overflowWrapRef && target instanceof Node && overflowWrapRef.contains(target)) {
        return;
      }
      setMoreOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMoreOpen(false);
      }
    };
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    onCleanup(() => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    });
  });

  const leftActive = () =>
    s.isMobileLayout() ? s.mobileDrawerOpen() && s.mobileDrawerSide() === 'left' : s.leftPanelOpen();
  const rightActive = () =>
    s.isMobileLayout() ? s.mobileDrawerOpen() && s.mobileDrawerSide() === 'right' : s.rightPanelOpen();

  const stepRate = (dir: -1 | 1) => {
    void s.setPlaybackRate(stepPlaybackRate(s.playbackRates, s.playbackRate(), dir));
  };

  const cycleRate = () => {
    void s.setPlaybackRate(cyclePlaybackRate(s.playbackRates, s.playbackRate()));
  };

  const selectCutaway = (preset: CameraPresetName) => {
    if (!s.view().xray) s.toggleXray();
    s.selectCameraPreset(preset);
  };

  const transportClass = () => {
    if (s.replaySession() !== null) return 'topbar-transport is-replay';
    if (!s.running()) return 'topbar-transport is-paused';
    return 'topbar-transport';
  };

  return (
    <>
      <header class="topbar" aria-label="实验台顶栏与播控条">
        <div class="brand">
          <div class="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 44 44" role="img">
              <path d="M7 27.5h12.4L33 12h5.4L24.6 32H7z" fill="currentColor" opacity=".95" />
              <path d="M9 21.5h8.2L25 8.5h5L16.7 25.5H9z" fill="currentColor" opacity=".5" />
              <path d="M25.5 32h11.8l2.7-4H28.2z" fill="var(--accent)" />
            </svg>
          </div>
          <div class="brand-text">
            <h1>
              FS-01 <span>动态实验台</span>
            </h1>
          </div>
        </div>

        <div class="topbar-center">
          <div
            id="topbarTransport"
            class={transportClass()}
            role="group"
            aria-label="仿真播放、倍速与单步回放控制"
          >
            <span class="live-dot" aria-hidden="true" />
            <button
              type="button"
              id="btnTopSimToggle"
              class="tr-btn tr-toggle"
              title="暂停 / 继续 (Space)"
              aria-label={s.running() && !s.replaySession() ? '暂停仿真 (Space)' : '继续仿真 (Space)'}
              onClick={() => void s.togglePlayPause()}
            >
              {s.running() && !s.replaySession() ? '暂停' : '继续'}
            </button>
            <button
              type="button"
              id="btnTopSimReset"
              class="tr-btn"
              title="重置实验姿态"
              aria-label="重置仿真姿态"
              onClick={() => void s.resetSimulation()}
            >
              重置
            </button>
            <button
              type="button"
              id="btnTopStepBack"
              class="tr-btn tr-step"
              title="单步回退 −10 ms ([ 或暂停后 ←)"
              aria-label="单步回退 10 毫秒"
              onClick={() => void s.stepFrame('backward')}
            >
              −10ms
            </button>
            <button
              type="button"
              id="btnTopStepForward"
              class="tr-btn tr-step"
              title="单步前进 +10 ms (] 或暂停后 →)"
              aria-label="单步前进 10 毫秒"
              onClick={() => void s.stepFrame('forward')}
            >
              +10ms
            </button>

            <div class="tr-speed-pills" role="group" aria-label="六档播放倍速">
              <For each={s.playbackRates}>
                {(rate) => (
                  <button
                    type="button"
                    class={
                      isPlaybackRateActive(s.playbackRate(), rate)
                        ? 'tr-rate-btn is-active'
                        : 'tr-rate-btn'
                    }
                    data-playback-rate={rate}
                    aria-pressed={isPlaybackRateActive(s.playbackRate(), rate)}
                    onClick={() => void s.setPlaybackRate(rate)}
                  >
                    {rate}×
                  </button>
                )}
              </For>
            </div>

            <div class="tr-speed-compact" role="group" aria-label="紧凑倍速调节">
              <button
                type="button"
                id="btnTopSpeedDown"
                class="tr-spd-btn"
                aria-label="降低倍速"
                onClick={() => stepRate(-1)}
              >
                −
              </button>
              <button
                type="button"
                id="btnTopSpeedCycle"
                class="tr-spd-val"
                aria-label={`当前播放倍率 ${s.playbackRate()}×，点击切换`}
                onClick={cycleRate}
              >
                {s.playbackRate()}×
              </button>
              <button
                type="button"
                id="btnTopSpeedUp"
                class="tr-spd-btn"
                aria-label="提高倍速"
                onClick={() => stepRate(1)}
              >
                +
              </button>
            </div>

            <span id="topSimClock" class="tr-clock">
              {t.simTime().toFixed(3)} s
            </span>

            <Show when={s.isFrozen()}>
              <span id="topReplayBadge" class="tr-replay-pill">
                {s.replaySession() !== null ? '回放定格' : '暂停定格'}
              </span>
            </Show>

            <Show when={s.replaySession() !== null}>
              <button
                type="button"
                id="btnTopReplayLive"
                class="tr-live-btn"
                title="退出回放定格并回到实时"
                onClick={() => void s.closeReplay()}
              >
                回实时
              </button>
            </Show>
          </div>
        </div>

        <div class="topbar-actions">
          <button
            type="button"
            id="btnOscToggle"
            class={s.oscilloscopeOpen() ? 'text-btn is-active' : 'text-btn'}
            title="底部 100 Hz GPU 示波坞与 2×2 摩擦圆 (O)"
            aria-controls="oscDock"
            aria-expanded={s.oscilloscopeOpen()}
            aria-pressed={s.oscilloscopeOpen()}
            onClick={() => s.toggleOscilloscope()}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M3 12h3.5l2.2-6 3.6 12 2.4-7.5 1.8 1.5H21" />
            </svg>
            <span class="btn-label">示波坞</span>
            <Show when={s.oscilloscope.sampleCount() > 0}>
              <span class="osc-count-badge">
                {s.oscilloscope.sourceMode() === 'file' ? 'FILE' : s.oscilloscope.sampleCount()}
              </span>
            </Show>
          </button>

          <button
            type="button"
            id="btnCarpetToggle"
            class={s.carpetPlotOpen() ? 'text-btn is-active' : 'text-btn'}
            title="双参数调校响应曲面热力图 Carpet Plot (C)"
            aria-controls="sweepModal"
            aria-expanded={s.carpetPlotOpen()}
            aria-pressed={s.carpetPlotOpen()}
            onClick={() => s.toggleCarpetPlot()}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <rect x="3" y="3" width="7" height="7" rx="1" />
              <rect x="14" y="3" width="7" height="7" rx="1" />
              <rect x="3" y="14" width="7" height="7" rx="1" />
              <rect x="14" y="14" width="7" height="7" rx="1" />
            </svg>
            <span class="btn-label">热力图</span>
            <Show when={s.sweep.status() === 'running'}>
              <span class="osc-count-badge">
                {s.sweep.completedCells()}/{s.sweep.totalCells()}
              </span>
            </Show>
          </button>

          <button
            type="button"
            id="btnSelfTest"
            class="text-btn"
            title="运行 30 项物理自检（14 静态 + 16 动态）"
            onClick={() => void s.runSelfTests()}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M9 11l3 3L22 4" />
              <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
            </svg>
            <span class="btn-label">自检</span>
          </button>

          <span class="topbar-sep" aria-hidden="true" />

          <button
            type="button"
            id="btnToggleControls"
            class={leftActive() ? 'text-btn is-active' : 'text-btn'}
            aria-controls="panelControls"
            aria-expanded={leftActive()}
            onClick={() => s.toggleLeftPanel()}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M4 7h10M18 7h2M4 17h2M10 17h10" />
              <circle cx="16" cy="7" r="2" />
              <circle cx="8" cy="17" r="2" />
            </svg>
            <span class="btn-label">实验台</span>
          </button>

          <button
            type="button"
            id="btnToggleTelemetry"
            class={rightActive() ? 'text-btn is-active' : 'text-btn'}
            aria-controls="panelTelemetry"
            aria-expanded={rightActive()}
            onClick={() => s.toggleRightPanel()}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M4 19V5M4 19h16" />
              <path d="M7.5 15.5l3.2-4 2.6 2.2 4.2-6" />
            </svg>
            <span class="btn-label">遥测</span>
          </button>

          <span class="topbar-sep" aria-hidden="true" />

          <div class="topbar-overflow" ref={overflowWrapRef}>
            <button
              type="button"
              id="btnTopMore"
              class={moreOpen() ? 'text-btn is-active' : 'text-btn'}
              title="更多操作"
              aria-label="更多"
              aria-haspopup="menu"
              aria-expanded={moreOpen()}
              aria-controls="topbarOverflowMenu"
              onClick={() => setMoreOpen((open) => !open)}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none" />
                <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
                <circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none" />
              </svg>
              <span class="btn-label">更多</span>
            </button>

            <div
              id="topbarOverflowMenu"
              class={moreOpen() ? 'topbar-overflow-menu is-open' : 'topbar-overflow-menu'}
              role="menu"
              aria-label="更多顶栏操作"
              aria-hidden={!moreOpen()}
            >
              <button
                type="button"
                id="btnScreenshot"
                class="topbar-menu-item is-accent"
                role="menuitem"
                title="导出工程遥测海报 PNG"
                onClick={() => {
                  setMoreOpen(false);
                  void s.exportScreenshot(true).catch((err) => {
                    s.showToast(`截图失败：${err instanceof Error ? err.message : String(err)}`);
                  });
                }}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                  <circle cx="12" cy="13" r="4" />
                </svg>
                <span>导出海报 PNG</span>
              </button>

              <Show when={s.capabilities().nativeFileDialog}>
                <button
                  type="button"
                  id="btnTopOpenSetup"
                  class="topbar-menu-item"
                  role="menuitem"
                  title="通过系统原生对话框打开五层调车单 .json（§8.6.2）"
                  onClick={() => {
                    setMoreOpen(false);
                    void s.importSetupJsonFromNativeDialog().catch((err) => {
                      s.showToast(`打开调校单失败：${err instanceof Error ? err.message : String(err)}`);
                    });
                  }}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                  </svg>
                  <span>打开调校单</span>
                </button>
              </Show>
            </div>
          </div>
        </div>
      </header>

      <div class="bottom-bar" role="toolbar" aria-label="相机预设、剖视与透视工具栏">
        <div class="tool-group" role="group" aria-label="标准相机预设 1 至 5">
          <For each={CAMERA_PRESETS}>
            {(preset) => (
              <button
                type="button"
                class={
                  s.cameraMode() === 'preset' && s.cameraPreset() === preset.id
                    ? 'tool-btn is-active'
                    : 'tool-btn'
                }
                data-camera={preset.id}
                title={`${preset.label} (${preset.key})`}
                aria-pressed={s.cameraMode() === 'preset' && s.cameraPreset() === preset.id}
                onClick={() => s.selectCameraPreset(preset.id)}
              >
                {preset.label}
              </button>
            )}
          </For>
        </div>

        <span class="tool-sep" aria-hidden="true" />

        <div class="tool-group" role="group" aria-label="四组机构剖视相机">
          <For each={CUTAWAY_PRESETS}>
            {(preset) => (
              <button
                type="button"
                class={s.cameraPreset() === preset.id ? 'tool-btn is-active' : 'tool-btn'}
                data-camera={preset.id}
                aria-pressed={s.cameraPreset() === preset.id}
                onClick={() => selectCutaway(preset.id)}
              >
                {preset.label}
              </button>
            )}
          </For>
        </div>

        <span class="tool-sep" aria-hidden="true" />

        <div class="tool-group" role="group" aria-label="相机跟踪模式与透视">
          <button
            type="button"
            class={s.cameraMode() === 'followOrbit' ? 'tool-btn is-active' : 'tool-btn'}
            data-camera-mode="followOrbit"
            aria-pressed={s.cameraMode() === 'followOrbit'}
            onClick={() => s.selectCameraMode('followOrbit')}
          >
            环绕跟随
          </button>
          <button
            type="button"
            class={s.cameraMode() === 'chase' ? 'tool-btn is-active' : 'tool-btn'}
            data-camera-mode="chase"
            aria-pressed={s.cameraMode() === 'chase'}
            onClick={() => s.selectCameraMode('chase')}
          >
            追尾
          </button>
          <button
            type="button"
            id="btnXray"
            class={s.view().xray ? 'tool-btn is-active' : 'tool-btn'}
            title="车身透视剖视 (X)"
            aria-pressed={s.view().xray}
            onClick={() => s.toggleXray()}
          >
            透视
          </button>
        </div>
      </div>
    </>
  );
}
