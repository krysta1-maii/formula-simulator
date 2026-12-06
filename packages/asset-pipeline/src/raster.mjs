import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createCanvas, GlobalFonts, setTextRenderer } from '@napi-rs/canvas';

const PACKAGE_ROOT = fileURLToPath(new URL('../', import.meta.url));
const LEGACY_GEOMETRY_DIR = fileURLToPath(new URL('./legacy-geometry/', import.meta.url));
const SCENE_PATH = LEGACY_GEOMETRY_DIR + '10-scene.js';
const CAR_PATH = LEGACY_GEOMETRY_DIR + '20-car.js';

export const SCENE_SOURCES = Object.freeze([
  'createAsphaltTexture',
  'createCarbonTexture',
  'createCarbonBumpTexture',
  'createRubberTexture',
  'createRubberBumpTexture',
  'createBrakeRotorTexture',
  'createTyreSidewallTexture',
  'createTyreSidewallSubTexture',
  'createFloorTexture',
  'createFloorGlowTexture',
  'createShadowTexture',
  'createBaseGaugeTexture',
  'createMaterials#padPlate'
]);

export const CAR_SOURCES = Object.freeze([
  'createTorsionStripeTexture',
  'createVernierDialTexture',
  'textMaterialNumberNose',
  'textMaterialSidepod',
  'textMaterialRearWingFlap',
  'textMaterialFrontEndplate',
  'textMaterialRearEndplate',
  'textMaterialFinNumber',
  'textMaterialMarshalBadges',
  'createSteeringOledTexture',
  'createRadiatorCoreTexture'
]);

const SCENE_NAMES = Object.freeze({
  createAsphaltTexture: 'asphalt',
  createCarbonTexture: 'carbon',
  createCarbonBumpTexture: 'carbonBump',
  createRubberTexture: 'rubber',
  createRubberBumpTexture: 'rubberBump',
  createBrakeRotorTexture: 'brakeRotor',
  createTyreSidewallTexture: 'tyreSidewall',
  createTyreSidewallSubTexture: 'tyreSidewallSub',
  createFloorTexture: 'floor',
  createFloorGlowTexture: 'floorGlow',
  createShadowTexture: 'shadow',
  createBaseGaugeTexture: 'baseGauge',
  'createMaterials#padPlate': 'padPlate'
});

export const CARBON_TEXTURE_SIZE = 512;

const SUPERSAMPLE_2X_SOURCES = new Set([
  'createBrakeRotorTexture',
  'createVernierDialTexture',
  'createTorsionStripeTexture',
  'createSteeringOledTexture',
  'createRadiatorCoreTexture',
]);

const CAR_NAMES = Object.freeze({
  createTorsionStripeTexture: 'torsionStripe',
  createVernierDialTexture: 'vernierDial',
  createSteeringOledTexture: 'steeringOled',
  createRadiatorCoreTexture: 'radiatorCore'
});

const TEXT_NAMES = Object.freeze({
  textMaterialNumberNose: 'number-nose-26',
  textMaterialSidepod: 'sidepod-26',
  textMaterialRearWingFlap: 'rear-wing-flap-26',
  textMaterialFrontEndplate: 'fw-ep-26',
  textMaterialRearEndplate: 'rw-ep-26',
  textMaterialFinNumber: 'fin-number-26',
  textMaterialMarshalBadges: 'marshal-badges-26'
});

const FONT_SOURCES = Object.freeze([
  ['DejaVuSans.ttf', ['FSDejaVuSans', 'Arial Narrow', 'Helvetica Neue', 'Arial', 'sans-serif', 'ui-sans-serif']],
  ['DejaVuSansMono.ttf', ['FSDejaVuSansMono', 'ui-monospace', 'SF Mono', 'SFMono-Regular', 'monospace']]
]);

