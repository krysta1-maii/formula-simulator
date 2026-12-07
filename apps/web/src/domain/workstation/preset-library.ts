import {
  CURVE_SEGMENT_KINDS,
  DEFAULT_GRAPHICS_SETTINGS,
  EXCITATION_DOMAINS,
  EXCITATION_PROGRAM_LIMITS,
  GRAPHICS_SETTINGS_RANGES,
  SUBSYSTEM_IDS,
  SUBSYSTEM_REGISTRY,
  WHEEL_DISPATCH_MODES,
  createEmptyExcitationProgram,
  resolveGraphicsSettings,
  type ConditionV3,
  type ConfigWarning,
  type CurveKeyframeV1,
  type CurveSegmentKind,
  type CurveSegmentV1,
  type ExcitationDomain,
  type ExcitationProgramV1,
  type GraphicsSettingsV1,
  type PiecewiseCurveV1,
  type SetupV3,
  type SpecV3,
  type StaticFeatures,
  type SubsystemFieldPath,
  type SubsystemId,
  type WheelDispatchMode,
} from '@fs01/protocol';
import {
  CHASSIS_PRESETS,
  CONDITION_NUMERIC_RANGES,
  RIG_DEFAULTS,
  SETUP_NUMERIC_RANGES,
  SPEC_NUMERIC_RANGES,
  VALID_CHASSIS_PRESETS,
  VALID_REGIMES,
  VALID_TIRE_COMPOUNDS,
} from '../persistence/defaults';
import {
  detectChassisPreset,
  loadPersistedRigConfig,
  type StorageLike,
} from '../persistence/storage';
import { clonePiecewiseCurve } from './premapper-preview';

export const PRESET_LIBRARY_SCHEMA_VERSION = 1 as const;

export const WORKSTATION_STORAGE_KEYS = Object.freeze({
  vehiclePresets: 'fs01.workstation.vehicle-presets.v1',
  excitationPresets: 'fs01.workstation.excitation-presets.v1',
  graphicsSettings: 'fs01.workstation.graphics.v1',
} as const);

export interface VehicleConfigSlice {
  readonly spec: SpecV3;
  readonly setup: SetupV3;
}

export interface VehicleTuningPreset {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly builtin: boolean;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
  readonly spec: SpecV3;
  readonly setup: SetupV3;
}

export interface ExcitationProgramPreset {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly builtin: boolean;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
  readonly condition: ConditionV3;
  readonly program: ExcitationProgramV1;
}

export interface SubsystemFieldDiff {
  readonly path: SubsystemFieldPath;
  readonly field: string;
  readonly layer: 'spec' | 'setup';
  readonly current: number | string;
  readonly baseline: number | string;
  readonly delta: number | null;
}

export interface VehicleKeySummary {
  readonly dryMassKg: number;
  readonly fuelMassKg: number;
  readonly totalMassKg: number;
  readonly frontWeightPct: number;
  readonly frontRollStiffnessPct: number;
  readonly aeroBalancePct: number;
  readonly frequenciesHz: {
    readonly heave: number;
    readonly pitch: number;
    readonly roll: number;
  };
  readonly staticRideHeightMm: {
    readonly front: number;
    readonly rear: number;
  };
  readonly bumpStopGapMm: {
    readonly front: number;
    readonly rear: number;
  };
  readonly downforceAt300N: number;
  readonly dragAt300N: number;
  readonly modifiedSubsystems: readonly SubsystemId[];
  readonly activeModCount: number;
}

export interface PresetLibraryLoadResult<T> {
  readonly presets: readonly T[];
  readonly migratedFromLegacy: boolean;
  readonly warnings: readonly ConfigWarning[];
  readonly memoryOnly: boolean;
}

export interface PresetJsonImportResult<T> {
  readonly preset: T;
  readonly warnings: readonly ConfigWarning[];
  readonly migratedProvingGround: boolean;
  readonly persisted?: boolean;
}

export interface PresetSaveResult<T> {
  readonly preset: T;
  readonly persisted: boolean;
}

export interface PresetDeleteResult {
  readonly deleted: boolean;
  readonly persisted: boolean;
}

const BUILTIN_TIMESTAMP = '2026-01-01T00:00:00.000Z';
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CURVE_KIND_SET = new Set<string>(CURVE_SEGMENT_KINDS);
const DOMAIN_SET = new Set<string>(EXCITATION_DOMAINS);
const DISPATCH_SET = new Set<string>(WHEEL_DISPATCH_MODES);

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasForbiddenKeys(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(hasForbiddenKeys);
  }
  if (!isPlainRecord(value)) return false;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (hasForbiddenKeys(value[key])) return true;
  }
  return false;
}

function resolveBrowserStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) return storage;
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

function cloneSpec(spec: SpecV3): SpecV3 {
  return { ...spec };
}

function cloneSetup(setup: SetupV3): SetupV3 {
  return { ...setup };
}

function cloneConditionRigCanonical(condition: ConditionV3): { condition: ConditionV3; migratedProvingGround: boolean } {
  const migratedProvingGround = condition.venue === 'provingGround';
  return {
    condition: {
      ...condition,
      venue: 'rig',
    },
    migratedProvingGround,
  };
}

export function cloneExcitationProgram(program: ExcitationProgramV1): ExcitationProgramV1 {
  return {
    version: 1,
    domain: program.domain,
    startTime: program.startTime,
    span: program.span,
    tailDurationS: program.tailDurationS,
    road: program.road
      ? {
          ...(program.road.dispatchMode ? { dispatchMode: program.road.dispatchMode } : {}),
          corners: [
            program.road.corners[0] ? clonePiecewiseCurve(program.road.corners[0]) : null,
            program.road.corners[1] ? clonePiecewiseCurve(program.road.corners[1]) : null,
            program.road.corners[2] ? clonePiecewiseCurve(program.road.corners[2]) : null,
            program.road.corners[3] ? clonePiecewiseCurve(program.road.corners[3]) : null,
          ],
        }
      : null,
    grip: program.grip
      ? {
          ...(program.grip.dispatchMode ? { dispatchMode: program.grip.dispatchMode } : {}),
          corners: [
            program.grip.corners[0] ? clonePiecewiseCurve(program.grip.corners[0]) : null,
            program.grip.corners[1] ? clonePiecewiseCurve(program.grip.corners[1]) : null,
            program.grip.corners[2] ? clonePiecewiseCurve(program.grip.corners[2]) : null,
            program.grip.corners[3] ? clonePiecewiseCurve(program.grip.corners[3]) : null,
          ],
        }
      : null,
    aero: program.aero
      ? {
          clScale: program.aero.clScale ? clonePiecewiseCurve(program.aero.clScale) : null,
          copDeltaPct: program.aero.copDeltaPct ? clonePiecewiseCurve(program.aero.copDeltaPct) : null,
        }
      : null,
    driver: program.driver
      ? {
          steerDeg: program.driver.steerDeg ? clonePiecewiseCurve(program.driver.steerDeg) : null,
          throttle: program.driver.throttle ? clonePiecewiseCurve(program.driver.throttle) : null,
          brake: program.driver.brake ? clonePiecewiseCurve(program.driver.brake) : null,
        }
      : null,
  };
}

function makeVehiclePreset(input: {
  id: string;
  name: string;
  description: string;
  specPatch?: Partial<SpecV3>;
  setupPatch?: Partial<SetupV3>;
}): VehicleTuningPreset {
  return Object.freeze({
    id: input.id,
    name: input.name,
    description: input.description,
    builtin: true,
    createdAtIso: BUILTIN_TIMESTAMP,
    updatedAtIso: BUILTIN_TIMESTAMP,
    spec: Object.freeze({ ...RIG_DEFAULTS.spec, ...input.specPatch }),
    setup: Object.freeze({ ...RIG_DEFAULTS.setup, ...input.setupPatch }),
  });
}

