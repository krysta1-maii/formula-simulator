import { readFile } from 'node:fs/promises';
import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as THREE from 'three';
import { createCanvas } from '@napi-rs/canvas';

const MODULE_ROOT = dirname(fileURLToPath(import.meta.url));
const LEGACY_GEOMETRY_DIR = resolvePath(MODULE_ROOT, 'legacy-geometry');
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

export const SPECIAL_ZONE_IDS = Object.freeze({
  dualAnchorStay: 254,
  rearWingFlap2Local: 255
});

export const REAR_WING_FLAP2_META = Object.freeze({
  name: 'rear-wing-flap2',
  role: 'activeAeroPivot',
  basePosition: Object.freeze([REF_DIMS.xR - 0.548, 0.872, 0]),
  baseAngle: -0.34,
  aeroScale: 0.88,
  aeroScaleAppliesTo: 'activeAeroDeflectionAngleRad (dims-independent)',
  positionRule: '[basePosition[0] + (dims.xR - REF_DIMS.xR), basePosition[1], basePosition[2]]',
  rotationZRule: 'baseAngle + aeroAngle * aeroScale',
  rearSpanScaleRule: 'clamp(dims.tr / 2 - 0.22, 0.44, 0.58) / 0.535',
  localDeformationRule: 'p_local_deformed = [p_local.x, p_local.y, p_local.z * rearSpanScale]',
  worldFormula: 'p_world = T([basePosition[0] + dRear, basePosition[1], basePosition[2]]) * Rz(baseAngle + aeroAngle * aeroScale) * diag(1, 1, rearSpanScale) * p_local'
});

const ZONE_NAMES = Object.freeze(Object.keys(ZONE_IDS));
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

export function rearSpanScaleForDims(input = REF_DIMS) {
  const dims = normalizeDims(input);
  return clamp(dims.tr / 2 - 0.22, 0.44, 0.58) / 0.535;
}

export function rearWingFlap2Transform(input = REF_DIMS, aeroAngle = 0) {
  const dims = normalizeDims(input);
  const dRear = dims.xR - REF_DIMS.xR;
  const rearSpanScale = rearSpanScaleForDims(dims);
  return {
    position: [
      REAR_WING_FLAP2_META.basePosition[0] + dRear,
      REAR_WING_FLAP2_META.basePosition[1],
      REAR_WING_FLAP2_META.basePosition[2]
    ],
    rotationZ: REAR_WING_FLAP2_META.baseAngle + aeroAngle * REAR_WING_FLAP2_META.aeroScale,
    rearSpanScale
  };
}

export function deformRearWingFlapLocal(pointValue, dimsInput = REF_DIMS) {
  const point = xyz(pointValue);
  const rearSpanScale = rearSpanScaleForDims(dimsInput);
  return { x: point.x, y: point.y, z: point.z * rearSpanScale };
}

export function deformRearWingFlapLocalToWorld(pointValue, dimsInput = REF_DIMS, aeroAngle = 0) {
  const local = deformRearWingFlapLocal(pointValue, dimsInput);
  const tf = rearWingFlap2Transform(dimsInput, aeroAngle);
  const c = Math.cos(tf.rotationZ);
  const s = Math.sin(tf.rotationZ);
  return {
    x: tf.position[0] + c * local.x - s * local.y,
    y: tf.position[1] + s * local.x + c * local.y,
    z: tf.position[2] + local.z
  };
}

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
  const dimsInput = typeof value === 'number' ? maybeDims : yOrDims;
  const dims = normalizeDims(dimsInput || REF_DIMS);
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

export function deformTangent(zone, tangentValue, normalValue, pointValue, dimsInput = REF_DIMS) {
  const dims = normalizeDims(dimsInput);
  const point = xyz(pointValue);
  const normal = xyz(normalValue);
  const tangent = xyz(tangentValue);
  let w = 1;
  if (Array.isArray(tangentValue) || ArrayBuffer.isView(tangentValue)) {
    if (tangentValue.length >= 4 && Number.isFinite(Number(tangentValue[3]))) {
      w = Number(tangentValue[3]) < 0 ? -1 : 1;
    }
  } else if (tangentValue && typeof tangentValue === 'object' && tangentValue.w !== undefined && Number.isFinite(Number(tangentValue.w))) {
    w = Number(tangentValue.w) < 0 ? -1 : 1;
  }
  const mapped = mapWithDerivatives(zone, point, dims, zone === 'bridge' ? floorTransformParams(dims) : null);
  const ntx = (normal.x - (mapped.szx / mapped.sz) * normal.z) / mapped.sx;
  const nty = normal.y;
  const ntz = normal.z / mapped.sz;
  const nLen = Math.hypot(ntx, nty, ntz) || 1;
  const nx = ntx / nLen;
  const ny = nty / nLen;
  const nz = ntz / nLen;
  // Jacobian J * t = [sx * tx, ty, szx * tx + sz * tz]
  const jx = mapped.sx * tangent.x;
  const jy = tangent.y;
  const jz = mapped.szx * tangent.x + mapped.sz * tangent.z;
  // Gram-Schmidt orthogonalization against deformed unit normal n'
  const dot = nx * jx + ny * jy + nz * jz;
  let ox = jx - dot * nx;
  let oy = jy - dot * ny;
  let oz = jz - dot * nz;
  let oLen = Math.hypot(ox, oy, oz);
  if (!(oLen > 1e-8)) {
    const ux = Math.abs(ny) < 0.9 ? 0 : 1;
    const uy = Math.abs(ny) < 0.9 ? 1 : 0;
    const uz = 0;
    ox = uy * nz - uz * ny;
    oy = uz * nx - ux * nz;
    oz = ux * ny - uy * nx;
    oLen = Math.hypot(ox, oy, oz) || 1;
  }
  return { x: ox / oLen, y: oy / oLen, z: oz / oLen, w };
}

