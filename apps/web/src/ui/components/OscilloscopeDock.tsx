import { Show } from 'solid-js';
import type { WorkbenchStore } from '../stores/workbench-types';
import { isTauriDesktop } from '../../platform/desktop';
import { createDockOscilloscopeViewModel } from '../../domain/replay/controller';
import { OscilloscopeView, type OscilloscopeViewIds } from './OscilloscopeView';
import type { OscilloscopePalette } from '@fs01/oscilloscope';

export interface OscilloscopeDockProps {
  store: WorkbenchStore;
  palette: OscilloscopePalette;
}

const DOCK_OSC_IDS: OscilloscopeViewIds = {
  root: 'oscDock',
  modeBadge: 'oscModeBadge',
  zoomInBtn: 'btnOscZoomIn',
  zoomOutBtn: 'btnOscZoomOut',
  resetViewBtn: 'btnOscResetView',
  stats: 'oscWindowBadge',
  returnLiveBtn: 'btnOscReturnLive',
  popoutBtn: 'btnOscPopout',
  closeBtn: 'btnOscDockClose',
  pinABtn: 'btnOscPinA',
  clearABtn: 'btnOscClearA',
  compareToggleBtn: 'btnOscCompareToggle',
  waveformCanvas: 'oscWaveformCanvas',
  cursorReadout: 'oscCursorReadout',
  frictionCanvas: 'oscFrictionCanvas',
  scorecard: 'oscScorecard',
};

function OscilloscopeDockInner(props: OscilloscopeDockProps) {
  const s = props.store;
  const osc = s.oscilloscope;
  let replayFileInputRef: HTMLInputElement | undefined;

  const model = createDockOscilloscopeViewModel(osc, {
    units: () => s.view().units,
    running: () => s.running(),
    isReplaySession: () => s.replaySession() !== null,
  });

  const handleImportReplayFile = async (e: Event) => {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    try {
      await osc.importReplayFile(file);
    } catch (err) {
      s.showToast(`导入回放失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleExport = async (format: 'fs01replay' | 'csv', compression: 'gzip' | 'none') => {
    try {
      await osc.exportReplayFile(format, compression, true);
    } catch (err) {
      s.showToast(`导出失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handlePopout = () => {
    void s.popoutOscilloscope().catch((err) => {
      s.showToast(`独立副屏弹出失败：${err instanceof Error ? err.message : String(err)}`);
    });
  };

  return (
    <OscilloscopeView
      variant="dock"
      model={model}
      ids={DOCK_OSC_IDS}
      palette={props.palette}
      onPopout={isTauriDesktop() ? handlePopout : undefined}
      onClose={() => s.setOscilloscopeOpen(false)}
      toolbarRight={
        <div class="osc-io-group" role="group" aria-label="回放文件导出与导入">
          <button
            type="button"
            id="btnExportReplayGzip"
            class="osc-btn"
            disabled={osc.busyIo() || osc.sampleCount() === 0}
            title="后台 Worker 异步导出 gzip 压缩 .fs01replay"
            onClick={() => void handleExport('fs01replay', 'gzip')}
          >
            .fs01replay (gz)
          </button>
          <button
            type="button"
            id="btnExportReplayRaw"
            class="osc-btn"
            disabled={osc.busyIo() || osc.sampleCount() === 0}
            title="后台 Worker 异步导出原始未压缩 .fs01replay"
            onClick={() => void handleExport('fs01replay', 'none')}
          >
            .fs01replay (raw)
          </button>
          <button
            type="button"
            id="btnExportCsv"
            class="osc-btn"
            disabled={osc.busyIo() || osc.sampleCount() === 0}
            title="后台 Worker 异步导出 100 Hz .csv 表格"
            onClick={() => void handleExport('csv', 'none')}
          >
            .csv
          </button>
          <button
            type="button"
            id="btnImportReplay"
            class="osc-btn is-accent"
            disabled={osc.busyIo()}
            title="导入 .fs01replay 文件（独立回放隔离，不污染实时仿真）"
            onClick={() => {
              if (isTauriDesktop()) {
                void osc.openReplayFromNativeDialog().catch((err) => {
                  s.showToast(`导入回放失败：${err instanceof Error ? err.message : String(err)}`);
                });
              } else {
                replayFileInputRef?.click();
              }
            }}
          >
            导入回放
          </button>
          <input
            ref={replayFileInputRef}
            id="replayFileInput"
            type="file"
            accept=".fs01replay,.bin,.gz,application/octet-stream"
            hidden
            onChange={(e) => void handleImportReplayFile(e)}
          />
        </div>
      }
    />
  );
}

export function OscilloscopeDock(props: OscilloscopeDockProps) {
  return (
    <Show when={props.store.oscilloscopeOpen()}>
      <Show
        when={!props.store.oscilloscopeDetached()}
        fallback={
          <section id="oscDockDetachedBanner" class="osc-dock is-detached-placeholder" aria-label="独立副屏示波坞占位条">
            <div class="osc-dock-bar">
              <span class="osc-mode-badge is-live">副屏独立窗口运行中 · 二进制直传</span>
              <span class="osc-bar-spacer" />
              <button
                type="button"
                id="btnOscRedock"
                class="osc-btn is-accent"
                onClick={() => void props.store.redockOscilloscope()}
              >
                回归主窗
              </button>
            </div>
          </section>
        }
      >
        <OscilloscopeDockInner store={props.store} palette={props.palette} />
      </Show>
    </Show>
  );
}
