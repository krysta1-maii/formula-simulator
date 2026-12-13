import { describe, expect, it, vi } from 'vitest';
import {
  NUMERIC_SETUP_PATHS,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  asSimTimeSec,
  type EpisodeTerminationKind,
  type SweepResult,
} from '@fs01/protocol';
import { encodeTelemetrySampleFlags } from '../../protocol/src/telemetry-ring';
import {
  CarpetPlotRenderer,
  FrictionCirclesRenderer,
  GgDiagramRenderer,
  MultiLaneOscilloscope,
  OscilloscopeSeries,
} from '../src/index';
import {
  CARPET_METRIC_CATALOG,
  CARPET_METRIC_IDS,
  CARPET_SWEEP_AXES,
  CARPET_SWEEP_AXIS_CATALOG,
  CARPET_SWEEP_AXIS_PATHS,
  formatCarpetAxisValue,
  getCarpetSweepAxisDef,
} from '../src/carpetPlot';
import {
  EVENT_FLAG_TIME_TOLERANCE_S,
  detectKeypointsAndBands,
  evaluateKeypointFlagHighlights,
  isKeypointFlagAligned,
  type KeypointAnchor,
} from '../src/keypoints';
import { SUSPENDED_OVERLAY_STYLE } from '../src/palette';
import { OSCILLOSCOPE_SAMPLE_DT } from '../src/series';
import {
  TERMINATION_STATUS_CATALOG,
  computeSeriesSummary,
  computeSummaryDelta,
  formatTerminationStatusBadge,
  getTerminationStatusDisplay,
  isSummaryDeltaBetter,
} from '../src/summary';
import { WaveformRenderer } from '../src/waveform';

const O = TELEMETRY_SAMPLE_V6_OFFSETS;
const STRIDE = TELEMETRY_SAMPLE_V6_WORD_COUNT;

function createMockWebGL2() {
  const liveBuffers = new Set<object>();
  const liveVaos = new Set<object>();
  const livePrograms = new Set<object>();
  const liveShaders = new Set<object>();
  let nextId = 1;
  let drawArraysCalls = 0;
  let drawTrianglesCalls = 0;

  const gl: Record<string, unknown> = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    DYNAMIC_DRAW: 0x88e8,
    FLOAT: 0x1406,
    DEPTH_TEST: 0x0b71,
    CULL_FACE: 0x0b44,
    BLEND: 0x0be2,
    SCISSOR_TEST: 0x0c11,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    COLOR_BUFFER_BIT: 0x4000,
    TRIANGLE_STRIP: 0x0005,
    TRIANGLES: 0x0004,
    LINES: 0x0001,
    POINTS: 0x0000,
    createShader: () => { const s = { id: nextId++ }; liveShaders.add(s); return s; },
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    deleteShader: (s: object | null) => { if (s) liveShaders.delete(s); },
    createProgram: () => { const p = { id: nextId++ }; livePrograms.add(p); return p; },
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    deleteProgram: (p: object | null) => { if (p) livePrograms.delete(p); },
    useProgram: () => {},
    getUniformLocation: () => ({ id: nextId++ }),
    uniform1f: () => {},
    uniform1i: () => {},
    uniform2f: () => {},
    uniform3f: () => {},
    uniform4f: () => {},
    createBuffer: () => { const b = { id: nextId++ }; liveBuffers.add(b); return b; },
    deleteBuffer: (b: object | null) => { if (b) liveBuffers.delete(b); },
    bindBuffer: () => {},
    bufferData: () => {},
    bufferSubData: () => {},
    createVertexArray: () => { const v = { id: nextId++ }; liveVaos.add(v); return v; },
    deleteVertexArray: (v: object | null) => { if (v) liveVaos.delete(v); },
    bindVertexArray: () => {},
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    vertexAttribDivisor: () => {},
    disable: () => {},
    enable: () => {},
    blendFunc: () => {},
    viewport: () => {},
    scissor: () => {},
    clearColor: () => {},
    clear: () => {},
    drawArrays: (mode: number) => {
      drawArraysCalls += 1;
      if (mode === 0x0004) drawTrianglesCalls += 1;
    },
    drawArraysInstanced: () => {},
    getExtension: () => null,
    getParameter: () => false,
    isContextLost: () => false,
  };

  return {
    gl: gl as unknown as WebGL2RenderingContext,
    liveBuffers,
    liveVaos,
    livePrograms,
    liveShaders,
    getDrawArraysCalls: () => drawArraysCalls,
    getDrawTrianglesCalls: () => drawTrianglesCalls,
    resetCounts: () => {
      drawArraysCalls = 0;
      drawTrianglesCalls = 0;
    },
  };
}

