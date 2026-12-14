import { For, Index, Show, createMemo, createSignal } from 'solid-js';
import {
  PLAYBACK_RATES,
  asSimTimeSec,
  type EpisodeTerminationKind,
  type PlaybackRate,
} from '@fs01/protocol';
import {
  formatTerminationLabel,
  resolveStorePermissions,
  resolveStoreSourceMode,
  useOscilloscopeStack,
  usePhysics,
  usePlayback,
  useWorkstation,
} from '../../domain/workstation';
import { LoadingSpinner } from './LoadingSpinner';

type StatusBadgeKind =
  | 'solving'
  | 'infeasible'
  | 'imported'
  | 'error'
  | 'diverged'
  | 'unsettled'
  | 'compare'
  | 'steady'
  | 'dynamic';

interface StatusBadgeMeta {
  readonly kind: StatusBadgeKind;
  readonly label: string;
  readonly title: string;
}

interface TerminationBadgeMeta extends StatusBadgeMeta {
  readonly terminationKind: EpisodeTerminationKind;
}

function resolveTerminationBadgeMeta(
  tk: EpisodeTerminationKind | null,
  settle: number | null,
  activeDurationS: number,
  durationContext: string,
  failureReason: string | null,
): TerminationBadgeMeta | null {
  if (!tk) return null;
  if (tk === 'diverged') {
    return {
      kind: 'diverged',
      terminationKind: tk,
      label: '发散截断',
      title: failureReason ?? '物理求解在部分时刻数值发散，已保留发散前有效轨迹',
    };
  }
  if (tk === 'departed_cutoff') {
    return {
      kind: 'diverged',
      terminationKind: tk,
      label: '失控终止',
      title: `车辆触发不可逆失控并在观察窗后自动截断（${durationContext}）`,
    };
  }
  if (tk === 'unsettled_tail_cap') {
    return {
      kind: 'unsettled',
      terminationKind: tk,
      label: '余振未收敛',
      title: `达到 5.0 s 最大衰减尾窗仍存在余振（欠阻尼 · ${durationContext}）`,
    };
  }
  if (tk === 'global_time_cap') {
    return {
      kind: 'unsettled',
      terminationKind: tk,
      label: '60s 截断',
      title: '达到 60.0 s 全局积分时长上限截断',
    };
  }
  if (tk === 'steady_point') {
    return {
      kind: 'steady',
      terminationKind: tk,
      label: '稳态配平',
      title: '无动态激励输入：当前为 t = 0 单帧即时稳态配平解',
    };
  }
  if (tk === 'settled' || tk === 'stopped_and_settled') {
    const label = settle !== null && Number.isFinite(settle)
      ? `t_settle ${settle.toFixed(2)}s`
      : formatTerminationLabel(tk, settle);
    return {
      kind: 'dynamic',
      terminationKind: tk,
      label,
      title: `${formatTerminationLabel(tk, settle)}（激励段 ${activeDurationS.toFixed(2)} s · ${durationContext}）`,
    };
  }
  return null;
}

interface CompareTrackOption {
  readonly id: string;
  readonly label: string;
  readonly color: string;
}

const TRACK_SWATCH_COLORS = Object.freeze([
  '#45d9c8',
  '#ffb042',
  '#e86bff',
  '#7aa7ff',
] as const);

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function formatRateLabel(rate: PlaybackRate): string {
  return `${rate}x`;
}

export interface TimelineTrackBoundsInput {
  readonly globalDurationS: number;
  readonly globalActiveDurationS: number;
  readonly focusedTrackDurationS: number | null;
  readonly focusedTrackActiveDurationS: number | null;
  readonly focusedTrackSettlingTimeS: number | null;
  readonly cursorTimeS: number;
  readonly isCompareMode: boolean;
  readonly explicitCursorPastEnd?: boolean;
}

export interface TimelineSettlingMarkerInfo {
  readonly markerTimeS: number;
  readonly settle: number;
  readonly pct: number;
}

export interface TimelineTrackBounds {
  readonly globalDurationS: number;
  readonly focusedDurationS: number;
  readonly focusedActiveDurationS: number;
  readonly isFocusedTruncated: boolean;
  readonly isCursorPastFocusedEnd: boolean;
  readonly focusedEndPct: number;
  readonly activeZonePct: number;
  readonly tailZoneWidthPct: number;
  readonly settlingMarker: TimelineSettlingMarkerInfo | null;
}

