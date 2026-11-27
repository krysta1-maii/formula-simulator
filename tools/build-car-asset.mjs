#!/usr/bin/env node
/**
 * Offline High-Detail Ground-Effect F1 Surface Baker & Quantized Compressor.
 *
 * Generates sculpted modern F1 bodywork sub-meshes using Catmull-Rom lofting,
 * asymmetric superellipse / Bezier cross-sections, swept 3D gull-wing/spoon
 * airfoils and curved endplates, then quantizes positions (Uint16 AABB),
 * encodes smooth normals (Octahedral Int8x2), delta-encodes indices and
 * deflate-compresses the binary pack into src/js/18-car-asset.js.
 *
 * Preserves the four watertight suspension packaging envelopes
 * (envelope-monocoque, envelope-engine-cover, envelope-gearbox,
 * envelope-rear-carrier) so internal rockers, coilovers and ARBs stay 100%
 * enclosed across all supported wheelbases (3.20..3.90 m).
 */
import { writeFileSync } from 'node:fs';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const OUT_FILE = join(ROOT, 'src/js/18-car-asset.js');
export const CAR_ASSET_OUT = OUT_FILE;

const TAU = Math.PI * 2;
const REF = Object.freeze({
  L: 3.55,
  xF: 1.775,
  xR: -1.775,
  tf: 1.62,
  tr: 1.58,
  frontWingSpan: 1.90, // tf + 0.28
  rearWingHalfSpan: 0.57 // clamp(tr/2 - 0.22, 0.44, 0.58)
});

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function smoothstep(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Catmull-Rom 1D interpolation on sorted keyframes [{x, ...}]. */
function sampleTrack(keys, x, fields) {
  if (x <= keys[0].x) {
    const out = { x };
    for (const f of fields) out[f] = keys[0][f];
    return out;
  }
  const last = keys[keys.length - 1];
  if (x >= last.x) {
    const out = { x };
    for (const f of fields) out[f] = last[f];
    return out;
  }
  let i = 0;
  while (i < keys.length - 2 && x > keys[i + 1].x) i += 1;
  const k0 = keys[Math.max(0, i - 1)];
  const k1 = keys[i];
  const k2 = keys[i + 1];
  const k3 = keys[Math.min(keys.length - 1, i + 2)];
  const span = Math.max(1e-9, k2.x - k1.x);
  const t = clamp((x - k1.x) / span, 0, 1);
  const t2 = t * t;
  const t3 = t2 * t;
  const out = { x };
  for (const f of fields) {
    const p0 = k0[f], p1 = k1[f], p2 = k2[f], p3 = k3[f];
    // Monotone-clamped Catmull-Rom tangent to avoid overshoots on packaging boundaries.
    const m1 = 0.5 * (p2 - p0);
    const m2 = 0.5 * (p3 - p1);
    const val = (2 * t3 - 3 * t2 + 1) * p1 + (t3 - 2 * t2 + t) * m1 + (-2 * t3 + 3 * t2) * p2 + (t3 - t2) * m2;
    const lo = Math.min(p1, p2) - Math.abs(p2 - p1) * 0.12;
    const hi = Math.max(p1, p2) + Math.abs(p2 - p1) * 0.12;
    out[f] = clamp(val, lo, hi);
  }
  return out;
}

/** Compute smooth per-vertex area-weighted normals. */
function computeNormals(positions, indices) {
  const n = positions.length;
  const normals = new Float32Array(n);
  for (let i = 0; i < indices.length; i += 3) {
    const ia = indices[i] * 3;
    const ib = indices[i + 1] * 3;
    const ic = indices[i + 2] * 3;
    const ax = positions[ia], ay = positions[ia + 1], az = positions[ia + 2];
    const bx = positions[ib], by = positions[ib + 1], bz = positions[ib + 2];
    const cx = positions[ic], cy = positions[ic + 1], cz = positions[ic + 2];
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    normals[ia] += nx; normals[ia + 1] += ny; normals[ia + 2] += nz;
    normals[ib] += nx; normals[ib + 1] += ny; normals[ib + 2] += nz;
    normals[ic] += nx; normals[ic + 1] += ny; normals[ic + 2] += nz;
  }
  for (let i = 0; i < n; i += 3) {
    const len = Math.hypot(normals[i], normals[i + 1], normals[i + 2]) || 1;
    normals[i] /= len;
    normals[i + 1] /= len;
    normals[i + 2] /= len;
  }
  return normals;
}

/**
 * Watertight sculpted loft builder along X.
 * ringFn(sample, angle) returns [x, y, z].
 * Winding matches Three.js outward normals when rings advance in +X and angle sweeps 0..2pi (cos=Z, sin=Y).
 */
function buildSculptedLoft(samples, segs, ringFn, { capStart = true, capEnd = true, capMode = 'fan' } = {}) {
  const positions = [];
  const indices = [];
  const count = samples.length;

  for (let s = 0; s < count; s += 1) {
    const sample = samples[s];
    for (let j = 0; j < segs; j += 1) {
      const angle = (j / segs) * TAU;
      const p = ringFn(sample, angle);
      positions.push(p[0], p[1], p[2]);
    }
  }

  for (let s = 0; s < count - 1; s += 1) {
    const rowA = s * segs;
    const rowB = (s + 1) * segs;
    for (let j = 0; j < segs; j += 1) {
      const next = (j + 1) % segs;
      const a = rowA + j, an = rowA + next;
      const b = rowB + j, bn = rowB + next;
      indices.push(a, b, bn, a, bn, an);
    }
  }

  const addCap = (ringIndex, reverse) => {
    const srcBase = ringIndex * segs;
    // Duplicate ring vertices so flat end-cap normals never pollute smooth side-wall normals.
    const capBase = positions.length / 3;
    let cx = 0, cy = 0, cz = 0;
    for (let j = 0; j < segs; j += 1) {
      const px = positions[(srcBase + j) * 3];
      const py = positions[(srcBase + j) * 3 + 1];
      const pz = positions[(srcBase + j) * 3 + 2];
      positions.push(px, py, pz);
      cx += px; cy += py; cz += pz;
    }
    if (capMode === 'strip' && segs >= 4 && segs % 2 === 0) {
      // Pair upper/lower profile vertices across the section width (safe for non-convex U-shapes).
      const half = segs / 2;
      const pushTri = (a, b, c) => {
        if (reverse) indices.push(a, c, b);
        else indices.push(a, b, c);
      };
      pushTri(capBase, capBase + 1, capBase + segs - 1);
      for (let k = 1; k < half - 1; k += 1) {
        const top0 = capBase + k;
        const top1 = capBase + k + 1;
        const bot0 = capBase + (segs - k);
        const bot1 = capBase + (segs - (k + 1));
        pushTri(top0, top1, bot1);
        pushTri(top0, bot1, bot0);
      }
      pushTri(capBase + half - 1, capBase + half, capBase + half + 1);
      return;
    }
    const centerIdx = positions.length / 3;
    positions.push(cx / segs, cy / segs, cz / segs);
    for (let j = 0; j < segs; j += 1) {
      const a = capBase + j;
      const an = capBase + ((j + 1) % segs);
      if (reverse) indices.push(centerIdx, an, a);
      else indices.push(centerIdx, a, an);
    }
  };

  if (capStart) addCap(0, false);
  if (capEnd) addCap(count - 1, true);

  return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}

/** Mirror a mesh across Z = 0, reversing triangle winding so normals stay outward. */
function mirrorZ(mesh) {
  const pos = new Float32Array(mesh.positions.length);
  for (let i = 0; i < pos.length; i += 3) {
    pos[i] = mesh.positions[i];
    pos[i + 1] = mesh.positions[i + 1];
    pos[i + 2] = -mesh.positions[i + 2];
  }
  const idx = new Uint32Array(mesh.indices.length);
  for (let i = 0; i < idx.length; i += 3) {
    idx[i] = mesh.indices[i];
    idx[i + 1] = mesh.indices[i + 2];
    idx[i + 2] = mesh.indices[i + 1];
  }
  return { positions: pos, indices: idx };
}

/** Merge multiple {positions, indices} parts into one mesh. */
function mergeMeshes(list) {
  let totalV = 0, totalI = 0;
  for (const m of list) {
    totalV += m.positions.length;
    totalI += m.indices.length;
  }
  const positions = new Float32Array(totalV);
  const indices = new Uint32Array(totalI);
  let vOff = 0, iOff = 0, vBase = 0;
  for (const m of list) {
    positions.set(m.positions, vOff);
    for (let i = 0; i < m.indices.length; i += 1) {
      indices[iOff + i] = m.indices[i] + vBase;
    }
    vBase += m.positions.length / 3;
    vOff += m.positions.length;
    iOff += m.indices.length;
  }
  return { positions, indices };
}

/* ========================= 1. ENVELOPE MONOCOQUE ========================= */
function buildMonocoqueMesh() {
  // Ordered from rear (-X) to nose tip (+X) relative to REF.xF.
  // Carefully maintains full packaging margin around front rockers (xF-0.33, y=0.476, z=±0.17),
  // front dampers (xF-0.82, y=0.407, z=±0.107) and steering rack (xF-0.10, y=0.256, z=±0.25).
  const keys = [
    { dx: -3.12, w: 0.115, y0: 0.145, y1: 0.325, eTop: 0.85, eBot: 0.88, sh: 0.00 },
    { dx: -2.82, w: 0.225, y0: 0.105, y1: 0.435, eTop: 0.78, eBot: 0.82, sh: 0.02 },
    { dx: -2.45, w: 0.345, y0: 0.080, y1: 0.555, eTop: 0.72, eBot: 0.76, sh: 0.04 },
    { dx: -2.10, w: 0.455, y0: 0.068, y1: 0.625, eTop: 0.66, eBot: 0.72, sh: 0.05 },
    { dx: -1.75, w: 0.545, y0: 0.060, y1: 0.654, eTop: 0.62, eBot: 0.68, sh: 0.05 },
    { dx: -1.42, w: 0.562, y0: 0.062, y1: 0.652, eTop: 0.62, eBot: 0.68, sh: 0.05 },
    { dx: -1.12, w: 0.532, y0: 0.066, y1: 0.630, eTop: 0.64, eBot: 0.70, sh: 0.045 },
    { dx: -0.78, w: 0.472, y0: 0.072, y1: 0.606, eTop: 0.66, eBot: 0.72, sh: 0.04 },
    { dx: -0.44, w: 0.405, y0: 0.080, y1: 0.562, eTop: 0.68, eBot: 0.74, sh: 0.035 },
    { dx: -0.14, w: 0.325, y0: 0.095, y1: 0.502, eTop: 0.70, eBot: 0.76, sh: 0.025 },
    { dx: 0.16,  w: 0.242, y0: 0.112, y1: 0.422, eTop: 0.74, eBot: 0.78, sh: 0.015 },
    { dx: 0.44,  w: 0.162, y0: 0.125, y1: 0.342, eTop: 0.78, eBot: 0.82, sh: 0.008 },
    { dx: 0.68,  w: 0.108, y0: 0.118, y1: 0.258, eTop: 0.84, eBot: 0.88, sh: 0.00 },
    { dx: 0.84,  w: 0.072, y0: 0.102, y1: 0.188, eTop: 0.90, eBot: 0.92, sh: 0.00 },
    { dx: 0.91,  w: 0.036, y0: 0.096, y1: 0.132, eTop: 0.96, eBot: 0.96, sh: 0.00 }
  ].map((k) => ({ x: REF.xF + k.dx, ...k }));

  const fields = ['w', 'y0', 'y1', 'eTop', 'eBot', 'sh'];
  const stations = 44;
  const xMin = keys[0].x, xMax = keys[keys.length - 1].x;
  const samples = [];
  for (let i = 0; i <= stations; i += 1) {
    // Cluster extra rings near the sculpted drooping nose tip.
    const u = i / stations;
    const warped = u < 0.7 ? u : 0.7 + Math.pow((u - 0.7) / 0.3, 0.85) * 0.3;
    const x = lerp(xMin, xMax, warped);
    samples.push(sampleTrack(keys, x, fields));
  }

  return buildSculptedLoft(samples, 44, (s, angle) => {
    const cz = Math.cos(angle);
    const sy = Math.sin(angle);
    const yc = (s.y0 + s.y1) * 0.5;
    const h = (s.y1 - s.y0) * 0.5;
    const e = sy >= 0 ? s.eTop : s.eBot;
    // Modern F1 slight upper-shoulder fullness and gentle keel taper at bottom.
    const bottomTaper = sy < 0 ? 1 - 0.08 * (-sy) : 1 + s.sh * Math.sin(Math.min(1, sy) * Math.PI);
    const z = s.w * bottomTaper * Math.sign(cz) * Math.pow(Math.abs(cz), e);
    const y = yc + h * Math.sign(sy) * Math.pow(Math.abs(sy), e);
    return [s.x, y, z];
  });
}

/* ========================= 2. ENVELOPE ENGINE COVER (INTEGRATED AIRBOX) ========================= */
function buildEngineCoverMesh() {
  // Smoothly integrates the roll-hoop teardrop airbox into a sculpted gullwing engine cover
  // eliminating the blocky rotated cube airbox seam.
  const keys = [
    { dx: -3.50, w: 0.048, y0: 0.215, y1: 0.340, eTop: 0.90, crown: 0.00 },
    { dx: -3.26, w: 0.095, y0: 0.235, y1: 0.475, eTop: 0.80, crown: 0.015 },
    { dx: -2.95, w: 0.155, y0: 0.280, y1: 0.635, eTop: 0.74, crown: 0.025 },
    { dx: -2.62, w: 0.215, y0: 0.345, y1: 0.755, eTop: 0.70, crown: 0.032 },
    { dx: -2.32, w: 0.255, y0: 0.415, y1: 0.875, eTop: 0.72, crown: 0.040 },
    { dx: -2.14, w: 0.250, y0: 0.470, y1: 0.935, eTop: 0.78, crown: 0.035 },
    { dx: -2.02, w: 0.225, y0: 0.515, y1: 0.910, eTop: 0.82, crown: 0.020 },
    { dx: -1.84, w: 0.265, y0: 0.545, y1: 0.760, eTop: 0.76, crown: 0.005 },
    { dx: -1.62, w: 0.240, y0: 0.575, y1: 0.695, eTop: 0.82, crown: 0.00 }
  ].map((k) => ({ x: REF.xF + k.dx, ...k }));

  const fields = ['w', 'y0', 'y1', 'eTop', 'crown'];
  const stations = 36;
  const xMin = keys[0].x, xMax = keys[keys.length - 1].x;
  const samples = [];
  for (let i = 0; i <= stations; i += 1) {
    samples.push(sampleTrack(keys, lerp(xMin, xMax, i / stations), fields));
  }

  return buildSculptedLoft(samples, 38, (s, angle) => {
    const cz = Math.cos(angle);
    const sy = Math.sin(angle);
    const yc = (s.y0 + s.y1) * 0.5;
    const h = (s.y1 - s.y0) * 0.5;
    // Teardrop narrowing near the airbox crown (sy > 0.2) for authentic F1 roll-hoop silhouette.
    const teardrop = sy > 0 ? 1 - 0.26 * Math.pow(sy, 1.3) : 1 + 0.06 * (-sy);
    const z = s.w * teardrop * Math.sign(cz) * Math.pow(Math.abs(cz), s.eTop);
    const spineBoost = sy > 0.55 ? s.crown * Math.pow((sy - 0.55) / 0.45, 1.6) : 0;
    const y = yc + h * Math.sign(sy) * Math.pow(Math.abs(sy), s.eTop) + spineBoost;
    return [s.x, y, z];
  });
}

/* ========================= 3 & 4. ENVELOPE GEARBOX & REAR CARRIER ========================= */
function buildGearboxMesh() {
  // Smooth beveled structural carbon bellhousing anchored to REF.xR (rear zone, extended by runtime wheelbase).
  const keys = [
    { dx: -0.02, w: 0.175, y0: 0.140, y1: 0.440, e: 0.46 },
    { dx: 0.10,  w: 0.180, y0: 0.135, y1: 0.448, e: 0.42 },
    { dx: 0.42,  w: 0.182, y0: 0.135, y1: 0.452, e: 0.42 },
    { dx: 0.72,  w: 0.175, y0: 0.145, y1: 0.445, e: 0.46 },
    { dx: 0.82,  w: 0.145, y0: 0.170, y1: 0.425, e: 0.55 }
  ].map((k) => ({ x: REF.xR + k.dx, ...k }));

  const fields = ['w', 'y0', 'y1', 'e'];
  const samples = [];
  for (let i = 0; i <= 14; i += 1) {
    samples.push(sampleTrack(keys, lerp(keys[0].x, keys[keys.length - 1].x, i / 14), fields));
  }
  return buildSculptedLoft(samples, 28, (s, angle) => {
    const cz = Math.cos(angle), sy = Math.sin(angle);
    const yc = (s.y0 + s.y1) * 0.5, h = (s.y1 - s.y0) * 0.5;
    return [
      s.x,
      yc + h * Math.sign(sy) * Math.pow(Math.abs(sy), s.e),
      s.w * Math.sign(cz) * Math.pow(Math.abs(cz), s.e)
    ];
  });
}

function buildRearCarrierMesh() {
  // Sculpted rear suspension structural cassette enclosing rear rockers (xR+0.23, y=0.22, z=±0.075),
  // rear ARB and inboard upper/lower wishbone mounts.
  const keys = [
    { dx: -0.45, w: 0.135, y0: 0.155, y1: 0.455, e: 0.50 },
    { dx: -0.34, w: 0.155, y0: 0.130, y1: 0.490, e: 0.42 },
    { dx: 0.05,  w: 0.160, y0: 0.128, y1: 0.492, e: 0.42 },
    { dx: 0.28,  w: 0.155, y0: 0.132, y1: 0.470, e: 0.45 },
    { dx: 0.34,  w: 0.125, y0: 0.165, y1: 0.440, e: 0.55 }
  ].map((k) => ({ x: REF.xR + k.dx, ...k }));

  const fields = ['w', 'y0', 'y1', 'e'];
  const samples = [];
  for (let i = 0; i <= 12; i += 1) {
    samples.push(sampleTrack(keys, lerp(keys[0].x, keys[keys.length - 1].x, i / 12), fields));
  }
  return buildSculptedLoft(samples, 28, (s, angle) => {
    const cz = Math.cos(angle), sy = Math.sin(angle);
    const yc = (s.y0 + s.y1) * 0.5, h = (s.y1 - s.y0) * 0.5;
    return [
      s.x,
      yc + h * Math.sign(sy) * Math.pow(Math.abs(sy), s.e),
      s.w * Math.sign(cz) * Math.pow(Math.abs(cz), s.e)
    ];
  });
}

/* ========================= 5. SCULPTED DOWNWASH SIDEPODS (RIGHT + MIRROR LEFT) ========================= */
function buildSidepodRightMesh() {
  // Modern ground-effect F1 sidepod (Red Bull / McLaren inspired):
  // High forward-swept radiator inlet lip with deep lower undercut, broad rounded shoulder,
  // and sweeping downwash waterslide ramp into the coke-bottle rear.
  const keys = [
    { dx: -3.44, w: 0.080, y0: 0.095, y1: 0.255, zc: 0.365, undercut: 0.02, trough: 0.00 },
    { dx: -3.16, w: 0.155, y0: 0.075, y1: 0.365, zc: 0.445, undercut: 0.06, trough: 0.022 },
    { dx: -2.84, w: 0.240, y0: 0.070, y1: 0.480, zc: 0.525, undercut: 0.10, trough: 0.032 },
    { dx: -2.48, w: 0.295, y0: 0.072, y1: 0.562, zc: 0.565, undercut: 0.14, trough: 0.026 },
    { dx: -2.10, w: 0.312, y0: 0.080, y1: 0.592, zc: 0.560, undercut: 0.22, trough: 0.014 },
    { dx: -1.78, w: 0.270, y0: 0.120, y1: 0.585, zc: 0.515, undercut: 0.34, trough: 0.004 },
    { dx: -1.55, w: 0.195, y0: 0.205, y1: 0.555, zc: 0.455, undercut: 0.42, trough: 0.00 },
    { dx: -1.42, w: 0.145, y0: 0.285, y1: 0.525, zc: 0.425, undercut: 0.35, trough: 0.00 },
    { dx: -1.36, w: 0.095, y0: 0.340, y1: 0.495, zc: 0.415, undercut: 0.20, trough: 0.00 }
  ].map((k) => ({ x: REF.xF + k.dx, ...k }));

  const fields = ['w', 'y0', 'y1', 'zc', 'undercut', 'trough'];
  const stations = 34;
  const xMin = keys[0].x, xMax = keys[keys.length - 1].x;
  const samples = [];
  for (let i = 0; i <= stations; i += 1) {
    samples.push(sampleTrack(keys, lerp(xMin, xMax, i / stations), fields));
  }

  return buildSculptedLoft(samples, 36, (s, angle) => {
    const cz = Math.cos(angle);
    const sy = Math.sin(angle);
    const yc = (s.y0 + s.y1) * 0.5;
    const h = (s.y1 - s.y0) * 0.5;
    const e = 0.64;
    let dz = s.w * Math.sign(cz) * Math.pow(Math.abs(cz), e);
    let dy = h * Math.sign(sy) * Math.pow(Math.abs(sy), e);

    // Sculpt deep lower-outer undercut channel (cz > 0, sy < 0)
    if (cz > 0 && sy < 0) {
      const uMask = Math.pow(cz, 0.85) * Math.pow(-sy, 0.75);
      dz -= s.w * s.undercut * 0.62 * uMask;
      dy += h * s.undercut * 0.38 * uMask;
    }
    // Sculpt subtle top downwash waterslide gully near mid-width (sy > 0.45)
    if (sy > 0.45 && Math.abs(cz) < 0.75) {
      const gMask = Math.pow((sy - 0.45) / 0.55, 1.3) * Math.cos((cz / 0.75) * Math.PI * 0.5);
      dy -= s.trough * gMask;
    }
    return [s.x, yc + dy, s.zc + dz];
  });
}

/* ========================= 6. SCULPTED 3D FRONT WING MAIN + FLAP1 & ROLLED ENDPLATES ========================= */
function buildSweptAirfoilMesh({
  xCenter, yCenter, chordCenter, chordTip, halfSpan, thickness,
  angleCenter, angleTip, sweepBack, anhedralDip, tipRise,
  spanSegs = 28, profileSegs = 20, direction = 1
}) {
  // Builds a closed 3D swept, cambered, variable-chord/twist wing element along Z in [-halfSpan, +halfSpan].
  const positions = [];
  const indices = [];

  for (let s = 0; s <= spanSegs; s += 1) {
    const u = (s / spanSegs) * 2 - 1; // -1..+1
    const au = Math.abs(u);
    const z = u * halfSpan;
    // Smooth spanwise sweep, gull-wing anhedral near nose, graceful rise toward tip.
    const xLead = xCenter - sweepBack * Math.pow(au, 1.55);
    const ySpan = yCenter - anhedralDip * Math.cos(Math.min(1, au * 2.2) * Math.PI * 0.5) + tipRise * Math.pow(au, 2.2);
    const chord = lerp(chordCenter, chordTip, Math.pow(au, 1.3));
    const angle = lerp(angleCenter, angleTip, au);
    const ca = Math.cos(angle), sa = Math.sin(angle);

    for (let j = 0; j < profileSegs; j += 1) {
      const th = (j / profileSegs) * TAU;
      // Airfoil parametric loop: t in [0, 1] along chord, upper for sin>=0, lower for sin<0.
      const t = 0.5 * (1 - Math.cos(th));
      const isUpper = Math.sin(th) >= 0;
      const camber = Math.sin(t * Math.PI) * thickness * 0.65;
      const halfT = thickness * 0.52 * (1.42 * Math.sqrt(Math.max(0.001, t)) - 0.58 * t - 0.65 * t * t - 0.16 * t * t * t);
      const lx = direction * (t - 0.25) * chord;
      const ly = camber + (isUpper ? halfT : -halfT * 0.72);
      const rx = lx * ca - ly * sa;
      const ry = lx * sa + ly * ca;
      positions.push(xLead + rx, ySpan + ry, z);
    }
  }

  for (let s = 0; s < spanSegs; s += 1) {
    const rowA = s * profileSegs;
    const rowB = (s + 1) * profileSegs;
    for (let j = 0; j < profileSegs; j += 1) {
      const next = (j + 1) % profileSegs;
      const a = rowA + j, an = rowA + next;
      const b = rowB + j, bn = rowB + next;
      if (direction < 0) indices.push(a, an, bn, a, bn, b);
      else indices.push(a, bn, an, a, b, bn);
    }
  }

  // Pair upper/lower airfoil profile points with dedicated cap vertices so cambered
  // (non-convex) airfoils never self-fold and end-cap normals stay crisp and outward.
  const capSpan = (sIdx, isEnd) => {
    const srcBase = sIdx * profileSegs;
    const capBase = positions.length / 3;
    for (let j = 0; j < profileSegs; j += 1) {
      positions.push(
        positions[(srcBase + j) * 3],
        positions[(srcBase + j) * 3 + 1],
        positions[(srcBase + j) * 3 + 2]
      );
    }
    const half = profileSegs / 2;
    // For direction < 0, (top0, top1, bot1) points +Z (outward at isEnd=true); flip for -Z.
    const flip = direction < 0 ? !isEnd : isEnd;
    const pushTri = (a, b, c) => {
      if (flip) indices.push(a, c, b);
      else indices.push(a, b, c);
    };
    pushTri(capBase, capBase + 1, capBase + profileSegs - 1);
    for (let k = 1; k < half - 1; k += 1) {
      const top0 = capBase + k;
      const top1 = capBase + k + 1;
      const bot0 = capBase + (profileSegs - k);
      const bot1 = capBase + (profileSegs - (k + 1));
      pushTri(top0, top1, bot1);
      pushTri(top0, bot1, bot0);
    }
    pushTri(capBase + half - 1, capBase + half, capBase + half + 1);
  };
  capSpan(0, false);
  capSpan(spanSegs, true);

  return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}

function buildFrontWingStaticMesh() {
  const lead = REF.xF + 0.62;
  const half = REF.frontWingSpan * 0.5;
  // With direction = -1 (chord running +X -> -X), negative angle raises the -X trailing edge
  // for authentic F1 downforce pitch (matching rear-wing-static).
  const main = buildSweptAirfoilMesh({
    xCenter: lead + 0.14, yCenter: 0.068, chordCenter: 0.42, chordTip: 0.30,
    halfSpan: half, thickness: 0.022, angleCenter: -0.055, angleTip: -0.085,
    sweepBack: 0.16, anhedralDip: 0.020, tipRise: 0.032, direction: -1
  });
  const flap1 = buildSweptAirfoilMesh({
    xCenter: lead - 0.05, yCenter: 0.104, chordCenter: 0.25, chordTip: 0.20,
    halfSpan: half - 0.025, thickness: 0.017, angleCenter: -0.14, angleTip: -0.18,
    sweepBack: 0.15, anhedralDip: 0.014, tipRise: 0.038, direction: -1
  });

  // Sculpted 3D rolled-tip front wing endplate (right side, then mirrored).
  const epKeys = [
    { t: 0.00, y: 0.048, z: half - 0.015, x0: lead - 0.28, x1: lead + 0.20, thick: 0.016 },
    { t: 0.22, y: 0.095, z: half + 0.018, x0: lead - 0.32, x1: lead + 0.22, thick: 0.015 },
    { t: 0.55, y: 0.205, z: half + 0.022, x0: lead - 0.30, x1: lead + 0.16, thick: 0.014 },
    { t: 0.85, y: 0.320, z: half - 0.012, x0: lead - 0.24, x1: lead + 0.04, thick: 0.012 },
    { t: 1.00, y: 0.372, z: half - 0.065, x0: lead - 0.18, x1: lead - 0.06, thick: 0.010 }
  ];
  const epFields = ['y', 'z', 'x0', 'x1', 'thick'];
  const epSamples = [];
  for (let i = 0; i <= 16; i += 1) {
    const u = i / 16;
    const keysX = epKeys.map((k) => ({ x: k.t, ...k }));
    epSamples.push(sampleTrack(keysX, u, epFields));
  }
  const epR = buildSculptedLoft(epSamples, 18, (s, angle) => {
    const cx = Math.cos(angle), sz = Math.sin(angle);
    const xc = (s.x0 + s.x1) * 0.5, rx = (s.x1 - s.x0) * 0.5;
    const x = xc + rx * Math.sign(cx) * Math.pow(Math.abs(cx), 0.72);
    const z = s.z + s.thick * 0.5 * sz;
    return [x, s.y, z];
  });
  const epL = mirrorZ(epR);
  return mergeMeshes([main, flap1, epR, epL]);
}

/* ========================= 7. SCULPTED 3D SPOON REAR WING + CURVED ENDPLATES ========================= */
function buildRearWingStaticMesh() {
  const lead = REF.xR - 0.42;
  const half = REF.rearWingHalfSpan;
  const main = buildSweptAirfoilMesh({
    xCenter: lead, yCenter: 0.855, chordCenter: 0.42, chordTip: 0.31,
    halfSpan: half, thickness: 0.024, angleCenter: -0.10, angleTip: -0.05,
    sweepBack: 0.04, anhedralDip: 0.038, tipRise: 0.042, direction: -1
  });
  const beam1 = buildSweptAirfoilMesh({
    xCenter: lead + 0.11, yCenter: 0.485, chordCenter: 0.19, chordTip: 0.15,
    halfSpan: half - 0.11, thickness: 0.013, angleCenter: -0.15, angleTip: -0.12,
    sweepBack: 0.03, anhedralDip: 0.010, tipRise: 0.015, direction: -1
  });

  // Curved 2024-style tapered rear wing endplate (narrow at bottom, sweeping up and rolling inward at top).
  const epKeys = [
    { t: 0.00, y: 0.440, z: half - 0.060, x0: lead - 0.14, x1: lead + 0.16, thick: 0.014 },
    { t: 0.28, y: 0.620, z: half - 0.010, x0: lead - 0.24, x1: lead + 0.15, thick: 0.015 },
    { t: 0.65, y: 0.840, z: half + 0.014, x0: lead - 0.36, x1: lead + 0.12, thick: 0.016 },
    { t: 0.90, y: 0.985, z: half + 0.008, x0: lead - 0.35, x1: lead + 0.04, thick: 0.014 },
    { t: 1.00, y: 1.045, z: half - 0.045, x0: lead - 0.30, x1: lead - 0.05, thick: 0.011 }
  ];
  const epFields = ['y', 'z', 'x0', 'x1', 'thick'];
  const epSamples = [];
  for (let i = 0; i <= 16; i += 1) {
    const keysX = epKeys.map((k) => ({ x: k.t, ...k }));
    epSamples.push(sampleTrack(keysX, i / 16, epFields));
  }
  const epR = buildSculptedLoft(epSamples, 18, (s, angle) => {
    const cx = Math.cos(angle), sz = Math.sin(angle);
    const xc = (s.x0 + s.x1) * 0.5, rx = (s.x1 - s.x0) * 0.5;
    const x = xc + rx * Math.sign(cx) * Math.pow(Math.abs(cx), 0.68);
    const z = s.z + s.thick * 0.5 * sz;
    return [x, s.y, z];
  });
  const epL = mirrorZ(epR);
  return mergeMeshes([main, beam1, epR, epL]);
}

/* ========================= 8. SCULPTED VENTURI FLOOR & CURVED DIFFUSER ========================= */
function buildVenturiFloorMesh() {
  // Smooth ground-effect underfloor plank with outer edge scroll wing & exponential diffuser ramp.
  const keys = [
    { x: REF.xR - 0.34, halfW: 0.42, yBot: 0.245, yTop: 0.275, edgeLift: 0.040 },
    { x: REF.xR - 0.08, halfW: 0.51, yBot: 0.155, yTop: 0.185, edgeLift: 0.032 },
    { x: REF.xR + 0.22, halfW: 0.54, yBot: 0.075, yTop: 0.104, edgeLift: 0.025 },
    { x: REF.xR + 0.60, halfW: 0.61, yBot: 0.056, yTop: 0.082, edgeLift: 0.022 },
    { x: -0.60,         halfW: 0.72, yBot: 0.054, yTop: 0.080, edgeLift: 0.030 },
    { x: 0.25,          halfW: 0.72, yBot: 0.054, yTop: 0.080, edgeLift: 0.026 },
    { x: REF.xF - 1.12, halfW: 0.62, yBot: 0.056, yTop: 0.085, edgeLift: 0.036 },
    { x: REF.xF - 0.88, halfW: 0.46, yBot: 0.062, yTop: 0.090, edgeLift: 0.024 }
  ];
  const fields = ['halfW', 'yBot', 'yTop', 'edgeLift'];
  const stations = 28;
  const xMin = keys[0].x, xMax = keys[keys.length - 1].x;
  const samples = [];
  for (let i = 0; i <= stations; i += 1) {
    samples.push(sampleTrack(keys, lerp(xMin, xMax, i / stations), fields));
  }

  return buildSculptedLoft(samples, 30, (s, angle) => {
    const cz = Math.cos(angle);
    const sy = Math.sin(angle);
    const z = s.halfW * cz;
    const edgeFactor = Math.pow(Math.abs(cz), 3.2);
    const yc = (s.yBot + s.yTop) * 0.5 + s.edgeLift * edgeFactor;
    const h = (s.yTop - s.yBot) * 0.5;
    const y = yc + h * Math.sign(sy) * Math.pow(Math.abs(sy), 0.55);
    return [s.x, y, z];
  }, { capMode: 'strip' });
}

/* ========================= QUANTIZATION & OCTAHEDRAL NORMAL ENCODING ========================= */
function octEncode(nx, ny, nz) {
  const l1 = Math.abs(nx) + Math.abs(ny) + Math.abs(nz) || 1;
  let ox = nx / l1;
  let oy = ny / l1;
  if (nz < 0) {
    const tx = (1 - Math.abs(oy)) * (ox >= 0 ? 1 : -1);
    const ty = (1 - Math.abs(ox)) * (oy >= 0 ? 1 : -1);
    ox = tx;
    oy = ty;
  }
  return [
    clamp(Math.round(ox * 127), -127, 127),
    clamp(Math.round(oy * 127), -127, 127)
  ];
}

function writeVarUint(arr, v) {
  let u = v >>> 0;
  while (u >= 0x80) {
    arr.push((u & 0x7f) | 0x80);
    u >>>= 7;
  }
  arr.push(u);
}

function writeVarZigZag(arr, v) {
  const zz = (v << 1) ^ (v >> 31);
  writeVarUint(arr, zz >>> 0);
}

function packParts(parts) {
  const chunks = [];
  const pushU8 = (v) => chunks.push(v & 0xff);
  const pushU16 = (v) => { chunks.push(v & 0xff, (v >>> 8) & 0xff); };
  const pushU32 = (v) => { chunks.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff); };
  const pushF32 = (v) => {
    const b = Buffer.allocUnsafe(4);
    b.writeFloatLE(v, 0);
    for (let i = 0; i < 4; i += 1) chunks.push(b[i]);
  };
  const pushStr = (s) => {
    const b = Buffer.from(s, 'utf8');
    pushU8(b.length);
    for (let i = 0; i < b.length; i += 1) chunks.push(b[i]);
  };

  // Magic 'FS01' + version 1 + part count
  chunks.push(0x46, 0x53, 0x30, 0x31, 1, parts.length);

  let totalVerts = 0;
  let totalTris = 0;

  for (const part of parts) {
    const { positions, indices } = part.mesh;
    const normals = computeNormals(positions, indices);
    const vCount = positions.length / 3;
    const iCount = indices.length;
    if (vCount > 65535) {
      throw new Error(`packParts: part "${part.name}" has ${vCount} vertices (exceeds Uint16 max 65535)`);
    }
    totalVerts += vCount;
    totalTris += iCount / 3;

    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < positions.length; i += 3) {
      if (positions[i] < minX) minX = positions[i];
      if (positions[i] > maxX) maxX = positions[i];
      if (positions[i + 1] < minY) minY = positions[i + 1];
      if (positions[i + 1] > maxY) maxY = positions[i + 1];
      if (positions[i + 2] < minZ) minZ = positions[i + 2];
      if (positions[i + 2] > maxZ) maxZ = positions[i + 2];
    }

    pushStr(part.name);
    pushStr(part.zone);
    pushStr(part.material);
    pushU8(part.isEnvelope ? 1 : 0);
    pushF32(minX); pushF32(minY); pushF32(minZ);
    pushF32(maxX); pushF32(maxY); pushF32(maxZ);
    pushU16(vCount);
    pushU32(iCount);

    const sx = Math.max(1e-6, maxX - minX);
    const sy = Math.max(1e-6, maxY - minY);
    const sz = Math.max(1e-6, maxZ - minZ);

    // Delta-encoded Uint16 quantized positions (high compression with deflate).
    let px = 0, py = 0, pz = 0;
    for (let i = 0; i < positions.length; i += 3) {
      const qx = clamp(Math.round(((positions[i] - minX) / sx) * 65535), 0, 65535);
      const qy = clamp(Math.round(((positions[i + 1] - minY) / sy) * 65535), 0, 65535);
      const qz = clamp(Math.round(((positions[i + 2] - minZ) / sz) * 65535), 0, 65535);
      writeVarZigZag(chunks, qx - px);
      writeVarZigZag(chunks, qy - py);
      writeVarZigZag(chunks, qz - pz);
      px = qx; py = qy; pz = qz;
    }

    // Delta-encoded Octahedral Int8x2 normals.
    let pnx = 0, pny = 0;
    for (let i = 0; i < normals.length; i += 3) {
      const [ox, oy] = octEncode(normals[i], normals[i + 1], normals[i + 2]);
      writeVarZigZag(chunks, ox - pnx);
      writeVarZigZag(chunks, oy - pny);
      pnx = ox; pny = oy;
    }

    // High-watermark delta-encoded triangle indices.
    let prevIdx = 0;
    for (let i = 0; i < iCount; i += 1) {
      const cur = indices[i];
      writeVarZigZag(chunks, cur - prevIdx);
      prevIdx = cur;
    }
  }

  const raw = Buffer.from(chunks);
  const compressed = deflateRawSync(raw, { level: 9 });
  const roundtrip = inflateRawSync(compressed);
  if (!roundtrip.equals(raw)) throw new Error('deflate/inflate verification failed');

  return { raw, compressed, base64: compressed.toString('base64'), totalVerts, totalTris };
}