function makeStayFrame(a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const dz = b[2] - a[2];
  const length = Math.hypot(dx, dy, dz) || 1;
  const T = [dx / length, dy / length, dz / length];
  const vHint = Math.abs(T[1]) > 0.94 ? [1, 0, 0] : [0, 1, 0];
  let ux = vHint[1] * T[2] - vHint[2] * T[1];
  let uy = vHint[2] * T[0] - vHint[0] * T[2];
  let uz = vHint[0] * T[1] - vHint[1] * T[0];
  const uLen = Math.hypot(ux, uy, uz) || 1;
  const U = [ux / uLen, uy / uLen, uz / uLen];
  let vx = T[1] * U[2] - T[2] * U[1];
  let vy = T[2] * U[0] - T[0] * U[2];
  let vz = T[0] * U[1] - T[1] * U[0];
  const vLen = Math.hypot(vx, vy, vz) || 1;
  let V = [vx / vLen, vy / vLen, vz / vLen];
  const cx = U[1] * V[2] - U[2] * V[1];
  const cy = U[2] * V[0] - U[0] * V[2];
  const cz = U[0] * V[1] - U[1] * V[0];
  if (cx * T[0] + cy * T[1] + cz * T[2] < 0) V = [-V[0], -V[1], -V[2]];
  return { T, U, V, length };
}

export function buildRearFloorStaysDualZoneMeta(stayBRefAbsZ) {
  if (!Number.isFinite(stayBRefAbsZ) || !(stayBRefAbsZ > 0)) {
    throw new TypeError(`Invalid stayBRefAbsZ: ${stayBRefAbsZ}`);
  }
  return {
    mode: 'dual-anchor-sweep',
    primaryZone: 'bridge',
    primaryZoneId: ZONE_IDS.bridge,
    secondaryZone: 'bodyRearBridge',
    secondaryZoneId: ZONE_IDS.bodyRearBridge,
    weightAttribute: '_ZONE_WEIGHT',
    weightComponentType: 5126,
    weightSemantics: 'w in [0, 1], exact along-axis fraction dot(p_ref - stayA_ref, T0) / len0; 0=stayA(bridge), 1=stayB(bodyRearBridge)',
    anchors: {
      stayA: {
        zone: 'bridge',
        refX: -1.150,
        refY: 0.115,
        floorRefAbsZ: 0.668,
        zInsetM: -0.004,
        refAbsZ: 0.664,
        rule: 'sign = p_ref.z < 0 ? -1 : 1; fPt = mapFloorPoint(-1.150, sign * 0.668, dims); stayA = [fPt.x, 0.115, fPt.z + sign * zInsetM]'
      },
      stayB: {
        zone: 'bodyRearBridge',
        refX: -1.110,
        refY: 0.340,
        refAbsZ: stayBRefAbsZ,
        rule: 'sign = p_ref.z < 0 ? -1 : 1; stayB = [mapBodyRearBridgeX(-1.110, dims), 0.340, sign * refAbsZ]'
      }
    },
    frameRule: 'T = normalize(B - A); V0 = abs(T.y) > 0.94 ? [1,0,0] : [0,1,0]; U = normalize(cross(V0, T)); V = normalize(cross(T, U)); if (dot(cross(U,V),T) < 0) V = -V',
    positionFormula: 'rel = p_ref - stayA_ref; u = dot(rel, U0); v = dot(rel, V0); p_deformed = stayA_dims + T1 * (w * len1) + U1 * u + V1 * v',
    normalFormula: 'n_local = [dot(n_ref, T0) * (len0 / len1), dot(n_ref, U0), dot(n_ref, V0)]; n_deformed = normalize(T1 * n_local[0] + U1 * n_local[1] + V1 * n_local[2])',
    tangentFormula: 't_local = [dot(t_ref, T0) * (len1 / len0), dot(t_ref, U0), dot(t_ref, V0)]; t_raw = T1 * t_local[0] + U1 * t_local[1] + V1 * t_local[2]; t_deformed = normalize(t_raw - n_deformed * dot(n_deformed, t_raw))'
  };
}

function rearFloorStayFramesForSide(sign, dims, dualZoneMeta, floorParams = null) {
  const { stayA, stayB } = dualZoneMeta.anchors;
  const refA = [stayA.refX, stayA.refY, sign * stayA.refAbsZ];
  const refB = [stayB.refX, stayB.refY, sign * stayB.refAbsZ];
  const fPt = mapFloorPoint(stayA.refX, sign * stayA.floorRefAbsZ, dims, floorParams);
  const newA = [fPt.x, stayA.refY, fPt.z + sign * stayA.zInsetM];
  const newB = [mapBodyRearBridgeX(stayB.refX, dims), stayB.refY, sign * stayB.refAbsZ];
  return {
    refA,
    newA,
    f0: makeStayFrame(refA, refB),
    f1: makeStayFrame(newA, newB)
  };
}

export function computeRearFloorStayWeights(positions, dualZoneMeta) {
  const count = positions.length / 3;
  const weights = new Float32Array(count);
  const { stayA, stayB } = dualZoneMeta.anchors;
  const frames = {
    '-1': {
      refA: [stayA.refX, stayA.refY, -stayA.refAbsZ],
      f0: makeStayFrame([stayA.refX, stayA.refY, -stayA.refAbsZ], [stayB.refX, stayB.refY, -stayB.refAbsZ])
    },
    '1': {
      refA: [stayA.refX, stayA.refY, stayA.refAbsZ],
      f0: makeStayFrame([stayA.refX, stayA.refY, stayA.refAbsZ], [stayB.refX, stayB.refY, stayB.refAbsZ])
    }
  };
  for (let i = 0; i < count; i += 1) {
    const px = positions[i * 3];
    const py = positions[i * 3 + 1];
    const pz = positions[i * 3 + 2];
    const side = frames[pz < 0 ? '-1' : '1'];
    const rx = px - side.refA[0];
    const ry = py - side.refA[1];
    const rz = pz - side.refA[2];
    const t = (rx * side.f0.T[0] + ry * side.f0.T[1] + rz * side.f0.T[2]) / side.f0.length;
    weights[i] = clamp(t, 0, 1);
  }
  return weights;
}

