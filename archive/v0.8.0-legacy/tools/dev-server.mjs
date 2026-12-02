import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { readFile, realpath } from 'node:fs/promises';
import { extname, join, normalize, relative, isAbsolute, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8'
};

function containsDotfile(path) {
  return String(path).split(/[\\/]+/).some((part) => part.startsWith('.'));
}

function parseHostHeader(header) {
  if (typeof header !== 'string' || !header || header !== header.trim() || /[\s\\/@?#]/.test(header)) return null;
  try {
    const parsed = new URL('http://' + header);
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
    let hostname = parsed.hostname.toLowerCase();
    if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1);
    if (hostname.endsWith('.')) hostname = hostname.slice(0, -1);
    if (!hostname) return null;
    return { hostname, port: parsed.port ? Number(parsed.port) : 80 };
  } catch (_) {
    return null;
  }
}

function normalizeAllowedHost(value) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('allowedHosts entries must be non-empty hostnames');
  let hostname = value.trim();
  if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1);
  const hostHeader = isIP(hostname) === 6 ? '[' + hostname + ']:80' : hostname + ':80';
  const parsed = parseHostHeader(hostHeader);
  if (!parsed) throw new TypeError('allowedHosts entries must be hostnames without ports: ' + value);
  return parsed.hostname;
}

function isLoopbackHostname(hostname) {
  if (hostname === 'localhost' || hostname === '::1') return true;
  if (isIP(hostname) !== 4) return false;
  return Number(hostname.split('.')[0]) === 127;
}

export function isRequestHostAllowed(header, { port, allowedHosts = new Set() } = {}) {
  const parsed = parseHostHeader(header);
  if (!parsed || !Number.isInteger(port) || parsed.port !== port) return false;
  return isLoopbackHostname(parsed.hostname) || allowedHosts.has(parsed.hostname);
}

export function resolveRequestPath(root, requestUrl, { allowDotfiles = false } = {}) {
  let pathname;
  try {
    pathname = decodeURIComponent((requestUrl || '/').split('?')[0]);
  } catch (_) {
    return { status: 400, reason: 'bad-uri' };
  }
  if (pathname.includes('\0')) return { status: 400, reason: 'nul-byte' };
  if (pathname === '/') pathname = '/index.html';
  const target = normalize(join(root, pathname));
  const rel = relative(root, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    return { status: 403, reason: 'outside-root' };
  }
  if (!allowDotfiles && containsDotfile(rel)) {
    return { status: 403, reason: 'dotfile' };
  }
  return { status: 200, path: target, rel };
}

function send(res, status, body, headers = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  res.writeHead(status, Object.assign({
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': payload.length
  }, headers));
  if (res.req && res.req.method === 'HEAD') res.end();
  else res.end(payload);
}

export function parsePort(raw, fallback = 8731) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) throw new RangeError('PORT must be an integer between 0 and 65535: ' + raw);
  const value = Number(text);
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new RangeError('PORT must be an integer between 0 and 65535: ' + raw);
  }
  return value;
}

export async function createDevServer({
  root = ROOT,
  port = 0,
  host = '127.0.0.1',
  allowDotfiles = false,
  allowedHosts = []
} = {}) {
  if (!Array.isArray(allowedHosts)) throw new TypeError('allowedHosts must be an array of hostnames');
  const allowedHostnames = new Set(allowedHosts.map(normalizeAllowedHost));
  const listenerHostname = normalizeAllowedHost(host);
  if (!isLoopbackHostname(listenerHostname) && allowedHostnames.size === 0) {
    throw new Error('non-loopback listen requires an explicit allowedHosts list');
  }
  const realRoot = await realpath(root);
  const server = createServer(async (req, res) => {
    const address = server.address();
    const expectedPort = address && typeof address === 'object' ? address.port : port;
    if (!isRequestHostAllowed(req.headers.host, { port: expectedPort, allowedHosts: allowedHostnames })) {
      send(res, 403, 'Forbidden host');
      return;
    }
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      send(res, 405, 'Method not allowed', { Allow: 'GET, HEAD' });
      return;
    }
    const resolved = resolveRequestPath(root, req.url || '/', { allowDotfiles });
    if (resolved.status !== 200) {
      send(res, resolved.status, resolved.status === 400 ? 'Bad request' : 'Forbidden');
      return;
    }
    try {
      const actual = await realpath(resolved.path);
      const rel = relative(realRoot, actual);
      if (!rel || rel.startsWith('..') || isAbsolute(rel) || (!allowDotfiles && containsDotfile(rel))) {
        send(res, 403, 'Forbidden');
        return;
      }
      const body = await readFile(actual);
      const type = TYPES[extname(actual).toLowerCase()] || 'application/octet-stream';
      send(res, 200, body, { 'Content-Type': type });
    } catch (error) {
      const code = error && error.code;
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') {
        send(res, 404, 'Not found');
      } else {
        send(res, 500, 'Internal server error');
      }
    }
  });
  await new Promise((resolvePromise, rejectPromise) => {
    const onError = (error) => rejectPromise(error);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      resolvePromise();
    });
  });
  const address = server.address();
  return {
    server,
    port: address && typeof address === 'object' ? address.port : port,
    host,
    close: () => new Promise((resolvePromise, rejectPromise) => {
      server.close((error) => (error ? rejectPromise(error) : resolvePromise()));
    })
  };
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const port = parsePort(process.env.PORT ?? '8731', 8731);
  const host = process.env.HOST || '127.0.0.1';
  const allowedHosts = (process.env.ALLOWED_HOSTS || '').split(',').map((value) => value.trim()).filter(Boolean);
  const instance = await createDevServer({ port, host, allowedHosts });
  console.log('dev server: http://' + instance.host + ':' + instance.port);
  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    instance.close().finally(() => {
      process.exit(signal === 'SIGINT' ? 130 : 143);
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
