/**
 * probes.ts — R3.1 on-demand real-mesh diagnostic probes (zero self-proving shortcuts).
 *
 * `sceneProbe` and `suspensionPackagingProbe` are NEVER invoked by buildCar / updateDims.
 * They evaluate real CPU-deformed triangle meshes (GLB envelopes, procedural `rear-wing-flap2`,
 * swept `rear-floor-stays`, and ALL internal suspension meshes: `internalKit`, `dials`,
 * `barsMesh`, `cylinders` including dampers, steering rack, and ARB arms/droplinks) using
 * BVH-accelerated exact 3-ray Möller–Trumbore parity and exact 3D point-to-triangle distance
 * without any THREE.Raycaster.
 */
import type { SpecV3 } from '@fs01/protocol';
import type { SceneProbeResult, SuspensionPackagingProbeResult, SuspensionPackagingViolation } from './types';
import { ENVELOPE_PREFIX, deformSourcePartCPU, type CarAssembly, type SourcePart } from './car';
import { buildRearWingFlap2Geometry } from './carGeometry';
import { REF_DIMS, ZONE, deformVertexCPU, stayConstsFromManifest } from './shaders/bodyDeform';

const DEG = Math.PI / 180;

/* ------------------------------------------------------------------------------------------ */
/* Geometry & BVH utilities                                                                    */
/* ------------------------------------------------------------------------------------------ */

interface ShellBvh {
  readonly minX: Float32Array;
  readonly minY: Float32Array;
  readonly minZ: Float32Array;
  readonly maxX: Float32Array;
  readonly maxY: Float32Array;
  readonly maxZ: Float32Array;
  readonly left: Int32Array;
  readonly right: Int32Array;
  readonly start: Int32Array;
  readonly count: Int32Array;
  readonly triOrder: Uint32Array;
}

interface Shell {
  readonly name: string;
  readonly positions: Float32Array;
  readonly indices: Uint32Array;
  readonly min: [number, number, number];
  readonly max: [number, number, number];
  readonly bvh?: ShellBvh;
}

function bounds(p: Float32Array): { min: [number, number, number]; max: [number, number, number] } {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3) {
    const x = p[i]!;
    const y = p[i + 1]!;
    const z = p[i + 2]!;
    if (x < min[0]) min[0] = x;
    if (y < min[1]) min[1] = y;
    if (z < min[2]) min[2] = z;
    if (x > max[0]) max[0] = x;
    if (y > max[1]) max[1] = y;
    if (z > max[2]) max[2] = z;
  }
  return { min, max };
}

