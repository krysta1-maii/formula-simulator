import * as THREE from 'three/webgpu';
import {
  CORE_FRAME_OFFSETS,
  DEFAULT_GRAPHICS_SETTINGS,
  GRAPHICS_SETTINGS_PRESETS,
  createDefaultViewportObserverState,
  createTrackGeometrySnapshot,
  resolveGraphicsSettings,
  type FpsCapMode,
  type FrameView,
  type GraphicsSettingsV1,
  type QualityPreset,
  type RenderBackend,
  type RigConfigV3,
  type ShadowResolution,
  type SpecV3,
  type SubsystemId,
  type TrackGeometrySnapshot,
  type TrackSetupRenderSnapshot,
  type Venue,
  type ViewportObserverState,
  type ViewV3,
} from '@fs01/protocol';
import { loadR2Assets } from './assets';
import { CAMERA_CAR_REF_Y, createCameraController, CameraController } from './camera';
import {
  FrameCanonicalizer,
  extractFrontSteerRadFromFrame,
  type CanonicalFrameSlot,
  type CanonicalizedFrameMeta,
} from './canonicalize';
import { countVisibleDrawCalls, createCar, type CarAssembly } from './car';
import { createStudioEnvironmentHook } from './environment';
import { createFxController } from './fx/index';
import { createLifecycleTracker, LifecycleTracker } from './lifecycle';
import { createPbrMaterialLibrary, type ExtendedPbrMaterialLibrary } from './materials';
import { AnalyticSubsystemPicker, type PickingStats, type SubsystemObb } from './picking';
import {
  computeClampedRenderResolution,
  createPostProcessingPipeline,
  createSceneBackgroundNode,
  installOrthoBackgroundHook,
  type ClampedRenderResolution,
  type SceneBackdropHandle,
} from './postprocessing';
import {
  sceneProbe,
  suspensionPackagingProbe,
  type PackagingProbeOptions,
  type SceneProbeOptions,
} from './probes';
import { createVenue, type VenueHandle } from './venue';
import type {
  CaptureFrameOptions,
  CarAssemblyHandle,
  DrawCallBreakdown,
  ForceVisualizationLayers,
  FrameTelemetryInput,
  FxControllerHandle,
  FxStats,
  GraphicsTelemetryStats,
  LifecycleTrackerLike,
  LoadedR2Assets,
  PbrMaterialLibrary,
  PostProcessingHandle,
  ProjectedScreenPoint,
  RenderFrameOptions,
  RenderFrameStats,
  RendererInitOptions,
  RendererOverlayVisibility,
  SceneProbeResult,
  StudioEnvSampleHook,
  SuspensionPackagingProbeResult,
  Vec3Like,
} from './types';

/** Bit 6 in core[4] (solver_flags): matches crates/fs01-wasm/src/frame.rs `sim.flags.finite << 6`. */
export const SOLVER_FLAG_FINITE = 1 << 6;

const DEG_TO_RAD = Math.PI / 180;
const NOOP_DELETE = (): null => null;
const NOOP_DEVICE_LOST = (): void => {};
const _axisX = new THREE.Vector3(1, 0, 0);
const _axisZ = new THREE.Vector3(0, 0, 1);
const _slopeQuat = new THREE.Quaternion();
const _bankQuat = new THREE.Quaternion();
const _carWorldTmp = new THREE.Vector3();
const _projWorldVec = new THREE.Vector3();
const _projRoadVec = new THREE.Vector3();
const EMPTY_FLOAT64 = new Float64Array(0);

function readVec3Into(src: Vec3Like, target: THREE.Vector3): boolean {
  let x: number;
  let y: number;
  let z: number;
  if (Array.isArray(src)) {
    x = src[0] ?? Number.NaN;
    y = src[1] ?? Number.NaN;
    z = src[2] ?? Number.NaN;
  } else {
    const obj = src as { readonly x: number; readonly y: number; readonly z: number };
    x = obj.x;
    y = obj.y;
    z = obj.z;
  }
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    return false;
  }
  target.set(x, y, z);
  return true;
}

/**
 * Projects a 3D world-space coordinate into CSS viewport pixels without allocating when `out` is supplied.
 * Handles both WebGL (`[-1, 1]`) and WebGPU (`[0, 1]`) clip-space Z conventions.
 */
export function projectWorldPointToScreen(
  worldPos: Vec3Like,
  camera: any,
  viewportWidth: number,
  viewportHeight: number,
  out: ProjectedScreenPoint = { x: 0, y: 0, z: 2, visible: false },
  marginPx = 80,
): ProjectedScreenPoint {
  if (
    !camera ||
    !Number.isFinite(viewportWidth) ||
    !Number.isFinite(viewportHeight) ||
    viewportWidth <= 0 ||
    viewportHeight <= 0 ||
    !readVec3Into(worldPos, _projWorldVec)
  ) {
    out.x = 0;
    out.y = 0;
    out.z = 2;
    out.visible = false;
    return out;
  }

  _projWorldVec.project(camera);
  const x = (_projWorldVec.x * 0.5 + 0.5) * viewportWidth;
  const y = (-_projWorldVec.y * 0.5 + 0.5) * viewportHeight;
  const z = _projWorldVec.z;
  const minZ = camera.coordinateSystem === THREE.WebGPUCoordinateSystem ? 0 : -1;
  const safeMargin = Number.isFinite(marginPx) ? Math.max(0, marginPx) : 80;

  out.x = Number.isFinite(x) ? x : 0;
  out.y = Number.isFinite(y) ? y : 0;
  out.z = Number.isFinite(z) ? z : 2;
  out.visible =
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    Number.isFinite(z) &&
    z >= minZ &&
    z <= 1 &&
    x > -safeMargin &&
    x < viewportWidth + safeMargin &&
    y > -safeMargin &&
    y < viewportHeight + safeMargin;
  return out;
}

/** Tightened 4.5 m rig shadow camera half-extent (-2.25..+2.25 m) for crisp texel density. */
export const RIG_SHADOW_FRUSTUM_HALF_EXTENT = 2.25;

/** Maps FpsCapMode to a target frame pacing interval in milliseconds (0 = display VSync / uncapped). */
export function fpsCapToIntervalMs(fpsCap: FpsCapMode): number {
  if (fpsCap === 'vsync' || fpsCap === 'uncapped') return 0;
  const hz = Number(fpsCap);
  return Number.isFinite(hz) && hz > 0 ? 1000 / hz : 0;
}

/** Reads hardware `maxTextureDimension2D` from WebGPU device limits or WebGL2 capabilities. */
export function detectMaxTextureDimension2D(renderer: any): number {
  const gpuLimit = renderer?.backend?.device?.limits?.maxTextureDimension2D;
  if (typeof gpuLimit === 'number' && Number.isFinite(gpuLimit) && gpuLimit >= 256) {
    return Math.floor(gpuLimit);
  }
  const glLimit = renderer?.capabilities?.maxTextureSize;
  if (typeof glLimit === 'number' && Number.isFinite(glLimit) && glLimit >= 256) {
    return Math.floor(glLimit);
  }
  const glParam = renderer?.backend?.gl?.getParameter?.(0x0d33); // GL_MAX_TEXTURE_SIZE
  if (typeof glParam === 'number' && Number.isFinite(glParam) && glParam >= 256) {
    return Math.floor(glParam);
  }
  return 8192;
}

function clampShadowResolutionToHardware(
  requested: ShadowResolution,
  maxTextureDimension2D: number,
): ShadowResolution {
  const limit = Math.max(1024, maxTextureDimension2D);
  if (requested <= limit) return requested;
  if (limit >= 4096) return 4096;
  if (limit >= 2048) return 2048;
  return 1024;
}

function readGpuAdapterInfo(
  renderer: any,
  backend: 'webgpu' | 'webgl2',
): { name: string; vendor: string; architecture: string } {
  const info =
    renderer?.backend?.device?.adapterInfo ??
    renderer?.backend?.adapter?.info ??
    null;
  if (info && typeof info === 'object') {
    const desc = typeof info.description === 'string' && info.description.trim() ? info.description.trim() : '';
    const device = typeof info.device === 'string' && info.device.trim() ? info.device.trim() : '';
    const vendor = typeof info.vendor === 'string' && info.vendor.trim() ? info.vendor.trim() : 'Unknown';
    const architecture =
      typeof info.architecture === 'string' && info.architecture.trim() ? info.architecture.trim() : '';
    const name = desc || device || (vendor !== 'Unknown' ? `${vendor} ${architecture}`.trim() : 'WebGPU Adapter');
    return { name, vendor, architecture };
  }
  const gl = renderer?.backend?.gl;
  if (gl && typeof gl.getParameter === 'function') {
    try {
      const dbg = gl.getExtension?.('WEBGL_debug_renderer_info');
      const rendererStr = dbg
        ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) ?? '')
        : String(gl.getParameter(gl.RENDERER ?? 0x1f01) ?? '');
      const vendorStr = dbg
        ? String(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) ?? '')
        : String(gl.getParameter(gl.VENDOR ?? 0x1f00) ?? '');
      if (rendererStr) {
        return {
          name: rendererStr,
          vendor: vendorStr || 'WebGL2',
          architecture: 'webgl2',
        };
      }
    } catch {
      // Best-effort GL adapter info query.
    }
  }
  return {
    name: backend === 'webgpu' ? 'WebGPU Adapter' : 'WebGL2 Renderer',
    vendor: 'Unknown',
    architecture: backend,
  };
}

export interface SceneLightsRig {
  readonly hemi: any;
  readonly key: any;
  readonly fill: any;
  readonly rim: any;
  readonly overhead: any;
  readonly all: readonly any[];
  readonly targets: readonly any[];
  mount(scene: any): void;
  unmount(scene: any): void;
  dispose(lifecycle?: LifecycleTrackerLike): void;
}

/**
 * Factory creating brand-new studio/proving-ground light instances.
 * Rebuilding fresh instances on backend hot-switch eliminates Three.js r180
 * `ShadowNode._cameraFrameId` cache collisions across WebGPU/WebGL2 renderers.
 */
export function createSceneLights(lifecycle?: LifecycleTrackerLike): SceneLightsRig {
  const hemi = new THREE.HemisphereLight(0xa4bee0, 0x0c1119, 0.22);
  hemi.name = 'light:hemi';

  const key = new THREE.DirectionalLight(0xfff6ec, 1.24);
  key.name = 'light:key';
  key.position.set(6.4, 9.2, 5.6);
  key.target.position.set(0, 0.3, 0);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.camera.near = 2.0;
  key.shadow.camera.far = 20.0;
  key.shadow.camera.left = -RIG_SHADOW_FRUSTUM_HALF_EXTENT;
  key.shadow.camera.right = RIG_SHADOW_FRUSTUM_HALF_EXTENT;
  key.shadow.camera.top = RIG_SHADOW_FRUSTUM_HALF_EXTENT;
  key.shadow.camera.bottom = -RIG_SHADOW_FRUSTUM_HALF_EXTENT;
  key.shadow.bias = -0.0002;
  key.shadow.normalBias = 0.018;

  const fill = new THREE.DirectionalLight(0x7ca6f0, 0.44);
  fill.name = 'light:fill';
  fill.position.set(-8.0, 4.2, -6.2);
  fill.target.position.set(0, 0.5, 0);

  const rim = new THREE.DirectionalLight(0xffab80, 0.40);
  rim.name = 'light:rim';
  rim.position.set(-4.8, 3.0, 8.2);
  rim.target.position.set(0, 0.4, 0);

  const overhead = new THREE.SpotLight(0xe0ecff, 0.16, 28, 0.62, 1, 1.4);
  overhead.name = 'light:overhead';
  overhead.position.set(0, 11, 0.8);
  overhead.target.position.set(0, 0, 0);

  const all = [hemi, key, fill, rim, overhead] as const;
  const targets = [key.target, fill.target, rim.target, overhead.target] as const;

  if (lifecycle) {
    for (const light of all) {
      lifecycle.trackOther(light, light.name);
    }
  }

  let mountedScene: any = null;
  let disposed = false;

  const disposeItem = (item: any, tracker?: LifecycleTrackerLike): void => {
    if (!item || typeof item !== 'object') return;
    const activeTracker = tracker ?? lifecycle;
    if (activeTracker) {
      activeTracker.disposeTrackedOrDirect(item);
    } else if (typeof item.dispose === 'function') {
      try {
        item.dispose();
      } catch {
        // Best-effort light/shadow cleanup.
      }
    }
  };

  const unmount = (scene: any): void => {
    if (!scene || typeof scene.remove !== 'function') return;
    for (const light of all) {
      if (light.parent === scene) scene.remove(light);
    }
    for (const target of targets) {
      if (target.parent === scene) scene.remove(target);
    }
    if (mountedScene === scene) {
      mountedScene = null;
    }
  };

  return {
    hemi,
    key,
    fill,
    rim,
    overhead,
    all,
    targets,
    mount(scene: any): void {
      if (!scene || typeof scene.add !== 'function') return;
      mountedScene = scene;
      for (const light of all) {
        scene.add(light);
      }
      for (const target of targets) {
        scene.add(target);
      }
    },
    unmount,
    dispose(tracker?: LifecycleTrackerLike): void {
      if (disposed) return;
      disposed = true;
      if (mountedScene) {
        unmount(mountedScene);
      }
      for (let i = all.length - 1; i >= 0; i -= 1) {
        const light = all[i] as any;
        const shadow = light?.shadow;
        if (shadow) {
          if (shadow.map) {
            if (shadow.map.depthTexture) {
              disposeItem(shadow.map.depthTexture, tracker);
            }
            disposeItem(shadow.map, tracker);
            shadow.map = null;
          }
          if (shadow.mapPass) {
            if (shadow.mapPass.depthTexture) {
              disposeItem(shadow.mapPass.depthTexture, tracker);
            }
            disposeItem(shadow.mapPass, tracker);
            shadow.mapPass = null;
          }
        }
        disposeItem(light, tracker);
      }
    },
  };
}

/**
 * Extracts vehicle heading yaw (rad) around +Y from body quaternion [w, x, y, z]
 * matching FS-01's right-handed +X forward / +Y up / +Z right coordinate system.
 */
export function extractBodyYawRad(qw: number, qx: number, qy: number, qz: number): number {
  const sinyCosp = 2 * (qw * qy - qz * qx);
  const cosyCosp = 1 - 2 * (qy * qy + qz * qz);
  return Math.atan2(sinyCosp, cosyCosp);
}

/**
 * Validates frame header `solver_flags` `finite` bit (bit 6) and checks `body_pos`,
 * `body_quat`, and `wheel_pos` with `Number.isFinite`.
 */
export function isFramePoseFinite(core: Float64Array): boolean {
  const solverFlags = core[CORE_FRAME_OFFSETS.solver_flags] ?? 0;
  if (!Number.isFinite(solverFlags)) return false;
  const flagsInt = Math.trunc(solverFlags);
  if (flagsInt !== 0 && (flagsInt & SOLVER_FLAG_FINITE) === 0) {
    return false;
  }

  const bpOff = CORE_FRAME_OFFSETS.body_pos;
  for (let i = 0; i < 3; i += 1) {
    if (!Number.isFinite(core[bpOff + i])) return false;
  }

  const bqOff = CORE_FRAME_OFFSETS.body_quat;
  for (let i = 0; i < 4; i += 1) {
    if (!Number.isFinite(core[bqOff + i])) return false;
  }

  const wpOff = CORE_FRAME_OFFSETS.wheel_pos;
  for (let i = 0; i < 12; i += 1) {
    if (!Number.isFinite(core[wpOff + i])) return false;
  }

  return true;
}

