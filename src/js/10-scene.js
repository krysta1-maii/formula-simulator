/* =========================================================================
   10-scene.js — renderer, environment, tilt rig, camera and force overlays
   ========================================================================= */

const S = {
  initialized: false,
  host: null,
  renderer: null,
  scene: null,
  camera: null,
  roadGroup: null,
  carRoot: null,
  bodyPivot: null,
  loadOverlay: null,
  cgOverlay: null,
  envRT: null,
  labels: {},
  labelAnchors: [],
  cgWorld: new THREE.Vector3(),
  projWorld: new THREE.Vector3(),
  aeroCopWorld: new THREE.Vector3(),
  aeroCopPos: [0, 0, 0],
  aeroArrowLen: 0,
  teardownDone: false,
  listeners: [],
  resizeObserver: null,
  portraitChange: null,
  reducedMotionChange: null,
  viewportSize: { width: 1280, height: 720 },
  safeAreaCurrent: null,
  safeAreaTarget: null,
  safeAreaTransition: null
};

const MAT = {};
const TEX = {};

/**
 * Camera presets.
 *
 * theta  azimuth around +Y (0 = in front of the car, PI/2 = right side)
 * phi    polar angle from +Y (PI/2 = exactly level, 0.002 = plan view)
 * zoom   visible world height in metres at the target plane; the projection
 *        derives the perspective distance or the orthographic frustum from it.
 * fitWidth  on narrow viewports the visible width (zoom * aspect) must stay
 *           above this value, otherwise the long car overflows the screen.
 */
const CAMERA_PRESETS = {
  threeQuarter: { theta: 0.62, phi: 1.22, zoom: 5.79, fitWidth: 6.2, target: [0, 0.55, 0], projection: 'perspective' },
  side: { theta: Math.PI / 2, phi: Math.PI / 2, zoom: 6.0, fitWidth: 6.3, target: [0, 0.55, 0], projection: 'orthographic' },
  front: { theta: 0, phi: Math.PI / 2, zoom: 2.45, fitWidth: 3.1, target: [0, 0.55, 0], projection: 'orthographic' },
  rear: { theta: Math.PI, phi: Math.PI / 2, zoom: 2.45, fitWidth: 3.1, target: [0, 0.55, 0], projection: 'orthographic' },
  top: { theta: Math.PI / 2, phi: 0.002, zoom: 6.0, fitWidth: 6.3, target: [0, 0.55, 0], projection: 'orthographic' },
  portrait: { theta: 0.26, phi: 1.18, zoom: 8.05, fitWidth: 5.0, target: [0, 0.55, 0], projection: 'perspective' },
  inspectSteering: { theta: 0.55, phi: 0.72, zoom: 1.65, target: [1.58, 0.34, 0], arc: 0.22 },
  inspectDrivetrain: { theta: 2.40, phi: 0.70, zoom: 1.65, target: [-1.56, 0.28, 0], arc: 0.22 },
  inspectArb: { theta: 0.32, phi: 0.68, zoom: 1.55, target: [1.44, 0.40, 0], arc: 0.22 },
  inspectArbRear: { theta: 2.55, phi: 0.52, zoom: 1.55, target: [-1.34, 0.27, 0], arc: 0.22 }
};

const PORTRAIT_QUERY = window.matchMedia('(max-width: 980px) and (orientation: portrait)');

const CAMERA = {
  // Current, rendered orbit state. The camera never rolls: up is always +Y.
  theta: 0.62,
  phi: 1.22,
  zoom: 5.79,
  target: new THREE.Vector3(0, 0.55, 0),
  // Damped targets used by direct manipulation and auto-rotate.
  goalTheta: 0.62,
  goalPhi: 1.22,
  goalZoom: 5.79,
  goalTarget: new THREE.Vector3(0, 0.55, 0),
  // 'perspective' or 'orthographic'; the axis presets use orthographic.
  projection: 'perspective',
  preset: 'threeQuarter',
  mode: 'preset', // 'preset' | 'followOrbit' | 'chase'
  carWorld: new THREE.Vector3(0, 0.55, 0),
  carYaw: 0,
  followOffset: new THREE.Vector3(),
  followGoalOffset: new THREE.Vector3(),
  localTheta: 0.62,
  goalLocalTheta: 0.62,
  localOffset: new THREE.Vector3(),
  goalLocalOffset: new THREE.Vector3(),
  headingLocked: false,
  transition: null,
  dragging: null,
  pointers: new Map(),
  pinch: null,
  userMoved: false,
  enabled: true,
  onChange: null
};

const REDUCED_MOTION_QUERY = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)');
let REDUCED_MOTION = Boolean(REDUCED_MOTION_QUERY && REDUCED_MOTION_QUERY.matches);

/* ------------------------------ utilities ------------------------------ */

function makeCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function canvasTexture(canvas, { srgb = true, repeat = null } = {}) {
  const texture = new THREE.CanvasTexture(canvas);
  if (srgb) texture.encoding = THREE.sRGBEncoding;
  if (repeat) {
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.repeat.set(repeat[0], repeat[1]);
  }
  texture.anisotropy = Math.min(8, S.renderer ? S.renderer.capabilities.getMaxAnisotropy() : 4);
  return texture;
}

