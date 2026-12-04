import { batch, createSignal } from 'solid-js';
import {
  FS01_REPLAY_MAX_UNCOMPRESSED_BYTES,
  ProtocolException,
  TELEMETRY_SAMPLE_OFFSETS,
  detectReplayContainerFormat,
  type LoadUnit, type PhysicsWorkerClient, type ReplayCompression, type ReplayExportFormat,
  type ReplayExportResult, type ReplaySeriesData, type ReplaySessionInfo,
} from '@fs01/protocol';
import {
  FrictionCirclesRenderer, OSCILLOSCOPE_CAPACITY, OSCILLOSCOPE_SAMPLE_STRIDE,
  OscilloscopeSeries, WaveformRenderer, computeSeriesSummary, computeSummaryDelta,
  type ChannelCursorReadout, type CursorChangeSource, type FrictionCirclesStateSnapshot,
  type OscilloscopeChannelGroupId, type OscilloscopePerfStats, type SeriesSummary,
  type SeriesSummaryDelta, type WaveformViewportSnapshot,
} from '@fs01/oscilloscope';
import type { FileSink } from '../ports/file-sink';
import type { OscBridgePort } from '../ports/osc-bridge';
import type {
  DockOscilloscopeViewModelAccessors,
  OscilloscopeViewModel,
} from './oscilloscope-view-model';

export type {
  DockOscilloscopeViewModelAccessors,
  OscilloscopeBaselineInfo,
  OscilloscopeViewModel,
} from './oscilloscope-view-model';

export interface PinnedBaselineA {
  readonly label: string;
  readonly pinnedAtIso: string;
  readonly sampleCount: number;
  readonly durationSec: number;
  readonly series: OscilloscopeSeries;
  readonly summary: SeriesSummary | null;
}

export interface ReplayControllerHost {
  getClient(): PhysicsWorkerClient | null;
  getUnits(): LoadUnit;
  getSetupLabel(): string;
  getReplaySession(): ReplaySessionInfo | null;
  setReplaySession(info: ReplaySessionInfo | null): void;
  getRunning?(): boolean;
  setRunning(running: boolean): void;
  pullLatestFrame(forceSync?: boolean): boolean;
  showToast(message: string, durationMs?: number): void;
  isOscDetached?(): boolean;
  /** Optional injected binary file sink for native desktop save/open dialogs. */
  readonly fileSink?: FileSink;
  /** Optional injected cross-window binary oscilloscope bridge port. */
  readonly oscBridge?: OscBridgePort;
}

export interface ReplayImportResult {
  readonly session: ReplaySessionInfo;
  readonly series: ReplaySeriesData;
}

const SUMMARY_REFRESH_INTERVAL_MS = 160;
const FRICTION_SNAPSHOT_INTERVAL_MS = 80;
const DEFAULT_FRICTION_REF_PEAK_N = 4500;

function readClientRunning(client: PhysicsWorkerClient | null): boolean | null {
  if (!client) return null;
  const maybe = (client as unknown as { isRunning?: unknown }).isRunning;
  return typeof maybe === 'boolean' ? maybe : null;
}

