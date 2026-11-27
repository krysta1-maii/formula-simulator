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

  // P1-5: Baked front-wing-static mainplane and flap1 must pitch trailing-edge-up (downforce).
  const fw = pack.parts.get('front-wing-static');
  const measureAirfoilPitch = (part, ringOffset) => {
    let le = { x: -Infinity, y: 0 };
    let te = { x: Infinity, y: 0 };
    for (let j = 0; j < 20; j += 1) {
      const idx = (ringOffset + j) * 3;
      const x = part.positions[idx];
      const y = part.positions[idx + 1];
      if (x > le.x) le = { x, y };
      if (x < te.x) te = { x, y };
    }
    return { le, te, dy: te.y - le.y };
  };
  const fwMainPitch = measureAirfoilPitch(fw, 14 * 20);
  // Each swept airfoil has (28 + 1) * 20 body verts + 2 * 20 dedicated cap verts = 620 verts.
  const fwFlap1Pitch = measureAirfoilPitch(fw, 620 + 14 * 20);
  check('baked front-wing mainplane & flap1 have downforce pitch (TE higher than LE)',
    fwMainPitch.dy > 0.015 && fwFlap1Pitch.dy > 0.020,
    `main dy=${(fwMainPitch.dy * 1000).toFixed(1)}mm flap1 dy=${(fwFlap1Pitch.dy * 1000).toFixed(1)}mm`);

  // P2-10: Dedicated strip-triangulated end-caps on wings & Venturi floor have 0 folded/inverted normals.
  {
    const checkCapOutward = (part, triStart, triCount, axisIndex, wantSign) => {
      let bad = 0;
      for (let t = triStart; t < triStart + triCount; t += 1) {
        const a = part.indices[t * 3], b = part.indices[t * 3 + 1], c = part.indices[t * 3 + 2];
        const ax = part.positions[a * 3], ay = part.positions[a * 3 + 1], az = part.positions[a * 3 + 2];
        const bx = part.positions[b * 3], by = part.positions[b * 3 + 1], bz = part.positions[b * 3 + 2];
        const cx = part.positions[c * 3], cy = part.positions[c * 3 + 1], cz = part.positions[c * 3 + 2];
        const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
        const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
        const n = [e1y * e2z - e1z * e2y, e1z * e2x - e1x * e2z, e1x * e2y - e1y * e2x];
        if (Math.hypot(n[0], n[1], n[2]) < 1e-10) continue;
        if (n[axisIndex] * wantSign <= 0) bad += 1;
      }
      return bad;
    };
    const rw = pack.parts.get('rear-wing-static');
    const fl = pack.parts.get('floor-venturi');
    // Wing strip cap has (profileSegs - 2) = 18 tris per side; body has 28*20*2 = 1120 tris -> 1156 tris per airfoil.
    const wingCapBad =
      checkCapOutward(fw, 1120, 18, 2, -1) + checkCapOutward(fw, 1138, 18, 2, 1) +
      checkCapOutward(fw, 1156 + 1120, 18, 2, -1) + checkCapOutward(fw, 1156 + 1138, 18, 2, 1) +
      checkCapOutward(rw, 1120, 18, 2, -1) + checkCapOutward(rw, 1138, 18, 2, 1) +
      checkCapOutward(rw, 1156 + 1120, 18, 2, -1) + checkCapOutward(rw, 1156 + 1138, 18, 2, 1);
    // Floor strip cap has (30 - 2) = 28 tris per side; body has 28*30*2 = 1680 tris.
    const floorCapBad = checkCapOutward(fl, 1680, 28, 0, -1) + checkCapOutward(fl, 1708, 28, 0, 1);
    check('wing & Venturi floor end-caps have zero folded/inverted triangles',
      wingCapBad === 0 && floorCapBad === 0,
      `wingCapBad=${wingCapBad} floorCapBad=${floorCapBad}`);
  }

  // Build full bodywork in Node (both normal asset path and corrupted-asset fallback path).
  const coreSrc = readFileSync(join(root, 'src/js/00-core.js'), 'utf8');
  const carSrc = readFileSync(join(root, 'src/js/20-car.js'), 'utf8');
  const dynSrc = readFileSync(join(root, 'src/js/22-car-dynamics.js'), 'utf8');
  const fakeCanvas = () => ({
    width: 64,
    height: 64,
    getContext: () => ({
      clearRect() {}, save() {}, restore() {}, translate() {},
      strokeText() {}, fillText() {}, fillRect() {}, beginPath() {},
      arc() {}, fill() {}, stroke() {}, moveTo() {}, lineTo() {}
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
      'return { CAR, S, MAT, state, buildBodywork, initCarAssets, updateCar, buildBodyworkProfiles };'
    );
    const env = harness(
      THREE, MAT, S, fakeCanvas, () => new THREE.Texture(), overrideAssetFn, Buffer
    );
    env.initCarAssets();
    return env;
  };
  const refDims = { L: 3.55, xF: 1.775, xR: -1.775, tf: 1.62, tr: 1.58, R: 0.36, wF: 0.305, wR: 0.405 };

  // Normal high-detail asset build: verify P1-5 flaps clear nose & aeroLevel pitch direction, P1-7 sidepod decal & louvres.
  {
    const env = createBodyworkEnv(null);
    const dims = refDims;
    const bw = env.buildBodywork({ dims });
    bw.updateMatrixWorld(true);

    const mono = bw.getObjectByName('envelope-monocoque');
    const flap2 = bw.getObjectByName('front-wing-flap2');
    const flap3 = bw.getObjectByName('front-wing-flap3');
    const monoPos = mono.geometry.attributes.position;
    let maxNoseZInFlapZone = 0;
    for (let i = 0; i < monoPos.count; i += 1) {
      const x = monoPos.getX(i);
      const y = monoPos.getY(i);
      if (x >= dims.xF + 0.30 && x <= dims.xF + 0.60 && y >= 0.12 && y <= 0.28) {
        maxNoseZInFlapZone = Math.max(maxNoseZInFlapZone, Math.abs(monoPos.getZ(i)));
      }
    }
    const minAbsZ = (group) => {
      let minZ = Infinity;
      const v = new THREE.Vector3();
      group.traverse((obj) => {
        if (!obj.isMesh || !obj.geometry) return;
        const pos = obj.geometry.attributes.position;
        for (let i = 0; i < pos.count; i += 1) {
          v.fromBufferAttribute(pos, i).applyMatrix4(obj.matrixWorld);
          minZ = Math.min(minZ, Math.abs(v.z));
        }
      });
      return minZ;
    };
    const flap2MinZ = minAbsZ(flap2);
    const flap3MinZ = minAbsZ(flap3);
    check('articulated front flaps flap2/flap3 clear nose cone without piercing',
      flap2 && flap3 && flap2.rotation.z < 0 && flap3.rotation.z < 0 &&
        flap2MinZ > maxNoseZInFlapZone + 0.005 && flap3MinZ > maxNoseZInFlapZone + 0.005,
      `noseMaxZ=${maxNoseZInFlapZone.toFixed(3)} flap2MinZ=${flap2MinZ.toFixed(3)} flap3MinZ=${flap3MinZ.toFixed(3)}`);

    // Check aeroLevel & aeroBalance pitch response on front flaps (more negative = steeper downforce).
    env.CAR.built = true;
    env.CAR.geometryRevision = 1;
    env.CAR.corners = [];
    const baseModel = { geometryRevision: 1, dims, bodyPos: { x: 0, y: 0, z: 0 }, bodyQuat: [1, 0, 0, 0] };
    env.state.aeroLevel = 65; env.state.aeroBalance = 44;
    env.updateCar(baseModel);
    const angleBase = env.CAR.aeroFlaps.front[1].mesh.rotation.z;
    env.state.aeroLevel = 95; env.state.aeroBalance = 44;
    env.updateCar(baseModel);
    const angleHighDownforce = env.CAR.aeroFlaps.front[1].mesh.rotation.z;
    env.state.aeroLevel = 65; env.state.aeroBalance = 50;
    env.updateCar(baseModel);
    const angleFwdBalance = env.CAR.aeroFlaps.front[1].mesh.rotation.z;
    check('higher aeroLevel & forward aeroBalance pitch front flaps steeper for downforce',
      angleHighDownforce < angleBase - 0.05 && angleFwdBalance < angleBase - 0.015,
      `base=${angleBase.toFixed(3)} hiDF=${angleHighDownforce.toFixed(3)} fwdBal=${angleFwdBalance.toFixed(3)}`);

    // P1-7: Sidepod decal sits strictly outside baked sidepod; all 6 louvres sit above shoulder.
    const spR = bw.getObjectByName('sidepod-right');
    const decalR = bw.getObjectByName('sidepod-decal-right');
    const spPos = spR.geometry.attributes.position;
    let buriedVerts = 0;
    let maxSpZ = 0;
    for (let i = 0; i < spPos.count; i += 1) {
      const x = spPos.getX(i), y = spPos.getY(i), z = spPos.getZ(i);
      if (x >= decalR.position.x - 0.25 && x <= decalR.position.x + 0.25 &&
          y >= decalR.position.y - 0.0625 && y <= decalR.position.y + 0.0625) {
        maxSpZ = Math.max(maxSpZ, z);
        if (z >= decalR.position.z) buriedVerts += 1;
      }
    }
    check('sidepodDecal sits cleanly outside sculpted sidepod (0 buried vertices)',
      Boolean(decalR) && buriedVerts === 0 && decalR.position.z > maxSpZ + 0.002,
      `decalZ=${decalR.position.z.toFixed(4)} maxSpZ=${maxSpZ.toFixed(4)} buried=${buriedVerts}`);

    const ray = new THREE.Raycaster();
    let louvresAbove = 0;
    for (let i = 0; i < 6; i += 1) {
      const l = bw.getObjectByName('sidepod-louvre-right-' + i);
      if (!l) continue;
      ray.set(new THREE.Vector3(l.position.x, 0.9, l.position.z), new THREE.Vector3(0, -1, 0));
      const hits = ray.intersectObject(spR, true);
      if (hits.length > 0 && l.position.y > hits[0].point.y + 0.002) louvresAbove += 1;
    }
    check('all 6 sidepod cooling louvres sit proud above sculpted sidepod shoulder',
      louvresAbove === 6,
      `${louvresAbove}/6 proud`);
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
      dims: { wF: 0.305, wR: 0.405, R: 0.36 },
      wheels: [
        { key: 'FL', axle: 'front', x: 1.775, z: -0.81, zSign: -1 },
        { key: 'FR', axle: 'front', x: 1.775, z: 0.81, zSign: 1 },
        { key: 'RL', axle: 'rear', x: -1.775, z: -0.79, zSign: -1 },
        { key: 'RR', axle: 'rear', x: -1.775, z: 0.79, zSign: 1 }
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
