import { For, Show, createMemo, createSignal } from 'solid-js';
import { PRESET_OVERLAY_PALETTE } from '@fs01/oscilloscope';
import {
  useOscilloscopeStack,
  usePhysicsEpisode,
  useTimelineTransport,
} from '../../domain/workstation';

type StatusBadgeKind =
  | 'solving'
  | 'imported'
  | 'error'
  | 'diverged'
  | 'dirty'
  | 'compare'
  | 'steady'
  | 'dynamic';

interface StatusBadgeMeta {
  readonly kind: StatusBadgeKind;
  readonly label: string;
  readonly title: string;
}

interface CompareTrackOption {
  readonly id: string;
  readonly label: string;
  readonly color: string;
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Standalone v0.10.0 Timeline Transport Bar docked cleanly along the bottom edge of
 * the top-left 3D rig stage pane, bridging bottom-left inputs, 3D rig viewport,
 * and right oscilloscope timeline with 5 explicit control groups:
 * 1) Explicit status badge (`稳态配平` / `求解中 XX%` / `动态就绪` / `预设对比 (N)` /
 *    `文件回放 (只读)` / `待重算` / `发散截断` + `刹停截断`)
 * 2) Solve controls (`[↻ 重算]` amber ONLY when `isDirty` or `solving` + `[⚡ 自动]`)
 * 3) Standard transport (`[⏮ t=0]` / `[-10ms]` / `[▶ 播放 | ⏸ 暂停]` / `[+10ms]` / `[🔁 循环]` / `[1x]`)
 * 4) Draggable scrubber with active vs tail zone, keypoint/departure ticks, progressive buffer,
 *    and always-visible right-side monospace readout (never hidden at 1280px)
 * 5) Mode context pills (`3D 聚焦:` track switcher + `[退出对比]` or `[克隆为当前调校]` + `[退出回放]`)
 */