let fontsReady = false;
function registerFixedFonts() {
  if (fontsReady) return;
  setTextRenderer('portable');
  for (const [file, aliases] of FONT_SOURCES) {
    for (const alias of aliases) {
      const key = GlobalFonts.registerFromPath(PACKAGE_ROOT + 'fonts/' + file, alias);
      if (!key) throw new Error('Unable to register fixed font ' + file + ' as ' + alias);
    }
  }
  // No source family is allowed to resolve through the host font table.
  for (const [, aliases] of FONT_SOURCES) {
    for (const alias of aliases) {
      if (!GlobalFonts.families.some((entry) => entry.family === alias)) {
        throw new Error('Fixed font alias was not registered: ' + alias);
      }
    }
  }
  fontsReady = true;
}

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'case', 'throw', 'typeof', 'void', 'delete',
  'in', 'instanceof', 'new', 'of', 'yield', 'await', 'else', 'do'
]);

const IDENT_START = /[A-Za-z_$]/;
const IDENT_PART = /[A-Za-z0-9_$]/;
const DIGIT = /[0-9]/;

/**
 * Extract a top-level function declaration by name while respecting strings,
 * comments, regex literals (including character classes), and template literals
 * with arbitrary nested `${...}` expressions.
 */
export function extractFunction(source, name) {
  const match = new RegExp('(?:^|\\n)function\\s+' + name + '\\s*\\(').exec(source);
  if (!match) throw new Error('Source function not found: ' + name);
  const start = match.index + (source[match.index] === '\n' ? 1 : 0);
  const bodyStart = source.indexOf('{', match.index + match[0].length);
  if (bodyStart < 0) throw new Error('Source function has no body: ' + name);

  let depth = 0;
  let state = 'code'; // 'code' | 'lineComment' | 'blockComment' | 'single' | 'double' | 'template' | 'regex'
  let escaped = false;
  let regexCharClass = false;
  let canStartRegex = true;
  // Stack of brace depths for nested template literal `${...}` interpolations.
  const templateBraceStack = [];

  for (let i = bodyStart; i < source.length; i += 1) {
    const c = source[i];
    const next = source[i + 1];

    if (state === 'lineComment') {
      if (c === '\n') state = 'code';
      continue;
    }
    if (state === 'blockComment') {
      if (c === '*' && next === '/') {
        state = 'code';
        i += 1;
      }
      continue;
    }
    if (state === 'single' || state === 'double') {
      if (escaped) { escaped = false; continue; }
      if (c === '\\') { escaped = true; continue; }
      if ((state === 'single' && c === "'") || (state === 'double' && c === '"')) {
        state = 'code';
        canStartRegex = false;
      }
      continue;
    }
    if (state === 'regex') {
      if (escaped) { escaped = false; continue; }
      if (c === '\\') { escaped = true; continue; }
      if (c === '[') { regexCharClass = true; continue; }
      if (c === ']' && regexCharClass) { regexCharClass = false; continue; }
      if (c === '/' && !regexCharClass) {
        state = 'code';
        canStartRegex = false;
        while (i + 1 < source.length && /[A-Za-z]/.test(source[i + 1])) i += 1;
      }
      continue;
    }
    if (state === 'template') {
      if (escaped) { escaped = false; continue; }
      if (c === '\\') { escaped = true; continue; }
      if (c === '`') {
        state = 'code';
        canStartRegex = false;
        continue;
      }
      if (c === '$' && next === '{') {
        templateBraceStack.push(0);
        state = 'code';
        canStartRegex = true;
        i += 1;
      }
      continue;
    }

    // state === 'code'
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') continue;
    if (c === '/' && next === '/') { state = 'lineComment'; i += 1; continue; }
    if (c === '/' && next === '*') { state = 'blockComment'; i += 1; continue; }
    if (c === '/' && canStartRegex) {
      state = 'regex';
      regexCharClass = false;
      escaped = false;
      continue;
    }
    if (c === "'") { state = 'single'; escaped = false; continue; }
    if (c === '"') { state = 'double'; escaped = false; continue; }
    if (c === '`') { state = 'template'; escaped = false; continue; }

    if (c === '{') {
      if (templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1] += 1;
      } else {
        depth += 1;
      }
      canStartRegex = true;
      continue;
    }
    if (c === '}') {
      if (templateBraceStack.length > 0) {
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop();
          state = 'template';
          escaped = false;
          continue;
        }
        templateBraceStack[templateBraceStack.length - 1] -= 1;
        canStartRegex = true;
        continue;
      }
      depth -= 1;
      canStartRegex = true;
      if (depth === 0) return source.slice(start, i + 1);
      continue;
    }

    if (IDENT_START.test(c)) {
      let end = i + 1;
      while (end < source.length && IDENT_PART.test(source[end])) end += 1;
      const word = source.slice(i, end);
      canStartRegex = REGEX_PREFIX_KEYWORDS.has(word);
      i = end - 1;
      continue;
    }
    if (DIGIT.test(c)) {
      let end = i + 1;
      while (end < source.length && /[0-9a-fA-FxXoObBn._eE]/.test(source[end])) end += 1;
      canStartRegex = false;
      i = end - 1;
      continue;
    }
    if (c === ')' || c === ']') {
      canStartRegex = false;
      continue;
    }
    canStartRegex = true;
  }
  throw new Error('Unterminated source function: ' + name);
}

