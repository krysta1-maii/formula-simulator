import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createCanvas, GlobalFonts, setTextRenderer } from '@napi-rs/canvas';

const PACKAGE_ROOT = fileURLToPath(new URL('../', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SCENE_PATH = REPO_ROOT + 'src/js/10-scene.js';
const CAR_PATH = REPO_ROOT + 'src/js/20-car.js';

export const SCENE_SOURCES = Object.freeze([
  'createAsphaltTexture',
  'createProvingGroundTexture',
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
  createProvingGroundTexture: 'provingGround',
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

function extractFunction(source, name) {
  const match = new RegExp('(?:^|\\n)function\\s+' + name + '\\s*\\(').exec(source);
  if (!match) throw new Error('Source function not found: ' + name);
  const start = match.index + (source[match.index] === '\n' ? 1 : 0);
  const bodyStart = source.indexOf('{', match.index + match[0].length);
  if (bodyStart < 0) throw new Error('Source function has no body: ' + name);
  let depth = 0;
  let state = 'code';
  let escaped = false;
  for (let i = bodyStart; i < source.length; i += 1) {
    const c = source[i];
    const next = source[i + 1];
    if (state === 'lineComment') {
      if (c === '\n') state = 'code';
      continue;
    }
    if (state === 'blockComment') {
      if (c === '*' && next === '/') { state = 'code'; i += 1; }
      continue;
    }
    if (state !== 'code') {
      if (escaped) { escaped = false; continue; }
      if (c === '\\') { escaped = true; continue; }
      const quote = state === 'single' ? "'" : state === 'double' ? '"' : '\`';
      if (c === quote) state = 'code';
      continue;
    }
    if (c === '/' && next === '/') { state = 'lineComment'; i += 1; continue; }
    if (c === '/' && next === '*') { state = 'blockComment'; i += 1; continue; }
    if (c === "'") { state = 'single'; continue; }
    if (c === '"') { state = 'double'; continue; }
    if (c === '\`') { state = 'template'; continue; }
    if (c === '{') depth += 1;
    if (c === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error('Unterminated source function: ' + name);
}

function makeCpuCanvas(width, height) {
  const canvas = createCanvas(width, height);
  const getContext = canvas.getContext.bind(canvas);
  canvas.getContext = (type, options) => {
    const context = getContext(type, options);
    if (type === '2d') context.lang = 'en';
    return context;
  };
  return canvas;
}

function cpuCanvasTexture(canvas, { srgb = true, repeat = null } = {}) {
  return {
    canvas,
    srgb,
    repeat,
    wrapS: 'clamp-to-edge',
    wrapT: 'clamp-to-edge',
    userData: {}
  };
}

function makeTextMaterialForBake(key, width, height, draw) {
  const canvas = makeCpuCanvas(width, height);
  const context = canvas.getContext('2d');
  context.clearRect(0, 0, width, height);
  draw(context, width, height);
  const texture = cpuCanvasTexture(canvas);
  texture.userData.decalKey = key;
  return texture;
}

function createSceneContext() {
  const source = readFileSync(SCENE_PATH, 'utf8');
  const names = ['mulberry32', 'roundRect', 'drawCurvedRingText', ...SCENE_SOURCES.filter((name) => !name.includes('#'))];
  const declarations = names.map((name) => extractFunction(source, name)).join('\n');
  const context = vm.createContext({
    Math,
    THREE: { RepeatWrapping: 'repeat', ClampToEdgeWrapping: 'clamp-to-edge' },
    DEG: Math.PI / 180,
    document: { createElement: () => { throw new Error('DOM canvas is forbidden in the CPU baker'); } },
    makeCanvas: makeCpuCanvas,
    canvasTexture: cpuCanvasTexture
  }, { name: 'fs01-scene-cpu-raster' });
  new vm.Script(declarations, { filename: SCENE_PATH }).runInContext(context);
  return context;
}

function createCarContext() {
  const source = readFileSync(CAR_PATH, 'utf8');
  const declarations = CAR_SOURCES.map((name) => extractFunction(source, name)).join('\n');
  const context = vm.createContext({
    Math,
    TAU: Math.PI * 2,
    THREE: { RepeatWrapping: 'repeat', ClampToEdgeWrapping: 'clamp-to-edge' },
    document: {},
    makeCanvas: makeCpuCanvas,
    canvasTexture: cpuCanvasTexture,
    makeTextMaterial: makeTextMaterialForBake
  }, { name: 'fs01-car-cpu-raster' });
  new vm.Script(declarations, { filename: CAR_PATH }).runInContext(context);
  return context;
}

let sceneContext;
let carContext;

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

function rasterizePadPlate() {
  const source = readFileSync(SCENE_PATH, 'utf8');
  const materials = extractFunction(source, 'createMaterials');
  const start = materials.indexOf('  const plateCanvas = makeCanvas(512, 96);');
  const endMarker = '  TEX.padPlate = canvasTexture(plateCanvas);';
  const end = materials.indexOf(endMarker, start);
  if (start < 0 || end < 0) throw new Error('createMaterials padPlate drawing path not found');
  const snippet = materials.slice(start, end + endMarker.length);
  const context = vm.createContext({
    TEX: {},
    makeCanvas: makeCpuCanvas,
    canvasTexture: cpuCanvasTexture
  }, { name: 'fs01-padplate-cpu-raster' });
  new vm.Script(snippet, { filename: SCENE_PATH + '#padPlate' }).runInContext(context);
  return textureToRaster(context.TEX.padPlate, 'src/js/10-scene.js#createMaterials.padPlate');
}

export function rasterizeSceneTexture(functionName) {
  if (!SCENE_SOURCES.includes(functionName)) throw new Error('Unknown scene source: ' + functionName);
  registerFixedFonts();
  if (functionName === 'createMaterials#padPlate') return rasterizePadPlate();
  sceneContext ??= createSceneContext();
  return textureToRaster(sceneContext[functionName](), 'src/js/10-scene.js#' + functionName);
}

export function rasterizeCarTexture(functionName, side = 'left') {
  if (!CAR_SOURCES.includes(functionName)) throw new Error('Unknown car source: ' + functionName);
  registerFixedFonts();
  carContext ??= createCarContext();
  const suffix = functionName === 'textMaterialSidepod' ? '(' + side + ')' : '';
  return textureToRaster(carContext[functionName](side), 'src/js/20-car.js#' + functionName + suffix);
}

export function rasterizeOriginalSources() {
  const scene = {};
  const car = {};
  const decals = {};
  for (const functionName of SCENE_SOURCES) scene[SCENE_NAMES[functionName]] = rasterizeSceneTexture(functionName);
  for (const functionName of Object.keys(CAR_NAMES)) car[CAR_NAMES[functionName]] = rasterizeCarTexture(functionName);
  decals.padPlate = scene.padPlate;
  for (const functionName of Object.keys(TEXT_NAMES)) {
    const base = TEXT_NAMES[functionName];
    if (functionName === 'textMaterialSidepod') {
      decals[base + '-left'] = rasterizeCarTexture(functionName, 'left');
      decals[base + '-right'] = rasterizeCarTexture(functionName, 'right');
    } else {
      decals[base] = rasterizeCarTexture(functionName);
    }
  }
  return { scene, car, decals };
}

// Shelf layout is fixed in source coordinates. The duplicate sidepod regions are
// intentional: the runtime creates separate left/right cached materials.
const ATLAS_LAYOUT = Object.freeze([
  ['number-nose-26', 0, 0, 512, 512],
  ['rw-ep-26', 512, 0, 512, 512],
  ['sidepod-26-left', 0, 512, 1024, 256],
  ['sidepod-26-right', 0, 768, 1024, 256],
  ['rear-wing-flap-26', 0, 1024, 1024, 256],
  ['fw-ep-26', 0, 1280, 512, 256],
  ['fin-number-26', 512, 1280, 512, 384],
  ['marshal-badges-26', 0, 1664, 512, 192],
  ['padPlate', 512, 1664, 512, 96]
]);

export function makeDecalAtlas(decals) {
  registerFixedFonts();
  const width = 1024;
  const height = 2048;
  const canvas = makeCpuCanvas(width, height);
  const context = canvas.getContext('2d');
  context.clearRect(0, 0, width, height);
  const regions = [];
  for (const [name, x, y, expectedWidth, expectedHeight] of ATLAS_LAYOUT) {
    const raster = decals[name];
    if (!raster) throw new Error('Missing decal raster: ' + name);
    if (raster.width !== expectedWidth || raster.height !== expectedHeight) {
      throw new Error('Unexpected decal dimensions for ' + name + ': ' + raster.width + 'x' + raster.height);
    }
    const image = context.createImageData(raster.width, raster.height);
    image.data.set(raster.data);
    context.putImageData(image, x, y);
    regions.push({
      name,
      source: raster.source,
      x, y,
      width: raster.width,
      height: raster.height,
      uvTopLeft: [x / width, y / height],
      uvSize: [raster.width / width, raster.height / height]
    });
  }
  return {
    ...textureToRaster(cpuCanvasTexture(canvas), 'src/js/20-car.js#seven-textMaterial-functions-eight-runtime-instances'),
    regions
  };
}

function carbonHeight(x, y, size, cell, direction) {
  const ix = Math.floor(x / cell);
  const iy = Math.floor(y / cell);
  const lx = (x % cell) / cell;
  const ly = (y % cell) / cell;
  const phase = ((ix + direction * iy) % 4 + 4) % 4;
  const horizontal = phase < 2;
  const along = horizontal ? (phase + lx) * 0.5 : ((3 - phase) + ly) * 0.5;
  const across = horizontal ? ly : lx;
  const arch = Math.sin(along * Math.PI);
  const crown = Math.pow(Math.max(0, Math.sin(across * Math.PI)), 0.42);
  const span = 0.3 + 0.7 * Math.pow(Math.max(0, arch), 0.55);
  const filament = 0.965 + 0.035 * Math.sin(across * Math.PI * 8 + (horizontal ? 0 : Math.PI * 0.5));
  return crown * span * filament;
}

function dualCarbonHeight(x, y, size) {
  const xx = (x + size) % size;
  const yy = (y + size) % size;
  const warp = carbonHeight(xx, yy, size, 16, -1);
  const weft = carbonHeight(xx, yy, size, 32, 1);
  return warp * 0.72 + weft * 0.28;
}

export function createCarbonPBRMaps(size = 256) {
  if (size !== 256) throw new Error('The fixed carbon bake requires size=256');
  const normal = new Uint8Array(size * size * 4);
  const packed = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dx = (dualCarbonHeight(x + 1, y, size) - dualCarbonHeight(x - 1, y, size)) * 3.2;
      const dy = (dualCarbonHeight(x, y + 1, size) - dualCarbonHeight(x, y - 1, size)) * 3.2;
      const invLength = 1 / Math.hypot(dx, dy, 1);
      const nx = -dx * invLength;
      const ny = -dy * invLength;
      const nz = invLength;
      const h = dualCarbonHeight(x, y, size);
      const primary = carbonHeight(x, y, size, 16, -1);
      const secondary = carbonHeight(x, y, size, 32, 1);
      const orientation = Math.abs(primary - secondary);
      const roughness = Math.max(0.18, Math.min(0.72, 0.54 - h * 0.25 + orientation * 0.08));
      const metallic = Math.max(0, Math.min(1, 0.88 + h * 0.08));
      const anisotropy = Math.max(0, Math.min(1, 0.58 + orientation * 0.36));
      const i = (y * size + x) * 4;
      normal[i] = Math.round((nx * 0.5 + 0.5) * 255);
      normal[i + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      normal[i + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      normal[i + 3] = 255;
      packed[i] = Math.round(roughness * 255);
      packed[i + 1] = Math.round(metallic * 255);
      packed[i + 2] = Math.round(anisotropy * 255);
      packed[i + 3] = 255;
    }
  }
  const common = { width: size, height: size, srgb: false, repeat: [18, 18], wrapS: 'repeat', wrapT: 'repeat', alpha: false };
  return {
    carbonNormal: {
      ...common,
      data: normal,
      source: 'packages/asset-pipeline/src/raster.mjs#createCarbonPBRMaps.normal',
      channels: { r: 'normalX', g: 'normalY', b: 'normalZ', a: 'unused' }
    },
    carbonPbr: {
      ...common,
      data: packed,
      source: 'packages/asset-pipeline/src/raster.mjs#createCarbonPBRMaps.packed',
      channels: { r: 'roughness', g: 'metallic', b: 'anisotropy', a: 'unused' }
    }
  };
}
