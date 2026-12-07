import * as THREE from 'three/webgpu';
import type { CameraMode, Venue } from '@fs01/protocol';
import type {
  CameraControllerHandle,
  CameraPresetName,
  CameraProjection,
  CameraSafeAreaRect,
  CameraStateSnapshot,
  CarMechanicsPoints,
} from './types';

export const CAMERA_FOV = 36;
export const CAMERA_MIN_ZOOM = 0.9;
export const CAMERA_MAX_ZOOM = 14;
export const CAMERA_PHI_MIN = 0.002;
export const CAMERA_PHI_MAX = Math.PI / 2;
export const CAMERA_ORTHO_DISTANCE = 12;
export const CAMERA_CAR_REF_Y = 0.55;

/** Angular convergence tolerance (rad) for demand-driven camera idle settling (~0.0057°). */
export const CAMERA_SETTLE_ANGLE_EPS = 1e-4;
/** Relative logarithmic zoom tolerance for demand-driven camera idle settling (~0.01%). */
export const CAMERA_SETTLE_ZOOM_REL_EPS = 1e-4;
/** Squared world-space target tolerance (m²) for demand-driven camera idle settling (0.1 mm). */
export const CAMERA_SETTLE_TARGET_SQ_EPS = 1e-8;

interface CameraPresetDef {
  readonly theta: number;
  readonly phi: number;
  readonly zoom: number;
  readonly fitWidth?: number;
  readonly target: readonly [number, number, number];
  readonly projection?: CameraProjection;
  readonly arc?: number;
}

export const CAMERA_PRESETS: Readonly<Record<CameraPresetName, CameraPresetDef>> = {
  threeQuarter: { theta: 0.62, phi: 1.22, zoom: 5.79, fitWidth: 6.2, target: [0, 0.55, 0], projection: 'perspective' },
  side: { theta: Math.PI / 2, phi: Math.PI / 2, zoom: 6.0, fitWidth: 6.3, target: [0, 0.55, 0], projection: 'orthographic' },
  front: { theta: 0, phi: Math.PI / 2, zoom: 2.45, fitWidth: 3.1, target: [0, 0.55, 0], projection: 'orthographic' },
  rear: { theta: Math.PI, phi: Math.PI / 2, zoom: 2.45, fitWidth: 3.1, target: [0, 0.55, 0], projection: 'orthographic' },
  top: { theta: Math.PI / 2, phi: 0.002, zoom: 6.0, fitWidth: 6.3, target: [0, 0.55, 0], projection: 'orthographic' },
  portrait: { theta: 0.26, phi: 1.18, zoom: 8.05, fitWidth: 5.0, target: [0, 0.55, 0], projection: 'perspective' },
  inspectSteering: { theta: 0.55, phi: 0.72, zoom: 1.65, target: [1.58, 0.34, 0], arc: 0.22 },
  inspectDrivetrain: { theta: 2.40, phi: 0.70, zoom: 1.65, target: [-1.56, 0.28, 0], arc: 0.22 },
  inspectArb: { theta: 0.32, phi: 0.68, zoom: 1.55, target: [1.44, 0.40, 0], arc: 0.22 },
  inspectArbRear: { theta: 2.55, phi: 0.52, zoom: 1.55, target: [-1.34, 0.27, 0], arc: 0.22 },
};

const TARGET_MIN = new THREE.Vector3(-4.2, -0.6, -3.6);
const TARGET_MAX = new THREE.Vector3(4.2, 2.6, 3.6);

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function shortestAngle(from: number, to: number): number {
  const twoPi = Math.PI * 2;
  return (((to - from + Math.PI) % twoPi) + twoPi) % twoPi - Math.PI;
}

interface CameraTransition {
  readonly carRelative: boolean;
  readonly from: {
    theta: number;
    phi: number;
    zoom: number;
    target: any;
    localTheta: number;
    localOffset: any;
  };
  readonly to: {
    theta: number;
    phi: number;
    zoom: number;
    target: any;
    localTheta: number;
    localOffset: any;
  };
  t: number;
  readonly duration: number;
  readonly arc: number;
}

export interface CameraControllerOptions {
  readonly width?: number;
  readonly height?: number;
  readonly reducedMotion?: boolean;
  readonly onChange?: (reason: string) => void;
}

