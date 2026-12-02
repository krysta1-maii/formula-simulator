import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Document, NodeIO } from '@gltf-transform/core';
import { EXTMeshoptCompression, KHRMeshQuantization } from '@gltf-transform/extensions';
import { dequantize, quantize, reorder, tangents, unweld, weld } from '@gltf-transform/functions';
import { generateTangents } from 'mikktspace';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import * as THREE from 'three';
import { buildCarAssetSourceParts } from './legacy-geometry/car-asset-source.mjs';
import { benchmarkMeshopt } from './binary.mjs';
import {
  MAX_GLB_BYTES,
  MAX_GLB_GZIP_BYTES,
  gzip9,
  sha256
} from './common.mjs';
import {
  LOGICAL_PATCH_GROUPS,
  REAR_WING_FLAP2_META,
  REF_DIMS,
  SPECIAL_ZONE_IDS,
  ZONE_IDS,
  analyzeRearWingDecalPositions,
  buildRearFloorStaysDualZoneMeta,
  buildShellParityAccelerator,
  checkPointInsideAcceleratedShell,
  computeRearFloorStayWeights,
  createBodyworkRuntime,
  mapFloorPoint,
  runParameterMatrix,
  splitTriplanarUV
} from './deformation.mjs';
import { getAtlasBinding } from './raster.mjs';
import { srgbHexToLinearRgba } from './srgb-lut.mjs';

const ASSET_NAME = 'fs01-2026-car';
const FILE_NAME = ASSET_NAME + '.glb';
const REQUIRED_ATTRIBUTES = ['POSITION', 'NORMAL', 'TEXCOORD_0', 'TANGENT', '_ZONE_ID'];
export const CROSS_AXIS_UV_TOLERANCE = 0.003;
export const MAX_TANGENT_NORMAL_DOT = 0.05;

const CORE_COLORS = {
  paint: [0.82, 0.86, 0.88, 1],
  paintDeep: [0.018, 0.032, 0.065, 1],
  carbon: [0.025, 0.032, 0.042, 1],
  carbonWing: [0.025, 0.032, 0.042, 1],
  carbonMatte: [0.025, 0.032, 0.042, 1],
  darkMetal: [0.08, 0.095, 0.12, 1]
};

const DECAL_ATLAS_REGIONS = Object.freeze({
  'nose-decal-26': 'number-nose-26',
  'sidepod-decal': 'sidepod-26',
  'rear-wing-decal': 'rear-wing-flap-26',
  'fw-endplate-decal': 'fw-ep-26',
  'rw-endplate-decal': 'rw-ep-26',
  'fin-decal-26': 'fin-number-26',
  'fia-marshal-badges': 'marshal-badges-26'
});

const LOUVER_DEFORMATION_APPROXIMATION = Object.freeze({
  mode: 'bodyRearBridge-continuous',
  maxDeviationMm: 6.83,
  boundMm: 7.0,
  note: 'Continuous bodyRearBridge deformation deviates <= 6.83 mm from per-slat rigid placement at L=3.90 m (accepted <= 7.0 mm stretch boundary).'
});

function resolveZoneId(zone) {
  if (zone in ZONE_IDS) return ZONE_IDS[zone];
  if (zone === 'dual:bridge+bodyRearBridge') return SPECIAL_ZONE_IDS.dualAnchorStay;
  if (zone in SPECIAL_ZONE_IDS) return SPECIAL_ZONE_IDS[zone];
  throw new Error(`Unknown deformation zone: ${zone}`);
}

function signedVolume(mesh) {
  const p = mesh.positions;
  const indices = mesh.indices;
  let volume6 = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3;
    volume6 += p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1])
      + p[a + 1] * (p[b + 2] * p[c] - p[b] * p[c + 2])
      + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c]);
  }
  return volume6 / 6;
}

export function analyzeClosedShell(mesh) {
  const p = mesh.positions;
  const indices = mesh.indices;
  const edges = new Map();
  let degenerateTriangles = 0;
  const vertexKey = (index) => `${Math.round(p[index * 3] * 1e5)},${Math.round(p[index * 3 + 1] * 1e5)},${Math.round(p[index * 3 + 2] * 1e5)}`;
  for (let i = 0; i < indices.length; i += 3) {
    const tri = [indices[i], indices[i + 1], indices[i + 2]];
    const a = tri[0] * 3, b = tri[1] * 3, c = tri[2] * 3;
    const abx = p[b] - p[a], aby = p[b + 1] - p[a + 1], abz = p[b + 2] - p[a + 2];
    const acx = p[c] - p[a], acy = p[c + 1] - p[a + 1], acz = p[c + 2] - p[a + 2];
    const nx = aby * acz - abz * acy, ny = abz * acx - abx * acz, nz = abx * acy - aby * acx;
    if (Math.hypot(nx, ny, nz) <= 1e-14) degenerateTriangles++;
    for (let e = 0; e < 3; e++) {
      const from = vertexKey(tri[e]);
      const to = vertexKey(tri[(e + 1) % 3]);
      if (from === to) continue;
      const key = from < to ? from + '|' + to : to + '|' + from;
      const direction = from < to ? 1 : -1;
      const edge = edges.get(key) || { forward: 0, reverse: 0 };
      if (direction > 0) edge.forward++;
      else edge.reverse++;
      edges.set(key, edge);
    }
  }
  let boundaryEdges = 0;
  let nonManifoldEdges = 0;
  let inconsistentWindingEdges = 0;
  for (const edge of edges.values()) {
    const total = edge.forward + edge.reverse;
    if (total !== 2) {
      if (total === 1) boundaryEdges++;
      else nonManifoldEdges++;
    }
    if (edge.forward !== 1 || edge.reverse !== 1) inconsistentWindingEdges++;
  }
  const volume = signedVolume(mesh);
  return {
    vertexCount: p.length / 3,
    triangleCount: indices.length / 3,
    edgeCount: edges.size,
    boundaryEdges,
    nonManifoldEdges,
    inconsistentWindingEdges,
    degenerateTriangles,
    signedVolume: volume,
    watertight: boundaryEdges === 0 && nonManifoldEdges === 0 && inconsistentWindingEdges === 0,
    positiveVolume: volume > 0
  };
}

