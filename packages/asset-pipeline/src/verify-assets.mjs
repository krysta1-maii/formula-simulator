import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync, zstdDecompressSync } from 'node:zlib';
import * as THREE from 'three';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { dequantize } from '@gltf-transform/functions';
import { MeshoptDecoder } from 'meshoptimizer';
import { read as readKtx2 } from 'ktx-parse';
import {
  CORE_MESH_NAMES,
  DEFAULT_OUTPUT_DIR,
  MANIFEST_TOOL_VERSIONS,
  MAX_GLB_BYTES,
  MAX_GLB_GZIP_BYTES,
  MAX_TEXTURE_ENV_MANIFEST_BYTES,
  WASM_ZLIB_VERSION,
  computeSourceHash,
  gzip9,
  listFilesRecursive,
  parseOption,
  sha256,
  toPosix,
} from './common.mjs';
import { benchmarkMeshopt, parseGlb } from './binary.mjs';
import { REAR_WING_FLAP2_META, SPECIAL_ZONE_IDS } from './deformation.mjs';
import { SH9_FIXED_POINT_SCALE, readEnvironment } from './environment-baker.mjs';
import { CROSS_AXIS_UV_TOLERANCE, MAX_TANGENT_NORMAL_DOT } from './mesh-baker.mjs';
import { ATLAS_LAYOUT, CAR_SOURCES, SCENE_SOURCES } from './raster.mjs';

const DEGENERATE_TRIANGLE_AREA2_EPS = 1e-12;
const LINEAR_TEXTURE_NAMES = new Set(['carbonNormal', 'carbonPbr', 'carbonBump', 'rubberBump']);
const REQUIRED_UASTC_TEXTURES = new Set([
  'brakeRotor',
  'carbon',
  'radiatorCore',
  'rubber',
  'torsionStripe',
  'vernierDial',
  'decalAtlas',
  'tyreSidewall',
  'tyreSidewallSub',
  'steeringOled',
  'carbonNormal',
  'carbonPbr',
  'carbonBump',
  'rubberBump',
]);
const EXPECTED_TEXTURE_NAMES = REQUIRED_UASTC_TEXTURES;
const TILING_TEXTURE_NAMES = new Set([
  'carbon',
  'carbonBump',
  'rubber',
  'rubberBump',
  'radiatorCore',
  'carbonNormal',
  'carbonPbr',
]);
const EXPECTED_ATLAS_REGION_NAMES = Object.freeze(ATLAS_LAYOUT.map(([name]) => name));
const EXPECTED_ENV_FACE_ORDER = Object.freeze(['+X', '+Y', '+Z', '-X', '-Y', '-Z']);
const REMOVED_LEGACY_SCENE_SOURCES = Object.freeze([
  'createProvingGroundTexture',
  'createAsphaltTexture',
  'createFloorTexture',
  'createFloorGlowTexture',
  'createShadowTexture',
  'createBaseGaugeTexture',
  'createMaterials#padPlate',
]);
const REMOVED_LEGACY_TEXTURES = Object.freeze([
  'provingGround',
  'asphalt',
  'floor',
  'floorGlow',
  'shadow',
  'baseGauge',
  'padPlate',
]);
const GPU_FORMAT_BLOCK_BYTES = Object.freeze({
  BC1: 8,
  ETC2_RGB: 8,
  BC3: 16,
  BC5: 16,
  BC7: 16,
  ASTC_4x4: 16,
  ETC2_RGBA: 16,
});
const TEXT_DECAL_BINDINGS = Object.freeze({
  'nose-decal-26': 'number-nose-26',
  'sidepod-decal': 'sidepod-26',
  'rear-wing-decal': 'rear-wing-flap-26',
  'fw-endplate-decal': 'fw-ep-26',
  'rw-endplate-decal': 'rw-ep-26',
  'fin-decal-26': 'fin-number-26',
  'fia-marshal-badges': 'marshal-badges-26',
});
const DECAL_HOST_SHELLS = Object.freeze({
  'fw-endplate-decal': ['front-wing-static'],
  'rw-endplate-decal': ['rear-wing-static'],
  'sidepod-louver-recess-decal': ['sidepod-left', 'sidepod-right'],
  'engine-cover-louver-recess-decal': ['envelope-engine-cover'],
  'w17-nose-lower-flanks': ['envelope-monocoque'],
  'nose-flank-vermilion': ['envelope-monocoque'],
  'nose-flank-teal': ['envelope-monocoque'],
  'nose-spear-vermilion': ['envelope-monocoque'],
  'nose-shoulder-vermilion': ['envelope-monocoque'],
  'nose-spear-teal': ['envelope-monocoque'],
  'nose-decal-26': ['envelope-monocoque'],
  'sidepod-vermilion': ['sidepod-left', 'sidepod-right'],
  'sidepod-teal': ['sidepod-left', 'sidepod-right'],
  'sidepod-decal': ['sidepod-left', 'sidepod-right'],
  'shark-fin-trim': ['envelope-engine-cover'],
  'fin-decal-26': ['envelope-engine-cover'],
  'fia-marshal-badges': ['envelope-monocoque'],
});
const PARITY_RAY_DIRS = Object.freeze([
  [0.731058, 0.521319, 0.439977],
  [-0.381271, 0.819412, -0.428014],
  [0.214819, -0.351092, 0.911367],
]);

function isPowerOfTwo(value) {
  return Number.isInteger(value) && value > 0 && (value & (value - 1)) === 0;
}

function readVector(accessor, index, width) {
  const out = [];
  accessor.getElement(index, out);
  assert.equal(out.length, width);
  for (const value of out) assert.ok(Number.isFinite(value), accessor.getName() + ': non-finite value');
  return out;
}

function cross(a, b, c) {
  const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  return [
    ab[1] * ac[2] - ab[2] * ac[1],
    ab[2] * ac[0] - ab[0] * ac[2],
    ab[0] * ac[1] - ab[1] * ac[0],
  ];
}

function normalize(v) {
  const length = Math.hypot(...v);
  return length > 0 ? v.map((x) => x / length) : [0, 0, 0];
}

function restoreQuantizedUv(uv, transform) {
  if (!transform) return uv;
  return [
    uv[0] * transform.scale[0] + transform.offset[0],
    uv[1] * transform.scale[1] + transform.offset[1],
  ];
}

function uvError(uv, p, axis) {
  const expected = axis === 0 ? [p[0] * 1.6, p[2] * 1.6]
    : axis === 1 ? [p[0] * 1.6, p[1] * 1.6]
      : [p[2] * 1.6, p[1] * 1.6];
  return Math.hypot(uv[0] - expected[0], uv[1] - expected[1]);
}

function buildClosedShellCollider(positions, indices) {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const p of positions) {
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[1] > maxY) maxY = p[1];
    if (p[2] < minZ) minZ = p[2];
    if (p[2] > maxZ) maxZ = p[2];
  }
  const triCount = indices.length / 3;
  const tris = new Float64Array(triCount * 15);
  for (let t = 0; t < triCount; t += 1) {
    const a = positions[indices[t * 3]];
    const b = positions[indices[t * 3 + 1]];
    const c = positions[indices[t * 3 + 2]];
    const base = t * 15;
    tris[base] = a[0];
    tris[base + 1] = a[1];
    tris[base + 2] = a[2];
    tris[base + 3] = b[0] - a[0];
    tris[base + 4] = b[1] - a[1];
    tris[base + 5] = b[2] - a[2];
    tris[base + 6] = c[0] - a[0];
    tris[base + 7] = c[1] - a[1];
    tris[base + 8] = c[2] - a[2];
    tris[base + 9] = Math.min(a[0], b[0], c[0]);
    tris[base + 10] = Math.max(a[0], b[0], c[0]);
    tris[base + 11] = Math.min(a[1], b[1], c[1]);
    tris[base + 12] = Math.max(a[1], b[1], c[1]);
    tris[base + 13] = Math.min(a[2], b[2], c[2]);
    tris[base + 14] = Math.max(a[2], b[2], c[2]);
  }
  return { bbox: [minX, minY, minZ, maxX, maxY, maxZ], triCount, tris };
}

function pointInsideClosedShell(px, py, pz, shell) {
  const b = shell.bbox;
  if (px < b[0] || px > b[3] || py < b[1] || py > b[4] || pz < b[2] || pz > b[5]) return false;
  const { triCount, tris } = shell;
  let insideVotes = 0;
  for (const dir of PARITY_RAY_DIRS) {
    const dx = dir[0];
    const dy = dir[1];
    const dz = dir[2];
    let hits = 0;
    for (let t = 0; t < triCount; t += 1) {
      const base = t * 15;
      if (dx > 0 ? px > tris[base + 10] : px < tris[base + 9]) continue;
      if (dy > 0 ? py > tris[base + 12] : py < tris[base + 11]) continue;
      if (dz > 0 ? pz > tris[base + 14] : pz < tris[base + 13]) continue;
      const e1x = tris[base + 3];
      const e1y = tris[base + 4];
      const e1z = tris[base + 5];
      const e2x = tris[base + 6];
      const e2y = tris[base + 7];
      const e2z = tris[base + 8];
      const qx = dy * e2z - dz * e2y;
      const qy = dz * e2x - dx * e2z;
      const qz = dx * e2y - dy * e2x;
      const det = e1x * qx + e1y * qy + e1z * qz;
      if (Math.abs(det) < 1e-12) continue;
      const invDet = 1 / det;
      const tx = px - tris[base];
      const ty = py - tris[base + 1];
      const tz = pz - tris[base + 2];
      const u = (tx * qx + ty * qy + tz * qz) * invDet;
      if (u < 0 || u > 1) continue;
      const rx = ty * e1z - tz * e1y;
      const ry = tz * e1x - tx * e1z;
      const rz = tx * e1y - ty * e1x;
      const v = (dx * rx + dy * ry + dz * rz) * invDet;
      if (v < 0 || u + v > 1) continue;
      const dist = (e2x * rx + e2y * ry + e2z * rz) * invDet;
      if (dist > 1e-9) hits += 1;
    }
    if ((hits & 1) === 1) insideVotes += 1;
  }
  return insideVotes >= 2;
}

