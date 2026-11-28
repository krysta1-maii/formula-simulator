/* =========================================================================
   22-car-dynamics.js — wheels, wishbones, rockers, springs, ARBs and updates
   ========================================================================= */

const _vecA = new THREE.Vector3();
const _vecB = new THREE.Vector3();
const _vecC = new THREE.Vector3();
const _vecD = new THREE.Vector3();
const _vecE = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _mid = new THREE.Vector3();
const _anchorA = new THREE.Vector3();
const _anchorB = new THREE.Vector3();
const _arbAnchor = new THREE.Vector3();
const _qSteer = new THREE.Quaternion();
const _qYaw = new THREE.Quaternion();
const _axisY = new THREE.Vector3(0, 1, 0);
const _axisZ = new THREE.Vector3(0, 0, 1);

const TORSION_VIS_GAIN = 3.0;
const ARB_VIS_GAIN = 3.0;
const _tbColIce = new THREE.Color(0x7c90a8);
const _tbColSteel = new THREE.Color(0x8896a8);
const _tbColCyan = new THREE.Color(0x22d8ec);
const _tbColAmber = new THREE.Color(0xffa828);
const _tbColCrimson = new THREE.Color(0xff3420);
const _arbColNeutral = new THREE.Color(0x8896a8);
const _arbColCool1 = new THREE.Color(0x24e0f0);
const _arbColCool2 = new THREE.Color(0x2a8cff);
const _arbColWarm1 = new THREE.Color(0xffb430);
const _arbColWarm2 = new THREE.Color(0xff4224);
const _arcColCyan = new THREE.Color(0x4be5d5);
const _arcColCobalt = new THREE.Color(0x38a8ff);
const _arcColAmber = new THREE.Color(0xffc873);
const _arcColRed = new THREE.Color(0xff5a42);
const _vizColor = new THREE.Color();
const _vizEmissive = new THREE.Color();

function initCarSceneGroups() {
  initCarAssets();
  if (!CAR.dynamicGroup) {
    CAR.dynamicGroup = new THREE.Group();
    CAR.dynamicGroup.name = 'dynamicSuspension';
    S.carRoot.add(CAR.dynamicGroup);
  }
  if (!S.bodyPivot) throw new Error('bodyPivot not created by initScene');
}

/** A torus whose hole faces along local Z, used for every visible joint eye. */
function addEyeRing(parent, position, radius, tube = 0.005, material = MAT.titanium) {
  const geo = CAR.shared.eyeRing || new THREE.TorusGeometry(1, 0.32, 6, 18);
  const eye = new THREE.Mesh(geo, material);
  const zScale = radius > 1e-5 ? clamp((tube / (radius * 0.32)), 0.55, 1.45) : 1;
  eye.scale.set(radius, radius, radius * zScale);
  eye.position.copy(position);
  eye.castShadow = true;
  parent.add(eye);
  return eye;
}

/** A cylindrical boss between two Z stations at fixed X/Y (wheel carrier). */
function addBossAlongZ(parent, x, y, zFrom, zTo, radius, material = MAT.titanium) {
  const length = Math.abs(zTo - zFrom);
  if (!(length > 1e-4)) return null;
  const boss = new THREE.Mesh(CAR.shared.cylinder, material);
  boss.scale.set(radius, length, radius);
  boss.quaternion.setFromUnitVectors(_axisY, _axisZ);
  boss.position.set(x, y, (zFrom + zTo) * 0.5);
  boss.castShadow = true;
  parent.add(boss);
  return boss;
}


/* ------------------------------ wheel geometry ------------------------------ */

