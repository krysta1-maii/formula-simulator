import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { encodeToKTX2 } from 'ktx2-encoder';
import {
  read as readKTX2,
  KHR_DF_MODEL_ETC1S,
  KHR_DF_MODEL_UASTC,
  KHR_DF_TRANSFER_LINEAR,
  KHR_DF_TRANSFER_SRGB
} from 'ktx-parse';
import {
  SCENE_SOURCES,
  CAR_SOURCES,
  rasterizeOriginalSources,
  makeDecalAtlas,
  createCarbonPBRMaps
} from './raster.mjs';
import { bakeEnvironment } from './environment-baker.mjs';
import { KIB, MAX_TEXTURE_ENV_MANIFEST_BYTES } from './common.mjs';

export const TEXTURE_ENVIRONMENT_BUDGET_BYTES = MAX_TEXTURE_ENV_MANIFEST_BYTES;
export const RESERVED_MANIFEST_BYTES = 132 * KIB;

const RULES = Object.freeze({
  carbon: { codec: 'UASTC', targets: ['baseColor', 'precisionScale'] },
  carbonBump: { codec: 'UASTC', targets: ['bump'] },
  rubber: { codec: 'UASTC', targets: ['baseColor'] },
  rubberBump: { codec: 'UASTC', targets: ['bump'] },
  brakeRotor: { codec: 'UASTC', targets: ['baseColor', 'precisionScale'] },
  tyreSidewall: { codec: 'UASTC', targets: ['sidewallLettering'] },
  tyreSidewallSub: { codec: 'UASTC', targets: ['sidewallLettering'] },
  torsionStripe: { codec: 'UASTC', targets: ['precisionScale', 'baseColor'] },
  vernierDial: { codec: 'UASTC', targets: ['precisionScale', 'baseColor'] },
  steeringOled: { codec: 'UASTC', targets: ['emissive', 'lettering'] },
  radiatorCore: { codec: 'UASTC', targets: ['baseColor'] },
  decalAtlas: { codec: 'UASTC', targets: ['decalAtlas', 'lettering', 'alpha'] },
  carbonNormal: { codec: 'UASTC', targets: ['normal'], normal: true },
  carbonPbr: { codec: 'UASTC', targets: ['anisotropy', 'roughness', 'metallic'] }
});

const ORIGINAL_ORDER = Object.freeze([
  'carbon', 'carbonBump', 'rubber', 'rubberBump',
  'brakeRotor', 'tyreSidewall', 'tyreSidewallSub',
  'torsionStripe', 'vernierDial', 'steeringOled', 'radiatorCore', 'decalAtlas'
]);

const OUTPUT_ORDER = Object.freeze([...ORIGINAL_ORDER, 'carbonNormal', 'carbonPbr']);
const BAKE_WORKER_URL = new URL('./bake-worker.mjs', import.meta.url);