function createInteractiveCanvas(options: { gl?: WebGL2RenderingContext | null; width?: number; height?: number } = {}) {
  const width = options.width ?? 640;
  const height = options.height ?? 180;
  const listeners = new Map<string, Set<(e: unknown) => void>>();
  const attrs = new Map<string, string>();
  const fillStyles: string[] = [];
  const fillTexts: string[] = [];

  const ctx2d = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    globalAlpha: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    save: () => {},
    restore: () => {},
    setTransform: () => {},
    setLineDash: () => {},
    fillRect: () => { fillStyles.push(ctx2d.fillStyle); },
    beginPath: () => {},
    closePath: () => {},
    rect: () => {},
    clip: () => {},
    moveTo: () => {},
    lineTo: () => {},
    arc: () => {},
    stroke: () => {},
    fill: () => {},
    fillText: (txt: string) => { fillTexts.push(txt); },
  };

  const canvas = {
    width,
    height,
    getContext: (type: string) => {
      if (type === 'webgl2') return options.gl ?? null;
      if (type === '2d') return options.gl ? null : ctx2d;
      return null;
    },
    getBoundingClientRect: () => ({ left: 0, top: 0, width, height }),
    setAttribute: (k: string, v: string) => { attrs.set(k, v); },
    removeAttribute: (k: string) => { attrs.delete(k); },
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: (e: unknown) => void) => {
      listeners.get(type)?.delete(fn);
    },
  } as unknown as HTMLCanvasElement;

  const dispatch = (type: string, event: Record<string, unknown> = {}) => {
    for (const fn of listeners.get(type) ?? []) {
      fn({ preventDefault: () => {}, stopPropagation: () => {}, ...event });
    }
  };

  return { canvas, dispatch, attrs, fillStyles, fillTexts };
}

function buildTelemetryWords(count: number, options: { lockIdx?: number; departureIdx?: number; peakLoadIdx?: number } = {}): Float64Array {
  const words = new Float64Array(count * STRIDE);
  for (let i = 0; i < count; i += 1) {
    const base = i * STRIDE;
    words[base + O.sample_seq] = i + 1;
    words[base + O.t] = i * OSCILLOSCOPE_SAMPLE_DT;
    words[base + O.step_count] = i * 10;
    words[base + O.speed_kph] = 180;
    words[base + O.rh_f_mm] = 28;
    words[base + O.rh_r_mm] = 40;
    words[base + O.accel_long_g] = Math.sin(i * 0.05) * 1.2;
    words[base + O.accel_lat_g] = Math.cos(i * 0.05) * 1.8;
    for (let c = 0; c < 4; c += 1) {
      words[base + O.loads + c] = 2200 + (options.peakLoadIdx === i && c === 0 ? 1800 : 0);
      words[base + O.rem_gap_mm + c] = 16;
      words[base + O.tire_fx + c] = -400;
      words[base + O.tire_fy + c] = 600;
      words[base + O.tire_fmax + c] = 3500;
      words[base + O.tire_usage + c] = 0.35;
      words[base + O.grip_scale + c] = 1.0;
    }
    words[base + O.flags] = encodeTelemetrySampleFlags({
      lockWheel: options.lockIdx === i ? 'FL' : null,
      departureKind: options.departureIdx !== undefined && i >= options.departureIdx ? 'rear_oversteer_spin' : 'none',
    });
  }
  return words;
}