function buildShellBvh(positions: Float32Array, indices: Uint32Array): ShellBvh {
  const triCount = Math.floor(indices.length / 3);
  const triOrder = new Uint32Array(triCount);
  const tMinX = new Float32Array(triCount);
  const tMinY = new Float32Array(triCount);
  const tMinZ = new Float32Array(triCount);
  const tMaxX = new Float32Array(triCount);
  const tMaxY = new Float32Array(triCount);
  const tMaxZ = new Float32Array(triCount);
  const tCenX = new Float32Array(triCount);
  const tCenY = new Float32Array(triCount);
  const tCenZ = new Float32Array(triCount);

  for (let t = 0; t < triCount; t += 1) {
    triOrder[t] = t;
    const ia = indices[t * 3]! * 3;
    const ib = indices[t * 3 + 1]! * 3;
    const ic = indices[t * 3 + 2]! * 3;
    const ax = positions[ia]!;
    const ay = positions[ia + 1]!;
    const az = positions[ia + 2]!;
    const bx = positions[ib]!;
    const by = positions[ib + 1]!;
    const bz = positions[ib + 2]!;
    const cx = positions[ic]!;
    const cy = positions[ic + 1]!;
    const cz = positions[ic + 2]!;
    tMinX[t] = Math.min(ax, bx, cx);
    tMinY[t] = Math.min(ay, by, cy);
    tMinZ[t] = Math.min(az, bz, cz);
    tMaxX[t] = Math.max(ax, bx, cx);
    tMaxY[t] = Math.max(ay, by, cy);
    tMaxZ[t] = Math.max(az, bz, cz);
    tCenX[t] = (ax + bx + cx) * (1 / 3);
    tCenY[t] = (ay + by + cy) * (1 / 3);
    tCenZ[t] = (az + bz + cz) * (1 / 3);
  }

  const maxNodes = Math.max(1, triCount * 2);
  const minX = new Float32Array(maxNodes);
  const minY = new Float32Array(maxNodes);
  const minZ = new Float32Array(maxNodes);
  const maxX = new Float32Array(maxNodes);
  const maxY = new Float32Array(maxNodes);
  const maxZ = new Float32Array(maxNodes);
  const left = new Int32Array(maxNodes).fill(-1);
  const right = new Int32Array(maxNodes).fill(-1);
  const start = new Int32Array(maxNodes);
  const count = new Int32Array(maxNodes);
  let nodeCount = 0;

  const buildNode = (s: number, c: number): number => {
    const id = nodeCount++;
    let bx0 = Infinity;
    let by0 = Infinity;
    let bz0 = Infinity;
    let bx1 = -Infinity;
    let by1 = -Infinity;
    let bz1 = -Infinity;
    let cx0 = Infinity;
    let cy0 = Infinity;
    let cz0 = Infinity;
    let cx1 = -Infinity;
    let cy1 = -Infinity;
    let cz1 = -Infinity;
    for (let i = s; i < s + c; i += 1) {
      const t = triOrder[i]!;
      if (tMinX[t]! < bx0) bx0 = tMinX[t]!;
      if (tMinY[t]! < by0) by0 = tMinY[t]!;
      if (tMinZ[t]! < bz0) bz0 = tMinZ[t]!;
      if (tMaxX[t]! > bx1) bx1 = tMaxX[t]!;
      if (tMaxY[t]! > by1) by1 = tMaxY[t]!;
      if (tMaxZ[t]! > bz1) bz1 = tMaxZ[t]!;
      const cx = tCenX[t]!;
      const cy = tCenY[t]!;
      const cz = tCenZ[t]!;
      if (cx < cx0) cx0 = cx;
      if (cy < cy0) cy0 = cy;
      if (cz < cz0) cz0 = cz;
      if (cx > cx1) cx1 = cx;
      if (cy > cy1) cy1 = cy;
      if (cz > cz1) cz1 = cz;
    }
    minX[id] = bx0;
    minY[id] = by0;
    minZ[id] = bz0;
    maxX[id] = bx1;
    maxY[id] = by1;
    maxZ[id] = bz1;

    if (c <= 8) {
      start[id] = s;
      count[id] = c;
      return id;
    }
    const ex = cx1 - cx0;
    const ey = cy1 - cy0;
    const ez = cz1 - cz0;
    const axis = ex >= ey && ex >= ez ? 0 : ey >= ez ? 1 : 2;
    const midVal = axis === 0 ? 0.5 * (cx0 + cx1) : axis === 1 ? 0.5 * (cy0 + cy1) : 0.5 * (cz0 + cz1);
    const cenArr = axis === 0 ? tCenX : axis === 1 ? tCenY : tCenZ;

    let i = s;
    let j = s + c - 1;
    while (i <= j) {
      if (cenArr[triOrder[i]!]! < midVal) {
        i += 1;
      } else {
        const tmp = triOrder[i]!;
        triOrder[i] = triOrder[j]!;
        triOrder[j] = tmp;
        j -= 1;
      }
    }
    let leftCount = i - s;
    if (leftCount === 0 || leftCount === c) {
      leftCount = c >> 1;
    }
    left[id] = buildNode(s, leftCount);
    right[id] = buildNode(s + leftCount, c - leftCount);
    count[id] = 0;
    return id;
  };

  if (triCount > 0) buildNode(0, triCount);
  return {
    minX: minX.subarray(0, nodeCount),
    minY: minY.subarray(0, nodeCount),
    minZ: minZ.subarray(0, nodeCount),
    maxX: maxX.subarray(0, nodeCount),
    maxY: maxY.subarray(0, nodeCount),
    maxZ: maxZ.subarray(0, nodeCount),
    left: left.subarray(0, nodeCount),
    right: right.subarray(0, nodeCount),
    start: start.subarray(0, nodeCount),
    count: count.subarray(0, nodeCount),
    triOrder,
  };
}

const RAYS: readonly (readonly [number, number, number])[] = [
  [0.7310585786300049, 0.5210417360213879, 0.4400352490180614],
  [-0.4121384775933722, 0.8192752855131436, -0.3991341095935913],
  [0.2890193763097254, -0.3710248715880551, 0.8830592107771001],
].map((d) => {
  const l = Math.hypot(d[0]!, d[1]!, d[2]!);
  return [d[0]! / l, d[1]! / l, d[2]! / l] as const;
});

const BVH_STACK = new Int32Array(128);

function rayHitsAabb(
  px: number,
  py: number,
  pz: number,
  invDx: number,
  invDy: number,
  invDz: number,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
): boolean {
  const tx1 = (x0 - px) * invDx;
  const tx2 = (x1 - px) * invDx;
  let tmin = tx1 < tx2 ? tx1 : tx2;
  let tmax = tx1 < tx2 ? tx2 : tx1;
  const ty1 = (y0 - py) * invDy;
  const ty2 = (y1 - py) * invDy;
  const tyMin = ty1 < ty2 ? ty1 : ty2;
  const tyMax = ty1 < ty2 ? ty2 : ty1;
  if (tyMin > tmin) tmin = tyMin;
  if (tyMax < tmax) tmax = tyMax;
  const tz1 = (z0 - pz) * invDz;
  const tz2 = (z1 - pz) * invDz;
  const tzMin = tz1 < tz2 ? tz1 : tz2;
  const tzMax = tz1 < tz2 ? tz2 : tz1;
  if (tzMin > tmin) tmin = tzMin;
  if (tzMax < tmax) tmax = tzMax;
  return tmax >= Math.max(0, tmin);
}

