import * as THREE from 'three/webgpu';
import {
  CAMERA_ALIGNMENT_TOLERANCE,
  CAMERA_ANCHOR_IDS,
  CAMERA_ANCHOR_SPECS,
  CAMERA_BOUNDS,
  CAMERA_POLAR_EPS_RAD,
  evaluateCameraAnchorAlignment,
  isCameraAnchorId,
  normalizeAzimuthRad,
  shortestAngleDeltaRad,
  type CameraAnchorAlignmentState,
  type CameraAnchorId,
  type CameraAnchorSpecV1,
  type CameraPoseSnapshotV1,
  type CameraPoseV1,
  type CameraProjectionMode,
} from '@fs01/protocol';
import type {
  CameraControllerHandle,
  CameraPoseChangeListener,
  CameraPoseChangeReason,
  CameraSafeAreaRect,
  CarMechanicsPoints,
} from './types';

export {
  CAMERA_ALIGNMENT_TOLERANCE,
  CAMERA_ANCHOR_IDS,
  CAMERA_ANCHOR_SPECS,
  CAMERA_BOUNDS,
  CAMERA_POLAR_EPS_RAD,
  evaluateCameraAnchorAlignment,
  isCameraAnchorId,
  normalizeAzimuthRad,
  shortestAngleDeltaRad,
};

export const CAMERA_FOV = CAMERA_BOUNDS.fovDeg;
export const CAMERA_NEAR = CAMERA_BOUNDS.nearM;
export const CAMERA_FAR = CAMERA_BOUNDS.farM;
export const CAMERA_MIN_ZOOM = CAMERA_BOUNDS.minZoom;
export const CAMERA_MAX_ZOOM = CAMERA_BOUNDS.maxZoom;
export const CAMERA_PHI_MIN = CAMERA_BOUNDS.phiMinRad;
export const CAMERA_PHI_MAX = CAMERA_BOUNDS.phiMaxRad;
export const CAMERA_ORTHO_DISTANCE = CAMERA_BOUNDS.orthoDistanceM;
export const CAMERA_CAR_REF_Y = CAMERA_BOUNDS.carRefY;
export const CAMERA_MIN_DISTANCE_M = 0.25;

export const CAMERA_SETTLE_ANGLE_EPS = CAMERA_ALIGNMENT_TOLERANCE.angleRad;
export const CAMERA_SETTLE_ZOOM_REL_EPS = CAMERA_ALIGNMENT_TOLERANCE.zoomRel;
export const CAMERA_SETTLE_TARGET_SQ_EPS = CAMERA_ALIGNMENT_TOLERANCE.targetSqM2;

const TARGET_MIN = new THREE.Vector3(
  CAMERA_BOUNDS.targetMin[0],
  CAMERA_BOUNDS.targetMin[1],
  CAMERA_BOUNDS.targetMin[2],
);
const TARGET_MAX = new THREE.Vector3(
  CAMERA_BOUNDS.targetMax[0],
  CAMERA_BOUNDS.targetMax[1],
  CAMERA_BOUNDS.targetMax[2],
);

const DEFAULT_FRONT_AXLE_X = 1.7;
const DEFAULT_REAR_AXLE_X = -1.7;
const DEFAULT_STEERING_POINT: readonly [number, number, number] = [1.58, 0.34, 0];
const DEFAULT_DIFF_POINT: readonly [number, number, number] = [-1.64, 0.28, 0];
const DEFAULT_ARB_FRONT: readonly [number, number, number] = [1.515, 0.4, 0];
const DEFAULT_ARB_REAR: readonly [number, number, number] = [-1.275, 0.27, 0];
const DEFAULT_FRONT_CARTRIDGE: readonly [number, number, number] = [1.35, 0.4, 0];
const DEFAULT_REAR_CARTRIDGE: readonly [number, number, number] = [-1.34, 0.28, 0];

const FRONT_MACRO_ANCHORS: ReadonlySet<CameraAnchorId> = new Set([
  'macroFrontOutboard',
  'macroFrontInboard',
  'macroSteeringRack',
  'macroFrontUnderfloor',
]);

const REAR_MACRO_ANCHORS: ReadonlySet<CameraAnchorId> = new Set([
  'macroRearOutboard',
  'macroRearInboard',
]);

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function isPoseWithinTolerance(
  thetaA: number,
  phiA: number,
  zoomA: number,
  targetA: THREE.Vector3,
  projA: CameraProjectionMode,
  poseB: Readonly<CameraPoseV1>,
): boolean {
  if (projA !== poseB.projection) return false;
  if (Math.abs(shortestAngleDeltaRad(thetaA, poseB.theta)) >= CAMERA_SETTLE_ANGLE_EPS) {
    return false;
  }
  if (Math.abs(phiA - poseB.phi) >= CAMERA_SETTLE_ANGLE_EPS) {
    return false;
  }
  const safeZoomA = Math.max(1e-6, zoomA);
  const safeZoomB = Math.max(1e-6, poseB.zoom);
  if (Math.abs(Math.log(safeZoomA / safeZoomB)) >= CAMERA_SETTLE_ZOOM_REL_EPS) {
    return false;
  }
  const dx = targetA.x - poseB.target[0];
  const dy = targetA.y - poseB.target[1];
  const dz = targetA.z - poseB.target[2];
  return dx * dx + dy * dy + dz * dz < CAMERA_SETTLE_TARGET_SQ_EPS;
}

interface CameraTransition {
  readonly from: {
    theta: number;
    phi: number;
    zoom: number;
    target: THREE.Vector3;
  };
  readonly to: {
    theta: number;
    phi: number;
    zoom: number;
    target: THREE.Vector3;
    projection: CameraProjectionMode;
  };
  t: number;
  readonly duration: number;
  readonly arc: number;
}

export interface CameraControllerOptions {
  readonly width?: number;
  readonly height?: number;
  readonly reducedMotion?: boolean;
  readonly initialAnchor?: CameraAnchorId;
  readonly initialPose?: Partial<CameraPoseV1>;
  readonly onPoseChange?: CameraPoseChangeListener;
  readonly onChange?: (reason: string) => void;
}

export class CameraController implements CameraControllerHandle {
  private readonly cameraPersp: any;
  private readonly cameraOrtho: any;
  private activeCamera: any;

  private _projection: CameraProjectionMode = CAMERA_ANCHOR_SPECS.threeQuarter.projection;
  private _goalProjection: CameraProjectionMode = CAMERA_ANCHOR_SPECS.threeQuarter.projection;

