import { describe, expect, it, vi } from 'vitest';
import {
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  type TelemetryLockWheel,
} from '@fs01/protocol';
import { encodeTelemetrySampleFlags } from '../../protocol/src/telemetry-ring';
import {
  MultiLaneOscilloscope,
  OscilloscopeSeries,
} from '../src/index';
import { evaluateKeypointFlagHighlights } from '../src/keypoints';
import { OSCILLOSCOPE_SAMPLE_DT } from '../src/series';
import { WaveformRenderer } from '../src/waveform';

const O = TELEMETRY_SAMPLE_V6_OFFSETS;
const STRIDE = TELEMETRY_SAMPLE_V6_WORD_COUNT;

function writeSample(
  words: Float64Array,
  slot: number,
  sampleIndex: number,
  options?: {
    loadBias?: number;
    excitationActive?: boolean;
    lockWheel?: TelemetryLockWheel;
    rhMm?: number;
  },
): void {
  const base = slot * STRIDE;
  const loadBias = options?.loadBias ?? 0;
  words[base + O.sample_seq] = sampleIndex + 1;
  words[base + O.t] = sampleIndex * OSCILLOSCOPE_SAMPLE_DT;
  words[base + O.step_count] = sampleIndex * 10;
  words[base + O.rh_f_mm] = options?.rhMm ?? 28;
  words[base + O.rh_r_mm] = 38;
  words[base + O.speed_kph] = 165;
  words[base + O.heave_mm] = Math.sin(sampleIndex * 0.05) * 4;
  for (let c = 0; c < 4; c += 1) {
    words[base + O.loads + c] = 2000 + loadBias + c * 50 + sampleIndex;
    words[base + O.rem_gap_mm + c] = 14;
    words[base + O.grip_scale + c] = 1.0;
  }
  words[base + O.flags] = encodeTelemetrySampleFlags({
    excitationActive: options?.excitationActive ?? false,
    lockWheel: options?.lockWheel ?? null,
  });
}

function buildWords(
  count: number,
  options?: {
    startSampleIndex?: number;
    loadBias?: number;
    triggerStartIndex?: number;
    lockIndex?: number;
    preTriggerRhIndex?: number;
  },
): Float64Array {
  const words = new Float64Array(count * STRIDE);
  const startIdx = options?.startSampleIndex ?? 0;
  const triggerStart = options?.triggerStartIndex ?? 0;
  for (let i = 0; i < count; i += 1) {
    const sampleIdx = startIdx + i;
    writeSample(words, i, sampleIdx, {
      loadBias: options?.loadBias ?? 0,
      excitationActive: sampleIdx >= triggerStart,
      lockWheel: options?.lockIndex === sampleIdx ? 'FL' : null,
      rhMm: options?.preTriggerRhIndex === sampleIdx ? 7.5 : 28,
    });
  }
  return words;
}

function createInteractiveCanvas(width = 640, height = 220) {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const captured = new Set<number>();
  const setCaptureCalls: number[] = [];
  const releaseCaptureCalls: number[] = [];
  const ctx2d = {
    save: vi.fn(),
    restore: vi.fn(),
    setTransform: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    beginPath: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    arc: vi.fn(),
    setLineDash: vi.fn(),
    fillText: vi.fn(),
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    globalAlpha: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
  };
  const canvas = {
    width,
    height,
    getContext: (kind: string) => (kind === '2d' ? ctx2d : null),
    getBoundingClientRect: () => ({ left: 0, top: 0, width, height, right: width, bottom: height }),
    setAttribute: vi.fn(),
    removeAttribute: vi.fn(),
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: (event: unknown) => void) => {
      listeners.get(type)?.delete(fn);
    },
    setPointerCapture: (id: number) => {
      captured.add(id);
      setCaptureCalls.push(id);
    },
    releasePointerCapture: (id: number) => {
      captured.delete(id);
      releaseCaptureCalls.push(id);
    },
    hasPointerCapture: (id: number) => captured.has(id),
  } as unknown as HTMLCanvasElement;

  const dispatch = (type: string, event: Record<string, unknown>) => {
    const payload = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      ...event,
    };
    for (const fn of listeners.get(type) ?? []) {
      fn(payload);
    }
  };

  return { canvas, dispatch, captured, setCaptureCalls, releaseCaptureCalls };
}

