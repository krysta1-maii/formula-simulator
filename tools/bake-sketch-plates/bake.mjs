import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import { build } from 'vite';
import { launchCdpSession } from '../lib/cdp.mjs';
import { browserGate } from '../lib/chrome.mjs';
import { startStaticServer } from '../lib/static-server.mjs';
import { SKETCH_RECIPE_CATALOG, buildAllPlatePayloads, makeBaseInput } from './recipes.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');
const DEFAULT_OUT_DIR = resolve(REPO_ROOT, 'target/sketch-plates');
const TMP_REVIEW_ROOT = resolve(REPO_ROOT, 'target/.tmp-review');
const ASSETS_DIR = resolve(REPO_ROOT, 'packages/asset-pipeline/assets');
const WASM_NODE_DIR = resolve(REPO_ROOT, 'target/fs01-wasm-node');
const EXPECTED_PROTOCOL_VERSION = 6;
const EPISODE_BUNDLE_VERSION = 3;
const CORE_FRAME_WORDS = 144;
const EXT_FRAME_WORDS = 30;
const FRAME_PAIR_WORDS = CORE_FRAME_WORDS + EXT_FRAME_WORDS;

const requireFromRepo = createRequire(resolve(REPO_ROOT, 'package.json'));

function parseArgs(argv) {
  let outputDir = DEFAULT_OUT_DIR;
  let only = null;
  let listOnly = false;
  let emitWebp = 'auto';
  let gpuMode = 'webgpu-auto';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--list') {
      listOnly = true;
    } else if (arg === '--output-dir' && argv[i + 1]) {
      outputDir = resolve(process.cwd(), argv[++i]);
    } else if (arg === '--only' && argv[i + 1]) {
      only = argv[++i]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === '--webp') {
      emitWebp = 'always';
    } else if (arg === '--no-webp') {
      emitWebp = 'never';
    } else if (arg === '--gpu-mode' && argv[i + 1]) {
      gpuMode = argv[++i];
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { outputDir, only, listOnly, emitWebp, gpuMode };
}

function detectCwebp() {
  const res = spawnSync('cwebp', ['-version'], { encoding: 'utf8' });
  return res.status === 0;
}

function encodeWebpFile(pngPath, webpPath, quality = 90) {
  const res = spawnSync('cwebp', ['-q', String(quality), pngPath, '-o', webpPath], {
    encoding: 'utf8',
  });
  if (res.status !== 0) {
    throw new Error(`cwebp failed for ${pngPath}: ${res.stderr || res.stdout}`);
  }
  return readFileSync(webpPath).byteLength;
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

export function verifyManuscriptPng(filePath) {
  const buf = readFileSync(filePath);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (buf.length < 45 || !buf.subarray(0, 8).equals(sig)) {
    throw new Error(`Invalid PNG signature: ${filePath}`);
  }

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

  if (width !== 1280 || height !== 720) {
    throw new Error(`Unexpected plate dimensions ${width}x${height} in ${filePath} (expected 1280x720)`);
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`Unsupported PNG format depth=${bitDepth} colorType=${colorType} in ${filePath}`);
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idatChunks));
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
      pixels[dstRow + x] = val;
    }
  }

  const totalPixels = width * height;
  let paperPixels = 0;
  let darkInkPixels = 0;
  let amberHighlightPixels = 0;

  for (let i = 0; i < totalPixels; i += 1) {
    const r = pixels[i * bpp];
    const g = pixels[i * bpp + 1];
    const b = pixels[i * bpp + 2];
    if (r > 220 && g > 214 && b > 198 && r - b < 32) {
      paperPixels += 1;
    }
    if (r < 95 && g < 100 && b < 108) {
      darkInkPixels += 1;
    }
    if (r > 175 && g > 110 && b < 185 && r - b > 48) {
      amberHighlightPixels += 1;
    }
  }

  const paperRatio = paperPixels / totalPixels;
  const darkInkRatio = darkInkPixels / totalPixels;
  const amberRatio = amberHighlightPixels / totalPixels;

  if (paperRatio < 0.25) {
    throw new Error(`Paper background ratio too low (${paperRatio.toFixed(4)}) in ${filePath}`);
  }
  if (darkInkRatio < 0.004) {
    throw new Error(`Charcoal ink ratio too low (${darkInkRatio.toFixed(4)}) in ${filePath}`);
  }
  if (amberRatio < 0.002) {
    throw new Error(`Target amber highlight missing (${amberRatio.toFixed(5)}) in ${filePath}`);
  }

  return {
    width,
    height,
    bytes: buf.length,
    paperRatio: Number(paperRatio.toFixed(4)),
    darkInkRatio: Number(darkInkRatio.toFixed(4)),
    amberRatio: Number(amberRatio.toFixed(4)),
  };
}

