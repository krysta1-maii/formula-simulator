#!/usr/bin/env node
/**
 * Automated Headless Chrome CDP Verification Harness for R3 (`packages/renderer`).
 * Covers all R3-1 .. R3-4 exit gates, WebGPU + WebGL2 fallback, real GPU/WebGL2 pass & draw hooks,
 * balanced-preset prototype leak + 20->60 dual-GC heap slope, Node zlib PNG IDAT pixel verification,
 * end-of-run CDP instrumentation, real WASM physics integration, and §13 metadata.
 */
import { createHash } from 'node:crypto';
import { execSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { copyFile, cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { cpus, tmpdir, totalmem } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { build } from 'vite';
import { browserGate } from './browser-runner.mjs';

const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const TMP_ROOT = resolve(ROOT, 'target/.tmp-review/r3-renderer');
const SITE_ROOT = resolve(TMP_ROOT, 'site');
const REPORT_PATH = resolve(ROOT, 'target/.tmp-review/r3-renderer-report.json');
const WASM_PATH = resolve(ROOT, 'crates/fs01-wasm/pkg/fs01_wasm_bg.wasm');
const ASSETS_DIR = resolve(ROOT, 'packages/asset-pipeline/assets');
const FIXTURE_DIR = resolve(ROOT, 'packages/renderer/test/browser');
const FIXTURE_HTML = resolve(FIXTURE_DIR, 'index.html');
const DEFAULT_SCREENSHOT_DIR = resolve(ROOT, 'target/.tmp-review/r3-screenshots');

function resolveBasisDir() {
  let transcoderJs;
  try {
    transcoderJs = require.resolve('three/examples/jsm/libs/basis/basis_transcoder.js', {
      paths: [resolve(ROOT, 'packages/renderer'), ROOT],
    });
  } catch (err) {
    throw new Error(
      `Failed to resolve Three.js Basis transcoder directory via createRequire: ${err?.message || err}`,
    );
  }
  const dir = dirname(transcoderJs);
  const wasmFile = join(dir, 'basis_transcoder.wasm');
  if (!existsSync(wasmFile)) {
    throw new Error(`Three.js Basis transcoder wasm missing at ${wasmFile}`);
  }
  return dir;
}

const BASIS_DIR = resolveBasisDir();

function parseArgs(argv) {
  let screenshotDir = DEFAULT_SCREENSHOT_DIR;
  let fallbackOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--screenshot-dir' && argv[i + 1]) {
      screenshotDir = resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === '--fallback-only') {
      fallbackOnly = true;
    }
  }
  return { screenshotDir, fallbackOnly };
}

const MIME = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.wasm', 'application/wasm'],
  ['.json', 'application/json; charset=utf-8'],
  ['.map', 'application/json; charset=utf-8'],
  ['.glb', 'model/gltf-binary'],
  ['.ktx2', 'image/ktx2'],
  ['.bin', 'application/octet-stream'],
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

function errorInfo(error) {
  return {
    name: error?.name ? String(error.name) : 'Error',
    message: error?.message ? String(error.message) : String(error),
    stack: error?.stack ? String(error.stack).split('\n').slice(0, 8).join('\n') : null,
  };
}

