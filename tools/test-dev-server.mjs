#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { request as httpRequest } from 'node:http';
import { dirname, join } from 'node:path';
import { mkdtemp, mkdir, writeFile, symlink, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolveRequestPath, createDevServer, parsePort } from './dev-server.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
let failures = 0;
let checks = 0;

function requestWithHost(port, host, path = '/') {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: '127.0.0.1', port, path, method: 'GET', headers: { Host: host }
    }, (response) => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
    request.on('error', reject);
    request.end();
  });
}

function check(name, ok, detail = '') {
  checks += 1;
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? '  ' + detail : ''));
  if (!ok) failures += 1;
}

const cases = [
  ['/index.html', 200],
  ['/../fs-secret/x', 403],
  ['/..%2fREADME.md', 403],
  ['/%00', 400],
  ['/src/../index.html', 200],
  ['/.git/config', 403],
  ['/.env', 403],
  ['/src/.hidden/file', 403],
  ['/.%65nv', 403]
];
for (const [url, status] of cases) {
  const result = resolveRequestPath(root, url);
  check('resolve ' + url, result.status === status, 'status ' + result.status + ' / ' + (result.reason || result.rel || ''));
}

const instance = await createDevServer({ root, port: 0 });
try {
  const base = 'http://' + instance.host + ':' + instance.port;
  const get = (path, options = {}) => fetch(base + path, options);

  const index = await get('/');
  check('GET / is 200 html', index.status === 200 && String(index.headers.get('content-type')).includes('text/html'), index.status + ' ' + index.headers.get('content-type'));
  check('GET / has no-store', index.headers.get('cache-control') === 'no-store', String(index.headers.get('cache-control')));
  check('GET / sets X-Content-Type-Options: nosniff', index.headers.get('x-content-type-options') === 'nosniff', String(index.headers.get('x-content-type-options')));

  const jsFile = await get('/src/js/00-core.js');
  check('GET .js includes charset=utf-8 and nosniff',
    jsFile.status === 200 && String(jsFile.headers.get('content-type')).includes('text/javascript; charset=utf-8') &&
      jsFile.headers.get('x-content-type-options') === 'nosniff',
    String(jsFile.headers.get('content-type')));
  const cssFile = await get('/src/styles.css');
  check('GET .css includes charset=utf-8',
    cssFile.status === 200 && String(cssFile.headers.get('content-type')).includes('text/css; charset=utf-8'),
    String(cssFile.headers.get('content-type')));

  check('parsePort supports PORT=0 and default fallback',
    parsePort('0') === 0 && parsePort(undefined) === 8731 && parsePort('') === 8731);
  let badPortRejected = true;
  for (const invalid of ['abc', '-1', '65536', '12.5']) {
    try {
      parsePort(invalid);
      badPortRejected = false;
    } catch (_) { /* expected */ }
  }
  check('parsePort rejects non-integer and out-of-range ports', badPortRejected);

  const traversal = await get('/..%2fREADME.md');
  check('GET /..%2fREADME.md is 403', traversal.status === 403, String(traversal.status));

  const directory = await get('/src');
  check('GET /src is 404 (no directory listing)', directory.status === 404, String(directory.status));

  const post = await get('/', { method: 'POST' });
  check('POST / is 405', post.status === 405, String(post.status));

  const head = await get('/', { method: 'HEAD' });
  const headBody = await head.text();
  check('HEAD / is 200 and empty', head.status === 200 && headBody.length === 0, head.status + ' body ' + headBody.length);

  const validHost = await requestWithHost(instance.port, '127.0.0.1:' + instance.port, '/package.json');
  check('loopback Host with listen port is 200', validHost === 200, String(validHost));
  const localhostHost = await requestWithHost(instance.port, 'localhost:' + instance.port);
  check('localhost Host with listen port is 200', localhostHost === 200, String(localhostHost));
  const ipv6Host = await requestWithHost(instance.port, '[::1]:' + instance.port);
  check('IPv6 loopback Host with listen port is 200', ipv6Host === 200, String(ipv6Host));
  const maliciousHost = await requestWithHost(instance.port, 'attacker.example:' + instance.port, '/package.json');
  check('malicious Host is 403 before file access', maliciousHost === 403, String(maliciousHost));
  const suffixHost = await requestWithHost(instance.port, '127.0.0.1.attacker.example:' + instance.port);
  check('loopback-looking suffix Host is 403', suffixHost === 403, String(suffixHost));
  const wrongPort = await requestWithHost(instance.port, '127.0.0.1:' + (instance.port + 1));
  check('loopback Host with wrong port is 403', wrongPort === 403, String(wrongPort));
} finally {
  await instance.close();
}