export function resolveTimelineTrackBounds(input: TimelineTrackBoundsInput): TimelineTrackBounds {
  const globalDurationS = Math.max(0, Number.isFinite(input.globalDurationS) ? input.globalDurationS : 0);
  const rawFocusedDur = input.focusedTrackDurationS !== null && Number.isFinite(input.focusedTrackDurationS)
    ? Math.max(0, input.focusedTrackDurationS)
    : globalDurationS;
  const focusedDurationS = globalDurationS > 0 ? clamp(rawFocusedDur, 0, globalDurationS) : 0;
  const rawFocusedAct = input.focusedTrackActiveDurationS !== null && Number.isFinite(input.focusedTrackActiveDurationS)
    ? input.focusedTrackActiveDurationS
    : input.globalActiveDurationS;
  const focusedActiveDurationS = focusedDurationS > 0
    ? clamp(rawFocusedAct, 0, focusedDurationS)
    : 0;
  const isFocusedTruncated = input.isCompareMode
    && globalDurationS > 0
    && focusedDurationS + 1e-3 < globalDurationS;
  const isCursorPastFocusedEnd = isFocusedTruncated
    && (Boolean(input.explicitCursorPastEnd) || input.cursorTimeS > focusedDurationS + 1e-6);
  const focusedEndPct = globalDurationS > 0
    ? clamp((focusedDurationS / globalDurationS) * 100, 0, 100)
    : 0;
  const activeZonePct = globalDurationS > 0
    ? focusedActiveDurationS > 0
      ? clamp((focusedActiveDurationS / globalDurationS) * 100, 0, focusedEndPct)
      : focusedEndPct
    : 0;
  const tailZoneWidthPct = Math.max(0, focusedEndPct - activeZonePct);

  let settlingMarker: TimelineSettlingMarkerInfo | null = null;
  const settle = input.focusedTrackSettlingTimeS;
  if (
    globalDurationS > 0
    && focusedDurationS > 0
    && settle !== null
    && Number.isFinite(settle)
    && settle >= 0
  ) {
    const markerTimeS = Math.min(focusedActiveDurationS + settle, focusedDurationS);
    settlingMarker = {
      markerTimeS,
      settle,
      pct: clamp((markerTimeS / globalDurationS) * 100, 0, focusedEndPct),
    };
  }

  return {
    globalDurationS,
    focusedDurationS,
    focusedActiveDurationS,
    isFocusedTruncated,
    isCursorPastFocusedEnd,
    focusedEndPct,
    activeZonePct,
    tailZoneWidthPct,
    settlingMarker,
  };
}

export interface TimelineScrubControllerOptions {
  readonly isDisabled: () => boolean;
  readonly isPlaying: () => boolean;
  readonly pause: () => void;
  readonly getDurationS: () => number;
  readonly getCursorTimeS: () => number;
  readonly seekTime: (tSec: number, opts: { readonly snap: boolean }) => void;
  readonly getTrackEl: () => HTMLDivElement | undefined;
  readonly getScrubbing: () => boolean;
  readonly setScrubbing: (next: boolean) => void;
}

export interface TimelineScrubController {
  readonly handlePointerDown: (e: PointerEvent & { currentTarget: HTMLDivElement }) => void;
  readonly handlePointerMove: (e: PointerEvent) => void;
  readonly handlePointerUp: (e: PointerEvent & { currentTarget: HTMLDivElement }) => void;
  readonly handlePointerCancel: (e: PointerEvent & { currentTarget: HTMLDivElement }) => void;
}

