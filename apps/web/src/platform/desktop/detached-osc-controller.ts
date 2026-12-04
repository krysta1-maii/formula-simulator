import { batch, createSignal } from 'solid-js';
import { TELEMETRY_SAMPLE_OFFSETS, type LoadUnit } from '@fs01/protocol';
import {
  FrictionCirclesRenderer,
  OSCILLOSCOPE_CAPACITY,
  OSCILLOSCOPE_SAMPLE_STRIDE,
  OscilloscopeSeries,
  WaveformRenderer,
  computeSeriesSummary,
  computeSummaryDelta,
  type ChannelCursorReadout,
  type CursorChangeSource,
  type FrictionCirclesStateSnapshot,
  type OscilloscopeChannelGroupId,
  type SeriesSummary,
  type SeriesSummaryDelta,
  type WaveformRendererOptions,
  type WaveformViewportSnapshot,
} from '@fs01/oscilloscope';
import {
  closeDetachedOscWindow,
  listenOscControl,
  sendOscControl,
  subscribeOscBinaryChannel,
  type DecodedOscBinaryFrame,
  type OscControlMessage,
} from './osc-bridge';

export interface DetachedOscBaselineInfo {
  readonly label: string;
  readonly sampleCount: number;
}

/**
 * Structurally compatible view-model contract exposed by the detached secondary
 * Tauri oscilloscope window without importing from `domain/`.
 */
export interface DetachedOscViewModel {
  readonly channelGroup: () => OscilloscopeChannelGroupId;
  readonly units: () => LoadUnit;
  readonly sourceMode: () => 'live' | 'file';
  readonly running: () => boolean;
  readonly isReplay: () => boolean;
  readonly sampleCount: () => number;
  readonly durationSec: () => number;
  readonly cursorIndex: () => number | null;
  readonly hoverIndex: () => number | null;
  readonly cursorReadout: () => ChannelCursorReadout | null;
  readonly viewport: () => WaveformViewportSnapshot | null;
  readonly activeSummary: () => SeriesSummary | null;
  readonly summaryDelta: () => SeriesSummaryDelta | null;
  readonly baseline: () => DetachedOscBaselineInfo | null;
  readonly compareEnabled: () => boolean;
  readonly frictionState: () => FrictionCirclesStateSnapshot | null;
  readonly busyIo: () => boolean;
  readonly framesReceived: () => number | null;
  readonly bridgeError: () => string | null;

  readonly mountWaveformCanvas: (canvas: HTMLCanvasElement) => () => void;
  readonly mountFrictionCanvas: (canvas: HTMLCanvasElement) => () => void;
  readonly setChannelGroup: (group: OscilloscopeChannelGroupId) => void;
  readonly zoomIn: () => void;
  readonly zoomOut: () => void;
  readonly resetView: () => void;
  readonly returnToLive: () => void | Promise<void>;
  readonly pinBaselineA: () => void;
  readonly clearBaselineA: () => void;
  readonly setCompareEnabled: (enabled: boolean) => void;
}

/** Matches `apps/web/src/domain/replay/controller.ts` live summary throttle interval (160 ms). */
export const DETACHED_SUMMARY_REFRESH_INTERVAL_MS = 160;
/** Matches `apps/web/src/domain/replay/controller.ts` live friction snapshot throttle interval (80 ms). */
export const DETACHED_FRICTION_SNAPSHOT_INTERVAL_MS = 80;
const DEFAULT_FRICTION_REF_PEAK_N = 4500;

export interface DetachedOscBridgeDeps {
  readonly subscribeBinary?: typeof subscribeOscBinaryChannel;
  readonly listenControl?: typeof listenOscControl;
  readonly sendControl?: typeof sendOscControl;
  readonly closeWindow?: typeof closeDetachedOscWindow;
}

