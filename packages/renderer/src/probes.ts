/**
 * probes.ts — R3-2 on-demand diagnostic probes.
 *
 * `sceneProbe` and `suspensionPackagingProbe` are NEVER invoked by buildCar / updateDims. They evaluate the
 * deformed GLB envelopes (CPU mirror of the shader graph, parity-tested against deformation.mjs) and the internal
 * suspension hardpoints/geometry across dimensions and steer, without any THREE.Raycaster (the legacy probes used
 * Raycaster; here a self-contained 3-ray parity test is used, which is also what the offline R2 gate uses).
 */
import type { SpecV3 } from '@fs01/protocol';
import type { SceneProbeResult, SuspensionPackagingProbeResult, SuspensionPackagingViolation } from './types';
import { ENVELOPE_PREFIX, deformSourcePartCPU, type CarAssembly, type SourcePart } from './car';
import { REF_DIMS, computeDeformUniformValues, deformVertexCPU, stayConstsFromManifest } from './shaders/bodyDeform';

const DEG = Math.PI / 180;

/* ------------------------------------------------------------------------------------------ */
/* Geometry utilities                                                                          */
/* ------------------------------------------------------------------------------------------ */

interface Shell {
  readonly name: string;
  readonly positions: Float32Array;
  readonly indices: Uint32Array;
  readonly min: [number, number, number];
  readonly max: [number, number, number];
}

function bounds(p: Float32Array): { min: [number, number, number]; max: [number, number, number] } {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3) {
    for (let k = 0; k < 3; k += 1) {
      const v = p[i + k]!;
      if (v < min[k]!) min[k] = v;
      if (v > max[k]!) max[k] = v;
    }
  }
  return { min, max };
}

const RAYS: readonly (readonly [number, number, number])[] = [
  [0.7310585786300049, 0.5210417360213879, 0.4400352490180614],
  [-0.4121384775933722, 0.8192752855131436, -0.3991341095935913],
  [0.2890193763097254, -0.3710248715880551, 0.8830592107771001],
].map((d) => {
  const l = Math.hypot(d[0]!, d[1]!, d[2]!);
  return [d[0]! / l, d[1]! / l, d[2]! / l] as const;
});

/** Exact Möller–Trumbore 3-ray parity inside-closed-mesh test (majority vote >= 2/3). */
export function pointInsideShell(px: number, py: number, pz: number, shell: Shell, margin = 0): boolean {
  const { min, max } = shell;
  if (px < min[0] - margin || px > max[0] + margin || py < min[1] - margin || py > max[1] + margin || pz < min[2] - margin || pz > max[2] + margin) {
    return false;
  }
  const pos = shell.positions;
  const idx = shell.indices;
  let votes = 0;
  for (let r = 0; r < 3; r += 1) {
    const dir = RAYS[r]!;
    const dx = dir[0];
    const dy = dir[1];
    const dz = dir[2];
    let hits = 0;
    for (let i = 0; i < idx.length; i += 3) {
      const ia = idx[i]! * 3;
      const ib = idx[i + 1]! * 3;
      const ic = idx[i + 2]! * 3;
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
      if (a > -1e-12 && a < 1e-12) continue;
      const f = 1 / a;
      const sx = px - ax;
      const sy = py - ay;
      const sz = pz - az;
      const u = f * (sx * hx + sy * hy + sz * hz);
      if (u < 0 || u > 1) continue;
      const qx = sy * e1z - sz * e1y;
      const qy = sz * e1x - sx * e1z;
      const qz = sx * e1y - sy * e1x;
      const v = f * (dx * qx + dy * qy + dz * qz);
      if (v < 0 || u + v > 1) continue;
      const t = f * (e2x * qx + e2y * qy + e2z * qz);
      if (t > 1e-9) hits += 1;
    }
    if ((hits & 1) === 1) votes += 1;
  }
  return votes >= 2;
}

const byName = (parts: readonly SourcePart[], name: string): SourcePart => {
  const p = parts.find((q) => q.name === name);
  if (!p) throw new Error(`probe: missing source part ${name}`);
  return p;
};

function deformedShell(part: SourcePart, spec: SpecV3, aero: readonly [number, number] = [0, 0]): Shell {
  const positions = deformSourcePartCPU(part, spec, aero);
  const b = bounds(positions);
  return { name: part.name, positions, indices: part.index, min: b.min, max: b.max };
}

/* ------------------------------------------------------------------------------------------ */
/* sceneProbe                                                                                  */
/* ------------------------------------------------------------------------------------------ */

export interface SceneProbeOptions {
  /** Evaluate a different spec than the car's current one (used for dimension sweeps). */
  readonly spec?: SpecV3;
  /** Decal-vs-host parity vertex stride (1 = all vertices). */
  readonly decalStride?: number;
  readonly steerDeg?: readonly number[];
  readonly rearWingAeroRad?: number;
}

