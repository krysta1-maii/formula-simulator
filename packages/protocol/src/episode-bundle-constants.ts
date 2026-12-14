import type { StepHz } from './backend';
import { ProtocolException } from './errors';
import { F64_BYTES } from './frame-layout';
import {
  ACTUATION_MODES,
  DRIVER_REGULATOR_MODES,
  DRIVER_REGULATOR_PARAMS_V1_FIELDS,
  DRIVER_REGULATOR_PARAM_RANGES,
  DRIVER_SPEC_V1_FIELDS,
  TIRE_COMPOUNDS,
  type Vec3Tuple,
} from './schema';

export const EPISODE_BUNDLE_MAGIC = 'FS02' as const;
export const EPISODE_BUNDLE_MAGIC_BYTES = Object.freeze([0x46, 0x53, 0x30, 0x32] as const);
export const EPISODE_BUNDLE_MAGIC_U32 = 0x32305346 as const;
export const EPISODE_BUNDLE_VERSION = 3 as const;
export const EPISODE_BUNDLE_HEADER_BYTES = 48 as const;
export const EPISODE_BUNDLE_ALIGNMENT_BYTES = F64_BYTES;
export const EPISODE_BUNDLE_MAX_TRACKS = 4 as const;
export const EPISODE_BUNDLE_MAX_SAMPLES = 6001 as const;
export const EPISODE_BUNDLE_SAMPLE_HZ = 100 as const;

export const EPISODE_BUNDLE_FLAG_DYNAMIC = 1 as const;
export const EPISODE_BUNDLE_FLAG_IMPORTED_FILE = 2 as const;
export const EPISODE_BUNDLE_FLAGS_MASK = 0x3 as const;

export const FS01_REPLAY_FORMAT_MAJOR = 3 as const;
export const FS01_REPLAY_FORMAT_MINOR = 0 as const;
export const FS01_REPLAY_CONTRACT_ID = 'fs01.contracts.v0.14' as const;
export const FS01_REPLAY_HEADER_PREFIX_BYTES = 16 as const;

export const EPISODE_TERMINATION_KINDS = Object.freeze([
  'steady_point',
  'settled',
  'stopped_and_settled',
  'departed_cutoff',
  'unsettled_tail_cap',
  'global_time_cap',
  'diverged',
] as const);

export const CORNER_KEYS = Object.freeze([
  'FL',
  'FR',
  'RL',
  'RR',
] as const);

const VALID_TIRE_COMPOUNDS = new Set<string>(TIRE_COMPOUNDS);
const VALID_ACTUATION_MODES = new Set<string>(ACTUATION_MODES);
const VALID_TERMINATION_KINDS = new Set<string>(EPISODE_TERMINATION_KINDS);
const VALID_DRIVER_REGULATOR_MODES = new Set<string>(DRIVER_REGULATOR_MODES);
const VALID_DRIVER_SPEC_KEYS = new Set<string>(DRIVER_SPEC_V1_FIELDS);
const VALID_DRIVER_REGULATOR_PARAM_KEYS = new Set<string>(DRIVER_REGULATOR_PARAMS_V1_FIELDS);

export function alignUp8(byteLength: number): number {
  return Math.ceil(byteLength / EPISODE_BUNDLE_ALIGNMENT_BYTES) * EPISODE_BUNDLE_ALIGNMENT_BYTES;
}

export function isDetachedBuffer(buffer: ArrayBufferLike): boolean {
  return 'detached' in buffer && Boolean((buffer as ArrayBuffer & { detached?: boolean }).detached);
}

export function assertSafeNonNegInt(
  value: unknown,
  path: string,
  max?: number,
  code: 'E_BAD_MESSAGE' | 'E_REPLAY_INCOMPATIBLE' = 'E_BAD_MESSAGE',
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ProtocolException(
      code,
      `Invalid ${path}: non-negative safe integer required`,
      { details: { path } },
    );
  }
  if (max !== undefined && value > max) {
    throw new ProtocolException(
      code,
      `Invalid ${path}: integer ${value} exceeds maximum ${max}`,
      { details: { path } },
    );
  }
  return value;
}

export function assertStepHz(
  value: unknown,
  path: string,
  code: 'E_BAD_MESSAGE' | 'E_REPLAY_INCOMPATIBLE' = 'E_BAD_MESSAGE',
): StepHz {
  if (value !== 500 && value !== 1000 && value !== 2000) {
    throw new ProtocolException(code, `Invalid ${path}: expected 500, 1000, or 2000`, {
      details: { path },
    });
  }
  return value;
}

export function assertTerminationKind(
  value: unknown,
  path: string,
  code: 'E_BAD_MESSAGE' | 'E_REPLAY_INCOMPATIBLE' = 'E_BAD_MESSAGE',
): (typeof EPISODE_TERMINATION_KINDS)[number] {
  if (typeof value !== 'string' || !VALID_TERMINATION_KINDS.has(value)) {
    throw new ProtocolException(code, `Invalid ${path}: unknown EpisodeTerminationKind`, {
      details: { path },
    });
  }
  return value as (typeof EPISODE_TERMINATION_KINDS)[number];
}