function specsEqual(a: SpecV3 | null, b: SpecV3): boolean {
  if (!a) return false;
  return (
    a.chassisPreset === b.chassisPreset &&
    a.wheelbase === b.wheelbase &&
    a.trackFront === b.trackFront &&
    a.trackRear === b.trackRear &&
    a.wheelRadius === b.wheelRadius &&
    a.tireWidthF === b.tireWidthF &&
    a.tireWidthR === b.tireWidthR &&
    a.dryMass === b.dryMass &&
    a.inertiaScale === b.inertiaScale &&
    a.maxDriveTorque === b.maxDriveTorque &&
    a.maxBrakeTorque === b.maxBrakeTorque &&
    a.aeroRefClA === b.aeroRefClA &&
    a.aeroRefCdA === b.aeroRefCdA
  );
}

function setupRenderSnapshotsEqual(
  a: TrackSetupRenderSnapshot | null,
  b: TrackSetupRenderSnapshot,
): boolean {
  if (!a) return false;
  return (
    Object.is(a.fuelMass, b.fuelMass) &&
    Object.is(a.frontWeightPct, b.frontWeightPct) &&
    Object.is(a.cgHeight, b.cgHeight) &&
    Object.is(a.cgLateral, b.cgLateral) &&
    Object.is(a.arbFront, b.arbFront) &&
    Object.is(a.arbRear, b.arbRear) &&
    a.tireCompound === b.tireCompound
  );
}

function cloneTrackGeometrySnapshot(snapshot: TrackGeometrySnapshot): TrackGeometrySnapshot {
  return {
    spec: { ...snapshot.spec },
    setup: {
      fuelMass: snapshot.setup.fuelMass,
      frontWeightPct: snapshot.setup.frontWeightPct,
      cgHeight: snapshot.setup.cgHeight,
      cgLateral: snapshot.setup.cgLateral,
      arbFront: snapshot.setup.arbFront,
      arbRear: snapshot.setup.arbRear,
      tireCompound: snapshot.setup.tireCompound,
    },
    slope: snapshot.slope,
    bank: snapshot.bank,
    venue: snapshot.venue,
  };
}

function isRigConfigV3(value: unknown): value is RigConfigV3 {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.spec === 'object' &&
    obj.spec !== null &&
    typeof obj.condition === 'object' &&
    obj.condition !== null &&
    typeof obj.view === 'object' &&
    obj.view !== null
  );
}

function viewportStateFromLegacyView(
  view: ViewV3,
  graphics: GraphicsSettingsV1,
): ViewportObserverState {
  const base = createDefaultViewportObserverState();
  return {
    ...base,
    opaqueBody: !Boolean(view.xray),
    showLabels: Boolean(view.showLabels),
    showLoads: Boolean(view.showLoads),
    showTireForces: Boolean(view.showTireForces),
    showCG: Boolean(view.showCG),
    showAeroCoP: Boolean(view.showAeroCoP),
    showAeroFlow: Boolean(view.showAeroFlow),
    cameraMode: view.cameraMode,
    showBrakeGlow: Boolean(view.showBrakeGlow),
    showSparks: Boolean(view.showSparks),
    showTireMarks: Boolean(view.showTireMarks),
    units: view.units,
    graphics: { ...graphics },
  };
}

function viewsEqual(a: ViewV3 | null, b: ViewV3): boolean {
  if (!a) return false;
  return (
    a.units === b.units &&
    a.xray === b.xray &&
    a.showLoads === b.showLoads &&
    a.showTireForces === b.showTireForces &&
    a.showAeroCoP === b.showAeroCoP &&
    a.showCG === b.showCG &&
    a.showLabels === b.showLabels &&
    a.showParts === b.showParts &&
    a.showTires === b.showTires &&
    a.cameraMode === b.cameraMode &&
    a.playbackRate === b.playbackRate &&
    a.renderBackend === b.renderBackend &&
    a.qualityPreset === b.qualityPreset &&
    a.showBrakeGlow === b.showBrakeGlow &&
    a.showSparks === b.showSparks &&
    a.showTireMarks === b.showTireMarks &&
    a.showAeroFlow === b.showAeroFlow
  );
}

function countShadowDrawCalls(
  scene: any,
  lights: SceneLightsRig | null,
  renderer: any,
): number {
  if (!scene || !lights) return 0;
  if (renderer?.shadowMap && renderer.shadowMap.enabled === false) return 0;

  let activeShadowLights = 0;
  for (const light of lights.all) {
    if (light && light.visible !== false && light.castShadow === true) {
      activeShadowLights += 1;
    }
  }
  if (activeShadowLights === 0) return 0;

  let shadowCasters = 0;
  const visit = (obj: any): void => {
    if (!obj || obj.visible === false) return;
    if ((obj.isMesh || obj.isInstancedMesh) && obj.castShadow === true) {
      if (!obj.isInstancedMesh || (typeof obj.count === 'number' && obj.count > 0)) {
        shadowCasters += 1;
      }
    }
    if (Array.isArray(obj.children)) {
      for (const child of obj.children) {
        visit(child);
      }
    }
  };
  visit(scene);
  return activeShadowLights * shadowCasters;
}

export interface BackendResolution {
  readonly requested: RenderBackend;
  readonly selected: 'webgpu' | 'webgl2';
  readonly forceWebGL: boolean;
  readonly fallbackReason: string | null;
}

export interface RendererModules {
  readonly materials?: PbrMaterialLibrary | null;
  readonly car?: CarAssemblyHandle | null;
  readonly venue?: VenueHandle | null;
  readonly postProcessing?: PostProcessingHandle | null;
  readonly fx?: FxControllerHandle | null;
}

export const DEFAULT_RIG_CONFIG: RigConfigV3 = {
  spec: {
    chassisPreset: 'modern',
    wheelbase: 3.40,
    trackFront: 1.60,
    trackRear: 1.51,
    wheelRadius: 0.355,
    tireWidthF: 0.280,
    tireWidthR: 0.375,
    dryMass: 798,
    inertiaScale: 1.00,
    maxDriveTorque: 4200,
    maxBrakeTorque: 14000,
    aeroRefClA: 3.60,
    aeroRefCdA: 1.10,
  },
  setup: {
    fuelMass: 0,
    frontWeightPct: 45.5,
    cgHeight: 0.30,
    cgLateral: 0.00,
    wheelRateF: 140,
    wheelRateR: 160,
    dampingF: 0.35,
    dampingR: 0.38,
    arbFront: 60,
    arbRear: 60,
    rideHeightF: 30,
    rideHeightR: 45,
    bumpStopGapF: 50,
    bumpStopGapR: 55,
    tireCompound: 'C3',
    brakeBias: 56,
    aeroLevel: 65,
    aeroBalance: 44.0,
  },
  condition: {
    venue: 'rig',
    regime: 'static',
    slope: 0,
    bank: 0,
    surfaceGrip: 1.40,
    speedKph: 0,
    targetLatG: 0,
    turnRadiusM: 0,
    speedHold: false,
  },
  input: {
    steerDeg: 0,
    steerHold: true,
    throttle: 0,
    brake: 0,
    excitationLoop: false,
    excitation: null,
  },
  view: {
    units: 'N',
    xray: false,
    showLoads: true,
    showTireForces: true,
    showAeroCoP: true,
    showCG: true,
    showLabels: false,
    showParts: true,
    showTires: true,
    cameraMode: 'preset',
    playbackRate: 1,
    renderBackend: 'auto',
    qualityPreset: 'balanced',
    showBrakeGlow: true,
    showSparks: true,
    showTireMarks: true,
    showAeroFlow: true,
  },
};

function mergeRigConfig(partial?: Partial<RigConfigV3>): RigConfigV3 {
  if (!partial) return DEFAULT_RIG_CONFIG;
  return {
    spec: { ...DEFAULT_RIG_CONFIG.spec, ...partial.spec },
    setup: { ...DEFAULT_RIG_CONFIG.setup, ...partial.setup },
    condition: { ...DEFAULT_RIG_CONFIG.condition, ...partial.condition },
    input: { ...DEFAULT_RIG_CONFIG.input, ...partial.input },
    view: { ...DEFAULT_RIG_CONFIG.view, ...partial.view },
  };
}

const DEFAULT_FX_STATS: FxStats = {
  activePassCount: 0,
  activeDrawCalls: 0,
  brakeGlowIntensities: [0, 0, 0, 0],
  activeSparks: 0,
  activeTireMarks: 0,
  activeSmokePuffs: 0,
  activeStreamlines: 0,
};

/**
 * Resolves WebGPU vs WebGL2 backend selection without touching any DOM or GPU device.
 */
export function resolveBackendSelection(
  requested: RenderBackend = 'auto',
  hasWebGpuSupport: boolean = typeof navigator !== 'undefined' &&
    'gpu' in navigator &&
    Boolean((navigator as { gpu?: unknown }).gpu),
): BackendResolution {
  if (requested === 'webgl2') {
    return {
      requested,
      selected: 'webgl2',
      forceWebGL: true,
      fallbackReason: null,
    };
  }
  if (requested === 'webgpu') {
    if (hasWebGpuSupport) {
      return {
        requested,
        selected: 'webgpu',
        forceWebGL: false,
        fallbackReason: null,
      };
    }
    return {
      requested,
      selected: 'webgl2',
      forceWebGL: true,
      fallbackReason: 'WebGPU requested but navigator.gpu is unavailable; falling back to WebGL2',
    };
  }
  if (hasWebGpuSupport) {
    return {
      requested,
      selected: 'webgpu',
      forceWebGL: false,
      fallbackReason: null,
    };
  }
  return {
    requested,
    selected: 'webgl2',
    forceWebGL: true,
    fallbackReason: 'navigator.gpu unavailable; falling back to WebGL2',
  };
}

export interface WebGPURendererFactory {
  create(params: Record<string, unknown>): any;
}

const defaultRendererFactory: WebGPURendererFactory = {
  create: (params) => new THREE.WebGPURenderer(params),
};

export function getQualityDprCap(preset: QualityPreset): number {
  switch (preset) {
    case 'ultra':
      return 2.0;
    case 'performance':
      return 1.0;
    case 'balanced':
    default:
      return 1.5;
  }
}

export interface RendererEngineCreateOptions extends RendererInitOptions {
  readonly rendererFactory?: WebGPURendererFactory;
  readonly autoAssemble?: boolean;
}

export class RendererEngine {
  readonly lifecycle: LifecycleTracker;
  readonly scene: any;
  readonly roadGroup: any;
  readonly cameraController: CameraController;
  readonly assets: LoadedR2Assets;
  readonly studioEnv: StudioEnvSampleHook;

  private readonly container: HTMLElement;
  private readonly rendererFactory: WebGPURendererFactory;
  private readonly ownsAssets: boolean;
  private renderer: any;
  private sceneLights: SceneLightsRig | null;
  private sceneBackdrop: SceneBackdropHandle | null;
  private activeBackend: 'webgpu' | 'webgl2';
  private requestedBackend: RenderBackend;
  private qualityPreset: QualityPreset;
  private width: number;
  private height: number;
  private baseDpr: number;
  private trackGeometry: TrackGeometrySnapshot;
  private trackGeometryLocked: boolean;
  private viewportState: ViewportObserverState;
  private viewportStateLocked: boolean;
  private showTires = true;
  private showParts = true;

  private readonly canonicalizer = new FrameCanonicalizer();
  private readonly subsystemPicker: AnalyticSubsystemPicker;
  private graphicsSettings: GraphicsSettingsV1;
  private graphicsOverrideActive = false;
  private maxTextureDimension2D = 8192;
  private clampedRenderState: ClampedRenderResolution;
  private effectiveShadowResolution: ShadowResolution = 2048;
  private adapterInfo: { name: string; vendor: string; architecture: string };
  private forceLayers: ForceVisualizationLayers = { elasticLayer: false, linkageLayer: false };
  private forceLayersOverrideActive = false;
  private opaqueBody = true;
  private opaqueBodyOverrideActive = false;
  private rollingFps = 0;
  private lastRenderStampMs: number | null = null;
  private lastCanonicalSlot: CanonicalFrameSlot | null = null;

  private appliedSpec: SpecV3 | null = null;
  private appliedSetup: TrackSetupRenderSnapshot | null = null;
  private appliedView: ViewV3 | null = null;
  private appliedVenue: Venue | null = null;
  private appliedSlope = Number.NaN;
  private appliedBank = Number.NaN;
  private readonly lastCarWorld = new THREE.Vector3(0, CAMERA_CAR_REF_Y, 0);

  private visualRevision = 1;
  private lastRenderedVisualRevision = 0;
  private lastRenderedCameraRevision = -1;
  private lastSteadyTrimPreviewActive = false;

  private materials: PbrMaterialLibrary | null = null;
  private car: CarAssemblyHandle | null = null;
  private venue: VenueHandle | null = null;
  private postProcessing: PostProcessingHandle | null = null;
  private fx: FxControllerHandle | null = null;

  private backendSwitchLock: Promise<void> = Promise.resolve();
  private pendingBackendOps = 0;
  private inFlightRender: Promise<void> | null = null;
  private pendingDisposePromise: Promise<void> = Promise.resolve();
  private contextLost = false;
  private contextRecovering = false;
  private contextRecoveryCount = 0;
  private consecutiveWebGpuDeviceLosses = 0;
  private lastContextLossReason: string | null = null;
  private recoveringFromRenderer: any = null;
  private pendingRecovery: Promise<void> | null = null;
  private rendererRecoveryCleanup: (() => void) | null = null;
  private sceneStructureListenerCleanup: (() => void) | null = null;
  private drawCallsDirty = true;
  private cachedMainSceneDrawCalls = 0;
  private cachedShadowDrawCalls = 0;
  private lastFxActiveDrawCalls = -1;
  private lastShadowMapEnabled: boolean | null = null;
  private readonly carPosePosScratch: [number, number, number] = [0, 0, 0];
  private readonly carPoseRoadQuatScratch: [number, number, number, number] = [0, 0, 0, 1];
  private readonly contactShadowOptsScratch: {
    extension: Float64Array | null;
    spec: SpecV3 | null;
    steerRad: number;
  } = { extension: null, spec: null, steerRad: 0 };
  private readonly contactShadowViewScratch: { showTires: boolean } = { showTires: true };
  private readonly fxUpdateOptsScratch: {
    simAdvanceS: number | undefined;
    seekDiscontinuity: boolean;
    wallDtS: number;
    steadyTrimFlowPreview: boolean;
  } = {
    simAdvanceS: undefined,
    seekDiscontinuity: false,
    wallDtS: 0,
    steadyTrimFlowPreview: false,
  };
  private readonly fxFrameInputScratch: {
    frameSeq: number;
    simTime: number;
    core: Float64Array;
    extension: Float64Array;
  } = { frameSeq: 0, simTime: 0, core: EMPTY_FLOAT64, extension: EMPTY_FLOAT64 };
  private lastFrameSeq: number | null = null;
  private lastSimTime: number | null = null;
  private lastStats: RenderFrameStats;
  private disposed = false;

