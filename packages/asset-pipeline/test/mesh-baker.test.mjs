import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { buildCarAssetSourceParts } from '../../../tools/build-car-asset.mjs';
import {
  LOGICAL_PATCH_GROUPS,
  REF_DIMS,
  ZONE_IDS,
  analyzeRearWingDecalPositions,
  createBodyworkRuntime,
  deformNormal,
  deformPart,
  deformPoint,
  mapFloorPoint,
  normalizeDims,
  runParameterMatrix,
  splitTriplanarUV
} from '../src/deformation.mjs';
import { analyzeClosedShell, bakeMesh } from '../src/mesh-baker.mjs';

const sourceParts = buildCarAssetSourceParts();
let runtimePromise;

function getRuntime() {
  runtimePromise ||= createBodyworkRuntime(sourceParts);
  return runtimePromise;
}

test('ZONE_IDS freezes the seven contract values', () => {
  assert.deepEqual(ZONE_IDS, {
    front: 0,
    rear: 1,
    bodyRearBridge: 2,
    gearbox: 3,
    frontSpan: 4,
    rearSpan: 5,
    bridge: 6
  });
  assert.equal(new Set(sourceParts.map((part) => part.zone)).size, 6);
  for (const part of sourceParts) assert.ok(Number.isInteger(ZONE_IDS[part.zone]));
});

test('all 36 independent pre-merge shells are watertight and outward', () => {
  assert.equal(sourceParts.closedShells.length, 36);
  for (const shell of sourceParts.closedShells) {
    const stats = analyzeClosedShell(shell.mesh);
    assert.equal(stats.watertight, true, shell.label + ': ' + JSON.stringify(stats));
    assert.equal(stats.positiveVolume, true, shell.label);
    assert.equal(stats.degenerateTriangles, 0, shell.label);
  }
});

test('triplanar split keeps every source triangle on one projection axis', () => {
  for (const part of sourceParts) {
    const geometry = splitTriplanarUV(part.split);
    const { positions: p, indices, uvs } = geometry;
    for (let i = 0; i < indices.length; i += 3) {
      const ids = [indices[i], indices[i + 1], indices[i + 2]];
      const [a, b, c] = ids.map((id) => [p[id * 3], p[id * 3 + 1], p[id * 3 + 2]]);
      const ab = b.map((v, k) => v - a[k]);
      const ac = c.map((v, k) => v - a[k]);
      const face = [ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]].map(Math.abs);
      const axis = face[1] >= face[0] && face[1] >= face[2] ? 0 : face[2] >= face[0] ? 1 : 2;
      for (const id of ids) {
        const point = [p[id * 3], p[id * 3 + 1], p[id * 3 + 2]];
        const expected = axis === 0 ? [point[0] * 1.6, point[2] * 1.6] : axis === 1 ? [point[0] * 1.6, point[1] * 1.6] : [point[2] * 1.6, point[1] * 1.6];
        assert.ok(Math.abs(uvs[id * 2] - expected[0]) < 1e-5, part.name);
        assert.ok(Math.abs(uvs[id * 2 + 1] - expected[1]) < 1e-5, part.name);
      }
    }
  }
});

test('floor REF mapping is deliberately non-identity and is applied only once', () => {
  const xCutRef = REF_DIMS.xR + 0.355;
  const mapped = mapFloorPoint(xCutRef, 0, REF_DIMS);
  assert.ok(Math.abs(mapped.x - xCutRef) > 0.04);
  assert.ok(Math.abs(mapped.x - (REF_DIMS.xR + 0.397)) < 1e-12);
  const bodyPoint = deformPoint('bodyRearBridge', [0.25, 0.5, 0.1], REF_DIMS);
  assert.deepEqual(bodyPoint, { x: 0.25, y: 0.5, z: 0.1 });
});

test('unmapped REF export uses identity floor stays while the matrix runtime stays mapped', async () => {
  const runtime = await getRuntime();
  const mapped = runtime.build(REF_DIMS);
  const unmapped = runtime.build(REF_DIMS, { unmappedRef: true });
  const minX = (built) => {
    const position = built.bodywork.getObjectByName('rear-floor-stays').geometry.attributes.position;
    let value = Infinity;
    for (let i = 0; i < position.count; i++) value = Math.min(value, position.getX(i));
    return value;
  };
  assert.ok(minX(unmapped) < -1.14, String(minX(unmapped)));
  assert.ok(minX(mapped) > -1.14, String(minX(mapped)));
  const floor = unmapped.bodywork.getObjectByName('floor-venturi').geometry.attributes.position.array;
  const sourceFloor = splitTriplanarUV(sourceParts.find((part) => part.name === 'floor-venturi').split).positions;
  assert.deepEqual(floor, sourceFloor);
  const remapped = runtime.build(REF_DIMS);
  assert.ok(minX(remapped) > -1.14, 'matrix-mode build must restore the real floor mapping');
});