/** Five canonical built-in Vehicle Tuning Presets (v0.9.0 M4). */
export const BUILTIN_VEHICLE_PRESETS: readonly VehicleTuningPreset[] = Object.freeze([
  makeVehiclePreset({
    id: 'builtin-standard-2026',
    name: '2026 标准均衡',
    description: '2026 新规出厂均衡基线：前后刚度与气动分配均衡，适合作为多预设对比基准 A',
  }),
  makeVehiclePreset({
    id: 'builtin-stiff-front-antidive',
    name: '硬前悬抗俯冲',
    description: '强化前扭杆、前阻尼与前防倾杆刚度并前移制动偏置，显著抑制重刹点头与吃路肩触底',
    setupPatch: {
      wheelRateF: 210,
      dampingF: 0.48,
      arbFront: 92,
      rideHeightF: 32,
      bumpStopGapF: 44,
      brakeBias: 58.5,
    },
  }),
  makeVehiclePreset({
    id: 'builtin-high-df-street',
    name: '高下压力街道赛',
    description: '高翼片迎角 + C5 软胎 + 稍软机械悬架以吸收街道赛路肩颠簸，最大化低中速弯机械与气动抓地',
    setupPatch: {
      aeroLevel: 95,
      aeroBalance: 45.5,
      tireCompound: 'C5',
      wheelRateF: 125,
      wheelRateR: 145,
      arbFront: 45,
      arbRear: 48,
      rideHeightF: 32,
      rideHeightR: 48,
    },
  }),
  makeVehiclePreset({
    id: 'builtin-soft-arb-wet',
    name: '软防倾雨地设定',
    description: '半雨胎 Inter + 软防倾杆 + 升高车高 + 后移制动偏置，提升湿滑 μ-Split 工况下的可控性与抗抱死裕度',
    setupPatch: {
      tireCompound: 'Inter',
      arbFront: 24,
      arbRear: 22,
      wheelRateF: 112,
      wheelRateR: 128,
      dampingF: 0.30,
      dampingR: 0.32,
      rideHeightF: 38,
      rideHeightR: 54,
      brakeBias: 53.5,
      aeroLevel: 82,
    },
  }),
  makeVehiclePreset({
    id: 'builtin-lightweight-short-wb',
    name: '轻量化短轴距设定',
    description: '短轴距轻量化底盘规格（660 kg / 3.30 m 轴距）配合低质心与敏捷悬架，增强变向响应与横摆带宽',
    specPatch: {
      chassisPreset: 'lightweight',
      wheelbase: CHASSIS_PRESETS.lightweight.wheelbase,
      trackFront: CHASSIS_PRESETS.lightweight.trackFront,
      trackRear: CHASSIS_PRESETS.lightweight.trackRear,
      wheelRadius: CHASSIS_PRESETS.lightweight.wheelRadius,
      tireWidthF: CHASSIS_PRESETS.lightweight.tireWidthF,
      tireWidthR: CHASSIS_PRESETS.lightweight.tireWidthR,
      dryMass: CHASSIS_PRESETS.lightweight.dryMass,
      inertiaScale: CHASSIS_PRESETS.lightweight.inertiaScale,
      maxDriveTorque: CHASSIS_PRESETS.lightweight.maxDriveTorque,
      maxBrakeTorque: CHASSIS_PRESETS.lightweight.maxBrakeTorque,
      aeroRefClA: CHASSIS_PRESETS.lightweight.aeroRefClA,
      aeroRefCdA: CHASSIS_PRESETS.lightweight.aeroRefCdA,
    },
    setupPatch: {
      frontWeightPct: 46.2,
      cgHeight: 0.28,
      wheelRateF: 132,
      wheelRateR: 148,
    },
  }),
]);

function makeCurve(
  keyframes: CurveKeyframeV1[],
  segments: CurveSegmentV1[],
  clampOutside = true,
): PiecewiseCurveV1 {
  return { keyframes, segments, clampOutside };
}

function makeExcitationPreset(input: {
  id: string;
  name: string;
  description: string;
  conditionPatch: Partial<ConditionV3>;
  program: ExcitationProgramV1;
}): ExcitationProgramPreset {
  return Object.freeze({
    id: input.id,
    name: input.name,
    description: input.description,
    builtin: true,
    createdAtIso: BUILTIN_TIMESTAMP,
    updatedAtIso: BUILTIN_TIMESTAMP,
    condition: Object.freeze({
      ...RIG_DEFAULTS.condition,
      ...input.conditionPatch,
      venue: 'rig',
    }),
    program: input.program,
  });
}

const leftKerb10mCurve = makeCurve(
  [
    { x: 0, y: 0 },
    { x: 10, y: 0 },
    { x: 16, y: 0 },
    { x: 80, y: 0 },
  ],
  [
    { kind: 'linear' },
    { kind: 'bump', amplitude: 38 },
    { kind: 'linear' },
  ],
);

const wetRightMuSplitCurve = makeCurve(
  [
    { x: 0, y: 1.0 },
    { x: 12, y: 1.0 },
    { x: 16, y: 0.35 },
    { x: 65, y: 0.35 },
    { x: 72, y: 1.0 },
    { x: 90, y: 1.0 },
  ],
  [
    { kind: 'linear' },
    { kind: 'smooth' },
    { kind: 'linear' },
    { kind: 'smooth' },
    { kind: 'linear' },
  ],
);

const heaveChirpCurve = makeCurve(
  [
    { x: 0, y: 0 },
    { x: 0.3, y: 0 },
    { x: 5.7, y: 0 },
    { x: 6.0, y: 0 },
  ],
  [
    { kind: 'linear' },
    { kind: 'chirp', amplitude: 14, freqStart: 1, freqEnd: 15 },
    { kind: 'linear' },
  ],
);

const modalHammerCurve = makeCurve(
  [
    { x: 0, y: 0 },
    { x: 0.25, y: 0 },
    { x: 0.40, y: 0 },
    { x: 3.0, y: 0 },
  ],
  [
    { kind: 'linear' },
    { kind: 'bump', amplitude: 22 },
    { kind: 'linear' },
  ],
);