describe('v0.11.1 oscilloscope remediation: V-P1-05, RO-P1-6, V-P1-14, RO-P2-8', () => {
  it('V-P1-05: accumulates 64-sample slices into epoch-isolated preview without corrupting committed storage, and rolls back cleanly', () => {
    const host = createInteractiveCanvas();
    const stack = new MultiLaneOscilloscope({
      initialLanes: [{ id: 'loads', channelGroup: 'loads' }],
    });
    stack.mountLaneCanvas('loads', host.canvas, { attachInteraction: false });

    const committedWords = buildWords(101, { loadBias: 100 });
    stack.setEpisodeTracks(
      [
        {
          id: 'primary',
          label: 'Committed Epoch 1',
          telemetryF64: committedWords,
          sampleCount: 101,
          activeExcitationDurationS: 0.6,
          totalDurationS: 1.0,
          terminationKind: 'settled',
          settlingTimeS: 0.25,
        },
      ],
      { episodeEpoch: 1 },
    );
    stack.renderAll();

    const committedSeriesRef = stack.getCommittedEpisodeTracks()[0]!.series;
    expect(committedSeriesRef.words).toBe(committedWords);
    expect(committedSeriesRef.getFieldAt(0, O.loads)).toBeCloseTo(2100, 6);
    expect(committedSeriesRef.getFieldAt(100, O.loads)).toBeCloseTo(2200, 6);

    const slice1 = buildWords(64, { startSampleIndex: 0, loadBias: 900 });
    const slice2 = buildWords(64, { startSampleIndex: 64, loadBias: 900 });
    const slice3 = buildWords(64, { startSampleIndex: 128, loadBias: 900 });

    expect(
      stack.updateEpisodeTrackProgress('primary', {
        episodeEpoch: 2,
        telemetryF64: slice1,
        startSampleIndex: 0,
        chunkSampleCount: 64,
        solvedSampleCount: 64,
        totalSampleCount: 250,
      }),
    ).toBe(true);
    expect(stack.isPreviewActive()).toBe(true);
    expect(stack.getPreviewEpisodeEpoch()).toBe(2);

    expect(
      stack.updateEpisodeTrackProgress('primary', {
        episodeEpoch: 1,
        telemetryF64: slice1,
        startSampleIndex: 0,
        chunkSampleCount: 64,
        solvedSampleCount: 64,
        totalSampleCount: 250,
      }),
    ).toBe(false);

    expect(
      stack.updateEpisodeTrackProgress('primary', {
        episodeEpoch: 2,
        telemetryF64: slice2,
        startSampleIndex: 64,
        chunkSampleCount: 64,
        solvedSampleCount: 128,
        totalSampleCount: 250,
      }),
    ).toBe(true);
    expect(
      stack.updateEpisodeTrackProgress('primary', {
        episodeEpoch: 2,
        telemetryF64: slice3,
        startSampleIndex: 128,
        chunkSampleCount: 64,
        solvedSampleCount: 192,
        totalSampleCount: 300,
      }),
    ).toBe(true);

    const activePreviewTrack = stack.getEpisodeTracks()[0]!;
    expect(activePreviewTrack.series.count).toBe(192);
    expect(activePreviewTrack.series.totalSampleCount).toBe(300);
    expect(activePreviewTrack.series.getFieldAt(0, O.loads)).toBeCloseTo(2900, 6);
    expect(activePreviewTrack.series.getFieldAt(63, O.loads)).toBeCloseTo(2963, 6);
    expect(activePreviewTrack.series.getFieldAt(64, O.loads)).toBeCloseTo(2964, 6);
    expect(activePreviewTrack.series.getFieldAt(128, O.loads)).toBeCloseTo(3028, 6);
    expect(activePreviewTrack.series.getFieldAt(191, O.loads)).toBeCloseTo(3091, 6);

    expect(stack.getCommittedEpisodeTracks()[0]!.series).toBe(committedSeriesRef);
    expect(committedSeriesRef.count).toBe(101);
    expect(committedSeriesRef.getFieldAt(0, O.loads)).toBeCloseTo(2100, 6);
    expect(committedSeriesRef.getFieldAt(100, O.loads)).toBeCloseTo(2200, 6);

    expect(stack.discardEpisodePreview(999)).toBe(false);
    expect(stack.isPreviewActive()).toBe(true);

    expect(stack.discardEpisodePreview(2)).toBe(true);
    expect(stack.isPreviewActive()).toBe(false);
    expect(stack.getPreviewEpisodeEpoch()).toBeNull();
    expect(stack.getEpisodeTracks()[0]!.series).toBe(committedSeriesRef);
    expect(stack.getEpisodeTracks()[0]!.series.count).toBe(101);

    expect(
      stack.updateEpisodeTrackProgress('primary', {
        episodeEpoch: 3,
        telemetryF64: slice1,
        startSampleIndex: 0,
        chunkSampleCount: 64,
        solvedSampleCount: 64,
        totalSampleCount: 200,
      }),
    ).toBe(true);
    expect(stack.isPreviewActive()).toBe(true);
    stack.setSuspended(true);
    expect(stack.isPreviewActive()).toBe(false);
    expect(stack.getEpisodeTracks()[0]!.series).toBe(committedSeriesRef);
    stack.setSuspended(false);

    expect(
      stack.updateEpisodeTrackProgress('primary', {
        telemetryF64: slice1,
        solvedSampleCount: 64,
        totalSampleCount: 128,
      }),
    ).toBe(true);
    expect(
      stack.updateEpisodeTrackProgress('primary', {
        telemetryF64: slice2,
        solvedSampleCount: 128,
        totalSampleCount: 128,
      }),
    ).toBe(true);
    expect(stack.getEpisodeTracks()[0]!.series.count).toBe(128);
    expect(stack.getEpisodeTracks()[0]!.series.getFieldAt(0, O.loads)).toBeCloseTo(2900, 6);
    expect(stack.getEpisodeTracks()[0]!.series.getFieldAt(127, O.loads)).toBeCloseTo(3027, 6);
    expect(committedSeriesRef.getFieldAt(0, O.loads)).toBeCloseTo(2100, 6);

    const committedEpoch4Words = buildWords(151, { loadBias: 1400 });
    stack.commitEpisodeTracks(
      [
        {
          id: 'primary',
          label: 'Committed Epoch 4',
          telemetryF64: committedEpoch4Words,
          sampleCount: 151,
          totalDurationS: 1.5,
        },
      ],
      { episodeEpoch: 4 },
    );
    expect(stack.isPreviewActive()).toBe(false);
    expect(stack.getCommittedEpisodeTracks()[0]!.series.count).toBe(151);
    expect(stack.getEpisodeTracks()[0]!.series.getFieldAt(0, O.loads)).toBeCloseTo(3400, 6);

    stack.dispose();
  });

  it('RO-P1-6: updates series metadata when telemetryF64 is omitted, bumps version on same-buffer/same-count updates, and rolls back on exception', () => {
    const words = buildWords(101, { loadBias: 50 });
    const series = OscilloscopeSeries.fromFlatWords(words, 101, {
      totalSampleCount: 101,
      activeExcitationDurationS: 0.5,
      totalDurationS: 1.0,
      terminationKind: 'settled',
      settlingTimeS: 0.3,
    });
    const v0 = series.version;
    words[0 * STRIDE + O.loads] = 4321;
    series.updateFlatWords(words, 101, 101);
    expect(series.version).toBe(v0 + 1);

    const v1 = series.version;
    series.setSolvedSampleCount(101, 101, {
      terminationKind: 'unsettled_tail_cap',
      settlingTimeS: null,
      totalDurationS: 2.5,
      activeExcitationDurationS: 1.1,
    });
    expect(series.version).toBe(v1 + 1);
    expect(series.terminationKind).toBe('unsettled_tail_cap');
    expect(series.settlingTimeSec).toBeNull();
    expect(series.activeExcitationDurationSec).toBeCloseTo(1.1, 6);
    expect(series.expectedDurationSec).toBeCloseTo(2.5, 6);

    let shouldThrowViewport = false;
    const stack = new MultiLaneOscilloscope({
      initialLanes: [{ id: 'loads', channelGroup: 'loads' }],
      onViewportChange: () => {
        if (shouldThrowViewport) {
          throw new Error('simulated viewport observer error');
        }
      },
    });
    const backing = buildWords(101, { loadBias: 200 });
    stack.setEpisodeTracks([
      {
        id: 'ep',
        label: 'Episode',
        telemetryF64: backing,
        solvedSampleCount: 50,
        totalSampleCount: 101,
        activeExcitationDurationS: 0.5,
        totalDurationS: 1.0,
        terminationKind: 'settled',
        settlingTimeS: 0.2,
      },
    ]);

    expect(
      stack.updateEpisodeTrackProgress('ep', {
        solvedSampleCount: 101,
        totalSampleCount: 101,
        terminationKind: 'departed_cutoff',
        settlingTimeS: 0.45,
        activeExcitationDurationS: 0.8,
        totalDurationS: 1.0,
      }),
    ).toBe(true);
    const trackAfter = stack.getEpisodeTracks()[0]!;
    expect(trackAfter.series.terminationKind).toBe('departed_cutoff');
    expect(trackAfter.series.settlingTimeSec).toBeCloseTo(0.45, 6);
    expect(trackAfter.series.activeExcitationDurationSec).toBeCloseTo(0.8, 6);

    shouldThrowViewport = true;
    expect(() =>
      stack.updateEpisodeTrackProgress('ep', {
        solvedSampleCount: 101,
        totalSampleCount: 101,
        terminationKind: 'global_time_cap',
        totalDurationS: 4.0,
      }),
    ).toThrow('simulated viewport observer error');
    shouldThrowViewport = false;

    const trackRolledBack = stack.getEpisodeTracks()[0]!;
    expect(trackRolledBack.terminationKind).toBe('departed_cutoff');
    expect(trackRolledBack.series.terminationKind).toBe('departed_cutoff');
    expect(trackRolledBack.totalDurationS).toBeCloseTo(1.0, 6);

    expect(() =>
      stack.updateEpisodeTrackProgress('ep', {
        telemetryF64: 'invalid' as unknown as Float64Array,
        solvedSampleCount: 101,
      }),
    ).toThrow(TypeError);
    expect(stack.getEpisodeTracks()[0]!.terminationKind).toBe('departed_cutoff');

    stack.dispose();
  });

  it('V-P1-14: isolates simulation time from aligned view projection when alignToExcitationTrigger=true and t_trigger > 0', () => {
    const seekEvents: number[] = [];
    const selectEvents: number[] = [];
    const jumpEvents: Array<{ idx: number; simT: number }> = [];

    const host = createInteractiveCanvas(640, 220);
    const stack = new MultiLaneOscilloscope({
      initialLanes: [{ id: 'loads', channelGroup: 'loads' }],
      alignToExcitationTrigger: true,
      onSeekFlag: (t) => seekEvents.push(t),
      onSelectKeypoint: (_anchor, t) => selectEvents.push(t),
      onJumpToFrame: (idx, simT) => jumpEvents.push({ idx, simT }),
    });
    stack.mountLaneCanvas('loads', host.canvas, { attachInteraction: false });

    const words = buildWords(201, {
      triggerStartIndex: 50,
      preTriggerRhIndex: 30,
      lockIndex: 120,
    });
    stack.setEpisodeTracks(
      [
        {
          id: 'ep-aligned',
          label: 'Aligned Episode',
          telemetryF64: words,
          solvedSampleCount: 100,
          totalSampleCount: 201,
          activeExcitationDurationS: 1.2,
          totalDurationS: 2.0,
          terminationKind: 'settled',
          settlingTimeS: 0.4,
        },
      ],
      { alignToExcitationTrigger: true, resetViewport: true },
    );
    stack.renderAll();

    const lane = stack.getLaneRenderer('loads')!;
    const vpProgressive = lane.getViewportSnapshot();
    expect(vpProgressive.alignToExcitationTrigger).toBe(true);
    expect(vpProgressive.viewStartSec).toBeCloseTo(-0.5, 6);
    expect(vpProgressive.viewWindowSec).toBeCloseTo(2.0, 6);
    const emProg = vpProgressive.episodeMarkers!;
    expect(emProg.activeSpanStartX).toBeCloseTo(vpProgressive.plotRect.x, 3);
    expect(emProg.activeDividerNormX).toBeCloseTo(1.2 / 2.0, 5);
    expect(emProg.settlingNormX).toBeCloseTo(1.6 / 2.0, 5);
    expect(emProg.solvedEndNormX).toBeCloseTo(0.99 / 2.0, 4);
    expect(emProg.pendingTailStartX).toBeCloseTo(
      vpProgressive.plotRect.x + (0.99 / 2.0) * vpProgressive.plotRect.width,
      2,
    );
    expect(emProg.pendingTailEndX).toBeCloseTo(
      vpProgressive.plotRect.x + vpProgressive.plotRect.width,
      2,
    );

    stack.updateEpisodeTrackProgress('ep-aligned', {
      solvedSampleCount: 201,
      totalSampleCount: 201,
    });
    stack.renderAll();

    stack.syncPlaybackState({ mode: 'paused', cursorTimeS: 1.2, suspended: false });
    expect(stack.getCursorIndex()).toBe(120);
    expect(stack.getCursorTimeSec()).toBeCloseTo(1.2, 6);
    const readout = stack.getMultiTrackCursorReadout()!;
    expect(readout.simTimeSec).toBeCloseTo(1.2, 6);
    expect(readout.timeSec).toBeCloseTo(0.7, 6);

    const anchors = stack.getLaneAnnotations('loads').anchors;
    const lockFlag = anchors.find((a) => a.kind === 'first_lockup')!;
    const minRhFlag = anchors.find((a) => a.kind === 'min_ride_height')!;
    expect(lockFlag).toBeDefined();
    expect(lockFlag.simTimeSec).toBeCloseTo(1.2, 6);
    expect(lockFlag.timeSec).toBeCloseTo(0.7, 6);
    expect(lockFlag.active).toBe(true);
    expect(stack.isAnchorAligned(lockFlag)).toBe(true);

    const evaluated = evaluateKeypointFlagHighlights(anchors, {
      mode: 'paused',
      cursorTimeS: 1.2,
      suspended: false,
    });
    expect(evaluated.find((a) => a.kind === 'first_lockup')!.active).toBe(true);

    expect(minRhFlag).toBeDefined();
    expect(minRhFlag.simTimeSec).toBeCloseTo(0.3, 6);
    expect(minRhFlag.timeSec).toBeCloseTo(-0.2, 6);
    expect(minRhFlag.active).toBe(false);

    expect(stack.selectKeypoint(minRhFlag)).toBe(true);
    expect(stack.getCursorIndex()).toBe(30);
    expect(stack.getCursorTimeSec()).toBeCloseTo(0.3, 6);
    expect(seekEvents).toEqual([expect.closeTo(0.3, 6)]);
    expect(selectEvents).toEqual([expect.closeTo(0.3, 6)]);
    expect(jumpEvents).toEqual([{ idx: 30, simT: expect.closeTo(0.3, 6) }]);
    expect(stack.isAnchorAligned(minRhFlag)).toBe(true);

    stack.dispose();
  });

  it('RO-P2-8: gates programmatic zoom/pan APIs while suspended and releases pointer capture mid-drag', () => {
    const host = createInteractiveCanvas(640, 220);
    const onViewportChange = vi.fn();
    const stack = new MultiLaneOscilloscope({
      initialLanes: [{ id: 'loads', channelGroup: 'loads' }],
      onViewportChange,
    });
    stack.mountLaneCanvas('loads', host.canvas, { attachInteraction: true });

    const words = buildWords(201, { loadBias: 0 });
    stack.setEpisodeTracks([
      {
        id: 'ep',
        label: 'Episode',
        telemetryF64: words,
        sampleCount: 201,
        totalDurationS: 2.0,
      },
    ]);
    stack.renderAll();

    const lane = stack.getLaneRenderer('loads')!;
    const laneVpCb = vi.fn();
    const standaloneHost = createInteractiveCanvas(640, 220);
    const standalone = new WaveformRenderer(standaloneHost.canvas, {
      channelGroup: 'loads',
      onViewportChange: laneVpCb,
    });
    standalone.setSeries(OscilloscopeSeries.fromFlatWords(words, 201));
    standalone.render();

    host.dispatch('pointerdown', { button: 0, clientX: 200, pointerId: 7 });
    expect(host.setCaptureCalls).toContain(7);
    expect(host.captured.has(7)).toBe(true);

    onViewportChange.mockClear();
    laneVpCb.mockClear();
    const stackVpBefore = stack.getSharedViewport();
    const standaloneVpBefore = standalone.getViewportSnapshot();

    stack.setSuspended(true);
    standalone.setSuspended(true);

    expect(host.releaseCaptureCalls).toContain(7);
    expect(host.captured.has(7)).toBe(false);

    stack.zoomIn();
    stack.zoomOut();
    stack.zoomBy(0.5);
    stack.panByFraction(0.25);
    stack.setTimeWindow(0.2, 0.8, false);
    stack.resetView();

    expect(stack.getSharedViewport()).toEqual(stackVpBefore);
    expect(onViewportChange).not.toHaveBeenCalled();

    standalone.zoomIn();
    standalone.zoomOut();
    standalone.zoomBy(0.5);
    standalone.panByFraction(0.25);
    standalone.panByPixels(40);
    standalone.setTimeWindow(0.2, 0.8, false);
    standalone.resetView();

    const standaloneVpAfter = standalone.getViewportSnapshot();
    expect(standaloneVpAfter.viewStartSec).toBeCloseTo(standaloneVpBefore.viewStartSec, 6);
    expect(standaloneVpAfter.viewWindowSec).toBeCloseTo(standaloneVpBefore.viewWindowSec, 6);
    expect(laneVpCb).not.toHaveBeenCalled();

    expect(lane.suspended).toBe(true);

    stack.dispose();
    standalone.dispose();
  });

  it('V-P1-05 / RO-P1-6: preserves progressive metadata and cursor on rollback with O(chunk) checkpointing and zero cloneSnapshot calls', () => {
    const emptyFlat = OscilloscopeSeries.fromFlatWords(new Float64Array(250 * STRIDE), 0, {
      totalSampleCount: 250,
      sampleHz: 200,
      totalDurationS: 1.245,
      activeExcitationDurationS: 0.75,
      terminationKind: 'diverged',
      settlingTimeS: 0.4,
    });
    const emptyClone = emptyFlat.cloneSnapshot();
    expect(emptyClone.isFlatBacked).toBe(true);
    expect(emptyClone.count).toBe(0);
    expect(emptyClone.totalSampleCount).toBe(250);
    expect(emptyClone.sampleHz).toBe(200);
    expect(emptyClone.activeExcitationDurationSec).toBeCloseTo(0.75, 6);
    expect(emptyClone.terminationKind).toBe('diverged');
    expect(emptyClone.settlingTimeSec).toBeCloseTo(0.4, 6);

    const partialWords = new Float64Array(250 * STRIDE);
    partialWords.set(buildWords(64, { loadBias: 300 }), 0);
    const partialFlat = OscilloscopeSeries.fromFlatWords(partialWords, 64, {
      totalSampleCount: 250,
      sampleHz: 200,
      activeExcitationDurationS: 0.8,
      terminationKind: 'settled',
      settlingTimeS: 0.3,
    });
    const partialClone = partialFlat.cloneSnapshot();
    expect(partialClone.isFlatBacked).toBe(true);
    expect(partialClone.count).toBe(64);
    expect(partialClone.totalSampleCount).toBe(250);
    expect(partialClone.sampleHz).toBe(200);
    expect(partialClone.terminationKind).toBe('settled');
    expect(partialClone.getFieldAt(0, O.loads)).toBeCloseTo(2300, 6);

    const cloneSpy = vi.spyOn(OscilloscopeSeries.prototype, 'cloneSnapshot');
    const capturedCheckpoints: Array<{ overwrittenWords: Float64Array | null }> = [];
    const origCapture = OscilloscopeSeries.prototype.captureCheckpoint;
    const captureSpy = vi.spyOn(OscilloscopeSeries.prototype, 'captureCheckpoint').mockImplementation(function (
      this: OscilloscopeSeries,
      start?: number,
      count?: number,
    ) {
      const cp = origCapture.call(this, start, count);
      capturedCheckpoints.push(cp);
      return cp;
    });

    let shouldThrowCursor = false;
    const host = createInteractiveCanvas();
    const stack = new MultiLaneOscilloscope({
      initialLanes: [{ id: 'loads', channelGroup: 'loads' }],
      onMultiTrackCursorReadout: () => {
        if (shouldThrowCursor) {
          throw new Error('simulated downstream cursor failure');
        }
      },
    });
    stack.mountLaneCanvas('loads', host.canvas, { attachInteraction: false });

    const committedWords = buildWords(101, { loadBias: 100 });
    stack.setEpisodeTracks(
      [
        {
          id: 'primary',
          label: 'Epoch 1',
          telemetryF64: committedWords,
          sampleCount: 101,
          totalSampleCount: 101,
        },
      ],
      { episodeEpoch: 1 },
    );

    const slice1 = buildWords(64, { startSampleIndex: 0, loadBias: 700 });
    const slice2 = buildWords(64, { startSampleIndex: 64, loadBias: 700 });
    const overwriteSlice = buildWords(64, { startSampleIndex: 32, loadBias: 9999 });

    expect(
      stack.updateEpisodeTrackProgress('primary', {
        episodeEpoch: 2,
        telemetryF64: slice1,
        startSampleIndex: 0,
        chunkSampleCount: 64,
        solvedSampleCount: 64,
        totalSampleCount: 250,
      }),
    ).toBe(true);
    stack.setCursorIndex(25, true);
    expect(stack.getCursorIndex()).toBe(25);
    expect(stack.getCursorTimeSec()).toBeCloseTo(0.25, 6);

    const previewSeriesBefore = stack.getEpisodeTracks()[0]!.series;
    expect(previewSeriesBefore.isFlatBacked).toBe(true);
    expect(previewSeriesBefore.totalSampleCount).toBe(250);
    expect(previewSeriesBefore.getFieldAt(32, O.loads)).toBeCloseTo(2732, 6);

    capturedCheckpoints.length = 0;
    shouldThrowCursor = true;
    expect(() =>
      stack.updateEpisodeTrackProgress('primary', {
        episodeEpoch: 2,
        telemetryF64: slice2,
        startSampleIndex: 64,
        chunkSampleCount: 64,
        solvedSampleCount: 128,
        totalSampleCount: 250,
      }),
    ).toThrow('simulated downstream cursor failure');
    shouldThrowCursor = false;

    expect(capturedCheckpoints.length).toBeGreaterThanOrEqual(1);
    expect(capturedCheckpoints.every((cp) => cp.overwrittenWords === null)).toBe(true);

    const previewAfterAppendFail = stack.getEpisodeTracks()[0]!.series;
    expect(previewAfterAppendFail).toBe(previewSeriesBefore);
    expect(previewAfterAppendFail.count).toBe(64);
    expect(previewAfterAppendFail.totalSampleCount).toBe(250);
    expect(previewAfterAppendFail.isFlatBacked).toBe(true);
    expect(stack.getCursorIndex()).toBe(25);
    expect(stack.getCursorTimeSec()).toBeCloseTo(0.25, 6);

    capturedCheckpoints.length = 0;
    shouldThrowCursor = true;
    expect(() =>
      stack.updateEpisodeTrackProgress('primary', {
        episodeEpoch: 2,
        telemetryF64: overwriteSlice,
        startSampleIndex: 32,
        chunkSampleCount: 64,
        solvedSampleCount: 96,
        totalSampleCount: 250,
      }),
    ).toThrow('simulated downstream cursor failure');
    shouldThrowCursor = false;

    expect(capturedCheckpoints[0]!.overwrittenWords).not.toBeNull();
    expect(capturedCheckpoints[0]!.overwrittenWords!.length).toBe(32 * STRIDE);
    expect(previewSeriesBefore.count).toBe(64);
    expect(previewSeriesBefore.totalSampleCount).toBe(250);
    expect(previewSeriesBefore.isFlatBacked).toBe(true);
    expect(previewSeriesBefore.getFieldAt(32, O.loads)).toBeCloseTo(2732, 6);
    expect(stack.getCursorIndex()).toBe(25);
    expect(stack.getCursorTimeSec()).toBeCloseTo(0.25, 6);

    expect(stack.discardEpisodePreview(2)).toBe(true);

    const inPlaceBuf = new Float64Array(200 * STRIDE);
    inPlaceBuf.set(buildWords(50, { loadBias: 400 }), 0);
    stack.setEpisodeTracks([
      {
        id: 'inplace',
        label: 'In-Place',
        telemetryF64: inPlaceBuf,
        solvedSampleCount: 50,
        totalSampleCount: 200,
      },
    ]);
    stack.setCursorIndex(18, true);
    expect(stack.getCursorIndex()).toBe(18);
    expect(stack.getCursorTimeSec()).toBeCloseTo(0.18, 6);

    inPlaceBuf.set(buildWords(50, { startSampleIndex: 50, loadBias: 400 }), 50 * STRIDE);
    shouldThrowCursor = true;
    expect(() =>
      stack.updateEpisodeTrackProgress('inplace', {
        solvedSampleCount: 100,
        totalSampleCount: 200,
      }),
    ).toThrow('simulated downstream cursor failure');
    shouldThrowCursor = false;

    const inPlaceTrack = stack.getEpisodeTracks()[0]!;
    expect(inPlaceTrack.series.count).toBe(50);
    expect(inPlaceTrack.series.totalSampleCount).toBe(200);
    expect(inPlaceTrack.series.isFlatBacked).toBe(true);
    expect(stack.getCursorIndex()).toBe(18);
    expect(stack.getCursorTimeSec()).toBeCloseTo(0.18, 6);

    expect(cloneSpy).not.toHaveBeenCalled();

    captureSpy.mockRestore();
    cloneSpy.mockRestore();
    stack.dispose();
  });

  it('V-P1-05: rejects late chunks for discarded preview epochs without resurrecting ghost previews and ignores mismatched discards', () => {
    const host = createInteractiveCanvas();
    const stack = new MultiLaneOscilloscope({
      initialLanes: [{ id: 'loads', channelGroup: 'loads' }],
    });
    stack.mountLaneCanvas('loads', host.canvas, { attachInteraction: false });

    const committedWords = buildWords(101, { loadBias: 100 });
    stack.setEpisodeTracks(
      [
        {
          id: 'primary',
          label: 'Committed Epoch 1',
          telemetryF64: committedWords,
          sampleCount: 101,
          totalSampleCount: 101,
        },
      ],
      { episodeEpoch: 1 },
    );

    const e2Slice1 = buildWords(64, { startSampleIndex: 0, loadBias: 900 });
    const e2Slice2 = buildWords(64, { startSampleIndex: 64, loadBias: 900 });
    const e2Slice3 = buildWords(64, { startSampleIndex: 128, loadBias: 900 });

    expect(
      stack.updateEpisodeTrackProgress('primary', {
        episodeEpoch: 2,
        telemetryF64: e2Slice1,
        startSampleIndex: 0,
        chunkSampleCount: 64,
        solvedSampleCount: 64,
        totalSampleCount: 250,
      }),
    ).toBe(true);
    expect(stack.isPreviewActive()).toBe(true);
    expect(stack.getPreviewEpisodeEpoch()).toBe(2);

    expect(stack.discardEpisodePreview(999)).toBe(false);
    expect(stack.isPreviewActive()).toBe(true);
    expect(stack.getPreviewEpisodeEpoch()).toBe(2);

    expect(
      stack.updateEpisodeTrackProgress('primary', {
        episodeEpoch: 2,
        telemetryF64: e2Slice2,
        startSampleIndex: 64,
        chunkSampleCount: 64,
        solvedSampleCount: 128,
        totalSampleCount: 250,
      }),
    ).toBe(true);
    expect(stack.getEpisodeTracks()[0]!.series.count).toBe(128);

    expect(stack.discardEpisodePreview(2)).toBe(true);
    expect(stack.isPreviewActive()).toBe(false);
    expect(stack.getPreviewEpisodeEpoch()).toBeNull();
    expect(stack.getEpisodeTracks()[0]!.series.count).toBe(101);
    expect(stack.getEpisodeTracks()[0]!.series.getFieldAt(0, O.loads)).toBeCloseTo(2100, 6);

    expect(
      stack.updateEpisodeTrackProgress('primary', {
        episodeEpoch: 2,
        telemetryF64: e2Slice3,
        startSampleIndex: 128,
        chunkSampleCount: 64,
        solvedSampleCount: 192,
        totalSampleCount: 250,
      }),
    ).toBe(false);
    expect(stack.isPreviewActive()).toBe(false);
    expect(stack.getPreviewEpisodeEpoch()).toBeNull();
    expect(stack.getEpisodeTracks()[0]!.series.count).toBe(101);
    expect(stack.getEpisodeTracks()[0]!.series.getFieldAt(0, O.loads)).toBeCloseTo(2100, 6);

    const e3Slice1 = buildWords(64, { startSampleIndex: 0, loadBias: 1500 });
    const e3Slice2 = buildWords(64, { startSampleIndex: 64, loadBias: 1500 });
    expect(
      stack.updateEpisodeTrackProgress('primary', {
        episodeEpoch: 3,
        telemetryF64: e3Slice1,
        startSampleIndex: 0,
        chunkSampleCount: 64,
        solvedSampleCount: 64,
        totalSampleCount: 200,
      }),
    ).toBe(true);
    expect(stack.isPreviewActive()).toBe(true);
    expect(stack.getPreviewEpisodeEpoch()).toBe(3);

    stack.setSuspended(true);
    expect(stack.isPreviewActive()).toBe(false);
    stack.setSuspended(false);

    expect(
      stack.updateEpisodeTrackProgress('primary', {
        episodeEpoch: 3,
        telemetryF64: e3Slice2,
        startSampleIndex: 64,
        chunkSampleCount: 64,
        solvedSampleCount: 128,
        totalSampleCount: 200,
      }),
    ).toBe(false);
    expect(stack.isPreviewActive()).toBe(false);
    expect(stack.getEpisodeTracks()[0]!.series.count).toBe(101);

    const e4Slice1 = buildWords(64, { startSampleIndex: 0, loadBias: 1800 });
    expect(
      stack.updateEpisodeTrackProgress('primary', {
        episodeEpoch: 4,
        telemetryF64: e4Slice1,
        startSampleIndex: 0,
        chunkSampleCount: 64,
        solvedSampleCount: 64,
        totalSampleCount: 180,
      }),
    ).toBe(true);
    expect(stack.getPreviewEpisodeEpoch()).toBe(4);
    expect(stack.getEpisodeTracks()[0]!.series.getFieldAt(0, O.loads)).toBeCloseTo(3800, 6);

    stack.dispose();
  });
});
