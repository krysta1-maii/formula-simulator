import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  CORE_MESH_NAMES,
  LEGACY_GEOMETRY_DIR,
  MANIFEST_TOOL_VERSIONS,
  MAX_GLB_BYTES,
  MAX_GLB_GZIP_BYTES,
  MAX_TEXTURE_ENV_MANIFEST_BYTES,
  PACKAGE_ROOT,
  REPO_ROOT,
  TOOL_VERSIONS,
  WASM_ZLIB_VERSION,
  computeSourceHash,
  listFilesRecursive,
  resolveDependencyClosure,
  stableJson,
  validateNodeEngineSpec,
} from '../src/common.mjs';
import { ZONE_IDS, ZONE_NAMES } from '../src/deformation.mjs';
import { CAR_SOURCES, SCENE_SOURCES } from '../src/raster.mjs';

const contract = readFileSync(join(REPO_ROOT, 'docs/plan/contracts.v5-nextgen.md'), 'utf8');
const plan = readFileSync(join(REPO_ROOT, 'docs/plan/rust-webgpu-refactor-plan.md'), 'utf8');
const generator = readFileSync(join(LEGACY_GEOMETRY_DIR, 'car-asset-source.mjs'), 'utf8');
const car = readFileSync(join(LEGACY_GEOMETRY_DIR, '20-car.js'), 'utf8');
const scene = readFileSync(join(LEGACY_GEOMETRY_DIR, '10-scene.js'), 'utf8');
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

test('R2 constants match the frozen contract section 12 (with v0.9.0 M0.1 relaxed texture/env budget)', () => {
  const sec12 = extractSection12(contract);
  assert.equal(MAX_GLB_BYTES, 614400);
  assert.equal(MAX_GLB_GZIP_BYTES, 286720);
  assert.equal(MAX_TEXTURE_ENV_MANIFEST_BYTES, 32 * 1024 * 1024);
  assert.match(sec12, /\.glb <= 600 KiB/);
  assert.match(sec12, /gzip -9 <= 280 KiB/);
  assert.match(sec12, /manifest <= (?:1,400 KiB|32 M[i]?B)/);
  assert.match(sec12, />= 65%/);
  assert.match(sec12, /< 5\.0 ms/);
  assert.match(sec12, /EXT_meshopt_compression/);
  assert.match(sec12, /KHR_mesh_quantization/);
  assert.match(sec12, /closedShell/);
  assert.match(sec12, /decalPatch/);
  assert.match(sec12, /detailMesh/);
});

test('TOOL_VERSIONS, MANIFEST_TOOL_VERSIONS, and Node engine spec are decoupled from single-point Node pinning', () => {
  assert.deepEqual(TOOL_VERSIONS, pipelinePkg.dependencies);
  assert.deepEqual(MANIFEST_TOOL_VERSIONS, { ...pipelinePkg.dependencies, zlibWasm: WASM_ZLIB_VERSION });
  assert.equal(Object.hasOwn(MANIFEST_TOOL_VERSIONS, 'node'), false, 'manifest toolVersions must not pin host Node version');

  const parsedRoot = validateNodeEngineSpec(rootPkg.engines?.node);
  assert.ok(parsedRoot.minimum[0] >= 22);

  assert.deepEqual(validateNodeEngineSpec('22.22.1'), { spec: '22.22.1', isRange: false, minimum: [22, 22, 1] });
  assert.deepEqual(validateNodeEngineSpec('24.22.1'), { spec: '24.22.1', isRange: false, minimum: [24, 22, 1] });
  assert.deepEqual(validateNodeEngineSpec('>=24.0.0 <27'), { spec: '>=24.0.0 <27', isRange: true, minimum: [24, 0, 0] });
  assert.deepEqual(validateNodeEngineSpec('>=22.15.0 <27'), { spec: '>=22.15.0 <27', isRange: true, minimum: [22, 15, 0] });
  assert.throws(() => validateNodeEngineSpec(''), /non-empty/);
  assert.throws(() => validateNodeEngineSpec('20.19.0'), /below minimum/);
  assert.throws(() => validateNodeEngineSpec('>=22.14.0 <27'), /below minimum/);
  assert.throws(() => validateNodeEngineSpec('<27'), /lower bound/);
  assert.throws(() => validateNodeEngineSpec('>=26.0.0 <24.0.0'), /upper bound/);
});

test('asset-pipeline runtime sources have zero imports or reads from src/js, tools/build-car-asset, or root pnpm-lock.yaml', () => {
  const srcFiles = listFilesRecursive(join(PACKAGE_ROOT, 'src')).filter((file) => file.endsWith('.mjs'));
  for (const file of srcFiles) {
    if (file.includes('legacy-geometry')) continue;
    const code = stripJsComments(readFileSync(file, 'utf8'));
    assert.doesNotMatch(code, /\bsrc\/js\//, `${file} must not reference repo-root src/js/*`);
    assert.doesNotMatch(code, /build-car-asset\.mjs/, `${file} must not reference tools/build-car-asset.mjs`);
    assert.doesNotMatch(code, /pnpm-lock\.yaml/, `${file} must not read root pnpm-lock.yaml`);
    assert.doesNotMatch(code, /\bgzipSync\b/, `${file} must use deterministic WASM gzip9 instead of host node:zlib gzipSync`);
  }
  const closure = resolveDependencyClosure();
  assert.ok(closure.length >= Object.keys(pipelinePkg.dependencies).length);
  for (const [name, version] of Object.entries(pipelinePkg.dependencies)) {
    assert.ok(closure.includes(`${name}@${version}`), `missing ${name}@${version} in dependency closure`);
  }
});

test('nine core names and seven zone order match ZONE_IDS and remain traceable to cohesive legacy source', () => {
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

test('all 19 active logical texture sources match SCENE_SOURCES and CAR_SOURCES (unused legacy venue textures removed)', () => {
  assert.equal(SCENE_SOURCES.length, 8);
  for (const removed of [
    'createProvingGroundTexture',
    'createAsphaltTexture',
    'createFloorTexture',
    'createFloorGlowTexture',
    'createShadowTexture',
    'createBaseGaugeTexture',
  ]) {
    assert.equal(SCENE_SOURCES.includes(removed), false, `${removed} must be removed from SCENE_SOURCES`);
  }
  assert.equal(CAR_SOURCES.length, 11);
  assert.equal(SCENE_SOURCES.length + CAR_SOURCES.length, 19);
  const sceneCode = stripJsComments(scene);
  const carCode = stripJsComments(car);
  for (const id of SCENE_SOURCES) {
    if (id === 'createMaterials#padPlate') {
      assert.ok(sceneCode.includes('TEX.padPlate'), 'missing TEX.padPlate in legacy-geometry/10-scene.js');
    } else {
      assert.match(sceneCode, new RegExp(`\\bfunction\\s+${id}\\s*\\(`), 'missing ' + id + ' in legacy-geometry/10-scene.js');
    }
  }
  for (const id of CAR_SOURCES) {
    assert.match(carCode, new RegExp(`\\bfunction\\s+${id}\\s*\\(`), 'missing ' + id + ' in legacy-geometry/20-car.js');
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
