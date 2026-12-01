import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import type {
  LifecycleTrackerLike,
  LoadedR2Assets,
  ManifestArtifact,
  ManifestAtlasRegion,
  ManifestNode,
  ManifestV1,
  ParsedStudioEnv,
  TextureName,
  TextureWrapMode,
} from './types';

export const STUDIO_ENV_MAGIC = 'FS01ENV1';
export const STUDIO_ENV_WIDTH = 768;
export const STUDIO_ENV_HEIGHT = 1024;
export const STUDIO_ENV_CUBEUV_BYTES = STUDIO_ENV_WIDTH * STUDIO_ENV_HEIGHT * 4 * 2; // 6,291,456 B
export const STUDIO_ENV_SH9_FLOATS = 27; // 9 x vec3
export const STUDIO_ENV_SH9_BYTES = STUDIO_ENV_SH9_FLOATS * 4; // 108 B
export const STUDIO_ENV_MAX_MIP = 8;

export const EXPECTED_TEXTURE_NAMES: readonly TextureName[] = [
  'asphalt',
  'provingGround',
  'carbon',
  'carbonBump',
  'rubber',
  'rubberBump',
  'brakeRotor',
  'tyreSidewall',
  'tyreSidewallSub',
  'floor',
  'floorGlow',
  'shadow',
  'baseGauge',
  'torsionStripe',
  'vernierDial',
  'steeringOled',
  'radiatorCore',
  'decalAtlas',
  'carbonNormal',
  'carbonPbr',
] as const;

const FORBIDDEN_CDN_HOSTS = new Set([
  'unpkg.com',
  'cdn.jsdelivr.net',
  'cdnjs.cloudflare.com',
  'esm.sh',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
]);

/**
 * Ensures all R2 asset URLs remain strictly local/same-origin with no CDN or traversal.
 */
export function resolveLocalAssetUrl(baseUrl: string, relativePath: string): string {
  if (!relativePath || relativePath.includes('..') || relativePath.startsWith('//')) {
    throw new Error(`Unsafe asset path rejected: ${relativePath}`);
  }
  if (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(relativePath)) {
    throw new Error(`Absolute/external asset URL forbidden by R2 contract: ${relativePath}`);
  }

  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  const cleanRel = relativePath.startsWith('/') ? relativePath.slice(1) : relativePath;
  const resolved = `${normalizedBase}${cleanRel}`;

  if (/^https?:\/\//i.test(resolved)) {
    const parsed = new URL(resolved);
    if (FORBIDDEN_CDN_HOSTS.has(parsed.hostname.toLowerCase())) {
      throw new Error(`External CDN host forbidden: ${parsed.hostname}`);
    }
    if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
      if (parsed.origin !== window.location.origin) {
        throw new Error(`Cross-origin asset URL forbidden: ${resolved}`);
      }
    }
  }
  return resolved;
}

function mapWrapMode(mode: TextureWrapMode | undefined): number {
  switch (mode) {
    case 'repeat':
      return THREE.RepeatWrapping;
    case 'mirrored-repeat':
      return THREE.MirroredRepeatWrapping;
    case 'clamp-to-edge':
    default:
      return THREE.ClampToEdgeWrapping;
  }
}

/**
 * Decompresses gzip-compressed bytes using browser/Node 22 native DecompressionStream('gzip').
 */
export async function decompressGzipBytes(
  compressed: ArrayBuffer | Uint8Array,
): Promise<Uint8Array> {
  const inputBytes =
    compressed instanceof Uint8Array ? compressed : new Uint8Array(compressed);

  if (typeof DecompressionStream !== 'undefined') {
    const stream = new Blob([inputBytes as BlobPart]).stream().pipeThrough(
      new DecompressionStream('gzip'),
    );
    const ab = await new Response(stream).arrayBuffer();
    return new Uint8Array(ab);
  }

  throw new Error('DecompressionStream("gzip") is unavailable in this runtime');
}

/**
 * Parses decompressed FS01ENV1 binary payload into CubeUV RGBA16F texels and Float32LE SH9.
 */
