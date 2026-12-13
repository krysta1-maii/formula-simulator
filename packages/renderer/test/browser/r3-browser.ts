import * as THREE from 'three/webgpu';
import {
  CAMERA_ANCHOR_IDS,
  CAMERA_ANCHOR_SPECS,
  CORE_FRAME_OFFSETS,
  CORE_FRAME_WORD_COUNT,
  FRAME_EXTENSION_OFFSETS,
  FRAME_EXTENSION_WORD_COUNT,
  FRAME_PAIR_WORD_COUNT,
  SCENE_OVERLAY_FIELDS,
  createDefaultDisplayPreferences,
  createDefaultSceneOverlays,
  createDefaultSetupV1,
  createDefaultVehicleSpecV1,
  decodeEpisodeBundle,
  type CompiledChassisDimsV1,
  type DisplayPreferencesV1,
  type EpisodeBundleV2,
  type EpisodeSolveRequest,
  type ExcitationFunctionsV1,
  type QualityPreset,
  type SceneOverlaysV1,
  type TrackGeometrySnapshot,
} from '@fs01/protocol';
import * as wasmBg from '@fs01/wasm-bg';
import {
  RendererEngine,
  createRendererEngine,
} from '../../src/index';
import {
  CAMERA_FAR,
  CAMERA_NEAR,
  CAMERA_PHI_MAX,
} from '../../src/camera';
import { QUALITY_PRESETS } from '../../src/postprocessing';
import {
  createDefaultTrackGeometrySnapshot,
  translateTrackGeometrySnapshotForDims,
} from '../../src/suspension';
import type {
  FrameTelemetryInput,
  LifecycleStats,
  RenderFrameStats,
} from '../../src/types';

type CheckEntry = { name: string; ok: boolean; ms: number; detail?: unknown };

