import {
  ACESFilmicToneMapping,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  MeshBasicNodeMaterial,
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
  output,
  pass,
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
} from 'three/tsl';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { denoise } from 'three/addons/tsl/display/DenoiseNode.js';
import { smaa } from 'three/addons/tsl/display/SMAANode.js';
import { CORE_FRAME_OFFSETS, FRAME_EXTENSION_OFFSETS } from '@fs01/protocol';
import type { GraphicsSettingsV1, QualityPreset, SpecV3, Venue, ViewV3 } from '@fs01/protocol';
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

/**
 * Calibrated post-processing presets.
 *
 * Bloom thresholds (`ultra: 1.35`, `balanced: 1.40`, `performance: 1.48`, `smoothWidth: 0.10`)
 * sit cleanly above clearcoat bodywork reflections of the 5.0 HDR overhead softbox (~0.85–1.25)
 * so white/blue sidepod shoulders stay razor-sharp with zero white halos while 559 °C brake discs
 * (`BRAKE_GLOW_HDR_GAIN = 38.0`, Rec.709 luma ~2.24) and titanium sparks bloom warmly.
 */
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

/** Studio clear-color hex fallback (v0.9.0 M2: single studio rolling-drum / 7-post rig). */
export const STUDIO_CLEAR_COLOR_HEX = 0x0c131d;

export interface ClampedRenderResolution {
  readonly width: number;
  readonly height: number;
  readonly effectivePixelRatio: number;
  readonly effectiveRenderScalePct: number;
  readonly clampedByHardwareLimit: boolean;
}

/**
 * Computes hardware-safe render target dimensions and effective pixel ratio from CSS viewport size,
 * devicePixelRatio, requested Render Scale (50%..200%), and `device.limits.maxTextureDimension2D`.
 * Guarantees `width <= maxTextureDimension2D` and `height <= maxTextureDimension2D` to prevent
 * WebGPU Device Lost on 4K/ultrawide displays at high SSAA render scales.
 */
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

/**
 * Exact IEC 61966-2-1 sRGB-to-Linear channel conversion used to prevent gamma
 * over-amplification of subtle linear-space post-processing tints (R3-F21).
 */
export function srgbToLinearChannel(srgb: number): number {
  const c = Math.max(0, Math.min(1, srgb));
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/**
 * Linear-space peak RGB of the subtle bottom-center warm floor framing accent.
 * Converted from the intended sRGB wash (`[0.32, 0.06, 0.02] * 0.055`) into linear space
 * so `workingToColorSpace(SRGBColorSpace)` does not boost it ~3-8x into a red-orange hotspot.
 */
export const BOTTOM_WARM_LINEAR: readonly [number, number, number] = Object.freeze([
  srgbToLinearChannel(0.32 * 0.055),
  srgbToLinearChannel(0.06 * 0.055),
  srgbToLinearChannel(0.02 * 0.055),
]);

/**
 * Shared Three.js r180 MRT normal-isolation node for transparent/semi-transparent materials.
 *
 * Writing `vec4(0, 0, 0, 0)` (zero alpha) to the MRT `normal` attachment makes transparent draws
 * under NormalBlending, premultiplied CustomBlending, and AdditiveBlending a mathematical no-op
 * on opaque normals behind them, and leaves background normals at `(0,0,0)` where GTAO/Denoise skip.
 */
export const TRANSPARENT_MRT_NORMAL_NODE: any = mrt({
  normal: vec4(0.0, 0.0, 0.0, 0.0),
});

/**
 * Marks a transparent or semi-transparent NodeMaterial so it never pollutes the GTAO MRT
 * `normal` attachment (R3-F16). Safe across `ultra`/`balanced` (MRT active) and `performance`
 * (single color target, where `postprocessing.ts` temporarily clears `mrtNode` and restores it).
 *
 * R3.1-5 FX materials (`smokeMat`, `markMat`, sparks, streamlines) should call this at creation time.
 */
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
  readonly venueMixUniform: any;
  setVenue(venue: Venue): void;
  dispose(): void;
}