function mulberry32(seed) {
  return function random() {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

/* ------------------------------ textures ------------------------------ */

function createAsphaltTexture() {
  const size = 1024;
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d');
  const random = mulberry32(20261031);

  ctx.fillStyle = '#262a2f';
  ctx.fillRect(0, 0, size, size);

  const wash = ctx.createLinearGradient(0, 0, size, size);
  wash.addColorStop(0, 'rgba(75,83,92,0.22)');
  wash.addColorStop(0.42, 'rgba(24,27,31,0.12)');
  wash.addColorStop(1, 'rgba(10,12,15,0.35)');
  ctx.fillStyle = wash;
  ctx.fillRect(0, 0, size, size);

  // Coarse aggregate.
  for (let i = 0; i < 9000; i += 1) {
    const x = random() * size;
    const y = random() * size;
    const r = 0.35 + random() * 1.6;
    const tone = 80 + Math.floor(random() * 75);
    ctx.fillStyle = `rgba(${tone},${tone + 3},${tone + 6},${0.16 + random() * 0.22})`;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  // Fine speckle.
  for (let i = 0; i < 18000; i += 1) {
    const x = random() * size;
    const y = random() * size;
    const tone = 30 + Math.floor(random() * 100);
    ctx.fillStyle = `rgba(${tone},${tone},${tone},${0.06 + random() * 0.12})`;
    ctx.fillRect(x, y, 1, 1);
  }

  // Slightly darker wheel-polished lanes.
  ctx.save();
  ctx.globalAlpha = 0.16;
  const lane = ctx.createLinearGradient(0, 300, 0, 740);
  lane.addColorStop(0, 'rgba(4,6,8,0)');
  lane.addColorStop(0.5, 'rgba(4,6,8,0.75)');
  lane.addColorStop(1, 'rgba(4,6,8,0)');
  ctx.fillStyle = lane;
  ctx.fillRect(0, 300, size, 440);
  ctx.restore();

  // Faint expansion joints.
  ctx.strokeStyle = 'rgba(8,10,12,0.35)';
  ctx.lineWidth = 3;
  [0.34, 0.68].forEach((u) => {
    ctx.beginPath();
    ctx.moveTo(u * size, 0);
    ctx.lineTo(u * size, size);
    ctx.stroke();
  });

  // A few hairline cracks.
  ctx.strokeStyle = 'rgba(9,11,13,0.42)';
  ctx.lineWidth = 1.1;
  const cracks = [
    [[120, 180], [148, 240], [130, 310], [172, 372]],
    [[810, 520], [790, 600], [830, 654], [806, 738]],
    [[430, 860], [488, 804], [540, 818], [588, 784]],
    [[715, 168], [684, 220], [706, 274], [692, 326]]
  ];
  cracks.forEach((points) => {
    ctx.beginPath();
    points.forEach(([x, y], index) => {
      if (index === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  });

  // Sparse rubber pickup.
  for (let i = 0; i < 80; i += 1) {
    ctx.fillStyle = `rgba(5,6,7,${0.04 + random() * 0.08})`;
    ctx.beginPath();
    ctx.ellipse(random() * size, random() * size, 2 + random() * 9, 1 + random() * 3, random() * Math.PI, 0, Math.PI * 2);
    ctx.fill();
  }

  return canvasTexture(canvas, { repeat: [1.35, 1.0] });
}

function createProvingGroundTexture() {
  const size = 512;
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d');
  const random = mulberry32(20260602);

  ctx.fillStyle = '#20242a';
  ctx.fillRect(0, 0, size, size);

  // Fast asphalt speckle for speed perception at 50–330 km/h.
  for (let i = 0; i < 2200; i += 1) {
    const x = random() * size;
    const y = random() * size;
    const s = 1 + (random() > 0.7 ? 1 : 0);
    const tone = 62 + Math.floor(random() * 52);
    ctx.fillStyle = `rgba(${tone},${tone + 2},${tone + 5},${0.10 + random() * 0.13})`;
    ctx.fillRect(x, y, s, s);
  }

  // Metric 20 m tile with 5 m sub-grid and bold 20 m perimeter lines.
  const sub = size / 4;
  ctx.strokeStyle = 'rgba(130, 152, 178, 0.15)';
  ctx.lineWidth = 1.5;
  for (let i = 1; i < 4; i += 1) {
    const p = i * sub;
    ctx.beginPath();
    ctx.moveTo(p, 0); ctx.lineTo(p, size);
    ctx.moveTo(0, p); ctx.lineTo(size, p);
    ctx.stroke();
  }
  ctx.strokeStyle = 'rgba(218, 212, 198, 0.30)';
  ctx.lineWidth = 2.5;
  ctx.strokeRect(1.5, 1.5, size - 3, size - 3);

  // Subtle corner cross ticks at 10 m intersections.
  ctx.strokeStyle = 'rgba(69, 217, 200, 0.28)';
  ctx.lineWidth = 2;
  const c = size / 2;
  ctx.beginPath();
  ctx.moveTo(c - 12, c); ctx.lineTo(c + 12, c);
  ctx.moveTo(c, c - 12); ctx.lineTo(c, c + 12);
  ctx.stroke();

  return canvasTexture(canvas, { repeat: [12, 12] });
}

function createCarbonTexture() {
  const size = 256;
  const cell = 16; // 4 complete 4x4 diagonal twill motifs per tile
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(size, size);
  const data = img.data;

  // Tight stealth 2x2 diagonal twill modulation map; combined with MAT.carbon (#161b23)
  // yields dark #0a0d12 crevices and refined #181d26 warp-tow highlights without silver glare.
  for (let y = 0; y < size; y += 1) {
    const iy = (y / cell) | 0;
    const ly = (y % cell) / cell;
    for (let x = 0; x < size; x += 1) {
      const ix = (x / cell) | 0;
      const lx = (x % cell) / cell;
      const phase = (ix - iy) & 3;
      const isHoriz = phase < 2;
      const uSpan = isHoriz ? (phase + lx) * 0.5 : ((3 - phase) + ly) * 0.5;
      const vAcross = isHoriz ? ly : lx;

      const arch = Math.sin(uSpan * Math.PI);
      const across = Math.sin(vAcross * Math.PI);
      const crownAcross = Math.pow(across, 0.38);
      const crownSpan = 0.34 + 0.66 * Math.pow(arch, 0.52);
      const filaments = 0.95 + 0.05 * Math.sin(vAcross * Math.PI * 8.0);

      // Controlled anisotropic shimmer between warp and weft carbon bundles.
      const orient = isHoriz ? 0.68 : 0.98;
      const sheen = 0.88 + 0.12 * Math.cos((uSpan - 0.36) * Math.PI);
      const shade = Math.min(1, Math.max(0.0, crownAcross * crownSpan * filaments * orient * sheen));

      const idx = (y * size + x) * 4;
      data[idx] = Math.round(74 + shade * 134);
      data[idx + 1] = Math.round(82 + shade * 138);
      data[idx + 2] = Math.round(94 + shade * 142);
      data[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const tex = canvasTexture(canvas, { srgb: true, repeat: [18, 18] });
  tex.userData.shared = true;
  return tex;
}

function createCarbonBumpTexture() {
  const size = 256;
  const cell = 16;
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(size, size);
  const data = img.data;

  for (let y = 0; y < size; y += 1) {
    const iy = (y / cell) | 0;
    const ly = (y % cell) / cell;
    for (let x = 0; x < size; x += 1) {
      const ix = (x / cell) | 0;
      const lx = (x % cell) / cell;
      const phase = (ix - iy) & 3;
      const isHoriz = phase < 2;
      const uSpan = isHoriz ? (phase + lx) * 0.5 : ((3 - phase) + ly) * 0.5;
      const vAcross = isHoriz ? ly : lx;

      const arch = Math.sin(uSpan * Math.PI);
      const across = Math.sin(vAcross * Math.PI);
      const crownAcross = Math.pow(across, 0.45);
      const crownSpan = 0.28 + 0.72 * Math.pow(arch, 0.58);
      const micro = 0.96 + 0.04 * Math.sin(vAcross * Math.PI * 8.0);
      const h = Math.round(24 + Math.min(1, Math.max(0, crownAcross * crownSpan * micro)) * 218);

      const idx = (y * size + x) * 4;
      data[idx] = h;
      data[idx + 1] = h;
      data[idx + 2] = h;
      data[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const tex = canvasTexture(canvas, { srgb: false, repeat: [18, 18] });
  tex.userData.shared = true;
  return tex;
}

function createRubberTexture() {
  const size = 256;
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d');
  const random = mulberry32(20260418);
  const img = ctx.createImageData(size, size);
  const data = img.data;

  // High-key fine grain modulation map (multiplied by deep satin-black MAT.rubber color).
  for (let y = 0; y < size; y += 1) {
    // Subtle circumferential scrubbed-slick band variation along tread width.
    const band = Math.sin((y / size) * Math.PI * 14) * 5 + Math.sin((y / size) * Math.PI * 38) * 3;
    for (let x = 0; x < size; x += 1) {
      const grain = (random() - 0.5) * 26;
      const streak = Math.sin((x / size) * Math.PI * 6 + (y / size) * 4) * 4;
      const v = Math.max(178, Math.min(252, Math.round(224 + band + streak + grain)));
      const idx = (y * size + x) * 4;
      data[idx] = v;
      data[idx + 1] = v;
      data[idx + 2] = Math.min(255, v + 3);
      data[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const tex = canvasTexture(canvas, { srgb: true, repeat: [8, 2] });
  tex.userData.shared = true;
  return tex;
}

function createRubberBumpTexture() {
  const size = 256;
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d');
  const random = mulberry32(20260903);
  const img = ctx.createImageData(size, size);
  const data = img.data;

  for (let y = 0; y < size; y += 1) {
    const scrub = Math.sin((y / size) * Math.PI * 24) * 10;
    for (let x = 0; x < size; x += 1) {
      const n = (random() - 0.5) * 64;
      const v = Math.max(24, Math.min(232, Math.round(128 + scrub + n)));
      const idx = (y * size + x) * 4;
      data[idx] = v;
      data[idx + 1] = v;
      data[idx + 2] = v;
      data[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const tex = canvasTexture(canvas, { srgb: false, repeat: [8, 2] });
  tex.userData.shared = true;
  return tex;
}

function createBrakeRotorTexture() {
  const size = 512;
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d');
  const c = size / 2;
  const maxR = c - 2;

  ctx.fillStyle = '#242220';
  ctx.fillRect(0, 0, size, size);

  // Swept carbon-carbon friction face with thermal pad glazing rings.
  const grad = ctx.createRadialGradient(c, c, maxR * 0.44, c, c, maxR);
  grad.addColorStop(0.0, '#1e2024');
  grad.addColorStop(0.12, '#3a3734');
  grad.addColorStop(0.32, '#5a5550');
  grad.addColorStop(0.58, '#69635d');
  grad.addColorStop(0.84, '#4e4a46');
  grad.addColorStop(1.0, '#2c2927');
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(c, c, maxR, 0, Math.PI * 2);
  ctx.fill();

  // Concentric thermal wear micro-grooves.
  for (let i = 0; i < 36; i += 1) {
    const r = maxR * (0.53 + (i / 36) * 0.43);
    ctx.strokeStyle = i % 2 === 0 ? 'rgba(215, 205, 195, 0.09)' : 'rgba(18, 16, 14, 0.14)';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(c, c, r, 0, Math.PI * 2);
    ctx.stroke();
  }

  // 12 swept radial cooling slots & staggered cross-drilled carbon-carbon holes.
  for (let s = 0; s < 12; s += 1) {
    const baseAngle = (s / 12) * Math.PI * 2;
    ctx.save();
    ctx.translate(c, c);
    ctx.rotate(baseAngle);
    // Curved radial gas-extraction slot.
    ctx.strokeStyle = 'rgba(14, 13, 12, 0.88)';
    ctx.lineWidth = 4.2;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(maxR * 0.56, 0);
    ctx.quadraticCurveTo(maxR * 0.74, maxR * 0.08, maxR * 0.94, maxR * 0.14);
    ctx.stroke();

    // Staggered cross-drilled vent holes between slots.
    const holeAng = Math.PI / 12;
    for (let h = 0; h < 4; h += 1) {
      const r = maxR * (0.58 + h * 0.105);
      const a = holeAng + h * 0.045;
      ctx.fillStyle = '#111010';
      ctx.beginPath();
      ctx.arc(Math.cos(a) * r, Math.sin(a) * r, 3.6, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = 'rgba(195, 188, 178, 0.18)';
      ctx.lineWidth = 0.8;
      ctx.stroke();
    }
    ctx.restore();
  }

  // Dark inner mounting hub region.
  ctx.fillStyle = '#1a1d22';
  ctx.beginPath();
  ctx.arc(c, c, maxR * 0.50, 0, Math.PI * 2);
  ctx.fill();

  const tex = canvasTexture(canvas, { srgb: true });
  tex.userData.shared = true;
  return tex;
}

function drawCurvedRingText(ctx, text, cx, cy, radius, centerAngle, charSpanRad, flipBottom = false) {
  const chars = Array.from(text);
  const totalSpan = charSpanRad * Math.max(0, chars.length - 1);
  for (let i = 0; i < chars.length; i += 1) {
    const offset = -totalSpan * 0.5 + i * charSpanRad;
    const angle = flipBottom ? centerAngle - offset : centerAngle + offset;
    ctx.save();
    ctx.translate(cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius);
    ctx.rotate(angle + (flipBottom ? -Math.PI / 2 : Math.PI / 2));
    ctx.fillText(chars[i], 0, 0);
    ctx.restore();
  }
}

function createTyreSidewallTexture() {
  const size = 512;
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d');
  const c = size / 2;
  ctx.clearRect(0, 0, size, size);

  // Drawn in pure crisp white so MAT.tyreBand.color cleanly tints to C1/C3/C5/Inter.
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = '#ffffff';

  // Two opposing bold Pirelli-style outer compound arcs with slanted racing tips.
  const drawSlantedArc = (rIn, rOut, a0, a1, slant) => {
    ctx.beginPath();
    ctx.arc(c, c, rOut, a0 + slant, a1 - slant, false);
    ctx.arc(c, c, rIn, a1, a0, true);
    ctx.closePath();
    ctx.fill();
  };

  // Primary bold compound arcs (span ~96 deg each, leaving clean gaps for lettering).
  drawSlantedArc(224, 238, -0.84, 0.84, 0.035);
  drawSlantedArc(224, 238, Math.PI - 0.84, Math.PI + 0.84, 0.035);

  // Sleek companion inner compound accent arcs.
  drawSlantedArc(207, 211.5, -0.76, 0.76, 0.025);
  drawSlantedArc(207, 211.5, Math.PI - 0.76, Math.PI + 0.76, 0.025);

  // Tiny motorsport double-chevron accent ticks flanking the lettering gaps.
  for (const base of [-Math.PI / 2, Math.PI / 2]) {
    for (const dir of [-1, 1]) {
      const a = base + dir * 0.62;
      drawSlantedArc(226, 236, a - 0.022, a + 0.022, 0.008);
    }
  }

  // Curved high-DPI compound typography: FORMULA 26 (top) & P-SLICK (bottom).
  ctx.font = '800 20px "Arial Narrow", "Helvetica Neue", ui-sans-serif, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  drawCurvedRingText(ctx, 'FORMULA 26', c, c, 230.5, -Math.PI / 2, 0.095, false);
  drawCurvedRingText(ctx, 'P-SLICK', c, c, 230.5, Math.PI / 2, 0.112, true);

  const tex = canvasTexture(canvas, { srgb: true });
  tex.userData.shared = true;
  return tex;
}

function createTyreSidewallSubTexture() {
  const size = 512;
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d');
  const c = size / 2;
  ctx.clearRect(0, 0, size, size);

  ctx.fillStyle = 'rgba(218, 226, 236, 0.76)';
  ctx.strokeStyle = 'rgba(218, 226, 236, 0.52)';
  ctx.font = '600 11px ui-monospace, "SFMono-Regular", monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  // Subtle neutral inner technical sidewall stencils (remain crisp silver across all compounds).
  drawCurvedRingText(ctx, '18" FIA 2026 SPEC', c, c, 198, -Math.PI / 2, 0.048, false);
  drawCurvedRingText(ctx, 'RADIAL · SLICK', c, c, 198, Math.PI / 2, 0.052, true);

  // Subtle alignment tick pips at 0 and 180 deg near rim bead.
  for (const ang of [0, Math.PI]) {
    ctx.save();
    ctx.translate(c + Math.cos(ang) * 198, c + Math.sin(ang) * 198);
    ctx.rotate(ang);
    ctx.fillRect(-5, -1.5, 10, 3);
    ctx.restore();
  }

  const tex = canvasTexture(canvas, { srgb: true });
  tex.userData.shared = true;
  return tex;
}

function createFloorTexture() {
  const size = 1024;
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d');
  const center = size / 2;
  const maxR = size * 0.5;

  // Transparent outside the grid to let the page gradient show.
  const base = ctx.createRadialGradient(center, center, 0, center, center, maxR);
  base.addColorStop(0, 'rgba(11,16,23,0.75)');
  base.addColorStop(0.52, 'rgba(8,12,18,0.55)');
  base.addColorStop(0.82, 'rgba(5,8,12,0.18)');
  base.addColorStop(1, 'rgba(4,6,9,0)');
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, size, size);

  const step = size / 40; // 40 m across the texture
  ctx.lineWidth = 1;
  for (let i = 0; i <= 40; i += 1) {
    const pos = i * step;
    const major = i % 5 === 0;
    const alpha = major ? 0.13 : 0.055;
    ctx.strokeStyle = `rgba(116,145,178,${alpha})`;
    ctx.beginPath();
    ctx.moveTo(pos, 0);
    ctx.lineTo(pos, size);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, pos);
    ctx.lineTo(size, pos);
    ctx.stroke();
  }

  // Concentric reference rings around the rig.
  for (const meters of [4, 8, 12, 16]) {
    const r = (meters / 40) * size;
    ctx.strokeStyle = meters === 8 ? 'rgba(69,217,200,0.13)' : 'rgba(120,148,178,0.10)';
    ctx.lineWidth = meters === 8 ? 1.4 : 1;
    ctx.beginPath();
    ctx.arc(center, center, r, 0, Math.PI * 2);
    ctx.stroke();
  }

  // Crosshair axes.
  ctx.strokeStyle = 'rgba(69,217,200,0.16)';
  ctx.beginPath();
  ctx.moveTo(center, size * 0.12);
  ctx.lineTo(center, size * 0.88);
  ctx.moveTo(size * 0.12, center);
  ctx.lineTo(size * 0.88, center);
  ctx.stroke();

  // Edge vignette alpha mask.
  const mask = ctx.createRadialGradient(center, center, maxR * 0.35, center, center, maxR * 0.96);
  mask.addColorStop(0, 'rgba(0,0,0,1)');
  mask.addColorStop(0.72, 'rgba(0,0,0,0.8)');
  mask.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.globalCompositeOperation = 'destination-in';
  ctx.fillStyle = mask;
  ctx.fillRect(0, 0, size, size);
  ctx.globalCompositeOperation = 'source-over';

  return canvasTexture(canvas);
}

function createFloorGlowTexture() {
  const size = 512;
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d');
  const grad = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  grad.addColorStop(0, 'rgba(72,116,155,0.34)');
  grad.addColorStop(0.38, 'rgba(42,70,102,0.16)');
  grad.addColorStop(0.72, 'rgba(20,32,48,0.05)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  return canvasTexture(canvas);
}

function createShadowTexture() {
  const width = 512;
  const height = 256;
  const canvas = makeCanvas(width, height);
  const ctx = canvas.getContext('2d');
  const grad = ctx.createRadialGradient(width / 2, height / 2, 0, width / 2, height / 2, width / 2);
  grad.addColorStop(0, 'rgba(0,0,0,0.72)');
  grad.addColorStop(0.48, 'rgba(0,0,0,0.44)');
  grad.addColorStop(0.8, 'rgba(0,0,0,0.12)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);
  return canvasTexture(canvas);
}

function createBaseGaugeTexture() {
  const size = 1024;
  const canvas = makeCanvas(size, size);
  const ctx = canvas.getContext('2d');
  const center = size / 2;
  const outer = 490;
  ctx.clearRect(0, 0, size, size);
  ctx.translate(center, center);

  ctx.strokeStyle = 'rgba(152,171,194,0.16)';
  ctx.lineWidth = 2;
  for (let deg = 0; deg < 360; deg += 5) {
    const major = deg % 30 === 0;
    const angle = (deg - 90) * DEG;
    const r0 = major ? outer - 43 : outer - 24;
    const r1 = outer - 8;
    ctx.beginPath();
    ctx.moveTo(Math.cos(angle) * r0, Math.sin(angle) * r0);
    ctx.lineTo(Math.cos(angle) * r1, Math.sin(angle) * r1);
    ctx.strokeStyle = major ? 'rgba(255,103,56,0.32)' : 'rgba(152,171,194,0.13)';
    ctx.lineWidth = major ? 2 : 1;
    ctx.stroke();
    if (major) {
      ctx.save();
      ctx.rotate(angle + Math.PI / 2);
      ctx.fillStyle = 'rgba(192,204,219,0.42)';
      ctx.font = '20px ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.fillText(String(deg === 0 ? '0' : deg), 0, -outer + 74);
      ctx.restore();
    }
  }

  ctx.strokeStyle = 'rgba(69,217,200,0.22)';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.arc(0, 0, outer - 55, 0, Math.PI * 2);
  ctx.stroke();

  ctx.fillStyle = 'rgba(159,176,196,0.26)';
  ctx.font = '600 18px ui-monospace, monospace';
  ctx.textAlign = 'center';
  ctx.fillText('DYNAMIC LOAD RIG  ·  FS-01  ·  TILT TABLE', 0, 70);
  ctx.font = '14px ui-monospace, monospace';
  ctx.fillStyle = 'rgba(159,176,196,0.16)';
  ctx.fillText('SLOPE / BANK DEGREE INDEX', 0, 100);
  return canvasTexture(canvas);
}

/* ------------------------------ materials ------------------------------ */

function createMaterials() {
  TEX.asphalt = createAsphaltTexture();
  TEX.provingGround = createProvingGroundTexture();
  TEX.carbon = createCarbonTexture();
  TEX.carbonBump = createCarbonBumpTexture();
  TEX.rubber = createRubberTexture();
  TEX.rubberBump = createRubberBumpTexture();
  TEX.brakeRotor = createBrakeRotorTexture();
  TEX.tyreSidewall = createTyreSidewallTexture();
  TEX.tyreSidewallSub = createTyreSidewallSubTexture();
  TEX.floor = createFloorTexture();
  TEX.floorGlow = createFloorGlowTexture();
  TEX.shadow = createShadowTexture();
  TEX.baseGauge = createBaseGaugeTexture();

  const plateCanvas = makeCanvas(512, 96);
  const plateCtx = plateCanvas.getContext('2d');
  plateCtx.clearRect(0, 0, 512, 96);
  plateCtx.fillStyle = 'rgba(214,208,196,0.56)';
  plateCtx.font = '600 28px ui-monospace, monospace';
  plateCtx.fillText('DYNAMIC  LOAD  RIG  /  FS-01', 14, 40);
  plateCtx.fillStyle = 'rgba(214,208,196,0.25)';
  plateCtx.font = '16px ui-monospace, monospace';
  plateCtx.fillText('TILT TABLE  ·  STAGE 02  ·  DYNAMIC CALIBRATION', 16, 70);
  TEX.padPlate = canvasTexture(plateCanvas);

  // Works 2026 F1 Livery Paint Palette
  MAT.paint = new THREE.MeshPhysicalMaterial({
    color: 0xd8e0ea,
    metalness: 0.20,
    roughness: 0.20,
    clearcoat: 0.95,
    clearcoatRoughness: 0.055,
    envMapIntensity: 0.85
  });
  MAT.paintAccent = new THREE.MeshPhysicalMaterial({
    color: 0xd91c14,
    metalness: 0.14,
    roughness: 0.20,
    clearcoat: 0.95,
    clearcoatRoughness: 0.06,
    envMapIntensity: 0.76
  });
  MAT.paintDeep = new THREE.MeshPhysicalMaterial({
    color: 0x0a1830,
    metalness: 0.26,
    roughness: 0.22,
    clearcoat: 0.90,
    clearcoatRoughness: 0.07,
    envMapIntensity: 0.72
  });
  MAT.paintTeal = new THREE.MeshPhysicalMaterial({
    color: 0x0ec4b2,
    metalness: 0.24,
    roughness: 0.20,
    clearcoat: 0.92,
    clearcoatRoughness: 0.06,
    envMapIntensity: 0.78
  });

  // Rich Stealth 2x2 Diagonal Twill Clearcoated & Raw Structural Carbon
  MAT.carbon = new THREE.MeshPhysicalMaterial({
    color: 0x161b23,
    map: TEX.carbon,
    bumpMap: TEX.carbonBump,
    bumpScale: 0.0012,
    metalness: 0.08,
    roughness: 0.34,
    clearcoat: 0.42,
    clearcoatRoughness: 0.22,
    envMapIntensity: 0.50
  });
  MAT.carbonMatte = new THREE.MeshStandardMaterial({
    color: 0x11151c,
    bumpMap: TEX.carbonBump,
    bumpScale: 0.0008,
    metalness: 0.08,
    roughness: 0.64,
    envMapIntensity: 0.30
  });
  MAT.carbonRaw = new THREE.MeshStandardMaterial({
    color: 0x11151c,
    map: TEX.carbon,
    bumpMap: TEX.carbonBump,
    bumpScale: 0.0010,
    metalness: 0.08,
    roughness: 0.56,
    envMapIntensity: 0.35
  });

  // Motorsport Metals & Heat-Tinted Exhaust
  MAT.titanium = new THREE.MeshStandardMaterial({
    color: 0xb4beca,
    metalness: 0.96,
    roughness: 0.20,
    envMapIntensity: 0.88
  });
  MAT.darkMetal = new THREE.MeshStandardMaterial({
    color: 0x262c36,
    metalness: 0.86,
    roughness: 0.28,
    envMapIntensity: 0.62
  });
  MAT.steel = new THREE.MeshStandardMaterial({
    color: 0x606b7a,
    metalness: 0.92,
    roughness: 0.24,
    envMapIntensity: 0.68
  });
  MAT.exhaust = new THREE.MeshStandardMaterial({
    color: 0x756456,
    metalness: 0.94,
    roughness: 0.24,
    envMapIntensity: 0.98
  });

  // Deep Satin-Black Slick Tread & Velvety Matte Sidewall Rubber
  MAT.rubber = new THREE.MeshStandardMaterial({
    color: 0x090b0f,
    map: TEX.rubber,
    bumpMap: TEX.rubberBump,
    bumpScale: 0.0010,
    metalness: 0.02,
    roughness: 0.74,
    envMapIntensity: 0.16
  });
  MAT.rubberSidewall = new THREE.MeshStandardMaterial({
    color: 0x080a0e,
    bumpMap: TEX.rubberBump,
    bumpScale: 0.0007,
    metalness: 0.02,
    roughness: 0.82,
    envMapIntensity: 0.14
  });

  // Lit Pirelli-Style Sidewall Compound Band (color synced dynamically by updateCar)
  MAT.tyreBand = new THREE.MeshStandardMaterial({
    color: 0xf2c94c,
    map: TEX.tyreSidewall,
    transparent: true,
    alphaTest: 0.04,
    metalness: 0.04,
    roughness: 0.54,
    envMapIntensity: 0.28,
    side: THREE.FrontSide,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    depthWrite: false
  });
  MAT.tyreBandLight = new THREE.MeshStandardMaterial({
    color: 0xd0d8e4,
    map: TEX.tyreSidewallSub,
    transparent: true,
    alphaTest: 0.04,
    metalness: 0.04,
    roughness: 0.66,
    envMapIntensity: 0.20,
    side: THREE.FrontSide,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
    depthWrite: false
  });

  // 2026 Forged Satin Titanium-Anthracite Rims, Machined Lip & Anodized Center-Lock Nuts
  MAT.rim = new THREE.MeshStandardMaterial({
    color: 0x2f3644,
    metalness: 0.92,
    roughness: 0.22,
    envMapIntensity: 1.12
  });
  MAT.rimLip = new THREE.MeshStandardMaterial({
    color: 0x9aa4b2,
    metalness: 0.95,
    roughness: 0.18,
    envMapIntensity: 1.15
  });
  MAT.nutLeft = new THREE.MeshStandardMaterial({
    color: 0xd92626,
    metalness: 0.84,
    roughness: 0.22,
    envMapIntensity: 0.95
  });
  MAT.nutRight = new THREE.MeshStandardMaterial({
    color: 0x1d6ee0,
    metalness: 0.84,
    roughness: 0.22,
    envMapIntensity: 0.95
  });

  // Carbon-Carbon Brake Rotor & Anodized Vermilion 6-Piston Caliper
  MAT.brakeDisc = new THREE.MeshStandardMaterial({
    color: 0x625d58,
    map: TEX.brakeRotor,
    metalness: 0.78,
    roughness: 0.36,
    envMapIntensity: 0.58
  });
  MAT.brakeCaliper = new THREE.MeshPhysicalMaterial({
    color: 0xd41c14,
    metalness: 0.52,
    roughness: 0.24,
    clearcoat: 0.68,
    clearcoatRoughness: 0.12,
    envMapIntensity: 0.68
  });

  MAT.glass = new THREE.MeshPhysicalMaterial({
    color: 0x0b121c,
    metalness: 0.85,
    roughness: 0.05,
    clearcoat: 1,
    clearcoatRoughness: 0.02,
    envMapIntensity: 1.15
  });
  MAT.helmet = new THREE.MeshPhysicalMaterial({
    color: 0xe8edf4,
    metalness: 0.20,
    roughness: 0.22,
    clearcoat: 1,
    clearcoatRoughness: 0.05,
    envMapIntensity: 0.92
  });
  MAT.visir = new THREE.MeshPhysicalMaterial({
    color: 0x101c2c,
    metalness: 0.95,
    roughness: 0.04,
    clearcoat: 1,
    clearcoatRoughness: 0.02,
    envMapIntensity: 1.25
  });
  MAT.whiteLine = new THREE.MeshStandardMaterial({
    color: 0xa8a297,
    metalness: 0.0,
    roughness: 0.85
  });
  MAT.dimLine = new THREE.MeshBasicMaterial({
    color: 0xd8d0c1,
    transparent: true,
    opacity: 0.24,
    depthWrite: false
  });
  MAT.asphalt = new THREE.MeshStandardMaterial({
    color: 0x5c626a,
    map: TEX.asphalt,
    metalness: 0.02,
    roughness: 0.98,
    envMapIntensity: 0.025,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1
  });
  MAT.padEdge = new THREE.MeshStandardMaterial({
    color: 0x22272e,
    metalness: 0.84,
    roughness: 0.35,
    envMapIntensity: 0.18
  });
  MAT.padSide = new THREE.MeshStandardMaterial({
    color: 0x171c23,
    metalness: 0.7,
    roughness: 0.44,
    envMapIntensity: 0.14
  });
  MAT.rigMetal = new THREE.MeshStandardMaterial({
    color: 0x191e25,
    metalness: 0.55,
    roughness: 0.48,
    envMapIntensity: 0.12
  });
  MAT.rigTop = new THREE.MeshStandardMaterial({
    color: 0x2f3742,
    metalness: 0.7,
    roughness: 0.36,
    envMapIntensity: 0.16
  });
  MAT.xray = new THREE.MeshBasicMaterial({
    color: 0x86b5ff,
    transparent: true,
    opacity: 0.10,
    depthWrite: false,
    side: THREE.FrontSide,
    toneMapped: false
  });
  MAT.loadArrow = new THREE.MeshBasicMaterial({
    color: 0x4be5d5,
    transparent: true,
    opacity: 0.82,
    depthWrite: false,
    toneMapped: false
  });
  MAT.tireForce = new THREE.MeshBasicMaterial({
    color: 0xffc873,
    transparent: true,
    opacity: 0.88,
    depthWrite: false,
    toneMapped: false
  });
  MAT.tireForceSat = new THREE.MeshBasicMaterial({
    color: 0xff5a42,
    transparent: true,
    opacity: 0.94,
    depthWrite: false,
    toneMapped: false
  });
  MAT.provingGround = new THREE.MeshStandardMaterial({
    color: 0x707782,
    map: TEX.provingGround,
    metalness: 0.02,
    roughness: 0.96,
    envMapIntensity: 0.03,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1
  });
  MAT.cg = new THREE.MeshBasicMaterial({
    color: 0xffc873,
    transparent: true,
    opacity: 0.92,
    toneMapped: false,
    depthTest: false,
    depthWrite: false
  });
  MAT.cgLine = new THREE.LineDashedMaterial({
    color: 0xffc873,
    transparent: true,
    opacity: 0.52,
    dashSize: 0.055,
    gapSize: 0.045,
    depthTest: false,
    depthWrite: false
  });
  MAT.contactRing = new THREE.MeshBasicMaterial({
    color: 0x45d9c8,
    transparent: true,
    opacity: 0.22,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    toneMapped: false
  });
  MAT.aeroCop = new THREE.MeshBasicMaterial({
    color: 0x70b5ff,
    transparent: true,
    opacity: 0.90,
    toneMapped: false,
    depthTest: false,
    depthWrite: false
  });
  MAT.aeroCopArrow = new THREE.MeshBasicMaterial({
    color: 0x5aa6ff,
    transparent: true,
    opacity: 0.88,
    depthWrite: false,
    toneMapped: false
  });
}

/* ------------------------------ lighting & environment ------------------------------ */

function setupEnvironment() {
  if (S.envRT && typeof S.envRT.dispose === 'function') {
    S.envRT.dispose();
    S.envRT = null;
  }
  // Build a procedural floating-point HDR 3D studio lightformer rig and bake it
  // via PMREMGenerator.fromScene — zero external .hdr files, sculpted specular
  // ribbons so glacier pearl paint never clips while dark twill carbon, floor
  // boards, and midnight-blue sidepod gullies separate crisply from the studio.
  const studio = new THREE.Scene();
  studio.background = new THREE.Color(0x0c131d);
  const disposables = [];
  const addLightformer = (geo, r, g, b, pos, rot = [0, 0, 0]) => {
    const mat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(r, g, b),
      side: THREE.DoubleSide,
      toneMapped: false
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(pos[0], pos[1], pos[2]);
    mesh.rotation.set(rot[0], rot[1], rot[2]);
    studio.add(mesh);
    disposables.push(geo, mat);
  };

  // Overhead primary longitudinal softbox ribbon (softened HDR highlight so nose top, wings & slicks never wash out).
  addLightformer(new THREE.PlaneGeometry(15.0, 1.35), 4.8, 4.9, 5.0, [0, 7.6, 0.15], [Math.PI / 2, 0, 0]);
  // Twin angled overhead flank banks for rich midnight-navy sidepod gullies & downwash shoulders.
  addLightformer(new THREE.PlaneGeometry(13.0, 1.25), 3.4, 4.0, 4.9, [0, 5.8, -5.0], [Math.PI / 2 + 0.42, 0, 0]);
  addLightformer(new THREE.PlaneGeometry(13.0, 1.25), 3.8, 3.6, 3.4, [0, 5.8, 5.0], [Math.PI / 2 - 0.42, 0, 0]);
  // Front-right hero key studio softbox (models nose taper, FW airfoils & forged wheel faces).
  addLightformer(new THREE.PlaneGeometry(6.2, 2.8), 4.6, 4.4, 4.1, [7.6, 3.4, 6.0], [0, -Math.PI * 0.72, 0]);
  // Front-left cool counter-rim panel (carves nose chine, left front wheel & floor boards).
  addLightformer(new THREE.PlaneGeometry(6.5, 2.8), 2.2, 3.1, 4.4, [7.5, 2.6, -6.2], [0, Math.PI * 0.72, 0]);
  // Cool steel-blue rear rim wall behind rear wing & carbon diffuser to separate dark silhouettes.
  addLightformer(new THREE.PlaneGeometry(9.6, 4.0), 2.8, 4.2, 6.2, [-8.4, 2.8, -4.8], [0, Math.PI * 0.32, 0]);
  // Low-horizon cyclorama strips for carbon undercut, 2026 floor boards & satin tire shoulder separation.
  addLightformer(new THREE.PlaneGeometry(15.0, 0.95), 2.2, 1.65, 1.25, [-0.5, 0.95, 8.8], [0, Math.PI, 0]);
  addLightformer(new THREE.PlaneGeometry(15.0, 0.95), 2.0, 2.8, 4.0, [0.5, 0.95, -8.8], [0, 0, 0]);
  // Satin studio ground bounce.
  addLightformer(new THREE.CircleGeometry(14, 32), 0.09, 0.12, 0.17, [0, -2.5, 0], [-Math.PI / 2, 0, 0]);

  const pmrem = new THREE.PMREMGenerator(S.renderer);
  S.envRT = pmrem.fromScene(studio, 0.032);
  S.scene.environment = S.envRT.texture;
  pmrem.dispose();
  for (const res of disposables) res.dispose();
}

function setupLights() {
  const hemi = new THREE.HemisphereLight(0xa4bee0, 0x0c1119, 0.22);
  S.scene.add(hemi);

  const key = new THREE.DirectionalLight(0xfff6ec, 1.24);
  key.position.set(6.4, 9.2, 5.6);
  key.target.position.set(0, 0.3, 0);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.camera.near = 1;
  key.shadow.camera.far = 30;
  key.shadow.camera.left = -7.5;
  key.shadow.camera.right = 7.5;
  key.shadow.camera.top = 7.5;
  key.shadow.camera.bottom = -7.5;
  key.shadow.bias = -0.0002;
  key.shadow.normalBias = 0.018;
  S.scene.add(key);
  S.scene.add(key.target);
  S.keyLight = key;

  const fill = new THREE.DirectionalLight(0x7ca6f0, 0.44);
  fill.position.set(-8.0, 4.2, -6.2);
  fill.target.position.set(0, 0.5, 0);
  S.scene.add(fill);
  S.scene.add(fill.target);

  const rim = new THREE.DirectionalLight(0xffab80, 0.40);
  rim.position.set(-4.8, 3.0, 8.2);
  rim.target.position.set(0, 0.4, 0);
  S.scene.add(rim);
  S.scene.add(rim.target);

  const overhead = new THREE.SpotLight(0xe0ecff, 0.16, 28, 0.62, 1, 1.4);
  overhead.position.set(0, 11, 0.8);
  overhead.target.position.set(0, 0, 0);
  S.scene.add(overhead);
  S.scene.add(overhead.target);
  S.overheadLight = overhead;
}

/* ------------------------------ scenery ------------------------------ */

function buildFloor() {
  const floorGroup = new THREE.Group();
  floorGroup.name = 'rigFloorGroup';
  S.scene.add(floorGroup);
  S.floorGroup = floorGroup;

  const floor = new THREE.Mesh(
    new THREE.CircleGeometry(27, 96),
    new THREE.MeshStandardMaterial({
      map: TEX.floor,
      color: 0x34414f,
      transparent: true,
      opacity: 0.55,
      roughness: 1,
      metalness: 0,
      depthWrite: false,
      envMapIntensity: 0.2
    })
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -2.22;
  floor.receiveShadow = true;
  floor.renderOrder = -2;
  floorGroup.add(floor);
  S.floor = floor;

  const glow = new THREE.Mesh(
    new THREE.PlaneGeometry(25, 25),
    new THREE.MeshBasicMaterial({
      map: TEX.floorGlow,
      transparent: true,
      opacity: 0.2,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      toneMapped: false
    })
  );
  glow.rotation.x = -Math.PI / 2;
  glow.position.y = -2.215;
  glow.renderOrder = -1;
  floorGroup.add(glow);

  // A faint horizon ring gives the eye a world-horizontal reference.
  const ring = new THREE.Mesh(
    new THREE.RingGeometry(17.8, 17.87, 160),
    new THREE.MeshBasicMaterial({ color: 0x7894ad, transparent: true, opacity: 0.055, side: THREE.DoubleSide, depthWrite: false })
  );
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = -2.21;
  floorGroup.add(ring);
}

function buildTiltRig() {
  const rigGroup = new THREE.Group();
  rigGroup.name = 'rigPedestalGroup';
  S.scene.add(rigGroup);
  S.rigPedestalGroup = rigGroup;

  const baseY = -1.42;
  const base = new THREE.Mesh(new THREE.CylinderGeometry(2.22, 2.34, 0.2, 72), MAT.rigMetal);
  base.position.set(0, baseY - 0.1, 0);
  base.castShadow = true;
  base.receiveShadow = true;
  rigGroup.add(base);

  const baseTop = new THREE.Mesh(
    new THREE.CylinderGeometry(2.19, 2.19, 0.025, 72),
    MAT.rigTop
  );
  baseTop.position.set(0, baseY + 0.006, 0);
  baseTop.receiveShadow = true;
  rigGroup.add(baseTop);

  const gauge = new THREE.Mesh(
    new THREE.CircleGeometry(2.1, 96),
    new THREE.MeshBasicMaterial({ map: TEX.baseGauge, transparent: true, opacity: 0.55, depthWrite: false, toneMapped: false })
  );
  gauge.rotation.x = -Math.PI / 2;
  gauge.position.set(0, baseY + 0.021, 0);
  rigGroup.add(gauge);

  // Hydraulic column.
  const profile = [];
  [
    [0.5, 0.0],
    [0.44, 0.06],
    [0.4, 0.12],
    [0.36, 0.62],
    [0.31, 0.72],
    [0.26, 0.94],
    [0.21, 1.0]
  ].forEach(([r, y]) => profile.push(new THREE.Vector2(r, y)));
  const column = new THREE.Mesh(new THREE.LatheGeometry(profile, 48), MAT.rigMetal);
  column.position.set(0, -1.42, 0);
  column.castShadow = true;
  column.receiveShadow = true;
  rigGroup.add(column);

  // Collar details.
  [0.4, 0.88].forEach((h, index) => {
    const collar = new THREE.Mesh(new THREE.TorusGeometry(index === 0 ? 0.36 : 0.245, 0.016, 8, 48), MAT.darkMetal);
    collar.rotation.x = Math.PI / 2;
    collar.position.set(0, -1.42 + h, 0);
    rigGroup.add(collar);
  });

  const socket = new THREE.Mesh(new THREE.TorusGeometry(0.31, 0.045, 10, 48), MAT.darkMetal);
  socket.rotation.x = Math.PI / 2;
  socket.position.set(0, -0.44, 0);
  rigGroup.add(socket);

  const joint = new THREE.Mesh(new THREE.SphereGeometry(0.255, 36, 24), MAT.steel);
  joint.position.set(0, -0.34, 0);
  joint.castShadow = true;
  rigGroup.add(joint);

  const jointCap = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.16, 0.1, 24), MAT.darkMetal);
  jointCap.position.set(0, -0.14, 0);
  rigGroup.add(jointCap);

  // Base feet and indicator lamps.
  for (let i = 0; i < 4; i += 1) {
    const angle = i * Math.PI / 2 + Math.PI / 4;
    const foot = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.3, 0.08, 24), MAT.rigMetal);
    foot.position.set(Math.cos(angle) * 1.9, -1.58, Math.sin(angle) * 1.9);
    foot.castShadow = true;
    rigGroup.add(foot);
    const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.026, 12, 10), new THREE.MeshBasicMaterial({ color: 0xff8a5c, toneMapped: false }));
    lamp.position.set(Math.cos(angle) * 2.12, baseY + 0.012, Math.sin(angle) * 2.12);
    rigGroup.add(lamp);
  }

  const ledRing = new THREE.Mesh(
    new THREE.RingGeometry(2.17, 2.19, 96),
    new THREE.MeshBasicMaterial({ color: 0xff6738, transparent: true, opacity: 0.36, side: THREE.DoubleSide, depthWrite: false, toneMapped: false })
  );
  ledRing.rotation.x = -Math.PI / 2;
  ledRing.position.y = baseY + 0.022;
  rigGroup.add(ledRing);

  // Soft pool of light on the studio floor.
  const pool = new THREE.Mesh(
    new THREE.CircleGeometry(4.6, 64),
    new THREE.MeshBasicMaterial({ map: TEX.floorGlow, transparent: true, opacity: 0.55, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false })
  );
  pool.rotation.x = -Math.PI / 2;
  pool.position.y = -2.205;
  rigGroup.add(pool);
}

function buildProvingGround() {
  const pg = new THREE.Group();
  pg.name = 'provingGroundGroup';
  pg.visible = false;
  S.roadGroup.add(pg);
  S.provingGroundGroup = pg;

  // 240 m x 240 m seamless 20 m-tiled asphalt plane that snaps to the car's 20 m cell.
  const tile = new THREE.Mesh(new THREE.PlaneGeometry(240, 240), MAT.provingGround);
  tile.rotation.x = -Math.PI / 2;
  tile.position.y = 0.002;
  tile.receiveShadow = true;
  pg.add(tile);
  S.pgTilePlane = tile;

  // Fixed world-origin skidpad reference rings (R = 30 m, 60 m) & launch/brake runway centerline.
  const ringMat = new THREE.MeshBasicMaterial({
    color: 0x45d9c8,
    transparent: true,
    opacity: 0.34,
    side: THREE.DoubleSide,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    toneMapped: false
  });
  for (const radius of [30, 60]) {
    const skidRing = new THREE.Mesh(new THREE.RingGeometry(radius - 0.14, radius + 0.14, 128), ringMat);
    skidRing.rotation.x = -Math.PI / 2;
    skidRing.position.set(0, 0.012, -radius); // tangent to x-axis at origin for left turns!
    skidRing.renderOrder = 2;
    pg.add(skidRing);
  }
  const runwayLine = new THREE.Mesh(
    new THREE.PlaneGeometry(400, 0.18),
    new THREE.MeshBasicMaterial({
      color: 0xe2dcd0,
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      toneMapped: false
    })
  );
  runwayLine.rotation.x = -Math.PI / 2;
  runwayLine.position.set(160, 0.010, 0);
  runwayLine.renderOrder = 1;
  pg.add(runwayLine);

  // Start gate marker at x = 0.
  const startGate = new THREE.Mesh(
    new THREE.PlaneGeometry(0.32, 12),
    new THREE.MeshBasicMaterial({
      color: 0xff6738,
      transparent: true,
      opacity: 0.65,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -3,
      toneMapped: false
    })
  );
  startGate.rotation.x = -Math.PI / 2;
  startGate.position.set(0, 0.014, 0);
  startGate.renderOrder = 3;
  pg.add(startGate);
}

function buildRoadPad() {
  const pad = new THREE.Group();
  pad.name = 'roadPad';
  S.roadGroup.add(pad);
  S.pad = pad;

  const slab = new THREE.Mesh(new THREE.BoxGeometry(11.4, 0.18, 7.6), MAT.padSide);
  slab.position.y = -0.09;
  slab.castShadow = true;
  slab.receiveShadow = true;
  pad.add(slab);

  const top = new THREE.Mesh(new THREE.PlaneGeometry(11.4, 7.6), MAT.asphalt);
  top.rotation.x = -Math.PI / 2;
  top.position.y = 0.004;
  top.receiveShadow = true;
  top.castShadow = false;
  pad.add(top);
  S.padTop = top;

  const trim = new THREE.Mesh(new THREE.BoxGeometry(11.52, 0.03, 7.72), MAT.padEdge);
  trim.position.y = -0.018;
  trim.castShadow = true;
  trim.receiveShadow = true;
  pad.add(trim);

  // White perimeter test-pad markings.
  const lineMat = MAT.whiteLine;
  const long = 10.92;
  const short = 7.12;
  const y = 0.012;
  const lines = [
    [long, 0.005, 0.030, 0, y, -3.56],
    [long, 0.005, 0.030, 0, y, 3.56],
    [0.030, 0.005, short, -5.46, y, 0],
    [0.030, 0.005, short, 5.46, y, 0]
  ];
  for (const [w, h, d, x, yy, z] of lines) {
    const line = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), lineMat);
    line.position.set(x, yy, z);
    line.receiveShadow = true;
    pad.add(line);
  }

  // Centre reference dashes along the car axis.
  for (let i = -5; i <= 5; i += 1) {
    const dash = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.004, 0.028), MAT.dimLine);
    dash.position.set(i * 0.95, 0.014, 0);
    dash.receiveShadow = false;
    pad.add(dash);
  }

  // Corner brackets (non-overlapping L-segments so arms never coplanar Z-fight).
  const bracketMat = new THREE.MeshBasicMaterial({
    color: 0xd9d3c8,
    transparent: true,
    opacity: 0.38,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    toneMapped: false
  });
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const bx = sx * 5.28;
      const bz = sz * 3.45;
      const a = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.004, 0.035), bracketMat);
      a.position.set(bx - sx * 0.2325, 0.015, bz);
      a.renderOrder = 2;
      pad.add(a);
      const b = new THREE.Mesh(new THREE.BoxGeometry(0.035, 0.004, 0.465), bracketMat);
      b.position.set(bx, 0.015, bz - sz * 0.25);
      b.renderOrder = 2;
      pad.add(b);
    }
  }

  // Under-slab structural rails visible at low camera angles.
  for (const z of [-2.1, 2.1]) {
    const rail = new THREE.Mesh(new THREE.BoxGeometry(9.4, 0.13, 0.16), MAT.darkMetal);
    rail.position.set(0, -0.22, z);
    rail.castShadow = true;
    pad.add(rail);
  }
  for (const x of [-3.9, 0, 3.9]) {
    const cross = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.12, 5.8), MAT.darkMetal);
    cross.position.set(x, -0.23, 0);
    cross.castShadow = true;
    pad.add(cross);
  }
  const mount = new THREE.Mesh(new THREE.CylinderGeometry(0.52, 0.58, 0.16, 32), MAT.steel);
  mount.position.set(0, -0.25, 0);
  mount.castShadow = true;
  pad.add(mount);

  // Dynamic contact shadow mounted on roadGroup so it remains visible on both
  // the seven-post pad and the open proving ground (y=0.011 > proving ground y=0.002).
  const blob = new THREE.Mesh(
    new THREE.PlaneGeometry(5.8, 2.35),
    new THREE.MeshBasicMaterial({
      map: TEX.shadow,
      transparent: true,
      opacity: 0.5,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
      color: 0x000000,
      toneMapped: false
    })
  );
  blob.rotation.x = -Math.PI / 2;
  blob.position.set(0, 0.011, 0);
  blob.renderOrder = 1;
  S.roadGroup.add(blob);
  S.contactBlob = blob;

  // A logo plate lying flat on the pad's rear deck.
  const plate = new THREE.Mesh(
    new THREE.PlaneGeometry(1.85, 0.34),
    new THREE.MeshBasicMaterial({
      map: TEX.padPlate,
      transparent: true,
      opacity: 0.82,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2
    })
  );
  plate.rotation.set(-Math.PI / 2, 0, Math.PI / 2);
  plate.position.set(-4.8, 0.014, 0);
  plate.renderOrder = 2;
  pad.add(plate);
}

/* ------------------------------ overlay ------------------------------ */

function makeArrow(colorMaterial, { head = 0.16, radius = 0.028 } = {}) {
  const group = new THREE.Group();
  const shaft = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius * 0.82, 1, 10, 1), colorMaterial);
  shaft.geometry.translate(0, 0.5, 0);
  shaft.castShadow = false;
  group.add(shaft);
  const tip = new THREE.Mesh(new THREE.ConeGeometry(radius * 2.1, head, 12), colorMaterial);
  tip.castShadow = false;
  group.add(tip);
  return { group, shaft, tip, head };
}

function buildOverlay() {
  const overlay = new THREE.Group();
  overlay.name = 'loadOverlay';
  S.roadGroup.add(overlay);
  S.loadOverlay = overlay;
  S.loadArrows = [];
  S.tireForceArrows = [];
  S.shakerPads = [];

  for (let i = 0; i < 4; i += 1) {
    const padGroup = new THREE.Group();
    const plate = new THREE.Mesh(new THREE.BoxGeometry(0.54, 0.016, 0.50), MAT.rigTop);
    plate.position.y = -0.008;
    plate.receiveShadow = true;
    padGroup.add(plate);
    const edge = new THREE.Mesh(new THREE.BoxGeometry(0.56, 0.006, 0.52), MAT.padEdge);
    edge.position.y = -0.015;
    padGroup.add(edge);
    const piston = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.075, 0.16, 18), MAT.steel);
    piston.position.y = -0.095;
    padGroup.add(piston);
    padGroup.position.set(0, 0.004, 0);
    padGroup.visible = false;
    S.roadGroup.add(padGroup);
    S.shakerPads.push(padGroup);

    const arrow = makeArrow(MAT.loadArrow, { head: 0.115, radius: 0.016 });
    arrow.shaft.renderOrder = 10;
    arrow.tip.renderOrder = 10;
    overlay.add(arrow.group);

    const tireArrow = makeArrow(MAT.tireForce, { head: 0.105, radius: 0.014 });
    tireArrow.shaft.renderOrder = 11;
    tireArrow.tip.renderOrder = 11;
    tireArrow.group.visible = false;
    S.roadGroup.add(tireArrow.group);
    S.tireForceArrows.push(tireArrow);

    const contactRing = new THREE.Mesh(new THREE.RingGeometry(0.19, 0.235, 36), MAT.contactRing.clone());
    contactRing.rotation.x = -Math.PI / 2;
    contactRing.position.y = 0.018;
    contactRing.renderOrder = 3;
    overlay.add(contactRing);

    const leaderGeometry = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
    const leader = new THREE.Line(leaderGeometry, new THREE.LineBasicMaterial({
      color: 0x45d9c8,
      transparent: true,
      opacity: 0.32,
      depthWrite: false
    }));
    leader.renderOrder = 2;
    overlay.add(leader);

    S.loadArrows.push({ arrow, contactRing, leader });
  }

  // World-space CG plumb line and marker.
  const cg = new THREE.Group();
  S.scene.add(cg);
  S.cgOverlay = cg;

  const diamond = new THREE.Mesh(new THREE.OctahedronGeometry(0.055, 0), MAT.cg);
  diamond.renderOrder = 20;
  cg.add(diamond);
  S.cgMarker = diamond;

  const halo = new THREE.Mesh(
    new THREE.TorusGeometry(0.085, 0.0055, 6, 32),
    new THREE.MeshBasicMaterial({ color: 0xffc873, transparent: true, opacity: 0.5, depthTest: false, depthWrite: false, toneMapped: false })
  );
  halo.renderOrder = 20;
  cg.add(halo);
  S.cgHalo = halo;

  const cgLineGeom = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
  const cgLine = new THREE.Line(cgLineGeom, MAT.cgLine);
  cgLine.renderOrder = 19;
  cg.add(cgLine);
  cgLine.computeLineDistances();
  S.cgLine = cgLine;

  const projRing = new THREE.Mesh(
    new THREE.RingGeometry(0.09, 0.125, 32),
    new THREE.MeshBasicMaterial({ color: 0xffc873, transparent: true, opacity: 0.72, side: THREE.DoubleSide, depthTest: false, depthWrite: false, toneMapped: false })
  );
  projRing.renderOrder = 20;
  S.scene.add(projRing);
  S.cgProjection = projRing;

  const projCrossMat = new THREE.LineBasicMaterial({ color: 0xffc873, transparent: true, opacity: 0.42, depthTest: false });
  const crossGeom = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(-0.22, 0, 0), new THREE.Vector3(0.22, 0, 0),
    new THREE.Vector3(0, 0, -0.22), new THREE.Vector3(0, 0, 0.22)
  ]);
  const projCross = new THREE.LineSegments(crossGeom, projCrossMat);
  projCross.renderOrder = 20;
  S.scene.add(projCross);
  S.cgProjectionCross = projCross;

  // P3-2: Aerodynamic Centre of Pressure (CoP) marker and downward force vector.
  const aeroGroup = new THREE.Group();
  aeroGroup.name = 'aeroCopOverlay';
  S.roadGroup.add(aeroGroup);
  S.aeroCopGroup = aeroGroup;

  const copDiamond = new THREE.Mesh(new THREE.OctahedronGeometry(0.048, 0), MAT.aeroCop);
  copDiamond.renderOrder = 21;
  aeroGroup.add(copDiamond);
  S.aeroCopMarker = copDiamond;

  const copRing = new THREE.Mesh(
    new THREE.TorusGeometry(0.078, 0.005, 6, 32),
    new THREE.MeshBasicMaterial({ color: 0x70b5ff, transparent: true, opacity: 0.56, depthTest: false, depthWrite: false, toneMapped: false })
  );
  copRing.renderOrder = 21;
  aeroGroup.add(copRing);
  S.aeroCopRing = copRing;

  const aeroArrow = makeArrow(MAT.aeroCopArrow, { head: 0.145, radius: 0.020 });
  aeroArrow.shaft.renderOrder = 12;
  aeroArrow.tip.renderOrder = 12;
  aeroArrow.group.rotation.x = Math.PI; // points strictly along -roadNormal (downward into road)
  aeroArrow.group.visible = false;
  aeroGroup.add(aeroArrow.group);
  S.aeroDownforceArrow = aeroArrow;
}