describe('v0.11.0 M3-1: Physics-infeasible transient setSuspended(boolean) gate & dimmed overlay', () => {
  it('blocks pointer scrubbing, dragging, wheel zoom, keyboard stepping, and flag clicks while suspended and restores immediately', () => {
    const laneHost = createInteractiveCanvas();
    const frictionHost = createInteractiveCanvas({ width: 240, height: 200 });
    const ggHost = createInteractiveCanvas({ width: 240, height: 240 });

    const friction = new FrictionCirclesRenderer(frictionHost.canvas);
    const gg = new GgDiagramRenderer(ggHost.canvas);

    const onCursor = vi.fn();
    const onSeekFlag = vi.fn();
    const onSelectKeypoint = vi.fn();

    const stack = new MultiLaneOscilloscope({
      initialLanes: [{ id: 'loads', channelGroup: 'loads' }],
      frictionCirclesRenderer: friction,
      ggDiagramRenderer: gg,
      onCursorChange: onCursor,
      onSeekFlag,
      onSelectKeypoint,
    });
    stack.mountLaneCanvas('loads', laneHost.canvas, { attachInteraction: true });

    const words = buildTelemetryWords(201, { peakLoadIdx: 50, lockIdx: 120 });
    stack.setEpisodeTracks([
      {
        id: 'primary',
        label: 'Primary',
        telemetryF64: words,
        sampleCount: 201,
        activeExcitationDurationS: 1.0,
        totalDurationS: 2.0,
        terminationKind: 'settled',
        settlingTimeS: 0.65,
      },
    ]);
    stack.renderAll();

    const lane = stack.getLaneRenderer('loads')!;
    const plot = lane.getViewportSnapshot().plotRect;
    const xAtHalf = plot.x + plot.width * 0.5;
    const xAtQuarter = plot.x + plot.width * 0.25;
    const xAtThreeQuarter = plot.x + plot.width * 0.75;

    laneHost.dispatch('pointerdown', { button: 0, clientX: xAtHalf, pointerId: 1 });
    expect(stack.getCursorIndex()).toBe(100);
    expect(onCursor).toHaveBeenCalledTimes(1);

    const anchors = stack.getLaneAnnotations('loads').anchors;
    expect(anchors.length).toBeGreaterThan(0);
    const targetAnchor = anchors[0]!;

    laneHost.fillStyles.length = 0;
    frictionHost.fillStyles.length = 0;
    ggHost.fillStyles.length = 0;

    stack.setSuspended(true);
    expect(stack.suspended).toBe(true);
    expect(stack.isSuspended()).toBe(true);
    expect(lane.suspended).toBe(true);
    expect(friction.suspended).toBe(true);
    expect(gg.suspended).toBe(true);
    expect(lane.getViewportSnapshot().suspended).toBe(true);
    expect(friction.getStateSnapshot().suspended).toBe(true);
    expect(gg.getSnapshot().suspended).toBe(true);
    expect(stack.getLaneSnapshots()[0]!.suspended).toBe(true);
    expect(laneHost.attrs.get('data-osc-suspended')).toBe('true');
    expect(frictionHost.attrs.get('data-osc-suspended')).toBe('true');
    expect(ggHost.attrs.get('data-osc-suspended')).toBe('true');

    expect(laneHost.fillStyles).toContain(SUSPENDED_OVERLAY_STYLE.scrimCss);
    expect(frictionHost.fillStyles).toContain(SUSPENDED_OVERLAY_STYLE.scrimCss);
    expect(ggHost.fillStyles).toContain(SUSPENDED_OVERLAY_STYLE.scrimCss);

    const vpBefore = stack.getSharedViewport();
    const cursorBefore = stack.getCursorIndex();
    onCursor.mockClear();

    laneHost.dispatch('pointermove', { clientX: xAtQuarter });
    laneHost.dispatch('pointerdown', { button: 0, clientX: xAtQuarter, pointerId: 2 });
    laneHost.dispatch('pointermove', { clientX: xAtThreeQuarter });
    laneHost.dispatch('wheel', { clientX: xAtHalf, deltaY: -120, deltaX: 0 });
    laneHost.dispatch('keydown', { key: 'ArrowRight' });
    laneHost.dispatch('dblclick', {});

    expect(stack.getCursorIndex()).toBe(cursorBefore);
    expect(stack.getSharedViewport().viewWindowSec).toBeCloseTo(vpBefore.viewWindowSec, 6);
    expect(onCursor).not.toHaveBeenCalled();

    expect(stack.selectKeypoint(targetAnchor)).toBe(false);
    expect(stack.seekToFlag(targetAnchor)).toBe(false);
    stack.jumpToAnchor(targetAnchor);
    expect(onSeekFlag).not.toHaveBeenCalled();
    expect(onSelectKeypoint).not.toHaveBeenCalled();

    laneHost.fillStyles.length = 0;
    frictionHost.fillStyles.length = 0;
    ggHost.fillStyles.length = 0;

    stack.setSuspended(false);
    expect(stack.suspended).toBe(false);
    expect(lane.suspended).toBe(false);
    expect(friction.suspended).toBe(false);
    expect(gg.suspended).toBe(false);
    expect(laneHost.attrs.has('data-osc-suspended')).toBe(false);
    expect(laneHost.fillStyles).not.toContain(SUSPENDED_OVERLAY_STYLE.scrimCss);
    expect(frictionHost.fillStyles).not.toContain(SUSPENDED_OVERLAY_STYLE.scrimCss);
    expect(ggHost.fillStyles).not.toContain(SUSPENDED_OVERLAY_STYLE.scrimCss);

    laneHost.dispatch('pointerdown', { button: 0, clientX: xAtQuarter, pointerId: 3 });
    expect(stack.getCursorIndex()).toBe(50);
    laneHost.dispatch('pointermove', { clientX: xAtThreeQuarter });
    expect(stack.getCursorIndex()).toBe(150);
    laneHost.dispatch('pointerup', {});

    expect(stack.selectKeypoint(targetAnchor)).toBe(true);
    expect(onSeekFlag).toHaveBeenCalledTimes(1);
    expect(onSelectKeypoint).toHaveBeenCalledTimes(1);
    expect(onSeekFlag.mock.calls[0]![0]).toBeCloseTo(targetAnchor.timeSec, 6);

    stack.dispose();
    friction.dispose();
    gg.dispose();
  });

  it('draws WebGL2 dimmed scrim overlay on Waveform, FrictionCircles, and GgDiagram with zero buffer leaks', () => {
    const waveGl = createMockWebGL2();
    const frictionGl = createMockWebGL2();
    const ggGl = createMockWebGL2();

    const wave = new WaveformRenderer(createInteractiveCanvas({ gl: waveGl.gl }).canvas, { channelGroup: 'loads' });
    const friction = new FrictionCirclesRenderer(createInteractiveCanvas({ gl: frictionGl.gl, width: 240, height: 200 }).canvas);
    const gg = new GgDiagramRenderer(createInteractiveCanvas({ gl: ggGl.gl, width: 240, height: 240 }).canvas);

    const series = OscilloscopeSeries.fromFlatWords(buildTelemetryWords(101), 101);
    wave.setSeries(series);
    gg.setSeries(series);
    friction.updateFromSeriesIndex(series, 25, { rebuildTrail: true });

    wave.render();
    friction.render();
    gg.render();

    waveGl.resetCounts();
    frictionGl.resetCounts();
    ggGl.resetCounts();
    wave.render();
    friction.render();
    gg.render();
    const baseWaveTris = waveGl.getDrawTrianglesCalls();
    const baseFrictionTris = frictionGl.getDrawTrianglesCalls();
    const baseGgTris = ggGl.getDrawTrianglesCalls();

    waveGl.resetCounts();
    frictionGl.resetCounts();
    ggGl.resetCounts();
    wave.setSuspended(true);
    friction.setSuspended(true);
    gg.setSuspended(true);

    expect(waveGl.getDrawTrianglesCalls()).toBe(baseWaveTris + 1);
    expect(frictionGl.getDrawTrianglesCalls()).toBe(baseFrictionTris + 1);
    expect(ggGl.getDrawTrianglesCalls()).toBe(baseGgTris + 1);

    wave.setSuspended(false);
    friction.setSuspended(false);
    gg.setSuspended(false);

    wave.dispose();
    friction.dispose();
    gg.dispose();
    expect(waveGl.liveBuffers.size).toBe(0);
    expect(frictionGl.liveBuffers.size).toBe(0);
    expect(ggGl.liveBuffers.size).toBe(0);
  });
});

