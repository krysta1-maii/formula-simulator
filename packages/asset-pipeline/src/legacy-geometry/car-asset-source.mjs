const TAU = Math.PI * 2;
const REF = Object.freeze({
  L: 3.40,
  xF: 1.700,
  xR: -1.700,
  tf: 1.60,
  tr: 1.51,
  frontWingSpan: 1.80,
  rearWingHalfSpan: 0.535
});

const X_COCKPIT = REF.xF - 1.700;
const X_AIRBOX = X_COCKPIT - 0.360;
const FW_EP_Z = 0.672;
const FW_OUTER_Z = 0.900;
const RW_TOP_HALF_Z = 0.535;
const RW_BOT_HALF_Z = 0.348;
const FLOOR_HALF_Z = 0.668;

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

function applyCreaseSplit(mesh, creaseAngleDeg = 38) {
  const srcPos = mesh.positions;
  const srcIdx = mesh.indices;
  const srcVCount = srcPos.length / 3;
  const cosThresh = Math.cos((creaseAngleDeg * Math.PI) / 180);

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
    if (len < 1e-11) continue;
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

  for (let v = 0; v < srcVCount; v += 1) {
    const corners = vertTris[v];
    const m = corners.length;
    if (m === 0) continue;

    const visited = new Uint8Array(m);
    const px = srcPos[v * 3], py = srcPos[v * 3 + 1], pz = srcPos[v * 3 + 2];

    for (let i = 0; i < m; i += 1) {
      if (visited[i]) continue;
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

function buildSweptAirfoil3D({
  halfSpan, spanSegs = 44, profileSegs = 32, spanFn, zSignDir = 1
}) {
  const rings = [];
  for (let s = 0; s <= spanSegs; s += 1) {
    const u = (s / spanSegs) * 2 - 1;
    const au = Math.abs(u);
    const z = u * halfSpan;
    const st = spanFn(u, au);
    const ca = Math.cos(st.angle), sa = Math.sin(st.angle);
    const ring = [];
    for (let j = 0; j < profileSegs; j += 1) {
      const th = (j / profileSegs) * TAU;
      const t = 0.5 * (1 - Math.cos(th));
      const isLower = Math.sin(th) > 0;
      const camber = Math.sin(t * Math.PI) * st.camber * (1 - 0.18 * t);
      const halfT = st.thickness * 0.5 * (
        1.48 * Math.sqrt(Math.max(1e-4, t)) - 0.62 * t - 0.68 * t * t - 0.12 * t * t * t + 0.06 * t
      );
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

function buildMonocoqueMesh() {
  const keys = [
    { dx: -3.33, w: 0.092, y0: 0.165, y1: 0.355, sh: 0.006, ch: 0.022, cr: 0.008 },
    { dx: -3.08, w: 0.115, y0: 0.115, y1: 0.395, sh: 0.008, ch: 0.022, cr: 0.010 },
    { dx: -2.74, w: 0.145, y0: 0.072, y1: 0.445, sh: 0.010, ch: 0.020, cr: 0.012 },
    { dx: -2.42, w: 0.172, y0: 0.056, y1: 0.495, sh: 0.012, ch: 0.020, cr: 0.012 },
    { dx: -2.22, w: 0.208, y0: 0.050, y1: 0.560, sh: 0.014, ch: 0.024, cr: 0.012 },
    { dx: -2.10, w: 0.292, y0: 0.048, y1: 0.692, sh: 0.020, ch: 0.040, cr: 0.014 },
    { dx: -1.92, w: 0.304, y0: 0.048, y1: 0.654, sh: 0.014, ch: 0.115, cr: 0.011, tuck: 0.34 },
    { dx: -1.68, w: 0.306, y0: 0.048, y1: 0.642, sh: 0.014, ch: 0.120, cr: 0.011, tuck: 0.36 },
    { dx: -1.42, w: 0.296, y0: 0.056, y1: 0.630, sh: 0.014, ch: 0.125, cr: 0.012, tuck: 0.38 },
    { dx: -1.25, w: 0.276, y0: 0.075, y1: 0.618, sh: 0.012, ch: 0.118, cr: 0.011, tuck: 0.36 },
    { dx: -0.90, w: 0.230, y0: 0.145, y1: 0.568, sh: 0.008, ch: 0.088, cr: 0.009, tuck: 0.34 },
    { dx: -0.55, w: 0.192, y0: 0.215, y1: 0.520, sh: 0.006, ch: 0.064, cr: 0.008, tuck: 0.32 },
    { dx: -0.20, w: 0.166, y0: 0.265, y1: 0.472, sh: 0.004, ch: 0.042, cr: 0.007, tuck: 0.30 },
    { dx:  0.00, w: 0.150, y0: 0.268, y1: 0.432, sh: 0.003, ch: 0.032, cr: 0.006, tuck: 0.28 },
    { dx:  0.35, w: 0.116, y0: 0.228, y1: 0.340, sh: 0.002, ch: 0.022, cr: 0.005, tuck: 0.24 },
    { dx:  0.68, w: 0.082, y0: 0.178, y1: 0.245, sh: 0.001, ch: 0.014, cr: 0.004, tuck: 0.18 },
    { dx:  0.98, w: 0.056, y0: 0.128, y1: 0.160, sh: 0.000, ch: 0.007, cr: 0.002, tuck: 0.12 }
  ].map((k) => ({ x: REF.xF + k.dx, tuck: k.tuck ?? 0.24, ...k }));

  const fields = ['w', 'y0', 'y1', 'sh', 'ch', 'cr', 'tuck'];

  const ckRearEnd = X_COCKPIT - 0.385;
  const ckRearFull = X_COCKPIT - 0.235;
  const ckFrontFull = X_COCKPIT + 0.245;
  const ckFrontEnd = X_COCKPIT + 0.435;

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

  const halfPts = 36;

  const buildMonoRing = (x, s, cavityDepth, innerHalfW, coamLift) => {
    const y0 = s.y0;
    const y1 = s.y1;
    const H = Math.max(0.025, y1 - y0);
    const w = s.w;
    const wBot = w * (0.80 - s.tuck * 0.62);
    const chineH = Math.min(s.ch, H * 0.30);
    const ySh = y0 + H * 0.82;
    const wSh = w * 0.92;
    const yLip = y1 + coamLift;
    const yFloor = lerp(yLip, 0.220, cavityDepth);
    const deckY = (zVal) => {
      const u = zVal / Math.max(1e-4, wSh);
      return yLip + s.cr * (1 - u * u * 1.15);
    };
    const isOpen = cavityDepth > 1e-4;
    const openT = smoothstep(0.0, 0.14, cavityDepth);
    const shTopZClosed = w * 0.64;
    const rimCrestTarget = Math.min(wSh - 0.018, innerHalfW + 0.014);
    const shTopZ = isOpen ? Math.max(rimCrestTarget + 0.016, shTopZClosed) : shTopZClosed;
    const zRimCrest = isOpen ? lerp(w * 0.28, rimCrestTarget, openT) : w * 0.28;
    const yRimCrest = deckY(zRimCrest);

    const right = [];
    for (let i = 0; i <= halfPts; i += 1) {
      let z = 0, y = y0;
      if (i <= 5) {
        const t = i / 5;
        z = wBot * t;
        y = y0 + 0.002 * t * t;
      } else if (i <= 8) {
        const t = (i - 5) / 3;
        const a = t * Math.PI * 0.5;
        const wMidLow = w * (0.985 - s.tuck * 0.28);
        z = lerp(wBot, wMidLow, Math.sin(a));
        y = y0 + 0.002 + chineH * (1 - Math.cos(a));
      } else if (i <= 19) {
        const t = (i - 8) / 11;
        y = lerp(y0 + 0.002 + chineH, ySh, t);
        const lowerTuck = s.tuck * 0.28 * Math.pow(1 - t, 1.65);
        const bellyBulge = Math.sin(t * Math.PI) * (0.026 + s.sh * 0.85);
        const topTuck = Math.pow(t, 2.0) * 0.050;
        const minClear = openT > 0.05 ? innerHalfW + 0.032 * openT : 0;
        z = Math.max(minClear, w * (0.985 - lowerTuck + bellyBulge - topTuck));
      } else if (i <= 23) {
        const t = (i - 19) / 4;
        const a = t * Math.PI * 0.5;
        z = lerp(wSh, shTopZ, Math.pow(t, 1.05));
        y = lerp(ySh, deckY(shTopZ), Math.pow(Math.sin(a), 0.92));
      } else if (i <= 25) {
        const t = (i - 23) / 2;
        z = lerp(shTopZ, zRimCrest, t);
        y = deckY(z);
      } else if (i <= 31) {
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
    let wFactor = 0;
    let cavityDepth = 0;
    if (x > ckRearEnd && x < ckFrontEnd) {
      const uR = clamp((x - ckRearEnd) / (ckRearFull - ckRearEnd), 0, 1);
      const uF = clamp((ckFrontEnd - x) / (ckFrontEnd - ckFrontFull), 0, 1);
      const arcR = Math.sqrt(Math.max(0, 1 - Math.pow(1 - uR, 2)));
      const arcF = Math.pow(Math.sqrt(Math.max(0, 1 - Math.pow(1 - uF, 2))), 0.92);
      wFactor = Math.min(arcR, arcF);
      const depthF = Math.pow(clamp(uF / 0.36, 0, 1), 0.68);
      const depthR = smoothstep(0.0, 0.44, uR);
      cavityDepth = Math.min(depthF, depthR);
    }
    const tCk = clamp((x - ckRearFull) / (ckFrontFull - ckRearFull), 0, 1);
    const baseInnerW = lerp(0.208, 0.172, smoothstep(0, 1, tCk));
    const innerHalfW = baseInnerW * wFactor;
    const coamEnv = smoothstep(ckFrontEnd + 0.035, ckFrontFull, x) * smoothstep(ckRearEnd - 0.045, ckRearFull, x);
    const rearRise = smoothstep(0.0, -0.34, x) * 0.008;
    const coamLift = (0.011 + rearRise) * coamEnv;
    rings.push(buildMonoRing(x, s, cavityDepth, innerHalfW, coamLift));
  }

  const tipX = REF.xF + 0.980;
  const buildOvalRing = (x, yc, hy, hz) => {
    const ring = [];
    for (let i = 0; i < halfPts * 2; i += 1) {
      const th = -Math.PI * 0.5 + (i / (halfPts * 2)) * TAU;
      const cz = Math.cos(th), sy = Math.sin(th);
      const z = hz * Math.sign(cz) * Math.pow(Math.abs(cz), 0.78);
      const y = yc + hy * Math.sign(sy) * Math.pow(Math.abs(sy), 0.82);
      ring.push([x, y, z]);
    }
    return ring;
  };
  rings.push(buildOvalRing(tipX + 0.005, 0.144, 0.012, 0.047));
  rings.push(buildOvalRing(tipX + 0.007, 0.144, 0.008, 0.030));
  rings.push(buildOvalRing(tipX + 0.004, 0.144, 0.0055, 0.018));
  rings.push(buildOvalRing(tipX - 0.022, 0.144, 0.0050, 0.015));

  return validateSubMesh(buildLoft3D(rings, { capStart: true, capEnd: true, capMode: 'fan' }), 'envelope-monocoque');
}

function buildEngineCoverMesh() {
  const segs = 64;
  const half = segs / 2;

  const coverKeys = [
    { x: REF.xR - 0.035, wBase: 0.088, wMid: 0.092, wNeck: 0.068, wApex: 0.044, y0: 0.275, ySh: 0.428, y1: 0.478 },
    { x: REF.xR + 0.060, wBase: 0.110, wMid: 0.108, wNeck: 0.075, wApex: 0.045, y0: 0.205, ySh: 0.448, y1: 0.510 },
    { x: REF.xR + 0.240, wBase: 0.140, wMid: 0.138, wNeck: 0.086, wApex: 0.042, y0: 0.195, ySh: 0.492, y1: 0.578 },
    { x: REF.xR + 0.500, wBase: 0.178, wMid: 0.176, wNeck: 0.104, wApex: 0.044, y0: 0.200, ySh: 0.560, y1: 0.692 },
    { x: REF.xR + 0.800, wBase: 0.214, wMid: 0.212, wNeck: 0.120, wApex: 0.050, y0: 0.205, ySh: 0.638, y1: 0.818 },
    { x: X_AIRBOX - 0.30, wBase: 0.236, wMid: 0.232, wNeck: 0.128, wApex: 0.058, y0: 0.215, ySh: 0.694, y1: 0.908 },
    { x: X_AIRBOX - 0.12, wBase: 0.244, wMid: 0.236, wNeck: 0.132, wApex: 0.066, y0: 0.225, ySh: 0.728, y1: 0.952 },
    { x: X_AIRBOX - 0.03, wBase: 0.234, wMid: 0.224, wNeck: 0.130, wApex: 0.068, y0: 0.235, ySh: 0.736, y1: 0.958 }
  ];
  const coverFields = ['wBase', 'wMid', 'wNeck', 'wApex', 'y0', 'ySh', 'y1'];
  const xFrontBase = X_AIRBOX - 0.03;

  const buildOuterCoverRing = (x, s, scale = 1.0, rakeGain = 0) => {
    const ycLow = (s.y0 + s.ySh) * 0.5;
    const right = [];
    for (let i = 0; i <= half; i += 1) {
      let y, z, dx = 0;
      if (i <= 15) {
        const u = i / 15;
        if (i <= 3) {
          const tb = i / 3;
          y = s.y0 + 0.016 * tb * tb;
          z = s.wBase * 0.84 * Math.sin(tb * Math.PI * 0.5);
        } else {
          const tf = (i - 3) / 12;
          const yStart = s.y0 + 0.016;
          y = lerp(yStart, s.ySh, Math.pow(tf, 0.94));
          const wLow = tf < 0.42
            ? lerp(s.wBase * 0.84, s.wBase, Math.sin((tf / 0.42) * Math.PI * 0.5))
            : lerp(s.wBase, s.wNeck, smoothstep(0.42, 1.0, tf));
          z = wLow;
        }
        if (rakeGain > 0 && i === 15) {
          dx = rakeGain * 0.014;
        }
      } else {
        const u = (i - 15) / 17;
        const th = u * Math.PI * 0.5;
        const cz = Math.cos(th), sy = Math.sin(th);
        const wAtH = lerp(s.wNeck, s.wApex, Math.pow(u, 0.82));
        z = wAtH * Math.pow(Math.max(0, cz), 0.72);
        y = lerp(s.ySh, s.y1, Math.pow(sy, 0.86));
        if (rakeGain > 0) {
          dx = rakeGain * (0.014 + 0.036 * Math.pow(u, 1.15));
        }
      }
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

  const frontS = sampleTrack(coverKeys, xFrontBase, coverFields);
  const buildAirboxDuctRing = (xFloor, browRake, yFloor, yTop, wNeck, wApex, floorArc = 0.008) => {
    const right = [];
    for (let i = 0; i <= half; i += 1) {
      let y, z, dx;
      if (i <= 15) {
        const u = i / 15;
        z = wNeck * Math.sin(u * Math.PI * 0.5);
        y = yFloor + floorArc * (1 - Math.cos(u * Math.PI * 0.5));
        dx = 0;
      } else {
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

  const rearLipS = sampleTrack(coverKeys, REF.xR - 0.035, coverFields);
  const rearInnerS = { ...rearLipS, y0: rearLipS.y0 + 0.045, y1: rearLipS.y1 - 0.012 };
  const outerXs = linspace(REF.xR - 0.01, xFrontBase, 38);
  const outerRings = outerXs.map((x) => {
    const s = sampleTrack(coverKeys, x, coverFields);
    const rakeGain = smoothstep(xFrontBase - 0.16, xFrontBase, x);
    return buildOuterCoverRing(x, s, 1.0, rakeGain);
  });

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
        const dx = 0.018 + 0.036 * Math.pow(u, 1.15);
        right.push([xFrontBase + dx, y, z]);
      }
    }
    const ring = [];
    for (let i = 0; i < half; i += 1) ring.push(right[i]);
    for (let i = half; i >= 1; i -= 1) ring.push([right[i][0], right[i][1], -right[i][2]]);
    return ring;
  })();

  const coverRings = [
    buildOuterCoverRing(REF.xR + 0.145, rearInnerS, 0.68, 0),
    buildOuterCoverRing(REF.xR + 0.040, rearInnerS, 0.74, 0),
    buildOuterCoverRing(REF.xR - 0.025, rearInnerS, 0.78, 0),
    buildOuterCoverRing(REF.xR - 0.038, rearLipS, 0.88, 0),
    buildOuterCoverRing(REF.xR - 0.035, rearLipS, 1.00, 0),
    ...outerRings,
    pedestalRing,
    buildAirboxDuctRing(xFrontBase + 0.017, 0.035, 0.741, frontS.y1 - 0.005, frontS.wNeck - 0.006, frontS.wApex - 0.004, 0.006),
    buildAirboxDuctRing(xFrontBase + 0.014, 0.032, 0.746, frontS.y1 - 0.011, frontS.wNeck - 0.011, frontS.wApex - 0.008, 0.005),
    buildAirboxDuctRing(xFrontBase - 0.038, 0.022, 0.740, frontS.y1 - 0.016, frontS.wNeck - 0.015, frontS.wApex - 0.011, 0.005),
    buildAirboxDuctRing(xFrontBase - 0.115, 0.014, 0.732, frontS.y1 - 0.026, frontS.wNeck - 0.023, frontS.wApex - 0.017, 0.005),
    buildAirboxDuctRing(xFrontBase - 0.180, 0.008, 0.724, frontS.y1 - 0.036, frontS.wNeck - 0.030, frontS.wApex - 0.022, 0.004)
  ];
  const coverBody = validateSubMesh(
    buildLoft3D(coverRings, { capStart: true, capEnd: true, capMode: 'fan' }),
    'engine-cover-body'
  );

  const finKeys = [
    { x: REF.xR + 0.055, yBot: 0.460, yTop: 0.530, tBot: 0.008, tTop: 0.004 },
    { x: REF.xR + 0.120, yBot: 0.485, yTop: 0.815, tBot: 0.010, tTop: 0.0045 },
    { x: REF.xR + 0.330, yBot: 0.560, yTop: 0.872, tBot: 0.011, tTop: 0.0045 },
    { x: REF.xR + 0.640, yBot: 0.695, yTop: 0.918, tBot: 0.012, tTop: 0.005 },
    { x: X_AIRBOX - 0.40, yBot: 0.815, yTop: 0.946, tBot: 0.012, tTop: 0.005 },
    { x: X_AIRBOX - 0.08, yBot: 0.895, yTop: 0.955, tBot: 0.011, tTop: 0.005 }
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

function buildGearboxMesh() {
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
      const topTaper = sy > 0 ? 1 - 0.14 * sy : 1 - 0.06 * (-sy);
      const z = s.w * topTaper * Math.sign(cz) * Math.pow(Math.abs(cz), 0.44);
      const y = yc + hy * Math.sign(sy) * Math.pow(Math.abs(sy), 0.44);
      ring.push([x, y, z]);
    }
    return ring;
  });
  return validateSubMesh(buildLoft3D(rings, { capStart: true, capEnd: true, capMode: 'fan' }), 'envelope-gearbox');
}

function buildRearCarrierMesh() {
  const keys = [
    { dx: -0.560, w: 0.048, y0: 0.322, y1: 0.438, e: 0.36 },
    { dx: -0.440, w: 0.064, y0: 0.305, y1: 0.442, e: 0.40 },
    { dx: -0.260, w: 0.082, y0: 0.275, y1: 0.442, e: 0.42 },
    { dx: -0.050, w: 0.098, y0: 0.220, y1: 0.425, e: 0.44 },
    { dx:  0.140, w: 0.104, y0: 0.185, y1: 0.412, e: 0.46 }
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
    makeBezelRing(tail.x + 0.012, 0.032, 0.044),
    makeBezelRing(tail.x - 0.002, 0.034, 0.046),
    ...rings
  ];
  return validateSubMesh(buildLoft3D(allRings, { capStart: true, capEnd: true, capMode: 'fan' }), 'envelope-rear-carrier');
}

function buildSidepodRightMesh() {
  const keys = [
    { x: REF.xR + 0.080, zIn: 0.042, zOut: 0.126, yBot: 0.165, yTop: 0.305, uc: 0.05, trough: 0.000, crease: 0.55, ob: 0.000, sw: 0.000 },
    { x: REF.xR + 0.260, zIn: 0.062, zOut: 0.200, yBot: 0.135, yTop: 0.358, uc: 0.14, trough: 0.015, crease: 0.56, ob: 0.000, sw: 0.000 },
    { x: REF.xR + 0.520, zIn: 0.095, zOut: 0.338, yBot: 0.120, yTop: 0.432, uc: 0.26, trough: 0.034, crease: 0.58, ob: 0.000, sw: 0.000 },
    { x: REF.xR + 0.860, zIn: 0.138, zOut: 0.515, yBot: 0.132, yTop: 0.508, uc: 0.38, trough: 0.046, crease: 0.60, ob: 0.000, sw: 0.000 },
    { x: -0.450,         zIn: 0.175, zOut: 0.638, yBot: 0.175, yTop: 0.554, uc: 0.52, trough: 0.048, crease: 0.61, ob: 0.000, sw: 0.000 },
    { x: -0.150,         zIn: 0.220, zOut: 0.666, yBot: 0.235, yTop: 0.566, uc: 0.66, trough: 0.040, crease: 0.61, ob: 0.010, sw: 0.025 },
    { x:  0.140,         zIn: 0.240, zOut: 0.654, yBot: 0.272, yTop: 0.564, uc: 0.72, trough: 0.024, crease: 0.61, ob: 0.036, sw: 0.064 },
    { x:  0.350,         zIn: 0.246, zOut: 0.624, yBot: 0.305, yTop: 0.556, uc: 0.62, trough: 0.008, crease: 0.61, ob: 0.074, sw: 0.105 },
    { x:  0.525,         zIn: 0.254, zOut: 0.596, yBot: 0.338, yTop: 0.550, uc: 0.30, trough: 0.000, crease: 0.61, ob: 0.118, sw: 0.138 }
  ];
  const fields = ['zIn', 'zOut', 'yBot', 'yTop', 'uc', 'trough', 'crease', 'ob', 'sw'];
  const segs = 64;

  const buildSidepodRing = (x, s, { insetZ = 0, insetYBot = 0, insetYTop = 0, obScale = 1.0, ucScale = 1.0, swScale = 1.0 } = {}) => {
    const zIn = s.zIn + insetZ;
    const zOut = s.zOut - insetZ;
    const yBot = s.yBot + insetYBot;
    const yTop = s.yTop - insetYTop;
    const w = Math.max(0.03, zOut - zIn);
    const h = Math.max(0.04, yTop - yBot);
    const uc = s.uc * ucScale;
    const yCrease = yBot + h * s.crease;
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
        const t = j / 16;
        z = lerp(zIn + 0.008, zOuterBot, t);
        y = lerp(yInnerBot, yOuterBot, Math.pow(t, 1.45));
      } else if (j < 27) {
        const t = (j - 16) / 11;
        z = lerp(zOuterBot, zCrease, Math.pow(t, 0.72));
        y = lerp(yOuterBot, yCrease, t);
      } else if (j < 33) {
        const t = (j - 27) / 6;
        z = lerp(zCrease, zRidge, Math.pow(t, 1.15));
        y = lerp(yCrease, yTop, Math.sin(t * Math.PI * 0.5));
      } else if (j < 52) {
        const t = (j - 33) / 19;
        z = lerp(zRidge, zIn + 0.006, t);
        const baseTop = lerp(yTop, yInnerTop, smoothstep(0, 1, t));
        const gullyMask = Math.sin(Math.pow(t, 0.85) * Math.PI);
        y = baseTop - s.trough * gullyMask * gullyMask;
      } else {
        const t = (j - 52) / 12;
        z = zIn + 0.006 * (1 - Math.sin(t * Math.PI));
        y = lerp(yInnerTop, yInnerBot, t);
      }
      const uZ = clamp((z - zIn) / w, 0, 1);
      const dxSweep = -s.sw * swScale * Math.pow(uZ, 1.38);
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

  const mouthS = sampleTrack(keys, 0.525, fields);
  rings.push(buildSidepodRing(0.532, mouthS, { insetZ: 0.005, insetYBot: 0.005, insetYTop: 0.004, obScale: 1.03, ucScale: 0.55, swScale: 1.00 }));
  rings.push(buildSidepodRing(0.528, mouthS, { insetZ: 0.013, insetYBot: 0.011, insetYTop: 0.010, obScale: 0.97, ucScale: 0.25, swScale: 0.98 }));
  rings.push(buildSidepodRing(0.476, mouthS, { insetZ: 0.018, insetYBot: 0.015, insetYTop: 0.014, obScale: 0.74, ucScale: 0.10, swScale: 0.85 }));
  rings.push(buildSidepodRing(0.378, mouthS, { insetZ: 0.025, insetYBot: 0.020, insetYTop: 0.018, obScale: 0.44, ucScale: 0.05, swScale: 0.65 }));
  rings.push(buildSidepodRing(0.280, mouthS, { insetZ: 0.030, insetYBot: 0.024, insetYTop: 0.020, obScale: 0.20, ucScale: 0.02, swScale: 0.45 }));

  return validateSubMesh(buildLoft3D(rings, { capStart: true, capEnd: true, capMode: 'fan' }), 'sidepod-right');
}

function buildFrontWingStaticMesh() {

  const fwSweepLE = (az) => {
    const zEff = Math.max(0, Math.sqrt(az * az + 0.0036) - 0.060);
    return REF.xF + 1.022 - 0.390 * zEff;
  };
  const wheelClearArcX = (y) => {
    const dy = y - 0.355;
    return REF.xF + Math.sqrt(Math.max(0.145, 0.4625 * 0.4625 - dy * dy));
  };

  const mainplane = validateSubMesh(
    buildSweptAirfoil3D({
      halfSpan: FW_EP_Z + 0.002,
      spanSegs: 40,
      profileSegs: 28,
      spanFn: (_u, au) => {
        const az = au * (FW_EP_Z + 0.002);
        const centerArch = 0.011 * Math.exp(-Math.pow(au / 0.25, 2));
        const tipRise = 0.030 * Math.pow(au, 1.85);
        const ySpan = 0.094 + centerArch + tipRise;
        const xLead = fwSweepLE(az);
        const chord = lerp(0.285, 0.212, Math.pow(au, 1.15));
        const angle = lerp(-0.095, -0.142, au);
        return { xLead, ySpan, chord, angle, thickness: 0.018, camber: 0.012 };
      }
    }),
    'front-wing-mainplane'
  );

  const epKeys = [
    { t: 0.00, y: 0.105, z: FW_EP_Z + 0.002, x0: wheelClearArcX(0.105) + 0.004, x1: fwSweepLE(FW_EP_Z) + 0.004, thick: 0.015, inwash: 0.012 },
    { t: 0.20, y: 0.160, z: FW_EP_Z + 0.004, x0: wheelClearArcX(0.160),         x1: fwSweepLE(FW_EP_Z) + 0.002, thick: 0.014, inwash: 0.018 },
    { t: 0.48, y: 0.242, z: FW_EP_Z + 0.000, x0: wheelClearArcX(0.242),         x1: fwSweepLE(FW_EP_Z) - 0.008, thick: 0.013, inwash: 0.025 },
    { t: 0.78, y: 0.328, z: FW_EP_Z - 0.008, x0: wheelClearArcX(0.328),         x1: REF.xF + 0.678,             thick: 0.012, inwash: 0.030 },
    { t: 1.00, y: 0.386, z: FW_EP_Z - 0.018, x0: wheelClearArcX(0.386),         x1: REF.xF + 0.585,             thick: 0.010, inwash: 0.030 }
  ].map((k) => ({ x: k.t, ...k }));
  const epFields = ['y', 'z', 'x0', 'x1', 'thick', 'inwash'];
  const epSegs = 28;
  const epRings = linspace(0, 1, 24).map((u) => {
    const s = sampleTrack(epKeys, u, epFields);
    const xc = (s.x0 + s.x1) * 0.5;
    const rx = (s.x1 - s.x0) * 0.5;
    const ring = [];
    for (let j = 0; j < epSegs; j += 1) {
      const th = (j / epSegs) * TAU;
      const cx = Math.cos(th);
      const sz = Math.sin(th);
      const x = xc + rx * Math.sign(cx) * Math.pow(Math.abs(cx), 0.74);
      const inwashZ = -s.inwash * Math.pow((1 - cx) * 0.5, 1.30);
      const edgeTaper = 0.40 + 0.60 * Math.sqrt(Math.max(0.02, 1 - cx * cx * 0.84));
      const z = s.z + inwashZ + s.thick * 0.5 * edgeTaper * sz;
      ring.push([x, s.y, z]);
    }
    return ring;
  });
  const epR = validateSubMesh(buildLoft3D(epRings, { capStart: true, capEnd: true, capMode: 'strip' }), 'fw-endplate-right');
  const epL = validateSubMesh(mirrorZ(epR), 'fw-endplate-left');

  const fpKeys = [
    { u: 0.00, z: 0.610, y: 0.106, x0: wheelClearArcX(0.106) + 0.010, x1: fwSweepLE(0.610), thick: 0.013, roll: 0.00 },
    { u: 0.22, z: 0.674, y: 0.106, x0: wheelClearArcX(0.106) + 0.008, x1: fwSweepLE(0.674), thick: 0.013, roll: 0.00 },
    { u: 0.48, z: 0.752, y: 0.109, x0: wheelClearArcX(0.112) + 0.012, x1: fwSweepLE(0.752), thick: 0.012, roll: 0.05 },
    { u: 0.70, z: 0.824, y: 0.118, x0: wheelClearArcX(0.125) + 0.018, x1: fwSweepLE(0.824), thick: 0.011, roll: 0.28 },
    { u: 0.85, z: 0.876, y: 0.144, x0: wheelClearArcX(0.150) + 0.022, x1: fwSweepLE(0.876), thick: 0.010, roll: 0.85 },
    { u: 0.94, z: 0.896, y: 0.172, x0: wheelClearArcX(0.175) + 0.022, x1: fwSweepLE(0.896) - 0.010, thick: 0.009, roll: 1.32 },
    { u: 1.00, z: FW_OUTER_Z, y: 0.194, x0: wheelClearArcX(0.195) + 0.020, x1: fwSweepLE(0.900) - 0.025, thick: 0.008, roll: 1.52 }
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
      const cx = Math.cos(th);
      const sy = -Math.sin(th);
      const x = xc + rx * Math.sign(cx) * Math.pow(Math.abs(cx), 0.72);
      const off = s.thick * 0.5 * sy * (0.45 + 0.55 * Math.sqrt(Math.max(0.02, 1 - cx * cx * 0.82)));
      ring.push([x, s.y + off * ny, s.z + off * nz]);
    }
    return ring;
  });
  const fpR = validateSubMesh(buildLoft3D(fpRings, { capStart: true, capEnd: true, capMode: 'strip' }), 'fw-footplate-right');
  const fpL = validateSubMesh(mirrorZ(fpR), 'fw-footplate-left');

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

  const dpSegs = 22;
  const dpRings = linspace(0, 1, 20).map((u) => {
    const z = lerp(FW_EP_Z - 0.008, 0.876, u);
    const xLead = lerp(REF.xF + 0.752, REF.xF + 0.662, Math.pow(u, 1.10));
    const chord = lerp(0.242, 0.172, Math.pow(u, 1.20));
    const ySpan = 0.228 + 0.024 * u + 0.032 * Math.pow(u, 2.35);
    const angle = lerp(-0.115, -0.065, u);
    const thick = lerp(0.014, 0.010, u);
    const camber = lerp(0.009, 0.006, u);
    const ca = Math.cos(angle), sa = Math.sin(angle);
    const ring = [];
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

  const pySegs = 18;
  const pyRings = linspace(0, 1, 12).map((u) => {
    const x0 = lerp(REF.xF + 0.750, REF.xF + 0.695, u);
    const x1 = lerp(REF.xF + 0.940, REF.xF + 0.895, u);
    const yRear = lerp(0.105, 0.188, u);
    const yFront = lerp(0.103, 0.153, u);
    const zc = lerp(0.052, 0.044, u);
    const ring = [];
    for (let j = 0; j < pySegs; j += 1) {
      const th = (j / pySegs) * TAU;
      const cx = Math.cos(th), sz = Math.sin(th);
      const tChord = (cx + 1) * 0.5;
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

function buildRearWingStaticMesh() {
  const mainplane = validateSubMesh(
    buildSweptAirfoil3D({
      halfSpan: RW_TOP_HALF_Z + 0.004,
      spanSegs: 36,
      profileSegs: 28,
      spanFn: (_u, au) => {
        const ySpan = 0.742 + 0.032 * smoothstep(0.12, 0.96, au);
        const xLead = REF.xR - 0.192 - 0.016 * Math.pow(au, 1.7);
        const chord = lerp(0.260, 0.224, Math.pow(au, 1.4));
        const angle = lerp(-0.165, -0.115, au);
        return { xLead, ySpan, chord, angle, thickness: 0.020, camber: 0.014 };
      }
    }),
    'rear-wing-mainplane'
  );

  const epKeys = [
    { u: 0.00, y: 0.295, z: RW_BOT_HALF_Z,         x0: REF.xR - 0.425, x1: REF.xR - 0.165, thick: 0.014 },
    { u: 0.18, y: 0.425, z: RW_BOT_HALF_Z + 0.004, x0: REF.xR - 0.445, x1: REF.xR - 0.165, thick: 0.014 },
    { u: 0.34, y: 0.525, z: 0.408,                 x0: REF.xR - 0.615, x1: REF.xR - 0.170, thick: 0.014 },
    { u: 0.50, y: 0.625, z: 0.488,                 x0: REF.xR - 0.716, x1: REF.xR - 0.175, thick: 0.014 },
    { u: 0.66, y: 0.725, z: RW_TOP_HALF_Z,         x0: REF.xR - 0.718, x1: REF.xR - 0.180, thick: 0.014 },
    { u: 0.84, y: 0.855, z: RW_TOP_HALF_Z + 0.002, x0: REF.xR - 0.718, x1: REF.xR - 0.215, thick: 0.013 },
    { u: 0.94, y: 0.925, z: RW_TOP_HALF_Z - 0.004, x0: REF.xR - 0.714, x1: REF.xR - 0.285, thick: 0.012 },
    { u: 1.00, y: 0.955, z: RW_TOP_HALF_Z - 0.014, x0: REF.xR - 0.696, x1: REF.xR - 0.365, thick: 0.010 }
  ].map((k) => ({ x: k.u, ...k }));
  const epFields = ['y', 'z', 'x0', 'x1', 'thick'];
  const epSegs = 26;
  const epRings = linspace(0, 1, 26).map((u) => {
    const s = sampleTrack(epKeys, u, epFields);
    const xc = (s.x0 + s.x1) * 0.5;
    const rx = (s.x1 - s.x0) * 0.5;
    const ring = [];
    const louverY = (s.y > 0.76 && s.y < 0.90) ? Math.sin(((s.y - 0.76) / 0.14) * Math.PI * 6) : 0;
    for (let j = 0; j < epSegs; j += 1) {
      const th = (j / epSegs) * TAU;
      const cx = Math.cos(th);
      const sz = Math.sin(th);
      const x = xc + rx * Math.sign(cx) * Math.pow(Math.abs(cx), 0.76);
      const edgeTaper = 0.42 + 0.58 * Math.sqrt(Math.max(0.02, 1 - cx * cx * 0.85));
      const louverMask = (sz > 0.3 && cx < -0.25 && cx > -0.82) ? 0.0032 * louverY : 0;
      const z = s.z + s.thick * 0.5 * edgeTaper * sz + louverMask;
      ring.push([x, s.y, z]);
    }
    return ring;
  });
  const epR = validateSubMesh(buildLoft3D(epRings, { capStart: true, capEnd: true, capMode: 'strip' }), 'rw-endplate-right');
  const epL = validateSubMesh(mirrorZ(epR), 'rw-endplate-left');

  const swanKeys = [
    { u: 0.00, px: REF.xR - 0.175, y: 0.395, chord: 0.092 },
    { u: 0.25, px: REF.xR - 0.205, y: 0.525, chord: 0.080 },
    { u: 0.52, px: REF.xR - 0.215, y: 0.655, chord: 0.068 },
    { u: 0.72, px: REF.xR - 0.168, y: 0.752, chord: 0.060 },
    { u: 0.86, px: REF.xR - 0.195, y: 0.802, chord: 0.054 },
    { u: 1.00, px: REF.xR - 0.268, y: 0.752, chord: 0.050 }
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
    const fx = ty / tLen;
    const fy = -tx / tLen;
    const zc = 0.066;
    const ring = [];
    for (let j = 0; j < swanSegs; j += 1) {
      const th = (j / swanSegs) * TAU;
      const cx = Math.cos(th);
      const sz = Math.sin(th);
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

function buildVenturiFloorMesh() {
  const keys = [
    { x: REF.xR - 0.360, halfW: 0.475, zStep: 0.160, diffLift: 0.240, wallDrop: 0.145, starter: 0.018 },
    { x: REF.xR - 0.120, halfW: 0.475, zStep: 0.185, diffLift: 0.142, wallDrop: 0.105, starter: 0.008 },
    { x: REF.xR + 0.120, halfW: 0.478, zStep: 0.205, diffLift: 0.052, wallDrop: 0.045, starter: 0.000 },
    { x: REF.xR + 0.355, halfW: 0.485, zStep: 0.215, diffLift: 0.000, wallDrop: 0.000, starter: 0.000 },
    { x: REF.xR + 0.490, halfW: FLOOR_HALF_Z, zStep: 0.215, diffLift: 0.000, wallDrop: 0.000, starter: 0.000 },
    { x: -0.700,         halfW: FLOOR_HALF_Z, zStep: 0.215, diffLift: 0.000, wallDrop: 0.000, starter: 0.000 },
    { x:  0.100,         halfW: FLOOR_HALF_Z, zStep: 0.215, diffLift: 0.000, wallDrop: 0.000, starter: 0.000 },
    { x: REF.xF - 1.220, halfW: FLOOR_HALF_Z, zStep: 0.210, diffLift: 0.000, wallDrop: 0.000, starter: 0.000 },
    { x: REF.xF - 1.000, halfW: 0.662,        zStep: 0.202, diffLift: 0.000, wallDrop: 0.000, starter: 0.000 },
    { x: REF.xF - 0.780, halfW: 0.545,        zStep: 0.190, diffLift: 0.000, wallDrop: 0.000, starter: 0.000 },
    { x: REF.xF - 0.580, halfW: 0.305,        zStep: 0.165, diffLift: 0.000, wallDrop: 0.000, starter: 0.000 },
    { x: REF.xF - 0.450, halfW: 0.142,        zStep: 0.135, diffLift: 0.000, wallDrop: 0.000, starter: 0.000 }
  ];
  const fields = ['halfW', 'zStep', 'diffLift', 'wallDrop', 'starter'];
  const floorXs = makeStations([
    ...linspace(REF.xR - 0.360, REF.xR + 0.360, 18),
    REF.xR + 0.400, REF.xR + 0.450, REF.xR + 0.500,
    ...linspace(REF.xR + 0.560, REF.xF - 1.240, 16),
    ...linspace(REF.xF - 1.200, REF.xF - 0.450, 12)
  ]);

  const halfFrac = [
    1.000, 0.975, 0.920, 0.840, 0.740, 0.630, 0.520, 0.420,
    0.355, 0.335, 0.315,
    0.260, 0.180, 0.115, 0.060, 0.000
  ];
  const zFracs = [];
  for (let i = 0; i < halfFrac.length; i += 1) zFracs.push(halfFrac[i]);
  for (let i = halfFrac.length - 2; i >= 0; i -= 1) zFracs.push(-halfFrac[i]);

  const floorRings = floorXs.map((x) => {
    const s = sampleTrack(keys, x, fields);
    const yr = yRefAt(x);
    const ys = yStepAt(x);
    const slabT = 0.020;

    const evalProfile = (zf) => {
      const az = Math.abs(zf);
      const z = zf * s.halfW;
      const stepActive = clamp((s.halfW - s.zStep) / 0.08, 0, 1) * (1 - clamp(s.diffLift / 0.08, 0, 1));
      const stepBlend = smoothstep(s.zStep - 0.018, s.zStep + 0.018, az * s.halfW) * stepActive;
      let yBot = lerp(yr, ys, stepBlend) + s.diffLift;
      if (s.diffLift > 1e-4) {
        const starterMask = 1 - smoothstep(0.075, 0.115, az * s.halfW);
        yBot += s.starter * starterMask;
      }
      let yTop = yBot + slabT;
      if (s.wallDrop > 1e-4 && az > 0.91) {
        const wallMask = smoothstep(0.91, 0.975, az);
        yBot -= s.wallDrop * wallMask;
      }
      if (stepActive > 0.5 && az > 0.94) {
        yTop += 0.007 * smoothstep(0.94, 0.995, az);
      }
      return { z, yBot, yTop };
    };

    const ring = [];
    const pRight = evalProfile(1.0);
    ring.push([x, (pRight.yBot + pRight.yTop) * 0.5, pRight.z]);
    for (let k = 1; k < zFracs.length - 1; k += 1) {
      const p = evalProfile(zFracs[k]);
      ring.push([x, p.yTop, p.z]);
    }
    const pLeft = evalProfile(-1.0);
    ring.push([x, (pLeft.yBot + pLeft.yTop) * 0.5, pLeft.z]);
    for (let k = zFracs.length - 2; k >= 1; k -= 1) {
      const p = evalProfile(zFracs[k]);
      ring.push([x, p.yBot, p.z]);
    }
    return ring;
  });

  const mainFloor = validateSubMesh(
    buildLoft3D(floorRings, { capStart: true, capEnd: true, capMode: 'strip' }),
    'floor-stepped-diffuser'
  );

  const ewXs = linspace(REF.xR + 0.480, REF.xF - 1.310, 24);
  const ewSegs = 18;
  const ewRings = ewXs.map((x) => {
    const u = (x - ewXs[0]) / (ewXs[ewXs.length - 1] - ewXs[0]);
    const endTaper = Math.sin(clamp(u, 0, 1) * Math.PI);
    const width = 0.012 + 0.024 * Math.pow(endTaper, 0.45);
    const scrollLift = 0.010 + 0.016 * Math.pow(endTaper, 0.55);
    const ys = yStepAt(x) + 0.008;
    const zIn = FLOOR_HALF_Z + 0.014;
    const ring = [];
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

  const footKeys = [
    { x: REF.xF - 1.240, zIn: 0.420, zOut: 0.682, y: yStepAt(REF.xF - 1.24) + 0.002, curl: 0.003 },
    { x: REF.xF - 0.980, zIn: 0.400, zOut: 0.768, y: yStepAt(REF.xF - 0.98) + 0.002, curl: 0.004 },
    { x: REF.xF - 0.760, zIn: 0.350, zOut: 0.838, y: yStepAt(REF.xF - 0.76) + 0.002, curl: 0.005 },
    { x: REF.xF - 0.560, zIn: 0.250, zOut: 0.898, y: yStepAt(REF.xF - 0.56) + 0.002, curl: 0.006 }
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

  const buildInwashVaneRight = ({ xLE, xTE, zLE, zTE, yBot, yTopLE, yTopTE, camber = 0.014, thick = 0.0085, leadRound = 0.030, label }) => {
    const vSegs = 18;
    const rings = linspace(0, 1, 16).map((u) => {
      const cornerRound = Math.pow(smoothstep(0.76, 1.0, u), 1.65);
      const xLEEff = xLE - leadRound * cornerRound;
      const zLEEff = zLE - (zLE - zTE) * (leadRound / Math.max(0.08, xLE - xTE)) * cornerRound;
      const yLE = lerp(yBot, yTopLE, u);
      const yTE = lerp(yBot, yTopTE, u);
      const topInwash = -0.014 * Math.pow(u, 1.5);
      const ring = [];
      for (let j = 0; j < vSegs; j += 1) {
        const th = (j / vSegs) * TAU;
        const cx = Math.cos(th);
        const sz = Math.sin(th);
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

  const boomSegs = 12;
  const boomRings = linspace(0, 1, 14).map((u) => {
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
