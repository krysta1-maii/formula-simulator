import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { dequantize } from '@gltf-transform/functions';
import { MeshoptDecoder } from 'meshoptimizer';
import * as THREE from 'three';
import { buildCarAssetSourceParts } from '../src/legacy-geometry/car-asset-source.mjs';
import {
  LOGICAL_PATCH_GROUPS,
  REAR_WING_FLAP2_META,
  REF_DIMS,
  SPECIAL_ZONE_IDS,
  ZONE_IDS,
  analyzeRearWingDecalPositions,
  buildRearFloorStaysDualZoneMeta,
  computeRearFloorStayWeights,
  createBodyworkRuntime,
  deformNormal,
  deformPart,
  deformPoint,
  deformRearFloorStayPoint,
  deformRearFloorStaysGeometry,
  deformRearWingFlapLocal,
  deformRearWingFlapLocalToWorld,
  deformTangent,
  mapFloorPoint,
  normalizeDims,
  rearWingFlap2Transform,
  runParameterMatrix,
  splitTriplanarUV
} from '../src/deformation.mjs';
import {
  CROSS_AXIS_UV_TOLERANCE,
  MAX_TANGENT_NORMAL_DOT,
  analyzeClosedShell,
  bakeMesh
} from '../src/mesh-baker.mjs';

const sourceParts = buildCarAssetSourceParts();
let runtimePromise;

function getRuntime() {
  runtimePromise ||= createBodyworkRuntime(sourceParts);
  return runtimePromise;
}