/** Five canonical built-in Excitation Program Presets (v0.9.0 M4). */
export const BUILTIN_EXCITATION_PRESETS: readonly ExcitationProgramPreset[] = Object.freeze([
  makeExcitationPreset({
    id: 'builtin-kerb-10m-heavy-brake',
    name: '10m左吃路肩+重刹',
    description: '180 km/h 巡航进入，10m 处左侧两轮吃 38mm 路肩凸包（后轮自动滞后 L）并叠加 92% 重刹',
    conditionPatch: {
      regime: 'cruise',
      speedKph: 180,
      surfaceGrip: 1.4,
      slope: 0,
      bank: 0,
      speedHold: false,
    },
    program: {
      version: 1,
      domain: 'distance_x',
      startTime: null,
      span: 80,
      tailDurationS: 0.8,
      road: {
        dispatchMode: 'left',
        corners: [
          clonePiecewiseCurve(leftKerb10mCurve),
          null,
          clonePiecewiseCurve(leftKerb10mCurve),
          null,
        ],
      },
      grip: null,
      aero: null,
      driver: {
        steerDeg: null,
        throttle: null,
        brake: makeCurve(
          [
            { x: 0, y: 0 },
            { x: 8, y: 0 },
            { x: 14, y: 0.92 },
            { x: 72, y: 0.92 },
            { x: 80, y: 0 },
          ],
          [
            { kind: 'linear' },
            { kind: 'smooth' },
            { kind: 'linear' },
            { kind: 'smooth' },
          ],
        ),
      },
    },
  }),
  makeExcitationPreset({
    id: 'builtin-wet-right-mu-split',
    name: '右侧湿斑μ-Split急刹',
    description: '200 km/h 直线急刹遇右侧 0.35× 湿滑附着带，触发不对称制动横摆与单侧抱死诊断',
    conditionPatch: {
      regime: 'cruise',
      speedKph: 200,
      surfaceGrip: 1.4,
      slope: 0,
      bank: 0,
      speedHold: false,
    },
    program: {
      version: 1,
      domain: 'distance_x',
      startTime: null,
      span: 90,
      tailDurationS: 0.8,
      road: null,
      grip: {
        dispatchMode: 'right',
        corners: [
          null,
          clonePiecewiseCurve(wetRightMuSplitCurve),
          null,
          clonePiecewiseCurve(wetRightMuSplitCurve),
        ],
      },
      aero: null,
      driver: {
        steerDeg: null,
        throttle: null,
        brake: makeCurve(
          [
            { x: 0, y: 0 },
            { x: 10, y: 0 },
            { x: 15, y: 0.95 },
            { x: 75, y: 0.95 },
            { x: 90, y: 0 },
          ],
          [
            { kind: 'linear' },
            { kind: 'smooth' },
            { kind: 'linear' },
            { kind: 'smooth' },
          ],
        ),
      },
    },
  }),
  makeExcitationPreset({
    id: 'builtin-highspeed-dirty-air',
    name: '高速弯脏空气突袭',
    description: '240 km/h 定速高速弯中遭遇前车尾流：总下压力骤降至 62% 且压力中心 CoP 突移 -8%',
    conditionPatch: {
      regime: 'cruise',
      speedKph: 240,
      surfaceGrip: 1.4,
      slope: 0,
      bank: 0,
      speedHold: true,
    },
    program: {
      version: 1,
      domain: 'time_t',
      startTime: null,
      span: 5.0,
      tailDurationS: 0.8,
      road: null,
      grip: null,
      aero: {
        clScale: makeCurve(
          [
            { x: 0, y: 1.0 },
            { x: 1.0, y: 1.0 },
            { x: 1.25, y: 0.62 },
            { x: 3.2, y: 0.62 },
            { x: 3.6, y: 1.0 },
            { x: 5.0, y: 1.0 },
          ],
          [
            { kind: 'linear' },
            { kind: 'smooth' },
            { kind: 'linear' },
            { kind: 'smooth' },
            { kind: 'linear' },
          ],
        ),
        copDeltaPct: makeCurve(
          [
            { x: 0, y: 0 },
            { x: 1.0, y: 0 },
            { x: 1.25, y: -8 },
            { x: 3.2, y: -8 },
            { x: 3.6, y: 0 },
            { x: 5.0, y: 0 },
          ],
          [
            { kind: 'linear' },
            { kind: 'smooth' },
            { kind: 'linear' },
            { kind: 'smooth' },
            { kind: 'linear' },
          ],
        ),
      },
      driver: {
        steerDeg: makeCurve(
          [
            { x: 0, y: 0 },
            { x: 0.4, y: 0 },
            { x: 0.8, y: 3.5 },
            { x: 4.0, y: 3.5 },
            { x: 4.5, y: 0 },
            { x: 5.0, y: 0 },
          ],
          [
            { kind: 'linear' },
            { kind: 'smooth' },
            { kind: 'linear' },
            { kind: 'smooth' },
            { kind: 'linear' },
          ],
        ),
        throttle: null,
        brake: null,
      },
    },
  }),
  makeExcitationPreset({
    id: 'builtin-rig-heave-sweep-1-15hz',
    name: '台架1-15Hz升沉扫频',
    description: '零速七柱台架四轮同相 1→15 Hz 线性 Chirp 扫频，直接定位车身垂向主共振峰与阻尼衰减',
    conditionPatch: {
      regime: 'static',
      speedKph: 0,
      surfaceGrip: 1.4,
      slope: 0,
      bank: 0,
      speedHold: false,
    },
    program: {
      version: 1,
      domain: 'time_t',
      startTime: null,
      span: 6.0,
      tailDurationS: 0.8,
      road: {
        dispatchMode: 'all',
        corners: [
          clonePiecewiseCurve(heaveChirpCurve),
          clonePiecewiseCurve(heaveChirpCurve),
          clonePiecewiseCurve(heaveChirpCurve),
          clonePiecewiseCurve(heaveChirpCurve),
        ],
      },
      grip: null,
      aero: null,
      driver: null,
    },
  }),
  makeExcitationPreset({
    id: 'builtin-static-modal-hammer',
    name: '原地模态锤击脉冲',
    description: '零速原地四轮短促 22mm 垂向锤击脉冲，用于快速观测悬架自由衰减、阻尼比与稳态收敛',
    conditionPatch: {
      regime: 'static',
      speedKph: 0,
      surfaceGrip: 1.4,
      slope: 0,
      bank: 0,
      speedHold: false,
    },
    program: {
      version: 1,
      domain: 'time_t',
      startTime: null,
      span: 3.0,
      tailDurationS: 0.6,
      road: {
        dispatchMode: 'all',
        corners: [
          clonePiecewiseCurve(modalHammerCurve),
          clonePiecewiseCurve(modalHammerCurve),
          clonePiecewiseCurve(modalHammerCurve),
          clonePiecewiseCurve(modalHammerCurve),
        ],
      },
      grip: null,
      aero: null,
      driver: null,
    },
  }),
]);

function valuesDiffer(a: number | string, b: number | string, eps = 1e-6): boolean {
  if (typeof a === 'number' && typeof b === 'number') {
    return Math.abs(a - b) > eps;
  }
  return a !== b;
}

/**
 * Computes field-level diffs for one logical `SubsystemId` relative to `baseline`.
 */
export function diffSubsystemFields(
  subsystemId: SubsystemId,
  config: VehicleConfigSlice,
  baseline: VehicleConfigSlice = { spec: RIG_DEFAULTS.spec, setup: RIG_DEFAULTS.setup },
): SubsystemFieldDiff[] {
  const meta = SUBSYSTEM_REGISTRY[subsystemId];
  const diffs: SubsystemFieldDiff[] = [];

  for (const field of meta.specFields) {
    const cur = config.spec[field];
    const base = baseline.spec[field];
    if (valuesDiffer(cur, base)) {
      diffs.push({
        path: `spec.${field}`,
        field,
        layer: 'spec',
        current: cur,
        baseline: base,
        delta: typeof cur === 'number' && typeof base === 'number' ? cur - base : null,
      });
    }
  }

  for (const field of meta.setupFields) {
    const cur = config.setup[field];
    const base = baseline.setup[field];
    if (valuesDiffer(cur, base)) {
      diffs.push({
        path: `setup.${field}`,
        field,
        layer: 'setup',
        current: cur,
        baseline: base,
        delta: typeof cur === 'number' && typeof base === 'number' ? cur - base : null,
      });
    }
  }

  return diffs;
}

/**
 * Returns the ordered list of `SubsystemId`s whose `SpecV3` or `SetupV3` fields differ
 * from the factory baseline, driving automatic `+` tuning tab generation.
 */
export function diffModifiedSubsystems(
  config: VehicleConfigSlice,
  baseline: VehicleConfigSlice = { spec: RIG_DEFAULTS.spec, setup: RIG_DEFAULTS.setup },
): SubsystemId[] {
  const modified: SubsystemId[] = [];
  for (const id of SUBSYSTEM_IDS) {
    if (diffSubsystemFields(id, config, baseline).length > 0) {
      modified.push(id);
    }
  }
  return modified;
}

/**
 * Resets every `SpecV3` and `SetupV3` field owned by `subsystemId` back to `baseline`.
 * Only emits fields that actually differ from `baseline`, and omits `chassisPreset` from
 * partial `specPatch` payloads so Rust (`wire.rs`) does not reset unrelated `SpecV3` fields
 * before applying the patch and instead re-detects `chassisPreset` safely.
 */
export function resetSubsystemToBaseline(
  subsystemId: SubsystemId,
  config: VehicleConfigSlice,
  baseline: VehicleConfigSlice = { spec: RIG_DEFAULTS.spec, setup: RIG_DEFAULTS.setup },
): { spec: SpecV3; setup: SetupV3; specPatch: Partial<SpecV3>; setupPatch: Partial<SetupV3> } {
  const meta = SUBSYSTEM_REGISTRY[subsystemId];
  const nextSpec = cloneSpec(config.spec);
  const nextSetup = cloneSetup(config.setup);
  const specPatch: Partial<SpecV3> = {};
  const setupPatch: Partial<SetupV3> = {};

  for (const field of meta.specFields) {
    if (field === 'chassisPreset') continue;
    const cur = config.spec[field];
    const base = baseline.spec[field];
    if (valuesDiffer(cur, base)) {
      (nextSpec as unknown as Record<string, unknown>)[field] = base;
      (specPatch as unknown as Record<string, unknown>)[field] = base;
    }
  }
  for (const field of meta.setupFields) {
    const cur = config.setup[field];
    const base = baseline.setup[field];
    if (valuesDiffer(cur, base)) {
      (nextSetup as unknown as Record<string, unknown>)[field] = base;
      (setupPatch as unknown as Record<string, unknown>)[field] = base;
    }
  }

  if (Object.keys(specPatch).length > 0) {
    nextSpec.chassisPreset = detectChassisPreset(nextSpec);
  }

  return { spec: nextSpec, setup: nextSetup, specPatch, setupPatch };
}

/**
 * Computes the compact vehicle key summary shown in the top-left `[ⓘ 车辆摘要]` popover.
 * Uses exact Rust `StaticFeatures` when available and falls back to analytical estimates
 * before worker boot completes.
 */