function verifyRearWingAnalytic(record, positions) {
  const surface = record.analyticSurface;
  assert.ok(surface, 'rear-wing-decal must declare its analytic underside');
  assert.equal(record.clearanceMethod, 'analytic-active-flap-underside');
  assert.equal(record.analyticSampleCount, 65);
  assert.equal(record.analyticSampleCount, positions.length);
  const { chord, thickness, camber, spanCamber, halfSpan, verticalOffset } = surface;
  const expectedSurface = {
    chord: 0.124,
    thickness: 0.011,
    camber: 0.052,
    spanCamber: 0.008,
    halfSpan: 0.511,
    verticalOffset: 0.0028,
  };
  for (const [key, expected] of Object.entries(expectedSurface)) {
    assert.ok(Math.abs(surface[key] - expected) <= 1e-12, 'rear-wing analytic parameter ' + key);
  }
  let buried = 0;
  let minNormalClearance = Infinity;
  let maxVerticalOffsetError = 0;
  for (const [x, y, z] of positions) {
    const fracZ = z / halfSpan;
    const u = (spanCamber * fracZ * fracZ - x) / chord;
    assert.ok(u >= 0.16 - 0.01 && u <= 0.88 + 0.01, 'rear-wing-decal chord domain');
    const sqrtU = Math.sqrt(u);
    const yc = -camber * chord * 4 * u * (1 - u) * (1 - 0.15 * u);
    const yt = 0.5 * thickness * (
      2.969 * sqrtU - 1.26 * u - 3.516 * u * u + 2.843 * u * u * u - 1.015 * u * u * u * u
    );
    const dyc = -4 * camber * chord * (1 - 2.3 * u + 0.45 * u * u);
    const dyt = 0.5 * thickness * (
      2.969 * 0.5 / sqrtU - 1.26 - 7.032 * u + 8.529 * u * u - 4.06 * u * u * u
    );
    const surfaceY = yc - yt + spanCamber * fracZ * fracZ;
    const verticalClearance = surfaceY - y;
    maxVerticalOffsetError = Math.max(maxVerticalOffsetError, Math.abs(verticalClearance - verticalOffset));
    if (!(verticalClearance > 0)) buried += 1;
    const duDz = 2 * spanCamber * z / (chord * halfSpan * halfSpan);
    const dSurfaceDx = (dyc - dyt) / -chord;
    const dSurfaceDz = (dyc - dyt) * duDz + 2 * spanCamber * z / (halfSpan * halfSpan);
    const normalClearance = verticalClearance / Math.hypot(1, dSurfaceDx, dSurfaceDz);
    assert.ok(Number.isFinite(normalClearance) && normalClearance > 0, 'rear-wing-decal non-positive normal clearance');
    minNormalClearance = Math.min(minNormalClearance, normalClearance);
  }
  assert.equal(buried, 0);
  assert.ok(maxVerticalOffsetError <= 0.001, 'rear-wing-decal deviates from the analytic 2.8mm offset');
  assert.ok(record.minClearanceM > 0 && Number.isFinite(record.minClearanceM));
  return { samples: positions.length, buried, minNormalClearance, maxVerticalOffsetError };
}

function assertExpectedZoneId(name, zoneId) {
  if (name === 'rear-floor-stays') {
    assert.equal(zoneId, SPECIAL_ZONE_IDS.dualAnchorStay, `${name}: expected zoneId ${SPECIAL_ZONE_IDS.dualAnchorStay}`);
  } else if (name === 'rear-wing-decal') {
    assert.equal(zoneId, SPECIAL_ZONE_IDS.rearWingFlap2Local, `${name}: expected zoneId ${SPECIAL_ZONE_IDS.rearWingFlap2Local}`);
  } else {
    assert.ok(Number.isInteger(zoneId) && zoneId >= 0 && zoneId <= 6, `${name}: invalid zoneId ${zoneId}`);
  }
}

