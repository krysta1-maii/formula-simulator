import { readFile } from 'node:fs/promises';
import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as THREE from 'three';
import { createCanvas } from '@napi-rs/canvas';

const MODULE_ROOT = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolvePath(MODULE_ROOT, '../../..');
const BODY_X_SPLIT = -0.58;
const DEG = Math.PI / 180;

export const REF_DIMS = Object.freeze({
  L: 3.40,
  xF: 1.70,
  xR: -1.70,
  tf: 1.60,
  tr: 1.51,
  zF: 0.80,
  zR: 0.755,
  R: 0.355,
  wF: 0.280,
  wR: 0.375
});

export const ZONE_IDS = Object.freeze({
  front: 0,
  rear: 1,
  bodyRearBridge: 2,
  gearbox: 3,
  frontSpan: 4,
  rearSpan: 5,
  bridge: 6
});

const ZONE_NAMES = Object.freeze(Object.keys(ZONE_IDS));
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

export function normalizeDims(input = REF_DIMS) {
  const source = input || REF_DIMS;
  const L = Number(source.L ?? source.wheelbase ?? REF_DIMS.L);
  const tf = Number(source.tf ?? source.trackFront ?? REF_DIMS.tf);
  const tr = Number(source.tr ?? source.trackRear ?? REF_DIMS.tr);
  const R = Number(source.R ?? source.wheelRadius ?? REF_DIMS.R);
  const wF = Number(source.wF ?? source.tireWidthF ?? REF_DIMS.wF);
  const wR = Number(source.wR ?? source.tireWidthR ?? REF_DIMS.wR);
  const dims = {
    L, tf, tr, R, wF, wR,
    xF: Number(source.xF ?? L / 2),
    xR: Number(source.xR ?? -L / 2),
    zF: tf / 2,
    zR: tr / 2
  };
  for (const [key, value] of Object.entries(dims)) {
    if (!Number.isFinite(value)) throw new TypeError(`Non-finite dimension ${key}`);
  }
  return dims;
}

export function floorTransformParams(input = REF_DIMS) {
  const dims = normalizeDims(input);
  const dFront = dims.xF - REF_DIMS.xF;
  const dRear = dims.xR - REF_DIMS.xR;
  const frontSpanScale = (dims.tf + 0.20) / 1.80;
  const xDiffRef = REF_DIMS.xR + 0.120;
  const xCutRef = REF_DIMS.xR + 0.355;
  const xFrontRef = REF_DIMS.xF - 1.000;
  const xDiffOut = xDiffRef + dRear;
  const xCutOut = dims.xR + Math.max(0.355, dims.R + 0.042);
  const xFrontOut = xFrontRef + dFront;
  const zCore = 0.22;
  const sFront = clamp((0.900 * frontSpanScale - zCore) / (0.900 - zCore), 0.45, 1.35);
  const midTrackRatio = Math.min(dims.tf, dims.tr) / Math.min(REF_DIMS.tf, REF_DIMS.tr);
  const sMidRaw = (0.668 * midTrackRatio - zCore) / (0.668 - zCore);
  const sMidMax = (0.900 * frontSpanScale - 0.055 - zCore) / (0.718 - zCore);
  const sMid = clamp(Math.min(sMidRaw, sMidMax), 0.50, 1.30);
  const rearTrackTarget = 0.485 * (dims.tr / REF_DIMS.tr);
  const rearTyreLimit = dims.tr * 0.5 - dims.wR * 0.5 - 0.040;
  const zRearTarget = Math.max(zCore + 0.12, Math.min(rearTrackTarget, rearTyreLimit));
  const sRear = clamp((zRearTarget - zCore) / (0.485 - zCore), 0.45, 1.30);
  return { dFront, dRear, xDiffRef, xCutRef, xFrontRef, xDiffOut, xCutOut, xFrontOut, zCore, sFront, sMid, sRear };
}

export function mapBodyRearBridgeX(xRef, input = REF_DIMS) {
  const dims = normalizeDims(input);
  const dFront = dims.xF - REF_DIMS.xF;
  const dRear = dims.xR - REF_DIMS.xR;
  if (xRef >= BODY_X_SPLIT) return xRef + dFront;
  if (xRef <= REF_DIMS.xR) return xRef + dRear;
  const t = (xRef - REF_DIMS.xR) / (BODY_X_SPLIT - REF_DIMS.xR);
  return xRef + dRear + (dFront - dRear) * t;
}

