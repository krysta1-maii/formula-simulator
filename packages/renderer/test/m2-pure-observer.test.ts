import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { Euler, Matrix4, Quaternion, Texture, Vector3 } from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import {
  CORE_FRAME_OFFSETS,
  CORE_FRAME_WORD_COUNT,
  DEFAULT_GRAPHICS_SETTINGS,
  FRAME_EXTENSION_OFFSETS,
  FRAME_EXTENSION_WORD_COUNT,
  createDefaultViewportObserverState,
  createTrackGeometrySnapshot,
  type RigConfigV3,
  type TrackGeometrySnapshot,
} from '@fs01/protocol';
import {
  AERO_STREAMLINE_PHASE_FREQ_HZ,
  AeroStreamlinesFx,
  CAMERA_SETTLE_ANGLE_EPS,
  DEFAULT_RIG_CONFIG,
  STEERING_WHEEL_RATIO,
  TIRE_STATUS_GRIP,
  TIRE_STATUS_LOCK,
  canonicalizeFramePair,
  computeAnalyticStreamlinePhase,
  computeBrakeGlowIntensity,
  createCameraController,
  createFxController,
  createLifecycleTracker,
  createRendererEngine,
  createStudioEnvDataTexture,
  decompressGzipBytes,
  extractFrontSteerRadFromFrame,
  extractWheelSteerRadFromFrame,
  parseStudioEnvBinary,
  type CarAssembly,
  type FrameTelemetryInput,
  type LoadedR2Assets,
  type TextureName,
} from '../src/index';

const ASSETS_DIR = path.resolve(
  fileURLToPath(new URL('.', import.meta.url)),
  '../../asset-pipeline/assets',
);
const DEG = Math.PI / 180;

const TEXTURE_NAMES: readonly TextureName[] = [
  'asphalt',
  'carbon',
  'carbonBump',
  'rubber',
  'rubberBump',
  'brakeRotor',
  'tyreSidewall',
  'tyreSidewallSub',
  'floor',
  'floorGlow',
  'shadow',
  'baseGauge',
  'torsionStripe',
  'vernierDial',
  'steeringOled',
  'radiatorCore',
  'decalAtlas',
  'carbonNormal',
  'carbonPbr',
];

async function loadRealAssetsForTests(): Promise<LoadedR2Assets> {
  const [glbBuf, manifestJson, envBuf] = await Promise.all([
    readFile(path.join(ASSETS_DIR, 'fs01-2026-car.glb')),
    readFile(path.join(ASSETS_DIR, 'manifest.v1.json'), 'utf8'),
    readFile(path.join(ASSETS_DIR, 'studio-env.bin')),
  ]);
  const manifest = JSON.parse(manifestJson);
  await MeshoptDecoder.ready;
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const glbAb = glbBuf.buffer.slice(glbBuf.byteOffset, glbBuf.byteOffset + glbBuf.byteLength);
  const gltf = await loader.parseAsync(glbAb, ASSETS_DIR);

  const parsedEnv = parseStudioEnvBinary(await decompressGzipBytes(envBuf));
  const envTex = createStudioEnvDataTexture(parsedEnv);
  const textures = {} as Record<TextureName, Texture>;
  for (const name of TEXTURE_NAMES) {
    textures[name] = new Texture();
  }

  const manifestByNodeName = new Map<string, any>();
  for (const n of manifest.nodes) manifestByNodeName.set(n.name, n);
  const manifestByArtifactName = new Map<string, any>();
  const atlasRegions = new Map<string, any>();
  for (const a of manifest.artifacts) {
    manifestByArtifactName.set(a.name, a);
    if (a.atlas?.regions) {
      for (const r of a.atlas.regions) atlasRegions.set(r.name, r);
    }
  }

  return {
    manifest,
    manifestByNodeName,
    manifestByArtifactName,
    atlasRegions,
    carGltf: {
      scene: gltf.scene,
      scenes: gltf.scenes,
      animations: gltf.animations,
      asset: gltf.asset as Record<string, unknown>,
    },
    textures,
    studioEnv: { ...parsedEnv, texture: envTex },
    dispose() {
      envTex.dispose();
      for (const t of Object.values(textures)) t.dispose();
    },
  };
}

function createMockWebGpuRenderer(opts: {
  onRender?: () => Promise<void> | void;
} = {}): any {
  const canvas = {
    width: 1280,
    height: 720,
    style: { width: '', height: '' },
    parentNode: null as any,
    addEventListener() {},
    removeEventListener() {},
  };
  let pixelRatio = 1;
  return {
    isWebGPURenderer: true,
    domElement: canvas,
    shadowMap: { enabled: true },
    backend: {
      isWebGPUBackend: true,
      device: { limits: { maxTextureDimension2D: 8192 }, destroy() {} },
      context: { unconfigure() {} },
    },
    info: {
      autoReset: true,
      render: { drawCalls: 12, triangles: 24000 },
      reset() {},
    },
    async init() {},
    setPixelRatio(r: number) {
      pixelRatio = r;
    },
    getPixelRatio() {
      return pixelRatio;
    },
    setSize(w: number, h: number) {
      canvas.width = Math.round(w * pixelRatio);
      canvas.height = Math.round(h * pixelRatio);
    },
    async renderAsync() {
      if (opts.onRender) await opts.onRender();
    },
    render() {},
    dispose() {},
  };
}

function makeContainer(): any {
  return {
    clientWidth: 1280,
    clientHeight: 720,
    appendChild(node: any) {
      node.parentNode = this;
    },
    removeChild(node: any) {
      if (node.parentNode === this) node.parentNode = null;
    },
  };
}

interface BuildFrameOpts {
  frameSeq?: number;
  simTime?: number;
  bodyPos?: [number, number, number];
  bodyEulerYzx?: [number, number, number];
  flSteerRad?: number;
  frSteerRad?: number;
  zeroWheelQuats?: boolean;
  velRoad?: [number, number, number];
  rideHeightMm?: [number, number];
  bumpF?: [number, number, number, number];
  tireUsage?: [number, number, number, number];
  tireStatusCode?: [number, number, number, number];
  brakeDiscTempC?: [number, number, number, number];
  aeroDownforceN?: number;
  aeroDragN?: number;
}

