import { batch, createSignal, type Accessor } from 'solid-js';
import {
  CAMERA_ANCHOR_IDS,
  CAMERA_ANCHOR_SPECS,
  CAMERA_BOUNDS,
  createDefaultCameraPoseSnapshot,
  evaluateCameraAnchorAlignment,
  isCameraAnchorId,
  normalizeAzimuthRad,
  type CameraAnchorAlignmentState,
  type CameraAnchorId,
  type CameraPoseSnapshotV1,
  type CameraPoseV1,
  type CameraProjectionMode,
} from '@fs01/protocol';

export interface CameraExecutorPort {
  driveToAnchor(anchorId: CameraAnchorId, options?: { readonly immediate?: boolean }): void;
  setProjection(mode: CameraProjectionMode): void;
  resolveAnchorPose?(anchorId: CameraAnchorId): CameraPoseV1;
  getSnapshot?(): CameraPoseSnapshotV1;
  onPoseChange?(listener: (snapshot: CameraPoseSnapshotV1) => void): () => void;
  reset?(immediate?: boolean): void;
}

export type CameraAnchorAlignmentMap = Readonly<
  Record<CameraAnchorId, CameraAnchorAlignmentState>
>;

export interface CameraMachineSnapshot {
  readonly poseSnapshot: CameraPoseSnapshotV1;
  readonly projection: CameraProjectionMode;
  readonly goalProjection: CameraProjectionMode;
  readonly anchorStates: CameraAnchorAlignmentMap;
  readonly alignedAnchorId: CameraAnchorId | null;
  readonly transitioningAnchorId: CameraAnchorId | null;
  readonly dragging: boolean;
  readonly transitioning: boolean;
}

export type CameraMachineListener = (state: CameraMachineSnapshot) => void;

export interface CameraMachineOptions {
  readonly initialSnapshot?: CameraPoseSnapshotV1;
  readonly executor?: CameraExecutorPort | null;
}

export interface CameraMachine {
  readonly poseSnapshot: Accessor<CameraPoseSnapshotV1>;
  readonly projection: Accessor<CameraProjectionMode>;
  readonly goalProjection: Accessor<CameraProjectionMode>;
  readonly anchorStates: Accessor<CameraAnchorAlignmentMap>;
  readonly alignedAnchorId: Accessor<CameraAnchorId | null>;
  readonly transitioningAnchorId: Accessor<CameraAnchorId | null>;
  readonly dragging: Accessor<boolean>;
  readonly transitioning: Accessor<boolean>;

  getSnapshot(): CameraMachineSnapshot;
  getAnchorState(anchorId: CameraAnchorId): CameraAnchorAlignmentState;
  resolveAnchorPose(anchorId: CameraAnchorId): CameraPoseV1;

  driveToAnchor(anchorId: CameraAnchorId, options?: { readonly immediate?: boolean }): void;
  setProjection(mode: CameraProjectionMode): void;
  reset(immediate?: boolean): void;
  syncFromRenderer(snapshot: CameraPoseSnapshotV1): void;
  attachExecutor(executor: CameraExecutorPort | null): () => void;
  subscribe(listener: CameraMachineListener): () => void;
  dispose(): void;
}

function cloneCameraPose(pose: Readonly<CameraPoseV1>): CameraPoseV1 {
  return {
    theta: normalizeAzimuthRad(pose.theta),
    phi: Math.max(CAMERA_BOUNDS.phiMinRad, Math.min(CAMERA_BOUNDS.phiMaxRad, pose.phi)),
    zoom: Math.max(CAMERA_BOUNDS.minZoom, Math.min(CAMERA_BOUNDS.maxZoom, pose.zoom)),
    target: [pose.target[0], pose.target[1], pose.target[2]],
    projection: pose.projection,
  };
}

function cloneCameraSnapshot(snapshot: Readonly<CameraPoseSnapshotV1>): CameraPoseSnapshotV1 {
  return {
    current: cloneCameraPose(snapshot.current),
    goal: cloneCameraPose(snapshot.goal),
    position: [snapshot.position[0], snapshot.position[1], snapshot.position[2]],
    transitioning: Boolean(snapshot.transitioning),
    dragging: Boolean(snapshot.dragging),
    poseRevision: snapshot.poseRevision,
  };
}

function poseFromAnchorSpec(anchorId: CameraAnchorId): CameraPoseV1 {
  const spec = CAMERA_ANCHOR_SPECS[anchorId];
  return {
    theta: normalizeAzimuthRad(spec.theta),
    phi: spec.phi,
    zoom: spec.zoom,
    target: [spec.target[0], spec.target[1], spec.target[2]],
    projection: spec.projection,
  };
}

