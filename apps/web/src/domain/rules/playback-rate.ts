export const PLAYBACK_RATE_MATCH_EPS = 1e-3;

export function isPlaybackRateActive(current: number, candidate: number): boolean {
  return Math.abs(current - candidate) < PLAYBACK_RATE_MATCH_EPS;
}

export function stepPlaybackRate<T extends number>(
  rates: readonly T[],
  current: number,
  dir: -1 | 1,
): T {
  if (rates.length === 0) return current as T;
  let idx = rates.findIndex((r) => Math.abs(r - current) < PLAYBACK_RATE_MATCH_EPS);
  if (idx < 0) {
    idx = rates.findIndex((r) => Math.abs(r - 1) < PLAYBACK_RATE_MATCH_EPS);
    if (idx < 0) idx = 0;
  }
  const nextIdx = Math.max(0, Math.min(rates.length - 1, idx + dir));
  return rates[nextIdx]!;
}

export function cyclePlaybackRate<T extends number>(
  rates: readonly T[],
  current: number,
): T {
  if (rates.length === 0) return current as T;
  const idx = rates.findIndex((r) => Math.abs(r - current) < PLAYBACK_RATE_MATCH_EPS);
  const nextIdx = idx < 0 ? 0 : (idx + 1) % rates.length;
  return rates[nextIdx]!;
}