export class CameraController implements CameraControllerHandle {
  private readonly cameraPersp: any;
  private readonly cameraOrtho: any;
  private activeCamera: any;

  private _mode: CameraMode = 'preset';
  private _preset: CameraPresetName | null = 'threeQuarter';
  private _projection: CameraProjection = 'perspective';

  private theta = CAMERA_PRESETS.threeQuarter.theta;
  private phi = CAMERA_PRESETS.threeQuarter.phi;
  private zoom = CAMERA_PRESETS.threeQuarter.zoom;
  private readonly target = new THREE.Vector3(0, CAMERA_CAR_REF_Y, 0);

  private goalTheta = CAMERA_PRESETS.threeQuarter.theta;
  private goalPhi = CAMERA_PRESETS.threeQuarter.phi;
  private goalZoom = CAMERA_PRESETS.threeQuarter.zoom;
  private readonly goalTarget = new THREE.Vector3(0, CAMERA_CAR_REF_Y, 0);

  private readonly carWorld = new THREE.Vector3(0, CAMERA_CAR_REF_Y, 0);
  private readonly roadQuat = new THREE.Quaternion();

  private readonly followOffset = new THREE.Vector3();
  private readonly followGoalOffset = new THREE.Vector3();
  private localTheta = CAMERA_PRESETS.threeQuarter.theta;
  private readonly localOffset = new THREE.Vector3();
  private readonly goalLocalOffset = new THREE.Vector3();

  private headingLocked = false;
  private userMoved = false;
  private autoRotate = false;
  private _dragging = false;
  private reducedMotion: boolean;
  private transition: CameraTransition | null = null;
  private poseRevision = 0;

  private viewportWidth: number;
  private viewportHeight: number;
  private safeArea: CameraSafeAreaRect;
  private hasCustomSafeArea = false;
  private safeAreaInsets = { left: 0, top: 0, right: 0, bottom: 0 };

  private mechanicsAnchors: CarMechanicsPoints = {
    steeringPoint: [1.58, 0.34, 0],
    diffPoint: [-1.64, 0.28, 0],
    arbFront: [1.515, 0.40, 0],
    arbRear: [-1.275, 0.27, 0],
  };

  private readonly onChange: ((reason: string) => void) | undefined;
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
    this.reducedMotion = Boolean(options.reducedMotion);
    this.onChange = options.onChange;