function computeEyePosition(pose: Readonly<CameraPoseV1>): [number, number, number] {
  const dist = pose.projection === 'orthographic'
    ? CAMERA_BOUNDS.orthoDistanceM
    : pose.zoom / (2 * Math.tan((CAMERA_BOUNDS.fovDeg * Math.PI) / 180 / 2));
  const sinPhi = Math.sin(pose.phi);
  return [
    pose.target[0] + dist * sinPhi * Math.cos(pose.theta),
    pose.target[1] + dist * Math.cos(pose.phi),
    pose.target[2] + dist * sinPhi * Math.sin(pose.theta),
  ];
}

function evaluateAllAnchors(
  snapshot: Readonly<CameraPoseSnapshotV1>,
  resolvePose: (anchorId: CameraAnchorId) => CameraPoseV1,
): {
  readonly states: CameraAnchorAlignmentMap;
  readonly alignedAnchorId: CameraAnchorId | null;
  readonly transitioningAnchorId: CameraAnchorId | null;
} {
  const entries = {} as Record<CameraAnchorId, CameraAnchorAlignmentState>;
  let alignedAnchorId: CameraAnchorId | null = null;
  let transitioningAnchorId: CameraAnchorId | null = null;

  for (const id of CAMERA_ANCHOR_IDS) {
    const state = evaluateCameraAnchorAlignment(snapshot, resolvePose(id));
    entries[id] = state;
    if (state === 'aligned' && alignedAnchorId === null) {
      alignedAnchorId = id;
    } else if (state === 'transitioning' && transitioningAnchorId === null) {
      transitioningAnchorId = id;
    }
  }

  return {
    states: Object.freeze(entries),
    alignedAnchorId,
    transitioningAnchorId,
  };
}

