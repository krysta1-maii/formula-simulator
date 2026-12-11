import { describe, expect, it } from 'vitest';
import {
  Color,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  Quaternion,
  Vector3,
} from 'three/webgpu';
import {
  CORE_FRAME_OFFSETS,
  CORE_FRAME_WORD_COUNT,
  FRAME_EXTENSION_WORD_COUNT,
  compileTrackGeometrySnapshot,
  createDefaultPhysicsInputV1,
  type CompiledChassisDimsV1,
} from '@fs01/protocol';
import { deriveAxleAssemblyPose } from '../../protocol/src/schema';
import * as refDeform from '../../asset-pipeline/src/deformation.mjs';
import { LifecycleTracker } from '../src/lifecycle';
import {
  REF_DIMS,
  ZONE,
  createDeformUniforms,
  deformVertexCPU,
  deformVertexDynamicCPU,
} from '../src/shaders/bodyDeform';
import { computeRotorCenterZ } from '../src/carGeometry';
import {
  createSuspensionAssembly,
  solveArbAngle,
  type ArbRef,
} from '../src/suspension';
import {
  LinkageForceSolver,
  type CornerLinkageForces,
} from '../src/linkageForces';
import { AeroStreamlinesFx, POINTS_PER_STREAMLINE } from '../src/fx/aeroStreamlines';
import { SkidSparksFx } from '../src/fx/skidSparks';

const AXIS_X = new Vector3(1, 0, 0);

function mirrorQuat(q: readonly [number, number, number, number], zSign: -1 | 1): Quaternion {
  return zSign < 0
    ? new Quaternion(-q[1], -q[2], q[3], q[0]).normalize()
    : new Quaternion(q[1], q[2], q[3], q[0]).normalize();
}

function getRodLengthFromMatrix(m: Matrix4): number {
  const p = new Vector3();
  const q = new Quaternion();
  const s = new Vector3();
  m.decompose(p, q, s);
  return s.y;
}

function getRodEndpointsFromMatrix(m: Matrix4): [Vector3, Vector3] {
  const p = new Vector3();
  const q = new Quaternion();
  const s = new Vector3();
  m.decompose(p, q, s);
  const axis = new Vector3(0, 1, 0).applyQuaternion(q).multiplyScalar(s.y * 0.5);
  return [p.clone().sub(axis), p.clone().add(axis)];
}

function assertInstancedMeshFinite(mesh: InstancedMesh, label: string): void {
  const m = new Matrix4();
  for (let i = 0; i < mesh.count; i += 1) {
    mesh.getMatrixAt(i, m);
    for (let e = 0; e < 16; e += 1) {
      expect(Number.isFinite(m.elements[e]), `${label}[${i}].m[${e}]`).toBe(true);
    }
  }
}

