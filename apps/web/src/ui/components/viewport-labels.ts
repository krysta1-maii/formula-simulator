import {
  FIELD_PATH_TO_SUBSYSTEM,
  SUBSYSTEM_REGISTRY,
  type ConstraintViolationV1,
  type SubsystemFieldPath,
  type SubsystemId,
} from '@fs01/protocol';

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

export interface ViolationJumpTarget {
  readonly key: string;
  readonly kind: 'setup' | 'boundary' | 'excitation';
  readonly subsystemId: SubsystemId | null;
  readonly label: string;
  readonly path: string;
}

const BOUNDARY_PATH_LABELS: Readonly<Record<string, string>> = Object.freeze({
  'boundary.speedKph': '初始车速',
  'boundary.targetLatG': '目标侧向 G',
  'boundary.slopeDeg': '路面坡度',
  'boundary.bankDeg': '路面倾角',
  'boundary.surfaceGrip': '路面附着',
  'boundary.speedHold': '定速巡航',
});

export function resolvePathToJumpTarget(path: string): ViolationJumpTarget | null {
  if (!path || typeof path !== 'string') return null;
  if (path === 'vehicle.frontSuspension' || path.startsWith('vehicle.frontSuspension.')) {
    return {
      key: 'setup:chassisAndDrivetrain:frontSuspension',
      kind: 'setup',
      subsystemId: 'chassisAndDrivetrain',
      label: '前悬机构几何',
      path,
    };
  }
  if (path === 'vehicle.rearSuspension' || path.startsWith('vehicle.rearSuspension.')) {
    return {
      key: 'setup:chassisAndDrivetrain:rearSuspension',
      kind: 'setup',
      subsystemId: 'chassisAndDrivetrain',
      label: '后悬机构几何',
      path,
    };
  }
  const subsystemId = (FIELD_PATH_TO_SUBSYSTEM as Record<string, SubsystemId | undefined>)[
    path as SubsystemFieldPath
  ];
  if (subsystemId) {
    return {
      key: `setup:${subsystemId}`,
      kind: 'setup',
      subsystemId,
      label: SUBSYSTEM_REGISTRY[subsystemId].shortLabelZh,
      path,
    };
  }
  if (path.startsWith('boundary.')) {
    return {
      key: `boundary:${path}`,
      kind: 'boundary',
      subsystemId: null,
      label: BOUNDARY_PATH_LABELS[path] ?? '初始工况',
      path,
    };
  }
  if (path.startsWith('excitation.')) {
    return {
      key: 'excitation:program',
      kind: 'excitation',
      subsystemId: null,
      label: '激励编排',
      path,
    };
  }
  return null;
}

export function resolveViolationJumpTargets(
  violation: Readonly<ConstraintViolationV1>,
): readonly ViolationJumpTarget[] {
  const seen = new Set<string>();
  const out: ViolationJumpTarget[] = [];
  for (const path of violation.involvedPaths) {
    const target = resolvePathToJumpTarget(path);
    if (!target || seen.has(target.key)) continue;
    seen.add(target.key);
    out.push(target);
  }
  return out;
}

export function collectAllViolationJumpTargets(
  violations: readonly ConstraintViolationV1[],
): readonly ViolationJumpTarget[] {
  const seen = new Set<string>();
  const out: ViolationJumpTarget[] = [];
  for (const violation of violations) {
    for (const target of resolveViolationJumpTargets(violation)) {
      if (seen.has(target.key)) continue;
      seen.add(target.key);
      out.push(target);
    }
  }
  return out;
}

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