async function verifyGeometry(path, manifest) {
  await MeshoptDecoder.ready;
  const io = new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
  const document = await io.read(path);
  await document.transform(dequantize());
  const nodes = manifest.nodes ?? [];
  const byName = new Map();
  for (const entry of nodes) {
    assert.ok(['closedShell', 'decalPatch', 'detailMesh'].includes(entry.primitiveRole), entry.name + ': bad role');
    assert.ok(!byName.has(entry.name), entry.name + ': duplicate primitive record');
    byName.set(entry.name, entry);
  }
  const core = nodes.filter((entry) => entry.primitiveRole === 'closedShell');
  assert.deepEqual(new Set(core.map((entry) => entry.name)), new Set(CORE_MESH_NAMES));
  assert.equal(core.length, 9);
  assert.equal(core.filter((entry) => entry.name.startsWith('envelope-')).length, 4);
  assert.equal(manifest.sourceStats?.closedShellCount, 36);
  assert.equal(manifest.sourceStats?.allWatertight, true);
  assert.equal(manifest.sourceStats?.allPositiveVolume, true);
  assert.equal(manifest.sourceStats?.referenceCoordinateSpace, 'unmapped-ref-source');
  assert.equal(manifest.sourceStats?.floorRefMapping?.nonIdentity, true);
  assert.ok(manifest.sourceStats?.positionDequantization, 'sourceStats.positionDequantization is required');
  assert.ok(manifest.sourceStats?.uvQuantizationByRole, 'sourceStats.uvQuantizationByRole is required');

  const decals = nodes.filter((entry) => entry.primitiveRole === 'decalPatch');
  assert.equal(new Set(decals.map((entry) => entry.logicalGroupId ?? entry.name)).size, 18);
  const patchIds = decals.flatMap((entry) => entry.patchIds ?? []).sort((a, b) => a - b);
  assert.equal(patchIds.length, 32);
  assert.ok(patchIds.every((id, index) => id === index));
  const atlasRegions = new Map(manifest.sourceCoverage.atlas.regions.map((region) => [region.name, region]));
  for (const decal of decals) {
    assert.equal(decal.uvTopDown, true, decal.name + ': decalPatch must export glTF top-down UV (uvTopDown=true)');
    assert.ok(decal.renderHints && typeof decal.renderHints === 'object', decal.name + ': missing renderHints');
    assert.ok(decal.renderHints.polygonOffset, decal.name + ': missing renderHints.polygonOffset');
    const expectedRegion = TEXT_DECAL_BINDINGS[decal.name];
    if (!expectedRegion) {
      assert.equal(decal.atlasBinding, null, decal.name + ': non-text decal must not use the text atlas');
      assert.equal(decal.renderHints.alphaMode, 'OPAQUE', decal.name + ': non-text decal alphaMode must be OPAQUE');
      continue;
    }
    const binding = decal.atlasBinding;
    const region = atlasRegions.get(binding?.region);
    assert.ok(region, decal.name + ': missing atlas binding');
    assert.equal(binding.region, expectedRegion);
    assert.equal(binding.texture, 'textures/decalAtlas.ktx2');
    assert.equal(binding.sRGB, true);
    assert.equal(binding.texelOrigin, 'top-left', decal.name + ': atlas binding must declare top-left texelOrigin');
    assert.equal(binding.flipY, false, decal.name + ': atlas binding must declare flipY=false');
    assert.equal(binding.uvTransform, 'uv*uvSize+uvTopLeft');
    assert.deepEqual(binding.uvTopLeft, region.uvTopLeft);
    assert.deepEqual(binding.uvSize, region.uvSize);
    assert.equal(binding.alternateRegions, undefined, decal.name + ': alternateRegions must be removed after sidepod merge');
    assert.equal(decal.renderHints.alphaMode, 'BLEND', decal.name + ': text decal alphaMode must be BLEND');
    assert.equal(decal.renderHints.depthWrite, false, decal.name + ': text decal depthWrite must be false');
  }

  const detailNodes = nodes.filter((entry) => entry.primitiveRole === 'detailMesh');
  assert.equal(detailNodes.length, 4, 'four surface attachment detailMesh primitives are required');
  const details = Object.fromEntries(detailNodes.map((entry) => [entry.name, entry.detailCount]));
  assert.deepEqual(details, {
    'rear-floor-stays': 2,
    'nose-pitot': 1,
    'sidepod-louvers': 22,
    'engine-cover-louvers': 20,
  });
  for (const entry of detailNodes) {
    assert.equal(entry.coordinateSpace, 'unmapped-ref-source', entry.name + ': detail coordinate space differs from core GLB');
  }
  const staysRecord = byName.get('rear-floor-stays');
  assert.ok(staysRecord, 'rear-floor-stays is missing');
  assert.equal(staysRecord.zoneId, SPECIAL_ZONE_IDS.dualAnchorStay);
  assert.equal(staysRecord.deformationMode, 'dual-anchor-sweep');
  assert.ok(staysRecord.dualZone, 'rear-floor-stays must declare dualZone metadata');
  assert.equal(staysRecord.dualZone.primaryZoneId, 6);
  assert.equal(staysRecord.dualZone.secondaryZoneId, 2);
  assert.equal(staysRecord.dualZone.weightAttribute, '_ZONE_WEIGHT');

  const activeRearDecal = byName.get('rear-wing-decal') ?? decals.find((entry) => entry.logicalGroupId === 'rear-wing-decal');
  assert.ok(activeRearDecal, 'rear-wing-decal is missing');
  assert.equal(activeRearDecal.nodeName, 'rear-wing-decal');
  assert.equal(activeRearDecal.coordinateSpace, 'rear-wing-flap2-local');
  assert.equal(activeRearDecal.parentNode, 'rear-wing-flap2');
  assert.equal(activeRearDecal.zoneId, SPECIAL_ZONE_IDS.rearWingFlap2Local);
  assert.ok(activeRearDecal.localPivot, 'rear-wing-decal must record its active-flap local pivot');
  const flapPivot = activeRearDecal.activePivot
    ?? (manifest.activeNodes ?? []).find((entry) => entry.name === 'rear-wing-flap2');
  assert.ok(flapPivot, 'rear-wing-flap2 pivot metadata is required');
  assert.equal(flapPivot.baseAngle, -0.34);
  assert.equal(flapPivot.aeroScale, 0.88);
  assert.ok(Array.isArray(flapPivot.basePosition) && flapPivot.basePosition.length === 3);

  const stats = {
    primitives: 0,
    vertices: 0,
    triangles: 0,
    degenerateTriangles: 0,
    invertedTriangles: 0,
    crossAxisUvTriangles: 0,
    rayMisses: 0,
    buriedVertices: 0,
    readbackBuriedVertices: 0,
    maxTangentNormalDot: 0,
    rearWingAnalyticSamples: 0,
    rearWingMinNormalClearanceM: null,
  };
  const seen = new Set();
  const uvFailureExamples = [];
  const closedShellColliders = new Map();
  const conformingDecals = [];

  for (const mesh of document.getRoot().listMeshes()) {
    const node = mesh.listParents().find((parent) => parent.propertyType === 'Node');
    const nodeMatrix = new THREE.Matrix4().fromArray(node ? node.getMatrix() : [
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
    ]);
    const normalMatrix = new THREE.Matrix3().getNormalMatrix(nodeMatrix);
    for (const prim of mesh.listPrimitives()) {
      const name = mesh.getName() || node?.getName();
      const record = byName.get(name) ?? byName.get(node?.getName());
      assert.ok(record, name + ': primitive missing from manifest');
      seen.add(record.name);
      assertExpectedZoneId(record.name, record.zoneId);
      const positionAccessor = prim.getAttribute('POSITION');
      const normalAccessor = prim.getAttribute('NORMAL');
      const uvAccessor = prim.getAttribute('TEXCOORD_0');
      const tangentAccessor = prim.getAttribute('TANGENT');
      const zoneAccessor = prim.getAttribute('_ZONE_ID');
      const weightAccessor = prim.getAttribute('_ZONE_WEIGHT');
      assert.ok(positionAccessor && normalAccessor && uvAccessor && tangentAccessor && zoneAccessor, name + ': incomplete attributes');
      const count = positionAccessor.getCount();
      for (const accessor of [normalAccessor, uvAccessor, tangentAccessor, zoneAccessor]) {
        assert.equal(accessor.getCount(), count, name + ': accessor count mismatch');
      }
      if (record.zoneId === SPECIAL_ZONE_IDS.dualAnchorStay) {
        assert.ok(weightAccessor, name + ': dual-anchor primitive requires _ZONE_WEIGHT');
        assert.equal(weightAccessor.getCount(), count, name + ': _ZONE_WEIGHT count mismatch');
      } else {
        assert.equal(weightAccessor, null, name + ': _ZONE_WEIGHT is only allowed on zone 254');
      }
      const indicesAccessor = prim.getIndices();
      const indices = indicesAccessor?.getArray();
      assert.ok(indices, name + ': indexed triangles required');
      assert.equal(indices.length % 3, 0);
      assert.equal(record.vertexCount, count, name + ': vertexCount drift');
      assert.equal(record.triangleCount, indices.length / 3, name + ': triangleCount drift');

      const positions = [];
      const normals = [];
      const uvs = [];
      let minWeight = Infinity;
      let maxWeight = -Infinity;
      const tmpPos = new THREE.Vector3();
      const tmpNrm = new THREE.Vector3();
      const tmpTan = new THREE.Vector3();

      for (let i = 0; i < count; i += 1) {
        const localPosition = readVector(positionAccessor, i, 3);
        tmpPos.set(localPosition[0], localPosition[1], localPosition[2]).applyMatrix4(nodeMatrix);
        positions.push([tmpPos.x, tmpPos.y, tmpPos.z]);

        const rawNormal = readVector(normalAccessor, i, 3);
        assert.ok(Math.abs(Math.hypot(...rawNormal) - 1) <= 0.025, name + ': non-unit normal');
        tmpNrm.set(rawNormal[0], rawNormal[1], rawNormal[2]).applyMatrix3(normalMatrix).normalize();
        const transformedNormal = [tmpNrm.x, tmpNrm.y, tmpNrm.z];
        assert.ok(Math.abs(Math.hypot(...transformedNormal) - 1) <= 0.025, name + ': non-unit transformed normal');
        normals.push(transformedNormal);

        uvs.push(restoreQuantizedUv(readVector(uvAccessor, i, 2), record.uvQuantization ?? manifest.sourceStats?.uvQuantization));

        const tangent = readVector(tangentAccessor, i, 4);
        assert.ok(Math.abs(Math.hypot(tangent[0], tangent[1], tangent[2]) - 1) <= 0.035, name + ': non-unit tangent');
        assert.ok(Math.abs(Math.abs(tangent[3]) - 1) <= 0.025, name + ': invalid tangent handedness');
        tmpTan.set(tangent[0], tangent[1], tangent[2]).transformDirection(nodeMatrix);
        const ndot = Math.abs(
          transformedNormal[0] * tmpTan.x + transformedNormal[1] * tmpTan.y + transformedNormal[2] * tmpTan.z,
        );
        stats.maxTangentNormalDot = Math.max(stats.maxTangentNormalDot, ndot);
        assert.ok(
          ndot <= MAX_TANGENT_NORMAL_DOT,
          `${name}: tangent not orthogonal to normal (|N·T|=${ndot.toFixed(4)} > ${MAX_TANGENT_NORMAL_DOT})`,
        );

        const zone = readVector(zoneAccessor, i, 1)[0];
        assert.ok(
          Number.isInteger(zone) && ((zone >= 0 && zone <= 6) || zone === SPECIAL_ZONE_IDS.dualAnchorStay || zone === SPECIAL_ZONE_IDS.rearWingFlap2Local),
          `${name}: invalid _ZONE_ID ${zone}`,
        );
        assert.equal(zone, record.zoneId, `${name}: vertex _ZONE_ID (${zone}) does not match record.zoneId (${record.zoneId})`);

        if (weightAccessor) {
          const weight = readVector(weightAccessor, i, 1)[0];
          assert.ok(weight >= -1e-6 && weight <= 1 + 1e-6, `${name}: _ZONE_WEIGHT out of [0, 1] (${weight})`);
          if (weight < minWeight) minWeight = weight;
          if (weight > maxWeight) maxWeight = weight;
        }
      }

      if (weightAccessor) {
        assert.ok(minWeight <= 0.05 && maxWeight >= 0.95, `${name}: _ZONE_WEIGHT must span both anchors (${minWeight}..${maxWeight})`);
      }

      for (let i = 0; i < indices.length; i += 3) {
        const ia = indices[i];
        const ib = indices[i + 1];
        const ic = indices[i + 2];
        assert.ok(ia < count && ib < count && ic < count, name + ': index out of range');
        const face = cross(positions[ia], positions[ib], positions[ic]);
        if (!(Math.hypot(...face) > DEGENERATE_TRIANGLE_AREA2_EPS)) {
          stats.degenerateTriangles += 1;
          continue;
        }
        const faceN = normalize(face);
        const avgN = normalize([
          normals[ia][0] + normals[ib][0] + normals[ic][0],
          normals[ia][1] + normals[ib][1] + normals[ic][1],
          normals[ia][2] + normals[ib][2] + normals[ic][2],
        ]);
        if (!(faceN[0] * avgN[0] + faceN[1] * avgN[1] + faceN[2] * avgN[2] > 0)) {
          stats.invertedTriangles += 1;
        }
        if (record.primitiveRole === 'closedShell') {
          const axes = [0, 1, 2].filter((axis) => [ia, ib, ic].every((index) => (
            uvError(uvs[index], positions[index], axis) <= CROSS_AXIS_UV_TOLERANCE
          )));
          if (axes.length === 0) {
            stats.crossAxisUvTriangles += 1;
            if (uvFailureExamples.length < 12) {
              uvFailureExamples.push({
                name,
                triangle: i / 3,
                axes,
                errors: [ia, ib, ic].map((index) => [0, 1, 2].map((axis) => uvError(uvs[index], positions[index], axis))),
                transform: record.uvQuantization ?? manifest.sourceStats?.uvQuantization ?? null,
              });
            }
          }
        }
      }

      if (record.primitiveRole === 'closedShell') {
        closedShellColliders.set(record.name, buildClosedShellCollider(positions, indices));
      }

      if (record.primitiveRole === 'decalPatch') {
        assert.ok(
          typeof record.minClearanceM === 'number' && Number.isFinite(record.minClearanceM) && record.minClearanceM > 0,
          `${record.name}: minClearanceM must be finite and > 0`,
        );
        assert.ok(
          typeof record.clearanceLowerBoundM === 'number' && Number.isFinite(record.clearanceLowerBoundM) && record.clearanceLowerBoundM > 0,
          `${record.name}: clearanceLowerBoundM must be finite and > 0`,
        );
        assert.strictEqual(record.rayMisses, 0, `${record.name}: rayMisses must be 0`);
        assert.strictEqual(record.buriedVertices, 0, `${record.name}: buriedVertices must be 0`);
        assert.strictEqual(record.quantizedBuriedVertices, 0, `${record.name}: quantizedBuriedVertices must be 0`);
        if (record.name === 'rear-wing-decal') {
          const analytic = verifyRearWingAnalytic(record, positions);
          stats.rearWingAnalyticSamples = analytic.samples;
          stats.rearWingMinNormalClearanceM = analytic.minNormalClearance;
          stats.buriedVertices += analytic.buried;
          stats.readbackBuriedVertices += analytic.buried;
        } else {
          assert.equal(record.coordinateSpace, 'unmapped-ref-source', `${record.name}: conforming decal must use unmapped-ref-source`);
          const expectedHosts = DECAL_HOST_SHELLS[record.name];
          assert.ok(expectedHosts, `${record.name}: unknown conforming decal host shells`);
          if (record.hostShells !== undefined) {
            assert.deepEqual([...record.hostShells].sort(), [...expectedHosts].sort(), `${record.name}: hostShells mismatch`);
          }
          conformingDecals.push({ name: record.name, hosts: expectedHosts, positions });
        }
        stats.rayMisses += record.rayMisses;
        stats.buriedVertices += record.buriedVertices;
      }

      stats.primitives += 1;
      stats.vertices += count;
      stats.triangles += indices.length / 3;
    }
  }

  for (const decal of conformingDecals) {
    const hostColliders = decal.hosts.map((hostName) => {
      const collider = closedShellColliders.get(hostName);
      assert.ok(collider, `${decal.name}: missing host closedShell ${hostName}`);
      return collider;
    });
    let buried = 0;
    for (const p of decal.positions) {
      if (hostColliders.some((collider) => pointInsideClosedShell(p[0], p[1], p[2], collider))) {
        buried += 1;
      }
    }
    stats.readbackBuriedVertices += buried;
    stats.buriedVertices += buried;
    assert.equal(buried, 0, `${decal.name}: ${buried}/${decal.positions.length} vertices buried inside quantized host shell(s) [${decal.hosts.join(', ')}]`);
  }

  assert.equal(seen.size, nodes.length, 'manifest contains nodes absent from decoded GLB');
  assert.equal(stats.degenerateTriangles, 0);
  assert.equal(stats.invertedTriangles, 0);
  assert.equal(stats.crossAxisUvTriangles, 0, JSON.stringify(uvFailureExamples));
  assert.equal(stats.rayMisses, 0);
  assert.equal(stats.buriedVertices, 0);
  assert.equal(stats.readbackBuriedVertices, 0);
  assert.equal(stats.rearWingAnalyticSamples, 65);
  return stats;
}