test('rear-wing analytic underside validates all 65 samples and detects burial', async () => {
  const built = (await getRuntime()).build(REF_DIMS);
  const geometry = built.bodywork.getObjectByName('rear-wing-decal').geometry;
  const surface = geometry.userData.analyticSurface;
  assert.equal(surface.halfSpan, 0.511);
  const analysis = analyzeRearWingDecalPositions(geometry.attributes.position.array, surface);
  assert.equal(analysis.analyticSampleCount, 65);
  assert.equal(analysis.rayMisses, 0);
  assert.equal(analysis.buriedVertices, 0);
  assert.ok(analysis.maxVerticalOffsetErrorM < 1e-6);
  assert.ok(analysis.minClearanceM > 0.0027);
  const corrupted = geometry.attributes.position.array.slice();
  corrupted[1] += 0.02;
  const rejected = analyzeRearWingDecalPositions(corrupted, surface);
  assert.ok(rejected.rayMisses > 0);
  assert.ok(rejected.buriedVertices > 0);
});

test('boundary deformations remain finite with unit normals for all nine parts', () => {
  const cases = [
    { wheelbase: 3.2, trackFront: 1.45, trackRear: 1.4, wheelRadius: 0.31, tireWidthF: 0.24, tireWidthR: 0.24 },
    { wheelbase: 3.9, trackFront: 1.75, trackRear: 1.72, wheelRadius: 0.39, tireWidthF: 0.5, tireWidthR: 0.5 }
  ];
  for (const spec of cases) {
    const dims = normalizeDims(spec);
    for (const part of sourceParts) {
      const deformed = deformPart(part, dims);
      assert.ok(deformed.positions.every(Number.isFinite), part.name);
      assert.ok(deformed.normals.every(Number.isFinite), part.name);
      for (let i = 0; i < deformed.normals.length; i += 3) {
        assert.ok(Math.abs(Math.hypot(...deformed.normals.subarray(i, i + 3)) - 1) < 1e-5, part.name);
      }
    }
    const n = deformNormal('bridge', [0.2, 0.9, -0.3], [-1.2, 0.1, 0.5], dims);
    assert.ok(Math.abs(Math.hypot(n.x, n.y, n.z) - 1) < 1e-12);
  }
});

test('original bodywork produces 18 logical decals and 32 physical patches with real clearance', async () => {
  const built = (await getRuntime()).build(REF_DIMS);
  assert.equal(built.patchCalls.length, 31);
  assert.equal(built.logicalDecals.length, 18);
  assert.equal(LOGICAL_PATCH_GROUPS.flatMap((group) => group.patchIds).length, 32);
  const ids = built.logicalDecals.flatMap((group) => group.mesh.userData.patchIds).sort((a, b) => a - b);
  assert.deepEqual(ids, Array.from({ length: 32 }, (_, i) => i));
  for (const group of built.logicalDecals) {
    assert.equal(group.mesh.geometry.userData.rayMisses, 0, group.mesh.name);
    assert.equal(group.mesh.geometry.userData.buriedVertices, 0, group.mesh.name);
    assert.ok(group.mesh.geometry.userData.minClearanceM > 0, group.mesh.name);
  }
  assert.equal(built.bodywork.getObjectByName('rear-wing-decal').parent.name, 'rear-wing-flap2');
  assert.equal(built.bodywork.getObjectByName('sidepod-louvers-extra').geometry.attributes.position.count / 99, 10);
  assert.equal(built.bodywork.getObjectByName('engine-cover-louvers').geometry.attributes.position.count / 99, 20);
  assert.equal(built.diagnostics.rearBodyGapMm, 0);
  assert.equal(built.diagnostics.rearWingPylonOverlapMm, 0);
  assert.equal(built.diagnostics.floorWheelPenetrations, 0);
});

