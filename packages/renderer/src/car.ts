/**
 * car.ts — R3-2 car assembly (CarAssemblyHandle).
 *
 * Assembles, with GPU (TSL) deformation and heavy draw-call consolidation:
 *   - the 9 core GLB closed shells               -> 3 merged meshes (paint / paintDeep / carbon) = 3 draws
 *   - 7 text decals (straight-alpha BLEND)       -> 1 merged mesh (decalAtlas.ktx2)              = 1 draw
 *   - 11 livery decals + 4 detailMesh attachments + procedural cockpit/halo/flaps -> 1 merged     = 1 draw
 *   - suspension, wheels, internal mechanics     -> InstancedMesh sets (see suspension.ts)
 *
 * `updateDims(spec)` only writes <16 float uniforms (+ instance matrices); it never rebuilds geometry and never
 * touches a Raycaster. `sceneProbe` / `suspensionPackagingProbe` (probes.ts) are on-demand only.
 */
import {
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  Group,
  Matrix4,
  Mesh,
  MeshBasicNodeMaterial,
  MeshStandardNodeMaterial,
  Quaternion,
} from 'three/webgpu';
import { attribute, float, select, texture, uv, vec3 } from 'three/tsl';
import { CORE_FRAME_OFFSETS, FRAME_EXTENSION_OFFSETS } from '@fs01/protocol';
import type {
  GeometryTier,
  RigConfigV3,
  SpecV3,
  TrackGeometrySnapshot,
  TrackSetupRenderSnapshot,
  ViewportObserverState,
  ViewV3,
} from '@fs01/protocol';
import { extractFrontSteerRadFromFrame } from './canonicalize';
import { isolateTransparentMrtNormal } from './postprocessing';
import type {
  CarAssemblyHandle,
  CarFrameSetupSource,
  CarFxAnchors,
  CarMechanicsPoints,
  ForceVisualizationLayers,
  LifecycleTrackerLike,
  LoadedR2Assets,
  ManifestNode,
  PbrMaterialLibrary,
  PrimitiveRole,
  RotorAnchor,
} from './types';
import {
  DYNAMIC_ZONE_ID,
  REF_DIMS,
  ZONE,
  bakeUv,
  clampedAtlasUvNode,
  createDeformHooks,
  createDeformUniforms,
  deformVertexCPU,
  stayConstsFromManifest,
  uvSpecFromManifest,
  type BodyDeformHooks,
  type BodyDeformUniforms,
} from './shaders/bodyDeform';
import {
  STEERING_WHEEL_PIVOT,
  buildProceduralAccentBodyParts,
  buildProceduralShadowBodyParts,
  buildRadiatorCoreGeometry,
  buildSteeringWheelGeometry,
  linearColor,
  mergeParts,
  type PartSpec,
} from './carGeometry';
import { compoundColorHex, createSuspensionAssembly, type SuspensionAssembly } from './suspension';

const DEG = Math.PI / 180;
const MAX_STEERING_RAD = 18 * DEG;

/** Neutral active-aero absolute angles emitted by WASM `frame.rs:450-451`. */
export const AERO_FRONT_BASE_RAD = -0.32;
export const AERO_REAR_BASE_RAD = -0.25;
export const AERO_REAR_SCALE = 0.7;
export const STEERING_WHEEL_RATIO = 2.1;

/**
 * Decode WASM `extension[28..29]` absolute flap angles back to contract §12.1 delta angles
 * (`bodyDeform.ts` applies `Rz(baseAngle + aeroAngle * aeroScale)`).
 * Returns `[0, 0]` before the first valid frame (`frame_seq <= 0`) or on non-finite input.
 */