export function computeVehicleKeySummary(
  spec: SpecV3,
  setup: SetupV3,
  staticFeatures: StaticFeatures | null,
  baseline: VehicleConfigSlice = { spec: RIG_DEFAULTS.spec, setup: RIG_DEFAULTS.setup },
): VehicleKeySummary {
  const totalMassKg = spec.dryMass + setup.fuelMass;
  const modifiedSubsystems = diffModifiedSubsystems({ spec, setup }, baseline);

  // Analytical fallbacks when StaticFeatures has not yet arrived from WASM.
  const kWheelF = setup.wheelRateF * 1000; // N/m per corner
  const kWheelR = setup.wheelRateR * 1000;
  const kArbF = setup.arbFront * 1000;
  const kArbR = setup.arbRear * 1000;
  const kRollF = 0.5 * (kWheelF + 2 * kArbF) * spec.trackFront * spec.trackFront;
  const kRollR = 0.5 * (kWheelR + 2 * kArbR) * spec.trackRear * spec.trackRear;
  const estFrontRollPct = kRollF + kRollR > 1e-6 ? (kRollF / (kRollF + kRollR)) * 100 : 50;

  const kHeave = 2 * (kWheelF + kWheelR);
  const estHeaveHz = Math.sqrt(Math.max(1, kHeave) / Math.max(1, totalMassKg)) / (2 * Math.PI);
  const aF = spec.wheelbase * (1 - setup.frontWeightPct / 100);
  const aR = spec.wheelbase - aF;
  const iPitch = Math.max(100, totalMassKg * spec.wheelbase * spec.wheelbase * 0.22 * spec.inertiaScale);
  const kPitch = 2 * kWheelF * aF * aF + 2 * kWheelR * aR * aR;
  const estPitchHz = Math.sqrt(Math.max(1, kPitch) / iPitch) / (2 * Math.PI);
  const iRoll = Math.max(40, totalMassKg * 0.26 * spec.inertiaScale);
  const estRollHz = Math.sqrt(Math.max(1, kRollF + kRollR) / iRoll) / (2 * Math.PI);

  const v300 = 300 / 3.6;
  const q300 = 0.5 * 1.225 * v300 * v300;
  const wing = clamp(setup.aeroLevel, 0, 100) / 100;
  const estDownforce300 = q300 * spec.aeroRefClA * wing;
  const estDrag300 = q300 * spec.aeroRefCdA * (0.55 + 0.45 * wing);

  return {
    dryMassKg: spec.dryMass,
    fuelMassKg: setup.fuelMass,
    totalMassKg,
    frontWeightPct: staticFeatures?.frontWeightPct ?? setup.frontWeightPct,
    frontRollStiffnessPct: staticFeatures?.frontRollStiffnessPct ?? estFrontRollPct,
    aeroBalancePct: staticFeatures?.aeroBalancePct ?? setup.aeroBalance,
    frequenciesHz: {
      heave: staticFeatures?.frequencies.heave ?? estHeaveHz,
      pitch: staticFeatures?.frequencies.pitch ?? estPitchHz,
      roll: staticFeatures?.frequencies.roll ?? estRollHz,
    },
    staticRideHeightMm: {
      front: setup.rideHeightF,
      rear: setup.rideHeightR,
    },
    bumpStopGapMm: {
      front: setup.bumpStopGapF,
      rear: setup.bumpStopGapR,
    },
    downforceAt300N: staticFeatures?.downforceAt300N ?? estDownforce300,
    dragAt300N: staticFeatures?.dragAt300N ?? estDrag300,
    modifiedSubsystems,
    activeModCount: modifiedSubsystems.length,
  };
}

// ---------------------------------------------------------------------------
// Sanitization helpers for JSON & localStorage persistence
// ---------------------------------------------------------------------------

function sanitizeNumberField(
  raw: unknown,
  fallback: number,
  range: readonly [number, number],
  path: string,
  warnings: ConfigWarning[],
): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    warnings.push({ path, code: 'invalidType', message: `${path} must be a finite number` });
    return fallback;
  }
  const clamped = clamp(raw, range[0], range[1]);
  if (clamped !== raw) {
    warnings.push({ path, code: 'clamped', message: `${path} clamped to [${range[0]}, ${range[1]}]` });
  }
  return clamped;
}

export function sanitizeSpecV3(raw: unknown, warnings: ConfigWarning[]): SpecV3 {
  const src = isPlainRecord(raw) ? raw : {};
  const chassisPreset = typeof src.chassisPreset === 'string' && VALID_CHASSIS_PRESETS.has(src.chassisPreset as SpecV3['chassisPreset'])
    ? (src.chassisPreset as SpecV3['chassisPreset'])
    : RIG_DEFAULTS.spec.chassisPreset;
  return {
    chassisPreset,
    wheelbase: sanitizeNumberField(src.wheelbase, RIG_DEFAULTS.spec.wheelbase, SPEC_NUMERIC_RANGES.wheelbase, 'spec.wheelbase', warnings),
    trackFront: sanitizeNumberField(src.trackFront, RIG_DEFAULTS.spec.trackFront, SPEC_NUMERIC_RANGES.trackFront, 'spec.trackFront', warnings),
    trackRear: sanitizeNumberField(src.trackRear, RIG_DEFAULTS.spec.trackRear, SPEC_NUMERIC_RANGES.trackRear, 'spec.trackRear', warnings),
    wheelRadius: sanitizeNumberField(src.wheelRadius, RIG_DEFAULTS.spec.wheelRadius, SPEC_NUMERIC_RANGES.wheelRadius, 'spec.wheelRadius', warnings),
    tireWidthF: sanitizeNumberField(src.tireWidthF, RIG_DEFAULTS.spec.tireWidthF, SPEC_NUMERIC_RANGES.tireWidthF, 'spec.tireWidthF', warnings),
    tireWidthR: sanitizeNumberField(src.tireWidthR, RIG_DEFAULTS.spec.tireWidthR, SPEC_NUMERIC_RANGES.tireWidthR, 'spec.tireWidthR', warnings),
    dryMass: sanitizeNumberField(src.dryMass, RIG_DEFAULTS.spec.dryMass, SPEC_NUMERIC_RANGES.dryMass, 'spec.dryMass', warnings),
    inertiaScale: sanitizeNumberField(src.inertiaScale, RIG_DEFAULTS.spec.inertiaScale, SPEC_NUMERIC_RANGES.inertiaScale, 'spec.inertiaScale', warnings),
    maxDriveTorque: sanitizeNumberField(src.maxDriveTorque, RIG_DEFAULTS.spec.maxDriveTorque, SPEC_NUMERIC_RANGES.maxDriveTorque, 'spec.maxDriveTorque', warnings),
    maxBrakeTorque: sanitizeNumberField(src.maxBrakeTorque, RIG_DEFAULTS.spec.maxBrakeTorque, SPEC_NUMERIC_RANGES.maxBrakeTorque, 'spec.maxBrakeTorque', warnings),
    aeroRefClA: sanitizeNumberField(src.aeroRefClA, RIG_DEFAULTS.spec.aeroRefClA, SPEC_NUMERIC_RANGES.aeroRefClA, 'spec.aeroRefClA', warnings),
    aeroRefCdA: sanitizeNumberField(src.aeroRefCdA, RIG_DEFAULTS.spec.aeroRefCdA, SPEC_NUMERIC_RANGES.aeroRefCdA, 'spec.aeroRefCdA', warnings),
  };
}