function detectPhysicalCores(logicalCores) {
  try {
    const out = execSync('lscpu -p=CORE,SOCKET', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const pairs = new Set();
    for (const line of out.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      pairs.add(trimmed);
    }
    if (pairs.size > 0) return pairs.size;
  } catch { /* fallback to /proc/cpuinfo */ }
  try {
    if (existsSync('/proc/cpuinfo')) {
      const text = readFileSync('/proc/cpuinfo', 'utf8');
      const pairs = new Set();
      let phys = null;
      let core = null;
      for (const line of text.split('\n')) {
        if (!line.trim()) {
          if (phys !== null && core !== null) pairs.add(`${phys}:${core}`);
          phys = null;
          core = null;
          continue;
        }
        const mPhys = /^physical id\s*:\s*(\d+)/.exec(line);
        if (mPhys) phys = mPhys[1];
        const mCore = /^core id\s*:\s*(\d+)/.exec(line);
        if (mCore) core = mCore[1];
      }
      if (phys !== null && core !== null) pairs.add(`${phys}:${core}`);
      if (pairs.size > 0) return pairs.size;
    }
  } catch { /* fallback */ }
  return logicalCores;
}

function detectEnvironmentThrottling(gpuInfo = null) {
  const parts = ['CPU/network unthrottled (CDP throttling disabled)'];
  try {
    const govPath = '/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor';
    if (existsSync(govPath)) {
      const gov = readFileSync(govPath, 'utf8').trim();
      if (gov) parts.push(`governor=${gov}`);
    }
  } catch { /* ignore */ }
  let runtimeEnv = process.env.GITHUB_ACTIONS ? 'github-actions' : process.platform;
  try {
    if (existsSync('/proc/version')) {
      const pv = readFileSync('/proc/version', 'utf8');
      if (/microsoft|wsl/i.test(pv)) runtimeEnv = 'WSL2';
    }
  } catch { /* ignore */ }
  const adapterInfo = gpuInfo?.adapter?.info;
  if (adapterInfo) {
    const mode = adapterInfo.isFallbackAdapter
      ? `software fallback adapter (${adapterInfo.vendor || 'unknown'}/${adapterInfo.architecture || 'unknown'})`
      : `hardware GPU (${adapterInfo.vendor || 'unknown'}/${adapterInfo.device || adapterInfo.architecture || 'unknown'})`;
    parts.push(`${mode} in headless ${runtimeEnv}`);
  } else {
    parts.push(`headless ${runtimeEnv}`);
  }
  return parts.join('; ');
}

function collectHostMetadata() {
  const cpuList = cpus();
  const logicalCores = cpuList.length;
  const physicalCores = detectPhysicalCores(logicalCores);
  let gitHash = 'unknown';
  try {
    gitHash = execSync('git rev-parse HEAD', { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch { /* ignore */ }
  let osPretty = `${process.platform} ${process.arch}`;
  try {
    osPretty = execSync('uname -srmo', { encoding: 'utf8' }).trim();
  } catch { /* ignore */ }
  return {
    cpuModel: cpuList[0]?.model || 'unknown',
    physicalCores,
    logicalCores,
    memoryBytes: totalmem(),
    memoryGiB: Number((totalmem() / (1024 ** 3)).toFixed(2)),
    os: osPretty,
    nodeVersion: process.version,
    gitHash,
    viewportWidth: 1280,
    viewportHeight: 720,
    dpr: 1,
    throttling: detectEnvironmentThrottling(null),
  };
}

/**
 * Pure Node.js PNG IDAT decoder using node:zlib.inflateSync (R3-F29).
 * Computes real RGB mean, luminance mean/stddev, regional center-vs-border contrast,
 * colorfulness, and pixel content digest without trusting any in-page boolean flag.
 */
function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function analyzePngPixels(filePath) {
  const buf = readFileSync(filePath);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  assert(buf.length >= 33 && buf.subarray(0, 8).equals(sig), `Invalid PNG signature in ${filePath}`);

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];
  let offset = 8;
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    assert(dataEnd + 4 <= buf.length, `Truncated PNG chunk ${type} in ${filePath}`);
    if (type === 'IHDR') {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  assert(width > 0 && height > 0, `Missing IHDR dimensions in ${filePath}`);
  assert(bitDepth === 8, `Unsupported PNG bitDepth ${bitDepth} in ${filePath}`);
  assert(colorType === 2 || colorType === 6, `Unsupported PNG colorType ${colorType} in ${filePath}`);
  assert(idatChunks.length > 0, `No IDAT chunks in ${filePath}`);

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idatChunks));
  assert(raw.length === height * (stride + 1), `Unexpected inflated PNG size ${raw.length} !== ${height * (stride + 1)}`);

  const pixels = new Uint8Array(width * height * bpp);
  for (let y = 0; y < height; y += 1) {
    const filterType = raw[y * (stride + 1)];
    const srcRow = y * (stride + 1) + 1;
    const dstRow = y * stride;
    const prevRow = (y - 1) * stride;
    for (let x = 0; x < stride; x += 1) {
      const f = raw[srcRow + x];
      const left = x >= bpp ? pixels[dstRow + x - bpp] : 0;
      const up = y > 0 ? pixels[prevRow + x] : 0;
      const upLeft = y > 0 && x >= bpp ? pixels[prevRow + x - bpp] : 0;
      let val = f;
      if (filterType === 1) val = (f + left) & 0xff;
      else if (filterType === 2) val = (f + up) & 0xff;
      else if (filterType === 3) val = (f + ((left + up) >> 1)) & 0xff;
      else if (filterType === 4) val = (f + paethPredictor(left, up, upLeft)) & 0xff;
      else if (filterType !== 0) throw new Error(`Unsupported PNG filter ${filterType}`);
      pixels[dstRow + x] = val;
    }
  }

  const totalPixels = width * height;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumLuma = 0;
  let sumLumaSq = 0;
  let sumChroma = 0;
  let nonDarkPixels = 0;

  let centerLumaSum = 0;
  let centerCount = 0;
  let borderLumaSum = 0;
  let borderCount = 0;

  const gridSums = new Float64Array(9);
  const gridCounts = new Uint32Array(9);

  const cx0 = Math.floor(width * 0.2);
  const cx1 = Math.floor(width * 0.8);
  const cy0 = Math.floor(height * 0.2);
  const cy1 = Math.floor(height * 0.8);

  for (let y = 0; y < height; y += 1) {
    const gy = Math.min(2, Math.floor((y * 3) / height));
    const inCenterY = y >= cy0 && y < cy1;
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * bpp;
      const r = pixels[idx];
      const g = pixels[idx + 1];
      const b = pixels[idx + 2];
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
      const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);

      sumR += r;
      sumG += g;
      sumB += b;
      sumLuma += luma;
      sumLumaSq += luma * luma;
      sumChroma += maxC - minC;
      if (luma > 25) nonDarkPixels += 1;

      if (inCenterY && x >= cx0 && x < cx1) {
        centerLumaSum += luma;
        centerCount += 1;
      } else {
        borderLumaSum += luma;
        borderCount += 1;
      }

      const gx = Math.min(2, Math.floor((x * 3) / width));
      const gi = gy * 3 + gx;
      gridSums[gi] += luma;
      gridCounts[gi] += 1;
    }
  }

  const lumaMean = sumLuma / totalPixels;
  const lumaVar = Math.max(0, sumLumaSq / totalPixels - lumaMean * lumaMean);
  const lumaStdDev = Math.sqrt(lumaVar);
  const centerLumaMean = centerLumaSum / Math.max(1, centerCount);
  const borderLumaMean = borderLumaSum / Math.max(1, borderCount);
  const regionalContrast = Math.abs(centerLumaMean - borderLumaMean);

  const gridMeans = [];
  for (let i = 0; i < 9; i += 1) {
    gridMeans.push(Number((gridSums[i] / Math.max(1, gridCounts[i])).toFixed(2)));
  }
  const maxGridContrast = Math.max(...gridMeans) - Math.min(...gridMeans);
  const pixelSha256 = createHash('sha256').update(pixels).digest('hex').slice(0, 16);

  return {
    width,
    height,
    bytes: buf.length,
    rgbMean: [
      Number((sumR / totalPixels).toFixed(2)),
      Number((sumG / totalPixels).toFixed(2)),
      Number((sumB / totalPixels).toFixed(2)),
    ],
    lumaMean: Number(lumaMean.toFixed(2)),
    lumaStdDev: Number(lumaStdDev.toFixed(2)),
    centerLumaMean: Number(centerLumaMean.toFixed(2)),
    borderLumaMean: Number(borderLumaMean.toFixed(2)),
    regionalContrast: Number(regionalContrast.toFixed(2)),
    maxGridContrast: Number(maxGridContrast.toFixed(2)),
    meanChroma: Number((sumChroma / totalPixels).toFixed(2)),
    nonDarkPixelRatio: Number((nonDarkPixels / totalPixels).toFixed(4)),
    pixelSha256,
  };
}

