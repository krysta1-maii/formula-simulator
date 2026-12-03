export interface HostEnvironmentLike {
  readonly protocol?: string | null | undefined;
  readonly hostname?: string | null | undefined;
  readonly href?: string | null | undefined;
  readonly hasTauriInternals?: boolean | undefined;
  readonly hasTauriGlobal?: boolean | undefined;
  readonly isSecureContext?: boolean | undefined;
  readonly hasServiceWorkerApi?: boolean | undefined;
}

export type ServiceWorkerGateReason =
  | 'ok'
  | 'tauri-host'
  | 'unsupported-api'
  | 'unsupported-protocol'
  | 'insecure-context';

export interface ServiceWorkerGateDecision {
  readonly allowed: boolean;
  readonly reason: ServiceWorkerGateReason;
}

const LOCALHOST_NAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function normalizeLower(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

export function readCurrentHostEnvironment(): HostEnvironmentLike {
  const win = typeof window !== 'undefined' ? (window as unknown as Record<string, unknown>) : null;
  const loc = typeof globalThis !== 'undefined' && 'location' in globalThis
    ? (globalThis.location as Location | undefined)
    : undefined;
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  return {
    protocol: loc?.protocol ?? '',
    hostname: loc?.hostname ?? '',
    href: loc?.href ?? '',
    hasTauriInternals: Boolean(win && '__TAURI_INTERNALS__' in win && win.__TAURI_INTERNALS__),
    hasTauriGlobal: Boolean(win && '__TAURI__' in win && win.__TAURI__),
    isSecureContext: typeof globalThis !== 'undefined' && 'isSecureContext' in globalThis
      ? Boolean((globalThis as unknown as { isSecureContext?: boolean }).isSecureContext)
      : undefined,
    hasServiceWorkerApi: Boolean(nav && 'serviceWorker' in nav && nav.serviceWorker),
  };
}

/**
 * Contract v5.4 §8.6.4:
 * Service Worker MUST be explicitly skipped under Tauri host protocols
 * (`tauri://`, `http://tauri.localhost`, `https://tauri.localhost`) or when
 * `window.__TAURI_INTERNALS__` / `window.__TAURI__` is present.
 */
export function isTauriHost(env: HostEnvironmentLike | null = null): boolean {
  const resolved = env ?? readCurrentHostEnvironment();
  if (resolved.hasTauriInternals || resolved.hasTauriGlobal) {
    return true;
  }
  const protocol = normalizeLower(resolved.protocol);
  if (protocol === 'tauri:') {
    return true;
  }
  const hostname = normalizeLower(resolved.hostname);
  if (hostname === 'tauri.localhost' || hostname.endsWith('.tauri.localhost')) {
    return true;
  }
  const href = normalizeLower(resolved.href);
  if (
    href.startsWith('tauri://')
    || href.startsWith('http://tauri.localhost')
    || href.startsWith('https://tauri.localhost')
  ) {
    return true;
  }
  return false;
}

export function shouldRegisterServiceWorker(
  env: HostEnvironmentLike | null = null,
): ServiceWorkerGateDecision {
  const resolved = env ?? readCurrentHostEnvironment();
  if (isTauriHost(resolved)) {
    return { allowed: false, reason: 'tauri-host' };
  }
  if (!resolved.hasServiceWorkerApi) {
    return { allowed: false, reason: 'unsupported-api' };
  }
  const protocol = normalizeLower(resolved.protocol);
  if (protocol !== 'https:' && protocol !== 'http:') {
    return { allowed: false, reason: 'unsupported-protocol' };
  }
  const hostname = normalizeLower(resolved.hostname);
  const isLocal = LOCALHOST_NAMES.has(hostname);
  if (protocol === 'http:' && !isLocal && resolved.isSecureContext !== true) {
    return { allowed: false, reason: 'insecure-context' };
  }
  if (resolved.isSecureContext === false && !isLocal) {
    return { allowed: false, reason: 'insecure-context' };
  }
  return { allowed: true, reason: 'ok' };
}