function buildSourceStats(sourceParts) {
  if (!Array.isArray(sourceParts.closedShells) || sourceParts.closedShells.length !== 36) {
    throw new Error(`Expected 36 independent closed source shells, got ${sourceParts.closedShells?.length}`);
  }
  const shells = sourceParts.closedShells.map((shell) => ({ label: shell.label, ...analyzeClosedShell(shell.mesh) }));
  const failures = shells.filter((shell) => !shell.watertight || !shell.positiveVolume || shell.degenerateTriangles !== 0);
  if (failures.length) throw new Error('Closed source shell validation failed: ' + failures.map((shell) => shell.label).join(', '));
  const parts = sourceParts.map((part) => ({
    name: part.name,
    zone: part.zone,
    zoneId: ZONE_IDS[part.zone],
    sourceVertexCount: part.mesh.positions.length / 3,
    sourceTriangleCount: part.mesh.indices.length / 3,
    creaseVertexCount: part.split.positions.length / 3,
    signedVolume: signedVolume(part.mesh)
  }));
  const floorCutRef = REF_DIMS.xR + 0.355;
  const floorCutOut = mapFloorPoint(floorCutRef, 0, REF_DIMS).x;
  return {
    closedShellCount: shells.length,
    allWatertight: shells.every((shell) => shell.watertight),
    allPositiveVolume: shells.every((shell) => shell.positiveVolume),
    shells,
    parts,
    sourceVertexCount: parts.reduce((sum, part) => sum + part.sourceVertexCount, 0),
    sourceTriangleCount: parts.reduce((sum, part) => sum + part.sourceTriangleCount, 0),
    creaseVertexCount: parts.reduce((sum, part) => sum + part.creaseVertexCount, 0),
    referenceCoordinateSpace: 'unmapped-ref-source',
    positionDequantization: {
      extension: 'KHR_mesh_quantization',
      requiredPreStep: true,
      quantizePositionBits: 13,
      rule: 'Multiply quantized INT16 POSITION by node.getMatrix() (node translation + scale) to recover metric coordinates before executing 7-zone, dual-anchor, or active-flap deformation.'
    },
    uvQuantizationByRole: {
      closedShell: {
        offset: [-8, -8],
        scale: [16, 16],
        formula: 'originalUV = storedUV * scale + offset',
        uvTopDown: false
      },
      decalPatch: {
        offset: [0, 0],
        scale: [1, 1],
        formula: 'uv (glTF top-down, exported with V = 1 - v); atlasUV = uv * uvSize + uvTopLeft',
        uvTopDown: true
      },
      detailMesh: {
        mode: 'per-node-aabb',
        formula: 'originalUV = storedUV * node.uvQuantization.scale + node.uvQuantization.offset (read per-node from manifest)',
        uvTopDown: false
      }
    },
    deformTangentReference: 'packages/asset-pipeline/src/deformation.mjs#deformTangent',
    floorRefMapping: {
      xCutRef: floorCutRef,
      xCutOut: floorCutOut,
      nonIdentity: Math.abs(floorCutOut - floorCutRef) > 1e-9
    },
    frontEndplateCoverage: {
      originalYMax: 0.360,
      bakedYMax: 0.358,
      correctionM: -0.002,
      baselinePreserved: true,
      reason: 'Avoid the unhit rear-upper corner at x=xF+0.630 during offline GLB bake without mutating the frozen v0.8.0 legacy-geometry/20-car.js snapshot.'
    }
  };
}

function geometryFromArrays(arrays) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(arrays.positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(arrays.normals, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(arrays.uvs, 2));
  geometry.setIndex(new THREE.BufferAttribute(arrays.indices, 1));
  return geometry;
}

function applyLocalMatrix(geometry, object) {
  const clone = geometry.clone();
  object.updateMatrix();
  clone.applyMatrix4(object.matrix);
  return clone;
}

/** Assign planar UVs to degenerate constant-UV end-cap triangles so MikkTSpace produces orthogonal tangents (R2-F19). */
function fixDegenerateCapUVs(geometry) {
  const clone = geometry.clone();
  const pos = clone.attributes.position;
  const uv = clone.attributes.uv;
  const index = clone.index;
  if (!pos || !uv || !index) return clone;
  const uvArr = new Float32Array(uv.array);
  const posArr = pos.array;
  const idx = index.array;
  const count = pos.count;
  const usedInGoodUvTri = new Uint8Array(count);
  const degenerateTris = [];
  for (let i = 0; i < idx.length; i += 3) {
    const ia = idx[i], ib = idx[i + 1], ic = idx[i + 2];
    const du1 = uvArr[ib * 2] - uvArr[ia * 2], dv1 = uvArr[ib * 2 + 1] - uvArr[ia * 2 + 1];
    const du2 = uvArr[ic * 2] - uvArr[ia * 2], dv2 = uvArr[ic * 2 + 1] - uvArr[ia * 2 + 1];
    const uvArea = Math.abs(du1 * dv2 - dv1 * du2);
    if (uvArea <= 1e-10) {
      degenerateTris.push(ia, ib, ic);
    } else {
      usedInGoodUvTri[ia] = 1;
      usedInGoodUvTri[ib] = 1;
      usedInGoodUvTri[ic] = 1;
    }
  }
  for (let t = 0; t < degenerateTris.length; t += 3) {
    const ia = degenerateTris[t], ib = degenerateTris[t + 1], ic = degenerateTris[t + 2];
    const ax = posArr[ia * 3], ay = posArr[ia * 3 + 1], az = posArr[ia * 3 + 2];
    const e1x = posArr[ib * 3] - ax, e1y = posArr[ib * 3 + 1] - ay, e1z = posArr[ib * 3 + 2] - az;
    const e2x = posArr[ic * 3] - ax, e2y = posArr[ic * 3 + 1] - ay, e2z = posArr[ic * 3 + 2] - az;
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const nLen = Math.hypot(nx, ny, nz);
    if (!(nLen > 1e-12)) continue;
    nx /= nLen; ny /= nLen; nz /= nLen;
    const refX = Math.abs(ny) < 0.9 ? 0 : 1;
    const refY = Math.abs(ny) < 0.9 ? 1 : 0;
    const refZ = 0;
    let ux = refY * nz - refZ * ny;
    let uy = refZ * nx - refX * nz;
    let uz = refX * ny - refY * nx;
    const uLen = Math.hypot(ux, uy, uz) || 1;
    ux /= uLen; uy /= uLen; uz /= uLen;
    const vx = ny * uz - nz * uy;
    const vy = nz * ux - nx * uz;
    const vz = nx * uy - ny * ux;
    for (const vIdx of [ia, ib, ic]) {
      if (usedInGoodUvTri[vIdx]) continue;
      const px = posArr[vIdx * 3], py = posArr[vIdx * 3 + 1], pz = posArr[vIdx * 3 + 2];
      uvArr[vIdx * 2] = (px * ux + py * uy + pz * uz) * 8;
      uvArr[vIdx * 2 + 1] = (px * vx + py * vy + pz * vz) * 8;
    }
  }
  clone.setAttribute('uv', new THREE.BufferAttribute(uvArr, 2));
  return clone;
}

/** Orthogonalize all primitive tangents against vertex normals via Gram-Schmidt before quantization (R2-F19). */
function orthogonalizeDocumentTangents(doc) {
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const primitive of mesh.listPrimitives()) {
      const normalAttr = primitive.getAttribute('NORMAL');
      const tangentAttr = primitive.getAttribute('TANGENT');
      if (!normalAttr || !tangentAttr) continue;
      const count = normalAttr.getCount();
      const n = [0, 0, 0];
      const t = [0, 0, 0, 1];
      for (let i = 0; i < count; i += 1) {
        normalAttr.getElement(i, n);
        tangentAttr.getElement(i, t);
        const nLen = Math.hypot(n[0], n[1], n[2]) || 1;
        const nx = n[0] / nLen, ny = n[1] / nLen, nz = n[2] / nLen;
        const dot = nx * t[0] + ny * t[1] + nz * t[2];
        let ox = t[0] - dot * nx;
        let oy = t[1] - dot * ny;
        let oz = t[2] - dot * nz;
        let oLen = Math.hypot(ox, oy, oz);
        if (!(oLen > 1e-4)) {
          const rx = Math.abs(ny) < 0.9 ? 0 : 1;
          const ry = Math.abs(ny) < 0.9 ? 1 : 0;
          const rz = 0;
          ox = ry * nz - rz * ny;
          oy = rz * nx - rx * nz;
          oz = rx * ny - ry * nx;
          oLen = Math.hypot(ox, oy, oz) || 1;
        }
        const w = Number.isFinite(t[3]) && t[3] < 0 ? -1 : 1;
        tangentAttr.setElement(i, [ox / oLen, oy / oLen, oz / oLen, w]);
      }
    }
  }
}