describe('Stage 2C single-source 3D geometry & linkage remediation', () => {
  it('G-P1-11: un-rotates corner.camberShimRad so ball joints, wishbones, caliper kit, rack Z, and Plücker rods have zero dislocation while hub/tire keep shim', () => {
    const input = createDefaultPhysicsInputV1();
    input.setup.camberShimDegF = -2.5;
    input.setup.camberShimDegR = 1.5;

    const snap = compileTrackGeometrySnapshot(input);
    const frontPose = deriveAxleAssemblyPose(
      input.vehicle.frontSuspension,
      input.vehicle.wheelRadius,
      input.setup.tieRodDeltaMmF,
      input.setup.camberShimDegF,
    );
    const rearPose = deriveAxleAssemblyPose(
      input.vehicle.rearSuspension,
      input.vehicle.wheelRadius,
      input.setup.tieRodDeltaMmR,
      input.setup.camberShimDegR,
    );
    expect(frontPose).not.toBeNull();
    expect(rearPose).not.toBeNull();

    const tracker = new LifecycleTracker();
    const uniforms = createDeformUniforms(snap.dims);
    const susp = createSuspensionAssembly({
      textures: {},
      lifecycle: tracker,
      uniforms,
      trackGeometry: snap,
    });

    const core = new Float64Array(CORE_FRAME_WORD_COUNT);
    const ext = new Float64Array(FRAME_EXTENSION_WORD_COUNT);
    core[CORE_FRAME_OFFSETS.body_quat] = 1;

    const expectedUprightQuats: Quaternion[] = [];
    const expectedWheelQuats: Quaternion[] = [];

    for (let i = 0; i < 4; i += 1) {
      const c = snap.corners[i]!;
      const pose = c.front ? frontPose! : rearPose!;
      const uprightQ = mirrorQuat(pose.uprightQuat, c.zSign);
      const shimQ = new Quaternion().setFromAxisAngle(AXIS_X, c.camberShimRad);
      const wheelQ = uprightQ.clone().multiply(shimQ).normalize();
      expectedUprightQuats.push(uprightQ);
      expectedWheelQuats.push(wheelQ);

      core[CORE_FRAME_OFFSETS.wheel_pos + i * 3 + 0] = c.restHubCenter[0];
      core[CORE_FRAME_OFFSETS.wheel_pos + i * 3 + 1] = c.restHubCenter[1];
      core[CORE_FRAME_OFFSETS.wheel_pos + i * 3 + 2] = c.restHubCenter[2];
      core[CORE_FRAME_OFFSETS.wheel_quat + i * 4 + 0] = wheelQ.w;
      core[CORE_FRAME_OFFSETS.wheel_quat + i * 4 + 1] = wheelQ.x;
      core[CORE_FRAME_OFFSETS.wheel_quat + i * 4 + 2] = wheelQ.y;
      core[CORE_FRAME_OFFSETS.wheel_quat + i * 4 + 3] = wheelQ.z;
      core[CORE_FRAME_OFFSETS.rocker_angle + i] = c.rockerBaseAngleRad;
      core[CORE_FRAME_OFFSETS.normal_load + i] = 2800;
      core[CORE_FRAME_OFFSETS.tire_fx + i] = -1500;
      core[CORE_FRAME_OFFSETS.tire_fy + i] = 600;
    }

    susp.applyFrame(core, ext, new Matrix4());

    const m = new Matrix4();
    const pos = new Vector3();
    const q = new Quaternion();
    const scl = new Vector3();

    for (let i = 0; i < 4; i += 1) {
      const c = snap.corners[i]!;
      const axleSpec = c.front ? input.vehicle.frontSuspension : input.vehicle.rearSuspension;

      const wBase = i * 4;
      susp.meshes.wishbones.getMatrixAt(wBase + 0, m);
      expect(getRodLengthFromMatrix(m)).toBeCloseTo(axleSpec.lowerFrontLen, 6);
      susp.meshes.wishbones.getMatrixAt(wBase + 1, m);
      expect(getRodLengthFromMatrix(m)).toBeCloseTo(axleSpec.lowerRearLen, 6);
      susp.meshes.wishbones.getMatrixAt(wBase + 2, m);
      expect(getRodLengthFromMatrix(m)).toBeCloseTo(axleSpec.upperFrontLen, 6);
      susp.meshes.wishbones.getMatrixAt(wBase + 3, m);
      expect(getRodLengthFromMatrix(m)).toBeCloseTo(axleSpec.upperRearLen, 6);

      const rBase = i * 2;
      susp.meshes.rods.getMatrixAt(rBase + 0, m);
      expect(getRodLengthFromMatrix(m)).toBeCloseTo(c.tieRodLength, 6);
      susp.meshes.rods.getMatrixAt(rBase + 1, m);
      expect(getRodLengthFromMatrix(m)).toBeCloseTo(c.rodLength, 6);

      susp.meshes.kit.getMatrixAt(i, m);
      m.decompose(pos, q, scl);
      expect(q.angleTo(expectedUprightQuats[i]!)).toBeLessThan(1e-6);

      susp.meshes.brakeKit.getMatrixAt(i, m);
      m.decompose(pos, q, scl);
      expect(q.angleTo(expectedUprightQuats[i]!)).toBeLessThan(1e-6);

      susp.meshes.tyres.getMatrixAt(i, m);
      m.decompose(pos, q, scl);
      expect(q.angleTo(expectedWheelQuats[i]!)).toBeLessThan(1e-6);
      expect(Math.abs(q.angleTo(expectedUprightQuats[i]!) - Math.abs(c.camberShimRad))).toBeLessThan(1e-5);
    }

    susp.meshes.cylinders.getMatrixAt(28, m);
    const [rackA, rackB] = getRodEndpointsFromMatrix(m);
    expect(0.5 * (rackA.z + rackB.z)).toBeCloseTo(0, 6);

    const linkageResults = susp.getLinkageForces();
    for (let i = 0; i < 4; i += 1) {
      expect(linkageResults[i]!.regularized).toBe(false);
      expect(linkageResults[i]!.residualNorm).toBeLessThan(1e-3);
    }

    susp.dispose();
    expect(tracker.getStats().leakCount).toBe(0);
  });

  it('G-P1-12: aligns rear upright ball-joint bosses and brake caliper to exact hardpoints and brake disc across 0.375 m / 0.405 m tires and varied wheelRadius', () => {
    const cases: Array<{ tireWidthR: number; wheelRadius: number }> = [
      { tireWidthR: 0.375, wheelRadius: 0.355 },
      { tireWidthR: 0.405, wheelRadius: 0.355 },
      { tireWidthR: 0.375, wheelRadius: 0.31 },
      { tireWidthR: 0.405, wheelRadius: 0.39 },
    ];

    const caliperTarget = new Color(0xe5361f);
    const bossTarget = new Color(0x9ca7b3);

    const tracker = new LifecycleTracker();
    const initialInput = createDefaultPhysicsInputV1();
    const initialSnap = compileTrackGeometrySnapshot(initialInput);
    const uniforms = createDeformUniforms(initialSnap.dims);
    const susp = createSuspensionAssembly({
      textures: {},
      lifecycle: tracker,
      uniforms,
      trackGeometry: initialSnap,
    });

    for (const tc of cases) {
      const input = createDefaultPhysicsInputV1();
      input.vehicle.tireWidthR = tc.tireWidthR;
      input.vehicle.wheelRadius = tc.wheelRadius;
      const snap = compileTrackGeometrySnapshot(input);
      susp.setTrackGeometry(snap);

      const core = new Float64Array(CORE_FRAME_WORD_COUNT);
      const ext = new Float64Array(FRAME_EXTENSION_WORD_COUNT);
      core[CORE_FRAME_OFFSETS.body_quat] = 1;
      for (let i = 0; i < 4; i += 1) {
        const c = snap.corners[i]!;
        core[CORE_FRAME_OFFSETS.wheel_pos + i * 3 + 0] = c.restHubCenter[0];
        core[CORE_FRAME_OFFSETS.wheel_pos + i * 3 + 1] = c.restHubCenter[1];
        core[CORE_FRAME_OFFSETS.wheel_pos + i * 3 + 2] = c.restHubCenter[2];
        core[CORE_FRAME_OFFSETS.wheel_quat + i * 4 + 0] = 1;
        core[CORE_FRAME_OFFSETS.rocker_angle + i] = c.rockerBaseAngleRad;
      }
      susp.applyFrame(core, ext, new Matrix4());

      const kitGeo = susp.meshes.kit.geometry;
      const posAttr = kitGeo.getAttribute('position');
      const colAttr = kitGeo.getAttribute('color');
      const cornerAttr = kitGeo.getAttribute('aCorner');
      const brakeKitGeo = susp.meshes.brakeKit.geometry;
      const brakePosAttr = brakeKitGeo.getAttribute('position');
      const brakeColAttr = brakeKitGeo.getAttribute('color');
      const brakeCornerAttr = brakeKitGeo.getAttribute('aCorner');

      for (const cornerIdx of [2, 3] as const) {
        const c = snap.corners[cornerIdx]!;
        const kitMat = new Matrix4();
        const brakeKitMat = new Matrix4();
        const rotorMat = new Matrix4();
        susp.meshes.kit.getMatrixAt(cornerIdx, kitMat);
        susp.meshes.brakeKit.getMatrixAt(cornerIdx, brakeKitMat);
        susp.meshes.rotors.getMatrixAt(cornerIdx, rotorMat);

        const kp = new Vector3();
        const kq = new Quaternion();
        const ks = new Vector3();
        kitMat.decompose(kp, kq, ks);
        expect(ks.x).toBeCloseTo(1, 6);
        expect(ks.y).toBeCloseTo(1, 6);
        expect(ks.z).toBeCloseTo(1, 6);
        expect(kp.x).toBeCloseTo(c.restHubCenter[0], 5);
        expect(kp.y).toBeCloseTo(c.restHubCenter[1], 5);
        expect(kp.z).toBeCloseTo(c.restHubCenter[2], 5);

        const rp = new Vector3();
        const rq = new Quaternion();
        const rs = new Vector3();
        rotorMat.decompose(rp, rq, rs);
        const expectedRotorZ = c.restHubCenter[2] + computeRotorCenterZ(c.zSign, tc.tireWidthR);
        expect(rp.z).toBeCloseTo(expectedRotorZ, 6);

        let calMinZ = Infinity;
        let calMaxZ = -Infinity;
        let calCount = 0;
        const bossVerts: Vector3[] = [];
        const tmp = new Vector3();

        for (let v = 0; v < brakePosAttr.count; v += 1) {
          if (Math.round(brakeCornerAttr.getX(v)) !== cornerIdx) continue;
          const r = brakeColAttr.getX(v);
          const g = brakeColAttr.getY(v);
          const b = brakeColAttr.getZ(v);
          tmp.set(brakePosAttr.getX(v), brakePosAttr.getY(v), brakePosAttr.getZ(v)).applyMatrix4(brakeKitMat);
          const dCal = Math.hypot(r - caliperTarget.r, g - caliperTarget.g, b - caliperTarget.b);
          if (dCal < 0.05) {
            if (tmp.z < calMinZ) calMinZ = tmp.z;
            if (tmp.z > calMaxZ) calMaxZ = tmp.z;
            calCount += 1;
          }
        }

        for (let v = 0; v < posAttr.count; v += 1) {
          if (Math.round(cornerAttr.getX(v)) !== cornerIdx) continue;
          const r = colAttr.getX(v);
          const g = colAttr.getY(v);
          const b = colAttr.getZ(v);
          tmp.set(posAttr.getX(v), posAttr.getY(v), posAttr.getZ(v)).applyMatrix4(kitMat);
          const dBoss = Math.hypot(r - bossTarget.r, g - bossTarget.g, b - bossTarget.b);
          if (dBoss < 0.05) {
            bossVerts.push(tmp.clone());
          }
        }

        expect(calCount).toBeGreaterThan(0);
        const calMidZ = 0.5 * (calMinZ + calMaxZ);
        expect(Math.abs(calMidZ - rp.z)).toBeLessThan(1e-4);

        const expectedHardpoints = [
          c.lowerBallJoint,
          c.upperBallJoint,
          c.rodOuterMount,
          c.tieRodBallJoint,
        ];
        for (const hp of expectedHardpoints) {
          const target = new Vector3(
            c.restHubCenter[0] + hp[0],
            c.restHubCenter[1] + hp[1],
            c.restHubCenter[2] + hp[2],
          );
          let minDist = Infinity;
          for (const bv of bossVerts) {
            const radial = Math.hypot(bv.x - target.x, bv.y - target.y);
            const axial = Math.abs(bv.z - target.z);
            if (radial <= 0.027 && axial < minDist) {
              minDist = axial;
            }
          }
          expect(minDist).toBeLessThan(1e-4);
        }
      }
    }

    susp.dispose();
    expect(tracker.getStats().leakCount).toBe(0);
  });

  it('G-P1-13: matches asset-pipeline deformation.mjs rear floor cutout xCutOut under asymmetric (frontAxleX, rearAxleX)', () => {
    const asymmetricCases: CompiledChassisDimsV1[] = [
      {
        wheelbase: 3.4,
        trackFront: 1.6,
        trackRear: 1.51,
        frontAxleX: 1.92,
        rearAxleX: -1.48,
        wheelRadius: 0.355,
        tireWidthF: 0.28,
        tireWidthR: 0.375,
      },
      {
        wheelbase: 3.6,
        trackFront: 1.68,
        trackRear: 1.58,
        frontAxleX: 1.55,
        rearAxleX: -2.05,
        wheelRadius: 0.39,
        tireWidthF: 0.31,
        tireWidthR: 0.405,
      },
      {
        wheelbase: 3.25,
        trackFront: 1.5,
        trackRear: 1.44,
        frontAxleX: 1.85,
        rearAxleX: -1.4,
        wheelRadius: 0.31,
        tireWidthF: 0.25,
        tireWidthR: 0.34,
      },
    ];

    const cutRefX = REF_DIMS.xR + 0.355;
    const probeXs = [REF_DIMS.xR + 0.05, REF_DIMS.xR + 0.22, cutRefX, cutRefX + 0.25, 0.0, REF_DIMS.xF - 0.8];
    const probeZs = [-0.65, -0.35, 0.0, 0.35, 0.65];

    for (const dims of asymmetricCases) {
      const refInput = {
        wheelbase: dims.wheelbase,
        trackFront: dims.trackFront,
        trackRear: dims.trackRear,
        wheelRadius: dims.wheelRadius,
        tireWidthF: dims.tireWidthF,
        tireWidthR: dims.tireWidthR,
        frontAxleX: dims.frontAxleX,
        rearAxleX: dims.rearAxleX,
        xF: dims.frontAxleX,
        xR: dims.rearAxleX,
      };

      const expectedCutX = dims.rearAxleX + Math.max(0.355, dims.wheelRadius + 0.042);
      const cutRes = deformVertexCPU(ZONE.bridge, [cutRefX, 0.04, 0.45], dims);
      const cutDyn = deformVertexDynamicCPU(ZONE.bridge, [cutRefX, 0.04, 0.45], dims);
      const refCut = refDeform.deformPoint('bridge', [cutRefX, 0.04, 0.45], refInput);

      expect(cutRes.position[0]).toBeCloseTo(expectedCutX, 9);
      expect(cutDyn.position[0]).toBeCloseTo(expectedCutX, 9);
      expect(refCut.x).toBeCloseTo(expectedCutX, 9);

      const symmetricWrongX = -dims.wheelbase * 0.5 + Math.max(0.355, dims.wheelRadius + 0.042);
      expect(Math.abs(cutRes.position[0] - symmetricWrongX)).toBeGreaterThan(0.15);

      for (const x of probeXs) {
        for (const z of probeZs) {
          const pt: [number, number, number] = [x, 0.08, z];
          const n: [number, number, number] = [0.2, 0.9, -0.3872983346207417];
          const t: [number, number, number] = [0.95, -0.1, 0.2958039891549808];
          const cpu = deformVertexCPU(ZONE.bridge, pt, dims, { normal: n, tangent: t });
          const dyn = deformVertexDynamicCPU(ZONE.bridge, pt, dims, { normal: n, tangent: t });
          const refP = refDeform.deformPoint('bridge', pt, refInput);
          const refN = refDeform.deformNormal('bridge', n, pt, refInput);
          const refT = refDeform.deformTangent('bridge', [t[0], t[1], t[2], -1], n, pt, refInput);

          expect(cpu.position[0]).toBeCloseTo(refP.x, 9);
          expect(cpu.position[1]).toBeCloseTo(refP.y, 9);
          expect(cpu.position[2]).toBeCloseTo(refP.z, 9);
          expect(cpu.normal[0]).toBeCloseTo(refN.x, 9);
          expect(cpu.normal[1]).toBeCloseTo(refN.y, 9);
          expect(cpu.normal[2]).toBeCloseTo(refN.z, 9);
          expect(cpu.tangent[0]).toBeCloseTo(refT.x, 9);
          expect(cpu.tangent[1]).toBeCloseTo(refT.y, 9);
          expect(cpu.tangent[2]).toBeCloseTo(refT.z, 9);
          expect(dyn.position[0]).toBeCloseTo(cpu.position[0], 12);
          expect(dyn.position[2]).toBeCloseTo(cpu.position[2], 12);
        }
      }
    }
  });

  it('GA-P2-06: AeroStreamlinesFx and SkidSparksFx follow true asymmetric (frontAxleX, rearAxleX) instead of symmetric ±wheelbase/2', () => {
    const shift = 0.25;
    const baseFrontX = 1.7;
    const baseRearX = -1.7;
    const asymFrontX = baseFrontX + shift;
    const asymRearX = baseRearX + shift;

    const rootSym = new Group();
    const rootAsym = new Group();
    const rootAnchors = new Group();
    const fxSym = new AeroStreamlinesFx(rootSym, true);
    const fxAsym = new AeroStreamlinesFx(rootAsym, true);
    const fxAnchors = new AeroStreamlinesFx(rootAnchors, true);

    const common = {
      simTime: 0.2,
      dtS: 0.016,
      wheelbase: 3.4,
      trackFront: 1.6,
      trackRear: 1.51,
      bodyPos: [0, 0, 0] as const,
      bodyQuatWxyz: [1, 0, 0, 0] as const,
      velRoad: [60, 0, 0] as const,
      aeroDownforceN: 6000,
      aeroDragN: 1800,
      aeroCopRoad: [0, 0.3, 0] as const,
      aeroFlapRad: [-0.26, -0.22] as const,
    };

    fxSym.update({ ...common, frontAxleX: baseFrontX, rearAxleX: baseRearX });
    fxAsym.update({
      ...common,
      frontAxleX: asymFrontX,
      rearAxleX: asymRearX,
      aeroCopRoad: [shift, 0.3, 0],
    });
    fxAnchors.update({
      ...common,
      aeroCopRoad: [shift, 0.3, 0],
      anchors: {
        rotors: [
          { wheelIndex: 0, position: [asymFrontX, 0.355, -0.744], radius: 0.165 },
          { wheelIndex: 1, position: [asymFrontX, 0.355, 0.744], radius: 0.165 },
          { wheelIndex: 2, position: [asymRearX, 0.355, -0.68], radius: 0.165 },
          { wheelIndex: 3, position: [asymRearX, 0.355, 0.68], radius: 0.165 },
        ],
        skidBlocks: [
          [asymFrontX - 0.56, 0.031, 0],
          [asymFrontX - 1.38, 0.031, 0],
          [asymRearX + 1.12, 0.031, 0],
          [asymRearX + 0.5, 0.031, 0],
        ],
        frontWingY: 0.14,
        rearWingY: 0.82,
        diffuserPos: [asymRearX + 0.32, 0.10, 0],
      },
    });

    const posSym = (rootSym.children[0] as Mesh).geometry.getAttribute('position');
    const posAsym = (rootAsym.children[0] as Mesh).geometry.getAttribute('position');
    const posAnc = (rootAnchors.children[0] as Mesh).geometry.getAttribute('position');
    const colSym = (rootSym.children[0] as Mesh).geometry.getAttribute('aStreamColor');
    const colAsym = (rootAsym.children[0] as Mesh).geometry.getAttribute('aStreamColor');

    const frontStartIdx = 0;
    const rearStartIdx = 4 * POINTS_PER_STREAMLINE * 2;
    const diffStartIdx = 8 * POINTS_PER_STREAMLINE * 2;

    expect(posAsym.getX(frontStartIdx) - posSym.getX(frontStartIdx)).toBeCloseTo(shift, 5);
    expect(posAsym.getX(rearStartIdx) - posSym.getX(rearStartIdx)).toBeCloseTo(shift, 5);
    expect(posAsym.getX(diffStartIdx) - posSym.getX(diffStartIdx)).toBeCloseTo(shift, 5);

    expect(posAnc.getX(frontStartIdx)).toBeCloseTo(posAsym.getX(frontStartIdx), 5);
    expect(posAnc.getX(rearStartIdx)).toBeCloseTo(posAsym.getX(rearStartIdx), 5);
    expect(posAnc.getX(diffStartIdx)).toBeCloseTo(posAsym.getX(diffStartIdx), 5);

    expect(colAsym.getX(frontStartIdx)).toBeCloseTo(colSym.getX(frontStartIdx), 5);
    expect(colAsym.getX(rearStartIdx)).toBeCloseTo(colSym.getX(rearStartIdx), 5);

    fxSym.dispose();
    fxAsym.dispose();
    fxAnchors.dispose();

    const sparkRootSym = new Group();
    const sparkRootAsym = new Group();
    const sparksSym = new SkidSparksFx(sparkRootSym, true);
    const sparksAsym = new SkidSparksFx(sparkRootAsym, true);

    const sparkBase = {
      frameSeq: 42,
      dtS: 0.02,
      wheelbase: 3.4,
      bodyPos: [0, 0, 0] as const,
      bodyQuatWxyz: [1, 0, 0, 0] as const,
      velRoad: [45, 0, 0] as const,
      rideHeightMm: [4, 6] as const,
      bumpF: [0, 0, 6000, 0] as const,
    };

    sparksSym.update({ ...sparkBase, frontAxleX: baseFrontX, rearAxleX: baseRearX });
    sparksAsym.update({ ...sparkBase, frontAxleX: asymFrontX, rearAxleX: asymRearX });

    expect(sparksSym.getActiveSparks()).toBeGreaterThan(0);
    expect(sparksAsym.getActiveSparks()).toBe(sparksSym.getActiveSparks());

    const mSym = new Matrix4();
    const mAsym = new Matrix4();
    const pSym = new Vector3();
    const pAsym = new Vector3();
    const qDummy = new Quaternion();
    const sDummy = new Vector3();
    sparksSym.getMesh()!.getMatrixAt(0, mSym);
    sparksAsym.getMesh()!.getMatrixAt(0, mAsym);
    mSym.decompose(pSym, qDummy, sDummy);
    mAsym.decompose(pAsym, qDummy, sDummy);

    expect(pAsym.x - pSym.x).toBeCloseTo(shift, 5);

    sparksSym.dispose();
    sparksAsym.dispose();
  });

  it('G-P2-10: preserves front/hold outboard brake torque for rawTireFxN > 0 at omega <= 0, guards NaN pivots, and includes static toe/turnbuckle/shim in static helper', () => {
    const input = createDefaultPhysicsInputV1();
    const snap = compileTrackGeometrySnapshot(input);
    const solver = new LinkageForceSolver();
    const c0 = snap.corners[0]!;

    const hub = new Vector3(c0.restHubCenter[0], c0.restHubCenter[1], c0.restHubCenter[2]);
    const cp = new Vector3(c0.restHubCenter[0], 0, c0.restHubCenter[2]);
    const pushBody = new Vector3(
      c0.rockerPivot[0] + c0.rockerPushArm[0] * Math.cos(c0.rockerBaseAngleRad) - c0.rockerPushArm[1] * Math.sin(c0.rockerBaseAngleRad),
      c0.rockerPivot[1] + c0.rockerPushArm[0] * Math.sin(c0.rockerBaseAngleRad) + c0.rockerPushArm[1] * Math.cos(c0.rockerBaseAngleRad),
      c0.rockerPivot[2] + c0.rockerPushArm[2],
    );
    const bodyPts: [Vector3, Vector3, Vector3, Vector3, Vector3, Vector3] = [
      new Vector3(...c0.lowerFrontInner),
      new Vector3(...c0.lowerRearInner),
      new Vector3(...c0.upperFrontInner),
      new Vector3(...c0.upperRearInner),
      pushBody,
      new Vector3(...c0.tieRodInner),
    ];
    const upPts: [Vector3, Vector3, Vector3, Vector3, Vector3, Vector3] = [
      hub.clone().add(new Vector3(...c0.lowerBallJoint)),
      hub.clone().add(new Vector3(...c0.lowerBallJoint)),
      hub.clone().add(new Vector3(...c0.upperBallJoint)),
      hub.clone().add(new Vector3(...c0.upperBallJoint)),
      hub.clone().add(new Vector3(...c0.rodOuterMount)),
      hub.clone().add(new Vector3(...c0.tieRodBallJoint)),
    ];

    const computeMz = (axial: Float64Array): number => {
      let mz = 0;
      for (let k = 0; k < 6; k += 1) {
        const u = bodyPts[k]!.clone().sub(upPts[k]!).normalize();
        const r = upPts[k]!.clone().sub(hub);
        const f = u.multiplyScalar(axial[k]!);
        mz += r.x * f.y - r.y * f.x;
      }
      return mz;
    };

    const makeOut = (): CornerLinkageForces => ({
      cornerIndex: 0,
      axialForcesN: new Float64Array(6),
      residualNorm: 0,
      regularized: false,
    });

    const frontHold = solver.solveCorner(
      {
        front: true,
        hubChassis: hub,
        contactChassis: cp,
        spinAxisChassis: new Vector3(0, 0, 1),
        forceChassis: new Vector3(+1200, 3200, 0),
        longForceChassis: new Vector3(+1200, 0, 0),
        rawTireFxN: +1200,
        wheelOmegaRadS: 0,
        bodyPoints: bodyPts,
        uprightPoints: upPts,
      },
      makeOut(),
    );
    expect(frontHold.residualNorm).toBeLessThan(1e-3);
    expect(computeMz(frontHold.axialForcesN)).toBeCloseTo(-c0.restHubCenter[1] * 1200, 4);

    const frontRollingCoast = solver.solveCorner(
      {
        front: true,
        hubChassis: hub,
        contactChassis: cp,
        spinAxisChassis: new Vector3(0, 0, 1),
        forceChassis: new Vector3(+1200, 3200, 0),
        longForceChassis: new Vector3(+1200, 0, 0),
        rawTireFxN: +1200,
        wheelOmegaRadS: 45,
        bodyPoints: bodyPts,
        uprightPoints: upPts,
      },
      makeOut(),
    );
    expect(frontRollingCoast.residualNorm).toBeLessThan(1e-3);
    expect(Math.abs(computeMz(frontRollingCoast.axialForcesN))).toBeLessThan(1e-3);

    const nanOut = solver.solveCorner(
      {
        front: true,
        hubChassis: hub,
        contactChassis: cp,
        spinAxisChassis: new Vector3(0, 0, 1),
        forceChassis: new Vector3(Number.NaN, 3200, 0),
        longForceChassis: new Vector3(0, 0, 0),
        rawTireFxN: 0,
        bodyPoints: [
          new Vector3(Number.NaN, 0, 0),
          bodyPts[1],
          bodyPts[2],
          bodyPts[3],
          bodyPts[4],
          bodyPts[5],
        ],
        uprightPoints: upPts,
      },
      makeOut(),
    );
    expect(nanOut.regularized).toBe(true);
    expect(Number.isFinite(nanOut.residualNorm)).toBe(true);
    for (let k = 0; k < 6; k += 1) {
      expect(Number.isFinite(nanOut.axialForcesN[k])).toBe(true);
    }

    const tunedInput = createDefaultPhysicsInputV1();
    tunedInput.setup.tieRodDeltaMmF = 4.0;
    tunedInput.setup.rodLengthDeltaMmF = 8.0;
    tunedInput.setup.camberShimDegF = -2.5;
    const tunedSnap = compileTrackGeometrySnapshot(tunedInput);
    const baseOut = makeOut();
    const tunedOut = makeOut();
    solver.solveStaticCornerFromSnapshot(snap, 0, new Vector3(-1600, 3000, 800), baseOut);
    solver.solveStaticCornerFromSnapshot(tunedSnap, 0, new Vector3(-1600, 3000, 800), tunedOut);
    expect(tunedOut.regularized).toBe(false);
    expect(tunedOut.residualNorm).toBeLessThan(1e-3);
    const diffPush = Math.abs(tunedOut.axialForcesN[4]! - baseOut.axialForcesN[4]!);
    const diffTie = Math.abs(tunedOut.axialForcesN[5]! - baseOut.axialForcesN[5]!);
    expect(diffPush + diffTie).toBeGreaterThan(1.0);
  });

  it('G-P2-11: guards NaN and Infinity frame values in suspension.ts without leaking non-finite GPU matrices', () => {
    const snap = compileTrackGeometrySnapshot(createDefaultPhysicsInputV1());
    const uniforms = createDeformUniforms(snap.dims);
    const susp = createSuspensionAssembly({ textures: {}, uniforms, trackGeometry: snap });

    const badCore = new Float64Array(CORE_FRAME_WORD_COUNT);
    const badExt = new Float64Array(FRAME_EXTENSION_WORD_COUNT);
    badCore.fill(Number.NaN);
    badCore[CORE_FRAME_OFFSETS.wheel_quat + 0] = Number.POSITIVE_INFINITY;
    badCore[CORE_FRAME_OFFSETS.wheel_pos + 1] = Number.NEGATIVE_INFINITY;

    const badBodyM = new Matrix4();
    badBodyM.elements[0] = Number.NaN;
    susp.applyFrame(badCore, badExt, badBodyM);

    assertInstancedMeshFinite(susp.meshes.tyres, 'tyres');
    assertInstancedMeshFinite(susp.meshes.rims, 'rims');
    assertInstancedMeshFinite(susp.meshes.rotors, 'rotors');
    assertInstancedMeshFinite(susp.meshes.kit, 'kit');
    assertInstancedMeshFinite(susp.meshes.brakeKit, 'brakeKit');
    assertInstancedMeshFinite(susp.meshes.wishbones, 'wishbones');
    assertInstancedMeshFinite(susp.meshes.rods, 'rods');
    assertInstancedMeshFinite(susp.meshes.joints, 'joints');
    assertInstancedMeshFinite(susp.meshes.bushings, 'bushings');
    assertInstancedMeshFinite(susp.meshes.cvBoots, 'cvBoots');
    assertInstancedMeshFinite(susp.meshes.cylinders, 'cylinders');

    const forces = susp.getLinkageForces();
    for (const f of forces) {
      expect(Number.isFinite(f.residualNorm)).toBe(true);
      for (let k = 0; k < 6; k += 1) {
        expect(Number.isFinite(f.axialForcesN[k])).toBe(true);
      }
    }

    const arb: ArbRef = susp.arbs[0]!;
    expect(Number.isFinite(solveArbAngle(arb, Number.NaN, 0.3, 0.1))).toBe(true);
    expect(Number.isFinite(solveArbAngle(arb, 1.5, Number.POSITIVE_INFINITY, Number.NaN))).toBe(true);

    susp.dispose();
  });
});
