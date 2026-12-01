import * as THREE from 'three/webgpu';
import {
  CORE_FRAME_OFFSETS,
  FRAME_EXTENSION_OFFSETS,
  type FrameView,
  type PhysicsWorkerClient,
  type QualityPreset,
  type RigConfigV3,
  type SpecV3,
  type ViewV3,
} from '@fs01/protocol';
import {
  createRendererEngine,
  RendererEngine,
  type CameraPresetName,
  type FrameTelemetryInput,
  type LifecycleStats,
  type RenderFrameStats,
} from '../../src/index';
import { makeConfig } from '../../../protocol/test/fixtures';
// @ts-expect-error Resolved by Vite alias in tools/verify-r3-renderer.mjs
import { createPhysicsWorkerClient as rawCreatePhysicsWorkerClient } from '@fs01/web-runtime';

const createPhysicsWorkerClient = rawCreatePhysicsWorkerClient as (options?: {
  requestTimeoutMs?: number;
  disposeTimeoutMs?: number;
}) => PhysicsWorkerClient;

type CheckEntry = { name: string; ok: boolean; ms: number; detail?: unknown };

const windowErrors: unknown[] = [];
window.addEventListener('error', (event) => {
  windowErrors.push({ message: event.message, filename: event.filename, lineno: event.lineno });
});
window.addEventListener('unhandledrejection', (event) => {
  windowErrors.push({ unhandledRejection: String(event.reason) });
});

// === Runtime Three.js Instrumentation (PMREMGenerator + Raycaster) ===
const runtimeInst = {
  pmremCalls: 0,
  pmremFirstFrameCalls: 0,
  raycasterBuildOrUpdateCalls: 0,
  raycasterProbeCalls: 0,
  inBuildOrUpdate: false,
  inProbe: false,
  firstFrameRendered: false,
};

function instrumentThree(): void {
  const pmremProto = (THREE as unknown as { PMREMGenerator?: { prototype?: Record<string, unknown> } }).PMREMGenerator?.prototype;
  if (pmremProto) {
    for (const fn of [
      'fromScene',
      'fromSceneAsync',
      'fromEquirectangular',
      'fromEquirectangularAsync',
      'fromCubemap',
      'fromCubemapAsync',
      'compileCubemapShader',
      'compileEquirectangularShader',
    ]) {
      const orig = pmremProto[fn];
      if (typeof orig !== 'function') continue;
      pmremProto[fn] = function (...args: unknown[]) {
        runtimeInst.pmremCalls += 1;
        if (!runtimeInst.firstFrameRendered) runtimeInst.pmremFirstFrameCalls += 1;
        return (orig as (...a: unknown[]) => unknown).apply(this, args);
      };
    }
  }
  const rayProto = (THREE as unknown as { Raycaster?: { prototype?: Record<string, unknown> } }).Raycaster?.prototype;
  if (rayProto) {
    for (const fn of ['intersectObject', 'intersectObjects']) {
      const orig = rayProto[fn];
      if (typeof orig !== 'function') continue;
      rayProto[fn] = function (...args: unknown[]) {
        if (runtimeInst.inBuildOrUpdate) runtimeInst.raycasterBuildOrUpdateCalls += 1;
        else if (runtimeInst.inProbe) runtimeInst.raycasterProbeCalls += 1;
        return (orig as (...a: unknown[]) => unknown).apply(this, args);
      };
    }
  }
}

instrumentThree();

const ASSET_BASE_URL = '/assets';
const BASIS_PATH = '/basis/';

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function percentile(values: number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * fraction))] ?? 0;
}

function summarizeTiming(values: number[]) {
  const mean = values.reduce((a, b) => a + b, 0) / Math.max(1, values.length);
  return {
    samples: values.length,
    meanMs: Number(mean.toFixed(3)),
    p50Ms: Number(percentile(values, 0.5).toFixed(3)),
    p95Ms: Number(percentile(values, 0.95).toFixed(3)),
    maxMs: Number(Math.max(0, ...values).toFixed(3)),
  };
}

async function collectGpuInfo() {
  const nav = navigator as Navigator & {
    gpu?: {
      requestAdapter(): Promise<{
        features: Iterable<string>;
        info?: {
          vendor?: string;
          architecture?: string;
          device?: string;
          description?: string;
          isFallbackAdapter?: boolean;
        };
      } | null>;
    };
  };
  const out: {
    hasNavigatorGpu: boolean;
    adapter: Record<string, unknown> | null;
    webgl2: Record<string, unknown> | null;
    userAgent: string;
    dpr: number;
    viewport: [number, number];
  } = {
    hasNavigatorGpu: typeof nav !== 'undefined' && 'gpu' in nav && Boolean(nav.gpu),
    adapter: null,
    webgl2: null,
    userAgent: navigator.userAgent,
    dpr: window.devicePixelRatio,
    viewport: [window.innerWidth, window.innerHeight],
  };
  if (nav.gpu) {
    try {
      const ad = await nav.gpu.requestAdapter();
      if (ad) {
        out.adapter = {
          features: Array.from(ad.features),
          info: ad.info
            ? {
                vendor: ad.info.vendor,
                architecture: ad.info.architecture,
                device: ad.info.device,
                description: ad.info.description,
                isFallbackAdapter: ad.info.isFallbackAdapter,
              }
            : null,
        };
      }
    } catch (e) {
      out.adapter = { error: String(e) };
    }
  }
  const c = document.createElement('canvas') as HTMLCanvasElement & { __r3ProbeCanvas?: boolean };
  c.__r3ProbeCanvas = true;
  const gl = c.getContext('webgl2');
  if (gl) {
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    out.webgl2 = {
      vendor: gl.getParameter(gl.VENDOR),
      renderer: gl.getParameter(gl.RENDERER),
      version: gl.getParameter(gl.VERSION),
      unmaskedVendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : null,
      unmaskedRenderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null,
      bptc: Boolean(gl.getExtension('EXT_texture_compression_bptc')),
      timerQuery: Boolean(gl.getExtension('EXT_disjoint_timer_query_webgl2')),
    };
  }
  return out;
}