export function createTimelineScrubController(
  options: TimelineScrubControllerOptions,
): TimelineScrubController {
  let activePointerId: number | null = null;
  let initialTimeS: number | null = null;

  const seekFromClientX = (clientX: number, snap = true) => {
    const el = options.getTrackEl();
    if (!el || options.isDisabled() || !Number.isFinite(clientX)) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = clamp((clientX - rect.left) / rect.width, 0, 1);
    options.seekTime(ratio * options.getDurationS(), { snap });
  };

  const releaseCapture = (el: HTMLDivElement, pointerId: number) => {
    try {
      if (typeof el.hasPointerCapture !== 'function' || el.hasPointerCapture(pointerId)) {
        el.releasePointerCapture?.(pointerId);
      }
    } catch {
    }
  };

  const handlePointerDown = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (options.isDisabled() || e.button !== 0) return;
    initialTimeS = options.getCursorTimeS();
    if (options.isPlaying()) {
      options.pause();
    }
    activePointerId = e.pointerId;
    options.setScrubbing(true);
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
    }
    seekFromClientX(e.clientX, true);
  };

  const handlePointerMove = (e: PointerEvent) => {
    if (!options.getScrubbing() || activePointerId !== e.pointerId) return;
    seekFromClientX(e.clientX, true);
  };

  const handlePointerUp = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (activePointerId !== e.pointerId) return;
    const pointerId = activePointerId;
    activePointerId = null;
    initialTimeS = null;
    options.setScrubbing(false);
    releaseCapture(e.currentTarget, pointerId);
    if (e.button === 0 && Number.isFinite(e.clientX)) {
      seekFromClientX(e.clientX, true);
    }
  };

  const handlePointerCancel = (e: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (activePointerId !== e.pointerId) return;
    const pointerId = activePointerId;
    const restoreTime = initialTimeS;
    activePointerId = null;
    initialTimeS = null;
    options.setScrubbing(false);
    releaseCapture(e.currentTarget, pointerId);
    if (restoreTime !== null && Number.isFinite(restoreTime)) {
      options.seekTime(restoreTime, { snap: true });
    }
  };

  return {
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
  };
}

