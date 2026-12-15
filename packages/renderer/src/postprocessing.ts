import {
  ACESFilmicToneMapping,
  Color,
  InstancedBufferAttribute,
  InstancedMesh,
  LinearSRGBColorSpace,
  Matrix4,
  MeshBasicNodeMaterial,
  NoToneMapping,
  OrthographicCamera,
  PlaneGeometry,
  PostProcessing,
  Quaternion,
  SRGBColorSpace,
  TimestampQuery,
  UnsignedByteType,
  Vector3,
} from 'three/webgpu';
import {
  attribute,
  cameraPosition,
  clamp,
  convertToTexture,
  dot,
  exp,
  float,
  fract,
  length,
  mix,
  mrt,
  normalView,
  normalWorld,
  normalize,
  output,
  pass,
  positionWorld,
  screenCoordinate,
  screenUV,
  sin,
  smoothstep,
  toneMapping,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
  viewportDepthTexture,
} from 'three/tsl';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { denoise } from 'three/addons/tsl/display/DenoiseNode.js';
import { smaa } from 'three/addons/tsl/display/SMAANode.js';
import { CORE_FRAME_OFFSETS, FRAME_EXTENSION_OFFSETS } from '@fs01/protocol';
import type { CompiledChassisDimsV1, GraphicsSettingsV1, QualityPreset } from '@fs01/protocol';
import { REF_DIMS } from './shaders/bodyDeform';
import type {
  ContactShadowUpdateOptions,
  LifecycleTrackerLike,
  PostProcessingHandle,
  PostProcessingSizeOptions,
  PostProcessingTimingStats,
} from './types';

export interface QualityPresetConfig {
  readonly preset: QualityPreset;
  readonly dprCap: number;
  readonly gtaoEnabled: boolean;
  readonly gtaoResolutionScale: number;
  readonly gtaoSamples: number;
  readonly gtaoRadius: number;
  readonly gtaoThickness: number;
  readonly gtaoScale: number;
  readonly denoiseEnabled: boolean;
  readonly denoiseLumaPhi: number;
  readonly denoiseDepthPhi: number;
  readonly denoiseNormalPhi: number;
  readonly denoiseRadius: number;
  readonly bloomEnabled: boolean;
  readonly bloomStrength: number;
  readonly bloomRadius: number;
  readonly bloomThreshold: number;
  readonly bloomSmoothWidth: number;
  readonly smaaEnabled: boolean;
  readonly contactShadowsEnabled: boolean;
  readonly grainIntensity: number;
}

export const QUALITY_PRESETS: Readonly<Record<QualityPreset, QualityPresetConfig>> = Object.freeze({
  ultra: Object.freeze({
    preset: 'ultra',
    dprCap: 2.0,
    gtaoEnabled: true,
    gtaoResolutionScale: 1.0,
    gtaoSamples: 16,
    gtaoRadius: 0.35,
    gtaoThickness: 1.0,
    gtaoScale: 1.0,
    denoiseEnabled: true,
    denoiseLumaPhi: 5.0,
    denoiseDepthPhi: 5.0,
    denoiseNormalPhi: 5.0,
    denoiseRadius: 4.0,
    bloomEnabled: true,
    bloomStrength: 0.34,
    bloomRadius: 0.45,
    bloomThreshold: 1.35,
    bloomSmoothWidth: 0.10,
    smaaEnabled: true,
    contactShadowsEnabled: true,
    grainIntensity: 0.02,
  }),
  balanced: Object.freeze({
    preset: 'balanced',
    dprCap: 1.5,
    gtaoEnabled: true,
    gtaoResolutionScale: 0.5,
    gtaoSamples: 8,
    gtaoRadius: 0.35,
    gtaoThickness: 1.0,
    gtaoScale: 1.0,
    denoiseEnabled: true,
    denoiseLumaPhi: 5.0,
    denoiseDepthPhi: 5.0,
    denoiseNormalPhi: 5.0,
    denoiseRadius: 5.0,
    bloomEnabled: true,
    bloomStrength: 0.3,
    bloomRadius: 0.4,
    bloomThreshold: 1.40,
    bloomSmoothWidth: 0.10,
    smaaEnabled: true,
    contactShadowsEnabled: true,
    grainIntensity: 0.016,
  }),
  performance: Object.freeze({
    preset: 'performance',
    dprCap: 1.0,
    gtaoEnabled: false,
    gtaoResolutionScale: 0,
    gtaoSamples: 0,
    gtaoRadius: 0,
    gtaoThickness: 0,
    gtaoScale: 0,
    denoiseEnabled: false,
    denoiseLumaPhi: 0,
    denoiseDepthPhi: 0,
    denoiseNormalPhi: 0,
    denoiseRadius: 0,
    bloomEnabled: true,
    bloomStrength: 0.22,
    bloomRadius: 0.32,
    bloomThreshold: 1.48,
    bloomSmoothWidth: 0.10,
    smaaEnabled: false,
    contactShadowsEnabled: true,
    grainIntensity: 0.012,
  }),
});

export const STUDIO_CLEAR_COLOR_HEX = 0x0c131d;

export interface ClampedRenderResolution {
  readonly width: number;
  readonly height: number;
  readonly effectivePixelRatio: number;
  readonly effectiveRenderScalePct: number;
  readonly clampedByHardwareLimit: boolean;
}

export function computeClampedRenderResolution(
  cssWidth: number,
  cssHeight: number,
  baseDpr: number,
  renderScalePct: number,
  maxTextureDimension2D = 8192,
): ClampedRenderResolution {
  const safeW = Math.max(1, Math.round(Number.isFinite(cssWidth) && cssWidth > 0 ? cssWidth : 1280));
  const safeH = Math.max(1, Math.round(Number.isFinite(cssHeight) && cssHeight > 0 ? cssHeight : 720));
  const safeDpr = Number.isFinite(baseDpr) && baseDpr > 0 ? baseDpr : 1.0;
  const clampedScalePct = Math.max(50, Math.min(200, Number.isFinite(renderScalePct) ? renderScalePct : 100));
  const maxDim = Math.max(
    256,
    Math.floor(Number.isFinite(maxTextureDimension2D) && maxTextureDimension2D > 0 ? maxTextureDimension2D : 8192),
  );

  const desiredPixelRatio = safeDpr * (clampedScalePct / 100);
  const rawPxW = safeW * desiredPixelRatio;
  const rawPxH = safeH * desiredPixelRatio;
  const maxRawDim = Math.max(rawPxW, rawPxH);

  let effectivePixelRatio = desiredPixelRatio;
  let clampedByHardwareLimit = false;
  if (maxRawDim > maxDim) {
    effectivePixelRatio = desiredPixelRatio * (maxDim / maxRawDim);
    clampedByHardwareLimit = true;
  }

  const width = Math.max(1, Math.min(maxDim, Math.floor(safeW * effectivePixelRatio)));
  const height = Math.max(1, Math.min(maxDim, Math.floor(safeH * effectivePixelRatio)));
  const effectiveRenderScalePct = (effectivePixelRatio / safeDpr) * 100;

  return {
    width,
    height,
    effectivePixelRatio,
    effectiveRenderScalePct,
    clampedByHardwareLimit,
  };
}

export function srgbToLinearChannel(srgb: number): number {
  const c = Math.max(0, Math.min(1, srgb));
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export const BOTTOM_WARM_LINEAR: readonly [number, number, number] = Object.freeze([
  srgbToLinearChannel(0.32 * 0.055),
  srgbToLinearChannel(0.06 * 0.055),
  srgbToLinearChannel(0.02 * 0.055),
]);

export const TRANSPARENT_MRT_NORMAL_NODE: any = mrt({
  normal: vec4(0.0, 0.0, 0.0, 0.0),
});

export function isolateTransparentMrtNormal<
  T extends { mrtNode?: any; userData?: Record<string, unknown>; needsUpdate?: boolean },
>(material: T): T {
  if (!material || typeof material !== 'object') {
    return material;
  }
  const existingUserData =
    material.userData && typeof material.userData === 'object' ? material.userData : {};
  material.userData = {
    ...existingUserData,
    fs01IsolateMrtNormal: true,
  };
  material.mrtNode = TRANSPARENT_MRT_NORMAL_NODE;
  if ('needsUpdate' in material) {
    material.needsUpdate = true;
  }
  return material;
}

export interface SceneBackdropHandle {
  readonly backgroundNode: any;
  dispose(): void;
}

export function computeBackgroundSphereScale(camera: any): number {
  if (!camera?.isOrthographicCamera) return 1;
  const e = camera.projectionMatrix?.elements;
  if (!e || e.length < 16) return 1;
  const px = Math.abs(e[0]);
  const py = Math.abs(e[5]);
  if (!Number.isFinite(px) || !Number.isFinite(py) || px < 1e-6 || py < 1e-6) {
    return 1;
  }
  const ox = Number.isFinite(e[12]) ? Math.abs(e[12]) : 0;
  const oy = Number.isFinite(e[13]) ? Math.abs(e[13]) : 0;
  const maxX = (1 + ox) / px;
  const maxY = (1 + oy) / py;
  const radius = Math.hypot(maxX, maxY) * 1.5;
  return Number.isFinite(radius) && radius > 1 ? radius : 1;
}

const orthoBgMeshOriginals = new WeakMap<object, unknown>();

export function patchBackgroundMeshForOrthographic(mesh: any): boolean {
  if (!mesh || typeof mesh !== 'object') return false;
  if (orthoBgMeshOriginals.has(mesh)) return false;
  const origOnBeforeRender = mesh.onBeforeRender;
  orthoBgMeshOriginals.set(mesh, origOnBeforeRender);
  mesh.onBeforeRender = function fs01OrthoBackgroundOnBeforeRender(
    this: any,
    r: any,
    s: any,
    camera: any,
    geometry: any,
    material: any,
    group: any,
  ): void {
    const scale = computeBackgroundSphereScale(camera);
    if (this.matrixWorld && typeof this.matrixWorld.makeScale === 'function') {
      this.matrixWorld.makeScale(scale, scale, scale);
    }
    if (typeof origOnBeforeRender === 'function') {
      origOnBeforeRender.call(this, r, s, camera, geometry, material, group);
    } else if (camera?.matrixWorld && typeof this.matrixWorld?.copyPosition === 'function') {
      this.matrixWorld.copyPosition(camera.matrixWorld);
    }
  };
  return true;
}

function restoreBackgroundMeshForOrthographic(mesh: any): void {
  if (!mesh || typeof mesh !== 'object' || !orthoBgMeshOriginals.has(mesh)) return;
  mesh.onBeforeRender = orthoBgMeshOriginals.get(mesh);
  orthoBgMeshOriginals.delete(mesh);
}

interface OrthoBgHookState {
  readonly origUpdate: (...args: any[]) => unknown;
  readonly patchedMeshes: Set<any>;
  refCount: number;
}

const orthoBgRendererHooks = new WeakMap<object, OrthoBgHookState>();

export function installOrthoBackgroundHook(renderer: any): () => void {
  const bg = renderer?._background;
  if (!bg || typeof bg !== 'object' || typeof bg.update !== 'function') {
    return () => {};
  }

  let state = orthoBgRendererHooks.get(bg);
  if (!state) {
    const origUpdate = bg.update;
    const patchedMeshes = new Set<any>();
    state = { origUpdate, patchedMeshes, refCount: 0 };
    orthoBgRendererHooks.set(bg, state);
    bg.update = function fs01OrthoBackgroundUpdate(
      this: any,
      scene: any,
      renderList: any,
      renderContext: any,
    ): unknown {
      const res = origUpdate.call(this, scene, renderList, renderContext);
      const mesh = this.get?.(scene)?.backgroundMesh;
      if (mesh && patchBackgroundMeshForOrthographic(mesh)) {
        patchedMeshes.add(mesh);
      }
      return res;
    };
  }
  state.refCount += 1;

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = orthoBgRendererHooks.get(bg);
    if (!current) return;
    current.refCount -= 1;
    if (current.refCount <= 0) {
      bg.update = current.origUpdate;
      for (const mesh of current.patchedMeshes) {
        restoreBackgroundMeshForOrthographic(mesh);
      }
      current.patchedMeshes.clear();
      orthoBgRendererHooks.delete(bg);
    }
  };
}

