#!/usr/bin/env node
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import { launchCdpSession as openCdpSession } from './lib/cdp.mjs';
import { browserGate } from './lib/chrome.mjs';
import { createDevSweepBridge } from './lib/dev-sweep-bridge.mjs';
import { startStaticServer as startLocalStaticServer } from './lib/static-server.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DIST_DIR = resolve(ROOT, 'apps/web/dist');
const DEFAULT_DOCS_DIR = resolve(ROOT, 'docs/assets');
const APP_VERSION = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')).version;

export const CAPTURE_TARGETS = Object.freeze([
  '01-overview.png',
  '02-tilt.png',
  '03-xray.png',
  '04-export.png',
  '06-steering.png',
  '07-arb-front.png',
  '08-arb-rear.png',
  '09-dynamics.png',
  '10-selftests.png',
  '14-aero-highspeed-trim.png',
  '15-nextgen-workbench.png',
  '16-nextgen-oscilloscope.png',
  '17-nextgen-sweep.png',
]);

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export const DEFAULT_MIN_VIEWPORT_LUMA_STDDEV = 4.0;
export const DEFAULT_MIN_VIEWPORT_CHANNEL_STDDEV = 4.0;
export const DEFAULT_MIN_VIEWPORT_LUMA_RANGE = 16;
export const DEFAULT_MIN_VIEWPORT_NON_MEAN_RATIO = 0.02;

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function decodePngRgba(rawBytes) {
  const bytes = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
  if (bytes.length < 45 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG: bad signature');
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let sawIhdr = false;
  let sawIend = false;
  const idatChunks = [];
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) {
      throw new Error(`Invalid PNG: truncated ${type} chunk`);
    }
    const data = bytes.subarray(dataStart, dataEnd);
    if (!sawIhdr) {
      if (type !== 'IHDR' || length !== 13) {
        throw new Error('Invalid PNG: missing IHDR');
      }
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      const compression = data[10];
      const filterMethod = data[11];
      const interlace = data[12];
      if (width <= 0 || height <= 0) {
        throw new Error(`Invalid PNG: non-positive dimensions ${width}x${height}`);
      }
      if (bitDepth !== 8) {
        throw new Error(`Unsupported PNG bit depth: ${bitDepth}`);
      }
      if (compression !== 0 || filterMethod !== 0 || interlace !== 0) {
        throw new Error(`Unsupported PNG header flags: compression=${compression}, filter=${filterMethod}, interlace=${interlace}`);
      }
      sawIhdr = true;
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      if (length !== 0) {
        throw new Error('Invalid PNG: malformed IEND chunk');
      }
      sawIend = true;
      break;
    }
    offset = dataEnd + 4;
  }
  if (!sawIhdr) throw new Error('Invalid PNG: missing IHDR');
  if (!sawIend) throw new Error('Invalid PNG: missing IEND');
  if (idatChunks.length === 0) throw new Error('Invalid PNG: missing IDAT');

  let bpp = 0;
  if (colorType === 6) bpp = 4;
  else if (colorType === 2) bpp = 3;
  else if (colorType === 4) bpp = 2;
  else if (colorType === 0) bpp = 1;
  else throw new Error(`Unsupported PNG colorType: ${colorType}`);

  const inflated = inflateSync(Buffer.concat(idatChunks));
  const stride = width * bpp;
  const expectedLen = height * (stride + 1);
  if (inflated.length !== expectedLen) {
    throw new Error(`Invalid PNG: inflated length ${inflated.length} !== expected ${expectedLen}`);
  }
  const reconstructed = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const srcRow = y * (stride + 1);
    const filterType = inflated[srcRow];
    const dstRow = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const raw = inflated[srcRow + 1 + x];
      const a = x >= bpp ? reconstructed[dstRow + x - bpp] : 0;
      const b = y > 0 ? reconstructed[dstRow - stride + x] : 0;
      const c = x >= bpp && y > 0 ? reconstructed[dstRow - stride + x - bpp] : 0;
      let val = raw;
      if (filterType === 0) val = raw;
      else if (filterType === 1) val = (raw + a) & 255;
      else if (filterType === 2) val = (raw + b) & 255;
      else if (filterType === 3) val = (raw + ((a + b) >> 1)) & 255;
      else if (filterType === 4) val = (raw + paethPredictor(a, b, c)) & 255;
      else throw new Error(`Invalid PNG: unknown filter type ${filterType} at row ${y}`);
      reconstructed[dstRow + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  if (colorType === 6) {
    rgba.set(reconstructed);
  } else if (colorType === 2) {
    for (let i = 0, o = 0; i < reconstructed.length; i += 3, o += 4) {
      rgba[o] = reconstructed[i];
      rgba[o + 1] = reconstructed[i + 1];
      rgba[o + 2] = reconstructed[i + 2];
      rgba[o + 3] = 255;
    }
  } else if (colorType === 4) {
    for (let i = 0, o = 0; i < reconstructed.length; i += 2, o += 4) {
      const gray = reconstructed[i];
      rgba[o] = gray;
      rgba[o + 1] = gray;
      rgba[o + 2] = gray;
      rgba[o + 3] = reconstructed[i + 1];
    }
  } else {
    for (let i = 0, o = 0; i < reconstructed.length; i += 1, o += 4) {
      const gray = reconstructed[i];
      rgba[o] = gray;
      rgba[o + 1] = gray;
      rgba[o + 2] = gray;
      rgba[o + 3] = 255;
    }
  }
  return { width, height, colorType, bitDepth, rgba };
}

