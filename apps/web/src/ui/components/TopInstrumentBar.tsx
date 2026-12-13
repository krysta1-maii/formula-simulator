import { For, Show, createEffect, createSignal, onCleanup } from 'solid-js';
import { TELEMETRY_SAMPLE_V6_WORD_COUNT, asSimTimeSec, type ReplayExportFormat } from '@fs01/protocol';
import { APP_VERSION } from '../../domain/persistence/defaults';
import {
  resolveStorePermissions,
  resolveStoreSourceMode,
  useExcitationTabs,
  useOscilloscopeStack,
  usePhysics,
  usePlayback,
  useSetupTabs,
  useSweep,
  useViewport,
  useWorkstation,
} from '../../domain/workstation';
import { jumpToParameterPath } from './param-metadata';
import { collectAllViolationJumpTargets } from './viewport-labels';
import { LoadingSpinner } from './LoadingSpinner';

export function createEscapeDismissHandler(onDismiss: () => void): (e: KeyboardEvent) => void {
  return (e: KeyboardEvent) => {
    if (e.key === 'Escape' && !e.defaultPrevented) {
      e.preventDefault();
      e.stopPropagation();
      onDismiss();
    }
  };
}

export function TopInstrumentBar() {
  const store = useWorkstation();
  const physics = usePhysics();
  const playback = usePlayback();
  const viewport = useViewport();
  const setupTabs = useSetupTabs();
  const excTabs = useExcitationTabs();
  const osc = useOscilloscopeStack();
  const sweep = useSweep();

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
    const onKey = createEscapeDismissHandler(() => setExportOpen(false));
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    onCleanup(() => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    });
  });

  const permissions = () => resolveStorePermissions(store);
  const sourceMode = () => resolveStoreSourceMode(store);
  const isImportedReadonly = () => sourceMode() === 'imported-readonly';
  const isSuspended = () => sourceMode() === 'live-suspended';
  const isSolving = () => physics.status() === 'solving';
  const hasSolvedSnapshot = () => {
    const snap = typeof physics.solvedSnapshot === 'function' ? physics.solvedSnapshot() : null;
    const status = physics.status();
    return (
      snap !== null
      && snap.bundle.tracks.length > 0
      && (status === 'ready' || status === 'partial_diverged')
    );
  };
  const canExportPoster = () => permissions().canExportPoster;
  const isExportingPoster = () => Boolean(viewport.exportingPoster?.());
  const ioBusy = () => osc.busyIo() || isExportingPoster();
  const canExportTrajectory = () =>
    permissions().canExportTrajectory && hasSolvedSnapshot() && !ioBusy();
  const posterDisabled = () => !canExportPoster() || ioBusy();

  const exportDisabledTitle = (targetLabel: string): string => {
    if (isSuspended()) {
      return `物理未闭合挂起态不可导出${targetLabel}，请先修复冲突参数`;
    }
    if (isSolving()) {
      return `轨迹正在求解中，请等待求解完成后再导出${targetLabel}`;
    }
    return `尚无已求解轨迹快照，请等待求解完成后再导出${targetLabel}`;
  };

  const switchWorkspaceMode = (mode: 'rig' | 'sweep') => {
    if (store.transitionWorkspaceMode) {
      store.transitionWorkspaceMode(mode);
    } else {
      store.setWorkspaceMode(mode);
    }
  };

  const handleExport = async (format: ReplayExportFormat) => {
    setExportOpen(false);
    if (!canExportTrajectory()) {
      if (!isSuspended() && !ioBusy()) {
        store.showToast(
          isSolving()
            ? '当前轨迹正在求解，请等待求解完成后再导出'
            : '尚无已求解轨迹快照，请等待求解完成后再导出',
        );
      }
      return;
    }
    try {
      await osc.exportReplayFile(format, 'none', true);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      store.showToast(`导出失败：${msg}`);
    }
  };

  const parquetSupported = () =>
    Boolean(store.capabilities().nativeParquetExport) && Boolean(sweep.hasNativeParquetExport);

  const handleExportParquet = async () => {
    setExportOpen(false);
    if (!parquetSupported()) {
      store.showToast('Parquet 导出仅在原生桌面端（Tauri）宿主可用');
      return;
    }
    if (!sweep.hasResult()) {
      store.showToast('请先在双参热力图室运行一次扫掠后再导出 Parquet');
      return;
    }
    await sweep.exportParquet();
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
  const isDeparted = () => !isSuspended() && departure().kind !== 'none';

  const handleDepartureLampClick = () => {
    if (isSuspended()) {
      if (store.workspaceMode() !== 'rig') {
        store.setWorkspaceMode('rig');
      }
      const targets = collectAllViolationJumpTargets(physics.feasibilityReport().violations);
      const first = targets[0];
      if (!first || !jumpToParameterPath(store, first.path)) {
        if (first?.kind === 'setup' && first.subsystemId) {
          setupTabs.openTab(first.subsystemId);
          store.setLeftBenchMode('setup');
        } else {
          store.setLeftBenchMode('excitation');
        }
      }
      return;
    }
    if (!isDeparted()) {
      store.showToast('当前抓地正常，未检出失控事件');
      return;
    }
    if (store.workspaceMode() !== 'rig') {
      store.setWorkspaceMode('rig');
    }
    const flag = osc.keypoints().find((k) => k.kind === 'departure');
    if (flag) {
      playback.seekAndPause(flag.simTimeSec);
    } else if (departure().triggerTimeS !== null) {
      osc.jumpToFlag(asSimTimeSec(departure().triggerTimeS!));
    } else {
      store.showToast(`失控诊断：${departure().reason}`);
    }
  };

  const selfTestStatusClass = () => {
    const r = store.selfTestReport();
    if (!r) return 'act-btn ghost mono';
    return r.allPass ? 'act-btn ghost pass mono' : 'act-btn ghost fail mono';
  };

  const lampClass = () => {
    if (isSuspended() || isDeparted()) return 'status-lamp';
    return 'status-lamp nominal';
  };

  return (
    <header id="topInstrumentBar" class="top-bar">
      <div class="brand-block">
        <div class="brand-mark">F1</div>
        <span class="brand-title">FS-01</span>
        <span class="brand-ver">v{APP_VERSION}</span>
      </div>

      <div
        class="preset-field"
        title={
          isImportedReadonly()
            ? '文件回放只读模式已锁定，请先克隆或退出回放'
            : '车辆调校命名预设（VehicleSpecV1 + SetupV1 · 全字段对齐）'
        }
      >
        <span class="preset-label">调校</span>
        <select
          id="tuningPresetSelect"
          class="preset-select"
          aria-label="车辆调校预设"
          disabled={isImportedReadonly()}
          aria-disabled={isImportedReadonly() ? 'true' : undefined}
          value={setupTabs.alignedPresetId() ?? ''}
          onChange={(e) => {
            if (isImportedReadonly()) {
              e.currentTarget.value = setupTabs.alignedPresetId() ?? '';
              return;
            }
            const id = e.currentTarget.value;
            if (id) setupTabs.applyPreset(id);
          }}
        >
          <Show when={!setupTabs.alignedPresetId()}>
            <option value="">自定义调校</option>
          </Show>
          <For each={setupTabs.presets()}>
            {(preset) => <option value={preset.id}>{preset.name}</option>}
          </For>
        </select>
      </div>

      <div
        class="preset-field"
        title={
          isImportedReadonly()
            ? '文件回放只读模式已锁定，请先克隆或退出回放'
            : '激励编排预设（BoundaryConditionV1 + ExcitationFunctionsV1 · 全字段对齐）'
        }
      >
        <span class="preset-label">激励</span>
        <select
          id="excitationPresetSelect"
          class="preset-select"
          aria-label="激励编排预设"
          disabled={isImportedReadonly()}
          aria-disabled={isImportedReadonly() ? 'true' : undefined}
          value={excTabs.alignedPresetId() ?? ''}
          onChange={(e) => {
            if (isImportedReadonly()) {
              e.currentTarget.value = excTabs.alignedPresetId() ?? '';
              return;
            }
            const id = e.currentTarget.value;
            if (id) excTabs.applyPreset(id);
          }}
        >
          <Show when={!excTabs.alignedPresetId()}>
            <option value="">自定义激励</option>
          </Show>
          <For each={excTabs.presets()}>
            {(preset) => <option value={preset.id}>{preset.name}</option>}
          </For>
        </select>
      </div>

      <div class="bar-divider" />

      <button
        id="departureLamp"
        type="button"
        class={lampClass()}
        title={
          isSuspended()
            ? '当前参数处于物理不可行暂态：点击定位冲突参数标签'
            : isDeparted()
              ? '点击时间定位并暂停至失控发生时刻（不修改 3D 图层）'
              : '当前车辆处于抓地包络内'
        }
        onClick={handleDepartureLampClick}
      >
        <span class="lamp-dot" />
        <span class="mono">
          <Show
            when={isSuspended()}
            fallback={
              <Show when={isDeparted()} fallback="抓地正常">
                ⚠ 已失控
                <span class="lamp-detail">: {departure().reason}</span>
                <Show when={departure().triggerTimeS !== null}>
                  {' '}t={departure().triggerTimeS?.toFixed(2) ?? ''}s
                </Show>
              </Show>
            }
          >
            ⚠ 物理未闭合
            <span class="lamp-detail">
              : {physics.feasibilityReport().violations.length} 项约束冲突
            </span>
          </Show>
        </span>
      </button>

      <div class="bar-spacer" />

      <div
        ref={(el) => {
          exportWrapRef = el;
        }}
        class="dropdown-wrap"
      >
        <button
          id="btnReplayIo"
          type="button"
          class="act-btn ghost"
          aria-haspopup="menu"
          aria-expanded={exportOpen()}
          disabled={ioBusy()}
          aria-busy={ioBusy() ? 'true' : undefined}
          title="回放与遥测数据导出、载入，以及工程海报截图"
          onClick={() => {
            if (ioBusy()) return;
            setExportOpen((v) => !v);
          }}
        >
          <Show when={ioBusy()}>
            <LoadingSpinner size="xs" tone="amber" />
          </Show>
          <span>{ioBusy() ? '数据存取' : '数据存取 ▾'}</span>
        </button>
        <div id="exportPop" class={exportOpen() ? 'export-pop open' : 'export-pop'} role="menu">
          <div class="menu-cap">导出</div>
          <button
            id="btnExportReplay"
            type="button"
            role="menuitem"
            class="export-item"
            disabled={!canExportTrajectory()}
            aria-disabled={!canExportTrajectory() ? 'true' : undefined}
            title={
              canExportTrajectory()
                ? '导出当前聚焦轨或对比轨的 .fs01replay 工程回放包'
                : exportDisabledTitle('轨迹')
            }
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
            disabled={!canExportTrajectory()}
            aria-disabled={!canExportTrajectory() ? 'true' : undefined}
            title={
              canExportTrajectory()
                ? `导出当前聚焦轨 ${TELEMETRY_SAMPLE_V6_WORD_COUNT} 列遥测表 (.csv)`
                : exportDisabledTitle('遥测')
            }
            onClick={() => void handleExport('csv')}
          >
            <span>导出 {TELEMETRY_SAMPLE_V6_WORD_COUNT} 列遥测表</span>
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
            disabled={posterDisabled()}
            aria-disabled={posterDisabled() ? 'true' : undefined}
            aria-busy={isExportingPoster() ? 'true' : undefined}
            title={
              store.workspaceMode() !== 'rig'
                ? '切回 3D 实验台即可导出工程海报'
                : isSuspended()
                  ? '物理未闭合挂起态不可导出工程海报，请先修复冲突参数'
                  : isExportingPoster()
                    ? '正在渲染并导出工程海报…'
                    : '输出高分辨率无UI工程海报截图'
            }
            onClick={() => {
              if (posterDisabled()) return;
              setExportOpen(false);
              void store.exportPoster({ download: true });
            }}
          >
            <span class={isExportingPoster() ? 'fs01-inline-busy' : undefined}>
              <Show when={isExportingPoster()}>
                <LoadingSpinner size="xs" tone="amber" />
              </Show>
              <span>工程海报截图</span>
            </span>
            <span class="mono">{isExportingPoster() ? '导出中…' : '.png'}</span>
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
          ref={(el) => {
            replayFileInputRef = el;
          }}
          type="file"
          accept=".fs01replay"
          style={{ display: 'none' }}
          onChange={(e) => void handleFileChange(e)}
        />
      </div>

      <button
        id="btnSelfTest"
        type="button"
        class={selfTestStatusClass()}
        disabled={store.selfTestLoading()}
        aria-busy={store.selfTestLoading() ? 'true' : undefined}
        title={
          store.selfTestLoading()
            ? '正在后台执行 31 项物理自检，请稍候…'
            : '执行并查看 31 项物理自检报告'
        }
        onClick={() => {
          if (store.selfTestLoading()) {
            store.setSelfTestOpen(true);
            return;
          }
          if (store.selfTestReport()) {
            store.setSelfTestOpen(true);
          } else {
            void store.runSelfTests();
          }
        }}
      >
        <Show when={store.selfTestLoading()}>
          <LoadingSpinner size="xs" tone="amber" />
        </Show>
        <Show when={!store.selfTestLoading() ? store.selfTestReport() : null}>
          {(r) => <span class={r().allPass ? 'pass-dot' : 'fail-dot'} />}
        </Show>
        <span>
          {store.selfTestLoading()
            ? '自检运行中…'
            : store.selfTestReport()
              ? store.selfTestReport()!.allPass
                ? '31项自检 PASS'
                : `自检 ${store.selfTestReport()!.passed}/${store.selfTestReport()!.total}`
              : '31项自检'}
        </span>
      </button>

      <div class="bar-divider" />

      <div class="workspace-switch" role="tablist" aria-label="工作区切换">
        <button
          id="wsMainBtn"
          type="button"
          role="tab"
          aria-selected={store.workspaceMode() === 'rig'}
          class={store.workspaceMode() === 'rig' ? 'ws-tab active' : 'ws-tab'}
          onClick={() => switchWorkspaceMode('rig')}
        >
          台架<span class="ws-long">主工作区</span>
        </button>
        <button
          id="wsHeatmapBtn"
          type="button"
          role="tab"
          aria-selected={store.workspaceMode() === 'sweep'}
          class={store.workspaceMode() === 'sweep' ? 'ws-tab active' : 'ws-tab'}
          onClick={() => switchWorkspaceMode('sweep')}
        >
          <span class="ws-long">双参</span>热力图<span class="ws-long">室</span>
        </button>
      </div>

      <button
        id="btnGfxModal"
        type="button"
        class="gfx-btn"
        aria-haspopup="dialog"
        aria-expanded={viewport.graphicsPanelOpen()}
        onClick={() => viewport.toggleGraphicsPanel()}
      >
        ⚙ 图形画质
      </button>
    </header>
  );
}