  private theta = normalizeAzimuthRad(CAMERA_ANCHOR_SPECS.threeQuarter.theta);
  private phi = clamp(CAMERA_ANCHOR_SPECS.threeQuarter.phi, CAMERA_PHI_MIN, CAMERA_PHI_MAX);
  private zoom = clamp(CAMERA_ANCHOR_SPECS.threeQuarter.zoom, CAMERA_MIN_ZOOM, CAMERA_MAX_ZOOM);
  private readonly target = new THREE.Vector3(
    CAMERA_ANCHOR_SPECS.threeQuarter.target[0],
    CAMERA_ANCHOR_SPECS.threeQuarter.target[1],
    CAMERA_ANCHOR_SPECS.threeQuarter.target[2],
  );

  private goalTheta = normalizeAzimuthRad(CAMERA_ANCHOR_SPECS.threeQuarter.theta);
  private goalPhi = clamp(CAMERA_ANCHOR_SPECS.threeQuarter.phi, CAMERA_PHI_MIN, CAMERA_PHI_MAX);
  private goalZoom = clamp(CAMERA_ANCHOR_SPECS.threeQuarter.zoom, CAMERA_MIN_ZOOM, CAMERA_MAX_ZOOM);
  private readonly goalTarget = new THREE.Vector3(
    CAMERA_ANCHOR_SPECS.threeQuarter.target[0],
    CAMERA_ANCHOR_SPECS.threeQuarter.target[1],
    CAMERA_ANCHOR_SPECS.threeQuarter.target[2],
  );

  private readonly carWorld = new THREE.Vector3(0, CAMERA_CAR_REF_Y, 0);
  private readonly roadQuat = new THREE.Quaternion();

  private autoRotate = false;
  private _dragging = false;
  private reducedMotion: boolean;
  private reducedMotionMediaCleanup: (() => void) | null = null;
  private transition: CameraTransition | null = null;
  private poseRevision = 0;

  private viewportWidth: number;
  private viewportHeight: number;
  private safeArea: CameraSafeAreaRect;
  private hasCustomSafeArea = false;
  private safeAreaInsets = { left: 0, top: 0, right: 0, bottom: 0 };

  private mechanicsAnchors: {
    steeringPoint: [number, number, number];
    diffPoint: [number, number, number];
    arbFront: [number, number, number];
    arbRear: [number, number, number];
    frontAxleX: number;
    rearAxleX: number;
    frontCartridge: [number, number, number];
    rearCartridge: [number, number, number];
  } = {
    steeringPoint: [DEFAULT_STEERING_POINT[0], DEFAULT_STEERING_POINT[1], DEFAULT_STEERING_POINT[2]],
    diffPoint: [DEFAULT_DIFF_POINT[0], DEFAULT_DIFF_POINT[1], DEFAULT_DIFF_POINT[2]],
    arbFront: [DEFAULT_ARB_FRONT[0], DEFAULT_ARB_FRONT[1], DEFAULT_ARB_FRONT[2]],
    arbRear: [DEFAULT_ARB_REAR[0], DEFAULT_ARB_REAR[1], DEFAULT_ARB_REAR[2]],
    frontAxleX: DEFAULT_FRONT_AXLE_X,
    rearAxleX: DEFAULT_REAR_AXLE_X,
    frontCartridge: [DEFAULT_FRONT_CARTRIDGE[0], DEFAULT_FRONT_CARTRIDGE[1], DEFAULT_FRONT_CARTRIDGE[2]],
    rearCartridge: [DEFAULT_REAR_CARTRIDGE[0], DEFAULT_REAR_CARTRIDGE[1], DEFAULT_REAR_CARTRIDGE[2]],
  };

  private readonly onChange: ((reason: string) => void) | undefined;
  private readonly poseListeners = new Set<CameraPoseChangeListener>();

  private readonly tmpRight = new THREE.Vector3();
  private readonly tmpUp = new THREE.Vector3();
  private readonly tmpWorldDelta = new THREE.Vector3();
  private readonly tmpOrigin = new THREE.Vector3();
  private readonly tmpCursor = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpNormal = new THREE.Vector3();
  private readonly tmpPivot = new THREE.Vector3();

  constructor(options: CameraControllerOptions = {}) {
    const rawW = options.width ?? 1280;
    const rawH = options.height ?? 720;
    this.viewportWidth = Number.isFinite(rawW) && rawW > 0 ? rawW : 1280;
    this.viewportHeight = Number.isFinite(rawH) && rawH > 0 ? rawH : 720;
    this.safeArea = {
      left: 0,
      top: 0,
      width: this.viewportWidth,
      height: this.viewportHeight,
    };
    if (options.reducedMotion !== undefined) {
      this.reducedMotion = Boolean(options.reducedMotion);
    } else if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
      this.reducedMotion = Boolean(mql?.matches);
      if (
        mql &&
        typeof mql.addEventListener === 'function' &&
        typeof mql.removeEventListener === 'function'
      ) {
        const onMediaChange = (event: MediaQueryListEvent): void => {
          this.setReducedMotion(Boolean(event.matches));
        };
        mql.addEventListener('change', onMediaChange);
        this.reducedMotionMediaCleanup = () => {
          try {
            mql.removeEventListener('change', onMediaChange);
          } catch {
          }
        };
      }
    } else {
      this.reducedMotion = false;
    }
    this.onChange = options.onChange;
    if (options.onPoseChange) {
      this.poseListeners.add(options.onPoseChange);
    }

    const aspect = this.viewportWidth / this.viewportHeight;
    this.cameraPersp = new THREE.PerspectiveCamera(CAMERA_FOV, aspect, CAMERA_NEAR, CAMERA_FAR);
    this.cameraOrtho = new THREE.OrthographicCamera(-1, 1, 1, -1, CAMERA_NEAR, CAMERA_FAR);
    this.activeCamera = new THREE.PerspectiveCamera(CAMERA_FOV, aspect, CAMERA_NEAR, CAMERA_FAR);
    this.activeCamera.updateProjectionMatrix = () => {
      if (this._projection === 'orthographic') {
        this.updateOrthoFrustum();
      } else {
        this.updatePerspectiveFrustum();
      }
    };
    this.syncActiveCameraProjection();

