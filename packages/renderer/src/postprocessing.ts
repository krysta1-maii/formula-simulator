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
  Vector3,
} from 'three/webgpu';
import {
  attribute,
  dot,
  exp,
  float,
  fract,
  length,
  max,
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
import { smaa } from 'three/addons/tsl/display/SMAANode.js';
import { CORE_FRAME_OFFSETS } from '@fs01/protocol';
import type { QualityPreset, Venue, ViewV3 } from '@fs01/protocol';
import type {
  LifecycleTrackerLike,
  PostProcessingHandle,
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
    bloomEnabled: true,
    bloomStrength: 0.32,
    bloomRadius: 0.45,
    bloomThreshold: 1.05,
    bloomSmoothWidth: 0.15,
    smaaEnabled: true,
    contactShadowsEnabled: true,
    grainIntensity: 0.022,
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
    bloomEnabled: true,
    bloomStrength: 0.28,
    bloomRadius: 0.4,
    bloomThreshold: 1.08,
    bloomSmoothWidth: 0.15,
    smaaEnabled: true,
    contactShadowsEnabled: true,
    grainIntensity: 0.018,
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
    bloomEnabled: true,
    bloomStrength: 0.2,
    bloomRadius: 0.3,
    bloomThreshold: 1.15,
    bloomSmoothWidth: 0.12,
    smaaEnabled: false,
    contactShadowsEnabled: true,
    grainIntensity: 0.012,
  }),
});