export function deformRearFloorStayPoint(pointValue, weight, dimsInput = REF_DIMS, dualZoneMeta) {
  const dims = normalizeDims(dimsInput);
  const p = xyz(pointValue);
  const sign = p.z < 0 ? -1 : 1;
  const { refA, newA, f0, f1 } = rearFloorStayFramesForSide(sign, dims, dualZoneMeta);
  const rx = p.x - refA[0];
  const ry = p.y - refA[1];
  const rz = p.z - refA[2];
  const t = Number.isFinite(weight) ? weight : clamp((rx * f0.T[0] + ry * f0.T[1] + rz * f0.T[2]) / f0.length, 0, 1);
  const u = rx * f0.U[0] + ry * f0.U[1] + rz * f0.U[2];
  const v = rx * f0.V[0] + ry * f0.V[1] + rz * f0.V[2];
  return {
    x: newA[0] + f1.T[0] * (t * f1.length) + f1.U[0] * u + f1.V[0] * v,
    y: newA[1] + f1.T[1] * (t * f1.length) + f1.U[1] * u + f1.V[1] * v,
    z: newA[2] + f1.T[2] * (t * f1.length) + f1.U[2] * u + f1.V[2] * v
  };
}

export function deformRearFloorStaysGeometry(positions, weights, dimsInput = REF_DIMS, dualZoneMeta) {
  const dims = normalizeDims(dimsInput);
  const floorParams = floorTransformParams(dims);
  const sides = {
    '-1': rearFloorStayFramesForSide(-1, dims, dualZoneMeta, floorParams),
    '1': rearFloorStayFramesForSide(1, dims, dualZoneMeta, floorParams)
  };
  const out = new Float32Array(positions.length);
  const count = positions.length / 3;
  for (let i = 0; i < count; i += 1) {
    const px = positions[i * 3];
    const py = positions[i * 3 + 1];
    const pz = positions[i * 3 + 2];
    const { refA, newA, f0, f1 } = sides[pz < 0 ? '-1' : '1'];
    const rx = px - refA[0];
    const ry = py - refA[1];
    const rz = pz - refA[2];
    const t = weights ? weights[i] : clamp((rx * f0.T[0] + ry * f0.T[1] + rz * f0.T[2]) / f0.length, 0, 1);
    const u = rx * f0.U[0] + ry * f0.U[1] + rz * f0.U[2];
    const v = rx * f0.V[0] + ry * f0.V[1] + rz * f0.V[2];
    out[i * 3] = newA[0] + f1.T[0] * (t * f1.length) + f1.U[0] * u + f1.V[0] * v;
    out[i * 3 + 1] = newA[1] + f1.T[1] * (t * f1.length) + f1.U[1] * u + f1.V[1] * v;
    out[i * 3 + 2] = newA[2] + f1.T[2] * (t * f1.length) + f1.U[2] * u + f1.V[2] * v;
  }
  return out;
}

const PARITY_RAY_DIRS = Object.freeze([
  Object.freeze([0.7310585786300049, 0.5210417360213879, 0.4400352490180614]),
  Object.freeze([-0.4121384775933722, 0.8192752855131436, -0.3991341095935913]),
  Object.freeze([0.2890193763097254, -0.3710248715880551, 0.8830592107771001])
].map((d) => {
  const len = Math.hypot(d[0], d[1], d[2]);
  return Object.freeze([d[0] / len, d[1] / len, d[2] / len]);
}));

export function computePositionsBbox(positions) {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i], y = positions[i + 1], z = positions[i + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return { minX, minY, minZ, maxX, maxY, maxZ };
}

