#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { copyFile, cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import { launchCdpSession } from './lib/cdp.mjs';
import {
  SWIFTSHADER_WEBGL_FLAGS,
  browserGate,
  getChromeCliVersion,
  getGpuFlags,
  sleep,
} from './lib/chrome.mjs';
import {
  assert,
  collectHostMetadata,
  createGateRecorder,
  detectEnvironmentThrottling,
  errorInfo,
  writeJsonReport,
} from './lib/gate-report.mjs';
import { startStaticServer as startLocalStaticServer } from './lib/static-server.mjs';

const require = createRequire(import.meta.url);
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const TMP_ROOT = resolve(ROOT, 'target/.tmp-review/r3-renderer');
const SITE_ROOT = resolve(TMP_ROOT, 'site');
const REPORT_PATH = resolve(ROOT, 'target/.tmp-review/r3-renderer-report.json');
const WASM_PATH = resolve(ROOT, 'crates/fs01-wasm/pkg/fs01_wasm_bg.wasm');
const WASM_BG_JS_PATH = resolve(ROOT, 'crates/fs01-wasm/pkg/fs01_wasm_bg.js');
const ASSETS_DIR = resolve(ROOT, 'packages/asset-pipeline/assets');
const FIXTURE_DIR = resolve(ROOT, 'packages/renderer/test/browser');
const FIXTURE_HTML = resolve(FIXTURE_DIR, 'index.html');
const DEFAULT_SCREENSHOT_DIR = resolve(ROOT, 'target/.tmp-review/r3-screenshots');
const LIFECYCLE_SESSION_JS_FLAGS = '--max-opt=1';
const MIN_PARALLEL_SESSION_CPUS = 8;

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

function isTruthyEnvFlag(value) {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

export function parseArgs(argv = [], env = process.env) {
  const safeArgv = Array.isArray(argv) ? argv : [];
  const safeEnv = env || {};
  let screenshotDir = DEFAULT_SCREENSHOT_DIR;
  let fallbackOnly = false;
  let requireHwGpu = isTruthyEnvFlag(safeEnv.FS_REQUIRE_HW_GPU);
  let serialSessions = isTruthyEnvFlag(safeEnv.FS01_R3_SERIAL);
  let parallelSessions = isTruthyEnvFlag(safeEnv.FS01_R3_PARALLEL);
  for (let i = 0; i < safeArgv.length; i += 1) {
    if (safeArgv[i] === '--screenshot-dir' && safeArgv[i + 1]) {
      screenshotDir = resolve(safeArgv[i + 1]);
      i += 1;
    } else if (safeArgv[i] === '--fallback-only') {
      fallbackOnly = true;
    } else if (safeArgv[i] === '--require-hw-gpu') {
      requireHwGpu = true;
    } else if (safeArgv[i] === '--serial-sessions') {
      serialSessions = true;
    } else if (safeArgv[i] === '--parallel-sessions') {
      parallelSessions = true;
    }
  }
  return { screenshotDir, fallbackOnly, requireHwGpu, serialSessions, parallelSessions };
}

export function resolveR3SessionConcurrency({
  argv = process.argv.slice(2),
  env = process.env,
  requireHwGpu = false,
  fallbackOnly = false,
  cpuCount = availableParallelism(),
} = {}) {
  const safeArgv = Array.isArray(argv) ? argv : [];
  const safeEnv = env || {};
  if (
    requireHwGpu === true
    || fallbackOnly === true
    || safeArgv.includes('--serial-sessions')
    || safeArgv.includes('--require-hw-gpu')
    || safeArgv.includes('--hw-gpu')
    || safeArgv.includes('--fallback-only')
    || isTruthyEnvFlag(safeEnv.FS01_R3_SERIAL)
    || isTruthyEnvFlag(safeEnv.FS_REQUIRE_HW_GPU)
    || isTruthyEnvFlag(safeEnv.FS_USE_HW_GPU)
  ) {
    return 1;
  }
  if (
    safeArgv.includes('--parallel-sessions')
    || isTruthyEnvFlag(safeEnv.FS01_R3_PARALLEL)
  ) {
    return 2;
  }
  const effectiveCpu = Number.isFinite(cpuCount) && cpuCount > 0 ? Math.floor(cpuCount) : 1;
  if (
    isTruthyEnvFlag(safeEnv.CI)
    || isTruthyEnvFlag(safeEnv.GITHUB_ACTIONS)
    || effectiveCpu < MIN_PARALLEL_SESSION_CPUS
  ) {
    return 1;
  }
  return 2;
}

export function evaluateHardwareGpuGate({
  requireHwGpu,
  fallbackOnly = false,
  primaryIsSoftwareRaster = false,
  timingCheck = null,
}) {
  if (!requireHwGpu) {
    return { ok: true, status: 'NOT_REQUIRED', reason: null };
  }
  if (fallbackOnly) {
    return {
      ok: false,
      status: 'FAIL',
      reason: '--require-hw-gpu / FS_REQUIRE_HW_GPU=1 conflicts with --fallback-only',
    };
  }
  if (primaryIsSoftwareRaster) {
    return {
      ok: false,
      status: 'FAIL',
      reason: '--require-hw-gpu / FS_REQUIRE_HW_GPU=1 rejected software rasterizer adapter',
    };
  }
  const gateStatus = timingCheck?.detail?.hardwareGpuGateStatus ?? null;
  const gpuFrame = timingCheck?.detail?.balanced1080p?.gpuFrame ?? null;
  const samples = typeof gpuFrame?.samples === 'number' ? gpuFrame.samples : 0;
  const p95Ms = typeof gpuFrame?.p95Ms === 'number' ? gpuFrame.p95Ms : null;
  if (!timingCheck || timingCheck.ok !== true || gateStatus !== 'PASS') {
    return {
      ok: false,
      status: 'FAIL',
      reason: `--require-hw-gpu / FS_REQUIRE_HW_GPU=1 requires hardwareGpuGateStatus=PASS (got ${JSON.stringify(gateStatus)})`,
    };
  }
  if (gpuFrame === null || samples < 30) {
    return {
      ok: false,
      status: 'FAIL',
      reason: `--require-hw-gpu / FS_REQUIRE_HW_GPU=1 requires >= 30 GPU timer-query samples (got ${samples})`,
    };
  }
  if (p95Ms === null || p95Ms > 3.5) {
    return {
      ok: false,
      status: 'FAIL',
      reason: `--require-hw-gpu / FS_REQUIRE_HW_GPU=1 exceeded 3.5 ms p95 budget (got ${p95Ms} ms)`,
    };
  }
  return { ok: true, status: 'PASS', reason: null };
}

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
  return startLocalStaticServer(SITE_ROOT, {
    cacheFiles: true,
    cacheControl: (pathname) => (
      pathname.startsWith('/assets/') || pathname.startsWith('/basis/')
        ? 'public, max-age=3600, immutable'
        : 'no-store'
    ),
    logNotFound: true,
  });
}

