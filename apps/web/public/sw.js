const PRECACHE_VERSION = '__FS01_PRECACHE_VERSION__';
const CACHE_PREFIX = 'fs01-pwa-precache-';
const CACHE_NAME = `${CACHE_PREFIX}${PRECACHE_VERSION}`;
const GENERATION_META_CACHE = 'fs01-pwa-meta-v1';
const GENERATION_META_PATH = '/__fs01_sw_generations__.json';
const PRECACHE_ASSETS = ["__FS01_PRECACHE_MANIFEST__"];
const MAX_RETAINED_PREVIOUS_CACHES = 1;

const ISOLATION_HEADERS = Object.freeze({
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
});

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const STATIC_RUNTIME_EXT_RE = /\.(?:html|js|mjs|css|wasm|json|webmanifest|glb|ktx2|bin|svg|png|jpe?g|webp|avif|ico|mp4|webm|ogg|mp3|wav|woff2?|ttf|otf)$/i;
const IMMUTABLE_HASHED_ASSET_RE = /^\/assets\/(?!basis\/|textures\/).+[-.][A-Za-z0-9_-]{6,}\.(?:js|mjs|css|wasm|woff2?|ttf|otf|png|jpe?g|webp|avif|svg|ico|mp4|webm|ogg|mp3|wav)$/i;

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

function generationMetaUrl() {
  return new URL(GENERATION_META_PATH, self.location.origin).href;
}

async function readGenerationMeta() {
  try {
    const metaCache = await caches.open(GENERATION_META_CACHE);
    const res = await metaCache.match(generationMetaUrl());
    if (!res) {
      return { seq: 0, entries: {} };
    }
    const parsed = await res.json();
    if (!parsed || typeof parsed !== 'object') {
      return { seq: 0, entries: {} };
    }
    const seq = typeof parsed.seq === 'number' && Number.isFinite(parsed.seq) && parsed.seq >= 0
      ? Math.floor(parsed.seq)
      : 0;
    const rawEntries = parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : {};
    const entries = {};
    for (const [key, value] of Object.entries(rawEntries)) {
      if (
        key.startsWith(CACHE_PREFIX)
        && value
        && typeof value === 'object'
        && typeof value.seq === 'number'
        && Number.isFinite(value.seq)
      ) {
        entries[key] = {
          version: typeof value.version === 'string' ? value.version : key.slice(CACHE_PREFIX.length),
          seq: value.seq,
          activatedAtMs:
            typeof value.activatedAtMs === 'number' && Number.isFinite(value.activatedAtMs)
              ? value.activatedAtMs
              : 0,
        };
      }
    }
    return { seq, entries };
  } catch {
    return { seq: 0, entries: {} };
  }
}

async function writeGenerationMeta(meta) {
  try {
    const metaCache = await caches.open(GENERATION_META_CACHE);
    await metaCache.put(
      generationMetaUrl(),
      new Response(JSON.stringify(meta), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      }),
    );
  } catch {
  }
}

function sortPreviousPrecacheNames(previousKeys, meta) {
  const entries = meta && meta.entries ? meta.entries : {};
  return previousKeys
    .map((key, idx) => {
      const rec = entries[key];
      return {
        key,
        idx,
        seq: rec ? rec.seq : -1,
        activatedAtMs: rec ? rec.activatedAtMs : -1,
      };
    })
    .sort((a, b) => {
      if (a.seq !== b.seq) return a.seq - b.seq;
      if (a.activatedAtMs !== b.activatedAtMs) return a.activatedAtMs - b.activatedAtMs;
      return a.idx - b.idx;
    })
    .map((item) => item.key);
}

async function listPreviousPrecacheNames() {
  const keys = await caches.keys();
  const previousKeys = keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME);
  if (previousKeys.length <= 1) {
    return previousKeys;
  }
  const meta = await readGenerationMeta();
  return sortPreviousPrecacheNames(previousKeys, meta);
}

function isCacheableRuntimeResponse(request, url, response) {
  if (!response) return false;
  if (response.type === 'opaque') return false;
  if (response.status !== 200) return false;
  if (hasRangeHeader(request)) return false;
  if (hasWildcardVary(response)) return false;
  if (!isCacheableStaticPath(url)) return false;
  return true;
}