/** Simulate 13-bit mesh-volume quantization matching @gltf-transform/functions quantizePosition=13. */
function quantizeMeshPositions13(positions) {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i], y = positions[i + 1], z = positions[i + 2];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const halfSpan = Math.max(maxX - minX, maxY - minY, maxZ - minZ) * 0.5 || 1;
  // 13-bit signed range: [-4095, 4095] (2^(13-1) - 1 = 4095)
  const qMax = (1 << 12) - 1;
  const out = new Float32Array(positions.length);
  for (let i = 0; i < positions.length; i += 3) {
    const qx = Math.round(((positions[i] - cx) / halfSpan) * qMax) / qMax;
    const qy = Math.round(((positions[i + 1] - cy) / halfSpan) * qMax) / qMax;
    const qz = Math.round(((positions[i + 2] - cz) / halfSpan) * qMax) / qMax;
    out[i] = cx + qx * halfSpan;
    out[i + 1] = cy + qy * halfSpan;
    out[i + 2] = cz + qz * halfSpan;
  }
  return out;
}

/**
 * Ensure conforming decal vertices stay strictly clear of 13-bit quantized host shells (R2-F11).
 * Steep ridges such as shark-fin-trim (offset only along +Y) can be swallowed by quantized side walls;
 * lifting affected vertices outward along the quantized host surface normal + decal normal removes all burial.
 */
function ensureDecalClearsQuantizedHosts(name, geometry, hostShellNames, quantizedHostMeshes, offsetM = 0.0032) {
  if (!hostShellNames || hostShellNames.length === 0) return geometry;
  const hostEntries = hostShellNames.map((hostName) => quantizedHostMeshes.get(hostName)).filter(Boolean);
  if (hostEntries.length === 0) return geometry;
  const posAttr = geometry.attributes.position;
  const nrmAttr = geometry.attributes.normal;
  const pos = new Float32Array(posAttr.array);
  const count = posAttr.count;
  const ray = new THREE.Raycaster();
  const origin = new THREE.Vector3();
  const dir = new THREE.Vector3();
  const hitNormal = new THREE.Vector3();
  let adjusted = 0;
  for (let i = 0; i < count; i += 1) {
    let px = pos[i * 3], py = pos[i * 3 + 1], pz = pos[i * 3 + 2];
    const isBuried = () => hostEntries.some((entry) => checkPointInsideAcceleratedShell(px, py, pz, entry.accel));
    if (!isBuried()) continue;
    // Try re-projecting onto the quantized host shell along the vertex's outward normal or +Y (for shark-fin-trim)
    const nx = nrmAttr ? nrmAttr.getX(i) : 0;
    const ny = nrmAttr ? nrmAttr.getY(i) : 1;
    const nz = nrmAttr ? nrmAttr.getZ(i) : 0;
    const nLen = Math.hypot(nx, ny, nz) || 1;
    let outX = nx / nLen, outY = ny / nLen, outZ = nz / nLen;
    // For shark-fin-trim ridge edges, include explicit lateral sign(z) outward push along the fin flank
    if (name === 'shark-fin-trim' && Math.abs(pz) > 1e-4) {
      const sideSign = pz > 0 ? 1 : -1;
      const bx = outX * 0.15;
      const by = Math.max(0.45, outY);
      const bz = sideSign * 0.85;
      const bLen = Math.hypot(bx, by, bz) || 1;
      outX = bx / bLen; outY = by / bLen; outZ = bz / bLen;
    }
    // Cast inward from a point well outside along outDir to find exact quantized host surface
    origin.set(px + outX * 0.08, py + outY * 0.08, pz + outZ * 0.08);
    dir.set(-outX, -outY, -outZ);
    ray.set(origin, dir);
    let bestHit = null;
    for (const entry of hostEntries) {
      const hits = ray.intersectObject(entry.mesh, false);
      if (hits.length > 0 && (!bestHit || hits[0].distance < bestHit.distance)) {
        bestHit = hits[0];
      }
    }
    const targetOffset = Math.max(offsetM || 0.0032, 0.0032);
    if (bestHit) {
      if (bestHit.face && bestHit.face.normal) {
        hitNormal.copy(bestHit.face.normal).normalize();
        if (hitNormal.x * outX + hitNormal.y * outY + hitNormal.z * outZ < 0) hitNormal.negate();
        const mx = hitNormal.x * 0.65 + outX * 0.35;
        const my = hitNormal.y * 0.65 + outY * 0.35;
        const mz = hitNormal.z * 0.65 + outZ * 0.35;
        const mLen = Math.hypot(mx, my, mz) || 1;
        px = bestHit.point.x + (mx / mLen) * targetOffset;
        py = bestHit.point.y + (my / mLen) * targetOffset;
        pz = bestHit.point.z + (mz / mLen) * targetOffset;
      } else {
        px = bestHit.point.x + outX * targetOffset;
        py = bestHit.point.y + outY * targetOffset;
        pz = bestHit.point.z + outZ * targetOffset;
      }
    }
    // Safety nudge if still inside after quantization margin
    for (let step = 0; step < 8 && isBuried(); step += 1) {
      px += outX * 0.001;
      py += outY * 0.001;
      pz += outZ * 0.001;
    }
    pos[i * 3] = px;
    pos[i * 3 + 1] = py;
    pos[i * 3 + 2] = pz;
    adjusted += 1;
  }
  if (adjusted === 0) return geometry;
  const clone = geometry.clone();
  clone.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  clone.computeVertexNormals();
  clone.userData = { ...geometry.userData, quantizedClearanceAdjustedVertices: adjusted };
  return clone;
}

function extractDetailMeshes(built) {
  const { bodywork } = built;
  const rearStays = bodywork.getObjectByName('rear-floor-stays');
  const pitot = bodywork.getObjectByName('nose-pitot');
  const sidepodOdd = bodywork.getObjectByName('sidepod-louvers-extra');
  const engine = bodywork.getObjectByName('engine-cover-louvers');
  if (!rearStays || !pitot || !sidepodOdd || !engine) throw new Error('Missing actual attachment meshes');
  const sidepodMeshes = [];
  bodywork.traverse((object) => {
    if (object.isMesh && /^sidepod-louvre-(left|right)-\d+$/.test(object.name)) sidepodMeshes.push(object);
  });
  if (sidepodMeshes.length !== 12) throw new Error(`Expected 12 individually anchored sidepod slats, got ${sidepodMeshes.length}`);
  const sidepodGeometry = built.mergeGeometries([
    ...sidepodMeshes.map((mesh) => applyLocalMatrix(mesh.geometry, mesh)),
    sidepodOdd.geometry
  ]);
  const stayCount = rearStays.userData.detailCount;
  const pitotCount = pitot.userData.detailCount;
  const sidepodExtraCount = sidepodOdd.userData.detailCount;
  const sidepodCount = sidepodMeshes.length + sidepodExtraCount;
  const engineCount = engine.userData.detailCount;
  if (stayCount !== 2 || pitotCount !== 1 || sidepodCount !== 22 || engineCount !== 20) {
    throw new Error(`Attachment count mismatch: stays=${stayCount}, pitot=${pitotCount}, sidepod=${sidepodCount}, engine=${engineCount}`);
  }
  const stayAnchors = rearStays.userData.stayAnchors;
  if (!Array.isArray(stayAnchors) || stayAnchors.length !== 2) {
    throw new Error('rear-floor-stays is missing explicit stayAnchors metadata');
  }
  const absZ0 = Math.abs(stayAnchors[0].stayB[2]);
  const absZ1 = Math.abs(stayAnchors[1].stayB[2]);
  if (Math.abs(absZ0 - absZ1) > 1e-6) {
    throw new Error(`Asymmetric rear-floor-stays stayB Z anchors: ${absZ0} vs ${absZ1}`);
  }
  const dualZone = buildRearFloorStaysDualZoneMeta(absZ0);
  const stayGeometry = fixDegenerateCapUVs(rearStays.geometry);
  const stayWeights = computeRearFloorStayWeights(stayGeometry.attributes.position.array, dualZone);
  return [
    {
      name: 'rear-floor-stays',
      geometry: stayGeometry,
      zone: 'dual:bridge+bodyRearBridge',
      deformationMode: 'dual-anchor-sweep',
      dualZone,
      zoneWeights: stayWeights,
      detailCount: stayCount,
      color: 0x343b44
    },
    {
      name: 'nose-pitot',
      geometry: fixDegenerateCapUVs(pitot.geometry),
      zone: 'bodyRearBridge',
      deformationMode: 'zone',
      detailCount: pitotCount,
      color: 0x9ca7b3
    },
    {
      name: 'sidepod-louvers',
      geometry: fixDegenerateCapUVs(sidepodGeometry),
      zone: 'bodyRearBridge',
      deformationMode: 'zone',
      deformationApproximation: LOUVER_DEFORMATION_APPROXIMATION,
      detailCount: sidepodCount,
      color: 0x101a2c
    },
    {
      name: 'engine-cover-louvers',
      geometry: fixDegenerateCapUVs(engine.geometry),
      zone: 'bodyRearBridge',
      deformationMode: 'zone',
      deformationApproximation: LOUVER_DEFORMATION_APPROXIMATION,
      detailCount: engineCount,
      color: 0x101a2c
    }
  ];
}