function makeTestConfig(overrides?: {
  spec?: Partial<SpecV3>;
  setup?: Partial<RigConfigV3['setup']>;
  condition?: Partial<RigConfigV3['condition']>;
  input?: Partial<RigConfigV3['input']>;
  view?: Partial<ViewV3>;
}): RigConfigV3 {
  const base = makeConfig();
  return {
    spec: { ...base.spec, ...overrides?.spec },
    setup: { ...base.setup, ...overrides?.setup },
    condition: { ...base.condition, ...overrides?.condition },
    input: { ...base.input, ...overrides?.input },
    view: { ...base.view, ...overrides?.view },
  };
}

function readSnapshotArrays(view: FrameView): FrameTelemetryInput {
  return view.read((core, extension) => ({
    frameSeq: view.frameSeq,
    simTime: view.simTime,
    core: new Float64Array(core),
    extension: new Float64Array(extension),
  }));
}

async function waitNextFrame(client: PhysicsWorkerClient, prevSeq: number): Promise<FrameTelemetryInput> {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const view = client.readLatestFrame();
    if (view) {
      if (view.frameSeq > prevSeq) {
        try {
          return readSnapshotArrays(view);
        } finally {
          view.release();
        }
      }
      view.release();
    }
    await delay(1);
  }
  throw new Error(`Timed out waiting for WASM frame > ${prevSeq}`);
}

async function stepWasm(
  client: PhysicsWorkerClient,
  steps: number,
  onStep?: (frame: FrameTelemetryInput) => Promise<void> | void,
): Promise<FrameTelemetryInput> {
  let last: FrameTelemetryInput | null = null;
  for (let i = 0; i < steps; i += 1) {
    const ack = await client.control('stepForward');
    assert(ack.applied === true, 'stepForward failed');
    last = await waitNextFrame(client, last?.frameSeq ?? (ack.frameSeq ? ack.frameSeq - 1 : 0));
    if (onStep) await onStep(last);
  }
  assert(last !== null, 'no frames stepped');
  return last;
}

function cloneFrame(f: FrameTelemetryInput): FrameTelemetryInput {
  return {
    frameSeq: f.frameSeq,
    simTime: f.simTime,
    core: new Float64Array(f.core),
    extension: new Float64Array(f.extension),
  };
}

function compareFramesBitExact(a: readonly FrameTelemetryInput[], b: readonly FrameTelemetryInput[]) {
  if (a.length !== b.length) return { ok: false, reason: `length ${a.length} !== ${b.length}` };
  for (let i = 0; i < a.length; i += 1) {
    const fa = a[i]!;
    const fb = b[i]!;
    if (fa.frameSeq !== fb.frameSeq || !Object.is(fa.simTime, fb.simTime)) {
      return { ok: false, reason: `seq/time mismatch at ${i}` };
    }
    for (let k = 0; k < fa.core.length; k += 1) {
      if (!Object.is(fa.core[k], fb.core[k])) {
        return { ok: false, reason: `core[${k}] mismatch at step ${i}: ${fa.core[k]} !== ${fb.core[k]}` };
      }
    }
    for (let k = 0; k < fa.extension.length; k += 1) {
      if (!Object.is(fa.extension[k], fb.extension[k])) {
        return { ok: false, reason: `ext[${k}] mismatch at step ${i}: ${fa.extension[k]} !== ${fb.extension[k]}` };
      }
    }
  }
  return { ok: true, comparedFrames: a.length };
}