function buildFrame(opts: BuildFrameOpts = {}): FrameTelemetryInput {
  const core = new Float64Array(CORE_FRAME_WORD_COUNT);
  const extension = new Float64Array(FRAME_EXTENSION_WORD_COUNT);
  const frameSeq = opts.frameSeq ?? 1;
  const simTime = opts.simTime ?? 0;

  core[CORE_FRAME_OFFSETS.frame_seq] = frameSeq;
  core[CORE_FRAME_OFFSETS.sim_time] = simTime;
  core[CORE_FRAME_OFFSETS.solver_flags] = 1 << 6;

  const bp = opts.bodyPos ?? [0, 0.03, 0];
  core[CORE_FRAME_OFFSETS.body_pos] = bp[0];
  core[CORE_FRAME_OFFSETS.body_pos + 1] = bp[1];
  core[CORE_FRAME_OFFSETS.body_pos + 2] = bp[2];

  const [rx, ry, rz] = opts.bodyEulerYzx ?? [0, 0, 0];
  const bodyQ = new Quaternion().setFromEuler(new Euler(rx, ry, rz, 'YZX')).normalize();
  core[CORE_FRAME_OFFSETS.body_quat] = bodyQ.w;
  core[CORE_FRAME_OFFSETS.body_quat + 1] = bodyQ.x;
  core[CORE_FRAME_OFFSETS.body_quat + 2] = bodyQ.y;
  core[CORE_FRAME_OFFSETS.body_quat + 3] = bodyQ.z;

  const vel = opts.velRoad ?? [0, 0, 0];
  core[CORE_FRAME_OFFSETS.vel_road] = vel[0];
  core[CORE_FRAME_OFFSETS.vel_road + 1] = vel[1];
  core[CORE_FRAME_OFFSETS.vel_road + 2] = vel[2];

  const rh = opts.rideHeightMm ?? [30, 45];
  core[CORE_FRAME_OFFSETS.ride_height_mm] = rh[0];
  core[CORE_FRAME_OFFSETS.ride_height_mm + 1] = rh[1];

  const wb = DEFAULT_RIG_CONFIG.spec.wheelbase;
  const tf = DEFAULT_RIG_CONFIG.spec.trackFront;
  const tr = DEFAULT_RIG_CONFIG.spec.trackRear;
  const r = DEFAULT_RIG_CONFIG.spec.wheelRadius;
  const xs = [wb * 0.5, wb * 0.5, -wb * 0.5, -wb * 0.5];
  const zs = [-tf * 0.5, tf * 0.5, -tr * 0.5, tr * 0.5];
  const steers = [opts.flSteerRad ?? 0, opts.frSteerRad ?? 0, 0, 0];
  const bumpF = opts.bumpF ?? [0, 0, 0, 0];
  const tireUsage = opts.tireUsage ?? [0.4, 0.4, 0.4, 0.4];
  const tireStatus = opts.tireStatusCode ?? [
    TIRE_STATUS_GRIP,
    TIRE_STATUS_GRIP,
    TIRE_STATUS_GRIP,
    TIRE_STATUS_GRIP,
  ];
  const temps = opts.brakeDiscTempC ?? [180, 180, 140, 140];

  for (let i = 0; i < 4; i += 1) {
    core[CORE_FRAME_OFFSETS.wheel_pos + i * 3] = bp[0] + xs[i]!;
    core[CORE_FRAME_OFFSETS.wheel_pos + i * 3 + 1] = r;
    core[CORE_FRAME_OFFSETS.wheel_pos + i * 3 + 2] = bp[2] + zs[i]!;

    core[CORE_FRAME_OFFSETS.contact_road + i * 3] = bp[0] + xs[i]!;
    core[CORE_FRAME_OFFSETS.contact_road + i * 3 + 1] = 0;
    core[CORE_FRAME_OFFSETS.contact_road + i * 3 + 2] = bp[2] + zs[i]!;

    core[CORE_FRAME_OFFSETS.normal_load + i] = 2200;
    core[CORE_FRAME_OFFSETS.bump_f + i] = bumpF[i]!;
    core[CORE_FRAME_OFFSETS.tire_usage + i] = tireUsage[i]!;
    core[CORE_FRAME_OFFSETS.tire_status_code + i] = tireStatus[i]!;
    core[CORE_FRAME_OFFSETS.brake_disc_temp_c + i] = temps[i]!;
    core[CORE_FRAME_OFFSETS.wheel_omega + i] = Math.hypot(vel[0], vel[2]) / r;

    if (!opts.zeroWheelQuats) {
      const camber = i % 2 === 0 ? -0.04 : 0.04;
      const localW = new Quaternion().setFromEuler(new Euler(camber, steers[i]!, 0, 'YZX'));
      const worldW = bodyQ.clone().multiply(localW).normalize();
      core[CORE_FRAME_OFFSETS.wheel_quat + i * 4] = worldW.w;
      core[CORE_FRAME_OFFSETS.wheel_quat + i * 4 + 1] = worldW.x;
      core[CORE_FRAME_OFFSETS.wheel_quat + i * 4 + 2] = worldW.y;
      core[CORE_FRAME_OFFSETS.wheel_quat + i * 4 + 3] = worldW.z;
    }
  }

  core[CORE_FRAME_OFFSETS.aero_downforce_n] = opts.aeroDownforceN ?? 0;
  core[CORE_FRAME_OFFSETS.aero_drag_n] = opts.aeroDragN ?? 0;
  extension[FRAME_EXTENSION_OFFSETS.aero_cop_road] = bp[0] - 0.1;
  extension[FRAME_EXTENSION_OFFSETS.aero_cop_road + 1] = 0.28;
  extension[FRAME_EXTENSION_OFFSETS.aero_cop_road + 2] = bp[2];
  extension[FRAME_EXTENSION_OFFSETS.aero_flap_rad] = -0.32;
  extension[FRAME_EXTENSION_OFFSETS.aero_flap_rad + 1] = -0.25;

  return { frameSeq, simTime, core, extension };
}

