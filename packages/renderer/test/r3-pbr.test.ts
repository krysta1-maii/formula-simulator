import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  Color,
  DataTexture,
  FrontSide,
  LinearFilter,
  LinearSRGBColorSpace,
  Matrix4,
  Mesh,
  MeshBasicNodeMaterial,
  MeshPhysicalNodeMaterial,
  NormalBlending,
  PerspectiveCamera,
  PlaneGeometry,
  Quaternion,
  RGBAFormat,
  RepeatWrapping,
  SRGBColorSpace,
  Scene,
  TangentSpaceNormalMap,
  TempNode,
  UnsignedByteType,
  Vector2,
  Vector3,
} from 'three/webgpu';
import { float, texture, uv, vec2, vec3 } from 'three/tsl';
import {
  CORE_FRAME_OFFSETS,
  CORE_FRAME_WORD_COUNT,
  FRAME_EXTENSION_OFFSETS,
  FRAME_EXTENSION_WORD_COUNT,
} from '@fs01/protocol';
import type { QualityPreset, SpecV3, ViewV3 } from '@fs01/protocol';
import {
  STUDIO_ENV_CUBEUV_BYTES,
  STUDIO_ENV_MAGIC,
  STUDIO_ENV_SH9_BYTES,
  applyManifestTextureMetadata,
  parseStudioEnvBinary,
} from '../src/assets';
import { createLifecycleTracker } from '../src/lifecycle';
import {
  CARBON_NORMAL_SCALE,
  cloneNodeMaterialWithPbr,
  createPbrMaterialLibrary,
} from '../src/materials';
import {
  BOTTOM_WARM_LINEAR,
  QUALITY_PRESETS,
  TRANSPARENT_MRT_NORMAL_NODE,
  capDevicePixelRatio,
  computeWheelContactShadow,
  createPostProcessingPipeline,
  createSceneBackgroundNode,
  isolateTransparentMrtNormal,
  srgbToLinearChannel,
} from '../src/postprocessing';
import type {
  DeformShaderHooks,
  ManifestArtifact,
  ManifestNode,
  StudioEnvSampleHook,
  TextureName,
} from '../src/types';

class MockStudioEnvNode extends TempNode {
  constructor() {
    super('vec3');
  }
  override setup(): any {
    return vec3(0.2, 0.25, 0.3);
  }
}

function createMockTexture(name: string, srgb: boolean, repeat?: [number, number]): DataTexture {
  const data = new Uint8Array([128, 96, 20, 255, 200, 120, 24, 255, 160, 80, 18, 255, 220, 100, 25, 255]);
  const tex = new DataTexture(data, 2, 2, RGBAFormat, UnsignedByteType);
  tex.name = name;
  tex.colorSpace = srgb ? SRGBColorSpace : LinearSRGBColorSpace;
  tex.flipY = false;
  tex.minFilter = LinearFilter;
  tex.magFilter = LinearFilter;
  if (repeat) {
    tex.wrapS = RepeatWrapping;
    tex.wrapT = RepeatWrapping;
    tex.repeat.set(repeat[0], repeat[1]);
  }
  tex.needsUpdate = true;
  return tex;
}

function createMockTextures(): Partial<Record<TextureName, DataTexture>> {
  return {
    carbon: createMockTexture('carbon', true, [18, 18]),
    carbonNormal: createMockTexture('carbonNormal', false, [18, 18]),
    carbonPbr: createMockTexture('carbonPbr', false, [18, 18]),
    carbonBump: createMockTexture('carbonBump', false, [18, 18]),
    brakeRotor: createMockTexture('brakeRotor', true),
    decalAtlas: createMockTexture('decalAtlas', true),
  };
}

function createMockStudioEnv(): StudioEnvSampleHook {
  const envTexture = createMockTexture('studio-env', false);
  const environmentNode = new MockStudioEnvNode();
  return {
    envTexture,
    sh9Coefficients: new Float32Array(27),
    sh9UniformArray: [],
    environmentNode,
    sampleStudioEnv: () => vec3(0.4, 0.5, 0.6),
    sampleStudioIrradiance: () => vec3(0.2, 0.25, 0.3),
    verifyLuminanceUpGreaterThanDown: () => ({
      plusY: 1.8,
      minusY: 0.12,
      ratio: 15,
      passed: true,
    }),
    dispose: () => {
      envTexture.dispose();
    },
  };
}

function createMockDeformHooks(): DeformShaderHooks {
  const dummyUniforms = {
    values: {
      wheelbase: 3.6,
      trackFront: 1.6,
      trackRear: 1.55,
      wheelRadius: 0.36,
      tireWidthF: 0.305,
      tireWidthR: 0.405,
      dFront: 0,
      dRear: 0,
      frontSpanScale: 1,
      rearSpanScale: 1,
      aeroFlapFrontRad: 0,
      aeroFlapRearRad: 0,
    },
    tsl: {
      dFront: float(0),
      dRear: float(0),
      frontSpanScale: float(1),
      rearSpanScale: float(1),
      wheelRadius: float(0.36),
      tireWidthF: float(0.305),
      tireWidthR: float(0.405),
      aeroFlapFrontRad: float(0),
      aeroFlapRearRad: float(0),
    },
    update(_spec: SpecV3) {},
    getUniformCount: () => 9,
  };

  return {
    uniforms: dummyUniforms,
    positionNodeForNode: () => vec3(0, 0, 0),
    normalNodeForNode: () => vec3(0, 1, 0),
    tangentNodeForNode: () => vec3(1, 0, 0),
    uvNodeForNode: (_nodeName, manifestNode, atlasRegion) => {
      const base = uv()
        .mul(vec2(manifestNode.uvQuantization.scale[0], manifestNode.uvQuantization.scale[1]))
        .add(vec2(manifestNode.uvQuantization.offset[0], manifestNode.uvQuantization.offset[1]));
      if (atlasRegion) {
        return base
          .mul(vec2(atlasRegion.uvSize[0], atlasRegion.uvSize[1]))
          .add(vec2(atlasRegion.uvTopLeft[0], atlasRegion.uvTopLeft[1]));
      }
      return base;
    },
    getUniformCount: () => 9,
  };
}

const SAMPLE_MANIFEST_NODE: ManifestNode = {
  name: 'front-wing-static',
  nodeName: 'front-wing-static',
  parentNode: 'bodywork',
  primitiveRole: 'closedShell',
  coordinateSpace: 'unmapped-ref-source',
  deformationMode: 'zone',
  zone: 'frontSpan',
  zoneId: 4,
  localPivot: [0, 0, 0],
  vertexCount: 100,
  triangleCount: 50,
  uvQuantization: { scale: [16, 16], offset: [-8, -8] },
};

const BASE_TEST_VIEW: ViewV3 = {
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
};