export function loadNodeWasm() {
  const wasmJs = join(WASM_NODE_DIR, 'fs01_wasm.js');
  if (!existsSync(wasmJs)) {
    throw new Error(`Missing Node WASM build at ${wasmJs}; run "npm run ci:wasm" first.`);
  }
  const prevCwd = process.cwd();
  process.chdir(WASM_NODE_DIR);
  try {
    const mod = requireFromRepo(wasmJs);
    const protocolVersion = mod.init();
    if (protocolVersion !== EXPECTED_PROTOCOL_VERSION) {
      throw new Error(`Unexpected fs01-wasm protocolVersion=${protocolVersion} (expected ${EXPECTED_PROTOCOL_VERSION})`);
    }
    return mod;
  } finally {
    process.chdir(prevCwd);
  }
}

function parseFs02SingleTrack(bytes, resolvedInput, sampleSelector = 'last') {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 48) {
    throw new Error(`Invalid FS02 payload byteLength=${bytes?.byteLength ?? 0}`);
  }
  const magic = Buffer.from(bytes.buffer, bytes.byteOffset, 4).toString('ascii');
  if (magic !== 'FS02') {
    throw new Error(`Invalid FS02 magic: ${magic}`);
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, 48);
  const version = dv.getUint32(4, true);
  const trackCount = dv.getUint32(8, true);
  const frameStride = dv.getUint32(12, true);
  const metaLen = dv.getUint32(32, true);
  const payloadOff = dv.getUint32(36, true);
  const totalFrameWords = dv.getUint32(40, true);
  if (version !== EPISODE_BUNDLE_VERSION || trackCount < 1 || frameStride !== FRAME_PAIR_WORDS) {
    throw new Error(`Unexpected FS02 header: version=${version}, tracks=${trackCount}, stride=${frameStride}`);
  }
  if (payloadOff % 8 !== 0 || payloadOff + totalFrameWords * 8 > bytes.byteLength) {
    throw new Error(`Invalid FS02 payload bounds: payloadOff=${payloadOff}, totalFrameWords=${totalFrameWords}`);
  }
  const metaJson = Buffer.from(bytes.buffer, bytes.byteOffset + 48, metaLen).toString('utf8');
  const meta = JSON.parse(metaJson);
  const track = meta.tracks?.[0];
  if (!track || !track.geometrySnapshot || !(track.sampleCount >= 1)) {
    throw new Error('FS02 track metadata missing geometrySnapshot or samples');
  }
  const sampleCount = track.sampleCount;
  const sampleIndex = sampleSelector === 'last'
    ? sampleCount - 1
    : Math.max(0, Math.min(sampleCount - 1, Number(sampleSelector) || 0));
  const frameByteOffset = bytes.byteOffset + payloadOff + sampleIndex * FRAME_PAIR_WORDS * 8;
  const frameWords = new Float64Array(bytes.buffer, frameByteOffset, FRAME_PAIR_WORDS);
  const core = Array.from(frameWords.subarray(0, CORE_FRAME_WORDS));
  const extension = Array.from(frameWords.subarray(CORE_FRAME_WORDS, FRAME_PAIR_WORDS));
  return {
    input: track.geometrySnapshot.inputSnapshot ?? resolvedInput,
    trackGeometry: track.geometrySnapshot,
    core,
    extension,
  };
}

