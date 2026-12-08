import {
  DEFAULT_BOUNDARY_CONDITION_V1,
  DEFAULT_GRAPHICS_SETTINGS,
  DEFAULT_SETUP_V1,
  DEFAULT_VEHICLE_SPEC_V1,
  SUBSYSTEM_IDS,
  SUBSYSTEM_REGISTRY,
  createDefaultBoundaryConditionV1,
  createDefaultPhysicsInputV1,
  createDefaultSetupV1,
  createDefaultVehicleSpecV1,
  normalizeBoundaryCondition,
  resolveGraphicsSettings,
  validateBoundaryCondition,
  validateExcitationFunctions,
  validateGraphicsSettings,
  validateSetup,
  validateVehicleSpec,
  type BoundaryConditionV1,
  type CurveKeyframeV1,
  type CurveSegmentV1,
  type ExcitationFunctionsV1,
  type GraphicsSettingsV1,
  type PiecewiseCurveV1,
  type SetupV1,
  type StaticFeatures,
  type SubsystemFieldPath,
  type SubsystemId,
  type VehicleSpecV1,
} from '@fs01/protocol';
import {
  clampToProductEnvelope,
  cloneExcitationFunctions,
  cloneVehicleSpec,
  lockSuspensionGeometryToF12026,
  matchAlignedExcitationPresetId,
  matchAlignedSetupPresetId,
} from '../machines/envelope';
import { STORAGE_KEYS, STORAGE_SCHEMA_VERSION } from '../persistence/defaults';
import type { StorageLike } from '../persistence/storage';
import { clonePiecewiseCurve } from './premapper-preview';

export const PRESET_LIBRARY_SCHEMA_VERSION = STORAGE_SCHEMA_VERSION;

export const WORKSTATION_STORAGE_KEYS = Object.freeze({
  vehiclePresets: STORAGE_KEYS.vehiclePresets,
  excitationPresets: STORAGE_KEYS.excitationPresets,
  displayPreferences: STORAGE_KEYS.displayPreferences,
} as const);

export interface VehicleConfigSlice {
  readonly vehicle: VehicleSpecV1;
  readonly setup: SetupV1;
}

export interface VehicleTuningPreset {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly builtin: boolean;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
  readonly vehicle: VehicleSpecV1;
  readonly setup: SetupV1;
}

export interface ExcitationProgramPreset {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly builtin: boolean;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
  readonly boundary: BoundaryConditionV1;
  readonly excitation: ExcitationFunctionsV1;
}

export interface SubsystemFieldDiff {
  readonly path: SubsystemFieldPath;
  readonly field: string;
  readonly layer: 'vehicle' | 'setup';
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
  readonly warnings: readonly string[];
  readonly memoryOnly: boolean;
}

