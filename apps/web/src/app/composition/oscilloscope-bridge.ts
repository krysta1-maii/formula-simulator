import { batch, createSignal, untrack, type Accessor } from 'solid-js';
import {
  EPISODE_BUNDLE_SAMPLE_HZ,
  ProtocolException,
  asSimTimeSec,
  createNoDepartureDiagnosis,
  type DepartureDiagnosisV1,
  type EpisodeBundleV2,
  type EpisodeProgressChunk,
  type LoadUnit,
  type PlaybackStateV1,
  type SimTimeSec,
  type SweepCellOutcome,
  type SweepMetric,
} from '@fs01/protocol';
import {
  CarpetPlotRenderer,
  FrictionCirclesRenderer,
  GgDiagramRenderer,
  MultiLaneOscilloscope,
  OscilloscopeSeries,
  type CaliperIntervalStats,
  type ChannelCursorReadout as OscChannelCursorReadout,
  type GgDiagramSnapshot as OscGgDiagramSnapshot,
  type TimeViewportState as OscTimeViewportState,
} from '@fs01/oscilloscope';
import type { PhysicsMachine, PlaybackMachine } from '../../domain/machines';
import type { EpisodeSolverHost } from '../../domain/ports/episode-solver';
import type { FileSink } from '../../domain/ports/file-sink';
import type {
  CaliperIntervalStatsSnapshot,
  CaliperRange,
  CarpetRendererPort,
  ChannelCursorReadout,
  DeltaModeConfig,
  FrictionCirclesStateSnapshot,
  GgDiagramSnapshot,
  KeypointFlagSnapshot,
  MultiTrackCursorReadoutSnapshot,
  OscilloscopeChannelGroupId,
  OscilloscopeLaneSnapshot,
  OscilloscopeLaneSpec,
  TimeViewportState,
} from '../../domain/ports/viewport';
import {
  createReplayIoController,
  type ReplayIoController,
} from '../../domain/replay/controller';
import {
  reconcileDepartureKeypoints,
  resolveTrackDepartureDiagnosis,
  type OscilloscopeBottomWidgetMode,
  type OscilloscopeStackController,
  type PhysicsController,
  type PlaybackController,
  type PresetComparisonTrack,
  type WorkstationSourceModeMachine,
} from '../../domain/workstation';

export function adaptCursorReadout(ro: OscChannelCursorReadout | null): ChannelCursorReadout | null {
  if (!ro) return null;
  return {
    sampleIndex: ro.sampleIndex,
    timeSec: ro.tRel,
    simTimeSec: ro.t,
    channelGroup: ro.groupId,
    unit: ro.traces[0]?.unit ?? '',
    traces: ro.traces.map((t) => ({
      key: t.key,
      label: t.label,
      color: t.color,
      value: t.valueB,
      baselineValue: t.valueA,
      deltaValue: t.delta,
      unit: t.unit,
    })),
  };
}

export function adaptTimeViewport(
  vp: OscTimeViewportState,
  alignToExcitationTrigger: boolean,
): TimeViewportState {
  return {
    viewStartSec: vp.viewStartSec,
    viewWindowSec: vp.viewWindowSec,
    followTail: vp.autoFollow,
    alignToExcitationTrigger,
  };
}