/**
 * Computes the uniform scale needed for Three.js r180's unit-radius internal
 * `Background.mesh` (`SphereGeometry(1, 32, 32)`) so it always covers all 4 screen
 * corners in orthographic projection (including asymmetric `setViewOffset` safeArea).
 * Returns `1` for perspective cameras (matching Three.js's default unit sphere).
 */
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

/**
 * Idempotently patches a Three.js r180 internal `Background.mesh` so its `onBeforeRender`
 * scales the unit sphere to cover the full orthographic frustum instead of projecting as
 * a 2 m circle in the center of the viewport.
 */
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

/**
 * Reversibly wraps `renderer._background.update` so Three.js r180's lazily-created
 * `Background.mesh` is patched for orthographic projection even on frame 1.
 */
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

/**
 * Builds the native `scene.backgroundNode` for Three.js r180 (R3-F14, v0.9.0 M2).
 *
 * Always renders the studio radial dome wash natively behind all scene geometry so dark
 * transparent studio floor grids, base glows, and translucent shells alpha-blend accurately.
 * `setVenue` is retained as a harmless compatibility shim mapping every venue to the studio rig.
 */
export function createSceneBackgroundNode(_initialVenue: Venue = 'rig'): SceneBackdropHandle {
  const venueMixUniform = uniform(0.0);
  const uvScreen = screenUV;

  // Studio radial wash matching src/styles.css #viewport gradients in linear-sRGB.
  const gradT = smoothstep(0.0, 1.0, uvScreen.y);
  const topCol = vec3(0.0033, 0.0056, 0.0116); // #0b111a linear
  const midCol = vec3(0.0021, 0.0037, 0.0070); // #080d14 linear
  const botCol = vec3(0.0010, 0.0018, 0.0030); // #04070b linear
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
    venueMixUniform,
    setVenue(_venue: Venue): void {
      venueMixUniform.value = 0.0;
    },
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
  readonly trackFrontM?: number;
  readonly trackRearM?: number;
  readonly initialVenue?: Venue;
}

/** Caps device pixel ratio per quality preset (ultra<=2, balanced<=1.5, performance=1.0). */
export function capDevicePixelRatio(dpr: number, preset: QualityPreset): number {
  const config = QUALITY_PRESETS[preset] ?? QUALITY_PRESETS.balanced;
  if (preset === 'performance') {
    return 1.0;
  }
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1.0;
  return Math.min(safeDpr, config.dprCap);
}

/**
 * Computes wheel contact shadow opacity and footprint spread from live normal load,
 * wheel vertical lift above the effective road/shaker contact plane, and tire dimensions.
 */
export function computeWheelContactShadow(
  normalLoadN: number,
  wheelY: number,
  contactY: number,
  wheelRadiusM = 0.36,
  tireWidthM = 0.35,
  out: MutableWheelContactShadowState = { opacity: 0, scaleX: 0, scaleZ: 0, liftM: 0 },
): WheelContactShadowState {
  const radiusScale = wheelRadiusM > 0.05 && Number.isFinite(wheelRadiusM) ? wheelRadiusM / 0.36 : 1.0;
  if (!Number.isFinite(normalLoadN) || normalLoadN <= 1e-3) {
    out.opacity = 0;
    out.scaleX = 0.56 * radiusScale;
    out.scaleZ = Math.max(0.24, tireWidthM * 1.45);
    out.liftM = Math.max(0, wheelY - contactY - wheelRadiusM);
    return out;
  }
  const loadRatio = Math.min(1, Math.max(0, normalLoadN / 1800));
  const loadFactor = Math.pow(loadRatio, 0.55);
  const rawLift = Number.isFinite(wheelY) && Number.isFinite(contactY)
    ? Math.max(0, wheelY - (contactY + wheelRadiusM))
    : 0;
  const liftFactor = Math.exp(-rawLift * 22);
  const opacity = 0.68 * loadFactor * liftFactor;
  const spread = 1 + Math.min(0.35, rawLift * 2.5);
  out.opacity = opacity < 1e-4 ? 0 : opacity;
  out.scaleX = 0.58 * radiusScale * spread;
  out.scaleZ = Math.max(0.24, tireWidthM * 1.45) * spread;
  out.liftM = rawLift;
  return out;
}