const CDP_INIT_SCRIPT = `(() => {
  const state = {
    canvas2dContexts: 0,
    offscreen2dContexts: 0,
    canvas2dDrawCalls: 0,
    canvas2dDrawMethods: {},
    canvas2dDrawStacks: [],
    canvas2dTextureUploads: 0,
    canvas2dExportCalls: 0,
    canvas2dImageBitmaps: 0,
    webgpuWriteTextureCalls: 0,
    webgl2Contexts: 0,
    webgl2Attributes: [],
    webgpuCanvasConfigs: [],
  };
  const canvas2dSet = new WeakSet();
  const DRAW_METHODS = [
    'fillRect', 'strokeRect', 'clearRect', 'fillText', 'strokeText',
    'drawImage', 'putImageData', 'fill', 'stroke',
  ];
  function tagCanvas2dObject(obj) {
    if (obj && (typeof obj === 'object' || typeof obj === 'function')) {
      try { canvas2dSet.add(obj); } catch {}
    }
  }
  function isCanvas2dSource(obj) {
    if (!obj || typeof obj !== 'object') return false;
    if (canvas2dSet.has(obj)) return true;
    if (typeof CanvasRenderingContext2D !== 'undefined' && obj instanceof CanvasRenderingContext2D) return true;
    if (typeof OffscreenCanvasRenderingContext2D !== 'undefined' && obj instanceof OffscreenCanvasRenderingContext2D) return true;
    return false;
  }
  function wrap2dContext(ctx) {
    if (!ctx || ctx.__r3Wrapped2d) return ctx;
    ctx.__r3Wrapped2d = true;
    tagCanvas2dObject(ctx);
    for (const method of DRAW_METHODS) {
      const orig = ctx[method];
      if (typeof orig !== 'function') continue;
      ctx[method] = function (...args) {
        state.canvas2dDrawCalls += 1;
        state.canvas2dDrawMethods[method] = (state.canvas2dDrawMethods[method] || 0) + 1;
        if (state.canvas2dDrawStacks.length < 10) {
          state.canvas2dDrawStacks.push(new Error('Canvas2D.' + method).stack || method);
        }
        return orig.apply(this, args);
      };
    }
    if (typeof ctx.getImageData === 'function') {
      const origGetImageData = ctx.getImageData;
      ctx.getImageData = function (...args) {
        const res = origGetImageData.apply(this, args);
        tagCanvas2dObject(res);
        if (res && res.data) tagCanvas2dObject(res.data);
        return res;
      };
    }
    return ctx;
  }
  const origGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    const ctx = origGetContext.call(this, type, attrs);
    if (type === '2d' && ctx) {
      state.canvas2dContexts += 1;
      tagCanvas2dObject(this);
      return wrap2dContext(ctx);
    }
    if (type === 'webgl2' && ctx) {
      if (!this.__r3ProbeCanvas) {
        state.webgl2Contexts += 1;
        try {
          state.webgl2Attributes.push(ctx.getContextAttributes());
        } catch {}
      }
    }
    return ctx;
  };
  for (const exportFn of ['toDataURL', 'toBlob']) {
    const origExport = HTMLCanvasElement.prototype[exportFn];
    if (typeof origExport !== 'function') continue;
    HTMLCanvasElement.prototype[exportFn] = function (...args) {
      if (isCanvas2dSource(this)) {
        state.canvas2dExportCalls += 1;
      }
      return origExport.apply(this, args);
    };
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    if (typeof OffscreenCanvas.prototype.getContext === 'function') {
      const origOffGetContext = OffscreenCanvas.prototype.getContext;
      OffscreenCanvas.prototype.getContext = function (type, attrs) {
        const ctx = origOffGetContext.call(this, type, attrs);
        if (type === '2d' && ctx) {
          state.offscreen2dContexts += 1;
          tagCanvas2dObject(this);
          return wrap2dContext(ctx);
        }
        if (type === 'webgl2' && ctx && !this.__r3ProbeCanvas) {
          state.webgl2Contexts += 1;
          try {
            state.webgl2Attributes.push(ctx.getContextAttributes());
          } catch {}
        }
        return ctx;
      };
    }
    if (typeof OffscreenCanvas.prototype.convertToBlob === 'function') {
      const origConvert = OffscreenCanvas.prototype.convertToBlob;
      OffscreenCanvas.prototype.convertToBlob = function (...args) {
        if (isCanvas2dSource(this)) {
          state.canvas2dExportCalls += 1;
        }
        return origConvert.apply(this, args);
      };
    }
  }
  if (typeof window.createImageBitmap === 'function') {
    const origCreateBitmap = window.createImageBitmap.bind(window);
    window.createImageBitmap = function (source, ...rest) {
      const from2d = isCanvas2dSource(source);
      if (from2d) {
        state.canvas2dImageBitmaps += 1;
        state.canvas2dTextureUploads += 1;
      }
      const promise = origCreateBitmap(source, ...rest);
      if (from2d && promise && typeof promise.then === 'function') {
        return promise.then((bmp) => {
          tagCanvas2dObject(bmp);
          return bmp;
        });
      }
      return promise;
    };
  }
  if (typeof WebGL2RenderingContext !== 'undefined') {
    for (const fn of ['texImage2D', 'texSubImage2D', 'texImage3D', 'texSubImage3D']) {
      const orig = WebGL2RenderingContext.prototype[fn];
      if (typeof orig !== 'function') continue;
      WebGL2RenderingContext.prototype[fn] = function (...args) {
        for (let i = 0; i < args.length; i += 1) {
          if (isCanvas2dSource(args[i])) {
            state.canvas2dTextureUploads += 1;
            break;
          }
        }
        return orig.apply(this, args);
      };
    }
  }
  if (typeof GPUCanvasContext !== 'undefined' && GPUCanvasContext.prototype.configure) {
    const origConfigure = GPUCanvasContext.prototype.configure;
    GPUCanvasContext.prototype.configure = function (desc) {
      try {
        state.webgpuCanvasConfigs.push({
          format: desc?.format || null,
          alphaMode: desc?.alphaMode || 'opaque',
        });
      } catch {}
      return origConfigure.call(this, desc);
    };
  }
  if (typeof GPUQueue !== 'undefined') {
    if (typeof GPUQueue.prototype.copyExternalImageToTexture === 'function') {
      const origCopy = GPUQueue.prototype.copyExternalImageToTexture;
      GPUQueue.prototype.copyExternalImageToTexture = function (source, ...rest) {
        if (source && isCanvas2dSource(source.source)) {
          state.canvas2dTextureUploads += 1;
        }
        return origCopy.call(this, source, ...rest);
      };
    }
    if (typeof GPUQueue.prototype.writeTexture === 'function') {
      const origWrite = GPUQueue.prototype.writeTexture;
      GPUQueue.prototype.writeTexture = function (destination, data, ...rest) {
        state.webgpuWriteTextureCalls += 1;
        if (isCanvas2dSource(data)) {
          state.canvas2dTextureUploads += 1;
        }
        return origWrite.call(this, destination, data, ...rest);
      };
    }
  }

  // === Real GPU Render-Pass & Draw-Call Probe (R3-F03, R3-F04) ===
  function createEmptyProbe() {
    return {
      webgpuPasses: [],
      webgpuTotalDraws: 0,
      webgl2: {
        drawArrays: 0,
        drawElements: 0,
        drawArraysInstanced: 0,
        drawElementsInstanced: 0,
        totalDraws: 0,
        passes: [],
      },
    };
  }
  let activeProbe = createEmptyProbe();
  const passEncoderToRecord = new WeakMap();
  const textureDims = new WeakMap();
  const textureViewDims = new WeakMap();

  if (typeof GPUDevice !== 'undefined' && typeof GPUDevice.prototype.createTexture === 'function') {
    const origCreateTexture = GPUDevice.prototype.createTexture;
    GPUDevice.prototype.createTexture = function (desc) {
      const tex = origCreateTexture.call(this, desc);
      if (tex && desc?.size) {
        const w = Array.isArray(desc.size) ? desc.size[0] : desc.size.width;
        const h = Array.isArray(desc.size) ? desc.size[1] : desc.size.height;
        textureDims.set(tex, { width: Number(w) || 0, height: Number(h) || 0, format: desc.format || null });
      }
      return tex;
    };
  }
  if (typeof GPUTexture !== 'undefined' && typeof GPUTexture.prototype.createView === 'function') {
    const origCreateView = GPUTexture.prototype.createView;
    GPUTexture.prototype.createView = function (...args) {
      const view = origCreateView.apply(this, args);
      const dims = textureDims.get(this) || { width: this.width || 0, height: this.height || 0, format: this.format || null };
      if (view) textureViewDims.set(view, dims);
      return view;
    };
  }

  if (typeof GPUCommandEncoder !== 'undefined' && typeof GPUCommandEncoder.prototype.beginRenderPass === 'function') {
    const origBeginRenderPass = GPUCommandEncoder.prototype.beginRenderPass;
    GPUCommandEncoder.prototype.beginRenderPass = function (desc) {
      const colorList = Array.isArray(desc?.colorAttachments)
        ? desc.colorAttachments.filter(Boolean)
        : [];
      const colorAttachments = colorList.length;
      const hasDepthAttachment = Boolean(desc?.depthStencilAttachment);
      const refView = desc?.depthStencilAttachment?.view || colorList[0]?.view || null;
      const dims = (refView && textureViewDims.get(refView)) || { width: 0, height: 0, format: null };
      const depthOnly = colorAttachments === 0 && hasDepthAttachment;
      const isShadowMapSize = hasDepthAttachment && dims.width === 2048 && dims.height === 2048;
      const record = {
        colorAttachments,
        hasDepthAttachment,
        depthOnly,
        isShadowPass: depthOnly || isShadowMapSize,
        width: dims.width,
        height: dims.height,
        draws: 0,
        drawIndexed: 0,
        totalDraws: 0,
        label: desc?.label || null,
      };
      activeProbe.webgpuPasses.push(record);
      const pass = origBeginRenderPass.call(this, desc);
      if (pass && typeof pass === 'object') {
        passEncoderToRecord.set(pass, record);
      }
      return pass;
    };
  }
  if (typeof GPURenderPassEncoder !== 'undefined') {
    for (const [fn, field] of [
      ['draw', 'draws'],
      ['drawIndexed', 'drawIndexed'],
      ['drawIndirect', 'draws'],
      ['drawIndexedIndirect', 'drawIndexed'],
    ]) {
      const orig = GPURenderPassEncoder.prototype[fn];
      if (typeof orig !== 'function') continue;
      GPURenderPassEncoder.prototype[fn] = function (...args) {
        const rec = passEncoderToRecord.get(this);
        if (rec) {
          rec[field] += 1;
          rec.totalDraws += 1;
        }
        activeProbe.webgpuTotalDraws += 1;
        return orig.apply(this, args);
      };
    }
  }
  if (typeof WebGL2RenderingContext !== 'undefined') {
    const glBoundFb = new WeakMap();
    const fbMeta = new WeakMap();
    const getFbMeta = (fb) => {
      if (!fb) return { isDefaultFb: true, colorCount: 1, hasDepth: true, drawBuffersNone: false };
      let m = fbMeta.get(fb);
      if (!m) {
        m = { isDefaultFb: false, colorCount: 0, hasDepth: false, drawBuffersNone: false };
        fbMeta.set(fb, m);
      }
      return m;
    };
    const origBindFb = WebGL2RenderingContext.prototype.bindFramebuffer;
    if (typeof origBindFb === 'function') {
      WebGL2RenderingContext.prototype.bindFramebuffer = function (target, fb) {
        if (target === this.FRAMEBUFFER || target === this.DRAW_FRAMEBUFFER) {
          glBoundFb.set(this, fb || null);
        }
        return origBindFb.call(this, target, fb);
      };
    }
    const origFbTex2d = WebGL2RenderingContext.prototype.framebufferTexture2D;
    if (typeof origFbTex2d === 'function') {
      WebGL2RenderingContext.prototype.framebufferTexture2D = function (target, attachment, textarget, texture, level) {
        if (target === this.FRAMEBUFFER || target === this.DRAW_FRAMEBUFFER) {
          const fb = glBoundFb.get(this) || null;
          if (fb) {
            const m = getFbMeta(fb);
            if (attachment === this.DEPTH_ATTACHMENT || attachment === this.DEPTH_STENCIL_ATTACHMENT) {
              m.hasDepth = Boolean(texture);
            } else if (attachment >= this.COLOR_ATTACHMENT0 && attachment <= this.COLOR_ATTACHMENT0 + 15) {
              m.colorCount = texture ? Math.max(m.colorCount, 1) : m.colorCount;
            }
          }
        }
        return origFbTex2d.call(this, target, attachment, textarget, texture, level);
      };
    }
    const origFbRb = WebGL2RenderingContext.prototype.framebufferRenderbuffer;
    if (typeof origFbRb === 'function') {
      WebGL2RenderingContext.prototype.framebufferRenderbuffer = function (target, attachment, rbtarget, rb) {
        if (target === this.FRAMEBUFFER || target === this.DRAW_FRAMEBUFFER) {
          const fb = glBoundFb.get(this) || null;
          if (fb) {
            const m = getFbMeta(fb);
            if (attachment === this.DEPTH_ATTACHMENT || attachment === this.DEPTH_STENCIL_ATTACHMENT) {
              m.hasDepth = Boolean(rb);
            } else if (attachment >= this.COLOR_ATTACHMENT0 && attachment <= this.COLOR_ATTACHMENT0 + 15) {
              m.colorCount = rb ? Math.max(m.colorCount, 1) : m.colorCount;
            }
          }
        }
        return origFbRb.call(this, target, attachment, rbtarget, rb);
      };
    }
    const origDrawBuffers = WebGL2RenderingContext.prototype.drawBuffers;
    if (typeof origDrawBuffers === 'function') {
      WebGL2RenderingContext.prototype.drawBuffers = function (buffers) {
        const fb = glBoundFb.get(this) || null;
        if (fb && Array.isArray(buffers)) {
          const m = getFbMeta(fb);
          m.drawBuffersNone = buffers.every((b) => b === this.NONE);
        }
        return origDrawBuffers.call(this, buffers);
      };
    }
    const recordGlDraw = (ctx, field) => {
      activeProbe.webgl2[field] += 1;
      activeProbe.webgl2.totalDraws += 1;
      const fb = glBoundFb.get(ctx) || null;
      const m = getFbMeta(fb);
      const depthOnly = !m.isDefaultFb && m.hasDepth && (m.colorCount === 0 || m.drawBuffersNone);
      const passes = activeProbe.webgl2.passes;
      const last = passes[passes.length - 1];
      if (
        last &&
        last.isDefaultFb === m.isDefaultFb &&
        last.depthOnly === depthOnly &&
        last.hasDepthAttachment === m.hasDepth
      ) {
        last.draws += 1;
      } else {
        passes.push({
          isDefaultFb: m.isDefaultFb,
          hasColorAttachment: m.isDefaultFb || (m.colorCount > 0 && !m.drawBuffersNone),
          hasDepthAttachment: m.hasDepth,
          depthOnly,
          draws: 1,
        });
      }
    };
    for (const fn of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced']) {
      const orig = WebGL2RenderingContext.prototype[fn];
      if (typeof orig !== 'function') continue;
      WebGL2RenderingContext.prototype[fn] = function (...args) {
        recordGlDraw(this, fn);
        return orig.apply(this, args);
      };
    }
  }

  const gpuProbeApi = {
    reset() {
      activeProbe = createEmptyProbe();
    },
    snapshot() {
      const passes = activeProbe.webgpuPasses;
      let shadowPassCount = 0;
      let shadowDraws = 0;
      let mainScenePassCount = 0;
      let mainSceneDraws = 0;
      let mainSceneColorAttachments = 0;
      let postPassCount = 0;
      let postDraws = 0;
      for (const p of passes) {
        if (p.totalDraws <= 0) continue;
        if (p.isShadowPass || p.depthOnly) {
          shadowPassCount += 1;
          shadowDraws += p.totalDraws;
        } else if (p.colorAttachments >= 1 && p.hasDepthAttachment && p.totalDraws > 1) {
          mainScenePassCount += 1;
          mainSceneDraws += p.totalDraws;
          mainSceneColorAttachments = Math.max(mainSceneColorAttachments, p.colorAttachments);
        } else if (p.colorAttachments >= 1) {
          postPassCount += 1;
          postDraws += p.totalDraws;
        }
      }
      let glShadowPassCount = 0;
      let glShadowDraws = 0;
      for (const p of activeProbe.webgl2.passes) {
        if (p.depthOnly && p.draws > 0) {
          glShadowPassCount += 1;
          glShadowDraws += p.draws;
        }
      }
      return {
        webgpu: {
          renderPassCount: passes.length,
          totalDraws: activeProbe.webgpuTotalDraws,
          shadowPassCount,
          shadowDraws,
          mainScenePassCount,
          mainSceneDraws,
          mainSceneColorAttachments,
          postPassCount,
          postDraws,
          renderPasses: passes.map((p) => ({ ...p })),
        },
        webgl2: {
          drawArrays: activeProbe.webgl2.drawArrays,
          drawElements: activeProbe.webgl2.drawElements,
          drawArraysInstanced: activeProbe.webgl2.drawArraysInstanced,
          drawElementsInstanced: activeProbe.webgl2.drawElementsInstanced,
          totalDraws: activeProbe.webgl2.totalDraws,
          shadowPassCount: glShadowPassCount,
          shadowDraws: glShadowDraws,
          passes: activeProbe.webgl2.passes.map((p) => ({ ...p })),
        },
      };
    },
  };

  Object.defineProperty(window, '__r3CdpInstrumentation', {
    value: state,
    configurable: false,
    enumerable: true,
    writable: false,
  });
  Object.defineProperty(window, '__r3GpuProbe', {
    value: gpuProbeApi,
    configurable: false,
    enumerable: true,
    writable: false,
  });
})();`;