async function launchChromeSession({
  chromePath,
  flags,
  extraFlags = [],
  width = 1280,
  height = 720,
  timeoutMs = 1500000,
  cleanups = null,
  onTimeout = null,
  isAborted = null,
}) {
  if (isAborted && isAborted()) {
    throw new Error('R3 session aborted before launch');
  }
  const gpuValidationErrors = [];
  let timeoutTimer = null;
  let timeoutError = null;
  let closePromise = null;
  let rawSession = null;

  const closeSession = () => {
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    if (!rawSession) {
      if (cleanups) cleanups.delete(closeSession);
      return Promise.resolve();
    }
    if (!closePromise) {
      closePromise = Promise.resolve()
        .then(() => rawSession.close())
        .finally(() => {
          if (cleanups) cleanups.delete(closeSession);
        });
    }
    return closePromise;
  };

  if (typeof timeoutMs === 'number' && timeoutMs > 0) {
    timeoutTimer = setTimeout(() => {
      timeoutError = new Error(`FATAL R3 verifier timed out after ${timeoutMs}ms`);
      console.error(timeoutError.message);
      if (onTimeout) {
        onTimeout(timeoutError);
      } else {
        void closeSession();
      }
    }, timeoutMs);
  }

  try {
    rawSession = await launchCdpSession({
      chromePath,
      profilePrefix: 'fs-r3-chrome-',
      width,
      height,
      flags,
      extraFlags,
      cleanups,
      stderrLimit: 8000,
      devToolsPortAttempts: 100,
      targetAttempts: 80,
      timeoutMs: null,
      timeoutMessage: `FATAL R3 verifier timed out after ${timeoutMs}ms`,
      enableRuntime: true,
      enableLog: true,
      enablePage: true,
      enableNetwork: true,
      enablePerformance: true,
      enableHeapProfiler: true,
      autoAttachWorkers: false,
      emulateViewport: true,
      emulateMobile: false,
      mergeConsoleIntoPageErrors: true,
      onStderrLine: (trimmed) => {
        if (/GPUDevice:|Invalid CommandBuffer|RenderPipeline.*not compatible|Validation error/i.test(trimmed)) {
          if (gpuValidationErrors.length < 20) gpuValidationErrors.push(trimmed);
        }
        if (/error|fatal|dawn|vulkan|gpu|device|lost|crash|assert/i.test(trimmed)) {
          console.log('[CHROME STDERR]', trimmed);
        }
      },
      onEvent: (msg) => {
        if (msg.method === 'Log.entryAdded') {
          const e = msg.params?.entry;
          console.log('[CHROME LOG]', e?.level, e?.source, e?.text);
        } else if (msg.method === 'Runtime.exceptionThrown') {
          const txt = msg.params?.exceptionDetails?.text || 'exception';
          console.log('[CHROME EXC]', txt, msg.params?.exceptionDetails?.exception?.description || '');
        } else if (msg.method === 'Runtime.consoleAPICalled') {
          const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
          if (msg.params?.type === 'error') {
            console.log('[CHROME ERR]', text);
          } else if (text.startsWith('[R3]')) {
            console.log(text);
          } else if (msg.params?.type === 'warning') {
            console.log('[CHROME WARN]', text);
          }
        }
      },
    });
  } catch (error) {
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    throw timeoutError || error;
  }

  if (cleanups) {
    cleanups.add(closeSession);
  }

  if (timeoutError || (isAborted && isAborted())) {
    await closeSession();
    throw timeoutError || new Error('R3 session aborted after launch');
  }

  return {
    ...rawSession,
    gpuValidationErrors,
    close: closeSession,
    getTimeoutError: () => timeoutError,
  };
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

async function buildFixtureBundle() {
  const { build } = await import('vite');
  await build({
    root: FIXTURE_DIR,
    base: './',
    publicDir: false,
    resolve: {
      alias: {
        '@fs01/renderer': resolve(ROOT, 'packages/renderer/src/index.ts'),
        '@fs01/protocol': resolve(ROOT, 'packages/protocol/src/index.ts'),
        '@fs01/wasm-bg': WASM_BG_JS_PATH,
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
}

async function runBuildSiteSubprocess() {
  await new Promise((resolveBuild, rejectBuild) => {
    const child = spawn(process.execPath, [SCRIPT_PATH, '--build-site-only'], {
      cwd: ROOT,
      stdio: 'inherit',
    });
    const onSigInt = () => {
      try { child.kill('SIGTERM'); } catch {}
    };
    const onSigTerm = () => {
      try { child.kill('SIGTERM'); } catch {}
    };
    process.once('SIGINT', onSigInt);
    process.once('SIGTERM', onSigTerm);
    const cleanupSignals = () => {
      process.removeListener('SIGINT', onSigInt);
      process.removeListener('SIGTERM', onSigTerm);
    };
    child.once('error', (err) => {
      cleanupSignals();
      rejectBuild(err);
    });
    child.once('exit', (code, signal) => {
      cleanupSignals();
      if (code === 0) {
        resolveBuild();
      } else {
        rejectBuild(new Error(`R3 fixture build subprocess failed (${signal || `exit ${code}`})`));
      }
    });
  });
}

async function prepareSite(chromePath) {
  const basisDir = resolveBasisDir();
  assert(existsSync(chromePath), `Chrome missing at ${chromePath}`);
  assert(existsSync(WASM_PATH), `WASM missing at ${WASM_PATH}`);
  assert(existsSync(WASM_BG_JS_PATH), `WASM JS glue missing at ${WASM_BG_JS_PATH}`);
  assert(existsSync(ASSETS_DIR), `R2 assets missing at ${ASSETS_DIR}`);
  assert(existsSync(FIXTURE_HTML), `Browser test fixture missing at ${FIXTURE_HTML}`);
  assert(existsSync(basisDir), `Three.js Basis directory missing at ${basisDir}`);

  await rm(TMP_ROOT, { recursive: true, force: true });
  await mkdir(SITE_ROOT, { recursive: true });
  await runBuildSiteSubprocess();

  await mkdir(resolve(SITE_ROOT, 'wasm'), { recursive: true });
  await copyFile(WASM_PATH, resolve(SITE_ROOT, 'wasm/fs01_wasm_bg.wasm'));
  await copyFile(WASM_PATH, resolve(SITE_ROOT, 'fs01_wasm_bg.wasm'));
  await cp(ASSETS_DIR, resolve(SITE_ROOT, 'assets'), { recursive: true });
  await mkdir(resolve(SITE_ROOT, 'basis'), { recursive: true });
  await cp(basisDir, resolve(SITE_ROOT, 'basis'), { recursive: true });
}

async function captureScreenshot(session, filePath) {
  await mkdir(dirname(filePath), { recursive: true });
  const res = await session.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
  await writeFile(filePath, Buffer.from(res.data, 'base64'));
  return filePath;
}

async function waitForR3Fixture(session, isAborted = null) {
  for (let i = 0; i < 300; i += 1) {
    if (isAborted && isAborted()) {
      throw new Error('R3 session aborted while waiting for fixture');
    }
    const ready = await session.evaluate('Boolean(window.__r3BrowserTest && window.__r3BrowserTest.ready)').catch(() => false);
    if (ready) return;
    if (isAborted && isAborted()) {
      throw new Error('R3 session aborted while waiting for fixture');
    }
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

const SOFTWARE_ADAPTER_PATTERN = /swiftshader|llvmpipe|softpipe|lavapipe|microsoft basic render|warp|subzero|cpu/i;

function isSoftwareRasterAdapter(gpuInfo) {
  const info = gpuInfo?.adapter?.info;
  if (info?.isFallbackAdapter === true) return true;
  const fields = [
    info?.vendor,
    info?.architecture,
    info?.device,
    info?.description,
    gpuInfo?.webgl2?.unmaskedRenderer,
  ].filter((v) => typeof v === 'string' && v.length > 0).join(' ');
  return SOFTWARE_ADAPTER_PATTERN.test(fields);
}

function isSoftwareRasterTimingOnlyError(detail) {
  const msg = typeof detail === 'string'
    ? detail
    : JSON.stringify(detail ?? '');
  return /hardware GPU p95 .* > 3\.5 ms/i.test(msg);
}

function isSweepHardCorrectnessOk(c) {
  return (
    c.ok === true
    && typeof c.detail?.geometryBuildsBefore === 'number'
    && c.detail?.geometryBuildsAfter === c.detail.geometryBuildsBefore
    && c.detail?.raycasterCalls === 0
    && Array.isArray(c.detail?.sweepGpuDraws)
    && c.detail.sweepGpuDraws.length > 0
    && c.detail.sweepGpuDraws.every((d) => typeof d === 'number' && d > 0)
  );
}

function isDrawCallsHardCorrectnessOk(c) {
  return (
    c.ok === true
    && typeof c.detail?.normalVisible === 'number'
    && c.detail.normalVisible > 0
    && c.detail.normalVisible <= 28
    && typeof c.detail?.normalBreakdown?.mainScene === 'number'
    && c.detail.normalBreakdown.mainScene > 0
    && c.detail.normalBreakdown.mainScene <= 28
    && typeof c.detail?.normalGpu?.mainSceneDraws === 'number'
    && c.detail.normalGpu.mainSceneDraws > 0
    && c.detail.normalGpu.mainSceneDraws <= 28
    && typeof c.detail?.normalGpu?.totalDraws === 'number'
    && c.detail.normalGpu.totalDraws > 0
    && typeof c.detail?.xrayVisible === 'number'
    && c.detail.xrayVisible > 0
    && c.detail.xrayVisible <= 28
    && typeof c.detail?.xrayBreakdown?.mainScene === 'number'
    && c.detail.xrayBreakdown.mainScene > 0
    && c.detail.xrayBreakdown.mainScene <= 28
    && typeof c.detail?.xrayGpu?.mainSceneDraws === 'number'
    && c.detail.xrayGpu.mainSceneDraws > 0
    && c.detail.xrayGpu.mainSceneDraws <= 28
    && typeof c.detail?.xrayGpu?.totalDraws === 'number'
    && c.detail.xrayGpu.totalDraws > 0
  );
}

function filterExternalUrls(networkRequests, origin) {
  return networkRequests.filter(
    (u) => !u.startsWith(origin) && !u.startsWith('blob:' + origin) && !u.startsWith('data:') && !u.startsWith('about:'),
  );
}

function createBufferedRecorder() {
  const entries = [];
  return {
    entries,
    check(name, ok, detail = null, ms = null) {
      entries.push({ kind: 'check', name, ok, detail, ms });
    },
    telemetry(name, withinRef, detail = null, ms = null) {
      entries.push({ kind: 'telemetry', name, withinRef, detail, ms });
    },
  };
}

function replayBufferedEntries(entries, check, recordTelemetry) {
  for (const entry of entries) {
    if (entry.kind === 'check') {
      check(entry.name, entry.ok, entry.detail, entry.ms);
    } else if (entry.kind === 'telemetry') {
      recordTelemetry(entry.name, entry.withinRef, entry.detail, entry.ms);
    }
  }
}

async function runPrimarySession({
  chromePath,
  primaryGpuFlags,
  origin,
  screenshotDir,
  requireHwGpu,
  fallbackOnly,
  activeCleanups,
  onTimeout,
  isAborted,
}) {
  const buffer = createBufferedRecorder();
  const screenshots = {};
  let session = null;
  try {
    session = await launchChromeSession({
      chromePath,
      flags: primaryGpuFlags,
      width: 1280,
      height: 720,
      cleanups: activeCleanups,
      onTimeout,
      isAborted,
    });
    const browserVersion = await session.send('Browser.getVersion');
    await session.send('Page.addScriptToEvaluateOnNewDocument', { source: CDP_INIT_SCRIPT });
    await session.send('Page.navigate', { url: `${origin}/` });
    await waitForR3Fixture(session, isAborted);

    const primary = await session.evaluateJson('window.__r3BrowserTest.runAll()');
    const primaryIsSoftwareRaster = isSoftwareRasterAdapter(primary.gpuInfo);
    const primaryChecks = Array.isArray(primary?.checks) ? primary.checks : [];

    buffer.check(
      'r3/primary-run-ok-and-nonempty',
      primary?.ok === true && primaryChecks.length > 0,
      {
        ok: primary?.ok ?? null,
        checkCount: primaryChecks.length,
        softwareRaster: primaryIsSoftwareRaster,
      },
    );

    for (const c of primaryChecks) {
      const ms = typeof c.ms === 'number' ? c.ms : null;
      if (
        !requireHwGpu
        && primaryIsSoftwareRaster
        && !c.ok
        && c.name === 'r3-3/quality-presets-and-timing'
        && isSoftwareRasterTimingOnlyError(c.detail)
      ) {
        buffer.telemetry(c.name, false, c.detail, ms);
      } else if (c.name === 'r3-2/dynamic-dimension-sweep-zero-cpu-rebuild') {
        buffer.check(c.name, isSweepHardCorrectnessOk(c), c.detail, ms);
        if (c.ok && Array.isArray(c.detail?.updateTimesMs)) {
          buffer.telemetry(`${c.name}:timing`, true, { updateTimesMs: c.detail.updateTimesMs }, ms);
        }
      } else if (c.name === 'r3-2/draw-calls-normal-and-xray-le-28') {
        buffer.check(c.name, isDrawCallsHardCorrectnessOk(c), c.detail, ms);
        if (c.ok && c.detail) {
          buffer.telemetry(`${c.name}:breakdown`, true, {
            normalBreakdown: c.detail.normalBreakdown ?? null,
            xrayBreakdown: c.detail.xrayBreakdown ?? null,
            normalGpu: c.detail.normalGpu ?? null,
            xrayGpu: c.detail.xrayGpu ?? null,
          }, ms);
        }
      } else {
        buffer.check(c.name, c.ok, c.detail, ms);
        if (c.ok && c.name === 'r3-3/quality-presets-and-timing' && c.detail?.balanced1080p) {
          buffer.telemetry(`${c.name}:timing`, true, {
            hardwareGpuGateStatus: c.detail.hardwareGpuGateStatus ?? null,
            cpuSubmit: c.detail.balanced1080p.cpuSubmit ?? null,
            gpuFrame: c.detail.balanced1080p.gpuFrame ?? null,
          }, ms);
        }
      }
    }

    if (requireHwGpu) {
      const timingCheck = primaryChecks.find((c) => c.name === 'r3-3/quality-presets-and-timing') ?? null;
      const hwGate = evaluateHardwareGpuGate({
        requireHwGpu,
        fallbackOnly,
        primaryIsSoftwareRaster,
        timingCheck,
      });
      buffer.check('r3/require-hw-gpu', hwGate.ok, {
        ...hwGate,
        softwareRaster: primaryIsSoftwareRaster,
        hardwareGpuGateStatus: timingCheck?.detail?.hardwareGpuGateStatus ?? null,
        gpuFrame: timingCheck?.detail?.balanced1080p?.gpuFrame ?? null,
      });
    }

    const shotSpecs = [
      { key: 'defaultOverview', file: 'r3-default-overview.png', fn: 'showDefaultOverview' },
      { key: 'xrayCutaway', file: 'r3-xray-cutaway.png', fn: 'showXrayCutaway' },
      { key: 'bottomView', file: 'r3-bottom-view.png', fn: 'showBottomView' },
      { key: 'heavyBrakeFx', file: 'r3-heavy-brake-fx.png', fn: 'showHeavyBrakeFx' },
      { key: 'kerbSparksFx', file: 'r3-kerb-sparks-fx.png', fn: 'showKerbSparksFx' },
    ];
    const shotDigests = new Set();
    for (const spec of shotSpecs) {
      if (isAborted && isAborted()) {
        throw new Error('R3 primary session aborted during screenshots');
      }
      const state = await session.evaluateJson(`window.__r3BrowserTest.${spec.fn}()`);
      await sleep(120);
      const outPath = join(screenshotDir, spec.file);
      await captureScreenshot(session, outPath);
      const pixels = analyzePngPixels(outPath);
      shotDigests.add(pixels.pixelSha256);
      screenshots[spec.key] = { path: outPath, state, pixels };
      const bottomExtraOk =
        spec.key !== 'bottomView' ||
        (state?.projection === 'orthographic' &&
          Array.isArray(state?.cameraPosition) &&
          state.cameraPosition[1] < 0 &&
          state?.gridDatumFrontSide === true &&
          state?.shakerDiscsVisible === true &&
          state?.contactVectorsVisible === true &&
          pixels.nonDarkPixelRatio >= 0.03);
      const pixelOk =
        pixels.width === 1280 &&
        pixels.height === 720 &&
        pixels.lumaStdDev >= 8 &&
        pixels.regionalContrast >= 4 &&
        pixels.maxGridContrast >= 12 &&
        pixels.lumaMean >= 6 &&
        pixels.lumaMean <= 245 &&
        (state?.triangles ?? 0) > 0 &&
        bottomExtraOk;
      buffer.check(`screenshot/${spec.key}`, pixelOk, { path: outPath, pixels, state });
    }
    buffer.check('screenshot/all-distinct', shotDigests.size === shotSpecs.length, {
      expectedCount: shotSpecs.length,
      uniqueDigests: Array.from(shotDigests),
    });

    const backendSwitch = await session.evaluateJson('window.__r3BrowserTest.runBackendSwitchCheck()');
    buffer.check('r3-1/backend-switch-webgpu-webgl2-webgpu', backendSwitch?.ok === true, backendSwitch);

    const cdpInst = await session.evaluateJson('window.__r3CdpInstrumentation');
    const externalUrls = filterExternalUrls(session.networkRequests, origin);
    const pageErrors = [...session.pageErrors];
    const serverErrors = [...session.serverErrors];
    const gpuValidationErrors = [...session.gpuValidationErrors];

    return {
      browserVersion,
      primary,
      backendSwitch,
      screenshots,
      cdpInst,
      externalUrls,
      pageErrors,
      serverErrors,
      gpuValidationErrors,
      entries: buffer.entries,
    };
  } catch (error) {
    throw session?.getTimeoutError?.() || error;
  } finally {
    if (session) await session.close().catch(() => {});
  }
}

async function runLifecycleSession({
  chromePath,
  primaryGpuFlags,
  origin,
  activeCleanups,
  onTimeout,
  isAborted,
}) {
  const buffer = createBufferedRecorder();
  let session = null;
  try {
    session = await launchChromeSession({
      chromePath,
      flags: primaryGpuFlags,
      extraFlags: [`--js-flags=${LIFECYCLE_SESSION_JS_FLAGS}`],
      width: 1280,
      height: 720,
      timeoutMs: 900000,
      cleanups: activeCleanups,
      onTimeout,
      isAborted,
    });
    await session.send('Page.addScriptToEvaluateOnNewDocument', { source: CDP_INIT_SCRIPT });
    await session.send('Page.navigate', { url: `${origin}/?lifecycle` });
    await waitForR3Fixture(session, isAborted);

    console.log(`[R3] start r3-1/lifecycle-balanced-60x-dual-gc (dedicated session --js-flags=${LIFECYCLE_SESSION_JS_FLAGS})`);
    await session.evaluateJson('window.__r3BrowserTest.prepareLifecycleAudit()');
    await readJsHeapAfterDualGc(session);
    await session.evaluateJson('window.__r3BrowserTest.runLifecycleCycles(20)');
    const heapAt20 = await readJsHeapAfterDualGc(session);
    console.log(`[R3] lifecycle warmup 20 cycles done, M_20=${heapAt20} B`);
    await session.evaluateJson('window.__r3BrowserTest.runLifecycleCycles(40)');
    const heapAt60 = await readJsHeapAfterDualGc(session);
    const lifecycleAudit = await session.evaluateJson('window.__r3BrowserTest.finishLifecycleAudit()');
    const cdpInst = await session.evaluateJson('window.__r3CdpInstrumentation');
    const externalUrls = filterExternalUrls(session.networkRequests, origin);
    const pageErrors = [...session.pageErrors];
    const serverErrors = [...session.serverErrors];
    const gpuValidationErrors = [...session.gpuValidationErrors];

    const heapDeltaBytes = heapAt60 - heapAt20;
    const heapSlopeBytesPerCycle = Number((heapDeltaBytes / 40).toFixed(2));
    console.log(
      `[R3] lifecycle 60 cycles done, M_60=${heapAt60} B, slope=${heapSlopeBytesPerCycle} B/cycle`,
    );
    const lifecycleFull = {
      ...lifecycleAudit,
      lifecycleSessionJsFlags: LIFECYCLE_SESSION_JS_FLAGS,
      heapAt20Bytes: heapAt20,
      heapAt60Bytes: heapAt60,
      heapDeltaBytes,
      heapSlopeBytesPerCycle,
    };
    buffer.check(
      'r3-1/lifecycle-balanced-60x-zero-leaks',
      lifecycleAudit?.ok === true &&
        lifecycleAudit?.maxLeak === 0 &&
        lifecycleAudit?.protoActiveDelta?.total === 0 &&
        lifecycleAudit?.domNodeDelta === 0 &&
        lifecycleAudit?.eventListenerDelta === 0,
      lifecycleFull,
    );
    buffer.check(
      'r3-1/lifecycle-20-to-60-dual-gc-heap-slope-lt-512',
      Number.isFinite(heapSlopeBytesPerCycle) && heapSlopeBytesPerCycle < 512,
      {
        lifecycleSessionJsFlags: LIFECYCLE_SESSION_JS_FLAGS,
        heapAt20Bytes: heapAt20,
        heapAt60Bytes: heapAt60,
        heapDeltaBytes,
        heapSlopeBytesPerCycle,
      },
    );

    return {
      lifecycleFull,
      cdpInst,
      externalUrls,
      pageErrors,
      serverErrors,
      gpuValidationErrors,
      entries: buffer.entries,
    };
  } catch (error) {
    throw session?.getTimeoutError?.() || error;
  } finally {
    if (session) await session.close().catch(() => {});
  }
}

async function runFallbackSession({
  chromePath,
  origin,
  activeCleanups,
  onTimeout,
  isAborted,
}) {
  const buffer = createBufferedRecorder();
  let session = null;
  try {
    session = await launchChromeSession({
      chromePath,
      flags: [...SWIFTSHADER_WEBGL_FLAGS],
      width: 1280,
      height: 720,
      timeoutMs: 300000,
      cleanups: activeCleanups,
      onTimeout,
      isAborted,
    });
    await session.send('Page.addScriptToEvaluateOnNewDocument', { source: CDP_INIT_SCRIPT });
    await session.send('Page.navigate', { url: `${origin}/?fallback` });
    await waitForR3Fixture(session, isAborted);

    const fallback = await session.evaluateJson('window.__r3BrowserTest.runFallbackSmoke()');
    const fallbackCdp = await session.evaluateJson('window.__r3CdpInstrumentation');
    const fallbackPageErrors = [...session.pageErrors];
    const fallbackServerErrors = [...session.serverErrors];
    const fallbackIsSoftwareRaster = isSoftwareRasterAdapter(fallback.gpuInfo);
    const fallbackChecks = Array.isArray(fallback?.checks) ? fallback.checks : [];

    buffer.check(
      'fallback/run-ok-and-nonempty',
      fallback?.ok === true && fallbackChecks.length > 0,
      {
        ok: fallback?.ok ?? null,
        checkCount: fallbackChecks.length,
        softwareRaster: fallbackIsSoftwareRaster,
      },
    );
    for (const c of fallbackChecks) {
      if (fallbackIsSoftwareRaster && !c.ok && isSoftwareRasterTimingOnlyError(c.detail)) {
        buffer.telemetry(`fallback/${c.name}`, false, c.detail);
      } else {
        buffer.check(`fallback/${c.name}`, c.ok, c.detail);
      }
    }
    buffer.check('fallback/cdp-canvas2d-zero', checkCanvas2dClean(fallbackCdp), fallbackCdp);
    buffer.check(
      'fallback/cdp-webgl2-attributes-compliant',
      Array.isArray(fallbackCdp.webgl2Attributes) &&
        fallbackCdp.webgl2Attributes.length > 0 &&
        fallbackCdp.webgl2Attributes.every((a) => a && a.alpha === false && a.preserveDrawingBuffer === false),
      { count: fallbackCdp.webgl2Attributes?.length ?? 0, webgl2: fallbackCdp.webgl2Attributes },
    );
    buffer.check(
      'fallback/zero-page-errors',
      fallbackPageErrors.length === 0
        && fallbackServerErrors.length === 0
        && (fallback.windowErrors || []).length === 0,
      {
        cdp: fallbackPageErrors,
        server: fallbackServerErrors,
        window: fallback.windowErrors,
      },
    );

    return {
      fallback,
      fallbackCdp,
      entries: buffer.entries,
    };
  } catch (error) {
    throw session?.getTimeoutError?.() || error;
  } finally {
    if (session) await session.close().catch(() => {});
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const { screenshotDir, fallbackOnly, requireHwGpu } = parseArgs(argv, process.env);
  const concurrency = resolveR3SessionConcurrency({
    argv,
    env: process.env,
    requireHwGpu,
    fallbackOnly,
  });
  const report = {
    ok: false,
    startedAt: new Date().toISOString(),
    metadata: {
      ...collectHostMetadata({ root: ROOT, width: 1280, height: 720, dpr: 1 }),
      requireHwGpu,
      sessionConcurrency: concurrency,
    },
    browser: null,
    checks: [],
    telemetry: [],
    primaryRun: null,
    fallbackRun: null,
    screenshots: {},
    http404Count: 0,
    fatal: null,
  };

  const gate = createGateRecorder({ logDetailOnPass: false, checks: report.checks });
  const check = gate.record;
  const recordTelemetry = (name, withinRef, detail = null, ms = null) => {
    const entry = { name, withinRef: Boolean(withinRef), reportOnly: true, ms, detail };
    report.telemetry.push(entry);
    console.log(`[telemetry] ${name} withinRef=${entry.withinRef} ${JSON.stringify(detail)}`);
  };

  if (requireHwGpu && fallbackOnly) {
    const conflict = evaluateHardwareGpuGate({ requireHwGpu, fallbackOnly });
    check('r3/require-hw-gpu', false, conflict);
    report.fatal = errorInfo(new Error(conflict.reason));
    console.error('FATAL', JSON.stringify(report.fatal));
    report.finishedAt = new Date().toISOString();
    report.ok = false;
    await writeJsonReport(REPORT_PATH, report, { trailingNewline: true });
    console.log(`REPORT ${REPORT_PATH}`);
    console.log('RESULT FAIL');
    process.exitCode = 1;
    return;
  }

  const chromePath = browserGate('verify-r3-renderer');
  console.log(
    `[R3] session concurrency=${concurrency} (cpus=${availableParallelism()}, ci=${isTruthyEnvFlag(process.env.CI) || isTruthyEnvFlag(process.env.GITHUB_ACTIONS)})`,
  );
  const activeCleanups = new Set();
  const inFlightCleanups = new Set();
  const drainActiveCleanups = async () => {
    while (activeCleanups.size > 0 || inFlightCleanups.size > 0) {
      const batch = Array.from(activeCleanups, (fn) => {
        activeCleanups.delete(fn);
        const task = Promise.resolve()
          .then(() => fn())
          .finally(() => {
            inFlightCleanups.delete(task);
          });
        inFlightCleanups.add(task);
        return task;
      });
      await Promise.allSettled([...batch, ...inFlightCleanups]);
    }
  };
  let http = null;
  try {
    await prepareSite(chromePath);
    http = await startStaticServer();

    const { cliVersion } = getChromeCliVersion(chromePath);
    report.browser = {
      binary: chromePath,
      cliVersion,
    };

    const primaryGpuFlags = getGpuFlags(requireHwGpu ? 'webgpu-hw' : 'webgpu-auto');
    const abortState = {
      aborted: false,
      error: null,
      abort(err) {
        if (!this.aborted) {
          this.aborted = true;
          this.error = err instanceof Error ? err : new Error(String(err));
        }
      },
      isAborted() {
        return this.aborted;
      },
      throwIfAborted() {
        if (this.aborted) {
          throw this.error || new Error('R3 session aborted');
        }
      },
    };
    const onTimeout = (timeoutError) => {
      abortState.abort(timeoutError);
      void drainActiveCleanups();
    };
    const sessionCtx = {
      chromePath,
      primaryGpuFlags,
      origin: http.origin,
      screenshotDir,
      requireHwGpu,
      fallbackOnly,
      activeCleanups,
      onTimeout,
      isAborted: () => abortState.isAborted(),
    };

    let primaryResult = null;
    let lifecycleResult = null;
    let fallbackResult = null;
    const activeSlotPromises = [];

    try {
      if (fallbackOnly) {
        const fallbackSlot = runFallbackSession(sessionCtx);
        activeSlotPromises.push(fallbackSlot);
        fallbackResult = await fallbackSlot;
      } else if (concurrency === 2) {
        const lifecycleSlot = runLifecycleSession(sessionCtx);
        const primaryAndFallbackSlot = (async () => {
          const primary = await runPrimarySession(sessionCtx);
          abortState.throwIfAborted();
          const fallback = await runFallbackSession(sessionCtx);
          return { primary, fallback };
        })();
        activeSlotPromises.push(lifecycleSlot, primaryAndFallbackSlot);
        const [lifecycle, primaryAndFallback] = await Promise.all([
          lifecycleSlot,
          primaryAndFallbackSlot,
        ]);
        lifecycleResult = lifecycle;
        primaryResult = primaryAndFallback.primary;
        fallbackResult = primaryAndFallback.fallback;
      } else {
        const primarySlot = runPrimarySession(sessionCtx);
        activeSlotPromises.push(primarySlot);
        primaryResult = await primarySlot;

        const lifecycleSlot = runLifecycleSession(sessionCtx);
        activeSlotPromises.push(lifecycleSlot);
        lifecycleResult = await lifecycleSlot;

        const fallbackSlot = runFallbackSession(sessionCtx);
        activeSlotPromises.push(fallbackSlot);
        fallbackResult = await fallbackSlot;
      }
    } catch (error) {
      abortState.abort(error);
      await drainActiveCleanups();
      throw abortState.error || error;
    } finally {
      if (activeSlotPromises.length > 0) {
        await Promise.allSettled(activeSlotPromises);
      }
      await drainActiveCleanups();
    }

    if (!fallbackOnly) {
      if (primaryResult.browserVersion) {
        Object.assign(report.browser, primaryResult.browserVersion);
      }
      report.metadata.gpuInfo = primaryResult.primary.gpuInfo || null;
      report.metadata.throttling = detectEnvironmentThrottling(primaryResult.primary.gpuInfo || null);
      Object.assign(report.screenshots, primaryResult.screenshots);
      replayBufferedEntries(primaryResult.entries, check, recordTelemetry);

      report.metadata.lifecycleSessionJsFlags = LIFECYCLE_SESSION_JS_FLAGS;
      replayBufferedEntries(lifecycleResult.entries, check, recordTelemetry);

      report.primaryRun = {
        result: primaryResult.primary,
        backendSwitch: primaryResult.backendSwitch,
        lifecycle60x: lifecycleResult.lifecycleFull,
        cdpInstrumentation: primaryResult.cdpInst,
        lifecycleCdpInstrumentation: lifecycleResult.cdpInst,
      };

      const allWebgpuCanvasConfigs = [
        ...(Array.isArray(primaryResult.cdpInst.webgpuCanvasConfigs) ? primaryResult.cdpInst.webgpuCanvasConfigs : []),
        ...(Array.isArray(lifecycleResult.cdpInst.webgpuCanvasConfigs) ? lifecycleResult.cdpInst.webgpuCanvasConfigs : []),
      ];
      const allWebgl2Attributes = [
        ...(Array.isArray(primaryResult.cdpInst.webgl2Attributes) ? primaryResult.cdpInst.webgl2Attributes : []),
        ...(Array.isArray(lifecycleResult.cdpInst.webgl2Attributes) ? lifecycleResult.cdpInst.webgl2Attributes : []),
      ];
      const externalUrls = [...primaryResult.externalUrls, ...lifecycleResult.externalUrls];
      const allPageErrors = [...primaryResult.pageErrors, ...lifecycleResult.pageErrors];
      const allServerErrors = [...primaryResult.serverErrors, ...lifecycleResult.serverErrors];
      const allGpuValidationErrors = [
        ...primaryResult.gpuValidationErrors,
        ...lifecycleResult.gpuValidationErrors,
      ];

      check('cdp/canvas2d-zero', checkCanvas2dClean(primaryResult.cdpInst) && checkCanvas2dClean(lifecycleResult.cdpInst), {
        primary: primaryResult.cdpInst,
        lifecycle: lifecycleResult.cdpInst,
      });
      check(
        'cdp/webgpu-canvas-configs-compliant',
        allWebgpuCanvasConfigs.length > 0 &&
          allWebgpuCanvasConfigs.every((c) => c && c.alphaMode === 'opaque'),
        { count: allWebgpuCanvasConfigs.length, configs: allWebgpuCanvasConfigs },
      );
      check(
        'cdp/webgl2-attributes-compliant',
        allWebgl2Attributes.length > 0 &&
          allWebgl2Attributes.every((a) => a && a.alpha === false && a.preserveDrawingBuffer === false),
        { count: allWebgl2Attributes.length, webgl2: allWebgl2Attributes },
      );

      check('network/zero-external-requests', externalUrls.length === 0, externalUrls);
      check(
        'browser/zero-page-errors-primary',
        allPageErrors.length === 0
          && allServerErrors.length === 0
          && (primaryResult.primary.windowErrors || []).length === 0,
        {
          cdp: allPageErrors,
          server: allServerErrors,
          window: primaryResult.primary.windowErrors,
        },
      );
      check('webgpu/zero-dawn-validation-errors', allGpuValidationErrors.length === 0, {
        count: allGpuValidationErrors.length,
        samples: allGpuValidationErrors,
      });
    }

    report.fallbackRun = {
      result: fallbackResult.fallback,
      cdpInstrumentation: fallbackResult.fallbackCdp,
    };
    replayBufferedEntries(fallbackResult.entries, check, recordTelemetry);

    const http404Requests = http.serverRequests.filter((r) => r.status === 404);
    report.http404Count = http404Requests.length;
    check('network/zero-http-404', http404Requests.length === 0 && http.serverErrors.length === 0, {
      count: http404Requests.length,
      requests: http404Requests,
      serverErrors: http.serverErrors,
    });
  } catch (error) {
    report.fatal = errorInfo(error);
    console.error('FATAL', JSON.stringify(report.fatal));
  } finally {
    await drainActiveCleanups();
    if (http) await http.close().catch(() => {});
    report.finishedAt = new Date().toISOString();
    report.ok = !report.fatal && gate.allPassed();
    await writeJsonReport(REPORT_PATH, report, { trailingNewline: true });
    console.log(`REPORT ${REPORT_PATH}`);
    console.log(`RESULT ${report.ok ? 'PASS' : 'FAIL'}`);
    process.exitCode = report.ok ? 0 : 1;
  }
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  if (process.argv.slice(2).includes('--build-site-only')) {
    buildFixtureBundle().catch((error) => {
      console.error('FATAL', JSON.stringify(errorInfo(error)));
      process.exitCode = 1;
    });
  } else {
    main();
  }
}