export function parseStudioEnvBinary(decompressed: Uint8Array): ParsedStudioEnv {
  if (decompressed.byteLength < 12) {
    throw new Error(`Invalid studio-env payload length: ${decompressed.byteLength}`);
  }

  const magic = String.fromCharCode(
    decompressed[0]!,
    decompressed[1]!,
    decompressed[2]!,
    decompressed[3]!,
    decompressed[4]!,
    decompressed[5]!,
    decompressed[6]!,
    decompressed[7]!,
  );
  if (magic !== STUDIO_ENV_MAGIC) {
    throw new Error(`Invalid studio-env magic: expected ${STUDIO_ENV_MAGIC}, got ${magic}`);
  }

  const view = new DataView(
    decompressed.buffer,
    decompressed.byteOffset,
    decompressed.byteLength,
  );
  const headerLength = view.getUint32(8, true);
  const headerStart = 12;
  const headerEnd = headerStart + headerLength;
  if (headerEnd > decompressed.byteLength) {
    throw new Error(`studio-env header length out of bounds: ${headerLength}`);
  }

  const headerJson = new TextDecoder('utf-8').decode(
    decompressed.subarray(headerStart, headerEnd),
  );
  const header = JSON.parse(headerJson) as Record<string, unknown>;

  const dataStart = (headerEnd + 3) & ~3;
  const expectedTailBytes = STUDIO_ENV_CUBEUV_BYTES + STUDIO_ENV_SH9_BYTES;
  if (dataStart + expectedTailBytes > decompressed.byteLength) {
    throw new Error(
      `studio-env payload truncated: need ${dataStart + expectedTailBytes} bytes, got ${decompressed.byteLength}`,
    );
  }

  // Copy into aligned typed arrays via Uint16Array bulk copy on little-endian hosts (R3-F30)
  // so Float16 DataTexture upload avoids per-texel DataView overhead and alignment faults.
  const texelCount = STUDIO_ENV_WIDTH * STUDIO_ENV_HEIGHT * 4;
  const hostLittleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
  const absDataOffset = decompressed.byteOffset + dataStart;
  let cubeUvHalfFloatData: Uint16Array;
  if (hostLittleEndian && (absDataOffset & 1) === 0) {
    cubeUvHalfFloatData = new Uint16Array(texelCount);
    cubeUvHalfFloatData.set(new Uint16Array(decompressed.buffer, absDataOffset, texelCount));
  } else if (hostLittleEndian) {
    const alignedCopy = decompressed.slice(dataStart, dataStart + STUDIO_ENV_CUBEUV_BYTES);
    cubeUvHalfFloatData = new Uint16Array(
      alignedCopy.buffer,
      alignedCopy.byteOffset,
      texelCount,
    );
  } else {
    cubeUvHalfFloatData = new Uint16Array(texelCount);
    for (let i = 0; i < texelCount; i += 1) {
      cubeUvHalfFloatData[i] = view.getUint16(dataStart + i * 2, true);
    }
  }

  const shOffset = dataStart + STUDIO_ENV_CUBEUV_BYTES;
  const absShOffset = decompressed.byteOffset + shOffset;
  let sh9Coefficients: Float32Array;
  if (hostLittleEndian && (absShOffset & 3) === 0) {
    sh9Coefficients = new Float32Array(STUDIO_ENV_SH9_FLOATS);
    sh9Coefficients.set(new Float32Array(decompressed.buffer, absShOffset, STUDIO_ENV_SH9_FLOATS));
  } else {
    sh9Coefficients = new Float32Array(STUDIO_ENV_SH9_FLOATS);
    for (let i = 0; i < STUDIO_ENV_SH9_FLOATS; i += 1) {
      sh9Coefficients[i] = view.getFloat32(shOffset + i * 4, true);
    }
  }

  const sh9Vectors: [number, number, number][] = [];
  for (let band = 0; band < 9; band += 1) {
    sh9Vectors.push([
      sh9Coefficients[band * 3]!,
      sh9Coefficients[band * 3 + 1]!,
      sh9Coefficients[band * 3 + 2]!,
    ]);
  }

  return {
    header,
    width: STUDIO_ENV_WIDTH,
    height: STUDIO_ENV_HEIGHT,
    cubeUvMaxMip: STUDIO_ENV_MAX_MIP,
    cubeUvTexelWidth: 1 / STUDIO_ENV_WIDTH,
    cubeUvTexelHeight: 1 / STUDIO_ENV_HEIGHT,
    cubeUvHalfFloatData,
    sh9Coefficients,
    sh9Vectors,
  };
}

/**
 * Builds the Three.js r180 DataTexture for studio-env.bin obeying §12.1 webgpuConsumer rules.
 * MUST NOT be assigned directly to scene.environment or material.envMap (PMREMNode flips Y).
 */