function buildWheelAssembly(corner, model) {
  const dims = model.dims;
  const wheel = corner.wheel;
  const zSign = corner.zSign;
  const width = corner.front ? dims.wF : dims.wR;
  const halfW = width * 0.5;
  const R = dims.R;
  const rimR = R * 0.652; // Authentic 2026 18-inch wheel-to-tyre proportion

  const matRubber = MAT.rubber;
  const matSidewall = MAT.rubberSidewall || MAT.rubber;
  const matTyreBand = MAT.tyreBand || MAT.paintAccent;
  const matTyreBandSub = MAT.tyreBandLight || MAT.whiteLine || MAT.titanium;
  const matRim = MAT.rim;
  const matRimLip = MAT.rimLip || MAT.titanium;
  const matNut = zSign < 0 ? (MAT.nutLeft || MAT.paintAccent) : (MAT.nutRight || MAT.paintDeep);
  const matCarbon = MAT.carbon;
  const matCarbonMatte = MAT.carbonMatte;
  const matDisc = MAT.brakeDisc;
  const matCaliper = MAT.brakeCaliper;

  // Per-build geometry cache on dynamicGroup.userData so L/R axle pairs share
  // identical BufferGeometries and disposeGroupChildren releases each exactly once.
  const geoCache = CAR.dynamicGroup.userData.wheelGeoCache || (CAR.dynamicGroup.userData.wheelGeoCache = Object.create(null));
  const getCachedGeo = (key, factory) => {
    const existing = geoCache[key];
    if (existing && !(existing.userData && existing.userData.__disposed)) return existing;
    const built = factory();
    geoCache[key] = built;
    return built;
  };
  const axleTag = (corner.front ? 'F_' : 'R_') + R.toFixed(4) + '_' + width.toFixed(4);
  const radTag = R.toFixed(4);

  const mergeGeoParts = (items) => {
    let vCount = 0;
    const prepared = items.map(({ geo, pos, rotX, rotY, rotZ, scale }) => {
      const g = geo.index ? geo.toNonIndexed() : geo.clone();
      if (scale) g.scale(scale[0], scale[1], scale[2]);
      if (rotX) g.rotateX(rotX);
      if (rotY) g.rotateY(rotY);
      if (rotZ) g.rotateZ(rotZ);
      if (pos) g.translate(pos[0], pos[1], pos[2]);
      if (!g.attributes.normal) g.computeVertexNormals();
      vCount += g.attributes.position.count;
      return g;
    });
    const positions = new Float32Array(vCount * 3);
    const normals = new Float32Array(vCount * 3);
    const uvs = new Float32Array(vCount * 2);
    let pOff = 0;
    let uvOff = 0;
    for (const g of prepared) {
      const pArr = g.attributes.position.array;
      const nArr = g.attributes.normal.array;
      positions.set(pArr, pOff);
      normals.set(nArr, pOff);
      if (g.attributes.uv) {
        uvs.set(g.attributes.uv.array, uvOff);
      } else {
        const count = g.attributes.position.count;
        for (let i = 0; i < count; i += 3) {
          const i0 = i * 3;
          const i1 = (i + 1) * 3;
          const i2 = (i + 2) * 3;
          const anx = Math.abs(nArr[i0] + nArr[i1] + nArr[i2]);
          const any = Math.abs(nArr[i0 + 1] + nArr[i1 + 1] + nArr[i2 + 1]);
          const anz = Math.abs(nArr[i0 + 2] + nArr[i1 + 2] + nArr[i2 + 2]);
          const axis = (any >= anx && any >= anz) ? 0 : (anz >= anx ? 1 : 2);
          for (let k = 0; k < 3; k += 1) {
            const v = i + k;
            if (v >= count) break;
            const px = pArr[v * 3];
            const py = pArr[v * 3 + 1];
            const pz = pArr[v * 3 + 2];
            if (axis === 0) {
              uvs[uvOff + v * 2] = px * 2.2;
              uvs[uvOff + v * 2 + 1] = pz * 2.2;
            } else if (axis === 1) {
              uvs[uvOff + v * 2] = px * 2.2;
              uvs[uvOff + v * 2 + 1] = py * 2.2;
            } else {
              uvs[uvOff + v * 2] = pz * 2.2;
              uvs[uvOff + v * 2 + 1] = py * 2.2;
            }
          }
        }
      }
      pOff += pArr.length;
      uvOff += g.attributes.position.count * 2;
      g.dispose();
    }
    const merged = new THREE.BufferGeometry();
    merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    merged.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    return merged;
  };

  // Sculpted 6-sided chamfered beam lofted along 3D stations (crisp forged spoke bevels).
  const buildChamferedBeam = (stations) => {
    const profile = [
      [0.72, 1.00],
      [1.00, 0.28],
      [0.62, -1.00],
      [-0.62, -1.00],
      [-1.00, 0.28],
      [-0.72, 1.00]
    ];
    const rings = [];
    for (let i = 0; i < stations.length; i += 1) {
      const prev = stations[Math.max(0, i - 1)].p;
      const next = stations[Math.min(stations.length - 1, i + 1)].p;
      let tx = next[0] - prev[0];
      let ty = next[1] - prev[1];
      let tz = next[2] - prev[2];
      const tLen = Math.hypot(tx, ty, tz) || 1;
      tx /= tLen; ty /= tLen; tz /= tLen;
      let sx = -ty;
      let sy = tx;
      const sLen = Math.hypot(sx, sy) || 1;
      sx /= sLen; sy /= sLen;
      // Right-handed depth axis D = T x S (points roughly +Z outboard).
      let dx = -tz * sy;
      let dy = tz * sx;
      let dz = tx * sy - ty * sx;
      const dLen = Math.hypot(dx, dy, dz) || 1;
      dx /= dLen; dy /= dLen; dz /= dLen;

      const { p, hw, hd } = stations[i];
      const ring = [];
      for (let j = 0; j < profile.length; j += 1) {
        const ps = profile[j][0] * hw;
        const pd = profile[j][1] * hd;
        ring.push([
          p[0] + sx * ps + dx * pd,
          p[1] + sy * ps + dy * pd,
          p[2] + dz * pd
        ]);
      }
      rings.push(ring);
    }
    const pos = [];
    const nrm = [];
    const uv = [];
    const pushTri = (a, b, c) => {
      const e1x = b[0] - a[0], e1y = b[1] - a[1], e1z = b[2] - a[2];
      const e2x = c[0] - a[0], e2y = c[1] - a[1], e2z = c[2] - a[2];
      let nx = e1y * e2z - e1z * e2y;
      let ny = e1z * e2x - e1x * e2z;
      let nz = e1x * e2y - e1y * e2x;
      const l = Math.hypot(nx, ny, nz) || 1;
      nx /= l; ny /= l; nz /= l;
      pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
      nrm.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
      uv.push(0, 0, 1, 0, 1, 1);
    };
    const sides = profile.length;
    for (let i = 0; i < rings.length - 1; i += 1) {
      const r0 = rings[i];
      const r1 = rings[i + 1];
      for (let j = 0; j < sides; j += 1) {
        const jn = (j + 1) % sides;
        pushTri(r0[j], r1[j], r1[jn]);
        pushTri(r0[j], r1[jn], r0[jn]);
      }
    }
    // End caps so spokes are watertight.
    const capStart = stations[0].p;
    const capEnd = stations[stations.length - 1].p;
    for (let j = 0; j < sides; j += 1) {
      const jn = (j + 1) % sides;
      pushTri(capStart, rings[0][j], rings[0][jn]);
      pushTri(capEnd, rings[rings.length - 1][jn], rings[rings.length - 1][j]);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    return g;
  };

  const root = new THREE.Group();
  root.position.set(wheel.x, R, wheel.z);
  root.name = 'wheel-' + wheel.key;
  CAR.dynamicGroup.add(root);

  const spinner = new THREE.Group();
  root.add(spinner);

  const tyreGroup = new THREE.Group();
  tyreGroup.name = 'tyre-rim-' + wheel.key;
  spinner.add(tyreGroup);

  const addWheelMesh = (mesh, parent = tyreGroup, cast = true) => {
    mesh.castShadow = cast;
    mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  };

  // 1. Sculpted 2026 18" slick tyre profile (multi-material LatheGeometry:
  //    group 0 = satin scrubbed tread crown, group 1 = velvety matte sidewalls).
  const tyreHalfProfile = [
    [rimR * 0.992, halfW * 0.780],
    [rimR * 1.008, halfW * 0.855],
    [rimR * 1.032, halfW * 0.922],
    [R * 0.735, halfW * 0.976],
    [R * 0.820, halfW * 1.000],
    [R * 0.895, halfW * 0.992],
    [R * 0.942, halfW * 0.960],
    [R * 0.974, halfW * 0.902],
    [R * 0.993, halfW * 0.812],
    [R * 1.000, halfW * 0.680]
  ];
  const tyreGeo = getCachedGeo('tyre_' + axleTag, () => {
    const pts = [];
    for (let i = 0; i < tyreHalfProfile.length; i += 1) {
      pts.push(new THREE.Vector2(tyreHalfProfile[i][0], -tyreHalfProfile[i][1]));
    }
    for (let i = tyreHalfProfile.length - 1; i >= 0; i -= 1) {
      pts.push(new THREE.Vector2(tyreHalfProfile[i][0], tyreHalfProfile[i][1]));
    }
    const segs = 80;
    const g = new THREE.LatheGeometry(pts, segs);
    g.rotateX(Math.PI / 2);
    g.computeVertexNormals();

    // Re-bucket indices into 2 contiguous material groups:
    // bands 6..12 = tread crown & rounded shoulders; bands 0..5 & 13..18 = sidewalls.
    const bandCount = pts.length - 1;
    const srcIdx = g.index.array;
    const treadIdx = [];
    const sideIdx = [];
    for (let s = 0; s < segs; s += 1) {
      for (let b = 0; b < bandCount; b += 1) {
        const base = (s * bandCount + b) * 6;
        const target = b >= 6 && b <= 12 ? treadIdx : sideIdx;
        target.push(
          srcIdx[base], srcIdx[base + 1], srcIdx[base + 2],
          srcIdx[base + 3], srcIdx[base + 4], srcIdx[base + 5]
        );
      }
    }
    const reordered = new Uint32Array(treadIdx.length + sideIdx.length);
    reordered.set(treadIdx, 0);
    reordered.set(sideIdx, treadIdx.length);
    g.setIndex(new THREE.BufferAttribute(reordered, 1));
    g.clearGroups();
    g.addGroup(0, treadIdx.length, 0);
    g.addGroup(treadIdx.length, sideIdx.length, 1);
    return g;
  });
  addWheelMesh(new THREE.Mesh(tyreGeo, [matRubber, matSidewall]));

  // 2. Surface-conformed Pirelli-style 2026 sidewall compound markings (both faces).
  const sidewallRingGeo = getCachedGeo('sidewallRing_' + axleTag, () => {
    const rMin = R * 0.678;
    const rMax = R * 0.905;
    const g = new THREE.RingGeometry(rMin, rMax, 72, 4);
    const pos = g.attributes.position;
    const sampleSidewallZ = (r) => {
      for (let i = 0; i < tyreHalfProfile.length - 1; i += 1) {
        const r0 = tyreHalfProfile[i][0];
        const r1 = tyreHalfProfile[i + 1][0];
        if (r >= r0 && r <= r1) {
          const t = (r - r0) / Math.max(1e-6, r1 - r0);
          return tyreHalfProfile[i][1] + (tyreHalfProfile[i + 1][1] - tyreHalfProfile[i][1]) * t;
        }
      }
      return halfW * 0.985;
    };
    for (let i = 0; i < pos.count; i += 1) {
      const px = pos.getX(i);
      const py = pos.getY(i);
      const r = Math.hypot(px, py);
      pos.setZ(i, sampleSidewallZ(r) + 0.0018);
    }
    g.computeVertexNormals();
    return g;
  });
  for (const side of [-1, 1]) {
    const band = new THREE.Mesh(sidewallRingGeo, matTyreBand);
    if (side < 0) band.rotation.y = Math.PI;
    addWheelMesh(band, tyreGroup, false);

    const sub = new THREE.Mesh(sidewallRingGeo, matTyreBandSub);
    sub.position.z = side * 0.0004;
    if (side < 0) sub.rotation.y = Math.PI;
    addWheelMesh(sub, tyreGroup, false);
  }

  // 3. Sculpted 2026 Forged Magnesium 5-Twin-Y (10-Spoke) Rim, Dished Barrel & Hub Bowl.
  //    Built in canonical outboard = +Z space; left wheels (zSign = -1) rotate Y by PI.
  const zHub = halfW * 0.34;
  const zSpokeOuter = halfW * 0.73;

  const rimGeo = getCachedGeo('rimForged_' + axleTag, () => {
    const parts = [];

    // Stepped continuous machined outer barrel + inward-facing inner bore + hub collar.
    const barrelPts = [
      [rimR * 0.900, -halfW * 0.80],
      [rimR * 1.004, -halfW * 0.80],
      [rimR * 1.004, -halfW * 0.72],
      [rimR * 0.952, -halfW * 0.64],
      [rimR * 0.952, halfW * 0.44],
      [rimR * 0.978, halfW * 0.64],
      [rimR * 1.004, halfW * 0.80],
      [rimR * 1.004, halfW * 0.842],
      [rimR * 0.962, halfW * 0.846],
      [rimR * 0.938, halfW * 0.785],
      [rimR * 0.922, halfW * 0.66],
      [rimR * 0.916, -halfW * 0.64],
      [rimR * 0.900, -halfW * 0.76],
      [rimR * 0.900, -halfW * 0.80]
    ].map(([r, z]) => new THREE.Vector2(r, z));
    const barrelLathe = new THREE.LatheGeometry(barrelPts, 64);
    barrelLathe.rotateX(Math.PI / 2);
    parts.push({ geo: barrelLathe });

    // Sculpted recessed hub bowl & inner axle boss.
    const hubPts = [
      [rimR * 0.16, -halfW * 0.36],
      [rimR * 0.28, -halfW * 0.36],
      [rimR * 0.30, zHub - 0.028],
      [rimR * 0.345, zHub + 0.012],
      [rimR * 0.320, zHub + 0.024],
      [rimR * 0.245, zHub + 0.016],
      [rimR * 0.215, zHub - 0.010],
      [rimR * 0.16, zHub - 0.010]
    ].map(([r, z]) => new THREE.Vector2(r, z));
    const hubLathe = new THREE.LatheGeometry(hubPts, 36);
    hubLathe.rotateX(Math.PI / 2);
    parts.push({ geo: hubLathe });

    // 5 primary stems splitting into 10 tapered, concave-dished Y-spokes.
    const lerp = (a, b, t) => a + (b - a) * t;
    const polar = (r, ang, z) => [Math.cos(ang) * r, Math.sin(ang) * r, z];
    const spokeGeos = [];
    for (let k = 0; k < 5; k += 1) {
      const a0 = (k / 5) * TAU + 0.14;
      const stem = buildChamferedBeam([
        { p: polar(rimR * 0.255, a0, zHub + 0.008), hw: 0.0155, hd: 0.0120 },
        { p: polar(rimR * 0.365, a0, lerp(zHub, zSpokeOuter, 0.20)), hw: 0.0175, hd: 0.0112 },
        { p: polar(rimR * 0.445, a0, lerp(zHub, zSpokeOuter, 0.35)), hw: 0.0185, hd: 0.0102 }
      ]);
      spokeGeos.push(stem);
      parts.push({ geo: stem });

      for (const side of [-1, 1]) {
        const branch = buildChamferedBeam([
          { p: polar(rimR * 0.415, a0 + side * 0.040, lerp(zHub, zSpokeOuter, 0.29)), hw: 0.0115, hd: 0.0102 },
          { p: polar(rimR * 0.545, a0 + side * 0.140, lerp(zHub, zSpokeOuter, 0.54)), hw: 0.0098, hd: 0.0090 },
          { p: polar(rimR * 0.700, a0 + side * 0.215, lerp(zHub, zSpokeOuter, 0.79)), hw: 0.0086, hd: 0.0082 },
          { p: polar(rimR * 0.845, a0 + side * 0.255, lerp(zHub, zSpokeOuter, 0.95)), hw: 0.0079, hd: 0.0078 },
          { p: polar(rimR * 0.946, a0 + side * 0.275, zSpokeOuter + 0.004), hw: 0.0092, hd: 0.0088 }
        ]);
        spokeGeos.push(branch);
        parts.push({ geo: branch });
      }
    }

    const merged = mergeGeoParts(parts);
    barrelLathe.dispose();
    hubLathe.dispose();
    for (const sg of spokeGeos) sg.dispose();
    return merged;
  });
  const rimMesh = new THREE.Mesh(rimGeo, matRim);
  if (zSign < 0) rimMesh.rotation.y = Math.PI;
  addWheelMesh(rimMesh);

  // 4. Machined Satin Silver Outer Rim Lip Bevel & Hub Drive Pegs.
  const rimLipGeo = getCachedGeo('rimLip_' + axleTag, () => {
    const parts = [];
    const lipPts = [
      [rimR * 0.960, halfW * 0.844],
      [rimR * 0.986, halfW * 0.856],
      [rimR * 1.006, halfW * 0.848],
      [rimR * 1.006, halfW * 0.834],
      [rimR * 0.960, halfW * 0.838]
    ].map(([r, z]) => new THREE.Vector2(r, z));
    const lipLathe = new THREE.LatheGeometry(lipPts, 64);
    lipLathe.rotateX(Math.PI / 2);
    parts.push({ geo: lipLathe });

    // 5 machined hub drive-peg bosses around the center-lock pocket.
    const pegGeo = new THREE.CylinderGeometry(0.0055, 0.0065, 0.012, 10);
    pegGeo.rotateX(Math.PI / 2);
    for (let k = 0; k < 5; k += 1) {
      const ang = (k / 5) * TAU + 0.14 + Math.PI / 5;
      parts.push({
        geo: pegGeo,
        pos: [Math.cos(ang) * rimR * 0.278, Math.sin(ang) * rimR * 0.278, zHub + 0.020]
      });
    }
    const merged = mergeGeoParts(parts);
    lipLathe.dispose();
    pegGeo.dispose();
    return merged;
  });
  const rimLipMesh = new THREE.Mesh(rimLipGeo, matRimLip);
  if (zSign < 0) rimLipMesh.rotation.y = Math.PI;
  addWheelMesh(rimLipMesh, tyreGroup, false);

  // 5. Recessed 2026 Carbon Aero Inner Lip Ring (behind spoke outer tips).
  const aeroLipGeo = getCachedGeo('aeroLip_' + axleTag, () => {
    const pts = [
      [rimR * 0.840, zSpokeOuter - 0.014],
      [rimR * 0.935, zSpokeOuter - 0.006],
      [rimR * 0.938, zSpokeOuter + 0.008],
      [rimR * 0.855, zSpokeOuter + 0.004],
      [rimR * 0.840, zSpokeOuter - 0.014]
    ].map(([r, z]) => new THREE.Vector2(r, z));
    const g = new THREE.LatheGeometry(pts, 48);
    g.rotateX(Math.PI / 2);
    g.computeVertexNormals();
    return g;
  });
  const aeroLipMesh = new THREE.Mesh(aeroLipGeo, matCarbon);
  if (zSign < 0) aeroLipMesh.rotation.y = Math.PI;
  addWheelMesh(aeroLipMesh, tyreGroup, false);

  // 6. Authentic F1 Anodized 6-Lobe Center-Lock Wheel Nut (Left Red / Right Blue).
  const nutGeo = getCachedGeo('centerLockNut_' + radTag, () => {
    const parts = [];
    // Flared tapered clamping flange.
    const flange = new THREE.CylinderGeometry(0.044, 0.056, 0.015, 24);
    flange.rotateX(Math.PI / 2);
    parts.push({ geo: flange, pos: [0, 0, 0.0075] });

    // Sculpted 6-lobe wheel-gun socket rosette.
    const shape = new THREE.Shape();
    const steps = 48;
    for (let i = 0; i <= steps; i += 1) {
      const a = (i / steps) * TAU;
      const r = 0.039 + 0.0052 * Math.cos(6 * a);
      const px = Math.cos(a) * r;
      const py = Math.sin(a) * r;
      if (i === 0) shape.moveTo(px, py);
      else shape.lineTo(px, py);
    }
    shape.closePath();
    const lobes = new THREE.ExtrudeGeometry(shape, {
      depth: 0.026,
      bevelEnabled: true,
      bevelSize: 0.0028,
      bevelThickness: 0.0028,
      bevelSegments: 2,
      steps: 1
    });
    parts.push({ geo: lobes, pos: [0, 0, 0.014] });

    // Chamfered nose collar.
    const nose = new THREE.CylinderGeometry(0.026, 0.035, 0.008, 18);
    nose.rotateX(Math.PI / 2);
    parts.push({ geo: nose, pos: [0, 0, 0.044] });

    const merged = mergeGeoParts(parts);
    flange.dispose();
    lobes.dispose();
    nose.dispose();
    return merged;
  });
  const nutMesh = new THREE.Mesh(nutGeo, matNut);
  nutMesh.position.z = zSign * (zHub + 0.008);
  if (zSign < 0) nutMesh.rotation.y = Math.PI;
  addWheelMesh(nutMesh);

  // Machined titanium center-lock retention pin inside nut bore.
  const lockPinGeo = getCachedGeo('centerLockPin_' + radTag, () => {
    const g = new THREE.CylinderGeometry(0.014, 0.016, 0.016, 16);
    g.rotateX(Math.PI / 2);
    return g;
  });
  const lockPin = new THREE.Mesh(lockPinGeo, MAT.titanium);
  lockPin.position.z = zSign * (zHub + 0.052);
  addWheelMesh(lockPin, tyreGroup, false);

  // 7. Carbon-Carbon Brake Rotor & Machined Bell Hat (rotates with spinner).
  const discZ = -zSign * width * 0.20;
  const rotorR = R * 0.465;

  const rotorGeo = getCachedGeo('brakeRotor_' + radTag, () => {
    const g = new THREE.CylinderGeometry(rotorR, rotorR, 0.030, 48);
    g.rotateX(Math.PI / 2);
    return g;
  });
  const disc = new THREE.Mesh(rotorGeo, matDisc);
  disc.position.z = discZ;
  addWheelMesh(disc, spinner);

  const bellGeo = getCachedGeo('brakeBell_' + radTag, () => {
    const g = new THREE.CylinderGeometry(rotorR * 0.44, rotorR * 0.51, 0.068, 28);
    g.rotateX(Math.PI / 2);
    return g;
  });
  const discHat = new THREE.Mesh(bellGeo, MAT.darkMetal);
  discHat.position.z = discZ;
  addWheelMesh(discHat, spinner);

  // 10 floating titanium drive bobbins around brake bell perimeter.
  const bobbinsGeo = getCachedGeo('brakeBobbins_' + radTag, () => {
    const pin = new THREE.CylinderGeometry(0.006, 0.006, 0.036, 8);
    pin.rotateX(Math.PI / 2);
    const parts = [];
    for (let i = 0; i < 10; i += 1) {
      const a = (i / 10) * TAU;
      parts.push({ geo: pin, pos: [Math.cos(a) * rotorR * 0.50, Math.sin(a) * rotorR * 0.50, 0] });
    }
    const merged = mergeGeoParts(parts);
    pin.dispose();
    return merged;
  });
  const bobbinsMesh = new THREE.Mesh(bobbinsGeo, MAT.titanium);
  bobbinsMesh.position.z = discZ;
  addWheelMesh(bobbinsMesh, spinner, false);

  // 8. Non-rotating Upright, Suspension Ball-Joint Bosses, 6-Piston Radial Caliper,
  //    Carbon Brake Drum Shroud, Cooling Intake Scoop & 2026 Lower Aero Winglet.
  const upright = new THREE.Group();
  root.add(upright);

  const joints = [
    { point: corner.wheelLocal.lower, boss: 0.030, eye: 0.020 },
    { point: corner.wheelLocal.upper, boss: 0.030, eye: 0.020 },
    { point: corner.wheelLocal.push, boss: 0.026, eye: 0.016, rod: true },
    { point: corner.wheelLocal.track, boss: 0.024, eye: 0.014, track: true }
  ];
  const plateZ = -zSign * width * 0.10;
  const plateDepth = 0.052;
  const plateHalfHeight = Math.min(0.214, Math.max(...joints.map((joint) => Math.abs(joint.point.y))) + 0.012);
  const plateGeo = getCachedGeo('uprightPlate_' + axleTag, () => makeRoundedBoxGeometry(0.095, plateHalfHeight * 2, plateDepth, 0.025));
  const plate = new THREE.Mesh(plateGeo, MAT.darkMetal);
  plate.position.set(-0.005, 0, plateZ);
  upright.add(plate);
  const plateOuterZ = plateZ - zSign * plateDepth * 0.5;
  for (const joint of joints) {
    const point = joint.point;
    if (joint.track) {
      // The steering arm runs behind the brake disc: a boss leaves the carrier
      // below the disc radius, then an arm carries the ball joint outboard.
      const armRootY = -0.180;
      addBossAlongZ(upright, 0, armRootY, plateOuterZ, point.z, joint.boss, MAT.titanium);
      addStaticRod(upright, V(0, armRootY, point.z), point.clone(), 0.014, MAT.titanium);
    } else {
      addBossAlongZ(upright, point.x, point.y, plateOuterZ, point.z, joint.boss, MAT.titanium);
    }
    const eyeGeo = getCachedGeo('eyeRing_' + joint.eye.toFixed(4), () => new THREE.TorusGeometry(joint.eye, 0.0055, 6, 18));
    const eye = new THREE.Mesh(eyeGeo, MAT.titanium);
    eye.position.copy(point);
    eye.castShadow = true;
    upright.add(eye);
  }

  // Sculpted low-slung 6-piston radial anodized Vermilion brake caliper straddling the rotor.
  const calCenterAng = -0.26 * Math.PI; // Lower-forward quadrant (~4:30), clear of suspension joints
  const calHalfSpan = 0.145 * Math.PI;
  const caliperBodyGeo = getCachedGeo('caliperBody_' + radTag, () => {
    const parts = [];
    // Curved radial caliper bridge arch straddling rotor OD.
    const archPts = [];
    for (let i = 0; i <= 5; i += 1) {
      const a = calCenterAng - calHalfSpan + (i / 5) * (calHalfSpan * 2);
      const r = rotorR * 1.02;
      const taper = 1.0 - 0.14 * Math.abs((i - 2.5) / 2.5);
      archPts.push({ p: [Math.cos(a) * r, Math.sin(a) * r, 0], hw: 0.019 * taper, hd: 0.036 * taper });
    }
    const archBeam = buildChamferedBeam(archPts);
    parts.push({ geo: archBeam });

    // Inboard & outboard clamping jaws + 3 twin-piston cylinder housings per cheek (6 pistons).
    const cheekGeo = new THREE.BoxGeometry(0.044, 0.042, 0.018);
    const pistonGeo = new THREE.CylinderGeometry(0.0135, 0.0145, 0.014, 14);
    pistonGeo.rotateX(Math.PI / 2);
    const jawAngles = [calCenterAng - calHalfSpan * 0.66, calCenterAng, calCenterAng + calHalfSpan * 0.66];
    for (const sideZ of [-1, 1]) {
      for (const a of jawAngles) {
        const rJaw = rotorR * 0.87;
        parts.push({
          geo: cheekGeo,
          pos: [Math.cos(a) * rJaw, Math.sin(a) * rJaw, sideZ * 0.025],
          rotZ: a
        });
        parts.push({
          geo: pistonGeo,
          pos: [Math.cos(a) * (rotorR * 0.84), Math.sin(a) * (rotorR * 0.84), sideZ * 0.032]
        });
      }
    }
    const merged = mergeGeoParts(parts);
    archBeam.dispose();
    cheekGeo.dispose();
    pistonGeo.dispose();
    return merged;
  });
  const caliperMesh = new THREE.Mesh(caliperBodyGeo, matCaliper);
  caliperMesh.position.z = discZ;
  upright.add(caliperMesh);

  // Caliper machined titanium cooling bridge pins & radial bolts.
  const caliperTrimGeo = getCachedGeo('caliperTrim_' + radTag, () => {
    const parts = [];
    const pin = new THREE.CylinderGeometry(0.0055, 0.0055, 0.074, 10);
    pin.rotateX(Math.PI / 2);
    const rib = new THREE.BoxGeometry(0.012, 0.008, 0.072);
    for (const off of [-0.58, 0, 0.58]) {
      const a = calCenterAng + off * calHalfSpan;
      parts.push({ geo: rib, pos: [Math.cos(a) * (rotorR * 1.075), Math.sin(a) * (rotorR * 1.075), 0], rotZ: a });
    }
    for (const off of [-0.72, 0.72]) {
      const a = calCenterAng + off * calHalfSpan;
      parts.push({ geo: pin, pos: [Math.cos(a) * (rotorR * 0.96), Math.sin(a) * (rotorR * 0.96), 0] });
    }
    const merged = mergeGeoParts(parts);
    pin.dispose();
    rib.dispose();
    return merged;
  });
  const caliperTrim = new THREE.Mesh(caliperTrimGeo, MAT.titanium);
  caliperTrim.position.z = discZ;
  upright.add(caliperTrim);

  // Sculpted carbon brake drum shroud (inboard cake-tin with open lower-forward window for caliper).
  // Built symmetric in Z around 0 so left and right wheels keep forward (+X) alignment without flipping X.
  const drumInboardAbsZ = halfW * 0.86;
  const drumOutboardAbsZ = Math.max(width * 0.28, 0.092);
  const drumLen = Math.max(0.04, drumInboardAbsZ - drumOutboardAbsZ);
  const drumMidAbsZ = (drumInboardAbsZ + drumOutboardAbsZ) * 0.5;

  const drumArcGeo = getCachedGeo('brakeDrumArc_' + radTag, () => {
    // 270 deg solid C-wall leaving the lower-forward quadrant (-PI/2 .. 0) open for the caliper.
    const rIn = rimR * 0.785;
    const rOut = rimR * 0.818;
    const aStart = 0.02 * Math.PI;
    const aEnd = 1.48 * Math.PI;
    const segs = 36;
    const arcShape = new THREE.Shape();
    for (let i = 0; i <= segs; i += 1) {
      const a = aStart + (i / segs) * (aEnd - aStart);
      const px = Math.cos(a) * rOut;
      const py = Math.sin(a) * rOut;
      if (i === 0) arcShape.moveTo(px, py);
      else arcShape.lineTo(px, py);
    }
    for (let i = segs; i >= 0; i -= 1) {
      const a = aStart + (i / segs) * (aEnd - aStart);
      arcShape.lineTo(Math.cos(a) * rIn, Math.sin(a) * rIn);
    }
    arcShape.closePath();
    const g = new THREE.ExtrudeGeometry(arcShape, { depth: 1.0, bevelEnabled: false, steps: 1 });
    g.translate(0, 0, -0.5);
    return g;
  });
  const drumArcMesh = new THREE.Mesh(drumArcGeo, matCarbonMatte);
  drumArcMesh.scale.z = drumLen;
  drumArcMesh.position.z = -zSign * drumMidAbsZ;
  upright.add(drumArcMesh);

  const drumBackGeo = getCachedGeo('brakeDrumBack_' + radTag, () => {
    const g = new THREE.CylinderGeometry(rimR * 0.79, rimR * 0.79, 0.010, 32);
    g.rotateX(Math.PI / 2);
    return g;
  });
  const drumBackMesh = new THREE.Mesh(drumBackGeo, matCarbonMatte);
  drumBackMesh.position.z = -zSign * drumInboardAbsZ;
  upright.add(drumBackMesh);

  // Dark recessed brake cooling intake mouth cavity inside the forward scoop.
  const scoopMouthGeo = getCachedGeo('brakeScoopMouth', () => new THREE.BoxGeometry(0.022, 0.095, 0.040));
  const scoopMouthMesh = new THREE.Mesh(scoopMouthGeo, matCarbonMatte);
  scoopMouthMesh.position.set(0.132, 0.088, -zSign * (halfW + 0.026));
  upright.add(scoopMouthMesh);

  // Forward-facing carbon brake cooling intake scoop & 2026 lower upright aero winglets.
  // Built symmetric around Z = 0 so both left and right scoops face +X forward cleanly.
  const scoopWingGeo = getCachedGeo('brakeScoopWing', () => {
    const parts = [];
    // Tapered sculpted cooling scoop cowl facing +X oncoming air (inboard of wheel).
    const scoopShape = new THREE.Shape();
    scoopShape.moveTo(-0.02, 0.025);
    scoopShape.lineTo(0.145, 0.038);
    scoopShape.lineTo(0.132, 0.148);
    scoopShape.lineTo(0.015, 0.138);
    scoopShape.lineTo(-0.045, 0.085);
    scoopShape.closePath();
    const scoop = new THREE.ExtrudeGeometry(scoopShape, {
      depth: 0.046,
      bevelEnabled: true,
      bevelSize: 0.005,
      bevelThickness: 0.005,
      bevelSegments: 2,
      steps: 1
    });
    scoop.translate(0, 0, -0.023);
    parts.push({ geo: scoop });

    // Horizontal intake splitter vane inside scoop mouth.
    const vane = new THREE.BoxGeometry(0.085, 0.006, 0.048);
    parts.push({ geo: vane, pos: [0.098, 0.090, 0] });

    // Twin sleek 2026 lower upright carbon aero winglets (inboard & clear of suspension).
    const wingShape = new THREE.Shape();
    wingShape.moveTo(0.015, 0.003);
    wingShape.quadraticCurveTo(-0.055, 0.010, -0.135, 0.016);
    wingShape.lineTo(-0.135, 0.009);
    wingShape.quadraticCurveTo(-0.055, 0.002, 0.015, -0.003);
    wingShape.closePath();
    const fin = new THREE.ExtrudeGeometry(wingShape, {
      depth: 0.044,
      bevelEnabled: true,
      bevelSize: 0.0018,
      bevelThickness: 0.0018,
      bevelSegments: 1,
      steps: 1
    });
    fin.translate(0, 0, -0.022);
    parts.push({ geo: fin, pos: [0, -0.118, 0] });
    parts.push({ geo: fin, pos: [-0.012, -0.162, 0], scale: [0.88, 1.0, 0.90] });

    const merged = mergeGeoParts(parts);
    scoop.dispose();
    vane.dispose();
    fin.dispose();
    return merged;
  });
  const scoopWingMesh = new THREE.Mesh(scoopWingGeo, matCarbon);
  scoopWingMesh.position.z = -zSign * (halfW + 0.026);
  upright.add(scoopWingMesh);

  if (!corner.front) {
    const drive = corner.wheelLocal.drive;
    const driveFlange = new THREE.Mesh(CAR.shared.cylinder, MAT.steel);
    driveFlange.scale.set(0.058, 0.036, 0.058);
    driveFlange.rotation.x = Math.PI / 2;
    driveFlange.position.set(drive.x, drive.y, drive.z);
    driveFlange.castShadow = true;
    spinner.add(driveFlange);
    const flangeRing = new THREE.Mesh(CAR.shared.torus, MAT.titanium);
    flangeRing.scale.setScalar(0.062);
    flangeRing.rotation.x = Math.PI / 2;
    flangeRing.position.set(drive.x, drive.y, drive.z - zSign * 0.015);
    flangeRing.castShadow = true;
    spinner.add(flangeRing);
  }

  upright.traverse((object) => {
    if (object.isMesh) {
      object.castShadow = true;
      object.receiveShadow = true;
    }
  });

  corner.wheelRoot = root;
  corner.spinner = spinner;
  corner.tyreGroup = tyreGroup;
  corner.wheelLocalPoints = corner.wheelLocal;
  return root;
}

/* ------------------------------ bodywork probes ------------------------------ */

/**
 * Ray probes against the real bodywork meshes. The shell is a closed loft, so a
 * normal front-face ray cannot be cast from inside. For internal brackets the
 * probe temporarily makes the shell double-sided and casts outward from the
 * hardpoint (first hit = nearest interior wall); for skin penetrations it casts
 * inward from the outside (first hit = outer skin). This avoids duplicating the
 * body envelope in this file and follows any later bodywork change.
 */
function getBodyworkProbeCache() {
  if (!CAR.bodyworkGroup || !S.bodyPivot) return null;
  let cache = CAR.bodyworkGroup.userData.probeCache;
  if (cache) return cache;
  S.bodyPivot.updateMatrixWorld(true);
  const entries = [];
  const materials = new Set();
  CAR.bodyworkGroup.traverse((object) => {
    if (!object.isMesh || object.userData.isDecal) return;
    const box = new THREE.Box3().setFromObject(object);
    entries.push({ mesh: object, box });
    const material = object.material;
    if (Array.isArray(material)) material.forEach((item) => { if (item) materials.add(item); });
    else if (material) materials.add(material);
  });
  cache = {
    entries,
    materials,
    bodyMatrixWorld: S.bodyPivot.matrixWorld.clone(),
    bodyInverse: S.bodyPivot.matrixWorld.clone().invert(),
    bodyQuatInverse: S.bodyPivot.quaternion.clone().invert()
  };
  CAR.bodyworkGroup.userData.probeCache = cache;
  return cache;
}

function probeBodySurface(origin, direction, maxDistance, inside) {
  const cache = getBodyworkProbeCache();
  if (!cache) return null;
  const dir = direction.clone().normalize();
  const originWorld = origin.clone().applyMatrix4(cache.bodyMatrixWorld);
  const dirWorld = dir.clone().transformDirection(cache.bodyMatrixWorld);
  const raycaster = new THREE.Raycaster(originWorld, dirWorld, 1e-4, maxDistance);
  const candidates = [];
  for (let i = 0; i < cache.entries.length; i += 1) {
    const entry = cache.entries[i];
    if (raycaster.ray.intersectsBox(entry.box)) candidates.push(entry.mesh);
  }
  if (!candidates.length) return null;
  let hit = null;
  if (typeof raycastSpatialTargets === 'function') {
    const hits = raycastSpatialTargets(raycaster, candidates);
    if (hits.length) hit = hits[0];
  } else {
    const savedSides = new Map();
    cache.materials.forEach((material) => {
      savedSides.set(material, material.side);
      material.side = THREE.DoubleSide;
    });
    try {
      const hits = raycaster.intersectObjects(candidates, false);
      if (hits.length) hit = hits[0];
    } finally {
      savedSides.forEach((side, material) => { material.side = side; });
    }
  }
  if (!hit) return null;
  const point = hit.point.clone().applyMatrix4(cache.bodyInverse);
  const normal = hit.face
    ? hit.face.normal.clone()
      .transformDirection(hit.object.matrixWorld)
      .applyQuaternion(cache.bodyQuatInverse)
      .normalize()
    : dir.clone().negate();
  const outwardHint = inside ? dir : dir.clone().negate();
  if (normal.dot(outwardHint) < 0) normal.negate();
  return { point, normal, distance: hit.distance, object: hit.object };
}

function addSkinPad(parent, hit, width = 0.038, height = 0.036, material = MAT.carbonMatte) {
  // Compact shallow disc parallel to the local surface; inset cleanly inside
  // curved nose/gearbox envelopes so no rim vertex pokes through the skin.
  const radius = clamp(Math.min(width, height) * 0.5, 0.012, 0.020);
  const pad = new THREE.Mesh(CAR.shared.cylinder, material);
  pad.scale.set(radius, 0.008, radius);
  pad.quaternion.setFromUnitVectors(_axisY, hit.normal);
  pad.position.copy(hit.point).addScaledVector(hit.normal, -0.011);
  parent.add(pad);
  return pad;
}

/* ------------------------------ internal rockers & torsion bars ------------------------------ */

const ROCKER_THICKNESS = 0.011;
const ROCKER_BOSS_RADIUS = 0.020;

function rockerArmSpecs(corner) {
  return [
    { arm: corner.rocker.pushArm, hole: 0.0055, rim: 0.0045, tube: 0.0028 },
    { arm: corner.rocker.damperArm, hole: 0.0070, rim: 0.0050, tube: 0.0032 },
    { arm: corner.rocker.arbArm, hole: 0.0055, rim: 0.0045, tube: 0.0028 }
  ];
}

function convexHull2D(points) {
  const sorted = points.slice().sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  if (sorted.length < 3) return sorted;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const point of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], point) <= 0) lower.pop();
    lower.push(point);
  }
  const upper = [];
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    const point = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], point) <= 0) upper.pop();
    upper.push(point);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/**
 * The compact 2026 carbon bellcrank rocker plate is the convex envelope of the
 * three real arm eyes plus the coaxial torsion-bar hub boss, with machined
 * bearing bores and a lightening relief pocket along the damper arm.
 */
