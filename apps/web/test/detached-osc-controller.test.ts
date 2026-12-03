import { describe, expect, it, vi } from 'vitest';
import {
  TELEMETRY_SAMPLE_OFFSETS,
  type ReplaySessionInfo,
} from '@fs01/protocol';
import {
  FRICTION_CORNER_KEYS,
  OSCILLOSCOPE_SAMPLE_STRIDE,
  computeSeriesSummary,
  type FrictionCirclesRenderer,
  type FrictionCirclesStateSnapshot,
  type WaveformRenderer,
  type WaveformRendererOptions,
  type WaveformViewportSnapshot,
} from '@fs01/oscilloscope';
import {
  DETACHED_FRICTION_SNAPSHOT_INTERVAL_MS,
  DETACHED_SUMMARY_REFRESH_INTERVAL_MS,
  createDetachedOscilloscopeController,
  type DecodedOscBinaryFrame,
  type OscControlMessage,
  type OscSubscribeAck,
} from '../src/platform/desktop';
import {
  createDockOscilloscopeViewModel,
  createReplayOscilloscopeController,
  type ReplayControllerHost,
} from '../src/domain/replay/controller';

function makeSampleWords(
  count: number,
  options: { startT?: number; loadScale?: number; tireFmax?: number; flags?: number } = {},
): Float64Array {
  const startT = options.startT ?? 0;
  const loadScale = options.loadScale ?? 1;
  const tireFmax = options.tireFmax ?? 3200;
  const flags = options.flags ?? 0;
  const words = new Float64Array(count * OSCILLOSCOPE_SAMPLE_STRIDE);

  for (let i = 0; i < count; i += 1) {
    const off = i * OSCILLOSCOPE_SAMPLE_STRIDE;
    const t = startT + i * 0.01;
    words[off + TELEMETRY_SAMPLE_OFFSETS.sample_seq] = i + 1;
    words[off + TELEMETRY_SAMPLE_OFFSETS.t] = t;
    words[off + TELEMETRY_SAMPLE_OFFSETS.step_count] = Math.round(t * 500);
    words[off + TELEMETRY_SAMPLE_OFFSETS.segment] = 0;
    words[off + TELEMETRY_SAMPLE_OFFSETS.flags] = flags;
    words[off + TELEMETRY_SAMPLE_OFFSETS.heave_mm] = -3.0 + Math.sin(t * 3.0);
    words[off + TELEMETRY_SAMPLE_OFFSETS.pitch_deg] = -0.25 + Math.cos(t * 2.0) * 0.4;
    words[off + TELEMETRY_SAMPLE_OFFSETS.roll_deg] = Math.sin(t * 2.5) * 1.1;
    words[off + TELEMETRY_SAMPLE_OFFSETS.rh_f_mm] = 28.0 + Math.cos(t * 2.0) * 2.0;
    words[off + TELEMETRY_SAMPLE_OFFSETS.rh_r_mm] = 43.0 - Math.cos(t * 2.0) * 2.0;
    words[off + TELEMETRY_SAMPLE_OFFSETS.speed_kph] = 195 + Math.sin(t) * 15;
    words[off + TELEMETRY_SAMPLE_OFFSETS.accel_long_g] = 0.6;
    words[off + TELEMETRY_SAMPLE_OFFSETS.accel_lat_g] = 1.4;
    words[off + TELEMETRY_SAMPLE_OFFSETS.downforce_n] = 4200;
    words[off + TELEMETRY_SAMPLE_OFFSETS.drag_n] = 1350;
    for (let c = 0; c < 4; c += 1) {
      const fz = (2100 + c * 85 + Math.sin(t * 4 + c) * 240) * loadScale;
      words[off + TELEMETRY_SAMPLE_OFFSETS.loads + c] = fz;
      words[off + TELEMETRY_SAMPLE_OFFSETS.tire_fx + c] = 400;
      words[off + TELEMETRY_SAMPLE_OFFSETS.tire_fy + c] = 900;
      words[off + TELEMETRY_SAMPLE_OFFSETS.tire_fmax + c] = tireFmax;
      words[off + TELEMETRY_SAMPLE_OFFSETS.tire_usage + c] = Math.min(1, Math.hypot(400, 900) / tireFmax);
      words[off + TELEMETRY_SAMPLE_OFFSETS.wheel_kph + c] = 195;
    }
  }
  return words;
}