export function createStudioEnvDataTexture(parsed: ParsedStudioEnv): any {
  const texture = new THREE.DataTexture(
    parsed.cubeUvHalfFloatData,
    parsed.width,
    parsed.height,
    THREE.RGBAFormat,
    THREE.HalfFloatType,
  );
  texture.colorSpace = THREE.LinearSRGBColorSpace;
  texture.mapping = THREE.CubeUVReflectionMapping;
  texture.flipY = false;
  texture.generateMipmaps = false;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.isPMREMTexture = true;
  texture.userData = {
    ...texture.userData,
    forbidPMREMNode: true,
    orientation: 'world-y-up',
    cubeUvTexelWidth: parsed.cubeUvTexelWidth,
    cubeUvTexelHeight: parsed.cubeUvTexelHeight,
    cubeUvMaxMip: parsed.cubeUvMaxMip,
  };
  texture.needsUpdate = true;
  return texture;
}

export function validateManifestV1(manifest: ManifestV1): void {
  if (!manifest || typeof manifest !== 'object') {
    throw new Error('Invalid manifest.v1.json: root must be an object');
  }
  if (!Array.isArray(manifest.artifacts) || !Array.isArray(manifest.nodes)) {
    throw new Error('Invalid manifest.v1.json: missing artifacts or nodes arrays');
  }
  const artifactNames = new Set(manifest.artifacts.map((a) => a.name));
  if (!artifactNames.has('fs01-2026-car')) {
    throw new Error('Invalid manifest.v1.json: missing fs01-2026-car mesh artifact');
  }
  if (!artifactNames.has('studio-env')) {
    throw new Error('Invalid manifest.v1.json: missing studio-env artifact');
  }
  for (const texName of EXPECTED_TEXTURE_NAMES) {
    if (!artifactNames.has(texName)) {
      throw new Error(`Invalid manifest.v1.json: missing expected texture ${texName}`);
    }
  }
}

const HIGH_DETAIL_ANISOTROPY_TEXTURES = new Set<string>([
  'asphalt',
  'provingGround',
  'carbon',
  'carbonNormal',
  'carbonPbr',
  'carbonBump',
  'decalAtlas',
  'baseGauge',
  'floor',
  'rubber',
  'rubberBump',
  'tyreSidewall',
  'tyreSidewallSub',
  'brakeRotor',
  'radiatorCore',
  'steeringOled',
  'torsionStripe',
  'vernierDial',
]);

export function applyManifestTextureMetadata(
  texture: any,
  artifact: ManifestArtifact,
): any {
  texture.colorSpace = artifact.sRGB
    ? THREE.SRGBColorSpace
    : THREE.LinearSRGBColorSpace;
  texture.flipY = false;
  texture.wrapS = mapWrapMode(artifact.sampler?.wrapS);
  texture.wrapT = mapWrapMode(artifact.sampler?.wrapT);
  if (artifact.sampler?.repeat) {
    texture.repeat.set(artifact.sampler.repeat[0], artifact.sampler.repeat[1]);
  } else {
    texture.repeat.set(1, 1);
  }
  const hasRepeat =
    Boolean(artifact.sampler?.repeat) &&
    ((artifact.sampler!.repeat![0] ?? 1) > 1 || (artifact.sampler!.repeat![1] ?? 1) > 1);
  const isHighDetail =
    HIGH_DETAIL_ANISOTROPY_TEXTURES.has(artifact.name) ||
    hasRepeat ||
    Boolean(artifact.isNormalMap);
  texture.anisotropy = isHighDetail ? 8 : 4;
  texture.userData = {
    ...texture.userData,
    manifestName: artifact.name,
    texelOrigin: artifact.texelOrigin ?? 'top-left',
    isNormalMap: Boolean(artifact.isNormalMap),
    pbrEncoding: artifact.pbrEncoding ?? null,
    normalYConvention: artifact.normalYConvention ?? null,
  };
  texture.needsUpdate = true;
  return texture;
}

export interface LoadR2AssetsOptions {
  readonly assetBaseUrl?: string;
  readonly basisTranscoderPath?: string;
  readonly renderer?: any;
  readonly lifecycle?: LifecycleTrackerLike;
  readonly fetcher?: (url: string) => Promise<ArrayBuffer>;
  readonly preferPortableDesktopCompression?: boolean;
}