function makeCpuCanvas(width, height, scale = 1) {
  const canvas = createCanvas(width * scale, height * scale);
  const getContext = canvas.getContext.bind(canvas);
  canvas.getContext = (type, options) => {
    const context = getContext(type, options);
    if (type === '2d') {
      context.lang = 'en';
      if (scale !== 1 && !context.__fs01Scaled) {
        context.scale(scale, scale);
        context.__fs01Scaled = true;
      }
    }
    return context;
  };
  return canvas;
}

function makeScaledCanvasFactory(scale) {
  return (width, height) => makeCpuCanvas(width, height, scale);
}

const FORBIDDEN_DOCUMENT = Object.freeze({
  createElement: () => {
    throw new Error('DOM canvas is forbidden in the CPU baker');
  }
});

function cpuCanvasTexture(canvas, { srgb = true, repeat = null } = {}) {
  const wrap = repeat ? 'repeat' : 'clamp-to-edge';
  return {
    canvas,
    srgb,
    repeat,
    wrapS: wrap,
    wrapT: wrap,
    userData: {}
  };
}

// Vertical inset (px) applied to sidepod-26 so the trailing 176px '26' glyph
// rendered with portable DejaVuSans.ttf has symmetric >=16 px top/bottom margin
// and never clips against minY = 0.
const SIDEPOD_VERTICAL_INSET_PX = 22;

function makeTextMaterialForBake(key, width, height, draw) {
  const canvas = makeCpuCanvas(width, height);
  const context = canvas.getContext('2d');
  context.clearRect(0, 0, width, height);
  if (key.startsWith('sidepod-26')) {
    context.save();
    context.translate(0, SIDEPOD_VERTICAL_INSET_PX);
    draw(context, width, height);
    context.restore();
  } else {
    draw(context, width, height);
  }
  const texture = cpuCanvasTexture(canvas);
  texture.userData.decalKey = key;
  return texture;
}

function createSceneContext(scale = 1) {
  const source = readFileSync(SCENE_PATH, 'utf8');
  const names = ['mulberry32', 'roundRect', 'drawCurvedRingText', ...SCENE_SOURCES.filter((name) => !name.includes('#'))];
  const declarations = names.map((name) => extractFunction(source, name)).join('\n');
  const context = vm.createContext({
    Math,
    THREE: { RepeatWrapping: 'repeat', ClampToEdgeWrapping: 'clamp-to-edge' },
    DEG: Math.PI / 180,
    document: FORBIDDEN_DOCUMENT,
    makeCanvas: scale === 1 ? makeCpuCanvas : makeScaledCanvasFactory(scale),
    canvasTexture: cpuCanvasTexture
  }, { name: 'fs01-scene-cpu-raster' });
  new vm.Script(declarations, { filename: SCENE_PATH }).runInContext(context);
  return context;
}

function createCarContext(scale = 1) {
  const source = readFileSync(CAR_PATH, 'utf8');
  const declarations = CAR_SOURCES.map((name) => extractFunction(source, name)).join('\n');
  const context = vm.createContext({
    Math,
    TAU: Math.PI * 2,
    THREE: { RepeatWrapping: 'repeat', ClampToEdgeWrapping: 'clamp-to-edge' },
    document: FORBIDDEN_DOCUMENT,
    makeCanvas: scale === 1 ? makeCpuCanvas : makeScaledCanvasFactory(scale),
    canvasTexture: cpuCanvasTexture,
    makeTextMaterial: makeTextMaterialForBake
  }, { name: 'fs01-car-cpu-raster' });
  new vm.Script(declarations, { filename: CAR_PATH }).runInContext(context);
  return context;
}