export function resolveViewportCropForScreenshot({
  viewportRect,
  cssWidth,
  cssHeight,
  imageWidth,
  imageHeight,
} = {}) {
  if (!viewportRect || typeof viewportRect !== 'object') {
    throw new Error('resolveViewportCropForScreenshot requires a valid viewportRect');
  }
  const left = Number(viewportRect.left);
  const top = Number(viewportRect.top);
  const vw = Number(viewportRect.width);
  const vh = Number(viewportRect.height);
  const cw = Number(cssWidth);
  const ch = Number(cssHeight);
  const iw = Number(imageWidth);
  const ih = Number(imageHeight);
  if (
    !Number.isFinite(left)
    || !Number.isFinite(top)
    || !Number.isFinite(vw)
    || !Number.isFinite(vh)
    || !Number.isFinite(cw)
    || !Number.isFinite(ch)
    || !Number.isFinite(iw)
    || !Number.isFinite(ih)
    || vw <= 0
    || vh <= 0
    || cw <= 0
    || ch <= 0
    || iw <= 0
    || ih <= 0
  ) {
    throw new Error('resolveViewportCropForScreenshot received non-finite or non-positive geometry');
  }
  const scaleX = iw / cw;
  const scaleY = ih / ch;
  const x0 = Math.max(0, Math.min(iw, Math.floor(left * scaleX)));
  const y0 = Math.max(0, Math.min(ih, Math.floor(top * scaleY)));
  const x1 = Math.max(x0, Math.min(iw, Math.ceil((left + vw) * scaleX)));
  const y1 = Math.max(y0, Math.min(ih, Math.ceil((top + vh) * scaleY)));
  const width = x1 - x0;
  const height = y1 - y0;
  if (width < 16 || height < 16) {
    throw new Error(`resolveViewportCropForScreenshot produced degenerate crop ${width}x${height}`);
  }
  return { x: x0, y: y0, width, height };
}

export function computePixelVariance(rgba, width, height, crop = null, options = {}) {
  if (!rgba || typeof rgba.length !== 'number') {
    throw new Error('computePixelVariance requires an RGBA pixel buffer');
  }
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`computePixelVariance received invalid image dimensions ${width}x${height}`);
  }
  if (rgba.length < width * height * 4) {
    throw new Error(`computePixelVariance buffer length ${rgba.length} < expected ${width * height * 4}`);
  }
  const resolvedCrop = crop
    ? {
        x: Math.floor(Number(crop.x)),
        y: Math.floor(Number(crop.y)),
        width: Math.floor(Number(crop.width)),
        height: Math.floor(Number(crop.height)),
      }
    : { x: 0, y: 0, width, height };
  if (
    !Number.isInteger(resolvedCrop.x)
    || !Number.isInteger(resolvedCrop.y)
    || !Number.isInteger(resolvedCrop.width)
    || !Number.isInteger(resolvedCrop.height)
    || resolvedCrop.x < 0
    || resolvedCrop.y < 0
    || resolvedCrop.width <= 0
    || resolvedCrop.height <= 0
    || resolvedCrop.x + resolvedCrop.width > width
    || resolvedCrop.y + resolvedCrop.height > height
  ) {
    throw new Error(`computePixelVariance received out-of-bounds crop ${JSON.stringify(resolvedCrop)} for ${width}x${height}`);
  }
  const step = Number.isInteger(options.sampleStep) && options.sampleStep > 0 ? options.sampleStep : 1;
  const meanDeltaThreshold = Number.isFinite(options.meanDeltaThreshold) && options.meanDeltaThreshold > 0
    ? options.meanDeltaThreshold
    : 6;

  let sampleCount = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumLuma = 0;
  let rMin = 255;
  let rMax = 0;
  let gMin = 255;
  let gMax = 0;
  let bMin = 255;
  let bMax = 0;
  let lumaMin = 255;
  let lumaMax = 0;

  const xEnd = resolvedCrop.x + resolvedCrop.width;
  const yEnd = resolvedCrop.y + resolvedCrop.height;

  for (let y = resolvedCrop.y; y < yEnd; y += step) {
    const rowOffset = y * width;
    for (let x = resolvedCrop.x; x < xEnd; x += step) {
      const idx = (rowOffset + x) * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      sumR += r;
      sumG += g;
      sumB += b;
      sumLuma += luma;
      if (r < rMin) rMin = r;
      if (r > rMax) rMax = r;
      if (g < gMin) gMin = g;
      if (g > gMax) gMax = g;
      if (b < bMin) bMin = b;
      if (b > bMax) bMax = b;
      if (luma < lumaMin) lumaMin = luma;
      if (luma > lumaMax) lumaMax = luma;
      sampleCount += 1;
    }
  }

  const rMean = sumR / sampleCount;
  const gMean = sumG / sampleCount;
  const bMean = sumB / sampleCount;
  const lumaMean = sumLuma / sampleCount;

  let varR = 0;
  let varG = 0;
  let varB = 0;
  let varLuma = 0;
  let nonMeanCount = 0;

  for (let y = resolvedCrop.y; y < yEnd; y += step) {
    const rowOffset = y * width;
    for (let x = resolvedCrop.x; x < xEnd; x += step) {
      const idx = (rowOffset + x) * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const dr = r - rMean;
      const dg = g - gMean;
      const db = b - bMean;
      const dl = luma - lumaMean;
      varR += dr * dr;
      varG += dg * dg;
      varB += db * db;
      varLuma += dl * dl;
      if (Math.max(Math.abs(dr), Math.abs(dg), Math.abs(db)) >= meanDeltaThreshold) {
        nonMeanCount += 1;
      }
    }
  }

  const rStdDev = Math.sqrt(varR / sampleCount);
  const gStdDev = Math.sqrt(varG / sampleCount);
  const bStdDev = Math.sqrt(varB / sampleCount);
  const lumaStdDev = Math.sqrt(varLuma / sampleCount);
  const maxChannelStdDev = Math.max(rStdDev, gStdDev, bStdDev);
  const lumaRange = lumaMax - lumaMin;
  const maxChannelRange = Math.max(rMax - rMin, gMax - gMin, bMax - bMin);
  const nonMeanRatio = nonMeanCount / sampleCount;

  return {
    sampleCount,
    crop: resolvedCrop,
    lumaMean: Number(lumaMean.toFixed(3)),
    lumaStdDev: Number(lumaStdDev.toFixed(3)),
    lumaMin: Number(lumaMin.toFixed(3)),
    lumaMax: Number(lumaMax.toFixed(3)),
    lumaRange: Number(lumaRange.toFixed(3)),
    rStdDev: Number(rStdDev.toFixed(3)),
    gStdDev: Number(gStdDev.toFixed(3)),
    bStdDev: Number(bStdDev.toFixed(3)),
    maxChannelStdDev: Number(maxChannelStdDev.toFixed(3)),
    maxChannelRange: Number(maxChannelRange.toFixed(3)),
    nonMeanRatio: Number(nonMeanRatio.toFixed(4)),
  };
}