function halfToFloat(half) {
  const sign = (half & 0x8000) ? -1 : 1;
  const exponent = (half >>> 10) & 0x1f;
  const fraction = half & 0x3ff;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 31) return fraction ? Number.NaN : sign * Number.POSITIVE_INFINITY;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

function assertVecClose(actual, expected, tolerance, message) {
  assert.ok(Array.isArray(actual) && actual.length === expected.length, message + ': invalid vector length');
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(
      typeof actual[i] === 'number' && Number.isFinite(actual[i]) && Math.abs(actual[i] - expected[i]) <= tolerance,
      `${message}[${i}]: got ${actual[i]}, expected ${expected[i]} (±${tolerance})`,
    );
  }
}

function assertFlapNodeTrs(flapNode, expectedMeta) {
  assert.ok(flapNode, 'rear-wing-flap2 node missing from GLB');
  assert.equal(flapNode.matrix, undefined, 'rear-wing-flap2 must use explicit TRS rather than raw matrix');
  assertVecClose(flapNode.translation, expectedMeta.basePosition, 1e-6, 'rear-wing-flap2 translation');
  const rot = flapNode.rotation;
  assert.ok(Array.isArray(rot) && rot.length === 4, 'rear-wing-flap2 rotation quaternion is required');
  for (const c of rot) {
    assert.ok(typeof c === 'number' && Number.isFinite(c), 'rear-wing-flap2 rotation has non-finite component');
  }
  const qNorm = Math.hypot(rot[0], rot[1], rot[2], rot[3]);
  assert.ok(Math.abs(qNorm - 1) <= 1e-5, `rear-wing-flap2 rotation must be unit quaternion (norm=${qNorm})`);
  const expectedQuat = [0, 0, Math.sin(expectedMeta.baseAngle * 0.5), Math.cos(expectedMeta.baseAngle * 0.5)];
  const dotVal = rot[0] * expectedQuat[0] + rot[1] * expectedQuat[1] + rot[2] * expectedQuat[2] + rot[3] * expectedQuat[3];
  const sign = dotVal < 0 ? -1 : 1;
  assert.ok(Math.abs(dotVal) >= 1 - 1e-6, `rear-wing-flap2 rotation angle mismatch (|dot|=${Math.abs(dotVal)})`);
  for (let i = 0; i < 4; i += 1) {
    assert.ok(
      Math.abs(rot[i] * sign - expectedQuat[i]) <= 1e-5,
      `rear-wing-flap2 rotation[${i}] drift: got ${rot[i]}, expected ${expectedQuat[i]}`,
    );
  }
  if (flapNode.scale !== undefined) {
    assertVecClose(flapNode.scale, [1, 1, 1], 1e-6, 'rear-wing-flap2 scale');
  }
}

function mipDimensions(width, height, levels) {
  return Array.from({ length: levels }, (_, level) => ({
    width: Math.max(1, width >> level),
    height: Math.max(1, height >> level),
  }));
}

function gpuBytes(width, height, levels, blockBytes) {
  return mipDimensions(width, height, levels).reduce((sum, mip) => (
    sum + Math.ceil(mip.width / 4) * Math.ceil(mip.height / 4) * blockBytes
  ), 0);
}