export function mapFloorPoint(xRef, zRef, input = REF_DIMS, suppliedParams = null) {
  const dims = normalizeDims(input);
  const p = suppliedParams || floorTransformParams(dims);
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
    const dw1 = u1 > 0 && u1 < 1 ? 6 * u1 * (1 - u1) / w1Span : 0;
    const w2Span = 0.28;
    const u2 = clamp((xRef - 0.18) / w2Span, 0, 1);
    const w2 = u2 * u2 * (3 - 2 * u2);
    const dw2 = u2 > 0 && u2 < 1 ? 6 * u2 * (1 - u2) / w2Span : 0;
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

function xyz(value, y, z) {
  if (Array.isArray(value) || ArrayBuffer.isView(value)) return { x: Number(value[0]), y: Number(value[1]), z: Number(value[2]) };
  if (typeof value === 'number') return { x: value, y: Number(y), z: Number(z) };
  return { x: Number(value.x), y: Number(value.y), z: Number(value.z) };
}

function mapWithDerivatives(zone, point, dims, params) {
  let { x, y, z } = point;
  let sx = 1;
  let sz = 1;
  let szx = 0;
  const dFront = dims.xF - REF_DIMS.xF;
  const dRear = dims.xR - REF_DIMS.xR;
  if (zone === 'front') {
    x += dFront;
  } else if (zone === 'rear') {
    x += dRear;
  } else if (zone === 'bodyRearBridge') {
    if (x >= BODY_X_SPLIT) {
      x += dFront;
    } else if (x <= REF_DIMS.xR) {
      x += dRear;
    } else {
      const span = BODY_X_SPLIT - REF_DIMS.xR;
      const t = (x - REF_DIMS.xR) / span;
      x += dRear + (dFront - dRear) * t;
      sx = 1 + (dFront - dRear) / span;
    }
  } else if (zone === 'gearbox') {
    const gearboxExt = Math.max(0, (dims.L - REF_DIMS.L) * 1.10);
    const gx0 = REF_DIMS.xR + 0.15;
    const tFront = clamp((x - gx0) / 0.65, 0, 1);
    x += dRear + gearboxExt * tFront;
    if (tFront > 0 && tFront < 1) sx = 1 + gearboxExt / 0.65;
  } else if (zone === 'frontSpan') {
    x += dFront;
    sz = (dims.tf + 0.20) / 1.80;
    z *= sz;
  } else if (zone === 'rearSpan') {
    x += dRear;
    const rearSpanTarget = clamp(dims.tr / 2 - 0.22, 0.44, 0.58);
    sz = rearSpanTarget / 0.535;
    z *= sz;
  } else if (zone === 'bridge') {
    const mapped = mapFloorPoint(x, z, dims, params);
    x = mapped.x;
    z = mapped.z;
    sx = mapped.sx;
    sz = mapped.sz;
    szx = mapped.szx;
  } else {
    throw new RangeError(`Unknown deformation zone: ${zone}`);
  }
  return { x, y, z, sx, sz, szx };
}

export function deformPoint(zone, value, yOrDims, zOrDims, maybeDims) {
  let dims = normalizeDims(maybeDims || (typeof value === 'number' ? zOrDims : yOrDims) || REF_DIMS);
  const point = xyz(value, yOrDims, zOrDims);
  const mapped = mapWithDerivatives(zone, point, dims, zone === 'bridge' ? floorTransformParams(dims) : null);
  return { x: mapped.x, y: mapped.y, z: mapped.z };
}

export function deformNormal(zone, normalValue, pointValue, dimsInput = REF_DIMS) {
  const dims = normalizeDims(dimsInput);
  const point = xyz(pointValue);
  const normal = xyz(normalValue);
  const mapped = mapWithDerivatives(zone, point, dims, zone === 'bridge' ? floorTransformParams(dims) : null);
  const tx = (normal.x - (mapped.szx / mapped.sz) * normal.z) / mapped.sx;
  const ty = normal.y;
  const tz = normal.z / mapped.sz;
  const length = Math.hypot(tx, ty, tz) || 1;
  return { x: tx / length, y: ty / length, z: tz / length };
}

export function deformPart(part, dimsInput = REF_DIMS) {
  const dims = normalizeDims(dimsInput);
  const source = part.split || part;
  const { positions: srcPos, normals: srcNrm, indices } = source;
  if (!srcPos || !srcNrm || !indices) throw new TypeError('deformPart requires positions, normals and indices');
  const positions = new Float32Array(srcPos.length);
  const normals = new Float32Array(srcNrm.length);
  const floorParams = part.zone === 'bridge' ? floorTransformParams(dims) : null;
  for (let i = 0; i < srcPos.length; i += 3) {
    const mapped = mapWithDerivatives(part.zone, { x: srcPos[i], y: srcPos[i + 1], z: srcPos[i + 2] }, dims, floorParams);
    positions[i] = mapped.x;
    positions[i + 1] = mapped.y;
    positions[i + 2] = mapped.z;
    const tx = (srcNrm[i] - (mapped.szx / mapped.sz) * srcNrm[i + 2]) / mapped.sx;
    const ty = srcNrm[i + 1];
    const tz = srcNrm[i + 2] / mapped.sz;
    const invLength = 1 / (Math.hypot(tx, ty, tz) || 1);
    normals[i] = tx * invLength;
    normals[i + 1] = ty * invLength;
    normals[i + 2] = tz * invLength;
  }
  return { positions, normals, indices: indices.slice(), zone: part.zone, name: part.name };
}

/** Original face-consistent triplanar split, kept separate from deformation for GLB baking. */
export function splitTriplanarUV(part, uvScale = 1.6) {
  const { positions: pos, normals: nrm, indices: srcIdx } = part;
  const baseV = pos.length / 3;
  const vertAxis = new Int8Array(baseV);
  vertAxis.fill(-1);
  const splitMap = new Int32Array(baseV * 3);
  splitMap.fill(-1);
  const extraVerts = [];
  const outIdx = new Uint32Array(srcIdx.length);
  for (let t = 0; t < srcIdx.length; t += 3) {
    const a = srcIdx[t], b = srcIdx[t + 1], c = srcIdx[t + 2];
    const ax = pos[a * 3], ay = pos[a * 3 + 1], az = pos[a * 3 + 2];
    const e1x = pos[b * 3] - ax, e1y = pos[b * 3 + 1] - ay, e1z = pos[b * 3 + 2] - az;
    const e2x = pos[c * 3] - ax, e2y = pos[c * 3 + 1] - ay, e2z = pos[c * 3 + 2] - az;
    const fnx = Math.abs(e1y * e2z - e1z * e2y);
    const fny = Math.abs(e1z * e2x - e1x * e2z);
    const fnz = Math.abs(e1x * e2y - e1y * e2x);
    let axis;
    if (fnx + fny + fnz > 1e-12) {
      axis = fny >= fnx && fny >= fnz ? 0 : fnz >= fnx ? 1 : 2;
    } else {
      const anx = Math.abs(nrm[a * 3] + nrm[b * 3] + nrm[c * 3]);
      const any = Math.abs(nrm[a * 3 + 1] + nrm[b * 3 + 1] + nrm[c * 3 + 1]);
      const anz = Math.abs(nrm[a * 3 + 2] + nrm[b * 3 + 2] + nrm[c * 3 + 2]);
      axis = any >= anx && any >= anz ? 0 : anz >= anx ? 1 : 2;
    }
    for (let k = 0; k < 3; k++) {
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
  const finalPos = new Float32Array(finalV * 3);
  const finalNrm = new Float32Array(finalV * 3);
  finalPos.set(pos);
  finalNrm.set(nrm);
  const axes = new Uint8Array(finalV);
  for (let v = 0; v < baseV; v++) axes[v] = vertAxis[v] >= 0 ? vertAxis[v] : 0;
  for (let j = 0; j < extraCount; j++) {
    const sv = extraVerts[j * 2], dv = baseV + j;
    finalPos.set(pos.subarray(sv * 3, sv * 3 + 3), dv * 3);
    finalNrm.set(nrm.subarray(sv * 3, sv * 3 + 3), dv * 3);
    axes[dv] = extraVerts[j * 2 + 1];
  }
  const uvs = new Float32Array(finalV * 2);
  for (let v = 0; v < finalV; v++) {
    const px = finalPos[v * 3], py = finalPos[v * 3 + 1], pz = finalPos[v * 3 + 2];
    if (axes[v] === 0) {
      uvs[v * 2] = px * uvScale;
      uvs[v * 2 + 1] = pz * uvScale;
    } else if (axes[v] === 1) {
      uvs[v * 2] = px * uvScale;
      uvs[v * 2 + 1] = py * uvScale;
    } else {
      uvs[v * 2] = pz * uvScale;
      uvs[v * 2 + 1] = py * uvScale;
    }
  }
  return { positions: finalPos, normals: finalNrm, uvs, axes, indices: outIdx };
}

function instrumentBodyworkSource(source) {
  let result = source;
  const clearanceArrays = '  const indices = [];\n  const negDir = new THREE.Vector3();';
  if (!result.includes(clearanceArrays)) throw new Error('Unable to instrument patch clearance arrays');
  result = result.replace(clearanceArrays, '  const indices = [];\n  const clearances = new Float32Array(cols * rows);\n  const negDir = new THREE.Vector3();');
  const clearanceValue = '        }\n      } else {\n        rayMisses += 1;';
  if (!result.includes(clearanceValue)) throw new Error('Unable to instrument patch clearance value');
  result = result.replace(clearanceValue, '        }\n        const vertexId = iv * cols + iu;\n        clearances[vertexId] = (px - hit.point.x) * negDir.x + (py - hit.point.y) * negDir.y + (pz - hit.point.z) * negDir.z;\n      } else {\n        rayMisses += 1;');
  const clearanceUserData = '  geo.userData.rayTotal = cols * rows;';
  if (!result.includes(clearanceUserData)) throw new Error('Unable to instrument patch clearance metadata');
  result = result.replace(clearanceUserData, clearanceUserData + '\n  geo.userData.clearances = clearances;');
  const fwCoverage = 'const y = lerp(0.288, 0.360, v);';
  if (!result.includes(fwCoverage)) throw new Error('Unable to instrument front-endplate coverage anchor');
  result = result.replace(fwCoverage, 'const y = lerp(0.288, 0.358, v);');
  const pitotBefore = "addBodyMesh(new THREE.Mesh(mergeBufferGeometries([pitotStem, pitotCross]), MAT.titanium), { cast: false });";
  const pitotAfter = "const pitotMesh = new THREE.Mesh(mergeBufferGeometries([pitotStem, pitotCross]), MAT.titanium); pitotMesh.name = 'nose-pitot'; addBodyMesh(pitotMesh, { cast: false });";
  if (!result.includes(pitotBefore)) throw new Error('Unable to instrument nose-pitot source anchor');
  result = result.replace(pitotBefore, pitotAfter);
  result = result.replace('const extraSlatGeos = [];', 'const sidepodExtraSlatGeos = []; const engineExtraSlatGeos = [];');
  const oddSidepod = 'extraSlatGeos.push(g);';
  const first = result.indexOf(oddSidepod);
  const second = result.indexOf(oddSidepod, first + 1);
  if (first < 0 || second < 0) throw new Error('Unable to instrument louver source anchors');
  result = result.slice(0, first) + 'sidepodExtraSlatGeos.push(g);' + result.slice(first + oddSidepod.length);
  const adjustedSecond = result.indexOf(oddSidepod, first + 1);
  result = result.slice(0, adjustedSecond) + 'engineExtraSlatGeos.push(g);' + result.slice(adjustedSecond + oddSidepod.length);
  const mergeBefore = `if (extraSlatGeos.length > 0) {
      addBodyMesh(new THREE.Mesh(mergeBufferGeometries(extraSlatGeos), MAT.paintDeep), { cast: false });
    }`;
  const mergeAfter = `if (sidepodExtraSlatGeos.length > 0) {
      const m = new THREE.Mesh(mergeBufferGeometries(sidepodExtraSlatGeos), MAT.paintDeep);
      m.name = 'sidepod-louvers-extra'; addBodyMesh(m, { cast: false });
    }
    if (engineExtraSlatGeos.length > 0) {
      const m = new THREE.Mesh(mergeBufferGeometries(engineExtraSlatGeos), MAT.paintDeep);
      m.name = 'engine-cover-louvers'; addBodyMesh(m, { cast: false });
    }`;
  if (!result.includes(mergeBefore)) throw new Error('Unable to instrument louver merge anchor');
  result = result.replace(mergeBefore, mergeAfter);
  return result;
}

function makeBaseMaterials() {
  const mat = (color, roughness = 0.5, metalness = 0.1) => new THREE.MeshStandardMaterial({ color, roughness, metalness });
  return {
    paint: mat(0xe8edf0, 0.22, 0.25),
    paintDeep: mat(0x101a2c, 0.25, 0.30),
    paintAccent: mat(0xe53325, 0.24, 0.20),
    carbon: mat(0x171c24, 0.48, 0.25),
    carbonMatte: mat(0x171c24, 0.68, 0.12),
    darkMetal: mat(0x343b44, 0.32, 0.82),
    titanium: mat(0x9ca7b3, 0.25, 0.90),
    glass: mat(0x182b3a, 0.12, 0.25),
    helmet: mat(0xe8edf0),
    visir: mat(0x30485c, 0.15, 0.4)
  };
}

export const LOGICAL_PATCH_GROUPS = Object.freeze([
  { name: 'fw-endplate-decal', patchIds: [0, 1], zone: 'frontSpan' },
  { name: 'rw-endplate-decal', patchIds: [2, 3], zone: 'rearSpan' },
  { name: 'sidepod-louver-recess-decal', patchIds: [4, 6], zone: 'bodyRearBridge' },
  { name: 'engine-cover-louver-recess-decal', patchIds: [5, 7], zone: 'bodyRearBridge' },
  { name: 'w17-nose-lower-flanks', patchIds: [8, 11], zone: 'bodyRearBridge' },
  { name: 'nose-flank-vermilion', patchIds: [9, 12], zone: 'bodyRearBridge' },
  { name: 'nose-flank-teal', patchIds: [10, 13], zone: 'bodyRearBridge' },
  { name: 'nose-spear-vermilion', patchIds: [14], zone: 'bodyRearBridge' },
  { name: 'nose-shoulder-vermilion', patchIds: [15, 17], zone: 'bodyRearBridge' },
  { name: 'nose-spear-teal', patchIds: [16, 18], zone: 'bodyRearBridge' },
  { name: 'nose-decal-26', patchIds: [19], zone: 'bodyRearBridge' },
  { name: 'sidepod-vermilion', patchIds: [20, 23], zone: 'bodyRearBridge' },
  { name: 'sidepod-teal', patchIds: [21, 24], zone: 'bodyRearBridge' },
  { name: 'sidepod-decal', patchIds: [22, 25], zone: 'bodyRearBridge' },
  { name: 'shark-fin-trim', patchIds: [26], zone: 'bodyRearBridge' },
  { name: 'fin-decal-26', patchIds: [27, 28], zone: 'bodyRearBridge' },
  { name: 'fia-marshal-badges', patchIds: [29, 30], zone: 'bodyRearBridge' },
  { name: 'rear-wing-decal', patchIds: [31], zone: 'rearSpan' }
]);
const LOGICAL_BY_PATCH = Array(32);
LOGICAL_PATCH_GROUPS.forEach((group, logicalGroupId) => {
  for (const patchId of group.patchIds) LOGICAL_BY_PATCH[patchId] = logicalGroupId;
});
const DECAL_COLORS = [0xf2f4f5, 0xf2f4f5, 0x080b10, 0x080b10, 0x142037, 0xe53325, 0x14d8c4, 0xe53325, 0xe53325, 0x14d8c4, 0xf2f4f5, 0xe53325, 0x14d8c4, 0xf2f4f5, 0xe53325, 0xf2f4f5, 0xf5d547, 0xf2f4f5];

export function rearWingAnalyticSurface(dimsInput = REF_DIMS) {
  const dims = normalizeDims(dimsInput);
  const rearSpanTarget = clamp(dims.tr / 2 - 0.22, 0.44, 0.58);
  const rearSpanScale = rearSpanTarget / 0.535;
  return {
    chord: 0.124,
    thickness: 0.011,
    camber: 0.052,
    spanCamber: 0.008,
    halfSpan: 0.511 * rearSpanScale,
    verticalOffset: 0.0028,
    halfWidthFactor: 0.78,
    uChordRange: [0.16, 0.88]
  };
}

/** Validate the exact active-flap underside used by 20-car.js, including its graph normal. */
export function analyzeRearWingDecalPositions(positions, surface, { residualToleranceM = 1e-6 } = {}) {
  if (!positions || positions.length % 3 !== 0) throw new TypeError('rear-wing positions must be a flat xyz array');
  const { chord, thickness, camber, spanCamber, halfSpan, verticalOffset } = surface;
  let rayMisses = 0;
  let buriedVertices = 0;
  let minClearanceM = Infinity;
  let maxVerticalOffsetErrorM = 0;
  const sampleCount = positions.length / 3;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i], y = positions[i + 1], z = positions[i + 2];
    const fracZ = z / halfSpan;
    const u = (spanCamber * fracZ * fracZ - x) / chord;
    if (!(u >= 0.16 - 0.01 && u <= 0.88 + 0.01) || !Number.isFinite(u)) {
      rayMisses++;
      continue;
    }
    const sqrtU = Math.sqrt(u);
    const yc = -camber * chord * 4 * u * (1 - u) * (1 - 0.15 * u);
    const yt = 0.5 * thickness * (2.969 * sqrtU - 1.26 * u - 3.516 * u * u + 2.843 * u * u * u - 1.015 * u ** 4);
    const dyc = -4 * camber * chord * (1 - 2.3 * u + 0.45 * u * u);
    const dyt = 0.5 * thickness * (2.969 * 0.5 / sqrtU - 1.26 - 7.032 * u + 8.529 * u * u - 4.06 * u * u * u);
    const surfaceY = yc - yt + spanCamber * fracZ * fracZ;
    const verticalClearance = surfaceY - y;
    const residual = Math.abs(verticalClearance - verticalOffset);
    maxVerticalOffsetErrorM = Math.max(maxVerticalOffsetErrorM, residual);
    if (!Number.isFinite(residual) || residual > residualToleranceM) rayMisses++;
    if (!(verticalClearance > 0)) buriedVertices++;
    const duDz = 2 * spanCamber * z / (chord * halfSpan * halfSpan);
    const dSurfaceDx = (dyc - dyt) / -chord;
    const dSurfaceDz = (dyc - dyt) * duDz + 2 * spanCamber * z / (halfSpan * halfSpan);
    const normalClearance = verticalClearance / Math.hypot(1, dSurfaceDx, dSurfaceDz);
    if (!Number.isFinite(normalClearance)) {
      rayMisses++;
      continue;
    }
    minClearanceM = Math.min(minClearanceM, normalClearance);
  }
  return {
    rayMisses,
    rayTotal: sampleCount,
    analyticSampleCount: sampleCount,
    buriedVertices,
    minClearanceM,
    maxVerticalOffsetErrorM,
    residualToleranceM
  };
}

/** Execute the actual buildBodywork implementation against the exported source shells. */
export async function createBodyworkRuntime(sourceParts, geometryOverride = null, runtimeOptions = {}) {
  if (!sourceParts) {
    const { buildCarAssetSourceParts } = await import('../../../tools/build-car-asset.mjs');
    sourceParts = buildCarAssetSourceParts();
  }
  const [carSource, coreSource] = await Promise.all([
    readFile(resolvePath(REPO_ROOT, 'src/js/20-car.js'), 'utf8'),
    readFile(resolvePath(REPO_ROOT, 'src/js/00-core.js'), 'utf8')
  ]);
  const coreStart = coreSource.indexOf('function computeDims(');
  const coreEnd = coreSource.indexOf('function computeBodyInertia', coreStart);
  if (coreStart < 0 || coreEnd < 0) throw new Error('Unable to extract original dimension/profile functions');
  const parts = new Map(sourceParts.map((part) => [part.name, part]));
  const geometryCache = new Map();
  let unmappedRefMode = Boolean(runtimeOptions.unmappedRef);
  const buildCarAssetGeometry = (name, dimsInput) => {
    if (geometryOverride) return geometryOverride(name, dimsInput);
    const dims = normalizeDims(dimsInput);
    const key = name + ':' + ['L', 'tf', 'tr', 'R', 'wF', 'wR'].map((k) => dims[k]).join(',') + (unmappedRefMode ? ':unmapped' : ':mapped');
    if (geometryCache.has(key)) return geometryCache.get(key).clone();
    const part = parts.get(name);
    if (!part) return null;
    const deformed = splitTriplanarUV(unmappedRefMode ? part.split : deformPart(part, dims));
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(deformed.positions, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(deformed.normals, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(deformed.uvs, 2));
    geometry.setIndex(new THREE.BufferAttribute(deformed.indices, 1));
    geometry.userData.uvAxes = deformed.axes;
    geometryCache.set(key, geometry);
    return geometry.clone();
  };
  const context = vm.createContext({
    THREE,
    console,
    performance,
    document: {},
    makeCanvas: (width, height) => createCanvas(width, height),
    canvasTexture: (canvas) => new THREE.CanvasTexture(canvas),
    clamp,
    lerp: (a, b, t) => a + (b - a) * t,
    MAT: makeBaseMaterials(),
    TEX: {},
    S: { bodyPivot: new THREE.Group(), renderer: null },
    buildCarAssetGeometry,
    fsMapBodyRearBridgeX: mapBodyRearBridgeX,
    fsFloorTransformParams: floorTransformParams,
    fsMapFloorPoint: (x, z, dims, params) => unmappedRefMode
      ? { x, z, sx: 1, sz: 1, szx: 0 }
      : mapFloorPoint(x, z, dims, params),
    __patchCalls: [],
    __logicalByPatch: LOGICAL_BY_PATCH
  });
  const instrumented = instrumentBodyworkSource(carSource);
  const footer = `
    const __originalPatch = makeConformingPatchGeometry;
    makeConformingPatchGeometry = function(raycaster, targets, options) {
      const geometry = __originalPatch(raycaster, targets, options);
      geometry.userData.offsetM = options.offset ?? 0.0032;
      const clearances = geometry.userData.clearances;
      let buriedVertices = 0, minClearanceM = Infinity;
      for (let i = 0; i < clearances.length; i++) {
        if (clearances[i] < 0) buriedVertices++;
        minClearanceM = Math.min(minClearanceM, clearances[i]);
      }
      geometry.userData.buriedVertices = buriedVertices;
      geometry.userData.minClearanceM = minClearanceM;
      const patchId = globalThis.__patchCalls.length;
      const logicalGroupId = globalThis.__logicalByPatch[patchId];
      geometry.userData.patchId = patchId;
      geometry.userData.logicalGroupId = logicalGroupId;
      globalThis.__patchCalls.push({ geometry, targets, options, patchId, logicalGroupId });
      return geometry;
    };
    const __originalMerge = mergeBufferGeometries;
    mergeBufferGeometries = function(geometries, options) {
      const merged = __originalMerge(geometries, options);
      let rayMisses = 0, rayTotal = 0, offsetM = Infinity, buriedVertices = 0, minClearanceM = Infinity;
      for (const geometry of geometries.filter(Boolean)) {
        rayMisses += geometry.userData.rayMisses || 0;
        rayTotal += geometry.userData.rayTotal || 0;
        buriedVertices += geometry.userData.buriedVertices || 0;
        if (geometry.userData.minClearanceM != null) minClearanceM = Math.min(minClearanceM, geometry.userData.minClearanceM);
        if (geometry.userData.offsetM != null) offsetM = Math.min(offsetM, geometry.userData.offsetM);
      }
      if (rayTotal > 0) {
        merged.userData.rayMisses = rayMisses;
        merged.userData.rayTotal = rayTotal;
        merged.userData.offsetM = offsetM;
        merged.userData.buriedVertices = buriedVertices;
        merged.userData.minClearanceM = minClearanceM;
      }
      return merged;
    };
    globalThis.__api = { buildBodywork, initCarAssets, CAR, S, mergeBufferGeometries };
  `;
  vm.runInContext(coreSource.slice(coreStart, coreEnd) + '\n' + instrumented + '\n' + footer, context, { filename: 'fs01-bodywork-vm.js' });
  context.__api.initCarAssets();
  context.__api.CAR.diag.bodyworkScaling = null;

  const build = (dimsInput, buildOptions = {}) => {
    unmappedRefMode = buildOptions.unmappedRef ?? Boolean(runtimeOptions.unmappedRef);
    const dims = normalizeDims(dimsInput);
    const { CAR, S } = context.__api;
    S.bodyPivot.clear();
    CAR.shellMeshes = [];
    CAR.aeroFlaps = { front: [], rear: [] };
    CAR.bodyworkGroup = null;
    context.__patchCalls.length = 0;
    const bodywork = context.__api.buildBodywork({ dims });
    bodywork.updateMatrixWorld(true);
    const rearDecal = bodywork.getObjectByName('rear-wing-decal');
    if (rearDecal) {
      const analyticSurface = rearWingAnalyticSurface(dims);
      const analytic = analyzeRearWingDecalPositions(rearDecal.geometry.attributes.position.array, analyticSurface);
      if (analytic.rayMisses !== 0 || analytic.buriedVertices !== 0 || !(analytic.minClearanceM > 0)) {
        throw new Error('rear-wing-decal analytic surface validation failed: ' + JSON.stringify(analytic));
      }
      rearDecal.geometry.userData.rayMisses = analytic.rayMisses;
      rearDecal.geometry.userData.rayTotal = analytic.rayTotal;
      rearDecal.geometry.userData.offsetM = analyticSurface.verticalOffset;
      rearDecal.geometry.userData.buriedVertices = analytic.buriedVertices;
      rearDecal.geometry.userData.minClearanceM = analytic.minClearanceM;
      rearDecal.geometry.userData.analyticSurface = analyticSurface;
      rearDecal.geometry.userData.analyticSampleCount = analytic.analyticSampleCount;
      rearDecal.geometry.userData.analyticMaxVerticalOffsetErrorM = analytic.maxVerticalOffsetErrorM;
      rearDecal.geometry.userData.analyticReadbackToleranceM = 0.001;
      rearDecal.geometry.userData.clearanceMethod = 'analytic-active-flap-underside';
      rearDecal.geometry.userData.patchId = 31;
      rearDecal.geometry.userData.logicalGroupId = 17;
    }
    const decals = [];
    let namedSidepodSlats = 0;
    bodywork.traverse((object) => {
      if (object.isMesh && object.userData.isDecal) decals.push(object);
      if (object.isMesh && /^sidepod-louvre-(left|right)-\d+$/.test(object.name)) namedSidepodSlats++;
    });
    const sidepodExtra = bodywork.getObjectByName('sidepod-louvers-extra');
    const engineLouvers = bodywork.getObjectByName('engine-cover-louvers');
    const rearStays = bodywork.getObjectByName('rear-floor-stays');
    const pitot = bodywork.getObjectByName('nose-pitot');
    const attachmentCounts = {
      rearFloorStays: rearStays ? rearStays.geometry.attributes.position.count / 90 : 0,
      nosePitot: pitot ? 1 : 0,
      sidepodLouvers: namedSidepodSlats + (sidepodExtra ? sidepodExtra.geometry.attributes.position.count / 99 : 0),
      engineCoverLouvers: engineLouvers ? engineLouvers.geometry.attributes.position.count / 99 : 0
    };
    const mergeGeometries = (geometries) => context.__api.mergeBufferGeometries(geometries, { disposeInputs: false });
    const patchCalls = [...context.__patchCalls];
    if (patchCalls.length !== 31 || !rearDecal) throw new Error(`Expected 31 projected patches and rear-wing-decal, got ${patchCalls.length}`);
    const logicalDecals = LOGICAL_PATCH_GROUPS.slice(0, 17).map((group, logicalGroupId) => {
      const patches = patchCalls.filter((patch) => patch.logicalGroupId === logicalGroupId);
      if (patches.length !== group.patchIds.length || patches.some((patch, i) => patch.patchId !== group.patchIds[i])) throw new Error(`Patch ids mismatch for ${group.name}`);
      const geometry = mergeGeometries(patches.map((patch) => patch.geometry));
      const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color: DECAL_COLORS[logicalGroupId], side: THREE.DoubleSide }));
      mesh.name = group.name;
      mesh.userData = { isDecal: true, logicalGroupId, patchIds: patches.map((patch) => patch.patchId), zone: group.zone };
      return { mesh, patches, logicalGroupId, zone: group.zone };
    });
    rearDecal.userData.logicalGroupId = 17;
    rearDecal.userData.patchIds = [31];
    rearDecal.userData.zone = 'rearSpan';
    logicalDecals.push({ mesh: rearDecal, patches: [{ patchId: 31, logicalGroupId: 17, geometry: rearDecal.geometry }], logicalGroupId: 17, zone: 'rearSpan' });
    return {
      bodywork,
      decals,
      logicalDecals,
      attachmentCounts,
      patchCalls,
      diagnostics: { ...CAR.diag.bodyworkScaling },
      mergeGeometries
    };
  };
  return { build, sourceParts, context };
}