function materialFor(doc, cache, name, color, { doubleSided = false, alphaMode = 'OPAQUE' } = {}) {
  const key = `${name}:${alphaMode}:${doubleSided ? 'ds' : 'ss'}`;
  if (cache.has(key)) return cache.get(key);
  let rgba;
  if (Array.isArray(color)) rgba = color;
  else {
    rgba = srgbHexToLinearRgba(color);
  }
  const material = doc.createMaterial().setName(name)
    .setBaseColorFactor(rgba)
    .setMetallicFactor(name.includes('Metal') || name.includes('pitot') ? 0.75 : 0.15)
    .setRoughnessFactor(name.includes('decal') ? 0.42 : 0.55)
    .setDoubleSided(doubleSided)
    .setAlphaMode(alphaMode);
  cache.set(key, material);
  return material;
}

function addPrimitive(doc, parent, materialCache, input) {
  const { name, geometry, zone, primitiveRole } = input;
  const position = geometry.attributes.position;
  const normal = geometry.attributes.normal;
  const uv = geometry.attributes.uv;
  if (!position || !normal || !uv) throw new Error(`Missing source attributes for ${name}`);
  const count = position.count;
  const zoneId = resolveZoneId(zone);
  const zoneArray = new Uint8Array(count);
  zoneArray.fill(zoneId);
  const uvArray = new Float32Array(uv.array);
  let uvQuantization = input.uvQuantization || { offset: [0, 0], scale: [1, 1] };
  if (primitiveRole === 'decalPatch') {
    // R2-F03: Convert bottom-up Three.js CanvasTexture UVs to glTF top-down V = 1 - v.
    for (let i = 0; i < uvArray.length; i += 2) {
      const u = uvArray[i];
      const v = uvArray[i + 1];
      if (!Number.isFinite(u) || !Number.isFinite(v) || u < -1e-5 || u > 1 + 1e-5 || v < -1e-5 || v > 1 + 1e-5) {
        throw new RangeError(`${name} decalPatch UV out of [0, 1] bounds: [${u}, ${v}]`);
      }
      uvArray[i] = Math.min(1, Math.max(0, u));
      uvArray[i + 1] = Math.min(1, Math.max(0, 1 - v));
    }
    uvQuantization = { offset: [0, 0], scale: [1, 1] };
  } else if (!input.uvQuantization) {
    let minU = Infinity, minV = Infinity, maxU = -Infinity, maxV = -Infinity;
    for (let i = 0; i < uvArray.length; i += 2) {
      minU = Math.min(minU, uvArray[i]); maxU = Math.max(maxU, uvArray[i]);
      minV = Math.min(minV, uvArray[i + 1]); maxV = Math.max(maxV, uvArray[i + 1]);
    }
    if (minU < 0 || minV < 0 || maxU > 1 || maxV > 1) {
      const scaleU = Math.max(1e-9, maxU - minU), scaleV = Math.max(1e-9, maxV - minV);
      for (let i = 0; i < uvArray.length; i += 2) {
        uvArray[i] = (uvArray[i] - minU) / scaleU;
        uvArray[i + 1] = (uvArray[i + 1] - minV) / scaleV;
      }
      uvQuantization = { offset: [minU, minV], scale: [scaleU, scaleV] };
    }
  }
  // R2-F21: Assert [0, 1] bounds on all normalized UV inputs before quantization
  for (let i = 0; i < uvArray.length; i += 1) {
    const val = uvArray[i];
    if (!Number.isFinite(val) || val < -1e-6 || val > 1 + 1e-6) {
      throw new RangeError(`${name} UV component out of reversible [0, 1] range: ${val}`);
    }
  }
  const buffer = doc.getRoot().listBuffers()[0] || doc.createBuffer();
  const makeAccessor = (type, array) => doc.createAccessor().setType(type).setArray(array).setBuffer(buffer);
  const indexSource = geometry.index ? geometry.index.array : Uint32Array.from({ length: count }, (_, i) => i);
  const indices = count <= 65535 ? new Uint16Array(indexSource) : new Uint32Array(indexSource);
  const isTextDecal = primitiveRole === 'decalPatch' && Boolean(input.atlasBinding);
  const alphaMode = isTextDecal ? 'BLEND' : 'OPAQUE';
  const parentNode = input.parentNode || parent.getName() || 'bodywork';
  const metadata = {
    name,
    nodeName: name,
    parentNode,
    primitiveRole,
    zone,
    zoneId,
    deformationMode: input.deformationMode || 'zone',
    rayMisses: input.rayMisses || 0,
    buriedVertices: input.buriedVertices || 0,
    offsetM: input.offsetM ?? null,
    minClearanceM: input.minClearanceM ?? null,
    localPivot: input.localPivot || [0, 0, 0],
    coordinateSpace: input.coordinateSpace || 'unmapped-ref-source',
    uvQuantization
  };
  if (primitiveRole === 'decalPatch') {
    metadata.atlasBinding = input.atlasBinding ?? null;
    metadata.uvTopDown = true;
    metadata.hostShells = [...(input.hostShells || [])];
    if (input.clearanceHost) metadata.clearanceHost = input.clearanceHost;
    metadata.renderHints = isTextDecal
      ? {
        alphaMode: 'BLEND',
        blendMode: 'straight-alpha',
        premultipliedAlpha: false,
        blendFactors: ['SRC_ALPHA', 'ONE_MINUS_SRC_ALPHA'],
        depthWrite: false,
        polygonOffset: { factor: -1, units: -1 }
      }
      : {
        alphaMode: 'OPAQUE',
        blendMode: 'opaque',
        premultipliedAlpha: false,
        depthWrite: true,
        polygonOffset: { factor: -1, units: -1 }
      };
  }
  for (const key of [
    'analyticSurface',
    'analyticSampleCount',
    'analyticMaxVerticalOffsetErrorM',
    'analyticReadbackToleranceM',
    'clearanceMethod',
    'activePivot',
    'dualZone',
    'deformationApproximation'
  ]) {
    if (input[key] !== undefined) metadata[key] = input[key];
  }
  if (input.logicalGroupId != null) metadata.logicalGroupId = String(input.logicalGroupId);
  if (input.patchIds) metadata.patchIds = [...input.patchIds];
  if (input.detailCount != null) metadata.detailCount = input.detailCount;
  const primitive = doc.createPrimitive()
    .setName(name)
    .setAttribute('POSITION', makeAccessor('VEC3', new Float32Array(position.array)))
    .setAttribute('NORMAL', makeAccessor('VEC3', new Float32Array(normal.array)))
    .setAttribute('TEXCOORD_0', makeAccessor('VEC2', uvArray))
    .setAttribute('_ZONE_ID', makeAccessor('SCALAR', zoneArray))
    .setIndices(makeAccessor('SCALAR', indices))
    .setMaterial(materialFor(doc, materialCache, input.materialName || name, input.color ?? CORE_COLORS.paintDeep, {
      doubleSided: primitiveRole === 'decalPatch',
      alphaMode
    }))
    .setExtras({ name, primitiveRole, zone, zoneId });
  if (input.zoneWeights) {
    if (input.zoneWeights.length !== count) {
      throw new Error(`${name} _ZONE_WEIGHT length mismatch: ${input.zoneWeights.length} vs ${count}`);
    }
    primitive.setAttribute('_ZONE_WEIGHT', makeAccessor('SCALAR', new Float32Array(input.zoneWeights)));
  }
  const mesh = doc.createMesh().setName(name + '-mesh').addPrimitive(primitive);
  const node = doc.createNode().setName(name).setMesh(mesh).setExtras({ name, primitiveRole, zone, zoneId });
  parent.addChild(node);
  return { primitive, mesh, node, metadata, sourceGeometry: geometry };
}

