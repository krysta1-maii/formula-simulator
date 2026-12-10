import {
  Color,
  DynamicDrawUsage,
  FrontSide,
  Group,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicNodeMaterial,
  MeshStandardNodeMaterial,
  Quaternion,
  Vector3,
  CircleGeometry,
  CylinderGeometry,
  ExtrudeGeometry,
  Shape,
  BoxGeometry,
  TorusGeometry,
  SphereGeometry,
  Vector2,
  type BufferGeometry,
} from 'three/webgpu';
import {
  Fn,
  attribute,
  float,
  instanceIndex,
  mix,
  positionGeometry,
  positionLocal,
  normalGeometry,
  normalLocal,
  select,
  texture,
  uniform,
  uniformArray,
  uv,
  vec3,
} from 'three/tsl';
import {
  CORE_FRAME_OFFSETS,
  FRAME_EXTENSION_OFFSETS,
  compileTrackGeometrySnapshot,
  createDefaultPhysicsInputV1,
  type CompiledChassisDimsV1,
  type CompiledCornerHardpointsV1,
  type CompiledInboardCartridgeV1,
  type GeometryTier,
  type TrackGeometrySnapshot,
  type TrackSetupRenderSnapshot,
} from '@fs01/protocol';
import type { ChassisDimsLike, ForceVisualizationLayers, LifecycleTrackerLike } from './types';
import type { BodyDeformUniforms } from './shaders/bodyDeform';
import { cloneNodeMaterialWithPbr } from './materials';
import { isolateTransparentMrtNormal } from './postprocessing';
import {
  LinkageForceSolver,
  encodeLinkageForceColor,
  type CornerLinkageForces,
} from './linkageForces';
import {
  createTorsionBarShader,
  BAR_INSTANCE_COUNT,
  TORSION_BAR_COUNT,
  type TorsionBarShader,
} from './shaders/torsionBar';
import {
  M,
  REF_WHEEL,
  TYRE_BAND,
  buildBrakeKitGeometry,
  buildBushingKitGeometry,
  buildChamferedBoxGeometry,
  buildCncHexNutGeometry,
  buildCvBootGeometry,
  buildRimKitGeometry,
  buildRotorGeometry,
  buildUnitCylinder,
  buildUnitSphere,
  buildUnitTyreGeometry,
  buildUprightKitGeometry,
  computeRotorCenterZ,
  mergeParts,
  type PartSpec,
} from './carGeometry';

const DEG = Math.PI / 180;
const AXIS_X = new Vector3(1, 0, 0);
const AXIS_Y = new Vector3(0, 1, 0);
const ARB_REST_ANGLE = Math.PI + 0.15;

const at = (arr: ArrayLike<number>, i: number): number => {
  const v = arr[i];
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
};
const V = (x: number, y: number, z: number): Vector3 => new Vector3(x, y, z);

function solveStaticRockerAngle(
  pivot: readonly [number, number, number] | Vector3,
  pushArm: readonly [number, number, number] | Vector3,
  pushPoint: Vector3,
  rodLength: number,
  fallbackAngle: number,
): number {
  const baseAngle = Number.isFinite(fallbackAngle) ? fallbackAngle : 0;
  if (!Number.isFinite(rodLength) || rodLength <= 0) return baseAngle;
  const px = Array.isArray(pivot) ? pivot[0] : (pivot as Vector3).x;
  const py = Array.isArray(pivot) ? pivot[1] : (pivot as Vector3).y;
  const pz = Array.isArray(pivot) ? pivot[2] : (pivot as Vector3).z;
  const ax = Array.isArray(pushArm) ? pushArm[0] : (pushArm as Vector3).x;
  const ay = Array.isArray(pushArm) ? pushArm[1] : (pushArm as Vector3).y;
  const az = Array.isArray(pushArm) ? pushArm[2] : (pushArm as Vector3).z;
  const rho = Math.hypot(ax, ay);
  const phi = Math.atan2(ay, ax);
  const ux = pushPoint.x - px;
  const uy = pushPoint.y - py;
  const uz = pushPoint.z - (pz + az);
  const a = Math.hypot(ux, uy);
  const d2 = rodLength * rodLength - uz * uz;
  if (!Number.isFinite(a) || !Number.isFinite(rho) || a < 1e-12 || rho < 1e-12 || d2 < 0) {
    return baseAngle;
  }
  const c = (rho * rho + a * a - d2) / (2 * rho * a);
  if (!Number.isFinite(c) || Math.abs(c) > 1 + 1e-9) {
    return baseAngle;
  }
  const alpha = Math.atan2(uy, ux);
  const base = alpha - phi;
  const psi = Math.acos(Math.max(-1, Math.min(1, c)));
  const c0 = base + psi;
  const c1 = base - psi;
  const d0 = Math.abs(Math.atan2(Math.sin(c0 - baseAngle), Math.cos(c0 - baseAngle)));
  const d1 = Math.abs(Math.atan2(Math.sin(c1 - baseAngle), Math.cos(c1 - baseAngle)));
  const chosen = d0 <= d1 ? c0 : c1;
  if (!Number.isFinite(chosen)) return baseAngle;
  return baseAngle + Math.atan2(Math.sin(chosen - baseAngle), Math.cos(chosen - baseAngle));
}

export function createDefaultTrackGeometrySnapshot(): TrackGeometrySnapshot {
  return compileTrackGeometrySnapshot(createDefaultPhysicsInputV1());
}

function cloneVec3(v: readonly [number, number, number]): [number, number, number] {
  return [v[0], v[1], v[2]];
}

function cloneCorner(c: CompiledCornerHardpointsV1): CompiledCornerHardpointsV1 {
  return {
    key: c.key,
    front: c.front,
    zSign: c.zSign,
    lowerFrontInner: cloneVec3(c.lowerFrontInner),
    lowerRearInner: cloneVec3(c.lowerRearInner),
    upperFrontInner: cloneVec3(c.upperFrontInner),
    upperRearInner: cloneVec3(c.upperRearInner),
    tieRodInner: cloneVec3(c.tieRodInner),
    rockerPivot: cloneVec3(c.rockerPivot),
    damperInner: cloneVec3(c.damperInner),
    diffInner: cloneVec3(c.diffInner),
    lowerBallJoint: cloneVec3(c.lowerBallJoint),
    upperBallJoint: cloneVec3(c.upperBallJoint),
    tieRodBallJoint: cloneVec3(c.tieRodBallJoint),
    rodOuterMount: cloneVec3(c.rodOuterMount),
    driveOuterMount: cloneVec3(c.driveOuterMount),
    rockerPushArm: cloneVec3(c.rockerPushArm),
    rockerDamperArm: cloneVec3(c.rockerDamperArm),
    rockerArbArm: cloneVec3(c.rockerArbArm),
    rockerBaseAngleRad: c.rockerBaseAngleRad,
    rockerGainRadPerM: c.rockerGainRadPerM,
    restHubCenter: cloneVec3(c.restHubCenter),
    staticCamberRad: c.staticCamberRad,
    camberShimRad: c.camberShimRad,
    staticToeRad: c.staticToeRad,
    rodLength: c.rodLength,
    tieRodLength: c.tieRodLength,
  };
}

function cloneCartridge(cart: CompiledInboardCartridgeV1): CompiledInboardCartridgeV1 {
  return {
    axle: cart.axle,
    actuationMode: cart.actuationMode,
    boxCenter: cloneVec3(cart.boxCenter),
    boxHalfWidthZ: cart.boxHalfWidthZ,
    arbBarCenter: cloneVec3(cart.arbBarCenter),
    arbArmZ: cart.arbArmZ,
    arbArmLength: cart.arbArmLength,
    arbPlanarLinkLength: cart.arbPlanarLinkLength,
    arbLinkZSpan: cart.arbLinkZSpan,
    damperMidpointLeft: cloneVec3(cart.damperMidpointLeft),
    damperMidpointRight: cloneVec3(cart.damperMidpointRight),
  };
}

export function cloneTrackGeometrySnapshot(snapshot: TrackGeometrySnapshot): TrackGeometrySnapshot {
  return {
    dims: { ...snapshot.dims },
    corners: [
      cloneCorner(snapshot.corners[0]),
      cloneCorner(snapshot.corners[1]),
      cloneCorner(snapshot.corners[2]),
      cloneCorner(snapshot.corners[3]),
    ],
    cartridges: [cloneCartridge(snapshot.cartridges[0]), cloneCartridge(snapshot.cartridges[1])],
    setup: { ...snapshot.setup },
    slopeDeg: snapshot.slopeDeg,
    bankDeg: snapshot.bankDeg,
    ...(snapshot.inputSnapshot !== undefined
      ? { inputSnapshot: snapshot.inputSnapshot ? structuredClone(snapshot.inputSnapshot) : null }
      : {}),
  };
}

export function translateTrackGeometrySnapshotForDims(
  base: TrackGeometrySnapshot,
  dims: CompiledChassisDimsV1 | ChassisDimsLike,
): TrackGeometrySnapshot {
  const next = cloneTrackGeometrySnapshot(base);
  const wb = dims.wheelbase;
  const frontX = typeof dims.frontAxleX === 'number' && Number.isFinite(dims.frontAxleX) ? dims.frontAxleX : wb * 0.5;
  const rearX = typeof dims.rearAxleX === 'number' && Number.isFinite(dims.rearAxleX) ? dims.rearAxleX : -wb * 0.5;
  const dxF = frontX - base.dims.frontAxleX;
  const dxR = rearX - base.dims.rearAxleX;

  next.dims = {
    wheelbase: wb,
    trackFront: dims.trackFront,
    trackRear: dims.trackRear,
    frontAxleX: frontX,
    rearAxleX: rearX,
    wheelRadius: dims.wheelRadius,
    tireWidthF: dims.tireWidthF ?? base.dims.tireWidthF,
    tireWidthR: dims.tireWidthR,
  };

  const shiftX = (p: [number, number, number], dx: number): [number, number, number] => [p[0] + dx, p[1], p[2]];
  const tmpQ = new Quaternion();
  const tmpToeQ = new Quaternion();
  const tmpT = new Vector3();

  for (let i = 0; i < 4; i += 1) {
    const c = next.corners[i]!;
    const dx = c.front ? dxF : dxR;
    c.lowerFrontInner = shiftX(c.lowerFrontInner, dx);
    c.lowerRearInner = shiftX(c.lowerRearInner, dx);
    c.upperFrontInner = shiftX(c.upperFrontInner, dx);
    c.upperRearInner = shiftX(c.upperRearInner, dx);
    c.tieRodInner = shiftX(c.tieRodInner, dx);
    c.rockerPivot = shiftX(c.rockerPivot, dx);
    c.damperInner = shiftX(c.damperInner, dx);
    c.diffInner = shiftX(c.diffInner, dx);
    c.restHubCenter = [
      c.front ? frontX : rearX,
      next.dims.wheelRadius,
      c.zSign * 0.5 * (c.front ? next.dims.trackFront : next.dims.trackRear),
    ];
    const safeCamber = Number.isFinite(c.staticCamberRad) ? c.staticCamberRad : 0;
    const safeShim = Number.isFinite(c.camberShimRad) ? c.camberShimRad : 0;
    const safeToe = Number.isFinite(c.staticToeRad) ? c.staticToeRad : 0;
    tmpToeQ.setFromAxisAngle(AXIS_Y, safeToe);
    tmpQ.setFromAxisAngle(AXIS_X, safeCamber - safeShim);
    tmpQ.premultiply(tmpToeQ);
    tmpT.set(c.tieRodBallJoint[0], c.tieRodBallJoint[1], c.tieRodBallJoint[2]).applyQuaternion(tmpQ);
    tmpT.x += c.restHubCenter[0];
    tmpT.y += c.restHubCenter[1];
    tmpT.z += c.restHubCenter[2];
    c.tieRodLength = Math.hypot(
      tmpT.x - c.tieRodInner[0],
      tmpT.y - c.tieRodInner[1],
      tmpT.z - c.tieRodInner[2],
    );
  }

  for (let a = 0; a < 2; a += 1) {
    const cart = next.cartridges[a]!;
    const dx = cart.axle === 'front' ? dxF : dxR;
    cart.boxCenter = shiftX(cart.boxCenter, dx);
    cart.arbBarCenter = shiftX(cart.arbBarCenter, dx);
    cart.damperMidpointLeft = shiftX(cart.damperMidpointLeft, dx);
    cart.damperMidpointRight = shiftX(cart.damperMidpointRight, dx);
  }

  return next;
}

export interface CornerHardpoints {
  readonly key: 'FL' | 'FR' | 'RL' | 'RR';
  readonly index: number;
  readonly front: boolean;
  readonly zSign: -1 | 1;
  readonly body: {
    readonly lowerFront: Vector3;
    readonly lowerRear: Vector3;
    readonly upperFront: Vector3;
    readonly upperRear: Vector3;
    readonly track: Vector3;
    readonly rocker: Vector3;
    readonly damper: Vector3;
    readonly diff: Vector3;
  };
  readonly wheelLocal: {
    readonly lower: Vector3;
    readonly upper: Vector3;
    readonly track: Vector3;
    readonly push: Vector3;
    readonly drive: Vector3;
  };
  readonly rocker: {
    readonly pivot: Vector3;
    readonly pushArm: Vector3;
    readonly damperArm: Vector3;
    readonly arbArm: Vector3;
    readonly baseAngle: number;
    readonly gain: number;
  };
  readonly restHubCenter: Vector3;
  readonly camber: number;
  readonly camberShimRad: number;
  readonly toe: number;
  readonly rodLength: number;
  readonly tieRodLength: number;
}

export interface ArbRef {
  readonly axle: 'front' | 'rear';
  readonly barX: number;
  readonly barY: number;
  readonly armZ: number;
  readonly armLength: number;
  readonly planarLinkLength: number;
  readonly linkZSpan: number;
  readonly leftIndex: number;
  readonly rightIndex: number;
}