function textureToRaster(texture, source) {
  if (!texture || !texture.canvas) throw new Error('Source returned no canvas texture: ' + source);
  const { canvas } = texture;
  const width = canvas.width;
  const height = canvas.height;
  const context = canvas.getContext('2d');
  const pixels = context.getImageData(0, 0, width, height);
  const data = new Uint8Array(pixels.data.buffer.slice(0));
  let alpha = false;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) { alpha = true; break; }
  }
  return {
    data,
    width,
    height,
    srgb: texture.srgb !== false,
    repeat: texture.repeat ? [...texture.repeat] : null,
    wrapS: texture.wrapS,
    wrapT: texture.wrapT,
    alpha,
    source
  };
}

function extractPadPlateSnippet(materialsSource) {
  const startMatch = /\bconst\s+plateCanvas\s*=\s*makeCanvas\s*\([^)]*\)\s*;/.exec(materialsSource);
  if (!startMatch) throw new Error('createMaterials padPlate canvas allocation not found');
  const tail = materialsSource.slice(startMatch.index);
  const endMatch = /\bTEX\.padPlate\s*=\s*canvasTexture\s*\(\s*plateCanvas\s*\)\s*;/.exec(tail);
  if (!endMatch) throw new Error('createMaterials padPlate assignment not found');
  return tail.slice(0, endMatch.index + endMatch[0].length);
}

function rasterizePadPlate() {
  const source = readFileSync(SCENE_PATH, 'utf8');
  const materials = extractFunction(source, 'createMaterials');
  const snippet = extractPadPlateSnippet(materials);
  const context = vm.createContext({
    TEX: {},
    document: FORBIDDEN_DOCUMENT,
    makeCanvas: makeCpuCanvas,
    canvasTexture: cpuCanvasTexture
  }, { name: 'fs01-padplate-cpu-raster' });
  new vm.Script(snippet, { filename: SCENE_PATH + '#padPlate' }).runInContext(context);
  return textureToRaster(context.TEX.padPlate, 'packages/asset-pipeline/src/legacy-geometry/10-scene.js#createMaterials.padPlate');
}

export function rasterizeSceneTexture(functionName, context = null) {
  if (!SCENE_SOURCES.includes(functionName)) throw new Error('Unknown scene source: ' + functionName);
  registerFixedFonts();
  if (functionName === 'createMaterials#padPlate') return rasterizePadPlate();
  if (functionName === 'createCarbonTexture') return createCarbonAlbedoRaster(CARBON_TEXTURE_SIZE);
  if (functionName === 'createCarbonBumpTexture') return createCarbonBumpRaster(CARBON_TEXTURE_SIZE);
  const scale = SUPERSAMPLE_2X_SOURCES.has(functionName) ? 2 : 1;
  const activeContext = scale === 1 ? (context ?? createSceneContext(1)) : createSceneContext(scale);
  return textureToRaster(activeContext[functionName](), 'packages/asset-pipeline/src/legacy-geometry/10-scene.js#' + functionName);
}

export function rasterizeCarTexture(functionName, side = 'left', context = null) {
  if (!CAR_SOURCES.includes(functionName)) throw new Error('Unknown car source: ' + functionName);
  registerFixedFonts();
  const scale = SUPERSAMPLE_2X_SOURCES.has(functionName) ? 2 : 1;
  const activeContext = scale === 1 ? (context ?? createCarContext(1)) : createCarContext(scale);
  const suffix = functionName === 'textMaterialSidepod' ? '(' + side + ')' : '';
  return textureToRaster(activeContext[functionName](side), 'packages/asset-pipeline/src/legacy-geometry/20-car.js#' + functionName + suffix);
}