function makeFakeCanvas(width = 720, height = 220): HTMLCanvasElement {
  return {
    getBoundingClientRect: () => ({
      width,
      height,
      top: 0,
      left: 0,
      right: width,
      bottom: height,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
  } as unknown as HTMLCanvasElement;
}

function makeFakeViewport(viewWindowSec = 60): WaveformViewportSnapshot {
  return {
    viewStartSec: 0,
    viewWindowSec,
    viewEndSec: viewWindowSec,
    totalDurationSec: 10,
    autoFollow: true,
    yMin: 0,
    yMax: 4000,
    cssWidth: 720,
    cssHeight: 220,
    dpr: 1,
    plotRect: { x: 44, y: 10, width: 666, height: 188 },
    xTicks: [{ value: 0, normPos: 0 }, { value: viewWindowSec, normPos: 1 }],
    yTicks: [{ value: 0, normPos: 0 }, { value: 4000, normPos: 1 }],
  };
}

function makeFakeFrictionSnapshot(fRefN = 4500): FrictionCirclesStateSnapshot {
  return {
    corners: FRICTION_CORNER_KEYS.map((key) => ({
      key,
      fx: 400,
      fy: 900,
      fMax: 3200,
      usage: 0.31,
      state: 'NORMAL' as const,
      color: '#45d9c8',
      label: 'GRIP',
      wheelSpeedKph: 195,
    })) as unknown as FrictionCirclesStateSnapshot['corners'],
    fRefN,
    simTime: 0.5,
    trailCounts: [10, 10, 10, 10],
  };
}

function createFakeWaveformRenderer(opts: WaveformRendererOptions) {
  let windowSec = 60;
  const renderer = {
    options: opts,
    resize: vi.fn(),
    setSeries: vi.fn(),
    setBaselineSeries: vi.fn(),
    setChannelGroup: vi.fn(),
    setUnits: vi.fn(),
    setCursorIndex: vi.fn(),
    attachInteraction: vi.fn(),
    detachInteraction: vi.fn(),
    render: vi.fn(),
    dispose: vi.fn(),
    zoomIn: vi.fn(() => {
      windowSec = Math.max(0.5, windowSec * 0.5);
    }),
    zoomOut: vi.fn(() => {
      windowSec = Math.min(60, windowSec * 2);
    }),
    resetView: vi.fn(() => {
      windowSec = 60;
    }),
    getViewportSnapshot: vi.fn(() => makeFakeViewport(windowSec)),
  };
  return renderer;
}

function createFakeFrictionRenderer() {
  let refPeak = 4500;
  const renderer = {
    resize: vi.fn(),
    setReferencePeakN: vi.fn((n: number) => {
      refPeak = n;
    }),
    updateFromSeriesIndex: vi.fn(),
    clearTrails: vi.fn(),
    render: vi.fn(),
    dispose: vi.fn(),
    getStateSnapshot: vi.fn(() => makeFakeFrictionSnapshot(refPeak)),
  };
  return renderer;
}

function createStubReplayHost(): ReplayControllerHost {
  let replaySession: ReplaySessionInfo | null = null;
  let running = true;
  return {
    getClient: () => null,
    getUnits: () => 'N',
    getSetupLabel: () => '2026 Default',
    getReplaySession: () => replaySession,
    setReplaySession: (info) => {
      replaySession = info;
    },
    getRunning: () => running,
    setRunning: (next) => {
      running = next;
    },
    pullLatestFrame: () => false,
    showToast: () => undefined,
    isOscDetached: () => false,
  };
}

describe('W1-3 Detached Oscilloscope Controller & OscilloscopeViewModel', () => {
  it('throttles computeSeriesSummary across rapid live-batch frames and forces recompute on reset, snapshot, and baseline-a', () => {
    let clockMs = 0;
    const summarySpy = vi.fn(computeSeriesSummary);
    const controller = createDetachedOscilloscopeController({
      nowMs: () => clockMs,
      computeSummary: summarySpy,
      bridge: {
        sendControl: vi.fn().mockResolvedValue(undefined),
      },
    });
    const vm = controller.viewModel;

    // 1. First live-batch computes initial summary immediately.
    controller.applyBinaryFrame({
      kind: 'live-batch',
      reset: false,
      sampleCount: 10,
      droppedCount: 0,
      words: makeSampleWords(10, { startT: 0 }),
    });
    expect(vm.sampleCount()).toBe(10);
    expect(vm.framesReceived()).toBe(1);
    expect(vm.activeSummary()).not.toBeNull();
    expect(summarySpy).toHaveBeenCalledTimes(1);

    // 2. Rapid subsequent live-batches within 160 ms MUST be throttled.
    clockMs = 10;
    controller.applyBinaryFrame({
      kind: 'live-batch',
      reset: false,
      sampleCount: 10,
      droppedCount: 0,
      words: makeSampleWords(10, { startT: 0.1 }),
    });
    clockMs = 80;
    controller.applyBinaryFrame({
      kind: 'live-batch',
      reset: false,
      sampleCount: 10,
      droppedCount: 0,
      words: makeSampleWords(10, { startT: 0.2 }),
    });
    clockMs = DETACHED_SUMMARY_REFRESH_INTERVAL_MS - 1;
    controller.applyBinaryFrame({
      kind: 'live-batch',
      reset: false,
      sampleCount: 10,
      droppedCount: 0,
      words: makeSampleWords(10, { startT: 0.3 }),
    });
    expect(vm.sampleCount()).toBe(40);
    expect(vm.framesReceived()).toBe(4);
    expect(summarySpy).toHaveBeenCalledTimes(1);

    // 3. Once throttle window (>= 160 ms) elapses, live-batch recomputes summary.
    clockMs = DETACHED_SUMMARY_REFRESH_INTERVAL_MS;
    controller.applyBinaryFrame({
      kind: 'live-batch',
      reset: false,
      sampleCount: 10,
      droppedCount: 0,
      words: makeSampleWords(10, { startT: 0.4 }),
    });
    expect(vm.sampleCount()).toBe(50);
    expect(summarySpy).toHaveBeenCalledTimes(2);

    // 4. `reset: true` bypasses throttle immediately even 10 ms later.
    clockMs += 10;
    controller.applyBinaryFrame({
      kind: 'live-batch',
      reset: true,
      sampleCount: 5,
      droppedCount: 0,
      words: makeSampleWords(5, { startT: 0 }),
    });
    expect(vm.sampleCount()).toBe(5);
    expect(summarySpy).toHaveBeenCalledTimes(3);

    // 5. `full-snapshot` bypasses throttle and updates sourceMode/isReplay.
    clockMs += 10;
    controller.applyBinaryFrame({
      kind: 'full-snapshot',
      sourceMode: 'file',
      sampleCount: 25,
      droppedTotal: 0,
      words: makeSampleWords(25, { startT: 0, loadScale: 1.08 }),
    });
    expect(vm.sampleCount()).toBe(25);
    expect(vm.sourceMode()).toBe('file');
    expect(vm.isReplay()).toBe(true);
    expect(summarySpy).toHaveBeenCalledTimes(4);

    // 6. `baseline-a` computes baseline summary + active delta immediately.
    clockMs += 10;
    controller.applyBinaryFrame({
      kind: 'baseline-a',
      label: 'Soft Springs A',
      sampleCount: 25,
      words: makeSampleWords(25, { startT: 0, loadScale: 0.92 }),
    });
    expect(vm.baseline()).toEqual({ label: 'Soft Springs A', sampleCount: 25 });
    expect(vm.summaryDelta()).not.toBeNull();
    // 1 call for baseline series + 1 forced recompute for active series
    expect(summarySpy).toHaveBeenCalledTimes(6);

    // 7. Empty `baseline-a` clears baseline & delta cleanly.
    clockMs += 10;
    controller.applyBinaryFrame({
      kind: 'baseline-a',
      label: '',
      sampleCount: 0,
      words: new Float64Array(0),
    });
    expect(vm.baseline()).toBeNull();
    expect(vm.summaryDelta()).toBeNull();

    controller.dispose();
  });

  it('throttles friction HUD snapshots during live streaming and scales adaptive F_ref peak', () => {
    let clockMs = 0;
    const fakeFriction = createFakeFrictionRenderer();
    const controller = createDetachedOscilloscopeController({
      nowMs: () => clockMs,
      createFrictionRenderer: () => fakeFriction as unknown as FrictionCirclesRenderer,
      bridge: { sendControl: vi.fn().mockResolvedValue(undefined) },
    });

    const unmount = controller.viewModel.mountFrictionCanvas(makeFakeCanvas(220, 200));
    expect(fakeFriction.getStateSnapshot).toHaveBeenCalledTimes(1);

    // First live-batch inside 80 ms window pushes trail points & updates adaptive ref peak,
    // without triggering an extra getStateSnapshot() HUD read.
    clockMs = 20;
    controller.applyBinaryFrame({
      kind: 'live-batch',
      reset: false,
      sampleCount: 4,
      droppedCount: 0,
      words: makeSampleWords(4, { tireFmax: 5200 }),
    });
    expect(fakeFriction.updateFromSeriesIndex).toHaveBeenCalledTimes(4);
    expect(fakeFriction.setReferencePeakN).toHaveBeenCalledWith(6000);
    expect(fakeFriction.getStateSnapshot).toHaveBeenCalledTimes(1);

    // Once >= 80 ms elapses, friction state snapshot updates.
    clockMs = DETACHED_FRICTION_SNAPSHOT_INTERVAL_MS;
    controller.applyBinaryFrame({
      kind: 'live-batch',
      reset: false,
      sampleCount: 2,
      droppedCount: 0,
      words: makeSampleWords(2, { startT: 0.04, tireFmax: 5200 }),
    });
    expect(fakeFriction.getStateSnapshot).toHaveBeenCalledTimes(2);
    expect(controller.viewModel.frictionState()?.fRefN).toBe(6000);

    unmount();
    expect(fakeFriction.dispose).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it('hydrates bridge connect state, syncs incoming control, and dispatches back-channel control messages', async () => {
    let onBinaryFrame: ((frame: DecodedOscBinaryFrame) => void) | null = null;
    let onControlMsg: ((msg: OscControlMessage) => void) | null = null;
    const unsubBinary = vi.fn().mockResolvedValue(undefined);
    const unsubControl = vi.fn().mockResolvedValue(undefined);
    const sendControl = vi.fn().mockResolvedValue(undefined);
    const closeWindow = vi.fn().mockResolvedValue(true);

    let fakeWaveform: ReturnType<typeof createFakeWaveformRenderer> | null = null;
    const fakeFriction = createFakeFrictionRenderer();

    const ack: OscSubscribeAck = {
      subscriberId: 7,
      ringCount: 20,
      baselineCount: 0,
      controlState: {
        channelGroup: 'ride',
        units: 'kg',
        cursorIndex: 5,
        compareEnabled: false,
        running: false,
        isReplay: true,
        sourceMode: 'live',
      },
    };

    const controller = createDetachedOscilloscopeController({
      bridge: {
        listenControl: async (handler) => {
          onControlMsg = handler;
          return unsubControl;
        },
        subscribeBinary: async (handler) => {
          onBinaryFrame = handler;
          return { ack, unsubscribe: unsubBinary };
        },
        sendControl,
        closeWindow,
      },
      createWaveformRenderer: (_canvas, opts) => {
        fakeWaveform = createFakeWaveformRenderer(opts);
        return fakeWaveform as unknown as WaveformRenderer;
      },
      createFrictionRenderer: () => fakeFriction as unknown as FrictionCirclesRenderer,
    });
    const vm = controller.viewModel;

    const unmountWf = vm.mountWaveformCanvas(makeFakeCanvas(720, 220));
    const unmountFr = vm.mountFrictionCanvas(makeFakeCanvas(220, 200));

    await controller.connect();
    expect(vm.channelGroup()).toBe('ride');
    expect(vm.units()).toBe('kg');
    expect(vm.compareEnabled()).toBe(false);
    expect(vm.running()).toBe(false);
    expect(vm.isReplay()).toBe(true);
    expect(vm.cursorIndex()).toBe(5);
    expect(vm.bridgeError()).toBeNull();

    // Feed a binary snapshot through the subscribed binary handler.
    onBinaryFrame!({
      kind: 'full-snapshot',
      sourceMode: 'live',
      sampleCount: 20,
      droppedTotal: 0,
      words: makeSampleWords(20, { flags: 1 }),
    });
    expect(vm.sampleCount()).toBe(20);
    expect(vm.cursorReadout()?.bottomed).toBe(true);

    // Incoming control from main window updates local mirror; self-echoes are ignored.
    onControlMsg!({
      sourceWindow: 'oscilloscope',
      action: 'channel-group',
      channelGroup: 'aero',
    });
    expect(vm.channelGroup()).toBe('ride');

    onControlMsg!({
      sourceWindow: 'main',
      action: 'sync-state',
      channelGroup: 'tires',
      units: 'N',
      compareEnabled: true,
      running: true,
      isReplay: false,
      sourceMode: 'live',
      cursorIndex: null,
    });
    expect(vm.channelGroup()).toBe('tires');
    expect(vm.units()).toBe('N');
    expect(vm.compareEnabled()).toBe(true);
    expect(vm.running()).toBe(true);
    expect(vm.isReplay()).toBe(false);
    expect(vm.cursorIndex()).toBeNull();

    // User actions dispatch back-channel control messages and update local view state.
    vm.setChannelGroup('forces');
    expect(vm.channelGroup()).toBe('forces');
    expect(sendControl).toHaveBeenLastCalledWith({
      sourceWindow: 'oscilloscope',
      action: 'channel-group',
      channelGroup: 'forces',
    });

    vm.zoomIn();
    expect(fakeWaveform!.zoomIn).toHaveBeenCalledTimes(1);
    expect(vm.viewport()?.viewWindowSec).toBe(30);

    vm.zoomOut();
    expect(fakeWaveform!.zoomOut).toHaveBeenCalledTimes(1);
    expect(vm.viewport()?.viewWindowSec).toBe(60);

    vm.zoomIn();
    vm.resetView();
    expect(fakeWaveform!.resetView).toHaveBeenCalled();
    expect(vm.viewport()?.viewWindowSec).toBe(60);

    vm.pinBaselineA();
    expect(sendControl).toHaveBeenLastCalledWith({
      sourceWindow: 'oscilloscope',
      action: 'pin-baseline-a',
    });

    // Simulate host pushing baseline-a back, then toggle compare & clear A.
    onBinaryFrame!({
      kind: 'baseline-a',
      label: 'Run A',
      sampleCount: 20,
      words: makeSampleWords(20, { loadScale: 0.95 }),
    });
    expect(vm.baseline()).toEqual({ label: 'Run A', sampleCount: 20 });

    vm.setCompareEnabled(false);
    expect(vm.compareEnabled()).toBe(false);
    expect(sendControl).toHaveBeenLastCalledWith({
      sourceWindow: 'oscilloscope',
      action: 'compare-enabled',
      compareEnabled: false,
    });

    vm.clearBaselineA();
    expect(vm.baseline()).toBeNull();
    expect(vm.summaryDelta()).toBeNull();
    expect(sendControl).toHaveBeenLastCalledWith({
      sourceWindow: 'oscilloscope',
      action: 'clear-baseline-a',
    });

    // Cursor callback from WaveformRenderer forwards cursor / clear-cursor / return-to-live.
    fakeWaveform!.options.onCursorChange?.(8, 0.08, 'pointer');
    expect(vm.cursorIndex()).toBe(8);
    expect(sendControl).toHaveBeenLastCalledWith({
      sourceWindow: 'oscilloscope',
      action: 'cursor',
      cursorIndex: 8,
    });

    fakeWaveform!.options.onCursorChange?.(null, null, 'clear');
    expect(vm.cursorIndex()).toBeNull();
    expect(sendControl).toHaveBeenLastCalledWith({
      sourceWindow: 'oscilloscope',
      action: 'return-to-live',
    });

    // Explicit returnToLive action also emits return-to-live.
    sendControl.mockClear();
    vm.returnToLive();
    expect(sendControl).toHaveBeenCalledWith({
      sourceWindow: 'oscilloscope',
      action: 'return-to-live',
    });

    // Redock closes secondary window.
    await expect(controller.redock()).resolves.toBe(true);
    expect(closeWindow).toHaveBeenCalledTimes(1);

    // Dispose cleans up subscriptions and renderers and ignores further frames.
    unmountWf();
    unmountFr();
    controller.dispose();
    expect(unsubBinary).toHaveBeenCalledTimes(1);
    expect(unsubControl).toHaveBeenCalledTimes(1);

    const beforeRx = vm.framesReceived();
    controller.applyBinaryFrame({
      kind: 'live-batch',
      reset: false,
      sampleCount: 5,
      droppedCount: 0,
      words: makeSampleWords(5),
    });
    expect(vm.framesReceived()).toBe(beforeRx);
  });

  it('captures bridge connection failures in bridgeError without throwing', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const controller = createDetachedOscilloscopeController({
      bridge: {
        listenControl: async () => {
          throw new Error('ipc channel unavailable');
        },
      },
    });

    await controller.connect();
    expect(controller.viewModel.bridgeError()).toBe('ipc channel unavailable');

    controller.dispose();
    errSpy.mockRestore();
  });

  it('maintains exact OscilloscopeViewModel shape parity with the main dock view-model adapter', () => {
    const dockController = createReplayOscilloscopeController(createStubReplayHost());
    const dockVm = createDockOscilloscopeViewModel(dockController, {
      units: () => 'N',
      running: () => true,
      isReplaySession: () => false,
    });
    const detachedController = createDetachedOscilloscopeController({
      bridge: { sendControl: vi.fn().mockResolvedValue(undefined) },
    });
    const detachedVm = detachedController.viewModel;

    const dockKeys = Object.keys(dockVm).sort();
    const detachedKeys = Object.keys(detachedVm).sort();
    expect(detachedKeys).toEqual(dockKeys);

    for (const key of dockKeys) {
      const k = key as keyof typeof dockVm;
      expect(typeof detachedVm[k]).toBe(typeof dockVm[k]);
      expect(typeof detachedVm[k]).toBe('function');
    }

    // Verify default reactive getter values align across dock & detached view models.
    expect(detachedVm.channelGroup()).toBe(dockVm.channelGroup());
    expect(detachedVm.units()).toBe(dockVm.units());
    expect(detachedVm.sourceMode()).toBe(dockVm.sourceMode());
    expect(detachedVm.running()).toBe(dockVm.running());
    expect(detachedVm.isReplay()).toBe(dockVm.isReplay());
    expect(detachedVm.sampleCount()).toBe(dockVm.sampleCount());
    expect(detachedVm.durationSec()).toBe(dockVm.durationSec());
    expect(detachedVm.cursorIndex()).toBe(dockVm.cursorIndex());
    expect(detachedVm.hoverIndex()).toBe(dockVm.hoverIndex());
    expect(detachedVm.cursorReadout()).toBe(dockVm.cursorReadout());
    expect(detachedVm.viewport()).toBe(dockVm.viewport());
    expect(detachedVm.activeSummary()).toBe(dockVm.activeSummary());
    expect(detachedVm.summaryDelta()).toBe(dockVm.summaryDelta());
    expect(detachedVm.baseline()).toBe(dockVm.baseline());
    expect(detachedVm.compareEnabled()).toBe(dockVm.compareEnabled());
    expect(detachedVm.frictionState()).toBe(dockVm.frictionState());
    expect(detachedVm.busyIo()).toBe(dockVm.busyIo());
    expect(detachedVm.bridgeError()).toBe(dockVm.bridgeError());
    expect(dockVm.framesReceived()).toBeNull();
    expect(detachedVm.framesReceived()).toBe(0);

    dockController.dispose();
    detachedController.dispose();
  });
});