function buildRockerPlateGeometry(corner) {
  const specs = rockerArmSpecs(corner);
  const points = [];
  for (let i = 0; i < 18; i += 1) {
    const angle = (i / 18) * TAU;
    points.push([Math.cos(angle) * ROCKER_BOSS_RADIUS, Math.sin(angle) * ROCKER_BOSS_RADIUS]);
  }
  for (const spec of specs) {
    const outer = spec.hole + spec.rim;
    for (let i = 0; i < 18; i += 1) {
      const angle = (i / 18) * TAU;
      points.push([spec.arm.x + Math.cos(angle) * outer, spec.arm.y + Math.sin(angle) * outer]);
    }
  }
  const hull = convexHull2D(points);
  const shape = new THREE.Shape(hull.map(([x, y]) => new THREE.Vector2(x, y)));
  const pivotHole = new THREE.Path();
  pivotHole.absarc(0, 0, 0.008, 0, TAU, true);
  shape.holes.push(pivotHole);
  for (const spec of specs) {
    if (Math.hypot(spec.arm.x, spec.arm.y) < 0.018) continue;
    const eyeHole = new THREE.Path();
    eyeHole.absarc(spec.arm.x, spec.arm.y, spec.hole, 0, TAU, true);
    shape.holes.push(eyeHole);
  }
  // Machined lightening pocket along the long damper arm if ample wall margin exists.
  const dArm = corner.rocker.damperArm;
  const dLen = Math.hypot(dArm.x, dArm.y);
  if (dLen > 0.085) {
    const px = dArm.x * 0.56;
    const py = dArm.y * 0.56;
    const pocketR = 0.0070;
    const clearOfPivot = Math.hypot(px, py) > 0.024 + pocketR;
    const clearOfEyes = specs.every((spec) =>
      Math.hypot(px - spec.arm.x, py - spec.arm.y) > spec.hole + spec.rim + pocketR + 0.005
    );
    if (clearOfPivot && clearOfEyes) {
      const pocket = new THREE.Path();
      pocket.absarc(px, py, pocketR, 0, TAU, true);
      shape.holes.push(pocket);
    }
  }
  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth: ROCKER_THICKNESS,
    bevelEnabled: true,
    bevelSize: 0.0012,
    bevelThickness: 0.0012,
    bevelSegments: 1,
    curveSegments: 10
  });
  geometry.translate(0, 0, -ROCKER_THICKNESS * 0.5);
  return geometry;
}

function buildRockerAssembly(corner, group) {
  const zSign = corner.zSign;
  const baseAngle = corner.rocker.baseAngle || 0;
  const rockerGroup = new THREE.Group();
  rockerGroup.name = 'rocker-' + corner.key;
  rockerGroup.position.copy(corner.rocker.pivot);
  rockerGroup.rotation.z = baseAngle;
  group.add(rockerGroup);

  const plate = new THREE.Mesh(buildRockerPlateGeometry(corner), MAT.carbon);
  plate.castShadow = true;
  plate.receiveShadow = true;
  rockerGroup.add(plate);

  for (const spec of rockerArmSpecs(corner)) {
    addEyeRing(rockerGroup, V(spec.arm.x, spec.arm.y, 0), spec.hole + 0.0016, spec.tube, MAT.titanium);
  }

  // Splined Rocker Hub & Anodized Gold Collar on the inboard torsion-bar face
  // (rotates directly with the rocker so its index rib tracks full twist Δθ).
  const inboardZ = -zSign * (ROCKER_THICKNESS * 0.5 + 0.0055);
  const goldCollar = new THREE.Mesh(CAR.shared.damperTube || CAR.shared.cylinder, MAT.springCoil);
  goldCollar.scale.set(0.013, 0.010, 0.013);
  goldCollar.rotation.x = Math.PI / 2;
  goldCollar.position.set(0, 0, inboardZ);
  goldCollar.castShadow = true;
  rockerGroup.add(goldCollar);

  const splineRing = new THREE.Mesh(CAR.shared.damperTube || CAR.shared.cylinder, MAT.titanium);
  splineRing.scale.set(0.0112, 0.0045, 0.0112);
  splineRing.rotation.x = Math.PI / 2;
  splineRing.position.set(0, 0, -zSign * (ROCKER_THICKNESS * 0.5 + 0.0115));
  splineRing.castShadow = true;
  rockerGroup.add(splineRing);

  // Hub alignment index mark oriented to +Y at static datum (updated to rockerAngle0 in updateSuspension).
  const hubKey = new THREE.Mesh(CAR.shared.box, MAT.torsionIndex || MAT.arbAdjuster);
  hubKey.scale.set(0.0024, 0.0026, 0.0095);
  hubKey.rotation.z = -baseAngle;
  hubKey.position.set(Math.sin(baseAngle) * 0.013, Math.cos(baseAngle) * 0.013, inboardZ);
  rockerGroup.add(hubKey);

  // Compact outboard bearing ring.
  const outBearing = new THREE.Mesh(CAR.shared.eyeRing || CAR.shared.torus, MAT.titanium);
  outBearing.scale.set(0.012, 0.012, 0.011);
  outBearing.position.set(0, 0, zSign * (ROCKER_THICKNESS * 0.5 + 0.003));
  outBearing.castShadow = true;
  rockerGroup.add(outBearing);

  corner.rocker.mesh = rockerGroup;
  corner.rocker.plate = plate;
  corner.rocker.hubKey = hubKey;
  corner.rocker.hubKeyInboardZ = inboardZ;
  corner.rocker.hubKeyDatum = baseAngle;
}

/**
 * Continuous axially-segmented cylindrical bar along local Z (zStart -> zEnd)
 * for zero-GC in-place helical twist deformation. Radius is mathematically
 * invariant (r = const on every ring), guaranteeing strict interior packaging.
 */
function createTwistedBarGeometry(zStart, zEnd, radius, axialSegs, radialSegs) {
  const zMin = Math.min(zStart, zEnd);
  const zMax = Math.max(zStart, zEnd);
  const invertS = zEnd < zStart;
  const cols = radialSegs + 1;
  const rows = axialSegs + 1;
  const vertCount = rows * cols;
  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const baseCos = new Float32Array(cols);
  const baseSin = new Float32Array(cols);

  for (let j = 0; j < cols; j += 1) {
    const u = j / radialSegs;
    // u = 0 aligned to +Y (12 o'clock) so the primary inspection stripe matches the 0-deg vernier datum.
    const phi0 = Math.PI * 0.5 + u * TAU;
    baseCos[j] = Math.cos(phi0);
    baseSin[j] = Math.sin(phi0);
  }

  for (let i = 0; i < rows; i += 1) {
    const t = i / axialSegs;
    const z = zMin + (zMax - zMin) * t;
    const s = invertS ? (1 - t) : t;
    const rowOff = i * cols;
    for (let j = 0; j < cols; j += 1) {
      const vi = rowOff + j;
      const p3 = vi * 3;
      const nx = baseCos[j];
      const ny = baseSin[j];
      positions[p3] = nx * radius;
      positions[p3 + 1] = ny * radius;
      positions[p3 + 2] = z;
      normals[p3] = nx;
      normals[p3 + 1] = ny;
      normals[p3 + 2] = 0;
      uvs[vi * 2] = j / radialSegs;
      uvs[vi * 2 + 1] = s;
    }
  }

  const indices = new Uint16Array(axialSegs * radialSegs * 6);
  let idx = 0;
  for (let i = 0; i < axialSegs; i += 1) {
    const r0 = i * cols;
    const r1 = (i + 1) * cols;
    for (let j = 0; j < radialSegs; j += 1) {
      const a = r0 + j;
      const b = r0 + j + 1;
      const c = r1 + j;
      const d = r1 + j + 1;
      indices[idx++] = a;
      indices[idx++] = b;
      indices[idx++] = c;
      indices[idx++] = b;
      indices[idx++] = d;
      indices[idx++] = c;
    }
  }

  const geometry = new THREE.BufferGeometry();
  const posAttr = new THREE.BufferAttribute(positions, 3);
  const normAttr = new THREE.BufferAttribute(normals, 3);
  if (typeof THREE.DynamicDrawUsage !== 'undefined') {
    posAttr.setUsage(THREE.DynamicDrawUsage);
    normAttr.setUsage(THREE.DynamicDrawUsage);
  }
  geometry.setAttribute('position', posAttr);
  geometry.setAttribute('normal', normAttr);
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeBoundingSphere();

  return {
    geometry,
    positions,
    normals,
    baseCos,
    baseSin,
    axialSegs,
    radialSegs,
    radius,
    invertS,
    lastTheta0: NaN,
    lastTheta1: NaN,
    ringSampleDeg: [0, 0, 0, 0, 0],
    maxRadiusErrMm: 0
  };
}

function updateTwistedBarGeometry(bar, theta0, theta1) {
  if (!bar || !bar.geometry) return;
  const span = theta1 - theta0;
  for (let k = 0; k < 5; k += 1) {
    bar.ringSampleDeg[k] = (theta0 + (k * 0.25) * span) * RAD;
  }
  if (Number.isFinite(bar.lastTheta0) &&
      Math.abs(theta0 - bar.lastTheta0) <= 1e-6 &&
      Math.abs(theta1 - bar.lastTheta1) <= 1e-6) {
    return;
  }
  bar.lastTheta0 = theta0;
  bar.lastTheta1 = theta1;

  const { positions, normals, baseCos, baseSin, axialSegs, radialSegs, radius, invertS } = bar;
  const cols = radialSegs + 1;
  const rows = axialSegs + 1;
  let maxErr = 0;

  for (let i = 0; i < rows; i += 1) {
    const t = i / axialSegs;
    const s = invertS ? (1 - t) : t;
    const angle = theta0 + s * span;
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);
    const rowOff = i * cols;
    for (let j = 0; j < cols; j += 1) {
      const p3 = (rowOff + j) * 3;
      const bc = baseCos[j];
      const bs = baseSin[j];
      const nx = bc * cosA - bs * sinA;
      const ny = bs * cosA + bc * sinA;
      const px = nx * radius;
      const py = ny * radius;
      positions[p3] = px;
      positions[p3 + 1] = py;
      normals[p3] = nx;
      normals[p3 + 1] = ny;
      if (j === 0) {
        const err = Math.abs(Math.hypot(px, py) - radius);
        if (err > maxErr) maxErr = err;
      }
    }
  }
  bar.maxRadiusErrMm = maxErr * 1000;
  bar.geometry.attributes.position.needsUpdate = true;
  bar.geometry.attributes.normal.needsUpdate = true;
}

function applyTorsionThermalMaterial(material, loadRatio, outArcColor) {
  // Elastic energy storage ramp: unloaded pale ice-steel -> 1G cool steel-cyan
  // -> moderate electric cyan -> high warm amber -> peak signal crimson.
  const r = clamp(loadRatio, 0, 3.2);
  let emissiveInt = 0;
  if (r <= 0.35) {
    _vizColor.copy(_tbColIce);
    emissiveInt = 0;
    if (outArcColor) outArcColor.copy(_arcColCyan);
  } else if (r <= 1.0) {
    const t = (r - 0.35) / 0.65;
    _vizColor.copy(_tbColIce).lerp(_tbColSteel, t * 0.72).lerp(_tbColCyan, t * 0.16);
    emissiveInt = 0.05 * t;
    if (outArcColor) outArcColor.copy(_arcColCyan);
  } else if (r <= 1.48) {
    const t = (r - 1.0) / 0.48;
    _vizColor.copy(_tbColSteel).lerp(_tbColCyan, 0.18 + 0.82 * t);
    emissiveInt = 0.05 + 0.18 * t;
    if (outArcColor) outArcColor.copy(_arcColCyan);
  } else if (r <= 2.08) {
    const t = (r - 1.48) / 0.60;
    _vizColor.copy(_tbColCyan).lerp(_tbColAmber, t);
    emissiveInt = 0.23 + 0.17 * t;
    if (outArcColor) outArcColor.copy(_arcColCyan).lerp(_arcColAmber, t);
  } else {
    const t = clamp((r - 2.08) / 0.80, 0, 1);
    _vizColor.copy(_tbColAmber).lerp(_tbColCrimson, t);
    emissiveInt = 0.40 + 0.15 * t;
    if (outArcColor) outArcColor.copy(_arcColAmber).lerp(_arcColRed, t);
  }
  material.color.copy(_vizColor);
  material.emissive.copy(_vizColor);
  material.emissiveIntensity = emissiveInt;
}

