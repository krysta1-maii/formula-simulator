export const CACHE_PREFIX = 'fs01-pwa-precache-' as const;
export const SW_VERSION_PLACEHOLDER = '__FS01_PRECACHE_VERSION__' as const;
export const SW_ASSETS_PLACEHOLDER = '["__FS01_PRECACHE_MANIFEST__"]' as const;

export interface PrecacheAssetInput {
  readonly path: string;
  readonly sha256: string;
  readonly bytes?: number;
}

export interface PrecacheManifest {
  readonly version: string;
  readonly cacheName: string;
  readonly assets: readonly string[];
  readonly totalBytes: number;
}

const REMOTE_URL_PATTERN = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const VERSION_PATTERN = /^[a-z0-9._-]+$/i;

export function isRemoteUrl(raw: string): boolean {
  return REMOTE_URL_PATTERN.test(raw.trim());
}

export function normalizeLocalAssetUrl(rawRelPath: string): string {
  const trimmed = rawRelPath.trim();
  if (!trimmed) {
    throw new Error('Precache asset path must not be empty');
  }
  if (isRemoteUrl(trimmed)) {
    throw new Error(`Remote URL is forbidden in PWA precache manifest: ${trimmed}`);
  }
  if (trimmed.includes('\0') || trimmed.includes('?') || trimmed.includes('#')) {
    throw new Error(`Invalid characters in precache asset path: ${trimmed}`);
  }
  const posix = trimmed.replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\/+/g, '/');
  const segments = posix.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new Error(`Unsafe precache asset path: ${rawRelPath}`);
  }
  return `/${posix}`;
}

export function isExcludedFromPrecache(normalizedUrl: string): boolean {
  if (normalizedUrl === '/sw.js') return true;
  if (normalizedUrl.endsWith('.map')) return true;
  if (normalizedUrl.endsWith('/.DS_Store') || normalizedUrl === '/.DS_Store') return true;
  return false;
}

export function canonicalizeCachePathname(pathname: string): string {
  if (!pathname || pathname === '/') return '/index.html';
  return pathname.replace(/\/+/g, '/');
}

function fnv1a64Hex(input: string): string {
  let h1 = 0xcbf29ce484222325n;
  let h2 = 0x84222325cbf29ce4n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i += 1) {
    const code = BigInt(input.charCodeAt(i));
    h1 = ((h1 ^ code) * prime) & mask;
    h2 = ((h2 ^ (code + BigInt(i))) * prime) & mask;
  }
  return `${h1.toString(16).padStart(16, '0')}${h2.toString(16).padStart(16, '0')}`;
}

export function buildPrecacheManifest(
  entries: readonly PrecacheAssetInput[],
  options: {
    readonly versionPrefix?: string;
    readonly hashManifest?: (canonicalPayload: string) => string;
  } = {},
): PrecacheManifest {
  const versionPrefix = options.versionPrefix ?? 'v0.11.1';
  const normalized = new Map<string, { sha256: string; bytes: number }>();

  for (const entry of entries) {
    const url = normalizeLocalAssetUrl(entry.path);
    if (isExcludedFromPrecache(url)) continue;
    if (!/^[a-f0-9]{16,128}$/i.test(entry.sha256)) {
      throw new Error(`Invalid sha256 digest for precache asset ${url}`);
    }
    normalized.set(url, {
      sha256: entry.sha256.toLowerCase(),
      bytes: typeof entry.bytes === 'number' && Number.isFinite(entry.bytes) ? entry.bytes : 0,
    });
  }

  const assets = Array.from(normalized.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (assets.length === 0) {
    throw new Error('Precache manifest has zero local assets');
  }

  let totalBytes = 0;
  const lines: string[] = [];
  for (const asset of assets) {
    const meta = normalized.get(asset)!;
    totalBytes += meta.bytes;
    lines.push(`${asset}\t${meta.sha256}`);
  }
  const canonicalPayload = lines.join('\n');
  const fullHash = (options.hashManifest ?? fnv1a64Hex)(canonicalPayload);
  const shortHash = fullHash.slice(0, 16).toLowerCase();
  const version = `${versionPrefix}-${shortHash}`;
  if (!VERSION_PATTERN.test(version)) {
    throw new Error(`Invalid precache version string: ${version}`);
  }
  return {
    version,
    cacheName: `${CACHE_PREFIX}${version}`,
    assets,
    totalBytes,
  };
}

export function injectPrecacheManifest(
  template: string,
  manifest: Pick<PrecacheManifest, 'version' | 'assets'>,
): string {
  if (!VERSION_PATTERN.test(manifest.version)) {
    throw new Error(`Invalid precache version string: ${manifest.version}`);
  }
  if (!template.includes(SW_VERSION_PLACEHOLDER)) {
    throw new Error(`Service worker template missing ${SW_VERSION_PLACEHOLDER}`);
  }
  if (!template.includes(SW_ASSETS_PLACEHOLDER)) {
    throw new Error(`Service worker template missing ${SW_ASSETS_PLACEHOLDER}`);
  }
  const seen = new Set<string>();
  const validatedAssets: string[] = [];
  for (const asset of manifest.assets) {
    const normalized = normalizeLocalAssetUrl(asset);
    if (isExcludedFromPrecache(normalized)) {
      throw new Error(`Excluded asset must not appear in precache list: ${normalized}`);
    }
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    validatedAssets.push(normalized);
  }
  if (validatedAssets.length === 0) {
    throw new Error('Cannot inject empty precache asset list into sw.js');
  }

  return template
    .replace(SW_VERSION_PLACEHOLDER, manifest.version)
    .replace(SW_ASSETS_PLACEHOLDER, JSON.stringify(validatedAssets, null, 2));
}
