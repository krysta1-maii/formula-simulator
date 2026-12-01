import {
  Color,
  FrontSide,
  MeshBasicNodeMaterial,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  NormalBlending,
  TangentSpaceNormalMap,
} from 'three/webgpu';
import {
  clamp,
  normalMap,
  texture,
  uniform,
  uv,
  vec2,
  vec4,
} from 'three/tsl';
import type {
  BrakeGlowHook,
  DeformShaderHooks,
  LifecycleTrackerLike,
  ManifestAtlasRegion,
  ManifestNode,
  PbrMaterialLibrary,
  StudioEnvSampleHook,
  TextureName,
} from './types';

export interface CreatePbrMaterialLibraryOptions {
  readonly textures: Partial<Readonly<Record<TextureName, any>>>;
  readonly studioEnv: Pick<StudioEnvSampleHook, 'environmentNode'>;
  readonly lifecycle?: LifecycleTrackerLike | null;
}

export interface ExtendedPbrMaterialLibrary extends PbrMaterialLibrary {
  readonly paintAccent: any;
  readonly paintDeep: any;
  readonly paintTeal: any;
  readonly carbonRaw: any;
  readonly darkMetal: any;
  readonly steel: any;
  readonly exhaust: any;
  readonly rim: any;
  readonly rimLip: any;
  readonly nutLeft: any;
  readonly nutRight: any;
  readonly brakeCaliper: any;
  readonly helmet: any;
  readonly visor: any;
  readonly radiatorCore: any;
  readonly tyreBand: any;
  readonly tyreBandLight: any;
  readonly woodPlank: any;
  readonly rigMetal: any;
  readonly rigTop: any;
  readonly padEdge: any;
  readonly padSide: any;
  readonly floorBase: any;
  getMaterial(key: string): any;
  getMaterialCount(): number;
}

const DIAGONAL_TWILL_DIR = vec2(Math.SQRT1_2, Math.SQRT1_2);

function assertNonPmremEnvNode(envNode: unknown): void {
  if (!envNode || typeof envNode !== 'object') {
    throw new Error('PbrMaterialLibrary requires a custom TSL studioEnv.environmentNode (forbidPMREMNode).');
  }
  const candidate = envNode as { isTextureNode?: boolean; isMaterialReferenceNode?: boolean; constructor?: { name?: string } };
  if (candidate.isTextureNode || candidate.isMaterialReferenceNode) {
    throw new Error('forbidPMREMNode violation: envNode must not be a TextureNode or MaterialReferenceNode.');
  }
  if (candidate.constructor?.name === 'PMREMNode') {
    throw new Error('forbidPMREMNode violation: PMREMNode is forbidden for studio-env.');
  }
}

function getTextureRepeat(tex: any, fallbackX = 1, fallbackY = 1): [number, number] {
  const rx = typeof tex?.repeat?.x === 'number' && Number.isFinite(tex.repeat.x) ? tex.repeat.x : fallbackX;
  const ry = typeof tex?.repeat?.y === 'number' && Number.isFinite(tex.repeat.y) ? tex.repeat.y : fallbackY;
  return [rx, ry];
}

function sampleWithRepeat(tex: any, uvNode: any, fallbackRx = 1, fallbackRy = 1): any {
  const [rx, ry] = getTextureRepeat(tex, fallbackRx, fallbackRy);
  const scaledUv = rx !== 1 || ry !== 1 ? uvNode.mul(vec2(rx, ry)) : uvNode;
  return texture(tex, scaledUv);
}