export function TimelineTransportBar() {
  const episode = usePhysicsEpisode();
  const transport = useTimelineTransport();
  const osc = useOscilloscopeStack();

  const [scrubbing, setScrubbing] = createSignal(false);
  let scrubberTrackRef: HTMLDivElement | undefined;
  let activePointerId: number | null = null;

  const isImported = () => episode.sourceKind() === 'imported-file';

  const compareTrackOptions = createMemo<readonly CompareTrackOption[]>(() => {
    if (isImported()) return [];
    const bundleTracks = episode.tracks();
    if (bundleTracks.length >= 2) {
      return bundleTracks.map((t, idx) => ({
        id: t.id,
        label: t.label,
        color: PRESET_OVERLAY_PALETTE[idx % PRESET_OVERLAY_PALETTE.length]!.color,
      }));
    }
    const compareResults = osc.compareResults();
    if (osc.sourceMode() === 'compare' && compareResults.length >= 2) {
      return compareResults.map((t, idx) => ({
        id: t.presetId,
        label: t.label,
        color: t.color || PRESET_OVERLAY_PALETTE[idx % PRESET_OVERLAY_PALETTE.length]!.color,
      }));
    }
    return [];
  });

  const isCompareMode = () => compareTrackOptions().length >= 2;
  const durationS = () => Math.max(0, transport.durationS());
  const activeDurationS = () => clamp(transport.activeDurationS(), 0, durationS());
  const isSteadyTrim = () => episode.mode() === 'steady_trim' || durationS() <= 0;
  const isPlaying = () => transport.playState() === 'playing';

  const isSolveAmber = () =>
    !isImported() && (episode.isDirty() || episode.status() === 'dirty' || episode.status() === 'solving');

  const statusBadge = createMemo<StatusBadgeMeta>(() => {
    const st = episode.status();
    if (st === 'solving') {
      const pct = Math.round(clamp(episode.progress(), 0, 1) * 100);
      return {
        kind: 'solving',
        label: `求解中 ${pct}%`,
        title: `正在分片求解物理周期轨迹（已解 ${episode.solvedSampleCount()} / ${episode.totalSampleCount()} 帧）`,
      };
    }
    if (isImported()) {
      const fileName = episode.importedFileName() ?? '.fs01replay';
      return {
        kind: 'imported',
        label: '文件回放 (只读)',
        title: `正在回放外部只读文件：${fileName}`,
      };
    }
    if (st === 'error') {
      return {
        kind: 'error',
        label: '求解异常',
        title: episode.failureReason() ?? '物理周期求解发生错误',
      };
    }
    if (st === 'partial_diverged') {
      return {
        kind: 'diverged',
        label: '发散截断',
        title: episode.failureReason() ?? '物理求解在部分时刻数值发散，已保留发散前有效轨迹',
      };
    }
    if (episode.isDirty() || st === 'dirty') {
      return {
        kind: 'dirty',
        label: '待重算',
        title: '调校参数、工况或激励曲线已改动，点击「重算」更新轨迹',
      };
    }
    if (isCompareMode()) {
      const n = compareTrackOptions().length;
      return {
        kind: 'compare',
        label: `预设对比 (${n})`,
        title: `同工况多预设对比模式（共 ${n} 套方案，下方可切换 3D 台架聚焦方案）`,
      };
    }
    if (episode.mode() === 'steady_trim') {
      return {
        kind: 'steady',
        label: '稳态配平',
        title: '无动态激励输入：当前为 t = 0 单帧即时稳态配平解',
      };
    }
    return {
      kind: 'dynamic',
      label: '动态就绪',
      title: `动态周期轨迹已就绪（总长 ${durationS().toFixed(2)} s · 主线程 O(1) 零 IPC 播放）`,
    };
  });

  const cursorPct = () => {
    const dur = durationS();
    if (dur <= 0) return 0;
    return clamp((transport.cursorTimeS() / dur) * 100, 0, 100);
  };

  const activeZonePct = () => {
    const dur = durationS();
    if (dur <= 0) return 0;
    const act = activeDurationS();
    if (act <= 0) return 100;
    return clamp((act / dur) * 100, 0, 100);
  };

  const bufferFillPct = () => {
    if (episode.status() === 'solving') {
      return clamp(episode.progress() * 100, 0, 100);
    }
    const total = episode.totalSampleCount();
    const solved = episode.solvedSampleCount();
    if (total > 0) {
      return clamp((solved / total) * 100, 0, 100);
    }
    return durationS() > 0 || episode.mode() === 'steady_trim' ? 100 : 0;
  };

  const keypointTicks = createMemo(() => {
    const dur = durationS();
    if (dur <= 0) return [];
    const kps = osc.keypoints();
    return kps
      .filter((kp) => Number.isFinite(kp.simTimeSec) && kp.simTimeSec >= 0 && kp.simTimeSec <= dur + 1e-6)
      .map((kp) => ({
        id: kp.id,
        kind: kp.kind,
        label: `${kp.symbol} ${kp.label} @ ${kp.simTimeSec.toFixed(2)}s`,
        color: kp.color,
        pct: clamp((kp.simTimeSec / dur) * 100, 0, 100),
      }));
  });

  const timeReadoutText = () => {
    if (isSteadyTrim()) {
      return 't = 0.000 s (稳态)';
    }
    return `t = ${transport.cursorTimeS().toFixed(3)} / ${durationS().toFixed(3)} s (#${transport.cursorSampleIndex()})`;
  };

  const seekFromClientX = (clientX: number, snap = true) => {
    if (!scrubberTrackRef || isSteadyTrim()) return;
    const rect = scrubberTrackRef.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = clamp((clientX - rect.left) / rect.width, 0, 1);
    transport.seekTime(ratio * durationS(), snap);
  };

  const handleScrubPointerDown = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (isSteadyTrim() || e.button !== 0) return;
    if (isPlaying()) {
      transport.pause();
    }
    activePointerId = e.pointerId;
    setScrubbing(true);
    e.currentTarget.setPointerCapture?.(e.pointerId);
    seekFromClientX(e.clientX, true);
  };

  const handleScrubPointerMove = (e: PointerEvent) => {
    if (!scrubbing() || activePointerId !== e.pointerId) return;
    seekFromClientX(e.clientX, true);
  };

  const handleScrubPointerUp = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (activePointerId !== e.pointerId) return;
    seekFromClientX(e.clientX, true);
    activePointerId = null;
    setScrubbing(false);
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    } catch {
      // Ignore if pointer capture already released.
    }
  };

  const handleScrubKeyDown = (e: KeyboardEvent) => {
    if (isSteadyTrim()) return;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      transport.step(e.shiftKey ? -10 : -1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      transport.step(e.shiftKey ? 10 : 1);
    } else if (e.key === 'Home') {
      e.preventDefault();
      transport.resetToStart();
    } else if (e.key === 'End') {
      e.preventDefault();
      transport.seekTime(durationS(), true);
    }
  };

  const solveBtnTitle = () => {
    if (isImported()) return '外部回放为只读快照，请先点击「克隆为当前调校」或「退出回放」';
    if (episode.status() === 'solving') return '正在求解物理周期轨迹…';
    if (episode.isDirty() || episode.status() === 'dirty') return '输入已改动，点击重算当前物理周期';
    return '重算当前物理周期轨迹';
  };

  const playPauseTitle = () => {
    if (isSteadyTrim()) {
      return '当前为稳态配平 (T=0)，请在左下「激励编排」添加激励维度或选择激励预设以启用动态播放';
    }
    return isPlaying() ? '暂停播放（Space）' : '播放物理周期轨迹（Space）';
  };

  const hasContextRow = () => isCompareMode() || isImported();

  return (
    <div
      id="timelineTransportBar"
      class="timeline-transport-bar"
      role="region"
      aria-label="统一过程播控栏"
      data-episode-mode={episode.mode()}
      data-episode-status={episode.status()}
      data-source-kind={episode.sourceKind()}
      data-play-state={transport.playState()}
    >
      {/* Row 1: Group 1 (Status Badge) + Group 2 (Solve Controls) + Group 3 (Standard Transport) */}
      <div class="ttb-row ttb-row-controls">
        {/* Group 1: Explicit Status Badge + Optional Truncated-by-Stop Indicator */}
        <div class="ttb-group ttb-status-group">
          <span
            id="transportStatusBadge"
            class={`ttb-badge ttb-badge-${statusBadge().kind} mono`}
            data-badge-kind={statusBadge().kind}
            title={statusBadge().title}
          >
            <span class="ttb-badge-dot" aria-hidden="true" />
            <span>{statusBadge().label}</span>
          </span>
          <Show when={episode.truncatedByStop()}>
            <span
              id="transportTruncatedBadge"
              class="ttb-badge ttb-badge-stop mono"
              title={
                episode.truncatedDistanceM() !== null
                  ? `车辆在 ${episode.truncatedDistanceM()!.toFixed(1)} m 处提前刹停，时间轴已截断至刹停时刻`
                  : '车辆提前刹停，时间轴已截断至刹停时刻'
              }
            >
              刹停截断
            </span>
          </Show>
        </div>

        <span class="ttb-sep" aria-hidden="true" />

        {/* Group 2: Solve Controls ([↻ 重算] + [⚡ 自动]) */}
        <div class="ttb-group ttb-solve-group" role="group" aria-label="物理求解控制">
          <button
            id="btnSolveEpisode"
            type="button"
            class={isSolveAmber() ? 'ttb-btn ttb-solve-btn is-amber' : 'ttb-btn ttb-solve-btn'}
            data-dirty={episode.isDirty() ? 'true' : 'false'}
            data-amber={isSolveAmber() ? 'true' : 'false'}
            disabled={isImported()}
            title={solveBtnTitle()}
            onClick={() => void episode.solveNow({ resetCursor: false, autoPlay: false })}
          >
            ↻ 重算
          </button>
          <button
            id="btnAutoSolve"
            type="button"
            class={episode.autoSolve() ? 'ttb-btn ttb-auto-btn active' : 'ttb-btn ttb-auto-btn'}
            aria-pressed={episode.autoSolve()}
            title={
              episode.autoSolve()
                ? '自动重算已开启：改动参数后自动求解（点击切至手动待重算模式）'
                : '手动重算模式：改动参数仅标记待重算，点击「↻ 重算」后统一提交'
            }
            onClick={() => episode.setAutoSolve(!episode.autoSolve())}
          >
            ⚡ 自动
          </button>
        </div>

        <span class="ttb-sep" aria-hidden="true" />

        {/* Group 3: Standard Transport Controls */}
        <div class="ttb-group ttb-transport-group" role="group" aria-label="过程播放控制">
          <button
            id="btnResetStart"
            type="button"
            class="ttb-btn mono"
            disabled={isSteadyTrim()}
            title="回到起点 t = 0（Shift+R）"
            onClick={() => transport.resetToStart()}
          >
            ⏮ t=0
          </button>
          <button
            id="btnStepBack"
            type="button"
            class="ttb-btn mono"
            disabled={isSteadyTrim()}
            title="后退 1 采样帧 -10ms（[ 或 Alt+←）"
            onClick={() => transport.step(-1)}
          >
            -10ms
          </button>
          <button
            id="btnPlayPause"
            type="button"
            class={isPlaying() ? 'ttb-btn ttb-play-btn playing' : 'ttb-btn ttb-play-btn'}
            disabled={isSteadyTrim()}
            aria-pressed={isPlaying()}
            title={playPauseTitle()}
            onClick={() => transport.togglePlay()}
          >
            {isPlaying() ? '⏸ 暂停' : '▶ 播放'}
          </button>
          <button
            id="btnStepFwd"
            type="button"
            class="ttb-btn mono"
            disabled={isSteadyTrim()}
            title="前进 1 采样帧 +10ms（] 或 Alt+→）"
            onClick={() => transport.step(1)}
          >
            +10ms
          </button>
          <button
            id="btnToggleLoop"
            type="button"
            class={transport.loop() ? 'ttb-btn active' : 'ttb-btn'}
            aria-pressed={transport.loop()}
            title={transport.loop() ? '循环播放已开启（L 切换单次）' : '单次播放（L 切换循环）'}
            onClick={() => transport.setLoop(!transport.loop())}
          >
            🔁 循环
          </button>
          <button
            id="btnPlaybackRate"
            type="button"
            class="ttb-btn mono"
            title="点击循环切换播放倍速（0.1x / 0.25x / 0.5x / 1x / 2x）"
            onClick={() => transport.cyclePlaybackRate()}
          >
            {transport.playbackRate()}x
          </button>
        </div>
      </div>

      {/* Row 2: Group 4 (Draggable Timeline Scrubber + Always-Visible Monospace Readout) */}
      <div class="ttb-row ttb-row-scrubber">
        <div
          id="timelineScrubber"
          ref={scrubberTrackRef}
          class={
            isSteadyTrim()
              ? 'ttb-scrubber is-disabled'
              : scrubbing()
                ? 'ttb-scrubber is-dragging'
                : 'ttb-scrubber'
          }
          role="slider"
          tabIndex={isSteadyTrim() ? -1 : 0}
          aria-label="过程时间进度条"
          aria-disabled={isSteadyTrim()}
          aria-valuemin={0}
          aria-valuemax={Number(durationS().toFixed(3))}
          aria-valuenow={Number(transport.cursorTimeS().toFixed(3))}
          aria-valuetext={timeReadoutText()}
          title={
            isSteadyTrim()
              ? '稳态配平仅含 t = 0 单帧；添加激励维度后可拖拽时间轴'
              : `拖拽或点击定位时间游标（激励作用段 0–${activeDurationS().toFixed(2)}s / 总长 ${durationS().toFixed(2)}s）`
          }
          onPointerDown={handleScrubPointerDown}
          onPointerMove={handleScrubPointerMove}
          onPointerUp={handleScrubPointerUp}
          onPointerCancel={handleScrubPointerUp}
          onLostPointerCapture={handleScrubPointerUp}
          onKeyDown={handleScrubKeyDown}
        >
          <div class="ttb-scrubber-track">
            {/* Active excitation zone [0, activeDurationS] */}
            <div
              class="ttb-active-zone"
              style={{ width: `${activeZonePct().toFixed(2)}%` }}
            />
            {/* Tail decay zone (activeDurationS, durationS] */}
            <Show when={!isSteadyTrim() && activeZonePct() < 99.5}>
              <div
                class="ttb-tail-zone"
                style={{
                  left: `${activeZonePct().toFixed(2)}%`,
                  width: `${(100 - activeZonePct()).toFixed(2)}%`,
                }}
              />
              <div
                class="ttb-active-divider"
                style={{ left: `${activeZonePct().toFixed(2)}%` }}
                title={`激励作用段终点 t = ${activeDurationS().toFixed(2)} s（右侧为尾段自由衰减区）`}
              />
            </Show>
            {/* Progressive solve chunk buffer fill */}
            <div
              id="transportBufferFill"
              class="ttb-buffer-fill"
              style={{ width: `${bufferFillPct().toFixed(2)}%` }}
            />
            {/* Played progress fill */}
            <div
              class="ttb-played-fill"
              style={{ width: `${cursorPct().toFixed(2)}%` }}
            />
            {/* Departure & keypoint ticks */}
            <For each={keypointTicks()}>
              {(tick) => (
                <span
                  class={tick.kind === 'departure' ? 'ttb-tick ttb-tick-departure' : 'ttb-tick'}
                  data-tick-kind={tick.kind}
                  style={{ left: `${tick.pct.toFixed(2)}%`, background: tick.color }}
                  title={tick.label}
                />
              )}
            </For>
          </div>
          {/* Playhead thumb */}
          <div
            class="ttb-thumb"
            style={{ left: `${cursorPct().toFixed(2)}%` }}
          />
        </div>

        {/* Always-Visible Monospace Time Readout (NEVER display:none at any viewport width) */}
        <span id="transportTimeReadout" class="ttb-time-readout mono">
          {timeReadoutText()}
        </span>
      </div>

      {/* Optional Row 3: Group 5 (Mode Context Pills for Multi-Preset Compare or Imported Replay File) */}
      <Show when={hasContextRow()}>
        <div id="transportContextBar" class="ttb-row ttb-row-context">
          <Show when={isCompareMode()}>
            <span class="ttb-ctx-label">3D 聚焦:</span>
            <div class="ttb-ctx-pills" role="group" aria-label="多预设 3D 台架聚焦切换">
              <For each={compareTrackOptions()}>
                {(tr) => {
                  const focused = () => transport.focusTrackId() === tr.id;
                  return (
                    <button
                      type="button"
                      data-focus-track={tr.id}
                      aria-pressed={focused()}
                      class={focused() ? 'ttb-ctx-pill active' : 'ttb-ctx-pill'}
                      title={`切换左上 3D 台架与示波主轨聚焦至：${tr.label}`}
                      onClick={() => transport.setFocusTrack(tr.id)}
                    >
                      <span class="ttb-ctx-swatch" style={{ background: tr.color }} />
                      <span>{tr.label}</span>
                    </button>
                  );
                }}
              </For>
            </div>
            <button
              id="btnExitCompare"
              type="button"
              class="ttb-ctx-action"
              onClick={() => osc.clearPresetCompare()}
            >
              退出对比
            </button>
          </Show>

          <Show when={isImported()}>
            <span class="ttb-ctx-label mono">
              只读回放: {episode.importedFileName() ?? '.fs01replay'}
            </span>
            <div class="ttb-ctx-actions">
              <button
                id="btnCloneImported"
                type="button"
                class="ttb-ctx-action primary"
                title="将此回放文件的车辆调校、工况与激励配置复制为当前可编辑实验"
                onClick={() => void episode.cloneImportedToEditable()}
              >
                克隆为当前调校
              </button>
              <button
                id="btnExitImported"
                type="button"
                class="ttb-ctx-action"
                title="退出外部只读文件回放，恢复当前可编辑实验"
                onClick={() => void episode.exitImportedFile()}
              >
                退出回放
              </button>
            </div>
          </Show>
        </div>
      </Show>
    </div>
  );
}