export function cornersFromTrackGeometry(snapshot: TrackGeometrySnapshot): CornerHardpoints[] {
  return snapshot.corners.map((c, index) => ({
    key: c.key,
    index,
    front: c.front,
    zSign: c.zSign,
    body: {
      lowerFront: V(c.lowerFrontInner[0], c.lowerFrontInner[1], c.lowerFrontInner[2]),
      lowerRear: V(c.lowerRearInner[0], c.lowerRearInner[1], c.lowerRearInner[2]),
      upperFront: V(c.upperFrontInner[0], c.upperFrontInner[1], c.upperFrontInner[2]),
      upperRear: V(c.upperRearInner[0], c.upperRearInner[1], c.upperRearInner[2]),
      track: V(c.tieRodInner[0], c.tieRodInner[1], c.tieRodInner[2]),
      rocker: V(c.rockerPivot[0], c.rockerPivot[1], c.rockerPivot[2]),
      damper: V(c.damperInner[0], c.damperInner[1], c.damperInner[2]),
      diff: V(c.diffInner[0], c.diffInner[1], c.diffInner[2]),
    },
    wheelLocal: {
      lower: V(c.lowerBallJoint[0], c.lowerBallJoint[1], c.lowerBallJoint[2]),
      upper: V(c.upperBallJoint[0], c.upperBallJoint[1], c.upperBallJoint[2]),
      track: V(c.tieRodBallJoint[0], c.tieRodBallJoint[1], c.tieRodBallJoint[2]),
      push: V(c.rodOuterMount[0], c.rodOuterMount[1], c.rodOuterMount[2]),
      drive: V(c.driveOuterMount[0], c.driveOuterMount[1], c.driveOuterMount[2]),
    },
    rocker: {
      pivot: V(c.rockerPivot[0], c.rockerPivot[1], c.rockerPivot[2]),
      pushArm: V(c.rockerPushArm[0], c.rockerPushArm[1], c.rockerPushArm[2]),
      damperArm: V(c.rockerDamperArm[0], c.rockerDamperArm[1], c.rockerDamperArm[2]),
      arbArm: V(c.rockerArbArm[0], c.rockerArbArm[1], c.rockerArbArm[2]),
      baseAngle: c.rockerBaseAngleRad,
      gain: c.rockerGainRadPerM,
    },
    restHubCenter: V(c.restHubCenter[0], c.restHubCenter[1], c.restHubCenter[2]),
    camber: Number.isFinite(c.staticCamberRad) ? c.staticCamberRad : 0,
    camberShimRad: Number.isFinite(c.camberShimRad) ? c.camberShimRad : 0,
    toe: Number.isFinite(c.staticToeRad) ? c.staticToeRad : 0,
    rodLength: c.rodLength,
    tieRodLength: c.tieRodLength,
  }));
}

export function arbsFromTrackGeometry(snapshot: TrackGeometrySnapshot): ArbRef[] {
  return snapshot.cartridges.map((cart) => ({
    axle: cart.axle,
    barX: cart.arbBarCenter[0],
    barY: cart.arbBarCenter[1],
    armZ: cart.arbArmZ,
    armLength: cart.arbArmLength,
    planarLinkLength: cart.arbPlanarLinkLength,
    linkZSpan: cart.arbLinkZSpan,
    leftIndex: cart.axle === 'front' ? 0 : 2,
    rightIndex: cart.axle === 'front' ? 1 : 3,
  }));
}

function rockerPoint(corner: CornerHardpoints, arm: Vector3, angle: number, out: Vector3): Vector3 {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return out.set(
    corner.rocker.pivot.x + arm.x * c - arm.y * s,
    corner.rocker.pivot.y + arm.x * s + arm.y * c,
    corner.rocker.pivot.z + arm.z,
  );
}

const shortestDelta = (a: number, b: number): number => Math.atan2(Math.sin(a - b), Math.cos(a - b));

export function solveArbAngle(arb: ArbRef, anchorX: number, anchorY: number, prevAngle: number): number {
  const safePrev = Number.isFinite(prevAngle) ? prevAngle : ARB_REST_ANGLE;
  if (!Number.isFinite(anchorX) || !Number.isFinite(anchorY) || !Number.isFinite(arb.barX) || !Number.isFinite(arb.barY)) {
    return safePrev;
  }
  const dx = anchorX - arb.barX;
  const dy = anchorY - arb.barY;
  const d = Math.hypot(dx, dy);
  const L = arb.armLength;
  const r = arb.planarLinkLength;
  if (Number.isFinite(d) && d > 1e-6 && d <= L + r - 1e-6 && d >= Math.abs(L - r) + 1e-6) {
    const a = (L * L - r * r + d * d) / (2 * d);
    const h = Math.sqrt(Math.max(0, L * L - a * a));
    const ux = dx / d;
    const uy = dy / d;
    const c1 = Math.atan2(a * uy + h * ux, a * ux - h * uy);
    const c2 = Math.atan2(a * uy - h * ux, a * ux + h * uy);
    return Math.abs(shortestDelta(c1, safePrev)) <= Math.abs(shortestDelta(c2, safePrev)) ? c1 : c2;
  }
  const fallback = Math.atan2(dy, dx);
  return Number.isFinite(fallback) ? fallback : safePrev;
}

const KIT_SCHEMA = ['color', 'aZone', 'aCorner', 'aRot', 'aPivot'] as const;

function convexHull2D(points: [number, number][]): [number, number][] {
  const sorted = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (sorted.length < 3) return sorted;
  const cross = (o: [number, number], a: [number, number], b: [number, number]): number =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: [number, number][] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: [number, number][] = [];
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    const p = sorted[i]!;
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function rockerPlateGeometry(corner: CornerHardpoints, tier: GeometryTier = 'standard'): BufferGeometry {
  const hi = tier === 'highPoly';
  const specs = [
    { arm: corner.rocker.pushArm, hole: 0.0055, rim: 0.0045 },
    { arm: corner.rocker.damperArm, hole: 0.007, rim: 0.005 },
    { arm: corner.rocker.arbArm, hole: 0.0055, rim: 0.0045 },
  ];
  const samples = hi ? 36 : 18;
  const points: [number, number][] = [];
  for (let i = 0; i < samples; i += 1) {
    const a = (i / samples) * Math.PI * 2;
    points.push([Math.cos(a) * 0.02, Math.sin(a) * 0.02]);
  }
  for (const s of specs) {
    const outer = s.hole + s.rim;
    for (let i = 0; i < samples; i += 1) {
      const a = (i / samples) * Math.PI * 2;
      points.push([s.arm.x + Math.cos(a) * outer, s.arm.y + Math.sin(a) * outer]);
    }
  }
  const hull = convexHull2D(points);
  const shape = new Shape(hull.map(([x, y]) => new Vector2(x, y)));
  if (hi) {
    const bevel = 0.0014;
    const g = new ExtrudeGeometry(shape, {
      depth: 0.011 - bevel * 2,
      bevelEnabled: true,
      bevelThickness: bevel,
      bevelSize: bevel,
      bevelSegments: 3,
      curveSegments: 16,
      steps: 1,
    });
    g.translate(0, 0, -(0.011 - bevel * 2) * 0.5);
    return g;
  }
  const g = new ExtrudeGeometry(shape, { depth: 0.011, bevelEnabled: false, steps: 1 });
  g.translate(0, 0, -0.0055);
  return g;
}

export function buildInternalKitGeometry(
  corners: readonly CornerHardpoints[],
  arbs: readonly ArbRef[],
  tier: GeometryTier = 'standard',
): BufferGeometry {
  const hi = tier === 'highPoly';
  const cylSegs = hi ? 48 : 14;
  const boxOrChamfer = (w: number, h: number, d: number, bevel = 0.0022): BufferGeometry =>
    hi ? buildChamferedBoxGeometry(w, h, d, bevel, 2) : new BoxGeometry(w, h, d);
  const parts: PartSpec[] = [];
  const addPart = (
    geometry: BufferGeometry,
    matrix: Matrix4,
    color: number,
    zone: 0 | 1,
    corner = 0,
    rot = 0,
    pivot: Vector3 | null = null,
  ): void => {
    parts.push({
      geometry,
      matrix,
      color,
      attrs: {
        aZone: zone,
        aCorner: corner,
        aRot: rot,
        aPivot: pivot ? [pivot.x, pivot.y, pivot.z] : [0, 0, 0],
      },
    });
  };
  const ti = 0x9ca7b3;
  const dark = 0x343b44;
  const steel = 0x8896a8;
  for (const c of corners) {
    const zone: 0 | 1 = c.front ? 0 : 1;
    const p = c.rocker.pivot;
    const zs = c.zSign;
    const thick = 0.011;
    addPart(rockerPlateGeometry(c, tier), M(p.x, p.y, p.z), 0x171c24, zone, c.index, 1, p);
    for (const arm of [c.rocker.pushArm, c.rocker.damperArm, c.rocker.arbArm]) {
      const eye = new TorusGeometry(0.0086, 0.0032, hi ? 14 : 6, hi ? 48 : 14);
      addPart(eye, M(p.x + arm.x, p.y + arm.y, p.z), ti, zone, c.index, 1, p);
    }
    const inboardZ = -zs * (thick * 0.5 + 0.0055);
    const gold = new CylinderGeometry(0.013, 0.013, 0.01, hi ? 48 : 18);
    gold.rotateX(Math.PI / 2);
    addPart(gold, M(p.x, p.y, p.z + inboardZ), 0xe0a33c, zone, c.index, 1, p);
    const spline = new CylinderGeometry(0.0112, 0.0112, 0.0045, hi ? 48 : 16);
    spline.rotateX(Math.PI / 2);
    addPart(spline, M(p.x, p.y, p.z - zs * (thick * 0.5 + 0.0115)), ti, zone, c.index, 1, p);
    const key = new BoxGeometry(0.0024, 0.0026, 0.0095);
    addPart(key, M(p.x, p.y + 0.013, p.z + inboardZ), 0x24e0f0, zone, c.index, 1, p);
    const bearing = new TorusGeometry(0.012, 0.0035, hi ? 14 : 6, hi ? 48 : 16);
    addPart(bearing, M(p.x, p.y, p.z + zs * (thick * 0.5 + 0.003)), ti, zone, c.index, 1, p);
    const axle = new CylinderGeometry(0.0075, 0.0075, 0.025, hi ? 48 : 12);
    axle.rotateX(Math.PI / 2);
    addPart(axle, M(p.x, p.y, p.z + zs * 0.0065), ti, zone, c.index, 0, null);
    const dm = c.body.damper;
    const dBoss = new CylinderGeometry(0.013, 0.013, 0.036, cylSegs);
    dBoss.rotateX(Math.PI / 2);
    addPart(dBoss, M(dm.x, dm.y, dm.z), dark, zone, c.index, 0, null);
    const dialZ = c.rocker.pivot.z + zs * 0.019;
    addPart(new BoxGeometry(0.0018, 0.0046, 0.0014), M(p.x, p.y + 0.0108, dialZ + zs * 0.0008), 0x24e0f0, zone, c.index, 0, null);
    addPart(new BoxGeometry(0.0018, 0.011, 0.0016), M(p.x, p.y + 0.0062, dialZ + zs * 0.0012), 0xff4824, zone, c.index, 2, new Vector3(p.x, p.y, p.z));
  }
  for (const axle of ['front', 'rear'] as const) {
    const c = corners.find((k) => (axle === 'front' ? k.front : !k.front));
    if (!c) continue;
    const zone: 0 | 1 = axle === 'front' ? 0 : 1;
    const p = c.rocker.pivot;
    addPart(boxOrChamfer(0.036, 0.034, 0.028, 0.0028), M(p.x, p.y, 0), dark, zone);
    for (const ys of [-1, 1]) addPart(boxOrChamfer(0.038, 0.004, 0.018, 0.0008), M(p.x, p.y + ys * 0.017, 0), ti, zone);
    addPart(new BoxGeometry(0.0024, 0.0024, 0.028), M(p.x, p.y + 0.0185, 0), 0x24e0f0, zone);
    for (const bx of [-0.012, 0.012]) {
      for (const bz of [-0.006, 0.006]) {
        const bolt = hi
          ? (() => {
              const g = buildCncHexNutGeometry(0.0032, 0.0036, 0.0006, 2);
              g.rotateX(Math.PI / 2);
              return g;
            })()
          : new SphereGeometry(0.0026, 6, 4);
        addPart(bolt, M(p.x + bx, p.y + 0.019, bz), steel, zone);
      }
    }
  }
  for (const arb of arbs) {
    const zone: 0 | 1 = arb.axle === 'front' ? 0 : 1;
    for (const s of [-1, 1]) {
      const b = new CylinderGeometry(0.016, 0.016, 0.022, cylSegs);
      b.rotateX(Math.PI / 2);
      addPart(b, M(arb.barX, arb.barY, s * arb.armZ * 0.58), dark, zone);
    }
  }
  const front = corners.find((k) => k.front);
  if (front) {
    const rackX = front.body.track.x;
    const rackY = front.body.track.y;
    const rackHalf = Math.abs(front.body.track.z);
    addPart(boxOrChamfer(0.058, 0.046, 0.058, 0.0045), M(rackX, rackY + 0.03, 0), dark, 0);
    const col = new CylinderGeometry(0.012, 0.012, 1, hi ? 48 : 10);
    const a = V(front.restHubCenter.x - 1.24, 0.46, 0);
    const b = V(rackX, rackY + 0.044, 0);
    const dir = b.clone().sub(a);
    const len = dir.length();
    if (Number.isFinite(len) && len > 1e-6) {
      const q = new Quaternion().setFromUnitVectors(AXIS_Y, dir.clone().multiplyScalar(1 / len));
      col.applyMatrix4(new Matrix4().compose(a.clone().lerp(b, 0.5), q, V(1, len, 1)));
      addPart(col, new Matrix4(), dark, 0);
    } else {
      col.dispose();
    }
    for (const s of [-1, 1]) {
      addPart(boxOrChamfer(0.04, 0.036, 0.032, 0.0032), M(rackX, rackY - 0.018, s * rackHalf * 0.56), dark, 0);
    }
  }
  const rear = corners.find((k) => !k.front);
  if (rear) {
    const dx = rear.body.diff.x;
    const dy = rear.body.diff.y;
    const hz = Math.abs(rear.body.diff.z);
    addPart(boxOrChamfer(0.17, 0.134, 0.15, 0.008), M(dx, dy + 0.005, 0), dark, 1);
    addPart(boxOrChamfer(0.08, 0.106, 0.126, 0.006), M(dx + 0.095, dy + 0.005, 0), steel, 1);
    for (let i = -1; i <= 1; i += 1) addPart(boxOrChamfer(0.014, 0.128, 0.148, 0.002), M(dx + i * 0.042, dy + 0.005, 0), steel, 1);
    const axleTube = new CylinderGeometry(0.022, 0.022, hz * 2, cylSegs);
    axleTube.rotateX(Math.PI / 2);
    addPart(axleTube, M(dx, dy, 0), steel, 1);
    for (const s of [-1, 1]) {
      const fl = new CylinderGeometry(0.034, 0.034, 0.022, hi ? 48 : 16);
      fl.rotateX(Math.PI / 2);
      addPart(fl, M(dx, dy, s * (hz - 0.014)), ti, 1);
    }
  }
  return mergeParts(parts, KIT_SCHEMA, true);
}

function vec3Close(a: readonly [number, number, number], b: readonly [number, number, number], eps = 1e-6): boolean {
  return Math.abs(a[0] - b[0]) <= eps && Math.abs(a[1] - b[1]) <= eps && Math.abs(a[2] - b[2]) <= eps;
}

function shiftedClose(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  dx: number,
  dy: number,
  eps = 1e-5,
): boolean {
  return Math.abs(b[0] - a[0] - dx) <= eps && Math.abs(b[1] - a[1] - dy) <= eps && Math.abs(b[2] - a[2]) <= eps;
}

interface RigidKitDeltaCheck {
  readonly canUseRigidDelta: boolean;
  readonly uprightChanged: boolean;
  readonly frontDelta: readonly [number, number, number];
  readonly rearDelta: readonly [number, number, number];
}

function hasUprightHardpointsChanged(
  built: TrackGeometrySnapshot,
  next: TrackGeometrySnapshot,
): boolean {
  if (
    Math.abs(built.dims.wheelRadius - next.dims.wheelRadius) > 1e-6 ||
    Math.abs(built.dims.tireWidthF - next.dims.tireWidthF) > 1e-6 ||
    Math.abs(built.dims.tireWidthR - next.dims.tireWidthR) > 1e-6
  ) {
    return true;
  }
  for (let i = 0; i < 4; i += 1) {
    const bc = built.corners[i]!;
    const nc = next.corners[i]!;
    if (
      !vec3Close(bc.lowerBallJoint, nc.lowerBallJoint) ||
      !vec3Close(bc.upperBallJoint, nc.upperBallJoint) ||
      !vec3Close(bc.tieRodBallJoint, nc.tieRodBallJoint) ||
      !vec3Close(bc.rodOuterMount, nc.rodOuterMount)
    ) {
      return true;
    }
  }
  return false;
}

function inspectRigidKitDelta(
  built: TrackGeometrySnapshot,
  next: TrackGeometrySnapshot,
): RigidKitDeltaCheck {
  const uprightChanged = hasUprightHardpointsChanged(built, next);

  const bf = built.cartridges[0];
  const nf = next.cartridges[0];
  const br = built.cartridges[1];
  const nr = next.cartridges[1];

  const dxF = nf.boxCenter[0] - bf.boxCenter[0];
  const dyF = nf.boxCenter[1] - bf.boxCenter[1];
  const dxR = nr.boxCenter[0] - br.boxCenter[0];
  const dyR = nr.boxCenter[1] - br.boxCenter[1];

  const axleMatches = (
    bCart: CompiledInboardCartridgeV1,
    nCart: CompiledInboardCartridgeV1,
    dx: number,
    dy: number,
    cornerIndices: readonly [number, number],
  ): boolean => {
    if (bCart.actuationMode !== nCart.actuationMode) return false;
    if (Math.abs(bCart.boxHalfWidthZ - nCart.boxHalfWidthZ) > 1e-6) return false;
    if (Math.abs(bCart.arbArmZ - nCart.arbArmZ) > 1e-6) return false;
    if (Math.abs(bCart.arbArmLength - nCart.arbArmLength) > 1e-6) return false;
    if (!shiftedClose(bCart.arbBarCenter, nCart.arbBarCenter, dx, dy)) return false;
    for (const idx of cornerIndices) {
      const bc = built.corners[idx]!;
      const nc = next.corners[idx]!;
      if (!vec3Close(bc.rockerPushArm, nc.rockerPushArm)) return false;
      if (!vec3Close(bc.rockerDamperArm, nc.rockerDamperArm)) return false;
      if (!vec3Close(bc.rockerArbArm, nc.rockerArbArm)) return false;
      if (!shiftedClose(bc.rockerPivot, nc.rockerPivot, dx, dy)) return false;
      if (!shiftedClose(bc.damperInner, nc.damperInner, dx, dy)) return false;
      if (!shiftedClose(bc.tieRodInner, nc.tieRodInner, dx, dy)) return false;
      if (!shiftedClose(bc.diffInner, nc.diffInner, dx, dy)) return false;
    }
    return true;
  };

  const frontOk =
    axleMatches(bf, nf, dxF, dyF, [0, 1]) &&
    Math.abs(next.corners[0].restHubCenter[0] - built.corners[0].restHubCenter[0] - dxF) <= 1e-5;
  const rearOk = axleMatches(br, nr, dxR, dyR, [2, 3]);

  return {
    canUseRigidDelta: frontOk && rearOk,
    uprightChanged,
    frontDelta: [dxF, dyF, 0],
    rearDelta: [dxR, dyR, 0],
  };
}

function makeInstanced(
  geometry: BufferGeometry,
  material: unknown,
  count: number,
  name: string,
  withColor = false,
): InstancedMesh {
  const mesh = new InstancedMesh(geometry, material as never, count);
  mesh.name = name;
  mesh.instanceMatrix.setUsage(DynamicDrawUsage);
  mesh.frustumCulled = false;
  const identity = new Matrix4().makeScale(0, 0, 0);
  for (let i = 0; i < count; i += 1) mesh.setMatrixAt(i, identity);
  if (withColor) {
    mesh.instanceColor = new InstancedBufferAttribute(new Float32Array(count * 3).fill(1), 3);
  }
  return mesh;
}

const _dir = new Vector3();
const _mid = new Vector3();
const _q = new Quaternion();
const _s = new Vector3();
const _m = new Matrix4();
const _unitQ = new Quaternion();
const _zero = new Matrix4().makeScale(0, 0, 0);
const _tmpColor = new Color();

function setRod(mesh: InstancedMesh, i: number, a: Vector3, b: Vector3, radius: number): void {
  _dir.subVectors(b, a);
  const len = _dir.length();
  if (
    !Number.isFinite(len) ||
    len < 1e-6 ||
    !Number.isFinite(radius) ||
    !Number.isFinite(a.x) ||
    !Number.isFinite(a.y) ||
    !Number.isFinite(a.z) ||
    !Number.isFinite(b.x) ||
    !Number.isFinite(b.y) ||
    !Number.isFinite(b.z)
  ) {
    mesh.setMatrixAt(i, _zero);
    return;
  }
  _mid.addVectors(a, b).multiplyScalar(0.5);
  _dir.multiplyScalar(1 / len);
  _q.setFromUnitVectors(AXIS_Y, _dir);
  _s.set(radius, len, radius);
  _m.compose(_mid, _q, _s);
  mesh.setMatrixAt(i, _m);
}

function setSphere(mesh: InstancedMesh, i: number, p: Vector3, radius: number): void {
  if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z) || !Number.isFinite(radius)) {
    mesh.setMatrixAt(i, _zero);
    return;
  }
  _s.set(radius, radius, radius);
  _m.compose(p, _unitQ, _s);
  mesh.setMatrixAt(i, _m);
}