/** Analytic active-flap underside (mirrors deformation.mjs `analyzeRearWingDecalPositions`). */
function rearWingDecalMaxErrMm(part: SourcePart, spec: SpecV3): number {
  const rss = computeDeformUniformValues(spec).rearSpanScale;
  const chord = 0.124;
  const thickness = 0.011;
  const camber = 0.052;
  const spanCamber = 0.008;
  const halfSpan = 0.511 * rss;
  const verticalOffset = 0.0028;
  let maxErr = 0;
  const n = part.position.length / 3;
  for (let i = 0; i < n; i += 1) {
    // flap-local deformed position: z scaled by rearSpanScale (aero rotation is rigid, does not change local error)
    const x = part.position[i * 3]!;
    const y = part.position[i * 3 + 1]!;
    const z = part.position[i * 3 + 2]! * rss;
    const fracZ = z / halfSpan;
    const u = (spanCamber * fracZ * fracZ - x) / chord;
    if (!(u >= 0.15 && u <= 0.89)) {
      maxErr = Math.max(maxErr, 1);
      continue;
    }
    const sq = Math.sqrt(u);
    const yc = -camber * chord * 4 * u * (1 - u) * (1 - 0.15 * u);
    const yt = 0.5 * thickness * (2.969 * sq - 1.26 * u - 3.516 * u * u + 2.843 * u * u * u - 1.015 * u ** 4);
    const surfaceY = yc - yt + spanCamber * fracZ * fracZ;
    maxErr = Math.max(maxErr, Math.abs(surfaceY - y - verticalOffset));
  }
  return maxErr * 1000;
}