export function rasterizeOriginalSources() {
  registerFixedFonts();
  const sceneContext = createSceneContext();
  const carContext = createCarContext();
  const scene = {};
  const car = {};
  const decals = {};
  for (const functionName of SCENE_SOURCES) {
    scene[SCENE_NAMES[functionName]] = rasterizeSceneTexture(functionName, sceneContext);
  }
  for (const functionName of Object.keys(CAR_NAMES)) {
    car[CAR_NAMES[functionName]] = rasterizeCarTexture(functionName, 'left', carContext);
  }
  decals.padPlate = scene.padPlate;
  for (const functionName of Object.keys(TEXT_NAMES)) {
    const base = TEXT_NAMES[functionName];
    if (functionName === 'textMaterialSidepod') {
      // Left and right sidepod decals are byte-identical in 20-car.js and share one atlas region.
      const left = rasterizeCarTexture(functionName, 'left', carContext);
      decals[base] = { ...left, source: 'packages/asset-pipeline/src/legacy-geometry/20-car.js#textMaterialSidepod' };
    } else {
      decals[base] = rasterizeCarTexture(functionName, 'left', carContext);
    }
  }
  return { scene, car, decals };
}

export const ATLAS_WIDTH = 1024;
export const ATLAS_HEIGHT = 2048;
export const ATLAS_GUTTER_PX = 16;
export const ATLAS_MAX_SAFE_MIP_LEVEL = 4;

// Canonical 4x4-aligned decal atlas layout (8 unique regions, merged sidepod-26).
// Every region has >= 16 px transparent outer border gutter and >= 32 px inter-region
// transparent gap, preserving exact source aspect ratios.
export const ATLAS_LAYOUT = Object.freeze([
  Object.freeze(['number-nose-26', 16, 16, 480, 480]),
  Object.freeze(['rw-ep-26', 528, 16, 480, 480]),
  Object.freeze(['sidepod-26', 32, 528, 960, 240]),
  Object.freeze(['rear-wing-flap-26', 32, 800, 960, 240]),
  Object.freeze(['fw-ep-26', 16, 1072, 480, 240]),
  Object.freeze(['fin-number-26', 528, 1072, 480, 360]),
  Object.freeze(['marshal-badges-26', 32, 1472, 512, 192]),
  Object.freeze(['padPlate', 32, 1696, 512, 96])
]);

function makeRegionSpec([name, x, y, width, height]) {
  return Object.freeze({
    name,
    x,
    y,
    width,
    height,
    gutterPx: ATLAS_GUTTER_PX,
    uvTopLeft: Object.freeze([x / ATLAS_WIDTH, y / ATLAS_HEIGHT]),
    uvSize: Object.freeze([width / ATLAS_WIDTH, height / ATLAS_HEIGHT]),
    uvClamp: Object.freeze([
      (x + 0.5) / ATLAS_WIDTH,
      (y + 0.5) / ATLAS_HEIGHT,
      (x + width - 0.5) / ATLAS_WIDTH,
      (y + height - 0.5) / ATLAS_HEIGHT
    ]),
    maxSafeMipLevel: ATLAS_MAX_SAFE_MIP_LEVEL,
    uvTransform: 'uv*uvSize+uvTopLeft'
  });
}

export const ATLAS_REGIONS = Object.freeze(
  Object.fromEntries(ATLAS_LAYOUT.map((entry) => [entry[0], makeRegionSpec(entry)]))
);

export function getAtlasBinding(regionName) {
  const spec = ATLAS_REGIONS[regionName];
  if (!spec) throw new Error('Unknown decal atlas region: ' + regionName);
  return {
    texture: 'textures/decalAtlas.ktx2',
    region: spec.name,
    uvTopLeft: [...spec.uvTopLeft],
    uvSize: [...spec.uvSize],
    uvClamp: [...spec.uvClamp],
    gutterPx: spec.gutterPx,
    maxSafeMipLevel: spec.maxSafeMipLevel,
    sRGB: true,
    texelOrigin: 'top-left',
    flipY: false,
    uvTransform: spec.uvTransform
  };
}