const LOAD_ARROW_REF_HEIGHT = 0.30;
const LOAD_ARROW_MAX_HEIGHT = 1.35;

function loadArrowHeight(loadN, referenceN) {
  const ref = Number.isFinite(referenceN) && referenceN > 1 ? referenceN : 1;
  return clamp((loadN / ref) * LOAD_ARROW_REF_HEIGHT, 0, LOAD_ARROW_MAX_HEIGHT);
}

const _tireForceAxisY = new THREE.Vector3(0, 1, 0);
const _tireForceDir = new THREE.Vector3();
const _carWorldTmp = new THREE.Vector3();
const _cgLocalTmp = new THREE.Vector3();
const _cgProjTmp = new THREE.Vector3();
const _roadNormalOffset = new THREE.Vector3();
const _ringFlatQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);
const _blobYawQuat = new THREE.Quaternion();
const _axisYScene = new THREE.Vector3(0, 1, 0);
// Fixed directional key-light offset and orthonormal basis for shadow texel snapping.
const _keyLightOffset = new THREE.Vector3(6.4, 8.9, 5.6);
const _keyLightDir = _keyLightOffset.clone().normalize();
const _keyLightU = new THREE.Vector3(0, 1, 0).cross(_keyLightDir).normalize();
const _keyLightV = new THREE.Vector3().crossVectors(_keyLightDir, _keyLightU).normalize();
const _keyLightSnap = new THREE.Vector3();