/** Exact Möller–Trumbore 3-ray parity inside-closed-mesh test (majority vote >= 2/3). */
export function checkPointInsideTriangles3Ray(px, py, pz, positions, indices, bbox = null) {
  if (bbox) {
    if (px < bbox.minX || px > bbox.maxX || py < bbox.minY || py > bbox.maxY || pz < bbox.minZ || pz > bbox.maxZ) {
      return false;
    }
  }
  let insideVotes = 0;
  for (let r = 0; r < 3; r += 1) {
    const dir = PARITY_RAY_DIRS[r];
    const dx = dir[0], dy = dir[1], dz = dir[2];
    let hits = 0;
    for (let i = 0; i < indices.length; i += 3) {
      const ia = indices[i] * 3;
      const ib = indices[i + 1] * 3;
      const ic = indices[i + 2] * 3;
      const ax = positions[ia], ay = positions[ia + 1], az = positions[ia + 2];
      const e1x = positions[ib] - ax, e1y = positions[ib + 1] - ay, e1z = positions[ib + 2] - az;
      const e2x = positions[ic] - ax, e2y = positions[ic + 1] - ay, e2z = positions[ic + 2] - az;
      const hx = dy * e2z - dz * e2y;
      const hy = dz * e2x - dx * e2z;
      const hz = dx * e2y - dy * e2x;
      const a = e1x * hx + e1y * hy + e1z * hz;
      if (a > -1e-12 && a < 1e-12) continue;
      const f = 1 / a;
      const sx = px - ax, sy = py - ay, sz = pz - az;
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
    if ((hits & 1) === 1) insideVotes += 1;
  }
  return insideVotes >= 2;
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
  // Offline R2 asset note (R2-F17): keep src/js/20-car.js untouched for 0.8.0 baseline parity;
  // offline GLB narrows fw-endplate-decal top rim from 0.360 -> 0.358 m to prevent an unhit upper-rear corner.
  const fwCoverage = 'const y = lerp(0.288, 0.360, v);';
  if (!result.includes(fwCoverage)) throw new Error('Unable to instrument front-endplate coverage anchor');
  result = result.replace(fwCoverage, 'const y = lerp(0.288, 0.358, v);');
  const stayGeosInit = '    const stayGeos = [];';
  if (!result.includes(stayGeosInit)) throw new Error('Unable to instrument rear-floor-stays init anchor');
  result = result.replace(stayGeosInit, '    const stayGeos = []; const stayAnchors = [];');
  const stayPush = '      stayGeos.push(stay);';
  if (!result.includes(stayPush)) throw new Error('Unable to instrument rear-floor-stays push anchor');
  result = result.replace(stayPush, '      stayGeos.push(stay); stayAnchors.push({ sign, stayA: stayA.toArray(), stayB: stayB.toArray() });');
  const stayMeshBefore = "    const stayMesh = new THREE.Mesh(mergeBufferGeometries(stayGeos), MAT.carbon);\n    stayMesh.name = 'rear-floor-stays';";
  if (!result.includes(stayMeshBefore)) throw new Error('Unable to instrument rear-floor-stays mesh anchor');
  result = result.replace(
    stayMeshBefore,
    "    const stayMesh = new THREE.Mesh(mergeBufferGeometries(stayGeos), MAT.carbon);\n    stayMesh.name = 'rear-floor-stays';\n    stayMesh.userData.detailCount = stayGeos.length;\n    stayMesh.userData.stayAnchors = stayAnchors;"
  );
  const pitotBefore = "addBodyMesh(new THREE.Mesh(mergeBufferGeometries([pitotStem, pitotCross]), MAT.titanium), { cast: false });";
  const pitotAfter = "const pitotMesh = new THREE.Mesh(mergeBufferGeometries([pitotStem, pitotCross]), MAT.titanium); pitotMesh.name = 'nose-pitot'; pitotMesh.userData.detailCount = 1; addBodyMesh(pitotMesh, { cast: false });";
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
      m.name = 'sidepod-louvers-extra'; m.userData.detailCount = sidepodExtraSlatGeos.length; addBodyMesh(m, { cast: false });
    }
    if (engineExtraSlatGeos.length > 0) {
      const m = new THREE.Mesh(mergeBufferGeometries(engineExtraSlatGeos), MAT.paintDeep);
      m.name = 'engine-cover-louvers'; m.userData.detailCount = engineExtraSlatGeos.length; addBodyMesh(m, { cast: false });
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
  Object.freeze({ name: 'fw-endplate-decal', patchIds: Object.freeze([0, 1]), zone: 'frontSpan', expectedHostShells: Object.freeze(['front-wing-static']) }),
  Object.freeze({ name: 'rw-endplate-decal', patchIds: Object.freeze([2, 3]), zone: 'rearSpan', expectedHostShells: Object.freeze(['rear-wing-static']) }),
  Object.freeze({ name: 'sidepod-louver-recess-decal', patchIds: Object.freeze([4, 6]), zone: 'bodyRearBridge', expectedHostShells: Object.freeze(['sidepod-left', 'sidepod-right']) }),
  Object.freeze({ name: 'engine-cover-louver-recess-decal', patchIds: Object.freeze([5, 7]), zone: 'bodyRearBridge', expectedHostShells: Object.freeze(['envelope-engine-cover']) }),
  Object.freeze({ name: 'w17-nose-lower-flanks', patchIds: Object.freeze([8, 11]), zone: 'bodyRearBridge', expectedHostShells: Object.freeze(['envelope-monocoque']) }),
  Object.freeze({ name: 'nose-flank-vermilion', patchIds: Object.freeze([9, 12]), zone: 'bodyRearBridge', expectedHostShells: Object.freeze(['envelope-monocoque']) }),
  Object.freeze({ name: 'nose-flank-teal', patchIds: Object.freeze([10, 13]), zone: 'bodyRearBridge', expectedHostShells: Object.freeze(['envelope-monocoque']) }),
  Object.freeze({ name: 'nose-spear-vermilion', patchIds: Object.freeze([14]), zone: 'bodyRearBridge', expectedHostShells: Object.freeze(['envelope-monocoque']) }),
  Object.freeze({ name: 'nose-shoulder-vermilion', patchIds: Object.freeze([15, 17]), zone: 'bodyRearBridge', expectedHostShells: Object.freeze(['envelope-monocoque']) }),
  Object.freeze({ name: 'nose-spear-teal', patchIds: Object.freeze([16, 18]), zone: 'bodyRearBridge', expectedHostShells: Object.freeze(['envelope-monocoque']) }),
  Object.freeze({ name: 'nose-decal-26', patchIds: Object.freeze([19]), zone: 'bodyRearBridge', expectedHostShells: Object.freeze(['envelope-monocoque']) }),
  Object.freeze({ name: 'sidepod-vermilion', patchIds: Object.freeze([20, 23]), zone: 'bodyRearBridge', expectedHostShells: Object.freeze(['sidepod-left', 'sidepod-right']) }),
  Object.freeze({ name: 'sidepod-teal', patchIds: Object.freeze([21, 24]), zone: 'bodyRearBridge', expectedHostShells: Object.freeze(['sidepod-left', 'sidepod-right']) }),
  Object.freeze({ name: 'sidepod-decal', patchIds: Object.freeze([22, 25]), zone: 'bodyRearBridge', expectedHostShells: Object.freeze(['sidepod-left', 'sidepod-right']) }),
  Object.freeze({ name: 'shark-fin-trim', patchIds: Object.freeze([26]), zone: 'bodyRearBridge', expectedHostShells: Object.freeze(['envelope-engine-cover']) }),
  Object.freeze({ name: 'fin-decal-26', patchIds: Object.freeze([27, 28]), zone: 'bodyRearBridge', expectedHostShells: Object.freeze(['envelope-engine-cover']) }),
  Object.freeze({ name: 'fia-marshal-badges', patchIds: Object.freeze([29, 30]), zone: 'bodyRearBridge', expectedHostShells: Object.freeze(['envelope-monocoque']) }),
  Object.freeze({ name: 'rear-wing-decal', patchIds: Object.freeze([31]), zone: 'rearWingFlap2Local', expectedHostShells: Object.freeze([]) })
]);
const LOGICAL_BY_PATCH = Array(32).fill(-1);
{
  const seenNames = new Set();
  if (LOGICAL_PATCH_GROUPS.length !== 18) {
    throw new Error(`Expected 18 LOGICAL_PATCH_GROUPS, got ${LOGICAL_PATCH_GROUPS.length}`);
  }
  LOGICAL_PATCH_GROUPS.forEach((group, logicalGroupId) => {
    if (seenNames.has(group.name)) throw new Error(`Duplicate logical patch group name: ${group.name}`);
    seenNames.add(group.name);
    if (!(group.zone in ZONE_IDS) && !(group.zone in SPECIAL_ZONE_IDS)) {
      throw new Error(`Invalid zone ${group.zone} for logical group ${group.name}`);
    }
    for (const patchId of group.patchIds) {
      if (!Number.isInteger(patchId) || patchId < 0 || patchId >= 32) {
        throw new Error(`Out-of-range patchId ${patchId} in ${group.name}`);
      }
      if (LOGICAL_BY_PATCH[patchId] !== -1) {
        throw new Error(`Duplicate patchId ${patchId} in ${group.name}`);
      }
      LOGICAL_BY_PATCH[patchId] = logicalGroupId;
    }
  });
  if (LOGICAL_BY_PATCH.some((id) => id < 0)) {
    throw new Error('LOGICAL_BY_PATCH has uncovered patch ids');
  }
}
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
    const yt = 0.5 * thickness * (2.969 * sqrtU - 1.26 * u - 3.516 * u * u + 2.843 * u * u * u - 1.015 * u * u * u * u);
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
    const { buildCarAssetSourceParts } = await import('./legacy-geometry/car-asset-source.mjs');
    sourceParts = buildCarAssetSourceParts();
  }
  const [carSource, coreSource] = await Promise.all([
    readFile(resolvePath(LEGACY_GEOMETRY_DIR, '20-car.js'), 'utf8'),
    readFile(resolvePath(LEGACY_GEOMETRY_DIR, '00-core.js'), 'utf8')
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
      rearFloorStays: rearStays ? (rearStays.userData.detailCount ?? 0) : 0,
      nosePitot: pitot ? (pitot.userData.detailCount ?? 1) : 0,
      sidepodLouvers: namedSidepodSlats + (sidepodExtra ? (sidepodExtra.userData.detailCount ?? 0) : 0),
      engineCoverLouvers: engineLouvers ? (engineLouvers.userData.detailCount ?? 0) : 0
    };
    const mergeGeometries = (geometries) => context.__api.mergeBufferGeometries(geometries, { disposeInputs: false });
    const patchCalls = [...context.__patchCalls];
    if (patchCalls.length !== 31 || !rearDecal) throw new Error(`Expected 31 projected patches and rear-wing-decal, got ${patchCalls.length}`);
    const coreShellNames = new Set(sourceParts.map((part) => part.name));
    const logicalDecals = LOGICAL_PATCH_GROUPS.slice(0, 17).map((group, logicalGroupId) => {
      const patches = patchCalls.filter((patch) => patch.logicalGroupId === logicalGroupId);
      if (patches.length !== group.patchIds.length || patches.some((patch, i) => patch.patchId !== group.patchIds[i])) {
        throw new Error(`Patch ids mismatch for ${group.name}`);
      }
      const hostSet = new Set();
      for (const patch of patches) {
        for (const target of patch.targets || []) {
          target.traverse((obj) => {
            if (obj.isMesh && coreShellNames.has(obj.name)) hostSet.add(obj.name);
          });
        }
      }
      const hostShells = [...hostSet].sort();
      const expectedHosts = [...group.expectedHostShells].sort();
      if (hostShells.length !== expectedHosts.length || hostShells.some((name, idx) => name !== expectedHosts[idx])) {
        throw new Error(`Host shell structural mismatch for ${group.name}: got [${hostShells.join(', ')}], expected [${expectedHosts.join(', ')}]`);
      }
      const geometry = mergeGeometries(patches.map((patch) => patch.geometry));
      const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color: DECAL_COLORS[logicalGroupId], side: THREE.DoubleSide }));
      mesh.name = group.name;
      mesh.userData = { isDecal: true, logicalGroupId, patchIds: patches.map((patch) => patch.patchId), zone: group.zone, hostShells };
      return { mesh, patches, logicalGroupId, zone: group.zone, hostShells };
    });
    rearDecal.userData.logicalGroupId = 17;
    rearDecal.userData.patchIds = [31];
    rearDecal.userData.zone = 'rearWingFlap2Local';
    rearDecal.userData.hostShells = [];
    logicalDecals.push({
      mesh: rearDecal,
      patches: [{ patchId: 31, logicalGroupId: 17, geometry: rearDecal.geometry }],
      logicalGroupId: 17,
      zone: 'rearWingFlap2Local',
      hostShells: []
    });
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