function rayTriangleHit(
  px: number,
  py: number,
  pz: number,
  dx: number,
  dy: number,
  dz: number,
  pos: Float32Array,
  idx: Uint32Array,
  tIndex: number,
): boolean {
  const ia = idx[tIndex * 3]! * 3;
  const ib = idx[tIndex * 3 + 1]! * 3;
  const ic = idx[tIndex * 3 + 2]! * 3;
  const ax = pos[ia]!;
  const ay = pos[ia + 1]!;
  const az = pos[ia + 2]!;
  const e1x = pos[ib]! - ax;
  const e1y = pos[ib + 1]! - ay;
  const e1z = pos[ib + 2]! - az;
  const e2x = pos[ic]! - ax;
  const e2y = pos[ic + 1]! - ay;
  const e2z = pos[ic + 2]! - az;
  const hx = dy * e2z - dz * e2y;
  const hy = dz * e2x - dx * e2z;
  const hz = dx * e2y - dy * e2x;
  const a = e1x * hx + e1y * hy + e1z * hz;
  if (a > -1e-12 && a < 1e-12) return false;
  const f = 1 / a;
  const sx = px - ax;
  const sy = py - ay;
  const sz = pz - az;
  const u = f * (sx * hx + sy * hy + sz * hz);
  if (u < 0 || u > 1) return false;
  const qx = sy * e1z - sz * e1y;
  const qy = sz * e1x - sx * e1z;
  const qz = sx * e1y - sy * e1x;
  const v = f * (dx * qx + dy * qy + dz * qz);
  if (v < 0 || u + v > 1) return false;
  const t = f * (e2x * qx + e2y * qy + e2z * qz);
  return t > 1e-9;
}

/** Exact Möller–Trumbore 3-ray parity inside-closed-mesh test (majority vote >= 2/3, BVH-accelerated). */
export function pointInsideShell(px: number, py: number, pz: number, shell: Shell, margin = 0): boolean {
  const { min, max } = shell;
  if (px < min[0] - margin || px > max[0] + margin || py < min[1] - margin || py > max[1] + margin || pz < min[2] - margin || pz > max[2] + margin) {
    return false;
  }
  const pos = shell.positions;
  const idx = shell.indices;
  const bvh = shell.bvh;
  let votes = 0;
  for (let r = 0; r < 3; r += 1) {
    const dir = RAYS[r]!;
    const dx = dir[0];
    const dy = dir[1];
    const dz = dir[2];
    let hits = 0;
    if (bvh && bvh.minX.length > 0) {
      const invDx = 1 / dx;
      const invDy = 1 / dy;
      const invDz = 1 / dz;
      let sp = 0;
      BVH_STACK[sp++] = 0;
      while (sp > 0) {
        const node = BVH_STACK[--sp]!;
        if (
          !rayHitsAabb(
            px,
            py,
            pz,
            invDx,
            invDy,
            invDz,
            bvh.minX[node]!,
            bvh.minY[node]!,
            bvh.minZ[node]!,
            bvh.maxX[node]!,
            bvh.maxY[node]!,
            bvh.maxZ[node]!,
          )
        ) {
          continue;
        }
        const cnt = bvh.count[node]!;
        if (cnt > 0) {
          const st = bvh.start[node]!;
          for (let k = st; k < st + cnt; k += 1) {
            if (rayTriangleHit(px, py, pz, dx, dy, dz, pos, idx, bvh.triOrder[k]!)) hits += 1;
          }
        } else {
          BVH_STACK[sp++] = bvh.left[node]!;
          BVH_STACK[sp++] = bvh.right[node]!;
        }
      }
    } else {
      const triCount = Math.floor(idx.length / 3);
      for (let t = 0; t < triCount; t += 1) {
        if (rayTriangleHit(px, py, pz, dx, dy, dz, pos, idx, t)) hits += 1;
      }
    }
    if ((hits & 1) === 1) votes += 1;
  }
  return votes >= 2;
}

/** Exact squared distance from point P to triangle ABC in 3D (Ericson §5.1.5 Voronoi regions). */
function pointTriangleDistSq(
  px: number,
  py: number,
  pz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
): number {
  const abx = bx - ax;
  const aby = by - ay;
  const abz = bz - az;
  const acx = cx - ax;
  const acy = cy - ay;
  const acz = cz - az;
  const apx = px - ax;
  const apy = py - ay;
  const apz = pz - az;

  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return apx * apx + apy * apy + apz * apz;

  const bpx = px - bx;
  const bpy = py - by;
  const bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return bpx * bpx + bpy * bpy + bpz * bpz;

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    const dx = apx - abx * v;
    const dy = apy - aby * v;
    const dz = apz - abz * v;
    return dx * dx + dy * dy + dz * dz;
  }

  const cpx = px - cx;
  const cpy = py - cy;
  const cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return cpx * cpx + cpy * cpy + cpz * cpz;

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    const dx = apx - acx * w;
    const dy = apy - acy * w;
    const dz = apz - acz * w;
    return dx * dx + dy * dy + dz * dz;
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    const dx = px - (bx + (cx - bx) * w);
    const dy = py - (by + (cy - by) * w);
    const dz = pz - (bz + (cz - bz) * w);
    return dx * dx + dy * dy + dz * dz;
  }

  const denom = 1 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  const dx = px - (ax + abx * v + acx * w);
  const dy = py - (ay + aby * v + acy * w);
  const dz = pz - (az + abz * v + acz * w);
  return dx * dx + dy * dy + dz * dz;
}

