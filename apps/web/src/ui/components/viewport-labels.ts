/**
 * Pure 2D screen-space nearest-neighbor anchor picking for floating 3D viewport labels (P3-4).
 * Operates strictly on already-projected viewport coordinates without Three.js Raycaster.
 */

export const DEFAULT_LABEL_HOVER_RADIUS_PX = 84;

export interface LabelAnchorPoint<Id extends string = string> {
  readonly id: Id;
  readonly x: number;
  readonly y: number;
  readonly visible: boolean;
}

export interface LabelAnchorSignal<Id extends string = string> {
  readonly id: Id;
  readonly x: () => number;
  readonly y: () => number;
  readonly visible: () => boolean;
}

/**
 * Picks the closest visible anchor to `(pointerX, pointerY)` within `maxRadiusPx`
 * using squared Euclidean distance. On exact distance ties, the earlier anchor wins.
 */
export function pickNearestLabelAnchor<Id extends string>(
  anchors: readonly LabelAnchorPoint<Id>[],
  pointerX: number,
  pointerY: number,
  maxRadiusPx = DEFAULT_LABEL_HOVER_RADIUS_PX,
): Id | null {
  if (
    anchors.length === 0
    || !Number.isFinite(pointerX)
    || !Number.isFinite(pointerY)
    || !Number.isFinite(maxRadiusPx)
    || maxRadiusPx < 0
  ) {
    return null;
  }

  const maxDistSq = maxRadiusPx * maxRadiusPx;
  let bestId: Id | null = null;
  let bestDistSq = maxDistSq;

  for (let i = 0; i < anchors.length; i += 1) {
    const anchor = anchors[i]!;
    if (!anchor.visible) continue;
    const { x, y } = anchor;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const dx = x - pointerX;
    const dy = y - pointerY;
    const distSq = dx * dx + dy * dy;
    if (distSq <= maxDistSq && (bestId === null || distSq < bestDistSq)) {
      bestId = anchor.id;
      bestDistSq = distSq;
    }
  }

  return bestId;
}

/**
 * Zero-allocation overload reading reactive label signal accessors directly.
 */
export function pickNearestLabelSignal<Id extends string>(
  signals: readonly LabelAnchorSignal<Id>[],
  pointerX: number,
  pointerY: number,
  maxRadiusPx = DEFAULT_LABEL_HOVER_RADIUS_PX,
): Id | null {
  if (
    signals.length === 0
    || !Number.isFinite(pointerX)
    || !Number.isFinite(pointerY)
    || !Number.isFinite(maxRadiusPx)
    || maxRadiusPx < 0
  ) {
    return null;
  }

  const maxDistSq = maxRadiusPx * maxRadiusPx;
  let bestId: Id | null = null;
  let bestDistSq = maxDistSq;

  for (let i = 0; i < signals.length; i += 1) {
    const signal = signals[i]!;
    if (!signal.visible()) continue;
    const x = signal.x();
    const y = signal.y();
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const dx = x - pointerX;
    const dy = y - pointerY;
    const distSq = dx * dx + dy * dy;
    if (distSq <= maxDistSq && (bestId === null || distSq < bestDistSq)) {
      bestId = signal.id;
      bestDistSq = distSq;
    }
  }

  return bestId;
}
