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
export const STUDIO_ENV_WIDTH = 1536;
export const STUDIO_ENV_HEIGHT = 2048;
export const STUDIO_ENV_CUBEUV_BYTES = STUDIO_ENV_WIDTH * STUDIO_ENV_HEIGHT * 4 * 2; // 25,165,824 B
export const STUDIO_ENV_SH9_FLOATS = 27; // 9 x vec3
export const STUDIO_ENV_SH9_BYTES = STUDIO_ENV_SH9_FLOATS * 4; // 108 B
export const STUDIO_ENV_MAX_MIP = 9;

export const EXPECTED_TEXTURE_NAMES: readonly TextureName[] = [
  'asphalt',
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

  const dims = header.textureDimensions as { width?: number; height?: number } | undefined;
  const width =
    typeof dims?.width === 'number' && Number.isInteger(dims.width) && dims.width > 0
      ? dims.width
      : STUDIO_ENV_WIDTH;
  const height =
    typeof dims?.height === 'number' && Number.isInteger(dims.height) && dims.height > 0
      ? dims.height
      : STUDIO_ENV_HEIGHT;
  const webgpuConsumer = header.webgpuConsumer as { cubeUvMaxMip?: number } | undefined;
  const cubeSize = Math.max(16, Math.round(height / 4));
  const inferredMaxMip = Math.round(Math.log2(cubeSize));
  const cubeUvMaxMip =
    typeof webgpuConsumer?.cubeUvMaxMip === 'number' && Number.isInteger(webgpuConsumer.cubeUvMaxMip)
      ? webgpuConsumer.cubeUvMaxMip
      : inferredMaxMip;
  const cubeUvBytes = width * height * 4 * 2;

  const dataStart = (headerEnd + 3) & ~3;
  const expectedTailBytes = cubeUvBytes + STUDIO_ENV_SH9_BYTES;
  if (dataStart + expectedTailBytes > decompressed.byteLength) {
    throw new Error(
      `studio-env payload truncated: need ${dataStart + expectedTailBytes} bytes, got ${decompressed.byteLength}`,
    );
  }

  // Copy into aligned typed arrays via Uint16Array bulk copy on little-endian hosts (R3-F30)
  // so Float16 DataTexture upload avoids per-texel DataView overhead and alignment faults.
  const texelCount = width * height * 4;
  const hostLittleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
  const absDataOffset = decompressed.byteOffset + dataStart;
  let cubeUvHalfFloatData: Uint16Array;
  if (hostLittleEndian && (absDataOffset & 1) === 0) {
    cubeUvHalfFloatData = new Uint16Array(texelCount);
    cubeUvHalfFloatData.set(new Uint16Array(decompressed.buffer, absDataOffset, texelCount));
  } else if (hostLittleEndian) {
    const alignedCopy = decompressed.slice(dataStart, dataStart + cubeUvBytes);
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

  const shOffset = dataStart + cubeUvBytes;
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
    width,
    height,
    cubeUvMaxMip,
    cubeUvTexelWidth: 1 / width,
    cubeUvTexelHeight: 1 / height,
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
  readonly fetcher?: (url: string, signal?: AbortSignal) => Promise<ArrayBuffer>;
  readonly preferPortableDesktopCompression?: boolean;
  readonly signal?: AbortSignal;
  readonly ktx2Concurrency?: number;
  readonly ktx2TimeoutMs?: number;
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

const MAX_SHARED_KTX2_LOADERS = 4;
const DEFAULT_KTX2_TRANSCODE_TIMEOUT_MS = 20_000;
interface SharedKtx2LoaderEntry {
  readonly key: string;
  readonly loader: any;
  inFlight: number;
  fatalError: Error | null;
  readonly abortWaiters: Set<(err: Error) => void>;
}
const sharedKtx2Loaders = new Map<string, SharedKtx2LoaderEntry>();

function failSharedKtx2LoaderEntry(entry: SharedKtx2LoaderEntry, error: Error): void {
  if (!entry.fatalError) {
    entry.fatalError = error;
  }
  if (sharedKtx2Loaders.get(entry.key) === entry) {
    sharedKtx2Loaders.delete(entry.key);
  }
  const waiters = Array.from(entry.abortWaiters);
  entry.abortWaiters.clear();
  for (const notify of waiters) {
    try {
      notify(entry.fatalError);
    } catch {
      // Ignore secondary waiter callback failures.
    }
  }
  try {
    entry.loader?.dispose?.();
  } catch {
    // Best-effort worker pool teardown.
  }
}

function attachKtx2WorkerPoolErrorGuard(entry: SharedKtx2LoaderEntry): void {
  const pool = entry.loader?.workerPool;
  if (!pool || typeof pool.setWorkerCreator !== 'function') {
    return;
  }
  const origSetWorkerCreator = pool.setWorkerCreator.bind(pool);
  pool.setWorkerCreator = (workerCreator: () => any) => {
    origSetWorkerCreator(() => {
      const worker = workerCreator();
      if (worker && typeof worker.addEventListener === 'function') {
        worker.addEventListener('error', (event: any) => {
          const detail =
            (typeof event?.message === 'string' && event.message.trim().length > 0
              ? event.message.trim()
              : event?.error instanceof Error
                ? event.error.message
                : '') || 'worker execution error';
          failSharedKtx2LoaderEntry(
            entry,
            new Error(`KTX2 transcoder worker failed: ${detail}`),
          );
        });
        worker.addEventListener('messageerror', () => {
          failSharedKtx2LoaderEntry(
            entry,
            new Error('KTX2 transcoder worker message deserialization failed'),
          );
        });
      }
      return worker;
    });
  };
}

function readWebGlCompressedTextureConfig(
  extSource: { has?: (name: string) => boolean; get?: (name: string) => any } | null | undefined,
  gl: { getExtension?: (name: string) => any } | null | undefined,
): Ktx2WorkerConfig | null {
  if (extSource && typeof extSource.has === 'function') {
    const hasAstc = Boolean(extSource.has('WEBGL_compressed_texture_astc'));
    const astcExt = hasAstc ? extSource.get?.('WEBGL_compressed_texture_astc') : null;
    const profiles = astcExt?.getSupportedProfiles?.();
    return {
      astcSupported: hasAstc,
      astcHDRSupported: Boolean(Array.isArray(profiles) && profiles.includes('hdr')),
      etc1Supported: Boolean(extSource.has('WEBGL_compressed_texture_etc1')),
      etc2Supported: Boolean(extSource.has('WEBGL_compressed_texture_etc')),
      dxtSupported: Boolean(extSource.has('WEBGL_compressed_texture_s3tc')),
      bptcSupported: Boolean(extSource.has('EXT_texture_compression_bptc')),
      pvrtcSupported: Boolean(
        extSource.has('WEBGL_compressed_texture_pvrtc') ||
          extSource.has('WEBKIT_WEBGL_compressed_texture_pvrtc'),
      ),
    };
  }
  if (gl && typeof gl.getExtension === 'function') {
    const astcExt = gl.getExtension('WEBGL_compressed_texture_astc');
    const profiles = astcExt?.getSupportedProfiles?.();
    return {
      astcSupported: Boolean(astcExt),
      astcHDRSupported: Boolean(Array.isArray(profiles) && profiles.includes('hdr')),
      etc1Supported: Boolean(gl.getExtension('WEBGL_compressed_texture_etc1')),
      etc2Supported: Boolean(gl.getExtension('WEBGL_compressed_texture_etc')),
      dxtSupported: Boolean(gl.getExtension('WEBGL_compressed_texture_s3tc')),
      bptcSupported: Boolean(gl.getExtension('EXT_texture_compression_bptc')),
      pvrtcSupported: Boolean(
        gl.getExtension('WEBGL_compressed_texture_pvrtc') ||
          gl.getExtension('WEBKIT_WEBGL_compressed_texture_pvrtc'),
      ),
    };
  }
  return null;
}

/**
 * Detects KTX2 transcoder compression support for the ACTUAL underlying GPU backend (`VIEW-05`):
 * - On WebGL2 (including `THREE.WebGPURenderer` running on `WebGLBackend`), independently probes
 *   `WEBGL_compressed_texture_s3tc` (`dxtSupported`) and `EXT_texture_compression_bptc`
 *   (`bptcSupported`), preventing S3TC-only devices from advertising BC7/BPTC.
 * - Only on a true native WebGPU backend sets both `dxtSupported` and `bptcSupported` from
 *   `texture-compression-bc`.
 */
export async function detectKtx2WorkerConfig(
  renderer: any,
  preferPortableDesktopCompression = true,
): Promise<Ktx2WorkerConfig> {
  if (!renderer) {
    return normalizeKtx2WorkerConfig(
      {
        astcSupported: false,
        astcHDRSupported: false,
        etc1Supported: false,
        etc2Supported: false,
        dxtSupported: true,
        bptcSupported: true,
        pvrtcSupported: false,
      },
      preferPortableDesktopCompression,
    );
  }

  if (
    renderer.isWebGPURenderer === true &&
    typeof renderer.hasInitialized === 'function' &&
    !renderer.hasInitialized() &&
    typeof renderer.init === 'function'
  ) {
    await renderer.init();
  }

  const backend = renderer.backend;
  const rawGl =
    backend?.gl ??
    (renderer.isWebGPURenderer !== true && typeof renderer.getContext === 'function'
      ? renderer.getContext()
      : null);
  const isWebGLBackend = Boolean(
    backend?.isWebGLBackend ||
      backend?.gl ||
      (!backend?.isWebGPUBackend &&
        renderer.isWebGPURenderer !== true &&
        (renderer.extensions || rawGl)),
  );
  const isNativeWebGPUBackend = Boolean(
    !isWebGLBackend &&
      (backend?.isWebGPUBackend ||
        (renderer.isWebGPURenderer === true &&
          (typeof renderer.hasFeatureAsync === 'function' ||
            typeof renderer.hasFeature === 'function' ||
            backend?.device?.features))),
  );

  let raw: Ktx2WorkerConfig;
  if (isWebGLBackend) {
    const fromGl = readWebGlCompressedTextureConfig(
      backend?.extensions ?? renderer.extensions,
      rawGl,
    );
    if (fromGl) {
      raw = fromGl;
    } else if (typeof renderer.hasFeatureAsync === 'function') {
      // Three.js r180 WebGLBackend maps S3TC -> 'texture-compression-bc' and
      // BPTC -> 'texture-compression-bptc' independently; never derive BPTC from BC on WebGL2.
      const [astc, etc1, etc2, s3tc, bptc, pvrtc] = await Promise.all([
        renderer.hasFeatureAsync('texture-compression-astc'),
        renderer.hasFeatureAsync('texture-compression-etc1'),
        renderer.hasFeatureAsync('texture-compression-etc2'),
        renderer.hasFeatureAsync('texture-compression-bc'),
        renderer.hasFeatureAsync('texture-compression-bptc'),
        renderer.hasFeatureAsync('texture-compression-pvrtc'),
      ]);
      raw = {
        astcSupported: Boolean(astc),
        astcHDRSupported: false,
        etc1Supported: Boolean(etc1),
        etc2Supported: Boolean(etc2),
        dxtSupported: Boolean(s3tc),
        bptcSupported: Boolean(bptc),
        pvrtcSupported: Boolean(pvrtc),
      };
    } else if (typeof renderer.hasFeature === 'function') {
      raw = {
        astcSupported: Boolean(renderer.hasFeature('texture-compression-astc')),
        astcHDRSupported: false,
        etc1Supported: Boolean(renderer.hasFeature('texture-compression-etc1')),
        etc2Supported: Boolean(renderer.hasFeature('texture-compression-etc2')),
        dxtSupported: Boolean(renderer.hasFeature('texture-compression-bc')),
        bptcSupported: Boolean(renderer.hasFeature('texture-compression-bptc')),
        pvrtcSupported: Boolean(renderer.hasFeature('texture-compression-pvrtc')),
      };
    } else {
      raw = {
        astcSupported: false,
        astcHDRSupported: false,
        etc1Supported: false,
        etc2Supported: false,
        dxtSupported: false,
        bptcSupported: false,
        pvrtcSupported: false,
      };
    }
  } else if (isNativeWebGPUBackend) {
    if (typeof renderer.hasFeatureAsync === 'function') {
      const [astc, etc2, bc, pvrtc] = await Promise.all([
        renderer.hasFeatureAsync('texture-compression-astc'),
        renderer.hasFeatureAsync('texture-compression-etc2'),
        renderer.hasFeatureAsync('texture-compression-bc'),
        renderer.hasFeatureAsync('texture-compression-pvrtc'),
      ]);
      raw = {
        astcSupported: Boolean(astc),
        astcHDRSupported: false,
        etc1Supported: Boolean(etc2),
        etc2Supported: Boolean(etc2),
        dxtSupported: Boolean(bc),
        bptcSupported: Boolean(bc),
        pvrtcSupported: Boolean(pvrtc),
      };
    } else if (typeof renderer.hasFeature === 'function') {
      const etc2 = Boolean(renderer.hasFeature('texture-compression-etc2'));
      const bc = Boolean(renderer.hasFeature('texture-compression-bc'));
      raw = {
        astcSupported: Boolean(renderer.hasFeature('texture-compression-astc')),
        astcHDRSupported: false,
        etc1Supported: etc2,
        etc2Supported: etc2,
        dxtSupported: bc,
        bptcSupported: bc,
        pvrtcSupported: Boolean(renderer.hasFeature('texture-compression-pvrtc')),
      };
    } else {
      const features = backend?.device?.features;
      const has = (name: string) => Boolean(features && typeof features.has === 'function' && features.has(name));
      const etc2 = has('texture-compression-etc2');
      const bc = has('texture-compression-bc');
      raw = {
        astcSupported: has('texture-compression-astc'),
        astcHDRSupported: false,
        etc1Supported: etc2,
        etc2Supported: etc2,
        dxtSupported: bc,
        bptcSupported: bc,
        pvrtcSupported: has('texture-compression-pvrtc'),
      };
    }
  } else {
    raw = readWebGlCompressedTextureConfig(renderer.extensions, rawGl) ?? {
      astcSupported: false,
      astcHDRSupported: false,
      etc1Supported: false,
      etc2Supported: false,
      dxtSupported: true,
      bptcSupported: true,
      pvrtcSupported: false,
    };
  }
  return normalizeKtx2WorkerConfig(raw, preferPortableDesktopCompression);
}

function acquireSharedKtx2Loader(basisTranscoderPath: string, workerConfig: Ktx2WorkerConfig): SharedKtx2LoaderEntry {
  const key = `${basisTranscoderPath}|${Number(workerConfig.astcSupported)}${Number(workerConfig.astcHDRSupported)}${Number(workerConfig.etc1Supported)}${Number(workerConfig.etc2Supported)}${Number(workerConfig.dxtSupported)}${Number(workerConfig.bptcSupported)}${Number(workerConfig.pvrtcSupported)}`;
  const existing = sharedKtx2Loaders.get(key);
  if (existing) {
    // Refresh LRU recency order.
    sharedKtx2Loaders.delete(key);
    sharedKtx2Loaders.set(key, existing);
    return existing;
  }
  if (sharedKtx2Loaders.size >= MAX_SHARED_KTX2_LOADERS) {
    // Only evict idle loaders with zero in-flight transcodes.
    for (const [candidateKey, candidateEntry] of sharedKtx2Loaders.entries()) {
      if (candidateEntry.inFlight === 0) {
        sharedKtx2Loaders.delete(candidateKey);
        candidateEntry.loader?.dispose?.();
        break;
      }
    }
  }
  const loader = new KTX2Loader();
  loader.setTranscoderPath(basisTranscoderPath);
  loader.workerConfig = { ...workerConfig };
  const entry: SharedKtx2LoaderEntry = {
    key,
    loader,
    inFlight: 0,
    fatalError: null,
    abortWaiters: new Set(),
  };
  attachKtx2WorkerPoolErrorGuard(entry);
  sharedKtx2Loaders.set(key, entry);
  return entry;
}

/**
 * Explicitly disposes all cached shared KTX2Loader worker pools and clears the cache.
 */
export function disposeSharedKtx2Loaders(): void {
  for (const entry of sharedKtx2Loaders.values()) {
    try {
      entry.loader?.dispose?.();
    } catch {
      // Best-effort worker pool teardown.
    }
  }
  sharedKtx2Loaders.clear();
}

const DEFAULT_KTX2_CONCURRENCY = 6;

function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const message =
    typeof reason === 'string' && reason.length > 0 ? reason : 'R2 asset load aborted';
  if (typeof DOMException !== 'undefined') {
    return new DOMException(message, 'AbortError');
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
}

async function defaultFetchArrayBuffer(
  url: string,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  const response = await fetch(url, signal ? { signal } : undefined);
  if (!response.ok) {
    throw new Error(`Failed to fetch R2 asset ${url}: HTTP ${response.status}`);
  }
  return response.arrayBuffer();
}

/**
 * Controlled local-only R2 asset loader with concurrent GLB / studio-env / KTX2 pipeline.
 * Zero CDN calls, zero Canvas2D texture baking, zero runtime PMREMGenerator.
 */
export async function loadR2Assets(options: LoadR2AssetsOptions = {}): Promise<LoadedR2Assets> {
  const assetBaseUrl = options.assetBaseUrl ?? '/assets';
  const basisTranscoderPath = options.basisTranscoderPath ?? `${assetBaseUrl.replace(/\/$/, '')}/basis/`;
  const fetchBytes = options.fetcher ?? defaultFetchArrayBuffer;
  const lifecycle = options.lifecycle;
  const signal = options.signal;

  throwIfAborted(signal);

  const manifestUrl = resolveLocalAssetUrl(assetBaseUrl, 'manifest.v1.json');
  const manifestBuffer = await fetchBytes(manifestUrl, signal);
  throwIfAborted(signal);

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
  const glbUrl = resolveLocalAssetUrl(assetBaseUrl, carArtifact.url);
  const envUrl = resolveLocalAssetUrl(assetBaseUrl, envArtifact.url);
  const textureTasks = EXPECTED_TEXTURE_NAMES.map((name) => {
    const artifact = manifestByArtifactName.get(name);
    if (!artifact) {
      throw new Error(`Missing texture artifact in manifest: ${name}`);
    }
    return {
      name,
      artifact,
      url: resolveLocalAssetUrl(assetBaseUrl, artifact.url),
    };
  });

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
  const loadedTextureMap = new Map<TextureName, any>();
  const createdTextures: any[] = [];
  const texturesRecord: Partial<Record<TextureName, any>> = {};
  let ktx2StopStarting = false;

  try {
    // Concurrent pipeline fed by manifest:
    // (a) GLB fetch + MeshoptDecoder ready + GLTFLoader.parseAsync
    const glbPromise = (async (): Promise<void> => {
      try {
        throwIfAborted(signal);
        const [, glbBuffer] = await Promise.all([
          MeshoptDecoder.ready,
          fetchBytes(glbUrl, signal),
        ]);
        throwIfAborted(signal);
        const gltfLoader = new GLTFLoader();
        gltfLoader.setMeshoptDecoder(MeshoptDecoder);
        const parsed = await gltfLoader.parseAsync(glbBuffer, assetBaseUrl);
        carGltf = parsed;
        if (lifecycle && parsed?.scene) {
          lifecycle.trackObjectTree(parsed.scene, 'r2:carGltf');
        }
        throwIfAborted(signal);
      } catch (err) {
        ktx2StopStarting = true;
        throw err;
      }
    })();

    // (b) studio-env.bin fetch + gzip DecompressionStream + FS01ENV1 CubeUV DataTexture + SH9
    const envPromise = (async (): Promise<void> => {
      try {
        throwIfAborted(signal);
        const envCompressed = await fetchBytes(envUrl, signal);
        throwIfAborted(signal);
        const envDecompressed = await decompressGzipBytes(envCompressed);
        throwIfAborted(signal);
        const parsed = parseStudioEnvBinary(envDecompressed);
        const tex = createStudioEnvDataTexture(parsed);
        parsedEnv = parsed;
        envTexture = tex;
        if (lifecycle) {
          lifecycle.trackTexture(tex, 'r2:studio-env');
        }
        throwIfAborted(signal);
      } catch (err) {
        ktx2StopStarting = true;
        throw err;
      }
    })();

    // (c) 20 .ktx2 texture fetches + shared KTX2Loader transcodes with bounded concurrency
    const ktx2Promise = (async (): Promise<void> => {
      throwIfAborted(signal);
      const ktx2LoaderPromise = (async () => {
        const resolvedRenderer = await options.renderer;
        throwIfAborted(signal);
        const workerConfig = await detectKtx2WorkerConfig(
          resolvedRenderer,
          options.preferPortableDesktopCompression ?? true,
        );
        throwIfAborted(signal);
        return acquireSharedKtx2Loader(basisTranscoderPath, workerConfig);
      })();
      // Attach no-op rejection handler so failures in parallel fetches never produce unhandledRejection.
      ktx2LoaderPromise.catch(() => {});

      const requestedConcurrency =
        typeof options.ktx2Concurrency === 'number' && Number.isFinite(options.ktx2Concurrency)
          ? Math.trunc(options.ktx2Concurrency)
          : DEFAULT_KTX2_CONCURRENCY;
      const ktx2TimeoutMs =
        typeof options.ktx2TimeoutMs === 'number' &&
        Number.isFinite(options.ktx2TimeoutMs) &&
        options.ktx2TimeoutMs > 0
          ? options.ktx2TimeoutMs
          : DEFAULT_KTX2_TRANSCODE_TIMEOUT_MS;
      const concurrency = Math.max(1, Math.min(textureTasks.length, requestedConcurrency));
      let nextIndex = 0;
      let hasError = false;
      let firstError: unknown = null;

      const runWorker = async (): Promise<void> => {
        while (true) {
          if (hasError || ktx2StopStarting || signal?.aborted) {
            return;
          }
          const idx = nextIndex;
          if (idx >= textureTasks.length) {
            return;
          }
          nextIndex += 1;
          const task = textureTasks[idx]!;
          try {
            const texBytes = await fetchBytes(task.url, signal);
            throwIfAborted(signal);
            if (hasError || ktx2StopStarting) {
              return;
            }
            const loaderEntry = await ktx2LoaderPromise;
            throwIfAborted(signal);
            if (hasError || ktx2StopStarting) {
              return;
            }
            if (loaderEntry.fatalError) {
              throw loaderEntry.fatalError;
            }
            loaderEntry.inFlight += 1;
            let tex: any;
            try {
              tex = await new Promise<any>((resolve, reject) => {
                let settled = false;
                let timerId: ReturnType<typeof setTimeout> | null = null;
                const cleanup = (): void => {
                  if (timerId !== null) {
                    clearTimeout(timerId);
                    timerId = null;
                  }
                  loaderEntry.abortWaiters.delete(onPoolFatal);
                  signal?.removeEventListener('abort', onSignalAbort);
                };
                const finishResolve = (parsedTex: any): void => {
                  if (settled) {
                    disposeAssetItem(parsedTex);
                    return;
                  }
                  settled = true;
                  cleanup();
                  resolve(parsedTex);
                };
                const finishReject = (err: unknown): void => {
                  if (settled) {
                    return;
                  }
                  settled = true;
                  cleanup();
                  reject(err);
                };
                const onPoolFatal = (err: Error): void => {
                  finishReject(err);
                };
                const onSignalAbort = (): void => {
                  finishReject(createAbortError(signal));
                };

                loaderEntry.abortWaiters.add(onPoolFatal);
                if (signal) {
                  if (signal.aborted) {
                    onSignalAbort();
                    return;
                  }
                  signal.addEventListener('abort', onSignalAbort, { once: true });
                }
                timerId = setTimeout(() => {
                  const timeoutErr = new Error(
                    `KTX2 texture transcode timed out after ${ktx2TimeoutMs} ms (${task.artifact.name}); check basis_transcoder worker and CSP`,
                  );
                  failSharedKtx2LoaderEntry(loaderEntry, timeoutErr);
                  finishReject(timeoutErr);
                }, ktx2TimeoutMs);

                try {
                  loaderEntry.loader.parse(texBytes, finishResolve, finishReject);
                } catch (syncErr) {
                  finishReject(syncErr);
                }
              });
            } finally {
              loaderEntry.inFlight = Math.max(0, loaderEntry.inFlight - 1);
            }
            // Register immediately after parse so rollback always disposes tex even if metadata/track throws.
            createdTextures.push(tex);
            applyManifestTextureMetadata(tex, task.artifact);
            if (lifecycle) {
              lifecycle.trackTexture(tex, `r2:${task.artifact.name}`);
            }
            loadedTextureMap.set(task.name, tex);
          } catch (err) {
            if (!hasError) {
              hasError = true;
              ktx2StopStarting = true;
              firstError = err;
            }
            return;
          }
        }
      };

      const workers: Promise<void>[] = [];
      for (let w = 0; w < concurrency; w += 1) {
        workers.push(runWorker());
      }
      await Promise.all(workers);

      throwIfAborted(signal);
      if (hasError) {
        throw firstError;
      }
      if (ktx2StopStarting) {
        return;
      }
      await ktx2LoaderPromise;
    })();

    // Await all 3 branches via allSettled before rollback so no late-settling branch can leak.
    const settled = await Promise.allSettled([glbPromise, envPromise, ktx2Promise]);

    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    const firstRejection = settled.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (firstRejection) {
      throw firstRejection.reason;
    }

    // Bind textures in deterministic canonical order regardless of concurrent completion order.
    for (const name of EXPECTED_TEXTURE_NAMES) {
      const tex = loadedTextureMap.get(name);
      if (!tex) {
        throw new Error(`Missing transcoded texture after parallel R2 load: ${name}`);
      }
      texturesRecord[name] = tex;
    }
  } catch (err) {
    ktx2StopStarting = true;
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
