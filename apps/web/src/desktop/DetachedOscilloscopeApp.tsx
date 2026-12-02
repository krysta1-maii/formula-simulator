import { For, Show, batch, createSignal, onCleanup, onMount } from 'solid-js';
import {
  FRICTION_CORNER_KEYS,
  FRICTION_STATE_LABELS,
  FrictionCirclesRenderer,
  GRAVITY_MPS2,
  OSCILLOSCOPE_CAPACITY,
  OSCILLOSCOPE_CHANNEL_GROUPS,
  OSCILLOSCOPE_CHANNEL_GROUP_IDS,
  OscilloscopeSeries,
  WaveformRenderer,
  computeSeriesSummary,
  computeSummaryDelta,
  getChannelGroupDef,
  isSummaryDeltaBetter,
  type ChannelCursorReadout,
  type CursorChangeSource,
  type FrictionCirclesStateSnapshot,
  type OscilloscopeChannelGroupId,
  type SeriesSummary,
  type SeriesSummaryDelta,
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

function fmtCompact(v: number, digits = 1): string {
  if (!Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  if (abs >= 1000) return String(Math.round(v));
  if (abs >= 100) return v.toFixed(0);
  return (abs < Math.pow(10, -digits) * 0.5 ? 0 : v).toFixed(digits);
}

function fmtSigned(v: number, digits = 1): string {
  if (!Number.isFinite(v)) return '—';
  const clean = Math.abs(v) < Math.pow(10, -digits) * 0.5 ? 0 : v;
  const sign = clean > 0 ? '+' : clean < 0 ? '−' : '';
  return `${sign}${fmtCompact(Math.abs(clean), digits)}`;
}

function deltaClass(metric: keyof SeriesSummaryDelta, deltaVal: number | undefined | null): string {
  if (deltaVal === undefined || deltaVal === null || !Number.isFinite(deltaVal)) return 'osc-kpi-delta';
  const better = isSummaryDeltaBetter(metric, deltaVal);
  if (better === true) return 'osc-kpi-delta is-better';
  if (better === false) return 'osc-kpi-delta is-worse';
  return 'osc-kpi-delta';
}

/**
 * Independent secondary Tauri WebviewWindow oscilloscope UI (Contract §8.6.3).
 * Receives 100 Hz incremental batches, 6,000-frame full snapshots, and Pin A baselines
 * strictly via binary `ipc::Channel` (`InvokeResponseBody::Raw`, zero JSON arrays).
 */
export function DetachedOscilloscopeApp() {
  const series = new OscilloscopeSeries(OSCILLOSCOPE_CAPACITY);
  let baselineSeries: OscilloscopeSeries | null = null;
  let baselineSummary: SeriesSummary | null = null;

  const [channelGroup, setChannelGroup] = createSignal<OscilloscopeChannelGroupId>('loads');
  const [units, setUnits] = createSignal<'N' | 'kg'>('N');
  const [sourceMode, setSourceMode] = createSignal<'live' | 'file'>('live');
  const [sampleCount, setSampleCount] = createSignal(0);
  const [durationSec, setDurationSec] = createSignal(0);
  const [cursorIndex, setCursorIndex] = createSignal<number | null>(null);
  const [hoverIndex, setHoverIndex] = createSignal<number | null>(null);
  const [cursorReadout, setCursorReadout] = createSignal<ChannelCursorReadout | null>(null);
  const [viewport, setViewport] = createSignal<WaveformViewportSnapshot | null>(null);
  const [activeSummary, setActiveSummary] = createSignal<SeriesSummary | null>(null);
  const [summaryDelta, setSummaryDelta] = createSignal<SeriesSummaryDelta | null>(null);
  const [baselineLabel, setBaselineLabel] = createSignal<string | null>(null);
  const [baselineCount, setBaselineCount] = createSignal(0);
  const [compareEnabled, setCompareEnabled] = createSignal(true);
  const [running, setRunning] = createSignal(true);
  const [isReplay, setIsReplay] = createSignal(false);
  const [frictionState, setFrictionState] = createSignal<FrictionCirclesStateSnapshot | null>(null);
  const [framesReceived, setFramesReceived] = createSignal(0);
  const [bridgeError, setBridgeError] = createSignal<string | null>(null);

  let waveformCanvasRef: HTMLCanvasElement | undefined;
  let frictionCanvasRef: HTMLCanvasElement | undefined;
  let waveformRenderer: WaveformRenderer | null = null;
  let frictionRenderer: FrictionCirclesRenderer | null = null;
  let waveformRo: ResizeObserver | null = null;
  let frictionRo: ResizeObserver | null = null;
  let rafId = 0;
  let dirty = false;
  let disposed = false;

  const effectiveBaseline = () => (compareEnabled() ? baselineSeries : null);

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

  function refreshSummary(): void {
    const sum = computeSeriesSummary(series);
    const delta = baselineSummary && sum ? computeSummaryDelta(baselineSummary, sum) : null;
    batch(() => {
      setActiveSummary(sum);
      setSummaryDelta(delta);
    });
  }

  function syncFriction(idx: number, rebuildTrail: boolean): void {
    if (!frictionRenderer || series.count === 0) return;
    const clamped = Math.max(0, Math.min(series.count - 1, idx));
    frictionRenderer.updateFromSeriesIndex(series, clamped, { rebuildTrail });
    setFrictionState(frictionRenderer.getStateSnapshot());
  }

  function scheduleRender(): void {
    dirty = true;
    if (rafId !== 0 || disposed) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      if (disposed || !dirty) return;
      dirty = false;
      waveformRenderer?.render();
      frictionRenderer?.render();
      if (waveformRenderer) {
        setViewport(waveformRenderer.getViewportSnapshot());
      }
    });
  }

  function applyBinaryFrame(frame: DecodedOscBinaryFrame): void {
    if (disposed) return;
    setFramesReceived((n) => n + 1);

    if (frame.kind === 'live-batch') {
      series.appendBatch(frame.words, frame.sampleCount, frame.reset);
      batch(() => {
        setSourceMode('live');
        setSampleCount(series.count);
        setDurationSec(series.durationSec);
        if (frame.reset) {
          setCursorIndex(null);
        }
      });
      if (frame.reset) {
        waveformRenderer?.setCursorIndex(null, false);
        waveformRenderer?.resetView();
        frictionRenderer?.clearTrails();
      }
      if (series.count > 0 && cursorIndex() === null) {
        syncFriction(series.count - 1, frame.reset);
        refreshReadout(series.count - 1);
      }
      refreshSummary();
      scheduleRender();
      return;
    }

    if (frame.kind === 'full-snapshot') {
      series.loadSeries(frame.words, frame.sampleCount);
      batch(() => {
        setSourceMode(frame.sourceMode);
        setSampleCount(series.count);
        setDurationSec(series.durationSec);
      });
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
      refreshSummary();
      scheduleRender();
      return;
    }

    if (frame.kind === 'baseline-a') {
      if (frame.sampleCount === 0) {
        baselineSeries = null;
        baselineSummary = null;
        batch(() => {
          setBaselineLabel(null);
          setBaselineCount(0);
          setSummaryDelta(null);
        });
      } else {
        const nextBase = new OscilloscopeSeries(OSCILLOSCOPE_CAPACITY);
        nextBase.loadSeries(frame.words, frame.sampleCount);
        baselineSeries = nextBase;
        baselineSummary = computeSeriesSummary(nextBase);
        batch(() => {
          setBaselineLabel(frame.label || 'Baseline A');
          setBaselineCount(nextBase.count);
        });
      }
      waveformRenderer?.setBaselineSeries(effectiveBaseline());
      refreshSummary();
      refreshReadout();
      scheduleRender();
    }
  }

  function applyIncomingControl(msg: OscControlMessage): void {
    if (disposed || msg.sourceWindow === 'oscilloscope') return;
    if (msg.channelGroup) {
      setChannelGroup(msg.channelGroup);
      waveformRenderer?.setChannelGroup(msg.channelGroup);
    }
    if (msg.units) {
      setUnits(msg.units);
      waveformRenderer?.setUnits(msg.units);
    }
    if (typeof msg.compareEnabled === 'boolean') {
      setCompareEnabled(msg.compareEnabled);
      waveformRenderer?.setBaselineSeries(msg.compareEnabled ? baselineSeries : null);
    }
    if (typeof msg.running === 'boolean') setRunning(msg.running);
    if (typeof msg.isReplay === 'boolean') setIsReplay(msg.isReplay);
    if (msg.sourceMode) setSourceMode(msg.sourceMode);
    if (msg.action === 'cursor' || msg.action === 'sync-state') {
      const idx = msg.cursorIndex ?? null;
      setCursorIndex(idx);
      waveformRenderer?.setCursorIndex(idx, idx !== null);
      if (series.count > 0) {
        syncFriction(idx ?? (series.count - 1), true);
      }
    } else if (msg.action === 'clear-cursor') {
      setCursorIndex(null);
      waveformRenderer?.setCursorIndex(null, false);
      if (series.count > 0) {
        syncFriction(series.count - 1, true);
      }
    }
    refreshReadout();
    scheduleRender();
  }

  const handleSelectChannel = (groupId: OscilloscopeChannelGroupId) => {
    setChannelGroup(groupId);
    waveformRenderer?.setChannelGroup(groupId);
    refreshReadout();
    scheduleRender();
    void sendOscControl({
      sourceWindow: 'oscilloscope',
      action: 'channel-group',
      channelGroup: groupId,
    }).catch(() => undefined);
  };

  onMount(() => {
    let unsubBinary: (() => Promise<void>) | null = null;
    let unsubControl: (() => Promise<void>) | null = null;

    if (waveformCanvasRef) {
      const wf = new WaveformRenderer(waveformCanvasRef, {
        capacity: OSCILLOSCOPE_CAPACITY,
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
              void sendOscControl({ sourceWindow: 'oscilloscope', action: 'return-to-live' }).catch(() => undefined);
            } else {
              void sendOscControl({ sourceWindow: 'oscilloscope', action: 'clear-cursor' }).catch(() => undefined);
            }
            return;
          }
          syncFriction(idx, true);
          refreshReadout(idx);
          scheduleRender();
          void sendOscControl({
            sourceWindow: 'oscilloscope',
            action: 'cursor',
            cursorIndex: idx,
          }).catch(() => undefined);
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
      const rect = waveformCanvasRef.getBoundingClientRect();
      wf.resize(Math.max(240, Math.round(rect.width || 720)), Math.max(120, Math.round(rect.height || 220)), window.devicePixelRatio || 1);
      wf.setSeries(series, effectiveBaseline());
      wf.attachInteraction(waveformCanvasRef);
      wf.render();
      setViewport(wf.getViewportSnapshot());

      if (typeof ResizeObserver !== 'undefined') {
        waveformRo = new ResizeObserver((entries) => {
          const e = entries[0];
          if (!e || !waveformRenderer) return;
          waveformRenderer.resize(Math.max(160, Math.round(e.contentRect.width)), Math.max(100, Math.round(e.contentRect.height)), window.devicePixelRatio || 1);
          scheduleRender();
        });
        waveformRo.observe(waveformCanvasRef);
      }
    }

    if (frictionCanvasRef) {
      const fr = new FrictionCirclesRenderer(frictionCanvasRef);
      frictionRenderer = fr;
      const rect = frictionCanvasRef.getBoundingClientRect();
      fr.resize(Math.max(140, Math.round(rect.width || 220)), Math.max(120, Math.round(rect.height || 200)), window.devicePixelRatio || 1);
      fr.render();
      if (typeof ResizeObserver !== 'undefined') {
        frictionRo = new ResizeObserver((entries) => {
          const e = entries[0];
          if (!e || !frictionRenderer) return;
          frictionRenderer.resize(Math.max(120, Math.round(e.contentRect.width)), Math.max(100, Math.round(e.contentRect.height)), window.devicePixelRatio || 1);
          scheduleRender();
        });
        frictionRo.observe(frictionCanvasRef);
      }
    }

    void (async () => {
      try {
        const offControl = await listenOscControl(applyIncomingControl);
        if (disposed) {
          await offControl().catch(() => undefined);
          return;
        }
        unsubControl = offControl;

        const sub = await subscribeOscBinaryChannel(applyBinaryFrame);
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
          if (st.channelGroup) setChannelGroup(st.channelGroup);
          if (st.units) setUnits(st.units);
          setCompareEnabled(st.compareEnabled);
          setRunning(st.running);
          setIsReplay(st.isReplay);
          if (st.sourceMode) setSourceMode(st.sourceMode);
          setCursorIndex(st.cursorIndex ?? null);
        });
        waveformRenderer?.setChannelGroup(channelGroup());
        waveformRenderer?.setUnits(units());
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

    const cleanupSubscriptions = () => {
      const offBin = unsubBinary;
      const offCtrl = unsubControl;
      unsubBinary = null;
      unsubControl = null;
      void offBin?.().catch(() => undefined);
      void offCtrl?.().catch(() => undefined);
    };

    const onBeforeUnload = () => {
      disposed = true;
      cleanupSubscriptions();
    };
    window.addEventListener('beforeunload', onBeforeUnload);

    onCleanup(() => {
      disposed = true;
      window.removeEventListener('beforeunload', onBeforeUnload);
      if (rafId !== 0) cancelAnimationFrame(rafId);
      waveformRo?.disconnect();
      frictionRo?.disconnect();
      waveformRenderer?.detachInteraction();
      waveformRenderer?.dispose();
      frictionRenderer?.dispose();
      waveformRenderer = null;
      frictionRenderer = null;
      cleanupSubscriptions();
    });
  });

  const activeGroupDef = () => getChannelGroupDef(channelGroup());
  const forceScale = () => (units() === 'kg' ? 1 / GRAVITY_MPS2 : 1);
  const forceUnitLabel = () => (units() === 'kg' ? 'kg' : 'N');
  const summary = () => activeSummary();
  const delta = () => (compareEnabled() ? summaryDelta() : null);

  return (
    <main
      id="detachedOscRoot"
      class="osc-dock is-detached-window"
      style={{
        position: 'fixed',
        inset: '0',
        height: '100vh',
        display: 'flex',
        'flex-direction': 'column',
      }}
      aria-label="FS-01 独立副屏示波坞"
    >
      <div class="osc-dock-bar">
        <div class="osc-tabs" role="tablist" aria-label="示波器通道组">
          <For each={OSCILLOSCOPE_CHANNEL_GROUP_IDS}>
            {(groupId) => {
              const def = OSCILLOSCOPE_CHANNEL_GROUPS[groupId];
              const active = () => channelGroup() === groupId;
              return (
                <button
                  type="button"
                  role="tab"
                  class={active() ? 'osc-tab is-active' : 'osc-tab'}
                  aria-selected={active()}
                  onClick={() => handleSelectChannel(groupId)}
                >
                  {def.label}
                </button>
              );
            }}
          </For>
        </div>

        <span class={isReplay() || sourceMode() === 'file' ? 'osc-mode-badge is-replay' : running() ? 'osc-mode-badge is-live' : 'osc-mode-badge is-paused'}>
          {sourceMode() === 'file' ? 'FILE REPLAY' : isReplay() ? 'REPLAY' : running() ? 'LIVE · BINARY' : 'PAUSED'}
        </span>

        <span class="osc-window-badge" id="detachedOscStats">
          {sampleCount()} 帧 · {durationSec().toFixed(1)}s · rx {framesReceived()}
        </span>

        <span class="osc-bar-spacer" />

        <Show when={baselineLabel()}>
          <button
            type="button"
            class={compareEnabled() ? 'osc-baseline-pill is-active' : 'osc-baseline-pill'}
            onClick={() => {
              const next = !compareEnabled();
              setCompareEnabled(next);
              waveformRenderer?.setBaselineSeries(next ? baselineSeries : null);
              refreshReadout();
              scheduleRender();
              void sendOscControl({
                sourceWindow: 'oscilloscope',
                action: 'compare-enabled',
                compareEnabled: next,
              }).catch(() => undefined);
            }}
          >
            A: {baselineLabel()} ({baselineCount()})
          </button>
        </Show>

        <button
          type="button"
          class="osc-btn"
          onClick={() => {
            void sendOscControl({ sourceWindow: 'oscilloscope', action: 'pin-baseline-a' }).catch(() => undefined);
          }}
        >
          Pin A
        </button>

        <button
          type="button"
          id="btnDetachedRedock"
          class="osc-btn is-accent"
          onClick={() => void closeDetachedOscWindow()}
        >
          回归主窗
        </button>
      </div>

      <div class="osc-dock-main" style={{ flex: '1', 'min-height': '0' }}>
        <div class="osc-waveform-col">
          <div class="osc-waveform-wrap">
            <canvas ref={waveformCanvasRef} id="detachedOscWaveform" class="osc-waveform-canvas" />
            <Show when={viewport()}>
              {(vp) => (
                <div class="osc-axis-overlay" aria-hidden="true">
                  <For each={vp().yTicks}>
                    {(tick) => (
                      <span
                        class="osc-y-tick"
                        style={{
                          top: `${vp().plotRect.y + (1 - tick.normPos) * vp().plotRect.height}px`,
                          width: `${Math.max(24, vp().plotRect.x - 5)}px`,
                        }}
                      >
                        {fmtCompact(tick.value, 1)}
                      </span>
                    )}
                  </For>
                  <For each={vp().xTicks}>
                    {(tick) => (
                      <span
                        class="osc-x-tick"
                        style={{
                          left: `${vp().plotRect.x + tick.normPos * vp().plotRect.width}px`,
                          top: `${vp().plotRect.y + vp().plotRect.height + 3}px`,
                        }}
                      >
                        {tick.value.toFixed(1)}s
                      </span>
                    )}
                  </For>
                </div>
              )}
            </Show>
          </div>
          <div class="osc-cursor-readout">
            <Show
              when={cursorReadout()}
              fallback={
                <span class="osc-cursor-hint">
                  {bridgeError()
                    ? `示波桥连接异常：${bridgeError()}`
                    : `独立副屏二进制示波桥已连接 · ${activeGroupDef().label}`}
                </span>
              }
            >
              {(ro) => (
                <>
                  <span class="osc-cursor-time">t={ro().t.toFixed(3)}s · step {ro().stepCount}</span>
                  <For each={ro().traces}>
                    {(tr) => (
                      <span class="osc-cursor-val">
                        <i style={{ background: tr.color }} aria-hidden="true" />
                        {tr.label} <b>{fmtCompact(tr.valueB, 1)}</b>{tr.unit}
                      </span>
                    )}
                  </For>
                </>
              )}
            </Show>
          </div>
        </div>

        <div class="osc-friction-col">
          <div class="osc-friction-head">
            <span>2×2 呼吸摩擦圆</span>
            <small>{sampleCount() > 0 ? `${durationSec().toFixed(2)}s` : '等待采样'}</small>
          </div>
          <div class="osc-friction-wrap">
            <canvas ref={frictionCanvasRef} id="detachedOscFriction" class="osc-friction-canvas" />
          </div>
          <div class="osc-friction-tags">
            <For each={FRICTION_CORNER_KEYS}>
              {(cornerKey, i) => {
                const c = () => frictionState()?.corners[i()];
                return (
                  <span class="osc-fc-tag">
                    <b>{cornerKey}</b>
                    <em>{c() ? FRICTION_STATE_LABELS[c()!.state] : '—'}</em>
                  </span>
                );
              }}
            </For>
          </div>
        </div>
      </div>

      <div class="osc-kpi-strip">
        <div class="osc-kpi-cell">
          <span>CPLV 载荷波动</span>
          <b>{summary() ? `${fmtCompact(summary()!.cplvN * forceScale(), units() === 'kg' ? 1 : 0)} ${forceUnitLabel()}` : '—'}</b>
          <Show when={delta()}>
            {(d) => <small class={deltaClass('cplvN', d().cplvN)}>Δ {fmtSigned(d().cplvN * forceScale(), units() === 'kg' ? 1 : 0)}</small>}
          </Show>
        </div>
        <div class="osc-kpi-cell">
          <span>最小车高 F / R</span>
          <b>{summary() ? `${summary()!.minRhFrontMm.toFixed(1)} / ${summary()!.minRhRearMm.toFixed(1)} mm` : '—'}</b>
        </div>
        <div class="osc-kpi-cell">
          <span>峰值轮载</span>
          <b>{summary() ? `${fmtCompact(summary()!.peakLoadN * forceScale(), units() === 'kg' ? 1 : 0)} ${forceUnitLabel()}` : '—'}</b>
        </div>
      </div>
    </main>
  );
}