function pointAabbDistSq(
  px: number,
  py: number,
  pz: number,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
): number {
  const dx = px < x0 ? x0 - px : px > x1 ? px - x1 : 0;
  const dy = py < y0 ? y0 - py : py > y1 ? py - y1 : 0;
  const dz = pz < z0 ? z0 - pz : pz > z1 ? pz - z1 : 0;
  return dx * dx + dy * dy + dz * dz;
}

/** Exact 3D Euclidean distance from point to nearest triangle on `shell` (BVH-accelerated). */
export function pointToShellDistance(px: number, py: number, pz: number, shell: Shell): number {
  const pos = shell.positions;
  const idx = shell.indices;
  const bvh = shell.bvh;
  let bestSq = Infinity;
  if (bvh && bvh.minX.length > 0) {
    let sp = 0;
    BVH_STACK[sp++] = 0;
    while (sp > 0) {
      const node = BVH_STACK[--sp]!;
      if (
        pointAabbDistSq(
          px,
          py,
          pz,
          bvh.minX[node]!,
          bvh.minY[node]!,
          bvh.minZ[node]!,
          bvh.maxX[node]!,
          bvh.maxY[node]!,
          bvh.maxZ[node]!,
        ) >= bestSq
      ) {
        continue;
      }
      const cnt = bvh.count[node]!;
      if (cnt > 0) {
        const st = bvh.start[node]!;
        for (let k = st; k < st + cnt; k += 1) {
          const t = bvh.triOrder[k]!;
          const ia = idx[t * 3]! * 3;
          const ib = idx[t * 3 + 1]! * 3;
          const ic = idx[t * 3 + 2]! * 3;
          const d2 = pointTriangleDistSq(
            px,
            py,
            pz,
            pos[ia]!,
            pos[ia + 1]!,
            pos[ia + 2]!,
            pos[ib]!,
            pos[ib + 1]!,
            pos[ib + 2]!,
            pos[ic]!,
            pos[ic + 1]!,
            pos[ic + 2]!,
          );
          if (d2 < bestSq) bestSq = d2;
        }
      } else {
        const l = bvh.left[node]!;
        const r = bvh.right[node]!;
        const dl = pointAabbDistSq(px, py, pz, bvh.minX[l]!, bvh.minY[l]!, bvh.minZ[l]!, bvh.maxX[l]!, bvh.maxY[l]!, bvh.maxZ[l]!);
        const dr = pointAabbDistSq(px, py, pz, bvh.minX[r]!, bvh.minY[r]!, bvh.minZ[r]!, bvh.maxX[r]!, bvh.maxY[r]!, bvh.maxZ[r]!);
        if (dl < dr) {
          if (dr < bestSq) BVH_STACK[sp++] = r;
          if (dl < bestSq) BVH_STACK[sp++] = l;
        } else {
          if (dl < bestSq) BVH_STACK[sp++] = l;
          if (dr < bestSq) BVH_STACK[sp++] = r;
        }
      }
    }
  } else {
    const triCount = Math.floor(idx.length / 3);
    for (let t = 0; t < triCount; t += 1) {
      const ia = idx[t * 3]! * 3;
      const ib = idx[t * 3 + 1]! * 3;
      const ic = idx[t * 3 + 2]! * 3;
      const d2 = pointTriangleDistSq(
        px,
        py,
        pz,
        pos[ia]!,
        pos[ia + 1]!,
        pos[ia + 2]!,
        pos[ib]!,
        pos[ib + 1]!,
        pos[ib + 2]!,
        pos[ic]!,
        pos[ic + 1]!,
        pos[ic + 2]!,
      );
      if (d2 < bestSq) bestSq = d2;
    }
  }
  return Math.sqrt(bestSq);
}

const byName = (parts: readonly SourcePart[], name: string): SourcePart => {
  const p = parts.find((q) => q.name === name);
  if (!p) throw new Error(`probe: missing source part ${name}`);
  return p;
};

function makeShell(name: string, positions: Float32Array, indices: Uint32Array): Shell {
  const b = bounds(positions);
  return { name, positions, indices, min: b.min, max: b.max, bvh: buildShellBvh(positions, indices) };
}

function deformedShell(part: SourcePart, spec: SpecV3, aero: readonly [number, number] = [0, 0]): Shell {
  return makeShell(part.name, deformSourcePartCPU(part, spec, aero), part.index);
}