  private constructor(params: {
    container: HTMLElement;
    lifecycle: LifecycleTracker;
    scene: any;
    roadGroup: any;
    sceneLights: SceneLightsRig;
    sceneBackdrop: SceneBackdropHandle;
    cameraController: CameraController;
    assets: LoadedR2Assets;
    ownsAssets: boolean;
    studioEnv: StudioEnvSampleHook;
    renderer: any;
    activeBackend: 'webgpu' | 'webgl2';
    requestedBackend: RenderBackend;
    qualityPreset: QualityPreset;
    width: number;
    height: number;
    baseDpr: number;
    rendererFactory: WebGPURendererFactory;
    trackGeometry: TrackGeometrySnapshot;
    trackGeometryLocked: boolean;
    viewportState: ViewportObserverState;
    viewportStateLocked: boolean;
    showTires: boolean;
    showParts: boolean;
  }) {
    this.container = params.container;
    this.lifecycle = params.lifecycle;
    this.scene = params.scene;
    this.roadGroup = params.roadGroup;
    this.sceneLights = params.sceneLights;
    this.sceneBackdrop = params.sceneBackdrop;
    this.cameraController = params.cameraController;
    this.assets = params.assets;
    this.ownsAssets = params.ownsAssets;
    this.studioEnv = params.studioEnv;
    this.renderer = params.renderer;
    this.activeBackend = params.activeBackend;
    this.requestedBackend = params.requestedBackend;
    this.qualityPreset = params.qualityPreset;
    this.width = Math.max(1, Math.round(Number.isFinite(params.width) ? params.width : 1280));
    this.height = Math.max(1, Math.round(Number.isFinite(params.height) ? params.height : 720));
    this.baseDpr = params.baseDpr;
    this.rendererFactory = params.rendererFactory;
    this.trackGeometry = cloneTrackGeometrySnapshot(params.trackGeometry);
    this.trackGeometryLocked = params.trackGeometryLocked;
    this.viewportState = {
      ...params.viewportState,
      graphics: { ...params.viewportState.graphics },
    };
    this.viewportStateLocked = params.viewportStateLocked;
    this.showTires = params.showTires;
    this.showParts = params.showParts;
    this.opaqueBody = this.viewportState.opaqueBody;
    this.forceLayers = {
      elasticLayer: this.viewportState.elasticLayer,
      linkageLayer: this.viewportState.linkageLayer,
    };
    this.subsystemPicker = new AnalyticSubsystemPicker(
      this.trackGeometry.spec,
      this.trackGeometry.setup,
    );
    this.appliedSetup = { ...this.trackGeometry.setup };
    this.graphicsSettings = { ...this.viewportState.graphics };
    this.maxTextureDimension2D = detectMaxTextureDimension2D(params.renderer);
    this.clampedRenderState = computeClampedRenderResolution(
      this.width,
      this.height,
      Math.min(this.baseDpr, getQualityDprCap(this.qualityPreset)),
      100,
      this.maxTextureDimension2D,
    );
    this.adapterInfo = readGpuAdapterInfo(params.renderer, params.activeBackend);

    this.lastStats = {
      frameSeq: null,
      simTime: null,
      backend: this.activeBackend,
      qualityPreset: this.qualityPreset,
      drawCalls: 0,
      mainSceneDrawCalls: 0,
      shadowDrawCalls: 0,
      postProcessingPasses: 0,
      drawCallBreakdown: {
        mainScene: 0,
        shadow: 0,
        postProcessing: 0,
        total: 0,
      },
      triangles: 0,
      gpuFrameMs: null,
      cpuFrameMs: 0,
      fxStats: DEFAULT_FX_STATS,
      lifecycle: this.lifecycle.getStats(),
    };

    this.attachRendererRecoveryHandlers(this.renderer, this.activeBackend);
    this.attachSceneStructureListeners();
  }

  static async create(options: RendererEngineCreateOptions): Promise<RendererEngine> {
    const lifecycle = createLifecycleTracker();
    const config = mergeRigConfig(options.initialConfig);
    const hasInitialTrackGeometry = options.initialTrackGeometry !== undefined;
    const initialTrackGeometry = hasInitialTrackGeometry
      ? cloneTrackGeometrySnapshot(options.initialTrackGeometry!)
      : createTrackGeometrySnapshot(config);
    const hasInitialViewportState = options.initialViewportState !== undefined;
    const initialGraphics = resolveGraphicsSettings(
      options.graphicsSettings ?? options.initialViewportState?.graphics ?? DEFAULT_GRAPHICS_SETTINGS,
    );
    const baseViewport = viewportStateFromLegacyView(config.view, initialGraphics);
    const initialViewportState: ViewportObserverState = hasInitialViewportState
      ? {
          ...baseViewport,
          ...options.initialViewportState,
          graphics: resolveGraphicsSettings(
            options.initialViewportState?.graphics ?? initialGraphics,
          ),
        }
      : baseViewport;
    const rawWidth = options.width ?? options.container.clientWidth ?? 1280;
    const rawHeight = options.height ?? options.container.clientHeight ?? 720;
    const width = Math.max(1, Math.round(Number.isFinite(rawWidth) ? rawWidth : 1280));
    const height = Math.max(1, Math.round(Number.isFinite(rawHeight) ? rawHeight : 720));
    const qualityPreset: QualityPreset = options.qualityPreset ?? config.view.qualityPreset;
    const requestedBackend: RenderBackend = options.renderBackend ?? config.view.renderBackend;
    const baseDpr =
      options.devicePixelRatio ??
      (typeof window !== 'undefined' && typeof window.devicePixelRatio === 'number'
        ? window.devicePixelRatio
        : 1);
    const rendererFactory = options.rendererFactory ?? defaultRendererFactory;
    const ownsAssets = !options.assets;

    let renderer: any = null;
    let assets: LoadedR2Assets | null = null;
    let studioEnv: StudioEnvSampleHook | null = null;
    let sceneLights: SceneLightsRig | null = null;
    let sceneBackdrop: SceneBackdropHandle | null = null;
    let cameraController: CameraController | null = null;
    let materials: ExtendedPbrMaterialLibrary | null = null;
    let car: CarAssemblyHandle | null = null;
    let venue: VenueHandle | null = null;
    let fx: FxControllerHandle | null = null;
    let postProcessing: PostProcessingHandle | null = null;
    let engine: RendererEngine | null = null;

    try {
      // Overlap WebGPU/WebGL2 backend initialization with the parallel R2 asset pipeline.
      const initPromise = RendererEngine.initRendererBackend(
        rendererFactory,
        requestedBackend,
        width,
        height,
        Math.min(baseDpr, getQualityDprCap(qualityPreset)),
      );
      const rendererForAssets = initPromise.then((res) => res.renderer);
      rendererForAssets.catch(() => {});

      const assetsPromise = options.assets
        ? Promise.resolve(options.assets)
        : loadR2Assets({
            ...(options.assetBaseUrl !== undefined ? { assetBaseUrl: options.assetBaseUrl } : {}),
            ...(options.basisTranscoderPath !== undefined
              ? { basisTranscoderPath: options.basisTranscoderPath }
              : {}),
            ...(options.assetFetcher !== undefined ? { fetcher: options.assetFetcher } : {}),
            ...(options.assetSignal !== undefined ? { signal: options.assetSignal } : {}),
            ...(options.ktx2Concurrency !== undefined
              ? { ktx2Concurrency: options.ktx2Concurrency }
              : {}),
            renderer: rendererForAssets,
            lifecycle,
          });

      const [initSettled, assetsSettled] = await Promise.allSettled([
        initPromise,
        assetsPromise,
      ]);
      if (initSettled.status === 'fulfilled') {
        renderer = initSettled.value.renderer;
      }
      if (assetsSettled.status === 'fulfilled') {
        assets = assetsSettled.value;
      }
      if (initSettled.status === 'rejected') {
        throw initSettled.reason;
      }
      if (assetsSettled.status === 'rejected') {
        throw assetsSettled.reason;
      }
      const loadedAssets = assetsSettled.value;
      assets = loadedAssets;
      const activeBackend = initSettled.value.activeBackend;

      if (
        renderer.domElement &&
        options.container &&
        typeof options.container.appendChild === 'function' &&
        renderer.domElement.parentNode !== options.container
      ) {
        options.container.appendChild(renderer.domElement);
      }

      // Only track studioEnv.texture in engine.lifecycle when this engine owns the loaded assets;
      // external options.assets must NEVER be disposed on rollback or engine.dispose().
      studioEnv = createStudioEnvironmentHook(
        loadedAssets.studioEnv,
        ownsAssets ? lifecycle : undefined,
      );
      const scene = new THREE.Scene();

      // §12.1: NEVER set scene.environment (triggers r180 PMREMNode Y-flip); use custom environmentNode.
      scene.environment = null;
      scene.environmentNode = studioEnv.environmentNode;

      const bg = (loadedAssets.manifest.environment?.background as number[] | undefined) ?? [
        12 / 255,
        19 / 255,
        29 / 255,
      ];
      scene.background = new THREE.Color().setRGB(
        bg[0] ?? 12 / 255,
        bg[1] ?? 19 / 255,
        bg[2] ?? 29 / 255,
        THREE.LinearSRGBColorSpace,
      );
      sceneBackdrop = createSceneBackgroundNode('rig');
      scene.backgroundNode = sceneBackdrop.backgroundNode;
      // v0.9.0 M2: proving-ground exponential fog permanently removed on single rolling-drum rig.
      scene.fog = null;

      const roadGroup = new THREE.Group();
      roadGroup.name = 'roadGroup';
      scene.add(roadGroup);

      sceneLights = createSceneLights(lifecycle);
      sceneLights.mount(scene);

      cameraController = createCameraController({
        width,
        height,
        ...(options.reducedMotion !== undefined ? { reducedMotion: options.reducedMotion } : {}),
        ...(options.onCameraChange !== undefined ? { onChange: options.onCameraChange } : {}),
      });

      engine = new RendererEngine({
        container: options.container,
        lifecycle,
        scene,
        roadGroup,
        sceneLights,
        sceneBackdrop,
        cameraController,
        assets: loadedAssets,
        ownsAssets,
        studioEnv,
        renderer,
        activeBackend,
        requestedBackend,
        qualityPreset,
        width,
        height,
        baseDpr,
        rendererFactory,
        trackGeometry: initialTrackGeometry,
        trackGeometryLocked: hasInitialTrackGeometry,
        viewportState: initialViewportState,
        viewportStateLocked: hasInitialViewportState,
        showTires: config.view.showTires,
        showParts: config.view.showParts,
      });

      if (options.autoAssemble !== false) {
        materials = createPbrMaterialLibrary({
          textures: loadedAssets.textures,
          studioEnv,
          lifecycle,
        });
        car = createCar({
          assets: loadedAssets,
          spec: initialTrackGeometry.spec,
          initialSetup: initialTrackGeometry.setup,
          materials,
          lifecycle,
          initialView: hasInitialViewportState ? initialViewportState : config.view,
        });
        venue = createVenue({
          textures: loadedAssets.textures,
          lifecycle,
          initialVenue: initialTrackGeometry.venue,
        });
        fx = createFxController(initialViewportState, {
          tracker: lifecycle,
          onBrakeGlowHookChange: (hook) => materials?.setBrakeGlowHook(hook),
        });
        fx.setTrackGeometry?.(initialTrackGeometry);
        postProcessing = renderer?.isWebGPURenderer
          ? createPostProcessingPipeline({
              renderer,
              scene,
              camera: cameraController.camera,
              preset: qualityPreset,
              width,
              height,
              dpr: baseDpr,
              lifecycle,
              wheelRadiusM: initialTrackGeometry.spec.wheelRadius,
              tireWidthF: initialTrackGeometry.spec.tireWidthF,
              tireWidthR: initialTrackGeometry.spec.tireWidthR,
              wheelbaseM: initialTrackGeometry.spec.wheelbase,
              trackFrontM: initialTrackGeometry.spec.trackFront,
              trackRearM: initialTrackGeometry.spec.trackRear,
              initialVenue: initialTrackGeometry.venue,
            })
          : null;

        engine.attachModules({
          materials,
          car,
          venue,
          fx,
          postProcessing,
        });
        if (hasInitialTrackGeometry) {
          engine.setTrackGeometry(initialTrackGeometry);
        } else {
          engine.applyTrackGeometryInternal(initialTrackGeometry);
        }
        if (hasInitialViewportState) {
          engine.setViewportState(initialViewportState, { immediateCamera: true });
        } else {
          engine.applyView(config.view);
        }
        if (options.graphicsSettings) {
          engine.applyGraphicsSettings(options.graphicsSettings);
        }
      } else {
        engine.syncRoadSlopeBank(initialTrackGeometry.slope, initialTrackGeometry.bank);
        engine.syncKeyLightShadow();
        if (hasInitialViewportState) {
          engine.setViewportState(initialViewportState, { immediateCamera: true });
        }
        if (options.graphicsSettings) {
          engine.applyGraphicsSettings(options.graphicsSettings);
        }
      }

      return engine;
    } catch (err) {
      // Roll back and dispose all local modules (including any constructed before attachModules)
      // in reverse order, while NEVER disposing externally injected options.assets.
      const pendingTimestamp = postProcessing?.getPendingTimestampPromise?.() ?? null;
      try { postProcessing?.dispose(); } catch { /* ignore rollback error */ }
      try { fx?.dispose(); } catch { /* ignore rollback error */ }
      try { venue?.dispose(); } catch { /* ignore rollback error */ }
      try { car?.dispose(); } catch { /* ignore rollback error */ }
      try { materials?.dispose(); } catch { /* ignore rollback error */ }
      if (engine) {
        engine.dispose();
      } else {
        try { sceneBackdrop?.dispose(); } catch { /* ignore rollback error */ }
        try { cameraController?.dispose(); } catch { /* ignore rollback error */ }
        try { sceneLights?.dispose(lifecycle); } catch { /* ignore rollback error */ }
        try { studioEnv?.dispose(); } catch { /* ignore rollback error */ }
        if (ownsAssets && assets) {
          try { assets.dispose(); } catch { /* ignore rollback error */ }
        }
        try { lifecycle.dispose(); } catch { /* ignore rollback error */ }
        const dom = renderer?.domElement;
        if (dom && dom.parentNode === options.container) {
          try { options.container.removeChild(dom); } catch { /* ignore rollback error */ }
        }
        void RendererEngine.disposeRendererGracefully(renderer, pendingTimestamp);
      }
      throw err;
    }
  }

  private static async createWebGL2ContextWithRetry(): Promise<{ canvas: HTMLCanvasElement; context: WebGL2RenderingContext } | null> {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
      return null;
    }
    const attrs: WebGLContextAttributes = {
      alpha: false,
      antialias: false,
      preserveDrawingBuffer: false,
      depth: true,
      stencil: false,
      powerPreference: 'high-performance',
    };
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('webgl2', attrs) as WebGL2RenderingContext | null;
      if (context) {
        return { canvas, context };
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return null;
  }

  private static readonly TIMESTAMP_DRAIN_TIMEOUT_MS = 500;

  private static collectPendingTeardownPromises(
    renderer: any,
    extraPending?: Promise<unknown> | readonly (Promise<unknown> | null | undefined)[] | null,
  ): Promise<unknown>[] {
    const pending: Promise<unknown>[] = [];
    const pushIfPromise = (candidate: unknown): void => {
      if (candidate && typeof (candidate as PromiseLike<unknown>).then === 'function') {
        pending.push(Promise.resolve(candidate));
      }
    };
    if (Array.isArray(extraPending)) {
      for (const item of extraPending) {
        pushIfPromise(item);
      }
    } else {
      pushIfPromise(extraPending);
    }
    const pools = renderer?.backend?.timestampQueryPool;
    if (pools && typeof pools === 'object') {
      for (const pool of Object.values(pools) as Array<{
        pendingResolve?: Promise<unknown> | null;
        trackTimestamp?: boolean;
      } | null>) {
        if (pool && typeof pool === 'object') {
          if ('trackTimestamp' in pool) {
            pool.trackTimestamp = false;
          }
          pushIfPromise(pool.pendingResolve);
        }
      }
    }
    return pending;
  }