describe('M2 State Machine B: locked TrackGeometrySnapshot & pure ViewportObserverState', () => {
  it('locks TrackGeometrySnapshot and ignores subsequent uncommitted draft RigConfigV3 mutations (zero geometry desync)', async () => {
    const assets = await loadRealAssetsForTests();
    const mockRenderer = createMockWebGpuRenderer();
    const lockedSnapshot: TrackGeometrySnapshot = createTrackGeometrySnapshot({
      spec: {
        ...DEFAULT_RIG_CONFIG.spec,
        wheelbase: 3.42,
        trackFront: 1.58,
        trackRear: 1.50,
      },
      setup: {
        ...DEFAULT_RIG_CONFIG.setup,
        fuelMass: 25,
        frontWeightPct: 46.0,
        cgHeight: 0.31,
        cgLateral: -0.04,
        arbFront: 75,
        arbRear: 65,
        tireCompound: 'C5',
      },
      condition: {
        ...DEFAULT_RIG_CONFIG.condition,
        slope: 4.5,
        bank: -3.0,
        venue: 'rig',
      },
    });

    const engine = await createRendererEngine({
      container: makeContainer(),
      width: 1280,
      height: 720,
      devicePixelRatio: 1,
      assets,
      renderBackend: 'webgpu',
      rendererFactory: { create: () => mockRenderer },
      initialTrackGeometry: lockedSnapshot,
    });

    const pp = engine.getPostProcessing();
    expect(pp).not.toBeNull();
    vi.spyOn(pp!, 'render').mockResolvedValue(undefined);

    expect(engine.isTrackGeometryLocked()).toBe(true);

    // Mutate caller's snapshot object in place -> defensive copy inside engine must stay unchanged.
    lockedSnapshot.spec.wheelbase = 3.89;
    lockedSnapshot.setup.frontWeightPct = 62.0;
    lockedSnapshot.slope = 15.0;
    expect(engine.getTrackGeometry().spec.wheelbase).toBeCloseTo(3.42, 9);
    expect(engine.getTrackGeometry().setup.frontWeightPct).toBeCloseTo(46.0, 9);
    expect(engine.getTrackGeometry().slope).toBeCloseTo(4.5, 9);

    const frame = buildFrame({ frameSeq: 1, simTime: 0.01 });
    await engine.renderFrame(frame, 1 / 60, { simAdvanceS: 0 });

    const car = engine.getCar() as CarAssembly;
    const lockedRoadQuat = engine.roadGroup.quaternion.clone();
    const lockedCgObb = engine.getSubsystemObbs().find((o) => o.id === 'mass-cg-fuel-cell')!;
    const lockedCgCenter: [number, number, number] = [...lockedCgObb.center];
    const lockedBarRef0 = car.suspension.bars.uniforms.refTorqueNm.array[0]!;
    const lockedBarArbRefF = car.suspension.bars.uniforms.refTorqueNm.array[4]!;

    // Pass a radically mutated uncommitted draft RigConfigV3 through BOTH applyConfig() and renderFrame().
    const uncommittedDraft: RigConfigV3 = {
      spec: {
        ...DEFAULT_RIG_CONFIG.spec,
        wheelbase: 3.88,
        trackFront: 1.74,
        trackRear: 1.70,
        dryMass: 960,
      },
      setup: {
        ...DEFAULT_RIG_CONFIG.setup,
        fuelMass: 110,
        frontWeightPct: 58.0,
        cgHeight: 0.48,
        cgLateral: 0.16,
        arbFront: 140,
        arbRear: 120,
        tireCompound: 'C1',
      },
      condition: {
        ...DEFAULT_RIG_CONFIG.condition,
        slope: 14.0,
        bank: 11.0,
        venue: 'rig',
      },
      input: {
        ...DEFAULT_RIG_CONFIG.input,
        steerDeg: 18,
      },
      view: DEFAULT_RIG_CONFIG.view,
    };

    engine.applyConfig(uncommittedDraft);
    await engine.renderFrame(frame, 1 / 60, uncommittedDraft);

    // Zero geometry, road tilt, CG OBB, or torsion-bar reference desync!
    expect(car.spec.wheelbase).toBeCloseTo(3.42, 9);
    expect(car.deformHooks.uniforms.values.wheelbase).toBeCloseTo(3.42, 9);
    expect(engine.roadGroup.quaternion.x).toBeCloseTo(lockedRoadQuat.x, 9);
    expect(engine.roadGroup.quaternion.y).toBeCloseTo(lockedRoadQuat.y, 9);
    expect(engine.roadGroup.quaternion.z).toBeCloseTo(lockedRoadQuat.z, 9);
    expect(engine.roadGroup.quaternion.w).toBeCloseTo(lockedRoadQuat.w, 9);

    const cgAfterDraft = engine.getSubsystemObbs().find((o) => o.id === 'mass-cg-fuel-cell')!;
    expect(cgAfterDraft.center[0]).toBeCloseTo(lockedCgCenter[0], 9);
    expect(cgAfterDraft.center[1]).toBeCloseTo(lockedCgCenter[1], 9);
    expect(cgAfterDraft.center[2]).toBeCloseTo(lockedCgCenter[2], 9);

    expect(car.suspension.bars.uniforms.refTorqueNm.array[0]).toBeCloseTo(lockedBarRef0, 9);
    expect(car.suspension.bars.uniforms.refTorqueNm.array[4]).toBeCloseTo(lockedBarArbRefF, 9);

    // Explicitly switching solved episode track via setTrackGeometry() updates everything cleanly.
    const nextSolvedTrack: TrackGeometrySnapshot = createTrackGeometrySnapshot({
      spec: { ...DEFAULT_RIG_CONFIG.spec, wheelbase: 3.76, trackFront: 1.70 },
      setup: {
        ...DEFAULT_RIG_CONFIG.setup,
        fuelMass: 90,
        frontWeightPct: 52.0,
        cgHeight: 0.39,
        cgLateral: 0.08,
        arbFront: 120,
        arbRear: 100,
        tireCompound: 'C1',
      },
      condition: { ...DEFAULT_RIG_CONFIG.condition, slope: -6.0, bank: 5.0, venue: 'rig' },
    });
    engine.setTrackGeometry(nextSolvedTrack);
    await engine.renderFrame(frame, 1 / 60, { simAdvanceS: 0 });

    expect(car.spec.wheelbase).toBeCloseTo(3.76, 9);
    expect(engine.getTrackGeometry().spec.wheelbase).toBeCloseTo(3.76, 9);
    expect(engine.getTrackGeometry().slope).toBeCloseTo(-6.0, 9);
    expect(engine.roadGroup.quaternion.z).not.toBeCloseTo(lockedRoadQuat.z, 3);
    const cgAfterSwitch = engine.getSubsystemObbs().find((o) => o.id === 'mass-cg-fuel-cell')!;
    expect(cgAfterSwitch.center[0]).toBeCloseTo(-3.76 * 0.5 + 3.76 * 0.52, 6);
    expect(cgAfterSwitch.center[1]).toBeCloseTo(0.39 + 0.08, 6);
    expect(cgAfterSwitch.center[2]).toBeCloseTo(0.08, 6);
    expect(car.suspension.bars.uniforms.refTorqueNm.array[0]).toBeGreaterThan(lockedBarRef0);

    engine.dispose();
    assets.dispose();
    expect(engine.lifecycle.getStats().leakCount).toBe(0);
  });

  it('applies pure ViewportObserverState via setViewportState()/getViewportState() without mutating solved geometry', async () => {
    const assets = await loadRealAssetsForTests();
    const mockRenderer = createMockWebGpuRenderer();
    const initialViewport = {
      ...createDefaultViewportObserverState(),
      opaqueBody: false,
      elasticLayer: true,
      linkageLayer: true,
      showLoads: false,
      showAeroFlow: false,
      cameraPreset: 'side' as const,
      cameraProjection: 'orthographic' as const,
      units: 'kg' as const,
    };

    const engine = await createRendererEngine({
      container: makeContainer(),
      width: 1280,
      height: 720,
      devicePixelRatio: 1,
      assets,
      renderBackend: 'webgpu',
      rendererFactory: { create: () => mockRenderer },
      initialViewportState: initialViewport,
    });

    const pp = engine.getPostProcessing();
    vi.spyOn(pp!, 'render').mockResolvedValue(undefined);

    const state1 = engine.getViewportState();
    expect(state1.opaqueBody).toBe(false);
    expect(state1.elasticLayer).toBe(true);
    expect(state1.linkageLayer).toBe(true);
    expect(state1.showLoads).toBe(false);
    expect(state1.showAeroFlow).toBe(false);
    expect(state1.cameraPreset).toBe('side');
    expect(state1.cameraProjection).toBe('orthographic');
    expect(state1.units).toBe('kg');
    expect(engine.cameraController.preset).toBe('side');
    expect(engine.cameraController.projection).toBe('orthographic');

    // Legacy draft RigConfigV3.view in renderFrame() must NOT clobber locked ViewportObserverState.
    await engine.renderFrame(buildFrame(), 1 / 60, {
      ...DEFAULT_RIG_CONFIG,
      view: { ...DEFAULT_RIG_CONFIG.view, xray: false, showLoads: true, showAeroFlow: true },
    });
    expect(engine.getViewportState().opaqueBody).toBe(false);
    expect(engine.getViewportState().showLoads).toBe(false);
    expect(engine.getViewportState().showAeroFlow).toBe(false);

    // Partial ViewportObserverState update preserves untouched fields & updates graphics cleanly.
    const state2 = engine.setViewportState(
      {
        opaqueBody: true,
        showAeroFlow: true,
        cameraPreset: 'front',
        graphics: { ...DEFAULT_GRAPHICS_SETTINGS, renderScalePct: 125 },
      },
      { immediateCamera: true },
    );
    expect(state2.opaqueBody).toBe(true);
    expect(state2.elasticLayer).toBe(true);
    expect(state2.showLoads).toBe(false);
    expect(state2.showAeroFlow).toBe(true);
    expect(state2.cameraPreset).toBe('front');
    expect(state2.graphics.renderScalePct).toBe(125);

    engine.dispose();
    assets.dispose();
    expect(engine.lifecycle.getStats().leakCount).toBe(0);
  });
});