function visibleTraceKeysEqual(
  a: readonly string[] | null | undefined,
  b: readonly string[] | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function laneConfigsEqual(
  a: readonly OscilloscopeLaneSpec[],
  b: readonly OscilloscopeLaneSpec[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const la = a[i]!;
    const lb = b[i]!;
    if (
      la.id !== lb.id
      || la.channelGroup !== lb.channelGroup
      || la.heightWeight !== lb.heightWeight
      || !visibleTraceKeysEqual(la.visibleTraceKeys, lb.visibleTraceKeys)
    ) {
      return false;
    }
  }
  return true;
}

function timeViewportsEqual(a: TimeViewportState, b: TimeViewportState): boolean {
  return (
    a.viewStartSec === b.viewStartSec
    && a.viewWindowSec === b.viewWindowSec
    && a.followTail === b.followTail
    && a.alignToExcitationTrigger === b.alignToExcitationTrigger
  );
}

export function adaptCaliperStats(stats: CaliperIntervalStats | null): CaliperIntervalStatsSnapshot | null {
  if (!stats) return null;
  return {
    t1Sec: stats.tStart,
    t2Sec: stats.tEnd,
    dtSec: stats.durationSec,
    sampleCount: stats.sampleCount,
    traces: stats.traces.map((t) => ({
      key: t.key,
      label: t.label,
      color: t.color,
      min: t.min,
      max: t.max,
      avg: t.mean,
      delta: t.deltaEndStart,
      unit: t.unit,
    })),
  };
}

export function adaptGgSnapshot(snap: OscGgDiagramSnapshot | null): GgDiagramSnapshot | null {
  if (!snap) return null;
  const focusedPreset = snap.presets.find((p) => p.isFocused) ?? snap.presets[0] ?? null;
  const cur = snap.cursorPoint;
  return {
    current: cur
      ? {
          axG: cur.axG,
          ayG: cur.ayG,
          totalG: Math.hypot(cur.axG, cur.ayG),
          speedKph: cur.speedKph,
          timeSec: cur.tRel,
        }
      : null,
    peakLatG: focusedPreset?.peakLatG ?? 0,
    peakAccelG: focusedPreset?.peakAccelG ?? 0,
    peakBrakeG: focusedPreset?.peakDecelG ?? 0,
    sampleCount: focusedPreset?.sampleCount ?? 0,
    suspended: snap.suspended,
  };
}

export function adaptCarpetPlotRenderer(canvas: HTMLCanvasElement): CarpetRendererPort {
  const inner = new CarpetPlotRenderer(canvas);
  let activeMetricId: SweepMetric = 'cplvN';
  return {
    setMetric: (metricId) => {
      activeMetricId = metricId;
      inner.setMetric(metricId);
    },
    setColormap: (colormap) => inner.setColormap(colormap),
    setShowContours: (show) => inner.setShowContours(show),
    setCallbacks: (callbacks) => {
      const mapHover = (hit: {
        readonly ix: number;
        readonly iy: number;
        readonly cellIndex: number;
        readonly xValue: number;
        readonly yValue: number;
        readonly metricValue: number;
        readonly status: 'pending' | 'ok' | 'trim' | 'numerics' | 'cancelled' | 'invalid' | 'internal';
        readonly outcome: SweepCellOutcome | null;
        readonly outcomeCode: number;
        readonly metrics: Readonly<Partial<Record<SweepMetric, number>>>;
      }) => ({
        ix: hit.ix,
        iy: hit.iy,
        cellIndex: hit.cellIndex,
        xValue: hit.xValue,
        yValue: hit.yValue,
        value: hit.metricValue,
        status: hit.status,
        outcome: hit.outcome,
        outcomeCode: hit.outcomeCode,
        metrics: hit.metrics,
      });
      inner.setCallbacks({
        ...(callbacks.onHoverChange
          ? { onHoverChange: (hit) => callbacks.onHoverChange!(hit ? mapHover(hit) : null) }
          : {}),
        ...(callbacks.onCellClick
          ? { onCellClick: (hit) => callbacks.onCellClick!(mapHover(hit)) }
          : {}),
      });
    },
    attachInteraction: (targetCanvas) => inner.attachInteraction(targetCanvas),
    setGrid: (spec) => {
      const nextMetric: SweepMetric = spec.metricOrder.includes(activeMetricId)
        ? activeMetricId
        : (spec.metricOrder[0] ?? 'cplvN');
      activeMetricId = nextMetric;
      inner.setGridConfig({
        xAxis: {
          path: (spec.xPath ?? 'setup.torsionRateF') as 'setup.torsionRateF',
          label: spec.xLabel,
          unit: spec.xUnit,
        },
        yAxis: {
          path: (spec.yPath ?? 'setup.torsionRateR') as 'setup.torsionRateR',
          label: spec.yLabel,
          unit: spec.yUnit,
        },
        xValues: spec.xValues,
        yValues: spec.yValues,
        metricId: nextMetric,
        metricOrder: spec.metricOrder,
      });
    },
    setCell: (cellIndex, metrics, status, outcome) =>
      inner.setCellByIndex(cellIndex, metrics, status, outcome),
    setSelectedCell: (ix, iy) => inner.setSelectedCell(ix, iy),
    setHoveredCell: (ix, iy) => inner.setHoveredCell(ix, iy),
    resize: (width, height, dpr) => inner.resize(width, height, dpr),
    render: () => inner.render(),
    getViewportSnapshot: () => {
      const snap = inner.getViewportSnapshot();
      return {
        width: snap.cssWidth,
        height: snap.cssHeight,
        nx: snap.nx,
        ny: snap.ny,
        metricId: snap.metricId,
        colormap: snap.colormap,
        minVal: snap.valueMin,
        maxVal: snap.valueMax,
        validCount: snap.validCount,
        completedCount: snap.completedCount,
        failedCount: snap.failedCount,
        totalCount: snap.totalCount,
        convergedCount: snap.convergedCount,
        unsettledCount: snap.unsettledCount,
        departedCount: snap.departedCount,
        trimUnreachableCount: snap.trimUnreachableCount,
        plantInfeasibleCount: snap.plantInfeasibleCount,
        numericsDivergedCount: snap.numericsDivergedCount,
        departedRate: snap.departedRate,
        unsettledRate: snap.unsettledRate,
        metricMean: snap.metricMean,
        bestCell: snap.bestCell,
      };
    },
    getPerfStats: () => inner.getPerfStats(),
    resetPerfStats: () => inner.resetPerfStats(),
    dispose: () => inner.dispose(),
  };
}

export type WorkstationReplayController = ReplayIoController<
  ReturnType<PhysicsMachine['exitImportedFile']>,
  ReturnType<PhysicsMachine['cloneImportedToEditable']>
>;

export interface OscilloscopeComparePort {
  readonly comparePresetIds: Accessor<readonly string[]>;
  readonly compareResults: Accessor<readonly PresetComparisonTrack[]>;
  readonly compareBusy: Accessor<boolean>;
  readonly compareError: Accessor<string | null>;
  toggleComparePreset(presetId: string): void;
  setComparePresetIds(presetIds: readonly string[]): void;
  clearPresetCompare(): void;
  cancelPendingCompare(clearResults: boolean): void;
  clearCompareResults(): void;
}

export interface OscilloscopeBridgeDeps {
  readonly initialLanes?: readonly OscilloscopeLaneSpec[];
  readonly initialUnits: LoadUnit;
  readonly initialBottomWidgetMode: OscilloscopeBottomWidgetMode;
  readonly episodeHost: EpisodeSolverHost;
  readonly fileSink: FileSink;
  readonly computeInputHash: (input: ReturnType<PhysicsMachine['input']>) => string;
  readonly showToast: (message: string, durationMs?: number) => void;
  readonly physicsMachine: PhysicsMachine;
  readonly playbackMachine: PlaybackMachine;
  readonly sourceModeMachine: WorkstationSourceModeMachine;
  readonly comparePort: OscilloscopeComparePort;
  readonly getUnits: () => LoadUnit;
  readonly setUnits: (units: LoadUnit) => void;
  readonly persistUiState: () => void;
}

export interface OscilloscopeBridge {
  readonly oscilloscope: MultiLaneOscilloscope;
  readonly controller: OscilloscopeStackController;
  readonly physicsController: PhysicsController;
  readonly playbackController: PlaybackController;
  readonly replayIo: WorkstationReplayController;
  readonly bottomWidgetMode: Accessor<OscilloscopeBottomWidgetMode>;
  getFrictionRenderer(): FrictionCirclesRenderer | null;
  getGgRenderer(): GgDiagramRenderer | null;
  syncSnapshots(): void;
  syncCursorSnapshots(): void;
  disableDeltaModeIfEnabled(): void;
  bindEpisodeBundle(
    bundle: EpisodeBundleV2,
    opts: {
      readonly episodeEpoch: number;
      readonly focusTrackId: string | null;
      readonly preserveCursor: boolean;
    },
  ): { readonly hasPinnedBaseline: boolean };
  restoreCommittedEpisode(abortedEpoch?: number): void;
  handleEpisodeProgress(chunk: EpisodeProgressChunk): void;
  prepareSuspended(): void;
  applySuspended(isSuspended: boolean): void;
  syncPlaybackAndFocusTrack(pState: PlaybackStateV1): void;
  setUnits(units: LoadUnit): void;
  renderAll(): void;
  dispose(): void;
}

function projectPhysicsController(
  m: PhysicsMachine,
  actions: Pick<PhysicsController, 'cloneImportedToEditable' | 'exitImportedFile'>,
): PhysicsController {
  const {
    input, vehicle, setup, boundary, excitation, driver, feasibilityReport, suspended, mode, status,
    progress, solvedSampleCount, totalSampleCount, episodeEpoch, failureReason, solvedSnapshot,
    tracks, bundle, staticFeatures, sourceKind, importedFileName, alignedSetupPresetId,
    alignedExcitationPresetId, cacheStats, compareTrackCount, lastCommittedInput, getSliceForPath,
    commitInput, patchVehicle, patchSetup, patchBoundary, patchExcitation, patchDriver,
    setDriverMode, patchDriverParams, applyPreset, cancelActiveSolve,
  } = m;
  return {
    input, vehicle, setup, boundary, excitation, driver, feasibilityReport, suspended, mode, status,
    progress, solvedSampleCount, totalSampleCount, episodeEpoch, failureReason, solvedSnapshot,
    tracks, bundle, staticFeatures, sourceKind, importedFileName, alignedSetupPresetId,
    alignedExcitationPresetId, cacheStats, compareTrackCount, lastCommittedInput, getSliceForPath,
    commitInput, patchVehicle, patchSetup, patchBoundary, patchExcitation, patchDriver,
    setDriverMode, patchDriverParams, applyPreset,
    cancelSolve: cancelActiveSolve,
    cloneImportedToEditable: actions.cloneImportedToEditable,
    exitImportedFile: actions.exitImportedFile,
  };
}

function projectPlaybackController(m: PlaybackMachine): PlaybackController {
  const {
    state, mode, cursorTimeS, cursorSampleIndex, durationS, activeExcitationDurationS, sampleCount,
    loop, rate, focusTrackId, focusedTrackDurationS, focusedTrackActiveDurationS,
    focusedTrackSampleCount, isCursorPastFocusedTrackEnd, suspended, isStartAligned, isFlagAligned,
    play, pause, togglePlay, resetToStart, step, seekTime, seekSample, seekAndPause, setLoop,
    setRate, setFocusTrack,
  } = m;
  return {
    state, mode, cursorTimeS, cursorSampleIndex, durationS, activeExcitationDurationS, sampleCount,
    loop, rate, focusTrackId, focusedTrackDurationS, focusedTrackActiveDurationS,
    focusedTrackSampleCount, isCursorPastFocusedTrackEnd, suspended, isStartAligned, isFlagAligned,
    play, pause, togglePlay, resetToStart, step, seekTime, seekSample, seekAndPause, setLoop,
    setRate, setFocusTrack,
  };
}

export function createOscilloscopeBridge(deps: OscilloscopeBridgeDeps): OscilloscopeBridge {
  const {
    episodeHost,
    fileSink,
    computeInputHash,
    showToast,
    physicsMachine,
    playbackMachine,
    sourceModeMachine,
    comparePort,
    getUnits,
    setUnits,
    persistUiState,
  } = deps;

  const replayIo: WorkstationReplayController = createReplayIoController({
    getSolverHost: () => episodeHost,
    getPhysicsInput: () => physicsMachine.input(),
    getSolvedSnapshot: () => physicsMachine.solvedSnapshot(),
    getActiveBundle: () => physicsMachine.bundle(),
    getFocusTrackId: () => playbackMachine.focusTrackId(),
    getSourceKind: () => physicsMachine.sourceKind(),
    getEpisodeStatus: () => physicsMachine.status(),
    getSuspended: () => physicsMachine.suspended(),
    getEpisodeEpoch: () => physicsMachine.episodeEpoch(),
    computeInputHash,
    onImportedBundle: (result) => {
      comparePort.cancelPendingCompare(false);
      physicsMachine.loadImportedEpisode(result.bundle, {
        fileName: result.fileName,
        input: result.inputSnapshot,
        replayHeader: result.replayHeader ?? null,
      });
    },
    onExitImported: () => {
      comparePort.cancelPendingCompare(false);
      const res = physicsMachine.exitImportedFile();
      if (!res.feasible) {
        comparePort.clearCompareResults();
      }
      return res;
    },
    onCloneImportedToEditable: () => {
      comparePort.cancelPendingCompare(true);
      return physicsMachine.cloneImportedToEditable();
    },
    showToast,
    fileSink,
  });

  const physicsController = projectPhysicsController(physicsMachine, {
    cloneImportedToEditable: () => replayIo.cloneToEditable(),
    exitImportedFile: () => replayIo.returnToLive(),
  });
  const playbackController = projectPlaybackController(playbackMachine);

  const [bottomWidgetMode, setBottomWidgetModeSignal] = createSignal<OscilloscopeBottomWidgetMode>(
    deps.initialBottomWidgetMode,
  );
  const [keypoints, setKeypoints] = createSignal<readonly KeypointFlagSnapshot[]>([]);
  const [departureDiagnosis, setDepartureDiagnosis] = createSignal<DepartureDiagnosisV1>(
    createNoDepartureDiagnosis(),
  );
  const [frictionState, setFrictionState] = createSignal<FrictionCirclesStateSnapshot | null>(null);
  const [ggSnapshot, setGgSnapshot] = createSignal<GgDiagramSnapshot | null>(null);
  const [multiTrackReadout, setMultiTrackReadout] = createSignal<MultiTrackCursorReadoutSnapshot | null>(null);
  const [laneSnapshots, setLaneSnapshots] = createSignal<readonly OscilloscopeLaneSnapshot[]>([]);
  const [lanes, setLanes] = createSignal<readonly OscilloscopeLaneSpec[]>([]);
  const [sharedViewport, setSharedViewport] = createSignal<TimeViewportState>({
    viewStartSec: 0,
    viewWindowSec: 5,
    followTail: false,
    alignToExcitationTrigger: false,
  });
  const [caliperRange, setCaliperRangeSignal] = createSignal<CaliperRange | null>(null);
  const [caliperStatsByLane, setCaliperStatsByLane] = createSignal<
    Readonly<Record<string, CaliperIntervalStatsSnapshot | null>>
  >({});
  const [alignToTrigger, setAlignToTriggerSignal] = createSignal(false);
  const [deltaMode, setDeltaModeSignal] = createSignal<DeltaModeConfig>({
    enabled: false,
    presetAIndex: 0,
    presetBIndex: 1,
  });

  let frictionRenderer: FrictionCirclesRenderer | null = null;
  let ggRenderer: GgDiagramRenderer | null = null;

  const oscilloscope = new MultiLaneOscilloscope({
    ...(deps.initialLanes ? { initialLanes: deps.initialLanes } : {}),
    units: deps.initialUnits,
    onViewportChange: (vp) => {
      const nextViewport = adaptTimeViewport(vp, untrack(alignToTrigger));
      if (!timeViewportsEqual(untrack(sharedViewport), nextViewport)) {
        setSharedViewport(nextViewport);
      }
    },
    onCursorChange: (_sampleIndex, timeSec, source) => {
      if (
        (source === 'pointer' || source === 'drag' || source === 'keyboard')
        && timeSec !== null
        && Number.isFinite(timeSec)
      ) {
        playbackMachine.seekTime(asSimTimeSec(timeSec));
      }
    },
    onSeekFlag: (timeSec) => {
      playbackMachine.seekAndPause(timeSec);
    },
    onFocusTrackChange: (trackId) => {
      if (playbackMachine.focusTrackId() !== trackId) {
        playbackMachine.setFocusTrack(trackId);
      }
    },
    onMultiTrackCursorReadout: (readout) => {
      setMultiTrackReadout(readout as unknown as MultiTrackCursorReadoutSnapshot | null);
    },
  });

  const disableDeltaModeIfEnabled = (): void => {
    if (!deltaMode().enabled) return;
    const nextDelta: DeltaModeConfig = {
      ...deltaMode(),
      enabled: false,
    };
    setDeltaModeSignal(nextDelta);
    oscilloscope.setDeltaMode(false, {
      presetAIndex: nextDelta.presetAIndex,
      presetBIndex: nextDelta.presetBIndex,
    });
  };

  const mapLaneSnapshots = (
    snaps: ReturnType<MultiLaneOscilloscope['getLaneSnapshots']>,
  ): OscilloscopeLaneSnapshot[] =>
    snaps.map((s) => ({
      id: s.id,
      index: s.index,
      channelGroup: s.channelGroup,
      mounted: s.mounted,
      suspended: s.suspended,
      heightWeight: s.heightWeight,
      cursorReadout: adaptCursorReadout(s.cursorReadout),
      ...(s.focusTrackId !== undefined ? { focusTrackId: s.focusTrackId } : {}),
    }));

  const syncSharedViewportIfChanged = (): void => {
    const nextViewport = adaptTimeViewport(oscilloscope.getSharedViewport(), alignToTrigger());
    if (!timeViewportsEqual(sharedViewport(), nextViewport)) {
      setSharedViewport(nextViewport);
    }
  };

  const syncSnapshots = (): void => {
    batch(() => {
      const snaps = oscilloscope.getLaneSnapshots({
        includeAnnotations: false,
        includeTrackReadouts: false,
      });
      const nextLanes = oscilloscope.getLaneConfigs();
      if (!laneConfigsEqual(lanes(), nextLanes)) {
        setLanes(nextLanes);
      }
      setLaneSnapshots(mapLaneSnapshots(snaps));
      syncSharedViewportIfChanged();
      const cr = oscilloscope.getCaliperRange();
      setCaliperRangeSignal(cr ? { t1Sec: cr.t1, t2Sec: cr.t2 } : null);
      const statsMap: Record<string, CaliperIntervalStatsSnapshot | null> = {};
      for (const lane of snaps) {
        statsMap[lane.id] = adaptCaliperStats(oscilloscope.getLaneCaliperStats(lane.id));
      }
      setCaliperStatsByLane(statsMap);
      const oscDelta = oscilloscope.getDeltaModeConfig();
      if (oscDelta.enabled !== deltaMode().enabled) {
        setDeltaModeSignal({
          enabled: oscDelta.enabled,
          presetAIndex: oscDelta.presetAIndex,
          presetBIndex: oscDelta.presetBIndex,
        });
      }
      const firstAnnotations = snaps[0] ? oscilloscope.getLaneAnnotations(snaps[0].id) : undefined;
      const rawFlags: KeypointFlagSnapshot[] = firstAnnotations
        ? firstAnnotations.anchors.map((a) => ({
            id: a.id,
            kind: a.kind,
            priority: a.priority,
            sampleIndex: a.sampleIndex,
            timeSec: a.timeSec,
            simTimeSec: a.simTimeSec,
            value: a.value,
            unit: a.unit,
            symbol: a.symbol,
            label: a.label,
            detail: a.detail,
            color: a.color,
            departureKind: a.departureKind,
            wheel: a.wheel,
            active: playbackMachine.isFlagAligned(a.simTimeSec),
          }))
        : [];
      const activeBundle = physicsMachine.bundle();
      const focusedTrack = activeBundle
        ? (activeBundle.tracks.find((t) => t.id === playbackMachine.focusTrackId()) ?? activeBundle.tracks[0] ?? null)
        : null;
      const sampleHz = activeBundle?.sampleHz ?? 100;
      const diag = resolveTrackDepartureDiagnosis({
        status: physicsMachine.status(),
        focusedTrack,
        sampleHz,
      });
      const oscTracks = oscilloscope.getEpisodeTracks();
      const focusedOscTrack = oscTracks.find(
        (t) => t.id === (focusedTrack?.id ?? playbackMachine.focusTrackId()),
      ) ?? oscTracks[0] ?? null;
      const excitationStartTimeS = focusedOscTrack
        ? focusedOscTrack.series.getExcitationStartTime()
        : 0;
      setDepartureDiagnosis(diag);
      const nextKeypoints = reconcileDepartureKeypoints(
        rawFlags,
        diag,
        focusedTrack?.sampleCount ?? 0,
        sampleHz,
        {
          alignToExcitationTrigger: alignToTrigger(),
          excitationStartTimeS,
          isFlagAligned: (simTime) => playbackMachine.isFlagAligned(simTime),
        },
      );
      setKeypoints(nextKeypoints);
      setFrictionState(
        frictionRenderer ? (frictionRenderer.getStateSnapshot() as FrictionCirclesStateSnapshot) : null,
      );
      setGgSnapshot(adaptGgSnapshot(ggRenderer ? ggRenderer.getSnapshot() : null));
    });
  };

  const syncCursorSnapshots = (): void => {
    batch(() => {
      const snaps = oscilloscope.getLaneSnapshots({
        includeAnnotations: false,
        includeTrackReadouts: false,
      });
      setLaneSnapshots(mapLaneSnapshots(snaps));
      syncSharedViewportIfChanged();
      const currentKeypoints = untrack(keypoints);
      if (currentKeypoints.length > 0) {
        let activeChanged = false;
        for (let i = 0; i < currentKeypoints.length; i += 1) {
          const kp = currentKeypoints[i]!;
          if (kp.active !== playbackMachine.isFlagAligned(kp.simTimeSec)) {
            activeChanged = true;
            break;
          }
        }
        if (activeChanged) {
          const nextKeypoints = currentKeypoints.map((kp) => {
            const nextActive = playbackMachine.isFlagAligned(kp.simTimeSec);
            return kp.active === nextActive ? kp : { ...kp, active: nextActive };
          });
          setKeypoints(nextKeypoints);
        }
      }
      setFrictionState(
        frictionRenderer ? (frictionRenderer.getStateSnapshot() as FrictionCirclesStateSnapshot) : null,
      );
      setGgSnapshot(adaptGgSnapshot(ggRenderer ? ggRenderer.getSnapshot() : null));
    });
  };

  const controller: OscilloscopeStackController = {
    lanes,
    laneSnapshots,
    sharedViewport,
    sampleCount: playbackMachine.sampleCount,
    durationSec: playbackMachine.durationS,
    suspended: physicsMachine.suspended,
    cursorIndex: () => (playbackMachine.sampleCount() > 0 ? playbackMachine.cursorSampleIndex() : null),
    cursorTimeSec: () => (playbackMachine.sampleCount() > 0 ? playbackMachine.cursorTimeS() : null),
    caliperRange,
    caliperStatsByLane,
    alignToTrigger,
    deltaMode,
    comparePresetIds: comparePort.comparePresetIds,
    compareResults: comparePort.compareResults,
    compareBusy: comparePort.compareBusy,
    compareError: comparePort.compareError,
    keypoints,
    departureDiagnosis,
    bottomWidgetMode,
    frictionState,
    ggSnapshot,
    baselineA: replayIo.baselineA,
    busyIo: replayIo.busyIo,
    units: getUnits,
    focusTrackId: playbackMachine.focusTrackId,
    multiTrackReadout,

    addLane(channelGroup?: OscilloscopeChannelGroupId): string | null {
      if (sourceModeMachine.sourceMode() === 'live-suspended') return null;
      const id = oscilloscope.addLane(channelGroup ?? 'loads');
      syncSnapshots();
      return id;
    },

    removeLane(laneId: string): boolean {
      const removed = oscilloscope.removeLane(laneId);
      syncSnapshots();
      return removed;
    },

    setLaneChannelGroup(laneId: string, channelGroup: OscilloscopeChannelGroupId): boolean {
      const ok = oscilloscope.setLaneChannelGroup(laneId, channelGroup);
      syncSnapshots();
      return ok;
    },

    setLaneVisibleTraceKeys(laneId: string, keys: readonly string[] | null): boolean {
      const ok = oscilloscope.setLaneVisibleTraceKeys(laneId, keys);
      syncSnapshots();
      return ok;
    },

    reorderLanes(orderedIds: readonly string[]): void {
      oscilloscope.reorderLanes(orderedIds);
      syncSnapshots();
    },

    mountLaneCanvas(
      laneId: string,
      canvas: HTMLCanvasElement,
      opts?: { readonly attachInteraction?: boolean },
    ): () => void {
      oscilloscope.mountLaneCanvas(laneId, canvas, opts);
      oscilloscope.setSuspended(physicsMachine.suspended());
      syncSnapshots();
      return () => {
        oscilloscope.unmountLaneCanvas(laneId);
        syncSnapshots();
      };
    },

    mountFrictionCanvas(canvas: HTMLCanvasElement): () => void {
      frictionRenderer?.dispose();
      const instance = new FrictionCirclesRenderer(canvas);
      frictionRenderer = instance;
      oscilloscope.attachFrictionCirclesRenderer(instance);
      syncSnapshots();
      return () => {
        if (frictionRenderer !== instance) return;
        oscilloscope.attachFrictionCirclesRenderer(null);
        instance.dispose();
        frictionRenderer = null;
        setFrictionState(null);
      };
    },

    mountGgCanvas(canvas: HTMLCanvasElement): () => void {
      ggRenderer?.dispose();
      const instance = new GgDiagramRenderer(canvas);
      ggRenderer = instance;
      oscilloscope.attachGgDiagramRenderer(instance);
      syncSnapshots();
      return () => {
        if (ggRenderer !== instance) return;
        oscilloscope.attachGgDiagramRenderer(null);
        instance.dispose();
        ggRenderer = null;
        setGgSnapshot(null);
      };
    },

    resizeLane(laneId: string, width: number, height: number, dpr?: number): void {
      oscilloscope.resizeLane(laneId, width, height, dpr);
      oscilloscope.getLaneRenderer(laneId)?.render();
    },

    resizeFrictionCanvas(width: number, height: number, dpr?: number): void {
      oscilloscope.resizeFrictionCircles(width, height, dpr);
      frictionRenderer?.render();
    },

    resizeGgCanvas(width: number, height: number, dpr?: number): void {
      oscilloscope.resizeGgDiagram(width, height, dpr);
      ggRenderer?.render();
    },

    setBottomWidgetMode(mode: OscilloscopeBottomWidgetMode): void {
      setBottomWidgetModeSignal(mode);
      persistUiState();
    },

    toggleBottomWidgetMode(): void {
      setBottomWidgetModeSignal((prev) => (prev === 'frictionCircles' ? 'ggDiagram' : 'frictionCircles'));
      persistUiState();
    },

    setAlignToTrigger(enabled: boolean): void {
      setAlignToTriggerSignal(Boolean(enabled));
      oscilloscope.setAlignToExcitationTrigger(Boolean(enabled));
      syncSnapshots();
    },

    setDeltaMode(
      enabled: boolean,
      opts?: { readonly presetAIndex?: number; readonly presetBIndex?: number },
    ): void {
      const next: DeltaModeConfig = {
        enabled: Boolean(enabled),
        presetAIndex: opts?.presetAIndex ?? deltaMode().presetAIndex,
        presetBIndex: opts?.presetBIndex ?? deltaMode().presetBIndex,
      };
      setDeltaModeSignal(next);
      oscilloscope.setDeltaMode(next.enabled, {
        presetAIndex: next.presetAIndex,
        presetBIndex: next.presetBIndex,
      });
      syncSnapshots();
    },

    setCaliperRange(t1: number | null, t2: number | null): void {
      oscilloscope.setCaliperRange(t1, t2);
      syncSnapshots();
    },

    clearCaliper(): void {
      oscilloscope.setCaliperRange(null, null);
      syncSnapshots();
    },

    scrubToIndex(sampleIndex: number): void {
      playbackMachine.seekSample(sampleIndex);
    },

    jumpToFlag(flagTimeS: SimTimeSec): void {
      playbackMachine.seekAndPause(flagTimeS);
    },

    toggleComparePreset(presetId: string): void {
      comparePort.toggleComparePreset(presetId);
    },

    setComparePresetIds(presetIds: readonly string[]): void {
      comparePort.setComparePresetIds(presetIds);
    },

    clearPresetCompare(): void {
      comparePort.clearPresetCompare();
    },

    pinBaselineA(label?: string) {
      const pinned = replayIo.pinBaselineA(label);
      const bundle = physicsMachine.bundle();
      if (pinned && bundle) {
        oscilloscope.setEpisodeBundle(bundle, {
          focusTrackId: playbackMachine.focusTrackId(),
          baselineA: OscilloscopeSeries.fromFlatWords(pinned.telemetryF64, pinned.sampleCount, {
            sampleHz: bundle.sampleHz,
          }),
          preserveCursor: true,
        });
        syncSnapshots();
      }
      return pinned;
    },

    clearBaselineA(): void {
      replayIo.clearBaselineA();
      const bundle = physicsMachine.bundle();
      if (bundle ? bundle.tracks.length < 2 : physicsMachine.tracks().length < 2) {
        disableDeltaModeIfEnabled();
      }
      if (bundle) {
        oscilloscope.setEpisodeBundle(bundle, {
          focusTrackId: playbackMachine.focusTrackId(),
          baselineA: null,
          preserveCursor: true,
        });
        syncSnapshots();
      }
    },

    renderFrame(): void {
      oscilloscope.renderAll();
    },

    exportReplayFile: async (format, compression, download) => {
      if (!sourceModeMachine.permissions().canExportTrajectory) {
        throw new ProtocolException(
          'E_INFEASIBLE',
          '物理未闭合挂起态禁止导出轨迹或遥测数据，请先修复冲突参数',
        );
      }
      return replayIo.exportReplayFile(format, compression, download);
    },
    importReplayFile: (input, fileName) => replayIo.importReplayFile(input, fileName),
    openNativeReplayFile: (directPath) => replayIo.openNativeReplayFile(directPath),

    setUnits(units: LoadUnit): void {
      setUnits(units);
    },

    setFocusTrack(trackId: string): void {
      if (sourceModeMachine.sourceMode() === 'live-suspended') return;
      playbackMachine.setFocusTrack(trackId);
    },

    zoomIn(): void {
      oscilloscope.zoomIn();
      syncSnapshots();
    },

    zoomOut(): void {
      oscilloscope.zoomOut();
      syncSnapshots();
    },

    resetView(): void {
      oscilloscope.resetView();
      syncSnapshots();
    },
  };

  return {
    oscilloscope,
    controller,
    physicsController,
    playbackController,
    replayIo,
    bottomWidgetMode,
    getFrictionRenderer: () => frictionRenderer,
    getGgRenderer: () => ggRenderer,
    syncSnapshots,
    syncCursorSnapshots,
    disableDeltaModeIfEnabled,

    bindEpisodeBundle(bundle, opts) {
      const pinned = replayIo.baselineA();
      const baselineSeries = pinned
        ? OscilloscopeSeries.fromFlatWords(pinned.telemetryF64, pinned.sampleCount, {
            sampleHz: bundle.sampleHz,
          })
        : null;
      oscilloscope.setEpisodeBundle(bundle, {
        episodeEpoch: opts.episodeEpoch,
        focusTrackId: opts.focusTrackId,
        baselineA: baselineSeries,
        preserveCursor: opts.preserveCursor,
      });
      oscilloscope.syncPlaybackState(playbackMachine.getSnapshot());
      return { hasPinnedBaseline: Boolean(pinned) };
    },

    restoreCommittedEpisode(abortedEpoch?: number): void {
      if (abortedEpoch !== undefined) {
        oscilloscope.discardEpisodePreview(abortedEpoch);
      } else {
        oscilloscope.discardEpisodePreview();
      }
      oscilloscope.restoreCommittedEpisode();
      if (physicsMachine.bundle()) {
        oscilloscope.syncPlaybackState(playbackMachine.getSnapshot());
      }
      syncSnapshots();
      oscilloscope.renderAll();
    },

    handleEpisodeProgress(chunk: EpisodeProgressChunk): void {
      if (chunk.telemetryBuffer) {
        const words = new Float64Array(chunk.telemetryBuffer);
        oscilloscope.updateEpisodeTrackProgress(chunk.trackId, {
          episodeEpoch: chunk.episodeEpoch,
          trackIndex: chunk.trackIndex,
          telemetryF64: words,
          startSampleIndex: chunk.startSampleIndex,
          chunkSampleCount: chunk.chunkSampleCount,
          solvedSampleCount: chunk.solvedSampleCount,
          totalSampleCount: chunk.totalSampleCount,
          sampleHz: EPISODE_BUNDLE_SAMPLE_HZ,
        });
        syncSnapshots();
      }
    },

    prepareSuspended(): void {
      oscilloscope.discardEpisodePreview();
      oscilloscope.restoreCommittedEpisode();
    },

    applySuspended(isSuspended: boolean): void {
      oscilloscope.setSuspended(isSuspended);
    },

    syncPlaybackAndFocusTrack(pState: PlaybackStateV1): void {
      oscilloscope.syncPlaybackState(pState);
      if (pState.focusTrackId && oscilloscope.getFocusTrackId() !== pState.focusTrackId) {
        const nextReadout = oscilloscope.setFocusTrack(pState.focusTrackId);
        if (
          alignToTrigger()
          && nextReadout
          && Number.isFinite(nextReadout.simTimeSec)
          && Math.abs(nextReadout.simTimeSec - pState.cursorTimeS) > 1e-6
        ) {
          playbackMachine.seekTime(asSimTimeSec(nextReadout.simTimeSec));
        }
      }
    },

    setUnits(units: LoadUnit): void {
      oscilloscope.setUnits(units);
      syncSnapshots();
    },

    renderAll(): void {
      oscilloscope.renderAll();
    },

    dispose(): void {
      oscilloscope.dispose();
      frictionRenderer?.dispose();
      frictionRenderer = null;
      ggRenderer?.dispose();
      ggRenderer = null;
      replayIo.dispose();
    },
  };
}