export function validateViewportPixelVariance(rgba, width, height, options = {}) {
  const {
    crop = null,
    minLumaStdDev = DEFAULT_MIN_VIEWPORT_LUMA_STDDEV,
    minChannelStdDev = DEFAULT_MIN_VIEWPORT_CHANNEL_STDDEV,
    minLumaRange = DEFAULT_MIN_VIEWPORT_LUMA_RANGE,
    minNonMeanRatio = DEFAULT_MIN_VIEWPORT_NON_MEAN_RATIO,
    label = '#viewport',
    sampleStep = 1,
  } = options;
  const stats = computePixelVariance(rgba, width, height, crop, { sampleStep });
  const errors = [];
  if (stats.lumaStdDev < minLumaStdDev && stats.maxChannelStdDev < minChannelStdDev) {
    errors.push(
      `${label} pixel stdDev too low (lumaStdDev=${stats.lumaStdDev} < ${minLumaStdDev}, maxChannelStdDev=${stats.maxChannelStdDev} < ${minChannelStdDev}; likely blank/uniform canvas)`,
    );
  }
  if (stats.lumaRange < minLumaRange && stats.maxChannelRange < minLumaRange) {
    errors.push(
      `${label} dynamic range too flat (lumaRange=${stats.lumaRange} < ${minLumaRange}, maxChannelRange=${stats.maxChannelRange} < ${minLumaRange})`,
    );
  }
  if (stats.nonMeanRatio < minNonMeanRatio) {
    errors.push(
      `${label} non-uniform pixel ratio too low (${stats.nonMeanRatio} < ${minNonMeanRatio})`,
    );
  }
  return {
    ok: errors.length === 0,
    errors,
    stats,
  };
}

export function validatePngBuffer(rawBytes, options = {}) {
  const bytes = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
  const {
    fileLabel = '<memory>',
    minBytes = 12000,
    minWidth = 320,
    minHeight = 240,
    crop = null,
    viewportRegion = null,
    label = '#viewport',
    minLumaStdDev = DEFAULT_MIN_VIEWPORT_LUMA_STDDEV,
    minChannelStdDev = DEFAULT_MIN_VIEWPORT_CHANNEL_STDDEV,
    minLumaRange = DEFAULT_MIN_VIEWPORT_LUMA_RANGE,
    minNonMeanRatio = DEFAULT_MIN_VIEWPORT_NON_MEAN_RATIO,
    sampleStep = 1,
  } = options;
  const fail = (reason) => {
    throw new Error(`Invalid PNG ${fileLabel}: ${reason}`);
  };
  if (bytes.length < 45 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) fail('bad signature');
  if (bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') fail('missing IHDR');
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width < minWidth || height < minHeight) fail(`unexpected small dimensions ${width}x${height}`);
  const end = bytes.length - 12;
  if (bytes.readUInt32BE(end) !== 0 || bytes.toString('ascii', end + 4, end + 8) !== 'IEND') {
    fail('missing final IEND');
  }
  if (bytes.length < minBytes) {
    fail(`suspiciously small PNG (${bytes.length} B < ${minBytes} B, likely blank screen)`);
  }
  const decoded = decodePngRgba(bytes);
  const effectiveCrop = crop
    ?? (viewportRegion
      ? resolveViewportCropForScreenshot({
          viewportRect: viewportRegion.viewportRect,
          cssWidth: viewportRegion.cssWidth,
          cssHeight: viewportRegion.cssHeight,
          imageWidth: decoded.width,
          imageHeight: decoded.height,
        })
      : null);
  const varianceResult = validateViewportPixelVariance(decoded.rgba, decoded.width, decoded.height, {
    crop: effectiveCrop,
    minLumaStdDev,
    minChannelStdDev,
    minLumaRange,
    minNonMeanRatio,
    label,
    sampleStep,
  });
  if (!varianceResult.ok) {
    fail(varianceResult.errors.join('; '));
  }
  return {
    bytes: bytes.length,
    width: decoded.width,
    height: decoded.height,
    variance: varianceResult.stats,
  };
}

export function assertValidPng(filePath, minBytesOrOptions = 12000) {
  const bytes = readFileSync(filePath);
  const opts = typeof minBytesOrOptions === 'number'
    ? { minBytes: minBytesOrOptions }
    : (minBytesOrOptions && typeof minBytesOrOptions === 'object' ? minBytesOrOptions : {});
  return validatePngBuffer(bytes, { ...opts, fileLabel: filePath });
}

