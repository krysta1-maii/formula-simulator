import type { Vec3Tuple } from './schema';

export type CameraProjectionMode = 'perspective' | 'orthographic';

export type StandardCameraAnchorId =
  | 'threeQuarter'
  | 'front'
  | 'rear'
  | 'side'
  | 'top'
  | 'bottom';

export type MacroCameraAnchorId =
  | 'macroFrontOutboard'
  | 'macroFrontInboard'
  | 'macroSteeringRack'
  | 'macroFrontUnderfloor'
  | 'macroRearOutboard'
  | 'macroRearInboard'
  | 'macroUnderfloorDiffuser'
  | 'macroAeroWings';

export type CameraAnchorId = StandardCameraAnchorId | MacroCameraAnchorId;

export type CameraAnchorAlignmentState = 'idle' | 'transitioning' | 'aligned';

export const CAMERA_PROJECTION_MODES = Object.freeze([
  'perspective',
  'orthographic',
] as const satisfies readonly CameraProjectionMode[]);

export const STANDARD_CAMERA_ANCHOR_IDS = Object.freeze([
  'threeQuarter',
  'front',
  'rear',
  'side',
  'top',
  'bottom',
] as const satisfies readonly StandardCameraAnchorId[]);

export const MACRO_CAMERA_ANCHOR_IDS = Object.freeze([
  'macroFrontOutboard',
  'macroFrontInboard',
  'macroSteeringRack',
  'macroFrontUnderfloor',
  'macroRearOutboard',
  'macroRearInboard',
  'macroUnderfloorDiffuser',
  'macroAeroWings',
] as const satisfies readonly MacroCameraAnchorId[]);

export const CAMERA_ANCHOR_IDS = Object.freeze([
  ...STANDARD_CAMERA_ANCHOR_IDS,
  ...MACRO_CAMERA_ANCHOR_IDS,
] as const satisfies readonly CameraAnchorId[]);

export const CAMERA_ANCHOR_ALIGNMENT_STATES = Object.freeze([
  'idle',
  'transitioning',
  'aligned',
] as const satisfies readonly CameraAnchorAlignmentState[]);

export interface CameraPoseV1 {
  theta: number;
  phi: number;
  zoom: number;
  target: Vec3Tuple;
  projection: CameraProjectionMode;
}

export interface CameraPoseSnapshotV1 {
  current: CameraPoseV1;
  goal: CameraPoseV1;
  position: Vec3Tuple;
  transitioning: boolean;
  dragging: boolean;
  poseRevision: number;
}

export interface CameraAnchorSpecV1 {
  readonly id: CameraAnchorId;
  readonly group: 'standard' | 'macro';
  readonly labelZh: string;
  readonly labelEn: string;
  readonly theta: number;
  readonly phi: number;
  readonly zoom: number;
  readonly fitWidth: number | null;
  readonly target: readonly [number, number, number];
  readonly projection: CameraProjectionMode;
  readonly arc: number;
}

export const CAMERA_POLAR_EPS_RAD = 0.002;

export const CAMERA_BOUNDS = Object.freeze({
  fovDeg: 36,
  nearM: 0.025,
  farM: 60,
  phiMinRad: CAMERA_POLAR_EPS_RAD,
  phiMaxRad: Math.PI - CAMERA_POLAR_EPS_RAD,
  minZoom: 0.35,
  maxZoom: 9.0,
  orthoDistanceM: 12,
  carRefY: 0.55,
  targetMin: Object.freeze([-2.3, -0.15, -1.15] as const),
  targetMax: Object.freeze([2.4, 1.25, 1.15] as const),
} as const);

export const CAMERA_ALIGNMENT_TOLERANCE = Object.freeze({
  angleRad: 1e-4,
  zoomRel: 1e-4,
  targetSqM2: 1e-8,
} as const);

