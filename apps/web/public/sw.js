/* Formula Simulator FS-01 · Offline-First Service Worker (R5-2 / v5.4) */
/* eslint-disable no-restricted-globals */

const PRECACHE_VERSION = '__FS01_PRECACHE_VERSION__';
const CACHE_PREFIX = 'fs01-pwa-precache-';
const CACHE_NAME = `${CACHE_PREFIX}${PRECACHE_VERSION}`;
const PRECACHE_ASSETS = ["__FS01_PRECACHE_MANIFEST__"];
const MAX_RETAINED_PREVIOUS_CACHES = 1;

const ISOLATION_HEADERS = Object.freeze({
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
});

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const STATIC_RUNTIME_EXT_RE = /\.(?:html|js|mjs|css|wasm|json|webmanifest|glb|ktx2|bin|svg|png|ico|woff2?|ttf)$/i;
const IMMUTABLE_HASHED_ASSET_RE = /^\/assets\/.+[-.][A-Za-z0-9_-]{6,}\.(?:js|mjs|css|wasm)$/i;

function isValidPrecacheList(list) {
  return (
    Array.isArray(list)
    && list.length > 0
    && list.every(
      (item) => typeof item === 'string' && item.startsWith('/') && !item.startsWith('//'),
    )
  );
}

const PRECACHE_ASSET_SET = new Set(isValidPrecacheList(PRECACHE_ASSETS) ? PRECACHE_ASSETS : []);

function canonicalizePathname(pathname) {
  if (!pathname || pathname === '/') return '/index.html';
  return pathname;
}

function hasRangeHeader(request) {
  return Boolean(
    request
    && request.headers
    && typeof request.headers.has === 'function'
    && request.headers.has('range'),
  );
}

function hasWildcardVary(response) {
  const vary = response && response.headers && typeof response.headers.get === 'function'
    ? response.headers.get('vary')
    : null;
  if (!vary) return false;
  return vary.split(',').some((token) => token.trim() === '*');
}

function isCacheableStaticPath(url) {
  if (!url || url.origin !== self.location.origin) return false;
  // Reject query-parameterized requests so arbitrary query strings cannot bloat CacheStorage.
  if (url.search && url.search.length > 0) return false;
  const canonicalPath = canonicalizePathname(url.pathname);
  if (canonicalPath.includes('..') || canonicalPath.includes('\\')) return false;
  if (PRECACHE_ASSET_SET.has(canonicalPath)) return true;
  if (!STATIC_RUNTIME_EXT_RE.test(canonicalPath)) return false;
  return (
    canonicalPath === '/index.html'
    || canonicalPath === '/manifest.webmanifest'
    || canonicalPath.startsWith('/assets/')
    || canonicalPath.startsWith('/icons/')
  );
}

function isImmutableHashedAssetPath(url) {
  if (!url || url.origin !== self.location.origin) return false;
  if (url.search && url.search.length > 0) return false;
  const canonicalPath = canonicalizePathname(url.pathname);
  if (canonicalPath.includes('..') || canonicalPath.includes('\\')) return false;
  if (canonicalPath === '/assets/manifest.v1.json') return false;
  return IMMUTABLE_HASHED_ASSET_RE.test(canonicalPath);
}

async function listPreviousPrecacheNames() {
  const keys = await caches.keys();
  return keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME);
}