export function TimelineTransportBar() {
  const store = useWorkstation();
  const physics = usePhysics();
  const playback = usePlayback();
  const osc = useOscilloscopeStack();

  const [scrubbing, setScrubbing] = createSignal(false);
  let scrubberTrackRef: HTMLDivElement | undefined;

  const permissions = () => resolveStorePermissions(store);
  const sourceMode = () => resolveStoreSourceMode(store);
  const isImported = () => sourceMode() === 'imported-readonly';
  const isSuspended = () => sourceMode() === 'live-suspended';
  const canManageCompare = () => permissions().canManageCompare;

  const focusedTrack = createMemo(() => {
    const tracks = physics.tracks();
    if (tracks.length === 0) return null;
    const focusId = playback.focusTrackId();
    return tracks.find((t) => t.id === focusId) ?? tracks[0] ?? null;
  });

  const isCompareActive = () =>
    !isImported()
    && (osc.comparePresetIds().length >= 2
      || (physics.compareTrackCount
        ? physics.compareTrackCount() >= 2
        : physics.tracks().length >= 2));

  const compareTrackOptions = createMemo<readonly CompareTrackOption[]>(() => {
    if (!isCompareActive()) return [];
    const bundleTracks = physics.tracks();
    if (bundleTracks.length >= 2) {
      return bundleTracks.map((t, idx) => ({
        id: t.id,
        label: t.label,
        color: TRACK_SWATCH_COLORS[idx % TRACK_SWATCH_COLORS.length]!,
      }));
    }
    const compareResults = osc.compareResults();
    if (compareResults.length >= 2) {
      return compareResults.map((t, idx) => ({
        id: t.presetId,
        label: t.label,
        color: t.color || TRACK_SWATCH_COLORS[idx % TRACK_SWATCH_COLORS.length]!,
      }));
    }
    return [];
  });

  const isCompareMode = () => compareTrackOptions().length >= 2;
  const durationS = () => Math.max(0, playback.durationS());
  const isSteadyTrim = () => physics.mode() === 'steady_trim' || durationS() <= 0;
  const isTransportDisabled = () => durationS() <= 0 || isSuspended();
  const isPausedMode = () => playback.mode() === 'paused';
  const isPlayingMode = () => playback.mode() === 'playing';
  const isStartAligned = () => playback.isStartAligned();

  const terminationKind = (): EpisodeTerminationKind | null =>
    focusedTrack()?.terminationKind ?? null;
  const settlingTimeS = (): number | null => focusedTrack()?.settlingTimeS ?? null;
  const truncatedDistanceM = (): number | null => focusedTrack()?.truncatedDistanceM ?? null;

  const trackBounds = createMemo(() => {
    const tr = focusedTrack();
    const pbFocusedDur = typeof playback.focusedTrackDurationS === 'function'
      ? playback.focusedTrackDurationS()
      : null;
    const pbFocusedAct = typeof playback.focusedTrackActiveDurationS === 'function'
      ? playback.focusedTrackActiveDurationS()
      : null;
    const pbCursorPast = typeof playback.isCursorPastFocusedTrackEnd === 'function'
      ? playback.isCursorPastFocusedTrackEnd()
      : false;
    return resolveTimelineTrackBounds({
      globalDurationS: durationS(),
      globalActiveDurationS: playback.activeExcitationDurationS(),
      focusedTrackDurationS: tr ? tr.totalDurationS : pbFocusedDur,
      focusedTrackActiveDurationS: tr ? tr.activeExcitationDurationS : pbFocusedAct,
      focusedTrackSettlingTimeS: settlingTimeS(),
      cursorTimeS: playback.cursorTimeS(),
      isCompareMode: isCompareMode(),
      explicitCursorPastEnd: pbCursorPast,
    });
  });

  const activeDurationS = () => trackBounds().focusedActiveDurationS;
  const focusedDurationS = () => trackBounds().focusedDurationS;
  const formatDurationContext = () =>
    trackBounds().isFocusedTruncated
      ? `聚焦轨 ${focusedDurationS().toFixed(2)} s / 全局 ${durationS().toFixed(2)} s`
      : `总长 ${focusedDurationS().toFixed(2)} s`;

  const showStoppedBadge = () =>
    !isSuspended()
    && physics.status() !== 'solving'
    && terminationKind() === 'stopped_and_settled';

  const importedTerminationBadge = createMemo<TerminationBadgeMeta | null>(() => {
    if (!isImported() || isSuspended()) return null;
    return resolveTerminationBadgeMeta(
      terminationKind(),
      settlingTimeS(),
      activeDurationS(),
      formatDurationContext(),
      physics.failureReason(),
    );
  });

  const statusBadge = createMemo<StatusBadgeMeta>(() => {
    if (isSuspended() || physics.status() === 'infeasible') {
      const violations = physics.feasibilityReport().violations;
      const detail = violations.length > 0
        ? violations.map((v) => v.message).join('；')
        : '当前参数落入物理不可行域，轨迹与播放已挂起';
      return {
        kind: 'infeasible',
        label: '物理未闭合挂起',
        title: `物理不可行暂态：${detail}`,
      };
    }
    const st = physics.status();
    if (st === 'solving') {
      const pct = Math.round(clamp(physics.progress(), 0, 1) * 100);
      return {
        kind: 'solving',
        label: pct > 0 ? `求解中 ${pct}%` : '求解中…',
        title:
          pct > 0
            ? `正在分片求解物理周期轨迹（已解 ${physics.solvedSampleCount()} / ${physics.totalSampleCount()} 帧）`
            : '正在求解物理周期轨迹…',
      };
    }
    if (isImported()) {
      const fileName = physics.importedFileName() ?? '.fs01replay';
      const tk = terminationKind();
      const termSuffix = tk ? ` · ${formatTerminationLabel(tk, settlingTimeS())}` : '';
      return {
        kind: 'imported',
        label: '文件回放 (只读)',
        title: `正在回放外部只读文件：${fileName}${termSuffix}`,
      };
    }
    if (st === 'error') {
      return {
        kind: 'error',
        label: '求解异常',
        title: physics.failureReason() ?? '物理周期求解发生错误',
      };
    }
    const tk = terminationKind();
    const settle = settlingTimeS();
    if (st === 'partial_diverged' || tk === 'diverged') {
      return {
        kind: 'diverged',
        label: '发散截断',
        title: physics.failureReason() ?? '物理求解在部分时刻数值发散，已保留发散前有效轨迹',
      };
    }
    if (tk === 'departed_cutoff' || tk === 'unsettled_tail_cap' || tk === 'global_time_cap') {
      const termMeta = resolveTerminationBadgeMeta(
        tk,
        settle,
        activeDurationS(),
        formatDurationContext(),
        physics.failureReason(),
      );
      if (termMeta) {
        return {
          kind: termMeta.kind,
          label: termMeta.label,
          title: termMeta.title,
        };
      }
    }
    if (isCompareMode()) {
      const n = compareTrackOptions().length;
      const settleText = tk ? ` · ${formatTerminationLabel(tk, settle)}` : '';
      return {
        kind: 'compare',
        label: `预设对比 (${n})`,
        title: `同工况多预设对比模式（共 ${n} 套方案${settleText} · ${formatDurationContext()}）`,
      };
    }
    if (physics.mode() === 'steady_trim' || durationS() <= 0) {
      return {
        kind: 'steady',
        label: '稳态配平',
        title: '无动态激励输入：当前为 t = 0 单帧即时稳态配平解',
      };
    }
    if (tk === 'settled' || tk === 'stopped_and_settled') {
      const termMeta = resolveTerminationBadgeMeta(
        tk,
        settle,
        activeDurationS(),
        formatDurationContext(),
        physics.failureReason(),
      );
      if (termMeta) {
        return {
          kind: termMeta.kind,
          label: termMeta.label,
          title: termMeta.title,
        };
      }
    }
    return {
      kind: 'dynamic',
      label: '动态就绪',
      title: `动态周期轨迹已就绪（${formatDurationContext()} · 主线程 O(1) 零 IPC 播放）`,
    };
  });

  const cursorPct = () => {
    const dur = durationS();
    if (dur <= 0) return 0;
    return clamp((playback.cursorTimeS() / dur) * 100, 0, 100);
  };

  const activeZonePct = () => trackBounds().activeZonePct;
  const settlingMarkerInfo = () => trackBounds().settlingMarker;

  const bufferFillPct = () => {
    if (physics.status() === 'solving') {
      return clamp(physics.progress() * 100, 0, 100);
    }
    const total = physics.totalSampleCount();
    const solved = physics.solvedSampleCount();
    if (total > 0) {
      return clamp((solved / total) * 100, 0, 100);
    }
    return durationS() > 0 || physics.mode() === 'steady_trim' ? 100 : 0;
  };

  const keypointTicks = createMemo(() => {
    if (isSuspended()) return [];
    const dur = durationS();
    if (dur <= 0) return [];
    const kps = osc.keypoints();
    return kps
      .filter((kp) => Number.isFinite(kp.timeSec) && kp.timeSec >= 0 && kp.timeSec <= dur + 1e-6)
      .map((kp) => ({
        id: kp.id,
        kind: kp.kind,
        label: `${kp.symbol} ${kp.label} @ ${kp.timeSec.toFixed(2)}s`,
        color: kp.color,
        pct: clamp((kp.timeSec / dur) * 100, 0, 100),
      }));
  });

  const timeReadoutText = () => {
    if (isSuspended()) {
      return '物理未闭合 (已挂起)';
    }
    if (isSteadyTrim()) {
      return 't = 0.000 s (稳态)';
    }
    const bounds = trackBounds();
    const base = `t = ${playback.cursorTimeS().toFixed(3)} / ${bounds.globalDurationS.toFixed(3)} s`;
    if (bounds.isFocusedTruncated) {
      if (bounds.isCursorPastFocusedEnd) {
        return `${base} · 聚焦轨止于 ${bounds.focusedDurationS.toFixed(2)}s (越界)`;
      }
      return `${base} · 聚焦轨 ${bounds.focusedDurationS.toFixed(2)}s (#${playback.cursorSampleIndex()})`;
    }
    return `${base} (#${playback.cursorSampleIndex()})`;
  };

  const scrubController = createTimelineScrubController({
    isDisabled: isTransportDisabled,
    isPlaying: isPlayingMode,
    pause: () => playback.pause(),
    getDurationS: durationS,
    getCursorTimeS: () => playback.cursorTimeS(),
    seekTime: (tSec, opts) => playback.seekTime(asSimTimeSec(tSec), opts),
    getTrackEl: () => scrubberTrackRef,
    getScrubbing: scrubbing,
    setScrubbing,
  });

  const handleScrubPointerDown = scrubController.handlePointerDown;
  const handleScrubPointerMove = scrubController.handlePointerMove;
  const handleScrubPointerUp = scrubController.handlePointerUp;
  const handleScrubPointerCancel = scrubController.handlePointerCancel;

  const handleScrubKeyDown = (e: KeyboardEvent) => {
    if (isTransportDisabled()) return;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      playback.step(e.shiftKey ? -10 : -1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      playback.step(e.shiftKey ? 10 : 1);
    } else if (e.key === 'Home') {
      e.preventDefault();
      playback.resetToStart();
    } else if (e.key === 'End') {
      e.preventDefault();
      playback.seekTime(asSimTimeSec(durationS()), { snap: true });
    }
  };

  const hasContextRow = () => isCompareMode() || isImported();

  return (
    <div
      id="timelineTransportBar"
      class="timeline-transport-bar"
      role="region"
      aria-label="统一过程播控栏"
      data-episode-mode={physics.mode()}
      data-episode-status={physics.status()}
      data-source-kind={physics.sourceKind()}
      data-play-state={playback.mode()}
      data-suspended={isSuspended() ? 'true' : 'false'}
      data-global-duration-s={trackBounds().globalDurationS.toFixed(3)}
      data-focused-duration-s={trackBounds().focusedDurationS.toFixed(3)}
      data-focused-truncated={!isSuspended() && trackBounds().isFocusedTruncated ? 'true' : 'false'}
      data-cursor-past-focused-end={!isSuspended() && trackBounds().isCursorPastFocusedEnd ? 'true' : 'false'}
    >
      <div class="ttb-row ttb-row-controls">
        <div class="ttb-group ttb-status-group">
          <span
            id="transportStatusBadge"
            class={`ttb-badge ttb-badge-${statusBadge().kind} mono`}
            data-badge-kind={statusBadge().kind}
            title={statusBadge().title}
          >
            <Show
              when={statusBadge().kind === 'solving'}
              fallback={<span class="ttb-badge-dot" aria-hidden="true" />}
            >
              <LoadingSpinner size="xs" tone="amber" />
            </Show>
            <span>{statusBadge().label}</span>
          </span>
          <Show when={importedTerminationBadge()}>
            {(term) => (
              <span
                id="transportTerminationBadge"
                class={`ttb-badge ttb-badge-${term().kind} mono`}
                data-badge-kind={term().kind}
                data-termination-kind={term().terminationKind}
                title={term().title}
              >
                <span class="ttb-badge-dot" aria-hidden="true" />
                <span>{term().label}</span>
              </span>
            )}
          </Show>
          <Show when={showStoppedBadge()}>
            <span
              id="transportTruncatedBadge"
              class="ttb-badge ttb-badge-stop mono"
              title={
                truncatedDistanceM() !== null
                  ? `车辆在 ${truncatedDistanceM()!.toFixed(1)} m 处提前刹停并平息收敛`
                  : '车辆提前刹停并平息收敛'
              }
            >
              刹停截断
            </span>
          </Show>
        </div>

        <div class="ttb-group ttb-transport-group" role="group" aria-label="过程播放控制">
          <button
            id="btnResetStart"
            type="button"
            class={isStartAligned() ? 'ttb-btn mono active' : 'ttb-btn mono'}
            disabled={isTransportDisabled()}
            aria-pressed={isStartAligned()}
            data-aligned={isStartAligned() ? 'true' : 'false'}
            title="回到起点 t = 0（Shift+R）"
            onClick={() => playback.resetToStart()}
          >
            ⏮ t=0
          </button>
          <button
            id="btnStepBack"
            type="button"
            class="ttb-btn mono"
            disabled={isTransportDisabled()}
            title="后退 1 采样帧 -10ms（[ 或 Alt+←）"
            onClick={() => playback.step(-1)}
          >
            -10ms
          </button>

          <div id="playPauseCapsule" class="ttb-capsule ttb-play-capsule" role="group" aria-label="暂停与播放切换">
            <button
              id="btnPause"
              type="button"
              class={isPausedMode() ? 'ttb-cap-btn is-paused active' : 'ttb-cap-btn is-paused'}
              disabled={isTransportDisabled()}
              aria-pressed={isPausedMode()}
              data-active={isPausedMode() ? 'true' : 'false'}
              title={
                isSuspended()
                  ? '物理未闭合暂态：播控已挂起'
                  : isSteadyTrim()
                    ? '当前为稳态配平 (T=0)'
                    : '暂停定格于当前时刻（Space）'
              }
              onClick={() => playback.pause()}
            >
              ⏸ 暂停
            </button>
            <button
              id="btnPlay"
              type="button"
              class={isPlayingMode() ? 'ttb-cap-btn is-playing active' : 'ttb-cap-btn is-playing'}
              disabled={isTransportDisabled()}
              aria-pressed={isPlayingMode()}
              data-active={isPlayingMode() ? 'true' : 'false'}
              title={
                isSuspended()
                  ? '物理未闭合暂态：播控已挂起'
                  : isSteadyTrim()
                    ? '当前为稳态配平 (T=0)，请在左下「激励编排」添加激励以启用动态播放'
                    : '播放物理周期轨迹（Space；位于末尾时自动从 t=0 起播）'
              }
              onClick={() => playback.play()}
            >
              ▶ 播放
            </button>
          </div>

          <button
            id="btnStepFwd"
            type="button"
            class="ttb-btn mono"
            disabled={isTransportDisabled()}
            title="前进 1 采样帧 +10ms（] 或 Alt+→）"
            onClick={() => playback.step(1)}
          >
            +10ms
          </button>

          <button
            id="btnToggleLoop"
            type="button"
            class={playback.loop() ? 'ttb-btn active' : 'ttb-btn'}
            aria-pressed={playback.loop()}
            data-active={playback.loop() ? 'true' : 'false'}
            title={playback.loop() ? '循环播放已开启（L 切换单次）' : '单次播放（L 切换循环）'}
            onClick={() => playback.setLoop(!playback.loop())}
          >
            🔁 循环
          </button>

          <div
            id="playbackRateGroup"
            class="ttb-capsule ttb-rate-capsule"
            role="group"
            aria-label="固定目标播放倍速"
          >
            <For each={PLAYBACK_RATES}>
              {(rate) => {
                const active = () => playback.rate() === rate;
                return (
                  <button
                    type="button"
                    data-rate={rate}
                    aria-pressed={active()}
                    data-active={active() ? 'true' : 'false'}
                    class={active() ? 'ttb-cap-btn mono active' : 'ttb-cap-btn mono'}
                    title={`设定播放倍速为 ${formatRateLabel(rate)}`}
                    onClick={() => playback.setRate(rate)}
                  >
                    {formatRateLabel(rate)}
                  </button>
                );
              }}
            </For>
          </div>
        </div>
      </div>

      <div class="ttb-row ttb-row-scrubber">
        <div
          id="timelineScrubber"
          ref={(el) => {
            scrubberTrackRef = el;
          }}
          class={
            isTransportDisabled()
              ? 'ttb-scrubber is-disabled'
              : scrubbing()
                ? 'ttb-scrubber is-dragging'
                : 'ttb-scrubber'
          }
          role="slider"
          tabIndex={isTransportDisabled() ? -1 : 0}
          aria-label="过程时间进度条"
          aria-disabled={isTransportDisabled()}
          aria-valuemin={0}
          aria-valuemax={Number(durationS().toFixed(3))}
          aria-valuenow={Number(playback.cursorTimeS().toFixed(3))}
          aria-valuetext={timeReadoutText()}
          title={
            isSuspended()
              ? '物理未闭合暂态：时间轴已挂起'
              : isSteadyTrim()
                ? '稳态配平仅含 t = 0 单帧；添加激励维度后可拖拽时间轴'
                : `拖拽或点击定位时间游标（激励作用段 0–${activeDurationS().toFixed(2)}s / ${formatDurationContext()}）`
          }
          onPointerDown={handleScrubPointerDown}
          onPointerMove={handleScrubPointerMove}
          onPointerUp={handleScrubPointerUp}
          onPointerCancel={handleScrubPointerCancel}
          onLostPointerCapture={handleScrubPointerCancel}
          onKeyDown={handleScrubKeyDown}
        >
          <div class="ttb-scrubber-track">
            <div
              class="ttb-active-zone"
              style={{ width: `${activeZonePct().toFixed(2)}%` }}
            />
            <Show when={!isSuspended() && !isSteadyTrim() && trackBounds().tailZoneWidthPct > 0.5}>
              <div
                class="ttb-tail-zone"
                style={{
                  left: `${activeZonePct().toFixed(2)}%`,
                  width: `${trackBounds().tailZoneWidthPct.toFixed(2)}%`,
                }}
              />
              <div
                class="ttb-active-divider"
                style={{ left: `${activeZonePct().toFixed(2)}%` }}
                title={`激励作用段终点 t = ${activeDurationS().toFixed(2)} s（右侧为内生平息衰减区）`}
              />
            </Show>
            <Show when={!isSuspended() && !isSteadyTrim() && trackBounds().isFocusedTruncated}>
              <div
                class="ttb-oob-zone"
                data-focused-oob-zone="true"
                style={{
                  left: `${trackBounds().focusedEndPct.toFixed(2)}%`,
                  width: `${(100 - trackBounds().focusedEndPct).toFixed(2)}%`,
                }}
              />
              <div
                class="ttb-focus-end-marker"
                data-focused-end-marker="true"
                data-focused-duration-s={trackBounds().focusedDurationS.toFixed(3)}
                style={{ left: `${trackBounds().focusedEndPct.toFixed(2)}%` }}
                title={`聚焦轨截断边界 t = ${trackBounds().focusedDurationS.toFixed(2)} s（全局最大时长 ${trackBounds().globalDurationS.toFixed(2)} s）`}
              />
            </Show>
            <Show when={!isSuspended() ? settlingMarkerInfo() : null}>
              {(info) => (
                <div
                  class="ttb-settle-marker"
                  data-settling-time-s={info().settle.toFixed(3)}
                  data-marker-time-s={info().markerTimeS.toFixed(3)}
                  style={{ left: `${info().pct.toFixed(2)}%` }}
                  title={`准稳态收敛时刻 t = ${info().markerTimeS.toFixed(2)} s（衰减耗时 t_settle = ${info().settle.toFixed(2)} s）`}
                />
              )}
            </Show>
            <div
              id="transportBufferFill"
              class="ttb-buffer-fill"
              style={{ width: `${bufferFillPct().toFixed(2)}%` }}
            />
            <div
              class="ttb-played-fill"
              style={{ width: `${cursorPct().toFixed(2)}%` }}
            />
            <Index each={keypointTicks()}>
              {(tick) => (
                <span
                  class={tick().kind === 'departure' ? 'ttb-tick ttb-tick-departure' : 'ttb-tick'}
                  data-tick-kind={tick().kind}
                  style={{ left: `${tick().pct.toFixed(2)}%`, 'background-color': tick().color }}
                  title={tick().label}
                />
              )}
            </Index>
          </div>
          <div
            class="ttb-thumb"
            style={{ left: `${cursorPct().toFixed(2)}%` }}
          />
        </div>

        <span id="transportTimeReadout" class="ttb-time-readout mono">
          {timeReadoutText()}
        </span>
      </div>

      <Show when={hasContextRow()}>
        <div id="transportContextBar" class="ttb-row ttb-row-context">
          <Show when={isCompareMode()}>
            <span class="ttb-ctx-label">3D 聚焦:</span>
            <div class="ttb-ctx-pills" role="group" aria-label="多预设 3D 台架聚焦切换">
              <For each={compareTrackOptions()}>
                {(tr) => {
                  const focused = () => playback.focusTrackId() === tr.id;
                  return (
                    <button
                      type="button"
                      data-focus-track={tr.id}
                      aria-pressed={focused()}
                      data-active={focused() ? 'true' : 'false'}
                      disabled={!canManageCompare()}
                      aria-disabled={!canManageCompare() ? 'true' : undefined}
                      class={focused() ? 'ttb-ctx-pill active' : 'ttb-ctx-pill'}
                      title={
                        !canManageCompare()
                          ? '当前状态不可切换 3D 聚焦方案'
                          : `切换左上 3D 台架与示波主轨聚焦至：${tr.label}`
                      }
                      onClick={() => {
                        if (canManageCompare()) playback.setFocusTrack(tr.id);
                      }}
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
              disabled={!canManageCompare()}
              aria-disabled={!canManageCompare() ? 'true' : undefined}
              onClick={() => {
                if (canManageCompare()) osc.clearPresetCompare();
              }}
            >
              退出对比
            </button>
          </Show>

          <Show when={isImported()}>
            <span class="ttb-ctx-label mono">
              只读回放: {physics.importedFileName() ?? '.fs01replay'}
            </span>
            <div class="ttb-ctx-actions">
              <button
                id="btnCloneImported"
                type="button"
                class="ttb-ctx-action primary"
                title="将此回放文件的车辆调校、工况与激励配置复制为当前可编辑实验"
                onClick={() => physics.cloneImportedToEditable()}
              >
                克隆为当前调校
              </button>
              <button
                id="btnExitImported"
                type="button"
                class="ttb-ctx-action"
                title="退出外部只读文件回放，恢复当前可编辑实验"
                onClick={() => physics.exitImportedFile()}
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