function createIO() {
  return new NodeIO()
    .registerExtensions([KHRMeshQuantization, EXTMeshoptCompression])
    .registerDependencies({ 'meshopt.encoder': MeshoptEncoder, 'meshopt.decoder': MeshoptDecoder });
}

async function measureDecode(glb, iterations = 60) {
  const raw = await benchmarkMeshopt(glb, { warmup: 30, samples: Math.max(30, iterations), coldProcess: false });
  const coldDocument = await createIO().readBinary(glb);
  return { metrics: { ...raw, cold: raw.firstDecodeMs, pass: raw.p95 < 5 }, coldDocument };
}

function getWorldNodeForPrimitive(document, primitive) {
  for (const mesh of document.getRoot().listMeshes()) {
    if (!mesh.listPrimitives().includes(primitive)) continue;
    for (const node of document.getRoot().listNodes()) if (node.getMesh() === mesh) return node;
  }
  return null;
}

function vectorFrom(attribute, index) {
  return attribute.getElement(index, []);
}

function nearestDistance(point, positions) {
  let best = Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const dx = point[0] - positions[i], dy = point[1] - positions[i + 1], dz = point[2] - positions[i + 2];
    const distance = dx * dx + dy * dy + dz * dz;
    if (distance < best) best = distance;
  }
  return Math.sqrt(best);
}