function syncVenueScene(model) {
  const isPG = (model && model.venue === 'provingGround') || state.venue === 'provingGround';
  if (S.rigPedestalGroup) S.rigPedestalGroup.visible = !isPG;
  if (S.floorGroup) S.floorGroup.visible = !isPG;
  if (S.pad) S.pad.visible = !isPG;
  if (S.provingGroundGroup) S.provingGroundGroup.visible = isPG;
  if (S.scene && S.scene.fog) {
    S.scene.fog.near = isPG ? 55 : 17;
    S.scene.fog.far = isPG ? 175 : 48;
  }
  if (S.cameraPersp) {
    const wantNear = isPG ? 0.25 : 0.1;
    const wantFar = isPG ? 360 : 120;
    if (S.cameraPersp.near !== wantNear || S.cameraPersp.far !== wantFar) {
      S.cameraPersp.near = wantNear;
      S.cameraPersp.far = wantFar;
      S.cameraPersp.updateProjectionMatrix();
    }
  }
  if (S.cameraOrtho) {
    const wantOrthoFar = isPG ? 360 : 120;
    if (S.cameraOrtho.far !== wantOrthoFar) {
      S.cameraOrtho.far = wantOrthoFar;
      S.cameraOrtho.updateProjectionMatrix();
    }
  }
  const bodyPos = (model && model.bodyPos) || { x: 0, y: 0, z: 0 };
  if (isPG && S.pgTilePlane) {
    S.pgTilePlane.position.set(Math.floor(bodyPos.x / 20) * 20, 0.002, Math.floor(bodyPos.z / 20) * 20);
  }
  if (S.roadGroup) {
    // Follow the road-plane reference height (0.55 m) rather than raw bodyPos.y
    // so kerb strikes and suspension bounce do not shake the entire camera.
    _carWorldTmp.set(bodyPos.x, 0.55, bodyPos.z);
    S.roadGroup.localToWorld(_carWorldTmp);
    CAMERA.carWorld.copy(_carWorldTmp);
    CAMERA.carYaw = (model && Number.isFinite(model.bodyYaw)) ? model.bodyYaw : 0;
    if (S.keyLight) {
      if (isPG) {
        // Quantize light target onto the directional shadow texel grid to prevent
        // shadow edge swimming / shimmering while driving across the proving ground.
        _keyLightSnap.set(_carWorldTmp.x, _carWorldTmp.y - 0.25, _carWorldTmp.z);
        const frustumSpan = S.keyLight.shadow.camera.right - S.keyLight.shadow.camera.left;
        const mapW = Math.max(1, S.keyLight.shadow.mapSize.x || 2048);
        const texel = frustumSpan / mapW;
        const pu = Math.round(_keyLightSnap.dot(_keyLightU) / texel) * texel;
        const pv = Math.round(_keyLightSnap.dot(_keyLightV) / texel) * texel;
        const pd = _keyLightSnap.dot(_keyLightDir);
        _keyLightSnap
          .copy(_keyLightU).multiplyScalar(pu)
          .addScaledVector(_keyLightV, pv)
          .addScaledVector(_keyLightDir, pd);
        S.keyLight.target.position.copy(_keyLightSnap);
        S.keyLight.position.copy(_keyLightSnap).add(_keyLightOffset);
      } else {
        S.keyLight.position.set(6.4, 9.2, 5.6);
        S.keyLight.target.position.set(0, 0.3, 0);
      }
      S.keyLight.target.updateMatrixWorld();
    }
    if (S.initialized && isCarPositionFollowActive()) {
      snapCameraToCar();
    }
  }
}