function setColor(mesh: InstancedMesh, i: number, hex: number): void {
  _tmpColor.setHex(hex);
  const attr = mesh.instanceColor as InstancedBufferAttribute;
  attr.setXYZ(i, _tmpColor.r, _tmpColor.g, _tmpColor.b);
}

export interface InternalSamplePoint {
  readonly part: string;
  readonly corner: number;
  readonly p: [number, number, number];
}

export interface ArbLinkKinematics {
  readonly axle: 'front' | 'rear';
  readonly side: -1 | 1;
  readonly corner: number;
  readonly armAngleRad: number;
  readonly designLinkLengthM: number;
  readonly actualLinkLengthM: number;
  readonly linkLengthErrorMm: number;
}

export interface SuspensionOptions {
  readonly textures: Partial<Record<string, any>>;
  readonly materials?: any | null;
  readonly lifecycle?: LifecycleTrackerLike | null;
  readonly uniforms: BodyDeformUniforms;
  readonly envNode?: any;
  readonly trackGeometry?: TrackGeometrySnapshot;
  readonly geometryTier?: GeometryTier;
}

export interface SuspensionView {
  readonly opaqueBody?: boolean;
  readonly opaqueWheels?: boolean;
  readonly showTires: boolean;
  readonly elasticLayer?: boolean;
  readonly linkageLayer?: boolean;
}

export type SuspensionQueryTarget = TrackGeometrySnapshot | CompiledChassisDimsV1 | ChassisDimsLike;

function isSnapshotQuery(q: SuspensionQueryTarget | undefined): q is TrackGeometrySnapshot {
  return Boolean(q && typeof q === 'object' && 'dims' in q && 'corners' in q && 'cartridges' in q);
}

export interface SuspensionAssembly {
  readonly roadGroup: Group;
  readonly bodyGroup: Group;
  readonly meshes: {
    readonly tyres: InstancedMesh;
    readonly rims: InstancedMesh;
    readonly rotors: InstancedMesh;
    readonly kit: InstancedMesh;
    readonly brakeKit: InstancedMesh;
    readonly wishbones: InstancedMesh;
    readonly rods: InstancedMesh;
    readonly joints: InstancedMesh;
    readonly bushings: InstancedMesh;
    readonly cvBoots: InstancedMesh;
    readonly internalKit: any;
    readonly dials: InstancedMesh;
    readonly bars: InstancedMesh;
    readonly cylinders: InstancedMesh;
  };
  readonly internalMeshes: readonly any[];
  readonly corners: readonly CornerHardpoints[];
  readonly arbs: readonly ArbRef[];
  readonly bars: TorsionBarShader;
  setGeometryTier(tier: GeometryTier): void;
  getGeometryTier(): GeometryTier;
  setForceLayers(layers: Partial<ForceVisualizationLayers>): void;
  getForceLayers(): ForceVisualizationLayers;
  setBodyOpaque(opaque: boolean): void;
  getBodyOpaque(): boolean;
  setWheelsOpaque(opaque: boolean): void;
  getWheelsOpaque(): boolean;
  getLinkageForces(): readonly CornerLinkageForces[];
  setCompoundColor(hex: number): void;
  setTrackGeometry(snapshot: TrackGeometrySnapshot): void;
  getTrackGeometry(): TrackGeometrySnapshot;
  updateDims(dims: CompiledChassisDimsV1 | ChassisDimsLike): void;
  applyView(view: SuspensionView): void;
  applyFrame(
    core: Float64Array,
    ext: Float64Array,
    bodyMatrix: Matrix4,
    setup?: Partial<TrackSetupRenderSnapshot> | null,
  ): void;
  getInternalSamplePoints(target?: SuspensionQueryTarget, rockerAngles?: readonly number[]): Float32Array;
  getAllInternalGeometrySamplePoints(
    target?: SuspensionQueryTarget,
    opts?: { rockerAngles?: readonly number[]; steerDeg?: number; stride?: number },
  ): InternalSamplePoint[];
  evaluateArbKinematics(target?: SuspensionQueryTarget, rockerAngles?: readonly number[]): ArbLinkKinematics[];
  getHardpointsBody(target?: SuspensionQueryTarget): {
    rocker: Vector3;
    damper: Vector3;
    pushTip: Vector3;
    damperTip: Vector3;
    corner: string;
  }[];
  getMechanicsPoints(target?: SuspensionQueryTarget): {
    steeringPoint: [number, number, number];
    diffPoint: [number, number, number];
    arbFront: [number, number, number];
    arbRear: [number, number, number];
    frontAxleX: number;
    rearAxleX: number;
    frontCartridge: [number, number, number];
    rearCartridge: [number, number, number];
  };
  getRotorGeometryRadius(): number;
  dispose(): void;
}

const COMPOUND_COLORS: Record<string, number> = { C1: 0xf2f2f2, C3: 0xf5d547, C5: 0xe53325, Inter: 0x3cb44b };
export function compoundColorHex(compound: string): number {
  return COMPOUND_COLORS[compound] ?? COMPOUND_COLORS.C3!;
}

