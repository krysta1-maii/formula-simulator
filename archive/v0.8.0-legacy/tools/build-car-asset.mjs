#!/usr/bin/env node
/**
 * Offline High-Detail 2026 FIA F1 Surface Sculptor & Quantized Asset Baker.
 *
 * Sculpted from scratch to 2026 FIA Formula 1 Technical Regulations:
 *  - Slender duckbill nosecone + flat-bottom faceted survival cell + REAL 3D recessed cockpit tub
 *  - Reinforced roll hoop + unified monolithic arched-triangle HOLLOW 3D airbox duct + tall chamfered shark fin + hollow rear cooling cannon
 *  - Sculpted overbite shark-mouth sidepods with REAL 3D recessed radiator intake ducts, deep cobra-belly undercuts,
 *    concave top downwash waterslide gullies, horizontal shoulder creases & ultra-tight 2026 coke-bottle taper
 *  - 2026 narrow swept cambered front wing mainplane + curved inwash inboard endplates + horizontal outboard footplates + S-diveplanes + nose pylons
 *  - 2026 3-element-ready rear wing mainplane (ZERO beam wing!) + flared V/S-silhouette 3D endplates + twin airfoil swan-neck pylons
 *  - 2026 50 mm stepped flat floor + T-tray bib prow + longitudinal slot-gap edge wing + Floor Foot & 3-element inward-swept bargeboards + extended shallower diffuser
 *
 * Features crease/hard-edge normal splitting (crisp specular reflections on aero edges),
 * watertight outward-manifold validation, and normal-aware triplanar UV synthesis at runtime.
 *
 * Emits FS01 v1 binary pack (9 parts) into src/js/18-car-asset.js.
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
  L: 3.40,
  xF: 1.700,
  xR: -1.700,
  tf: 1.60,
  tr: 1.51,
  frontWingSpan: 1.80,   // tf + 0.20 = 1.800 m (FIA 2026 §24.1 Y = ±900 mm)
  rearWingHalfSpan: 0.535 // clamp(tr/2 - 0.22, 0.44, 0.58) = 0.535 m
});

// Canonical 2026 longitudinal & lateral anchors at REF (L = 3.40, R = 0.355, wF = 0.280, wR = 0.375)
// Front tyre |z| in [0.660, 0.940]; Rear tyre |z| in [0.5675, 0.9425]
const X_COCKPIT = REF.xF - 1.700; //  0.000 m
const X_AIRBOX = X_COCKPIT - 0.360; // -0.360 m
const FW_EP_Z = 0.672; // FIA 2026 §23 RV-FWEP-BODY aligned squarely with front tyre INNER edge (0.660 m)
const FW_OUTER_Z = 0.900; // FIA 2026 §24 RV-FWEP-OFP outer scroll (total FW width = 1.800 m)
const RW_TOP_HALF_Z = 0.535; // 2026 upper rear wing endplate wall (32.5 mm clear inside rear tyre 0.5675)
const RW_BOT_HALF_Z = 0.348; // 2026 narrow lower flared rear endplate leg
const FLOOR_HALF_Z = 0.668; // 2026 stepped flat floor half-width (1.336 m)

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

function yRefAt(x) {
  const t = clamp((x - REF.xR) / REF.L, 0, 1);
  return lerp(0.045, 0.030, t);
}

function yStepAt(x) {
  return yRefAt(x) + 0.050;
}

/** Monotone-clamped Catmull-Rom 1D interpolation on sorted keyframes [{x, ...}]. */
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
    const m1 = 0.5 * (p2 - p0);
    const m2 = 0.5 * (p3 - p1);
    const val = (2 * t3 - 3 * t2 + 1) * p1 + (t3 - 2 * t2 + t) * m1 + (-2 * t3 + 3 * t2) * p2 + (t3 - t2) * m2;
    const lo = Math.min(p1, p2) - Math.abs(p2 - p1) * 0.08;
    const hi = Math.max(p1, p2) + Math.abs(p2 - p1) * 0.08;
    out[f] = clamp(val, lo, hi);
  }
  return out;
}

/** Generate non-uniformly sorted stations with optional local clustering. */
function makeStations(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const out = [sorted[0]];
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i] - out[out.length - 1] > 1e-5) out.push(sorted[i]);
  }
  return out;
}

function linspace(a, b, n) {
  const out = [];
  for (let i = 0; i <= n; i += 1) out.push(lerp(a, b, i / n));
  return out;
}

/* ========================= MESH BUILDERS & MANIFOLD TOOLS ========================= */

/**
 * Watertight 3D loft from an array of closed rings: rings[s][j] = [x, y, z].
 * Winding produces outward CCW normals when ring index j winds CCW around sweep tangent T_s
 * (i.e. T_s x T_j points outward).
 */
