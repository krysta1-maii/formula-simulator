import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  DataTexture,
  LinearFilter,
  LinearSRGBColorSpace,
  Mesh,
  MeshPhysicalNodeMaterial,
  NormalBlending,
  PerspectiveCamera,
  PlaneGeometry,
  RGBAFormat,
  RepeatWrapping,
  SRGBColorSpace,
  Scene,
  TangentSpaceNormalMap,
  TempNode,
  UnsignedByteType,
} from 'three/webgpu';
import { float, texture, uv, vec2, vec3 } from 'three/tsl';
import { CORE_FRAME_OFFSETS, CORE_FRAME_WORD_COUNT } from '@fs01/protocol';
import type { QualityPreset, SpecV3, ViewV3 } from '@fs01/protocol';
import { createLifecycleTracker } from '../src/lifecycle';
import { createPbrMaterialLibrary } from '../src/materials';
import {
  QUALITY_PRESETS,
  capDevicePixelRatio,
  computeWheelContactShadow,
  createPostProcessingPipeline,
} from '../src/postprocessing';
import type { DeformShaderHooks, ManifestNode, StudioEnvSampleHook, TextureName } from '../src/types';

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
    rubber: createMockTexture('rubber', true, [8, 2]),
    rubberBump: createMockTexture('rubberBump', false, [8, 2]),
    brakeRotor: createMockTexture('brakeRotor', true),
    tyreSidewall: createMockTexture('tyreSidewall', true),
    tyreSidewallSub: createMockTexture('tyreSidewallSub', true),
    decalAtlas: createMockTexture('decalAtlas', true),
    asphalt: createMockTexture('asphalt', true, [1.35, 1]),
    provingGround: createMockTexture('provingGround', true, [12, 12]),
    radiatorCore: createMockTexture('radiatorCore', true, [1, 1]),
    floor: createMockTexture('floor', true),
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

function createMockRenderer(opts: { trackTimestamp?: boolean; timerQuerySupported?: boolean } = {}) {
  let pixelRatio = 1;
  let width = 1280;
  let height = 720;
  return {
    toneMapping: 0,
    outputColorSpace: SRGBColorSpace,
    samples: 0,
    xr: { enabled: false },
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
    getColorBufferType: () => 1016,
    resolveTimestampsAsync: vi.fn(async () => 2.15),
  };
}