export function createSceneBackgroundNode(): SceneBackdropHandle {
  const uvScreen = screenUV;

  const gradT = smoothstep(0.0, 1.0, uvScreen.y);
  const topCol = vec3(0.0033, 0.0056, 0.0116);
  const midCol = vec3(0.0021, 0.0037, 0.0070);
  const botCol = vec3(0.0010, 0.0018, 0.0030);
  const baseGrad = mix(
    topCol,
    mix(midCol, botCol, smoothstep(0.44, 1.0, gradT)),
    smoothstep(0.0, 0.44, gradT),
  );

  const dMain = length(uvScreen.sub(vec2(0.54, 0.34)).div(vec2(0.49, 0.39)));
  const glowMain = vec3(0.050, 0.091, 0.162).mul(float(1.0).sub(smoothstep(0.0, 1.0, dMain)).mul(0.32));

  const dAccent = length(uvScreen.sub(vec2(0.82, 0.76)).div(vec2(0.35, 0.27)));
  const glowAccent = vec3(1.0, 0.136, 0.040).mul(float(1.0).sub(smoothstep(0.0, 1.0, dAccent)).mul(0.065));

  const dTeal = length(uvScreen.sub(vec2(0.18, 0.68)).div(vec2(0.31, 0.25)));
  const glowTeal = vec3(0.059, 0.694, 0.584).mul(float(1.0).sub(smoothstep(0.0, 1.0, dTeal)).mul(0.032));

  const studioBackdrop = baseGrad.add(glowMain).add(glowAccent).add(glowTeal);
  const backgroundNode = vec4(studioBackdrop, float(1.0));

  return {
    backgroundNode,
    dispose(): void {
      if (typeof backgroundNode?.dispose === 'function') {
        backgroundNode.dispose();
      }
    },
  };
}

export interface WheelContactShadowState {
  readonly opacity: number;
  readonly scaleX: number;
  readonly scaleZ: number;
  readonly liftM: number;
}

export interface MutableWheelContactShadowState {
  opacity: number;
  scaleX: number;
  scaleZ: number;
  liftM: number;
}

export function getSharedViewportDepthTexture(): any {
  try {
    const node = viewportDepthTexture() as { value?: any } | null | undefined;
    return node?.value ?? null;
  } catch {
    return null;
  }
}

export function refreshSharedViewportDepthTexture(): boolean {
  const depthTex = getSharedViewportDepthTexture();
  if (!depthTex || typeof depthTex !== 'object') return false;
  depthTex.needsUpdate = true;
  return true;
}

export interface CreatePostProcessingOptions {
  readonly renderer: any;
  readonly scene: any;
  readonly camera: any;
  readonly preset?: QualityPreset;
  readonly width?: number;
  readonly height?: number;
  readonly dpr?: number;
  readonly lifecycle?: LifecycleTrackerLike | null;
  readonly exposure?: number;
  readonly wheelRadiusM?: number;
  readonly tireWidthF?: number;
  readonly tireWidthR?: number;
  readonly wheelbaseM?: number;
  readonly frontAxleX?: number;
  readonly rearAxleX?: number;
  readonly trackFrontM?: number;
  readonly trackRearM?: number;
}

export function capDevicePixelRatio(dpr: number, preset: QualityPreset): number {
  const config = QUALITY_PRESETS[preset] ?? QUALITY_PRESETS.balanced;
  if (preset === 'performance') {
    return 1.0;
  }
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1.0;
  return Math.min(safeDpr, config.dprCap);
}

export function computeWheelContactShadow(
  normalLoadN: number,
  wheelY: number,
  contactY: number,
  wheelRadiusM: number = REF_DIMS.R,
  tireWidthM: number = REF_DIMS.wR,
  out: MutableWheelContactShadowState = { opacity: 0, scaleX: 0, scaleZ: 0, liftM: 0 },
): WheelContactShadowState {
  const safeRadius = Number.isFinite(wheelRadiusM) && wheelRadiusM > 0.05 ? wheelRadiusM : REF_DIMS.R;
  const safeTireWidth = Number.isFinite(tireWidthM) && tireWidthM > 0.05 ? tireWidthM : REF_DIMS.wR;
  const radiusScale = safeRadius / REF_DIMS.R;
  if (!Number.isFinite(normalLoadN) || normalLoadN <= 1e-3) {
    out.opacity = 0;
    out.scaleX = 0.56 * radiusScale;
    out.scaleZ = Math.max(0.24, safeTireWidth * 1.45);
    out.liftM =
      Number.isFinite(wheelY) && Number.isFinite(contactY)
        ? Math.max(0, wheelY - contactY - safeRadius)
        : 0;
    return out;
  }
  const loadRatio = Math.min(1, Math.max(0, normalLoadN / 1800));
  const loadFactor = Math.pow(loadRatio, 0.55);
  const rawLift = Number.isFinite(wheelY) && Number.isFinite(contactY)
    ? Math.max(0, wheelY - (contactY + safeRadius))
    : 0;
  const liftFactor = Math.exp(-rawLift * 22);
  const opacity = 0.68 * loadFactor * liftFactor;
  const spread = 1 + Math.min(0.35, rawLift * 2.5);
  out.opacity = opacity < 1e-4 ? 0 : opacity;
  out.scaleX = 0.58 * radiusScale * spread;
  out.scaleZ = Math.max(0.24, safeTireWidth * 1.45) * spread;
  out.liftM = rawLift;
  return out;
}

function buildTonemapAndSrgbNode(hdrNode: any, exposureValue: number): any {
  const uvScreen = screenUV;
  const exposureUniform = uniform(exposureValue);
  let tonemapped = toneMapping(ACESFilmicToneMapping, exposureUniform, hdrNode);

  const topWash = float(1.0).sub(smoothstep(0.0, 0.17, uvScreen.y)).mul(0.55);
  const bottomWash = smoothstep(0.78, 1.0, uvScreen.y).mul(0.34);
  const framingDarken = float(1.0).sub(topWash.max(bottomWash));

  const bottomWarmMask = float(1.0).sub(
    smoothstep(
      0.0,
      1.0,
      length(uvScreen.sub(vec2(0.5, 1.05)).div(vec2(0.39, 0.21))),
    ),
  );
  const bottomWarm = vec3(
    BOTTOM_WARM_LINEAR[0],
    BOTTOM_WARM_LINEAR[1],
    BOTTOM_WARM_LINEAR[2],
  ).mul(bottomWarmMask);

  const vigDist = length(uvScreen.sub(vec2(0.5, 0.44)).div(vec2(0.77, 0.63)));
  const vignette = float(1.0).sub(smoothstep(0.38, 1.0, vigDist).mul(0.46));

  tonemapped = tonemapped.mul(framingDarken).mul(vignette).add(bottomWarm);

  const srgb = tonemapped.workingToColorSpace(SRGBColorSpace);
  return vec4(srgb.rgb, float(1.0));
}

function applyMicroGrainNode(srgbNode: any, grainIntensityValue: number): any {
  const grainSeed = fract(sin(dot(screenCoordinate, vec2(12.9898, 78.233))).mul(43758.5453)).sub(0.5);
  return vec4(srgbNode.rgb.add(grainSeed.mul(grainIntensityValue)), float(1.0));
}

function createContactShadowRig(lifecycle: LifecycleTrackerLike | null) {
  const geometry = new PlaneGeometry(1, 1);
  geometry.rotateX(-Math.PI / 2);

  const instanceCount = 5;
  const alphaArray = new Float32Array(instanceCount);
  const alphaAttr = new InstancedBufferAttribute(alphaArray, 1);
  geometry.setAttribute('aShadowAlpha', alphaAttr);

  const centered = uv().sub(vec2(0.5, 0.5)).mul(2.0);
  const r2 = dot(centered, centered);
  const falloff = exp(r2.mul(-3.1)).mul(float(1.0).sub(smoothstep(0.22, 1.0, r2)));
  const instAlpha = attribute('aShadowAlpha', 'float');
  const roadHeight = dot(cameraPosition.sub(positionWorld), normalize(normalWorld));
  const upperHemiGate = smoothstep(float(0.0), float(0.025), roadHeight);

  const material = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
    toneMapped: false,
  });
  material.colorNode = vec4(vec3(0.0, 0.0, 0.0), falloff.mul(instAlpha).mul(upperHemiGate));
  isolateTransparentMrtNormal(material);

  const mesh = new InstancedMesh(geometry, material, instanceCount);
  mesh.name = 'fs01-tire-contact-shadows';
  mesh.frustumCulled = false;
  mesh.renderOrder = 1;
  mesh.castShadow = false;
  mesh.receiveShadow = false;

  if (lifecycle) {
    lifecycle.trackGeometry(geometry, 'geo:contact-shadows');
    lifecycle.trackMaterial(material, 'mat:contact-shadows');
  }

  return { mesh, geometry, material, alphaAttr, alphaArray };
}

function detectTimerQuerySupport(renderer: any): boolean {
  const backend = renderer?.backend;
  if (!backend) return false;
  if (typeof backend.hasFeature === 'function') {
    return Boolean(backend.trackTimestamp && backend.hasFeature('timestamp-query'));
  }
  return Boolean(
    backend.trackTimestamp &&
      (backend.disjoint || backend.gl?.getExtension?.('EXT_disjoint_timer_query_webgl2')),
  );
}

interface SavedMaterialPatch {
  readonly hadOwnCacheKey: boolean;
  readonly origCacheKey: unknown;
  readonly origMrtNode: unknown;
  patchedMrtNode: boolean;
}

const PAD_MIN_ROAD_U_MM = 0.01;
const RIG_DATUM_Y = 0.0;
const QUAD_ORTHO_CAMERA = new OrthographicCamera(-1, 1, 1, -1, 0, 1);