function parsePositiveIntegerEnv(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

export function resolveAssetWorkerBudget({
  env = process.env,
  cpuCount = availableParallelism(),
  concurrentBuilds = 1
} = {}) {
  const normalizedCpu = Number.isFinite(cpuCount) && cpuCount >= 1 ? Math.floor(cpuCount) : 1;
  const normalizedConcurrent = Number.isFinite(concurrentBuilds) && concurrentBuilds >= 1
    ? Math.floor(concurrentBuilds)
    : 1;
  const explicitJobs = parsePositiveIntegerEnv(env?.FS01_ASSET_JOBS);
  const globalCap = explicitJobs ?? Math.max(1, Math.min(normalizedCpu, 6));
  if (normalizedConcurrent >= 2) {
    return Math.max(1, Math.floor(globalCap / normalizedConcurrent));
  }
  return globalCap;
}

function createPoolInstance({ workerCount = resolveAssetWorkerBudget() } = {}) {
  const normalizedCount = Math.max(1, Math.floor(Number.isFinite(workerCount) ? workerCount : 1));
  const slots = [];
  const queue = [];
  let nextTaskId = 1;
  let nextEnvId = 1;
  let closed = false;
  let failedError = null;
  let closePromise = null;

  const failPool = (error) => {
    if (!failedError) failedError = error;
    while (queue.length > 0) {
      const pending = queue.shift();
      pending.reject(failedError);
    }
    for (const slot of slots) {
      if (slot.currentTask) {
        const task = slot.currentTask;
        slot.currentTask = null;
        slot.busy = false;
        task.reject(failedError);
      }
    }
  };

  const pump = () => {
    if (closed || failedError) return;
    for (const slot of slots) {
      if (queue.length === 0) break;
      if (slot.busy || slot.exited) continue;
      const task = queue.shift();
      slot.busy = true;
      slot.currentTask = task;
      try {
        slot.worker.postMessage(task.message);
      } catch (error) {
        slot.busy = false;
        slot.currentTask = null;
        task.reject(error);
      }
    }
  };

  for (let i = 0; i < normalizedCount; i += 1) {
    const worker = new Worker(BAKE_WORKER_URL);
    const slot = { worker, busy: false, exited: false, currentTask: null };
    worker.on('message', (reply) => {
      if (!reply || typeof reply !== 'object' || reply.id === undefined) return;
      const task = slot.currentTask;
      slot.currentTask = null;
      slot.busy = false;
      pump();
      if (!task) return;
      if (reply.ok) {
        task.resolve(reply.bytes);
      } else {
        const err = new Error(reply.error?.message || 'Asset bake worker task failed');
        if (reply.error?.stack) err.stack = reply.error.stack;
        task.reject(err);
      }
    });
    worker.on('error', (error) => {
      slot.exited = true;
      if (closed) return;
      failPool(error instanceof Error ? error : new Error(String(error)));
    });
    worker.on('exit', (code) => {
      slot.exited = true;
      if (closed) return;
      if (code !== 0 || slot.currentTask) {
        failPool(new Error('Asset bake worker exited unexpectedly with code ' + code));
      }
    });
    slots.push(slot);
  }

  const enqueue = (payload) => {
    if (closed) return Promise.reject(new Error('AssetBakePool is closed'));
    if (failedError) return Promise.reject(failedError);
    return new Promise((resolve, reject) => {
      const id = nextTaskId;
      nextTaskId += 1;
      queue.push({ message: { ...payload, id }, resolve, reject });
      pump();
    });
  };

  const attachEnvBuffers = (targetSab, pingPongSab) => {
    if (closed) throw new Error('AssetBakePool is closed');
    if (failedError) throw failedError;
    const envId = nextEnvId;
    nextEnvId += 1;
    for (const slot of slots) {
      if (!slot.exited) {
        slot.worker.postMessage({ type: 'init-env', envId, targetSab, pingPongSab });
      }
    }
    return envId;
  };

  const releaseEnvBuffers = (envId) => {
    if (closed) return;
    for (const slot of slots) {
      if (!slot.exited) {
        try {
          slot.worker.postMessage({ type: 'release-env', envId });
        } catch {
        }
      }
    }
  };

  const runCaptureRows = ({ envId, face, yStart, yEnd }) =>
    enqueue({ type: 'capture-rows', envId, face, yStart, yEnd });

  const runBlurHalfRows = ({ envId, direction, lodIn, lodOut, sigma, latitudinal, poleAxis, yStart, yEnd }) =>
    enqueue({
      type: 'blur-half-rows',
      envId,
      direction,
      lodIn,
      lodOut,
      sigma,
      latitudinal,
      poleAxis,
      yStart,
      yEnd
    });

  const encodeKtx2 = (raster, { codec = 'UASTC', normal = false } = {}) => {
    if (codec !== 'UASTC' && codec !== 'ETC1S') {
      return Promise.reject(new Error('Unknown codec: ' + codec));
    }
    if (!(raster.data instanceof Uint8Array) || raster.data.byteLength !== raster.width * raster.height * 4) {
      return Promise.reject(new Error('encodeRawKTX2 requires a complete RGBA Uint8Array'));
    }
    return enqueue({
      type: 'encode-ktx2',
      data: raster.data,
      width: raster.width,
      height: raster.height,
      srgb: raster.srgb,
      codec,
      normal
    });
  };

  const close = () => {
    if (closePromise) return closePromise;
    closed = true;
    const closedError = new Error('AssetBakePool closed');
    while (queue.length > 0) {
      queue.shift().reject(closedError);
    }
    for (const slot of slots) {
      if (slot.currentTask) {
        const task = slot.currentTask;
        slot.currentTask = null;
        slot.busy = false;
        task.reject(closedError);
      }
    }
    closePromise = Promise.allSettled(slots.map((slot) => slot.worker.terminate())).then(() => undefined);
    return closePromise;
  };

  return {
    workerCount: normalizedCount,
    attachEnvBuffers,
    releaseEnvBuffers,
    runCaptureRows,
    runBlurHalfRows,
    encodeKtx2,
    close
  };
}

export async function createAssetBakePool({
  workerCount = resolveAssetWorkerBudget()
} = {}) {
  return createPoolInstance({ workerCount });
}

function isPowerOfTwo(value) { return value > 0 && (value & (value - 1)) === 0; }
function mipDimensions(width, height) {
  const levels = [];
  let w = width, h = height;
  while (true) {
    levels.push({ width: w, height: h });
    if (w === 1 && h === 1) return levels;
    w = Math.max(1, w >> 1);
    h = Math.max(1, h >> 1);
  }
}

function targetFormats(rule, alpha) {
  if (rule.codec === 'UASTC') return { desktop: 'BC7', mobile: 'ASTC_4x4' };
  return alpha
    ? { desktop: 'BC3', mobile: 'ETC2_RGBA' }
    : { desktop: 'BC1', mobile: 'ETC2_RGB' };
}

function blockBytes(format) {
  if (format === 'BC1' || format === 'ETC2_RGB') return 8;
  return 16;
}

export function calculateGpuBytes(width, height, gpuFormat) {
  const levels = mipDimensions(width, height);
  const rgba8Bytes = levels.reduce((sum, level) => sum + level.width * level.height * 4, 0);
  const desktopBytes = blockBytes(gpuFormat.desktop);
  const mobileBytes = blockBytes(gpuFormat.mobile);
  const desktopGpuBytes = levels.reduce((sum, level) =>
    sum + Math.max(1, Math.ceil(level.width / 4)) * Math.max(1, Math.ceil(level.height / 4)) * desktopBytes, 0);
  const mobileGpuBytes = levels.reduce((sum, level) =>
    sum + Math.max(1, Math.ceil(level.width / 4)) * Math.max(1, Math.ceil(level.height / 4)) * mobileBytes, 0);
  return { rgba8Bytes, desktopGpuBytes, mobileGpuBytes };
}

export async function encodeRawKTX2(raster, { codec = 'UASTC', normal = false } = {}) {
  if (codec !== 'UASTC' && codec !== 'ETC1S') throw new Error('Unknown codec: ' + codec);
  if (!(raster.data instanceof Uint8Array) || raster.data.byteLength !== raster.width * raster.height * 4) {
    throw new Error('encodeRawKTX2 requires a complete RGBA Uint8Array');
  }
  const isUASTC = codec === 'UASTC';
  return encodeToKTX2(new Uint8Array(), {
    imageDecoder: async (source) => {
      if (source.byteLength !== 0) throw new Error('Raw encoder received a non-empty source placeholder');
      return { data: raster.data, width: raster.width, height: raster.height };
    },
    isUASTC,
    needSupercompression: isUASTC,
    generateMipmap: true,
    isKTX2File: true,
    isYFlip: false,
    enableDebug: false,
    isSetKTX2SRGBTransferFunc: raster.srgb,
    isPerceptual: raster.srgb,
    isNormalMap: normal,
    isHDR: false,
    ...(isUASTC
      ? { uastcLDRQualityLevel: 2, enableRDO: true, rdoQualityLevel: 1.25 }
      : { qualityLevel: 160, compressionLevel: 2 })
  });
}

function validateKTX2(bytes, raster, rule) {
  const container = readKTX2(bytes);
  const expectedScheme = rule.codec === 'UASTC' ? 2 : 1;
  const expectedModel = rule.codec === 'UASTC' ? KHR_DF_MODEL_UASTC : KHR_DF_MODEL_ETC1S;
  const expectedTransfer = raster.srgb ? KHR_DF_TRANSFER_SRGB : KHR_DF_TRANSFER_LINEAR;
  const expectedLevels = mipDimensions(raster.width, raster.height).length;
  if (container.pixelWidth !== raster.width || container.pixelHeight !== raster.height) throw new Error('KTX2 dimension readback mismatch');
  if (container.levels.length !== expectedLevels || container.levelCount !== expectedLevels) throw new Error('KTX2 mip readback mismatch');
  if (container.supercompressionScheme !== expectedScheme) throw new Error('KTX2 supercompression readback mismatch');
  if (container.dataFormatDescriptor[0].colorModel !== expectedModel) throw new Error('KTX2 DFD codec readback mismatch');
  if (container.dataFormatDescriptor[0].transferFunction !== expectedTransfer) throw new Error('KTX2 DFD transfer readback mismatch');
  return container;
}

async function encodeOne(name, raster, outputDir, pool = null) {
  const rule = RULES[name];
  if (!rule) throw new Error('No texture rule for ' + name);
  if (!isPowerOfTwo(raster.width) || !isPowerOfTwo(raster.height)) {
    throw new Error('NPOT output is forbidden: ' + name + ' ' + raster.width + 'x' + raster.height);
  }
  const isNormalMap = rule.normal === true;
  const bytes = pool
    ? await pool.encodeKtx2(raster, { codec: rule.codec, normal: isNormalMap })
    : await encodeRawKTX2(raster, { codec: rule.codec, normal: isNormalMap });
  const container = validateKTX2(bytes, raster, rule);
  const destination = path.resolve(outputDir, 'textures', name + '.ktx2');
  if (path.dirname(destination) !== path.resolve(outputDir, 'textures')) throw new Error('Texture output escapes outputDir');
  await writeFile(destination, bytes);
  const gpuFormat = targetFormats(rule, raster.alpha);
  const metadata = {
    name,
    url: 'textures/' + name + '.ktx2',
    bytes: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    textureDimensions: { width: raster.width, height: raster.height },
    mipLevels: container.levels.length,
    gpuFormat,
    sRGB: raster.srgb,
    texelOrigin: 'top-left',
    flipY: false,
    isNormalMap,
    supercompressionScheme: container.supercompressionScheme,
    codec: rule.codec,
    source: raster.source,
    alpha: raster.alpha,
    targets: rule.targets,
    ...calculateGpuBytes(raster.width, raster.height, gpuFormat),
    sampler: { repeat: raster.repeat, wrapS: raster.wrapS, wrapT: raster.wrapT },
    encoder: {
      generateMipmap: true,
      singleThreaded: true,
      perceptual: raster.srgb,
      normalMap: isNormalMap,
      uastcQualityLevel: rule.codec === 'UASTC' ? 2 : null,
      uastcRdoQualityLevel: rule.codec === 'UASTC' ? 1.25 : null,
      etc1sQualityLevel: rule.codec === 'ETC1S' ? 160 : null,
      etc1sCompressionLevel: rule.codec === 'ETC1S' ? 2 : null
    }
  };
  if (raster.normalYConvention) metadata.normalYConvention = raster.normalYConvention;
  if (raster.pbrEncoding) metadata.pbrEncoding = raster.pbrEncoding;
  if (raster.valueSpace) metadata.valueSpace = raster.valueSpace;
  if (raster.channels) metadata.channels = raster.channels;
  if (raster.regions) {
    metadata.atlas = {
      width: raster.width,
      height: raster.height,
      gutterPx: raster.gutterPx,
      maxSafeMipLevel: raster.maxSafeMipLevel,
      regions: raster.regions
    };
  }
  return metadata;
}

function reduction(rgba8Bytes, compressedBytes) {
  return rgba8Bytes === 0 ? 0 : 1 - compressedBytes / rgba8Bytes;
}

export async function bakeTextures({ outputDir, workerCount, concurrentBuilds } = {}) {
  if (typeof outputDir !== 'string' || outputDir.length === 0) throw new Error('bakeTextures requires outputDir');
  const root = path.resolve(outputDir);
  mkdirSync(path.join(root, 'textures'), { recursive: true });
  const original = rasterizeOriginalSources();
  const atlas = makeDecalAtlas(original.decals);
  const added = createCarbonPBRMaps();
  const rasters = { ...original.scene, ...original.car, decalAtlas: atlas, ...added };
  const resolvedWorkerCount = workerCount !== undefined
    ? Math.max(1, Math.floor(Number.isFinite(workerCount) ? workerCount : 1))
    : resolveAssetWorkerBudget({ concurrentBuilds });
  let texturesByName;
  let environment;
  if (resolvedWorkerCount <= 1) {
    texturesByName = new Map();
    for (const name of OUTPUT_ORDER) {
      texturesByName.set(name, await encodeOne(name, rasters[name], root));
    }
    environment = await bakeEnvironment({ outputDir: root });
  } else {
    const lptOrder = [...OUTPUT_ORDER].sort((a, b) => {
      if (a === 'brakeRotor') return -1;
      if (b === 'brakeRotor') return 1;
      const areaDiff = rasters[b].width * rasters[b].height - rasters[a].width * rasters[a].height;
      if (areaDiff !== 0) return areaDiff;
      return OUTPUT_ORDER.indexOf(a) - OUTPUT_ORDER.indexOf(b);
    });
    const pool = createPoolInstance({ workerCount: resolvedWorkerCount });
    try {
      const environmentPromise = bakeEnvironment({ outputDir: root, pool });
      const texturePromises = lptOrder.map((name) =>
        encodeOne(name, rasters[name], root, pool).then((metadata) => [name, metadata])
      );
      const [envResult, ...textureEntries] = await Promise.all([
        environmentPromise,
        ...texturePromises
      ]);
      environment = envResult;
      texturesByName = new Map(textureEntries);
    } finally {
      await pool.close();
    }
  }
  const textures = OUTPUT_ORDER.map((name) => texturesByName.get(name));
  const totals = textures.reduce((sum, texture) => {
    sum.ktx2Bytes += texture.bytes;
    sum.rgba8Bytes += texture.rgba8Bytes;
    sum.desktopGpuBytes += texture.desktopGpuBytes;
    sum.mobileGpuBytes += texture.mobileGpuBytes;
    return sum;
  }, { ktx2Bytes: 0, rgba8Bytes: 0, desktopGpuBytes: 0, mobileGpuBytes: 0 });
  const totalBytes = totals.ktx2Bytes + environment.bytes;
  const totalWithReservedManifestBytes = totalBytes + RESERVED_MANIFEST_BYTES;
  if (totalWithReservedManifestBytes > TEXTURE_ENVIRONMENT_BUDGET_BYTES) {
    throw new Error('Texture/environment budget exceeded including reserved manifest bytes (' + RESERVED_MANIFEST_BYTES + '): ' + totalWithReservedManifestBytes);
  }
  const desktopReduction = reduction(totals.rgba8Bytes, totals.desktopGpuBytes);
  const mobileReduction = reduction(totals.rgba8Bytes, totals.mobileGpuBytes);
  if (desktopReduction < 0.65 || mobileReduction < 0.65) throw new Error('LDR GPU memory reduction gate failed');
  const sourceCoverage = {
    sceneSourceCount: SCENE_SOURCES.length,
    carSourceCount: CAR_SOURCES.length,
    originalCount: SCENE_SOURCES.length + CAR_SOURCES.length,
    sceneSources: [...SCENE_SOURCES],
    carSources: [...CAR_SOURCES],
    notes: [
      'v0.12.1 G-P2-18: removed zero-consumer padPlate (createMaterials#padPlate) in addition to v0.11.1 RO-P2-1 removed legacy venue textures (asphalt, floor, floorGlow, shadow, baseGauge) and v0.9.0 provingGround; 7 active scene sources.',
      '20-car.js has 11 source functions. textMaterialSidepod produces byte-identical left/right decals that share one merged sidepod-26 atlas region.',
      'The 18 active original source items map to 12 KTX2 outputs through one 7-region POT decal atlas with >=16 px border and >=32 px inter-region gutters; carbonNormal and carbonPbr are two additional generated outputs (14 KTX2 total).'
    ],
    atlas: {
      name: 'decalAtlas',
      width: atlas.width,
      height: atlas.height,
      gutterPx: atlas.gutterPx,
      maxSafeMipLevel: atlas.maxSafeMipLevel,
      regions: atlas.regions
    },
    addedSources: ['carbonNormal', 'carbonPbr'],
    outputTextureCount: textures.length
  };
  return {
    textures,
    environment,
    sourceCoverage,
    budget: {
      ktx2Bytes: totals.ktx2Bytes,
      environmentBytes: environment.bytes,
      totalBytes,
      reservedManifestBytes: RESERVED_MANIFEST_BYTES,
      totalWithReservedManifestBytes,
      limitBytes: TEXTURE_ENVIRONMENT_BUDGET_BYTES,
      headroomBytes: TEXTURE_ENVIRONMENT_BUDGET_BYTES - totalWithReservedManifestBytes,
      rgba8Bytes: totals.rgba8Bytes,
      desktopGpuBytes: totals.desktopGpuBytes,
      mobileGpuBytes: totals.mobileGpuBytes,
      desktopReduction,
      mobileReduction
    }
  };
}