function updateOverlays(model) {
  syncVenueScene(model);
  const visible = Boolean(state.showLoads);
  const showTireForces = Boolean(state.showTireForces);
  S.loadOverlay.visible = visible;
  if (typeof CAR !== 'undefined' && CAR && CAR.torqueOverlay) {
    CAR.torqueOverlay.visible = visible && Boolean(state.xray);
  }
  const avgCorner = model.totalWeight / 4;
  const maxLoad = Math.max(...model.loads, 1);
  const yaw = model.bodyYaw || 0;
  const lateralX = Math.sin(yaw);
  const lateralZ = Math.cos(yaw);
  const forwardX = Math.cos(yaw);
  const forwardZ = -Math.sin(yaw);

  for (let i = 0; i < 4; i += 1) {
    const wheel = model.wheels[i];
    const contact = (model.contactPoints && model.contactPoints[i]) || { x: wheel.x, y: 0, z: wheel.z };
    const roadY = (model.roadY && Number.isFinite(model.roadY[i])) ? model.roadY[i] : (contact.y || 0);
    const load = model.loads[i];
    if (S.shakerPads && S.shakerPads[i]) {
      const activePad = state.venue !== 'provingGround' && (Boolean(model.excitation && model.excitation.category === 'road') || Math.abs(roadY) > 1e-5);
      S.shakerPads[i].visible = activePad;
      // Keep shaker pad top slightly proud of the asphalt (0.004 m) at roadY=0
      // to avoid 1 mm coplanar Z-fighting while tracking live vertical excitation.
      S.shakerPads[i].position.set(contact.x, Math.max(0.006, 0.008 + roadY), contact.z);
    }
    if (S.tireForceArrows && S.tireForceArrows[i]) {
      const tf = model.frictionForce && model.frictionForce[i] ? model.frictionForce[i] : null;
      const tInfo = model.tires && model.tires[i] ? model.tires[i] : null;
      const fx = tf ? tf.x : 0;
      const fz = tf ? tf.z : 0;
      const mag = Math.hypot(fx, fz);
      const tArrow = S.tireForceArrows[i];
      if (showTireForces && mag > 25 && load > 0.5) {
        const len = clamp((mag / Math.max(avgCorner, 1)) * 0.52, 0.14, 1.45);
        const shaftLen = Math.max(0.03, len - tArrow.head);
        _tireForceDir.set(fx / mag, 0, fz / mag);
        tArrow.group.position.set(contact.x, 0.032 + roadY, contact.z);
        tArrow.group.quaternion.setFromUnitVectors(_tireForceAxisY, _tireForceDir);
        tArrow.shaft.scale.y = shaftLen;
        tArrow.shaft.position.y = 0;
        tArrow.tip.position.y = shaftLen + tArrow.head * 0.5;
        const saturated = tInfo && (tInfo.usage >= 0.85 || tInfo.status === 'LOCK' || tInfo.status === 'SPIN');
        const mat = saturated ? MAT.tireForceSat : MAT.tireForce;
        tArrow.shaft.material = mat;
        tArrow.tip.material = mat;
        tArrow.group.visible = true;
      } else {
        tArrow.group.visible = false;
      }
    }
    const axleWidth = wheel.axle === 'front' ? model.dims.wF : model.dims.wR;
    const outward = wheel.zSign * (axleWidth / 2 + 0.26);
    const fore = wheel.axle === 'front' ? 0.24 : -0.24;
    const baseX = contact.x + forwardX * fore + lateralX * outward;
    const baseZ = contact.z + forwardZ * fore + lateralZ * outward;
    const arrowHeight = loadArrowHeight(load, Math.max(avgCorner, 1));
    const arrow = S.loadArrows[i];
    const shaftLength = Math.max(0.02, arrowHeight - arrow.arrow.head);
    arrow.arrow.group.position.set(baseX, 0.035 + roadY, baseZ);
    arrow.arrow.group.rotation.set(0, 0, 0);
    arrow.arrow.shaft.scale.y = shaftLength;
    arrow.arrow.shaft.position.y = 0;
    arrow.arrow.tip.position.y = shaftLength + arrow.arrow.head / 2;
    arrow.arrow.group.visible = visible && load > 0.5;
    const hueScale = clamp(load / maxLoad, 0, 1);
    arrow.arrow.shaft.material = MAT.loadArrow;
    arrow.arrow.tip.material = MAT.loadArrow;

    arrow.contactRing.visible = visible;
    arrow.contactRing.position.set(contact.x, 0.018 + roadY, contact.z);
    arrow.contactRing.material.opacity = 0.12 + 0.24 * hueScale;

    // Thin leader on the pad from the contact patch to the annotation.
    const positions = arrow.leader.geometry.attributes.position;
    positions.setXYZ(0, contact.x, 0.017 + roadY, contact.z);
    positions.setXYZ(1, baseX, 0.017 + roadY, baseZ);
    positions.needsUpdate = true;
    arrow.leader.visible = visible;
    arrow.leader.material.opacity = 0.18 + 0.18 * hueScale;
  }

  // CG marker / plumb line.
  if (S.bodyPivot) {
    S.bodyPivot.updateWorldMatrix(true, false);
    _cgLocalTmp.set(model.cgBody.x, model.cgBody.y, model.cgBody.z);
    _cgLocalTmp.applyMatrix4(S.bodyPivot.matrixWorld);
    S.cgWorld.copy(_cgLocalTmp);

    _cgProjTmp.set(model.px, 0.018, model.pz);
    S.roadGroup.localToWorld(_cgProjTmp);
    S.projWorld.copy(_cgProjTmp);

    const cgVisible = Boolean(state.showCG);
    S.cgOverlay.visible = cgVisible;
    S.cgProjection.visible = cgVisible;
    S.cgProjectionCross.visible = cgVisible;

    if (cgVisible) {
      S.cgMarker.position.copy(S.cgWorld);
      S.cgHalo.position.copy(S.cgWorld);
      S.cgHalo.quaternion.copy(S.camera.quaternion);
      if (S.cgLine && S.cgLine.visible) {
        const linePositions = S.cgLine.geometry.attributes.position;
        linePositions.setXYZ(0, S.cgWorld.x, S.cgWorld.y, S.cgWorld.z);
        linePositions.setXYZ(1, S.projWorld.x, S.projWorld.y, S.projWorld.z);
        linePositions.needsUpdate = true;
        S.cgLine.geometry.computeBoundingSphere();
        S.cgLine.computeLineDistances();
      }

      _roadNormalOffset.set(0, 0.006, 0).applyQuaternion(S.roadGroup.quaternion);
      S.cgProjection.position.copy(S.projWorld).add(_roadNormalOffset);
      S.cgProjection.quaternion.copy(S.roadGroup.quaternion).multiply(_ringFlatQuat);
      // crossGeom is already authored in the X-Z road plane; keep it coplanar with the pad.
      S.cgProjectionCross.position.copy(S.projWorld).add(_roadNormalOffset);
      S.cgProjectionCross.quaternion.copy(S.roadGroup.quaternion);
    }
  }

  // P3-2: Aerodynamic Centre of Pressure (CoP) marker & downward downforce vector.
  if (S.aeroCopGroup) {
    const showAero = Boolean(state.showAeroCoP);
    const aero = model.aero || null;
    const copRoad = (aero && Array.isArray(aero.copRoad))
      ? aero.copRoad
      : [model.bodyPos ? model.bodyPos.x : 0, model.cgBody ? model.cgBody.y : 0.3, model.bodyPos ? model.bodyPos.z : 0];
    const downforceN = aero && Number.isFinite(aero.downforceN) ? aero.downforceN : 0;
    S.aeroCopPos = [copRoad[0], copRoad[1], copRoad[2]];
    S.aeroCopGroup.position.set(copRoad[0], copRoad[1], copRoad[2]);
    S.aeroCopGroup.visible = showAero;
    if (S.aeroCopRing && S.camera) {
      S.aeroCopRing.quaternion.copy(S.roadGroup.quaternion).invert().multiply(S.camera.quaternion);
    }
    if (S.aeroDownforceArrow) {
      if (showAero && downforceN > 15) {
        const len = clamp((downforceN / Math.max(model.totalWeight, 1)) * 0.72, 0.22, 1.55);
        const shaftLen = Math.max(0.04, len - S.aeroDownforceArrow.head);
        // Place the downward arrow above the bodywork/roll-hoop so the cone tip is unobstructed.
        S.aeroDownforceArrow.group.position.set(0, len + 0.62, 0);
        S.aeroDownforceArrow.shaft.scale.y = shaftLen;
        S.aeroDownforceArrow.shaft.position.y = 0;
        S.aeroDownforceArrow.tip.position.y = shaftLen + S.aeroDownforceArrow.head * 0.5;
        S.aeroDownforceArrow.group.visible = true;
        S.aeroArrowLen = len;
      } else {
        S.aeroDownforceArrow.group.visible = false;
        S.aeroArrowLen = 0;
      }
    }
    S.aeroCopWorld.set(copRoad[0], copRoad[1], copRoad[2]);
    S.roadGroup.localToWorld(S.aeroCopWorld);
  }

  // Gather anchors for DOM labels in place to avoid per-frame array/Vector3 churn.
  const labelAnchorY = (model.dims && Number.isFinite(model.dims.R) ? model.dims.R * 2 : 0.72) + 0.16;
  if (!Array.isArray(S.labelAnchors) || S.labelAnchors.length !== model.wheels.length) {
    S.labelAnchors = model.wheels.map((wheel) => ({
      key: wheel.key,
      load: 0,
      world: new THREE.Vector3()
    }));
  }
  for (let i = 0; i < model.wheels.length; i += 1) {
    const wheel = model.wheels[i];
    const entry = S.labelAnchors[i];
    const contact = (model.contactPoints && model.contactPoints[i]) || { x: wheel.x, z: wheel.z };
    const axleWidth = wheel.axle === 'front' ? model.dims.wF : model.dims.wR;
    const outward = wheel.zSign * (axleWidth / 2 + 0.30);
    const fore = wheel.axle === 'front' ? 0.24 : -0.24;
    const baseX = contact.x + forwardX * fore + lateralX * outward;
    const baseZ = contact.z + forwardZ * fore + lateralZ * outward;
    entry.key = wheel.key;
    entry.load = model.loads[i];
    entry.world.set(baseX, labelAnchorY, baseZ);
    S.roadGroup.localToWorld(entry.world);
  }

  if (S.contactBlob) {
    const body = model.bodyPos || { x: 0, z: 0 };
    S.contactBlob.position.set(body.x, 0.011, body.z);
    _blobYawQuat.setFromAxisAngle(_axisYScene, yaw);
    S.contactBlob.quaternion.copy(_blobYawQuat).multiply(_ringFlatQuat);
    // Breathe ground contact shadow intensity and spread subtly with live ride height.
    const rh = model.rideHeightDynamicMm;
    const avgRh = rh && Number.isFinite(rh.front) && Number.isFinite(rh.rear) ? 0.5 * (rh.front + rh.rear) : 37.5;
    const closeness = clamp(1 - (avgRh - 18) / 70, 0, 1);
    const spread = 1.04 - 0.07 * closeness;
    S.contactBlob.scale.set(spread, spread, 1);
    if (S.contactBlob.material) {
      S.contactBlob.material.opacity = 0.42 + 0.24 * closeness;
    }
  }
}

/* ------------------------------ camera ------------------------------ */

const CAMERA_FOV = 36;
const CAMERA_MIN_ZOOM = 0.9;
const CAMERA_MAX_ZOOM = 14;
const CAMERA_PHI_MIN = 0.002;
const CAMERA_PHI_MAX = Math.PI / 2;
// An orthographic camera does not change scale with distance, so it is parked
// at least 12 m outside the car. This keeps close-ups free of near-plane
// clipping while the frustum itself provides the zoom.
const CAMERA_ORTHO_DISTANCE = 12;
const CAMERA_CAR_REF_Y = 0.55;
const CAMERA_TARGET_MIN = new THREE.Vector3(-4.2, -0.6, -3.6);
const CAMERA_TARGET_MAX = new THREE.Vector3(4.2, 2.6, 3.6);
const _camOffsetWorldTmp = new THREE.Vector3();
const _camGoalOffsetWorldTmp = new THREE.Vector3();
const _camInvRoadQuat = new THREE.Quaternion();

function isCarPositionFollowActive() {
  return state.venue === 'provingGround' || CAMERA.mode !== 'preset';
}

function isCarHeadingAligned() {
  return state.venue === 'provingGround' && CAMERA.mode === 'preset';
}

function carLocalToWorldOffset(localOffset, yaw, out = new THREE.Vector3()) {
  const cy = Math.cos(yaw || 0);
  const sy = Math.sin(yaw || 0);
  out.set(
    localOffset.x * cy + localOffset.z * sy,
    localOffset.y,
    -localOffset.x * sy + localOffset.z * cy
  );
  if (S.roadGroup) out.applyQuaternion(S.roadGroup.quaternion);
  return out;
}

function worldOffsetToCarLocal(worldOffset, yaw, out = new THREE.Vector3()) {
  out.copy(worldOffset);
  if (S.roadGroup) {
    _camInvRoadQuat.copy(S.roadGroup.quaternion).invert();
    out.applyQuaternion(_camInvRoadQuat);
  }
  const cy = Math.cos(yaw || 0);
  const sy = Math.sin(yaw || 0);
  const rx = out.x;
  const rz = out.z;
  out.set(
    rx * cy - rz * sy,
    out.y,
    rx * sy + rz * cy
  );
  return out;
}

function clampCarLocalOffset(offset) {
  offset.x = clamp(offset.x, -6.0, 6.0);
  offset.y = clamp(offset.y, -CAMERA_CAR_REF_Y - 0.6, 12.0 - CAMERA_CAR_REF_Y);
  offset.z = clamp(offset.z, -6.0, 6.0);
  return offset;
}

function syncCameraLocalFromWorld() {
  CAMERA.localTheta = CAMERA.theta + CAMERA.carYaw;
  CAMERA.goalLocalTheta = CAMERA.goalTheta + CAMERA.carYaw;
  _camOffsetWorldTmp.copy(CAMERA.target).sub(CAMERA.carWorld);
  worldOffsetToCarLocal(_camOffsetWorldTmp, CAMERA.carYaw, CAMERA.localOffset);
  _camGoalOffsetWorldTmp.copy(CAMERA.goalTarget).sub(CAMERA.carWorld);
  worldOffsetToCarLocal(_camGoalOffsetWorldTmp, CAMERA.carYaw, CAMERA.goalLocalOffset);
  clampCarLocalOffset(CAMERA.localOffset);
  clampCarLocalOffset(CAMERA.goalLocalOffset);
}

function applyCarAlignedWorldPose() {
  CAMERA.theta = CAMERA.localTheta - CAMERA.carYaw;
  CAMERA.goalTheta = CAMERA.goalLocalTheta - CAMERA.carYaw;
  carLocalToWorldOffset(CAMERA.localOffset, CAMERA.carYaw, _camOffsetWorldTmp);
  CAMERA.target.copy(CAMERA.carWorld).add(_camOffsetWorldTmp);
  carLocalToWorldOffset(CAMERA.goalLocalOffset, CAMERA.carYaw, _camGoalOffsetWorldTmp);
  CAMERA.goalTarget.copy(CAMERA.carWorld).add(_camGoalOffsetWorldTmp);
}

function snapCameraToCar({ snapChaseYaw = false } = {}) {
  if (!S.initialized || !S.camera) return;
  if (CAMERA.transition) {
    if (CAMERA.transition.carRelative) {
      applyCarAlignedWorldPose();
      if (CAMERA.projection === 'orthographic') updateOrthoFrustum();
      applyCameraPose();
    }
    return;
  }
  if (isCarHeadingAligned()) {
    if (!CAMERA.headingLocked) {
      syncCameraLocalFromWorld();
      CAMERA.headingLocked = true;
    }
    applyCarAlignedWorldPose();
    if (CAMERA.projection === 'orthographic') updateOrthoFrustum();
    applyCameraPose();
    return;
  }
  CAMERA.headingLocked = false;
  if (CAMERA.mode !== 'preset') {
    if (snapChaseYaw && CAMERA.mode === 'chase' && !CAMERA.dragging) {
      CAMERA.goalTheta = Math.PI - CAMERA.carYaw;
      CAMERA.theta = CAMERA.goalTheta;
    }
    CAMERA.goalTarget.copy(CAMERA.carWorld).add(CAMERA.followGoalOffset);
    CAMERA.target.copy(CAMERA.carWorld).add(CAMERA.followOffset);
    if (CAMERA.projection === 'orthographic') updateOrthoFrustum();
    applyCameraPose();
  }
}

function cameraSafeArea() {
  const width = S.host ? Math.max(1, S.host.clientWidth) : 1280;
  const height = S.host ? Math.max(1, S.host.clientHeight) : 720;
  const hostRect = S.host ? S.host.getBoundingClientRect() : { left: 0, top: 0 };
  let left = 12;
  let right = width - 12;
  let top = 12;
  let bottom = height - 12;
  const topbar = document.querySelector('.topbar');
  const bottomBar = document.querySelector('.bottom-bar');
  const oscDock = document.getElementById('oscDock');
  if (topbar) top = Math.max(top, topbar.getBoundingClientRect().bottom - hostRect.top + 8);
  if (bottomBar) {
    const bbRect = bottomBar.getBoundingClientRect();
    if (bbRect.height > 0 && getComputedStyle(bottomBar).visibility !== 'hidden') {
      bottom = Math.min(bottom, bbRect.top - hostRect.top - 8);
    }
  }
  if (oscDock && !oscDock.hidden && !oscDock.classList.contains('is-zen-hidden') && !oscDock.classList.contains('is-compact-hidden') && getComputedStyle(oscDock).display !== 'none') {
    const dockRect = oscDock.getBoundingClientRect();
    if (dockRect.height > 0) {
      bottom = Math.min(bottom, dockRect.top - hostRect.top - 8);
    }
  }

  // Compact panels are modal drawers. Desktop panels define the unobscured
  // camera viewport. Read their layout box (offsetLeft / offsetWidth) rather
  // than getBoundingClientRect() so an in-flight CSS transform slide-in never
  // reports an off-screen right edge (-18 px) as the open safe area.
  if (window.innerWidth > 980) {
    const controls = document.getElementById('panelControls');
    const telemetry = document.getElementById('panelTelemetry');
    if (controls && controls.classList.contains('is-open')) {
      left = Math.max(left, controls.offsetLeft + controls.offsetWidth + 12);
    }
    if (telemetry && telemetry.classList.contains('is-open')) {
      right = Math.min(right, telemetry.offsetLeft - 12);
    }
  }
  if (right - left < 120) {
    const center = (left + right) / 2;
    left = Math.max(0, center - 60);
    right = Math.min(width, center + 60);
  }
  return {
    left,
    top,
    right,
    bottom,
    width: Math.max(1, right - left),
    height: Math.max(1, bottom - top),
    canvasWidth: width,
    canvasHeight: height
  };
}

