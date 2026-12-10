import {
  FIELD_PATH_TO_SUBSYSTEM,
  SUBSYSTEM_REGISTRY,
  type ConstraintViolationV1,
  type SubsystemFieldPath,
  type SubsystemId,
} from '@fs01/protocol';

export interface ViolationJumpTarget {
  readonly key: string;
  readonly kind: 'setup' | 'boundary' | 'excitation';
  readonly subsystemId: SubsystemId | null;
  readonly label: string;
  readonly path: string;
  readonly editable: boolean;
}

export function isReadonlyLockedHardpointPath(path: string): boolean {
  return (
    path === 'vehicle.frontSuspension'
    || path.startsWith('vehicle.frontSuspension.')
    || path === 'vehicle.rearSuspension'
    || path.startsWith('vehicle.rearSuspension.')
  );
}

export function getConflictPathPriority(path: string): number {
  if (
    path.startsWith('setup.')
    || path.startsWith('boundary.')
    || path.startsWith('excitation.')
  ) {
    return 0;
  }
  if (isReadonlyLockedHardpointPath(path)) {
    return 2;
  }
  return 1;
}

export function getConflictNavigationKey(path: string): string {
  if (path === 'vehicle.frontSuspension' || path.startsWith('vehicle.frontSuspension.')) {
    return 'setup:chassisAndDrivetrain:frontSuspension';
  }
  if (path === 'vehicle.rearSuspension' || path.startsWith('vehicle.rearSuspension.')) {
    return 'setup:chassisAndDrivetrain:rearSuspension';
  }
  if (path.startsWith('excitation.')) {
    return 'excitation:program';
  }
  return path;
}

export function resolveConflictJumpPaths(
  paths: readonly string[],
  options?: { readonly excludePath?: string },
): readonly string[] {
  const excludePath = options?.excludePath;
  const excludeLockedKey = excludePath && isReadonlyLockedHardpointPath(excludePath)
    ? getConflictNavigationKey(excludePath)
    : null;
  const sorted = paths
    .filter((p): p is string => typeof p === 'string' && p.length > 0)
    .slice()
    .sort((a, b) => getConflictPathPriority(a) - getConflictPathPriority(b));
  const seenKeys = new Set<string>();
  const out: string[] = [];
  for (const path of sorted) {
    if (excludePath && path === excludePath) continue;
    const navKey = getConflictNavigationKey(path);
    if (excludeLockedKey && navKey === excludeLockedKey) continue;
    if (seenKeys.has(navKey)) continue;
    seenKeys.add(navKey);
    out.push(path);
  }
  return out;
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
      editable: false,
    };
  }
  if (path === 'vehicle.rearSuspension' || path.startsWith('vehicle.rearSuspension.')) {
    return {
      key: 'setup:chassisAndDrivetrain:rearSuspension',
      kind: 'setup',
      subsystemId: 'chassisAndDrivetrain',
      label: '后悬机构几何',
      path,
      editable: false,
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
      editable: true,
    };
  }
  if (path.startsWith('boundary.')) {
    return {
      key: `boundary:${path}`,
      kind: 'boundary',
      subsystemId: null,
      label: BOUNDARY_PATH_LABELS[path] ?? '初始工况',
      path,
      editable: true,
    };
  }
  if (path.startsWith('excitation.')) {
    return {
      key: 'excitation:program',
      kind: 'excitation',
      subsystemId: null,
      label: '激励编排',
      path,
      editable: true,
    };
  }
  return null;
}

export function resolveViolationJumpTargets(
  violation: Readonly<ConstraintViolationV1>,
): readonly ViolationJumpTarget[] {
  const seen = new Set<string>();
  const out: ViolationJumpTarget[] = [];
  const orderedPaths = resolveConflictJumpPaths(violation.involvedPaths);
  for (const path of orderedPaths) {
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
  const allPaths: string[] = [];
  for (const violation of violations) {
    for (const path of violation.involvedPaths) {
      allPaths.push(path);
    }
  }
  const seen = new Set<string>();
  const out: ViolationJumpTarget[] = [];
  for (const path of resolveConflictJumpPaths(allPaths)) {
    const target = resolvePathToJumpTarget(path);
    if (!target || seen.has(target.key)) continue;
    seen.add(target.key);
    out.push(target);
  }
  return out;
}

const VIOLATION_UNIT_LABELS: Readonly<Record<string, string>> = Object.freeze({
  ratio: '无量纲比',
  mu: 'μ',
  det: '行列式',
  deg: '°',
  x: '×',
});

export function formatViolationUnit(unit: string, violationId?: string): string {
  if (unit === 'ratio' && violationId?.endsWith('.friction_spragging')) {
    return '无量纲裕度';
  }
  return VIOLATION_UNIT_LABELS[unit] ?? unit;
}