function rayIntersectsBox(ox, oy, oz, invDx, invDy, invDz, b) {
  let t1 = (b.minX - ox) * invDx;
  let t2 = (b.maxX - ox) * invDx;
  let tmin = t1 < t2 ? t1 : t2;
  let tmax = t1 < t2 ? t2 : t1;
  t1 = (b.minY - oy) * invDy;
  t2 = (b.maxY - oy) * invDy;
  const tymin = t1 < t2 ? t1 : t2;
  const tymax = t1 < t2 ? t2 : t1;
  if (tmin > tymax || tymin > tmax) return false;
  if (tymin > tmin) tmin = tymin;
  if (tymax < tmax) tmax = tymax;
  t1 = (b.minZ - oz) * invDz;
  t2 = (b.maxZ - oz) * invDz;
  const tzmin = t1 < t2 ? t1 : t2;
  const tzmax = t1 < t2 ? t2 : t1;
  if (tmin > tzmax || tzmin > tmax) return false;
  if (tzmax < tmax) tmax = tzmax;
  return tmax >= 0;
}

export function buildShellParityAccelerator(positions, indices, chunkCount = 16) {
  const bbox = computePositionsBbox(positions);
  const triCount = indices.length / 3;
  if (triCount === 0) return { bbox, chunks: [] };
  const triOrder = new Uint32Array(triCount);
  const triCenterX = new Float32Array(triCount);
  for (let t = 0; t < triCount; t += 1) {
    triOrder[t] = t;
    const ia = indices[t * 3] * 3, ib = indices[t * 3 + 1] * 3, ic = indices[t * 3 + 2] * 3;
    triCenterX[t] = (positions[ia] + positions[ib] + positions[ic]) / 3;
  }
  triOrder.sort((a, b) => triCenterX[a] - triCenterX[b]);
  const numChunks = Math.min(chunkCount, triCount);
  const chunkSize = Math.ceil(triCount / numChunks);
  const chunks = [];
  for (let c = 0; c < numChunks; c += 1) {
    const start = c * chunkSize;
    const end = Math.min(triCount, start + chunkSize);
    if (start >= end) break;
    const chunkIndices = new Uint32Array((end - start) * 3);
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let k = start; k < end; k += 1) {
      const t = triOrder[k];
      const dst = (k - start) * 3;
      for (let v = 0; v < 3; v += 1) {
        const idx = indices[t * 3 + v];
        chunkIndices[dst + v] = idx;
        const px = positions[idx * 3], py = positions[idx * 3 + 1], pz = positions[idx * 3 + 2];
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
        if (pz < minZ) minZ = pz;
        if (pz > maxZ) maxZ = pz;
      }
    }
    chunks.push({ bbox: { minX, minY, minZ, maxX, maxY, maxZ }, indices: chunkIndices });
  }
  return { bbox, positions, chunks };
}