function cloneSafeArea(area) {
  return {
    left: area.left,
    top: area.top,
    right: area.right,
    bottom: area.bottom,
    width: Math.max(1, area.right - area.left),
    height: Math.max(1, area.bottom - area.top),
    canvasWidth: area.canvasWidth,
    canvasHeight: area.canvasHeight
  };
}

function activeSafeArea() {
  return S.safeAreaCurrent || S.safeAreaTarget || cameraSafeArea();
}

function cameraAspect(area = activeSafeArea()) {
  return Math.max(0.2, area.width / area.height);
}

function applyCameraSafeAreaRect(area) {
  if (!area) return;
  for (const camera of [S.cameraPersp, S.cameraOrtho]) {
    if (!camera) continue;
    // The virtual camera covers only the safe rectangle. Negative view offsets
    // expand its projection onto the full canvas without changing pixel scale.
    camera.setViewOffset(
      area.width,
      area.height,
      -area.left,
      -area.top,
      area.canvasWidth,
      area.canvasHeight
    );
  }
  updateOrthoFrustum(area);
  if (S.cameraPersp) S.cameraPersp.updateProjectionMatrix();
}

function applyCameraSafeArea({ immediate = true } = {}) {
  const target = cameraSafeArea();
  S.safeAreaTarget = cloneSafeArea(target);
  const canvasChanged = !S.safeAreaCurrent ||
    S.safeAreaCurrent.canvasWidth !== target.canvasWidth ||
    S.safeAreaCurrent.canvasHeight !== target.canvasHeight;
  if (immediate || canvasChanged || REDUCED_MOTION || !S.initialized) {
    S.safeAreaTransition = null;
    S.safeAreaCurrent = cloneSafeArea(target);
    applyCameraSafeAreaRect(S.safeAreaCurrent);
    return;
  }
  const from = cloneSafeArea(S.safeAreaCurrent);
  const delta = Math.max(
    Math.abs(from.left - target.left),
    Math.abs(from.right - target.right),
    Math.abs(from.top - target.top),
    Math.abs(from.bottom - target.bottom)
  );
  if (delta < 0.5) {
    S.safeAreaTransition = null;
    S.safeAreaCurrent = cloneSafeArea(target);
    applyCameraSafeAreaRect(S.safeAreaCurrent);
    return;
  }
  S.safeAreaTransition = {
    from,
    to: cloneSafeArea(target),
    t: 0,
    duration: 0.3
  };
}

function syncPanelSafeArea({ immediate = false } = {}) {
  if (!S.renderer || !S.host) return;
  applyCameraSafeArea({ immediate: immediate || REDUCED_MOTION });
  if (S.initialized && CAMERA.preset && !CAMERA.userMoved && !CAMERA.transition) {
    const preset = CAMERA_PRESETS[CAMERA.preset];
    if (preset) {
      const fitted = presetZoom(preset, S.safeAreaTarget || activeSafeArea());
      if (Math.abs(fitted - CAMERA.goalZoom) > 0.01) {
        CAMERA.goalZoom = fitted;
        if (immediate || REDUCED_MOTION) {
          CAMERA.zoom = fitted;
          if (CAMERA.projection === 'orthographic') updateOrthoFrustum();
          applyCameraPose();
        }
      }
    }
  }
}

/** Perspective distance that shows exactly CAMERA.zoom metres at the target. */
function cameraPerspectiveDistance(zoom = CAMERA.zoom) {
  return zoom / (2 * Math.tan((CAMERA_FOV * Math.PI / 180) / 2));
}

function cameraDistance(zoom = CAMERA.zoom) {
  const perspective = cameraPerspectiveDistance(zoom);
  return CAMERA.projection === 'orthographic'
    ? Math.max(perspective, CAMERA_ORTHO_DISTANCE)
    : perspective;
}

function clampCameraTarget(target) {
  if (state.venue === 'provingGround' || CAMERA.mode !== 'preset') {
    target.y = clamp(target.y, -0.6, 12.0);
    return target;
  }
  target.x = clamp(target.x, CAMERA_TARGET_MIN.x, CAMERA_TARGET_MAX.x);
  target.y = clamp(target.y, CAMERA_TARGET_MIN.y, CAMERA_TARGET_MAX.y);
  target.z = clamp(target.z, CAMERA_TARGET_MIN.z, CAMERA_TARGET_MAX.z);
  return target;
}

function shortestAngle(from, to) {
  const twoPi = Math.PI * 2;
  return ((to - from + Math.PI) % twoPi + twoPi) % twoPi - Math.PI;
}

function presetZoom(preset, area = activeSafeArea()) {
  const aspect = cameraAspect(area);
  return preset.fitWidth
    ? Math.max(preset.zoom, preset.fitWidth / aspect)
    : preset.zoom;
}

function updateOrthoFrustum(area = activeSafeArea()) {
  if (!S.cameraOrtho) return;
  const halfHeight = Math.max(0.05, CAMERA.zoom) / 2;
  const halfWidth = halfHeight * cameraAspect(area);
  S.cameraOrtho.left = -halfWidth;
  S.cameraOrtho.right = halfWidth;
  S.cameraOrtho.top = halfHeight;
  S.cameraOrtho.bottom = -halfHeight;
  const isPG = state.venue === 'provingGround';
  S.cameraOrtho.near = 0.1;
  S.cameraOrtho.far = isPG ? 360 : 120;
  S.cameraOrtho.updateProjectionMatrix();
}

const _billboardQuat = new THREE.Quaternion();

function applyCameraPose() {
  if (!S.camera) return;
  const sinPhi = Math.sin(CAMERA.phi);
  const distance = cameraDistance();
  S.camera.position.set(
    CAMERA.target.x + distance * sinPhi * Math.cos(CAMERA.theta),
    CAMERA.target.y + distance * Math.cos(CAMERA.phi),
    CAMERA.target.z + distance * sinPhi * Math.sin(CAMERA.theta)
  );
  S.camera.up.set(0, 1, 0);
  S.camera.lookAt(CAMERA.target);
  S.camera.updateMatrixWorld();
  if (S.cgHalo) S.cgHalo.quaternion.copy(S.camera.quaternion);
  if (S.aeroCopRing && S.roadGroup) {
    _billboardQuat.copy(S.roadGroup.quaternion).invert().multiply(S.camera.quaternion);
    S.aeroCopRing.quaternion.copy(_billboardQuat);
  }
}

function notifyCameraChange(reason) {
  if (typeof CAMERA.onChange === 'function') CAMERA.onChange(reason);
}

function setCameraProjection(mode, { silent = false } = {}) {
  if (mode !== 'perspective' && mode !== 'orthographic') return;
  const next = mode === 'orthographic' ? S.cameraOrtho : S.cameraPersp;
  if (!next) return;
  const changed = CAMERA.projection !== mode;
  CAMERA.projection = mode;
  if (S.camera && S.camera !== next) {
    next.position.copy(S.camera.position);
    next.quaternion.copy(S.camera.quaternion);
    next.up.copy(S.camera.up);
    S.camera = next;
  }
  if (mode === 'orthographic') updateOrthoFrustum();
  applyCameraPose();
  if (changed && !silent) notifyCameraChange('projection');
}

function applyCameraView(view) {
  CAMERA.theta = view.theta;
  CAMERA.phi = view.phi;
  CAMERA.zoom = view.zoom;
  CAMERA.target.copy(view.target);
  CAMERA.goalTheta = view.theta;
  CAMERA.goalPhi = view.phi;
  CAMERA.goalZoom = view.zoom;
  CAMERA.goalTarget.copy(view.target);
  if (CAMERA.projection === 'orthographic') updateOrthoFrustum();
  applyCameraPose();
}

/**
 * Jump or glide to a named preset. Axis presets cancel any active orbit and
 * land exactly on the requested yaw/pitch; a short dolly-out arc keeps close
 * inspection transitions from cutting through the bodywork.
 */
function setCameraMode(mode, { immediate = false } = {}) {
  if (mode !== 'preset' && mode !== 'followOrbit' && mode !== 'chase') return;
  CAMERA.mode = mode;
  state.cameraMode = mode;
  if (typeof RIG_CONFIG !== 'undefined' && RIG_CONFIG.view) RIG_CONFIG.view.cameraMode = mode;
  if (mode !== 'preset') {
    CAMERA.headingLocked = false;
    if (CAMERA.projection !== 'perspective') setCameraProjection('perspective', { silent: true });
    CAMERA.preset = null;
    CAMERA.transition = null;
    CAMERA.followGoalOffset.set(0, 0, 0);
    if (immediate || REDUCED_MOTION) {
      CAMERA.followOffset.set(0, 0, 0);
    } else {
      CAMERA.followOffset.copy(CAMERA.target).sub(CAMERA.carWorld);
    }
    CAMERA.goalTarget.copy(CAMERA.carWorld);
    if (mode === 'chase') {
      CAMERA.goalTheta = Math.PI - CAMERA.carYaw;
      CAMERA.goalPhi = 1.24;
      CAMERA.goalZoom = clamp(CAMERA.goalZoom, 4.4, 7.6);
      if (immediate || REDUCED_MOTION) {
        CAMERA.theta = CAMERA.goalTheta;
        CAMERA.phi = CAMERA.goalPhi;
        CAMERA.target.copy(CAMERA.carWorld);
      }
    } else {
      CAMERA.goalTheta = CAMERA.theta;
      if (immediate || REDUCED_MOTION) {
        CAMERA.target.copy(CAMERA.carWorld);
      }
    }
    applyCameraPose();
  } else {
    CAMERA.followOffset.set(0, 0, 0);
    CAMERA.followGoalOffset.set(0, 0, 0);
    if (state.venue === 'provingGround') {
      syncCameraLocalFromWorld();
      CAMERA.headingLocked = true;
      applyCarAlignedWorldPose();
      applyCameraPose();
    } else {
      CAMERA.headingLocked = false;
    }
  }
  notifyCameraChange('mode');
}

function resolvePresetTarget(name, preset) {
  const base = preset.target;
  let tx = base[0];
  const mech = typeof CAR !== 'undefined' && CAR && CAR.mechanics ? CAR.mechanics : null;
  if (mech) {
    if (name === 'inspectSteering' && mech.steeringPoint) {
      tx = mech.steeringPoint.x;
    } else if (name === 'inspectDrivetrain' && mech.diffPoint) {
      tx = mech.diffPoint.x + 0.08;
    } else if (name === 'inspectArb' && mech.arbPoints && mech.arbPoints.front) {
      tx = mech.arbPoints.front.x - 0.075;
    } else if (name === 'inspectArbRear' && mech.arbPoints && mech.arbPoints.rear) {
      tx = mech.arbPoints.rear.x - 0.065;
    }
  }
  return [tx, base[1], base[2]];
}

function setCameraPreset(name, immediate = false) {
  const preset = CAMERA_PRESETS[name];
  if (!preset) return;
  handleReducedMotionChange();
  CAMERA.mode = 'preset';
  state.cameraMode = 'preset';
  if (typeof RIG_CONFIG !== 'undefined' && RIG_CONFIG.view) RIG_CONFIG.view.cameraMode = 'preset';
  if (S.initialized) {
    if (S.renderer && S.host && (S.renderer.domElement.clientWidth !== S.host.clientWidth || S.renderer.domElement.clientHeight !== S.host.clientHeight)) {
      resizeScene();
    }
    applyCameraSafeArea();
  }
  if (preset.projection && preset.projection !== CAMERA.projection) {
    setCameraProjection(preset.projection, { silent: true });
  }
  const resolvedTarget = resolvePresetTarget(name, preset);
  const toZoom = presetZoom(preset);
  CAMERA.preset = name;
  CAMERA.userMoved = false;
  if (state.venue === 'provingGround') {
    const toLocalOffset = new THREE.Vector3(
      resolvedTarget[0],
      resolvedTarget[1] - CAMERA_CAR_REF_Y,
      resolvedTarget[2]
    );
    CAMERA.headingLocked = true;
    if (immediate || REDUCED_MOTION || !S.initialized) {
      CAMERA.transition = null;
      CAMERA.localTheta = preset.theta;
      CAMERA.goalLocalTheta = preset.theta;
      CAMERA.phi = preset.phi;
      CAMERA.goalPhi = preset.phi;
      CAMERA.zoom = toZoom;
      CAMERA.goalZoom = toZoom;
      CAMERA.localOffset.copy(toLocalOffset);
      CAMERA.goalLocalOffset.copy(toLocalOffset);
      applyCarAlignedWorldPose();
      if (CAMERA.projection === 'orthographic') updateOrthoFrustum();
      applyCameraPose();
    } else {
      const fromLocalTheta = CAMERA.theta + CAMERA.carYaw;
      const fromLocalOffset = worldOffsetToCarLocal(
        CAMERA.target.clone().sub(CAMERA.carWorld),
        CAMERA.carYaw,
        new THREE.Vector3()
      );
      CAMERA.transition = {
        carRelative: true,
        from: {
          localTheta: fromLocalTheta,
          phi: CAMERA.phi,
          zoom: CAMERA.zoom,
          localOffset: fromLocalOffset
        },
        to: {
          localTheta: preset.theta,
          phi: preset.phi,
          zoom: toZoom,
          localOffset: toLocalOffset
        },
        t: 0,
        duration: 0.78,
        arc: preset.arc != null ? preset.arc : 0.1
      };
    }
  } else {
    CAMERA.headingLocked = false;
    const target = new THREE.Vector3(resolvedTarget[0], resolvedTarget[1], resolvedTarget[2]);
    const to = { theta: preset.theta, phi: preset.phi, zoom: toZoom, target };
    CAMERA.localTheta = preset.theta;
    CAMERA.goalLocalTheta = preset.theta;
    CAMERA.localOffset.set(resolvedTarget[0], resolvedTarget[1] - CAMERA_CAR_REF_Y, resolvedTarget[2]);
    CAMERA.goalLocalOffset.copy(CAMERA.localOffset);
    if (immediate || REDUCED_MOTION || !S.initialized) {
      CAMERA.transition = null;
      applyCameraView(to);
    } else {
      CAMERA.transition = {
        carRelative: false,
        from: {
          theta: CAMERA.theta,
          phi: CAMERA.phi,
          zoom: CAMERA.zoom,
          target: CAMERA.target.clone()
        },
        to,
        t: 0,
        duration: 0.78,
        arc: preset.arc != null ? preset.arc : 0.1
      };
    }
  }
  notifyCameraChange('preset');
}

function resetCamera(immediate = false) {
  setCameraPreset(PORTRAIT_QUERY.matches ? 'portrait' : 'threeQuarter', immediate);
}

function cancelCameraTransition() {
  if (!CAMERA.transition) return;
  const wasCarRelative = Boolean(CAMERA.transition.carRelative);
  CAMERA.transition = null;
  if (wasCarRelative || isCarHeadingAligned()) {
    CAMERA.goalLocalTheta = CAMERA.localTheta;
    CAMERA.goalLocalOffset.copy(CAMERA.localOffset);
    CAMERA.goalPhi = CAMERA.phi;
    CAMERA.goalZoom = CAMERA.zoom;
    applyCarAlignedWorldPose();
    return;
  }
  CAMERA.goalTheta = CAMERA.theta;
  CAMERA.goalPhi = CAMERA.phi;
  CAMERA.goalZoom = CAMERA.zoom;
  CAMERA.goalTarget.copy(CAMERA.target);
}

function handleReducedMotionChange(event) {
  REDUCED_MOTION = REDUCED_MOTION_QUERY
    ? Boolean(REDUCED_MOTION_QUERY.matches)
    : Boolean(event && event.matches);
  if (!REDUCED_MOTION) return;
  cancelCameraTransition();
  if (S.safeAreaTransition && S.safeAreaTarget) {
    S.safeAreaTransition = null;
    S.safeAreaCurrent = cloneSafeArea(S.safeAreaTarget);
    applyCameraSafeAreaRect(S.safeAreaCurrent);
  }
  if (!autoRotate) return;
  // Do not leave a damped orbit goal ahead of the rendered camera: switching
  // the preference stops the visual motion now, without touching simulation.
  autoRotate = false;
  CAMERA.goalTheta = CAMERA.theta;
  CAMERA.goalLocalTheta = CAMERA.localTheta;
  if (typeof setAutoRotate === 'function') setAutoRotate(false);
}

