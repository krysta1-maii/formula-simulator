import { batch, createSignal, type Accessor } from 'solid-js';
import {
  EPISODE_BUNDLE_SAMPLE_HZ,
  createDefaultPlaybackState,
  isCursorAtStartAligned,
  isEventFlagAligned,
  isPlaybackRate,
  type EpisodeBundleV2,
  type PlaybackMode,
  type PlaybackRate,
  type PlaybackStateV1,
  type SimTimeSec,
} from '@fs01/protocol';

export interface PlaybackTrackMeta {
  readonly id: string;
  readonly durationS: number;
  readonly activeExcitationDurationS: number;
  readonly sampleCount: number;
}

export interface PlaybackEpisodeMeta {
  readonly durationS: number;
  readonly activeExcitationDurationS: number;
  readonly sampleCount: number;
  readonly sampleHz?: number;
  readonly trackIds?: readonly string[];
  readonly defaultFocusTrackId?: string | null;
  readonly trackMetas?: readonly PlaybackTrackMeta[];
}

export interface BindEpisodeOptions {
  readonly resetCursor?: boolean;
  readonly autoPlay?: boolean;
}

export type PlaybackChangeKind = 'cursor' | 'structural';

export type PlaybackMachineListener = (
  state: PlaybackStateV1,
  change: PlaybackChangeKind,
) => void;

export interface PlaybackMachineOptions {
  readonly initialLoop?: boolean;
  readonly initialRate?: PlaybackRate;
  readonly sampleHz?: number;
}

export interface PlaybackMachine {
  readonly state: Accessor<PlaybackStateV1>;
  readonly mode: Accessor<PlaybackMode>;
  readonly cursorTimeS: Accessor<number>;
  readonly cursorSampleIndex: Accessor<number>;
  readonly durationS: Accessor<number>;
  readonly activeExcitationDurationS: Accessor<number>;
  readonly sampleCount: Accessor<number>;
  readonly sampleHz: Accessor<number>;
  readonly loop: Accessor<boolean>;
  readonly rate: Accessor<PlaybackRate>;
  readonly focusTrackId: Accessor<string | null>;
  readonly focusedTrackDurationS: Accessor<number>;
  readonly focusedTrackActiveDurationS: Accessor<number>;
  readonly focusedTrackSampleCount: Accessor<number>;
  readonly isCursorPastFocusedTrackEnd: Accessor<boolean>;
  readonly suspended: Accessor<boolean>;

  getSnapshot(): PlaybackStateV1;
  isStartAligned(): boolean;
  isFlagAligned(flagTimeS: SimTimeSec, toleranceS?: number): boolean;

  play(): boolean;
  pause(): void;
  togglePlay(): void;
  resetToStart(): void;
  step(deltaSamples: number): void;
  seekTime(tSec: SimTimeSec, options?: { readonly snap?: boolean }): void;
  seekSample(sampleIndex: number): void;
  seekAndPause(flagTimeS: SimTimeSec): void;
  advanceWallTime(dtWallS: number): boolean;
  setLoop(enabled: boolean): void;
  setRate(rate: PlaybackRate): void;
  setFocusTrack(trackId: string | null): void;
  setSuspended(suspended: boolean): void;
  bindEpisode(meta: PlaybackEpisodeMeta, options?: BindEpisodeOptions): void;
  bindEpisodeBundle(bundle: Readonly<EpisodeBundleV2>, options?: BindEpisodeOptions): void;
  subscribe(listener: PlaybackMachineListener): () => void;
  dispose(): void;
}

const END_TIME_EPS = 1e-9;

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function timeToSampleIndex(timeS: number, sampleCount: number, sampleHz: number): number {
  if (sampleCount <= 1) return 0;
  return clamp(Math.round(timeS * sampleHz), 0, sampleCount - 1);
}

