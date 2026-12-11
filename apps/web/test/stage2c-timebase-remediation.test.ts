import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Plugin } from 'vite';
import solidPlugin from 'vite-plugin-solid';
import { OscilloscopeSeries } from '@fs01/oscilloscope';
import {
  CORE_FRAME_OFFSETS,
  DEFAULT_GRAPHICS_SETTINGS,
  FRAME_PAIR_WORD_COUNT,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  asAlignedViewTimeSec,
  asSimTimeSec,
  compileTrackGeometrySnapshot,
  createDefaultCameraPoseSnapshot,
  createDefaultPhysicsInputV1,
  createDefaultSceneOverlays,
  type AlignedViewTimeSec,
  type EpisodeBundleV2,
  type EpisodeSolveRequest,
  type SimTimeSec,
} from '@fs01/protocol';
import { encodeTelemetrySampleFlags } from '../../../packages/protocol/src/telemetry-ring';
import type { RendererEngine } from '@fs01/renderer';
import { createWorkstationStore } from '../src/app/composition/workstation';
import type { PlaybackMachine } from '../src/domain/machines/playback-machine';
import type { StorageLike } from '../src/domain/persistence/storage';
import type { EpisodeSolverHost } from '../src/domain/ports/episode-solver';
import type { KeypointFlagSnapshot } from '../src/domain/ports/viewport';
import {
  BUILTIN_VEHICLE_PRESETS,
  reconcileDepartureKeypoints,
  type OscilloscopeStackController,
  type PlaybackController,
} from '../src/domain/workstation';

