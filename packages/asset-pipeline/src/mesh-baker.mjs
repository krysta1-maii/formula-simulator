import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { Document, NodeIO } from '@gltf-transform/core';
import { EXTMeshoptCompression, KHRMeshQuantization } from '@gltf-transform/extensions';
import { dequantize, quantize, reorder, tangents, unweld, weld } from '@gltf-transform/functions';
import { generateTangents } from 'mikktspace';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import * as THREE from 'three';
import { buildCarAssetSourceParts } from '../../../tools/build-car-asset.mjs';
import { benchmarkMeshopt } from './binary.mjs';
import {
  LOGICAL_PATCH_GROUPS,
  REF_DIMS,
  analyzeRearWingDecalPositions,
  ZONE_IDS,
  createBodyworkRuntime,
  mapFloorPoint,
  runParameterMatrix,
  splitTriplanarUV
} from './deformation.mjs';

const ASSET_NAME = 'fs01-2026-car';
const FILE_NAME = ASSET_NAME + '.glb';
const MAX_GLB_BYTES = 600 * 1024;
const MAX_GZIP_BYTES = 280 * 1024;
const REQUIRED_ATTRIBUTES = ['POSITION', 'NORMAL', 'TEXCOORD_0', 'TANGENT', '_ZONE_ID'];
const CORE_COLORS = {
  paint: [0.82, 0.86, 0.88, 1],
  paintDeep: [0.018, 0.032, 0.065, 1],
  carbon: [0.025, 0.032, 0.042, 1],
  carbonWing: [0.025, 0.032, 0.042, 1],
  carbonMatte: [0.025, 0.032, 0.042, 1],
  darkMetal: [0.08, 0.095, 0.12, 1]
};

const ATLAS_LAYOUT = {
  'number-nose-26': [0, 0, 512, 512],
  'rw-ep-26': [512, 0, 512, 512],
  'sidepod-26-left': [0, 512, 1024, 256],
  'sidepod-26-right': [0, 768, 1024, 256],
  'rear-wing-flap-26': [0, 1024, 1024, 256],
  'fw-ep-26': [0, 1280, 512, 256],
  'fin-number-26': [512, 1280, 512, 384],
  'marshal-badges-26': [0, 1664, 512, 192]
};

function atlasBinding(region, alternateRegions) {
  const [x, y, width, height] = ATLAS_LAYOUT[region];
  const binding = {
    texture: 'textures/decalAtlas.ktx2',
    region,
    uvTopLeft: [x / 1024, y / 2048],
    uvSize: [width / 1024, height / 2048],
    sRGB: true,
    uvTransform: 'uv*uvSize+uvTopLeft'
  };
  if (alternateRegions) binding.alternateRegions = alternateRegions;
  return binding;
}

const DECAL_ATLAS_BINDINGS = {
  'nose-decal-26': atlasBinding('number-nose-26'),
  'sidepod-decal': atlasBinding('sidepod-26-left', ['sidepod-26-right']),
  'rear-wing-decal': atlasBinding('rear-wing-flap-26'),
  'fw-endplate-decal': atlasBinding('fw-ep-26'),
  'rw-endplate-decal': atlasBinding('rw-ep-26'),
  'fin-decal-26': atlasBinding('fin-number-26'),
  'fia-marshal-badges': atlasBinding('marshal-badges-26')
};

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
    floorRefMapping: {
      xCutRef: floorCutRef,
      xCutOut: floorCutOut,
      nonIdentity: Math.abs(floorCutOut - floorCutRef) > 1e-9
    },
    frontEndplateCoverage: {
      originalYMax: 0.360,
      bakedYMax: 0.358,
      correctionM: -0.002,
      reason: 'Avoid the unhit rear-upper corner at x=xF+0.630; measured by the original spatial raycaster.'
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
  const sidepodCount = sidepodGeometry.attributes.position.count / 99;
  const engineCount = engine.geometry.attributes.position.count / 99;
  const stayCount = rearStays.geometry.attributes.position.count / 90;
  if (sidepodCount !== 22 || engineCount !== 20 || stayCount !== 2) {
    throw new Error(`Attachment count mismatch: stays=${stayCount}, sidepod=${sidepodCount}, engine=${engineCount}`);
  }
  return [
    { name: 'rear-floor-stays', geometry: rearStays.geometry, zone: 'bridge', detailCount: 2, color: 0x343b44 },
    { name: 'nose-pitot', geometry: pitot.geometry, zone: 'bodyRearBridge', detailCount: 1, color: 0x9ca7b3 },
    { name: 'sidepod-louvers', geometry: sidepodGeometry, zone: 'bodyRearBridge', detailCount: 22, color: 0x101a2c },
    { name: 'engine-cover-louvers', geometry: engine.geometry, zone: 'bodyRearBridge', detailCount: 20, color: 0x101a2c }
  ];
}