describe('R3-3 PBR Materials & PostProcessing', () => {
  it('verifies all 3 quality presets and DPR capping rules', () => {
    expect(Object.keys(QUALITY_PRESETS).sort()).toEqual(['balanced', 'performance', 'ultra']);

    // Ultra: full-res GTAO, Bloom, SMAA, DPR capped at 2
    expect(QUALITY_PRESETS.ultra.gtaoEnabled).toBe(true);
    expect(QUALITY_PRESETS.ultra.gtaoResolutionScale).toBe(1.0);
    expect(QUALITY_PRESETS.ultra.gtaoSamples).toBeGreaterThanOrEqual(12);
    expect(QUALITY_PRESETS.ultra.bloomEnabled).toBe(true);
    expect(QUALITY_PRESETS.ultra.bloomThreshold).toBeGreaterThan(1.0);
    expect(QUALITY_PRESETS.ultra.smaaEnabled).toBe(true);
    expect(capDevicePixelRatio(3.0, 'ultra')).toBe(2.0);
    expect(capDevicePixelRatio(1.25, 'ultra')).toBe(1.25);

    // Balanced: half-res GTAO, Bloom, SMAA, DPR capped at 1.5
    expect(QUALITY_PRESETS.balanced.gtaoEnabled).toBe(true);
    expect(QUALITY_PRESETS.balanced.gtaoResolutionScale).toBe(0.5);
    expect(QUALITY_PRESETS.balanced.bloomEnabled).toBe(true);
    expect(QUALITY_PRESETS.balanced.bloomThreshold).toBeGreaterThan(1.0);
    expect(QUALITY_PRESETS.balanced.smaaEnabled).toBe(true);
    expect(capDevicePixelRatio(2.5, 'balanced')).toBe(1.5);
    expect(capDevicePixelRatio(1.0, 'balanced')).toBe(1.0);

    // Performance: GTAO disabled, lightweight bloom, SMAA disabled, DPR locked at 1.0
    expect(QUALITY_PRESETS.performance.gtaoEnabled).toBe(false);
    expect(QUALITY_PRESETS.performance.smaaEnabled).toBe(false);
    expect(QUALITY_PRESETS.performance.contactShadowsEnabled).toBe(true);
    expect(capDevicePixelRatio(2.0, 'performance')).toBe(1.0);
    expect(capDevicePixelRatio(1.5, 'performance')).toBe(1.0);
  });

  it('maps carbonPbr (R=anisotropy, G=roughness, B=metallic) and OpenGL normal + clearcoat cleanly', () => {
    const textures = createMockTextures();
    const studioEnv = createMockStudioEnv();
    const lifecycle = createLifecycleTracker();
    const lib = createPbrMaterialLibrary({ textures, studioEnv, lifecycle });

    const carbon = lib.carbonAnisotropic;
    expect(carbon.isMeshPhysicalNodeMaterial).toBe(true);
    expect(carbon.useAnisotropy).toBe(true);
    expect(carbon.anisotropy).toBe(1.0);
    expect(carbon.roughness).toBe(1.0);
    expect(carbon.metalness).toBe(1.0);
    expect(carbon.clearcoat).toBeGreaterThan(0.3);
    expect(carbon.clearcoatRoughness).toBeGreaterThan(0);
    expect(carbon.normalMapType).toBe(TangentSpaceNormalMap);

    // Inspect TSL node graph references for carbonPbr R/G/B swizzles and carbonNormal
    expect(carbon.anisotropyNode).toBeTruthy();
    expect(carbon.roughnessNode?.components).toBe('y');
    expect(carbon.metalnessNode?.components).toBe('z');
    expect(carbon.roughnessNode?.node?.value).toBe(textures.carbonPbr);
    expect(carbon.metalnessNode?.node?.value).toBe(textures.carbonPbr);
    expect(JSON.stringify(carbon.anisotropyNode)).toContain('"components":"x"');
    expect(carbon.normalNode?.node?.value).toBe(textures.carbonNormal);

    // Verify §12.1 decal materials
    expect(lib.decalTextBlend.transparent).toBe(true);
    expect(lib.decalTextBlend.premultipliedAlpha).toBe(false);
    expect(lib.decalTextBlend.blending).toBe(NormalBlending);
    expect(lib.decalTextBlend.depthWrite).toBe(false);
    expect(lib.decalTextBlend.polygonOffset).toBe(true);
    expect(lib.decalTextBlend.polygonOffsetFactor).toBe(-1);
    expect(lib.decalTextBlend.polygonOffsetUnits).toBe(-1);

    expect(lib.decalLiveryOpaque.transparent).toBe(false);
    expect(lib.decalLiveryOpaque.depthWrite).toBe(true);
    expect(lib.decalLiveryOpaque.polygonOffset).toBe(true);
    expect(lib.decalLiveryOpaque.polygonOffsetFactor).toBe(-1);
    expect(lib.decalLiveryOpaque.polygonOffsetUnits).toBe(-1);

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
    expect(materialsSrc).not.toMatch(/\.envMap\s*=/);

    const textures = createMockTextures();
    const studioEnv = createMockStudioEnv();
    const lib = createPbrMaterialLibrary({ textures, studioEnv });

    const pbrMats = [
      lib.bodyPaint,
      lib.carbonAnisotropic,
      lib.carbonMatte,
      lib.titanium,
      lib.aluminum,
      lib.brakeRotor,
      lib.tireTread,
      lib.tireSidewall,
      lib.cockpitGlass,
      lib.decalTextBlend,
      lib.decalLiveryOpaque,
      lib.asphalt,
      lib.provingGround,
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

  it('computes contact shadow lift fade accurately and updates instanced contact shadows', () => {
    // Grounded wheel with normal load ~2000 N and 0 lift
    const grounded = computeWheelContactShadow(2000, 0.36, 0.0, 0.36, 0.305);
    expect(grounded.opacity).toBeGreaterThan(0.5);
    expect(grounded.liftM).toBe(0);

    // Partial lift (30 mm) fades opacity smoothly and spreads footprint
    const partialLift = computeWheelContactShadow(900, 0.39, 0.0, 0.36, 0.305);
    expect(partialLift.opacity).toBeGreaterThan(0);
    expect(partialLift.opacity).toBeLessThan(grounded.opacity);
    expect(partialLift.scaleX).toBeGreaterThan(grounded.scaleX);

    // Full wheel lift (normal_load === 0) drops opacity cleanly to 0
    const airborne = computeWheelContactShadow(0, 0.48, 0.0, 0.36, 0.305);
    expect(airborne.opacity).toBe(0);

    // Integration with PostProcessingHandle.updateContactShadows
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
    core[CORE_FRAME_OFFSETS.body_quat] = 1; // w=1 identity
    core[CORE_FRAME_OFFSETS.ride_height_mm] = 30;
    core[CORE_FRAME_OFFSETS.ride_height_mm + 1] = 45;

    // Wheel 0 grounded (2200 N), Wheel 1 lifted (0 N), Wheels 2/3 grounded (2400 N)
    const loads = [2200, 0, 2400, 2400];
    for (let i = 0; i < 4; i += 1) {
      core[CORE_FRAME_OFFSETS.normal_load + i] = loads[i]!;
      core[CORE_FRAME_OFFSETS.contact_road + i * 3] = i < 2 ? 1.8 : -1.8;
      core[CORE_FRAME_OFFSETS.contact_road + i * 3 + 1] = 0;
      core[CORE_FRAME_OFFSETS.contact_road + i * 3 + 2] = i % 2 === 0 ? -0.8 : 0.8;
      core[CORE_FRAME_OFFSETS.wheel_pos + i * 3 + 1] = i === 1 ? 0.45 : 0.36;
    }

    const testView: ViewV3 = {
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

    pp.updateContactShadows(core, { ...testView, showTires: true }, 'rig');
    const shadowMesh = scene.getObjectByName('fs01-tire-contact-shadows') as any;
    expect(shadowMesh).toBeTruthy();
    expect(shadowMesh.visible).toBe(true);
    const alphas = shadowMesh.geometry.getAttribute('aShadowAlpha').array as Float32Array;
    expect(alphas[0]).toBeGreaterThan(0.5);
    expect(alphas[1]).toBe(0); // Wheel 1 lifted -> 0
    expect(alphas[2]).toBeGreaterThan(0.5);
    expect(alphas[4]).toBeGreaterThan(0.3); // Underbody shadow

    // Hiding tires hides contact shadows cleanly
    pp.updateContactShadows(core, { ...testView, showTires: false }, 'rig');
    expect(shadowMesh.visible).toBe(false);

    pp.dispose();
    expect(lifecycle.getStats().leakCount).toBe(0);
  });

  it('reports GPU timestamp queries when supported and falls back to CPU submit timing', async () => {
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
    // Stub internal postProcessing.renderAsync in Node environment without GPU device
    await Promise.resolve(ppSw.render(scene, camera)).catch(() => {});
    const swStats = ppSw.getTimingStats();
    expect(swStats.timerQuerySupported).toBe(false);
    expect(swStats.gpuFrameMs).toBeNull();
    expect(swStats.cpuSubmitMs).toBeGreaterThanOrEqual(0);
    ppSw.dispose();

    // Hardware timer query supported context
    const hwRenderer = createMockRenderer({ trackTimestamp: true, timerQuerySupported: true });
    const ppHw = createPostProcessingPipeline({
      renderer: hwRenderer,
      scene,
      camera,
      preset: 'balanced',
    });
    expect(ppHw.getTimingStats().timerQuerySupported).toBe(true);
    ppHw.dispose();
  });

  it('invalidates scene material pipelines when toggling gtaoEnabled (MRT 2 <-> 1 targets)', () => {
    const scene = new Scene();
    const camera = new PerspectiveCamera(36, 16 / 9, 0.1, 100);
    const renderer = createMockRenderer();

    const geo = new PlaneGeometry(1, 1);
    const mat = new MeshPhysicalNodeMaterial({ color: 0xffffff });
    const origMat = new MeshPhysicalNodeMaterial({ color: 0xff0000 });
    const mesh = new Mesh(geo, mat);
    mesh.userData.originalMaterial = origMat;
    scene.add(mesh);

    const pp = createPostProcessingPipeline({
      renderer,
      scene,
      camera,
      preset: 'balanced',
    });

    const v0 = mat.version;
    const origV0 = origMat.version;
    expect(mat.customProgramCacheKey()).toContain('mrt1');

    // balanced -> ultra keeps gtaoEnabled=true (no unnecessary rebuild)
    pp.setQualityPreset('ultra');
    expect(mat.version).toBe(v0);
    expect(mat.customProgramCacheKey()).toContain('mrt1');

    // ultra -> performance flips gtaoEnabled true->false (2 MRT -> 1 color target)
    pp.setQualityPreset('performance');
    expect(mat.version).toBeGreaterThan(v0);
    expect(origMat.version).toBeGreaterThan(origV0);
    expect(mat.customProgramCacheKey()).toContain('mrt0');
    expect(origMat.customProgramCacheKey()).toContain('mrt0');

    // performance -> balanced flips gtaoEnabled false->true (1 color target -> 2 MRT)
    const v1 = mat.version;
    pp.setQualityPreset('balanced');
    expect(mat.version).toBeGreaterThan(v1);
    expect(mat.customProgramCacheKey()).toContain('mrt1');

    pp.dispose();
    geo.dispose();
    mat.dispose();
    origMat.dispose();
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

      // Switch presets mid-run and resize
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