/** Build the CPU-deformed watertight `rear-wing-flap2` triangle mesh for real decal clearance probing. */
function buildDeformedRearWingFlap2Shell(
  spec: SpecV3,
  aero: readonly [number, number],
  flapGeoOverride?: { getAttribute(name: string): any; index: any } | null,
): Shell {
  const geo = flapGeoOverride ?? buildRearWingFlap2Geometry();
  const posAttr = geo.getAttribute('position');
  const count = posAttr.count;
  const positions = new Float32Array(count * 3);
  for (let i = 0; i < count; i += 1) {
    const d = deformVertexCPU(
      ZONE.rearWingFlap2Local,
      [posAttr.getX(i), posAttr.getY(i), posAttr.getZ(i)],
      spec,
      { aeroFlapRad: aero },
    );
    positions[i * 3] = d.position[0];
    positions[i * 3 + 1] = d.position[1];
    positions[i * 3 + 2] = d.position[2];
  }
  let indices: Uint32Array;
  if (geo.index) {
    indices = new Uint32Array(geo.index.count);
    for (let i = 0; i < indices.length; i += 1) indices[i] = geo.index.getX(i);
  } else {
    indices = Uint32Array.from({ length: count }, (_, i) => i);
  }
  if (!flapGeoOverride) (geo as { dispose?: () => void }).dispose?.();
  return makeShell('rear-wing-flap2', positions, indices);
}

/* ------------------------------------------------------------------------------------------ */
/* sceneProbe                                                                                  */
/* ------------------------------------------------------------------------------------------ */

export interface SceneProbeOptions {
  /** Evaluate a different spec than the car's current one (used for dimension sweeps). */
  readonly spec?: SpecV3;
  /** Decal-vs-host parity vertex stride for body decals (rear-wing-decal ALWAYS uses stride=1). */
  readonly decalStride?: number;
  readonly steerDeg?: readonly number[];
  readonly frontWingAeroRad?: number;
  readonly rearWingAeroRad?: number;
  /** Optional override geometry for `rear-wing-flap2` (used by negative regression tests). */
  readonly rearWingFlap2Geometry?: { getAttribute(name: string): any; index: any } | null;
}

