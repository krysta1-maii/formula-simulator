import * as THREE from 'three/webgpu';
import {
  Fn,
  float,
  getShIrradianceAt,
  materialEnvRotation,
  normalWorld,
  texture,
  textureCubeUV,
  uniformArray,
  vec3,
} from 'three/tsl';
import type {
  LifecycleTrackerLike,
  ParsedStudioEnv,
  StudioEnvSampleHook,
} from './types';

const CUBE_UV_LOD_MIN = 4;
const CUBE_UV_MIP_MIN = -2;
const CUBE_UV_EXTRA_LODS = 6;

function buildCubeUvSizeLods(maxMip: number): number[] {
  const lodMax = Math.max(CUBE_UV_LOD_MIN, Math.round(maxMip));
  const totalLods = lodMax - CUBE_UV_LOD_MIN + 1 + CUBE_UV_EXTRA_LODS;
  const sizes: number[] = [];
  for (let i = 0; i < totalLods; i += 1) {
    const lod = Math.max(CUBE_UV_LOD_MIN, lodMax - i);
    sizes.push(1 << lod);
  }
  return sizes;
}

/**
 * Decodes an IEEE 754 binary16 (half-float) uint16 into a JS number.
 */
export function decodeFloat16(bits: number): number {
  const sign = (bits & 0x8000) !== 0 ? -1 : 1;
  const exp = (bits >>> 10) & 0x1f;
  const frac = bits & 0x03ff;

  if (exp === 0) {
    return sign * Math.pow(2, -14) * (frac / 1024);
  }
  if (exp === 31) {
    return frac === 0 ? sign * Infinity : NaN;
  }
  return sign * Math.pow(2, exp - 15) * (1 + frac / 1024);
}

function getCubeUvFaceAndUv(direction: readonly [number, number, number]): [number, number, number] {
  const [x, y, z] = direction;
  const ax = Math.abs(x);
  const ay = Math.abs(y);
  const az = Math.abs(z);

  let face: number;
  if (ax > az) {
    face = ax > ay ? (x > 0 ? 0 : 3) : y > 0 ? 1 : 4;
  } else {
    face = az > ay ? (z > 0 ? 2 : 5) : y > 0 ? 1 : 4;
  }

  let u: number;
  let v: number;
  if (face === 0) {
    u = z / ax;
    v = y / ax;
  } else if (face === 1) {
    u = -x / ay;
    v = -z / ay;
  } else if (face === 2) {
    u = -x / az;
    v = y / az;
  } else if (face === 3) {
    u = -z / ax;
    v = y / ax;
  } else if (face === 4) {
    u = -x / ay;
    v = z / ay;
  } else {
    u = x / az;
    v = y / az;
  }

  return [face, (u + 1) * 0.5, (v + 1) * 0.5];
}

function roughnessToMip(roughness: number): number {
  if (roughness >= 0.8) {
    return -2.0 + ((1.0 - roughness) / 0.2) * 1.0;
  }
  if (roughness >= 0.4) {
    return -1.0 + ((0.8 - roughness) / 0.4) * 3.0;
  }
  if (roughness >= 0.305) {
    return 2.0 + ((0.4 - roughness) / 0.095) * 1.0;
  }
  if (roughness >= 0.21) {
    return 3.0 + ((0.305 - roughness) / 0.095) * 1.0;
  }
  return -2.0 * Math.log2(1.16 * Math.max(1e-4, roughness));
}