/**
 * Applies ACES Filmic tonemapping, subtle viewport framing & linear-space warm floor accent
 * (R3-F21), and linear-to-sRGB conversion BEFORE LDR SMAA (R3-F16).
 */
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

  // Single unified contact shadow layer: 4 wheel patches (0..3) + 1 underbody ground-effect shadow (4) in 1 draw call.
  const instanceCount = 5;
  const alphaArray = new Float32Array(instanceCount);
  const alphaAttr = new InstancedBufferAttribute(alphaArray, 1);
  geometry.setAttribute('aShadowAlpha', alphaAttr);

  const centered = uv().sub(vec2(0.5, 0.5)).mul(2.0);
  const r2 = dot(centered, centered);
  const falloff = exp(r2.mul(-3.1)).mul(float(1.0).sub(smoothstep(0.22, 1.0, r2)));
  const instAlpha = attribute('aShadowAlpha', 'float');

  const material = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
    toneMapped: false,
  });
  material.colorNode = vec4(vec3(0.0, 0.0, 0.0), falloff.mul(instAlpha));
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
const RIG_PAD_TOP_Y = 0.004;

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

/**
 * Builds the Three.js r180 WebGPU/WebGL2 PostProcessing pipeline:
 * - Native `scene.backgroundNode` studio/proving-ground backdrop (no depth-threshold hack)
 * - Half/full-res GTAO + `DenoiseNode` bilateral depth/normal denoiser + transparent MRT normal isolation
 * - Calibrated HDR Mipmap Bloom
 * - ACES Filmic Tonemapping + linear-space `bottomWarm` + linear-to-sRGB
 * - LDR `smaa()` after Tonemapping/sRGB with `UnsignedByteType` RTs + micro-grain
 * - Single non-coplanar dynamic Contact Shadow layer (steer + `road_u_mm` + lift + `spec` dims)
 * - Reversible `WeakMap` `customProgramCacheKey` & `mrtNode` management (zero private cache nuke)
 */