export function createSuspensionAssembly(opts: SuspensionOptions): SuspensionAssembly {
  const { textures, materials, lifecycle } = opts;
  const track = <T extends { dispose?: () => void }>(r: T, label: string): T => {
    if (!lifecycle) return r;
    if ('isBufferGeometry' in (r as object)) return lifecycle.trackGeometry(r, label);
    if ('isMaterial' in (r as object)) return lifecycle.trackMaterial(r, label);
    return r;
  };
  const owned = new Set<{ dispose?: () => void }>();
  const own = <T extends { dispose?: () => void }>(r: T, label: string): T => {
    const t = track(r, label);
    owned.add(t);
    return t;
  };
  const releaseOwned = (r: { dispose?: () => void } | null | undefined): void => {
    if (!r) return;
    owned.delete(r);
    if (lifecycle) lifecycle.disposeResource(r);
    else r.dispose?.();
  };

  let geometryTier: GeometryTier = opts.geometryTier ?? 'standard';
  let elasticLayer = false;
  let linkageLayer = false;
  let opaqueBody = true;
  let opaqueWheels = true;
  const linkageSolver = new LinkageForceSolver();
  const linkageMixUniform = uniform(0.0);

  let activeSnapshot: TrackGeometrySnapshot = opts.trackGeometry
    ? cloneTrackGeometrySnapshot(opts.trackGeometry)
    : createDefaultTrackGeometrySnapshot();
  let builtInternalKitSnapshot: TrackGeometrySnapshot = cloneTrackGeometrySnapshot(activeSnapshot);
  let builtUprightSnapshot: TrackGeometrySnapshot = cloneTrackGeometrySnapshot(activeSnapshot);
  let corners: CornerHardpoints[] = cornersFromTrackGeometry(activeSnapshot);
  let arbs: ArbRef[] = arbsFromTrackGeometry(activeSnapshot);

  const roadGroup = new Group();
  roadGroup.name = 'suspension-road-frame';
  const bodyGroup = new Group();
  bodyGroup.name = 'suspension-body-frame';
  const internalGroup = new Group();
  internalGroup.name = 'internal-body-frame';
  const internalRoad = new Group();
  internalRoad.name = 'internal-road-frame';
  bodyGroup.add(internalGroup);
  roadGroup.add(internalRoad);

  const lib = materials ?? null;
  const envNode = opts.envNode ?? lib?.getMaterial?.('titanium')?.envNode ?? null;
  const simple = (color: number, metalness: number, roughness: number, label: string): any => {
    const m = new MeshStandardNodeMaterial({ color, metalness, roughness });
    if (envNode) m.envNode = envNode;
    return own(m, `mat:${label}`);
  };
  const vcMaterial = (label: string, metalness: number, roughness: number): any => {
    const m = new MeshStandardNodeMaterial({ metalness, roughness, vertexColors: true });
    if (envNode) m.envNode = envNode;
    return own(m, `mat:${label}`);
  };
  const matTitanium = lib?.titanium ?? simple(0x9ca7b3, 0.9, 0.25, 'ti');
  const matCarbon = lib?.carbonMatte ?? simple(0x171c24, 0.12, 0.62, 'carbon-matte');
  const matRotor = lib?.brakeRotor ?? simple(0x4c4640, 0.7, 0.45, 'rotor');

  const makeLinkageMaterial = (baseMat: any, fallbackHex: number, label: string): any => {
    const m = cloneNodeMaterialWithPbr(baseMat);
    const baseCol = new Color(fallbackHex);
    const baseNode = m.colorNode ?? vec3(baseCol.r, baseCol.g, baseCol.b);
    const forceRgba = attribute('aForceRgba', 'vec4');
    const forceRgb = forceRgba.xyz;
    const forceIntensity = forceRgba.w;
    m.colorNode = mix(baseNode, forceRgb, linkageMixUniform);
    m.emissiveNode = forceRgb.mul(forceIntensity.mul(0.55).add(0.06)).mul(linkageMixUniform);
    return own(m, `mat:${label}`);
  };
  const wishboneMaterial = makeLinkageMaterial(matCarbon, 0x171c24, 'wishbone-linkage');
  const rodMaterial = makeLinkageMaterial(matTitanium, 0x9ca7b3, 'rod-linkage');

  const compound = uniform(new Color(compoundColorHex(activeSnapshot.setup.tireCompound)));
  const tyreMaterial = (() => {
    const m = new MeshStandardNodeMaterial({
      envMapIntensity: 0.28,
      ...(textures.rubberBump ? { bumpMap: textures.rubberBump, bumpScale: 0.0009 } : {}),
    });
    const band = attribute('aBand', 'float');
    const rubber = textures.rubber ? texture(textures.rubber, uv()).rgb.mul(0.065) : vec3(0.04, 0.042, 0.048);
    const tread = rubber;
    const sidewall = vec3(0.045, 0.045, 0.05);
    const sw = textures.tyreSidewall ? texture(textures.tyreSidewall, uv()) : null;
    const sub = textures.tyreSidewallSub ? texture(textures.tyreSidewallSub, uv()) : null;
    const labelColor = sw ? compound.mul(sw.rgb) : compound;
    const subColor = sub ? sub.rgb : vec3(1, 1, 1);
    m.colorNode = select(
      band.lessThan(0.5),
      tread,
      select(band.lessThan(1.5), sidewall, select(band.lessThan(2.5), labelColor, subColor)),
    );
    const labelAlpha = select(band.lessThan(2.5), sw ? sw.a : float(1), sub ? sub.a : float(1));
    m.opacityNode = select(band.greaterThan(1.5), labelAlpha, float(1));
    m.alphaTest = 0.4;
    m.roughnessNode = select(band.lessThan(0.5), float(0.78), select(band.lessThan(1.5), float(0.92), float(0.7)));
    m.metalness = 0.0;
    if (envNode) m.envNode = envNode;
    return own(m, 'mat:tyre');
  })();

  const cvBootMaterial = (() => {
    const m = new MeshStandardNodeMaterial({
      metalness: 0.08,
      roughness: 0.84,
      vertexColors: true,
      ...(textures.rubberBump ? { bumpMap: textures.rubberBump, bumpScale: 0.0012 } : {}),
    });
    if (envNode) m.envNode = envNode;
    return own(m, 'mat:cv-boot');
  })();

  const nutColors = uniformArray([new Color(0xff3a2a), new Color(0x2a6bff), new Color(0xff3a2a), new Color(0x2a6bff)], 'color');
  const rimMaterial = (() => {
    const m = new MeshStandardNodeMaterial({ metalness: 0.88, roughness: 0.28, vertexColors: true });
    const tint = attribute('aTint', 'float');
    m.colorNode = select(tint.greaterThan(0.5), nutColors.element(instanceIndex), vec3(attribute('color', 'vec3')));
    m.vertexColors = false;
    if (envNode) m.envNode = envNode;
    return own(m, 'mat:rim');
  })();

  const cornerIdxArr = uniformArray([0, 1, 2, 3], 'float');
  const buildCornerSelectPositionNode = () => {
    const cornerAttr = attribute('aCorner', 'float');
    return Fn(() => select(cornerAttr.sub(cornerIdxArr.element(instanceIndex)).abs().lessThan(0.5), positionLocal, vec3(0, 0, 0)))();
  };
  const kitMaterial = (() => {
    const m = new MeshStandardNodeMaterial({ metalness: 0.45, roughness: 0.42, vertexColors: true });
    m.positionNode = buildCornerSelectPositionNode();
    if (envNode) m.envNode = envNode;
    return own(m, 'mat:kit');
  })();

  const makeWheelXrayMaterial = (opacity: number, label: string, positionNode?: any): any => {
    const m = new MeshBasicNodeMaterial({
      color: 0x86b5ff,
      transparent: true,
      opacity,
      depthWrite: false,
      side: FrontSide,
      toneMapped: false,
    });
    if (positionNode) m.positionNode = positionNode;
    isolateTransparentMrtNormal(m);
    return own(m, `mat:xray:${label}`);
  };
  const tyreXrayMaterial = makeWheelXrayMaterial(
    0.07,
    'tyre',
    (() => {
      const band = attribute('aBand', 'float');
      return Fn(() => select(band.lessThan(1.5), positionLocal, vec3(0, 0, 0)))();
    })(),
  );
  const rimXrayMaterial = makeWheelXrayMaterial(0.08, 'rim');
  const rotorXrayMaterial = makeWheelXrayMaterial(0.09, 'rotor');
  const brakeKitXrayMaterial = makeWheelXrayMaterial(0.07, 'brake-kit', buildCornerSelectPositionNode());

  const mergeCornerKitGeos = (cornerKitGeos: readonly BufferGeometry[]): BufferGeometry => {
    const merged = mergeParts(
      cornerKitGeos.map((g, idx) => ({
        geometry: g,
        attrs: { aCorner: idx },
        perVertex: (n: string, _x: number, _y: number, _z: number, i: number) =>
          n === 'color' ? [g.getAttribute('color').getX(i), g.getAttribute('color').getY(i), g.getAttribute('color').getZ(i)] : undefined,
      })),
      ['color', 'aCorner'],
    );
    for (const g of cornerKitGeos) g.dispose();
    return merged;
  };

  const buildUprightMergedGeo = (
    targetCorners: readonly CornerHardpoints[],
    targetDims: CompiledChassisDimsV1,
    tier: GeometryTier,
  ): BufferGeometry =>
    mergeCornerKitGeos(
      targetCorners.map((c) => {
        const tireWidth = c.front ? targetDims.tireWidthF : targetDims.tireWidthR;
        return buildUprightKitGeometry(c.zSign, c.wheelLocal, tier, {
          wheelRadius: targetDims.wheelRadius,
          tireWidth,
          rotorCenterZ: computeRotorCenterZ(c.zSign, tireWidth),
        });
      }),
    );

  const buildBrakeMergedGeo = (
    targetCorners: readonly CornerHardpoints[],
    targetDims: CompiledChassisDimsV1,
    tier: GeometryTier,
  ): BufferGeometry =>
    mergeCornerKitGeos(
      targetCorners.map((c) => {
        const tireWidth = c.front ? targetDims.tireWidthF : targetDims.tireWidthR;
        return buildBrakeKitGeometry(c.zSign, tier, {
          wheelRadius: targetDims.wheelRadius,
          tireWidth,
          rotorCenterZ: computeRotorCenterZ(c.zSign, tireWidth),
        });
      }),
    );
  const buildDialGeo = (tier: GeometryTier): BufferGeometry => {
    const g = new CircleGeometry(1, tier === 'highPoly' ? 64 : 28);
    const t = g.getAttribute('uv');
    for (let i = 0; i < t.count; i += 1) t.setXY(i, t.getX(i), 1 - t.getY(i));
    return g;
  };

  const wishboneForceData = new Float32Array(16 * 4);
  const wishboneForceAttr = new InstancedBufferAttribute(wishboneForceData, 4);
  wishboneForceAttr.setUsage(DynamicDrawUsage);
  const rodForceData = new Float32Array(10 * 4);
  const rodForceAttr = new InstancedBufferAttribute(rodForceData, 4);
  rodForceAttr.setUsage(DynamicDrawUsage);

  const rodSegsForTier = (tier: GeometryTier): number => (tier === 'highPoly' ? 48 : 10);

  const tyreGeo = own(buildUnitTyreGeometry(), 'geo:tyre');
  let rimGeo = own(buildRimKitGeometry(geometryTier), 'geo:rim');
  let rotorGeo = own(buildRotorGeometry(geometryTier), 'geo:rotor');
  let kitGeo = own(buildUprightMergedGeo(corners, activeSnapshot.dims, geometryTier), 'geo:upright-kit');
  let brakeKitGeo = own(buildBrakeMergedGeo(corners, activeSnapshot.dims, geometryTier), 'geo:brake-kit');
  let cylGeo = own(buildUnitCylinder(rodSegsForTier(geometryTier)), 'geo:unit-cylinder');
  let wishboneCylGeo = own(buildUnitCylinder(rodSegsForTier(geometryTier)), 'geo:wishbone-cylinder');
  wishboneCylGeo.setAttribute('aForceRgba', wishboneForceAttr);
  let rodCylGeo = own(buildUnitCylinder(rodSegsForTier(geometryTier)), 'geo:rod-cylinder');
  rodCylGeo.setAttribute('aForceRgba', rodForceAttr);
  let sphereGeo = own(buildUnitSphere(geometryTier), 'geo:unit-sphere');
  let bushingGeo = own(buildBushingKitGeometry(geometryTier), 'geo:bushing-kit');
  let cvBootGeo = own(buildCvBootGeometry(0.11, 0.034, geometryTier), 'geo:cv-boot');
  let internalKitGeo = own(buildInternalKitGeometry(corners, arbs, geometryTier), 'geo:internal-kit');
  let dialGeo = own(buildDialGeo(geometryTier), 'geo:dial');

  const rockerAngles = uniformArray([0, 0, 0, 0], 'float');
  const twistRad = uniformArray([0, 0, 0, 0], 'float');
  const frontKitDelta = uniform(new Vector3(0, 0, 0));
  const rearKitDelta = uniform(new Vector3(0, 0, 0));
  const internalKitMaterial = (() => {
    const m = new MeshStandardNodeMaterial({ metalness: 0.5, roughness: 0.4 });
    const zone = attribute('aZone', 'float');
    const cornerId = attribute('aCorner', 'float').toInt();
    const rot = attribute('aRot', 'float');
    const pivot = attribute('aPivot', 'vec3');
    const color = attribute('color', 'vec3');
    const theta = select(rot.equal(1), rockerAngles.element(cornerId), select(rot.equal(2), twistRad.element(cornerId), float(0)));
    const c = theta.cos();
    const s = theta.sin();
    const shift = select(zone.equal(0), frontKitDelta, rearKitDelta);
    m.positionNode = Fn(() => {
      const rel = positionGeometry.sub(pivot);
      const rotated = vec3(c.mul(rel.x).sub(s.mul(rel.y)), s.mul(rel.x).add(c.mul(rel.y)), rel.z);
      const n = normalGeometry;
      normalLocal.assign(vec3(c.mul(n.x).sub(s.mul(n.y)), s.mul(n.x).add(c.mul(n.y)), n.z));
      return pivot.add(rotated).add(shift);
    })();
    m.colorNode = color;
    if (envNode) m.envNode = envNode;
    return own(m, 'mat:internal-kit');
  })();

  const bars = createTorsionBarShader({
    stripeTexture: textures.torsionStripe,
    senseSigns: [-1, 1, -1, 1, 1, 1],
    snapshot: activeSnapshot,
    geometryTier,
    lifecycle: lifecycle ?? null,
  });
  if (envNode) (bars.material as any).envNode = envNode;

  const dialMaterial = (() => {
    const base = textures.vernierDial ? texture(textures.vernierDial, uv()) : null;
    const m = new MeshStandardNodeMaterial({ metalness: 0.2, roughness: 0.5, side: 2 });
    if (base) {
      m.colorNode = base.rgb;
      m.opacityNode = base.a;
      m.transparent = true;
      m.alphaTest = 0.05;
    } else {
      m.color = new Color(0x151b24);
    }
    return own(m, 'mat:dial');
  })();

  const tyres = makeInstanced(tyreGeo, tyreMaterial, 4, 'wheel-tyres');
  const rims = makeInstanced(rimGeo, rimMaterial, 4, 'wheel-rims');
  const rotors = makeInstanced(rotorGeo, matRotor, 4, 'wheel-brake-rotors');
  const kit = makeInstanced(kitGeo, kitMaterial, 4, 'wheel-upright-kit');
  const brakeKit = makeInstanced(brakeKitGeo, kitMaterial, 4, 'wheel-brake-kit');
  tyres.userData.originalMaterial = tyreMaterial;
  tyres.userData.xrayMaterial = tyreXrayMaterial;
  rims.userData.originalMaterial = rimMaterial;
  rims.userData.xrayMaterial = rimXrayMaterial;
  rotors.userData.originalMaterial = matRotor;
  rotors.userData.xrayMaterial = rotorXrayMaterial;
  brakeKit.userData.originalMaterial = kitMaterial;
  brakeKit.userData.xrayMaterial = brakeKitXrayMaterial;
  const wishbones = makeInstanced(wishboneCylGeo, wishboneMaterial, 16, 'susp-wishbones');
  const rods = makeInstanced(rodCylGeo, rodMaterial, 10, 'susp-rods');
  const joints = makeInstanced(sphereGeo, matTitanium, 52, 'susp-joints');
  const bushings = makeInstanced(bushingGeo, vcMaterial('bushing', 0.6, 0.4), 4, 'susp-skin-bushings');
  const cvBoots = makeInstanced(cvBootGeo, cvBootMaterial, 4, 'susp-cv-boots');
  const internalKit: any = (() => {
    const mesh = new Mesh(internalKitGeo, internalKitMaterial);
    mesh.name = 'internal-kit';
    mesh.frustumCulled = false;
    return mesh;
  })();
  const dials = makeInstanced(dialGeo, dialMaterial, 8, 'internal-dials');
  const barsMesh = makeInstanced(bars.geometry, bars.material, BAR_INSTANCE_COUNT, 'internal-bars');
  const cylinders = makeInstanced(cylGeo, simple(0xffffff, 0.8, 0.3, 'internal-cylinders'), 40, 'internal-cylinders', true);

  const cylColor = (i: number, hex: number): void => setColor(cylinders, i, hex);
  for (let i = 0; i < 4; i += 1) {
    const base = i * 7;
    cylColor(base + 0, 0x343b44);
    cylColor(base + 1, 0xe0a33c);
    cylColor(base + 2, 0x9ca7b3);
    cylColor(base + 3, 0xe0a33c);
    cylColor(base + 4, 0x8896a8);
    cylColor(base + 5, 0xff7a2a);
    cylColor(base + 6, 0x9ca7b3);
  }
  cylColor(28, 0x8896a8);
  for (let i = 29; i < 37; i += 1) cylColor(i, 0x9ca7b3);
  (cylinders.instanceColor as InstancedBufferAttribute).needsUpdate = true;

  const wheelMeshes = [tyres, rims, rotors, kit, brakeKit];
  const roadMeshes = [tyres, rims, rotors, kit, brakeKit, wishbones, rods, joints, bushings, cvBoots];
  for (const mesh of roadMeshes) roadGroup.add(mesh);
  internalRoad.add(cylinders);
  internalGroup.add(internalKit, dials, barsMesh);
  internalGroup.visible = false;
  internalRoad.visible = false;

  let lastSetup: Partial<TrackSetupRenderSnapshot> | null = { ...activeSnapshot.setup };
  let lastDryMass = Number.NaN;
  let lastTf = Number.NaN;
  let lastTr = Number.NaN;
  let lastFuelMass = Number.NaN;
  let lastFrontWeightPct = Number.NaN;
  let lastCgLateral = Number.NaN;
  let lastArbRateF = Number.NaN;
  let lastArbRateR = Number.NaN;
  let lastGain0 = Number.NaN;
  let lastGain1 = Number.NaN;
  let lastGain2 = Number.NaN;
  let lastGain3 = Number.NaN;
  let hasLiveFrame = false;

  const syncBarReferenceParams = (
    snap: TrackGeometrySnapshot,
    setupOverride?: Partial<TrackSetupRenderSnapshot> | null,
  ): void => {
    const setup = setupOverride ?? snap.setup;
    const dm = snap.inputSnapshot?.vehicle.dryMass ?? 798;
    const tf = snap.dims.trackFront;
    const tr = snap.dims.trackRear;
    const fm = setup?.fuelMass ?? snap.setup.fuelMass;
    const fw = setup?.frontWeightPct ?? snap.setup.frontWeightPct;
    const cgl = setup?.cgLateral ?? snap.setup.cgLateral;
    const af = setup?.arbRateF ?? snap.setup.arbRateF;
    const ar = setup?.arbRateR ?? snap.setup.arbRateR;
    const g0 = snap.corners[0].rockerGainRadPerM;
    const g1 = snap.corners[1].rockerGainRadPerM;
    const g2 = snap.corners[2].rockerGainRadPerM;
    const g3 = snap.corners[3].rockerGainRadPerM;
    if (
      dm !== lastDryMass ||
      tf !== lastTf ||
      tr !== lastTr ||
      fm !== lastFuelMass ||
      fw !== lastFrontWeightPct ||
      cgl !== lastCgLateral ||
      af !== lastArbRateF ||
      ar !== lastArbRateR ||
      g0 !== lastGain0 ||
      g1 !== lastGain1 ||
      g2 !== lastGain2 ||
      g3 !== lastGain3
    ) {
      lastDryMass = dm;
      lastTf = tf;
      lastTr = tr;
      lastFuelMass = fm;
      lastFrontWeightPct = fw;
      lastCgLateral = cgl;
      lastArbRateF = af;
      lastArbRateR = ar;
      lastGain0 = g0;
      lastGain1 = g1;
      lastGain2 = g2;
      lastGain3 = g3;
      bars.updateReferenceParams(snap, setup);
    }
  };

  const tieLen0 = [0, 0, 0, 0];
  const rackShift = { v: 0 };
  const prevArmAngles = arbs.map(() => [ARB_REST_ANGLE, ARB_REST_ANGLE]);
  const flipQ = new Quaternion().setFromAxisAngle(AXIS_Y, Math.PI);
  const unitScale = new Vector3(1, 1, 1);
  const zAxis = new Vector3(0, 0, 1);

  const staticMat = new Matrix4();
  const staticPos = new Vector3();
  const staticScale = new Vector3();

  const writeBodyStatic = (): void => {
    for (const c of corners) {
      const z0 = c.zSign * 0.014;
      const z1 = c.rocker.pivot.z;
      const L = Math.abs(z1 - z0);
      const p = c.rocker.pivot;
      staticPos.set(p.x, p.y, z0);
      staticScale.set(0.0075, 0.0075, L);
      staticMat.compose(staticPos, c.zSign > 0 ? _unitQ : flipQ, staticScale);
      barsMesh.setMatrixAt(c.index, staticMat);
    }
    arbs.forEach((arb, k) => {
      staticPos.set(arb.barX, arb.barY, -arb.armZ);
      staticScale.set(0.01, 0.01, arb.armZ * 2);
      staticMat.compose(staticPos, _unitQ, staticScale);
      barsMesh.setMatrixAt(TORSION_BAR_COUNT + k, staticMat);
    });
    barsMesh.instanceMatrix.needsUpdate = true;
    let di = 0;
    for (const c of corners) {
      const p = c.rocker.pivot;
      const dz = p.z + c.zSign * 0.019;
      staticPos.set(p.x, p.y, dz);
      staticScale.set(0.0135, 0.0135, 0.0135);
      staticMat.compose(staticPos, c.zSign < 0 ? flipQ : _unitQ, staticScale);
      dials.setMatrixAt(di, staticMat);
      di += 1;
    }
    for (const axle of ['front', 'rear'] as const) {
      const c = corners.find((k) => (axle === 'front' ? k.front : !k.front));
      if (!c) continue;
      for (const zs of [-1, 1]) {
        staticPos.set(c.rocker.pivot.x, c.rocker.pivot.y, zs * 0.0162);
        staticScale.set(0.0132, 0.0132, 0.0132);
        staticMat.compose(staticPos, zs < 0 ? flipQ : _unitQ, staticScale);
        dials.setMatrixAt(di, staticMat);
        di += 1;
      }
    }
    dials.instanceMatrix.needsUpdate = true;
  };

  const recomputeDesign = (): void => {
    for (const c of corners) {
      tieLen0[c.index] = c.tieRodLength;
    }
  };

  const swapGeo = (
    mesh: { geometry: BufferGeometry },
    oldGeo: BufferGeometry,
    newGeo: BufferGeometry,
    label: string,
    detachSharedAttr?: string,
  ): BufferGeometry => {
    const tracked = own(newGeo, `${label}:${geometryTier}`);
    mesh.geometry = tracked;
    if (detachSharedAttr) {
      oldGeo.deleteAttribute(detachSharedAttr);
    }
    releaseOwned(oldGeo);
    return tracked;
  };

  const wheelM = new Matrix4();
  const uprightM = new Matrix4();
  const wheelQ = new Quaternion();
  const uprightQ = new Quaternion();
  const shimQ = new Quaternion();
  const toeQ = new Quaternion();
  const staticWheelQ = new Quaternion();
  const staticPushTmp = new Vector3();
  const wheelP = new Vector3();
  const spinQ = new Quaternion();
  const wheelSpinQ = new Quaternion();
  const rimQ = new Quaternion();
  const bodyQuat = new Quaternion();
  const invBody = new Matrix4();
  const qTmp = new Quaternion();
  const A = new Vector3();
  const B = new Vector3();
  const lowerW = new Vector3();
  const upperW = new Vector3();
  const trackW = new Vector3();
  const pushW = new Vector3();
  const lowerF = new Vector3();
  const lowerRr = new Vector3();
  const upperF = new Vector3();
  const upperRr = new Vector3();
  const pushTipRoad = new Vector3();
  const damperTipRoad = new Vector3();
  const trackInnerBase = new Vector3();
  const wBody = new Vector3();
  const tieInnerRoad = new Vector3();
  const rodAxis = new Vector3();
  const negAxis = new Vector3();
  const placeV = new Vector3();
  const diffRoad = new Vector3();
  const driveW = new Vector3();
  const shaftStart = new Vector3();
  const shaftEnd = new Vector3();
  const bootPos = new Vector3();
  const dA = new Vector3();
  const dMid = new Vector3();
  const aL = new Vector3();
  const aR = new Vector3();
  const arbCentre = new Vector3();
  const arbTip = new Vector3();
  const mat = new Matrix4();
  const scaleV = new Vector3();
  const posV = new Vector3();
  const nutShift = new Vector3();
  const tipPush: readonly [Vector3, Vector3, Vector3, Vector3] = [new Vector3(), new Vector3(), new Vector3(), new Vector3()];
  const tipDamp: readonly [Vector3, Vector3, Vector3, Vector3] = [new Vector3(), new Vector3(), new Vector3(), new Vector3()];
  const tipArb: readonly [Vector3, Vector3, Vector3, Vector3] = [new Vector3(), new Vector3(), new Vector3(), new Vector3()];
  const rackInner: readonly [Vector3, Vector3] = [new Vector3(), new Vector3()];
  const damperPartY = new Float64Array(7);
  const damperPartR = new Float64Array(7);
  const damperPartL = new Float64Array(7);
  const lastDampForceN = new Float64Array(4);
  const lastBumpForceN = new Float64Array(4);
  const staticCore = new Float64Array(144);
  const staticExt = new Float64Array(30);
  const identityM = new Matrix4();

  const bodyPointRoad = (p: Vector3, bodyM: Matrix4, out: Vector3): Vector3 =>
    out.copy(p).applyMatrix4(bodyM);
  const wheelPointRoad = (p: Vector3, out: Vector3): Vector3 => out.copy(p).applyMatrix4(uprightM);

  const setRodBody = (mesh: InstancedMesh, i: number, a: Vector3, b: Vector3, r: number, bodyM: Matrix4): void => {
    A.copy(a).applyMatrix4(bodyM);
    B.copy(b).applyMatrix4(bodyM);
    setRod(mesh, i, A, B, r);
  };

  const frameOffsets = {
    wheelPos: CORE_FRAME_OFFSETS['wheel_pos'] ?? 22,
    wheelQuat: CORE_FRAME_OFFSETS['wheel_quat'] ?? 34,
    wheelAngle: CORE_FRAME_OFFSETS['wheel_angle'] ?? 50,
    rocker: CORE_FRAME_OFFSETS['rocker_angle'] ?? 70,
    twist: CORE_FRAME_OFFSETS['torsion_twist_deg'] ?? 74,
    damperLen: CORE_FRAME_OFFSETS['damper_len_m'] ?? 82,
    dampF: CORE_FRAME_OFFSETS['damp_f'] ?? 94,
    bumpF: CORE_FRAME_OFFSETS['bump_f'] ?? 98,
  };
  void FRAME_EXTENSION_OFFSETS;

  const syncDamperStressColors = (): void => {
    for (let i = 0; i < 4; i += 1) {
      const base = i * 7;
      if (elasticLayer) {
        const dampForceN = lastDampForceN[i]!;
        const bumpForceN = lastBumpForceN[i]!;
        const dampStress = Math.min(1, Math.abs(dampForceN) / 2200);
        const bumpStress = Math.min(1, Math.max(0, bumpForceN) / 2500);
        const dHex = dampStress < 0.05 ? 0x343b44 : dampForceN >= 0 ? 0xffa428 : 0x24d8f0;
        cylColor(base + 0, dHex);
        cylColor(base + 5, bumpStress > 0.04 ? 0xff2e1a : 0xff7a2a);
      } else {
        cylColor(base + 0, 0x343b44);
        cylColor(base + 5, 0xff7a2a);
      }
    }
    (cylinders.instanceColor as InstancedBufferAttribute).needsUpdate = true;
  };

  const syncWheelOpacityState = (): void => {
    const fadeWheels = !opaqueWheels;
    tyres.material = fadeWheels ? tyreXrayMaterial : tyreMaterial;
    rims.material = fadeWheels ? rimXrayMaterial : rimMaterial;
    rotors.material = fadeWheels ? rotorXrayMaterial : matRotor;
    brakeKit.material = fadeWheels ? brakeKitXrayMaterial : kitMaterial;
    rotors.renderOrder = fadeWheels ? 4 : 0;
    brakeKit.renderOrder = fadeWheels ? 5 : 0;
    rims.renderOrder = fadeWheels ? 6 : 0;
    tyres.renderOrder = fadeWheels ? 7 : 0;
  };

  const syncLayerMaterialState = (): void => {
    const showInternal = elasticLayer || !opaqueBody;
    internalGroup.visible = showInternal;
    internalRoad.visible = showInternal;

    bars.setThermalEnabled(elasticLayer);
    syncDamperStressColors();

    linkageMixUniform.value = linkageLayer ? 1.0 : 0.0;
  };

  const rotorR = REF_WHEEL.R * 0.465;

  const applyFrameInternal = (
    core: Float64Array,
    _ext: Float64Array,
    bodyM: Matrix4,
    setup?: Partial<TrackSetupRenderSnapshot> | null,
  ): void => {
    if (setup !== undefined) {
      lastSetup = setup ?? null;
    }
    syncBarReferenceParams(activeSnapshot, lastSetup);
    const dims = activeSnapshot.dims;
    const R = Number.isFinite(dims.wheelRadius) && dims.wheelRadius > 0 ? dims.wheelRadius : REF_WHEEL.R;
    const sR = R / REF_WHEEL.R;
    const bodyFinite = bodyM.elements.every(Number.isFinite);
    const safeBodyM = bodyFinite ? bodyM : identityM;
    safeBodyM.decompose(posV, bodyQuat, scaleV);
    invBody.copy(safeBodyM).invert();
    if (!invBody.elements.every(Number.isFinite)) {
      invBody.identity();
    }
    let wishIdx = 0;
    let rodIdx = 0;
    let jointIdx = 0;
    let bushIdx = 0;
    let rackN = 0;
    let rackX = 0;
    let rackY = 0;

    for (const c of corners) {
      const i = c.index;
      const rawWx = core[frameOffsets.wheelPos + i * 3];
      const rawWy = core[frameOffsets.wheelPos + i * 3 + 1];
      const rawWz = core[frameOffsets.wheelPos + i * 3 + 2];
      if (Number.isFinite(rawWx) && Number.isFinite(rawWy) && Number.isFinite(rawWz)) {
        wheelP.set(rawWx!, rawWy!, rawWz!);
      } else {
        wheelP.copy(c.restHubCenter).applyMatrix4(safeBodyM);
      }
      const rawQw = core[frameOffsets.wheelQuat + i * 4];
      const rawQx = core[frameOffsets.wheelQuat + i * 4 + 1];
      const rawQy = core[frameOffsets.wheelQuat + i * 4 + 2];
      const rawQz = core[frameOffsets.wheelQuat + i * 4 + 3];
      if (
        Number.isFinite(rawQw) &&
        Number.isFinite(rawQx) &&
        Number.isFinite(rawQy) &&
        Number.isFinite(rawQz)
      ) {
        wheelQ.set(rawQx!, rawQy!, rawQz!, rawQw!);
        const wheelQLenSq = wheelQ.lengthSq();
        if (!Number.isFinite(wheelQLenSq) || wheelQLenSq < 1e-12) {
          wheelQ.identity();
        } else {
          wheelQ.normalize();
        }
      } else {
        wheelQ.identity();
      }
      const shimRad = Number.isFinite(c.camberShimRad) ? c.camberShimRad : 0;
      if (shimRad !== 0) {
        shimQ.setFromAxisAngle(AXIS_X, -shimRad);
        uprightQ.copy(wheelQ).multiply(shimQ).normalize();
        shimQ.setFromAxisAngle(AXIS_X, shimRad);
        wheelQ.copy(uprightQ).multiply(shimQ).normalize();
      } else {
        uprightQ.copy(wheelQ);
      }
      wheelM.compose(wheelP, wheelQ, unitScale);
      uprightM.compose(wheelP, uprightQ, unitScale);
      const rawWidth = c.front ? dims.tireWidthF : dims.tireWidthR;
      const width = Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth : (c.front ? REF_WHEEL.halfWFront : REF_WHEEL.halfWRear) * 2;
      const halfW = width * 0.5;
      const spin = -at(core, frameOffsets.wheelAngle + i);
      spinQ.setFromAxisAngle(zAxis, spin);
      wheelSpinQ.copy(wheelQ).multiply(spinQ);

      mat.compose(wheelP, wheelSpinQ, scaleV.set(R, R, halfW));
      tyres.setMatrixAt(i, mat);
      if (c.zSign < 0) rimQ.copy(wheelSpinQ).multiply(flipQ);
      else rimQ.copy(wheelSpinQ);
      mat.compose(wheelP, rimQ, scaleV.set(sR, sR, halfW / REF_WHEEL.halfWRear));
      rims.setMatrixAt(i, mat);
      const rotorZ = computeRotorCenterZ(c.zSign, width);
      nutShift.set(0, 0, rotorZ).applyQuaternion(wheelSpinQ);
      mat.compose(posV.copy(wheelP).add(nutShift), wheelSpinQ, scaleV.set(sR, sR, 1));
      rotors.setMatrixAt(i, mat);
      mat.compose(wheelP, uprightQ, unitScale);
      kit.setMatrixAt(i, mat);
      brakeKit.setMatrixAt(i, mat);

      const rawRocker = core[frameOffsets.rocker + i];
      const rAngle = Number.isFinite(rawRocker) ? rawRocker! : c.rocker.baseAngle;
      const wishR = c.front ? 0.016 : 0.018;
      wheelPointRoad(c.wheelLocal.lower, lowerW);
      wheelPointRoad(c.wheelLocal.upper, upperW);
      wheelPointRoad(c.wheelLocal.track, trackW);
      wheelPointRoad(c.wheelLocal.push, pushW);
      bodyPointRoad(c.body.lowerFront, safeBodyM, lowerF);
      bodyPointRoad(c.body.lowerRear, safeBodyM, lowerRr);
      bodyPointRoad(c.body.upperFront, safeBodyM, upperF);
      bodyPointRoad(c.body.upperRear, safeBodyM, upperRr);
      setRod(wishbones, wishIdx++, lowerF, lowerW, wishR);
      setRod(wishbones, wishIdx++, lowerRr, lowerW, wishR);
      setRod(wishbones, wishIdx++, upperF, upperW, wishR * 0.84);
      setRod(wishbones, wishIdx++, upperRr, upperW, wishR * 0.84);
      setSphere(joints, jointIdx++, lowerF, 0.014);
      setSphere(joints, jointIdx++, lowerW, 0.014);
      setSphere(joints, jointIdx++, lowerRr, 0.014);
      setSphere(joints, jointIdx++, lowerW, 0.014);
      setSphere(joints, jointIdx++, upperF, 0.014);
      setSphere(joints, jointIdx++, upperW, 0.014);
      setSphere(joints, jointIdx++, upperRr, 0.014);
      setSphere(joints, jointIdx++, upperW, 0.014);

      const pushTipBody = rockerPoint(c, c.rocker.pushArm, rAngle, tipPush[i]!);
      const damperTipBody = rockerPoint(c, c.rocker.damperArm, rAngle, tipDamp[i]!);
      rockerPoint(c, c.rocker.arbArm, rAngle, tipArb[i]!);
      pushTipRoad.copy(pushTipBody).applyMatrix4(safeBodyM);
      damperTipRoad.copy(damperTipBody).applyMatrix4(safeBodyM);

      trackInnerBase.copy(c.body.track);
      wBody.copy(trackW).applyMatrix4(invBody);
      if (c.front) {
        const dx = trackInnerBase.x - wBody.x;
        const dy = trackInnerBase.y - wBody.y;
        const inside = tieLen0[i]! * tieLen0[i]! - dx * dx - dy * dy;
        const safeInside = Number.isFinite(inside) && inside > 0 ? inside : 0;
        const innerZ = Number.isFinite(wBody.z) ? wBody.z - c.zSign * Math.sqrt(safeInside) : trackInnerBase.z;
        rackInner[rackN]!.set(trackInnerBase.x, trackInnerBase.y, innerZ);
        rackN += 1;
        rackX = trackInnerBase.x;
        rackY = trackInnerBase.y;
      }
      if (c.front) {
        tieInnerRoad.set(trackInnerBase.x, trackInnerBase.y, rackInner[rackN - 1]!.z).applyMatrix4(safeBodyM);
      } else {
        tieInnerRoad.copy(trackInnerBase).applyMatrix4(safeBodyM);
      }
      setRod(rods, rodIdx++, tieInnerRoad, trackW, c.front ? 0.013 : 0.012);
      setRod(rods, rodIdx++, pushW, pushTipRoad, c.front ? 0.013 : 0.014);
      setSphere(joints, jointIdx++, tieInnerRoad, 0.014);
      setSphere(joints, jointIdx++, trackW, 0.014);
      setSphere(joints, jointIdx++, pushW, 0.014);
      setSphere(joints, jointIdx++, pushTipRoad, 0.014);

      const cornerLinkage = linkageSolver.solveCornerFromRoadFrame(
        c.index as 0 | 1 | 2 | 3,
        c.front,
        core,
        invBody,
        lowerF,
        lowerRr,
        upperF,
        upperRr,
        pushTipRoad,
        tieInnerRoad,
        lowerW,
        upperW,
        pushW,
        trackW,
      );
      const wBase = c.index * 4;
      encodeLinkageForceColor(cornerLinkage.axialForcesN[0]!, wishboneForceData, (wBase + 0) * 4);
      encodeLinkageForceColor(cornerLinkage.axialForcesN[1]!, wishboneForceData, (wBase + 1) * 4);
      encodeLinkageForceColor(cornerLinkage.axialForcesN[2]!, wishboneForceData, (wBase + 2) * 4);
      encodeLinkageForceColor(cornerLinkage.axialForcesN[3]!, wishboneForceData, (wBase + 3) * 4);
      const rBase = c.index * 2;
      encodeLinkageForceColor(cornerLinkage.axialForcesN[5]!, rodForceData, (rBase + 0) * 4);
      encodeLinkageForceColor(cornerLinkage.axialForcesN[4]!, rodForceData, (rBase + 1) * 4);

      rodAxis.subVectors(pushTipRoad, pushW);
      const rodLen = rodAxis.length();
      if (Number.isFinite(rodLen) && rodLen > 1e-6) {
        rodAxis.multiplyScalar(1 / rodLen);
        placeV.copy(pushTipRoad).addScaledVector(rodAxis, -0.32 * rodLen);
        negAxis.copy(rodAxis).negate();
        qTmp.setFromUnitVectors(zAxis, negAxis);
        const sc = c.front ? 0.865 : 1;
        mat.compose(placeV, qTmp, scaleV.set(sc, sc, 1));
        bushings.setMatrixAt(bushIdx++, mat);
      } else {
        bushings.setMatrixAt(bushIdx++, _zero);
      }

      if (!c.front) {
        bodyPointRoad(c.body.diff, safeBodyM, diffRoad);
        wheelPointRoad(c.wheelLocal.drive, driveW);
        const k = i - 2;
        _dir.subVectors(driveW, diffRoad);
        const len = _dir.length();
        if (Number.isFinite(len) && len > 0.22) {
          _dir.multiplyScalar(1 / len);
          shaftStart.copy(diffRoad).addScaledVector(_dir, 0.11);
          shaftEnd.copy(driveW).addScaledVector(_dir, -0.11);
          setRod(rods, 8 + k, shaftStart, shaftEnd, 0.016);
          dMid.addVectors(diffRoad, driveW).multiplyScalar(0.5);
          const bootOffset = Math.max(0.035, len * 0.5 - 0.085);
          qTmp.setFromUnitVectors(AXIS_Y, _dir);
          bootPos.copy(dMid).addScaledVector(_dir, -bootOffset);
          mat.compose(bootPos, qTmp, unitScale);
          cvBoots.setMatrixAt(k * 2, mat);
          bootPos.copy(dMid).addScaledVector(_dir, bootOffset);
          mat.compose(bootPos, qTmp, unitScale);
          cvBoots.setMatrixAt(k * 2 + 1, mat);
        } else {
          rods.setMatrixAt(8 + k, _zero);
          cvBoots.setMatrixAt(k * 2, _zero);
          cvBoots.setMatrixAt(k * 2 + 1, _zero);
        }
        setSphere(joints, 48 + k * 2, diffRoad, 0.026);
        setSphere(joints, 49 + k * 2, driveW, 0.026);
      }

      dA.copy(c.body.damper).applyMatrix4(safeBodyM);
      _dir.subVectors(damperTipRoad, dA);
      const dLen = _dir.length();
      const base = i * 7;
      if (Number.isFinite(dLen) && dLen > 1e-5) {
        dMid.addVectors(dA, damperTipRoad).multiplyScalar(0.5);
        _dir.multiplyScalar(1 / dLen);
        qTmp.setFromUnitVectors(AXIS_Y, _dir);
        const bodyStart = -dLen * 0.5 + 0.012;
        const bodyLen = Math.min(0.215, Math.max(0.06, dLen - 0.045));
        const sealY = bodyStart + bodyLen;
        const rodStart = Math.max(bodyStart + 0.015, sealY - 0.045);
        const rodEnd = dLen * 0.5 - 0.01;
        const rodLen2 = Math.max(0.02, rodEnd - rodStart);
        const bumpY = Math.min(rodEnd - 0.012, Math.max(sealY + 0.019, rodEnd - 0.022));
        damperPartY[0] = bodyStart + bodyLen * 0.5;
        damperPartR[0] = 0.0155;
        damperPartL[0] = bodyLen;
        damperPartY[1] = bodyStart + bodyLen * 0.24;
        damperPartR[1] = 0.0165;
        damperPartL[1] = Math.min(0.046, bodyLen * 0.3);
        damperPartY[2] = bodyStart;
        damperPartR[2] = 0.017;
        damperPartL[2] = 0.014;
        damperPartY[3] = sealY;
        damperPartR[3] = 0.0175;
        damperPartL[3] = 0.016;
        damperPartY[4] = (rodStart + rodEnd) * 0.5;
        damperPartR[4] = 0.007;
        damperPartL[4] = rodLen2;
        damperPartY[5] = bumpY;
        damperPartR[5] = 0.013;
        damperPartL[5] = 0.02;
        damperPartY[6] = rodEnd;
        damperPartR[6] = 0.011;
        damperPartL[6] = 0.014;
        for (let k = 0; k < 7; k += 1) {
          posV.copy(dMid).addScaledVector(_dir, damperPartY[k]!);
          mat.compose(posV, qTmp, scaleV.set(damperPartR[k]!, damperPartL[k]!, damperPartR[k]!));
          cylinders.setMatrixAt(base + k, mat);
        }
      } else {
        for (let k = 0; k < 7; k += 1) cylinders.setMatrixAt(base + k, _zero);
      }

      lastDampForceN[i] = at(core, frameOffsets.dampF + i);
      lastBumpForceN[i] = at(core, frameOffsets.bumpF + i);
    }

    encodeLinkageForceColor(0, rodForceData, 8 * 4);
    encodeLinkageForceColor(0, rodForceData, 9 * 4);
    wishboneForceAttr.needsUpdate = true;
    rodForceAttr.needsUpdate = true;
    syncDamperStressColors();

    if (rackN === 2) {
      const z0 = rackInner[0]!.z;
      const z1 = rackInner[1]!.z;
      rackShift.v = 0.5 * (z0 + z1);
      aL.set(rackX, rackY, Math.min(z0, z1));
      aR.set(rackX, rackY, Math.max(z0, z1));
      setRodBody(cylinders, 28, aL, aR, 0.014, safeBodyM);
    }

    let cyl = 29;
    for (let k = 0; k < arbs.length; k += 1) {
      const arb = arbs[k]!;
      const prevPair = prevArmAngles[k]!;
      let angleL = ARB_REST_ANGLE;
      let angleR = ARB_REST_ANGLE;
      for (let si = 0; si < 2; si += 1) {
        const sign = si === 0 ? -1 : 1;
        const cIdx = sign < 0 ? arb.leftIndex : arb.rightIndex;
        const anchor = tipArb[cIdx]!;
        const angle = solveArbAngle(arb, anchor.x, anchor.y, prevPair[si]!);
        prevPair[si] = angle;
        if (sign < 0) angleL = angle;
        else angleR = angle;
        arbCentre.set(arb.barX, arb.barY, sign * arb.armZ);
        arbTip.set(arb.barX + arb.armLength * Math.cos(angle), arb.barY + arb.armLength * Math.sin(angle), sign * arb.armZ);
        setRodBody(cylinders, cyl++, arbCentre, arbTip, 0.009, safeBodyM);
        setRodBody(cylinders, cyl++, arbTip, anchor, 0.0065, safeBodyM);
      }
      const dL = shortestDelta(angleL, ARB_REST_ANGLE);
      const dR = shortestDelta(angleR, ARB_REST_ANGLE);
      bars.setArbCommonModeRad(k, 0.5 * (dL + dR));
    }

    bars.applyFrame(core);
    for (const c of corners) {
      const rawRocker = core[frameOffsets.rocker + c.index];
      rockerAngles.array[c.index] = Number.isFinite(rawRocker) ? rawRocker! : c.rocker.baseAngle;
      twistRad.array[c.index] = (at(core, frameOffsets.twist + c.index) * Math.PI) / 180;
    }
    tyres.instanceMatrix.needsUpdate = true;
    rims.instanceMatrix.needsUpdate = true;
    rotors.instanceMatrix.needsUpdate = true;
    kit.instanceMatrix.needsUpdate = true;
    brakeKit.instanceMatrix.needsUpdate = true;
    wishbones.instanceMatrix.needsUpdate = true;
    rods.instanceMatrix.needsUpdate = true;
    joints.instanceMatrix.needsUpdate = true;
    bushings.instanceMatrix.needsUpdate = true;
    cvBoots.instanceMatrix.needsUpdate = true;
    cylinders.instanceMatrix.needsUpdate = true;
  };

  const applyStaticPose = (): void => {
    staticCore.fill(0);
    staticExt.fill(0);
    for (const c of corners) {
      const i = c.index;
      staticCore[frameOffsets.wheelPos + i * 3] = c.restHubCenter.x;
      staticCore[frameOffsets.wheelPos + i * 3 + 1] = c.restHubCenter.y;
      staticCore[frameOffsets.wheelPos + i * 3 + 2] = c.restHubCenter.z;
      toeQ.setFromAxisAngle(AXIS_Y, c.toe);
      staticWheelQ.setFromAxisAngle(AXIS_X, c.camber).premultiply(toeQ).normalize();
      staticCore[frameOffsets.wheelQuat + i * 4] = staticWheelQ.w;
      staticCore[frameOffsets.wheelQuat + i * 4 + 1] = staticWheelQ.x;
      staticCore[frameOffsets.wheelQuat + i * 4 + 2] = staticWheelQ.y;
      staticCore[frameOffsets.wheelQuat + i * 4 + 3] = staticWheelQ.z;
      const shimRad = Number.isFinite(c.camberShimRad) ? c.camberShimRad : 0;
      if (shimRad !== 0) {
        shimQ.setFromAxisAngle(AXIS_X, -shimRad);
        uprightQ.copy(staticWheelQ).multiply(shimQ).normalize();
      } else {
        uprightQ.copy(staticWheelQ);
      }
      staticPushTmp.copy(c.wheelLocal.push).applyQuaternion(uprightQ).add(c.restHubCenter);
      staticCore[frameOffsets.rocker + i] = solveStaticRockerAngle(
        c.rocker.pivot,
        c.rocker.pushArm,
        staticPushTmp,
        c.rodLength,
        c.rocker.baseAngle,
      );
    }
    applyFrameInternal(staticCore, staticExt, identityM);
  };

  const applyFrame = (
    core: Float64Array,
    ext: Float64Array,
    bodyM: Matrix4,
    setup?: Partial<TrackSetupRenderSnapshot> | null,
  ): void => {
    hasLiveFrame = true;
    applyFrameInternal(core, ext, bodyM, setup);
  };

  const setTrackGeometryInternal = (nextSnapshot: TrackGeometrySnapshot): void => {
    const cloned = cloneTrackGeometrySnapshot(nextSnapshot);
    const deltaCheck = inspectRigidKitDelta(builtInternalKitSnapshot, cloned);
    const uprightChanged = hasUprightHardpointsChanged(builtUprightSnapshot, cloned);
    activeSnapshot = cloned;
    lastSetup = { ...cloned.setup };
    corners = cornersFromTrackGeometry(cloned);
    arbs = arbsFromTrackGeometry(cloned);

    if (deltaCheck.canUseRigidDelta) {
      frontKitDelta.value.set(
        deltaCheck.frontDelta[0],
        deltaCheck.frontDelta[1],
        deltaCheck.frontDelta[2],
      );
      rearKitDelta.value.set(
        deltaCheck.rearDelta[0],
        deltaCheck.rearDelta[1],
        deltaCheck.rearDelta[2],
      );
    } else {
      internalKitGeo = swapGeo(
        internalKit,
        internalKitGeo,
        buildInternalKitGeometry(corners, arbs, geometryTier),
        'geo:internal-kit',
      );
      frontKitDelta.value.set(0, 0, 0);
      rearKitDelta.value.set(0, 0, 0);
      builtInternalKitSnapshot = cloneTrackGeometrySnapshot(cloned);
    }
    if (uprightChanged) {
      kitGeo = swapGeo(kit, kitGeo, buildUprightMergedGeo(corners, activeSnapshot.dims, geometryTier), 'geo:upright-kit');
      brakeKitGeo = swapGeo(brakeKit, brakeKitGeo, buildBrakeMergedGeo(corners, activeSnapshot.dims, geometryTier), 'geo:brake-kit');
      builtUprightSnapshot = cloneTrackGeometrySnapshot(cloned);
    }

    recomputeDesign();
    writeBodyStatic();
    syncBarReferenceParams(activeSnapshot, lastSetup);
    compound.value.setHex(compoundColorHex(activeSnapshot.setup.tireCompound));
    if (!hasLiveFrame) applyStaticPose();
  };

  const resolveQuerySnapshot = (target?: SuspensionQueryTarget): TrackGeometrySnapshot => {
    if (!target) return activeSnapshot;
    if (isSnapshotQuery(target)) return target;
    return translateTrackGeometrySnapshotForDims(activeSnapshot, target);
  };

  recomputeDesign();
  writeBodyStatic();
  applyStaticPose();
  syncLayerMaterialState();
  syncWheelOpacityState();

  const getInternalSamplePoints = (
    target?: SuspensionQueryTarget,
    angles: readonly number[] = [0, 0, 0, 0],
  ): Float32Array => {
    const targetSnap = resolveQuerySnapshot(target);
    const deltaCheck = inspectRigidKitDelta(builtInternalKitSnapshot, targetSnap);
    let sourceGeo = internalKitGeo;
    let ownsTempGeo = false;
    let dxF = 0;
    let dyF = 0;
    let dxR = 0;
    let dyR = 0;
    if (deltaCheck.canUseRigidDelta) {
      dxF = deltaCheck.frontDelta[0];
      dyF = deltaCheck.frontDelta[1];
      dxR = deltaCheck.rearDelta[0];
      dyR = deltaCheck.rearDelta[1];
    } else {
      sourceGeo = buildInternalKitGeometry(
        cornersFromTrackGeometry(targetSnap),
        arbsFromTrackGeometry(targetSnap),
        geometryTier,
      );
      ownsTempGeo = true;
    }

    const pos = sourceGeo.getAttribute('position');
    const zoneA = sourceGeo.getAttribute('aZone');
    const cornerA = sourceGeo.getAttribute('aCorner');
    const rotA = sourceGeo.getAttribute('aRot');
    const pivA = sourceGeo.getAttribute('aPivot');
    const out = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i += 1) {
      const rMode = rotA.getX(i);
      const th = rMode === 1 || rMode === 2 ? (angles[cornerA.getX(i)] ?? 0) : 0;
      const cs = Math.cos(th);
      const sn = Math.sin(th);
      const rx = pos.getX(i) - pivA.getX(i);
      const ry = pos.getY(i) - pivA.getY(i);
      const isFront = zoneA.getX(i) === 0;
      out[i * 3] = pivA.getX(i) + cs * rx - sn * ry + (isFront ? dxF : dxR);
      out[i * 3 + 1] = pivA.getY(i) + sn * rx + cs * ry + (isFront ? dyF : dyR);
      out[i * 3 + 2] = pos.getZ(i);
    }
    if (ownsTempGeo) sourceGeo.dispose();
    return out;
  };

  const evaluateArbKinematics = (
    target?: SuspensionQueryTarget,
    angles: readonly number[] = [0, 0, 0, 0],
  ): ArbLinkKinematics[] => {
    const targetSnap = resolveQuerySnapshot(target);
    const qCorners = cornersFromTrackGeometry(targetSnap);
    const qArbs = arbsFromTrackGeometry(targetSnap);
    const out: ArbLinkKinematics[] = [];
    const anchorTmp = new Vector3();
    for (const arb of qArbs) {
      const designLen = Math.hypot(arb.planarLinkLength, arb.linkZSpan);
      for (const sign of [-1, 1] as const) {
        const cIdx = sign < 0 ? arb.leftIndex : arb.rightIndex;
        const c = qCorners[cIdx]!;
        const rAngle = angles[cIdx] ?? c.rocker.baseAngle;
        rockerPoint(c, c.rocker.arbArm, rAngle, anchorTmp);
        const armAngleRad = solveArbAngle(arb, anchorTmp.x, anchorTmp.y, ARB_REST_ANGLE);
        const tipX = arb.barX + arb.armLength * Math.cos(armAngleRad);
        const tipY = arb.barY + arb.armLength * Math.sin(armAngleRad);
        const tipZ = sign * arb.armZ;
        const actual = Math.hypot(tipX - anchorTmp.x, tipY - anchorTmp.y, tipZ - anchorTmp.z);
        out.push({
          axle: arb.axle,
          side: sign,
          corner: cIdx,
          armAngleRad,
          designLinkLengthM: designLen,
          actualLinkLengthM: actual,
          linkLengthErrorMm: Math.abs(actual - designLen) * 1000,
        });
      }
    }
    return out;
  };

  const getAllInternalGeometrySamplePoints = (
    target?: SuspensionQueryTarget,
    probeOpts: { rockerAngles?: readonly number[]; steerDeg?: number; stride?: number } = {},
  ): InternalSamplePoint[] => {
    const targetSnap = resolveQuerySnapshot(target);
    const qCorners = cornersFromTrackGeometry(targetSnap);
    const qArbs = arbsFromTrackGeometry(targetSnap);
    const angles = probeOpts.rockerAngles ?? [0, 0, 0, 0];
    const steerDeg = probeOpts.steerDeg ?? 0;
    const stride = Math.max(1, probeOpts.stride ?? 2);
    const out: InternalSamplePoint[] = [];

    const kitPts = getInternalSamplePoints(targetSnap, angles);
    for (let i = 0; i < kitPts.length / 3; i += stride) {
      out.push({ part: 'internal-kit', corner: -1, p: [kitPts[i * 3]!, kitPts[i * 3 + 1]!, kitPts[i * 3 + 2]!] });
    }

    const tmpPt = new Vector3();
    const mTmp = new Matrix4();
    const qLocal = new Quaternion();
    const vPos = new Vector3();
    const vScl = new Vector3();
    const vDir = new Vector3();
    const vMid = new Vector3();

    const sampleGeoMatrix = (geo: BufferGeometry, matrix: Matrix4, part: string, corner: number): void => {
      const attr = geo.getAttribute('position');
      for (let i = 0; i < attr.count; i += stride) {
        tmpPt.set(attr.getX(i), attr.getY(i), attr.getZ(i)).applyMatrix4(matrix);
        out.push({ part, corner, p: [tmpPt.x, tmpPt.y, tmpPt.z] });
      }
    };

    const sampleRodBody = (a: Vector3, b: Vector3, radius: number, part: string, corner: number): void => {
      vDir.subVectors(b, a);
      const len = vDir.length();
      if (!Number.isFinite(len) || len < 1e-6) return;
      vMid.addVectors(a, b).multiplyScalar(0.5);
      vDir.multiplyScalar(1 / len);
      qLocal.setFromUnitVectors(AXIS_Y, vDir);
      vScl.set(radius, len, radius);
      mTmp.compose(vMid, qLocal, vScl);
      sampleGeoMatrix(cylGeo, mTmp, part, corner);
    };

    for (const c of qCorners) {
      const p = c.rocker.pivot;
      vPos.set(p.x, p.y, p.z + c.zSign * 0.019);
      vScl.set(0.0135, 0.0135, 0.0135);
      mTmp.compose(vPos, c.zSign < 0 ? flipQ : _unitQ, vScl);
      sampleGeoMatrix(dialGeo, mTmp, 'internal-dials', c.index);
    }
    for (const axle of ['front', 'rear'] as const) {
      const c = qCorners.find((k) => (axle === 'front' ? k.front : !k.front));
      if (!c) continue;
      for (const zs of [-1, 1]) {
        vPos.set(c.rocker.pivot.x, c.rocker.pivot.y, zs * 0.0162);
        vScl.set(0.0132, 0.0132, 0.0132);
        mTmp.compose(vPos, zs < 0 ? flipQ : _unitQ, vScl);
        sampleGeoMatrix(dialGeo, mTmp, 'internal-dials', c.index);
      }
    }

    for (const c of qCorners) {
      const z0 = c.zSign * 0.014;
      const z1 = c.rocker.pivot.z;
      const L = Math.abs(z1 - z0);
      const p = c.rocker.pivot;
      vPos.set(p.x, p.y, z0);
      vScl.set(0.0075, 0.0075, L);
      mTmp.compose(vPos, c.zSign > 0 ? _unitQ : flipQ, vScl);
      sampleGeoMatrix(bars.geometry, mTmp, 'internal-torsion-bar', c.index);
    }
    for (const arb of qArbs) {
      vPos.set(arb.barX, arb.barY, -arb.armZ);
      vScl.set(0.01, 0.01, arb.armZ * 2);
      mTmp.compose(vPos, _unitQ, vScl);
      sampleGeoMatrix(bars.geometry, mTmp, `internal-arb-bar:${arb.axle}`, -1);
    }

    const pDampA = new Vector3();
    const pDampB = new Vector3();
    const pArbAnchors: Vector3[] = [];
    for (const c of qCorners) {
      const rAngle = angles[c.index] ?? c.rocker.baseAngle;
      pDampA.copy(c.body.damper);
      rockerPoint(c, c.rocker.damperArm, rAngle, pDampB);
      const anchor = rockerPoint(c, c.rocker.arbArm, rAngle, new Vector3());
      pArbAnchors.push(anchor);

      vDir.subVectors(pDampB, pDampA);
      const dLen = vDir.length();
      if (Number.isFinite(dLen) && dLen > 1e-5) {
        vMid.addVectors(pDampA, pDampB).multiplyScalar(0.5);
        vDir.multiplyScalar(1 / dLen);
        qLocal.setFromUnitVectors(AXIS_Y, vDir);
        const bodyStart = -dLen * 0.5 + 0.012;
        const bodyLen = Math.min(0.215, Math.max(0.06, dLen - 0.045));
        const sealY = bodyStart + bodyLen;
        const rodStart = Math.max(bodyStart + 0.015, sealY - 0.045);
        const rodEnd = dLen * 0.5 - 0.01;
        const rodLen2 = Math.max(0.02, rodEnd - rodStart);
        const bumpY = Math.min(rodEnd - 0.012, Math.max(sealY + 0.019, rodEnd - 0.022));
        const segs: readonly [number, number, number][] = [
          [bodyStart + bodyLen * 0.5, 0.0155, bodyLen],
          [bodyStart + bodyLen * 0.24, 0.0165, Math.min(0.046, bodyLen * 0.3)],
          [bodyStart, 0.017, 0.014],
          [sealY, 0.0175, 0.016],
          [(rodStart + rodEnd) * 0.5, 0.007, rodLen2],
          [bumpY, 0.013, 0.02],
          [rodEnd, 0.011, 0.014],
        ];
        for (const [y, r, l] of segs) {
          vPos.copy(vMid).addScaledVector(vDir, y);
          vScl.set(r, l, r);
          mTmp.compose(vPos, qLocal, vScl);
          sampleGeoMatrix(cylGeo, mTmp, 'internal-damper', c.index);
        }
      }
    }

    const frontCorners = qCorners.filter((c) => c.front);
    if (frontCorners.length === 2) {
      const rackZs: number[] = [];
      let rX = 0;
      let rY = 0;
      const steerRad = steerDeg * DEG;
      const cosA = Math.cos(steerRad);
      const sinA = Math.sin(steerRad);
      for (const c of frontCorners) {
        const kpAxis = c.wheelLocal.upper.clone().sub(c.wheelLocal.lower);
        const kpLen = kpAxis.length();
        if (Number.isFinite(kpLen) && kpLen > 1e-9) kpAxis.multiplyScalar(1 / kpLen);
        else kpAxis.set(0, 1, 0);
        const base = c.wheelLocal.track.clone().sub(c.wheelLocal.lower);
        const rot = base
          .clone()
          .multiplyScalar(cosA)
          .add(kpAxis.clone().cross(base).multiplyScalar(sinA))
          .add(kpAxis.clone().multiplyScalar(kpAxis.dot(base) * (1 - cosA)))
          .add(c.wheelLocal.lower);
        const uprightCamber = c.camber - c.camberShimRad;
        const sampleQ = new Quaternion()
          .setFromAxisAngle(AXIS_X, uprightCamber)
          .premultiply(new Quaternion().setFromAxisAngle(AXIS_Y, c.toe));
        rot.applyQuaternion(sampleQ);
        const wx = c.restHubCenter.x + rot.x;
        const wy = c.restHubCenter.y + rot.y;
        const wz = c.restHubCenter.z + rot.z;
        const bt = c.body.track;
        const tieLen = c.tieRodLength;
        const dx = bt.x - wx;
        const dy = bt.y - wy;
        const inside = tieLen * tieLen - dx * dx - dy * dy;
        const safeInside = Number.isFinite(inside) && inside > 0 ? inside : 0;
        rackZs.push(wz - c.zSign * Math.sqrt(safeInside));
        rX = bt.x;
        rY = bt.y;
      }
      sampleRodBody(
        new Vector3(rX, rY, Math.min(rackZs[0]!, rackZs[1]!)),
        new Vector3(rX, rY, Math.max(rackZs[0]!, rackZs[1]!)),
        0.014,
        `internal-steering-rack@${steerDeg}deg`,
        -1,
      );
    }

    const pC = new Vector3();
    const pT = new Vector3();
    for (const arb of qArbs) {
      for (const sign of [-1, 1] as const) {
        const cIdx = sign < 0 ? arb.leftIndex : arb.rightIndex;
        const anchor = pArbAnchors[cIdx]!;
        const angle = solveArbAngle(arb, anchor.x, anchor.y, ARB_REST_ANGLE);
        pC.set(arb.barX, arb.barY, sign * arb.armZ);
        pT.set(arb.barX + arb.armLength * Math.cos(angle), arb.barY + arb.armLength * Math.sin(angle), sign * arb.armZ);
        sampleRodBody(pC, pT, 0.009, `internal-arb-arm:${arb.axle}`, cIdx);
        sampleRodBody(pT, anchor, 0.0065, `internal-arb-link:${arb.axle}`, cIdx);
      }
    }

    return out;
  };

  const assembly: SuspensionAssembly = {
    roadGroup,
    bodyGroup,
    meshes: {
      tyres,
      rims,
      rotors,
      kit,
      brakeKit,
      wishbones,
      rods,
      joints,
      bushings,
      cvBoots,
      internalKit,
      dials,
      bars: barsMesh,
      cylinders,
    },
    internalMeshes: [internalKit, dials, barsMesh, cylinders],
    get corners() {
      return corners;
    },
    get arbs() {
      return arbs;
    },
    bars,
    setGeometryTier(nextTier: GeometryTier): void {
      if (nextTier === geometryTier) return;
      geometryTier = nextTier;
      const segs = rodSegsForTier(nextTier);

      rimGeo = swapGeo(rims, rimGeo, buildRimKitGeometry(nextTier), 'geo:rim');
      rotorGeo = swapGeo(rotors, rotorGeo, buildRotorGeometry(nextTier), 'geo:rotor');
      kitGeo = swapGeo(kit, kitGeo, buildUprightMergedGeo(corners, activeSnapshot.dims, nextTier), 'geo:upright-kit');
      brakeKitGeo = swapGeo(brakeKit, brakeKitGeo, buildBrakeMergedGeo(corners, activeSnapshot.dims, nextTier), 'geo:brake-kit');
      cylGeo = swapGeo(cylinders, cylGeo, buildUnitCylinder(segs), 'geo:unit-cylinder');

      const nextWishCyl = buildUnitCylinder(segs);
      nextWishCyl.setAttribute('aForceRgba', wishboneForceAttr);
      wishboneCylGeo = swapGeo(
        wishbones,
        wishboneCylGeo,
        nextWishCyl,
        'geo:wishbone-cylinder',
        'aForceRgba',
      );

      const nextRodCyl = buildUnitCylinder(segs);
      nextRodCyl.setAttribute('aForceRgba', rodForceAttr);
      rodCylGeo = swapGeo(
        rods,
        rodCylGeo,
        nextRodCyl,
        'geo:rod-cylinder',
        'aForceRgba',
      );

      sphereGeo = swapGeo(joints, sphereGeo, buildUnitSphere(nextTier), 'geo:unit-sphere');
      bushingGeo = swapGeo(bushings, bushingGeo, buildBushingKitGeometry(nextTier), 'geo:bushing-kit');
      cvBootGeo = swapGeo(cvBoots, cvBootGeo, buildCvBootGeometry(0.11, 0.034, nextTier), 'geo:cv-boot');
      internalKitGeo = swapGeo(
        internalKit,
        internalKitGeo,
        buildInternalKitGeometry(corners, arbs, nextTier),
        'geo:internal-kit',
      );
      frontKitDelta.value.set(0, 0, 0);
      rearKitDelta.value.set(0, 0, 0);
      builtInternalKitSnapshot = cloneTrackGeometrySnapshot(activeSnapshot);
      builtUprightSnapshot = cloneTrackGeometrySnapshot(activeSnapshot);
      dialGeo = swapGeo(dials, dialGeo, buildDialGeo(nextTier), 'geo:dial');
      barsMesh.geometry = bars.setGeometryTier(nextTier);
    },
    getGeometryTier(): GeometryTier {
      return geometryTier;
    },
    setForceLayers(layers: Partial<ForceVisualizationLayers>): void {
      if (typeof layers.elasticLayer === 'boolean') elasticLayer = layers.elasticLayer;
      if (typeof layers.linkageLayer === 'boolean') linkageLayer = layers.linkageLayer;
      syncLayerMaterialState();
    },
    getForceLayers(): ForceVisualizationLayers {
      return { elasticLayer, linkageLayer };
    },
    setBodyOpaque(opaque: boolean): void {
      opaqueBody = Boolean(opaque);
      syncLayerMaterialState();
    },
    getBodyOpaque(): boolean {
      return opaqueBody;
    },
    setWheelsOpaque(opaque: boolean): void {
      opaqueWheels = Boolean(opaque);
      syncWheelOpacityState();
    },
    getWheelsOpaque(): boolean {
      return opaqueWheels;
    },
    getLinkageForces(): readonly CornerLinkageForces[] {
      return linkageSolver.results;
    },
    setCompoundColor(hex: number): void {
      compound.value.setHex(hex);
    },
    setTrackGeometry(snapshot: TrackGeometrySnapshot): void {
      setTrackGeometryInternal(snapshot);
    },
    getTrackGeometry(): TrackGeometrySnapshot {
      return cloneTrackGeometrySnapshot(activeSnapshot);
    },
    updateDims(nextDims: CompiledChassisDimsV1 | ChassisDimsLike): void {
      setTrackGeometryInternal(translateTrackGeometrySnapshotForDims(activeSnapshot, nextDims));
    },
    applyView(view: SuspensionView): void {
      if (typeof view.opaqueBody === 'boolean') {
        opaqueBody = view.opaqueBody;
      }
      if (typeof view.opaqueWheels === 'boolean') {
        opaqueWheels = view.opaqueWheels;
      }
      if (typeof view.elasticLayer === 'boolean') {
        elasticLayer = view.elasticLayer;
      }
      if (typeof view.linkageLayer === 'boolean') {
        linkageLayer = view.linkageLayer;
      }
      syncLayerMaterialState();
      syncWheelOpacityState();
      tyres.visible = view.showTires;
      rims.visible = view.showTires;
    },
    applyFrame,
    getInternalSamplePoints,
    getAllInternalGeometrySamplePoints,
    evaluateArbKinematics,
    getHardpointsBody(target?: SuspensionQueryTarget) {
      const snap = resolveQuerySnapshot(target);
      const qCorners = cornersFromTrackGeometry(snap);
      return qCorners.map((c) => {
        const pushTip = rockerPoint(c, c.rocker.pushArm, c.rocker.baseAngle, new Vector3());
        const damperTip = rockerPoint(c, c.rocker.damperArm, c.rocker.baseAngle, new Vector3());
        return {
          corner: c.key,
          rocker: c.rocker.pivot.clone(),
          damper: c.body.damper.clone(),
          pushTip,
          damperTip,
        };
      });
    },
    getMechanicsPoints(target?: SuspensionQueryTarget) {
      const snap = resolveQuerySnapshot(target);
      const front = snap.corners[0];
      const rear = snap.corners[2];
      const frontCart = snap.cartridges[0];
      const rearCart = snap.cartridges[1];
      return {
        steeringPoint: [front.tieRodInner[0], front.tieRodInner[1] + 0.06, 0],
        diffPoint: [rear.diffInner[0], rear.diffInner[1] + 0.09, 0],
        arbFront: [frontCart.arbBarCenter[0], frontCart.arbBarCenter[1] + 0.055, 0],
        arbRear: [rearCart.arbBarCenter[0], rearCart.arbBarCenter[1] + 0.055, 0],
        frontAxleX: snap.dims.frontAxleX,
        rearAxleX: snap.dims.rearAxleX,
        frontCartridge: [frontCart.boxCenter[0], frontCart.boxCenter[1], frontCart.boxCenter[2]],
        rearCartridge: [rearCart.boxCenter[0], rearCart.boxCenter[1], rearCart.boxCenter[2]],
      };
    },
    getRotorGeometryRadius: () => rotorR,
    dispose(): void {
      for (const mesh of [...roadMeshes, internalKit, dials, barsMesh, cylinders]) {
        mesh.removeFromParent();
        mesh.dispose?.();
      }
      bars.dispose();
      for (const r of owned) {
        if (lifecycle) lifecycle.disposeResource(r);
        else r.dispose?.();
      }
      owned.clear();
    },
  };
  void wheelMeshes;
  void TYRE_BAND;
  void rackShift;
  return assembly;
}