function applyCarbonPbrNodes(
  mat: MeshPhysicalNodeMaterial,
  textures: Partial<Readonly<Record<TextureName, any>>>,
  baseUvNode: any,
  tintHex: number,
  clearcoat: number,
  clearcoatRoughness: number,
  envMapIntensity: number,
): void {
  const carbonTex = textures.carbon;
  const carbonNormalTex = textures.carbonNormal;
  const carbonPbrTex = textures.carbonPbr;
  const [rx, ry] = getTextureRepeat(carbonTex ?? carbonPbrTex ?? carbonNormalTex, 18, 18);
  const carbonUv = rx !== 1 || ry !== 1 ? baseUvNode.mul(vec2(rx, ry)) : baseUvNode;

  const tintUniform = uniform(new Color(tintHex));
  if (carbonTex) {
    const albedo = texture(carbonTex, carbonUv);
    mat.colorNode = vec4(tintUniform.mul(albedo.rgb), 1.0);
  } else {
    mat.color = new Color(tintHex);
  }

  if (carbonNormalTex) {
    mat.normalMapType = TangentSpaceNormalMap;
    mat.normalNode = normalMap(texture(carbonNormalTex, carbonUv), vec2(0.85, 0.85));
  } else if (textures.carbonBump) {
    mat.bumpMap = textures.carbonBump;
    mat.bumpScale = 0.0012;
  }

  if (carbonPbrTex) {
    // R = anisotropy [0.55..0.95], G = roughness [0.24..0.51], B = metallic [0.06..0.10] (absolute space)
    const pbr = texture(carbonPbrTex, carbonUv);
    mat.anisotropy = 1.0;
    mat.anisotropyNode = DIAGONAL_TWILL_DIR.mul(pbr.r);
    mat.roughness = 1.0;
    mat.roughnessNode = pbr.g;
    mat.metalness = 1.0;
    mat.metalnessNode = pbr.b;
  } else {
    mat.anisotropy = 0.72;
    mat.anisotropyRotation = Math.PI * 0.25;
    mat.roughness = 0.34;
    mat.metalness = 0.08;
  }

  mat.clearcoat = clearcoat;
  mat.clearcoatRoughness = clearcoatRoughness;
  mat.envMapIntensity = envMapIntensity;
}

/**
 * Creates the R3-3 PBR material library using Three.js r180 NodeMaterials and
 * the custom TSL studio-env node (strictly avoiding PMREMNode / envMap).
 */
