#!/usr/bin/env node
/** Focused F-07 regression checks for displaced and shared render materials. */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadThree } from './audit/_harness.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const THREE = loadThree();
let failures = 0;
let checks = 0;

function check(name, ok, detail = '') {
  checks += 1;
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? '  ' + detail : ''));
  if (!ok) failures += 1;
}

function loadCarRuntime() {
  const source = readFileSync(join(root, 'src/js/20-car.js'), 'utf8');
  const factory = new Function('THREE', 'MAT', source + '\nreturn { CAR, instanceMaterial, beginCarBuild, registerShellGroup, disposeGroupChildren };');
  const MAT = {};
  const api = factory(THREE, MAT);
  api.MAT = MAT;
  return api;
}

function disposalCounter(material) {
  const counter = { count: 0 };
  material.addEventListener('dispose', () => { counter.count += 1; });
  return counter;
}

function mesh(material) {
  return new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), material);
}

// A single original instance shared by several x-ray meshes must be released
// exactly once, while the shared x-ray material remains alive.
{
  const runtime = loadCarRuntime();
  runtime.MAT.xray = new THREE.MeshBasicMaterial();
  const xrayDisposals = disposalCounter(runtime.MAT.xray);
  const original = runtime.instanceMaterial(new THREE.MeshStandardMaterial());
  const originalDisposals = disposalCounter(original);
  const group = new THREE.Group();
  group.add(mesh(original), mesh(original));
  runtime.registerShellGroup(group);
  for (const child of group.children) child.material = runtime.MAT.xray;

  const stats = runtime.disposeGroupChildren(group);
  check('x-ray disposal releases the displaced original once',
    stats.materialDisposed === 1 && originalDisposals.count === 1,
    JSON.stringify({ stats, originalDisposals: originalDisposals.count }));
  check('x-ray disposal removes the original from the instance registry',
    runtime.CAR.assets.instanceMaterials.size === 0);
  check('x-ray disposal releases each owned geometry', stats.geometryDisposed === 2, String(stats.geometryDisposed));
  check('shared x-ray material survives group disposal',
    xrayDisposals.count === 0 && runtime.MAT.xray.userData.__disposed !== true);
}

// Array-valued current/original materials are flattened into the same set.
// Duplicates across both fields are disposed once; shared and cached assets skip.
{
  const runtime = loadCarRuntime();
  runtime.MAT.xray = new THREE.MeshBasicMaterial();
  runtime.MAT.shared = new THREE.MeshStandardMaterial();
  const cached = new THREE.MeshStandardMaterial();
  const flaggedShared = new THREE.MeshStandardMaterial();
  flaggedShared.userData.shared = true;
  runtime.CAR.decalCache.set('review', cached);
  const first = runtime.instanceMaterial(new THREE.MeshStandardMaterial());
  const second = runtime.instanceMaterial(new THREE.MeshStandardMaterial());
  const firstDisposals = disposalCounter(first);
  const secondDisposals = disposalCounter(second);
  const retained = [runtime.MAT.xray, runtime.MAT.shared, cached, flaggedShared];
  const retainedDisposals = retained.map(disposalCounter);

  const group = new THREE.Group();
  const firstMesh = mesh([first, runtime.MAT.shared, first]);
  const secondMesh = mesh([second, cached, flaggedShared]);
  group.add(firstMesh, secondMesh);
  runtime.registerShellGroup(group);
  firstMesh.material = runtime.MAT.xray;
  secondMesh.material = [second, runtime.MAT.xray];

  const stats = runtime.disposeGroupChildren(group);
  check('array original materials are released and de-duplicated',
    stats.materialDisposed === 2 && firstDisposals.count === 1 && secondDisposals.count === 1,
    JSON.stringify({ stats, first: firstDisposals.count, second: secondDisposals.count }));
  check('array disposal leaves no registered originals',
    runtime.CAR.assets.instanceMaterials.size === 0);
  check('shared, cached and x-ray array entries are not disposed',
    retained.every((material) => material.userData.__disposed !== true) && retainedDisposals.every((counter) => counter.count === 0),
    retainedDisposals.map((counter) => counter.count).join(','));
  check('repeat disposal is a no-op after children are detached',
    runtime.disposeGroupChildren(group).materialDisposed === 0 && firstDisposals.count === 1 && secondDisposals.count === 1);
}

// Model the ownership accounting of repeated x-ray rebuilds independently of
// browser timing; the browser suite exercises the actual buildCar path.
{
  const runtime = loadCarRuntime();
  runtime.MAT.xray = new THREE.MeshBasicMaterial();
  const rebuilds = 6;
  for (let index = 0; index < rebuilds; index += 1) {
    runtime.beginCarBuild();
    const original = runtime.instanceMaterial(new THREE.MeshStandardMaterial());
    const group = new THREE.Group();
    group.add(mesh(original));
    runtime.registerShellGroup(group);
    group.children[0].material = runtime.MAT.xray;
    runtime.disposeGroupChildren(group);
  }
  const totals = runtime.CAR.assets.totals;
  check('repeated x-ray rebuild accounting stays bounded',
    totals.instanceMaterialCreated === rebuilds && totals.instanceMaterialDisposed === rebuilds && runtime.CAR.assets.instanceMaterials.size === 0,
    JSON.stringify(totals));
}

// Verify static visual-stability material invariants (depthWrite & polygonOffset).
{
  const sceneSrc = readFileSync(join(root, 'src/js/10-scene.js'), 'utf8');
  const carSrc = readFileSync(join(root, 'src/js/20-car.js'), 'utf8');
  const matBlocks = ['loadArrow', 'tireForce', 'tireForceSat', 'cg', 'cgLine', 'aeroCop', 'aeroCopArrow'];
  const allDisableDepthWrite = matBlocks.every((name) => {
    const m = sceneSrc.match(new RegExp('MAT\\.' + name + '\\s*=\\s*new THREE\\.[\\s\\S]*?\\}\\);'));
    return Boolean(m && /depthWrite:\s*false/.test(m[0]));
  });
  check('transparent overlay materials disable depthWrite to prevent sorting flicker', allDisableDepthWrite);
  check('x-ray shell uses FrontSide with depthWrite:false for stable sorting',
    /MAT\.xray\s*=\s*new THREE\.MeshBasicMaterial\(\{[\s\S]*?depthWrite:\s*false[\s\S]*?side:\s*THREE\.FrontSide/.test(sceneSrc));
  check('tyre sidewall bands enable polygonOffset against sidewall rubber',
    /MAT\.tyreBand\s*=\s*new THREE\.MeshBasicMaterial\(\{[\s\S]*?polygonOffset:\s*true/.test(carSrc));
}

console.log('');
if (failures) {
  console.log('FAIL  ' + failures + ' review-render check(s) failed');
  process.exit(1);
}
console.log('PASS  ' + checks + ' review-render checks');