export interface DetachedOscControllerOptions {
  readonly capacity?: number;
  readonly summaryRefreshIntervalMs?: number;
  readonly frictionSnapshotIntervalMs?: number;
  readonly nowMs?: () => number;
  readonly computeSummary?: typeof computeSeriesSummary;
  readonly bridge?: DetachedOscBridgeDeps;
  readonly createWaveformRenderer?: (
    canvas: HTMLCanvasElement,
    options: WaveformRendererOptions,
  ) => WaveformRenderer;
  readonly createFrictionRenderer?: (canvas: HTMLCanvasElement) => FrictionCirclesRenderer;
  readonly requestAnimationFrame?: (cb: FrameRequestCallback) => number;
  readonly cancelAnimationFrame?: (id: number) => void;
}

function defaultNowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/**
 * Headless controller for the independent secondary Tauri oscilloscope WebviewWindow
 * (Contract §8.6.3). Manages pure binary `ipc::Channel` frame ingestion, throttled
 * KPI summary calculation (matching `replay/controller.ts`), WebGL2 waveform + 2×2
 * breathing friction-circle renderer lifecycles, and scalar control back-channel sync.
 */
export function createDetachedOscilloscopeController(options: DetachedOscControllerOptions = {}) {
  const capacity = options.capacity ?? OSCILLOSCOPE_CAPACITY;
  const summaryRefreshIntervalMs =
    options.summaryRefreshIntervalMs ?? DETACHED_SUMMARY_REFRESH_INTERVAL_MS;
  const frictionSnapshotIntervalMs =
    options.frictionSnapshotIntervalMs ?? DETACHED_FRICTION_SNAPSHOT_INTERVAL_MS;
  const readNowMs = options.nowMs ?? defaultNowMs;
  const computeSummaryFn = options.computeSummary ?? computeSeriesSummary;
  const subscribeBinaryFn = options.bridge?.subscribeBinary ?? subscribeOscBinaryChannel;
  const listenControlFn = options.bridge?.listenControl ?? listenOscControl;
  const sendControlFn = options.bridge?.sendControl ?? sendOscControl;
  const closeWindowFn = options.bridge?.closeWindow ?? closeDetachedOscWindow;
  const createWaveformFn =
    options.createWaveformRenderer
    ?? ((canvas: HTMLCanvasElement, opts: WaveformRendererOptions) => new WaveformRenderer(canvas, opts));
  const createFrictionFn =
    options.createFrictionRenderer
    ?? ((canvas: HTMLCanvasElement) => new FrictionCirclesRenderer(canvas));
  const rafFn =
    options.requestAnimationFrame
    ?? (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null);
  const cafFn =
    options.cancelAnimationFrame
    ?? (typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : null);

  const series = new OscilloscopeSeries(capacity);
  let baselineSeries: OscilloscopeSeries | null = null;
  let baselineSummary: SeriesSummary | null = null;

  const [channelGroup, setChannelGroupSignal] = createSignal<OscilloscopeChannelGroupId>('loads');
  const [units, setUnitsSignal] = createSignal<LoadUnit>('N');
  const [sourceMode, setSourceModeSignal] = createSignal<'live' | 'file'>('live');
  const [sampleCount, setSampleCount] = createSignal(0);
  const [durationSec, setDurationSec] = createSignal(0);
  const [cursorIndex, setCursorIndex] = createSignal<number | null>(null);
  const [hoverIndex, setHoverIndex] = createSignal<number | null>(null);
  const [cursorReadout, setCursorReadout] = createSignal<ChannelCursorReadout | null>(null);
  const [viewport, setViewport] = createSignal<WaveformViewportSnapshot | null>(null);
  const [activeSummary, setActiveSummary] = createSignal<SeriesSummary | null>(null);
  const [summaryDelta, setSummaryDelta] = createSignal<SeriesSummaryDelta | null>(null);
  const [baseline, setBaseline] = createSignal<DetachedOscBaselineInfo | null>(null);
  const [compareEnabled, setCompareEnabledSignal] = createSignal(true);
  const [running, setRunning] = createSignal(true);
  const [isReplaySignal, setIsReplaySignal] = createSignal(false);
  const [frictionState, setFrictionState] = createSignal<FrictionCirclesStateSnapshot | null>(null);
  const [framesReceived, setFramesReceived] = createSignal(0);
  const [bridgeError, setBridgeError] = createSignal<string | null>(null);

  let waveformRenderer: WaveformRenderer | null = null;
  let frictionRenderer: FrictionCirclesRenderer | null = null;
  let waveformResizeObserver: ResizeObserver | null = null;
  let frictionResizeObserver: ResizeObserver | null = null;
  let adaptiveFrictionRefPeakN = DEFAULT_FRICTION_REF_PEAK_N;

  // Throttle heavy KPI summary & friction-state HUD snapshots while streaming live.
  let lastSummaryMs = Number.NEGATIVE_INFINITY;
  let lastSummaryVersion = -1;
  let lastFrictionSnapshotMs = Number.NEGATIVE_INFINITY;

  let unsubBinary: (() => Promise<void>) | null = null;
  let unsubControl: (() => Promise<void>) | null = null;
  let beforeUnloadHandler: (() => void) | null = null;
  let connectPromise: Promise<void> | null = null;
  let rafId = 0;
  let dirty = false;
  let disposed = false;

  const effectiveBaseline = (): OscilloscopeSeries | null =>
    compareEnabled() ? baselineSeries : null;

  const isReplay = (): boolean => isReplaySignal() || sourceMode() === 'file';

  function emitControl(msg: OscControlMessage): void {
    void sendControlFn(msg).catch(() => undefined);
  }

  function refreshReadout(idxOverride?: number | null): void {
    const idx = idxOverride !== undefined
      ? idxOverride
      : (hoverIndex() ?? cursorIndex() ?? (series.count > 0 ? series.count - 1 : null));
    if (idx === null || series.count === 0) {
      setCursorReadout(null);
      return;
    }
    const clamped = Math.max(0, Math.min(series.count - 1, idx));
    setCursorReadout(series.getChannelReadoutAt(channelGroup(), clamped, units(), effectiveBaseline()));
  }

  function recomputeSummary(force = false): void {
    const now = readNowMs();
    if (!force && series.version === lastSummaryVersion) return;
    if (!force && now - lastSummaryMs < summaryRefreshIntervalMs) return;
    lastSummaryMs = now;
    lastSummaryVersion = series.version;

    const sum = computeSummaryFn(series);
    const delta = baselineSummary && sum ? computeSummaryDelta(baselineSummary, sum) : null;
    batch(() => {
      setActiveSummary(sum);
      setSummaryDelta(delta);
    });
  }

  function updateAdaptiveFrictionRef(index: number, reset = false): void {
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

  function syncFriction(index: number, rebuildTrail: boolean): void {
    if (!frictionRenderer || series.count === 0) return;
    const clamped = Math.max(0, Math.min(series.count - 1, index));
    updateAdaptiveFrictionRef(clamped, false);
    frictionRenderer.updateFromSeriesIndex(series, clamped, {
      rebuildTrail,
      referencePeakN: adaptiveFrictionRefPeakN,
    });
    lastFrictionSnapshotMs = readNowMs();
    setFrictionState(frictionRenderer.getStateSnapshot());
  }

  function flushRender(): void {
    if (disposed || !dirty) return;
    dirty = false;
    waveformRenderer?.render();
    frictionRenderer?.render();
    if (waveformRenderer) {
      setViewport(waveformRenderer.getViewportSnapshot());
    }
  }

  function scheduleRender(): void {
    dirty = true;
    if (disposed) return;
    if (!rafFn) {
      flushRender();
      return;
    }
    if (rafId !== 0) return;
    rafId = rafFn(() => {
      rafId = 0;
      flushRender();
    });
  }

  function applyBinaryFrame(frame: DecodedOscBinaryFrame): void {
    if (disposed) return;
    setFramesReceived((n) => n + 1);

    if (frame.kind === 'live-batch') {
      series.appendBatch(frame.words, frame.sampleCount, frame.reset);
      batch(() => {
        setSourceModeSignal('live');
        setSampleCount(series.count);
        setDurationSec(series.durationSec);
        if (frame.reset) {
          setCursorIndex(null);
          setHoverIndex(null);
        }
      });
      if (frame.reset) {
        adaptiveFrictionRefPeakN = DEFAULT_FRICTION_REF_PEAK_N;
        frictionRenderer?.setReferencePeakN(adaptiveFrictionRefPeakN);
        frictionRenderer?.clearTrails();
        waveformRenderer?.setCursorIndex(null, false);
        waveformRenderer?.resetView();
      }
      if (frictionRenderer && series.count > 0 && cursorIndex() === null) {
        const startIdx = Math.max(0, series.count - Math.min(Math.max(1, frame.sampleCount), 60));
        for (let i = startIdx; i < series.count; i += 1) {
          updateAdaptiveFrictionRef(i, false);
          frictionRenderer.updateFromSeriesIndex(series, i, {
            rebuildTrail: false,
            referencePeakN: adaptiveFrictionRefPeakN,
          });
        }
        const now = readNowMs();
        if (frame.reset || now - lastFrictionSnapshotMs >= frictionSnapshotIntervalMs) {
          lastFrictionSnapshotMs = now;
          setFrictionState(frictionRenderer.getStateSnapshot());
        }
      }
      if (series.count > 0 && cursorIndex() === null && hoverIndex() === null) {
        refreshReadout(series.count - 1);
      } else if (series.count === 0) {
        setCursorReadout(null);
      }
      if (frame.reset) {
        lastSummaryVersion = -1;
      }
      recomputeSummary(frame.reset);
      scheduleRender();
      return;
    }

    if (frame.kind === 'full-snapshot') {
      series.loadSeries(frame.words, frame.sampleCount);
      batch(() => {
        setSourceModeSignal(frame.sourceMode);
        setSampleCount(series.count);
        setDurationSec(series.durationSec);
      });
      adaptiveFrictionRefPeakN = DEFAULT_FRICTION_REF_PEAK_N;
      frictionRenderer?.setReferencePeakN(adaptiveFrictionRefPeakN);
      waveformRenderer?.setSeries(series, effectiveBaseline());
      waveformRenderer?.resetView();
      if (series.count > 0) {
        const idx = cursorIndex() ?? (series.count - 1);
        syncFriction(idx, true);
        refreshReadout(idx);
      } else {
        frictionRenderer?.clearTrails();
        setCursorReadout(null);
      }
      lastSummaryVersion = -1;
      recomputeSummary(true);
      scheduleRender();
      return;
    }

    if (frame.kind === 'baseline-a') {
      if (frame.sampleCount === 0) {
        baselineSeries = null;
        baselineSummary = null;
        batch(() => {
          setBaseline(null);
          setSummaryDelta(null);
        });
      } else {
        const nextBase = new OscilloscopeSeries(capacity);
        nextBase.loadSeries(frame.words, frame.sampleCount);
        baselineSeries = nextBase;
        baselineSummary = computeSummaryFn(nextBase);
        batch(() => {
          setBaseline({
            label: frame.label || 'Baseline A',
            sampleCount: nextBase.count,
          });
        });
      }
      waveformRenderer?.setBaselineSeries(effectiveBaseline());
      recomputeSummary(true);
      refreshReadout();
      scheduleRender();
    }
  }

  function applyIncomingControl(msg: OscControlMessage): void {
    if (disposed || msg.sourceWindow === 'oscilloscope') return;
    batch(() => {
      if (msg.channelGroup) setChannelGroupSignal(msg.channelGroup);
      if (msg.units) setUnitsSignal(msg.units);
      if (typeof msg.compareEnabled === 'boolean') setCompareEnabledSignal(msg.compareEnabled);
      if (typeof msg.running === 'boolean') setRunning(msg.running);
      if (typeof msg.isReplay === 'boolean') setIsReplaySignal(msg.isReplay);
      if (msg.sourceMode) setSourceModeSignal(msg.sourceMode);
      if (msg.action === 'cursor' || msg.action === 'sync-state') {
        setCursorIndex(msg.cursorIndex ?? null);
      } else if (msg.action === 'clear-cursor') {
        setCursorIndex(null);
      }
    });
    if (msg.channelGroup) waveformRenderer?.setChannelGroup(msg.channelGroup);
    if (msg.units) waveformRenderer?.setUnits(msg.units);
    if (typeof msg.compareEnabled === 'boolean') {
      waveformRenderer?.setBaselineSeries(msg.compareEnabled ? baselineSeries : null);
    }
    if (msg.action === 'cursor' || msg.action === 'sync-state') {
      const idx = msg.cursorIndex ?? null;
      waveformRenderer?.setCursorIndex(idx, idx !== null);
      if (series.count > 0) {
        syncFriction(idx ?? (series.count - 1), true);
      }
    } else if (msg.action === 'clear-cursor') {
      waveformRenderer?.setCursorIndex(null, false);
      if (series.count > 0) {
        syncFriction(series.count - 1, true);
      }
    }
    refreshReadout();
    scheduleRender();
  }

  function setChannelGroup(group: OscilloscopeChannelGroupId): void {
    setChannelGroupSignal(group);
    if (waveformRenderer) {
      waveformRenderer.setChannelGroup(group);
      waveformRenderer.render();
      setViewport(waveformRenderer.getViewportSnapshot());
    }
    refreshReadout();
    scheduleRender();
    emitControl({
      sourceWindow: 'oscilloscope',
      action: 'channel-group',
      channelGroup: group,
    });
  }

  function zoomIn(): void {
    if (!waveformRenderer) return;
    waveformRenderer.zoomIn();
    waveformRenderer.render();
    setViewport(waveformRenderer.getViewportSnapshot());
  }

  function zoomOut(): void {
    if (!waveformRenderer) return;
    waveformRenderer.zoomOut();
    waveformRenderer.render();
    setViewport(waveformRenderer.getViewportSnapshot());
  }

  function resetView(): void {
    if (!waveformRenderer) return;
    waveformRenderer.resetView();
    waveformRenderer.render();
    setViewport(waveformRenderer.getViewportSnapshot());
  }

  function returnToLive(): void {
    batch(() => {
      setCursorIndex(null);
      setHoverIndex(null);
    });
    waveformRenderer?.setCursorIndex(null, false);
    waveformRenderer?.resetView();
    if (series.count > 0) {
      syncFriction(series.count - 1, true);
      refreshReadout(series.count - 1);
    } else {
      frictionRenderer?.clearTrails();
      setCursorReadout(null);
    }
    scheduleRender();
    emitControl({
      sourceWindow: 'oscilloscope',
      action: 'return-to-live',
    });
  }

  function pinBaselineA(): void {
    emitControl({
      sourceWindow: 'oscilloscope',
      action: 'pin-baseline-a',
    });
  }

  function clearBaselineA(): void {
    baselineSeries = null;
    baselineSummary = null;
    batch(() => {
      setBaseline(null);
      setSummaryDelta(null);
    });
    waveformRenderer?.setBaselineSeries(null);
    refreshReadout();
    scheduleRender();
    emitControl({
      sourceWindow: 'oscilloscope',
      action: 'clear-baseline-a',
    });
  }

  function setCompareEnabled(enabled: boolean): void {
    setCompareEnabledSignal(enabled);
    waveformRenderer?.setBaselineSeries(enabled ? baselineSeries : null);
    refreshReadout();
    scheduleRender();
    emitControl({
      sourceWindow: 'oscilloscope',
      action: 'compare-enabled',
      compareEnabled: enabled,
    });
  }

  function mountWaveformCanvas(canvas: HTMLCanvasElement): () => void {
    unmountWaveformCanvas();
    const wf = createWaveformFn(canvas, {
      capacity,
      channelGroup: channelGroup(),
      units: units(),
      onCursorChange: (idx: number | null, _t: number | null, source: CursorChangeSource) => {
        setCursorIndex(idx);
        if (idx === null) {
          if (series.count > 0) {
            const latestIdx = series.count - 1;
            syncFriction(latestIdx, true);
            refreshReadout(hoverIndex() ?? latestIdx);
          } else {
            frictionRenderer?.clearTrails();
            setCursorReadout(null);
          }
          scheduleRender();
          if (source === 'clear') {
            emitControl({ sourceWindow: 'oscilloscope', action: 'return-to-live' });
          } else {
            emitControl({ sourceWindow: 'oscilloscope', action: 'clear-cursor' });
          }
          return;
        }
        syncFriction(idx, true);
        refreshReadout(idx);
        scheduleRender();
        emitControl({
          sourceWindow: 'oscilloscope',
          action: 'cursor',
          cursorIndex: idx,
        });
      },
      onHoverChange: (idx: number | null) => {
        setHoverIndex(idx);
        refreshReadout(idx);
      },
      onViewportChange: (vp: WaveformViewportSnapshot) => {
        setViewport(vp);
      },
    });
    waveformRenderer = wf;
    const rect = canvas.getBoundingClientRect?.() ?? { width: 720, height: 220 };
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    wf.resize(
      Math.max(240, Math.round(rect.width || 720)),
      Math.max(120, Math.round(rect.height || 220)),
      dpr,
    );
    wf.setSeries(series, effectiveBaseline());
    wf.attachInteraction(canvas);
    const cur = cursorIndex();
    if (cur !== null) wf.setCursorIndex(cur, true);
    wf.render();
    setViewport(wf.getViewportSnapshot());

    if (typeof ResizeObserver !== 'undefined') {
      waveformResizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry || !waveformRenderer) return;
        const curDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        waveformRenderer.resize(
          Math.max(160, Math.round(entry.contentRect.width)),
          Math.max(100, Math.round(entry.contentRect.height)),
          curDpr,
        );
        scheduleRender();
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

  function mountFrictionCanvas(canvas: HTMLCanvasElement): () => void {
    unmountFrictionCanvas();
    const fr = createFrictionFn(canvas);
    frictionRenderer = fr;
    const rect = canvas.getBoundingClientRect?.() ?? { width: 220, height: 200 };
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    fr.resize(
      Math.max(140, Math.round(rect.width || 220)),
      Math.max(120, Math.round(rect.height || 200)),
      dpr,
    );
    fr.setReferencePeakN(adaptiveFrictionRefPeakN);
    if (series.count > 0) {
      const idx = cursorIndex() ?? (series.count - 1);
      updateAdaptiveFrictionRef(idx, false);
      fr.updateFromSeriesIndex(series, idx, {
        rebuildTrail: true,
        referencePeakN: adaptiveFrictionRefPeakN,
      });
    }
    fr.render();
    lastFrictionSnapshotMs = readNowMs();
    setFrictionState(fr.getStateSnapshot());

    if (typeof ResizeObserver !== 'undefined') {
      frictionResizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry || !frictionRenderer) return;
        const curDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        frictionRenderer.resize(
          Math.max(120, Math.round(entry.contentRect.width)),
          Math.max(100, Math.round(entry.contentRect.height)),
          curDpr,
        );
        scheduleRender();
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

  function cleanupSubscriptions(): void {
    const offBin = unsubBinary;
    const offCtrl = unsubControl;
    unsubBinary = null;
    unsubControl = null;
    void offBin?.().catch(() => undefined);
    void offCtrl?.().catch(() => undefined);
  }

  function connect(): Promise<void> {
    if (disposed) return Promise.resolve();
    if (connectPromise) return connectPromise;

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && !beforeUnloadHandler) {
      beforeUnloadHandler = () => {
        disposed = true;
        cleanupSubscriptions();
      };
      window.addEventListener('beforeunload', beforeUnloadHandler);
    }

    const task = (async () => {
      try {
        const offControl = await listenControlFn(applyIncomingControl);
        if (disposed) {
          await offControl().catch(() => undefined);
          return;
        }
        unsubControl = offControl;

        const sub = await subscribeBinaryFn(applyBinaryFrame);
        if (disposed) {
          await sub.unsubscribe().catch(() => undefined);
          const off = unsubControl;
          unsubControl = null;
          await off?.().catch(() => undefined);
          return;
        }
        unsubBinary = sub.unsubscribe;

        const st = sub.ack.controlState;
        batch(() => {
          if (st.channelGroup) setChannelGroupSignal(st.channelGroup);
          if (st.units) setUnitsSignal(st.units);
          setCompareEnabledSignal(st.compareEnabled);
          setRunning(st.running);
          setIsReplaySignal(st.isReplay);
          if (st.sourceMode) setSourceModeSignal(st.sourceMode);
          setCursorIndex(st.cursorIndex ?? null);
          setBridgeError(null);
        });
        waveformRenderer?.setChannelGroup(channelGroup());
        waveformRenderer?.setUnits(units());
        waveformRenderer?.setBaselineSeries(effectiveBaseline());
        if (st.cursorIndex !== null && st.cursorIndex !== undefined) {
          waveformRenderer?.setCursorIndex(st.cursorIndex, true);
        }
        refreshReadout();
        scheduleRender();
      } catch (err) {
        if (!disposed) {
          const msg = err instanceof Error ? err.message : String(err);
          setBridgeError(msg);
          console.error('[FS-01 detached oscilloscope] binary bridge init failed:', err);
        }
      }
    })();

    connectPromise = task;
    return task;
  }

  function redock(): Promise<boolean> {
    return closeWindowFn();
  }

  function dispose(): void {
    disposed = true;
    if (beforeUnloadHandler && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('beforeunload', beforeUnloadHandler);
      beforeUnloadHandler = null;
    }
    if (rafId !== 0 && cafFn) {
      cafFn(rafId);
      rafId = 0;
    }
    dirty = false;
    unmountWaveformCanvas();
    unmountFrictionCanvas();
    cleanupSubscriptions();
  }

  const viewModel: DetachedOscViewModel = {
    channelGroup,
    units,
    sourceMode: sourceMode,
    running,
    isReplay,
    sampleCount,
    durationSec,
    cursorIndex,
    hoverIndex,
    cursorReadout,
    viewport,
    activeSummary,
    summaryDelta,
    baseline,
    compareEnabled,
    frictionState,
    busyIo: () => false,
    framesReceived,
    bridgeError,
    mountWaveformCanvas,
    mountFrictionCanvas,
    setChannelGroup,
    zoomIn,
    zoomOut,
    resetView,
    returnToLive,
    pinBaselineA,
    clearBaselineA,
    setCompareEnabled,
  };

  return {
    viewModel,
    connect,
    dispose,
    redock,
    applyBinaryFrame,
    applyIncomingControl,
    getSeries: () => series,
    getBaselineSeries: () => baselineSeries,
    getWaveformRenderer: () => waveformRenderer,
    getFrictionRenderer: () => frictionRenderer,
  };
}

export type DetachedOscilloscopeController = ReturnType<typeof createDetachedOscilloscopeController>;