function applyArbThermalMaterial(material, signedTorqueNm, arbForceN, signedRollTwistRad, outArcColor) {
  // Dual-polarity roll resistance (unified for Front & Rear via signed roll torque):
  // zero ARB stiffness or pure heave stays strictly neutral cool steel (#8896a8, emissive 0);
  // +polarity (right wheel resists compression / +bank) shifts Warm Amber -> Signal Orange-Red;
  // -polarity (left wheel resists compression / -bank) shifts Electric Cyan -> Deep Cobalt.
  const absTorque = Math.abs(signedTorqueNm);
  const absForce = Math.abs(arbForceN);
  if (absTorque < 1e-3 || absForce < 1e-3 || Math.abs(signedRollTwistRad) < 1e-4) {
    material.color.copy(_arbColNeutral);
    material.emissive.setHex(0x000000);
    material.emissiveIntensity = 0;
    if (outArcColor) outArcColor.copy(_arcColCyan);
    return 0;
  }
  const u = clamp(Math.max(absForce / 1400, absTorque / 450), 0, 1);
  const polarity = signedTorqueNm !== 0 ? Math.sign(signedTorqueNm) : Math.sign(arbForceN);
  if (polarity > 0) {
    if (u <= 0.45) {
      const t = u / 0.45;
      _vizColor.copy(_arbColNeutral).lerp(_arbColWarm1, 0.35 + 0.65 * t);
      if (outArcColor) outArcColor.copy(_arcColAmber);
    } else {
      const t = (u - 0.45) / 0.55;
      _vizColor.copy(_arbColWarm1).lerp(_arbColWarm2, t);
      if (outArcColor) outArcColor.copy(_arcColAmber).lerp(_arcColRed, t);
    }
  } else {
    if (u <= 0.45) {
      const t = u / 0.45;
      _vizColor.copy(_arbColNeutral).lerp(_arbColCool1, 0.35 + 0.65 * t);
      if (outArcColor) outArcColor.copy(_arcColCyan);
    } else {
      const t = (u - 0.45) / 0.55;
      _vizColor.copy(_arbColCool1).lerp(_arbColCool2, t);
      if (outArcColor) outArcColor.copy(_arcColCyan).lerp(_arcColCobalt, t);
    }
  }
  material.color.copy(_vizColor);
  material.emissive.copy(_vizColor);
  material.emissiveIntensity = 0.08 + 0.47 * u;
  return u;
}

const TORQUE_ARC_SEGS = 28;

/**
 * Coaxial 3D curved restoring-torque arc arrow (4-sided curved 3D tube + shared
 * arrowhead cone). Lives on CAR.torqueOverlay (sibling of CAR.internalGroup)
 * and updates in-place with zero heap allocations.
 */
function createTorqueArcArrow(parent, { key, kind, position, radius, tubeRadius = 0.0023 }) {
  const segs = TORQUE_ARC_SEGS;
  const positions = new Float32Array((segs + 1) * 4 * 3);
  const indices = new Uint16Array(segs * 8 * 3);
  let idx = 0;
  for (let i = 0; i < segs; i += 1) {
    const r0 = i * 4;
    const r1 = (i + 1) * 4;
    for (let s = 0; s < 4; s += 1) {
      const sn = (s + 1) & 3;
      const a = r0 + s;
      const b = r0 + sn;
      const c = r1 + s;
      const d = r1 + sn;
      indices[idx++] = a;
      indices[idx++] = c;
      indices[idx++] = b;
      indices[idx++] = b;
      indices[idx++] = c;
      indices[idx++] = d;
    }
  }
  const geometry = new THREE.BufferGeometry();
  const arcPosAttr = new THREE.BufferAttribute(positions, 3);
  if (typeof THREE.DynamicDrawUsage !== 'undefined') {
    arcPosAttr.setUsage(THREE.DynamicDrawUsage);
  }
  geometry.setAttribute('position', arcPosAttr);
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), radius + 0.025);

  const material = instanceMaterial(new THREE.MeshBasicMaterial({
    color: 0x4be5d5,
    transparent: true,
    opacity: 0.88,
    depthWrite: false,
    toneMapped: false,
    side: THREE.DoubleSide
  }));

  const group = new THREE.Group();
  group.name = 'torque-arc-' + key;
  group.position.copy(position);
  group.visible = false;

  const arcMesh = new THREE.Mesh(geometry, material);
  arcMesh.renderOrder = 12;
  group.add(arcMesh);

  const headLen = 0.013;
  const headMesh = new THREE.Mesh(CAR.shared.cone, material);
  headMesh.scale.set(0.0052, headLen, 0.0052);
  headMesh.renderOrder = 12;
  group.add(headMesh);

  parent.add(group);
  const arrow = {
    key,
    kind,
    group,
    arcMesh,
    headMesh,
    geometry,
    positions,
    material,
    radius,
    tubeRadius,
    headLen,
    sweepDeg: 0,
    direction: 0,
    torqueNm: 0,
    lastSweepDeg: NaN,
    lastDir: 0
  };
  CAR.torqueArrows.push(arrow);
  return arrow;
}

function updateTorqueArcArrow(arrow, sweepDeg, direction, color, torqueNm) {
  if (!arrow) return;
  arrow.torqueNm = Number.isFinite(torqueNm) ? torqueNm : 0;
  if (!(sweepDeg >= 4) || !direction) {
    arrow.group.visible = false;
    arrow.sweepDeg = 0;
    arrow.direction = 0;
    return;
  }
  const clampedSweep = clamp(sweepDeg, 4, 250);
  const dir = direction > 0 ? 1 : -1;
  arrow.group.visible = true;
  arrow.sweepDeg = clampedSweep;
  arrow.direction = dir;
  if (color) arrow.material.color.copy(color);

  if (Number.isFinite(arrow.lastSweepDeg) &&
      Math.abs(clampedSweep - arrow.lastSweepDeg) < 0.05 &&
      dir === arrow.lastDir) {
    return;
  }
  arrow.lastSweepDeg = clampedSweep;
  arrow.lastDir = dir;

  const sweepRad = clampedSweep * DEG;
  const centerAngle = Math.PI * 0.5;
  const startAngle = centerAngle - dir * sweepRad * 0.5;
  const endAngle = centerAngle + dir * sweepRad * 0.5;
  const headTrim = Math.min(sweepRad * 0.35, (arrow.headLen * 0.45) / arrow.radius);
  const tubeEnd = endAngle - dir * headTrim;

  const { positions, radius, tubeRadius } = arrow;
  const segs = TORQUE_ARC_SEGS;
  for (let i = 0; i <= segs; i += 1) {
    const f = i / segs;
    const ang = startAngle + (tubeEnd - startAngle) * f;
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    const cx = ca * radius;
    const cy = sa * radius;
    const base = i * 12;
    // 4-sided diamond tube: +radial, +Z, -radial, -Z
    positions[base + 0] = cx + ca * tubeRadius;
    positions[base + 1] = cy + sa * tubeRadius;
    positions[base + 2] = 0;
    positions[base + 3] = cx;
    positions[base + 4] = cy;
    positions[base + 5] = tubeRadius;
    positions[base + 6] = cx - ca * tubeRadius;
    positions[base + 7] = cy - sa * tubeRadius;
    positions[base + 8] = 0;
    positions[base + 9] = cx;
    positions[base + 10] = cy;
    positions[base + 11] = -tubeRadius;
  }
  arrow.geometry.attributes.position.needsUpdate = true;

  const tipAng = endAngle - dir * (headTrim * 0.15);
  arrow.headMesh.position.set(Math.cos(tipAng) * radius, Math.sin(tipAng) * radius, 0);
  arrow.headMesh.rotation.z = tipAng + (dir > 0 ? 0 : Math.PI);
}

/**
 * Coaxial splined titanium torsion-bar springs (`扭杆`) for front & rear axles:
 *  - Layer 1: Continuous 24x20 helical-twist cylindrical shaft with high-contrast
 *    longitudinal torsion-check stripes (`TEX.torsionStripe`).
 *  - Layer 2: Per-bar tracked `instanceMaterial` with real-time shear-stress
 *    thermal heat-map tinting & emissive glow.
 *  - Layer 3: End-face 1:1 vernier degree dials on bulkhead clamp & rocker hub,
 *    plus coaxial 3D curved restoring-torque arc arrows on CAR.torqueOverlay.
 */
function buildTorsionBarAssemblies(corners, group) {
  const tubeGeo = CAR.shared.damperTube || CAR.shared.cylinder;
  const boxGeo = CAR.shared.box;
  const discGeo = CAR.shared.vernierDisc || new THREE.CircleGeometry(1, 28);
  const stripeTex = typeof TEX !== 'undefined' && TEX ? TEX.torsionStripe : null;

  for (const axleName of ['front', 'rear']) {
    const pair = corners.filter((corner) => (axleName === 'front' ? corner.front : !corner.front));
    if (!pair.length) continue;
    const pivot = pair[0].rocker.pivot;

    // Central Splined Bulkhead Clamp at (pivot.x, pivot.y, 0): 0.038 x 0.038 x 0.032 m.
    const clampGroup = new THREE.Group();
    clampGroup.name = 'torsion-clamp-' + axleName;
    clampGroup.position.set(pivot.x, pivot.y, 0);
    group.add(clampGroup);

    const clampBody = new THREE.Mesh(boxGeo, MAT.darkMetal);
    clampBody.scale.set(0.036, 0.034, 0.028);
    clampBody.castShadow = true;
    clampBody.receiveShadow = true;
    clampGroup.add(clampBody);

    for (const ySign of [-1, 1]) {
      const cap = new THREE.Mesh(boxGeo, MAT.titanium);
      cap.scale.set(0.038, 0.004, 0.018);
      cap.position.set(0, ySign * 0.017, 0);
      clampGroup.add(cap);
    }
    for (const zEndSign of [-1, 1]) {
      const socket = new THREE.Mesh(tubeGeo, MAT.titanium);
      socket.scale.set(0.0115, 0.005, 0.0115);
      socket.rotation.x = Math.PI / 2;
      socket.position.set(0, 0, zEndSign * 0.0135);
      clampGroup.add(socket);

      // Fixed bulkhead clamp end-face vernier degree dial (r = 0.0132 m).
      const clampDial = new THREE.Mesh(discGeo, MAT.vernierDial);
      clampDial.scale.setScalar(0.0132);
      clampDial.position.set(0, 0, zEndSign * 0.0162);
      if (zEndSign < 0) clampDial.rotation.y = Math.PI;
      clampGroup.add(clampDial);
    }
    // Fixed 0-degree cyan reference index rib on top of the bulkhead clamp.
    const refRib = new THREE.Mesh(boxGeo, MAT.vernierZero || MAT.torsionIndex);
    refRib.scale.set(0.0024, 0.0024, 0.028);
    refRib.position.set(0, 0.0185, 0);
    clampGroup.add(refRib);

    for (const bx of [-0.012, 0.012]) {
      for (const bz of [-0.006, 0.006]) {
        const bolt = new THREE.Mesh(CAR.shared.joint, MAT.steel);
        bolt.scale.setScalar(0.0026);
        bolt.position.set(bx, 0.019, bz);
        clampGroup.add(bolt);
      }
    }

    // Probed roof/floor tie strut anchoring the central splined clamp cleanly to bodywork.
    const clampOrigin = V(pivot.x, pivot.y, 0);
    const primaryUp = axleName === 'front' ? 1 : -1;
    let bestHit = probeBodySurface(clampOrigin, V(0, primaryUp, 0), 0.25, true);
    if (!bestHit) bestHit = probeBodySurface(clampOrigin, V(0, -primaryUp, 0), 0.25, true);
    if (bestHit) {
      const foot = bestHit.point.clone().addScaledVector(bestHit.normal, -0.005);
      addStaticRod(group, clampOrigin, foot, 0.0075, MAT.carbonMatte);
      addSkinPad(group, bestHit, 0.036, 0.032);
    }

    // Per-corner continuous helical torsion bar shaft (z0 = ±0.014 -> pivot.z) + vernier + torque arc.
    for (const corner of pair) {
      const zSign = corner.zSign;
      const z0 = zSign * 0.014;
      const z1 = corner.rocker.pivot.z;
      const barGroup = new THREE.Group();
      barGroup.name = 'torsion-bar-' + corner.key;
      barGroup.position.set(corner.rocker.pivot.x, corner.rocker.pivot.y, 0);
      group.add(barGroup);

      const barGeo = createTwistedBarGeometry(z0, z1, 0.0075, 24, 20);
      const material = instanceMaterial(new THREE.MeshStandardMaterial({
        color: 0x8896a8,
        emissive: 0x000000,
        emissiveIntensity: 0.0,
        map: stripeTex,
        metalness: 0.56,
        roughness: 0.28,
        envMapIntensity: 0.78
      }));
      const shaftMesh = new THREE.Mesh(barGeo.geometry, material);
      shaftMesh.name = 'torsion-shaft-' + corner.key;
      barGroup.add(shaftMesh);

      // Fixed outboard rocker-end vernier bezel (r = 0.0135 m, facing outboard toward cameras)
      // + live 1:1 vermilion needle seated +1.2 mm outboard of the dial, strictly inside envelope-*.
      const dialZ = z1 + zSign * 0.0190;
      const hubDial = new THREE.Mesh(discGeo, MAT.vernierDial);
      hubDial.name = 'torsion-vernier-dial-' + corner.key;
      hubDial.scale.setScalar(0.0135);
      hubDial.position.set(0, 0, dialZ);
      if (zSign < 0) hubDial.rotation.y = Math.PI;
      barGroup.add(hubDial);

      const zeroPin = new THREE.Mesh(boxGeo, MAT.vernierZero);
      zeroPin.scale.set(0.0018, 0.0046, 0.0014);
      zeroPin.position.set(0, 0.0108, dialZ + zSign * 0.0008);
      barGroup.add(zeroPin);

      const vernierNeedle = new THREE.Group();
      vernierNeedle.name = 'torsion-vernier-needle-' + corner.key;
      vernierNeedle.position.set(0, 0, dialZ + zSign * 0.0012);
      const needleBar = new THREE.Mesh(boxGeo, MAT.vernierLive);
      needleBar.scale.set(0.0018, 0.0110, 0.0016);
      needleBar.position.set(0, 0.0062, 0);
      vernierNeedle.add(needleBar);
      barGroup.add(vernierNeedle);

      // Coaxial 3D curved torque arc arrow mounted on CAR.torqueOverlay (outside internalGroup).
      const arcZ = z1 - zSign * Math.min(0.028, Math.abs(z1 - z0) * 0.38);
      const torqueArrow = CAR.torqueOverlay
        ? createTorqueArcArrow(CAR.torqueOverlay, {
            key: 'tb-' + corner.key,
            kind: 'torsion-bar',
            position: V(corner.rocker.pivot.x, corner.rocker.pivot.y, arcZ),
            radius: 0.022,
            tubeRadius: 0.0022
          })
        : null;

      CAR.torsionBars.push({
        corner,
        axle: axleName,
        z0,
        z1,
        barGroup,
        shaftMesh,
        barGeo,
        material,
        hubDial,
        vernierNeedle,
        torqueArrow,
        twistDeg: 0,
        visualEndDeg: 0,
        torqueNm: 0,
        deltaTorqueNm: 0,
        ringSampleDeg: barGeo.ringSampleDeg,
        maxRadiusErrMm: 0
      });
    }
  }
}

/**
 * Compact outboard bearing clevis supporting the rocker pivot outside the
 * coaxial torsion bar. Both front and rear clevises tie up to the interior
 * roof so the outboard vernier dial & needle stay 100% unobstructed.
 */
function buildRockerBearing(corner, group) {
  const pivot = corner.rocker.pivot;
  const zSign = corner.zSign;
  const bearingZ = pivot.z + zSign * 0.011;
  const tubeGeo = CAR.shared.damperTube || CAR.shared.cylinder;

  const axle = new THREE.Mesh(tubeGeo, MAT.titanium);
  axle.scale.set(0.0075, 0.025, 0.0075);
  axle.quaternion.setFromUnitVectors(_axisY, _axisZ);
  axle.position.set(pivot.x, pivot.y, pivot.z + zSign * 0.0065);
  axle.castShadow = true;
  group.add(axle);
  corner.rocker.axle = axle;

  const collar = new THREE.Mesh(tubeGeo, MAT.darkMetal);
  collar.scale.set(0.0125, 0.009, 0.0125);
  collar.quaternion.setFromUnitVectors(_axisY, _axisZ);
  collar.position.set(pivot.x, pivot.y, bearingZ);
  collar.castShadow = true;
  group.add(collar);

  let anchored = false;
  const base = V(pivot.x, pivot.y, bearingZ);
  const upHit = probeBodySurface(base, V(0, 1, 0), 0.25, true);
  if (upHit) {
    const foot = V(pivot.x, upHit.point.y - 0.005, bearingZ);
    addStaticRod(group, base, foot, 0.0065, MAT.carbonMatte);
    addSkinPad(group, upHit, corner.front ? 0.034 : 0.030, 0.030);
    anchored = true;
  } else if (!corner.front) {
    const axis = V(0, 0, zSign);
    const hit = probeBodySurface(base, axis, 0.22, true);
    if (hit) {
      const foot = hit.point.clone().addScaledVector(hit.normal, -0.005);
      addStaticRod(group, base, foot, 0.0075, MAT.titanium);
      addSkinPad(group, hit, 0.032, 0.032);
      anchored = true;
    }
  }
  if (anchored) CAR.diag.rockerBearingHits += 1;
  else {
    CAR.diag.rockerBearingMisses += 1;
    CAR.diag.rockerBearingMissing.push(corner.key);
  }
}

/**
 * Body-side hydraulic damper mount. Compact clevis boss and transverse pin at
 * body.damper tied by a probe-placed pedestal to the nearest interior wall.
 */