export function sceneProbe(car: CarAssembly, options: SceneProbeOptions = {}): SceneProbeResult {
  const spec = options.spec ?? car.spec;
  const parts = car.sourceParts;
  const aero: readonly [number, number] = [options.frontWingAeroRad ?? 0, options.rearWingAeroRad ?? 0];
  const notes: string[] = [];

  const cover = deformedShell(byName(parts, 'envelope-engine-cover'), spec);
  const carrier = deformedShell(byName(parts, 'envelope-rear-carrier'), spec);
  const rearBodyGapMm = Math.max(0, (cover.min[0] - carrier.max[0]) * 1000);

  // rear wing pylon overlap with the engine cover's rear face.
  const rw = byName(parts, 'rear-wing-static');
  const rwPos = deformSourcePartCPU(rw, spec);
  let rwPylonMaxX = -Infinity;
  for (let i = 0; i < rwPos.length; i += 3) if (Math.abs(rwPos[i + 2]!) < 0.15) rwPylonMaxX = Math.max(rwPylonMaxX, rwPos[i]!);
  const rearWingPylonOverlapMm = Number.isFinite(rwPylonMaxX) ? Math.max(0, (rwPylonMaxX - cover.min[0]) * 1000) : 0;

  // floor vs wheels (0 / +-18 deg steer) + bargeboard width.
  const floor = deformedShell(byName(parts, 'floor-venturi'), spec);
  const xF = spec.wheelbase / 2;
  const xR = -spec.wheelbase / 2;
  const zF = spec.trackFront / 2;
  const zR = spec.trackRear / 2;
  const R = spec.wheelRadius;
  const halfWF = spec.tireWidthF * 0.5;
  const halfWR = spec.tireWidthR * 0.5;
  const steer = (options.steerDeg ?? [0, 18, -18]).map((d) => d * DEG);
  let floorWheelPenetrations = 0;
  let bargeboardMaxAbsZ = 0;
  const fp = floor.positions;
  for (let i = 0; i < fp.length; i += 3) {
    const px = fp[i]!;
    const py = fp[i + 1]!;
    const pz = fp[i + 2]!;
    const az = Math.abs(pz);
    if (px > xF - 1.35 && az > bargeboardMaxAbsZ) bargeboardMaxAbsZ = az;
    if (Math.abs(px - xR) < R && az > zR - halfWR + 1e-4 && az < zR + halfWR - 1e-4) {
      const dx = px - xR;
      const dy = py - R;
      if (dx * dx + dy * dy < (R - 1e-4) * (R - 1e-4)) {
        floorWheelPenetrations += 1;
        continue;
      }
    }
    if (Math.abs(px - xF) < R + halfWF + 0.05) {
      const dy = py - R;
      const lim = (R - 1e-4) * (R - 1e-4);
      if (dy * dy < lim) {
        const sgn = pz < 0 ? -1 : 1;
        const dzBase = pz - sgn * zF;
        const dxBase = px - xF;
        let hit = false;
        for (const a of steer) {
          const c = Math.cos(a);
          const s = Math.sin(a);
          const lx = dxBase * c + dzBase * s;
          const lz = -dxBase * s + dzBase * c;
          if (Math.abs(lz) < halfWF - 1e-4 && lx * lx + dy * dy < lim) {
            hit = true;
            break;
          }
        }
        if (hit) floorWheelPenetrations += 1;
      }
    }
  }
  const fw = deformedShell(byName(parts, 'front-wing-static'), spec);
  const frontWingMaxAbsZ = Math.max(Math.abs(fw.min[2]), Math.abs(fw.max[2]));

  // Real 3D anchor-distance probe for `rear-floor-stays` (R3-F10):
  // Measure 3D Euclidean distance from start/end swept cross-section centers to target anchors
  // on floor `ZONE.bridge` (stayA) and `ZONE.bodyRearBridge` (stayB).
  const stays = byName(parts, 'rear-floor-stays');
  const stayPos = deformSourcePartCPU(stays, spec);
  const stayC = stayConstsFromManifest(stays.node.dualZone ?? null);
  let floorStayMisses = 0;
  let rearFloorStaysMaxErrMm = 0;
  for (const side of [-1, 1]) {
    let wMin = Infinity;
    let wMax = -Infinity;
    let sCount = 0;
    let eCount = 0;
    const sMin = [Infinity, Infinity, Infinity];
    const sMax = [-Infinity, -Infinity, -Infinity];
    const eMin = [Infinity, Infinity, Infinity];
    const eMax = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < stays.position.length / 3; i += 1) {
      const zRef = stays.position[i * 3 + 2]!;
      if ((zRef < 0 ? -1 : 1) !== side) continue;
      const w = stays.weight ? stays.weight[i]! : 0;
      if (w < wMin) wMin = w;
      if (w > wMax) wMax = w;
      const dx = stayPos[i * 3]!;
      const dy = stayPos[i * 3 + 1]!;
      const dz = stayPos[i * 3 + 2]!;
      if (w <= 0.002) {
        sCount += 1;
        if (dx < sMin[0]!) sMin[0] = dx;
        if (dy < sMin[1]!) sMin[1] = dy;
        if (dz < sMin[2]!) sMin[2] = dz;
        if (dx > sMax[0]!) sMax[0] = dx;
        if (dy > sMax[1]!) sMax[1] = dy;
        if (dz > sMax[2]!) sMax[2] = dz;
      } else if (w >= 0.998) {
        eCount += 1;
        if (dx < eMin[0]!) eMin[0] = dx;
        if (dy < eMin[1]!) eMin[1] = dy;
        if (dz < eMin[2]!) eMin[2] = dz;
        if (dx > eMax[0]!) eMax[0] = dx;
        if (dy > eMax[1]!) eMax[1] = dy;
        if (dz > eMax[2]!) eMax[2] = dz;
      }
    }
    if (!(wMin <= 0.02 && wMax >= 0.98) || sCount === 0 || eCount === 0) {
      floorStayMisses += 1;
      rearFloorStaysMaxErrMm = Math.max(rearFloorStaysMaxErrMm, 999);
      continue;
    }
    const targetA = deformVertexCPU(ZONE.bridge, [stayC.stayA.refX, stayC.stayA.refY, side * stayC.stayA.floorRefAbsZ], spec).position;
    targetA[2] += side * stayC.stayA.zInsetM;
    const targetB = deformVertexCPU(ZONE.bodyRearBridge, [stayC.stayB.refX, stayC.stayB.refY, side * stayC.stayB.refAbsZ], spec).position;

    const startCenterX = 0.5 * (sMin[0]! + sMax[0]!);
    const startCenterY = 0.5 * (sMin[1]! + sMax[1]!);
    const startCenterZ = 0.5 * (sMin[2]! + sMax[2]!);
    const endCenterX = 0.5 * (eMin[0]! + eMax[0]!);
    const endCenterY = 0.5 * (eMin[1]! + eMax[1]!);
    const endCenterZ = 0.5 * (eMin[2]! + eMax[2]!);

    const errStartMm = Math.hypot(startCenterX - targetA[0], startCenterY - targetA[1], startCenterZ - targetA[2]) * 1000;
    const errEndMm = Math.hypot(endCenterX - targetB[0], endCenterY - targetB[1], endCenterZ - targetB[2]) * 1000;
    rearFloorStaysMaxErrMm = Math.max(rearFloorStaysMaxErrMm, errStartMm, errEndMm);
  }

  // Real-mesh `rear-wing-decal` vs CPU-deformed `rear-wing-flap2` triangle mesh at stride = 1 (R3-F02).
  const rwDecal = byName(parts, 'rear-wing-decal');
  const flap2Shell = buildDeformedRearWingFlap2Shell(spec, aero, options.rearWingFlap2Geometry);
  const rwDecalPos = deformSourcePartCPU(rwDecal, spec, aero, { stride: 1 });
  const nominalRwOffset = rwDecal.node.offsetM ?? 0.0028;
  let rearWingDecalErr = 0;
  let quantizedDecalBuriedVertices = 0;
  for (let i = 0; i < rwDecalPos.length; i += 3) {
    const vx = rwDecalPos[i]!;
    const vy = rwDecalPos[i + 1]!;
    const vz = rwDecalPos[i + 2]!;
    const buried = pointInsideShell(vx, vy, vz, flap2Shell);
    const dist = pointToShellDistance(vx, vy, vz, flap2Shell);
    if (buried) quantizedDecalBuriedVertices += 1;
    const signedClearance = buried ? -dist : dist;
    const errMm = Math.abs(signedClearance - nominalRwOffset) * 1000;
    if (errMm > rearWingDecalErr) rearWingDecalErr = errMm;
  }

  // Decal burial against deformed host shells for all remaining body decals.
  const stride = Math.max(1, options.decalStride ?? 2);
  const shellCache = new Map<string, Shell>();
  const hostOf = (name: string): Shell => {
    let s = shellCache.get(name);
    if (!s) {
      s = deformedShell(byName(parts, name), spec, aero);
      shellCache.set(name, s);
    }
    return s;
  };
  for (const p of parts) {
    if (p.role !== 'decalPatch' || p.name === 'rear-wing-decal') continue;
    const hosts = (p.node.hostShells ?? []).map(hostOf);
    if (!hosts.length) continue;
    const dp = deformSourcePartCPU(p, spec, aero, { stride });
    for (let i = 0; i < dp.length; i += 3) {
      const vx = dp[i]!;
      const vy = dp[i + 1]!;
      const vz = dp[i + 2]!;
      for (const h of hosts) {
        if (pointInsideShell(vx, vy, vz, h)) {
          quantizedDecalBuriedVertices += 1;
          break;
        }
      }
    }
  }

  const est = car.getDrawCallEstimate();
  const result: SceneProbeResult = {
    passed: false,
    rearBodyGapMm,
    rearWingPylonOverlapMm,
    floorWheelPenetrations,
    floorStayMisses,
    rearWingDecalMaxErrMm: rearWingDecalErr,
    rearFloorStaysMaxErrMm,
    quantizedDecalBuriedVertices,
    bargeboardMaxAbsZ,
    frontWingMaxAbsZ,
    drawCallsNormal: est.normal,
    drawCallsXray: est.xray,
    notes,
  };
  const passed =
    rearBodyGapMm === 0 &&
    rearWingPylonOverlapMm === 0 &&
    floorWheelPenetrations === 0 &&
    floorStayMisses === 0 &&
    rearWingDecalErr <= 0.5 &&
    rearFloorStaysMaxErrMm <= 0.5 &&
    quantizedDecalBuriedVertices === 0 &&
    bargeboardMaxAbsZ <= frontWingMaxAbsZ + 1e-4 &&
    est.normal <= 28 &&
    est.xray <= 28;
  if (!passed) notes.push('one or more scene gates failed');
  return { ...result, passed };
}

