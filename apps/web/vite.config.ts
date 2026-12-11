import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, readFile } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import solidPlugin from 'vite-plugin-solid';
import {
  createDevSweepBridge,
  type DevSweepBridge,
} from '../../tools/lib/dev-sweep-bridge.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');
const R2_ASSETS_DIR = resolve(REPO_ROOT, 'packages/asset-pipeline/assets');
const ROOT_APP_VERSION = String(
  (JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8')) as { version: string }).version,
);

function resolveBasisTranscoderDir(): string {
  const require = createRequire(import.meta.url);
  const transcoderJs = require.resolve('three/examples/jsm/libs/basis/basis_transcoder.js', {
    paths: [REPO_ROOT, resolve(REPO_ROOT, 'packages/renderer')],
  });
  return dirname(transcoderJs);
}

const MIME_BY_EXT: Record<string, string> = {
  '.json': 'application/json; charset=utf-8',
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
      res.end(data);
    } catch {
      next();
    }
  };
}

function injectDevSweepScriptTag(html: string, initScript: string): string {
  const tag = `<script>${initScript}</script>`;
  const closeHeadIdx = html.indexOf('</head>');
  if (closeHeadIdx !== -1) {
    return `${html.slice(0, closeHeadIdx)}${tag}\n${html.slice(closeHeadIdx)}`;
  }
  return `${tag}\n${html}`;
}

function fs01AssetsAndDevSweepPlugin(isTauriDesktopBuild: boolean): Plugin {
  let outDir = resolve(HERE, 'dist');
  const basisDir = resolveBasisTranscoderDir();
  let activeDevBridge: DevSweepBridge | null = null;

  const ensureBridge = (): DevSweepBridge => {
    if (!activeDevBridge) {
      activeDevBridge = createDevSweepBridge({
        root: REPO_ROOT,
        requireBin: false,
      });
    }
    return activeDevBridge;
  };

  const attachBridgeCleanup = (httpServer: { once(event: 'close', cb: () => void): unknown } | null): void => {
    if (!httpServer) return;
    httpServer.once('close', () => {
      const bridge = activeDevBridge;
      activeDevBridge = null;
      if (bridge) {
        void bridge.close();
      }
    });
  };

  return {
    name: 'fs01-r2-assets-and-dev-sweep',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    transformIndexHtml: {
      order: 'pre',
      handler(html, ctx) {
        const versionedHtml = html.replace(/%FS01_APP_VERSION%/g, ROOT_APP_VERSION);
        if (isTauriDesktopBuild || !ctx.server) {
          return versionedHtml;
        }
        const bridge = ensureBridge();
        if (!existsSync(bridge.binPath)) {
          return versionedHtml;
        }
        return injectDevSweepScriptTag(versionedHtml, bridge.buildInitScript());
      },
    },
    configureServer(server) {
      if (!isTauriDesktopBuild) {
        attachBridgeCleanup(server.httpServer);
        server.middlewares.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
          const rawUrl = req.url ?? '/';
          const bridge = ensureBridge();
          if (!rawUrl.startsWith(bridge.prefix)) {
            next();
            return;
          }
          const url = new URL(rawUrl, 'http://127.0.0.1');
          void bridge
            .handleRequest(req, res, { url, method: req.method ?? 'GET' })
            .then((handled) => {
              if (!handled) next();
            })
            .catch(() => next());
        });
      }
      server.middlewares.use(createStaticAssetMiddleware(R2_ASSETS_DIR, basisDir));
    },
    configurePreviewServer(server) {
      if (!isTauriDesktopBuild) {
        attachBridgeCleanup(server.httpServer);
        server.middlewares.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
          const rawUrl = req.url ?? '/';
          const bridge = ensureBridge();
          if (rawUrl.startsWith(bridge.prefix)) {
            const url = new URL(rawUrl, 'http://127.0.0.1');
            void bridge
              .handleRequest(req, res, { url, method: req.method ?? 'GET' })
              .then((handled) => {
                if (!handled) next();
              })
              .catch(() => next());
            return;
          }
          const pathname = rawUrl.split('?')[0] ?? '/';
          if (
            (req.method === 'GET' || req.method === 'HEAD')
            && (pathname === '/' || pathname === '/index.html')
            && existsSync(bridge.binPath)
          ) {
            const indexPath = join(outDir, 'index.html');
            if (existsSync(indexPath)) {
              void readFile(indexPath, 'utf8')
                .then((html) => {
                  const injected = injectDevSweepScriptTag(html, bridge.buildInitScript());
                  const buf = Buffer.from(injected, 'utf8');
                  res.statusCode = 200;
                  res.setHeader('Content-Type', 'text/html; charset=utf-8');
                  res.setHeader('Content-Length', String(buf.byteLength));
                  res.setHeader('Cache-Control', 'no-store');
                  res.end(req.method === 'HEAD' ? undefined : buf);
                })
                .catch(() => next());
              return;
            }
          }
          next();
        });
      }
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
  };
}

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

export default defineConfig(({ mode }) => {
  const isTauriDesktopBuild =
    mode === 'desktop'
    || process.env.VITE_FS01_TAURI_BUILD === '1'
    || Boolean(process.env.TAURI_ENV_PLATFORM);

  return {
    define: {
      __FS01_TAURI_PRODUCTION_BUILD__: JSON.stringify(isTauriDesktopBuild),
    },
    plugins: [solidPlugin(), fs01AssetsAndDevSweepPlugin(isTauriDesktopBuild)],
    build: {
      target: 'es2022',
      rollupOptions: {
        output: {
          manualChunks: resolveManualChunk,
        },
      },
    },
  };
});