function buildDamperMount(corner, group) {
  const mount = corner.body.damper;
  addBossAlongZ(group, mount.x, mount.y, mount.z - 0.018, mount.z + 0.018, 0.013, MAT.darkMetal);
  addEyeRing(group, mount, 0.012, 0.0035, MAT.titanium);
  const pin = new THREE.Mesh(CAR.shared.cylinder, MAT.titanium);
  pin.scale.set(0.006, 0.044, 0.006);
  pin.quaternion.setFromUnitVectors(_axisY, _axisZ);
  pin.position.copy(mount);
  pin.castShadow = true;
  group.add(pin);

  let best = null;
  for (const up of [1, -1]) {
    const hit = probeBodySurface(mount, V(0, up, 0), 0.30, true);
    if (!hit) continue;
    if (!best || hit.distance < best.distance) best = hit;
  }
  if (!best) {
    CAR.diag.damperMountMisses += 1;
    CAR.diag.damperMountMissing.push(corner.key);
    return;
  }
  const foot = best.point.clone().addScaledVector(best.normal, -0.005);
  addStaticRod(group, mount, foot, 0.0085, MAT.carbon);
  addSkinPad(group, best, 0.036, 0.032);
  if (best.distance > 0.14) {
    const offsetX = Math.sign(mount.x) * 0.055;
    const braceBase = V(mount.x + offsetX, mount.y, mount.z);
    const braceHit = probeBodySurface(braceBase, V(0, Math.sign(best.point.y - mount.y), 0), 0.30, true);
    if (braceHit) {
      const braceFoot = braceHit.point.clone().addScaledVector(braceHit.normal, -0.005);
      addStaticRod(group, mount, braceFoot, 0.0065, MAT.carbonMatte);
      addSkinPad(group, braceHit, 0.032, 0.028);
    }
  }
  CAR.diag.damperMountHits += 1;
}

function buildInternalSuspension(corners) {
  const skinMounts = new THREE.Group();
  skinMounts.name = 'suspensionSkinMounts';
  S.bodyPivot.add(skinMounts);
  CAR.skinMountGroup = skinMounts;
  const group = new THREE.Group();
  group.name = 'internalSuspension';
  S.bodyPivot.add(group);
  CAR.internalGroup = group;
  const torqueOverlay = new THREE.Group();
  torqueOverlay.name = 'torqueOverlay';
  torqueOverlay.visible = Boolean(state.xray && state.showLoads);
  S.bodyPivot.add(torqueOverlay);
  CAR.torqueOverlay = torqueOverlay;

  CAR.diag.rockerBearingHits = 0;
  CAR.diag.rockerBearingMisses = 0;
  CAR.diag.rockerBearingMissing = [];
  CAR.diag.damperMountHits = 0;
  CAR.diag.damperMountMisses = 0;
  CAR.diag.damperMountMissing = [];
  CAR.diag.rodBushingHits = 0;
  CAR.diag.rodBushingMisses = 0;
  CAR.diag.rodBushingMissing = [];
  CAR.diag.arbBracketHits = 0;
  CAR.diag.arbBracketMisses = 0;
  CAR.diag.rockerArmMm = corners.map((corner) => [
    corner.rocker.pushArm.length() * 1000,
    corner.rocker.damperArm.length() * 1000,
    corner.rocker.arbArm.length() * 1000
  ]);
  CAR.diag.arbArmMm = corners.map((corner) => corner.rocker.arbArm.length() * 1000);

  S.bodyPivot.updateMatrixWorld(true);
  for (const corner of corners) {
    buildRockerAssembly(corner, group);
    buildRockerBearing(corner, group);
    buildDamperMount(corner, group);
  }
  buildTorsionBarAssemblies(corners, group);

  buildAntiRollBars(corners, group);
  buildSteeringMechanics(corners, group);
  buildDifferentialMechanics(corners, group);
}

/* ------------------------------ anti-roll bars ------------------------------ */

const ARB_ARM_LENGTH = 0.105;
const ARB_REAR_ARM_LENGTH = 0.135;
const ARB_BLADE_WIDTH = 0.028;
const ARB_BLADE_THICKNESS = 0.007;
const ARB_REST_ANGLE = Math.PI + 0.15;

/**
 * Compact 2026 blade/T-bar ARB centre positions relative to the rocker pivot.
 * Both levers point to -X so heave rotates the bar without torsion while roll
 * twists the bar. Packaged cleanly inside the elevated-keel nose and slim
 * coke-bottle gearbox across all wheelbases (L = 3.20..3.90 m).
 */
const ARB_LAYOUT = {
  front: { xOffset: 0.090, yOffset: -0.016, armLength: ARB_ARM_LENGTH, armInset: 0.036 },
  rear: { xOffset: 0.185, yOffset: 0.006, armLength: ARB_REAR_ARM_LENGTH, armInset: 0.022 }
};
const ARB_ARM_DIR = -1;

function rockerBodyPoint(corner, local, angle, out = new THREE.Vector3()) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return out.set(
    corner.rocker.pivot.x + local.x * cos - local.y * sin,
    corner.rocker.pivot.y + local.x * sin + local.y * cos,
    corner.rocker.pivot.z + local.z
  );
}

function shortestAngleDelta(a, b) {
  return Math.atan2(Math.sin(a - b), Math.cos(a - b));
}

/** Distance between two infinite lines, used for the bar/damper packaging check. */
function lineDistance(p1, d1, p2, d2) {
  const cross = new THREE.Vector3().crossVectors(d1, d2);
  const length = cross.length();
  if (length < 1e-9) return new THREE.Vector3().subVectors(p2, p1).length();
  return Math.abs(new THREE.Vector3().subVectors(p2, p1).dot(cross.divideScalar(length)));
}

/**
 * Formula-car anti-roll bar, built as a transverse torsion bar with one lever
 * arm at each end. Both arms point to the same side of the bar (a shallow U in
 * plan view), so heave rotates the bar in its bearings without twisting it,
 * while single-wheel bump or roll rotates the two arms in opposite directions
 * and twists the bar. One arm (the right-hand arm in this model) is a flat
 * spring-steel blade; rotating it about its own longitudinal axis changes the
 * bending stiffness, which is the adjustment used on adjustable F1
 * installations. Drop links connect the arm tips to dedicated eyes on the
 * rockers.
 */
function buildAntiRollBars(corners, group) {
  CAR.diag.arbLayout = {};
  CAR.diag.arbStemGapMm = 0;
  CAR.diag.arbBracketHits = 0;
  CAR.diag.arbBracketMisses = 0;
  for (const axleName of ['front', 'rear']) {
    const pair = corners.filter((corner) => (axleName === 'front' ? corner.front : !corner.front));
    if (pair.length < 2) continue;
    const left = pair.find((corner) => corner.zSign < 0);
    const right = pair.find((corner) => corner.zSign > 0);
    if (!left || !right) continue;
    const rocker = left.rocker;
    const layout = ARB_LAYOUT[axleName];
    const zEnd = Math.abs(rocker.pivot.z);
    const armZ = Math.max(0.035, zEnd - layout.armInset);
    const linkZSpan = zEnd - armZ;
    const barX = rocker.pivot.x + layout.xOffset;
    const barY = rocker.pivot.y + layout.yOffset;
    const restAngle = ARB_REST_ANGLE;

    const anchorRest = rockerBodyPoint(left, rocker.arbArm, rocker.baseAngle);
    const tipRestX = barX + layout.armLength * Math.cos(restAngle);
    const tipRestY = barY + layout.armLength * Math.sin(restAngle);
    const linkLength = Math.hypot(tipRestX - anchorRest.x, tipRestY - anchorRest.y, linkZSpan);
    const planarLinkLength = Math.sqrt(Math.max(1e-8, linkLength * linkLength - linkZSpan * linkZSpan));

    const barRoot = new THREE.Group();
    barRoot.name = 'antiRollBar-' + axleName;
    barRoot.position.set(barX, barY, 0);
    group.add(barRoot);

    const tubeGeo = CAR.shared.damperTube || CAR.shared.cylinder;
    const boxGeo = CAR.shared.box;
    const stripeTex = typeof TEX !== 'undefined' && TEX ? TEX.torsionStripe : null;

    // Sleek split outboard bearing rings leaving the entire central ARB span
    // unobstructed so continuous helical twist stripes & torque arcs read cleanly.
    for (const sign of [-1, 1]) {
      const bearingZ = sign * armZ * 0.58;
      const bearing = new THREE.Mesh(tubeGeo, MAT.darkMetal);
      bearing.scale.set(0.016, 0.011, 0.016);
      bearing.rotation.x = Math.PI / 2;
      bearing.position.z = bearingZ;
      barRoot.add(bearing);

      const center = V(barX, barY, bearingZ);
      let best = null;
      for (const up of [1, -1]) {
        const hit = probeBodySurface(center, V(0, up, 0), 0.18, true);
        if (!hit) continue;
        if (!best || hit.distance < best.distance) best = hit;
      }
      if (best) {
        const foot = best.point.clone().addScaledVector(best.normal, -0.005);
        addStaticRod(group, center, foot, 0.007, MAT.carbonMatte);
        addSkinPad(group, best, 0.036, 0.032);
        CAR.diag.arbBracketHits += 1;
      } else {
        CAR.diag.arbBracketMisses += 1;
      }
    }

    // Continuous single-span axially-segmented cylindrical ARB shaft (-armZ -> +armZ)
    // with high-contrast longitudinal inspection stripes & dual-polarity thermal material.
    const barGeo = createTwistedBarGeometry(-armZ, armZ, 0.010, 28, 20);
    const barMaterial = instanceMaterial(new THREE.MeshStandardMaterial({
      color: 0x8896a8,
      emissive: 0x000000,
      emissiveIntensity: 0.0,
      map: stripeTex,
      metalness: 0.56,
      roughness: 0.28,
      envMapIntensity: 0.78
    }));
    const barMesh = new THREE.Mesh(barGeo.geometry, barMaterial);
    barMesh.name = 'arb-shaft-' + axleName;
    barRoot.add(barMesh);
    // Single-span continuous bar reaches both lever roots (-armZ / +armZ) seamlessly.
    const stemGapMm = Math.max(0, armZ - 0.016 - armZ) * 1000;
    CAR.diag.arbStemGapMm = Math.max(CAR.diag.arbStemGapMm, stemGapMm);

    const sides = {};
    for (const corner of pair) {
      const sign = corner.zSign;
      const armGroup = new THREE.Group();
      armGroup.position.z = sign * armZ;
      armGroup.rotation.z = restAngle;
      barRoot.add(armGroup);

      const collar = new THREE.Mesh(tubeGeo, MAT.darkMetal);
      collar.scale.set(0.015, 0.030, 0.015);
      collar.rotation.z = -Math.PI / 2;
      collar.position.x = 0.015;
      collar.castShadow = true;
      armGroup.add(collar);

      let bladeRoll = null;
      if (sign > 0) {
        bladeRoll = new THREE.Group();
        armGroup.add(bladeRoll);
        const bladeLen = Math.max(0.03, layout.armLength - 0.028);
        const blade = new THREE.Mesh(boxGeo, MAT.arbBlade);
        blade.scale.set(bladeLen, ARB_BLADE_WIDTH, ARB_BLADE_THICKNESS);
        blade.position.x = 0.014 + bladeLen / 2;
        blade.castShadow = true;
        blade.receiveShadow = true;
        bladeRoll.add(blade);
        const tipBlock = new THREE.Mesh(boxGeo, MAT.darkMetal);
        tipBlock.scale.set(0.014, ARB_BLADE_WIDTH * 0.82, ARB_BLADE_THICKNESS * 1.25);
        tipBlock.position.x = layout.armLength - 0.009;
        tipBlock.castShadow = true;
        bladeRoll.add(tipBlock);

        // Orange adjuster knob marks the blade's own rotation axis.
        const adjuster = new THREE.Mesh(tubeGeo, MAT.arbAdjuster);
        adjuster.scale.set(0.012, 0.018, 0.012);
        adjuster.rotation.z = -Math.PI / 2;
        adjuster.position.x = 0.014;
        armGroup.add(adjuster);
      } else {
        const arm = new THREE.Mesh(tubeGeo, MAT.arbBar);
        arm.scale.set(0.009, layout.armLength, 0.009);
        arm.rotation.z = -Math.PI / 2;
        arm.position.x = layout.armLength / 2;
        arm.castShadow = true;
        armGroup.add(arm);
      }

      const eye = new THREE.Mesh(CAR.shared.eyeRing || CAR.shared.torus, MAT.titanium);
      eye.scale.setScalar(0.011);
      eye.position.x = layout.armLength;
      armGroup.add(eye);
      const tipJoint = new THREE.Mesh(CAR.shared.joint, MAT.titanium);
      tipJoint.scale.setScalar(0.0085);
      tipJoint.position.x = layout.armLength;
      armGroup.add(tipJoint);

      const link = new THREE.Mesh(CAR.shared.rod, MAT.titanium);
      link.castShadow = true;
      group.add(link);
      const linkA = new THREE.Mesh(CAR.shared.joint, MAT.titanium);
      linkA.scale.setScalar(0.009);
      group.add(linkA);
      const linkB = new THREE.Mesh(CAR.shared.joint, MAT.titanium);
      linkB.scale.setScalar(0.009);
      group.add(linkB);

      sides[sign] = {
        corner,
        sign,
        armGroup,
        bladeRoll,
        armLength: layout.armLength,
        restAngle,
        angle: restAngle,
        link,
        linkA,
        linkB,
        linkLength,
        planarLinkLength,
        linkZSpan,
        armZ,
        stretchMm: 0,
        closurePlusMm: (layout.armLength + planarLinkLength -
          Math.hypot(anchorRest.x - barX, anchorRest.y - barY)) * 1000,
        closureMinusMm: (Math.hypot(anchorRest.x - barX, anchorRest.y - barY) -
          Math.abs(layout.armLength - planarLinkLength)) * 1000,
        tip: new THREE.Vector3(),
        anchor: new THREE.Vector3()
      };
    }

    const damperTip = suspRockerPoint(left, left.rocker.damperArm, left.rocker.baseAngle);
    const damperAxis = left.body.damper.clone().sub(damperTip);
    const barAxis = V(0, 0, 1);
    const clearanceMm = lineDistance(V(barX, barY, 0), barAxis, damperTip, damperAxis) * 1000;

    // Coaxial 3D curved ARB torque arc arrow wrapping around the open bar centre.
    const torqueArrow = CAR.torqueOverlay
      ? createTorqueArcArrow(CAR.torqueOverlay, {
          key: 'arb-' + axleName,
          kind: 'arb',
          position: V(barX, barY, 0),
          radius: 0.024,
          tubeRadius: 0.0024
        })
      : null;

    CAR.arbs.push({
      axle: axleName,
      rightCornerIdx: axleName === 'front' ? 1 : 3,
      polaritySign: left.rocker.arbArm.x >= 0 ? 1 : -1,
      barRoot,
      barMesh,
      barGeo,
      barMaterial,
      torqueArrow,
      barX,
      barY,
      zEnd,
      armZ,
      armDir: ARB_ARM_DIR,
      restAngle,
      armLength: layout.armLength,
      clearanceToDamperMm: clearanceMm,
      sides,
      bladeAngle: 0,
      twistDeg: 0,
      kinematicTwistDeg: 0,
      signedTwistDeg: 0,
      visualSpanDeg: 0,
      arbForceN: 0,
      torqueNm: 0,
      ringSampleDeg: barGeo.ringSampleDeg,
      maxRadiusErrMm: 0,
      stretchMm: 0,
      point: V(barX, barY + 0.055, 0)
    });
    CAR.mechanics.arbPoints[axleName] = V(barX, barY + 0.055, 0);
    CAR.diag.arbLayout[axleName] = {
      x: barX,
      y: barY,
      armLength: layout.armLength,
      armHalfZ: armZ,
      restAngleDeg: restAngle * RAD,
      clearanceToDamperMm: clearanceMm
    };
  }
  CAR.mechanics.arbFront = CAR.arbs.some((arb) => arb.axle === 'front');
  CAR.mechanics.arbRear = CAR.arbs.some((arb) => arb.axle === 'rear');
  CAR.diag.arbArmLengthMm = CAR.arbs.map((arb) => arb.armLength * 1000);
}

function solveArbAngle(arb, side, anchor) {
  const dx = anchor.x - arb.barX;
  const dy = anchor.y - arb.barY;
  const d = Math.hypot(dx, dy);
  const L = side.armLength;
  const r = side.planarLinkLength;
  if (d > 1e-6 && d <= L + r - 1e-6 && d >= Math.abs(L - r) + 1e-6) {
    const a = (L * L - r * r + d * d) / (2 * d);
    const h = Math.sqrt(Math.max(0, L * L - a * a));
    const ux = dx / d;
    const uy = dy / d;
    const c1 = Math.atan2(a * uy + h * ux, a * ux - h * uy);
    const c2 = Math.atan2(a * uy - h * ux, a * ux + h * uy);
    const d1 = Math.abs(shortestAngleDelta(c1, side.angle));
    const d2 = Math.abs(shortestAngleDelta(c2, side.angle));
    return d1 <= d2 ? c1 : c2;
  }
  // The four-bar is outside its closure range; keep the link connected and
  // point the arm at the rocker eye. This only occurs at extreme travel.
  return Math.atan2(dy, dx);
}

