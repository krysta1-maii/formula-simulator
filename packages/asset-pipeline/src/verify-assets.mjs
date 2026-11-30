import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { dequantize } from '@gltf-transform/functions';
import { MeshoptDecoder } from 'meshoptimizer';
import { read as readKtx2 } from 'ktx-parse';
import {
  CORE_MESH_NAMES,
  MAX_GLB_BYTES,
  MAX_GLB_GZIP_BYTES,
  MAX_TEXTURE_ENV_MANIFEST_BYTES,
  listFilesRecursive,
  parseOption,
  DEFAULT_OUTPUT_DIR,
  gzip9,
  sha256,
  computeSourceHash,
  toPosix,
} from './common.mjs';
import { benchmarkMeshopt, parseGlb } from './binary.mjs';
import { readEnvironment } from './environment-baker.mjs';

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

function applyMatrix(m, p) {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  ];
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

function verifyRearWingAnalytic(record, positions) {
  const surface = record.analyticSurface;
  assert.ok(surface, 'rear-wing-decal must declare its analytic underside');
  assert.equal(record.clearanceMethod, 'analytic-active-flap-underside');
  assert.equal(record.analyticSampleCount, 65);
  assert.equal(record.analyticSampleCount, positions.length);
  const { chord, thickness, camber, spanCamber, halfSpan, verticalOffset } = surface;
  const expectedSurface = { chord: 0.124, thickness: 0.011, camber: 0.052, spanCamber: 0.008, halfSpan: 0.511, verticalOffset: 0.0028 };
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
      2.969 * sqrtU - 1.26 * u - 3.516 * u * u + 2.843 * u * u * u - 1.015 * u ** 4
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
  const decals = nodes.filter((entry) => entry.primitiveRole === 'decalPatch');
  assert.equal(new Set(decals.map((entry) => entry.logicalGroupId ?? entry.name)).size, 18);
  const patchIds = decals.flatMap((entry) => entry.patchIds ?? []).sort((a, b) => a - b);
  assert.equal(patchIds.length, 32);
  assert.ok(patchIds.every((id, index) => id === index));
  const atlasRegions = new Map(manifest.sourceCoverage.atlas.regions.map((region) => [region.name, region]));
  const expectedBindings = {
    'nose-decal-26': 'number-nose-26',
    'sidepod-decal': 'sidepod-26-left',
    'rear-wing-decal': 'rear-wing-flap-26',
    'fw-endplate-decal': 'fw-ep-26',
    'rw-endplate-decal': 'rw-ep-26',
    'fin-decal-26': 'fin-number-26',
    'fia-marshal-badges': 'marshal-badges-26',
  };
  for (const decal of decals) {
    const expectedRegion = expectedBindings[decal.name];
    if (!expectedRegion) {
      assert.equal(decal.atlasBinding, null, decal.name + ': non-text decal must not use the text atlas');
      continue;
    }
    const binding = decal.atlasBinding;
    const region = atlasRegions.get(binding?.region);
    assert.ok(region, decal.name + ': missing atlas binding');
    assert.equal(binding.region, expectedRegion);
    assert.equal(binding.texture, 'textures/decalAtlas.ktx2');
    assert.equal(binding.sRGB, true);
    assert.equal(binding.uvTransform, 'uv*uvSize+uvTopLeft');
    assert.deepEqual(binding.uvTopLeft, region.uvTopLeft);
    assert.deepEqual(binding.uvSize, region.uvSize);
  }
  assert.deepEqual(decals.find((entry) => entry.name === 'sidepod-decal')?.atlasBinding?.alternateRegions, ['sidepod-26-right']);
  const detailCount = nodes.filter((entry) => entry.primitiveRole === 'detailMesh').length;
  assert.ok(detailCount >= 4 || (manifest.attachments?.length ?? 0) === 4, 'four surface attachment systems are required');
  if (detailCount >= 4) {
    const details = Object.fromEntries(nodes.filter((entry) => entry.primitiveRole === 'detailMesh').map((entry) => [entry.name, entry.detailCount]));
    assert.deepEqual(details, { 'rear-floor-stays': 2, 'nose-pitot': 1, 'sidepod-louvers': 22, 'engine-cover-louvers': 20 });
    for (const entry of nodes.filter((item) => item.primitiveRole === 'detailMesh')) {
      assert.equal(entry.coordinateSpace, 'unmapped-ref-source', entry.name + ': detail coordinate space differs from core GLB');
    }
  }
  const rearDecal = byName.get('rear-wing-decal');
  assert.ok(rearDecal ?? decals.find((entry) => entry.logicalGroupId === 'rear-wing-decal'), 'rear-wing-decal is missing');
  const activeRearDecal = rearDecal ?? decals.find((entry) => entry.logicalGroupId === 'rear-wing-decal');
  assert.equal(activeRearDecal.nodeName, 'rear-wing-decal');
  assert.ok(activeRearDecal.localPivot, 'rear-wing-decal must record its active-flap local pivot');

  const stats = {
    primitives: 0,
    vertices: 0,
    triangles: 0,
    degenerateTriangles: 0,
    invertedTriangles: 0,
    crossAxisUvTriangles: 0,
    rayMisses: 0,
    buriedVertices: 0,
    rearWingAnalyticSamples: 0,
    rearWingMinNormalClearanceM: null,
  };
  const seen = new Set();
  const uvFailureExamples = [];
  for (const mesh of document.getRoot().listMeshes()) {
    const node = mesh.listParents().find((parent) => parent.propertyType === 'Node');
    for (const prim of mesh.listPrimitives()) {
      const name = mesh.getName() || node?.getName();
      const record = byName.get(name) ?? byName.get(node?.getName());
      assert.ok(record, name + ': primitive missing from manifest');
      seen.add(record.name);
      const positionAccessor = prim.getAttribute('POSITION');
      const normalAccessor = prim.getAttribute('NORMAL');
      const uvAccessor = prim.getAttribute('TEXCOORD_0');
      const tangentAccessor = prim.getAttribute('TANGENT');
      const zoneAccessor = prim.getAttribute('_ZONE_ID');
      assert.ok(positionAccessor && normalAccessor && uvAccessor && tangentAccessor && zoneAccessor, name + ': incomplete attributes');
      const count = positionAccessor.getCount();
      for (const accessor of [normalAccessor, uvAccessor, tangentAccessor, zoneAccessor]) {
        assert.equal(accessor.getCount(), count, name + ': accessor count mismatch');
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
      for (let i = 0; i < count; i += 1) {
        const localPosition = readVector(positionAccessor, i, 3);
        positions.push(node ? applyMatrix(node.getMatrix(), localPosition) : localPosition);
        const normal = readVector(normalAccessor, i, 3);
        assert.ok(Math.abs(Math.hypot(...normal) - 1) <= 0.025, name + ': non-unit normal');
        normals.push(normalize(normal));
        uvs.push(restoreQuantizedUv(readVector(uvAccessor, i, 2), record.uvQuantization ?? manifest.sourceStats?.uvQuantization));
        const tangent = readVector(tangentAccessor, i, 4);
        assert.ok(Math.abs(Math.hypot(...tangent.slice(0, 3)) - 1) <= 0.035, name + ': non-unit tangent');
        assert.ok(Math.abs(Math.abs(tangent[3]) - 1) <= 0.025, name + ': invalid tangent handedness');
        const zone = readVector(zoneAccessor, 0 + i, 1)[0];
        assert.ok(Number.isInteger(zone) && zone >= 0 && zone <= 6, name + ': invalid _ZONE_ID');
      }
      for (let i = 0; i < indices.length; i += 3) {
        const ia = indices[i];
        const ib = indices[i + 1];
        const ic = indices[i + 2];
        assert.ok(ia < count && ib < count && ic < count, name + ': index out of range');
        const face = cross(positions[ia], positions[ib], positions[ic]);
        if (!(Math.hypot(...face) > 0)) stats.degenerateTriangles += 1;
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
            uvError(uvs[index], positions[index], axis) <= 0.003
          )));
          if (axes.length === 0) {
            stats.crossAxisUvTriangles += 1;
            if (uvFailureExamples.length < 12) uvFailureExamples.push({
              name,
              triangle: i / 3,
              axes,
              errors: [ia, ib, ic].map((index) => [0, 1, 2].map((axis) => uvError(uvs[index], positions[index], axis))),
              transform: record.uvQuantization ?? manifest.sourceStats?.uvQuantization ?? null,
            });
          }
        }
      }
      if (record.name === 'rear-wing-decal') {
        const analytic = verifyRearWingAnalytic(record, positions);
        stats.rearWingAnalyticSamples = analytic.samples;
        stats.rearWingMinNormalClearanceM = analytic.minNormalClearance;
        stats.buriedVertices += analytic.buried;
      }
      stats.rayMisses += record.rayMisses ?? 0;
      stats.buriedVertices += record.buriedVertices ?? 0;
      stats.primitives += 1;
      stats.vertices += count;
      stats.triangles += indices.length / 3;
    }
  }
  assert.equal(seen.size, nodes.length, 'manifest contains nodes absent from decoded GLB');
  assert.equal(stats.degenerateTriangles, 0);
  assert.equal(stats.invertedTriangles, 0);
  assert.equal(stats.crossAxisUvTriangles, 0, JSON.stringify(uvFailureExamples));
  assert.equal(stats.rayMisses, 0);
  assert.equal(stats.buriedVertices, 0);
  assert.equal(stats.rearWingAnalyticSamples, 65);
  return stats;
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
  assert.equal(container.pixelWidth, record.textureDimensions.width);
  assert.equal(container.pixelHeight, record.textureDimensions.height);
  assert.equal(container.levels.length, record.mipLevels);
  assert.equal(container.supercompressionScheme, record.supercompressionScheme);
  const dfd = container.dataFormatDescriptor[0];
  assert.ok(dfd, record.url + ': missing DFD');
  assert.equal(dfd.transferFunction, record.sRGB ? 2 : 1, record.url + ': transfer function mismatch');
  assert.equal(record.codec, container.supercompressionScheme === 1 ? 'ETC1S' : 'UASTC');
  assert.equal(dfd.colorModel, record.codec === 'ETC1S' ? 163 : 166);
  const normalMap = record.isNormalMap || /normal/i.test(record.name ?? record.url);
  const expectedFormats = record.codec === 'UASTC'
    ? { desktop: normalMap ? 'BC5' : 'BC7', mobile: 'ASTC_4x4' }
    : { desktop: record.alpha ? 'BC3' : 'BC1', mobile: record.alpha ? 'ETC2_RGBA' : 'ETC2_RGB' };
  assert.deepEqual(record.gpuFormat, expectedFormats, record.url + ': GPU format mapping mismatch');
  assert.ok([1, 2].includes(container.supercompressionScheme));
  if (record.codec === 'UASTC') assert.equal(container.supercompressionScheme, 2, record.url + ': UASTC requires Zstd');
  for (const [levelIndex, level] of container.levels.entries()) {
    assert.ok(level.levelData.byteLength > 0);
    if (record.codec === 'UASTC') {
      const mip = mipDimensions(container.pixelWidth, container.pixelHeight, container.levels.length)[levelIndex];
      assert.equal(level.uncompressedByteLength, Math.ceil(mip.width / 4) * Math.ceil(mip.height / 4) * 16);
    }
  }
  const levels = container.levels.length;
  const rgba8Bytes = mipDimensions(container.pixelWidth, container.pixelHeight, levels)
    .reduce((sum, mip) => sum + mip.width * mip.height * 4, 0);
  const blockBytes = record.codec === 'ETC1S' ? (record.alpha ? 16 : 8) : 16;
  const desktopGpuBytes = gpuBytes(container.pixelWidth, container.pixelHeight, levels, blockBytes);
  const mobileGpuBytes = gpuBytes(container.pixelWidth, container.pixelHeight, levels, blockBytes);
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
  const nodeDecoded = gunzipSync(compressed);
  assert.ok(nodeDecoded.byteLength >= 1024, 'environment payload is too small');
  assert.ok(new Set(nodeDecoded).size > 16, 'environment payload is constant or synthetic');
  const browserStream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
  const browserDecoded = new Uint8Array(await new Response(browserStream).arrayBuffer());
  assert.deepEqual(browserDecoded, new Uint8Array(nodeDecoded), 'browser and Node environment decode differ');
  assert.equal(record.uncompressedBytes, nodeDecoded.byteLength);
  assert.equal(record.mipLevels, 11);
  assert.equal(record.gpuFormat, 'RGBA16F');
  assert.equal(record.generateMipmaps, false);
  const { header, data, dataStart } = readEnvironment(compressed);
  assert.equal(header.format, record.format);
  assert.deepEqual(header.textureDimensions, record.textureDimensions);
  assert.deepEqual(header.textureDimensions, { width: 768, height: 1024 });
  assert.equal(header.mipLevels, 11);
  assert.equal(header.layout, 'three-r149-cubeuv-full-texture-bottom-up');
  assert.equal(header.cubeUV.byteLength, record.cubeUvBytes);
  assert.equal(header.sphericalHarmonics.byteLength, record.sphericalHarmonicsBytes);
  assert.equal(record.cubeUvBytes, 768 * 1024 * 4 * 2);
  assert.equal(data.byteLength, record.cubeUvBytes + record.sphericalHarmonicsBytes);
  assert.equal(nodeDecoded.byteLength, dataStart + data.byteLength);
  for (let offset = 0; offset < record.cubeUvBytes; offset += 2) {
    const half = data.readUInt16LE(offset);
    assert.ok((half & 0x7c00) !== 0x7c00, 'environment contains NaN or Infinity');
  }
  return {
    uncompressedBytes: nodeDecoded.byteLength,
    entropyBytes: new Set(nodeDecoded).size,
    layout: header.layout,
    internalLodCount: header.mipLevels,
    cubeUvBytes: record.cubeUvBytes,
    sphericalHarmonicsBytes: record.sphericalHarmonicsBytes,
  };
}