export interface PresetJsonImportResult<T> {
  readonly preset: T;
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasForbiddenKeys(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasForbiddenKeys);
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

export function cloneExcitationProgram(
  excitation: ExcitationFunctionsV1,
): ExcitationFunctionsV1 {
  return cloneExcitationFunctions(excitation)!;
}

function makeVehiclePreset(input: {
  id: string;
  name: string;
  description: string;
  vehiclePatch?: Partial<Omit<VehicleSpecV1, 'frontSuspension' | 'rearSuspension'>>;
  setupPatch?: Partial<SetupV1>;
}): VehicleTuningPreset {
  const baseVehicle = createDefaultVehicleSpecV1();
  const baseSetup = createDefaultSetupV1();
  const merged = clampToProductEnvelope(
    {
      vehicle: lockSuspensionGeometryToF12026({
        ...baseVehicle,
        ...input.vehiclePatch,
      }),
      setup: {
        ...baseSetup,
        ...input.setupPatch,
      },
      boundary: createDefaultBoundaryConditionV1(),
      excitation: null,
    },
    { lockSuspensionGeometry: true },
  );
  return Object.freeze({
    id: input.id,
    name: input.name,
    description: input.description,
    builtin: true,
    createdAtIso: BUILTIN_TIMESTAMP,
    updatedAtIso: BUILTIN_TIMESTAMP,
    vehicle: Object.freeze(merged.vehicle),
    setup: Object.freeze(merged.setup),
  });
}

export const BUILTIN_VEHICLE_PRESETS: readonly VehicleTuningPreset[] = Object.freeze([
  makeVehiclePreset({
    id: 'builtin-standard-2026',
    name: '2026 标准均衡',
    description: '2026 新规出厂均衡基线：前后同轴扭杆与气动分配均衡，适合作为多预设对比基准 A',
  }),
  makeVehiclePreset({
    id: 'builtin-stiff-front-antidive',
    name: '硬前悬抗俯冲',
    description: '强化前同轴扭杆、前减振与前防倾杆刚度并前移制动偏置，显著抑制重刹点头与吃路肩触底',
    setupPatch: {
      torsionRateF: 2180,
      damperRateF: 3300,
      arbRateF: 685,
      rodLengthDeltaMmF: 1.5,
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
      torsionRateF: 1300,
      torsionRateR: 1570,
      arbRateF: 335,
      arbRateR: 453,
      rodLengthDeltaMmF: 1.0,
      rodLengthDeltaMmR: -1.5,
    },
  }),
  makeVehiclePreset({
    id: 'builtin-soft-arb-wet',
    name: '软防倾雨地设定',
    description: '半雨胎 Inter + 软防倾杆 + 螺套抬高车高 + 后移制动偏置，提升湿滑 μ-Split 工况下的可控性与抗抱死裕度',
    setupPatch: {
      tireCompound: 'Inter',
      arbRateF: 180,
      arbRateR: 210,
      torsionRateF: 1165,
      torsionRateR: 1385,
      damperRateF: 2070,
      damperRateR: 15100,
      rodLengthDeltaMmF: 3.0,
      rodLengthDeltaMmR: -3.5,
      brakeBias: 53.5,
      aeroLevel: 82,
    },
  }),
  makeVehiclePreset({
    id: 'builtin-low-drag-high-speed',
    name: '低阻高速设定',
    description: '低阻高速气动构型 + 较硬前后扭杆与低重心平台，强化高速直线效率与重刹稳定性',
    vehiclePatch: {
      dryMass: 760,
      inertiaScale: 0.94,
      aeroRefCdA: 0.95,
    },
    setupPatch: {
      frontWeightPct: 46.2,
      cgHeight: 0.28,
      torsionRateF: 1820,
      torsionRateR: 2050,
      aeroLevel: 35,
      aeroBalance: 43.0,
      rodLengthDeltaMmF: -1.5,
      rodLengthDeltaMmR: 0.2,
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
  boundaryPatch: Partial<BoundaryConditionV1>;
  excitation: ExcitationFunctionsV1;
}): ExcitationProgramPreset {
  const boundary = normalizeBoundaryCondition({
    ...DEFAULT_BOUNDARY_CONDITION_V1,
    ...input.boundaryPatch,
  });
  return Object.freeze({
    id: input.id,
    name: input.name,
    description: input.description,
    builtin: true,
    createdAtIso: BUILTIN_TIMESTAMP,
    updatedAtIso: BUILTIN_TIMESTAMP,
    boundary: Object.freeze(boundary),
    excitation: input.excitation,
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
    { x: 0.4, y: 0 },
    { x: 3.0, y: 0 },
  ],
  [
    { kind: 'linear' },
    { kind: 'bump', amplitude: 22 },
    { kind: 'linear' },
  ],
);

export const BUILTIN_EXCITATION_PRESETS: readonly ExcitationProgramPreset[] = Object.freeze([
  makeExcitationPreset({
    id: 'builtin-kerb-10m-heavy-brake',
    name: '10m左吃路肩+重刹',
    description: '180 km/h 巡航进入，10m 处左侧两轮吃 38mm 路肩凸包（后轮自动滞后 L）并叠加 92% 重刹',
    boundaryPatch: {
      speedKph: 180,
      targetLatG: 0,
      surfaceGrip: 1.4,
      slopeDeg: 0,
      bankDeg: 0,
      speedHold: false,
    },
    excitation: {
      domain: 'distance_x',
      span: 80,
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
    boundaryPatch: {
      speedKph: 200,
      targetLatG: 0,
      surfaceGrip: 1.4,
      slopeDeg: 0,
      bankDeg: 0,
      speedHold: false,
    },
    excitation: {
      domain: 'distance_x',
      span: 90,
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
    boundaryPatch: {
      speedKph: 240,
      targetLatG: 0,
      surfaceGrip: 1.4,
      slopeDeg: 0,
      bankDeg: 0,
      speedHold: true,
    },
    excitation: {
      domain: 'time_t',
      span: 5.0,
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
    boundaryPatch: {
      speedKph: 0,
      targetLatG: 0,
      surfaceGrip: 1.4,
      slopeDeg: 0,
      bankDeg: 0,
      speedHold: false,
    },
    excitation: {
      domain: 'time_t',
      span: 6.0,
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
    boundaryPatch: {
      speedKph: 0,
      targetLatG: 0,
      surfaceGrip: 1.4,
      slopeDeg: 0,
      bankDeg: 0,
      speedHold: false,
    },
    excitation: {
      domain: 'time_t',
      span: 3.0,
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

export function matchVehiclePresetId(
  vehicle: Readonly<VehicleSpecV1>,
  setup: Readonly<SetupV1>,
  presets: readonly VehicleTuningPreset[] = BUILTIN_VEHICLE_PRESETS,
): string | null {
  return matchAlignedSetupPresetId(vehicle, setup, presets);
}

export function matchExcitationPresetId(
  boundary: Readonly<BoundaryConditionV1>,
  excitation: Readonly<ExcitationFunctionsV1> | null,
  presets: readonly ExcitationProgramPreset[] = BUILTIN_EXCITATION_PRESETS,
): string | null {
  return matchAlignedExcitationPresetId(boundary, excitation, presets);
}

function valuesDiffer(a: number | string, b: number | string, eps = 1e-6): boolean {
  if (typeof a === 'number' && typeof b === 'number') {
    return Math.abs(a - b) > eps;
  }
  return a !== b;
}

export function diffSubsystemFields(
  subsystemId: SubsystemId,
  current: VehicleConfigSlice,
  baseline: VehicleConfigSlice = {
    vehicle: DEFAULT_VEHICLE_SPEC_V1,
    setup: DEFAULT_SETUP_V1,
  },
): SubsystemFieldDiff[] {
  const meta = SUBSYSTEM_REGISTRY[subsystemId];
  const diffs: SubsystemFieldDiff[] = [];

  for (const field of meta.vehicleFields) {
    if (field === 'frontSuspension' || field === 'rearSuspension') continue;
    const curVal = current.vehicle[field] as number;
    const baseVal = baseline.vehicle[field] as number;
    if (valuesDiffer(curVal, baseVal)) {
      diffs.push({
        path: `vehicle.${field}`,
        field,
        layer: 'vehicle',
        current: curVal,
        baseline: baseVal,
        delta: curVal - baseVal,
      });
    }
  }

  for (const field of meta.setupFields) {
    const curVal = current.setup[field];
    const baseVal = baseline.setup[field];
    if (valuesDiffer(curVal, baseVal)) {
      diffs.push({
        path: `setup.${field}`,
        field,
        layer: 'setup',
        current: curVal,
        baseline: baseVal,
        delta: typeof curVal === 'number' && typeof baseVal === 'number' ? curVal - baseVal : null,
      });
    }
  }

  return diffs;
}

export function diffModifiedSubsystems(
  current: VehicleConfigSlice,
  baseline: VehicleConfigSlice = {
    vehicle: DEFAULT_VEHICLE_SPEC_V1,
    setup: DEFAULT_SETUP_V1,
  },
): SubsystemId[] {
  const modified: SubsystemId[] = [];
  for (const id of SUBSYSTEM_IDS) {
    if (diffSubsystemFields(id, current, baseline).length > 0) {
      modified.push(id);
    }
  }
  return modified;
}

export function resetSubsystemToBaseline(
  subsystemId: SubsystemId,
  current: VehicleConfigSlice,
  baseline: VehicleConfigSlice = {
    vehicle: DEFAULT_VEHICLE_SPEC_V1,
    setup: DEFAULT_SETUP_V1,
  },
): VehicleConfigSlice {
  const meta = SUBSYSTEM_REGISTRY[subsystemId];
  const nextVehicle: VehicleSpecV1 = cloneVehicleSpec(current.vehicle);
  const nextSetup: SetupV1 = { ...current.setup };

  for (const field of meta.vehicleFields) {
    if (field === 'frontSuspension' || field === 'rearSuspension') continue;
    (nextVehicle as unknown as Record<string, unknown>)[field] = baseline.vehicle[field];
  }
  for (const field of meta.setupFields) {
    (nextSetup as unknown as Record<string, unknown>)[field] = baseline.setup[field];
  }

  return {
    vehicle: lockSuspensionGeometryToF12026(nextVehicle),
    setup: nextSetup,
  };
}

export function computeVehicleKeySummary(
  current: VehicleConfigSlice,
  staticFeatures: StaticFeatures | null,
  baseline: VehicleConfigSlice = {
    vehicle: DEFAULT_VEHICLE_SPEC_V1,
    setup: DEFAULT_SETUP_V1,
  },
): VehicleKeySummary {
  const modifiedSubsystems = diffModifiedSubsystems(current, baseline);
  let activeModCount = 0;
  for (const id of modifiedSubsystems) {
    activeModCount += diffSubsystemFields(id, current, baseline).length;
  }

  const dryMassKg = current.vehicle.dryMass;
  const fuelMassKg = current.setup.fuelMass;
  const totalMassKg = dryMassKg + fuelMassKg;
  const v300 = 300 / 3.6;
  const q300 = 0.5 * 1.225 * v300 * v300;
  const wing = Math.max(0, Math.min(1, current.setup.aeroLevel / 100));
  const estDownforce300 = q300 * current.vehicle.aeroRefClA * wing;
  const estDrag300 = q300 * current.vehicle.aeroRefCdA * (0.55 + 0.45 * wing);

  return {
    dryMassKg,
    fuelMassKg,
    totalMassKg,
    frontWeightPct: staticFeatures?.frontWeightPct ?? current.setup.frontWeightPct,
    frontRollStiffnessPct: staticFeatures?.frontRollStiffnessPct ?? 50,
    aeroBalancePct: staticFeatures?.aeroBalancePct ?? current.setup.aeroBalance,
    frequenciesHz: staticFeatures
      ? {
          heave: staticFeatures.frequencies.heave,
          pitch: staticFeatures.frequencies.pitch,
          roll: staticFeatures.frequencies.roll,
        }
      : { heave: 0, pitch: 0, roll: 0 },
    staticRideHeightMm: staticFeatures
      ? {
          front: staticFeatures.rideHeightStaticMm.front,
          rear: staticFeatures.rideHeightStaticMm.rear,
        }
      : { front: 30, rear: 45 },
    bumpStopGapMm: staticFeatures
      ? {
          front: staticFeatures.bumpStopGapMm.front,
          rear: staticFeatures.bumpStopGapMm.rear,
        }
      : {
          front: current.setup.bumpStopGapF,
          rear: current.setup.bumpStopGapR,
        },
    downforceAt300N: staticFeatures?.downforceAt300N ?? estDownforce300,
    dragAt300N: staticFeatures?.dragAt300N ?? estDrag300,
    modifiedSubsystems,
    activeModCount,
  };
}

interface StoredVehicleLibraryEnvelope {
  readonly schemaVersion: typeof PRESET_LIBRARY_SCHEMA_VERSION;
  readonly userPresets: readonly VehicleTuningPreset[];
}

interface StoredExcitationLibraryEnvelope {
  readonly schemaVersion: typeof PRESET_LIBRARY_SCHEMA_VERSION;
  readonly userPresets: readonly ExcitationProgramPreset[];
}

function makeUserPresetId(prefix: string, name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const stamp = Date.now().toString(36);
  const rand = Math.floor(Math.random() * 0xffff).toString(36);
  return `${prefix}-${slug || 'custom'}-${stamp}-${rand}`;
}

function sanitizeStoredVehiclePreset(raw: unknown): VehicleTuningPreset | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.id !== 'string' || raw.id.trim().length === 0) return null;
  if (typeof raw.name !== 'string' || raw.name.trim().length === 0) return null;
  try {
    const vehicle = validateVehicleSpec(raw.vehicle, 'preset.vehicle');
    const setup = validateSetup(raw.setup, 'preset.setup');
    const clamped = clampToProductEnvelope(
      {
        vehicle,
        setup,
        boundary: createDefaultBoundaryConditionV1(),
        excitation: null,
      },
      { lockSuspensionGeometry: true },
    );
    const now = new Date().toISOString();
    return {
      id: raw.id.trim(),
      name: raw.name.trim(),
      description: typeof raw.description === 'string' ? raw.description : '',
      builtin: false,
      createdAtIso: typeof raw.createdAtIso === 'string' ? raw.createdAtIso : now,
      updatedAtIso: typeof raw.updatedAtIso === 'string' ? raw.updatedAtIso : now,
      vehicle: clamped.vehicle,
      setup: clamped.setup,
    };
  } catch {
    return null;
  }
}

function sanitizeStoredExcitationPreset(raw: unknown): ExcitationProgramPreset | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.id !== 'string' || raw.id.trim().length === 0) return null;
  if (typeof raw.name !== 'string' || raw.name.trim().length === 0) return null;
  try {
    const boundary = validateBoundaryCondition(raw.boundary, 'preset.boundary');
    const excitation = validateExcitationFunctions(raw.excitation, 'preset.excitation');
    const clamped = clampToProductEnvelope(
      {
        ...createDefaultPhysicsInputV1(),
        boundary,
        excitation,
      },
      { lockSuspensionGeometry: true },
    );
    if (!clamped.excitation) return null;
    const now = new Date().toISOString();
    return {
      id: raw.id.trim(),
      name: raw.name.trim(),
      description: typeof raw.description === 'string' ? raw.description : '',
      builtin: false,
      createdAtIso: typeof raw.createdAtIso === 'string' ? raw.createdAtIso : now,
      updatedAtIso: typeof raw.updatedAtIso === 'string' ? raw.updatedAtIso : now,
      boundary: clamped.boundary,
      excitation: clamped.excitation,
    };
  } catch {
    return null;
  }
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
    userPresets,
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
  const warnings: string[] = [];
  if (!store) {
    return {
      presets: [...BUILTIN_VEHICLE_PRESETS],
      warnings,
      memoryOnly: true,
    };
  }
  const userPresets: VehicleTuningPreset[] = [];
  const builtinIds = new Set(BUILTIN_VEHICLE_PRESETS.map((p) => p.id));
  const seenIds = new Set<string>(builtinIds);
  try {
    const raw = store.getItem(WORKSTATION_STORAGE_KEYS.vehiclePresets);
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw);
      if (
        !hasForbiddenKeys(parsed)
        && isPlainRecord(parsed)
        && parsed.schemaVersion === PRESET_LIBRARY_SCHEMA_VERSION
        && Array.isArray(parsed.userPresets)
      ) {
        for (const item of parsed.userPresets) {
          const valid = sanitizeStoredVehiclePreset(item);
          if (valid && !seenIds.has(valid.id)) {
            seenIds.add(valid.id);
            userPresets.push(valid);
          }
        }
      } else {
        warnings.push('Ignored incompatible vehicle preset storage');
      }
    }
  } catch {
    warnings.push('Failed to parse persisted vehicle presets');
  }
  return {
    presets: [...BUILTIN_VEHICLE_PRESETS, ...userPresets],
    warnings,
    memoryOnly: false,
  };
}

export function saveVehiclePreset(
  existing: readonly VehicleTuningPreset[],
  input: {
    readonly id?: string;
    readonly name: string;
    readonly description?: string;
    readonly vehicle: VehicleSpecV1;
    readonly setup: SetupV1;
  },
  storage?: StorageLike | null,
): { readonly presets: readonly VehicleTuningPreset[]; readonly result: PresetSaveResult<VehicleTuningPreset> } {
  const trimmedName = input.name.trim() || '未命名车辆调校';
  const now = new Date().toISOString();
  const clamped = clampToProductEnvelope(
    {
      vehicle: validateVehicleSpec(input.vehicle, 'preset.vehicle'),
      setup: validateSetup(input.setup, 'preset.setup'),
      boundary: createDefaultBoundaryConditionV1(),
      excitation: null,
    },
    { lockSuspensionGeometry: true },
  );
  const requestedId = input.id?.trim();
  const existingIdx = requestedId
    ? existing.findIndex((p) => p.id === requestedId && !p.builtin)
    : -1;
  const preset: VehicleTuningPreset = {
    id: existingIdx >= 0 ? existing[existingIdx]!.id : makeUserPresetId('user-veh', trimmedName),
    name: trimmedName,
    description: input.description?.trim() ?? '',
    builtin: false,
    createdAtIso: existingIdx >= 0 ? existing[existingIdx]!.createdAtIso : now,
    updatedAtIso: now,
    vehicle: clamped.vehicle,
    setup: clamped.setup,
  };
  const next = [...existing];
  if (existingIdx >= 0) {
    next[existingIdx] = preset;
  } else {
    next.push(preset);
  }
  const persisted = persistVehiclePresetLibrary(next, storage);
  return { presets: next, result: { preset, persisted } };
}

export function deleteVehiclePreset(
  existing: readonly VehicleTuningPreset[],
  presetId: string,
  storage?: StorageLike | null,
): { readonly presets: readonly VehicleTuningPreset[]; readonly result: PresetDeleteResult } {
  const target = existing.find((p) => p.id === presetId);
  if (!target || target.builtin) {
    return { presets: existing, result: { deleted: false, persisted: false } };
  }
  const next = existing.filter((p) => p.id !== presetId);
  const persisted = persistVehiclePresetLibrary(next, storage);
  return { presets: next, result: { deleted: true, persisted } };
}

export function exportVehiclePresetJson(preset: VehicleTuningPreset): string {
  return JSON.stringify(
    {
      kind: 'fs01.vehicle-preset',
      schemaVersion: PRESET_LIBRARY_SCHEMA_VERSION,
      name: preset.name,
      description: preset.description,
      vehicle: preset.vehicle,
      setup: preset.setup,
    },
    null,
    2,
  );
}

export function importVehiclePresetJson(
  existing: readonly VehicleTuningPreset[],
  rawJson: string,
  storage?: StorageLike | null,
): {
  readonly presets: readonly VehicleTuningPreset[];
  readonly result: PresetJsonImportResult<VehicleTuningPreset>;
} {
  const parsed: unknown = JSON.parse(rawJson);
  if (hasForbiddenKeys(parsed) || !isPlainRecord(parsed)) {
    throw new Error('Vehicle preset JSON must be a valid plain object');
  }
  if (parsed.schemaVersion !== PRESET_LIBRARY_SCHEMA_VERSION) {
    throw new Error(`Unsupported vehicle preset schemaVersion: expected ${PRESET_LIBRARY_SCHEMA_VERSION}`);
  }
  const vehicle = validateVehicleSpec(parsed.vehicle, 'preset.vehicle');
  const setup = validateSetup(parsed.setup, 'preset.setup');
  const name = typeof parsed.name === 'string' && parsed.name.trim().length > 0
    ? parsed.name.trim()
    : '导入车辆调校';
  const description = typeof parsed.description === 'string' ? parsed.description : '';
  const saved = saveVehiclePreset(existing, { name, description, vehicle, setup }, storage);
  return {
    presets: saved.presets,
    result: {
      preset: saved.result.preset,
      persisted: saved.result.persisted,
    },
  };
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
    userPresets,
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
  const warnings: string[] = [];
  if (!store) {
    return {
      presets: [...BUILTIN_EXCITATION_PRESETS],
      warnings,
      memoryOnly: true,
    };
  }
  const userPresets: ExcitationProgramPreset[] = [];
  const builtinIds = new Set(BUILTIN_EXCITATION_PRESETS.map((p) => p.id));
  const seenIds = new Set<string>(builtinIds);
  try {
    const raw = store.getItem(WORKSTATION_STORAGE_KEYS.excitationPresets);
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw);
      if (
        !hasForbiddenKeys(parsed)
        && isPlainRecord(parsed)
        && parsed.schemaVersion === PRESET_LIBRARY_SCHEMA_VERSION
        && Array.isArray(parsed.userPresets)
      ) {
        for (const item of parsed.userPresets) {
          const valid = sanitizeStoredExcitationPreset(item);
          if (valid && !seenIds.has(valid.id)) {
            seenIds.add(valid.id);
            userPresets.push(valid);
          }
        }
      } else {
        warnings.push('Ignored incompatible excitation preset storage');
      }
    }
  } catch {
    warnings.push('Failed to parse persisted excitation presets');
  }
  return {
    presets: [...BUILTIN_EXCITATION_PRESETS, ...userPresets],
    warnings,
    memoryOnly: false,
  };
}

export function saveExcitationPreset(
  existing: readonly ExcitationProgramPreset[],
  input: {
    readonly id?: string;
    readonly name: string;
    readonly description?: string;
    readonly boundary: BoundaryConditionV1;
    readonly excitation: ExcitationFunctionsV1;
  },
  storage?: StorageLike | null,
): {
  readonly presets: readonly ExcitationProgramPreset[];
  readonly result: PresetSaveResult<ExcitationProgramPreset>;
} {
  const trimmedName = input.name.trim() || '未命名激励工况';
  const now = new Date().toISOString();
  const clamped = clampToProductEnvelope(
    {
      ...createDefaultPhysicsInputV1(),
      boundary: validateBoundaryCondition(input.boundary, 'preset.boundary'),
      excitation: validateExcitationFunctions(input.excitation, 'preset.excitation'),
    },
    { lockSuspensionGeometry: true },
  );
  const requestedId = input.id?.trim();
  const existingIdx = requestedId
    ? existing.findIndex((p) => p.id === requestedId && !p.builtin)
    : -1;
  const preset: ExcitationProgramPreset = {
    id: existingIdx >= 0 ? existing[existingIdx]!.id : makeUserPresetId('user-exc', trimmedName),
    name: trimmedName,
    description: input.description?.trim() ?? '',
    builtin: false,
    createdAtIso: existingIdx >= 0 ? existing[existingIdx]!.createdAtIso : now,
    updatedAtIso: now,
    boundary: clamped.boundary,
    excitation: clamped.excitation!,
  };
  const next = [...existing];
  if (existingIdx >= 0) {
    next[existingIdx] = preset;
  } else {
    next.push(preset);
  }
  const persisted = persistExcitationPresetLibrary(next, storage);
  return { presets: next, result: { preset, persisted } };
}

export function deleteExcitationPreset(
  existing: readonly ExcitationProgramPreset[],
  presetId: string,
  storage?: StorageLike | null,
): { readonly presets: readonly ExcitationProgramPreset[]; readonly result: PresetDeleteResult } {
  const target = existing.find((p) => p.id === presetId);
  if (!target || target.builtin) {
    return { presets: existing, result: { deleted: false, persisted: false } };
  }
  const next = existing.filter((p) => p.id !== presetId);
  const persisted = persistExcitationPresetLibrary(next, storage);
  return { presets: next, result: { deleted: true, persisted } };
}

export function exportExcitationPresetJson(preset: ExcitationProgramPreset): string {
  return JSON.stringify(
    {
      kind: 'fs01.excitation-preset',
      schemaVersion: PRESET_LIBRARY_SCHEMA_VERSION,
      name: preset.name,
      description: preset.description,
      boundary: preset.boundary,
      excitation: preset.excitation,
    },
    null,
    2,
  );
}

export function importExcitationPresetJson(
  existing: readonly ExcitationProgramPreset[],
  rawJson: string,
  storage?: StorageLike | null,
): {
  readonly presets: readonly ExcitationProgramPreset[];
  readonly result: PresetJsonImportResult<ExcitationProgramPreset>;
} {
  const parsed: unknown = JSON.parse(rawJson);
  if (hasForbiddenKeys(parsed) || !isPlainRecord(parsed)) {
    throw new Error('Excitation preset JSON must be a valid plain object');
  }
  if (parsed.schemaVersion !== PRESET_LIBRARY_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported excitation preset schemaVersion: expected ${PRESET_LIBRARY_SCHEMA_VERSION}`,
    );
  }
  const boundary = validateBoundaryCondition(parsed.boundary, 'preset.boundary');
  const excitation = validateExcitationFunctions(parsed.excitation, 'preset.excitation');
  const name = typeof parsed.name === 'string' && parsed.name.trim().length > 0
    ? parsed.name.trim()
    : '导入激励工况';
  const description = typeof parsed.description === 'string' ? parsed.description : '';
  const saved = saveExcitationPreset(existing, { name, description, boundary, excitation }, storage);
  return {
    presets: saved.presets,
    result: {
      preset: saved.result.preset,
      persisted: saved.result.persisted,
    },
  };
}

export function loadPersistedGraphicsSettings(
  storage?: StorageLike | null,
): GraphicsSettingsV1 {
  const store = resolveBrowserStorage(storage);
  if (!store) return { ...DEFAULT_GRAPHICS_SETTINGS };
  try {
    const raw = store.getItem(WORKSTATION_STORAGE_KEYS.displayPreferences);
    if (!raw) return { ...DEFAULT_GRAPHICS_SETTINGS };
    const parsed: unknown = JSON.parse(raw);
    if (
      !hasForbiddenKeys(parsed)
      && isPlainRecord(parsed)
      && parsed.schemaVersion === PRESET_LIBRARY_SCHEMA_VERSION
      && isPlainRecord(parsed.preferences)
      && parsed.preferences.graphics !== undefined
    ) {
      const validated = validateGraphicsSettings(parsed.preferences.graphics, 'graphics');
      return resolveGraphicsSettings(validated);
    }
  } catch {
    return { ...DEFAULT_GRAPHICS_SETTINGS };
  }
  return { ...DEFAULT_GRAPHICS_SETTINGS };
}