describe('v0.11.0 M3-2: Pure time-aligned event flags (paused && |t - t_flag| < 5ms)', () => {
  it('enforces strict 5 ms tolerance, pause gate, and suspended gate without sticky flag locking', () => {
    expect(EVENT_FLAG_TIME_TOLERANCE_S).toBe(0.005);

    expect(isKeypointFlagAligned(asSimTimeSec(0.5), { paused: true, cursorTimeSec: 0.5 })).toBe(true);
    expect(isKeypointFlagAligned(asSimTimeSec(0.5), { paused: true, cursorTimeSec: 0.5049 })).toBe(true);
    expect(isKeypointFlagAligned(asSimTimeSec(0.5), { paused: true, cursorTimeSec: 0.4951 })).toBe(true);
    expect(isKeypointFlagAligned(asSimTimeSec(0.5), { paused: true, cursorTimeSec: 0.505 })).toBe(false);
    expect(isKeypointFlagAligned(asSimTimeSec(0.5), { paused: true, cursorTimeSec: 0.495 })).toBe(false);
    expect(isKeypointFlagAligned(asSimTimeSec(0.5), { paused: true, cursorTimeSec: 0.506 })).toBe(false);
    expect(isKeypointFlagAligned(asSimTimeSec(0.5), { paused: false, cursorTimeSec: 0.5 })).toBe(false);
    expect(isKeypointFlagAligned(asSimTimeSec(0.5), { paused: true, cursorTimeSec: 0.5, suspended: true })).toBe(false);
    expect(isKeypointFlagAligned(asSimTimeSec(0.5), { paused: true, cursorTimeSec: null })).toBe(false);

    expect(isKeypointFlagAligned(asSimTimeSec(1.2), { mode: 'paused', cursorTimeS: 1.202, suspended: false })).toBe(true);
    expect(isKeypointFlagAligned(asSimTimeSec(1.2), { mode: 'playing', cursorTimeS: 1.2, suspended: false })).toBe(false);
    expect(isKeypointFlagAligned(asSimTimeSec(1.2), { mode: 'paused', cursorTimeS: 1.2, suspended: true })).toBe(false);
  });

  it('drives KeypointAnchor.active purely from playback alignment and emits pure seek callback without locking state', () => {
    const seekEvents: Array<{ t: number; anchor: KeypointAnchor }> = [];
    const selectEvents: Array<{ t: number; anchor: KeypointAnchor }> = [];

    const stack = new MultiLaneOscilloscope({
      initialLanes: [{ id: 'loads', channelGroup: 'loads' }],
      onSeekFlag: (t, anchor) => seekEvents.push({ t, anchor }),
      onSelectKeypoint: (anchor, t) => selectEvents.push({ t, anchor }),
    });
    const host = createInteractiveCanvas();
    stack.mountLaneCanvas('loads', host.canvas, { attachInteraction: false });

    const words = buildTelemetryWords(201, { peakLoadIdx: 50, lockIdx: 120 });
    stack.setEpisodeTracks([
      {
        id: 'ep',
        label: 'Episode',
        telemetryF64: words,
        sampleCount: 201,
        activeExcitationDurationS: 1.0,
        totalDurationS: 2.0,
        terminationKind: 'settled',
        settlingTimeS: 0.7,
      },
    ]);
    stack.renderAll();

    const initialAnchors = stack.getLaneAnnotations('loads').anchors;
    const lockFlag = initialAnchors.find((a) => a.kind === 'first_lockup')!;
    expect(lockFlag).toBeDefined();
    expect(lockFlag.timeSec).toBeCloseTo(1.2, 6);
    expect(lockFlag.active).toBe(false);

    stack.setPlaybackPaused(true);
    expect(stack.selectKeypoint(lockFlag)).toBe(true);
    expect(seekEvents).toHaveLength(1);
    expect(selectEvents).toHaveLength(1);
    expect(seekEvents[0]!.t).toBeCloseTo(1.2, 6);
    expect(seekEvents[0]!.anchor.active).toBe(true);

    const alignedAnchors = stack.getLaneSnapshots()[0]!.annotations.anchors;
    expect(alignedAnchors.find((a) => a.kind === 'first_lockup')!.active).toBe(true);
    expect(stack.isAnchorAligned(lockFlag)).toBe(true);

    stack.syncPlaybackState({ mode: 'paused', cursorTimeS: 1.204, suspended: false });
    expect(stack.getLaneAnnotations('loads').anchors.find((a) => a.kind === 'first_lockup')!.active).toBe(true);

    stack.syncPlaybackState({ mode: 'paused', cursorTimeS: 1.206, suspended: false });
    expect(stack.getLaneAnnotations('loads').anchors.find((a) => a.kind === 'first_lockup')!.active).toBe(false);

    stack.syncPlaybackState({ mode: 'playing', cursorTimeS: 1.2, suspended: false });
    expect(stack.getLaneAnnotations('loads').anchors.find((a) => a.kind === 'first_lockup')!.active).toBe(false);

    stack.syncPlaybackState({ mode: 'paused', cursorTimeS: 1.2, suspended: true });
    expect(stack.getLaneAnnotations('loads').anchors.find((a) => a.kind === 'first_lockup')!.active).toBe(false);

    const evaluated = evaluateKeypointFlagHighlights(initialAnchors, {
      mode: 'paused',
      cursorTimeS: 1.202,
      suspended: false,
    });
    expect(evaluated.find((a) => a.kind === 'first_lockup')!.active).toBe(true);

    const directAnn = detectKeypointsAndBands(stack.getEpisodeTracks()[0]!.series, {
      channelGroupId: 'loads',
      playback: { mode: 'paused', cursorTimeS: 1.202, suspended: false },
    });
    expect(directAnn.anchors.find((a) => a.kind === 'first_lockup')!.active).toBe(true);

    stack.dispose();
  });
});