function sampleCubeUvLodCpu(
  parsed: ParsedStudioEnv,
  lod: number,
  direction: readonly [number, number, number],
): [number, number, number] {
  const lodMax = Math.max(CUBE_UV_LOD_MIN, Math.round(parsed.cubeUvMaxMip));
  const cubeSize = 1 << lodMax;
  const sizeLods = buildCubeUvSizeLods(lodMax);
  const clampedLod = Math.max(0, Math.min(sizeLods.length - 1, lod));
  const size = sizeLods[clampedLod]!;
  const rectX = 3 * size * (clampedLod > lodMax - CUBE_UV_LOD_MIN ? clampedLod - lodMax + CUBE_UV_LOD_MIN : 0);
  const rectY = 4 * (cubeSize - size);

  const [face, u, v] = getCubeUvFaceAndUv(direction);
  const column = face % 3;
  const row = Math.floor(face / 3);

  const px = u * (size - 2) + 1 - 0.5;
  const py = v * (size - 2) + 1 - 0.5;
  const x0 = Math.max(0, Math.min(size - 1, Math.floor(px)));
  const y0 = Math.max(0, Math.min(size - 1, Math.floor(py)));
  const x1 = Math.max(0, Math.min(size - 1, x0 + 1));
  const y1 = Math.max(0, Math.min(size - 1, y0 + 1));
  const fx = Math.max(0, Math.min(1, px - Math.floor(px)));
  const fy = Math.max(0, Math.min(1, py - Math.floor(py)));

  const readChannel = (x: number, y: number, c: number): number => {
    const texelIdx = ((rectY + row * size + y) * parsed.width + (rectX + column * size + x)) * 4 + c;
    return decodeFloat16(parsed.cubeUvHalfFloatData[texelIdx] ?? 0);
  };

  const out: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c += 1) {
    const a = readChannel(x0, y0, c) * (1 - fx) + readChannel(x1, y0, c) * fx;
    const b = readChannel(x0, y1, c) * (1 - fx) + readChannel(x1, y1, c) * fx;
    out[c] = a * (1 - fy) + b * fy;
  }
  return out;
}

/**
 * CPU mirror of the custom world-y-up CubeUV sampler (no Y negation) for diagnostics and unit tests.
 */
export function sampleStudioEnvCpu(
  parsed: ParsedStudioEnv,
  worldDir: readonly [number, number, number],
  roughness = 0,
): [number, number, number] {
  // Match Three.js r180 textureCubeUV: clamp(roughnessToMip(roughness), -2, cubeUvMaxMip)
  // dynamically supporting 256 (11 LODs, maxMip=8) and 512 (12 LODs, maxMip=9).
  const sizeLods = buildCubeUvSizeLods(parsed.cubeUvMaxMip);
  const maxLod = sizeLods.length - 1;
  const clampedRoughness = Number.isFinite(roughness) ? Math.max(0, Math.min(1, roughness)) : 0;
  const mip = Math.max(
    CUBE_UV_MIP_MIN,
    Math.min(parsed.cubeUvMaxMip, roughnessToMip(clampedRoughness)),
  );
  const lodFloat = Math.max(0, Math.min(maxLod, parsed.cubeUvMaxMip - mip));
  const lod0 = Math.floor(lodFloat);
  const lod1 = Math.min(maxLod, lod0 + 1);
  const frac = lodFloat - lod0;
  const c0 = sampleCubeUvLodCpu(parsed, lod0, worldDir);
  if (frac === 0) return c0;
  const c1 = sampleCubeUvLodCpu(parsed, lod1, worldDir);
  return [
    c0[0] + (c1[0] - c0[0]) * frac,
    c0[1] + (c1[1] - c0[1]) * frac,
    c0[2] + (c1[2] - c0[2]) * frac,
  ];
}