export function createReplayOscilloscopeController(host: ReplayControllerHost) {
  const liveSeries = new OscilloscopeSeries(OSCILLOSCOPE_CAPACITY);
  const fileSeries = new OscilloscopeSeries(OSCILLOSCOPE_CAPACITY);

  // Reactive UI signals for OscilloscopeDock.tsx.
  const [channelGroup, setChannelGroupSignal] = createSignal<OscilloscopeChannelGroupId>('loads');
  const [sampleCount, setSampleCount] = createSignal(0);
  const [durationSec, setDurationSec] = createSignal(0);
  const [totalDropped, setTotalDropped] = createSignal(0);
  const [sourceMode, setSourceMode] = createSignal<'live' | 'file'>('live');
  const [cursorIndex, setCursorIndexSignal] = createSignal<number | null>(null);
  const [cursorTimeSec, setCursorTimeSec] = createSignal<number | null>(null);
  const [hoverIndex, setHoverIndex] = createSignal<number | null>(null);
  const [cursorReadout, setCursorReadout] = createSignal<ChannelCursorReadout | null>(null);
  const [viewport, setViewport] = createSignal<WaveformViewportSnapshot | null>(null);
  const [activeSummary, setActiveSummary] = createSignal<SeriesSummary | null>(null);
  const [baselineA, setBaselineA] = createSignal<PinnedBaselineA | null>(null);
  const [compareEnabled, setCompareEnabledSignal] = createSignal(true);
  const [summaryDelta, setSummaryDelta] = createSignal<SeriesSummaryDelta | null>(null);
  const [frictionState, setFrictionState] = createSignal<FrictionCirclesStateSnapshot | null>(null);
  const [fileSeriesMeta, setFileSeriesMeta] = createSignal<Omit<ReplaySeriesData, 'words'> | null>(null);
  const [busyIo, setBusyIo] = createSignal(false);

  // WebGL2 renderers (mounted lazily when OscilloscopeDock mounts).
  let waveformRenderer: WaveformRenderer | null = null;
  let frictionRenderer: FrictionCirclesRenderer | null = null;
  let waveformResizeObserver: ResizeObserver | null = null;
  let frictionResizeObserver: ResizeObserver | null = null;

  // Coalesced latest-request-wins seek state for 60+ Hz drag scrubbing.
  let seekInFlight = false;
  let inFlightSeekPromise: Promise<void> | null = null;
  let pendingSeekIndex: number | null = null;
  let seekEpoch = 0;
  let scrubSeq = 0;
  let ioInFlight = false;
  let runningBeforeReplay: boolean | null = null;
  let adaptiveFrictionRefPeakN = DEFAULT_FRICTION_REF_PEAK_N;

  // Throttle heavy KPI / HUD snapshot recalculation while streaming live.
  let lastSummaryMs = 0;
  let lastFrictionSnapshotMs = 0;
  let lastSummaryVersion = -1;
  let lastSyncedUnits: LoadUnit = host.getUnits();
  let disposed = false;

  const fileSink = host.fileSink;
  const oscBridge = host.oscBridge;
  const isOscBridgeReady = (): boolean => Boolean(oscBridge?.isAvailable());

  // Serialized + coalesced detached oscilloscope binary IPC queue (A-P1-3).
  interface QueuedOscLiveBatch {
    chunks: Float64Array[];
    sampleCount: number;
    reset: boolean;
    droppedCount: number;
  }
  let oscBinaryTail: Promise<void> = Promise.resolve();
  let oscLivePushInFlight = false;
  let oscLivePending: QueuedOscLiveBatch | null = null;

  function enqueueOscBinaryTask<T>(fn: () => Promise<T>): Promise<T> {
    const run = oscBinaryTail.then(() => fn());
    oscBinaryTail = run.then(() => undefined, () => undefined);
    return run;
  }

  function clearPendingOscLivePush(): void {
    oscLivePending = null;
  }

  async function flushOscLiveBatchQueue(): Promise<void> {
    try {
      while (!disposed && oscLivePending !== null) {
        if (!host.isOscDetached?.() || sourceMode() !== 'live' || !isOscBridgeReady()) {
          oscLivePending = null;
          break;
        }
        const batchToSend = oscLivePending;
        oscLivePending = null;

        let merged: Float64Array;
        if (batchToSend.chunks.length === 0) {
          merged = new Float64Array(0);
        } else if (batchToSend.chunks.length === 1) {
          merged = batchToSend.chunks[0]!;
        } else {
          merged = new Float64Array(batchToSend.sampleCount * OSCILLOSCOPE_SAMPLE_STRIDE);
          let off = 0;
          for (const chunk of batchToSend.chunks) {
            merged.set(chunk, off);
            off += chunk.length;
          }
        }

        await enqueueOscBinaryTask(() =>
          oscBridge!.pushLiveBatch(
            merged,
            batchToSend.sampleCount,
            batchToSend.reset,
            batchToSend.droppedCount,
          ),
        ).catch(() => undefined);
      }
    } finally {
      oscLivePushInFlight = false;
      if (!disposed && oscLivePending !== null) {
        oscLivePushInFlight = true;
        void flushOscLiveBatchQueue();
      }
    }
  }

  function enqueueOscLiveBatchPush(
    words: Float64Array,
    sampleCount: number,
    reset: boolean,
    droppedCount: number,
  ): void {
    if (disposed) return;
    const wordLen = sampleCount * OSCILLOSCOPE_SAMPLE_STRIDE;
    const copied = wordLen > 0 ? words.slice(0, wordLen) : new Float64Array(0);
    const clampedDropped = Math.max(0, Math.trunc(droppedCount));

    if (reset || oscLivePending === null) {
      oscLivePending = {
        chunks: wordLen > 0 ? [copied] : [],
        sampleCount,
        reset,
        droppedCount: clampedDropped,
      };
    } else {
      if (wordLen > 0) {
        oscLivePending.chunks.push(copied);
      }
      oscLivePending.sampleCount += sampleCount;
      oscLivePending.droppedCount += clampedDropped;
    }

    // Cap coalesced payload to ring capacity (newest 6,000 frames) so backpressure
    // never exceeds host OSC_MAX_SNAPSHOT_BYTES or leaks memory.
    if (oscLivePending.sampleCount > OSCILLOSCOPE_CAPACITY) {
      let excess = oscLivePending.sampleCount - OSCILLOSCOPE_CAPACITY;
      while (excess > 0 && oscLivePending.chunks.length > 0) {
        const head = oscLivePending.chunks[0]!;
        const headSamples = Math.floor(head.length / OSCILLOSCOPE_SAMPLE_STRIDE);
        if (headSamples <= excess) {
          oscLivePending.chunks.shift();
          excess -= headSamples;
          oscLivePending.sampleCount -= headSamples;
        } else {
          oscLivePending.chunks[0] = head.subarray(excess * OSCILLOSCOPE_SAMPLE_STRIDE);
          oscLivePending.sampleCount -= excess;
          excess = 0;
        }
      }
    }

    if (oscLivePushInFlight) return;
    oscLivePushInFlight = true;
    void flushOscLiveBatchQueue();
  }

  const activeSeries = (): OscilloscopeSeries =>
    sourceMode() === 'file' ? fileSeries : liveSeries;

  const effectiveBaselineSeries = (): OscilloscopeSeries | null =>
    compareEnabled() ? (baselineA()?.series ?? null) : null;

  function recomputeSummary(force = false): void {
    const series = activeSeries();
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (!force && series.version === lastSummaryVersion) return;
    if (!force && now - lastSummaryMs < SUMMARY_REFRESH_INTERVAL_MS) return;
    lastSummaryMs = now;
    lastSummaryVersion = series.version;

    const sum = computeSeriesSummary(series);
    const pin = baselineA();
    const delta = pin?.summary && sum ? computeSummaryDelta(pin.summary, sum) : null;
    batch(() => {
      setActiveSummary(sum);
      setSummaryDelta(delta);
    });
  }

  function refreshCursorReadout(indexOverride?: number | null): void {
    const series = activeSeries();
    const idx = indexOverride !== undefined
      ? indexOverride
      : (hoverIndex() ?? cursorIndex() ?? (series.count > 0 ? series.count - 1 : null));
    if (idx === null || series.count === 0) {
      setCursorReadout(null);
      return;
    }
    const clamped = Math.max(0, Math.min(series.count - 1, idx));
    const readout = series.getChannelReadoutAt(
      channelGroup(),
      clamped,
      host.getUnits(),
      effectiveBaselineSeries(),
    );
    setCursorReadout(readout);
  }

  function updateAdaptiveFrictionRef(series: OscilloscopeSeries, index: number, reset = false): void {
    if (reset) {
      adaptiveFrictionRefPeakN = DEFAULT_FRICTION_REF_PEAK_N;
    }
    if (series.count > 0 && index >= 0 && index < series.count) {
      let maxCornerFmax = 0;
      const cap = series.capacity;
      const slot = (series.head + index) % cap;
      const base = slot * OSCILLOSCOPE_SAMPLE_STRIDE + TELEMETRY_SAMPLE_OFFSETS.tire_fmax;
      const words = series.words;
      for (let c = 0; c < 4; c += 1) {
        const f = words[base + c]!;
        if (Number.isFinite(f) && f > maxCornerFmax) maxCornerFmax = f;
      }
      if (maxCornerFmax > adaptiveFrictionRefPeakN * 0.92) {
        adaptiveFrictionRefPeakN = Math.max(
          DEFAULT_FRICTION_REF_PEAK_N,
          Math.ceil((maxCornerFmax * 1.15) / 500) * 500,
        );
      }
    }
    frictionRenderer?.setReferencePeakN(adaptiveFrictionRefPeakN);
  }

  function syncFrictionFromSeriesIndex(index: number, rebuildTrail: boolean): void {
    if (!frictionRenderer) return;
    const series = activeSeries();
    if (series.count === 0) return;
    const clamped = Math.max(0, Math.min(series.count - 1, index));
    updateAdaptiveFrictionRef(series, clamped, false);
    frictionRenderer.updateFromSeriesIndex(series, clamped, {
      rebuildTrail,
      referencePeakN: adaptiveFrictionRefPeakN,
    });
    setFrictionState(frictionRenderer.getStateSnapshot());
  }

  function bindSeriesToWaveform(): void {
    if (!waveformRenderer) return;
    waveformRenderer.setSeries(activeSeries(), effectiveBaselineSeries());
    waveformRenderer.render();
    setViewport(waveformRenderer.getViewportSnapshot());
  }

  function syncSeriesStats(): void {
    const series = activeSeries();
    batch(() => {
      setSampleCount(series.count);
      setDurationSec(series.durationSec);
    });
  }

  /**
   * Clears the pinned oscilloscope cursor and resumes live friction-circle / readout tracking.
   * Called when playback resumes or simulation resets (R4-F17).
   */
  function clearCursor(): void {
    batch(() => {
      setCursorIndexSignal(null);
      setCursorTimeSec(null);
    });
    waveformRenderer?.setCursorIndex(null, false);
    const series = activeSeries();
    if (series.count > 0) {
      syncFrictionFromSeriesIndex(series.count - 1, true);
      refreshCursorReadout(hoverIndex() ?? series.count - 1);
    } else {
      frictionRenderer?.clearTrails();
      setCursorReadout(null);
    }
  }

  /**
   * Drains lossless 100 Hz telemetry samples from PhysicsWorkerClient into the live ring.
   * Called on every rAF tick regardless of whether the dock is open (zero drops at 0.05x-2x).
   */
  function drainFromBackend(): number {
    const client = host.getClient();
    if (!client || !client.isReady) return 0;
    const batchData = client.drainTelemetrySamples();
    if (!batchData) return 0;

    if (batchData.droppedCount > 0) {
      setTotalDropped((prev) => prev + batchData.droppedCount);
    }
    liveSeries.appendBatch(batchData.words, batchData.sampleCount, batchData.reset);
    if (host.isOscDetached?.() && sourceMode() === 'live' && isOscBridgeReady()) {
      enqueueOscLiveBatchPush(
        batchData.words,
        batchData.sampleCount,
        batchData.reset,
        batchData.droppedCount,
      );
    }

    if (sourceMode() === 'live') {
      syncSeriesStats();
      if (batchData.reset) {
        batch(() => {
          setCursorIndexSignal(null);
          setCursorTimeSec(null);
        });
        adaptiveFrictionRefPeakN = DEFAULT_FRICTION_REF_PEAK_N;
        frictionRenderer?.setReferencePeakN(adaptiveFrictionRefPeakN);
        frictionRenderer?.clearTrails();
        waveformRenderer?.setCursorIndex(null, false);
        waveformRenderer?.resetView();
      }
      if (frictionRenderer && liveSeries.count > 0 && cursorIndex() === null) {
        // Push newly arrived samples into the 2x2 breathing friction circle trail cleanly.
        const startIdx = Math.max(0, liveSeries.count - Math.min(batchData.sampleCount, 60));
        for (let i = startIdx; i < liveSeries.count; i += 1) {
          updateAdaptiveFrictionRef(liveSeries, i, false);
          frictionRenderer.updateFromSeriesIndex(liveSeries, i, {
            rebuildTrail: false,
            referencePeakN: adaptiveFrictionRefPeakN,
          });
        }
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (now - lastFrictionSnapshotMs >= FRICTION_SNAPSHOT_INTERVAL_MS) {
          lastFrictionSnapshotMs = now;
          setFrictionState(frictionRenderer.getStateSnapshot());
        }
      }
      recomputeSummary(batchData.reset);
      if (cursorIndex() === null && hoverIndex() === null && liveSeries.count > 0) {
        refreshCursorReadout(liveSeries.count - 1);
      }
    }
    return batchData.sampleCount;
  }

  /**
   * Latest-request-wins coalesced Worker seek for 60+ Hz bidirectional cursor scrubbing.
   * Guarantees zero orphan replay sessions when superseded by returnToLive / importReplayFile (R4-F03).
   */
  function scheduleWorkerSeek(targetIndex: number): void {
    scrubSeq += 1;
    pendingSeekIndex = targetIndex;
    if (seekInFlight) return;
    const myEpoch = seekEpoch;
    seekInFlight = true;
    let task: Promise<void> | null = null;
    task = (async () => {
      try {
        while (pendingSeekIndex !== null && !disposed && myEpoch === seekEpoch) {
          const nextIdx = pendingSeekIndex;
          pendingSeekIndex = null;
          const client = host.getClient();
          if (!client || !client.isReady) break;

          let session = host.getReplaySession();
          if (!session) {
            if (runningBeforeReplay === null) {
              runningBeforeReplay = readClientRunning(client) ?? host.getRunning?.() ?? false;
            }
            // Open isolated live-ring replay directly at the scrubbed sample index.
            host.setRunning(false);
            const openedSession = await client.openReplay({
              source: 'live-ring',
              initialSampleIndex: nextIdx,
            });
            if (disposed || myEpoch !== seekEpoch) {
              // R4-F03: Never orphan an opened Worker replay session on epoch invalidation.
              await client.closeReplay(openedSession.replaySessionId).catch(() => undefined);
              if (!disposed) {
                const restoredRunning = readClientRunning(client) ?? runningBeforeReplay ?? false;
                runningBeforeReplay = null;
                host.setRunning(restoredRunning);
                host.pullLatestFrame(true);
              }
              break;
            }
            session = openedSession;
            host.setReplaySession(openedSession);
            // R4-F38: Drain any 1-3 frames emitted right before Worker paused into replay.
            drainFromBackend();
            const syncedIdx = liveSeries.count > 0
              ? Math.max(0, Math.min(liveSeries.count - 1, openedSession.sampleIndex))
              : openedSession.sampleIndex;
            if (sourceMode() === 'live' && pendingSeekIndex === null) {
              batch(() => {
                setCursorIndexSignal(syncedIdx);
                setCursorTimeSec(openedSession.t);
              });
              waveformRenderer?.setCursorIndex(syncedIdx, true);
              refreshCursorReadout(syncedIdx);
              syncFrictionFromSeriesIndex(syncedIdx, true);
            }
            host.pullLatestFrame(true);
            continue;
          }

          const clampedIdx = Math.max(0, Math.min(session.sampleCount - 1, nextIdx));
          const updated = await client.seekReplay(session.replaySessionId, clampedIdx);
          if (disposed || myEpoch !== seekEpoch) break;
          host.setReplaySession(updated);
          host.pullLatestFrame(true);
        }
      } catch (error) {
        if (!disposed && myEpoch === seekEpoch) {
          const msg = error instanceof Error ? error.message : String(error);
          host.showToast(`回放定位失败：${msg}`);
        }
      } finally {
        seekInFlight = false;
        if (inFlightSeekPromise === task) {
          inFlightSeekPromise = null;
        }
        // R4-F03: Never silently drop a pending seek queued after an epoch change.
        if (pendingSeekIndex !== null && !disposed) {
          const restartIdx = pendingSeekIndex;
          pendingSeekIndex = null;
          scheduleWorkerSeek(restartIdx);
        }
      }
    })();
    inFlightSeekPromise = task;
  }

  /** Moves cursor programmatically or from user drag and triggers coalesced 3D pose scrub. */
  function scrubToIndex(sampleIndex: number, syncWorker = true): void {
    const series = activeSeries();
    if (series.count === 0) return;
    const clamped = Math.max(0, Math.min(series.count - 1, Math.round(sampleIndex)));
    const tSec = series.getTimeAt(clamped);
    batch(() => {
      setCursorIndexSignal(clamped);
      setCursorTimeSec(tSec);
    });
    waveformRenderer?.setCursorIndex(clamped, true);
    refreshCursorReadout(clamped);
    syncFrictionFromSeriesIndex(clamped, true);
    if (syncWorker) {
      scheduleWorkerSeek(clamped);
    }
  }

  /** Broadcasts lightweight scalar playback & cursor state to the detached oscilloscope window. */
  function syncDetachedPlaybackState(): void {
    if (!host.isOscDetached?.() || !isOscBridgeReady()) return;
    void oscBridge!.sendControl({
      sourceWindow: 'main',
      action: 'sync-state',
      units: host.getUnits(),
      cursorIndex: cursorIndex(),
      running: host.getRunning?.() ?? true,
      isReplay: host.getReplaySession() !== null,
      sourceMode: sourceMode(),
    }).catch(() => undefined);
  }

  /** Called by workbenchStore when TopBar ±10ms step moves the active replay/live sample. */
  function syncCursorFromWorkbench(session: ReplaySessionInfo | null): void {
    if (session) {
      const series = activeSeries();
      const clamped = series.count > 0
        ? Math.max(0, Math.min(series.count - 1, session.sampleIndex))
        : session.sampleIndex;
      batch(() => {
        setCursorIndexSignal(clamped);
        setCursorTimeSec(session.t);
      });
      waveformRenderer?.setCursorIndex(clamped, true);
      refreshCursorReadout(clamped);
      syncFrictionFromSeriesIndex(clamped, true);
      syncDetachedPlaybackState();
      return;
    }
    // Live stepForward without replay session: place cursor on latest live sample.
    if (sourceMode() === 'live' && liveSeries.count > 0) {
      const latestIdx = liveSeries.count - 1;
      batch(() => {
        setCursorIndexSignal(latestIdx);
        setCursorTimeSec(liveSeries.getTimeAt(latestIdx));
      });
      waveformRenderer?.setCursorIndex(latestIdx, false);
      refreshCursorReadout(latestIdx);
      syncFrictionFromSeriesIndex(latestIdx, false);
    }
    syncDetachedPlaybackState();
  }

  /** Exits replay/file inspection and returns cleanly to live streaming with zero pollution. */
  async function returnToLive(): Promise<void> {
    const scrubSeqAtStart = scrubSeq;
    seekEpoch += 1;
    pendingSeekIndex = null;
    if (inFlightSeekPromise) {
      await inFlightSeekPromise.catch(() => undefined);
    }
    if (disposed || scrubSeq !== scrubSeqAtStart) {
      return;
    }
    const client = host.getClient();
    const session = host.getReplaySession();
    if (session && client && client.isReady) {
      await client.closeReplay(session.replaySessionId);
      host.setReplaySession(null);
      const restoredRunning = readClientRunning(client) ?? runningBeforeReplay ?? false;
      runningBeforeReplay = null;
      host.setRunning(restoredRunning);
      host.pullLatestFrame(true);
    } else if (runningBeforeReplay !== null) {
      const restoredRunning = readClientRunning(client) ?? runningBeforeReplay;
      runningBeforeReplay = null;
      host.setRunning(restoredRunning);
    }
    batch(() => {
      setSourceMode('live');
      setFileSeriesMeta(null);
      setCursorIndexSignal(null);
      setCursorTimeSec(null);
      setHoverIndex(null);
    });
    adaptiveFrictionRefPeakN = DEFAULT_FRICTION_REF_PEAK_N;
    frictionRenderer?.setReferencePeakN(adaptiveFrictionRefPeakN);
    lastSummaryVersion = -1;
    syncSeriesStats();
    waveformRenderer?.setCursorIndex(null, false);
    waveformRenderer?.resetView();
    bindSeriesToWaveform();
    if (liveSeries.count > 0) {
      syncFrictionFromSeriesIndex(liveSeries.count - 1, true);
      refreshCursorReadout(liveSeries.count - 1);
    } else {
      frictionRenderer?.clearTrails();
      setCursorReadout(null);
    }
    recomputeSummary(true);
    if (host.isOscDetached?.() && isOscBridgeReady()) {
      clearPendingOscLivePush();
      void enqueueOscBinaryTask(() => oscBridge!.pushFullSnapshot(liveSeries, 'live')).catch(() => undefined);
      void oscBridge!.sendControl({
        sourceWindow: 'main',
        action: 'sync-state',
        sourceMode: 'live',
        isReplay: false,
        cursorIndex: null,
        running: host.getRunning?.() ?? true,
      }).catch(() => undefined);
    }
  }

  /** Pins the current active series as Baseline A for A/B waveform & KPI delta comparison. */
  function pinBaselineA(label?: string): PinnedBaselineA | null {
    const series = activeSeries();
    if (series.count === 0) {
      host.showToast('当前示波缓冲为空，无法固定基线 A');
      return null;
    }
    const snapshot = series.cloneSnapshot();
    const summary = computeSeriesSummary(snapshot);
    const pinned: PinnedBaselineA = {
      label: label ?? host.getSetupLabel(),
      pinnedAtIso: new Date().toISOString(),
      sampleCount: snapshot.count,
      durationSec: snapshot.durationSec,
      series: snapshot,
      summary,
    };
    const curSum = computeSeriesSummary(series);
    batch(() => {
      setBaselineA(pinned);
      setCompareEnabledSignal(true);
      setActiveSummary(curSum);
      setSummaryDelta(pinned.summary && curSum ? computeSummaryDelta(pinned.summary, curSum) : null);
    });
    waveformRenderer?.setBaselineSeries(snapshot);
    refreshCursorReadout();
    if (host.isOscDetached?.() && isOscBridgeReady()) {
      void enqueueOscBinaryTask(() => oscBridge!.pushBaselineA(pinned.label, pinned.series)).catch(() => undefined);
      void oscBridge!.sendControl({
        sourceWindow: 'main',
        action: 'compare-enabled',
        compareEnabled: true,
      }).catch(() => undefined);
    }
    host.showToast(`已固定基线 A（${snapshot.count} 帧）`);
    return pinned;
  }

  function clearBaselineA(): void {
    batch(() => {
      setBaselineA(null);
      setSummaryDelta(null);
    });
    waveformRenderer?.setBaselineSeries(null);
    refreshCursorReadout();
    if (host.isOscDetached?.() && isOscBridgeReady()) {
      void enqueueOscBinaryTask(() => oscBridge!.pushBaselineA('', null)).catch(() => undefined);
    }
    host.showToast('已清除基线 A');
  }

  function setCompareEnabled(enabled: boolean): void {
    setCompareEnabledSignal(enabled);
    waveformRenderer?.setBaselineSeries(enabled ? (baselineA()?.series ?? null) : null);
    refreshCursorReadout();
    if (host.isOscDetached?.() && isOscBridgeReady()) {
      void oscBridge!.sendControl({
        sourceWindow: 'main',
        action: 'compare-enabled',
        compareEnabled: enabled,
      }).catch(() => undefined);
    }
  }

  function setChannelGroup(group: OscilloscopeChannelGroupId): void {
    setChannelGroupSignal(group);
    if (waveformRenderer) {
      waveformRenderer.setChannelGroup(group);
      waveformRenderer.render();
      setViewport(waveformRenderer.getViewportSnapshot());
    }
    refreshCursorReadout();
    if (host.isOscDetached?.() && isOscBridgeReady()) {
      void oscBridge!.sendControl({
        sourceWindow: 'main',
        action: 'channel-group',
        channelGroup: group,
      }).catch(() => undefined);
    }
  }

  function syncUnits(units: LoadUnit): void {
    if (units === lastSyncedUnits) return;
    lastSyncedUnits = units;
    if (waveformRenderer) {
      waveformRenderer.setUnits(units);
      waveformRenderer.render();
      setViewport(waveformRenderer.getViewportSnapshot());
    }
    refreshCursorReadout();
    if (host.isOscDetached?.() && isOscBridgeReady()) {
      void oscBridge!.sendControl({
        sourceWindow: 'main',
        action: 'units',
        units,
      }).catch(() => undefined);
    }
  }

  function zoomIn(): void {
    waveformRenderer?.zoomIn();
    if (waveformRenderer) {
      waveformRenderer.render();
      setViewport(waveformRenderer.getViewportSnapshot());
    }
  }

  function zoomOut(): void {
    waveformRenderer?.zoomOut();
    if (waveformRenderer) {
      waveformRenderer.render();
      setViewport(waveformRenderer.getViewportSnapshot());
    }
  }

  function resetView(): void {
    waveformRenderer?.resetView();
    if (waveformRenderer) {
      waveformRenderer.render();
      setViewport(waveformRenderer.getViewportSnapshot());
    }
  }

  /**
   * Worker-async `.fs01replay` (gzip or raw) / `.csv` export using Transferable (R4-G07).
   */
  async function exportReplayFile(
    format: ReplayExportFormat = 'fs01replay',
    compression: ReplayCompression = format === 'csv' ? 'none' : 'gzip',
    triggerDownload = true,
  ): Promise<ReplayExportResult> {
    const client = host.getClient();
    if (!client || !client.isReady) {
      throw new Error('物理引擎尚未就绪');
    }
    if (ioInFlight) {
      throw new Error('回放导入/导出正在进行中，请稍候');
    }
    ioInFlight = true;
    setBusyIo(true);
    try {
      const session = host.getReplaySession();
      const useActiveReplay = session !== null && session.source === 'fs01replay';
      const result = await client.exportReplay({
        format,
        compression,
        source: useActiveReplay ? 'active-replay' : 'live-ring',
        replaySessionId: useActiveReplay ? session.replaySessionId : null,
      });
      if (triggerDownload) {
        if (fileSink?.hasNativeDialog) {
          const saved = await fileSink.saveBinary(format, result.data, result.suggestedFileName);
          if (!saved.saved) {
            host.showToast('已取消保存');
            return result;
          }
        } else if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof document !== 'undefined') {
          const blob = new Blob([result.data], { type: result.mimeType });
          const url = URL.createObjectURL(blob);
          try {
            const link = document.createElement('a');
            link.href = url;
            link.download = result.suggestedFileName;
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
          } finally {
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          }
        }
      }
      const kb = (result.byteLength / 1024).toFixed(1);
      host.showToast(`已导出 ${result.suggestedFileName}（${result.sampleCount} 帧 · ${kb} KiB）`);
      return result;
    } finally {
      ioInFlight = false;
      setBusyIo(false);
    }
  }

  /**
   * Worker-async `.fs01replay` (raw or gzip) import with zero live simulation pollution (R4-G07).
   * Pre-validates size (<= 64 MiB) & magic header before closing any active replay session,
   * and closes any newly opened session if readReplaySeries fails (R4-F03 / R4-F38).
   */
  async function importReplayFile(
    input: File | ArrayBuffer | Uint8Array,
    expected?: { physicsConfigHash?: string | null; experimentConfigHash?: string | null },
  ): Promise<ReplayImportResult> {
    const client = host.getClient();
    if (!client || !client.isReady) {
      throw new Error('物理引擎尚未就绪');
    }
    if (ioInFlight) {
      throw new Error('回放导入/导出正在进行中，请稍候');
    }

    // R4-F38: Pre-check file/buffer size against 64 MiB limit BEFORE reading into memory or touching existing session.
    const declaredBytes = input instanceof ArrayBuffer
      ? input.byteLength
      : input instanceof Uint8Array
        ? input.byteLength
        : input.size;
    if (!Number.isFinite(declaredBytes) || declaredBytes <= 0) {
      throw new Error('回放文件为空，无法导入');
    }
    if (declaredBytes > FS01_REPLAY_MAX_UNCOMPRESSED_BYTES) {
      const limitMiB = Math.round(FS01_REPLAY_MAX_UNCOMPRESSED_BYTES / (1024 * 1024));
      throw new Error(`E_REPLAY_INCOMPATIBLE: 回放文件超过 ${limitMiB} MiB 上限`);
    }

    ioInFlight = true;
    setBusyIo(true);
    let closedPrevSession = false;
    try {
      // Read bytes and verify container magic header BEFORE invalidating any existing session.
      let transferBuffer: ArrayBuffer;
      if (input instanceof ArrayBuffer) {
        transferBuffer = input.slice(0);
      } else if (input instanceof Uint8Array) {
        const copy = new Uint8Array(input.byteLength);
        copy.set(input);
        transferBuffer = copy.buffer;
      } else {
        transferBuffer = await input.arrayBuffer();
      }
      if (transferBuffer.byteLength === 0 || transferBuffer.byteLength > FS01_REPLAY_MAX_UNCOMPRESSED_BYTES) {
        throw new Error('E_REPLAY_INCOMPATIBLE: 回放文件大小不合法');
      }
      const containerFormat = detectReplayContainerFormat(new Uint8Array(transferBuffer, 0, Math.min(8, transferBuffer.byteLength)));
      if (containerFormat === 'unknown') {
        throw new Error('E_REPLAY_INCOMPATIBLE: 非法 .fs01replay 文件头（需为 FS01RPL5 或 gzip 封装）');
      }

      // Cancel any in-flight live-ring seek and wait for it to close any orphan session.
      seekEpoch += 1;
      pendingSeekIndex = null;
      if (inFlightSeekPromise) {
        await inFlightSeekPromise.catch(() => undefined);
      }

      // Close any existing replay session cleanly before opening the external file.
      const prevSession = host.getReplaySession();
      if (prevSession) {
        await client.closeReplay(prevSession.replaySessionId);
        host.setReplaySession(null);
        closedPrevSession = true;
      }

      if (runningBeforeReplay === null) {
        runningBeforeReplay = readClientRunning(client) ?? host.getRunning?.() ?? false;
      }
      host.setRunning(false);

      const session = await client.openReplay({
        source: 'fs01replay',
        data: transferBuffer,
        expectedPhysicsConfigHash: expected?.physicsConfigHash ?? null,
        expectedExperimentConfigHash: expected?.experimentConfigHash ?? null,
      });

      let seriesData: ReplaySeriesData;
      try {
        seriesData = await client.readReplaySeries(session.replaySessionId);
        const packedWords = new Float64Array(seriesData.words);
        fileSeries.loadSeries(packedWords, seriesData.sampleCount);
      } catch (readErr) {
        // R4-F03: Never leave an opened external replay session orphaned on read/load failure.
        await client.closeReplay(session.replaySessionId).catch(() => undefined);
        throw readErr;
      }

      const { words: _discardWords, ...meta } = seriesData;
      host.setReplaySession(session);
      host.pullLatestFrame(true);

      batch(() => {
        setSourceMode('file');
        setFileSeriesMeta(meta);
        setCursorIndexSignal(session.sampleIndex);
        setCursorTimeSec(session.t);
        setHoverIndex(null);
      });
      adaptiveFrictionRefPeakN = DEFAULT_FRICTION_REF_PEAK_N;
      frictionRenderer?.setReferencePeakN(adaptiveFrictionRefPeakN);
      lastSummaryVersion = -1;
      syncSeriesStats();
      waveformRenderer?.resetView();
      waveformRenderer?.setCursorIndex(session.sampleIndex, true);
      bindSeriesToWaveform();
      syncFrictionFromSeriesIndex(session.sampleIndex, true);
      refreshCursorReadout(session.sampleIndex);
      recomputeSummary(true);
      if (host.isOscDetached?.() && isOscBridgeReady()) {
        clearPendingOscLivePush();
        void enqueueOscBinaryTask(() => oscBridge!.pushFullSnapshot(fileSeries, 'file')).catch(() => undefined);
        void oscBridge!.sendControl({
          sourceWindow: 'main',
          action: 'sync-state',
          sourceMode: 'file',
          isReplay: true,
          cursorIndex: session.sampleIndex,
          running: false,
        }).catch(() => undefined);
      }

      host.showToast(`已载入回放文件（${seriesData.sampleCount} 帧 · ${(seriesData.sampleCount / 100).toFixed(2)} s）`);
      return { session, series: seriesData };
    } catch (err) {
      // R4-F38: If we already closed a prior session and the new import failed, revert UI cleanly to live (no split-brain).
      if (closedPrevSession || host.getReplaySession() === null) {
        const restoredRunning = readClientRunning(client) ?? runningBeforeReplay ?? false;
        if (closedPrevSession) {
          runningBeforeReplay = null;
          host.setRunning(restoredRunning);
          host.pullLatestFrame(true);
        } else if (runningBeforeReplay !== null && sourceMode() === 'live') {
          runningBeforeReplay = null;
          host.setRunning(restoredRunning);
        }
        if (sourceMode() === 'file' && host.getReplaySession() === null) {
          batch(() => {
            setSourceMode('live');
            setFileSeriesMeta(null);
            setCursorIndexSignal(null);
            setCursorTimeSec(null);
            setHoverIndex(null);
          });
          lastSummaryVersion = -1;
          syncSeriesStats();
          waveformRenderer?.setCursorIndex(null, false);
          waveformRenderer?.resetView();
          bindSeriesToWaveform();
          if (liveSeries.count > 0) {
            syncFrictionFromSeriesIndex(liveSeries.count - 1, true);
            refreshCursorReadout(liveSeries.count - 1);
          } else {
            frictionRenderer?.clearTrails();
            setCursorReadout(null);
          }
          recomputeSummary(true);
        }
      }
      throw err;
    } finally {
      ioInFlight = false;
      setBusyIo(false);
    }
  }

  /** Opens `.fs01replay` via OS native Open Dialog (Contract §8.6.2, forbids .parquet/.csv). */
  async function openReplayFromNativeDialog(directPath?: string): Promise<ReplayImportResult | null> {
    if (!fileSink?.openReplayFile) {
      throw new ProtocolException('E_UNSUPPORTED', '原生回放文件打开对话框不可用');
    }
    const opened = await fileSink.openReplayFile(directPath);
    if (opened.cancelled || !opened.data) return null;
    return importReplayFile(opened.data);
  }

  /** Syncs the full current series + Pin A baseline to the detached oscilloscope bridge. */
  async function syncDetachedWindowBinary(): Promise<void> {
    if (!isOscBridgeReady()) return;
    clearPendingOscLivePush();
    await enqueueOscBinaryTask(() => oscBridge!.pushFullSnapshot(activeSeries(), sourceMode()));
    const pin = baselineA();
    await enqueueOscBinaryTask(() => oscBridge!.pushBaselineA(pin?.label ?? '', pin?.series ?? null));
    await oscBridge!.sendControl({
      sourceWindow: 'main',
      action: 'sync-state',
      channelGroup: channelGroup(),
      units: host.getUnits(),
      cursorIndex: cursorIndex(),
      compareEnabled: compareEnabled(),
      running: host.getRunning?.() ?? true,
      isReplay: host.getReplaySession() !== null,
      sourceMode: sourceMode(),
    });
  }

  /** Mounts the WebGL2 waveform canvas and attaches interaction + ResizeObserver. */
  function mountWaveformCanvas(canvas: HTMLCanvasElement): () => void {
    unmountWaveformCanvas();
    const renderer = new WaveformRenderer(canvas, {
      capacity: OSCILLOSCOPE_CAPACITY,
      channelGroup: channelGroup(),
      units: host.getUnits(),
      onCursorChange: (idx: number | null, _timeSec: number | null, source: CursorChangeSource) => {
        if (idx === null) {
          // R4-F38: Double-click / Escape clear exits active replay session cleanly.
          if (source === 'clear' && (host.getReplaySession() !== null || sourceMode() === 'file')) {
            void returnToLive();
            return;
          }
          clearCursor();
          return;
        }
        const syncWorker = source === 'pointer' || source === 'drag' || source === 'keyboard';
        scrubToIndex(idx, syncWorker);
      },
      onHoverChange: (idx: number | null) => {
        setHoverIndex(idx);
        refreshCursorReadout(idx);
      },
      onViewportChange: (vp: WaveformViewportSnapshot) => {
        setViewport(vp);
      },
    });
    waveformRenderer = renderer;
    const rect = canvas.getBoundingClientRect();
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    renderer.resize(Math.max(200, Math.round(rect.width || 640)), Math.max(100, Math.round(rect.height || 180)), dpr);
    renderer.setSeries(activeSeries(), effectiveBaselineSeries());
    renderer.attachInteraction(canvas);
    const cur = cursorIndex();
    if (cur !== null) renderer.setCursorIndex(cur, true);
    renderer.render();
    setViewport(renderer.getViewportSnapshot());

    if (typeof ResizeObserver !== 'undefined') {
      waveformResizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry || !waveformRenderer) return;
        const w = Math.max(120, Math.round(entry.contentRect.width));
        const h = Math.max(80, Math.round(entry.contentRect.height));
        const curDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        waveformRenderer.resize(w, h, curDpr);
        waveformRenderer.render();
        setViewport(waveformRenderer.getViewportSnapshot());
      });
      waveformResizeObserver.observe(canvas);
    }

    return () => unmountWaveformCanvas();
  }

  function unmountWaveformCanvas(): void {
    waveformResizeObserver?.disconnect();
    waveformResizeObserver = null;
    if (waveformRenderer) {
      waveformRenderer.detachInteraction();
      waveformRenderer.dispose();
      waveformRenderer = null;
    }
  }

  /** Mounts the WebGL2 2×2 breathing friction circles canvas. */
  function mountFrictionCanvas(canvas: HTMLCanvasElement): () => void {
    unmountFrictionCanvas();
    const renderer = new FrictionCirclesRenderer(canvas);
    frictionRenderer = renderer;
    const rect = canvas.getBoundingClientRect();
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    renderer.resize(Math.max(120, Math.round(rect.width || 220)), Math.max(120, Math.round(rect.height || 180)), dpr);
    const series = activeSeries();
    renderer.setReferencePeakN(adaptiveFrictionRefPeakN);
    if (series.count > 0) {
      const idx = cursorIndex() ?? (series.count - 1);
      updateAdaptiveFrictionRef(series, idx, false);
      renderer.updateFromSeriesIndex(series, idx, {
        rebuildTrail: true,
        referencePeakN: adaptiveFrictionRefPeakN,
      });
    }
    renderer.render();
    setFrictionState(renderer.getStateSnapshot());

    if (typeof ResizeObserver !== 'undefined') {
      frictionResizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry || !frictionRenderer) return;
        const w = Math.max(100, Math.round(entry.contentRect.width));
        const h = Math.max(100, Math.round(entry.contentRect.height));
        const curDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        frictionRenderer.resize(w, h, curDpr);
        frictionRenderer.render();
      });
      frictionResizeObserver.observe(canvas);
    }

    return () => unmountFrictionCanvas();
  }

  function unmountFrictionCanvas(): void {
    frictionResizeObserver?.disconnect();
    frictionResizeObserver = null;
    if (frictionRenderer) {
      frictionRenderer.dispose();
      frictionRenderer = null;
    }
  }

  /** Renders active GPU canvases once per rAF when the dock is visible. */
  function renderFrame(): void {
    syncUnits(host.getUnits());
    waveformRenderer?.render();
    frictionRenderer?.render();
  }

  /**
   * Deterministic full-buffer stress loader (for automated R4-2 6,000-frame A/B verification).
   * Populates the live oscilloscope series with `count` physically plausible 100 Hz samples
   * without mutating the live WASM physics state.
   */
  function loadSyntheticSeriesForBenchmark(count: number = OSCILLOSCOPE_CAPACITY, pinBaseline = true): number {
    const n = Math.max(1, Math.min(OSCILLOSCOPE_CAPACITY, Math.trunc(count)));
    const words = new Float64Array(n * OSCILLOSCOPE_SAMPLE_STRIDE);
    for (let i = 0; i < n; i += 1) {
      const off = i * OSCILLOSCOPE_SAMPLE_STRIDE;
      const t = i * 0.01;
      const w1 = Math.sin(t * 2.4);
      const w2 = Math.cos(t * 1.7);
      const w3 = Math.sin(t * 5.2) * 0.35;
      words[off + TELEMETRY_SAMPLE_OFFSETS.sample_seq] = i + 1;
      words[off + TELEMETRY_SAMPLE_OFFSETS.t] = t;
      words[off + TELEMETRY_SAMPLE_OFFSETS.step_count] = i * 5;
      words[off + TELEMETRY_SAMPLE_OFFSETS.segment] = 0;
      words[off + TELEMETRY_SAMPLE_OFFSETS.flags] = (i % 400 >= 120 && i % 400 < 126) ? 1 : 0;
      words[off + TELEMETRY_SAMPLE_OFFSETS.heave_mm] = -4.5 + w1 * 3.8 + w3;
      words[off + TELEMETRY_SAMPLE_OFFSETS.pitch_deg] = -0.35 + w2 * 0.85;
      words[off + TELEMETRY_SAMPLE_OFFSETS.roll_deg] = w1 * 1.45;
      words[off + TELEMETRY_SAMPLE_OFFSETS.rh_f_mm] = 27.0 + w2 * 4.2;
      words[off + TELEMETRY_SAMPLE_OFFSETS.rh_r_mm] = 42.0 - w2 * 4.5;
      words[off + TELEMETRY_SAMPLE_OFFSETS.pos_x_m] = i * 0.55;
      words[off + TELEMETRY_SAMPLE_OFFSETS.pos_z_m] = Math.sin(t * 0.35) * 4.0;
      for (let c = 0; c < 4; c += 1) {
        const side = c % 2 === 0 ? -1 : 1;
        const front = c < 2 ? 1 : -1;
        const fz = 2250 + front * w2 * 480 + side * w1 * 620 + w3 * 120;
        const fMax = fz * 1.48;
        const fx = front * w2 * 950;
        const fy = w1 * 1450;
        const usage = fMax > 1 ? Math.hypot(fx, fy) / fMax : 0;
        words[off + TELEMETRY_SAMPLE_OFFSETS.loads + c] = fz;
        words[off + TELEMETRY_SAMPLE_OFFSETS.road_mm + c] = w3 * 8;
        words[off + TELEMETRY_SAMPLE_OFFSETS.travel_mm + c] = 8 + w1 * 5 * side;
        words[off + TELEMETRY_SAMPLE_OFFSETS.rem_gap_mm + c] = Math.max(2, 24 - Math.abs(w1 * 12));
        words[off + TELEMETRY_SAMPLE_OFFSETS.spring_f + c] = fz * 0.78;
        words[off + TELEMETRY_SAMPLE_OFFSETS.damper_f + c] = w3 * 420;
        words[off + TELEMETRY_SAMPLE_OFFSETS.arb_f + c] = side * w1 * 360;
        words[off + TELEMETRY_SAMPLE_OFFSETS.bump_f + c] = 0;
        words[off + TELEMETRY_SAMPLE_OFFSETS.wheel_kph + c] = 200 + w2 * 45;
        words[off + TELEMETRY_SAMPLE_OFFSETS.tire_fx + c] = fx;
        words[off + TELEMETRY_SAMPLE_OFFSETS.tire_fy + c] = fy;
        words[off + TELEMETRY_SAMPLE_OFFSETS.tire_fmax + c] = fMax;
        words[off + TELEMETRY_SAMPLE_OFFSETS.tire_usage + c] = usage;
      }
      words[off + TELEMETRY_SAMPLE_OFFSETS.speed_kph] = 200 + w2 * 45;
      words[off + TELEMETRY_SAMPLE_OFFSETS.accel_long_g] = w2 * 1.8;
      words[off + TELEMETRY_SAMPLE_OFFSETS.accel_lat_g] = w1 * 2.4;
      words[off + TELEMETRY_SAMPLE_OFFSETS.yaw_rate_deg] = w1 * 18;
      words[off + TELEMETRY_SAMPLE_OFFSETS.understeer_deg] = w1 * 0.8;
      words[off + TELEMETRY_SAMPLE_OFFSETS.steer_deg] = w1 * 3.5;
      words[off + TELEMETRY_SAMPLE_OFFSETS.downforce_n] = 4800 + w2 * 1400;
      words[off + TELEMETRY_SAMPLE_OFFSETS.drag_n] = 1550 + w2 * 420;
    }

    liveSeries.loadSeries(words, n);
    if (pinBaseline) {
      // Shift baseline A slightly so A vs B delta is visibly distinct.
      const baseWords = new Float64Array(words);
      for (let i = 0; i < n; i += 1) {
        const off = i * OSCILLOSCOPE_SAMPLE_STRIDE;
        baseWords[off + TELEMETRY_SAMPLE_OFFSETS.rh_f_mm] = words[off + TELEMETRY_SAMPLE_OFFSETS.rh_f_mm]! + 1.5;
        for (let c = 0; c < 4; c += 1) {
          baseWords[off + TELEMETRY_SAMPLE_OFFSETS.loads + c] =
            words[off + TELEMETRY_SAMPLE_OFFSETS.loads + c]! * 0.96;
        }
      }
      const baseSeries = new OscilloscopeSeries(OSCILLOSCOPE_CAPACITY);
      baseSeries.loadSeries(baseWords, n);
      const baseSum = computeSeriesSummary(baseSeries);
      setBaselineA({
        label: 'Benchmark Baseline A',
        pinnedAtIso: new Date().toISOString(),
        sampleCount: baseSeries.count,
        durationSec: baseSeries.durationSec,
        series: baseSeries,
        summary: baseSum,
      });
      setCompareEnabledSignal(true);
    }
    setSourceMode('live');
    lastSummaryVersion = -1;
    syncSeriesStats();
    bindSeriesToWaveform();
    waveformRenderer?.resetView();
    syncFrictionFromSeriesIndex(n - 1, true);
    refreshCursorReadout(n - 1);
    recomputeSummary(true);
    renderFrame();
    return n;
  }

  function getPerfStats(): {
    waveform: OscilloscopePerfStats | null;
    friction: OscilloscopePerfStats | null;
  } {
    return {
      waveform: waveformRenderer?.getPerfStats() ?? null,
      friction: frictionRenderer?.getPerfStats() ?? null,
    };
  }

  function resetPerfStats(): void {
    waveformRenderer?.resetPerfStats();
    frictionRenderer?.resetPerfStats();
  }

  function dispose(): void {
    disposed = true;
    clearPendingOscLivePush();
    seekEpoch += 1;
    pendingSeekIndex = null;
    unmountWaveformCanvas();
    unmountFrictionCanvas();
  }

  return {
    // Reactive accessors
    channelGroup,
    sampleCount,
    durationSec,
    totalDropped,
    sourceMode,
    cursorIndex,
    cursorTimeSec,
    hoverIndex,
    cursorReadout,
    viewport,
    activeSummary,
    baselineA,
    compareEnabled,
    summaryDelta,
    frictionState,
    fileSeriesMeta,
    busyIo,
    // Series & renderer accessors
    getLiveSeries: () => liveSeries,
    getActiveSeries: activeSeries,
    getWaveformRenderer: () => waveformRenderer,
    getFrictionRenderer: () => frictionRenderer,
    // Actions
    drainFromBackend,
    renderFrame,
    mountWaveformCanvas,
    unmountWaveformCanvas,
    mountFrictionCanvas,
    unmountFrictionCanvas,
    setChannelGroup,
    syncUnits,
    zoomIn,
    zoomOut,
    resetView,
    scrubToIndex,
    clearCursor,
    syncCursorFromWorkbench,
    returnToLive,
    pinBaselineA,
    clearBaselineA,
    setCompareEnabled,
    exportReplayFile,
    importReplayFile,
    openReplayFromNativeDialog,
    syncDetachedWindowBinary,
    syncDetachedPlaybackState,
    loadSyntheticSeriesForBenchmark,
    getPerfStats,
    resetPerfStats,
    dispose,
  };
}