describe('v0.11.0 M3-3: Endogenous convergence ruler segmentation & termination summary annotations', () => {
  it('distinguishes [0, T_exc] from [T_exc, T] in ruler segments and displays all 7 EpisodeTerminationKind badges', () => {
    const expectedLabels: Record<EpisodeTerminationKind, string> = {
      steady_point: '稳态平衡',
      settled: '已收敛',
      stopped_and_settled: '已收敛',
      departed_cutoff: '失控终止',
      unsettled_tail_cap: '余振未收敛',
      global_time_cap: '余振未收敛',
      diverged: '数值发散',
    };

    for (const [kind, expectedZh] of Object.entries(expectedLabels) as Array<[EpisodeTerminationKind, string]>) {
      const display = getTerminationStatusDisplay(kind)!;
      expect(display).toBe(TERMINATION_STATUS_CATALOG[kind]);
      expect(display.labelZh).toBe(expectedZh);
      const badge = formatTerminationStatusBadge(kind, kind === 'settled' || kind === 'stopped_and_settled' ? 1.42 : null)!;
      expect(badge).toContain(expectedZh);
      if (kind === 'settled' || kind === 'stopped_and_settled') {
        expect(badge).toContain('1.42');
      }
    }

    const host = createInteractiveCanvas();
    const stack = new MultiLaneOscilloscope({
      initialLanes: [{ id: 'loads', channelGroup: 'loads' }],
    });
    stack.mountLaneCanvas('loads', host.canvas, { attachInteraction: false });

    const words = buildTelemetryWords(301);
    stack.setEpisodeTracks([
      {
        id: 'ep-settled-multi',
        label: 'Settled Multi-Track Aligned',
        telemetryF64: words,
        sampleCount: 301,
        activeExcitationDurationS: 1.2,
        totalDurationS: 3.0,
        terminationKind: 'settled',
        settlingTimeS: 1.25,
      },
    ]);
    host.fillTexts.length = 0;
    stack.renderAll();

    const em = stack.getLaneRenderer('loads')!.getViewportSnapshot().episodeMarkers!;
    expect(em.activeExcitationDurationS).toBeCloseTo(1.2, 6);
    expect(em.totalDurationS).toBeCloseTo(3.0, 6);
    expect(em.hasDecayTail).toBe(true);
    expect(em.decayTailDurationS).toBeCloseTo(1.8, 6);
    expect(em.activeSpanStartX).not.toBeNull();
    expect(em.activeSpanEndX).not.toBeNull();
    expect(em.decayTailStartX).toBeCloseTo(em.activeSpanEndX!, 5);
    expect(em.decayTailEndX!).toBeGreaterThan(em.decayTailStartX!);
    expect(em.rulerSegments.map((s) => s.kind)).toEqual(['active_excitation', 'decay_tail']);
    expect(em.rulerSegments[0]!.startTimeSec).toBe(0);
    expect(em.rulerSegments[0]!.endTimeSec).toBeCloseTo(1.2, 6);
    expect(em.rulerSegments[1]!.startTimeSec).toBeCloseTo(1.2, 6);
    expect(em.rulerSegments[1]!.endTimeSec).toBeCloseTo(3.0, 6);
    expect(em.settlingTimeS).toBeCloseTo(1.25, 6);
    expect(em.settlingMarkerTimeS).toBeCloseTo(2.45, 6);
    expect(em.settlingNormX).toBeCloseTo(2.45 / 3.0, 5);
    expect(em.settlingScreenX).not.toBeNull();
    expect(em.settlingScreenX!).toBeGreaterThan(em.activeDividerScreenX!);
    expect(em.terminationKind).toBe('settled');
    expect(em.terminationBadge).toBe('已收敛 · t_settle 1.25s');
    expect(host.fillTexts).toContain('已收敛 · t_settle 1.25s');

    const summary = stack.getFocusedTrackSummary()!;
    expect(summary.activeExcitationDurationS).toBeCloseTo(1.2, 6);
    expect(summary.decayTailDurationS).toBeCloseTo(1.8, 6);
    expect(summary.settlingTimeS).toBeCloseTo(1.25, 6);
    expect(summary.terminationKind).toBe('settled');
    expect(summary.terminationStatus?.labelZh).toBe('已收敛');
    expect(summary.terminationBadge).toBe('已收敛 · t_settle 1.25s');

    const fasterSeries = OscilloscopeSeries.fromFlatWords(words, 301, {
      activeExcitationDurationS: 1.2,
      totalDurationS: 3.0,
      terminationKind: 'settled',
      settlingTimeS: 0.75,
    });
    const fasterSummary = computeSeriesSummary(fasterSeries)!;
    const delta = computeSummaryDelta(summary, fasterSummary);
    expect(delta.settlingTimeS).toBeCloseTo(-0.5, 6);
    expect(isSummaryDeltaBetter('settlingTimeS', delta.settlingTimeS)).toBe(true);

    const shortTailWords = buildTelemetryWords(246);
    stack.setEpisodeTracks([
      {
        id: 'ep-short-decay',
        label: 'Settled Short Decay',
        telemetryF64: shortTailWords,
        sampleCount: 246,
        activeExcitationDurationS: 2.0,
        totalDurationS: 2.45,
        terminationKind: 'settled',
        settlingTimeS: 0.45,
      },
    ]);
    host.fillTexts.length = 0;
    stack.renderAll();

    const emShort = stack.getLaneRenderer('loads')!.getViewportSnapshot().episodeMarkers!;
    expect(emShort.activeExcitationDurationS).toBeCloseTo(2.0, 6);
    expect(emShort.settlingTimeS).toBeCloseTo(0.45, 6);
    expect(emShort.settlingMarkerTimeS).toBeCloseTo(2.45, 6);
    expect(emShort.settlingNormX).toBeCloseTo(1.0, 5);
    expect(emShort.settlingScreenX!).toBeGreaterThan(emShort.activeDividerScreenX!);
    expect(emShort.terminationBadge).toBe('已收敛 · t_settle 0.45s');
    expect(host.fillTexts).toContain('已收敛 · t_settle 0.45s');

    stack.setEpisodeTracks([
      {
        id: 'ep-unsettled',
        label: 'Unsettled Tail Cap',
        telemetryF64: words,
        sampleCount: 301,
        activeExcitationDurationS: 1.0,
        totalDurationS: 3.0,
        terminationKind: 'unsettled_tail_cap',
        settlingTimeS: null,
      },
    ]);
    host.fillTexts.length = 0;
    stack.renderAll();
    const emUnsettled = stack.getLaneRenderer('loads')!.getViewportSnapshot().episodeMarkers!;
    expect(emUnsettled.terminationKind).toBe('unsettled_tail_cap');
    expect(emUnsettled.terminationBadge).toBe('余振未收敛');
    expect(emUnsettled.settlingTimeS).toBeNull();
    expect(emUnsettled.settlingScreenX).toBeNull();
    expect(host.fillTexts).toContain('余振未收敛');
    expect(stack.getFocusedTrackSummary()!.terminationBadge).toBe('余振未收敛');

    stack.setEpisodeTracks([
      {
        id: 'ep-departed',
        label: 'Departed Cutoff',
        telemetryF64: words,
        sampleCount: 301,
        activeExcitationDurationS: 1.5,
        totalDurationS: 3.0,
        terminationKind: 'departed_cutoff',
        settlingTimeS: null,
      },
    ]);
    host.fillTexts.length = 0;
    stack.renderAll();
    expect(stack.getLaneRenderer('loads')!.getViewportSnapshot().episodeMarkers!.terminationBadge).toBe('失控终止');
    expect(host.fillTexts).toContain('失控终止');

    stack.dispose();
  });
});