async function verifyReadback(document, sourcePrimitives, glb) {
  const required = document.getRoot().listExtensionsRequired().map((extension) => extension.extensionName);
  for (const name of ['EXT_meshopt_compression', 'KHR_mesh_quantization']) {
    if (!required.includes(name)) throw new Error(`Required glTF extension missing: ${name}`);
  }
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const jsonLength = view.getUint32(12, true);
  const json = JSON.parse(Buffer.from(glb.buffer, glb.byteOffset + 20, jsonLength).toString('utf8'));
  const encodedStatsByName = new Map();
  for (const mesh of json.meshes || []) {
    for (const primitive of mesh.primitives || []) {
      const primitiveName = primitive.extras?.name || mesh.name.replace(/-mesh$/, '');
      const viewIds = new Set();
      for (const accessorIndex of [...Object.values(primitive.attributes || {}), primitive.indices]) {
        if (accessorIndex != null) viewIds.add(json.accessors[accessorIndex].bufferView);
      }
      let decodedBytes = 0;
      const bytesByAttribute = {};
      const attributeViewIds = new Map();
      for (const [semantic, accessorIndex] of Object.entries(primitive.attributes || {})) attributeViewIds.set(semantic, json.accessors[accessorIndex].bufferView);
      if (primitive.indices != null) attributeViewIds.set('INDICES', json.accessors[primitive.indices].bufferView);
      for (const viewId of viewIds) {
        const bufferView = json.bufferViews[viewId];
        decodedBytes += bufferView.byteLength || 0;
      }
      let allocatedEncodedBytes = 0;
      for (const [semantic, viewId] of attributeViewIds) {
        const bufferView = json.bufferViews[viewId];
        const compression = bufferView.extensions?.EXT_meshopt_compression;
        const encoded = compression?.byteLength ?? bufferView.byteLength ?? 0;
        if (semantic === 'INDICES' && compression) {
          const accessorIndex = primitive.indices;
          bytesByAttribute[semantic] = encoded * json.accessors[accessorIndex].count / compression.count;
        } else {
          bytesByAttribute[semantic] = encoded;
        }
        allocatedEncodedBytes += bytesByAttribute[semantic];
      }
      encodedStatsByName.set(primitiveName, { encodedBytes: allocatedEncodedBytes, decodedBytes, bytesByAttribute });
    }
  }
  for (const mesh of json.meshes || []) {
    for (const primitive of mesh.primitives || []) {
      for (const accessorIndex of Object.values(primitive.attributes || {})) {
        const accessor = json.accessors[accessorIndex];
        const bufferView = json.bufferViews[accessor.bufferView];
        const ext = bufferView.extensions?.EXT_meshopt_compression;
        const stride = ext ? ext.byteStride : (bufferView.byteStride || 0);
        const offset = ext ? (ext.byteOffset || 0) : (bufferView.byteOffset || 0);
        if ((offset % 4) || (stride % 4)) {
          throw new Error(`${mesh.name} has an unaligned attribute bufferView (offset=${offset}, stride=${stride})`);
        }
      }
    }
  }
  const encodedZoneTypes = new Map();
  const encodedWeightTypes = new Map();
  for (const mesh of document.getRoot().listMeshes()) {
    for (const primitive of mesh.listPrimitives()) {
      const primName = primitive.getExtras().name;
      const zone = primitive.getAttribute('_ZONE_ID');
      encodedZoneTypes.set(primName, zone ? { componentType: zone.getComponentType(), normalized: zone.getNormalized() } : null);
      const weight = primitive.getAttribute('_ZONE_WEIGHT');
      if (weight) encodedWeightTypes.set(primName, { componentType: weight.getComponentType(), normalized: weight.getNormalized() });
    }
  }
  await document.transform(dequantize());
  const primitives = [];
  const decodedPrimitives = new Map();
  let vertexCount = 0;
  let triangleCount = 0;
  let degenerateTriangles = 0;
  let invertedTriangles = 0;
  let nonFiniteValues = 0;
  let nonUnitVectors = 0;
  let nonOrthogonalTangents = 0;
  let crossAxisUVTriangles = 0;
  let decalRayMisses = 0;
  let buriedVertices = 0;
  const sourceByName = new Map(sourcePrimitives.map((source) => [source.metadata.name, source]));
  const readPrimitives = document.getRoot().listMeshes().flatMap((mesh) => mesh.listPrimitives());
  if (readPrimitives.length !== 31) throw new Error(`Expected 31 GLB primitives, got ${readPrimitives.length}`);
  const allowedZoneIds = new Set([...Object.values(ZONE_IDS), ...Object.values(SPECIAL_ZONE_IDS)]);

  for (const primitive of readPrimitives) {
    const primExtras = primitive.getExtras();
    const source = sourceByName.get(primExtras.name);
    if (!source) throw new Error(`Unexpected readback primitive ${primExtras.name}`);
    const extras = { ...source.metadata, ...primExtras };
    const attributes = Object.fromEntries(REQUIRED_ATTRIBUTES.map((name) => [name, primitive.getAttribute(name)]));
    for (const [name, attribute] of Object.entries(attributes)) {
      if (!attribute) throw new Error(`${extras.name} missing ${name}`);
    }
    const count = attributes.POSITION.getCount();
    const node = getWorldNodeForPrimitive(document, primitive);
    if (!node) throw new Error(`${extras.name} has no scene node`);
    const nodeMatrix = new THREE.Matrix4().fromArray(node.getMatrix());
    const normalMatrix = new THREE.Matrix3().getNormalMatrix(nodeMatrix);
    const decodedPositions = new Float32Array(count * 3);
    const decodedNormals = new Float32Array(count * 3);
    const tmpPos = new THREE.Vector3();
    const tmpNrm = new THREE.Vector3();
    const tmpTan = new THREE.Vector3();
    for (let i = 0; i < count; i += 1) {
      const p = vectorFrom(attributes.POSITION, i);
      tmpPos.set(p[0], p[1], p[2]).applyMatrix4(nodeMatrix);
      decodedPositions[i * 3] = tmpPos.x;
      decodedPositions[i * 3 + 1] = tmpPos.y;
      decodedPositions[i * 3 + 2] = tmpPos.z;
      const n = vectorFrom(attributes.NORMAL, i);
      if (Math.abs(Math.hypot(n[0], n[1], n[2]) - 1) > 0.025) nonUnitVectors++;
      tmpNrm.set(n[0], n[1], n[2]).applyMatrix3(normalMatrix).normalize();
      decodedNormals[i * 3] = tmpNrm.x;
      decodedNormals[i * 3 + 1] = tmpNrm.y;
      decodedNormals[i * 3 + 2] = tmpNrm.z;
      const tRaw = vectorFrom(attributes.TANGENT, i);
      if (Math.abs(Math.hypot(tRaw[0], tRaw[1], tRaw[2]) - 1) > 0.025) nonUnitVectors++;
      tmpTan.set(tRaw[0], tRaw[1], tRaw[2]).transformDirection(nodeMatrix);
      const w = tRaw[3];
      if (!Number.isFinite(w) || Math.abs(Math.abs(w) - 1) > 0.025) nonUnitVectors++;
      const ndt = Math.abs(tmpNrm.x * tmpTan.x + tmpNrm.y * tmpTan.y + tmpNrm.z * tmpTan.z);
      if (ndt > MAX_TANGENT_NORMAL_DOT) nonOrthogonalTangents++;
    }
    const positionAt = (index) => [decodedPositions[index * 3], decodedPositions[index * 3 + 1], decodedPositions[index * 3 + 2]];
    const normalAt = (index) => [decodedNormals[index * 3], decodedNormals[index * 3 + 1], decodedNormals[index * 3 + 2]];
    for (const [name, attribute] of Object.entries(attributes)) {
      if (attribute.getCount() !== count) throw new Error(`${extras.name} attribute count mismatch for ${name}`);
      const array = attribute.getArray();
      for (let i = 0; i < array.length; i++) if (!Number.isFinite(array[i])) nonFiniteValues++;
    }
    const encodedZone = encodedZoneTypes.get(extras.name);
    if (!encodedZone || encodedZone.componentType !== 5121 || encodedZone.normalized) {
      throw new Error(`${extras.name} _ZONE_ID must be unnormalized uint8`);
    }
    const zones = attributes._ZONE_ID.getArray();
    for (let i = 0; i < zones.length; i += 1) {
      const zone = zones[i];
      if (!Number.isInteger(zone) || !allowedZoneIds.has(zone) || zone !== extras.zoneId) {
        throw new Error(`${extras.name} invalid _ZONE_ID ${zone} (expected ${extras.zoneId})`);
      }
    }
    let decodedWeights = null;
    if (extras.zoneId === SPECIAL_ZONE_IDS.dualAnchorStay) {
      const weightAttr = primitive.getAttribute('_ZONE_WEIGHT');
      const encodedWeight = encodedWeightTypes.get(extras.name);
      if (!weightAttr || !encodedWeight || encodedWeight.componentType !== 5126 || encodedWeight.normalized) {
        throw new Error(`${extras.name} requires unnormalized FLOAT _ZONE_WEIGHT`);
      }
      if (weightAttr.getCount() !== count) throw new Error(`${extras.name} _ZONE_WEIGHT count mismatch`);
      decodedWeights = new Float32Array(weightAttr.getArray());
      for (let i = 0; i < decodedWeights.length; i += 1) {
        const w = decodedWeights[i];
        if (!Number.isFinite(w) || w < -1e-6 || w > 1 + 1e-6) {
          throw new Error(`${extras.name} invalid _ZONE_WEIGHT ${w}`);
        }
      }
    } else if (primitive.getAttribute('_ZONE_WEIGHT')) {
      throw new Error(`${extras.name} must not define _ZONE_WEIGHT outside dualAnchorStay`);
    }
    if (extras.primitiveRole === 'decalPatch' && extras.atlasBinding) {
      const mat = primitive.getMaterial();
      if (!mat || mat.getAlphaMode() !== 'BLEND') {
        throw new Error(`${extras.name} transparent text decal material must set alphaMode='BLEND'`);
      }
    }
    const uv = attributes.TEXCOORD_0;
    const indices = primitive.getIndices();
    if (!indices || indices.getCount() % 3) throw new Error(`${extras.name} has invalid triangle indices`);
    const indexArray = new Uint32Array(indices.getArray());
    for (let i = 0; i < indexArray.length; i += 3) {
      const ia = indexArray[i], ib = indexArray[i + 1], ic = indexArray[i + 2];
      const a = positionAt(ia), b = positionAt(ib), c = positionAt(ic);
      const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
      const ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      const face = [ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]];
      const area2 = Math.hypot(...face);
      if (!(area2 > 1e-12)) {
        degenerateTriangles++;
        continue;
      }
      const na = normalAt(ia), nb = normalAt(ib), nc = normalAt(ic);
      const avg = [na[0] + nb[0] + nc[0], na[1] + nb[1] + nc[1], na[2] + nb[2] + nc[2]];
      if ((face[0] * avg[0] + face[1] * avg[1] + face[2] * avg[2]) / area2 <= 0) invertedTriangles++;
      if (extras.primitiveRole === 'closedShell') {
        const uvTransform = extras.uvQuantization || { scale: [1, 1], offset: [0, 0] };
        let hasCommonAxis = false;
        for (let axis = 0; axis < 3 && !hasCommonAxis; axis++) {
          hasCommonAxis = true;
          for (const index of [ia, ib, ic]) {
            const p = positionAt(index);
            const expected = axis === 0 ? [p[0] * 1.6, p[2] * 1.6] : axis === 1 ? [p[0] * 1.6, p[1] * 1.6] : [p[2] * 1.6, p[1] * 1.6];
            const storedUV = uv.getElement(index, []);
            const actualUV = [storedUV[0] * uvTransform.scale[0] + uvTransform.offset[0], storedUV[1] * uvTransform.scale[1] + uvTransform.offset[1]];
            if (Math.hypot(actualUV[0] - expected[0], actualUV[1] - expected[1]) > CROSS_AXIS_UV_TOLERANCE) {
              hasCommonAxis = false;
              break;
            }
          }
        }
        if (!hasCommonAxis) crossAxisUVTriangles++;
      }
    }
    const tris = indexArray.length / 3;
    if (extras.primitiveRole === 'closedShell' && count >= tris * 3) throw new Error(`${extras.name} expanded to independent triangle vertices`);
    vertexCount += count;
    triangleCount += tris;
    const metadata = {
      ...extras,
      name: extras.name,
      nodeName: node.getName() || extras.nodeName,
      vertexCount: count,
      triangleCount: tris,
      ...encodedStatsByName.get(extras.name)
    };
    decodedPrimitives.set(extras.name, {
      name: extras.name,
      primitiveRole: extras.primitiveRole,
      zone: extras.zone,
      zoneId: extras.zoneId,
      positions: decodedPositions,
      normals: decodedNormals,
      indices: indexArray,
      zones: new Uint8Array(zones),
      weights: decodedWeights,
      dualZone: extras.dualZone || null,
      hostShells: extras.hostShells || [],
      metadata
    });
    if (extras.primitiveRole === 'decalPatch') {
      decalRayMisses += extras.rayMisses || 0;
      buriedVertices += extras.buriedVertices || 0;
      const sourcePosition = source.sourceGeometry.attributes.position;
      let maxDisplacement = 0;
      for (let i = 0; i < count; i++) maxDisplacement = Math.max(maxDisplacement, nearestDistance(positionAt(i), sourcePosition.array));
      metadata.quantizedMaxDisplacementM = maxDisplacement;
      metadata.clearanceLowerBoundM = (extras.minClearanceM ?? 0) - maxDisplacement;
      if (!(extras.minClearanceM > 0) || !(metadata.clearanceLowerBoundM > 0)) {
        throw new Error(`${extras.name} lacks positive decal clearance: ${metadata.clearanceLowerBoundM}`);
      }
      if (extras.name === 'rear-wing-decal') {
        if (extras.clearanceMethod !== 'analytic-active-flap-underside' || extras.analyticSampleCount !== 65) {
          throw new Error('rear-wing-decal analytic metadata mismatch');
        }
        const analytic = analyzeRearWingDecalPositions(decodedPositions, extras.analyticSurface, {
          residualToleranceM: extras.analyticReadbackToleranceM ?? 0.001
        });
        metadata.analyticReadbackSampleCount = analytic.analyticSampleCount;
        metadata.analyticReadbackMaxVerticalOffsetErrorM = analytic.maxVerticalOffsetErrorM;
        metadata.analyticReadbackMinNormalClearanceM = analytic.minClearanceM;
        metadata.analyticReadbackRayMisses = analytic.rayMisses;
        metadata.analyticReadbackBuriedVertices = analytic.buriedVertices;
        metadata.quantizedBuriedVertices = analytic.buriedVertices;
        metadata.clearanceLowerBoundM = Math.min(metadata.clearanceLowerBoundM, analytic.minClearanceM);
        decalRayMisses += analytic.rayMisses;
        buriedVertices += analytic.buriedVertices;
        if (analytic.analyticSampleCount !== 65 || !(analytic.minClearanceM > 0)) {
          throw new Error('rear-wing-decal quantized analytic validation failed: ' + JSON.stringify(analytic));
        }
      }
    }
    primitives.push(metadata);
  }

  // R2-F11: Real quantized-decal vs quantized-host-shell 3-ray parity penetration verification for all 17 conforming decals
  const quantizedShellAccels = new Map();
  for (const dec of decodedPrimitives.values()) {
    if (dec.primitiveRole === 'closedShell') {
      quantizedShellAccels.set(dec.name, buildShellParityAccelerator(dec.positions, dec.indices));
    }
  }
  for (const dec of decodedPrimitives.values()) {
    if (dec.primitiveRole !== 'decalPatch' || dec.name === 'rear-wing-decal') continue;
    if (!dec.hostShells || dec.hostShells.length === 0) {
      throw new Error(`${dec.name} is missing hostShells for quantized penetration verification`);
    }
    const hostAccels = dec.hostShells.map((hostName) => {
      const accel = quantizedShellAccels.get(hostName);
      if (!accel) throw new Error(`${dec.name} references unknown hostShell ${hostName}`);
      return accel;
    });
    let qBuried = 0;
    for (let i = 0; i < dec.positions.length; i += 3) {
      const px = dec.positions[i], py = dec.positions[i + 1], pz = dec.positions[i + 2];
      for (let h = 0; h < hostAccels.length; h += 1) {
        if (checkPointInsideAcceleratedShell(px, py, pz, hostAccels[h])) {
          qBuried += 1;
          break;
        }
      }
    }
    dec.metadata.quantizedBuriedVertices = qBuried;
    buriedVertices += qBuried;
  }

  const logicalIds = new Set(primitives.filter((p) => p.primitiveRole === 'decalPatch').map((p) => p.logicalGroupId));
  const patchIds = primitives.filter((p) => p.primitiveRole === 'decalPatch').flatMap((p) => p.patchIds || []).sort((a, b) => a - b);
  if (logicalIds.size !== 18 || patchIds.length !== 32 || patchIds.some((id, i) => id !== i)) {
    throw new Error(`Decal coverage mismatch: ${logicalIds.size} groups, ${patchIds.length} physical patches`);
  }
  const detailCounts = Object.fromEntries(primitives.filter((p) => p.primitiveRole === 'detailMesh').map((p) => [p.name, p.detailCount]));
  if (detailCounts['rear-floor-stays'] !== 2 || detailCounts['nose-pitot'] !== 1 || detailCounts['sidepod-louvers'] !== 22 || detailCounts['engine-cover-louvers'] !== 20) {
    throw new Error('Readback attachment count mismatch: ' + JSON.stringify(detailCounts));
  }
  const rear = primitives.find((p) => p.name === 'rear-wing-decal');
  if (!rear || rear.nodeName !== 'rear-wing-decal' || rear.coordinateSpace !== 'rear-wing-flap2-local' || rear.parentNode !== 'rear-wing-flap2') {
    throw new Error('rear-wing-decal active-flap metadata invalid');
  }
  const rearNode = document.getRoot().listNodes().find((node) => node.getName() === 'rear-wing-decal');
  if (rearNode?.getParentNode()?.getName() !== 'rear-wing-flap2') throw new Error('rear-wing-decal is not local to rear-wing-flap2');
  const failures = {
    degenerateTriangles,
    invertedTriangles,
    nonFiniteValues,
    nonUnitVectors,
    nonOrthogonalTangents,
    crossAxisUVTriangles,
    decalRayMisses,
    buriedVertices
  };
  for (const [name, value] of Object.entries(failures)) if (value !== 0) throw new Error(`GLB geometry gate ${name}=${value}`);
  return { primitives, decodedPrimitives, vertexCount, triangleCount, failures };
}