export function sceneProbe(car: CarAssembly, options: SceneProbeOptions = {}): SceneProbeResult {
  const spec = options.spec ?? car.spec;
  const parts = car.sourceParts;
  const aeroRear = options.rearWingAeroRad ?? 0;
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

  // rear floor stays: weight coverage + anchor read-back error.
  const stays = byName(parts, 'rear-floor-stays');
  const stayPos = deformSourcePartCPU(stays, spec);
  const stayC = stayConstsFromManifest(stays.node.dualZone ?? null);
  let floorStayMisses = 0;
  let rearFloorStaysMaxErrMm = 0;
  for (const side of [-1, 1]) {
    let wMin = Infinity;
    let wMax = -Infinity;
    for (let i = 0; i < stays.position.length / 3; i += 1) {
      const z = stays.position[i * 3 + 2]!;
      if ((z < 0 ? -1 : 1) !== side) continue;
      const w = stays.weight ? stays.weight[i]! : 0;
      wMin = Math.min(wMin, w);
      wMax = Math.max(wMax, w);
    }
    if (!(wMin <= 0.02 && wMax >= 0.98)) floorStayMisses += 1;
    // anchors in deformed space: stayA (bridge), stayB (bodyRearBridge)
    const a = deformVertexCPU(6, [stayC.stayA.refX, stayC.stayA.refY, side * stayC.stayA.floorRefAbsZ], spec).position;
    a[2] += side * stayC.stayA.zInsetM; // stayA = [fPt.x, refY, fPt.z + sign * zInsetM]
    const b = deformVertexCPU(2, [stayC.stayB.refX, stayC.stayB.refY, side * stayC.stayB.refAbsZ], spec).position;
    const T = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const len = Math.hypot(T[0]!, T[1]!, T[2]!) || 1;
    const Tn = [T[0]! / len, T[1]! / len, T[2]! / len];
    for (let i = 0; i < stays.position.length / 3; i += 1) {
      const z = stays.position[i * 3 + 2]!;
      if ((z < 0 ? -1 : 1) !== side || !stays.weight) continue;
      const w = stays.weight[i]!;
      if (w > 0.002 && w < 0.998) continue;
      const rel = [stayPos[i * 3]! - a[0], stayPos[i * 3 + 1]! - a[1], stayPos[i * 3 + 2]! - a[2]];
      const along = rel[0]! * Tn[0]! + rel[1]! * Tn[1]! + rel[2]! * Tn[2]!;
      const expected = w * len;
      rearFloorStaysMaxErrMm = Math.max(rearFloorStaysMaxErrMm, Math.abs(along - expected) * 1000);
    }
  }

  const rwDecal = byName(parts, 'rear-wing-decal');
  const rearWingDecalErr = rearWingDecalMaxErrMm(rwDecal, spec);
  void aeroRear;

  // decal burial against deformed host shells.
  const stride = Math.max(1, options.decalStride ?? 3);
  const shellCache = new Map<string, Shell>();
  const hostOf = (name: string): Shell => {
    let s = shellCache.get(name);
    if (!s) {
      s = deformedShell(byName(parts, name), spec);
      shellCache.set(name, s);
    }
    return s;
  };
  let quantizedDecalBuriedVertices = 0;
  for (const p of parts) {
    if (p.role !== 'decalPatch' || p.name === 'rear-wing-decal') continue;
    const hosts = (p.node.hostShells ?? []).map(hostOf);
    if (!hosts.length) continue;
    const dp = deformSourcePartCPU(p, spec, [0, 0], { stride });
    for (let i = 0; i < dp.length; i += 3) {
      for (const h of hosts) {
        if (pointInsideShell(dp[i]!, dp[i + 1]!, dp[i + 2]!, h)) {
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

export interface PackagingProbeOptions {
  readonly spec?: SpecV3;
  /** Steering angles (deg) at which rack/tie-rod inner points are evaluated. */
  readonly steerDeg?: readonly number[];
  /** Sample every Nth internal-kit vertex. */
  readonly stride?: number;
  /** Optional rocker angles (rad) applied to the rocker plates (default static design angle 0). */
  readonly rockerAngles?: readonly number[];
}

export function suspensionPackagingProbe(car: CarAssembly, options: PackagingProbeOptions = {}): SuspensionPackagingProbeResult {
  const spec = options.spec ?? car.spec;
  const parts = car.sourceParts.filter((p) => p.name.startsWith(ENVELOPE_PREFIX));
  const shells = parts.map((p) => deformedShell(p, spec));
  const stride = Math.max(1, options.stride ?? 7);
  const susp = car.suspension;

  const points: { part: string; corner: number; p: [number, number, number] }[] = [];
  susp.getHardpointsBody(spec).forEach((h, i) => {
    points.push({ part: 'rocker-pivot', corner: i, p: [h.rocker.x, h.rocker.y, h.rocker.z] });
    points.push({ part: 'damper-mount', corner: i, p: [h.damper.x, h.damper.y, h.damper.z] });
    points.push({ part: 'push-tip', corner: i, p: [h.pushTip.x, h.pushTip.y, h.pushTip.z] });
    points.push({ part: 'damper-tip', corner: i, p: [h.damperTip.x, h.damperTip.y, h.damperTip.z] });
  });
  const kit = susp.getInternalSamplePoints(spec, options.rockerAngles ?? [0, 0, 0, 0]);
  for (let i = 0; i < kit.length / 3; i += stride) points.push({ part: 'internal-kit', corner: -1, p: [kit[i * 3]!, kit[i * 3 + 1]!, kit[i * 3 + 2]!] });

  // rack inner points for each steer angle: rotate the front wheel track joint about the kingpin axis.
  for (const sd of options.steerDeg ?? [0, 18, -18]) {
    for (const c of susp.corners.filter((k) => k.front)) {
      const axis = c.wheelLocal.upper.clone().sub(c.wheelLocal.lower).normalize();
      const base = c.wheelLocal.track.clone().sub(c.wheelLocal.lower);
      const a = sd * DEG;
      // Rodrigues rotation of `base` about `axis` by a.
      const cosA = Math.cos(a);
      const sinA = Math.sin(a);
      const rot = base
        .clone()
        .multiplyScalar(cosA)
        .add(axis.clone().cross(base).multiplyScalar(sinA))
        .add(axis.clone().multiplyScalar(axis.dot(base) * (1 - cosA)))
        .add(c.wheelLocal.lower);
      const qRest = { x: Math.sin(c.camber / 2), y: 0, z: 0, w: Math.cos(c.camber / 2) };
      // apply restQuat (rotation about X) + restCenter
      const ry = rot.y * Math.cos(c.camber) - rot.z * Math.sin(c.camber);
      const rz = rot.y * Math.sin(c.camber) + rot.z * Math.cos(c.camber);
      void qRest;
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
    let inside = false;
    for (const s of shells) {
      if (pointInsideShell(pt.p[0], pt.p[1], pt.p[2], s)) {
        inside = true;
        break;
      }
    }
    // nearest-vertex distance (upper bound of surface distance) for reporting.
    let best = Infinity;
    for (const s of shells) {
      const pos = s.positions;
      for (let i = 0; i < pos.length; i += 3) {
        const d = Math.hypot(pos[i]! - pt.p[0], pos[i + 1]! - pt.p[1], pos[i + 2]! - pt.p[2]);
        if (d < best) best = d;
      }
    }
    const mm = best * 1000;
    if (inside) {
      minClearanceMm = Math.min(minClearanceMm, mm);
    } else {
      outside += 1;
      maxViolationMm = Math.max(maxViolationMm, mm);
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