describe('v0.11.0 M3-4: CarpetSweep canonical SetupV1 axis catalog, formatting, and settlingTimeS metric', () => {
  it('covers 100% of @fs01/protocol NUMERIC_SETUP_PATHS and formats canonical SetupV1 axes and settlingTimeS', () => {
    expect(CARPET_SWEEP_AXIS_PATHS).toEqual(NUMERIC_SETUP_PATHS);
    expect(CARPET_SWEEP_AXES).toHaveLength(NUMERIC_SETUP_PATHS.length);

    for (const path of NUMERIC_SETUP_PATHS) {
      const def = getCarpetSweepAxisDef(path);
      expect(def).not.toBeNull();
      expect(def).toBe(CARPET_SWEEP_AXIS_CATALOG[path]);
      expect(def!.label.length).toBeGreaterThan(0);
      expect(def!.unit.length).toBeGreaterThan(0);
    }

    expect(getCarpetSweepAxisDef('setup.wheelRateF')).toBeNull();
    expect(getCarpetSweepAxisDef('setup.rideHeightF')).toBeNull();
    expect(getCarpetSweepAxisDef('setup.arbFront')).toBeNull();

    expect(formatCarpetAxisValue('setup.torsionRateF', 1453.94)).toBe('1454 N·m/rad');
    expect(formatCarpetAxisValue('setup.damperRateR', 17963.4)).toBe('17963 N·s/m');
    expect(formatCarpetAxisValue('setup.rodLengthDeltaMmF', -1.25)).toBe('-1.25 mm');
    expect(formatCarpetAxisValue('setup.camberShimDegR', -0.5)).toBe('-0.50 °');
    expect(formatCarpetAxisValue('setup.brakeBias', 56.5)).toBe('56.5 %');
    expect(formatCarpetAxisValue('setup.torsionRateF', Number.NaN)).toBe('—');

    expect(CARPET_METRIC_IDS).toContain('settlingTimeS');
    expect(CARPET_METRIC_CATALOG.settlingTimeS.unit).toBe('s');
    expect(CARPET_METRIC_CATALOG.settlingTimeS.lowerIsBetter).toBe(true);

    const host = createInteractiveCanvas({ width: 520, height: 360 });
    const renderer = new CarpetPlotRenderer(host.canvas);
    const defaultVp = renderer.getViewportSnapshot();
    expect(defaultVp.xAxis.path).toBe('setup.torsionRateF');
    expect(defaultVp.xAxis.unit).toBe('N·m/rad');
    expect(defaultVp.yAxis.path).toBe('setup.torsionRateR');
    expect(defaultVp.yAxis.unit).toBe('N·m/rad');

    const result: SweepResult = {
      runId: 'sweep-v11',
      status: 'completed',
      axes: [
        { path: 'setup.damperRateF', start: 1800, end: 3200, count: 2, values: [1800, 3200] },
        { path: 'setup.rodLengthDeltaMmR', start: -2.0, end: 2.0, count: 2, values: [-2.0, 2.0] },
      ],
      metrics: [
        { metric: 'settlingTimeS', values: new Float64Array([1.85, 1.32, 2.15, 1.48]) },
      ],
      cellStatus: new Uint16Array([0, 0, 0, 0]),
      cellOutcome: new Uint8Array([0, 0, 0, 0]),
      cellTrim: [],
      inputHash: 'a'.repeat(64),
      sweepRequestHash: 'b'.repeat(64),
      stepHz: 1000,
      seed: 42,
      completedCount: 4,
      error: null,
    };

    renderer.applySweepResult(result, 'settlingTimeS');
    renderer.render();
    const vp = renderer.getViewportSnapshot();
    expect(vp.xAxis.path).toBe('setup.damperRateF');
    expect(vp.xAxis.label).toBe('前减振阻尼');
    expect(vp.xAxis.unit).toBe('N·s/m');
    expect(vp.yAxis.path).toBe('setup.rodLengthDeltaMmR');
    expect(vp.yAxis.label).toBe('后推拉杆螺套微调');
    expect(vp.yAxis.unit).toBe('mm');
    expect(vp.metricId).toBe('settlingTimeS');
    expect(vp.valueMin).toBeCloseTo(1.32, 6);
    expect(vp.valueMax).toBeCloseTo(2.15, 6);

    renderer.dispose();
  });
});