export function decodeAeroFlapDeltaRad(
  core: Float64Array,
  extension: Float64Array,
  out: [number, number] = [0, 0],
): [number, number] {
  const seq = core[CORE_FRAME_OFFSETS['frame_seq'] ?? 0] ?? 0;
  const off = FRAME_EXTENSION_OFFSETS['aero_flap_rad'] ?? 28;
  const rawFront = extension[off] ?? 0;
  const rawRear = extension[off + 1] ?? 0;
  if (!(seq > 0) || !Number.isFinite(rawFront) || !Number.isFinite(rawRear)) {
    out[0] = 0;
    out[1] = 0;
    return out;
  }
  out[0] = rawFront - AERO_FRONT_BASE_RAD;
  out[1] = (rawRear - AERO_REAR_BASE_RAD) / AERO_REAR_SCALE;
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* GLB source extraction (one-time, CPU)                                                       */
/* ------------------------------------------------------------------------------------------ */

export interface SourcePart {
  readonly name: string;
  readonly role: PrimitiveRole;
  readonly zoneId: number;
  readonly node: ManifestNode;
  /** Metric reference-space positions (KHR_mesh_quantization dequantized by the node matrix). */
  readonly position: Float32Array;
  readonly normal: Float32Array;
  /** vec4 (xyz + handedness w). */
  readonly tangent: Float32Array;
  /** uv with role quantization / atlas transform already baked. */
  readonly uv: Float32Array;
  readonly index: Uint32Array;
  readonly weight: Float32Array | null;
  readonly color: [number, number, number] | null;
  readonly uvClamp: readonly [number, number, number, number] | null;
  readonly isTextDecal: boolean;
}

export interface CarAssetInput {
  readonly manifest: LoadedR2Assets['manifest'];
  readonly carGltf: { readonly scene: any };
  readonly textures: Partial<Record<string, any>>;
  readonly atlasRegions?: ReadonlyMap<string, any>;
}

const SHELL_GROUP: Readonly<Record<string, 'paint' | 'paintDeep' | 'carbon'>> = {
  'envelope-monocoque': 'paint',
  'envelope-engine-cover': 'paintDeep',
  'sidepod-left': 'paintDeep',
  'sidepod-right': 'paintDeep',
  'front-wing-static': 'carbon',
  'rear-wing-static': 'carbon',
  'floor-venturi': 'carbon',
  'envelope-rear-carrier': 'carbon',
  'envelope-gearbox': 'carbon',
};

export const ENVELOPE_PREFIX = 'envelope-';

export function extractSourceParts(assets: CarAssetInput): SourcePart[] {
  const scene = assets.carGltf.scene;
  scene.updateMatrixWorld?.(true);
  const byName = new Map<string, any>();
  scene.traverse((o: any) => {
    if (o.isMesh && o.name) byName.set(o.name, o);
  });
  const out: SourcePart[] = [];
  for (const node of assets.manifest.nodes) {
    const obj = byName.get(node.name);
    if (!obj) throw new Error(`extractSourceParts: GLB mesh node "${node.name}" not found`);
    obj.updateMatrix();
    const m: Matrix4 = obj.matrix;
    const g: BufferGeometry = obj.geometry;
    const pos = g.getAttribute('position');
    const nor = g.getAttribute('normal');
    const tan = g.getAttribute('tangent');
    const tex = g.getAttribute('uv');
    const wAttr = g.getAttribute('_zone_weight');
    const n = pos.count;
    const position = new Float32Array(n * 3);
    const normal = new Float32Array(n * 3);
    const tangent = new Float32Array(n * 4);
    const uvArr = new Float32Array(n * 2);
    const e = m.elements;
    const spec = uvSpecFromManifest(node, assets.atlasRegions?.get(node.atlasBinding?.region ?? '') ?? null);
    for (let i = 0; i < n; i += 1) {
      const x = pos.getX(i);
      const y = pos.getY(i);
      const z = pos.getZ(i);
      position[i * 3] = (e[0] ?? 1) * x + (e[4] ?? 0) * y + (e[8] ?? 0) * z + (e[12] ?? 0);
      position[i * 3 + 1] = (e[1] ?? 0) * x + (e[5] ?? 1) * y + (e[9] ?? 0) * z + (e[13] ?? 0);
      position[i * 3 + 2] = (e[2] ?? 0) * x + (e[6] ?? 0) * y + (e[10] ?? 1) * z + (e[14] ?? 0);
      const nx = nor.getX(i);
      const ny = nor.getY(i);
      const nz = nor.getZ(i);
      const nl = Math.hypot(nx, ny, nz) || 1;
      normal[i * 3] = nx / nl;
      normal[i * 3 + 1] = ny / nl;
      normal[i * 3 + 2] = nz / nl;
      if (tan) {
        const tx = tan.getX(i);
        const ty = tan.getY(i);
        const tz = tan.getZ(i);
        const tl = Math.hypot(tx, ty, tz) || 1;
        tangent[i * 4] = tx / tl;
        tangent[i * 4 + 1] = ty / tl;
        tangent[i * 4 + 2] = tz / tl;
        tangent[i * 4 + 3] = tan.itemSize > 3 && tan.getW(i) < 0 ? -1 : 1;
      } else {
        tangent[i * 4] = 1;
        tangent[i * 4 + 3] = 1;
      }
      const baked = bakeUv(spec, tex ? tex.getX(i) : 0, tex ? tex.getY(i) : 0);
      uvArr[i * 2] = baked[0];
      uvArr[i * 2 + 1] = baked[1];
    }
    let index: Uint32Array;
    if (g.index) {
      index = new Uint32Array(g.index.count);
      for (let i = 0; i < index.length; i += 1) index[i] = g.index.getX(i);
    } else {
      index = Uint32Array.from({ length: n }, (_, i) => i);
    }
    let weight: Float32Array | null = null;
    if (wAttr) {
      weight = new Float32Array(n);
      for (let i = 0; i < n; i += 1) weight[i] = wAttr.getX(i);
    }
    const mat = obj.material;
    const color: [number, number, number] | null = mat?.color ? [mat.color.r, mat.color.g, mat.color.b] : null;
    const uvClamp: readonly [number, number, number, number] | null =
      spec.role === 'decalPatch' && spec.atlas
        ? [spec.atlas.uvClamp[0], spec.atlas.uvClamp[1], spec.atlas.uvClamp[2], spec.atlas.uvClamp[3]]
        : null;
    out.push({
      name: node.name,
      role: node.primitiveRole,
      zoneId: node.zoneId,
      node,
      position,
      normal,
      tangent,
      uv: uvArr,
      index,
      weight,
      color,
      uvClamp,
      isTextDecal: node.primitiveRole === 'decalPatch' && Boolean(node.atlasBinding),
    });
  }
  return out;
}

/** CPU-deformed vertex positions of one source part (parity-tested mirror of the shader). */
export function deformSourcePartCPU(
  part: SourcePart,
  spec: SpecV3,
  aeroFlapRad: readonly [number, number] = [0, 0],
  opts: { stride?: number } = {},
): Float32Array {
  const stride = Math.max(1, opts.stride ?? 1);
  const n = part.position.length / 3;
  const count = Math.ceil(n / stride);
  const out = new Float32Array(count * 3);
  const stay = part.node.dualZone;
  for (let k = 0, i = 0; i < n; i += stride, k += 1) {
    const r = deformVertexCPU(part.zoneId, [part.position[i * 3]!, part.position[i * 3 + 1]!, part.position[i * 3 + 2]!], spec, {
      aeroFlapRad: [aeroFlapRad[0], aeroFlapRad[1]],
      ...(part.weight ? { weight: part.weight[i]! } : {}),
      ...(stay ? { stay: stayConstsFromManifest(stay) } : {}),
    });
    out[k * 3] = r.position[0];
    out[k * 3 + 1] = r.position[1];
    out[k * 3 + 2] = r.position[2];
  }
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* Draw call accounting                                                                        */
/* ------------------------------------------------------------------------------------------ */

export function countVisibleDrawCalls(root: any): number {
  let count = 0;
  const walk = (o: any, parentVisible: boolean): void => {
    const visible = parentVisible && o.visible !== false;
    if (!visible) return;
    if (o.isMesh || o.isLine || o.isPoints || o.isInstancedMesh) {
      if (Array.isArray(o.material)) {
        const groups = o.geometry?.groups?.length ?? 0;
        count += Math.max(1, groups);
      } else {
        count += 1;
      }
    }
    for (const child of o.children) walk(child, visible);
  };
  walk(root, true);
  return count;
}

/* ------------------------------------------------------------------------------------------ */
/* Car                                                                                         */
/* ------------------------------------------------------------------------------------------ */

export interface CreateCarOptions {
  readonly assets: CarAssetInput;
  readonly spec: SpecV3;
  readonly initialSetup?: Partial<TrackSetupRenderSnapshot> | null;
  readonly materials?: PbrMaterialLibrary | null;
  readonly lifecycle?: LifecycleTrackerLike | null;
  readonly initialView?: Partial<ViewV3> & Partial<ViewportObserverState>;
}

export interface CarBuildStats {
  /** Geometry/mesh builders executed since creation (constant after `createCar`). */
  readonly geometryBuilds: number;
  readonly updateDimsCalls: number;
  /** THREE.Raycaster is never constructed by buildCar/updateDims (always 0). */
  readonly raycasterCalls: 0;
  readonly uniformWrites: number;
}

export interface CarAssembly extends CarAssemblyHandle {
  readonly hooks: BodyDeformHooks;
  readonly uniforms: BodyDeformUniforms;
  readonly sourceParts: readonly SourcePart[];
  readonly suspension: SuspensionAssembly;
  readonly bodyMeshes: {
    readonly shellPaint: Mesh;
    readonly shellPaintDeep: Mesh;
    readonly shellCarbon: Mesh;
    readonly textDecals: Mesh;
    readonly accents: Mesh;
    readonly shadowParts: Mesh;
    readonly steeringWheel: Mesh;
    readonly radiators: Mesh;
  };
  readonly spec: SpecV3;
  readonly view: ViewV3 | ViewportObserverState | null;
  setTrackGeometry(snapshot: TrackGeometrySnapshot): void;
  setBodyOpaque(opaque: boolean): void;
  getBodyOpaque(): boolean;
  getBuildStats(): CarBuildStats;
  getDrawCalls(): number;
}

const synthNode = (name: string, role: PrimitiveRole): ManifestNode => ({
  name,
  nodeName: name,
  parentNode: 'bodywork',
  primitiveRole: role,
  coordinateSpace: 'merged-reference',
  deformationMode: 'dynamic-zone-attribute',
  zone: 'dynamic',
  zoneId: DYNAMIC_ZONE_ID,
  localPivot: [0, 0, 0],
  vertexCount: 0,
  triangleCount: 0,
  uvQuantization: { scale: [1, 1], offset: [0, 0] },
});

function geometryFromSource(part: SourcePart): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(part.position, 3));
  g.setAttribute('normal', new BufferAttribute(part.normal, 3));
  g.setAttribute('tangent', new BufferAttribute(part.tangent, 4));
  g.setAttribute('uv', new BufferAttribute(part.uv, 2));
  g.setIndex(new BufferAttribute(part.index, 1));
  return g;
}