export function createPoseSolver(wasm) {
  let nextEpoch = 1;
  return function solvePose(inputPatch = {}, sampleSelector = 'last') {
    const base = makeBaseInput();
    const vehicle = { ...base.vehicle, ...(inputPatch.vehicle ?? {}) };
    const setup = { ...base.setup, ...(inputPatch.setup ?? {}) };
    const boundary = { ...base.boundary, ...(inputPatch.boundary ?? {}) };
    const excitation = inputPatch.excitation === undefined ? base.excitation : inputPatch.excitation;
    const resolvedInput = { vehicle, setup, boundary, excitation };

    const jobId = wasm.create_episode_job(JSON.stringify({
      episodeEpoch: nextEpoch++,
      tracks: [{ id: 'sketch', label: 'Sketch', vehicle, setup }],
      boundary,
      excitation,
      stepHz: 500,
      seed: 0,
      chunkSamples: 64,
    }));

    let finished = false;
    try {
      let iterations = 0;
      while (iterations < 512) {
        const status = JSON.parse(wasm.step_episode_job(jobId, 64, null, null));
        if (status.done === true) break;
        iterations += 1;
      }
      const fs02Bytes = wasm.finish_episode_job(jobId);
      finished = true;
      return parseFs02SingleTrack(fs02Bytes, resolvedInput, sampleSelector);
    } finally {
      if (!finished) {
        try {
          wasm.cancel_episode_job(jobId);
        } catch {
        }
      }
    }
  };
}

function resolveBasisDir() {
  const transcoderJs = requireFromRepo.resolve('three/examples/jsm/libs/basis/basis_transcoder.js', {
    paths: [resolve(REPO_ROOT, 'packages/renderer'), REPO_ROOT],
  });
  return dirname(transcoderJs);
}

async function prepareHeadlessSite(siteDir) {
  if (!existsSync(ASSETS_DIR)) {
    throw new Error(`R2 assets missing at ${ASSETS_DIR}; run "npm run build:assets" first.`);
  }
  await mkdir(siteDir, { recursive: true });

  const threeRoot = resolve(REPO_ROOT, 'packages/renderer/node_modules/three');

  await build({
    root: HERE,
    base: './',
    publicDir: false,
    resolve: {
      alias: [
        { find: /^@fs01\/renderer$/, replacement: resolve(REPO_ROOT, 'packages/renderer/src/index.ts') },
        { find: /^@fs01\/carGeometry$/, replacement: resolve(REPO_ROOT, 'packages/renderer/src/carGeometry.ts') },
        { find: /^@fs01\/protocol$/, replacement: resolve(REPO_ROOT, 'packages/protocol/src/index.ts') },
        { find: /^three\/addons\/(.*)$/, replacement: resolve(threeRoot, 'examples/jsm/$1') },
        { find: /^three\/webgpu$/, replacement: resolve(threeRoot, 'build/three.webgpu.js') },
        { find: /^three\/tsl$/, replacement: resolve(threeRoot, 'build/three.tsl.js') },
        { find: /^three$/, replacement: resolve(threeRoot, 'build/three.module.js') },
      ],
    },
    build: {
      outDir: siteDir,
      emptyOutDir: true,
      target: 'es2022',
      sourcemap: false,
      chunkSizeWarningLimit: 1200,
      rollupOptions: {
        input: resolve(HERE, 'index.html'),
      },
    },
    logLevel: 'warn',
  });

  await cp(ASSETS_DIR, resolve(siteDir, 'assets'), { recursive: true });
  await mkdir(resolve(siteDir, 'basis'), { recursive: true });
  await cp(resolveBasisDir(), resolve(siteDir, 'basis'), { recursive: true });
}