export function createCaptureRun(outputDirectory) {
  mkdirSync(outputDirectory, { recursive: true });
  return {
    directory: mkdtempSync(join(outputDirectory, '.capture-nextgen-')),
    generated: new Set(),
    validationOptions: new Map(),
  };
}

export function saveCapture(run, name, data, expectedTargets = CAPTURE_TARGETS, validationOptions = {}) {
  if (!expectedTargets.includes(name)) throw new Error(`Unexpected capture target: ${name}`);
  if (run.generated.has(name)) throw new Error(`Capture target generated more than once: ${name}`);
  const targetPath = join(run.directory, name);
  writeFileSync(targetPath, data);
  const info = assertValidPng(targetPath, validationOptions);
  run.generated.add(name);
  if (run.validationOptions instanceof Map) {
    run.validationOptions.set(name, validationOptions);
  }
  return info;
}

export function validateCaptureRun(run, expectedTargets = CAPTURE_TARGETS) {
  const missingFromRun = expectedTargets.filter((name) => !run.generated.has(name));
  if (missingFromRun.length) {
    throw new Error(`Targets not generated by this run: ${missingFromRun.join(', ')}`);
  }
  const pngFiles = readdirSync(run.directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.png'))
    .map((entry) => entry.name);
  const missingOnDisk = expectedTargets.filter((name) => !pngFiles.includes(name));
  if (missingOnDisk.length) {
    throw new Error(`Generated targets missing on disk: ${missingOnDisk.join(', ')}`);
  }
  for (const name of expectedTargets) {
    const opts = run.validationOptions instanceof Map ? run.validationOptions.get(name) : undefined;
    assertValidPng(join(run.directory, name), opts);
  }
  return true;
}

export function publishCaptureRun(run, outputDirectory, expectedTargets = CAPTURE_TARGETS) {
  validateCaptureRun(run, expectedTargets);
  mkdirSync(outputDirectory, { recursive: true });
  for (const name of expectedTargets) {
    renameSync(join(run.directory, name), join(outputDirectory, name));
    console.log(`  published ${name}`);
  }
}

async function startStaticServer(rootDir, bridge = null) {
  return startLocalStaticServer(rootDir, {
    cacheControl: 'no-store',
    allowMethods: ['GET', 'HEAD'],
    ...(bridge ? { handleRequest: bridge.handleRequest } : {}),
  });
}

function buildRigPresentationReadyScript({
  label = 'rig presentation',
  requireAppReady = false,
  timeoutMs = 30000,
  pollMs = 50,
} = {}) {
  return `(async () => {
    const deadline = performance.now() + ${timeoutMs};
    let last = null;
    while (performance.now() < deadline) {
      const ws = window.__FS01_WORKSTATION__;
      const s = ws?.store;
      if (s?.bootError?.()) {
        throw new Error('Workstation bootError: ' + s.bootError());
      }
      const vp = s?.viewport;
      const appReady = s?.appReady?.() === true;
      const mode = typeof s?.workspaceMode === 'function' ? s.workspaceMode() : null;
      const hasPresenting = typeof vp?.presenting === 'function';
      const hasPresentationState = typeof vp?.presentationState === 'function';
      const presentationState = hasPresentationState ? vp.presentationState() : null;
      const presenting = hasPresenting
        ? vp.presenting() === true && (!hasPresentationState || presentationState === 'presenting')
        : (hasPresentationState ? presentationState === 'presenting' : false);
      const stats = typeof ws?.getRendererStats === 'function' ? ws.getRendererStats() : null;
      const drawCalls = typeof stats?.drawCalls === 'number' && Number.isFinite(stats.drawCalls) ? stats.drawCalls : 0;
      const fallbackCount = document.querySelectorAll('.rig-stage-fallback').length;
      const transitionPillCount = document.querySelectorAll('[data-workspace-transition-pill]').length;
      last = {
        appReady,
        mode,
        mounted: Boolean(vp?.mounted?.()),
        presenting,
        presentationState,
        drawCalls,
        fallbackCount,
        transitionPillCount,
      };
      if (
        (!${Boolean(requireAppReady)} || appReady)
        && mode === 'rig'
        && presenting
        && drawCalls > 0
        && fallbackCount === 0
        && transitionPillCount === 0
      ) {
        return {
          backend: vp.activeBackend(),
          transport: s.transportMode(),
          milestones: ws.getBootMilestones(),
          presentationState: presentationState ?? 'presenting',
          drawCalls,
          fallbackCount,
          transitionPillCount,
        };
      }
      await new Promise((r) => setTimeout(r, ${pollMs}));
    }
    throw new Error('Timed out waiting for ' + ${JSON.stringify(label)} + ': ' + JSON.stringify(last));
  })()`;
}

async function launchCdpSession(chromePath, origin, width, height, { initScript = null } = {}) {
  const session = await openCdpSession({
    chromePath,
    profilePrefix: 'fs-capture-v0110-',
    width,
    height,
    gpuMode: 'webgpu-auto',
    enablePage: true,
    enableRuntime: true,
    enableLog: false,
    enableNetwork: true,
    disableCache: false,
    autoAttachWorkers: true,
    runIfWaitingForDebugger: true,
    emulateViewport: true,
    emulateMobile: false,
    prefixWorkerConsoleErrors: true,
    ...(initScript ? { initScript } : {}),
  });

  const { send, close } = session;
  const evaluate = (expression, timeoutMs = 60000) => session.evaluate(expression, timeoutMs);

  try {
    await send('Page.navigate', { url: `${origin}/` });

    const bootState = await evaluate(
      buildRigPresentationReadyScript({
        label: 'fs01-app-ready and rig presenting',
        requireAppReady: true,
        timeoutMs: 50000,
        pollMs: 100,
      }),
      55000,
    );

    await evaluate(`(async () => {
      for (let i = 0; i < 4; i += 1) {
        await new Promise((r) => requestAnimationFrame(r));
      }
      const ws = window.__FS01_WORKSTATION__;
      const vp = ws?.store?.viewport;
      const hasPresenting = typeof vp?.presenting === 'function';
      const hasPresentationState = typeof vp?.presentationState === 'function';
      const presentationState = hasPresentationState ? vp.presentationState() : null;
      const presenting = hasPresenting
        ? vp.presenting() === true && (!hasPresentationState || presentationState === 'presenting')
        : (hasPresentationState ? presentationState === 'presenting' : false);
      const stats = typeof ws?.getRendererStats === 'function' ? ws.getRendererStats() : null;
      const drawCalls = typeof stats?.drawCalls === 'number' && Number.isFinite(stats.drawCalls) ? stats.drawCalls : 0;
      const fallbackCount = document.querySelectorAll('.rig-stage-fallback').length;
      const transitionPillCount = document.querySelectorAll('[data-workspace-transition-pill]').length;
      if (!presenting || drawCalls <= 0 || fallbackCount > 0 || transitionPillCount > 0) {
        throw new Error('3D viewport not ready after initial boot settle: ' + JSON.stringify({
          presenting,
          presentationState,
          drawCalls,
          fallbackCount,
          transitionPillCount,
        }));
      }
      const canvas = document.querySelector('#viewport canvas');
      if (!canvas) throw new Error('3D viewport canvas missing');
      const rect = canvas.getBoundingClientRect();
      if (rect.width < 100 || rect.height < 100) {
        throw new Error('3D viewport canvas degenerate: ' + rect.width + 'x' + rect.height);
      }
      return { width: rect.width, height: rect.height, drawCalls };
    })()`);

    const captureScreenshot = async (run, name, expectedTargets) => {
      const captureRegion = await evaluate(`(async () => {
        for (let i = 0; i < 4; i += 1) {
          await new Promise((r) => requestAnimationFrame(r));
        }
        const ws = window.__FS01_WORKSTATION__;
        const s = ws?.store;
        if (s?.bootError?.()) {
          throw new Error('Workstation bootError before capture: ' + s.bootError());
        }
        const transitionPillCount = document.querySelectorAll('[data-workspace-transition-pill]').length;
        if (transitionPillCount > 0) {
          throw new Error('Unexpected [data-workspace-transition-pill] residue before capture: ' + transitionPillCount);
        }
        const mode = s?.workspaceMode?.() ?? null;
        if (mode === 'rig') {
          const vp = s.viewport;
          const hasPresenting = typeof vp?.presenting === 'function';
          const hasPresentationState = typeof vp?.presentationState === 'function';
          const presentationState = hasPresentationState ? vp.presentationState() : null;
          const presenting = hasPresenting
            ? vp.presenting() === true && (!hasPresentationState || presentationState === 'presenting')
            : (hasPresentationState ? presentationState === 'presenting' : false);
          const stats = typeof ws?.getRendererStats === 'function' ? ws.getRendererStats() : null;
          const drawCalls = typeof stats?.drawCalls === 'number' && Number.isFinite(stats.drawCalls) ? stats.drawCalls : 0;
          const fallbackCount = document.querySelectorAll('.rig-stage-fallback').length;
          if (!presenting || drawCalls <= 0 || fallbackCount > 0) {
            throw new Error(
              'Rig viewport not cleanly presenting before capture ' + ${JSON.stringify(name)} + ': ' + JSON.stringify({
                presenting,
                presentationState,
                drawCalls,
                fallbackCount,
              }),
            );
          }
          const viewportEl = document.getElementById('viewport');
          const canvas = document.querySelector('#viewport canvas');
          if (!viewportEl || !canvas) {
            throw new Error('Missing #viewport or #viewport canvas before capture ' + ${JSON.stringify(name)});
          }
          const r = viewportEl.getBoundingClientRect();
          if (r.width < 100 || r.height < 100) {
            throw new Error('Degenerate #viewport bounds before capture ' + ${JSON.stringify(name)} + ': ' + r.width + 'x' + r.height);
          }
          return {
            regionLabel: '#viewport',
            viewportRegion: {
              viewportRect: { left: r.left, top: r.top, width: r.width, height: r.height },
              cssWidth: window.innerWidth,
              cssHeight: window.innerHeight,
            },
          };
        }
        if (mode === 'sweep') {
          const heatmap = document.getElementById('carpetHeatmapCanvas');
          if (heatmap) {
            const r = heatmap.getBoundingClientRect();
            if (r.width >= 100 && r.height >= 100) {
              return {
                regionLabel: '#carpetHeatmapCanvas',
                viewportRegion: {
                  viewportRect: { left: r.left, top: r.top, width: r.width, height: r.height },
                  cssWidth: window.innerWidth,
                  cssHeight: window.innerHeight,
                },
              };
            }
          }
        }
        return { regionLabel: 'full-page', viewportRegion: null };
      })()`);
      const res = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      const info = saveCapture(run, name, Buffer.from(res.data, 'base64'), expectedTargets, {
        viewportRegion: captureRegion?.viewportRegion ?? null,
        label: captureRegion?.regionLabel ?? '#viewport',
      });
      console.log(
        `  captured ${name} (${info.width}x${info.height}, ${(info.bytes / 1024).toFixed(1)} KiB, lumaStd=${info.variance.lumaStdDev.toFixed(1)})`,
      );
      return info;
    };

    const assertZeroErrors = (label) => {
      const errors = {
        page: session.pageErrors,
        console: session.consoleErrors,
        worker: session.workerErrors,
        network: session.networkErrors,
        http: session.httpErrors,
      };
      const total =
        errors.page.length
        + errors.console.length
        + errors.worker.length
        + errors.network.length
        + errors.http.length;
      if (total > 0) {
        throw new Error(`Runtime errors during ${label}: ${JSON.stringify(errors)}`);
      }
    };

    return {
      bootState,
      send,
      evaluate,
      captureScreenshot,
      assertZeroErrors,
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}

async function waitAndSeek(evaluate, deltaSec) {
  return evaluate(`(async () => {
    const ws = window.__FS01_WORKSTATION__;
    const s = ws.store;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && s.physics.status() === 'solving') {
      await new Promise((r) => setTimeout(r, 25));
    }
    if (s.physics.mode() === 'dynamic' && s.playback.durationS() > 0) {
      s.playback.pause();
      s.playback.seekTime(Math.min(${deltaSec}, s.playback.durationS()), { snap: true });
    }
    s.oscilloscopeStack.renderFrame();
    for (let i = 0; i < 4; i += 1) {
      await new Promise((r) => requestAnimationFrame(r));
    }
    return {
      mode: s.physics.mode(),
      simTime: s.playback.cursorTimeS(),
      sampleCount: s.oscilloscopeStack.sampleCount(),
    };
  })()`, 60000);
}

function parseArgs(argv) {
  let outputDir = DEFAULT_DOCS_DIR;
  let only = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--output-dir' && argv[i + 1]) {
      outputDir = resolve(process.cwd(), argv[++i]);
    } else if (arg === '--only' && argv[i + 1]) {
      only = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  const targets = only
    ? CAPTURE_TARGETS.filter((t) => only.includes(t))
    : [...CAPTURE_TARGETS];
  if (!targets.length) {
    throw new Error('No matching capture targets selected');
  }
  return { outputDir, targets };
}

async function main() {
  const { outputDir, targets } = parseArgs(process.argv.slice(2));
  const want = (name) => targets.includes(name);

  if (!existsSync(join(DIST_DIR, 'index.html'))) {
    throw new Error(`Missing production build at ${DIST_DIR}/index.html. Run "pnpm -r build" first.`);
  }

  const chromePath = browserGate('capture-nextgen', { required: true });
  const bridge = createDevSweepBridge({ root: ROOT, requireBin: want('17-nextgen-sweep.png') });
  const server = await startStaticServer(DIST_DIR, bridge);
  const run = createCaptureRun(outputDir);
  const capturedMeta = [];

  let desktop = null;
  try {
    console.log(`Serving apps/web/dist at ${server.origin}`);
    desktop = await launchCdpSession(chromePath, server.origin, 1440, 900, {
      initScript: bridge.buildInitScript(),
    });
    const { evaluate, captureScreenshot, bootState } = desktop;
    console.log(
      `Desktop session ready: backend=${bootState.backend}, transport=${bootState.transport}, presentationState=${bootState.presentationState}, drawCalls=${bootState.drawCalls}`,
    );

    const resetDefaultView = async (overlayPatch = {}) => {
      await evaluate(`(async () => {
        const s = window.__FS01_WORKSTATION__.store;
        s.setWorkspaceMode('rig');
        s.setLeftBenchMode('setup');
        s.setSelfTestOpen(false);
        s.viewport.setGraphicsPanelOpen(false);
        s.viewport.setVehicleSummaryOpen(false);
        s.viewport.setLayersPopoverOpen(false);
        s.oscilloscopeStack.clearPresetCompare();
        s.oscilloscopeStack.clearCaliper();
        s.oscilloscopeStack.setDeltaMode(false);
        s.oscilloscopeStack.setBottomWidgetMode('frictionCircles');
        if (s.physics.sourceKind() === 'imported-file') {
          s.physics.exitImportedFile();
        }
        s.setupTabs.resetAllToBaseline();
        s.excitationTabs.clearExcitation();
        s.excitationTabs.updateBoundary({
          speedKph: 0,
          targetLatG: 0,
          slopeDeg: 0,
          bankDeg: 0,
          surfaceGrip: 1.75,
          speedHold: false,
        });
        const settleDl = Date.now() + 15000;
        while (Date.now() < settleDl && s.physics.status() === 'solving') {
          await new Promise((r) => setTimeout(r, 20));
        }
        s.playback.resetToStart();
        s.overlays.patchOverlays(${JSON.stringify({
          opaqueBody: true,
          opaqueWheels: true,
          elasticLayer: false,
          linkageLayer: false,
          showLoads: true,
          showTireForces: false,
          showAeroCoP: false,
          showAeroFlow: false,
          showCG: false,
          showLabels: false,
          ...overlayPatch,
        })});
        s.camera.driveToAnchor('threeQuarter', { immediate: true });
        s.setupTabs.openTab('frontTorsion');
        s.setupTabs.activateTab('frontTorsion');
        s.dismissToast();
      })()`);
      await evaluate(
        buildRigPresentationReadyScript({
          label: 'rig presenting in resetDefaultView',
          requireAppReady: false,
          timeoutMs: 30000,
          pollMs: 50,
        }),
        35000,
      );
    };

    const record = async (name) => {
      const info = await captureScreenshot(run, name, targets);
      capturedMeta.push({ name, ...info });
    };

    if (want('01-overview.png')) {
      await resetDefaultView({ showLoads: true });
      await waitAndSeek(evaluate, 0.4);
      await record('01-overview.png');
    }

    if (want('02-tilt.png')) {
      await resetDefaultView({ showLoads: true, showCG: true });
      await evaluate(`(async () => {
        const s = window.__FS01_WORKSTATION__.store;
        s.excitationTabs.updateBoundary({ speedKph: 0, slopeDeg: 8, bankDeg: 7, surfaceGrip: 1.75, speedHold: false });
        s.viewport.setVehicleSummaryOpen(true);
      })()`);
      await waitAndSeek(evaluate, 0.8);
      await record('02-tilt.png');
    }

    if (want('03-xray.png')) {
      await resetDefaultView({ opaqueBody: false, elasticLayer: true, linkageLayer: true, showLoads: true });
      await evaluate(`(async () => {
        const s = window.__FS01_WORKSTATION__.store;
        s.excitationTabs.updateBoundary({ speedKph: 0, slopeDeg: 0, bankDeg: 6, surfaceGrip: 1.75, speedHold: false });
        s.viewport.setLayersPopoverOpen(true);
      })()`);
      await waitAndSeek(evaluate, 0.6);
      await record('03-xray.png');
    }

    if (want('06-steering.png')) {
      await resetDefaultView({ elasticLayer: true, linkageLayer: true, showLoads: false });
      await evaluate(`(() => {
        const s = window.__FS01_WORKSTATION__.store;
        s.camera.driveToAnchor('macroSteeringRack', { immediate: true });
        s.setupTabs.openTab('frontDamper');
        s.setupTabs.activateTab('frontDamper');
      })()`);
      await waitAndSeek(evaluate, 0.3);
      await record('06-steering.png');
    }

    if (want('07-arb-front.png')) {
      await resetDefaultView({ opaqueBody: false, elasticLayer: true, linkageLayer: false, showLoads: false });
      await evaluate(`(async () => {
        const s = window.__FS01_WORKSTATION__.store;
        s.excitationTabs.updateBoundary({ speedKph: 0, slopeDeg: 0, bankDeg: 7, surfaceGrip: 1.75, speedHold: false });
        s.camera.driveToAnchor('macroFrontInboard', { immediate: true });
        s.setupTabs.openTab('frontArb');
        s.setupTabs.activateTab('frontArb');
      })()`);
      await waitAndSeek(evaluate, 0.5);
      await record('07-arb-front.png');
    }

    if (want('08-arb-rear.png')) {
      await resetDefaultView({ opaqueBody: false, elasticLayer: true, linkageLayer: true, showLoads: false });
      await evaluate(`(async () => {
        const s = window.__FS01_WORKSTATION__.store;
        s.excitationTabs.updateBoundary({ speedKph: 0, slopeDeg: 0, bankDeg: 7, surfaceGrip: 1.75, speedHold: false });
        s.camera.driveToAnchor('macroRearInboard', { immediate: true });
        s.setupTabs.openTab('rearArb');
        s.setupTabs.activateTab('rearArb');
      })()`);
      await waitAndSeek(evaluate, 0.5);
      await record('08-arb-rear.png');
    }

    if (want('09-dynamics.png')) {
      await resetDefaultView({ opaqueBody: false, elasticLayer: true, linkageLayer: true, showLoads: true });
      await evaluate(`(async () => {
        const s = window.__FS01_WORKSTATION__.store;
        s.setLeftBenchMode('excitation');
        const excPreset = s.excitationTabs.presets()[0];
        if (excPreset) {
          s.excitationTabs.applyPreset(excPreset.id);
        }
        s.excitationTabs.openDimension('road');
        s.excitationTabs.activateDimension('road');
      })()`);
      await waitAndSeek(evaluate, 1.0);
      await record('09-dynamics.png');
    }

    if (want('10-selftests.png')) {
      await resetDefaultView({ showLoads: true });
      const rep = await evaluate(`(async () => {
        const s = window.__FS01_WORKSTATION__.store;
        const res = await s.runSelfTests();
        if (!res || res.passed !== 31 || res.total !== 31) {
          throw new Error('Unexpected self-test result: ' + JSON.stringify(res));
        }
        return { passed: res.passed, total: res.total };
      })()`);
      console.log(`  self-tests verified: ${rep.passed}/${rep.total}`);
      await record('10-selftests.png');
      await evaluate('window.__FS01_WORKSTATION__.store.setSelfTestOpen(false)');
    }

    if (want('14-aero-highspeed-trim.png')) {
      await resetDefaultView({ showLoads: true, showAeroCoP: true, showAeroFlow: true, showTireForces: true });
      await evaluate(`(async () => {
        const s = window.__FS01_WORKSTATION__.store;
        s.setupTabs.updateSetupField('aeroLevel', 85);
        s.setupTabs.updateSetupField('aeroBalance', 45);
        s.excitationTabs.updateBoundary({ speedKph: 260, slopeDeg: 0, bankDeg: 0, surfaceGrip: 1.75, speedHold: true });
        s.setupTabs.openTab('aeroWings');
        s.setupTabs.activateTab('aeroWings');
      })()`);
      await waitAndSeek(evaluate, 0.5);
      await record('14-aero-highspeed-trim.png');
    }

    if (want('15-nextgen-workbench.png')) {
      await resetDefaultView({ showLoads: true, showAeroFlow: true });
      await evaluate(`(async () => {
        const s = window.__FS01_WORKSTATION__.store;
        s.excitationTabs.updateBoundary({ speedKph: 240, slopeDeg: 0, bankDeg: 0, surfaceGrip: 1.75, speedHold: true });
        s.viewport.setGraphicsPanelOpen(true);
      })()`);
      await waitAndSeek(evaluate, 0.3);
      await record('15-nextgen-workbench.png');
      await evaluate('window.__FS01_WORKSTATION__.store.viewport.setGraphicsPanelOpen(false)');
    }

    if (want('16-nextgen-oscilloscope.png')) {
      await resetDefaultView({ elasticLayer: true, linkageLayer: true, showLoads: true });
      await evaluate(`(async () => {
        const s = window.__FS01_WORKSTATION__.store;
        const excPreset = s.excitationTabs.presets()[0];
        if (excPreset) {
          s.excitationTabs.applyPreset(excPreset.id);
        }
        const ids = s.setupTabs.presets().slice(0, 3).map((p) => p.id);
        s.oscilloscopeStack.setComparePresetIds(ids);
        const dl = Date.now() + 25000;
        while (Date.now() < dl && s.physics.status() === 'solving') {
          await new Promise((r) => setTimeout(r, 25));
        }
        s.oscilloscopeStack.setBottomWidgetMode('ggDiagram');
        s.oscilloscopeStack.renderFrame();
      })()`);
      await waitAndSeek(evaluate, 0.6);
      await record('16-nextgen-oscilloscope.png');
    }

    if (want('17-nextgen-sweep.png')) {
      await resetDefaultView({ showLoads: true });
      const sweepSummary = await evaluate(`(async () => {
        const s = window.__FS01_WORKSTATION__.store;
        s.setWorkspaceMode('sweep');
        s.sweep.setGridSize('16x16');
        s.sweep.setManeuver('kerbStrike');
        s.sweep.setMetric('cplvN');
        s.sweep.setShowContours(true);
        for (let i = 0; i < 4; i += 1) {
          await new Promise((r) => requestAnimationFrame(r));
        }
        await s.sweep.startSweep();
        const deadline = performance.now() + 45000;
        while (performance.now() < deadline) {
          const st = s.sweep.status();
          if (st === 'completed') break;
          if (st === 'error' || st === 'cancelled') {
            throw new Error('Sweep failed: ' + st + ' ' + (s.sweep.errorMessage() || ''));
          }
          await new Promise((r) => setTimeout(r, 40));
        }
        const canvas = document.getElementById('carpetHeatmapCanvas');
        if (canvas) {
          const rect = canvas.getBoundingClientRect();
          const cx = rect.left + rect.width * 0.58;
          const cy = rect.top + rect.height * 0.44;
          canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: cx, clientY: cy }));
        }
        for (let i = 0; i < 3; i += 1) {
          await new Promise((r) => requestAnimationFrame(r));
        }
        return {
          completedCells: s.sweep.completedCells(),
          totalCells: s.sweep.totalCells(),
          elapsedMs: s.sweep.elapsedMs(),
        };
      })()`, 60000);
      console.log(
        `  carpet sweep ready: ${sweepSummary.completedCells}/${sweepSummary.totalCells} cells in ${sweepSummary.elapsedMs.toFixed(1)} ms`,
      );
      await record('17-nextgen-sweep.png');
      await evaluate(`window.__FS01_WORKSTATION__.store.setWorkspaceMode('rig')`);
      await evaluate(
        buildRigPresentationReadyScript({
          label: 'rig presenting after returning from sweep',
          requireAppReady: false,
          timeoutMs: 30000,
          pollMs: 50,
        }),
        35000,
      );
    }

    if (want('04-export.png')) {
      await resetDefaultView({ showLoads: true, showAeroCoP: true });
      await evaluate(`(async () => {
        const s = window.__FS01_WORKSTATION__.store;
        s.excitationTabs.updateBoundary({ speedKph: 260, slopeDeg: 0, bankDeg: 0, surfaceGrip: 1.75, speedHold: true });
        const dl = Date.now() + 15000;
        while (Date.now() < dl && s.physics.status() === 'solving') {
          await new Promise((r) => setTimeout(r, 25));
        }
        for (let i = 0; i < 4; i += 1) {
          await new Promise((r) => requestAnimationFrame(r));
        }
      })()`);
      await evaluate(
        buildRigPresentationReadyScript({
          label: 'rig presenting before poster export',
          requireAppReady: false,
          timeoutMs: 15000,
          pollMs: 50,
        }),
        20000,
      );
      const posterBase64 = await evaluate(`(async () => {
        const res = await window.__FS01_WORKSTATION__.exportPoster(false);
        if (!res || !res.blob) {
          throw new Error('exportPoster returned null/empty result');
        }
        const buf = await res.blob.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
        }
        return btoa(binary);
      })()`, 30000);
      const info = saveCapture(run, '04-export.png', Buffer.from(posterBase64, 'base64'), targets, {
        label: 'poster canvas',
      });
      capturedMeta.push({ name: '04-export.png', ...info });
      console.log(
        `  captured 04-export.png (poster ${info.width}x${info.height}, ${(info.bytes / 1024).toFixed(1)} KiB, lumaStd=${info.variance.lumaStdDev.toFixed(1)})`,
      );
    }

    desktop.assertZeroErrors(`desktop v${APP_VERSION} capture`);
    await desktop.close();
    desktop = null;

    if (server.serverErrors.length > 0) {
      throw new Error(`Static server returned errors: ${JSON.stringify(server.serverErrors)}`);
    }

    publishCaptureRun(run, outputDir, targets);
    console.log(`ALL ${targets.length} v${APP_VERSION} DESKTOP WORKSTATION SCREENSHOTS CAPTURED AND VERIFIED -> ${outputDir}`);
  } finally {
    if (desktop) await desktop.close();
    await bridge.close();
    await server.close();
    rmSync(run.directory, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