export const CAMERA_ANCHOR_SPECS: Readonly<Record<CameraAnchorId, Readonly<CameraAnchorSpecV1>>> = Object.freeze({
  threeQuarter: Object.freeze({
    id: 'threeQuarter',
    group: 'standard',
    labelZh: '整车 3/4',
    labelEn: '3/4 View',
    theta: 0.62,
    phi: 1.22,
    zoom: 5.79,
    fitWidth: 6.2,
    target: Object.freeze([0, 0.55, 0] as const),
    projection: 'perspective',
    arc: 0.1,
  }),
  front: Object.freeze({
    id: 'front',
    group: 'standard',
    labelZh: '前视',
    labelEn: 'Front',
    theta: 0,
    phi: Math.PI / 2,
    zoom: 2.45,
    fitWidth: 3.1,
    target: Object.freeze([0, 0.55, 0] as const),
    projection: 'orthographic',
    arc: 0.1,
  }),
  rear: Object.freeze({
    id: 'rear',
    group: 'standard',
    labelZh: '后视',
    labelEn: 'Rear',
    theta: Math.PI,
    phi: Math.PI / 2,
    zoom: 2.45,
    fitWidth: 3.1,
    target: Object.freeze([0, 0.55, 0] as const),
    projection: 'orthographic',
    arc: 0.1,
  }),
  side: Object.freeze({
    id: 'side',
    group: 'standard',
    labelZh: '侧视',
    labelEn: 'Side',
    theta: Math.PI / 2,
    phi: Math.PI / 2,
    zoom: 6.0,
    fitWidth: 6.3,
    target: Object.freeze([0, 0.55, 0] as const),
    projection: 'orthographic',
    arc: 0.1,
  }),
  top: Object.freeze({
    id: 'top',
    group: 'standard',
    labelZh: '俯视',
    labelEn: 'Top',
    theta: Math.PI / 2,
    phi: CAMERA_POLAR_EPS_RAD,
    zoom: 6.0,
    fitWidth: 6.3,
    target: Object.freeze([0, 0.55, 0] as const),
    projection: 'orthographic',
    arc: 0.1,
  }),
  bottom: Object.freeze({
    id: 'bottom',
    group: 'standard',
    labelZh: '底视',
    labelEn: 'Bottom',
    theta: Math.PI / 2,
    phi: Math.PI - CAMERA_POLAR_EPS_RAD,
    zoom: 6.0,
    fitWidth: 6.3,
    target: Object.freeze([0, 0.55, 0] as const),
    projection: 'orthographic',
    arc: 0.1,
  }),
  macroFrontOutboard: Object.freeze({
    id: 'macroFrontOutboard',
    group: 'macro',
    labelZh: '前外悬与立柱卡钳',
    labelEn: 'Front Outboard & Caliper',
    theta: 0.78,
    phi: 1.18,
    zoom: 1.35,
    fitWidth: null,
    target: Object.freeze([1.7, 0.34, 0.55] as const),
    projection: 'perspective',
    arc: 0.22,
  }),
  macroFrontInboard: Object.freeze({
    id: 'macroFrontInboard',
    group: 'macro',
    labelZh: '前内悬弹减舱',
    labelEn: 'Front Inboard Cartridge',
    theta: 0.34,
    phi: 0.68,
    zoom: 1.45,
    fitWidth: null,
    target: Object.freeze([1.35, 0.4, 0] as const),
    projection: 'perspective',
    arc: 0.22,
  }),
  macroSteeringRack: Object.freeze({
    id: 'macroSteeringRack',
    group: 'macro',
    labelZh: '转向齿条与横拉杆',
    labelEn: 'Steering Rack & Tie Rod',
    theta: 0.55,
    phi: 0.72,
    zoom: 1.55,
    fitWidth: null,
    target: Object.freeze([1.58, 0.34, 0] as const),
    projection: 'perspective',
    arc: 0.22,
  }),
  macroFrontUnderfloor: Object.freeze({
    id: 'macroFrontUnderfloor',
    group: 'macro',
    labelZh: '前下悬与分流器（仰视）',
    labelEn: 'Front Underfloor & Bib (Upward)',
    theta: 0.68,
    phi: 2.22,
    zoom: 1.75,
    fitWidth: null,
    target: Object.freeze([1.55, 0.2, 0.2] as const),
    projection: 'perspective',
    arc: 0.22,
  }),
  macroRearOutboard: Object.freeze({
    id: 'macroRearOutboard',
    group: 'macro',
    labelZh: '后外悬与传动半轴',
    labelEn: 'Rear Outboard & Driveshaft',
    theta: 2.38,
    phi: 1.05,
    zoom: 1.45,
    fitWidth: null,
    target: Object.freeze([-1.65, 0.3, 0.45] as const),
    projection: 'perspective',
    arc: 0.22,
  }),
  macroRearInboard: Object.freeze({
    id: 'macroRearInboard',
    group: 'macro',
    labelZh: '后内悬变速箱弹减舱',
    labelEn: 'Rear Gearbox Cartridge',
    theta: 2.55,
    phi: 0.54,
    zoom: 1.45,
    fitWidth: null,
    target: Object.freeze([-1.34, 0.28, 0] as const),
    projection: 'perspective',
    arc: 0.22,
  }),
  macroUnderfloorDiffuser: Object.freeze({
    id: 'macroUnderfloorDiffuser',
    group: 'macro',
    labelZh: '文丘里底板与扩散器（仰视）',
    labelEn: 'Venturi Floor & Diffuser (Upward)',
    theta: 2.48,
    phi: 2.28,
    zoom: 2.6,
    fitWidth: null,
    target: Object.freeze([-0.75, 0.14, 0] as const),
    projection: 'perspective',
    arc: 0.22,
  }),
  macroAeroWings: Object.freeze({
    id: 'macroAeroWings',
    group: 'macro',
    labelZh: '前后翼气动总成',
    labelEn: 'Aero Wings & CoP',
    theta: 0.88,
    phi: 1.15,
    zoom: 4.4,
    fitWidth: 4.8,
    target: Object.freeze([0.15, 0.52, 0] as const),
    projection: 'perspective',
    arc: 0.16,
  }),
});

