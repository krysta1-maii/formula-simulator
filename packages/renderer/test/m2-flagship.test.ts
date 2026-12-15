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
  compileTrackGeometrySnapshot,
  createDefaultPhysicsInputV1,
  createDefaultSceneOverlays,
  type GraphicsSettingsV1,
  type SubsystemId,
} from '@fs01/protocol';
import {
  FrameCanonicalizer,
  createCar,
  createRendererEngine,
} from '../src/index';
import {
  createStudioEnvDataTexture,
  decompressGzipBytes,
  parseStudioEnvBinary,
} from '../src/assets';
import {
  canonicalizeFramePair,
  extractHeadingYawRad,
} from '../src/canonicalize';
import {
  RIG_SHADOW_FRUSTUM_HALF_EXTENT,
  SOLVER_FLAG_FINITE,
  fpsCapToIntervalMs,
} from '../src/engine';
import { createStudioEnvironmentHook } from '../src/environment';
import { createLifecycleTracker } from '../src/lifecycle';
import {
  LinkageForceSolver,
  encodeLinkageForceColor,
  type CornerLinkageForces,
} from '../src/linkageForces';
import { createPbrMaterialLibrary } from '../src/materials';
import {
  AnalyticSubsystemPicker,
  SUBSYSTEM_OBB_COUNT,
  buildSubsystemObbs,
} from '../src/picking';
import {
  TRANSPARENT_MRT_NORMAL_NODE,
  computeClampedRenderResolution,
  createPostProcessingPipeline,
} from '../src/postprocessing';
import {
  cloneTrackGeometrySnapshot,
  cornersFromTrackGeometry,
  createDefaultTrackGeometrySnapshot,
  translateTrackGeometrySnapshotForDims,
} from '../src/suspension';
import type { LoadedR2Assets, ManifestV1 } from '../src/types';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = path.resolve(TEST_DIR, '../../asset-pipeline/assets');