describe('M2 Steering Angle & Contact Shadow Source (Zero config.input.steerDeg Dependency)', () => {
  it('derives front steering angle purely from body_quat & front wheel_quat and is SE(2)-canonicalization invariant', () => {
    const flRad = 14 * DEG;
    const frRad = 12 * DEG;
    const frame = buildFrame({
      frameSeq: 0, // SteadyTrim t=0 (frame_seq === 0) must still extract steer accurately
      bodyPos: [42.5, 0.04, -18.2],
      bodyEulerYzx: [4 * DEG, 67 * DEG, -3 * DEG],
      flSteerRad: flRad,
      frSteerRad: frRad,
    });

    expect(extractWheelSteerRadFromFrame(frame.core, 0)).toBeCloseTo(flRad, 6);
    expect(extractWheelSteerRadFromFrame(frame.core, 1)).toBeCloseTo(frRad, 6);
    expect(extractFrontSteerRadFromFrame(frame.core)).toBeCloseTo(0.5 * (flRad + frRad), 6);

    // Invariant under SE(2) canonicalization
    const dstCore = new Float64Array(CORE_FRAME_WORD_COUNT);
    const dstExt = new Float64Array(FRAME_EXTENSION_WORD_COUNT);
    canonicalizeFramePair(frame.core, frame.extension, dstCore, dstExt);
    expect(extractFrontSteerRadFromFrame(dstCore)).toBeCloseTo(0.5 * (flRad + frRad), 6);

    // Unpopulated all-zero wheel_quat gracefully returns 0
    const zeroFrame = buildFrame({ zeroWheelQuats: true });
    expect(extractWheelSteerRadFromFrame(zeroFrame.core, 0)).toBeNull();
    expect(extractFrontSteerRadFromFrame(zeroFrame.core)).toBe(0);
  });

  it('drives steering wheel and front contact shadows purely from frame wheel quaternions, ignoring draft input.steerDeg', async () => {
    const assets = await loadRealAssetsForTests();
    const mockRenderer = createMockWebGpuRenderer();
    const engine = await createRendererEngine({
      container: makeContainer(),
      width: 1280,
      height: 720,
      devicePixelRatio: 1,
      assets,
      renderBackend: 'webgpu',
      rendererFactory: { create: () => mockRenderer },
    });

    const pp = engine.getPostProcessing();
    expect(pp).not.toBeNull();
    vi.spyOn(pp!, 'render').mockResolvedValue(undefined);
    const shadowSpy = vi.spyOn(pp!, 'updateContactShadows');

    const car = engine.getCar() as CarAssembly;

    // 1. Straight wheels in frame (0 deg), conflicting draft input.steerDeg = +18 deg
    const straightFrame = buildFrame({ frameSeq: 0, simTime: 0, flSteerRad: 0, frSteerRad: 0 });
    await engine.renderFrame(straightFrame, 1 / 60, {
      ...DEFAULT_RIG_CONFIG,
      input: { ...DEFAULT_RIG_CONFIG.input, steerDeg: 18 },
    });

    expect(car.bodyMeshes.steeringWheel.rotation.x).toBeCloseTo(0, 6);
    expect(shadowSpy).toHaveBeenCalled();
    expect(shadowSpy.mock.calls.at(-1)?.[3]?.steerRad).toBeCloseTo(0, 6);

    const shadowMesh = engine.scene.getObjectByName('fs01-tire-contact-shadows') as any;
    expect(shadowMesh).toBeTruthy();
    const m0 = new Matrix4();
    const p0 = new Vector3();
    const q0 = new Quaternion();
    const s0 = new Vector3();
    shadowMesh.getMatrixAt(0, m0);
    m0.decompose(p0, q0, s0);
    const flFwdStraight = new Vector3(1, 0, 0).applyQuaternion(q0);
    expect(Math.atan2(-flFwdStraight.z, flFwdStraight.x)).toBeCloseTo(0, 4);

    // 2. Steered front wheels (FL=+14 deg, FR=+12 deg), conflicting draft input.steerDeg = -18 deg
    const steeredFrame = buildFrame({
      frameSeq: 1,
      simTime: 0.01,
      bodyEulerYzx: [2 * DEG, 35 * DEG, -1.5 * DEG],
      flSteerRad: 14 * DEG,
      frSteerRad: 12 * DEG,
    });
    await engine.renderFrame(steeredFrame, 1 / 60, {
      ...DEFAULT_RIG_CONFIG,
      input: { ...DEFAULT_RIG_CONFIG.input, steerDeg: -18 },
    });

    const expectedAvgRad = 13 * DEG;
    expect(car.bodyMeshes.steeringWheel.rotation.x).toBeCloseTo(
      -expectedAvgRad * STEERING_WHEEL_RATIO,
      6,
    );
    expect(shadowSpy.mock.calls.at(-1)?.[3]?.steerRad).toBeCloseTo(expectedAvgRad, 6);

    shadowMesh.getMatrixAt(0, m0);
    m0.decompose(p0, q0, s0);
    const flFwdSteered = new Vector3(1, 0, 0).applyQuaternion(q0);
    expect(Math.atan2(-flFwdSteered.z, flFwdSteered.x)).toBeCloseTo(14 * DEG, 2);

    const m1 = new Matrix4();
    shadowMesh.getMatrixAt(1, m1);
    m1.decompose(p0, q0, s0);
    const frFwdSteered = new Vector3(1, 0, 0).applyQuaternion(q0);
    expect(Math.atan2(-frFwdSteered.z, frFwdSteered.x)).toBeCloseTo(12 * DEG, 2);

    engine.dispose();
    assets.dispose();
    expect(engine.lifecycle.getStats().leakCount).toBe(0);
  });
});

