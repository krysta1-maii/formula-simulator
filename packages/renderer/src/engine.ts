import * as THREE from 'three/webgpu';
import {
  CORE_FRAME_OFFSETS,
  DEFAULT_GRAPHICS_SETTINGS,
  GRAPHICS_SETTINGS_PRESETS,
  computeFpsCapIntervalMs,
  createDefaultDisplayPreferences,
  createDefaultSceneOverlays,
  resolveGraphicsSettings,
  type CameraAnchorAlignmentState,
  type CameraAnchorId,
  type CameraPoseSnapshotV1,
  type CameraPoseV1,
  type CameraProjectionMode,
  type CompiledChassisDimsV1,
  type CompiledCornerHardpointsV1,
  type CompiledInboardCartridgeV1,
  type DisplayPreferencesV1,
  type FpsCapMode,
  type GraphicsSettingsV1,
  type QualityPreset,
  type RenderBackend,
  type SceneOverlaysV1,
  type ShadowResolution,
  type SubsystemId,
  type TrackGeometrySnapshot,
  type TrackSetupRenderSnapshot,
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
import {
  cloneTrackGeometrySnapshot,
  createDefaultTrackGeometrySnapshot,
} from './suspension';
import { createVenue, type VenueHandle } from './venue';
import type {
  CameraPoseChangeListener,
  CaptureFrameOptions,
  CarAssemblyHandle,
  CarOverlayView,
  DrawCallBreakdown,
  ForceVisualizationLayers,
  FrameTelemetryInput,
  FxControllerHandle,
  FxStats,
  FxToggleView,
  GraphicsTelemetryStats,
  LifecycleTrackerLike,
  LoadedR2Assets,
  PbrMaterialLibrary,
  PostProcessingHandle,
  ProjectedScreenPoint,
  RenderFrameOptions,
  RenderFrameStats,
  RendererContextLifecycleEvent,
  RendererInitOptions,
  RendererOverlayVisibility,
  SceneProbeResult,
  StudioEnvSampleHook,
  SuspensionPackagingProbeResult,
  Vec3Like,
  WaitForGpuFrameFenceOptions,
} from './types';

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

export const RIG_SHADOW_FRUSTUM_HALF_EXTENT = 2.25;

export const fpsCapToIntervalMs: (fpsCap: FpsCapMode) => number = computeFpsCapIntervalMs;

export function detectMaxTextureDimension2D(renderer: any): number {
  const gpuLimit = renderer?.backend?.device?.limits?.maxTextureDimension2D;
  if (typeof gpuLimit === 'number' && Number.isFinite(gpuLimit) && gpuLimit >= 256) {
    return Math.floor(gpuLimit);
  }
  const glLimit = renderer?.capabilities?.maxTextureSize;
  if (typeof glLimit === 'number' && Number.isFinite(glLimit) && glLimit >= 256) {
    return Math.floor(glLimit);
  }
  const glParam = renderer?.backend?.gl?.getParameter?.(0x0d33);
  if (typeof glParam === 'number' && Number.isFinite(glParam) && glParam >= 256) {
    return Math.floor(glParam);
  }
  return 8192;
}

function clampShadowResolutionToHardware(
  requested: ShadowResolution,
  maxTextureDimension2D: number,
): ShadowResolution {
  const safeRequested =
    typeof requested === 'number' && Number.isFinite(requested) ? requested : 2048;
  const safeMax = Number.isFinite(maxTextureDimension2D) ? maxTextureDimension2D : 8192;
  const limit = Math.max(1024, safeMax);
  if (safeRequested <= limit) return safeRequested as ShadowResolution;
  if (limit >= 4096) return 4096;
  if (limit >= 2048) return 2048;
  return 1024;
}

function graphicsSettingsForQualityPreset(preset: QualityPreset): GraphicsSettingsV1 {
  const tier =
    preset === 'performance' ? 'performance' : preset === 'balanced' ? 'balanced' : 'high';
  return resolveGraphicsSettings(GRAPHICS_SETTINGS_PRESETS[tier]);
}

function readGpuAdapterInfo(
  renderer: any,
  backend: 'webgpu' | 'webgl2',
  probedFallbackAdapter = false,
): { name: string; vendor: string; architecture: string; isFallbackAdapter: boolean } {
  const info =
    renderer?.backend?.device?.adapterInfo ??
    renderer?.backend?.adapter?.info ??
    null;
  const infoFallback = Boolean(
    info && typeof info === 'object' && 'isFallbackAdapter' in info && info.isFallbackAdapter,
  );
  const adapterFallback = Boolean(
    renderer?.backend?.adapter?.isFallbackAdapter,
  );
  const isFallbackAdapter = Boolean(probedFallbackAdapter || infoFallback || adapterFallback);
  if (info && typeof info === 'object') {
    const desc = typeof info.description === 'string' && info.description.trim() ? info.description.trim() : '';
    const device = typeof info.device === 'string' && info.device.trim() ? info.device.trim() : '';
    const vendor = typeof info.vendor === 'string' && info.vendor.trim() ? info.vendor.trim() : 'Unknown';
    const architecture =
      typeof info.architecture === 'string' && info.architecture.trim() ? info.architecture.trim() : '';
    const name = desc || device || (vendor !== 'Unknown' ? `${vendor} ${architecture}`.trim() : 'WebGPU Adapter');
    return { name, vendor, architecture, isFallbackAdapter };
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
          isFallbackAdapter,
        };
      }
    } catch {
    }
  }
  return {
    name: backend === 'webgpu' ? 'WebGPU Adapter' : 'WebGL2 Renderer',
    vendor: 'Unknown',
    architecture: backend,
    isFallbackAdapter,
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

export function createSceneLights(lifecycle?: LifecycleTrackerLike): SceneLightsRig {
  const hemi = new THREE.HemisphereLight(0xa4bee0, 0x384d6b, 0.34);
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

export function extractBodyYawRad(qw: number, qx: number, qy: number, qz: number): number {
  if (!Number.isFinite(qw) || !Number.isFinite(qx) || !Number.isFinite(qy) || !Number.isFinite(qz)) {
    return 0;
  }
  const lenSq = qw * qw + qx * qx + qy * qy + qz * qz;
  if (!Number.isFinite(lenSq) || lenSq < 1e-12) {
    return 0;
  }
  const inv = 1 / Math.sqrt(lenSq);
  const nw = qw * inv;
  const nx = qx * inv;
  const ny = qy * inv;
  const nz = qz * inv;
  const sinyCosp = 2 * (nw * ny - nz * nx);
  const cosyCosp = 1 - 2 * (ny * ny + nz * nz);
  const yaw = Math.atan2(sinyCosp, cosyCosp);
  return Number.isFinite(yaw) ? yaw : 0;
}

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
  const bqw = core[bqOff];
  const bqx = core[bqOff + 1];
  const bqy = core[bqOff + 2];
  const bqz = core[bqOff + 3];
  if (
    !Number.isFinite(bqw) ||
    !Number.isFinite(bqx) ||
    !Number.isFinite(bqy) ||
    !Number.isFinite(bqz)
  ) {
    return false;
  }
  const bqLenSq = bqw! * bqw! + bqx! * bqx! + bqy! * bqy! + bqz! * bqz!;
  if (!Number.isFinite(bqLenSq)) return false;

  const wpOff = CORE_FRAME_OFFSETS.wheel_pos;
  for (let i = 0; i < 12; i += 1) {
    if (!Number.isFinite(core[wpOff + i])) return false;
  }

  const wqOff = CORE_FRAME_OFFSETS.wheel_quat;
  for (let i = 0; i < 16; i += 1) {
    if (!Number.isFinite(core[wqOff + i])) return false;
  }

  const crOff = CORE_FRAME_OFFSETS.contact_road;
  for (let i = 0; i < 12; i += 1) {
    if (!Number.isFinite(core[crOff + i])) return false;
  }

  return true;
}

function vec3Equal(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): boolean {
  return Object.is(a[0], b[0]) && Object.is(a[1], b[1]) && Object.is(a[2], b[2]);
}

function dimsEqual(
  a: CompiledChassisDimsV1 | null,
  b: CompiledChassisDimsV1,
): boolean {
  if (!a) return false;
  return (
    Object.is(a.wheelbase, b.wheelbase) &&
    Object.is(a.trackFront, b.trackFront) &&
    Object.is(a.trackRear, b.trackRear) &&
    Object.is(a.frontAxleX, b.frontAxleX) &&
    Object.is(a.rearAxleX, b.rearAxleX) &&
    Object.is(a.wheelRadius, b.wheelRadius) &&
    Object.is(a.tireWidthF, b.tireWidthF) &&
    Object.is(a.tireWidthR, b.tireWidthR)
  );
}

function cornerHardpointsEqual(
  a: CompiledCornerHardpointsV1,
  b: CompiledCornerHardpointsV1,
): boolean {
  return (
    a.key === b.key &&
    a.front === b.front &&
    a.zSign === b.zSign &&
    vec3Equal(a.lowerFrontInner, b.lowerFrontInner) &&
    vec3Equal(a.lowerRearInner, b.lowerRearInner) &&
    vec3Equal(a.upperFrontInner, b.upperFrontInner) &&
    vec3Equal(a.upperRearInner, b.upperRearInner) &&
    vec3Equal(a.tieRodInner, b.tieRodInner) &&
    vec3Equal(a.rockerPivot, b.rockerPivot) &&
    vec3Equal(a.damperInner, b.damperInner) &&
    vec3Equal(a.diffInner, b.diffInner) &&
    vec3Equal(a.lowerBallJoint, b.lowerBallJoint) &&
    vec3Equal(a.upperBallJoint, b.upperBallJoint) &&
    vec3Equal(a.tieRodBallJoint, b.tieRodBallJoint) &&
    vec3Equal(a.rodOuterMount, b.rodOuterMount) &&
    vec3Equal(a.driveOuterMount, b.driveOuterMount) &&
    vec3Equal(a.rockerPushArm, b.rockerPushArm) &&
    vec3Equal(a.rockerDamperArm, b.rockerDamperArm) &&
    vec3Equal(a.rockerArbArm, b.rockerArbArm) &&
    Object.is(a.rockerBaseAngleRad, b.rockerBaseAngleRad) &&
    Object.is(a.rockerGainRadPerM, b.rockerGainRadPerM) &&
    vec3Equal(a.restHubCenter, b.restHubCenter) &&
    Object.is(a.staticCamberRad, b.staticCamberRad) &&
    Object.is(a.camberShimRad, b.camberShimRad) &&
    Object.is(a.staticToeRad, b.staticToeRad) &&
    Object.is(a.rodLength, b.rodLength) &&
    Object.is(a.tieRodLength, b.tieRodLength)
  );
}

function cartridgeEqual(
  a: CompiledInboardCartridgeV1,
  b: CompiledInboardCartridgeV1,
): boolean {
  return (
    a.axle === b.axle &&
    a.actuationMode === b.actuationMode &&
    vec3Equal(a.boxCenter, b.boxCenter) &&
    Object.is(a.boxHalfWidthZ, b.boxHalfWidthZ) &&
    vec3Equal(a.arbBarCenter, b.arbBarCenter) &&
    Object.is(a.arbArmZ, b.arbArmZ) &&
    Object.is(a.arbArmLength, b.arbArmLength) &&
    Object.is(a.arbPlanarLinkLength, b.arbPlanarLinkLength) &&
    Object.is(a.arbLinkZSpan, b.arbLinkZSpan) &&
    vec3Equal(a.damperMidpointLeft, b.damperMidpointLeft) &&
    vec3Equal(a.damperMidpointRight, b.damperMidpointRight)
  );
}

function trackGeometryStructureEqual(
  a: TrackGeometrySnapshot | null,
  b: TrackGeometrySnapshot,
): boolean {
  if (!a) return false;
  if (!dimsEqual(a.dims, b.dims)) return false;
  for (let i = 0; i < 4; i += 1) {
    if (!cornerHardpointsEqual(a.corners[i]!, b.corners[i]!)) return false;
  }
  for (let i = 0; i < 2; i += 1) {
    if (!cartridgeEqual(a.cartridges[i]!, b.cartridges[i]!)) return false;
  }
  return true;
}

function setupRenderSnapshotsEqual(
  a: TrackSetupRenderSnapshot | null,
  b: TrackSetupRenderSnapshot,
  aDryMass?: number,
  bDryMass?: number,
): boolean {
  if (!a) return false;
  return (
    Object.is(a.fuelMass, b.fuelMass) &&
    Object.is(a.frontWeightPct, b.frontWeightPct) &&
    Object.is(a.cgHeight, b.cgHeight) &&
    Object.is(a.cgLateral, b.cgLateral) &&
    Object.is(a.arbRateF, b.arbRateF) &&
    Object.is(a.arbRateR, b.arbRateR) &&
    Object.is(a.aeroLevel, b.aeroLevel) &&
    Object.is(a.aeroBalance, b.aeroBalance) &&
    Object.is(aDryMass, bDryMass) &&
    a.tireCompound === b.tireCompound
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

const DEFAULT_FX_STATS: FxStats = {
  activePassCount: 0,
  activeDrawCalls: 0,
  brakeGlowIntensities: [0, 0, 0, 0],
  activeSparks: 0,
  activeTireMarks: 0,
  activeSmokePuffs: 0,
  activeStreamlines: 0,
};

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
  private sceneOverlays: SceneOverlaysV1;
  private displayPreferences: DisplayPreferencesV1;
  private showTires = true;

  private readonly canonicalizer = new FrameCanonicalizer();
  private readonly subsystemPicker: AnalyticSubsystemPicker;
  private graphicsSettings: GraphicsSettingsV1;
  private graphicsOverrideActive = false;
  private maxTextureDimension2D = 8192;
  private clampedRenderState: ClampedRenderResolution;
  private effectiveShadowResolution: ShadowResolution = 2048;
  private adapterInfo: { name: string; vendor: string; architecture: string; isFallbackAdapter: boolean };
  private appliedRendererForSize: any = null;
  private appliedWidth = 0;
  private appliedHeight = 0;
  private appliedEffectiveDpr = 0;
  private rollingFps = 0;
  private lastRenderStampMs: number | null = null;
  private lastCanonicalSlot: CanonicalFrameSlot | null = null;

  private appliedGeometry: TrackGeometrySnapshot | null = null;
  private appliedSetup: TrackSetupRenderSnapshot | null = null;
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
  private postProcessingEnabled = false;
  private pendingPostProcessingSync: 'graphics' | 'preset' | null = null;
  private fx: FxControllerHandle | null = null;

  private backendSwitchLock: Promise<void> = Promise.resolve();
  private pendingBackendOps = 0;
  private inFlightRender: Promise<void> | null = null;
  private inSyncRender = false;
  private submittedRenderSeq = 0;
  private pendingDisposePromise: Promise<void> = Promise.resolve();
  private contextLost = false;
  private contextRecovering = false;
  private contextRecoveryCount = 0;
  private consecutiveWebGpuDeviceLosses = 0;
  private lastContextLossReason: string | null = null;
  private pendingLifecycleReplayEvent: RendererContextLifecycleEvent | null = null;
  private readonly activeFenceControllers = new Set<AbortController>();
  private recoveringFromRenderer: any = null;
  private pendingRecovery: Promise<void> | null = null;
  private rendererRecoveryCleanup: (() => void) | null = null;
  private readonly contextLifecycleListeners = new Set<
    (event: RendererContextLifecycleEvent) => void
  >();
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
    dims: CompiledChassisDimsV1 | null;
    steerRad: number;
  } = { extension: null, dims: null, steerRad: 0 };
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
    isFallbackAdapter: boolean;
    requestedBackend: RenderBackend;
    qualityPreset: QualityPreset;
    width: number;
    height: number;
    baseDpr: number;
    rendererFactory: WebGPURendererFactory;
    trackGeometry: TrackGeometrySnapshot;
    trackGeometryLocked: boolean;
    sceneOverlays: SceneOverlaysV1;
    displayPreferences: DisplayPreferencesV1;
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
    this.width = Math.max(1, Math.round(Number.isFinite(params.width) && params.width > 0 ? params.width : 1280));
    this.height = Math.max(1, Math.round(Number.isFinite(params.height) && params.height > 0 ? params.height : 720));
    this.baseDpr = params.baseDpr;
    this.rendererFactory = params.rendererFactory;
    this.trackGeometry = cloneTrackGeometrySnapshot(params.trackGeometry);
    this.trackGeometryLocked = params.trackGeometryLocked;
    this.sceneOverlays = { ...params.sceneOverlays };
    this.displayPreferences = {
      ...params.displayPreferences,
      graphics: { ...params.displayPreferences.graphics },
    };
    this.subsystemPicker = new AnalyticSubsystemPicker(this.trackGeometry);
    this.appliedSetup = { ...this.trackGeometry.setup };
    this.graphicsSettings = { ...this.displayPreferences.graphics };
    this.maxTextureDimension2D = detectMaxTextureDimension2D(params.renderer);
    this.clampedRenderState = computeClampedRenderResolution(
      this.width,
      this.height,
      Math.min(this.baseDpr, getQualityDprCap(this.qualityPreset)),
      100,
      this.maxTextureDimension2D,
    );
    this.recordAppliedRendererSize(
      this.renderer,
      this.width,
      this.height,
      this.clampedRenderState.effectivePixelRatio,
    );
    this.adapterInfo = readGpuAdapterInfo(
      params.renderer,
      params.activeBackend,
      params.isFallbackAdapter,
    );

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
    const initGl = this.renderer?.backend?.gl;
    const initiallyLost =
      this.renderer?._isDeviceLost === true ||
      (typeof initGl?.isContextLost === 'function' && initGl.isContextLost());
    if (initiallyLost) {
      this.latchContextLost(
        this.activeBackend,
        this.activeBackend === 'webgpu' ? 'webgpu-device-lost' : 'webglcontextlost',
      );
    }
  }

  static async create(options: RendererEngineCreateOptions): Promise<RendererEngine> {
    const lifecycle = createLifecycleTracker();
    const hasInitialTrackGeometry = options.initialTrackGeometry !== undefined;
    const initialTrackGeometry = hasInitialTrackGeometry
      ? cloneTrackGeometrySnapshot(options.initialTrackGeometry!)
      : createDefaultTrackGeometrySnapshot();
    const initialSceneOverlays: SceneOverlaysV1 = {
      ...createDefaultSceneOverlays(),
      ...options.initialSceneOverlays,
    };
    const qualityPreset: QualityPreset = options.qualityPreset ?? 'balanced';
    const hasExplicitGraphics = Boolean(
      options.graphicsSettings ?? options.initialDisplayPreferences?.graphics,
    );
    const initialGraphics = hasExplicitGraphics
      ? resolveGraphicsSettings(
          options.graphicsSettings ?? options.initialDisplayPreferences?.graphics ?? DEFAULT_GRAPHICS_SETTINGS,
        )
      : graphicsSettingsForQualityPreset(qualityPreset);
    const defaultPrefs = createDefaultDisplayPreferences();
    const initialDisplayPreferences: DisplayPreferencesV1 = {
      showBrakeGlow: options.initialDisplayPreferences?.showBrakeGlow ?? defaultPrefs.showBrakeGlow,
      showSparks: options.initialDisplayPreferences?.showSparks ?? defaultPrefs.showSparks,
      showTireMarks: options.initialDisplayPreferences?.showTireMarks ?? defaultPrefs.showTireMarks,
      units: options.initialDisplayPreferences?.units ?? defaultPrefs.units,
      graphics: { ...initialGraphics },
    };

    const containerW = options.container.clientWidth;
    const containerH = options.container.clientHeight;
    const rawWidth = options.width ?? (containerW > 0 ? containerW : 1280);
    const rawHeight = options.height ?? (containerH > 0 ? containerH : 720);
    const width = Number.isFinite(rawWidth) && rawWidth > 0 ? Math.round(rawWidth) : 1280;
    const height = Number.isFinite(rawHeight) && rawHeight > 0 ? Math.round(rawHeight) : 720;
    const requestedBackend: RenderBackend = options.renderBackend ?? 'auto';
    const rawBaseDpr =
      options.devicePixelRatio ??
      (typeof window !== 'undefined' && typeof window.devicePixelRatio === 'number'
        ? window.devicePixelRatio
        : 1);
    const baseDpr = Number.isFinite(rawBaseDpr) && rawBaseDpr > 0 ? rawBaseDpr : 1;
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
      const isFallbackAdapter = initSettled.value.isFallbackAdapter;

      if (
        renderer.domElement &&
        options.container &&
        typeof options.container.appendChild === 'function' &&
        renderer.domElement.parentNode !== options.container
      ) {
        options.container.appendChild(renderer.domElement);
      }

      studioEnv = createStudioEnvironmentHook(
        loadedAssets.studioEnv,
        ownsAssets ? lifecycle : undefined,
      );
      const scene = new THREE.Scene();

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
      sceneBackdrop = createSceneBackgroundNode();
      scene.backgroundNode = sceneBackdrop.backgroundNode;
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
        ...(options.initialCameraAnchor !== undefined
          ? { initialAnchor: options.initialCameraAnchor }
          : {}),
        ...(options.initialCameraPose !== undefined ? { initialPose: options.initialCameraPose } : {}),
        ...(options.onCameraPoseChange !== undefined
          ? { onPoseChange: options.onCameraPoseChange }
          : {}),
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
        isFallbackAdapter,
        requestedBackend,
        qualityPreset,
        width,
        height,
        baseDpr,
        rendererFactory,
        trackGeometry: initialTrackGeometry,
        trackGeometryLocked: hasInitialTrackGeometry,
        sceneOverlays: initialSceneOverlays,
        displayPreferences: initialDisplayPreferences,
      });

      const initialFxToggleView: FxToggleView = {
        showBrakeGlow: initialDisplayPreferences.showBrakeGlow,
        showSparks: initialDisplayPreferences.showSparks,
        showTireMarks: initialDisplayPreferences.showTireMarks,
        showAeroFlow: initialSceneOverlays.showAeroFlow,
      };

      if (options.autoAssemble !== false) {
        materials = createPbrMaterialLibrary({
          textures: loadedAssets.textures,
          studioEnv,
          lifecycle,
        });
        car = createCar({
          assets: loadedAssets,
          trackGeometry: initialTrackGeometry,
          materials,
          lifecycle,
          initialView: { ...initialSceneOverlays, showTires: true },
        });
        venue = createVenue({
          textures: loadedAssets.textures,
          lifecycle,
        });
        fx = createFxController(initialFxToggleView, {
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
              wheelRadiusM: initialTrackGeometry.dims.wheelRadius,
              tireWidthF: initialTrackGeometry.dims.tireWidthF,
              tireWidthR: initialTrackGeometry.dims.tireWidthR,
              wheelbaseM: initialTrackGeometry.dims.wheelbase,
              frontAxleX: initialTrackGeometry.dims.frontAxleX,
              rearAxleX: initialTrackGeometry.dims.rearAxleX,
              trackFrontM: initialTrackGeometry.dims.trackFront,
              trackRearM: initialTrackGeometry.dims.trackRear,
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
        engine.syncVisualStateToModules();
        if (hasExplicitGraphics) {
          engine.applyGraphicsSettings(initialGraphics);
        } else {
          engine.car?.setGeometryTier?.(initialGraphics.geometryTier);
          engine.applyShadowResolution(initialGraphics.shadowResolution);
          engine.syncKeyLightShadow();
        }
      } else {
        engine.syncRoadSlopeBank(initialTrackGeometry.slopeDeg, initialTrackGeometry.bankDeg);
        if (hasExplicitGraphics) {
          engine.applyGraphicsSettings(initialGraphics);
        } else {
          engine.applyShadowResolution(initialGraphics.shadowResolution);
          engine.syncKeyLightShadow();
        }
      }

      return engine;
    } catch (err) {
      const pendingTimestamp = postProcessing?.getPendingTimestampPromise?.() ?? null;
      try { postProcessing?.dispose(); } catch {}
      try { fx?.dispose(); } catch {}
      try { venue?.dispose(); } catch {}
      try { car?.dispose(); } catch {}
      try { materials?.dispose(); } catch {}
      if (engine) {
        engine.dispose();
      } else {
        try { sceneBackdrop?.dispose(); } catch {}
        try { cameraController?.dispose(); } catch {}
        try { sceneLights?.dispose(lifecycle); } catch {}
        try { studioEnv?.dispose(); } catch {}
        if (ownsAssets && assets) {
          try { assets.dispose(); } catch {}
        }
        try { lifecycle.dispose(); } catch {}
        const dom = renderer?.domElement;
        if (dom && dom.parentNode === options.container) {
          try { options.container.removeChild(dom); } catch {}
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
  private static readonly DEFAULT_WEBGL2_FENCE_TIMEOUT_MS = 10_000;
  private static readonly WEBGL2_FENCE_INITIAL_BACKOFF_MS = 1;
  private static readonly WEBGL2_FENCE_MAX_BACKOFF_MS = 16;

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
          } catch {}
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
      } catch {}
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
      } catch {}
      renderer.dispose?.();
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
      const gpuContext = renderer.backend?.context;
      if (gpuContext && typeof gpuContext.unconfigure === 'function') {
        gpuContext.unconfigure();
      }
      const gpuDevice = renderer.backend?.device;
      if (gpuDevice && typeof gpuDevice.destroy === 'function') {
        gpuDevice.destroy();
      }
    } catch {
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
    }

    const pending = RendererEngine.collectPendingTeardownPromises(renderer, pendingAsyncOps);
    if (pending.length === 0) {
      RendererEngine.finalizeRendererTeardown(renderer);
      return Promise.resolve();
    }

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
        isFallbackAdapter: Boolean(adapter.info?.isFallbackAdapter ?? adapter.isFallbackAdapter),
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
  ): Promise<{ renderer: any; activeBackend: 'webgpu' | 'webgl2'; isFallbackAdapter: boolean }> {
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
        isFallbackAdapter = false;
      } else if (renderer.backend?.isWebGPUBackend) {
        activeBackend = 'webgpu';
      }
    } catch (err) {
      if (requested === 'webgl2' || forceWebGL) {
        RendererEngine.disposeRendererGracefully(renderer);
        throw err;
      }
      RendererEngine.disposeRendererGracefully(renderer);
      renderer = factory.create(await makeParams(true));
      try {
        await renderer.init();
      } catch (fallbackErr) {
        RendererEngine.disposeRendererGracefully(renderer);
        throw fallbackErr;
      }
      activeBackend = 'webgl2';
      isFallbackAdapter = false;
    }

    if (activeBackend === 'webgpu') {
      isFallbackAdapter = Boolean(
        isFallbackAdapter ||
          renderer?.backend?.device?.adapterInfo?.isFallbackAdapter ||
          renderer?.backend?.adapter?.info?.isFallbackAdapter ||
          renderer?.backend?.adapter?.isFallbackAdapter,
      );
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
    if (renderer.info && 'autoReset' in renderer.info) {
      renderer.info.autoReset = false;
    }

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

    return { renderer, activeBackend, isFallbackAdapter };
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

  onContextLifecycle(
    listener: (event: RendererContextLifecycleEvent) => void,
  ): () => void {
    if (this.disposed || typeof listener !== 'function') {
      return () => {};
    }
    this.contextLifecycleListeners.add(listener);
    let removed = false;
    const unsubscribe = (): void => {
      if (removed) return;
      removed = true;
      this.contextLifecycleListeners.delete(listener);
    };
    if (this.pendingLifecycleReplayEvent && this.contextLost) {
      try {
        listener(this.pendingLifecycleReplayEvent);
      } catch {
      }
    }
    return unsubscribe;
  }

  private emitContextLifecycle(event: RendererContextLifecycleEvent): void {
    if (this.disposed) return;
    if (event.kind === 'context-lost' || event.kind === 'recovery-failed') {
      this.pendingLifecycleReplayEvent = event;
    } else if (event.kind === 'recovery-ready') {
      this.pendingLifecycleReplayEvent = null;
    }
    if (this.contextLifecycleListeners.size === 0) return;
    for (const listener of [...this.contextLifecycleListeners]) {
      try {
        listener(event);
      } catch {
      }
    }
  }

  private recordAppliedRendererSize(
    renderer: any,
    width: number,
    height: number,
    effectiveDpr: number,
  ): void {
    this.appliedRendererForSize = renderer;
    this.appliedWidth = width;
    this.appliedHeight = height;
    this.appliedEffectiveDpr = effectiveDpr;
  }

  private resetAppliedRendererSize(): void {
    this.appliedRendererForSize = null;
    this.appliedWidth = 0;
    this.appliedHeight = 0;
    this.appliedEffectiveDpr = 0;
  }

  private abortActiveFences(): void {
    if (this.activeFenceControllers.size === 0) return;
    for (const controller of [...this.activeFenceControllers]) {
      try {
        controller.abort();
      } catch {
      }
    }
    this.activeFenceControllers.clear();
  }

  private resetSubmittedRenderState(): void {
    this.submittedRenderSeq = 0;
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
  }

  private flushPendingPostProcessingSyncNow(): void {
    if (this.disposed || this.inFlightRender !== null || this.inSyncRender) {
      return;
    }
    const pendingMode = this.pendingPostProcessingSync;
    if (!pendingMode) {
      return;
    }
    this.pendingPostProcessingSync = null;
    this.submittedRenderSeq = 0;
    this.maxTextureDimension2D = detectMaxTextureDimension2D(this.renderer);
    if (pendingMode === 'graphics' || this.graphicsOverrideActive) {
      this.clampedRenderState = computeClampedRenderResolution(
        this.width,
        this.height,
        this.baseDpr,
        this.graphicsSettings.renderScalePct,
        this.maxTextureDimension2D,
      );
      this.renderer?.setPixelRatio?.(this.clampedRenderState.effectivePixelRatio);
      this.renderer?.setSize?.(this.width, this.height, true);
      if (this.renderer) {
        this.recordAppliedRendererSize(
          this.renderer,
          this.width,
          this.height,
          this.clampedRenderState.effectivePixelRatio,
        );
      }
      if (this.postProcessing?.applyGraphicsSettings) {
        this.postProcessing.setSize(this.width, this.height, this.baseDpr, {
          skipRendererResize: true,
        });
        this.postProcessing.applyGraphicsSettings(this.graphicsSettings, this.maxTextureDimension2D);
      } else if (this.postProcessing) {
        this.postProcessing.setSize(this.width, this.height, this.baseDpr, {
          skipRendererResize: true,
        });
        this.postProcessing.setQualityPreset(this.qualityPreset);
      }
    } else {
      const dpr = Math.min(this.baseDpr, getQualityDprCap(this.qualityPreset));
      this.clampedRenderState = computeClampedRenderResolution(
        this.width,
        this.height,
        dpr,
        100,
        this.maxTextureDimension2D,
      );
      this.renderer?.setPixelRatio?.(this.clampedRenderState.effectivePixelRatio);
      if (this.renderer) {
        this.recordAppliedRendererSize(
          this.renderer,
          this.width,
          this.height,
          this.clampedRenderState.effectivePixelRatio,
        );
      }
      if (this.postProcessing) {
        this.postProcessing.setSize(this.width, this.height, this.baseDpr, {
          skipRendererResize: true,
        });
        this.postProcessing.setQualityPreset(this.qualityPreset);
      }
    }
    this.markSceneStructureDirty(true);
    this.markVisualDirty();
  }

  private latchContextLost(backend: 'webgpu' | 'webgl2', reason: string): boolean {
    const wasLost = this.contextLost;
    this.contextLost = true;
    this.submittedRenderSeq = 0;
    this.abortActiveFences();
    if (!wasLost) {
      this.lastContextLossReason = reason;
      this.emitContextLifecycle({
        kind: 'context-lost',
        backend,
        reason,
      });
      return true;
    }
    return false;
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
      this.postProcessingEnabled = Boolean(modules.postProcessing);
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

  markVisualDirty(): void {
    this.visualRevision += 1;
  }

  isCameraSettled(): boolean {
    return this.cameraController.isSettled();
  }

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
      }
    }
    if (targetRenderer && typeof targetRenderer === 'object' && 'onDeviceLost' in targetRenderer) {
      try {
        targetRenderer.onDeviceLost = NOOP_DEVICE_LOST;
      } catch {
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
      if ('_isDeviceLost' in renderer) {
        try {
          renderer._isDeviceLost = true;
        } catch {
        }
      }
      const reason =
        typeof event?.statusMessage === 'string' && event.statusMessage.length > 0
          ? event.statusMessage
          : 'webglcontextlost';
      this.latchContextLost('webgl2', reason);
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
        }
      }

      const isWebGlLoss = api === 'webgl' || (api === null && rendererBackend === 'webgl2');
      if (isWebGlLoss) {
        this.latchContextLost('webgl2', lossReason);
        return;
      }

      try {
        renderer.onDeviceLost = NOOP_DEVICE_LOST;
      } catch {
      }
      this.latchContextLost('webgpu', lossReason);
      this.consecutiveWebGpuDeviceLosses += 1;
      const recoveryTarget: RenderBackend =
        this.consecutiveWebGpuDeviceLosses >= 2 ? 'webgl2' : 'auto';
      this.scheduleRendererRecovery(renderer, recoveryTarget, lossReason);
    };

    try {
      renderer.onDeviceLost = onDeviceLost;
    } catch {
    }

    this.rendererRecoveryCleanup = () => {
      if (canListenDom) {
        try {
          dom.removeEventListener('webglcontextlost', onWebGLContextLost, false);
          dom.removeEventListener('webglcontextrestored', onWebGLContextRestored, false);
        } catch {
        }
      }
      if ('onDeviceLost' in renderer && renderer.onDeviceLost === onDeviceLost) {
        try {
          renderer.onDeviceLost = NOOP_DEVICE_LOST;
        } catch {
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
    this.submittedRenderSeq = 0;
    this.abortActiveFences();

    let recoveryOutcome: RendererContextLifecycleEvent | null = null;
    let recoveredRenderer: any = null;
    const isRecoveredRendererHealthy = (): boolean =>
      !this.disposed &&
      Boolean(recoveredRenderer) &&
      this.renderer === recoveredRenderer &&
      !this.contextLost &&
      recoveredRenderer._isDeviceLost !== true &&
      !(
        typeof recoveredRenderer?.backend?.gl?.isContextLost === 'function' &&
        recoveredRenderer.backend.gl.isContextLost()
      );

    const recoveryTask = this.runSerialized(async () => {
      try {
        if (this.disposed || this.renderer !== lostRenderer) {
          return;
        }
        const rebuilt = await this.rebuildRendererLocked(targetBackend, {
          forceRebuild: true,
          preserveRequestedBackend: true,
          rollbackToPrevOnFailure: false,
        });
        recoveredRenderer = rebuilt.renderer;
        if (isRecoveredRendererHealthy()) {
          this.contextLost = false;
          this.contextRecoveryCount += 1;
          if (this.activeBackend === 'webgl2') {
            this.consecutiveWebGpuDeviceLosses = 0;
          }
          recoveryOutcome = {
            kind: 'recovery-ready',
            backend: this.activeBackend,
            recoveryCount: this.contextRecoveryCount,
          };
        }
      } catch (err) {
        if (!this.disposed) {
          this.submittedRenderSeq = 0;
          this.contextLost = true;
          const failureReason =
            err instanceof Error && err.message.length > 0
              ? err.message
              : typeof err === 'string' && err.length > 0
                ? err
                : _reason || 'renderer-recovery-failed';
          recoveryOutcome = {
            kind: 'recovery-failed',
            backend: this.activeBackend,
            reason: failureReason,
          };
        }
      } finally {
        if (this.recoveringFromRenderer === lostRenderer) {
          this.contextRecovering = false;
          this.recoveringFromRenderer = null;
        }
      }
    }).then(() => {
      if (this.pendingRecovery === recoveryTask) {
        this.pendingRecovery = null;
      }
      if (!recoveryOutcome || this.disposed) {
        return;
      }
      if (recoveryOutcome.kind === 'recovery-ready') {
        if (!isRecoveredRendererHealthy() || this.contextRecovering) {
          return;
        }
      } else if (recoveryOutcome.kind === 'recovery-failed') {
        if (!this.contextLost || this.contextRecovering) {
          return;
        }
      }
      this.emitContextLifecycle(recoveryOutcome);
    });

    this.pendingRecovery = recoveryTask;
  }

  async setRenderBackend(backend: RenderBackend): Promise<'webgpu' | 'webgl2'> {
    const result = await this.runSerialized(() =>
      this.rebuildRendererLocked(backend, {
        forceRebuild: false,
        preserveRequestedBackend: false,
        rollbackToPrevOnFailure: true,
      }),
    );
    return result.backend;
  }

  private async rebuildRendererLocked(
    backend: RenderBackend,
    options: {
      readonly forceRebuild: boolean;
      readonly preserveRequestedBackend: boolean;
      readonly rollbackToPrevOnFailure: boolean;
    },
  ): Promise<{ readonly backend: 'webgpu' | 'webgl2'; readonly renderer: any }> {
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

    if (
      !options.forceRebuild &&
      !this.contextLost &&
      effectiveTarget === this.activeBackend &&
      this.renderer
    ) {
      if (!options.preserveRequestedBackend) {
        this.requestedBackend = backend;
      }
      return { backend: this.activeBackend, renderer: this.renderer };
    }

    const prevRequested = this.requestedBackend;
    const prevBackend = this.activeBackend;
    const shouldAttachPostProcessing = this.postProcessingEnabled || Boolean(this.postProcessing);
    if (shouldAttachPostProcessing) {
      this.postProcessingEnabled = true;
    }

    this.pendingPostProcessingSync = null;
    this.resetSubmittedRenderState();
    this.abortActiveFences();
    this.postProcessing?.abortPrecompile?.();
    while (this.inFlightRender) {
      await this.inFlightRender.catch(() => {});
      if (this.disposed) {
        throw new Error('RendererEngine is disposed');
      }
    }
    this.pendingPostProcessingSync = null;
    this.resetSubmittedRenderState();

    const pendingTimestamp = this.postProcessing?.getPendingTimestampPromise?.() ?? null;
    if (this.postProcessing) {
      this.postProcessing.dispose();
      this.postProcessing = null;
    }

    if (this.sceneLights) {
      this.sceneLights.unmount(this.scene);
      this.sceneLights.dispose(this.lifecycle);
      this.sceneLights = null;
    }

    const oldRenderer = this.renderer;
    this.detachRendererRecoveryHandlers(oldRenderer);
    this.renderer = null;
    this.resetAppliedRendererSize();
    const oldDom = oldRenderer?.domElement;
    if (oldDom && oldDom.parentNode === this.container) {
      this.container.removeChild(oldDom);
    }
    await RendererEngine.disposeRendererGracefully(oldRenderer, pendingTimestamp);

    if (this.disposed) {
      throw new Error('RendererEngine is disposed');
    }

    const dpr = Math.min(this.baseDpr, getQualityDprCap(this.qualityPreset));
    const mountRendererAndLights = (
      nextRenderer: any,
      nextBackend: 'webgpu' | 'webgl2',
      nextIsFallbackAdapter: boolean,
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
        if (shouldAttachPostProcessing && nextRenderer?.isWebGPURenderer) {
          nextPost = createPostProcessingPipeline({
            renderer: nextRenderer,
            scene: this.scene,
            camera: this.cameraController.camera,
            preset: this.qualityPreset,
            width: this.width,
            height: this.height,
            dpr: this.baseDpr,
            lifecycle: this.lifecycle,
            wheelRadiusM: this.trackGeometry.dims.wheelRadius,
            tireWidthF: this.trackGeometry.dims.tireWidthF,
            tireWidthR: this.trackGeometry.dims.tireWidthR,
            wheelbaseM: this.trackGeometry.dims.wheelbase,
            frontAxleX: this.trackGeometry.dims.frontAxleX,
            rearAxleX: this.trackGeometry.dims.rearAxleX,
            trackFrontM: this.trackGeometry.dims.trackFront,
            trackRearM: this.trackGeometry.dims.trackRear,
          });
        }
        this.renderer = nextRenderer;
        this.activeBackend = nextBackend;
        this.requestedBackend = nextRequested;
        this.sceneLights = nextLights;
        this.postProcessing = nextPost;
        this.maxTextureDimension2D = detectMaxTextureDimension2D(nextRenderer);
        const clampedMount = computeClampedRenderResolution(
          this.width,
          this.height,
          dpr,
          100,
          this.maxTextureDimension2D,
        );
        this.clampedRenderState = clampedMount;
        this.recordAppliedRendererSize(
          nextRenderer,
          this.width,
          this.height,
          clampedMount.effectivePixelRatio,
        );
        this.adapterInfo = readGpuAdapterInfo(nextRenderer, nextBackend, nextIsFallbackAdapter);
        this.contextLost = false;
        this.pendingLifecycleReplayEvent = null;
        this.resetSubmittedRenderState();
        this.attachRendererRecoveryHandlers(nextRenderer, nextBackend);
        if (this.graphicsOverrideActive) {
          this.applyGraphicsSettings(this.graphicsSettings);
        } else {
          this.applyShadowResolution(this.graphicsSettings.shadowResolution);
          this.syncKeyLightShadow();
        }
        this.markSceneStructureDirty(true);
        this.markVisualDirty();
      } catch (mountErr) {
        this.detachRendererRecoveryHandlers(nextRenderer);
        try { nextPost?.dispose(); } catch {}
        if (nextLights) {
          try { nextLights.unmount(this.scene); } catch {}
          try { nextLights.dispose(this.lifecycle); } catch {}
        }
        const dom = nextRenderer?.domElement;
        if (dom && dom.parentNode === this.container) {
          try { this.container.removeChild(dom); } catch {}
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
      mountRendererAndLights(
        next.renderer,
        next.activeBackend,
        next.isFallbackAdapter,
        nextRequested,
      );
      if (!options.preserveRequestedBackend) {
        this.consecutiveWebGpuDeviceLosses = 0;
      }
      return { backend: this.activeBackend, renderer: next.renderer };
    } catch (err) {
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
            mountRendererAndLights(
              recovered.renderer,
              recovered.activeBackend,
              recovered.isFallbackAdapter,
              prevRequested,
            );
          }
        } catch {
          this.renderer = null;
          this.sceneLights = null;
          this.postProcessing = null;
          this.resetAppliedRendererSize();
          this.resetSubmittedRenderState();
        }
      } else if (!this.disposed) {
        this.renderer = null;
        this.sceneLights = null;
        this.postProcessing = null;
        this.resetAppliedRendererSize();
        this.resetSubmittedRenderState();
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
    _slopeQuat.setFromAxisAngle(_axisZ, safeSlope * DEG_TO_RAD);
    _bankQuat.setFromAxisAngle(_axisX, safeBank * DEG_TO_RAD);
    this.roadGroup.quaternion.copy(_slopeQuat).multiply(_bankQuat);
    this.roadGroup.updateMatrixWorld(true);
  }

  private syncKeyLightShadow(): void {
    const key = this.sceneLights?.key;
    if (!key) return;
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
        key.shadow.mapSize.set(clamped, clamped);
        key.shadow.needsUpdate = true;
      }
    }
    this.effectiveShadowResolution = clamped;
    return clamped;
  }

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
    this.displayPreferences = {
      ...this.displayPreferences,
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

    this.car?.setGeometryTier?.(resolved.geometryTier);
    this.applyShadowResolution(resolved.shadowResolution);
    this.syncKeyLightShadow();
    this.submittedRenderSeq = 0;

    if (this.inFlightRender !== null || this.inSyncRender) {
      this.postProcessing?.abortPrecompile?.();
      this.pendingPostProcessingSync = 'graphics';
    } else {
      this.pendingPostProcessingSync = null;
      this.renderer?.setPixelRatio?.(this.clampedRenderState.effectivePixelRatio);
      this.renderer?.setSize?.(this.width, this.height, true);
      if (this.renderer) {
        this.recordAppliedRendererSize(
          this.renderer,
          this.width,
          this.height,
          this.clampedRenderState.effectivePixelRatio,
        );
      }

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
      isFallbackAdapter: this.adapterInfo.isFallbackAdapter,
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

  driveToAnchor(
    id: CameraAnchorId,
    opts?: { readonly immediate?: boolean },
  ): CameraPoseSnapshotV1 {
    if (!this.disposed) {
      this.cameraController.driveToAnchor(id, opts);
      this.markVisualDirty();
    }
    return this.cameraController.getSnapshot();
  }

  setCameraProjection(projection: CameraProjectionMode): CameraPoseSnapshotV1 {
    if (!this.disposed) {
      this.cameraController.setProjection(projection);
      this.markVisualDirty();
    }
    return this.cameraController.getSnapshot();
  }

  setCameraPose(
    pose: Partial<CameraPoseV1>,
    opts?: { readonly immediate?: boolean },
  ): CameraPoseSnapshotV1 {
    if (!this.disposed) {
      this.cameraController.setPose(pose, opts);
      this.markVisualDirty();
    }
    return this.cameraController.getSnapshot();
  }

  resetCamera(immediate = false): CameraPoseSnapshotV1 {
    if (!this.disposed) {
      this.cameraController.reset(immediate);
      this.markVisualDirty();
    }
    return this.cameraController.getSnapshot();
  }

  getCameraPoseSnapshot(): CameraPoseSnapshotV1 {
    return this.cameraController.getSnapshot();
  }

  resolveCameraAnchorPose(id: CameraAnchorId): CameraPoseV1 {
    return this.cameraController.resolveAnchorPose(id);
  }

  getCameraAnchorAlignment(id: CameraAnchorId): CameraAnchorAlignmentState {
    return this.cameraController.getAnchorAlignment(id);
  }

  onCameraPoseChange(listener: CameraPoseChangeListener): () => void {
    return this.cameraController.onPoseChange(listener);
  }

  setSceneOverlays(patch: Partial<SceneOverlaysV1>): SceneOverlaysV1 {
    if (this.disposed) return this.getSceneOverlays();
    this.sceneOverlays = {
      opaqueBody:
        patch.opaqueBody !== undefined ? Boolean(patch.opaqueBody) : this.sceneOverlays.opaqueBody,
      opaqueWheels:
        patch.opaqueWheels !== undefined
          ? Boolean(patch.opaqueWheels)
          : this.sceneOverlays.opaqueWheels,
      elasticLayer:
        patch.elasticLayer !== undefined
          ? Boolean(patch.elasticLayer)
          : this.sceneOverlays.elasticLayer,
      linkageLayer:
        patch.linkageLayer !== undefined
          ? Boolean(patch.linkageLayer)
          : this.sceneOverlays.linkageLayer,
      showLabels:
        patch.showLabels !== undefined ? Boolean(patch.showLabels) : this.sceneOverlays.showLabels,
      showLoads:
        patch.showLoads !== undefined ? Boolean(patch.showLoads) : this.sceneOverlays.showLoads,
      showTireForces:
        patch.showTireForces !== undefined
          ? Boolean(patch.showTireForces)
          : this.sceneOverlays.showTireForces,
      showCG: patch.showCG !== undefined ? Boolean(patch.showCG) : this.sceneOverlays.showCG,
      showAeroCoP:
        patch.showAeroCoP !== undefined
          ? Boolean(patch.showAeroCoP)
          : this.sceneOverlays.showAeroCoP,
      showAeroFlow:
        patch.showAeroFlow !== undefined
          ? Boolean(patch.showAeroFlow)
          : this.sceneOverlays.showAeroFlow,
    };
    this.syncVisualStateToModules();
    if (this.lastCanonicalSlot && this.venue) {
      this.venue.applyFrame(
        this.lastCanonicalSlot.core,
        this.lastCanonicalSlot.extension,
        this.trackGeometry.dims,
      );
    }
    this.markSceneStructureDirty(true);
    this.markVisualDirty();
    return this.getSceneOverlays();
  }

  getSceneOverlays(): SceneOverlaysV1 {
    return { ...this.sceneOverlays };
  }

  setDisplayPreferences(patch: Partial<DisplayPreferencesV1>): DisplayPreferencesV1 {
    if (this.disposed) return this.getDisplayPreferences();
    this.displayPreferences = {
      showBrakeGlow:
        patch.showBrakeGlow !== undefined
          ? Boolean(patch.showBrakeGlow)
          : this.displayPreferences.showBrakeGlow,
      showSparks:
        patch.showSparks !== undefined
          ? Boolean(patch.showSparks)
          : this.displayPreferences.showSparks,
      showTireMarks:
        patch.showTireMarks !== undefined
          ? Boolean(patch.showTireMarks)
          : this.displayPreferences.showTireMarks,
      units: patch.units ?? this.displayPreferences.units,
      graphics: { ...this.graphicsSettings },
    };
    if (patch.graphics !== undefined) {
      this.applyGraphicsSettings(patch.graphics);
    }
    this.fx?.applyView(this.buildFxToggleView());
    if (this.materials && this.fx) {
      this.materials.setBrakeGlowHook(this.fx.getBrakeGlowHook());
    }
    this.markVisualDirty();
    return this.getDisplayPreferences();
  }

  getDisplayPreferences(): DisplayPreferencesV1 {
    return {
      ...this.displayPreferences,
      graphics: { ...this.graphicsSettings },
    };
  }

  setForceLayers(layers: Partial<ForceVisualizationLayers>): ForceVisualizationLayers {
    if (this.disposed) return this.getForceLayers();
    this.setSceneOverlays({
      ...(layers.elasticLayer !== undefined ? { elasticLayer: layers.elasticLayer } : {}),
      ...(layers.linkageLayer !== undefined ? { linkageLayer: layers.linkageLayer } : {}),
    });
    return this.getForceLayers();
  }

  getForceLayers(): ForceVisualizationLayers {
    return {
      elasticLayer: this.sceneOverlays.elasticLayer,
      linkageLayer: this.sceneOverlays.linkageLayer,
    };
  }

  setBodyOpaque(opaque: boolean): boolean {
    if (this.disposed) return this.sceneOverlays.opaqueBody;
    this.setSceneOverlays({ opaqueBody: Boolean(opaque) });
    return this.sceneOverlays.opaqueBody;
  }

  getBodyOpaque(): boolean {
    return this.sceneOverlays.opaqueBody;
  }

  setWheelsOpaque(opaque: boolean): boolean {
    if (this.disposed) return this.sceneOverlays.opaqueWheels;
    this.setSceneOverlays({ opaqueWheels: Boolean(opaque) });
    return this.sceneOverlays.opaqueWheels;
  }

  getWheelsOpaque(): boolean {
    return this.sceneOverlays.opaqueWheels;
  }

  getLinkageForces() {
    return this.car?.getLinkageForces?.() ?? [];
  }

  setOverlayVisibility(patch: Partial<RendererOverlayVisibility>): RendererOverlayVisibility {
    return this.setSceneOverlays(patch);
  }

  getOverlayVisibility(): RendererOverlayVisibility {
    return this.getSceneOverlays();
  }

  setTrackGeometry(snapshot: TrackGeometrySnapshot): TrackGeometrySnapshot {
    if (this.disposed) return this.getTrackGeometry();
    const cloned = cloneTrackGeometrySnapshot(snapshot);
    this.trackGeometryLocked = true;
    this.applyTrackGeometryInternal(cloned);
    return this.getTrackGeometry();
  }

  getTrackGeometry(): TrackGeometrySnapshot {
    return cloneTrackGeometrySnapshot(this.trackGeometry);
  }

  isTrackGeometryLocked(): boolean {
    return this.trackGeometryLocked;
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
    return !this.sceneOverlays.opaqueBody;
  }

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
    const syncedGraphics = graphicsSettingsForQualityPreset(preset);
    this.qualityPreset = preset;
    this.graphicsOverrideActive = false;
    this.graphicsSettings = syncedGraphics;
    this.displayPreferences = {
      ...this.displayPreferences,
      graphics: { ...syncedGraphics },
    };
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
    this.car?.setGeometryTier?.(syncedGraphics.geometryTier);
    this.applyShadowResolution(syncedGraphics.shadowResolution);
    this.syncKeyLightShadow();
    this.submittedRenderSeq = 0;

    if (this.inFlightRender !== null || this.inSyncRender) {
      this.postProcessing?.abortPrecompile?.();
      this.pendingPostProcessingSync = 'preset';
    } else {
      this.pendingPostProcessingSync = null;
      this.renderer?.setPixelRatio?.(this.clampedRenderState.effectivePixelRatio);
      if (this.renderer) {
        this.recordAppliedRendererSize(
          this.renderer,
          this.width,
          this.height,
          this.clampedRenderState.effectivePixelRatio,
        );
      }
      if (this.postProcessing) {
        this.postProcessing.setSize(this.width, this.height, this.baseDpr, {
          skipRendererResize: true,
        });
        this.postProcessing.setQualityPreset(preset);
      }
    }
    this.markVisualDirty();
  }

  resize(width: number, height: number, dpr = this.baseDpr): void {
    if (this.disposed) return;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return;
    }
    const nextWidth = Math.max(1, Math.round(width));
    const nextHeight = Math.max(1, Math.round(height));
    const nextBaseDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : this.baseDpr;
    this.width = nextWidth;
    this.height = nextHeight;
    this.baseDpr = nextBaseDpr;
    this.maxTextureDimension2D = detectMaxTextureDimension2D(this.renderer);
    const nextClamped = this.graphicsOverrideActive
      ? computeClampedRenderResolution(
          nextWidth,
          nextHeight,
          nextBaseDpr,
          this.graphicsSettings.renderScalePct,
          this.maxTextureDimension2D,
        )
      : computeClampedRenderResolution(
          nextWidth,
          nextHeight,
          Math.min(nextBaseDpr, getQualityDprCap(this.qualityPreset)),
          100,
          this.maxTextureDimension2D,
        );
    this.clampedRenderState = nextClamped;

    const renderer = this.renderer;
    const rendererInitialized =
      Boolean(renderer) &&
      renderer._initialized !== false &&
      (typeof renderer.hasInitialized !== 'function' || renderer.hasInitialized());
    const dom = renderer?.domElement;
    const expectedBackingWidth = Math.floor(nextWidth * nextClamped.effectivePixelRatio);
    const expectedBackingHeight = Math.floor(nextHeight * nextClamped.effectivePixelRatio);
    const canvasDimensionsMatch =
      dom !== undefined &&
      dom !== null &&
      typeof dom.width === 'number' &&
      typeof dom.height === 'number' &&
      dom.width > 0 &&
      dom.height > 0 &&
      dom.width === expectedBackingWidth &&
      dom.height === expectedBackingHeight;

    if (
      rendererInitialized &&
      this.appliedRendererForSize === renderer &&
      nextWidth === this.appliedWidth &&
      nextHeight === this.appliedHeight &&
      Object.is(nextClamped.effectivePixelRatio, this.appliedEffectiveDpr) &&
      canvasDimensionsMatch
    ) {
      this.cameraController.setViewportSize(nextWidth, nextHeight);
      return;
    }

    renderer?.setPixelRatio?.(nextClamped.effectivePixelRatio);
    renderer?.setSize?.(nextWidth, nextHeight, true);
    if (renderer) {
      this.recordAppliedRendererSize(
        renderer,
        nextWidth,
        nextHeight,
        nextClamped.effectivePixelRatio,
      );
    }
    this.cameraController.setViewportSize(nextWidth, nextHeight);
    this.postProcessing?.setSize(nextWidth, nextHeight, nextBaseDpr, {
      skipRendererResize: true,
    });
    this.markVisualDirty();
  }

  private buildFxToggleView(): FxToggleView {
    return {
      showBrakeGlow: this.displayPreferences.showBrakeGlow,
      showSparks: this.displayPreferences.showSparks,
      showTireMarks: this.displayPreferences.showTireMarks,
      showAeroFlow: this.sceneOverlays.showAeroFlow,
    };
  }

  private syncVisualStateToModules(): void {
    const carView: CarOverlayView = {
      ...this.sceneOverlays,
      showTires: this.showTires,
    };
    this.car?.applyView(carView);
    this.car?.setBodyOpaque?.(this.sceneOverlays.opaqueBody);
    this.car?.setWheelsOpaque?.(this.sceneOverlays.opaqueWheels);
    this.car?.setForceLayers?.({
      elasticLayer: this.sceneOverlays.elasticLayer,
      linkageLayer: this.sceneOverlays.linkageLayer,
    });
    this.venue?.applyView(this.sceneOverlays);
    this.fx?.applyView(this.buildFxToggleView());
    if (this.materials && this.fx) {
      this.materials.setBrakeGlowHook(this.fx.getBrakeGlowHook());
    }
  }

  private applyTrackGeometryInternal(snapshot: TrackGeometrySnapshot): void {
    const dimsChanged = !dimsEqual(this.appliedGeometry?.dims ?? null, snapshot.dims);
    const geometryChanged = !trackGeometryStructureEqual(this.appliedGeometry, snapshot);
    const setupChanged = !setupRenderSnapshotsEqual(
      this.appliedSetup,
      snapshot.setup,
      this.appliedGeometry?.inputSnapshot?.vehicle.dryMass,
      snapshot.inputSnapshot?.vehicle.dryMass,
    );
    const slopeBankChanged =
      !Object.is(this.appliedSlope, snapshot.slopeDeg) ||
      !Object.is(this.appliedBank, snapshot.bankDeg);

    this.trackGeometry = snapshot;
    this.appliedGeometry = cloneTrackGeometrySnapshot(snapshot);
    this.appliedSetup = { ...snapshot.setup };

    if (geometryChanged || setupChanged) {
      if (this.car?.setTrackGeometry) {
        this.car.setTrackGeometry(snapshot);
      } else {
        this.car?.updateDims(snapshot.dims);
      }
      if (dimsChanged) {
        this.postProcessing?.updateDims?.(snapshot.dims);
      }
      if (geometryChanged && this.car) {
        this.cameraController.setMechanicsAnchors(this.car.getMechanicsPoints());
      }
      this.subsystemPicker.updateFromSnapshot(snapshot);
    }
    this.fx?.setTrackGeometry?.(snapshot);
    this.syncRoadSlopeBank(snapshot.slopeDeg, snapshot.bankDeg);
    this.syncKeyLightShadow();
    if (geometryChanged || setupChanged || slopeBankChanged) {
      this.roadGroup.updateMatrixWorld?.(true);
      if (this.lastCanonicalSlot) {
        const core = this.lastCanonicalSlot.core;
        const extension = this.lastCanonicalSlot.extension;
        this.car?.applyFrame(core, extension, snapshot);
        this.venue?.applyFrame(core, extension, snapshot.dims);
        const steerRad = extractFrontSteerRadFromFrame(core);
        const csOpts = this.contactShadowOptsScratch;
        csOpts.extension = extension;
        csOpts.dims = snapshot.dims;
        csOpts.steerRad = steerRad;
        this.contactShadowViewScratch.showTires = this.showTires;
        this.postProcessing?.updateContactShadows(core, this.contactShadowViewScratch, csOpts);
      }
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
      this.markSceneStructureDirty(true);
      this.markVisualDirty();
    }
  }

  async precompileAsync(): Promise<void> {
    if (this.disposed) {
      return;
    }

    while (true) {
      try {
        await this.waitForBackendReady();
      } catch {
        return;
      }
      if (this.disposed) {
        return;
      }
      if (!this.inFlightRender) {
        break;
      }
      await this.inFlightRender.catch(() => {});
      if (this.disposed) {
        return;
      }
    }

    if (this.disposed || this.contextLost || this.contextRecovering || !this.renderer) {
      return;
    }

    this.flushPendingPostProcessingSyncNow();

    let releasePrecompile!: () => void;
    const precompileTurn = new Promise<void>((resolve) => {
      releasePrecompile = resolve;
    });
    this.inFlightRender = precompileTurn;

    try {
      this.syncKeyLightShadow();
      this.scene?.updateMatrixWorld?.(true);
      this.cameraController?.camera?.updateMatrixWorld?.(true);

      if (this.postProcessing?.precompileAsync) {
        await this.postProcessing.precompileAsync(this.scene, this.cameraController.camera);
        return;
      }

      if (
        this.activeBackend === 'webgpu' &&
        !this.renderer?.backend?.isWebGLBackend &&
        this.renderer?._isDeviceLost !== true &&
        typeof this.renderer?.compileAsync === 'function'
      ) {
        await this.renderer.compileAsync(this.scene, this.cameraController.camera);
        this.renderer._nodes?.nodeFrame?.update?.();
      }
    } finally {
      if (this.inFlightRender === precompileTurn) {
        this.inFlightRender = null;
      }
      try {
        this.flushPendingPostProcessingSyncNow();
      } finally {
        releasePrecompile();
      }
    }
  }

  private createFenceWatchdog(
    timeoutMs: number | undefined,
    externalSignal: AbortSignal | undefined,
  ): {
    readonly signal: AbortSignal;
    readonly dispose: () => void;
  } {
    const controller = new AbortController();
    this.activeFenceControllers.add(controller);
    let timerId: ReturnType<typeof setTimeout> | null = null;
    const onExternalAbort = (): void => {
      controller.abort();
    };
    if (externalSignal?.aborted) {
      controller.abort();
    } else if (externalSignal) {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    if (
      !controller.signal.aborted &&
      typeof timeoutMs === 'number' &&
      Number.isFinite(timeoutMs)
    ) {
      if (timeoutMs <= 0) {
        controller.abort();
      } else {
        timerId = setTimeout(() => {
          controller.abort();
        }, timeoutMs);
      }
    }
    let cleaned = false;
    return {
      signal: controller.signal,
      dispose: (): void => {
        if (cleaned) return;
        cleaned = true;
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
        externalSignal?.removeEventListener('abort', onExternalAbort);
        this.activeFenceControllers.delete(controller);
      },
    };
  }

  private static waitForFenceBackoffTick(
    delayMs: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (signal.aborted) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timerId: ReturnType<typeof setTimeout> | null = null;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
        signal.removeEventListener('abort', onAbort);
        resolve(ok);
      };
      const onAbort = (): void => {
        finish(false);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) {
        finish(false);
        return;
      }
      timerId = setTimeout(() => {
        finish(!signal.aborted);
      }, delayMs);
    });
  }

  renderPreparedFrameSync(
    frame: FrameTelemetryInput | null,
    options?: RenderFrameOptions | null,
  ): RenderFrameStats | null {
    if (
      this.disposed ||
      !this.renderer ||
      this.pendingBackendOps > 0 ||
      this.pendingRecovery !== null ||
      this.inFlightRender !== null ||
      this.inSyncRender ||
      this.contextLost ||
      this.contextRecovering
    ) {
      return null;
    }
    if (this.renderer._isDeviceLost === true) {
      return null;
    }
    const gl = this.renderer?.backend?.gl;
    if (typeof gl?.isContextLost === 'function' && gl.isContextLost()) {
      return null;
    }
    if (typeof this.renderer.hasInitialized === 'function' && !this.renderer.hasInitialized()) {
      return null;
    }
    if (this.renderer._initialized === false) {
      return null;
    }

    this.flushPendingPostProcessingSyncNow();
    if (this.postProcessing && typeof this.postProcessing.renderSync !== 'function') {
      return null;
    }

    this.inSyncRender = true;
    try {
      const prepared = this.prepareFrameForSubmission(frame, 0, options);
      const syncCommitted = this.renderCurrentSceneSync();
      if (syncCommitted !== true) {
        this.resetSubmittedRenderState();
        return null;
      }
      return this.finalizeRenderedFrameStats(prepared, true);
    } catch (err) {
      this.resetSubmittedRenderState();
      throw err;
    } finally {
      this.inSyncRender = false;
      this.flushPendingPostProcessingSyncNow();
    }
  }

  async waitForGpuFrameFence(options?: WaitForGpuFrameFenceOptions): Promise<boolean> {
    const renderer = this.renderer;
    const isFenceStateValid = (): boolean =>
      !this.disposed &&
      !this.contextLost &&
      !this.contextRecovering &&
      this.renderer === renderer &&
      Boolean(renderer) &&
      renderer._isDeviceLost !== true &&
      this.submittedRenderSeq > 0 &&
      this.inFlightRender === null &&
      this.pendingBackendOps === 0 &&
      this.pendingPostProcessingSync === null &&
      this.lastStats.drawCalls > 0;

    if (!renderer || !isFenceStateValid() || options?.signal?.aborted) {
      return false;
    }

    if (this.activeBackend === 'webgpu') {
      const device = renderer?.backend?.device;
      const queue = device?.queue;
      if (typeof queue?.onSubmittedWorkDone !== 'function') {
        return false;
      }
      const watchdog = this.createFenceWatchdog(options?.timeoutMs, options?.signal);
      let onWatchdogAbort: (() => void) | null = null;
      try {
        if (watchdog.signal.aborted) {
          return false;
        }
        const racers: Promise<'done' | 'lost' | 'aborted'>[] = [];
        if (device?.lost && typeof device.lost.then === 'function') {
          racers.push(
            Promise.resolve(device.lost).then(
              () => 'lost' as const,
              () => 'lost' as const,
            ),
          );
        }
        racers.push(
          new Promise<'aborted'>((resolve) => {
            if (watchdog.signal.aborted) {
              resolve('aborted');
              return;
            }
            onWatchdogAbort = () => resolve('aborted');
            watchdog.signal.addEventListener('abort', onWatchdogAbort, { once: true });
          }),
        );
        racers.push(
          Promise.resolve(queue.onSubmittedWorkDone()).then(
            () => 'done' as const,
            () => 'lost' as const,
          ),
        );
        const outcome = await Promise.race(racers);
        if (outcome !== 'done' || watchdog.signal.aborted) {
          return false;
        }
        return isFenceStateValid();
      } catch {
        return false;
      } finally {
        if (onWatchdogAbort) {
          watchdog.signal.removeEventListener('abort', onWatchdogAbort);
        }
        watchdog.dispose();
      }
    }

    const gl = renderer?.backend?.gl;
    if (
      !gl ||
      typeof gl.fenceSync !== 'function' ||
      typeof gl.flush !== 'function' ||
      typeof gl.clientWaitSync !== 'function' ||
      typeof gl.deleteSync !== 'function'
    ) {
      return false;
    }
    const isGlLost = (): boolean =>
      typeof gl.isContextLost === 'function' && gl.isContextLost();
    if (isGlLost() || options?.signal?.aborted) {
      return false;
    }

    const syncCondition = gl.SYNC_GPU_COMMANDS_COMPLETE ?? 0x9117;
    const signaled = typeof gl.SIGNALED === 'number' ? gl.SIGNALED : 0x9119;
    const alreadySignaled = gl.ALREADY_SIGNALED ?? 0x911a;
    const timeoutExpired = gl.TIMEOUT_EXPIRED ?? 0x911b;
    const conditionSatisfied = gl.CONDITION_SATISFIED ?? 0x911c;
    const waitFailed = gl.WAIT_FAILED ?? 0x911d;

    const rawTimeoutMs = options?.timeoutMs;
    const safeTimeoutMs =
      typeof rawTimeoutMs === 'number' && Number.isFinite(rawTimeoutMs)
        ? Math.max(0, rawTimeoutMs)
        : RendererEngine.DEFAULT_WEBGL2_FENCE_TIMEOUT_MS;

    let sync: WebGLSync | null = null;
    let watchdog: { readonly signal: AbortSignal; readonly dispose: () => void } | null = null;
    try {
      sync = gl.fenceSync(syncCondition, 0);
      if (!sync) {
        return false;
      }
      gl.flush();

      if (!isFenceStateValid() || isGlLost() || options?.signal?.aborted) {
        return false;
      }
      const initialStatus = gl.clientWaitSync(sync, 0, 0);
      if (
        initialStatus === alreadySignaled ||
        initialStatus === conditionSatisfied ||
        initialStatus === signaled
      ) {
        return isFenceStateValid() && !isGlLost() && !options?.signal?.aborted;
      }
      if (
        initialStatus === waitFailed ||
        initialStatus !== timeoutExpired ||
        safeTimeoutMs <= 0
      ) {
        return false;
      }

      watchdog = this.createFenceWatchdog(safeTimeoutMs, options?.signal);
      let backoffMs = RendererEngine.WEBGL2_FENCE_INITIAL_BACKOFF_MS;
      while (!watchdog.signal.aborted) {
        const tickOk = await RendererEngine.waitForFenceBackoffTick(backoffMs, watchdog.signal);
        if (!tickOk || watchdog.signal.aborted || !isFenceStateValid() || isGlLost()) {
          return false;
        }
        const status = gl.clientWaitSync(sync, 0, 0);
        if (status === alreadySignaled || status === conditionSatisfied || status === signaled) {
          return isFenceStateValid() && !isGlLost() && !watchdog.signal.aborted;
        }
        if (status === waitFailed || status !== timeoutExpired) {
          return false;
        }
        backoffMs = Math.min(RendererEngine.WEBGL2_FENCE_MAX_BACKOFF_MS, backoffMs * 2);
      }
      return false;
    } catch {
      return false;
    } finally {
      watchdog?.dispose();
      if (sync) {
        try {
          gl.deleteSync(sync);
        } catch {
        }
      }
    }
  }

  async renderFrame(
    frame: FrameTelemetryInput | null,
    wallDtS: number,
    options?: RenderFrameOptions | null,
  ): Promise<RenderFrameStats> {
    if (this.disposed) {
      throw new Error('RendererEngine is disposed');
    }

    while (true) {
      await this.waitForBackendReady();
      if (!this.inFlightRender) {
        break;
      }
      await this.inFlightRender.catch(() => {});
      if (this.disposed) {
        throw new Error('RendererEngine is disposed');
      }
    }

    this.flushPendingPostProcessingSyncNow();

    let releaseRender!: () => void;
    const renderTurn = new Promise<void>((resolve) => {
      releaseRender = resolve;
    });
    this.inFlightRender = renderTurn;

    try {
      return await this.executeRenderFrame(frame, wallDtS, options);
    } finally {
      if (this.inFlightRender === renderTurn) {
        this.inFlightRender = null;
      }
      try {
        this.flushPendingPostProcessingSyncNow();
      } finally {
        releaseRender();
      }
    }
  }

  private prepareFrameForSubmission(
    frame: FrameTelemetryInput | null,
    wallDtS: number,
    options?: RenderFrameOptions | null,
  ): {
    readonly renderer: any;
    readonly t0: number;
    readonly steadyTrimFlowPreview: boolean;
    readonly renderedCameraRevision: number;
    readonly renderedVisualRevision: number;
    readonly hasInfoReset: boolean;
    readonly preDrawCalls: number | null;
    readonly preTriangles: number | null;
  } {
    const renderOpts = options ?? undefined;
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const safeWallDtS = Number.isFinite(wallDtS) && wallDtS > 0 ? wallDtS : 0;

    if (renderOpts?.trackGeometry) {
      this.setTrackGeometry(renderOpts.trackGeometry);
    }
    if (renderOpts?.force) {
      this.markSceneStructureDirty(true);
      this.markVisualDirty();
    }

    const activeGeometry = this.trackGeometry;
    const hasExplicitSimAdvance =
      typeof renderOpts?.simAdvanceS === 'number' && Number.isFinite(renderOpts.simAdvanceS);
    const explicitSimAdvanceS = hasExplicitSimAdvance ? (renderOpts!.simAdvanceS as number) : undefined;
    const seekDiscontinuity = Boolean(renderOpts?.seekDiscontinuity);
    const steadyTrimFlowPreview = Boolean(renderOpts?.steadyTrimFlowPreview);

    const applyPayload = (
      rawCore: Float64Array,
      rawExtension: Float64Array,
      seq: number,
      simTime: number,
    ): CanonicalFrameSlot | null => {
      if (!isFramePoseFinite(rawCore)) {
        return null;
      }

      if (Number.isFinite(simTime)) {
        this.lastSimTime = simTime;
      }
      this.lastFrameSeq = Number.isFinite(seq) ? seq : this.lastFrameSeq;

      const canonical = this.canonicalizer.canonicalize(rawCore, rawExtension);
      this.lastCanonicalSlot = canonical;
      const core = canonical.core;
      const extension = canonical.extension;

      this.car?.applyFrame(core, extension, activeGeometry);
      this.venue?.applyFrame(core, extension, activeGeometry.dims);

      const steerRad = extractFrontSteerRadFromFrame(core);
      const csOpts = this.contactShadowOptsScratch;
      csOpts.extension = extension;
      csOpts.dims = activeGeometry.dims;
      csOpts.steerRad = steerRad;
      this.contactShadowViewScratch.showTires = this.showTires;
      this.postProcessing?.updateContactShadows(
        core,
        this.contactShadowViewScratch,
        csOpts,
      );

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
      const canonical = applyPayload(
        frame.core,
        frame.extension,
        frame.frameSeq,
        frame.simTime,
      );
      if (canonical && this.fx) {
        const fxInput = this.fxFrameInputScratch;
        fxInput.frameSeq = frame.frameSeq;
        fxInput.simTime = frame.simTime;
        fxInput.core = canonical.core;
        fxInput.extension = canonical.extension;
        this.fx.update(fxInput, safeWallDtS, activeGeometry, this.car?.fxAnchors, fxOpts);
      }
    }

    const fxActiveDraws = this.fx
      ? (typeof this.fx.getActiveDrawCalls === 'function'
          ? this.fx.getActiveDrawCalls()
          : this.fx.getStats().activeDrawCalls)
      : 0;
    if (fxActiveDraws !== this.lastFxActiveDrawCalls) {
      this.lastFxActiveDrawCalls = fxActiveDraws;
      this.markSceneStructureDirty(true);
    }

    this.syncKeyLightShadow();
    this.cameraController.update(safeWallDtS);

    const renderedCameraRevision = this.cameraController.getPoseRevision();
    const renderedVisualRevision = this.visualRevision;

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

    return {
      renderer: this.renderer,
      t0,
      steadyTrimFlowPreview,
      renderedCameraRevision,
      renderedVisualRevision,
      hasInfoReset,
      preDrawCalls,
      preTriangles,
    };
  }

  private finalizeRenderedFrameStats(
    prepared: {
      readonly renderer: any;
      readonly t0: number;
      readonly steadyTrimFlowPreview: boolean;
      readonly renderedCameraRevision: number;
      readonly renderedVisualRevision: number;
      readonly hasInfoReset: boolean;
      readonly preDrawCalls: number | null;
      readonly preTriangles: number | null;
    },
    renderCommitted: boolean,
  ): RenderFrameStats {
    const fxStats = this.fx?.getStats() ?? DEFAULT_FX_STATS;
    const activeRenderer = prepared.renderer;
    const glLost =
      typeof activeRenderer?.backend?.gl?.isContextLost === 'function' &&
      activeRenderer.backend.gl.isContextLost();
    const renderAborted =
      !renderCommitted ||
      this.disposed ||
      this.contextLost ||
      this.contextRecovering ||
      !activeRenderer ||
      this.renderer !== activeRenderer ||
      activeRenderer._isDeviceLost === true ||
      glLost;

    const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (!renderAborted) {
      this.lastRenderedCameraRevision = prepared.renderedCameraRevision;
      this.lastRenderedVisualRevision = prepared.renderedVisualRevision;
      this.lastSteadyTrimPreviewActive = Boolean(
        prepared.steadyTrimFlowPreview && fxStats.activeStreamlines > 0,
      );
      if (this.lastRenderStampMs !== null) {
        const frameDeltaMs = t1 - this.lastRenderStampMs;
        if (frameDeltaMs > 0.25 && frameDeltaMs < 2000) {
          const instFps = 1000 / frameDeltaMs;
          this.rollingFps = this.rollingFps > 0 ? this.rollingFps * 0.85 + instFps * 0.15 : instFps;
        }
      }
      this.lastRenderStampMs = t1;
    }

    const timing = renderAborted ? undefined : this.postProcessing?.getTimingStats();
    const postInfoRender = activeRenderer?.info?.render;

    this.refreshDrawCallCountsIfDirty();
    const mainSceneDrawCalls = renderAborted ? 0 : this.cachedMainSceneDrawCalls;
    const shadowDrawCalls = renderAborted ? 0 : this.cachedShadowDrawCalls;
    const postProcessingPasses = renderAborted ? 0 : (this.postProcessing?.getPassCount?.() ?? 0);

    let singleFrameDrawCalls = 0;
    let singleFrameTriangles = 0;
    if (!renderAborted) {
      if (typeof postInfoRender?.drawCalls === 'number' && Number.isFinite(postInfoRender.drawCalls)) {
        if (prepared.hasInfoReset) {
          singleFrameDrawCalls = Math.max(0, postInfoRender.drawCalls);
        } else if (prepared.preDrawCalls !== null) {
          singleFrameDrawCalls = Math.max(0, postInfoRender.drawCalls - prepared.preDrawCalls);
        } else {
          singleFrameDrawCalls = Math.max(0, postInfoRender.drawCalls);
        }
      }
      if (typeof postInfoRender?.triangles === 'number' && Number.isFinite(postInfoRender.triangles)) {
        if (prepared.hasInfoReset) {
          singleFrameTriangles = Math.max(0, postInfoRender.triangles);
        } else if (prepared.preTriangles !== null) {
          singleFrameTriangles = Math.max(0, postInfoRender.triangles - prepared.preTriangles);
        } else {
          singleFrameTriangles = Math.max(0, postInfoRender.triangles);
        }
      }
    }

    if (!renderAborted && singleFrameDrawCalls > 0) {
      this.submittedRenderSeq += 1;
    } else {
      this.submittedRenderSeq = 0;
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
      gpuFrameMs: renderAborted ? null : (timing?.gpuFrameMs ?? null),
      cpuFrameMs: renderAborted ? 0 : (timing?.cpuSubmitMs ?? Math.max(0, t1 - prepared.t0)),
      fxStats,
      lifecycle: this.lifecycle.getStats(),
    };
    return this.lastStats;
  }

  private async executeRenderFrame(
    frame: FrameTelemetryInput | null,
    wallDtS: number,
    options?: RenderFrameOptions | null,
  ): Promise<RenderFrameStats> {
    if (
      this.disposed ||
      this.contextLost ||
      this.contextRecovering ||
      !this.renderer ||
      this.renderer._isDeviceLost === true ||
      (typeof this.renderer?.backend?.gl?.isContextLost === 'function' &&
        this.renderer.backend.gl.isContextLost())
    ) {
      this.resetSubmittedRenderState();
      return this.lastStats;
    }

    const prepared = this.prepareFrameForSubmission(frame, wallDtS, options);
    let committed = false;
    try {
      committed = await this.renderCurrentScene();
    } catch (err) {
      this.resetSubmittedRenderState();
      throw err;
    }
    return this.finalizeRenderedFrameStats(prepared, committed);
  }

  private renderCurrentSceneSync(): boolean | null {
    if (this.disposed || this.contextLost || this.contextRecovering || !this.renderer) {
      return null;
    }
    if (this.renderer._isDeviceLost === true) {
      return null;
    }
    const gl = this.renderer?.backend?.gl;
    if (typeof gl?.isContextLost === 'function' && gl.isContextLost()) {
      return null;
    }
    if (this.postProcessing) {
      if (typeof this.postProcessing.renderSync !== 'function') {
        return null;
      }
      this.postProcessing.renderSync(this.scene, this.cameraController.camera);
      return true;
    }
    const releaseHook = installOrthoBackgroundHook(this.renderer);
    try {
      if (typeof this.renderer?.render === 'function') {
        this.renderer.render(this.scene, this.cameraController.camera);
        return true;
      }
      return null;
    } finally {
      releaseHook();
    }
  }

  private async renderCurrentScene(): Promise<boolean> {
    const activeRenderer = this.renderer;
    if (this.disposed || this.contextLost || this.contextRecovering || !activeRenderer) {
      return false;
    }
    if (activeRenderer._isDeviceLost === true) {
      return false;
    }
    const gl = activeRenderer?.backend?.gl;
    if (typeof gl?.isContextLost === 'function' && gl.isContextLost()) {
      return false;
    }
    if (this.postProcessing) {
      await this.postProcessing.render(this.scene, this.cameraController.camera);
      return (
        !this.disposed &&
        !this.contextLost &&
        !this.contextRecovering &&
        this.renderer === activeRenderer &&
        activeRenderer._isDeviceLost !== true &&
        !(typeof gl?.isContextLost === 'function' && gl.isContextLost())
      );
    }
    const releaseHook = installOrthoBackgroundHook(activeRenderer);
    try {
      if (typeof activeRenderer?.renderAsync === 'function') {
        await activeRenderer.renderAsync(this.scene, this.cameraController.camera);
      } else if (typeof activeRenderer?.render === 'function') {
        activeRenderer.render(this.scene, this.cameraController.camera);
      } else {
        return false;
      }
      return (
        !this.disposed &&
        !this.contextLost &&
        !this.contextRecovering &&
        this.renderer === activeRenderer &&
        activeRenderer._isDeviceLost !== true &&
        !(typeof gl?.isContextLost === 'function' && gl.isContextLost())
      );
    } finally {
      releaseHook();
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
    const rawDstW = options?.width ?? srcW;
    const rawDstH = options?.height ?? srcH;
    const dstW = Math.max(1, Math.round(Number.isFinite(rawDstW) && rawDstW > 0 ? rawDstW : srcW));
    const dstH = Math.max(1, Math.round(Number.isFinite(rawDstH) && rawDstH > 0 ? rawDstH : srcH));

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
    this.submittedRenderSeq = 0;
    this.pendingPostProcessingSync = null;
    this.pendingLifecycleReplayEvent = null;
    this.resetAppliedRendererSize();
    this.abortActiveFences();
    this.contextLifecycleListeners.clear();
    this.postProcessing?.abortPrecompile?.();
    const renderer = this.renderer;
    this.detachRendererRecoveryHandlers(renderer);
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

    if (renderer) {
      try {
        if ('onDeviceLost' in renderer) {
          renderer.onDeviceLost = NOOP_DEVICE_LOST;
        }
        if (renderer.backend && 'trackTimestamp' in renderer.backend) {
          renderer.backend.trackTimestamp = false;
        }
        const pools = renderer.backend?.timestampQueryPool;
        if (pools && typeof pools === 'object') {
          for (const pool of Object.values(pools) as Array<{ trackTimestamp?: boolean } | null>) {
            if (pool && typeof pool === 'object' && 'trackTimestamp' in pool) {
              pool.trackTimestamp = false;
            }
          }
        }
      } catch {
      }
    }

    const fx = this.fx;
    this.fx = null;
    const postProcessing = this.postProcessing;
    this.postProcessing = null;
    const venue = this.venue;
    this.venue = null;
    const car = this.car;
    this.car = null;
    const materials = this.materials;
    this.materials = null;
    const sceneLights = this.sceneLights;
    this.sceneLights = null;
    const sceneBackdrop = this.sceneBackdrop;
    this.sceneBackdrop = null;
    this.renderer = null;

    const finalizeModulesAndRenderer = (): Promise<void> => {
      const pendingTimestamp = postProcessing?.getPendingTimestampPromise?.() ?? null;
      fx?.dispose();
      postProcessing?.dispose();
      venue?.dispose();
      car?.dispose();
      materials?.dispose();
      this.cameraController.dispose();
      if (sceneLights) {
        sceneLights.unmount(this.scene);
        sceneLights.dispose(this.lifecycle);
      }
      if (sceneBackdrop) {
        if (this.scene.backgroundNode === sceneBackdrop.backgroundNode) {
          this.scene.backgroundNode = null;
        }
        sceneBackdrop.dispose();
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

      const dom = renderer?.domElement;
      if (dom && dom.parentNode === this.container) {
        this.container.removeChild(dom);
      }
      return RendererEngine.disposeRendererGracefully(renderer, [pendingTimestamp]);
    };

    if (!pendingRender) {
      this.pendingDisposePromise = finalizeModulesAndRenderer();
      return;
    }

    let timerId: ReturnType<typeof setTimeout> | null = null;
    const renderDrain = Promise.resolve(pendingRender).then(
      () => undefined,
      () => undefined,
    );
    const timeoutDrain = new Promise<void>((resolve) => {
      timerId = setTimeout(resolve, RendererEngine.TIMESTAMP_DRAIN_TIMEOUT_MS);
    });
    this.pendingDisposePromise = Promise.race([renderDrain, timeoutDrain])
      .catch(() => undefined)
      .then(() => {
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
        return finalizeModulesAndRenderer();
      });
  }
}

export { RendererEngine as FS01Renderer };

export async function createRendererEngine(
  options: RendererEngineCreateOptions,
): Promise<RendererEngine> {
  return RendererEngine.create(options);
}