export function assertDecodePerformance(metrics) {
  assert.ok(metrics.p95 < 5.0, 'Meshopt decode p95 must be < 5.0 ms');
}

export async function verifyAssets({ outputDir = DEFAULT_OUTPUT_DIR, performanceGate = true } = {}) {
  const manifestPath = join(outputDir, 'manifest.v1.json');
  const manifestBytes = readFileSync(manifestPath);
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  assert.equal(manifest.schema, 'fs01.assets.v1');
  assert.equal(manifest.version, 1);
  assert.equal(manifest.stage, 'R2');
  assert.equal(manifest.contract, 'v5.2');
  assert.match(manifest.sourceHash, /^[0-9a-f]{64}$/);
  assert.equal(manifest.sourceHash, computeSourceHash(), 'assets are stale relative to current pipeline sources');
  assert.equal(manifest.sourceCoverage?.sceneSourceCount, 14);
  assert.equal(manifest.sourceCoverage?.carSourceCount, 11);
  assert.equal(manifest.sourceCoverage?.originalCount, 25);
  assert.equal(manifest.sourceCoverage?.sceneSources?.length, 14);
  assert.equal(manifest.sourceCoverage?.carSources?.length, 11);
  assert.equal(manifest.sourceCoverage?.outputTextureCount, 20);
  assert.deepEqual(manifest.sourceCoverage?.addedSources, ['carbonNormal', 'carbonPbr']);
  const atlas = manifest.sourceCoverage?.atlas;
  const pot = (value) => value > 0 && (value & (value - 1)) === 0;
  assert.ok(pot(atlas?.width) && pot(atlas?.height));
  assert.equal(atlas?.regions?.length, 9);
  for (const region of atlas.regions) {
    assert.ok(region.x % 4 === 0 && region.y % 4 === 0 && region.width % 4 === 0 && region.height % 4 === 0, region.name + ': unaligned atlas block');
    assert.ok(region.x >= 0 && region.y >= 0 && region.x + region.width <= atlas.width && region.y + region.height <= atlas.height);
    assert.deepEqual(region.uvTopLeft, [region.x / atlas.width, region.y / atlas.height]);
    assert.deepEqual(region.uvSize, [region.width / atlas.width, region.height / atlas.height]);
  }
  assert.ok(manifest.parameterMatrix?.cases > 0);
  assert.deepEqual(manifest.parameterMatrix?.steeringAnglesDeg, [0, 18, -18]);
  assert.equal(manifest.environment?.cubeSize, 256);
  assert.equal(manifest.environment?.sigma, 0.032);
  assert.deepEqual(manifest.environment?.sizeLods, [256, 128, 64, 32, 16, 16, 16, 16, 16, 16, 16]);
  assert.deepEqual(manifest.environment?.sigmas, [0, 0.0078125, 0.015625, 0.03125, 0.0625, 0.125, 0.215, 0.35, 0.446, 0.526, 0.582]);
  assert.deepEqual(manifest.parameterMatrix?.failures, [], 'parameterMatrix failures must be empty');
  const maxima = manifest.parameterMatrix?.maxima ?? {};
  for (const key of ['rearBodyGapMm', 'rearWingPylonOverlapMm', 'floorWheelPenetrations', 'rayMisses', 'buriedVertices']) {
    assert.equal(maxima[key] ?? 0, 0, 'parameter matrix: ' + key);
  }
  assert.ok((maxima.bargeboardFrontExcessM ?? 0) <= 1e-4);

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
    assert.equal(record.sourceHash, manifest.sourceHash);
    const data = readFileSync(join(outputDir, url));
    assert.equal(record.bytes, data.byteLength, url + ': bytes drift');
    assert.equal(record.sha256, sha256(data), url + ': SHA-256 drift');
    assert.equal(statSync(join(outputDir, url)).isFile(), true);
  }

  const textureRecords = manifest.artifacts.filter((record) => record.kind === 'texture');
  assert.equal(textureRecords.length, manifest.sourceCoverage.outputTextureCount);
  const textureFiles = files.map((file) => toPosix(relative(outputDir, file))).filter((url) => url.startsWith('textures/')).sort();
  assert.deepEqual(textureFiles, textureRecords.map((record) => record.url).sort(), 'texture records and actual KTX2 files differ');
  assert.equal(records.size, textureRecords.length + 2, 'unexpected mesh/texture/environment artifact count');

  const meshRecord = records.get('fs01-2026-car.glb');
  assert.ok(meshRecord);
  const meshBytes = readFileSync(join(outputDir, meshRecord.url));
  meshRecord.gzipBytesActual = gzip9(meshBytes).byteLength;
  assert.equal(meshRecord.gzipBytes, meshRecord.gzipBytesActual);
  assert.ok(meshBytes.byteLength <= MAX_GLB_BYTES, 'GLB raw byte budget exceeded');
  assert.ok(meshRecord.gzipBytes <= MAX_GLB_GZIP_BYTES, 'GLB gzip byte budget exceeded');
  const glb = parseGlb(meshBytes);
  assert.ok(glb.json.extensionsRequired?.includes('EXT_meshopt_compression'));
  assert.ok(glb.json.extensionsRequired?.includes('KHR_mesh_quantization'));
  assert.ok(glb.json.extensionsUsed?.includes('EXT_meshopt_compression'));
  assert.ok(glb.json.extensionsUsed?.includes('KHR_mesh_quantization'));
  const rearNodeIndex = glb.json.nodes.findIndex((node) => node.name === 'rear-wing-decal');
  assert.ok(rearNodeIndex >= 0);
  const rearParent = glb.json.nodes.find((node) => node.children?.includes(rearNodeIndex));
  assert.equal(rearParent?.name, 'rear-wing-flap2', 'rear-wing-decal must remain under the active flap node');
  const componentBytes = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
  const componentCount = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
  for (const mesh of glb.json.meshes ?? []) {
    for (const primitive of mesh.primitives ?? []) {
      for (const accessorIndex of Object.values(primitive.attributes ?? {})) {
        const accessor = glb.json.accessors[accessorIndex];
        const view = glb.json.bufferViews[accessor.bufferView];
        const packedSize = componentBytes[accessor.componentType] * componentCount[accessor.type];
        const stride = view.byteStride ?? packedSize;
        assert.ok((view.byteOffset ?? 0) % 4 === 0, mesh.name + ': bufferView offset is not 4-byte aligned');
        assert.ok((accessor.byteOffset ?? 0) % 4 === 0, mesh.name + ': accessor offset is not 4-byte aligned');
        if (view.byteStride !== undefined && !view.extensions?.EXT_meshopt_compression) {
          assert.ok(stride % 4 === 0, mesh.name + ': interleaved vertex stride is not 4-byte aligned');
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
      const requiredUastc = ['baseGauge', 'torsionStripe', 'vernierDial', 'decalAtlas', 'tyreSidewall', 'tyreSidewallSub', 'steeringOled', 'carbonNormal', 'carbonPbr', 'carbonBump', 'rubberBump'];
      if (requiredUastc.includes(record.name)) assert.equal(record.codec, 'UASTC', record.name + ': high-precision source requires UASTC');
      if (['carbonNormal', 'carbonPbr', 'carbonBump', 'rubberBump'].includes(record.name)) assert.equal(record.sRGB, false, record.name + ': linear data mislabeled');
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

const isMain = process.argv[1] && import.meta.url === new URL('file://' + process.argv[1]).href;
if (isMain) {
  const outputDir = parseOption('--assets', DEFAULT_OUTPUT_DIR);
  const compareDir = parseOption('--compare');
  const result = await verifyAssets({ outputDir });
  const reproducibility = compareDir ? compareAssetDirectories(outputDir, compareDir) : null;
  console.log(JSON.stringify({ ...result, reproducibility }, null, 2));
}