describe('M2 Seek-Safe FX, Clock Split (wallDtS vs simAdvanceS), and 1,000-Seek Stress Test', () => {
  it('survives 1,000 forward/backward/random seeks with zero GPU resource growth, deterministic streamline phases, instantaneous brakeGlow, and clean spark resets', () => {
    const tracker = createLifecycleTracker();
    const snapshot = createTrackGeometrySnapshot(DEFAULT_RIG_CONFIG);
    const fx = createFxController(
      {
        showBrakeGlow: true,
        showSparks: true,
        showTireMarks: true,
        showAeroFlow: true,
      },
      { tracker },
    );
    fx.setTrackGeometry(snapshot);

    const baselineCreated = tracker.getStats().totalCreated;
    const baselineActive = tracker.getStats().totalActive;
    expect(baselineCreated).toBeGreaterThan(0);
    expect(baselineActive).toBe(baselineCreated);

    // Build a deterministic 12.00s episode (1,201 samples at 100 Hz) with varying speed,
    // brake temperatures, bottoming bumps, and tire slip.
    const sampleCount = 1201;
    const sampleAt = (idx: number): FrameTelemetryInput => {
      const clamped = Math.max(0, Math.min(sampleCount - 1, idx));
      const t = clamped * 0.01;
      const speed = 45 + 30 * Math.sin(t * 0.8);
      const hotFrontTemp = 300 + 650 * Math.abs(Math.sin(t * 1.1));
      const hotRearTemp = 260 + 450 * Math.abs(Math.cos(t * 0.9));
      const bottoming = clamped % 3 === 0 ? 5500 : 0;
      return buildFrame({
        frameSeq: clamped + 1,
        simTime: t,
        velRoad: [speed, 0, 0],
        rideHeightMm: [bottoming > 0 ? 8 : 26, 35],
        bumpF: [bottoming, bottoming * 0.6, 0, 0],
        tireUsage: [0.98, 0.95, 0.5, 0.5],
        tireStatusCode: [TIRE_STATUS_LOCK, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP],
        brakeDiscTempC: [hotFrontTemp, hotFrontTemp, hotRearTemp, hotRearTemp],
        aeroDownforceN: speed * speed * 1.4,
        aeroDragN: speed * speed * 0.35,
      });
    };

    const streamMesh = fx.root.getObjectByName('fx-aero-streamlines') as any;
    expect(streamMesh).toBeTruthy();

    // Deterministic PRNG for 1,000 mixed forward/backward/random seeks
    let rng = 0x12345678;
    const nextInt = (max: number): number => {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
      return rng % max;
    };

    let currentIdx = 0;
    let lastSimTime = 0;
    let backwardSeekCount = 0;
    let jumpSeekCount = 0;
    let forwardContinuousCount = 0;

    for (let iter = 0; iter < 1000; iter += 1) {
      const mode = iter % 5;
      let nextIdx: number;
      let simAdvanceS: number;
      let seekDiscontinuity = false;

      if (mode === 0 || mode === 1) {
        // Continuous forward playback (+10ms)
        nextIdx = Math.min(sampleCount - 1, currentIdx + 1);
        simAdvanceS = (nextIdx - currentIdx) * 0.01;
        if (simAdvanceS > 0) forwardContinuousCount += 1;
      } else if (mode === 2) {
        // Single-step backward scrub (-10ms)
        nextIdx = Math.max(0, currentIdx - 1);
        simAdvanceS = (nextIdx - currentIdx) * 0.01;
        if (simAdvanceS < 0) backwardSeekCount += 1;
      } else if (mode === 3) {
        // Pause / frozen re-render (simAdvanceS === 0)
        nextIdx = currentIdx;
        simAdvanceS = 0;
      } else {
        // Random long jump across [0, 12s]
        nextIdx = nextInt(sampleCount);
        simAdvanceS = (nextIdx - currentIdx) * 0.01;
        seekDiscontinuity = true;
        jumpSeekCount += 1;
      }

      const frame = sampleAt(nextIdx);
      fx.update(frame, 1 / 60, snapshot, undefined, {
        simAdvanceS,
        seekDiscontinuity,
        wallDtS: 1 / 60,
      });

      const stats = fx.getStats();

      // 1. Streamlines NEVER vanish or flicker on forward/backward/pause/jump when moving with downforce!
      expect(stats.activeStreamlines).toBe(12);
      expect(streamMesh.visible).toBe(true);

      // 2. Brake glow is STRICTLY instantaneously driven by current frame brake_disc_temp_c (never disturbed by seek!)
      const expectedFrontGlow = computeBrakeGlowIntensity(
        frame.core[CORE_FRAME_OFFSETS.brake_disc_temp_c]!,
      );
      const expectedRearGlow = computeBrakeGlowIntensity(
        frame.core[CORE_FRAME_OFFSETS.brake_disc_temp_c + 2]!,
      );
      expect(stats.brakeGlowIntensities[0]).toBeCloseTo(expectedFrontGlow, 6);
      expect(stats.brakeGlowIntensities[2]).toBeCloseTo(expectedRearGlow, 6);

      // 3. Backward seek or jump cleanly resets transient sparks & smoke without leaking GPU resources
      const isJumpOrReverse =
        seekDiscontinuity
        || simAdvanceS < -1e-6
        || simAdvanceS > 0.25
        || frame.simTime < lastSimTime - 1e-6
        || (lastSimTime > 0 && frame.simTime === 0);
      if (isJumpOrReverse) {
        expect(stats.activeSparks).toBe(0);
        expect(stats.activeSmokePuffs).toBe(0);
      }

      currentIdx = nextIdx;
      lastSimTime = frame.simTime;
    }

    expect(forwardContinuousCount).toBeGreaterThan(200);
    expect(backwardSeekCount).toBeGreaterThan(100);
    expect(jumpSeekCount).toBe(200);

    // Zero GPU resource growth across all 1,000 bidirectional seeks!
    const afterStats = tracker.getStats();
    expect(afterStats.totalCreated).toBe(baselineCreated);
    expect(afterStats.totalActive).toBe(baselineActive);

    fx.dispose();
    expect(tracker.getStats().totalActive).toBe(0);
    expect(tracker.getStats().leakCount).toBe(0);
  });

  it('evaluates streamline phase deterministically across ±10ms steps, reverse scrub, pause freeze, and optional steady-trim wind-tunnel preview', () => {
    const root = new (createFxController({
      showBrakeGlow: false,
      showSparks: false,
      showTireMarks: false,
      showAeroFlow: false,
    }).root.constructor as any)();
    const streamlines = new AeroStreamlinesFx(root, true);

    const common = {
      wheelbase: 3.4,
      trackFront: 1.6,
      trackRear: 1.51,
      bodyPos: [0, 0, 0] as const,
      bodyQuatWxyz: [1, 0, 0, 0] as const,
      velRoad: [65, 0, 0] as const,
      aeroDownforceN: 8200,
      aeroDragN: 2100,
      aeroCopRoad: [-0.1, 0.3, 0] as const,
      aeroFlapRad: [-0.32, -0.25] as const,
    };

    // Jump to t = 1.42s, step -10ms to 1.41s, step +10ms back to 1.42s, jump to 8.90s, jump back to 1.42s:
    streamlines.update({ ...common, simTime: 1.42, dtS: 0 });
    const phaseAt142 = streamlines.getPhase();
    expect(phaseAt142).toBeCloseTo(computeAnalyticStreamlinePhase(1.42), 12);
    expect(streamlines.getActiveStreamlines()).toBe(12);

    streamlines.update({ ...common, simTime: 1.41, dtS: -0.01 });
    const phaseAt141 = streamlines.getPhase();
    expect(phaseAt141).toBeCloseTo(computeAnalyticStreamlinePhase(1.41), 12);
    expect(streamlines.getActiveStreamlines()).toBe(12);
    const stepDelta = ((phaseAt142 - phaseAt141) % 1 + 1) % 1;
    expect(stepDelta).toBeCloseTo(0.01 * AERO_STREAMLINE_PHASE_FREQ_HZ, 9);

    streamlines.update({ ...common, simTime: 8.90, dtS: 7.49 });
    expect(streamlines.getPhase()).toBeCloseTo(computeAnalyticStreamlinePhase(8.90), 12);

    streamlines.update({ ...common, simTime: 1.42, dtS: -7.48 });
    expect(streamlines.getPhase()).toBeCloseTo(phaseAt142, 12);
    expect(streamlines.getActiveStreamlines()).toBe(12);

    // Pause freeze at t = 0.0s (default steadyTrimFlowPreview = false): wallDtS does NOT advance phase
    streamlines.update({ ...common, simTime: 0, dtS: 0, wallDtS: 0.05, steadyTrimFlowPreview: false });
    expect(streamlines.getPhase()).toBe(0);
    streamlines.update({ ...common, simTime: 0, dtS: 0, wallDtS: 0.05, steadyTrimFlowPreview: false });
    expect(streamlines.getPhase()).toBe(0);

    // Optional steady-trim wind-tunnel visual preview advances phase smoothly from wallDtS
    streamlines.update({ ...common, simTime: 0, dtS: 0, wallDtS: 0.05, steadyTrimFlowPreview: true });
    const previewPhase1 = streamlines.getPhase();
    expect(previewPhase1).toBeGreaterThan(0);
    streamlines.update({ ...common, simTime: 0, dtS: 0, wallDtS: 0.05, steadyTrimFlowPreview: true });
    expect(streamlines.getPhase()).not.toBeCloseTo(previewPhase1, 4);

    // Leaving steadyTrimFlowPreview immediately restores exact deterministic simTime phase
    streamlines.update({ ...common, simTime: 1.42, dtS: 0, wallDtS: 0.05, steadyTrimFlowPreview: false });
    expect(streamlines.getPhase()).toBeCloseTo(phaseAt142, 12);

    streamlines.dispose();
  });

  it('splits wallDtS (camera damping) from simAdvanceS (strictly 0 when paused) in RendererEngine.renderFrame', async () => {
    const assets = await loadRealAssetsForTests();
    const mockRenderer = createMockWebGpuRenderer();
    const engine = await createRendererEngine({
      container: makeContainer(),
      width: 1280,
      height: 720,
      devicePixelRatio: 1,
      assets,
      renderBackend: 'webgpu',
      rendererFactory: { create: () => mockRenderer },
    });
    const pp = engine.getPostProcessing();
    vi.spyOn(pp!, 'render').mockResolvedValue(undefined);

    // 1. Continuous forward playback emits sparks
    for (let i = 1; i <= 6; i += 1) {
      const f = buildFrame({
        frameSeq: i,
        simTime: i * 0.02,
        velRoad: [70, 0, 0],
        rideHeightMm: [8, 16],
        bumpF: [6500, 5000, 0, 0],
        brakeDiscTempC: [850, 850, 520, 520],
        aeroDownforceN: 7500,
      });
      await engine.renderFrame(f, 1 / 60, { simAdvanceS: 0.02 });
    }
    const playingStats = engine.getStats().fxStats;
    expect(playingStats.activeSparks).toBeGreaterThan(0);
    expect(playingStats.activeStreamlines).toBe(12);
    expect(playingStats.brakeGlowIntensities[0]).toBeGreaterThan(0.5);

    // 2. Orbit camera while paused (wallDtS = 0.05 drives camera, simAdvanceS = 0 freezes FX)
    const thetaBefore = engine.cameraController.getSnapshot().theta;
    engine.cameraController.orbitBy(0.35, 0);
    const pausedFrame = buildFrame({
      frameSeq: 6,
      simTime: 0.12,
      velRoad: [70, 0, 0],
      rideHeightMm: [8, 16],
      bumpF: [6500, 5000, 0, 0],
      brakeDiscTempC: [850, 850, 520, 520],
      aeroDownforceN: 7500,
    });
    await engine.renderFrame(pausedFrame, 0.05, { simAdvanceS: 0 });
    expect(engine.cameraController.getSnapshot().theta).toBeGreaterThan(thetaBefore + 0.05);
    expect(engine.getStats().fxStats.activeSparks).toBe(playingStats.activeSparks);

    // 3. Backward seek clears sparks while keeping streamlines & instantaneous brakeGlow intact
    const rewoundFrame = buildFrame({
      frameSeq: 5,
      simTime: 0.10,
      velRoad: [70, 0, 0],
      rideHeightMm: [8, 16],
      bumpF: [6500, 5000, 0, 0],
      brakeDiscTempC: [910, 910, 580, 580],
      aeroDownforceN: 7500,
    });
    const rewoundStats = await engine.renderFrame(rewoundFrame, 1 / 60, { simAdvanceS: -0.02 });
    expect(rewoundStats.fxStats.activeSparks).toBe(0);
    expect(rewoundStats.fxStats.activeStreamlines).toBe(12);
    expect(rewoundStats.fxStats.brakeGlowIntensities[0]).toBeCloseTo(
      computeBrakeGlowIntensity(910),
      6,
    );

    engine.dispose();
    assets.dispose();
    expect(engine.lifecycle.getStats().leakCount).toBe(0);
  });
});