function buildLoft3D(rings, { capStart = true, capEnd = true, capMode = 'fan', flipWinding = false } = {}) {
  const count = rings.length;
  const segs = rings[0].length;
  const positions = [];
  const indices = [];

  for (let s = 0; s < count; s += 1) {
    const ring = rings[s];
    for (let j = 0; j < segs; j += 1) {
      const p = ring[j];
      positions.push(p[0], p[1], p[2]);
    }
  }

  const pushTri = (a, b, c) => {
    if (flipWinding) indices.push(a, c, b);
    else indices.push(a, b, c);
  };

  for (let s = 0; s < count - 1; s += 1) {
    const rowA = s * segs;
    const rowB = (s + 1) * segs;
    for (let j = 0; j < segs; j += 1) {
      const next = (j + 1) % segs;
      const a = rowA + j, an = rowA + next;
      const b = rowB + j, bn = rowB + next;
      pushTri(a, b, bn);
      pushTri(a, bn, an);
    }
  }

  const addCap = (ringIndex, reverse) => {
    const srcBase = ringIndex * segs;
    const capBase = positions.length / 3;
    let cx = 0, cy = 0, cz = 0;
    for (let j = 0; j < segs; j += 1) {
      const px = positions[(srcBase + j) * 3];
      const py = positions[(srcBase + j) * 3 + 1];
      const pz = positions[(srcBase + j) * 3 + 2];
      positions.push(px, py, pz);
      cx += px; cy += py; cz += pz;
    }
    const rev = flipWinding ? !reverse : reverse;
    const pushCapTri = (a, b, c) => {
      if (rev) indices.push(a, c, b);
      else indices.push(a, b, c);
    };
    if (capMode === 'strip' && segs >= 4 && segs % 2 === 0) {
      const half = segs / 2;
      pushCapTri(capBase, capBase + 1, capBase + segs - 1);
      for (let k = 1; k < half - 1; k += 1) {
        const top0 = capBase + k;
        const top1 = capBase + k + 1;
        const bot0 = capBase + (segs - k);
        const bot1 = capBase + (segs - (k + 1));
        pushCapTri(top0, top1, bot1);
        pushCapTri(top0, bot1, bot0);
      }
      pushCapTri(capBase + half - 1, capBase + half, capBase + half + 1);
      return;
    }
    const centerIdx = positions.length / 3;
    positions.push(cx / segs, cy / segs, cz / segs);
    for (let j = 0; j < segs; j += 1) {
      const a = capBase + j;
      const an = capBase + ((j + 1) % segs);
      pushCapTri(centerIdx, a, an);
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

/** Compute signed volume via Divergence Theorem (> 0 iff outward CCW manifold). */
function computeSignedVolume(mesh) {
  const { positions: p, indices: idx } = mesh;
  let vol6 = 0;
  for (let i = 0; i < idx.length; i += 3) {
    const ia = idx[i] * 3, ib = idx[i + 1] * 3, ic = idx[i + 2] * 3;
    const ax = p[ia], ay = p[ia + 1], az = p[ia + 2];
    const bx = p[ib], by = p[ib + 1], bz = p[ib + 2];
    const cx = p[ic], cy = p[ic + 1], cz = p[ic + 2];
    vol6 +=
      ax * (by * cz - bz * cy) +
      ay * (bz * cx - bx * cz) +
      az * (bx * cy - by * cx);
  }
  return vol6 / 6;
}

let sourceValidationSink = null;

/** Ensure a closed sub-mesh is strictly outward-oriented, finite, and watertight. */
function validateSubMesh(mesh, label) {
  const p = mesh.positions;
  for (let i = 0; i < p.length; i += 1) {
    if (!Number.isFinite(p[i])) {
      throw new Error(`Non-finite vertex coordinate in "${label}" at index ${i}`);
    }
  }
  const vol = computeSignedVolume(mesh);
  if (!(vol > 1e-9)) {
    throw new Error(`Sub-mesh "${label}" has non-positive signed volume (${vol.toExponential(3)}); check winding!`);
  }
  // Check watertightness by spatial half-edge cancellation (quantized to 1e-5 m).
  const keyOf = (vi) =>
    `${Math.round(p[vi * 3] * 1e5)},${Math.round(p[vi * 3 + 1] * 1e5)},${Math.round(p[vi * 3 + 2] * 1e5)}`;
  const edgeBalance = new Map();
  const idx = mesh.indices;
  for (let i = 0; i < idx.length; i += 3) {
    const tri = [idx[i], idx[i + 1], idx[i + 2]];
    for (let e = 0; e < 3; e += 1) {
      const ka = keyOf(tri[e]);
      const kb = keyOf(tri[(e + 1) % 3]);
      if (ka === kb) continue;
      const fwd = `${ka}|${kb}`;
      const rev = `${kb}|${ka}`;
      const revCnt = edgeBalance.get(rev) || 0;
      if (revCnt > 0) {
        if (revCnt === 1) edgeBalance.delete(rev);
        else edgeBalance.set(rev, revCnt - 1);
      } else {
        edgeBalance.set(fwd, (edgeBalance.get(fwd) || 0) + 1);
      }
    }
  }
  if (edgeBalance.size > 0) {
    throw new Error(`Sub-mesh "${label}" is not watertight (${edgeBalance.size} unmatched half-edges)`);
  }
  if (sourceValidationSink) sourceValidationSink.push({ label, mesh, signedVolume: vol });
  return mesh;
}

/**
 * Crease / hard-edge normal splitting + degenerate zero-area triangle culling.
 * Splits shared vertices wherever incident face dihedral angles exceed creaseAngleDeg,
 * producing razor-sharp specular aero creases and crisp endplate/floor chines.
 */
function applyCreaseSplit(mesh, creaseAngleDeg = 38) {
  const srcPos = mesh.positions;
  const srcIdx = mesh.indices;
  const srcVCount = srcPos.length / 3;
  const cosThresh = Math.cos((creaseAngleDeg * Math.PI) / 180);

  // 1. Filter degenerate zero-area triangles and precompute unit face normals & areas.
  const triA = [];
  const triB = [];
  const triC = [];
  const fnX = [], fnY = [], fnZ = [], fArea = [];
  const vertTris = Array.from({ length: srcVCount }, () => []);

  for (let i = 0; i < srcIdx.length; i += 3) {
    const a = srcIdx[i], b = srcIdx[i + 1], c = srcIdx[i + 2];
    if (a === b || b === c || c === a) continue;
    const ax = srcPos[a * 3], ay = srcPos[a * 3 + 1], az = srcPos[a * 3 + 2];
    const bx = srcPos[b * 3], by = srcPos[b * 3 + 1], bz = srcPos[b * 3 + 2];
    const cx = srcPos[c * 3], cy = srcPos[c * 3 + 1], cz = srcPos[c * 3 + 2];
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-11) continue; // Cull degenerate zero-area triangles.
    const tId = triA.length;
    triA.push(a); triB.push(b); triC.push(c);
    fnX.push(nx / len); fnY.push(ny / len); fnZ.push(nz / len);
    fArea.push(len * 0.5);
    vertTris[a].push(tId * 3 + 0);
    vertTris[b].push(tId * 3 + 1);
    vertTris[c].push(tId * 3 + 2);
  }

  const triCount = triA.length;
  const outIdx = new Uint32Array(triCount * 3);
  const outPos = [];
  const outNrm = [];

  // 2. Partition each vertex's incident triangles into smooth connected components.
  for (let v = 0; v < srcVCount; v += 1) {
    const corners = vertTris[v];
    const m = corners.length;
    if (m === 0) continue;

    const visited = new Uint8Array(m);
    const px = srcPos[v * 3], py = srcPos[v * 3 + 1], pz = srcPos[v * 3 + 2];

    for (let i = 0; i < m; i += 1) {
      if (visited[i]) continue;
      // BFS smooth component seeded at corners[i].
      const queue = [i];
      visited[i] = 1;
      let head = 0;
      let sx = 0, sy = 0, sz = 0;
      const groupCorners = [];

      while (head < queue.length) {
        const cur = queue[head++];
        const tCur = (corners[cur] / 3) | 0;
        groupCorners.push(corners[cur]);
        const w = fArea[tCur];
        const cx = fnX[tCur], cy = fnY[tCur], cz = fnZ[tCur];
        sx += cx * w; sy += cy * w; sz += cz * w;

        for (let k = 0; k < m; k += 1) {
          if (visited[k]) continue;
          const tK = (corners[k] / 3) | 0;
          const dot = cx * fnX[tK] + cy * fnY[tK] + cz * fnZ[tK];
          if (dot >= cosThresh) {
            visited[k] = 1;
            queue.push(k);
          }
        }
      }

      const nLen = Math.hypot(sx, sy, sz) || 1;
      const newV = outPos.length / 3;
      outPos.push(px, py, pz);
      outNrm.push(sx / nLen, sy / nLen, sz / nLen);
      for (let g = 0; g < groupCorners.length; g += 1) {
        outIdx[groupCorners[g]] = newV;
      }
    }
  }

  return {
    positions: new Float32Array(outPos),
    normals: new Float32Array(outNrm),
    indices: outIdx
  };
}

/**
 * Helper to build a closed 3D swept cambered NACA-style airfoil wing element along Z in [-halfSpan, +halfSpan].
 * Custom spanFn(u, au) returns { xLead, ySpan, chord, angle, thickness, camber }.
 */
function buildSweptAirfoil3D({
  halfSpan, spanSegs = 44, profileSegs = 32, spanFn, zSignDir = 1
}) {
  const rings = [];
  for (let s = 0; s <= spanSegs; s += 1) {
    const u = (s / spanSegs) * 2 - 1; // -1..+1
    const au = Math.abs(u);
    const z = u * halfSpan;
    const st = spanFn(u, au);
    const ca = Math.cos(st.angle), sa = Math.sin(st.angle);
    const ring = [];
    // Loop ordered so T_s (+Z) x T_j points OUTWARD:
    // j=0 is LE (+X), j=1..half-1 sweeps LOWER surface to TE (-X), j=half is TE, j=half+1..segs-1 sweeps UPPER surface back to LE.
    // Wait: let's keep upper/lower symmetric in t so strip cap pairs (k, segs-k) cleanly!
    // At top (upper, y>0), moving -X -> +X gives T_j = (+1, 0, 0), (+Z) x (+X) = (+Y) OUTWARD!
    // So j=0 = LE, j=1..half-1 = LOWER (moving +X -> -X), j=half = TE, j=half+1..segs-1 = UPPER (moving -X -> +X)!
    for (let j = 0; j < profileSegs; j += 1) {
      const th = (j / profileSegs) * TAU;
      // Cosine clustering near LE and TE for razor-crisp edges.
      const t = 0.5 * (1 - Math.cos(th)); // 0 at j=0 (LE), 1 at j=half (TE), 0 at j=segs (LE)
      const isLower = Math.sin(th) > 0; // j in (0, half) -> lower; j in (half, segs) -> upper
      // Authentic inverted F1 high-downforce cambered airfoil (camber arches UP on upper surface, concave suction on lower).
      const camber = Math.sin(t * Math.PI) * st.camber * (1 - 0.18 * t);
      // Modified NACA thickness distribution with finite crisp 2.5mm trailing edge (avoids zero-thickness pinching).
      const halfT = st.thickness * 0.5 * (
        1.48 * Math.sqrt(Math.max(1e-4, t)) - 0.62 * t - 0.68 * t * t - 0.12 * t * t * t + 0.06 * t
      );
      // t=0 is exact Leading Edge (x = xLead), t=1 is exact Trailing Edge (x = xLead - chord).
      const lx = -t * st.chord;
      const ly = camber + (isLower ? -halfT * 0.78 : halfT);
      const rx = lx * ca - ly * sa;
      const ry = lx * sa + ly * ca;
      ring.push([st.xLead + rx, st.ySpan + ry, z * zSignDir]);
    }
    rings.push(ring);
  }
  return buildLoft3D(rings, { capStart: true, capEnd: true, capMode: 'strip' });
}

/* ========================= 1. ENVELOPE MONOCOQUE (2026 NOSE + RECESSED COCKPIT) ========================= */
function buildMonocoqueMesh() {
  // Authentic 2026 slender duckbill nosecone + flat-bottom faceted survival cell +
  // sculpted vanity-panel shoulder ridge + REAL 3D RECESSED COCKPIT CAVITY TUB + slim central spine!
  // All stations relative to REF.xF = +1.700 (L = 3.400 m).
  const keys = [
    { dx: -3.33, w: 0.092, y0: 0.165, y1: 0.355, sh: 0.006, ch: 0.022, cr: 0.008 }, // xR + 0.070 (-1.630, tucked inside gearbox/cover)
    { dx: -3.08, w: 0.115, y0: 0.115, y1: 0.395, sh: 0.008, ch: 0.022, cr: 0.010 }, // xR + 0.320 (-1.380, tucked inside cover)
    { dx: -2.74, w: 0.145, y0: 0.072, y1: 0.445, sh: 0.010, ch: 0.020, cr: 0.012 }, // -1.040 (strictly inside blue engine cover!)
    { dx: -2.42, w: 0.172, y0: 0.056, y1: 0.495, sh: 0.012, ch: 0.020, cr: 0.012 }, // -0.720 (zero white bleed-through!)
    { dx: -2.22, w: 0.208, y0: 0.050, y1: 0.560, sh: 0.014, ch: 0.024, cr: 0.012 }, // -0.520 (clean transition behind bulkhead)
    { dx: -2.10, w: 0.292, y0: 0.048, y1: 0.692, sh: 0.020, ch: 0.040, cr: 0.014 }, // -0.400 rear cockpit bulkhead / roll hoop root
    { dx: -1.92, w: 0.304, y0: 0.048, y1: 0.654, sh: 0.014, ch: 0.115, cr: 0.011, tuck: 0.34 }, // cockpit rear-mid
    { dx: -1.68, w: 0.306, y0: 0.048, y1: 0.642, sh: 0.014, ch: 0.120, cr: 0.011, tuck: 0.36 }, // cockpit center (x=+0.02)
    { dx: -1.42, w: 0.296, y0: 0.056, y1: 0.630, sh: 0.014, ch: 0.125, cr: 0.012, tuck: 0.38 }, // cockpit front (x=+0.28)
    { dx: -1.25, w: 0.276, y0: 0.075, y1: 0.618, sh: 0.012, ch: 0.118, cr: 0.011, tuck: 0.36 }, // x=+0.45 cockpit brow (strong lower chamfer!)
    { dx: -0.90, w: 0.230, y0: 0.145, y1: 0.568, sh: 0.008, ch: 0.088, cr: 0.009, tuck: 0.34 }, // x=+0.80 ahead of sidepod — lifts sharply off floor!
    { dx: -0.55, w: 0.192, y0: 0.215, y1: 0.520, sh: 0.006, ch: 0.064, cr: 0.008, tuck: 0.32 }, // x=+1.15 elevated-keel footbox (huge air channel under!)
    { dx: -0.20, w: 0.166, y0: 0.265, y1: 0.472, sh: 0.004, ch: 0.042, cr: 0.007, tuck: 0.30 }, // x=+1.50 slim 207x332mm front bulkhead!
    { dx:  0.00, w: 0.150, y0: 0.268, y1: 0.432, sh: 0.003, ch: 0.032, cr: 0.006, tuck: 0.28 }, // x=+1.70 front axle (razor-slim 164x300mm!)
    { dx:  0.35, w: 0.116, y0: 0.228, y1: 0.340, sh: 0.002, ch: 0.022, cr: 0.005, tuck: 0.24 }, // x=+2.05 taut straight/concave nose descent (112mm tall!)
    { dx:  0.68, w: 0.082, y0: 0.178, y1: 0.245, sh: 0.001, ch: 0.014, cr: 0.004, tuck: 0.18 }, // x=+2.38 slender 67mm needle nose!
    { dx:  0.98, w: 0.056, y0: 0.128, y1: 0.160, sh: 0.000, ch: 0.007, cr: 0.002, tuck: 0.12 }  // x=+2.68 wafer-thin 32mm W17 fighter-jet tip!
  ].map((k) => ({ x: REF.xF + k.dx, tuck: k.tuck ?? 0.24, ...k }));

  const fields = ['w', 'y0', 'y1', 'sh', 'ch', 'cr', 'tuck'];

  // Smooth rounded U-shaped 2026 F1 cockpit aperture bounds (at X_COCKPIT = 0.000, 820 mm total opening length)
  const ckRearEnd = X_COCKPIT - 0.385;   // -0.385 (smooth rear headrest U-arc closes cleanly ahead of engine cover x=-0.390!)
  const ckRearFull = X_COCKPIT - 0.235;  // -0.235 (150 mm smooth elliptical rear headrest U-arc!)
  const ckFrontFull = X_COCKPIT + 0.245; // +0.245 (front 190 mm elliptical U-arc begins)
  const ckFrontEnd = X_COCKPIT + 0.435;  // +0.435 (smooth curved front dash apex, keeping x>=+0.47 W17 nose untouched!)

  // Cluster stations densely along BOTH front and rear rounded U-arcs for silky-smooth curvature!
  const xs = makeStations([
    ...linspace(keys[0].x, ckRearEnd - 0.03, 14),
    ckRearEnd - 0.015, ckRearEnd, ckRearEnd + 0.006, ckRearEnd + 0.016,
    ckRearEnd + 0.032, ckRearEnd + 0.055, ckRearEnd + 0.084, ckRearEnd + 0.116, ckRearFull,
    ...linspace(ckRearFull + 0.035, ckFrontFull - 0.035, 13),
    ckFrontFull, ckFrontFull + 0.030, ckFrontFull + 0.062, ckFrontFull + 0.094,
    ckFrontFull + 0.124, ckFrontFull + 0.148, ckFrontFull + 0.167, ckFrontFull + 0.180,
    ckFrontEnd - 0.004, ckFrontEnd, ckFrontEnd + 0.015, ckFrontEnd + 0.035,
    ...linspace(0.490, REF.xF - 0.06, 14),
    ...linspace(REF.xF - 0.02, REF.xF + 0.980, 22)
  ]);

  const halfPts = 36; // 72 points total per closed ring

  // Build one closed 72-point ring for monocoque cross-section (sculpted lower flank tuck + seamless rounded-U cockpit tub).
  const buildMonoRing = (x, s, cavityDepth, innerHalfW, coamLift) => {
    const y0 = s.y0;
    const y1 = s.y1;
    const H = Math.max(0.025, y1 - y0);
    const w = s.w;
    // Narrow elevated keel + crisp faceted lower-flank taper (wBot ~0.68-0.72*w on forward nose -> taut fighter-jet hull!)
    const wBot = w * (0.80 - s.tuck * 0.62);
    const chineH = Math.min(s.ch, H * 0.30);
    const ySh = y0 + H * 0.82;
    const wSh = w * 0.92;
    const yLip = y1 + coamLift;
    const yFloor = lerp(yLip, 0.220, cavityDepth);
    // Smooth continuous top-deck crown surface shared identically by closed nose & open coaming (ZERO transverse step!)
    const deckY = (zVal) => {
      const u = zVal / Math.max(1e-4, wSh);
      return yLip + s.cr * (1 - u * u * 1.15);
    };
    const isOpen = cavityDepth > 1e-4;
    const openT = smoothstep(0.0, 0.14, cavityDepth);
    // Outer shoulder top landing stays continuous across ckFrontEnd & ckRearEnd (zero lateral jump outside cockpit!)
    const shTopZClosed = w * 0.64;
    const rimCrestTarget = Math.min(wSh - 0.018, innerHalfW + 0.014);
    const shTopZ = isOpen ? Math.max(rimCrestTarget + 0.016, shTopZClosed) : shTopZClosed;
    const zRimCrest = isOpen ? lerp(w * 0.28, rimCrestTarget, openT) : w * 0.28;
    const yRimCrest = deckY(zRimCrest);

    // Right half: i = 0 (bottom center z=0) -> i = halfPts (top center z=0).
    const right = [];
    for (let i = 0; i <= halfPts; i += 1) {
      let z = 0, y = y0;
      if (i <= 5) {
        // Narrow tucked reference keel underside
        const t = i / 5;
        z = wBot * t;
        y = y0 + 0.002 * t * t;
      } else if (i <= 8) {
        // Sculpted deep lower undercut bevel curving smoothly up into lower survival cell flank
        const t = (i - 5) / 3;
        const a = t * Math.PI * 0.5;
        const wMidLow = w * (0.985 - s.tuck * 0.28);
        z = lerp(wBot, wMidLow, Math.sin(a));
        y = y0 + 0.002 + chineH * (1 - Math.cos(a));
      } else if (i <= 19) {
        // Sculpted survival cell flank: tucked cleanly below y=0.35m, flaring smoothly to crisp upper shoulder!
        const t = (i - 8) / 11;
        y = lerp(y0 + 0.002 + chineH, ySh, t);
        const lowerTuck = s.tuck * 0.28 * Math.pow(1 - t, 1.65);
        const bellyBulge = Math.sin(t * Math.PI) * (0.026 + s.sh * 0.85);
        const topTuck = Math.pow(t, 2.0) * 0.050;
        const minClear = openT > 0.05 ? innerHalfW + 0.032 * openT : 0;
        z = Math.max(minClear, w * (0.985 - lowerTuck + bellyBulge - topTuck));
      } else if (i <= 23) {
        // Continuous smooth outer-shoulder radius from (wSh, ySh) up onto top coaming / vanity deck
        const t = (i - 19) / 4;
        const a = t * Math.PI * 0.5;
        z = lerp(wSh, shTopZ, Math.pow(t, 1.05));
        y = lerp(ySh, deckY(shTopZ), Math.pow(Math.sin(a), 0.92));
      } else if (i <= 25) {
        // Smooth top coaming deck curving continuously inward along deckY(z) to the inner lip crest
        const t = (i - 23) / 2;
        z = lerp(shTopZ, zRimCrest, t);
        y = deckY(z);
      } else if (i <= 31) {
        // Rolled 14 mm inner cockpit coaming bevel sweeping cleanly down inner tub wall (or smooth top deck when closed)
        const t = (i - 25) / 6;
        const zClosed = lerp(zRimCrest, w * 0.12, t);
        const yClosed = deckY(zClosed);
        if (isOpen) {
          let zOpen, yOpen;
          if (i === 26) {
            zOpen = innerHalfW + 0.006;
            yOpen = yRimCrest - 0.005 * cavityDepth;
          } else if (i === 27) {
            zOpen = innerHalfW;
            yOpen = yRimCrest - 0.015 * cavityDepth;
          } else {
            const wt = (i - 27) / 4;
            const yWallTop = yRimCrest - 0.015 * cavityDepth;
            const yWallBot = yFloor + 0.026 * cavityDepth;
            zOpen = lerp(innerHalfW, innerHalfW * 0.88, wt);
            yOpen = lerp(yWallTop, yWallBot, wt);
          }
          z = lerp(zClosed, zOpen, openT);
          y = lerp(yClosed, yOpen, openT);
        } else {
          z = zClosed;
          y = yClosed;
        }
      } else {
        // Cockpit tub floor to z=0 (when open) OR nose centerline ridge to z=0 (when closed)
        const t = (i - 31) / 5;
        const zClosed = lerp(w * 0.12, 0, t);
        const yClosed = deckY(zClosed);
        if (isOpen) {
          const fillet = Math.sin(clamp(t * 2.2, 0, 1) * Math.PI * 0.5);
          const zOpen = lerp(innerHalfW * 0.88, 0, t);
          const yOpen = lerp(yFloor + 0.026 * cavityDepth, yFloor, fillet);
          z = lerp(zClosed, zOpen, openT);
          y = lerp(yClosed, yOpen, openT);
        } else {
          z = zClosed;
          y = yClosed;
        }
      }
      right.push([x, y, z]);
    }

    // Assemble full closed 72-point CCW ring: right[0..35] then mirrored left[36..1]
    const ring = [];
    for (let i = 0; i < halfPts; i += 1) ring.push(right[i]);
    for (let i = halfPts; i >= 1; i -= 1) {
      const p = right[i];
      ring.push([p[0], p[1], -p[2]]);
    }
    return ring;
  };

  const rings = [];
  for (const x of xs) {
    const s = sampleTrack(keys, x, fields);
    // True elliptical rounded-U cockpit opening planform (ZERO square bathtub corners, ZERO apex pinch!)
    let wFactor = 0;
    let cavityDepth = 0;
    if (x > ckRearEnd && x < ckFrontEnd) {
      const uR = clamp((x - ckRearEnd) / (ckRearFull - ckRearEnd), 0, 1);
      const uF = clamp((ckFrontEnd - x) / (ckFrontEnd - ckFrontFull), 0, 1);
      const arcR = Math.sqrt(Math.max(0, 1 - Math.pow(1 - uR, 2)));
      const arcF = Math.pow(Math.sqrt(Math.max(0, 1 - Math.pow(1 - uF, 2))), 0.92);
      wFactor = Math.min(arcR, arcF);
      // Smooth sculpted bowl depth at front dash bulkhead (uF) & rear headrest backrest (uR)
      const depthF = Math.pow(clamp(uF / 0.36, 0, 1), 0.68);
      const depthR = smoothstep(0.0, 0.44, uR);
      cavityDepth = Math.min(depthF, depthR);
    }
    // Sleek 2026 F1 inner aperture width: 0.208 m at driver elbows tapering cleanly to 0.172 m at steering/dash
    const tCk = clamp((x - ckRearFull) / (ckFrontFull - ckRearFull), 0, 1);
    const baseInnerW = lerp(0.208, 0.172, smoothstep(0, 1, tCk));
    const innerHalfW = baseInnerW * wFactor;
    // C1-smooth protective side coaming lift fading seamlessly to 0 before x=+0.47 (W17 nose untouched!)
    const coamEnv = smoothstep(ckFrontEnd + 0.035, ckFrontFull, x) * smoothstep(ckRearEnd - 0.045, ckRearFull, x);
    const rearRise = smoothstep(0.0, -0.34, x) * 0.008;
    const coamLift = (0.011 + rearRise) * coamEnv;
    rings.push(buildMonoRing(x, s, cavityDepth, innerHalfW, coamLift));
  }

  // Add REAL 3D RECESSED FRONT NOSE COOLING NOSTRIL at wafer-thin W17 tip (x = +2.680, y in [0.128, 0.160])!
  const tipX = REF.xF + 0.980;
  const buildOvalRing = (x, yc, hy, hz) => {
    const ring = [];
    for (let i = 0; i < halfPts * 2; i += 1) {
      // Match CCW angle sweep starting from bottom center (0, yc - hy)
      const th = -Math.PI * 0.5 + (i / (halfPts * 2)) * TAU;
      const cz = Math.cos(th), sy = Math.sin(th);
      const z = hz * Math.sign(cz) * Math.pow(Math.abs(cz), 0.78);
      const y = yc + hy * Math.sign(sy) * Math.pow(Math.abs(sy), 0.82);
      ring.push([x, y, z]);
    }
    return ring;
  };
  rings.push(buildOvalRing(tipX + 0.005, 0.144, 0.012, 0.047)); // wafer-thin W17 nose lip (+2.685)
  rings.push(buildOvalRing(tipX + 0.007, 0.144, 0.008, 0.030)); // nostril outer rim (+2.687)
  rings.push(buildOvalRing(tipX + 0.004, 0.144, 0.0055, 0.018)); // nostril inner throat entry
  rings.push(buildOvalRing(tipX - 0.022, 0.144, 0.0050, 0.015)); // recessed nostril plenum backwall (26mm deep!)

  return validateSubMesh(buildLoft3D(rings, { capStart: true, capEnd: true, capMode: 'fan' }), 'envelope-monocoque');
}

/* ========================= 2. ENVELOPE ENGINE COVER (UNIFIED W17 ROLL-HOOP AIRBOX + SHARK FIN) ========================= */
function buildEngineCoverMesh() {
  // Seamless 2-piece monolithic 2026 W17 engine cover assembly (ZERO detached ear scoops, ZERO double-decker step!):
  //  1) ONE continuous monolithic sculpted engine cover fairing + unified arched-triangle roll-hoop airbox tower
  //     (razor-thin 11 mm outer cowl lip + REAL 195 mm deep hollow intake throat + hollow rear hot-air cooling cannon),
  //     starting cleanly behind the cockpit rear bulkhead (x <= -0.390 below y=0.728) so ZERO blue pokes into the cockpit!
  //  2) Tall iconic 2026 dorsal SHARK FIN rising boldly from the unified engine-cover spine!
  const segs = 64;
  const half = segs / 2; // i = 0..15 lower skirt + cooling flank, i = 16..32 unified W17 arched-triangle roll-hoop crown

  const coverKeys = [
    { x: REF.xR - 0.035, wBase: 0.088, wMid: 0.092, wNeck: 0.068, wApex: 0.044, y0: 0.275, ySh: 0.428, y1: 0.478 }, // -1.735 rear cannon lip
    { x: REF.xR + 0.060, wBase: 0.110, wMid: 0.108, wNeck: 0.075, wApex: 0.045, y0: 0.205, ySh: 0.448, y1: 0.510 }, // -1.640 seated in coke-bottle
    { x: REF.xR + 0.240, wBase: 0.140, wMid: 0.138, wNeck: 0.086, wApex: 0.042, y0: 0.195, ySh: 0.492, y1: 0.578 }, // -1.460 zero rear seam gap
    { x: REF.xR + 0.500, wBase: 0.178, wMid: 0.176, wNeck: 0.104, wApex: 0.044, y0: 0.200, ySh: 0.560, y1: 0.692 }, // -1.200 smooth monotonic flank
    { x: REF.xR + 0.800, wBase: 0.214, wMid: 0.212, wNeck: 0.120, wApex: 0.050, y0: 0.205, ySh: 0.638, y1: 0.818 }, // -0.900 cooling shelf + dorsal sweep
    { x: X_AIRBOX - 0.30, wBase: 0.236, wMid: 0.232, wNeck: 0.128, wApex: 0.058, y0: 0.215, ySh: 0.694, y1: 0.908 }, // -0.660 unified shoulder->roll-hoop
    { x: X_AIRBOX - 0.12, wBase: 0.244, wMid: 0.236, wNeck: 0.132, wApex: 0.066, y0: 0.225, ySh: 0.728, y1: 0.952 }, // -0.480 taut W17 roll-hoop arch
    { x: X_AIRBOX - 0.03, wBase: 0.234, wMid: 0.224, wNeck: 0.130, wApex: 0.068, y0: 0.235, ySh: 0.736, y1: 0.958 }  // -0.390 strictly behind cockpit (-0.385)!
  ];
  const coverFields = ['wBase', 'wMid', 'wNeck', 'wApex', 'y0', 'ySh', 'y1'];
  const xFrontBase = X_AIRBOX - 0.03; // -0.390 m (5 mm behind closed cockpit rear U-arc at -0.385!)

  // Smooth unified monolithic outer ring: lower skirt (i=0..15) merges seamlessly into W17 arched-triangle roll-hoop (i=15..32)
  const buildOuterCoverRing = (x, s, scale = 1.0, rakeGain = 0) => {
    const ycLow = (s.y0 + s.ySh) * 0.5;
    const right = [];
    for (let i = 0; i <= half; i += 1) {
      let y, z, dx = 0;
      if (i <= 15) {
        // Lower buried skirt + smooth monotonic shrink-wrapped cooling flank rising tangentially into roll-hoop cheeks!
        const u = i / 15;
        if (i <= 3) {
          const tb = i / 3;
          y = s.y0 + 0.016 * tb * tb;
          z = s.wBase * 0.84 * Math.sin(tb * Math.PI * 0.5);
        } else {
          const tf = (i - 3) / 12; // 0 (bottom corner) -> 1 (roll-hoop shoulder ySh)
          const yStart = s.y0 + 0.016;
          y = lerp(yStart, s.ySh, Math.pow(tf, 0.94));
          // Full lower skirt (buried inside sidepod!) tapering smoothly into taut sculpted roll-hoop cheeks
          const wLow = tf < 0.42
            ? lerp(s.wBase * 0.84, s.wBase, Math.sin((tf / 0.42) * Math.PI * 0.5))
            : lerp(s.wBase, s.wNeck, smoothstep(0.42, 1.0, tf));
          z = wLow;
        }
        // Forward rake starts cleanly at the roll-hoop shoulder (i=15, y=ySh=0.736) — ZERO vertices protrude below y=0.728!
        if (rakeGain > 0 && i === 15) {
          dx = rakeGain * 0.014;
        }
      } else {
        // Unified W17 arched-triangle roll-hoop / dorsal spine (tangentially meets i=15 at (wNeck, ySh)!)
        const u = (i - 15) / 17; // 0 -> 1 (apex)
        const th = u * Math.PI * 0.5;
        const cz = Math.cos(th), sy = Math.sin(th);
        const wAtH = lerp(s.wNeck, s.wApex, Math.pow(u, 0.82));
        z = wAtH * Math.pow(Math.max(0, cz), 0.72);
        y = lerp(s.ySh, s.y1, Math.pow(sy, 0.86));
        // Sleek 2026 W17 forward-raked upper airbox cowl brow (rakes cleanly from x=-0.376 at base to x=-0.340 at apex!)
        if (rakeGain > 0) {
          dx = rakeGain * (0.014 + 0.036 * Math.pow(u, 1.15));
        }
      }
      // Uniform scaling around section center (used only for rear hot-air cooling exit cannon)
      if (scale !== 1.0) {
        const yMid = (s.y0 + s.y1) * 0.5;
        y = yMid + (y - yMid) * scale;
        z *= scale;
      }
      right.push([x + dx, y, z]);
    }
    const ring = [];
    for (let i = 0; i < half; i += 1) ring.push(right[i]);
    for (let i = half; i >= 1; i -= 1) ring.push([right[i][0], right[i][1], -right[i][2]]);
    return ring;
  };

  // Helper: build one closed 64-point arched-triangle inner airbox ring (matching i=0..15 bottom floor, i=15..32 arched walls!)
  const frontS = sampleTrack(coverKeys, xFrontBase, coverFields);
  const buildAirboxDuctRing = (xFloor, browRake, yFloor, yTop, wNeck, wApex, floorArc = 0.008) => {
    const right = [];
    for (let i = 0; i <= half; i += 1) {
      let y, z, dx;
      if (i <= 15) {
        // Gently arched bottom lip / floor of the airbox intake mouth (0 -> wNeck)
        const u = i / 15;
        z = wNeck * Math.sin(u * Math.PI * 0.5);
        y = yFloor + floorArc * (1 - Math.cos(u * Math.PI * 0.5));
        dx = 0;
      } else {
        // Matching crisp W17 arched-triangle inner wall (wNeck -> 0 apex)
        const u = (i - 15) / 17;
        const th = u * Math.PI * 0.5;
        const cz = Math.cos(th), sy = Math.sin(th);
        const wAtH = lerp(wNeck, wApex, Math.pow(u, 0.82));
        z = wAtH * Math.pow(Math.max(0, cz), 0.72);
        y = lerp(yFloor + floorArc, yTop, Math.pow(sy, 0.86));
        dx = browRake * Math.pow(u, 1.25);
      }
      right.push([xFloor + dx, y, z]);
    }
    const ring = [];
    for (let i = 0; i < half; i += 1) ring.push(right[i]);
    for (let i = half; i >= 1; i -= 1) ring.push([right[i][0], right[i][1], -right[i][2]]);
    return ring;
  };

  // A) Single monolithic watertight loft:
  //    [rear hollow cooling cannon] -> [unified engine cover + roll-hoop tower] -> [front bulkhead + razor-thin 11 mm W17 lip + 195 mm hollow airbox throat]
  const rearLipS = sampleTrack(coverKeys, REF.xR - 0.035, coverFields);
  const rearInnerS = { ...rearLipS, y0: rearLipS.y0 + 0.045, y1: rearLipS.y1 - 0.012 };
  const outerXs = linspace(REF.xR - 0.01, xFrontBase, 38);
  const outerRings = outerXs.map((x) => {
    const s = sampleTrack(coverKeys, x, coverFields);
    const rakeGain = smoothstep(xFrontBase - 0.16, xFrontBase, x);
    return buildOuterCoverRing(x, s, 1.0, rakeGain);
  });

  // Front bulkhead behind cockpit (strictly x = -0.390 below y = 0.728 -> ZERO blue poking into cockpit tub!),
  // stepping cleanly onto the raised roll-hoop headrest pedestal (y >= 0.728) and curving into the 11 mm razor-thin hollow intake!
  const pedestalRing = (() => {
    const right = [];
    for (let i = 0; i <= half; i += 1) {
      if (i <= 15) {
        const u = i / 15;
        const z = (frontS.wNeck - 0.004) * Math.sin(u * Math.PI * 0.5);
        const y = 0.730 + 0.006 * (1 - Math.cos(u * Math.PI * 0.5));
        const dx = 0.014 * smoothstep(13.5, 15, i);
        right.push([xFrontBase + dx, y, z]);
      } else {
        const u = (i - 15) / 17;
        const th = u * Math.PI * 0.5;
        const cz = Math.cos(th), sy = Math.sin(th);
        const wAtH = lerp(frontS.wNeck - 0.004, frontS.wApex - 0.003, Math.pow(u, 0.82));
        const z = wAtH * Math.pow(Math.max(0, cz), 0.72);
        const y = lerp(frontS.ySh + 0.003, frontS.y1 - 0.0035, Math.pow(sy, 0.86));
        const dx = 0.018 + 0.036 * Math.pow(u, 1.15); // 4 mm crisp machined front lip edge
        right.push([xFrontBase + dx, y, z]);
      }
    }
    const ring = [];
    for (let i = 0; i < half; i += 1) ring.push(right[i]);
    for (let i = half; i >= 1; i -= 1) ring.push([right[i][0], right[i][1], -right[i][2]]);
    return ring;
  })();

  const coverRings = [
    buildOuterCoverRing(REF.xR + 0.145, rearInnerS, 0.68, 0), // inner rear chimney backwall (capped facing -X)
    buildOuterCoverRing(REF.xR + 0.040, rearInnerS, 0.74, 0),
    buildOuterCoverRing(REF.xR - 0.025, rearInnerS, 0.78, 0),
    buildOuterCoverRing(REF.xR - 0.038, rearLipS, 0.88, 0),   // crisp rear cooling cannon exit lip
    buildOuterCoverRing(REF.xR - 0.035, rearLipS, 1.00, 0),
    ...outerRings,
    pedestalRing,                                                                                     // vertical bulkhead behind cockpit + crisp 4 mm outer lip bevel
    buildAirboxDuctRing(xFrontBase + 0.017, 0.035, 0.741, frontS.y1 - 0.005, frontS.wNeck - 0.006, frontS.wApex - 0.004, 0.006), // razor-thin outer lip nose
    buildAirboxDuctRing(xFrontBase + 0.014, 0.032, 0.746, frontS.y1 - 0.011, frontS.wNeck - 0.011, frontS.wApex - 0.008, 0.005), // sharp 11 mm inner cowl lip
    buildAirboxDuctRing(xFrontBase - 0.038, 0.022, 0.740, frontS.y1 - 0.016, frontS.wNeck - 0.015, frontS.wApex - 0.011, 0.005), // hollow dark airbox throat (slopes gently down into shadow!)
    buildAirboxDuctRing(xFrontBase - 0.115, 0.014, 0.732, frontS.y1 - 0.026, frontS.wNeck - 0.023, frontS.wApex - 0.017, 0.005), // deep shadowed turbo duct
    buildAirboxDuctRing(xFrontBase - 0.180, 0.008, 0.724, frontS.y1 - 0.036, frontS.wNeck - 0.030, frontS.wApex - 0.022, 0.004)  // recessed plenum backwall (195 mm deep, capped +X!)
  ];
  const coverBody = validateSubMesh(
    buildLoft3D(coverRings, { capStart: true, capEnd: true, capMode: 'fan' }),
    'engine-cover-body'
  );

  // B) Tall Iconic Sculpted 2026 Dorsal SHARK FIN growing seamlessly from the unified engine-cover spine!
  const finKeys = [
    { x: REF.xR + 0.055, yBot: 0.460, yTop: 0.530, tBot: 0.008, tTop: 0.004 }, // rear base (-1.645)
    { x: REF.xR + 0.120, yBot: 0.485, yTop: 0.815, tBot: 0.010, tTop: 0.0045 }, // tall dramatic rear trailing corner (-1.580)
    { x: REF.xR + 0.330, yBot: 0.560, yTop: 0.872, tBot: 0.011, tTop: 0.0045 }, // -1.370
    { x: REF.xR + 0.640, yBot: 0.695, yTop: 0.918, tBot: 0.012, tTop: 0.005 },  // -1.060
    { x: X_AIRBOX - 0.40, yBot: 0.815, yTop: 0.946, tBot: 0.012, tTop: 0.005 }, // -0.760
    { x: X_AIRBOX - 0.08, yBot: 0.895, yTop: 0.955, tBot: 0.011, tTop: 0.005 }  // -0.440 (tucks cleanly behind airbox apex)
  ];
  const finFields = ['yBot', 'yTop', 'tBot', 'tTop'];
  const finXs = makeStations([
    REF.xR + 0.055, REF.xR + 0.090, REF.xR + 0.125,
    ...linspace(REF.xR + 0.16, X_AIRBOX - 0.08, 18)
  ]);
  const finRings = finXs.map((x) => {
    const s = sampleTrack(finKeys, x, finFields);
    const yMid = lerp(s.yBot, s.yTop, 0.88);
    const tMid = lerp(s.tBot, s.tTop, 0.72);
    return [
      [x, s.yBot, 0],
      [x, s.yBot + 0.004, s.tBot],
      [x, lerp(s.yBot, yMid, 0.5), lerp(s.tBot, tMid, 0.5)],
      [x, yMid, tMid],
      [x, s.yTop - 0.005, s.tTop],
      [x, s.yTop, 0],
      [x, s.yTop - 0.005, -s.tTop],
      [x, yMid, -tMid],
      [x, lerp(s.yBot, yMid, 0.5), -lerp(s.tBot, tMid, 0.5)],
      [x, s.yBot + 0.004, -s.tBot]
    ];
  });
  const sharkFin = validateSubMesh(buildLoft3D(finRings, { capStart: true, capEnd: true, capMode: 'fan' }), 'shark-fin');

  return mergeMeshes([coverBody, sharkFin]);
}

/* ========================= 3. ENVELOPE GEARBOX (SLIM 2026 CARBON TRANSMISSION) ========================= */
function buildGearboxMesh() {
  // Compact sculpted structural carbon bellhousing tucked cleanly inside the tight 2026 coke-bottle waist.
  const keys = [
    { dx: -0.04, w: 0.098, y0: 0.175, y1: 0.390, ch: 0.026 },
    { dx:  0.10, w: 0.114, y0: 0.155, y1: 0.402, ch: 0.028 },
    { dx:  0.38, w: 0.120, y0: 0.130, y1: 0.404, ch: 0.028 },
    { dx:  0.62, w: 0.118, y0: 0.128, y1: 0.396, ch: 0.026 },
    { dx:  0.74, w: 0.102, y0: 0.148, y1: 0.376, ch: 0.024 }
  ].map((k) => ({ x: REF.xR + k.dx, ...k }));

  const fields = ['w', 'y0', 'y1', 'ch'];
  const xs = linspace(keys[0].x, keys[keys.length - 1].x, 18);
  const segs = 32;
  const rings = xs.map((x) => {
    const s = sampleTrack(keys, x, fields);
    const yc = (s.y0 + s.y1) * 0.5;
    const hy = (s.y1 - s.y0) * 0.5;
    const ring = [];
    for (let j = 0; j < segs; j += 1) {
      const th = -Math.PI * 0.5 + (j / segs) * TAU;
      const cz = Math.cos(th), sy = Math.sin(th);
      // Octagonal-chamfered machined transmission cassette
      const topTaper = sy > 0 ? 1 - 0.14 * sy : 1 - 0.06 * (-sy);
      const z = s.w * topTaper * Math.sign(cz) * Math.pow(Math.abs(cz), 0.44);
      const y = yc + hy * Math.sign(sy) * Math.pow(Math.abs(sy), 0.44);
      ring.push([x, y, z]);
    }
    return ring;
  });
  return validateSubMesh(buildLoft3D(rings, { capStart: true, capEnd: true, capMode: 'fan' }), 'envelope-gearbox');
}

/* ========================= 4. ENVELOPE REAR CARRIER (2026 SLIM REAR CRASH STRUCTURE) ========================= */
function buildRearCarrierMesh() {
  // Cleanly exposed tapered 2026 rear crash/impact attenuator sitting between flared rear endplates (NO beam wing!).
  // Ends at x = xR - 0.560 (-2.335) with sculpted recessed FIA LED rain-light bezel at y = 0.380.
  const keys = [
    { dx: -0.560, w: 0.048, y0: 0.322, y1: 0.438, e: 0.36 }, // rain-light mounting tail
    { dx: -0.440, w: 0.064, y0: 0.305, y1: 0.442, e: 0.40 }, // beneath exhaust exit (exhaust at y=0.485)
    { dx: -0.260, w: 0.082, y0: 0.275, y1: 0.442, e: 0.42 }, // swan-neck pylon root zone
    { dx: -0.050, w: 0.098, y0: 0.220, y1: 0.425, e: 0.44 }, // cassette transition
    { dx:  0.140, w: 0.104, y0: 0.185, y1: 0.412, e: 0.46 }  // blends into gearbox
  ].map((k) => ({ x: REF.xR + k.dx, ...k }));

  const fields = ['w', 'y0', 'y1', 'e'];
  const xs = linspace(keys[0].x, keys[keys.length - 1].x, 20);
  const segs = 32;
  const rings = xs.map((x) => {
    const s = sampleTrack(keys, x, fields);
    const yc = (s.y0 + s.y1) * 0.5;
    const hy = (s.y1 - s.y0) * 0.5;
    const ring = [];
    for (let j = 0; j < segs; j += 1) {
      const th = -Math.PI * 0.5 + (j / segs) * TAU;
      const cz = Math.cos(th), sy = Math.sin(th);
      const z = s.w * Math.sign(cz) * Math.pow(Math.abs(cz), s.e);
      const y = yc + hy * Math.sign(sy) * Math.pow(Math.abs(sy), s.e);
      ring.push([x, y, z]);
    }
    return ring;
  });

  // Add subtle recessed rain-light bezel frame at very rear (-0.560)
  const tail = keys[0];
  const makeBezelRing = (x, hz, hy) => {
    const ring = [];
    for (let j = 0; j < segs; j += 1) {
      const th = -Math.PI * 0.5 + (j / segs) * TAU;
      const cz = Math.cos(th), sy = Math.sin(th);
      ring.push([x, 0.380 + hy * Math.sign(sy) * Math.pow(Math.abs(sy), 0.32), hz * Math.sign(cz) * Math.pow(Math.abs(cz), 0.32)]);
    }
    return ring;
  };
  const allRings = [
    makeBezelRing(tail.x + 0.012, 0.032, 0.044), // recessed inner rain-light pocket (capped facing -X)
    makeBezelRing(tail.x - 0.002, 0.034, 0.046), // sharp bezel rim lip
    ...rings
  ];
  return validateSubMesh(buildLoft3D(allRings, { capStart: true, capEnd: true, capMode: 'fan' }), 'envelope-rear-carrier');
}

/* ========================= 5 & 6. 2026 OVERBITE SHARK-MOUTH DOWNWASH SIDEPODS ========================= */
function buildSidepodRightMesh() {
  // Iconic 2026 F1 sidepod (RB22 / SF-26 / MCL40):
  //  - Graceful SWEPT-BACK CURVED overbite shark-mouth visor (inner root +0.668 sweeping -140mm back to outer corner +0.528!)
  //  - Wide, deep TRUE 3D RECESSED shark-mouth radiator intake cavity (240 mm deep!)
  //  - Dramatic shadowed COBRA-BELLY lower undercut (forward belly raised to y=0.25..0.34 m -> 160-250 mm dark channel above floor!)
  //  - Concave top downwash "waterslide" gully + crisp horizontal shoulder crease + ultra-tight coke-bottle waist!
  // Tuck inner wall zIn 30-45 mm deeper inboard along x in [-1.62, -0.35] so sidepod top downwash deck slides
  // continuously INSIDE engine-cover lower flank at EVERY station (100% solid intersection, ZERO daylight gap!).
  const keys = [
    { x: REF.xR + 0.080, zIn: 0.042, zOut: 0.126, yBot: 0.165, yTop: 0.305, uc: 0.05, trough: 0.000, crease: 0.55, ob: 0.000, sw: 0.000 }, // coke-bottle tail (-1.620)
    { x: REF.xR + 0.260, zIn: 0.062, zOut: 0.200, yBot: 0.135, yTop: 0.358, uc: 0.14, trough: 0.015, crease: 0.56, ob: 0.000, sw: 0.000 }, // razor-tight rear waist (-1.440)
    { x: REF.xR + 0.520, zIn: 0.095, zOut: 0.338, yBot: 0.120, yTop: 0.432, uc: 0.26, trough: 0.034, crease: 0.58, ob: 0.000, sw: 0.000 }, // dramatic floor exposure (-1.180)
    { x: REF.xR + 0.860, zIn: 0.138, zOut: 0.515, yBot: 0.132, yTop: 0.508, uc: 0.38, trough: 0.046, crease: 0.60, ob: 0.000, sw: 0.000 }, // waist pinch (-0.840)
    { x: -0.450,         zIn: 0.175, zOut: 0.638, yBot: 0.175, yTop: 0.554, uc: 0.52, trough: 0.048, crease: 0.61, ob: 0.000, sw: 0.000 }, // deeply overlapped into engine cover!
    { x: -0.150,         zIn: 0.220, zOut: 0.666, yBot: 0.235, yTop: 0.566, uc: 0.66, trough: 0.040, crease: 0.61, ob: 0.010, sw: 0.025 }, // dramatic cobra-belly undercut
    { x:  0.140,         zIn: 0.240, zOut: 0.654, yBot: 0.272, yTop: 0.564, uc: 0.72, trough: 0.024, crease: 0.61, ob: 0.036, sw: 0.064 }, // high shadowed cobra belly!
    { x:  0.350,         zIn: 0.246, zOut: 0.624, yBot: 0.305, yTop: 0.556, uc: 0.62, trough: 0.008, crease: 0.61, ob: 0.074, sw: 0.105 }, // forward undercut sweep
    { x:  0.525,         zIn: 0.254, zOut: 0.596, yBot: 0.338, yTop: 0.550, uc: 0.30, trough: 0.000, crease: 0.61, ob: 0.118, sw: 0.138 }  // swept curved shark-mouth visor (+0.643 inner -> +0.505 outer)
  ];
  const fields = ['zIn', 'zOut', 'yBot', 'yTop', 'uc', 'trough', 'crease', 'ob', 'sw'];
  const segs = 64;

  // Build one 64-point CCW ring using identical phase indexing for BOTH outer body AND reentrant hollow intake cavity.
  const buildSidepodRing = (x, s, { insetZ = 0, insetYBot = 0, insetYTop = 0, obScale = 1.0, ucScale = 1.0, swScale = 1.0 } = {}) => {
    const zIn = s.zIn + insetZ;
    const zOut = s.zOut - insetZ;
    const yBot = s.yBot + insetYBot;
    const yTop = s.yTop - insetYTop;
    const w = Math.max(0.03, zOut - zIn);
    const h = Math.max(0.04, yTop - yBot);
    const uc = s.uc * ucScale;
    const yCrease = yBot + h * s.crease;
    // Strong outer-belly uplift carves a crisp dark shadowed tunnel above the stepped carbon floor!
    const yOuterBot = lerp(yBot + 0.012, yBot + h * 0.30, uc * 0.78);
    const zOuterBot = zOut - w * (0.05 + 0.20 * uc);
    const zCrease = zOut;
    const zRidge = zOut - w * (insetZ > 0 ? 0.040 : 0.095);
    const yInnerTop = yTop - s.trough * 0.30 - (insetZ > 0 ? 0.003 : 0.010);
    const yInnerBot = yBot + (insetZ > 0 ? 0.003 : 0.006);

    const ring = [];
    for (let j = 0; j < segs; j += 1) {
      let z = zIn, y = yBot;
      if (j < 16) {
        // High sculpted cobra-belly undercut sweeping smoothly UP & OUT above the stepped floor
        const t = j / 16;
        z = lerp(zIn + 0.008, zOuterBot, t);
        y = lerp(yInnerBot, yOuterBot, Math.pow(t, 1.45));
      } else if (j < 27) {
        // Sculpted outer lower flank (smooth decal surface -> crisp horizontal character crease!)
        const t = (j - 16) / 11;
        z = lerp(zOuterBot, zCrease, Math.pow(t, 0.72));
        y = lerp(yOuterBot, yCrease, t);
      } else if (j < 33) {
        // Crisp upper shoulder chamfer above horizontal character line
        const t = (j - 27) / 6;
        z = lerp(zCrease, zRidge, Math.pow(t, 1.15));
        y = lerp(yCrease, yTop, Math.sin(t * Math.PI * 0.5));
      } else if (j < 52) {
        // Top deck with signature concave downwash "waterslide" gully!
        const t = (j - 33) / 19;
        z = lerp(zRidge, zIn + 0.006, t);
        const baseTop = lerp(yTop, yInnerTop, smoothstep(0, 1, t));
        const gullyMask = Math.sin(Math.pow(t, 0.85) * Math.PI);
        y = baseTop - s.trough * gullyMask * gullyMask;
      } else {
        // Inner root wall tucked cleanly inside monocoque & engine cover
        const t = (j - 52) / 12;
        z = zIn + 0.006 * (1 - Math.sin(t * Math.PI));
        y = lerp(yInnerTop, yInnerBot, t);
      }
      // Graceful curved swept-back planform (inner root projects forward, sweeping smoothly -140mm back toward outer corner!)
      const uZ = clamp((z - zIn) / w, 0, 1);
      const dxSweep = -s.sw * swScale * Math.pow(uZ, 1.38);
      // Forward-projecting 2026 OVERBITE upper visor overhang (+118 mm at upper lip!)
      const uY = clamp((y - yBot) / h, 0, 1);
      const dxOb = s.ob * obScale * Math.pow(smoothstep(0.14, 0.96, uY), 1.15);
      ring.push([x + dxSweep + dxOb, y, z]);
    }
    return ring;
  };

  const outerXs = makeStations([
    ...linspace(REF.xR + 0.080, -0.55, 18),
    ...linspace(-0.50, 0.34, 16),
    ...linspace(0.36, 0.525, 8)
  ]);

  const rings = [];
  for (const x of outerXs) {
    rings.push(buildSidepodRing(x, sampleTrack(keys, x, fields)));
  }

  // Razor-slim 12mm curved swept overbite visor lip -> WIDE, DEEP 240 mm HOLLOW SHARK-MOUTH RADIATOR THROAT!
  const mouthS = sampleTrack(keys, 0.525, fields);
  rings.push(buildSidepodRing(0.532, mouthS, { insetZ: 0.005, insetYBot: 0.005, insetYTop: 0.004, obScale: 1.03, ucScale: 0.55, swScale: 1.00 })); // knife-edge swept visor lip (+0.653 inner -> +0.515 outer)
  rings.push(buildSidepodRing(0.528, mouthS, { insetZ: 0.013, insetYBot: 0.011, insetYTop: 0.010, obScale: 0.97, ucScale: 0.25, swScale: 0.98 })); // crisp inner lip edge
  rings.push(buildSidepodRing(0.476, mouthS, { insetZ: 0.018, insetYBot: 0.015, insetYTop: 0.014, obScale: 0.74, ucScale: 0.10, swScale: 0.85 })); // wide dark hollow throat
  rings.push(buildSidepodRing(0.378, mouthS, { insetZ: 0.025, insetYBot: 0.020, insetYTop: 0.018, obScale: 0.44, ucScale: 0.05, swScale: 0.65 })); // deep shadowed plenum
  rings.push(buildSidepodRing(0.280, mouthS, { insetZ: 0.030, insetYBot: 0.024, insetYTop: 0.020, obScale: 0.20, ucScale: 0.02, swScale: 0.45 })); // slanted radiator backwall (capped facing +X)

  return validateSubMesh(buildLoft3D(rings, { capStart: true, capEnd: true, capMode: 'fan' }), 'sidepod-right');
}

/* ========================= 7. 2026 FRONT WING STATIC (FIA ART. C3.10 ISSUE 14-16) ========================= */
function buildFrontWingStaticMesh() {
  // Exact Final FIA 2026 Art. C3.10 Front Wing Architecture (Issue 14-16):
  //  1) Swept ~23-24° cambered Mainplane (RV-FW-PROFILES) terminating at front tyre INNER wall (|z| = 0.672 m)
  //  2) Main Vertical Inwash Endplate (RV-FWEP-BODY) aligned squarely with front tyre INNER face (0.660 m),
  //     with FIA §23.5 aerodynamic upper-front chamfer & FIA §23.3 concave front-wheel clearance arc!
  //  3) Outboard Structure #1: Wide 225mm Inboard+Outboard Footplate (RV-FWEP-IFP + RV-FWEP-OFP, |z|=0.610->0.900 m,
  //     total width = 1.800 m!) spanning across lower front tyre with upturned outer scroll rim + trailing vortex vane!
  //  4) Outboard Structure #2: Cantilevered Outboard Diveplane / Aero Winglet (RV-FWEP-DIVEPLANE, |z|=0.666->0.875 m)
  //     arching horizontally across mid front tyre height above the footplate!
  //  5) Twin sculpted curved airfoil nose-to-wing pylons.

  // Shared FIA §21.1 leading-edge ~23° sweep curve & §23.3 concave wheel-clearance arc (R=0.4625 @ (xF, y=0.355))
  const fwSweepLE = (az) => {
    const zEff = Math.max(0, Math.sqrt(az * az + 0.0036) - 0.060);
    return REF.xF + 1.022 - 0.390 * zEff; // +2.722 @ z=0 -> +2.482 @ z=0.672 -> +2.394 @ z=0.900
  };
  const wheelClearArcX = (y) => {
    const dy = y - 0.355;
    return REF.xF + Math.sqrt(Math.max(0.145, 0.4625 * 0.4625 - dy * dy)); // +2.09..+2.163 cleanly ahead of tyre +2.055!
  };

  // 1) 2026 Swept Cambered Mainplane (RV-FW-PROFILES, |z| in [0, 0.674])
  const mainplane = validateSubMesh(
    buildSweptAirfoil3D({
      halfSpan: FW_EP_Z + 0.002, // embeds cleanly into vertical inwash endplate wall!
      spanSegs: 40,
      profileSegs: 28,
      spanFn: (_u, au) => {
        const az = au * (FW_EP_Z + 0.002);
        // Gentle central M/spoon arch: center y=0.104 -> trough y=0.094 @ |z|~0.20 -> tip y=0.124 @ endplate
        const centerArch = 0.011 * Math.exp(-Math.pow(au / 0.25, 2));
        const tipRise = 0.030 * Math.pow(au, 1.85);
        const ySpan = 0.094 + centerArch + tipRise;
        const xLead = fwSweepLE(az);
        const chord = lerp(0.285, 0.212, Math.pow(au, 1.15)); // TE: xF+0.737 center -> xF+0.570 endplate
        const angle = lerp(-0.095, -0.142, au); // downforce pitch: TE higher than LE!
        return { xLead, ySpan, chord, angle, thickness: 0.018, camber: 0.012 };
      }
    }),
    'front-wing-mainplane'
  );

  // 2) Main Vertical Inwash Endplate (RV-FWEP-BODY: |z| = 0.674 -> 0.642 inwash, aligned with front tyre inner edge 0.660!)
  const epKeys = [
    { t: 0.00, y: 0.105, z: FW_EP_Z + 0.002, x0: wheelClearArcX(0.105) + 0.004, x1: fwSweepLE(FW_EP_Z) + 0.004, thick: 0.015, inwash: 0.012 },
    { t: 0.20, y: 0.160, z: FW_EP_Z + 0.004, x0: wheelClearArcX(0.160),         x1: fwSweepLE(FW_EP_Z) + 0.002, thick: 0.014, inwash: 0.018 },
    { t: 0.48, y: 0.242, z: FW_EP_Z + 0.000, x0: wheelClearArcX(0.242),         x1: fwSweepLE(FW_EP_Z) - 0.008, thick: 0.013, inwash: 0.025 },
    { t: 0.78, y: 0.328, z: FW_EP_Z - 0.008, x0: wheelClearArcX(0.328),         x1: REF.xF + 0.678,             thick: 0.012, inwash: 0.030 }, // FIA §23.5 upper-front chamfer!
    { t: 1.00, y: 0.386, z: FW_EP_Z - 0.018, x0: wheelClearArcX(0.386),         x1: REF.xF + 0.585,             thick: 0.010, inwash: 0.030 }
  ].map((k) => ({ x: k.t, ...k }));
  const epFields = ['y', 'z', 'x0', 'x1', 'thick', 'inwash'];
  const epSegs = 28;
  const epRings = linspace(0, 1, 24).map((u) => {
    const s = sampleTrack(epKeys, u, epFields);
    const xc = (s.x0 + s.x1) * 0.5;
    const rx = (s.x1 - s.x0) * 0.5;
    const ring = [];
    // Vertical sweep (+Y): outer +Z wall moves -X (LE->TE) -> (+Y) x (-X) = +Z outward!
    for (let j = 0; j < epSegs; j += 1) {
      const th = (j / epSegs) * TAU;
      const cx = Math.cos(th); // +1 LE, -1 TE
      const sz = Math.sin(th); // +1 outer (+Z) wall
      const x = xc + rx * Math.sign(cx) * Math.pow(Math.abs(cx), 0.74);
      // Authentic 2026 inwash curvature (rear edge sweeps inward from 0.674 -> 0.640)
      const inwashZ = -s.inwash * Math.pow((1 - cx) * 0.5, 1.30);
      const edgeTaper = 0.40 + 0.60 * Math.sqrt(Math.max(0.02, 1 - cx * cx * 0.84));
      const z = s.z + inwashZ + s.thick * 0.5 * edgeTaper * sz;
      ring.push([x, s.y, z]);
    }
    return ring;
  });
  const epR = validateSubMesh(buildLoft3D(epRings, { capStart: true, capEnd: true, capMode: 'strip' }), 'fw-endplate-right');
  const epL = validateSubMesh(mirrorZ(epR), 'fw-endplate-left');

  // 3) Outboard Structure #1 — Wide Inboard+Outboard Footplate (RV-FWEP-IFP + RV-FWEP-OFP: |z|=0.610 -> 0.900 m!)
  //    Spans 228 mm OUTBOARD of the vertical endplate across the front tyre, curling up into a crisp outer scroll rim (y=0.194)!
  const fpKeys = [
    { u: 0.00, z: 0.610, y: 0.106, x0: wheelClearArcX(0.106) + 0.010, x1: fwSweepLE(0.610), thick: 0.013, roll: 0.00 }, // IFP inboard bridge
    { u: 0.22, z: 0.674, y: 0.106, x0: wheelClearArcX(0.106) + 0.008, x1: fwSweepLE(0.674), thick: 0.013, roll: 0.00 }, // under vertical endplate
    { u: 0.48, z: 0.752, y: 0.109, x0: wheelClearArcX(0.112) + 0.012, x1: fwSweepLE(0.752), thick: 0.012, roll: 0.05 }, // wide flat OFP tray
    { u: 0.70, z: 0.824, y: 0.118, x0: wheelClearArcX(0.125) + 0.018, x1: fwSweepLE(0.824), thick: 0.011, roll: 0.28 }, // smooth outward upsweep
    { u: 0.85, z: 0.876, y: 0.144, x0: wheelClearArcX(0.150) + 0.022, x1: fwSweepLE(0.876), thick: 0.010, roll: 0.85 }, // rolled outer scroll corner
    { u: 0.94, z: 0.896, y: 0.172, x0: wheelClearArcX(0.175) + 0.022, x1: fwSweepLE(0.896) - 0.010, thick: 0.009, roll: 1.32 }, // vertical outer rim
    { u: 1.00, z: FW_OUTER_Z, y: 0.194, x0: wheelClearArcX(0.195) + 0.020, x1: fwSweepLE(0.900) - 0.025, thick: 0.008, roll: 1.52 } // crisp top of outer rim (FIA §24 <= 0.200!)
  ].map((k) => ({ x: k.u, ...k }));
  const fpFields = ['z', 'y', 'x0', 'x1', 'thick', 'roll'];
  const fpSegs = 22;
  const fpRings = linspace(0, 1, 22).map((u) => {
    const s = sampleTrack(fpKeys, u, fpFields);
    const xc = (s.x0 + s.x1) * 0.5;
    const rx = (s.x1 - s.x0) * 0.5;
    const ny = Math.cos(s.roll);
    const nz = -Math.sin(s.roll);
    const ring = [];
    for (let j = 0; j < fpSegs; j += 1) {
      const th = (j / fpSegs) * TAU;
      const cx = Math.cos(th); // +1 LE, -1 TE
      const sy = -Math.sin(th); // -1 lower, +1 upper
      const x = xc + rx * Math.sign(cx) * Math.pow(Math.abs(cx), 0.72);
      const off = s.thick * 0.5 * sy * (0.45 + 0.55 * Math.sqrt(Math.max(0.02, 1 - cx * cx * 0.82)));
      ring.push([x, s.y + off * ny, s.z + off * nz]);
    }
    return ring;
  });
  const fpR = validateSubMesh(buildLoft3D(fpRings, { capStart: true, capEnd: true, capMode: 'strip' }), 'fw-footplate-right');
  const fpL = validateSubMesh(mirrorZ(fpR), 'fw-footplate-left');

  // 3b) Rear Outboard Trailing Vortex-Control Vane inside RV-FWEP-OFP (|z|=0.785->0.832, y=0.115->0.186)
  const fvSegs = 16;
  const fvRings = linspace(0, 1, 10).map((u) => {
    const y = lerp(0.114, 0.186, u);
    const xTE = wheelClearArcX(y) + 0.018;
    const xLE = xTE + lerp(0.155, 0.105, u);
    const xc = (xTE + xLE) * 0.5, rx = (xLE - xTE) * 0.5;
    const zc = lerp(0.798, 0.824, u);
    const ring = [];
    for (let j = 0; j < fvSegs; j += 1) {
      const th = (j / fvSegs) * TAU;
      const cx = Math.cos(th), sz = Math.sin(th);
      const x = xc + rx * cx;
      const tChord = (cx + 1) * 0.5;
      const zCurve = zc - 0.014 * tChord + 0.008 * Math.sin(tChord * Math.PI);
      const halfT = 0.0042 * (0.40 + 0.60 * Math.sqrt(Math.max(0.02, 1 - cx * cx * 0.85)));
      ring.push([x, y, zCurve + halfT * sz]);
    }
    return ring;
  });
  const fvR = validateSubMesh(buildLoft3D(fvRings, { capStart: true, capEnd: true, capMode: 'strip' }), 'fw-ofp-vane-right');
  const fvL = validateSubMesh(mirrorZ(fvR), 'fw-ofp-vane-left');

  // 4) Outboard Structure #2 — Cantilevered Outboard Diveplane / Aero Winglet (RV-FWEP-DIVEPLANE: |z|=0.666 -> 0.875 m!)
  //    Iconic 2026 mid-height swept cambered horizontal/arched winglet spanning across front tyre above the footplate!
  const dpSegs = 22;
  const dpRings = linspace(0, 1, 20).map((u) => {
    const z = lerp(FW_EP_Z - 0.008, 0.876, u); // rooted 8mm inside vertical endplate, cantilevering 204mm outboard!
    const xLead = lerp(REF.xF + 0.752, REF.xF + 0.662, Math.pow(u, 1.10));
    const chord = lerp(0.242, 0.172, Math.pow(u, 1.20)); // TE stays >= xF+0.490 (135mm clear of front tyre!)
    // Graceful mid-height arch with subtle upturned winglet tip (y = 0.228 -> 0.248 -> 0.284)
    const ySpan = 0.228 + 0.024 * u + 0.032 * Math.pow(u, 2.35);
    const angle = lerp(-0.115, -0.065, u); // slight downforce/inwash camber
    const thick = lerp(0.014, 0.010, u);
    const camber = lerp(0.009, 0.006, u);
    const ca = Math.cos(angle), sa = Math.sin(angle);
    const ring = [];
    // Sweep +Z: j=0 LE (+X), lower sweeps +X->-X, upper sweeps -X->+X -> (+Z) x (+X) = +Y outward!
    for (let j = 0; j < dpSegs; j += 1) {
      const th = (j / dpSegs) * TAU;
      const t = 0.5 * (1 - Math.cos(th));
      const isLower = Math.sin(th) > 0;
      const cOff = Math.sin(t * Math.PI) * camber * (1 - 0.15 * t);
      const halfT = thick * 0.5 * (1.45 * Math.sqrt(Math.max(1e-4, t)) - 0.60 * t - 0.66 * t * t - 0.12 * t * t * t + 0.06 * t);
      const lx = -t * chord;
      const ly = cOff + (isLower ? -halfT * 0.78 : halfT);
      ring.push([xLead + lx * ca - ly * sa, ySpan + lx * sa + ly * ca, z]);
    }
    return ring;
  });
  const dpR = validateSubMesh(buildLoft3D(dpRings, { capStart: true, capEnd: true, capMode: 'strip' }), 'fw-diveplane-right');
  const dpL = validateSubMesh(mirrorZ(dpR), 'fw-diveplane-left');

  // 5) Twin Sculpted Curved Nose-to-Wing Airfoil Pylons (bridging mainplane cleanly up into the elevated razor-slim W17 nose belly;
  //    sloped top contour embeds evenly ~14 mm inside nose underside -> ZERO gap and ZERO top pokethrough!)
  const pySegs = 18;
  const pyRings = linspace(0, 1, 12).map((u) => {
    const x0 = lerp(REF.xF + 0.750, REF.xF + 0.695, u); // rear TE (+2.450 -> +2.395)
    const x1 = lerp(REF.xF + 0.940, REF.xF + 0.895, u); // front LE (+2.640 -> +2.595)
    // Slope top edge to hug raised slim nose belly (yBot=0.175 @ xF+0.70 -> yBot=0.141 @ xF+0.90)
    const yRear = lerp(0.105, 0.188, u);
    const yFront = lerp(0.103, 0.153, u);
    const zc = lerp(0.052, 0.044, u);
    const ring = [];
    for (let j = 0; j < pySegs; j += 1) {
      const th = (j / pySegs) * TAU;
      const cx = Math.cos(th), sz = Math.sin(th); // +1 LE, -1 TE
      const tChord = (cx + 1) * 0.5; // 0 rear, 1 front
      const x = lerp(x0, x1, tChord);
      const y = lerp(yRear, yFront, tChord);
      const tNorm = 1 - tChord;
      const halfT = 0.0052 * (1.35 * Math.sqrt(Math.max(0.01, tNorm)) - 0.55 * tNorm - 0.55 * tNorm * tNorm + 0.15);
      ring.push([x, y, zc + halfT * sz]);
    }
    return ring;
  });
  const pyR = validateSubMesh(buildLoft3D(pyRings, { capStart: true, capEnd: true, capMode: 'strip' }), 'fw-pylon-right');
  const pyL = validateSubMesh(mirrorZ(pyR), 'fw-pylon-left');

  return mergeMeshes([mainplane, epR, epL, fpR, fpL, fvR, fvL, dpR, dpL, pyR, pyL]);
}

/* ========================= 8. 2026 REAR WING STATIC (ZERO BEAM WING! + FLARED ENDPLATES + SWAN-NECK) ========================= */
function buildRearWingStaticMesh() {
  // ZERO BEAM WING! Authentic 2026 3-element-ready rear wing:
  // 1) Fixed cambered spoon mainplane (the 2 movable active flaps are built in 20-car.js)
  const mainplane = validateSubMesh(
    buildSweptAirfoil3D({
      halfSpan: RW_TOP_HALF_Z + 0.004, // embeds 4mm cleanly into flared upper endplates!
      spanSegs: 36,
      profileSegs: 28,
      spanFn: (_u, au) => {
        // Classic gentle 2026 central spoon dip: y=0.742 @ center -> y=0.774 @ endplates
        const ySpan = 0.742 + 0.032 * smoothstep(0.12, 0.96, au);
        const xLead = REF.xR - 0.192 - 0.016 * Math.pow(au, 1.7); // exact LE -1.967 cleanly inside endplate LE -1.940!
        const chord = lerp(0.260, 0.224, Math.pow(au, 1.4));
        const angle = lerp(-0.165, -0.115, au); // downforce pitch: TE higher than LE!
        return { xLead, ySpan, chord, angle, thickness: 0.020, camber: 0.014 };
      }
    }),
    'rear-wing-mainplane'
  );

  // 2) Signature 2026 Flared V/S-Silhouette 3D Endplates (RV-RWEP-BODY):
  //    Narrow lower leg |z|=0.355 (y=0.295..0.44) -> S-flare -> upper vertical wall |z|=0.545 (y=0.72..0.955)
  //    with angled lower-rear aerodynamic cutout & sculpted upper-rear vortex louver scallops!
  const epKeys = [
    { u: 0.00, y: 0.295, z: RW_BOT_HALF_Z,         x0: REF.xR - 0.425, x1: REF.xR - 0.165, thick: 0.014 },
    { u: 0.18, y: 0.425, z: RW_BOT_HALF_Z + 0.004, x0: REF.xR - 0.445, x1: REF.xR - 0.165, thick: 0.014 },
    { u: 0.34, y: 0.525, z: 0.408,                 x0: REF.xR - 0.615, x1: REF.xR - 0.170, thick: 0.014 }, // lower-rear cutout ends
    { u: 0.50, y: 0.625, z: 0.488,                 x0: REF.xR - 0.716, x1: REF.xR - 0.175, thick: 0.014 }, // steep S-flare
    { u: 0.66, y: 0.725, z: RW_TOP_HALF_Z,         x0: REF.xR - 0.718, x1: REF.xR - 0.180, thick: 0.014 }, // mainplane junction (0.535!)
    { u: 0.84, y: 0.855, z: RW_TOP_HALF_Z + 0.002, x0: REF.xR - 0.718, x1: REF.xR - 0.215, thick: 0.013 }, // upper vertical wall
    { u: 0.94, y: 0.925, z: RW_TOP_HALF_Z - 0.004, x0: REF.xR - 0.714, x1: REF.xR - 0.285, thick: 0.012 }, // swept upper-front corner
    { u: 1.00, y: 0.955, z: RW_TOP_HALF_Z - 0.014, x0: REF.xR - 0.696, x1: REF.xR - 0.365, thick: 0.010 }  // rolled top rim
  ].map((k) => ({ x: k.u, ...k }));
  const epFields = ['y', 'z', 'x0', 'x1', 'thick'];
  const epSegs = 26;
  const epRings = linspace(0, 1, 26).map((u) => {
    const s = sampleTrack(epKeys, u, epFields);
    const xc = (s.x0 + s.x1) * 0.5;
    const rx = (s.x1 - s.x0) * 0.5;
    const ring = [];
    // Subtle sculpted 3-louver upper-rear vortex ripple on outer wall (y in [0.76, 0.90])
    const louverY = (s.y > 0.76 && s.y < 0.90) ? Math.sin(((s.y - 0.76) / 0.14) * Math.PI * 6) : 0;
    for (let j = 0; j < epSegs; j += 1) {
      const th = (j / epSegs) * TAU;
      const cx = Math.cos(th); // +1 at LE, -1 at TE
      const sz = Math.sin(th); // +1 outer wall moving LE->TE (-X) -> (+Y)x(-X) = +Z outward!
      const x = xc + rx * Math.sign(cx) * Math.pow(Math.abs(cx), 0.76);
      const edgeTaper = 0.42 + 0.58 * Math.sqrt(Math.max(0.02, 1 - cx * cx * 0.85));
      // Vortex louver indentation near rear-upper outer panel
      const louverMask = (sz > 0.3 && cx < -0.25 && cx > -0.82) ? 0.0032 * louverY : 0;
      const z = s.z + s.thick * 0.5 * edgeTaper * sz + louverMask;
      ring.push([x, s.y, z]);
    }
    return ring;
  });
  const epR = validateSubMesh(buildLoft3D(epRings, { capStart: true, capEnd: true, capMode: 'strip' }), 'rw-endplate-right');
  const epL = validateSubMesh(mirrorZ(epR), 'rw-endplate-left');

  // 3) Twin Sculpted Airfoil Swan-Neck Pylons hooking cleanly OVER THE TOP of the mainplane LE!
  const swanKeys = [
    { u: 0.00, px: REF.xR - 0.175, y: 0.395, chord: 0.092 }, // embedded in rear crash structure top
    { u: 0.25, px: REF.xR - 0.205, y: 0.525, chord: 0.080 },
    { u: 0.52, px: REF.xR - 0.215, y: 0.655, chord: 0.068 },
    { u: 0.72, px: REF.xR - 0.168, y: 0.752, chord: 0.060 }, // sweeps forward clear of mainplane LE (-1.967)
    { u: 0.86, px: REF.xR - 0.195, y: 0.802, chord: 0.054 }, // graceful swan-neck crest over LE!
    { u: 1.00, px: REF.xR - 0.268, y: 0.752, chord: 0.050 }  // hooks down cleanly onto mainplane upper deck!
  ].map((k) => ({ x: k.u, ...k }));
  const swanFields = ['px', 'y', 'chord'];
  const swanSegs = 16;
  const swanSamples = linspace(0, 1, 20).map((u) => sampleTrack(swanKeys, u, swanFields));
  const swanRings = swanSamples.map((s, idx) => {
    const prev = swanSamples[Math.max(0, idx - 1)];
    const next = swanSamples[Math.min(swanSamples.length - 1, idx + 1)];
    const tx = next.px - prev.px;
    const ty = next.y - prev.y;
    const tLen = Math.hypot(tx, ty) || 1;
    // Perpendicular chord-forward unit vector F = (Ty, -Tx): guarantees T x (-F) = +Z (strictly outward everywhere!)
    const fx = ty / tLen;
    const fy = -tx / tLen;
    const zc = 0.066; // twin pylons straddling central exhaust & actuator pod!
    const ring = [];
    for (let j = 0; j < swanSegs; j += 1) {
      const th = (j / swanSegs) * TAU;
      const cx = Math.cos(th); // +1 LE (+F), -1 TE (-F)
      const sz = Math.sin(th); // +1 outer (+Z) moving -F -> T x (-F) = +Z outward!
      const tNorm = (1 - cx) * 0.5;
      const halfT = 0.0058 * (1.38 * Math.sqrt(Math.max(0.01, tNorm)) - 0.58 * tNorm - 0.55 * tNorm * tNorm + 0.14);
      const lx = cx * s.chord * 0.5;
      ring.push([s.px + lx * fx, s.y + lx * fy, zc + halfT * sz]);
    }
    return ring;
  });
  const swanR = validateSubMesh(buildLoft3D(swanRings, { capStart: true, capEnd: true, capMode: 'strip' }), 'rw-swan-right');
  const swanL = validateSubMesh(mirrorZ(swanR), 'rw-swan-left');

  return mergeMeshes([mainplane, epR, epL, swanR, swanL]);
}

/* ========================= 9. 2026 STEPPED FLAT FLOOR + BARGEBOARDS + SHALLOWER DIFFUSER ========================= */
function buildVenturiFloorMesh() {
  // 1) Main 2026 50 mm Stepped Flat Floor + T-Tray Bib Prow + Extended Shallower Diffuser
  //    (with crisp 50 mm step wall, outer diffuser vertical sidewalls & central starter cutout!)
  const keys = [
    { x: REF.xR - 0.360, halfW: 0.475, zStep: 0.160, diffLift: 0.240, wallDrop: 0.145, starter: 0.018 }, // diffuser exit lip (-2.060)
    { x: REF.xR - 0.120, halfW: 0.475, zStep: 0.185, diffLift: 0.142, wallDrop: 0.105, starter: 0.008 }, // smooth curved diffuser ramp
    { x: REF.xR + 0.120, halfW: 0.478, zStep: 0.205, diffLift: 0.052, wallDrop: 0.045, starter: 0.000 }, // diffuser throat entry
    { x: REF.xR + 0.355, halfW: 0.485, zStep: 0.215, diffLift: 0.000, wallDrop: 0.000, starter: 0.000 }, // rear tyre cutout inner (82mm clear of rear tyre 0.5675!)
    { x: REF.xR + 0.490, halfW: FLOOR_HALF_Z, zStep: 0.215, diffLift: 0.000, wallDrop: 0.000, starter: 0.000 }, // full 1.336 m stepped deck!
    { x: -0.700,         halfW: FLOOR_HALF_Z, zStep: 0.215, diffLift: 0.000, wallDrop: 0.000, starter: 0.000 },
    { x:  0.100,         halfW: FLOOR_HALF_Z, zStep: 0.215, diffLift: 0.000, wallDrop: 0.000, starter: 0.000 },
    { x: REF.xF - 1.220, halfW: FLOOR_HALF_Z, zStep: 0.210, diffLift: 0.000, wallDrop: 0.000, starter: 0.000 }, // front floor shoulder (+0.480)
    { x: REF.xF - 1.000, halfW: 0.662,        zStep: 0.202, diffLift: 0.000, wallDrop: 0.000, starter: 0.000 }, // clean swept floor leading corner (+0.700)
    { x: REF.xF - 0.780, halfW: 0.545,        zStep: 0.190, diffLift: 0.000, wallDrop: 0.000, starter: 0.000 }, // seamless wake-fence mounting deck (+0.920)
    { x: REF.xF - 0.580, halfW: 0.305,        zStep: 0.165, diffLift: 0.000, wallDrop: 0.000, starter: 0.000 }, // bib neck (+1.120)
    { x: REF.xF - 0.450, halfW: 0.142,        zStep: 0.135, diffLift: 0.000, wallDrop: 0.000, starter: 0.000 }  // T-tray front bib prow (+1.250 — open air ahead under elevated nose!)
  ];
  const fields = ['halfW', 'zStep', 'diffLift', 'wallDrop', 'starter'];
  const floorXs = makeStations([
    ...linspace(REF.xR - 0.360, REF.xR + 0.360, 18),
    REF.xR + 0.400, REF.xR + 0.450, REF.xR + 0.500,
    ...linspace(REF.xR + 0.560, REF.xF - 1.240, 16),
    ...linspace(REF.xF - 1.200, REF.xF - 0.450, 12)
  ]);

  // Explicit 60-point cross-section (30 top, 30 bottom) matching exact z pairs for strip end-caps!
  // Sample half-width z fractions from +1 (outer right) -> 0 (center) -> -1 (outer left).
  const halfFrac = [
    1.000, 0.975, 0.920, 0.840, 0.740, 0.630, 0.520, 0.420,
    0.355, 0.335, 0.315, // crisp 50mm step transition zone!
    0.260, 0.180, 0.115, 0.060, 0.000
  ]; // 16 pts from +halfW to 0 -> 31 pts across top (index 0 = +halfW, index 15 = 0, index 30 = -halfW)
  // Full loop: 0 (+halfW mid), 1..29 (top from + to -), 30 (-halfW mid), 31..59 (bot from - to +) => 60 pts!
  const zFracs = [];
  for (let i = 0; i < halfFrac.length; i += 1) zFracs.push(halfFrac[i]);
  for (let i = halfFrac.length - 2; i >= 0; i -= 1) zFracs.push(-halfFrac[i]);
  // zFracs has 31 entries: zFracs[0] = +1, zFracs[15] = 0, zFracs[30] = -1.

  const floorRings = floorXs.map((x) => {
    const s = sampleTrack(keys, x, fields);
    const yr = yRefAt(x);
    const ys = yStepAt(x);
    const slabT = 0.020;

    const evalProfile = (zf) => {
      const az = Math.abs(zf);
      const z = zf * s.halfW;
      // 50 mm step wall at |z| = s.zStep (smoothly fades out in diffuser ramp and narrow T-tray bib)
      const stepActive = clamp((s.halfW - s.zStep) / 0.08, 0, 1) * (1 - clamp(s.diffLift / 0.08, 0, 1));
      const stepBlend = smoothstep(s.zStep - 0.018, s.zStep + 0.018, az * s.halfW) * stepActive;
      // Base reference + 50mm step + smooth diffuser ramp!
      let yBot = lerp(yr, ys, stepBlend) + s.diffLift;
      // Subtle diffuser tunnel outer arch & central starter cutout at rear exit
      if (s.diffLift > 1e-4) {
        const starterMask = 1 - smoothstep(0.075, 0.115, az * s.halfW);
        yBot += s.starter * starterMask;
      }
      let yTop = yBot + slabT;
      // Outer diffuser vertical side skirt wall (forms real 3D diffuser tunnel edges!)
      if (s.wallDrop > 1e-4 && az > 0.91) {
        const wallMask = smoothstep(0.91, 0.975, az);
        yBot -= s.wallDrop * wallMask;
      }
      // Subtle raised outer floor lip ridge along mid-deck
      if (stepActive > 0.5 && az > 0.94) {
        yTop += 0.007 * smoothstep(0.94, 0.995, az);
      }
      return { z, yBot, yTop };
    };

    const ring = [];
    const pRight = evalProfile(1.0);
    ring.push([x, (pRight.yBot + pRight.yTop) * 0.5, pRight.z]); // j = 0 (+halfW)
    for (let k = 1; k < zFracs.length - 1; k += 1) {
      const p = evalProfile(zFracs[k]);
      ring.push([x, p.yTop, p.z]); // j = 1..29 (top, +Z -> -Z)
    }
    const pLeft = evalProfile(-1.0);
    ring.push([x, (pLeft.yBot + pLeft.yTop) * 0.5, pLeft.z]); // j = 30 (-halfW)
    for (let k = zFracs.length - 2; k >= 1; k -= 1) {
      const p = evalProfile(zFracs[k]);
      ring.push([x, p.yBot, p.z]); // j = 31..59 (bot, -Z -> +Z)
    }
    return ring;
  });

  const mainFloor = validateSubMesh(
    buildLoft3D(floorRings, { capStart: true, capEnd: true, capMode: 'strip' }),
    'floor-stepped-diffuser'
  );

  // 2) Longitudinal Slot-Gap Floor Edge Wing (14 mm crisp slot outboard of main floor edge!)
  const ewXs = linspace(REF.xR + 0.480, REF.xF - 1.310, 24);
  const ewSegs = 18;
  const ewRings = ewXs.map((x) => {
    const u = (x - ewXs[0]) / (ewXs[ewXs.length - 1] - ewXs[0]);
    const endTaper = Math.sin(clamp(u, 0, 1) * Math.PI);
    const width = 0.012 + 0.024 * Math.pow(endTaper, 0.45);
    const scrollLift = 0.010 + 0.016 * Math.pow(endTaper, 0.55);
    const ys = yStepAt(x) + 0.008;
    const zIn = FLOOR_HALF_Z + 0.014; // 14 mm crisp longitudinal slot gap!
    const ring = [];
    // Sweeps +X: build CCW cross-section (bottom zIn->zOut, curl up, top zOut->zIn)
    const halfE = ewSegs / 2;
    for (let j = 0; j < ewSegs; j += 1) {
      if (j < halfE) {
        const t = j / (halfE - 1);
        const z = zIn + width * t;
        const y = ys + scrollLift * Math.pow(t, 2.2);
        ring.push([x, y, z]);
      } else {
        const t = 1 - (j - halfE) / (halfE - 1);
        const z = zIn + width * t;
        const y = ys + scrollLift * Math.pow(t, 2.2) + 0.009 * (0.45 + 0.55 * Math.sin(t * Math.PI));
        ring.push([x, y, z]);
      }
    }
    return ring;
  });
  const ewR = validateSubMesh(buildLoft3D(ewRings, { capStart: true, capEnd: true, capMode: 'fan' }), 'floor-edge-wing-right');
  const ewL = validateSubMesh(mirrorZ(ewR), 'floor-edge-wing-left');

  // 3) Taut Contoured 2026 Floor Foot Baseplate (RV-FLOOR-FOOT: outer edge hugs exact 0.900 -> 0.680 vane cascade,
  //    inner edge overlaps cleanly inside mainFloor at every X -> ZERO protruding pancake, ZERO floating gap!)
  const footKeys = [
    { x: REF.xF - 1.240, zIn: 0.420, zOut: 0.682, y: yStepAt(REF.xF - 1.24) + 0.002, curl: 0.003 }, // +0.460 hugs vane3 TE (0.680)
    { x: REF.xF - 0.980, zIn: 0.400, zOut: 0.768, y: yStepAt(REF.xF - 0.98) + 0.002, curl: 0.004 }, // +0.720 hugs vane3 LE (0.765)
    { x: REF.xF - 0.760, zIn: 0.350, zOut: 0.838, y: yStepAt(REF.xF - 0.76) + 0.002, curl: 0.005 }, // +0.940 hugs vane2 LE (0.835)
    { x: REF.xF - 0.560, zIn: 0.250, zOut: 0.898, y: yStepAt(REF.xF - 0.56) + 0.002, curl: 0.006 }  // +1.140 hugs vane1 LE (0.896), overlaps mainFloor!
  ];
  const footFields = ['zIn', 'zOut', 'y', 'curl'];
  const footSegs = 18;
  const footRings = linspace(footKeys[0].x, footKeys[footKeys.length - 1].x, 16).map((x) => {
    const s = sampleTrack(footKeys, x, footFields);
    const halfF = footSegs / 2;
    const ring = [];
    for (let j = 0; j < footSegs; j += 1) {
      if (j < halfF) {
        const t = j / (halfF - 1);
        const z = lerp(s.zIn, s.zOut, t);
        const y = s.y + s.curl * Math.pow(t, 2.4);
        ring.push([x, y, z]);
      } else {
        const t = 1 - (j - halfF) / (halfF - 1);
        const z = lerp(s.zIn, s.zOut, t);
        const y = s.y + s.curl * Math.pow(t, 2.4) + 0.018;
        ring.push([x, y, z]);
      }
    }
    return ring;
  });
  const footR = validateSubMesh(buildLoft3D(footRings, { capStart: true, capEnd: true, capMode: 'fan' }), 'floor-foot-right');
  const footL = validateSubMesh(mirrorZ(footR), 'floor-foot-left');

  // 4) Authentic 2026 Mercedes W17 Style 3-Element FRONT-HIGH -> REAR-LOW Outboard-to-Inboard Floor Boards (RV-FLOOR-BOARD!)
  //    Leading edge sits wide outboard (|z| = 0.900, nearly flush with front tyre outer edge 0.940) at yTop = 0.445 m
  //    with a sculpted rounded top-leading corner, cascading cleanly downward & inward into the stepped floor edge (0.680)!
  const buildInwashVaneRight = ({ xLE, xTE, zLE, zTE, yBot, yTopLE, yTopTE, camber = 0.014, thick = 0.0085, leadRound = 0.030, label }) => {
    const vSegs = 18;
    const rings = linspace(0, 1, 16).map((u) => {
      // Smooth rounded top-leading corner (sweeps LE gracefully rearward over the top 22% of vane height!)
      const cornerRound = Math.pow(smoothstep(0.76, 1.0, u), 1.65);
      const xLEEff = xLE - leadRound * cornerRound;
      const zLEEff = zLE - (zLE - zTE) * (leadRound / Math.max(0.08, xLE - xTE)) * cornerRound;
      const yLE = lerp(yBot, yTopLE, u);
      const yTE = lerp(yBot, yTopTE, u);
      const topInwash = -0.014 * Math.pow(u, 1.5);
      const ring = [];
      for (let j = 0; j < vSegs; j += 1) {
        const th = (j / vSegs) * TAU;
        const cx = Math.cos(th); // +1 LE, -1 TE
        const sz = Math.sin(th); // +1 outer (+Z) moving LE->TE (-X) -> (+Y)x(-X) = +Z outward!
        const tChord = (cx + 1) * 0.5;
        const x = lerp(xTE, xLEEff, tChord);
        const y = lerp(yTE, yLE, tChord);
        const zMid = lerp(zTE, zLEEff, tChord) + camber * Math.sin(tChord * Math.PI) + topInwash;
        const edgeTaper = 0.36 + 0.64 * Math.sqrt(Math.max(0.02, 1 - cx * cx * 0.85));
        const z = zMid + thick * 0.5 * edgeTaper * sz;
        ring.push([x, y, z]);
      }
      return ring;
    });
    return validateSubMesh(buildLoft3D(rings, { capStart: true, capEnd: true, capMode: 'strip' }), label);
  };

  // Three staggered, cambered FRONT-HIGH -> REAR-LOW vertical carbon vanes (|z| = 0.900 -> 0.680, maxX = +1.140 <= +1.16!)
  const vane1R = buildInwashVaneRight({
    xLE: 1.140, xTE: 0.900, zLE: 0.896, zTE: 0.815,
    yBot: 0.086, yTopLE: 0.445, yTopTE: 0.380, camber: 0.014, thick: 0.0085, leadRound: 0.044, label: 'bargeboard-vane1-right'
  });
  const vane2R = buildInwashVaneRight({
    xLE: 0.940, xTE: 0.700, zLE: 0.835, zTE: 0.745,
    yBot: 0.086, yTopLE: 0.385, yTopTE: 0.305, camber: 0.014, thick: 0.0085, leadRound: 0.028, label: 'bargeboard-vane2-right'
  });
  const vane3R = buildInwashVaneRight({
    xLE: 0.740, xTE: 0.460, zLE: 0.765, zTE: 0.680,
    yBot: 0.086, yTopLE: 0.310, yTopTE: 0.210, camber: 0.013, thick: 0.0080, leadRound: 0.020, label: 'bargeboard-vane3-right'
  });

  // Sleek thin curved top tie-strake sloping gracefully DOWNWARD from front (+1.07, y=0.416) to rear (+0.48, y=0.218)
  const boomSegs = 12;
  const boomRings = linspace(0, 1, 14).map((u) => {
    // u = 0 (rear +0.48) -> u = 1 (front +1.07), sweeps +X -> outward CCW!
    const x = lerp(0.480, 1.070, u);
    const y = lerp(0.218, 0.418, Math.pow(u, 0.92));
    const zc = lerp(0.678, 0.864, u);
    const w = lerp(0.018, 0.022, u);
    const ring = [];
    for (let j = 0; j < boomSegs; j += 1) {
      const th = -Math.PI * 0.5 + (j / boomSegs) * TAU;
      const cz = Math.cos(th), sy = Math.sin(th);
      ring.push([x, y + 0.0038 * sy, zc + w * 0.5 * cz]);
    }
    return ring;
  });
  const boomR = validateSubMesh(buildLoft3D(boomRings, { capStart: true, capEnd: true, capMode: 'fan' }), 'bargeboard-boom-right');

  const vane1L = validateSubMesh(mirrorZ(vane1R), 'bargeboard-vane1-left');
  const vane2L = validateSubMesh(mirrorZ(vane2R), 'bargeboard-vane2-left');
  const vane3L = validateSubMesh(mirrorZ(vane3R), 'bargeboard-vane3-left');
  const boomL = validateSubMesh(mirrorZ(boomR), 'bargeboard-boom-left');

  return mergeMeshes([
    mainFloor, ewR, ewL, footR, footL,
    vane1R, vane2R, vane3R, boomR,
    vane1L, vane2L, vane3L, boomL
  ]);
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

  // Magic 'FS01' + version 1 + part count (strictly 9 parts!)
  chunks.push(0x46, 0x53, 0x30, 0x31, 1, parts.length);

  let totalVerts = 0;
  let totalTris = 0;
  const partStats = [];

  for (const part of parts) {
    const split = applyCreaseSplit(part.mesh, part.creaseAngle ?? 38);
    const { positions, normals, indices } = split;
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

    partStats.push({
      name: part.name,
      vCount,
      tris: iCount / 3,
      bounds: { minX, maxX, minY, maxY, minZ, maxZ }
    });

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

    // Delta-encoded Uint16 quantized positions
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

    // Delta-encoded Octahedral Int8x2 normals
    let pnx = 0, pny = 0;
    for (let i = 0; i < normals.length; i += 3) {
      const [ox, oy] = octEncode(normals[i], normals[i + 1], normals[i + 2]);
      writeVarZigZag(chunks, ox - pnx);
      writeVarZigZag(chunks, oy - pny);
      pnx = ox; pny = oy;
    }

    // Delta-encoded triangle indices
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

  return { raw, compressed, base64: compressed.toString('base64'), totalVerts, totalTris, partStats };
}

/* ========================= SEAM-SEAL INVARIANT VERIFICATION ========================= */
function assertEngineCoverSidepodSeam(engineCover, sidepodRight) {
  const ec = engineCover.positions;
  const sp = sidepodRight.positions;
  for (let x = REF.xR + 0.08; x <= X_AIRBOX + 0.005; x += 0.06) {
    let ecMinY = Infinity;
    let spMinZ = Infinity;
    for (let i = 0; i < ec.length; i += 3) {
      if (Math.abs(ec[i] - x) < 0.035 && ec[i + 2] >= -0.01) {
        if (ec[i + 1] < ecMinY) ecMinY = ec[i + 1];
      }
    }
    for (let i = 0; i < sp.length; i += 3) {
      if (Math.abs(sp[i] - x) < 0.035 && sp[i + 2] < spMinZ) spMinZ = sp[i + 2];
    }
    let spInnerTopY = -Infinity;
    for (let i = 0; i < sp.length; i += 3) {
      if (Math.abs(sp[i] - x) < 0.035 && sp[i + 2] <= spMinZ + 0.035) {
        if (sp[i + 1] > spInnerTopY) spInnerTopY = sp[i + 1];
      }
    }
    let ecWAtSpTop = 0;
    for (let i = 0; i < ec.length; i += 3) {
      if (Math.abs(ec[i] - x) < 0.035 && Math.abs(ec[i + 1] - spInnerTopY) < 0.045) {
        if (ec[i + 2] > ecWAtSpTop) ecWAtSpTop = ec[i + 2];
      }
    }
    if (!(ecMinY < spInnerTopY - 0.08)) {
      throw new Error(`Engine-cover/sidepod Y-seam gap at x=${x.toFixed(3)}: ec.y0=${ecMinY.toFixed(3)} vs sp.yInnerTop=${spInnerTopY.toFixed(3)}`);
    }
    if (!(spMinZ < ecWAtSpTop - 0.015)) {
      throw new Error(`Engine-cover/sidepod Z-seam gap at x=${x.toFixed(3)}: sp.zIn=${spMinZ.toFixed(3)} vs ec.wAtSpTop=${ecWAtSpTop.toFixed(3)}`);
    }
  }
}

/* ========================= GENERATE ALL 9 PARTS ========================= */
function buildCarAssetParts() {
  const engineCover = buildEngineCoverMesh();
  const sidepodR = buildSidepodRightMesh();
  const sidepodL = validateSubMesh(mirrorZ(sidepodR), 'sidepod-left');
  assertEngineCoverSidepodSeam(engineCover, sidepodR);

  return [
    { name: 'envelope-monocoque', zone: 'bodyRearBridge', material: 'paint', isEnvelope: true, creaseAngle: 36, mesh: buildMonocoqueMesh() },
    { name: 'envelope-engine-cover', zone: 'bodyRearBridge', material: 'paintDeep', isEnvelope: true, creaseAngle: 36, mesh: engineCover },
    { name: 'envelope-gearbox', zone: 'gearbox', material: 'darkMetal', isEnvelope: true, creaseAngle: 36, mesh: buildGearboxMesh() },
    { name: 'envelope-rear-carrier', zone: 'rear', material: 'darkMetal', isEnvelope: true, creaseAngle: 36, mesh: buildRearCarrierMesh() },
    { name: 'sidepod-right', zone: 'bodyRearBridge', material: 'paintDeep', isEnvelope: false, creaseAngle: 36, mesh: sidepodR },
    { name: 'sidepod-left', zone: 'bodyRearBridge', material: 'paintDeep', isEnvelope: false, creaseAngle: 36, mesh: sidepodL },
    { name: 'front-wing-static', zone: 'frontSpan', material: 'carbonWing', isEnvelope: false, creaseAngle: 35, mesh: buildFrontWingStaticMesh() },
    { name: 'rear-wing-static', zone: 'rearSpan', material: 'carbonWing', isEnvelope: false, creaseAngle: 35, mesh: buildRearWingStaticMesh() },
    { name: 'floor-venturi', zone: 'bridge', material: 'carbon', isEnvelope: false, creaseAngle: 35, mesh: buildVenturiFloorMesh() }
  ];
}

/**
 * Read-only source export for the glTF pipeline. The original FS01 pack path
 * remains unchanged; callers receive the same closed surfaces and crease split.
 */
export function buildCarAssetSourceParts() {
  const closedShells = [];
  const previousSink = sourceValidationSink;
  sourceValidationSink = closedShells;
  let sourceParts;
  try {
    sourceParts = buildCarAssetParts().map((part) => ({
      ...part,
      split: applyCreaseSplit(part.mesh, part.creaseAngle ?? 38),
      signedVolume: computeSignedVolume(part.mesh)
    }));
  } finally {
    sourceValidationSink = previousSink;
  }
  Object.defineProperty(sourceParts, 'closedShells', { value: closedShells, enumerable: false });
  return sourceParts;
}

export const CAR_ASSET_REF = REF;

function buildCarAssetBundle() {
  const parts = buildCarAssetParts();
  const packed = packParts(parts);

  /* ========================= SELF-CONTAINED RFC-1951 SYNC INFLATE + DECODER MODULE ========================= */
  const moduleSource = `/* =========================================================================
   18-car-asset.js — offline-baked & quantized 2026 FIA F1 bodywork mesh pack (auto-generated)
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

const FS_BODY_BRIDGE_X_SPLIT = -0.58;

/** Map a REF-space X coordinate on engine-cover / sidepods / monocoque-spine across wheelbase L. */
function fsMapBodyRearBridgeX(xRef, dims) {
  const dFront = dims.xF - FS_CAR_ASSET_REF.xF;
  const dRear = dims.xR - FS_CAR_ASSET_REF.xR;
  if (xRef >= FS_BODY_BRIDGE_X_SPLIT) return xRef + dFront;
  if (xRef <= FS_CAR_ASSET_REF.xR) return xRef + dRear;
  const t = (xRef - FS_CAR_ASSET_REF.xR) / (FS_BODY_BRIDGE_X_SPLIT - FS_CAR_ASSET_REF.xR);
  return xRef + dRear + (dFront - dRear) * t;
}

function fsFloorTransformParams(dims) {
  const dFront = dims.xF - FS_CAR_ASSET_REF.xF;
  const dRear = dims.xR - FS_CAR_ASSET_REF.xR;
  const R = Number.isFinite(dims.R) ? dims.R : 0.355;
  const wR = Number.isFinite(dims.wR) ? dims.wR : 0.375;
  const frontSpanScale = (dims.tf + 0.20) / FS_CAR_ASSET_REF.frontWingSpan;

  const xDiffRef = FS_CAR_ASSET_REF.xR + 0.120;
  const xCutRef = FS_CAR_ASSET_REF.xR + 0.355;
  const xFrontRef = FS_CAR_ASSET_REF.xF - 1.000;
  const xDiffOut = xDiffRef + dRear;
  const xCutOut = dims.xR + Math.max(0.355, R + 0.042);
  const xFrontOut = xFrontRef + dFront;

  const zCore = 0.22;
  const sFront = clamp((0.900 * frontSpanScale - zCore) / (0.900 - zCore), 0.45, 1.35);
  const midTrackRatio = Math.min(dims.tf, dims.tr) / Math.min(FS_CAR_ASSET_REF.tf, FS_CAR_ASSET_REF.tr);
  const sMidRaw = (0.668 * midTrackRatio - zCore) / (0.668 - zCore);
  const sMidMax = (0.900 * frontSpanScale - 0.055 - zCore) / (0.718 - zCore);
  const sMid = clamp(Math.min(sMidRaw, sMidMax), 0.50, 1.30);
  const rearTrackTarget = 0.485 * (dims.tr / FS_CAR_ASSET_REF.tr);
  const rearTyreLimit = dims.tr * 0.5 - wR * 0.5 - 0.040;
  const zRearTarget = Math.max(zCore + 0.12, Math.min(rearTrackTarget, rearTyreLimit));
  const sRear = clamp((zRearTarget - zCore) / (0.485 - zCore), 0.45, 1.30);

  return {
    dFront, dRear,
    xDiffRef, xCutRef, xFrontRef,
    xDiffOut, xCutOut, xFrontOut,
    zCore, sFront, sMid, sRear
  };
}

/** Map a REF-space (x, z) point on floor-venturi across wheelbase, track, and tyre radius. */
function fsMapFloorPoint(xRef, zRef, dims, params) {
  const p = params || fsFloorTransformParams(dims);
  let xOut;
  let sx = 1;
  if (xRef <= p.xDiffRef) {
    xOut = xRef + p.dRear;
  } else if (xRef <= p.xCutRef) {
    const span = p.xCutRef - p.xDiffRef;
    const t = (xRef - p.xDiffRef) / span;
    xOut = p.xDiffOut + (p.xCutOut - p.xDiffOut) * t;
    sx = (p.xCutOut - p.xDiffOut) / span;
  } else if (xRef < p.xFrontRef) {
    const span = p.xFrontRef - p.xCutRef;
    const t = (xRef - p.xCutRef) / span;
    xOut = p.xCutOut + (p.xFrontOut - p.xCutOut) * t;
    sx = (p.xFrontOut - p.xCutOut) / span;
  } else {
    xOut = xRef + p.dFront;
  }

  let zOut = zRef;
  let sz = 1;
  let szx = 0;
  const az = Math.abs(zRef);
  if (az > p.zCore) {
    const w1Span = 0.16;
    const u1 = clamp((xRef - p.xCutRef) / w1Span, 0, 1);
    const w1 = u1 * u1 * (3 - 2 * u1);
    const dw1 = (u1 > 0 && u1 < 1) ? (6 * u1 * (1 - u1) / w1Span) : 0;

    const w2Span = 0.28;
    const u2 = clamp((xRef - 0.18) / w2Span, 0, 1);
    const w2 = u2 * u2 * (3 - 2 * u2);
    const dw2 = (u2 > 0 && u2 < 1) ? (6 * u2 * (1 - u2) / w2Span) : 0;

    const sZ = p.sRear + (p.sMid - p.sRear) * w1 + (p.sFront - p.sMid) * w2;
    const dsZ = (p.sMid - p.sRear) * dw1 + (p.sFront - p.sMid) * dw2;
    const sign = zRef < 0 ? -1 : 1;
    const excess = az - p.zCore;
    zOut = sign * (p.zCore + excess * sZ);
    sz = sZ;
    szx = sign * excess * dsZ;
  }
  return { x: xOut, z: zOut, sx, sz, szx };
}

/** Instantiate a runtime THREE.BufferGeometry deformed smoothly for current chassis dims. */
function buildCarAssetGeometry(partName, dims) {
  const pack = decodeCarAssetPack();
  const part = pack.parts.get(partName);
  if (!part) return null;

  const srcPos = part.positions;
  const srcNrm = part.normals;
  const baseV = part.vCount;
  const pos = new Float32Array(srcPos.length);
  const nrm = new Float32Array(srcNrm.length);
  const dFront = dims.xF - FS_CAR_ASSET_REF.xF;
  const dRear = dims.xR - FS_CAR_ASSET_REF.xR;
  const rearSpanTarget = clamp(dims.tr / 2 - 0.22, 0.44, 0.58);
  const frontSpanScale = (dims.tf + 0.20) / FS_CAR_ASSET_REF.frontWingSpan;
  const rearSpanScale = rearSpanTarget / FS_CAR_ASSET_REF.rearWingHalfSpan;
  const gearboxExt = Math.max(0, (dims.L - FS_CAR_ASSET_REF.L) * 1.10);
  const bodyBridgeSpan = FS_BODY_BRIDGE_X_SPLIT - FS_CAR_ASSET_REF.xR;
  const bodyBridgeSx = 1 + (dFront - dRear) / bodyBridgeSpan;
  const gearboxSx = 1 + gearboxExt / 0.65;
  const floorParams = part.zone === 'bridge' ? fsFloorTransformParams(dims) : null;

  for (let i = 0; i < srcPos.length; i += 3) {
    let x = srcPos[i];
    const y = srcPos[i + 1];
    let z = srcPos[i + 2];
    let sx = 1;
    let sz = 1;
    let szx = 0;

    if (part.zone === 'front') {
      x += dFront;
    } else if (part.zone === 'rear') {
      x += dRear;
    } else if (part.zone === 'bodyRearBridge') {
      if (x >= FS_BODY_BRIDGE_X_SPLIT) {
        x += dFront;
      } else if (x <= FS_CAR_ASSET_REF.xR) {
        x += dRear;
      } else {
        const t = (x - FS_CAR_ASSET_REF.xR) / bodyBridgeSpan;
        x += dRear + (dFront - dRear) * t;
        sx = bodyBridgeSx;
      }
    } else if (part.zone === 'gearbox') {
      const gx0 = FS_CAR_ASSET_REF.xR + 0.15;
      const tFront = clamp((x - gx0) / 0.65, 0, 1);
      x += dRear + gearboxExt * tFront;
      if (tFront > 0 && tFront < 1) sx = gearboxSx;
    } else if (part.zone === 'frontSpan') {
      x += dFront;
      z *= frontSpanScale;
      sz = frontSpanScale;
    } else if (part.zone === 'rearSpan') {
      x += dRear;
      z *= rearSpanScale;
      sz = rearSpanScale;
    } else if (part.zone === 'bridge') {
      const mapped = fsMapFloorPoint(x, z, dims, floorParams);
      x = mapped.x;
      z = mapped.z;
      sx = mapped.sx;
      sz = mapped.sz;
      szx = mapped.szx;
    }

    pos[i] = x;
    pos[i + 1] = y;
    pos[i + 2] = z;

    const nx = srcNrm[i];
    const ny = srcNrm[i + 1];
    const nz = srcNrm[i + 2];
    if (sx !== 1 || sz !== 1 || szx !== 0) {
      const tx = (nx - (szx / sz) * nz) / sx;
      const ty = ny;
      const tz = nz / sz;
      const invLen = 1 / (Math.hypot(tx, ty, tz) || 1);
      nrm[i] = tx * invLen;
      nrm[i + 1] = ty * invLen;
      nrm[i + 2] = tz * invLen;
    } else {
      nrm[i] = nx;
      nrm[i + 1] = ny;
      nrm[i + 2] = nz;
    }
  }

  // Face-consistent triplanar UVs: every triangle's 3 vertices share one dominant
  // projection axis, cloning only boundary-straddling vertices (preserving exact smooth
  // crease normals and guaranteeing zero stretched/torn carbon-weave seam triangles).
  const uvScale = 1.6;
  const srcIdx = part.indices;
  const vertAxis = new Int8Array(baseV);
  vertAxis.fill(-1);
  const splitMap = new Int32Array(baseV * 3);
  splitMap.fill(-1);
  const extraVerts = [];
  const outIdx = new Uint32Array(srcIdx.length);

  for (let t = 0; t < srcIdx.length; t += 3) {
    const a = srcIdx[t];
    const b = srcIdx[t + 1];
    const c = srcIdx[t + 2];
    const ax = pos[a * 3], ay = pos[a * 3 + 1], az = pos[a * 3 + 2];
    const e1x = pos[b * 3] - ax, e1y = pos[b * 3 + 1] - ay, e1z = pos[b * 3 + 2] - az;
    const e2x = pos[c * 3] - ax, e2y = pos[c * 3 + 1] - ay, e2z = pos[c * 3 + 2] - az;
    const fnx = Math.abs(e1y * e2z - e1z * e2y);
    const fny = Math.abs(e1z * e2x - e1x * e2z);
    const fnz = Math.abs(e1x * e2y - e1y * e2x);
    let axis;
    if (fnx + fny + fnz > 1e-12) {
      axis = (fny >= fnx && fny >= fnz) ? 0 : (fnz >= fnx ? 1 : 2);
    } else {
      const anx = Math.abs(nrm[a * 3] + nrm[b * 3] + nrm[c * 3]);
      const any = Math.abs(nrm[a * 3 + 1] + nrm[b * 3 + 1] + nrm[c * 3 + 1]);
      const anz = Math.abs(nrm[a * 3 + 2] + nrm[b * 3 + 2] + nrm[c * 3 + 2]);
      axis = (any >= anx && any >= anz) ? 0 : (anz >= anx ? 1 : 2);
    }
    for (let k = 0; k < 3; k += 1) {
      const v = srcIdx[t + k];
      if (vertAxis[v] === -1 || vertAxis[v] === axis) {
        vertAxis[v] = axis;
        splitMap[v * 3 + axis] = v;
        outIdx[t + k] = v;
      } else {
        let mapped = splitMap[v * 3 + axis];
        if (mapped === -1) {
          mapped = baseV + (extraVerts.length >> 1);
          splitMap[v * 3 + axis] = mapped;
          extraVerts.push(v, axis);
        }
        outIdx[t + k] = mapped;
      }
    }
  }

  const extraCount = extraVerts.length >> 1;
  const finalV = baseV + extraCount;
  let finalPos = pos;
  let finalNrm = nrm;
  if (extraCount > 0) {
    finalPos = new Float32Array(finalV * 3);
    finalNrm = new Float32Array(finalV * 3);
    finalPos.set(pos, 0);
    finalNrm.set(nrm, 0);
    for (let j = 0; j < extraCount; j += 1) {
      const sv = extraVerts[j * 2];
      const dv = baseV + j;
      finalPos[dv * 3] = pos[sv * 3];
      finalPos[dv * 3 + 1] = pos[sv * 3 + 1];
      finalPos[dv * 3 + 2] = pos[sv * 3 + 2];
      finalNrm[dv * 3] = nrm[sv * 3];
      finalNrm[dv * 3 + 1] = nrm[sv * 3 + 1];
      finalNrm[dv * 3 + 2] = nrm[sv * 3 + 2];
    }
  }

  const uvs = new Float32Array(finalV * 2);
  for (let v = 0; v < baseV; v += 1) {
    const px = finalPos[v * 3], py = finalPos[v * 3 + 1], pz = finalPos[v * 3 + 2];
    const axis = vertAxis[v] >= 0 ? vertAxis[v] : 0;
    if (axis === 0) {
      uvs[v * 2] = px * uvScale;
      uvs[v * 2 + 1] = pz * uvScale;
    } else if (axis === 1) {
      uvs[v * 2] = px * uvScale;
      uvs[v * 2 + 1] = py * uvScale;
    } else {
      uvs[v * 2] = pz * uvScale;
      uvs[v * 2 + 1] = py * uvScale;
    }
  }
  for (let j = 0; j < extraCount; j += 1) {
    const dv = baseV + j;
    const px = finalPos[dv * 3], py = finalPos[dv * 3 + 1], pz = finalPos[dv * 3 + 2];
    const axis = extraVerts[j * 2 + 1];
    if (axis === 0) {
      uvs[dv * 2] = px * uvScale;
      uvs[dv * 2 + 1] = pz * uvScale;
    } else if (axis === 1) {
      uvs[dv * 2] = px * uvScale;
      uvs[dv * 2 + 1] = py * uvScale;
    } else {
      uvs[dv * 2] = pz * uvScale;
      uvs[dv * 2 + 1] = py * uvScale;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(finalPos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(finalNrm, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  const indexArray = finalV <= 65535 ? new Uint16Array(outIdx) : outIdx;
  geo.setIndex(new THREE.BufferAttribute(indexArray, 1));
  return geo;
}
`;

  // Verify embedded pure-JS synchronous inflateRaw reproduces the exact raw buffer!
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
  for (const st of packed.partStats) {
    const b = st.bounds;
    console.log(
      `  - ${st.name.padEnd(22)} ${String(st.vCount).padStart(5)}v / ${String(st.tris).padStart(5)}t  ` +
      `X[${b.minX.toFixed(3)}..${b.maxX.toFixed(3)}] Y[${b.minY.toFixed(3)}..${b.maxY.toFixed(3)}] Z[${b.minZ.toFixed(3)}..${b.maxZ.toFixed(3)}]`
    );
  }
}
