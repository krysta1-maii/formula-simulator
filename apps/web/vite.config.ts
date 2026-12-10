import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import solidPlugin from 'vite-plugin-solid';
import { buildPrecacheManifest, injectPrecacheManifest } from './src/platform/pwa/precache';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');
const R2_ASSETS_DIR = resolve(REPO_ROOT, 'packages/asset-pipeline/assets');
const PUBLIC_SW_TEMPLATE = resolve(HERE, 'public/sw.js');

function resolveBasisTranscoderDir(): string {
  const require = createRequire(import.meta.url);
  const transcoderJs = require.resolve('three/examples/jsm/libs/basis/basis_transcoder.js', {
    paths: [REPO_ROOT, resolve(REPO_ROOT, 'packages/renderer')],
  });
  return dirname(transcoderJs);
}

const MIME_BY_EXT: Record<string, string> = {
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.bin': 'application/octet-stream',
  '.ktx2': 'image/ktx2',
  '.js': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

function resolveSafeAssetPath(baseDir: string, rawRel: string): string | null {
  if (!rawRel || rawRel.startsWith('/') || rawRel.includes('\0') || rawRel.includes('\\') || rawRel.includes('..')) {
    return null;
  }
  const resolvedBase = resolve(baseDir);
  const candidate = resolve(resolvedBase, rawRel);
  if (!candidate.startsWith(resolvedBase + sep)) {
    return null;
  }
  return candidate;
}

function createStaticAssetMiddleware(r2Dir: string, basisDir: string) {
  return async (
    req: { url?: string | undefined },
    res: { statusCode: number; setHeader(k: string, v: string): void; end(b?: Uint8Array | string): void },
    next: () => void,
  ) => {
    const rawUrl = req.url ?? '';
    const rawPathname = rawUrl.split('?')[0] ?? '';
    let pathname: string;
    try {
      pathname = decodeURIComponent(rawPathname);
    } catch {
      next();
      return;
    }
    if (pathname === '/sw.js') {
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Service-Worker-Allowed', '/');
      next();
      return;
    }
    if (pathname === '/manifest.webmanifest') {
      res.setHeader('Content-Type', MIME_BY_EXT['.webmanifest']!);
      next();
      return;
    }
    let filePath: string | null = null;
    if (pathname.startsWith('/assets/basis/')) {
      const rel = pathname.slice('/assets/basis/'.length);
      filePath = resolveSafeAssetPath(basisDir, rel);
    } else if (pathname.startsWith('/assets/')) {
      const rel = pathname.slice('/assets/'.length);
      const candidate = resolveSafeAssetPath(r2Dir, rel);
      if (candidate && existsSync(candidate)) filePath = candidate;
    }
    if (!filePath || !existsSync(filePath)) {
      next();
      return;
    }
    try {
      const data = await readFile(filePath);
      res.statusCode = 200;
      res.setHeader('Content-Type', MIME_BY_EXT[extname(filePath)] ?? 'application/octet-stream');
      res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
      res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      res.end(data);
    } catch {
      next();
    }
  };
}

async function collectDistFiles(rootDir: string, currentDir = rootDir): Promise<string[]> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectDistFiles(rootDir, fullPath)));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files;
}