describe('M2 Demand-Driven Idle Rendering (CameraController.isSettled & Engine.isVisualSettled)', () => {
  it('converges CameraController.isSettled() across orbit, zoom, pan, drag, animated presets, and auto-rotate', () => {
    const cam = createCameraController({ width: 1280, height: 720 });
    // Constructor applies immediate threeQuarter preset -> settled right away
    expect(cam.isSettled()).toBe(true);

    // 1. Orbit wakes immediately and converges within finite damping steps
    cam.orbitBy(0.35, -0.15);
    expect(cam.isSettled()).toBe(false);
    let steps = 0;
    while (!cam.isSettled() && steps < 200) {
      cam.update(1 / 60);
      steps += 1;
    }
    expect(cam.isSettled()).toBe(true);
    expect(steps).toBeGreaterThan(5);
    expect(steps).toBeLessThan(120);
    const settledRev = cam.getPoseRevision();
    cam.update(1 / 60);
    expect(cam.getPoseRevision()).toBe(settledRev);

    // 2. Zoom & Pan wake and converge
    cam.zoomBy(1.4);
    expect(cam.isSettled()).toBe(false);
    for (let i = 0; i < 120 && !cam.isSettled(); i += 1) cam.update(1 / 60);
    expect(cam.isSettled()).toBe(true);

    cam.panBy(60, -30);
    expect(cam.isSettled()).toBe(false);
    for (let i = 0; i < 120 && !cam.isSettled(); i += 1) cam.update(1 / 60);
    expect(cam.isSettled()).toBe(true);

    // 3. Active drag keeps camera unsettled even with zero movement until drag ends
    cam.setDragging(true);
    expect(cam.isSettled()).toBe(false);
    cam.update(0.5);
    expect(cam.isSettled()).toBe(false);
    cam.setDragging(false);
    cam.update(1 / 60);
    expect(cam.isSettled()).toBe(true);

    // 4. Animated preset transition stays unsettled until t >= 1
    cam.setPreset('side');
    expect(cam.isSettled()).toBe(false);
    cam.update(0.4);
    expect(cam.isSettled()).toBe(false);
    cam.update(0.5);
    expect(cam.isSettled()).toBe(true);
    expect(Math.abs(cam.getSnapshot().theta - Math.PI / 2)).toBeLessThan(CAMERA_SETTLE_ANGLE_EPS);

    // 5. Auto-rotate stays unsettled until turned off & damped
    cam.setAutoRotate(true);
    expect(cam.isSettled()).toBe(false);
    cam.update(0.2);
    expect(cam.isSettled()).toBe(false);
    cam.setAutoRotate(false);
    for (let i = 0; i < 120 && !cam.isSettled(); i += 1) cam.update(1 / 60);
    expect(cam.isSettled()).toBe(true);

    cam.dispose();
  });

  it('reports Engine.isVisualSettled() / isCameraSettled() accurately for hibernation and zero-latency wakeup', async () => {
    const assets = await loadRealAssetsForTests();
    let inFlightHook: (() => void) | null = null;
    const mockRenderer = createMockWebGpuRenderer();
    const engine = await createRendererEngine({
      container: makeContainer(),
      width: 1280,
      height: 720,
      devicePixelRatio: 1,
      assets,
      renderBackend: 'webgpu',
      rendererFactory: { create: () => mockRenderer },
    });

    const pp = engine.getPostProcessing()!;
    vi.spyOn(pp, 'render').mockImplementation(async () => {
      if (inFlightHook) {
        const fn = inFlightHook;
        inFlightHook = null;
        fn();
      }
    });

    // Before first render, viewport has unrendered initial visual state
    expect(engine.isCameraSettled()).toBe(true);
    expect(engine.isVisualSettled()).toBe(false);

    const frame = buildFrame({ frameSeq: 1, simTime: 0.5, velRoad: [50, 0, 0], aeroDownforceN: 6000 });
    await engine.renderFrame(frame, 1 / 60, { simAdvanceS: 0 });
    expect(engine.isCameraSettled()).toBe(true);
    expect(engine.isVisualSettled()).toBe(true);

    // Wakeup 1: Orbit camera -> unsettled during damping -> settles again
    engine.cameraController.orbitBy(0.25, 0);
    expect(engine.isCameraSettled()).toBe(false);
    expect(engine.isVisualSettled()).toBe(false);
    let frames = 0;
    while (!engine.isVisualSettled() && frames < 150) {
      await engine.renderFrame(frame, 1 / 60, { simAdvanceS: 0 });
      frames += 1;
    }
    expect(engine.isCameraSettled()).toBe(true);
    expect(engine.isVisualSettled()).toBe(true);

    // Wakeup 2: Instant camera projection change wakes for 1 frame, then hibernates
    engine.cameraController.setProjection('orthographic');
    expect(engine.isCameraSettled()).toBe(true);
    expect(engine.isVisualSettled()).toBe(false);
    await engine.renderFrame(frame, 1 / 60, { simAdvanceS: 0 });
    expect(engine.isVisualSettled()).toBe(true);

    // Wakeup 3: Layer visibility toggle wakes for 1 frame, then hibernates
    engine.setViewportState({ showLoads: false });
    expect(engine.isVisualSettled()).toBe(false);
    await engine.renderFrame(frame, 1 / 60, { simAdvanceS: 0 });
    expect(engine.isVisualSettled()).toBe(true);

    // Wakeup 4: TrackGeometrySnapshot switch wakes for 1 frame, then hibernates
    engine.setTrackGeometry(
      createTrackGeometrySnapshot({
        ...DEFAULT_RIG_CONFIG,
        condition: { ...DEFAULT_RIG_CONFIG.condition, slope: 3 },
      }),
    );
    expect(engine.isVisualSettled()).toBe(false);
    await engine.renderFrame(frame, 1 / 60, { simAdvanceS: 0 });
    expect(engine.isVisualSettled()).toBe(true);

    // Wakeup 5: Concurrent mutation during in-flight render keeps visual unsettled (no dropped wakeup)
    engine.markVisualDirty();
    inFlightHook = () => {
      engine.setViewportState({ opaqueBody: false });
    };
    await engine.renderFrame(frame, 1 / 60, { simAdvanceS: 0 });
    expect(engine.isVisualSettled()).toBe(false);
    await engine.renderFrame(frame, 1 / 60, { simAdvanceS: 0 });
    expect(engine.isVisualSettled()).toBe(true);

    // Wakeup 6: Active steady-trim wind-tunnel preview keeps visual unsettled while enabled
    await engine.renderFrame(frame, 1 / 60, {
      simAdvanceS: 0,
      steadyTrimFlowPreview: true,
    });
    expect(engine.isVisualSettled()).toBe(false);
    await engine.renderFrame(frame, 1 / 60, {
      simAdvanceS: 0,
      steadyTrimFlowPreview: false,
    });
    expect(engine.isVisualSettled()).toBe(true);

    engine.dispose();
    assets.dispose();
    expect(engine.lifecycle.getStats().leakCount).toBe(0);
  });
});