export function checkPointInsideAcceleratedShell(px, py, pz, accel) {
  const b = accel.bbox;
  if (px < b.minX || px > b.maxX || py < b.minY || py > b.maxY || pz < b.minZ || pz > b.maxZ) return false;
  const positions = accel.positions;
  const chunks = accel.chunks;
  let insideVotes = 0;
  for (let r = 0; r < 3; r += 1) {
    const dir = PARITY_RAY_DIRS[r];
    const dx = dir[0], dy = dir[1], dz = dir[2];
    const invDx = 1 / dx, invDy = 1 / dy, invDz = 1 / dz;
    let hits = 0;
    for (let c = 0; c < chunks.length; c += 1) {
      const chunk = chunks[c];
      if (!rayIntersectsBox(px, py, pz, invDx, invDy, invDz, chunk.bbox)) continue;
      const indices = chunk.indices;
      for (let i = 0; i < indices.length; i += 3) {
        const ia = indices[i] * 3, ib = indices[i + 1] * 3, ic = indices[i + 2] * 3;
        const ax = positions[ia], ay = positions[ia + 1], az = positions[ia + 2];
        const e1x = positions[ib] - ax, e1y = positions[ib + 1] - ay, e1z = positions[ib + 2] - az;
        const e2x = positions[ic] - ax, e2y = positions[ic + 1] - ay, e2z = positions[ic + 2] - az;
        const hx = dy * e2z - dz * e2y;
        const hy = dz * e2x - dx * e2z;
        const hz = dx * e2y - dy * e2x;
        const a = e1x * hx + e1y * hy + e1z * hz;
        if (a > -1e-12 && a < 1e-12) continue;
        const f = 1 / a;
        const sx = px - ax, sy = py - ay, sz = pz - az;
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
    }
    if ((hits & 1) === 1) insideVotes += 1;
  }
  return insideVotes >= 2;
}

function matchVerticesByNearest(bakedPositions, refPositions, maxMatchMm = 0.5) {
  const count = bakedPositions.length / 3;
  const refCount = refPositions.length / 3;
  const matches = new Int32Array(count);
  let maxDist = 0;
  for (let i = 0; i < count; i += 1) {
    const bx = bakedPositions[i * 3], by = bakedPositions[i * 3 + 1], bz = bakedPositions[i * 3 + 2];
    let bestIdx = -1;
    let bestD2 = Infinity;
    for (let j = 0; j < refCount; j += 1) {
      const dx = bx - refPositions[j * 3];
      const dy = by - refPositions[j * 3 + 1];
      const dz = bz - refPositions[j * 3 + 2];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestIdx = j;
      }
    }
    matches[i] = bestIdx;
    maxDist = Math.max(maxDist, Math.sqrt(bestD2));
  }
  if (maxDist * 1000 > maxMatchMm) {
    throw new Error(`Baked REF vertex matching exceeded ${maxMatchMm} mm (${(maxDist * 1000).toFixed(3)} mm)`);
  }
  return matches;
}

function deformPositionsByZoneIds(positions, zones, dims, floorParams) {
  const out = new Float32Array(positions.length);
  const count = positions.length / 3;
  for (let i = 0; i < count; i += 1) {
    const zoneName = ZONE_NAMES[zones[i]];
    if (!zoneName) throw new RangeError(`Invalid static _ZONE_ID ${zones[i]} in matrix deformation`);
    const mapped = mapWithDerivatives(
      zoneName,
      { x: positions[i * 3], y: positions[i * 3 + 1], z: positions[i * 3 + 2] },
      dims,
      zoneName === 'bridge' ? floorParams : null
    );
    out[i * 3] = mapped.x;
    out[i * 3 + 1] = mapped.y;
    out[i * 3 + 2] = mapped.z;
  }
  return out;
}