function checkDomOverlays(): { ok: boolean; violations: unknown[] } {
  const violations: unknown[] = [];
  const vw = Math.max(1, window.innerWidth);
  const vh = Math.max(1, window.innerHeight);
  for (const el of Array.from(document.querySelectorAll('*'))) {
    const style = getComputedStyle(el);
    const bf = (style as CSSStyleDeclaration & { webkitBackdropFilter?: string }).backdropFilter ||
      (style as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter ||
      'none';
    const mbm = style.mixBlendMode || 'normal';
    const rect = el.getBoundingClientRect();
    const areaRatio = (rect.width * rect.height) / (vw * vh);
    if ((bf !== 'none' && bf !== '') || (mbm !== 'normal' && mbm !== '')) {
      violations.push({
        tag: el.tagName,
        id: el.id || null,
        backdropFilter: bf,
        mixBlendMode: mbm,
        areaRatio: Number(areaRatio.toFixed(3)),
      });
    }
  }
  return { ok: violations.length === 0, violations };
}

// Persistent engine & pose frames for screenshot capture after runAll()
let liveEngine: RendererEngine | null = null;
let savedRestFrame: FrameTelemetryInput | null = null;
let savedBrakeFrames: FrameTelemetryInput[] = [];
let savedBrakeConfig: RigConfigV3 | null = null;
let savedKerbFrames: FrameTelemetryInput[] = [];
let savedKerbConfig: RigConfigV3 | null = null;

async function runAll() {
  const checks: CheckEntry[] = [];
  const gpuInfo = await collectGpuInfo();
  const viewport = document.getElementById('viewport')!;
  assert(viewport, '#viewport container missing');

  async function section(name: string, fn: () => Promise<unknown>) {
    console.log(`[R3] start ${name}`);
    const t0 = performance.now();
    try {
      const detail = await fn();
      const ms = Number((performance.now() - t0).toFixed(2));
      console.log(`[R3] pass  ${name} (${ms} ms)`);
      checks.push({ name, ok: true, ms, detail });
    } catch (error) {
      const ms = Number((performance.now() - t0).toFixed(2));
      console.log(`[R3] FAIL  ${name} (${ms} ms): ${error instanceof Error ? error.message : String(error)}`);
      checks.push({
        name,
        ok: false,
        ms,
        detail: { error: error instanceof Error ? `${error.message}\n${error.stack || ''}` : String(error) },
      });
    }
  }

  // Dispose any prior live engine
  if (liveEngine) {
    liveEngine.dispose();
    liveEngine = null;
  }

  // === R3-1: Core Engine, StudioEnv, Backend Switching, Camera, Lifecycle ===
  const initialConfig = makeTestConfig({
    view: {
      renderBackend: 'auto',
      qualityPreset: 'balanced',
      xray: false,
      showLoads: true,
      showTireForces: true,
      showAeroCoP: true,
      showCG: true,
      showBrakeGlow: true,
      showSparks: true,
      showTireMarks: true,
      showAeroFlow: true,
    },
  });

  console.log('[R3] creating primary RendererEngine...');
  runtimeInst.inBuildOrUpdate = true;
  const engine = await createRendererEngine({
    container: viewport,
    assetBaseUrl: ASSET_BASE_URL,
    basisTranscoderPath: BASIS_PATH,
    initialConfig,
    renderBackend: 'auto',
    qualityPreset: 'balanced',
    width: 1280,
    height: 720,
    devicePixelRatio: 1,
  });
  runtimeInst.inBuildOrUpdate = false;
  liveEngine = engine;

  await section('r3-1/webgpu-init-and-studio-env', async () => {
    const expectWebGpu = Boolean(gpuInfo.adapter && !('error' in gpuInfo.adapter));
    assert(
      !expectWebGpu || engine.backend === 'webgpu',
      `expected webgpu when adapter exists, got ${engine.backend}`,
    );
    assert(engine.scene.environment === null, 'scene.environment must be null (PMREMNode forbidden)');
    assert(Boolean(engine.scene.environmentNode), 'scene.environmentNode missing');
    const envTex = engine.assets.studioEnv.texture;
    assert(envTex.isPMREMTexture === true, 'studioEnv.texture.isPMREMTexture must be true');
    assert(envTex.flipY === false, 'studioEnv.texture.flipY must be false');
    assert(envTex.generateMipmaps === false, 'studioEnv.texture.generateMipmaps must be false');
    const lum = engine.studioEnv.verifyLuminanceUpGreaterThanDown();
    assert(lum.passed && lum.plusY > lum.minusY, `studio-env +Y (${lum.plusY}) must exceed -Y (${lum.minusY})`);
    const firstStats = await engine.renderFrame(null, 1 / 60, initialConfig);
    console.log('[R3] first engine.renderFrame done', JSON.stringify({ drawCalls: firstStats.drawCalls, triangles: firstStats.triangles, cpuMs: firstStats.cpuFrameMs }));
    runtimeInst.firstFrameRendered = true;
    assert(runtimeInst.pmremFirstFrameCalls === 0 && runtimeInst.pmremCalls === 0,
      `runtime PMREM calls must be 0, got ${runtimeInst.pmremCalls}`);
    assert(runtimeInst.raycasterBuildOrUpdateCalls === 0,
      `build/updateDims Raycaster calls must be 0, got ${runtimeInst.raycasterBuildOrUpdateCalls}`);
    return {
      backend: engine.backend,
      studioEnvLum: lum,
      pmremCalls: runtimeInst.pmremCalls,
      raycasterBuildCalls: runtimeInst.raycasterBuildOrUpdateCalls,
      firstFrame: { drawCalls: firstStats.drawCalls, triangles: firstStats.triangles },
    };
  });

  await section('r3-1/camera-presets-and-modes', async () => {
    const presets: CameraPresetName[] = [
      'threeQuarter', 'side', 'front', 'rear', 'top', 'portrait',
      'inspectSteering', 'inspectDrivetrain', 'inspectArb', 'inspectArbRear',
    ];
    const snapshots: Record<string, unknown> = {};
    for (const preset of presets) {
      engine.cameraController.setMode('preset', { immediate: true });
      engine.cameraController.setPreset(preset, { immediate: true });
      engine.cameraController.update(1 / 60);
      const snap = engine.cameraController.getSnapshot();
      assert(snap.position.every(Number.isFinite) && snap.target.every(Number.isFinite), `non-finite camera on ${preset}`);
      snapshots[preset] = { proj: snap.projection, pos: snap.position.map((v) => Number(v.toFixed(2))) };
    }
    engine.cameraController.setMode('followOrbit', { immediate: true });
    engine.cameraController.orbitBy(0.15, -0.05);
    engine.cameraController.update(1 / 60);
    const orbitSnap = engine.cameraController.getSnapshot();
    engine.cameraController.setMode('chase', { immediate: true });
    engine.cameraController.setCarPose([10, 0.55, 0], 0.1);
    engine.cameraController.update(1 / 60);
    const chaseSnap = engine.cameraController.getSnapshot();
    engine.cameraController.setMode('preset', { immediate: true });
    engine.cameraController.setPreset('threeQuarter', { immediate: true });
    engine.cameraController.update(1 / 60);
    return { presetCount: presets.length, orbitPos: orbitSnap.position, chasePos: chaseSnap.position, snapshots };
  });

  // === R3-2: GPU Deformation, 0ms CPU Rebuild, Probes, <= 28 Draw Calls ===
  await section('r3-2/dynamic-dimension-sweep-zero-cpu-rebuild', async () => {
    const car = engine.getCar() as ReturnType<typeof engine.getCar> & {
      getBuildStats?: () => { geometryBuilds: number; updateDimsCalls: number; raycasterCalls: number; uniformWrites: number };
    };
    assert(car, 'car missing');
    const beforeStats = car.getBuildStats?.();
    const uniformCount = car.deformHooks.getUniformCount();
    assert(uniformCount < 16, `expected < 16 deform float uniforms, got ${uniformCount}`);

    const sweeps: Partial<SpecV3>[] = [
      { wheelbase: 3.20, trackFront: 1.45, trackRear: 1.40, wheelRadius: 0.33, tireWidthF: 0.24, tireWidthR: 0.34 },
      { wheelbase: 3.40, trackFront: 1.60, trackRear: 1.51, wheelRadius: 0.355, tireWidthF: 0.28, tireWidthR: 0.375 },
      { wheelbase: 3.65, trackFront: 1.68, trackRear: 1.60, wheelRadius: 0.37, tireWidthF: 0.31, tireWidthR: 0.41 },
      { wheelbase: 3.90, trackFront: 1.75, trackRear: 1.70, wheelRadius: 0.38, tireWidthF: 0.34, tireWidthR: 0.44 },
      { wheelbase: 3.40, trackFront: 1.60, trackRear: 1.51, wheelRadius: 0.355, tireWidthF: 0.28, tireWidthR: 0.375 },
    ];
    const updateTimesMs: number[] = [];
    runtimeInst.inBuildOrUpdate = true;
    for (const s of sweeps) {
      const cfg = makeTestConfig({ spec: s });
      const t0 = performance.now();
      engine.applyConfig(cfg);
      updateTimesMs.push(performance.now() - t0);
      await engine.renderFrame(null, 1 / 60, cfg);
    }
    runtimeInst.inBuildOrUpdate = false;
    const afterStats = car.getBuildStats?.();
    assert(beforeStats && afterStats, 'car.getBuildStats missing');
    assert(afterStats.geometryBuilds === beforeStats.geometryBuilds,
      `CPU geometry rebuild occurred! before=${beforeStats.geometryBuilds} after=${afterStats.geometryBuilds}`);
    assert(runtimeInst.raycasterBuildOrUpdateCalls === 0,
      `Raycaster called during updateDims: ${runtimeInst.raycasterBuildOrUpdateCalls}`);
    return {
      uniformCount,
      geometryBuildsBefore: beforeStats.geometryBuilds,
      geometryBuildsAfter: afterStats.geometryBuilds,
      updateDimsCalls: afterStats.updateDimsCalls - beforeStats.updateDimsCalls,
      raycasterCalls: runtimeInst.raycasterBuildOrUpdateCalls,
      updateTimesMs: updateTimesMs.map((v) => Number(v.toFixed(3))),
    };
  });

  await section('r3-2/live-scene-and-suspension-probes-extreme-dims', async () => {
    const extremes: Array<{ label: string; spec: SpecV3 }> = [
      { label: 'min', spec: makeTestConfig({ spec: { wheelbase: 3.20, trackFront: 1.45, trackRear: 1.40, wheelRadius: 0.33, tireWidthF: 0.24, tireWidthR: 0.34 } }).spec },
      { label: 'default', spec: makeTestConfig().spec },
      { label: 'max', spec: makeTestConfig({ spec: { wheelbase: 3.90, trackFront: 1.75, trackRear: 1.70, wheelRadius: 0.38, tireWidthF: 0.34, tireWidthR: 0.44 } }).spec },
    ];
    runtimeInst.inProbe = true;
    const results: Record<string, unknown> = {};
    try {
      for (const ex of extremes) {
        const sc = engine.runSceneProbe({ spec: ex.spec, steerDeg: [0, 18, -18] });
        const pk = engine.runSuspensionPackagingProbe({ spec: ex.spec, steerDeg: [0, 18, -18] });
        assert(sc.passed, `sceneProbe failed on ${ex.label}: ${JSON.stringify(sc)}`);
        assert(pk.passed && pk.outside === 0, `suspensionPackagingProbe failed on ${ex.label}: ${JSON.stringify(pk)}`);
        results[ex.label] = {
          rearBodyGapMm: sc.rearBodyGapMm,
          rearWingPylonOverlapMm: sc.rearWingPylonOverlapMm,
          floorWheelPenetrations: sc.floorWheelPenetrations,
          floorStayMisses: sc.floorStayMisses,
          quantizedDecalBuriedVertices: sc.quantizedDecalBuriedVertices,
          outside: pk.outside,
          checkedPoints: pk.checkedPoints,
          minClearanceMm: Number(pk.minClearanceMm.toFixed(2)),
        };
      }
    } finally {
      runtimeInst.inProbe = false;
    }
    return results;
  });

  await section('r3-2/draw-calls-normal-and-xray-le-28', async () => {
    const normalCfg = makeTestConfig({ view: { xray: false } });
    engine.applyConfig(normalCfg);
    const normalStats = await engine.renderFrame(null, 1 / 60, normalCfg);
    const normalVisible = engine.getVisibleDrawCallCount();
    assert(normalVisible <= 28, `normal visible draw calls ${normalVisible} > 28`);

    const xrayCfg = makeTestConfig({ view: { xray: true } });
    engine.applyConfig(xrayCfg);
    const xrayStats = await engine.renderFrame(null, 1 / 60, xrayCfg);
    const xrayVisible = engine.getVisibleDrawCallCount();
    assert(xrayVisible <= 28, `xray visible draw calls ${xrayVisible} > 28`);

    engine.applyConfig(normalCfg);
    await engine.renderFrame(null, 1 / 60, normalCfg);
    return {
      normalVisible,
      normalRendererCalls: normalStats.drawCalls,
      xrayVisible,
      xrayRendererCalls: xrayStats.drawCalls,
      estimate: engine.getCar()?.getDrawCallEstimate(),
    };
  });

  // === R3-3: Quality Presets, DOM Overlay Check, Frame Timing ===
  await section('r3-3/quality-presets-and-timing', async () => {
    const presetResults: Record<string, unknown> = {};
    for (const preset of ['balanced', 'performance', 'ultra'] as QualityPreset[]) {
      const cfg = makeTestConfig({ view: { qualityPreset: preset } });
      engine.applyConfig(cfg);
      for (let w = 0; w < 30; w += 1) {
        await engine.renderFrame(null, 1 / 60, cfg);
        await new Promise<void>((r) => requestAnimationFrame(() => r()));
      }
      const cpuTimes: number[] = [];
      const gpuTimes: number[] = [];
      let lastTriangles = 0;
      for (let i = 0; i < 30; i += 1) {
        const st = await engine.renderFrame(null, 1 / 60, cfg);
        await new Promise<void>((r) => requestAnimationFrame(() => r()));
        lastTriangles = st.triangles;
        cpuTimes.push(st.cpuFrameMs);
        if (st.gpuFrameMs !== null && Number.isFinite(st.gpuFrameMs)) {
          gpuTimes.push(st.gpuFrameMs);
        }
      }
      assert(lastTriangles > 0, `preset ${preset} rendered 0 triangles (possible device lost)`);
      const ppTiming = engine.getPostProcessing()?.getTimingStats() ?? null;
      presetResults[preset] = {
        triangles: lastTriangles,
        timerQuerySupported: ppTiming?.timerQuerySupported ?? false,
        cpuSubmit: summarizeTiming(cpuTimes),
        gpuFrame: gpuTimes.length > 0 ? summarizeTiming(gpuTimes) : null,
      };
    }
    engine.applyConfig(initialConfig);
    const domCheck = checkDomOverlays();
    assert(domCheck.ok, `Found forbidden CSS backdrop-filter/mix-blend-mode overlays: ${JSON.stringify(domCheck.violations)}`);
    return { presets: presetResults, domOverlays: domCheck };
  });

  // === R3-4: Real WASM Physics Integration & Zero Side-Effect Proof ===
  await section('r3-4/wasm-physics-fx-rest-brake-kerb-and-isolation', async () => {
    const client = createPhysicsWorkerClient({ requestTimeoutMs: 20000, disposeTimeoutMs: 8000 });
    try {
      const restConfig = makeTestConfig({
        condition: { venue: 'rig', regime: 'static', speedKph: 0 },
        view: {
          qualityPreset: 'balanced',
          showBrakeGlow: true,
          showSparks: true,
          showTireMarks: true,
          showAeroFlow: true,
        },
      });
      const ready = await client.init({
        protocolVersion: 5,
        sessionId: 'r3-fx-rest',
        epoch: 1,
        config: restConfig,
        stepHz: 500,
        seed: 17,
        transport: 'auto',
        recordReplay: true,
      });
      assert(ready.backend === 'wasm-worker', `expected wasm-worker, got ${ready.backend}`);
      await client.control('pause');

      // 1. Stationary / rest -> all 4 FX silent
      console.log('[R3] r3-4 step 1: rest');
      const restFrame = await stepWasm(client, 5);
      savedRestFrame = cloneFrame(restFrame);
      engine.applyConfig(restConfig);
      engine.getFx()?.reset();
      const restRenderStats = await engine.renderFrame(restFrame, 0.01, restConfig);
      console.log('[R3] r3-4 step 1 done, triangles =', restRenderStats.triangles);
      const restFx = restRenderStats.fxStats;
      assert(restFx.brakeGlowIntensities.every((v) => v === 0), `brakeGlow active at rest: ${JSON.stringify(restFx.brakeGlowIntensities)}`);
      assert(restFx.activeSparks === 0, `sparks active at rest: ${restFx.activeSparks}`);
      assert(restFx.activeTireMarks === 0, `tireMarks active at rest: ${restFx.activeTireMarks}`);
      assert(restFx.activeSmokePuffs === 0, `smoke active at rest: ${restFx.activeSmokePuffs}`);
      assert(restFx.activeStreamlines === 0, `streamlines active at rest: ${restFx.activeStreamlines}`);

      // 2. Heavy brake 300->80 (aeroHeavyBrake) -> front brake disc temp > 350C + glow + lockup smoke/marks
      const brakeConfig = makeTestConfig({
        condition: { venue: 'provingGround', regime: 'cruise', speedKph: 300, speedHold: false },
        view: {
          qualityPreset: 'balanced',
          showBrakeGlow: true,
          showSparks: true,
          showTireMarks: true,
          showAeroFlow: true,
        },
      });
      await client.configure({
        condition: brakeConfig.condition,
        setup: brakeConfig.setup,
        spec: brakeConfig.spec,
      }, client.revisions);
      await client.setInput({
        excitation: {
          kind: 'aeroHeavyBrake',
          startTime: null,
          duration: null,
          loop: false,
          loopMode: null,
          cycleCount: null,
          params: {},
        },
      });
      engine.applyConfig(brakeConfig);
      engine.getFx()?.reset();

      let maxFrontTempC = 0;
      let maxBrakeGlow = 0;
      let peakSmoke = 0;
      let peakMarks = 0;
      let peakStreamlines = 0;
      let peakLockOrSlide = false;
      const brakeWindow: FrameTelemetryInput[] = [];
      let bestBrakeWindow: FrameTelemetryInput[] = [];
      let bestBrakeScore = -1;
      let bestBrakeStats: RenderFrameStats | null = null;

      console.log('[R3] r3-4 step 2: aeroHeavyBrake');
      await stepWasm(client, 320, async (f) => {
        const st = await engine.renderFrame(f, 0.002, brakeConfig);
        brakeWindow.push(cloneFrame(f));
        if (brakeWindow.length > 60) brakeWindow.shift();
        const flTemp = f.core[CORE_FRAME_OFFSETS.brake_disc_temp_c] ?? 0;
        const frTemp = f.core[CORE_FRAME_OFFSETS.brake_disc_temp_c + 1] ?? 0;
        const frontTemp = Math.max(flTemp, frTemp);
        const s0 = f.core[CORE_FRAME_OFFSETS.tire_status_code] ?? 0;
        const s1 = f.core[CORE_FRAME_OFFSETS.tire_status_code + 1] ?? 0;
        if (s0 === 2 || s0 === 4 || s1 === 2 || s1 === 4) peakLockOrSlide = true;
        maxFrontTempC = Math.max(maxFrontTempC, frontTemp);
        const g = Math.max(...st.fxStats.brakeGlowIntensities);
        maxBrakeGlow = Math.max(maxBrakeGlow, g);
        peakSmoke = Math.max(peakSmoke, st.fxStats.activeSmokePuffs);
        peakMarks = Math.max(peakMarks, st.fxStats.activeTireMarks);
        peakStreamlines = Math.max(peakStreamlines, st.fxStats.activeStreamlines);
        if (frontTemp > 350 && g > 0 && (st.fxStats.activeSmokePuffs > 0 || st.fxStats.activeTireMarks > 0)) {
          const score = g * 100 + st.fxStats.activeSmokePuffs * 2 + Math.min(20, st.fxStats.activeTireMarks);
          if (score >= bestBrakeScore) {
            bestBrakeScore = score;
            bestBrakeWindow = brakeWindow.map(cloneFrame);
            bestBrakeStats = st;
          }
        }
      });
      console.log('[R3] r3-4 step 2 done, maxFrontTempC =', maxFrontTempC.toFixed(1), 'bestScore =', bestBrakeScore.toFixed(1));
      assert(maxFrontTempC > 350, `heavyBrake front brake disc temp ${maxFrontTempC.toFixed(1)}C <= 350C`);
      assert(maxBrakeGlow > 0, `heavyBrake brakeGlow intensity ${maxBrakeGlow} <= 0`);
      assert(peakLockOrSlide && (peakMarks > 0 || peakSmoke > 0),
        `heavyBrake lockup smoke/marks did not fire: lockOrSlide=${peakLockOrSlide} marks=${peakMarks} smoke=${peakSmoke}`);
      assert(peakStreamlines > 0, `heavyBrake aero streamlines did not fire: ${peakStreamlines}`);
      savedBrakeFrames = bestBrakeWindow;
      savedBrakeConfig = brakeConfig;

      // 3. 290 kph high-speed kerb (aeroHighSpeedKerb) -> bumpStopForce > 0 & bottoming sparks
      const kerbConfig = makeTestConfig({
        setup: { rideHeightF: 24, rideHeightR: 34, bumpStopGapF: 10, bumpStopGapR: 14, aeroLevel: 95 },
        condition: { venue: 'provingGround', regime: 'cruise', speedKph: 290, speedHold: true },
        view: {
          qualityPreset: 'balanced',
          showBrakeGlow: true,
          showSparks: true,
          showTireMarks: true,
          showAeroFlow: true,
        },
      });
      await client.configure({
        condition: kerbConfig.condition,
        setup: kerbConfig.setup,
        spec: kerbConfig.spec,
      }, client.revisions);
      await client.setInput({
        excitation: {
          kind: 'aeroHighSpeedKerb',
          startTime: null,
          duration: null,
          loop: false,
          loopMode: null,
          cycleCount: null,
          params: { speedKph: 290, amplitudeMm: 30 },
        },
      });
      engine.applyConfig(kerbConfig);
      engine.getFx()?.reset();

      let maxBumpForce = 0;
      let peakSparks = 0;
      const kerbWindow: FrameTelemetryInput[] = [];
      let bestKerbWindow: FrameTelemetryInput[] = [];
      let bestKerbSparks = 0;
      console.log('[R3] r3-4 step 3: aeroHighSpeedKerb');
      await stepWasm(client, 150, async (f) => {
        const st = await engine.renderFrame(f, 0.002, kerbConfig);
        kerbWindow.push(cloneFrame(f));
        if (kerbWindow.length > 60) kerbWindow.shift();
        const bf = Math.max(
          f.core[CORE_FRAME_OFFSETS.bump_f] ?? 0,
          f.core[CORE_FRAME_OFFSETS.bump_f + 1] ?? 0,
          f.core[CORE_FRAME_OFFSETS.bump_f + 2] ?? 0,
          f.core[CORE_FRAME_OFFSETS.bump_f + 3] ?? 0,
        );
        maxBumpForce = Math.max(maxBumpForce, bf);
        peakSparks = Math.max(peakSparks, st.fxStats.activeSparks);
        if (bf > 0 && st.fxStats.activeSparks >= bestKerbSparks) {
          bestKerbSparks = st.fxStats.activeSparks;
          bestKerbWindow = kerbWindow.map(cloneFrame);
        }
      });
      console.log('[R3] r3-4 step 3 done, maxBumpForce =', maxBumpForce.toFixed(1), 'peakSparks =', peakSparks);
      assert(maxBumpForce > 0, `aeroHighSpeedKerb bumpStopForce ${maxBumpForce} <= 0`);
      assert(peakSparks > 0, `aeroHighSpeedKerb bottoming sparks did not trigger (${peakSparks})`);
      savedKerbFrames = bestKerbWindow;
      savedKerbConfig = kerbConfig;

      // 4. FX toggle OFF -> 0 GPU passes AND bit-exact identical WASM/replay frames
      const runDeterministicSequence = async (fxEnabled: boolean) => {
        const c2 = createPhysicsWorkerClient({ requestTimeoutMs: 20000, disposeTimeoutMs: 8000 });
        try {
          const seqCfg = makeTestConfig({
            condition: { venue: 'provingGround', regime: 'cruise', speedKph: 300, speedHold: false },
            view: {
              qualityPreset: 'balanced',
              showBrakeGlow: fxEnabled,
              showSparks: fxEnabled,
              showTireMarks: fxEnabled,
              showAeroFlow: fxEnabled,
            },
          });
          await c2.init({
            protocolVersion: 5,
            sessionId: `r3-iso-${fxEnabled ? 'on' : 'off'}`,
            epoch: 1,
            config: seqCfg,
            stepHz: 500,
            seed: 42,
            transport: 'auto',
            recordReplay: true,
          });
          await c2.control('pause');
          await c2.setInput({
            excitation: {
              kind: 'aeroHeavyBrake',
              startTime: null,
              duration: null,
              loop: false,
              loopMode: null,
              cycleCount: null,
              params: {},
            },
          });
          engine.applyConfig(seqCfg);
          engine.getFx()?.reset();
          const passCount = engine.getFx()?.getActivePassCount() ?? -1;
          const recorded: FrameTelemetryInput[] = [];
          await stepWasm(c2, 50, async (f) => {
            await engine.renderFrame(f, 0.01, seqCfg);
            recorded.push(cloneFrame(f));
          });
          const snap = await c2.captureSnapshot();
          return {
            passCount,
            recorded,
            snapshotCore: Array.from(new Float64Array(snap.frame.core)),
            snapshotExt: Array.from(new Float64Array(snap.frame.extension)),
          };
        } finally {
          await c2.dispose();
        }
      };

      const fxOn = await runDeterministicSequence(true);
      const fxOff = await runDeterministicSequence(false);
      assert(fxOn.passCount >= 4, `expected >= 4 active FX passes when ON, got ${fxOn.passCount}`);
      assert(fxOff.passCount === 0, `expected 0 active FX passes when OFF, got ${fxOff.passCount}`);
      const bitCmp = compareFramesBitExact(fxOn.recorded, fxOff.recorded);
      assert(bitCmp.ok, `FX toggle changed physics frames: ${JSON.stringify(bitCmp)}`);
      assert(
        fxOn.snapshotCore.every((v, idx) => Object.is(v, fxOff.snapshotCore[idx])) &&
          fxOn.snapshotExt.every((v, idx) => Object.is(v, fxOff.snapshotExt[idx])),
        'FX toggle changed replay snapshot buffers',
      );

      // Restore default overview for cleanly ending runAll
      engine.applyConfig(initialConfig);
      engine.getFx()?.reset();
      await engine.renderFrame(savedRestFrame, 0.01, initialConfig);

      return {
        restFx,
        heavyBrake: {
          maxFrontTempC: Number(maxFrontTempC.toFixed(2)),
          maxBrakeGlow: Number(maxBrakeGlow.toFixed(3)),
          peakSmoke,
          peakMarks,
          peakStreamlines,
          peakLockOrSlide,
          sampleFx: bestBrakeStats ? (bestBrakeStats as RenderFrameStats).fxStats : null,
        },
        kerbBottoming: {
          maxBumpForceN: Number(maxBumpForce.toFixed(1)),
          peakSparks,
        },
        isolation: {
          fxOnPassCount: fxOn.passCount,
          fxOffPassCount: fxOff.passCount,
          bitExactFrames: bitCmp.comparedFrames,
          replaySnapshotBitExact: true,
        },
      };
    } finally {
      await client.dispose();
    }
  });

  // Reference FRAME_EXTENSION_OFFSETS so unused import lint doesn't trigger
  void FRAME_EXTENSION_OFFSETS.aero_cop_road;

  return {
    ok: checks.every((c) => c.ok) && windowErrors.length === 0,
    gpuInfo,
    checks,
    windowErrors: [...windowErrors],
  };
}

// === Screenshot Pose Helpers ===
function waitAnimationFrames(count = 2): Promise<void> {
  return new Promise((resolve) => {
    let rem = count;
    const step = () => {
      rem -= 1;
      if (rem <= 0) resolve();
      else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

async function showDefaultOverview() {
  assert(liveEngine, 'liveEngine missing');
  const cfg = makeTestConfig({
    view: {
      xray: false,
      qualityPreset: 'balanced',
      showLoads: false,
      showTireForces: false,
      showAeroCoP: false,
      showCG: false,
      showBrakeGlow: true,
      showSparks: true,
      showTireMarks: true,
      showAeroFlow: true,
    },
  });
  liveEngine.applyConfig(cfg);
  liveEngine.getFx()?.reset();
  liveEngine.cameraController.setMode('preset', { immediate: true });
  liveEngine.cameraController.setPreset('threeQuarter', { immediate: true });
  liveEngine.cameraController.update(1 / 60);
  await waitAnimationFrames(2);
  const st = await liveEngine.renderFrame(savedRestFrame, 0.002, cfg);
  await waitAnimationFrames(2);
  return { nonBlank: st.triangles > 0 && st.drawCalls > 0, drawCalls: st.drawCalls, triangles: st.triangles };
}

async function showXrayCutaway() {
  assert(liveEngine, 'liveEngine missing');
  const cfg = makeTestConfig({
    view: {
      xray: true,
      qualityPreset: 'balanced',
      showLoads: true,
      showTireForces: false,
      showAeroCoP: false,
      showCG: true,
      showBrakeGlow: false,
      showSparks: false,
      showTireMarks: false,
      showAeroFlow: false,
    },
  });
  liveEngine.applyConfig(cfg);
  liveEngine.getFx()?.reset();
  liveEngine.cameraController.setMode('preset', { immediate: true });
  liveEngine.cameraController.setPreset('threeQuarter', { immediate: true });
  liveEngine.cameraController.update(1 / 60);
  await waitAnimationFrames(2);
  const st = await liveEngine.renderFrame(savedRestFrame, 0.002, cfg);
  await waitAnimationFrames(2);
  return { nonBlank: st.triangles > 0 && st.drawCalls > 0, drawCalls: st.drawCalls, triangles: st.triangles };
}

async function showHeavyBrakeFx() {
  assert(liveEngine && savedBrakeFrames.length > 0 && savedBrakeConfig, 'brake pose missing');
  const cfg: RigConfigV3 = {
    ...savedBrakeConfig,
    view: {
      ...savedBrakeConfig.view,
      xray: false,
      showLoads: false,
      showTireForces: false,
      showAeroCoP: false,
      showCG: false,
      showBrakeGlow: true,
      showSparks: true,
      showTireMarks: true,
      showAeroFlow: true,
    },
  };
  liveEngine.applyConfig(cfg);
  liveEngine.getFx()?.reset();
  liveEngine.cameraController.setPreset('threeQuarter', { immediate: true });
  liveEngine.cameraController.setMode('followOrbit', { immediate: true });
  liveEngine.cameraController.orbitBy(0.55, 0.08);
  liveEngine.cameraController.zoomBy(0.66);
  liveEngine.cameraController.update(5.0);
  let st!: RenderFrameStats;
  for (let i = 0; i < savedBrakeFrames.length; i += 1) {
    if (i === savedBrakeFrames.length - 1) await waitAnimationFrames(2);
    st = await liveEngine.renderFrame(savedBrakeFrames[i]!, 0.002, cfg);
  }
  await waitAnimationFrames(2);
  return {
    nonBlank: st.triangles > 0 && st.drawCalls > 0,
    drawCalls: st.drawCalls,
    fxStats: st.fxStats,
  };
}

async function showKerbSparksFx() {
  assert(liveEngine && savedKerbFrames.length > 0 && savedKerbConfig, 'kerb pose missing');
  const cfg: RigConfigV3 = {
    ...savedKerbConfig,
    view: {
      ...savedKerbConfig.view,
      xray: false,
      showLoads: false,
      showTireForces: false,
      showAeroCoP: false,
      showCG: false,
      showBrakeGlow: true,
      showSparks: true,
      showTireMarks: true,
      showAeroFlow: true,
    },
  };
  liveEngine.applyConfig(cfg);
  liveEngine.getFx()?.reset();
  liveEngine.cameraController.setPreset('threeQuarter', { immediate: true });
  liveEngine.cameraController.setMode('followOrbit', { immediate: true });
  liveEngine.cameraController.orbitBy(1.98, 0.14);
  liveEngine.cameraController.zoomBy(0.72);
  liveEngine.cameraController.update(5.0);
  let st!: RenderFrameStats;
  for (let i = 0; i < savedKerbFrames.length; i += 1) {
    if (i === savedKerbFrames.length - 1) await waitAnimationFrames(2);
    st = await liveEngine.renderFrame(savedKerbFrames[i]!, 0.002, cfg);
  }
  await waitAnimationFrames(2);
  return {
    nonBlank: st.triangles > 0 && st.drawCalls > 0,
    drawCalls: st.drawCalls,
    fxStats: st.fxStats,
  };
}

// === Fallback Smoke Run (WebGL2 auto fallback when WebGPU adapter is absent) ===
async function runFallbackSmoke() {
  const checks: CheckEntry[] = [];
  const gpuInfo = await collectGpuInfo();
  const viewport = document.getElementById('viewport')!;
  const cfg = makeTestConfig({ view: { renderBackend: 'auto', qualityPreset: 'balanced' } });

  async function section(name: string, fn: () => Promise<unknown>) {
    const t0 = performance.now();
    try {
      const detail = await fn();
      checks.push({ name, ok: true, ms: Number((performance.now() - t0).toFixed(2)), detail });
    } catch (error) {
      checks.push({
        name,
        ok: false,
        ms: Number((performance.now() - t0).toFixed(2)),
        detail: { error: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  let engine: RendererEngine | null = null;
  await section('auto-fallback-to-webgl2', async () => {
    assert(!gpuInfo.adapter, `expected null WebGPU adapter in fallback run, got ${JSON.stringify(gpuInfo.adapter)}`);
    engine = await createRendererEngine({
      container: viewport,
      assetBaseUrl: ASSET_BASE_URL,
      basisTranscoderPath: BASIS_PATH,
      initialConfig: cfg,
      renderBackend: 'auto',
      qualityPreset: 'balanced',
      width: 1280,
      height: 720,
      devicePixelRatio: 1,
    });
    assert(engine.backend === 'webgl2', `expected fallback to webgl2, got ${engine.backend}`);
    assert(engine.scene.environment === null, 'scene.environment must be null in fallback');
    const st = await engine.renderFrame(null, 1 / 60, cfg);
    const vis = engine.getVisibleDrawCallCount();
    assert(vis <= 28, `fallback visible draw calls ${vis} > 28`);
    assert(runtimeInst.pmremCalls === 0, `fallback runtime PMREM calls ${runtimeInst.pmremCalls} !== 0`);
    engine.dispose();
    const afterDispose = engine.lifecycle.getStats();
    assert(afterDispose.leakCount === 0, `fallback leakCount ${afterDispose.leakCount} !== 0`);
    return { backend: st.backend, visibleDrawCalls: vis, triangles: st.triangles, leakCount: afterDispose.leakCount };
  });

  return {
    ok: checks.every((c) => c.ok) && windowErrors.length === 0,
    gpuInfo,
    checks,
    windowErrors: [...windowErrors],
  };
}

async function runBackendSwitchCheck() {
  if (liveEngine) {
    liveEngine.dispose();
    liveEngine = null;
    await delay(100);
  }
  const gpuInfo = await collectGpuInfo();
  const initialConfig = makeTestConfig({
    view: { renderBackend: 'auto', qualityPreset: 'performance' },
  });
  const scratch = document.createElement('div');
  scratch.style.width = '320px';
  scratch.style.height = '180px';
  scratch.style.position = 'fixed';
  scratch.style.left = '-2000px';
  document.body.appendChild(scratch);
  const swEngine = await createRendererEngine({
    container: scratch,
    assetBaseUrl: ASSET_BASE_URL,
    basisTranscoderPath: BASIS_PATH,
    initialConfig,
    renderBackend: 'auto',
    qualityPreset: 'performance',
    width: 320,
    height: 180,
    devicePixelRatio: 1,
  });
  try {
    await swEngine.renderFrame(null, 1 / 60, initialConfig);
    await delay(100);
    const b1 = await swEngine.setRenderBackend('webgl2');
    assert(b1 === 'webgl2', `expected webgl2, got ${b1}`);
    const s1 = await swEngine.renderFrame(null, 1 / 60, initialConfig);
    assert(s1.backend === 'webgl2', 'renderFrame backend mismatch');

    const b2 = await swEngine.setRenderBackend('webgpu');
    const expectWebGpu = Boolean(gpuInfo.adapter && !('error' in gpuInfo.adapter));
    assert(!expectWebGpu || b2 === 'webgpu', `expected webgpu after switch back, got ${b2}`);
    const s2 = await swEngine.renderFrame(null, 1 / 60, initialConfig);
    return {
      ok: true,
      switchedToWebgl2: b1,
      switchedBack: b2,
      trianglesWebgl2: s1.triangles,
      trianglesWebgpu: s2.triangles,
    };
  } finally {
    swEngine.dispose();
    scratch.remove();
  }
}

async function runLifecycle20x() {
  if (liveEngine) {
    liveEngine.dispose();
    liveEngine = null;
    await delay(100);
  }
  const initialConfig = makeTestConfig({
    view: { renderBackend: 'auto', qualityPreset: 'performance' },
  });
  const scratch = document.createElement('div');
  scratch.style.width = '320px';
  scratch.style.height = '180px';
  scratch.style.position = 'fixed';
  scratch.style.left = '-2000px';
  document.body.appendChild(scratch);
  let maxLeak = 0;
  let lastStatsBeforeDispose: LifecycleStats | null = null;
  let lastStatsAfterDispose: LifecycleStats | null = null;
  try {
    for (let i = 0; i < 20; i += 1) {
      const tmp = await createRendererEngine({
        container: scratch,
        assetBaseUrl: ASSET_BASE_URL,
        basisTranscoderPath: BASIS_PATH,
        initialConfig,
        renderBackend: 'auto',
        qualityPreset: 'performance',
        width: 320,
        height: 180,
        devicePixelRatio: 1,
      });
      await tmp.renderFrame(null, 1 / 60, initialConfig);
      lastStatsBeforeDispose = tmp.lifecycle.getStats();
      tmp.dispose();
      lastStatsAfterDispose = tmp.lifecycle.getStats();
      maxLeak = Math.max(maxLeak, lastStatsAfterDispose.leakCount);
      assert(
        lastStatsAfterDispose.leakCount === 0,
        `cycle ${i} leaked ${lastStatsAfterDispose.leakCount} resources: ${JSON.stringify(lastStatsAfterDispose)}`,
      );
      await delay(50);
    }
  } finally {
    scratch.remove();
  }
  return {
    ok: maxLeak === 0,
    cycles: 20,
    maxLeak,
    lastStatsBeforeDispose,
    lastStatsAfterDispose,
  };
}

const api = {
  ready: true,
  runAll,
  runBackendSwitchCheck,
  runLifecycle20x,
  runFallbackSmoke,
  showDefaultOverview,
  showXrayCutaway,
  showHeavyBrakeFx,
  showKerbSparksFx,
};

(window as unknown as { __r3BrowserTest: typeof api }).__r3BrowserTest = api;
