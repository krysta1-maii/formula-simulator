/**
 * suspension.ts — R3-2 suspension / wheel / mechanical assembly.
 *
 * Hardpoints are ported from src/js/03-suspension.js `buildCornerData` at the REFERENCE wheelbase and shifted by
 * dFront / dRear at update time (pure translation of body-frame hardpoints), so a wheelbase change never rebuilds
 * a mesh. All symmetric / repeated mechanical parts are consolidated into InstancedMesh draws:
 *
 *   exposed (always visible)           : wishbones(carbon rods) · metal rods + halfshafts · joints · skin bushings   = 4
 *   wheels (per-wheel instance matrix)  : tyres(+sidewall labels) · rims(+lips+nuts) · rotors(brake-glow hook) · kit = 4
 *   internal / x-ray only (body frame)  : internalKit(rockers+clamps+...) · dials · torsion+ARB bars · cylinders  = 4
 *
 * Instance matrices are written on the CPU every frame (cheap, no vertex data); vertex buffers are never touched.
 */
import {
  Color,
  DynamicDrawUsage,
  Group,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  Mesh,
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
import { CORE_FRAME_OFFSETS, FRAME_EXTENSION_OFFSETS } from '@fs01/protocol';
import type { GeometryTier, SpecV3, TrackSetupRenderSnapshot } from '@fs01/protocol';
import type { ForceVisualizationLayers, LifecycleTrackerLike } from './types';
import { REF_DIMS, type BodyDeformUniforms } from './shaders/bodyDeform';
import { cloneNodeMaterialWithPbr } from './materials';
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
  mergeParts,
  type PartSpec,
} from './carGeometry';

const DEG = Math.PI / 180;
const AXIS_X = new Vector3(1, 0, 0);
const AXIS_Y = new Vector3(0, 1, 0);

const at = (arr: ArrayLike<number>, i: number): number => arr[i] ?? 0;

/* ------------------------------------------------------------------------------------------ */
/* Hardpoints                                                                                  */
/* ------------------------------------------------------------------------------------------ */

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
  readonly camber: number;
}

const V = (x: number, y: number, z: number): Vector3 => new Vector3(x, y, z);

/** Port of `buildCornerData(model)` for the reference wheelbase (wheel.x = ±1.70 m). */
export function buildRefCorners(): CornerHardpoints[] {
  const wheels = [
    { key: 'FL', x: REF_DIMS.xF, front: true, zSign: -1 },
    { key: 'FR', x: REF_DIMS.xF, front: true, zSign: 1 },
    { key: 'RL', x: REF_DIMS.xR, front: false, zSign: -1 },
    { key: 'RR', x: REF_DIMS.xR, front: false, zSign: 1 },
  ] as const;
  return wheels.map((wheel, index) => {
    const { front, zSign } = wheel;
    const x = wheel.x;
    const body = {
      lowerFront: front ? V(x + 0.24, 0.266, zSign * 0.106) : V(x + 0.26, 0.18, zSign * 0.104),
      lowerRear: front ? V(x - 0.3, 0.274, zSign * 0.132) : V(x - 0.015, 0.205, zSign * 0.088),
      upperFront: front ? V(x + 0.1, 0.386, zSign * 0.12) : V(x + 0.2, 0.348, zSign * 0.102),
      upperRear: front ? V(x - 0.32, 0.362, zSign * 0.156) : V(x - 0.18, 0.362, zSign * 0.084),
      track: front ? V(x - 0.12, 0.318, zSign * 0.092) : V(x + 0.06, 0.262, zSign * 0.102),
      rocker: front ? V(x - 0.275, 0.425, zSign * 0.112) : V(x + 0.24, 0.22, zSign * 0.072),
      damper: front ? V(x - 0.66, 0.305, zSign * 0.088) : V(x + 0.52, 0.36, zSign * 0.042),
      diff: V(x + 0.06, 0.275, zSign * 0.098),
    };
    const wheelLocal = {
      lower: V(0.015, -0.215, -zSign * 0.105),
      upper: V(-0.01, 0.215, -zSign * 0.105),
      track: front ? V(-0.102, -0.0105, -zSign * 0.105) : V(0.065, -0.0505, -zSign * 0.105),
      push: front ? V(0.02, -0.175, -zSign * 0.097) : V(0.0, 0.212, -zSign * 0.08),
      drive: V(0.0, 0.0, -zSign * 0.06),
    };
    const rocker = {
      pivot: body.rocker.clone(),
      pushArm: front ? V(-0.016, -0.023, 0) : V(-0.0268, -0.0085, 0),
      damperArm: front ? V(0.0, -0.125, 0) : V(-0.09, 0.026, 0),
      arbArm: front ? V(-0.034, 0.02, 0) : V(0.036, 0.018, 0),
      baseAngle: 0,
      gain: front ? 9.7 : 9.8,
    };
    return {
      key: wheel.key,
      index,
      front,
      zSign,
      body,
      wheelLocal,
      rocker,
      camber: -zSign * (front ? 1.15 : 0.8) * DEG,
    } as CornerHardpoints;
  });
}

const ARB_LAYOUT = {
  front: { xOffset: 0.09, yOffset: -0.016, armLength: 0.105, armInset: 0.036 },
  rear: { xOffset: 0.185, yOffset: 0.006, armLength: 0.135, armInset: 0.022 },
} as const;
const ARB_REST_ANGLE = Math.PI + 0.15;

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

function rockerPoint(corner: CornerHardpoints, arm: Vector3, angle: number, out: Vector3): Vector3 {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return out.set(
    corner.rocker.pivot.x + arm.x * c - arm.y * s,
    corner.rocker.pivot.y + arm.x * s + arm.y * c,
    corner.rocker.pivot.z + arm.z,
  );
}

export function buildArbRefs(corners: readonly CornerHardpoints[]): ArbRef[] {
  const out: ArbRef[] = [];
  const tmp = new Vector3();
  for (const axle of ['front', 'rear'] as const) {
    const left = corners.find((c) => (axle === 'front' ? c.front : !c.front) && c.zSign < 0);
    const right = corners.find((c) => (axle === 'front' ? c.front : !c.front) && c.zSign > 0);
    if (!left || !right) continue;
    const layout = ARB_LAYOUT[axle];
    const zEnd = Math.abs(left.rocker.pivot.z);
    const armZ = Math.max(0.035, zEnd - layout.armInset);
    const linkZSpan = zEnd - armZ;
    const barX = left.rocker.pivot.x + layout.xOffset;
    const barY = left.rocker.pivot.y + layout.yOffset;
    const anchorRest = rockerPoint(left, left.rocker.arbArm, left.rocker.baseAngle, tmp);
    const tipRestX = barX + layout.armLength * Math.cos(ARB_REST_ANGLE);
    const tipRestY = barY + layout.armLength * Math.sin(ARB_REST_ANGLE);
    const linkLength = Math.hypot(tipRestX - anchorRest.x, tipRestY - anchorRest.y, linkZSpan);
    const planar = Math.sqrt(Math.max(1e-8, linkLength * linkLength - linkZSpan * linkZSpan));
    out.push({
      axle,
      barX,
      barY,
      armZ,
      armLength: layout.armLength,
      planarLinkLength: planar,
      linkZSpan,
      leftIndex: left.index,
      rightIndex: right.index,
    });
  }
  return out;
}