const BODY_SCHEMA = ['aZone', 'aWeight', 'color'] as const;
const TEXT_DECAL_SCHEMA = ['aZone', 'aWeight', 'color', 'aUvClamp'] as const;

function mergeSourceParts(
  parts: readonly SourcePart[],
  procedural: readonly { geometry: BufferGeometry; zone: number; color: number }[] = [],
  includeUvClamp = false,
): BufferGeometry {
  const specs: PartSpec[] = [];
  const temps: BufferGeometry[] = [];
  for (const p of parts) {
    const g = geometryFromSource(p);
    temps.push(g);
    const rgb = p.color ?? [0.5, 0.5, 0.55];
    const attrs: Record<string, number | readonly number[]> = { aZone: p.zoneId, aWeight: 0 };
    if (includeUvClamp) {
      attrs['aUvClamp'] = p.uvClamp ?? [0, 0, 1, 1];
    }
    specs.push({
      geometry: g,
      color: [rgb[0], rgb[1], rgb[2]],
      attrs,
      ...(p.weight
        ? { perVertex: (name: string, _x: number, _y: number, _z: number, i: number) => (name === 'aWeight' ? p.weight![i]! : undefined) }
        : {}),
    });
  }
  for (const pp of procedural) {
    const attrs: Record<string, number | readonly number[]> = { aZone: pp.zone, aWeight: 0 };
    if (includeUvClamp) attrs['aUvClamp'] = [0, 0, 1, 1];
    specs.push({ geometry: pp.geometry, color: linearColor(pp.color), attrs });
  }
  const merged = mergeParts(specs, includeUvClamp ? TEXT_DECAL_SCHEMA : BODY_SCHEMA);
  for (const g of temps) g.dispose();
  for (const pp of procedural) pp.geometry.dispose();
  return merged;
}

