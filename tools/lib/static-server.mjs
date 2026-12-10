import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { extname, resolve, sep } from 'node:path';

export const DEFAULT_MIME_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.wasm', 'application/wasm'],
  ['.json', 'application/json; charset=utf-8'],
  ['.webmanifest', 'application/manifest+json; charset=utf-8'],
  ['.map', 'application/json; charset=utf-8'],
  ['.glb', 'model/gltf-binary'],
  ['.ktx2', 'image/ktx2'],
  ['.bin', 'application/octet-stream'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
]);

export const ISOLATION_HEADERS = Object.freeze({
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
});

export async function allocateFreePort(host = '127.0.0.1') {
  const srv = createNetServer();
  await new Promise((resolveListen, rejectListen) => {
    srv.once('error', rejectListen);
    srv.listen(0, host, () => resolveListen());
  });
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  await new Promise((resolveClose) => srv.close(() => resolveClose()));
  return port;
}

export async function startStaticServer(rootDir, {
  host = '127.0.0.1',
  port = 0,
  indexFile = 'index.html',
  crossOriginIsolation = false,
  cacheFiles = false,
  cacheControl = 'no-store',
  extraHeaders = null,
  allowMethods = null,
  logNotFound = false,
  mimeTypes = DEFAULT_MIME_TYPES,
  errorIsolationHeaders = true,
  handleRequest = null,
} = {}) {
  const resolvedRoot = resolve(rootDir);
  const sockets = new Set();
  const fileCache = cacheFiles ? new Map() : null;
  const serverRequests = [];
  const serverErrors = [];
  let requestCount = 0;

  const server = createServer(async (req, res) => {
    requestCount += 1;
    const method = req.method || 'GET';
    let pathname = '/';
    let requestPath = req.url || '/';

    if (handleRequest) {
      let url;
      try {
        url = new URL(req.url || '/', `http://${host}`);
      } catch {
        url = new URL('/', `http://${host}`);
      }
      requestPath = url.pathname;
      const isolationHeaders = crossOriginIsolation ? { ...ISOLATION_HEADERS } : {};
      try {
        const handled = await handleRequest(req, res, { url, method, isolationHeaders });
        if (handled) {
          return;
        }
      } catch {
        serverRequests.push({ method, path: requestPath, status: 500 });
        serverErrors.push({ method, pathname: requestPath, status: 500 });
        if (!res.headersSent) {
          const errHeaders = crossOriginIsolation && errorIsolationHeaders ? ISOLATION_HEADERS : undefined;
          if (errHeaders) {
            res.writeHead(500, errHeaders).end('Server error');
          } else {
            res.writeHead(500).end('Server error');
          }
        } else if (!res.writableEnded) {
          res.end();
        }
        return;
      }
    }

    if (allowMethods && !allowMethods.includes(method)) {
      res.writeHead(405).end('Method Not Allowed');
      return;
    }

    try {
      const url = new URL(req.url || '/', `http://${host}`);
      requestPath = url.pathname;
      pathname = decodeURIComponent(url.pathname);
      const rel = pathname === '/' ? indexFile : pathname.replace(/^\/+/, '');
      const target = resolve(resolvedRoot, rel);
      if (target !== resolvedRoot && !target.startsWith(resolvedRoot + sep)) {
        serverRequests.push({ method, path: requestPath, status: 403 });
        serverErrors.push({ method, pathname, status: 403 });
        res.writeHead(403).end('Forbidden');
        return;
      }

      let body = null;
      let size = 0;
      let contentType = 'application/octet-stream';

      if (fileCache) {
        let cached = fileCache.get(target);
        if (!cached) {
          const info = await stat(target);
          if (!info.isFile()) {
            if (logNotFound) console.log('[HTTP 404]', method, requestPath);
            serverRequests.push({ method, path: requestPath, status: 404 });
            serverErrors.push({ method, pathname, status: 404 });
            res.writeHead(404).end('Not found');
            return;
          }
          const data = await readFile(target);
          cached = {
            body: data,
            size: info.size,
            contentType: mimeTypes.get(extname(target).toLowerCase()) || 'application/octet-stream',
          };
          fileCache.set(target, cached);
        }
        body = method === 'HEAD' ? null : cached.body;
        size = cached.size;
        contentType = cached.contentType;
      } else {
        const info = await stat(target);
        if (!info.isFile()) {
          if (logNotFound) console.log('[HTTP 404]', method, requestPath);
          serverRequests.push({ method, path: requestPath, status: 404 });
          serverErrors.push({ method, pathname, status: 404 });
          res.writeHead(404).end('Not found');
          return;
        }
        size = info.size;
        body = method === 'HEAD' ? null : await readFile(target);
        contentType = mimeTypes.get(extname(target).toLowerCase()) || 'application/octet-stream';
      }

      const resolvedCacheControl = typeof cacheControl === 'function'
        ? cacheControl(pathname, target)
        : cacheControl;

      const headers = {
        'Content-Type': contentType,
        'Content-Length': size,
        'Cache-Control': resolvedCacheControl,
        'X-Content-Type-Options': 'nosniff',
      };
      if (crossOriginIsolation) {
        Object.assign(headers, ISOLATION_HEADERS);
      }
      if (extraHeaders) {
        const added = extraHeaders(pathname, target);
        if (added) Object.assign(headers, added);
      }

      serverRequests.push({ method, path: requestPath, status: 200, bytes: size });
      res.writeHead(200, headers);
      res.end(body);
    } catch (error) {
      const status = error?.code === 'ENOENT' ? 404 : 500;
      if (status === 404 && logNotFound) console.log('[HTTP 404]', method, pathname);
      serverRequests.push({ method, path: requestPath, status });
      serverErrors.push({ method, pathname, status });
      const errHeaders = crossOriginIsolation && errorIsolationHeaders ? ISOLATION_HEADERS : undefined;
      if (errHeaders) {
        res.writeHead(status, errHeaders).end(status === 404 ? 'Not found' : 'Server error');
      } else {
        res.writeHead(status).end(status === 404 ? 'Not found' : 'Server error');
      }
    }
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr !== 'object') {
    throw new Error('temporary HTTP server has no address');
  }

  let closed = false;
  return {
    origin: `http://${host}:${addr.port}`,
    port: addr.port,
    server,
    serverRequests,
    serverErrors,
    getRequestCount: () => requestCount,
    isClosed: () => closed,
    async close() {
      if (closed) return;
      closed = true;
      await new Promise((resolveClose) => {
        server.close(() => resolveClose());
        for (const socket of sockets) socket.destroy();
      });
    },
  };
}