export function sanitizeSetupV3(raw: unknown, warnings: ConfigWarning[]): SetupV3 {
  const src = isPlainRecord(raw) ? raw : {};
  const tireCompound = typeof src.tireCompound === 'string' && VALID_TIRE_COMPOUNDS.has(src.tireCompound as SetupV3['tireCompound'])
    ? (src.tireCompound as SetupV3['tireCompound'])
    : RIG_DEFAULTS.setup.tireCompound;
  return {
    fuelMass: sanitizeNumberField(src.fuelMass, RIG_DEFAULTS.setup.fuelMass, SETUP_NUMERIC_RANGES.fuelMass, 'setup.fuelMass', warnings),
    frontWeightPct: sanitizeNumberField(src.frontWeightPct, RIG_DEFAULTS.setup.frontWeightPct, SETUP_NUMERIC_RANGES.frontWeightPct, 'setup.frontWeightPct', warnings),
    cgHeight: sanitizeNumberField(src.cgHeight, RIG_DEFAULTS.setup.cgHeight, SETUP_NUMERIC_RANGES.cgHeight, 'setup.cgHeight', warnings),
    cgLateral: sanitizeNumberField(src.cgLateral, RIG_DEFAULTS.setup.cgLateral, SETUP_NUMERIC_RANGES.cgLateral, 'setup.cgLateral', warnings),
    wheelRateF: sanitizeNumberField(src.wheelRateF, RIG_DEFAULTS.setup.wheelRateF, SETUP_NUMERIC_RANGES.wheelRateF, 'setup.wheelRateF', warnings),
    wheelRateR: sanitizeNumberField(src.wheelRateR, RIG_DEFAULTS.setup.wheelRateR, SETUP_NUMERIC_RANGES.wheelRateR, 'setup.wheelRateR', warnings),
    dampingF: sanitizeNumberField(src.dampingF, RIG_DEFAULTS.setup.dampingF, SETUP_NUMERIC_RANGES.dampingF, 'setup.dampingF', warnings),
    dampingR: sanitizeNumberField(src.dampingR, RIG_DEFAULTS.setup.dampingR, SETUP_NUMERIC_RANGES.dampingR, 'setup.dampingR', warnings),
    arbFront: sanitizeNumberField(src.arbFront, RIG_DEFAULTS.setup.arbFront, SETUP_NUMERIC_RANGES.arbFront, 'setup.arbFront', warnings),
    arbRear: sanitizeNumberField(src.arbRear, RIG_DEFAULTS.setup.arbRear, SETUP_NUMERIC_RANGES.arbRear, 'setup.arbRear', warnings),
    rideHeightF: sanitizeNumberField(src.rideHeightF, RIG_DEFAULTS.setup.rideHeightF, SETUP_NUMERIC_RANGES.rideHeightF, 'setup.rideHeightF', warnings),
    rideHeightR: sanitizeNumberField(src.rideHeightR, RIG_DEFAULTS.setup.rideHeightR, SETUP_NUMERIC_RANGES.rideHeightR, 'setup.rideHeightR', warnings),
    bumpStopGapF: sanitizeNumberField(src.bumpStopGapF, RIG_DEFAULTS.setup.bumpStopGapF, SETUP_NUMERIC_RANGES.bumpStopGapF, 'setup.bumpStopGapF', warnings),
    bumpStopGapR: sanitizeNumberField(src.bumpStopGapR, RIG_DEFAULTS.setup.bumpStopGapR, SETUP_NUMERIC_RANGES.bumpStopGapR, 'setup.bumpStopGapR', warnings),
    tireCompound,
    brakeBias: sanitizeNumberField(src.brakeBias, RIG_DEFAULTS.setup.brakeBias, SETUP_NUMERIC_RANGES.brakeBias, 'setup.brakeBias', warnings),
    aeroLevel: sanitizeNumberField(src.aeroLevel, RIG_DEFAULTS.setup.aeroLevel, SETUP_NUMERIC_RANGES.aeroLevel, 'setup.aeroLevel', warnings),
    aeroBalance: sanitizeNumberField(src.aeroBalance, RIG_DEFAULTS.setup.aeroBalance, SETUP_NUMERIC_RANGES.aeroBalance, 'setup.aeroBalance', warnings),
  };
}

export function sanitizeConditionV3ForWorkstation(
  raw: unknown,
  warnings: ConfigWarning[],
): { condition: ConditionV3; migratedProvingGround: boolean } {
  const src = isPlainRecord(raw) ? raw : {};
  const migratedProvingGround = src.venue === 'provingGround';
  const regime = typeof src.regime === 'string' && VALID_REGIMES.has(src.regime as ConditionV3['regime'])
    ? (src.regime as ConditionV3['regime'])
    : RIG_DEFAULTS.condition.regime;
  const speedHold = typeof src.speedHold === 'boolean' ? src.speedHold : RIG_DEFAULTS.condition.speedHold;
  const condition: ConditionV3 = {
    venue: 'rig',
    regime,
    slope: sanitizeNumberField(src.slope, RIG_DEFAULTS.condition.slope, CONDITION_NUMERIC_RANGES.slope, 'condition.slope', warnings),
    bank: sanitizeNumberField(src.bank, RIG_DEFAULTS.condition.bank, CONDITION_NUMERIC_RANGES.bank, 'condition.bank', warnings),
    surfaceGrip: sanitizeNumberField(src.surfaceGrip, RIG_DEFAULTS.condition.surfaceGrip, CONDITION_NUMERIC_RANGES.surfaceGrip, 'condition.surfaceGrip', warnings),
    speedKph: sanitizeNumberField(src.speedKph, RIG_DEFAULTS.condition.speedKph, CONDITION_NUMERIC_RANGES.speedKph, 'condition.speedKph', warnings),
    targetLatG: sanitizeNumberField(src.targetLatG, RIG_DEFAULTS.condition.targetLatG, CONDITION_NUMERIC_RANGES.targetLatG, 'condition.targetLatG', warnings),
    turnRadiusM: sanitizeNumberField(src.turnRadiusM, RIG_DEFAULTS.condition.turnRadiusM, CONDITION_NUMERIC_RANGES.turnRadiusM, 'condition.turnRadiusM', warnings),
    speedHold,
  };
  return { condition, migratedProvingGround };
}

function sanitizePiecewiseCurve(
  raw: unknown,
  yRange: readonly [number, number],
  span: number,
  path: string,
  warnings: ConfigWarning[],
): PiecewiseCurveV1 | null {
  if (raw === null || raw === undefined) return null;
  if (!isPlainRecord(raw) || !Array.isArray(raw.keyframes) || raw.keyframes.length < 2) {
    warnings.push({ path, code: 'invalidType', message: `${path} must contain at least 2 keyframes` });
    return null;
  }
  const safeSpan = clamp(span, EXCITATION_PROGRAM_LIMITS.minSpan, EXCITATION_PROGRAM_LIMITS.maxSpan);
  const keyframes: CurveKeyframeV1[] = [];
  for (const item of raw.keyframes.slice(0, EXCITATION_PROGRAM_LIMITS.maxKeyframes)) {
    if (!isPlainRecord(item) || typeof item.x !== 'number' || !Number.isFinite(item.x) || typeof item.y !== 'number' || !Number.isFinite(item.y)) {
      continue;
    }
    keyframes.push({
      x: clamp(item.x, 0, safeSpan),
      y: clamp(item.y, yRange[0], yRange[1]),
    });
  }
  if (keyframes.length < 2) return null;
  keyframes.sort((a, b) => a.x - b.x);
  // Ensure strict monotonic x within [0, safeSpan]: nudge forward, then pull backward from safeSpan if overflowing.
  const minStep = Math.min(1e-4, safeSpan / Math.max(1, (keyframes.length - 1) * 4));
  for (let i = 1; i < keyframes.length; i += 1) {
    if (keyframes[i]!.x <= keyframes[i - 1]!.x) {
      keyframes[i] = { x: keyframes[i - 1]!.x + minStep, y: keyframes[i]!.y };
    }
  }
  if (keyframes[keyframes.length - 1]!.x > safeSpan) {
    keyframes[keyframes.length - 1] = { x: safeSpan, y: keyframes[keyframes.length - 1]!.y };
    for (let i = keyframes.length - 2; i >= 0; i -= 1) {
      const maxAllowed = keyframes[i + 1]!.x - minStep;
      if (keyframes[i]!.x >= keyframes[i + 1]!.x || keyframes[i]!.x > maxAllowed) {
        keyframes[i] = { x: Math.max(0, maxAllowed), y: keyframes[i]!.y };
      }
    }
  }
  const rawSegs = Array.isArray(raw.segments) ? raw.segments : [];
  const segments: CurveSegmentV1[] = [];
  for (let i = 0; i < keyframes.length - 1; i += 1) {
    const segRaw = isPlainRecord(rawSegs[i]) ? rawSegs[i] : {};
    const kind: CurveSegmentKind = typeof segRaw.kind === 'string' && CURVE_KIND_SET.has(segRaw.kind)
      ? (segRaw.kind as CurveSegmentKind)
      : 'linear';
    const seg: CurveSegmentV1 = { kind };
    if (typeof segRaw.amplitude === 'number' && Number.isFinite(segRaw.amplitude)) {
      seg.amplitude = clamp(segRaw.amplitude, -(yRange[1] - yRange[0]), yRange[1] - yRange[0]);
    }
    if (typeof segRaw.cycles === 'number' && Number.isFinite(segRaw.cycles)) {
      seg.cycles = clamp(segRaw.cycles, 0.5, EXCITATION_PROGRAM_LIMITS.maxCycles);
    }
    if (typeof segRaw.freqStart === 'number' && Number.isFinite(segRaw.freqStart)) {
      seg.freqStart = clamp(segRaw.freqStart, 0, EXCITATION_PROGRAM_LIMITS.maxFreq);
    }
    if (typeof segRaw.freqEnd === 'number' && Number.isFinite(segRaw.freqEnd)) {
      seg.freqEnd = clamp(segRaw.freqEnd, 0, EXCITATION_PROGRAM_LIMITS.maxFreq);
    }
    segments.push(seg);
  }
  return {
    keyframes,
    segments,
    clampOutside: typeof raw.clampOutside === 'boolean' ? raw.clampOutside : true,
  };
}