export interface WheelContactShadowState {
  readonly opacity: number;
  readonly scaleX: number;
  readonly scaleZ: number;
  readonly liftM: number;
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
 * Computes wheel contact shadow opacity and footprint spread from live normal load
 * and wheel vertical lift above the road contact plane.
 */
export function computeWheelContactShadow(
  normalLoadN: number,
  wheelY: number,
  contactY: number,
  wheelRadiusM = 0.36,
  tireWidthM = 0.35,
): WheelContactShadowState {
  if (!Number.isFinite(normalLoadN) || normalLoadN <= 1e-3) {
    return { opacity: 0, scaleX: 0.56, scaleZ: tireWidthM * 1.45, liftM: Math.max(0, wheelY - contactY - wheelRadiusM) };
  }
  const loadRatio = Math.min(1, Math.max(0, normalLoadN / 1800));
  const loadFactor = Math.pow(loadRatio, 0.55);
  const rawLift = Number.isFinite(wheelY) && Number.isFinite(contactY)
    ? Math.max(0, wheelY - (contactY + wheelRadiusM))
    : 0;
  const liftFactor = Math.exp(-rawLift * 22);
  const opacity = 0.68 * loadFactor * liftFactor;
  const spread = 1 + Math.min(0.35, rawLift * 2.5);
  return {
    opacity: opacity < 1e-4 ? 0 : opacity,
    scaleX: 0.58 * spread,
    scaleZ: Math.max(0.24, tireWidthM * 1.45) * spread,
    liftM: rawLift,
  };
}

function buildStudioBackdropAndVignettePass(
  hdrColorNode: any,
  depthNode: any,
  grainIntensityValue: number,
  exposureValue: number,
  postBloom: boolean,
): any {
  const uvScreen = screenUV;

  // Background radial studio wash matching src/styles.css #viewport gradients in linear-sRGB.
  const gradT = smoothstep(0.0, 1.0, uvScreen.y);
  const topCol = vec3(0.0033, 0.0056, 0.0116); // #0b111a linear
  const midCol = vec3(0.0021, 0.0037, 0.0070); // #080d14 linear
  const botCol = vec3(0.0010, 0.0018, 0.0030); // #04070b linear
  const baseGrad = mix(topCol, mix(midCol, botCol, smoothstep(0.44, 1.0, gradT)), smoothstep(0.0, 0.44, gradT));

  const dMain = length(uvScreen.sub(vec2(0.54, 0.34)).div(vec2(0.49, 0.39)));
  const glowMain = vec3(0.050, 0.091, 0.162).mul(smoothstep(1.0, 0.0, dMain).mul(0.32));

  const dAccent = length(uvScreen.sub(vec2(0.82, 0.76)).div(vec2(0.35, 0.27)));
  const glowAccent = vec3(1.0, 0.136, 0.040).mul(smoothstep(1.0, 0.0, dAccent).mul(0.075));

  const dTeal = length(uvScreen.sub(vec2(0.18, 0.68)).div(vec2(0.31, 0.25)));
  const glowTeal = vec3(0.059, 0.694, 0.584).mul(smoothstep(1.0, 0.0, dTeal).mul(0.035));

  const studioBackdrop = baseGrad.add(glowMain).add(glowAccent).add(glowTeal);
  const isBackground = smoothstep(0.9992, 0.99995, depthNode);

  // Preserve translucent foreground overlays (xrayShell, smoke, sparks) while replacing flat clear color.
  const clearColorRef = vec3(12 / 255, 19 / 255, 29 / 255);
  const overlayOverBg = max(hdrColorNode.sub(clearColorRef), vec3(0.0));
  const bgComposited = studioBackdrop.add(overlayOverBg);
  const compositedHdr = mix(hdrColorNode, bgComposited, isBackground);
  if (!postBloom) {
    return compositedHdr;
  }

  // ACES Filmic tonemapping in working linear space.
  const exposureUniform = uniform(exposureValue);
  let tonemapped = toneMapping(ACESFilmicToneMapping, exposureUniform, compositedHdr);

  // Subtle top/bottom .scene-wash framing + warm floor accent + #viewport::before radial vignette.
  const topWash = smoothstep(0.17, 0.0, uvScreen.y).mul(0.55);
  const bottomWash = smoothstep(0.78, 1.0, uvScreen.y).mul(0.34);
  const framingDarken = float(1.0).sub(topWash.max(bottomWash));
  const bottomWarm = vec3(0.32, 0.06, 0.02).mul(
    smoothstep(1.0, 0.0, length(uvScreen.sub(vec2(0.5, 1.05)).div(vec2(0.39, 0.21)))).mul(0.055),
  );

  const vigDist = length(uvScreen.sub(vec2(0.5, 0.44)).div(vec2(0.77, 0.63)));
  const vignette = float(1.0).sub(smoothstep(0.38, 1.0, vigDist).mul(0.46));

  tonemapped = tonemapped.mul(framingDarken).mul(vignette).add(bottomWarm);

  // Convert linear working color to sRGB, then apply subtle micro-grain.
  const srgb = tonemapped.workingToColorSpace(SRGBColorSpace);
  const grainSeed = fract(sin(dot(screenCoordinate, vec2(12.9898, 78.233))).mul(43758.5453)).sub(0.5);
  const grained = srgb.rgb.add(grainSeed.mul(grainIntensityValue));

  return vec4(grained, float(1.0));
}

function finalizePostBloomNode(
  hdrNode: any,
  grainIntensityValue: number,
  exposureValue: number,
): any {
  const uvScreen = screenUV;
  const exposureUniform = uniform(exposureValue);
  let tonemapped = toneMapping(ACESFilmicToneMapping, exposureUniform, hdrNode);

  const topWash = smoothstep(0.17, 0.0, uvScreen.y).mul(0.55);
  const bottomWash = smoothstep(0.78, 1.0, uvScreen.y).mul(0.34);
  const framingDarken = float(1.0).sub(topWash.max(bottomWash));
  const bottomWarm = vec3(0.32, 0.06, 0.02).mul(
    smoothstep(1.0, 0.0, length(uvScreen.sub(vec2(0.5, 1.05)).div(vec2(0.39, 0.21)))).mul(0.055),
  );

  const vigDist = length(uvScreen.sub(vec2(0.5, 0.44)).div(vec2(0.77, 0.63)));
  const vignette = float(1.0).sub(smoothstep(0.38, 1.0, vigDist).mul(0.46));

  tonemapped = tonemapped.mul(framingDarken).mul(vignette).add(bottomWarm);

  const srgb = tonemapped.workingToColorSpace(SRGBColorSpace);
  const grainSeed = fract(sin(dot(screenCoordinate, vec2(12.9898, 78.233))).mul(43758.5453)).sub(0.5);
  const grained = srgb.rgb.add(grainSeed.mul(grainIntensityValue));

  return vec4(grained, float(1.0));
}

function createContactShadowRig(lifecycle: LifecycleTrackerLike | null) {
  const geometry = new PlaneGeometry(1, 1);
  geometry.rotateX(-Math.PI / 2);

  // 4 wheel contact patches (0..3) + 1 underbody ground-effect shadow (4) in 1 draw call.
  const instanceCount = 5;
  const alphaArray = new Float32Array(instanceCount);
  const alphaAttr = new InstancedBufferAttribute(alphaArray, 1);
  geometry.setAttribute('aShadowAlpha', alphaAttr);

  const centered = uv().sub(vec2(0.5, 0.5)).mul(2.0);
  const r2 = dot(centered, centered);
  const falloff = exp(r2.mul(-3.1)).mul(smoothstep(1.0, 0.22, r2));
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
  return Boolean(backend.trackTimestamp && (backend.disjoint || backend.gl?.getExtension?.('EXT_disjoint_timer_query_webgl2')));
}

/**
 * Builds the Three.js r180 WebGPU/WebGL2 PostProcessing pipeline (GTAO, HDR Mipmap Bloom,
 * 4-wheel Contact Shadows, SMAA, Tonemapping + Studio Wash/Vignette/Grain) and GPU timing helper.
 */
export function createPostProcessingPipeline(
  options: CreatePostProcessingOptions,
): PostProcessingHandle {
  const {
    renderer,
    lifecycle = null,
    exposure = 1.0,
    wheelRadiusM = 0.36,
    tireWidthF = 0.305,
    tireWidthR = 0.405,
  } = options;

  let currentScene = options.scene;
  let currentCamera = options.camera;
  let currentPreset: QualityPreset = options.preset ?? 'balanced';
  let currentWidth = options.width ?? 1280;
  let currentHeight = options.height ?? 720;
  let currentRawDpr = options.dpr ?? 1.0;
  let disposed = false;

  // GPU timing state
  let timerQuerySupported = detectTimerQuerySupport(renderer);
  let lastGpuFrameMs: number | null = null;
  let lastCpuSubmitMs = 0;
  let resolvingTimestamp = false;

  // Contact shadow rig
  const contactShadowRig = createContactShadowRig(lifecycle);
  let mountedParent: any = null;
  const dummyMat = new Matrix4();
  const dummyPos = new Vector3();
  const dummyQuat = new Quaternion();
  const dummyScale = new Vector3();
  const bodyQuat = new Quaternion();
  const yawForward = new Vector3();
  const yawQuat = new Quaternion();
  const upAxis = new Vector3(0, 1, 0);

  // Active post-processing pass objects
  interface BuiltPasses {
    postProcessing: any;
    scenePass: any;
    aoPass: any;
    bloomPass: any;
    smaaPass: any;
    gtaoEnabled: boolean;
    trackedTargets: any[];
    trackedMaterials: any[];
    trackedTextures: any[];
    trackedPasses: any[];
  }
  let activePasses: BuiltPasses | null = null;
  let lastBuiltGtaoEnabled: boolean | null = null;
  let currentMrtKey: 'mrt1' | 'mrt0' = QUALITY_PRESETS[currentPreset].gtaoEnabled ? 'mrt1' : 'mrt0';
  const knownSceneMaterials = new Set<any>();
  const wrappedMrtMaterials = new WeakSet<object>();

  function ensureMaterialMrtCacheKey(mat: any): void {
    if (!mat || typeof mat !== 'object') return;
    knownSceneMaterials.add(mat);
    if (wrappedMrtMaterials.has(mat)) return;
    wrappedMrtMaterials.add(mat);
    const origKeyFn = typeof mat.customProgramCacheKey === 'function' ? mat.customProgramCacheKey : null;
    mat.customProgramCacheKey = function patchedMrtCacheKey(this: any): string {
      const base = origKeyFn ? String(origKeyFn.call(this)) : '';
      return base ? `${base}|${currentMrtKey}` : currentMrtKey;
    };
  }

  function collectAndInvalidateSceneMaterials(scene: any, invalidate: boolean): void {
    const visitMat = (mat: any): void => {
      if (!mat || typeof mat !== 'object') return;
      ensureMaterialMrtCacheKey(mat);
      if (invalidate && 'needsUpdate' in mat) {
        mat.needsUpdate = true;
      }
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
    if (invalidate) {
      for (const mat of knownSceneMaterials) {
        if (mat && typeof mat === 'object' && 'needsUpdate' in mat) {
          mat.needsUpdate = true;
        }
      }
      renderer?._nodes?.nodeBuilderCache?.clear?.();
    }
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

  function disposeRenderTargetAndDepth(rt: any): void {
    if (!rt || typeof rt !== 'object') return;
    if (rt.depthTexture) {
      disposeOne(rt.depthTexture);
    }
    disposeOne(rt);
  }

  function disposeBuiltPasses(): void {
    if (!activePasses) return;
    const built = activePasses;
    activePasses = null;

    // Dispose SMAA RTTNode render target + quad material and internal targets/textures/materials
    if (built.smaaPass) {
      const smaaRtt = built.smaaPass.textureNode;
      if (smaaRtt?.isRTTNode) {
        disposeRenderTargetAndDepth(smaaRtt.renderTarget);
        disposeOne(smaaRtt._quadMesh?.material);
      }
      disposeRenderTargetAndDepth(built.smaaPass._renderTargetEdges);
      disposeRenderTargetAndDepth(built.smaaPass._renderTargetWeights);
      disposeRenderTargetAndDepth(built.smaaPass._renderTargetBlend);
      disposeOne(built.smaaPass._areaTexture);
      disposeOne(built.smaaPass._searchTexture);
      disposeOne(built.smaaPass._materialEdges);
      disposeOne(built.smaaPass._materialWeights);
      disposeOne(built.smaaPass._materialBlend);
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
        disposeOne(m);
      }
      disposeRenderTargetAndDepth(built.bloomPass._renderTargetBright);
      if (Array.isArray(built.bloomPass._renderTargetsHorizontal)) {
        for (const rt of built.bloomPass._renderTargetsHorizontal) {
          disposeRenderTargetAndDepth(rt);
        }
      }
      if (Array.isArray(built.bloomPass._renderTargetsVertical)) {
        for (const rt of built.bloomPass._renderTargetsVertical) {
          disposeRenderTargetAndDepth(rt);
        }
      }
    }

    // Dispose GTAONode noise texture, render target, and material
    if (built.aoPass) {
      disposeOne(built.aoPass._noiseNode?.value);
      disposeRenderTargetAndDepth(built.aoPass._aoRenderTarget);
      disposeOne(built.aoPass._material);
    }

    // Dispose scenePass render target (+ depthTexture) and PostProcessing quad material
    if (built.scenePass?.renderTarget) {
      disposeRenderTargetAndDepth(built.scenePass.renderTarget);
    }
    if (built.postProcessing?._quadMesh?.material) {
      disposeOne(built.postProcessing._quadMesh.material);
    }

    for (let i = built.trackedTargets.length - 1; i >= 0; i -= 1) {
      disposeRenderTargetAndDepth(built.trackedTargets[i]);
    }
    for (let i = built.trackedTextures.length - 1; i >= 0; i -= 1) {
      disposeOne(built.trackedTextures[i]);
    }
    for (let i = built.trackedMaterials.length - 1; i >= 0; i -= 1) {
      disposeOne(built.trackedMaterials[i]);
    }
    for (let i = built.trackedPasses.length - 1; i >= 0; i -= 1) {
      disposeOne(built.trackedPasses[i]);
    }
  }

  function trackPassResources(built: BuiltPasses): void {
    if (!lifecycle) return;
    for (const rt of built.trackedTargets) lifecycle.trackRenderTarget(rt, 'rt:post');
    for (const tex of built.trackedTextures) lifecycle.trackTexture(tex, 'tex:post');
    for (const mat of built.trackedMaterials) lifecycle.trackMaterial(mat, 'mat:post');
    for (const p of built.trackedPasses) lifecycle.trackGpuPass(p, 'pass:post');
  }

  function buildPasses(preset: QualityPreset, scene: any, camera: any): void {
    disposeBuiltPasses();
    if (!renderer || !scene || !camera) return;

    const config = QUALITY_PRESETS[preset];
    currentMrtKey = config.gtaoEnabled ? 'mrt1' : 'mrt0';
    const mrtChanged = lastBuiltGtaoEnabled !== null && lastBuiltGtaoEnabled !== config.gtaoEnabled;
    collectAndInvalidateSceneMaterials(scene, mrtChanged);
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

    const scenePass = pass(scene, camera);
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

      const isBg = smoothstep(0.9992, 0.99995, scenePassDepth);
      const aoFactor = mix(aoPass.getTextureNode().r, float(1.0), isBg);
      hdrColor = hdrColor.mul(aoFactor);
    }

    // Add studio radial wash behind geometry in HDR space before Bloom so bright edges don't halo awkwardly.
    hdrColor = buildStudioBackdropAndVignettePass(
      hdrColor,
      scenePassDepth,
      config.grainIntensity,
      exposure,
      false,
    );

    let bloomPass: any = null;
    if (config.bloomEnabled) {
      bloomPass = bloom(
        vec4(hdrColor, float(1.0)),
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

    let aaNode: any = vec4(hdrColor, float(1.0));
    let smaaPass: any = null;
    if (config.smaaEnabled && typeof Image !== 'undefined') {
      smaaPass = smaa(aaNode);
      trackedPasses.push(smaaPass);
      if (smaaPass._renderTargetEdges) trackedTargets.push(smaaPass._renderTargetEdges);
      if (smaaPass._renderTargetWeights) trackedTargets.push(smaaPass._renderTargetWeights);
      if (smaaPass._renderTargetBlend) trackedTargets.push(smaaPass._renderTargetBlend);
      if (smaaPass._areaTexture) trackedTextures.push(smaaPass._areaTexture);
      if (smaaPass._searchTexture) trackedTextures.push(smaaPass._searchTexture);
      if (smaaPass._materialEdges) trackedMaterials.push(smaaPass._materialEdges);
      if (smaaPass._materialWeights) trackedMaterials.push(smaaPass._materialWeights);
      if (smaaPass._materialBlend) trackedMaterials.push(smaaPass._materialBlend);
      if (smaaPass.textureNode?.isRTTNode) {
        if (smaaPass.textureNode.renderTarget) trackedTargets.push(smaaPass.textureNode.renderTarget);
        if (smaaPass.textureNode._quadMesh?.material) trackedMaterials.push(smaaPass.textureNode._quadMesh.material);
      }
      aaNode = smaaPass;
    }

    postProcessing.outputNode = finalizePostBloomNode(aaNode.rgb, config.grainIntensity, exposure);
    postProcessing.needsUpdate = true;

    activePasses = {
      postProcessing,
      scenePass,
      aoPass,
      bloomPass,
      smaaPass,
      gtaoEnabled: config.gtaoEnabled,
      trackedTargets,
      trackedMaterials,
      trackedTextures,
      trackedPasses,
    };
    trackPassResources(activePasses);
  }

  function applyRendererSize(width: number, height: number, dpr: number): void {
    const safeW = Math.max(1, Math.round(width));
    const safeH = Math.max(1, Math.round(height));
    const cappedDpr = capDevicePixelRatio(dpr, currentPreset);
    if (renderer) {
      if (typeof renderer.setPixelRatio === 'function') {
        renderer.setPixelRatio(cappedDpr);
      }
      if (typeof renderer.setSize === 'function') {
        renderer.setSize(safeW, safeH, false);
      }
    }
    if (activePasses?.scenePass && typeof activePasses.scenePass.setSize === 'function') {
      activePasses.scenePass.setSize(safeW, safeH);
    }
  }

  mountContactShadows(currentScene);
  if (renderer && currentScene && currentCamera) {
    buildPasses(currentPreset, currentScene, currentCamera);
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
      if (preset === currentPreset && activePasses) return;
      currentPreset = preset;
      contactShadowRig.mesh.visible = QUALITY_PRESETS[preset].contactShadowsEnabled;
      if (renderer && currentScene && currentCamera) {
        buildPasses(preset, currentScene, currentCamera);
        applyRendererSize(currentWidth, currentHeight, currentRawDpr);
      }
    },

    setSize(width: number, height: number, dpr: number): void {
      if (disposed) return;
      currentWidth = width;
      currentHeight = height;
      currentRawDpr = dpr;
      applyRendererSize(width, height, dpr);
    },

    updateContactShadows(core: Float64Array, view: ViewV3, _venue: Venue): void {
      if (disposed) return;
      const presetConfig = QUALITY_PRESETS[currentPreset];
      const showShadows = presetConfig.contactShadowsEnabled && view.showTires !== false;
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
      yawForward.set(1, 0, 0).applyQuaternion(bodyQuat);
      const yawRad = Math.atan2(-yawForward.z, yawForward.x);
      yawQuat.setFromAxisAngle(upAxis, yawRad);

      const cOff = CORE_FRAME_OFFSETS.contact_road;
      const wOff = CORE_FRAME_OFFSETS.wheel_pos;
      const nOff = CORE_FRAME_OFFSETS.normal_load;

      for (let i = 0; i < 4; i += 1) {
        const cx = core[cOff + i * 3] ?? 0;
        const cy = core[cOff + i * 3 + 1] ?? 0;
        const cz = core[cOff + i * 3 + 2] ?? 0;
        const wy = core[wOff + i * 3 + 1] ?? wheelRadiusM;
        const loadN = core[nOff + i] ?? 0;
        const tireWidth = i < 2 ? tireWidthF : tireWidthR;

        const state = computeWheelContactShadow(loadN, wy, cy, wheelRadiusM, tireWidth);
        contactShadowRig.alphaArray[i] = state.opacity;

        dummyPos.set(cx, cy + 0.004, cz);
        dummyQuat.copy(yawQuat);
        dummyScale.set(state.scaleX, 1, state.scaleZ);
        dummyMat.compose(dummyPos, dummyQuat, dummyScale);
        contactShadowRig.mesh.setMatrixAt(i, dummyMat);
      }

      // 5th instance: subtle underbody chassis shadow breathing with ride height
      const bOff = CORE_FRAME_OFFSETS.body_pos;
      const rhOff = CORE_FRAME_OFFSETS.ride_height_mm;
      const avgRh = 0.5 * ((core[rhOff] ?? 30) + (core[rhOff + 1] ?? 45));
      const closeness = Number.isFinite(avgRh)
        ? Math.min(1, Math.max(0, 1 - (avgRh - 18) / 70))
        : 0.5;
      const avgContactY = 0.25 * (
        (core[cOff + 1] ?? 0) +
        (core[cOff + 4] ?? 0) +
        (core[cOff + 7] ?? 0) +
        (core[cOff + 10] ?? 0)
      );
      contactShadowRig.alphaArray[4] = 0.34 + 0.22 * closeness;
      dummyPos.set(
        core[bOff] ?? 0,
        (Number.isFinite(avgContactY) ? avgContactY : 0) + 0.003,
        core[bOff + 2] ?? 0,
      );
      dummyQuat.copy(yawQuat);
      const bodySpread = 1.04 - 0.06 * closeness;
      dummyScale.set(4.8 * bodySpread, 1, 1.85 * bodySpread);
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
        mountContactShadows(scene);
        buildPasses(currentPreset, scene, camera);
        applyRendererSize(currentWidth, currentHeight, currentRawDpr);
      } else if (!activePasses) {
        mountContactShadows(scene);
        buildPasses(currentPreset, scene, camera);
        applyRendererSize(currentWidth, currentHeight, currentRawDpr);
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

      timerQuerySupported = detectTimerQuerySupport(renderer);
      if (
        timerQuerySupported &&
        !resolvingTimestamp &&
        typeof renderer.resolveTimestampsAsync === 'function'
      ) {
        resolvingTimestamp = true;
        Promise.resolve(renderer.resolveTimestampsAsync(TimestampQuery.RENDER))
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
          });
      }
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
      if (activePasses.bloomPass) {
        const nMips =
          typeof activePasses.bloomPass._nMips === 'number'
            ? activePasses.bloomPass._nMips
            : 5;
        passes += 2 + 2 * nMips; // high-pass + H/V separable blurs + composite
      }
      if (activePasses.smaaPass) {
        passes += 3; // edges + weights + blend
        if (activePasses.smaaPass.textureNode?.isRTTNode) {
          passes += 1;
        }
      }
      return passes;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      disposeBuiltPasses();
      knownSceneMaterials.clear();
      if (mountedParent && typeof mountedParent.remove === 'function') {
        mountedParent.remove(contactShadowRig.mesh);
      }
      mountedParent = null;
      disposeOne(contactShadowRig.geometry);
      disposeOne(contactShadowRig.material);
    },
  };
}