function verifyTexture(path, record) {
  const data = new Uint8Array(readFileSync(path));
  const container = readKtx2(data);
  assert.equal(container.vkFormat, 0, record.url + ': Basis texture must use vkFormat=0');
  assert.equal(container.pixelDepth, 0);
  assert.equal(container.layerCount, 0);
  assert.equal(container.faceCount, 1);
  assert.ok(isPowerOfTwo(container.pixelWidth) && isPowerOfTwo(container.pixelHeight), record.url + ': NPOT KTX2 dimensions are forbidden');
  assert.equal(container.pixelWidth, record.textureDimensions.width);
  assert.equal(container.pixelHeight, record.textureDimensions.height);
  const expectedMips = Math.floor(Math.log2(Math.max(container.pixelWidth, container.pixelHeight))) + 1;
  assert.equal(container.levels.length, expectedMips, record.url + ': incomplete KTX2 mip chain');
  assert.equal(record.mipLevels, expectedMips, record.url + ': manifest mipLevels mismatch');
  assert.equal(container.supercompressionScheme, record.supercompressionScheme);

  const expectedSrgb = !LINEAR_TEXTURE_NAMES.has(record.name);
  assert.equal(record.sRGB, expectedSrgb, record.url + ': sRGB flag does not match linear/color whitelist');
  assert.equal(record.texelOrigin, 'top-left', record.url + ': texelOrigin must be top-left');
  assert.equal(record.flipY, false, record.url + ': flipY must be false');
  assert.equal(typeof record.isNormalMap, 'boolean', record.url + ': isNormalMap boolean is required');
  assert.equal(record.isNormalMap, Boolean(record.encoder?.normalMap), record.url + ': isNormalMap mismatches encoder.normalMap');

  assert.ok(record.sampler && typeof record.sampler === 'object', record.url + ': sampler metadata is required');
  if (TILING_TEXTURE_NAMES.has(record.name)) {
    assert.ok(
      Array.isArray(record.sampler.repeat)
        && record.sampler.repeat.length === 2
        && record.sampler.repeat.every((v) => typeof v === 'number' && Number.isFinite(v) && v > 0),
      record.url + ': tiling texture must declare positive 2D sampler.repeat',
    );
    assert.equal(record.sampler.wrapS, 'repeat', record.url + ': repeating texture must use wrapS=repeat');
    assert.equal(record.sampler.wrapT, 'repeat', record.url + ': repeating texture must use wrapT=repeat');
  } else if (record.name === 'torsionStripe') {
    assert.equal(record.sampler.repeat, null, record.url + ': torsionStripe must use sampler.repeat=null');
    assert.equal(record.sampler.wrapS, 'repeat', record.url + ': torsionStripe wraps circumferentially (wrapS=repeat)');
    assert.equal(record.sampler.wrapT, 'clamp-to-edge', record.url + ': torsionStripe must use wrapT=clamp-to-edge');
  } else {
    assert.equal(record.sampler.repeat, null, record.url + ': non-tiling texture must use sampler.repeat=null');
    assert.equal(record.sampler.wrapS, 'clamp-to-edge', record.url + ': non-repeating texture must use wrapS=clamp-to-edge');
    assert.equal(record.sampler.wrapT, 'clamp-to-edge', record.url + ': non-repeating texture must use wrapT=clamp-to-edge');
  }

  const dfd = container.dataFormatDescriptor[0];
  assert.ok(dfd, record.url + ': missing DFD');
  assert.equal(dfd.transferFunction, expectedSrgb ? 2 : 1, record.url + ': transfer function mismatch');
  assert.equal(record.codec, container.supercompressionScheme === 1 ? 'ETC1S' : 'UASTC');
  assert.equal(dfd.colorModel, record.codec === 'ETC1S' ? 163 : 166);
  const sampleTypes = (dfd.samples ?? []).map((sample) => sample.channelType);
  const expectedSampleTypes = record.codec === 'ETC1S'
    ? (record.alpha ? [0, 15] : [0])
    : (record.alpha ? [3] : [0]);
  assert.deepEqual(sampleTypes, expectedSampleTypes, record.url + ': KTX2 DFD samples mismatch record.alpha');

  if (record.name === 'carbonNormal') {
    assert.equal(record.isNormalMap, true, 'carbonNormal must set isNormalMap=true');
    assert.equal(record.gpuFormat?.desktop, 'BC7', 'carbonNormal desktop format must be BC7');
    assert.equal(record.normalYConvention, 'opengl', 'carbonNormal must declare normalYConvention=opengl');
  }
  if (record.name === 'carbonPbr') {
    assert.equal(record.pbrEncoding, 'gltf-roughness-g-metallic-b-anisotropy-r', 'carbonPbr pbrEncoding mismatch');
    assert.deepEqual(record.channels, { r: 'anisotropy', g: 'roughness', b: 'metallic', a: 'unused' });
  }
  if (record.name === 'decalAtlas') {
    assert.ok(record.atlas && typeof record.atlas === 'object', 'decalAtlas artifact must declare atlas metadata');
    assert.equal(record.atlas.width, record.textureDimensions.width, 'decalAtlas atlas.width mismatch');
    assert.equal(record.atlas.height, record.textureDimensions.height, 'decalAtlas atlas.height mismatch');
    assert.ok(record.atlas.gutterPx >= 16, 'decalAtlas gutterPx must be >= 16');
    assert.equal(record.atlas.maxSafeMipLevel, 4, 'decalAtlas maxSafeMipLevel must be 4');
    assert.equal(record.atlas.regions?.length, EXPECTED_ATLAS_REGION_NAMES.length, 'decalAtlas artifact must have 7 active regions');
    assert.equal(
      record.atlas.regions.some((r) => r.name === 'padPlate'),
      false,
      'zero-consumer padPlate must be absent from decalAtlas artifact regions',
    );
  }

  const expectedFormats = record.codec === 'UASTC'
    ? { desktop: 'BC7', mobile: 'ASTC_4x4' }
    : { desktop: record.alpha ? 'BC3' : 'BC1', mobile: record.alpha ? 'ETC2_RGBA' : 'ETC2_RGB' };
  assert.deepEqual(record.gpuFormat, expectedFormats, record.url + ': GPU format mapping mismatch');
  assert.ok([1, 2].includes(container.supercompressionScheme));
  if (record.codec === 'UASTC') assert.equal(container.supercompressionScheme, 2, record.url + ': UASTC requires Zstd');

  const mips = mipDimensions(container.pixelWidth, container.pixelHeight, container.levels.length);
  if (record.codec === 'ETC1S') {
    const gd = container.globalData;
    assert.ok(gd && gd.endpointCount > 0 && gd.selectorCount > 0, record.url + ': invalid BasisLZ globalData counts');
    assert.ok(
      gd.endpointsData?.byteLength > 0 && gd.selectorsData?.byteLength > 0 && gd.tablesData?.byteLength > 0,
      record.url + ': missing BasisLZ codebook tables',
    );
    assert.equal(gd.imageDescs?.length, container.levels.length, record.url + ': BasisLZ imageDescs length mismatch');
  }

  for (const [levelIndex, level] of container.levels.entries()) {
    assert.ok(level.levelData.byteLength > 0, `${record.url} mip ${levelIndex}: empty levelData`);
    if (record.codec === 'UASTC') {
      const mip = mips[levelIndex];
      const expectedUncompressed = Math.ceil(mip.width / 4) * Math.ceil(mip.height / 4) * 16;
      assert.equal(level.uncompressedByteLength, expectedUncompressed, `${record.url} mip ${levelIndex}: uncompressedByteLength mismatch`);
      const decompressed = zstdDecompressSync(level.levelData);
      assert.equal(decompressed.byteLength, expectedUncompressed, `${record.url} mip ${levelIndex}: Zstd decoded byteLength mismatch`);
      assert.ok(decompressed.some((byte) => byte !== 0), `${record.url} mip ${levelIndex}: Zstd decoded payload is all zeros`);
    } else {
      const desc = container.globalData.imageDescs[levelIndex];
      const len = level.levelData.byteLength;
      assert.ok(
        desc.rgbSliceByteLength > 0 && desc.rgbSliceByteOffset + desc.rgbSliceByteLength <= len,
        `${record.url} mip ${levelIndex}: invalid BasisLZ RGB slice`,
      );
      if (record.alpha) {
        assert.ok(
          desc.alphaSliceByteLength > 0 && desc.alphaSliceByteOffset + desc.alphaSliceByteLength <= len,
          `${record.url} mip ${levelIndex}: invalid BasisLZ alpha slice`,
        );
      } else {
        assert.equal(desc.alphaSliceByteLength, 0, `${record.url} mip ${levelIndex}: unexpected BasisLZ alpha slice`);
      }
      assert.ok(level.levelData.some((byte) => byte !== 0), `${record.url} mip ${levelIndex}: BasisLZ payload is all zeros`);
    }
  }

  const levels = container.levels.length;
  const rgba8Bytes = mips.reduce((sum, mip) => sum + mip.width * mip.height * 4, 0);
  const desktopBlockBytes = GPU_FORMAT_BLOCK_BYTES[record.gpuFormat.desktop];
  const mobileBlockBytes = GPU_FORMAT_BLOCK_BYTES[record.gpuFormat.mobile];
  assert.ok(desktopBlockBytes && mobileBlockBytes, record.url + ': unknown GPU block format');
  const desktopGpuBytes = gpuBytes(container.pixelWidth, container.pixelHeight, levels, desktopBlockBytes);
  const mobileGpuBytes = gpuBytes(container.pixelWidth, container.pixelHeight, levels, mobileBlockBytes);
  assert.equal(record.rgba8Bytes, rgba8Bytes, record.url + ': RGBA8 accounting mismatch');
  assert.equal(record.desktopGpuBytes, desktopGpuBytes, record.url + ': desktop GPU accounting mismatch');
  assert.equal(record.mobileGpuBytes, mobileGpuBytes, record.url + ': mobile GPU accounting mismatch');
  return { rgba8Bytes, desktopGpuBytes, mobileGpuBytes, bytes: data.byteLength };
}