/** Any deliberate camera gesture leaves the preset and stops auto-rotate. */
function markCameraManual() {
  cancelCameraTransition();
  let changed = false;
  if (CAMERA.preset) {
    CAMERA.preset = null;
    changed = true;
  }
  if (autoRotate) {
    autoRotate = false;
    changed = true;
  }
  CAMERA.userMoved = true;
  if (changed) notifyCameraChange('manual');
}

/** Auto-rotate is a free orbit: it leaves the fixed preset framing. */
function clearCameraPreset() {
  if (!CAMERA.preset) return;
  CAMERA.preset = null;
  CAMERA.userMoved = true;
  notifyCameraChange('orbit');
}

/**
 * Zoom around a screen point. The pivot is the point under the cursor on the
 * plane through the target, so wheel and pinch zoom move the interesting part
 * of the car toward the viewer instead of always zooming the orbit centre.
 */
function zoomCameraAt(clientX, clientY, factor) {
  if (!S.renderer || !S.camera) return;
  const rect = S.renderer.domElement.getBoundingClientRect();
  const before = CAMERA.goalZoom;
  const after = clamp(before * factor, CAMERA_MIN_ZOOM, CAMERA_MAX_ZOOM);
  if (!Number.isFinite(after) || Math.abs(after - before) < 1e-6) return;
  const ratio = after / before;
  const ndcX = ((clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
  const ndcY = 1 - ((clientY - rect.top) / Math.max(1, rect.height)) * 2;
  const origin = CAMERA.projection === 'orthographic'
    ? new THREE.Vector3(ndcX, ndcY, -1).unproject(S.camera)
    : S.camera.position.clone();
  const cursorWorld = new THREE.Vector3(ndcX, ndcY, 0.5).unproject(S.camera);
  const direction = cursorWorld.sub(origin).normalize();
  const normal = S.camera.getWorldDirection(new THREE.Vector3());
  const denominator = direction.dot(normal);
  if (Math.abs(denominator) < 1e-8) return;
  const distance = CAMERA.goalTarget.clone().sub(origin).dot(normal) / denominator;
  const pivot = origin.addScaledVector(direction, distance);
  const offset = pivot.sub(CAMERA.goalTarget);
  CAMERA.goalZoom = after;
  CAMERA.goalTarget.addScaledVector(offset, 1 - ratio);
  clampCameraTarget(CAMERA.goalTarget);
  if (isCarHeadingAligned()) {
    if (!CAMERA.headingLocked) {
      syncCameraLocalFromWorld();
      CAMERA.headingLocked = true;
    }
    _camGoalOffsetWorldTmp.copy(CAMERA.goalTarget).sub(CAMERA.carWorld);
    worldOffsetToCarLocal(_camGoalOffsetWorldTmp, CAMERA.carYaw, CAMERA.goalLocalOffset);
    clampCarLocalOffset(CAMERA.goalLocalOffset);
    carLocalToWorldOffset(CAMERA.goalLocalOffset, CAMERA.carYaw, _camGoalOffsetWorldTmp);
    CAMERA.goalTarget.copy(CAMERA.carWorld).add(_camGoalOffsetWorldTmp);
  } else if (CAMERA.mode !== 'preset') {
    CAMERA.followGoalOffset.copy(CAMERA.goalTarget).sub(CAMERA.carWorld);
  }
}

function panCameraBy(dx, dy) {
  if (!S.camera) return;
  const area = activeSafeArea();
  const worldPerPixel = CAMERA.goalZoom / Math.max(1, area.height);
  const right = new THREE.Vector3().setFromMatrixColumn(S.camera.matrix, 0);
  const up = new THREE.Vector3().setFromMatrixColumn(S.camera.matrix, 1);
  CAMERA.goalTarget.addScaledVector(right, -dx * worldPerPixel);
  CAMERA.goalTarget.addScaledVector(up, dy * worldPerPixel);
  clampCameraTarget(CAMERA.goalTarget);
  if (isCarHeadingAligned()) {
    if (!CAMERA.headingLocked) {
      syncCameraLocalFromWorld();
      CAMERA.headingLocked = true;
    }
    _camGoalOffsetWorldTmp.copy(CAMERA.goalTarget).sub(CAMERA.carWorld);
    worldOffsetToCarLocal(_camGoalOffsetWorldTmp, CAMERA.carYaw, CAMERA.goalLocalOffset);
    clampCarLocalOffset(CAMERA.goalLocalOffset);
    carLocalToWorldOffset(CAMERA.goalLocalOffset, CAMERA.carYaw, _camGoalOffsetWorldTmp);
    CAMERA.goalTarget.copy(CAMERA.carWorld).add(_camGoalOffsetWorldTmp);
  } else if (CAMERA.mode !== 'preset') {
    CAMERA.followGoalOffset.copy(CAMERA.goalTarget).sub(CAMERA.carWorld);
  }
}

function listenScene(target, type, handler, options) {
  target.addEventListener(type, handler, options);
  S.listeners.push({ target, type, handler, options });
}

function initCameraControls() {
  const el = S.renderer.domElement;
  listenScene(el, 'contextmenu', (event) => event.preventDefault());

  const pointerPair = () => Array.from(CAMERA.pointers.values());
  const pointerDistance = () => {
    const pair = pointerPair();
    if (pair.length < 2) return 0;
    return Math.hypot(pair[0].x - pair[1].x, pair[0].y - pair[1].y);
  };
  const pointerCenter = () => {
    const pair = pointerPair();
    if (pair.length < 2) return { x: 0, y: 0 };
    return { x: (pair[0].x + pair[1].x) / 2, y: (pair[0].y + pair[1].y) / 2 };
  };

  const onPointerDown = (event) => {
    if (!CAMERA.enabled) return;
    if (event.pointerType === 'mouse' && event.button > 2) return;
    // Release focus from buttons/sliders/controls before event.preventDefault()
    // so dragging the 3D viewport never traps Space / X / F / , / . hotkeys.
    const active = document.activeElement;
    if (active && active !== el && active !== document.body && typeof active.blur === 'function') {
      const tag = active.tagName ? active.tagName.toLowerCase() : '';
      const inputType = tag === 'input' ? (active.type || '').toLowerCase() : '';
      const isTextInput =
        tag === 'textarea' ||
        tag === 'select' ||
        Boolean(active.isContentEditable) ||
        (tag === 'input' && !['button', 'submit', 'reset', 'checkbox', 'radio', 'range'].includes(inputType));
      if (!isTextInput) {
        active.blur();
      }
    }
    const pan = event.button === 2 || event.button === 1 || event.shiftKey;
    CAMERA.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (CAMERA.pointers.size === 1) {
      CAMERA.dragging = { mode: pan ? 'pan' : 'rotate', x: event.clientX, y: event.clientY };
      el.classList.toggle('is-panning', pan);
      el.classList.toggle('is-dragging', !pan);
    } else if (CAMERA.pointers.size === 2) {
      const center = pointerCenter();
      CAMERA.pinch = { distance: pointerDistance(), x: center.x, y: center.y };
      CAMERA.dragging = { mode: 'pinch' };
      el.classList.remove('is-panning');
      el.classList.add('is-dragging');
    }
    try { el.setPointerCapture(event.pointerId); } catch (_) { /* noop */ }
    event.preventDefault();
  };

  const onPointerMove = (event) => {
    if (!CAMERA.pointers.has(event.pointerId)) return;
    CAMERA.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (CAMERA.pointers.size >= 2) {
      const distance = Math.max(1, pointerDistance());
      const center = pointerCenter();
      if (CAMERA.pinch) {
        const dx = center.x - CAMERA.pinch.x;
        const dy = center.y - CAMERA.pinch.y;
        if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) {
          markCameraManual();
          panCameraBy(dx, dy);
        }
        const ratio = CAMERA.pinch.distance / distance;
        if (Math.abs(ratio - 1) > 0.001) {
          markCameraManual();
          zoomCameraAt(center.x, center.y, clamp(ratio, 0.8, 1.25));
        }
      }
      CAMERA.pinch = { distance, x: center.x, y: center.y };
      event.preventDefault();
      return;
    }

    if (!CAMERA.dragging) return;
    const dx = event.clientX - CAMERA.dragging.x;
    const dy = event.clientY - CAMERA.dragging.y;
    if (!dx && !dy) return;
    CAMERA.dragging.x = event.clientX;
    CAMERA.dragging.y = event.clientY;
    markCameraManual();

    const height = Math.max(320, el.clientHeight || 1);
    if (CAMERA.dragging.mode === 'pan') {
      panCameraBy(dx, dy);
    } else {
      // The scene follows the pointer: drag right swings the object right,
      // drag down tips the top of the car toward the viewer.
      const dTheta = dx * (Math.PI * 2 * 0.65 / height);
      if (isCarHeadingAligned()) {
        if (!CAMERA.headingLocked) {
          syncCameraLocalFromWorld();
          CAMERA.headingLocked = true;
        }
        CAMERA.goalLocalTheta += dTheta;
        CAMERA.goalTheta = CAMERA.goalLocalTheta - CAMERA.carYaw;
      } else {
        CAMERA.goalTheta += dTheta;
      }
      CAMERA.goalPhi = clamp(
        CAMERA.goalPhi - dy * (Math.PI * 0.9 / height),
        CAMERA_PHI_MIN,
        CAMERA_PHI_MAX
      );
    }
    event.preventDefault();
  };

  const onPointerUp = (event) => {
    CAMERA.pointers.delete(event.pointerId);
    try { el.releasePointerCapture(event.pointerId); } catch (_) { /* noop */ }
    if (CAMERA.pointers.size === 0) {
      CAMERA.dragging = null;
      CAMERA.pinch = null;
      el.classList.remove('is-dragging');
      el.classList.remove('is-panning');
    } else if (CAMERA.pointers.size === 1) {
      const [remaining] = pointerPair();
      CAMERA.pinch = null;
      CAMERA.dragging = { mode: 'rotate', x: remaining.x, y: remaining.y };
      el.classList.remove('is-panning');
      el.classList.add('is-dragging');
    }
  };

  listenScene(el, 'pointerdown', onPointerDown);
  listenScene(el, 'pointermove', onPointerMove);
  listenScene(el, 'pointerup', onPointerUp);
  listenScene(el, 'pointercancel', onPointerUp);
  listenScene(window, 'blur', () => {
    // A window switch can swallow pointerup; drop stale pointers so the next
    // gesture starts in a single-pointer state.
    CAMERA.pointers.clear();
    CAMERA.dragging = null;
    CAMERA.pinch = null;
    el.classList.remove('is-dragging');
    el.classList.remove('is-panning');
  });

  listenScene(el, 'wheel', (event) => {
    event.preventDefault();
    if (!CAMERA.enabled) return;
    const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
    const factor = Math.exp(clamp(delta, -240, 240) * (event.ctrlKey ? 0.012 : 0.0014));
    if (!Number.isFinite(factor) || Math.abs(factor - 1) < 1e-4) return;
    markCameraManual();
    zoomCameraAt(event.clientX, event.clientY, clamp(factor, 0.7, 1.4));
  }, { passive: false });

  listenScene(el, 'dblclick', () => resetCamera());

  listenScene(el, 'keydown', (event) => {
    if (!CAMERA.enabled || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return;
    const key = event.key;
    const area = cameraSafeArea();
    const rect = el.getBoundingClientRect();
    const centerX = rect.left + area.left + area.width / 2;
    const centerY = rect.top + area.top + area.height / 2;
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key)) {
      markCameraManual();
      if (event.shiftKey) {
        const dx = key === 'ArrowLeft' ? -48 : key === 'ArrowRight' ? 48 : 0;
        const dy = key === 'ArrowUp' ? -48 : key === 'ArrowDown' ? 48 : 0;
        panCameraBy(dx, dy);
      } else {
        const dTheta = key === 'ArrowLeft' ? -0.12 : key === 'ArrowRight' ? 0.12 : 0;
        if (dTheta) {
          if (isCarHeadingAligned()) {
            if (!CAMERA.headingLocked) {
              syncCameraLocalFromWorld();
              CAMERA.headingLocked = true;
            }
            CAMERA.goalLocalTheta += dTheta;
            CAMERA.goalTheta = CAMERA.goalLocalTheta - CAMERA.carYaw;
          } else {
            CAMERA.goalTheta += dTheta;
          }
        }
        if (key === 'ArrowUp') CAMERA.goalPhi = clamp(CAMERA.goalPhi - 0.10, CAMERA_PHI_MIN, CAMERA_PHI_MAX);
        if (key === 'ArrowDown') CAMERA.goalPhi = clamp(CAMERA.goalPhi + 0.10, CAMERA_PHI_MIN, CAMERA_PHI_MAX);
      }
      event.preventDefault();
      event.stopPropagation();
    } else if (
      key === 'PageUp' ||
      key === 'PageDown' ||
      event.code === 'NumpadAdd' ||
      event.code === 'NumpadSubtract' ||
      (event.shiftKey && ['+', '_', '=', '-'].includes(key))
    ) {
      markCameraManual();
      const zoomIn = key === 'PageUp' || event.code === 'NumpadAdd' || key === '+' || key === '=';
      zoomCameraAt(centerX, centerY, zoomIn ? 0.88 : 1.14);
      event.preventDefault();
      event.stopPropagation();
    }
  });
}

