export const ISOLATION_HEADERS = Object.freeze({
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
} as const);

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/**
 * Contract v5.4 §8.6.4 / R5-G07:
 * Ensure cached and offline fallback same-origin responses preserve or restore
 * COOP/COEP/CORP isolation headers so `window.crossOriginIsolated` and
 * `SharedArrayBuffer` remain available after offline reload.
 */
export function withIsolationHeaders(response: Response): Response {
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

export function hasIsolationHeaders(headers: Headers | Readonly<Record<string, string>>): boolean {
  const h = headers instanceof Headers ? headers : new Headers(headers);
  return (
    h.get('cross-origin-opener-policy') === ISOLATION_HEADERS['Cross-Origin-Opener-Policy']
    && h.get('cross-origin-embedder-policy') === ISOLATION_HEADERS['Cross-Origin-Embedder-Policy']
    && h.get('cross-origin-resource-policy') === ISOLATION_HEADERS['Cross-Origin-Resource-Policy']
  );
}