function validateParameterResult(result) {
  const failures = [];
  const d = result.diagnostics;
  if (!(d.rearBodyGapMm === 0)) failures.push({ field: 'rearBodyGapMm', actual: d.rearBodyGapMm, expected: 0 });
  if (!(d.rearWingPylonOverlapMm === 0)) failures.push({ field: 'rearWingPylonOverlapMm', actual: d.rearWingPylonOverlapMm, expected: 0 });
  if (!(d.floorWheelPenetrations === 0)) failures.push({ field: 'floorWheelPenetrations', actual: d.floorWheelPenetrations, expected: 0 });
  if (!(d.floorStayMisses === 0)) failures.push({ field: 'floorStayMisses', actual: d.floorStayMisses, expected: 0 });
  if (!(d.bargeboardMaxAbsZ <= d.frontWingMaxAbsZ + 1e-4)) failures.push({ field: 'bargeboardMaxAbsZ', actual: d.bargeboardMaxAbsZ, expectedMax: d.frontWingMaxAbsZ + 1e-4 });
  if (!(result.decalRayMisses === 0)) failures.push({ field: 'decalRayMisses', actual: result.decalRayMisses, expected: 0 });
  if (!(result.buriedVertices === 0)) failures.push({ field: 'buriedVertices', actual: result.buriedVertices, expected: 0 });
  const expectedAttachments = { rearFloorStays: 2, nosePitot: 1, sidepodLouvers: 22, engineCoverLouvers: 20 };
  for (const [field, expected] of Object.entries(expectedAttachments)) {
    if (result.attachmentCounts[field] !== expected) failures.push({ field, actual: result.attachmentCounts[field], expected });
  }
  for (const [key, value] of Object.entries(d)) {
    if (typeof value === 'number' && !Number.isFinite(value)) failures.push({ field: key, actual: value, expected: 'finite' });
  }
  if (result.bakedGlb) {
    const b = result.bakedGlb;
    if (!(b.rearWingDecalMaxErrMm <= 0.5)) {
      failures.push({ field: 'rearWingDecalMaxErrMm', actual: b.rearWingDecalMaxErrMm, expectedMax: 0.5 });
    }
    if (!(b.rearFloorStaysMaxErrMm <= 0.5)) {
      failures.push({ field: 'rearFloorStaysMaxErrMm', actual: b.rearFloorStaysMaxErrMm, expectedMax: 0.5 });
    }
    if (!(b.quantizedDecalBuriedVertices === 0)) {
      failures.push({ field: 'quantizedDecalBuriedVertices', actual: b.quantizedDecalBuriedVertices, expected: 0 });
    }
    if (!(b.rearWingAnalyticRayMisses === 0)) {
      failures.push({ field: 'rearWingAnalyticRayMisses', actual: b.rearWingAnalyticRayMisses, expected: 0 });
    }
  }
  return failures;
}