test('parameter matrix summary is deterministic and checks REF plus both legal corners', async () => {
  const runtime = await getRuntime();
  const matrix = await runParameterMatrix({
    runtime,
    cases: [
      REF_DIMS,
      { wheelbase: 3.2, trackFront: 1.45, trackRear: 1.4, wheelRadius: 0.31, tireWidthF: 0.24, tireWidthR: 0.24 },
      { wheelbase: 3.9, trackFront: 1.75, trackRear: 1.72, wheelRadius: 0.39, tireWidthF: 0.5, tireWidthR: 0.5 }
    ]
  });
  assert.equal(matrix.cases, 3);
  assert.deepEqual(matrix.steeringAnglesDeg, [0, 18, -18]);
  assert.deepEqual(matrix.failures, []);
  assert.equal(matrix.maxima.rayMisses, 0);
  assert.equal(matrix.maxima.buriedVertices, 0);
  assert.ok(matrix.maxima.bargeboardFrontExcessM >= 0);
  assert.equal('buildMs' in matrix.maxima, false);
});

test('full GLB bake integration (FS01_BAKE_TEST=1)', { skip: process.env.FS01_BAKE_TEST !== '1', timeout: 240000 }, async () => {
  const outputDir = await mkdtemp(join(process.cwd(), '.mesh-bake-test-'));
  try {
    const result = await bakeMesh({ outputDir, runtime: await getRuntime(), sourceParts });
    assert.ok(result.bytes <= 600 * 1024, String(result.bytes));
    assert.ok(result.gzipBytes <= 280 * 1024, String(result.gzipBytes));
    assert.equal(result.primitives.length, 31);
    assert.equal(result.parameterMatrix.cases, 81);
    assert.deepEqual(result.parameterMatrix.failures, []);
    const decals = result.primitives.filter((primitive) => primitive.primitiveRole === 'decalPatch');
    assert.equal(decals.filter((primitive) => primitive.atlasBinding !== null).length, 7);
    assert.equal(decals.filter((primitive) => primitive.atlasBinding === null).length, 11);
    const expectedRegions = {
      'nose-decal-26': 'number-nose-26',
      'sidepod-decal': 'sidepod-26-left',
      'rear-wing-decal': 'rear-wing-flap-26',
      'fw-endplate-decal': 'fw-ep-26',
      'rw-endplate-decal': 'rw-ep-26',
      'fin-decal-26': 'fin-number-26',
      'fia-marshal-badges': 'marshal-badges-26'
    };
    for (const [name, region] of Object.entries(expectedRegions)) {
      const binding = decals.find((primitive) => primitive.name === name).atlasBinding;
      assert.equal(binding.region, region);
      assert.equal(binding.texture, 'textures/decalAtlas.ktx2');
      assert.equal(binding.sRGB, true);
      assert.equal(binding.uvTransform, 'uv*uvSize+uvTopLeft');
      assert.ok(!JSON.stringify(binding).includes('padPlate'));
    }
    assert.deepEqual(decals.find((primitive) => primitive.name === 'sidepod-decal').atlasBinding.alternateRegions, ['sidepod-26-right']);
    assert.deepEqual(decals.find((primitive) => primitive.name === 'nose-decal-26').atlasBinding.uvTopLeft, [0, 0]);
    assert.deepEqual(decals.find((primitive) => primitive.name === 'nose-decal-26').atlasBinding.uvSize, [0.5, 0.25]);
    for (const detail of result.primitives.filter((primitive) => primitive.primitiveRole === 'detailMesh')) {
      assert.equal(detail.coordinateSpace, 'unmapped-ref-source');
    }
    const rear = decals.find((primitive) => primitive.name === 'rear-wing-decal');
    assert.equal(rear.analyticReadbackSampleCount, 65);
    assert.equal(rear.analyticReadbackRayMisses, 0);
    assert.equal(rear.analyticReadbackBuriedVertices, 0);
    assert.ok(rear.analyticReadbackMaxVerticalOffsetErrorM <= 0.001);
    assert.ok(rear.analyticReadbackMinNormalClearanceM > 0);
    assert.ok(result.decodeMetrics.p95 < 5, JSON.stringify(result.decodeMetrics));
    console.log(JSON.stringify({ bytes: result.bytes, gzipBytes: result.gzipBytes, sha256: result.sha256, vertexCount: result.vertexCount, triangleCount: result.triangleCount, decodeMetrics: result.decodeMetrics, parameterMatrix: result.parameterMatrix }));
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});