function materialFor(doc, cache, name, color, doubleSided = false) {
  if (cache.has(name)) return cache.get(name);
  let rgba;
  if (Array.isArray(color)) rgba = color;
  else {
    const c = new THREE.Color(color);
    rgba = [c.r, c.g, c.b, 1];
  }
  const material = doc.createMaterial().setName(name)
    .setBaseColorFactor(rgba)
    .setMetallicFactor(name.includes('Metal') || name.includes('pitot') ? 0.75 : 0.15)
    .setRoughnessFactor(name.includes('decal') ? 0.42 : 0.55)
    .setDoubleSided(doubleSided);
  cache.set(name, material);
  return material;
}

function addPrimitive(doc, parent, materialCache, input) {
  const { name, geometry, zone, primitiveRole } = input;
  const position = geometry.attributes.position;
  const normal = geometry.attributes.normal;
  const uv = geometry.attributes.uv;
  if (!position || !normal || !uv) throw new Error(`Missing source attributes for ${name}`);
  const count = position.count;
  const zoneId = ZONE_IDS[zone];
  if (!Number.isInteger(zoneId)) throw new Error(`Unknown zone ${zone} for ${name}`);
  const zoneArray = new Uint8Array(count);
  zoneArray.fill(zoneId);
  const uvArray = new Float32Array(uv.array);
  let uvQuantization = input.uvQuantization || { offset: [0, 0], scale: [1, 1] };
  if (!input.uvQuantization) {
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
  const buffer = doc.getRoot().listBuffers()[0] || doc.createBuffer();
  const makeAccessor = (type, array) => doc.createAccessor().setType(type).setArray(array).setBuffer(buffer);
  const indexSource = geometry.index ? geometry.index.array : Uint32Array.from({ length: count }, (_, i) => i);
  const indices = count <= 65535 ? new Uint16Array(indexSource) : new Uint32Array(indexSource);
  const metadata = {
    name,
    nodeName: name,
    primitiveRole,
    zone,
    zoneId,
    rayMisses: input.rayMisses || 0,
    buriedVertices: input.buriedVertices || 0,
    offsetM: input.offsetM ?? null,
    minClearanceM: input.minClearanceM ?? null,
    localPivot: input.localPivot || [0, 0, 0],
    coordinateSpace: input.coordinateSpace || 'unmapped-ref-source',
    uvQuantization
  };
  if (primitiveRole === 'decalPatch') metadata.atlasBinding = input.atlasBinding ?? null;
  for (const key of ['analyticSurface', 'analyticSampleCount', 'analyticMaxVerticalOffsetErrorM', 'analyticReadbackToleranceM', 'clearanceMethod']) {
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
    .setMaterial(materialFor(doc, materialCache, input.materialName || name, input.color ?? CORE_COLORS.paintDeep, primitiveRole === 'decalPatch'))
    .setExtras(metadata);
  const mesh = doc.createMesh().setName(name + '-mesh').addPrimitive(primitive);
  const node = doc.createNode().setName(name).setMesh(mesh).setExtras({ name, primitiveRole, zone });
  parent.addChild(node);
  return { primitive, mesh, node, metadata, sourceGeometry: geometry };
}

function createIO() {
  return new NodeIO()
    .registerExtensions([KHRMeshQuantization, EXTMeshoptCompression])
    .registerDependencies({ 'meshopt.encoder': MeshoptEncoder, 'meshopt.decoder': MeshoptDecoder });
}

async function measureDecode(glb, iterations = 40) {
  const raw = await benchmarkMeshopt(glb, { warmup: 30, samples: Math.max(30, iterations) });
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
      let encodedBytes = 0, decodedBytes = 0;
      const bytesByAttribute = {};
      const attributeViewIds = new Map();
      for (const [semantic, accessorIndex] of Object.entries(primitive.attributes || {})) attributeViewIds.set(semantic, json.accessors[accessorIndex].bufferView);
      if (primitive.indices != null) attributeViewIds.set('INDICES', json.accessors[primitive.indices].bufferView);
      for (const viewId of viewIds) {
        const bufferView = json.bufferViews[viewId];
        decodedBytes += bufferView.byteLength || 0;
        encodedBytes += bufferView.extensions?.EXT_meshopt_compression?.byteLength ?? bufferView.byteLength ?? 0;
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
        if (((bufferView.byteOffset || 0) % 4) || ((bufferView.byteStride || 0) % 4)) {
          throw new Error(`${mesh.name} has an unaligned attribute bufferView`);
        }
      }
    }
  }
  const encodedZoneTypes = new Map();
  for (const mesh of document.getRoot().listMeshes()) {
    for (const primitive of mesh.listPrimitives()) {
      const zone = primitive.getAttribute('_ZONE_ID');
      encodedZoneTypes.set(primitive.getExtras().name, zone ? { componentType: zone.getComponentType(), normalized: zone.getNormalized() } : null);
    }
  }
  await document.transform(dequantize());
  const primitives = [];
  let vertexCount = 0;
  let triangleCount = 0;
  let degenerateTriangles = 0;
  let invertedTriangles = 0;
  let nonFiniteValues = 0;
  let nonUnitVectors = 0;
  let crossAxisUVTriangles = 0;
  let decalRayMisses = 0;
  let buriedVertices = 0;
  const sourceByName = new Map(sourcePrimitives.map((source) => [source.metadata.name, source]));
  const readPrimitives = document.getRoot().listMeshes().flatMap((mesh) => mesh.listPrimitives());
  if (readPrimitives.length !== 31) throw new Error(`Expected 31 GLB primitives, got ${readPrimitives.length}`);
  for (const primitive of readPrimitives) {
    const extras = primitive.getExtras();
    const source = sourceByName.get(extras.name);
    if (!source) throw new Error(`Unexpected readback primitive ${extras.name}`);
    const attributes = Object.fromEntries(REQUIRED_ATTRIBUTES.map((name) => [name, primitive.getAttribute(name)]));
    for (const [name, attribute] of Object.entries(attributes)) {
      if (!attribute) throw new Error(`${extras.name} missing ${name}`);
    }
    const count = attributes.POSITION.getCount();
    const node = getWorldNodeForPrimitive(document, primitive);
    if (!node) throw new Error(`${extras.name} has no scene node`);
    const nodeMatrix = new THREE.Matrix4().fromArray(node.getMatrix());
    const normalMatrix = new THREE.Matrix3().getNormalMatrix(nodeMatrix);
    const positionAt = (index) => new THREE.Vector3(...vectorFrom(attributes.POSITION, index)).applyMatrix4(nodeMatrix).toArray();
    const normalAt = (index) => new THREE.Vector3(...vectorFrom(attributes.NORMAL, index)).applyMatrix3(normalMatrix).normalize().toArray();
    const tangentAt = (index) => new THREE.Vector3(...vectorFrom(attributes.TANGENT, index)).transformDirection(nodeMatrix).toArray();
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
    for (const zone of zones) if (!Number.isInteger(zone) || zone < 0 || zone > 6) throw new Error(`${extras.name} invalid zone ${zone}`);
    for (let i = 0; i < count; i++) {
      const n = normalAt(i);
      const t = tangentAt(i);
      if (Math.abs(Math.hypot(...n) - 1) > 0.025) nonUnitVectors++;
      if (Math.abs(Math.hypot(...t) - 1) > 0.025) nonUnitVectors++;
      const w = attributes.TANGENT.getElement(i, [])[3];
      if (!Number.isFinite(w) || Math.abs(Math.abs(w) - 1) > 0.025) nonUnitVectors++;
    }
    const pos = attributes.POSITION;
    const nrm = attributes.NORMAL;
    const uv = attributes.TEXCOORD_0;
    const indices = primitive.getIndices();
    if (!indices || indices.getCount() % 3) throw new Error(`${extras.name} has invalid triangle indices`);
    for (let i = 0; i < indices.getCount(); i += 3) {
      const ia = indices.getScalar(i), ib = indices.getScalar(i + 1), ic = indices.getScalar(i + 2);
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
            if (Math.abs(actualUV[0] - expected[0]) > 0.012 || Math.abs(actualUV[1] - expected[1]) > 0.012) {
              hasCommonAxis = false;
              break;
            }
          }
        }
        if (!hasCommonAxis) crossAxisUVTriangles++;
      }
    }
    const tris = indices.getCount() / 3;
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
        const decodedPositions = new Float32Array(count * 3);
        for (let i = 0; i < count; i++) decodedPositions.set(positionAt(i), i * 3);
        const analytic = analyzeRearWingDecalPositions(decodedPositions, extras.analyticSurface, {
          residualToleranceM: extras.analyticReadbackToleranceM ?? 0.001
        });
        metadata.analyticReadbackSampleCount = analytic.analyticSampleCount;
        metadata.analyticReadbackMaxVerticalOffsetErrorM = analytic.maxVerticalOffsetErrorM;
        metadata.analyticReadbackMinNormalClearanceM = analytic.minClearanceM;
        metadata.analyticReadbackRayMisses = analytic.rayMisses;
        metadata.analyticReadbackBuriedVertices = analytic.buriedVertices;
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
  if (!rear || rear.nodeName !== 'rear-wing-decal' || rear.localPivot.length !== 3) throw new Error('rear-wing-decal missing');
  const rearNode = document.getRoot().listNodes().find((node) => node.getName() === 'rear-wing-decal');
  if (rearNode?.getParentNode()?.getName() !== 'rear-wing-flap2') throw new Error('rear-wing-decal is not local to rear-wing-flap2');
  const failures = { degenerateTriangles, invertedTriangles, nonFiniteValues, nonUnitVectors, crossAxisUVTriangles, decalRayMisses, buriedVertices };
  for (const [name, value] of Object.entries(failures)) if (value !== 0) throw new Error(`GLB geometry gate ${name}=${value}`);
  return { primitives, vertexCount, triangleCount, failures };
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

  for (const part of sourceParts) {
    const arrays = splitTriplanarUV({ ...part.split, zone: part.zone });
    for (let i = 0; i < arrays.uvs.length; i++) arrays.uvs[i] = arrays.uvs[i] / 16 + 0.5;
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
    let parent = root;
    let localPivot = [0, 0, 0];
    if (mesh.name === 'rear-wing-decal') {
      const flap = mesh.parent;
      const flapNode = doc.createNode().setName('rear-wing-flap2')
        .setTranslation(flap.position.toArray())
        .setRotation(flap.quaternion.toArray())
        .setExtras({ name: 'rear-wing-flap2', role: 'activeAeroPivot', localPivot: flap.position.toArray() });
      root.addChild(flapNode);
      parent = flapNode;
      localPivot = flap.position.toArray();
    }
    sources.push(addPrimitive(doc, parent, materialCache, {
      name: mesh.name,
      geometry: mesh.geometry,
      zone: logical.zone,
      primitiveRole: 'decalPatch',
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
      atlasBinding: DECAL_ATLAS_BINDINGS[mesh.name] || null,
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
    weld(),
    reorder({ encoder: MeshoptEncoder, target: 'size' }),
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
  const gzipBytes = gzipSync(glb, { level: 9 }).byteLength;
  if (bytes > MAX_GLB_BYTES || gzipBytes > MAX_GZIP_BYTES) {
    throw new Error(`GLB size gate failed: ${bytes} B / gzip9 ${gzipBytes} B (limits ${MAX_GLB_BYTES}/${MAX_GZIP_BYTES})`);
  }
  await writeFile(join(outputDir, FILE_NAME), glb);

  const { metrics: decodeMetrics, coldDocument } = await measureDecode(glb, options.decodeIterations || 40);
  const verified = await verifyReadback(coldDocument, sources, glb);
  const parameterMatrix = await runParameterMatrix({
    runtime,
    cases: options.parameterCases,
    assert: false,
    onCase: options.onParameterCase
  });
  return {
    name: ASSET_NAME,
    url: FILE_NAME,
    bytes,
    gzipBytes,
    sha256: createHash('sha256').update(glb).digest('hex'),
    vertexCount: verified.vertexCount,
    triangleCount: verified.triangleCount,
    primitives: verified.primitives,
    sourceStats,
    decodeMetrics,
    parameterMatrix
  };
}