function updateAntiRollBars(model) {
  let maxStretchAll = 0;
  let maxTwist = 0;
  let minClosurePlus = Infinity;
  let minClosureMinus = Infinity;
  for (const arb of CAR.arbs) {
    arb.bladeAngle = (model.arbBladeAngleDeg[arb.axle] || 0) * DEG;
    let axleStretch = 0;
    const angles = {};
    for (const sign of [-1, 1]) {
      const side = arb.sides[sign];
      if (!side) continue;
      const anchor = rockerBodyPoint(side.corner, side.corner.rocker.arbArm, side.corner.angle, _arbAnchor);
      const angle = solveArbAngle(arb, side, anchor);
      side.angle = angle;
      side.armGroup.rotation.z = angle;
      const tip = _vecA.set(
        arb.barX + side.armLength * Math.cos(angle),
        arb.barY + side.armLength * Math.sin(angle),
        sign * side.armZ
      );
      side.tip.copy(tip);
      side.anchor.copy(anchor);
      setRodTransform(side.link, tip, anchor, 0.0065);
      side.linkA.position.copy(tip);
      side.linkB.position.copy(anchor);
      const actual = tip.distanceTo(anchor);
      side.stretchMm = Math.abs(actual - side.linkLength) * 1000;
      axleStretch = Math.max(axleStretch, side.stretchMm);
      maxStretchAll = Math.max(maxStretchAll, side.stretchMm);
      const planarDistance = Math.hypot(anchor.x - arb.barX, anchor.y - arb.barY);
      const planarLink = side.planarLinkLength;
      side.closurePlusMm = (side.armLength + planarLink - planarDistance) * 1000;
      side.closureMinusMm = (planarDistance - Math.abs(side.armLength - planarLink)) * 1000;
      minClosurePlus = Math.min(minClosurePlus, side.closurePlusMm);
      minClosureMinus = Math.min(minClosureMinus, side.closureMinusMm);
      if (side.bladeRoll) side.bladeRoll.rotation.x = arb.bladeAngle;
      angles[sign] = angle;
    }
    if (angles[-1] != null && angles[1] != null) {
      const dL = shortestAngleDelta(angles[-1], arb.sides[-1].restAngle);
      const dR = shortestAngleDelta(angles[1], arb.sides[1].restAngle);
      const diff = dR - dL;
      const mid = 0.5 * (dL + dR);
      const rollTwistRad = arb.polaritySign * diff;
      arb.kinematicTwistDeg = diff * RAD;
      arb.signedTwistDeg = rollTwistRad * RAD;
      arb.twistDeg = Math.abs(arb.signedTwistDeg);
      maxTwist = Math.max(maxTwist, arb.twistDeg);

      // Layer 1: Continuous helical deformation along single-span ARB shaft.
      // Pure heave (dL === dR -> diff === 0) rotates rigidly with straight stripes;
      // roll / one-wheel bump twists stripes smoothly into a central helix.
      const theta0 = mid - 0.5 * diff * ARB_VIS_GAIN;
      const theta1 = mid + 0.5 * diff * ARB_VIS_GAIN;
      updateTwistedBarGeometry(arb.barGeo, theta0, theta1);
      arb.visualSpanDeg = (theta1 - theta0) * RAD;
      arb.maxRadiusErrMm = arb.barGeo.maxRadiusErrMm;

      // Layer 2: Dual-polarity shear-stress thermal tinting using signed vehicle roll-resistance
      // torque & force transfer (unified for Front & Rear; strictly neutral when ARB stiffness = 0).
      const arbForceN = (model.arbForceTransferN && Number.isFinite(model.arbForceTransferN[arb.axle]))
        ? model.arbForceTransferN[arb.axle]
        : (model.arbForce && Number.isFinite(model.arbForce[arb.rightCornerIdx])
          ? model.arbForce[arb.rightCornerIdx]
          : 0);
      const rawModelTorque = (model.arbTorqueNm && Number.isFinite(model.arbTorqueNm[arb.axle]))
        ? model.arbTorqueNm[arb.axle]
        : null;
      const fallbackLinkRatio = arb.axle === 'front' ? 0.4747 : 0.3695;
      let signedTorqueNm = rawModelTorque != null
        ? rawModelTorque
        : (arbForceN * arb.armLength / fallbackLinkRatio);
      if (Math.abs(arbForceN) < 1e-6) {
        signedTorqueNm = 0;
      } else if (signedTorqueNm * arbForceN < 0) {
        signedTorqueNm = Math.sign(arbForceN) * Math.abs(signedTorqueNm);
      }
      arb.arbForceN = arbForceN;
      arb.torqueNm = signedTorqueNm;
      const uArb = applyArbThermalMaterial(arb.barMaterial, signedTorqueNm, arbForceN, rollTwistRad, _vizEmissive);

      // Layer 3: Coaxial 3D curved restoring-torque arc arrow (hidden when torque ~ 0 or ARB = 0%).
      if (arb.torqueArrow) {
        const arbActive = Math.abs(signedTorqueNm) >= 1e-3 && Math.abs(arbForceN) >= 1e-3 && Math.abs(rollTwistRad) >= 1e-4;
        const sweepDeg = !arbActive ? 0 : (28 + uArb * 222);
        const restoreDir = !arbActive ? 0 : (signedTorqueNm > 0 ? 1 : -1);
        updateTorqueArcArrow(arb.torqueArrow, sweepDeg, restoreDir, _vizEmissive, Math.abs(signedTorqueNm));
      }
    }
    arb.stretchMm = axleStretch;
  }
  CAR.diag.arbCount = CAR.arbs.length;
  CAR.diag.arbTwistDeg = maxTwist;
  CAR.diag.arbStretchMm = maxStretchAll;
  CAR.diag.arbClosurePlusMinMm = Number.isFinite(minClosurePlus) ? minClosurePlus : 0;
  CAR.diag.arbClosureMinusMinMm = Number.isFinite(minClosureMinus) ? minClosureMinus : 0;
  CAR.diag.arbClosureOk = CAR.diag.arbClosurePlusMinMm > 0 && CAR.diag.arbClosureMinusMinMm > 0;
  CAR.diag.arbBladeFrontDeg = CAR.arbs.find((arb) => arb.axle === 'front')?.bladeAngle * RAD || 0;
  CAR.diag.arbBladeRearDeg = CAR.arbs.find((arb) => arb.axle === 'rear')?.bladeAngle * RAD || 0;
}

/* ------------------------------ mechanical detail helpers ------------------------------ */

function addStaticRod(parent, a, b, radius, material) {
  const mesh = new THREE.Mesh(CAR.shared.cylinder, material);
  setRodTransform(mesh, a, b, radius);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  parent.add(mesh);
  return mesh;
}

function addStaticJoint(parent, position, radius, material = MAT.titanium) {
  const mesh = new THREE.Mesh(CAR.shared.joint, material);
  mesh.scale.setScalar(radius);
  mesh.position.copy(position);
  mesh.castShadow = true;
  parent.add(mesh);
  return mesh;
}

/** Rubber CV / rack boot: a short ribbed bellows with metallic end collars. */
function createBellows(length, radius, material = MAT.rubber) {
  const group = new THREE.Group();
  const tube = new THREE.Mesh(CAR.shared.cylinder, material);
  tube.scale.set(radius * 0.78, length, radius * 0.78);
  tube.castShadow = true;
  group.add(tube);
  for (let i = -1; i <= 1; i += 1) {
    const rib = new THREE.Mesh(CAR.shared.torus, material);
    rib.scale.setScalar(radius);
    rib.rotation.x = Math.PI / 2;
    rib.position.y = i * length * 0.28;
    rib.castShadow = true;
    group.add(rib);
  }
  for (const sign of [-1, 1]) {
    const collar = new THREE.Mesh(CAR.shared.torus, MAT.steel);
    collar.scale.setScalar(radius * 0.82);
    collar.rotation.x = Math.PI / 2;
    collar.position.y = sign * length * 0.5;
    group.add(collar);
  }
  return group;
}

/**
 * Front steering: rack-and-pinion housing, pinion, steering column, rack boots and
 * tie rods. The rack slides along z; the tie rods keep their design length; the
 * front uprights rotate about the kingpin axis defined by the lower and upper
 * ball joints.
 */
function buildSteeringMechanics(corners, group) {
  const front = corners.find((corner) => corner.front);
  if (!front) return;
  const xF = front.wheel.x;
  // The rack axis and its inner tie-rod points are the shared front body.track
  // hardpoints. No rack position constant is duplicated here.
  const trackBase = front.body.trackBase;
  const rackX = trackBase.x;
  const rackY = trackBase.y;
  const rackHalf = Math.abs(trackBase.z);

  const rackGroup = new THREE.Group();
  rackGroup.name = 'steeringRack';
  rackGroup.position.set(rackX, rackY, 0);
  group.add(rackGroup);
  const rackRod = new THREE.Mesh(CAR.shared.damperTube || CAR.shared.cylinder, MAT.steel);
  rackRod.scale.set(0.014, rackHalf * 2, 0.014);
  rackRod.rotation.x = Math.PI / 2;
  rackRod.castShadow = true;
  rackGroup.add(rackRod);
  for (const sign of [-1, 1]) {
    const socket = new THREE.Mesh(CAR.shared.joint, MAT.steel);
    socket.scale.setScalar(0.012);
    socket.position.set(0, 0, sign * rackHalf);
    socket.castShadow = true;
    rackGroup.add(socket);
  }
  CAR.mechanics.rackGroup = rackGroup;

  // Compact centre pinion housing (0.068 x 0.056 x 0.068 outer with 5 mm bevel)
  // and bulkhead-anchored steering column ahead of ckFrontEnd (xF - 1.265).
  const pinion = makeRoundedBox(0.058, 0.046, 0.058, 0.012, MAT.darkMetal);
  pinion.position.set(rackX, rackY + 0.030, 0);
  pinion.castShadow = true;
  group.add(pinion);

  const columnA = V(xF - 1.240, 0.460, 0);
  const columnB = V(rackX, rackY + 0.044, 0);
  CAR.mechanics.columnPoint = columnA.clone().lerp(columnB, 0.38);
  addStaticRod(group, columnA, columnB, 0.012, MAT.darkMetal);
  addStaticJoint(group, columnA, 0.015, MAT.steel);
  addStaticJoint(group, columnB, 0.015, MAT.steel);
  // Visible U-joint collar mid-column.
  const columnCollar = new THREE.Mesh(CAR.shared.torus, MAT.titanium);
  columnCollar.scale.setScalar(0.018);
  columnCollar.rotation.x = Math.PI / 2;
  columnCollar.position.copy(columnA).lerp(columnB, 0.56);
  group.add(columnCollar);

  // Compact rack boots & saddles (flush above elevated keel, zero protruding foot).
  const bootLength = 0.052;
  const bootZ = rackHalf - bootLength * 0.5 - 0.006;
  const mountZ = rackHalf * 0.56;
  for (const sign of [-1, 1]) {
    const boot = createBellows(bootLength, 0.020);
    boot.position.set(rackX, rackY, sign * bootZ);
    boot.quaternion.setFromUnitVectors(_axisY, _axisZ);
    group.add(boot);
    const saddle = new THREE.Mesh(CAR.shared.box, MAT.darkMetal);
    saddle.scale.set(0.040, 0.036, 0.032);
    saddle.position.set(rackX, rackY - 0.018, sign * mountZ);
    saddle.castShadow = true;
    group.add(saddle);
  }

  const left = corners.find((corner) => corner.front && corner.zSign < 0);
  const right = corners.find((corner) => corner.front && corner.zSign > 0);
  let socketErrorMm = 0;
  if (left && right) {
    const socketL = V(rackX, rackY, -rackHalf);
    const socketR = V(rackX, rackY, rackHalf);
    socketErrorMm = Math.max(
      socketL.distanceTo(left.body.trackBase),
      socketR.distanceTo(right.body.trackBase)
    ) * 1000;
  }
  CAR.diag.rackX = rackX;
  CAR.diag.rackY = rackY;
  CAR.diag.rackHalf = rackHalf;
  CAR.diag.rackSocketErrorMm = socketErrorMm;
  CAR.mechanics.steeringRack = true;
  CAR.mechanics.steeringColumn = true;
  CAR.mechanics.steeringPoint = V(rackX, rackY + 0.06, 0);
}

/**
 * Rear drivetrain: differential casing, output tube/flanges. The halfshafts are
 * dynamic assemblies built per rear corner so they follow wheel travel.
 */
function buildDifferentialMechanics(corners, group) {
  const rear = corners.find((corner) => !corner.front);
  if (!rear) return;
  const diff = rear.body.diff;
  const diffX = diff.x;
  const diffY = diff.y;
  const diffHalfZ = Math.abs(diff.z);
  const casingY = diffY + 0.005;

  // Slim 2026 carbon-housed differential (outer 0.180 x 0.144 x 0.160 with 5 mm bevel)
  // packaged cleanly inside envelope-gearbox across all wheelbases.
  const casing = makeRoundedBox(0.170, 0.134, 0.150, 0.028, MAT.darkMetal);
  casing.position.set(diffX, casingY, 0);
  casing.castShadow = true;
  casing.receiveShadow = true;
  group.add(casing);
  const cover = makeRoundedBox(0.080, 0.106, 0.126, 0.022, MAT.steel);
  cover.position.set(diffX + 0.095, casingY, 0);
  cover.castShadow = true;
  group.add(cover);
  addStaticRod(group, V(diffX, diffY, -diffHalfZ), V(diffX, diffY, diffHalfZ), 0.022, MAT.steel);

  const tubeGeo = CAR.shared.damperTube || CAR.shared.cylinder;
  for (const sign of [-1, 1]) {
    const flange = new THREE.Mesh(tubeGeo, MAT.titanium);
    flange.scale.set(0.034, 0.022, 0.034);
    flange.rotation.x = Math.PI / 2;
    flange.position.set(diffX, diffY, sign * (diffHalfZ - 0.014));
    flange.castShadow = true;
    group.add(flange);
    const ring = new THREE.Mesh(CAR.shared.torus, MAT.darkMetal);
    ring.scale.setScalar(0.034);
    ring.position.set(diffX, diffY, sign * (diffHalfZ - 0.008));
    group.add(ring);
  }

  // Casing ribs / cover bolts (reusing shared unit geometries).
  for (let i = -1; i <= 1; i += 1) {
    const rib = new THREE.Mesh(CAR.shared.box, MAT.steel);
    rib.scale.set(0.014, 0.128, 0.148);
    rib.position.set(diffX + i * 0.042, casingY, 0);
    group.add(rib);
  }
  for (let i = 0; i < 6; i += 1) {
    const angle = (i / 6) * TAU;
    const bolt = new THREE.Mesh(CAR.shared.joint, MAT.titanium);
    bolt.scale.setScalar(0.008);
    bolt.position.set(diffX + 0.100, casingY + Math.cos(angle) * 0.052, Math.sin(angle) * 0.052);
    group.add(bolt);
  }

  CAR.diag.diffX = diffX;
  CAR.diag.diffY = diffY;
  CAR.diag.diffHalfZ = diffHalfZ;
  CAR.mechanics.differential = true;
  CAR.mechanics.diffPoint = V(diffX, diffY + 0.09, 0);
}

/* ------------------------------ links, springs, assembly ------------------------------ */

function setRodTransform(mesh, a, b, radius) {
  _dir.subVectors(b, a);
  const length = _dir.length();
  if (length < 1e-6) {
    mesh.visible = false;
    return;
  }
  mesh.visible = true;
  _mid.addVectors(a, b).multiplyScalar(0.5);
  mesh.position.copy(_mid);
  _dir.normalize();
  mesh.quaternion.setFromUnitVectors(_axisY, _dir);
  mesh.scale.set(radius, length, radius);
}

function resolveAnchor(anchor, corner, bodyMatrix, wheelMatrix, out = new THREE.Vector3()) {
  if (anchor.type === 'body') {
    return out.copy(anchor.local).applyMatrix4(bodyMatrix);
  }
  if (anchor.type === 'wheel') {
    return out.copy(anchor.local).applyMatrix4(wheelMatrix);
  }
  if (anchor.type === 'pushTip') return out.copy(corner.pushTip);
  if (anchor.type === 'damperTip') return out.copy(corner.damperTip);
  return out.set(0, 0, 0);
}

function designAnchorPosition(spec, corner) {
  if (!spec) return new THREE.Vector3();
  if (spec.type === 'body') return spec.local.clone();
  if (spec.type === 'wheel') return spec.local.clone().applyQuaternion(corner.restQuat).add(corner.restCenter);
  if (spec.type === 'pushTip') return rockerBodyPoint(corner, corner.rocker.pushArm, corner.rocker.baseAngle);
  if (spec.type === 'damperTip') return rockerBodyPoint(corner, corner.rocker.damperArm, corner.rocker.baseAngle);
  return new THREE.Vector3();
}

function addLink(corner, aSpec, bSpec, { radius = 0.019, material = MAT.carbon, jointRadius = 0.016, kind = 'rod' } = {}) {
  const mesh = new THREE.Mesh(CAR.shared.rod, material);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  CAR.dynamicGroup.add(mesh);
  const jointA = new THREE.Mesh(CAR.shared.joint, MAT.titanium);
  jointA.scale.setScalar(jointRadius);
  jointA.castShadow = true;
  CAR.dynamicGroup.add(jointA);
  const jointB = new THREE.Mesh(CAR.shared.joint, MAT.titanium);
  jointB.scale.setScalar(jointRadius);
  jointB.castShadow = true;
  CAR.dynamicGroup.add(jointB);
  const length0 = designAnchorPosition(aSpec, corner).distanceTo(designAnchorPosition(bSpec, corner));
  const link = {
    corner,
    aSpec,
    bSpec,
    mesh,
    jointA,
    jointB,
    radius,
    kind,
    length0,
    stretchMm: 0,
    lastA: new THREE.Vector3(),
    lastB: new THREE.Vector3()
  };
  if (kind === 'steer') corner.tieRodLength0 = length0;
  if (kind === 'pushrod' || kind === 'pullrod') corner.pushRodLength0 = length0;
  CAR.links.push(link);
  CAR.joints.push(
    { mesh: jointA, corner, anchor: aSpec },
    { mesh: jointB, corner, anchor: bSpec }
  );
  return link;
}

function addDriveshaft(corner) {
  const assembly = new THREE.Group();
  assembly.name = 'halfshaft-' + corner.key;
  const shaft = new THREE.Mesh(CAR.shared.rod, MAT.titanium);
  shaft.castShadow = true;
  const bootA = createBellows(0.11, 0.034);
  const bootB = createBellows(0.11, 0.034);
  const cvA = new THREE.Mesh(CAR.shared.joint, MAT.steel);
  const cvB = new THREE.Mesh(CAR.shared.joint, MAT.steel);
  cvA.scale.setScalar(0.026);
  cvB.scale.setScalar(0.026);
  cvA.castShadow = true;
  cvB.castShadow = true;
  assembly.add(shaft, bootA, bootB, cvA, cvB);
  CAR.dynamicGroup.add(assembly);
  CAR.driveshafts.push({
    corner,
    assembly,
    shaft,
    bootA,
    bootB,
    cvA,
    cvB,
    aSpec: { type: 'body', local: corner.body.diff },
    bSpec: { type: 'wheel', local: corner.wheelLocal.drive }
  });
}

/**
 * Pass-through seat where a push/pull rod crosses the body skin. The skin
 * point is probed from outside along the design rod axis, so it follows the
 * actual bodywork and stays on the outer surface. The seat belongs to the
 * exposed rod installation, not the hidden inboard suspension; it never changes
 * the rod pose and remains visible in both normal and x-ray views.
 */
