/* =========================================================================
   20-car.js — 2026 FIA F1 bodywork, active aero, cockpit, livery & shared helpers
   ========================================================================= */

const CAR = {
  dynamicGroup: null,
  bodyworkGroup: null,
  internalGroup: null,
  skinMountGroup: null,
  torqueOverlay: null,
  shellMeshes: [],
  wheels: [],
  tyreGroups: [],
  corners: [],
  links: [],
  joints: [],
  driveshafts: [],
  springs: [],
  torsionBars: [],
  torqueArrows: [],
  rockers: [],
  arbs: [],
  bodyHardpoints: [],
  steeringWheel: null,
  mechanics: {
    steeringRack: false,
    steeringColumn: false,
    differential: false,
    arbFront: false,
    arbRear: false,
    rackGroup: null,
    steeringPoint: null,
    diffPoint: null,
    arbPoints: {}
  },
  decalCache: new Map(),
  shared: {},
  assets: {
    instanceMaterials: new Set(),
    totals: {
      instanceMaterialCreated: 0,
      instanceMaterialDisposed: 0,
      sceneMaterialsDisposed: 0,
      sharedMaterialDisposed: 0,
      cachedMaterialDisposed: 0,
      geometryDisposed: 0,
      textureDisposed: 0
    },
    lastBuild: null,
    lastTeardown: null
  },
  diag: {
    linkCount: 0,
    jointCount: 0,
    maxLinkStretchMm: 0,
    maxSuspLinkStretchMm: 0,
    tieRodStretchMm: 0,
    pushRodStretchMm: 0,
    rackTravelMm: 0,
    rockerSolveOk: true,
    wheelCount: 0,
    contactCount: 0,
    steeringLinks: 0,
    toeLinks: 0,
    driveshafts: 0,
    arbCount: 0,
    arbTwistDeg: 0,
    arbStretchMm: 0,
    arbBladeFrontDeg: 0,
    arbBladeRearDeg: 0,
    steeringRack: false,
    steeringColumn: false,
    differential: false,
    arbFront: false,
    arbRear: false,
    mechanicalOk: false,
    geometryRevision: 0,
    geometryMismatch: false
  },
  geometryRevision: 0,
  built: false,
  lastXray: null,
  lastShowTires: null,
  aeroFlaps: { front: [], rear: [] },
  dims: null
};

const TAU = Math.PI * 2;

/* ------------------------------ shared assets ------------------------------ */

function createTorsionStripeTexture() {
  if (typeof document === 'undefined' || typeof makeCanvas !== 'function' || typeof canvasTexture !== 'function') return null;
  const size = 512;
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d');
  // Neutral bright metallic titanium base so thermal material.color modulation
  // tints the bar cleanly while keeping longitudinal inspection stripes ultra-crisp.
  ctx.fillStyle = '#c4ccd6';
  ctx.fillRect(0, 0, size, size);

  // Subtle brushed circumferential lathe sheen + axial graduation rings.
  ctx.fillStyle = 'rgba(255,255,255,0.06)';
  for (let y = 0; y < size; y += 8) ctx.fillRect(0, y, size, 2);
  ctx.fillStyle = 'rgba(18,24,32,0.32)';
  for (let i = 1; i < 8; i += 1) {
    const y = Math.round((i / 8) * size);
    ctx.fillRect(0, y - 2, size, 4);
  }

  // Four high-contrast white longitudinal torsion-check paint stripes at u = 0, 0.25, 0.5, 0.75
  // flanked by razor-sharp dark borders so barber-pole helical twist pops at every distance.
  const drawStripe = (uCenter, coreW, borderW, accent) => {
    const cx = uCenter * size;
    for (const shift of [-size, 0, size]) {
      const x = cx + shift;
      ctx.fillStyle = '#141a22';
      ctx.fillRect(x - coreW * 0.5 - borderW, 0, coreW + borderW * 2, size);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(x - coreW * 0.5, 0, coreW, size);
      if (accent) {
        // Subtle twin hairline inner groove on the primary 0-deg reference stripe.
        ctx.fillStyle = '#1e2836';
        ctx.fillRect(x - 2, 0, 4, size);
        ctx.fillStyle = '#ffffff';
        for (let y = 16; y < size; y += 64) ctx.fillRect(x - 2, y, 4, 24);
      }
    }
  };
  drawStripe(0.00, 32, 7, true);
  drawStripe(0.25, 22, 6, false);
  drawStripe(0.50, 22, 6, false);
  drawStripe(0.75, 22, 6, false);

  const tex = canvasTexture(canvas, { srgb: true });
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.userData.shared = true;
  return tex;
}

function createVernierDialTexture() {
  if (typeof document === 'undefined' || typeof makeCanvas !== 'function' || typeof canvasTexture !== 'function') return null;
  const size = 512;
  const half = size * 0.5;
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, size, size);

  // Dark anodized circular vernier bezel with crisp metallic outer ring.
  ctx.beginPath();
  ctx.arc(half, half, half - 6, 0, TAU);
  ctx.fillStyle = '#151b24';
  ctx.fill();
  ctx.lineWidth = 10;
  ctx.strokeStyle = '#9aa8b8';
  ctx.stroke();

  // Inner concentric machined bore ring.
  ctx.beginPath();
  ctx.arc(half, half, half * 0.54, 0, TAU);
  ctx.lineWidth = 4;
  ctx.strokeStyle = 'rgba(180,196,214,0.42)';
  ctx.stroke();

  // Degree tick marks every 5 deg, bold major ticks every 15 deg, 0 deg at top (+Y).
  for (let deg = 0; deg < 360; deg += 5) {
    const rad = (deg - 90) * (Math.PI / 180);
    const isMajor = deg % 15 === 0;
    const isZero = deg === 0;
    const rOut = half - 14;
    const rIn = isZero ? half - 92 : isMajor ? half - 76 : half - 48;
    ctx.beginPath();
    ctx.moveTo(half + Math.cos(rad) * rIn, half + Math.sin(rad) * rIn);
    ctx.lineTo(half + Math.cos(rad) * rOut, half + Math.sin(rad) * rOut);
    ctx.lineWidth = isZero ? 14 : isMajor ? 8 : 4;
    ctx.strokeStyle = isZero ? '#24e0f0' : isMajor ? '#eef4fa' : 'rgba(210,224,238,0.62)';
    ctx.stroke();
  }

  // Cyan 0-deg reference triangle wedge at 12 o'clock.
  ctx.beginPath();
  ctx.moveTo(half, 18);
  ctx.lineTo(half - 22, 66);
  ctx.lineTo(half + 22, 66);
  ctx.closePath();
  ctx.fillStyle = '#24e0f0';
  ctx.fill();

  const tex = canvasTexture(canvas, { srgb: true });
  tex.userData.shared = true;
  return tex;
}

function initCarAssets() {
  if (CAR.shared.initialized) return;

  const rod = new THREE.CylinderGeometry(1, 1, 1, 8, 1, false);
  rod.userData.shared = true;
  CAR.shared.rod = rod;

  const joint = new THREE.SphereGeometry(1, 14, 10);
  joint.userData.shared = true;
  CAR.shared.joint = joint;

  const cylinder = new THREE.CylinderGeometry(1, 1, 1, 10, 1, false);
  cylinder.userData.shared = true;
  CAR.shared.cylinder = cylinder;

  const cone = new THREE.ConeGeometry(1, 1, 14, 1);
  cone.userData.shared = true;
  CAR.shared.cone = cone;

  // Unit torus used for ribbed CV boots and rack bellows.
  const torus = new THREE.TorusGeometry(1, 0.12, 6, 22);
  torus.userData.shared = true;
  CAR.shared.torus = torus;

  // Shared unit primitives for torsion bars, slim hydraulic dampers & compact rockers.
  const box = new THREE.BoxGeometry(1, 1, 1);
  box.userData.shared = true;
  CAR.shared.box = box;

  const damperTube = new THREE.CylinderGeometry(1, 1, 1, 16, 1, false);
  damperTube.userData.shared = true;
  CAR.shared.damperTube = damperTube;

  const eyeRing = new THREE.TorusGeometry(1, 0.32, 6, 18);
  eyeRing.userData.shared = true;
  CAR.shared.eyeRing = eyeRing;

  const makeHollowTubeGeo = (rIn, rOut) => {
    const outer = new THREE.Shape();
    outer.absarc(0, 0, rOut, 0, TAU, false);
    const hole = new THREE.Path();
    hole.absarc(0, 0, rIn, 0, TAU, true);
    outer.holes.push(hole);
    const g = new THREE.ExtrudeGeometry(outer, { depth: 1, bevelEnabled: false, steps: 1, curveSegments: 24 });
    g.translate(0, 0, -0.5);
    g.rotateX(Math.PI / 2);
    g.userData.shared = true;
    return g;
  };

  const ringWasher = new THREE.RingGeometry(0.019, 0.034, 24);
  ringWasher.userData.shared = true;
  CAR.shared.ringWasher = ringWasher;

  const ringWasherRear = new THREE.RingGeometry(0.022, 0.038, 24);
  ringWasherRear.userData.shared = true;
  CAR.shared.ringWasherRear = ringWasherRear;

  CAR.shared.bushingSleeveFront = makeHollowTubeGeo(0.019, 0.0235);
  CAR.shared.bushingSleeveRear = makeHollowTubeGeo(0.022, 0.0275);

  const bushingCollarFront = new THREE.TorusGeometry(0.0215, 0.0022, 8, 24);
  bushingCollarFront.userData.shared = true;
  CAR.shared.bushingCollarFront = bushingCollarFront;

  const bushingCollarRear = new THREE.TorusGeometry(0.0250, 0.0025, 8, 24);
  bushingCollarRear.userData.shared = true;
  CAR.shared.bushingCollarRear = bushingCollarRear;

  const vernierDisc = new THREE.CircleGeometry(1, 28);
  vernierDisc.userData.shared = true;
  CAR.shared.vernierDisc = vernierDisc;

  if (typeof TEX !== 'undefined' && TEX) {
    if (!TEX.torsionStripe) TEX.torsionStripe = createTorsionStripeTexture();
    if (!TEX.vernierDial) TEX.vernierDial = createVernierDialTexture();
  }

  if (!MAT.vernierDial) {
    MAT.vernierDial = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      map: typeof TEX !== 'undefined' && TEX ? TEX.vernierDial : null,
      transparent: true,
      side: THREE.DoubleSide,
      toneMapped: false
    });
  }
  if (!MAT.vernierZero) {
    MAT.vernierZero = new THREE.MeshBasicMaterial({
      color: 0x24e0f0,
      toneMapped: false
    });
  }
  if (!MAT.vernierLive) {
    MAT.vernierLive = new THREE.MeshBasicMaterial({
      color: 0xff4824,
      toneMapped: false
    });
  }

  if (!MAT.springCoil) {
    MAT.springCoil = new THREE.MeshStandardMaterial({
      color: 0xe0a33c,
      metalness: 0.86,
      roughness: 0.24,
      envMapIntensity: 1.0
    });
  }
  if (!MAT.torsionIndex) {
    MAT.torsionIndex = new THREE.MeshStandardMaterial({
      color: 0xe85a2a,
      metalness: 0.72,
      roughness: 0.24,
      envMapIntensity: 0.9
    });
  }
  if (!MAT.arbBar) {
    MAT.arbBar = new THREE.MeshStandardMaterial({
      color: 0x8e99a5,
      metalness: 0.95,
      roughness: 0.24,
      envMapIntensity: 0.5
    });
    MAT.arbBlade = new THREE.MeshStandardMaterial({
      color: 0xd0a45b,
      metalness: 0.92,
      roughness: 0.22,
      envMapIntensity: 0.55
    });
    MAT.arbAdjuster = new THREE.MeshStandardMaterial({
      color: 0xe0662f,
      metalness: 0.55,
      roughness: 0.36,
      envMapIntensity: 0.35
    });
  }
  if (!MAT.paintTeal) {
    MAT.paintTeal = new THREE.MeshPhysicalMaterial({
      color: 0x14d8c4,
      metalness: 0.35,
      roughness: 0.18,
      clearcoat: 1.0,
      clearcoatRoughness: 0.05,
      envMapIntensity: 1.0
    });
  }
  if (!MAT.exhaust) {
    MAT.exhaust = new THREE.MeshStandardMaterial({
      color: 0x756456,
      metalness: 0.94,
      roughness: 0.24,
      envMapIntensity: 0.95
    });
  }
  if (!MAT.carbonRaw) {
    MAT.carbonRaw = MAT.carbonMatte ? MAT.carbonMatte.clone() : new THREE.MeshStandardMaterial({
      color: 0x171c24,
      metalness: 0.16,
      roughness: 0.58,
      envMapIntensity: 0.42
    });
  }
  if (!MAT.alcantara) {
    MAT.alcantara = new THREE.MeshStandardMaterial({
      color: 0x13161c,
      metalness: 0.05,
      roughness: 0.88,
      envMapIntensity: 0.18
    });
  }
  if (!MAT.tcamYellow) {
    MAT.tcamYellow = new THREE.MeshPhysicalMaterial({
      color: 0xe8f51a,
      metalness: 0.12,
      roughness: 0.22,
      clearcoat: 0.85,
      clearcoatRoughness: 0.08,
      envMapIntensity: 0.9
    });
  }
  if (!MAT.carbonWing) {
    MAT.carbonWing = MAT.carbon.clone();
    MAT.carbonWing.side = THREE.DoubleSide;
    MAT.paintWing = MAT.paint.clone();
    MAT.paintWing.side = THREE.DoubleSide;
    MAT.accentWing = MAT.paintAccent.clone();
    MAT.accentWing.side = THREE.DoubleSide;
  }
  if (!MAT.tealWing) {
    MAT.tealWing = MAT.paintTeal.clone();
    MAT.tealWing.side = THREE.DoubleSide;
  }
  if (!MAT.deepWing) {
    MAT.deepWing = MAT.paintDeep.clone();
    MAT.deepWing.side = THREE.DoubleSide;
  }
  if (!MAT.rainLight) {
    MAT.rainLight = new THREE.MeshStandardMaterial({
      color: 0x300404,
      emissive: 0xff1e12,
      emissiveIntensity: 2.3,
      metalness: 0.15,
      roughness: 0.30,
      toneMapped: false
    });
  }
  if (!MAT.tyreBand) {
    MAT.tyreBand = new THREE.MeshBasicMaterial({
      color: 0xf05a30,
      toneMapped: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2
    });
    MAT.tyreBandLight = new THREE.MeshBasicMaterial({
      color: 0xe5ded1,
      toneMapped: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2
    });
  }

  CAR.shared.initialized = true;
}

function markShared(mesh) {
  mesh.userData.shared = true;
  return mesh;
}

/* ------------------------------ scene-graph helpers ------------------------------ */

function instanceMaterial(material) {
  if (!material) return material;
  CAR.assets.instanceMaterials.add(material);
  CAR.assets.totals.instanceMaterialCreated += 1;
  if (CAR.assets.lastBuild) CAR.assets.lastBuild.instanceMaterialCreated += 1;
  return material;
}

function beginCarBuild() {
  CAR.assets.lastBuild = {
    instanceMaterialCreated: 0,
    instanceMaterialDisposed: 0,
    geometryDisposed: 0,
    textureDisposed: 0,
    at: typeof performance !== 'undefined' ? performance.now() : Date.now()
  };
}

function finishCarBuild(model) {
  CAR.geometryRevision = model.geometryRevision;
  CAR.diag.geometryRevision = model.geometryRevision;
  CAR.diag.geometryMismatch = false;
  if (CAR.assets.lastBuild) {
    CAR.assets.lastBuild.at = typeof performance !== 'undefined' ? performance.now() : Date.now();
  }
}

function clearCarReferences() {
  CAR.dynamicGroup = null;
  CAR.bodyworkGroup = null;
  CAR.internalGroup = null;
  CAR.skinMountGroup = null;
  CAR.torqueOverlay = null;
  CAR.shellMeshes = [];
  CAR.wheels = [];
  CAR.tyreGroups = [];
  CAR.corners = [];
  CAR.links = [];
  CAR.joints = [];
  CAR.rodBushings = [];
  CAR.driveshafts = [];
  CAR.springs = [];
  CAR.torsionBars = [];
  CAR.torqueArrows = [];
  CAR.rockers = [];
  CAR.arbs = [];
  CAR.bodyHardpoints = [];
  CAR.steeringWheel = null;
  CAR.aeroFlaps = { front: [], rear: [] };
  CAR.lastXray = null;
  CAR.lastShowTires = null;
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
  CAR.dims = null;
  CAR.geometryRevision = 0;
  CAR.diag.geometryRevision = 0;
  CAR.built = false;
}

function disposeResourceOnce(resource) {
  if (!resource) return false;
  if (!resource.userData) resource.userData = {};
  if (resource.userData.__disposed) return false;
  resource.userData.__disposed = true;
  if (typeof resource.dispose === 'function') resource.dispose();
  return true;
}

function disposeMaterialMaps(material) {
  if (!material) return 0;
  let disposed = 0;
  const keys = ['map', 'alphaMap', 'emissiveMap', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'envMap'];
  for (const key of keys) {
    const texture = material[key];
    if (!texture || !texture.isTexture) continue;
    if (texture.userData && texture.userData.shared) continue;
    if (disposeResourceOnce(texture)) disposed += 1;
  }
  return disposed;
}

function disposeGroupChildren(group, options = {}) {
  const materials = options.materials !== false;
  const textures = options.textures !== false;
  if (!group) {
    return { geometryDisposed: 0, materialDisposed: 0, sceneMaterialsDisposed: 0, textureDisposed: 0, skipped: 0 };
  }
  const geometries = new Set();
  const materialSet = new Set();
  group.traverse((object) => {
    if (object.geometry) geometries.add(object.geometry);
    // X-ray replaces the live material, so the displaced original is also an
    // owned resource. Flatten both forms into one set to preserve de-duplication.
    const candidates = [object.material, object.userData && object.userData.originalMaterial];
    for (const candidate of candidates) {
      if (Array.isArray(candidate)) candidate.forEach((item) => { if (item) materialSet.add(item); });
      else if (candidate) materialSet.add(candidate);
    }
  });
  let geometryDisposed = 0;
  let materialDisposed = 0;
  let sceneMaterialsDisposed = 0;
  let textureDisposed = 0;
  let skipped = 0;
  geometries.forEach((geometry) => {
    if (geometry.userData && geometry.userData.shared) { skipped += 1; return; }
    if (disposeResourceOnce(geometry)) geometryDisposed += 1;
  });
  if (materials) {
    const sharedMaterials = new Set(typeof MAT !== 'undefined' ? Object.values(MAT) : []);
    const cachedMaterials = new Set(CAR.decalCache.values());
    materialSet.forEach((material) => {
      if (!material) return;
      if ((material.userData && material.userData.shared) || sharedMaterials.has(material) || cachedMaterials.has(material)) {
        skipped += 1;
        return;
      }
      if (textures) textureDisposed += disposeMaterialMaps(material);
      const registered = CAR.assets.instanceMaterials.has(material);
      if (!disposeResourceOnce(material)) return;
      if (registered) {
        CAR.assets.instanceMaterials.delete(material);
        materialDisposed += 1;
      } else {
        sceneMaterialsDisposed += 1;
      }
    });
  }
  while (group.children.length) group.remove(group.children[0]);
  CAR.assets.totals.geometryDisposed += geometryDisposed;
  CAR.assets.totals.instanceMaterialDisposed += materialDisposed;
  CAR.assets.totals.sceneMaterialsDisposed += sceneMaterialsDisposed;
  CAR.assets.totals.textureDisposed += textureDisposed;
  if (options.updateLastBuild !== false && CAR.assets.lastBuild) {
    CAR.assets.lastBuild.geometryDisposed += geometryDisposed;
    CAR.assets.lastBuild.textureDisposed += textureDisposed;
    CAR.assets.lastBuild.instanceMaterialDisposed += materialDisposed;
  }
  return { geometryDisposed, materialDisposed, sceneMaterialsDisposed, textureDisposed, skipped };
}

function registerShellGroup(group) {
  group.traverse((object) => {
    if (!object.isMesh) return;
    object.userData.originalMaterial = object.material;
    object.userData.originalRenderOrder = object.renderOrder;
    object.userData.isShell = true;
    CAR.shellMeshes.push(object);
  });
}

function applyXray(force = false) {
  const enabled = Boolean(state.xray);
  if (!force && CAR.lastXray === enabled) return;
  CAR.lastXray = enabled;
  if (CAR.internalGroup) CAR.internalGroup.visible = enabled;
  if (CAR.torqueOverlay) CAR.torqueOverlay.visible = enabled && Boolean(state.showLoads);
  for (const spring of CAR.springs) {
    spring.assembly.visible = enabled;
    spring.jointDamper.visible = enabled;
    spring.jointMount.visible = enabled;
  }
  for (const mesh of CAR.shellMeshes) {
    if (mesh.userData.isDecal) {
      mesh.visible = !enabled;
    } else {
      mesh.material = enabled ? MAT.xray : mesh.userData.originalMaterial;
      mesh.renderOrder = enabled ? 4 : (mesh.userData.originalRenderOrder || 0);
    }
  }
}

function applyWheelVisibility(force = false) {
  const visible = state.showTires !== false;
  if (!force && CAR.lastShowTires === visible) return;
  CAR.lastShowTires = visible;
  for (const group of CAR.tyreGroups) {
    if (group) group.visible = visible;
  }
}

/* ------------------------------ core geometry helpers ------------------------------ */

function roundedRectShape(width, height, radius) {
  const w = width;
  const h = height;
  const r = Math.min(radius, w / 2, h / 2);
  const shape = new THREE.Shape();
  shape.moveTo(-w / 2 + r, -h / 2);
  shape.lineTo(w / 2 - r, -h / 2);
  shape.quadraticCurveTo(w / 2, -h / 2, w / 2, -h / 2 + r);
  shape.lineTo(w / 2, h / 2 - r);
  shape.quadraticCurveTo(w / 2, h / 2, w / 2 - r, h / 2);
  shape.lineTo(-w / 2 + r, h / 2);
  shape.quadraticCurveTo(-w / 2, h / 2, -w / 2, h / 2 - r);
  shape.lineTo(-w / 2, -h / 2 + r);
  shape.quadraticCurveTo(-w / 2, -h / 2, -w / 2 + r, -h / 2);
  shape.closePath();
  return shape;
}

function makeRoundedBoxGeometry(width, height, depth, radius) {
  const shape = roundedRectShape(width, height, radius);
  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth,
    bevelEnabled: true,
    bevelSize: 0.005,
    bevelThickness: 0.005,
    bevelSegments: 2,
    curveSegments: 10,
    steps: 1
  });
  geometry.translate(0, 0, -depth / 2);
  return geometry;
}

function makeRoundedBox(width, height, depth, radius, material) {
  return new THREE.Mesh(makeRoundedBoxGeometry(width, height, depth, radius), material);
}

/** Merge an array of BufferGeometries into one compact geometry to keep draw/geometry counts lean. */
function mergeBufferGeometries(geos, { disposeInputs = true } = {}) {
  const valid = geos.filter(Boolean);
  let totalVerts = 0;
  let totalIndices = 0;
  for (const g of valid) {
    const pos = g.attributes.position;
    if (!pos) continue;
    totalVerts += pos.count;
    totalIndices += g.index ? g.index.count : pos.count;
  }
  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);
  const indices = totalVerts > 65535 ? new Uint32Array(totalIndices) : new Uint16Array(totalIndices);

  let vOff = 0;
  let iOff = 0;
  for (const g of valid) {
    const pos = g.attributes.position;
    if (!pos) continue;
    if (!g.attributes.normal) g.computeVertexNormals();
    const norm = g.attributes.normal;
    const uv = g.attributes.uv;
    for (let i = 0; i < pos.count; i += 1) {
      const vo = (vOff + i) * 3;
      positions[vo] = pos.getX(i);
      positions[vo + 1] = pos.getY(i);
      positions[vo + 2] = pos.getZ(i);
      normals[vo] = norm ? norm.getX(i) : 0;
      normals[vo + 1] = norm ? norm.getY(i) : 1;
      normals[vo + 2] = norm ? norm.getZ(i) : 0;
      const uo = (vOff + i) * 2;
      uvs[uo] = uv ? uv.getX(i) : 0;
      uvs[uo + 1] = uv ? uv.getY(i) : 0;
    }
    if (g.index) {
      const idx = g.index;
      for (let i = 0; i < idx.count; i += 1) {
        indices[iOff + i] = idx.getX(i) + vOff;
      }
      iOff += idx.count;
    } else {
      for (let i = 0; i < pos.count; i += 1) {
        indices[iOff + i] = vOff + i;
      }
      iOff += pos.count;
    }
    vOff += pos.count;
    if (disposeInputs && !(g.userData && g.userData.shared)) g.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  merged.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  merged.setIndex(new THREE.BufferAttribute(indices, 1));
  return merged;
}

/** Mirror a BufferGeometry across Z = 0, flipping Z normals and triangle winding to stay outward-facing. */
function mirrorGeometryZ(src) {
  const geo = src.clone();
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i += 1) {
    pos.setZ(i, -pos.getZ(i));
  }
  pos.needsUpdate = true;
  if (geo.attributes.normal) {
    const norm = geo.attributes.normal;
    for (let i = 0; i < norm.count; i += 1) {
      norm.setZ(i, -norm.getZ(i));
    }
    norm.needsUpdate = true;
  }
  if (geo.index) {
    const idx = geo.index.array;
    for (let i = 0; i < idx.length; i += 3) {
      const tmp = idx[i + 1];
      idx[i + 1] = idx[i + 2];
      idx[i + 2] = tmp;
    }
    geo.index.needsUpdate = true;
  } else {
    const pArr = pos.array;
    for (let i = 0; i < pArr.length; i += 9) {
      for (let k = 0; k < 3; k += 1) {
        const tmp = pArr[i + 3 + k];
        pArr[i + 3 + k] = pArr[i + 6 + k];
        pArr[i + 6 + k] = tmp;
      }
    }
    if (geo.attributes.normal) {
      const nArr = geo.attributes.normal.array;
      for (let i = 0; i < nArr.length; i += 9) {
        for (let k = 0; k < 3; k += 1) {
          const tmp = nArr[i + 3 + k];
          nArr[i + 3 + k] = nArr[i + 6 + k];
          nArr[i + 6 + k] = tmp;
        }
      }
    }
    if (geo.attributes.uv) {
      const uArr = geo.attributes.uv.array;
      for (let i = 0; i < uArr.length; i += 6) {
        for (let k = 0; k < 2; k += 1) {
          const tmp = uArr[i + 2 + k];
          uArr[i + 2 + k] = uArr[i + 4 + k];
          uArr[i + 4 + k] = tmp;
        }
      }
    }
  }
  if (!geo.attributes.normal) geo.computeVertexNormals();
  return geo;
}

/**
 * Closed loft through superellipse cross-sections (used for fallback chassis).
 */