export function createPbrMaterialLibrary(
  options: CreatePbrMaterialLibraryOptions,
): ExtendedPbrMaterialLibrary {
  const { textures, studioEnv, lifecycle = null } = options;
  assertNonPmremEnvNode(studioEnv?.environmentNode);
  const envNode = studioEnv.environmentNode;

  const createdMaterials = new Set<any>();
  const variantCache = new WeakMap<DeformShaderHooks, Map<string, any>>();
  const brakeRotorVariants = new Set<MeshStandardNodeMaterial>();
  let activeBrakeGlowHook: BrakeGlowHook | null = null;
  let disposed = false;

  const track = <T extends { dispose?: () => void }>(mat: T, label: string): T => {
    createdMaterials.add(mat);
    if (lifecycle) {
      lifecycle.trackMaterial(mat, label);
    }
    return mat;
  };

  // --- Bodywork & Livery Clearcoat Paints ---
  const bodyPaint = track(
    new MeshPhysicalNodeMaterial({
      color: 0xd8e0ea,
      metalness: 0.2,
      roughness: 0.2,
      clearcoat: 0.95,
      clearcoatRoughness: 0.055,
      envMapIntensity: 0.85,
    }),
    'mat:bodyPaint',
  );
  bodyPaint.envNode = envNode;

  const paintAccent = track(
    new MeshPhysicalNodeMaterial({
      color: 0xd91c14,
      metalness: 0.14,
      roughness: 0.2,
      clearcoat: 0.95,
      clearcoatRoughness: 0.06,
      envMapIntensity: 0.76,
    }),
    'mat:paintAccent',
  );
  paintAccent.envNode = envNode;

  const paintDeep = track(
    new MeshPhysicalNodeMaterial({
      color: 0x0a1830,
      metalness: 0.26,
      roughness: 0.22,
      clearcoat: 0.9,
      clearcoatRoughness: 0.07,
      envMapIntensity: 0.72,
    }),
    'mat:paintDeep',
  );
  paintDeep.envNode = envNode;

  const paintTeal = track(
    new MeshPhysicalNodeMaterial({
      color: 0x0ec4b2,
      metalness: 0.24,
      roughness: 0.2,
      clearcoat: 0.92,
      clearcoatRoughness: 0.06,
      envMapIntensity: 0.78,
    }),
    'mat:paintTeal',
  );
  paintTeal.envNode = envNode;

  // --- Anisotropic Clearcoat Carbon Fiber ---
  const carbonAnisotropic = track(new MeshPhysicalNodeMaterial(), 'mat:carbonAnisotropic');
  applyCarbonPbrNodes(carbonAnisotropic, textures, uv(), 0x161b23, 0.52, 0.16, 0.65);
  carbonAnisotropic.envNode = envNode;

  const carbonMatte = track(
    new MeshStandardNodeMaterial({
      color: 0x11151c,
      metalness: 0.08,
      roughness: 0.64,
      envMapIntensity: 0.32,
      ...(textures.carbonBump ? { bumpMap: textures.carbonBump, bumpScale: 0.0008 } : {}),
    }),
    'mat:carbonMatte',
  );
  carbonMatte.envNode = envNode;

  const carbonRaw = track(
    new MeshStandardNodeMaterial({
      color: 0x11151c,
      metalness: 0.08,
      roughness: 0.56,
      envMapIntensity: 0.36,
      ...(textures.carbon ? { map: textures.carbon } : {}),
      ...(textures.carbonBump ? { bumpMap: textures.carbonBump, bumpScale: 0.001 } : {}),
    }),
    'mat:carbonRaw',
  );
  carbonRaw.envNode = envNode;

  // --- Motorsport Metals ---
  const titanium = track(
    new MeshStandardNodeMaterial({
      color: 0xb4beca,
      metalness: 0.96,
      roughness: 0.2,
      envMapIntensity: 0.88,
    }),
    'mat:titanium',
  );
  titanium.envNode = envNode;

  const aluminum = track(
    new MeshStandardNodeMaterial({
      color: 0x8f9aa8,
      metalness: 0.92,
      roughness: 0.24,
      envMapIntensity: 0.8,
    }),
    'mat:aluminum',
  );
  aluminum.envNode = envNode;

  const darkMetal = track(
    new MeshStandardNodeMaterial({
      color: 0x262c36,
      metalness: 0.86,
      roughness: 0.28,
      envMapIntensity: 0.62,
    }),
    'mat:darkMetal',
  );
  darkMetal.envNode = envNode;

  const steel = track(
    new MeshStandardNodeMaterial({
      color: 0x606b7a,
      metalness: 0.92,
      roughness: 0.24,
      envMapIntensity: 0.68,
    }),
    'mat:steel',
  );
  steel.envNode = envNode;

  const exhaust = track(
    new MeshStandardNodeMaterial({
      color: 0x756456,
      metalness: 0.94,
      roughness: 0.24,
      envMapIntensity: 0.98,
    }),
    'mat:exhaust',
  );
  exhaust.envNode = envNode;

  const rim = track(
    new MeshStandardNodeMaterial({
      color: 0x2f3644,
      metalness: 0.92,
      roughness: 0.22,
      envMapIntensity: 1.12,
    }),
    'mat:rim',
  );
  rim.envNode = envNode;

  const rimLip = track(
    new MeshStandardNodeMaterial({
      color: 0x9aa4b2,
      metalness: 0.95,
      roughness: 0.18,
      envMapIntensity: 1.15,
    }),
    'mat:rimLip',
  );
  rimLip.envNode = envNode;

  const nutLeft = track(
    new MeshStandardNodeMaterial({
      color: 0xd92626,
      metalness: 0.84,
      roughness: 0.22,
      envMapIntensity: 0.95,
    }),
    'mat:nutLeft',
  );
  nutLeft.envNode = envNode;

  const nutRight = track(
    new MeshStandardNodeMaterial({
      color: 0x1d6ee0,
      metalness: 0.84,
      roughness: 0.22,
      envMapIntensity: 0.95,
    }),
    'mat:nutRight',
  );
  nutRight.envNode = envNode;

  // --- Brake Rotor & Caliper ---
  const brakeRotor = track(
    new MeshStandardNodeMaterial({
      color: 0x625d58,
      metalness: 0.78,
      roughness: 0.36,
      envMapIntensity: 0.58,
      ...(textures.brakeRotor ? { map: textures.brakeRotor } : {}),
    }),
    'mat:brakeRotor',
  );
  brakeRotor.envNode = envNode;

  const brakeCaliper = track(
    new MeshPhysicalNodeMaterial({
      color: 0xd41c14,
      metalness: 0.52,
      roughness: 0.24,
      clearcoat: 0.68,
      clearcoatRoughness: 0.12,
      envMapIntensity: 0.68,
    }),
    'mat:brakeCaliper',
  );
  brakeCaliper.envNode = envNode;

  // --- Tires ---
  const tireTread = track(
    new MeshStandardNodeMaterial({
      color: 0x090b0f,
      metalness: 0.02,
      roughness: 0.74,
      envMapIntensity: 0.18,
      ...(textures.rubber ? { map: textures.rubber } : {}),
      ...(textures.rubberBump ? { bumpMap: textures.rubberBump, bumpScale: 0.001 } : {}),
    }),
    'mat:tireTread',
  );
  tireTread.envNode = envNode;

  const tireSidewall = track(
    new MeshStandardNodeMaterial({
      color: 0x080a0e,
      metalness: 0.02,
      roughness: 0.82,
      envMapIntensity: 0.14,
      ...(textures.rubberBump ? { bumpMap: textures.rubberBump, bumpScale: 0.0007 } : {}),
    }),
    'mat:tireSidewall',
  );
  tireSidewall.envNode = envNode;

  const tyreBand = track(
    new MeshStandardNodeMaterial({
      color: 0xf2c94c,
      transparent: true,
      alphaTest: 0.04,
      metalness: 0.04,
      roughness: 0.54,
      envMapIntensity: 0.28,
      side: FrontSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      depthWrite: false,
      ...(textures.tyreSidewall ? { map: textures.tyreSidewall } : {}),
    }),
    'mat:tyreBand',
  );
  tyreBand.envNode = envNode;

  const tyreBandLight = track(
    new MeshStandardNodeMaterial({
      color: 0xd0d8e4,
      transparent: true,
      alphaTest: 0.04,
      metalness: 0.04,
      roughness: 0.66,
      envMapIntensity: 0.2,
      side: FrontSide,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -3,
      depthWrite: false,
      ...(textures.tyreSidewallSub ? { map: textures.tyreSidewallSub } : {}),
    }),
    'mat:tyreBandLight',
  );
  tyreBandLight.envNode = envNode;

  // --- Cockpit Glass, Helmet, Visor & Details ---
  const cockpitGlass = track(
    new MeshPhysicalNodeMaterial({
      color: 0x0b121c,
      metalness: 0.85,
      roughness: 0.05,
      clearcoat: 1.0,
      clearcoatRoughness: 0.02,
      envMapIntensity: 1.15,
    }),
    'mat:cockpitGlass',
  );
  cockpitGlass.envNode = envNode;

  const helmet = track(
    new MeshPhysicalNodeMaterial({
      color: 0xe8edf4,
      metalness: 0.2,
      roughness: 0.22,
      clearcoat: 1.0,
      clearcoatRoughness: 0.05,
      envMapIntensity: 0.92,
    }),
    'mat:helmet',
  );
  helmet.envNode = envNode;

  const visor = track(
    new MeshPhysicalNodeMaterial({
      color: 0x101c2c,
      metalness: 0.95,
      roughness: 0.04,
      clearcoat: 1.0,
      clearcoatRoughness: 0.02,
      envMapIntensity: 1.25,
    }),
    'mat:visor',
  );
  visor.envNode = envNode;

  const radiatorCore = track(
    new MeshStandardNodeMaterial({
      color: 0x8a95a3,
      metalness: 0.72,
      roughness: 0.42,
      envMapIntensity: 0.55,
      ...(textures.radiatorCore ? { map: textures.radiatorCore } : {}),
    }),
    'mat:radiatorCore',
  );
  radiatorCore.envNode = envNode;

  const woodPlank = track(
    new MeshStandardNodeMaterial({
      color: 0x5c4a35,
      roughness: 0.86,
      metalness: 0.06,
      envMapIntensity: 0.15,
    }),
    'mat:woodPlank',
  );
  woodPlank.envNode = envNode;

  // --- Cutaway X-Ray Shell ---
  const xrayShell = track(
    new MeshBasicNodeMaterial({
      color: 0x86b5ff,
      transparent: true,
      opacity: 0.1,
      depthWrite: false,
      side: FrontSide,
      toneMapped: false,
    }),
    'mat:xrayShell',
  );

  // --- §12.1 Decals ---
  const decalTextBlend = track(
    new MeshStandardNodeMaterial({
      color: 0xffffff,
      transparent: true,
      premultipliedAlpha: false,
      blending: NormalBlending,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
      metalness: 0.05,
      roughness: 0.35,
      envMapIntensity: 0.45,
      ...(textures.decalAtlas ? { map: textures.decalAtlas } : {}),
    }),
    'mat:decalTextBlend',
  );
  decalTextBlend.envNode = envNode;

  const decalLiveryOpaque = track(
    new MeshPhysicalNodeMaterial({
      color: 0xd91c14,
      transparent: false,
      depthWrite: true,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
      metalness: 0.16,
      roughness: 0.21,
      clearcoat: 0.92,
      clearcoatRoughness: 0.06,
      envMapIntensity: 0.78,
    }),
    'mat:decalLiveryOpaque',
  );
  decalLiveryOpaque.envNode = envNode;

  // --- Venue Asphalt / Proving Ground / Rig ---
  const asphalt = track(
    new MeshStandardNodeMaterial({
      color: 0x5c626a,
      metalness: 0.02,
      roughness: 0.98,
      envMapIntensity: 0.04,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
      ...(textures.asphalt ? { map: textures.asphalt } : {}),
    }),
    'mat:asphalt',
  );
  asphalt.envNode = envNode;

  const provingGround = track(
    new MeshStandardNodeMaterial({
      color: 0x707782,
      metalness: 0.02,
      roughness: 0.96,
      envMapIntensity: 0.05,
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
      ...(textures.provingGround ? { map: textures.provingGround } : {}),
    }),
    'mat:provingGround',
  );
  provingGround.envNode = envNode;

  const padEdge = track(
    new MeshStandardNodeMaterial({
      color: 0x22272e,
      metalness: 0.84,
      roughness: 0.35,
      envMapIntensity: 0.18,
    }),
    'mat:padEdge',
  );
  padEdge.envNode = envNode;

  const padSide = track(
    new MeshStandardNodeMaterial({
      color: 0x171c23,
      metalness: 0.7,
      roughness: 0.44,
      envMapIntensity: 0.14,
    }),
    'mat:padSide',
  );
  padSide.envNode = envNode;

  const rigMetal = track(
    new MeshStandardNodeMaterial({
      color: 0x191e25,
      metalness: 0.55,
      roughness: 0.48,
      envMapIntensity: 0.12,
    }),
    'mat:rigMetal',
  );
  rigMetal.envNode = envNode;

  const rigTop = track(
    new MeshStandardNodeMaterial({
      color: 0x2f3742,
      metalness: 0.7,
      roughness: 0.36,
      envMapIntensity: 0.16,
    }),
    'mat:rigTop',
  );
  rigTop.envNode = envNode;

  const floorBase = track(
    new MeshStandardNodeMaterial({
      color: 0x34414f,
      transparent: true,
      opacity: 0.55,
      roughness: 1.0,
      metalness: 0.0,
      depthWrite: false,
      envMapIntensity: 0.2,
      ...(textures.floor ? { map: textures.floor } : {}),
    }),
    'mat:floorBase',
  );
  floorBase.envNode = envNode;

  const materialMap: Record<string, any> = {
    bodyPaint,
    paintAccent,
    paintDeep,
    paintTeal,
    carbonAnisotropic,
    carbonMatte,
    carbonRaw,
    titanium,
    aluminum,
    darkMetal,
    steel,
    exhaust,
    rim,
    rimLip,
    nutLeft,
    nutRight,
    brakeRotor,
    brakeCaliper,
    tireTread,
    tireSidewall,
    tyreBand,
    tyreBandLight,
    cockpitGlass,
    helmet,
    visor,
    radiatorCore,
    woodPlank,
    xrayShell,
    decalTextBlend,
    decalLiveryOpaque,
    asphalt,
    provingGround,
    padEdge,
    padSide,
    rigMetal,
    rigTop,
    floorBase,
  };

  function buildDeformedMaterial(
    baseMaterialKey: string,
    hooks: DeformShaderHooks,
    nodeName: string,
    manifestNode: ManifestNode,
    atlasRegion?: ManifestAtlasRegion | null,
  ): any {
    const base = materialMap[baseMaterialKey];
    if (!base) {
      throw new Error(`Unknown baseMaterialKey "${baseMaterialKey}" for node "${nodeName}".`);
    }

    const hooksWithMatrix = hooks as DeformShaderHooks & {
      getNodeMatrix?: (name: string) => any;
    };
    const nodeMatrix = typeof hooksWithMatrix.getNodeMatrix === 'function'
      ? hooksWithMatrix.getNodeMatrix(nodeName)
      : null;

    const positionNode = hooks.positionNodeForNode(nodeName, manifestNode, nodeMatrix);
    const uvNode = hooks.uvNodeForNode(nodeName, manifestNode, atlasRegion ?? null);

    const variant = base.clone();
    variant.positionNode = positionNode ?? null;

    // Attach envNode unless the material is unlit (xrayShell)
    if (baseMaterialKey !== 'xrayShell') {
      variant.envNode = envNode;
    }

    if (baseMaterialKey === 'carbonAnisotropic') {
      applyCarbonPbrNodes(variant, textures, uvNode ?? uv(), 0x161b23, 0.52, 0.16, 0.65);
    } else if (baseMaterialKey === 'carbonRaw' && textures.carbon && uvNode) {
      variant.map = null;
      variant.colorNode = vec4(
        uniform(new Color(0x11151c)).mul(sampleWithRepeat(textures.carbon, uvNode, 18, 18).rgb),
        1.0,
      );
    } else if (baseMaterialKey === 'decalTextBlend' && textures.decalAtlas) {
      variant.map = null;
      let sampledUv = uvNode ?? uv();
      if (atlasRegion?.uvClamp) {
        const [uMin, vMin, uMax, vMax] = atlasRegion.uvClamp;
        sampledUv = clamp(sampledUv, vec2(uMin, vMin), vec2(uMax, vMax));
      }
      variant.colorNode = texture(textures.decalAtlas, sampledUv);
      variant.premultipliedAlpha = false;
      variant.blending = NormalBlending;
      variant.transparent = true;
      variant.depthWrite = false;
      variant.polygonOffset = true;
      variant.polygonOffsetFactor = -1;
      variant.polygonOffsetUnits = -1;
    } else if (baseMaterialKey === 'radiatorCore' && textures.radiatorCore && uvNode) {
      variant.map = null;
      variant.colorNode = vec4(
        uniform(new Color(0x8a95a3)).mul(sampleWithRepeat(textures.radiatorCore, uvNode, 1, 1).rgb),
        1.0,
      );
    } else if (baseMaterialKey === 'brakeRotor') {
      if (textures.brakeRotor && uvNode) {
        variant.map = null;
        variant.colorNode = vec4(
          uniform(new Color(0x625d58)).mul(texture(textures.brakeRotor, uvNode).rgb),
          1.0,
        );
      }
      variant.emissiveNode = activeBrakeGlowHook ? activeBrakeGlowHook.emissiveNode : null;
      brakeRotorVariants.add(variant);
    }

    return track(variant, `mat:deform:${baseMaterialKey}:${nodeName}`);
  }

  return {
    bodyPaint,
    paintAccent,
    paintDeep,
    paintTeal,
    carbonAnisotropic,
    carbonMatte,
    carbonRaw,
    titanium,
    aluminum,
    darkMetal,
    steel,
    exhaust,
    rim,
    rimLip,
    nutLeft,
    nutRight,
    brakeRotor,
    brakeCaliper,
    tireTread,
    tireSidewall,
    tyreBand,
    tyreBandLight,
    cockpitGlass,
    helmet,
    visor,
    radiatorCore,
    woodPlank,
    xrayShell,
    decalTextBlend,
    decalLiveryOpaque,
    asphalt,
    provingGround,
    padEdge,
    padSide,
    rigMetal,
    rigTop,
    floorBase,
    getMaterial(key: string): any {
      return materialMap[key] ?? null;
    },
    getMaterialCount(): number {
      return createdMaterials.size;
    },
    createDeformedVariant(
      baseMaterialKey: string,
      hooks: DeformShaderHooks,
      nodeName: string,
      manifestNode: ManifestNode,
      atlasRegion?: ManifestAtlasRegion | null,
    ): any {
      if (disposed) {
        throw new Error('Cannot createDeformedVariant after PbrMaterialLibrary.dispose().');
      }
      let cache = variantCache.get(hooks);
      if (!cache) {
        cache = new Map<string, any>();
        variantCache.set(hooks, cache);
      }
      const cacheKey = `${baseMaterialKey}::${nodeName}::${atlasRegion?.name ?? ''}`;
      const existing = cache.get(cacheKey);
      if (existing) {
        return existing;
      }
      const created = buildDeformedMaterial(baseMaterialKey, hooks, nodeName, manifestNode, atlasRegion);
      cache.set(cacheKey, created);
      return created;
    },
    setBrakeGlowHook(hook: BrakeGlowHook | null): void {
      activeBrakeGlowHook = hook;
      const emissiveNode = hook ? hook.emissiveNode : null;
      brakeRotor.emissiveNode = emissiveNode;
      brakeRotor.needsUpdate = true;
      for (const variant of brakeRotorVariants) {
        variant.emissiveNode = emissiveNode;
        variant.needsUpdate = true;
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      activeBrakeGlowHook = null;
      brakeRotorVariants.clear();
      for (const mat of createdMaterials) {
        if (lifecycle) {
          lifecycle.disposeResource(mat);
        } else if (typeof mat?.dispose === 'function') {
          mat.dispose();
        }
      }
      createdMaterials.clear();
    },
  };
}