    const startAnchor =
      options.initialAnchor && isCameraAnchorId(options.initialAnchor)
        ? options.initialAnchor
        : 'threeQuarter';
    const basePose = this.resolveAnchorPose(startAnchor);
    this.applyPoseImmediateInternal(
      options.initialPose
        ? {
            theta: options.initialPose.theta ?? basePose.theta,
            phi: options.initialPose.phi ?? basePose.phi,
            zoom: options.initialPose.zoom ?? basePose.zoom,
            target: options.initialPose.target ?? basePose.target,
            projection: options.initialPose.projection ?? basePose.projection,
          }
        : basePose,
    );
  }

  get camera(): any {
    return this.activeCamera;
  }

  get projection(): CameraProjectionMode {
    return this._projection;
  }

  get dragging(): boolean {
    return this._dragging;
  }

  onPoseChange(listener: CameraPoseChangeListener): () => void {
    this.poseListeners.add(listener);
    return () => {
      this.poseListeners.delete(listener);
    };
  }

  private emitPoseChange(reason: CameraPoseChangeReason): void {
    this.onChange?.(reason);
    if (this.poseListeners.size > 0) {
      const snapshot = this.getSnapshot();
      for (const listener of this.poseListeners) {
        listener(snapshot, reason);
      }
    }
  }

  private cameraAspect(): number {
    return Math.max(0.2, this.safeArea.width / Math.max(1, this.safeArea.height));
  }

  private anchorZoom(spec: Readonly<CameraAnchorSpecV1>): number {
    const aspect = this.cameraAspect();
    const raw = spec.fitWidth !== null ? Math.max(spec.zoom, spec.fitWidth / aspect) : spec.zoom;
    return clamp(raw, CAMERA_MIN_ZOOM, CAMERA_MAX_ZOOM);
  }

  private perspectiveDistance(zoom = this.zoom): number {
    const raw = zoom / (2 * Math.tan((CAMERA_FOV * Math.PI) / 180 / 2));
    return Math.max(CAMERA_MIN_DISTANCE_M, raw);
  }

  private cameraDistance(zoom = this.zoom): number {
    const persp = this.perspectiveDistance(zoom);
    return this._projection === 'orthographic'
      ? Math.max(persp, CAMERA_ORTHO_DISTANCE)
      : persp;
  }

  private clampTarget(target: THREE.Vector3): void {
    target.x = clamp(target.x, TARGET_MIN.x, TARGET_MAX.x);
    target.y = clamp(target.y, TARGET_MIN.y, TARGET_MAX.y);
    target.z = clamp(target.z, TARGET_MIN.z, TARGET_MAX.z);
  }

  private sanitizePose(pose: Readonly<CameraPoseV1>): CameraPoseV1 {
    const theta = Number.isFinite(pose.theta)
      ? normalizeAzimuthRad(pose.theta)
      : normalizeAzimuthRad(CAMERA_ANCHOR_SPECS.threeQuarter.theta);
    const phi = Number.isFinite(pose.phi)
      ? clamp(pose.phi, CAMERA_PHI_MIN, CAMERA_PHI_MAX)
      : CAMERA_ANCHOR_SPECS.threeQuarter.phi;
    const zoom =
      Number.isFinite(pose.zoom) && pose.zoom > 0
        ? clamp(pose.zoom, CAMERA_MIN_ZOOM, CAMERA_MAX_ZOOM)
        : CAMERA_ANCHOR_SPECS.threeQuarter.zoom;
    const tx = Number.isFinite(pose.target[0])
      ? clamp(pose.target[0], TARGET_MIN.x, TARGET_MAX.x)
      : 0;
    const ty = Number.isFinite(pose.target[1])
      ? clamp(pose.target[1], TARGET_MIN.y, TARGET_MAX.y)
      : CAMERA_CAR_REF_Y;
    const tz = Number.isFinite(pose.target[2])
      ? clamp(pose.target[2], TARGET_MIN.z, TARGET_MAX.z)
      : 0;
    const projection: CameraProjectionMode =
      pose.projection === 'orthographic' ? 'orthographic' : 'perspective';
    return {
      theta,
      phi,
      zoom,
      target: [tx, ty, tz],
      projection,
    };
  }

  private applyPoseImmediateInternal(rawPose: Readonly<CameraPoseV1>): void {
    const pose = this.sanitizePose(rawPose);
    this.transition = null;
    this.autoRotate = false;
    this._projection = pose.projection;
    this._goalProjection = pose.projection;
    this.theta = pose.theta;
    this.goalTheta = pose.theta;
    this.phi = pose.phi;
    this.goalPhi = pose.phi;
    this.zoom = pose.zoom;
    this.goalZoom = pose.zoom;
    this.target.set(pose.target[0], pose.target[1], pose.target[2]);
    this.goalTarget.set(pose.target[0], pose.target[1], pose.target[2]);
    if (this._projection === 'orthographic') {
      this.updateOrthoFrustum();
    } else {
      this.updatePerspectiveFrustum();
    }
    this.applyCameraPose();
  }

  private syncCoordinateSystemToBackingCameras(): void {
    const coordSys = this.activeCamera.coordinateSystem;
    const revDepth = Boolean(this.activeCamera.reversedDepth);
    if (coordSys !== undefined) {
      this.cameraPersp.coordinateSystem = coordSys;
      this.cameraOrtho.coordinateSystem = coordSys;
    }
    this.cameraPersp._reversedDepth = revDepth;
    this.cameraOrtho._reversedDepth = revDepth;
  }

  private syncActiveCameraProjection(): void {
    const isOrtho = this._projection === 'orthographic';
    const src = isOrtho ? this.cameraOrtho : this.cameraPersp;
    this.activeCamera.type = isOrtho ? 'OrthographicCamera' : 'PerspectiveCamera';
    this.activeCamera.isPerspectiveCamera = !isOrtho;
    this.activeCamera.isOrthographicCamera = isOrtho;
    this.activeCamera.near = src.near;
    this.activeCamera.far = src.far;
    this.activeCamera.zoom = src.zoom;
    this.activeCamera.view = src.view ? { ...src.view } : null;
    if (isOrtho) {
      this.activeCamera.left = src.left;
      this.activeCamera.right = src.right;
      this.activeCamera.top = src.top;
      this.activeCamera.bottom = src.bottom;
    } else {
      this.activeCamera.fov = src.fov;
      this.activeCamera.aspect = src.aspect;
    }
    this.activeCamera.projectionMatrix.copy(src.projectionMatrix);
    this.activeCamera.projectionMatrixInverse.copy(src.projectionMatrixInverse);
  }

  private updateOrthoFrustum(): void {
    this.syncCoordinateSystemToBackingCameras();
    const halfHeight = Math.max(0.05, this.zoom) / 2;
    const halfWidth = halfHeight * this.cameraAspect();
    this.cameraOrtho.left = -halfWidth;
    this.cameraOrtho.right = halfWidth;
    this.cameraOrtho.top = halfHeight;
    this.cameraOrtho.bottom = -halfHeight;
    this.cameraOrtho.near = CAMERA_NEAR;
    this.cameraOrtho.far = CAMERA_FAR;
    this.cameraOrtho.updateProjectionMatrix();
    if (this._projection === 'orthographic') {
      this.syncActiveCameraProjection();
    }
  }

  private updatePerspectiveFrustum(): void {
    this.syncCoordinateSystemToBackingCameras();
    this.cameraPersp.fov = CAMERA_FOV;
    this.cameraPersp.aspect = this.cameraAspect();
    this.cameraPersp.near = CAMERA_NEAR;
    this.cameraPersp.far = CAMERA_FAR;
    this.cameraPersp.updateProjectionMatrix();
    if (this._projection === 'perspective') {
      this.syncActiveCameraProjection();
    }
  }

  private applyViewOffsets(): void {
    this.syncCoordinateSystemToBackingCameras();
    for (const cam of [this.cameraPersp, this.cameraOrtho]) {
      cam.setViewOffset(
        this.safeArea.width,
        this.safeArea.height,
        -this.safeArea.left,
        -this.safeArea.top,
        this.viewportWidth,
        this.viewportHeight,
      );
    }
    this.updatePerspectiveFrustum();
    this.updateOrthoFrustum();
  }

  private applyCameraPose(): void {
    this.theta = Number.isFinite(this.theta)
      ? normalizeAzimuthRad(this.theta)
      : normalizeAzimuthRad(CAMERA_ANCHOR_SPECS.threeQuarter.theta);
    this.phi = Number.isFinite(this.phi)
      ? clamp(this.phi, CAMERA_PHI_MIN, CAMERA_PHI_MAX)
      : CAMERA_ANCHOR_SPECS.threeQuarter.phi;
    this.zoom =
      Number.isFinite(this.zoom) && this.zoom > 0
        ? clamp(this.zoom, CAMERA_MIN_ZOOM, CAMERA_MAX_ZOOM)
        : CAMERA_ANCHOR_SPECS.threeQuarter.zoom;
    if (
      !Number.isFinite(this.target.x) ||
      !Number.isFinite(this.target.y) ||
      !Number.isFinite(this.target.z)
    ) {
      this.target.set(0, CAMERA_CAR_REF_Y, 0);
    } else {
      this.clampTarget(this.target);
    }
    const sinPhi = Math.sin(this.phi);
    const distance = this.cameraDistance();
    this.activeCamera.position.set(
      this.target.x + distance * sinPhi * Math.cos(this.theta),
      this.target.y + distance * Math.cos(this.phi),
      this.target.z + distance * sinPhi * Math.sin(this.theta),
    );
    this.activeCamera.up.set(0, 1, 0);
    this.activeCamera.lookAt(this.target);
    this.activeCamera.updateMatrixWorld();
  }

  resolveAnchorPose(id: CameraAnchorId): CameraPoseV1 {
    const spec = CAMERA_ANCHOR_SPECS[id] ?? CAMERA_ANCHOR_SPECS.threeQuarter;
    let tx = spec.target[0];
    let ty = spec.target[1];
    let tz = spec.target[2];
    const ma = this.mechanicsAnchors;
    if (spec.id === 'macroSteeringRack') {
      tx = ma.steeringPoint[0];
      ty = ma.steeringPoint[1];
      tz = ma.steeringPoint[2];
    } else if (spec.id === 'macroFrontInboard') {
      const defaultArbRelX = DEFAULT_ARB_FRONT[0] - DEFAULT_FRONT_CARTRIDGE[0];
      const defaultArbRelY = DEFAULT_ARB_FRONT[1] - DEFAULT_FRONT_CARTRIDGE[1];
      const defaultArbRelZ = DEFAULT_ARB_FRONT[2] - DEFAULT_FRONT_CARTRIDGE[2];
      const arbDeltaX = ma.arbFront[0] - ma.frontCartridge[0] - defaultArbRelX;
      const arbDeltaY = ma.arbFront[1] - ma.frontCartridge[1] - defaultArbRelY;
      const arbDeltaZ = ma.arbFront[2] - ma.frontCartridge[2] - defaultArbRelZ;
      tx = ma.frontCartridge[0] + 0.25 * arbDeltaX;
      ty = ma.frontCartridge[1] + 0.25 * arbDeltaY;
      tz = ma.frontCartridge[2] + 0.25 * arbDeltaZ;
    } else if (spec.id === 'macroRearInboard') {
      const defaultArbRelX = DEFAULT_ARB_REAR[0] - DEFAULT_REAR_CARTRIDGE[0];
      const defaultArbRelY = DEFAULT_ARB_REAR[1] - DEFAULT_REAR_CARTRIDGE[1];
      const defaultArbRelZ = DEFAULT_ARB_REAR[2] - DEFAULT_REAR_CARTRIDGE[2];
      const arbDeltaX = ma.arbRear[0] - ma.rearCartridge[0] - defaultArbRelX;
      const arbDeltaY = ma.arbRear[1] - ma.rearCartridge[1] - defaultArbRelY;
      const arbDeltaZ = ma.arbRear[2] - ma.rearCartridge[2] - defaultArbRelZ;
      tx = ma.rearCartridge[0] + 0.25 * arbDeltaX;
      ty = ma.rearCartridge[1] + 0.25 * arbDeltaY;
      tz = ma.rearCartridge[2] + 0.25 * arbDeltaZ;
    } else if (spec.id === 'macroRearOutboard') {
      tx = spec.target[0] + (ma.diffPoint[0] - DEFAULT_DIFF_POINT[0]);
      ty = spec.target[1] + (ma.diffPoint[1] - DEFAULT_DIFF_POINT[1]);
      tz = spec.target[2] + (ma.diffPoint[2] - DEFAULT_DIFF_POINT[2]);
    } else if (FRONT_MACRO_ANCHORS.has(spec.id)) {
      tx += ma.frontAxleX - DEFAULT_FRONT_AXLE_X;
    } else if (REAR_MACRO_ANCHORS.has(spec.id)) {
      tx += ma.rearAxleX - DEFAULT_REAR_AXLE_X;
    }
    return this.sanitizePose({
      theta: spec.theta,
      phi: spec.phi,
      zoom: this.anchorZoom(spec),
      target: [tx, ty, tz],
      projection: spec.projection,
    });
  }

  getAnchorAlignment(id: CameraAnchorId): CameraAnchorAlignmentState {
    return evaluateCameraAnchorAlignment(this.getSnapshot(), this.resolveAnchorPose(id));
  }

  private bumpPoseRevision(): void {
    this.poseRevision += 1;
  }

  getPoseRevision(): number {
    return this.poseRevision;
  }

  isSettled(): boolean {
    if (this._dragging) return false;
    if (this.transition !== null) return false;
    if (this.autoRotate && !this.reducedMotion) return false;
    if (this._projection !== this._goalProjection) return false;
    if (Math.abs(shortestAngleDeltaRad(this.theta, this.goalTheta)) >= CAMERA_SETTLE_ANGLE_EPS) {
      return false;
    }
    if (Math.abs(this.phi - this.goalPhi) >= CAMERA_SETTLE_ANGLE_EPS) {
      return false;
    }
    const safeZoom = Math.max(1e-6, this.zoom);
    const safeGoalZoom = Math.max(1e-6, this.goalZoom);
    if (Math.abs(Math.log(safeZoom / safeGoalZoom)) >= CAMERA_SETTLE_ZOOM_REL_EPS) {
      return false;
    }
    if (this.target.distanceToSquared(this.goalTarget) >= CAMERA_SETTLE_TARGET_SQ_EPS) {
      return false;
    }
    return true;
  }

  setProjection(projection: CameraProjectionMode, opts: { silent?: boolean } = {}): void {
    const next: CameraProjectionMode =
      projection === 'orthographic' ? 'orthographic' : 'perspective';
    const changed = this._projection !== next || this._goalProjection !== next;
    this._projection = next;
    this._goalProjection = next;
    if (this.transition) {
      this.transition = {
        ...this.transition,
        to: {
          ...this.transition.to,
          projection: next,
        },
      };
    }
    if (next === 'orthographic') {
      this.updateOrthoFrustum();
    } else {
      this.updatePerspectiveFrustum();
    }
    this.applyCameraPose();
    if (changed) {
      this.bumpPoseRevision();
      if (!opts.silent) {
        this.emitPoseChange('projection');
      }
    }
  }

  driveToAnchor(id: CameraAnchorId, opts: { immediate?: boolean } = {}): void {
    if (!isCameraAnchorId(id)) return;
    const spec = CAMERA_ANCHOR_SPECS[id];
    const targetPose = this.resolveAnchorPose(id);
    const immediate = Boolean(opts.immediate);

    this.autoRotate = false;
    this._dragging = false;

    if (targetPose.projection !== this._projection) {
      this.setProjection(targetPose.projection, { silent: true });
    } else {
      this._goalProjection = targetPose.projection;
    }

    const alreadyMatched = isPoseWithinTolerance(
      this.theta,
      this.phi,
      this.zoom,
      this.target,
      this._projection,
      targetPose,
    );

    if (immediate || this.reducedMotion || alreadyMatched) {
      this.applyPoseImmediateInternal(targetPose);
    } else {
      this.goalTheta = targetPose.theta;
      this.goalPhi = targetPose.phi;
      this.goalZoom = targetPose.zoom;
      this.goalTarget.set(targetPose.target[0], targetPose.target[1], targetPose.target[2]);
      this._goalProjection = targetPose.projection;
      this.transition = {
        from: {
          theta: this.theta,
          phi: this.phi,
          zoom: this.zoom,
          target: this.target.clone(),
        },
        to: {
          theta: targetPose.theta,
          phi: targetPose.phi,
          zoom: targetPose.zoom,
          target: this.goalTarget.clone(),
          projection: targetPose.projection,
        },
        t: 0,
        duration: 0.78,
        arc: spec.arc,
      };
    }

    this.bumpPoseRevision();
    this.emitPoseChange('anchor');
  }

  setPose(pose: Partial<CameraPoseV1>, opts: { immediate?: boolean } = {}): void {
    this.transition = null;
    this.autoRotate = false;
    const sanitized = this.sanitizePose({
      theta: pose.theta ?? this.goalTheta,
      phi: pose.phi ?? this.goalPhi,
      zoom: pose.zoom ?? this.goalZoom,
      target: pose.target ?? [this.goalTarget.x, this.goalTarget.y, this.goalTarget.z],
      projection: pose.projection ?? this._goalProjection,
    });

    if (opts.immediate || this.reducedMotion) {
      this.applyPoseImmediateInternal(sanitized);
    } else {
      if (sanitized.projection !== this._projection) {
        this.setProjection(sanitized.projection, { silent: true });
      }
      this._goalProjection = sanitized.projection;
      this.goalTheta = sanitized.theta;
      this.goalPhi = sanitized.phi;
      this.goalZoom = sanitized.zoom;
      this.goalTarget.set(sanitized.target[0], sanitized.target[1], sanitized.target[2]);
    }

    this.bumpPoseRevision();
    this.emitPoseChange('pose');
  }

  reset(immediate = false): void {
    this.driveToAnchor('threeQuarter', { immediate });
  }

  setCarPose(
    carWorld: readonly [number, number, number],
    _carYawRad: number,
    roadQuat?: readonly [number, number, number, number],
  ): void {
    const cx = carWorld[0];
    const cy = carWorld[1];
    const cz = carWorld[2];
    if (Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(cz)) {
      this.carWorld.set(cx, cy, cz);
    }
    if (roadQuat) {
      const qx = roadQuat[0];
      const qy = roadQuat[1];
      const qz = roadQuat[2];
      const qw = roadQuat[3];
      if (
        Number.isFinite(qx) &&
        Number.isFinite(qy) &&
        Number.isFinite(qz) &&
        Number.isFinite(qw) &&
        qx * qx + qy * qy + qz * qz + qw * qw > 1e-12
      ) {
        this.roadQuat.set(qx, qy, qz, qw).normalize();
      }
    } else {
      this.roadQuat.identity();
    }
  }

  setMechanicsAnchors(anchors: Partial<CarMechanicsPoints>): void {
    const isFiniteVec3 = (
      v: readonly [number, number, number] | undefined,
    ): v is readonly [number, number, number] =>
      Boolean(v && Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]));

    const prevFrontAxleX = this.mechanicsAnchors.frontAxleX;
    const prevRearAxleX = this.mechanicsAnchors.rearAxleX;

    let frontAxleX = prevFrontAxleX;
    if (typeof anchors.frontAxleX === 'number' && Number.isFinite(anchors.frontAxleX)) {
      frontAxleX = anchors.frontAxleX;
    } else if (isFiniteVec3(anchors.steeringPoint)) {
      frontAxleX = DEFAULT_FRONT_AXLE_X + (anchors.steeringPoint[0] - DEFAULT_STEERING_POINT[0]);
    }

    let rearAxleX = prevRearAxleX;
    if (typeof anchors.rearAxleX === 'number' && Number.isFinite(anchors.rearAxleX)) {
      rearAxleX = anchors.rearAxleX;
    } else if (isFiniteVec3(anchors.diffPoint)) {
      rearAxleX = DEFAULT_REAR_AXLE_X + (anchors.diffPoint[0] - DEFAULT_DIFF_POINT[0]);
    }

    const frontShiftX = frontAxleX - prevFrontAxleX;
    const rearShiftX = rearAxleX - prevRearAxleX;

    const steeringPoint: [number, number, number] = isFiniteVec3(anchors.steeringPoint)
      ? [anchors.steeringPoint[0], anchors.steeringPoint[1], anchors.steeringPoint[2]]
      : [
          this.mechanicsAnchors.steeringPoint[0] + frontShiftX,
          this.mechanicsAnchors.steeringPoint[1],
          this.mechanicsAnchors.steeringPoint[2],
        ];
    const diffPoint: [number, number, number] = isFiniteVec3(anchors.diffPoint)
      ? [anchors.diffPoint[0], anchors.diffPoint[1], anchors.diffPoint[2]]
      : [
          this.mechanicsAnchors.diffPoint[0] + rearShiftX,
          this.mechanicsAnchors.diffPoint[1],
          this.mechanicsAnchors.diffPoint[2],
        ];
    const arbFront: [number, number, number] = isFiniteVec3(anchors.arbFront)
      ? [anchors.arbFront[0], anchors.arbFront[1], anchors.arbFront[2]]
      : [
          this.mechanicsAnchors.arbFront[0] + frontShiftX,
          this.mechanicsAnchors.arbFront[1],
          this.mechanicsAnchors.arbFront[2],
        ];
    const arbRear: [number, number, number] = isFiniteVec3(anchors.arbRear)
      ? [anchors.arbRear[0], anchors.arbRear[1], anchors.arbRear[2]]
      : [
          this.mechanicsAnchors.arbRear[0] + rearShiftX,
          this.mechanicsAnchors.arbRear[1],
          this.mechanicsAnchors.arbRear[2],
        ];
    const frontCartridge: [number, number, number] = isFiniteVec3(anchors.frontCartridge)
      ? [anchors.frontCartridge[0], anchors.frontCartridge[1], anchors.frontCartridge[2]]
      : [
          this.mechanicsAnchors.frontCartridge[0] + frontShiftX,
          this.mechanicsAnchors.frontCartridge[1],
          this.mechanicsAnchors.frontCartridge[2],
        ];
    const rearCartridge: [number, number, number] = isFiniteVec3(anchors.rearCartridge)
      ? [anchors.rearCartridge[0], anchors.rearCartridge[1], anchors.rearCartridge[2]]
      : [
          this.mechanicsAnchors.rearCartridge[0] + rearShiftX,
          this.mechanicsAnchors.rearCartridge[1],
          this.mechanicsAnchors.rearCartridge[2],
        ];

    const vec3Changed = (
      a: readonly [number, number, number],
      b: readonly [number, number, number],
    ): boolean => !Object.is(a[0], b[0]) || !Object.is(a[1], b[1]) || !Object.is(a[2], b[2]);
    const prev = this.mechanicsAnchors;
    const changed =
      !Object.is(prev.frontAxleX, frontAxleX) ||
      !Object.is(prev.rearAxleX, rearAxleX) ||
      vec3Changed(prev.steeringPoint, steeringPoint) ||
      vec3Changed(prev.diffPoint, diffPoint) ||
      vec3Changed(prev.arbFront, arbFront) ||
      vec3Changed(prev.arbRear, arbRear) ||
      vec3Changed(prev.frontCartridge, frontCartridge) ||
      vec3Changed(prev.rearCartridge, rearCartridge);

    this.mechanicsAnchors = {
      steeringPoint,
      diffPoint,
      arbFront,
      arbRear,
      frontAxleX,
      rearAxleX,
      frontCartridge,
      rearCartridge,
    };

    if (changed) {
      this.bumpPoseRevision();
      this.emitPoseChange('anchor');
    }
  }

  setSafeArea(rect: CameraSafeAreaRect): void {
    if (
      !Number.isFinite(rect.left) ||
      !Number.isFinite(rect.top) ||
      !Number.isFinite(rect.width) ||
      !Number.isFinite(rect.height) ||
      rect.width <= 0 ||
      rect.height <= 0
    ) {
      return;
    }
    const left = clamp(rect.left, 0, Math.max(0, this.viewportWidth - 1));
    const top = clamp(rect.top, 0, Math.max(0, this.viewportHeight - 1));
    const width = clamp(rect.width, 1, Math.max(1, this.viewportWidth - left));
    const height = clamp(rect.height, 1, Math.max(1, this.viewportHeight - top));
    this.safeArea = { left, top, width, height };
    this.hasCustomSafeArea = true;
    this.safeAreaInsets = {
      left,
      top,
      right: Math.max(0, this.viewportWidth - (left + width)),
      bottom: Math.max(0, this.viewportHeight - (top + height)),
    };
    this.applyViewOffsets();
    this.applyCameraPose();
    this.bumpPoseRevision();
    this.emitPoseChange('viewport');
  }

  getSafeArea(): CameraSafeAreaRect {
    return { ...this.safeArea };
  }

  setViewportSize(width: number, height: number): void {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return;
    }
    this.viewportWidth = width;
    this.viewportHeight = height;
    if (this.hasCustomSafeArea) {
      const left = clamp(this.safeAreaInsets.left, 0, Math.max(0, this.viewportWidth - 1));
      const top = clamp(this.safeAreaInsets.top, 0, Math.max(0, this.viewportHeight - 1));
      const safeW = clamp(
        this.viewportWidth - left - this.safeAreaInsets.right,
        1,
        Math.max(1, this.viewportWidth - left),
      );
      const safeH = clamp(
        this.viewportHeight - top - this.safeAreaInsets.bottom,
        1,
        Math.max(1, this.viewportHeight - top),
      );
      this.safeArea = { left, top, width: safeW, height: safeH };
    } else {
      this.safeArea = {
        left: 0,
        top: 0,
        width: this.viewportWidth,
        height: this.viewportHeight,
      };
    }
    this.applyViewOffsets();
    this.applyCameraPose();
    this.bumpPoseRevision();
    this.emitPoseChange('viewport');
  }

  setAutoRotate(enabled: boolean): void {
    const next = Boolean(enabled) && !this.reducedMotion;
    if (next !== this.autoRotate) {
      this.autoRotate = next;
      if (this.autoRotate) {
        this.cancelTransition();
      }
      this.bumpPoseRevision();
      this.emitPoseChange('manual');
    }
  }

  setReducedMotion(enabled: boolean): void {
    this.reducedMotion = Boolean(enabled);
    if (!this.reducedMotion) return;
    const hadTransition = this.transition !== null;
    const wasUnsettled = !this.isSettled();
    if (this.transition) {
      const target = this.transition.to;
      this.applyPoseImmediateInternal({
        theta: target.theta,
        phi: target.phi,
        zoom: target.zoom,
        target: [target.target.x, target.target.y, target.target.z],
        projection: target.projection,
      });
    } else if (wasUnsettled) {
      this.applyPoseImmediateInternal({
        theta: this.goalTheta,
        phi: this.goalPhi,
        zoom: this.goalZoom,
        target: [this.goalTarget.x, this.goalTarget.y, this.goalTarget.z],
        projection: this._goalProjection,
      });
    }
    let stoppedAutoRotate = false;
    if (this.autoRotate) {
      this.autoRotate = false;
      this.goalTheta = this.theta;
      stoppedAutoRotate = true;
    }
    this.bumpPoseRevision();
    if (hadTransition || wasUnsettled || stoppedAutoRotate) {
      this.emitPoseChange('settled');
    }
  }

  setDragging(dragging: boolean): void {
    const next = Boolean(dragging);
    if (next === this._dragging) return;
    if (next) {
      this.cancelTransition();
      this.autoRotate = false;
    }
    this._dragging = next;
    this.bumpPoseRevision();
    this.emitPoseChange('drag');
  }

  private cancelTransition(): boolean {
    if (!this.transition) return false;
    this.transition = null;
    this.goalTheta = normalizeAzimuthRad(this.theta);
    this.goalPhi = clamp(this.phi, CAMERA_PHI_MIN, CAMERA_PHI_MAX);
    this.goalZoom = clamp(this.zoom, CAMERA_MIN_ZOOM, CAMERA_MAX_ZOOM);
    this.goalTarget.copy(this.target);
    this.clampTarget(this.goalTarget);
    this._goalProjection = this._projection;
    return true;
  }

  private beginManualControl(): boolean {
    const cancelledTransition = this.cancelTransition();
    let stoppedAutoRotate = false;
    if (this.autoRotate) {
      this.autoRotate = false;
      stoppedAutoRotate = true;
    }
    return cancelledTransition || stoppedAutoRotate;
  }

  orbitBy(dTheta: number, dPhi: number): void {
    if (!Number.isFinite(dTheta) || !Number.isFinite(dPhi)) return;
    this.beginManualControl();
    this.goalTheta = normalizeAzimuthRad(this.goalTheta + dTheta);
    this.goalPhi = clamp(this.goalPhi + dPhi, CAMERA_PHI_MIN, CAMERA_PHI_MAX);
    if (this.reducedMotion) {
      this.theta = this.goalTheta;
      this.phi = this.goalPhi;
      this.applyCameraPose();
    }
    this.bumpPoseRevision();
    this.emitPoseChange('manual');
  }

  zoomBy(scale: number): void {
    if (!Number.isFinite(scale) || scale <= 0) return;
    this.beginManualControl();
    this.goalZoom = clamp(this.goalZoom * scale, CAMERA_MIN_ZOOM, CAMERA_MAX_ZOOM);
    if (this.reducedMotion) {
      this.zoom = this.goalZoom;
      if (this._projection === 'orthographic') {
        this.updateOrthoFrustum();
      }
      this.applyCameraPose();
    }
    this.bumpPoseRevision();
    this.emitPoseChange('manual');
  }

  zoomAt(viewportX: number, viewportY: number, scale: number): void {
    if (
      !Number.isFinite(viewportX) ||
      !Number.isFinite(viewportY) ||
      !Number.isFinite(scale) ||
      scale <= 0
    ) {
      return;
    }
    const cancelled = this.beginManualControl();
    const before = this.goalZoom;
    const after = clamp(before * scale, CAMERA_MIN_ZOOM, CAMERA_MAX_ZOOM);
    if (!Number.isFinite(after) || Math.abs(after - before) < 1e-6) {
      if (cancelled) {
        this.bumpPoseRevision();
        this.emitPoseChange('manual');
      }
      return;
    }

    const commitZoomAt = (): void => {
      if (this.reducedMotion) {
        this.zoom = this.goalZoom;
        this.target.copy(this.goalTarget);
        this.clampTarget(this.target);
        if (this._projection === 'orthographic') {
          this.updateOrthoFrustum();
        }
        this.applyCameraPose();
      }
      this.bumpPoseRevision();
      this.emitPoseChange('manual');
    };

    this.activeCamera.updateMatrixWorld();
    const ratio = after / before;
    const ndcX = (viewportX / Math.max(1, this.viewportWidth)) * 2 - 1;
    const ndcY = 1 - (viewportY / Math.max(1, this.viewportHeight)) * 2;
    if (this._projection === 'orthographic') {
      const isWebGpu = this.activeCamera.coordinateSystem === THREE.WebGPUCoordinateSystem;
      const isReversed = Boolean(this.activeCamera.reversedDepth || this.activeCamera._reversedDepth);
      const nearNdcZ = isReversed ? 1 : isWebGpu ? 0 : -1;
      const farNdcZ = isReversed ? (isWebGpu ? 0 : -1) : 1;
      this.tmpOrigin.set(ndcX, ndcY, nearNdcZ).unproject(this.activeCamera);
      this.tmpCursor.set(ndcX, ndcY, farNdcZ).unproject(this.activeCamera);
    } else {
      this.tmpOrigin.copy(this.activeCamera.position);
      this.tmpCursor.set(ndcX, ndcY, 0.5).unproject(this.activeCamera);
    }
    this.tmpDir.copy(this.tmpCursor).sub(this.tmpOrigin);
    const dirLenSq = this.tmpDir.lengthSq();
    if (!Number.isFinite(dirLenSq) || dirLenSq < 1e-12) {
      this.goalZoom = after;
      commitZoomAt();
      return;
    }
    this.tmpDir.normalize();
    this.activeCamera.getWorldDirection(this.tmpNormal);
    const denom = this.tmpDir.dot(this.tmpNormal);
    if (!Number.isFinite(denom) || Math.abs(denom) < 1e-8) {
      this.goalZoom = after;
      commitZoomAt();
      return;
    }
    const distance =
      this.tmpPivot.copy(this.goalTarget).sub(this.tmpOrigin).dot(this.tmpNormal) / denom;
    if (!Number.isFinite(distance)) {
      this.goalZoom = after;
      commitZoomAt();
      return;
    }
    this.tmpPivot.copy(this.tmpOrigin).addScaledVector(this.tmpDir, distance);
    this.tmpWorldDelta.copy(this.tmpPivot).sub(this.goalTarget);

    this.goalZoom = after;
    if (
      Number.isFinite(this.tmpWorldDelta.x) &&
      Number.isFinite(this.tmpWorldDelta.y) &&
      Number.isFinite(this.tmpWorldDelta.z)
    ) {
      this.goalTarget.addScaledVector(this.tmpWorldDelta, 1 - ratio);
      this.clampTarget(this.goalTarget);
    }
    commitZoomAt();
  }

  panBy(dx: number, dy: number): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    this.beginManualControl();
    this.tmpRight.setFromMatrixColumn(this.activeCamera.matrixWorld, 0);
    this.tmpUp.setFromMatrixColumn(this.activeCamera.matrixWorld, 1);
    const scale = this.goalZoom / Math.max(1, this.safeArea.height);
    this.goalTarget
      .addScaledVector(this.tmpRight, -dx * scale)
      .addScaledVector(this.tmpUp, dy * scale);
    this.clampTarget(this.goalTarget);
    if (this.reducedMotion) {
      this.target.copy(this.goalTarget);
      this.applyCameraPose();
    }
    this.bumpPoseRevision();
    this.emitPoseChange('manual');
  }

  update(dtS: number): void {
    const dt = Number.isFinite(dtS) ? Math.max(0, dtS) : 0;
    const wasSettled = this.isSettled();
    const wasTransitioning = this.transition !== null;

    if (this.transition) {
      const tr = this.transition;
      tr.t = Math.min(1, tr.t + dt / tr.duration);
      const u = tr.t < 0.5 ? 4 * tr.t * tr.t * tr.t : 1 - Math.pow(-2 * tr.t + 2, 3) / 2;
      const dollyArc = 1 + tr.arc * Math.sin(Math.PI * tr.t);

      this.phi = clamp(lerp(tr.from.phi, tr.to.phi, u), CAMERA_PHI_MIN, CAMERA_PHI_MAX);
      this.zoom = clamp(
        Math.exp(lerp(Math.log(tr.from.zoom), Math.log(tr.to.zoom), u)) * dollyArc,
        CAMERA_MIN_ZOOM,
        CAMERA_MAX_ZOOM,
      );
      this.theta = normalizeAzimuthRad(
        tr.from.theta + shortestAngleDeltaRad(tr.from.theta, tr.to.theta) * u,
      );
      this.target.copy(tr.from.target).lerp(tr.to.target, u);
      this.clampTarget(this.target);
      if (tr.t >= 1) {
        this.transition = null;
        this.theta = tr.to.theta;
        this.phi = tr.to.phi;
        this.zoom = tr.to.zoom;
        this.target.copy(tr.to.target);
        this.goalTheta = tr.to.theta;
        this.goalPhi = tr.to.phi;
        this.goalZoom = tr.to.zoom;
        this.goalTarget.copy(tr.to.target);
        this._projection = tr.to.projection;
        this._goalProjection = tr.to.projection;
      }
      this.bumpPoseRevision();
    } else if (!wasSettled) {
      if (this.reducedMotion) {
        this.theta = this.goalTheta;
        this.phi = this.goalPhi;
        this.zoom = this.goalZoom;
        this.target.copy(this.goalTarget);
        this.clampTarget(this.target);
        this._projection = this._goalProjection;
      } else {
        if (this.autoRotate && !this._dragging) {
          this.goalTheta = normalizeAzimuthRad(this.goalTheta + dt * 0.115);
        }
        const speed = 16;
        const k = 1 - Math.exp(-dt * speed);
        this.theta = normalizeAzimuthRad(
          this.theta + shortestAngleDeltaRad(this.theta, this.goalTheta) * k,
        );
        this.phi = clamp(lerp(this.phi, this.goalPhi, k), CAMERA_PHI_MIN, CAMERA_PHI_MAX);
        this.zoom = clamp(
          Math.exp(lerp(Math.log(this.zoom), Math.log(this.goalZoom), k)),
          CAMERA_MIN_ZOOM,
          CAMERA_MAX_ZOOM,
        );
        this.target.lerp(this.goalTarget, k);
        this.clampTarget(this.target);

        if (!this._dragging && !this.autoRotate) {
          if (Math.abs(shortestAngleDeltaRad(this.theta, this.goalTheta)) < CAMERA_SETTLE_ANGLE_EPS) {
            this.theta = this.goalTheta;
          }
          if (Math.abs(this.phi - this.goalPhi) < CAMERA_SETTLE_ANGLE_EPS) {
            this.phi = this.goalPhi;
          }
          const safeZoom = Math.max(1e-6, this.zoom);
          const safeGoalZoom = Math.max(1e-6, this.goalZoom);
          if (Math.abs(Math.log(safeZoom / safeGoalZoom)) < CAMERA_SETTLE_ZOOM_REL_EPS) {
            this.zoom = this.goalZoom;
          }
          if (this.target.distanceToSquared(this.goalTarget) < CAMERA_SETTLE_TARGET_SQ_EPS) {
            this.target.copy(this.goalTarget);
          }
        }
      }
      this.bumpPoseRevision();
    }

    if (this._projection === 'orthographic') {
      this.updateOrthoFrustum();
    }
    this.applyCameraPose();

    const nowSettled = this.isSettled();
    if ((!wasSettled && nowSettled) || (wasTransitioning && this.transition === null)) {
      this.emitPoseChange('settled');
    }
  }

  getSnapshot(): CameraPoseSnapshotV1 {
    const transitioning =
      this.transition !== null || (!this._dragging && !this.isSettled());
    return {
      current: {
        theta: this.theta,
        phi: this.phi,
        zoom: this.zoom,
        target: [this.target.x, this.target.y, this.target.z],
        projection: this._projection,
      },
      goal: {
        theta: this.goalTheta,
        phi: this.goalPhi,
        zoom: this.goalZoom,
        target: [this.goalTarget.x, this.goalTarget.y, this.goalTarget.z],
        projection: this._goalProjection,
      },
      position: [
        this.activeCamera.position.x,
        this.activeCamera.position.y,
        this.activeCamera.position.z,
      ],
      transitioning,
      dragging: this._dragging,
      poseRevision: this.poseRevision,
    };
  }

  dispose(): void {
    if (this.reducedMotionMediaCleanup) {
      this.reducedMotionMediaCleanup();
      this.reducedMotionMediaCleanup = null;
    }
    this.transition = null;
    this._dragging = false;
    this.autoRotate = false;
    this.goalTheta = normalizeAzimuthRad(this.theta);
    this.goalPhi = clamp(this.phi, CAMERA_PHI_MIN, CAMERA_PHI_MAX);
    this.goalZoom = clamp(this.zoom, CAMERA_MIN_ZOOM, CAMERA_MAX_ZOOM);
    this.goalTarget.copy(this.target);
    this._goalProjection = this._projection;
    this.poseListeners.clear();
  }
}

export function createCameraController(
  options: CameraControllerOptions = {},
): CameraController {
  return new CameraController(options);
}