function makeLoftGeometry(sections, { segments = 32, exponent = 0.7, capStart = true, capEnd = true } = {}) {
  const sorted = [...sections].sort((a, b) => a.x - b.x);
  const count = sorted.length;
  const positions = [];
  const uvs = [];
  const indices = [];

  sorted.forEach((section, sectionIndex) => {
    const yc = (section.y0 + section.y1) / 2;
    const h = (section.y1 - section.y0) / 2;
    const exponentForSection = section.e ?? exponent;
    const zc = section.zc ?? 0;
    for (let j = 0; j < segments; j += 1) {
      const angle = (j / segments) * TAU;
      const cz = Math.cos(angle);
      const cy = Math.sin(angle);
      const z = zc + section.w * Math.sign(cz) * Math.pow(Math.abs(cz), exponentForSection);
      const y = yc + h * Math.sign(cy) * Math.pow(Math.abs(cy), exponentForSection);
      positions.push(section.x, y, z);
      uvs.push(j / segments, sectionIndex / (count - 1));
    }
  });

  for (let sectionIndex = 0; sectionIndex < count - 1; sectionIndex += 1) {
    for (let j = 0; j < segments; j += 1) {
      const next = (j + 1) % segments;
      const a = sectionIndex * segments + j;
      const an = sectionIndex * segments + next;
      const b = (sectionIndex + 1) * segments + j;
      const bn = (sectionIndex + 1) * segments + next;
      indices.push(a, b, bn, a, bn, an);
    }
  }

  const makeCap = (sectionIndex, reverse) => {
    const section = sorted[sectionIndex];
    const yc = (section.y0 + section.y1) / 2;
    const centerIndex = positions.length / 3;
    positions.push(section.x, yc, section.zc ?? 0);
    uvs.push(0.5, reverse ? 1 : 0);
    for (let j = 0; j < segments; j += 1) {
      const a = sectionIndex * segments + j;
      const an = sectionIndex * segments + ((j + 1) % segments);
      if (reverse) indices.push(centerIndex, an, a);
      else indices.push(centerIndex, a, an);
    }
  };

  if (capStart) makeCap(0, false);
  if (capEnd) makeCap(count - 1, true);

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function makeLoftMesh(sections, material, options) {
  return new THREE.Mesh(makeLoftGeometry(sections, options), material);
}

/**
 * Sculpted swept cambered inverted-NACA wing airfoil along Z (chord runs in -X).
 * Pitch < 0 raises the -X trailing edge upward for authentic F1 downforce pitch.
 * Dedicated crease-split end-caps ensure crisp reflections and outward normals.
 */
function makeSweptAirfoilGeometry({
  spanSteps = 18,
  profileSegs = 22,
  sampleSection,
  capStart = true,
  capEnd = true
}) {
  const halfSegs = Math.max(4, Math.floor(profileSegs / 2));
  const ringVerts = halfSegs * 2 + 1; // split seam at TE (j=0 upper TE, j=halfSegs LE, j=2*halfSegs lower TE)
  const positions = [];
  const uvs = [];
  const indices = [];

  const sections = [];
  for (let s = 0; s <= spanSteps; s += 1) {
    sections.push(sampleSection(s / spanSteps));
  }
  const flipWinding = sections[sections.length - 1].z < sections[0].z;

  const evalAirfoilPoint = (sec, j) => {
    const c = sec.chord;
    const th = sec.thickness;
    const camber = sec.camber ?? 0.055;
    const pitch = sec.pitch ?? 0;
    const isUpper = j <= halfSegs;
    const phase = isUpper ? (1 - j / halfSegs) : ((j - halfSegs) / halfSegs);
    // Cosine clustering packs resolution at LE and TE for crisp silhouette.
    const u = 0.5 * (1 - Math.cos(phase * Math.PI));
    const su = Math.sqrt(Math.max(0, u));
    // NACA 4-digit thickness distribution with finite 1.4 mm TE for clean lighting.
    const yt = Math.max(0.0007, 0.5 * th * (2.969 * su - 1.260 * u - 3.516 * u * u + 2.843 * u * u * u - 1.015 * u * u * u * u));
    // Inverted F1 downforce camber: concave scooped upper deck, convex suction underside.
    const yc = -camber * c * 4 * u * (1 - u) * (1 - 0.15 * u);
    const lx = -u * c;
    const ly = yc + (isUpper ? yt : -yt);
    const cp = Math.cos(pitch);
    const sp = Math.sin(pitch);
    const rx = lx * cp - ly * sp;
    const ry = lx * sp + ly * cp;
    return [sec.x + rx, sec.y + ry, sec.z];
  };

  for (let s = 0; s <= spanSteps; s += 1) {
    const sec = sections[s];
    for (let j = 0; j < ringVerts; j += 1) {
      const [px, py, pz] = evalAirfoilPoint(sec, j);
      positions.push(px, py, pz);
      uvs.push((j / (ringVerts - 1)) * sec.chord * 4.0, pz * 2.2);
    }
  }

  for (let s = 0; s < spanSteps; s += 1) {
    for (let j = 0; j < ringVerts - 1; j += 1) {
      const a = s * ringVerts + j;
      const an = a + 1;
      const b = (s + 1) * ringVerts + j;
      const bn = b + 1;
      if (flipWinding) {
        indices.push(a, bn, b, a, an, bn);
      } else {
        indices.push(a, b, bn, a, bn, an);
      }
    }
    // Close crisp finite trailing edge strip between lower TE (ringVerts-1) and upper TE (0).
    const aTE = s * ringVerts + (ringVerts - 1);
    const anTE = s * ringVerts;
    const bTE = (s + 1) * ringVerts + (ringVerts - 1);
    const bnTE = (s + 1) * ringVerts;
    if (flipWinding) {
      indices.push(aTE, bnTE, bTE, aTE, anTE, bnTE);
    } else {
      indices.push(aTE, bTE, bnTE, aTE, bnTE, anTE);
    }
  }

  const addCap = (sIdx, outwardPlusZ) => {
    const sec = sections[sIdx];
    const base = positions.length / 3;
    for (let j = 0; j < ringVerts; j += 1) {
      const [px, py, pz] = evalAirfoilPoint(sec, j);
      positions.push(px, py, pz);
      uvs.push(px * 2.2, py * 2.2);
    }
    for (let k = 0; k < halfSegs; k += 1) {
      const topA = base + k;
      const topB = base + k + 1;
      const botA = base + (ringVerts - 1 - k);
      const botB = base + (ringVerts - 2 - k);
      if (outwardPlusZ) {
        indices.push(topA, botA, topB);
        if (k < halfSegs - 1) indices.push(topB, botA, botB);
      } else {
        indices.push(topA, topB, botA);
        if (k < halfSegs - 1) indices.push(topB, botB, botA);
      }
    }
  };

  if (capStart) addCap(0, flipWinding);
  if (capEnd) addCap(spanSteps, !flipWinding);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Swept flattened-teardrop airfoil loft along an arbitrary 3D curve (used for
 * 2026 Halo hoop/pillar, mirror stays, T-cam stalk/bar, and floor stay rods).
 */
function makeAirfoilSweepGeometry(curvePoints, {
  segments = 48,
  profileSegs = 18,
  chordFn,
  thickFn,
  frameFn = null,
  upHint = new THREE.Vector3(0, 1, 0),
  capStart = true,
  capEnd = true
} = {}) {
  const curve = new THREE.CatmullRomCurve3(curvePoints, false, 'centripetal', 0.5);
  const positions = [];
  const uvs = [];
  const indices = [];

  const evalChord = typeof chordFn === 'function' ? chordFn : () => (chordFn || 0.048);
  const evalThick = typeof thickFn === 'function' ? thickFn : () => (thickFn || 0.026);

  // Build symmetrical streamlined teardrop profile in (U=chord, V=thickness).
  const profile = [];
  for (let j = 0; j < profileSegs; j += 1) {
    const a = (j / profileSegs) * TAU;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    // Streamlined airfoil teardrop: rounded leading nose (+U), gently tapered tail (-U).
    const uNorm = ca;
    const taper = 0.72 + 0.28 * ((ca + 1) * 0.5);
    const vNorm = sa * Math.pow(Math.max(0.08, (ca + 1.04) * 0.5), 0.34) * taper;
    profile.push([uNorm * 0.5, vNorm * 0.5]);
  }

  let prevU = null;
  const tmpT = new THREE.Vector3();
  const tmpU = new THREE.Vector3();
  const tmpV = new THREE.Vector3();

  for (let i = 0; i <= segments; i += 1) {
    const t = i / segments;
    const pos = curve.getPoint(t);
    curve.getTangent(t, tmpT).normalize();

    if (frameFn) {
      const f = frameFn(t, pos, tmpT);
      tmpU.copy(f.u).normalize();
      tmpV.crossVectors(tmpT, tmpU).normalize();
      tmpU.crossVectors(tmpV, tmpT).normalize();
    } else {
      if (!prevU) {
        tmpV.copy(upHint);
        if (Math.abs(tmpV.dot(tmpT)) > 0.94) tmpV.set(1, 0, 0);
        tmpU.crossVectors(tmpV, tmpT).normalize();
        tmpV.crossVectors(tmpT, tmpU).normalize();
      } else {
        tmpU.copy(prevU).addScaledVector(tmpT, -prevU.dot(tmpT));
        if (tmpU.lengthSq() < 1e-8) tmpU.set(0, 0, 1);
        tmpU.normalize();
        tmpV.crossVectors(tmpT, tmpU).normalize();
      }
      prevU = tmpU.clone();
    }

    // Ensure right-handed basis (U x V = T) for provably outward normals.
    if (new THREE.Vector3().crossVectors(tmpU, tmpV).dot(tmpT) < 0) {
      tmpV.negate();
    }

    const chord = evalChord(t);
    const thick = evalThick(t);
    for (let j = 0; j < profileSegs; j += 1) {
      const [pu, pv] = profile[j];
      const px = pos.x + tmpU.x * (pu * chord) + tmpV.x * (pv * thick);
      const py = pos.y + tmpU.y * (pu * chord) + tmpV.y * (pv * thick);
      const pz = pos.z + tmpU.z * (pu * chord) + tmpV.z * (pv * thick);
      positions.push(px, py, pz);
      uvs.push(t * 4.0, (j / profileSegs) * 1.2);
    }
  }

  for (let i = 0; i < segments; i += 1) {
    for (let j = 0; j < profileSegs; j += 1) {
      const next = (j + 1) % profileSegs;
      const a = i * profileSegs + j;
      const an = i * profileSegs + next;
      const b = (i + 1) * profileSegs + j;
      const bn = (i + 1) * profileSegs + next;
      indices.push(a, an, bn, a, bn, b);
    }
  }

  const addEndCap = (ringIdx, outwardForward) => {
    const center = curve.getPoint(ringIdx === 0 ? 0 : 1);
    const base = positions.length / 3;
    positions.push(center.x, center.y, center.z);
    uvs.push(0.5, 0.5);
    for (let j = 0; j < profileSegs; j += 1) {
      const srcIdx = (ringIdx * profileSegs + j) * 3;
      positions.push(positions[srcIdx], positions[srcIdx + 1], positions[srcIdx + 2]);
      uvs.push(0.5, 0.5);
    }
    for (let j = 0; j < profileSegs; j += 1) {
      const next = (j + 1) % profileSegs;
      const a = base + 1 + j;
      const an = base + 1 + next;
      if (outwardForward) indices.push(base, a, an);
      else indices.push(base, an, a);
    }
  };

  if (capStart) addEndCap(0, false);
  if (capEnd) addEndCap(segments, true);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/** Streamlined aerodynamic teardrop pod along X (+X nose, -X tail). */
function makeTeardropPodGeometry(length, height, width, {
  segsX = 18,
  segsR = 16,
  nosePower = 0.44,
  tailPower = 0.78,
  flatBottom = 0
} = {}) {
  const positions = [];
  const uvs = [];
  const indices = [];

  // Peak radius normalization for u^a * (1-u)^b.
  const uPeak = nosePower / (nosePower + tailPower);
  const peakVal = Math.pow(uPeak, nosePower) * Math.pow(1 - uPeak, tailPower);

  for (let ix = 0; ix <= segsX; ix += 1) {
    const u = ix / segsX; // 0 = nose (+L/2), 1 = tail (-L/2)
    const x = (0.5 - u) * length;
    const rawR = u <= 0 || u >= 1 ? 0 : Math.pow(u, nosePower) * Math.pow(1 - u, tailPower) / peakVal;
    const r = Math.max(0.0004, rawR);
    for (let ir = 0; ir < segsR; ir += 1) {
      const ang = (ir / segsR) * TAU;
      const cz = Math.cos(ang);
      const sy = Math.sin(ang);
      let y = sy * (height * 0.5) * r;
      if (flatBottom > 0 && y < 0) y *= (1 - flatBottom);
      const z = cz * (width * 0.5) * r;
      positions.push(x, y, z);
      uvs.push(u * 2.0, ir / segsR);
    }
  }

  for (let ix = 0; ix < segsX; ix += 1) {
    for (let ir = 0; ir < segsR; ir += 1) {
      const next = (ir + 1) % segsR;
      const a = ix * segsR + ir;
      const an = ix * segsR + next;
      const b = (ix + 1) * segsR + ir;
      const bn = (ix + 1) * segsR + next;
      // +ix goes -X, +ir goes (+Z -> +Y) -> (+ix) x (+ir) = (-X) x (-X_rot) -> outward verified below:
      // At ang=0 (+Z): (+ir)=(0,+1,0), (+ix)=(-1,0,0) -> (+ir) x (+ix) = (0,1,0)x(-1,0,0)=(0,0,+1) = OUTWARD!
      indices.push(a, an, bn, a, bn, b);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/** Legacy extruded airfoil helper kept for clean compatibility. */
function makeWingElement({ chord, span, thickness = 0.022, material, x, y, angle = 0, direction = 1 }) {
  const shape = new THREE.Shape();
  shape.moveTo(0, 0);
  shape.bezierCurveTo(direction * chord * 0.22, thickness * 0.9, direction * chord * 0.7, thickness * 1.05, direction * chord, thickness * 0.18);
  shape.lineTo(direction * chord, -thickness * 0.12);
  shape.bezierCurveTo(direction * chord * 0.6, -thickness * 0.7, direction * chord * 0.2, -thickness * 0.42, 0, 0);
  shape.closePath();
  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth: span,
    bevelEnabled: true,
    bevelSize: 0.0025,
    bevelThickness: 0.0025,
    bevelSegments: 1,
    curveSegments: 8,
    steps: 1
  });
  geometry.translate(0, 0, -span / 2);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.set(x, y, 0);
  mesh.rotation.z = angle;
  return mesh;
}

function makeEndplate(profile, thickness, material, x, y, z) {
  const shape = new THREE.Shape();
  profile.forEach(([px, py], index) => {
    if (index === 0) shape.moveTo(px, py);
    else shape.lineTo(px, py);
  });
  shape.closePath();
  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth: thickness,
    bevelEnabled: true,
    bevelSize: 0.003,
    bevelThickness: 0.003,
    bevelSegments: 1,
    steps: 1
  });
  geometry.translate(0, 0, -thickness / 2);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.set(x, y, z);
  return mesh;
}

function makeTube(points, radius, material, { segments = 80, radialSegments = 8, closed = false } = {}) {
  const curve = new THREE.CatmullRomCurve3(points, closed, 'catmullrom', 0.25);
  const geometry = new THREE.TubeGeometry(curve, segments, radius, radialSegments, closed);
  return new THREE.Mesh(geometry, material);
}

function makeFlatShape(points, material, { rotateFlat = true, y = 0 } = {}) {
  const shape = new THREE.Shape();
  points.forEach(([x, z], index) => {
    if (index === 0) shape.moveTo(x, z);
    else shape.lineTo(x, z);
  });
  shape.closePath();
  const geometry = new THREE.ShapeGeometry(shape);
  const mesh = new THREE.Mesh(geometry, material);
  if (rotateFlat) mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = y;
  return mesh;
}

/* ------------------------------ spatial raycast accelerator ------------------------------ */

const _spInvMat = new THREE.Matrix4();
const _spLocalOrigin = new THREE.Vector3();

/**
 * Lightweight zero-dependency local-space 3D uniform spatial grid for exact
 * double-sided ray-triangle intersection (3D DDA traversal). Cached on
 * geometry.userData.__spatialGrid so each target mesh is indexed once per build
 * and GC'd cleanly when the geometry is disposed.
 */
function getMeshSpatialGrid(mesh) {
  const geo = mesh && mesh.geometry;
  if (!geo || !geo.attributes || !geo.attributes.position) return null;
  if (geo.userData && geo.userData.__spatialGrid) return geo.userData.__spatialGrid;

  const posAttr = geo.attributes.position;
  const posArr = posAttr.array;
  const indexAttr = geo.index;
  const idxArr = indexAttr ? indexAttr.array : null;
  const triCount = idxArr ? ((idxArr.length / 3) | 0) : ((posAttr.count / 3) | 0);
  if (triCount <= 0) return null;

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const vCount = posAttr.count;
  for (let i = 0; i < vCount; i += 1) {
    const o = i * 3;
    const x = posArr[o], y = posArr[o + 1], z = posArr[o + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const pad = 1e-4;
  minX -= pad; minY -= pad; minZ -= pad;
  maxX += pad; maxY += pad; maxZ += pad;
  const sizeX = Math.max(maxX - minX, 1e-4);
  const sizeY = Math.max(maxY - minY, 1e-4);
  const sizeZ = Math.max(maxZ - minZ, 1e-4);

  let nx = 1, ny = 1, nz = 1;
  if (triCount > 48) {
    const vol = Math.max(sizeX, 0.02) * Math.max(sizeY, 0.02) * Math.max(sizeZ, 0.02);
    const targetCells = Math.max(512, Math.min(8192, Math.round(triCount * 0.75)));
    const cellSize = Math.cbrt(vol / targetCells);
    nx = Math.max(1, Math.min(64, Math.ceil(sizeX / cellSize)));
    ny = Math.max(1, Math.min(64, Math.ceil(sizeY / cellSize)));
    nz = Math.max(1, Math.min(64, Math.ceil(sizeZ / cellSize)));
  }

  const invDx = nx / sizeX;
  const invDy = ny / sizeY;
  const invDz = nz / sizeZ;
  const cellCount = nx * ny * nz;
  const counts = new Int32Array(cellCount);
  const eps = 1e-5;

  for (let t = 0; t < triCount; t += 1) {
    const t3 = t * 3;
    const o0 = (idxArr ? idxArr[t3] : t3) * 3;
    const o1 = (idxArr ? idxArr[t3 + 1] : t3 + 1) * 3;
    const o2 = (idxArr ? idxArr[t3 + 2] : t3 + 2) * 3;
    const x0 = posArr[o0], y0 = posArr[o0 + 1], z0 = posArr[o0 + 2];
    const x1 = posArr[o1], y1 = posArr[o1 + 1], z1 = posArr[o1 + 2];
    const x2 = posArr[o2], y2 = posArr[o2 + 1], z2 = posArr[o2 + 2];

    const tx0 = (x0 < x1 ? (x0 < x2 ? x0 : x2) : (x1 < x2 ? x1 : x2)) - eps;
    const tx1 = (x0 > x1 ? (x0 > x2 ? x0 : x2) : (x1 > x2 ? x1 : x2)) + eps;
    const ty0 = (y0 < y1 ? (y0 < y2 ? y0 : y2) : (y1 < y2 ? y1 : y2)) - eps;
    const ty1 = (y0 > y1 ? (y0 > y2 ? y0 : y2) : (y1 > y2 ? y1 : y2)) + eps;
    const tz0 = (z0 < z1 ? (z0 < z2 ? z0 : z2) : (z1 < z2 ? z1 : z2)) - eps;
    const tz1 = (z0 > z1 ? (z0 > z2 ? z0 : z2) : (z1 > z2 ? z1 : z2)) + eps;

    let ix0 = Math.floor((tx0 - minX) * invDx);
    let ix1 = Math.floor((tx1 - minX) * invDx);
    let iy0 = Math.floor((ty0 - minY) * invDy);
    let iy1 = Math.floor((ty1 - minY) * invDy);
    let iz0 = Math.floor((tz0 - minZ) * invDz);
    let iz1 = Math.floor((tz1 - minZ) * invDz);
    if (ix0 < 0) ix0 = 0; else if (ix0 >= nx) ix0 = nx - 1;
    if (ix1 < 0) ix1 = 0; else if (ix1 >= nx) ix1 = nx - 1;
    if (iy0 < 0) iy0 = 0; else if (iy0 >= ny) iy0 = ny - 1;
    if (iy1 < 0) iy1 = 0; else if (iy1 >= ny) iy1 = ny - 1;
    if (iz0 < 0) iz0 = 0; else if (iz0 >= nz) iz0 = nz - 1;
    if (iz1 < 0) iz1 = 0; else if (iz1 >= nz) iz1 = nz - 1;

    for (let iz = iz0; iz <= iz1; iz += 1) {
      const zOff = iz * ny;
      for (let iy = iy0; iy <= iy1; iy += 1) {
        const yOff = (zOff + iy) * nx;
        for (let ix = ix0; ix <= ix1; ix += 1) {
          counts[yOff + ix] += 1;
        }
      }
    }
  }

  const offsets = new Int32Array(cellCount + 1);
  let totalRefs = 0;
  for (let c = 0; c < cellCount; c += 1) {
    offsets[c] = totalRefs;
    totalRefs += counts[c];
  }
  offsets[cellCount] = totalRefs;

  const cursor = new Int32Array(cellCount);
  cursor.set(offsets.subarray(0, cellCount));
  const tris = new Int32Array(totalRefs);

  for (let t = 0; t < triCount; t += 1) {
    const t3 = t * 3;
    const o0 = (idxArr ? idxArr[t3] : t3) * 3;
    const o1 = (idxArr ? idxArr[t3 + 1] : t3 + 1) * 3;
    const o2 = (idxArr ? idxArr[t3 + 2] : t3 + 2) * 3;
    const x0 = posArr[o0], y0 = posArr[o0 + 1], z0 = posArr[o0 + 2];
    const x1 = posArr[o1], y1 = posArr[o1 + 1], z1 = posArr[o1 + 2];
    const x2 = posArr[o2], y2 = posArr[o2 + 1], z2 = posArr[o2 + 2];

    const tx0 = (x0 < x1 ? (x0 < x2 ? x0 : x2) : (x1 < x2 ? x1 : x2)) - eps;
    const tx1 = (x0 > x1 ? (x0 > x2 ? x0 : x2) : (x1 > x2 ? x1 : x2)) + eps;
    const ty0 = (y0 < y1 ? (y0 < y2 ? y0 : y2) : (y1 < y2 ? y1 : y2)) - eps;
    const ty1 = (y0 > y1 ? (y0 > y2 ? y0 : y2) : (y1 > y2 ? y1 : y2)) + eps;
    const tz0 = (z0 < z1 ? (z0 < z2 ? z0 : z2) : (z1 < z2 ? z1 : z2)) - eps;
    const tz1 = (z0 > z1 ? (z0 > z2 ? z0 : z2) : (z1 > z2 ? z1 : z2)) + eps;

    let ix0 = Math.floor((tx0 - minX) * invDx);
    let ix1 = Math.floor((tx1 - minX) * invDx);
    let iy0 = Math.floor((ty0 - minY) * invDy);
    let iy1 = Math.floor((ty1 - minY) * invDy);
    let iz0 = Math.floor((tz0 - minZ) * invDz);
    let iz1 = Math.floor((tz1 - minZ) * invDz);
    if (ix0 < 0) ix0 = 0; else if (ix0 >= nx) ix0 = nx - 1;
    if (ix1 < 0) ix1 = 0; else if (ix1 >= nx) ix1 = nx - 1;
    if (iy0 < 0) iy0 = 0; else if (iy0 >= ny) iy0 = ny - 1;
    if (iy1 < 0) iy1 = 0; else if (iy1 >= ny) iy1 = ny - 1;
    if (iz0 < 0) iz0 = 0; else if (iz0 >= nz) iz0 = nz - 1;
    if (iz1 < 0) iz1 = 0; else if (iz1 >= nz) iz1 = nz - 1;

    for (let iz = iz0; iz <= iz1; iz += 1) {
      const zOff = iz * ny;
      for (let iy = iy0; iy <= iy1; iy += 1) {
        const yOff = (zOff + iy) * nx;
        for (let ix = ix0; ix <= ix1; ix += 1) {
          tris[cursor[yOff + ix]++] = t;
        }
      }
    }
  }

  const grid = {
    posArr,
    idxArr,
    triCount,
    minX, minY, minZ,
    maxX, maxY, maxZ,
    nx, ny, nz,
    invDx, invDy, invDz,
    cellDx: sizeX / nx,
    cellDy: sizeY / ny,
    cellDz: sizeZ / nz,
    offsets,
    tris,
    triStamp: new Uint32Array(triCount),
    queryStamp: 0
  };
  if (!geo.userData) geo.userData = {};
  geo.userData.__spatialGrid = grid;
  return grid;
}

function raycastSpatialMesh(mesh, raycaster, best) {
  const grid = getMeshSpatialGrid(mesh);
  if (!grid) return best;

  _spInvMat.copy(mesh.matrixWorld).invert();
  _spLocalOrigin.copy(raycaster.ray.origin).applyMatrix4(_spInvMat);
  const lox = _spLocalOrigin.x;
  const loy = _spLocalOrigin.y;
  const loz = _spLocalOrigin.z;

  const me = _spInvMat.elements;
  const rdx = raycaster.ray.direction.x;
  const rdy = raycaster.ray.direction.y;
  const rdz = raycaster.ray.direction.z;
  let ldx = me[0] * rdx + me[4] * rdy + me[8] * rdz;
  let ldy = me[1] * rdx + me[5] * rdy + me[9] * rdz;
  let ldz = me[2] * rdx + me[6] * rdy + me[10] * rdz;
  const dirScale = Math.hypot(ldx, ldy, ldz);
  if (!(dirScale > 1e-12)) return best;
  ldx /= dirScale;
  ldy /= dirScale;
  ldz /= dirScale;

  const tLocalMin = Math.max(0, Number.isFinite(raycaster.near) ? raycaster.near : 0) * dirScale;
  const farLimit = best ? best.distance : (Number.isFinite(raycaster.far) ? raycaster.far : Infinity);
  const tLocalMax = Number.isFinite(farLimit) ? farLimit * dirScale : Infinity;

  const {
    posArr, idxArr, minX, minY, minZ, maxX, maxY, maxZ,
    nx, ny, nz, invDx, invDy, invDz, cellDx, cellDy, cellDz,
    offsets, tris, triStamp
  } = grid;

  let tEnter = tLocalMin;
  let tExit = tLocalMax;

  if (Math.abs(ldx) < 1e-12) {
    if (lox < minX || lox > maxX) return best;
  } else {
    const inv = 1 / ldx;
    let t0 = (minX - lox) * inv;
    let t1 = (maxX - lox) * inv;
    if (t0 > t1) { const tmp = t0; t0 = t1; t1 = tmp; }
    if (t0 > tEnter) tEnter = t0;
    if (t1 < tExit) tExit = t1;
    if (tEnter > tExit) return best;
  }
  if (Math.abs(ldy) < 1e-12) {
    if (loy < minY || loy > maxY) return best;
  } else {
    const inv = 1 / ldy;
    let t0 = (minY - loy) * inv;
    let t1 = (maxY - loy) * inv;
    if (t0 > t1) { const tmp = t0; t0 = t1; t1 = tmp; }
    if (t0 > tEnter) tEnter = t0;
    if (t1 < tExit) tExit = t1;
    if (tEnter > tExit) return best;
  }
  if (Math.abs(ldz) < 1e-12) {
    if (loz < minZ || loz > maxZ) return best;
  } else {
    const inv = 1 / ldz;
    let t0 = (minZ - loz) * inv;
    let t1 = (maxZ - loz) * inv;
    if (t0 > t1) { const tmp = t0; t0 = t1; t1 = tmp; }
    if (t0 > tEnter) tEnter = t0;
    if (t1 < tExit) tExit = t1;
    if (tEnter > tExit) return best;
  }

  let stamp = (grid.queryStamp + 1) >>> 0;
  if (stamp === 0) {
    triStamp.fill(0);
    stamp = 1;
  }
  grid.queryStamp = stamp;

  const sx = lox + ldx * tEnter;
  const sy = loy + ldy * tEnter;
  const sz = loz + ldz * tEnter;
  let ix = Math.floor((sx - minX) * invDx);
  let iy = Math.floor((sy - minY) * invDy);
  let iz = Math.floor((sz - minZ) * invDz);
  if (ix < 0) ix = 0; else if (ix >= nx) ix = nx - 1;
  if (iy < 0) iy = 0; else if (iy >= ny) iy = ny - 1;
  if (iz < 0) iz = 0; else if (iz >= nz) iz = nz - 1;

  let stepX = 0, tDeltaX = Infinity, tMaxX = Infinity;
  if (ldx > 1e-12) {
    stepX = 1;
    tDeltaX = cellDx / ldx;
    tMaxX = tEnter + ((minX + (ix + 1) * cellDx) - sx) / ldx;
  } else if (ldx < -1e-12) {
    stepX = -1;
    tDeltaX = -cellDx / ldx;
    tMaxX = tEnter + ((minX + ix * cellDx) - sx) / ldx;
  }
  let stepY = 0, tDeltaY = Infinity, tMaxY = Infinity;
  if (ldy > 1e-12) {
    stepY = 1;
    tDeltaY = cellDy / ldy;
    tMaxY = tEnter + ((minY + (iy + 1) * cellDy) - sy) / ldy;
  } else if (ldy < -1e-12) {
    stepY = -1;
    tDeltaY = -cellDy / ldy;
    tMaxY = tEnter + ((minY + iy * cellDy) - sy) / ldy;
  }
  let stepZ = 0, tDeltaZ = Infinity, tMaxZ = Infinity;
  if (ldz > 1e-12) {
    stepZ = 1;
    tDeltaZ = cellDz / ldz;
    tMaxZ = tEnter + ((minZ + (iz + 1) * cellDz) - sz) / ldz;
  } else if (ldz < -1e-12) {
    stepZ = -1;
    tDeltaZ = -cellDz / ldz;
    tMaxZ = tEnter + ((minZ + iz * cellDz) - sz) / ldz;
  }

  let bestLocalT = tLocalMax;
  let bestTri = -1;

  while (true) {
    const cell = (iz * ny + iy) * nx + ix;
    const start = offsets[cell];
    const end = offsets[cell + 1];
    for (let k = start; k < end; k += 1) {
      const tri = tris[k];
      if (triStamp[tri] === stamp) continue;
      triStamp[tri] = stamp;

      const t3 = tri * 3;
      const o0 = (idxArr ? idxArr[t3] : t3) * 3;
      const o1 = (idxArr ? idxArr[t3 + 1] : t3 + 1) * 3;
      const o2 = (idxArr ? idxArr[t3 + 2] : t3 + 2) * 3;
      const x0 = posArr[o0], y0 = posArr[o0 + 1], z0 = posArr[o0 + 2];
      const e1x = posArr[o1] - x0, e1y = posArr[o1 + 1] - y0, e1z = posArr[o1 + 2] - z0;
      const e2x = posArr[o2] - x0, e2y = posArr[o2 + 1] - y0, e2z = posArr[o2 + 2] - z0;

      const px = ldy * e2z - ldz * e2y;
      const py = ldz * e2x - ldx * e2z;
      const pz = ldx * e2y - ldy * e2x;
      const det = e1x * px + e1y * py + e1z * pz;
      if (det > -1e-12 && det < 1e-12) continue;
      const invDet = 1 / det;
      const tx = lox - x0, ty = loy - y0, tz = loz - z0;
      const u = (tx * px + ty * py + tz * pz) * invDet;
      if (u < -1e-7 || u > 1 + 1e-7) continue;
      const qx = ty * e1z - tz * e1y;
      const qy = tz * e1x - tx * e1z;
      const qz = tx * e1y - ty * e1x;
      const v = (ldx * qx + ldy * qy + ldz * qz) * invDet;
      if (v < -1e-7 || u + v > 1 + 1e-7) continue;
      const tHit = (e2x * qx + e2y * qy + e2z * qz) * invDet;
      if (tHit >= tLocalMin && tHit < bestLocalT) {
        bestLocalT = tHit;
        bestTri = tri;
      }
    }

    const tNext = tMaxX < tMaxY ? (tMaxX < tMaxZ ? tMaxX : tMaxZ) : (tMaxY < tMaxZ ? tMaxY : tMaxZ);
    if ((bestTri >= 0 && tNext > bestLocalT + 1e-6) || tNext > tExit + 1e-6) break;
    if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
      ix += stepX;
      if (ix < 0 || ix >= nx) break;
      tMaxX += tDeltaX;
    } else if (tMaxY <= tMaxZ) {
      iy += stepY;
      if (iy < 0 || iy >= ny) break;
      tMaxY += tDeltaY;
    } else {
      iz += stepZ;
      if (iz < 0 || iz >= nz) break;
      tMaxZ += tDeltaZ;
    }
  }

  if (bestTri < 0) return best;

  const t3 = bestTri * 3;
  const o0 = (idxArr ? idxArr[t3] : t3) * 3;
  const o1 = (idxArr ? idxArr[t3 + 1] : t3 + 1) * 3;
  const o2 = (idxArr ? idxArr[t3 + 2] : t3 + 2) * 3;
  const x0 = posArr[o0], y0 = posArr[o0 + 1], z0 = posArr[o0 + 2];
  const e1x = posArr[o1] - x0, e1y = posArr[o1 + 1] - y0, e1z = posArr[o1 + 2] - z0;
  const e2x = posArr[o2] - x0, e2y = posArr[o2 + 1] - y0, e2z = posArr[o2 + 2] - z0;
  let fnx = e1y * e2z - e1z * e2y;
  let fny = e1z * e2x - e1x * e2z;
  let fnz = e1x * e2y - e1y * e2x;
  const fnLen = Math.hypot(fnx, fny, fnz) || 1;
  fnx /= fnLen; fny /= fnLen; fnz /= fnLen;

  const worldPt = new THREE.Vector3(
    lox + ldx * bestLocalT,
    loy + ldy * bestLocalT,
    loz + ldz * bestLocalT
  ).applyMatrix4(mesh.matrixWorld);
  return {
    point: worldPt,
    distance: bestLocalT / dirScale,
    face: { normal: new THREE.Vector3(fnx, fny, fnz) },
    faceIndex: bestTri,
    object: mesh
  };
}

function collectRaycastMeshes(targets) {
  const meshes = [];
  for (let i = 0; i < targets.length; i += 1) {
    const t = targets[i];
    if (!t) continue;
    t.updateMatrixWorld(true);
    t.traverse((child) => {
      if (child.isMesh && child.geometry) meshes.push(child);
    });
  }
  return meshes;
}

function raycastSpatialMeshes(raycaster, meshes) {
  let best = null;
  for (let i = 0; i < meshes.length; i += 1) {
    best = raycastSpatialMesh(meshes[i], raycaster, best);
  }
  return best ? [best] : [];
}

function raycastSpatialTargets(raycaster, targets) {
  const meshes = collectRaycastMeshes(targets);
  return raycastSpatialMeshes(raycaster, meshes);
}

/* ------------------------------ surface projection helpers ------------------------------ */

function withDoubleSideTargets(targets, fn) {
  const saved = [];
  const visit = (obj) => {
    if (!obj) return;
    obj.traverse((child) => {
      if (!child.isMesh || !child.material) return;
      const mats = Array.isArray(child.material) ? child.material : [child.material];
      for (const m of mats) {
        if (m && m.side !== THREE.DoubleSide) {
          saved.push([m, m.side]);
          m.side = THREE.DoubleSide;
        }
      }
    });
  };
  for (const t of targets) visit(t);
  try {
    return fn();
  } finally {
    for (const [m, side] of saved) m.side = side;
  }
}

/**
 * Project a subdivided UV patch cleanly onto curved target bodywork meshes so
 * decals and painted livery stripes wrap seamlessly with ZERO buried vertices
 * and ZERO floating gaps.
 */
function makeConformingPatchGeometry(raycaster, targets, {
  uSteps = 14,
  vSteps = 6,
  sampleRay,
  offset = 0.0032,
  offsetAlongNegDir = true
}) {
  const cols = uSteps + 1;
  const rows = vSteps + 1;
  const positions = new Float32Array(cols * rows * 3);
  const uvs = new Float32Array(cols * rows * 2);
  const indices = [];
  const negDir = new THREE.Vector3();
  const hitNorm = new THREE.Vector3();
  let rayMisses = 0;
  const targetMeshes = collectRaycastMeshes(targets);

  for (let iv = 0; iv < rows; iv += 1) {
    const v = iv / vSteps;
    for (let iu = 0; iu < cols; iu += 1) {
      const u = iu / uSteps;
      const spec = sampleRay(u, v);
      raycaster.set(spec.origin, spec.dir);
      const hits = raycastSpatialMeshes(raycaster, targetMeshes);
      let px, py, pz;
      if (hits.length > 0) {
        const hit = hits[0];
        negDir.copy(spec.dir).negate().normalize();
        if (offsetAlongNegDir) {
          px = hit.point.x + negDir.x * offset;
          py = hit.point.y + negDir.y * offset;
          pz = hit.point.z + negDir.z * offset;
        } else {
          if (hit.face && hit.face.normal) {
            hitNorm.copy(hit.face.normal).transformDirection(hit.object.matrixWorld).normalize();
            if (hitNorm.dot(negDir) < 0) hitNorm.negate();
            hitNorm.multiplyScalar(0.55).addScaledVector(negDir, 0.45).normalize();
          } else {
            hitNorm.copy(negDir);
          }
          px = hit.point.x + hitNorm.x * offset;
          py = hit.point.y + hitNorm.y * offset;
          pz = hit.point.z + hitNorm.z * offset;
        }
      } else {
        rayMisses += 1;
        px = spec.fallback.x;
        py = spec.fallback.y;
        pz = spec.fallback.z;
      }
      const idx = (iv * cols + iu) * 3;
      positions[idx] = px;
      positions[idx + 1] = py;
      positions[idx + 2] = pz;
      const uvIdx = (iv * cols + iu) * 2;
      uvs[uvIdx] = u;
      uvs[uvIdx + 1] = v;
    }
  }

  for (let iv = 0; iv < vSteps; iv += 1) {
    for (let iu = 0; iu < uSteps; iu += 1) {
      const a = iv * cols + iu;
      const b = a + 1;
      const c = (iv + 1) * cols + iu + 1;
      const d = (iv + 1) * cols + iu;
      indices.push(a, b, c, a, c, d);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  geo.userData.rayMisses = rayMisses;
  geo.userData.rayTotal = cols * rows;
  return geo;
}

/** Measure exact world-space AABB of an object (works for baked & fallback meshes). */
function measureObjectBox(obj) {
  const box = new THREE.Box3();
  if (!obj) return box;
  obj.updateMatrixWorld(true);
  box.setFromObject(obj);
  return box;
}

/* ------------------------------ high-DPI 2026 livery & UI textures ------------------------------ */

function makeTextMaterial(key, width, height, draw, { side = THREE.FrontSide } = {}) {
  if (CAR.decalCache.has(key)) return CAR.decalCache.get(key);
  const canvas = makeCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (ctx.clearRect) ctx.clearRect(0, 0, width, height);
  draw(ctx, width, height);
  const texture = canvasTexture(canvas);
  const material = new THREE.MeshBasicMaterial({
    map: texture,
    transparent: true,
    depthWrite: false,
    toneMapped: false,
    side,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2
  });
  CAR.decalCache.set(key, material);
  return material;
}

function makeDecal(material, width, height, { position, rotation = [0, 0, 0], renderOrder = 3 }) {
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(width, height), material);
  mesh.position.set(position[0], position[1], position[2]);
  mesh.rotation.set(rotation[0], rotation[1], rotation[2]);
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.renderOrder = renderOrder;
  mesh.userData.isDecal = true;
  return mesh;
}

/** Bold forward-slanted 2026 racing number #26 on Glacier Pearl White nose upper deck. */
function textMaterialNumberNose() {
  return makeTextMaterial('number-nose-26', 512, 512, (ctx, w, h) => {
    ctx.save();
    ctx.translate(w * 0.5, h * 0.5);
    // Crisp technical micro-stripe framing above and below.
    ctx.fillStyle = 'rgba(18, 206, 188, 0.96)';
    ctx.fillRect(-165, -188, 330, 10);
    ctx.fillStyle = 'rgba(220, 32, 22, 0.98)';
    ctx.fillRect(-145, 162, 290, 12);

    if (ctx.transform) ctx.transform(1, 0, -0.18, 1, 0, 0);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '900 295px "Arial Narrow", "Helvetica Neue", Arial, sans-serif';
    // Deep saturated racing crimson-vermilion offset speed shadow.
    ctx.fillStyle = 'rgba(220, 32, 22, 0.96)';
    ctx.fillText('26', 11, -2);
    // Deep Midnight Blue crisp primary number (high contrast against pearl white nose).
    ctx.fillStyle = 'rgba(10, 22, 42, 0.98)';
    ctx.fillText('26', 0, -10);

    if (ctx.transform) ctx.transform(1, 0, 0.18, 1, 0, 0);
    ctx.fillStyle = 'rgba(12, 24, 44, 0.85)';
    ctx.font = '700 32px ui-monospace, "SF Mono", monospace';
    ctx.fillText('FS-26  ·  WORKS', 0, 206);
    ctx.restore();
  });
}

/** High-DPI sidepod wordmark conformed smoothly along Deep Midnight Blue flanks. */
function textMaterialSidepod(side) {
  return makeTextMaterial('sidepod-26-' + side, 1024, 256, (ctx, w, h) => {
    ctx.save();
    // Slanted aero Vermilion + Electric Teal dynamic speed slashes.
    ctx.beginPath();
    ctx.moveTo(28, 198);
    ctx.lineTo(132, 34);
    ctx.lineTo(176, 34);
    ctx.lineTo(72, 198);
    if (ctx.closePath) ctx.closePath();
    ctx.fillStyle = 'rgba(220, 32, 22, 0.98)';
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(86, 198);
    ctx.lineTo(190, 34);
    ctx.lineTo(206, 34);
    ctx.lineTo(102, 198);
    if (ctx.closePath) ctx.closePath();
    ctx.fillStyle = 'rgba(18, 208, 190, 0.96)';
    ctx.fill();

    // Primary Glacier Pearl White italic wordmark.
    ctx.save();
    if (ctx.transform) ctx.transform(1, 0, -0.16, 1, 0, 0);
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(236, 242, 250, 0.97)';
    ctx.font = '900 132px "Arial Narrow", "Helvetica Neue", Arial, sans-serif';
    ctx.fillText('FS-26', 252, 108);
    ctx.restore();

    // Sharp underline & 2026 technical spec caption.
    ctx.fillStyle = 'rgba(18, 208, 190, 0.95)';
    ctx.fillRect(222, 174, 340, 6);
    ctx.fillStyle = 'rgba(220, 32, 22, 0.97)';
    ctx.fillRect(574, 174, 150, 6);
    ctx.fillStyle = 'rgba(222, 232, 245, 0.80)';
    ctx.font = '700 30px ui-monospace, "SF Mono", monospace';
    ctx.fillText('ACTIVE AERO  ·  50/50 HYBRID', 224, 214);

    // Bold trailing #26 accent badge.
    ctx.save();
    if (ctx.transform) ctx.transform(1, 0, -0.16, 1, 0, 0);
    ctx.fillStyle = 'rgba(220, 32, 22, 0.97)';
    ctx.font = '900 176px "Arial Narrow", "Helvetica Neue", Arial, sans-serif';
    ctx.fillText('26', 782, 128);
    ctx.restore();
    ctx.restore();
  });
}

/** Rear wing upper active-flap rear face wordmark (moves with 2026 active aero!). */
function textMaterialRearWingFlap() {
  return makeTextMaterial('rear-wing-flap-26', 1024, 256, (ctx, w, h) => {
    ctx.save();
    ctx.fillStyle = 'rgba(220, 32, 22, 0.98)';
    ctx.fillRect(46, 28, 120, 12);
    ctx.fillRect(w - 166, 28, 120, 12);
    ctx.fillStyle = 'rgba(18, 208, 190, 0.96)';
    ctx.fillRect(46, h - 40, 120, 10);
    ctx.fillRect(w - 166, h - 40, 120, 10);

    ctx.translate(w * 0.5, h * 0.52);
    if (ctx.transform) ctx.transform(1, 0, -0.15, 1, 0, 0);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(240, 246, 252, 0.97)';
    ctx.font = '900 174px "Arial Narrow", "Helvetica Neue", Arial, sans-serif';
    ctx.fillText('FS-26', 0, 0);
    ctx.restore();
  });
}

/** Front wing endplate outer-wall technical ACTIVE AERO micro-stencil. */
function textMaterialFrontEndplate() {
  return makeTextMaterial('fw-ep-26', 512, 256, (ctx, w, h) => {
    ctx.save();
    ctx.fillStyle = 'rgba(18, 208, 190, 0.95)';
    ctx.fillRect(36, 44, 150, 10);
    ctx.fillStyle = 'rgba(220, 32, 22, 0.98)';
    ctx.fillRect(198, 44, 88, 10);
    ctx.fillStyle = 'rgba(238, 244, 252, 0.95)';
    ctx.font = '800 54px "Arial Narrow", "Helvetica Neue", Arial, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillText('ACTIVE AERO', 36, 122);
    ctx.fillStyle = 'rgba(18, 208, 190, 0.90)';
    ctx.font = '700 32px ui-monospace, "SF Mono", monospace';
    ctx.fillText('X-MODE  //  FS-26', 36, 186);
    ctx.restore();
  });
}

/** Rear wing flared endplate outer-wall graphic. */
function textMaterialRearEndplate() {
  return makeTextMaterial('rw-ep-26', 512, 512, (ctx, w, h) => {
    ctx.save();
    ctx.fillStyle = 'rgba(18, 208, 190, 0.95)';
    ctx.fillRect(62, 58, 388, 12);
    ctx.fillStyle = 'rgba(220, 32, 22, 0.98)';
    ctx.fillRect(62, 424, 388, 14);
    ctx.translate(w * 0.5, h * 0.44);
    if (ctx.transform) ctx.transform(1, 0, -0.14, 1, 0, 0);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(240, 246, 252, 0.97)';
    ctx.font = '900 220px "Arial Narrow", "Helvetica Neue", Arial, sans-serif';
    ctx.fillText('26', 0, -12);
    if (ctx.transform) ctx.transform(1, 0, 0.14, 1, 0, 0);
    ctx.fillStyle = 'rgba(18, 208, 190, 0.92)';
    ctx.font = '800 44px "Arial Narrow", "Helvetica Neue", Arial, sans-serif';
    ctx.fillText('ACTIVE AERO', 0, 142);
    ctx.restore();
  });
}

/** Shark fin bold #26 graphic. */
function textMaterialFinNumber() {
  return makeTextMaterial('fin-number-26', 512, 384, (ctx, w, h) => {
    ctx.save();
    ctx.fillStyle = 'rgba(18, 208, 190, 0.96)';
    ctx.fillRect(72, 46, 368, 12);
    ctx.translate(w * 0.5, h * 0.54);
    if (ctx.transform) ctx.transform(1, 0, -0.16, 1, 0, 0);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(220, 32, 22, 0.98)';
    ctx.font = '900 220px "Arial Narrow", "Helvetica Neue", Arial, sans-serif';
    ctx.fillText('26', 8, 6);
    ctx.fillStyle = 'rgba(240, 246, 252, 0.97)';
    ctx.fillText('26', 0, 0);
    ctx.restore();
  });
}

/** Authentic FIA cockpit shoulder safety badges: Yellow ERS HV lightning triangle + Red N/E circles. */
function textMaterialMarshalBadges() {
  return makeTextMaterial('marshal-badges-26', 512, 192, (ctx, w, h) => {
    ctx.save();
    // 1. Yellow ERS High-Voltage Warning Triangle.
    ctx.beginPath();
    ctx.moveTo(96, 26);
    ctx.lineTo(164, 150);
    ctx.lineTo(28, 150);
    if (ctx.closePath) ctx.closePath();
    ctx.fillStyle = '#f5d21a';
    ctx.fill();
    ctx.lineWidth = 8;
    ctx.strokeStyle = '#111418';
    ctx.stroke();
    // Lightning bolt inside triangle.
    ctx.beginPath();
    ctx.moveTo(104, 56);
    ctx.lineTo(82, 100);
    ctx.lineTo(102, 100);
    ctx.lineTo(88, 138);
    ctx.lineTo(118, 92);
    ctx.lineTo(98, 92);
    if (ctx.closePath) ctx.closePath();
    ctx.fillStyle = '#111418';
    ctx.fill();

    // 2. Red 'N' (Neutral) marshal circle.
    ctx.beginPath();
    ctx.arc(258, 96, 54, 0, TAU);
    ctx.fillStyle = '#e5251a';
    ctx.fill();
    ctx.lineWidth = 7;
    ctx.strokeStyle = '#f4f8fc';
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '900 66px "Helvetica Neue", Arial, sans-serif';
    ctx.fillText('N', 258, 98);

    // 3. Red 'E' (Fire Extinguisher) marshal circle.
    ctx.beginPath();
    ctx.arc(406, 96, 54, 0, TAU);
    ctx.fillStyle = '#e5251a';
    ctx.fill();
    ctx.lineWidth = 7;
    ctx.strokeStyle = '#f4f8fc';
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.fillText('E', 406, 98);
    ctx.restore();
  });
}

function createSteeringOledTexture() {
  const canvas = makeCanvas(256, 128);
  const ctx = canvas.getContext('2d');
  if (ctx.clearRect) ctx.clearRect(0, 0, 256, 128);
  ctx.fillStyle = '#070b12';
  ctx.fillRect(0, 0, 256, 128);
  // Top RGB RPM shift LED bar.
  for (let i = 0; i < 15; i += 1) {
    ctx.fillStyle = i < 5 ? '#18e06c' : i < 10 ? '#ff321e' : '#2ea8ff';
    ctx.fillRect(10 + i * 16, 6, 11, 10);
  }
  // Divider grid lines.
  ctx.fillStyle = 'rgba(20, 216, 196, 0.35)';
  ctx.fillRect(8, 24, 240, 2);
  ctx.fillRect(88, 28, 2, 72);
  ctx.fillRect(168, 28, 2, 72);
  // Center gear display.
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#eef6ff';
  ctx.font = '900 56px ui-monospace, monospace';
  ctx.fillText('6', 128, 66);
  // Left speed / delta.
  ctx.fillStyle = '#14d8c4';
  ctx.font = '700 22px ui-monospace, monospace';
  ctx.fillText('318', 46, 52);
  ctx.fillStyle = '#40e87a';
  ctx.font = '700 15px ui-monospace, monospace';
  ctx.fillText('-0.14', 46, 82);
  // Right ERS / X-MODE active aero status.
  ctx.fillStyle = '#f5d21a';
  ctx.font = '700 18px ui-monospace, monospace';
  ctx.fillText('92%', 212, 52);
  ctx.fillStyle = '#ff5436';
  ctx.font = '700 14px ui-monospace, monospace';
  ctx.fillText('X-AERO', 212, 82);
  // Bottom ERS deploy bar.
  ctx.fillStyle = '#162230';
  ctx.fillRect(12, 106, 232, 14);
  ctx.fillStyle = '#14d8c4';
  ctx.fillRect(12, 106, 208, 14);

  const tex = canvasTexture(canvas);
  if (tex) {
    if (!tex.userData) tex.userData = {};
    tex.userData.shared = true;
  }
  return tex;
}

/** High-DPI per-build instanceMaterial for F1 butterfly steering wheel telemetry OLED screen (reuses cached TEX.steeringOled). */
function makeSteeringOledMaterial() {
  let tex = null;
  if (typeof TEX !== 'undefined' && TEX) {
    if (!TEX.steeringOled) TEX.steeringOled = createSteeringOledTexture();
    tex = TEX.steeringOled;
  } else {
    tex = createSteeringOledTexture();
  }
  return instanceMaterial(new THREE.MeshBasicMaterial({
    map: tex,
    toneMapped: false
  }));
}

function createRadiatorCoreTexture() {
  const canvas = makeCanvas(256, 256);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#090c10';
  ctx.fillRect(0, 0, 256, 256);
  // Fine horizontal aluminum cooling tubes + vertical corrugated louver fins.
  ctx.fillStyle = 'rgba(72, 82, 96, 0.55)';
  for (let y = 0; y < 256; y += 8) {
    ctx.fillRect(0, y, 256, 2);
  }
  ctx.fillStyle = 'rgba(42, 49, 58, 0.50)';
  for (let x = 0; x < 256; x += 6) {
    ctx.fillRect(x, 0, 2, 256);
  }
  ctx.fillStyle = 'rgba(5, 7, 10, 0.45)';
  for (let y = 3; y < 256; y += 8) {
    ctx.fillRect(0, y, 256, 3);
  }
  const tex = canvasTexture(canvas, { repeat: [3, 2] });
  if (tex) {
    if (!tex.userData) tex.userData = {};
    tex.userData.shared = true;
  }
  return tex;
}

/** Per-build instanceMaterial for slanted dark metallic radiator honeycomb core inside sidepod ducts (reuses cached TEX.radiatorCore). */
function makeRadiatorCoreMaterial() {
  let tex = null;
  if (typeof TEX !== 'undefined' && TEX) {
    if (!TEX.radiatorCore) TEX.radiatorCore = createRadiatorCoreTexture();
    tex = TEX.radiatorCore;
  } else {
    tex = createRadiatorCoreTexture();
  }
  return instanceMaterial(new THREE.MeshStandardMaterial({
    color: 0x20262e,
    map: tex,
    roughness: 0.58,
    metalness: 0.72,
    envMapIntensity: 0.35,
    side: THREE.DoubleSide
  }));
}

/* ------------------------------ bespoke 2026 sub-component builders ------------------------------ */

/** Sculpted modern 2026 F1 Bell HP77 / W17 aero helmet + balaclava + flush carbon HANS yoke + flat 3-inch harness. */
function buildAeroHelmetAssembly(cx, cy) {
  const group = new THREE.Group();
  group.name = 'driver-helmet-assembly';

  const sstep = (a, b, x) => {
    const t = clamp((x - a) / (b - a), 0, 1);
    return t * t * (3 - 2 * t);
  };

  // Eyeport parametric envelope (Bell HP77 curved brow + subtle nose-bridge dip + swept temple corners).
  const EYE_THETA_MAX = 1.04; // +/- 59.6 deg panoramic wrap-around past temples
  const eyePhiTop = (th) => {
    const u = th / EYE_THETA_MAX;
    return 0.338 - 0.026 * u * u;
  };
  const eyePhiBot = (th) => {
    const u = th / EYE_THETA_MAX;
    return -0.022 + 0.026 * Math.exp(-Math.pow(th / 0.34, 2)) + 0.028 * u * u;
  };
  const evalEyeRadius = (th, ph) => {
    const pTop = eyePhiTop(th);
    const pBot = eyePhiBot(th);
    const pMid = 0.5 * (pTop + pBot);
    const pHalf = Math.max(0.01, 0.5 * (pTop - pBot));
    const nu = th / EYE_THETA_MAX;
    const nv = (ph - pMid) / pHalf;
    return Math.pow(Math.pow(Math.abs(nu), 3.4) + Math.pow(Math.abs(nv), 3.4), 1 / 3.4);
  };

  // Single authoritative Bell HP77 parametric shell evaluator (theta=0 -> +X front, +theta -> +Z right, phi -> -Y..+Y).
  const evalHelmetRaw = (theta, phi, withEyeRecess = true) => {
    const cPhi = Math.cos(phi);
    const sPhi = Math.sin(phi);
    const cTh = Math.cos(theta);
    const sTh = Math.sin(theta);

    let rx = 0.123 * cPhi * cTh;
    let ry = 0.117 * sPhi;
    let rz = 0.103 * cPhi * sTh;

    // Sleek aero forehead rake above eyeport brow into domed crown.
    if (cTh > 0 && sPhi > 0.30) {
      rx -= 0.008 * cTh * (sPhi - 0.30);
    }

    // Tapered angular F1 jawline, forward duckbill chin-bar & crisp lower chin aero spoiler lip.
    if (sPhi < 0.08) {
      const jawT = clamp((0.08 - sPhi) / 0.68, 0, 1);
      const fwdT = clamp((cTh + 0.10) / 1.10, 0, 1);
      rz *= (1 - 0.175 * jawT * (0.42 + 0.58 * fwdT));
      if (cTh > 0.05) {
        const cf = clamp((cTh - 0.05) / 0.95, 0, 1);
        const chinFwd = Math.pow(cf, 1.32) * Math.sin(clamp((0.08 - sPhi) / 0.78, 0, 1) * Math.PI * 0.86);
        rx += 0.025 * chinFwd;
        ry -= 0.005 * chinFwd;
        // Crisp lower chin aero lip ridge.
        const lipW = Math.pow(cf, 1.55) * Math.exp(-Math.pow((sPhi + 0.44) / 0.11, 2));
        rx += 0.0075 * lipW;
      }
    }

    // Subtle FIA 8860 flat cheek planes & temple contour.
    if (Math.abs(sTh) > 0.56 && sPhi < 0.30) {
      const cheekW = Math.pow((Math.abs(sTh) - 0.56) / 0.44, 1.25) * clamp((0.30 - sPhi) / 0.58, 0, 1);
      rz *= (1 - 0.052 * cheekW);
    }

    // Integrated swept rear Bell HP77 aerodynamic diffuser spoiler (-X, upper-mid back).
    if (cTh < -0.22 && sPhi > 0.04 && sPhi < 0.62) {
      const rearFwd = Math.pow(clamp((-cTh - 0.22) / 0.78, 0, 1), 1.42);
      const rearVert = Math.sin(clamp((sPhi - 0.04) / 0.58, 0, 1) * Math.PI);
      const spW = rearFwd * rearVert;
      // Twin subtle aero flow channels on the upper rear diffuser winglet.
      const ridge = 1 + 0.14 * Math.exp(-Math.pow((Math.abs(sTh) - 0.34) / 0.14, 2));
      rx -= 0.026 * spW * ridge;
      ry += 0.0095 * spW * ridge;
    }

    // Recessed panoramic eyeport pocket so mirror visor seats cleanly inside the shell (never pasted on top).
    if (withEyeRecess && Math.abs(theta) < EYE_THETA_MAX * 1.12 && phi > -0.10 && phi < 0.42) {
      const rEye = evalEyeRadius(theta, phi);
      if (rEye < 1.04) {
        const rec = 0.0046 * sstep(1.04, 0.88, rEye);
        rx -= rec * cTh * cPhi;
        rz -= rec * sTh * cPhi;
      }
    }

    return [rx, ry, rz];
  };

  const evalHelmetOffset = (theta, phi, offset = 0, withEyeRecess = true) => {
    const p = evalHelmetRaw(theta, phi, withEyeRecess);
    if (offset === 0) return p;
    const eps = 0.0035;
    const pt1 = evalHelmetRaw(theta + eps, phi, withEyeRecess);
    const pt0 = evalHelmetRaw(theta - eps, phi, withEyeRecess);
    const pp1 = evalHelmetRaw(theta, Math.min(Math.PI * 0.495, phi + eps), withEyeRecess);
    const pp0 = evalHelmetRaw(theta, Math.max(-Math.PI * 0.48, phi - eps), withEyeRecess);
    const dtx = pt1[0] - pt0[0], dty = pt1[1] - pt0[1], dtz = pt1[2] - pt0[2];
    const dpx = pp1[0] - pp0[0], dpy = pp1[1] - pp0[1], dpz = pp1[2] - pp0[2];
    // dP/dphi x dP/dtheta = (+Y) x (+Z) = +X outward at front center.
    let nx = dpy * dtz - dpz * dty;
    let ny = dpz * dtx - dpx * dtz;
    let nz = dpx * dty - dpy * dtx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    return [p[0] + nx * offset, p[1] + ny * offset, p[2] + nz * offset, nx, ny, nz];
  };

  // Build outward-wound curved surface patch directly on the parametric helmet surface.
  const makeHelmetPatch = ({ uSteps, vSteps, evalThetaPhi, offset = 0.0014, withEyeRecess = true }) => {
    const pos = [];
    const uvs = [];
    const idx = [];
    const stride = uSteps + 1;
    for (let iv = 0; iv <= vSteps; iv += 1) {
      const v = iv / vSteps;
      for (let iu = 0; iu <= uSteps; iu += 1) {
        const u = iu / uSteps;
        const [th, ph] = evalThetaPhi(u, v);
        const pt = evalHelmetOffset(th, ph, offset, withEyeRecess);
        pos.push(pt[0], pt[1], pt[2]);
        uvs.push(u, v);
      }
    }
    for (let iv = 0; iv < vSteps; iv += 1) {
      for (let iu = 0; iu < uSteps; iu += 1) {
        const a = iv * stride + iu;
        const b = a + 1;
        const d = (iv + 1) * stride + iu;
        const e = d + 1;
        idx.push(a, e, b, a, d, e);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    return geo;
  };

  // 1. High-res main Glacier Pearl Bell HP77 carbon helmet shell (segU=48, segV=32).
  {
    const segU = 48;
    const segV = 32;
    const positions = [];
    const uvs = [];
    const indices = [];
    for (let iv = 0; iv <= segV; iv += 1) {
      const v = iv / segV;
      const phi = -Math.PI * 0.43 + v * Math.PI * 0.925;
      for (let iu = 0; iu <= segU; iu += 1) {
        const u = iu / segU;
        const theta = -Math.PI + u * TAU;
        const [rx, ry, rz] = evalHelmetRaw(theta, phi, true);
        positions.push(rx, ry, rz);
        uvs.push(u, v);
      }
    }
    const stride = segU + 1;
    for (let iv = 0; iv < segV; iv += 1) {
      for (let iu = 0; iu < segU; iu += 1) {
        const a = iv * stride + iu;
        const b = a + 1;
        const d = (iv + 1) * stride + iu;
        const e = d + 1;
        indices.push(a, e, b, a, d, e);
      }
    }
    const helmetGeo = new THREE.BufferGeometry();
    helmetGeo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    helmetGeo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    helmetGeo.setIndex(indices);
    helmetGeo.computeVertexNormals();
    const shellMesh = new THREE.Mesh(helmetGeo, MAT.helmet);
    shellMesh.position.set(cx, cy, 0);
    group.add(shellMesh);
  }

  // Helper mapping normalized unit-square (su, sv in [-1, 1]) cleanly onto rounded superellipse (p=3.4) with zero sharp corners.
  const mapEyeSuperellipse = (su, sv, scale = 1.0) => {
    const rMax = Math.max(Math.abs(su), Math.abs(sv));
    if (rMax < 1e-6) {
      const pMid = 0.5 * (eyePhiTop(0) + eyePhiBot(0));
      return [0, pMid];
    }
    const rP = Math.pow(Math.pow(Math.abs(su), 3.4) + Math.pow(Math.abs(sv), 3.4), 1 / 3.4);
    const k = (rMax / rP) * scale;
    const th = su * k * EYE_THETA_MAX;
    const pTop = eyePhiTop(th);
    const pBot = eyePhiBot(th);
    const ph = 0.5 * (pTop + pBot) + sv * k * 0.5 * (pTop - pBot);
    return [th, ph];
  };

  // 2. Wrap-around curved panoramic iridescent mirror visor (MAT.visir) seamlessly bridging recessed eyeport.
  const visorGeo = makeHelmetPatch({
    uSteps: 32,
    vSteps: 12,
    offset: 0.0010,
    withEyeRecess: false,
    evalThetaPhi: (u, v) => mapEyeSuperellipse((u - 0.5) * 2, (v - 0.5) * 2, 0.965)
  });
  const visorMesh = new THREE.Mesh(visorGeo, MAT.visir);
  visorMesh.position.set(cx, cy, 0);
  group.add(visorMesh);

  // 3. Dark rubber eyeport gasket ring + recessed chin air-intake vent (merged MAT.alcantara).
  const rubberParts = [];
  {
    const ringSegs = 64;
    const rPos = [];
    const rIdx = [];
    const rScales = [0.945, 1.055];
    for (let ring = 0; ring < 2; ring += 1) {
      const sc = rScales[ring];
      for (let i = 0; i <= ringSegs; i += 1) {
        const ang = (i / ringSegs) * TAU;
        const ca = Math.cos(ang);
        const sa = Math.sin(ang);
        const denom = Math.pow(Math.pow(Math.abs(ca), 3.4) + Math.pow(Math.abs(sa), 3.4), 1 / 3.4);
        const su = (ca / denom) * sc;
        const sv = (sa / denom) * sc;
        const th = su * EYE_THETA_MAX;
        const pTop = eyePhiTop(th);
        const pBot = eyePhiBot(th);
        const ph = 0.5 * (pTop + pBot) + sv * 0.5 * (pTop - pBot);
        const pt = evalHelmetOffset(th, ph, ring === 0 ? 0.0015 : 0.0020, false);
        rPos.push(pt[0], pt[1], pt[2]);
      }
    }
    const stride = ringSegs + 1;
    for (let i = 0; i < ringSegs; i += 1) {
      const a = i;
      const b = i + 1;
      const d = stride + i;
      const e = d + 1;
      // ang goes +su -> +sv (CCW in (theta,phi)), so outward band is (a, b, e), (a, e, d).
      rIdx.push(a, b, e, a, e, d);
    }
    const gasketGeo = new THREE.BufferGeometry();
    gasketGeo.setAttribute('position', new THREE.Float32BufferAttribute(rPos, 3));
    gasketGeo.setIndex(rIdx);
    gasketGeo.computeVertexNormals();
    rubberParts.push(gasketGeo);

    // Recessed trapezoidal chin-bar air intake vent.
    const chinVentGeo = makeHelmetPatch({
      uSteps: 10,
      vSteps: 4,
      offset: 0.0018,
      withEyeRecess: true,
      evalThetaPhi: (u, v) => {
        const halfTh = lerp(0.24, 0.17, v);
        const th = (u - 0.5) * 2 * halfTh;
        const ph = lerp(-0.33, -0.19, v) + 0.015 * Math.cos(th * 4);
        return [th, ph];
      }
    });
    rubberParts.push(chinVentGeo);
  }
  const helmetTrimDark = new THREE.Mesh(mergeBufferGeometries(rubberParts), MAT.alcantara);
  helmetTrimDark.position.set(cx, cy, 0);
  group.add(helmetTrimDark);

  // 4. Lower matte-carbon chin aero spoiler lip strip conformed flush along bottom front jaw.
  const chinLipGeo = makeHelmetPatch({
    uSteps: 18,
    vSteps: 3,
    offset: 0.0018,
    withEyeRecess: true,
    evalThetaPhi: (u, v) => {
      const th = (u - 0.5) * 1.32;
      const arch = 0.045 * Math.pow(th / 0.66, 2);
      const ph = lerp(-0.48, -0.37, v) + arch;
      return [th, ph];
    }
  });
  const chinLipMesh = new THREE.Mesh(chinLipGeo, MAT.carbonMatte);
  chinLipMesh.position.set(cx, cy, 0);
  group.add(chinLipMesh);

  // 5. Surface-conformed works helmet livery: Deep Midnight Navy Zylon brow + crown sweep + cheek swooshes (ZERO protruding fins!).
  const navyParts = [];
  // FIA 8860 Zylon ballistic top visor brow strip.
  navyParts.push(makeHelmetPatch({
    uSteps: 26,
    vSteps: 4,
    offset: 0.0022,
    withEyeRecess: false,
    evalThetaPhi: (u, v) => {
      const th = (u - 0.5) * 2 * 0.94;
      const pTop = eyePhiTop(th);
      const ph = lerp(pTop - 0.056, pTop + 0.012, v);
      return [th, ph];
    }
  }));
  // Sleek Midnight Navy crown-to-rear-diffuser racing band flush on helmet dome.
  navyParts.push(makeHelmetPatch({
    uSteps: 10,
    vSteps: 24,
    offset: 0.0013,
    withEyeRecess: true,
    evalThetaPhi: (u, v) => {
      // Sweeps from forehead (phi=0.45, theta=0) over top crown (phi=PI/2) down rear spoiler (phi=0.14, theta=PI).
      const arc = lerp(0.42, Math.PI - 0.16, v);
      const halfZ = lerp(0.030, 0.048, Math.sin(v * Math.PI * 0.85)) * (v > 0.78 ? lerp(1.0, 0.72, (v - 0.78) / 0.22) : 1.0);
      const zOff = (u - 0.5) * 2 * halfZ;
      const cxA = Math.cos(arc);
      const cyA = Math.sin(arc);
      const th = Math.atan2(zOff, cxA * 0.123);
      const ph = Math.atan2(cyA * 0.117, Math.hypot(cxA * 0.123, zOff));
      return [th, ph];
    }
  }));
  // Swept Midnight Navy side-cheek & rear diffuser livery swooshes (L & R, flush 1.3 mm).
  for (const sign of [-1, 1]) {
    navyParts.push(makeHelmetPatch({
      uSteps: 18,
      vSteps: 4,
      offset: 0.0013,
      withEyeRecess: true,
      evalThetaPhi: (u, v) => {
        const thAbs = lerp(0.96, 2.84, u);
        const th = sign > 0 ? thAbs : -lerp(2.84, 0.96, u);
        const uu = sign > 0 ? u : (1 - u);
        const phCenter = lerp(-0.14, 0.20, Math.pow(uu, 0.85)) + 0.045 * Math.sin(uu * Math.PI);
        const halfH = lerp(0.075, 0.135, Math.sin(uu * Math.PI * 0.82)) * (1 - 0.35 * uu);
        return [th, phCenter + (v - 0.5) * 2 * halfH];
      }
    }));
  }
  const helmetNavy = new THREE.Mesh(mergeBufferGeometries(navyParts), MAT.paintDeep);
  helmetNavy.position.set(cx, cy, 0);
  group.add(helmetNavy);

  // 6. Signal Vermilion razor-thin Zylon brow accent + twin crown pinstripes + rear spoiler edge (flush 1.7 mm).
  const redParts = [];
  redParts.push(makeHelmetPatch({
    uSteps: 24,
    vSteps: 2,
    offset: 0.0024,
    withEyeRecess: false,
    evalThetaPhi: (u, v) => {
      const th = (u - 0.5) * 2 * 0.92;
      const pTop = eyePhiTop(th);
      const ph = lerp(pTop + 0.008, pTop + 0.034, v);
      return [th, ph];
    }
  }));
  for (const sign of [-1, 1]) {
    redParts.push(makeHelmetPatch({
      uSteps: 16,
      vSteps: 2,
      offset: 0.0017,
      withEyeRecess: true,
      evalThetaPhi: (u, v) => {
        const thAbs = lerp(0.88, 2.92, u);
        const th = sign > 0 ? thAbs : -lerp(2.92, 0.88, u);
        const uu = sign > 0 ? u : (1 - u);
        const phBase = lerp(-0.04, 0.31, Math.pow(uu, 0.82)) + 0.040 * Math.sin(uu * Math.PI);
        return [th, phBase + (v - 0.5) * 0.044];
      }
    }));
  }
  const helmetRed = new THREE.Mesh(mergeBufferGeometries(redParts), MAT.paintAccent);
  helmetRed.position.set(cx, cy, 0);
  group.add(helmetRed);

  // 7. Electric Ice Teal subtle temple speed pinstripe (L & R, flush 1.6 mm).
  const tealParts = [];
  for (const sign of [-1, 1]) {
    tealParts.push(makeHelmetPatch({
      uSteps: 14,
      vSteps: 2,
      offset: 0.0016,
      withEyeRecess: true,
      evalThetaPhi: (u, v) => {
        const thAbs = lerp(1.06, 2.68, u);
        const th = sign > 0 ? thAbs : -lerp(2.68, 1.06, u);
        const uu = sign > 0 ? u : (1 - u);
        const phBase = lerp(-0.22, 0.09, Math.pow(uu, 0.9)) + 0.032 * Math.sin(uu * Math.PI);
        return [th, phBase + (v - 0.5) * 0.030];
      }
    }));
  }
  const helmetTeal = new THREE.Mesh(mergeBufferGeometries(tealParts), MAT.paintTeal);
  helmetTeal.position.set(cx, cy, 0);
  group.add(helmetTeal);

  // 8. Machined brushed-titanium circular visor pivot discs flush at left/right temple hinges (+ harness chest buckles merged below).
  const tiHardware = [];
  for (const sign of [-1, 1]) {
    const pt = evalHelmetOffset(sign * 1.08, 0.145, 0.0018, false);
    const disc = new THREE.CylinderGeometry(0.0095, 0.0102, 0.0040, 14);
    const nVec = new THREE.Vector3(pt[3], pt[4], pt[5]).normalize();
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), nVec);
    disc.applyQuaternion(q);
    disc.translate(cx + pt[0], cy + pt[1], pt[2]);
    tiHardware.push(disc);
  }

  // 9. Fireproof dark Nomex balaclava neck bridging cleanly from inside helmet skirt down into race-suit collar.
  const neckGeo = makeLoftGeometry([
    { x: cx - 0.056, w: 0.052, y0: cy - 0.168, y1: cy - 0.072, e: 0.72 },
    { x: cx - 0.008, w: 0.058, y0: cy - 0.172, y1: cy - 0.074, e: 0.74 },
    { x: cx + 0.044, w: 0.048, y0: cy - 0.164, y1: cy - 0.080, e: 0.72 }
  ], { segments: 12 });
  group.add(new THREE.Mesh(neckGeo, MAT.alcantara));

  // 10. Matte fireproof Nomex dark-navy race-suit shoulders & reclined upper chest seated snugly INSIDE cockpit tub (max |z| = 0.150).
  const suitMat = instanceMaterial(new THREE.MeshStandardMaterial({
    color: 0x0e1a2e,
    metalness: 0.02,
    roughness: 0.92,
    envMapIntensity: 0.16
  }));
  const suitSections = [
    { dx: -0.145, w: 0.132, y0: cy - 0.265, y1: cy - 0.132, e: 0.62 },
    { dx: -0.035, w: 0.150, y0: cy - 0.295, y1: cy - 0.128, e: 0.60 },
    { dx:  0.065, w: 0.144, y0: cy - 0.335, y1: cy - 0.166, e: 0.62 },
    { dx:  0.175, w: 0.130, y0: cy - 0.375, y1: cy - 0.226, e: 0.64 },
    { dx:  0.255, w: 0.114, y0: cy - 0.405, y1: cy - 0.278, e: 0.68 }
  ];
  // Exact analytical superellipse top surface of suitGeo so HANS yoke & Vermilion harness sit 100% PROUD on top (ZERO burying!).
  const evalSuitSection = (dx) => {
    if (dx <= suitSections[0].dx) return suitSections[0];
    for (let i = 0; i < suitSections.length - 1; i += 1) {
      if (dx <= suitSections[i + 1].dx) {
        const s0 = suitSections[i];
        const s1 = suitSections[i + 1];
        const t = (dx - s0.dx) / (s1.dx - s0.dx);
        return {
          w: lerp(s0.w, s1.w, t),
          y0: lerp(s0.y0, s1.y0, t),
          y1: lerp(s0.y1, s1.y1, t),
          e: lerp(s0.e, s1.e, t)
        };
      }
    }
    return suitSections[suitSections.length - 1];
  };
  const shoulderTopY = (dx, az) => {
    const s = evalSuitSection(dx);
    const yMid = 0.5 * (s.y0 + s.y1);
    const halfH = 0.5 * (s.y1 - s.y0);
    const u = clamp(Math.abs(az) / Math.max(0.01, s.w), 0, 0.985);
    return yMid + halfH * Math.pow(Math.max(0, 1 - Math.pow(u, 2 / s.e)), s.e * 0.5);
  };
  const shoulderRoll = (dx, az, sign) => {
    const eps = 0.006;
    const dy = shoulderTopY(dx, az + eps) - shoulderTopY(dx, Math.max(0, az - eps));
    return -sign * Math.atan2(dy, 2 * eps);
  };
  const suitGeo = makeLoftGeometry(
    suitSections.map((s) => ({ x: cx + s.dx, w: s.w, y0: s.y0, y1: s.y1, e: s.e })),
    { segments: 20 }
  );
  group.add(new THREE.Mesh(suitGeo, suitMat));

  // Helper to loft a flat anatomical ribbon/blade (HANS yoke blades & flat 3-inch harness straps) cleanly over the shoulders.
  const makeFlatRibbonLoft = (samples, { segs = 22 } = {}) => {
    // Each sample: { x, y, z, halfW, thick, roll } where ribbon lies in XZ/sloped-shoulder plane.
    const pos = [];
    const idx = [];
    const ring = 8; // flat beveled rectangular belt section
    // Flat beveled rectangular belt section (CCW in (U, V) so (a, an, bn) yields provably outward normals).
    const prof = [
      [ 1.0, -0.35], [ 1.0,  0.35], [ 0.88,  0.50], [-0.88,  0.50],
      [-1.0,  0.35], [-1.0, -0.35], [-0.88, -0.50], [ 0.88, -0.50]
    ];
    const evalSample = (t) => {
      const f = clamp(t, 0, 1) * (samples.length - 1);
      const i0 = Math.min(samples.length - 2, Math.floor(f));
      const a = f - i0;
      const s0 = samples[i0];
      const s1 = samples[i0 + 1];
      return {
        x: lerp(s0.x, s1.x, a),
        y: lerp(s0.y, s1.y, a),
        z: lerp(s0.z, s1.z, a),
        halfW: lerp(s0.halfW, s1.halfW, a),
        thick: lerp(s0.thick, s1.thick, a),
        roll: lerp(s0.roll || 0, s1.roll || 0, a)
      };
    };
    const pts = [];
    for (let i = 0; i <= segs; i += 1) pts.push(evalSample(i / segs));
    const tVec = new THREE.Vector3();
    const uVec = new THREE.Vector3();
    const vVec = new THREE.Vector3();
    const up = new THREE.Vector3(0, 1, 0);
    for (let i = 0; i <= segs; i += 1) {
      const pPrev = pts[Math.max(0, i - 1)];
      const pNext = pts[Math.min(segs, i + 1)];
      tVec.set(pNext.x - pPrev.x, pNext.y - pPrev.y, pNext.z - pPrev.z).normalize();
      uVec.crossVectors(up, tVec);
      if (uVec.lengthSq() < 1e-6) uVec.set(0, 0, 1);
      uVec.normalize();
      vVec.crossVectors(tVec, uVec).normalize();
      if (pts[i].roll) {
        const cr = Math.cos(pts[i].roll);
        const sr = Math.sin(pts[i].roll);
        const nu = uVec.clone().multiplyScalar(cr).addScaledVector(vVec, sr);
        const nv = vVec.clone().multiplyScalar(cr).addScaledVector(uVec, -sr);
        uVec.copy(nu);
        vVec.copy(nv);
      }
      if (new THREE.Vector3().crossVectors(uVec, vVec).dot(tVec) < 0) vVec.negate();
      for (let j = 0; j < ring; j += 1) {
        const pu = prof[j][0] * pts[i].halfW;
        const pv = prof[j][1] * pts[i].thick;
        pos.push(
          pts[i].x + uVec.x * pu + vVec.x * pv,
          pts[i].y + uVec.y * pu + vVec.y * pv,
          pts[i].z + uVec.z * pu + vVec.z * pv
        );
      }
    }
    for (let i = 0; i < segs; i += 1) {
      for (let j = 0; j < ring; j += 1) {
        const jn = (j + 1) % ring;
        const a = i * ring + j;
        const an = i * ring + jn;
        const b = (i + 1) * ring + j;
        const bn = (i + 1) * ring + jn;
        idx.push(a, an, bn, a, bn, b);
      }
    }
    // End caps
    const addCap = (ringIdx, fwd) => {
      const c = pts[ringIdx];
      const base = pos.length / 3;
      pos.push(c.x, c.y, c.z);
      for (let j = 0; j < ring; j += 1) {
        const s = (ringIdx * ring + j) * 3;
        pos.push(pos[s], pos[s + 1], pos[s + 2]);
      }
      for (let j = 0; j < ring; j += 1) {
        const jn = (j + 1) % ring;
        if (fwd) idx.push(base, base + 1 + j, base + 1 + jn);
        else idx.push(base, base + 1 + jn, base + 1 + j);
      }
    };
    addCap(0, false);
    addCap(segs, true);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    return geo;
  };

  // 11. Flush sculpted matte-carbon HANS yoke (rear neck collar + twin flat tapered shoulder blades resting flush on race suit).
  const hansParts = [];
  // Solid curved ergonomic matte-carbon rear collar cradling behind the Nomex neck (never floating pipes!).
  {
    const colPts = [];
    for (let i = 0; i <= 14; i += 1) {
      const s = (i / 14) * 2 - 1;
      const ang = s * Math.PI * 0.46;
      const r = 0.072;
      colPts.push(new THREE.Vector3(
        cx - 0.020 - Math.cos(ang) * r,
        cy - 0.112 + 0.022 * (1 - s * s),
        Math.sin(ang) * r
      ));
    }
    const collarGeo = makeAirfoilSweepGeometry(colPts, {
      segments: 20,
      profileSegs: 12,
      chordFn: (t) => lerp(0.028, 0.062, Math.sin(t * Math.PI)),
      thickFn: (t) => lerp(0.010, 0.015, Math.sin(t * Math.PI)),
      frameFn: () => ({ u: new THREE.Vector3(0, 1, 0) })
    });
    hansParts.push(collarGeo);
  }
  for (const sign of [-1, 1]) {
    const yokeBlade = makeFlatRibbonLoft([
      { x: cx - 0.085, y: shoulderTopY(-0.085, 0.068) + 0.007, z: sign * 0.068, halfW: 0.026, thick: 0.010, roll: shoulderRoll(-0.085, 0.068, sign) },
      { x: cx - 0.030, y: shoulderTopY(-0.030, 0.082) + 0.007, z: sign * 0.082, halfW: 0.030, thick: 0.0095, roll: shoulderRoll(-0.030, 0.082, sign) },
      { x: cx + 0.035, y: shoulderTopY(0.035, 0.082) + 0.006, z: sign * 0.082, halfW: 0.028, thick: 0.0085, roll: shoulderRoll(0.035, 0.082, sign) },
      { x: cx + 0.095, y: shoulderTopY(0.095, 0.075) + 0.005, z: sign * 0.075, halfW: 0.024, thick: 0.0065, roll: shoulderRoll(0.095, 0.075, sign) },
      { x: cx + 0.132, y: shoulderTopY(0.132, 0.070) + 0.003, z: sign * 0.070, halfW: 0.018, thick: 0.0035, roll: shoulderRoll(0.132, 0.070, sign) }
    ], { segs: 16 });
    hansParts.push(yokeBlade);
  }
  group.add(new THREE.Mesh(mergeBufferGeometries(hansParts), MAT.carbonMatte));

  // 12. Flat taut 3-inch (52 mm x 5 mm) Signal Vermilion harness straps proud ON TOP of HANS yokes & chest + brushed-titanium adjusters.
  const strapGeos = [];
  for (const sign of [-1, 1]) {
    const strap = makeFlatRibbonLoft([
      { x: cx - 0.125, y: shoulderTopY(-0.125, 0.062) + 0.011, z: sign * 0.062, halfW: 0.023, thick: 0.0050, roll: shoulderRoll(-0.125, 0.062, sign) },
      { x: cx - 0.035, y: shoulderTopY(-0.035, 0.080) + 0.014, z: sign * 0.080, halfW: 0.026, thick: 0.0052, roll: shoulderRoll(-0.035, 0.080, sign) },
      { x: cx + 0.040, y: shoulderTopY(0.040, 0.080) + 0.013, z: sign * 0.080, halfW: 0.026, thick: 0.0052, roll: shoulderRoll(0.040, 0.080, sign) },
      { x: cx + 0.110, y: shoulderTopY(0.110, 0.073) + 0.011, z: sign * 0.073, halfW: 0.026, thick: 0.0050, roll: shoulderRoll(0.110, 0.073, sign) },
      { x: cx + 0.185, y: shoulderTopY(0.185, 0.064) + 0.008, z: sign * 0.064, halfW: 0.025, thick: 0.0048, roll: shoulderRoll(0.185, 0.064, sign) },
      { x: cx + 0.240, y: shoulderTopY(0.240, 0.056) + 0.006, z: sign * 0.056, halfW: 0.024, thick: 0.0045, roll: shoulderRoll(0.240, 0.056, sign) }
    ], { segs: 20 });
    strapGeos.push(strap);

    // Brushed-titanium harness quick-adjuster buckle seated visibly ON TOP of the Vermilion chest strap.
    const bx = 0.095;
    const bz = 0.075;
    const buckle = new THREE.BoxGeometry(0.024, 0.007, 0.058);
    buckle.rotateZ(-0.52);
    buckle.rotateX(shoulderRoll(bx, bz, sign));
    buckle.translate(cx + bx, shoulderTopY(bx, bz) + 0.016, sign * bz);
    tiHardware.push(buckle);
  }
  group.add(new THREE.Mesh(mergeBufferGeometries(strapGeos), MAT.paintAccent));
  group.add(new THREE.Mesh(mergeBufferGeometries(tiHardware), MAT.titanium));

  return group;
}

/** Realistic rectangular 2026 F1 butterfly steering wheel with OLED screen, grips & rotary dials. */
function buildButterflySteeringWheel(wx, wy) {
  const steering = new THREE.Group();
  steering.name = 'steering-wheel';
  steering.position.set(wx, wy, 0);

  // Scalloped butterfly carbon chassis plate (YZ plane, extruded along X).
  const shape = new THREE.Shape();
  shape.moveTo(-0.132, 0.048);
  shape.quadraticCurveTo(-0.105, 0.074, -0.055, 0.072);
  shape.quadraticCurveTo(0, 0.062, 0.055, 0.072);
  shape.quadraticCurveTo(0.105, 0.074, 0.132, 0.048);
  shape.quadraticCurveTo(0.142, 0.0, 0.128, -0.056);
  shape.quadraticCurveTo(0.092, -0.074, 0.052, -0.062);
  shape.quadraticCurveTo(0, -0.048, -0.052, -0.062);
  shape.quadraticCurveTo(-0.092, -0.074, -0.128, -0.056);
  shape.quadraticCurveTo(-0.142, 0.0, -0.132, 0.048);
  shape.closePath();

  const plateGeo = new THREE.ExtrudeGeometry(shape, {
    depth: 0.018,
    bevelEnabled: true,
    bevelSize: 0.003,
    bevelThickness: 0.003,
    bevelSegments: 2,
    curveSegments: 10
  });
  plateGeo.translate(0, 0, -0.009);
  plateGeo.rotateY(Math.PI / 2); // face points -X toward driver, width along Z, height along Y

  // Ergonomic side grips & rear shift paddles merged with carbon wheel chassis.
  const gripParts = [plateGeo];
  for (const sign of [-1, 1]) {
    const grip = makeAirfoilSweepGeometry(
      [
        new THREE.Vector3(-0.002, 0.052, sign * 0.120),
        new THREE.Vector3(-0.006, 0.005, sign * 0.132),
        new THREE.Vector3(-0.002, -0.052, sign * 0.118)
      ],
      { segments: 12, profileSegs: 10, chordFn: 0.028, thickFn: 0.022 }
    );
    gripParts.push(grip);
    const paddle = makeTeardropPodGeometry(0.010, 0.026, 0.064, { segsX: 8, segsR: 8 });
    paddle.translate(0.018, 0.014, sign * 0.072);
    gripParts.push(paddle);
  }
  const wheelBody = new THREE.Mesh(mergeBufferGeometries(gripParts), MAT.carbonMatte);
  steering.add(wheelBody);

  // High-DPI Telemetry OLED screen facing -X toward the driver (per-build instanceMaterial).
  const oledGeo = new THREE.PlaneGeometry(0.092, 0.046);
  oledGeo.rotateY(-Math.PI / 2);
  const oled = new THREE.Mesh(oledGeo, makeSteeringOledMaterial());
  oled.position.set(-0.0135, 0.022, 0);
  steering.add(oled);

  // Colorful F1 rotary switches (vermilion & teal groups = 2 lean merged geometries).
  const dialR = [];
  const dialT = [];
  const addDial = (list, y, z, r = 0.0085) => {
    const g = new THREE.CylinderGeometry(r, r * 1.08, 0.009, 10);
    g.rotateZ(Math.PI / 2);
    g.translate(-0.015, y, z);
    list.push(g);
  };
  addDial(dialR, -0.026, -0.036, 0.0095);
  addDial(dialR, 0.036, -0.074, 0.0065);
  addDial(dialR, 0.012, 0.074, 0.0065);
  addDial(dialT, -0.026, 0.0, 0.010);
  addDial(dialT, -0.026, 0.036, 0.0095);
  addDial(dialT, 0.036, 0.074, 0.0065);
  addDial(dialT, 0.012, -0.074, 0.0065);

  steering.add(new THREE.Mesh(mergeBufferGeometries(dialR), MAT.paintAccent));
  steering.add(new THREE.Mesh(mergeBufferGeometries(dialT), MAT.paintTeal));

  return steering;
}

/** Build thin-walled 15-deg slash-cut heat-tinted Inconel central exhaust tailpipe. */
function buildExhaustAssembly(exX, exY) {
  const group = new THREE.Group();
  group.name = 'exhaust-assembly';
  const len = 0.16;
  const rOut = 0.051;
  const rIn = 0.0455;
  const segs = 28;
  const slash = 0.022; // 15-deg slash cut at rear (-X) tip

  const positions = [];
  const uvs = [];
  const indices = [];
  // 4 rings: 0=outer-front, 1=outer-rear(slash), 2=inner-rear(slash), 3=inner-front
  for (let ring = 0; ring < 4; ring += 1) {
    const isOuter = ring === 0 || ring === 1;
    const isRear = ring === 1 || ring === 2;
    const rad = isOuter ? rOut : rIn;
    for (let j = 0; j <= segs; j += 1) {
      const a = (j / segs) * TAU;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const xBase = isRear ? -len * 0.5 - sa * slash : len * 0.5;
      positions.push(exX + xBase, exY + sa * rad, ca * rad);
      uvs.push(j / segs, ring / 3);
    }
  }
  const stride = segs + 1;
  // Connect ring 0->1 (outer wall), 1->2 (lip rim), 2->3 (inner wall).
  for (let r = 0; r < 3; r += 1) {
    for (let j = 0; j < segs; j += 1) {
      const a = r * stride + j;
      const b = a + 1;
      const c = (r + 1) * stride + j + 1;
      const d = (r + 1) * stride + j;
      // Verified outward: ring 0 (+X) -> ring 1 (-X), +j goes (+Z -> +Y):
      // (+j)=(0,1,0), (+r)=(-1,0,0) -> (+j)x(+r) = (0,0,+1) OUTWARD!
      indices.push(a, b, c, a, c, d);
    }
  }
  const pipeGeo = new THREE.BufferGeometry();
  pipeGeo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  pipeGeo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  pipeGeo.setIndex(indices);
  pipeGeo.computeVertexNormals();
  group.add(new THREE.Mesh(pipeGeo, MAT.exhaust));

  // Recessed dark soot inner bore cap (per-build instanceMaterial).
  const sootMat = instanceMaterial(new THREE.MeshStandardMaterial({
    color: 0x050507,
    roughness: 0.98,
    metalness: 0.05,
    side: THREE.DoubleSide
  }));
  const boreGeo = new THREE.CircleGeometry(rIn - 0.001, 20);
  boreGeo.rotateY(-Math.PI / 2);
  const bore = new THREE.Mesh(boreGeo, sootMat);
  bore.position.set(exX - len * 0.12, exY, 0);
  bore.castShadow = false;
  group.add(bore);

  return group;
}

/* ------------------------------ 2026 F1 bodywork assembly ------------------------------ */

function buildBodywork(model) {
  const dims = model.dims;
  const { xF, xR, L, tf, tr, wF } = dims;
  const zF = tf * 0.5;
  const zR = tr * 0.5;

  // 2026 FIA F1 parametric coordinate anchors aligned exactly with locked L=3.40 FS01 asset pack (#31).
  const xCockpit = xF - 1.700;
  const cockpitY = 0.648;
  const xAirbox = xF - 2.060;

  // Front & rear wing parametric half-spans matching baked 2026 Art. C3.10 asset zone deformation.
  const frontSpanScale = (tf + 0.20) / 1.80;
  const fwEpZ = 0.672 * frontSpanScale;
  const fwOuterHalf = 0.900 * frontSpanScale;
  const rearWingHalfSpan = clamp(tr / 2 - 0.22, 0.44, 0.58);
  const rearSpanScale = rearWingHalfSpan / 0.535;
  const rwTopHalfZ = 0.535 * rearSpanScale;
  const floorHalfZ = clamp(Math.min(zF, zR) - 0.08, 0.64, 0.68);
  const floorParams = typeof fsFloorTransformParams === 'function' ? fsFloorTransformParams(dims) : null;
  const mapBodyX = (xRef) => {
    if (typeof fsMapBodyRearBridgeX === 'function') return fsMapBodyRearBridgeX(xRef, dims);
    const dFront = xF - 1.70;
    const dRear = xR + 1.70;
    if (xRef >= -0.58) return xRef + dFront;
    if (xRef <= -1.70) return xRef + dRear;
    const t = (xRef + 1.70) / 1.12;
    return xRef + dRear + (dFront - dRear) * t;
  };
  const mapFloorPt = (xRef, zRef) => {
    if (typeof fsMapFloorPoint === 'function') return fsMapFloorPoint(xRef, zRef, dims, floorParams);
    const dFront = xF - 1.70;
    const dRear = xR + 1.70;
    const t = clamp((xRef + 1.35) / 2.05, 0, 1);
    return { x: xRef + dRear + (dFront - dRear) * t, z: zRef };
  };
  let floorStayMisses = 0;
  let finTrimMisses = 0;
  let finDecalMisses = 0;

  const bodywork = new THREE.Group();
  bodywork.name = 'bodywork';

  const addBodyMesh = (mesh, { cast = true, receive = true } = {}) => {
    if (mesh.isMesh) {
      mesh.castShadow = cast;
      mesh.receiveShadow = receive;
    } else if (typeof mesh.traverse === 'function') {
      mesh.traverse((child) => {
        if (!child.isMesh) return;
        child.castShadow = cast;
        child.receiveShadow = receive;
      });
    }
    bodywork.add(mesh);
    return mesh;
  };

  const useAsset = typeof buildCarAssetGeometry === 'function';
  const makeAssetMesh = (partName, material, fallbackFn) => {
    if (useAsset) {
      try {
        const geo = buildCarAssetGeometry(partName, dims);
        if (geo) return new THREE.Mesh(geo, material);
      } catch (error) {
        if (typeof console !== 'undefined' && typeof console.warn === 'function') {
          console.warn('Car asset fallback for ' + partName + ':', error && error.message ? error.message : error);
        }
      }
    }
    return fallbackFn();
  };

  const ray = new THREE.Raycaster();
  const downDir = new THREE.Vector3(0, -1, 0);

  /* ============================= 1. BAKED 2026 CORE SHELLS ============================= */

  // 1a. Stepped flat floor + 2026 bargeboard floor boards + shallower diffuser.
  const floor = makeAssetMesh('floor-venturi', MAT.carbon, () => {
    const group = new THREE.Group();
    const floorPlan = [
      [xF - 0.55, 0.20],
      [xF - 0.72, floorHalfZ + 0.14],
      [xF - 1.25, floorHalfZ],
      [xR + 0.50, floorHalfZ],
      [xR + 0.34, 0.49],
      [xR - 0.34, 0.48]
    ];
    const pts = [];
    floorPlan.forEach(([x, z]) => pts.push(new THREE.Vector2(x, z)));
    for (let i = floorPlan.length - 1; i >= 0; i -= 1) pts.push(new THREE.Vector2(floorPlan[i][0], -floorPlan[i][1]));
    const floorGeo = new THREE.ExtrudeGeometry(new THREE.Shape(pts), { depth: 0.022, bevelEnabled: false, steps: 1 });
    floorGeo.rotateX(-Math.PI / 2);
    const slab = new THREE.Mesh(floorGeo, MAT.carbon);
    slab.position.y = 0.072;
    group.add(slab);
    const diffuserGeo = makeSweptAirfoilGeometry({
      spanSteps: 8,
      profileSegs: 12,
      sampleSection: (t) => ({ x: xR + 0.32, y: 0.095, z: (t - 0.5) * 0.96, chord: 0.68, thickness: 0.018, camber: 0.02, pitch: -0.24 })
    });
    group.add(new THREE.Mesh(diffuserGeo, MAT.carbon));
    for (const sign of [-1, 1]) {
      const vane = makeSweptAirfoilGeometry({
        spanSteps: 4,
        profileSegs: 10,
        sampleSection: (t) => ({
          x: xF - 0.78 - t * 0.06,
          y: 0.11 + t * 0.24,
          z: sign * (floorHalfZ + 0.12 - t * 0.04),
          chord: 0.36,
          thickness: 0.012,
          camber: 0.02,
          pitch: 0
        })
      });
      group.add(new THREE.Mesh(vane, MAT.carbon));
    }
    return group;
  });
  floor.name = 'floor-venturi';
  addBodyMesh(floor);

  // 1b. Slender duckbill 2026 nosecone & recessed-cockpit survival cell.
  const bodyProfiles = buildBodyworkProfiles(dims);
  const monocoque = makeAssetMesh('envelope-monocoque', MAT.paint, () =>
    makeLoftMesh(bodyProfiles.monocoque, MAT.paint, { segments: 36, exponent: 0.66 })
  );
  monocoque.name = 'envelope-monocoque';
  addBodyMesh(monocoque);

  // 1c. Reinforced 2026 roll hoop, hollow airbox, engine cover & tall shark fin.
  const engineCover = makeAssetMesh('envelope-engine-cover', MAT.paintDeep, () =>
    makeLoftMesh(bodyProfiles.engineCover, MAT.paintDeep, { segments: 28, exponent: 0.70 })
  );
  engineCover.name = 'envelope-engine-cover';
  addBodyMesh(engineCover);

  // 1d. Sculpted 2026 overbite shark-mouth & downwash sidepods.
  const sidepods = {};
  {
    const fallbackPodSections = [
      { x: xF - 1.26, w: 0.15, y0: 0.30, y1: 0.54, zc: 0.44, e: 0.72 },
      { x: xF - 1.65, w: 0.21, y0: 0.15, y1: 0.56, zc: 0.48, e: 0.66 },
      { x: xF - 2.30, w: 0.22, y0: 0.11, y1: 0.51, zc: 0.46, e: 0.66 },
      { x: xR + 0.55, w: 0.13, y0: 0.12, y1: 0.40, zc: 0.28, e: 0.74 },
      { x: xR + 0.15, w: 0.07, y0: 0.18, y1: 0.34, zc: 0.15, e: 0.84 }
    ];
    for (const sign of [-1, 1]) {
      const partName = sign > 0 ? 'sidepod-right' : 'sidepod-left';
      const podMesh = makeAssetMesh(partName, MAT.paintDeep, () => {
        const secs = fallbackPodSections.map((s) => ({
          x: s.x, w: s.w, y0: s.y0, y1: s.y1, zc: sign * s.zc, e: s.e
        }));
        return makeLoftMesh(secs, MAT.paintDeep, { segments: 30, exponent: 0.68 });
      });
      podMesh.name = partName;
      addBodyMesh(podMesh);
      sidepods[sign] = podMesh;
    }
  }

  // 1e. Slim 2026 gearbox & tapered rear crash/impact structure.
  const rearPackageExtension = Math.max(0, (L - 3.40) * 1.10);
  const gearbox = makeAssetMesh('envelope-gearbox', MAT.darkMetal, () => {
    const secs = [
      { x: xR + 0.55 + rearPackageExtension, w: 0.15, y0: 0.15, y1: 0.44, e: 0.74 },
      { x: xR + 0.10, w: 0.13, y0: 0.16, y1: 0.43, e: 0.74 },
      { x: xR - 0.08, w: 0.10, y0: 0.20, y1: 0.41, e: 0.80 }
    ];
    return makeLoftMesh(secs, MAT.darkMetal, { segments: 20 });
  });
  gearbox.name = 'envelope-gearbox';
  addBodyMesh(gearbox);

  const rearCarrier = makeAssetMesh('envelope-rear-carrier', MAT.carbonMatte, () => {
    const secs = [
      { x: xR - 0.04, w: 0.105, y0: 0.24, y1: 0.43, e: 0.76 },
      { x: xR - 0.32, w: 0.082, y0: 0.28, y1: 0.43, e: 0.78 },
      { x: xR - 0.55, w: 0.052, y0: 0.31, y1: 0.44, e: 0.82 }
    ];
    return makeLoftMesh(secs, MAT.carbonMatte, { segments: 20 });
  });
  rearCarrier.name = 'envelope-rear-carrier';
  addBodyMesh(rearCarrier);

  // Measure actual world bounds of baked core parts so every detail aligns cleanly.
  const monoBox = measureObjectBox(monocoque);
  const coverBox = measureObjectBox(engineCover);
  const rearCarrierBox = measureObjectBox(rearCarrier);
  const spRBox = measureObjectBox(sidepods[1]);
  const floorBox = measureObjectBox(floor);

  /* ============================= 2. FLOOR, DIFFUSER, EXHAUST & FIA LIGHTING ============================= */
  {
    // Tapered wood-composite central Jabroc floor plank aligned with 30mm F -> 45mm R rake (instanceMaterial).
    const plankMat = instanceMaterial(new THREE.MeshStandardMaterial({
      color: 0x5c4a35,
      roughness: 0.86,
      metalness: 0.06,
      envMapIntensity: 0.15
    }));
    const plankXFront = xF - 0.45;
    const plankXRear = xR + 0.40;
    const plankLen = Math.max(1.2, plankXFront - plankXRear);
    const plankMidX = (plankXFront + plankXRear) * 0.5;
    const plankYAt = (x) => lerp(0.045, 0.030, clamp((x - xR) / Math.max(1, L), 0, 1));
    const plankRake = Math.atan2(plankYAt(plankXFront) - plankYAt(plankXRear), plankLen);
    const plankGeo = new THREE.ExtrudeGeometry(roundedRectShape(plankLen, 0.29, 0.055), { depth: 0.008, bevelEnabled: false, steps: 1 });
    plankGeo.rotateX(-Math.PI / 2);
    const plank = new THREE.Mesh(plankGeo, plankMat);
    plank.name = 'floor-plank';
    plank.position.set(plankMidX, plankYAt(plankMidX) - 0.006, 0);
    plank.rotation.z = plankRake;
    addBodyMesh(plank, { cast: false });

    // 4 flush brushed-titanium skid/spark wear plates sharing 1 beveled geometry along plank rake.
    const skidGeo = new THREE.ExtrudeGeometry(roundedRectShape(0.11, 0.14, 0.016), { depth: 0.004, bevelEnabled: false });
    skidGeo.rotateX(-Math.PI / 2);
    const skidXs = [xF - 0.56, xF - 1.38, xR + 1.12, xR + 0.50];
    for (const sx of skidXs) {
      const plate = new THREE.Mesh(skidGeo, MAT.titanium);
      plate.position.set(sx, plankYAt(sx) - 0.0075, 0);
      plate.rotation.z = plankRake;
      addBodyMesh(plate, { cast: false });
    }

    // 4 curved vertical raw-carbon diffuser strakes (shaped along 2026 shallower diffuser ramp, shared geometry!).
    const strakeShape = new THREE.Shape();
    strakeShape.moveTo(0.0, 0.0);
    strakeShape.quadraticCurveTo(-0.28, 0.025, -0.58, 0.175);
    strakeShape.lineTo(-0.58, 0.095);
    strakeShape.quadraticCurveTo(-0.26, -0.005, 0.0, -0.026);
    strakeShape.closePath();
    const strakeGeo = new THREE.ExtrudeGeometry(strakeShape, {
      depth: 0.008,
      bevelEnabled: true,
      bevelSize: 0.0015,
      bevelThickness: 0.0015,
      bevelSegments: 1,
      curveSegments: 10
    });
    strakeGeo.translate(0, 0, -0.004);
    for (const sz of [-0.315, -0.145, 0.145, 0.315]) {
      const strake = new THREE.Mesh(strakeGeo, MAT.carbonRaw);
      const sp = mapFloorPt(-1.460, sz);
      strake.position.set(xR + 0.24, 0.092, sp.z);
      addBodyMesh(strake);
    }

    // Split top diffuser trailing Gurney lip framing the central starter-motor notch (|z| = 0.105..0.460).
    const diffGurneyR = makeSweptAirfoilGeometry({
      spanSteps: 6,
      profileSegs: 10,
      sampleSection: (t) => ({
        x: xR - 0.345,
        y: 0.286,
        z: mapFloorPt(-2.045, lerp(0.105, 0.460, t)).z,
        chord: 0.022,
        thickness: 0.006,
        camber: 0.0,
        pitch: -0.45
      })
    });
    addBodyMesh(new THREE.Mesh(mergeBufferGeometries([diffGurneyR, mirrorGeometryZ(diffGurneyR)]), MAT.carbon), { cast: false });

    // Machined floor-edge wing U-brackets (4 per side, shared geometry) + ultra-thin gunmetal rear floor stay rod.
    const bracketCurve = [
      new THREE.Vector3(0, 0.0, -0.014),
      new THREE.Vector3(0, 0.014, -0.007),
      new THREE.Vector3(0, 0.014, 0.007),
      new THREE.Vector3(0, 0.0, 0.014)
    ];
    const bracketGeo = makeAirfoilSweepGeometry(bracketCurve, {
      segments: 10,
      profileSegs: 8,
      chordFn: 0.018,
      thickFn: 0.004
    });
    const stayGeos = [];
    for (const sign of [-1, 1]) {
      for (let i = 0; i < 4; i += 1) {
        const bp = mapFloorPt(lerp(0.40, -1.12, i / 3), sign * 0.660);
        const br = new THREE.Mesh(bracketGeo, MAT.darkMetal);
        br.position.set(bp.x, 0.092, bp.z);
        addBodyMesh(br, { cast: false });
      }
      // Ultra-slim gunmetal dark-titanium rear floor stay rod anchored cleanly to deformed floor & sidepod flank.
      const fPt = mapFloorPt(-1.150, sign * 0.668);
      const podX = mapBodyX(-1.110);
      let podZ = sign * 0.375;
      ray.set(new THREE.Vector3(podX, 0.340, sign * 1.10), new THREE.Vector3(0, 0, -sign));
      const hits = raycastSpatialTargets(ray, [sidepods[sign]]);
      if (hits.length > 0) {
        podZ = hits[0].point.z - sign * 0.003;
      } else {
        floorStayMisses += 1;
      }
      const stayA = new THREE.Vector3(fPt.x, 0.115, fPt.z - sign * 0.004);
      const stayB = new THREE.Vector3(podX, 0.340, podZ);
      const stayMid = stayA.clone().lerp(stayB, 0.5);
      const stay = makeAirfoilSweepGeometry(
        [stayA, stayMid, stayB],
        { segments: 8, profileSegs: 8, chordFn: 0.0065, thickFn: 0.0038 }
      );
      stayGeos.push(stay);
    }
    const stayMesh = new THREE.Mesh(mergeBufferGeometries(stayGeos), MAT.carbon);
    stayMesh.name = 'rear-floor-stays';
    addBodyMesh(stayMesh, { cast: false });

    // Recessed rectangular FIA LED Rain Light seated flush inside rear-carrier bezel (xR-0.564, y=0.380).
    const rainX = xR - 0.564;
    const rainY = 0.380;
    const bezelGeo = new THREE.ExtrudeGeometry(roundedRectShape(0.062, 0.088, 0.010), { depth: 0.014, bevelEnabled: true, bevelSize: 0.0018, bevelThickness: 0.0018, bevelSegments: 1 });
    bezelGeo.rotateY(Math.PI / 2);
    const rainBezel = new THREE.Mesh(bezelGeo, MAT.carbonRaw);
    rainBezel.position.set(rainX - 0.006, rainY, 0);
    addBodyMesh(rainBezel, { cast: false });

    const ledGeo = new THREE.ExtrudeGeometry(roundedRectShape(0.048, 0.074, 0.006), { depth: 0.007, bevelEnabled: false });
    ledGeo.rotateY(Math.PI / 2);
    const rainLight = new THREE.Mesh(ledGeo, MAT.rainLight);
    rainLight.name = 'fia-rain-light';
    rainLight.position.set(rainX - 0.010, rainY, 0);
    addBodyMesh(rainLight, { cast: false });

    // Thin-walled slash-cut heat-tinted Inconel central exhaust exiting cleanly at (xR-0.47, 0.485, 0).
    addBodyMesh(buildExhaustAssembly(xR - 0.40, 0.485));
  }

  /* ============================= 3. 2026 ACTIVE FRONT WING (FIA ART. C3.10 — INBOARD EP + OUTBOARD STRUCTURES) ============================= */
  {
    const fwLead = xF + 1.022;
    const fwStatic = makeAssetMesh('front-wing-static', MAT.carbonWing, () => {
      const group = new THREE.Group();
      const mainGeo = makeSweptAirfoilGeometry({
        spanSteps: 22,
        profileSegs: 18,
        sampleSection: (t) => {
          const u = (t - 0.5) * 2;
          const az = Math.abs(u) * fwEpZ;
          return {
            x: fwLead - 0.390 * Math.max(0, Math.hypot(az, 0.060) - 0.060),
            y: 0.105 - 0.008 * Math.sin(Math.abs(u) * Math.PI) + 0.020 * u * u,
            z: u * fwEpZ,
            chord: lerp(0.285, 0.215, Math.abs(u)),
            thickness: 0.018,
            camber: 0.048,
            pitch: -0.095
          };
        }
      });
      group.add(new THREE.Mesh(mainGeo, MAT.carbonWing));
      const epProfile = [[0.0, 0.105], [0.34, 0.105], [0.36, 0.24], [0.16, 0.38], [0.02, 0.37], [-0.02, 0.20]];
      for (const sign of [-1, 1]) {
        group.add(makeEndplate(epProfile, 0.014, MAT.carbonWing, xF + 0.44, 0.0, sign * fwEpZ));
        // Wide cantilevered outboard footplate (|z|=fwEpZ -> fwOuterHalf) with upturned outer scroll rim.
        const fpGeo = makeSweptAirfoilGeometry({
          spanSteps: 8,
          profileSegs: 10,
          sampleSection: (t) => ({
            x: xF + 0.78 - t * 0.10,
            y: 0.110 + Math.pow(t, 2.4) * 0.082,
            z: sign * lerp(fwEpZ - 0.03, fwOuterHalf, t),
            chord: lerp(0.32, 0.22, t),
            thickness: 0.011,
            camber: 0.0,
            pitch: 0.0
          })
        });
        group.add(new THREE.Mesh(fpGeo, MAT.carbonWing));
        // Cantilevered outboard diveplane winglet spanning above footplate.
        const dpGeo = makeSweptAirfoilGeometry({
          spanSteps: 8,
          profileSegs: 10,
          sampleSection: (t) => ({
            x: xF + 0.74 - t * 0.08,
            y: lerp(0.228, 0.284, Math.pow(t, 0.9)),
            z: sign * lerp(fwEpZ, fwOuterHalf - 0.024 * frontSpanScale, t),
            chord: lerp(0.24, 0.17, t),
            thickness: 0.012,
            camber: 0.03,
            pitch: -0.06
          })
        });
        group.add(new THREE.Mesh(dpGeo, MAT.carbonWing));
        const pylonGeo = makeAirfoilSweepGeometry(
          [
            new THREE.Vector3(xF + 0.85, 0.105, sign * 0.065),
            new THREE.Vector3(xF + 0.83, 0.162, sign * 0.068)
          ],
          { segments: 8, profileSegs: 10, chordFn: 0.16, thickFn: 0.011 }
        );
        group.add(new THREE.Mesh(pylonGeo, MAT.carbonMatte));
      }
      return group;
    });
    fwStatic.name = 'front-wing-static';
    addBodyMesh(fwStatic);

    // Probe actual razor-slim W17 nose half-width across the active front flap zone (#41: halfW <= 0.114 at xF+0.35..0.74)!
    let noseHalfZInFlapZone = 0.114;
    if (monocoque.isMesh && monocoque.geometry && monocoque.geometry.attributes.position) {
      const mPos = monocoque.geometry.attributes.position;
      for (let i = 0; i < mPos.count; i += 1) {
        const mx = mPos.getX(i);
        const my = mPos.getY(i);
        if (mx >= xF + 0.35 && mx <= xF + 0.75 && my >= 0.11 && my <= 0.30) {
          noseHalfZInFlapZone = Math.max(noseHalfZInFlapZone, Math.abs(mPos.getZ(i)));
        }
      }
    }
    // 2026 FIA Art. C3.10 + W17 slim nose: tuck active flaps cleanly to ~0.132..0.654 * frontSpanScale!
    const flapInnerZ = Math.max(0.132 * frontSpanScale, noseHalfZInFlapZone + 0.016);
    const flapOuterZ = Math.max(flapInnerZ + 0.24, 0.654 * frontSpanScale);

    // Shared miniature teardrop flap-adjuster pod + slot-gap separator bracket geometries.
    const fwAdjusterPodGeo = makeTeardropPodGeometry(0.064, 0.016, 0.014, { segsX: 12, segsR: 10, flatBottom: 0.35 });
    const fwSeparatorGeo = makeAirfoilSweepGeometry(
      [new THREE.Vector3(0, -0.010, 0), new THREE.Vector3(-0.004, 0.011, 0)],
      { segments: 4, profileSegs: 8, chordFn: 0.020, thickFn: 0.0038 }
    );

    const buildSweptSplitFrontFlap = ({
      name,
      pivotX,
      pivotY,
      baseAngle,
      innerZ,
      outerZ,
      chordInner,
      chordOuter,
      thickness,
      sweepBack,
      riseOuterY,
      addGurney = false,
      addAdjusters = false
    }) => {
      const pivot = new THREE.Group();
      pivot.name = name;
      pivot.position.set(pivotX, pivotY, 0);
      pivot.rotation.z = baseAngle;

      const evalSweepX = (t) => -sweepBack * Math.pow(t, 1.08);
      const evalRiseY = (t) => riseOuterY * Math.pow(t, 1.15) + 0.004 * Math.sin(t * Math.PI);

      const rightGeo = makeSweptAirfoilGeometry({
        spanSteps: 16,
        profileSegs: 18,
        sampleSection: (t) => {
          const z = lerp(innerZ, outerZ, t);
          const chord = lerp(chordInner, chordOuter, t);
          return { x: evalSweepX(t), y: evalRiseY(t), z, chord, thickness, camber: 0.055, pitch: 0.0 };
        }
      });
      const leftGeo = mirrorGeometryZ(rightGeo);
      pivot.add(new THREE.Mesh(mergeBufferGeometries([rightGeo, leftGeo]), MAT.carbonWing));

      if (addGurney) {
        // Sculpted Vermilion Gurney lip & razor-thin Electric Ice Teal pinstripe conformed along 23-deg swept TE.
        const gRight = makeSweptAirfoilGeometry({
          spanSteps: 14,
          profileSegs: 8,
          sampleSection: (t) => {
            const z = lerp(innerZ + 0.010, outerZ - 0.008, t);
            const chord = lerp(chordInner, chordOuter, t);
            const sweepX = evalSweepX(t) - chord + 0.013;
            const dy = evalRiseY(t) + 0.006;
            return { x: sweepX, y: dy, z, chord: 0.015, thickness: 0.0055, camber: 0, pitch: -0.35 };
          }
        });
        const gLeft = mirrorGeometryZ(gRight);
        pivot.add(new THREE.Mesh(mergeBufferGeometries([gRight, gLeft]), MAT.accentWing));

        const tRight = makeSweptAirfoilGeometry({
          spanSteps: 14,
          profileSegs: 8,
          sampleSection: (t) => {
            const z = lerp(innerZ + 0.016, outerZ - 0.010, t);
            const chord = lerp(chordInner, chordOuter, t);
            const sweepX = evalSweepX(t) - chord + 0.029;
            const dy = evalRiseY(t) + thickness * 0.44;
            return { x: sweepX, y: dy, z, chord: 0.011, thickness: 0.0030, camber: 0, pitch: -0.15 };
          }
        });
        const tLeft = mirrorGeometryZ(tRight);
        pivot.add(new THREE.Mesh(mergeBufferGeometries([tRight, tLeft]), MAT.tealWing));
      }

      if (addAdjusters) {
        for (const sign of [-1, 1]) {
          for (const frac of [0.34, 0.74]) {
            const az = lerp(innerZ, outerZ, frac);
            const ax = evalSweepX(frac) - lerp(chordInner, chordOuter, frac) * 0.34;
            const ay = evalRiseY(frac) + thickness * 0.65;
            const pod = new THREE.Mesh(fwAdjusterPodGeo, MAT.carbonRaw);
            pod.position.set(ax, ay, sign * az);
            pivot.add(pod);
          }
          for (const frac of [0.22, 0.56, 0.85]) {
            const sz = lerp(innerZ, outerZ, frac);
            const sx = evalSweepX(frac) - 0.022;
            const sy = evalRiseY(frac) - 0.008;
            const sep = new THREE.Mesh(fwSeparatorGeo, MAT.darkMetal);
            sep.position.set(sx, sy, sign * sz);
            pivot.add(sep);
          }
        }
      }

      return pivot;
    };

    // Exact #31 active flap anchors: flap1 LE xF+0.725 -> xF+0.585, chord 0.135 -> 0.106, y 0.140 -> 0.172.
    const fwFlap1 = buildSweptSplitFrontFlap({
      name: 'front-wing-flap1',
      pivotX: xF + 0.725,
      pivotY: 0.140,
      baseAngle: -0.22,
      innerZ: flapInnerZ,
      outerZ: flapOuterZ,
      chordInner: 0.135,
      chordOuter: 0.106,
      thickness: 0.0115,
      sweepBack: 0.140,
      riseOuterY: 0.032,
      addGurney: false,
      addAdjusters: false
    });
    addBodyMesh(fwFlap1);

    // Exact #31 active flap anchors: flap2 LE xF+0.610 -> xF+0.505, chord 0.118 -> 0.088 (outer TE >= xF+0.42), y 0.184 -> 0.222.
    const fwFlap2 = buildSweptSplitFrontFlap({
      name: 'front-wing-flap2',
      pivotX: xF + 0.610,
      pivotY: 0.184,
      baseAngle: -0.32,
      innerZ: flapInnerZ + 0.005,
      outerZ: flapOuterZ - 0.004,
      chordInner: 0.118,
      chordOuter: 0.088,
      thickness: 0.010,
      sweepBack: 0.105,
      riseOuterY: 0.038,
      addGurney: true,
      addAdjusters: true
    });
    addBodyMesh(fwFlap2);

    CAR.aeroFlaps.front.push(
      { mesh: fwFlap1, baseAngle: -0.22, scale: 0.65 },
      { mesh: fwFlap2, baseAngle: -0.32, scale: 1.0 }
    );

    // Crisp razor-thin 2026 outboard-structure accents: Vermilion outer scroll rim on outboard footplate (|z|=0.900, y=0.194)
    // + Electric Ice Teal outer tip pinstripe on cantilevered outboard diveplane (|z|=0.876, y=0.284)!
    const ofpTrimR = makeAirfoilSweepGeometry(
      [
        new THREE.Vector3(xF + 0.668, 0.193, fwOuterHalf + 0.001),
        new THREE.Vector3(xF + 0.570, 0.195, fwOuterHalf + 0.001),
        new THREE.Vector3(xF + 0.472, 0.192, fwOuterHalf + 0.001)
      ],
      { segments: 12, profileSegs: 8, chordFn: 0.008, thickFn: 0.006 }
    );
    addBodyMesh(new THREE.Mesh(mergeBufferGeometries([ofpTrimR, mirrorGeometryZ(ofpTrimR)]), MAT.paintAccent), { cast: false });

    const dpTipZ = 0.876 * frontSpanScale;
    const dpTrimR = makeAirfoilSweepGeometry(
      [
        new THREE.Vector3(xF + 0.656, 0.285, dpTipZ + 0.001),
        new THREE.Vector3(xF + 0.574, 0.286, dpTipZ + 0.001),
        new THREE.Vector3(xF + 0.496, 0.284, dpTipZ + 0.001)
      ],
      { segments: 12, profileSegs: 8, chordFn: 0.007, thickFn: 0.005 }
    );
    addBodyMesh(new THREE.Mesh(mergeBufferGeometries([dpTrimR, mirrorGeometryZ(dpTrimR)]), MAT.paintTeal), { cast: false });

    // Front wing vertical endplate outer-wall technical ACTIVE AERO stencil: cast from just outside the vertical wall
    // (fwEpZ + 0.035) strictly ABOVE the cantilevered outboard diveplane (#31 safe zone: y=0.288..0.362, x=xF+0.480..0.630)!
    const fwEpDecals = [];
    for (const sign of [-1, 1]) {
      const inwardDir = new THREE.Vector3(0, 0, -sign);
      fwEpDecals.push(makeConformingPatchGeometry(ray, [fwStatic], {
        uSteps: 6,
        vSteps: 3,
        offset: 0.0032,
        offsetAlongNegDir: true,
        sampleRay: (u, v) => {
          const x = sign > 0 ? lerp(xF + 0.480, xF + 0.630, u) : lerp(xF + 0.630, xF + 0.480, u);
          const y = lerp(0.288, 0.360, v);
          return {
            origin: new THREE.Vector3(x, y, sign * (fwEpZ + 0.035 * frontSpanScale)),
            dir: inwardDir,
            fallback: new THREE.Vector3(x, y, sign * (fwEpZ + 0.008))
          };
        }
      }));
    }
    const fwEpDecalMesh = new THREE.Mesh(mergeBufferGeometries(fwEpDecals), textMaterialFrontEndplate());
    fwEpDecalMesh.name = 'fw-endplate-decal';
    fwEpDecalMesh.userData.isDecal = true;
    fwEpDecalMesh.renderOrder = 3;
    addBodyMesh(fwEpDecalMesh, { cast: false, receive: false });
  }

  /* ============================= 4. 2026 3-ELEMENT ACTIVE REAR WING (ZERO BEAM WING!) ============================= */
  {
    const rwLead = xR - 0.20;
    const rwStatic = makeAssetMesh('rear-wing-static', MAT.carbonWing, () => {
      const group = new THREE.Group();
      // Fixed 2026 mainplane with gentle central spoon dip (NO beam wing!).
      const mainGeo = makeSweptAirfoilGeometry({
        spanSteps: 18,
        profileSegs: 18,
        sampleSection: (t) => {
          const u = (t - 0.5) * 2;
          return {
            x: rwLead,
            y: 0.745 + 0.026 * u * u,
            z: u * (rwTopHalfZ - 0.010),
            chord: 0.27,
            thickness: 0.020,
            camber: 0.06,
            pitch: -0.14
          };
        }
      });
      group.add(new THREE.Mesh(mainGeo, MAT.carbonWing));
      const epProfile = [[0.0, 0.30], [0.42, 0.30], [0.54, 0.58], [0.54, 0.92], [0.06, 0.92], [-0.02, 0.68]];
      for (const sign of [-1, 1]) {
        group.add(makeEndplate(epProfile, 0.014, MAT.carbonWing, rwLead - 0.48, 0.0, sign * rwTopHalfZ));
        const pylonGeo = makeAirfoilSweepGeometry(
          [
            new THREE.Vector3(xR - 0.24, 0.43, sign * 0.068),
            new THREE.Vector3(xR - 0.20, 0.62, sign * 0.068),
            new THREE.Vector3(rwLead - 0.01, 0.775, sign * 0.068)
          ],
          { segments: 14, profileSegs: 12, chordFn: 0.065, thickFn: 0.012 }
        );
        group.add(new THREE.Mesh(pylonGeo, MAT.carbon));
      }
      return group;
    });
    rwStatic.name = 'rear-wing-static';
    addBodyMesh(rwStatic);

    const rwFlapHalfSpan = 0.514 * rearSpanScale;
    const rwFlap2HalfSpan = 0.511 * rearSpanScale;

    // 2026 Active Rear Wing Flap 1 (middle element, exact #13 anchor LE xR-0.425, y=0.818, chord=0.145).
    const rwFlap1 = new THREE.Group();
    rwFlap1.name = 'rear-wing-flap1';
    rwFlap1.position.set(xR - 0.425, 0.818, 0);
    rwFlap1.rotation.z = -0.25;
    const rwFlap1Geo = makeSweptAirfoilGeometry({
      spanSteps: 18,
      profileSegs: 18,
      sampleSection: (t) => {
        const u = (t - 0.5) * 2;
        return {
          x: 0.012 * u * u,
          y: 0.016 * u * u,
          z: u * rwFlapHalfSpan,
          chord: 0.145,
          thickness: 0.013,
          camber: 0.055,
          pitch: 0.0
        };
      }
    });
    rwFlap1.add(new THREE.Mesh(rwFlap1Geo, MAT.carbonWing));
    addBodyMesh(rwFlap1);

    // 2026 Active Rear Wing Flap 2 (upper element, packaged cleanly inside endplate top rim <= 0.954 m even at aeroLevel=100, aeroBalance=38).
    const rwFlap2 = new THREE.Group();
    rwFlap2.name = 'rear-wing-flap2';
    rwFlap2.position.set(xR - 0.548, 0.872, 0);
    rwFlap2.rotation.z = -0.34;
    const rwFlap2Geo = makeSweptAirfoilGeometry({
      spanSteps: 18,
      profileSegs: 18,
      sampleSection: (t) => {
        const u = (t - 0.5) * 2;
        return {
          x: 0.008 * u * u,
          y: 0.008 * u * u,
          z: u * rwFlap2HalfSpan,
          chord: 0.124,
          thickness: 0.011,
          camber: 0.052,
          pitch: 0.0
        };
      }
    });
    rwFlap2.add(new THREE.Mesh(rwFlap2Geo, MAT.carbonWing));

    // Crisp Signal Vermilion trailing Gurney strip on upper active flap.
    const rwGurneyGeo = makeSweptAirfoilGeometry({
      spanSteps: 14,
      profileSegs: 8,
      sampleSection: (t) => {
        const u = (t - 0.5) * 2;
        return {
          x: -0.112 + 0.008 * u * u,
          y: 0.008 * u * u + 0.006,
          z: u * (rwFlap2HalfSpan - 0.008),
          chord: 0.014,
          thickness: 0.005,
          camber: 0,
          pitch: -0.38
        };
      }
    });
    rwFlap2.add(new THREE.Mesh(rwGurneyGeo, MAT.accentWing));

    // Razor-thin Electric Ice Teal active-aero pinstripe running parallel ahead of the rear flap Gurney lip.
    const rwTealLine = makeSweptAirfoilGeometry({
      spanSteps: 14,
      profileSegs: 8,
      sampleSection: (t) => {
        const u = (t - 0.5) * 2;
        return {
          x: -0.095 + 0.008 * u * u,
          y: 0.008 * u * u + 0.005,
          z: u * (rwFlap2HalfSpan - 0.014),
          chord: 0.011,
          thickness: 0.0030,
          camber: 0,
          pitch: -0.18
        };
      }
    });
    rwFlap2.add(new THREE.Mesh(rwTealLine, MAT.tealWing));

    // FS-26 rear-facing decal conformed flush to the cambered underside of active upper flap
    // (u: -Z -> +Z, v: LE -> TE so (+u)x(+v) = -Y local -> faces rearward/downward to viewer behind car!).
    {
      const cols = 12;
      const rows = 4;
      const dPos = new Float32Array((cols + 1) * (rows + 1) * 3);
      const dUv = new Float32Array((cols + 1) * (rows + 1) * 2);
      const dIdx = [];
      const halfW = rwFlap2HalfSpan * 0.78;
      for (let r = 0; r <= rows; r += 1) {
        const v = r / rows;
        const uChord = lerp(0.16, 0.88, v);
        const lxBase = -uChord * 0.124;
        const yc = -0.052 * 0.124 * 4 * uChord * (1 - uChord) * (1 - 0.15 * uChord);
        const yt = 0.5 * 0.011 * (2.969 * Math.sqrt(uChord) - 1.26 * uChord - 3.516 * uChord * uChord + 2.843 * uChord * uChord * uChord - 1.015 * Math.pow(uChord, 4));
        const lyBase = yc - yt - 0.0028;
        for (let c = 0; c <= cols; c += 1) {
          const u = c / cols;
          const zNorm = (u - 0.5) * 2;
          const lz = zNorm * halfW;
          const fracZ = lz / Math.max(0.01, rwFlap2HalfSpan);
          const lx = lxBase + 0.008 * fracZ * fracZ;
          const ly = lyBase + 0.008 * fracZ * fracZ;
          const pOff = (r * (cols + 1) + c) * 3;
          dPos[pOff] = lx;
          dPos[pOff + 1] = ly;
          dPos[pOff + 2] = lz;
          const uOff = (r * (cols + 1) + c) * 2;
          dUv[uOff] = u;
          dUv[uOff + 1] = v;
        }
      }
      for (let r = 0; r < rows; r += 1) {
        for (let c = 0; c < cols; c += 1) {
          const a = r * (cols + 1) + c;
          const b = a + 1;
          const cc = (r + 1) * (cols + 1) + c + 1;
          const d = (r + 1) * (cols + 1) + c;
          dIdx.push(a, b, cc, a, cc, d);
        }
      }
      const rwDecalGeo = new THREE.BufferGeometry();
      rwDecalGeo.setAttribute('position', new THREE.BufferAttribute(dPos, 3));
      rwDecalGeo.setAttribute('uv', new THREE.BufferAttribute(dUv, 2));
      rwDecalGeo.setIndex(dIdx);
      rwDecalGeo.computeVertexNormals();
      const rwBackDecal = new THREE.Mesh(rwDecalGeo, textMaterialRearWingFlap());
      rwBackDecal.name = 'rear-wing-decal';
      rwBackDecal.castShadow = false;
      rwBackDecal.receiveShadow = false;
      rwBackDecal.renderOrder = 3;
      rwBackDecal.userData.isDecal = true;
      rwFlap2.add(rwBackDecal);
    }

    addBodyMesh(rwFlap2);

    CAR.aeroFlaps.rear.push(
      { mesh: rwFlap1, baseAngle: -0.25, scale: 0.70 },
      { mesh: rwFlap2, baseAngle: -0.34, scale: 0.88 }
    );

    // Streamlined teardrop Central Active-Aero Actuator Pod at exact #13 anchor (xR-0.42, 0.838, 0) + twin titanium push-links.
    const actPodGeo = makeTeardropPodGeometry(0.21, 0.058, 0.044, { segsX: 18, segsR: 16, flatBottom: 0.25 });
    const actPod = new THREE.Mesh(actPodGeo, MAT.carbon);
    actPod.name = 'rear-active-aero-pod';
    actPod.position.set(xR - 0.42, 0.838, 0);
    actPod.rotation.z = -0.10;
    addBodyMesh(actPod);

    const linkGeos = [];
    for (const sign of [-1, 1]) {
      linkGeos.push(makeAirfoilSweepGeometry(
        [
          new THREE.Vector3(xR - 0.46, 0.854, sign * 0.014),
          new THREE.Vector3(xR - 0.556, 0.884, sign * 0.018)
        ],
        { segments: 6, profileSegs: 8, chordFn: 0.012, thickFn: 0.005 }
      ));
    }
    addBodyMesh(new THREE.Mesh(mergeBufferGeometries(linkGeos), MAT.titanium), { cast: false });

    // Dual vertical FIA red LED safety strips inlaid flush on both rear wing endplate trailing edges (xR-0.721, y=0.60..0.78).
    const stripGeo = new THREE.ExtrudeGeometry(roundedRectShape(0.010, 0.175, 0.003), { depth: 0.010, bevelEnabled: false });
    stripGeo.translate(0, 0, -0.005);
    const rwEpDecals = [];
    for (const sign of [-1, 1]) {
      const strip = new THREE.Mesh(stripGeo, MAT.rainLight);
      strip.name = 'rear-endplate-led-' + (sign > 0 ? 'right' : 'left');
      strip.position.set(xR - 0.721, 0.690, sign * (0.522 * rearSpanScale));
      addBodyMesh(strip, { cast: false });

      // Conformed rear wing flared endplate outer-wall decal hugging the curved upper panel!
      const inwardDir = new THREE.Vector3(0, 0, -sign);
      rwEpDecals.push(makeConformingPatchGeometry(ray, [rwStatic], {
        uSteps: 6,
        vSteps: 5,
        offset: 0.0034,
        offsetAlongNegDir: true,
        sampleRay: (u, v) => {
          const x = sign > 0 ? lerp(xR - 0.67, xR - 0.30, u) : lerp(xR - 0.30, xR - 0.67, u);
          const y = lerp(0.70, 0.91, v);
          return {
            origin: new THREE.Vector3(x, y, sign * (rwTopHalfZ + 0.14)),
            dir: inwardDir,
            fallback: new THREE.Vector3(x, y, sign * (rwTopHalfZ + 0.014))
          };
        }
      }));
    }
    const rwEpDecalMesh = new THREE.Mesh(mergeBufferGeometries(rwEpDecals), textMaterialRearEndplate());
    rwEpDecalMesh.name = 'rw-endplate-decal';
    rwEpDecalMesh.userData.isDecal = true;
    rwEpDecalMesh.renderOrder = 3;
    addBodyMesh(rwEpDecalMesh, { cast: false, receive: false });
  }

  /* ============================= 5. AUTOCLAVE-CARBON 2026 HALO ============================= */
  {
    const sstep = (a, b, x) => {
      const t = clamp((x - a) / (b - a), 0, 1);
      return t * t * (3 - 2 * t);
    };
    // Dedicated smooth stealth autoclave-carbon clearcoat (NO bumpy/pebbled weave noise in close-up!).
    const haloCarbonMat = instanceMaterial(new THREE.MeshPhysicalMaterial({
      color: 0x12161e,
      metalness: 0.12,
      roughness: 0.25,
      clearcoat: 0.72,
      clearcoatRoughness: 0.12,
      envMapIntensity: 0.68
    }));
    const haloParts = [];

    // Smooth continuous 25-point C-infinity horseshoe spline sweeping organically into #48 rear coaming shoulders
    // (xCockpit-0.360, y=0.665 buried cleanly inside y=0.692 shoulder crest, |z|=0.214) — ZERO polygonal corners, ZERO black balls!
    const hoopPts = [];
    const nHoopCtrl = 24;
    for (let i = 0; i <= nHoopCtrl; i += 1) {
      const s = (i / nHoopCtrl) * 2 - 1; // -1 (left shoulder) -> 0 (front apex) -> +1 (right shoulder)
      const u = Math.abs(s);
      const sgn = s < 0 ? -1 : 1;
      const ang = u * Math.PI * 0.805;
      const hx = xCockpit - 0.015 + 0.418 * Math.cos(ang);
      const hz = sgn * (0.308 * Math.sin(ang) + 0.036 * u * u);
      const hy = 0.848 + 0.014 * Math.sin(Math.min(u / 0.65, 1) * Math.PI)
        - 0.196 * Math.pow(Math.max(0, (u - 0.50) / 0.50), 2.15);
      hoopPts.push(new THREE.Vector3(hx, hy, hz));
    }
    const haloHoop = makeAirfoilSweepGeometry(hoopPts, {
      segments: 80,
      profileSegs: 20,
      chordFn: (t) => {
        const edge = Math.min(t, 1 - t);
        const rearFlare = sstep(0.18, 0.0, edge);
        return lerp(0.050, 0.086, rearFlare);
      },
      thickFn: (t) => {
        const edge = Math.min(t, 1 - t);
        const rearFlare = sstep(0.18, 0.0, edge);
        return lerp(0.028, 0.045, rearFlare);
      },
      frameFn: (t, pos, tangent) => {
        const up = new THREE.Vector3(0, 1, 0);
        const u = new THREE.Vector3().crossVectors(up, tangent);
        if (u.lengthSq() < 1e-6) u.set(1, 0, 0);
        return { u: u.normalize() };
      }
    });
    haloParts.push(haloHoop);

    // Front central vertical airfoil pillar anchored flush into #48 front brow (x=+0.466, y=0.628) with sculpted aero base fillet.
    const pillarPts = [
      new THREE.Vector3(xCockpit + 0.468, 0.612, 0),
      new THREE.Vector3(xCockpit + 0.456, 0.660, 0),
      new THREE.Vector3(xCockpit + 0.436, 0.742, 0),
      new THREE.Vector3(xCockpit + 0.416, 0.808, 0),
      new THREE.Vector3(xCockpit + 0.403, 0.848, 0)
    ];
    const haloPillar = makeAirfoilSweepGeometry(pillarPts, {
      segments: 24,
      profileSegs: 18,
      chordFn: (t) => lerp(0.098, 0.044, sstep(0.0, 0.28, t)),
      thickFn: (t) => lerp(0.048, 0.020, sstep(0.0, 0.28, t)),
      frameFn: (t, pos, tangent) => {
        const fwd = new THREE.Vector3(1, 0, 0);
        const u = fwd.addScaledVector(tangent, -fwd.dot(tangent));
        return { u: u.normalize() };
      }
    });
    haloParts.push(haloPillar);

    const haloMesh = new THREE.Mesh(mergeBufferGeometries(haloParts), haloCarbonMat);
    haloMesh.name = 'aero-halo';
    addBodyMesh(haloMesh);
  }

  /* ============================= 6. RECESSED COCKPIT, TAILORED U-HEADREST, WINDSCREEN, STEERING & BELL HP77 HELMET ============================= */
  {
    const sstep = (a, b, x) => {
      const t = clamp((x - a) / (b - a), 0, 1);
      return t * t * (3 - 2 * t);
    };
    // Exact #48 rounded-U cockpit opening contour evaluators (REF L=3.40, X_COCKPIT=0).
    const cockpitInnerHalfW = (dx) => {
      const uR = clamp((dx + 0.385) / 0.150, 0, 1);
      const uF = clamp((0.435 - dx) / 0.190, 0, 1);
      const baseW = lerp(0.208, 0.172, sstep(0, 1, (dx + 0.235) / 0.480));
      return baseW * Math.min(
        Math.sqrt(Math.max(0, 1 - (1 - uR) * (1 - uR))),
        Math.pow(Math.max(0, 1 - (1 - uF) * (1 - uF)), 0.46)
      );
    };
    const rimTable = [
      [-0.385, 0.711], [-0.353, 0.710], [-0.330, 0.705], [-0.301, 0.698],
      [-0.269, 0.687], [-0.235, 0.677], [-0.105, 0.663], [0.000, 0.658],
      [0.115, 0.654], [0.245, 0.648], [0.307, 0.644], [0.369, 0.638], [0.435, 0.632]
    ];
    const cockpitRimY = (dx) => {
      if (dx <= rimTable[0][0]) return rimTable[0][1];
      for (let i = 0; i < rimTable.length - 1; i += 1) {
        if (dx <= rimTable[i + 1][0]) {
          const t = (dx - rimTable[i][0]) / (rimTable[i + 1][0] - rimTable[i][0]);
          return lerp(rimTable[i][1], rimTable[i + 1][1], t);
        }
      }
      return rimTable[rimTable.length - 1][1];
    };

    // Dark matte-carbon structural tub floor & recessed inner wall liner strictly INSIDE cavity (ZERO floating coaming wire!).
    const tubLinerMat = instanceMaterial(new THREE.MeshStandardMaterial({
      color: 0x0a0d12,
      roughness: 0.88,
      metalness: 0.08,
      envMapIntensity: 0.15
    }));
    const tubParts = [];
    const floorTray = makeLoftGeometry([
      { x: xCockpit - 0.33, w: 0.145, y0: 0.222, y1: 0.295, e: 0.58 },
      { x: xCockpit - 0.12, w: 0.188, y0: 0.222, y1: 0.295, e: 0.55 },
      { x: xCockpit + 0.18, w: 0.162, y0: 0.222, y1: 0.295, e: 0.56 },
      { x: xCockpit + 0.36, w: 0.126, y0: 0.226, y1: 0.295, e: 0.60 }
    ], { segments: 20 });
    tubParts.push(floorTray);

    // Flush inner dark side-wall carbon tub liner strictly below rolled white rim (rimY - 0.042).
    {
      const wallSegs = 40;
      const wPos = [];
      const wIdx = [];
      const yFracs = [0.0, 0.5, 1.0];
      for (let iy = 0; iy < yFracs.length; iy += 1) {
        for (let ic = 0; ic <= wallSegs; ic += 1) {
          const ang = (ic / wallSegs) * TAU;
          const sCos = Math.cos(ang);
          const sSin = Math.sin(ang);
          const dx = sCos >= 0 ? lerp(0.025, 0.422, sCos) : lerp(0.025, -0.372, -sCos);
          const hw = Math.max(0.008, cockpitInnerHalfW(dx) - 0.005);
          const pz = sSin * hw;
          const yTop = cockpitRimY(dx) - 0.042;
          const py = lerp(0.285, yTop, yFracs[iy]);
          wPos.push(xCockpit + dx, py, pz);
        }
      }
      const stride = wallSegs + 1;
      for (let iy = 0; iy < yFracs.length - 1; iy += 1) {
        for (let ic = 0; ic < wallSegs; ic += 1) {
          const a = iy * stride + ic;
          const b = a + 1;
          const d = (iy + 1) * stride + ic;
          const e = d + 1;
          // Inward-facing liner surface toward cockpit center.
          wIdx.push(a, b, e, a, e, d);
        }
      }
      const wallGeo = new THREE.BufferGeometry();
      wallGeo.setAttribute('position', new THREE.Float32BufferAttribute(wPos, 3));
      wallGeo.setIndex(wIdx);
      wallGeo.computeVertexNormals();
      tubParts.push(wallGeo);
    }
    addBodyMesh(new THREE.Mesh(mergeBufferGeometries(tubParts), tubLinerMat), { cast: false });

    // Tailored flat-topped sculpted U-shaped FIA safety headrest pad fitted 100% FLUSH inside #48 cockpit cavity walls
    // (ZERO protruding blunt macaroni pipes — tapers smoothly to knife-edge flush into side coaming at dx=+0.15!).
    {
      const nSt = 48;
      // Compute smooth centerline from left front taper (s=-1, dx=+0.15) around rear U-arc (s=0, dx=-0.375) to right front (s=+1).
      const outerPts = [];
      for (let i = 0; i <= nSt; i += 1) {
        const s = (i / nSt) * 2 - 1; // -1..1
        const u = Math.abs(s);
        const sgn = s < 0 ? -1 : 1;
        let dx, dz;
        if (u <= 0.36) {
          // Smooth elliptical rear U-arc (-0.374 .. -0.235).
          const a = (u / 0.36) * (Math.PI * 0.5);
          dx = -0.235 - 0.139 * Math.cos(a);
          dz = sgn * Math.max(0, cockpitInnerHalfW(dx) - 0.001);
        } else {
          const f = (u - 0.36) / 0.64;
          dx = lerp(-0.235, 0.150, f);
          dz = sgn * Math.max(0, cockpitInnerHalfW(dx) - 0.001);
        }
        outerPts.push({ s, u, dx, dz, rimY: cockpitRimY(dx) });
      }
      // Compute smooth inward normals in XZ plane along the U-contour.
      const stations = outerPts.map((pt, idx) => {
        const pPrev = outerPts[Math.max(0, idx - 1)];
        const pNext = outerPts[Math.min(nSt, idx + 1)];
        const tx = pNext.dx - pPrev.dx;
        const tz = pNext.dz - pPrev.dz;
        const len = Math.hypot(tx, tz) || 1;
        // Contour runs from left (+dx=-0.15? No: s=-1 is left front (+0.15, -z) -> rear (-0.374, 0) -> right front (+0.15, +z)).
        // Tangent at rear (s=0) is (0, +1). Inward normal toward +X is (+tz, -tx).
        const inX = tz / len;
        const inZ = -tx / len;
        // Pad thickness: thick FIA bolster at rear (144 mm behind helmet), 44 mm beside helmet, tapering smoothly to 4 mm at tips!
        const rearBell = Math.exp(-Math.pow(pt.u / 0.28, 2));
        const tipTaper = sstep(1.0, 0.72, pt.u);
        const padW = 0.004 + (0.040 + 0.102 * rearBell) * tipTaper;
        // Keep inner rear face <= -0.228 so helmet rear spoiler (-0.195) always has >= 30 mm clean clearance.
        const maxInX = pt.dx + inX * padW;
        const clampedW = (pt.u < 0.25 && maxInX > -0.228) ? Math.max(0.015, (-0.228 - pt.dx) / Math.max(0.15, inX)) : padW;
        const yTop = pt.rimY - lerp(0.006, 0.018, sstep(0.70, 1.0, pt.u));
        const padDepth = lerp(0.036, 0.118, tipTaper);
        return {
          xOut: xCockpit + pt.dx,
          zOut: pt.dz,
          xIn: xCockpit + pt.dx + inX * clampedW,
          zIn: pt.dz + inZ * clampedW,
          yTop,
          yBot: yTop - padDepth
        };
      });

      // Flat-topped FIA bolster cross-section (10 points CCW in (wFrac: 0=outer..1=inner, hFrac: 0=bot..1=top)):
      const secProf = [
        [0.00, 0.00], [0.00, 0.92], [0.08, 1.00], [0.84, 1.00], [0.96, 0.92],
        [1.00, 0.76], [0.98, 0.22], [0.88, 0.04], [0.50, 0.00], [0.12, 0.00]
      ];
      const nP = secProf.length;
      const hPos = [];
      const hIdx = [];
      for (let i = 0; i <= nSt; i += 1) {
        const st = stations[i];
        for (let j = 0; j < nP; j += 1) {
          const [wf, hf] = secProf[j];
          hPos.push(
            lerp(st.xOut, st.xIn, wf),
            lerp(st.yBot, st.yTop, hf),
            lerp(st.zOut, st.zIn, wf)
          );
        }
      }
      for (let i = 0; i < nSt; i += 1) {
        for (let j = 0; j < nP; j += 1) {
          const jn = (j + 1) % nP;
          const a = i * nP + j;
          const an = i * nP + jn;
          const b = (i + 1) * nP + j;
          const bn = (i + 1) * nP + jn;
          // At rear (s=0), +i goes +Z, secProf goes outer(-X)->top(+Y)->inner(+X)->bot(-Y) = CW around +Z,
          // so (+j) x (+i) = outward! Thus (a, b, bn), (a, bn, an) gives provably outward normals.
          hIdx.push(a, b, bn, a, bn, an);
        }
      }
      // Clean end caps at both tapered forward tips.
      const capHeadrest = (stIdx, flip) => {
        const st = stations[stIdx];
        const base = hPos.length / 3;
        hPos.push(0.5 * (st.xOut + st.xIn), 0.5 * (st.yBot + st.yTop), 0.5 * (st.zOut + st.zIn));
        for (let j = 0; j < nP; j += 1) {
          const s = (stIdx * nP + j) * 3;
          hPos.push(hPos[s], hPos[s + 1], hPos[s + 2]);
        }
        for (let j = 0; j < nP; j += 1) {
          const jn = (j + 1) % nP;
          if (flip) hIdx.push(base, base + 1 + jn, base + 1 + j);
          else hIdx.push(base, base + 1 + j, base + 1 + jn);
        }
      };
      capHeadrest(0, false);
      capHeadrest(nSt, true);

      const headrestGeo = new THREE.BufferGeometry();
      headrestGeo.setAttribute('position', new THREE.Float32BufferAttribute(hPos, 3));
      headrestGeo.setIndex(hIdx);
      headrestGeo.computeVertexNormals();
      const headrest = new THREE.Mesh(headrestGeo, MAT.alcantara);
      headrest.name = 'cockpit-headrest';
      addBodyMesh(headrest);
    }

    // Smooth matte-carbon recessed dash cowl + steering column shaft strictly inside front U-aperture (MAT.carbonMatte, ZERO bumpy weave!).
    const dashGeo = makeLoftGeometry([
      { x: xCockpit + 0.320, w: Math.max(0.06, cockpitInnerHalfW(0.320) - 0.014), y0: 0.515, y1: 0.606, e: 0.64 },
      { x: xCockpit + 0.375, w: Math.max(0.05, cockpitInnerHalfW(0.375) - 0.014), y0: 0.505, y1: 0.604, e: 0.66 },
      { x: xCockpit + 0.422, w: Math.max(0.03, cockpitInnerHalfW(0.422) - 0.010), y0: 0.505, y1: 0.598, e: 0.72 }
    ], { segments: 18 });
    const colGeo = new THREE.CylinderGeometry(0.014, 0.016, 0.24, 12);
    colGeo.rotateZ(Math.PI / 2);
    colGeo.translate(xCockpit + 0.40, 0.562, 0);
    addBodyMesh(new THREE.Mesh(mergeBufferGeometries([dashGeo, colGeo]), MAT.carbonMatte), { cast: false });

    // Sleek translucent smoked-polycarbonate F1 aero windscreen strip hugging #48 front U-rim behind Halo central pillar base.
    {
      const windscreenMat = instanceMaterial(new THREE.MeshPhysicalMaterial({
        color: 0x0d1826,
        metalness: 0.08,
        roughness: 0.08,
        transparent: true,
        opacity: 0.38,
        clearcoat: 1.0,
        clearcoatRoughness: 0.04,
        depthWrite: false,
        side: THREE.DoubleSide
      }));
      const wsSegs = 28;
      const wsPos = [];
      const wsIdx = [];
      for (let i = 0; i <= wsSegs; i += 1) {
        const s = (i / wsSegs) * 2 - 1; // -1 (left) -> 0 (front apex) -> +1 (right)
        const u = Math.abs(s);
        const sgn = s < 0 ? -1 : 1;
        const dx = lerp(0.432, 0.265, Math.pow(u, 1.35));
        const hw = cockpitInnerHalfW(dx) + 0.007;
        const baseZ = sgn * hw * (u < 0.04 ? (u / 0.04) : 1.0);
        const baseY = cockpitRimY(dx) - 0.002;
        const h = 0.030 * Math.pow(Math.cos(u * Math.PI * 0.5), 0.75);
        const rakeBack = h * 0.55;
        wsPos.push(xCockpit + dx, baseY, baseZ);
        wsPos.push(xCockpit + dx - rakeBack, baseY + h, baseZ * 0.965);
      }
      for (let i = 0; i < wsSegs; i += 1) {
        const a = i * 2;
        const b = a + 1;
        const c = a + 2;
        const d = a + 3;
        wsIdx.push(a, c, d, a, d, b);
      }
      const wsGeo = new THREE.BufferGeometry();
      wsGeo.setAttribute('position', new THREE.Float32BufferAttribute(wsPos, 3));
      wsGeo.setIndex(wsIdx);
      wsGeo.computeVertexNormals();
      const wsMesh = new THREE.Mesh(wsGeo, windscreenMat);
      wsMesh.name = 'cockpit-windscreen';
      wsMesh.renderOrder = 4;
      addBodyMesh(wsMesh, { cast: false, receive: false });
    }

    // Rectangular F1 butterfly steering wheel seated cleanly inside #48 rounded-U opening (23 mm side clearance!).
    const steering = buildButterflySteeringWheel(xCockpit + 0.30, 0.562);
    CAR.steeringWheel = steering;
    addBodyMesh(steering);

    // Sculpted modern 2026 Bell HP77 aero helmet + balaclava + flush matte-carbon HANS yoke + flat harness.
    addBodyMesh(buildAeroHelmetAssembly(xCockpit - 0.055, 0.728));
  }

  /* ============================= 7. UNIFIED W17 AIRBOX, SIDEPOD CORES, T-CAM, MIRRORS, LOUVERS & PITOT ============================= */
  {
    // Recessed internal matte-carbon vertical structural splitter & horizontal turbo divider inside #48 unified W17 airbox throat.
    const splitterV = makeAirfoilSweepGeometry(
      [
        new THREE.Vector3(xAirbox - 0.088, 0.746, 0),
        new THREE.Vector3(xAirbox - 0.062, 0.938, 0)
      ],
      {
        segments: 6,
        profileSegs: 10,
        chordFn: (t) => lerp(0.110, 0.095, t),
        thickFn: 0.009,
        frameFn: (t, p, tang) => ({ u: new THREE.Vector3(1, 0, 0).addScaledVector(tang, -tang.x).normalize() })
      }
    );
    const splitterH = makeSweptAirfoilGeometry({
      spanSteps: 4,
      profileSegs: 10,
      sampleSection: (t) => ({
        x: xAirbox - 0.022,
        y: 0.832,
        z: (t - 0.5) * 0.184,
        chord: 0.110,
        thickness: 0.008,
        camber: 0,
        pitch: 0
      })
    });
    addBodyMesh(new THREE.Mesh(mergeBufferGeometries([splitterV, splitterH]), MAT.carbonMatte), { cast: false });

    // Dark matte-carbon throat floor & recessed plenum backing inside #48 hollow W17 airbox (eliminates pale blue sky reflection).
    {
      const ductFloorPos = new Float32Array([
        xAirbox - 0.018, 0.749, -0.114,
        xAirbox - 0.018, 0.749,  0.114,
        xAirbox - 0.204, 0.728,  0.094,
        xAirbox - 0.204, 0.728, -0.094
      ]);
      const ductFloorGeo = new THREE.BufferGeometry();
      ductFloorGeo.setAttribute('position', new THREE.BufferAttribute(ductFloorPos, 3));
      ductFloorGeo.setIndex([0, 1, 2, 0, 2, 3]);
      ductFloorGeo.computeVertexNormals();

      const backPos = new Float32Array([
        xAirbox - 0.198, 0.728, -0.094,
        xAirbox - 0.198, 0.728,  0.094,
        xAirbox - 0.198, 0.855,  0.076,
        xAirbox - 0.198, 0.855, -0.076,
        xAirbox - 0.198, 0.938,  0.000
      ]);
      const backGeo = new THREE.BufferGeometry();
      backGeo.setAttribute('position', new THREE.BufferAttribute(backPos, 3));
      backGeo.setIndex([0, 1, 2, 0, 2, 3, 3, 2, 4]);
      backGeo.computeVertexNormals();

      const airboxDarkMat = instanceMaterial(new THREE.MeshStandardMaterial({
        color: 0x06080c,
        metalness: 0.05,
        roughness: 0.92,
        envMapIntensity: 0.08,
        side: THREE.DoubleSide
      }));
      addBodyMesh(new THREE.Mesh(mergeBufferGeometries([ductFloorGeo, backGeo]), airboxDarkMat), { cast: false });
    }

    // Razor-thin flush 5.5 mm Electric Teal lip accent conformed strictly along #48 forward-raked unified W17 airbox mouth!
    const abHalfProfile = [
      { y: 0.746, z: 0.123, dx: -0.015 },
      { y: 0.770, z: 0.119, dx: -0.014 },
      { y: 0.800, z: 0.109, dx: -0.008 },
      { y: 0.830, z: 0.100, dx: -0.008 },
      { y: 0.860, z: 0.087, dx: -0.004 },
      { y: 0.890, z: 0.079, dx: -0.002 },
      { y: 0.920, z: 0.057, dx:  0.007 },
      { y: 0.946, z: 0.032, dx:  0.017 }
    ];
    const airboxRimPts = [];
    for (let i = 0; i < abHalfProfile.length; i += 1) {
      const p = abHalfProfile[i];
      airboxRimPts.push(new THREE.Vector3(xAirbox + p.dx, p.y, -p.z));
    }
    airboxRimPts.push(new THREE.Vector3(xAirbox + 0.024, 0.955, 0.0));
    for (let i = abHalfProfile.length - 1; i >= 0; i -= 1) {
      const p = abHalfProfile[i];
      airboxRimPts.push(new THREE.Vector3(xAirbox + p.dx, p.y, p.z));
    }
    const airboxRim = makeAirfoilSweepGeometry(airboxRimPts, {
      segments: 36,
      profileSegs: 10,
      chordFn: 0.0055,
      thickFn: 0.0045
    });
    addBodyMesh(new THREE.Mesh(airboxRim, MAT.paintTeal), { cast: false });

    // Slanted dark metallic honeycomb radiator core mesh tucked cleanly inside both #31 swept sidepod throats!
    const radMat = makeRadiatorCoreMaterial();
    const radGeo = new THREE.PlaneGeometry(0.295, 0.168);
    radGeo.rotateY(Math.PI / 2);
    for (const sign of [-1, 1]) {
      const core = new THREE.Mesh(radGeo, radMat);
      core.name = 'sidepod-radiator-' + (sign > 0 ? 'right' : 'left');
      core.position.set(xF - 1.34, 0.445, sign * 0.426);
      core.rotation.order = 'YXZ';
      core.rotation.y = -sign * 0.31; // yaw ~18 deg inward matching swept sidepod visor planform
      core.rotation.z = -0.26;
      addBodyMesh(core, { cast: false });
    }

    // Crisp sculpted Signal Vermilion leading-edge trim following exact #31 L=3.40 swept-back overbite visor rim curve!
    const visorTrimR = makeAirfoilSweepGeometry(
      [
        new THREE.Vector3(xF - 1.046, 0.545, 0.278),
        new THREE.Vector3(xF - 1.068, 0.546, 0.360),
        new THREE.Vector3(xF - 1.101, 0.546, 0.440),
        new THREE.Vector3(xF - 1.140, 0.545, 0.520),
        new THREE.Vector3(xF - 1.167, 0.544, 0.580)
      ],
      { segments: 20, profileSegs: 10, chordFn: 0.013, thickFn: 0.007 }
    );
    addBodyMesh(new THREE.Mesh(mergeBufferGeometries([visorTrimR, mirrorGeometryZ(visorTrimR)]), MAT.paintAccent), { cast: false });

    // Wide sculpted FIA T-Cam mounted at exact #13 anchor (xAirbox-0.06, 0.958, 0), top <= 1.038!
    const tcamX = xAirbox - 0.06;
    const tcamBaseY = 0.954;
    const tcamTopY = 1.028;
    const tcamStalk = makeAirfoilSweepGeometry(
      [
        new THREE.Vector3(tcamX, tcamBaseY - 0.018, 0),
        new THREE.Vector3(tcamX - 0.008, tcamTopY, 0)
      ],
      {
        segments: 8,
        profileSegs: 12,
        chordFn: 0.072,
        thickFn: 0.014,
        frameFn: (t, p, tang) => ({ u: new THREE.Vector3(1, 0, 0).addScaledVector(tang, -tang.x).normalize() })
      }
    );
    const tcamBar = makeSweptAirfoilGeometry({
      spanSteps: 10,
      profileSegs: 12,
      sampleSection: (t) => {
        const u = (t - 0.5) * 2;
        return {
          x: tcamX + 0.022 - 0.012 * u * u,
          y: tcamTopY - 0.004 * u * u,
          z: u * 0.118,
          chord: 0.068 - 0.012 * Math.abs(u),
          thickness: 0.014,
          camber: 0,
          pitch: 0
        };
      }
    });
    const leftCamPod = makeTeardropPodGeometry(0.088, 0.025, 0.025, { segsX: 14, segsR: 12 });
    leftCamPod.translate(tcamX + 0.005, tcamTopY - 0.004, -0.112);
    addBodyMesh(new THREE.Mesh(mergeBufferGeometries([tcamStalk, tcamBar, leftCamPod]), MAT.carbonMatte));

    // Hi-viz FIA fluorescent yellow right camera pod.
    const rightCamPod = makeTeardropPodGeometry(0.088, 0.025, 0.025, { segsX: 14, segsR: 12 });
    rightCamPod.translate(tcamX + 0.005, tcamTopY - 0.004, 0.112);
    addBodyMesh(new THREE.Mesh(rightCamPod, MAT.tcamYellow));

    // Sculpted faceted 2026 aerodynamic side mirrors (Midnight Blue upper aero cowl + carbon chin + recessed glass + twin carbon airfoil stays).
    const mirrorUpperCowl = [];
    const mirrorLowerChin = [];
    const mirrorGlasses = [];
    const mirrorStays = [];
    const mX = xCockpit + 0.34;
    const mY = 0.688;
    const mZ = 0.480;
    for (const sign of [-1, 1]) {
      // Sleek faceted trapezoidal F1 aero mirror cowl swept gently back & tapered outboard (NOT an egg!).
      const cowlGeo = makeSweptAirfoilGeometry({
        spanSteps: 8,
        profileSegs: 14,
        sampleSection: (t) => {
          const z = sign * (mZ + (t - 0.5) * 0.148);
          const u = Math.abs(t - 0.5) * 2; // 0 center, 1 tips
          const outer = t; // t=0 inboard, t=1 outboard on both sides
          return {
            x: mX + 0.044 - outer * 0.020 - u * u * 0.008,
            y: mY + 0.004 + (1 - u * u) * 0.006 - outer * 0.004,
            z,
            chord: lerp(0.084, 0.066, outer) * (1 - 0.14 * u * u),
            thickness: lerp(0.034, 0.024, outer) * (1 - 0.18 * u * u),
            camber: -0.04,
            pitch: 0.06
          };
        }
      });
      mirrorUpperCowl.push(cowlGeo);

      // Sharp dark carbon aerodynamic chin/brow frame wrapping lower mirror rim.
      const chinGeo = makeSweptAirfoilGeometry({
        spanSteps: 6,
        profileSegs: 10,
        sampleSection: (t) => {
          const z = sign * (mZ + (t - 0.5) * 0.154);
          const outer = t;
          return {
            x: mX + 0.040 - outer * 0.020,
            y: mY - 0.015 - outer * 0.003,
            z,
            chord: lerp(0.076, 0.060, outer),
            thickness: 0.008,
            camber: 0,
            pitch: 0.05
          };
        }
      });
      mirrorLowerChin.push(chinGeo);

      // Recessed reflective mirror glass tucked cleanly into rear face (-X).
      const glass = new THREE.PlaneGeometry(0.116, 0.024);
      glass.rotateY(-Math.PI / 2 + sign * -0.14);
      glass.translate(mX - 0.032, mY + 0.001, sign * mZ);
      mirrorGlasses.push(glass);

      // Horizontal inner airfoil stay anchored solidly INSIDE monocoque cockpit flank (|z|=0.215 < outer 0.250, > inner 0.162 — ZERO floating gap!)
      // + crisp vertical outer stay -> sidepod visor.
      const stayInner = makeAirfoilSweepGeometry(
        [
          new THREE.Vector3(xCockpit + 0.31, 0.602, sign * 0.215),
          new THREE.Vector3(xCockpit + 0.32, 0.618, sign * 0.282),
          new THREE.Vector3(mX - 0.004, 0.658, sign * 0.388),
          new THREE.Vector3(mX + 0.002, mY - 0.014, sign * (mZ - 0.045))
        ],
        { segments: 14, profileSegs: 10, chordFn: 0.036, thickFn: 0.0075 }
      );
      const stayOuter = makeAirfoilSweepGeometry(
        [
          new THREE.Vector3(xF - 1.12, 0.546, sign * 0.470),
          new THREE.Vector3(mX - 0.008, mY - 0.016, sign * (mZ + 0.008))
        ],
        {
          segments: 8,
          profileSegs: 10,
          chordFn: 0.032,
          thickFn: 0.0065,
          frameFn: (t, p, tang) => ({ u: new THREE.Vector3(1, 0, 0).addScaledVector(tang, -tang.x).normalize() })
        }
      );
      mirrorStays.push(stayInner, stayOuter);
    }
    addBodyMesh(new THREE.Mesh(mergeBufferGeometries(mirrorUpperCowl), MAT.paintDeep));
    addBodyMesh(new THREE.Mesh(mergeBufferGeometries(mirrorLowerChin), MAT.carbon));
    addBodyMesh(new THREE.Mesh(mergeBufferGeometries(mirrorGlasses), MAT.glass), { cast: false });
    addBodyMesh(new THREE.Mesh(mergeBufferGeometries(mirrorStays), MAT.carbon));

    // Tiny forward machined pitot tube / static aerial array at exact #41 W17 nose anchor (xF-0.25, y≈0.49).
    const pitotX = xF - 0.25;
    let pitotBaseY = 0.490;
    {
      ray.set(new THREE.Vector3(pitotX, 0.90, 0), downDir);
      const hits = raycastSpatialTargets(ray, [monocoque]);
      if (hits.length > 0) pitotBaseY = hits[0].point.y - 0.004;
    }
    const pitotStem = makeAirfoilSweepGeometry(
      [
        new THREE.Vector3(pitotX, pitotBaseY, 0),
        new THREE.Vector3(pitotX + 0.008, pitotBaseY + 0.064, 0),
        new THREE.Vector3(pitotX + 0.064, pitotBaseY + 0.068, 0)
      ],
      { segments: 12, profileSegs: 8, chordFn: 0.0052, thickFn: 0.0032 }
    );
    const pitotCross = makeAirfoilSweepGeometry(
      [
        new THREE.Vector3(pitotX + 0.024, pitotBaseY + 0.052, -0.024),
        new THREE.Vector3(pitotX + 0.024, pitotBaseY + 0.052, 0.024)
      ],
      { segments: 4, profileSegs: 8, chordFn: 0.0038, thickFn: 0.0024 }
    );
    addBodyMesh(new THREE.Mesh(mergeBufferGeometries([pitotStem, pitotCross]), MAT.titanium), { cast: false });

    // High-contrast 2026 F1 recessed cooling louver cassettes (#37 + #41):
    // Narrow jet-black recessed vent throats populated with closely-spaced, glossy painted Midnight Navy
    // arched louver slats oriented cleanly to the 3D surface normal on both sidepod shoulders & smoothed engine-cover flanks!
    const sidepodSlatGeo = makeSweptAirfoilGeometry({
      spanSteps: 6,
      profileSegs: 10,
      sampleSection: (t) => {
        const u = (t - 0.5) * 2;
        return {
          x: 0.014,
          y: 0.0018 * (1 - u * u),
          z: u * 0.031,
          chord: 0.028 * (1 - 0.10 * u * u),
          thickness: 0.0042,
          camber: -0.06,
          pitch: -0.18
        };
      }
    });
    const engineSlatGeo = makeSweptAirfoilGeometry({
      spanSteps: 6,
      profileSegs: 10,
      sampleSection: (t) => {
        const u = (t - 0.5) * 2;
        return {
          x: 0.012,
          y: 0.0018 * (1 - u * u),
          z: u * 0.023,
          chord: 0.025 * (1 - 0.10 * u * u),
          thickness: 0.0040,
          camber: -0.06,
          pitch: -0.20
        };
      }
    });
    const ventBackingMat = instanceMaterial(new THREE.MeshStandardMaterial({
      color: 0x040609,
      roughness: 0.96,
      metalness: 0.02,
      envMapIntensity: 0.05,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1
    }));
    const ventBackGeos = [];
    const extraSlatGeos = [];
    const upVec = new THREE.Vector3(0, 1, 0);
    const bladeQuat = new THREE.Quaternion();
    const bladeNorm = new THREE.Vector3();
    const mat4Tmp = new THREE.Matrix4();
    const scaleOne = new THREE.Vector3(1, 1, 1);

    for (const sign of [-1, 1]) {
      const podMesh = sidepods[sign];

      // 1) Sleek narrow jet-black recessed vent throat along sidepod top shoulder (width 64 mm).
      ventBackGeos.push(makeConformingPatchGeometry(ray, [podMesh], {
        uSteps: 4,
        vSteps: 14,
        offset: 0.0014,
        offsetAlongNegDir: true,
        sampleRay: (u, v) => {
          const lx = mapBodyX(lerp(0.07, -0.63, v));
          const centerZ = sign * lerp(0.556, 0.504, v);
          const lz = centerZ + (0.5 - u) * 0.064;
          return {
            origin: new THREE.Vector3(lx, 0.95, lz),
            dir: downDir,
            fallback: new THREE.Vector3(lx, lerp(0.562, 0.525, v), lz)
          };
        }
      }));

      // 2) Sleek narrow jet-black recessed vent throat along #41 smoothed monotonic engine-cover shoulder flank!
      // Cast diagonally perpendicular to the ~55-deg sloped engine-cover flank so slot width stays a crisp ~44 mm (no stretched tape!).
      const ecDir = new THREE.Vector3(0, -0.52, -sign * 0.854).normalize();
      const ecTanV = new THREE.Vector3(0, 0.854, -sign * 0.52).normalize();
      const ecCenterY = (t) => lerp(0.625, 0.478, t);
      const ecOriginAt = (gx, t, offsetV) => new THREE.Vector3(
        gx,
        ecCenterY(t) + 0.28 + ecTanV.y * offsetV,
        sign * 0.62 + ecTanV.z * offsetV
      );
      ventBackGeos.push(makeConformingPatchGeometry(ray, [engineCover], {
        uSteps: 16,
        vSteps: 3,
        offset: 0.0014,
        offsetAlongNegDir: true,
        sampleRay: (u, v) => {
          // Right (+Z): u=0 rear -> u=1 front (+X); Left (-Z): u=0 front -> u=1 rear (-X) => (+u)x(+v) = -ecDir OUTWARD!
          const tFwd = sign > 0 ? u : (1 - u);
          const tRear = 1 - tFwd;
          const gx = mapBodyX(lerp(-0.56, -1.24, tRear));
          const offV = (v - 0.5) * 0.044;
          return {
            origin: ecOriginAt(gx, tRear, offV),
            dir: ecDir,
            fallback: new THREE.Vector3(gx, ecCenterY(tRear) + ecTanV.y * offV, sign * lerp(0.22, 0.16, tRear))
          };
        }
      }));

      {
        const podMeshes = collectRaycastMeshes([podMesh]);
        const coverMeshes = collectRaycastMeshes([engineCover]);
        const probeDownTangent = (targetMeshes, px, pz) => {
          ray.set(new THREE.Vector3(px, 1.05, pz), downDir);
          const hC = raycastSpatialMeshes(ray, targetMeshes);
          if (!hC.length) return null;
          const yC = hC[0].point.y;
          ray.set(new THREE.Vector3(px + 0.022, 1.05, pz), downDir);
          const hX = raycastSpatialMeshes(ray, targetMeshes);
          ray.set(new THREE.Vector3(px, 1.05, pz + 0.022), downDir);
          const hZ = raycastSpatialMeshes(ray, targetMeshes);
          const dxY = hX.length ? (hX[0].point.y - yC) / 0.022 : 0;
          const dzY = hZ.length ? (hZ[0].point.y - yC) / 0.022 : 0;
          bladeNorm.set(-clamp(dxY, -0.7, 0.7), 1, -clamp(dzY, -0.7, 0.7)).normalize();
          bladeQuat.setFromUnitVectors(upVec, bladeNorm);
          return { y: yC, quat: bladeQuat.clone() };
        };

        // 11 closely-spaced high-contrast painted Midnight Navy sidepod shoulder louver slats:
        // even indices 0,2,4,6,8,10 -> named `sidepod-louvre-right/left-0..5` (strictly proud +3.8 mm!);
        // odd indices 1,3,5,7,9 -> merged into extraSlatGeos so zero geometry-budget overhead!
        for (let k = 0; k < 11; k += 1) {
          const frac = k / 10;
          const lx = mapBodyX(lerp(0.04, -0.60, frac));
          const lz = sign * lerp(0.556, 0.504, frac);
          const hit = probeDownTangent(podMeshes, lx, lz) || probeDownTangent(coverMeshes, lx, lz);
          if (k % 2 === 0) {
            const idx = k / 2;
            const louvre = new THREE.Mesh(sidepodSlatGeo, MAT.paintDeep);
            louvre.name = 'sidepod-louvre-' + (sign > 0 ? 'right-' : 'left-') + idx;
            if (hit) {
              louvre.position.set(lx, hit.y + 0.0038, lz);
              louvre.quaternion.copy(hit.quat);
            } else {
              louvre.position.set(lx, lerp(0.562, 0.525, frac), lz);
            }
            addBodyMesh(louvre, { cast: false });
          } else if (hit) {
            const g = sidepodSlatGeo.clone();
            mat4Tmp.compose(new THREE.Vector3(lx, hit.y + 0.0038, lz), hit.quat, scaleOne);
            g.applyMatrix4(mat4Tmp);
            extraSlatGeos.push(g);
          }
        }

        // 10 closely-spaced crisp painted Midnight Navy louver slats bridging cleanly across the #41 smoothed engine-cover shoulder slot!
        const slatBasisX = new THREE.Vector3();
        const slatBasisY = new THREE.Vector3();
        const slatBasisZ = new THREE.Vector3();
        const slatMat = new THREE.Matrix4();
        for (let i = 0; i < 10; i += 1) {
          const frac = (i + 0.5) / 10;
          const gx = mapBodyX(lerp(-0.58, -1.22, frac));
          ray.set(ecOriginAt(gx, frac, 0), ecDir);
          const hC = raycastSpatialMeshes(ray, coverMeshes);
          if (!hC.length) continue;
          const pC = hC[0].point;
          ray.set(ecOriginAt(gx + 0.025, frac, 0), ecDir);
          const hFwd = raycastSpatialMeshes(ray, coverMeshes);
          ray.set(ecOriginAt(gx, frac, 0.018), ecDir);
          const hUp = raycastSpatialMeshes(ray, coverMeshes);

          // Construct exact orthonormal tangent basis (X=forward along flank, Z=transverse across slot, Y=outward normal).
          slatBasisX.copy(hFwd.length ? hFwd[0].point.clone().sub(pC) : new THREE.Vector3(1, 0, 0)).normalize();
          const upSpan = hUp.length ? hUp[0].point.clone().sub(pC).normalize() : ecTanV.clone();
          // Outward normal opposes ecDir.
          slatBasisY.crossVectors(slatBasisX, upSpan).normalize();
          if (slatBasisY.dot(ecDir) > 0) slatBasisY.negate();
          slatBasisZ.crossVectors(slatBasisX, slatBasisY).normalize();
          slatBasisX.crossVectors(slatBasisY, slatBasisZ).normalize();

          const g = engineSlatGeo.clone();
          slatMat.makeBasis(slatBasisX, slatBasisY, slatBasisZ);
          slatMat.setPosition(
            pC.x + slatBasisY.x * 0.0036,
            pC.y + slatBasisY.y * 0.0036,
            pC.z + slatBasisY.z * 0.0036
          );
          g.applyMatrix4(slatMat);
          extraSlatGeos.push(g);
        }
      }
    }
    engineSlatGeo.dispose();
    const ventBacking = new THREE.Mesh(mergeBufferGeometries(ventBackGeos), ventBackingMat);
    ventBacking.name = 'cooling-louver-recess-panels';
    ventBacking.userData.isDecal = true;
    ventBacking.renderOrder = 2;
    addBodyMesh(ventBacking, { cast: false, receive: true });
    if (extraSlatGeos.length > 0) {
      addBodyMesh(new THREE.Mesh(mergeBufferGeometries(extraSlatGeos), MAT.paintDeep), { cast: false });
    }
  }

  /* ============================= 8. COHESIVE 2026 SURFACE-CONFORMING LIVERY & DECALS ============================= */
  {
    // 8a. Razor-slim W17 two-tone nose & forward chassis livery (#40 + #41):
    // Bright Glacier Pearl White forms a taut dorsal spear across upper nose/cockpit, while lower flanks & elevated keel
    // below the flowing Vermilion/Teal flank speed-lance drop into Deep Midnight Navy seamlessly uniting nose & sidepods!
    const noseStations = [
      { dx: -1.48, yBot: 0.056, ySplit: 0.506, yTop: 0.642 },
      { dx: -1.25, yBot: 0.072, ySplit: 0.496, yTop: 0.629 },
      { dx: -0.90, yBot: 0.152, ySplit: 0.452, yTop: 0.574 },
      { dx: -0.55, yBot: 0.218, ySplit: 0.408, yTop: 0.528 },
      { dx: -0.20, yBot: 0.266, ySplit: 0.368, yTop: 0.482 },
      { dx:  0.00, yBot: 0.269, ySplit: 0.338, yTop: 0.444 },
      { dx:  0.35, yBot: 0.232, ySplit: 0.278, yTop: 0.347 },
      { dx:  0.68, yBot: 0.176, ySplit: 0.206, yTop: 0.254 },
      { dx:  0.86, yBot: 0.146, ySplit: 0.165, yTop: 0.198 }
    ];
    const sampleNoseEnv = (x) => {
      const dx = x - xF;
      if (dx <= noseStations[0].dx) return noseStations[0];
      const last = noseStations[noseStations.length - 1];
      if (dx >= last.dx) return last;
      for (let i = 0; i < noseStations.length - 1; i += 1) {
        const a = noseStations[i];
        const b = noseStations[i + 1];
        if (dx >= a.dx && dx <= b.dx) {
          const t = (dx - a.dx) / (b.dx - a.dx);
          return {
            yBot: lerp(a.yBot, b.yBot, t),
            ySplit: lerp(a.ySplit, b.ySplit, t),
            yTop: lerp(a.yTop, b.yTop, t)
          };
        }
      }
      return last;
    };

    // Dark Midnight Navy lower forward chassis & elevated-keel nose flank panels (raycast-conformed, 0 buried / 0 misses!).
    const noseLowerFlankGeos = [];
    const noseFlankRedGeos = [];
    const noseFlankTealGeos = [];
    const flankXMin = xF - 1.46;
    const flankXMax = xF + 0.84;
    for (const sign of [-1, 1]) {
      const inwardDir = new THREE.Vector3(0, 0, -sign);
      noseLowerFlankGeos.push(makeConformingPatchGeometry(ray, [monocoque], {
        uSteps: 26,
        vSteps: 6,
        offset: 0.0024,
        offsetAlongNegDir: true,
        sampleRay: (u, v) => {
          const x = sign > 0 ? lerp(flankXMin, flankXMax, u) : lerp(flankXMax, flankXMin, u);
          const env = sampleNoseEnv(x);
          const y = lerp(env.yBot + 0.008, env.ySplit, v);
          return {
            origin: new THREE.Vector3(x, y, sign * 0.55),
            dir: inwardDir,
            fallback: new THREE.Vector3(x, y, sign * 0.14)
          };
        }
      }));
      // Continuous Signal Vermilion + Electric Ice Teal flank speed-lance crowning the two-tone dark/white split!
      noseFlankRedGeos.push(makeConformingPatchGeometry(ray, [monocoque], {
        uSteps: 24,
        vSteps: 2,
        offset: 0.0030,
        offsetAlongNegDir: true,
        sampleRay: (u, v) => {
          const x = sign > 0 ? lerp(xF - 1.40, xF + 0.82, u) : lerp(xF + 0.82, xF - 1.40, u);
          const env = sampleNoseEnv(x);
          const y = env.ySplit + (v - 0.5) * 0.015;
          return {
            origin: new THREE.Vector3(x, y, sign * 0.55),
            dir: inwardDir,
            fallback: new THREE.Vector3(x, y, sign * 0.14)
          };
        }
      }));
      noseFlankTealGeos.push(makeConformingPatchGeometry(ray, [monocoque], {
        uSteps: 24,
        vSteps: 2,
        offset: 0.0032,
        offsetAlongNegDir: true,
        sampleRay: (u, v) => {
          const x = sign > 0 ? lerp(xF - 1.40, xF + 0.80, u) : lerp(xF + 0.80, xF - 1.40, u);
          const env = sampleNoseEnv(x);
          const y = env.ySplit - 0.013 + (v - 0.5) * 0.009;
          return {
            origin: new THREE.Vector3(x, y, sign * 0.55),
            dir: inwardDir,
            fallback: new THREE.Vector3(x, y, sign * 0.14)
          };
        }
      }));
    }
    const noseLowerFlanks = new THREE.Mesh(mergeBufferGeometries(noseLowerFlankGeos), MAT.paintDeep);
    noseLowerFlanks.name = 'w17-nose-lower-flanks';
    noseLowerFlanks.userData.isDecal = true;
    noseLowerFlanks.renderOrder = 2;
    addBodyMesh(noseLowerFlanks, { cast: false, receive: true });

    // Sleek upper-deck nose tip Vermilion chevron + slender twin shoulder pinstripes tucked cleanly inside #41 slim nose width!
    const noseSpearGeos = [...noseFlankRedGeos];
    const noseTealGeos = [...noseFlankTealGeos];
    noseSpearGeos.push(makeConformingPatchGeometry(ray, [monocoque], {
      uSteps: 4,
      vSteps: 6,
      offset: 0.0026,
      offsetAlongNegDir: true,
      sampleRay: (u, v) => {
        const x = lerp(xF + 0.960, xF + 0.72, v);
        const halfW = lerp(0.010, 0.052, Math.pow(v, 0.88));
        const z = (0.5 - u) * 2 * halfW;
        return {
          origin: new THREE.Vector3(x, 0.95, z),
          dir: downDir,
          fallback: new THREE.Vector3(x, lerp(0.162, 0.242, v), z)
        };
      }
    }));
    for (const sign of [-1, 1]) {
      noseSpearGeos.push(makeConformingPatchGeometry(ray, [monocoque], {
        uSteps: 2,
        vSteps: 20,
        offset: 0.0026,
        offsetAlongNegDir: true,
        sampleRay: (u, v) => {
          const x = lerp(xF + 0.73, xF - 1.24, v);
          const baseZ = lerp(0.048, 0.156, Math.pow(v, 0.82));
          const w = lerp(0.010, 0.016, v);
          const z = sign * baseZ + (0.5 - u) * w;
          return {
            origin: new THREE.Vector3(x, 0.95, z),
            dir: downDir,
            fallback: new THREE.Vector3(x, lerp(0.242, 0.629, v), z)
          };
        }
      }));
      noseTealGeos.push(makeConformingPatchGeometry(ray, [monocoque], {
        uSteps: 2,
        vSteps: 22,
        offset: 0.0029,
        offsetAlongNegDir: true,
        sampleRay: (u, v) => {
          const x = lerp(xF + 0.92, xF - 1.24, v);
          const baseZ = lerp(0.018, 0.138, Math.pow(v, 0.84));
          const z = sign * baseZ + (0.5 - u) * 0.007;
          return {
            origin: new THREE.Vector3(x, 0.95, z),
            dir: downDir,
            fallback: new THREE.Vector3(x, lerp(0.172, 0.629, v), z)
          };
        }
      }));
    }
    const noseSpear = new THREE.Mesh(mergeBufferGeometries(noseSpearGeos), MAT.paintAccent);
    noseSpear.userData.isDecal = true;
    noseSpear.renderOrder = 2;
    addBodyMesh(noseSpear, { cast: false, receive: true });

    const noseTeal = new THREE.Mesh(mergeBufferGeometries(noseTealGeos), MAT.paintTeal);
    noseTeal.userData.isDecal = true;
    noseTeal.renderOrder = 2;
    addBodyMesh(noseTeal, { cast: false, receive: true });

    // 8b. Bold tilted racing number #26 conformed cleanly onto the razor-slim #41 pearl-white nose deck (xF+0.20..+0.55, |z|<=0.082)!
    const noseDecalGeo = makeConformingPatchGeometry(ray, [monocoque], {
      uSteps: 8,
      vSteps: 10,
      offset: 0.0040,
      offsetAlongNegDir: true,
      sampleRay: (u, v) => {
        const x = lerp(xF + 0.55, xF + 0.20, v);
        const z = lerp(0.082, -0.082, u);
        return {
          origin: new THREE.Vector3(x, 0.95, z),
          dir: downDir,
          fallback: new THREE.Vector3(x, lerp(0.29, 0.39, v), z)
        };
      }
    });
    const noseNumber = new THREE.Mesh(noseDecalGeo, textMaterialNumberNose());
    noseNumber.name = 'nose-decal-26';
    noseNumber.userData.isDecal = true;
    noseNumber.renderOrder = 3;
    addBodyMesh(noseNumber, { cast: false, receive: false });

    // 8c. Sidepod flow-following Vermilion & Electric Teal flank spears + conformed FS-26 sidepod wordmark (#31 L=3.40)!
    const spVermilionGeos = [];
    const spTealGeos = [];

    for (const sign of [-1, 1]) {
      const podMesh = sidepods[sign];
      const inwardDir = new THREE.Vector3(0, 0, -sign);

      // Signal Vermilion sweep flowing cleanly along upper sidepod shoulder crease into swept visor corner.
      spVermilionGeos.push(makeConformingPatchGeometry(ray, [podMesh], {
        uSteps: 16,
        vSteps: 2,
        offset: 0.0028,
        offsetAlongNegDir: true,
        sampleRay: (u, v) => {
          const t = sign > 0 ? u : (1 - u);
          const x = mapBodyX(lerp(-0.68, 0.48, t));
          const yCenter = lerp(0.415, 0.525, Math.pow(t, 0.82));
          const y = yCenter + (v - 0.5) * lerp(0.015, 0.024, t);
          return {
            origin: new THREE.Vector3(x, y, sign * 1.15),
            dir: inwardDir,
            fallback: new THREE.Vector3(x, y, sign * 0.62)
          };
        }
      }));

      // Razor-thin Electric Ice Teal hybrid pinstripe hugging right beneath the Vermilion shoulder crease.
      spTealGeos.push(makeConformingPatchGeometry(ray, [podMesh], {
        uSteps: 16,
        vSteps: 2,
        offset: 0.0031,
        offsetAlongNegDir: true,
        sampleRay: (u, v) => {
          const t = sign > 0 ? u : (1 - u);
          const x = mapBodyX(lerp(-0.68, 0.48, t));
          const yCenter = lerp(0.398, 0.502, Math.pow(t, 0.82));
          const y = yCenter + (v - 0.5) * 0.010;
          return {
            origin: new THREE.Vector3(x, y, sign * 1.15),
            dir: inwardDir,
            fallback: new THREE.Vector3(x, y, sign * 0.62)
          };
        }
      }));

      // Conformed FS-26 sidepod wordmark (`sidepod-decal-right/left`, seated cleanly above #31 cobra-belly undercut!).
      const spDecalGeo = makeConformingPatchGeometry(ray, [podMesh], {
        uSteps: 16,
        vSteps: 6,
        offset: 0.0040,
        offsetAlongNegDir: true,
        sampleRay: (u, v) => {
          const xRef = sign > 0 ? lerp(-0.62, 0.22, u) : lerp(0.22, -0.62, u);
          const x = mapBodyX(xRef);
          const tFwd = (xRef - (-0.62)) / (0.22 - (-0.62));
          const yBase = lerp(0.335, 0.415, clamp(tFwd, 0, 1));
          const y = yBase + (v - 0.5) * 0.122;
          return {
            origin: new THREE.Vector3(x, y, sign * 1.15),
            dir: inwardDir,
            fallback: new THREE.Vector3(x, y, sign * 0.64)
          };
        }
      });
      const sidepodDecal = new THREE.Mesh(spDecalGeo, textMaterialSidepod(sign > 0 ? 'right' : 'left'));
      sidepodDecal.name = 'sidepod-decal-' + (sign > 0 ? 'right' : 'left');
      sidepodDecal.userData.isDecal = true;
      sidepodDecal.renderOrder = 3;
      addBodyMesh(sidepodDecal, { cast: false, receive: false });
    }

    const spVermilion = new THREE.Mesh(mergeBufferGeometries(spVermilionGeos), MAT.paintAccent);
    spVermilion.userData.isDecal = true;
    spVermilion.renderOrder = 2;
    addBodyMesh(spVermilion, { cast: false, receive: true });

    const spTeal = new THREE.Mesh(mergeBufferGeometries(spTealGeos), MAT.paintTeal);
    spTeal.userData.isDecal = true;
    spTeal.renderOrder = 2;
    addBodyMesh(spTeal, { cast: false, receive: true });

    // 8d. Engine-cover shark-fin top Vermilion trim + #26 shark-fin decals mapped identically onto deformed bodyRearBridge!
    const finTrimGeo = makeConformingPatchGeometry(ray, [engineCover], {
      uSteps: 2,
      vSteps: 14,
      offset: 0.0032,
      offsetAlongNegDir: true,
      sampleRay: (u, v) => {
        const x = mapBodyX(lerp(-0.44, -1.56, v));
        const z = (0.5 - u) * 0.014;
        return {
          origin: new THREE.Vector3(x, 1.15, z),
          dir: downDir,
          fallback: new THREE.Vector3(x, lerp(0.955, 0.815, v), z)
        };
      }
    });
    finTrimMisses = finTrimGeo.userData.rayMisses || 0;
    const finTrim = new THREE.Mesh(finTrimGeo, MAT.paintAccent);
    finTrim.name = 'shark-fin-trim';
    finTrim.userData.isDecal = true;
    finTrim.renderOrder = 2;
    addBodyMesh(finTrim, { cast: false, receive: true });

    const finDecalGeos = [];
    for (const sign of [-1, 1]) {
      const inwardDir = new THREE.Vector3(0, 0, -sign);
      const geo = makeConformingPatchGeometry(ray, [engineCover], {
        uSteps: 6,
        vSteps: 4,
        offset: 0.0035,
        offsetAlongNegDir: true,
        sampleRay: (u, v) => {
          const xRef = sign > 0 ? lerp(-1.40, -1.04, u) : lerp(-1.04, -1.40, u);
          const x = mapBodyX(xRef);
          const y = lerp(0.675, 0.815, v);
          return {
            origin: new THREE.Vector3(x, y, sign * 0.45),
            dir: inwardDir,
            fallback: new THREE.Vector3(x, y, sign * 0.013)
          };
        }
      });
      finDecalMisses += geo.userData.rayMisses || 0;
      finDecalGeos.push(geo);
    }
    const finNumber = new THREE.Mesh(mergeBufferGeometries(finDecalGeos), textMaterialFinNumber());
    finNumber.name = 'fin-decal-26';
    finNumber.userData.isDecal = true;
    finNumber.renderOrder = 3;
    addBodyMesh(finNumber, { cast: false, receive: false });

    // 8e. Authentic FIA Yellow ERS HV Triangle + Red N/E Marshal Badges beside cockpit shoulders!
    const badgeGeos = [];
    for (const sign of [-1, 1]) {
      const inwardDir = new THREE.Vector3(0, 0, -sign);
      badgeGeos.push(makeConformingPatchGeometry(ray, [monocoque], {
        uSteps: 6,
        vSteps: 3,
        offset: 0.0036,
        offsetAlongNegDir: true,
        sampleRay: (u, v) => {
          const x = sign > 0 ? lerp(xCockpit + 0.08, xCockpit + 0.27, u) : lerp(xCockpit + 0.27, xCockpit + 0.08, u);
          const y = lerp(0.540, 0.612, v);
          return {
            origin: new THREE.Vector3(x, y, sign * 0.70),
            dir: inwardDir,
            fallback: new THREE.Vector3(x, y, sign * 0.312)
          };
        }
      }));
    }
    const marshalBadges = new THREE.Mesh(mergeBufferGeometries(badgeGeos), textMaterialMarshalBadges());
    marshalBadges.name = 'fia-marshal-badges';
    marshalBadges.userData.isDecal = true;
    marshalBadges.renderOrder = 3;
    addBodyMesh(marshalBadges, { cast: false, receive: false });
  }

  // Record exact bodywork scaling & clearance diagnostics for packaging tests.
  {
    const fwObj = bodywork.getObjectByName('front-wing-static');
    const rwObj = bodywork.getObjectByName('rear-wing-static');
    const fwBox = measureObjectBox(fwObj);
    const rwBox = measureObjectBox(rwObj);
    let rwPylonMaxX = -Infinity;
    if (rwObj) {
      rwObj.traverse((obj) => {
        if (!obj.isMesh || !obj.geometry || !obj.geometry.attributes.position) return;
        const p = obj.geometry.attributes.position;
        for (let i = 0; i < p.count; i += 1) {
          if (Math.abs(p.getZ(i)) < 0.15) {
            rwPylonMaxX = Math.max(rwPylonMaxX, p.getX(i));
          }
        }
      });
    }
    let bargeboardMaxAbsZ = 0;
    let floorWheelPenetrations = 0;
    const wheelR = Number.isFinite(dims.R) ? dims.R : 0.355;
    const halfWF = (Number.isFinite(dims.wF) ? dims.wF : 0.280) * 0.5;
    const halfWR = (Number.isFinite(dims.wR) ? dims.wR : 0.375) * 0.5;
    const steerAngs = [0, 18 * Math.PI / 180, -18 * Math.PI / 180];
    if (floor) {
      floor.traverse((obj) => {
        if (!obj.isMesh || !obj.geometry || !obj.geometry.attributes.position) return;
        const p = obj.geometry.attributes.position;
        for (let i = 0; i < p.count; i += 1) {
          const px = p.getX(i);
          const py = p.getY(i);
          const pz = p.getZ(i);
          const az = Math.abs(pz);
          if (px > xF - 1.35 && az > bargeboardMaxAbsZ) bargeboardMaxAbsZ = az;
          // Rear wheel cylinders (RL/RR)
          if (Math.abs(px - xR) < wheelR && az > zR - halfWR + 1e-4 && az < zR + halfWR - 1e-4) {
            const dx = px - xR;
            const dy = py - wheelR;
            if (dx * dx + dy * dy < (wheelR - 1e-4) * (wheelR - 1e-4)) {
              floorWheelPenetrations += 1;
              continue;
            }
          }
          // Front wheel cylinders (FL/FR, checked straight and at ±18° full lock)
          if (Math.abs(px - xF) < wheelR + halfWF + 0.05) {
            const dy = py - wheelR;
            const rLimSq = (wheelR - 1e-4) * (wheelR - 1e-4);
            if (dy * dy < rLimSq) {
              const sgn = pz < 0 ? -1 : 1;
              const dzBase = pz - sgn * zF;
              const dxBase = px - xF;
              let hitF = false;
              for (let s = 0; s < steerAngs.length; s += 1) {
                const c = Math.cos(steerAngs[s]);
                const sn = Math.sin(steerAngs[s]);
                const lx = dxBase * c + dzBase * sn;
                const lz = -dxBase * sn + dzBase * c;
                if (Math.abs(lz) < halfWF - 1e-4 && lx * lx + dy * dy < rLimSq) {
                  hitF = true;
                  break;
                }
              }
              if (hitF) floorWheelPenetrations += 1;
            }
          }
        }
      });
    }
    CAR.diag.bodyworkScaling = {
      coverMinX: coverBox.min.x,
      rearCarrierMaxX: rearCarrierBox.max.x,
      rearBodyGapMm: Math.max(0, (coverBox.min.x - rearCarrierBox.max.x) * 1000),
      rwPylonMaxX,
      rearWingPylonOverlapMm: Number.isFinite(rwPylonMaxX) ? Math.max(0, (rwPylonMaxX - coverBox.min.x) * 1000) : 0,
      finTrimMisses,
      finDecalMisses,
      floorStayMisses,
      bargeboardMaxAbsZ,
      frontWingMaxAbsZ: Math.max(Math.abs(fwBox.min.z), Math.abs(fwBox.max.z)),
      floorWheelPenetrations,
      rwStaticMaxY: rwBox.max.y,
      rwEndplateInnerZ: 0.516 * rearSpanScale
    };
  }

  registerShellGroup(bodywork);
  CAR.bodyworkGroup = bodywork;
  S.bodyPivot.add(bodywork);
  return bodywork;
}