async function emitDeterministicServiceWorker(outDir: string): Promise<void> {
  if (!existsSync(join(outDir, 'index.html'))) {
    return;
  }
  const template = await readFile(PUBLIC_SW_TEMPLATE, 'utf8');
  const distFiles = await collectDistFiles(outDir);
  const manifestInputs = await Promise.all(
    distFiles.map(async (absPath) => {
      const relPath = relative(outDir, absPath).split(sep).join('/');
      const buf = await readFile(absPath);
      const sha256 = createHash('sha256').update(buf).digest('hex');
      return { path: relPath, sha256, bytes: buf.byteLength };
    }),
  );
  const manifest = buildPrecacheManifest(manifestInputs, {
    versionPrefix: 'v0.12.1',
    hashManifest: (canonicalPayload) => createHash('sha256').update(canonicalPayload).digest('hex'),
  });
  const requiredExact = [
    '/index.html',
    '/manifest.webmanifest',
    '/assets/fs01-2026-car.glb',
    '/assets/studio-env.bin',
    '/assets/manifest.v1.json',
    '/assets/basis/basis_transcoder.js',
    '/assets/basis/basis_transcoder.wasm',
  ];
  for (const reqPath of requiredExact) {
    if (!manifest.assets.includes(reqPath)) {
      throw new Error(`PWA precache manifest missing required asset: ${reqPath}`);
    }
  }
  const emittedBundleAssets = manifestInputs
    .map((entry) => `/${entry.path}`)
    .filter((assetPath) => assetPath !== '/sw.js' && /\.(?:js|css)$/i.test(assetPath));
  for (const bundleAsset of emittedBundleAssets) {
    if (!manifest.assets.includes(bundleAsset)) {
      throw new Error(`PWA precache manifest missing emitted chunk: ${bundleAsset}`);
    }
  }
  const requiredLazyChunkPrefixes = [
    '/assets/CarpetSweepWorkspace-',
    '/assets/GraphicsSettingsModal-',
    '/assets/SelfTestModal-',
    '/assets/SketchPlateViewer-',
  ];
  for (const prefix of requiredLazyChunkPrefixes) {
    if (!manifest.assets.some((assetPath) => assetPath.startsWith(prefix) && assetPath.endsWith('.js'))) {
      throw new Error(`PWA precache manifest missing lazy chunk matching: ${prefix}*.js`);
    }
  }
  const swSource = injectPrecacheManifest(template, manifest);
  await writeFile(join(outDir, 'sw.js'), swSource, 'utf8');
}

function fs01AssetsPlugin(): Plugin {
  let outDir = resolve(HERE, 'dist');
  const basisDir = resolveBasisTranscoderDir();
  return {
    name: 'fs01-r2-assets',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use(createStaticAssetMiddleware(R2_ASSETS_DIR, basisDir));
    },
    configurePreviewServer(server) {
      server.middlewares.use(createStaticAssetMiddleware(R2_ASSETS_DIR, basisDir));
    },
    async writeBundle() {
      const targetAssets = join(outDir, 'assets');
      const targetBasis = join(targetAssets, 'basis');
      await mkdir(targetAssets, { recursive: true });
      await cp(R2_ASSETS_DIR, targetAssets, { recursive: true });
      await mkdir(targetBasis, { recursive: true });
      await cp(join(basisDir, 'basis_transcoder.js'), join(targetBasis, 'basis_transcoder.js'));
      await cp(join(basisDir, 'basis_transcoder.wasm'), join(targetBasis, 'basis_transcoder.wasm'));
    },
    async closeBundle() {
      await emitDeterministicServiceWorker(outDir);
    },
  };
}

const crossOriginIsolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

function resolveManualChunk(rawId: string): string | undefined {
  const id = rawId.replace(/\\/g, '/');
  if (id.includes('/node_modules/solid-js/')) {
    return 'vendor-solid';
  }
  if (id.includes('/node_modules/three/')) {
    if (id.includes('/node_modules/three/examples/')) {
      return 'vendor-three-addons';
    }
    if (
      id.includes('/node_modules/three/build/three.webgpu')
      || id.includes('/node_modules/three/build/three.tsl')
    ) {
      return 'vendor-three-webgpu';
    }
    return 'vendor-three-core';
  }
  if (id.includes('/packages/protocol/src/') || id.includes('/@fs01/protocol/src/')) {
    return 'fs01-protocol';
  }
  if (id.includes('/packages/oscilloscope/src/') || id.includes('/@fs01/oscilloscope/src/')) {
    return 'fs01-oscilloscope';
  }
  if (id.includes('/packages/renderer/src/') || id.includes('/@fs01/renderer/src/')) {
    return 'fs01-renderer';
  }
  return undefined;
}

export default defineConfig({
  plugins: [solidPlugin(), fs01AssetsPlugin()],
  server: { headers: crossOriginIsolationHeaders },
  preview: { headers: crossOriginIsolationHeaders },
  build: {
    target: 'es2022',
    rollupOptions: {
      output: {
        manualChunks: resolveManualChunk,
      },
    },
  },
  worker: { format: 'es' },
});