export interface Ktx2WorkerConfig {
  astcSupported: boolean;
  astcHDRSupported: boolean;
  etc1Supported: boolean;
  etc2Supported: boolean;
  dxtSupported: boolean;
  bptcSupported: boolean;
  pvrtcSupported: boolean;
}

/**
 * On desktop GPUs supporting BC7/DXT (bptc + dxt), prefer BC formats over mobile-only
 * ASTC/ETC2 so textures transcoded during WebGPU init remain 100% valid after
 * `setRenderBackend('webgl2')` on ANGLE/Vulkan.
 */
export function normalizeKtx2WorkerConfig(
  config: Ktx2WorkerConfig,
  preferPortableDesktopCompression = true,
): Ktx2WorkerConfig {
  if (preferPortableDesktopCompression && config.bptcSupported && config.dxtSupported) {
    return {
      astcSupported: false,
      astcHDRSupported: false,
      etc1Supported: false,
      etc2Supported: false,
      dxtSupported: true,
      bptcSupported: true,
      pvrtcSupported: false,
    };
  }
  return { ...config };
}

async function defaultFetchArrayBuffer(url: string): Promise<ArrayBuffer> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch R2 asset ${url}: HTTP ${response.status}`);
  }
  return response.arrayBuffer();
}

/**
 * Controlled local-only R2 asset loader.
 * Zero CDN calls, zero Canvas2D texture baking, zero runtime PMREMGenerator.
 */
export async function loadR2Assets(options: LoadR2AssetsOptions = {}): Promise<LoadedR2Assets> {
  const assetBaseUrl = options.assetBaseUrl ?? '/assets';
  const basisTranscoderPath = options.basisTranscoderPath ?? `${assetBaseUrl.replace(/\/$/, '')}/basis/`;
  const fetchBytes = options.fetcher ?? defaultFetchArrayBuffer;
  const lifecycle = options.lifecycle;

  const manifestUrl = resolveLocalAssetUrl(assetBaseUrl, 'manifest.v1.json');
  const manifestBuffer = await fetchBytes(manifestUrl);
  const manifest = JSON.parse(new TextDecoder('utf-8').decode(manifestBuffer)) as ManifestV1;
  validateManifestV1(manifest);

  const manifestByNodeName = new Map<string, ManifestNode>();
  for (const node of manifest.nodes) {
    manifestByNodeName.set(node.name, node);
  }

  const manifestByArtifactName = new Map<string, ManifestArtifact>();
  for (const artifact of manifest.artifacts) {
    manifestByArtifactName.set(artifact.name, artifact);
  }

  const atlasRegions = new Map<string, ManifestAtlasRegion>();
  const decalAtlasArtifact = manifestByArtifactName.get('decalAtlas');
  if (decalAtlasArtifact?.atlas?.regions) {
    for (const region of decalAtlasArtifact.atlas.regions) {
      atlasRegions.set(region.name, region);
    }
  }

  const carArtifact = manifestByArtifactName.get('fs01-2026-car')!;
  const envArtifact = manifestByArtifactName.get('studio-env')!;

  const disposeAssetItem = (item: any): void => {
    if (!item || typeof item !== 'object') return;
    if (lifecycle) {
      lifecycle.disposeTrackedOrDirect(item);
    } else if (typeof item.dispose === 'function') {
      try {
        item.dispose();
      } catch {
        // Best-effort cleanup during rollback/teardown.
      }
    }
  };

  const disposeGltfScene = (sceneRoot: any): void => {
    if (!sceneRoot || typeof sceneRoot.traverse !== 'function') return;
    const collected: any[] = [];
    sceneRoot.traverse((obj: any) => {
      if (obj.geometry) collected.push(obj.geometry);
      if (obj.material) {
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const mat of mats) {
          if (!mat) continue;
          collected.push(mat);
          if (mat.map) collected.push(mat.map);
          if (mat.normalMap) collected.push(mat.normalMap);
          if (mat.roughnessMap) collected.push(mat.roughnessMap);
          if (mat.metalnessMap) collected.push(mat.metalnessMap);
          if (mat.aoMap) collected.push(mat.aoMap);
          if (mat.emissiveMap) collected.push(mat.emissiveMap);
        }
      }
    });
    for (let i = collected.length - 1; i >= 0; i -= 1) {
      disposeAssetItem(collected[i]);
    }
  };

  let carGltf: any = null;
  let parsedEnv: ParsedStudioEnv | null = null;
  let envTexture: any = null;
  const texturesRecord: Partial<Record<TextureName, any>> = {};
  const createdTextures: any[] = [];
  let ktx2Loader: any = null;

  try {
    // 1. Load GLB with MeshoptDecoder
    await MeshoptDecoder.ready;
    const gltfLoader = new GLTFLoader();
    gltfLoader.setMeshoptDecoder(MeshoptDecoder);
    const glbUrl = resolveLocalAssetUrl(assetBaseUrl, carArtifact.url);
    const glbBuffer = await fetchBytes(glbUrl);
    carGltf = await gltfLoader.parseAsync(glbBuffer, assetBaseUrl);
    if (lifecycle && carGltf.scene) {
      lifecycle.trackObjectTree(carGltf.scene, 'r2:carGltf');
    }

    // 2. Load studio-env.bin (DecompressionStream + FS01ENV1 -> CubeUV DataTexture + SH9)
    const envUrl = resolveLocalAssetUrl(assetBaseUrl, envArtifact.url);
    const envCompressed = await fetchBytes(envUrl);
    const envDecompressed = await decompressGzipBytes(envCompressed);
    parsedEnv = parseStudioEnvBinary(envDecompressed);
    envTexture = createStudioEnvDataTexture(parsedEnv);
    if (lifecycle) {
      lifecycle.trackTexture(envTexture, 'r2:studio-env');
    }

    // 3. Load all 20 .ktx2 textures via local KTX2Loader
    ktx2Loader = new KTX2Loader();
    ktx2Loader.setTranscoderPath(basisTranscoderPath);
    if (options.renderer) {
      if (typeof ktx2Loader.detectSupportAsync === 'function' && options.renderer.isWebGPURenderer) {
        await ktx2Loader.detectSupportAsync(options.renderer);
      } else {
        ktx2Loader.detectSupport(options.renderer);
      }
      ktx2Loader.workerConfig = normalizeKtx2WorkerConfig(
        ktx2Loader.workerConfig as Ktx2WorkerConfig,
        options.preferPortableDesktopCompression ?? true,
      );
    } else {
      // Headless/pre-init fallback config when no GPU device is attached yet.
      ktx2Loader.workerConfig = normalizeKtx2WorkerConfig({
        astcSupported: false,
        astcHDRSupported: false,
        etc1Supported: false,
        etc2Supported: false,
        dxtSupported: true,
        bptcSupported: true,
        pvrtcSupported: false,
      });
    }

    const textureArtifacts = EXPECTED_TEXTURE_NAMES.map((name) => {
      const artifact = manifestByArtifactName.get(name);
      if (!artifact) {
        throw new Error(`Missing texture artifact in manifest: ${name}`);
      }
      return artifact;
    });

    const settled = await Promise.allSettled(
      textureArtifacts.map(async (artifact) => {
        const texUrl = resolveLocalAssetUrl(assetBaseUrl, artifact.url);
        const texBytes = await fetchBytes(texUrl);
        const tex = await new Promise<any>((resolve, reject) => {
          ktx2Loader.parse(texBytes, resolve, reject);
        });
        applyManifestTextureMetadata(tex, artifact);
        if (lifecycle) {
          lifecycle.trackTexture(tex, `r2:${artifact.name}`);
        }
        createdTextures.push(tex);
        texturesRecord[artifact.name as TextureName] = tex;
      }),
    );

    const firstRejection = settled.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (firstRejection) {
      throw firstRejection.reason;
    }
  } catch (err) {
    // Roll back everything created during this load attempt in reverse order.
    for (let i = createdTextures.length - 1; i >= 0; i -= 1) {
      disposeAssetItem(createdTextures[i]);
    }
    if (envTexture) {
      disposeAssetItem(envTexture);
    }
    if (carGltf?.scene) {
      disposeGltfScene(carGltf.scene);
    }
    throw err;
  } finally {
    ktx2Loader?.dispose?.();
  }

  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (let i = EXPECTED_TEXTURE_NAMES.length - 1; i >= 0; i -= 1) {
      const name = EXPECTED_TEXTURE_NAMES[i]!;
      disposeAssetItem(texturesRecord[name]);
    }
    disposeAssetItem(envTexture);
    disposeGltfScene(carGltf?.scene);
  };

  return {
    manifest,
    manifestByNodeName,
    manifestByArtifactName,
    atlasRegions,
    carGltf,
    textures: texturesRecord as Readonly<Record<TextureName, any>>,
    studioEnv: {
      ...parsedEnv!,
      texture: envTexture,
    },
    dispose,
  };
}