export function sanitizeExcitationProgramV1(raw: unknown, warnings: ConfigWarning[]): ExcitationProgramV1 {
  if (!isPlainRecord(raw)) {
    return createEmptyExcitationProgram('time_t', 4);
  }
  const domain: ExcitationDomain = typeof raw.domain === 'string' && DOMAIN_SET.has(raw.domain)
    ? (raw.domain as ExcitationDomain)
    : 'time_t';
  const span = sanitizeNumberField(
    raw.span,
    domain === 'distance_x' ? 100 : 4,
    [EXCITATION_PROGRAM_LIMITS.minSpan, EXCITATION_PROGRAM_LIMITS.maxSpan],
    'program.span',
    warnings,
  );
  const tailDurationS = sanitizeNumberField(
    raw.tailDurationS,
    0.6,
    [0, EXCITATION_PROGRAM_LIMITS.maxTailDurationS],
    'program.tailDurationS',
    warnings,
  );
  const startTime = typeof raw.startTime === 'number' && Number.isFinite(raw.startTime) && raw.startTime >= 0
    ? raw.startTime
    : null;

  const parseFourCorner = (
    chanRaw: unknown,
    yRange: readonly [number, number],
    prefix: string,
  ): { dispatchMode?: WheelDispatchMode; corners: [PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null] } | null => {
    if (!isPlainRecord(chanRaw) || !Array.isArray(chanRaw.corners)) return null;
    const corners: [PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null] = [
      sanitizePiecewiseCurve(chanRaw.corners[0], yRange, span, `${prefix}.corners[0]`, warnings),
      sanitizePiecewiseCurve(chanRaw.corners[1], yRange, span, `${prefix}.corners[1]`, warnings),
      sanitizePiecewiseCurve(chanRaw.corners[2], yRange, span, `${prefix}.corners[2]`, warnings),
      sanitizePiecewiseCurve(chanRaw.corners[3], yRange, span, `${prefix}.corners[3]`, warnings),
    ];
    if (corners.every((c) => c === null)) return null;
    const dispatchMode = typeof chanRaw.dispatchMode === 'string' && DISPATCH_SET.has(chanRaw.dispatchMode)
      ? (chanRaw.dispatchMode as WheelDispatchMode)
      : undefined;
    return { ...(dispatchMode ? { dispatchMode } : {}), corners };
  };

  const road = parseFourCorner(raw.road, EXCITATION_PROGRAM_LIMITS.roadMm, 'program.road');
  const grip = parseFourCorner(raw.grip, EXCITATION_PROGRAM_LIMITS.gripScale, 'program.grip');

  const aeroRaw = isPlainRecord(raw.aero) ? raw.aero : null;
  const clScale = aeroRaw ? sanitizePiecewiseCurve(aeroRaw.clScale, EXCITATION_PROGRAM_LIMITS.clScale, span, 'program.aero.clScale', warnings) : null;
  const copDeltaPct = aeroRaw ? sanitizePiecewiseCurve(aeroRaw.copDeltaPct, EXCITATION_PROGRAM_LIMITS.copDeltaPct, span, 'program.aero.copDeltaPct', warnings) : null;
  const aero = clScale || copDeltaPct ? { clScale, copDeltaPct } : null;

  const driverRaw = isPlainRecord(raw.driver) ? raw.driver : null;
  const steerDeg = driverRaw ? sanitizePiecewiseCurve(driverRaw.steerDeg, EXCITATION_PROGRAM_LIMITS.steerDeg, span, 'program.driver.steerDeg', warnings) : null;
  const throttle = driverRaw ? sanitizePiecewiseCurve(driverRaw.throttle, EXCITATION_PROGRAM_LIMITS.throttle, span, 'program.driver.throttle', warnings) : null;
  const brake = driverRaw ? sanitizePiecewiseCurve(driverRaw.brake, EXCITATION_PROGRAM_LIMITS.brake, span, 'program.driver.brake', warnings) : null;
  const driver = steerDeg || throttle || brake ? { steerDeg, throttle, brake } : null;

  return {
    version: 1,
    domain,
    startTime,
    span,
    tailDurationS,
    road,
    grip,
    aero,
    driver,
  };
}

// ---------------------------------------------------------------------------
// Vehicle Tuning Preset Library persistence, CRUD & JSON round-trip
// ---------------------------------------------------------------------------

interface StoredVehicleLibraryEnvelope {
  readonly schemaVersion: typeof PRESET_LIBRARY_SCHEMA_VERSION;
  readonly presets: readonly VehicleTuningPreset[];
}