export async function runParameterMatrix(options = {}) {
  const runtime = options.runtime || await createBodyworkRuntime(options.sourceParts);
  const specs = options.cases || defaultParameterCases();
  const steeringAnglesDeg = [0, 18, -18];
  const bakedGlb = options.bakedGlb || null;
  let rearWingMatches = null;
  let rearStaysMatches = null;
  let bakedShells = null;
  let bakedConformingDecals = null;
  let bakedRearWing = null;
  let bakedRearStays = null;
  if (bakedGlb) {
    const unmapped = bakedGlb.unmappedBuilt || runtime.build(REF_DIMS, { unmappedRef: true });
    const prims = bakedGlb.decodedPrimitives;
    bakedRearWing = prims.get('rear-wing-decal');
    bakedRearStays = prims.get('rear-floor-stays');
    if (!bakedRearWing || !bakedRearStays) {
      throw new Error('bakedGlb is missing rear-wing-decal or rear-floor-stays');
    }
    const unmappedRearWing = unmapped.bodywork.getObjectByName('rear-wing-decal').geometry.attributes.position.array;
    const unmappedRearStays = unmapped.bodywork.getObjectByName('rear-floor-stays').geometry.attributes.position.array;
    rearWingMatches = matchVerticesByNearest(bakedRearWing.positions, unmappedRearWing, 0.5);
    rearStaysMatches = matchVerticesByNearest(bakedRearStays.positions, unmappedRearStays, 0.5);
    bakedShells = [...prims.values()].filter((p) => p.primitiveRole === 'closedShell');
    bakedConformingDecals = [...prims.values()].filter((p) => p.primitiveRole === 'decalPatch' && p.name !== 'rear-wing-decal');
  }
  const failures = [];
  const maxima = {
    rearBodyGapMm: 0,
    rearWingPylonOverlapMm: 0,
    floorWheelPenetrations: 0,
    floorStayMisses: 0,
    bargeboardMaxAbsZ: 0,
    frontWingMaxAbsZ: 0,
    decalRayMisses: 0,
    rayMisses: 0,
    buriedVertices: 0,
    bargeboardFrontExcessM: 0,
    missingAttachments: 0,
    rearWingDecalMaxErrMm: 0,
    rearFloorStaysMaxErrMm: 0,
    quantizedDecalBuriedVertices: 0
  };
  const tmpVec = new THREE.Vector3();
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
    let bakedGlbResult = null;
    if (bakedGlb) {
      const floorParams = floorTransformParams(spec);
      // 1. rear-wing-decal local deformation + world transform vs buildBodywork(spec)
      const actualRwMesh = built.bodywork.getObjectByName('rear-wing-decal');
      const actualRwPos = actualRwMesh.geometry.attributes.position.array;
      const rwWorldMat = actualRwMesh.matrixWorld;
      const rwCount = bakedRearWing.positions.length / 3;
      const rwLocalDeformed = new Float32Array(bakedRearWing.positions.length);
      let rearWingDecalMaxErrMm = 0;
      for (let i = 0; i < rwCount; i += 1) {
        const px = bakedRearWing.positions[i * 3];
        const py = bakedRearWing.positions[i * 3 + 1];
        const pz = bakedRearWing.positions[i * 3 + 2];
        const local = deformRearWingFlapLocal([px, py, pz], spec);
        rwLocalDeformed[i * 3] = local.x;
        rwLocalDeformed[i * 3 + 1] = local.y;
        rwLocalDeformed[i * 3 + 2] = local.z;
        const world = deformRearWingFlapLocalToWorld([px, py, pz], spec, 0);
        const mIdx = rearWingMatches[i] * 3;
        tmpVec.set(actualRwPos[mIdx], actualRwPos[mIdx + 1], actualRwPos[mIdx + 2]).applyMatrix4(rwWorldMat);
        const errMm = Math.hypot(world.x - tmpVec.x, world.y - tmpVec.y, world.z - tmpVec.z) * 1000;
        if (errMm > rearWingDecalMaxErrMm) rearWingDecalMaxErrMm = errMm;
      }
      const rwAnalytic = analyzeRearWingDecalPositions(rwLocalDeformed, rearWingAnalyticSurface(spec), {
        residualToleranceM: 0.001
      });
      // 2. rear-floor-stays dual-anchor deformation vs buildBodywork(spec)
      const actualStayPos = built.bodywork.getObjectByName('rear-floor-stays').geometry.attributes.position.array;
      const stayDeformed = deformRearFloorStaysGeometry(bakedRearStays.positions, bakedRearStays.weights, spec, bakedRearStays.dualZone);
      const stayCount = bakedRearStays.positions.length / 3;
      let rearFloorStaysMaxErrMm = 0;
      for (let i = 0; i < stayCount; i += 1) {
        const mIdx = rearStaysMatches[i] * 3;
        const errMm = Math.hypot(
          stayDeformed[i * 3] - actualStayPos[mIdx],
          stayDeformed[i * 3 + 1] - actualStayPos[mIdx + 1],
          stayDeformed[i * 3 + 2] - actualStayPos[mIdx + 2]
        ) * 1000;
        if (errMm > rearFloorStaysMaxErrMm) rearFloorStaysMaxErrMm = errMm;
      }
      // 3. All 17 conforming quantized decals vs deformed quantized host shells (3-ray parity) + rear-wing analytic
      const deformedShellAccels = new Map();
      for (const shell of bakedShells) {
        const defPos = deformPositionsByZoneIds(shell.positions, shell.zones, spec, floorParams);
        deformedShellAccels.set(shell.name, buildShellParityAccelerator(defPos, shell.indices));
      }
      let quantizedDecalBuriedVertices = rwAnalytic.buriedVertices;
      for (const decal of bakedConformingDecals) {
        const defPos = deformPositionsByZoneIds(decal.positions, decal.zones, spec, floorParams);
        const hostAccels = decal.hostShells.map((hostName) => deformedShellAccels.get(hostName)).filter(Boolean);
        for (let i = 0; i < defPos.length; i += 3) {
          const px = defPos[i], py = defPos[i + 1], pz = defPos[i + 2];
          for (let h = 0; h < hostAccels.length; h += 1) {
            if (checkPointInsideAcceleratedShell(px, py, pz, hostAccels[h])) {
              quantizedDecalBuriedVertices += 1;
              break;
            }
          }
        }
      }
      bakedGlbResult = {
        rearWingDecalMaxErrMm,
        rearFloorStaysMaxErrMm,
        quantizedDecalBuriedVertices,
        rearWingAnalyticRayMisses: rwAnalytic.rayMisses
      };
    }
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
      ...(bakedGlbResult ? { bakedGlb: bakedGlbResult } : {}),
      failures: []
    };
    result.failures = validateParameterResult(result);
    for (const failure of result.failures) failures.push({ caseIndex: index, ...failure });
    maxima.rearBodyGapMm = Math.max(maxima.rearBodyGapMm, built.diagnostics.rearBodyGapMm);
    maxima.rearWingPylonOverlapMm = Math.max(maxima.rearWingPylonOverlapMm, built.diagnostics.rearWingPylonOverlapMm);
    maxima.floorWheelPenetrations = Math.max(maxima.floorWheelPenetrations, built.diagnostics.floorWheelPenetrations);
    maxima.floorStayMisses = Math.max(maxima.floorStayMisses, built.diagnostics.floorStayMisses);
    maxima.bargeboardMaxAbsZ = Math.max(maxima.bargeboardMaxAbsZ, built.diagnostics.bargeboardMaxAbsZ);
    maxima.frontWingMaxAbsZ = Math.max(maxima.frontWingMaxAbsZ, built.diagnostics.frontWingMaxAbsZ);
    maxima.decalRayMisses = Math.max(maxima.decalRayMisses, decalRayMisses);
    maxima.rayMisses = Math.max(maxima.rayMisses, decalRayMisses);
    maxima.buriedVertices = Math.max(maxima.buriedVertices, buriedVertices);
    maxima.bargeboardFrontExcessM = Math.max(maxima.bargeboardFrontExcessM, Math.max(0, built.diagnostics.bargeboardMaxAbsZ - built.diagnostics.frontWingMaxAbsZ));
    maxima.missingAttachments = Math.max(maxima.missingAttachments, missingAttachments);
    if (bakedGlbResult) {
      maxima.rearWingDecalMaxErrMm = Math.max(maxima.rearWingDecalMaxErrMm, bakedGlbResult.rearWingDecalMaxErrMm);
      maxima.rearFloorStaysMaxErrMm = Math.max(maxima.rearFloorStaysMaxErrMm, bakedGlbResult.rearFloorStaysMaxErrMm);
      maxima.quantizedDecalBuriedVertices = Math.max(maxima.quantizedDecalBuriedVertices, bakedGlbResult.quantizedDecalBuriedVertices);
    }
    if (typeof options.onCase === 'function') options.onCase(result);
  }
  const matrix = { cases: specs.length, steeringAnglesDeg, bakedGlbVerified: Boolean(bakedGlb), failures, maxima };
  if (options.assert !== false && failures.length > 0) {
    const error = new Error(`Parameter matrix failed in ${failures.length} checks across ${specs.length} cases`);
    error.parameterMatrix = matrix;
    throw error;
  }
  return matrix;
}

export { ZONE_NAMES };
