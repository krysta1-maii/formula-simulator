import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { build } from 'vite';
import { launchCdpSession } from '../lib/cdp.mjs';
import { browserGate } from '../lib/chrome.mjs';
import { startStaticServer } from '../lib/static-server.mjs';
import { SKETCH_RECIPE_CATALOG, buildAllPlatePayloads, makeBaseConfig } from './recipes.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');
const DEFAULT_OUT_DIR = resolve(REPO_ROOT, 'target/sketch-plates');
const TMP_SITE_DIR = resolve(REPO_ROOT, 'target/.tmp-review/sketch-baker-site');
const ASSETS_DIR = resolve(REPO_ROOT, 'packages/asset-pipeline/assets');
const WASM_NODE_DIR = resolve(REPO_ROOT, 'crates/fs01-wasm/pkg-node');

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

function loadNodeWasm() {
  const wasmJs = join(WASM_NODE_DIR, 'fs01_wasm.js');
  if (!existsSync(wasmJs)) {
    throw new Error(`Missing Node WASM build at ${wasmJs}; run "npm run ci:wasm" first.`);
  }
  const prevCwd = process.cwd();
  process.chdir(WASM_NODE_DIR);
  try {
    const mod = requireFromRepo(wasmJs);
    mod.init();
    return mod;
  } finally {
    process.chdir(prevCwd);
  }
}

function createPoseSolver(wasm) {
  return function solvePose(configPatch, inputPatch = null, stepsAfter = 0, runTrim = false) {
    const cfg = makeBaseConfig();
    if (configPatch.spec) Object.assign(cfg.spec, configPatch.spec);
    if (configPatch.setup) Object.assign(cfg.setup, configPatch.setup);
    if (configPatch.condition) Object.assign(cfg.condition, configPatch.condition);
    if (configPatch.input) Object.assign(cfg.input, configPatch.input);

    const handle = wasm.create_instance(JSON.stringify(cfg), 500, 0, false);
    try {
      if (inputPatch) {
        wasm.set_input(handle, JSON.stringify(inputPatch));
      }
      if (runTrim) {
        wasm.trim(handle);
      }
      if (stepsAfter > 0) {
        wasm.step(handle, stepsAfter);
      }
      const core = new Float64Array(144);
      const ext = new Float64Array(30);
      wasm.export_frame(handle, core, ext);
      return {
        config: cfg,
        core: Array.from(core),
        extension: Array.from(ext),
      };
    } finally {
      wasm.dispose(handle);
    }
  };
}

function resolveBasisDir() {
  const transcoderJs = requireFromRepo.resolve('three/examples/jsm/libs/basis/basis_transcoder.js', {
    paths: [resolve(REPO_ROOT, 'packages/renderer'), REPO_ROOT],
  });
  return dirname(transcoderJs);
}

async function prepareHeadlessSite() {
  if (!existsSync(ASSETS_DIR)) {
    throw new Error(`R2 assets missing at ${ASSETS_DIR}; run "npm run build:assets" first.`);
  }
  await rm(TMP_SITE_DIR, { recursive: true, force: true });
  await mkdir(TMP_SITE_DIR, { recursive: true });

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
      outDir: TMP_SITE_DIR,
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

  await cp(ASSETS_DIR, resolve(TMP_SITE_DIR, 'assets'), { recursive: true });
  await mkdir(resolve(TMP_SITE_DIR, 'basis'), { recursive: true });
  await cp(resolveBasisDir(), resolve(TMP_SITE_DIR, 'basis'), { recursive: true });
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
  await prepareHeadlessSite();
  await mkdir(opts.outputDir, { recursive: true });

  const server = await startStaticServer(TMP_SITE_DIR, {
    cacheControl: 'no-store',
    crossOriginIsolation: true,
  });

  const session = await launchCdpSession({
    chromePath,
    profilePrefix: 'fs01-sketch-bake-',
    width: 1400,
    height: 900,
    gpuMode: opts.gpuMode,
    enablePage: true,
    enableRuntime: true,
  });

  try {
    await session.send('Page.navigate', { url: `${server.origin}/` });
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
    console.log(`[sketches:bake] Renderer ready (backend=${boot.backend}, webp=${shouldEmitWebp})`);

    const manifestEntries = [];

    for (const payload of selected) {
      const t0 = performance.now();
      const res = await session.evaluate(
        `window.__SKETCH_BAKER__.bakePlate(${JSON.stringify(payload)})`,
        60000,
      );

      if (session.pageErrors.length > 0 || session.consoleErrors.length > 0) {
        throw new Error(
          `Runtime errors while baking ${payload.drawingCode}: ${JSON.stringify({
            page: session.pageErrors,
            console: session.consoleErrors,
          })}`,
        );
      }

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
    await session.close();
    await server.close();
    await rm(TMP_SITE_DIR, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[sketches:bake] FAILED:', err);
  process.exit(1);
});
