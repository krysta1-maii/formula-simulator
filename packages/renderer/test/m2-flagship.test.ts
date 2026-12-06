import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import {
  CORE_FRAME_OFFSETS,
  CORE_FRAME_WORD_COUNT,
  FRAME_EXTENSION_OFFSETS,
  FRAME_EXTENSION_WORD_COUNT,
  SUBSYSTEM_IDS,
  type GraphicsSettingsV1,
  type SpecV3,
  type SubsystemId,
} from '@fs01/protocol';
import {
  AnalyticSubsystemPicker,
  DEFAULT_RIG_CONFIG,
  FrameCanonicalizer,
  LinkageForceSolver,
  RIG_SHADOW_FRUSTUM_HALF_EXTENT,
  SOLVER_FLAG_FINITE,
  SUBSYSTEM_OBB_COUNT,
  TRANSPARENT_MRT_NORMAL_NODE,
  buildRefCorners,
  buildSubsystemObbs,
  canonicalizeFramePair,
  computeClampedRenderResolution,
  createCar,
  createLifecycleTracker,
  createPbrMaterialLibrary,
  createPostProcessingPipeline,
  createRendererEngine,
  createStudioEnvDataTexture,
  createStudioEnvironmentHook,
  decompressGzipBytes,
  encodeLinkageForceColor,
  extractHeadingYawRad,
  fpsCapToIntervalMs,
  parseStudioEnvBinary,
  type CornerLinkageForces,
} from '../src/index';
import type { LoadedR2Assets, ManifestV1 } from '../src/types';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = path.resolve(TEST_DIR, '../../asset-pipeline/assets');

function eulerToQuatWxyz(rollRad: number, pitchRad: number, yawRad: number): [number, number, number, number] {
  // Intrinsic Y-Z-X matching FS-01 right-handed +X forward / +Y up / +Z right
  const qY = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yawRad);
  const qZ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), pitchRad);
  const qX = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), rollRad);
  const q = qY.multiply(qZ).multiply(qX).normalize();
  return [q.w, q.x, q.y, q.z];
}

function makeHighSpeedYawedFrame(params?: {
  bx?: number;
  by?: number;
  bz?: number;
  yawRad?: number;
  pitchRad?: number;
  rollRad?: number;
  vx?: number;
  vz?: number;
}): { core: Float64Array; extension: Float64Array } {
  const bx = params?.bx ?? 250.0;
  const by = params?.by ?? 0.34;
  const bz = params?.bz ?? -40.0;
  const yawRad = params?.yawRad ?? (135 * Math.PI) / 180;
  const pitchRad = params?.pitchRad ?? (2.5 * Math.PI) / 180;
  const rollRad = params?.rollRad ?? (-3.2 * Math.PI) / 180;

  const core = new Float64Array(CORE_FRAME_WORD_COUNT);
  const extension = new Float64Array(FRAME_EXTENSION_WORD_COUNT);
  core[CORE_FRAME_OFFSETS.frame_seq] = 42;
  core[CORE_FRAME_OFFSETS.sim_time] = 4.2;
  core[CORE_FRAME_OFFSETS.solver_flags] = SOLVER_FLAG_FINITE;

  const [bw, bqx, bqy, bqz] = eulerToQuatWxyz(rollRad, pitchRad, yawRad);
  const bodyQ = new THREE.Quaternion(bqx, bqy, bqz, bw);
  const bodyP = new THREE.Vector3(bx, by, bz);

  core[CORE_FRAME_OFFSETS.body_pos] = bx;
  core[CORE_FRAME_OFFSETS.body_pos + 1] = by;
  core[CORE_FRAME_OFFSETS.body_pos + 2] = bz;
  core[CORE_FRAME_OFFSETS.body_quat] = bw;
  core[CORE_FRAME_OFFSETS.body_quat + 1] = bqx;
  core[CORE_FRAME_OFFSETS.body_quat + 2] = bqy;
  core[CORE_FRAME_OFFSETS.body_quat + 3] = bqz;

  // Body-local velocity rotated to road frame (65 m/s forward, 4 m/s lateral)
  const velLocal = new THREE.Vector3(params?.vx ?? 65, -0.1, params?.vz ?? 4);
  const velRoad = velLocal.clone().applyAxisAngle(new THREE.Vector3(0, 1, 0), yawRad);
  core[CORE_FRAME_OFFSETS.vel_road] = velRoad.x;
  core[CORE_FRAME_OFFSETS.vel_road + 1] = velRoad.y;
  core[CORE_FRAME_OFFSETS.vel_road + 2] = velRoad.z;

  const wheelLocalOffsets: readonly [number, number, number][] = [
    [1.7, 0.015, -0.8],
    [1.7, 0.015, 0.8],
    [-1.7, 0.02, -0.755],
    [-1.7, 0.02, 0.755],
  ];
  const steerQ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.14);
  const spinQ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), -1.1);

  for (let i = 0; i < 4; i += 1) {
    const off = wheelLocalOffsets[i]!;
    const wp = new THREE.Vector3(off[0], off[1], off[2]).applyQuaternion(bodyQ).add(bodyP);
    const wOff = CORE_FRAME_OFFSETS.wheel_pos + i * 3;
    core[wOff] = wp.x;
    core[wOff + 1] = wp.y;
    core[wOff + 2] = wp.z;

    const wq = bodyQ.clone();
    if (i < 2) wq.multiply(steerQ);
    wq.multiply(spinQ).normalize();
    const qOff = CORE_FRAME_OFFSETS.wheel_quat + i * 4;
    core[qOff] = wq.w;
    core[qOff + 1] = wq.x;
    core[qOff + 2] = wq.y;
    core[qOff + 3] = wq.z;

    const cOff = CORE_FRAME_OFFSETS.contact_road + i * 3;
    core[cOff] = wp.x;
    core[cOff + 1] = 0;
    core[cOff + 2] = wp.z;

    core[CORE_FRAME_OFFSETS.normal_load + i] = i < 2 ? 3200 : 2100;
    core[CORE_FRAME_OFFSETS.tire_fx + i] = i < 2 ? -3600 : -1800;
    core[CORE_FRAME_OFFSETS.tire_fy + i] = i < 2 ? 1200 : 900;
  }

  const cgWorld = new THREE.Vector3(-0.15, 0.3, 0.02).applyQuaternion(bodyQ).add(bodyP);
  const projWorld = new THREE.Vector3(-0.15, 0, 0.02).applyAxisAngle(new THREE.Vector3(0, 1, 0), yawRad).add(new THREE.Vector3(bx, 0, bz));
  const copWorld = new THREE.Vector3(-0.22, 0.35, 0).applyAxisAngle(new THREE.Vector3(0, 1, 0), yawRad).add(new THREE.Vector3(bx, 0, bz));

  extension[FRAME_EXTENSION_OFFSETS.cg_world] = cgWorld.x;
  extension[FRAME_EXTENSION_OFFSETS.cg_world + 1] = cgWorld.y;
  extension[FRAME_EXTENSION_OFFSETS.cg_world + 2] = cgWorld.z;
  extension[FRAME_EXTENSION_OFFSETS.proj_world] = projWorld.x;
  extension[FRAME_EXTENSION_OFFSETS.proj_world + 1] = projWorld.y;
  extension[FRAME_EXTENSION_OFFSETS.proj_world + 2] = projWorld.z;
  extension[FRAME_EXTENSION_OFFSETS.aero_cop_road] = copWorld.x;
  extension[FRAME_EXTENSION_OFFSETS.aero_cop_road + 1] = copWorld.y;
  extension[FRAME_EXTENSION_OFFSETS.aero_cop_road + 2] = copWorld.z;
  extension[FRAME_EXTENSION_OFFSETS.euler_deg] = -3.2;
  extension[FRAME_EXTENSION_OFFSETS.euler_deg + 1] = 2.5;
  extension[FRAME_EXTENSION_OFFSETS.euler_deg + 2] = 135;

  return { core, extension };
}