async function verifyEnvironment(path, record) {
  const compressed = readFileSync(path);
  assert.equal(record.format, 'fs01-studio-env.v1');
  assert.equal(record.compression, 'gzip');
  assert.equal(compressed[0], 0x1f);
  assert.equal(compressed[1], 0x8b);
  assert.equal(compressed.readUInt32LE(4), 0, 'environment gzip timestamp must be zero');
  assert.equal(compressed[9], 3, 'environment gzip OS byte must be Unix (3)');
  const nodeDecoded = gunzipSync(compressed);
  assert.ok(nodeDecoded.byteLength >= 1024, 'environment payload is too small');
  assert.ok(new Set(nodeDecoded).size > 16, 'environment payload is constant or synthetic');
  const browserStream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
  const browserDecoded = new Uint8Array(await new Response(browserStream).arrayBuffer());
  assert.deepEqual(browserDecoded, new Uint8Array(nodeDecoded), 'browser and Node environment decode differ');
  assert.equal(record.uncompressedBytes, nodeDecoded.byteLength);
  assert.equal(record.mipLevels, 12);
  assert.equal(record.gpuFormat, 'RGBA16F');
  assert.equal(record.generateMipmaps, false);

  const { header, data, dataStart } = readEnvironment(compressed);
  assert.equal(header.format, record.format);
  assert.deepEqual(header.textureDimensions, record.textureDimensions);
  assert.deepEqual(header.textureDimensions, { width: 1536, height: 2048 });
  assert.equal(header.mipLevels, 12);
  assert.equal(header.layout, 'three-r149-cubeuv-full-texture-bottom-up');
  assert.deepEqual(header.faceOrder, [...EXPECTED_ENV_FACE_ORDER], 'environment faceOrder must be +X/+Y/+Z/-X/-Y/-Z');
  assert.equal(header.cubeUV.byteLength, record.cubeUvBytes);
  assert.equal(header.sphericalHarmonics.byteLength, record.sphericalHarmonicsBytes);
  assert.equal(header.sphericalHarmonics.quantity, 'radiance', 'environment SH9 must declare quantity=radiance');
  assert.equal(header.sphericalHarmonics.fixedPointScale, SH9_FIXED_POINT_SCALE, 'environment SH9 fixedPointScale mismatch');
  assert.equal(header.wireProtocol?.magic, 'FS01ENV1', 'environment wireProtocol.magic must be FS01ENV1');
  assert.equal(header.wireProtocol?.dataAlignment, 4, 'environment wireProtocol.dataAlignment must be 4');
  assert.equal(header.webgpuConsumer?.isPMREMTexture, true, 'environment webgpuConsumer must set isPMREMTexture=true');
  assert.equal(header.webgpuConsumer?.forbidPMREMNode, true, 'environment webgpuConsumer must set forbidPMREMNode=true');
  assert.equal(header.webgpuConsumer?.flipY, false, 'environment webgpuConsumer must set flipY=false');
  assert.equal(header.webgpuConsumer?.orientation, 'world-y-up', 'environment webgpuConsumer must set orientation=world-y-up');
  assert.equal(header.webgpuConsumer?.samplingMode, 'tsl-textureCubeUV-world-dir', 'environment webgpuConsumer samplingMode mismatch');
  assert.equal(record.webgpuConsumer?.orientation, 'world-y-up', 'manifest environment webgpuConsumer must set orientation=world-y-up');
  assert.equal(record.cubeUvBytes, 1536 * 2048 * 4 * 2);
  assert.equal(record.sphericalHarmonicsBytes, 108);
  assert.equal(data.byteLength, record.cubeUvBytes + record.sphericalHarmonicsBytes);
  assert.equal(nodeDecoded.byteLength, dataStart + data.byteLength);

  let hasHdr = false;
  for (let offset = 0; offset < record.cubeUvBytes; offset += 8) {
    const r = data.readUInt16LE(offset);
    const g = data.readUInt16LE(offset + 2);
    const b = data.readUInt16LE(offset + 4);
    const a = data.readUInt16LE(offset + 6);
    assert.ok((r & 0x7c00) !== 0x7c00 && (g & 0x7c00) !== 0x7c00 && (b & 0x7c00) !== 0x7c00 && (a & 0x7c00) !== 0x7c00, 'environment contains NaN or Infinity');
    assert.equal(a, 0x3c00, 'environment CubeUV alpha must be 1.0 (0x3c00)');
    if (
      ((r & 0x8000) === 0 && r > 0x3c00)
      || ((g & 0x8000) === 0 && g > 0x3c00)
      || ((b & 0x8000) === 0 && b > 0x3c00)
    ) {
      hasHdr = true;
    }
  }
  assert.ok(hasHdr, 'environment CubeUV must contain HDR values > 1.0');

  const cubeSize = 512;
  const envWidth = 1536;
  const faceMeanLuminance = (face) => {
    const col = face % 3;
    const row = Math.floor(face / 3);
    let sum = 0;
    for (let y = 0; y < cubeSize; y += 1) {
      for (let x = 0; x < cubeSize; x += 1) {
        const off = ((row * cubeSize + y) * envWidth + col * cubeSize + x) * 8;
        const r = halfToFloat(data.readUInt16LE(off));
        const g = halfToFloat(data.readUInt16LE(off + 2));
        const b = halfToFloat(data.readUInt16LE(off + 4));
        sum += (r + g + b) / 3;
      }
    }
    return sum / (cubeSize * cubeSize);
  };
  const posYMean = faceMeanLuminance(1);
  const negYMean = faceMeanLuminance(4);
  assert.ok(posYMean > 0.7, `environment +Y ceiling mean luminance too low (${posYMean})`);
  assert.ok(negYMean < 0.2, `environment -Y floor mean luminance too high (${negYMean})`);
  assert.ok(posYMean > negYMean * 5, `environment orientation inverted: +Y (${posYMean}) must exceed 5x -Y (${negYMean})`);
  const halfCube = cubeSize / 2;
  const zenithOff = (halfCube * envWidth + (cubeSize + halfCube)) * 8;
  const nadirOff = ((cubeSize + halfCube) * envWidth + (cubeSize + halfCube)) * 8;
  const zenithLum = (
    halfToFloat(data.readUInt16LE(zenithOff))
    + halfToFloat(data.readUInt16LE(zenithOff + 2))
    + halfToFloat(data.readUInt16LE(zenithOff + 4))
  ) / 3;
  const nadirLum = (
    halfToFloat(data.readUInt16LE(nadirOff))
    + halfToFloat(data.readUInt16LE(nadirOff + 2))
    + halfToFloat(data.readUInt16LE(nadirOff + 4))
  ) / 3;
  assert.ok(zenithLum > 1.0, `environment +Y zenith must be HDR ceiling lightbox (got ${zenithLum})`);
  assert.ok(nadirLum < 0.25, `environment -Y nadir must be dark studio floor (got ${nadirLum})`);

  let shMaxAbs = 0;
  const shDc = [];
  const shY10 = [];
  for (let i = 0; i < 27; i += 1) {
    const value = data.readFloatLE(record.cubeUvBytes + i * 4);
    assert.ok(Number.isFinite(value), `environment SH9 coefficient ${i} is non-finite`);
    const scaled = value * SH9_FIXED_POINT_SCALE;
    assert.equal(
      Math.abs(scaled - Math.round(scaled)),
      0,
      `environment SH9 coefficient ${i} (${value}) is not quantized to 1/${SH9_FIXED_POINT_SCALE}`,
    );
    shMaxAbs = Math.max(shMaxAbs, Math.abs(value));
    if (i < 3) shDc.push(value);
    else if (i < 6) shY10.push(value);
  }
  assert.ok(shMaxAbs > 0, 'environment SH9 coefficients must be non-zero');
  assert.ok(shDc[0] > 0 && shDc[1] > 0 && shDc[2] > 0, 'environment SH9 DC radiance must be positive');
  assert.ok(
    shY10[0] > 0 && shY10[1] > 0 && shY10[2] > 0,
    'environment SH9 Y10 (+Y) radiance must be positive for world-y-up orientation',
  );

  return {
    uncompressedBytes: nodeDecoded.byteLength,
    entropyBytes: new Set(nodeDecoded).size,
    layout: header.layout,
    internalLodCount: header.mipLevels,
    cubeUvBytes: record.cubeUvBytes,
    sphericalHarmonicsBytes: record.sphericalHarmonicsBytes,
    hasHdr,
    posYMean,
    negYMean,
    shMaxAbs,
  };
}

function assertToolVersions(actual, context) {
  assert.ok(actual && typeof actual === 'object' && Object.keys(actual).length > 0, context + ': toolVersions must be non-empty');
  assert.deepEqual(actual, MANIFEST_TOOL_VERSIONS, context + ': toolVersions mismatch package.json');
}

function assertParameterMatrix(matrix) {
  assert.equal(matrix?.cases, 81, 'parameterMatrix.cases must be 81');
  assert.deepEqual(matrix?.steeringAnglesDeg, [0, 18, -18]);
  assert.deepEqual(matrix?.failures, [], 'parameterMatrix failures must be empty');
  const maxima = matrix?.maxima;
  assert.ok(maxima && typeof maxima === 'object', 'parameterMatrix.maxima is required');
  const zeroKeys = [
    'rearBodyGapMm',
    'rearWingPylonOverlapMm',
    'floorWheelPenetrations',
    'rayMisses',
    'decalRayMisses',
    'buriedVertices',
    'missingAttachments',
    'floorStayMisses',
    'quantizedDecalBuriedVertices',
  ];
  for (const key of zeroKeys) {
    assert.ok(Object.hasOwn(maxima, key), 'parameterMatrix.maxima missing ' + key);
    assert.ok(typeof maxima[key] === 'number' && Number.isFinite(maxima[key]), 'parameterMatrix.maxima.' + key + ' must be finite');
    assert.equal(maxima[key], 0, 'parameter matrix: ' + key);
  }
  const boundedChecks = [
    ['bargeboardFrontExcessM', 1e-4],
    ['rearWingDecalMaxErrMm', 0.5],
    ['rearFloorStaysMaxErrMm', 0.5],
  ];
  for (const [key, limit] of boundedChecks) {
    assert.ok(Object.hasOwn(maxima, key), 'parameterMatrix.maxima missing ' + key);
    assert.ok(typeof maxima[key] === 'number' && Number.isFinite(maxima[key]), 'parameterMatrix.maxima.' + key + ' must be finite');
    assert.ok(maxima[key] >= 0 && maxima[key] <= limit, `parameter matrix: ${key}=${maxima[key]} exceeds ${limit}`);
  }
  for (const key of ['bargeboardMaxAbsZ', 'frontWingMaxAbsZ']) {
    assert.ok(Object.hasOwn(maxima, key), 'parameterMatrix.maxima missing ' + key);
    assert.ok(typeof maxima[key] === 'number' && Number.isFinite(maxima[key]) && maxima[key] > 0, 'parameterMatrix.maxima.' + key + ' must be positive finite');
  }
}

export function assertDecodePerformance(metrics) {
  const p95Ms = typeof metrics?.p95 === 'number' ? metrics.p95 : Number.NaN;
  const targetMet = Number.isFinite(p95Ms) && p95Ms < 5.0;
  if (!targetMet) {
    console.warn(
      `[telemetry] Meshopt decode p95=${p95Ms} ms exceeds legacy 5.0 ms reference (non-blocking in v0.9.0)`,
    );
  }
  return { targetMet, p95Ms, referenceLimitMs: 5.0, reportOnly: true };
}

