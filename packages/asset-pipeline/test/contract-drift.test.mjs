import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  CORE_MESH_NAMES,
  MAX_GLB_BYTES,
  MAX_GLB_GZIP_BYTES,
  MAX_TEXTURE_ENV_MANIFEST_BYTES,
  REPO_ROOT,
  computeSourceHash,
  stableJson,
} from '../src/common.mjs';

const contract = readFileSync(join(REPO_ROOT, 'docs/plan/contracts.v5-nextgen.md'), 'utf8');
const plan = readFileSync(join(REPO_ROOT, 'docs/plan/v1-rust-webgpu-refactor-plan.md'), 'utf8');
const generator = readFileSync(join(REPO_ROOT, 'tools/build-car-asset.mjs'), 'utf8');
const car = readFileSync(join(REPO_ROOT, 'src/js/20-car.js'), 'utf8');
const scene = readFileSync(join(REPO_ROOT, 'src/js/10-scene.js'), 'utf8');

test('R2 constants match the frozen v5.2 contract', () => {
  assert.equal(MAX_GLB_BYTES, 614400);
  assert.equal(MAX_GLB_GZIP_BYTES, 286720);
  assert.equal(MAX_TEXTURE_ENV_MANIFEST_BYTES, 1433600);
  assert.match(contract, /\.glb <= 600 KiB/);
  assert.match(contract, /gzip -9 <= 280 KiB/);
  assert.match(contract, /manifest <= 1,400 KiB/);
  assert.match(contract, />= 65%/);
  assert.match(contract, /EXT_meshopt_compression/);
  assert.match(contract, /KHR_mesh_quantization/);
});

test('nine core names and seven zone order remain traceable to source', () => {
  for (const name of CORE_MESH_NAMES) assert.ok(generator.includes("'" + name + "'"), name);
  const zones = ['front', 'rear', 'bodyRearBridge', 'gearbox', 'frontSpan', 'rearSpan', 'bridge'];
  const tick = String.fromCharCode(96);
  const positions = zones.map((zone) => plan.indexOf(tick + zone + tick, plan.indexOf('aZoneId')));
  assert.ok(positions.every((position) => position >= 0));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
});

test('18 decals mean 17 conforming call sites plus one active rear-flap decal', () => {
  assert.equal((car.match(/makeConformingPatchGeometry\(/g) ?? []).length - 1, 17);
  assert.match(car, /rwBackDecal\.name = 'rear-wing-decal'/);
  assert.match(car, /rwFlap2\.add\(rwBackDecal\)/);
});

test('25 logical texture sources include padPlate and both bump maps', () => {
  for (const id of ['TEX.asphalt', 'TEX.baseGauge', 'TEX.padPlate', 'TEX.carbonBump', 'TEX.rubberBump']) {
    assert.ok(scene.includes(id), id);
  }
  for (const id of ['createTorsionStripeTexture', 'createVernierDialTexture', 'textMaterialSidepod', 'createSteeringOledTexture', 'createRadiatorCoreTexture']) {
    assert.ok(car.includes(id), id);
  }
});

test('source hashes and canonical JSON are deterministic', () => {
  assert.equal(computeSourceHash(), computeSourceHash());
  const text = stableJson({ z: 1, a: { y: 2, b: 3 } });
  assert.deepEqual(Object.keys(JSON.parse(text)), ['a', 'z']);
  assert.ok(text.endsWith('\n'));
});
