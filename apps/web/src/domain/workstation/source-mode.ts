import { createMemo, type Accessor } from 'solid-js';
import type { EpisodeSourceKind } from '@fs01/protocol';

export type WorkspaceSurface = 'rig' | 'sweep';

export type WorkstationSourceMode =
  | 'live-single'
  | 'live-compare'
  | 'live-suspended'
  | 'imported-readonly';

export interface WorkstationSourceModeInput {
  readonly sourceKind: EpisodeSourceKind;
  readonly suspended: boolean;
  readonly compareTrackCount: number;
}

export interface WorkstationPermissions {
  readonly canEditSetup: boolean;
  readonly canManageCompare: boolean;
  readonly canExportTrajectory: boolean;
  readonly canExportPoster: boolean;
  readonly canUseRigShortcuts: boolean;
}

export function deriveWorkstationSourceMode(
  input: WorkstationSourceModeInput,
): WorkstationSourceMode {
  if (input.sourceKind === 'imported-file') {
    return 'imported-readonly';
  }
  if (input.suspended) {
    return 'live-suspended';
  }
  if (input.compareTrackCount >= 2) {
    return 'live-compare';
  }
  return 'live-single';
}

export function deriveWorkstationPermissions(
  sourceMode: WorkstationSourceMode,
  surface: WorkspaceSurface,
  rigPresenting: boolean,
): WorkstationPermissions {
  const isImported = sourceMode === 'imported-readonly';
  const isSuspended = sourceMode === 'live-suspended';
  const isRig = surface === 'rig';
  const isRigPresenting = rigPresenting === true;
  return {
    canEditSetup: !isImported,
    canManageCompare: !isImported && !isSuspended,
    canExportTrajectory: !isSuspended,
    canExportPoster: isRig && !isSuspended && isRigPresenting,
    canUseRigShortcuts: isRig && !isSuspended && isRigPresenting,
  };
}

export interface ReactiveWorkstationSourceModeAccessors {
  readonly sourceKind: Accessor<EpisodeSourceKind>;
  readonly suspended: Accessor<boolean>;
  readonly compareTrackCount: Accessor<number>;
  readonly surface: Accessor<WorkspaceSurface>;
  readonly rigPresenting: Accessor<boolean>;
}

export interface WorkstationSourceModeMachine {
  readonly sourceMode: Accessor<WorkstationSourceMode>;
  readonly permissions: Accessor<WorkstationPermissions>;
}

export function createWorkstationSourceModeMachine(
  accessors: ReactiveWorkstationSourceModeAccessors,
): WorkstationSourceModeMachine {
  const sourceMode = createMemo<WorkstationSourceMode>(() =>
    deriveWorkstationSourceMode({
      sourceKind: accessors.sourceKind(),
      suspended: accessors.suspended(),
      compareTrackCount: accessors.compareTrackCount(),
    }),
  );
  const permissions = createMemo<WorkstationPermissions>(() =>
    deriveWorkstationPermissions(
      sourceMode(),
      accessors.surface(),
      accessors.rigPresenting() === true,
    ),
  );
  return {
    sourceMode,
    permissions,
  };
}

export interface WorkstationSourceModeReadable {
  readonly sourceMode?: Accessor<WorkstationSourceMode>;
  readonly permissions?: Accessor<WorkstationPermissions>;
  readonly workspaceMode?: Accessor<WorkspaceSurface>;
  readonly viewport?: {
    readonly presenting?: Accessor<boolean>;
  };
  readonly physics: {
    readonly sourceKind: Accessor<EpisodeSourceKind>;
    readonly suspended: Accessor<boolean>;
    readonly compareTrackCount?: Accessor<number>;
    readonly tracks?: Accessor<readonly unknown[]>;
  };
  readonly oscilloscopeStack?: {
    readonly comparePresetIds?: Accessor<readonly string[]>;
  };
}

export function resolveStoreSourceMode(
  store: WorkstationSourceModeReadable,
): WorkstationSourceMode {
  if (store.sourceMode) {
    return store.sourceMode();
  }
  const sourceKind = store.physics.sourceKind();
  const suspended = store.physics.suspended();
  const compareTrackCount = store.physics.compareTrackCount
    ? store.physics.compareTrackCount()
    : (
        sourceKind === 'live-experiment'
          ? (store.physics.tracks?.().length ?? store.oscilloscopeStack?.comparePresetIds?.().length ?? 0)
          : 0
      );
  return deriveWorkstationSourceMode({
    sourceKind,
    suspended,
    compareTrackCount,
  });
}

export function resolveStorePermissions(
  store: WorkstationSourceModeReadable,
): WorkstationPermissions {
  if (store.permissions) {
    return store.permissions();
  }
  const surface: WorkspaceSurface = store.workspaceMode ? store.workspaceMode() : 'rig';
  const rigPresenting = store.viewport?.presenting ? store.viewport.presenting() === true : false;
  return deriveWorkstationPermissions(resolveStoreSourceMode(store), surface, rigPresenting);
}