let rejectedPublicListen = false;
try {
  await createDevServer({ root, host: '0.0.0.0', port: 0 });
} catch (error) {
  rejectedPublicListen = /explicit allowedHosts/.test(error.message);
}
check('non-loopback listen without allowlist is rejected', rejectedPublicListen);

const publicInstance = await createDevServer({
  root, host: '0.0.0.0', port: 0, allowedHosts: ['dev.example.test']
});
try {
  const allowed = await requestWithHost(publicInstance.port, 'dev.example.test:' + publicInstance.port);
  check('explicitly allowed external Host is 200', allowed === 200, String(allowed));
  const local = await requestWithHost(publicInstance.port, '127.0.0.1:' + publicInstance.port);
  check('loopback remains available on allowlisted listener', local === 200, String(local));
  const malicious = await requestWithHost(publicInstance.port, 'other.example:' + publicInstance.port, '/package.json');
  check('unlisted external Host is 403', malicious === 403, String(malicious));
  const wrongPort = await requestWithHost(publicInstance.port, 'dev.example.test:' + (publicInstance.port + 1));
  check('allowed hostname with wrong port is 403', wrongPort === 403, String(wrongPort));
} finally {
  await publicInstance.close();
}

const tempRoot = await mkdtemp(join(tmpdir(), 'fs-dev-server-'));
await writeFile(join(tempRoot, 'index.html'), '<!doctype html><title>temp</title>', 'utf8');
await writeFile(join(tempRoot, '.env'), 'SECRET=do-not-serve', 'utf8');
await mkdir(join(tempRoot, '.git'));
await writeFile(join(tempRoot, '.git', 'config'), '[core]\n', 'utf8');
if (process.platform !== 'win32') {
  await symlink('/etc/passwd', join(tempRoot, 'escape'));
  await symlink(join(tempRoot, '.env'), join(tempRoot, 'dotfile-alias'));
  await symlink(tempRoot, join(tempRoot, 'self-root'));
}
const unreadablePath = join(tempRoot, 'unreadable.txt');
const testPermissions = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;
if (testPermissions) {
  await writeFile(unreadablePath, 'locked', 'utf8');
  await chmod(unreadablePath, 0o000);
}
const tempServer = await createDevServer({ root: tempRoot, port: 0 });
try {
  const base = 'http://' + tempServer.host + ':' + tempServer.port;
  for (const path of ['/.env', '/.git/config', '/.%65nv']) {
    const response = await fetch(base + path);
    check('GET ' + path + ' is 403', response.status === 403, String(response.status));
  }
  if (process.platform !== 'win32') {
    const escaped = await fetch(base + '/escape');
    check('symlink outside root is 403', escaped.status === 403, String(escaped.status));
    const alias = await fetch(base + '/dotfile-alias');
    check('symlink to dotfile is 403', alias.status === 403, String(alias.status));
    const selfRoot = await fetch(base + '/self-root');
    check('symlink resolving to root itself is 403', selfRoot.status === 403, String(selfRoot.status));
  }
  if (testPermissions) {
    const denied = await fetch(base + '/unreadable.txt');
    check('unreadable file returns 500 instead of 404', denied.status === 500, String(denied.status));
  }
} finally {
  if (testPermissions) {
    try { await chmod(unreadablePath, 0o644); } catch (_) { /* noop */ }
  }
  await tempServer.close();
  await rm(tempRoot, { recursive: true, force: true });
}

console.log('');
if (failures) {
  console.log('FAIL  ' + failures + ' / ' + checks + ' dev-server checks failed');
  process.exit(1);
}
console.log('PASS  ' + checks + ' dev-server checks');