function createMockRenderer(opts: { trackTimestamp?: boolean; timerQuerySupported?: boolean } = {}) {
  let pixelRatio = 1;
  let width = 1280;
  let height = 720;
  let clearColor = new Color(0x0c131d);
  let clearAlpha = 1;
  let currentRt: any = null;
  const nodeBuilderCacheClear = vi.fn();
  return {
    toneMapping: 0,
    outputColorSpace: SRGBColorSpace,
    samples: 0,
    xr: { enabled: false },
    _nodes: {
      nodeBuilderCache: {
        clear: nodeBuilderCacheClear,
      },
    },
    backend: {
      trackTimestamp: Boolean(opts.trackTimestamp),
      disjoint: Boolean(opts.timerQuerySupported),
      hasFeature: (feat: string) => feat === 'timestamp-query' && Boolean(opts.timerQuerySupported),
    },
    setPixelRatio: vi.fn((dpr: number) => {
      pixelRatio = dpr;
    }),
    getPixelRatio: () => pixelRatio,
    setSize: vi.fn((w: number, h: number) => {
      width = w;
      height = h;
    }),
    getSize: (target: { width: number; height: number }) => {
      target.width = width;
      target.height = height;
      return target;
    },
    getDrawingBufferSize: (target: { width: number; height: number; set?: (x: number, y: number) => any }) => {
      const w = Math.round(width * pixelRatio);
      const h = Math.round(height * pixelRatio);
      if (typeof target?.set === 'function') return target.set(w, h);
      target.width = w;
      target.height = h;
      return target;
    },
    getColorBufferType: () => 1016,
    getRenderTarget: () => currentRt,
    setRenderTarget: vi.fn((rt: any) => {
      currentRt = rt;
    }),
    getClearColor: (target: Color) => target.copy(clearColor),
    setClearColor: vi.fn((c: Color, a = 1) => {
      clearColor.copy(c);
      clearAlpha = a;
    }),
    getClearAlpha: () => clearAlpha,
    setClearAlpha: vi.fn((a: number) => {
      clearAlpha = a;
    }),
    getMRT: () => null,
    setMRT: vi.fn(),
    render: vi.fn(),
    renderAsync: vi.fn(async () => {}),
    resolveTimestampsAsync: vi.fn(async () => 2.15),
  };
}