async function loadRealAssetsForTests(): Promise<LoadedR2Assets> {
  const manifestRaw = await readFile(path.join(ASSETS_DIR, 'manifest.v1.json'), 'utf8');
  const manifest = JSON.parse(manifestRaw) as ManifestV1;
  const glbBytes = await readFile(path.join(ASSETS_DIR, 'fs01-2026-car.glb'));
  await MeshoptDecoder.ready;
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const carGltf = await new Promise<any>((resolve, reject) => {
    loader.parse(
      glbBytes.buffer.slice(glbBytes.byteOffset, glbBytes.byteOffset + glbBytes.byteLength),
      '',
      resolve,
      reject,
    );
  });
  const envGz = await readFile(path.join(ASSETS_DIR, 'studio-env.bin'));
  const parsedEnv = parseStudioEnvBinary(await decompressGzipBytes(envGz));
  const envTex = createStudioEnvDataTexture(parsedEnv);

  const manifestByNodeName = new Map(manifest.nodes.map((n) => [n.name, n]));
  const manifestByArtifactName = new Map(manifest.artifacts.map((a) => [a.name, a]));
  const atlasRegions = new Map<string, any>();
  for (const art of manifest.artifacts) {
    if (art.atlas?.regions) {
      for (const r of art.atlas.regions) atlasRegions.set(r.name, r);
    }
  }

  return {
    manifest,
    manifestByNodeName,
    manifestByArtifactName,
    atlasRegions,
    carGltf,
    textures: {} as any,
    studioEnv: { ...parsedEnv, texture: envTex },
    dispose() {
      envTex.dispose();
    },
  };
}

function createMockWebGpuRenderer(opts?: {
  isWebGPURenderer?: boolean;
  maxTextureDimension2D?: number;
  adapterName?: string;
  adapterVendor?: string;
  adapterArchitecture?: string;
}) {
  const maxDim = opts?.maxTextureDimension2D ?? 8192;
  let pixelRatio = 1;
  let width = 1280;
  let height = 720;
  const domElement = {
    width: 1280,
    height: 720,
    parentNode: null as any,
    addEventListener() {},
    removeEventListener() {},
  };
  return {
    ...(opts?.isWebGPURenderer ? { isWebGPURenderer: true } : {}),
    domElement,
    shadowMap: { enabled: true },
    backend: {
      isWebGPUBackend: true,
      device: {
        limits: { maxTextureDimension2D: maxDim },
        adapterInfo: {
          description: opts?.adapterName ?? 'NVIDIA GeForce RTX 5070 Ti',
          vendor: opts?.adapterVendor ?? 'nvidia',
          architecture: opts?.adapterArchitecture ?? 'blackwell',
        },
        destroy() {},
      },
    },
    info: { autoReset: false, render: { drawCalls: 18, triangles: 48000 }, reset() {} },
    async init() {},
    setPixelRatio(r: number) {
      pixelRatio = r;
      domElement.width = Math.round(width * pixelRatio);
      domElement.height = Math.round(height * pixelRatio);
    },
    getPixelRatio() {
      return pixelRatio;
    },
    setSize(w: number, h: number) {
      width = w;
      height = h;
      domElement.width = Math.round(width * pixelRatio);
      domElement.height = Math.round(height * pixelRatio);
    },
    getSize(out: any) {
      out.set(width, height);
      return out;
    },
    render() {},
    async renderAsync() {},
    dispose() {},
  };
}