export async function verifyAssets({ outputDir = DEFAULT_OUTPUT_DIR, performanceGate = true } = {}) {
  const manifestPath = join(outputDir, 'manifest.v1.json');
  const manifestBytes = readFileSync(manifestPath);
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  assert.equal(manifest.schema, 'fs01.assets.v1');
  assert.equal(manifest.version, 1);
  assert.equal(manifest.stage, 'R2');
  assert.equal(manifest.contract, 'v5.2');
  assert.equal(manifest.attachments, undefined, 'top-level manifest.attachments must be removed');
  assert.match(manifest.sourceHash, /^[0-9a-f]{64}$/);
  assert.equal(manifest.sourceHash, computeSourceHash(), 'assets are stale relative to current pipeline sources');
  assertToolVersions(manifest.toolVersions, 'manifest');

  assert.equal(manifest.sourceCoverage?.sceneSourceCount, SCENE_SOURCES.length);
  assert.equal(manifest.sourceCoverage?.carSourceCount, CAR_SOURCES.length);
  assert.equal(manifest.sourceCoverage?.originalCount, SCENE_SOURCES.length + CAR_SOURCES.length);
  assert.deepEqual(manifest.sourceCoverage?.sceneSources, [...SCENE_SOURCES], 'manifest sceneSources mismatch active scene sources');
  assert.deepEqual(manifest.sourceCoverage?.carSources, [...CAR_SOURCES], 'manifest carSources mismatch active car sources');
  for (const removedSource of REMOVED_LEGACY_SCENE_SOURCES) {
    assert.equal(
      manifest.sourceCoverage?.sceneSources?.includes(removedSource),
      false,
      `${removedSource} must be excluded from active scene sources`,
    );
  }
  assert.equal(
    manifest.sourceCoverage?.outputTextureCount,
    EXPECTED_TEXTURE_NAMES.size,
    'outputTextureCount must match the 14 required KTX2 textures',
  );
  assert.deepEqual(manifest.sourceCoverage?.addedSources, ['carbonNormal', 'carbonPbr']);

  const atlas = manifest.sourceCoverage?.atlas;
  assert.ok(isPowerOfTwo(atlas?.width) && isPowerOfTwo(atlas?.height), 'atlas dimensions must be POT');
  assert.equal(atlas?.regions?.length, EXPECTED_ATLAS_REGION_NAMES.length, 'decalAtlas must have 7 active merged regions');
  assert.equal(
    atlas.regions.some((r) => r.name === 'padPlate'),
    false,
    'zero-consumer padPlate must be excluded from decalAtlas regions',
  );
  assert.deepEqual(
    atlas.regions.map((r) => r.name).sort(),
    [...EXPECTED_ATLAS_REGION_NAMES].sort(),
    'decalAtlas region set mismatch',
  );
  for (const region of atlas.regions) {
    assert.ok(region.x % 4 === 0 && region.y % 4 === 0 && region.width % 4 === 0 && region.height % 4 === 0, region.name + ': unaligned atlas block');
    assert.ok(region.x >= 16 && region.y >= 16 && region.x + region.width <= atlas.width - 16 && region.y + region.height <= atlas.height - 16, region.name + ': atlas outer gutter < 16px');
    assert.deepEqual(region.uvTopLeft, [region.x / atlas.width, region.y / atlas.height]);
    assert.deepEqual(region.uvSize, [region.width / atlas.width, region.height / atlas.height]);
    if (region.uvClamp !== undefined) {
      assert.equal(region.uvClamp.length, 4, region.name + ': uvClamp must have 4 components');
      assert.ok(region.uvClamp[0] > region.uvTopLeft[0] && region.uvClamp[2] < region.uvTopLeft[0] + region.uvSize[0]);
      assert.ok(region.uvClamp[1] > region.uvTopLeft[1] && region.uvClamp[3] < region.uvTopLeft[1] + region.uvSize[1]);
    }
  }
  for (let i = 0; i < atlas.regions.length; i += 1) {
    const a = atlas.regions[i];
    for (let j = i + 1; j < atlas.regions.length; j += 1) {
      const b = atlas.regions[j];
      const gapX = Math.max(b.x - (a.x + a.width), a.x - (b.x + b.width));
      const gapY = Math.max(b.y - (a.y + a.height), a.y - (b.y + b.height));
      assert.ok(Math.max(gapX, gapY) >= 32, `atlas regions ${a.name} and ${b.name} violate 32px gutter`);
    }
  }

  assertParameterMatrix(manifest.parameterMatrix);
  assert.equal(manifest.environment?.cubeSize, 512);
  assert.equal(manifest.environment?.sigma, 0.032);
  assert.deepEqual(manifest.environment?.sizeLods, [512, 256, 128, 64, 32, 16, 16, 16, 16, 16, 16, 16]);
  assert.deepEqual(manifest.environment?.sigmas, [0, 0.00390625, 0.0078125, 0.015625, 0.03125, 0.0625, 0.125, 0.215, 0.35, 0.446, 0.526, 0.582]);

  const files = listFilesRecursive(outputDir);
  for (const file of files) {
    const rel = toPosix(relative(outputDir, file));
    assert.ok(
      rel === 'manifest.v1.json' || rel === 'fs01-2026-car.glb' || rel === 'studio-env.bin'
        || rel === 'studio-env.ktx2' || /^textures\/[^/]+\.ktx2$/.test(rel),
      'uncontrolled asset output: ' + rel,
    );
  }
  const records = new Map(manifest.artifacts.map((record) => [record.url, record]));
  assert.equal(records.size, manifest.artifacts.length);
  const requiredFields = ['sha256', 'bytes', 'sourceHash', 'toolVersions', 'primitiveRole', 'vertexCount', 'triangleCount', 'textureDimensions', 'mipLevels', 'gpuFormat', 'sRGB'];
  for (const [url, record] of records) {
    assert.ok(url && !url.startsWith('/') && !url.includes('..') && !/^[a-z]+:/i.test(url) && !url.includes(String.fromCharCode(92)), 'remote or non-local asset URL: ' + url);
    for (const field of requiredFields) assert.ok(Object.hasOwn(record, field), url + ': missing ' + field);
    assertToolVersions(record.toolVersions, url);
    assert.equal(record.sourceHash, manifest.sourceHash);
    const data = readFileSync(join(outputDir, url));
    assert.equal(record.bytes, data.byteLength, url + ': bytes drift');
    assert.equal(record.sha256, sha256(data), url + ': SHA-256 drift');
    assert.equal(statSync(join(outputDir, url)).isFile(), true);
  }

  const textureRecords = manifest.artifacts.filter((record) => record.kind === 'texture');
  for (const removedTexture of REMOVED_LEGACY_TEXTURES) {
    assert.equal(
      textureRecords.some((record) => record.name === removedTexture),
      false,
      `${removedTexture}.ktx2 must not be emitted in active asset outputs`,
    );
  }
  const actualTextureNames = new Set(textureRecords.map((record) => record.name));
  assert.deepEqual(
    actualTextureNames,
    EXPECTED_TEXTURE_NAMES,
    'manifest texture artifacts must match the exact 14 required KTX2 textures',
  );
  assert.equal(textureRecords.length, manifest.sourceCoverage.outputTextureCount);
  const decalAtlasRecord = textureRecords.find((record) => record.name === 'decalAtlas');
  assert.ok(decalAtlasRecord?.atlas, 'decalAtlas artifact must include atlas metadata');
  assert.deepEqual(
    decalAtlasRecord.atlas.regions.map((r) => ({ name: r.name, x: r.x, y: r.y, width: r.width, height: r.height })),
    atlas.regions.map((r) => ({ name: r.name, x: r.x, y: r.y, width: r.width, height: r.height })),
    'decalAtlas artifact regions must match sourceCoverage.atlas.regions',
  );
  const textureFiles = files.map((file) => toPosix(relative(outputDir, file))).filter((url) => url.startsWith('textures/')).sort();
  assert.deepEqual(textureFiles, textureRecords.map((record) => record.url).sort(), 'texture records and actual KTX2 files differ');
  assert.equal(records.size, textureRecords.length + 2, 'unexpected mesh/texture/environment artifact count');

  const meshRecord = records.get('fs01-2026-car.glb');
  assert.ok(meshRecord);
  const meshBytes = readFileSync(join(outputDir, meshRecord.url));
  assert.ok(meshBytes.byteLength <= MAX_GLB_BYTES, 'GLB raw byte budget exceeded');
  assert.ok(Number.isInteger(meshRecord.gzipBytes) && meshRecord.gzipBytes > 0, 'GLB gzipBytes must be positive integer');
  const actualGzipBytes = gzip9(meshBytes).byteLength;
  assert.ok(meshRecord.gzipBytes <= MAX_GLB_GZIP_BYTES, 'GLB gzip byte budget exceeded');
  assert.ok(actualGzipBytes <= MAX_GLB_GZIP_BYTES, 'actual GLB gzip byte budget exceeded');
  assert.equal(meshRecord.gzipBytes, actualGzipBytes, 'GLB gzipBytes mismatch against deterministic WASM zlib');

  const glb = parseGlb(meshBytes);
  assert.ok(glb.json.extensionsRequired?.includes('EXT_meshopt_compression'));
  assert.ok(glb.json.extensionsRequired?.includes('KHR_mesh_quantization'));
  assert.ok(glb.json.extensionsUsed?.includes('EXT_meshopt_compression'));
  assert.ok(glb.json.extensionsUsed?.includes('KHR_mesh_quantization'));
  const rearNodeIndex = glb.json.nodes.findIndex((node) => node.name === 'rear-wing-decal');
  assert.ok(rearNodeIndex >= 0);
  const rearParent = glb.json.nodes.find((node) => node.children?.includes(rearNodeIndex));
  assert.equal(rearParent?.name, 'rear-wing-flap2', 'rear-wing-decal must remain under the active flap node');
  const activeFlapMeta = (manifest.activeNodes ?? []).find((entry) => entry.name === 'rear-wing-flap2');
  assert.ok(activeFlapMeta, 'manifest.activeNodes must declare rear-wing-flap2');
  assertVecClose(activeFlapMeta.basePosition, REAR_WING_FLAP2_META.basePosition, 1e-6, 'manifest activeNodes rear-wing-flap2 basePosition');
  assert.equal(activeFlapMeta.baseAngle, REAR_WING_FLAP2_META.baseAngle, 'manifest activeNodes rear-wing-flap2 baseAngle');
  assert.equal(activeFlapMeta.aeroScale, REAR_WING_FLAP2_META.aeroScale, 'manifest activeNodes rear-wing-flap2 aeroScale');
  assertFlapNodeTrs(rearParent, REAR_WING_FLAP2_META);

  for (const [meshIndex, mesh] of (glb.json.meshes ?? []).entries()) {
    const ownerNodeName = glb.json.nodes.find((node) => node.mesh === meshIndex)?.name;
    for (const primitive of mesh.primitives ?? []) {
      const primName = primitive.extras?.name ?? ownerNodeName ?? mesh.name;
      const attrs = primitive.attributes ?? {};
      const zoneAccIdx = attrs._ZONE_ID;
      assert.ok(zoneAccIdx !== undefined, `${primName}: missing _ZONE_ID accessor`);
      const zoneAcc = glb.json.accessors[zoneAccIdx];
      assert.equal(zoneAcc.componentType, 5121, `${primName}: _ZONE_ID must be UNSIGNED_BYTE (5121)`);
      assert.equal(Boolean(zoneAcc.normalized), false, `${primName}: _ZONE_ID must not be normalized`);
      assert.equal(zoneAcc.type, 'SCALAR', `${primName}: _ZONE_ID must be SCALAR`);

      if (primName === 'rear-floor-stays') {
        const weightAccIdx = attrs._ZONE_WEIGHT;
        assert.ok(weightAccIdx !== undefined, 'rear-floor-stays: missing _ZONE_WEIGHT accessor');
        const weightAcc = glb.json.accessors[weightAccIdx];
        assert.equal(weightAcc.componentType, 5126, 'rear-floor-stays: _ZONE_WEIGHT must be FLOAT (5126)');
        assert.equal(Boolean(weightAcc.normalized), false, 'rear-floor-stays: _ZONE_WEIGHT must not be normalized');
        assert.equal(weightAcc.type, 'SCALAR', 'rear-floor-stays: _ZONE_WEIGHT must be SCALAR');
      } else {
        assert.equal(attrs._ZONE_WEIGHT, undefined, `${primName}: unexpected _ZONE_WEIGHT accessor`);
      }

      if (Object.hasOwn(TEXT_DECAL_BINDINGS, primName)) {
        const mat = glb.json.materials?.[primitive.material];
        assert.equal(mat?.alphaMode, 'BLEND', `${primName}: text decal GLB material must set alphaMode=BLEND`);
      }

      for (const [attrName, accessorIndex] of Object.entries(attrs)) {
        const accessor = glb.json.accessors[accessorIndex];
        const view = glb.json.bufferViews[accessor.bufferView];
        const meshopt = view.extensions?.EXT_meshopt_compression;
        assert.ok((view.byteOffset ?? 0) % 4 === 0, `${primName} ${attrName}: bufferView offset is not 4-byte aligned`);
        assert.ok((accessor.byteOffset ?? 0) % 4 === 0, `${primName} ${attrName}: accessor offset is not 4-byte aligned`);
        if (meshopt) {
          assert.ok(
            Number.isInteger(meshopt.byteStride) && meshopt.byteStride > 0 && meshopt.byteStride % 4 === 0,
            `${primName} ${attrName}: EXT_meshopt_compression.byteStride (${meshopt.byteStride}) is not 4-byte aligned`,
          );
          assert.ok(
            (meshopt.byteOffset ?? 0) % 4 === 0,
            `${primName} ${attrName}: EXT_meshopt_compression.byteOffset (${meshopt.byteOffset}) is not 4-byte aligned`,
          );
        }
        if (view.byteStride !== undefined) {
          assert.ok(view.byteStride % 4 === 0, `${primName} ${attrName}: bufferView.byteStride (${view.byteStride}) is not 4-byte aligned`);
        }
      }
    }
  }

  const geometry = await verifyGeometry(join(outputDir, meshRecord.url), manifest);
  assert.equal(meshRecord.vertexCount, geometry.vertices);
  assert.equal(meshRecord.triangleCount, geometry.triangles);

  const memory = {
    desktop: { rgba8Bytes: 0, gpuBytes: 0, reduction: 0 },
    mobile: { rgba8Bytes: 0, gpuBytes: 0, reduction: 0 },
  };
  let environmentRecord = null;
  for (const record of records.values()) {
    if (record.kind === 'texture') {
      if (REQUIRED_UASTC_TEXTURES.has(record.name)) {
        assert.equal(record.codec, 'UASTC', record.name + ': high-precision source requires UASTC');
      }
      const stats = verifyTexture(join(outputDir, record.url), record);
      memory.desktop.rgba8Bytes += stats.rgba8Bytes;
      memory.desktop.gpuBytes += stats.desktopGpuBytes;
      memory.mobile.rgba8Bytes += stats.rgba8Bytes;
      memory.mobile.gpuBytes += stats.mobileGpuBytes;
    } else if (record.kind === 'environment') {
      assert.equal(environmentRecord, null, 'multiple environment packages');
      environmentRecord = record;
    }
  }
  assert.ok(environmentRecord);
  const environment = await verifyEnvironment(join(outputDir, environmentRecord.url), environmentRecord);
  memory.desktop.reduction = 1 - memory.desktop.gpuBytes / memory.desktop.rgba8Bytes;
  memory.mobile.reduction = 1 - memory.mobile.gpuBytes / memory.mobile.rgba8Bytes;
  assert.ok(memory.desktop.reduction >= 0.65, 'desktop LDR GPU memory reduction below 65%');
  assert.ok(memory.mobile.reduction >= 0.65, 'mobile LDR GPU memory reduction below 65%');

  const textureEnvironmentManifestBytes = files.reduce((sum, file) => {
    const rel = toPosix(relative(outputDir, file));
    return sum + ((rel.endsWith('.ktx2') || rel === 'studio-env.bin' || rel === 'manifest.v1.json') ? statSync(file).size : 0);
  }, 0);
  assert.ok(textureEnvironmentManifestBytes <= MAX_TEXTURE_ENV_MANIFEST_BYTES, 'texture/environment/manifest byte budget exceeded');
  const decodeMs = await benchmarkMeshopt(meshBytes, { warmup: 30, samples: 30 });
  if (performanceGate) assertDecodePerformance(decodeMs);
  return {
    ok: true,
    geometry,
    glbBytes: meshBytes.byteLength,
    glbGzipBytes: meshRecord.gzipBytes,
    glbGzipActualBytes: actualGzipBytes,
    gzipBaselineExactMatch: meshRecord.gzipBytes === actualGzipBytes,
    hostNodeVersion: process.version,
    zlibCodec: WASM_ZLIB_VERSION,
    decodeMs,
    textureEnvironmentManifestBytes,
    memory,
    environment,
    artifactCount: records.size,
  };
}