test('ZONE_IDS freezes the seven contract values and SPECIAL_ZONE_IDS separates non-static modes', () => {
  assert.deepEqual(ZONE_IDS, {
    front: 0,
    rear: 1,
    bodyRearBridge: 2,
    gearbox: 3,
    frontSpan: 4,
    rearSpan: 5,
    bridge: 6
  });
  assert.deepEqual(SPECIAL_ZONE_IDS, {
    dualAnchorStay: 254,
    rearWingFlap2Local: 255
  });
  assert.equal(new Set(sourceParts.map((part) => part.zone)).size, 6);
  for (const part of sourceParts) assert.ok(Number.isInteger(ZONE_IDS[part.zone]));
  assert.equal(CROSS_AXIS_UV_TOLERANCE, 0.003);
  assert.equal(MAX_TANGENT_NORMAL_DOT, 0.05);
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

test('floor REF mapping is deliberately non-identity and deformPoint handles all overloads (R2-F29)', () => {
  const xCutRef = REF_DIMS.xR + 0.355;
  const mapped = mapFloorPoint(xCutRef, 0, REF_DIMS);
  assert.ok(Math.abs(mapped.x - xCutRef) > 0.04);
  assert.ok(Math.abs(mapped.x - (REF_DIMS.xR + 0.397)) < 1e-12);
  const bodyPoint = deformPoint('bodyRearBridge', [0.25, 0.5, 0.1], REF_DIMS);
  assert.deepEqual(bodyPoint, { x: 0.25, y: 0.5, z: 0.1 });
  assert.deepEqual(deformPoint('front', 0.25, 0.5, 0.1), { x: 0.25, y: 0.5, z: 0.1 });
  const customDims = { wheelbase: 3.9, trackFront: 1.75, trackRear: 1.72, wheelRadius: 0.39, tireWidthF: 0.5, tireWidthR: 0.5 };
  assert.deepEqual(
    deformPoint('front', 0.25, 0.5, 0.1, customDims),
    deformPoint('front', [0.25, 0.5, 0.1], customDims)
  );
  assert.deepEqual(
    deformPoint('bridge', -1.2, 0.1, 0.5, customDims),
    deformPoint('bridge', [-1.2, 0.1, 0.5], customDims)
  );
});

test('deformTangent stays unit, orthogonal to deformNormal, and preserves handedness (R2-F12)', () => {
  const dims = normalizeDims({ wheelbase: 3.9, trackFront: 1.75, trackRear: 1.72, wheelRadius: 0.39, tireWidthF: 0.5, tireWidthR: 0.5 });
  const testCases = [
    { zone: 'front', p: [1.1, 0.4, 0.2], n: [0, 1, 0], t: [1, 0, 0, 1] },
    { zone: 'bodyRearBridge', p: [-1.1, 0.5, 0.3], n: [0.2, 0.7, 0.685565], t: [0.95, -0.2, -0.072, -1] },
    { zone: 'gearbox', p: [-1.3, 0.3, 0.1], n: [0.1, 0.9, 0.424264], t: [0.9, -0.1, 0, 1] },
    { zone: 'frontSpan', p: [1.8, 0.2, 0.7], n: [0, 0.6, 0.8], t: [1, 0, 0, -1] },
    { zone: 'rearSpan', p: [-2.1, 0.8, 0.4], n: [0.3, 0.8, 0.519615], t: [0, -0.544, 0.839, 1] },
    { zone: 'bridge', p: [-1.25, 0.08, 0.55], n: [0.2, 0.9, -0.387298], t: [0.97, -0.2, 0.04, -1] }
  ];
  for (const tc of testCases) {
    const nLen = Math.hypot(...tc.n);
    const nUnit = tc.n.map((v) => v / nLen);
    const nDef = deformNormal(tc.zone, nUnit, tc.p, dims);
    const tDef = deformTangent(tc.zone, tc.t, nUnit, tc.p, dims);
    assert.ok(Math.abs(Math.hypot(tDef.x, tDef.y, tDef.z) - 1) < 1e-12, tc.zone);
    assert.ok(Math.abs(nDef.x * tDef.x + nDef.y * tDef.y + nDef.z * tDef.z) < 1e-12, tc.zone);
    assert.equal(tDef.w, tc.t[3] < 0 ? -1 : 1, tc.zone);
  }
});

test('rear-wing-flap2 local transform and rear-floor-stays dual-anchor sweep match buildBodywork within 0.5 mm (R2-F04, R2-F05)', async () => {
  const runtime = await getRuntime();
  const unmapped = runtime.build(REF_DIMS, { unmappedRef: true });
  const unmappedRw = unmapped.bodywork.getObjectByName('rear-wing-decal').geometry.attributes.position.array;
  const unmappedStaysMesh = unmapped.bodywork.getObjectByName('rear-floor-stays');
  const unmappedStays = unmappedStaysMesh.geometry.attributes.position.array;
  const dualZone = buildRearFloorStaysDualZoneMeta(Math.abs(unmappedStaysMesh.userData.stayAnchors[0].stayB[2]));
  const stayWeights = computeRearFloorStayWeights(unmappedStays, dualZone);
  assert.equal(REAR_WING_FLAP2_META.baseAngle, -0.34);
  assert.equal(REAR_WING_FLAP2_META.aeroScale, 0.88);
  const corners = [
    REF_DIMS,
    { wheelbase: 3.2, trackFront: 1.45, trackRear: 1.4, wheelRadius: 0.31, tireWidthF: 0.24, tireWidthR: 0.24 },
    { wheelbase: 3.9, trackFront: 1.75, trackRear: 1.72, wheelRadius: 0.39, tireWidthF: 0.5, tireWidthR: 0.5 }
  ];
  const vTmp = new THREE.Vector3();
  for (const spec of corners) {
    const built = runtime.build(spec);
    const rwMesh = built.bodywork.getObjectByName('rear-wing-decal');
    const actualRw = rwMesh.geometry.attributes.position.array;
    let rwMaxErrMm = 0;
    for (let i = 0; i < unmappedRw.length; i += 3) {
      const local = deformRearWingFlapLocal([unmappedRw[i], unmappedRw[i + 1], unmappedRw[i + 2]], spec);
      assert.ok(Math.abs(local.x - actualRw[i]) < 1e-6);
      assert.ok(Math.abs(local.y - actualRw[i + 1]) < 1e-6);
      assert.ok(Math.abs(local.z - actualRw[i + 2]) < 1e-6);
      const world = deformRearWingFlapLocalToWorld([unmappedRw[i], unmappedRw[i + 1], unmappedRw[i + 2]], spec, 0);
      vTmp.set(actualRw[i], actualRw[i + 1], actualRw[i + 2]).applyMatrix4(rwMesh.matrixWorld);
      rwMaxErrMm = Math.max(rwMaxErrMm, Math.hypot(world.x - vTmp.x, world.y - vTmp.y, world.z - vTmp.z) * 1000);
    }
    assert.ok(rwMaxErrMm < 0.01, `rear-wing-decal err=${rwMaxErrMm} mm`);
    const tf = rearWingFlap2Transform(spec, 0.25);
    assert.ok(Math.abs(tf.rotationZ - (-0.34 + 0.25 * 0.88)) < 1e-12);

    const actualStays = built.bodywork.getObjectByName('rear-floor-stays').geometry.attributes.position.array;
    const defStays = deformRearFloorStaysGeometry(unmappedStays, stayWeights, spec, dualZone);
    let stayMaxErrMm = 0;
    for (let i = 0; i < unmappedStays.length; i += 3) {
      const errMm = Math.hypot(
        defStays[i] - actualStays[i],
        defStays[i + 1] - actualStays[i + 1],
        defStays[i + 2] - actualStays[i + 2]
      ) * 1000;
      stayMaxErrMm = Math.max(stayMaxErrMm, errMm);
    }
    assert.ok(stayMaxErrMm < 0.01, `rear-floor-stays err=${stayMaxErrMm} mm`);
    const pt0 = deformRearFloorStayPoint([unmappedStays[0], unmappedStays[1], unmappedStays[2]], stayWeights[0], spec, dualZone);
    assert.ok(Math.hypot(pt0.x - defStays[0], pt0.y - defStays[1], pt0.z - defStays[2]) < 1e-6);
  }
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

test('original bodywork produces 18 logical decals and 32 physical patches with explicit detailCounts', async () => {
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
  assert.equal(built.bodywork.getObjectByName('rear-floor-stays').userData.detailCount, 2);
  assert.equal(built.bodywork.getObjectByName('nose-pitot').userData.detailCount, 1);
  assert.equal(built.bodywork.getObjectByName('sidepod-louvers-extra').userData.detailCount, 10);
  assert.equal(built.bodywork.getObjectByName('engine-cover-louvers').userData.detailCount, 20);
  assert.equal(built.diagnostics.rearBodyGapMm, 0);
  assert.equal(built.diagnostics.rearWingPylonOverlapMm, 0);
  assert.equal(built.diagnostics.floorWheelPenetrations, 0);
  assert.equal(built.diagnostics.floorStayMisses, 0);
  assert.ok(Number.isFinite(built.diagnostics.rwPylonMaxX));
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
  assert.equal(matrix.maxima.floorStayMisses, 0);
  assert.ok(matrix.maxima.bargeboardFrontExcessM >= 0);
  assert.equal('buildMs' in matrix.maxima, false);
});

test('full GLB bake integration (FS01_BAKE_TEST=1)', { skip: process.env.FS01_BAKE_TEST !== '1', timeout: 240000 }, async () => {
  const outputDir = await mkdtemp(join(tmpdir(), 'fs01-mesh-bake-test-'));
  try {
    const result = await bakeMesh({ outputDir, runtime: await getRuntime(), sourceParts });
    assert.ok(result.bytes <= 600 * 1024, String(result.bytes));
    assert.ok(result.gzipBytes <= 280 * 1024, String(result.gzipBytes));
    assert.equal(result.primitives.length, 31);
    assert.equal(result.parameterMatrix.cases, 81);
    assert.equal(result.parameterMatrix.bakedGlbVerified, true);
    assert.deepEqual(result.parameterMatrix.failures, []);
    assert.equal(result.parameterMatrix.maxima.floorStayMisses, 0);
    assert.equal(result.parameterMatrix.maxima.quantizedDecalBuriedVertices, 0);
    assert.ok(result.parameterMatrix.maxima.rearWingDecalMaxErrMm <= 0.5, String(result.parameterMatrix.maxima.rearWingDecalMaxErrMm));
    assert.ok(result.parameterMatrix.maxima.rearFloorStaysMaxErrMm <= 0.5, String(result.parameterMatrix.maxima.rearFloorStaysMaxErrMm));
    assert.equal(result.sourceStats.positionDequantization.requiredPreStep, true);
    assert.equal(result.sourceStats.uvQuantizationByRole.decalPatch.uvTopDown, true);
    assert.equal(result.activeNodes.length, 1);
    assert.equal(result.activeNodes[0].name, 'rear-wing-flap2');
    assert.equal(result.activeNodes[0].baseAngle, -0.34);
    assert.equal(result.activeNodes[0].aeroScale, 0.88);

    const decals = result.primitives.filter((primitive) => primitive.primitiveRole === 'decalPatch');
    assert.equal(decals.filter((primitive) => primitive.atlasBinding !== null).length, 7);
    assert.equal(decals.filter((primitive) => primitive.atlasBinding === null).length, 11);
    const expectedRegions = {
      'nose-decal-26': 'number-nose-26',
      'sidepod-decal': 'sidepod-26',
      'rear-wing-decal': 'rear-wing-flap-26',
      'fw-endplate-decal': 'fw-ep-26',
      'rw-endplate-decal': 'rw-ep-26',
      'fin-decal-26': 'fin-number-26',
      'fia-marshal-badges': 'marshal-badges-26'
    };
    for (const decal of decals) {
      assert.equal(decal.uvTopDown, true, decal.name);
      assert.equal(decal.quantizedBuriedVertices, 0, decal.name);
      assert.ok(decal.renderHints?.polygonOffset, decal.name);
    }
    for (const [name, region] of Object.entries(expectedRegions)) {
      const decal = decals.find((primitive) => primitive.name === name);
      const binding = decal.atlasBinding;
      assert.equal(binding.region, region);
      assert.equal(binding.texture, 'textures/decalAtlas.ktx2');
      assert.equal(binding.sRGB, true);
      assert.equal(binding.texelOrigin, 'top-left');
      assert.equal(binding.flipY, false);
      assert.equal(binding.uvTransform, 'uv*uvSize+uvTopLeft');
      assert.equal(binding.alternateRegions, undefined);
      assert.equal(decal.renderHints.alphaMode, 'BLEND');
      assert.equal(decal.renderHints.blendMode, 'straight-alpha');
      assert.equal(decal.renderHints.premultipliedAlpha, false);
      assert.equal(decal.renderHints.depthWrite, false);
      assert.ok(!JSON.stringify(binding).includes('padPlate'));
    }

    await MeshoptDecoder.ready;
    const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
    const doc = await io.read(join(outputDir, 'fs01-2026-car.glb'));
    await doc.transform(dequantize());
    for (const verticalDecalName of ['fw-endplate-decal', 'rw-endplate-decal', 'sidepod-decal', 'fin-decal-26', 'fia-marshal-badges']) {
      const node = doc.getRoot().listNodes().find((n) => n.getName() === verticalDecalName);
      const prim = node.getMesh().listPrimitives()[0];
      const pos = prim.getAttribute('POSITION');
      const uv = prim.getAttribute('TEXCOORD_0');
      const mat = new THREE.Matrix4().fromArray(node.getMatrix());
      let topVSum = 0, topCount = 0, botVSum = 0, botCount = 0;
      let minY = Infinity, maxY = -Infinity;
      const ys = [];
      for (let i = 0; i < pos.getCount(); i += 1) {
        const p = new THREE.Vector3(...pos.getElement(i, [])).applyMatrix4(mat);
        ys.push(p.y);
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      }
      const midY = (minY + maxY) * 0.5;
      for (let i = 0; i < pos.getCount(); i += 1) {
        const v = uv.getElement(i, [])[1];
        if (ys[i] > midY) { topVSum += v; topCount += 1; }
        else { botVSum += v; botCount += 1; }
      }
      assert.ok(topVSum / topCount < botVSum / botCount, `${verticalDecalName}: expected top V < bottom V for glTF top-down`);
    }

    const details = result.primitives.filter((primitive) => primitive.primitiveRole === 'detailMesh');
    for (const detail of details) {
      assert.equal(detail.coordinateSpace, 'unmapped-ref-source');
    }
    const stays = details.find((d) => d.name === 'rear-floor-stays');
    assert.equal(stays.zoneId, SPECIAL_ZONE_IDS.dualAnchorStay);
    assert.equal(stays.deformationMode, 'dual-anchor-sweep');
    assert.equal(stays.dualZone.weightAttribute, '_ZONE_WEIGHT');
    for (const louverName of ['sidepod-louvers', 'engine-cover-louvers']) {
      const louver = details.find((d) => d.name === louverName);
      assert.ok(louver.deformationApproximation.maxDeviationMm <= louver.deformationApproximation.boundMm);
    }

    const rear = decals.find((primitive) => primitive.name === 'rear-wing-decal');
    assert.equal(rear.zoneId, SPECIAL_ZONE_IDS.rearWingFlap2Local);
    assert.equal(rear.coordinateSpace, 'rear-wing-flap2-local');
    assert.equal(rear.parentNode, 'rear-wing-flap2');
    assert.equal(rear.analyticReadbackSampleCount, 65);
    assert.equal(rear.analyticReadbackRayMisses, 0);
    assert.equal(rear.analyticReadbackBuriedVertices, 0);
    assert.ok(rear.analyticReadbackMaxVerticalOffsetErrorM <= 0.001);
    assert.ok(rear.analyticReadbackMinNormalClearanceM > 0);
    assert.match(result.sha256, /^[0-9a-f]{64}$/);
    const glbBytes = await readFile(join(outputDir, 'fs01-2026-car.glb'));
    assert.equal(glbBytes.byteLength, result.bytes);
    assert.equal(createHash('sha256').update(glbBytes).digest('hex'), result.sha256);
    assert.equal(result.decodeMetrics.samples, 60);
    assert.equal(result.decodeMetrics.measurementMode, 'warm-embedded');
    assert.ok(result.decodeMetrics.views > 0, JSON.stringify(result.decodeMetrics));
    assert.ok(result.decodeMetrics.decodedBytes > 0, JSON.stringify(result.decodeMetrics));
    assert.ok(Number.isFinite(result.decodeMetrics.firstDecodeMs) && result.decodeMetrics.firstDecodeMs > 0, JSON.stringify(result.decodeMetrics));
    assert.ok(Number.isFinite(result.decodeMetrics.median) && result.decodeMetrics.median > 0, JSON.stringify(result.decodeMetrics));
    assert.ok(Number.isFinite(result.decodeMetrics.p95) && result.decodeMetrics.p95 > 0, JSON.stringify(result.decodeMetrics));
    assert.ok(Number.isFinite(result.decodeMetrics.max) && result.decodeMetrics.max >= result.decodeMetrics.p95, JSON.stringify(result.decodeMetrics));
    console.log(JSON.stringify({
      bytes: result.bytes,
      gzipBytes: result.gzipBytes,
      sha256: result.sha256,
      vertexCount: result.vertexCount,
      triangleCount: result.triangleCount,
      decodeMetrics: result.decodeMetrics,
      parameterMatrix: result.parameterMatrix
    }));
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});