export function assertEpisodeRecord(
  value: unknown,
  path: string,
  code: 'E_BAD_MESSAGE' | 'E_REPLAY_INCOMPATIBLE' = 'E_BAD_MESSAGE',
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ProtocolException(code, `Invalid ${path}: object required`, {
      details: { path },
    });
  }
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      throw new ProtocolException(code, `Invalid ${path}: forbidden key ${key}`, {
        details: { path },
      });
    }
  }
  return value as Record<string, unknown>;
}

export function assertEpisodeFinite(value: unknown, path: string, min?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${path}: finite number required`, {
      details: { path },
    });
  }
  if (min !== undefined && value < min) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${path}: value must be >= ${min}`, {
      details: { path },
    });
  }
  return value;
}

function assertPositiveFinite(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${path}: positive finite number required`, {
      details: { path },
    });
  }
  return value;
}

function assertVec3(value: unknown, path: string): Vec3Tuple {
  if (!Array.isArray(value) || value.length !== 3) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${path}: 3-element numeric tuple required`, {
      details: { path },
    });
  }
  assertEpisodeFinite(value[0], `${path}[0]`);
  assertEpisodeFinite(value[1], `${path}[1]`);
  assertEpisodeFinite(value[2], `${path}[2]`);
  return value as Vec3Tuple;
}

