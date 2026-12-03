export const AXLE_LOAD_TOTAL_EPS = 1e-6;

function clampUnit(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

export function computeTotalNormalLoad(fl: number, fr: number, rl: number, rr: number): number {
  return fl + fr + rl + rr;
}

export function computeFrontAxleShare(
  fl: number,
  fr: number,
  rl: number,
  rr: number,
): number | null {
  const total = fl + fr + rl + rr;
  if (!Number.isFinite(total) || total <= AXLE_LOAD_TOTAL_EPS) return null;
  const front = fl + fr;
  if (!Number.isFinite(front)) return null;
  return clampUnit(front / total);
}

export function computeFrontAxleShareOrFallback(
  fl: number,
  fr: number,
  rl: number,
  rr: number,
  fallback = 0.5,
): number {
  return computeFrontAxleShare(fl, fr, rl, rr) ?? fallback;
}

export function formatFrontAxleSharePct(
  fl: number,
  fr: number,
  rl: number,
  rr: number,
  digits = 1,
): string {
  const share = computeFrontAxleShare(fl, fr, rl, rr);
  if (share === null) return '—';
  return `${(share * 100).toFixed(digits)}%`;
}

export function computeLeftSideShare(
  fl: number,
  fr: number,
  rl: number,
  rr: number,
): number | null {
  const total = fl + fr + rl + rr;
  if (!Number.isFinite(total) || total <= AXLE_LOAD_TOTAL_EPS) return null;
  const left = fl + rl;
  if (!Number.isFinite(left)) return null;
  return clampUnit(left / total);
}

export function computeLeftSideShareOrFallback(
  fl: number,
  fr: number,
  rl: number,
  rr: number,
  fallback = 0.5,
): number {
  return computeLeftSideShare(fl, fr, rl, rr) ?? fallback;
}