function isCacheableRuntimeResponse(request, url, response) {
  if (!response) return false;
  if (response.type === 'opaque') return false;
  // Only cache complete 200 OK responses (excludes 206 Partial Content, 204, 304, errors).
  if (response.status !== 200) return false;
  if (hasRangeHeader(request)) return false;
  if (hasWildcardVary(response)) return false;
  if (!isCacheableStaticPath(url)) return false;
  return true;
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
        // Bypass browser HTTP disk cache on install/upgrade so mutable entry files
        // (/index.html, /manifest.webmanifest, /assets/manifest.v1.json) are never pinned stale.
        const response = await fetch(reqUrl, { credentials: 'same-origin', cache: 'reload' });
        if (!response.ok || response.status !== 200) {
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
    // Atomic full-bundle precache: every hashed chunk & static asset is installed up front
    // before skipWaiting(), matching the immediate-activation contract verified by
    // pwa-sw.test.ts and verify-r5-pwa.mjs.
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // Two-generation hashed static asset buffer (HOST-03):
    // Retain at most MAX_RETAINED_PREVIOUS_CACHES (1) immediately preceding
    // `fs01-pwa-precache-*` cache strictly for read-only fallback on immutable
    // hashed `/assets/*` subresources (Worker/WASM chunks) requested by already-open
    // older tabs, while deleting all older generations. Document navigations ALWAYS
    // resolve exclusively from the active `CACHE_NAME`.
    const previousCaches = await listPreviousPrecacheNames();
    const deleteCount = Math.max(0, previousCaches.length - MAX_RETAINED_PREVIOUS_CACHES);
    const toDelete = previousCaches.slice(0, deleteCount);
    await Promise.all(toDelete.map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

async function matchFromCache(request, pathname) {
  const cache = await caches.open(CACHE_NAME);
  const canonicalUrl = new URL(canonicalizePathname(pathname), self.location.origin).href;
  const hit = (await cache.match(canonicalUrl)) || (await cache.match(request, { ignoreSearch: true }));
  return hit ? withIsolationHeaders(hit) : null;
}

async function matchFromPreviousCaches(url) {
  if (!isImmutableHashedAssetPath(url)) return null;
  const previousCaches = await listPreviousPrecacheNames();
  if (previousCaches.length === 0) return null;
  const canonicalUrl = new URL(canonicalizePathname(url.pathname), self.location.origin).href;
  const floor = Math.max(0, previousCaches.length - MAX_RETAINED_PREVIOUS_CACHES);
  // Strictly read-only lookup on retained preceding generation; never copies into CACHE_NAME.
  for (let i = previousCaches.length - 1; i >= floor; i -= 1) {
    const cache = await caches.open(previousCaches[i]);
    const hit = await cache.match(canonicalUrl);
    if (hit) {
      return withIsolationHeaders(hit);
    }
  }
  return null;
}

self.addEventListener('fetch', (event) => {
  if (!isValidPrecacheList(PRECACHE_ASSETS)) return;

  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/sw.js') return;

  const isNavigation = request.mode === 'navigate' || request.destination === 'document';

  event.respondWith((async () => {
    // Do not satisfy explicit Range requests from full-entity CacheStorage entries.
    if (!hasRangeHeader(request)) {
      const cached = await matchFromCache(request, url.pathname);
      if (cached) {
        return cached;
      }
      if (!isNavigation) {
        const previousHit = await matchFromPreviousCaches(url);
        if (previousHit) {
          return previousHit;
        }
      }
    }

    try {
      const networkResponse = await fetch(request);
      const isolated = withIsolationHeaders(networkResponse);
      if (isCacheableRuntimeResponse(request, url, isolated)) {
        try {
          const cache = await caches.open(CACHE_NAME);
          const canonicalUrl = new URL(canonicalizePathname(url.pathname), self.location.origin).href;
          await cache.put(canonicalUrl, isolated.clone());
        } catch {
          // Swallow QuotaExceededError / TypeError so best-effort runtime caching
          // never rejects a valid network response.
        }
      }
      return isolated;
    } catch (error) {
      if (isNavigation) {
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
      const retainedPreviousCaches = await listPreviousPrecacheNames();
      port.postMessage({
        type: 'FS01_SW_STATUS_REPLY',
        version: PRECACHE_VERSION,
        cacheName: CACHE_NAME,
        expectedCount: valid ? PRECACHE_ASSETS.length : 0,
        cachedCount: keys.length,
        assets: valid ? PRECACHE_ASSETS : [],
        retainedPreviousCaches,
        maxRetainedPreviousCaches: MAX_RETAINED_PREVIOUS_CACHES,
      });
    })();
  }
});