  private static finalizeRendererTeardown(renderer: any): void {
    try {
      const gl = renderer.backend?.gl;
      const quadListeners = renderer.__fs01QuadGeoListeners as
        | Array<{ geo: { removeEventListener?: (t: string, fn: unknown) => void }; fn: unknown }>
        | undefined;
      if (Array.isArray(quadListeners)) {
        for (const entry of quadListeners) {
          try {
            entry.geo?.removeEventListener?.('dispose', entry.fn);
          } catch { /* ignore */ }
        }
        quadListeners.length = 0;
      }
      try {
        const quadMat = renderer._quad?.material;
        if (quadMat && typeof quadMat === 'object') {
          if ('fragmentNode' in quadMat) quadMat.fragmentNode = null;
          if ('vertexNode' in quadMat) quadMat.vertexNode = null;
          if ('colorNode' in quadMat) quadMat.colorNode = null;
          if ('mrtNode' in quadMat) quadMat.mrtNode = null;
          quadMat.dispose?.();
        }
      } catch { /* ignore */ }
      try {
        const texUtils = renderer.backend?.textureUtils;
        if (texUtils) {
          texUtils.depthTexture?.dispose?.();
          if (texUtils.defaultTexture && typeof texUtils.defaultTexture === 'object') {
            for (const tex of Object.values(texUtils.defaultTexture)) {
              (tex as { dispose?: () => void })?.dispose?.();
            }
          }
          if (texUtils.defaultCubeTexture && typeof texUtils.defaultCubeTexture === 'object') {
            for (const tex of Object.values(texUtils.defaultCubeTexture)) {
              (tex as { dispose?: () => void })?.dispose?.();
            }
          }
        }
      } catch { /* ignore */ }
      renderer.dispose?.();
      // Three.js r180 RenderObjects.dispose() clears chainMaps & Nodes without detaching
      // RenderObject.onMaterialDispose listeners; guard dead _nodes.delete so later material
      // disposal on the live scene never crashes reading nodeBuilderState.usedTimes.
      if (renderer._nodes && typeof renderer._nodes.delete === 'function') {
        renderer._nodes.delete = NOOP_DELETE;
      }
      if (renderer._pipelines && typeof renderer._pipelines.delete === 'function') {
        renderer._pipelines.delete = NOOP_DELETE;
      }
      if (renderer._bindings && typeof renderer._bindings.delete === 'function') {
        renderer._bindings.delete = NOOP_DELETE;
      }
      gl?.getExtension?.('WEBGL_lose_context')?.loseContext?.();
      // Three.js r180 WebGPUBackend inherits empty Backend.dispose(), leaving GPUCanvasContext
      // configured and GPUDevice (plus its pending device.lost.then closure over renderer) alive.
      const gpuContext = renderer.backend?.context;
      if (gpuContext && typeof gpuContext.unconfigure === 'function') {
        gpuContext.unconfigure();
      }
      const gpuDevice = renderer.backend?.device;
      if (gpuDevice && typeof gpuDevice.destroy === 'function') {
        gpuDevice.destroy();
      }
    } catch {
      // Best-effort cleanup on backend teardown
    }
  }

  private static disposeRendererGracefully(
    renderer: any,
    pendingAsyncOps?: Promise<unknown> | readonly (Promise<unknown> | null | undefined)[] | null,
    drainTimeoutMs = RendererEngine.TIMESTAMP_DRAIN_TIMEOUT_MS,
  ): Promise<void> {
    if (!renderer) return Promise.resolve();
    try {
      if ('onDeviceLost' in renderer) {
        renderer.onDeviceLost = NOOP_DEVICE_LOST;
      }
      if (renderer.backend && 'trackTimestamp' in renderer.backend) {
        renderer.backend.trackTimestamp = false;
      }
    } catch {
      // Best-effort pre-teardown guard
    }

    const pending = RendererEngine.collectPendingTeardownPromises(renderer, pendingAsyncOps);
    if (pending.length === 0) {
      RendererEngine.finalizeRendererTeardown(renderer);
      return Promise.resolve();
    }

    // VIEW-07: Drain in-flight render submissions and WebGPU timestamp queries
    // (`renderAsync` / `resolveTimestampsAsync` / `mapAsync`) before tearing down
    // `renderer` / `GPUDevice` so `GPUBuffer.mapAsync` never aborts with AbortError.
    const safeTimeout =
      typeof drainTimeoutMs === 'number' && Number.isFinite(drainTimeoutMs) && drainTimeoutMs > 0
        ? drainTimeoutMs
        : RendererEngine.TIMESTAMP_DRAIN_TIMEOUT_MS;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    const drainPromise = Promise.allSettled(pending).then(() => undefined);
    const timeoutPromise = new Promise<void>((resolve) => {
      timerId = setTimeout(resolve, safeTimeout);
    });
    return Promise.race([drainPromise, timeoutPromise])
      .catch(() => undefined)
      .finally(() => {
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
        RendererEngine.finalizeRendererTeardown(renderer);
      });
  }