export function createCameraMachine(options: CameraMachineOptions = {}): CameraMachine {
  let executor: CameraExecutorPort | null = null;
  let unsubscribeExecutor: (() => void) | null = null;
  const listeners = new Set<CameraMachineListener>();

  const resolveAnchorPose = (anchorId: CameraAnchorId): CameraPoseV1 => {
    if (executor?.resolveAnchorPose) {
      return cloneCameraPose(executor.resolveAnchorPose(anchorId));
    }
    return poseFromAnchorSpec(anchorId);
  };

  const initialPoseSnap = cloneCameraSnapshot(
    options.initialSnapshot ?? createDefaultCameraPoseSnapshot(),
  );
  const initialEval = evaluateAllAnchors(initialPoseSnap, resolveAnchorPose);

  const [poseSnapshot, setPoseSnapshot] = createSignal<CameraPoseSnapshotV1>(initialPoseSnap);
  const [projection, setProjectionSignal] = createSignal<CameraProjectionMode>(
    initialPoseSnap.current.projection,
  );
  const [goalProjection, setGoalProjectionSignal] = createSignal<CameraProjectionMode>(
    initialPoseSnap.goal.projection,
  );
  const [anchorStates, setAnchorStates] = createSignal<CameraAnchorAlignmentMap>(
    initialEval.states,
  );
  const [alignedAnchorId, setAlignedAnchorId] = createSignal<CameraAnchorId | null>(
    initialEval.alignedAnchorId,
  );
  const [transitioningAnchorId, setTransitioningAnchorId] = createSignal<CameraAnchorId | null>(
    initialEval.transitioningAnchorId,
  );
  const [dragging, setDragging] = createSignal<boolean>(initialPoseSnap.dragging);
  const [transitioning, setTransitioning] = createSignal<boolean>(initialPoseSnap.transitioning);

  const buildSnapshot = (): CameraMachineSnapshot => ({
    poseSnapshot: poseSnapshot(),
    projection: projection(),
    goalProjection: goalProjection(),
    anchorStates: anchorStates(),
    alignedAnchorId: alignedAnchorId(),
    transitioningAnchorId: transitioningAnchorId(),
    dragging: dragging(),
    transitioning: transitioning(),
  });

  const applySnapshot = (nextRaw: CameraPoseSnapshotV1): void => {
    const next = cloneCameraSnapshot(nextRaw);
    const evaluated = evaluateAllAnchors(next, resolveAnchorPose);
    batch(() => {
      setPoseSnapshot(next);
      setProjectionSignal(next.current.projection);
      setGoalProjectionSignal(next.goal.projection);
      setAnchorStates(evaluated.states);
      setAlignedAnchorId(evaluated.alignedAnchorId);
      setTransitioningAnchorId(evaluated.transitioningAnchorId);
      setDragging(next.dragging);
      setTransitioning(next.transitioning);
    });
    const combined = buildSnapshot();
    for (const listener of listeners) {
      listener(combined);
    }
  };

  const attachExecutor = (nextExecutor: CameraExecutorPort | null): (() => void) => {
    if (unsubscribeExecutor) {
      unsubscribeExecutor();
      unsubscribeExecutor = null;
    }
    executor = nextExecutor;
    if (!nextExecutor) {
      return () => {};
    }
    if (nextExecutor.onPoseChange) {
      unsubscribeExecutor = nextExecutor.onPoseChange((snap) => {
        applySnapshot(snap);
      });
    }
    if (nextExecutor.getSnapshot) {
      applySnapshot(nextExecutor.getSnapshot());
    }
    return () => {
      if (executor === nextExecutor) {
        if (unsubscribeExecutor) {
          unsubscribeExecutor();
          unsubscribeExecutor = null;
        }
        executor = null;
      }
    };
  };

  if (options.executor) {
    attachExecutor(options.executor);
  }

  return {
    poseSnapshot,
    projection,
    goalProjection,
    anchorStates,
    alignedAnchorId,
    transitioningAnchorId,
    dragging,
    transitioning,

    getSnapshot: buildSnapshot,

    getAnchorState(anchorId: CameraAnchorId): CameraAnchorAlignmentState {
      return anchorStates()[anchorId];
    },

    resolveAnchorPose,

    driveToAnchor(anchorId: CameraAnchorId, opts?: { readonly immediate?: boolean }): void {
      if (!isCameraAnchorId(anchorId)) return;
      const prevRev = poseSnapshot().poseRevision;
      if (executor) {
        executor.driveToAnchor(anchorId, opts);
        if (executor.getSnapshot && poseSnapshot().poseRevision === prevRev) {
          applySnapshot(executor.getSnapshot());
        }
        return;
      }
      const targetPose = resolveAnchorPose(anchorId);
      const cur = poseSnapshot();
      const immediate = Boolean(opts?.immediate);
      const nextCurrent = immediate ? targetPose : cur.current;
      const isAlreadyAligned =
        evaluateCameraAnchorAlignment(
          {
            current: nextCurrent,
            goal: targetPose,
            position: computeEyePosition(nextCurrent),
            transitioning: false,
            dragging: false,
            poseRevision: cur.poseRevision + 1,
          },
          targetPose,
        ) === 'aligned';
      applySnapshot({
        current: nextCurrent,
        goal: targetPose,
        position: computeEyePosition(nextCurrent),
        transitioning: !immediate && !isAlreadyAligned,
        dragging: false,
        poseRevision: cur.poseRevision + 1,
      });
    },

    setProjection(mode: CameraProjectionMode): void {
      if (mode !== 'perspective' && mode !== 'orthographic') return;
      const prevRev = poseSnapshot().poseRevision;
      if (executor) {
        executor.setProjection(mode);
        if (executor.getSnapshot && poseSnapshot().poseRevision === prevRev) {
          applySnapshot(executor.getSnapshot());
        }
        return;
      }
      const cur = poseSnapshot();
      const nextCurrent: CameraPoseV1 = { ...cur.current, projection: mode };
      const nextGoal: CameraPoseV1 = { ...cur.goal, projection: mode };
      applySnapshot({
        current: nextCurrent,
        goal: nextGoal,
        position: computeEyePosition(nextCurrent),
        transitioning: cur.transitioning,
        dragging: cur.dragging,
        poseRevision: cur.poseRevision + 1,
      });
    },

    reset(immediate = false): void {
      if (executor?.reset) {
        const prevRev = poseSnapshot().poseRevision;
        executor.reset(immediate);
        if (executor.getSnapshot && poseSnapshot().poseRevision === prevRev) {
          applySnapshot(executor.getSnapshot());
        }
        return;
      }
      this.driveToAnchor('threeQuarter', { immediate });
    },

    syncFromRenderer(snapshot: CameraPoseSnapshotV1): void {
      applySnapshot(snapshot);
    },

    attachExecutor,

    subscribe(listener: CameraMachineListener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    dispose(): void {
      if (unsubscribeExecutor) {
        unsubscribeExecutor();
        unsubscribeExecutor = null;
      }
      executor = null;
      listeners.clear();
    },
  };
}