function assertNoCdpErrors(session, stageLabel) {
  const details = {};
  const fields = [
    'pageErrors',
    'consoleErrors',
    'workerErrors',
    'logErrors',
    'networkErrors',
    'networkFailures',
    'httpErrors',
    'serverErrors',
    'eventErrors',
    'externalRequests',
  ];
  for (const field of fields) {
    const list = session[field];
    if (Array.isArray(list) && list.length > 0) {
      details[field] = list;
    }
  }
  if (Object.keys(details).length > 0) {
    throw new Error(`CDP errors during ${stageLabel}: ${JSON.stringify(details)}`);
  }
}

function decodeDataUrlPng(dataUrl) {
  const prefix = 'data:image/png;base64,';
  if (!dataUrl.startsWith(prefix)) {
    throw new Error('Unexpected PNG data URL prefix');
  }
  return Buffer.from(dataUrl.slice(prefix.length), 'base64');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.listOnly) {
    for (const entry of SKETCH_RECIPE_CATALOG) {
      console.log(`${entry.drawingCode}  ${entry.subsystemId.padEnd(21)}  ${entry.titleZh} — ${entry.focusHintZh}`);
    }
    return;
  }

  const chromePath = browserGate('bake-sketch-plates', { required: true });
  const hasCwebp = detectCwebp();
  if (opts.emitWebp === 'always' && !hasCwebp) {
    throw new Error('--webp requested, but "cwebp" binary is not installed on PATH');
  }
  const shouldEmitWebp = opts.emitWebp === 'always' || (opts.emitWebp === 'auto' && hasCwebp);

  const wasm = loadNodeWasm();
  const allPayloads = buildAllPlatePayloads(createPoseSolver(wasm));
  const selected = opts.only
    ? allPayloads.filter(
        (p) =>
          opts.only.includes(p.drawingCode)
          || opts.only.includes(p.subsystemId)
          || opts.only.includes(p.id),
      )
    : allPayloads;

  if (selected.length === 0) {
    throw new Error(`No matching sketch recipes found for --only ${opts.only?.join(',')}`);
  }

  console.log(`[sketches:bake] Preparing headless baker for ${selected.length} plate(s)...`);
  await mkdir(TMP_REVIEW_ROOT, { recursive: true });
  const tmpSiteDir = await mkdtemp(join(TMP_REVIEW_ROOT, 'sketch-baker-site-'));
  let server = null;
  let session = null;
  let cleaned = false;

  const cleanupAll = async () => {
    if (cleaned) return;
    cleaned = true;
    const errors = [];
    if (session) {
      try {
        await session.close();
      } catch (err) {
        errors.push(err);
      }
      session = null;
    }
    if (server) {
      try {
        await server.close();
      } catch (err) {
        errors.push(err);
      }
      server = null;
    }
    try {
      await rm(tmpSiteDir, { recursive: true, force: true });
    } catch (err) {
      errors.push(err);
    }
    if (errors.length > 0) {
      console.error('[sketches:bake] Cleanup warnings:', errors);
    }
  };

  const onSignal = (signal) => {
    void cleanupAll().finally(() => {
      process.exit(signal === 'SIGINT' ? 130 : 143);
    });
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    await prepareHeadlessSite(tmpSiteDir);
    await mkdir(opts.outputDir, { recursive: true });

    server = await startStaticServer(tmpSiteDir, {
      cacheControl: 'no-store',
    });

    session = await launchCdpSession({
      chromePath,
      profilePrefix: 'fs01-sketch-bake-',
      width: 1400,
      height: 900,
      gpuMode: opts.gpuMode,
      enablePage: true,
      enableRuntime: true,
      enableLog: true,
      enableNetwork: true,
      allowedOrigin: server.origin,
    });

    const nav = await session.send('Page.navigate', { url: `${server.origin}/` });
    if (nav?.errorText) {
      throw new Error(`Page.navigate failed: ${nav.errorText}`);
    }
    const boot = await session.evaluate(
      `(async () => {
        const deadline = performance.now() + 45000;
        while (performance.now() < deadline) {
          const b = window.__SKETCH_BAKER__;
          if (b?.error) throw new Error(b.error);
          if (b?.ready) return { backend: b.backend };
          await new Promise((r) => setTimeout(r, 60));
        }
        throw new Error('Timed out waiting for __SKETCH_BAKER__.ready');
      })()`,
      50000,
    );
    assertNoCdpErrors(session, 'boot');
    console.log(`[sketches:bake] Renderer ready (backend=${boot.backend}, webp=${shouldEmitWebp})`);

    const manifestEntries = [];

    for (const payload of selected) {
      const t0 = performance.now();
      const res = await session.evaluate(
        `window.__SKETCH_BAKER__.bakePlate(${JSON.stringify(payload)})`,
        60000,
      );
      assertNoCdpErrors(session, payload.drawingCode);

      const baseBuf = decodeDataUrlPng(res.basePngDataUrl);
      const annBuf = decodeDataUrlPng(res.annotatedPngDataUrl);

      const basePngPath = resolve(opts.outputDir, `${payload.id}-base.png`);
      const annPngPath = resolve(opts.outputDir, `${payload.id}-annotated.png`);
      const overlaySvgPath = resolve(opts.outputDir, `${payload.id}-overlay.svg`);
      const standaloneSvgPath = resolve(opts.outputDir, `${payload.id}-standalone.svg`);

      await writeFile(basePngPath, baseBuf);
      await writeFile(annPngPath, annBuf);
      await writeFile(overlaySvgPath, res.overlaySvgMarkup, 'utf8');
      await writeFile(standaloneSvgPath, res.standaloneSvgMarkup, 'utf8');

      const baseStats = verifyManuscriptPng(basePngPath);
      const annStats = verifyManuscriptPng(annPngPath);

      let baseWebpBytes = null;
      let annWebpBytes = null;
      if (shouldEmitWebp) {
        baseWebpBytes = encodeWebpFile(basePngPath, resolve(opts.outputDir, `${payload.id}-base.webp`));
        annWebpBytes = encodeWebpFile(annPngPath, resolve(opts.outputDir, `${payload.id}-annotated.webp`));
      }

      const elapsedMs = Math.round(performance.now() - t0);
      manifestEntries.push({
        id: payload.id,
        subsystemId: payload.subsystemId,
        drawingCode: payload.drawingCode,
        titleZh: payload.titleZh,
        focusHintZh: payload.focusHintZh,
        captionZh: payload.captionZh,
        elapsedMs,
        basePng: baseStats,
        annotatedPng: annStats,
        baseWebpBytes,
        annotatedWebpBytes: annWebpBytes,
        projectedAnchors: res.projectedAnchors,
      });

      const webpNote = baseWebpBytes !== null ? `, base.webp=${(baseWebpBytes / 1024).toFixed(1)} KiB` : '';
      console.log(
        `  [OK] ${payload.drawingCode} (${payload.subsystemId}) ${elapsedMs} ms — base.png=${(baseStats.bytes / 1024).toFixed(1)} KiB${webpNote}, amber=${(baseStats.amberRatio * 100).toFixed(2)}%`,
      );
    }

    const manifestPath = resolve(opts.outputDir, 'manifest.json');
    await writeFile(
      manifestPath,
      `${JSON.stringify({ backend: boot.backend, count: manifestEntries.length, plates: manifestEntries }, null, 2)}\n`,
      'utf8',
    );
    console.log(`[sketches:bake] Completed ${manifestEntries.length} plate(s) -> ${opts.outputDir}`);
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await cleanupAll();
  }
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main().catch((err) => {
    console.error('[sketches:bake] FAILED:', err);
    process.exit(1);
  });
}