class MemoryStorage implements StorageLike {
  readonly data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

type IsAssignable<From, To> = [From] extends [To] ? true : false;
type AssertTrue<T extends true> = T;
type AssertFalse<T extends false> = T;

const WEB_TIMEBASE_TYPE_CHECKS: readonly [
  AssertTrue<IsAssignable<KeypointFlagSnapshot['simTimeSec'], SimTimeSec>>,
  AssertTrue<IsAssignable<KeypointFlagSnapshot['timeSec'], AlignedViewTimeSec>>,
  AssertTrue<IsAssignable<KeypointFlagSnapshot['simTimeSec'], Parameters<PlaybackController['seekAndPause']>[0]>>,
  AssertFalse<IsAssignable<KeypointFlagSnapshot['timeSec'], Parameters<PlaybackController['seekAndPause']>[0]>>,
  AssertTrue<IsAssignable<KeypointFlagSnapshot['simTimeSec'], Parameters<PlaybackController['seekTime']>[0]>>,
  AssertFalse<IsAssignable<KeypointFlagSnapshot['timeSec'], Parameters<PlaybackController['seekTime']>[0]>>,
  AssertTrue<IsAssignable<KeypointFlagSnapshot['simTimeSec'], Parameters<PlaybackController['isFlagAligned']>[0]>>,
  AssertFalse<IsAssignable<KeypointFlagSnapshot['timeSec'], Parameters<PlaybackController['isFlagAligned']>[0]>>,
  AssertTrue<IsAssignable<KeypointFlagSnapshot['simTimeSec'], Parameters<PlaybackMachine['seekAndPause']>[0]>>,
  AssertFalse<IsAssignable<KeypointFlagSnapshot['timeSec'], Parameters<PlaybackMachine['seekAndPause']>[0]>>,
  AssertTrue<IsAssignable<KeypointFlagSnapshot['simTimeSec'], Parameters<OscilloscopeStackController['jumpToFlag']>[0]>>,
  AssertFalse<IsAssignable<KeypointFlagSnapshot['timeSec'], Parameters<OscilloscopeStackController['jumpToFlag']>[0]>>,
] = [true, true, true, false, true, false, true, false, true, false, true, false];

const O = TELEMETRY_SAMPLE_V6_OFFSETS;
const STRIDE = TELEMETRY_SAMPLE_V6_WORD_COUNT;

function buildTrackBundle(
  request: EpisodeSolveRequest,
  trackTriggerByIndex: readonly number[],
  departureSampleByIndex?: readonly (number | null)[],
): EpisodeBundleV2 {
  const sampleHz = 100;
  const sampleCount = 301;
  const durationS = 3.0;
  const defaultInput = createDefaultPhysicsInputV1();
  const trackSpecs = request.tracks.length > 0
    ? request.tracks
    : [{ id: 'primary', label: 'Primary', vehicle: defaultInput.vehicle, setup: defaultInput.setup }];

  const tracks = trackSpecs.map((spec, trackIdx) => {
    const triggerIdx = trackTriggerByIndex[trackIdx] ?? 100;
    const departureIdx = departureSampleByIndex?.[trackIdx] ?? null;
    const framesF64 = new Float64Array(sampleCount * FRAME_PAIR_WORD_COUNT);
    const telemetryF64 = new Float64Array(sampleCount * STRIDE);
    for (let i = 0; i < sampleCount; i += 1) {
      const fBase = i * FRAME_PAIR_WORD_COUNT;
      framesF64[fBase + CORE_FRAME_OFFSETS.frame_seq] = i + 1;
      framesF64[fBase + CORE_FRAME_OFFSETS.sim_time] = i / sampleHz;
      framesF64[fBase + CORE_FRAME_OFFSETS.body_quat] = 1;
      const tBase = i * STRIDE;
      telemetryF64[tBase + O.sample_seq] = i + 1;
      telemetryF64[tBase + O.t] = i / sampleHz;
      telemetryF64[tBase + O.flags] = encodeTelemetrySampleFlags({
        bottomed: false,
        lifted: false,
        excitationActive: i >= triggerIdx,
        lockWheel: departureIdx !== null && i === departureIdx ? 'FL' : null,
        departureKind: departureIdx !== null && i === departureIdx ? 'wheel_lockup' : 'none',
      });
      telemetryF64[tBase + O.rh_f_mm] = i === 180 ? 4 : 28;
      telemetryF64[tBase + O.rh_r_mm] = 32;
      telemetryF64[tBase + O.speed_kph] = 180;
      for (let c = 0; c < 4; c += 1) {
        telemetryF64[tBase + O.loads + c] = 1600 + (i === 180 ? 1200 : 0);
        telemetryF64[tBase + O.rem_gap_mm + c] = 20;
        telemetryF64[tBase + O.tire_fmax + c] = 2200;
        telemetryF64[tBase + O.tire_usage + c] = 0.35;
      }
    }
    const trackInput = {
      vehicle: spec.vehicle,
      setup: spec.setup,
      boundary: request.boundary,
      excitation: request.excitation,
    };
    return {
      id: spec.id,
      label: spec.label,
      sampleCount,
      totalDurationS: durationS,
      activeExcitationDurationS: 2.0,
      settlingTimeS: 0.4,
      terminationKind: departureIdx !== null ? ('departed_cutoff' as const) : ('settled' as const),
      truncatedDistanceM: null,
      divergedAtSample: null,
      failureReason: null,
      geometrySnapshot: compileTrackGeometrySnapshot(trackInput, { includeInputSnapshot: true }),
      staticFeatures: null,
      summary: null,
      framesF64,
      telemetryF64,
    };
  });

  return {
    version: 2,
    episodeEpoch: request.episodeEpoch,
    mode: 'dynamic',
    sourceKind: 'live-experiment',
    sampleHz,
    stepHz: 500,
    frameStride: 174,
    telemetryStride: 84,
    buffer: new ArrayBuffer(64),
    byteOffset: 0,
    byteLength: 64,
    tracks,
  };
}

function createFakeHost(
  triggerByTrack: readonly number[],
  departureByTrack?: readonly (number | null)[],
): EpisodeSolverHost {
  return {
    backendKind: 'custom',
    evaluateFeasibilitySync: () => ({ feasible: true, violations: [], slices: [], evalDurationMs: 0.1 }),
    solve: async (req) => ({
      episodeEpoch: req.episodeEpoch,
      cancelled: false,
      status: 'ready',
      bundle: buildTrackBundle(req, triggerByTrack, departureByTrack),
    }),
    cancel: async (episodeEpoch) => ({ episodeEpoch, cancelled: true }),
    decodeReplay: async () => {
      throw new Error('not used');
    },
    exportReplay: async () => {
      throw new Error('not used');
    },
    dispose: async () => {},
  };
}

describe('Stage 2C Web branded timebases, G-P1-01, G-P1-05 & G-P1-08', () => {
  const stores: Array<ReturnType<typeof createWorkstationStore>> = [];

  afterEach(async () => {
    while (stores.length > 0) {
      await stores.pop()!.dispose();
    }
  });

  it('enforces compile-time SimTimeSec vs AlignedViewTimeSec contracts across web ports and machines', () => {
    expect(WEB_TIMEBASE_TYPE_CHECKS).toHaveLength(12);
    const flags = reconcileDepartureKeypoints(
      [],
      {
        kind: 'wheel_lockup',
        triggerTimeS: 1.8,
        triggerDistanceM: 42.5,
        wheel: 'FL',
        reason: 'FL 制动抱死',
        detail: 't=1.80s',
      },
      301,
      100,
      {
        alignToExcitationTrigger: true,
        excitationStartTimeS: 1.0,
        isFlagAligned: (simTime) => Math.abs(simTime - 1.8) < 0.005,
      },
    );
    expect(flags).toHaveLength(1);
    expect(flags[0]!.simTimeSec).toBeCloseTo(1.8, 9);
    expect(flags[0]!.timeSec).toBeCloseTo(0.8, 9);
    expect(flags[0]!.active).toBe(true);
  });

  it('G-P1-01: aligns keypoint flag highlights and seeks by simTimeSec under t=0 trigger alignment', async () => {
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: createFakeHost([100], [180]),
      autoStart: false,
    });
    stores.push(store);

    await store.boot();
    const res = store.physics.commitInput(createDefaultPhysicsInputV1());
    await res.solvePromise;

    store.oscilloscopeStack.setAlignToTrigger(true);
    const depFlag = store.oscilloscopeStack.keypoints().find((f) => f.kind === 'departure')!;
    expect(depFlag).toBeDefined();
    expect(depFlag.simTimeSec).toBeCloseTo(1.8, 6);
    expect(depFlag.timeSec).toBeCloseTo(0.8, 6);

    store.playback.seekAndPause(asSimTimeSec(0.8));
    expect(store.playback.isFlagAligned(depFlag.simTimeSec)).toBe(false);
    const atAlignedOffset = store.oscilloscopeStack.keypoints().find((f) => f.kind === 'departure')!;
    expect(atAlignedOffset.active).toBe(false);

    store.playback.seekAndPause(depFlag.simTimeSec);
    expect(store.playback.cursorTimeS()).toBeCloseTo(1.8, 6);
    expect(store.playback.isFlagAligned(depFlag.simTimeSec)).toBe(true);
    const atSimTime = store.oscilloscopeStack.keypoints().find((f) => f.kind === 'departure')!;
    expect(atSimTime.active).toBe(true);
  });