async function startStaticServer() {
  const serverRequests = [];
  const sockets = new Set();
  const fileCache = new Map();
  const server = createServer(async (req, res) => {
    const reqMethod = req.method || 'GET';
    let pathname = req.url || '/';
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      pathname = decodeURIComponent(url.pathname);
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const target = resolve(SITE_ROOT, rel);
      if (target !== SITE_ROOT && !target.startsWith(SITE_ROOT + sep)) {
        serverRequests.push({ method: reqMethod, path: url.pathname, status: 403 });
        res.writeHead(403).end('Forbidden');
        return;
      }
      let cached = fileCache.get(target);
      if (!cached) {
        const info = await stat(target);
        if (!info.isFile()) {
          console.log('[HTTP 404]', reqMethod, url.pathname);
          serverRequests.push({ method: reqMethod, path: url.pathname, status: 404 });
          res.writeHead(404).end('Not found');
          return;
        }
        const body = await readFile(target);
        cached = {
          body,
          size: info.size,
          contentType: MIME.get(extname(target)) || 'application/octet-stream',
        };
        fileCache.set(target, cached);
      }
      const cacheControl =
        pathname.startsWith('/assets/') || pathname.startsWith('/basis/')
          ? 'public, max-age=3600, immutable'
          : 'no-store';
      serverRequests.push({ method: reqMethod, path: url.pathname, status: 200, bytes: cached.size });
      res.writeHead(200, {
        'Content-Type': cached.contentType,
        'Content-Length': cached.size,
        'Cache-Control': cacheControl,
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(reqMethod === 'HEAD' ? null : cached.body);
    } catch (error) {
      const status = error?.code === 'ENOENT' ? 404 : 500;
      if (status === 404) console.log('[HTTP 404]', reqMethod, pathname);
      serverRequests.push({ method: reqMethod, path: pathname, status });
      res.writeHead(status, {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cross-Origin-Resource-Policy': 'same-origin',
      }).end(status === 404 ? 'Not found' : 'Server error');
    }
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
  });
  await new Promise((res, rej) => {
    server.once('error', rej);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rej);
      res();
    });
  });
  const addr = server.address();
  const origin = `http://127.0.0.1:${addr.port}`;
  return {
    origin,
    serverRequests,
    async close() {
      await new Promise((res) => {
        server.close(() => res());
        for (const s of sockets) s.destroy();
      });
    },
  };
}