function waitForTextureImageReady(
  tex: any,
  isCancelled: () => boolean,
  registerCancel: (fn: () => void) => () => void,
): Promise<void> {
  if (!tex || typeof tex !== 'object' || isCancelled()) {
    return Promise.resolve();
  }
  const img = tex.image;
  if (!img || typeof img !== 'object') {
    return Promise.resolve();
  }
  if (typeof img.src === 'string' && img.src.length === 0) {
    return Promise.resolve();
  }

  const markReady = (): void => {
    if (!isCancelled()) {
      tex.needsUpdate = true;
    }
  };

  const hasValidDimensions = (): boolean =>
    typeof img.naturalWidth !== 'number' || img.naturalWidth > 0;

  const decodeThenMarkReady = (): Promise<void> => {
    if (isCancelled()) return Promise.resolve();
    if (typeof img.decode !== 'function') {
      if (hasValidDimensions()) {
        markReady();
      }
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = (ready: boolean): void => {
        if (settled) return;
        settled = true;
        unregisterCancel();
        if (ready && hasValidDimensions()) {
          markReady();
        }
        resolve();
      };
      const unregisterCancel = registerCancel(() => finish(false));
      try {
        Promise.resolve(img.decode()).then(
          () => finish(true),
          () => finish(img.complete === true && hasValidDimensions()),
        );
      } catch {
        finish(img.complete === true && hasValidDimensions());
      }
    });
  };

  if (img.complete === true) {
    return decodeThenMarkReady();
  }

  if (typeof img.addEventListener === 'function') {
    return new Promise<void>((resolve) => {
      let settled = false;
      const cleanup = (): void => {
        if (typeof img.removeEventListener === 'function') {
          try {
            img.removeEventListener('load', onLoad);
            img.removeEventListener('error', onError);
          } catch {
          }
        }
        unregisterCancel();
      };
      const finish = (loaded: boolean): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (!loaded || isCancelled()) {
          resolve();
          return;
        }
        void decodeThenMarkReady().then(resolve);
      };
      const onLoad = (): void => finish(true);
      const onError = (): void => finish(false);
      const unregisterCancel = registerCancel(() => finish(false));
      img.addEventListener('load', onLoad, { once: true });
      img.addEventListener('error', onError, { once: true });
      if (img.complete === true) {
        finish(hasValidDimensions());
      }
    });
  }

  if (typeof img.decode === 'function') {
    return decodeThenMarkReady();
  }

  if ('onload' in img || 'onerror' in img) {
    return new Promise<void>((resolve) => {
      let settled = false;
      const origOnload = img.onload;
      const origOnerror = img.onerror;
      const finish = (loaded: boolean): void => {
        if (settled) return;
        settled = true;
        unregisterCancel();
        if (img.onload === wrappedOnload) img.onload = origOnload;
        if (img.onerror === wrappedOnerror) img.onerror = origOnerror;
        if (loaded && !isCancelled() && hasValidDimensions()) {
          markReady();
        }
        resolve();
      };
      const wrappedOnload = function (this: any, ...args: any[]): void {
        if (typeof origOnload === 'function') {
          origOnload.apply(this, args);
        }
        finish(true);
      };
      const wrappedOnerror = function (this: any, ...args: any[]): void {
        if (typeof origOnerror === 'function') {
          origOnerror.apply(this, args);
        }
        finish(false);
      };
      const unregisterCancel = registerCancel(() => finish(false));
      img.onload = wrappedOnload;
      img.onerror = wrappedOnerror;
      if (img.complete === true) {
        finish(hasValidDimensions());
      }
    });
  }

  if (hasValidDimensions()) {
    markReady();
  }
  return Promise.resolve();
}

interface EffectivePassConfig {
  readonly gtaoEnabled: boolean;
  readonly gtaoResolutionScale: number;
  readonly gtaoSamples: number;
  readonly gtaoRadius: number;
  readonly gtaoThickness: number;
  readonly gtaoScale: number;
  readonly denoiseEnabled: boolean;
  readonly denoiseLumaPhi: number;
  readonly denoiseDepthPhi: number;
  readonly denoiseNormalPhi: number;
  readonly denoiseRadius: number;
  readonly bloomEnabled: boolean;
  readonly bloomStrength: number;
  readonly bloomRadius: number;
  readonly bloomThreshold: number;
  readonly bloomSmoothWidth: number;
  readonly smaaEnabled: boolean;
  readonly msaaSamples: number;
  readonly contactShadowsEnabled: boolean;
  readonly grainIntensity: number;
}

function passConfigFromQualityPreset(preset: QualityPreset): EffectivePassConfig {
  const c = QUALITY_PRESETS[preset] ?? QUALITY_PRESETS.balanced;
  return {
    gtaoEnabled: c.gtaoEnabled,
    gtaoResolutionScale: c.gtaoResolutionScale,
    gtaoSamples: c.gtaoSamples,
    gtaoRadius: c.gtaoRadius,
    gtaoThickness: c.gtaoThickness,
    gtaoScale: c.gtaoScale,
    denoiseEnabled: c.denoiseEnabled,
    denoiseLumaPhi: c.denoiseLumaPhi,
    denoiseDepthPhi: c.denoiseDepthPhi,
    denoiseNormalPhi: c.denoiseNormalPhi,
    denoiseRadius: c.denoiseRadius,
    bloomEnabled: c.bloomEnabled,
    bloomStrength: c.bloomStrength,
    bloomRadius: c.bloomRadius,
    bloomThreshold: c.bloomThreshold,
    bloomSmoothWidth: c.bloomSmoothWidth,
    smaaEnabled: c.smaaEnabled,
    msaaSamples: 0,
    contactShadowsEnabled: c.contactShadowsEnabled,
    grainIntensity: c.grainIntensity,
  };
}

function passConfigFromGraphicsSettings(settings: GraphicsSettingsV1): EffectivePassConfig {
  let gtaoEnabled = false;
  let gtaoResolutionScale = 0;
  let gtaoSamples = 0;
  let denoiseEnabled = false;
  let denoiseRadius = 0;

  switch (settings.gtaoTier) {
    case 'half_16':
      gtaoEnabled = true;
      gtaoResolutionScale = 0.5;
      gtaoSamples = 16;
      denoiseEnabled = true;
      denoiseRadius = 5.0;
      break;
    case 'full_16':
      gtaoEnabled = true;
      gtaoResolutionScale = 1.0;
      gtaoSamples = 16;
      denoiseEnabled = true;
      denoiseRadius = 4.0;
      break;
    case 'full_32':
      gtaoEnabled = true;
      gtaoResolutionScale = 1.0;
      gtaoSamples = 32;
      denoiseEnabled = true;
      denoiseRadius = 4.0;
      break;
    case 'off':
    default:
      gtaoEnabled = false;
      gtaoResolutionScale = 0;
      gtaoSamples = 0;
      denoiseEnabled = false;
      denoiseRadius = 0;
      break;
  }

  const smaaEnabled = settings.antiAliasing === 'smaa' || settings.antiAliasing === 'msaa_smaa';
  const msaaSamples = settings.antiAliasing === 'msaa_smaa' ? 4 : 0;
  const safeBloom = Number.isFinite(settings.bloomIntensity)
    ? Math.max(0, Math.min(2, settings.bloomIntensity))
    : 1.0;
  const bloomEnabled = safeBloom > 1e-4;

  return {
    gtaoEnabled,
    gtaoResolutionScale,
    gtaoSamples,
    gtaoRadius: gtaoEnabled ? 0.35 : 0,
    gtaoThickness: gtaoEnabled ? 1.0 : 0,
    gtaoScale: gtaoEnabled ? 1.0 : 0,
    denoiseEnabled,
    denoiseLumaPhi: denoiseEnabled ? 5.0 : 0,
    denoiseDepthPhi: denoiseEnabled ? 5.0 : 0,
    denoiseNormalPhi: denoiseEnabled ? 5.0 : 0,
    denoiseRadius,
    bloomEnabled,
    bloomStrength: bloomEnabled ? 0.34 * safeBloom : 0,
    bloomRadius: 0.45,
    bloomThreshold: 1.35,
    bloomSmoothWidth: 0.10,
    smaaEnabled,
    msaaSamples,
    contactShadowsEnabled: true,
    grainIntensity: gtaoEnabled ? 0.018 : 0.012,
  };
}

function passConfigsEqual(a: EffectivePassConfig, b: EffectivePassConfig): boolean {
  return (
    a.gtaoEnabled === b.gtaoEnabled &&
    a.gtaoResolutionScale === b.gtaoResolutionScale &&
    a.gtaoSamples === b.gtaoSamples &&
    a.denoiseEnabled === b.denoiseEnabled &&
    a.denoiseRadius === b.denoiseRadius &&
    a.bloomEnabled === b.bloomEnabled &&
    Math.abs(a.bloomStrength - b.bloomStrength) < 1e-5 &&
    a.smaaEnabled === b.smaaEnabled &&
    a.msaaSamples === b.msaaSamples &&
    a.contactShadowsEnabled === b.contactShadowsEnabled &&
    Math.abs(a.grainIntensity - b.grainIntensity) < 1e-5
  );
}

