import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  CORE_MESH_NAMES,
  LOCKED_NODE_VERSION,
  MANIFEST_TOOL_VERSIONS,
  MAX_GLB_BYTES,
  MAX_GLB_GZIP_BYTES,
  MAX_TEXTURE_ENV_MANIFEST_BYTES,
  PACKAGE_ROOT,
  REPO_ROOT,
  TOOL_VERSIONS,
  computeSourceHash,
  stableJson,
} from '../src/common.mjs';
import { ZONE_IDS, ZONE_NAMES } from '../src/deformation.mjs';
import { CAR_SOURCES, SCENE_SOURCES } from '../src/raster.mjs';

const contract = readFileSync(join(REPO_ROOT, 'docs/plan/contracts.v5-nextgen.md'), 'utf8');
const plan = readFileSync(join(REPO_ROOT, 'docs/plan/v1-rust-webgpu-refactor-plan.md'), 'utf8');
const generator = readFileSync(join(REPO_ROOT, 'tools/build-car-asset.mjs'), 'utf8');
const car = readFileSync(join(REPO_ROOT, 'src/js/20-car.js'), 'utf8');
const scene = readFileSync(join(REPO_ROOT, 'src/js/10-scene.js'), 'utf8');
const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
const pipelinePkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8'));

function extractSection12(markdown) {
  const start = markdown.indexOf('\n## 12.');
  assert.ok(start >= 0, 'contracts.v5-nextgen.md missing section 12');
  const end = markdown.indexOf('\n## 13.', start + 1);
  return end > start ? markdown.slice(start, end) : markdown.slice(start);
}

function stripJsComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

test('R2 constants match the frozen v5.2 contract section 12', () => {
  const sec12 = extractSection12(contract);
  assert.equal(MAX_GLB_BYTES, 614400);
  assert.equal(MAX_GLB_GZIP_BYTES, 286720);
  assert.equal(MAX_TEXTURE_ENV_MANIFEST_BYTES, 1433600);
  assert.match(sec12, /\.glb <= 600 KiB/);
  assert.match(sec12, /gzip -9 <= 280 KiB/);
  assert.match(sec12, /manifest <= 1,400 KiB/);
  assert.match(sec12, />= 65%/);
  assert.match(sec12, /< 5\.0 ms/);
  assert.match(sec12, /EXT_meshopt_compression/);
  assert.match(sec12, /KHR_mesh_quantization/);
  assert.match(sec12, /closedShell/);
  assert.match(sec12, /decalPatch/);
  assert.match(sec12, /detailMesh/);
});

test('TOOL_VERSIONS and locked node version match package.json dynamically', () => {
  assert.deepEqual(TOOL_VERSIONS, pipelinePkg.dependencies);
  assert.equal(LOCKED_NODE_VERSION, rootPkg.engines.node);
  assert.equal(MANIFEST_TOOL_VERSIONS.node, 'v' + rootPkg.engines.node);
});

test('nine core names and seven zone order match ZONE_IDS and remain traceable to source', () => {
  for (const name of CORE_MESH_NAMES) assert.ok(generator.includes("'" + name + "'"), name);
  const expectedZones = ['front', 'rear', 'bodyRearBridge', 'gearbox', 'frontSpan', 'rearSpan', 'bridge'];
  assert.deepEqual(ZONE_NAMES, expectedZones);
  expectedZones.forEach((zone, index) => {
    assert.equal(ZONE_IDS[zone], index, `ZONE_IDS.${zone} drifted from ${index}`);
  });
  const tick = String.fromCharCode(96);
  const anchor = plan.indexOf('aZoneId');
  assert.ok(anchor >= 0);
  const positions = ZONE_NAMES.map((zone) => plan.indexOf(tick + zone + tick, anchor));
  assert.ok(positions.every((position) => position >= 0));
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
});

test('18 decals mean 17 conforming call sites plus one active rear-flap decal', () => {
  const code = stripJsComments(car);
  const defMatches = code.match(/\bfunction\s+makeConformingPatchGeometry\s*\(/g) ?? [];
  const allMatches = code.match(/\bmakeConformingPatchGeometry\s*\(/g) ?? [];
  assert.equal(defMatches.length, 1);
  assert.equal(allMatches.length - defMatches.length, 17);
  assert.match(code, /rwBackDecal\.name\s*=\s*'rear-wing-decal'/);
  assert.match(code, /rwFlap2\.add\(rwBackDecal\)/);
});

test('all 25 logical texture sources match SCENE_SOURCES and CAR_SOURCES', () => {
  assert.equal(SCENE_SOURCES.length, 14);
  assert.equal(CAR_SOURCES.length, 11);
  assert.equal(SCENE_SOURCES.length + CAR_SOURCES.length, 25);
  const sceneCode = stripJsComments(scene);
  const carCode = stripJsComments(car);
  for (const id of SCENE_SOURCES) {
    if (id === 'createMaterials#padPlate') {
      assert.ok(sceneCode.includes('TEX.padPlate'), 'missing TEX.padPlate in 10-scene.js');
    } else {
      assert.match(sceneCode, new RegExp(`\\bfunction\\s+${id}\\s*\\(`), 'missing ' + id + ' in 10-scene.js');
    }
  }
  for (const id of CAR_SOURCES) {
    assert.match(carCode, new RegExp(`\\bfunction\\s+${id}\\s*\\(`), 'missing ' + id + ' in 20-car.js');
  }
});

test('source hash matches across independent Node processes and canonical JSON sorts keys', () => {
  const expected = computeSourceHash();
  assert.match(expected, /^[0-9a-f]{64}$/);
  const child = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', "import { computeSourceHash } from './packages/asset-pipeline/src/common.mjs'; process.stdout.write(computeSourceHash());"],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, expected);
  const text = stableJson({ z: 1, a: { y: 2, b: 3 } });
  assert.deepEqual(Object.keys(JSON.parse(text)), ['a', 'z']);
  assert.ok(text.endsWith('\n'));
});