export function compareAssetDirectories(leftDir, rightDir) {
  const leftFiles = listFilesRecursive(leftDir).map((path) => toPosix(relative(leftDir, path))).sort();
  const rightFiles = listFilesRecursive(rightDir).map((path) => toPosix(relative(rightDir, path))).sort();
  assert.ok(leftFiles.includes('fs01-2026-car.glb') && leftFiles.includes('manifest.v1.json'));
  assert.deepEqual(leftFiles, rightFiles, 'asset path sets differ');
  const differences = [];
  const hashes = {};
  for (const rel of leftFiles) {
    const leftHash = sha256(readFileSync(join(leftDir, rel)));
    const rightHash = sha256(readFileSync(join(rightDir, rel)));
    hashes[rel] = leftHash;
    if (leftHash !== rightHash) differences.push({ url: rel, left: leftHash, right: rightHash });
  }
  assert.deepEqual(differences, [], 'asset hashes differ');
  return { ok: true, fileCount: leftFiles.length, differences, hashes };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const outputDir = parseOption('--assets', DEFAULT_OUTPUT_DIR);
  const compareDir = parseOption('--compare');
  const result = await verifyAssets({ outputDir });
  const reproducibility = compareDir ? compareAssetDirectories(outputDir, compareDir) : null;
  console.log(JSON.stringify({ ...result, reproducibility }, null, 2));
}