export function createCar(options: CreateCarOptions): CarAssembly {
  const { assets, lifecycle } = options;
  const lib: any = options.materials ?? null;
  let spec: SpecV3 = options.spec;
  let geometryBuilds = 0;
  let updateDimsCalls = 0;
  const owned = new Set<{ dispose?: () => void }>();
  const trackGeo = (g: BufferGeometry, label: string): BufferGeometry => {
    geometryBuilds += 1;
    const t = lifecycle ? lifecycle.trackGeometry(g, label) : g;
    owned.add(t);
    return t;
  };
  const trackMat = <T extends { dispose?: () => void }>(m: T, label: string): T => {
    const t = lifecycle ? lifecycle.trackMaterial(m, label) : m;
    owned.add(t);
    return t;
  };
  const releaseOwned = (r: { dispose?: () => void } | null | undefined): void => {
    if (!r) return;
    owned.delete(r);
    if (lifecycle) lifecycle.disposeResource(r);
    else r.dispose?.();
  };
  let geometryTier: GeometryTier = 'standard';

  const uniforms = createDeformUniforms(spec);
  const hooks = createDeformHooks(uniforms);
  const sourceParts = extractSourceParts(assets);

  // ---- group the GLB parts ---------------------------------------------------------------------------------
  const shellGroups: Record<'paint' | 'paintDeep' | 'carbon', SourcePart[]> = { paint: [], paintDeep: [], carbon: [] };
  const textDecals: SourcePart[] = [];
  const accentsParts: SourcePart[] = [];
  for (const p of sourceParts) {
    if (p.role === 'closedShell') {
      const group = SHELL_GROUP[p.name] ?? 'carbon';
      shellGroups[group].push(p);
    } else if (p.isTextDecal) {
      textDecals.push(p);
    } else {
      accentsParts.push(p);
    }
  }

  const envNode = lib?.getMaterial?.('titanium')?.envNode ?? null;

  // ---- materials ---------------------------------------------------------------------------------------------
  const dynamicPosition = (): any => hooks.positionNodeDynamic({});
  const fallbackStd = (color: number, metalness: number, roughness: number, label: string, opts: Record<string, unknown> = {}): any => {
    const m = new MeshStandardNodeMaterial({ color, metalness, roughness, ...opts });
    m.positionNode = dynamicPosition();
    if (envNode) m.envNode = envNode;
    return trackMat(m, `mat:${label}`);
  };
  const deformed = (key: string, name: string, role: PrimitiveRole, fallback: () => any): any => {
    if (lib && lib.createDeformedVariant) {
      try {
        return lib.createDeformedVariant(key, hooks, name, synthNode(name, role), null);
      } catch {
        return fallback();
      }
    }
    return fallback();
  };
  const xrayMaterial = (name: string): any =>
    deformed('xrayShell', `xray:${name}`, 'closedShell', () => {
      const m = new MeshBasicNodeMaterial({
        color: 0x86b5ff,
        transparent: true,
        opacity: 0.12,
        depthWrite: false,
        toneMapped: false,
      });
      m.positionNode = dynamicPosition();
      isolateTransparentMrtNormal(m);
      return trackMat(m, `mat:xray:${name}`);
    });

  const normalMaterials = {
    paint: deformed('bodyPaint', 'shell-paint', 'closedShell', () => fallbackStd(0xe8edf0, 0.25, 0.22, 'shell-paint')),
    paintDeep: deformed('paintDeep', 'shell-paint-deep', 'closedShell', () => fallbackStd(0x101a2c, 0.3, 0.25, 'shell-paint-deep')),
    carbon: deformed('carbonAnisotropic', 'shell-carbon', 'closedShell', () => fallbackStd(0x171c24, 0.25, 0.48, 'shell-carbon')),
  };
  const xrayMaterials = {
    paint: xrayMaterial('paint'),
    paintDeep: xrayMaterial('paint-deep'),
    carbon: xrayMaterial('carbon'),
  };
  const textMaterial: any = deformed('decalTextBlend', 'decals-text', 'decalPatch', () => {
    const atlas = assets.textures['decalAtlas'];
    const m = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
    if (atlas) m.colorNode = texture(atlas, clampedAtlasUvNode());
    m.positionNode = dynamicPosition();
    isolateTransparentMrtNormal(m);
    return trackMat(m, 'mat:decals-text');
  });
  isolateTransparentMrtNormal(textMaterial);
  // Enforce per-region fragment UV clamping across all 7 merged text decals via per-vertex `aUvClamp`.
  if (assets.textures['decalAtlas']) {
    textMaterial.colorNode = texture(assets.textures['decalAtlas'], clampedAtlasUvNode());
  }

  const accentMaterial: any = (() => {
    const m = new MeshStandardNodeMaterial({
      metalness: 0.2,
      roughness: 0.5,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    m.colorNode = vec3(attribute('color', 'vec3'));
    m.positionNode = dynamicPosition();
    if (envNode) m.envNode = envNode;
    return trackMat(m, 'mat:accents');
  })();

  const shadowPartsMaterial: any = (() => {
    const m = new MeshStandardNodeMaterial({
      metalness: 0.25,
      roughness: 0.36,
    });
    m.colorNode = vec3(attribute('color', 'vec3'));
    m.positionNode = dynamicPosition();
    if (envNode) m.envNode = envNode;
    return trackMat(m, 'mat:body-aero-cockpit');
  })();

  const steeringWheelMaterial: any = (() => {
    const m = new MeshStandardNodeMaterial({
      metalness: 0.24,
      roughness: 0.44,
    });
    const band = attribute('aBand', 'float');
    const vcol = vec3(attribute('color', 'vec3'));
    const oledTex = assets.textures['steeringOled'];
    if (oledTex) {
      const oledRgb = texture(oledTex, uv()).rgb;
      m.colorNode = select(band.greaterThan(0.5), oledRgb, vcol);
      m.emissiveNode = select(band.greaterThan(0.5), oledRgb.mul(0.85), vec3(0, 0, 0));
    } else {
      m.colorNode = select(band.greaterThan(0.5), vec3(0.06, 0.16, 0.24), vcol);
      m.emissiveNode = select(band.greaterThan(0.5), vec3(0.04, 0.12, 0.18), vec3(0, 0, 0));
    }
    m.roughnessNode = select(band.greaterThan(0.5), float(0.18), float(0.44));
    if (envNode) m.envNode = envNode;
    return trackMat(m, 'mat:steering-wheel');
  })();

  const radiatorMaterial: any = (() => {
    const m = new MeshStandardNodeMaterial({
      metalness: 0.72,
      roughness: 0.42,
      side: DoubleSide,
    });
    const radTex = assets.textures['radiatorCore'];
    if (radTex) {
      m.colorNode = texture(radTex, uv()).rgb.mul(vec3(0.54, 0.58, 0.64));
    } else {
      m.colorNode = vec3(attribute('color', 'vec3'));
    }
    m.positionNode = dynamicPosition();
    if (envNode) m.envNode = envNode;
    return trackMat(m, 'mat:radiators');
  })();

  // ---- geometries / meshes ------------------------------------------------------------------------------------
  const mk = (geometry: BufferGeometry, material: any, name: string, renderOrder = 0): Mesh => {
    const mesh = new Mesh(geometry, material);
    mesh.name = name;
    mesh.frustumCulled = false;
    mesh.renderOrder = renderOrder;
    mesh.castShadow = renderOrder < 2;
    mesh.receiveShadow = true;
    return mesh;
  };
  const shellPaint = mk(trackGeo(mergeSourceParts(shellGroups.paint), 'geo:shell-paint'), normalMaterials.paint, 'shell-paint');
  const shellPaintDeep = mk(trackGeo(mergeSourceParts(shellGroups.paintDeep), 'geo:shell-paint-deep'), normalMaterials.paintDeep, 'shell-paint-deep');
  const shellCarbon = mk(trackGeo(mergeSourceParts(shellGroups.carbon), 'geo:shell-carbon'), normalMaterials.carbon, 'shell-carbon');
  shellPaint.userData.originalMaterial = normalMaterials.paint;
  shellPaint.userData.xrayMaterial = xrayMaterials.paint;
  shellPaintDeep.userData.originalMaterial = normalMaterials.paintDeep;
  shellPaintDeep.userData.xrayMaterial = xrayMaterials.paintDeep;
  shellCarbon.userData.originalMaterial = normalMaterials.carbon;
  shellCarbon.userData.xrayMaterial = xrayMaterials.carbon;
  const textMesh = mk(trackGeo(mergeSourceParts(textDecals, [], true), 'geo:decals-text'), textMaterial, 'decals-text', 3);
  const accentsMesh = mk(
    trackGeo(mergeSourceParts(accentsParts, buildProceduralAccentBodyParts()), 'geo:accents'),
    accentMaterial,
    'body-accents',
    2,
  );
  const shadowPartsMesh = mk(
    trackGeo(mergeSourceParts([], buildProceduralShadowBodyParts()), 'geo:body-aero-cockpit'),
    shadowPartsMaterial,
    'body-aero-cockpit',
    0,
  );
  let steeringWheelGeo = trackGeo(buildSteeringWheelGeometry(geometryTier), 'geo:steering-wheel');
  const steeringWheelMesh = mk(
    steeringWheelGeo,
    steeringWheelMaterial,
    'steering-wheel',
    0,
  );
  steeringWheelMesh.position.set(
    STEERING_WHEEL_PIVOT[0] + uniforms.values.dFront,
    STEERING_WHEEL_PIVOT[1],
    STEERING_WHEEL_PIVOT[2],
  );
  const radiatorMesh = mk(trackGeo(buildRadiatorCoreGeometry(), 'geo:radiators'), radiatorMaterial, 'sidepod-radiators', 1);
  textMesh.castShadow = false;
  accentsMesh.castShadow = false;
  shadowPartsMesh.castShadow = true;
  steeringWheelMesh.castShadow = true;
  radiatorMesh.castShadow = false;

  const root = new Group();
  root.name = 'fs01-car-root';
  const bodyPivot = new Group();
  bodyPivot.name = 'fs01-body-pivot';
  bodyPivot.matrixAutoUpdate = true;
  root.add(bodyPivot);
  bodyPivot.add(
    shellPaint,
    shellPaintDeep,
    shellCarbon,
    textMesh,
    accentsMesh,
    shadowPartsMesh,
    steeringWheelMesh,
    radiatorMesh,
  );

  const suspension = createSuspensionAssembly({
    textures: assets.textures,
    materials: lib,
    lifecycle: lifecycle ?? null,
    uniforms,
    envNode,
    spec,
    geometryTier,
  });
  geometryBuilds += 15; // suspension geometries including CV boots & dedicated linkage rod cylinders (build-time only)
  bodyPivot.add(suspension.bodyGroup);
  root.add(suspension.roadGroup);

  // ---- FX anchors ---------------------------------------------------------------------------------------------
  const rotorR = suspension.getRotorGeometryRadius();
  const rotors: RotorAnchor[] = [0, 1, 2, 3].map(
    (i) =>
      ({
        wheelIndex: i as 0 | 1 | 2 | 3,
        position: [0, 0, 0],
        radius: rotorR,
        mesh: suspension.meshes.rotors,
      }) as RotorAnchor,
  );
  const skidRef = [REF_DIMS.xF - 0.56, REF_DIMS.xF - 1.38, REF_DIMS.xR + 1.12, REF_DIMS.xR + 0.5];
  const fxAnchors: CarFxAnchors = {
    rotors: rotors as unknown as CarFxAnchors['rotors'],
    skidBlocks: skidRef.map((x) => [x, 0.031, 0] as const),
    frontWingY: 0.105,
    rearWingY: 0.745,
    diffuserPos: [REF_DIMS.xR + 0.32, 0.095, 0],
  };
  const refreshAnchors = (): void => {
    const dR = uniforms.values.dRear;
    const blocks = fxAnchors.skidBlocks as unknown as [number, number, number][];
    for (let i = 0; i < skidRef.length; i += 1) {
      const p = deformVertexCPU(ZONE.bridge, [skidRef[i]!, 0.031, 0], spec).position;
      blocks[i] = [p[0], p[1], p[2]];
    }
    (fxAnchors as unknown as { diffuserPos: [number, number, number] }).diffuserPos = [REF_DIMS.xR + 0.32 + dR, 0.095, 0];
  };
  refreshAnchors();

  let lastView: ViewV3 | ViewportObserverState | null = null;
  let lockedSetup: Partial<TrackSetupRenderSnapshot> | null = options.initialSetup
    ? { ...options.initialSetup }
    : null;
  const defaultView = { xray: false, showTires: true, showParts: true, ...(options.initialView ?? {}) } as ViewV3;
  let opaqueBody =
    typeof options.initialView?.opaqueBody === 'boolean'
      ? options.initialView.opaqueBody
      : !Boolean(defaultView.xray);
  let forceLayers: ForceVisualizationLayers = {
    elasticLayer: Boolean(options.initialView?.elasticLayer),
    linkageLayer: Boolean(options.initialView?.linkageLayer),
  };

  const setXray = (fadeBody: boolean): void => {
    shellPaint.material = fadeBody ? xrayMaterials.paint : normalMaterials.paint;
    shellPaintDeep.material = fadeBody ? xrayMaterials.paintDeep : normalMaterials.paintDeep;
    shellCarbon.material = fadeBody ? xrayMaterials.carbon : normalMaterials.carbon;
    // R3-F28: deterministic layered renderOrder for the 3 co-origin X-Ray shells (inner carbon -> deep -> outer paint).
    shellCarbon.renderOrder = fadeBody ? 4 : 0;
    shellPaintDeep.renderOrder = fadeBody ? 5 : 0;
    shellPaint.renderOrder = fadeBody ? 6 : 0;
    textMesh.visible = !fadeBody;
    accentsMesh.visible = !fadeBody;
    shadowPartsMesh.visible = !fadeBody;
    steeringWheelMesh.visible = !fadeBody;
    radiatorMesh.visible = !fadeBody;
  };

  const syncBodyOpacity = (): void => {
    setXray(!opaqueBody);
    suspension.setBodyOpaque(opaqueBody);
  };

  const syncForceLayers = (): void => {
    suspension.setForceLayers(forceLayers);
  };

  const applyViewInternal = (
    view: Partial<Pick<ViewV3, 'xray' | 'showTires'>> &
      Partial<ForceVisualizationLayers> & { readonly opaqueBody?: boolean },
  ): void => {
    opaqueBody =
      typeof view.opaqueBody === 'boolean' ? view.opaqueBody : !Boolean(view.xray);
    if (typeof view.elasticLayer === 'boolean' || typeof view.linkageLayer === 'boolean') {
      forceLayers = {
        elasticLayer:
          typeof view.elasticLayer === 'boolean' ? view.elasticLayer : forceLayers.elasticLayer,
        linkageLayer:
          typeof view.linkageLayer === 'boolean' ? view.linkageLayer : forceLayers.linkageLayer,
      };
    }
    setXray(!opaqueBody);
    suspension.applyView({
      xray: !opaqueBody,
      opaqueBody,
      elasticLayer: forceLayers.elasticLayer,
      linkageLayer: forceLayers.linkageLayer,
      showTires: view.showTires !== false,
    });
  };
  applyViewInternal(defaultView);

  const bodyQ = new Quaternion();
  const aeroDeltaScratch: [number, number] = [0, 0];
  const off = {
    bodyPos: CORE_FRAME_OFFSETS['body_pos'] ?? 5,
    bodyQuat: CORE_FRAME_OFFSETS['body_quat'] ?? 8,
    wheelPos: CORE_FRAME_OFFSETS['wheel_pos'] ?? 22,
  };

  const handle: CarAssembly = {
    root,
    bodyPivot,
    deformHooks: hooks,
    fxAnchors,
    hooks,
    uniforms,
    sourceParts,
    suspension,
    bodyMeshes: {
      shellPaint,
      shellPaintDeep,
      shellCarbon,
      textDecals: textMesh,
      accents: accentsMesh,
      shadowParts: shadowPartsMesh,
      steeringWheel: steeringWheelMesh,
      radiators: radiatorMesh,
    },
    get spec() {
      return spec;
    },
    get view() {
      return lastView;
    },
    updateDims(next: SpecV3): void {
      updateDimsCalls += 1;
      spec = next;
      uniforms.update(next);
      steeringWheelMesh.position.set(
        STEERING_WHEEL_PIVOT[0] + uniforms.values.dFront,
        STEERING_WHEEL_PIVOT[1],
        STEERING_WHEEL_PIVOT[2],
      );
      suspension.updateDims(next);
      refreshAnchors();
    },
    setTrackGeometry(snapshot: TrackGeometrySnapshot): void {
      lockedSetup = {
        fuelMass: snapshot.setup.fuelMass,
        frontWeightPct: snapshot.setup.frontWeightPct,
        cgHeight: snapshot.setup.cgHeight,
        cgLateral: snapshot.setup.cgLateral,
        arbFront: snapshot.setup.arbFront,
        arbRear: snapshot.setup.arbRear,
        tireCompound: snapshot.setup.tireCompound,
      };
      this.updateDims({ ...snapshot.spec });
      suspension.setCompoundColor(compoundColorHex(lockedSetup.tireCompound ?? 'C3'));
    },
    applyFrame(
      core: Float64Array,
      extension: Float64Array,
      source?: CarFrameSetupSource | RigConfigV3,
    ): void {
      bodyPivot.position.set(core[off.bodyPos] ?? 0, core[off.bodyPos + 1] ?? 0, core[off.bodyPos + 2] ?? 0);
      // frame quaternion order [w,x,y,z] -> three (x,y,z,w)
      bodyQ.set(core[off.bodyQuat + 1] ?? 0, core[off.bodyQuat + 2] ?? 0, core[off.bodyQuat + 3] ?? 0, core[off.bodyQuat] ?? 1);
      if (bodyQ.lengthSq() < 1e-12) bodyQ.identity();
      bodyPivot.quaternion.copy(bodyQ.normalize());
      bodyPivot.updateMatrix();
      decodeAeroFlapDeltaRad(core, extension, aeroDeltaScratch);
      uniforms.update(spec, aeroDeltaScratch);

      // Derive steering wheel angle purely from solved front wheel quaternions relative to body_quat
      // (zero dependency on uncommitted draft config.input.steerDeg).
      const rawSteerRad = extractFrontSteerRadFromFrame(core);
      const clampedSteerRad = Math.max(-MAX_STEERING_RAD, Math.min(MAX_STEERING_RAD, rawSteerRad));
      steeringWheelMesh.rotation.x = -clampedSteerRad * STEERING_WHEEL_RATIO;

      const activeSetup =
        source && typeof source === 'object' && 'setup' in source && source.setup
          ? source.setup
          : lockedSetup;
      suspension.setCompoundColor(compoundColorHex(activeSetup?.tireCompound ?? 'C3'));
      suspension.applyFrame(core, extension, bodyPivot.matrix, activeSetup ?? null);
      for (let i = 0; i < 4; i += 1) {
        const pos = rotors[i]!.position as unknown as [number, number, number];
        pos[0] = core[off.wheelPos + i * 3] ?? 0;
        pos[1] = core[off.wheelPos + i * 3 + 1] ?? 0;
        pos[2] = core[off.wheelPos + i * 3 + 2] ?? 0;
      }
    },
    applyView(view: ViewV3 | ViewportObserverState): void {
      lastView = view;
      applyViewInternal(view);
    },
    setGeometryTier(nextTier: GeometryTier): void {
      if (nextTier === geometryTier) return;
      geometryTier = nextTier;
      const oldSteering = steeringWheelGeo;
      steeringWheelGeo = trackGeo(buildSteeringWheelGeometry(nextTier), `geo:steering-wheel:${nextTier}`);
      steeringWheelMesh.geometry = steeringWheelGeo;
      releaseOwned(oldSteering);
      suspension.setGeometryTier(nextTier);
    },
    getGeometryTier(): GeometryTier {
      return geometryTier;
    },
    setForceLayers(layers: Partial<ForceVisualizationLayers>): void {
      forceLayers = {
        elasticLayer: layers.elasticLayer ?? forceLayers.elasticLayer,
        linkageLayer: layers.linkageLayer ?? forceLayers.linkageLayer,
      };
      syncForceLayers();
    },
    getForceLayers(): ForceVisualizationLayers {
      return { ...forceLayers };
    },
    setBodyOpaque(opaque: boolean): void {
      opaqueBody = Boolean(opaque);
      syncBodyOpacity();
    },
    getBodyOpaque(): boolean {
      return opaqueBody;
    },
    getLinkageForces() {
      return suspension.getLinkageForces();
    },
    getDrawCallEstimate() {
      const saved = lastView;
      const prevOpaque = opaqueBody;
      const prevLayers = { ...forceLayers };
      const wasTires = suspension.meshes.tyres.visible;
      forceLayers = { elasticLayer: false, linkageLayer: false };
      applyViewInternal({ xray: false, opaqueBody: true, showTires: true });
      const normal = countVisibleDrawCalls(root);
      applyViewInternal({ xray: true, opaqueBody: false, showTires: true });
      const xray = countVisibleDrawCalls(root);
      const breakdown: Record<string, number> = {};
      applyViewInternal({ xray: true, opaqueBody: false, showTires: true });
      root.traverseVisible((o: any) => {
        if (o.isMesh) breakdown[`xray:${o.name}`] = 1;
      });
      applyViewInternal({ xray: false, opaqueBody: true, showTires: true });
      root.traverseVisible((o: any) => {
        if (o.isMesh) breakdown[o.name] = 1;
      });
      opaqueBody = prevOpaque;
      forceLayers = prevLayers;
      syncBodyOpacity();
      syncForceLayers();
      suspension.meshes.tyres.visible = wasTires;
      suspension.meshes.rims.visible = wasTires;
      void saved;
      return { normal, xray, breakdown };
    },
    getMechanicsPoints(): CarMechanicsPoints {
      return suspension.getMechanicsPoints(spec);
    },
    getBuildStats(): CarBuildStats {
      return { geometryBuilds, updateDimsCalls, raycasterCalls: 0, uniformWrites: uniforms.writeCount };
    },
    getDrawCalls(): number {
      return countVisibleDrawCalls(root);
    },
    dispose(): void {
      suspension.dispose();
      root.removeFromParent();
      for (const r of owned) {
        if (lifecycle) lifecycle.disposeResource(r);
        else r.dispose?.();
      }
      owned.clear();
    },
  };
  void ZONE;
  return handle;
}