export function createPostProcessingPipeline(
  options: CreatePostProcessingOptions,
): PostProcessingHandle {
  const {
    renderer,
    lifecycle = null,
    exposure = 1.0,
  } = options;

  let currentWheelRadiusM =
    typeof options.wheelRadiusM === 'number' && Number.isFinite(options.wheelRadiusM) && options.wheelRadiusM > 0.05
      ? options.wheelRadiusM
      : REF_DIMS.R;
  let currentTireWidthF =
    typeof options.tireWidthF === 'number' && Number.isFinite(options.tireWidthF) && options.tireWidthF > 0.05
      ? options.tireWidthF
      : REF_DIMS.wF;
  let currentTireWidthR =
    typeof options.tireWidthR === 'number' && Number.isFinite(options.tireWidthR) && options.tireWidthR > 0.05
      ? options.tireWidthR
      : REF_DIMS.wR;
  let currentFrontAxleX =
    typeof options.frontAxleX === 'number' && Number.isFinite(options.frontAxleX)
      ? options.frontAxleX
      : typeof options.wheelbaseM === 'number' && Number.isFinite(options.wheelbaseM) && options.wheelbaseM > 0.5
        ? options.wheelbaseM * 0.5
        : REF_DIMS.xF;
  let currentRearAxleX =
    typeof options.rearAxleX === 'number' && Number.isFinite(options.rearAxleX)
      ? options.rearAxleX
      : typeof options.wheelbaseM === 'number' && Number.isFinite(options.wheelbaseM) && options.wheelbaseM > 0.5
        ? -options.wheelbaseM * 0.5
        : REF_DIMS.xR;
  let currentWheelbaseM =
    typeof options.wheelbaseM === 'number' && Number.isFinite(options.wheelbaseM) && options.wheelbaseM > 0.5
      ? options.wheelbaseM
      : Math.max(0.5, currentFrontAxleX - currentRearAxleX);
  let currentTrackMaxM = Math.max(
    typeof options.trackFrontM === 'number' && Number.isFinite(options.trackFrontM) ? options.trackFrontM : REF_DIMS.tf,
    typeof options.trackRearM === 'number' && Number.isFinite(options.trackRearM) ? options.trackRearM : REF_DIMS.tr,
  );

  let currentScene = options.scene;
  let currentCamera = options.camera;
  let currentPreset: QualityPreset = options.preset ?? 'balanced';
  let currentPassConfig: EffectivePassConfig = passConfigFromQualityPreset(currentPreset);
  let graphicsRenderScalePct: number | null = null;
  let hasExplicitMaxTextureDim = false;
  const resolveRendererMaxTextureDim = (fallback = 8192): number => {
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
    return fallback;
  };
  let graphicsMaxTextureDim = resolveRendererMaxTextureDim(8192);
  let currentWidth = Math.max(
    1,
    Math.round(Number.isFinite(options.width) ? (options.width as number) : 1280),
  );
  let currentHeight = Math.max(
    1,
    Math.round(Number.isFinite(options.height) ? (options.height as number) : 720),
  );
  let currentRawDpr = options.dpr ?? 1.0;
  let disposed = false;

  let ownedBackdrop: SceneBackdropHandle | null = null;
  let backdropScene: any = null;
  const releaseOrthoBackgroundHook = installOrthoBackgroundHook(renderer);
  const ensureSceneBackdrop = (scene: any): void => {
    if (!scene || typeof scene !== 'object') return;
    if (scene.backgroundNode) return;
    if (!ownedBackdrop) {
      ownedBackdrop = createSceneBackgroundNode();
    }
    scene.backgroundNode = ownedBackdrop.backgroundNode;
    backdropScene = scene;
  };
  ensureSceneBackdrop(currentScene);

  let timerQuerySupported = detectTimerQuerySupport(renderer);
  let lastGpuFrameMs: number | null = null;
  let lastCpuSubmitMs = 0;
  let resolvingTimestamp = false;
  let firstTimestampWorkDone = false;
  let inFlightTimestampPromise: Promise<void> | null = null;

  const contactShadowRig = createContactShadowRig(lifecycle);
  let mountedParent: any = null;
  const dummyMat = new Matrix4();
  const dummyPos = new Vector3();
  const dummyQuat = new Quaternion();
  const dummyScale = new Vector3();
  const bodyQuat = new Quaternion();
  const wheelQuat = new Quaternion();
  const yawForward = new Vector3();
  const wheelAxle = new Vector3();
  const yawQuat = new Quaternion();
  const wheelYawQuat = new Quaternion();
  const upAxis = new Vector3(0, 1, 0);
  const wheelShadowScratch: MutableWheelContactShadowState = {
    opacity: 0,
    scaleX: 0,
    scaleZ: 0,
    liftM: 0,
  };

  let materialsDirty = true;
  let listenedScene: any = null;
  const onSceneChildAdded = (): void => {
    materialsDirty = true;
  };
  const detachSceneListener = (): void => {
    if (listenedScene && typeof listenedScene.removeEventListener === 'function') {
      try {
        listenedScene.removeEventListener('childadded', onSceneChildAdded);
      } catch {
      }
    }
    listenedScene = null;
  };
  const attachSceneListener = (scene: any): void => {
    if (listenedScene === scene) return;
    detachSceneListener();
    if (scene && typeof scene.addEventListener === 'function') {
      scene.addEventListener('childadded', onSceneChildAdded);
      listenedScene = scene;
    }
  };
  attachSceneListener(currentScene);

  interface BuiltPasses {
    postProcessing: any;
    scenePass: any;
    aoPass: any;
    denoisePass: any;
    bloomPass: any;
    smaaPass: any;
    smaaInputNode: any;
    gtaoEnabled: boolean;
    msaaSamples: number;
    trackedTargets: any[];
    trackedMaterials: any[];
    trackedTextures: any[];
    trackedPasses: any[];
    precompileCancelFns: Set<() => void>;
    precompileGen: number;
  }
  let activePasses: BuiltPasses | null = null;
  let lastBuiltGtaoEnabled: boolean | null = null;
  let lastBuiltMsaaSamples: number | null = null;
  let currentPassCacheKey: string = QUALITY_PRESETS[currentPreset].gtaoEnabled ? 'mrt1' : 'mrt0';

  const materialPatches = new WeakMap<object, SavedMaterialPatch>();
  const patchedMaterials = new Set<any>();
  const materialDisposeListeners = new Map<any, () => void>();

  function detachMaterialDisposeListener(mat: any): void {
    const onDispose = materialDisposeListeners.get(mat);
    if (!onDispose) return;
    materialDisposeListeners.delete(mat);
    if (typeof mat?.removeEventListener === 'function') {
      try {
        mat.removeEventListener('dispose', onDispose);
      } catch {
      }
    }
  }

  function untrackDisposedMaterial(mat: any): void {
    const saved = materialPatches.get(mat);
    detachMaterialDisposeListener(mat);
    patchedMaterials.delete(mat);
    materialPatches.delete(mat);
    if (!saved) return;
    if (saved.hadOwnCacheKey) {
      mat.customProgramCacheKey = saved.origCacheKey;
    } else {
      delete mat.customProgramCacheKey;
    }
    if (saved.patchedMrtNode) {
      mat.mrtNode = saved.origMrtNode;
    }
  }

  function isTransparentOrIsolated(mat: any): boolean {
    if (!mat || typeof mat !== 'object') return false;
    return Boolean(mat.userData?.fs01IsolateMrtNormal || mat.transparent === true);
  }

  function syncMaterialMrtState(mat: any, gtaoEnabled: boolean, forceInvalidate: boolean): void {
    if (!mat || typeof mat !== 'object') return;

    let saved = materialPatches.get(mat);
    if (!saved) {
      const hadOwnCacheKey = Object.prototype.hasOwnProperty.call(mat, 'customProgramCacheKey');
      const origCacheKey = mat.customProgramCacheKey;
      saved = {
        hadOwnCacheKey,
        origCacheKey,
        origMrtNode: mat.mrtNode ?? null,
        patchedMrtNode: false,
      };
      materialPatches.set(mat, saved);
      patchedMaterials.add(mat);
      if (typeof mat.addEventListener === 'function') {
        const onDispose = (): void => {
          untrackDisposedMaterial(mat);
        };
        materialDisposeListeners.set(mat, onDispose);
        mat.addEventListener('dispose', onDispose);
      }

      const origKeyFn = typeof origCacheKey === 'function' ? origCacheKey : null;
      mat.customProgramCacheKey = function patchedMrtCacheKey(this: any): string {
        const base = origKeyFn ? String(origKeyFn.call(this)) : '';
        return base ? `${base}|${currentPassCacheKey}` : currentPassCacheKey;
      };
    }

    let mrtNodeChanged = false;
    if (isTransparentOrIsolated(mat)) {
      const desiredMrt = gtaoEnabled ? TRANSPARENT_MRT_NORMAL_NODE : null;
      if (mat.mrtNode !== desiredMrt) {
        mat.mrtNode = desiredMrt;
        saved.patchedMrtNode = true;
        mrtNodeChanged = true;
      }
    } else if (saved.patchedMrtNode && mat.mrtNode !== saved.origMrtNode) {
      mat.mrtNode = saved.origMrtNode;
      saved.patchedMrtNode = false;
      mrtNodeChanged = true;
    }

    if ((forceInvalidate || mrtNodeChanged) && 'needsUpdate' in mat) {
      mat.needsUpdate = true;
    }
  }

  function collectAndSyncSceneMaterials(scene: any, gtaoEnabled: boolean, forceInvalidate: boolean): void {
    const visitMat = (mat: any): void => {
      syncMaterialMrtState(mat, gtaoEnabled, forceInvalidate);
    };
    if (scene && typeof scene.traverse === 'function') {
      scene.traverse((obj: any) => {
        if (obj.material) {
          if (Array.isArray(obj.material)) {
            for (const m of obj.material) visitMat(m);
          } else {
            visitMat(obj.material);
          }
        }
        if (obj.userData?.originalMaterial) visitMat(obj.userData.originalMaterial);
        if (obj.userData?.xrayMaterial) visitMat(obj.userData.xrayMaterial);
      });
    }
    visitMat(contactShadowRig.material);
    const bgMesh = renderer?._background?.get?.(scene)?.backgroundMesh;
    if (bgMesh) {
      patchBackgroundMeshForOrthographic(bgMesh);
      if (bgMesh.material) {
        visitMat(bgMesh.material);
      }
    }
    if (forceInvalidate) {
      for (const mat of patchedMaterials) {
        syncMaterialMrtState(mat, gtaoEnabled, true);
      }
    }
  }

  function restorePatchedMaterials(): void {
    for (const mat of patchedMaterials) {
      detachMaterialDisposeListener(mat);
      const saved = materialPatches.get(mat);
      if (!saved) continue;
      if (saved.hadOwnCacheKey) {
        mat.customProgramCacheKey = saved.origCacheKey;
      } else {
        delete mat.customProgramCacheKey;
      }
      if (saved.patchedMrtNode) {
        mat.mrtNode = saved.origMrtNode;
      }
      if ('needsUpdate' in mat) {
        mat.needsUpdate = true;
      }
      materialPatches.delete(mat);
    }
    patchedMaterials.clear();
    for (const [mat, onDispose] of materialDisposeListeners) {
      if (typeof mat?.removeEventListener === 'function') {
        try {
          mat.removeEventListener('dispose', onDispose);
        } catch {
        }
      }
    }
    materialDisposeListeners.clear();
  }

  function mountContactShadows(scene: any): void {
    if (!scene) return;
    const roadGroup = typeof scene.getObjectByName === 'function' ? scene.getObjectByName('roadGroup') : null;
    const targetParent = roadGroup ?? scene;
    if (mountedParent === targetParent) return;
    if (mountedParent && typeof mountedParent.remove === 'function') {
      mountedParent.remove(contactShadowRig.mesh);
    }
    if (typeof targetParent.add === 'function') {
      targetParent.add(contactShadowRig.mesh);
      mountedParent = targetParent;
    }
  }

  function disposeOne(item: any): void {
    if (!item || typeof item !== 'object') return;
    if (lifecycle) {
      lifecycle.disposeTrackedOrDirect(item);
    } else if (typeof item.dispose === 'function') {
      try {
        item.dispose();
      } catch {
      }
    }
  }

  function disposeBuiltPasses(): void {
    if (!activePasses) return;
    const built = activePasses;
    activePasses = null;
    built.precompileGen += 1;

    for (const cancel of [...built.precompileCancelFns]) {
      try {
        cancel();
      } catch {
      }
    }
    built.precompileCancelFns.clear();

    const disposedOnce = new Set<object>();
    const severPassMaterialNodes = (mat: any): void => {
      if (!mat || typeof mat !== 'object' || !mat.isMaterial) return;
      if ('fragmentNode' in mat) mat.fragmentNode = null;
      if ('vertexNode' in mat) mat.vertexNode = null;
      if ('colorNode' in mat) mat.colorNode = null;
      if ('opacityNode' in mat) mat.opacityNode = null;
      if ('mrtNode' in mat) mat.mrtNode = null;
      if ('envNode' in mat) mat.envNode = null;
    };
    const disposeUnique = (item: any): void => {
      if (!item || typeof item !== 'object') return;
      if (disposedOnce.has(item)) return;
      disposedOnce.add(item);
      severPassMaterialNodes(item);
      disposeOne(item);
    };
    const disposeUniqueRt = (rt: any): void => {
      if (!rt || typeof rt !== 'object') return;
      if (rt.depthTexture) {
        disposeUnique(rt.depthTexture);
      }
      disposeUnique(rt);
    };

    if (built.smaaPass) {
      if (built.smaaPass._areaTexture?.image) {
        built.smaaPass._areaTexture.image.onload = null;
      }
      if (built.smaaPass._searchTexture?.image) {
        built.smaaPass._searchTexture.image.onload = null;
      }
      const smaaRtt = built.smaaPass.textureNode ?? built.smaaInputNode;
      if ('textureNode' in built.smaaPass) {
        built.smaaPass.textureNode = null;
      }
      if (smaaRtt?.isRTTNode) {
        if ('node' in smaaRtt) smaaRtt.node = null;
        disposeUniqueRt(smaaRtt.renderTarget);
        disposeUnique(smaaRtt._quadMesh?.material);
      }
      disposeUniqueRt(built.smaaPass._renderTargetEdges);
      disposeUniqueRt(built.smaaPass._renderTargetWeights);
      disposeUniqueRt(built.smaaPass._renderTargetBlend);
      disposeUnique(built.smaaPass._areaTexture);
      disposeUnique(built.smaaPass._searchTexture);
      disposeUnique(built.smaaPass._materialEdges);
      disposeUnique(built.smaaPass._materialWeights);
      disposeUnique(built.smaaPass._materialBlend);
    } else if (built.smaaInputNode?.isRTTNode) {
      if ('node' in built.smaaInputNode) built.smaaInputNode.node = null;
      disposeUniqueRt(built.smaaInputNode.renderTarget);
      disposeUnique(built.smaaInputNode._quadMesh?.material);
    }

    if (built.bloomPass) {
      const bloomMats = [
        built.bloomPass._compositeMaterial,
        built.bloomPass._highPassFilterMaterial,
        ...(Array.isArray(built.bloomPass._separableBlurMaterials)
          ? built.bloomPass._separableBlurMaterials
          : []),
      ];
      for (const m of bloomMats) {
        disposeUnique(m);
      }
      disposeUniqueRt(built.bloomPass._renderTargetBright);
      if (Array.isArray(built.bloomPass._renderTargetsHorizontal)) {
        for (const rt of built.bloomPass._renderTargetsHorizontal) {
          disposeUniqueRt(rt);
        }
      }
      if (Array.isArray(built.bloomPass._renderTargetsVertical)) {
        for (const rt of built.bloomPass._renderTargetsVertical) {
          disposeUniqueRt(rt);
        }
      }
    }

    if (built.denoisePass) {
      if (built.denoisePass.textureNode?.isRTTNode) {
        disposeUniqueRt(built.denoisePass.textureNode.renderTarget);
        disposeUnique(built.denoisePass.textureNode._quadMesh?.material);
      }
      disposeUnique(built.denoisePass.noiseNode?.value);
      disposeUnique(built.denoisePass);
    }

    if (built.aoPass) {
      disposeUnique(built.aoPass._noiseNode?.value);
      disposeUniqueRt(built.aoPass._aoRenderTarget);
      disposeUnique(built.aoPass._material);
    }

    if (built.scenePass?.renderTarget) {
      disposeUniqueRt(built.scenePass.renderTarget);
    }
    if (built.postProcessing) {
      if ('outputNode' in built.postProcessing) {
        built.postProcessing.outputNode = null;
      }
      if (built.postProcessing._quadMesh?.material) {
        disposeUnique(built.postProcessing._quadMesh.material);
      }
    }

    for (let i = built.trackedTargets.length - 1; i >= 0; i -= 1) {
      disposeUniqueRt(built.trackedTargets[i]);
    }
    for (let i = built.trackedTextures.length - 1; i >= 0; i -= 1) {
      disposeUnique(built.trackedTextures[i]);
    }
    for (let i = built.trackedMaterials.length - 1; i >= 0; i -= 1) {
      disposeUnique(built.trackedMaterials[i]);
    }
    for (let i = built.trackedPasses.length - 1; i >= 0; i -= 1) {
      disposeUnique(built.trackedPasses[i]);
    }
  }

  function trackPassResources(built: BuiltPasses): void {
    if (!lifecycle) return;
    for (const rt of built.trackedTargets) lifecycle.trackRenderTarget(rt, 'rt:post');
    for (const tex of built.trackedTextures) lifecycle.trackTexture(tex, 'tex:post');
    for (const mat of built.trackedMaterials) lifecycle.trackMaterial(mat, 'mat:post');
    for (const p of built.trackedPasses) lifecycle.trackGpuPass(p, 'pass:post');
  }

  function buildPasses(config: EffectivePassConfig, scene: any, camera: any): void {
    disposeBuiltPasses();
    if (!renderer || !scene || !camera) return;

    ensureSceneBackdrop(scene);

    const mrtTag = config.gtaoEnabled ? 'mrt1' : 'mrt0';
    currentPassCacheKey = config.msaaSamples > 0 ? `${mrtTag}|msaa${config.msaaSamples}` : mrtTag;
    const mrtChanged = lastBuiltGtaoEnabled !== null && lastBuiltGtaoEnabled !== config.gtaoEnabled;
    const msaaChanged = lastBuiltMsaaSamples !== null && lastBuiltMsaaSamples !== config.msaaSamples;
    if (msaaChanged || lastBuiltMsaaSamples === null) {
      refreshSharedViewportDepthTexture();
    }
    collectAndSyncSceneMaterials(scene, config.gtaoEnabled, mrtChanged || msaaChanged);
    materialsDirty = false;
    lastBuiltGtaoEnabled = config.gtaoEnabled;
    lastBuiltMsaaSamples = config.msaaSamples;

    const trackedTargets: any[] = [];
    const trackedMaterials: any[] = [];
    const trackedTextures: any[] = [];
    const trackedPasses: any[] = [];

    const postProcessing = new PostProcessing(renderer);
    postProcessing.outputColorTransform = false;
    trackedPasses.push(postProcessing);
    if (postProcessing._quadMesh?.material) {
      trackedMaterials.push(postProcessing._quadMesh.material);
    }

    const scenePass =
      config.msaaSamples > 0
        ? pass(scene, camera, { samples: config.msaaSamples })
        : pass(scene, camera);
    trackedPasses.push(scenePass);
    if (scenePass.renderTarget) {
      trackedTargets.push(scenePass.renderTarget);
      if (scenePass.renderTarget.depthTexture) {
        trackedTextures.push(scenePass.renderTarget.depthTexture);
      }
    }

    if (config.gtaoEnabled) {
      scenePass.setMRT(mrt({ output, normal: normalView }));
    }

    const scenePassColor = scenePass.getTextureNode('output');
    const scenePassDepth = scenePass.getTextureNode('depth');

    let aoPass: any = null;
    let denoisePass: any = null;
    let hdrColor: any = scenePassColor.rgb;

    if (config.gtaoEnabled) {
      const scenePassNormal = scenePass.getTextureNode('normal');
      aoPass = ao(scenePassDepth, scenePassNormal, camera);
      aoPass.resolutionScale = config.gtaoResolutionScale;
      aoPass.samples.value = config.gtaoSamples;
      aoPass.radius.value = config.gtaoRadius;
      aoPass.thickness.value = config.gtaoThickness;
      aoPass.scale.value = config.gtaoScale;
      trackedPasses.push(aoPass);
      if (aoPass._aoRenderTarget) trackedTargets.push(aoPass._aoRenderTarget);
      if (aoPass._material) trackedMaterials.push(aoPass._material);
      if (aoPass._noiseNode?.value) trackedTextures.push(aoPass._noiseNode.value);

      let aoSampleNode: any = aoPass.getTextureNode();
      if (config.denoiseEnabled) {
        denoisePass = denoise(aoSampleNode, scenePassDepth, scenePassNormal, camera);
        denoisePass.lumaPhi.value = config.denoiseLumaPhi;
        denoisePass.depthPhi.value = config.denoiseDepthPhi;
        denoisePass.normalPhi.value = config.denoiseNormalPhi;
        denoisePass.radius.value = config.denoiseRadius;
        denoisePass.index.value = 0;
        trackedPasses.push(denoisePass);
        if (denoisePass.noiseNode?.value) trackedTextures.push(denoisePass.noiseNode.value);
        if (denoisePass.textureNode?.isRTTNode) {
          if (denoisePass.textureNode.renderTarget) {
            denoisePass.textureNode.renderTarget.depthBuffer = false;
            trackedTargets.push(denoisePass.textureNode.renderTarget);
          }
          if (denoisePass.textureNode._quadMesh?.material) {
            trackedMaterials.push(denoisePass.textureNode._quadMesh.material);
          }
        }
        aoSampleNode = denoisePass;
      }

      const isBg = smoothstep(0.9992, 0.99995, scenePassDepth);
      const aoFactor = mix(aoSampleNode.r, float(1.0), isBg);
      hdrColor = hdrColor.mul(aoFactor);
    }

    let bloomPass: any = null;
    if (config.bloomEnabled) {
      const clampedHdr = hdrColor.min(vec3(10.0, 10.0, 10.0));
      const warmExcess = clamp(
        clampedHdr.r.sub(clampedHdr.b.mul(1.15)).div(clampedHdr.r.max(0.001)),
        0.0,
        1.0,
      );
      const bloomSource = clampedHdr.mul(smoothstep(0.08, 0.32, warmExcess));
      bloomPass = bloom(
        vec4(bloomSource, float(1.0)),
        config.bloomStrength,
        config.bloomRadius,
        config.bloomThreshold,
      );
      bloomPass.smoothWidth.value = config.bloomSmoothWidth;
      trackedPasses.push(bloomPass);
      if (bloomPass._renderTargetBright) trackedTargets.push(bloomPass._renderTargetBright);
      if (Array.isArray(bloomPass._renderTargetsHorizontal)) {
        trackedTargets.push(...bloomPass._renderTargetsHorizontal);
      }
      if (Array.isArray(bloomPass._renderTargetsVertical)) {
        trackedTargets.push(...bloomPass._renderTargetsVertical);
      }
      hdrColor = hdrColor.add(bloomPass.rgb);
    }

    const ldrSrgbNode = buildTonemapAndSrgbNode(hdrColor, exposure);

    let smaaPass: any = null;
    let smaaInputNode: any = null;
    let postAaSrgbNode: any = ldrSrgbNode;
    if (config.smaaEnabled && typeof Image !== 'undefined') {
      smaaInputNode = convertToTexture(ldrSrgbNode, null, null, {
        type: UnsignedByteType,
        depthBuffer: false,
      });
      smaaPass = smaa(smaaInputNode);
      if (smaaPass._renderTargetEdges?.texture) {
        smaaPass._renderTargetEdges.texture.type = UnsignedByteType;
      }
      if (smaaPass._renderTargetWeights?.texture) {
        smaaPass._renderTargetWeights.texture.type = UnsignedByteType;
      }
      if (smaaPass._renderTargetBlend?.texture) {
        smaaPass._renderTargetBlend.texture.type = UnsignedByteType;
      }
      trackedPasses.push(smaaPass);
      if (smaaPass._renderTargetEdges) trackedTargets.push(smaaPass._renderTargetEdges);
      if (smaaPass._renderTargetWeights) trackedTargets.push(smaaPass._renderTargetWeights);
      if (smaaPass._renderTargetBlend) trackedTargets.push(smaaPass._renderTargetBlend);
      if (smaaPass._areaTexture) trackedTextures.push(smaaPass._areaTexture);
      if (smaaPass._searchTexture) trackedTextures.push(smaaPass._searchTexture);
      if (smaaPass._materialEdges) trackedMaterials.push(smaaPass._materialEdges);
      if (smaaPass._materialWeights) trackedMaterials.push(smaaPass._materialWeights);
      if (smaaPass._materialBlend) trackedMaterials.push(smaaPass._materialBlend);
      const smaaRtt = smaaPass.textureNode ?? smaaInputNode;
      if (smaaRtt?.isRTTNode) {
        if (smaaRtt.renderTarget) trackedTargets.push(smaaRtt.renderTarget);
        if (smaaRtt._quadMesh?.material) trackedMaterials.push(smaaRtt._quadMesh.material);
      }
      postAaSrgbNode = smaaPass;
    }

    postProcessing.outputNode = applyMicroGrainNode(postAaSrgbNode, config.grainIntensity);
    postProcessing.needsUpdate = true;

    activePasses = {
      postProcessing,
      scenePass,
      aoPass,
      denoisePass,
      bloomPass,
      smaaPass,
      smaaInputNode,
      gtaoEnabled: config.gtaoEnabled,
      msaaSamples: config.msaaSamples,
      trackedTargets,
      trackedMaterials,
      trackedTextures,
      trackedPasses,
      precompileCancelFns: new Set<() => void>(),
      precompileGen: 0,
    };
    trackPassResources(activePasses);
  }

  function applyRendererSize(
    width: number,
    height: number,
    dpr: number,
    sizeOptions?: PostProcessingSizeOptions,
  ): void {
    const safeW = Math.max(1, Math.round(Number.isFinite(width) ? width : currentWidth));
    const safeH = Math.max(1, Math.round(Number.isFinite(height) ? height : currentHeight));
    const maxTexDim = hasExplicitMaxTextureDim
      ? graphicsMaxTextureDim
      : resolveRendererMaxTextureDim(graphicsMaxTextureDim);
    const effectiveDpr =
      graphicsRenderScalePct !== null
        ? computeClampedRenderResolution(
            safeW,
            safeH,
            dpr,
            graphicsRenderScalePct,
            maxTexDim,
          ).effectivePixelRatio
        : computeClampedRenderResolution(
            safeW,
            safeH,
            capDevicePixelRatio(dpr, currentPreset),
            100,
            maxTexDim,
          ).effectivePixelRatio;
    if (renderer && !sizeOptions?.skipRendererResize) {
      if (typeof renderer.setPixelRatio === 'function') {
        renderer.setPixelRatio(effectiveDpr);
      }
      if (typeof renderer.setSize === 'function') {
        renderer.setSize(safeW, safeH, sizeOptions?.updateStyle ?? false);
      }
    }
    if (activePasses?.scenePass && typeof activePasses.scenePass.setSize === 'function') {
      activePasses.scenePass.setSize(safeW, safeH);
    }
  }

  function applyChassisDims(dims: Partial<CompiledChassisDimsV1> | null | undefined): void {
    if (!dims) return;
    if (typeof dims.wheelRadius === 'number' && Number.isFinite(dims.wheelRadius) && dims.wheelRadius > 0.05) {
      currentWheelRadiusM = dims.wheelRadius;
    }
    if (typeof dims.tireWidthF === 'number' && Number.isFinite(dims.tireWidthF) && dims.tireWidthF > 0.05) {
      currentTireWidthF = dims.tireWidthF;
    }
    if (typeof dims.tireWidthR === 'number' && Number.isFinite(dims.tireWidthR) && dims.tireWidthR > 0.05) {
      currentTireWidthR = dims.tireWidthR;
    }
    const hasFrontAxle = typeof dims.frontAxleX === 'number' && Number.isFinite(dims.frontAxleX);
    const hasRearAxle = typeof dims.rearAxleX === 'number' && Number.isFinite(dims.rearAxleX);
    if (hasFrontAxle) {
      currentFrontAxleX = dims.frontAxleX as number;
    }
    if (hasRearAxle) {
      currentRearAxleX = dims.rearAxleX as number;
    }
    if (typeof dims.wheelbase === 'number' && Number.isFinite(dims.wheelbase) && dims.wheelbase > 0.5) {
      currentWheelbaseM = dims.wheelbase;
      if (!hasFrontAxle && !hasRearAxle) {
        const mid = 0.5 * (currentFrontAxleX + currentRearAxleX);
        currentFrontAxleX = mid + dims.wheelbase * 0.5;
        currentRearAxleX = mid - dims.wheelbase * 0.5;
      }
    } else if (hasFrontAxle || hasRearAxle) {
      const span = currentFrontAxleX - currentRearAxleX;
      if (Number.isFinite(span) && span > 0.5) {
        currentWheelbaseM = span;
      }
    }
    const tf = typeof dims.trackFront === 'number' && Number.isFinite(dims.trackFront) ? dims.trackFront : currentTrackMaxM;
    const tr = typeof dims.trackRear === 'number' && Number.isFinite(dims.trackRear) ? dims.trackRear : currentTrackMaxM;
    currentTrackMaxM = Math.max(0.8, tf, tr);
  }

  function ensurePassesReady(scene: any, camera: any): void {
    if (scene !== currentScene || camera !== currentCamera) {
      currentScene = scene;
      currentCamera = camera;
      attachSceneListener(scene);
      mountContactShadows(scene);
      buildPasses(currentPassConfig, scene, camera);
      applyRendererSize(currentWidth, currentHeight, currentRawDpr);
    } else if (!activePasses) {
      attachSceneListener(scene);
      mountContactShadows(scene);
      buildPasses(currentPassConfig, scene, camera);
      applyRendererSize(currentWidth, currentHeight, currentRawDpr);
    } else if (materialsDirty) {
      collectAndSyncSceneMaterials(scene, activePasses.gtaoEnabled, false);
      materialsDirty = false;
    } else {
      const bgMesh = renderer?._background?.get?.(scene)?.backgroundMesh;
      if (bgMesh) {
        patchBackgroundMeshForOrthographic(bgMesh);
        const bgMat = bgMesh.material;
        if (bgMat && !materialPatches.has(bgMat)) {
          syncMaterialMrtState(bgMat, activePasses.gtaoEnabled, false);
        }
      }
    }
  }

  function scheduleTimestampResolve(): void {
    timerQuerySupported = detectTimerQuerySupport(renderer);
    if (
      !disposed &&
      timerQuerySupported &&
      !resolvingTimestamp &&
      typeof renderer.resolveTimestampsAsync === 'function'
    ) {
      resolvingTimestamp = true;
      const queue = !firstTimestampWorkDone ? renderer?.backend?.device?.queue : null;
      const waitForFirstFrameWork =
        !firstTimestampWorkDone && typeof queue?.onSubmittedWorkDone === 'function';
      const runResolve = (): Promise<void> => {
        let resolvePromise: Promise<unknown>;
        try {
          resolvePromise = Promise.resolve(renderer.resolveTimestampsAsync(TimestampQuery.RENDER));
        } catch (err) {
          return Promise.reject(err);
        }
        return resolvePromise.then((ms: unknown) => {
          if (!disposed && typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) {
            lastGpuFrameMs = ms;
          }
        });
      };
      const startResolveChain = (): Promise<void> => {
        if (!waitForFirstFrameWork) {
          firstTimestampWorkDone = true;
          return runResolve();
        }
        let workDonePromise: Promise<unknown>;
        try {
          workDonePromise = Promise.resolve(queue.onSubmittedWorkDone());
        } catch (err) {
          return Promise.reject(err);
        }
        return workDonePromise.then(() => {
          firstTimestampWorkDone = true;
          if (disposed || !detectTimerQuerySupport(renderer)) {
            return undefined;
          }
          return runResolve();
        });
      };
      const pending: Promise<void> = startResolveChain()
        .catch(() => {
        })
        .finally(() => {
          resolvingTimestamp = false;
          if (inFlightTimestampPromise === pending) {
            inFlightTimestampPromise = null;
          }
        });
      inFlightTimestampPromise = pending;
    }
  }

  mountContactShadows(currentScene);
  if (renderer && currentScene && currentCamera) {
    buildPasses(currentPassConfig, currentScene, currentCamera);
    applyRendererSize(currentWidth, currentHeight, currentRawDpr);
  }

  return {
    get preset(): QualityPreset {
      return currentPreset;
    },

    setQualityPreset(preset: QualityPreset): void {
      if (disposed) return;
      if (!(preset in QUALITY_PRESETS)) {
        throw new Error(`Unknown quality preset: ${String(preset)}`);
      }
      const nextConfig = passConfigFromQualityPreset(preset);
      const changed =
        preset !== currentPreset ||
        graphicsRenderScalePct !== null ||
        !passConfigsEqual(currentPassConfig, nextConfig);
      currentPreset = preset;
      graphicsRenderScalePct = null;
      hasExplicitMaxTextureDim = false;
      graphicsMaxTextureDim = resolveRendererMaxTextureDim(graphicsMaxTextureDim);
      currentPassConfig = nextConfig;
      contactShadowRig.mesh.visible = currentPassConfig.contactShadowsEnabled;
      if (!changed && activePasses) return;
      if (renderer && currentScene && currentCamera) {
        buildPasses(currentPassConfig, currentScene, currentCamera);
        applyRendererSize(currentWidth, currentHeight, currentRawDpr);
      }
    },

    applyGraphicsSettings(settings: GraphicsSettingsV1, maxTextureDimension2D?: number): void {
      if (disposed) return;
      const nextConfig = passConfigFromGraphicsSettings(settings);
      if (
        typeof maxTextureDimension2D === 'number' &&
        Number.isFinite(maxTextureDimension2D) &&
        maxTextureDimension2D > 0
      ) {
        graphicsMaxTextureDim = Math.floor(maxTextureDimension2D);
        hasExplicitMaxTextureDim = true;
      } else {
        graphicsMaxTextureDim = resolveRendererMaxTextureDim(graphicsMaxTextureDim);
        hasExplicitMaxTextureDim = false;
      }
      graphicsRenderScalePct = settings.renderScalePct;
      if (settings.preset === 'performance') {
        currentPreset = 'performance';
      } else if (settings.preset === 'balanced') {
        currentPreset = 'balanced';
      } else {
        currentPreset = 'ultra';
      }
      const passChanged = !activePasses || !passConfigsEqual(currentPassConfig, nextConfig);
      currentPassConfig = nextConfig;
      contactShadowRig.mesh.visible = currentPassConfig.contactShadowsEnabled;
      if (renderer && currentScene && currentCamera) {
        if (passChanged) {
          buildPasses(currentPassConfig, currentScene, currentCamera);
        }
        applyRendererSize(currentWidth, currentHeight, currentRawDpr, {
          skipRendererResize: true,
        });
      }
    },

    getMsaaSamples(): number {
      return activePasses?.msaaSamples ?? currentPassConfig.msaaSamples;
    },

    setSize(
      width: number,
      height: number,
      dpr: number,
      sizeOptions?: PostProcessingSizeOptions,
    ): void {
      if (disposed) return;
      currentWidth = Math.max(1, Math.round(Number.isFinite(width) ? width : currentWidth));
      currentHeight = Math.max(1, Math.round(Number.isFinite(height) ? height : currentHeight));
      currentRawDpr = dpr;
      applyRendererSize(currentWidth, currentHeight, dpr, sizeOptions);
    },

    markMaterialsDirty(): void {
      if (disposed) return;
      materialsDirty = true;
    },

    updateDims(dims: Partial<CompiledChassisDimsV1>): void {
      if (disposed) return;
      applyChassisDims(dims);
    },

    updateContactShadows(
      core: Float64Array,
      view: { readonly showTires?: boolean },
      updateOpts?: ContactShadowUpdateOptions,
    ): void {
      if (disposed) return;
      if (updateOpts?.dims) {
        applyChassisDims(updateOpts.dims);
      }

      const showShadows = currentPassConfig.contactShadowsEnabled && view.showTires !== false;
      contactShadowRig.mesh.visible = showShadows;
      if (!showShadows) return;

      const bqOff = CORE_FRAME_OFFSETS.body_quat;
      bodyQuat.set(
        core[bqOff + 1] ?? 0,
        core[bqOff + 2] ?? 0,
        core[bqOff + 3] ?? 0,
        core[bqOff] ?? 1,
      );
      const bqLenSq = bodyQuat.lengthSq();
      if (!Number.isFinite(bqLenSq) || bqLenSq < 1e-12) {
        bodyQuat.identity();
      } else {
        bodyQuat.normalize();
      }
      yawForward.set(1, 0, 0).applyQuaternion(bodyQuat);
      const bodyYawRad = Math.atan2(-yawForward.z, yawForward.x);
      yawQuat.setFromAxisAngle(upAxis, bodyYawRad);

      const cOff = CORE_FRAME_OFFSETS.contact_road;
      const wOff = CORE_FRAME_OFFSETS.wheel_pos;
      const wqOff = CORE_FRAME_OFFSETS.wheel_quat;
      const nOff = CORE_FRAME_OFFSETS.normal_load;
      const roadUOff = FRAME_EXTENSION_OFFSETS.road_u_mm;
      const extension = updateOpts?.extension ?? null;
      const fallbackSteerRad =
        typeof updateOpts?.steerRad === 'number' && Number.isFinite(updateOpts.steerRad)
          ? updateOpts.steerRad
          : 0;
      const baseFloorY = RIG_DATUM_Y;

      for (let i = 0; i < 4; i += 1) {
        const rawCx = core[cOff + i * 3];
        const rawCy = core[cOff + i * 3 + 1];
        const rawCz = core[cOff + i * 3 + 2];
        const cx = typeof rawCx === 'number' && Number.isFinite(rawCx) ? rawCx : 0;
        const cy = typeof rawCy === 'number' && Number.isFinite(rawCy) ? rawCy : 0;
        const cz = typeof rawCz === 'number' && Number.isFinite(rawCz) ? rawCz : 0;
        const rawWy = core[wOff + i * 3 + 1];
        const wy = typeof rawWy === 'number' && Number.isFinite(rawWy) ? rawWy : currentWheelRadiusM;
        const rawLoadN = core[nOff + i];
        const loadN = typeof rawLoadN === 'number' && Number.isFinite(rawLoadN) ? rawLoadN : 0;
        const tireWidth = i < 2 ? currentTireWidthF : currentTireWidthR;

        const rawRoadUMm = extension ? extension[roadUOff + i] : undefined;
        const hasRoadU = typeof rawRoadUMm === 'number' && Number.isFinite(rawRoadUMm);
        const roadUMm = hasRoadU ? rawRoadUMm : 0;
        const roadUM = roadUMm * 0.001;
        const effectiveContactY = hasRoadU ? roadUM : cy;

        const shakerActive = Math.abs(roadUMm) > PAD_MIN_ROAD_U_MM;
        const clampedContactY = Math.max(-0.045, Math.min(0.08, effectiveContactY));
        const surfaceY = shakerActive
          ? 0.002 + clampedContactY
          : Math.max(clampedContactY, baseFloorY);
        const shadowY = surfaceY + 0.0025;

        const state = computeWheelContactShadow(
          loadN,
          wy,
          effectiveContactY,
          currentWheelRadiusM,
          tireWidth,
          wheelShadowScratch,
        );
        contactShadowRig.alphaArray[i] = state.opacity;

        let wheelYawRad = bodyYawRad;
        if (i < 2) {
          wheelQuat.set(
            core[wqOff + i * 4 + 1] ?? 0,
            core[wqOff + i * 4 + 2] ?? 0,
            core[wqOff + i * 4 + 3] ?? 0,
            core[wqOff + i * 4] ?? 0,
          );
          const wqLenSq = wheelQuat.lengthSq();
          if (Number.isFinite(wqLenSq) && wqLenSq > 1e-12) {
            wheelQuat.normalize();
            wheelAxle.set(0, 0, 1).applyQuaternion(wheelQuat);
            const horizLenSq = wheelAxle.x * wheelAxle.x + wheelAxle.z * wheelAxle.z;
            if (Number.isFinite(horizLenSq) && horizLenSq > 1e-8) {
              const extractedYaw = Math.atan2(wheelAxle.x, wheelAxle.z);
              wheelYawRad =
                Math.abs(extractedYaw - bodyYawRad) < 1e-4 && Math.abs(fallbackSteerRad) > 1e-6
                  ? bodyYawRad + fallbackSteerRad
                  : extractedYaw;
            } else {
              wheelYawRad = bodyYawRad + fallbackSteerRad;
            }
          } else {
            wheelYawRad = bodyYawRad + fallbackSteerRad;
          }
          wheelYawQuat.setFromAxisAngle(upAxis, wheelYawRad);
          dummyQuat.copy(wheelYawQuat);
        } else {
          dummyQuat.copy(yawQuat);
        }

        dummyPos.set(cx, shadowY, cz);
        dummyScale.set(state.scaleX, 1, state.scaleZ);
        dummyMat.compose(dummyPos, dummyQuat, dummyScale);
        contactShadowRig.mesh.setMatrixAt(i, dummyMat);
      }

      const bOff = CORE_FRAME_OFFSETS.body_pos;
      const rhOff = CORE_FRAME_OFFSETS.ride_height_mm;
      const avgRh = 0.5 * ((core[rhOff] ?? 30) + (core[rhOff + 1] ?? 45));
      const closeness = Number.isFinite(avgRh)
        ? Math.min(1, Math.max(0, 1 - (avgRh - 18) / 70))
        : 0.5;
      const underbodyY = RIG_DATUM_Y + 0.002;

      contactShadowRig.alphaArray[4] = 0.42 + 0.24 * closeness;
      const rawBx = core[bOff];
      const rawBz = core[bOff + 2];
      const bx = typeof rawBx === 'number' && Number.isFinite(rawBx) ? rawBx : 0;
      const bz = typeof rawBz === 'number' && Number.isFinite(rawBz) ? rawBz : 0;
      const axleMidX = 0.5 * (currentFrontAxleX + currentRearAxleX);
      const safeAxleMidX = Number.isFinite(axleMidX) ? axleMidX : 0;
      const fwdLen = Math.hypot(yawForward.x, yawForward.z);
      const fwdX = Number.isFinite(fwdLen) && fwdLen > 1e-8 ? yawForward.x / fwdLen : 1;
      const fwdZ = Number.isFinite(fwdLen) && fwdLen > 1e-8 ? yawForward.z / fwdLen : 0;
      dummyPos.set(bx + fwdX * safeAxleMidX, underbodyY, bz + fwdZ * safeAxleMidX);
      dummyQuat.copy(yawQuat);
      const bodySpread = 1.04 - 0.06 * closeness;
      const bodyLen = Math.max(REF_DIMS.L, currentWheelbaseM + 1.2) * bodySpread;
      const bodyWid = Math.max(1.4, currentTrackMaxM + 0.25) * bodySpread;
      dummyScale.set(bodyLen, 1, bodyWid);
      dummyMat.compose(dummyPos, dummyQuat, dummyScale);
      contactShadowRig.mesh.setMatrixAt(4, dummyMat);

      contactShadowRig.mesh.instanceMatrix.needsUpdate = true;
      contactShadowRig.alphaAttr.needsUpdate = true;
    },

    async render(scene: any, camera: any): Promise<void> {
      if (disposed || !renderer) return;
      ensurePassesReady(scene, camera);

      const t0 = performance.now();
      if (activePasses?.postProcessing) {
        renderer._nodes?.nodeFrame?.update?.();
        if (typeof activePasses.postProcessing.renderAsync === 'function') {
          await activePasses.postProcessing.renderAsync();
        } else {
          activePasses.postProcessing.render();
        }
      }
      lastCpuSubmitMs = performance.now() - t0;
      if (disposed) return;
      scheduleTimestampResolve();
    },

    renderSync(scene: any, camera: any): void {
      if (disposed || !renderer) return;
      ensurePassesReady(scene, camera);

      const t0 = performance.now();
      if (activePasses?.postProcessing) {
        renderer._nodes?.nodeFrame?.update?.();
        activePasses.postProcessing.render();
      }
      lastCpuSubmitMs = performance.now() - t0;
      if (disposed) return;
      scheduleTimestampResolve();
    },

    async precompileAsync(scene?: any, camera?: any): Promise<void> {
      if (disposed || !renderer) return;
      const targetScene = scene ?? currentScene;
      const targetCamera = camera ?? currentCamera;
      ensurePassesReady(targetScene, targetCamera);
      const built = activePasses;
      if (!built || disposed) return;

      const myPrecompileGen = built.precompileGen;
      const isWebGLHidden = (): boolean =>
        Boolean(renderer.backend?.isWebGLBackend) &&
        (typeof document === 'undefined' || document.visibilityState !== 'visible');
      const isStale = (): boolean =>
        disposed ||
        activePasses !== built ||
        built.precompileGen !== myPrecompileGen ||
        renderer._isDeviceLost === true;

      targetScene?.updateMatrixWorld?.(true);
      targetCamera?.updateMatrixWorld?.(true);
      collectAndSyncSceneMaterials(targetScene, built.gtaoEnabled, false);
      materialsDirty = false;

      if (built.smaaPass) {
        if (isStale()) return;
        const registerCancel = (fn: () => void): (() => void) => {
          built.precompileCancelFns.add(fn);
          return () => {
            built.precompileCancelFns.delete(fn);
          };
        };
        await Promise.all([
          waitForTextureImageReady(built.smaaPass._areaTexture, isStale, registerCancel),
          waitForTextureImageReady(built.smaaPass._searchTexture, isStale, registerCancel),
        ]);
        if (isStale()) return;
      }

      if (renderer.backend?.isWebGLBackend) {
        if (isWebGLHidden()) {
          return;
        }
      } else if (!renderer.backend?.isWebGPUBackend) {
        return;
      }
      if (isStale() || typeof renderer.compileAsync !== 'function') {
        return;
      }

      const pp = built.postProcessing;
      const quadMesh = pp?._quadMesh;
      if (!pp || !quadMesh) {
        return;
      }

      const quadOrthoCamera = quadMesh.camera ?? QUAD_ORTHO_CAMERA;
      const savedToneMapping = renderer.toneMapping;
      const savedOutputColorSpace = renderer.outputColorSpace;
      const hasXr = Boolean(renderer.xr && typeof renderer.xr === 'object');
      const savedXrEnabled = hasXr ? renderer.xr.enabled : false;
      const backend = renderer.backend;
      const hasTrackTimestamp = Boolean(
        backend && typeof backend === 'object' && 'trackTimestamp' in backend,
      );
      const savedTrackTimestamp = hasTrackTimestamp ? backend.trackTimestamp : false;
      const hasRenderTargetApi =
        typeof renderer.getRenderTarget === 'function' &&
        typeof renderer.setRenderTarget === 'function';
      const hasRawRenderTarget = '_renderTarget' in renderer;
      const savedRenderTarget = hasRenderTargetApi
        ? renderer.getRenderTarget()
        : hasRawRenderTarget
          ? renderer._renderTarget
          : null;
      const savedActiveCubeFace =
        typeof renderer.getActiveCubeFace === 'function' ? renderer.getActiveCubeFace() : 0;
      const savedActiveMipmapLevel =
        typeof renderer.getActiveMipmapLevel === 'function' ? renderer.getActiveMipmapLevel() : 0;
      const hasMrtApi =
        typeof renderer.getMRT === 'function' && typeof renderer.setMRT === 'function';
      const hasRawMrt = '_mrt' in renderer;
      const savedMrt = hasMrtApi ? renderer.getMRT() : hasRawMrt ? renderer._mrt : null;
      const hadHandleObjectFunction = '_handleObjectFunction' in renderer;
      const savedHandleObjectFunction = renderer._handleObjectFunction;
      const hadCurrentRenderObjectFunction = '_currentRenderObjectFunction' in renderer;
      const savedCurrentRenderObjectFunction = renderer._currentRenderObjectFunction;
      const hadCompilationPromises = '_compilationPromises' in renderer;
      const savedCompilationPromises = renderer._compilationPromises;
      const hadCurrentRenderContext = '_currentRenderContext' in renderer;
      const savedCurrentRenderContext = renderer._currentRenderContext;
      const hasRenderObjectFunctionApi =
        typeof renderer.getRenderObjectFunction === 'function' &&
        typeof renderer.setRenderObjectFunction === 'function';
      const savedRenderObjectFunction = hasRenderObjectFunctionApi
        ? renderer.getRenderObjectFunction()
        : null;
      const hasAutoClear = 'autoClear' in renderer;
      const savedAutoClear = renderer.autoClear;
      const hasClearColorApi =
        typeof renderer.getClearColor === 'function' &&
        typeof renderer.getClearAlpha === 'function' &&
        typeof renderer.setClearColor === 'function';
      const savedClearColor = hasClearColorApi ? renderer.getClearColor(new Color()) : null;
      const savedClearAlpha = hasClearColorApi ? renderer.getClearAlpha() : 1;
      const nodeFrame = renderer._nodes?.nodeFrame;
      const hasNodeFrameRenderId = Boolean(
        nodeFrame && typeof nodeFrame === 'object' && 'renderId' in nodeFrame,
      );
      const savedNodeFrameRenderId = hasNodeFrameRenderId ? nodeFrame.renderId : 0;

      const readPassMaterialVersions = (): number[] => {
        const smaaRtt = built.smaaPass?.textureNode ?? built.smaaInputNode;
        const materials: any[] = [
          built.aoPass?._material,
          built.denoisePass?.textureNode?._quadMesh?.material,
          built.bloomPass?._highPassFilterMaterial,
          built.bloomPass?._compositeMaterial,
          ...(Array.isArray(built.bloomPass?._separableBlurMaterials)
            ? built.bloomPass._separableBlurMaterials
            : []),
          built.smaaPass?._materialEdges,
          built.smaaPass?._materialWeights,
          built.smaaPass?._materialBlend,
          smaaRtt?._quadMesh?.material,
          built.postProcessing?._quadMesh?.material,
        ];
        return materials.map((m) => (typeof m?.version === 'number' ? m.version : -1));
      };

      try {
        if (typeof pp._update === 'function') {
          pp._update();
        }
        if (isStale() || isWebGLHidden()) {
          return;
        }
        if (typeof pp._context?.onBeforePostProcessing === 'function') {
          pp._context.onBeforePostProcessing();
        }
        renderer.toneMapping = NoToneMapping;
        renderer.outputColorSpace = LinearSRGBColorSpace;
        if (hasXr) {
          renderer.xr.enabled = false;
        }
        if (hasTrackTimestamp) {
          backend.trackTimestamp = false;
        }

        if (isStale() || isWebGLHidden()) {
          return;
        }
        await renderer.compileAsync(quadMesh, quadOrthoCamera);
        if (isStale() || isWebGLHidden()) {
          return;
        }
        renderer._nodes?.nodeFrame?.update?.();
        const versionsBeforePass2 = readPassMaterialVersions();
        if (isStale() || isWebGLHidden()) {
          return;
        }
        await renderer.compileAsync(quadMesh, quadOrthoCamera);
        if (isStale() || isWebGLHidden()) {
          return;
        }
        const versionsAfterPass2 = readPassMaterialVersions();
        const passMaterialChanged =
          versionsAfterPass2.length !== versionsBeforePass2.length ||
          versionsAfterPass2.some((ver, idx) => ver !== versionsBeforePass2[idx]);
        if (passMaterialChanged) {
          renderer._nodes?.nodeFrame?.update?.();
          if (isStale() || isWebGLHidden()) {
            return;
          }
          await renderer.compileAsync(quadMesh, quadOrthoCamera);
        }
      } finally {
        if (hasTrackTimestamp) {
          backend.trackTimestamp = savedTrackTimestamp;
        }
        if (hadHandleObjectFunction) {
          renderer._handleObjectFunction = savedHandleObjectFunction;
        } else if ('_handleObjectFunction' in renderer) {
          renderer._handleObjectFunction =
            typeof renderer._renderObjectDirect === 'function'
              ? renderer._renderObjectDirect
              : undefined;
        }
        if (hadCurrentRenderObjectFunction) {
          renderer._currentRenderObjectFunction = savedCurrentRenderObjectFunction;
        } else if ('_currentRenderObjectFunction' in renderer) {
          renderer._currentRenderObjectFunction = null;
        }
        if (hadCompilationPromises) {
          renderer._compilationPromises = savedCompilationPromises;
        } else if ('_compilationPromises' in renderer) {
          renderer._compilationPromises = null;
        }
        if (hadCurrentRenderContext) {
          renderer._currentRenderContext = savedCurrentRenderContext;
        } else if ('_currentRenderContext' in renderer) {
          renderer._currentRenderContext = null;
        }
        if (hasNodeFrameRenderId) {
          nodeFrame.renderId = savedNodeFrameRenderId;
        }
        if (hasRenderObjectFunctionApi) {
          try {
            renderer.setRenderObjectFunction(savedRenderObjectFunction);
          } catch {
          }
        }
        if (hasAutoClear) {
          renderer.autoClear = savedAutoClear;
        }
        if (hasClearColorApi && savedClearColor !== null) {
          try {
            renderer.setClearColor(savedClearColor, savedClearAlpha);
          } catch {
          }
        }
        if (hasMrtApi) {
          try {
            renderer.setMRT(savedMrt);
          } catch {
          }
        } else if (hasRawMrt) {
          renderer._mrt = savedMrt;
        }
        if (hasRenderTargetApi) {
          try {
            renderer.setRenderTarget(
              savedRenderTarget,
              savedActiveCubeFace,
              savedActiveMipmapLevel,
            );
          } catch {
          }
        } else if (hasRawRenderTarget) {
          renderer._renderTarget = savedRenderTarget;
        }
        if (hasXr) {
          renderer.xr.enabled = savedXrEnabled;
        }
        renderer.toneMapping = savedToneMapping;
        renderer.outputColorSpace = savedOutputColorSpace;
        if (typeof pp._context?.onAfterPostProcessing === 'function') {
          try {
            pp._context.onAfterPostProcessing();
          } catch {
          }
        }
        try {
          renderer._nodes?.nodeFrame?.update?.();
        } catch {
        }
      }
    },

    abortPrecompile(): void {
      if (!activePasses) return;
      activePasses.precompileGen += 1;
      for (const cancel of [...activePasses.precompileCancelFns]) {
        try {
          cancel();
        } catch {
        }
      }
      activePasses.precompileCancelFns.clear();
    },

    getPendingTimestampPromise(): Promise<void> | null {
      return inFlightTimestampPromise;
    },

    getTimingStats(): PostProcessingTimingStats {
      return {
        gpuFrameMs: timerQuerySupported ? lastGpuFrameMs : null,
        cpuSubmitMs: lastCpuSubmitMs,
        timerQuerySupported,
      };
    },

    getPassCount(): number {
      if (!activePasses) return 0;
      let passes = 1;
      if (activePasses.aoPass) {
        passes += 1;
      }
      if (activePasses.denoisePass?.textureNode?.isRTTNode) {
        passes += 1;
      }
      if (activePasses.bloomPass) {
        const nMips =
          typeof activePasses.bloomPass._nMips === 'number'
            ? activePasses.bloomPass._nMips
            : 5;
        passes += 2 + 2 * nMips;
      }
      if (activePasses.smaaPass) {
        passes += 3;
        const smaaRtt = activePasses.smaaPass.textureNode ?? activePasses.smaaInputNode;
        if (smaaRtt?.isRTTNode) {
          passes += 1;
        }
      }
      return passes;
    },

    getPatchedMaterialCount(): number {
      return patchedMaterials.size;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      detachSceneListener();
      disposeBuiltPasses();
      restorePatchedMaterials();
      releaseOrthoBackgroundHook();
      if (ownedBackdrop) {
        if (backdropScene && backdropScene.backgroundNode === ownedBackdrop.backgroundNode) {
          backdropScene.backgroundNode = null;
        }
        ownedBackdrop.dispose();
        ownedBackdrop = null;
        backdropScene = null;
      }
      if (mountedParent && typeof mountedParent.remove === 'function') {
        mountedParent.remove(contactShadowRig.mesh);
      }
      mountedParent = null;
      contactShadowRig.mesh.dispose();
      disposeOne(contactShadowRig.geometry);
      disposeOne(contactShadowRig.material);
    },
  };
}