  private static async probeWebGpuAdapter(): Promise<{
    available: boolean;
    isFallbackAdapter: boolean;
  }> {
    if (typeof navigator === 'undefined') {
      return { available: false, isFallbackAdapter: false };
    }
    const gpu = (navigator as { gpu?: { requestAdapter?: (opts?: unknown) => Promise<any> } }).gpu;
    if (!gpu || typeof gpu.requestAdapter !== 'function') {
      return { available: false, isFallbackAdapter: false };
    }
    try {
      const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter) {
        return { available: false, isFallbackAdapter: false };
      }
      return {
        available: true,
        isFallbackAdapter: Boolean(adapter.info?.isFallbackAdapter),
      };
    } catch {
      return { available: false, isFallbackAdapter: false };
    }
  }

  private static async initRendererBackend(
    factory: WebGPURendererFactory,
    requested: RenderBackend,
    width: number,
    height: number,
    dpr: number,
  ): Promise<{ renderer: any; activeBackend: 'webgpu' | 'webgl2' }> {
    const resolution = resolveBackendSelection(requested);
    let forceWebGL = resolution.forceWebGL;
    let isFallbackAdapter = false;

    if (!forceWebGL && factory === defaultRendererFactory) {
      const probe = await RendererEngine.probeWebGpuAdapter();
      if (!probe.available) {
        forceWebGL = true;
      } else {
        isFallbackAdapter = probe.isFallbackAdapter;
      }
    }

    const makeParams = async (useWebGL: boolean): Promise<Record<string, unknown>> => {
      const base: Record<string, unknown> = {
        alpha: false,
        antialias: false,
        preserveDrawingBuffer: false,
        depth: true,
        stencil: false,
        powerPreference: 'high-performance',
        trackTimestamp: useWebGL || !isFallbackAdapter,
        forceWebGL: useWebGL,
      };
      if (useWebGL && factory === defaultRendererFactory) {
        const glBundle = await RendererEngine.createWebGL2ContextWithRetry();
        if (glBundle) {
          base.canvas = glBundle.canvas;
          base.context = glBundle.context;
        }
      }
      return base;
    };

    let renderer = factory.create(await makeParams(forceWebGL));
    let activeBackend: 'webgpu' | 'webgl2' = forceWebGL ? 'webgl2' : resolution.selected;

    try {
      await renderer.init();
      if (renderer.backend?.isWebGLBackend) {
        activeBackend = 'webgl2';
      } else if (renderer.backend?.isWebGPUBackend) {
        activeBackend = 'webgpu';
      }
    } catch (err) {
      if (requested === 'webgl2' || forceWebGL) {
        RendererEngine.disposeRendererGracefully(renderer);
        throw err;
      }
      // Seamless WebGL2 fallback if WebGPU device creation / adapter request fails.
      RendererEngine.disposeRendererGracefully(renderer);
      renderer = factory.create(await makeParams(true));
      try {
        await renderer.init();
      } catch (fallbackErr) {
        RendererEngine.disposeRendererGracefully(renderer);
        throw fallbackErr;
      }
      activeBackend = 'webgl2';
    }

    const safeW = Math.max(1, Math.round(Number.isFinite(width) ? width : 1280));
    const safeH = Math.max(1, Math.round(Number.isFinite(height) ? height : 720));
    const maxTexDim = detectMaxTextureDimension2D(renderer);
    const clampedInit = computeClampedRenderResolution(safeW, safeH, dpr, 100, maxTexDim);
    renderer.setPixelRatio?.(clampedInit.effectivePixelRatio);
    renderer.setSize?.(safeW, safeH, true);
    if ('shadowMap' in renderer && renderer.shadowMap) {
      renderer.shadowMap.enabled = true;
    }
    // Disable autoReset because RendererEngine drives manual renderFrame() calls
    // and explicitly resets renderer.info once per frame.
    if (renderer.info && 'autoReset' in renderer.info) {
      renderer.info.autoReset = false;
    }

    // Work around Three.js r180 Geometries.initGeometry() attaching a permanent 'dispose'
    // listener onto QuadMesh's module-level singleton QuadGeometry without removing it on
    // renderer.dispose(). That listener closes over the RenderObject -> PassNode -> Scene
    // (~15 MB/cycle). Track per-renderer QuadMesh listeners so disposeRendererGracefully()
    // detaches only this dead renderer's listeners without affecting other live engines.
    const geoms = renderer._geometries;
    if (geoms && typeof geoms.initGeometry === 'function' && !renderer.__fs01QuadGeoListeners) {
      const recorded: Array<{ geo: any; fn: unknown }> = [];
      renderer.__fs01QuadGeoListeners = recorded;
      const origInitGeometry = geoms.initGeometry.bind(geoms);
      geoms.initGeometry = function patchedInitGeometry(renderObject: any) {
        const geo = renderObject?.geometry;
        if (renderObject?.object?.isQuadMesh && geo && typeof geo === 'object') {
          const prevArr = geo._listeners?.dispose;
          const prevLen = Array.isArray(prevArr) ? prevArr.length : 0;
          const res = origInitGeometry(renderObject);
          const nextArr = geo._listeners?.dispose;
          if (Array.isArray(nextArr) && nextArr.length > prevLen) {
            for (let i = prevLen; i < nextArr.length; i += 1) {
              recorded.push({ geo, fn: nextArr[i] });
            }
          }
          return res;
        }
        return origInitGeometry(renderObject);
      };
    }

    return { renderer, activeBackend };
  }

  get backend(): 'webgpu' | 'webgl2' {
    return this.activeBackend;
  }

  getActiveBackend(): 'webgpu' | 'webgl2' {
    return this.activeBackend;
  }

  isContextLost(): boolean {
    return this.contextLost;
  }

  getContextRecoveryState(): {
    readonly contextLost: boolean;
    readonly recovering: boolean;
    readonly recoveryCount: number;
    readonly lastLossReason: string | null;
  } {
    return {
      contextLost: this.contextLost,
      recovering: this.contextRecovering,
      recoveryCount: this.contextRecoveryCount,
      lastLossReason: this.lastContextLossReason,
    };
  }

  getRenderer(): any {
    return this.renderer;
  }

  getCanvas(): HTMLCanvasElement | null {
    return (this.renderer?.domElement as HTMLCanvasElement | undefined) ?? null;
  }

  getCamera(): any {
    return this.cameraController.camera;
  }

  getViewportSize(): { readonly width: number; readonly height: number } {
    return { width: this.width, height: this.height };
  }

  /**
   * Projects a world-space 3D point into viewport CSS coordinates (zero-alloc when `out` is reused).
   */
  projectWorldToScreen(
    worldPos: Vec3Like,
    out?: ProjectedScreenPoint,
    marginPx = 80,
  ): ProjectedScreenPoint {
    const target = out ?? { x: 0, y: 0, z: 2, visible: false };
    if (this.disposed) {
      target.x = 0;
      target.y = 0;
      target.z = 2;
      target.visible = false;
      return target;
    }
    const camera = this.cameraController.camera;
    return projectWorldPointToScreen(
      worldPos,
      camera,
      this.width,
      this.height,
      target,
      marginPx,
    );
  }

  /**
   * Projects a road-frame 3D point (e.g. physics body/wheel coordinates) through `roadGroup`
   * into viewport CSS coordinates (respecting slope/bank tilt, zero-alloc when `out` is reused).
   */
  projectRoadToScreen(
    roadPos: Vec3Like,
    out?: ProjectedScreenPoint,
    marginPx = 80,
  ): ProjectedScreenPoint {
    const target = out ?? { x: 0, y: 0, z: 2, visible: false };
    if (this.disposed || !readVec3Into(roadPos, _projRoadVec)) {
      target.x = 0;
      target.y = 0;
      target.z = 2;
      target.visible = false;
      return target;
    }
    this.roadGroup.localToWorld(_projRoadVec);
    return this.projectWorldToScreen(_projRoadVec, target, marginPx);
  }

  getSceneLights(): SceneLightsRig | null {
    return this.sceneLights;
  }

  getCar(): CarAssemblyHandle | null {
    return this.car;
  }

  getVenue(): VenueHandle | null {
    return this.venue;
  }

  getMaterials(): PbrMaterialLibrary | null {
    return this.materials;
  }

  getPostProcessing(): PostProcessingHandle | null {
    return this.postProcessing;
  }

  getFx(): FxControllerHandle | null {
    return this.fx;
  }

  getVisibleDrawCallCount(): number {
    return countVisibleDrawCalls(this.scene);
  }

  getShadowDrawCallCount(): number {
    return countShadowDrawCalls(this.scene, this.sceneLights, this.renderer);
  }

  getDrawCallBreakdown(): DrawCallBreakdown {
    const mainScene = this.getVisibleDrawCallCount();
    const shadow = this.getShadowDrawCallCount();
    const postProcessing = this.postProcessing?.getPassCount?.() ?? 0;
    return {
      mainScene,
      shadow,
      postProcessing,
      total: mainScene + shadow + postProcessing,
    };
  }

  runSceneProbe(options?: SceneProbeOptions): SceneProbeResult {
    if (!this.car) {
      throw new Error('Cannot run sceneProbe before car assembly is attached');
    }
    return sceneProbe(this.car as CarAssembly, options);
  }

  runSuspensionPackagingProbe(
    options?: PackagingProbeOptions,
  ): SuspensionPackagingProbeResult {
    if (!this.car) {
      throw new Error('Cannot run suspensionPackagingProbe before car assembly is attached');
    }
    return suspensionPackagingProbe(this.car as CarAssembly, options);
  }

  attachModules(modules: RendererModules): void {
    if (modules.materials !== undefined) {
      this.materials = modules.materials ?? null;
    }
    if (modules.car !== undefined) {
      if (this.car?.root && this.car.root.parent === this.roadGroup) {
        this.roadGroup.remove(this.car.root);
      }
      this.car = modules.car ?? null;
      if (this.car?.root) {
        this.roadGroup.add(this.car.root);
        this.cameraController.setMechanicsAnchors(this.car.getMechanicsPoints());
      }
    }
    if (modules.venue !== undefined) {
      if (this.venue?.root && this.venue.root.parent === this.roadGroup) {
        this.roadGroup.remove(this.venue.root);
      }
      this.venue = modules.venue ?? null;
      if (this.venue?.root) {
        this.roadGroup.add(this.venue.root);
      }
    }
    if (modules.fx !== undefined) {
      if (this.fx?.root && this.fx.root.parent === this.roadGroup) {
        this.roadGroup.remove(this.fx.root);
      }
      this.fx = modules.fx ?? null;
      if (this.fx?.root) {
        this.roadGroup.add(this.fx.root);
      }
      if (this.materials && this.fx) {
        this.materials.setBrakeGlowHook(this.fx.getBrakeGlowHook());
      }
    }
    if (modules.postProcessing !== undefined) {
      this.postProcessing = modules.postProcessing ?? null;
      this.postProcessing?.setSize(this.width, this.height, this.baseDpr, {
        skipRendererResize: true,
      });
      if (this.graphicsOverrideActive && this.postProcessing?.applyGraphicsSettings) {
        this.postProcessing.applyGraphicsSettings(this.graphicsSettings, this.maxTextureDimension2D);
      } else {
        this.postProcessing?.setQualityPreset(this.qualityPreset);
      }
    }
    this.markSceneStructureDirty(true);
    this.markVisualDirty();
  }

  /**
   * Marks visual state dirty so demand-driven idle hibernation wakes on the next frame.
   */
  markVisualDirty(): void {
    this.visualRevision += 1;
  }

  /**
   * Returns `true` when the camera controller has converged with no active interaction or damping.
   */
  isCameraSettled(): boolean {
    return this.cameraController.isSettled();
  }

  /**
   * Returns `true` when the viewport is completely settled (camera converged, no pending visual
   * state/geometry/layer/camera mutations since the last completed render submit, no active
   * backend/recovery work, and no continuous steady-trim wind-tunnel preview animation).
   * Upper layers can safely hibernate GPU submits while `Paused && isVisualSettled()`.
   */
  isVisualSettled(): boolean {
    if (this.disposed) return true;
    if (this.contextRecovering || this.pendingBackendOps > 0) return false;
    if (!this.cameraController.isSettled()) return false;
    if (this.cameraController.getPoseRevision() !== this.lastRenderedCameraRevision) {
      return false;
    }
    if (this.visualRevision !== this.lastRenderedVisualRevision) {
      return false;
    }
    if (this.lastSteadyTrimPreviewActive) {
      return false;
    }
    return true;
  }

  private markSceneStructureDirty(syncMaterials = false): void {
    this.drawCallsDirty = true;
    if (syncMaterials) {
      this.postProcessing?.markMaterialsDirty?.();
    }
  }

  private attachSceneStructureListeners(): void {
    const onChildAdded = (): void => {
      this.markSceneStructureDirty(true);
    };
    const onChildRemoved = (): void => {
      this.drawCallsDirty = true;
    };
    const targets: any[] = [];
    for (const node of [this.scene, this.roadGroup]) {
      if (node && typeof node.addEventListener === 'function' && typeof node.removeEventListener === 'function') {
        node.addEventListener('childadded', onChildAdded);
        node.addEventListener('childremoved', onChildRemoved);
        targets.push(node);
      }
    }
    this.sceneStructureListenerCleanup = () => {
      for (const node of targets) {
        try {
          node.removeEventListener('childadded', onChildAdded);
          node.removeEventListener('childremoved', onChildRemoved);
        } catch {
          // Best-effort cleanup.
        }
      }
    };
  }

  private refreshDrawCallCountsIfDirty(): void {
    const shadowEnabled = this.renderer?.shadowMap ? this.renderer.shadowMap.enabled !== false : true;
    if (shadowEnabled !== this.lastShadowMapEnabled) {
      this.lastShadowMapEnabled = shadowEnabled;
      this.drawCallsDirty = true;
    }
    if (!this.drawCallsDirty) return;
    this.cachedMainSceneDrawCalls = countVisibleDrawCalls(this.scene);
    this.cachedShadowDrawCalls = countShadowDrawCalls(this.scene, this.sceneLights, this.renderer);
    this.drawCallsDirty = false;
  }

  private async waitForBackendReady(): Promise<void> {
    while (this.pendingRecovery || this.pendingBackendOps > 0) {
      const pending = this.pendingRecovery ?? this.backendSwitchLock;
      await pending.catch(() => {});
      if (this.disposed) {
        throw new Error('RendererEngine is disposed');
      }
    }
  }

  private async runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.backendSwitchLock;
    this.pendingBackendOps += 1;
    let release!: () => void;
    this.backendSwitchLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      this.pendingBackendOps -= 1;
      release();
    }
  }

  private detachRendererRecoveryHandlers(targetRenderer: any = this.renderer): void {
    const cleanup = this.rendererRecoveryCleanup;
    this.rendererRecoveryCleanup = null;
    if (cleanup) {
      try {
        cleanup();
      } catch {
        // Best-effort DOM/device listener cleanup.
      }
    }
    if (targetRenderer && typeof targetRenderer === 'object' && 'onDeviceLost' in targetRenderer) {
      try {
        targetRenderer.onDeviceLost = NOOP_DEVICE_LOST;
      } catch {
        // Ignore non-writable mock renderer properties.
      }
    }
  }

  private attachRendererRecoveryHandlers(
    renderer: any,
    rendererBackend: 'webgpu' | 'webgl2',
  ): void {
    this.detachRendererRecoveryHandlers(null);
    if (!renderer || typeof renderer !== 'object') return;

    const dom = renderer.domElement;
    const canListenDom =
      dom &&
      typeof dom.addEventListener === 'function' &&
      typeof dom.removeEventListener === 'function';

    const onWebGLContextLost = (event: any): void => {
      if (this.disposed || this.renderer !== renderer) return;
      if (typeof event?.preventDefault === 'function') {
        event.preventDefault();
      }
      this.contextLost = true;
      this.lastContextLossReason =
        typeof event?.statusMessage === 'string' && event.statusMessage.length > 0
          ? event.statusMessage
          : 'webglcontextlost';
      if ('_isDeviceLost' in renderer) {
        try {
          renderer._isDeviceLost = true;
        } catch {
          // Ignore non-writable mock renderer properties.
        }
      }
    };

    const onWebGLContextRestored = (): void => {
      if (this.disposed || this.renderer !== renderer) return;
      this.scheduleRendererRecovery(renderer, 'webgl2', 'webglcontextrestored');
    };

    if (canListenDom) {
      dom.addEventListener('webglcontextlost', onWebGLContextLost, false);
      dom.addEventListener('webglcontextrestored', onWebGLContextRestored, false);
    }

    const onDeviceLost = (info?: {
      readonly api?: string | null;
      readonly message?: string | null;
      readonly reason?: string | null;
      readonly originalEvent?: unknown;
    }): void => {
      if (this.disposed || this.renderer !== renderer) return;
      const reason = typeof info?.reason === 'string' ? info.reason : null;
      // Explicitly ignore intentional teardown (e.g. gpuDevice.destroy() during dispose/backend swap).
      if (reason === 'destroyed') {
        return;
      }

      const api = typeof info?.api === 'string' ? info.api.toLowerCase() : null;
      const message =
        typeof info?.message === 'string' && info.message.length > 0 ? info.message : null;
      const lossReason =
        reason ?? message ?? (api === 'webgl' ? 'webglcontextlost' : 'webgpu-device-lost');

      if ('_isDeviceLost' in renderer) {
        try {
          renderer._isDeviceLost = true;
        } catch {
          // Ignore non-writable mock renderer properties.
        }
      }

      const isWebGlLoss = api === 'webgl' || (api === null && rendererBackend === 'webgl2');
      if (isWebGlLoss) {
        this.contextLost = true;
        this.lastContextLossReason = lossReason;
        return;
      }

      // Runtime WebGPU device loss: prevent duplicate callbacks on the dead renderer,
      // record lost state, and trigger serialized rebuild (with automatic WebGL2 fallback).
      try {
        renderer.onDeviceLost = NOOP_DEVICE_LOST;
      } catch {
        // Ignore non-writable mock renderer properties.
      }
      this.contextLost = true;
      this.lastContextLossReason = lossReason;
      this.consecutiveWebGpuDeviceLosses += 1;
      const recoveryTarget: RenderBackend =
        this.consecutiveWebGpuDeviceLosses >= 2 ? 'webgl2' : 'auto';
      this.scheduleRendererRecovery(renderer, recoveryTarget, lossReason);
    };

    try {
      renderer.onDeviceLost = onDeviceLost;
    } catch {
      // Ignore non-writable mock renderer properties.
    }

    this.rendererRecoveryCleanup = () => {
      if (canListenDom) {
        try {
          dom.removeEventListener('webglcontextlost', onWebGLContextLost, false);
          dom.removeEventListener('webglcontextrestored', onWebGLContextRestored, false);
        } catch {
          // Best-effort listener cleanup.
        }
      }
      if ('onDeviceLost' in renderer && renderer.onDeviceLost === onDeviceLost) {
        try {
          renderer.onDeviceLost = NOOP_DEVICE_LOST;
        } catch {
          // Ignore non-writable mock renderer properties.
        }
      }
    };
  }

  private scheduleRendererRecovery(
    lostRenderer: any,
    targetBackend: RenderBackend,
    _reason: string,
  ): void {
    if (this.disposed || this.renderer !== lostRenderer) return;
    if (this.contextRecovering && this.recoveringFromRenderer === lostRenderer) return;

    this.contextRecovering = true;
    this.recoveringFromRenderer = lostRenderer;

    const recoveryTask = this.runSerialized(async () => {
      try {
        if (this.disposed || this.renderer !== lostRenderer) {
          return;
        }
        await this.rebuildRendererLocked(targetBackend, {
          forceRebuild: true,
          preserveRequestedBackend: true,
          rollbackToPrevOnFailure: false,
        });
        if (!this.disposed) {
          this.contextLost = false;
          this.contextRecoveryCount += 1;
          if (this.activeBackend === 'webgl2') {
            this.consecutiveWebGpuDeviceLosses = 0;
          }
        }
      } catch {
        // Never emit unhandled promise rejections from background context/device recovery;
        // keep contextLost=true so renderFrame() continues to skip safely.
        if (!this.disposed) {
          this.contextLost = true;
        }
      } finally {
        if (this.recoveringFromRenderer === lostRenderer) {
          this.contextRecovering = false;
          this.recoveringFromRenderer = null;
        }
      }
    });

    this.pendingRecovery = recoveryTask;
    recoveryTask.finally(() => {
      if (this.pendingRecovery === recoveryTask) {
        this.pendingRecovery = null;
      }
    });
  }

  async setRenderBackend(backend: RenderBackend): Promise<'webgpu' | 'webgl2'> {
    return this.runSerialized(() =>
      this.rebuildRendererLocked(backend, {
        forceRebuild: false,
        preserveRequestedBackend: false,
        rollbackToPrevOnFailure: true,
      }),
    );
  }

  private async rebuildRendererLocked(
    backend: RenderBackend,
    options: {
      readonly forceRebuild: boolean;
      readonly preserveRequestedBackend: boolean;
      readonly rollbackToPrevOnFailure: boolean;
    },
  ): Promise<'webgpu' | 'webgl2'> {
    if (this.disposed) throw new Error('RendererEngine is disposed');

    const resolved = resolveBackendSelection(backend);
    let effectiveTarget: 'webgpu' | 'webgl2' = resolved.selected;
    if (
      effectiveTarget === 'webgpu' &&
      this.rendererFactory === defaultRendererFactory &&
      this.activeBackend === 'webgl2'
    ) {
      const probe = await RendererEngine.probeWebGpuAdapter();
      if (!probe.available) {
        effectiveTarget = 'webgl2';
      }
    }

    // Short-circuit whenever the resolved target backend is already active & healthy (including 'auto').
    if (
      !options.forceRebuild &&
      !this.contextLost &&
      effectiveTarget === this.activeBackend &&
      this.renderer
    ) {
      if (!options.preserveRequestedBackend) {
        this.requestedBackend = backend;
      }
      return this.activeBackend;
    }

    const prevRequested = this.requestedBackend;
    const prevBackend = this.activeBackend;
    const hadPostProcessing = Boolean(this.postProcessing);

    if (this.inFlightRender) {
      await this.inFlightRender.catch(() => {});
      if (this.disposed) {
        throw new Error('RendererEngine is disposed');
      }
    }

    const pendingTimestamp = this.postProcessing?.getPendingTimestampPromise?.() ?? null;
    if (this.postProcessing) {
      this.postProcessing.dispose();
      this.postProcessing = null;
    }

    // Remove & dispose old lights + key.shadow.map before tearing down renderer so
    // the next backend mounts fresh light instances free of ShadowNode._cameraFrameId collisions.
    if (this.sceneLights) {
      this.sceneLights.unmount(this.scene);
      this.sceneLights.dispose(this.lifecycle);
      this.sceneLights = null;
    }

    const oldRenderer = this.renderer;
    this.detachRendererRecoveryHandlers(oldRenderer);
    this.renderer = null;
    const oldDom = oldRenderer?.domElement;
    if (oldDom && oldDom.parentNode === this.container) {
      this.container.removeChild(oldDom);
    }
    await RendererEngine.disposeRendererGracefully(oldRenderer, pendingTimestamp);

    // Yield briefly in browser environments so Dawn/ANGLE surface teardown completes before creating the next context.
    if (typeof document !== 'undefined') {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    if (this.disposed) {
      throw new Error('RendererEngine is disposed');
    }

    const dpr = Math.min(this.baseDpr, getQualityDprCap(this.qualityPreset));
    const mountRendererAndLights = (
      nextRenderer: any,
      nextBackend: 'webgpu' | 'webgl2',
      nextRequested: RenderBackend,
    ): void => {
      let nextLights: SceneLightsRig | null = null;
      let nextPost: PostProcessingHandle | null = null;
      try {
        if (
          nextRenderer.domElement &&
          this.container &&
          typeof this.container.appendChild === 'function'
        ) {
          this.container.appendChild(nextRenderer.domElement);
        }
        nextLights = createSceneLights(this.lifecycle);
        nextLights.mount(this.scene);
        if (hadPostProcessing && nextRenderer?.isWebGPURenderer) {
          nextPost = createPostProcessingPipeline({
            renderer: nextRenderer,
            scene: this.scene,
            camera: this.cameraController.camera,
            preset: this.qualityPreset,
            width: this.width,
            height: this.height,
            dpr: this.baseDpr,
            lifecycle: this.lifecycle,
            wheelRadiusM: this.trackGeometry.spec.wheelRadius,
            tireWidthF: this.trackGeometry.spec.tireWidthF,
            tireWidthR: this.trackGeometry.spec.tireWidthR,
            wheelbaseM: this.trackGeometry.spec.wheelbase,
            trackFrontM: this.trackGeometry.spec.trackFront,
            trackRearM: this.trackGeometry.spec.trackRear,
            initialVenue: this.trackGeometry.venue,
          });
        }
        this.renderer = nextRenderer;
        this.activeBackend = nextBackend;
        this.requestedBackend = nextRequested;
        this.sceneLights = nextLights;
        this.postProcessing = nextPost;
        this.maxTextureDimension2D = detectMaxTextureDimension2D(nextRenderer);
        this.adapterInfo = readGpuAdapterInfo(nextRenderer, nextBackend);
        this.contextLost = false;
        this.attachRendererRecoveryHandlers(nextRenderer, nextBackend);
        this.syncKeyLightShadow();
        if (this.graphicsOverrideActive) {
          this.applyGraphicsSettings(this.graphicsSettings);
        }
        this.markSceneStructureDirty(true);
        this.markVisualDirty();
      } catch (mountErr) {
        this.detachRendererRecoveryHandlers(nextRenderer);
        try { nextPost?.dispose(); } catch { /* ignore */ }
        if (nextLights) {
          try { nextLights.unmount(this.scene); } catch { /* ignore */ }
          try { nextLights.dispose(this.lifecycle); } catch { /* ignore */ }
        }
        const dom = nextRenderer?.domElement;
        if (dom && dom.parentNode === this.container) {
          try { this.container.removeChild(dom); } catch { /* ignore */ }
        }
        RendererEngine.disposeRendererGracefully(nextRenderer);
        throw mountErr;
      }
    };

    try {
      const next = await RendererEngine.initRendererBackend(
        this.rendererFactory,
        backend,
        this.width,
        this.height,
        dpr,
      );
      if (this.disposed) {
        RendererEngine.disposeRendererGracefully(next.renderer);
        throw new Error('RendererEngine is disposed');
      }
      const nextRequested = options.preserveRequestedBackend ? prevRequested : backend;
      mountRendererAndLights(next.renderer, next.activeBackend, nextRequested);
      if (!options.preserveRequestedBackend) {
        this.consecutiveWebGpuDeviceLosses = 0;
      }
      return this.activeBackend;
    } catch (err) {
      // Attempt safe rollback to the previous working backend when explicitly switching backends.
      if (!this.disposed && options.rollbackToPrevOnFailure) {
        try {
          const recovered = await RendererEngine.initRendererBackend(
            this.rendererFactory,
            prevBackend,
            this.width,
            this.height,
            dpr,
          );
          if (this.disposed) {
            RendererEngine.disposeRendererGracefully(recovered.renderer);
          } else {
            mountRendererAndLights(recovered.renderer, recovered.activeBackend, prevRequested);
          }
        } catch {
          // Leave clean null state with zero partial resources leaked.
          this.renderer = null;
          this.sceneLights = null;
          this.postProcessing = null;
        }
      } else if (!this.disposed) {
        this.renderer = null;
        this.sceneLights = null;
        this.postProcessing = null;
      }
      throw err;
    }
  }

  private syncRoadSlopeBank(slopeDeg: number, bankDeg: number): void {
    const safeSlope = Number.isFinite(slopeDeg) ? slopeDeg : 0;
    const safeBank = Number.isFinite(bankDeg) ? bankDeg : 0;
    if (safeSlope === this.appliedSlope && safeBank === this.appliedBank) return;
    this.appliedSlope = safeSlope;
    this.appliedBank = safeBank;
    // Match crates/fs01-physics/src/road.rs compute_road_frame(): q = Rz(slope) * Rx(bank).
    _slopeQuat.setFromAxisAngle(_axisZ, safeSlope * DEG_TO_RAD);
    _bankQuat.setFromAxisAngle(_axisX, safeBank * DEG_TO_RAD);
    this.roadGroup.quaternion.copy(_slopeQuat).multiply(_bankQuat);
    this.roadGroup.updateMatrixWorld(true);
  }

  private syncKeyLightShadow(): void {
    const key = this.sceneLights?.key;
    if (!key) return;
    // v0.9.0 M2: Car is SE(2)-canonicalized at rig origin; lock shadow frustum tightly to 4.5 m envelope.
    key.position.set(6.4, 9.2, 5.6);
    key.target.position.set(0, 0.3, 0);
    if (key.shadow?.camera) {
      key.shadow.camera.left = -RIG_SHADOW_FRUSTUM_HALF_EXTENT;
      key.shadow.camera.right = RIG_SHADOW_FRUSTUM_HALF_EXTENT;
      key.shadow.camera.top = RIG_SHADOW_FRUSTUM_HALF_EXTENT;
      key.shadow.camera.bottom = -RIG_SHADOW_FRUSTUM_HALF_EXTENT;
      key.shadow.camera.near = 2.0;
      key.shadow.camera.far = 20.0;
      key.shadow.camera.updateProjectionMatrix?.();
    }
    key.target.updateMatrixWorld?.();
    key.updateMatrixWorld?.();
  }

  private applyShadowResolution(requested: ShadowResolution): ShadowResolution {
    const clamped = clampShadowResolutionToHardware(requested, this.maxTextureDimension2D);
    const key = this.sceneLights?.key;
    if (key?.shadow?.mapSize) {
      const prevW = key.shadow.mapSize.x ?? 2048;
      const prevH = key.shadow.mapSize.y ?? 2048;
      if (prevW !== clamped || prevH !== clamped) {
        // Three.js r180 WebGPU ShadowNode.renderShadow() resizes its own internal shadowMap
        // render target in-place via `shadowMap.setSize(shadow.mapSize.width, shadow.mapSize.height)`.
        // Manually disposing `key.shadow.map` here would leave ShadowNode holding a destroyed depthTexture.
        key.shadow.mapSize.set(clamped, clamped);
        key.shadow.needsUpdate = true;
      }
    }
    this.effectiveShadowResolution = clamped;
    return clamped;
  }

  /**
   * Applies desktop flagship `GraphicsSettingsV1` (50%-200% Render Scale dynamically clamped
   * against `device.limits.maxTextureDimension2D`, PassNode MSAA+SMAA, `standard`/`highPoly`
   * CNC geometry tier, 1024-8192 shadow map switching, full-res 32-sample GTAO, bloom, FPS cap).
   */
  applyGraphicsSettings(patch: Partial<GraphicsSettingsV1>): GraphicsSettingsV1 {
    if (this.disposed) return { ...this.graphicsSettings };

    const isPresetSwitch =
      patch.preset !== undefined &&
      patch.preset !== 'custom' &&
      patch.preset in GRAPHICS_SETTINGS_PRESETS;
    const mergedInput: Partial<GraphicsSettingsV1> = isPresetSwitch
      ? patch
      : { ...this.graphicsSettings, ...patch };
    const resolved = resolveGraphicsSettings(mergedInput);

    this.graphicsSettings = resolved;
    this.viewportState = {
      ...this.viewportState,
      graphics: { ...resolved },
    };
    this.graphicsOverrideActive = true;
    this.maxTextureDimension2D = detectMaxTextureDimension2D(this.renderer);

    if (resolved.preset === 'performance') {
      this.qualityPreset = 'performance';
    } else if (resolved.preset === 'balanced') {
      this.qualityPreset = 'balanced';
    } else {
      this.qualityPreset = 'ultra';
    }

    this.clampedRenderState = computeClampedRenderResolution(
      this.width,
      this.height,
      this.baseDpr,
      resolved.renderScalePct,
      this.maxTextureDimension2D,
    );

    this.renderer?.setPixelRatio?.(this.clampedRenderState.effectivePixelRatio);
    this.renderer?.setSize?.(this.width, this.height, true);

    this.car?.setGeometryTier?.(resolved.geometryTier);
    this.applyShadowResolution(resolved.shadowResolution);
    this.syncKeyLightShadow();

    if (this.postProcessing?.applyGraphicsSettings) {
      this.postProcessing.setSize(this.width, this.height, this.baseDpr, {
        skipRendererResize: true,
      });
      this.postProcessing.applyGraphicsSettings(resolved, this.maxTextureDimension2D);
    } else if (this.postProcessing) {
      this.postProcessing.setSize(this.width, this.height, this.baseDpr, {
        skipRendererResize: true,
      });
      this.postProcessing.setQualityPreset(this.qualityPreset);
    }

    this.markSceneStructureDirty(true);
    this.markVisualDirty();
    return { ...this.graphicsSettings };
  }

  getGraphicsSettings(): GraphicsSettingsV1 {
    return { ...this.graphicsSettings };
  }

  isGraphicsOverrideActive(): boolean {
    return this.graphicsOverrideActive;
  }

  getTargetFrameIntervalMs(): number {
    return fpsCapToIntervalMs(this.graphicsSettings.fpsCap);
  }

  getGraphicsTelemetry(): GraphicsTelemetryStats {
    this.maxTextureDimension2D = detectMaxTextureDimension2D(this.renderer);
    return {
      backend: this.activeBackend,
      adapterName: this.adapterInfo.name,
      adapterVendor: this.adapterInfo.vendor,
      adapterArchitecture: this.adapterInfo.architecture,
      maxTextureDimension2D: this.maxTextureDimension2D,
      effectiveRenderWidth: this.clampedRenderState.width,
      effectiveRenderHeight: this.clampedRenderState.height,
      effectiveRenderScalePct: this.clampedRenderState.effectiveRenderScalePct,
      clampedByHardwareLimit: this.clampedRenderState.clampedByHardwareLimit,
      shadowResolution: this.effectiveShadowResolution,
      geometryTier: this.car?.getGeometryTier?.() ?? this.graphicsSettings.geometryTier,
      antiAliasing: this.graphicsSettings.antiAliasing,
      gtaoTier: this.graphicsSettings.gtaoTier,
      bloomIntensity: this.graphicsSettings.bloomIntensity,
      fpsCap: this.graphicsSettings.fpsCap,
      targetFrameIntervalMs: this.getTargetFrameIntervalMs(),
      fps: this.rollingFps,
      cpuFrameMs: this.lastStats.cpuFrameMs,
      gpuFrameMs: this.lastStats.gpuFrameMs,
    };
  }

  /**
   * Controls the dual-layer force-visualization X-ray pipeline independently or stacked:
   * - `elasticLayer` (Layer 1): torsion bars, ARBs, dampers, bump stops
   * - `linkageLayer` (Layer 2): 6-rod statically determinate Plücker compression/tension load paths
   */
  setForceLayers(layers: Partial<ForceVisualizationLayers>): ForceVisualizationLayers {
    if (this.disposed) return { ...this.forceLayers };
    this.forceLayersOverrideActive = true;
    this.forceLayers = {
      elasticLayer: layers.elasticLayer ?? this.forceLayers.elasticLayer,
      linkageLayer: layers.linkageLayer ?? this.forceLayers.linkageLayer,
    };
    this.viewportState = {
      ...this.viewportState,
      elasticLayer: this.forceLayers.elasticLayer,
      linkageLayer: this.forceLayers.linkageLayer,
    };
    this.car?.setForceLayers?.(this.forceLayers);
    this.markSceneStructureDirty(true);
    this.markVisualDirty();
    return { ...this.forceLayers };
  }

  getForceLayers(): ForceVisualizationLayers {
    return { ...this.forceLayers };
  }

  getLinkageForces() {
    return this.car?.getLinkageForces?.() ?? [];
  }

  /**
   * Consolidated toggle API for opaque body shell cutaway, part labels, spatial force vectors,
   * and dual-layer force visualization.
   */
  setOverlayVisibility(patch: Partial<RendererOverlayVisibility>): RendererOverlayVisibility {
    if (this.disposed) return this.getOverlayVisibility();
    const hasForceLayerPatch =
      patch.elasticLayer !== undefined || patch.linkageLayer !== undefined;
    if (hasForceLayerPatch) {
      this.forceLayersOverrideActive = true;
      this.forceLayers = {
        elasticLayer: patch.elasticLayer ?? this.forceLayers.elasticLayer,
        linkageLayer: patch.linkageLayer ?? this.forceLayers.linkageLayer,
      };
    }
    const hasOpaqueBodyPatch = patch.opaqueBody !== undefined;
    if (hasOpaqueBodyPatch) {
      this.opaqueBodyOverrideActive = true;
      this.opaqueBody = Boolean(patch.opaqueBody);
    }

    this.viewportState = {
      ...this.viewportState,
      opaqueBody: this.opaqueBody,
      elasticLayer: this.forceLayers.elasticLayer,
      linkageLayer: this.forceLayers.linkageLayer,
      showLabels: patch.showLabels ?? this.viewportState.showLabels,
      showLoads: patch.showLoads ?? this.viewportState.showLoads,
      showTireForces: patch.showTireForces ?? this.viewportState.showTireForces,
      showCG: patch.showCG ?? this.viewportState.showCG,
      showAeroCoP: patch.showAeroCoP ?? this.viewportState.showAeroCoP,
      showAeroFlow: patch.showAeroFlow ?? this.viewportState.showAeroFlow,
    };

    this.syncVisualStateToModules();
    if (hasOpaqueBodyPatch) {
      this.car?.setBodyOpaque?.(this.opaqueBody);
    }
    if (hasForceLayerPatch) {
      this.car?.setForceLayers?.(this.forceLayers);
    }
    this.markSceneStructureDirty(true);
    this.markVisualDirty();
    return this.getOverlayVisibility();
  }

  getOverlayVisibility(): RendererOverlayVisibility {
    return {
      opaqueBody: this.opaqueBody,
      showLabels: this.viewportState.showLabels,
      showLoads: this.viewportState.showLoads,
      showTireForces: this.viewportState.showTireForces,
      showCG: this.viewportState.showCG,
      showAeroCoP: this.viewportState.showAeroCoP,
      showAeroFlow: this.viewportState.showAeroFlow,
      elasticLayer: this.forceLayers.elasticLayer,
      linkageLayer: this.forceLayers.linkageLayer,
    };
  }

  /**
   * Locks State Machine B to the immutable solved `TrackGeometrySnapshot` of the active episode
   * track (`spec`, 7 render `setup` fields, `slope`, `bank`, `venue`). Once locked, uncommitted
   * draft `RigConfigV3` mutations passed to legacy hooks cannot desynchronize rendered geometry.
   */
  setTrackGeometry(snapshot: TrackGeometrySnapshot): TrackGeometrySnapshot {
    if (this.disposed) return this.getTrackGeometry();
    const cloned = cloneTrackGeometrySnapshot(snapshot);
    this.trackGeometryLocked = true;
    this.applyTrackGeometryInternal(cloned);
    return this.getTrackGeometry();
  }

  /**
   * Returns a defensive copy of the active `TrackGeometrySnapshot`.
   */
  getTrackGeometry(): TrackGeometrySnapshot {
    return cloneTrackGeometrySnapshot(this.trackGeometry);
  }

  /**
   * Returns `true` if solved geometry has been explicitly locked via `setTrackGeometry()` or
   * `initialTrackGeometry`.
   */
  isTrackGeometryLocked(): boolean {
    return this.trackGeometryLocked;
  }

  /**
   * Pure read-only State Machine B visual observer setter (`ViewportObserverState`).
   * Controls layers, body opacity, camera preset/projection, FX toggles, units, and graphics
   * with zero physics or timeline side effects.
   */
  setViewportState(
    patch: Partial<ViewportObserverState>,
    options?: { readonly immediateCamera?: boolean },
  ): ViewportObserverState {
    if (this.disposed) return this.getViewportState();
    this.viewportStateLocked = true;

    const hasForceLayerPatch =
      patch.elasticLayer !== undefined || patch.linkageLayer !== undefined;
    if (hasForceLayerPatch) {
      this.forceLayersOverrideActive = true;
      this.forceLayers = {
        elasticLayer: patch.elasticLayer ?? this.forceLayers.elasticLayer,
        linkageLayer: patch.linkageLayer ?? this.forceLayers.linkageLayer,
      };
    }

    const hasOpaqueBodyPatch = patch.opaqueBody !== undefined;
    if (hasOpaqueBodyPatch) {
      this.opaqueBodyOverrideActive = true;
      this.opaqueBody = Boolean(patch.opaqueBody);
    }

    const nextGraphics =
      patch.graphics !== undefined
        ? resolveGraphicsSettings(patch.graphics)
        : this.graphicsSettings;

    this.viewportState = {
      ...this.viewportState,
      ...patch,
      opaqueBody: this.opaqueBody,
      elasticLayer: this.forceLayers.elasticLayer,
      linkageLayer: this.forceLayers.linkageLayer,
      graphics: { ...nextGraphics },
    };

    if (patch.graphics !== undefined) {
      this.applyGraphicsSettings(nextGraphics);
    }

    const immediate = Boolean(options?.immediateCamera);
    if (patch.cameraMode !== undefined && patch.cameraMode !== this.cameraController.mode) {
      this.cameraController.setMode(patch.cameraMode, { immediate });
    }
    if (
      patch.cameraPreset !== undefined &&
      patch.cameraPreset !== null &&
      patch.cameraPreset !== this.cameraController.preset
    ) {
      this.cameraController.setPreset(patch.cameraPreset, { immediate });
    }
    if (
      patch.cameraProjection !== undefined &&
      patch.cameraProjection !== this.cameraController.projection
    ) {
      this.cameraController.setProjection(patch.cameraProjection);
    }

    this.syncVisualStateToModules();
    if (hasOpaqueBodyPatch) {
      this.car?.setBodyOpaque?.(this.opaqueBody);
    }
    if (hasForceLayerPatch) {
      this.car?.setForceLayers?.(this.forceLayers);
    }
    this.markSceneStructureDirty(true);
    this.markVisualDirty();
    return this.getViewportState();
  }

  /**
   * Returns a defensive snapshot of the current pure visual `ViewportObserverState`.
   */
  getViewportState(): ViewportObserverState {
    return {
      opaqueBody: this.opaqueBody,
      elasticLayer: this.forceLayers.elasticLayer,
      linkageLayer: this.forceLayers.linkageLayer,
      showLabels: this.viewportState.showLabels,
      showLoads: this.viewportState.showLoads,
      showTireForces: this.viewportState.showTireForces,
      showCG: this.viewportState.showCG,
      showAeroCoP: this.viewportState.showAeroCoP,
      showAeroFlow: this.viewportState.showAeroFlow,
      cameraMode: this.cameraController.mode,
      cameraPreset: this.cameraController.preset,
      cameraProjection: this.cameraController.projection,
      showBrakeGlow: this.viewportState.showBrakeGlow,
      showSparks: this.viewportState.showSparks,
      showTireMarks: this.viewportState.showTireMarks,
      units: this.viewportState.units,
      graphics: { ...this.graphicsSettings },
    };
  }

  private getChassisWorldMatrix(): THREE.Matrix4 {
    this.roadGroup.updateMatrixWorld?.(true);
    const mat = this.car?.bodyPivot?.matrixWorld;
    if (mat && typeof mat.determinant === 'function') {
      return mat as THREE.Matrix4;
    }
    return this.roadGroup.matrixWorld as THREE.Matrix4;
  }

  private isAnyXrayActive(): boolean {
    return !this.opaqueBody;
  }

  /**
   * Zero-Raycaster analytic 17-OBB subsystem hover query (returns logical SubsystemId or null).
   */
  hoverSubsystem(x: number, y: number): SubsystemId | null {
    if (this.disposed) return null;
    const prev = this.subsystemPicker.getHoveredSubsystem();
    const next = this.subsystemPicker.hoverSubsystem(
      x,
      y,
      this.width,
      this.height,
      this.cameraController.camera,
      this.getChassisWorldMatrix(),
      this.isAnyXrayActive(),
    );
    if (next !== prev) {
      this.markVisualDirty();
    }
    return next;
  }

  /**
   * Zero-Raycaster analytic 17-OBB subsystem click pick (returns logical SubsystemId or null).
   */
  pickSubsystem(x: number, y: number): SubsystemId | null {
    if (this.disposed) return null;
    const prev = this.subsystemPicker.getSelectedSubsystem();
    const next = this.subsystemPicker.pickSubsystem(
      x,
      y,
      this.width,
      this.height,
      this.cameraController.camera,
      this.getChassisWorldMatrix(),
      this.isAnyXrayActive(),
    );
    if (next !== prev) {
      this.markVisualDirty();
    }
    return next;
  }

  getHoveredSubsystem(): SubsystemId | null {
    return this.subsystemPicker.getHoveredSubsystem();
  }

  getSelectedSubsystem(): SubsystemId | null {
    return this.subsystemPicker.getSelectedSubsystem();
  }

  getSubsystemObbs(): readonly SubsystemObb[] {
    return this.subsystemPicker.getObbs();
  }

  getPickingStats(): PickingStats {
    return this.subsystemPicker.getStats();
  }

  getLastCanonicalFrame(): CanonicalFrameSlot | null {
    return this.lastCanonicalSlot;
  }

  getLastCanonicalMeta(): Readonly<CanonicalizedFrameMeta> {
    return this.canonicalizer.getLastMeta();
  }

  setQualityPreset(preset: QualityPreset): void {
    if (this.disposed) return;
    this.qualityPreset = preset;
    this.graphicsOverrideActive = false;
    this.markSceneStructureDirty(true);
    this.maxTextureDimension2D = detectMaxTextureDimension2D(this.renderer);
    const dpr = Math.min(this.baseDpr, getQualityDprCap(preset));
    this.clampedRenderState = computeClampedRenderResolution(
      this.width,
      this.height,
      dpr,
      100,
      this.maxTextureDimension2D,
    );
    this.renderer?.setPixelRatio?.(this.clampedRenderState.effectivePixelRatio);
    if (this.postProcessing) {
      this.postProcessing.setSize(this.width, this.height, this.baseDpr, {
        skipRendererResize: true,
      });
      this.postProcessing.setQualityPreset(preset);
    }
    this.markVisualDirty();
  }

  resize(width: number, height: number, dpr = this.baseDpr): void {
    if (this.disposed) return;
    this.width = Math.max(1, Math.round(Number.isFinite(width) ? width : this.width));
    this.height = Math.max(1, Math.round(Number.isFinite(height) ? height : this.height));
    this.baseDpr = dpr;
    this.maxTextureDimension2D = detectMaxTextureDimension2D(this.renderer);
    if (this.graphicsOverrideActive) {
      this.clampedRenderState = computeClampedRenderResolution(
        this.width,
        this.height,
        this.baseDpr,
        this.graphicsSettings.renderScalePct,
        this.maxTextureDimension2D,
      );
    } else {
      const cappedDpr = Math.min(dpr, getQualityDprCap(this.qualityPreset));
      this.clampedRenderState = computeClampedRenderResolution(
        this.width,
        this.height,
        cappedDpr,
        100,
        this.maxTextureDimension2D,
      );
    }
    this.renderer?.setPixelRatio?.(this.clampedRenderState.effectivePixelRatio);
    this.renderer?.setSize?.(this.width, this.height, true);
    this.cameraController.setViewportSize(this.width, this.height);
    this.postProcessing?.setSize(this.width, this.height, this.baseDpr, {
      skipRendererResize: true,
    });
    this.markVisualDirty();
  }

  private syncVenueEnvironment(_venue: Venue): void {
    // v0.9.0 M2: single rolling-drum / 7-post rig studio environment, zero fog.
    this.sceneBackdrop?.setVenue('rig');
    this.postProcessing?.setVenue?.('rig');
    this.scene.fog = null;
  }

  private syncVisualStateToModules(): void {
    const carView: ViewV3 & {
      opaqueBody: boolean;
      elasticLayer: boolean;
      linkageLayer: boolean;
    } = {
      units: this.viewportState.units,
      xray: !this.opaqueBody,
      showLoads: this.viewportState.showLoads,
      showTireForces: this.viewportState.showTireForces,
      showAeroCoP: this.viewportState.showAeroCoP,
      showCG: this.viewportState.showCG,
      showLabels: this.viewportState.showLabels,
      showParts: this.showParts,
      showTires: this.showTires,
      cameraMode: this.cameraController.mode,
      playbackRate: 1,
      renderBackend: this.requestedBackend,
      qualityPreset: this.qualityPreset,
      showBrakeGlow: this.viewportState.showBrakeGlow,
      showSparks: this.viewportState.showSparks,
      showTireMarks: this.viewportState.showTireMarks,
      showAeroFlow: this.viewportState.showAeroFlow,
      opaqueBody: this.opaqueBody,
      elasticLayer: this.forceLayers.elasticLayer,
      linkageLayer: this.forceLayers.linkageLayer,
    };
    this.car?.applyView(carView);
    if (this.opaqueBodyOverrideActive) {
      this.car?.setBodyOpaque?.(this.opaqueBody);
    }
    if (this.forceLayersOverrideActive) {
      const carLayers = this.car?.getForceLayers?.();
      if (
        !carLayers ||
        carLayers.elasticLayer !== this.forceLayers.elasticLayer ||
        carLayers.linkageLayer !== this.forceLayers.linkageLayer
      ) {
        this.car?.setForceLayers?.(this.forceLayers);
      }
    }
    this.venue?.applyView(this.viewportState);
    this.fx?.applyView(this.viewportState);
    if (this.materials && this.fx) {
      this.materials.setBrakeGlowHook(this.fx.getBrakeGlowHook());
    }
  }

  private applyTrackGeometryInternal(snapshot: TrackGeometrySnapshot): void {
    this.trackGeometry = snapshot;
    const specChanged = !specsEqual(this.appliedSpec, snapshot.spec);
    const setupChanged = !setupRenderSnapshotsEqual(this.appliedSetup, snapshot.setup);
    const venueChanged = this.appliedVenue !== snapshot.venue;
    const slopeBankChanged =
      !Object.is(this.appliedSlope, snapshot.slope) ||
      !Object.is(this.appliedBank, snapshot.bank);

    this.appliedSpec = { ...snapshot.spec };
    this.appliedSetup = { ...snapshot.setup };
    this.appliedVenue = snapshot.venue;

    if (specChanged || setupChanged) {
      if (this.car?.setTrackGeometry) {
        this.car.setTrackGeometry(snapshot);
      } else {
        this.car?.updateDims(snapshot.spec);
      }
      if (specChanged) {
        this.postProcessing?.updateDims?.(snapshot.spec);
        if (this.car) {
          this.cameraController.setMechanicsAnchors(this.car.getMechanicsPoints());
        }
      }
      this.subsystemPicker.updateFromSnapshot(snapshot);
    }
    this.fx?.setTrackGeometry?.(snapshot);
    this.syncRoadSlopeBank(snapshot.slope, snapshot.bank);
    this.cameraController.setVenue(snapshot.venue);
    if (venueChanged) {
      this.syncVenueEnvironment(snapshot.venue);
    }
    this.syncKeyLightShadow();
    if (specChanged || setupChanged || venueChanged || slopeBankChanged) {
      this.markSceneStructureDirty(true);
      this.markVisualDirty();
    }
  }

  applyConfig(config: RigConfigV3): void {
    if (this.disposed) return;
    if (!this.trackGeometryLocked) {
      const snapshot = createTrackGeometrySnapshot(config);
      this.trackGeometry = snapshot;
      this.appliedSpec = { ...snapshot.spec };
      this.appliedSetup = { ...snapshot.setup };
      this.appliedVenue = snapshot.venue;
      if (this.car?.setTrackGeometry) {
        this.car.setTrackGeometry(snapshot);
      } else {
        this.car?.updateDims(snapshot.spec);
      }
      this.postProcessing?.updateDims?.(snapshot.spec);
      this.subsystemPicker.updateFromSnapshot(snapshot);
      if (this.car) {
        this.cameraController.setMechanicsAnchors(this.car.getMechanicsPoints());
      }
      this.fx?.setTrackGeometry?.(snapshot);
      this.syncRoadSlopeBank(snapshot.slope, snapshot.bank);
      this.cameraController.setVenue(snapshot.venue);
      this.syncVenueEnvironment(snapshot.venue);
      this.syncKeyLightShadow();
    }
    if (!this.viewportStateLocked) {
      this.applyView(config.view);
    }
    this.markSceneStructureDirty(true);
    this.markVisualDirty();
  }

  applyView(view: ViewV3): void {
    if (this.disposed) return;
    this.appliedView = { ...view };
    this.showTires = view.showTires !== false;
    this.showParts = view.showParts !== false;
    if (!this.graphicsOverrideActive && view.qualityPreset !== this.qualityPreset) {
      this.setQualityPreset(view.qualityPreset);
    }
    if (view.cameraMode !== this.cameraController.mode) {
      this.cameraController.setMode(view.cameraMode);
    }
    if (!this.opaqueBodyOverrideActive) {
      this.opaqueBody = !Boolean(view.xray);
    }
    this.viewportState = {
      ...this.viewportState,
      opaqueBody: this.opaqueBody,
      elasticLayer: this.forceLayers.elasticLayer,
      linkageLayer: this.forceLayers.linkageLayer,
      showLabels: Boolean(view.showLabels),
      showLoads: Boolean(view.showLoads),
      showTireForces: Boolean(view.showTireForces),
      showCG: Boolean(view.showCG),
      showAeroCoP: Boolean(view.showAeroCoP),
      showAeroFlow: Boolean(view.showAeroFlow),
      cameraMode: view.cameraMode,
      showBrakeGlow: Boolean(view.showBrakeGlow),
      showSparks: Boolean(view.showSparks),
      showTireMarks: Boolean(view.showTireMarks),
      units: view.units,
      graphics: { ...this.graphicsSettings },
    };
    this.syncVisualStateToModules();
    this.markSceneStructureDirty(true);
    this.markVisualDirty();
  }

  async renderFrame(
    frame: FrameView | FrameTelemetryInput | null,
    wallDtS: number,
    configOrOptions?: RigConfigV3 | RenderFrameOptions | null,
    options?: RenderFrameOptions,
  ): Promise<RenderFrameStats> {
    if (this.disposed) {
      throw new Error('RendererEngine is disposed');
    }

    await this.waitForBackendReady();

    const legacyConfig = isRigConfigV3(configOrOptions) ? configOrOptions : null;
    const renderOpts: RenderFrameOptions | undefined = legacyConfig
      ? options
      : ((configOrOptions as RenderFrameOptions | null | undefined) ?? options);

    if (this.contextLost || this.contextRecovering || !this.renderer) {
      this.lastStats = {
        ...this.lastStats,
        backend: this.activeBackend,
        qualityPreset: this.qualityPreset,
        drawCalls: 0,
        mainSceneDrawCalls: 0,
        shadowDrawCalls: 0,
        postProcessingPasses: 0,
        drawCallBreakdown: {
          mainScene: 0,
          shadow: 0,
          postProcessing: 0,
          total: 0,
        },
        triangles: 0,
        gpuFrameMs: null,
        cpuFrameMs: 0,
        lifecycle: this.lifecycle.getStats(),
      };
      return this.lastStats;
    }

    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const safeWallDtS = Number.isFinite(wallDtS) && wallDtS > 0 ? wallDtS : 0;

    if (renderOpts?.trackGeometry) {
      this.setTrackGeometry(renderOpts.trackGeometry);
    } else if (legacyConfig) {
      // Legacy compatibility path ONLY when TrackGeometrySnapshot is NOT locked.
      // Once locked via setTrackGeometry(), uncommitted draft RigConfigV3 changes are strictly ignored.
      if (!this.trackGeometryLocked) {
        const nextSnapshot = createTrackGeometrySnapshot(legacyConfig);
        this.applyTrackGeometryInternal(nextSnapshot);
      }
      if (!this.viewportStateLocked && !viewsEqual(this.appliedView, legacyConfig.view)) {
        this.applyView(legacyConfig.view);
      }
    }

    const activeGeometry = this.trackGeometry;
    const hasExplicitSimAdvance =
      typeof renderOpts?.simAdvanceS === 'number' && Number.isFinite(renderOpts.simAdvanceS);
    const explicitSimAdvanceS = hasExplicitSimAdvance ? (renderOpts!.simAdvanceS as number) : undefined;
    const seekDiscontinuity = Boolean(renderOpts?.seekDiscontinuity);
    const steadyTrimFlowPreview = Boolean(renderOpts?.steadyTrimFlowPreview);
    let cameraSimAdvanceS =
      explicitSimAdvanceS !== undefined ? Math.max(0, explicitSimAdvanceS) : 0;

    const applyPayload = (
      rawCore: Float64Array,
      rawExtension: Float64Array,
      seq: number,
      simTime: number,
    ): CanonicalFrameSlot | null => {
      if (!isFramePoseFinite(rawCore)) {
        return null;
      }

      const prevSimTime = this.lastSimTime;
      const validSimTime = Number.isFinite(simTime);
      if (validSimTime) {
        if (explicitSimAdvanceS === undefined) {
          cameraSimAdvanceS = prevSimTime !== null ? Math.max(0, simTime - prevSimTime) : 0;
        }
        this.lastSimTime = simTime;
      }
      this.lastFrameSeq = Number.isFinite(seq) ? seq : this.lastFrameSeq;

      // v0.9.0 M2: Single uniform SE(2) planar rigid inverse transform at RendererEngine entry
      // using a preallocated double-buffered (core, extension) pair (zero per-frame heap alloc).
      const canonical = this.canonicalizer.canonicalize(rawCore, rawExtension);
      this.lastCanonicalSlot = canonical;
      const core = canonical.core;
      const extension = canonical.extension;

      this.car?.applyFrame(core, extension, activeGeometry);
      this.venue?.applyFrame(core, extension, activeGeometry.spec);

      // Derive steering angle strictly from solved front wheel quaternions in core (never config.input.steerDeg).
      const steerRad = extractFrontSteerRadFromFrame(core);
      const csOpts = this.contactShadowOptsScratch;
      csOpts.extension = extension;
      csOpts.spec = activeGeometry.spec;
      csOpts.steerRad = steerRad;
      this.contactShadowViewScratch.showTires = this.showTires;
      this.postProcessing?.updateContactShadows(
        core,
        this.contactShadowViewScratch,
        'rig',
        csOpts,
      );

      // Canonicalized chassis is anchored at rig origin (0, CAMERA_CAR_REF_Y, 0) with heading yaw = 0.
      _carWorldTmp.set(0, CAMERA_CAR_REF_Y, 0);
      this.roadGroup.localToWorld(_carWorldTmp);
      this.lastCarWorld.copy(_carWorldTmp);

      const rq = this.roadGroup.quaternion;
      this.carPosePosScratch[0] = _carWorldTmp.x;
      this.carPosePosScratch[1] = _carWorldTmp.y;
      this.carPosePosScratch[2] = _carWorldTmp.z;
      this.carPoseRoadQuatScratch[0] = rq.x;
      this.carPoseRoadQuatScratch[1] = rq.y;
      this.carPoseRoadQuatScratch[2] = rq.z;
      this.carPoseRoadQuatScratch[3] = rq.w;
      this.cameraController.setCarPose(
        this.carPosePosScratch,
        0,
        this.carPoseRoadQuatScratch,
      );
      return canonical;
    };

    const fxOpts = this.fxUpdateOptsScratch;
    fxOpts.simAdvanceS = explicitSimAdvanceS;
    fxOpts.seekDiscontinuity = seekDiscontinuity;
    fxOpts.wallDtS = safeWallDtS;
    fxOpts.steadyTrimFlowPreview = steadyTrimFlowPreview;

    if (frame) {
      if ('read' in frame && typeof frame.read === 'function') {
        frame.read((core, extension) => {
          const canonical = applyPayload(core, extension, frame.frameSeq, frame.simTime);
          if (canonical && this.fx) {
            const fxInput = this.fxFrameInputScratch;
            fxInput.frameSeq = frame.frameSeq;
            fxInput.simTime = frame.simTime;
            fxInput.core = canonical.core;
            fxInput.extension = canonical.extension;
            this.fx.update(fxInput, safeWallDtS, activeGeometry, this.car?.fxAnchors, fxOpts);
          }
        });
      } else {
        const snapshot = frame as FrameTelemetryInput;
        const canonical = applyPayload(
          snapshot.core,
          snapshot.extension,
          snapshot.frameSeq,
          snapshot.simTime,
        );
        if (canonical && this.fx) {
          const fxInput = this.fxFrameInputScratch;
          fxInput.frameSeq = snapshot.frameSeq;
          fxInput.simTime = snapshot.simTime;
          fxInput.core = canonical.core;
          fxInput.extension = canonical.extension;
          this.fx.update(fxInput, safeWallDtS, activeGeometry, this.car?.fxAnchors, fxOpts);
        }
      }
    }

    const fxActiveDraws = this.fx
      ? (typeof this.fx.getActiveDrawCalls === 'function'
          ? this.fx.getActiveDrawCalls()
          : this.fx.getStats().activeDrawCalls)
      : 0;
    if (fxActiveDraws !== this.lastFxActiveDrawCalls) {
      this.lastFxActiveDrawCalls = fxActiveDraws;
      this.drawCallsDirty = true;
    }

    this.syncKeyLightShadow();
    this.cameraController.update(safeWallDtS, cameraSimAdvanceS);

    const renderedCameraRevision = this.cameraController.getPoseRevision();
    const renderedVisualRevision = this.visualRevision;

    // Reset per-frame renderer info baseline before manual renderFrame() submission so
    // renderer.info.render.drawCalls and triangles strictly report this single frame.
    const info = this.renderer?.info;
    const preInfoRender = info?.render;
    const hasInfoReset = typeof info?.reset === 'function';
    if (hasInfoReset) {
      info.reset();
    }
    const preDrawCalls =
      typeof preInfoRender?.drawCalls === 'number' ? preInfoRender.drawCalls : null;
    const preTriangles =
      typeof preInfoRender?.triangles === 'number' ? preInfoRender.triangles : null;

    await this.renderCurrentScene();

    const fxStats = this.fx?.getStats() ?? DEFAULT_FX_STATS;
    this.lastRenderedCameraRevision = renderedCameraRevision;
    this.lastRenderedVisualRevision = renderedVisualRevision;
    this.lastSteadyTrimPreviewActive = Boolean(
      steadyTrimFlowPreview && fxStats.activeStreamlines > 0,
    );

    const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (this.lastRenderStampMs !== null) {
      const frameDeltaMs = t1 - this.lastRenderStampMs;
      if (frameDeltaMs > 0.25 && frameDeltaMs < 2000) {
        const instFps = 1000 / frameDeltaMs;
        this.rollingFps = this.rollingFps > 0 ? this.rollingFps * 0.85 + instFps * 0.15 : instFps;
      }
    }
    this.lastRenderStampMs = t1;
    const timing = this.postProcessing?.getTimingStats();
    const postInfoRender = this.renderer?.info?.render;

    this.refreshDrawCallCountsIfDirty();
    const mainSceneDrawCalls = this.cachedMainSceneDrawCalls;
    const shadowDrawCalls = this.cachedShadowDrawCalls;
    const postProcessingPasses = this.postProcessing?.getPassCount?.() ?? 0;

    let singleFrameDrawCalls: number;
    if (typeof postInfoRender?.drawCalls === 'number') {
      if (hasInfoReset) {
        singleFrameDrawCalls = postInfoRender.drawCalls;
      } else if (preDrawCalls !== null && postInfoRender.drawCalls > preDrawCalls) {
        singleFrameDrawCalls = postInfoRender.drawCalls - preDrawCalls;
      } else {
        singleFrameDrawCalls = postInfoRender.drawCalls;
      }
    } else {
      singleFrameDrawCalls = mainSceneDrawCalls + shadowDrawCalls + postProcessingPasses;
    }

    let singleFrameTriangles = 0;
    if (typeof postInfoRender?.triangles === 'number') {
      if (hasInfoReset) {
        singleFrameTriangles = postInfoRender.triangles;
      } else if (preTriangles !== null && postInfoRender.triangles > preTriangles) {
        singleFrameTriangles = postInfoRender.triangles - preTriangles;
      } else {
        singleFrameTriangles = postInfoRender.triangles;
      }
    }

    this.lastStats = {
      frameSeq: this.lastFrameSeq,
      simTime: this.lastSimTime,
      backend: this.activeBackend,
      qualityPreset: this.qualityPreset,
      drawCalls: singleFrameDrawCalls,
      mainSceneDrawCalls,
      shadowDrawCalls,
      postProcessingPasses,
      drawCallBreakdown: {
        mainScene: mainSceneDrawCalls,
        shadow: shadowDrawCalls,
        postProcessing: postProcessingPasses,
        total: singleFrameDrawCalls,
      },
      triangles: singleFrameTriangles,
      gpuFrameMs: timing?.gpuFrameMs ?? null,
      cpuFrameMs: timing?.cpuSubmitMs ?? Math.max(0, t1 - t0),
      fxStats,
      lifecycle: this.lifecycle.getStats(),
    };
    return this.lastStats;
  }

  private async renderCurrentScene(): Promise<void> {
    if (this.disposed || this.contextLost || this.contextRecovering || !this.renderer) {
      return;
    }
    const submit = async (): Promise<void> => {
      if (this.postProcessing) {
        await this.postProcessing.render(this.scene, this.cameraController.camera);
      } else {
        const releaseHook = installOrthoBackgroundHook(this.renderer);
        try {
          if (typeof this.renderer?.renderAsync === 'function') {
            await this.renderer.renderAsync(this.scene, this.cameraController.camera);
          } else if (typeof this.renderer?.render === 'function') {
            this.renderer.render(this.scene, this.cameraController.camera);
          }
        } finally {
          releaseHook();
        }
      }
    };
    const task = submit();
    this.inFlightRender = task;
    try {
      await task;
    } finally {
      if (this.inFlightRender === task) {
        this.inFlightRender = null;
      }
    }
  }

  private static canvasToBlob(
    canvas: HTMLCanvasElement,
    mimeType: string,
    quality?: number,
  ): Promise<Blob> {
    if (typeof canvas.toBlob !== 'function') {
      return Promise.reject(new Error('Canvas.toBlob is unavailable in this runtime'));
    }
    return new Promise<Blob>((resolve, reject) => {
      try {
        canvas.toBlob(
          (blob) => {
            if (blob) {
              resolve(blob);
            } else {
              reject(new Error(`Failed to encode captured frame as ${mimeType}`));
            }
          },
          mimeType,
          quality,
        );
      } catch (err) {
        reject(err);
      }
    });
  }

  /**
   * On-demand frame capture compatible with `preserveDrawingBuffer: false` on both WebGPU and WebGL2.
   * Renders the current scene and snapshots pixels synchronously in the same turn before swap.
   */
  async captureFrameCanvas(options?: CaptureFrameOptions): Promise<HTMLCanvasElement> {
    if (this.disposed) {
      throw new Error('RendererEngine is disposed');
    }
    await this.waitForBackendReady();
    const source = this.getCanvas();
    if (!source) {
      throw new Error('Renderer canvas is unavailable');
    }
    if (!options?.skipRender) {
      await this.renderCurrentScene();
      if (this.disposed) {
        throw new Error('RendererEngine is disposed');
      }
    }
    const activeSource = this.getCanvas() ?? source;
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
      throw new Error('Cannot capture frame canvas: document.createElement is unavailable');
    }
    const effectiveDpr = Math.min(this.baseDpr, getQualityDprCap(this.qualityPreset));
    const srcW = Math.max(1, Number(activeSource.width) || Math.round(this.width * effectiveDpr));
    const srcH = Math.max(1, Number(activeSource.height) || Math.round(this.height * effectiveDpr));
    const dstW = Math.max(1, Math.round(options?.width ?? srcW));
    const dstH = Math.max(1, Math.round(options?.height ?? srcH));

    const target = document.createElement('canvas');
    target.width = dstW;
    target.height = dstH;
    const ctx = target.getContext('2d');
    if (!ctx) {
      throw new Error('Cannot capture frame canvas: 2D context is unavailable');
    }
    ctx.drawImage(activeSource, 0, 0, dstW, dstH);
    return target;
  }

  /**
   * On-demand encoded Blob capture compatible with `preserveDrawingBuffer: false` on WebGPU and WebGL2.
   */
  async captureFrameBlob(
    mimeType = 'image/png',
    quality?: number,
    options?: CaptureFrameOptions,
  ): Promise<Blob> {
    if (this.disposed) {
      throw new Error('RendererEngine is disposed');
    }
    await this.waitForBackendReady();
    const source = this.getCanvas();
    if (!source) {
      throw new Error('Renderer canvas is unavailable');
    }
    if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
      const snapshot = await this.captureFrameCanvas(options);
      try {
        return await RendererEngine.canvasToBlob(snapshot, mimeType, quality);
      } finally {
        snapshot.width = 0;
        snapshot.height = 0;
      }
    }
    if (!options?.skipRender) {
      await this.renderCurrentScene();
      if (this.disposed) {
        throw new Error('RendererEngine is disposed');
      }
    }
    return RendererEngine.canvasToBlob(this.getCanvas() ?? source, mimeType, quality);
  }

  getStats(): RenderFrameStats {
    return {
      ...this.lastStats,
      lifecycle: this.lifecycle.getStats(),
    };
  }

  getLastFrameStats(): RenderFrameStats {
    return this.getStats();
  }

  getPendingDisposePromise(): Promise<void> {
    return this.pendingDisposePromise;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detachRendererRecoveryHandlers(this.renderer);
    if (this.sceneStructureListenerCleanup) {
      this.sceneStructureListenerCleanup();
      this.sceneStructureListenerCleanup = null;
    }
    const pendingRender = this.inFlightRender;
    this.inFlightRender = null;
    this.contextLost = false;
    this.contextRecovering = false;
    this.recoveringFromRenderer = null;
    this.pendingRecovery = null;

    const pendingTimestamp = this.postProcessing?.getPendingTimestampPromise?.() ?? null;
    this.fx?.dispose();
    this.fx = null;
    this.postProcessing?.dispose();
    this.postProcessing = null;
    this.venue?.dispose();
    this.venue = null;
    this.car?.dispose();
    this.car = null;
    this.materials?.dispose();
    this.materials = null;
    this.cameraController.dispose();
    if (this.sceneLights) {
      this.sceneLights.unmount(this.scene);
      this.sceneLights.dispose(this.lifecycle);
      this.sceneLights = null;
    }
    if (this.sceneBackdrop) {
      if (this.scene.backgroundNode === this.sceneBackdrop.backgroundNode) {
        this.scene.backgroundNode = null;
      }
      this.sceneBackdrop.dispose();
      this.sceneBackdrop = null;
    }
    this.scene.environmentNode = null;
    this.scene.background = null;
    this.scene.fog = null;
    this.roadGroup?.clear?.();
    this.scene.clear?.();
    this.studioEnv.dispose();
    if (this.ownsAssets) {
      this.assets.dispose();
    }
    this.lifecycle.dispose();

    const dom = this.renderer?.domElement;
    if (dom && dom.parentNode === this.container) {
      this.container.removeChild(dom);
    }
    this.pendingDisposePromise = RendererEngine.disposeRendererGracefully(
      this.renderer,
      [pendingRender, pendingTimestamp],
    );
    this.renderer = null;
  }
}

export { RendererEngine as FS01Renderer };

export async function createRendererEngine(
  options: RendererEngineCreateOptions,
): Promise<RendererEngine> {
  return RendererEngine.create(options);
}