const windowErrors: unknown[] = [];
window.addEventListener('error', (event) => {
  windowErrors.push({ message: event.message, filename: event.filename, lineno: event.lineno });
});
window.addEventListener('unhandledrejection', (event) => {
  windowErrors.push({ unhandledRejection: String(event.reason) });
});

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
const WASM_URL = '/wasm/fs01_wasm_bg.wasm';

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function waitAnimationFrames(count = 1): Promise<void> {
  return new Promise((resolve) => {
    let rem = Math.max(1, count);
    const step = () => {
      rem -= 1;
      if (rem <= 0) resolve();
      else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

let wasmInitPromise: Promise<typeof wasmBg> | null = null;

async function ensureWasmReady(): Promise<typeof wasmBg> {
  if (!wasmInitPromise) {
    wasmInitPromise = (async () => {
      const response = await fetch(WASM_URL);
      assert(response.ok, `WASM fetch failed: HTTP ${response.status}`);
      const bytes = await response.arrayBuffer();
      const mod = await WebAssembly.compile(bytes);
      const importModName = WebAssembly.Module.imports(mod)[0]?.module ?? './fs01_wasm_bg.js';
      const imports = {
        [importModName]: wasmBg,
      } as unknown as WebAssembly.Imports;
      const instance = await WebAssembly.instantiate(mod, imports);
      const exports = instance.exports as WebAssembly.Exports & { __wbindgen_start?: () => void };
      wasmBg.__wbg_set_wasm(exports);
      if (typeof exports.__wbindgen_start === 'function') {
        exports.__wbindgen_start();
      }
      return wasmBg;
    })().catch((err) => {
      wasmInitPromise = null;
      throw err;
    });
  }
  return wasmInitPromise;
}

interface EpisodeStepPayload {
  done: boolean;
  solvedSampleCount: number;
  totalSampleCount: number;
  progress: number;
  diverged?: boolean;
}

async function solveEpisodeWithWasm(
  request: EpisodeSolveRequest,
): Promise<{ bundle: EpisodeBundleV2; rawBytes: Uint8Array }> {
  const wasm = await ensureWasmReady();
  const jobId = wasm.create_episode_job(JSON.stringify(request));
  const chunk = request.chunkSamples ?? 64;
  let guard = 0;
  try {
    while (guard < 2048) {
      guard += 1;
      const stepJson = wasm.step_episode_job(jobId, chunk, null, null);
      const step = JSON.parse(stepJson) as EpisodeStepPayload;
      if (step.done) break;
    }
    assert(guard < 2048, 'WASM episode job did not complete within 2048 chunks');
    const raw = wasm.finish_episode_job(jobId);
    const aligned = new Uint8Array(raw.byteLength);
    aligned.set(raw);
    const bundle = decodeEpisodeBundle(aligned);
    return { bundle, rawBytes: aligned };
  } catch (err) {
    try {
      wasm.cancel_episode_job(jobId);
    } catch {}
    throw err;
  }
}

function extractTrackFrames(framesF64: Float64Array, sampleCount: number): FrameTelemetryInput[] {
  const out: FrameTelemetryInput[] = [];
  for (let i = 0; i < sampleCount; i += 1) {
    const base = i * FRAME_PAIR_WORD_COUNT;
    const core = new Float64Array(CORE_FRAME_WORD_COUNT);
    core.set(framesF64.subarray(base, base + CORE_FRAME_WORD_COUNT));
    const extension = new Float64Array(FRAME_EXTENSION_WORD_COUNT);
    extension.set(
      framesF64.subarray(base + CORE_FRAME_WORD_COUNT, base + FRAME_PAIR_WORD_COUNT),
    );
    out.push({
      frameSeq: core[CORE_FRAME_OFFSETS.frame_seq] ?? i + 1,
      simTime: core[CORE_FRAME_OFFSETS.sim_time] ?? i * 0.01,
      core,
      extension,
    });
  }
  return out;
}

interface GpuWebGpuPassRecord {
  colorAttachments: number;
  hasDepthAttachment: boolean;
  depthOnly: boolean;
  draws: number;
  drawIndexed: number;
  totalDraws: number;
  label: string | null;
}

interface GpuWebGl2PassRecord {
  isDefaultFb: boolean;
  hasColorAttachment: boolean;
  hasDepthAttachment: boolean;
  depthOnly: boolean;
  draws: number;
}

interface GpuProbeSnapshot {
  webgpu: {
    renderPassCount: number;
    totalDraws: number;
    shadowPassCount: number;
    shadowDraws: number;
    mainScenePassCount: number;
    mainSceneDraws: number;
    mainSceneColorAttachments: number;
    postPassCount: number;
    postDraws: number;
    renderPasses: GpuWebGpuPassRecord[];
  };
  webgl2: {
    drawArrays: number;
    drawElements: number;
    drawArraysInstanced: number;
    drawElementsInstanced: number;
    totalDraws: number;
    shadowPassCount: number;
    shadowDraws: number;
    passes: GpuWebGl2PassRecord[];
  };
}

interface GpuProbeApi {
  reset(): void;
  snapshot(): GpuProbeSnapshot;
}

function getGpuProbe(): GpuProbeApi | null {
  return (window as unknown as { __r3GpuProbe?: GpuProbeApi }).__r3GpuProbe ?? null;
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

function makeDims(partial?: Partial<CompiledChassisDimsV1>): CompiledChassisDimsV1 {
  const base = createDefaultTrackGeometrySnapshot().dims;
  const wheelbase = partial?.wheelbase ?? base.wheelbase;
  return {
    wheelbase,
    trackFront: partial?.trackFront ?? base.trackFront,
    trackRear: partial?.trackRear ?? base.trackRear,
    frontAxleX: partial?.frontAxleX ?? wheelbase * 0.5,
    rearAxleX: partial?.rearAxleX ?? -wheelbase * 0.5,
    wheelRadius: partial?.wheelRadius ?? base.wheelRadius,
    tireWidthF: partial?.tireWidthF ?? base.tireWidthF,
    tireWidthR: partial?.tireWidthR ?? base.tireWidthR,
  };
}

function makeSceneOverlays(patch?: Partial<SceneOverlaysV1>): SceneOverlaysV1 {
  return {
    ...createDefaultSceneOverlays(),
    ...patch,
  };
}

function makeDisplayPreferences(patch?: Partial<DisplayPreferencesV1>): DisplayPreferencesV1 {
  const base = createDefaultDisplayPreferences();
  return {
    ...base,
    ...patch,
    graphics: {
      ...base.graphics,
      ...(patch?.graphics ?? {}),
    },
  };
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

function compareBytesExact(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function scanDomOverlays(): {
  inspectedElements: number;
  canvasCount: number;
  canvasCoversViewport: boolean;
  violations: unknown[];
} {
  const violations: unknown[] = [];
  const vw = Math.max(1, window.innerWidth);
  const vh = Math.max(1, window.innerHeight);
  const allNodes = Array.from(document.querySelectorAll('*'));
  let canvasCount = 0;
  let canvasCoversViewport = false;
  for (const el of allNodes) {
    const rect = el.getBoundingClientRect();
    if (el.tagName === 'CANVAS') {
      canvasCount += 1;
      if (rect.width >= vw * 0.99 && rect.height >= vh * 0.99) {
        canvasCoversViewport = true;
      }
    }
    const style = getComputedStyle(el);
    const bf = (style as CSSStyleDeclaration & { webkitBackdropFilter?: string }).backdropFilter ||
      (style as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter ||
      'none';
    const mbm = style.mixBlendMode || 'normal';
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
  return {
    inspectedElements: allNodes.length,
    canvasCount,
    canvasCoversViewport,
    violations,
  };
}

function checkDomOverlays(): {
  ok: boolean;
  inspectedElements: number;
  canvasCount: number;
  canvasCoversViewport: boolean;
  selfTestDetectedViolation: boolean;
  violations: unknown[];
} {
  const probeEl = document.createElement('div');
  probeEl.id = '__r3-dom-overlay-selftest';
  probeEl.style.position = 'fixed';
  probeEl.style.inset = '0';
  probeEl.style.pointerEvents = 'none';
  probeEl.style.backdropFilter = 'blur(4px)';
  document.body.appendChild(probeEl);
  let selfTestDetectedViolation = false;
  try {
    const probeScan = scanDomOverlays();
    selfTestDetectedViolation = probeScan.violations.some(
      (v) => (v as { id?: string | null }).id === '__r3-dom-overlay-selftest',
    );
  } finally {
    probeEl.remove();
  }

  const liveScan = scanDomOverlays();
  const ok =
    selfTestDetectedViolation &&
    liveScan.inspectedElements >= 4 &&
    liveScan.canvasCount >= 1 &&
    liveScan.canvasCoversViewport &&
    liveScan.violations.length === 0;
  return {
    ok,
    inspectedElements: liveScan.inspectedElements,
    canvasCount: liveScan.canvasCount,
    canvasCoversViewport: liveScan.canvasCoversViewport,
    selfTestDetectedViolation,
    violations: liveScan.violations,
  };
}

let liveEngine: RendererEngine | null = null;
let savedRestFrame: FrameTelemetryInput | null = null;
let savedRestGeometry: TrackGeometrySnapshot | null = null;
let savedBrakeFrames: FrameTelemetryInput[] = [];
let savedBrakeGeometry: TrackGeometrySnapshot | null = null;
let savedKerbFrames: FrameTelemetryInput[] = [];
let savedKerbGeometry: TrackGeometrySnapshot | null = null;

function formatSectionError(error: unknown, includeStack = false): string {
  if (error instanceof Error) {
    return includeStack ? `${error.message}\n${error.stack || ''}` : error.message;
  }
  if (error !== null && typeof error === 'object') {
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error);
}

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
      console.log(`[R3] FAIL  ${name} (${ms} ms): ${formatSectionError(error)}`);
      checks.push({
        name,
        ok: false,
        ms,
        detail: { error: formatSectionError(error, true) },
      });
    }
  }

  if (liveEngine) {
    liveEngine.dispose();
    await liveEngine.getPendingDisposePromise();
    liveEngine = null;
  }

  const defaultSnapshot = createDefaultTrackGeometrySnapshot();
  const initialOverlays = makeSceneOverlays({
    opaqueBody: true,
    showLoads: true,
    showTireForces: true,
    showAeroCoP: true,
    showCG: true,
    showAeroFlow: true,
  });
  const initialPrefs = makeDisplayPreferences({
    showBrakeGlow: true,
    showSparks: true,
    showTireMarks: true,
  });

  console.log('[R3] creating primary RendererEngine...');
  runtimeInst.inBuildOrUpdate = true;
  const engine = await createRendererEngine({
    container: viewport,
    assetBaseUrl: ASSET_BASE_URL,
    basisTranscoderPath: BASIS_PATH,
    initialTrackGeometry: defaultSnapshot,
    initialSceneOverlays: initialOverlays,
    initialDisplayPreferences: initialPrefs,
    renderBackend: 'auto',
    qualityPreset: 'balanced',
    width: 1280,
    height: 720,
    devicePixelRatio: 1,
  });
  runtimeInst.inBuildOrUpdate = false;
  liveEngine = engine;

  await section('r3-1/webgpu-init-and-studio-env', async () => {
    const hasWebGpuAdapter = Boolean(gpuInfo.adapter && !('error' in gpuInfo.adapter));
    assert(
      hasWebGpuAdapter,
      `Primary run requires an active WebGPU adapter, got ${JSON.stringify(gpuInfo.adapter)}`,
    );
    assert(
      engine.backend === 'webgpu',
      `Primary run MUST initialize on webgpu backend, got ${engine.backend}`,
    );
    assert(engine.scene.environment === null, 'scene.environment must be null (PMREMNode forbidden)');
    assert(Boolean(engine.scene.environmentNode), 'scene.environmentNode missing');
    const envTex = engine.assets.studioEnv.texture;
    assert(envTex.isPMREMTexture === true, 'studioEnv.texture.isPMREMTexture must be true');
    assert(envTex.flipY === false, 'studioEnv.texture.flipY must be false');
    assert(envTex.generateMipmaps === false, 'studioEnv.texture.generateMipmaps must be false');
    const lum = engine.studioEnv.verifyLuminanceUpGreaterThanDown();
    assert(lum.passed && lum.plusY > lum.minusY, `studio-env +Y (${lum.plusY}) must exceed -Y (${lum.minusY})`);

    const venue = engine.getVenue();
    assert(venue !== null, 'venue handle missing');
    const gridDatum = venue.root.getObjectByName('venue-grid-datum') as THREE.Mesh | undefined;
    const shakerDiscs = venue.root.getObjectByName('venue-shaker-discs') as THREE.InstancedMesh | undefined;
    assert(gridDatum && gridDatum.isMesh, 'venue-grid-datum mesh missing');
    assert(shakerDiscs && shakerDiscs.isInstancedMesh && shakerDiscs.count === 4, 'venue-shaker-discs 4-instance mesh missing');
    const gridMat = gridDatum.material as THREE.Material;
    const discMat = shakerDiscs.material as THREE.Material;
    assert(gridMat.side === THREE.FrontSide && gridMat.transparent === true && gridMat.depthWrite === false,
      'venue-grid-datum must be FrontSide transparent with depthWrite=false for zero lower-hemisphere occlusion');
    assert(discMat.side === THREE.DoubleSide && discMat.transparent === true,
      'venue-shaker-discs must be DoubleSide transparent');
    for (const forbidden of ['venue-slab', 'venue-plinth', 'venue-top', 'venue-pillar']) {
      assert(!venue.root.getObjectByName(forbidden), `Legacy concrete mesh still present: ${forbidden}`);
    }

    const gpuProbe = getGpuProbe();
    await waitAnimationFrames(1);
    gpuProbe?.reset();
    const firstStats = await engine.renderFrame(null, 1 / 60);
    await waitAnimationFrames(1);
    const firstGpu = gpuProbe?.snapshot() ?? null;
    console.log(
      '[R3] first engine.renderFrame done',
      JSON.stringify({
        drawCalls: firstStats.drawCalls,
        breakdown: firstStats.drawCallBreakdown,
        triangles: firstStats.triangles,
        cpuMs: firstStats.cpuFrameMs,
        gpuTotalDraws: firstGpu?.webgpu.totalDraws ?? null,
      }),
    );
    runtimeInst.firstFrameRendered = true;
    assert(firstStats.triangles > 0, `firstFrame triangles must be > 0, got ${firstStats.triangles}`);
    assert(
      firstGpu !== null && firstGpu.webgpu.totalDraws > 0,
      `WebGPU GPUCommandEncoder recorded 0 draws on first frame: ${JSON.stringify(firstGpu)}`,
    );
    assert(runtimeInst.pmremFirstFrameCalls === 0 && runtimeInst.pmremCalls === 0,
      `runtime PMREM calls must be 0, got ${runtimeInst.pmremCalls}`);
    assert(runtimeInst.raycasterBuildOrUpdateCalls === 0,
      `build/updateDims Raycaster calls must be 0, got ${runtimeInst.raycasterBuildOrUpdateCalls}`);
    return {
      backend: engine.backend,
      studioEnvLum: lum,
      pmremCalls: runtimeInst.pmremCalls,
      raycasterBuildCalls: runtimeInst.raycasterBuildOrUpdateCalls,
      venueGridRig: {
        gridFrontSide: gridMat.side === THREE.FrontSide,
        gridTransparent: gridMat.transparent,
        gridDepthWrite: gridMat.depthWrite,
        shakerDiscCount: shakerDiscs.count,
        shakerDiscDoubleSide: discMat.side === THREE.DoubleSide,
      },
      firstFrame: {
        drawCalls: firstStats.drawCalls,
        drawCallBreakdown: firstStats.drawCallBreakdown,
        triangles: firstStats.triangles,
        gpuPasses: firstGpu.webgpu.renderPassCount,
        gpuTotalDraws: firstGpu.webgpu.totalDraws,
        gpuMainSceneDraws: firstGpu.webgpu.mainSceneDraws,
        gpuShadowDraws: firstGpu.webgpu.shadowDraws,
        gpuPostDraws: firstGpu.webgpu.postDraws,
      },
    };
  });

  await section('r3-1/camera-14-anchors-full-sphere-and-overlay-decoupling', async () => {
    const poseReasons: string[] = [];
    const unsubscribe = engine.onCameraPoseChange((_snap, reason) => {
      poseReasons.push(reason);
    });
    try {
      assert(CAMERA_ANCHOR_IDS.length === 14, `expected 14 named anchors, got ${CAMERA_ANCHOR_IDS.length}`);
      const snapshots: Record<string, unknown> = {};
      for (const anchorId of CAMERA_ANCHOR_IDS) {
        engine.driveToAnchor(anchorId, { immediate: true });
        engine.cameraController.update(1 / 60);
        const snap = engine.getCameraPoseSnapshot();
        const spec = CAMERA_ANCHOR_SPECS[anchorId];
        assert(
          snap.position.every(Number.isFinite) && snap.current.target.every(Number.isFinite),
          `non-finite camera on ${anchorId}`,
        );
        assert(
          snap.current.projection === spec.projection,
          `projection mismatch on ${anchorId}: got ${snap.current.projection}, expected ${spec.projection}`,
        );
        assert(
          engine.getCameraAnchorAlignment(anchorId) === 'aligned',
          `anchor ${anchorId} did not align immediately`,
        );
        const cam = engine.getCamera();
        assert(
          Math.abs(cam.near - CAMERA_NEAR) < 1e-6 && Math.abs(cam.far - CAMERA_FAR) < 1e-6,
          `near/far mismatch on ${anchorId}: near=${cam.near} far=${cam.far}`,
        );
        snapshots[anchorId] = {
          proj: snap.current.projection,
          phi: Number(snap.current.phi.toFixed(4)),
          pos: snap.position.map((v) => Number(v.toFixed(2))),
        };
      }

      engine.driveToAnchor('bottom', { immediate: true });
      const bottomSnap = engine.getCameraPoseSnapshot();
      assert(bottomSnap.current.projection === 'orthographic', 'bottom anchor must be orthographic');
      assert(Math.abs(bottomSnap.current.phi - CAMERA_PHI_MAX) < 1e-4, `bottom phi mismatch: ${bottomSnap.current.phi}`);
      assert(bottomSnap.position[1] < 0, `bottom anchor y must be < 0, got ${bottomSnap.position[1]}`);

      engine.driveToAnchor('macroUnderfloorDiffuser', { immediate: true });
      const diffuserSnap = engine.getCameraPoseSnapshot();
      assert(diffuserSnap.current.phi > Math.PI / 2 && diffuserSnap.position[1] < 0,
        `macroUnderfloorDiffuser must sit in lower hemisphere, got y=${diffuserSnap.position[1]}`);

      engine.driveToAnchor('threeQuarter', { immediate: true });
      engine.cameraController.orbitBy(0.37, 0.42);
      engine.cameraController.zoomBy(0.85);
      engine.cameraController.update(5.0);
      const beforeOverlays = engine.getCameraPoseSnapshot();
      assert(beforeOverlays.transitioning === false, 'free orbit pose must be settled before overlay test');
      assert(engine.getCameraAnchorAlignment('threeQuarter') === 'idle',
        'manual orbit must move threeQuarter alignment back to idle');

      const allFalse = makeSceneOverlays({
        opaqueBody: false,
        opaqueWheels: false,
        elasticLayer: false,
        linkageLayer: false,
        showLabels: false,
        showLoads: false,
        showTireForces: false,
        showCG: false,
        showAeroCoP: false,
        showAeroFlow: false,
      });
      const allTrue = makeSceneOverlays({
        opaqueBody: true,
        opaqueWheels: true,
        elasticLayer: true,
        linkageLayer: true,
        showLabels: true,
        showLoads: true,
        showTireForces: true,
        showCG: true,
        showAeroCoP: true,
        showAeroFlow: true,
      });
      engine.setSceneOverlays(allFalse);
      for (const field of SCENE_OVERLAY_FIELDS) {
        engine.setSceneOverlays({ [field]: true } as Partial<SceneOverlaysV1>);
      }
      engine.setSceneOverlays(allTrue);
      engine.setDisplayPreferences({ units: 'kg', showBrakeGlow: false, showSparks: false, showTireMarks: false });
      await engine.renderFrame(null, 1 / 60);
      const afterOverlays = engine.getCameraPoseSnapshot();
      assert(
        afterOverlays.poseRevision === beforeOverlays.poseRevision,
        `scene overlay/pref mutation changed poseRevision: ${beforeOverlays.poseRevision} -> ${afterOverlays.poseRevision}`,
      );
      assert(
        Object.is(afterOverlays.current.theta, beforeOverlays.current.theta) &&
          Object.is(afterOverlays.current.phi, beforeOverlays.current.phi) &&
          Object.is(afterOverlays.current.zoom, beforeOverlays.current.zoom) &&
          afterOverlays.current.projection === beforeOverlays.current.projection &&
          afterOverlays.position.every((v, idx) => Object.is(v, beforeOverlays.position[idx])),
        'scene overlay toggle mutated camera pose',
      );

      const vpBefore = engine.getViewportSize();
      const zoomBefore = afterOverlays.current.zoom;
      engine.resize(0, 0, 1);
      const vpFrozen = engine.getViewportSize();
      const snapFrozen = engine.getCameraPoseSnapshot();
      assert(
        vpFrozen.width === vpBefore.width && vpFrozen.height === vpBefore.height,
        `0x0 resize corrupted viewport: ${JSON.stringify(vpBefore)} -> ${JSON.stringify(vpFrozen)}`,
      );
      assert(
        Object.is(snapFrozen.current.zoom, zoomBefore),
        `0x0 resize corrupted zoom: ${zoomBefore} -> ${snapFrozen.current.zoom}`,
      );
      engine.resize(1280, 720, 1);

      engine.setSceneOverlays(initialOverlays);
      engine.setDisplayPreferences(initialPrefs);
      engine.driveToAnchor('threeQuarter', { immediate: true });
      engine.cameraController.update(1 / 60);

      return {
        anchorCount: CAMERA_ANCHOR_IDS.length,
        bottomPosition: bottomSnap.position.map((v) => Number(v.toFixed(3))),
        diffuserPosition: diffuserSnap.position.map((v) => Number(v.toFixed(3))),
        overlayPoseRevisionPreserved: beforeOverlays.poseRevision === afterOverlays.poseRevision,
        zeroResizeFrozen: true,
        poseChangeEvents: poseReasons.length,
        snapshots,
      };
    } finally {
      unsubscribe();
    }
  });

  await section('r3-2/dynamic-dimension-sweep-zero-cpu-rebuild', async () => {
    const car = engine.getCar() as ReturnType<typeof engine.getCar> & {
      getBuildStats?: () => { geometryBuilds: number; updateDimsCalls: number; raycasterCalls: number; uniformWrites: number };
    };
    assert(car, 'car missing');
    const beforeStats = car.getBuildStats?.();
    const uniformCount = car.deformHooks.getUniformCount();
    assert(uniformCount < 16, `expected < 16 deform float uniforms, got ${uniformCount}`);

    const sweeps: CompiledChassisDimsV1[] = [
      makeDims({ wheelbase: 3.20, trackFront: 1.45, trackRear: 1.40, wheelRadius: 0.33, tireWidthF: 0.24, tireWidthR: 0.34 }),
      makeDims({ wheelbase: 3.40, trackFront: 1.60, trackRear: 1.51, wheelRadius: 0.355, tireWidthF: 0.28, tireWidthR: 0.375 }),
      makeDims({ wheelbase: 3.65, trackFront: 1.68, trackRear: 1.60, wheelRadius: 0.37, tireWidthF: 0.31, tireWidthR: 0.41 }),
      makeDims({ wheelbase: 3.90, trackFront: 1.75, trackRear: 1.70, wheelRadius: 0.38, tireWidthF: 0.34, tireWidthR: 0.44 }),
      makeDims({ wheelbase: 3.40, trackFront: 1.60, trackRear: 1.51, wheelRadius: 0.355, tireWidthF: 0.28, tireWidthR: 0.375 }),
    ];
    const updateTimesMs: number[] = [];
    const sweepGpuDraws: number[] = [];
    const gpuProbe = getGpuProbe();
    runtimeInst.inBuildOrUpdate = true;
    for (const d of sweeps) {
      const snap = translateTrackGeometrySnapshotForDims(defaultSnapshot, d);
      const t0 = performance.now();
      engine.setTrackGeometry(snap);
      updateTimesMs.push(performance.now() - t0);
      await waitAnimationFrames(1);
      gpuProbe?.reset();
      const st = await engine.renderFrame(null, 1 / 60);
      await waitAnimationFrames(1);
      const gpuSnap = gpuProbe?.snapshot() ?? null;
      assert(st.triangles > 0, `sweep frame rendered 0 triangles for dims ${JSON.stringify(d)}`);
      assert(
        gpuSnap !== null && gpuSnap.webgpu.totalDraws > 0,
        `sweep frame submitted 0 WebGPU draws for dims ${JSON.stringify(d)}`,
      );
      sweepGpuDraws.push(gpuSnap.webgpu.totalDraws);
    }
    runtimeInst.inBuildOrUpdate = false;
    engine.setTrackGeometry(defaultSnapshot);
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
      sweepGpuDraws,
      updateTimesMs: updateTimesMs.map((v) => Number(v.toFixed(3))),
    };
  });

  await section('r3-2/live-scene-and-suspension-probes-extreme-dims', async () => {
    const extremes: Array<{ label: string; dims: CompiledChassisDimsV1 }> = [
      { label: 'min', dims: makeDims({ wheelbase: 3.20, trackFront: 1.45, trackRear: 1.40, wheelRadius: 0.33, tireWidthF: 0.24, tireWidthR: 0.34 }) },
      { label: 'default', dims: makeDims() },
      { label: 'max', dims: makeDims({ wheelbase: 3.90, trackFront: 1.75, trackRear: 1.70, wheelRadius: 0.38, tireWidthF: 0.34, tireWidthR: 0.44 }) },
    ];
    runtimeInst.inProbe = true;
    const results: Record<string, unknown> = {};
    try {
      for (const ex of extremes) {
        const sc = engine.runSceneProbe({ dims: ex.dims, steerDeg: [0, 18, -18] });
        const pk = engine.runSuspensionPackagingProbe({ dims: ex.dims, steerDeg: [0, 18, -18] });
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
    const gpuProbe = getGpuProbe();
    engine.setQualityPreset('balanced');
    const baselineOverlays = makeSceneOverlays({
      opaqueBody: true,
      showLoads: false,
      showTireForces: false,
      showCG: false,
      showAeroCoP: false,
      showAeroFlow: false,
    });
    engine.setSceneOverlays(baselineOverlays);
    await waitAnimationFrames(1);
    gpuProbe?.reset();
    const normalStats = await engine.renderFrame(null, 1 / 60);
    await waitAnimationFrames(1);
    const normalGpu = gpuProbe?.snapshot() ?? null;
    console.log('[R3] normalGpu passes:', JSON.stringify(normalGpu?.webgpu));
    const normalVisible = engine.getVisibleDrawCallCount();
    assert(normalVisible <= 28, `normal visible draw calls ${normalVisible} > 28`);
    assert(normalStats.mainSceneDrawCalls <= 28, `normal mainSceneDrawCalls ${normalStats.mainSceneDrawCalls} > 28`);
    assert(normalGpu !== null && normalGpu.webgpu.totalDraws > 0, 'normal frame recorded 0 WebGPU draws');
    assert(
      normalGpu.webgpu.mainSceneDraws > 0 && normalGpu.webgpu.mainSceneDraws <= 28,
      `normal GPU main-scene draws ${normalGpu.webgpu.mainSceneDraws} outside (0, 28]`,
    );
    assert(normalGpu.webgpu.shadowDraws > 0, `normal shadow pass draws must be > 0, got ${normalGpu.webgpu.shadowDraws}`);

    await waitAnimationFrames(1);
    const repeatNormalStats = await engine.renderFrame(null, 1 / 60);
    await waitAnimationFrames(1);
    assert(
      repeatNormalStats.drawCalls === normalStats.drawCalls,
      `single-frame drawCalls drifted across identical frames: ${normalStats.drawCalls} -> ${repeatNormalStats.drawCalls}`,
    );

    engine.setSceneOverlays({ ...baselineOverlays, opaqueBody: false });
    await waitAnimationFrames(1);
    gpuProbe?.reset();
    const xrayStats = await engine.renderFrame(null, 1 / 60);
    await waitAnimationFrames(1);
    const xrayGpu = gpuProbe?.snapshot() ?? null;
    const xrayVisible = engine.getVisibleDrawCallCount();
    assert(xrayVisible <= 28, `xray visible draw calls ${xrayVisible} > 28`);
    assert(xrayStats.mainSceneDrawCalls <= 28, `xray mainSceneDrawCalls ${xrayStats.mainSceneDrawCalls} > 28`);
    assert(xrayGpu !== null && xrayGpu.webgpu.totalDraws > 0, 'xray frame recorded 0 WebGPU draws');
    assert(
      xrayGpu.webgpu.mainSceneDraws > 0 && xrayGpu.webgpu.mainSceneDraws <= 28,
      `xray GPU main-scene draws ${xrayGpu.webgpu.mainSceneDraws} outside (0, 28]`,
    );

    engine.setSceneOverlays(initialOverlays);
    await waitAnimationFrames(1);
    await engine.renderFrame(null, 1 / 60);
    await waitAnimationFrames(1);
    return {
      normalVisible,
      normalRendererCalls: normalStats.drawCalls,
      normalBreakdown: normalStats.drawCallBreakdown,
      normalGpu: {
        renderPasses: normalGpu.webgpu.renderPassCount,
        mainSceneDraws: normalGpu.webgpu.mainSceneDraws,
        shadowDraws: normalGpu.webgpu.shadowDraws,
        postDraws: normalGpu.webgpu.postDraws,
        totalDraws: normalGpu.webgpu.totalDraws,
      },
      xrayVisible,
      xrayRendererCalls: xrayStats.drawCalls,
      xrayBreakdown: xrayStats.drawCallBreakdown,
      xrayGpu: {
        renderPasses: xrayGpu.webgpu.renderPassCount,
        mainSceneDraws: xrayGpu.webgpu.mainSceneDraws,
        shadowDraws: xrayGpu.webgpu.shadowDraws,
        postDraws: xrayGpu.webgpu.postDraws,
        totalDraws: xrayGpu.webgpu.totalDraws,
      },
      estimate: engine.getCar()?.getDrawCallEstimate(),
    };
  });

  await section('r3-3/quality-presets-and-timing', async () => {
    const gpuProbe = getGpuProbe();
    const isFallbackAdapter = Boolean(
      (gpuInfo.adapter as { info?: { isFallbackAdapter?: boolean } } | null)?.info?.isFallbackAdapter,
    );

    const presetResults: Record<
      string,
      {
        triangles: number;
        passCount: number;
        gpuRenderPassCount: number;
        gpuPostPassCount: number;
        gpuMainSceneColorAttachments: number;
        gpuTotalDraws: number;
        gtaoResolutionScale: number;
        gtaoSamples: number;
        dprCap: number;
        backingSizeAtDpr2: [number, number];
        timerQuerySupported: boolean;
        cpuSubmit: ReturnType<typeof summarizeTiming>;
        gpuFrame: ReturnType<typeof summarizeTiming> | null;
      }
    > = {};

    for (const preset of ['balanced', 'performance', 'ultra'] as QualityPreset[]) {
      const presetT0 = performance.now();
      engine.setQualityPreset(preset);
      engine.resize(1280, 720, 2);
      const canvas = engine.getRenderer()?.domElement as HTMLCanvasElement | undefined;
      const backingSizeAtDpr2: [number, number] = [canvas?.width ?? 0, canvas?.height ?? 0];
      engine.resize(1280, 720, 1);

      for (let w = 0; w < 30; w += 1) {
        await engine.renderFrame(null, 1 / 60);
        await waitAnimationFrames(1);
      }
      const cpuTimes: number[] = [];
      const gpuTimes: number[] = [];
      let lastTriangles = 0;
      let lastGpuSnap: GpuProbeSnapshot | null = null;
      for (let i = 0; i < 30; i += 1) {
        if (i === 29) gpuProbe?.reset();
        const st = await engine.renderFrame(null, 1 / 60);
        await waitAnimationFrames(1);
        if (i === 29) lastGpuSnap = gpuProbe?.snapshot() ?? null;
        lastTriangles = st.triangles;
        cpuTimes.push(st.cpuFrameMs);
        if (st.gpuFrameMs !== null && Number.isFinite(st.gpuFrameMs)) {
          gpuTimes.push(st.gpuFrameMs);
        }
      }
      assert(lastTriangles > 0, `preset ${preset} rendered 0 triangles (possible device lost)`);
      assert(lastGpuSnap !== null && lastGpuSnap.webgpu.totalDraws > 0, `preset ${preset} submitted 0 GPU draws`);
      const ppTiming = engine.getPostProcessing()?.getTimingStats() ?? null;
      const passCount = engine.getPostProcessing()?.getPassCount?.() ?? 0;
      const qCfg = QUALITY_PRESETS[preset];
      presetResults[preset] = {
        triangles: lastTriangles,
        passCount,
        gpuRenderPassCount: lastGpuSnap.webgpu.renderPassCount,
        gpuPostPassCount: lastGpuSnap.webgpu.postPassCount,
        gpuMainSceneColorAttachments: lastGpuSnap.webgpu.mainSceneColorAttachments,
        gpuTotalDraws: lastGpuSnap.webgpu.totalDraws,
        gtaoResolutionScale: qCfg.gtaoResolutionScale,
        gtaoSamples: qCfg.gtaoSamples,
        dprCap: qCfg.dprCap,
        backingSizeAtDpr2,
        timerQuerySupported: ppTiming?.timerQuerySupported ?? false,
        cpuSubmit: summarizeTiming(cpuTimes),
        gpuFrame: gpuTimes.length > 0 ? summarizeTiming(gpuTimes) : null,
      };
      console.log(
        `[R3] preset ${preset} done in ${(performance.now() - presetT0).toFixed(0)} ms`,
        JSON.stringify({
          tris: lastTriangles,
          passCount,
          gpuPasses: lastGpuSnap.webgpu.renderPassCount,
          mrt: lastGpuSnap.webgpu.mainSceneColorAttachments,
          cpuP95: presetResults[preset]!.cpuSubmit.p95Ms,
        }),
      );
    }

    const pUltra = presetResults.ultra!;
    const pBalanced = presetResults.balanced!;
    const pPerf = presetResults.performance!;
    assert(
      pBalanced.passCount > pPerf.passCount,
      `balanced passCount (${pBalanced.passCount}) must exceed performance (${pPerf.passCount})`,
    );
    assert(
      pBalanced.gpuRenderPassCount > pPerf.gpuRenderPassCount,
      `balanced GPU render passes (${pBalanced.gpuRenderPassCount}) must exceed performance (${pPerf.gpuRenderPassCount})`,
    );
    assert(
      pBalanced.gpuMainSceneColorAttachments === 2 && pPerf.gpuMainSceneColorAttachments === 1,
      `expected MRT color attachments balanced=2 performance=1, got balanced=${pBalanced.gpuMainSceneColorAttachments} performance=${pPerf.gpuMainSceneColorAttachments}`,
    );
    assert(
      pUltra.gtaoResolutionScale > pBalanced.gtaoResolutionScale && pUltra.gtaoSamples > pBalanced.gtaoSamples,
      'ultra GTAO scale/samples must strictly exceed balanced',
    );
    assert(
      pUltra.backingSizeAtDpr2[0] > pBalanced.backingSizeAtDpr2[0] &&
        pBalanced.backingSizeAtDpr2[0] > pPerf.backingSizeAtDpr2[0],
      `expected backing canvas width ultra > balanced > performance at dpr=2, got ${JSON.stringify({
        ultra: pUltra.backingSizeAtDpr2,
        balanced: pBalanced.backingSizeAtDpr2,
        performance: pPerf.backingSizeAtDpr2,
      })}`,
    );

    engine.setQualityPreset('balanced');
    engine.resize(1920, 1080, 1);
    const canvas1080 = engine.getRenderer()?.domElement as HTMLCanvasElement | undefined;
    assert(
      canvas1080?.width === 1920 && canvas1080?.height === 1080,
      `1080p canvas dimensions mismatch: ${canvas1080?.width}x${canvas1080?.height}`,
    );
    for (let w = 0; w < 30; w += 1) {
      await engine.renderFrame(null, 1 / 60);
      await waitAnimationFrames(1);
    }
    const cpu1080: number[] = [];
    const gpu1080: number[] = [];
    let tris1080 = 0;
    let gpuSnap1080: GpuProbeSnapshot | null = null;
    for (let i = 0; i < 30; i += 1) {
      if (i === 29) gpuProbe?.reset();
      const st = await engine.renderFrame(null, 1 / 60);
      await waitAnimationFrames(1);
      if (i === 29) gpuSnap1080 = gpuProbe?.snapshot() ?? null;
      tris1080 = st.triangles;
      cpu1080.push(st.cpuFrameMs);
      if (st.gpuFrameMs !== null && Number.isFinite(st.gpuFrameMs)) {
        gpu1080.push(st.gpuFrameMs);
      }
    }
    assert(tris1080 > 0, '1080p balanced rendered 0 triangles');
    assert(gpuSnap1080 !== null && gpuSnap1080.webgpu.totalDraws > 0, '1080p balanced recorded 0 GPU draws');

    const timerQuerySupported = engine.getPostProcessing()?.getTimingStats()?.timerQuerySupported ?? false;
    const gpuSummary1080 = gpu1080.length > 0 ? summarizeTiming(gpu1080) : null;
    let hardwareGpuGateStatus: 'PASS' | 'DEFERRED_NO_HW_GPU';
    if (!isFallbackAdapter && timerQuerySupported) {
      assert(
        gpuSummary1080 !== null && gpuSummary1080.samples >= 30,
        `1080p balanced hardware GPU timer-query sample floor violated: expected >= 30 samples, got ${gpuSummary1080?.samples ?? 0}`,
      );
      assert(
        gpuSummary1080.p95Ms <= 3.5,
        `1080p balanced hardware GPU p95 ${gpuSummary1080.p95Ms} ms > 3.5 ms`,
      );
      hardwareGpuGateStatus = 'PASS';
    } else if (!isFallbackAdapter && gpuSummary1080 !== null) {
      assert(
        gpuSummary1080.samples >= 30,
        `1080p balanced hardware GPU timing sample floor violated: expected >= 30 samples, got ${gpuSummary1080.samples}`,
      );
      assert(
        gpuSummary1080.p95Ms <= 3.5,
        `1080p balanced hardware GPU p95 ${gpuSummary1080.p95Ms} ms > 3.5 ms`,
      );
      hardwareGpuGateStatus = 'PASS';
    } else {
      hardwareGpuGateStatus = 'DEFERRED_NO_HW_GPU';
    }

    engine.resize(1280, 720, 1);
    engine.setQualityPreset('balanced');
    engine.setSceneOverlays(initialOverlays);
    engine.setDisplayPreferences(initialPrefs);
    await waitAnimationFrames(1);
    await engine.renderFrame(null, 1 / 60);

    const domCheck = checkDomOverlays();
    assert(
      domCheck.ok,
      `DOM overlay check failed (non-empty DOM + zero backdrop-filter/mix-blend-mode required): ${JSON.stringify(domCheck)}`,
    );
    return {
      presets: presetResults,
      balanced1080p: {
        width: 1920,
        height: 1080,
        dpr: 1,
        triangles: tris1080,
        gpuRenderPassCount: gpuSnap1080.webgpu.renderPassCount,
        gpuTotalDraws: gpuSnap1080.webgpu.totalDraws,
        timerQuerySupported,
        cpuSubmit: summarizeTiming(cpu1080),
        gpuFrame: gpuSummary1080,
        hardwareGpuGateStatus,
      },
      hardwareGpuGateStatus,
      domOverlays: domCheck,
    };
  });

  await section('r3-4/wasm-physics-fx-rest-brake-kerb-and-isolation', async () => {
    const wasm = await ensureWasmReady();
    const protocolVer = wasm.init();
    assert(protocolVer === 6, `expected v0.11.0 WASM protocol version 6, got ${protocolVer}`);

    const fxAllOnOverlays = makeSceneOverlays({
      opaqueBody: true,
      showLoads: true,
      showTireForces: true,
      showAeroCoP: true,
      showCG: true,
      showAeroFlow: true,
    });
    const fxAllOnPrefs = makeDisplayPreferences({
      showBrakeGlow: true,
      showSparks: true,
      showTireMarks: true,
    });

    console.log('[R3] r3-4 step 1: rest (steady_point)');
    const restReq: EpisodeSolveRequest = {
      episodeEpoch: 1,
      tracks: [
        {
          id: 'rest',
          label: 'Rest',
          vehicle: createDefaultVehicleSpecV1(),
          setup: createDefaultSetupV1(),
        },
      ],
      boundary: {
        speedKph: 0,
        targetLatG: 0,
        slopeDeg: 0,
        bankDeg: 0,
        surfaceGrip: 1.4,
        speedHold: false,
      },
      excitation: null,
      stepHz: 500,
      seed: 17,
      chunkSamples: 64,
    };
    const restSolved = await solveEpisodeWithWasm(restReq);
    const restTrack = restSolved.bundle.tracks[0]!;
    assert(restTrack.sampleCount === 1, `expected steady_point sampleCount=1, got ${restTrack.sampleCount}`);
    assert(restTrack.terminationKind === 'steady_point', `expected steady_point, got ${restTrack.terminationKind}`);
    const restFrames = extractTrackFrames(restTrack.framesF64, restTrack.sampleCount);
    const restFrame = restFrames[0]!;
    savedRestFrame = cloneFrame(restFrame);
    savedRestGeometry = restTrack.geometrySnapshot;

    engine.setTrackGeometry(restTrack.geometrySnapshot);
    engine.setSceneOverlays(fxAllOnOverlays);
    engine.setDisplayPreferences(fxAllOnPrefs);
    engine.getFx()?.reset();
    const restRenderStats = await engine.renderFrame(restFrame, 0.01);
    console.log('[R3] r3-4 step 1 done, triangles =', restRenderStats.triangles);
    const restFx = restRenderStats.fxStats;
    assert(restFx.brakeGlowIntensities.every((v) => v === 0), `brakeGlow active at rest: ${JSON.stringify(restFx.brakeGlowIntensities)}`);
    assert(restFx.activeSparks === 0, `sparks active at rest: ${restFx.activeSparks}`);
    assert(restFx.activeTireMarks === 0, `tireMarks active at rest: ${restFx.activeTireMarks}`);
    assert(restFx.activeSmokePuffs === 0, `smoke active at rest: ${restFx.activeSmokePuffs}`);
    assert(restFx.activeStreamlines === 0, `streamlines active at rest: ${restFx.activeStreamlines}`);

    console.log('[R3] r3-4 step 2: heavyBrake 300kph');
    const brakeExcitation: ExcitationFunctionsV1 = {
      domain: 'time_t',
      span: 2.8,
      road: null,
      grip: null,
      aero: null,
      driver: {
        steerDeg: null,
        throttle: {
          keyframes: [
            { x: 0, y: 0 },
            { x: 2.8, y: 0 },
          ],
          segments: [{ kind: 'linear' }],
          clampOutside: true,
        },
        brake: {
          keyframes: [
            { x: 0, y: 0 },
            { x: 0.12, y: 0.38 },
            { x: 1.6, y: 0.38 },
            { x: 1.8, y: 0.48 },
            { x: 2.8, y: 0.48 },
          ],
          segments: [{ kind: 'linear' }, { kind: 'linear' }, { kind: 'linear' }, { kind: 'linear' }],
          clampOutside: true,
        },
      },
    };
    const brakeReq: EpisodeSolveRequest = {
      episodeEpoch: 2,
      tracks: [
        {
          id: 'heavy-brake',
          label: 'Heavy Brake 300kph',
          vehicle: createDefaultVehicleSpecV1(),
          setup: createDefaultSetupV1(),
        },
      ],
      boundary: {
        speedKph: 300,
        targetLatG: 0,
        slopeDeg: 0,
        bankDeg: 0,
        surfaceGrip: 1.4,
        speedHold: false,
      },
      excitation: brakeExcitation,
      stepHz: 500,
      seed: 17,
      chunkSamples: 64,
    };
    const brakeSolved = await solveEpisodeWithWasm(brakeReq);
    const brakeTrack = brakeSolved.bundle.tracks[0]!;
    assert(brakeTrack.sampleCount >= 50, `heavyBrake sampleCount too small: ${brakeTrack.sampleCount}`);
    const brakeFrames = extractTrackFrames(brakeTrack.framesF64, brakeTrack.sampleCount);

    engine.setTrackGeometry(brakeTrack.geometrySnapshot);
    engine.setSceneOverlays(fxAllOnOverlays);
    engine.setDisplayPreferences(fxAllOnPrefs);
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

    const brakeStepLimit = Math.min(brakeFrames.length, 320);
    for (let i = 0; i < brakeStepLimit; i += 1) {
      const f = brakeFrames[i]!;
      const st = await engine.renderFrame(f, 0.01);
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
    }
    console.log(
      '[R3] r3-4 step 2 done, maxFrontTempC =',
      maxFrontTempC.toFixed(1),
      'termination =',
      brakeTrack.terminationKind,
      'bestScore =',
      bestBrakeScore.toFixed(1),
    );
    assert(maxFrontTempC > 350, `heavyBrake front brake disc temp ${maxFrontTempC.toFixed(1)}C <= 350C`);
    assert(maxBrakeGlow > 0, `heavyBrake brakeGlow intensity ${maxBrakeGlow} <= 0`);
    assert(
      peakLockOrSlide && (peakMarks > 0 || peakSmoke > 0),
      `heavyBrake lockup smoke/marks did not fire: lockOrSlide=${peakLockOrSlide} marks=${peakMarks} smoke=${peakSmoke}`,
    );
    assert(peakStreamlines > 0, `heavyBrake aero streamlines did not fire: ${peakStreamlines}`);
    savedBrakeFrames = bestBrakeWindow.length > 0 ? bestBrakeWindow : brakeFrames.slice(0, 60).map(cloneFrame);
    savedBrakeGeometry = brakeTrack.geometrySnapshot;

    console.log('[R3] r3-4 step 3: highSpeedKerb 290kph');
    const kerbBumpCurve = {
      keyframes: [
        { x: 0.08, y: 0 },
        { x: 0.36, y: 0 },
      ],
      segments: [{ kind: 'bump' as const, amplitude: 38 }],
      clampOutside: false,
    };
    const kerbExcitation: ExcitationFunctionsV1 = {
      domain: 'time_t',
      span: 0.6,
      road: {
        dispatchMode: 'all',
        corners: [kerbBumpCurve, kerbBumpCurve, kerbBumpCurve, kerbBumpCurve],
      },
      grip: null,
      aero: null,
      driver: null,
    };
    const kerbSetup = {
      ...createDefaultSetupV1(),
      bumpStopGapF: 16,
      bumpStopGapR: 20,
      aeroLevel: 85,
      torsionRateF: 2400,
      torsionRateR: 2400,
    };
    const kerbReq: EpisodeSolveRequest = {
      episodeEpoch: 3,
      tracks: [
        {
          id: 'high-speed-kerb',
          label: 'High Speed Kerb 290kph',
          vehicle: createDefaultVehicleSpecV1(),
          setup: kerbSetup,
        },
      ],
      boundary: {
        speedKph: 290,
        targetLatG: 0,
        slopeDeg: 0,
        bankDeg: 0,
        surfaceGrip: 1.4,
        speedHold: true,
      },
      excitation: kerbExcitation,
      stepHz: 500,
      seed: 17,
      chunkSamples: 64,
    };
    const kerbSolved = await solveEpisodeWithWasm(kerbReq);
    const kerbTrack = kerbSolved.bundle.tracks[0]!;
    assert(kerbTrack.sampleCount >= 30, `highSpeedKerb sampleCount too small: ${kerbTrack.sampleCount}`);
    const kerbFrames = extractTrackFrames(kerbTrack.framesF64, kerbTrack.sampleCount);

    engine.setTrackGeometry(kerbTrack.geometrySnapshot);
    engine.setSceneOverlays(fxAllOnOverlays);
    engine.setDisplayPreferences(fxAllOnPrefs);
    engine.getFx()?.reset();

    let maxBumpForce = 0;
    let peakSparks = 0;
    const kerbWindow: FrameTelemetryInput[] = [];
    let bestKerbWindow: FrameTelemetryInput[] = [];
    let bestKerbSparks = 0;
    const kerbStepLimit = Math.min(kerbFrames.length, 150);
    for (let i = 0; i < kerbStepLimit; i += 1) {
      const f = kerbFrames[i]!;
      const st = await engine.renderFrame(f, 0.01);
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
    }
    console.log('[R3] r3-4 step 3 done, maxBumpForce =', maxBumpForce.toFixed(1), 'peakSparks =', peakSparks);
    assert(maxBumpForce > 0, `highSpeedKerb bumpStopForce ${maxBumpForce} <= 0`);
    assert(peakSparks > 0, `highSpeedKerb bottoming sparks did not trigger (${peakSparks})`);
    savedKerbFrames = bestKerbWindow.length > 0 ? bestKerbWindow : kerbFrames.slice(0, 60).map(cloneFrame);
    savedKerbGeometry = kerbTrack.geometrySnapshot;

    const runDeterministicSequence = async (fxEnabled: boolean) => {
      const isoReq: EpisodeSolveRequest = {
        episodeEpoch: 42,
        tracks: [
          {
            id: 'iso-brake',
            label: 'Isolation Brake',
            vehicle: createDefaultVehicleSpecV1(),
            setup: createDefaultSetupV1(),
          },
        ],
        boundary: {
          speedKph: 300,
          targetLatG: 0,
          slopeDeg: 0,
          bankDeg: 0,
          surfaceGrip: 1.4,
          speedHold: false,
        },
        excitation: {
          ...brakeExcitation,
          span: 0.6,
          driver: {
            steerDeg: null,
            throttle: {
              keyframes: [{ x: 0, y: 0 }, { x: 0.6, y: 0 }],
              segments: [{ kind: 'linear' }],
              clampOutside: true,
            },
            brake: {
              keyframes: [{ x: 0, y: 0 }, { x: 0.08, y: 1.0 }, { x: 0.6, y: 1.0 }],
              segments: [{ kind: 'linear' }, { kind: 'linear' }],
              clampOutside: true,
            },
          },
        },
        stepHz: 500,
        seed: 42,
        chunkSamples: 64,
      };
      const solved = await solveEpisodeWithWasm(isoReq);
      const tr = solved.bundle.tracks[0]!;
      const frames = extractTrackFrames(tr.framesF64, tr.sampleCount).slice(0, 50);
      engine.setTrackGeometry(tr.geometrySnapshot);
      engine.setSceneOverlays(makeSceneOverlays({ showAeroFlow: fxEnabled }));
      engine.setDisplayPreferences(
        makeDisplayPreferences({
          showBrakeGlow: fxEnabled,
          showSparks: fxEnabled,
          showTireMarks: fxEnabled,
        }),
      );
      engine.getFx()?.reset();
      const passCount = engine.getFx()?.getActivePassCount() ?? -1;
      for (const f of frames) {
        await engine.renderFrame(f, 0.01);
      }
      return {
        passCount,
        recorded: frames,
        rawBytes: solved.rawBytes,
      };
    };

    const fxOn = await runDeterministicSequence(true);
    const fxOff = await runDeterministicSequence(false);
    assert(fxOn.passCount >= 4, `expected >= 4 active FX passes when ON, got ${fxOn.passCount}`);
    assert(fxOff.passCount === 0, `expected 0 active FX passes when OFF, got ${fxOff.passCount}`);
    const bitCmp = compareFramesBitExact(fxOn.recorded, fxOff.recorded);
    assert(bitCmp.ok, `FX toggle changed physics frames: ${JSON.stringify(bitCmp)}`);
    assert(compareBytesExact(fxOn.rawBytes, fxOff.rawBytes), 'FX toggle changed FS02 bundle bytes');

    engine.setTrackGeometry(savedRestGeometry ?? defaultSnapshot);
    engine.setSceneOverlays(initialOverlays);
    engine.setDisplayPreferences(initialPrefs);
    engine.getFx()?.reset();
    await engine.renderFrame(savedRestFrame, 0.01);

    return {
      wasmProtocolVersion: protocolVer,
      restTermination: restTrack.terminationKind,
      restFx,
      heavyBrake: {
        termination: brakeTrack.terminationKind,
        settlingTimeS: brakeTrack.settlingTimeS,
        sampleCount: brakeTrack.sampleCount,
        maxFrontTempC: Number(maxFrontTempC.toFixed(2)),
        maxBrakeGlow: Number(maxBrakeGlow.toFixed(3)),
        peakSmoke,
        peakMarks,
        peakStreamlines,
        peakLockOrSlide,
        sampleFx: bestBrakeStats ? (bestBrakeStats as RenderFrameStats).fxStats : null,
      },
      kerbBottoming: {
        termination: kerbTrack.terminationKind,
        sampleCount: kerbTrack.sampleCount,
        maxBumpForceN: Number(maxBumpForce.toFixed(1)),
        peakSparks,
      },
      isolation: {
        fxOnPassCount: fxOn.passCount,
        fxOffPassCount: fxOff.passCount,
        bitExactFrames: bitCmp.comparedFrames,
        fs02BytesBitExact: true,
      },
    };
  });

  void FRAME_EXTENSION_OFFSETS.aero_cop_road;

  return {
    ok: checks.every((c) => c.ok) && windowErrors.length === 0,
    gpuInfo,
    checks,
    windowErrors: [...windowErrors],
  };
}

async function showDefaultOverview() {
  assert(liveEngine, 'liveEngine missing');
  liveEngine.setQualityPreset('balanced');
  if (savedRestGeometry) {
    liveEngine.setTrackGeometry(savedRestGeometry);
  }
  liveEngine.setSceneOverlays(
    makeSceneOverlays({
      opaqueBody: true,
      showLoads: false,
      showTireForces: false,
      showAeroCoP: false,
      showCG: false,
      showAeroFlow: true,
    }),
  );
  liveEngine.setDisplayPreferences(
    makeDisplayPreferences({
      showBrakeGlow: true,
      showSparks: true,
      showTireMarks: true,
    }),
  );
  liveEngine.getFx()?.reset();
  liveEngine.driveToAnchor('threeQuarter', { immediate: true });
  liveEngine.cameraController.update(1 / 60);
  await waitAnimationFrames(2);
  const st = await liveEngine.renderFrame(savedRestFrame, 0.002);
  await waitAnimationFrames(2);
  return { drawCalls: st.drawCalls, drawCallBreakdown: st.drawCallBreakdown, triangles: st.triangles };
}

async function showXrayCutaway() {
  assert(liveEngine, 'liveEngine missing');
  liveEngine.setQualityPreset('balanced');
  if (savedRestGeometry) {
    liveEngine.setTrackGeometry(savedRestGeometry);
  }
  liveEngine.setSceneOverlays(
    makeSceneOverlays({
      opaqueBody: false,
      showLoads: true,
      showTireForces: false,
      showAeroCoP: false,
      showCG: true,
      showAeroFlow: false,
    }),
  );
  liveEngine.setDisplayPreferences(
    makeDisplayPreferences({
      showBrakeGlow: false,
      showSparks: false,
      showTireMarks: false,
    }),
  );
  liveEngine.getFx()?.reset();
  liveEngine.driveToAnchor('threeQuarter', { immediate: true });
  liveEngine.cameraController.update(1 / 60);
  await waitAnimationFrames(2);
  const st = await liveEngine.renderFrame(savedRestFrame, 0.002);
  await waitAnimationFrames(2);
  return { drawCalls: st.drawCalls, drawCallBreakdown: st.drawCallBreakdown, triangles: st.triangles };
}

async function showBottomView() {
  assert(liveEngine, 'liveEngine missing');
  liveEngine.setQualityPreset('balanced');
  if (savedRestGeometry) {
    liveEngine.setTrackGeometry(savedRestGeometry);
  }
  liveEngine.setSceneOverlays(
    makeSceneOverlays({
      opaqueBody: true,
      elasticLayer: true,
      linkageLayer: true,
      showLoads: true,
      showTireForces: true,
      showAeroCoP: true,
      showCG: true,
      showAeroFlow: false,
    }),
  );
  liveEngine.setDisplayPreferences(
    makeDisplayPreferences({
      showBrakeGlow: false,
      showSparks: false,
      showTireMarks: false,
    }),
  );
  liveEngine.getFx()?.reset();
  liveEngine.driveToAnchor('bottom', { immediate: true });
  liveEngine.cameraController.update(1 / 60);
  await waitAnimationFrames(2);
  const frameToRender = savedBrakeFrames[Math.floor(savedBrakeFrames.length / 2)] ?? savedRestFrame;
  const st = await liveEngine.renderFrame(frameToRender, 0.002);
  await waitAnimationFrames(2);

  const camSnap = liveEngine.getCameraPoseSnapshot();
  const venue = liveEngine.getVenue();
  const gridDatum = venue?.root.getObjectByName('venue-grid-datum') as THREE.Mesh | undefined;
  const shakerDiscs = venue?.root.getObjectByName('venue-shaker-discs') as THREE.InstancedMesh | undefined;
  const loadsMesh = venue?.root.getObjectByName('venue-loads') as THREE.InstancedMesh | undefined;
  const tireForcesMesh = venue?.root.getObjectByName('venue-tireForces') as THREE.InstancedMesh | undefined;
  const gridMat = gridDatum?.material as THREE.Material | undefined;
  const discMat = shakerDiscs?.material as THREE.Material | undefined;

  const gridDatumFrontSide = Boolean(
    gridMat && gridMat.side === THREE.FrontSide && gridMat.transparent === true && gridMat.depthWrite === false,
  );
  const shakerDiscsVisible = Boolean(
    shakerDiscs && shakerDiscs.visible && discMat && discMat.side === THREE.DoubleSide,
  );
  const contactVectorsVisible = Boolean(
    loadsMesh && loadsMesh.visible && tireForcesMesh && tireForcesMesh.visible,
  );

  assert(camSnap.current.projection === 'orthographic', `bottom view projection must be orthographic, got ${camSnap.current.projection}`);
  assert(camSnap.position[1] < 0, `bottom view camera.y must be < 0, got ${camSnap.position[1]}`);
  assert(gridDatumFrontSide, 'bottom view datum grid must be FrontSide transparent with depthWrite=false');
  assert(shakerDiscsVisible, 'bottom view shaker target discs must be DoubleSide and visible');
  assert(contactVectorsVisible, 'bottom view load & contact-patch force vectors must be visible');

  return {
    drawCalls: st.drawCalls,
    drawCallBreakdown: st.drawCallBreakdown,
    triangles: st.triangles,
    projection: camSnap.current.projection,
    phi: Number(camSnap.current.phi.toFixed(5)),
    cameraPosition: camSnap.position.map((v) => Number(v.toFixed(3))),
    gridDatumFrontSide,
    shakerDiscsVisible,
    contactVectorsVisible,
  };
}

async function showHeavyBrakeFx() {
  assert(liveEngine && savedBrakeFrames.length > 0 && savedBrakeGeometry, 'brake pose missing');
  liveEngine.setQualityPreset('balanced');
  liveEngine.setTrackGeometry(savedBrakeGeometry);
  liveEngine.setSceneOverlays(
    makeSceneOverlays({
      opaqueBody: true,
      showLoads: false,
      showTireForces: false,
      showAeroCoP: false,
      showCG: false,
      showAeroFlow: true,
    }),
  );
  liveEngine.setDisplayPreferences(
    makeDisplayPreferences({
      showBrakeGlow: true,
      showSparks: true,
      showTireMarks: true,
    }),
  );
  liveEngine.getFx()?.reset();
  liveEngine.driveToAnchor('threeQuarter', { immediate: true });
  liveEngine.cameraController.orbitBy(0.55, 0.08);
  liveEngine.cameraController.zoomBy(0.66);
  liveEngine.cameraController.update(5.0);
  let st!: RenderFrameStats;
  for (let i = 0; i < savedBrakeFrames.length; i += 1) {
    if (i === savedBrakeFrames.length - 1) await waitAnimationFrames(2);
    st = await liveEngine.renderFrame(savedBrakeFrames[i]!, 0.01);
  }
  await waitAnimationFrames(2);
  return {
    drawCalls: st.drawCalls,
    drawCallBreakdown: st.drawCallBreakdown,
    triangles: st.triangles,
    fxStats: st.fxStats,
  };
}

async function showKerbSparksFx() {
  assert(liveEngine && savedKerbFrames.length > 0 && savedKerbGeometry, 'kerb pose missing');
  liveEngine.setQualityPreset('balanced');
  liveEngine.setTrackGeometry(savedKerbGeometry);
  liveEngine.setSceneOverlays(
    makeSceneOverlays({
      opaqueBody: true,
      showLoads: false,
      showTireForces: false,
      showAeroCoP: false,
      showCG: false,
      showAeroFlow: true,
    }),
  );
  liveEngine.setDisplayPreferences(
    makeDisplayPreferences({
      showBrakeGlow: true,
      showSparks: true,
      showTireMarks: true,
    }),
  );
  liveEngine.getFx()?.reset();
  liveEngine.driveToAnchor('threeQuarter', { immediate: true });
  liveEngine.cameraController.orbitBy(1.98, 0.14);
  liveEngine.cameraController.zoomBy(0.72);
  liveEngine.cameraController.update(5.0);
  let st!: RenderFrameStats;
  for (let i = 0; i < savedKerbFrames.length; i += 1) {
    if (i === savedKerbFrames.length - 1) await waitAnimationFrames(2);
    st = await liveEngine.renderFrame(savedKerbFrames[i]!, 0.01);
  }
  await waitAnimationFrames(2);
  return {
    drawCalls: st.drawCalls,
    drawCallBreakdown: st.drawCallBreakdown,
    triangles: st.triangles,
    fxStats: st.fxStats,
  };
}

async function runFallbackSmoke() {
  const checks: CheckEntry[] = [];
  const gpuInfo = await collectGpuInfo();
  const viewport = document.getElementById('viewport')!;
  const defaultSnapshot = createDefaultTrackGeometrySnapshot();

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
        detail: { error: formatSectionError(error) },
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
      initialTrackGeometry: defaultSnapshot,
      initialSceneOverlays: createDefaultSceneOverlays(),
      initialDisplayPreferences: createDefaultDisplayPreferences(),
      renderBackend: 'auto',
      qualityPreset: 'balanced',
      width: 1280,
      height: 720,
      devicePixelRatio: 1,
    });
    assert(engine.backend === 'webgl2', `expected fallback to webgl2, got ${engine.backend}`);
    assert(engine.scene.environment === null, 'scene.environment must be null in fallback');
    const gpuProbe = getGpuProbe();
    await waitAnimationFrames(1);
    gpuProbe?.reset();
    const st = await engine.renderFrame(null, 1 / 60);
    await waitAnimationFrames(1);
    const glBal = gpuProbe?.snapshot() ?? null;
    const vis = engine.getVisibleDrawCallCount();
    const balPassCount = engine.getPostProcessing()?.getPassCount?.() ?? 0;
    assert(vis <= 28, `fallback visible draw calls ${vis} > 28`);
    assert(st.triangles > 0, 'fallback rendered 0 triangles');
    assert(glBal !== null && glBal.webgl2.totalDraws > 0, `fallback WebGL2 recorded 0 draws: ${JSON.stringify(glBal)}`);
    assert(runtimeInst.pmremCalls === 0, `fallback runtime PMREM calls ${runtimeInst.pmremCalls} !== 0`);

    engine.setQualityPreset('performance');
    await waitAnimationFrames(1);
    gpuProbe?.reset();
    const stPerf = await engine.renderFrame(null, 1 / 60);
    await waitAnimationFrames(1);
    const glPerf = gpuProbe?.snapshot() ?? null;
    const perfPassCount = engine.getPostProcessing()?.getPassCount?.() ?? 0;
    assert(stPerf.triangles > 0, 'WebGL2 performance preset rendered 0 triangles');
    assert(perfPassCount < balPassCount, `WebGL2 performance passCount (${perfPassCount}) must be < balanced (${balPassCount})`);
    assert(glPerf !== null && glPerf.webgl2.totalDraws > 0, 'WebGL2 performance recorded 0 draws');

    engine.setQualityPreset('balanced');
    await waitAnimationFrames(1);
    gpuProbe?.reset();
    const stBal2 = await engine.renderFrame(null, 1 / 60);
    await waitAnimationFrames(1);
    const glBal2 = gpuProbe?.snapshot() ?? null;
    const bal2PassCount = engine.getPostProcessing()?.getPassCount?.() ?? 0;
    assert(stBal2.triangles === st.triangles, `WebGL2 balanced round-trip triangles mismatch: ${st.triangles} -> ${stBal2.triangles}`);
    assert(bal2PassCount === balPassCount, `WebGL2 balanced round-trip passCount mismatch: ${balPassCount} -> ${bal2PassCount}`);
    assert(glBal2 !== null && glBal2.webgl2.totalDraws > 0, 'WebGL2 balanced round-trip recorded 0 draws');

    engine.dispose();
    await engine.getPendingDisposePromise();
    const afterDispose = engine.lifecycle.getStats();
    assert(afterDispose.leakCount === 0, `fallback leakCount ${afterDispose.leakCount} !== 0`);
    return {
      backend: st.backend,
      visibleDrawCalls: vis,
      trianglesBalanced: st.triangles,
      trianglesPerformance: stPerf.triangles,
      trianglesBalancedReturn: stBal2.triangles,
      passCountBalanced: balPassCount,
      passCountPerformance: perfPassCount,
      passCountBalancedReturn: bal2PassCount,
      glDrawsBalanced: glBal.webgl2.totalDraws,
      glDrawsPerformance: glPerf.webgl2.totalDraws,
      glDrawsBalancedReturn: glBal2.webgl2.totalDraws,
      leakCount: afterDispose.leakCount,
    };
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
    await liveEngine.getPendingDisposePromise();
    liveEngine = null;
    await delay(100);
  }
  const gpuInfo = await collectGpuInfo();
  const hasWebGpuAdapter = Boolean(gpuInfo.adapter && !('error' in gpuInfo.adapter));
  assert(hasWebGpuAdapter, 'Backend switch check requires an active WebGPU adapter');

  const defaultSnapshot = createDefaultTrackGeometrySnapshot();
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
    initialTrackGeometry: defaultSnapshot,
    initialSceneOverlays: createDefaultSceneOverlays(),
    initialDisplayPreferences: createDefaultDisplayPreferences(),
    renderBackend: 'auto',
    qualityPreset: 'balanced',
    width: 320,
    height: 180,
    devicePixelRatio: 1,
  });
  const gpuProbe = getGpuProbe();
  try {
    assert(swEngine.backend === 'webgpu', `expected initial backend webgpu, got ${swEngine.backend}`);

    await waitAnimationFrames(1);
    gpuProbe?.reset();
    const s0 = await swEngine.renderFrame(null, 1 / 60);
    await waitAnimationFrames(1);
    const gpuPre = gpuProbe?.snapshot() ?? null;
    assert(s0.triangles > 0, 'pre-switch webgpu rendered 0 triangles');
    assert(s0.shadowDrawCalls > 0, `pre-switch shadowDrawCalls must be > 0, got ${s0.shadowDrawCalls}`);
    assert(
      gpuPre !== null && gpuPre.webgpu.shadowPassCount > 0 && gpuPre.webgpu.shadowDraws > 0,
      `pre-switch WebGPU shadow pass missing: ${JSON.stringify(gpuPre?.webgpu)}`,
    );

    const b1 = await swEngine.setRenderBackend('webgl2');
    assert(b1 === 'webgl2', `expected webgl2, got ${b1}`);
    await waitAnimationFrames(1);
    gpuProbe?.reset();
    const s1 = await swEngine.renderFrame(null, 1 / 60);
    await waitAnimationFrames(1);
    const gpuMid = gpuProbe?.snapshot() ?? null;
    assert(s1.backend === 'webgl2', 'renderFrame backend mismatch on webgl2');
    assert(
      s1.triangles === s0.triangles,
      `backend switch webgpu->webgl2 triangle mismatch (shadow drop?): pre=${s0.triangles} mid=${s1.triangles}`,
    );
    assert(
      s1.shadowDrawCalls === s0.shadowDrawCalls,
      `backend switch webgpu->webgl2 shadowDrawCalls mismatch: pre=${s0.shadowDrawCalls} mid=${s1.shadowDrawCalls}`,
    );
    assert(
      gpuMid !== null && gpuMid.webgl2.totalDraws > 0,
      `mid-switch WebGL2 recorded 0 draws: ${JSON.stringify(gpuMid?.webgl2)}`,
    );

    const b2 = await swEngine.setRenderBackend('webgpu');
    assert(b2 === 'webgpu', `expected webgpu after switch back, got ${b2}`);
    await waitAnimationFrames(1);
    gpuProbe?.reset();
    const s2 = await swEngine.renderFrame(null, 1 / 60);
    await waitAnimationFrames(1);
    const gpuPost = gpuProbe?.snapshot() ?? null;
    assert(s2.backend === 'webgpu', 'renderFrame backend mismatch after switch back to webgpu');
    assert(
      s2.triangles === s0.triangles,
      `backend switch webgpu->webgl2->webgpu triangle mismatch (R3-F04 shadow pass drop!): pre=${s0.triangles} post=${s2.triangles}`,
    );
    assert(
      s2.shadowDrawCalls === s0.shadowDrawCalls,
      `backend switch shadowDrawCalls mismatch: pre=${s0.shadowDrawCalls} post=${s2.shadowDrawCalls}`,
    );
    assert(
      gpuPost !== null &&
        gpuPost.webgpu.shadowPassCount === gpuPre.webgpu.shadowPassCount &&
        gpuPost.webgpu.shadowDraws === gpuPre.webgpu.shadowDraws,
      `backend switch WebGPU shadow pass parity failed: pre=${JSON.stringify(gpuPre.webgpu)} post=${JSON.stringify(gpuPost?.webgpu)}`,
    );

    return {
      ok: true,
      switchedToWebgl2: b1,
      switchedBack: b2,
      trianglesPreWebgpu: s0.triangles,
      trianglesMidWebgl2: s1.triangles,
      trianglesPostWebgpu: s2.triangles,
      shadowDrawCallsPre: s0.shadowDrawCalls,
      shadowDrawCallsMid: s1.shadowDrawCalls,
      shadowDrawCallsPost: s2.shadowDrawCalls,
      webgpuShadowPassesPre: gpuPre.webgpu.shadowPassCount,
      webgpuShadowPassesPost: gpuPost.webgpu.shadowPassCount,
      webgpuShadowDrawsPre: gpuPre.webgpu.shadowDraws,
      webgpuShadowDrawsPost: gpuPost.webgpu.shadowDraws,
      webgl2TotalDrawsMid: gpuMid.webgl2.totalDraws,
    };
  } finally {
    swEngine.dispose();
    await swEngine.getPendingDisposePromise();
    scratch.remove();
  }
}

type LifecycleProtoKind = 'geometries' | 'materials' | 'textures' | 'renderTargets';

interface LifecycleAuditState {
  scratch: HTMLDivElement;
  domNodesBefore: number;
  totalCycles: number;
  maxLeak: number;
  lastStatsBeforeDispose: LifecycleStats | null;
  lastStatsAfterDispose: LifecycleStats | null;
  activeSets: Record<LifecycleProtoKind, WeakSet<object>>;
  cycleCreatedMaterials: any[];
  createdCounts: Record<LifecycleProtoKind, number>;
  disposedCounts: Record<LifecycleProtoKind, number>;
  activeCounts: Record<LifecycleProtoKind, number>;
  threeInternalCounts: { renderTargetTemplateTextures: number; weakMapShadowMaterials: number };
  activeListeners: Map<EventTarget, Map<string, Set<unknown>>>;
  listenerStats: { adds: number; removes: number };
  assetByteCache: Map<string, Uint8Array>;
  assetFetcher: (url: string) => Promise<ArrayBuffer>;
  restore: () => void;
}

let lifecycleAudit: LifecycleAuditState | null = null;

function flushCycleShadowMaterials(audit: LifecycleAuditState): void {
  if (audit.cycleCreatedMaterials.length === 0) return;
  for (let i = 0; i < audit.cycleCreatedMaterials.length; i += 1) {
    const mat = audit.cycleCreatedMaterials[i];
    if (mat && mat.name === 'ShadowMaterial' && audit.activeSets.materials.delete(mat)) {
      audit.activeCounts.materials -= 1;
      audit.threeInternalCounts.weakMapShadowMaterials += 1;
    }
  }
  audit.cycleCreatedMaterials.length = 0;
}

function installPermanentLifecycleProtoHooks(): void {
  function hookProtoOnce(
    Ctor: { prototype: Record<string, any> },
    flag: string,
    kind: LifecycleProtoKind,
    onCreateExtra?: (audit: LifecycleAuditState, inst: any) => void,
    onDisposeExtra?: (audit: LifecycleAuditState, inst: any) => void,
  ): void {
    const proto = Ctor.prototype;
    const origDispose = proto.dispose as ((...args: unknown[]) => unknown) | undefined;
    const flagOverrides = new WeakMap<object, unknown>();
    Object.defineProperty(proto, flag, {
      configurable: true,
      get() {
        return this && typeof this === 'object' && flagOverrides.has(this)
          ? flagOverrides.get(this)
          : true;
      },
      set(v: unknown) {
        if (v !== true && this && typeof this === 'object') {
          flagOverrides.set(this, v);
        }
        const audit = lifecycleAudit;
        if (audit !== null && v === true && !audit.activeSets[kind].has(this)) {
          audit.activeSets[kind].add(this);
          audit.createdCounts[kind] += 1;
          audit.activeCounts[kind] += 1;
          onCreateExtra?.(audit, this);
        }
      },
    });
    if (typeof origDispose === 'function') {
      proto.dispose = function (...args: unknown[]) {
        const audit = lifecycleAudit;
        if (audit !== null) {
          if (audit.activeSets[kind].delete(this)) {
            audit.disposedCounts[kind] += 1;
            audit.activeCounts[kind] -= 1;
          }
          onDisposeExtra?.(audit, this);
        }
        return origDispose.apply(this, args);
      };
    }
  }

  hookProtoOnce(
    THREE.BufferGeometry as unknown as { prototype: Record<string, any> },
    'isBufferGeometry',
    'geometries',
  );
  hookProtoOnce(
    THREE.Material as unknown as { prototype: Record<string, any> },
    'isMaterial',
    'materials',
    (audit, inst) => {
      audit.cycleCreatedMaterials.push(inst);
    },
  );
  hookProtoOnce(
    THREE.Texture as unknown as { prototype: Record<string, any> },
    'isTexture',
    'textures',
  );
  hookProtoOnce(
    THREE.RenderTarget as unknown as { prototype: Record<string, any> },
    'isRenderTarget',
    'renderTargets',
    (audit) => {
      audit.threeInternalCounts.renderTargetTemplateTextures += 1;
    },
    (audit, rt) => {
      if (Array.isArray(rt?.textures)) {
        for (const t of rt.textures) {
          if (audit.activeSets.textures.delete(t)) {
            audit.disposedCounts.textures += 1;
            audit.activeCounts.textures -= 1;
          }
        }
      }
    },
  );

  const origAdd = EventTarget.prototype.addEventListener;
  const origRemove = EventTarget.prototype.removeEventListener;
  const isTrackedTarget = (target: EventTarget): boolean =>
    target === window || target === document || target instanceof Node;
  const listenerKey = (
    type: string,
    options?: boolean | AddEventListenerOptions | EventListenerOptions,
  ): string => {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    return `${type}::${capture ? '1' : '0'}`;
  };

  EventTarget.prototype.addEventListener = function (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) {
    const audit = lifecycleAudit;
    if (audit !== null && listener && isTrackedTarget(this)) {
      const key = listenerKey(type, options);
      const isOnce = typeof options === 'object' && Boolean(options?.once);
      const signal = typeof options === 'object' ? options?.signal : undefined;
      if (!isOnce && !signal?.aborted) {
        let byKey = audit.activeListeners.get(this);
        if (!byKey) {
          byKey = new Map();
          audit.activeListeners.set(this, byKey);
        }
        let set = byKey.get(key);
        if (!set) {
          set = new Set();
          byKey.set(key, set);
        }
        if (!set.has(listener)) {
          set.add(listener);
          audit.listenerStats.adds += 1;
          if (signal) {
            signal.addEventListener(
              'abort',
              () => {
                if (set!.delete(listener)) {
                  audit.listenerStats.removes += 1;
                  if (set!.size === 0) byKey!.delete(key);
                  if (byKey!.size === 0) audit.activeListeners.delete(this);
                }
              },
              { once: true },
            );
          }
        }
      }
    }
    return origAdd.call(this, type, listener, options);
  };

  EventTarget.prototype.removeEventListener = function (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ) {
    const audit = lifecycleAudit;
    if (audit !== null && listener && isTrackedTarget(this)) {
      const key = listenerKey(type, options);
      const byKey = audit.activeListeners.get(this);
      const set = byKey?.get(key);
      if (set?.delete(listener)) {
        audit.listenerStats.removes += 1;
        if (set.size === 0) byKey!.delete(key);
        if (byKey!.size === 0) audit.activeListeners.delete(this);
      }
    }
    return origRemove.call(this, type, listener, options);
  };
}

installPermanentLifecycleProtoHooks();

async function prepareLifecycleAudit() {
  if (liveEngine) {
    liveEngine.dispose();
    await liveEngine.getPendingDisposePromise();
    liveEngine = null;
    await delay(100);
  }
  if (lifecycleAudit) {
    lifecycleAudit.restore();
    lifecycleAudit = null;
  }

  try {
    performance.setResourceTimingBufferSize?.(0);
    performance.clearResourceTimings?.();
  } catch {}

  const domNodesBefore = document.querySelectorAll('*').length;
  const scratch = document.createElement('div');
  scratch.id = '__r3-lifecycle-scratch';
  scratch.style.width = '320px';
  scratch.style.height = '180px';
  scratch.style.position = 'fixed';
  scratch.style.left = '-2000px';
  document.body.appendChild(scratch);

  const activeSets: Record<LifecycleProtoKind, WeakSet<object>> = {
    geometries: new WeakSet<object>(),
    materials: new WeakSet<object>(),
    textures: new WeakSet<object>(),
    renderTargets: new WeakSet<object>(),
  };
  const cycleCreatedMaterials: any[] = [];
  const createdCounts = { geometries: 0, materials: 0, textures: 0, renderTargets: 0 };
  const disposedCounts = { geometries: 0, materials: 0, textures: 0, renderTargets: 0 };
  const activeCounts = { geometries: 0, materials: 0, textures: 0, renderTargets: 0 };
  const threeInternalCounts = { renderTargetTemplateTextures: 0, weakMapShadowMaterials: 0 };
  const activeListeners = new Map<EventTarget, Map<string, Set<unknown>>>();
  const listenerStats = { adds: 0, removes: 0 };

  const assetByteCache = new Map<string, Uint8Array>();
  const assetFetcher = async (url: string): Promise<ArrayBuffer> => {
    const cached = assetByteCache.get(url);
    if (cached) {
      return cached.slice().buffer;
    }
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Failed to fetch R2 asset ${url}: HTTP ${response.status}`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    assetByteCache.set(url, bytes);
    return bytes.slice().buffer;
  };

  lifecycleAudit = {
    scratch,
    domNodesBefore,
    totalCycles: 0,
    maxLeak: 0,
    lastStatsBeforeDispose: null,
    lastStatsAfterDispose: null,
    activeSets,
    cycleCreatedMaterials,
    createdCounts,
    disposedCounts,
    activeCounts,
    threeInternalCounts,
    activeListeners,
    listenerStats,
    assetByteCache,
    assetFetcher,
    restore: () => {
      cycleCreatedMaterials.length = 0;
      assetByteCache.clear();
      scratch.remove();
    },
  };
  return { ok: true, domNodesBefore };
}

async function runLifecycleCycles(count: number) {
  assert(lifecycleAudit, 'prepareLifecycleAudit() must be called before runLifecycleCycles()');
  const defaultSnapshot = createDefaultTrackGeometrySnapshot();
  for (let i = 0; i < count; i += 1) {
    const cycleIdx = lifecycleAudit.totalCycles;
    const tmp = await createRendererEngine({
      container: lifecycleAudit.scratch,
      assetBaseUrl: ASSET_BASE_URL,
      basisTranscoderPath: BASIS_PATH,
      assetFetcher: lifecycleAudit.assetFetcher,
      initialTrackGeometry: defaultSnapshot,
      initialSceneOverlays: createDefaultSceneOverlays(),
      initialDisplayPreferences: createDefaultDisplayPreferences(),
      renderBackend: 'auto',
      qualityPreset: 'balanced',
      width: 320,
      height: 180,
      devicePixelRatio: 1,
    });
    await waitAnimationFrames(1);
    await tmp.renderFrame(null, 1 / 60);
    lifecycleAudit.lastStatsBeforeDispose = tmp.lifecycle.getStats();
    tmp.dispose();
    await tmp.getPendingDisposePromise();
    flushCycleShadowMaterials(lifecycleAudit);
    lifecycleAudit.lastStatsAfterDispose = tmp.lifecycle.getStats();
    lifecycleAudit.maxLeak = Math.max(lifecycleAudit.maxLeak, lifecycleAudit.lastStatsAfterDispose.leakCount);
    assert(
      lifecycleAudit.lastStatsAfterDispose.leakCount === 0,
      `balanced cycle ${cycleIdx} leaked ${lifecycleAudit.lastStatsAfterDispose.leakCount} resources: ${JSON.stringify(lifecycleAudit.lastStatsAfterDispose)}`,
    );
    lifecycleAudit.totalCycles += 1;
    if (lifecycleAudit.totalCycles % 10 === 0) {
      console.log(
        `[R3] lifecycle balanced cycle ${lifecycleAudit.totalCycles} ok (leakCount=0, activeG=${lifecycleAudit.activeCounts.geometries}, activeM=${lifecycleAudit.activeCounts.materials}, activeT=${lifecycleAudit.activeCounts.textures - lifecycleAudit.threeInternalCounts.renderTargetTemplateTextures}, activeRT=${lifecycleAudit.activeCounts.renderTargets})`,
      );
    }
    try {
      performance.clearResourceTimings?.();
      getGpuProbe()?.reset();
    } catch {}
    await delay(15);
  }
  return {
    ok: lifecycleAudit.maxLeak === 0,
    totalCycles: lifecycleAudit.totalCycles,
    maxLeak: lifecycleAudit.maxLeak,
  };
}

function finishLifecycleAudit() {
  assert(lifecycleAudit, 'lifecycleAudit not active');
  const audit = lifecycleAudit;
  flushCycleShadowMaterials(audit);
  lifecycleAudit = null;
  audit.restore();

  const domNodesAfter = document.querySelectorAll('*').length;
  const domNodeDelta = domNodesAfter - audit.domNodesBefore;

  let remainingListeners = 0;
  const leakedListenerTypes: string[] = [];
  for (const [, byKey] of audit.activeListeners) {
    for (const [key, set] of byKey) {
      remainingListeners += set.size;
      if (leakedListenerTypes.length < 10) leakedListenerTypes.push(`${key}(x${set.size})`);
    }
  }

  const remainingTextures = Math.max(
    0,
    audit.activeCounts.textures - audit.threeInternalCounts.renderTargetTemplateTextures,
  );
  const protoActiveDelta = {
    geometries: audit.activeCounts.geometries,
    materials: audit.activeCounts.materials,
    textures: remainingTextures,
    renderTargets: audit.activeCounts.renderTargets,
    total:
      audit.activeCounts.geometries +
      audit.activeCounts.materials +
      remainingTextures +
      audit.activeCounts.renderTargets,
  };

  return {
    ok:
      audit.maxLeak === 0 &&
      protoActiveDelta.total === 0 &&
      domNodeDelta === 0 &&
      remainingListeners === 0,
    preset: 'balanced',
    cycles: audit.totalCycles,
    maxLeak: audit.maxLeak,
    protoCreated: audit.createdCounts,
    protoDisposed: audit.disposedCounts,
    protoActiveDelta,
    threeInternalCounts: audit.threeInternalCounts,
    leakedListenerTypes,
    domNodesBefore: audit.domNodesBefore,
    domNodesAfter,
    domNodeDelta,
    eventListenerDelta: remainingListeners,
    listenerAdds: audit.listenerStats.adds,
    listenerRemoves: audit.listenerStats.removes,
    lastStatsBeforeDispose: audit.lastStatsBeforeDispose,
    lastStatsAfterDispose: audit.lastStatsAfterDispose,
  };
}

async function runLifecycle20x() {
  await prepareLifecycleAudit();
  await runLifecycleCycles(20);
  return finishLifecycleAudit();
}

const api = {
  ready: true,
  runAll,
  runBackendSwitchCheck,
  runLifecycle20x,
  prepareLifecycleAudit,
  runLifecycleCycles,
  finishLifecycleAudit,
  runFallbackSmoke,
  showDefaultOverview,
  showXrayCutaway,
  showBottomView,
  showHeavyBrakeFx,
  showKerbSparksFx,
};

(window as unknown as { __r3BrowserTest: typeof api }).__r3BrowserTest = api;
