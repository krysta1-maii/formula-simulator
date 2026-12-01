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
import { isolateTransparentMrtNormal } from './postprocessing';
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

/** Backwards-compatible alias for the pruned PbrMaterialLibrary contract. */
export type ExtendedPbrMaterialLibrary = PbrMaterialLibrary;

const DIAGONAL_TWILL_DIR = vec2(Math.SQRT1_2, Math.SQRT1_2);

/** Carbon normal map scale matching §12.1 flipY=false top-left texel origin + mikktspace tangents (R3-F17). */
export const CARBON_NORMAL_SCALE: readonly [number, number] = Object.freeze([0.85, -0.85]);

const CLONE_COLOR_FIELDS = [
  'color',
  'emissive',
  'sheenColor',
  'specularColor',
  'attenuationColor',
] as const;

const CLONE_VECTOR2_FIELDS = [
  'normalScale',
  'clearcoatNormalScale',
] as const;

const CLONE_SCALAR_FIELDS = [
  'metalness',
  'roughness',
  'clearcoat',
  'clearcoatRoughness',
  'ior',
  'iridescence',
  'iridescenceIOR',
  'sheen',
  'sheenRoughness',
  'transmission',
  'thickness',
  'attenuationDistance',
  'specularIntensity',
  'anisotropy',
  'anisotropyRotation',
  'envMapIntensity',
  'emissiveIntensity',
  'aoMapIntensity',
  'lightMapIntensity',
  'bumpScale',
  'displacementScale',
  'displacementBias',
  'opacity',
  'alphaTest',
  'normalMapType',
] as const;

const CLONE_MAP_FIELDS = [
  'map',
  'alphaMap',
  'aoMap',
  'bumpMap',
  'normalMap',
  'roughnessMap',
  'metalnessMap',
  'emissiveMap',
  'lightMap',
  'displacementMap',
  'clearcoatMap',
  'clearcoatRoughnessMap',
  'clearcoatNormalMap',
  'anisotropyMap',
  'sheenColorMap',
  'sheenRoughnessMap',
  'specularColorMap',
  'specularIntensityMap',
  'transmissionMap',
  'thicknessMap',
  'iridescenceMap',
  'iridescenceThicknessMap',
] as const;

const CLONE_STATE_FIELDS = [
  'transparent',
  'premultipliedAlpha',
  'depthWrite',
  'depthTest',
  'depthFunc',
  'colorWrite',
  'blending',
  'blendEquation',
  'blendSrc',
  'blendDst',
  'blendEquationAlpha',
  'blendSrcAlpha',
  'blendDstAlpha',
  'side',
  'shadowSide',
  'polygonOffset',
  'polygonOffsetFactor',
  'polygonOffsetUnits',
  'toneMapped',
  'fog',
  'dithering',
  'vertexColors',
  'flatShading',
  'wireframe',
  'alphaHash',
  'alphaToCoverage',
  'visible',
] as const;

const CLONE_NODE_FIELDS = [
  'envNode',
  'mrtNode',
  'colorNode',
  'opacityNode',
  'normalNode',
  'roughnessNode',
  'metalnessNode',
  'anisotropyNode',
  'clearcoatNode',
  'clearcoatRoughnessNode',
  'emissiveNode',
  'positionNode',
  'vertexNode',
  'fragmentNode',
  'outputNode',
] as const;

/**
 * Explicitly clones a Three.js r180 NodeMaterial while preserving ALL non-Node PBR scalars,
 * deep-cloned Colors/Vector2s, texture maps, render-state flags, and TSL nodes (R3-F01).
 *
 * Workaround for Three.js r180 `MeshPhysicalNodeMaterial.copy()` / `MeshStandardNodeMaterial.copy()`
 * / `MeshBasicNodeMaterial.copy()` dropping standard non-Node PBR parameters on `.clone()`.
 */
export function cloneNodeMaterialWithPbr<T extends Record<string, any>>(source: T): T {
  if (!source || typeof source !== 'object') {
    throw new Error('cloneNodeMaterialWithPbr requires a valid source material object.');
  }

  const cloned: Record<string, any> =
    typeof source.clone === 'function'
      ? source.clone()
      : new (source.constructor as new () => Record<string, any>)();

  for (const field of CLONE_COLOR_FIELDS) {
    const val = source[field];
    if (val && typeof val.clone === 'function') {
      cloned[field] = val.clone();
    }
  }

  for (const field of CLONE_VECTOR2_FIELDS) {
    const val = source[field];
    if (val && typeof val.clone === 'function') {
      cloned[field] = val.clone();
    }
  }

  for (const field of CLONE_SCALAR_FIELDS) {
    if (field in source && source[field] !== undefined) {
      cloned[field] = source[field];
    }
  }

  for (const field of CLONE_MAP_FIELDS) {
    if (field in source && source[field] !== undefined) {
      cloned[field] = source[field];
    }
  }

  for (const field of CLONE_STATE_FIELDS) {
    if (field in source && source[field] !== undefined) {
      cloned[field] = source[field];
    }
  }

  for (const field of CLONE_NODE_FIELDS) {
    if (field in source && source[field] !== undefined) {
      cloned[field] = source[field];
    }
  }

  if (source.userData && typeof source.userData === 'object') {
    cloned.userData = { ...source.userData };
  }

  // Strictly enforce §12.1 forbidPMREMNode: never copy or attach envMap.
  if ('envMap' in cloned) {
    cloned.envMap = null;
  }

  if ('needsUpdate' in cloned) {
    cloned.needsUpdate = true;
  }

  return cloned as T;
}