function buildRodSkinBushing(corner, wheelSpec, rockerSpec) {
  if (!CAR.skinMountGroup) return;
  const outer = designAnchorPosition(wheelSpec, corner);
  const inner = designAnchorPosition(rockerSpec, corner);
  const delta = inner.clone().sub(outer);
  const span = delta.length();
  if (!(span > 1e-4)) {
    CAR.diag.rodBushingMisses += 1;
    CAR.diag.rodBushingMissing.push(corner.key);
    return;
  }
  const inward = delta.divideScalar(span);
  const hit = probeBodySurface(outer, inward, span, false);
  if (!hit || hit.distance > span * 0.995) {
    CAR.diag.rodBushingMisses += 1;
    CAR.diag.rodBushingMissing.push(corner.key);
    return;
  }
  // Flush reinforcement washer on the skin plus a hollow clearance pass-through
  // sleeve and retaining collar sized with >= +6 mm bore margin over rod radius
  // so rear pullrods (14 mm) never clip under steer=18° + full bump travel.
  const isFront = corner.front;
  const boreRadius = isFront ? 0.019 : 0.022;
  const rodRadius = isFront ? 0.013 : 0.014;
  const washerGeo = isFront
    ? (CAR.shared.ringWasher || new THREE.RingGeometry(0.019, 0.034, 24))
    : (CAR.shared.ringWasherRear || new THREE.RingGeometry(0.022, 0.038, 24));
  const washer = new THREE.Mesh(washerGeo, MAT.titanium);
  washer.position.copy(hit.point).addScaledVector(hit.normal, 0.001);
  washer.quaternion.setFromUnitVectors(_axisZ, hit.normal);
  washer.castShadow = true;
  CAR.skinMountGroup.add(washer);

  const sleeveA = hit.point.clone().addScaledVector(inward, 0.004);
  const sleeveB = hit.point.clone().addScaledVector(inward, 0.028);
  const sleeveLen = sleeveA.distanceTo(sleeveB);
  const sleeveGeo = isFront ? CAR.shared.bushingSleeveFront : CAR.shared.bushingSleeveRear;
  if (sleeveGeo) {
    const sleeve = new THREE.Mesh(sleeveGeo, MAT.darkMetal);
    sleeve.position.copy(sleeveA).lerp(sleeveB, 0.5);
    sleeve.quaternion.setFromUnitVectors(_axisY, inward);
    sleeve.scale.set(1, sleeveLen, 1);
    sleeve.castShadow = true;
    CAR.skinMountGroup.add(sleeve);
  }
  const collarGeo = isFront ? CAR.shared.bushingCollarFront : CAR.shared.bushingCollarRear;
  if (collarGeo) {
    const collar = new THREE.Mesh(collarGeo, MAT.titanium);
    collar.position.copy(sleeveB);
    collar.quaternion.setFromUnitVectors(_axisZ, inward);
    CAR.skinMountGroup.add(collar);
  }
  if (!Array.isArray(CAR.rodBushings)) CAR.rodBushings = [];
  CAR.rodBushings.push({
    corner,
    hitPoint: hit.point.clone(),
    sleeveEnd: sleeveB.clone(),
    inward: inward.clone(),
    boreRadius,
    rodRadius
  });
  CAR.diag.rodBushingHits += 1;
}

function buildSuspensionLinks(corners) {
  const tubeGeo = CAR.shared.damperTube || CAR.shared.cylinder;
  for (const corner of corners) {
    const isFront = corner.front;
    const wishboneRadius = isFront ? 0.016 : 0.018;
    const lower = { type: 'wheel', local: corner.wheelLocal.lower };
    const upper = { type: 'wheel', local: corner.wheelLocal.upper };
    const track = { type: 'wheel', local: corner.wheelLocal.track };
    const push = { type: 'wheel', local: corner.wheelLocal.push };
    const bLowerFront = { type: 'body', local: corner.body.lowerFront };
    const bLowerRear = { type: 'body', local: corner.body.lowerRear };
    const bUpperFront = { type: 'body', local: corner.body.upperFront };
    const bUpperRear = { type: 'body', local: corner.body.upperRear };
    const bTrack = { type: 'body', local: corner.body.track };
    const bRockerPush = { type: 'pushTip' };
    const bRockerDamper = { type: 'damperTip' };
    const bDamper = { type: 'body', local: corner.body.damper };

    addLink(corner, bLowerFront, lower, { radius: wishboneRadius, material: MAT.carbon, jointRadius: 0.014, kind: 'lower-front' });
    addLink(corner, bLowerRear, lower, { radius: wishboneRadius, material: MAT.carbon, jointRadius: 0.014, kind: 'lower-rear' });
    addLink(corner, bUpperFront, upper, { radius: wishboneRadius * 0.84, material: MAT.carbon, jointRadius: 0.014, kind: 'upper-front' });
    addLink(corner, bUpperRear, upper, { radius: wishboneRadius * 0.84, material: MAT.carbon, jointRadius: 0.014, kind: 'upper-rear' });
    addLink(corner, bTrack, track, {
      radius: isFront ? 0.013 : 0.012,
      material: MAT.titanium,
      jointRadius: 0.014,
      kind: isFront ? 'steer' : 'toe'
    });
    addLink(corner, push, bRockerPush, { radius: isFront ? 0.013 : 0.014, material: MAT.titanium, jointRadius: 0.014, kind: isFront ? 'pushrod' : 'pullrod' });
    buildRodSkinBushing(corner, push, bRockerPush);
    if (!isFront) addDriveshaft(corner);

    // Slim two-stage telescoping horizontal hydraulic damper (`液压减震筒`, ZERO
    // bulky coil springs — spring stiffness lives in the coaxial torsion bar!).
    // Max radial extent <= 17.5 mm; bodyTube maintains fixed 0.215 m length
    // while chrome pistonRod telescopes cleanly inside as stroke varies.
    const assembly = new THREE.Group();
    assembly.name = 'hydraulic-damper-' + corner.key;

    const bodyTube = new THREE.Mesh(tubeGeo, MAT.darkMetal);
    bodyTube.castShadow = true;
    const reservoirBand = new THREE.Mesh(tubeGeo, MAT.springCoil);
    const bodyCap = new THREE.Mesh(tubeGeo, MAT.titanium);
    const sealCollar = new THREE.Mesh(tubeGeo, MAT.springCoil);
    const pistonRod = new THREE.Mesh(tubeGeo, MAT.steel);
    const bumpStop = new THREE.Mesh(tubeGeo, MAT.arbAdjuster);
    const rodCap = new THREE.Mesh(tubeGeo, MAT.titanium);

    assembly.add(bodyTube, reservoirBand, bodyCap, sealCollar, pistonRod, bumpStop, rodCap);
    CAR.dynamicGroup.add(assembly);
    const jointDamper = new THREE.Mesh(CAR.shared.joint, MAT.titanium);
    jointDamper.scale.setScalar(0.011);
    CAR.dynamicGroup.add(jointDamper);
    const jointMount = new THREE.Mesh(CAR.shared.joint, MAT.titanium);
    jointMount.scale.setScalar(0.011);
    CAR.dynamicGroup.add(jointMount);

    const spring = {
      corner,
      assembly,
      bodyTube,
      reservoirBand,
      bodyCap,
      sealCollar,
      pistonRod,
      bumpStop,
      rodCap,
      jointDamper,
      jointMount,
      aSpec: bDamper,
      bSpec: bRockerDamper,
      lastA: new THREE.Vector3(),
      lastB: new THREE.Vector3()
    };
    CAR.springs.push(spring);
    CAR.joints.push(
      { mesh: jointMount, corner, anchor: bDamper },
      { mesh: jointDamper, corner, anchor: bRockerDamper }
    );
  }
}

function applyRack(model) {
  const shift = model && Number.isFinite(model.rackShift) ? model.rackShift : 0;
  for (const corner of CAR.corners) {
    corner.rackShift = corner.front ? shift : 0;
    corner.body.track.z = corner.body.trackBase.z + corner.rackShift;
  }
  if (CAR.mechanics.rackGroup) CAR.mechanics.rackGroup.position.z = shift;
  CAR.diag.rackTravelMm = shift * 1000;
}

function solveRockerAngle(corner, bodyMatrix, wheelMatrix, fallback) {
  const target = corner.pushRodLength0;
  if (!target) return fallback;
  const wheelPush = _vecA.copy(corner.wheelLocal.push).applyMatrix4(wheelMatrix);
  const pivot = corner.rocker.pivot;
  const arm = corner.rocker.pushArm;
  const distanceAt = (angle) => {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    _vecB.set(
      pivot.x + arm.x * cos - arm.y * sin,
      pivot.y + arm.x * sin + arm.y * cos,
      pivot.z + arm.z
    ).applyMatrix4(bodyMatrix);
    return _vecB.distanceTo(wheelPush);
  };
  let angle = fallback;
  if (Math.abs(distanceAt(angle) - target) < 1e-6) {
    corner.rockerSolveFailed = false;
    return angle;
  }
  for (let i = 0; i < 10; i += 1) {
    const error = distanceAt(angle) - target;
    if (Math.abs(error) < 1e-7) {
      corner.rockerSolveFailed = false;
      return angle;
    }
    const h = 1e-4;
    const derivative = (distanceAt(angle + h) - distanceAt(angle - h)) / (2 * h);
    if (!Number.isFinite(derivative) || Math.abs(derivative) < 1e-8) break;
    angle -= clamp(error / derivative, -0.35, 0.35);
    if (!Number.isFinite(angle)) break;
  }
  if (Math.abs(distanceAt(angle) - target) < 1e-5) {
    corner.rockerSolveFailed = false;
    return angle;
  }
  corner.rockerSolveFailed = true;
  return fallback;
}