const shortestDelta = (a: number, b: number): number => Math.atan2(Math.sin(a - b), Math.cos(a - b));

/** Planar 4-bar closure for the ARB arm (port of `solveArbAngle`). */
export function solveArbAngle(arb: ArbRef, anchorX: number, anchorY: number, prevAngle: number): number {
  const dx = anchorX - arb.barX;
  const dy = anchorY - arb.barY;
  const d = Math.hypot(dx, dy);
  const L = arb.armLength;
  const r = arb.planarLinkLength;
  if (d > 1e-6 && d <= L + r - 1e-6 && d >= Math.abs(L - r) + 1e-6) {
    const a = (L * L - r * r + d * d) / (2 * d);
    const h = Math.sqrt(Math.max(0, L * L - a * a));
    const ux = dx / d;
    const uy = dy / d;
    const c1 = Math.atan2(a * uy + h * ux, a * ux - h * uy);
    const c2 = Math.atan2(a * uy - h * ux, a * ux + h * uy);
    return Math.abs(shortestDelta(c1, prevAngle)) <= Math.abs(shortestDelta(c2, prevAngle)) ? c1 : c2;
  }
  return Math.atan2(dy, dx);
}

/* ------------------------------------------------------------------------------------------ */
/* Internal kit (xray-only, body frame, REF coordinates)                                       */
/* ------------------------------------------------------------------------------------------ */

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