function assertDriverSpecSnapshotFields(value: unknown, path: string): void {
  const driver = assertEpisodeRecord(value, path);
  for (const key of Object.keys(driver)) {
    if (!VALID_DRIVER_SPEC_KEYS.has(key)) {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${path}.${key}: unknown field`, {
        details: { path: `${path}.${key}` },
      });
    }
  }
  for (const key of DRIVER_SPEC_V1_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(driver, key)) {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${path}: missing ${key}`, {
        details: { path },
      });
    }
  }
  if (typeof driver.mode !== 'string' || !VALID_DRIVER_REGULATOR_MODES.has(driver.mode)) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${path}.mode: unknown DriverRegulatorModeV1`, {
      details: { path: `${path}.mode` },
    });
  }
  const paramsPath = `${path}.params`;
  const params = assertEpisodeRecord(driver.params, paramsPath);
  for (const key of Object.keys(params)) {
    if (!VALID_DRIVER_REGULATOR_PARAM_KEYS.has(key)) {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${paramsPath}.${key}: unknown field`, {
        details: { path: `${paramsPath}.${key}` },
      });
    }
  }
  for (const key of DRIVER_REGULATOR_PARAMS_V1_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(params, key)) {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${paramsPath}: missing ${key}`, {
        details: { path: paramsPath },
      });
    }
    const range = DRIVER_REGULATOR_PARAM_RANGES[key];
    const fieldPath = `${paramsPath}.${key}`;
    const num = assertEpisodeFinite(params[key], fieldPath);
    if (num < range[0] || num > range[1]) {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `Invalid ${fieldPath}: number in [${range[0]}, ${range[1]}] required`,
        { details: { path: fieldPath } },
      );
    }
  }
}

export function assertTrackGeometrySnapshotFields(value: unknown, path: string): void {
  const rec = assertEpisodeRecord(value, path);
  const dims = assertEpisodeRecord(rec.dims, `${path}.dims`);
  assertPositiveFinite(dims.wheelbase, `${path}.dims.wheelbase`);
  assertPositiveFinite(dims.trackFront, `${path}.dims.trackFront`);
  assertPositiveFinite(dims.trackRear, `${path}.dims.trackRear`);
  assertEpisodeFinite(dims.frontAxleX, `${path}.dims.frontAxleX`);
  assertEpisodeFinite(dims.rearAxleX, `${path}.dims.rearAxleX`);
  assertPositiveFinite(dims.wheelRadius, `${path}.dims.wheelRadius`);
  assertPositiveFinite(dims.tireWidthF, `${path}.dims.tireWidthF`);
  assertPositiveFinite(dims.tireWidthR, `${path}.dims.tireWidthR`);

  if (!Array.isArray(rec.corners) || rec.corners.length !== 4) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${path}.corners: exact 4-corner tuple required`, {
      details: { path: `${path}.corners` },
    });
  }
  for (let i = 0; i < 4; i += 1) {
    const cPath = `${path}.corners[${i}]`;
    const c = assertEpisodeRecord(rec.corners[i], cPath);
    if (c.key !== CORNER_KEYS[i]) {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${cPath}.key: expected ${CORNER_KEYS[i]}`, {
        details: { path: `${cPath}.key` },
      });
    }
    if (typeof c.front !== 'boolean') {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${cPath}.front: boolean required`, {
        details: { path: `${cPath}.front` },
      });
    }
    if (c.zSign !== -1 && c.zSign !== 1) {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${cPath}.zSign: -1 or 1 required`, {
        details: { path: `${cPath}.zSign` },
      });
    }
    for (const vecField of [
      'lowerFrontInner',
      'lowerRearInner',
      'upperFrontInner',
      'upperRearInner',
      'tieRodInner',
      'rockerPivot',
      'damperInner',
      'diffInner',
      'lowerBallJoint',
      'upperBallJoint',
      'tieRodBallJoint',
      'rodOuterMount',
      'driveOuterMount',
      'rockerPushArm',
      'rockerDamperArm',
      'rockerArbArm',
      'restHubCenter',
    ] as const) {
      assertVec3(c[vecField], `${cPath}.${vecField}`);
    }
    assertEpisodeFinite(c.rockerBaseAngleRad, `${cPath}.rockerBaseAngleRad`);
    assertEpisodeFinite(c.rockerGainRadPerM, `${cPath}.rockerGainRadPerM`);
    assertEpisodeFinite(c.staticCamberRad, `${cPath}.staticCamberRad`);
    assertEpisodeFinite(c.camberShimRad, `${cPath}.camberShimRad`);
    assertEpisodeFinite(c.staticToeRad, `${cPath}.staticToeRad`);
    assertPositiveFinite(c.rodLength, `${cPath}.rodLength`);
    assertPositiveFinite(c.tieRodLength, `${cPath}.tieRodLength`);
  }

  if (!Array.isArray(rec.cartridges) || rec.cartridges.length !== 2) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${path}.cartridges: exact [front, rear] tuple required`, {
      details: { path: `${path}.cartridges` },
    });
  }
  const expectedAxles = ['front', 'rear'] as const;
  for (let i = 0; i < 2; i += 1) {
    const kPath = `${path}.cartridges[${i}]`;
    const k = assertEpisodeRecord(rec.cartridges[i], kPath);
    if (k.axle !== expectedAxles[i]) {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${kPath}.axle: expected ${expectedAxles[i]}`, {
        details: { path: `${kPath}.axle` },
      });
    }
    if (typeof k.actuationMode !== 'string' || !VALID_ACTUATION_MODES.has(k.actuationMode)) {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${kPath}.actuationMode`, {
        details: { path: `${kPath}.actuationMode` },
      });
    }
    assertVec3(k.boxCenter, `${kPath}.boxCenter`);
    assertEpisodeFinite(k.boxHalfWidthZ, `${kPath}.boxHalfWidthZ`, 0);
    assertVec3(k.arbBarCenter, `${kPath}.arbBarCenter`);
    assertEpisodeFinite(k.arbArmZ, `${kPath}.arbArmZ`, 0);
    assertPositiveFinite(k.arbArmLength, `${kPath}.arbArmLength`);
    assertPositiveFinite(k.arbPlanarLinkLength, `${kPath}.arbPlanarLinkLength`);
    assertEpisodeFinite(k.arbLinkZSpan, `${kPath}.arbLinkZSpan`, 0);
    assertVec3(k.damperMidpointLeft, `${kPath}.damperMidpointLeft`);
    assertVec3(k.damperMidpointRight, `${kPath}.damperMidpointRight`);
  }

  const setup = assertEpisodeRecord(rec.setup, `${path}.setup`);
  assertEpisodeFinite(setup.fuelMass, `${path}.setup.fuelMass`, 0);
  assertEpisodeFinite(setup.frontWeightPct, `${path}.setup.frontWeightPct`);
  assertEpisodeFinite(setup.cgHeight, `${path}.setup.cgHeight`);
  assertEpisodeFinite(setup.cgLateral, `${path}.setup.cgLateral`);
  assertEpisodeFinite(setup.arbRateF, `${path}.setup.arbRateF`, 0);
  assertEpisodeFinite(setup.arbRateR, `${path}.setup.arbRateR`, 0);
  if (typeof setup.tireCompound !== 'string' || !VALID_TIRE_COMPOUNDS.has(setup.tireCompound)) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${path}.setup.tireCompound`, {
      details: { path: `${path}.setup.tireCompound` },
    });
  }
  assertEpisodeFinite(setup.aeroLevel, `${path}.setup.aeroLevel`);
  assertEpisodeFinite(setup.aeroBalance, `${path}.setup.aeroBalance`);

  assertEpisodeFinite(rec.slopeDeg, `${path}.slopeDeg`);
  assertEpisodeFinite(rec.bankDeg, `${path}.bankDeg`);

  if (rec.inputSnapshot !== undefined && rec.inputSnapshot !== null) {
    const snap = assertEpisodeRecord(rec.inputSnapshot, `${path}.inputSnapshot`);
    assertEpisodeRecord(snap.vehicle, `${path}.inputSnapshot.vehicle`);
    assertEpisodeRecord(snap.setup, `${path}.inputSnapshot.setup`);
    assertEpisodeRecord(snap.boundary, `${path}.inputSnapshot.boundary`);
    if (snap.excitation !== null && snap.excitation !== undefined) {
      assertEpisodeRecord(snap.excitation, `${path}.inputSnapshot.excitation`);
    }
    if (snap.driver !== undefined) {
      assertDriverSpecSnapshotFields(snap.driver, `${path}.inputSnapshot.driver`);
    }
  }
}