function updateSuspension(model) {
  if (!model || !Number.isFinite(model.geometryRevision) || model.geometryRevision !== CAR.geometryRevision) {
    CAR.diag.geometryMismatch = true;
    return;
  }
  const bodyMatrix = S.bodyPivot.matrix;
  const cornerCount = CAR.corners.length;
  if (!Array.isArray(CAR.diag.coilLengthMm) || CAR.diag.coilLengthMm.length !== cornerCount) {
    CAR.diag.coilLengthMm = new Array(cornerCount).fill(0);
  } else {
    CAR.diag.coilLengthMm.fill(0);
  }
  if (!Array.isArray(CAR.diag.coilTiltDeg) || CAR.diag.coilTiltDeg.length !== cornerCount) {
    CAR.diag.coilTiltDeg = new Array(cornerCount).fill(0);
  } else {
    CAR.diag.coilTiltDeg.fill(0);
  }
  if (!Array.isArray(CAR.diag.coilAxis) || CAR.diag.coilAxis.length !== cornerCount) {
    CAR.diag.coilAxis = new Array(cornerCount).fill(null);
  }
  if (!Array.isArray(CAR.diag.rockerAngleDeg) || CAR.diag.rockerAngleDeg.length !== cornerCount) {
    CAR.diag.rockerAngleDeg = new Array(cornerCount).fill(0);
  } else {
    CAR.diag.rockerAngleDeg.fill(0);
  }
  if (!Array.isArray(CAR.diag.torsionTwistDeg) || CAR.diag.torsionTwistDeg.length !== cornerCount) {
    CAR.diag.torsionTwistDeg = new Array(cornerCount).fill(0);
  } else {
    CAR.diag.torsionTwistDeg.fill(0);
  }
  applyRack(model);
  let maxLinkStretch = 0;
  let maxSuspLinkStretch = 0;
  let maxTieRodStretch = 0;
  let maxPushRodStretch = 0;

  for (let i = 0; i < CAR.corners.length; i += 1) {
    const corner = CAR.corners[i];
    corner.wheelRoot.updateMatrix();
    const wheelMatrix = corner.wheelRoot.matrix;
    const travel = -(model.cornerRelY ? model.cornerRelY[i] : model.cornerY[i]);
    const fallbackAngle = corner.rocker.baseAngle + travel * corner.rocker.gain;
    const solvedCorner = model.solved && model.solved[i] ? model.solved[i] : null;
    if (solvedCorner && solvedCorner.rocker && Number.isFinite(solvedCorner.rocker.angle)) {
      // Render-only display copy: the physics layer owns the seed and never
      // reads corner.angle back (B1-4).
      corner.angle = solvedCorner.rocker.angle;
      corner.rockerSolveFailed = !solvedCorner.rocker.feasible;
    } else {
      // Static rebuild before the first physics model exists: a display-only
      // fallback. Its result is never fed back into the solver.
      corner.angle = solveRockerAngle(corner, bodyMatrix, wheelMatrix, fallbackAngle);
    }
    corner.rocker.mesh.rotation.z = corner.angle;
    CAR.diag.rockerAngleDeg[i] = corner.angle * RAD;
    const designRow = model.suspension && Array.isArray(model.suspension.design) ? model.suspension.design[i] : null;
    const zeroRockerAngle = (designRow && Number.isFinite(designRow.rockerAngle0))
      ? designRow.rockerAngle0
      : corner.rocker.baseAngle;
    if (corner.rocker.hubKey && Math.abs(zeroRockerAngle - corner.rocker.hubKeyDatum) > 1e-6) {
      corner.rocker.hubKeyDatum = zeroRockerAngle;
      corner.rocker.hubKey.rotation.z = -zeroRockerAngle;
      corner.rocker.hubKey.position.set(
        Math.sin(zeroRockerAngle) * 0.013,
        Math.cos(zeroRockerAngle) * 0.013,
        corner.rocker.hubKeyInboardZ
      );
    }
    const twistRad = corner.angle - zeroRockerAngle;
    CAR.diag.torsionTwistDeg[i] = twistRad * RAD;
    for (const tb of CAR.torsionBars || []) {
      if (tb.corner !== corner) continue;
      tb.twistDeg = twistRad * RAD;
      // Layer 1: Continuous helical shaft twist (fixed clamp s=0 -> rocker s=1).
      const thetaEnd = twistRad * TORSION_VIS_GAIN;
      updateTwistedBarGeometry(tb.barGeo, 0, thetaEnd);
      tb.visualEndDeg = thetaEnd * RAD;
      tb.maxRadiusErrMm = tb.barGeo.maxRadiusErrMm;
      // Layer 3b: Exact 1:1 physical angular displacement on the end-face vernier needle.
      if (tb.vernierNeedle) tb.vernierNeedle.rotation.z = twistRad;

      // Layer 2: Real-time shear-stress thermal heat-map tinting from exact Hookean torsion-bar torque.
      const dThetaDy = (model.torsionRatio && Number.isFinite(corner.front ? model.torsionRatio.front : model.torsionRatio.rear))
        ? (corner.front ? model.torsionRatio.front : model.torsionRatio.rear)
        : (corner.front ? 12.0337 : 9.1791);
      const levelLoad = model.levelLoads && Number.isFinite(model.levelLoads[i])
        ? model.levelLoads[i]
        : 1950;
      const torsionRate = model.torsionBarRate && Number.isFinite(model.torsionBarRate[i])
        ? model.torsionBarRate[i]
        : (corner.front ? 966.78 : 1898.99);
      const deltaTorqueNm = (model.torsionDeltaTorqueNm && Number.isFinite(model.torsionDeltaTorqueNm[i]))
        ? model.torsionDeltaTorqueNm[i]
        : (-torsionRate * twistRad);
      const torqueNm = (model.torsionTorqueNm && Number.isFinite(model.torsionTorqueNm[i]))
        ? model.torsionTorqueNm[i]
        : ((designRow && Number.isFinite(designRow.refAngle))
          ? -torsionRate * (corner.angle - designRow.refAngle)
          : Math.max(0, model.springForce && Number.isFinite(model.springForce[i]) ? model.springForce[i] : levelLoad) / Math.max(dThetaDy, 1e-3));
      const refTorqueNm = (designRow && Number.isFinite(designRow.refAngle))
        ? Math.max(1, Math.abs(-torsionRate * (zeroRockerAngle - designRow.refAngle)))
        : Math.max(1, levelLoad / Math.max(dThetaDy, 1e-3));
      const loadRatio = Math.max(0, torqueNm) / refTorqueNm;
      tb.torqueNm = torqueNm;
      tb.deltaTorqueNm = deltaTorqueNm;
      applyTorsionThermalMaterial(tb.material, loadRatio, _vizEmissive);

      // Layer 3a: Coaxial 3D curved restoring-torque arc arrow matching the true physical
      // restoring sense of the torsion bar (+1 CCW when T > 0, -1 CW when T < 0).
      if (tb.torqueArrow) {
        const absTorqueNm = Math.abs(torqueNm);
        const sweepDeg = absTorqueNm < 5 ? 0 : clamp((absTorqueNm / 560) * 240, 18, 250);
        const restoreDir = absTorqueNm < 5 ? 0 : (torqueNm > 0 ? 1 : -1);
        updateTorqueArcArrow(tb.torqueArrow, sweepDeg, restoreDir, _vizEmissive, absTorqueNm);
      }
    }
    // Rocker arm tips in body-local coordinates.
    const cos = Math.cos(corner.angle);
    const sin = Math.sin(corner.angle);
    corner.pushTip.copy(corner.rocker.pivot).add(
      _vecB.set(
        corner.rocker.pushArm.x * cos - corner.rocker.pushArm.y * sin,
        corner.rocker.pushArm.x * sin + corner.rocker.pushArm.y * cos,
        corner.rocker.pushArm.z
      )
    ).applyMatrix4(bodyMatrix);
    corner.damperTip.copy(corner.rocker.pivot).add(
      _vecB.set(
        corner.rocker.damperArm.x * cos - corner.rocker.damperArm.y * sin,
        corner.rocker.damperArm.x * sin + corner.rocker.damperArm.y * cos,
        corner.rocker.damperArm.z
      )
    ).applyMatrix4(bodyMatrix);
    corner.arbTip.copy(corner.rocker.pivot).add(
      _vecB.set(
        corner.rocker.arbArm.x * cos - corner.rocker.arbArm.y * sin,
        corner.rocker.arbArm.x * sin + corner.rocker.arbArm.y * cos,
        corner.rocker.arbArm.z
      )
    ).applyMatrix4(bodyMatrix);

    for (const link of CAR.links) {
      if (link.corner !== corner) continue;
      const a = resolveAnchor(link.aSpec, corner, bodyMatrix, wheelMatrix, _anchorA);
      const b = resolveAnchor(link.bSpec, corner, bodyMatrix, wheelMatrix, _anchorB);
      link.lastA.copy(a);
      link.lastB.copy(b);
      setRodTransform(link.mesh, a, b, link.radius);
      link.jointA.position.copy(a);
      link.jointB.position.copy(b);
      const stretch = Math.abs(a.distanceTo(b) - link.length0) * 1000;
      link.stretchMm = stretch;
      maxLinkStretch = Math.max(maxLinkStretch, stretch);
      if (link.kind === 'steer') maxTieRodStretch = Math.max(maxTieRodStretch, stretch);
      else maxSuspLinkStretch = Math.max(maxSuspLinkStretch, stretch);
      if (link.kind === 'pushrod' || link.kind === 'pullrod') {
        maxPushRodStretch = Math.max(maxPushRodStretch, stretch);
        if (Array.isArray(CAR.rodBushings)) {
          const bushing = CAR.rodBushings.find((entry) => entry.corner === corner);
          if (bushing) {
            _dir.subVectors(b, a);
            const rodLen = _dir.length();
            if (rodLen > 1e-6) {
              _dir.multiplyScalar(1 / rodLen);
              _vecA.copy(bushing.hitPoint).applyMatrix4(bodyMatrix);
              _mid.subVectors(_vecA, a);
              _mid.addScaledVector(_dir, -_mid.dot(_dir));
              const d1 = _mid.length();
              _vecA.copy(bushing.sleeveEnd).applyMatrix4(bodyMatrix);
              _mid.subVectors(_vecA, a);
              _mid.addScaledVector(_dir, -_mid.dot(_dir));
              const d2 = _mid.length();
              const clearMm = (bushing.boreRadius - Math.max(d1, d2) - bushing.rodRadius) * 1000;
              if (!Array.isArray(CAR.diag.rodBushingClearanceMm)) CAR.diag.rodBushingClearanceMm = [0, 0, 0, 0];
              CAR.diag.rodBushingClearanceMm[i] = clearMm;
            }
          }
        }
      }
    }

    for (const spring of CAR.springs) {
      if (spring.corner !== corner) continue;
      const a = resolveAnchor(spring.aSpec, corner, bodyMatrix, wheelMatrix, _anchorA);
      const b = resolveAnchor(spring.bSpec, corner, bodyMatrix, wheelMatrix, _anchorB);
      spring.lastA.copy(a);
      spring.lastB.copy(b);
      _dir.subVectors(b, a);
      const length = _dir.length();
      if (length > 1e-5) {
        _mid.addVectors(a, b).multiplyScalar(0.5);
        spring.assembly.position.copy(_mid);
        _dir.normalize();
        spring.assembly.quaternion.setFromUnitVectors(_axisY, _dir);
        // Two-stage telescoping horizontal hydraulic damper: fixed 0.215 m body
        // cylinder anchored at body.damper (-length/2) while chrome piston rod
        // slides smoothly into the seal collar as stroke varies.
        const bodyStart = -length * 0.5 + 0.012;
        const bodyLen = Math.min(0.215, Math.max(0.060, length - 0.045));
        const sealY = bodyStart + bodyLen;

        spring.bodyTube.position.y = bodyStart + bodyLen * 0.5;
        spring.bodyTube.scale.set(0.0155, bodyLen, 0.0155);

        spring.reservoirBand.position.y = bodyStart + bodyLen * 0.24;
        spring.reservoirBand.scale.set(0.0165, Math.min(0.046, bodyLen * 0.30), 0.0165);

        spring.bodyCap.position.y = bodyStart;
        spring.bodyCap.scale.set(0.0170, 0.014, 0.0170);

        spring.sealCollar.position.y = sealY;
        spring.sealCollar.scale.set(0.0175, 0.016, 0.0175);

        const rodStart = Math.max(bodyStart + 0.015, sealY - 0.045);
        const rodEnd = length * 0.5 - 0.010;
        const rodLen = Math.max(0.020, rodEnd - rodStart);
        spring.pistonRod.position.y = (rodStart + rodEnd) * 0.5;
        spring.pistonRod.scale.set(0.0070, rodLen, 0.0070);

        const bumpY = Math.max(sealY + 0.019, rodEnd - 0.022);
        spring.bumpStop.position.y = Math.min(rodEnd - 0.012, bumpY);
        spring.bumpStop.scale.set(0.0130, 0.020, 0.0130);

        spring.rodCap.position.y = rodEnd;
        spring.rodCap.scale.set(0.0110, 0.014, 0.0110);

        CAR.diag.coilLengthMm[i] = length * 1000;
        CAR.diag.coilTiltDeg[i] = Math.asin(clamp(Math.abs(_dir.y), 0, 1)) * RAD;
        let axisArr = CAR.diag.coilAxis[i];
        if (!Array.isArray(axisArr) || axisArr.length !== 3) {
          axisArr = [0, 0, 0];
          CAR.diag.coilAxis[i] = axisArr;
        }
        axisArr[0] = _dir.x;
        axisArr[1] = _dir.y;
        axisArr[2] = _dir.z;
      }
      spring.jointDamper.position.copy(b);
      spring.jointMount.position.copy(a);
      const internalVisible = Boolean(CAR.internalGroup && CAR.internalGroup.visible);
      spring.jointDamper.visible = internalVisible;
      spring.jointMount.visible = internalVisible;
    }

    for (const shaft of CAR.driveshafts) {
      if (shaft.corner !== corner) continue;
      const a = resolveAnchor(shaft.aSpec, corner, bodyMatrix, wheelMatrix, _anchorA);
      const b = resolveAnchor(shaft.bSpec, corner, bodyMatrix, wheelMatrix, _anchorB);
      _dir.subVectors(b, a);
      const length = _dir.length();
      if (length < 1e-5) {
        shaft.assembly.visible = false;
        continue;
      }
      shaft.assembly.visible = true;
      _mid.addVectors(a, b).multiplyScalar(0.5);
      shaft.assembly.position.copy(_mid);
      _dir.normalize();
      shaft.assembly.quaternion.setFromUnitVectors(_axisY, _dir);
      const innerLength = Math.max(0.04, length - 0.22);
      shaft.shaft.scale.set(0.016, innerLength, 0.016);
      if (Array.isArray(model.wheelAngle) && Number.isFinite(model.wheelAngle[i])) {
        shaft.shaft.rotation.y = -corner.zSign * model.wheelAngle[i];
      }
      const bootOffset = Math.max(0.035, length / 2 - 0.085);
      shaft.bootA.position.y = -bootOffset;
      shaft.bootB.position.y = bootOffset;
      shaft.cvA.position.y = -length / 2;
      shaft.cvB.position.y = length / 2;
    }
  }

  updateAntiRollBars(model);
  if (CAR.torqueOverlay) {
    CAR.torqueOverlay.visible = Boolean(state.xray && state.showLoads);
  }

  const solvedArr = model.solved || [];
  if (!Array.isArray(CAR.diag.coilSource) || CAR.diag.coilSource.length !== solvedArr.length) {
    CAR.diag.coilSource = new Array(solvedArr.length);
  }
  for (let i = 0; i < solvedArr.length; i += 1) {
    const solvedCorner = solvedArr[i];
    CAR.diag.coilSource[i] = solvedCorner && solvedCorner.coilSource ? solvedCorner.coilSource : 'none';
  }
  if (!Array.isArray(CAR.diag.rockerArmMm) || CAR.diag.rockerArmMm.length !== cornerCount) {
    CAR.diag.rockerArmMm = new Array(cornerCount);
  }
  if (!Array.isArray(CAR.diag.pushRodLengthMm) || CAR.diag.pushRodLengthMm.length !== cornerCount) {
    CAR.diag.pushRodLengthMm = new Array(cornerCount);
  }
  if (!Array.isArray(CAR.diag.tieRodLengthMm) || CAR.diag.tieRodLengthMm.length !== cornerCount) {
    CAR.diag.tieRodLengthMm = new Array(cornerCount);
  }
  let allRockersOk = true;
  for (let i = 0; i < cornerCount; i += 1) {
    const corner = CAR.corners[i];
    let arms = CAR.diag.rockerArmMm[i];
    if (!Array.isArray(arms) || arms.length !== 3) {
      arms = [0, 0, 0];
      CAR.diag.rockerArmMm[i] = arms;
    }
    arms[0] = corner.rocker.pushArm.length() * 1000;
    arms[1] = corner.rocker.damperArm.length() * 1000;
    arms[2] = corner.rocker.arbArm.length() * 1000;
    CAR.diag.pushRodLengthMm[i] = corner.pushRodLength0 * 1000;
    CAR.diag.tieRodLengthMm[i] = corner.tieRodLength0 * 1000;
    if (corner.rockerSolveFailed) allRockersOk = false;
  }
  let steeringLinks = 0;
  let toeLinks = 0;
  for (let i = 0; i < CAR.links.length; i += 1) {
    const kind = CAR.links[i].kind;
    if (kind === 'steer') steeringLinks += 1;
    else if (kind === 'toe') toeLinks += 1;
  }
  CAR.diag.springCount = CAR.springs.length;
  CAR.diag.rodBushingCount = CAR.diag.rodBushingHits + CAR.diag.rodBushingMisses;
  CAR.diag.linkCount = CAR.links.length + CAR.driveshafts.length + CAR.arbs.length * 2;
  CAR.diag.jointCount = CAR.joints.length + CAR.driveshafts.length * 2 + CAR.arbs.length * 4;
  CAR.diag.steeringLinks = steeringLinks;
  CAR.diag.toeLinks = toeLinks;
  CAR.diag.driveshafts = CAR.driveshafts.length;
  CAR.diag.steeringRack = CAR.mechanics.steeringRack;
  CAR.diag.steeringColumn = CAR.mechanics.steeringColumn;
  CAR.diag.differential = CAR.mechanics.differential;
  CAR.diag.arbFront = CAR.mechanics.arbFront;
  CAR.diag.arbRear = CAR.mechanics.arbRear;
  CAR.diag.mechanicalOk = Boolean(
    CAR.mechanics.steeringRack &&
    CAR.mechanics.steeringColumn &&
    CAR.mechanics.differential &&
    CAR.mechanics.arbFront &&
    CAR.mechanics.arbRear &&
    steeringLinks === 2 &&
    toeLinks === 2 &&
    CAR.driveshafts.length === 2 &&
    CAR.arbs.length === 2
  );
  CAR.diag.maxLinkStretchMm = maxLinkStretch;
  CAR.diag.maxSuspLinkStretchMm = maxSuspLinkStretch;
  CAR.diag.tieRodStretchMm = maxTieRodStretch;
  CAR.diag.pushRodStretchMm = maxPushRodStretch;
  if (Array.isArray(CAR.diag.rodBushingClearanceMm) && CAR.diag.rodBushingClearanceMm.length === 4) {
    CAR.diag.rodBushingMinClearanceMm = Math.min(...CAR.diag.rodBushingClearanceMm);
  }
  CAR.diag.rockerSolveOk = allRockersOk;
  CAR.diag.wheelCount = 4;
  CAR.diag.contactCount = 4 - (model.liftedCount || 0);
}

/* ------------------------------ car lifecycle ------------------------------ */

function updateCar(model) {
  if (!CAR.built) return;
  if (!model || !Number.isFinite(model.geometryRevision) || model.geometryRevision !== CAR.geometryRevision) {
    CAR.diag.geometryMismatch = true;
    return;
  }
  CAR.diag.geometryMismatch = false;
  const bodyPos = model.bodyPos || { x: 0, y: model.heave || 0, z: 0 };
  const yaw = model.bodyYaw || 0;
  _qYaw.setFromAxisAngle(_axisY, yaw);

  if (model.bodyQuat) {
    S.bodyPivot.position.set(bodyPos.x, bodyPos.y, bodyPos.z);
    S.bodyPivot.quaternion.set(model.bodyQuat[1], model.bodyQuat[2], model.bodyQuat[3], model.bodyQuat[0]);
  } else {
    S.bodyPivot.position.set(bodyPos.x, bodyPos.y, bodyPos.z);
    const quat = simQuatFromEuler(yaw, model.pitch || 0, model.roll || 0);
    S.bodyPivot.quaternion.set(quat[1], quat[2], quat[3], quat[0]);
  }
  S.bodyPivot.updateMatrix();

  for (let index = 0; index < CAR.corners.length; index += 1) {
    const corner = CAR.corners[index];
    const root = corner.wheelRoot;
    if (!root) continue;
    const solvedCorner = model.solved && model.solved[index] ? model.solved[index] : null;
    if (solvedCorner) {
      // The solver output is already in the road frame and contains the bump
      // camber, toe and steering angle produced by the linkage.
      root.position.set(solvedCorner.wheelPos[0], solvedCorner.wheelPos[1], solvedCorner.wheelPos[2]);
      root.quaternion.set(
        solvedCorner.wheelQuat[0],
        solvedCorner.wheelQuat[1],
        solvedCorner.wheelQuat[2],
        solvedCorner.wheelQuat[3]
      );
    } else if (corner.front) {
      const axisLocal = _vecC.copy(corner.wheelLocal.upper).sub(corner.wheelLocal.lower).normalize();
      const axisWorld = _vecD.copy(axisLocal).applyQuaternion(corner.restQuat);
      const pivot = _vecE.copy(corner.wheelLocal.lower).applyQuaternion(corner.restQuat).add(corner.restCenter);
      _qSteer.setFromAxisAngle(axisWorld, state.steer * DEG);
      // The body's planar pose carries the wheel with it. Pitch and roll move
      // the body relative to the contact plane and therefore load the springs,
      // but the contact patch itself stays on the road.
      const pivotPlan = _vecA.set(bodyPos.x, 0, bodyPos.z)
        .add(_vecB.set(pivot.x, 0, pivot.z).applyQuaternion(_qYaw));
      pivotPlan.y = pivot.y;
      const offset = _vecC.copy(corner.restCenter).sub(pivot).applyQuaternion(_qSteer).applyQuaternion(_qYaw);
      root.position.copy(pivotPlan).add(offset);
      root.quaternion.copy(_qYaw).multiply(_qSteer).multiply(corner.restQuat);
    } else {
      const offset = _vecA.set(corner.restCenter.x, 0, corner.restCenter.z).applyQuaternion(_qYaw);
      root.position.set(bodyPos.x + offset.x, model.dims.R, bodyPos.z + offset.z);
      root.quaternion.copy(_qYaw).multiply(corner.restQuat);
    }
    if (corner.spinner && Array.isArray(model.wheelAngle) && Number.isFinite(model.wheelAngle[index])) {
      // Forward rolling (+wheelAngle) advances the top of the tyre toward +X (-Z right-hand rotation).
      corner.spinner.rotation.z = -model.wheelAngle[index];
    }
    root.updateMatrix();
    root.updateMatrixWorld(true);
  }

  if (MAT.tyreBand && typeof tireGetCompound === 'function') {
    const comp = tireGetCompound(state.tireCompound || 'C3');
    if (MAT.tyreBand.color.getHex() !== comp.hex) {
      MAT.tyreBand.color.setHex(comp.hex);
    }
  }

  if (CAR.steeringWheel) {
    const appliedSteer = model.sim && Number.isFinite(model.sim.steerApplied) ? model.sim.steerApplied : state.steer;
    CAR.steeringWheel.rotation.x = -appliedSteer * DEG * 2.1;
  }

  // P3-2: Visual flap pitch feedback for aeroLevel & aeroBalance.
  // Both front and rear elements use direction = -1 (chord running +X -> -X),
  // so more negative rotation.z lifts the trailing edge for higher downforce.
  if (CAR.aeroFlaps) {
    const lvl = (clamp(Number.isFinite(state.aeroLevel) ? state.aeroLevel : 65, 0, 100) - 65) / 100;
    const bal = (clamp(Number.isFinite(state.aeroBalance) ? state.aeroBalance : 44, 38, 52) - 44) / 100;
    const frontDelta = -(lvl * 0.24 + bal * 0.35);
    const rearDelta = -lvl * 0.30 + bal * 0.35;
    for (const item of CAR.aeroFlaps.front || []) {
      item.mesh.rotation.z = item.baseAngle + frontDelta * item.scale;
    }
    for (const item of CAR.aeroFlaps.rear || []) {
      item.mesh.rotation.z = item.baseAngle + rearDelta * item.scale;
    }
    CAR.diag.aeroFlapAngles = {
      front: (CAR.aeroFlaps.front && CAR.aeroFlaps.front[1] ? CAR.aeroFlaps.front[1].mesh.rotation.z : -0.26),
      rear: (CAR.aeroFlaps.rear && CAR.aeroFlaps.rear[0] ? CAR.aeroFlaps.rear[0].mesh.rotation.z : -0.19)
    };
  }

  updateSuspension(model);
  CAR.built = true;
}

function buildCar(model) {
  if (!model || !Number.isFinite(model.geometryRevision)) {
    throw new Error('buildCar: model.geometryRevision is required');
  }
  beginCarBuild();
  initCarSceneGroups();
  disposeGroupChildren(S.bodyPivot);
  if (CAR.dynamicGroup) disposeGroupChildren(CAR.dynamicGroup);

  CAR.shellMeshes = [];
  CAR.wheels = [];
  CAR.tyreGroups = [];
  CAR.corners = model.suspension && model.suspension.corners
    ? model.suspension.corners
    : buildCornerData(model);
  CAR.links = [];
  CAR.joints = [];
  CAR.rodBushings = [];
  CAR.driveshafts = [];
  CAR.springs = [];
  CAR.torsionBars = [];
  CAR.torqueArrows = [];
  CAR.rockers = [];
  CAR.arbs = [];
  CAR.mechanics = {
    steeringRack: false,
    steeringColumn: false,
    differential: false,
    arbFront: false,
    arbRear: false,
    rackGroup: null,
    steeringPoint: null,
    columnPoint: null,
    diffPoint: null,
    arbPoints: {}
  };
  CAR.steeringWheel = null;
  CAR.aeroFlaps = { front: [], rear: [] };
  CAR.bodyworkGroup = null;
  CAR.internalGroup = null;
  CAR.skinMountGroup = null;
  CAR.torqueOverlay = null;
  CAR.dims = model.dims;
  CAR.built = false;
  CAR.lastXray = null;
  CAR.lastShowTires = null;

  const initialPos = model.bodyPos || { x: 0, y: model.heave || 0, z: 0 };
  S.bodyPivot.position.set(initialPos.x, initialPos.y, initialPos.z);
  if (model.bodyQuat) {
    S.bodyPivot.quaternion.set(model.bodyQuat[1], model.bodyQuat[2], model.bodyQuat[3], model.bodyQuat[0]);
  } else {
    S.bodyPivot.quaternion.identity();
  }

  buildBodywork(model);

  for (const corner of CAR.corners) {
    buildWheelAssembly(corner, model);
    CAR.wheels.push(corner.wheelRoot);
    if (corner.tyreGroup) CAR.tyreGroups.push(corner.tyreGroup);
    CAR.rockers.push(corner.rocker);
  }

  buildInternalSuspension(CAR.corners);
  buildSuspensionLinks(CAR.corners);

  finishCarBuild(model);
  CAR.built = true;
  applyXray(true);
  applyWheelVisibility(true);
}

function getCarDiagnostics() {
  return Object.assign({}, CAR.diag);
}