  it('G-P1-05: switching focus track under t=0 trigger alignment keeps view time steady and advances cursor to target simTimeSec', async () => {
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: createFakeHost([100, 200]),
      autoStart: false,
    });
    stores.push(store);

    await store.boot();
    const p0 = BUILTIN_VEHICLE_PRESETS[0]!.id;
    const p1 = BUILTIN_VEHICLE_PRESETS[1]!.id;
    store.oscilloscopeStack.setComparePresetIds([p0, p1]);
    await vi.waitFor(() => {
      expect(store.physics.tracks().length).toBe(2);
    });

    store.oscilloscopeStack.setAlignToTrigger(true);
    store.playback.setFocusTrack(p0);
    store.playback.seekAndPause(asSimTimeSec(1.5));
    expect(store.playback.cursorTimeS()).toBeCloseTo(1.5, 6);

    store.playback.setFocusTrack(p1);
    expect(store.playback.focusTrackId()).toBe(p1);
    expect(store.playback.cursorTimeS()).toBeCloseTo(2.5, 6);
    const readout = store.oscilloscopeStack.multiTrackReadout();
    expect(readout).not.toBeNull();
    expect(readout!.timeSec).toBeCloseTo(0.5, 6);
    expect(readout!.simTimeSec).toBeCloseTo(2.5, 6);
  });

  it('G-P1-08: exiting compare mode automatically resets deltaMode.enabled to false when no baselineA is pinned', async () => {
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: createFakeHost([100, 100]),
      autoStart: false,
    });
    stores.push(store);

    await store.boot();
    const p0 = BUILTIN_VEHICLE_PRESETS[0]!.id;
    const p1 = BUILTIN_VEHICLE_PRESETS[1]!.id;
    store.oscilloscopeStack.setComparePresetIds([p0, p1]);
    await vi.waitFor(() => {
      expect(store.physics.tracks().length).toBe(2);
    });

    store.oscilloscopeStack.setDeltaMode(true);
    expect(store.oscilloscopeStack.deltaMode().enabled).toBe(true);

    store.oscilloscopeStack.clearPresetCompare();
    expect(store.oscilloscopeStack.deltaMode().enabled).toBe(false);

    await vi.waitFor(() => {
      expect(store.physics.tracks().length).toBe(1);
    });
    expect(store.oscilloscopeStack.deltaMode().enabled).toBe(false);

    store.oscilloscopeStack.pinBaselineA('Pinned A');
    store.oscilloscopeStack.setDeltaMode(true);
    expect(store.oscilloscopeStack.deltaMode().enabled).toBe(true);

    store.oscilloscopeStack.clearBaselineA();
    expect(store.oscilloscopeStack.deltaMode().enabled).toBe(false);
  });

  it('G-P1-01 UI contract: RightOscilloscopeColumn and TopInstrumentBar seek and highlight by flag.simTimeSec', async () => {
    const { readFileSync } = await import('node:fs');
    const rightSrc = readFileSync(
      new URL('../src/ui/components/RightOscilloscopeColumn.tsx', import.meta.url),
      'utf8',
    );
    const topSrc = readFileSync(
      new URL('../src/ui/components/TopInstrumentBar.tsx', import.meta.url),
      'utf8',
    );
    expect(rightSrc).toContain('playback.isFlagAligned(flag.simTimeSec)');
    expect(rightSrc).toContain('playback.seekAndPause(flag.simTimeSec)');
    expect(rightSrc).not.toContain('playback.isFlagAligned(flag.timeSec)');
    expect(rightSrc).not.toContain('playback.seekAndPause(flag.timeSec)');
    expect(topSrc).toContain('playback.seekAndPause(flag.simTimeSec)');
    expect(topSrc).not.toContain('playback.seekAndPause(flag.timeSec)');
    const unused = asAlignedViewTimeSec(0.25);
    expect(unused).toBe(0.25);
  });

  it('updates keypoints active on keypoint alignment flip, preserves keypoints() reference on steady cursor ticks, and avoids re-running detectKeypointsAndBands', async () => {
    let nextRafId = 1;
    const rafQueue = new Map<number, (nowMs: number) => void>();
    vi.stubGlobal('requestAnimationFrame', (cb: (nowMs: number) => void) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafQueue.delete(id);
    });

    const stepRaf = (nowMs: number) => {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) {
        cb(nowMs);
      }
    };

    const mockRenderer = {
      cameraController: { setDragging: vi.fn(), orbitBy: vi.fn(), panBy: vi.fn(), zoomAt: vi.fn() },
      getActiveBackend: () => 'webgpu' as const,
      setRenderBackend: vi.fn(async () => 'webgpu' as const),
      driveToAnchor: vi.fn(),
      setCameraProjection: vi.fn(),
      resolveCameraAnchorPose: vi.fn(() => createDefaultCameraPoseSnapshot().current),
      getCameraPoseSnapshot: vi.fn(() => createDefaultCameraPoseSnapshot()),
      onCameraPoseChange: vi.fn(() => () => {}),
      resetCamera: vi.fn(),
      setSceneOverlays: vi.fn(() => createDefaultSceneOverlays()),
      setDisplayPreferences: vi.fn(),
      setTrackGeometry: vi.fn(),
      hoverSubsystem: vi.fn(() => null),
      pickSubsystem: vi.fn(() => null),
      getPickingStats: vi.fn(() => ({ obbCount: 17, subsystemCount: 11, raycasterCalls: 0 })),
      getGraphicsTelemetry: vi.fn(() => ({
        backend: 'webgpu' as const,
        adapterName: 'Test GPU',
        adapterVendor: 'test',
        adapterArchitecture: 'test',
        maxTextureDimension2D: 8192,
        effectiveRenderWidth: 800,
        effectiveRenderHeight: 500,
        effectiveRenderScalePct: DEFAULT_GRAPHICS_SETTINGS.renderScalePct,
        clampedByHardwareLimit: false,
        shadowResolution: DEFAULT_GRAPHICS_SETTINGS.shadowResolution,
        geometryTier: DEFAULT_GRAPHICS_SETTINGS.geometryTier,
        antiAliasing: DEFAULT_GRAPHICS_SETTINGS.antiAliasing,
        gtaoTier: DEFAULT_GRAPHICS_SETTINGS.gtaoTier,
        bloomIntensity: DEFAULT_GRAPHICS_SETTINGS.bloomIntensity,
        fpsCap: DEFAULT_GRAPHICS_SETTINGS.fpsCap,
        targetFrameIntervalMs: 0,
        fps: 60,
        cpuFrameMs: 1,
        gpuFrameMs: 1,
      })),
      renderFrame: vi.fn(),
      resize: vi.fn(),
      getCanvas: vi.fn(() => null),
      dispose: vi.fn(),
    } as unknown as RendererEngine;

    const fakeContainer = {
      clientWidth: 800,
      clientHeight: 500,
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 500, width: 800, height: 500, x: 0, y: 0 }),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      setPointerCapture: () => undefined,
      releasePointerCapture: () => undefined,
      hasPointerCapture: () => false,
      style: {},
    } as unknown as HTMLElement;

    const tracePlotSpy = vi.spyOn(OscilloscopeSeries.prototype, 'getTracePlotValueAt');

    try {
      const store = createWorkstationStore({
        storage: new MemoryStorage(),
        episodeSolver: createFakeHost([100], [180]),
        rendererFactory: async () => mockRenderer,
        autoStart: false,
      });
      stores.push(store);

      await store.boot();
      await store.viewport.mountViewport(fakeContainer);

      const initialKeypoints = store.oscilloscopeStack.keypoints();
      const depIdx = initialKeypoints.findIndex((kp) => kp.kind === 'departure');
      expect(depIdx).toBeGreaterThanOrEqual(0);
      const depSimTime = initialKeypoints[depIdx]!.simTimeSec;

      tracePlotSpy.mockClear();

      store.playback.seekAndPause(depSimTime);
      expect(store.oscilloscopeStack.keypoints()[depIdx]!.active).toBe(true);
      expect(tracePlotSpy).toHaveBeenCalledTimes(0);

      store.playback.seekTime(asSimTimeSec(1.72));
      expect(store.oscilloscopeStack.keypoints()[depIdx]!.active).toBe(false);
      expect(tracePlotSpy).toHaveBeenCalledTimes(0);

      stepRaf(980);
      store.playback.play();
      const kpRefDuringPlay = store.oscilloscopeStack.keypoints();
      stepRaf(1000);
      stepRaf(1020);
      stepRaf(1040);
      stepRaf(1060);

      expect(store.playback.cursorTimeS()).toBeCloseTo(1.8, 4);
      expect(store.oscilloscopeStack.keypoints()).toBe(kpRefDuringPlay);
      expect(tracePlotSpy).toHaveBeenCalledTimes(0);

      store.playback.pause();
      const kpRefOnAlignedPause = store.oscilloscopeStack.keypoints();
      expect(kpRefOnAlignedPause).not.toBe(kpRefDuringPlay);
      expect(kpRefOnAlignedPause[depIdx]!.active).toBe(true);
      expect(tracePlotSpy).toHaveBeenCalledTimes(0);

      store.playback.step(2);
      const kpRefAfterUnalign = store.oscilloscopeStack.keypoints();
      expect(kpRefAfterUnalign).not.toBe(kpRefOnAlignedPause);
      expect(kpRefAfterUnalign[depIdx]!.active).toBe(false);

      store.playback.step(1);
      expect(store.oscilloscopeStack.keypoints()).toBe(kpRefAfterUnalign);
      expect(tracePlotSpy).toHaveBeenCalledTimes(0);
    } finally {
      tracePlotSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('preserves DOM element identity inside .lane-readouts, .osc-flags-list, #ssSummary, and .ttb-scrubber-track ticks across playback cursor ticks', async () => {
    const HERE = dirname(fileURLToPath(import.meta.url));
    const WEB_ROOT = resolve(HERE, '..');
    const VIRTUAL_RENDERER_ID = '\0fs01-test-universal-renderer';

    const virtualRendererSource = `
      import { createRenderer } from 'solid-js/universal';

      function makeElement(tag) {
        const node = {
          nodeType: 1,
          tag,
          props: {},
          style: {},
          className: '',
          width: 400,
          height: 180,
          clientWidth: 400,
          clientHeight: 180,
          parent: null,
          children: [],
          getContext() { return null; },
          addEventListener() {},
          removeEventListener() {},
          setPointerCapture() {},
          releasePointerCapture() {},
          hasPointerCapture() { return false; },
          getBoundingClientRect() {
            return { left: 0, top: 0, right: 400, bottom: 180, width: 400, height: 180, x: 0, y: 0 };
          },
          setAttribute(k, v) { node.props[k] = v; },
        };
        return node;
      }

      const renderer = createRenderer({
        createElement(tag) {
          return makeElement(tag);
        },
        createTextNode(value) {
          return { nodeType: 3, text: String(value), parent: null, children: [] };
        },
        replaceText(textNode, value) {
          textNode.text = String(value);
        },
        isTextNode(node) {
          return Boolean(node && node.nodeType === 3);
        },
        setProperty(node, name, value) {
          if (name === 'class') {
            node.className = value == null ? '' : String(value);
          }
          node.props[name] = value;
        },
        insertNode(parent, node, anchor) {
          if (node.parent && node.parent !== parent) {
            const oldIdx = node.parent.children.indexOf(node);
            if (oldIdx >= 0) node.parent.children.splice(oldIdx, 1);
          } else if (node.parent === parent) {
            const curIdx = parent.children.indexOf(node);
            if (curIdx >= 0) parent.children.splice(curIdx, 1);
          }
          node.parent = parent;
          if (anchor) {
            const idx = parent.children.indexOf(anchor);
            if (idx >= 0) {
              parent.children.splice(idx, 0, node);
              return;
            }
          }
          parent.children.push(node);
        },
        removeNode(parent, node) {
          const idx = parent.children.indexOf(node);
          if (idx >= 0) parent.children.splice(idx, 1);
          if (node.parent === parent) node.parent = null;
        },
        getParentNode(node) {
          return node ? node.parent : null;
        },
        getFirstChild(node) {
          return node && node.children.length > 0 ? node.children[0] : null;
        },
        getNextSibling(node) {
          if (!node || !node.parent) return null;
          const idx = node.parent.children.indexOf(node);
          return idx >= 0 && idx + 1 < node.parent.children.length ? node.parent.children[idx + 1] : null;
        },
      });

      export const {
        render,
        effect,
        memo,
        createComponent,
        createElement,
        createTextNode,
        insertNode,
        insert,
        spread,
        setProp,
        mergeProps,
        use,
      } = renderer;
    `;

    const virtualPlugin: Plugin = {
      name: 'fs01-test-universal-renderer',
      resolveId(id) {
        if (id === 'fs01-test-universal-renderer' || id === VIRTUAL_RENDERER_ID) {
          return VIRTUAL_RENDERER_ID;
        }
        return null;
      },
      load(id) {
        if (id === VIRTUAL_RENDERER_ID) {
          return virtualRendererSource;
        }
        return null;
      },
    };

    const server = await createServer({
      root: WEB_ROOT,
      configFile: false,
      logLevel: 'silent',
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
      resolve: {
        conditions: ['development', 'browser'],
      },
      ssr: {
        noExternal: ['solid-js', 'solid-js/universal'],
        resolve: {
          conditions: ['development', 'browser'],
          externalConditions: ['development', 'browser'],
        },
      },
      plugins: [
        virtualPlugin,
        solidPlugin({
          hot: false,
          solid: {
            generate: 'universal',
            moduleName: 'fs01-test-universal-renderer',
          },
        }),
      ],
    });

    interface TreeNode {
      readonly nodeType: number;
      readonly tag?: string;
      readonly text?: string;
      readonly props?: Record<string, unknown>;
      readonly children: TreeNode[];
    }

    const hasClass = (node: TreeNode, cls: string): boolean => {
      const raw = String(node.props?.class ?? '');
      return raw.split(/\s+/).includes(cls);
    };

    const findAll = (root: TreeNode, pred: (n: TreeNode) => boolean, out: TreeNode[] = []): TreeNode[] => {
      if (nodeIsElement(root) && pred(root)) out.push(root);
      for (const child of root.children) {
        findAll(child, pred, out);
      }
      return out;
    };

    const nodeIsElement = (n: TreeNode): boolean => n.nodeType === 1;

    const textOf = (n: TreeNode): string => {
      if (n.nodeType === 3) return n.text ?? '';
      return n.children.map(textOf).join('');
    };

    let disposeRender: (() => void) | null = null;
    let storeInServer: ReturnType<typeof createWorkstationStore> | null = null;

    try {
      const rendererMod = (await server.ssrLoadModule(VIRTUAL_RENDERER_ID)) as {
        render: (code: () => unknown, root: TreeNode) => () => void;
        createElement: (tag: string) => TreeNode;
        createComponent: (comp: unknown, props: Record<string, unknown>) => unknown;
      };
      const wsMod = (await server.ssrLoadModule('/src/app/composition/workstation.ts')) as {
        createWorkstationStore: typeof createWorkstationStore;
      };
      const domainMod = (await server.ssrLoadModule('/src/domain/workstation/index.ts')) as {
        WorkstationContext: { Provider: unknown };
      };
      const rightMod = (await server.ssrLoadModule('/src/ui/components/RightOscilloscopeColumn.tsx')) as {
        RightOscilloscopeColumn: unknown;
      };
      const ttbMod = (await server.ssrLoadModule('/src/ui/components/TimelineTransportBar.tsx')) as {
        TimelineTransportBar: unknown;
      };

      const dynamicVaryingHost: EpisodeSolverHost = {
        backendKind: 'custom',
        evaluateFeasibilitySync: () => ({ feasible: true, violations: [], slices: [], evalDurationMs: 0.1 }),
        solve: async (req) => {
          const bundle = buildTrackBundle(req, [100], [180]);
          const track = bundle.tracks[0]!;
          for (let i = 0; i < track.sampleCount; i += 1) {
            const tBase = i * STRIDE;
            track.telemetryF64[tBase + O.speed_kph] = 160 + i * 0.25;
            for (let c = 0; c < 4; c += 1) {
              track.telemetryF64[tBase + O.loads + c] = 1500 + i * 3 + c * 25 + (i === 180 ? 1200 : 0);
              track.telemetryF64[tBase + O.tire_usage + c] = 0.2 + ((i % 50) / 100) + c * 0.03;
            }
          }
          return {
            episodeEpoch: req.episodeEpoch,
            cancelled: false,
            status: 'ready',
            bundle,
          };
        },
        cancel: async (episodeEpoch) => ({ episodeEpoch, cancelled: true }),
        decodeReplay: async () => {
          throw new Error('not used');
        },
        exportReplay: async () => {
          throw new Error('not used');
        },
        dispose: async () => {},
      };

      storeInServer = wsMod.createWorkstationStore({
        storage: new MemoryStorage(),
        episodeSolver: dynamicVaryingHost,
        autoStart: false,
      });

      await storeInServer.boot();
      const rootNode = rendererMod.createElement('div');
      disposeRender = rendererMod.render(
        () =>
          rendererMod.createComponent(domainMod.WorkstationContext.Provider, {
            value: storeInServer,
            get children() {
              return [
                rendererMod.createComponent(rightMod.RightOscilloscopeColumn, {}),
                rendererMod.createComponent(ttbMod.TimelineTransportBar, {}),
              ];
            },
          }),
        rootNode,
      );

      const firstLaneReadouts = findAll(rootNode, (n) => hasClass(n, 'lane-readouts'))[0]!;
      const flagsList = findAll(rootNode, (n) => hasClass(n, 'osc-flags-list'))[0]!;
      const ssSummary = findAll(rootNode, (n) => n.props?.id === 'ssSummary')[0]!;
      const scrubberTrack = findAll(rootNode, (n) => hasClass(n, 'ttb-scrubber-track'))[0]!;

      const readoutNodesBefore = findAll(firstLaneReadouts, (n) => hasClass(n, 'ch-val'));
      const flagNodesBefore = findAll(flagsList, (n) => hasClass(n, 'osc-flag-pill'));
      const ssCornerNodesBefore = ssSummary.children.filter((n) => n.nodeType === 1 && n.tag === 'span');
      const tickNodesBefore = findAll(scrubberTrack, (n) => hasClass(n, 'ttb-tick'));

      expect(readoutNodesBefore.length).toBe(4);
      expect(flagNodesBefore.length).toBeGreaterThan(0);
      expect(ssCornerNodesBefore.length).toBe(4);
      expect(tickNodesBefore.length).toBeGreaterThan(0);

      const initialReadoutText = textOf(readoutNodesBefore[0]!);
      const depFlag = storeInServer.oscilloscopeStack.keypoints().find((kp) => kp.kind === 'departure')!;
      expect(depFlag).toBeDefined();

      storeInServer.playback.seekTime(asSimTimeSec(0.45));
      storeInServer.playback.seekAndPause(depFlag.simTimeSec);
      storeInServer.playback.step(5);

      const readoutNodesAfter = findAll(firstLaneReadouts, (n) => hasClass(n, 'ch-val'));
      const flagNodesAfter = findAll(flagsList, (n) => hasClass(n, 'osc-flag-pill'));
      const ssCornerNodesAfter = ssSummary.children.filter((n) => n.nodeType === 1 && n.tag === 'span');
      const tickNodesAfter = findAll(scrubberTrack, (n) => hasClass(n, 'ttb-tick'));

      expect(readoutNodesAfter).toHaveLength(readoutNodesBefore.length);
      for (let i = 0; i < readoutNodesBefore.length; i += 1) {
        expect(readoutNodesAfter[i]).toBe(readoutNodesBefore[i]);
      }
      expect(textOf(readoutNodesAfter[0]!)).not.toBe(initialReadoutText);

      expect(flagNodesAfter).toHaveLength(flagNodesBefore.length);
      for (let i = 0; i < flagNodesBefore.length; i += 1) {
        expect(flagNodesAfter[i]).toBe(flagNodesBefore[i]);
      }

      expect(ssCornerNodesAfter).toHaveLength(ssCornerNodesBefore.length);
      for (let i = 0; i < ssCornerNodesBefore.length; i += 1) {
        expect(ssCornerNodesAfter[i]).toBe(ssCornerNodesBefore[i]);
      }

      expect(tickNodesAfter).toHaveLength(tickNodesBefore.length);
      for (let i = 0; i < tickNodesBefore.length; i += 1) {
        expect(tickNodesAfter[i]).toBe(tickNodesBefore[i]);
      }

      storeInServer.playback.seekAndPause(depFlag.simTimeSec);
      const depButton = findAll(flagsList, (n) => n.props?.['data-flag-id'] === depFlag.id)[0]!;
      expect(depButton.props?.['data-aligned']).toBe('true');
      const flagNodesAligned = findAll(flagsList, (n) => hasClass(n, 'osc-flag-pill'));
      for (let i = 0; i < flagNodesBefore.length; i += 1) {
        expect(flagNodesAligned[i]).toBe(flagNodesBefore[i]);
      }
    } finally {
      disposeRender?.();
      if (storeInServer) {
        await storeInServer.dispose();
      }
      await server.close();
    }
  }, 30_000);
});