export function createPostProcessingPipeline(
  options: CreatePostProcessingOptions,
): PostProcessingHandle {
  const {
    renderer,
    lifecycle = null,
    exposure = 1.0,
  } = options;

  let currentWheelRadiusM = options.wheelRadiusM ?? 0.36;
  let currentTireWidthF = options.tireWidthF ?? 0.305;
  let currentTireWidthR = options.tireWidthR ?? 0.405;
  let currentWheelbaseM = options.wheelbaseM ?? 3.6;
  let currentTrackMaxM = Math.max(options.trackFrontM ?? 1.6, options.trackRearM ?? 1.55);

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

  // Manage scene.backgroundNode if the caller did not already attach one.
  let ownedBackdrop: SceneBackdropHandle | null = null;
  let backdropScene: any = null;
  const releaseOrthoBackgroundHook = installOrthoBackgroundHook(renderer);
  const ensureSceneBackdrop = (scene: any): void => {
    if (!scene || typeof scene !== 'object') return;
    if (scene.backgroundNode) return;
    if (!ownedBackdrop) {
      ownedBackdrop = createSceneBackgroundNode('rig');
    }
    scene.backgroundNode = ownedBackdrop.backgroundNode;
    backdropScene = scene;
  };
  ensureSceneBackdrop(currentScene);

  // GPU timing state
  let timerQuerySupported = detectTimerQuerySupport(renderer);
  let lastGpuFrameMs: number | null = null;
  let lastCpuSubmitMs = 0;
  let resolvingTimestamp = false;
  let inFlightTimestampPromise: Promise<void> | null = null;

  // Single unified Contact Shadow rig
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

  // Dirty-flag driven material MRT sync: steady-state frames avoid full scene.traverse().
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
        // Best-effort listener cleanup.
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

  // Active post-processing pass objects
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
  }
  let activePasses: BuiltPasses | null = null;
  let lastBuiltGtaoEnabled: boolean | null = null;
  let currentMrtKey: 'mrt1' | 'mrt0' = QUALITY_PRESETS[currentPreset].gtaoEnabled ? 'mrt1' : 'mrt0';

  // Reversible material patch tracking (R3-F28, V-P1-4): WeakMap stores original cacheKey & mrtNode,
  // Set tracks live materials, and Map tracks one-shot 'dispose' listeners so destroyed materials
  // (e.g. FX toggled off) are evicted immediately instead of leaking or being re-dirtied on preset switch.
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
        // Best-effort listener cleanup.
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
        return base ? `${base}|${currentMrtKey}` : currentMrtKey;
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
    // Include Three.js r180 internal scene.backgroundNode mesh material (stored in renderer._background,
    // outside scene.children) so MRT preset switches (balanced/ultra <-> performance) never leave
    // Background.material stuck on a stale 2-attachment WebGPU RenderPipeline.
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
          // Best-effort listener cleanup.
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
        // Best-effort cleanup when no lifecycle tracker is attached.
      }
    }
  }

  function disposeBuiltPasses(): void {
    if (!activePasses) return;
    const built = activePasses;
    activePasses = null;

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

    // Dispose SMAA RTTNode render target + quad material and internal targets/textures/materials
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

    // Dispose ALL 7 lazy BloomNode internal NodeMaterials + render targets via disposeTrackedOrDirect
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

    // Dispose DenoiseNode noise texture and any internal RTTNode render target/material
    if (built.denoisePass) {
      if (built.denoisePass.textureNode?.isRTTNode) {
        disposeUniqueRt(built.denoisePass.textureNode.renderTarget);
        disposeUnique(built.denoisePass.textureNode._quadMesh?.material);
      }
      disposeUnique(built.denoisePass.noiseNode?.value);
      disposeUnique(built.denoisePass);
    }

    // Dispose GTAONode noise texture, render target, and material
    if (built.aoPass) {
      disposeUnique(built.aoPass._noiseNode?.value);
      disposeUniqueRt(built.aoPass._aoRenderTarget);
      disposeUnique(built.aoPass._material);
    }

    // Dispose scenePass render target (+ depthTexture) and PostProcessing quad material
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

    currentMrtKey = config.gtaoEnabled ? 'mrt1' : 'mrt0';
    const mrtChanged = lastBuiltGtaoEnabled !== null && lastBuiltGtaoEnabled !== config.gtaoEnabled;
    collectAndSyncSceneMaterials(scene, config.gtaoEnabled, mrtChanged);
    materialsDirty = false;
    lastBuiltGtaoEnabled = config.gtaoEnabled;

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

    // PassNode RenderTarget-level MSAA (e.g. 4x) compatible with GTAO MRT normal isolation.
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
      // Firefly clamp + achromatic clearcoat specular suppression before BloomNode:
      // Narrow GGX clearcoat lobes reflecting the directional key light / 5.0 HDR overhead softbox
      // produce neutral/cool spikes (b >= 0.72 * r) that otherwise explode the 5-mip bloom pyramid,
      // whereas physical thermal emitters (559°C–1200°C brake rotors and titanium sparks) carry
      // strong warm chroma (r > b). Gating near-achromatic specular spikes keeps bodywork clearcoat
      // razor-sharp with zero white halos while preserving full warm bloom on brake discs & sparks.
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

    // ACES Tonemapping + framing/vignette/linear-bottomWarm + linear-to-sRGB BEFORE SMAA (R3-F16, R3-F21).
    const ldrSrgbNode = buildTonemapAndSrgbNode(hdrColor, exposure);

    let smaaPass: any = null;
    let smaaInputNode: any = null;
    let postAaSrgbNode: any = ldrSrgbNode;
    if (config.smaaEnabled && typeof Image !== 'undefined') {
      // Render LDR sRGB input & SMAA intermediate targets as RGBA8 (UnsignedByteType) without depth buffer.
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

  function applySpecDims(spec: SpecV3 | null | undefined): void {
    if (!spec) return;
    if (Number.isFinite(spec.wheelRadius) && spec.wheelRadius > 0.05) {
      currentWheelRadiusM = spec.wheelRadius;
    }
    if (Number.isFinite(spec.tireWidthF) && spec.tireWidthF > 0.05) {
      currentTireWidthF = spec.tireWidthF;
    }
    if (Number.isFinite(spec.tireWidthR) && spec.tireWidthR > 0.05) {
      currentTireWidthR = spec.tireWidthR;
    }
    if (Number.isFinite(spec.wheelbase) && spec.wheelbase > 0.5) {
      currentWheelbaseM = spec.wheelbase;
    }
    const tf = Number.isFinite(spec.trackFront) ? spec.trackFront : currentTrackMaxM;
    const tr = Number.isFinite(spec.trackRear) ? spec.trackRear : currentTrackMaxM;
    currentTrackMaxM = Math.max(0.8, tf, tr);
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

    setVenue(_venue: Venue): void {
      if (disposed) return;
      ownedBackdrop?.setVenue('rig');
    },

    updateDims(spec: SpecV3): void {
      if (disposed) return;
      applySpecDims(spec);
    },

    updateContactShadows(
      core: Float64Array,
      view: Pick<ViewV3, 'showTires'> | { readonly showTires?: boolean },
      _venue: Venue,
      updateOpts?: ContactShadowUpdateOptions,
    ): void {
      if (disposed) return;
      ownedBackdrop?.setVenue('rig');
      if (updateOpts?.spec) {
        applySpecDims(updateOpts.spec);
      }

      const showShadows = currentPassConfig.contactShadowsEnabled && view.showTires !== false;
      contactShadowRig.mesh.visible = showShadows;
      if (!showShadows) return;

      // Body yaw from body_quat [w, x, y, z] -> Three Quaternion(x, y, z, w)
      const bqOff = CORE_FRAME_OFFSETS.body_quat;
      bodyQuat.set(
        core[bqOff + 1] ?? 0,
        core[bqOff + 2] ?? 0,
        core[bqOff + 3] ?? 0,
        core[bqOff] ?? 1,
      );
      if (bodyQuat.lengthSq() < 1e-12) {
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
      // v0.9.0 M2: single rolling-drum / 7-post rig deck surface.
      const baseFloorY = RIG_PAD_TOP_Y;

      for (let i = 0; i < 4; i += 1) {
        const cx = core[cOff + i * 3] ?? 0;
        const cy = core[cOff + i * 3 + 1] ?? 0;
        const cz = core[cOff + i * 3 + 2] ?? 0;
        const wy = core[wOff + i * 3 + 1] ?? currentWheelRadiusM;
        const loadN = core[nOff + i] ?? 0;
        const tireWidth = i < 2 ? currentTireWidthF : currentTireWidthR;

        const rawRoadUMm = extension ? extension[roadUOff + i] : undefined;
        const hasRoadU = typeof rawRoadUMm === 'number' && Number.isFinite(rawRoadUMm);
        const roadUMm = hasRoadU ? rawRoadUMm : 0;
        const roadUM = roadUMm * 0.001;
        const safeCy = Number.isFinite(cy) ? cy : 0;
        // Rust physics writes contact_road.y == road_y when grounded and extension.road_u_mm == road_y * 1000.
        // Use roadUM directly as ground elevation (fallback to contact_road.y) to avoid double-counting 2x road_u.
        const effectiveContactY = hasRoadU ? roadUM : safeCy;

        // Non-coplanar positive normal offset above rig padTop (0.004) or active recessed shaker pad (VIEW-04).
        const shakerActive = Math.abs(roadUMm) > PAD_MIN_ROAD_U_MM;
        const clampedContactY = Math.max(-0.045, Math.min(0.08, effectiveContactY));
        const surfaceY = shakerActive
          ? 0.008 + clampedContactY
          : Math.max(effectiveContactY, baseFloorY);
        const shadowY = shakerActive ? surfaceY + 0.003 : surfaceY + 0.006;

        const state = computeWheelContactShadow(
          loadN,
          wy,
          effectiveContactY,
          currentWheelRadiusM,
          tireWidth,
          wheelShadowScratch,
        );
        contactShadowRig.alphaArray[i] = state.opacity;

        // Wheel yaw: project spin-invariant local Z axle (0,0,1) via wheel_quat; fall back to bodyYaw + front steerRad.
        let wheelYawRad = bodyYawRad;
        if (i < 2) {
          wheelQuat.set(
            core[wqOff + i * 4 + 1] ?? 0,
            core[wqOff + i * 4 + 2] ?? 0,
            core[wqOff + i * 4 + 3] ?? 0,
            core[wqOff + i * 4] ?? 0,
          );
          if (wheelQuat.lengthSq() > 1e-12) {
            wheelQuat.normalize();
            wheelAxle.set(0, 0, 1).applyQuaternion(wheelQuat);
            const horizLenSq = wheelAxle.x * wheelAxle.x + wheelAxle.z * wheelAxle.z;
            if (horizLenSq > 1e-8) {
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

      // 5th instance: single unified underbody chassis shadow breathing with ride height & spec dimensions.
      const bOff = CORE_FRAME_OFFSETS.body_pos;
      const rhOff = CORE_FRAME_OFFSETS.ride_height_mm;
      const avgRh = 0.5 * ((core[rhOff] ?? 30) + (core[rhOff + 1] ?? 45));
      const closeness = Number.isFinite(avgRh)
        ? Math.min(1, Math.max(0, 1 - (avgRh - 18) / 70))
        : 0.5;
      // On rig, underbody shadow rests on the fixed road pad deck (y=0.009, above padTop=0.004 & below wheel shadows>=0.010).
      const underbodyY = RIG_PAD_TOP_Y + 0.005;

      contactShadowRig.alphaArray[4] = 0.42 + 0.24 * closeness;
      dummyPos.set(core[bOff] ?? 0, underbodyY, core[bOff + 2] ?? 0);
      dummyQuat.copy(yawQuat);
      const bodySpread = 1.04 - 0.06 * closeness;
      const bodyLen = Math.max(3.6, currentWheelbaseM + 1.2) * bodySpread;
      const bodyWid = Math.max(1.4, currentTrackMaxM + 0.25) * bodySpread;
      dummyScale.set(bodyLen, 1, bodyWid);
      dummyMat.compose(dummyPos, dummyQuat, dummyScale);
      contactShadowRig.mesh.setMatrixAt(4, dummyMat);

      contactShadowRig.mesh.instanceMatrix.needsUpdate = true;
      contactShadowRig.alphaAttr.needsUpdate = true;
    },

    async render(scene: any, camera: any): Promise<void> {
      if (disposed || !renderer) return;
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
        // Sync newly added or swapped materials (e.g. X-Ray / FX toggled on) with current MRT mode.
        collectAndSyncSceneMaterials(scene, activePasses.gtaoEnabled, false);
        materialsDirty = false;
      } else {
        // O(1) check for lazily-created Three.js r180 internal background mesh material (zero traversal).
        const bgMesh = renderer?._background?.get?.(scene)?.backgroundMesh;
        if (bgMesh) {
          patchBackgroundMeshForOrthographic(bgMesh);
          const bgMat = bgMesh.material;
          if (bgMat && !materialPatches.has(bgMat)) {
            syncMaterialMrtState(bgMat, activePasses.gtaoEnabled, false);
          }
        }
      }

      const t0 = performance.now();
      if (activePasses?.postProcessing) {
        if (typeof activePasses.postProcessing.renderAsync === 'function') {
          await activePasses.postProcessing.renderAsync();
        } else {
          activePasses.postProcessing.render();
        }
      }
      lastCpuSubmitMs = performance.now() - t0;
      if (disposed) return;

      timerQuerySupported = detectTimerQuerySupport(renderer);
      if (
        !disposed &&
        timerQuerySupported &&
        !resolvingTimestamp &&
        typeof renderer.resolveTimestampsAsync === 'function'
      ) {
        resolvingTimestamp = true;
        const pending: Promise<void> = Promise.resolve(
          renderer.resolveTimestampsAsync(TimestampQuery.RENDER),
        )
          .then((ms: unknown) => {
            if (!disposed && typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) {
              lastGpuFrameMs = ms;
            }
          })
          .catch(() => {
            // Software/unsupported contexts may reject timestamp readback; keep CPU fallback.
          })
          .finally(() => {
            resolvingTimestamp = false;
            if (inFlightTimestampPromise === pending) {
              inFlightTimestampPromise = null;
            }
          });
        inFlightTimestampPromise = pending;
      }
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
      let passes = 1; // final fullscreen composite output pass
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
        passes += 2 + 2 * nMips; // high-pass + H/V separable blurs + composite
      }
      if (activePasses.smaaPass) {
        passes += 3; // edges + weights + blend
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