export function createPlaybackMachine(
  options: PlaybackMachineOptions = {},
): PlaybackMachine {
  const initialState = createDefaultPlaybackState();
  initialState.loop = Boolean(options.initialLoop);
  initialState.rate = isPlaybackRate(options.initialRate) ? options.initialRate : 1;

  const [state, setStateSignal] = createSignal<PlaybackStateV1>(initialState);
  const [mode, setModeSignal] = createSignal<PlaybackMode>(initialState.mode);
  const [cursorTimeS, setCursorTimeSignal] = createSignal<number>(initialState.cursorTimeS);
  const [cursorSampleIndex, setCursorSampleSignal] = createSignal<number>(
    initialState.cursorSampleIndex,
  );
  const [durationS, setDurationSignal] = createSignal<number>(initialState.durationS);
  const [activeExcitationDurationS, setActiveDurationSignal] = createSignal<number>(
    initialState.activeExcitationDurationS,
  );
  const [sampleCount, setSampleCountSignal] = createSignal<number>(0);
  const [sampleHz, setSampleHzSignal] = createSignal<number>(
    options.sampleHz && options.sampleHz > 0 ? options.sampleHz : EPISODE_BUNDLE_SAMPLE_HZ,
  );
  const [loop, setLoopSignal] = createSignal<boolean>(initialState.loop);
  const [rate, setRateSignal] = createSignal<PlaybackRate>(initialState.rate);
  const [focusTrackId, setFocusTrackSignal] = createSignal<string | null>(
    initialState.focusTrackId,
  );
  const [focusedTrackDurationS, setFocusedTrackDurationSignal] = createSignal<number>(
    initialState.durationS,
  );
  const [focusedTrackActiveDurationS, setFocusedTrackActiveDurationSignal] = createSignal<number>(
    initialState.activeExcitationDurationS,
  );
  const [focusedTrackSampleCount, setFocusedTrackSampleCountSignal] = createSignal<number>(0);
  const [isCursorPastFocusedTrackEnd, setIsCursorPastFocusedTrackEndSignal] = createSignal<boolean>(
    false,
  );
  const [suspended, setSuspendedSignal] = createSignal<boolean>(initialState.suspended);

  let availableTrackIds: readonly string[] = [];
  let trackMetaById = new Map<string, PlaybackTrackMeta>();
  const listeners = new Set<PlaybackMachineListener>();

  const resolveFocusedMeta = (
    focusId: string | null,
    globalDuration: number,
    globalActive: number,
    globalSamples: number,
  ): {
    readonly durationS: number;
    readonly activeExcitationDurationS: number;
    readonly sampleCount: number;
  } => {
    const matched = focusId ? trackMetaById.get(focusId) : undefined;
    if (matched) {
      return {
        durationS: matched.durationS,
        activeExcitationDurationS: matched.activeExcitationDurationS,
        sampleCount: matched.sampleCount,
      };
    }
    return {
      durationS: globalDuration,
      activeExcitationDurationS: globalActive,
      sampleCount: globalSamples,
    };
  };

  const commit = (
    next: PlaybackStateV1,
    nextSampleCount = sampleCount(),
    nextSampleHz = sampleHz(),
  ): void => {
    const focusedMeta = resolveFocusedMeta(
      next.focusTrackId,
      next.durationS,
      next.activeExcitationDurationS,
      nextSampleCount,
    );
    const nextPastEnd =
      next.durationS > 0
      && focusedMeta.durationS < next.durationS - END_TIME_EPS
      && next.cursorTimeS > focusedMeta.durationS + END_TIME_EPS;

    const prev = state();
    const same =
      prev.mode === next.mode
      && prev.cursorTimeS === next.cursorTimeS
      && prev.cursorSampleIndex === next.cursorSampleIndex
      && prev.durationS === next.durationS
      && prev.activeExcitationDurationS === next.activeExcitationDurationS
      && prev.loop === next.loop
      && prev.rate === next.rate
      && prev.focusTrackId === next.focusTrackId
      && prev.suspended === next.suspended
      && sampleCount() === nextSampleCount
      && sampleHz() === nextSampleHz
      && focusedTrackDurationS() === focusedMeta.durationS
      && focusedTrackActiveDurationS() === focusedMeta.activeExcitationDurationS
      && focusedTrackSampleCount() === focusedMeta.sampleCount
      && isCursorPastFocusedTrackEnd() === nextPastEnd;
    if (same) return;

    const change: PlaybackChangeKind =
      prev.focusTrackId !== next.focusTrackId
      || prev.suspended !== next.suspended
      || prev.durationS !== next.durationS
      || sampleCount() !== nextSampleCount
        ? 'structural'
        : 'cursor';

    const snapshot: PlaybackStateV1 = { ...next };
    batch(() => {
      setStateSignal(snapshot);
      setModeSignal(snapshot.mode);
      setCursorTimeSignal(snapshot.cursorTimeS);
      setCursorSampleSignal(snapshot.cursorSampleIndex);
      setDurationSignal(snapshot.durationS);
      setActiveDurationSignal(snapshot.activeExcitationDurationS);
      setSampleCountSignal(nextSampleCount);
      setSampleHzSignal(nextSampleHz);
      setLoopSignal(snapshot.loop);
      setRateSignal(snapshot.rate);
      setFocusTrackSignal(snapshot.focusTrackId);
      setFocusedTrackDurationSignal(focusedMeta.durationS);
      setFocusedTrackActiveDurationSignal(focusedMeta.activeExcitationDurationS);
      setFocusedTrackSampleCountSignal(focusedMeta.sampleCount);
      setIsCursorPastFocusedTrackEndSignal(nextPastEnd);
      setSuspendedSignal(snapshot.suspended);
    });

    for (const listener of listeners) {
      listener(snapshot, change);
    }
  };

  const canInteractWithTimeline = (cur: PlaybackStateV1): boolean =>
    !cur.suspended && cur.durationS > 0 && sampleCount() > 1;

  const play = (): boolean => {
    const cur = state();
    if (!canInteractWithTimeline(cur)) return false;
    if (cur.cursorTimeS >= cur.durationS - END_TIME_EPS) {
      commit({
        ...cur,
        mode: 'playing',
        cursorTimeS: 0,
        cursorSampleIndex: 0,
      });
      return true;
    }
    if (cur.mode === 'playing') return true;
    commit({
      ...cur,
      mode: 'playing',
    });
    return true;
  };

  const pause = (): void => {
    const cur = state();
    if (cur.mode === 'paused') return;
    commit({
      ...cur,
      mode: 'paused',
    });
  };

  const bindEpisode = (
    meta: PlaybackEpisodeMeta,
    bindOptions: BindEpisodeOptions = {},
  ): void => {
    const cur = state();
    const hz = Number.isFinite(meta.sampleHz) && (meta.sampleHz as number) > 0
      ? (meta.sampleHz as number)
      : sampleHz();
    const count = Math.max(0, Math.trunc(meta.sampleCount));
    const derivedDuration = count > 1 ? (count - 1) / hz : 0;
    const rawDuration = Number.isFinite(meta.durationS) && meta.durationS >= 0
      ? meta.durationS
      : derivedDuration;
    const nextDuration = count <= 1 || rawDuration <= 0 ? 0 : rawDuration;
    const nextActive = nextDuration <= 0
      ? 0
      : clamp(
          Number.isFinite(meta.activeExcitationDurationS) ? meta.activeExcitationDurationS : 0,
          0,
          nextDuration,
        );

    const trackIds = meta.trackIds ? [...meta.trackIds] : availableTrackIds;
    availableTrackIds = trackIds;
    trackMetaById = new Map();
    if (meta.trackMetas) {
      for (const tm of meta.trackMetas) {
        const tmSamples = Math.max(0, Math.trunc(tm.sampleCount));
        const tmDur = tmSamples <= 1 || !Number.isFinite(tm.durationS) || tm.durationS <= 0
          ? 0
          : tm.durationS;
        const tmActive = tmDur <= 0
          ? 0
          : clamp(
              Number.isFinite(tm.activeExcitationDurationS) ? tm.activeExcitationDurationS : 0,
              0,
              tmDur,
            );
        trackMetaById.set(tm.id, {
          id: tm.id,
          durationS: tmDur,
          activeExcitationDurationS: tmActive,
          sampleCount: tmSamples,
        });
      }
    }
    let nextFocus = cur.focusTrackId;
    if (trackIds.length === 0) {
      nextFocus = meta.defaultFocusTrackId ?? null;
    } else if (!nextFocus || !trackIds.includes(nextFocus)) {
      nextFocus =
        meta.defaultFocusTrackId && trackIds.includes(meta.defaultFocusTrackId)
          ? meta.defaultFocusTrackId
          : trackIds[0]!;
    }

    if (nextDuration <= 0) {
      commit(
        {
          ...cur,
          mode: 'paused',
          cursorTimeS: 0,
          cursorSampleIndex: 0,
          durationS: 0,
          activeExcitationDurationS: 0,
          focusTrackId: nextFocus,
        },
        count,
        hz,
      );
      return;
    }

    if (bindOptions.resetCursor) {
      const nextMode: PlaybackMode =
        bindOptions.autoPlay && !cur.suspended ? 'playing' : 'paused';
      commit(
        {
          ...cur,
          mode: nextMode,
          cursorTimeS: 0,
          cursorSampleIndex: 0,
          durationS: nextDuration,
          activeExcitationDurationS: nextActive,
          focusTrackId: nextFocus,
        },
        count,
        hz,
      );
      return;
    }

    const preservedT = clamp(Math.min(cur.cursorTimeS, nextDuration), 0, nextDuration);
    const preservedIdx = timeToSampleIndex(preservedT, count, hz);
    const wantsPlay = !cur.suspended && (Boolean(bindOptions.autoPlay) || cur.mode === 'playing');

    if (!wantsPlay) {
      commit(
        {
          ...cur,
          mode: 'paused',
          cursorTimeS: preservedT,
          cursorSampleIndex: preservedIdx,
          durationS: nextDuration,
          activeExcitationDurationS: nextActive,
          focusTrackId: nextFocus,
        },
        count,
        hz,
      );
      return;
    }

    if (preservedT >= nextDuration - END_TIME_EPS) {
      if (bindOptions.autoPlay) {
        commit(
          {
            ...cur,
            mode: 'playing',
            cursorTimeS: 0,
            cursorSampleIndex: 0,
            durationS: nextDuration,
            activeExcitationDurationS: nextActive,
            focusTrackId: nextFocus,
          },
          count,
          hz,
        );
        return;
      }
      if (!cur.loop) {
        commit(
          {
            ...cur,
            mode: 'paused',
            cursorTimeS: nextDuration,
            cursorSampleIndex: Math.max(0, count - 1),
            durationS: nextDuration,
            activeExcitationDurationS: nextActive,
            focusTrackId: nextFocus,
          },
          count,
          hz,
        );
        return;
      }
    }

    commit(
      {
        ...cur,
        mode: 'playing',
        cursorTimeS: preservedT,
        cursorSampleIndex: preservedIdx,
        durationS: nextDuration,
        activeExcitationDurationS: nextActive,
        focusTrackId: nextFocus,
      },
      count,
      hz,
    );
  };

  return {
    state,
    mode,
    cursorTimeS,
    cursorSampleIndex,
    durationS,
    activeExcitationDurationS,
    sampleCount,
    sampleHz,
    loop,
    rate,
    focusTrackId,
    focusedTrackDurationS,
    focusedTrackActiveDurationS,
    focusedTrackSampleCount,
    isCursorPastFocusedTrackEnd,
    suspended,

    getSnapshot(): PlaybackStateV1 {
      return { ...state() };
    },

    isStartAligned(): boolean {
      return isCursorAtStartAligned(state());
    },

    isFlagAligned(flagTimeS: SimTimeSec, toleranceS = 0.005): boolean {
      return isEventFlagAligned(state(), flagTimeS, toleranceS);
    },

    play,

    pause,

    togglePlay(): void {
      const cur = state();
      if (cur.suspended) return;
      if (cur.mode === 'playing') {
        pause();
      } else {
        play();
      }
    },

    resetToStart(): void {
      const cur = state();
      if (!canInteractWithTimeline(cur)) return;
      commit({
        ...cur,
        cursorTimeS: 0,
        cursorSampleIndex: 0,
      });
    },

    step(deltaSamples: number): void {
      const cur = state();
      if (!canInteractWithTimeline(cur)) return;
      if (!Number.isFinite(deltaSamples) || deltaSamples === 0) return;
      const count = sampleCount();
      const hz = sampleHz();
      const targetIdx = clamp(cur.cursorSampleIndex + Math.trunc(deltaSamples), 0, count - 1);
      const targetTime = clamp(targetIdx / hz, 0, cur.durationS);
      commit({
        ...cur,
        mode: 'paused',
        cursorTimeS: targetTime,
        cursorSampleIndex: targetIdx,
      });
    },

    seekTime(tSec: SimTimeSec, seekOptions?: { readonly snap?: boolean }): void {
      const cur = state();
      if (!canInteractWithTimeline(cur)) return;
      if (!Number.isFinite(tSec)) return;
      const count = sampleCount();
      const hz = sampleHz();
      const clampedT = clamp(tSec, 0, cur.durationS);
      const idx = timeToSampleIndex(clampedT, count, hz);
      const finalT = seekOptions?.snap ? clamp(idx / hz, 0, cur.durationS) : clampedT;
      commit({
        ...cur,
        cursorTimeS: finalT,
        cursorSampleIndex: idx,
      });
    },

    seekSample(sampleIndex: number): void {
      const cur = state();
      if (!canInteractWithTimeline(cur)) return;
      if (!Number.isFinite(sampleIndex)) return;
      const count = sampleCount();
      const hz = sampleHz();
      const idx = clamp(Math.round(sampleIndex), 0, count - 1);
      const tSec = clamp(idx / hz, 0, cur.durationS);
      commit({
        ...cur,
        cursorTimeS: tSec,
        cursorSampleIndex: idx,
      });
    },

    seekAndPause(flagTimeS: SimTimeSec): void {
      const cur = state();
      if (!canInteractWithTimeline(cur)) return;
      if (!Number.isFinite(flagTimeS)) return;
      const count = sampleCount();
      const hz = sampleHz();
      const clampedT = clamp(flagTimeS, 0, cur.durationS);
      const idx = timeToSampleIndex(clampedT, count, hz);
      commit({
        ...cur,
        mode: 'paused',
        cursorTimeS: clampedT,
        cursorSampleIndex: idx,
      });
    },

    advanceWallTime(dtWallS: number): boolean {
      const cur = state();
      if (cur.suspended || cur.mode !== 'playing' || cur.durationS <= 0 || sampleCount() <= 1) {
        return false;
      }
      if (!Number.isFinite(dtWallS) || dtWallS <= 0) return false;
      const count = sampleCount();
      const hz = sampleHz();
      const nextRaw = cur.cursorTimeS + dtWallS * cur.rate;
      if (nextRaw >= cur.durationS - END_TIME_EPS) {
        if (cur.loop) {
          const wrapped = cur.durationS > 0 ? nextRaw % cur.durationS : 0;
          const idx = timeToSampleIndex(wrapped, count, hz);
          commit({
            ...cur,
            mode: 'playing',
            cursorTimeS: wrapped,
            cursorSampleIndex: idx,
          });
          return true;
        }
        commit({
          ...cur,
          mode: 'paused',
          cursorTimeS: cur.durationS,
          cursorSampleIndex: Math.max(0, count - 1),
        });
        return true;
      }
      const nextT = clamp(nextRaw, 0, cur.durationS);
      const idx = timeToSampleIndex(nextT, count, hz);
      commit({
        ...cur,
        cursorTimeS: nextT,
        cursorSampleIndex: idx,
      });
      return true;
    },

    setLoop(enabled: boolean): void {
      const cur = state();
      commit({
        ...cur,
        loop: Boolean(enabled),
      });
    },

    setRate(nextRate: PlaybackRate): void {
      if (!isPlaybackRate(nextRate)) return;
      const cur = state();
      commit({
        ...cur,
        rate: nextRate,
      });
    },

    setFocusTrack(trackId: string | null): void {
      const cur = state();
      if (trackId !== null && availableTrackIds.length > 0 && !availableTrackIds.includes(trackId)) {
        return;
      }
      commit({
        ...cur,
        focusTrackId: trackId,
      });
    },

    setSuspended(nextSuspended: boolean): void {
      const cur = state();
      const flag = Boolean(nextSuspended);
      if (cur.suspended === flag && (!flag || cur.mode === 'paused')) return;
      commit({
        ...cur,
        suspended: flag,
        mode: flag ? 'paused' : cur.mode,
      });
    },

    bindEpisode,

    bindEpisodeBundle(
      bundle: Readonly<EpisodeBundleV2>,
      bindOptions?: BindEpisodeOptions,
    ): void {
      const tracks = bundle.tracks;
      const trackIds = tracks.map((t) => t.id);
      let maxDuration = 0;
      let maxActive = 0;
      let maxSamples = 0;
      for (const track of tracks) {
        if (track.totalDurationS > maxDuration) maxDuration = track.totalDurationS;
        if (track.activeExcitationDurationS > maxActive) {
          maxActive = track.activeExcitationDurationS;
        }
        if (track.sampleCount > maxSamples) maxSamples = track.sampleCount;
      }
      const isSteady = bundle.mode === 'steady_trim' || maxSamples <= 1;
      if (isSteady) {
        maxDuration = 0;
        maxActive = 0;
      }
      const trackMetas: PlaybackTrackMeta[] = tracks.map((track) => ({
        id: track.id,
        durationS: isSteady || track.sampleCount <= 1 ? 0 : track.totalDurationS,
        activeExcitationDurationS: isSteady || track.sampleCount <= 1
          ? 0
          : track.activeExcitationDurationS,
        sampleCount: track.sampleCount,
      }));
      bindEpisode(
        {
          durationS: maxDuration,
          activeExcitationDurationS: maxActive,
          sampleCount: maxSamples,
          sampleHz: bundle.sampleHz,
          trackIds,
          defaultFocusTrackId: trackIds[0] ?? null,
          trackMetas,
        },
        bindOptions,
      );
    },

    subscribe(listener: PlaybackMachineListener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    dispose(): void {
      listeners.clear();
    },
  };
}