    const aspect = this.viewportWidth / this.viewportHeight;
    this.cameraPersp = new THREE.PerspectiveCamera(CAMERA_FOV, aspect, 0.1, 120);
    this.cameraOrtho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 120);
    // Keep a single stable camera object reference across perspective/ortho switches so
    // PostProcessing/PassNode/GTAONode never tear down and rebuild render targets.
    this.activeCamera = new THREE.PerspectiveCamera(CAMERA_FOV, aspect, 0.1, 120);
    // Delegate updateProjectionMatrix() (invoked by WebGPURenderer when syncing
    // camera.coordinateSystem / reversedDepth) to the active projection frustum builder.
    this.activeCamera.updateProjectionMatrix = () => {
      if (this._projection === 'orthographic') {
        this.updateOrthoFrustum();
      } else {
        this.updatePerspectiveFrustum();
      }
    };
    this.syncActiveCameraProjection();

    this.setPreset('threeQuarter', { immediate: true });
  }

  get camera(): any {
    return this.activeCamera;
  }

  get mode(): CameraMode {
    return this._mode;
  }

  get preset(): CameraPresetName | null {
    return this._preset;
  }

  get projection(): CameraProjection {
    return this._projection;
  }

  get dragging(): boolean {
    return this._dragging;
  }

  private notify(reason: string): void {
    this.onChange?.(reason);
  }

  private cameraAspect(): number {
    return Math.max(0.2, this.safeArea.width / Math.max(1, this.safeArea.height));
  }

  private presetZoom(preset: CameraPresetDef): number {
    const aspect = this.cameraAspect();
    return preset.fitWidth ? Math.max(preset.zoom, preset.fitWidth / aspect) : preset.zoom;
  }

  private perspectiveDistance(zoom = this.zoom): number {
    return zoom / (2 * Math.tan((CAMERA_FOV * Math.PI) / 180 / 2));
  }

  private cameraDistance(zoom = this.zoom): number {
    const persp = this.perspectiveDistance(zoom);
    return this._projection === 'orthographic'
      ? Math.max(persp, CAMERA_ORTHO_DISTANCE)
      : persp;
  }

  private clampTarget(target: any): void {
    target.x = clamp(target.x, TARGET_MIN.x, TARGET_MAX.x);
    target.y = clamp(target.y, TARGET_MIN.y, TARGET_MAX.y);
    target.z = clamp(target.z, TARGET_MIN.z, TARGET_MAX.z);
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
    this.cameraOrtho.near = 0.1;
    this.cameraOrtho.far = 120;
    this.cameraOrtho.updateProjectionMatrix();
    if (this._projection === 'orthographic') {
      this.syncActiveCameraProjection();
    }
  }

  private updatePerspectiveFrustum(): void {
    this.syncCoordinateSystemToBackingCameras();
    this.cameraPersp.aspect = this.cameraAspect();
    this.cameraPersp.near = 0.1;
    this.cameraPersp.far = 120;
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
    if (!Number.isFinite(this.theta)) this.theta = CAMERA_PRESETS.threeQuarter.theta;
    if (!Number.isFinite(this.phi)) this.phi = CAMERA_PRESETS.threeQuarter.phi;
    if (!Number.isFinite(this.zoom) || this.zoom <= 0) this.zoom = CAMERA_PRESETS.threeQuarter.zoom;
    if (
      !Number.isFinite(this.target.x) ||
      !Number.isFinite(this.target.y) ||
      !Number.isFinite(this.target.z)
    ) {
      this.target.set(0, CAMERA_CAR_REF_Y, 0);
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

  private resolvePresetTarget(name: CameraPresetName, preset: CameraPresetDef): [number, number, number] {
    const base = preset.target;
    let tx = base[0];
    if (name === 'inspectSteering') {
      tx = this.mechanicsAnchors.steeringPoint[0];
    } else if (name === 'inspectDrivetrain') {
      tx = this.mechanicsAnchors.diffPoint[0] + 0.08;
    } else if (name === 'inspectArb') {
      tx = this.mechanicsAnchors.arbFront[0] - 0.075;
    } else if (name === 'inspectArbRear') {
      tx = this.mechanicsAnchors.arbRear[0] - 0.065;
    }
    return [tx, base[1], base[2]];
  }

  private bumpPoseRevision(): void {
    this.poseRevision += 1;
  }

  getPoseRevision(): number {
    return this.poseRevision;
  }

  /**
   * Returns `true` when the camera has no active pointer drag, preset transition, auto-rotate,
   * or residual damping error beyond sub-pixel tolerances — allowing upper layers to hibernate
   * GPU submissions while paused and wake with zero latency on interaction.
   */
  isSettled(): boolean {
    if (this._dragging) return false;
    if (this.transition !== null) return false;
    if (this.autoRotate && !this.reducedMotion) return false;
    if (Math.abs(shortestAngle(this.theta, this.goalTheta)) >= CAMERA_SETTLE_ANGLE_EPS) {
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

  setProjection(projection: CameraProjection, opts: { silent?: boolean } = {}): void {
    const changed = this._projection !== projection;
    this._projection = projection;
    if (projection === 'orthographic') {
      this.updateOrthoFrustum();
    } else {
      this.updatePerspectiveFrustum();
    }
    this.applyCameraPose();
    if (changed) {
      this.bumpPoseRevision();
      if (!opts.silent) {
        this.notify('projection');
      }
    }
  }

  setMode(_mode: CameraMode, _opts: { immediate?: boolean } = {}): void {
    // v0.9.0 M2: chase / orbit-follow camera modes removed; single in-place rig uses preset/manual orbit.
    this._mode = 'preset';
    this.headingLocked = false;
    this.followOffset.set(0, 0, 0);
    this.followGoalOffset.set(0, 0, 0);
    this.clampTarget(this.target);
    this.clampTarget(this.goalTarget);
    this.applyCameraPose();
    this.bumpPoseRevision();
    this.notify('mode');
  }

  setPreset(name: CameraPresetName, opts: { immediate?: boolean } = {}): void {
    const preset = CAMERA_PRESETS[name];
    if (!preset) return;
    const immediate = Boolean(opts.immediate);

    this._mode = 'preset';
    if (preset.projection && preset.projection !== this._projection) {
      this.setProjection(preset.projection, { silent: true });
    } else if (!preset.projection && this._projection !== 'perspective') {
      this.setProjection('perspective', { silent: true });
    }

    const resolvedTarget = this.resolvePresetTarget(name, preset);
    const toZoom = this.presetZoom(preset);
    this._preset = name;
    this.userMoved = false;
    this.headingLocked = false;

    const toLocalOffset = new THREE.Vector3(
      resolvedTarget[0],
      resolvedTarget[1] - CAMERA_CAR_REF_Y,
      resolvedTarget[2],
    );
    const toTarget = new THREE.Vector3(resolvedTarget[0], resolvedTarget[1], resolvedTarget[2]);
    this.localTheta = preset.theta;
    this.localOffset.copy(toLocalOffset);
    this.goalLocalOffset.copy(toLocalOffset);

    if (immediate || this.reducedMotion) {
      this.transition = null;
      this.theta = preset.theta;
      this.goalTheta = preset.theta;
      this.phi = preset.phi;
      this.goalPhi = preset.phi;
      this.zoom = toZoom;
      this.goalZoom = toZoom;
      this.target.copy(toTarget);
      this.goalTarget.copy(toTarget);
      if (this._projection === 'orthographic') this.updateOrthoFrustum();
      this.applyCameraPose();
    } else {
      this.transition = {
        carRelative: false,
        from: {
          theta: this.theta,
          phi: this.phi,
          zoom: this.zoom,
          target: this.target.clone(),
          localTheta: this.localTheta,
          localOffset: this.localOffset.clone(),
        },
        to: {
          theta: preset.theta,
          phi: preset.phi,
          zoom: toZoom,
          target: toTarget,
          localTheta: preset.theta,
          localOffset: toLocalOffset,
        },
        t: 0,
        duration: 0.78,
        arc: preset.arc ?? 0.1,
      };
    }

    this.bumpPoseRevision();
    this.notify('preset');
  }

  reset(immediate = false): void {
    const isPortrait = this.viewportWidth <= 980 && this.viewportHeight > this.viewportWidth;
    this.setPreset(isPortrait ? 'portrait' : 'threeQuarter', { immediate });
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
    const isFiniteVec3 = (v: readonly [number, number, number] | undefined): v is readonly [number, number, number] =>
      Boolean(v && Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]));
    this.mechanicsAnchors = {
      steeringPoint: isFiniteVec3(anchors.steeringPoint)
        ? anchors.steeringPoint
        : this.mechanicsAnchors.steeringPoint,
      diffPoint: isFiniteVec3(anchors.diffPoint)
        ? anchors.diffPoint
        : this.mechanicsAnchors.diffPoint,
      arbFront: isFiniteVec3(anchors.arbFront)
        ? anchors.arbFront
        : this.mechanicsAnchors.arbFront,
      arbRear: isFiniteVec3(anchors.arbRear)
        ? anchors.arbRear
        : this.mechanicsAnchors.arbRear,
    };
  }

  setVenue(_venue: Venue): void {
    // v0.9.0 M2 compatibility shim: always remain on the single rolling-drum / 7-post rig.
    this.headingLocked = false;
    this.carWorld.set(0, CAMERA_CAR_REF_Y, 0);
  }

  setSafeArea(rect: CameraSafeAreaRect): void {
    if (
      !Number.isFinite(rect.left) ||
      !Number.isFinite(rect.top) ||
      !Number.isFinite(rect.width) ||
      !Number.isFinite(rect.height)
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
    if (this._preset && !this.userMoved && !this.transition) {
      const def = CAMERA_PRESETS[this._preset];
      this.zoom = this.presetZoom(def);
      this.goalZoom = this.zoom;
      if (this._projection === 'orthographic') this.updateOrthoFrustum();
    }
    this.applyCameraPose();
    this.bumpPoseRevision();
  }

  getSafeArea(): CameraSafeAreaRect {
    return { ...this.safeArea };
  }

  setViewportSize(width: number, height: number): void {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return;
    }
    this.viewportWidth = Math.max(1, width);
    this.viewportHeight = Math.max(1, height);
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
    if (this._preset && !this.userMoved && !this.transition) {
      const def = CAMERA_PRESETS[this._preset];
      this.zoom = this.presetZoom(def);
      this.goalZoom = this.zoom;
      if (this._projection === 'orthographic') this.updateOrthoFrustum();
    }
    this.applyCameraPose();
    this.bumpPoseRevision();
  }

  setAutoRotate(enabled: boolean): void {
    const next = Boolean(enabled) && !this.reducedMotion;
    if (next !== this.autoRotate) {
      this.bumpPoseRevision();
    }
    this.autoRotate = next;
    if (this.autoRotate && this._preset) {
      this._preset = null;
      this.notify('orbit');
    }
  }

  setReducedMotion(enabled: boolean): void {
    this.reducedMotion = Boolean(enabled);
    if (!this.reducedMotion) return;
    this.cancelTransition();
    if (this.autoRotate) {
      this.autoRotate = false;
      this.goalTheta = this.theta;
    }
    this.bumpPoseRevision();
  }

  /**
   * Marks an active pointer drag gesture. While dragging, chase auto-recentering
   * and auto-rotate are paused so user orbit/pan gestures are never fought.
   */
  setDragging(dragging: boolean): void {
    const next = Boolean(dragging);
    if (next !== this._dragging) {
      this._dragging = next;
      this.bumpPoseRevision();
    }
  }

  private cancelTransition(): void {
    if (!this.transition) return;
    this.transition = null;
    this.goalTheta = this.theta;
    this.goalPhi = this.phi;
    this.goalZoom = this.zoom;
    this.goalTarget.copy(this.target);
  }

  private markManual(): void {
    this.cancelTransition();
    let changed = false;
    if (this._preset) {
      this._preset = null;
      changed = true;
    }
    if (this.autoRotate) {
      this.autoRotate = false;
      changed = true;
    }
    this.userMoved = true;
    if (changed) this.notify('manual');
  }

  orbitBy(dTheta: number, dPhi: number): void {
    if (!Number.isFinite(dTheta) || !Number.isFinite(dPhi)) return;
    this.markManual();
    this.goalTheta += dTheta;
    this.goalPhi = clamp(this.goalPhi + dPhi, CAMERA_PHI_MIN, CAMERA_PHI_MAX);
    this.bumpPoseRevision();
  }

  zoomBy(scale: number): void {
    if (!Number.isFinite(scale) || scale <= 0) return;
    this.markManual();
    this.goalZoom = clamp(this.goalZoom * scale, CAMERA_MIN_ZOOM, CAMERA_MAX_ZOOM);
    this.bumpPoseRevision();
  }

  /**
   * Cursor-anchored zoom: keeps the world point under (viewportX, viewportY)
   * pinned on screen as zoom changes, matching legacy zoomCameraAt() behavior.
   */
  zoomAt(viewportX: number, viewportY: number, scale: number): void {
    if (
      !Number.isFinite(viewportX) ||
      !Number.isFinite(viewportY) ||
      !Number.isFinite(scale) ||
      scale <= 0
    ) {
      return;
    }
    this.markManual();
    const before = this.goalZoom;
    const after = clamp(before * scale, CAMERA_MIN_ZOOM, CAMERA_MAX_ZOOM);
    if (!Number.isFinite(after) || Math.abs(after - before) < 1e-6) return;

    this.activeCamera.updateMatrixWorld();
    const ratio = after / before;
    const ndcX = (viewportX / Math.max(1, this.viewportWidth)) * 2 - 1;
    const ndcY = 1 - (viewportY / Math.max(1, this.viewportHeight)) * 2;
    if (this._projection === 'orthographic') {
      this.tmpOrigin.set(ndcX, ndcY, -1).unproject(this.activeCamera);
    } else {
      this.tmpOrigin.copy(this.activeCamera.position);
    }
    this.tmpCursor.set(ndcX, ndcY, 0.5).unproject(this.activeCamera);
    this.tmpDir.copy(this.tmpCursor).sub(this.tmpOrigin);
    if (this.tmpDir.lengthSq() < 1e-12) {
      this.goalZoom = after;
      this.bumpPoseRevision();
      return;
    }
    this.tmpDir.normalize();
    this.activeCamera.getWorldDirection(this.tmpNormal);
    const denom = this.tmpDir.dot(this.tmpNormal);
    if (!Number.isFinite(denom) || Math.abs(denom) < 1e-8) {
      this.goalZoom = after;
      this.bumpPoseRevision();
      return;
    }
    const distance =
      this.tmpPivot.copy(this.goalTarget).sub(this.tmpOrigin).dot(this.tmpNormal) / denom;
    if (!Number.isFinite(distance)) {
      this.goalZoom = after;
      this.bumpPoseRevision();
      return;
    }
    this.tmpPivot.copy(this.tmpOrigin).addScaledVector(this.tmpDir, distance);
    this.tmpWorldDelta.copy(this.tmpPivot).sub(this.goalTarget);

    this.goalZoom = after;
    this.goalTarget.addScaledVector(this.tmpWorldDelta, 1 - ratio);
    this.clampTarget(this.goalTarget);
    this.bumpPoseRevision();
  }

  panBy(dx: number, dy: number): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    this.markManual();
    this.tmpRight.setFromMatrixColumn(this.activeCamera.matrixWorld, 0);
    this.tmpUp.setFromMatrixColumn(this.activeCamera.matrixWorld, 1);
    const scale = this.goalZoom / Math.max(1, this.safeArea.height);
    this.goalTarget
      .addScaledVector(this.tmpRight, -dx * scale)
      .addScaledVector(this.tmpUp, dy * scale);
    this.clampTarget(this.goalTarget);
    this.bumpPoseRevision();
  }

  update(dtS: number, _simAdvanceS = 0): void {
    const dt = Number.isFinite(dtS) ? Math.max(0, dtS) : 0;
    const wasSettled = this.isSettled();

    if (this.transition) {
      const tr = this.transition;
      tr.t = Math.min(1, tr.t + dt / tr.duration);
      const u = tr.t < 0.5 ? 4 * tr.t * tr.t * tr.t : 1 - Math.pow(-2 * tr.t + 2, 3) / 2;
      const dollyArc = 1 + tr.arc * Math.sin(Math.PI * tr.t);

      this.phi = lerp(tr.from.phi, tr.to.phi, u);
      this.zoom = Math.exp(lerp(Math.log(tr.from.zoom), Math.log(tr.to.zoom), u)) * dollyArc;
      this.theta = tr.from.theta + shortestAngle(tr.from.theta, tr.to.theta) * u;
      this.target.copy(tr.from.target).lerp(tr.to.target, u);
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
      }
      this.bumpPoseRevision();
    } else if (!wasSettled) {
      this.headingLocked = false;
      if (this.autoRotate && !this.reducedMotion && !this._dragging) {
        this.goalTheta += dt * 0.115;
      }
      const speed = this.userMoved || this._dragging ? 16 : 7;
      const k = 1 - Math.exp(-dt * speed);
      this.theta = this.theta + shortestAngle(this.theta, this.goalTheta) * k;
      this.phi = lerp(this.phi, this.goalPhi, k);
      this.zoom = Math.exp(lerp(Math.log(this.zoom), Math.log(this.goalZoom), k));
      this.target.lerp(this.goalTarget, k);

      if (!this._dragging && !(this.autoRotate && !this.reducedMotion)) {
        if (Math.abs(shortestAngle(this.theta, this.goalTheta)) < CAMERA_SETTLE_ANGLE_EPS) {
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
      this.bumpPoseRevision();
    } else {
      this.headingLocked = false;
    }

    if (this._projection === 'orthographic') {
      this.updateOrthoFrustum();
    }
    this.applyCameraPose();
  }

  getSnapshot(): CameraStateSnapshot {
    return {
      mode: this._mode,
      preset: this._preset,
      projection: this._projection,
      theta: this.theta,
      phi: this.phi,
      zoom: this.zoom,
      target: [this.target.x, this.target.y, this.target.z],
      position: [
        this.activeCamera.position.x,
        this.activeCamera.position.y,
        this.activeCamera.position.z,
      ],
      userMoved: this.userMoved,
      headingLocked: this.headingLocked,
      dragging: this._dragging,
    };
  }

  dispose(): void {
    this.transition = null;
    this._dragging = false;
    this.autoRotate = false;
    this.goalTheta = this.theta;
    this.goalPhi = this.phi;
    this.goalZoom = this.zoom;
    this.goalTarget.copy(this.target);
  }
}

export function createCameraController(
  options: CameraControllerOptions = {},
): CameraController {
  return new CameraController(options);
}