export function makeDecalAtlas(decals) {
  registerFixedFonts();
  const width = ATLAS_WIDTH;
  const height = ATLAS_HEIGHT;
  const canvas = makeCpuCanvas(width, height);
  const context = canvas.getContext('2d');
  context.clearRect(0, 0, width, height);
  const regions = [];
  for (const [name, x, y, regionWidth, regionHeight] of ATLAS_LAYOUT) {
    const raster = decals[name];
    if (!raster) throw new Error('Missing decal raster: ' + name);
    const expectedAspect = raster.width / raster.height;
    const targetAspect = regionWidth / regionHeight;
    if (Math.abs(expectedAspect - targetAspect) > 1e-6) {
      throw new Error('Aspect ratio mismatch for ' + name + ': ' + raster.width + 'x' + raster.height + ' -> ' + regionWidth + 'x' + regionHeight);
    }
    if (raster.width === regionWidth && raster.height === regionHeight) {
      const image = context.createImageData(raster.width, raster.height);
      image.data.set(raster.data);
      context.putImageData(image, x, y);
    } else {
      const srcCanvas = makeCpuCanvas(raster.width, raster.height);
      const srcCtx = srcCanvas.getContext('2d');
      const image = srcCtx.createImageData(raster.width, raster.height);
      image.data.set(raster.data);
      srcCtx.putImageData(image, 0, 0);
      context.save();
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = 'high';
      context.drawImage(srcCanvas, 0, 0, raster.width, raster.height, x, y, regionWidth, regionHeight);
      context.restore();
    }
    const spec = ATLAS_REGIONS[name];
    regions.push({
      name,
      source: raster.source,
      x,
      y,
      width: regionWidth,
      height: regionHeight,
      sourceWidth: raster.width,
      sourceHeight: raster.height,
      gutterPx: spec.gutterPx,
      uvTopLeft: [...spec.uvTopLeft],
      uvSize: [...spec.uvSize],
      uvClamp: [...spec.uvClamp],
      maxSafeMipLevel: spec.maxSafeMipLevel,
      uvTransform: spec.uvTransform
    });
  }
  return {
    ...textureToRaster(cpuCanvasTexture(canvas), 'packages/asset-pipeline/src/legacy-geometry/20-car.js#seven-textMaterial-functions-plus-padPlate'),
    gutterPx: ATLAS_GUTTER_PX,
    maxSafeMipLevel: ATLAS_MAX_SAFE_MIP_LEVEL,
    regions
  };
}

// Unified single-frequency 2x2 diagonal twill weave (4 complete 4x4 motifs per tile; cell = size / 16)
// matching createCarbonTexture / createCarbonBumpTexture in src/js/10-scene.js at native high resolution.
function carbonWeaveSample(x, y, size) {
  const xx = ((x % size) + size) % size;
  const yy = ((y % size) + size) % size;
  const cell = size / 16;
  const ix = (xx / cell) | 0;
  const iy = (yy / cell) | 0;
  const lx = (xx % cell) / cell;
  const ly = (yy % cell) / cell;
  const phase = (ix - iy) & 3;
  const isHoriz = phase < 2;
  const uSpan = isHoriz ? (phase + lx) * 0.5 : ((3 - phase) + ly) * 0.5;
  const vAcross = isHoriz ? ly : lx;
  const arch = Math.sin(uSpan * Math.PI);
  const across = Math.sin(vAcross * Math.PI);
  const crownAcross = Math.pow(Math.max(0, across), 0.45);
  const crownSpan = 0.28 + 0.72 * Math.pow(Math.max(0, arch), 0.58);
  const micro = 0.96 + 0.04 * Math.sin(vAcross * Math.PI * 8.0);
  const height = Math.min(1, Math.max(0, crownAcross * crownSpan * micro));
  return { height, isHoriz, uSpan, vAcross, arch, across };
}

function createCarbonAlbedoRaster(size = CARBON_TEXTURE_SIZE) {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const sample = carbonWeaveSample(x, y, size);
      const crownAcross = Math.pow(Math.max(0, sample.across), 0.38);
      const crownSpan = 0.34 + 0.66 * Math.pow(Math.max(0, sample.arch), 0.52);
      const filaments = 0.95 + 0.05 * Math.sin(sample.vAcross * Math.PI * 8.0);
      const orient = sample.isHoriz ? 0.68 : 0.98;
      const sheen = 0.88 + 0.12 * Math.cos((sample.uSpan - 0.36) * Math.PI);
      const shade = Math.min(1, Math.max(0, crownAcross * crownSpan * filaments * orient * sheen));
      const idx = (y * size + x) * 4;
      data[idx] = Math.round(74 + shade * 134);
      data[idx + 1] = Math.round(82 + shade * 138);
      data[idx + 2] = Math.round(94 + shade * 142);
      data[idx + 3] = 255;
    }
  }
  return {
    data,
    width: size,
    height: size,
    srgb: true,
    repeat: [18, 18],
    wrapS: 'repeat',
    wrapT: 'repeat',
    alpha: false,
    source: 'packages/asset-pipeline/src/legacy-geometry/10-scene.js#createCarbonTexture',
  };
}