function makeUserPresetId(prefix: string, name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'custom';
  return `${prefix}-${slug}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function persistVehiclePresetLibrary(
  presets: readonly VehicleTuningPreset[],
  storage?: StorageLike | null,
): boolean {
  const store = resolveBrowserStorage(storage);
  if (!store) return false;
  const userPresets = presets.filter((p) => !p.builtin);
  const envelope: StoredVehicleLibraryEnvelope = {
    schemaVersion: PRESET_LIBRARY_SCHEMA_VERSION,
    presets: userPresets,
  };
  try {
    store.setItem(WORKSTATION_STORAGE_KEYS.vehiclePresets, JSON.stringify(envelope));
    return true;
  } catch {
    return false;
  }
}

export function loadVehiclePresetLibrary(
  storage?: StorageLike | null,
): PresetLibraryLoadResult<VehicleTuningPreset> {
  const store = resolveBrowserStorage(storage);
  const warnings: ConfigWarning[] = [];
  if (!store) {
    return {
      presets: [...BUILTIN_VEHICLE_PRESETS],
      migratedFromLegacy: false,
      warnings,
      memoryOnly: true,
    };
  }

  const raw = store.getItem(WORKSTATION_STORAGE_KEYS.vehiclePresets);
  if (raw !== null) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!hasForbiddenKeys(parsed) && isPlainRecord(parsed) && Array.isArray(parsed.presets)) {
        const userPresets: VehicleTuningPreset[] = [];
        const builtinIds = new Set(BUILTIN_VEHICLE_PRESETS.map((p) => p.id));
        for (const item of parsed.presets) {
          if (!isPlainRecord(item) || typeof item.id !== 'string' || typeof item.name !== 'string') continue;
          if (builtinIds.has(item.id)) continue;
          const now = new Date().toISOString();
          userPresets.push({
            id: item.id,
            name: item.name.trim() || '未命名调校预设',
            description: typeof item.description === 'string' ? item.description : '',
            builtin: false,
            createdAtIso: typeof item.createdAtIso === 'string' ? item.createdAtIso : now,
            updatedAtIso: typeof item.updatedAtIso === 'string' ? item.updatedAtIso : now,
            spec: sanitizeSpecV3(item.spec, warnings),
            setup: sanitizeSetupV3(item.setup, warnings),
          });
        }
        return {
          presets: [...BUILTIN_VEHICLE_PRESETS, ...userPresets],
          migratedFromLegacy: false,
          warnings,
          memoryOnly: false,
        };
      }
    } catch {
      warnings.push({
        path: WORKSTATION_STORAGE_KEYS.vehiclePresets,
        code: 'invalidType',
        message: 'Corrupted vehicle preset library in storage; fell back to built-in presets',
      });
    }
  }

  // Legacy migration: inspect legacy fs01.rig.setup.v3 / v2 / v1; if custom values differ from baseline, migrate as user preset.
  const legacy = loadPersistedRigConfig(store);
  const migratedSubsystems = diffModifiedSubsystems(
    { spec: legacy.config.spec, setup: legacy.config.setup },
    { spec: RIG_DEFAULTS.spec, setup: RIG_DEFAULTS.setup },
  );
  if (legacy.sources.setup !== 'default' && migratedSubsystems.length > 0) {
    const now = new Date().toISOString();
    const migratedPreset: VehicleTuningPreset = {
      id: 'user-migrated-legacy-setup',
      name: '历史迁移调校',
      description: `从旧版配置 (${legacy.sources.setup}) 自动迁移`,
      builtin: false,
      createdAtIso: now,
      updatedAtIso: now,
      spec: cloneSpec(legacy.config.spec),
      setup: cloneSetup(legacy.config.setup),
    };
    const next = [...BUILTIN_VEHICLE_PRESETS, migratedPreset];
    persistVehiclePresetLibrary(next, store);
    return {
      presets: next,
      migratedFromLegacy: true,
      warnings: [...warnings, ...legacy.warnings],
      memoryOnly: false,
    };
  }

  return {
    presets: [...BUILTIN_VEHICLE_PRESETS],
    migratedFromLegacy: false,
    warnings,
    memoryOnly: false,
  };
}

export function saveVehiclePreset(
  presets: readonly VehicleTuningPreset[],
  input: {
    readonly id?: string;
    readonly name: string;
    readonly description?: string;
    readonly spec: SpecV3;
    readonly setup: SetupV3;
  },
  storage?: StorageLike | null,
): {
  readonly presets: readonly VehicleTuningPreset[];
  readonly saved: VehicleTuningPreset;
  readonly persisted: boolean;
} {
  const trimmedName = input.name.trim() || '自定义调校预设';
  const now = new Date().toISOString();
  const existingIdx = input.id
    ? presets.findIndex((p) => p.id === input.id && !p.builtin)
    : presets.findIndex((p) => !p.builtin && p.name === trimmedName);

  const existing = existingIdx >= 0 ? presets[existingIdx]! : null;
  const saved: VehicleTuningPreset = {
    id: existing ? existing.id : makeUserPresetId('veh', trimmedName),
    name: trimmedName,
    description: input.description ?? existing?.description ?? '',
    builtin: false,
    createdAtIso: existing ? existing.createdAtIso : now,
    updatedAtIso: now,
    spec: cloneSpec(input.spec),
    setup: cloneSetup(input.setup),
  };

  const next = existingIdx >= 0
    ? presets.map((p, idx) => (idx === existingIdx ? saved : p))
    : [...presets, saved];

  const persisted = persistVehiclePresetLibrary(next, storage);
  return { presets: next, saved, persisted };
}

export function deleteVehiclePreset(
  presets: readonly VehicleTuningPreset[],
  presetId: string,
  storage?: StorageLike | null,
): {
  readonly presets: readonly VehicleTuningPreset[];
  readonly deleted: boolean;
  readonly persisted: boolean;
} {
  const target = presets.find((p) => p.id === presetId);
  if (!target || target.builtin) {
    return { presets, deleted: false, persisted: false };
  }
  const next = presets.filter((p) => p.id !== presetId);
  const persisted = persistVehiclePresetLibrary(next, storage);
  return { presets: next, deleted: true, persisted };
}

export function exportVehiclePresetJson(preset: VehicleTuningPreset): string {
  return JSON.stringify(
    {
      kind: 'fs01-vehicle-tuning-preset',
      schemaVersion: PRESET_LIBRARY_SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      preset: {
        name: preset.name,
        description: preset.description,
        spec: preset.spec,
        setup: preset.setup,
      },
    },
    null,
    2,
  );
}

export function importVehiclePresetJson(rawJson: string): PresetJsonImportResult<VehicleTuningPreset> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    throw new Error(`Invalid vehicle preset JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (hasForbiddenKeys(parsed) || !isPlainRecord(parsed)) {
    throw new Error('Rejected invalid or unsafe vehicle preset JSON');
  }
  const warnings: ConfigWarning[] = [];
  const body = isPlainRecord(parsed.preset) ? parsed.preset : parsed;
  if (!isPlainRecord(body.spec) && !isPlainRecord(body.setup)) {
    throw new Error('Vehicle preset JSON must include spec or setup object');
  }
  const name = typeof body.name === 'string' && body.name.trim().length > 0
    ? body.name.trim()
    : '导入的调校预设';
  const description = typeof body.description === 'string' ? body.description : '';
  const now = new Date().toISOString();
  const preset: VehicleTuningPreset = {
    id: makeUserPresetId('veh', name),
    name,
    description,
    builtin: false,
    createdAtIso: now,
    updatedAtIso: now,
    spec: sanitizeSpecV3(body.spec, warnings),
    setup: sanitizeSetupV3(body.setup, warnings),
  };
  return { preset, warnings, migratedProvingGround: false };
}

// ---------------------------------------------------------------------------
// Excitation Program Preset Library persistence, CRUD & JSON round-trip
// ---------------------------------------------------------------------------

interface StoredExcitationLibraryEnvelope {
  readonly schemaVersion: typeof PRESET_LIBRARY_SCHEMA_VERSION;
  readonly presets: readonly ExcitationProgramPreset[];
}

export function persistExcitationPresetLibrary(
  presets: readonly ExcitationProgramPreset[],
  storage?: StorageLike | null,
): boolean {
  const store = resolveBrowserStorage(storage);
  if (!store) return false;
  const userPresets = presets.filter((p) => !p.builtin);
  const envelope: StoredExcitationLibraryEnvelope = {
    schemaVersion: PRESET_LIBRARY_SCHEMA_VERSION,
    presets: userPresets,
  };
  try {
    store.setItem(WORKSTATION_STORAGE_KEYS.excitationPresets, JSON.stringify(envelope));
    return true;
  } catch {
    return false;
  }
}

export function loadExcitationPresetLibrary(
  storage?: StorageLike | null,
): PresetLibraryLoadResult<ExcitationProgramPreset> {
  const store = resolveBrowserStorage(storage);
  const warnings: ConfigWarning[] = [];
  if (!store) {
    return {
      presets: [...BUILTIN_EXCITATION_PRESETS],
      migratedFromLegacy: false,
      warnings,
      memoryOnly: true,
    };
  }

  const raw = store.getItem(WORKSTATION_STORAGE_KEYS.excitationPresets);
  if (raw !== null) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!hasForbiddenKeys(parsed) && isPlainRecord(parsed) && Array.isArray(parsed.presets)) {
        const userPresets: ExcitationProgramPreset[] = [];
        const builtinIds = new Set(BUILTIN_EXCITATION_PRESETS.map((p) => p.id));
        let migratedAnyPg = false;
        for (const item of parsed.presets) {
          if (!isPlainRecord(item) || typeof item.id !== 'string' || typeof item.name !== 'string') continue;
          if (builtinIds.has(item.id)) continue;
          const now = new Date().toISOString();
          const condRes = sanitizeConditionV3ForWorkstation(item.condition, warnings);
          if (condRes.migratedProvingGround) migratedAnyPg = true;
          userPresets.push({
            id: item.id,
            name: item.name.trim() || '未命名激励预设',
            description: typeof item.description === 'string' ? item.description : '',
            builtin: false,
            createdAtIso: typeof item.createdAtIso === 'string' ? item.createdAtIso : now,
            updatedAtIso: typeof item.updatedAtIso === 'string' ? item.updatedAtIso : now,
            condition: condRes.condition,
            program: sanitizeExcitationProgramV1(item.program, warnings),
          });
        }
        return {
          presets: [...BUILTIN_EXCITATION_PRESETS, ...userPresets],
          migratedFromLegacy: migratedAnyPg,
          warnings,
          memoryOnly: false,
        };
      }
    } catch {
      warnings.push({
        path: WORKSTATION_STORAGE_KEYS.excitationPresets,
        code: 'invalidType',
        message: 'Corrupted excitation preset library in storage; fell back to built-in presets',
      });
    }
  }

  // Legacy migration: detect legacy condition (especially legacy provingGround conditions).
  const legacy = loadPersistedRigConfig(store);
  const condDiffers = legacy.sources.condition !== 'default' && (
    legacy.config.condition.venue === 'provingGround'
    || Math.abs(legacy.config.condition.speedKph - RIG_DEFAULTS.condition.speedKph) > 1e-4
    || Math.abs(legacy.config.condition.slope - RIG_DEFAULTS.condition.slope) > 1e-4
    || Math.abs(legacy.config.condition.surfaceGrip - RIG_DEFAULTS.condition.surfaceGrip) > 1e-4
  );
  if (condDiffers) {
    const now = new Date().toISOString();
    const normalized = cloneConditionRigCanonical(legacy.config.condition);
    const domain: ExcitationDomain = normalized.condition.speedKph > 1 ? 'distance_x' : 'time_t';
    const migratedPreset: ExcitationProgramPreset = {
      id: 'user-migrated-legacy-condition',
      name: normalized.migratedProvingGround ? '历史试验场工况(已转台架)' : '历史迁移工况',
      description: normalized.migratedProvingGround
        ? '旧版 provingGround 工况已无损映射至单一动态实验台视图'
        : `从旧版工况 (${legacy.sources.condition}) 自动迁移`,
      builtin: false,
      createdAtIso: now,
      updatedAtIso: now,
      condition: normalized.condition,
      program: createEmptyExcitationProgram(domain, domain === 'distance_x' ? 100 : 4),
    };
    const next = [...BUILTIN_EXCITATION_PRESETS, migratedPreset];
    persistExcitationPresetLibrary(next, store);
    return {
      presets: next,
      migratedFromLegacy: true,
      warnings: [...warnings, ...legacy.warnings],
      memoryOnly: false,
    };
  }

  return {
    presets: [...BUILTIN_EXCITATION_PRESETS],
    migratedFromLegacy: false,
    warnings,
    memoryOnly: false,
  };
}