const CAMERA_ANCHOR_ID_SET: ReadonlySet<string> = new Set(CAMERA_ANCHOR_IDS);

export function isCameraAnchorId(value: unknown): value is CameraAnchorId {
  return typeof value === 'string' && CAMERA_ANCHOR_ID_SET.has(value);
}

export function normalizeAzimuthRad(theta: number): number {
  const twoPi = Math.PI * 2;
  let wrapped = ((theta + Math.PI) % twoPi + twoPi) % twoPi - Math.PI;
  if (wrapped <= -Math.PI) wrapped += twoPi;
  return wrapped === 0 ? 0 : wrapped;
}

export function shortestAngleDeltaRad(from: number, to: number): number {
  const twoPi = Math.PI * 2;
  return (((to - from + Math.PI) % twoPi) + twoPi) % twoPi - Math.PI;
}

export function createDefaultCameraPose(): CameraPoseV1 {
  const spec = CAMERA_ANCHOR_SPECS.threeQuarter;
  return {
    theta: spec.theta,
    phi: spec.phi,
    zoom: spec.zoom,
    target: [spec.target[0], spec.target[1], spec.target[2]],
    projection: spec.projection,
  };
}

export function createDefaultCameraPoseSnapshot(): CameraPoseSnapshotV1 {
  const pose = createDefaultCameraPose();
  const dist = pose.zoom / (2 * Math.tan((CAMERA_BOUNDS.fovDeg * Math.PI) / 180 / 2));
  const sinPhi = Math.sin(pose.phi);
  return {
    current: pose,
    goal: {
      theta: pose.theta,
      phi: pose.phi,
      zoom: pose.zoom,
      target: [pose.target[0], pose.target[1], pose.target[2]],
      projection: pose.projection,
    },
    position: [
      pose.target[0] + dist * sinPhi * Math.cos(pose.theta),
      pose.target[1] + dist * Math.cos(pose.phi),
      pose.target[2] + dist * sinPhi * Math.sin(pose.theta),
    ],
    transitioning: false,
    dragging: false,
    poseRevision: 0,
  };
}

function isFiniteCameraPose(pose: Readonly<CameraPoseV1>): boolean {
  return Number.isFinite(pose.theta)
    && Number.isFinite(pose.phi)
    && Number.isFinite(pose.zoom)
    && pose.zoom > 0
    && Number.isFinite(pose.target[0])
    && Number.isFinite(pose.target[1])
    && Number.isFinite(pose.target[2]);
}

function cameraPoseMatches(
  pose: Readonly<CameraPoseV1>,
  anchor: Readonly<CameraPoseV1>,
): boolean {
  if (pose.projection !== anchor.projection) return false;
  if (!isFiniteCameraPose(pose) || !isFiniteCameraPose(anchor)) return false;
  if (!(Math.abs(shortestAngleDeltaRad(pose.theta, anchor.theta)) < CAMERA_ALIGNMENT_TOLERANCE.angleRad)) {
    return false;
  }
  if (!(Math.abs(pose.phi - anchor.phi) < CAMERA_ALIGNMENT_TOLERANCE.angleRad)) {
    return false;
  }
  const safeZoom = Math.max(1e-6, pose.zoom);
  const safeAnchorZoom = Math.max(1e-6, anchor.zoom);
  if (!(Math.abs(Math.log(safeZoom / safeAnchorZoom)) < CAMERA_ALIGNMENT_TOLERANCE.zoomRel)) {
    return false;
  }
  const dx = pose.target[0] - anchor.target[0];
  const dy = pose.target[1] - anchor.target[1];
  const dz = pose.target[2] - anchor.target[2];
  return dx * dx + dy * dy + dz * dz < CAMERA_ALIGNMENT_TOLERANCE.targetSqM2;
}

export function evaluateCameraAnchorAlignment(
  snapshot: Readonly<CameraPoseSnapshotV1>,
  anchorPose: Readonly<CameraPoseV1>,
): CameraAnchorAlignmentState {
  if (snapshot.dragging) return 'idle';
  if (!cameraPoseMatches(snapshot.goal, anchorPose)) return 'idle';
  if (!snapshot.transitioning && cameraPoseMatches(snapshot.current, anchorPose)) {
    return 'aligned';
  }
  return 'transitioning';
}