export async function bakeMesh(options = {}) {
  const { outputDir } = options;
  if (!outputDir || typeof outputDir !== 'string') throw new TypeError('bakeMesh requires an existing outputDir');
  await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready]);
  const sourceParts = options.sourceParts || buildCarAssetSourceParts();
  const sourceStats = buildSourceStats(sourceParts);
  const runtime = options.runtime || await createBodyworkRuntime(sourceParts);
  const built = runtime.build(REF_DIMS, { unmappedRef: true });
  if (built.logicalDecals.length !== 18 || built.patchCalls.length !== 31) throw new Error('Original buildBodywork did not produce the frozen decal set');

  const doc = new Document();
  doc.createBuffer();
  const scene = doc.createScene().setName(ASSET_NAME);
  doc.getRoot().setDefaultScene(scene);
  const root = doc.createNode().setName('bodywork');
  scene.addChild(root);
  const materialCache = new Map();
  const sources = [];
  const quantizedHostMeshes = new Map();

  for (const part of sourceParts) {
    const arrays = splitTriplanarUV({ ...part.split, zone: part.zone });
    for (let i = 0; i < arrays.uvs.length; i++) {
      const scaled = arrays.uvs[i] / 16 + 0.5;
      if (!Number.isFinite(scaled) || scaled < 0 || scaled > 1) {
        throw new RangeError(`${part.name} triplanar UV out of reversible [0, 1] bounds after scaling: ${scaled} (raw ${arrays.uvs[i]})`);
      }
      arrays.uvs[i] = scaled;
    }
    const qPos = quantizeMeshPositions13(arrays.positions);
    const qGeo = new THREE.BufferGeometry();
    qGeo.setAttribute('position', new THREE.BufferAttribute(qPos, 3));
    qGeo.setIndex(new THREE.BufferAttribute(new Uint32Array(arrays.indices), 1));
    qGeo.computeVertexNormals();
    quantizedHostMeshes.set(part.name, {
      mesh: new THREE.Mesh(qGeo, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide })),
      accel: buildShellParityAccelerator(qPos, arrays.indices)
    });
    const geometry = geometryFromArrays(arrays);
    sources.push(addPrimitive(doc, root, materialCache, {
      name: part.name,
      geometry,
      zone: part.zone,
      primitiveRole: 'closedShell',
      materialName: part.material,
      color: CORE_COLORS[part.material] || CORE_COLORS.paintDeep,
      localPivot: [0, 0, 0],
      uvQuantization: { offset: [-8, -8], scale: [16, 16] }
    }));
  }

  for (const logical of built.logicalDecals) {
    const mesh = logical.mesh;
    const data = mesh.geometry.userData;
    const regionName = DECAL_ATLAS_REGIONS[mesh.name] || null;
    const binding = regionName ? getAtlasBinding(regionName) : null;
    let parent = root;
    let parentNodeName = 'bodywork';
    let localPivot = [0, 0, 0];
    let coordinateSpace = 'unmapped-ref-source';
    let deformationMode = 'zone';
    let activePivot;
    let clearanceHost;
    let decalGeometry = mesh.geometry;
    if (mesh.name === 'rear-wing-decal') {
      const flap = mesh.parent;
      const flapNode = doc.createNode().setName('rear-wing-flap2')
        .setTranslation(flap.position.toArray())
        .setRotation(flap.quaternion.toArray())
        .setExtras({
          name: REAR_WING_FLAP2_META.name,
          role: REAR_WING_FLAP2_META.role,
          basePosition: REAR_WING_FLAP2_META.basePosition,
          baseAngle: REAR_WING_FLAP2_META.baseAngle,
          aeroScale: REAR_WING_FLAP2_META.aeroScale
        });
      root.addChild(flapNode);
      parent = flapNode;
      parentNodeName = 'rear-wing-flap2';
      localPivot = flap.position.toArray();
      coordinateSpace = 'rear-wing-flap2-local';
      deformationMode = 'rear-wing-flap2-local';
      activePivot = REAR_WING_FLAP2_META;
      clearanceHost = 'analytic-active-flap-underside';
    } else {
      decalGeometry = ensureDecalClearsQuantizedHosts(
        mesh.name,
        mesh.geometry,
        logical.hostShells,
        quantizedHostMeshes,
        data.offsetM
      );
    }
    sources.push(addPrimitive(doc, parent, materialCache, {
      name: mesh.name,
      geometry: decalGeometry,
      zone: logical.zone,
      primitiveRole: 'decalPatch',
      parentNode: parentNodeName,
      coordinateSpace,
      deformationMode,
      activePivot,
      hostShells: logical.hostShells,
      clearanceHost,
      logicalGroupId: mesh.name,
      patchIds: mesh.userData.patchIds,
      rayMisses: data.rayMisses,
      buriedVertices: data.buriedVertices,
      offsetM: data.offsetM,
      minClearanceM: data.minClearanceM,
      analyticSurface: data.analyticSurface,
      analyticSampleCount: data.analyticSampleCount,
      analyticMaxVerticalOffsetErrorM: data.analyticMaxVerticalOffsetErrorM,
      analyticReadbackToleranceM: data.analyticReadbackToleranceM,
      clearanceMethod: data.clearanceMethod,
      atlasBinding: binding,
      localPivot,
      color: mesh.material.color || 0xffffff,
      materialName: 'decal-' + mesh.name
    }));
  }

  for (const detail of extractDetailMeshes(built)) {
    sources.push(addPrimitive(doc, root, materialCache, {
      ...detail,
      primitiveRole: 'detailMesh',
      materialName: 'detail-' + detail.name,
      rayMisses: 0,
      buriedVertices: 0,
      localPivot: [0, 0, 0],
      coordinateSpace: 'unmapped-ref-source'
    }));
  }

  doc.createExtension(KHRMeshQuantization).setRequired(true);
  await doc.transform(
    unweld(),
    tangents({ generateTangents }),
    weld()
  );
  orthogonalizeDocumentTangents(doc);
  await doc.transform(
    quantize({
      pattern: /^(POSITION|NORMAL|TANGENT|TEXCOORD_\d+)$/,
      quantizationVolume: 'mesh',
      quantizePosition: 13,
      quantizeNormal: 8,
      quantizeTexcoord: 14
    }),
    weld(),
    reorder({ encoder: MeshoptEncoder, target: 'size' })
  );
  doc.createExtension(EXTMeshoptCompression)
    .setRequired(true)
    .setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.FILTER });
  const glb = await createIO().writeBinary(doc);
  const bytes = glb.byteLength;
  const gzipBytes = gzip9(glb).byteLength;
  if (bytes > MAX_GLB_BYTES || gzipBytes > MAX_GLB_GZIP_BYTES) {
    throw new Error(`GLB size gate failed: ${bytes} B / gzip9 ${gzipBytes} B (limits ${MAX_GLB_BYTES}/${MAX_GLB_GZIP_BYTES})`);
  }
  await writeFile(join(outputDir, FILE_NAME), glb);

  const { metrics: decodeMetrics, coldDocument } = await measureDecode(glb, options.decodeIterations || 60);
  const verified = await verifyReadback(coldDocument, sources, glb);
  const parameterMatrix = await runParameterMatrix({
    runtime,
    cases: options.parameterCases,
    bakedGlb: { decodedPrimitives: verified.decodedPrimitives, unmappedBuilt: built },
    assert: options.assert ?? true,
    onCase: options.onParameterCase
  });
  return {
    name: ASSET_NAME,
    url: FILE_NAME,
    bytes,
    gzipBytes,
    sha256: sha256(glb),
    vertexCount: verified.vertexCount,
    triangleCount: verified.triangleCount,
    primitives: verified.primitives,
    activeNodes: [REAR_WING_FLAP2_META],
    sourceStats,
    decodeMetrics,
    parameterMatrix
  };
}