function eulerToQuatWxyz(rollRad: number, pitchRad: number, yawRad: number): [number, number, number, number] {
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

    expect(slotA.core).not.toBe(slotB.core);
    expect(slotC.core).toBe(slotA.core);
    expect(slotC.extension).toBe(slotA.extension);

    expect(core[CORE_FRAME_OFFSETS.body_pos]).toBe(250);
    expect(core[CORE_FRAME_OFFSETS.body_pos + 2]).toBe(-40);

    const c = slotA.core;
    const e = slotA.extension;
    expect(c[CORE_FRAME_OFFSETS.body_pos]).toBeCloseTo(0, 10);
    expect(c[CORE_FRAME_OFFSETS.body_pos + 1]).toBeCloseTo(0.34, 10);
    expect(c[CORE_FRAME_OFFSETS.body_pos + 2]).toBeCloseTo(0, 10);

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
    const origUp = new THREE.Vector3(0, 1, 0).applyQuaternion(origBodyQ);
    const canUp = new THREE.Vector3(0, 1, 0).applyQuaternion(canBodyQ);
    expect(canUp.y).toBeCloseTo(origUp.y, 8);

    expect(c[CORE_FRAME_OFFSETS.vel_road]).toBeCloseTo(65, 6);
    expect(c[CORE_FRAME_OFFSETS.vel_road + 1]).toBeCloseTo(-0.1, 6);
    expect(c[CORE_FRAME_OFFSETS.vel_road + 2]).toBeCloseTo(4, 6);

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

    const dstC = new Float64Array(CORE_FRAME_WORD_COUNT);
    const dstE = new Float64Array(FRAME_EXTENSION_WORD_COUNT);
    const meta = { originX: 0, originZ: 0, yawRad: 0 };
    canonicalizeFramePair(core, extension, dstC, dstE, meta);
    expect(meta.originX).toBeCloseTo(250, 8);
    expect(meta.originZ).toBeCloseTo(-40, 8);
    expect(meta.yawRad).toBeCloseTo((135 * Math.PI) / 180, 5);
  });

  it('6x6 Plücker linkage equilibrium solves accurately from TrackGeometrySnapshot for braking vs rear driving & stays finite under singular geometry', () => {
    const defaultSnap = createDefaultTrackGeometrySnapshot();
    const corners = cornersFromTrackGeometry(defaultSnap);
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
            corner.body.lowerFront,
            corner.body.lowerRear,
            corner.body.upperFront,
            corner.body.upperRear,
            pushBody,
            corner.body.track,
          ],
          uprightPoints: [
            hub.clone().add(corner.wheelLocal.lower),
            hub.clone().add(corner.wheelLocal.lower),
            hub.clone().add(corner.wheelLocal.upper),
            hub.clone().add(corner.wheelLocal.upper),
            hub.clone().add(corner.wheelLocal.push),
            hub.clone().add(corner.wheelLocal.track),
          ],
        },
        out,
      );
    };

    const frontBrake = solveForCorner(0, 3500, -4200, 1800);
    expect(frontBrake.residualNorm).toBeLessThan(1e-3);
    expect(frontBrake.regularized).toBe(false);
    for (let i = 0; i < 6; i += 1) {
      expect(Number.isFinite(frontBrake.axialForcesN[i])).toBe(true);
    }

    const computeLinkageSpinMomentZ = (cornerIndex: 0 | 1 | 2 | 3, axialForcesN: Float64Array): number => {
      const corner = corners[cornerIndex]!;
      const hubX = corner.front ? 1.7 : -1.7;
      const hubY = 0.355;
      const hubZ = corner.zSign * (corner.front ? 0.8 : 0.755);
      const hub = new THREE.Vector3(hubX, hubY, hubZ);
      const pushBody = corner.rocker.pivot.clone().add(corner.rocker.pushArm);
      const bodyPts = [
        corner.body.lowerFront,
        corner.body.lowerRear,
        corner.body.upperFront,
        corner.body.upperRear,
        pushBody,
        corner.body.track,
      ];
      const upPts = [
        hub.clone().add(corner.wheelLocal.lower),
        hub.clone().add(corner.wheelLocal.lower),
        hub.clone().add(corner.wheelLocal.upper),
        hub.clone().add(corner.wheelLocal.upper),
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
    expect(brakeLinkageMz).toBeCloseTo(0.355 * 3000, 2);
    expect(Math.abs(driveLinkageMz)).toBeLessThan(1e-3);
    const brakeLongDiff = Math.abs(
      (rearBrake.axialForcesN[2]! - rearBrake.axialForcesN[3]!) -
        (rearBrake.axialForcesN[0]! - rearBrake.axialForcesN[1]!),
    );
    const driveLongDiff = Math.abs(
      (rearDrive.axialForcesN[2]! - rearDrive.axialForcesN[3]!) -
        (rearDrive.axialForcesN[0]! - rearDrive.axialForcesN[1]!),
    );
    expect(brakeLongDiff).toBeGreaterThan(driveLongDiff * 2.0);

    const frontCoast = solveForCorner(0, 3500, +600, 0);
    expect(Math.abs(computeLinkageSpinMomentZ(0, frontCoast.axialForcesN))).toBeLessThan(1e-3);

    const rearCorner = corners[2]!;
    const rearHub = new THREE.Vector3(-1.7, 0.355, rearCorner.zSign * 0.755);
    const rearCp = new THREE.Vector3(-1.7, 0.0, rearCorner.zSign * 0.755);
    const rearPushBody = rearCorner.rocker.pivot.clone().add(rearCorner.rocker.pushArm);
    const explicitBrakeOut: CornerLinkageForces = {
      cornerIndex: 2,
      axialForcesN: new Float64Array(6),
      residualNorm: 0,
      regularized: false,
    };
    solver.solveCorner(
      {
        front: false,
        hubChassis: rearHub,
        contactChassis: rearCp,
        spinAxisChassis: new THREE.Vector3(0, 0, 1),
        forceChassis: new THREE.Vector3(-3000, 2800, 0),
        longForceChassis: new THREE.Vector3(-3000, 0, 0),
        rawTireFxN: -3000,
        tauUprightNm: -3000 * 0.355,
        bodyPoints: [
          rearCorner.body.lowerFront,
          rearCorner.body.lowerRear,
          rearCorner.body.upperFront,
          rearCorner.body.upperRear,
          rearPushBody,
          rearCorner.body.track,
        ],
        uprightPoints: [
          rearHub.clone().add(rearCorner.wheelLocal.lower),
          rearHub.clone().add(rearCorner.wheelLocal.lower),
          rearHub.clone().add(rearCorner.wheelLocal.upper),
          rearHub.clone().add(rearCorner.wheelLocal.upper),
          rearHub.clone().add(rearCorner.wheelLocal.push),
          rearHub.clone().add(rearCorner.wheelLocal.track),
        ],
      },
      explicitBrakeOut,
    );
    for (let k = 0; k < 6; k += 1) {
      expect(explicitBrakeOut.axialForcesN[k]!).toBeCloseTo(rearBrake.axialForcesN[k]!, 9);
    }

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

    const colorBuf = new Float32Array(12);
    encodeLinkageForceColor(-4500, colorBuf, 0);
    encodeLinkageForceColor(+4500, colorBuf, 4);
    encodeLinkageForceColor(0, colorBuf, 8);
    expect(colorBuf[0]!).toBeGreaterThan(colorBuf[2]! * 2.5);
    expect(colorBuf[6]!).toBeGreaterThan(colorBuf[4]! * 2.5);
    expect(Math.abs(colorBuf[8]! - colorBuf[10]!)).toBeLessThan(0.15);
  });

  it('zero-Raycaster 17-OBB analytic picking covers all 11 SubsystemIds in perspective & orthographic cameras and tracks TrackGeometrySnapshot cartridge moves', () => {
    const defaultSnap = createDefaultTrackGeometrySnapshot();
    const obbs = buildSubsystemObbs(defaultSnap);
    expect(obbs.length).toBe(SUBSYSTEM_OBB_COUNT);
    expect(obbs.length).toBe(17);

    const coveredIds = new Set<SubsystemId>(obbs.map((o) => o.subsystemId));
    for (const id of SUBSYSTEM_IDS) {
      expect(coveredIds.has(id), `SubsystemId "${id}" must be mapped by >= 1 OBB`).toBe(true);
    }
    expect(coveredIds.size).toBe(11);

    const picker = new AnalyticSubsystemPicker(defaultSnap);
    expect(picker.getStats()).toEqual({
      obbCount: 17,
      subsystemCount: 11,
      raycasterCalls: 0,
    });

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
        const targetWorld = new THREE.Vector3(obb.center[0], obb.center[1], obb.center[2]).applyMatrix4(
          chassisMatrix,
        );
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

        const ndc = targetWorld.clone().project(cam);
        const px = (ndc.x * 0.5 + 0.5) * width;
        const py = (-ndc.y * 0.5 + 0.5) * height;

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
      trackGeometry: createDefaultTrackGeometrySnapshot(),
      materials,
      lifecycle,
      initialView: { ...createDefaultSceneOverlays(), showTires: true },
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

    const { core, extension } = makeHighSpeedYawedFrame({ bx: 0, bz: 0, yawRad: 0 });
    const defaultSnapForTier = createDefaultTrackGeometrySnapshot();
    car.setForceLayers?.({ elasticLayer: true, linkageLayer: false });
    car.applyFrame(core, extension, defaultSnapForTier);
    expect(car.getForceLayers?.()).toEqual({ elasticLayer: true, linkageLayer: false });
    expect(countAllMeshes()).toBe(stdMeshCount);

    car.setForceLayers?.({ elasticLayer: false, linkageLayer: true });
    car.applyFrame(core, extension, defaultSnapForTier);
    expect(car.getForceLayers?.()).toEqual({ elasticLayer: false, linkageLayer: true });
    expect(countAllMeshes()).toBe(stdMeshCount);

    const wishbonesMesh = car.root.getObjectByName('susp-wishbones') as THREE.InstancedMesh;
    const forceAttr = wishbonesMesh.geometry.getAttribute('aForceRgba') as THREE.InstancedBufferAttribute;
    expect(forceAttr).toBeDefined();
    expect(forceAttr.getW(0)).toBeGreaterThan(0.5);
    expect(car.getLinkageForces?.().length).toBe(4);

    car.setForceLayers?.({ elasticLayer: true, linkageLayer: true });
    car.applyFrame(core, extension, defaultSnapForTier);
    expect(car.getForceLayers?.()).toEqual({ elasticLayer: true, linkageLayer: true });
    expect(countAllMeshes()).toBe(stdMeshCount);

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
    expect(ppMat.mrtNode).toBe(TRANSPARENT_MRT_NORMAL_NODE);
    pp.dispose();
    ppMesh.geometry.dispose();
    ppMat.dispose();
    expect(ppLifecycle.getStats().leakCount).toBe(0);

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
      initialTrackGeometry: createDefaultTrackGeometrySnapshot(),
    });

    const applied = engine.applyGraphicsSettings(extremeSettings);
    expect(applied.geometryTier).toBe('highPoly');
    expect(engine.getCar()?.getGeometryTier?.()).toBe('highPoly');

    const keyLight = engine.getSceneLights()!.key;
    expect(keyLight.shadow.mapSize.x).toBe(4096);
    expect(keyLight.shadow.mapSize.y).toBe(4096);
    expect(keyLight.shadow.camera.right).toBeCloseTo(RIG_SHADOW_FRUSTUM_HALF_EXTENT, 6);
    expect(keyLight.shadow.camera.left).toBeCloseTo(-RIG_SHADOW_FRUSTUM_HALF_EXTENT, 6);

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

    const rawFrame = makeHighSpeedYawedFrame({ bx: 180, bz: -30, yawRad: 1.2 });
    await engine.renderFrame(
      { frameSeq: 1, simTime: 1.0, core: rawFrame.core, extension: rawFrame.extension },
      0.016,
    );
    const canonicalSlot = engine.getLastCanonicalFrame();
    expect(canonicalSlot).not.toBeNull();
    expect(canonicalSlot!.core[CORE_FRAME_OFFSETS.body_pos]).toBeCloseTo(0, 8);
    expect(canonicalSlot!.core[CORE_FRAME_OFFSETS.body_pos + 2]).toBeCloseTo(0, 8);
    expect(engine.getLastCanonicalMeta().originX).toBeCloseTo(180, 6);

    const telemetry = engine.getGraphicsTelemetry();
    expect(telemetry.adapterName).toBe('NVIDIA GeForce RTX 5070 Ti');
    expect(telemetry.maxTextureDimension2D).toBe(4096);
    expect(telemetry.effectiveRenderWidth).toBeLessThanOrEqual(4096);
    expect(telemetry.effectiveRenderHeight).toBeLessThanOrEqual(4096);
    expect(telemetry.clampedByHardwareLimit).toBe(true);
    expect(telemetry.fpsCap).toBe('144');
    expect(telemetry.targetFrameIntervalMs).toBeCloseTo(1000 / 144, 4);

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
      opaqueBody: true,
      opaqueWheels: true,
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

    expect(engine.getSubsystemObbs().length).toBe(17);
    expect(engine.getPickingStats().raycasterCalls).toBe(0);

    engine.dispose();
    assets.dispose();
    expect(engine.lifecycle.getStats().leakCount).toBe(0);
  });

  it('P1-5 regression: active GraphicsSettingsV1 overrides survive setSceneOverlays(), setTrackGeometry(), and renderFrame()', async () => {
    const assets = await loadRealAssetsForTests();
    const mockRenderer = createMockWebGpuRenderer({
      isWebGPURenderer: true,
      maxTextureDimension2D: 8192,
      adapterName: 'NVIDIA GeForce RTX 5070 Ti',
    });

    const defaultSnap = createDefaultTrackGeometrySnapshot();
    const engine = await createRendererEngine({
      container: { clientWidth: 1280, clientHeight: 720, appendChild() {}, removeChild() {} } as any,
      width: 1280,
      height: 720,
      devicePixelRatio: 1.0,
      assets,
      renderBackend: 'webgpu',
      rendererFactory: { create: () => mockRenderer },
      initialTrackGeometry: defaultSnap,
    });

    const flagshipSettings: GraphicsSettingsV1 = {
      preset: 'custom',
      renderScalePct: 150,
      antiAliasing: 'msaa_smaa',
      geometryTier: 'highPoly',
      shadowResolution: 4096,
      gtaoTier: 'full_32',
      bloomIntensity: 1.15,
      fpsCap: '144',
    };

    engine.applyGraphicsSettings(flagshipSettings);
    const assertFlagshipIntact = () => {
      const telemetry = engine.getGraphicsTelemetry();
      expect(engine.isGraphicsOverrideActive()).toBe(true);
      expect(engine.getPostProcessing()?.getMsaaSamples?.()).toBe(4);
      expect(telemetry.effectiveRenderScalePct).toBeCloseTo(150, 4);
      expect(telemetry.gtaoTier).toBe('full_32');
      expect(telemetry.shadowResolution).toBe(4096);
      expect(telemetry.geometryTier).toBe('highPoly');
    };

    assertFlagshipIntact();

    engine.setOverlayVisibility({ showLabels: true, showTireForces: false });
    assertFlagshipIntact();

    engine.setTrackGeometry(
      translateTrackGeometrySnapshotForDims(defaultSnap, {
        ...defaultSnap.dims,
        wheelbase: 3.55,
        frontAxleX: 1.775,
        rearAxleX: -1.775,
      }),
    );
    assertFlagshipIntact();

    const pp = engine.getPostProcessing();
    expect(pp).not.toBeNull();
    vi.spyOn(pp!, 'render').mockResolvedValue(undefined);
    const rawFrame = makeHighSpeedYawedFrame({ bx: 10, bz: 0, yawRad: 0 });
    await engine.renderFrame(
      { frameSeq: 1, simTime: 0.016, core: rawFrame.core, extension: rawFrame.extension },
      0.016,
    );
    assertFlagshipIntact();

    engine.dispose();
    assets.dispose();
    expect(engine.lifecycle.getStats().leakCount).toBe(0);
  });

  it('P1-6 regression: setForceLayers({ elasticLayer: true }) stays synchronized across setSceneOverlays(), setTrackGeometry(), and car/suspension', async () => {
    const assets = await loadRealAssetsForTests();
    const mockRenderer = createMockWebGpuRenderer({
      isWebGPURenderer: true,
      maxTextureDimension2D: 8192,
    });

    const defaultSnap = createDefaultTrackGeometrySnapshot();
    const engine = await createRendererEngine({
      container: { clientWidth: 1280, clientHeight: 720, appendChild() {}, removeChild() {} } as any,
      width: 1280,
      height: 720,
      devicePixelRatio: 1.0,
      assets,
      renderBackend: 'webgpu',
      rendererFactory: { create: () => mockRenderer },
      initialTrackGeometry: defaultSnap,
    });

    const car = engine.getCar() as any;
    expect(car).toBeTruthy();

    const assertForceLayersSynced = (
      expected: { elasticLayer: boolean; linkageLayer: boolean },
      expectedOpaqueBody = true,
    ) => {
      expect(engine.getForceLayers()).toEqual(expected);
      expect(engine.getOverlayVisibility().elasticLayer).toBe(expected.elasticLayer);
      expect(engine.getOverlayVisibility().linkageLayer).toBe(expected.linkageLayer);
      expect(engine.getOverlayVisibility().opaqueBody).toBe(expectedOpaqueBody);
      expect(car.getForceLayers()).toEqual(expected);
      expect(car.getBodyOpaque()).toBe(expectedOpaqueBody);
      expect(car.suspension.getForceLayers()).toEqual(expected);
      expect(car.suspension.getBodyOpaque()).toBe(expectedOpaqueBody);
      expect(car.suspension.meshes.internalKit.parent.visible).toBe(
        expected.elasticLayer || !expectedOpaqueBody,
      );
    };

    engine.setForceLayers({ elasticLayer: true });
    assertForceLayersSynced({ elasticLayer: true, linkageLayer: false }, true);

    engine.setOverlayVisibility({ showLabels: true });
    assertForceLayersSynced({ elasticLayer: true, linkageLayer: false }, true);

    engine.setTrackGeometry(
      translateTrackGeometrySnapshotForDims(defaultSnap, {
        ...defaultSnap.dims,
        wheelbase: 3.52,
        frontAxleX: 1.76,
        rearAxleX: -1.76,
      }),
    );
    assertForceLayersSynced({ elasticLayer: true, linkageLayer: false }, true);

    engine.setForceLayers({ elasticLayer: false, linkageLayer: true });
    assertForceLayersSynced({ elasticLayer: false, linkageLayer: true }, true);
    engine.setSceneOverlays({ opaqueBody: false });
    assertForceLayersSynced({ elasticLayer: false, linkageLayer: true }, false);

    engine.dispose();

    const cutawayEngine = await createRendererEngine({
      container: { clientWidth: 1280, clientHeight: 720, appendChild() {}, removeChild() {} } as any,
      width: 1280,
      height: 720,
      devicePixelRatio: 1.0,
      assets,
      renderBackend: 'webgpu',
      rendererFactory: { create: () => createMockWebGpuRenderer({ isWebGPURenderer: true }) },
      initialTrackGeometry: defaultSnap,
    });
    const cutawayCar = cutawayEngine.getCar() as any;
    cutawayEngine.setSceneOverlays({ opaqueBody: false });
    expect(cutawayEngine.getOverlayVisibility().opaqueBody).toBe(false);
    expect(cutawayCar.getBodyOpaque()).toBe(false);
    expect(cutawayCar.suspension.getBodyOpaque()).toBe(false);
    expect(cutawayCar.suspension.meshes.internalKit.parent.visible).toBe(true);
    expect(cutawayCar.suspension.meshes.cylinders.parent.visible).toBe(true);
    expect(cutawayEngine.getForceLayers()).toEqual({ elasticLayer: false, linkageLayer: false });
    expect(cutawayCar.getForceLayers()).toEqual({ elasticLayer: false, linkageLayer: false });
    expect(cutawayCar.suspension.getForceLayers()).toEqual({ elasticLayer: false, linkageLayer: false });

    cutawayEngine.dispose();
    assets.dispose();
    expect(engine.lifecycle.getStats().leakCount).toBe(0);
    expect(cutawayEngine.lifecycle.getStats().leakCount).toBe(0);
  });

  it('ISSUE-02: opaqueBody cutaway is orthogonal to elasticLayer & linkageLayer across materials, internal visibility, OBB picking, and setSceneOverlays()', async () => {
    const assets = await loadRealAssetsForTests();
    const mockRenderer = createMockWebGpuRenderer({
      isWebGPURenderer: true,
      maxTextureDimension2D: 8192,
    });

    const defaultSnap = createDefaultTrackGeometrySnapshot();
    const engine = await createRendererEngine({
      container: { clientWidth: 1280, clientHeight: 720, appendChild() {}, removeChild() {} } as any,
      width: 1280,
      height: 720,
      devicePixelRatio: 1.0,
      assets,
      renderBackend: 'webgpu',
      rendererFactory: { create: () => mockRenderer },
      initialTrackGeometry: defaultSnap,
    });

    const car = engine.getCar() as any;
    expect(car).toBeTruthy();

    const { shellPaint, shellPaintDeep, shellCarbon, textDecals, accents, shadowParts, steeringWheel, radiators } =
      car.bodyMeshes;
    const internalGroup = car.suspension.meshes.internalKit.parent;
    const internalRoad = car.suspension.meshes.cylinders.parent;
    const wishbonesMat = car.suspension.meshes.wishbones.material;
    const rodsMat = car.suspension.meshes.rods.material;

    const frontDamper = engine.getSubsystemObbs().find((o) => o.id === 'front-damper-fl')!;
    const { core, extension } = makeHighSpeedYawedFrame({ bx: 0, by: 0.34, bz: 0, yawRad: 0, pitchRad: 0, rollRad: 0 });
    car.applyFrame(core, extension, defaultSnap);
    engine.scene.updateMatrixWorld(true);
    const chassisMatrix = car.bodyPivot.matrixWorld as THREE.Matrix4;
    const damperWorld = new THREE.Vector3(
      frontDamper.center[0],
      frontDamper.center[1],
      frontDamper.center[2],
    ).applyMatrix4(chassisMatrix);
    const cam = engine.cameraController.camera as THREE.PerspectiveCamera;
    cam.position.set(damperWorld.x, damperWorld.y - 1.5, damperWorld.z);
    cam.lookAt(damperWorld);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();

    expect(engine.getOverlayVisibility().opaqueBody).toBe(true);
    expect(car.getBodyOpaque()).toBe(true);
    expect(shellPaint.material).not.toBe(shellPaint.userData.xrayMaterial);
    expect(textDecals.visible).toBe(true);
    expect(internalGroup.visible).toBe(false);
    expect(internalRoad.visible).toBe(false);
    expect(engine.hoverSubsystem(640, 360)).toBe('rideAndBumpStop');
    expect(engine.pickSubsystem(640, 360)).toBe('rideAndBumpStop');

    const pureCutaway = engine.setOverlayVisibility({ opaqueBody: false });
    expect(pureCutaway.opaqueBody).toBe(false);
    expect(pureCutaway.elasticLayer).toBe(false);
    expect(pureCutaway.linkageLayer).toBe(false);
    expect(car.getBodyOpaque()).toBe(false);
    expect(shellPaint.material).toBe(shellPaint.userData.xrayMaterial);
    expect(shellPaintDeep.material).toBe(shellPaintDeep.userData.xrayMaterial);
    expect(shellCarbon.material).toBe(shellCarbon.userData.xrayMaterial);
    expect(textDecals.visible).toBe(false);
    expect(accents.visible).toBe(false);
    expect(shadowParts.visible).toBe(false);
    expect(steeringWheel.visible).toBe(false);
    expect(radiators.visible).toBe(false);
    expect(internalGroup.visible).toBe(true);
    expect(internalRoad.visible).toBe(true);
    expect(wishbonesMat.transparent).toBe(false);
    expect(rodsMat.transparent).toBe(false);
    expect(engine.hoverSubsystem(640, 360)).toBe('frontDamper');
    expect(engine.pickSubsystem(640, 360)).toBe('frontDamper');

    const opaqueLinkage = engine.setOverlayVisibility({ opaqueBody: true, linkageLayer: true });
    expect(opaqueLinkage.opaqueBody).toBe(true);
    expect(opaqueLinkage.elasticLayer).toBe(false);
    expect(opaqueLinkage.linkageLayer).toBe(true);
    car.applyFrame(core, extension, defaultSnap);
    expect(shellPaint.material).not.toBe(shellPaint.userData.xrayMaterial);
    expect(shellPaintDeep.material).not.toBe(shellPaintDeep.userData.xrayMaterial);
    expect(shellCarbon.material).not.toBe(shellCarbon.userData.xrayMaterial);
    expect(textDecals.visible).toBe(true);
    expect(accents.visible).toBe(true);
    expect(shadowParts.visible).toBe(true);
    expect(steeringWheel.visible).toBe(true);
    expect(radiators.visible).toBe(true);
    expect(internalGroup.visible).toBe(false);
    expect(internalRoad.visible).toBe(false);
    expect(wishbonesMat.transparent).toBe(false);
    const wishForceAttr = car.suspension.meshes.wishbones.geometry.getAttribute(
      'aForceRgba',
    ) as THREE.InstancedBufferAttribute;
    expect(wishForceAttr.getW(0)).toBeGreaterThan(0.5);
    expect(engine.pickSubsystem(640, 360)).toBe('rideAndBumpStop');

    const dampOff = CORE_FRAME_OFFSETS['damp_f'] ?? 94;
    const bumpOff = CORE_FRAME_OFFSETS['bump_f'] ?? 98;
    core[dampOff] = 1200;
    core[bumpOff] = 500;
    car.applyFrame(core, extension, defaultSnap);
    const cylColorAttr = car.suspension.meshes.cylinders.instanceColor as THREE.InstancedBufferAttribute;
    const neutralDamper = new THREE.Color(0x343b44);
    const bumpDamper = new THREE.Color(0xffa428);
    const neutralBump = new THREE.Color(0xff7a2a);
    const engagedBump = new THREE.Color(0xff2e1a);
    expect(car.suspension.bars.uniforms.thermalMix.value).toBe(0);
    expect(cylColorAttr.getX(0)).toBeCloseTo(neutralDamper.r, 4);
    expect(cylColorAttr.getX(5)).toBeCloseTo(neutralBump.r, 4);

    engine.setForceLayers({ elasticLayer: true, linkageLayer: false });
    expect(engine.getOverlayVisibility().opaqueBody).toBe(true);
    expect(car.getBodyOpaque()).toBe(true);
    expect(shellPaint.material).not.toBe(shellPaint.userData.xrayMaterial);
    expect(internalGroup.visible).toBe(true);
    expect(internalRoad.visible).toBe(true);
    expect(wishbonesMat.transparent).toBe(false);
    expect(wishbonesMat.depthWrite).toBe(true);
    expect(wishbonesMat.opacity).toBe(1);
    expect(wishbonesMat.opacityNode ?? null).toBeNull();
    expect(rodsMat.transparent).toBe(false);
    expect(rodsMat.depthWrite).toBe(true);
    expect(rodsMat.opacity).toBe(1);
    expect(rodsMat.opacityNode ?? null).toBeNull();
    expect(car.suspension.bars.uniforms.thermalMix.value).toBe(1);
    expect(cylColorAttr.getX(0)).toBeCloseTo(bumpDamper.r, 4);
    expect(cylColorAttr.getX(5)).toBeCloseTo(engagedBump.r, 4);

    engine.setOverlayVisibility({ opaqueBody: false });
    expect(engine.getOverlayVisibility()).toMatchObject({
      opaqueBody: false,
      elasticLayer: true,
      linkageLayer: false,
    });
    engine.setSceneOverlays({ showLabels: true });
    expect(engine.getOverlayVisibility()).toMatchObject({
      opaqueBody: false,
      elasticLayer: true,
      linkageLayer: false,
      showLabels: true,
    });
    expect(car.getBodyOpaque()).toBe(false);
    expect(shellPaint.material).toBe(shellPaint.userData.xrayMaterial);
    expect(car.getForceLayers()).toEqual({ elasticLayer: true, linkageLayer: false });

    const est = car.getDrawCallEstimate();
    expect(est.normal).toBeLessThanOrEqual(28);
    expect(est.xray).toBeLessThanOrEqual(28);
    expect(car.getBodyOpaque()).toBe(false);
    expect(shellPaint.material).toBe(shellPaint.userData.xrayMaterial);
    expect(car.getForceLayers()).toEqual({ elasticLayer: true, linkageLayer: false });

    engine.dispose();
    assets.dispose();
    expect(engine.lifecycle.getStats().leakCount).toBe(0);
  });

  it('opaqueWheels X-ray fades tyres, rims, rotors, and brakeKit while preserving opaque upright carrier and orthogonality with opaqueBody', async () => {
    const assets = await loadRealAssetsForTests();
    const mockRenderer = createMockWebGpuRenderer({
      isWebGPURenderer: true,
      maxTextureDimension2D: 8192,
    });

    const defaultSnap = createDefaultTrackGeometrySnapshot();
    const engine = await createRendererEngine({
      container: { clientWidth: 1280, clientHeight: 720, appendChild() {}, removeChild() {} } as any,
      width: 1280,
      height: 720,
      devicePixelRatio: 1.0,
      assets,
      renderBackend: 'webgpu',
      rendererFactory: { create: () => mockRenderer },
      initialTrackGeometry: defaultSnap,
    });

    const car = engine.getCar() as any;
    const { tyres, rims, rotors, brakeKit, kit, wishbones, rods } = car.suspension.meshes;
    const { shellPaint } = car.bodyMeshes;

    expect(engine.getOverlayVisibility().opaqueWheels).toBe(true);
    expect(engine.getWheelsOpaque()).toBe(true);
    expect(car.getWheelsOpaque()).toBe(true);
    expect(tyres.material).toBe(tyres.userData.originalMaterial);
    expect(rims.material).toBe(rims.userData.originalMaterial);
    expect(rotors.material).toBe(rotors.userData.originalMaterial);
    expect(brakeKit.material).toBe(brakeKit.userData.originalMaterial);
    expect(kit.material.transparent).toBe(false);

    const wheelXray = engine.setSceneOverlays({ opaqueWheels: false });
    expect(wheelXray.opaqueWheels).toBe(false);
    expect(wheelXray.opaqueBody).toBe(true);
    expect(engine.getWheelsOpaque()).toBe(false);
    expect(car.getWheelsOpaque()).toBe(false);
    expect(shellPaint.material).toBe(shellPaint.userData.originalMaterial);

    for (const [mesh, expectedOrder] of [
      [rotors, 4],
      [brakeKit, 5],
      [rims, 6],
      [tyres, 7],
    ] as const) {
      expect(mesh.material).toBe(mesh.userData.xrayMaterial);
      expect(mesh.material.transparent).toBe(true);
      expect(mesh.material.depthWrite).toBe(false);
      expect(mesh.material.userData?.fs01IsolateMrtNormal).toBe(true);
      expect(mesh.renderOrder).toBe(expectedOrder);
    }
    expect(kit.material.transparent).toBe(false);
    expect(wishbones.material.transparent).toBe(false);
    expect(rods.material.transparent).toBe(false);

    const est = car.getDrawCallEstimate();
    expect(est.normal).toBeLessThanOrEqual(22);
    expect(est.xray).toBeLessThanOrEqual(24);
    expect(car.getWheelsOpaque()).toBe(false);
    expect(tyres.material).toBe(tyres.userData.xrayMaterial);

    engine.setWheelsOpaque(true);
    expect(engine.getWheelsOpaque()).toBe(true);
    expect(tyres.material).toBe(tyres.userData.originalMaterial);
    expect(rims.material).toBe(rims.userData.originalMaterial);
    expect(rotors.material).toBe(rotors.userData.originalMaterial);
    expect(brakeKit.material).toBe(brakeKit.userData.originalMaterial);
    expect(tyres.renderOrder).toBe(0);
    expect(brakeKit.renderOrder).toBe(0);

    engine.dispose();
    assets.dispose();
    expect(engine.lifecycle.getStats().leakCount).toBe(0);
  });

  it('P1-7 regression: X-ray OBB picking is symmetric and order-independent so near exterior OBBs beat distant internal OBBs', () => {
    const defaultSnap = createDefaultTrackGeometrySnapshot();
    const picker = new AnalyticSubsystemPicker(defaultSnap);
    const obbs = picker.getObbs();

    const rearTorsionIdx = obbs.findIndex((o) => o.id === 'rear-torsion-assembly');
    const frontWingIdx = obbs.findIndex((o) => o.id === 'aero-front-wing');
    const flWheelIdx = obbs.findIndex((o) => o.id === 'brakes-tires-fl');
    expect(rearTorsionIdx).toBeGreaterThanOrEqual(0);
    expect(frontWingIdx).toBeGreaterThan(rearTorsionIdx);
    expect(flWheelIdx).toBeGreaterThan(rearTorsionIdx);

    const width = 1280;
    const height = 720;
    const chassisMatrix = new THREE.Matrix4().makeTranslation(0, 0.34, 0);
    const cam = new THREE.PerspectiveCamera(40, width / height, 0.1, 100);

    const frontWing = obbs[frontWingIdx]!;
    const rearTorsion = obbs[rearTorsionIdx]!;
    const frontTarget = new THREE.Vector3(rearTorsion.center[0], rearTorsion.center[1], 0).applyMatrix4(
      chassisMatrix,
    );
    cam.position.set(frontWing.center[0] + 2.5, rearTorsion.center[1] + 0.34, 0);
    cam.lookAt(frontTarget);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();

    const wingHitXray = picker.raycastDetailed(width / 2, height / 2, width, height, cam, chassisMatrix, true);
    expect(wingHitXray?.obbId).toBe('aero-front-wing');
    expect(wingHitXray?.subsystemId).toBe('aeroWings');

    const flWheel = obbs[flWheelIdx]!;
    const cgObb = obbs.find((o) => o.id === 'mass-cg-fuel-cell')!;
    const wheelWorld = new THREE.Vector3(flWheel.center[0], flWheel.center[1], flWheel.center[2]).applyMatrix4(
      chassisMatrix,
    );
    const cgWorld = new THREE.Vector3(cgObb.center[0], cgObb.center[1], cgObb.center[2]).applyMatrix4(
      chassisMatrix,
    );
    const wheelToCgDir = cgWorld.clone().sub(wheelWorld).normalize();
    cam.position.copy(wheelWorld).addScaledVector(wheelToCgDir, -2.0);
    cam.lookAt(cgWorld);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();

    const wheelHitXray = picker.raycastDetailed(width / 2, height / 2, width, height, cam, chassisMatrix, true);
    expect(wheelHitXray?.obbId).toBe('brakes-tires-fl');
    expect(wheelHitXray?.subsystemId).toBe('brakesAndTires');

    const frontDamper = obbs.find((o) => o.id === 'front-damper-fl')!;
    const damperWorld = new THREE.Vector3(
      frontDamper.center[0],
      frontDamper.center[1],
      frontDamper.center[2],
    ).applyMatrix4(chassisMatrix);
    cam.position.set(damperWorld.x, damperWorld.y - 1.5, damperWorld.z);
    cam.lookAt(damperWorld);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();

    const nearbyInternalXray = picker.raycastDetailed(width / 2, height / 2, width, height, cam, chassisMatrix, true);
    expect(nearbyInternalXray?.obbId).toBe('front-damper-fl');
    expect(nearbyInternalXray?.subsystemId).toBe('frontDamper');

    const nearbyExteriorNormal = picker.raycastDetailed(
      width / 2,
      height / 2,
      width,
      height,
      cam,
      chassisMatrix,
      false,
    );
    expect(nearbyExteriorNormal?.obbId).toBe('ride-floor-plank');
    expect(nearbyExteriorNormal?.subsystemId).toBe('rideAndBumpStop');

    const reversedPicker = new AnalyticSubsystemPicker(defaultSnap);
    (reversedPicker.getObbs() as unknown as any[]).reverse();

    cam.position.set(frontWing.center[0] + 2.5, rearTorsion.center[1] + 0.34, 0);
    cam.lookAt(frontTarget);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();
    expect(reversedPicker.raycastDetailed(width / 2, height / 2, width, height, cam, chassisMatrix, true)?.obbId).toBe(
      'aero-front-wing',
    );

    cam.position.set(damperWorld.x, damperWorld.y - 1.5, damperWorld.z);
    cam.lookAt(damperWorld);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();
    expect(reversedPicker.raycastDetailed(width / 2, height / 2, width, height, cam, chassisMatrix, true)?.obbId).toBe(
      'front-damper-fl',
    );
  });

  it('P2-7 regression: rounds fractional CSS viewport sizes, clamps non-override setQualityPreset/resize/postProcessing against maxTextureDimension2D, and avoids duplicate renderer resize in applyGraphicsSettings()', async () => {
    const assets = await loadRealAssetsForTests();
    const mockRenderer = createMockWebGpuRenderer({
      isWebGPURenderer: true,
      maxTextureDimension2D: 8192,
    });
    const setSizeSpy = vi.spyOn(mockRenderer, 'setSize');
    const setPixelRatioSpy = vi.spyOn(mockRenderer, 'setPixelRatio');

    const engine = await createRendererEngine({
      container: { clientWidth: 2560.4, clientHeight: 1440.4, appendChild() {}, removeChild() {} } as any,
      width: 2560.4,
      height: 1440.4,
      devicePixelRatio: 2.0,
      assets,
      renderBackend: 'webgpu',
      rendererFactory: { create: () => mockRenderer },
      initialTrackGeometry: createDefaultTrackGeometrySnapshot(),
    });

    setSizeSpy.mockClear();
    setPixelRatioSpy.mockClear();
    engine.applyGraphicsSettings({
      preset: 'extreme',
      renderScalePct: 200,
      antiAliasing: 'msaa_smaa',
      geometryTier: 'standard',
      shadowResolution: 4096,
      gtaoTier: 'full_32',
      bloomIntensity: 1.0,
      fpsCap: 'vsync',
    });

    expect(setSizeSpy).toHaveBeenCalledTimes(1);
    expect(setSizeSpy).toHaveBeenCalledWith(2560, 1440, true);
    expect(setPixelRatioSpy).toHaveBeenCalledTimes(1);
    const appliedSize = new THREE.Vector2();
    mockRenderer.getSize(appliedSize);
    expect(appliedSize.x).toBe(2560);
    expect(appliedSize.y).toBe(1440);
    expect(Math.floor(appliedSize.x * mockRenderer.getPixelRatio())).toBeLessThanOrEqual(8192);
    expect(Math.floor(appliedSize.y * mockRenderer.getPixelRatio())).toBeLessThanOrEqual(8192);

    setSizeSpy.mockClear();
    engine.resize(2560.4, 1440.4, 2.0);
    expect(setSizeSpy).toHaveBeenCalledTimes(0);
    expect(Math.floor(2560 * mockRenderer.getPixelRatio())).toBeLessThanOrEqual(8192);
    expect(mockRenderer.domElement.width).toBeLessThanOrEqual(8192);

    setSizeSpy.mockClear();
    engine.resize(2562.4, 1440.4, 2.0);
    expect(setSizeSpy).toHaveBeenCalledTimes(1);
    expect(setSizeSpy).toHaveBeenCalledWith(2562, 1440, true);
    expect(Math.floor(2562 * mockRenderer.getPixelRatio())).toBeLessThanOrEqual(8192);
    expect(mockRenderer.domElement.width).toBeLessThanOrEqual(8192);

    engine.dispose();

    const lowLimitRenderer = createMockWebGpuRenderer({
      isWebGPURenderer: true,
      maxTextureDimension2D: 4096,
    });
    const lowLimitEngine = await createRendererEngine({
      container: { clientWidth: 3840, clientHeight: 2160, appendChild() {}, removeChild() {} } as any,
      width: 3840,
      height: 2160,
      devicePixelRatio: 2.0,
      assets,
      renderBackend: 'webgpu',
      rendererFactory: { create: () => lowLimitRenderer },
      initialTrackGeometry: createDefaultTrackGeometrySnapshot(),
    });

    lowLimitEngine.setQualityPreset('ultra');
    expect(lowLimitRenderer.getPixelRatio()).toBeCloseTo(4096 / 3840, 6);
    expect(Math.floor(3840 * lowLimitRenderer.getPixelRatio())).toBeLessThanOrEqual(4096);

    lowLimitEngine.resize(3840.4, 2160.4, 2.0);
    expect(lowLimitRenderer.getPixelRatio()).toBeCloseTo(4096 / 3840, 6);
    expect(Math.floor(3840 * lowLimitRenderer.getPixelRatio())).toBeLessThanOrEqual(4096);
    expect(lowLimitEngine.getGraphicsTelemetry().effectiveRenderWidth).toBeLessThanOrEqual(4096);

    lowLimitEngine.dispose();

    const ppScene = new THREE.Scene();
    const ppCam = new THREE.PerspectiveCamera(40, 16 / 9, 0.1, 100);
    const ppLifecycle = createLifecycleTracker();
    const ppRenderer = createMockWebGpuRenderer({
      isWebGPURenderer: true,
      maxTextureDimension2D: 4096,
    });
    const pp = createPostProcessingPipeline({
      renderer: ppRenderer,
      scene: ppScene,
      camera: ppCam,
      preset: 'balanced',
      width: 3840.4,
      height: 2160.4,
      dpr: 2.0,
      lifecycle: ppLifecycle,
    });
    expect(Math.floor(3840 * ppRenderer.getPixelRatio())).toBeLessThanOrEqual(4096);

    pp.setQualityPreset('ultra');
    expect(ppRenderer.getPixelRatio()).toBeCloseTo(4096 / 3840, 6);
    expect(Math.floor(3840 * ppRenderer.getPixelRatio())).toBeLessThanOrEqual(4096);

    pp.setSize(3840.4, 2160.4, 2.0);
    expect(ppRenderer.getPixelRatio()).toBeCloseTo(4096 / 3840, 6);
    expect(Math.floor(3840 * ppRenderer.getPixelRatio())).toBeLessThanOrEqual(4096);

    pp.dispose();
    assets.dispose();
    expect(ppLifecycle.getStats().leakCount).toBe(0);
    expect(engine.lifecycle.getStats().leakCount).toBe(0);
    expect(lowLimitEngine.lifecycle.getStats().leakCount).toBe(0);
  });

  it('P2-9 regression: renderFrame() refreshes mass-cg-fuel-cell OBB when TrackGeometrySnapshot setup CG scalars change without a dims change', async () => {
    const assets = await loadRealAssetsForTests();
    const mockRenderer = createMockWebGpuRenderer({
      isWebGPURenderer: true,
      maxTextureDimension2D: 8192,
    });
    const baseSnap = createDefaultTrackGeometrySnapshot();
    const engine = await createRendererEngine({
      container: { clientWidth: 1280, clientHeight: 720, appendChild() {}, removeChild() {} } as any,
      width: 1280,
      height: 720,
      devicePixelRatio: 1.0,
      assets,
      renderBackend: 'webgpu',
      rendererFactory: { create: () => mockRenderer },
      initialTrackGeometry: baseSnap,
    });

    const pp = engine.getPostProcessing();
    expect(pp).not.toBeNull();
    vi.spyOn(pp!, 'render').mockResolvedValue(undefined);

    const frame1 = makeHighSpeedYawedFrame({ bx: 5, bz: 0, yawRad: 0 });
    await engine.renderFrame(
      { frameSeq: 1, simTime: 0.016, core: frame1.core, extension: frame1.extension },
      0.016,
    );

    const beforeCg = engine.getSubsystemObbs().find((o) => o.id === 'mass-cg-fuel-cell')!;
    const beforeCenter: [number, number, number] = [...beforeCg.center];

    const updatedSnap = cloneTrackGeometrySnapshot(baseSnap);
    updatedSnap.setup.frontWeightPct = 54.0;
    updatedSnap.setup.cgHeight = 0.42;
    updatedSnap.setup.cgLateral = 0.12;
    await engine.renderFrame(
      { frameSeq: 2, simTime: 0.032, core: frame1.core, extension: frame1.extension },
      0.016,
      { trackGeometry: updatedSnap },
    );

    const afterCg = engine.getSubsystemObbs().find((o) => o.id === 'mass-cg-fuel-cell')!;
    const wb = baseSnap.dims.wheelbase;
    const expectedCgX = -wb * 0.5 + wb * 0.54;
    expect(afterCg.center[0]).toBeCloseTo(expectedCgX, 6);
    expect(afterCg.center[1]).toBeCloseTo(0.42 + 0.08, 6);
    expect(afterCg.center[2]).toBeCloseTo(0.12, 6);
    expect(afterCg.center[0]).not.toBeCloseTo(beforeCenter[0], 3);
    expect(afterCg.center[1]).not.toBeCloseTo(beforeCenter[1], 3);
    expect(afterCg.center[2]).not.toBeCloseTo(beforeCenter[2], 3);

    engine.dispose();
    assets.dispose();
    expect(engine.lifecycle.getStats().leakCount).toBe(0);
  });

  it('P2-10 & P3-10 regression: canonicalizeFramePair() zeroes short/empty extension tails and preserves all-zero wheel_quat; geometry tier swap detaches aForceRgba', async () => {
    const canonicalizer = new FrameCanonicalizer();

    const seeded1 = makeHighSpeedYawedFrame({ bx: 180, bz: -45, yawRad: 1.1 });
    const seeded2 = makeHighSpeedYawedFrame({ bx: -95, bz: 60, yawRad: -0.8 });
    canonicalizer.canonicalize(seeded1.core, seeded1.extension);
    canonicalizer.canonicalize(seeded2.core, seeded2.extension);

    const emptyExtFrame = makeHighSpeedYawedFrame({ bx: 120, bz: 35, yawRad: 1.15 });
    for (const corner of [0, 3]) {
      const off = CORE_FRAME_OFFSETS.wheel_quat + corner * 4;
      emptyExtFrame.core[off] = 0;
      emptyExtFrame.core[off + 1] = 0;
      emptyExtFrame.core[off + 2] = 0;
      emptyExtFrame.core[off + 3] = 0;
    }

    const slotEmpty = canonicalizer.canonicalize(emptyExtFrame.core, new Float64Array(0));
    for (let i = 0; i < slotEmpty.extension.length; i += 1) {
      expect(slotEmpty.extension[i]).toBe(0);
    }

    for (const corner of [0, 3]) {
      const off = CORE_FRAME_OFFSETS.wheel_quat + corner * 4;
      expect(slotEmpty.core[off]).toBe(0);
      expect(slotEmpty.core[off + 1]).toBe(0);
      expect(slotEmpty.core[off + 2]).toBe(0);
      expect(slotEmpty.core[off + 3]).toBe(0);
    }
    for (const corner of [1, 2]) {
      const off = CORE_FRAME_OFFSETS.wheel_quat + corner * 4;
      const normSq =
        slotEmpty.core[off]! ** 2 +
        slotEmpty.core[off + 1]! ** 2 +
        slotEmpty.core[off + 2]! ** 2 +
        slotEmpty.core[off + 3]! ** 2;
      expect(normSq).toBeCloseTo(1, 6);
    }

    const partialExtLen = FRAME_EXTENSION_OFFSETS.proj_world + 3;
    expect(partialExtLen).toBeLessThan(FRAME_EXTENSION_OFFSETS.aero_cop_road);
    const partialExt = emptyExtFrame.extension.subarray(0, partialExtLen);
    const dstCore = new Float64Array(CORE_FRAME_WORD_COUNT).fill(999);
    const dstExt = new Float64Array(FRAME_EXTENSION_WORD_COUNT).fill(999);
    canonicalizeFramePair(emptyExtFrame.core, partialExt, dstCore, dstExt);

    expect(Math.hypot(dstExt[FRAME_EXTENSION_OFFSETS.cg_world]!, dstExt[FRAME_EXTENSION_OFFSETS.cg_world + 2]!)).toBeLessThan(1.0);
    for (let i = partialExtLen; i < dstExt.length; i += 1) {
      expect(dstExt[i]).toBe(0);
    }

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
      trackGeometry: createDefaultTrackGeometrySnapshot(),
      materials,
      lifecycle,
      initialView: { ...createDefaultSceneOverlays(), showTires: true },
    });
    const oldWishGeo = car.suspension.meshes.wishbones.geometry;
    const oldRodGeo = car.suspension.meshes.rods.geometry;
    const wishAttr = oldWishGeo.getAttribute('aForceRgba');
    const rodAttr = oldRodGeo.getAttribute('aForceRgba');
    expect(wishAttr).toBeTruthy();
    expect(rodAttr).toBeTruthy();

    car.setGeometryTier?.('highPoly');
    expect(oldWishGeo.getAttribute('aForceRgba')).toBeUndefined();
    expect(oldRodGeo.getAttribute('aForceRgba')).toBeUndefined();
    expect(car.suspension.meshes.wishbones.geometry.getAttribute('aForceRgba')).toBe(wishAttr);
    expect(car.suspension.meshes.rods.geometry.getAttribute('aForceRgba')).toBe(rodAttr);

    const baseInput = createDefaultPhysicsInputV1();
    const flippedInput = structuredClone(baseInput);
    flippedInput.vehicle.frontSuspension.cartridge.actuationMode = 'pullrod';
    flippedInput.vehicle.frontSuspension.cartridge.boxY = 0.24;
    flippedInput.vehicle.frontSuspension.rodOuterMount = [
      baseInput.vehicle.frontSuspension.upperBallJoint[0],
      baseInput.vehicle.frontSuspension.upperBallJoint[1],
      baseInput.vehicle.frontSuspension.upperBallJoint[2],
    ];
    const flippedSnap = compileTrackGeometrySnapshot(flippedInput);
    const defaultSnap = createDefaultTrackGeometrySnapshot();

    const solver = new LinkageForceSolver();
    const outDefault: CornerLinkageForces = {
      cornerIndex: 0,
      axialForcesN: new Float64Array(6),
      residualNorm: 0,
      regularized: false,
    };
    const outFlipped: CornerLinkageForces = {
      cornerIndex: 0,
      axialForcesN: new Float64Array(6),
      residualNorm: 0,
      regularized: false,
    };
    solver.solveStaticCornerFromSnapshot(defaultSnap, 0, new THREE.Vector3(-1800, 3200, 900), outDefault);
    solver.solveStaticCornerFromSnapshot(flippedSnap, 0, new THREE.Vector3(-1800, 3200, 900), outFlipped);
    expect(outDefault.residualNorm).toBeLessThan(1e-3);
    expect(outFlipped.residualNorm).toBeLessThan(1e-3);
    expect(outDefault.axialForcesN[4]! * outFlipped.axialForcesN[4]!).toBeLessThan(0);

    const picker = new AnalyticSubsystemPicker(defaultSnap);
    const defaultFrontTorsionY = picker.getObbs().find((o) => o.id === 'front-torsion-assembly')!.center[1];
    picker.updateFromSnapshot(flippedSnap);
    const flippedFrontTorsionY = picker.getObbs().find((o) => o.id === 'front-torsion-assembly')!.center[1];
    const flippedFrontDamperY = picker.getObbs().find((o) => o.id === 'front-damper-fl')!.center[1];
    expect(flippedFrontTorsionY).toBeCloseTo(flippedSnap.cartridges[0].boxCenter[1], 6);
    expect(flippedFrontTorsionY).toBeLessThan(defaultFrontTorsionY - 0.1);
    expect(flippedFrontDamperY).toBeCloseTo(flippedSnap.cartridges[0].damperMidpointLeft[1], 6);

    car.setTrackGeometry(flippedSnap);
    expect(car.getTrackGeometry().cartridges[0].actuationMode).toBe('pullrod');
    expect(car.getMechanicsPoints().frontCartridge?.[1]).toBeCloseTo(0.24, 6);

    car.dispose();
    materials.dispose();
    studioEnv.dispose();
    assets.dispose();
    expect(lifecycle.getStats().leakCount).toBe(0);
  });
});
