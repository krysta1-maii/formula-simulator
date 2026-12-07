import { For, Show, createEffect, createSignal, onCleanup } from 'solid-js';
import type { ReplayExportFormat } from '@fs01/protocol';
import {
  useExcitationTabs,
  useGraphicsSettings,
  useOscilloscopeStack,
  useSetupTabs,
  useWorkstation,
} from '../../domain/workstation';

/**
 * 44px Decluttered Top Instrument Bar (v0.10.0 Option A matte charcoal) housing:
 * - Brand + version (`FS-01 v0.10.1`)
 * - Vehicle tuning preset & excitation preset quick-selects
 * - Departure diagnosis status lamp (click jumps directly to fault frame via `jumpToFlag`)
 * - `数据存取` dropdown: `.fs01replay / CSV / Parquet` export, replay import & engineering poster PNG
 * - 30-item physics self-test trigger
 * - Workspace switcher (`[台架主工作区 | 双参热力图室]`) & `⚙ 图形画质` button
 * (Transport controls moved out to standalone `TimelineTransportBar` docked under the 3D stage!)
 */
export function TopInstrumentBar() {
  const store = useWorkstation();
  const setupTabs = useSetupTabs();
  const excTabs = useExcitationTabs();
  const osc = useOscilloscopeStack();
  const gfx = useGraphicsSettings();

  const [exportOpen, setExportOpen] = createSignal(false);
  let exportWrapRef: HTMLDivElement | undefined;
  let replayFileInputRef: HTMLInputElement | undefined;

  createEffect(() => {
    if (!exportOpen()) return;
    const onDown = (e: PointerEvent) => {
      if (exportWrapRef && !exportWrapRef.contains(e.target as Node)) {
        setExportOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExportOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    onCleanup(() => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    });
  });

  const handleExport = async (format: ReplayExportFormat) => {
    setExportOpen(false);
    try {
      await osc.exportReplayFile(format, 'none', true);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      store.showToast(`导出失败：${msg}`);
    }
  };

  const parquetSupported = () =>
    store.capabilities().nativeSweep && store.sweep.isNativeBackend();

  const handleExportParquet = async () => {
    setExportOpen(false);
    if (!parquetSupported()) {
      store.showToast('Parquet 导出仅在原生桌面端（Tauri）宿主可用');
      return;
    }
    if (!store.sweep.getCompletedResult()) {
      store.showToast('请先在双参热力图室运行一次扫掠后再导出 Parquet');
      return;
    }
    try {
      await store.sweep.exportParquet();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      store.showToast(`Parquet 导出失败：${msg}`);
    }
  };

  const handleImportClick = async () => {
    setExportOpen(false);
    if (store.capabilities().nativeFileDialog) {
      try {
        await osc.openNativeReplayFile();
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        store.showToast(`回放导入失败：${msg}`);
      }
    } else {
      replayFileInputRef?.click();
    }
  };

  const handleFileChange = async (e: Event & { currentTarget: HTMLInputElement }) => {
    const file = e.currentTarget.files?.[0];
    e.currentTarget.value = '';
    if (!file) return;
    try {
      await osc.importReplayFile(file, file.name);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      store.showToast(`回放导入失败：${msg}`);
    }
  };

  const departure = () => osc.departureDiagnosis();
  const isDeparted = () => departure().kind !== 'none';

  const handleDepartureLampClick = () => {
    const flag = osc.keypoints().find((k) => k.kind === 'departure') ?? osc.keypoints()[0];
    if (flag) {
      void osc.jumpToFlag(flag);
    } else {
      store.showToast(isDeparted() ? `失控诊断：${departure().reason}` : '当前抓地正常，未检出失控事件');
    }
  };

  const selfTestStatusClass = () => {
    const r = store.selfTestReport();
    if (!r) return 'act-btn ghost mono';
    return r.allPass ? 'act-btn ghost pass mono' : 'act-btn ghost fail mono';
  };

  return (
    <header id="topInstrumentBar" class="top-bar">
      {/* Brand Block */}
      <div class="brand-block">
        <div class="brand-mark">F1</div>
        <span class="brand-title">FS-01</span>
        <span class="brand-ver">v0.10.1</span>
      </div>

      {/* Vehicle Tuning Preset Quick-Select */}
      <div class="preset-field" title="车辆调校命名预设（SpecV3 + SetupV3）">
        <span class="preset-label">调校</span>
        <select
          id="tuningPresetSelect"
          class="preset-select"
          aria-label="车辆调校预设"
          value={setupTabs.activePresetId() ?? ''}
          onChange={(e) => {
            const id = e.currentTarget.value;
            if (id) void setupTabs.applyPreset(id);
          }}
        >
          <Show when={!setupTabs.activePresetId()}>
            <option value="">自定义调校</option>
          </Show>
          <For each={setupTabs.presets()}>
            {(preset) => <option value={preset.id}>{preset.name}</option>}
          </For>
        </select>
      </div>

      {/* Excitation Program Preset Quick-Select */}
      <div class="preset-field" title="激励编排预设（含初始稳态工况 ConditionV3）">
        <span class="preset-label">激励</span>
        <select
          id="excitationPresetSelect"
          class="preset-select"
          aria-label="激励编排预设"
          value={excTabs.activePresetId() ?? ''}
          onChange={(e) => {
            const id = e.currentTarget.value;
            if (id) void excTabs.applyPreset(id, { autoInject: false });
          }}
        >
          <Show when={!excTabs.activePresetId()}>
            <option value="">自定义激励</option>
          </Show>
          <For each={excTabs.presets()}>
            {(preset) => <option value={preset.id}>{preset.name}</option>}
          </For>
        </select>
      </div>

      <div class="bar-divider" />

      {/* Departure Status Lamp (click jumps directly to fault frame via jumpToFlag) */}
      <button
        id="departureLamp"
        type="button"
        class={isDeparted() ? 'status-lamp' : 'status-lamp nominal'}
        title={
          isDeparted()
            ? '点击瞬间跳帧定格至失控发生时刻并开启双层透视'
            : '当前车辆处于抓地包络内'
        }
        onClick={handleDepartureLampClick}
      >
        <span class="lamp-dot" />
        <span class="mono">
          <Show when={isDeparted()} fallback="抓地正常">
            ⚠ 已失控
            <span class="lamp-detail">: {departure().reason}</span>
            <Show when={departure().triggerTimeS !== null}>
              {' '}t={departure().triggerTimeS!.toFixed(2)}s
            </Show>
          </Show>
        </span>
      </button>

      <div class="bar-spacer" />

      {/* Data Export / Replay I/O Dropdown (CSS show/hide so menu ids stay in the DOM) */}
      <div ref={exportWrapRef} class="dropdown-wrap">
        <button
          id="btnReplayIo"
          type="button"
          class="act-btn ghost"
          aria-haspopup="menu"
          aria-expanded={exportOpen()}
          disabled={osc.busyIo()}
          title="回放与遥测数据导出、载入，以及工程海报截图"
          onClick={() => setExportOpen((v) => !v)}
        >
          数据存取 ▾
        </button>
        <div id="exportPop" class={exportOpen() ? 'export-pop open' : 'export-pop'} role="menu">
          <div class="menu-cap">导出</div>
          <button
            id="btnExportReplay"
            type="button"
            role="menuitem"
            class="export-item"
            onClick={() => void handleExport('fs01replay')}
          >
            <span>导出工程回放包</span>
            <span class="mono">.fs01replay</span>
          </button>
          <button
            id="btnExportCsv"
            type="button"
            role="menuitem"
            class="export-item"
            onClick={() => void handleExport('csv')}
          >
            <span>导出 84 列遥测表</span>
            <span class="mono">.csv</span>
          </button>
          <button
            id="btnExportParquet"
            type="button"
            role="menuitem"
            class="export-item"
            disabled={!parquetSupported()}
            aria-disabled={!parquetSupported()}
            title={
              parquetSupported()
                ? '导出当前完成的扫掠网格为 Apache Parquet 列式归档'
                : '仅原生桌面端（Tauri）宿主支持导出 .parquet 列式归档'
            }
            onClick={() => void handleExportParquet()}
          >
            <span>导出扫掠列式归档</span>
            <span class="mono">{parquetSupported() ? '.parquet' : '.parquet（仅桌面端）'}</span>
          </button>
          <button
            id="btnPoster"
            type="button"
            role="menuitem"
            class="export-item"
            title="输出高分辨率无UI工程海报截图"
            onClick={() => {
              setExportOpen(false);
              void store.exportPoster({ download: true });
            }}
          >
            <span>工程海报截图</span>
            <span class="mono">.png</span>
          </button>
          <div class="menu-cap">载入</div>
          <button
            id="btnImportReplay"
            type="button"
            role="menuitem"
            class="export-item"
            onClick={() => void handleImportClick()}
          >
            <span>载入本地回放文件…</span>
            <span class="mono">打开</span>
          </button>
        </div>
        <input
          ref={replayFileInputRef}
          type="file"
          accept=".fs01replay,.json"
          style={{ display: 'none' }}
          onChange={(e) => void handleFileChange(e)}
        />
      </div>

      {/* 30-item Physics Self-Test */}
      <button
        id="btnSelfTest"
        type="button"
        class={selfTestStatusClass()}
        title="执行并查看 30 项物理自检报告"
        onClick={() => {
          if (store.selfTestReport()) {
            store.setSelfTestOpen(true);
          } else {
            void store.runSelfTests();
          }
        }}
      >
        <Show when={store.selfTestReport()}>
          {(r) => <span class={r().allPass ? 'pass-dot' : 'fail-dot'} />}
        </Show>
        <span>
          {store.selfTestReport()
            ? store.selfTestReport()!.allPass
              ? '30项自检 PASS'
              : `自检 ${store.selfTestReport()!.passed}/${store.selfTestReport()!.total}`
            : '30项自检'}
        </span>
      </button>

      <div class="bar-divider" />

      {/* Workspace Switcher */}
      <div class="workspace-switch" role="tablist" aria-label="工作区切换">
        <button
          id="wsMainBtn"
          type="button"
          role="tab"
          aria-selected={store.workspaceMode() === 'rig'}
          class={store.workspaceMode() === 'rig' ? 'ws-tab active' : 'ws-tab'}
          onClick={() => store.setWorkspaceMode('rig')}
        >
          台架<span class="ws-long">主工作区</span>
        </button>
        <button
          id="wsHeatmapBtn"
          type="button"
          role="tab"
          aria-selected={store.workspaceMode() === 'sweep'}
          class={store.workspaceMode() === 'sweep' ? 'ws-tab active' : 'ws-tab'}
          onClick={() => store.setWorkspaceMode('sweep')}
        >
          <span class="ws-long">双参</span>热力图<span class="ws-long">室</span>
        </button>
      </div>

      {/* Graphics Settings Modal Trigger */}
      <button
        id="btnGfxModal"
        type="button"
        class="gfx-btn"
        aria-haspopup="dialog"
        aria-expanded={gfx.panelOpen()}
        onClick={() => gfx.togglePanel()}
      >
        ⚙ 图形画质
      </button>
    </header>
  );
}