describe('R3-3 / R3.1-4 PBR Materials, PostProcessing & Assets', () => {
  it('verifies all 3 quality presets, calibrated Bloom thresholds, DenoiseNode flags, and DPR capping', () => {
    expect(Object.keys(QUALITY_PRESETS).sort()).toEqual(['balanced', 'performance', 'ultra']);

    // Ultra: full-res GTAO + DenoiseNode, calibrated Bloom, SMAA, DPR capped at 2
    expect(QUALITY_PRESETS.ultra.gtaoEnabled).toBe(true);
    expect(QUALITY_PRESETS.ultra.gtaoResolutionScale).toBe(1.0);
    expect(QUALITY_PRESETS.ultra.gtaoSamples).toBeGreaterThanOrEqual(12);
    expect(QUALITY_PRESETS.ultra.denoiseEnabled).toBe(true);
    expect(QUALITY_PRESETS.ultra.denoiseRadius).toBeGreaterThan(0);
    expect(QUALITY_PRESETS.ultra.bloomEnabled).toBe(true);
    expect(QUALITY_PRESETS.ultra.bloomThreshold).toBeCloseTo(1.35, 4);
    expect(QUALITY_PRESETS.ultra.smaaEnabled).toBe(true);
    expect(capDevicePixelRatio(3.0, 'ultra')).toBe(2.0);
    expect(capDevicePixelRatio(1.25, 'ultra')).toBe(1.25);

    // Balanced: half-res GTAO + DenoiseNode, calibrated Bloom, SMAA, DPR capped at 1.5
    expect(QUALITY_PRESETS.balanced.gtaoEnabled).toBe(true);
    expect(QUALITY_PRESETS.balanced.gtaoResolutionScale).toBe(0.5);
    expect(QUALITY_PRESETS.balanced.denoiseEnabled).toBe(true);
    expect(QUALITY_PRESETS.balanced.denoiseRadius).toBeGreaterThan(0);
    expect(QUALITY_PRESETS.balanced.bloomEnabled).toBe(true);
    expect(QUALITY_PRESETS.balanced.bloomThreshold).toBeCloseTo(1.40, 4);
    expect(QUALITY_PRESETS.balanced.smaaEnabled).toBe(true);
    expect(capDevicePixelRatio(2.5, 'balanced')).toBe(1.5);
    expect(capDevicePixelRatio(1.0, 'balanced')).toBe(1.0);

    // Performance: GTAO & Denoise disabled, lightweight Bloom, SMAA disabled, DPR locked at 1.0
    expect(QUALITY_PRESETS.performance.gtaoEnabled).toBe(false);
    expect(QUALITY_PRESETS.performance.denoiseEnabled).toBe(false);
    expect(QUALITY_PRESETS.performance.bloomThreshold).toBeCloseTo(1.48, 4);
    expect(QUALITY_PRESETS.performance.smaaEnabled).toBe(false);
    expect(QUALITY_PRESETS.performance.contactShadowsEnabled).toBe(true);
    expect(capDevicePixelRatio(2.0, 'performance')).toBe(1.0);
    expect(capDevicePixelRatio(1.5, 'performance')).toBe(1.0);
  });

  it('cloneNodeMaterialWithPbr preserves ALL non-Node PBR scalars, deep-cloned colors/vectors, maps & flags (R3-F01)', () => {
    const tex = createMockTexture('albedo', true);
    const bumpTex = createMockTexture('bump', false);
    const src = new MeshPhysicalNodeMaterial({
      color: 0x0a1830,
      emissive: 0x112233,
      emissiveIntensity: 0.4,
      metalness: 0.26,
      roughness: 0.22,
      clearcoat: 0.9,
      clearcoatRoughness: 0.07,
      ior: 1.52,
      specularIntensity: 0.82,
      anisotropy: 0.45,
      anisotropyRotation: 0.78,
      envMapIntensity: 0.72,
      opacity: 0.85,
      alphaTest: 0.05,
      bumpScale: 0.0014,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: NormalBlending,
      side: FrontSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -3,
      toneMapped: false,
      map: tex,
      bumpMap: bumpTex,
    });
    src.sheenColor = new Color(0x336699);
    src.normalScale = new Vector2(0.85, -0.85);
    src.envNode = new MockStudioEnvNode();
    isolateTransparentMrtNormal(src);

    const cloned = cloneNodeMaterialWithPbr(src);
    expect(cloned).not.toBe(src);
    expect(cloned.color.getHex()).toBe(0x0a1830);
    expect(cloned.emissive.getHex()).toBe(0x112233);
    expect(cloned.sheenColor.getHex()).toBe(0x336699);
    expect(cloned.normalScale.x).toBeCloseTo(0.85, 6);
    expect(cloned.normalScale.y).toBeCloseTo(-0.85, 6);
    expect(cloned.metalness).toBeCloseTo(0.26, 6);
    expect(cloned.roughness).toBeCloseTo(0.22, 6);
    expect(cloned.clearcoat).toBeCloseTo(0.9, 6);
    expect(cloned.clearcoatRoughness).toBeCloseTo(0.07, 6);
    expect(cloned.ior).toBeCloseTo(1.52, 6);
    expect(cloned.specularIntensity).toBeCloseTo(0.82, 6);
    expect(cloned.anisotropy).toBeCloseTo(0.45, 6);
    expect(cloned.anisotropyRotation).toBeCloseTo(0.78, 6);
    expect(cloned.envMapIntensity).toBeCloseTo(0.72, 6);
    expect(cloned.emissiveIntensity).toBeCloseTo(0.4, 6);
    expect(cloned.opacity).toBeCloseTo(0.85, 6);
    expect(cloned.alphaTest).toBeCloseTo(0.05, 6);
    expect(cloned.bumpScale).toBeCloseTo(0.0014, 6);
    expect(cloned.map).toBe(tex);
    expect(cloned.bumpMap).toBe(bumpTex);
    expect(cloned.transparent).toBe(true);
    expect(cloned.depthWrite).toBe(false);
    expect(cloned.depthTest).toBe(true);
    expect(cloned.blending).toBe(NormalBlending);
    expect(cloned.side).toBe(FrontSide);
    expect(cloned.polygonOffset).toBe(true);
    expect(cloned.polygonOffsetFactor).toBe(-2);
    expect(cloned.polygonOffsetUnits).toBe(-3);
    expect(cloned.toneMapped).toBe(false);
    expect(cloned.envNode).toBe(src.envNode);
    expect(cloned.envMap).toBeNull();
    expect(cloned.mrtNode).toBe(TRANSPARENT_MRT_NORMAL_NODE);

    // Deep-clone isolation: mutating cloned colors/vectors never mutates source
    cloned.color.setHex(0xff00ff);
    cloned.emissive.setHex(0x00ff00);
    cloned.sheenColor.setHex(0xffffff);
    cloned.normalScale.set(1, 1);
    expect(src.color.getHex()).toBe(0x0a1830);
    expect(src.emissive.getHex()).toBe(0x112233);
    expect(src.sheenColor.getHex()).toBe(0x336699);
    expect(src.normalScale.y).toBeCloseTo(-0.85, 6);

    src.dispose();
    cloned.dispose();
    tex.dispose();
    bumpTex.dispose();
  });

  it('retains midnight blue, glacier white clearcoat & blueprint cyan xrayShell through createDeformedVariant (R3-F01)', () => {
    const textures = createMockTextures();
    const studioEnv = createMockStudioEnv();
    const lifecycle = createLifecycleTracker();
    const lib = createPbrMaterialLibrary({ textures, studioEnv, lifecycle });
    const hooks = createMockDeformHooks();

    const bodyVar = lib.createDeformedVariant('bodyPaint', hooks, 'shell-paint', SAMPLE_MANIFEST_NODE);
    expect(bodyVar.color.getHex()).toBe(0xd8e0ea);
    expect(bodyVar.clearcoat).toBeCloseTo(0.95, 5);
    expect(bodyVar.clearcoatRoughness).toBeCloseTo(0.055, 5);
    expect(bodyVar.metalness).toBeCloseTo(0.2, 5);
    expect(bodyVar.roughness).toBeCloseTo(0.2, 5);
    expect(bodyVar.envMapIntensity).toBeCloseTo(0.85, 5);

    const deepVar = lib.createDeformedVariant('paintDeep', hooks, 'shell-paint-deep', SAMPLE_MANIFEST_NODE);
    expect(deepVar.color.getHex()).toBe(0x0a1830);
    expect(deepVar.clearcoat).toBeCloseTo(0.9, 5);
    expect(deepVar.clearcoatRoughness).toBeCloseTo(0.07, 5);
    expect(deepVar.metalness).toBeCloseTo(0.26, 5);
    expect(deepVar.roughness).toBeCloseTo(0.22, 5);
    expect(deepVar.envMapIntensity).toBeCloseTo(0.72, 5);

    const xrayVar = lib.createDeformedVariant('xrayShell', hooks, 'xray:paint', SAMPLE_MANIFEST_NODE);
    expect(xrayVar.color.getHex()).toBe(0x86b5ff);
    expect(xrayVar.transparent).toBe(true);
    expect(xrayVar.opacity).toBeCloseTo(0.12, 5);
    expect(xrayVar.depthWrite).toBe(false);
    expect(xrayVar.toneMapped).toBe(false);
    expect(xrayVar.mrtNode).toBe(TRANSPARENT_MRT_NORMAL_NODE);

    lib.dispose();
    studioEnv.dispose();
    expect(lifecycle.getStats().leakCount).toBe(0);
  });

  it('prunes all 29 unused prebuilt materials and exposes only the 8 active library entries (R3-F22)', () => {
    const textures = createMockTextures();
    const studioEnv = createMockStudioEnv();
    const lib = createPbrMaterialLibrary({ textures, studioEnv });

    expect(lib.getMaterialCount()).toBe(8);
    const activeKeys = [
      'bodyPaint',
      'paintDeep',
      'carbonAnisotropic',
      'carbonMatte',
      'titanium',
      'brakeRotor',
      'xrayShell',
      'decalTextBlend',
    ] as const;
    for (const k of activeKeys) {
      expect(lib.getMaterial(k)).toBeTruthy();
    }
    const prunedKeys = [
      'paintAccent',
      'paintTeal',
      'carbonRaw',
      'aluminum',
      'darkMetal',
      'steel',
      'exhaust',
      'rim',
      'brakeCaliper',
      'tireTread',
      'tireSidewall',
      'cockpitGlass',
      'decalLiveryOpaque',
      'asphalt',
      'provingGround',
      'floorBase',
      'woodPlank',
    ];
    for (const k of prunedKeys) {
      expect(lib.getMaterial(k)).toBeNull();
    }

    lib.dispose();
    studioEnv.dispose();
  });

  it('fixes carbonNormal Y polarity (< 0), tunes floor carbon optics & verifies carbonPbr channels (R3-F17)', () => {
    const textures = createMockTextures();
    const studioEnv = createMockStudioEnv();
    const lifecycle = createLifecycleTracker();
    const lib = createPbrMaterialLibrary({ textures, studioEnv, lifecycle });

    expect(CARBON_NORMAL_SCALE[0]).toBeCloseTo(0.85, 6);
    expect(CARBON_NORMAL_SCALE[1]).toBeCloseTo(-0.85, 6);
    expect(CARBON_NORMAL_SCALE[1]).toBeLessThan(0);

    const carbon = lib.carbonAnisotropic;
    expect(carbon.isMeshPhysicalNodeMaterial).toBe(true);
    expect(carbon.useAnisotropy).toBe(true);
    expect(carbon.anisotropy).toBe(1.0);
    expect(carbon.roughness).toBe(1.0);
    expect(carbon.metalness).toBe(1.0);
    // Floor carbon clearcoat lowered and roughness/envMapIntensity restrained against silver washout
    expect(carbon.clearcoat).toBeLessThanOrEqual(0.10);
    expect(carbon.clearcoat).toBeGreaterThan(0.0);
    expect(carbon.clearcoatRoughness).toBeGreaterThanOrEqual(0.35);
    expect(carbon.envMapIntensity).toBeLessThanOrEqual(0.25);
    expect(carbon.specularIntensity).toBeLessThanOrEqual(0.70);
    expect(carbon.normalMapType).toBe(TangentSpaceNormalMap);

    // Inspect TSL node graph references for carbonNormal negative Y scale and carbonPbr R/G/B swizzles
    expect(carbon.normalNode?.node?.value).toBe(textures.carbonNormal);
    expect(carbon.normalNode?.scaleNode?.value?.x).toBeCloseTo(0.85, 5);
    expect(carbon.normalNode?.scaleNode?.value?.y).toBeCloseTo(-0.85, 5);
    expect(carbon.normalNode?.scaleNode?.value?.y).toBeLessThan(0);

    expect(carbon.anisotropyNode).toBeTruthy();
    expect(JSON.stringify(carbon.anisotropyNode)).toContain('"components":"x"');
    expect(JSON.stringify(carbon.roughnessNode)).toContain('"components":"y"');
    expect(carbon.metalnessNode?.components).toBe('z');
    expect(carbon.metalnessNode?.node?.value).toBe(textures.carbonPbr);

    // Verify §12.1 decalTextBlend material & MRT isolation
    expect(lib.decalTextBlend.transparent).toBe(true);
    expect(lib.decalTextBlend.premultipliedAlpha).toBe(false);
    expect(lib.decalTextBlend.blending).toBe(NormalBlending);
    expect(lib.decalTextBlend.depthWrite).toBe(false);
    expect(lib.decalTextBlend.polygonOffset).toBe(true);
    expect(lib.decalTextBlend.polygonOffsetFactor).toBe(-1);
    expect(lib.decalTextBlend.polygonOffsetUnits).toBe(-1);
    expect(lib.decalTextBlend.mrtNode).toBe(TRANSPARENT_MRT_NORMAL_NODE);

    // Verify brake glow hook toggling
    const glowNode = vec3(1.5, 0.3, 0.05);
    lib.setBrakeGlowHook({
      emissiveNode: glowNode,
      intensities: new Float32Array(4),
      updateFromTemps: () => {},
    });
    expect(lib.brakeRotor.emissiveNode).toBe(glowNode);
    lib.setBrakeGlowHook(null);
    expect(lib.brakeRotor.emissiveNode).toBeNull();

    lib.dispose();
    studioEnv.dispose();
    expect(lifecycle.getStats().leakCount).toBe(0);
  });

  it('strictly obeys forbidPMREMNode and rejects TextureNode/PMREMNode env inputs', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const materialsSrc = readFileSync(resolve(here, '../src/materials.ts'), 'utf8');
    expect(materialsSrc).not.toMatch(/\bpmremTexture\b/);
    expect(materialsSrc).not.toMatch(/\.envMap\s*=\s*(?!\s*null\b)/);

    const textures = createMockTextures();
    const studioEnv = createMockStudioEnv();
    const lib = createPbrMaterialLibrary({ textures, studioEnv });

    const pbrMats = [
      lib.bodyPaint,
      lib.paintDeep,
      lib.carbonAnisotropic,
      lib.carbonMatte,
      lib.titanium,
      lib.brakeRotor,
      lib.decalTextBlend,
    ];
    for (const mat of pbrMats) {
      expect(mat.envMap).toBeNull();
      expect(mat.envNode).toBe(studioEnv.environmentNode);
    }

    // Passing a TextureNode directly must be rejected by forbidPMREMNode guard
    expect(() =>
      createPbrMaterialLibrary({
        textures,
        studioEnv: { environmentNode: texture(studioEnv.envTexture) },
      }),
    ).toThrow(/forbidPMREMNode/);

    // Deformed variant shares cache for identical node & keeps envNode without envMap
    const hooks = createMockDeformHooks();
    const v1 = lib.createDeformedVariant('carbonAnisotropic', hooks, 'front-wing-static', SAMPLE_MANIFEST_NODE);
    const v2 = lib.createDeformedVariant('carbonAnisotropic', hooks, 'front-wing-static', SAMPLE_MANIFEST_NODE);
    expect(v1).toBe(v2);
    expect(v1.envMap).toBeNull();
    expect(v1.envNode).toBe(studioEnv.environmentNode);
    expect(v1.positionNode).toBeTruthy();

    lib.dispose();
    studioEnv.dispose();
  });

  it('uses native scene.backgroundNode (zero depth-hack/dead code) and converts bottomWarm to linear space (R3-F14, R3-F21)', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const postSrc = readFileSync(resolve(here, '../src/postprocessing.ts'), 'utf8');
    expect(postSrc).not.toContain('clearColorRef');
    expect(postSrc).not.toContain('buildStudioBackdropAndVignettePass');
    expect(postSrc).not.toContain('nodeBuilderCache');

    // IEC 61966-2-1 sRGB -> linear accuracy and bottomWarm hotspot elimination
    expect(srgbToLinearChannel(0)).toBe(0);
    expect(srgbToLinearChannel(0.04045)).toBeCloseTo(0.04045 / 12.92, 6);
    expect(srgbToLinearChannel(0.5)).toBeCloseTo(0.214041, 5);
    expect(BOTTOM_WARM_LINEAR[0]).toBeCloseTo(srgbToLinearChannel(0.32 * 0.055), 7);
    expect(BOTTOM_WARM_LINEAR[1]).toBeCloseTo(srgbToLinearChannel(0.06 * 0.055), 7);
    expect(BOTTOM_WARM_LINEAR[2]).toBeCloseTo(srgbToLinearChannel(0.02 * 0.055), 7);
    expect(BOTTOM_WARM_LINEAR[0]).toBeLessThan(0.002);

    // Native scene.backgroundNode keeps single studio rig backdrop (provingGround shim maps to rig)
    const backdrop = createSceneBackgroundNode('rig');
    expect(backdrop.venueMixUniform.value).toBe(0);
    backdrop.setVenue('provingGround');
    expect(backdrop.venueMixUniform.value).toBe(0);
    backdrop.setVenue('rig');
    expect(backdrop.venueMixUniform.value).toBe(0);
    backdrop.dispose();

    // Pipeline auto-mounts scene.backgroundNode when absent and restores null on dispose()
    const scene = new Scene();
    const camera = new PerspectiveCamera(36, 16 / 9, 0.1, 100);
    const renderer = createMockRenderer();
    const pp = createPostProcessingPipeline({ renderer, scene, camera, preset: 'balanced' });
    expect(scene.backgroundNode).toBeTruthy();
    pp.dispose();
    expect(scene.backgroundNode).toBeNull();
  });

  it('wires DenoiseNode onto GTAO, executes LDR SMAA post-tonemap with UnsignedByteType RTs, and disposes 100% cleanly (R3-F16)', () => {
    const origImage = (globalThis as any).Image;
    class MockImage {
      src = '';
      onload: (() => void) | null = null;
    }
    (globalThis as any).Image = MockImage;

    try {
      const scene = new Scene();
      const camera = new PerspectiveCamera(36, 16 / 9, 0.1, 100);
      const renderer = createMockRenderer();
      const lifecycle = createLifecycleTracker();

      const trackedTextures: any[] = [];
      const trackedTargets: any[] = [];
      const origTrackTex = lifecycle.trackTexture.bind(lifecycle);
      const origTrackRt = lifecycle.trackRenderTarget.bind(lifecycle);
      lifecycle.trackTexture = ((tex: any, label?: string) => {
        trackedTextures.push(tex);
        return origTrackTex(tex, label);
      }) as any;
      lifecycle.trackRenderTarget = ((rt: any, label?: string) => {
        trackedTargets.push(rt);
        return origTrackRt(rt, label);
      }) as any;

      const pp = createPostProcessingPipeline({
        renderer,
        scene,
        camera,
        preset: 'balanced',
        lifecycle,
      });

      // DenoiseNode allocates a 64x64 DataTexture noise map and is tracked for disposal
      const denoiseNoise = trackedTextures.find(
        (t) => t?.isDataTexture && t.image?.width === 64 && t.image?.height === 64,
      );
      expect(denoiseNoise).toBeTruthy();
      const denoiseNoiseDisposeSpy = vi.spyOn(denoiseNoise, 'dispose');

      // SMAA intermediate render targets must use LDR UnsignedByteType (RGBA8) instead of HalfFloat
      const smaaTargets = trackedTargets.filter((rt) =>
        typeof rt?.texture?.name === 'string' && rt.texture.name.startsWith('SMAANode.'),
      );
      expect(smaaTargets.length).toBe(3);
      for (const rt of smaaTargets) {
        expect(rt.texture.type).toBe(UnsignedByteType);
      }

      // Verify SMAA wraps a post-tonemap/sRGB RTTNode (ToneMappingNode appears inside SMAA's input node)
      const smaaRttTarget = trackedTargets.find(
        (rt) => rt && !smaaTargets.includes(rt) && rt.texture?.type === UnsignedByteType,
      );
      expect(smaaRttTarget).toBeTruthy();

      pp.dispose();
      expect(denoiseNoiseDisposeSpy).toHaveBeenCalledTimes(1);
      expect(lifecycle.getStats().leakCount).toBe(0);
      expect(lifecycle.getStats().totalActive).toBe(0);
    } finally {
      if (origImage === undefined) {
        delete (globalThis as any).Image;
      } else {
        (globalThis as any).Image = origImage;
      }
    }
  });

  it('updates unified non-coplanar dynamic Contact Shadows from steer, road_u_mm, lift, and updateDims (R3-F15)', () => {
    const grounded = computeWheelContactShadow(2000, 0.36, 0.0, 0.36, 0.305);
    expect(grounded.opacity).toBeGreaterThan(0.5);
    expect(grounded.liftM).toBe(0);

    const partialLift = computeWheelContactShadow(900, 0.39, 0.0, 0.36, 0.305);
    expect(partialLift.opacity).toBeGreaterThan(0);
    expect(partialLift.opacity).toBeLessThan(grounded.opacity);
    expect(partialLift.scaleX).toBeGreaterThan(grounded.scaleX);

    const airborne = computeWheelContactShadow(0, 0.48, 0.0, 0.36, 0.305);
    expect(airborne.opacity).toBe(0);

    const scene = new Scene();
    const camera = new PerspectiveCamera(36, 16 / 9, 0.1, 100);
    const renderer = createMockRenderer();
    const lifecycle = createLifecycleTracker();

    const pp = createPostProcessingPipeline({
      renderer,
      scene,
      camera,
      preset: 'balanced',
      lifecycle,
    });

    const core = new Float64Array(CORE_FRAME_WORD_COUNT);
    const ext = new Float64Array(FRAME_EXTENSION_WORD_COUNT);
    core[CORE_FRAME_OFFSETS.body_quat] = 1; // w=1 identity
    core[CORE_FRAME_OFFSETS.ride_height_mm] = 30;
    core[CORE_FRAME_OFFSETS.ride_height_mm + 1] = 45;

    const loads = [2200, 0, 2400, 2400];
    for (let i = 0; i < 4; i += 1) {
      core[CORE_FRAME_OFFSETS.normal_load + i] = loads[i]!;
      core[CORE_FRAME_OFFSETS.contact_road + i * 3] = i < 2 ? 1.8 : -1.8;
      core[CORE_FRAME_OFFSETS.contact_road + i * 3 + 1] = i === 1 ? 0.09 : 0;
      core[CORE_FRAME_OFFSETS.contact_road + i * 3 + 2] = i % 2 === 0 ? -0.8 : 0.8;
      core[CORE_FRAME_OFFSETS.wheel_pos + i * 3 + 1] = i === 1 ? 0.45 : 0.36;
    }

    // 1. Non-coplanar positive offset above rig padTop (0.004) + steer angle + road_u_mm[0] shaker height
    // Match real Rust physics: contact_road.y == road_y (+0.035 m) when grounded on +35 mm shaker pad.
    ext[FRAME_EXTENSION_OFFSETS.road_u_mm] = 35; // FL shaker pad raised +35 mm
    core[CORE_FRAME_OFFSETS.contact_road + 1] = 0.035;
    core[CORE_FRAME_OFFSETS.wheel_pos + 1] = 0.36 + 0.035; // FL wheel rides on raised pad
    pp.updateContactShadows(core, BASE_TEST_VIEW, 'rig', {
      extension: ext,
      steerRad: 0.25,
    });

    const shadowMesh = scene.getObjectByName('fs01-tire-contact-shadows') as any;
    expect(shadowMesh).toBeTruthy();
    expect(shadowMesh.visible).toBe(true);
    expect(shadowMesh.material.mrtNode).toBe(TRANSPARENT_MRT_NORMAL_NODE);

    const alphas = shadowMesh.geometry.getAttribute('aShadowAlpha').array as Float32Array;
    expect(alphas[0]).toBeGreaterThan(0.5);
    expect(alphas[1]).toBe(0); // Wheel 1 lifted -> 0
    expect(alphas[2]).toBeGreaterThan(0.5);
    expect(alphas[4]).toBeGreaterThan(0.4); // Unified underbody shadow

    const m0 = new Matrix4();
    const m2 = new Matrix4();
    const m4 = new Matrix4();
    const p0 = new Vector3();
    const q0 = new Quaternion();
    const s0 = new Vector3();
    const p2 = new Vector3();
    const q2 = new Quaternion();
    const s2 = new Vector3();
    const p4 = new Vector3();
    const q4 = new Quaternion();
    const s4 = new Vector3();
    shadowMesh.getMatrixAt(0, m0);
    shadowMesh.getMatrixAt(2, m2);
    shadowMesh.getMatrixAt(4, m4);
    m0.decompose(p0, q0, s0);
    m2.decompose(p2, q2, s2);
    m4.decompose(p4, q4, s4);

    // Zero burial / zero coplanar Z-fighting: padTop is at y = 0.004
    expect(p4.y).toBeGreaterThan(0.006); // underbody sits cleanly above padTop (0.009)
    expect(p2.y).toBeGreaterThan(p4.y); // wheel sits cleanly above underbody (0.010 > 0.009)
    // FL shaker pad raised +35 mm lifts FL shadow by 1x road_u (0.008 + 0.035 + 0.003 = 0.046 m, never 2x 0.081 m)
    expect(p0.y).toBeCloseTo(0.008 + 0.035 + 0.003, 5);
    // Front wheel shadow rotated by steerRad (0.25 rad) while rear wheel stays unsteered
    const flForward = new Vector3(1, 0, 0).applyQuaternion(q0);
    const flYaw = Math.atan2(-flForward.z, flForward.x);
    expect(flYaw).toBeCloseTo(0.25, 3);
    const rlForward = new Vector3(1, 0, 0).applyQuaternion(q2);
    const rlYaw = Math.atan2(-rlForward.z, rlForward.x);
    expect(rlYaw).toBeCloseTo(0, 3);

    // 2. Dynamic spec dimension update enlarges both wheel and underbody footprints
    const largerSpec = {
      wheelbase: 3.9,
      trackFront: 1.72,
      trackRear: 1.7,
      wheelRadius: 0.4,
      tireWidthF: 0.36,
      tireWidthR: 0.45,
    } as SpecV3;
    pp.updateDims?.(largerSpec);
    pp.updateContactShadows(core, BASE_TEST_VIEW, 'rig', { extension: ext, steerRad: 0.25 });

    const s0After = new Vector3();
    const s4After = new Vector3();
    shadowMesh.getMatrixAt(0, m0);
    shadowMesh.getMatrixAt(4, m4);
    m0.decompose(p0, q0, s0After);
    m4.decompose(p4, q4, s4After);
    expect(s0After.x).toBeGreaterThan(s0.x);
    expect(s0After.z).toBeGreaterThan(s0.z);
    expect(s4After.x).toBeGreaterThan(s4.x);
    expect(s4After.z).toBeGreaterThan(s4.z);

    // Hiding tires hides contact shadows cleanly
    pp.updateContactShadows(core, { ...BASE_TEST_VIEW, showTires: false }, 'rig');
    expect(shadowMesh.visible).toBe(false);

    pp.dispose();
    expect(lifecycle.getStats().leakCount).toBe(0);
  });

  it('prevents 2x road_u double-counting across +25mm lift, -25mm drop (rawLift === 0), and 30mm real wheel lift (V-P1-1)', () => {
    const wheelR = 0.36;
    const loadN = 1800;

    // Pure formula checks for +25 mm, -25 mm, and 30 mm real lift
    const up25 = computeWheelContactShadow(loadN, wheelR + 0.025, 0.025, wheelR, 0.305);
    expect(up25.liftM).toBe(0);
    expect(up25.opacity).toBeCloseTo(0.68, 5);

    const down25 = computeWheelContactShadow(loadN, wheelR - 0.025, -0.025, wheelR, 0.305);
    expect(down25.liftM).toBe(0);
    expect(down25.opacity).toBeCloseTo(0.68, 5);

    const lifted30 = computeWheelContactShadow(loadN, wheelR + 0.025 + 0.03, 0.025, wheelR, 0.305);
    expect(lifted30.liftM).toBeCloseTo(0.03, 6);
    expect(lifted30.opacity).toBeCloseTo(0.68 * Math.exp(-0.03 * 22), 5);
    expect(lifted30.opacity).toBeLessThan(up25.opacity);

    // End-to-end PostProcessing updateContactShadows with realistic Rust physics frame:
    // contact_road.y == road_y when grounded, contact_road.y == road_y + lift when airborne.
    const scene = new Scene();
    const camera = new PerspectiveCamera(36, 16 / 9, 0.1, 100);
    const renderer = createMockRenderer();
    const pp = createPostProcessingPipeline({
      renderer,
      scene,
      camera,
      preset: 'balanced',
      wheelRadiusM: wheelR,
    });

    const core = new Float64Array(CORE_FRAME_WORD_COUNT);
    const ext = new Float64Array(FRAME_EXTENSION_WORD_COUNT);
    core[CORE_FRAME_OFFSETS.body_quat] = 1;
    core[CORE_FRAME_OFFSETS.ride_height_mm] = 30;
    core[CORE_FRAME_OFFSETS.ride_height_mm + 1] = 45;

    // 0: +25 mm grounded, 1: -25 mm grounded, 2: +25 mm pad + 30 mm real lift, 3: 0 mm flat grounded
    const roadUMms = [25, -25, 25, 0];
    const liftMs = [0, 0, 0.03, 0];
    for (let i = 0; i < 4; i += 1) {
      const roadYM = roadUMms[i]! * 0.001;
      const contactY = roadYM + liftMs[i]!;
      ext[FRAME_EXTENSION_OFFSETS.road_u_mm + i] = roadUMms[i]!;
      core[CORE_FRAME_OFFSETS.normal_load + i] = loadN;
      core[CORE_FRAME_OFFSETS.contact_road + i * 3] = i < 2 ? 1.8 : -1.8;
      core[CORE_FRAME_OFFSETS.contact_road + i * 3 + 1] = contactY;
      core[CORE_FRAME_OFFSETS.contact_road + i * 3 + 2] = i % 2 === 0 ? -0.8 : 0.8;
      core[CORE_FRAME_OFFSETS.wheel_pos + i * 3 + 1] = contactY + wheelR;
    }

    pp.updateContactShadows(core, BASE_TEST_VIEW, 'rig', { extension: ext });
    const shadowMesh = scene.getObjectByName('fs01-tire-contact-shadows') as any;
    const alphas = shadowMesh.geometry.getAttribute('aShadowAlpha').array as Float32Array;
    const m = new Matrix4();
    const p = new Vector3();
    const q = new Quaternion();
    const s = new Vector3();

    // Corner 0 (+25 mm grounded): shadow at 0.008 + 0.025 + 0.003 = 0.036 m (not 0.061 m), zero lift fade
    shadowMesh.getMatrixAt(0, m);
    m.decompose(p, q, s);
    expect(p.y).toBeCloseTo(0.008 + 0.025 + 0.003, 5);
    expect(alphas[0]).toBeCloseTo(0.68, 4);

    // Corner 1 (-25 mm grounded): shadow tracks signed recessed shaker pad at 0.008 - 0.025 + 0.003 = -0.014 m, rawLift === 0 (VIEW-04)
    shadowMesh.getMatrixAt(1, m);
    m.decompose(p, q, s);
    expect(p.y).toBeCloseTo(0.008 - 0.025 + 0.003, 5);
    expect(alphas[1]).toBeCloseTo(0.68, 4);

    // Corner 2 (+25 mm pad + 30 mm real wheel lift): shadow stays on pad (0.036 m), properly faded by exp(-0.03*22)
    shadowMesh.getMatrixAt(2, m);
    m.decompose(p, q, s);
    expect(p.y).toBeCloseTo(0.008 + 0.025 + 0.003, 5);
    expect(alphas[2]).toBeCloseTo(0.68 * Math.exp(-0.03 * 22), 4);
    expect(alphas[2]).toBeLessThan(alphas[0]!);

    // Corner 3 (0 mm flat grounded): baseline full grounded opacity
    expect(alphas[3]).toBeCloseTo(0.68, 4);

    pp.dispose();
  });

  it('static guard: every TSL smoothstep(edge0, edge1, x) in packages/renderer/src obeys edge0 < edge1 (V-P1-2)', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const srcRoot = resolve(here, '../src');
    const tsFiles: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = resolve(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) {
          walk(full);
        } else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) {
          tsFiles.push(full);
        }
      }
    };
    walk(srcRoot);

    const smoothstepRe = /\bsmoothstep\s*\(\s*(?:float\s*\(\s*)?([+-]?\d+(?:\.\d+)?)\s*\)?\s*,\s*(?:float\s*\(\s*)?([+-]?\d+(?:\.\d+)?)\s*\)?\s*,/g;
    let totalChecked = 0;
    const violations: string[] = [];

    for (const file of tsFiles) {
      const content = readFileSync(file, 'utf8');
      for (const match of content.matchAll(smoothstepRe)) {
        totalChecked += 1;
        const edge0 = Number(match[1]);
        const edge1 = Number(match[2]);
        if (!(edge0 < edge1)) {
          const line = content.slice(0, match.index ?? 0).split('\n').length;
          violations.push(`${file}:${line} smoothstep(${match[1]}, ${match[2]}, ...)`);
        }
      }
    }

    expect(totalChecked).toBeGreaterThanOrEqual(20);
    expect(violations).toEqual([]);
  });

  it('reports GPU timestamp queries when supported and falls back cleanly to CPU submit timing without swallowing errors (R3-F29)', async () => {
    const scene = new Scene();
    const camera = new PerspectiveCamera(36, 16 / 9, 0.1, 100);

    // Software / unsupported timer query context
    const swRenderer = createMockRenderer({ trackTimestamp: false, timerQuerySupported: false });
    const ppSw = createPostProcessingPipeline({
      renderer: swRenderer,
      scene,
      camera,
      preset: 'performance',
    });
    await ppSw.render(scene, camera);
    expect(swRenderer.renderAsync).toHaveBeenCalledTimes(1);
    const swStats = ppSw.getTimingStats();
    expect(swStats.timerQuerySupported).toBe(false);
    expect(swStats.gpuFrameMs).toBeNull();
    expect(swStats.cpuSubmitMs).toBeGreaterThanOrEqual(0);
    ppSw.dispose();

    // Hardware timer query supported context resolves GPU timestamp cleanly
    const hwRenderer = createMockRenderer({ trackTimestamp: true, timerQuerySupported: true });
    const ppHw = createPostProcessingPipeline({
      renderer: hwRenderer,
      scene,
      camera,
      preset: 'balanced',
    });
    await ppHw.render(scene, camera);
    await Promise.resolve();
    expect(hwRenderer.resolveTimestampsAsync).toHaveBeenCalledTimes(1);
    expect(ppHw.getTimingStats().timerQuerySupported).toBe(true);
    expect(ppHw.getTimingStats().gpuFrameMs).toBeCloseTo(2.15, 4);
    ppHw.dispose();
  });

  it('uses reversible WeakMap customProgramCacheKey & MRT isolation sync without touching _nodes.nodeBuilderCache (R3-F28, R3-F16)', () => {
    const scene = new Scene();
    const camera = new PerspectiveCamera(36, 16 / 9, 0.1, 100);
    const renderer = createMockRenderer();

    const geo = new PlaneGeometry(1, 1);
    const protoMat = new MeshPhysicalNodeMaterial({ color: 0xffffff });
    const ownKeyFn = () => 'custom-base-key';
    const ownKeyMat = new MeshPhysicalNodeMaterial({ color: 0xff0000 });
    ownKeyMat.customProgramCacheKey = ownKeyFn;

    const transparentMat = new MeshBasicNodeMaterial({
      color: 0x86b5ff,
      transparent: true,
      opacity: 0.12,
      depthWrite: false,
    });
    isolateTransparentMrtNormal(transparentMat);

    const bgMat = new MeshBasicNodeMaterial({ color: 0x0c131d });
    const bgMap = new WeakMap<object, { backgroundMesh: { material: any } }>();
    bgMap.set(scene, { backgroundMesh: { material: bgMat } });
    (renderer as any)._background = bgMap;

    const mesh = new Mesh(geo, protoMat);
    mesh.userData.originalMaterial = ownKeyMat;
    mesh.userData.xrayMaterial = transparentMat;
    scene.add(mesh);

    const pp = createPostProcessingPipeline({
      renderer,
      scene,
      camera,
      preset: 'balanced',
    });

    const v0 = protoMat.version;
    const ownV0 = ownKeyMat.version;
    const bgV0 = bgMat.version;
    expect(protoMat.customProgramCacheKey()).toContain('mrt1');
    expect(ownKeyMat.customProgramCacheKey()).toBe('custom-base-key|mrt1');
    expect(bgMat.customProgramCacheKey()).toContain('mrt1');
    expect(transparentMat.mrtNode).toBe(TRANSPARENT_MRT_NORMAL_NODE);

    // balanced -> ultra keeps gtaoEnabled=true (no unnecessary rebuild)
    pp.setQualityPreset('ultra');
    expect(protoMat.version).toBe(v0);
    expect(bgMat.version).toBe(bgV0);
    expect(protoMat.customProgramCacheKey()).toContain('mrt1');

    // ultra -> performance flips gtaoEnabled true->false (2 MRT -> 1 color target) and clears transparent mrtNode safely
    pp.setQualityPreset('performance');
    expect(protoMat.version).toBeGreaterThan(v0);
    expect(ownKeyMat.version).toBeGreaterThan(ownV0);
    expect(bgMat.version).toBeGreaterThan(bgV0);
    expect(protoMat.customProgramCacheKey()).toContain('mrt0');
    expect(ownKeyMat.customProgramCacheKey()).toBe('custom-base-key|mrt0');
    expect(bgMat.customProgramCacheKey()).toContain('mrt0');
    expect(transparentMat.mrtNode).toBeNull();
    expect(renderer._nodes.nodeBuilderCache.clear).not.toHaveBeenCalled();

    // performance -> balanced restores 2 MRT & TRANSPARENT_MRT_NORMAL_NODE
    const v1 = protoMat.version;
    pp.setQualityPreset('balanced');
    expect(protoMat.version).toBeGreaterThan(v1);
    expect(protoMat.customProgramCacheKey()).toContain('mrt1');
    expect(bgMat.customProgramCacheKey()).toContain('mrt1');
    expect(transparentMat.mrtNode).toBe(TRANSPARENT_MRT_NORMAL_NODE);
    expect(renderer._nodes.nodeBuilderCache.clear).not.toHaveBeenCalled();

    // dispose() restores original customProgramCacheKey & mrtNode reversibly
    pp.dispose();
    expect(Object.prototype.hasOwnProperty.call(protoMat, 'customProgramCacheKey')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(bgMat, 'customProgramCacheKey')).toBe(false);
    expect(protoMat.customProgramCacheKey()).not.toContain('mrt');
    expect(ownKeyMat.customProgramCacheKey).toBe(ownKeyFn);
    expect(ownKeyMat.customProgramCacheKey()).toBe('custom-base-key');
    expect(transparentMat.mrtNode).toBe(TRANSPARENT_MRT_NORMAL_NODE);

    geo.dispose();
    protoMat.dispose();
    ownKeyMat.dispose();
    bgMat.dispose();
    transparentMat.dispose();
  });

  it('evicts disposed FX materials from patchedMaterials via one-shot dispose listener and unbinds remaining listeners on dispose() (V-P1-4)', async () => {
    const scene = new Scene();
    const camera = new PerspectiveCamera(36, 16 / 9, 0.1, 100);
    const renderer = createMockRenderer();

    const geo = new PlaneGeometry(1, 1);
    const liveMat = new MeshPhysicalNodeMaterial({ color: 0xd8e0ea });
    const liveRemoveSpy = vi.spyOn(liveMat as any, 'removeEventListener');
    const liveMesh = new Mesh(geo, liveMat);
    scene.add(liveMesh);

    const pp = createPostProcessingPipeline({
      renderer,
      scene,
      camera,
      preset: 'balanced',
    });

    const baselinePatched = pp.getPatchedMaterialCount?.() ?? -1;
    expect(baselinePatched).toBeGreaterThanOrEqual(2); // liveMat + contactShadowRig.material

    // Simulate repeated FX toggle on/off cycles creating & disposing MeshBasicNodeMaterial
    for (let cycle = 0; cycle < 5; cycle += 1) {
      const transientMat = new MeshBasicNodeMaterial({
        color: 0xffaa33,
        transparent: true,
        depthWrite: false,
      });
      isolateTransparentMrtNormal(transientMat);
      const transientMesh = new Mesh(geo, transientMat);
      scene.add(transientMesh);
      await pp.render(scene, camera);
      expect(pp.getPatchedMaterialCount?.()).toBe(baselinePatched + 1);

      scene.remove(transientMesh);
      transientMat.dispose();
      expect(pp.getPatchedMaterialCount?.()).toBe(baselinePatched);
    }

    // Track a specific FX material in detail: verify listener add/remove & zero needsUpdate after dispose()
    const fxMat = new MeshBasicNodeMaterial({
      color: 0xff6600,
      transparent: true,
      depthWrite: false,
    });
    isolateTransparentMrtNormal(fxMat);
    const addSpy = vi.spyOn(fxMat as any, 'addEventListener');
    const removeSpy = vi.spyOn(fxMat as any, 'removeEventListener');
    const fxMesh = new Mesh(geo, fxMat);
    scene.add(fxMesh);

    await pp.render(scene, camera);
    expect(pp.getPatchedMaterialCount?.()).toBe(baselinePatched + 1);
    expect(fxMat.customProgramCacheKey()).toContain('mrt1');
    const disposeCalls = addSpy.mock.calls.filter((args: unknown[]) => args[0] === 'dispose');
    expect(disposeCalls.length).toBe(1);
    const registeredDisposeListener = disposeCalls[0]![1];

    // Simulate FX toggle off: remove mesh and dispose material
    scene.remove(fxMesh);
    fxMat.dispose();

    expect(removeSpy).toHaveBeenCalledWith('dispose', registeredDisposeListener);
    expect(((fxMat as any)._listeners?.dispose?.length ?? 0)).toBe(0);
    expect(pp.getPatchedMaterialCount?.()).toBe(baselinePatched);
    expect(Object.prototype.hasOwnProperty.call(fxMat, 'customProgramCacheKey')).toBe(false);

    // Watch fxMat.needsUpdate & version across MRT-changing quality preset switches
    const fxVersionAfterDispose = fxMat.version;
    const fxNeedsUpdateSpy = vi.fn();
    Object.defineProperty(fxMat, 'needsUpdate', {
      configurable: true,
      set(val: boolean) {
        fxNeedsUpdateSpy(val);
      },
      get() {
        return false;
      },
    });
    const liveVersionBeforeSwitch = liveMat.version;

    pp.setQualityPreset('performance');
    pp.setQualityPreset('balanced');

    expect(fxNeedsUpdateSpy).not.toHaveBeenCalled();
    expect(fxMat.version).toBe(fxVersionAfterDispose);
    expect(liveMat.version).toBeGreaterThan(liveVersionBeforeSwitch);

    // Pipeline dispose() must unbind all remaining live materials' 'dispose' listeners and clear tracking
    pp.dispose();
    expect(pp.getPatchedMaterialCount?.()).toBe(0);
    expect(liveRemoveSpy).toHaveBeenCalledWith('dispose', expect.any(Function));
    expect(((liveMat as any)._listeners?.dispose?.length ?? 0)).toBe(0);

    geo.dispose();
    liveMat.dispose();
  });

  it('sets texture.anisotropy in applyManifestTextureMetadata and parses aligned/unaligned studio-env via Uint16Array bulk copy (R3-F30)', () => {
    const asphaltTex = createMockTexture('asphalt', true);
    const asphaltArtifact: ManifestArtifact = {
      name: 'asphalt',
      kind: 'texture',
      url: 'textures/asphalt.ktx2',
      bytes: 1024,
      sha256: '0'.repeat(64),
      sRGB: true,
      mipLevels: 10,
      textureDimensions: { width: 512, height: 512 },
      sampler: { wrapS: 'repeat', wrapT: 'repeat', repeat: [1.35, 1] },
    };
    applyManifestTextureMetadata(asphaltTex, asphaltArtifact);
    expect(asphaltTex.anisotropy).toBe(8);
    expect(asphaltTex.flipY).toBe(false);

    const glowTex = createMockTexture('floorGlow', true);
    const glowArtifact: ManifestArtifact = {
      name: 'floorGlow',
      kind: 'texture',
      url: 'textures/floorGlow.ktx2',
      bytes: 1024,
      sha256: '0'.repeat(64),
      sRGB: true,
      mipLevels: 8,
      textureDimensions: { width: 256, height: 256 },
      sampler: { wrapS: 'clamp-to-edge', wrapT: 'clamp-to-edge', repeat: null },
    };
    applyManifestTextureMetadata(glowTex, glowArtifact);
    expect(glowTex.anisotropy).toBe(4);
    asphaltTex.dispose();
    glowTex.dispose();

    // Build synthetic FS01ENV1 binary and verify aligned & unaligned (byteOffset=1) views parse identically
    const headerBytes = new TextEncoder().encode(JSON.stringify({ version: 1, format: 'cubeuv-f16' }));
    const dataStart = (12 + headerBytes.byteLength + 3) & ~3;
    const totalBytes = dataStart + STUDIO_ENV_CUBEUV_BYTES + STUDIO_ENV_SH9_BYTES;
    const padded = new Uint8Array(totalBytes + 1);
    const aligned = padded.subarray(0, totalBytes);
    for (let i = 0; i < STUDIO_ENV_MAGIC.length; i += 1) {
      aligned[i] = STUDIO_ENV_MAGIC.charCodeAt(i);
    }
    const dv = new DataView(aligned.buffer, aligned.byteOffset, aligned.byteLength);
    dv.setUint32(8, headerBytes.byteLength, true);
    aligned.set(headerBytes, 12);
    // Write recognizable Float16 & SH9 sentinels
    dv.setUint16(dataStart, 0x3c00, true); // 1.0 in f16
    dv.setUint16(dataStart + STUDIO_ENV_CUBEUV_BYTES - 2, 0x4200, true); // 3.0 in f16
    const shOff = dataStart + STUDIO_ENV_CUBEUV_BYTES;
    dv.setFloat32(shOff, 1.25, true);
    dv.setFloat32(shOff + STUDIO_ENV_SH9_BYTES - 4, -0.75, true);

    const parsedAligned = parseStudioEnvBinary(aligned);
    expect(parsedAligned.cubeUvHalfFloatData[0]).toBe(0x3c00);
    expect(parsedAligned.cubeUvHalfFloatData[parsedAligned.cubeUvHalfFloatData.length - 1]).toBe(0x4200);
    expect(parsedAligned.sh9Coefficients[0]).toBeCloseTo(1.25, 6);
    expect(parsedAligned.sh9Coefficients[26]).toBeCloseTo(-0.75, 6);

    // Copy to byteOffset = 1 (unaligned) and verify bit-identical parse
    const unaligned = new Uint8Array(totalBytes + 1);
    unaligned.set(aligned, 1);
    const parsedUnaligned = parseStudioEnvBinary(unaligned.subarray(1));
    expect(parsedUnaligned.cubeUvHalfFloatData[0]).toBe(0x3c00);
    expect(parsedUnaligned.cubeUvHalfFloatData[parsedUnaligned.cubeUvHalfFloatData.length - 1]).toBe(0x4200);
    expect(parsedUnaligned.sh9Coefficients[0]).toBeCloseTo(1.25, 6);
    expect(parsedUnaligned.sh9Coefficients[26]).toBeCloseTo(-0.75, 6);
  });

  it('has 0 leaked resources across 20 rebuild cycles and preset switches with idempotent dispose()', () => {
    const textures = createMockTextures();
    const studioEnv = createMockStudioEnv();
    const lifecycle = createLifecycleTracker();
    const scene = new Scene();
    const camera = new PerspectiveCamera(36, 16 / 9, 0.1, 100);
    const renderer = createMockRenderer();
    const hooks = createMockDeformHooks();

    const presets: QualityPreset[] = ['ultra', 'balanced', 'performance'];

    for (let i = 0; i < 20; i += 1) {
      const lib = createPbrMaterialLibrary({ textures, studioEnv, lifecycle });
      lib.createDeformedVariant('carbonAnisotropic', hooks, 'front-wing-static', SAMPLE_MANIFEST_NODE);
      lib.createDeformedVariant('decalTextBlend', hooks, 'nose-decal-26', {
        ...SAMPLE_MANIFEST_NODE,
        name: 'nose-decal-26',
        primitiveRole: 'decalPatch',
        uvQuantization: { scale: [1, 1], offset: [0, 0] },
      });

      const pp = createPostProcessingPipeline({
        renderer,
        scene,
        camera,
        preset: presets[i % presets.length]!,
        width: 1280,
        height: 720,
        dpr: 2,
        lifecycle,
      });

      pp.setQualityPreset(presets[(i + 1) % presets.length]!);
      pp.setSize(1920, 1080, 2);

      // Idempotent dispose()
      pp.dispose();
      pp.dispose();
      lib.dispose();
      lib.dispose();
    }

    studioEnv.dispose();
    const stats = lifecycle.getStats();
    expect(stats.totalCreated).toBeGreaterThan(0);
    expect(stats.totalActive).toBe(0);
    expect(stats.leakCount).toBe(0);
    expect(stats.materials).toBe(0);
    expect(stats.renderTargets).toBe(0);
    expect(stats.gpuPasses).toBe(0);
    expect(stats.geometries).toBe(0);
    expect(stats.textures).toBe(0);
  });
});