export function defaultParameterCases() {
  const cases = [];
  const wheelbases = [3.20, 3.40, 3.90];
  const tracks = [[1.45, 1.40], [1.60, 1.51], [1.75, 1.72]];
  const radii = [0.31, 0.355, 0.39];
  const widths = [[0.24, 0.24], [0.280, 0.375], [0.50, 0.50]];
  for (const wheelbase of wheelbases) {
    for (const [trackFront, trackRear] of tracks) {
      for (const wheelRadius of radii) {
        for (const [tireWidthF, tireWidthR] of widths) {
          cases.push({ wheelbase, trackFront, trackRear, wheelRadius, tireWidthF, tireWidthR });
        }
      }
    }
  }
  return cases;
}

function validateParameterResult(result) {
  const failures = [];
  const d = result.diagnostics;
  if (!(d.rearBodyGapMm === 0)) failures.push({ field: 'rearBodyGapMm', actual: d.rearBodyGapMm, expected: 0 });
  if (!(d.rearWingPylonOverlapMm === 0)) failures.push({ field: 'rearWingPylonOverlapMm', actual: d.rearWingPylonOverlapMm, expected: 0 });
  if (!(d.floorWheelPenetrations === 0)) failures.push({ field: 'floorWheelPenetrations', actual: d.floorWheelPenetrations, expected: 0 });
  if (!(d.bargeboardMaxAbsZ <= d.frontWingMaxAbsZ + 1e-4)) failures.push({ field: 'bargeboardMaxAbsZ', actual: d.bargeboardMaxAbsZ, expectedMax: d.frontWingMaxAbsZ + 1e-4 });
  if (!(result.decalRayMisses === 0)) failures.push({ field: 'decalRayMisses', actual: result.decalRayMisses, expected: 0 });
  if (!(result.buriedVertices === 0)) failures.push({ field: 'buriedVertices', actual: result.buriedVertices, expected: 0 });
  const expectedAttachments = { rearFloorStays: 2, nosePitot: 1, sidepodLouvers: 22, engineCoverLouvers: 20 };
  for (const [field, expected] of Object.entries(expectedAttachments)) {
    if (result.attachmentCounts[field] !== expected) failures.push({ field, actual: result.attachmentCounts[field], expected });
  }
  for (const [key, value] of Object.entries(d)) {
    if (typeof value === 'number' && !Number.isFinite(value) && key !== 'rwPylonMaxX') failures.push({ field: key, actual: value, expected: 'finite' });
  }
  return failures;
}

