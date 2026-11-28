#!/usr/bin/env node
/** Focused F-07 + Wave 1/2 render regression checks. */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { loadThree } from './audit/_harness.mjs';
import { renderCarAssetModule, CAR_ASSET_OUT } from './build-car-asset.mjs';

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

// Wave 1/2 P1-4, P1-5, P1-6, P1-7 & P1-12 asset/bodywork/overlay regressions.
{
  const assetDisk = readFileSync(CAR_ASSET_OUT, 'utf8');
  const assetRendered = renderCarAssetModule();
  check('renderCarAssetModule() matches src/js/18-car-asset.js byte-for-byte',
    assetRendered === assetDisk,
    `disk=${assetDisk.length} rendered=${assetRendered.length}`);

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const assetFactory = new Function('THREE', 'clamp', 'Buffer',
    assetDisk + '\nreturn { FS_CAR_ASSET_REF, fsInflateRaw, decodeCarAssetPack, buildCarAssetGeometry };');
  const assetApi = assetFactory(THREE, clamp, Buffer);
  const pack = assetApi.decodeCarAssetPack();

  // Bad version byte (buf[4] !== 1) must throw instead of silently decoding.
  const badVerRaw = Buffer.from([0x46, 0x53, 0x30, 0x31, 2, 0]);
  const badVerB64 = deflateRawSync(badVerRaw).toString('base64');
  const badVerSrc = assetDisk.replace(/const FS_CAR_ASSET_PACK_B64 = '[^']+';/, `const FS_CAR_ASSET_PACK_B64 = '${badVerB64}';`);
  const badVerApi = new Function('THREE', 'clamp', 'Buffer', badVerSrc + '\nreturn { decodeCarAssetPack };')(THREE, clamp, Buffer);
  let badVerThrew = false;
  try { badVerApi.decodeCarAssetPack(); } catch (err) { badVerThrew = /unsupported version 2/.test(String(err.message || err)); }
  check('decodeCarAssetPack rejects unsupported format version byte (buf[4] !== 1)', badVerThrew);

  // Stored block after dynamic Huffman block must not drop buffered bytes.
  {
    class BitWriter {
      constructor() { this.bytes = []; this.buf = 0; this.len = 0; }
      write(val, n) {
        this.buf |= (val << this.len);
        this.len += n;
        while (this.len >= 8) { this.bytes.push(this.buf & 0xff); this.buf >>>= 8; this.len -= 8; }
      }
      align() { if (this.len > 0) { this.bytes.push(this.buf & 0xff); this.buf = 0; this.len = 0; } }
    }
    const bw = new BitWriter();
    bw.write(0, 1); bw.write(2, 2); // BFINAL=0, BTYPE=dynamic
    bw.write(0, 5); bw.write(0, 5); bw.write(15, 4);
    const clLenMap = new Array(19).fill(0);
    for (let s = 0; s <= 12; s += 1) clLenMap[s] = 4;
    clLenMap[16] = 4; clLenMap[17] = 4; clLenMap[18] = 4;
    const CL_ORDER = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];
    for (let i = 0; i < 19; i += 1) bw.write(clLenMap[CL_ORDER[i]], 3);
    const rev4 = (v) => ((v & 1) << 3) | ((v & 2) << 1) | ((v & 4) >> 1) | ((v & 8) >> 3);
    const clCode = {};
    let c = 0;
    for (let s = 0; s < 19; s += 1) if (clLenMap[s]) clCode[s] = rev4(c++);
    const emitCL = (s) => bw.write(clCode[s], 4);
    for (let s = 0; s <= 10; s += 1) emitCL(s + 2);
    emitCL(12);
    emitCL(18); bw.write(138 - 11, 7);
    emitCL(18); bw.write(106 - 11, 7);
    emitCL(1);
    emitCL(1);
    bw.write(0, 1); // EOB (1 bit)
    bw.write(1, 1); bw.write(0, 2); // BFINAL=1, BTYPE=stored
    bw.align();
    const payload = Buffer.from('HELLO_STORED');
    const tail = Buffer.alloc(4 + payload.length);
    tail.writeUInt16LE(payload.length, 0);
    tail.writeUInt16LE((~payload.length) & 0xffff, 2);
    payload.copy(tail, 4);
    const multiStream = Buffer.concat([Buffer.from(bw.bytes), tail]);
    const inflated = Buffer.from(assetApi.fsInflateRaw(multiStream)).toString('utf8');
    check('fsInflateRaw preserves bit-buffer bytes across dynamic->stored block boundary',
      inflated === 'HELLO_STORED',
      JSON.stringify(inflated));
  }

  // 2026 F1 Asset Pack quality checks: 9 parts, valid unit normals, outward winding,
  // 2026 bounds safe for test:camera, and zero beam wing.
  {
    const expectedParts = [
      'envelope-monocoque', 'envelope-engine-cover', 'envelope-gearbox', 'envelope-rear-carrier',
      'sidepod-right', 'sidepod-left', 'front-wing-static', 'rear-wing-static', 'floor-venturi'
    ];
    const hasAllParts = pack.version === 1 && pack.parts.size === 9 && expectedParts.every((n) => pack.parts.has(n));
    let totalTris = 0;
    let badNormals = 0;
    let totalNormals = 0;
    let totalNonDegTris = 0;
    let alignedTris = 0;
    let badIndices = 0;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;

    for (const part of pack.parts.values()) {
      totalTris += part.iCount / 3;
      if (part.vCount > 65535) badIndices += 1;
      for (let v = 0; v < part.vCount; v += 1) {
        const x = part.positions[v * 3], y = part.positions[v * 3 + 1], z = part.positions[v * 3 + 2];
        const nx = part.normals[v * 3], ny = part.normals[v * 3 + 1], nz = part.normals[v * 3 + 2];
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) badIndices += 1;
        minX = Math.min(minX, x); maxX = Math.max(maxX, x);
        minY = Math.min(minY, y); maxY = Math.max(maxY, y);
        minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
        const nLen = Math.hypot(nx, ny, nz);
        totalNormals += 1;
        if (!Number.isFinite(nLen) || Math.abs(nLen - 1) > 0.06) badNormals += 1;
      }
      for (let t = 0; t < part.iCount; t += 3) {
        const a = part.indices[t], b = part.indices[t + 1], c = part.indices[t + 2];
        if (a >= part.vCount || b >= part.vCount || c >= part.vCount) { badIndices += 1; continue; }
        const ax = part.positions[a * 3], ay = part.positions[a * 3 + 1], az = part.positions[a * 3 + 2];
        const bx = part.positions[b * 3], by = part.positions[b * 3 + 1], bz = part.positions[b * 3 + 2];
        const cx = part.positions[c * 3], cy = part.positions[c * 3 + 1], cz = part.positions[c * 3 + 2];
        const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
        const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
        const fnx = e1y * e2z - e1z * e2y;
        const fny = e1z * e2x - e1x * e2z;
        const fnz = e1x * e2y - e1y * e2x;
        const area2 = Math.hypot(fnx, fny, fnz);
        if (area2 < 1e-9) continue;
        totalNonDegTris += 1;
        const vnx = part.normals[a * 3] + part.normals[b * 3] + part.normals[c * 3];
        const vny = part.normals[a * 3 + 1] + part.normals[b * 3 + 1] + part.normals[c * 3 + 1];
        const vnz = part.normals[a * 3 + 2] + part.normals[b * 3 + 2] + part.normals[c * 3 + 2];
        if (fnx * vnx + fny * vny + fnz * vnz > 0) alignedTris += 1;
      }
    }
    const windingRatio = totalNonDegTris > 0 ? alignedTris / totalNonDegTris : 0;
    const invertedTris = totalNonDegTris - alignedTris;
    check('baked 2026 asset pack has 9 parts, >= 20k tris, and valid indices',
      hasAllParts && totalTris >= 20000 && badIndices === 0,
      `parts=${pack.parts.size} tris=${totalTris} badIdx=${badIndices}`);
    check('baked 2026 asset pack has unit vertex normals and strict 100% outward winding (0 inverted tris)',
      badNormals === 0 && totalNonDegTris > 0 && invertedTris === 0 && windingRatio === 1.0,
      `badNormals=${badNormals}/${totalNormals} winding=${(windingRatio * 100).toFixed(4)}% inverted=${invertedTris}`);
    check('baked 2026 asset pack stays within safe camera framing bounds at REF L=3.40',
      minX >= -2.55 && maxX <= 2.76 && minY >= -0.01 && maxY <= 1.07 && minZ >= -0.96 && maxZ <= 0.96,
      `X[${minX.toFixed(3)}..${maxX.toFixed(3)}] Y[${minY.toFixed(3)}..${maxY.toFixed(3)}] Z[${minZ.toFixed(3)}..${maxZ.toFixed(3)}]`);

    // 2026 static front-wing mainplane downforce-pitch check: mid-span TE strictly higher than LE.
    const fw = pack.parts.get('front-wing-static');
    let fwMinX = Infinity, fwMaxX = -Infinity;
    for (let v = 0; v < fw.vCount; v += 1) {
      const az = Math.abs(fw.positions[v * 3 + 2]);
      if (az >= 0.15 && az <= 0.45) {
        const x = fw.positions[v * 3];
        if (x < fwMinX) fwMinX = x;
        if (x > fwMaxX) fwMaxX = x;
      }
    }
    let leSumY = 0, leCount = 0, teSumY = 0, teCount = 0;
    for (let v = 0; v < fw.vCount; v += 1) {
      const az = Math.abs(fw.positions[v * 3 + 2]);
      if (az < 0.15 || az > 0.45) continue;
      const x = fw.positions[v * 3];
      const y = fw.positions[v * 3 + 1];
      if (x >= fwMaxX - 0.045) { leSumY += y; leCount += 1; }
      if (x <= fwMinX + 0.045) { teSumY += y; teCount += 1; }
    }
    const fwLeY = leCount ? leSumY / leCount : 0;
    const fwTeY = teCount ? teSumY / teCount : 0;
    check('baked 2026 static front-wing mainplane has positive downforce pitch (TE higher than LE)',
      leCount >= 20 && teCount >= 20 && fwTeY > fwLeY + 0.015,
      `LE_y=${fwLeY.toFixed(4)} TE_y=${fwTeY.toFixed(4)} dY=${((fwTeY - fwLeY) * 1000).toFixed(1)}mm`);

    // 2026 FIA rule: rear-wing-static has ZERO lower beam wing spanning between pylons & endplates.
    const rw = pack.parts.get('rear-wing-static');
    let beamWingVerts = 0;
    for (let v = 0; v < rw.vCount; v += 1) {
      const y = rw.positions[v * 3 + 1];
      const az = Math.abs(rw.positions[v * 3 + 2]);
      if (y >= 0.45 && y <= 0.64 && az >= 0.16 && az <= 0.28) {
        beamWingVerts += 1;
      }
    }
    check('baked 2026 rear-wing-static omits pre-2026 lower beam wing',
      beamWingVerts === 0,
      `beamWingZoneVerts=${beamWingVerts}`);

    // P2-4: Face-consistent triplanar UVs produce 0 torn triangles (maxUvSpan < 1.2) across all 9 parts,
    // and analytical normal transform eliminates any abrupt deformed-normal threshold pop.
    const uvCheckDims = [
      { label: 'ref', dims: { L: 3.40, xF: 1.70, xR: -1.70, tf: 1.60, tr: 1.51, R: 0.355, wF: 0.280, wR: 0.375 } },
      { label: 'extreme', dims: { L: 3.90, xF: 1.95, xR: -1.95, tf: 1.45, tr: 1.40, R: 0.39, wF: 0.280, wR: 0.375 } }
    ];
    let totalTornTris = 0;
    let worstUvSpan = 0;
    let worstUvPart = '';
    for (const cfg of uvCheckDims) {
      for (const name of expectedParts) {
        const geo = assetApi.buildCarAssetGeometry(name, cfg.dims);
        const uv = geo.attributes.uv;
        const idx = geo.index;
        for (let t = 0; t < idx.count; t += 3) {
          const a = idx.getX(t), b = idx.getX(t + 1), c = idx.getX(t + 2);
          const spanU = Math.max(
            Math.abs(uv.getX(a) - uv.getX(b)),
            Math.abs(uv.getX(b) - uv.getX(c)),
            Math.abs(uv.getX(c) - uv.getX(a))
          );
          const spanV = Math.max(
            Math.abs(uv.getY(a) - uv.getY(b)),
            Math.abs(uv.getY(b) - uv.getY(c)),
            Math.abs(uv.getY(c) - uv.getY(a))
          );
          const span = Math.max(spanU, spanV);
          if (span > worstUvSpan) { worstUvSpan = span; worstUvPart = cfg.label + ':' + name; }
          if (span >= 1.2) totalTornTris += 1;
        }
        geo.dispose();
      }
    }
    check('face-consistent triplanar UVs eliminate seam tearing across all 9 parts (0 tris >= 1.2)',
      totalTornTris === 0 && worstUvSpan < 1.2,
      `torn=${totalTornTris} worstSpan=${worstUvSpan.toFixed(3)} (${worstUvPart})`);

    // Smooth normal continuity across small deformation (no 0.005/0.01 computeVertexNormals pop).
    const geoFloorRef = assetApi.buildCarAssetGeometry('floor-venturi', uvCheckDims[0].dims);
    const geoFloorTiny = assetApi.buildCarAssetGeometry('floor-venturi', Object.assign({}, uvCheckDims[0].dims, { L: 3.412, xF: 1.706, xR: -1.706 }));
    const nRef = geoFloorRef.attributes.normal;
    const nTiny = geoFloorTiny.attributes.normal;
    let maxNormalJump = 0;
    const nCheckCount = Math.min(nRef.count, nTiny.count);
    for (let v = 0; v < nCheckCount; v += 1) {
      const dn = Math.hypot(
        nTiny.getX(v) - nRef.getX(v),
        nTiny.getY(v) - nRef.getY(v),
        nTiny.getZ(v) - nRef.getZ(v)
      );
      if (dn > maxNormalJump) maxNormalJump = dn;
    }
    geoFloorRef.dispose();
    geoFloorTiny.dispose();
    check('analytical deformed normals transition smoothly without threshold pop on small L delta',
      maxNormalJump < 0.02,
      `maxNormalJump=${maxNormalJump.toFixed(5)}`);
  }

  // Build full bodywork in Node (both normal asset path and corrupted-asset fallback path).
  const coreSrc = readFileSync(join(root, 'src/js/00-core.js'), 'utf8');
  const carSrc = readFileSync(join(root, 'src/js/20-car.js'), 'utf8');
  const dynSrc = readFileSync(join(root, 'src/js/22-car-dynamics.js'), 'utf8');
  const fakeCanvas = () => ({
    width: 64,
    height: 64,
    getContext: () => ({
      clearRect() {}, save() {}, restore() {}, translate() {}, transform() {}, rotate() {}, scale() {},
      strokeText() {}, fillText() {}, fillRect() {}, strokeRect() {}, beginPath() {}, closePath() {},
      arc() {}, ellipse() {}, fill() {}, stroke() {}, moveTo() {}, lineTo() {},
      quadraticCurveTo() {}, bezierCurveTo() {},
      createLinearGradient: () => ({ addColorStop() {} })
    })
  });
  const makeTestMaterials = () => {
    const names = [
      'paint', 'paintAccent', 'paintDeep', 'carbon', 'carbonMatte', 'titanium',
      'darkMetal', 'steel', 'rubber', 'rim', 'brakeDisc', 'brakeCaliper', 'glass',
      'helmet', 'visir', 'xray'
    ];
    const m = {};
    for (const n of names) m[n] = new THREE.MeshStandardMaterial();
    return m;
  };
  const createBodyworkEnv = (overrideAssetFn = null) => {
    const MAT = makeTestMaterials();
    const S = { bodyPivot: new THREE.Group(), scene: new THREE.Scene(), carRoot: new THREE.Group() };
    S.scene.add(S.carRoot);
    S.carRoot.add(S.bodyPivot);
    const harness = new Function(
      'THREE', 'MAT', 'S', 'makeCanvas', 'canvasTexture', 'overrideAssetFn', 'Buffer',
      coreSrc + '\n' + assetDisk + '\n' +
      'if (overrideAssetFn) { buildCarAssetGeometry = overrideAssetFn; }\n' +
      carSrc + '\n' + dynSrc + '\n' +
      'return { CAR, S, MAT, state, beginCarBuild, disposeGroupChildren, buildBodywork, initCarAssets, applyXray, updateCar, buildBodyworkProfiles, raycastSpatialTargets };'
    );
    const env = harness(
      THREE, MAT, S, fakeCanvas, () => new THREE.Texture(), overrideAssetFn, Buffer
    );
    env.initCarAssets();
    return env;
  };
  const refDims = { L: 3.40, xF: 1.70, xR: -1.70, tf: 1.60, tr: 1.51, R: 0.355, wF: 0.280, wR: 0.375 };

  // Normal high-detail 2026 asset build: verify active front/rear flaps, zero beam wing,
  // surface-conforming sidepod decals, proud louvers, and instanceMaterial lifecycle.
  {
    const env = createBodyworkEnv(null);
    const dims = refDims;
    env.beginCarBuild();
    const bw = env.buildBodywork({ dims });
    bw.updateMatrixWorld(true);

    const mono = bw.getObjectByName('envelope-monocoque');
    const fwFlap1 = bw.getObjectByName('front-wing-flap1');
    const fwFlap2 = bw.getObjectByName('front-wing-flap2');
    const rwFlap1 = bw.getObjectByName('rear-wing-flap1');
    const rwFlap2 = bw.getObjectByName('rear-wing-flap2');
    const monoPos = mono.geometry.attributes.position;
    let maxNoseZInFlapZone = 0;
    for (let i = 0; i < monoPos.count; i += 1) {
      const x = monoPos.getX(i);
      const y = monoPos.getY(i);
      if (x >= dims.xF + 0.35 && x <= dims.xF + 0.75 && y >= 0.11 && y <= 0.30) {
        maxNoseZInFlapZone = Math.max(maxNoseZInFlapZone, Math.abs(monoPos.getZ(i)));
      }
    }
    const absZSpan = (group) => {
      let minZ = Infinity;
      let maxZ = 0;
      const v = new THREE.Vector3();
      group.traverse((obj) => {
        if (!obj.isMesh || !obj.geometry) return;
        const pos = obj.geometry.attributes.position;
        for (let i = 0; i < pos.count; i += 1) {
          v.fromBufferAttribute(pos, i).applyMatrix4(obj.matrixWorld);
          minZ = Math.min(minZ, Math.abs(v.z));
          maxZ = Math.max(maxZ, Math.abs(v.z));
        }
      });
      return { minZ, maxZ };
    };
    const flap1Span = fwFlap1 ? absZSpan(fwFlap1) : { minZ: 0, maxZ: 9 };
    const flap2Span = fwFlap2 ? absZSpan(fwFlap2) : { minZ: 0, maxZ: 9 };
    check('2026 active front flaps flap1/flap2 clear nose cone and terminate inside inboard endplate (|z| <= 0.675)',
      Boolean(fwFlap1 && fwFlap2) && fwFlap1.rotation.z < 0 && fwFlap2.rotation.z < 0 &&
        flap1Span.minZ > maxNoseZInFlapZone + 0.004 && flap2Span.minZ > maxNoseZInFlapZone + 0.004 &&
        flap1Span.maxZ <= 0.670 && flap2Span.maxZ <= 0.670,
      `noseMaxZ=${maxNoseZInFlapZone.toFixed(3)} flap1=[${flap1Span.minZ.toFixed(3)}..${flap1Span.maxZ.toFixed(3)}] flap2=[${flap2Span.minZ.toFixed(3)}..${flap2Span.maxZ.toFixed(3)}]`);

    check('2026 active rear wing has 2 movable upper flaps and zero lower beam wing',
      Boolean(rwFlap1 && rwFlap2) && env.CAR.aeroFlaps.rear.length === 2 &&
        rwFlap1.position.y >= 0.74 && rwFlap2.position.y > rwFlap1.position.y,
      `rwFlap1Y=${rwFlap1 ? rwFlap1.position.y.toFixed(3) : 'missing'} rwFlap2Y=${rwFlap2 ? rwFlap2.position.y.toFixed(3) : 'missing'}`);

    // Check aeroLevel & aeroBalance active-aero response on BOTH front and rear flaps.
    env.CAR.built = true;
    env.CAR.geometryRevision = 1;
    env.CAR.corners = [];
    const baseModel = { geometryRevision: 1, dims, bodyPos: { x: 0, y: 0, z: 0 }, bodyQuat: [1, 0, 0, 0] };
    env.state.aeroLevel = 65; env.state.aeroBalance = 44;
    env.updateCar(baseModel);
    const fBase = env.CAR.aeroFlaps.front[1].mesh.rotation.z;
    const rBase = env.CAR.aeroFlaps.rear[1].mesh.rotation.z;
    env.state.aeroLevel = 95; env.state.aeroBalance = 44;
    env.updateCar(baseModel);
    const fHigh = env.CAR.aeroFlaps.front[1].mesh.rotation.z;
    const rHigh = env.CAR.aeroFlaps.rear[1].mesh.rotation.z;
    env.state.aeroLevel = 65; env.state.aeroBalance = 50;
    env.updateCar(baseModel);
    const fFwdBal = env.CAR.aeroFlaps.front[1].mesh.rotation.z;
    const rFwdBal = env.CAR.aeroFlaps.rear[1].mesh.rotation.z;
    check('2026 active aero responds cleanly to aeroLevel (Z/X-mode) and aeroBalance on front & rear flaps',
      fHigh < fBase - 0.05 && rHigh < rBase - 0.06 && fFwdBal < fBase - 0.015 && rFwdBal > rBase + 0.015,
      `front[${fBase.toFixed(3)},hi=${fHigh.toFixed(3)},bal=${fFwdBal.toFixed(3)}] rear[${rBase.toFixed(3)},hi=${rHigh.toFixed(3)},bal=${rFwdBal.toFixed(3)}]`);

    // P2-5: At extreme aeroLevel=100, aeroBalance=38, rwFlap2 stays strictly inside rear-wing-static endplate height & inner width.
    env.state.aeroLevel = 100; env.state.aeroBalance = 38;
    env.updateCar(baseModel);
    bw.updateMatrixWorld(true);
    let rwFlap2MaxY = -Infinity;
    let rwFlap2MaxAbsZ = 0;
    const tmpV = new THREE.Vector3();
    rwFlap2.traverse((obj) => {
      if (!obj.isMesh || !obj.geometry || !obj.geometry.attributes.position) return;
      const p = obj.geometry.attributes.position;
      for (let i = 0; i < p.count; i += 1) {
        tmpV.fromBufferAttribute(p, i).applyMatrix4(obj.matrixWorld);
        if (tmpV.y > rwFlap2MaxY) rwFlap2MaxY = tmpV.y;
        if (Math.abs(tmpV.z) > rwFlap2MaxAbsZ) rwFlap2MaxAbsZ = Math.abs(tmpV.z);
      }
    });
    const rwEndplateInnerZ = env.CAR.diag.bodyworkScaling ? env.CAR.diag.bodyworkScaling.rwEndplateInnerZ : 0.516;
    check('rwFlap2 stays strictly inside rear-wing-static endplate height (<= 0.954 m) & inner width at aeroLevel=100, aeroBalance=38',
      rwFlap2MaxY <= 0.954 && rwFlap2MaxAbsZ < rwEndplateInnerZ,
      `maxY=${rwFlap2MaxY.toFixed(4)}m maxAbsZ=${rwFlap2MaxAbsZ.toFixed(4)}m innerZ=${rwEndplateInnerZ.toFixed(4)}m`);
    env.state.aeroLevel = 65; env.state.aeroBalance = 44;
    env.updateCar(baseModel);

    // Surface-conforming sidepod decal: every vertex strictly outside sidepod-right (0 buried, no huge gap).
    const spR = bw.getObjectByName('sidepod-right');
    const decalR = bw.getObjectByName('sidepod-decal-right');
    const ray = new THREE.Raycaster();
    const spOrigSide = spR.material.side;
    spR.material.side = THREE.DoubleSide;
    let buriedVerts = 0;
    let floatingVerts = 0;
    let checkedVerts = 0;
    let minClear = Infinity;
    let maxClear = -Infinity;
    if (decalR && decalR.geometry) {
      const dPos = decalR.geometry.attributes.position;
      const v = new THREE.Vector3();
      const inward = new THREE.Vector3(0, 0, -1);
      for (let i = 0; i < dPos.count; i += 1) {
        v.fromBufferAttribute(dPos, i).applyMatrix4(decalR.matrixWorld);
        ray.set(new THREE.Vector3(v.x, v.y, 1.25), inward);
        const hits = ray.intersectObject(spR, true);
        if (hits.length > 0) {
          checkedVerts += 1;
          const clear = v.z - hits[0].point.z;
          minClear = Math.min(minClear, clear);
          maxClear = Math.max(maxClear, clear);
          if (clear <= 0.001) buriedVerts += 1;
          if (clear > 0.018) floatingVerts += 1;
        }
      }
    }
    spR.material.side = spOrigSide;
    check('conformed sidepod-decal-right sits cleanly on curved sidepod flank (0 buried, 0 floating gap)',
      Boolean(decalR) && checkedVerts >= 20 && buriedVerts === 0 && floatingVerts === 0,
      `checked=${checkedVerts} clear=[${(minClear * 1000).toFixed(1)}..${(maxClear * 1000).toFixed(1)}]mm buried=${buriedVerts} float=${floatingVerts}`);

    // Cooling louvers: all 6 right-side louvers sit strictly proud above sculpted sidepod/engine-cover shoulder.
    const cover = bw.getObjectByName('envelope-engine-cover');
    const covOrigSide = cover.material.side;
    spR.material.side = THREE.DoubleSide;
    cover.material.side = THREE.DoubleSide;
    let louvresAbove = 0;
    for (let i = 0; i < 6; i += 1) {
      const l = bw.getObjectByName('sidepod-louvre-right-' + i);
      if (!l) continue;
      ray.set(new THREE.Vector3(l.position.x, 1.05, l.position.z), new THREE.Vector3(0, -1, 0));
      const spHits = ray.intersectObject(spR, true);
      const hits = spHits.length > 0 ? spHits : ray.intersectObject(cover, true);
      if (hits.length > 0 && l.position.y > hits[0].point.y + 0.002 && l.position.y < hits[0].point.y + 0.025) {
        louvresAbove += 1;
      }
    }
    spR.material.side = spOrigSide;
    cover.material.side = covOrigSide;
    check('all 6 sidepod cooling louvres sit proud above sculpted shoulder',
      louvresAbove === 6,
      `${louvresAbove}/6 proud`);

    // P3-1: cockpit-windscreen must preserve renderOrder === 4 after applyXray(true) -> applyXray(false).
    const windscreen = bw.getObjectByName('cockpit-windscreen');
    const wsOrderBefore = windscreen ? windscreen.renderOrder : -1;
    const monoOrderBefore = mono ? mono.renderOrder : -1;
    env.state.xray = true;
    env.applyXray(true);
    const wsOrderXray = windscreen ? windscreen.renderOrder : -1;
    env.state.xray = false;
    env.applyXray(true);
    const wsOrderAfter = windscreen ? windscreen.renderOrder : -1;
    const monoOrderAfter = mono ? mono.renderOrder : -1;
    check('cockpit-windscreen preserves renderOrder === 4 after applyXray(true)->applyXray(false)',
      wsOrderBefore === 4 && wsOrderXray === 4 && wsOrderAfter === 4 && monoOrderBefore === 0 && monoOrderAfter === 0,
      `ws=[${wsOrderBefore},${wsOrderXray},${wsOrderAfter}] mono=[${monoOrderBefore},${monoOrderAfter}]`);

    // P2-3: Spatial grid raycast matches brute-force THREE.Raycaster identically across bodywork targets.
    {
      const probeSpecs = [
        { target: mono, origin: new THREE.Vector3(dims.xF + 0.35, 0.95, 0.04), dir: new THREE.Vector3(0, -1, 0) },
        { target: mono, origin: new THREE.Vector3(dims.xF - 0.50, 0.35, 0.55), dir: new THREE.Vector3(0, 0, -1) },
        { target: spR, origin: new THREE.Vector3(-0.20, 0.38, 1.15), dir: new THREE.Vector3(0, 0, -1) },
        { target: spR, origin: new THREE.Vector3(-0.25, 1.05, 0.53), dir: new THREE.Vector3(0, -1, 0) },
        { target: cover, origin: new THREE.Vector3(-1.20, 0.74, 0.45), dir: new THREE.Vector3(0, 0, -1) },
        { target: cover, origin: new THREE.Vector3(-0.90, 0.85, 0.62), dir: new THREE.Vector3(0, -0.52, -0.854).normalize() },
        { target: bw.getObjectByName('front-wing-static'), origin: new THREE.Vector3(dims.xF + 0.55, 0.32, 0.95), dir: new THREE.Vector3(0, 0, -1) },
        { target: bw.getObjectByName('rear-wing-static'), origin: new THREE.Vector3(dims.xR - 0.48, 0.80, 0.70), dir: new THREE.Vector3(0, 0, -1) }
      ];
      let maxErr = 0;
      let matched = 0;
      for (const spec of probeSpecs) {
        const origSide = spec.target.material.side;
        spec.target.material.side = THREE.DoubleSide;
        ray.set(spec.origin, spec.dir);
        const refHits = ray.intersectObject(spec.target, true);
        spec.target.material.side = origSide;
        const fastHits = env.raycastSpatialTargets(ray, [spec.target]);
        if (refHits.length > 0 && fastHits.length > 0) {
          const err = refHits[0].point.distanceTo(fastHits[0].point);
          maxErr = Math.max(maxErr, err);
          if (err < 1e-5) matched += 1;
        }
      }
      check('spatial grid raycaster matches brute-force THREE.Raycaster (< 1e-5 m) on all bodywork targets',
        matched === probeSpecs.length && maxErr < 1e-5,
        `matched=${matched}/${probeSpecs.length} maxErr=${maxErr.toExponential(2)}m`);
    }

    // P3-4: Closed tyre MAT.rubber uses FrontSide and omits invalid MeshStandardMaterial.reflectivity.
    check('MAT.rubber keeps FrontSide and omits invalid reflectivity property',
      env.MAT.rubber.side === THREE.FrontSide && !Object.prototype.hasOwnProperty.call(env.MAT.rubber, 'reflectivity'),
      `side=${env.MAT.rubber.side} reflectivity=${env.MAT.rubber.reflectivity}`);

    // B5.4 material-release contract: >= 3 per-build instanceMaterials created & 100% disposed on rebuild.
    const createdMat = env.CAR.assets.lastBuild.instanceMaterialCreated;
    const dispStats = env.disposeGroupChildren(env.S.bodyPivot);
    check('buildBodywork creates >= 3 tracked instanceMaterials and releases 100% on teardown',
      createdMat >= 3 && dispStats.materialDisposed === createdMat && env.CAR.assets.instanceMaterials.size === 0,
      `created=${createdMat} disposed=${dispStats.materialDisposed} remaining=${env.CAR.assets.instanceMaterials.size}`);
  }

  // P1-4 & P1-5: Extreme wheelbase (L=3.20, L=3.90) & track/radius scaling keep 0 rear bodywork gap,
  // 0 rear-wing pylon collision, 0 shark-fin decal/trim/stay misses, 0 floor-wheel penetrations, and bargeboards <= front wing.
  {
    const extremeCases = [
      { label: 'L=3.20', dims: { L: 3.20, xF: 1.60, xR: -1.60, tf: 1.60, tr: 1.51, R: 0.355, wF: 0.280, wR: 0.375 } },
      { label: 'L=3.90', dims: { L: 3.90, xF: 1.95, xR: -1.95, tf: 1.60, tr: 1.51, R: 0.355, wF: 0.280, wR: 0.375 } },
      { label: 'narrow+R0.39', dims: { L: 3.40, xF: 1.70, xR: -1.70, tf: 1.45, tr: 1.40, R: 0.39, wF: 0.280, wR: 0.375 } },
      { label: 'wide+R0.31', dims: { L: 3.40, xF: 1.70, xR: -1.70, tf: 1.75, tr: 1.72, R: 0.31, wF: 0.280, wR: 0.375 } }
    ];
    for (const tc of extremeCases) {
      const env = createBodyworkEnv(null);
      env.beginCarBuild();
      env.buildBodywork({ dims: tc.dims });
      const sc = env.CAR.diag.bodyworkScaling;
      check(tc.label + ': 0 rear bodywork gap, 0 pylon collision, 0 decal/stay misses, 0 floor-wheel clips, bargeboard <= FW',
        Boolean(sc) &&
          sc.rearBodyGapMm === 0 &&
          sc.rearWingPylonOverlapMm === 0 &&
          sc.finTrimMisses === 0 &&
          sc.finDecalMisses === 0 &&
          sc.floorStayMisses === 0 &&
          sc.floorWheelPenetrations === 0 &&
          sc.bargeboardMaxAbsZ <= sc.frontWingMaxAbsZ + 1e-4,
        JSON.stringify(sc));
      env.disposeGroupChildren(env.S.bodyPivot);
    }
  }

  // P1-4: Corrupted / throwing car asset gracefully falls back with complete multi-part wings & diffuser.
  {
    let warnCount = 0;
    const origWarn = console.warn;
    console.warn = () => { warnCount += 1; };
    let env, bw;
    try {
      env = createBodyworkEnv(() => { throw new Error('FS01MeshPack: simulated corruption'); });
      bw = env.buildBodywork({ dims: refDims });
    } finally {
      console.warn = origWarn;
    }
    const countMeshes = (obj) => {
      let n = 0;
      if (obj) obj.traverse((c) => { if (c.isMesh) n += 1; });
      return n;
    };
    const fwMeshes = countMeshes(bw.getObjectByName('front-wing-static'));
    const rwMeshes = countMeshes(bw.getObjectByName('rear-wing-static'));
    const floorMeshes = countMeshes(bw.getObjectByName('floor-venturi'));
    check('corrupted asset pack falls back cleanly with complete wings (endplates+flaps) and diffuser',
      warnCount === 9 && fwMeshes >= 4 && rwMeshes >= 4 && floorMeshes >= 3,
      `warns=${warnCount} fw=${fwMeshes} rw=${rwMeshes} floor=${floorMeshes}`);
  }

  // P1-6: CG ground projection cross must lie coplanar with the road plane (including tilted rig).
  {
    const sceneSrc = readFileSync(join(root, 'src/js/10-scene.js'), 'utf8');
    const stubWindow = {
      innerWidth: 1280,
      matchMedia: () => ({ matches: false })
    };
    const stubDoc = {
      querySelector: () => null,
      getElementById: () => null,
      createElement: fakeCanvas
    };
    const state = { venue: 'tiltRig', showLoads: false, showTireForces: false, showCG: true, showAeroCoP: false };
    const sceneApi = new Function(
      'THREE', 'window', 'document', 'state', 'clamp', 'lerp', 'DEG', 'RAD',
      sceneSrc + '\nreturn { S, MAT, TEX, buildRoadPad, buildOverlay, updateOverlays, syncVenueScene, updateOrthoFrustum };'
    )(THREE, stubWindow, stubDoc, state, clamp, (a, b, t) => a + (b - a) * t, Math.PI / 180, 180 / Math.PI);

    sceneApi.S.scene = new THREE.Scene();
    sceneApi.S.roadGroup = new THREE.Group();
    sceneApi.S.carRoot = new THREE.Group();
    sceneApi.S.bodyPivot = new THREE.Group();
    sceneApi.S.cameraPersp = new THREE.PerspectiveCamera(36, 1.6, 0.1, 120);
    sceneApi.S.cameraOrtho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 120);
    sceneApi.S.camera = sceneApi.S.cameraPersp;
    sceneApi.S.scene.add(sceneApi.S.roadGroup);
    sceneApi.S.roadGroup.add(sceneApi.S.carRoot);
    sceneApi.S.carRoot.add(sceneApi.S.bodyPivot);
    for (const k of ['rigTop', 'padEdge', 'padSide', 'asphalt', 'whiteLine', 'dimLine', 'darkMetal', 'steel', 'loadArrow', 'tireForce', 'tireForceSat', 'contactRing', 'cg', 'cgLine', 'aeroCop', 'aeroCopArrow']) {
      sceneApi.MAT[k] = new THREE.MeshBasicMaterial();
    }
    sceneApi.TEX.shadow = new THREE.Texture();
    sceneApi.TEX.padPlate = new THREE.Texture();
    sceneApi.buildRoadPad();
    sceneApi.buildOverlay();

    // P2-9: S.contactBlob must be mounted on S.roadGroup (visible in provingGround when S.pad is hidden).
    state.venue = 'provingGround';
    sceneApi.syncVenueScene({ venue: 'provingGround', bodyPos: { x: 0, y: 0, z: 0 } });
    sceneApi.updateOrthoFrustum({ width: 1280, height: 720 });
    check('S.contactBlob is mounted on S.roadGroup and stays visible in provingGround',
      sceneApi.S.contactBlob && sceneApi.S.contactBlob.parent === sceneApi.S.roadGroup &&
        sceneApi.S.pad.visible === false && sceneApi.S.contactBlob.visible === true);
    check('S.cameraOrtho.far expands to >= 360 m in provingGround and resets to 120 m on tiltRig',
      sceneApi.S.cameraOrtho.far >= 360,
      `pgFar=${sceneApi.S.cameraOrtho.far}`);
    state.venue = 'tiltRig';
    sceneApi.syncVenueScene({ venue: 'tiltRig', bodyPos: { x: 0, y: 0, z: 0 } });
    sceneApi.updateOrthoFrustum({ width: 1280, height: 720 });
    check('S.cameraOrtho.far returns to 120 m on tiltRig',
      sceneApi.S.cameraOrtho.far === 120,
      `rigFar=${sceneApi.S.cameraOrtho.far}`);

    // Tilt the road by 20 deg slope + 15 deg bank and update overlays.
    const qTilt = new THREE.Quaternion()
      .setFromAxisAngle(new THREE.Vector3(0, 0, 1), 20 * Math.PI / 180)
      .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), 15 * Math.PI / 180));
    sceneApi.S.roadGroup.quaternion.copy(qTilt);
    sceneApi.S.scene.updateMatrixWorld(true);
    sceneApi.updateOverlays({
      venue: 'tiltRig',
      totalWeight: 7800,
      loads: [1950, 1950, 1950, 1950],
      bodyYaw: 0,
      bodyPos: { x: 0, y: 0, z: 0 },
      cgBody: { x: -0.15, y: 0.30, z: 0 },
      px: -0.15,
      pz: 0,
      dims: { wF: 0.280, wR: 0.375, R: 0.355 },
      wheels: [
        { key: 'FL', axle: 'front', x: 1.70, z: -0.80, zSign: -1 },
        { key: 'FR', axle: 'front', x: 1.70, z: 0.80, zSign: 1 },
        { key: 'RL', axle: 'rear', x: -1.70, z: -0.755, zSign: -1 },
        { key: 'RR', axle: 'rear', x: -1.70, z: 0.755, zSign: 1 }
      ]
    });
    sceneApi.S.cgProjectionCross.updateMatrixWorld(true);
    sceneApi.S.cgProjection.updateMatrixWorld(true);

    const roadNormal = new THREE.Vector3(0, 1, 0).applyQuaternion(qTilt).normalize();
    const crossPosAttr = sceneApi.S.cgProjectionCross.geometry.attributes.position;
    let maxNormalDev = 0;
    const pt = new THREE.Vector3();
    for (let i = 0; i < crossPosAttr.count; i += 1) {
      pt.fromBufferAttribute(crossPosAttr, i).applyMatrix4(sceneApi.S.cgProjectionCross.matrixWorld);
      const rel = pt.sub(sceneApi.S.projWorld);
      // Every cross vertex must lie at exactly +0.006 m along roadNormal (coplanar with pad, not sticking vertically!).
      maxNormalDev = Math.max(maxNormalDev, Math.abs(rel.dot(roadNormal) - 0.006));
    }
    const ringNormal = new THREE.Vector3(0, 0, 1).applyQuaternion(sceneApi.S.cgProjection.quaternion).normalize();
    const ringAligned = Math.abs(ringNormal.dot(roadNormal) - 1) < 1e-5;
    const offsetDelta = sceneApi.S.cgProjection.position.clone().sub(sceneApi.S.projWorld);
    const offsetNormalOk = offsetDelta.distanceTo(roadNormal.clone().multiplyScalar(0.006)) < 1e-5;
    check('S.cgProjectionCross lies coplanar with tilted road plane and offset along road normal',
      maxNormalDev < 1e-5 && ringAligned && offsetNormalOk,
      `maxNormalDev=${maxNormalDev.toExponential(2)} ringAligned=${ringAligned} offsetNormalOk=${offsetNormalOk}`);
  }
}

console.log('');
if (failures) {
  console.log('FAIL  ' + failures + ' review-render check(s) failed');
  process.exit(1);
}
console.log('PASS  ' + checks + ' review-render checks');