function assertNonPmremEnvNode(envNode: unknown): void {
  if (!envNode || typeof envNode !== 'object') {
    throw new Error('PbrMaterialLibrary requires a custom TSL studioEnv.environmentNode (forbidPMREMNode).');
  }
  const candidate = envNode as {
    isTextureNode?: boolean;
    isMaterialReferenceNode?: boolean;
    constructor?: { name?: string };
  };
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
    // Boost diagonal carbon twill contrast in linear space so horizontal floor weave reads crisp & deep.
    const contrastedAlbedo = albedo.rgb.max(0.0001).pow(1.35);
    mat.colorNode = vec4(tintUniform.mul(contrastedAlbedo), 1.0);
  } else {
    mat.color = new Color(tintHex);
  }

  if (carbonNormalTex) {
    // R3-F17: flipY=false top-left OpenGL normal map + mikktspace bitangent requires negative Y scale.
    mat.normalMapType = TangentSpaceNormalMap;
    mat.normalNode = normalMap(
      texture(carbonNormalTex, carbonUv),
      vec2(CARBON_NORMAL_SCALE[0], CARBON_NORMAL_SCALE[1]),
    );
  } else if (textures.carbonBump) {
    mat.bumpMap = textures.carbonBump;
    mat.bumpScale = 0.0012;
  }

  if (carbonPbrTex) {
    // R = anisotropy [0.55..0.95], G = roughness [0.24..0.51], B = metallic [0.06..0.10] (absolute space).
    // R3-F17: restrain anisotropy stretch and raise base satin roughness so horizontal floor/diffuser
    // carbon reads as deep dark diagonal weave rather than washed-out cool silver-grey sheen.
    const pbr = texture(carbonPbrTex, carbonUv);
    mat.anisotropy = 1.0;
    mat.anisotropyNode = DIAGONAL_TWILL_DIR.mul(pbr.r.mul(0.52));
    mat.roughness = 1.0;
    mat.roughnessNode = clamp(pbr.g.add(0.16), 0.40, 0.74);
    mat.metalness = 1.0;
    mat.metalnessNode = pbr.b;
  } else {
    mat.anisotropy = 0.38;
    mat.anisotropyRotation = Math.PI * 0.25;
    mat.roughness = 0.54;
    mat.metalness = 0.08;
  }

  mat.clearcoat = clearcoat;
  mat.clearcoatRoughness = clearcoatRoughness;
  mat.specularIntensity = 0.65;
  mat.envMapIntensity = envMapIntensity;
}

/**
 * Creates the pruned R3.1 PBR material library (8 actively consumed NodeMaterials; 29 unused
 * legacy prebuilts removed per R3-F22) using Three.js r180 NodeMaterials and the custom TSL
 * studio-env node (strictly avoiding PMREMNode / envMap).
 */
export function createPbrMaterialLibrary(
  options: CreatePbrMaterialLibraryOptions,
): PbrMaterialLibrary {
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

  // --- Bodywork & Livery Clearcoat Paints (consumed by car.ts) ---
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

  // --- Diagonal-Weave Satin Clearcoat Carbon Fiber (consumed by car.ts) ---
  const carbonAnisotropic = track(new MeshPhysicalNodeMaterial(), 'mat:carbonAnisotropic');
  applyCarbonPbrNodes(carbonAnisotropic, textures, uv(), 0x161b23, 0.06, 0.42, 0.22);
  carbonAnisotropic.envNode = envNode;

  // --- Matte Carbon & Suspension Metals (consumed by suspension.ts) ---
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

  // --- Brake Rotor (consumed by suspension.ts & brakeGlow hook) ---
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

  // --- Cutaway X-Ray Shell (blueprint cyan 0x86b5ff, MRT normal-isolated, consumed by car.ts) ---
  const xrayShell = track(
    new MeshBasicNodeMaterial({
      color: 0x86b5ff,
      transparent: true,
      opacity: 0.12,
      depthWrite: false,
      side: FrontSide,
      toneMapped: false,
    }),
    'mat:xrayShell',
  );
  isolateTransparentMrtNormal(xrayShell);

  // --- §12.1 Text Decals (MRT normal-isolated, consumed by car.ts) ---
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
  isolateTransparentMrtNormal(decalTextBlend);

  const materialMap: Record<string, any> = {
    bodyPaint,
    paintDeep,
    carbonAnisotropic,
    carbonMatte,
    titanium,
    brakeRotor,
    xrayShell,
    decalTextBlend,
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
    const nodeMatrix =
      typeof hooksWithMatrix.getNodeMatrix === 'function'
        ? hooksWithMatrix.getNodeMatrix(nodeName)
        : null;

    const positionNode = hooks.positionNodeForNode(nodeName, manifestNode, nodeMatrix);
    const uvNode = hooks.uvNodeForNode(nodeName, manifestNode, atlasRegion ?? null);

    // R3-F01: explicitly clone all non-Node PBR fields instead of bare base.clone().
    const variant = cloneNodeMaterialWithPbr(base);
    variant.positionNode = positionNode ?? null;

    // Attach envNode unless the material is unlit (xrayShell)
    if (baseMaterialKey !== 'xrayShell') {
      variant.envNode = envNode;
    }

    if (baseMaterialKey === 'carbonAnisotropic') {
      applyCarbonPbrNodes(variant, textures, uvNode ?? uv(), 0x161b23, 0.06, 0.42, 0.22);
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
      isolateTransparentMrtNormal(variant);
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
    } else if (variant.transparent) {
      isolateTransparentMrtNormal(variant);
    }

    return track(variant, `mat:deform:${baseMaterialKey}:${nodeName}`);
  }

  return {
    bodyPaint,
    paintDeep,
    carbonAnisotropic,
    carbonMatte,
    titanium,
    brakeRotor,
    xrayShell,
    decalTextBlend,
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