/** Build the single merged internal kit (rockers rotate in the shader via aCorner/aRot/aPivot). */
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
    // Rocker plate + eye rings + hub collars (rotate with the rocker angle).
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
    // Static axle / collar / damper mount.
    const axle = new CylinderGeometry(0.0075, 0.0075, 0.025, hi ? 48 : 12);
    axle.rotateX(Math.PI / 2);
    addPart(axle, M(p.x, p.y, p.z + zs * 0.0065), ti, zone, c.index, 0, null);
    const dm = c.body.damper;
    const dBoss = new CylinderGeometry(0.013, 0.013, 0.036, cylSegs);
    dBoss.rotateX(Math.PI / 2);
    addPart(dBoss, M(dm.x, dm.y, dm.z), dark, zone, c.index, 0, null);
    // Vernier zero pin (static) and live needle (rotates by torsion twist).
    const dialZ = c.rocker.pivot.z + zs * 0.019;
    addPart(new BoxGeometry(0.0018, 0.0046, 0.0014), M(p.x, p.y + 0.0108, dialZ + zs * 0.0008), 0x24e0f0, zone, c.index, 0, null);
    addPart(new BoxGeometry(0.0018, 0.011, 0.0016), M(p.x, p.y + 0.0062, dialZ + zs * 0.0012), 0xff4824, zone, c.index, 2, new Vector3(p.x, p.y, p.z));
  }
  // Torsion clamps (per axle, centered on the car axis) — CNC beveled block & hex nuts in highPoly.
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
  // ARB bearings.
  for (const arb of arbs) {
    const zone: 0 | 1 = arb.axle === 'front' ? 0 : 1;
    for (const s of [-1, 1]) {
      const b = new CylinderGeometry(0.016, 0.016, 0.022, cylSegs);
      b.rotateX(Math.PI / 2);
      addPart(b, M(arb.barX, arb.barY, s * arb.armZ * 0.58), dark, zone);
    }
  }
  // Steering: CNC beveled pinion housing, 48-seg column, beveled rack saddles (front); differential casing + cover + ribs (rear).
  const front = corners.find((k) => k.front);
  if (front) {
    const rackX = front.body.track.x;
    const rackY = front.body.track.y;
    const rackHalf = Math.abs(front.body.track.z);
    addPart(boxOrChamfer(0.058, 0.046, 0.058, 0.0045), M(rackX, rackY + 0.03, 0), dark, 0);
    const col = new CylinderGeometry(0.012, 0.012, 1, hi ? 48 : 10);
    const a = V(REF_DIMS.xF - 1.24, 0.46, 0);
    const b = V(rackX, rackY + 0.044, 0);
    const dir = b.clone().sub(a);
    const len = dir.length();
    const q = new Quaternion().setFromUnitVectors(AXIS_Y, dir.clone().normalize());
    col.applyMatrix4(new Matrix4().compose(a.clone().lerp(b, 0.5), q, V(1, len, 1)));
    addPart(col, new Matrix4(), dark, 0);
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

/* ------------------------------------------------------------------------------------------ */
/* Instanced mesh helper                                                                       */
/* ------------------------------------------------------------------------------------------ */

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
  if (len < 1e-6) {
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

/* ------------------------------------------------------------------------------------------ */
/* Assembly                                                                                    */
/* ------------------------------------------------------------------------------------------ */

export interface SuspensionOptions {
  readonly textures: Partial<Record<string, any>>;
  readonly materials?: any | null;
  readonly lifecycle?: LifecycleTrackerLike | null;
  readonly uniforms: BodyDeformUniforms;
  readonly envNode?: any;
  readonly spec: SpecV3;
  readonly geometryTier?: GeometryTier;
}

export interface SuspensionView {
  readonly xray: boolean;
  readonly showTires: boolean;
  readonly elasticLayer?: boolean;
  readonly linkageLayer?: boolean;
  readonly opaqueBody?: boolean;
}

export interface SuspensionAssembly {
  /** Road-frame group (children placed with road-frame instance matrices). */
  readonly roadGroup: Group;
  /** Body-frame group (parent must be the `bodyPivot`). */
  readonly bodyGroup: Group;
  readonly meshes: {
    readonly tyres: InstancedMesh;
    readonly rims: InstancedMesh;
    readonly rotors: InstancedMesh;
    readonly kit: InstancedMesh;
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
  getLinkageForces(): readonly CornerLinkageForces[];
  setCompoundColor(hex: number): void;
  updateDims(spec: SpecV3): void;
  applyView(view: SuspensionView): void;
  applyFrame(
    core: Float64Array,
    ext: Float64Array,
    bodyMatrix: Matrix4,
    setup?: Partial<TrackSetupRenderSnapshot> | null,
  ): void;
  getInternalSamplePoints(spec: SpecV3, rockerAngles?: readonly number[]): Float32Array;
  getAllInternalGeometrySamplePoints(
    spec: SpecV3,
    opts?: { rockerAngles?: readonly number[]; steerDeg?: number; stride?: number },
  ): InternalSamplePoint[];
  evaluateArbKinematics(spec: SpecV3, rockerAngles?: readonly number[]): ArbLinkKinematics[];
  getHardpointsBody(spec: SpecV3): { rocker: Vector3; damper: Vector3; pushTip: Vector3; damperTip: Vector3; corner: string }[];
  getMechanicsPoints(spec: SpecV3): {
    steeringPoint: [number, number, number];
    diffPoint: [number, number, number];
    arbFront: [number, number, number];
    arbRear: [number, number, number];
  };
  getRotorGeometryRadius(): number;
  dispose(): void;
}

const COMPOUND_COLORS: Record<string, number> = { C1: 0xf2f2f2, C3: 0xf5d547, C5: 0xe53325, Inter: 0x3cb44b };
export function compoundColorHex(compound: string): number {
  return COMPOUND_COLORS[compound] ?? COMPOUND_COLORS.C3!;
}

export function createSuspensionAssembly(opts: SuspensionOptions): SuspensionAssembly {
  const { textures, materials, lifecycle, uniforms } = opts;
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
  const linkageSolver = new LinkageForceSolver();
  const linkageMixUniform = uniform(0.0);

  const corners = buildRefCorners();
  const arbs = buildArbRefs(corners);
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

  // ---- materials (pbr library when present, fallback otherwise) ------------------------------------------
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

  // Dedicated NodeMaterials for wishbones & rods reusing their InstancedMeshes for Layer 2
  // 6-rod compression-red / tension-blue coloring (strictly opaque; never faded by Layer 1).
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

  const compound = uniform(new Color(COMPOUND_COLORS.C3));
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

  // Independent upright geometry per corner (FL=0, FR=1, RL=2, RR=3) selected per instance in 1 draw call.
  const cornerIdxArr = uniformArray([0, 1, 2, 3], 'float');
  const kitMaterial = (() => {
    const m = new MeshStandardNodeMaterial({ metalness: 0.45, roughness: 0.42, vertexColors: true });
    const cornerAttr = attribute('aCorner', 'float');
    m.positionNode = Fn(() => select(cornerAttr.sub(cornerIdxArr.element(instanceIndex)).abs().lessThan(0.5), positionLocal, vec3(0, 0, 0)))();
    if (envNode) m.envNode = envNode;
    return own(m, 'mat:kit');
  })();

  // ---- geometries (tier-aware: standard vs highPoly 48-64 seg + CNC chamfers) ---------------------------
  const buildUprightMergedGeo = (tier: GeometryTier): BufferGeometry => {
    const cornerKitGeos = corners.map((c) => buildUprightKitGeometry(c.zSign, c.wheelLocal, tier));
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
  const buildDialGeo = (tier: GeometryTier): BufferGeometry => {
    const g = new CircleGeometry(1, tier === 'highPoly' ? 64 : 28);
    const t = g.getAttribute('uv');
    // vernierDial.ktx2 top-left: procedural bottom-up circle uvs -> v' = 1 - v (contract §12.1).
    for (let i = 0; i < t.count; i += 1) t.setXY(i, t.getX(i), 1 - t.getY(i));
    return g;
  };

  // Preallocated per-instance RGBA buffers for Layer 2 linkage compression/tension coloring (0 extra meshes)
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
  let kitGeo = own(buildUprightMergedGeo(geometryTier), 'geo:upright-kit');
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

  // ---- internal-kit shader (rockers rotate about their pivot; needles by torsion twist) -----------------
  const rockerAngles = uniformArray([0, 0, 0, 0], 'float');
  const twistRad = uniformArray([0, 0, 0, 0], 'float');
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
    const shift = select(zone.equal(0), uniforms.tslFull.dFront, uniforms.tslFull.dRear);
    m.positionNode = Fn(() => {
      const rel = positionGeometry.sub(pivot);
      const rotated = vec3(c.mul(rel.x).sub(s.mul(rel.y)), s.mul(rel.x).add(c.mul(rel.y)), rel.z);
      const n = normalGeometry;
      normalLocal.assign(vec3(c.mul(n.x).sub(s.mul(n.y)), s.mul(n.x).add(c.mul(n.y)), n.z));
      return pivot.add(rotated).add(vec3(shift, 0, 0));
    })();
    m.colorNode = color;
    if (envNode) m.envNode = envNode;
    return own(m, 'mat:internal-kit');
  })();

  // ---- bars (torsion + ARB shader) ----------------------------------------------------------------------
  const bars = createTorsionBarShader({
    stripeTexture: textures.torsionStripe,
    senseSigns: [-1, 1, -1, 1, 1, 1],
    spec: opts.spec,
    geometryTier,
    lifecycle: lifecycle ?? null,
  });
  if (envNode) (bars.material as any).envNode = envNode;

  // ---- meshes -------------------------------------------------------------------------------------------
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

  // color tweaks for instanced cylinders (instanceColor multiplies the material color)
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

  const wheelMeshes = [tyres, rims, rotors, kit];
  const roadMeshes = [tyres, rims, rotors, kit, wishbones, rods, joints, bushings, cvBoots];
  for (const mesh of roadMeshes) roadGroup.add(mesh);
  internalRoad.add(cylinders);
  internalGroup.add(internalKit, dials, barsMesh);
  internalGroup.visible = false;
  internalRoad.visible = false;

  // ---- dynamic state & preallocated scratch (zero per-frame heap allocations) ----------------------------
  let spec: SpecV3 = opts.spec;
  let lastSetup: Partial<TrackSetupRenderSnapshot> | null = null;
  let lastDryMass = Number.NaN;
  let lastTf = Number.NaN;
  let lastTr = Number.NaN;
  let lastFuelMass = Number.NaN;
  let lastFrontWeightPct = Number.NaN;
  let lastCgLateral = Number.NaN;
  let lastArbFront = Number.NaN;
  let lastArbRear = Number.NaN;
  let hasLiveFrame = false;

  const syncBarReferenceParams = (s: SpecV3, setup?: Partial<TrackSetupRenderSnapshot> | null): void => {
    const dm = s.dryMass;
    const tf = s.trackFront;
    const tr = s.trackRear;
    const fm = setup?.fuelMass ?? 0;
    const fw = setup?.frontWeightPct ?? 45.5;
    const cgl = setup?.cgLateral ?? 0;
    const af = setup?.arbFront ?? 60;
    const ar = setup?.arbRear ?? 60;
    if (
      dm !== lastDryMass ||
      tf !== lastTf ||
      tr !== lastTr ||
      fm !== lastFuelMass ||
      fw !== lastFrontWeightPct ||
      cgl !== lastCgLateral ||
      af !== lastArbFront ||
      ar !== lastArbRear
    ) {
      lastDryMass = dm;
      lastTf = tf;
      lastTr = tr;
      lastFuelMass = fm;
      lastFrontWeightPct = fw;
      lastCgLateral = cgl;
      lastArbFront = af;
      lastArbRear = ar;
      bars.updateReferenceParams(s, setup);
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
  const designQ = new Quaternion();
  const designT0 = new Vector3();
  const designBT = new Vector3();

  const bodyPoint = (corner: CornerHardpoints, p: Vector3, out: Vector3): Vector3 => {
    const shift = corner.front ? uniforms.values.dFront : uniforms.values.dRear;
    return out.set(p.x + shift, p.y, p.z);
  };

  const bodyStaticDirty = { v: true };
  const writeBodyStatic = (): void => {
    const dFront = uniforms.values.dFront;
    const dRear = uniforms.values.dRear;
    // torsion bars (instances 0..3): from clamp end z0 = zSign*0.014 to rocker z1; local z in [0,1].
    for (const c of corners) {
      const sh = c.front ? dFront : dRear;
      const z0 = c.zSign * 0.014;
      const z1 = c.rocker.pivot.z;
      const L = Math.abs(z1 - z0);
      const p = c.rocker.pivot;
      staticPos.set(p.x + sh, p.y, z0);
      staticScale.set(0.0075, 0.0075, L);
      staticMat.compose(staticPos, c.zSign > 0 ? _unitQ : flipQ, staticScale);
      barsMesh.setMatrixAt(c.index, staticMat);
    }
    arbs.forEach((arb, k) => {
      const sh = arb.axle === 'front' ? dFront : dRear;
      staticPos.set(arb.barX + sh, arb.barY, -arb.armZ);
      staticScale.set(0.01, 0.01, arb.armZ * 2);
      staticMat.compose(staticPos, _unitQ, staticScale);
      barsMesh.setMatrixAt(TORSION_BAR_COUNT + k, staticMat);
    });
    barsMesh.instanceMatrix.needsUpdate = true;
    // dials: 4 hub dials (outboard of rocker) + 4 clamp end-face dials.
    let di = 0;
    for (const c of corners) {
      const sh = c.front ? dFront : dRear;
      const p = c.rocker.pivot;
      const dz = p.z + c.zSign * 0.019;
      staticPos.set(p.x + sh, p.y, dz);
      staticScale.set(0.0135, 0.0135, 0.0135);
      staticMat.compose(staticPos, c.zSign < 0 ? flipQ : _unitQ, staticScale);
      dials.setMatrixAt(di, staticMat);
      di += 1;
    }
    for (const axle of ['front', 'rear'] as const) {
      const c = corners.find((k) => (axle === 'front' ? k.front : !k.front));
      if (!c) continue;
      const sh = c.front ? dFront : dRear;
      for (const zs of [-1, 1]) {
        staticPos.set(c.rocker.pivot.x + sh, c.rocker.pivot.y, zs * 0.0162);
        staticScale.set(0.0132, 0.0132, 0.0132);
        staticMat.compose(staticPos, zs < 0 ? flipQ : _unitQ, staticScale);
        dials.setMatrixAt(di, staticMat);
        di += 1;
      }
    }
    dials.instanceMatrix.needsUpdate = true;
    bodyStaticDirty.v = false;
  };

  const recomputeDesign = (): void => {
    const tf = spec.trackFront;
    const tr = spec.trackRear;
    const R = spec.wheelRadius;
    for (const c of corners) {
      const sh = c.front ? uniforms.values.dFront : uniforms.values.dRear;
      const wx = (c.front ? 1 : -1) * (spec.wheelbase / 2);
      const wz = c.zSign * 0.5 * (c.front ? tf : tr);
      designQ.setFromAxisAngle(AXIS_X, c.camber);
      designT0.copy(c.wheelLocal.track).applyQuaternion(designQ);
      designT0.x += wx;
      designT0.y += R;
      designT0.z += wz;
      designBT.set(c.body.track.x + sh, c.body.track.y, c.body.track.z);
      tieLen0[c.index] = designT0.distanceTo(designBT);
    }
  };

  // ---- per-frame scratch (zero heap allocations in applyFrame) -------------------------------------------
  const wheelM = new Matrix4();
  const wheelQ = new Quaternion();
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

  const bodyPointRoad = (corner: CornerHardpoints, p: Vector3, bodyM: Matrix4, out: Vector3): Vector3 =>
    bodyPoint(corner, p, out).applyMatrix4(bodyM);
  const wheelPointRoad = (p: Vector3, out: Vector3): Vector3 => out.copy(p).applyMatrix4(wheelM);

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
        // Damper cylinder body (base+0): cool cyan in rebound (<0), warm amber in bump (>0)
        const dHex = dampStress < 0.05 ? 0x343b44 : dampForceN >= 0 ? 0xffa428 : 0x24d8f0;
        cylColor(base + 0, dHex);
        // Bump stop elastomer (base+5): glows crimson-orange when engaged
        cylColor(base + 5, bumpStress > 0.04 ? 0xff2e1a : 0xff7a2a);
      } else {
        cylColor(base + 0, 0x343b44);
        cylColor(base + 5, 0xff7a2a);
      }
    }
    (cylinders.instanceColor as InstancedBufferAttribute).needsUpdate = true;
  };

  const syncLayerMaterialState = (): void => {
    const showInternal = elasticLayer || !opaqueBody;
    internalGroup.visible = showInternal;
    internalRoad.visible = showInternal;

    // Layer 1 (elastic & damping storage layer) toggles thermal stress coloring on internal
    // torsion bars, ARBs, hydraulic dampers, and bump stops without affecting the opacity or
    // visibility of outer suspension wishbones, push/pull rods, tie rods, or halfshafts.
    bars.setThermalEnabled(elasticLayer);
    syncDamperStressColors();

    // Layer 2 (6-rod linkage forces) colors outer wishbones & rods red (compression) / blue (tension).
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
    syncBarReferenceParams(spec, lastSetup);
    const R = spec.wheelRadius;
    const sR = R / REF_WHEEL.R;
    const bodyShiftF = uniforms.values.dFront;
    const bodyShiftR = uniforms.values.dRear;
    bodyM.decompose(posV, bodyQuat, scaleV);
    invBody.copy(bodyM).invert();
    let wishIdx = 0;
    let rodIdx = 0;
    let jointIdx = 0;
    let bushIdx = 0;
    let rackN = 0;
    let rackX = 0;
    let rackY = 0;

    for (const c of corners) {
      const i = c.index;
      wheelP.set(at(core, frameOffsets.wheelPos + i * 3), at(core, frameOffsets.wheelPos + i * 3 + 1), at(core, frameOffsets.wheelPos + i * 3 + 2));
      // frame order [w,x,y,z] -> three (x,y,z,w)
      wheelQ.set(
        at(core, frameOffsets.wheelQuat + i * 4 + 1),
        at(core, frameOffsets.wheelQuat + i * 4 + 2),
        at(core, frameOffsets.wheelQuat + i * 4 + 3),
        at(core, frameOffsets.wheelQuat + i * 4),
      );
      if (wheelQ.lengthSq() < 1e-12) wheelQ.identity();
      wheelQ.normalize();
      wheelM.compose(wheelP, wheelQ, unitScale);
      const width = c.front ? spec.tireWidthF : spec.tireWidthR;
      const halfW = width * 0.5;
      const spin = -at(core, frameOffsets.wheelAngle + i);
      spinQ.setFromAxisAngle(zAxis, spin);
      wheelSpinQ.copy(wheelQ).multiply(spinQ);

      // tyres: unit geometry scaled (R, R, halfW).
      mat.compose(wheelP, wheelSpinQ, scaleV.set(R, R, halfW));
      tyres.setMatrixAt(i, mat);
      // rims: uniform xy scale, fixed axial profile scaled by width ratio; left wheels rotate pi about Y.
      if (c.zSign < 0) rimQ.copy(wheelSpinQ).multiply(flipQ);
      else rimQ.copy(wheelSpinQ);
      mat.compose(wheelP, rimQ, scaleV.set(sR, sR, halfW / REF_WHEEL.halfWRear));
      rims.setMatrixAt(i, mat);
      // rotors (+ bell hat): z offset -zSign * width * 0.20.
      nutShift.set(0, 0, -c.zSign * width * 0.2).applyQuaternion(wheelSpinQ);
      mat.compose(posV.copy(wheelP).add(nutShift), wheelSpinQ, scaleV.set(sR, sR, 1));
      rotors.setMatrixAt(i, mat);
      // upright kit (non-spinning).
      nutShift.set(0, 0, -c.zSign * (width - 0.3) * 0.3).applyQuaternion(wheelQ);
      mat.compose(posV.copy(wheelP).add(nutShift), wheelQ, scaleV.set(sR, sR, 1));
      kit.setMatrixAt(i, mat);

      // ---- links --------------------------------------------------------------------------------------
      const rAngle = at(core, frameOffsets.rocker + i);
      const sh = c.front ? bodyShiftF : bodyShiftR;
      const wishR = c.front ? 0.016 : 0.018;
      wheelPointRoad(c.wheelLocal.lower, lowerW);
      wheelPointRoad(c.wheelLocal.upper, upperW);
      wheelPointRoad(c.wheelLocal.track, trackW);
      wheelPointRoad(c.wheelLocal.push, pushW);
      bodyPointRoad(c, c.body.lowerFront, bodyM, lowerF);
      bodyPointRoad(c, c.body.lowerRear, bodyM, lowerRr);
      bodyPointRoad(c, c.body.upperFront, bodyM, upperF);
      bodyPointRoad(c, c.body.upperRear, bodyM, upperRr);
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

      // rocker tips (body frame -> road)
      const pushTipBody = rockerPoint(c, c.rocker.pushArm, rAngle, tipPush[i]!);
      const damperTipBody = rockerPoint(c, c.rocker.damperArm, rAngle, tipDamp[i]!);
      const arbTipBody = rockerPoint(c, c.rocker.arbArm, rAngle, tipArb[i]!);
      pushTipBody.x += sh;
      damperTipBody.x += sh;
      arbTipBody.x += sh;
      pushTipRoad.copy(pushTipBody).applyMatrix4(bodyM);
      damperTipRoad.copy(damperTipBody).applyMatrix4(bodyM);

      // tie rod: inner point slides along the rack axis; solve rack shift from the wheel-side joint.
      bodyPoint(c, c.body.track, trackInnerBase);
      wBody.copy(trackW).applyMatrix4(invBody);
      if (c.front) {
        const dx = trackInnerBase.x - wBody.x;
        const dy = trackInnerBase.y - wBody.y;
        const inside = Math.max(0, tieLen0[i]! * tieLen0[i]! - dx * dx - dy * dy);
        const innerZ = wBody.z - c.zSign * Math.sqrt(inside);
        rackInner[rackN]!.set(trackInnerBase.x, trackInnerBase.y, innerZ);
        rackN += 1;
        rackX = trackInnerBase.x;
        rackY = trackInnerBase.y;
      }
      if (c.front) {
        tieInnerRoad.set(trackInnerBase.x, trackInnerBase.y, rackInner[rackN - 1]!.z).applyMatrix4(bodyM);
      } else {
        tieInnerRoad.copy(trackInnerBase).applyMatrix4(bodyM);
      }
      setRod(rods, rodIdx++, tieInnerRoad, trackW, c.front ? 0.013 : 0.012);
      setRod(rods, rodIdx++, pushW, pushTipRoad, c.front ? 0.013 : 0.014);
      setSphere(joints, jointIdx++, tieInnerRoad, 0.014);
      setSphere(joints, jointIdx++, trackW, 0.014);
      setSphere(joints, jointIdx++, pushW, 0.014);
      setSphere(joints, jointIdx++, pushTipRoad, 0.014);

      // Layer 2: 6x6 Plücker spatial screw static equilibrium for this corner's 6-rod linkage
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
      // Reuse wishbones (4 per corner: lowerFront, lowerRear, upperFront, upperRear)
      // and rods (2 per corner: tieRod, pushRod) InstancedMesh attributes directly.
      const wBase = c.index * 4;
      encodeLinkageForceColor(cornerLinkage.axialForcesN[0]!, wishboneForceData, (wBase + 0) * 4);
      encodeLinkageForceColor(cornerLinkage.axialForcesN[1]!, wishboneForceData, (wBase + 1) * 4);
      encodeLinkageForceColor(cornerLinkage.axialForcesN[2]!, wishboneForceData, (wBase + 2) * 4);
      encodeLinkageForceColor(cornerLinkage.axialForcesN[3]!, wishboneForceData, (wBase + 3) * 4);
      const rBase = c.index * 2;
      encodeLinkageForceColor(cornerLinkage.axialForcesN[5]!, rodForceData, (rBase + 0) * 4); // tieRod
      encodeLinkageForceColor(cornerLinkage.axialForcesN[4]!, rodForceData, (rBase + 1) * 4); // pushRod

      // skin bushing along the push/pull rod (analytic placement; no ray probing).
      rodAxis.subVectors(pushTipRoad, pushW);
      const rodLen = rodAxis.length();
      if (rodLen > 1e-6) {
        rodAxis.multiplyScalar(1 / rodLen);
        placeV.copy(pushTipRoad).addScaledVector(rodAxis, -0.32 * rodLen);
        negAxis.copy(rodAxis).negate();
        qTmp.setFromUnitVectors(zAxis, negAxis);
        const sc = c.front ? 0.865 : 1;
        mat.compose(placeV, qTmp, scaleV.set(sc, sc, 1));
        bushings.setMatrixAt(bushIdx++, mat);
      }

      // rear halfshaft + inner/outer rubber CV boots: diff (body) -> wheel drive point.
      if (!c.front) {
        bodyPointRoad(c, c.body.diff, bodyM, diffRoad);
        wheelPointRoad(c.wheelLocal.drive, driveW);
        const k = i - 2;
        _dir.subVectors(driveW, diffRoad);
        const len = _dir.length();
        if (len > 0.22) {
          _dir.multiplyScalar(1 / len);
          shaftStart.copy(diffRoad).addScaledVector(_dir, 0.11);
          shaftEnd.copy(driveW).addScaledVector(_dir, -0.11);
          setRod(rods, 8 + k, shaftStart, shaftEnd, 0.016);
          // Restore inner & outer rubber CV boots bridging CV joints and shortened halfshaft.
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

      // ---- damper (telescoping hydraulic): body.damper -> damper tip --------------------------------------
      bodyPoint(c, c.body.damper, dA).applyMatrix4(bodyM);
      _dir.subVectors(damperTipRoad, dA);
      const dLen = _dir.length();
      const base = i * 7;
      if (dLen > 1e-5) {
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

      // Layer 1 (Elastic & Damping storage layer): cache live damper & bump-stop forces for immediate layer toggle
      lastDampForceN[i] = at(core, frameOffsets.dampF + i);
      lastBumpForceN[i] = at(core, frameOffsets.bumpF + i);
    }

    // Halfshafts (rods indices 8, 9) stay neutral slate in linkage force mode (transmit pure drive torque)
    encodeLinkageForceColor(0, rodForceData, 8 * 4);
    encodeLinkageForceColor(0, rodForceData, 9 * 4);
    wishboneForceAttr.needsUpdate = true;
    rodForceAttr.needsUpdate = true;
    syncDamperStressColors();

    // rack rod (instance 28)
    if (rackN === 2) {
      const z0 = rackInner[0]!.z;
      const z1 = rackInner[1]!.z;
      rackShift.v = 0.5 * (z0 + z1);
      aL.set(rackX, rackY, Math.min(z0, z1));
      aR.set(rackX, rackY, Math.max(z0, z1));
      setRodBody(cylinders, 28, aL, aR, 0.014, bodyM);
    }

    // ARB arms + droplinks (instances 29..36): anchor.x - sh converts body-shifted x back to REF coordinates.
    let cyl = 29;
    for (let k = 0; k < arbs.length; k += 1) {
      const arb = arbs[k]!;
      const sh = arb.axle === 'front' ? bodyShiftF : bodyShiftR;
      const prevPair = prevArmAngles[k]!;
      let angleL = ARB_REST_ANGLE;
      let angleR = ARB_REST_ANGLE;
      for (let si = 0; si < 2; si += 1) {
        const sign = si === 0 ? -1 : 1;
        const cIdx = sign < 0 ? arb.leftIndex : arb.rightIndex;
        const anchor = tipArb[cIdx]!;
        const angle = solveArbAngle(arb, anchor.x - sh, anchor.y, prevPair[si]!);
        prevPair[si] = angle;
        if (sign < 0) angleL = angle;
        else angleR = angle;
        arbCentre.set(arb.barX + sh, arb.barY, sign * arb.armZ);
        arbTip.set(arb.barX + sh + arb.armLength * Math.cos(angle), arb.barY + arb.armLength * Math.sin(angle), sign * arb.armZ);
        setRodBody(cylinders, cyl++, arbCentre, arbTip, 0.009, bodyM);
        setRodBody(cylinders, cyl++, arbTip, anchor, 0.0065, bodyM);
      }
      // Common-mode heave angle for rigid rotation of ARB stripes during symmetric bump/rebound.
      const dL = shortestDelta(angleL, ARB_REST_ANGLE);
      const dR = shortestDelta(angleR, ARB_REST_ANGLE);
      bars.setArbCommonModeRad(k, 0.5 * (dL + dR));
    }

    // torque / twist uniforms (bars shader reads the same frame arrays)
    bars.applyFrame(core);
    for (const c of corners) {
      rockerAngles.array[c.index] = at(core, frameOffsets.rocker + c.index);
      twistRad.array[c.index] = (at(core, frameOffsets.twist + c.index) * Math.PI) / 180;
    }
    tyres.instanceMatrix.needsUpdate = true;
    rims.instanceMatrix.needsUpdate = true;
    rotors.instanceMatrix.needsUpdate = true;
    kit.instanceMatrix.needsUpdate = true;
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
    const xF = spec.wheelbase * 0.5;
    const xR = -xF;
    const zF = spec.trackFront * 0.5;
    const zR = spec.trackRear * 0.5;
    const R = spec.wheelRadius;
    for (const c of corners) {
      const i = c.index;
      staticCore[frameOffsets.wheelPos + i * 3] = c.front ? xF : xR;
      staticCore[frameOffsets.wheelPos + i * 3 + 1] = R;
      staticCore[frameOffsets.wheelPos + i * 3 + 2] = c.zSign * (c.front ? zF : zR);
      // Rest camber quaternion [w, x, y, z] around X axis
      staticCore[frameOffsets.wheelQuat + i * 4] = Math.cos(c.camber * 0.5);
      staticCore[frameOffsets.wheelQuat + i * 4 + 1] = Math.sin(c.camber * 0.5);
      staticCore[frameOffsets.wheelQuat + i * 4 + 2] = 0;
      staticCore[frameOffsets.wheelQuat + i * 4 + 3] = 0;
      staticCore[frameOffsets.rocker + i] = c.rocker.baseAngle;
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

  recomputeDesign();
  writeBodyStatic();
  applyStaticPose();
  syncLayerMaterialState();

  const getInternalSamplePoints = (s: SpecV3, angles: readonly number[] = [0, 0, 0, 0]): Float32Array => {
    const pos = internalKitGeo.getAttribute('position');
    const zoneA = internalKitGeo.getAttribute('aZone');
    const cornerA = internalKitGeo.getAttribute('aCorner');
    const rotA = internalKitGeo.getAttribute('aRot');
    const pivA = internalKitGeo.getAttribute('aPivot');
    const out = new Float32Array(pos.count * 3);
    const dF = s.wheelbase / 2 - REF_DIMS.xF;
    const dR = -s.wheelbase / 2 - REF_DIMS.xR;
    for (let i = 0; i < pos.count; i += 1) {
      const rMode = rotA.getX(i);
      const th = rMode === 1 || rMode === 2 ? (angles[cornerA.getX(i)] ?? 0) : 0;
      const cs = Math.cos(th);
      const sn = Math.sin(th);
      const rx = pos.getX(i) - pivA.getX(i);
      const ry = pos.getY(i) - pivA.getY(i);
      out[i * 3] = pivA.getX(i) + cs * rx - sn * ry + (zoneA.getX(i) === 0 ? dF : dR);
      out[i * 3 + 1] = pivA.getY(i) + sn * rx + cs * ry;
      out[i * 3 + 2] = pos.getZ(i);
    }
    return out;
  };

  const evaluateArbKinematics = (s: SpecV3, angles: readonly number[] = [0, 0, 0, 0]): ArbLinkKinematics[] => {
    const dF = s.wheelbase / 2 - REF_DIMS.xF;
    const dR = -s.wheelbase / 2 - REF_DIMS.xR;
    const out: ArbLinkKinematics[] = [];
    const anchorTmp = new Vector3();
    for (const arb of arbs) {
      const sh = arb.axle === 'front' ? dF : dR;
      const designLen = Math.hypot(arb.planarLinkLength, arb.linkZSpan);
      for (const sign of [-1, 1] as const) {
        const cIdx = sign < 0 ? arb.leftIndex : arb.rightIndex;
        const c = corners[cIdx]!;
        const rAngle = angles[cIdx] ?? c.rocker.baseAngle;
        rockerPoint(c, c.rocker.arbArm, rAngle, anchorTmp);
        anchorTmp.x += sh;
        const armAngleRad = solveArbAngle(arb, anchorTmp.x - sh, anchorTmp.y, ARB_REST_ANGLE);
        const tipX = arb.barX + sh + arb.armLength * Math.cos(armAngleRad);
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
    s: SpecV3,
    probeOpts: { rockerAngles?: readonly number[]; steerDeg?: number; stride?: number } = {},
  ): InternalSamplePoint[] => {
    const angles = probeOpts.rockerAngles ?? [0, 0, 0, 0];
    const steerDeg = probeOpts.steerDeg ?? 0;
    const stride = Math.max(1, probeOpts.stride ?? 2);
    const dF = s.wheelbase / 2 - REF_DIMS.xF;
    const dR = -s.wheelbase / 2 - REF_DIMS.xR;
    const out: InternalSamplePoint[] = [];

    // 1) internalKit (rocker plates, eyes, collars, vernier needles, clamps, bearings, pinion/column, diff)
    const kitPts = getInternalSamplePoints(s, angles);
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
      if (len < 1e-6) return;
      vMid.addVectors(a, b).multiplyScalar(0.5);
      vDir.multiplyScalar(1 / len);
      qLocal.setFromUnitVectors(AXIS_Y, vDir);
      vScl.set(radius, len, radius);
      mTmp.compose(vMid, qLocal, vScl);
      sampleGeoMatrix(cylGeo, mTmp, part, corner);
    };

    // 2) dials (4 corner hub dials + 4 clamp end-face dials)
    for (const c of corners) {
      const sh = c.front ? dF : dR;
      const p = c.rocker.pivot;
      vPos.set(p.x + sh, p.y, p.z + c.zSign * 0.019);
      vScl.set(0.0135, 0.0135, 0.0135);
      mTmp.compose(vPos, c.zSign < 0 ? flipQ : _unitQ, vScl);
      sampleGeoMatrix(dialGeo, mTmp, 'internal-dials', c.index);
    }
    for (const axle of ['front', 'rear'] as const) {
      const c = corners.find((k) => (axle === 'front' ? k.front : !k.front));
      if (!c) continue;
      const sh = c.front ? dF : dR;
      for (const zs of [-1, 1]) {
        vPos.set(c.rocker.pivot.x + sh, c.rocker.pivot.y, zs * 0.0162);
        vScl.set(0.0132, 0.0132, 0.0132);
        mTmp.compose(vPos, zs < 0 ? flipQ : _unitQ, vScl);
        sampleGeoMatrix(dialGeo, mTmp, 'internal-dials', c.index);
      }
    }

    // 3) barsMesh (4 torsion bars + 2 ARBs)
    for (const c of corners) {
      const sh = c.front ? dF : dR;
      const z0 = c.zSign * 0.014;
      const z1 = c.rocker.pivot.z;
      const L = Math.abs(z1 - z0);
      const p = c.rocker.pivot;
      vPos.set(p.x + sh, p.y, z0);
      vScl.set(0.0075, 0.0075, L);
      mTmp.compose(vPos, c.zSign > 0 ? _unitQ : flipQ, vScl);
      sampleGeoMatrix(bars.geometry, mTmp, 'internal-torsion-bar', c.index);
    }
    for (const arb of arbs) {
      const sh = arb.axle === 'front' ? dF : dR;
      vPos.set(arb.barX + sh, arb.barY, -arb.armZ);
      vScl.set(0.01, 0.01, arb.armZ * 2);
      mTmp.compose(vPos, _unitQ, vScl);
      sampleGeoMatrix(bars.geometry, mTmp, `internal-arb-bar:${arb.axle}`, -1);
    }

    // 4) cylinders: 28 damper parts, steering rack (instance 28), and 8 ARB arms + droplinks (29..36)
    const pDampA = new Vector3();
    const pDampB = new Vector3();
    const pArbAnchors: Vector3[] = [];
    for (const c of corners) {
      const sh = c.front ? dF : dR;
      const rAngle = angles[c.index] ?? c.rocker.baseAngle;
      pDampA.set(c.body.damper.x + sh, c.body.damper.y, c.body.damper.z);
      rockerPoint(c, c.rocker.damperArm, rAngle, pDampB);
      pDampB.x += sh;
      const anchor = rockerPoint(c, c.rocker.arbArm, rAngle, new Vector3());
      anchor.x += sh;
      pArbAnchors.push(anchor);

      vDir.subVectors(pDampB, pDampA);
      const dLen = vDir.length();
      if (dLen > 1e-5) {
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

    // Steering rack cylinder at steerDeg
    const frontCorners = corners.filter((c) => c.front);
    if (frontCorners.length === 2) {
      const rackZs: number[] = [];
      let rX = 0;
      let rY = 0;
      const steerRad = steerDeg * DEG;
      const cosA = Math.cos(steerRad);
      const sinA = Math.sin(steerRad);
      for (const c of frontCorners) {
        const kpAxis = c.wheelLocal.upper.clone().sub(c.wheelLocal.lower).normalize();
        const base = c.wheelLocal.track.clone().sub(c.wheelLocal.lower);
        const rot = base
          .clone()
          .multiplyScalar(cosA)
          .add(kpAxis.clone().cross(base).multiplyScalar(sinA))
          .add(kpAxis.clone().multiplyScalar(kpAxis.dot(base) * (1 - cosA)))
          .add(c.wheelLocal.lower);
        const ry = rot.y * Math.cos(c.camber) - rot.z * Math.sin(c.camber);
        const rz = rot.y * Math.sin(c.camber) + rot.z * Math.cos(c.camber);
        const wx = s.wheelbase / 2 + rot.x;
        const wy = s.wheelRadius + ry;
        const wz = c.zSign * 0.5 * s.trackFront + rz;
        const bt = c.body.track;
        const q = c.wheelLocal.track;
        const q0x = s.wheelbase / 2 + q.x;
        const q0y = s.wheelRadius + (q.y * Math.cos(c.camber) - q.z * Math.sin(c.camber));
        const q0z = c.zSign * 0.5 * s.trackFront + (q.y * Math.sin(c.camber) + q.z * Math.cos(c.camber));
        const tieLen = Math.hypot(q0x - (bt.x + dF), q0y - bt.y, q0z - bt.z);
        const dx = bt.x + dF - wx;
        const dy = bt.y - wy;
        const inside = Math.max(0, tieLen * tieLen - dx * dx - dy * dy);
        rackZs.push(wz - c.zSign * Math.sqrt(inside));
        rX = bt.x + dF;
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

    // ARB arms & droplinks
    const pC = new Vector3();
    const pT = new Vector3();
    for (const arb of arbs) {
      const sh = arb.axle === 'front' ? dF : dR;
      for (const sign of [-1, 1] as const) {
        const cIdx = sign < 0 ? arb.leftIndex : arb.rightIndex;
        const anchor = pArbAnchors[cIdx]!;
        const angle = solveArbAngle(arb, anchor.x - sh, anchor.y, ARB_REST_ANGLE);
        pC.set(arb.barX + sh, arb.barY, sign * arb.armZ);
        pT.set(arb.barX + sh + arb.armLength * Math.cos(angle), arb.barY + arb.armLength * Math.sin(angle), sign * arb.armZ);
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
    corners,
    arbs,
    bars,
    setGeometryTier(nextTier: GeometryTier): void {
      if (nextTier === geometryTier) return;
      geometryTier = nextTier;
      const segs = rodSegsForTier(nextTier);

      const swapGeo = (
        mesh: { geometry: BufferGeometry },
        oldGeo: BufferGeometry,
        newGeo: BufferGeometry,
        label: string,
        detachSharedAttr?: string,
      ): BufferGeometry => {
        const tracked = own(newGeo, `${label}:${nextTier}`);
        mesh.geometry = tracked;
        if (detachSharedAttr) {
          oldGeo.deleteAttribute(detachSharedAttr);
        }
        releaseOwned(oldGeo);
        return tracked;
      };

      rimGeo = swapGeo(rims, rimGeo, buildRimKitGeometry(nextTier), 'geo:rim');
      rotorGeo = swapGeo(rotors, rotorGeo, buildRotorGeometry(nextTier), 'geo:rotor');
      kitGeo = swapGeo(kit, kitGeo, buildUprightMergedGeo(nextTier), 'geo:upright-kit');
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
    getLinkageForces(): readonly CornerLinkageForces[] {
      return linkageSolver.results;
    },
    setCompoundColor(hex: number): void {
      compound.value.setHex(hex);
    },
    updateDims(next: SpecV3): void {
      spec = next;
      recomputeDesign();
      writeBodyStatic();
      syncBarReferenceParams(spec, lastSetup);
      if (!hasLiveFrame) applyStaticPose();
    },
    applyView(view: SuspensionView): void {
      if (typeof view.opaqueBody === 'boolean') {
        opaqueBody = view.opaqueBody;
      } else {
        opaqueBody = !Boolean(view.xray);
      }
      if (typeof view.elasticLayer === 'boolean') {
        elasticLayer = view.elasticLayer;
      }
      if (typeof view.linkageLayer === 'boolean') {
        linkageLayer = view.linkageLayer;
      }
      syncLayerMaterialState();
      tyres.visible = view.showTires;
      rims.visible = view.showTires;
    },
    applyFrame,
    getInternalSamplePoints,
    getAllInternalGeometrySamplePoints,
    evaluateArbKinematics,
    getHardpointsBody(s: SpecV3) {
      const dF = s.wheelbase / 2 - REF_DIMS.xF;
      const dR = -s.wheelbase / 2 - REF_DIMS.xR;
      return corners.map((c) => {
        const sh = c.front ? dF : dR;
        const pt = (p: Vector3): Vector3 => V(p.x + sh, p.y, p.z);
        const pushTip = rockerPoint(c, c.rocker.pushArm, c.rocker.baseAngle, new Vector3());
        const damperTip = rockerPoint(c, c.rocker.damperArm, c.rocker.baseAngle, new Vector3());
        return {
          corner: c.key,
          rocker: pt(c.rocker.pivot),
          damper: pt(c.body.damper),
          pushTip: pt(pushTip),
          damperTip: pt(damperTip),
        };
      });
    },
    getMechanicsPoints(s: SpecV3) {
      const dF = s.wheelbase / 2 - REF_DIMS.xF;
      const dR = -s.wheelbase / 2 - REF_DIMS.xR;
      const front = corners.find((c) => c.front)!;
      const rear = corners.find((c) => !c.front)!;
      const arbF = arbs.find((a) => a.axle === 'front');
      const arbR = arbs.find((a) => a.axle === 'rear');
      return {
        steeringPoint: [front.body.track.x + dF, front.body.track.y + 0.06, 0],
        diffPoint: [rear.body.diff.x + dR, rear.body.diff.y + 0.09, 0],
        arbFront: [(arbF?.barX ?? 0) + dF, (arbF?.barY ?? 0) + 0.055, 0],
        arbRear: [(arbR?.barX ?? 0) + dR, (arbR?.barY ?? 0) + 0.055, 0],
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
  void CylinderGeometry;
  void SphereGeometry;
  void BoxGeometry;
  return assembly;
}