function hasRequiredIsolationHeaders(response) {
  if (!response || !response.headers || typeof response.headers.get !== 'function') {
    return false;
  }
  return (
    response.headers.get('cross-origin-opener-policy') === ISOLATION_HEADERS['Cross-Origin-Opener-Policy']
    && response.headers.get('cross-origin-embedder-policy') === ISOLATION_HEADERS['Cross-Origin-Embedder-Policy']
    && response.headers.get('cross-origin-resource-policy') === ISOLATION_HEADERS['Cross-Origin-Resource-Policy']
    && !response.headers.has('content-encoding')
  );
}

function ensureIsolationHeaders(response) {
  if (!response || response.type === 'opaque' || response.status === 0) {
    return response;
  }
  if (hasRequiredIsolationHeaders(response)) {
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
        const response = await fetch(reqUrl, { credentials: 'same-origin', cache: 'reload' });
        if (!response.ok || response.status !== 200) {
          throw new Error(`FS-01 SW precache failed for ${assetPath}: HTTP ${response.status}`);
        }
        await cache.put(reqUrl, ensureIsolationHeaders(response));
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
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const allKeys = await caches.keys();
    const precacheKeys = allKeys.filter((key) => key.startsWith(CACHE_PREFIX));
    const existingSet = new Set(precacheKeys);
    existingSet.add(CACHE_NAME);

    const meta = await readGenerationMeta();
    for (const key of Object.keys(meta.entries)) {
      if (!existingSet.has(key)) {
        delete meta.entries[key];
      }
    }
    meta.seq += 1;
    meta.entries[CACHE_NAME] = {
      version: PRECACHE_VERSION,
      seq: meta.seq,
      activatedAtMs: Date.now(),
    };

    const previousCaches = sortPreviousPrecacheNames(
      precacheKeys.filter((key) => key !== CACHE_NAME),
      meta,
    );
    const deleteCount = Math.max(0, previousCaches.length - MAX_RETAINED_PREVIOUS_CACHES);
    const toDelete = previousCaches.slice(0, deleteCount);
    await Promise.all(toDelete.map((key) => caches.delete(key)));
    for (const deleted of toDelete) {
      delete meta.entries[deleted];
    }
    await writeGenerationMeta(meta);
    await self.clients.claim();
  })());
});

async function matchFromCache(request, pathname) {
  const cache = await caches.open(CACHE_NAME);
  const canonicalUrl = new URL(canonicalizePathname(pathname), self.location.origin).href;
  const hit = (await cache.match(canonicalUrl)) || (await cache.match(request, { ignoreSearch: true }));
  return hit ? ensureIsolationHeaders(hit) : null;
}

async function matchFromPreviousCaches(url) {
  if (!isImmutableHashedAssetPath(url)) return null;
  const previousCaches = await listPreviousPrecacheNames();
  if (previousCaches.length === 0) return null;
  const canonicalUrl = new URL(canonicalizePathname(url.pathname), self.location.origin).href;
  const floor = Math.max(0, previousCaches.length - MAX_RETAINED_PREVIOUS_CACHES);
  for (let i = previousCaches.length - 1; i >= floor; i -= 1) {
    const cache = await caches.open(previousCaches[i]);
    const hit = await cache.match(canonicalUrl);
    if (hit) {
      return ensureIsolationHeaders(hit);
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
      const cacheable = isCacheableRuntimeResponse(request, url, networkResponse);
      const cacheSource = cacheable ? networkResponse.clone() : null;
      const responseToReturn = ensureIsolationHeaders(networkResponse);
      if (cacheSource) {
        const canonicalUrl = new URL(canonicalizePathname(url.pathname), self.location.origin).href;
        const cacheWrite = (async () => {
          try {
            const cache = await caches.open(CACHE_NAME);
            await cache.put(canonicalUrl, ensureIsolationHeaders(cacheSource));
          } catch {
          }
        })();
        if (typeof event.waitUntil === 'function') {
          event.waitUntil(cacheWrite);
        } else {
          await cacheWrite;
        }
      }
      return responseToReturn;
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
    const ackPort = event.ports && event.ports[0] ? event.ports[0] : null;
    const activating = Promise.resolve(self.skipWaiting()).then(() => {
      if (ackPort) {
        ackPort.postMessage({
          type: 'FS01_SW_SKIP_WAITING_ACK',
          version: PRECACHE_VERSION,
          cacheName: CACHE_NAME,
        });
      }
    });
    if (typeof event.waitUntil === 'function') {
      event.waitUntil(activating);
    }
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