/* ========================= GENERATE ALL PARTS ========================= */
function buildCarAssetBundle() {
  const sidepodR = buildSidepodRightMesh();
  const sidepodL = mirrorZ(sidepodR);

  const parts = [
    { name: 'envelope-monocoque', zone: 'front', material: 'paint', isEnvelope: true, mesh: buildMonocoqueMesh() },
    { name: 'envelope-engine-cover', zone: 'front', material: 'paintDeep', isEnvelope: true, mesh: buildEngineCoverMesh() },
    { name: 'envelope-gearbox', zone: 'gearbox', material: 'darkMetal', isEnvelope: true, mesh: buildGearboxMesh() },
    { name: 'envelope-rear-carrier', zone: 'rear', material: 'darkMetal', isEnvelope: true, mesh: buildRearCarrierMesh() },
    { name: 'sidepod-right', zone: 'front', material: 'paintDeep', isEnvelope: false, mesh: sidepodR },
    { name: 'sidepod-left', zone: 'front', material: 'paintDeep', isEnvelope: false, mesh: sidepodL },
    { name: 'front-wing-static', zone: 'frontSpan', material: 'carbonWing', isEnvelope: false, mesh: buildFrontWingStaticMesh() },
    { name: 'rear-wing-static', zone: 'rearSpan', material: 'carbonWing', isEnvelope: false, mesh: buildRearWingStaticMesh() },
    { name: 'floor-venturi', zone: 'bridge', material: 'carbon', isEnvelope: false, mesh: buildVenturiFloorMesh() }
  ];

  const packed = packParts(parts);

  /* ========================= SELF-CONTAINED RFC-1951 SYNC INFLATE + DECODER MODULE ========================= */
  const moduleSource = `/* =========================================================================
   18-car-asset.js — offline-baked & quantized F1 bodywork mesh pack (auto-generated)
   Generated by tools/build-car-asset.mjs · ${packed.totalVerts} verts · ${packed.totalTris} tris · ${packed.compressed.length} B deflated (from ${packed.raw.length} B)
   ========================================================================= */

const FS_CAR_ASSET_REF = Object.freeze(${JSON.stringify(REF)});
const FS_CAR_ASSET_PACK_B64 = '${packed.base64}';

let FS_CAR_ASSET_CACHE = null;

/** Compact synchronous RFC-1951 inflateRaw (zero external deps, works offline on file://). */
function fsInflateRaw(src) {
  let pos = 0, bitBuf = 0, bitLen = 0;
  const out = [];
  const need = (n) => {
    while (bitLen < n) {
      if (pos > src.length + 4) throw new Error('FS01MeshPack: unexpected EOF');
      bitBuf |= (src[pos++] || 0) << bitLen;
      bitLen += 8;
    }
  };
  const bits = (n) => {
    need(n);
    const v = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitLen -= n;
    return v;
  };
  const buildTree = (lengths) => {
    const maxBits = 15;
    const count = new Uint16Array(maxBits + 1);
    let maxLen = 0;
    for (let i = 0; i < lengths.length; i += 1) {
      const l = lengths[i];
      if (l > 0) { count[l] += 1; if (l > maxLen) maxLen = l; }
    }
    const nextCode = new Uint16Array(maxBits + 1);
    let code = 0;
    for (let b = 1; b <= maxBits; b += 1) {
      code = (code + count[b - 1]) << 1;
      nextCode[b] = code;
    }
    const size = 1 << maxLen;
    const sym = new Int16Array(size);
    const len = new Uint8Array(size);
    sym.fill(-1);
    for (let s = 0; s < lengths.length; s += 1) {
      const l = lengths[s];
      if (!l) continue;
      let c = nextCode[l]++;
      // Reverse l bits for LSB-first lookup.
      let rev = 0;
      for (let b = 0; b < l; b += 1) rev = (rev << 1) | ((c >>> b) & 1);
      const step = 1 << l;
      for (let idx = rev; idx < size; idx += step) {
        sym[idx] = s;
        len[idx] = l;
      }
    }
    return { sym, len, mask: size - 1, maxLen };
  };
  const decode = (tree) => {
    need(tree.maxLen);
    const idx = bitBuf & tree.mask;
    const l = tree.len[idx];
    const s = tree.sym[idx];
    if (l === 0 || s < 0) throw new Error('FS01MeshPack: invalid Huffman code');
    bitBuf >>>= l;
    bitLen -= l;
    return s;
  };

  const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
  const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
  const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
  const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
  const CL_ORDER = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];

  let fixedLit = null, fixedDist = null;
  const getFixed = () => {
    if (!fixedLit) {
      const ll = new Uint8Array(288);
      for (let i = 0; i <= 143; i += 1) ll[i] = 8;
      for (let i = 144; i <= 255; i += 1) ll[i] = 9;
      for (let i = 256; i <= 279; i += 1) ll[i] = 7;
      for (let i = 280; i <= 287; i += 1) ll[i] = 8;
      const dl = new Uint8Array(32);
      dl.fill(5);
      fixedLit = buildTree(ll);
      fixedDist = buildTree(dl);
    }
    return [fixedLit, fixedDist];
  };

  let finalBlock = 0;
  while (!finalBlock) {
    finalBlock = bits(1);
    const type = bits(2);
    if (type === 0) {
      if (bitLen >= 8) pos -= bitLen >>> 3;
      bitBuf = 0; bitLen = 0;
      if (pos + 4 > src.length) throw new Error('FS01MeshPack: truncated stored block');
      const len = src[pos] | (src[pos + 1] << 8);
      const nlen = src[pos + 2] | (src[pos + 3] << 8);
      if (((len ^ nlen) & 0xffff) !== 0xffff) throw new Error('FS01MeshPack: invalid stored block length');
      pos += 4;
      if (pos + len > src.length) throw new Error('FS01MeshPack: truncated stored payload');
      for (let i = 0; i < len; i += 1) out.push(src[pos++]);
    } else if (type === 1 || type === 2) {
      let litTree, distTree;
      if (type === 1) {
        [litTree, distTree] = getFixed();
      } else {
        const hlit = bits(5) + 257;
        const hdist = bits(5) + 1;
        const hclen = bits(4) + 4;
        const clLens = new Uint8Array(19);
        for (let i = 0; i < hclen; i += 1) clLens[CL_ORDER[i]] = bits(3);
        const clTree = buildTree(clLens);
        const total = hlit + hdist;
        const lens = new Uint8Array(total);
        let idx = 0;
        while (idx < total) {
          const s = decode(clTree);
          if (s < 16) {
            lens[idx++] = s;
          } else if (s === 16) {
            const rep = bits(2) + 3;
            const prev = lens[idx - 1];
            for (let r = 0; r < rep; r += 1) lens[idx++] = prev;
          } else if (s === 17) {
            const rep = bits(3) + 3;
            for (let r = 0; r < rep; r += 1) lens[idx++] = 0;
          } else {
            const rep = bits(7) + 11;
            for (let r = 0; r < rep; r += 1) lens[idx++] = 0;
          }
        }
        litTree = buildTree(lens.subarray(0, hlit));
        distTree = buildTree(lens.subarray(hlit));
      }
      for (;;) {
        const sym = decode(litTree);
        if (sym < 256) {
          out.push(sym);
        } else if (sym === 256) {
          break;
        } else {
          const li = sym - 257;
          const length = LEN_BASE[li] + (LEN_EXTRA[li] ? bits(LEN_EXTRA[li]) : 0);
          const di = decode(distTree);
          const dist = DIST_BASE[di] + (DIST_EXTRA[di] ? bits(DIST_EXTRA[di]) : 0);
          let start = out.length - dist;
          for (let k = 0; k < length; k += 1) out.push(out[start++]);
        }
      }
    } else {
      throw new Error('FS01MeshPack: invalid deflate block');
    }
  }
  return new Uint8Array(out);
}

function fsBase64ToBytes(b64) {
  if (typeof atob === 'function') {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }
  return Uint8Array.from(Buffer.from(b64, 'base64'));
}

function fsOctDecode(oxByte, oyByte, out, offset) {
  let x = oxByte / 127;
  let y = oyByte / 127;
  let z = 1 - Math.abs(x) - Math.abs(y);
  if (z < 0) {
    const tx = (1 - Math.abs(y)) * (x >= 0 ? 1 : -1);
    const ty = (1 - Math.abs(x)) * (y >= 0 ? 1 : -1);
    x = tx;
    y = ty;
  }
  const len = Math.hypot(x, y, z) || 1;
  out[offset] = x / len;
  out[offset + 1] = y / len;
  out[offset + 2] = z / len;
}

function decodeCarAssetPack() {
  if (FS_CAR_ASSET_CACHE) return FS_CAR_ASSET_CACHE;
  const compressed = fsBase64ToBytes(FS_CAR_ASSET_PACK_B64);
  const buf = fsInflateRaw(compressed);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let p = 0;
  const readU8 = () => buf[p++];
  const readU16 = () => { const v = dv.getUint16(p, true); p += 2; return v; };
  const readU32 = () => { const v = dv.getUint32(p, true); p += 4; return v; };
  const readF32 = () => { const v = dv.getFloat32(p, true); p += 4; return v; };
  const readStr = () => {
    const len = readU8();
    let s = '';
    for (let i = 0; i < len; i += 1) s += String.fromCharCode(buf[p++]);
    return s;
  };
  const readVarZigZag = () => {
    let u = 0, shift = 0;
    for (;;) {
      const b = buf[p++];
      u |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    return (u >>> 1) ^ -(u & 1);
  };

  if (buf.length < 6 || buf[0] !== 0x46 || buf[1] !== 0x53 || buf[2] !== 0x30 || buf[3] !== 0x31) {
    throw new Error('FS01MeshPack: bad header');
  }
  const version = buf[4];
  if (version !== 1) {
    throw new Error('FS01MeshPack: unsupported version ' + version);
  }
  p = 5;
  const partCount = readU8();
  const parts = new Map();

  for (let idx = 0; idx < partCount; idx += 1) {
    const name = readStr();
    const zone = readStr();
    const material = readStr();
    const isEnvelope = readU8() === 1;
    const minX = readF32(), minY = readF32(), minZ = readF32();
    const maxX = readF32(), maxY = readF32(), maxZ = readF32();
    const vCount = readU16();
    const iCount = readU32();
    const sx = (maxX - minX) / 65535;
    const sy = (maxY - minY) / 65535;
    const sz = (maxZ - minZ) / 65535;

    const positions = new Float32Array(vCount * 3);
    let px = 0, py = 0, pz = 0;
    for (let v = 0; v < vCount; v += 1) {
      px += readVarZigZag();
      py += readVarZigZag();
      pz += readVarZigZag();
      positions[v * 3] = minX + px * sx;
      positions[v * 3 + 1] = minY + py * sy;
      positions[v * 3 + 2] = minZ + pz * sz;
    }

    const normals = new Float32Array(vCount * 3);
    let pnx = 0, pny = 0;
    for (let v = 0; v < vCount; v += 1) {
      pnx += readVarZigZag();
      pny += readVarZigZag();
      fsOctDecode(pnx, pny, normals, v * 3);
    }

    const indices = new Uint16Array(iCount);
    let prev = 0;
    for (let i = 0; i < iCount; i += 1) {
      prev += readVarZigZag();
      indices[i] = prev;
    }

    parts.set(name, { name, zone, material, isEnvelope, positions, normals, indices, vCount, iCount });
  }

  FS_CAR_ASSET_CACHE = {
    version,
    compressedBytes: compressed.length,
    rawBytes: buf.length,
    parts
  };
  return FS_CAR_ASSET_CACHE;
}

/** Instantiate a runtime THREE.BufferGeometry deformed smoothly for current chassis dims. */
function buildCarAssetGeometry(partName, dims) {
  const pack = decodeCarAssetPack();
  const part = pack.parts.get(partName);
  if (!part) return null;

  const srcPos = part.positions;
  const pos = new Float32Array(srcPos.length);
  const dFront = dims.xF - FS_CAR_ASSET_REF.xF;
  const dRear = dims.xR - FS_CAR_ASSET_REF.xR;
  const rearSpanTarget = clamp(dims.tr / 2 - 0.22, 0.44, 0.58);
  const frontSpanScale = (dims.tf + 0.28) / FS_CAR_ASSET_REF.frontWingSpan;
  const rearSpanScale = rearSpanTarget / FS_CAR_ASSET_REF.rearWingHalfSpan;
  const gearboxExt = Math.max(0, (dims.L - FS_CAR_ASSET_REF.L) * 1.10);

  for (let i = 0; i < srcPos.length; i += 3) {
    let x = srcPos[i];
    const y = srcPos[i + 1];
    let z = srcPos[i + 2];

    if (part.zone === 'front') {
      x += dFront;
    } else if (part.zone === 'rear') {
      x += dRear;
    } else if (part.zone === 'gearbox') {
      const tFront = clamp((x - (FS_CAR_ASSET_REF.xR + 0.15)) / 0.65, 0, 1);
      x += dRear + gearboxExt * tFront;
    } else if (part.zone === 'frontSpan') {
      x += dFront;
      z *= frontSpanScale;
    } else if (part.zone === 'rearSpan') {
      x += dRear;
      z *= rearSpanScale;
    } else if (part.zone === 'bridge') {
      const t = clamp((x - (FS_CAR_ASSET_REF.xR + 0.35)) / ((FS_CAR_ASSET_REF.xF - 1.0) - (FS_CAR_ASSET_REF.xR + 0.35)), 0, 1);
      x += dRear + (dFront - dRear) * t;
    }

    pos[i] = x;
    pos[i + 1] = y;
    pos[i + 2] = z;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(part.normals.slice(), 3));
  // Cylindrical/planar projection UVs so carbon weave maps cleanly across sculpted parts.
  const uvs = new Float32Array(part.vCount * 2);
  for (let v = 0; v < part.vCount; v += 1) {
    uvs[v * 2] = pos[v * 3] * 1.4;
    uvs[v * 2 + 1] = (pos[v * 3 + 2] + pos[v * 3 + 1]) * 1.4;
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(new THREE.BufferAttribute(part.indices.slice(), 1));
  const deformed =
    (part.zone === 'gearbox' && gearboxExt > 0.005) ||
    (part.zone === 'bridge' && Math.abs(dFront - dRear) > 0.01) ||
    (part.zone === 'frontSpan' && Math.abs(frontSpanScale - 1) > 0.01) ||
    (part.zone === 'rearSpan' && Math.abs(rearSpanScale - 1) > 0.01);
  if (deformed) {
    geo.computeVertexNormals();
  }
  return geo;
}
`;

  // Verify our embedded pure-JS synchronous inflateRaw reproduces the exact raw buffer!
  const verifyFn = new Function(moduleSource + '\nreturn { fsBase64ToBytes, fsInflateRaw, decodeCarAssetPack };');
  const mod = verifyFn();
  const decoded = mod.fsInflateRaw(mod.fsBase64ToBytes(packed.base64));
  if (!Buffer.from(decoded).equals(packed.raw)) {
    throw new Error('Pure-JS fsInflateRaw mismatch against Node zlib!');
  }
  const packInfo = mod.decodeCarAssetPack();
  return { moduleSource, packed, packInfo };
}

export function renderCarAssetModule() {
  return buildCarAssetBundle().moduleSource;
}

const isMain = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { moduleSource, packed, packInfo } = buildCarAssetBundle();
  writeFileSync(OUT_FILE, moduleSource, 'utf8');
  console.log(
    `baked ${OUT_FILE}: ${packInfo.parts.size} parts, ${packed.totalVerts} verts, ${packed.totalTris} tris, ` +
    `${packed.raw.length} B raw -> ${packed.compressed.length} B deflated (${((packed.compressed.length / packed.raw.length) * 100).toFixed(1)}%)`
  );
}