function createCarbonBumpRaster(size = CARBON_TEXTURE_SIZE) {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const h = Math.round(24 + carbonWeaveSample(x, y, size).height * 218);
      const idx = (y * size + x) * 4;
      data[idx] = h;
      data[idx + 1] = h;
      data[idx + 2] = h;
      data[idx + 3] = 255;
    }
  }
  return {
    data,
    width: size,
    height: size,
    srgb: false,
    repeat: [18, 18],
    wrapS: 'repeat',
    wrapT: 'repeat',
    alpha: false,
    source: 'packages/asset-pipeline/src/legacy-geometry/10-scene.js#createCarbonBumpTexture',
  };
}

export function createCarbonPBRMaps(size = CARBON_TEXTURE_SIZE) {
  if (size !== CARBON_TEXTURE_SIZE) {
    throw new Error(`The fixed carbon bake requires size=${CARBON_TEXTURE_SIZE}`);
  }
  const normal = new Uint8Array(size * size * 4);
  const packed = new Uint8Array(size * size * 4);
  const slopeGain = 3.2;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const sample = carbonWeaveSample(x, y, size);
      const dx = (carbonWeaveSample(x + 1, y, size).height - carbonWeaveSample(x - 1, y, size).height) * slopeGain;
      const dy = (carbonWeaveSample(x, y + 1, size).height - carbonWeaveSample(x, y - 1, size).height) * slopeGain;
      const invLength = 1 / Math.hypot(dx, dy, 1);
      // glTF 2.0 §3.9.3.1 OpenGL tangent-space normal convention (+Y = up in top-down canvas coords).
      const nx = -dx * invLength;
      const ny = dy * invLength;
      const nz = invLength;

      // Three.js / glTF-compatible PBR channel packing:
      // R = scalar anisotropy strength, G = roughness (native roughnessMap), B = metallic (native metalnessMap ~0.08).
      const anisotropy = Math.max(0.55, Math.min(0.95, (sample.isHoriz ? 0.62 : 0.76) + sample.height * 0.18));
      const roughness = Math.max(0.20, Math.min(0.58, 0.48 - sample.height * 0.24 + (sample.isHoriz ? 0.03 : 0)));
      const metallic = Math.max(0.06, Math.min(0.10, 0.06 + sample.height * 0.04));

      const i = (y * size + x) * 4;
      normal[i] = Math.round((nx * 0.5 + 0.5) * 255);
      normal[i + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      normal[i + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      normal[i + 3] = 255;

      packed[i] = Math.round(anisotropy * 255);
      packed[i + 1] = Math.round(roughness * 255);
      packed[i + 2] = Math.round(metallic * 255);
      packed[i + 3] = 255;
    }
  }
  const common = { width: size, height: size, srgb: false, repeat: [18, 18], wrapS: 'repeat', wrapT: 'repeat', alpha: false };
  return {
    carbonNormal: {
      ...common,
      data: normal,
      source: 'packages/asset-pipeline/src/raster.mjs#createCarbonPBRMaps.normal',
      normalYConvention: 'opengl',
      channels: { r: 'normalX', g: 'normalY', b: 'normalZ', a: 'unused' }
    },
    carbonPbr: {
      ...common,
      data: packed,
      source: 'packages/asset-pipeline/src/raster.mjs#createCarbonPBRMaps.packed',
      pbrEncoding: 'gltf-roughness-g-metallic-b-anisotropy-r',
      valueSpace: 'absolute',
      channels: { r: 'anisotropy', g: 'roughness', b: 'metallic', a: 'unused' }
    }
  };
}
