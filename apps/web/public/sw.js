/* Formula Simulator FS-01 · Offline-First Service Worker (R5-2 / v5.4) */
/* eslint-disable no-restricted-globals */

const PRECACHE_VERSION = '__FS01_PRECACHE_VERSION__';
const CACHE_PREFIX = 'fs01-pwa-precache-';
const CACHE_NAME = `${CACHE_PREFIX}${PRECACHE_VERSION}`;
const PRECACHE_ASSETS = ["__FS01_PRECACHE_MANIFEST__"];

const ISOLATION_HEADERS = Object.freeze({
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
});

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

function isValidPrecacheList(list) {
  return (
    Array.isArray(list)
    && list.length > 0
    && list.every(
      (item) => typeof item === 'string' && item.startsWith('/') && !item.startsWith('//'),
    )
  );
}

function canonicalizePathname(pathname) {
  if (!pathname || pathname === '/') return '/index.html';
  return pathname;
}

function withIsolationHeaders(response) {
  if (!response || response.type === 'opaque' || response.status === 0) {
    return response;
  }
  const headers = new Headers(response.headers);
  if (headers.has('content-encoding')) {
    headers.delete('content-encoding');
    headers.delete('content-length');
  }
  headers.set('Cross-Origin-Opener-Policy', ISOLATION_HEADERS['Cross-Origin-Opener-Policy']);
  headers.set('Cross-Origin-Embedder-Policy', ISOLATION_HEADERS['Cross-Origin-Embedder-Policy']);
  headers.set('Cross-Origin-Resource-Policy', ISOLATION_HEADERS['Cross-Origin-Resource-Policy']);
  const body = NULL_BODY_STATUSES.has(response.status) ? null : response.body;
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function precacheAll(cache, assets) {
  const BATCH_SIZE = 4;
  for (let i = 0; i < assets.length; i += BATCH_SIZE) {
    const batch = assets.slice(i, i + BATCH_SIZE);
    await Promise.all(
      batch.map(async (assetPath) => {
        const reqUrl = new URL(assetPath, self.location.origin).href;
        const response = await fetch(reqUrl, { credentials: 'same-origin' });
        if (!response.ok) {
          throw new Error(`FS-01 SW precache failed for ${assetPath}: HTTP ${response.status}`);
        }
        await cache.put(reqUrl, withIsolationHeaders(response));
      }),
    );
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    if (isValidPrecacheList(PRECACHE_ASSETS)) {
      const cache = await caches.open(CACHE_NAME);
      await precacheAll(cache, PRECACHE_ASSETS);
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
        .map((key) => caches.delete(key)),
    );
    await self.clients.claim();
  })());
});

async function matchFromCache(request, pathname) {
  const cache = await caches.open(CACHE_NAME);
  const canonicalUrl = new URL(canonicalizePathname(pathname), self.location.origin).href;
  const hit = (await cache.match(canonicalUrl)) || (await cache.match(request, { ignoreSearch: true }));
  return hit ? withIsolationHeaders(hit) : null;
}

self.addEventListener('fetch', (event) => {
  if (!isValidPrecacheList(PRECACHE_ASSETS)) return;

  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/sw.js') return;

  event.respondWith((async () => {
    const cached = await matchFromCache(request, url.pathname);
    if (cached) {
      return cached;
    }

    try {
      const networkResponse = await fetch(request);
      const isolated = withIsolationHeaders(networkResponse);
      if (isolated.ok && isolated.type !== 'opaque') {
        const cache = await caches.open(CACHE_NAME);
        const canonicalUrl = new URL(canonicalizePathname(url.pathname), self.location.origin).href;
        await cache.put(canonicalUrl, isolated.clone());
      }
      return isolated;
    } catch (error) {
      if (request.mode === 'navigate' || request.destination === 'document') {
        const fallback = await matchFromCache(request, '/index.html');
        if (fallback) {
          return fallback;
        }
      }
      throw error;
    }
  })());
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'FS01_SW_SKIP_WAITING') {
    void self.skipWaiting();
  } else if (data.type === 'FS01_SW_STATUS' && event.ports && event.ports[0]) {
    const port = event.ports[0];
    void (async () => {
      const valid = isValidPrecacheList(PRECACHE_ASSETS);
      const cache = await caches.open(CACHE_NAME);
      const keys = await cache.keys();
      port.postMessage({
        type: 'FS01_SW_STATUS_REPLY',
        version: PRECACHE_VERSION,
        cacheName: CACHE_NAME,
        expectedCount: valid ? PRECACHE_ASSETS.length : 0,
        cachedCount: keys.length,
        assets: valid ? PRECACHE_ASSETS : [],
      });
    })();
  }
});