describe('v0.9.0 M2 flagship renderer upgrades', () => {
  it('SE(2) canonicalization anchors body_pos, zeroes yaw, preserves rigid geometry & uses zero-alloc double buffering', () => {
    const { core, extension } = makeHighSpeedYawedFrame({
      bx: 250,
      by: 0.34,
      bz: -40,
      yawRad: (135 * Math.PI) / 180,
      pitchRad: (2.5 * Math.PI) / 180,
      rollRad: (-3.2 * Math.PI) / 180,
      vx: 65,
      vz: 4,
    });

    const canonicalizer = new FrameCanonicalizer();
    const slotA = canonicalizer.canonicalize(core, extension);
    const slotB = canonicalizer.canonicalize(core, extension);
    const slotC = canonicalizer.canonicalize(core, extension);

    // Double-buffered zero allocation: 3rd call reuses exact same Float64Array buffers as 1st call
    expect(slotA.core).not.toBe(slotB.core);
    expect(slotC.core).toBe(slotA.core);
    expect(slotC.extension).toBe(slotA.extension);

    // Original input buffers are untouched (read-only)
    expect(core[CORE_FRAME_OFFSETS.body_pos]).toBe(250);
    expect(core[CORE_FRAME_OFFSETS.body_pos + 2]).toBe(-40);

    // Canonical body position is anchored at (0, y, 0)
    const c = slotA.core;
    const e = slotA.extension;
    expect(c[CORE_FRAME_OFFSETS.body_pos]).toBeCloseTo(0, 10);
    expect(c[CORE_FRAME_OFFSETS.body_pos + 1]).toBeCloseTo(0.34, 10);
    expect(c[CORE_FRAME_OFFSETS.body_pos + 2]).toBeCloseTo(0, 10);

    // Heading yaw is zeroed while pitch & roll are preserved
    const yawAfter = extractHeadingYawRad(
      c[CORE_FRAME_OFFSETS.body_quat]!,
      c[CORE_FRAME_OFFSETS.body_quat + 1]!,
      c[CORE_FRAME_OFFSETS.body_quat + 2]!,
      c[CORE_FRAME_OFFSETS.body_quat + 3]!,
    );
    expect(Math.abs(yawAfter)).toBeLessThan(1e-7);
    expect(e[FRAME_EXTENSION_OFFSETS.euler_deg + 2]).toBe(0);

    const origBodyQ = new THREE.Quaternion(
      core[CORE_FRAME_OFFSETS.body_quat + 1]!,
      core[CORE_FRAME_OFFSETS.body_quat + 2]!,
      core[CORE_FRAME_OFFSETS.body_quat + 3]!,
      core[CORE_FRAME_OFFSETS.body_quat]!,
    );
    const canBodyQ = new THREE.Quaternion(
      c[CORE_FRAME_OFFSETS.body_quat + 1]!,
      c[CORE_FRAME_OFFSETS.body_quat + 2]!,
      c[CORE_FRAME_OFFSETS.body_quat + 3]!,
      c[CORE_FRAME_OFFSETS.body_quat]!,
    );
    // Up vector Y-component (depends on pitch & roll only) is strictly preserved
    const origUp = new THREE.Vector3(0, 1, 0).applyQuaternion(origBodyQ);
    const canUp = new THREE.Vector3(0, 1, 0).applyQuaternion(canBodyQ);
    expect(canUp.y).toBeCloseTo(origUp.y, 8);

    // Velocity rotated into canonical chassis-heading frame
    expect(c[CORE_FRAME_OFFSETS.vel_road]).toBeCloseTo(65, 6);
    expect(c[CORE_FRAME_OFFSETS.vel_road + 1]).toBeCloseTo(-0.1, 6);
    expect(c[CORE_FRAME_OFFSETS.vel_road + 2]).toBeCloseTo(4, 6);

    // All 4 wheels, contacts, CG, CoP preserve exact rigid distances & relative orientations
    const origBodyPos = new THREE.Vector3(250, 0.34, -40);
    const canBodyPos = new THREE.Vector3(0, 0.34, 0);
    for (let i = 0; i < 4; i += 1) {
      const wOff = CORE_FRAME_OFFSETS.wheel_pos + i * 3;
      const cOff = CORE_FRAME_OFFSETS.contact_road + i * 3;
      const qOff = CORE_FRAME_OFFSETS.wheel_quat + i * 4;

      const origW = new THREE.Vector3(core[wOff]!, core[wOff + 1]!, core[wOff + 2]!);
      const canW = new THREE.Vector3(c[wOff]!, c[wOff + 1]!, c[wOff + 2]!);
      expect(canW.distanceTo(canBodyPos)).toBeCloseTo(origW.distanceTo(origBodyPos), 8);

      const origC = new THREE.Vector3(core[cOff]!, core[cOff + 1]!, core[cOff + 2]!);
      const canC = new THREE.Vector3(c[cOff]!, c[cOff + 1]!, c[cOff + 2]!);
      expect(canC.distanceTo(canW)).toBeCloseTo(origC.distanceTo(origW), 8);

      const origWq = new THREE.Quaternion(core[qOff + 1]!, core[qOff + 2]!, core[qOff + 3]!, core[qOff]!);
      const canWq = new THREE.Quaternion(c[qOff + 1]!, c[qOff + 2]!, c[qOff + 3]!, c[qOff]!);
      const relOrig = origBodyQ.clone().invert().multiply(origWq);
      const relCan = canBodyQ.clone().invert().multiply(canWq);
      expect(relOrig.angleTo(relCan)).toBeLessThan(1e-7);
    }

    const origCg = new THREE.Vector3(
      extension[FRAME_EXTENSION_OFFSETS.cg_world]!,
      extension[FRAME_EXTENSION_OFFSETS.cg_world + 1]!,
      extension[FRAME_EXTENSION_OFFSETS.cg_world + 2]!,
    );
    const canCg = new THREE.Vector3(
      e[FRAME_EXTENSION_OFFSETS.cg_world]!,
      e[FRAME_EXTENSION_OFFSETS.cg_world + 1]!,
      e[FRAME_EXTENSION_OFFSETS.cg_world + 2]!,
    );
    expect(canCg.distanceTo(canBodyPos)).toBeCloseTo(origCg.distanceTo(origBodyPos), 8);

    // Direct canonicalizeFramePair also fills outMeta cleanly
    const dstC = new Float64Array(CORE_FRAME_WORD_COUNT);
    const dstE = new Float64Array(FRAME_EXTENSION_WORD_COUNT);
    const meta = { originX: 0, originZ: 0, yawRad: 0 };
    canonicalizeFramePair(core, extension, dstC, dstE, meta);
    expect(meta.originX).toBeCloseTo(250, 8);
    expect(meta.originZ).toBeCloseTo(-40, 8);
    expect(meta.yawRad).toBeCloseTo((135 * Math.PI) / 180, 5);
  });

  it('6x6 Plücker linkage equilibrium solves accurately for braking vs rear driving & stays finite under singular geometry', () => {
    const corners = buildRefCorners();
    const solver = new LinkageForceSolver();

    const solveForCorner = (
      cornerIndex: 0 | 1 | 2 | 3,
      fz: number,
      fx: number,
      fy: number,
    ): CornerLinkageForces => {
      const corner = corners[cornerIndex]!;
      const hubX = corner.front ? 1.7 : -1.7;
      const hubY = 0.355;
      const hubZ = corner.zSign * (corner.front ? 0.8 : 0.755);
      const hub = new THREE.Vector3(hubX, hubY, hubZ);
      const cp = new THREE.Vector3(hubX, 0.0, hubZ);
      const pushBody = corner.rocker.pivot.clone().add(corner.rocker.pushArm);
      const out: CornerLinkageForces = {
        cornerIndex,
        axialForcesN: new Float64Array(6),
        residualNorm: 0,
        regularized: false,
      };

      return solver.solveCorner(
        {
          front: corner.front,
          hubChassis: hub,
          contactChassis: cp,
          spinAxisChassis: new THREE.Vector3(0, 0, 1),
          forceChassis: new THREE.Vector3(fx, fz, fy),
          longForceChassis: new THREE.Vector3(fx, 0, 0),
          rawTireFxN: fx,
          bodyPoints: [
            corner.body.upperFront,
            corner.body.upperRear,
            corner.body.lowerFront,
            corner.body.lowerRear,
            pushBody,
            corner.body.track,
          ],
          uprightPoints: [
            hub.clone().add(corner.wheelLocal.upper),
            hub.clone().add(corner.wheelLocal.upper),
            hub.clone().add(corner.wheelLocal.lower),
            hub.clone().add(corner.wheelLocal.lower),
            hub.clone().add(corner.wheelLocal.push),
            hub.clone().add(corner.wheelLocal.track),
          ],
        },
        out,
      );
    };

    // 1. Front corner heavy braking + cornering + vertical load -> exact 6-DOF equilibrium
    const frontBrake = solveForCorner(0, 3500, -4200, 1800);
    expect(frontBrake.residualNorm).toBeLessThan(1e-3);
    expect(frontBrake.regularized).toBe(false);
    for (let i = 0; i < 6; i += 1) {
      expect(Number.isFinite(frontBrake.axialForcesN[i])).toBe(true);
    }

    // 2. Rear corner outboard braking (Fx = -3000) vs inboard differential driving (Fx = +3000)
    // Outboard brake caliper transfers full wheel-radius pitching moment M_z = (r_cp - r_hub) x F_x
    // (= -(-0.355)*(-3000) = -1065 N·m -> linkage reacts +1065 N·m) into the 6-rod linkage,
    // whereas inboard differential halfshaft cancels spin-axis driving torque on the upright
    // so linkage spin-axis reaction moment M_z === 0 N·m!
    const computeLinkageSpinMomentZ = (cornerIndex: 0 | 1 | 2 | 3, axialForcesN: Float64Array): number => {
      const corner = corners[cornerIndex]!;
      const hubX = corner.front ? 1.7 : -1.7;
      const hubY = 0.355;
      const hubZ = corner.zSign * (corner.front ? 0.8 : 0.755);
      const hub = new THREE.Vector3(hubX, hubY, hubZ);
      const pushBody = corner.rocker.pivot.clone().add(corner.rocker.pushArm);
      const bodyPts = [
        corner.body.upperFront,
        corner.body.upperRear,
        corner.body.lowerFront,
        corner.body.lowerRear,
        pushBody,
        corner.body.track,
      ];
      const upPts = [
        hub.clone().add(corner.wheelLocal.upper),
        hub.clone().add(corner.wheelLocal.upper),
        hub.clone().add(corner.wheelLocal.lower),
        hub.clone().add(corner.wheelLocal.lower),
        hub.clone().add(corner.wheelLocal.push),
        hub.clone().add(corner.wheelLocal.track),
      ];
      let mz = 0;
      for (let k = 0; k < 6; k += 1) {
        const u = bodyPts[k]!.clone().sub(upPts[k]!).normalize();
        const r = upPts[k]!.clone().sub(hub);
        const fVec = u.multiplyScalar(axialForcesN[k]!);
        mz += r.x * fVec.y - r.y * fVec.x;
      }
      return mz;
    };

    const rearBrake = solveForCorner(2, 2800, -3000, 0);
    const rearDrive = solveForCorner(2, 2800, +3000, 0);
    expect(rearBrake.residualNorm).toBeLessThan(1e-3);
    expect(rearDrive.residualNorm).toBeLessThan(1e-3);

    const brakeLinkageMz = computeLinkageSpinMomentZ(2, rearBrake.axialForcesN);
    const driveLinkageMz = computeLinkageSpinMomentZ(2, rearDrive.axialForcesN);
    // Outboard caliper braking: r_y = -0.355, Fx = -3000 -> M_ext_z = -(-0.355)*(-3000) = -1065 -> linkage reacts +1065 N·m
    expect(brakeLinkageMz).toBeCloseTo(0.355 * 3000, 2);
    // Inboard differential halfshaft rear drive: spin-axis drive torque cancelled on upright -> linkage M_z === 0 N·m
    expect(Math.abs(driveLinkageMz)).toBeLessThan(1e-3);
    // Longitudinal differential force couple on upper/lower A-arm legs (fore - aft) differs sharply between braking & driving
    const brakeLongDiff = Math.abs(
      (rearBrake.axialForcesN[2]! - rearBrake.axialForcesN[3]!) -
        (rearBrake.axialForcesN[0]! - rearBrake.axialForcesN[1]!),
    );
    const driveLongDiff = Math.abs(
      (rearDrive.axialForcesN[2]! - rearDrive.axialForcesN[3]!) -
        (rearDrive.axialForcesN[0]! - rearDrive.axialForcesN[1]!),
    );
    expect(brakeLongDiff).toBeGreaterThan(driveLongDiff * 2.0);

    // 3. Singularity safety: degenerate collinear rods must never yield NaN / Infinity
    const hub = new THREE.Vector3(1.7, 0.355, -0.8);
    const degenerateIn = Array.from({ length: 6 }, () => new THREE.Vector3(1.0, 0.355, -0.2));
    const degenerateOut = Array.from({ length: 6 }, () => new THREE.Vector3(1.7, 0.355, -0.2));
    const singularOut: CornerLinkageForces = {
      cornerIndex: 1,
      axialForcesN: new Float64Array(6),
      residualNorm: 0,
      regularized: false,
    };
    const singularRes = solver.solveCorner(
      {
        front: true,
        hubChassis: hub,
        contactChassis: new THREE.Vector3(1.7, 0, -0.8),
        spinAxisChassis: new THREE.Vector3(0, 0, 1),
        forceChassis: new THREE.Vector3(-2000, 3000, 1500),
        longForceChassis: new THREE.Vector3(-2000, 0, 0),
        rawTireFxN: -2000,
        bodyPoints: degenerateIn as [
          THREE.Vector3,
          THREE.Vector3,
          THREE.Vector3,
          THREE.Vector3,
          THREE.Vector3,
          THREE.Vector3,
        ],
        uprightPoints: degenerateOut as [
          THREE.Vector3,
          THREE.Vector3,
          THREE.Vector3,
          THREE.Vector3,
          THREE.Vector3,
          THREE.Vector3,
        ],
      },
      singularOut,
    );
    expect(singularRes.regularized).toBe(true);
    for (let i = 0; i < 6; i += 1) {
      expect(Number.isFinite(singularRes.axialForcesN[i])).toBe(true);
    }

    // 4. Compression red / tension blue color mapping
    const colorBuf = new Float32Array(12);
    encodeLinkageForceColor(-4500, colorBuf, 0);
    encodeLinkageForceColor(+4500, colorBuf, 4);
    encodeLinkageForceColor(0, colorBuf, 8);
    expect(colorBuf[0]!).toBeGreaterThan(colorBuf[2]! * 2.5); // Red > Blue for compression
    expect(colorBuf[6]!).toBeGreaterThan(colorBuf[4]! * 2.5); // Blue > Red for tension
    expect(Math.abs(colorBuf[8]! - colorBuf[10]!)).toBeLessThan(0.15); // Neutral slate
  });

  it('zero-Raycaster 17-OBB analytic picking covers all 11 SubsystemIds in perspective & orthographic cameras', () => {
    const spec: SpecV3 = DEFAULT_RIG_CONFIG.spec;
    const obbs = buildSubsystemObbs(spec, DEFAULT_RIG_CONFIG.setup);
    expect(obbs.length).toBe(SUBSYSTEM_OBB_COUNT);
    expect(obbs.length).toBe(17);

    const coveredIds = new Set<SubsystemId>(obbs.map((o) => o.subsystemId));
    for (const id of SUBSYSTEM_IDS) {
      expect(coveredIds.has(id), `SubsystemId "${id}" must be mapped by >= 1 OBB`).toBe(true);
    }
    expect(coveredIds.size).toBe(11);

    const picker = new AnalyticSubsystemPicker(spec, DEFAULT_RIG_CONFIG.setup);
    expect(picker.getStats()).toEqual({
      obbCount: 17,
      subsystemCount: 11,
      raycasterCalls: 0,
    });

    // Spy on THREE.Raycaster prototype if present to guarantee 0 calls
    const raycasterProto = (THREE as any).Raycaster?.prototype;
    const intersectSpy = raycasterProto?.intersectObjects
      ? vi.spyOn(raycasterProto, 'intersectObjects')
      : null;

    const width = 1280;
    const height = 720;
    const chassisMatrix = new THREE.Matrix4().makeTranslation(0, 0.34, 0);

    const perspCam = new THREE.PerspectiveCamera(40, width / height, 0.1, 100);
    const orthoCam = new THREE.OrthographicCamera(-3.5, 3.5, 2.0, -2.0, 0.1, 100);

    const testCamera = (cam: THREE.PerspectiveCamera | THREE.OrthographicCamera) => {
      const hitSubsystems = new Set<SubsystemId>();
      for (const obb of obbs) {
        // Aim camera from an unobstructed vantage point straight at the target OBB center
        const targetWorld = new THREE.Vector3(obb.center[0], obb.center[1], obb.center[2]).applyMatrix4(
          chassisMatrix,
        );
        // Pick a clear side/top/front vantage depending on subsystem position
        const offset =
          obb.subsystemId === 'chassisAndDrivetrain'
            ? new THREE.Vector3(0.4, 2.2, 2.5)
            : obb.subsystemId === 'rideAndBumpStop'
              ? new THREE.Vector3(0.0, -1.8, 2.2)
              : obb.internal
                ? new THREE.Vector3(0.0, 2.4, 0.01)
                : new THREE.Vector3(0.2, 1.2, obb.center[2] < 0 ? -3.0 : 3.0);

        cam.position.copy(targetWorld).add(offset);
        cam.lookAt(targetWorld);
        cam.updateMatrixWorld(true);
        cam.updateProjectionMatrix();

        // Project targetWorld to CSS viewport pixel coordinates
        const ndc = targetWorld.clone().project(cam);
        const px = (ndc.x * 0.5 + 0.5) * width;
        const py = (-ndc.y * 0.5 + 0.5) * height;

        // For chassis fallback shell, click an uncluttered upper sidepod point outside internal OBBs
        const probeWorld =
          obb.subsystemId === 'chassisAndDrivetrain'
            ? new THREE.Vector3(0.55, 0.68, 0.28).applyMatrix4(chassisMatrix)
            : obb.subsystemId === 'rideAndBumpStop'
              ? new THREE.Vector3(0.45, 0.08, 0.58).applyMatrix4(chassisMatrix)
              : targetWorld;
        const pNdc = probeWorld.clone().project(cam);
        const probeX = (pNdc.x * 0.5 + 0.5) * width;
        const probeY = (-pNdc.y * 0.5 + 0.5) * height;

        const hovered = picker.hoverSubsystem(probeX, probeY, width, height, cam, chassisMatrix, obb.internal);
        const picked = picker.pickSubsystem(probeX, probeY, width, height, cam, chassisMatrix, obb.internal);
        expect(hovered, `Expected hover hit for ${obb.id} (${obb.subsystemId})`).toBe(obb.subsystemId);
        expect(picked, `Expected pick hit for ${obb.id} (${obb.subsystemId})`).toBe(obb.subsystemId);
        hitSubsystems.add(picked!);
        void px;
        void py;
      }
      expect(hitSubsystems.size).toBe(11);
    };

    testCamera(perspCam);
    testCamera(orthoCam);

    // Miss outside viewport returns null
    expect(picker.hoverSubsystem(10, 10, width, height, perspCam, chassisMatrix, false)).toBeNull();
    expect(picker.getStats().raycasterCalls).toBe(0);
    if (intersectSpy) {
      expect(intersectSpy).not.toHaveBeenCalled();
      intersectSpy.mockRestore();
    }
  });

  it('highPoly geometry tier upgrades radial segments & CNC chamfers and disposes cleanly with 0 leaks', async () => {
    const assets = await loadRealAssetsForTests();
    const lifecycle = createLifecycleTracker();
    const studioEnv = createStudioEnvironmentHook(assets.studioEnv);
    const materials = createPbrMaterialLibrary({
      textures: assets.textures,
      studioEnv,
      lifecycle,
    });

    const car = createCar({
      assets,
      spec: DEFAULT_RIG_CONFIG.spec,
      materials,
      lifecycle,
      initialView: DEFAULT_RIG_CONFIG.view,
    });

    const countMeshVerts = (name: string): number => {
      const m = car.root.getObjectByName(name) as THREE.Mesh | undefined;
      return m?.geometry?.getAttribute('position')?.count ?? 0;
    };

    const countAllMeshes = (): number => {
      let n = 0;
      car.root.traverse((o: any) => {
        if (o.isMesh) n += 1;
      });
      return n;
    };

    const stdGeoCount = lifecycle.getStats().geometries;
    const stdMeshCount = countAllMeshes();
    const stdRodVerts = countMeshVerts('susp-rods');
    const stdWishboneVerts = countMeshVerts('susp-wishbones');
    const stdInternalVerts = countMeshVerts('internal-kit');
    const stdDialVerts = countMeshVerts('internal-dials');
    const stdBarVerts = countMeshVerts('internal-bars');
    const stdBushingVerts = countMeshVerts('susp-skin-bushings');
    const stdSteeringVerts = countMeshVerts('steering-wheel');

    // Switch to highPoly: geometry counts must rise cleanly without leaking old geometries
    car.setGeometryTier?.('highPoly');
    expect(car.getGeometryTier?.()).toBe('highPoly');
    expect(lifecycle.getStats().geometries).toBe(stdGeoCount);
    expect(countMeshVerts('susp-rods')).toBeGreaterThan(stdRodVerts * 2);
    expect(countMeshVerts('susp-wishbones')).toBeGreaterThan(stdWishboneVerts * 2);
    expect(countMeshVerts('internal-kit')).toBeGreaterThan(stdInternalVerts * 1.4);
    expect(countMeshVerts('internal-dials')).toBeGreaterThan(stdDialVerts * 1.5);
    expect(countMeshVerts('internal-bars')).toBeGreaterThan(stdBarVerts * 2);
    expect(countMeshVerts('susp-skin-bushings')).toBeGreaterThan(stdBushingVerts * 1.5);
    expect(countMeshVerts('steering-wheel')).toBeGreaterThan(stdSteeringVerts * 1.3);

    // Dual-layer force X-ray toggles independently and stacked, reusing wishbones/rods InstancedMesh with 0 extra meshes
    const { core, extension } = makeHighSpeedYawedFrame({ bx: 0, bz: 0, yawRad: 0 });
    car.setForceLayers?.({ elasticLayer: true, linkageLayer: false });
    car.applyFrame(core, extension, DEFAULT_RIG_CONFIG);
    expect(car.getForceLayers?.()).toEqual({ elasticLayer: true, linkageLayer: false });
    expect(countAllMeshes()).toBe(stdMeshCount);

    car.setForceLayers?.({ elasticLayer: false, linkageLayer: true });
    car.applyFrame(core, extension, DEFAULT_RIG_CONFIG);
    expect(car.getForceLayers?.()).toEqual({ elasticLayer: false, linkageLayer: true });
    expect(countAllMeshes()).toBe(stdMeshCount);

    const wishbonesMesh = car.root.getObjectByName('susp-wishbones') as THREE.InstancedMesh;
    const forceAttr = wishbonesMesh.geometry.getAttribute('aForceRgba') as THREE.InstancedBufferAttribute;
    expect(forceAttr).toBeDefined();
    // Layer 2 writes non-zero alpha (1.0) and red/blue color coding directly onto wishbones InstancedMesh
    expect(forceAttr.getW(0)).toBeGreaterThan(0.5);
    expect(car.getLinkageForces?.().length).toBe(4);

    // Stacked Layer 1 + Layer 2
    car.setForceLayers?.({ elasticLayer: true, linkageLayer: true });
    car.applyFrame(core, extension, DEFAULT_RIG_CONFIG);
    expect(car.getForceLayers?.()).toEqual({ elasticLayer: true, linkageLayer: true });
    expect(countAllMeshes()).toBe(stdMeshCount);

    // Repeated tier toggles must maintain exact geometry balance (0 leaks)
    car.setGeometryTier?.('standard');
    expect(lifecycle.getStats().geometries).toBe(stdGeoCount);
    car.setGeometryTier?.('highPoly');
    expect(lifecycle.getStats().geometries).toBe(stdGeoCount);

    car.dispose();
    materials.dispose();
    studioEnv.dispose();
    assets.dispose();
    lifecycle.dispose();

    const finalStats = lifecycle.getStats();
    expect(finalStats.leakCount).toBe(0);
    expect(finalStats.totalActive).toBe(0);
  });

  it('GraphicsSettingsV1 clamps 50%-200% Render Scale & shadows against maxTextureDimension2D and configures MSAA+GTAO+telemetry', async () => {
    // Pure clamping math verification on 4K & 5K ultrawide displays
    const uwClamped = computeClampedRenderResolution(5120, 2160, 2.0, 200, 8192);
    expect(uwClamped.width).toBeLessThanOrEqual(8192);
    expect(uwClamped.height).toBeLessThanOrEqual(8192);
    expect(uwClamped.width).toBe(8192);
    expect(uwClamped.clampedByHardwareLimit).toBe(true);

    const uhdClamped4k = computeClampedRenderResolution(3840, 2160, 2.0, 200, 4096);
    expect(uhdClamped4k.width).toBe(4096);
    expect(uhdClamped4k.height).toBeLessThanOrEqual(4096);
    expect(uhdClamped4k.clampedByHardwareLimit).toBe(true);

    const unclamped = computeClampedRenderResolution(1280, 720, 1.0, 150, 8192);
    expect(unclamped.width).toBe(1920);
    expect(unclamped.height).toBe(1080);
    expect(unclamped.clampedByHardwareLimit).toBe(false);
    expect(unclamped.effectiveRenderScalePct).toBeCloseTo(150, 4);

    expect(fpsCapToIntervalMs('vsync')).toBe(0);
    expect(fpsCapToIntervalMs('uncapped')).toBe(0);
    expect(fpsCapToIntervalMs('60')).toBeCloseTo(1000 / 60, 4);
    expect(fpsCapToIntervalMs('144')).toBeCloseTo(1000 / 144, 4);
    expect(fpsCapToIntervalMs('240')).toBeCloseTo(1000 / 240, 4);

    // PostProcessing pipeline PassNode MSAA + GTAO MRT normal isolation compatibility
    const ppScene = new THREE.Scene();
    const ppCam = new THREE.PerspectiveCamera(40, 16 / 9, 0.1, 100);
    const ppMat = new THREE.MeshBasicNodeMaterial({ transparent: true });
    const ppMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), ppMat);
    ppScene.add(ppMesh);
    const ppLifecycle = createLifecycleTracker();
    const ppRenderer = createMockWebGpuRenderer({ isWebGPURenderer: true, maxTextureDimension2D: 8192 });
    const pp = createPostProcessingPipeline({
      renderer: ppRenderer,
      scene: ppScene,
      camera: ppCam,
      preset: 'balanced',
      lifecycle: ppLifecycle,
    });

    const extremeSettings: GraphicsSettingsV1 = {
      preset: 'extreme',
      renderScalePct: 200,
      antiAliasing: 'msaa_smaa',
      geometryTier: 'highPoly',
      shadowResolution: 8192,
      gtaoTier: 'full_32',
      bloomIntensity: 1.2,
      fpsCap: '144',
    };
    pp.applyGraphicsSettings?.(extremeSettings, 8192);
    expect(pp.getMsaaSamples?.()).toBe(4);
    // Transparent material preserves MRT normal isolation when GTAO + PassNode MSAA are active together
    expect(ppMat.mrtNode).toBe(TRANSPARENT_MRT_NORMAL_NODE);
    pp.dispose();
    ppMesh.geometry.dispose();
    ppMat.dispose();
    expect(ppLifecycle.getStats().leakCount).toBe(0);

    // Full RendererEngine integration: hardware clamping, shadow switching, SE(2) canonicalization, 17-OBB picking & overlay toggles
    const assets = await loadRealAssetsForTests();
    const mockRenderer = createMockWebGpuRenderer({
      maxTextureDimension2D: 4096,
      adapterName: 'NVIDIA GeForce RTX 5070 Ti',
    });

    const engine = await createRendererEngine({
      container: { clientWidth: 3840, clientHeight: 2160, appendChild() {}, removeChild() {} } as any,
      width: 3840,
      height: 2160,
      devicePixelRatio: 2.0,
      assets,
      renderBackend: 'webgpu',
      rendererFactory: { create: () => mockRenderer },
      initialConfig: DEFAULT_RIG_CONFIG,
    });

    const applied = engine.applyGraphicsSettings(extremeSettings);
    expect(applied.geometryTier).toBe('highPoly');
    expect(engine.getCar()?.getGeometryTier?.()).toBe('highPoly');

    // Shadow map clamped to hardware maxTextureDimension2D (4096) and tightened to 4.5 m rig envelope
    const keyLight = engine.getSceneLights()!.key;
    expect(keyLight.shadow.mapSize.x).toBe(4096);
    expect(keyLight.shadow.mapSize.y).toBe(4096);
    expect(keyLight.shadow.camera.right).toBeCloseTo(RIG_SHADOW_FRUSTUM_HALF_EXTENT, 6);
    expect(keyLight.shadow.camera.left).toBeCloseTo(-RIG_SHADOW_FRUSTUM_HALF_EXTENT, 6);

    // Verify shadow map switching updates mapSize + needsUpdate without tearing down ShadowNode's
    // live render target mid-frame (Three.js r180 ShadowNode resizes shadowMap natively in renderShadow,
    // and engine.dispose() releases shadow.map + depthTexture on teardown).
    const mockShadowMapDispose = vi.fn();
    const mockDepthDispose = vi.fn();
    keyLight.shadow.map = {
      dispose: mockShadowMapDispose,
      depthTexture: { dispose: mockDepthDispose },
    };
    keyLight.shadow.needsUpdate = false;
    engine.applyGraphicsSettings({ shadowResolution: 2048 });
    expect(mockShadowMapDispose).not.toHaveBeenCalled();
    expect(mockDepthDispose).not.toHaveBeenCalled();
    expect(keyLight.shadow.map).not.toBeNull();
    expect(keyLight.shadow.needsUpdate).toBe(true);
    expect(keyLight.shadow.mapSize.x).toBe(2048);
    expect(keyLight.shadow.mapSize.y).toBe(2048);

    // Render high-speed yawed frame -> SE(2) canonicalized at entry
    const rawFrame = makeHighSpeedYawedFrame({ bx: 180, bz: -30, yawRad: 1.2 });
    await engine.renderFrame(
      { frameSeq: 1, simTime: 1.0, core: rawFrame.core, extension: rawFrame.extension },
      0.016,
      DEFAULT_RIG_CONFIG,
    );
    const canonicalSlot = engine.getLastCanonicalFrame();
    expect(canonicalSlot).not.toBeNull();
    expect(canonicalSlot!.core[CORE_FRAME_OFFSETS.body_pos]).toBeCloseTo(0, 8);
    expect(canonicalSlot!.core[CORE_FRAME_OFFSETS.body_pos + 2]).toBeCloseTo(0, 8);
    expect(engine.getLastCanonicalMeta().originX).toBeCloseTo(180, 6);

    // Telemetry readout reports hardware clamp & adapter info
    const telemetry = engine.getGraphicsTelemetry();
    expect(telemetry.adapterName).toBe('NVIDIA GeForce RTX 5070 Ti');
    expect(telemetry.maxTextureDimension2D).toBe(4096);
    expect(telemetry.effectiveRenderWidth).toBeLessThanOrEqual(4096);
    expect(telemetry.effectiveRenderHeight).toBeLessThanOrEqual(4096);
    expect(telemetry.clampedByHardwareLimit).toBe(true);
    expect(telemetry.fpsCap).toBe('144');
    expect(telemetry.targetFrameIntervalMs).toBeCloseTo(1000 / 144, 4);

    // Consolidated overlay & dual-layer force visibility API
    const vis = engine.setOverlayVisibility({
      showLabels: true,
      showLoads: false,
      showTireForces: true,
      showCG: false,
      showAeroCoP: true,
      showAeroFlow: false,
      elasticLayer: true,
      linkageLayer: true,
    });
    expect(vis).toEqual({
      showLabels: true,
      showLoads: false,
      showTireForces: true,
      showCG: false,
      showAeroCoP: true,
      showAeroFlow: false,
      elasticLayer: true,
      linkageLayer: true,
    });
    expect(engine.getOverlayVisibility()).toEqual(vis);

    // Picking stats on engine
    expect(engine.getSubsystemObbs().length).toBe(17);
    expect(engine.getPickingStats().raycasterCalls).toBe(0);

    engine.dispose();
    assets.dispose();
    expect(engine.lifecycle.getStats().leakCount).toBe(0);
  });
});