export type ReplayOscilloscopeController = ReturnType<typeof createReplayOscilloscopeController>;

/**
 * Adapts the main workbench `ReplayOscilloscopeController` into the unified read-only
 * `OscilloscopeViewModel` protocol consumed by `OscilloscopeView`, without altering any
 * of the 48 locked keys on `store.oscilloscope`.
 */
export function createDockOscilloscopeViewModel(
  osc: ReplayOscilloscopeController,
  accessors?: DockOscilloscopeViewModelAccessors,
): OscilloscopeViewModel {
  const readUnits = accessors?.units ?? (() => 'N' as LoadUnit);
  const readRunning = accessors?.running ?? (() => true);
  const readIsReplaySession = accessors?.isReplaySession ?? (() => false);

  return {
    channelGroup: osc.channelGroup,
    units: readUnits,
    sourceMode: osc.sourceMode,
    running: readRunning,
    isReplay: () => readIsReplaySession() || osc.sourceMode() === 'file',
    sampleCount: osc.sampleCount,
    durationSec: osc.durationSec,
    cursorIndex: osc.cursorIndex,
    hoverIndex: osc.hoverIndex,
    cursorReadout: osc.cursorReadout,
    viewport: osc.viewport,
    activeSummary: osc.activeSummary,
    summaryDelta: osc.summaryDelta,
    baseline: () => osc.baselineA(),
    compareEnabled: osc.compareEnabled,
    frictionState: osc.frictionState,
    busyIo: osc.busyIo,
    framesReceived: () => null,
    bridgeError: () => null,
    mountWaveformCanvas: osc.mountWaveformCanvas,
    mountFrictionCanvas: osc.mountFrictionCanvas,
    setChannelGroup: osc.setChannelGroup,
    zoomIn: osc.zoomIn,
    zoomOut: osc.zoomOut,
    resetView: osc.resetView,
    returnToLive: osc.returnToLive,
    pinBaselineA: () => {
      osc.pinBaselineA();
    },
    clearBaselineA: osc.clearBaselineA,
    setCompareEnabled: osc.setCompareEnabled,
  };
}