/* ------------------------------------------------------------------------------------------ */
/* suspensionPackagingProbe                                                                    */
/* ------------------------------------------------------------------------------------------ */

export const DEFAULT_PACKAGING_ROCKER_POSES: readonly (readonly [number, number, number, number])[] = Object.freeze([
  [0, 0, 0, 0], // static design ride
  [0.24, 0.24, 0.24, 0.24], // full symmetric bump compression
  [-0.24, -0.24, -0.24, -0.24], // full symmetric rebound droop
  [0.22, -0.22, 0.22, -0.22], // opposing roll articulation
]);

export interface PackagingProbeOptions {
  readonly spec?: SpecV3;
  /** Steering angles (deg) at which rack/tie-rod inner points are evaluated. */
  readonly steerDeg?: readonly number[];
  /** Sample every Nth vertex across ALL internal meshes (default 2, max recommended 2). */
  readonly stride?: number;
  /** Single rocker angle vector (rad) override; when omitted, static + full bump/rebound/roll poses are tested. */
  readonly rockerAngles?: readonly number[];
  /** Multiple dynamic rocker angle vectors (rad) to test in one sweep. */
  readonly rockerAngleSets?: readonly (readonly number[])[];
}

export function suspensionPackagingProbe(car: CarAssembly, options: PackagingProbeOptions = {}): SuspensionPackagingProbeResult {
  const spec = options.spec ?? car.spec;
  const parts = car.sourceParts.filter((p) => p.name.startsWith(ENVELOPE_PREFIX));
  const shells = parts.map((p) => deformedShell(p, spec));
  const stride = Math.max(1, options.stride ?? 2);
  const susp = car.suspension;
  const steerList = options.steerDeg ?? [0, 18, -18];
  const poseSets: readonly (readonly number[])[] = options.rockerAngleSets
    ? options.rockerAngleSets
    : options.rockerAngles
      ? [options.rockerAngles]
      : DEFAULT_PACKAGING_ROCKER_POSES;

  const points: { part: string; corner: number; p: [number, number, number] }[] = [];
  susp.getHardpointsBody(spec).forEach((h, i) => {
    points.push({ part: 'rocker-pivot', corner: i, p: [h.rocker.x, h.rocker.y, h.rocker.z] });
    points.push({ part: 'damper-mount', corner: i, p: [h.damper.x, h.damper.y, h.damper.z] });
    points.push({ part: 'push-tip', corner: i, p: [h.pushTip.x, h.pushTip.y, h.pushTip.z] });
    points.push({ part: 'damper-tip', corner: i, p: [h.damperTip.x, h.damperTip.y, h.damperTip.z] });
  });

  // Sample ALL internal geometry (`internalKit`, `dials`, `barsMesh`, `cylinders` including dampers,
  // steering rack, and ARB arms/droplinks) across static AND dynamic bump/rebound/roll rocker poses.
  for (let pIdx = 0; pIdx < poseSets.length; pIdx += 1) {
    const rockerAngles = poseSets[pIdx]!;
    const firstSteer = steerList[0] ?? 0;
    const posePoints = susp.getAllInternalGeometrySamplePoints(spec, {
      rockerAngles,
      steerDeg: firstSteer,
      stride,
    });
    for (const pt of posePoints) {
      // Static bars/dials do not depend on rockerAngles: sample them once (on pose 0).
      if (pIdx > 0 && (pt.part === 'internal-dials' || pt.part === 'internal-torsion-bar' || pt.part.startsWith('internal-arb-bar:'))) {
        continue;
      }
      points.push({
        part: pIdx === 0 ? pt.part : `${pt.part}@pose${pIdx}`,
        corner: pt.corner,
        p: pt.p,
      });
    }
  }

  // Steering rack cylinder + tie-rod inner points across ALL requested steer angles (0 / +-18 deg).
  for (const sd of steerList) {
    if (sd !== (steerList[0] ?? 0)) {
      const steerPoints = susp.getAllInternalGeometrySamplePoints(spec, {
        rockerAngles: poseSets[0]!,
        steerDeg: sd,
        stride,
      });
      for (const pt of steerPoints) {
        if (pt.part.startsWith('internal-steering-rack@')) {
          points.push(pt);
        }
      }
    }
    for (const c of susp.corners.filter((k) => k.front)) {
      const axis = c.wheelLocal.upper.clone().sub(c.wheelLocal.lower).normalize();
      const base = c.wheelLocal.track.clone().sub(c.wheelLocal.lower);
      const a = sd * DEG;
      const cosA = Math.cos(a);
      const sinA = Math.sin(a);
      const rot = base
        .clone()
        .multiplyScalar(cosA)
        .add(axis.clone().cross(base).multiplyScalar(sinA))
        .add(axis.clone().multiplyScalar(axis.dot(base) * (1 - cosA)))
        .add(c.wheelLocal.lower);
      const ry = rot.y * Math.cos(c.camber) - rot.z * Math.sin(c.camber);
      const rz = rot.y * Math.sin(c.camber) + rot.z * Math.cos(c.camber);
      const wx = spec.wheelbase / 2 + rot.x;
      const wy = spec.wheelRadius + ry;
      const wz = c.zSign * 0.5 * spec.trackFront + rz;
      const bt = c.body.track;
      const dF = spec.wheelbase / 2 - REF_DIMS.xF;
      const q = c.wheelLocal.track;
      const q0x = spec.wheelbase / 2 + q.x;
      const q0y = spec.wheelRadius + (q.y * Math.cos(c.camber) - q.z * Math.sin(c.camber));
      const q0z = c.zSign * 0.5 * spec.trackFront + (q.y * Math.sin(c.camber) + q.z * Math.cos(c.camber));
      const tieLen = Math.hypot(q0x - (bt.x + dF), q0y - bt.y, q0z - bt.z);
      const dx = bt.x + dF - wx;
      const dy = bt.y - wy;
      const inside = Math.max(0, tieLen * tieLen - dx * dx - dy * dy);
      const innerZ = wz - c.zSign * Math.sqrt(inside);
      points.push({ part: `tie-rod-inner@${sd}deg`, corner: c.index, p: [bt.x + dF, bt.y, innerZ] });
    }
  }

  const violations: SuspensionPackagingViolation[] = [];
  let outside = 0;
  let maxViolationMm = 0;
  let minClearanceMm = Infinity;
  for (const pt of points) {
    const px = pt.p[0];
    const py = pt.p[1];
    const pz = pt.p[2];
    let inside = false;
    for (const s of shells) {
      if (pointInsideShell(px, py, pz, s)) {
        inside = true;
        break;
      }
    }
    let best = Infinity;
    for (const s of shells) {
      const d = pointToShellDistance(px, py, pz, s);
      if (d < best) best = d;
    }
    const mm = best * 1000;
    if (inside) {
      if (mm < minClearanceMm) minClearanceMm = mm;
    } else {
      outside += 1;
      if (mm > maxViolationMm) maxViolationMm = mm;
      violations.push({ part: pt.part, corner: pt.corner, clearanceMm: -mm });
    }
  }
  return {
    passed: outside === 0,
    outside,
    checkedPoints: points.length,
    minClearanceMm: Number.isFinite(minClearanceMm) ? minClearanceMm : 0,
    maxViolationMm,
    violations: violations.slice(0, 64),
  };
}