function updateCamera(dt) {
  handleReducedMotionChange();
  if (S.safeAreaTransition) {
    const tr = S.safeAreaTransition;
    tr.t = Math.min(1, tr.t + Math.max(0, dt) / tr.duration);
    // Cubic ease-out matches the CSS panel transition curve (0.3s).
    const inv = 1 - tr.t;
    const ease = 1 - inv * inv * inv;
    const cur = S.safeAreaCurrent || cloneSafeArea(tr.to);
    cur.left = lerp(tr.from.left, tr.to.left, ease);
    cur.top = lerp(tr.from.top, tr.to.top, ease);
    cur.right = lerp(tr.from.right, tr.to.right, ease);
    cur.bottom = lerp(tr.from.bottom, tr.to.bottom, ease);
    cur.width = Math.max(1, cur.right - cur.left);
    cur.height = Math.max(1, cur.bottom - cur.top);
    cur.canvasWidth = tr.to.canvasWidth;
    cur.canvasHeight = tr.to.canvasHeight;
    S.safeAreaCurrent = cur;
    if (tr.t >= 1) {
      S.safeAreaTransition = null;
      S.safeAreaCurrent = cloneSafeArea(tr.to);
    }
    applyCameraSafeAreaRect(S.safeAreaCurrent);
  }
  if (CAMERA.transition) {
    const tr = CAMERA.transition;
    tr.t = Math.min(1, tr.t + Math.max(0, dt) / tr.duration);
    const ease = tr.t * tr.t * (3 - 2 * tr.t);
    if (tr.carRelative) {
      CAMERA.headingLocked = true;
      CAMERA.localTheta = tr.from.localTheta + shortestAngle(tr.from.localTheta, tr.to.localTheta) * ease;
      CAMERA.phi = lerp(tr.from.phi, tr.to.phi, ease);
      const zoom = Math.exp(lerp(Math.log(tr.from.zoom), Math.log(tr.to.zoom), ease));
      CAMERA.zoom = zoom * (1 + Math.sin(Math.PI * ease) * tr.arc);
      CAMERA.localOffset.lerpVectors(tr.from.localOffset, tr.to.localOffset, ease);
      if (tr.t >= 1) {
        CAMERA.transition = null;
        CAMERA.localTheta = tr.to.localTheta;
        CAMERA.phi = tr.to.phi;
        CAMERA.zoom = tr.to.zoom;
        CAMERA.localOffset.copy(tr.to.localOffset);
        CAMERA.goalLocalTheta = tr.to.localTheta;
        CAMERA.goalPhi = tr.to.phi;
        CAMERA.goalZoom = tr.to.zoom;
        CAMERA.goalLocalOffset.copy(tr.to.localOffset);
      }
      applyCarAlignedWorldPose();
    } else {
      CAMERA.theta = tr.from.theta + shortestAngle(tr.from.theta, tr.to.theta) * ease;
      CAMERA.phi = lerp(tr.from.phi, tr.to.phi, ease);
      const zoom = Math.exp(lerp(Math.log(tr.from.zoom), Math.log(tr.to.zoom), ease));
      CAMERA.zoom = zoom * (1 + Math.sin(Math.PI * ease) * tr.arc);
      CAMERA.target.lerpVectors(tr.from.target, tr.to.target, ease);
      if (tr.t >= 1) {
        CAMERA.transition = null;
        CAMERA.theta = tr.to.theta;
        CAMERA.phi = tr.to.phi;
        CAMERA.zoom = tr.to.zoom;
        CAMERA.target.copy(tr.to.target);
        CAMERA.goalTheta = tr.to.theta;
        CAMERA.goalPhi = tr.to.phi;
        CAMERA.goalZoom = tr.to.zoom;
        CAMERA.goalTarget.copy(tr.to.target);
      }
    }
  } else if (isCarHeadingAligned()) {
    if (!CAMERA.headingLocked) {
      syncCameraLocalFromWorld();
      CAMERA.headingLocked = true;
    }
    if (autoRotate && !REDUCED_MOTION && !CAMERA.dragging) {
      CAMERA.goalLocalTheta += Math.max(0, dt) * 0.115;
    }
    const speed = (CAMERA.userMoved || CAMERA.dragging) ? 16 : 14;
    const k = 1 - Math.exp(-Math.max(0, dt) * speed);
    CAMERA.localTheta = CAMERA.localTheta + shortestAngle(CAMERA.localTheta, CAMERA.goalLocalTheta) * k;
    CAMERA.phi = lerp(CAMERA.phi, CAMERA.goalPhi, k);
    CAMERA.zoom = Math.exp(lerp(Math.log(CAMERA.zoom), Math.log(CAMERA.goalZoom), k));
    CAMERA.localOffset.lerp(CAMERA.goalLocalOffset, k);
    if (CAMERA.localOffset.distanceToSquared(CAMERA.goalLocalOffset) < 1e-10) {
      CAMERA.localOffset.copy(CAMERA.goalLocalOffset);
    }
    if (Math.abs(shortestAngle(CAMERA.localTheta, CAMERA.goalLocalTheta)) < 1e-5) CAMERA.localTheta = CAMERA.goalLocalTheta;
    if (Math.abs(CAMERA.phi - CAMERA.goalPhi) < 1e-5) CAMERA.phi = CAMERA.goalPhi;
    if (Math.abs(Math.log(CAMERA.zoom / CAMERA.goalZoom)) < 1e-5) CAMERA.zoom = CAMERA.goalZoom;
    applyCarAlignedWorldPose();
  } else {
    CAMERA.headingLocked = false;
    if (CAMERA.mode === 'followOrbit' || CAMERA.mode === 'chase') {
      if (CAMERA.mode === 'chase' && !CAMERA.dragging) {
        const desiredTheta = Math.PI - CAMERA.carYaw;
        const yawDt = Math.max(
          Math.max(0, dt),
          (typeof SIM !== 'undefined' && SIM && Number.isFinite(SIM.lastAdvance)) ? SIM.lastAdvance : 0
        );
        const deltaTheta = shortestAngle(CAMERA.goalTheta, desiredTheta);
        CAMERA.goalTheta += deltaTheta * (1 - Math.exp(-yawDt * 7.5));
      }
    }
    if (autoRotate && !REDUCED_MOTION && !CAMERA.dragging && CAMERA.mode !== 'chase') {
      CAMERA.goalTheta += Math.max(0, dt) * 0.115;
    }
    const speed = CAMERA.mode !== 'preset' ? 14 : (CAMERA.userMoved || CAMERA.dragging ? 16 : 7);
    const k = 1 - Math.exp(-Math.max(0, dt) * speed);
    CAMERA.theta = CAMERA.theta + shortestAngle(CAMERA.theta, CAMERA.goalTheta) * k;
    CAMERA.phi = lerp(CAMERA.phi, CAMERA.goalPhi, k);
    CAMERA.zoom = Math.exp(lerp(Math.log(CAMERA.zoom), Math.log(CAMERA.goalZoom), k));
    if (CAMERA.mode !== 'preset') {
      // Zero-lag velocity lock: attach directly to the current interpolated
      // carWorld and only damp the relative offset (transition/pan/zoom pivot).
      CAMERA.followOffset.lerp(CAMERA.followGoalOffset, k);
      if (CAMERA.followOffset.distanceToSquared(CAMERA.followGoalOffset) < 1e-10) {
        CAMERA.followOffset.copy(CAMERA.followGoalOffset);
      }
      CAMERA.goalTarget.copy(CAMERA.carWorld).add(CAMERA.followGoalOffset);
      CAMERA.target.copy(CAMERA.carWorld).add(CAMERA.followOffset);
    } else {
      CAMERA.target.lerp(CAMERA.goalTarget, k);
      if (CAMERA.target.distanceToSquared(CAMERA.goalTarget) < 1e-10) CAMERA.target.copy(CAMERA.goalTarget);
    }
    if (Math.abs(shortestAngle(CAMERA.theta, CAMERA.goalTheta)) < 1e-5) CAMERA.theta = CAMERA.goalTheta;
    if (Math.abs(CAMERA.phi - CAMERA.goalPhi) < 1e-5) CAMERA.phi = CAMERA.goalPhi;
    if (Math.abs(Math.log(CAMERA.zoom / CAMERA.goalZoom)) < 1e-5) CAMERA.zoom = CAMERA.goalZoom;
  }
  if (CAMERA.projection === 'orthographic') updateOrthoFrustum();
  applyCameraPose();
}

function resizeScene() {
  if (!S.renderer || !S.host) return;
  if (typeof UI !== 'undefined' && typeof UI.syncOscDockLayout === 'function') {
    UI.syncOscDockLayout({ skipSafeArea: true });
  }
  const width = Math.max(1, S.host.clientWidth);
  const height = Math.max(1, S.host.clientHeight);
  S.viewportSize.width = width;
  S.viewportSize.height = height;
  const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
  S.renderer.setPixelRatio(pixelRatio);
  S.renderer.setSize(width, height, true);
  applyCameraSafeArea({ immediate: true });
  if (typeof UI !== 'undefined' && UI && typeof UI.invalidateLabelSizes === 'function') {
    UI.invalidateLabelSizes();
  }
  // Keep an untouched axis view fitted when the viewport changes shape.
  if (S.initialized && CAMERA.preset && !CAMERA.userMoved && !CAMERA.transition) {
    const preset = CAMERA_PRESETS[CAMERA.preset];
    if (preset) {
      const fitted = presetZoom(preset);
      if (Math.abs(fitted - CAMERA.goalZoom) > 0.01) {
        CAMERA.goalZoom = fitted;
        if (CAMERA.projection === 'orthographic') {
          CAMERA.zoom = fitted;
          updateOrthoFrustum();
          applyCameraPose();
        }
      }
    }
  }
}

function cameraFramingProbe() {
  const empty = { left: 0, right: 0, top: 0, bottom: 0, samples: 0, safe: cameraSafeArea() };
  if (!S.carRoot || !S.camera || !S.scene) return empty;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let samples = 0;
  const point = new THREE.Vector3();
  const canvas = S.renderer.domElement;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  S.scene.updateMatrixWorld(true);
  S.carRoot.traverse((object) => {
    if (!object.isMesh || !object.geometry || !object.geometry.attributes.position) return;
    const positions = object.geometry.attributes.position;
    for (let i = 0; i < positions.count; i += 1) {
      point.fromBufferAttribute(positions, i).applyMatrix4(object.matrixWorld).project(S.camera);
      const x = (point.x * 0.5 + 0.5) * width;
      const y = (-point.y * 0.5 + 0.5) * height;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
      samples += 1;
    }
  });
  return { left: minX, right: maxX, top: minY, bottom: maxY, samples, safe: cameraSafeArea() };
}

const _projVec = new THREE.Vector3();

function projectWorld(world, out = { x: 0, y: 0, visible: false }) {
  if (!S.camera || !S.renderer) return out;
  _projVec.copy(world).project(S.camera);
  const width = S.viewportSize && S.viewportSize.width > 0 ? S.viewportSize.width : (S.renderer.domElement.clientWidth || 1280);
  const height = S.viewportSize && S.viewportSize.height > 0 ? S.viewportSize.height : (S.renderer.domElement.clientHeight || 720);
  out.x = (_projVec.x * 0.5 + 0.5) * width;
  out.y = (-_projVec.y * 0.5 + 0.5) * height;
  out.visible = _projVec.z > -1 && _projVec.z < 1 && out.x > -80 && out.x < width + 80 && out.y > -60 && out.y < height + 60;
  return out;
}

/* ------------------------------ scene bootstrap ------------------------------ */

function initScene() {
  if (S.initialized) return;
  S.teardownDone = false;
  S.host = document.getElementById('viewport');

  S.renderer = new THREE.WebGLRenderer({
    antialias: true,
    alpha: true,
    powerPreference: 'high-performance',
    preserveDrawingBuffer: true
  });
  S.renderer.setClearColor(0x000000, 0);
  S.renderer.outputEncoding = THREE.sRGBEncoding;
  S.renderer.toneMapping = THREE.ACESFilmicToneMapping;
  S.renderer.toneMappingExposure = 1.0;
  S.renderer.shadowMap.enabled = true;
  S.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  S.renderer.domElement.setAttribute('aria-label', '方程式赛车三维动态底盘台；方向键旋转，Shift 加方向键平移，Shift 加减键或 PageUp、PageDown 缩放');
  S.renderer.domElement.setAttribute('aria-keyshortcuts', 'ArrowLeft ArrowRight ArrowUp ArrowDown Shift+ArrowLeft Shift+ArrowRight Shift+ArrowUp Shift+ArrowDown + - PageUp PageDown');
  S.renderer.domElement.setAttribute('tabindex', '0');
  S.host.appendChild(S.renderer.domElement);

  S.scene = new THREE.Scene();
  S.scene.fog = new THREE.Fog(0x070b11, 17, 48);

  S.cameraPersp = new THREE.PerspectiveCamera(CAMERA_FOV, 1, 0.1, 120);
  S.cameraOrtho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 120);
  S.camera = S.cameraPersp;
  S.cameraPersp.position.set(8, 4, 5);

  createMaterials();
  setupEnvironment();
  setupLights();
  buildFloor();
  buildTiltRig();

  S.roadGroup = new THREE.Group();
  S.roadGroup.name = 'roadGroup';
  S.scene.add(S.roadGroup);

  S.carRoot = new THREE.Group();
  S.carRoot.name = 'carRoot';
  S.roadGroup.add(S.carRoot);

  S.bodyPivot = new THREE.Group();
  S.bodyPivot.name = 'bodyPivot';
  S.carRoot.add(S.bodyPivot);

  buildRoadPad();
  buildProvingGround();
  buildOverlay();
  initCameraControls();

  S.resizeObserver = new ResizeObserver(() => resizeScene());
  S.resizeObserver.observe(S.host);
  listenScene(window, 'resize', resizeScene);

  resizeScene();

  // Portrait screens need a wider, front-elevated framing to keep the full car
  // visible; desktop starts at the standard three-quarter view.
  if (PORTRAIT_QUERY.matches) setCameraPreset('portrait', true);
  else setCameraPreset('threeQuarter', true);
  S.portraitChange = (event) => {
    // A deliberate axis view is re-fitted to the new viewport; the default
    // view swaps between the desktop and portrait framing.
    if (CAMERA.preset && CAMERA.preset !== 'portrait' && CAMERA.preset !== 'threeQuarter') {
      setCameraPreset(CAMERA.preset);
    } else {
      setCameraPreset(event.matches ? 'portrait' : 'threeQuarter');
    }
  };
  if (PORTRAIT_QUERY.addEventListener) PORTRAIT_QUERY.addEventListener('change', S.portraitChange);
  else if (PORTRAIT_QUERY.addListener) PORTRAIT_QUERY.addListener(S.portraitChange);
  S.reducedMotionChange = handleReducedMotionChange;
  if (REDUCED_MOTION_QUERY) {
    if (REDUCED_MOTION_QUERY.addEventListener) REDUCED_MOTION_QUERY.addEventListener('change', S.reducedMotionChange);
    else if (REDUCED_MOTION_QUERY.addListener) REDUCED_MOTION_QUERY.addListener(S.reducedMotionChange);
  }

  updateCamera(0.016);
  S.initialized = true;
}

/* ------------------------------ teardown ------------------------------ */

function teardownScene() {
  if (S.teardownDone) return CAR.assets.lastTeardown;
  S.teardownDone = true;
  for (const entry of S.listeners.splice(0)) {
    entry.target.removeEventListener(entry.type, entry.handler, entry.options);
  }
  if (S.resizeObserver) {
    S.resizeObserver.disconnect();
    S.resizeObserver = null;
  }
  if (S.portraitChange) {
    if (PORTRAIT_QUERY.removeEventListener) PORTRAIT_QUERY.removeEventListener('change', S.portraitChange);
    else if (PORTRAIT_QUERY.removeListener) PORTRAIT_QUERY.removeListener(S.portraitChange);
    S.portraitChange = null;
  }
  if (S.reducedMotionChange) {
    if (REDUCED_MOTION_QUERY) {
      if (REDUCED_MOTION_QUERY.removeEventListener) REDUCED_MOTION_QUERY.removeEventListener('change', S.reducedMotionChange);
      else if (REDUCED_MOTION_QUERY.removeListener) REDUCED_MOTION_QUERY.removeListener(S.reducedMotionChange);
    }
    S.reducedMotionChange = null;
  }
  CAMERA.onChange = null;
  CAMERA.transition = null;
  CAMERA.dragging = null;
  CAMERA.pinch = null;
  CAMERA.pointers.clear();
  CAR.built = false;
  const rendererMemoryBefore = S.renderer && S.renderer.info
    ? {
        geometries: S.renderer.info.memory.geometries,
        textures: S.renderer.info.memory.textures,
        programs: S.renderer.info.programs ? S.renderer.info.programs.length : 0
      }
    : null;
  let rendererMemoryAfter = null;
  const groupStats = disposeGroupChildren(S.scene, { materials: true, textures: true, updateLastBuild: false });
  let sharedMaterialsDisposed = 0;
  let cachedMaterialsDisposed = 0;
  let sharedGeometriesDisposed = 0;
  let texturesDisposed = groupStats.textureDisposed;

  for (const key of Object.keys(CAR.shared)) {
    const geometry = CAR.shared[key];
    if (geometry && geometry.isBufferGeometry && disposeResourceOnce(geometry)) sharedGeometriesDisposed += 1;
  }
  for (const material of Object.values(MAT)) {
    if (material && disposeResourceOnce(material)) sharedMaterialsDisposed += 1;
  }
  for (const texture of Object.values(TEX)) {
    if (texture && disposeResourceOnce(texture)) texturesDisposed += 1;
  }
  for (const material of CAR.decalCache.values()) {
    if (!material) continue;
    texturesDisposed += disposeMaterialMaps(material);
    if (disposeResourceOnce(material)) cachedMaterialsDisposed += 1;
  }

  if (S.scene) S.scene.environment = null;
  if (S.envRT) {
    S.envRT.dispose();
    S.envRT = null;
  }
  if (S.keyLight && S.keyLight.shadow && S.keyLight.shadow.map) {
    S.keyLight.shadow.map.dispose();
    S.keyLight.shadow.map = null;
  }
  if (S.renderer) {
    S.renderer.dispose();
    if (S.renderer.info) {
      rendererMemoryAfter = {
        geometries: S.renderer.info.memory.geometries,
        textures: S.renderer.info.memory.textures,
        programs: S.renderer.info.programs ? S.renderer.info.programs.length : 0
      };
    }
    if (S.renderer.domElement && S.renderer.domElement.parentNode) {
      S.renderer.domElement.parentNode.removeChild(S.renderer.domElement);
    }
  }

  CAR.assets.totals.sharedMaterialDisposed += sharedMaterialsDisposed;
  CAR.assets.totals.cachedMaterialDisposed += cachedMaterialsDisposed;
  CAR.assets.totals.geometryDisposed += sharedGeometriesDisposed;
  CAR.assets.totals.textureDisposed += texturesDisposed;
  CAR.assets.lastTeardown = {
    instanceMaterialsDisposed: groupStats.materialDisposed,
    sceneMaterialsDisposed: groupStats.sceneMaterialsDisposed,
    sharedMaterialsDisposed,
    cachedMaterialsDisposed,
    geometriesDisposed: groupStats.geometryDisposed + sharedGeometriesDisposed,
    texturesDisposed,
    rendererMemoryBefore,
    rendererMemoryAfter,
    at: typeof performance !== 'undefined' ? performance.now() : Date.now()
  };

  CAR.shared = {};
  CAR.decalCache.clear();
  CAR.assets.instanceMaterials.clear();
  clearCarReferences();
  for (const key of Object.keys(MAT)) delete MAT[key];
  for (const key of Object.keys(TEX)) delete TEX[key];
  S.scene = null;
  S.renderer = null;
  S.camera = null;
  S.cameraPersp = null;
  S.cameraOrtho = null;
  S.roadGroup = null;
  S.carRoot = null;
  S.bodyPivot = null;
  S.loadOverlay = null;
  S.cgOverlay = null;
  S.cgMarker = null;
  S.cgHalo = null;
  S.cgLine = null;
  S.cgProjection = null;
  S.cgProjectionCross = null;
  S.aeroCopGroup = null;
  S.aeroCopMarker = null;
  S.aeroCopRing = null;
  S.aeroDownforceArrow = null;
  S.loadArrows = [];
  S.tireForceArrows = [];
  S.shakerPads = [];
  S.rigPedestalGroup = null;
  S.floorGroup = null;
  S.floor = null;
  S.pad = null;
  S.padTop = null;
  S.provingGroundGroup = null;
  S.pgTilePlane = null;
  S.labelAnchors = [];
  S.labels = {};
  S.keyLight = null;
  S.overheadLight = null;
  S.contactBlob = null;
  S.safeAreaCurrent = null;
  S.safeAreaTarget = null;
  S.safeAreaTransition = null;
  S.host = null;
  S.initialized = false;
  return CAR.assets.lastTeardown;
}

