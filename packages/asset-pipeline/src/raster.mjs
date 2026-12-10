import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createCanvas, getTextRenderer, GlobalFonts, setTextRenderer } from '@napi-rs/canvas';

const PACKAGE_ROOT = fileURLToPath(new URL('../', import.meta.url));
const LEGACY_GEOMETRY_DIR = fileURLToPath(new URL('./legacy-geometry/', import.meta.url));
const SCENE_PATH = LEGACY_GEOMETRY_DIR + '10-scene.js';
const CAR_PATH = LEGACY_GEOMETRY_DIR + '20-car.js';

export const SCENE_SOURCES = Object.freeze([
  'createCarbonTexture',
  'createCarbonBumpTexture',
  'createRubberTexture',
  'createRubberBumpTexture',
  'createBrakeRotorTexture',
  'createTyreSidewallTexture',
  'createTyreSidewallSubTexture'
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
  createCarbonTexture: 'carbon',
  createCarbonBumpTexture: 'carbonBump',
  createRubberTexture: 'rubber',
  createRubberBumpTexture: 'rubberBump',
  createBrakeRotorTexture: 'brakeRotor',
  createTyreSidewallTexture: 'tyreSidewall',
  createTyreSidewallSubTexture: 'tyreSidewallSub'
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

export const CANVAS_TEXT_LANG = 'en';

export function assertDeterministicTextEnvironment() {
  if (typeof process.env.FREETYPE_PROPERTIES === 'string' && process.env.FREETYPE_PROPERTIES.length > 0) {
    throw new Error(
      'FREETYPE_PROPERTIES must be unset for deterministic @napi-rs/canvas portable text rendering (got: '
        + process.env.FREETYPE_PROPERTIES
        + ')',
    );
  }
}

let fontsReady = false;
function registerFixedFonts() {
  assertDeterministicTextEnvironment();
  if (fontsReady) return;
  setTextRenderer('portable');
  if (getTextRenderer() !== 'portable') {
    throw new Error('Expected portable text renderer, got: ' + String(getTextRenderer()));
  }
  for (const [file, aliases] of FONT_SOURCES) {
    for (const alias of aliases) {
      const key = GlobalFonts.registerFromPath(PACKAGE_ROOT + 'fonts/' + file, alias);
      if (!key) throw new Error('Unable to register fixed font ' + file + ' as ' + alias);
    }
  }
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

export function extractFunction(source, name) {
  const match = new RegExp('(?:^|\\n)function\\s+' + name + '\\s*\\(').exec(source);
  if (!match) throw new Error('Source function not found: ' + name);
  const start = match.index + (source[match.index] === '\n' ? 1 : 0);
  const bodyStart = source.indexOf('{', match.index + match[0].length);
  if (bodyStart < 0) throw new Error('Source function has no body: ' + name);

  let depth = 0;
  let state = 'code';
  let escaped = false;
  let regexCharClass = false;
  let canStartRegex = true;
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
      context.lang = CANVAS_TEXT_LANG;
      context.direction = 'ltr';
      if (context.lang !== CANVAS_TEXT_LANG) {
        throw new Error('Failed to lock canvas context.lang to ' + CANVAS_TEXT_LANG);
      }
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

export function rasterizeSceneTexture(functionName, context = null) {
  if (!SCENE_SOURCES.includes(functionName)) throw new Error('Unknown scene source: ' + functionName);
  registerFixedFonts();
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
  for (const functionName of Object.keys(TEXT_NAMES)) {
    const base = TEXT_NAMES[functionName];
    if (functionName === 'textMaterialSidepod') {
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

export const ATLAS_LAYOUT = Object.freeze([
  Object.freeze(['number-nose-26', 16, 16, 480, 480]),
  Object.freeze(['rw-ep-26', 528, 16, 480, 480]),
  Object.freeze(['sidepod-26', 32, 528, 960, 240]),
  Object.freeze(['rear-wing-flap-26', 32, 800, 960, 240]),
  Object.freeze(['fw-ep-26', 16, 1072, 480, 240]),
  Object.freeze(['fin-number-26', 528, 1072, 480, 360]),
  Object.freeze(['marshal-badges-26', 32, 1472, 512, 192])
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

function gcdInt(a, b) {
  let x = Math.abs(a | 0);
  let y = Math.abs(b | 0);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

export function downsampleRgbaDeterministic(srcData, srcWidth, srcHeight, dstWidth, dstHeight) {
  if (!(srcData instanceof Uint8Array) || srcData.byteLength !== srcWidth * srcHeight * 4) {
    throw new Error('downsampleRgbaDeterministic requires an RGBA Uint8Array matching srcWidth * srcHeight * 4');
  }
  if (
    !Number.isInteger(srcWidth)
    || !Number.isInteger(srcHeight)
    || !Number.isInteger(dstWidth)
    || !Number.isInteger(dstHeight)
    || srcWidth <= 0
    || srcHeight <= 0
    || dstWidth <= 0
    || dstHeight <= 0
  ) {
    throw new Error('downsampleRgbaDeterministic requires positive integer dimensions');
  }
  if (srcWidth === dstWidth && srcHeight === dstHeight) {
    return new Uint8Array(srcData);
  }
  const gx = gcdInt(srcWidth, dstWidth);
  const gy = gcdInt(srcHeight, dstHeight);
  const sxScale = srcWidth / gx;
  const dxScale = dstWidth / gx;
  const syScale = srcHeight / gy;
  const dyScale = dstHeight / gy;
  const totalWeight = sxScale * syScale;
  const xSpans = new Array(dstWidth);
  for (let dx = 0; dx < dstWidth; dx += 1) {
    const x0 = dx * sxScale;
    const x1 = x0 + sxScale;
    const first = Math.floor(x0 / dxScale);
    const last = Math.ceil(x1 / dxScale) - 1;
    const entries = [];
    for (let sx = first; sx <= last; sx += 1) {
      const w = Math.min(x1, (sx + 1) * dxScale) - Math.max(x0, sx * dxScale);
      if (w > 0) entries.push([sx, w]);
    }
    xSpans[dx] = entries;
  }
  const ySpans = new Array(dstHeight);
  for (let dy = 0; dy < dstHeight; dy += 1) {
    const y0 = dy * syScale;
    const y1 = y0 + syScale;
    const first = Math.floor(y0 / dyScale);
    const last = Math.ceil(y1 / dyScale) - 1;
    const entries = [];
    for (let sy = first; sy <= last; sy += 1) {
      const w = Math.min(y1, (sy + 1) * dyScale) - Math.max(y0, sy * dyScale);
      if (w > 0) entries.push([sy, w]);
    }
    ySpans[dy] = entries;
  }
  const out = new Uint8Array(dstWidth * dstHeight * 4);
  for (let dy = 0; dy < dstHeight; dy += 1) {
    const yEntries = ySpans[dy];
    const dstRow = dy * dstWidth;
    for (let dx = 0; dx < dstWidth; dx += 1) {
      const xEntries = xSpans[dx];
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;
      for (let yi = 0; yi < yEntries.length; yi += 1) {
        const sy = yEntries[yi][0];
        const wy = yEntries[yi][1];
        const srcRow = sy * srcWidth;
        for (let xi = 0; xi < xEntries.length; xi += 1) {
          const sx = xEntries[xi][0];
          const w = wy * xEntries[xi][1];
          const idx = (srcRow + sx) * 4;
          const a = srcData[idx + 3];
          if (a === 0) continue;
          const wa = w * a;
          sumA += wa;
          sumR += srcData[idx] * wa;
          sumG += srcData[idx + 1] * wa;
          sumB += srcData[idx + 2] * wa;
        }
      }
      const outIdx = (dstRow + dx) * 4;
      if (sumA === 0) continue;
      const outA = Math.min(255, Math.floor((sumA * 2 + totalWeight) / (totalWeight * 2)));
      if (outA === 0) continue;
      out[outIdx] = Math.min(255, Math.floor((sumR * 2 + sumA) / (sumA * 2)));
      out[outIdx + 1] = Math.min(255, Math.floor((sumG * 2 + sumA) / (sumA * 2)));
      out[outIdx + 2] = Math.min(255, Math.floor((sumB * 2 + sumA) / (sumA * 2)));
      out[outIdx + 3] = outA;
    }
  }
  return out;
}

export function makeDecalAtlas(decals) {
  registerFixedFonts();
  const width = ATLAS_WIDTH;
  const height = ATLAS_HEIGHT;
  const data = new Uint8Array(width * height * 4);
  const regions = [];
  for (const [name, x, y, regionWidth, regionHeight] of ATLAS_LAYOUT) {
    const raster = decals[name];
    if (!raster) throw new Error('Missing decal raster: ' + name);
    const expectedAspect = raster.width / raster.height;
    const targetAspect = regionWidth / regionHeight;
    if (Math.abs(expectedAspect - targetAspect) > 1e-6) {
      throw new Error('Aspect ratio mismatch for ' + name + ': ' + raster.width + 'x' + raster.height + ' -> ' + regionWidth + 'x' + regionHeight);
    }
    const blitted = downsampleRgbaDeterministic(raster.data, raster.width, raster.height, regionWidth, regionHeight);
    const rowBytes = regionWidth * 4;
    for (let row = 0; row < regionHeight; row += 1) {
      const srcOff = row * rowBytes;
      const dstOff = ((y + row) * width + x) * 4;
      data.set(blitted.subarray(srcOff, srcOff + rowBytes), dstOff);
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
  let alpha = false;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) { alpha = true; break; }
  }
  return {
    data,
    width,
    height,
    srgb: true,
    repeat: null,
    wrapS: 'clamp-to-edge',
    wrapT: 'clamp-to-edge',
    alpha,
    source: 'packages/asset-pipeline/src/legacy-geometry/20-car.js#seven-textMaterial-functions',
    gutterPx: ATLAS_GUTTER_PX,
    maxSafeMipLevel: ATLAS_MAX_SAFE_MIP_LEVEL,
    regions
  };
}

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
      const nx = -dx * invLength;
      const ny = dy * invLength;
      const nz = invLength;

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