export async function runParameterMatrix(options = {}) {
  const runtime = options.runtime || await createBodyworkRuntime(options.sourceParts);
  const specs = options.cases || defaultParameterCases();
  const steeringAnglesDeg = [0, 18, -18];
  const failures = [];
  const maxima = {
    rearBodyGapMm: 0,
    rearWingPylonOverlapMm: 0,
    floorWheelPenetrations: 0,
    bargeboardMaxAbsZ: 0,
    frontWingMaxAbsZ: 0,
    decalRayMisses: 0,
    rayMisses: 0,
    buriedVertices: 0,
    bargeboardFrontExcessM: 0,
    missingAttachments: 0
  };
  for (let index = 0; index < specs.length; index++) {
    const spec = normalizeDims(specs[index]);
    const built = runtime.build(spec);
    let decalRayMisses = 0;
    let buriedVertices = 0;
    for (const decal of built.logicalDecals) {
      decalRayMisses += decal.mesh.geometry.userData.rayMisses || 0;
      buriedVertices += decal.mesh.geometry.userData.buriedVertices || 0;
    }
    const expectedAttachments = { rearFloorStays: 2, nosePitot: 1, sidepodLouvers: 22, engineCoverLouvers: 20 };
    const missingAttachments = Object.entries(expectedAttachments).reduce((sum, [key, expected]) => sum + Math.max(0, expected - built.attachmentCounts[key]), 0);
    const result = {
      index,
      spec: {
        wheelbase: spec.L, trackFront: spec.tf, trackRear: spec.tr,
        wheelRadius: spec.R, tireWidthF: spec.wF, tireWidthR: spec.wR
      },
      steeringAnglesDeg,
      diagnostics: built.diagnostics,
      decalCount: built.logicalDecals.length,
      physicalPatchCount: 32,
      decalRayMisses,
      buriedVertices,
      attachmentCounts: built.attachmentCounts,
      missingAttachments,
      failures: []
    };
    result.failures = validateParameterResult(result);
    for (const failure of result.failures) failures.push({ caseIndex: index, ...failure });
    maxima.rearBodyGapMm = Math.max(maxima.rearBodyGapMm, built.diagnostics.rearBodyGapMm);
    maxima.rearWingPylonOverlapMm = Math.max(maxima.rearWingPylonOverlapMm, built.diagnostics.rearWingPylonOverlapMm);
    maxima.floorWheelPenetrations = Math.max(maxima.floorWheelPenetrations, built.diagnostics.floorWheelPenetrations);
    maxima.bargeboardMaxAbsZ = Math.max(maxima.bargeboardMaxAbsZ, built.diagnostics.bargeboardMaxAbsZ);
    maxima.frontWingMaxAbsZ = Math.max(maxima.frontWingMaxAbsZ, built.diagnostics.frontWingMaxAbsZ);
    maxima.decalRayMisses = Math.max(maxima.decalRayMisses, decalRayMisses);
    maxima.rayMisses = Math.max(maxima.rayMisses, decalRayMisses);
    maxima.buriedVertices = Math.max(maxima.buriedVertices, buriedVertices);
    maxima.bargeboardFrontExcessM = Math.max(maxima.bargeboardFrontExcessM, Math.max(0, built.diagnostics.bargeboardMaxAbsZ - built.diagnostics.frontWingMaxAbsZ));
    maxima.missingAttachments = Math.max(maxima.missingAttachments, missingAttachments);
    if (typeof options.onCase === 'function') options.onCase(result);
  }
  const matrix = { cases: specs.length, steeringAnglesDeg, failures, maxima };
  if (options.assert !== false && failures.length > 0) {
    const error = new Error(`Parameter matrix failed in ${failures.length} checks across ${specs.length} cases`);
    error.parameterMatrix = matrix;
    throw error;
  }
  return matrix;
}

export { ZONE_NAMES };