async function launchChromeSession({ chromePath, flags, width = 1280, height = 720, timeoutMs = 1500000 }) {
  const profile = mkdtempSync(join(tmpdir(), 'fs-r3-chrome-'));
  const child = spawn(chromePath, [
    '--headless=new',
    '--hide-scrollbars',
    '--mute-audio',
    '--remote-debugging-port=0',
    '--user-data-dir=' + profile,
    `--window-size=${width},${height}`,
    '--force-device-scale-factor=1',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    // Cap V8 at Sparkplug baseline native JIT (--max-opt=1) so asynchronous background
    // Maglev/TurboFan tiering (400 / 3000 call thresholds) does not dribble InstructionStream
    // CODE_SPACE allocations into Performance.getMetrics JSHeapUsedSize across cycles 20->60.
    '--js-flags=--max-opt=1',
    ...flags,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let stderr = '';
  const gpuValidationErrors = [];
  child.stderr.on('data', (chunk) => {
    const text = chunk.toString();
    stderr = (stderr + text).slice(-8000);
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (/GPUDevice:|Invalid CommandBuffer|RenderPipeline.*not compatible|Validation error/i.test(trimmed)) {
        if (gpuValidationErrors.length < 20) gpuValidationErrors.push(trimmed);
      }
      if (/error|fatal|dawn|vulkan|gpu|device|lost|crash|assert/i.test(trimmed)) {
        console.log('[CHROME STDERR]', trimmed);
      }
    }
  });

  let socket = null;
  let socketClosed = false;
  let closed = false;
  let watchdog = null;
  const pending = new Map();

  const rejectPending = (reason) => {
    if (!pending.size) return;
    const error = new Error(reason);
    const entries = Array.from(pending.values());
    pending.clear();
    for (const entry of entries) entry.reject(error);
  };

  const cleanup = async () => {
    if (closed) return;
    closed = true;
    socketClosed = true;
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);
    if (watchdog) {
      clearTimeout(watchdog);
      watchdog = null;
    }
    rejectPending('CDP session closed');
    try {
      if (socket) {
        socket.onclose = null;
        socket.onerror = null;
        socket.close();
      }
    } catch { /* noop */ }
    try { child.kill('SIGKILL'); } catch { /* noop */ }
    await sleep(150);
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* noop */ }
  };
  const onSigInt = () => { cleanup().finally(() => process.exit(130)); };
  const onSigTerm = () => { cleanup().finally(() => process.exit(143)); };
  process.once('SIGINT', onSigInt);
  process.once('SIGTERM', onSigTerm);

  child.once('exit', (code, signal) => {
    if (!closed) {
      socketClosed = true;
      rejectPending(`Chrome exited unexpectedly (${signal || code})`);
    }
  });

  try {
    watchdog = setTimeout(() => {
      cleanup().finally(() => {
        console.error(`FATAL R3 verifier timed out after ${timeoutMs}ms`);
        process.exit(2);
      });
    }, timeoutMs);

    let port = null;
    for (let i = 0; i < 100 && !port; i += 1) {
      try {
        const first = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').trim().split('\n')[0];
        const parsed = Number(first);
        if (Number.isInteger(parsed) && parsed > 0) port = parsed;
      } catch { /* wait */ }
      if (!port) await sleep(100);
    }
    if (!port) {
      throw new Error('Chrome did not write DevToolsActivePort: ' + stderr);
    }

    let target = null;
    for (let i = 0; i < 80 && !target; i += 1) {
      try {
        const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
        target = list.find((t) => t.type === 'page') || null;
      } catch { /* wait */ }
      if (!target) await sleep(100);
    }
    if (!target) {
      throw new Error('Chrome exposed no page target');
    }

    socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      socket.onopen = res;
      socket.onerror = () => rej(new Error('CDP websocket open failed'));
    });

    socket.onclose = (event) => {
      socketClosed = true;
      const code = event && typeof event.code === 'number' ? event.code : 'unknown';
      rejectPending(`CDP websocket closed (code ${code})`);
    };
    socket.onerror = () => {
      socketClosed = true;
      rejectPending('CDP websocket error');
    };

    let nextId = 1;
    const pageErrors = [];
    const networkRequests = [];

    socket.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.method === 'Log.entryAdded') {
        const e = msg.params?.entry;
        console.log('[CHROME LOG]', e?.level, e?.source, e?.text);
      }
      if (msg.method === 'Network.requestWillBeSent' && msg.params?.request) {
        networkRequests.push(msg.params.request.url);
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const txt = msg.params?.exceptionDetails?.text || 'exception';
        console.log('[CHROME EXC]', txt, msg.params?.exceptionDetails?.exception?.description || '');
        pageErrors.push(txt);
      }
      if (msg.method === 'Runtime.consoleAPICalled') {
        const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        if (msg.params?.type === 'error') {
          console.log('[CHROME ERR]', text);
          pageErrors.push(text);
        } else if (text.startsWith('[R3]')) {
          console.log(text);
        } else if (msg.params?.type === 'warning') {
          console.log('[CHROME WARN]', text);
        }
      }
      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(JSON.stringify(msg.error)));
        else entry.resolve(msg.result);
      }
    };

    const send = (method, params = {}) => new Promise((res, rej) => {
      if (closed || socketClosed || !socket || socket.readyState !== WebSocket.OPEN) {
        rej(new Error('CDP socket closed'));
        return;
      }
      const id = nextId++;
      pending.set(id, { resolve: res, reject: rej });
      try {
        socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        pending.delete(id);
        rej(new Error(`CDP websocket send failed: ${error?.message || error}`));
      }
    });

    const evaluate = async (expression) => {
      const res = await send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (res.exceptionDetails) {
        throw new Error(JSON.stringify(res.exceptionDetails.exception || res.exceptionDetails));
      }
      return res.result?.value;
    };

    const evaluateJson = async (expression) => {
      const str = await evaluate(`Promise.resolve(${expression}).then((v) => JSON.stringify(v))`);
      return JSON.parse(str);
    };

    await send('Runtime.enable');
    await send('Log.enable');
    await send('Page.enable');
    await send('Network.enable');
    await send('Performance.enable');
    await send('HeapProfiler.enable');
    await send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });

    return {
      send,
      evaluate,
      evaluateJson,
      pageErrors,
      gpuValidationErrors,
      networkRequests,
      close: cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function readJsHeapAfterDualGc(session) {
  await session.send('HeapProfiler.collectGarbage');
  await sleep(60);
  await session.send('HeapProfiler.collectGarbage');
  await sleep(40);
  const { metrics } = await session.send('Performance.getMetrics');
  const heapEntry = (metrics || []).find((m) => m.name === 'JSHeapUsedSize');
  assert(heapEntry && typeof heapEntry.value === 'number', 'CDP Performance.getMetrics missing JSHeapUsedSize');
  return heapEntry.value;
}

async function prepareSite(chromePath) {
  assert(existsSync(chromePath), `Chrome missing at ${chromePath}`);
  assert(existsSync(WASM_PATH), `WASM missing at ${WASM_PATH}`);
  assert(existsSync(ASSETS_DIR), `R2 assets missing at ${ASSETS_DIR}`);
  assert(existsSync(FIXTURE_HTML), `Browser test fixture missing at ${FIXTURE_HTML}`);
  assert(existsSync(BASIS_DIR), `Three.js Basis directory missing at ${BASIS_DIR}`);

  await rm(TMP_ROOT, { recursive: true, force: true });
  await mkdir(SITE_ROOT, { recursive: true });

  await build({
    root: FIXTURE_DIR,
    base: './',
    publicDir: false,
    resolve: {
      alias: {
        '@fs01/renderer': resolve(ROOT, 'packages/renderer/src/index.ts'),
        '@fs01/protocol': resolve(ROOT, 'packages/protocol/src/index.ts'),
        '@fs01/web-runtime': resolve(ROOT, 'apps/web/src/runtime.ts'),
      },
    },
    build: {
      outDir: SITE_ROOT,
      emptyOutDir: true,
      target: 'es2022',
      sourcemap: true,
      rollupOptions: { input: FIXTURE_HTML },
    },
    worker: { format: 'es' },
    logLevel: 'warn',
  });

  await mkdir(resolve(SITE_ROOT, 'wasm'), { recursive: true });
  await copyFile(WASM_PATH, resolve(SITE_ROOT, 'wasm/fs01_wasm_bg.wasm'));
  await copyFile(WASM_PATH, resolve(SITE_ROOT, 'fs01_wasm_bg.wasm'));
  await cp(ASSETS_DIR, resolve(SITE_ROOT, 'assets'), { recursive: true });
  await mkdir(resolve(SITE_ROOT, 'basis'), { recursive: true });
  await cp(BASIS_DIR, resolve(SITE_ROOT, 'basis'), { recursive: true });
}

async function captureScreenshot(session, filePath) {
  await mkdir(dirname(filePath), { recursive: true });
  const res = await session.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
  await writeFile(filePath, Buffer.from(res.data, 'base64'));
  return filePath;
}

async function waitForR3Fixture(session) {
  for (let i = 0; i < 300; i += 1) {
    const ready = await session.evaluate('Boolean(window.__r3BrowserTest && window.__r3BrowserTest.ready)').catch(() => false);
    if (ready) return;
    await sleep(100);
  }
  throw new Error('window.__r3BrowserTest did not become ready');
}

function checkCanvas2dClean(cdp) {
  return (
    cdp.canvas2dContexts === 0 &&
    cdp.offscreen2dContexts === 0 &&
    cdp.canvas2dDrawCalls === 0 &&
    cdp.canvas2dTextureUploads === 0 &&
    cdp.canvas2dExportCalls === 0 &&
    cdp.canvas2dImageBitmaps === 0
  );
}

async function main() {
  const { screenshotDir, fallbackOnly } = parseArgs(process.argv.slice(2));
  const report = {
    ok: false,
    startedAt: new Date().toISOString(),
    metadata: collectHostMetadata(),
    browser: null,
    checks: [],
    primaryRun: null,
    fallbackRun: null,
    screenshots: {},
    http404Count: 0,
    fatal: null,
  };

  function check(name, ok, detail = null, ms = null) {
    report.checks.push(ms !== null ? { name, ok: Boolean(ok), ms, detail } : { name, ok: Boolean(ok), detail });
    const msTag = typeof ms === 'number' ? ` (${(ms / 1000).toFixed(1)}s)` : '';
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${msTag}${!ok && detail ? '  ' + JSON.stringify(detail) : ''}`);
    return Boolean(ok);
  }

  const chromePath = browserGate('verify-r3-renderer');
  let http = null;
  let chrome = null;
  try {
    await prepareSite(chromePath);
    http = await startStaticServer();

    const chromeVer = spawnSync(chromePath, ['--version'], { encoding: 'utf8' });
    report.browser = {
      binary: chromePath,
      cliVersion: chromeVer.status === 0 ? chromeVer.stdout.trim() : null,
    };

    if (!fallbackOnly) {
      // === RUN 1: Primary WebGPU + WebGL2 capable session ===
      chrome = await launchChromeSession({
        chromePath,
        flags: [
          '--enable-unsafe-webgpu',
          '--use-angle=vulkan',
          '--enable-features=Vulkan',
          '--use-vulkan=swiftshader',
          '--enable-unsafe-swiftshader',
        ],
        width: 1280,
        height: 720,
      });
      Object.assign(report.browser, await chrome.send('Browser.getVersion'));
      await chrome.send('Page.addScriptToEvaluateOnNewDocument', { source: CDP_INIT_SCRIPT });
      await chrome.send('Page.navigate', { url: `${http.origin}/` });
      await waitForR3Fixture(chrome);

      const primary = await chrome.evaluateJson('window.__r3BrowserTest.runAll()');
      report.metadata.gpuInfo = primary.gpuInfo || null;
      report.metadata.throttling = detectEnvironmentThrottling(primary.gpuInfo || null);

      // Record all granular checks from primaryRun
      for (const c of primary.checks || []) {
        check(c.name, c.ok, c.detail, typeof c.ms === 'number' ? c.ms : null);
      }

      // Capture the 4 mandatory 1280x720 screenshots and run Node zlib PNG IDAT pixel verification
      const shotSpecs = [
        { key: 'defaultOverview', file: 'r3-default-overview.png', fn: 'showDefaultOverview' },
        { key: 'xrayCutaway', file: 'r3-xray-cutaway.png', fn: 'showXrayCutaway' },
        { key: 'heavyBrakeFx', file: 'r3-heavy-brake-fx.png', fn: 'showHeavyBrakeFx' },
        { key: 'kerbSparksFx', file: 'r3-kerb-sparks-fx.png', fn: 'showKerbSparksFx' },
      ];
      const shotDigests = new Set();
      for (const spec of shotSpecs) {
        const state = await chrome.evaluateJson(`window.__r3BrowserTest.${spec.fn}()`);
        await sleep(120);
        const outPath = join(screenshotDir, spec.file);
        await captureScreenshot(chrome, outPath);
        const pixels = analyzePngPixels(outPath);
        shotDigests.add(pixels.pixelSha256);
        report.screenshots[spec.key] = { path: outPath, state, pixels };
        const pixelOk =
          pixels.width === 1280 &&
          pixels.height === 720 &&
          pixels.lumaStdDev >= 8 &&
          pixels.regionalContrast >= 4 &&
          pixels.maxGridContrast >= 12 &&
          pixels.lumaMean >= 6 &&
          pixels.lumaMean <= 245 &&
          (state?.triangles ?? 0) > 0;
        check(`screenshot/${spec.key}`, pixelOk, { path: outPath, pixels, state });
      }
      check('screenshot/all-four-distinct', shotDigests.size === shotSpecs.length, {
        uniqueDigests: Array.from(shotDigests),
      });

      // Balanced-preset prototype leak audit + 20->60 dual-GC heap slope (< 512 B/cycle).
      // Prime CDP dual-GC baseline before warmup (matching tools/test-wasm-browser.mjs) and run
      // before backendSwitch so WebGLBackend polymorphic feedback does not perturb WebGPU measurement.
      console.log('[R3] start r3-1/lifecycle-balanced-60x-dual-gc');
      await chrome.evaluateJson('window.__r3BrowserTest.prepareLifecycleAudit()');
      await readJsHeapAfterDualGc(chrome);
      await chrome.evaluateJson('window.__r3BrowserTest.runLifecycleCycles(20)');
      const heapAt20 = await readJsHeapAfterDualGc(chrome);
      console.log(`[R3] lifecycle warmup 20 cycles done, M_20=${heapAt20} B`);
      await chrome.evaluateJson('window.__r3BrowserTest.runLifecycleCycles(40)');
      const heapAt60 = await readJsHeapAfterDualGc(chrome);
      const lifecycleAudit = await chrome.evaluateJson('window.__r3BrowserTest.finishLifecycleAudit()');
      const heapDeltaBytes = heapAt60 - heapAt20;
      const heapSlopeBytesPerCycle = Number((heapDeltaBytes / 40).toFixed(2));
      console.log(
        `[R3] lifecycle 60 cycles done, M_60=${heapAt60} B, slope=${heapSlopeBytesPerCycle} B/cycle`,
      );
      const lifecycleFull = {
        ...lifecycleAudit,
        heapAt20Bytes: heapAt20,
        heapAt60Bytes: heapAt60,
        heapDeltaBytes,
        heapSlopeBytesPerCycle,
      };
      check(
        'r3-1/lifecycle-balanced-60x-zero-leaks',
        lifecycleAudit?.ok === true &&
          lifecycleAudit?.maxLeak === 0 &&
          lifecycleAudit?.protoActiveDelta?.total === 0 &&
          lifecycleAudit?.domNodeDelta === 0 &&
          lifecycleAudit?.eventListenerDelta === 0,
        lifecycleFull,
      );
      check(
        'r3-1/lifecycle-20-to-60-dual-gc-heap-slope-lt-512',
        Number.isFinite(heapSlopeBytesPerCycle) && heapSlopeBytesPerCycle < 512,
        { heapAt20Bytes: heapAt20, heapAt60Bytes: heapAt60, heapDeltaBytes, heapSlopeBytesPerCycle },
      );

      // Backend switch parity check (webgpu -> webgl2 -> webgpu with shadows active)
      const backendSwitch = await chrome.evaluateJson('window.__r3BrowserTest.runBackendSwitchCheck()');
      check('r3-1/backend-switch-webgpu-webgl2-webgpu', backendSwitch?.ok === true, backendSwitch);

      // Snapshot CDP instrumentation at END of Primary Run (after screenshots, backendSwitch, lifecycle!)
      const cdpInst = await chrome.evaluateJson('window.__r3CdpInstrumentation');
      report.primaryRun = {
        result: primary,
        backendSwitch,
        lifecycle60x: lifecycleFull,
        cdpInstrumentation: cdpInst,
      };

      check('cdp/canvas2d-zero', checkCanvas2dClean(cdpInst), cdpInst);
      check(
        'cdp/webgpu-canvas-configs-compliant',
        Array.isArray(cdpInst.webgpuCanvasConfigs) &&
          cdpInst.webgpuCanvasConfigs.length > 0 &&
          cdpInst.webgpuCanvasConfigs.every((c) => c && c.alphaMode === 'opaque'),
        { count: cdpInst.webgpuCanvasConfigs?.length ?? 0, configs: cdpInst.webgpuCanvasConfigs },
      );
      check(
        'cdp/webgl2-attributes-compliant',
        Array.isArray(cdpInst.webgl2Attributes) &&
          cdpInst.webgl2Attributes.length > 0 &&
          cdpInst.webgl2Attributes.every((a) => a && a.alpha === false && a.preserveDrawingBuffer === false),
        { count: cdpInst.webgl2Attributes?.length ?? 0, webgl2: cdpInst.webgl2Attributes },
      );

      const externalUrls = chrome.networkRequests.filter(
        (u) => !u.startsWith(http.origin) && !u.startsWith('blob:' + http.origin) && !u.startsWith('data:') && !u.startsWith('about:'),
      );
      check('network/zero-external-requests', externalUrls.length === 0, externalUrls);
      check('browser/zero-page-errors-primary', chrome.pageErrors.length === 0 && (primary.windowErrors || []).length === 0, {
        cdp: chrome.pageErrors,
        window: primary.windowErrors,
      });
      check('webgpu/zero-dawn-validation-errors', chrome.gpuValidationErrors.length === 0, {
        count: chrome.gpuValidationErrors.length,
        samples: chrome.gpuValidationErrors,
      });

      await chrome.close();
      chrome = null;
    }

    // === RUN 2: WebGL2-only automatic fallback session (no --enable-unsafe-webgpu) ===
    chrome = await launchChromeSession({
      chromePath,
      flags: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'],
      width: 1280,
      height: 720,
      timeoutMs: 300000,
    });
    await chrome.send('Page.addScriptToEvaluateOnNewDocument', { source: CDP_INIT_SCRIPT });
    await chrome.send('Page.navigate', { url: `${http.origin}/?fallback` });
    await waitForR3Fixture(chrome);

    const fallback = await chrome.evaluateJson('window.__r3BrowserTest.runFallbackSmoke()');
    const fallbackCdp = await chrome.evaluateJson('window.__r3CdpInstrumentation');
    report.fallbackRun = { result: fallback, cdpInstrumentation: fallbackCdp };
    for (const c of fallback.checks || []) {
      check(`fallback/${c.name}`, c.ok, c.detail);
    }
    check('fallback/cdp-canvas2d-zero', checkCanvas2dClean(fallbackCdp), fallbackCdp);
    check(
      'fallback/cdp-webgl2-attributes-compliant',
      Array.isArray(fallbackCdp.webgl2Attributes) &&
        fallbackCdp.webgl2Attributes.length > 0 &&
        fallbackCdp.webgl2Attributes.every((a) => a && a.alpha === false && a.preserveDrawingBuffer === false),
      { count: fallbackCdp.webgl2Attributes?.length ?? 0, webgl2: fallbackCdp.webgl2Attributes },
    );
    check('fallback/zero-page-errors', chrome.pageErrors.length === 0 && (fallback.windowErrors || []).length === 0, {
      cdp: chrome.pageErrors,
      window: fallback.windowErrors,
    });

    const http404Requests = http.serverRequests.filter((r) => r.status === 404);
    report.http404Count = http404Requests.length;
    check('network/zero-http-404', http404Requests.length === 0, {
      count: http404Requests.length,
      requests: http404Requests,
    });

    await chrome.close();
    chrome = null;
  } catch (error) {
    report.fatal = errorInfo(error);
    console.error('FATAL', JSON.stringify(report.fatal));
  } finally {
    if (chrome) await chrome.close().catch(() => {});
    if (http) await http.close().catch(() => {});
    report.finishedAt = new Date().toISOString();
    report.ok = !report.fatal && report.checks.length > 0 && report.checks.every((c) => c.ok);
    await mkdir(dirname(REPORT_PATH), { recursive: true });
    await writeFile(REPORT_PATH, JSON.stringify(report, null, 2) + '\n');
    console.log(`REPORT ${REPORT_PATH}`);
    console.log(`RESULT ${report.ok ? 'PASS' : 'FAIL'}`);
    process.exitCode = report.ok ? 0 : 1;
  }
}

main();