export function saveExcitationPreset(
  presets: readonly ExcitationProgramPreset[],
  input: {
    readonly id?: string;
    readonly name: string;
    readonly description?: string;
    readonly condition: ConditionV3;
    readonly program: ExcitationProgramV1;
  },
  storage?: StorageLike | null,
): {
  readonly presets: readonly ExcitationProgramPreset[];
  readonly saved: ExcitationProgramPreset;
  readonly persisted: boolean;
} {
  const trimmedName = input.name.trim() || '自定义激励预设';
  const now = new Date().toISOString();
  const existingIdx = input.id
    ? presets.findIndex((p) => p.id === input.id && !p.builtin)
    : presets.findIndex((p) => !p.builtin && p.name === trimmedName);
  const existing = existingIdx >= 0 ? presets[existingIdx]! : null;
  const normalized = cloneConditionRigCanonical(input.condition);
  const saved: ExcitationProgramPreset = {
    id: existing ? existing.id : makeUserPresetId('exc', trimmedName),
    name: trimmedName,
    description: input.description ?? existing?.description ?? '',
    builtin: false,
    createdAtIso: existing ? existing.createdAtIso : now,
    updatedAtIso: now,
    condition: normalized.condition,
    program: cloneExcitationProgram(input.program),
  };

  const next = existingIdx >= 0
    ? presets.map((p, idx) => (idx === existingIdx ? saved : p))
    : [...presets, saved];

  const persisted = persistExcitationPresetLibrary(next, storage);
  return { presets: next, saved, persisted };
}

export function deleteExcitationPreset(
  presets: readonly ExcitationProgramPreset[],
  presetId: string,
  storage?: StorageLike | null,
): {
  readonly presets: readonly ExcitationProgramPreset[];
  readonly deleted: boolean;
  readonly persisted: boolean;
} {
  const target = presets.find((p) => p.id === presetId);
  if (!target || target.builtin) {
    return { presets, deleted: false, persisted: false };
  }
  const next = presets.filter((p) => p.id !== presetId);
  const persisted = persistExcitationPresetLibrary(next, storage);
  return { presets: next, deleted: true, persisted };
}

export function exportExcitationPresetJson(preset: ExcitationProgramPreset): string {
  return JSON.stringify(
    {
      kind: 'fs01-excitation-program-preset',
      schemaVersion: PRESET_LIBRARY_SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      preset: {
        name: preset.name,
        description: preset.description,
        condition: { ...preset.condition, venue: 'rig' },
        program: preset.program,
      },
    },
    null,
    2,
  );
}

export function importExcitationPresetJson(rawJson: string): PresetJsonImportResult<ExcitationProgramPreset> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    throw new Error(`Invalid excitation preset JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (hasForbiddenKeys(parsed) || !isPlainRecord(parsed)) {
    throw new Error('Rejected invalid or unsafe excitation preset JSON');
  }
  const warnings: ConfigWarning[] = [];
  const body = isPlainRecord(parsed.preset) ? parsed.preset : parsed;
  if (!isPlainRecord(body.condition) && !isPlainRecord(body.program)) {
    throw new Error('Excitation preset JSON must include condition or program object');
  }
  const name = typeof body.name === 'string' && body.name.trim().length > 0
    ? body.name.trim()
    : '导入的激励预设';
  const description = typeof body.description === 'string' ? body.description : '';
  const condRes = sanitizeConditionV3ForWorkstation(body.condition, warnings);
  const program = sanitizeExcitationProgramV1(body.program, warnings);
  const now = new Date().toISOString();
  const preset: ExcitationProgramPreset = {
    id: makeUserPresetId('exc', name),
    name,
    description,
    builtin: false,
    createdAtIso: now,
    updatedAtIso: now,
    condition: condRes.condition,
    program,
  };
  return {
    preset,
    warnings,
    migratedProvingGround: condRes.migratedProvingGround,
  };
}

// ---------------------------------------------------------------------------
// GraphicsSettingsV1 local persistence
// ---------------------------------------------------------------------------

export function loadPersistedGraphicsSettings(storage?: StorageLike | null): GraphicsSettingsV1 {
  const store = resolveBrowserStorage(storage);
  if (!store) return { ...DEFAULT_GRAPHICS_SETTINGS };
  const raw = store.getItem(WORKSTATION_STORAGE_KEYS.graphicsSettings);
  if (!raw) return { ...DEFAULT_GRAPHICS_SETTINGS };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (hasForbiddenKeys(parsed) || !isPlainRecord(parsed)) {
      return { ...DEFAULT_GRAPHICS_SETTINGS };
    }
    const patch: Partial<GraphicsSettingsV1> = {};
    if (typeof parsed.preset === 'string') {
      patch.preset = parsed.preset as GraphicsSettingsV1['preset'];
    }
    if (typeof parsed.renderScalePct === 'number' && Number.isFinite(parsed.renderScalePct)) {
      patch.renderScalePct = clamp(
        parsed.renderScalePct,
        GRAPHICS_SETTINGS_RANGES.renderScalePct[0],
        GRAPHICS_SETTINGS_RANGES.renderScalePct[1],
      );
    }
    if (parsed.antiAliasing === 'off' || parsed.antiAliasing === 'smaa' || parsed.antiAliasing === 'msaa_smaa') {
      patch.antiAliasing = parsed.antiAliasing;
    }
    if (parsed.geometryTier === 'standard' || parsed.geometryTier === 'highPoly') {
      patch.geometryTier = parsed.geometryTier;
    }
    if (parsed.shadowResolution === 1024 || parsed.shadowResolution === 2048 || parsed.shadowResolution === 4096 || parsed.shadowResolution === 8192) {
      patch.shadowResolution = parsed.shadowResolution;
    }
    if (parsed.gtaoTier === 'off' || parsed.gtaoTier === 'half_16' || parsed.gtaoTier === 'full_16' || parsed.gtaoTier === 'full_32') {
      patch.gtaoTier = parsed.gtaoTier;
    }
    if (typeof parsed.bloomIntensity === 'number' && Number.isFinite(parsed.bloomIntensity)) {
      patch.bloomIntensity = clamp(
        parsed.bloomIntensity,
        GRAPHICS_SETTINGS_RANGES.bloomIntensity[0],
        GRAPHICS_SETTINGS_RANGES.bloomIntensity[1],
      );
    }
    if (
      parsed.fpsCap === 'vsync'
      || parsed.fpsCap === '60'
      || parsed.fpsCap === '120'
      || parsed.fpsCap === '144'
      || parsed.fpsCap === '240'
      || parsed.fpsCap === 'uncapped'
    ) {
      patch.fpsCap = parsed.fpsCap;
    }
    return resolveGraphicsSettings(patch);
  } catch {
    return { ...DEFAULT_GRAPHICS_SETTINGS };
  }
}

export function persistGraphicsSettings(
  settings: GraphicsSettingsV1,
  storage?: StorageLike | null,
): boolean {
  const store = resolveBrowserStorage(storage);
  if (!store) return false;
  try {
    store.setItem(WORKSTATION_STORAGE_KEYS.graphicsSettings, JSON.stringify(settings));
    return true;
  } catch {
    return false;
  }
}