export function rec709Luminance(rgb: readonly [number, number, number]): number {
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

/**
 * §12.1 orientation guard: verifies +Y hits bright ceiling lightbox while -Y hits dark floor.
 */
export function verifyStudioEnvLuminance(parsed: ParsedStudioEnv): {
  readonly plusY: number;
  readonly minusY: number;
  readonly ratio: number;
  readonly passed: boolean;
} {
  // Sample LOD 0 directly (mip 8 in PMREM layout) for peak sharpness of ceiling vs floor.
  const plusRgb = sampleCubeUvLodCpu(parsed, 0, [0, 1, 0]);
  const minusRgb = sampleCubeUvLodCpu(parsed, 0, [0, -1, 0]);
  const plusY = rec709Luminance(plusRgb);
  const minusY = rec709Luminance(minusRgb);
  const ratio = plusY / Math.max(1e-6, minusY);
  return {
    plusY,
    minusY,
    ratio,
    passed: Number.isFinite(plusY) && Number.isFinite(minusY) && plusY > minusY * 5,
  };
}

/**
 * Custom TSL Node bypassing r180 PMREMNode (which unconditionally negates uvNode.y).
 * Consumed by Three.js EnvironmentNode via builder.context.{getUV, getTextureLevel}.
 */
class StudioCubeUVEnvironmentNode extends THREE.TempNode {
  static override get type(): string {
    return 'StudioCubeUVEnvironmentNode';
  }

  private readonly _textureNode: any;
  private readonly _texelWidth: any;
  private readonly _texelHeight: any;
  private readonly _maxMip: any;

  constructor(envTexture: any, texelWidth: number, texelHeight: number, maxMip: number) {
    super('vec3');
    this._textureNode = texture(envTexture);
    this._texelWidth = float(texelWidth);
    this._texelHeight = float(texelHeight);
    this._maxMip = float(maxMip);
  }

  override setup(builder: any): any {
    let uvNode = builder.context?.getUV ? builder.context.getUV(this) : normalWorld;
    // World-y-up: strictly NO uvNode.y.negate(), while honoring material/scene environment rotation.
    uvNode = materialEnvRotation.mul(vec3(uvNode));

    const levelNode = builder.context?.getTextureLevel
      ? builder.context.getTextureLevel(this)
      : float(0);

    return textureCubeUV(
      this._textureNode,
      uvNode,
      levelNode,
      this._texelWidth,
      this._texelHeight,
      this._maxMip,
    );
  }
}

/**
 * Creates the custom TSL studio-env sampling hooks + scene.environmentNode.
 * Strictly obeys §12.1 forbidPMREMNode: true (no PMREMNode, no PMREMGenerator).
 */
export function createStudioEnvironmentHook(
  studioEnv: ParsedStudioEnv & { readonly texture: any },
  lifecycle?: LifecycleTrackerLike,
): StudioEnvSampleHook {
  const texNode = texture(studioEnv.texture);
  const texelWidthNode = float(studioEnv.cubeUvTexelWidth);
  const texelHeightNode = float(studioEnv.cubeUvTexelHeight);
  const maxMipNode = float(studioEnv.cubeUvMaxMip);

  const shVectors = studioEnv.sh9Vectors.map(
    ([r, g, b]) => new THREE.Vector3(r, g, b),
  );
  const sh9UniformArray = uniformArray(shVectors, 'vec3');

  const sampleStudioEnvFn = Fn(([worldDirNode, roughnessNode]: [any, any]) => {
    return textureCubeUV(
      texNode,
      vec3(worldDirNode),
      float(roughnessNode),
      texelWidthNode,
      texelHeightNode,
      maxMipNode,
    );
  });

  const sampleStudioIrradianceFn = Fn(([worldNormalNode]: [any]) => {
    return getShIrradianceAt(vec3(worldNormalNode), sh9UniformArray);
  });

  const environmentNode = new StudioCubeUVEnvironmentNode(
    studioEnv.texture,
    studioEnv.cubeUvTexelWidth,
    studioEnv.cubeUvTexelHeight,
    studioEnv.cubeUvMaxMip,
  );

  if (lifecycle) {
    lifecycle.trackTexture(studioEnv.texture, 'env:studio-env');
  }

  let disposed = false;
  return {
    envTexture: studioEnv.texture,
    sh9Coefficients: studioEnv.sh9Coefficients,
    sh9UniformArray,
    environmentNode,
    sampleStudioEnv: (worldDirNode: any, roughnessNode: any) =>
      sampleStudioEnvFn(worldDirNode, roughnessNode),
    sampleStudioIrradiance: (worldNormalNode: any) =>
      sampleStudioIrradianceFn(worldNormalNode),
    verifyLuminanceUpGreaterThanDown: () => verifyStudioEnvLuminance(studioEnv),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      (environmentNode as { dispose?: () => void }).dispose?.();
    },
  };
}
