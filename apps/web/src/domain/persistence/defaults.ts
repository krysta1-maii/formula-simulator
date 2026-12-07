import type {
  CameraMode, ChassisPreset, ConditionV3, ExcitationKind, InputV3, LoadUnit, PlaybackRate,
  QualityPreset, Regime, RenderBackend, RigConfigV3, SetupV3, SpecV3,
  TireCompound, Venue, ViewV3,
} from '@fs01/protocol';

export const APP_VERSION = '0.10.0' as const;
export const STORAGE_SCHEMA_VERSION = 3 as const;

export const STORAGE_KEYS = Object.freeze({
  setupV3: 'fs01.rig.setup.v3',
  conditionV3: 'fs01.rig.condition.v3',
  viewV3: 'fs01.rig.view.v3',
  setupV2: 'fs01.rig.setup.v2',
  conditionV2: 'fs01.rig.condition.v2',
  viewV2: 'fs01.rig.view.v2',
  legacyV1: 'fs01.dynamic.setup.v1',
} as const);

export const PLAYBACK_RATES: readonly PlaybackRate[] = [0.05, 0.1, 0.25, 0.5, 1, 2] as const;

export const LEGACY_MODERN_V07 = Object.freeze({
  wheelbase: 3.55,
  trackFront: 1.62,
  trackRear: 1.58,
  wheelRadius: 0.36,
  tireWidthF: 0.305,
  tireWidthR: 0.405,
});

export interface ChassisPresetDef extends Omit<SpecV3, 'chassisPreset'> {
  readonly id: 'modern' | 'lightweight';
  readonly label: string;
}

export const CHASSIS_PRESETS: Readonly<Record<'modern' | 'lightweight', ChassisPresetDef>> = Object.freeze({
  modern: Object.freeze({
    id: 'modern',
    label: '2026 新规 F1',
    wheelbase: 3.40,
    trackFront: 1.60,
    trackRear: 1.51,
    wheelRadius: 0.355,
    tireWidthF: 0.280,
    tireWidthR: 0.375,
    dryMass: 798,
    inertiaScale: 1.00,
    maxDriveTorque: 4200,
    maxBrakeTorque: 14000,
    aeroRefClA: 3.60,
    aeroRefCdA: 1.10,
  }),
  lightweight: Object.freeze({
    id: 'lightweight',
    label: '轻量化短轴 F1',
    wheelbase: 3.30,
    trackFront: 1.54,
    trackRear: 1.50,
    wheelRadius: 0.33,
    tireWidthF: 0.285,
    tireWidthR: 0.385,
    dryMass: 660,
    inertiaScale: 0.90,
    maxDriveTorque: 3600,
    maxBrakeTorque: 12000,
    aeroRefClA: 3.00,
    aeroRefCdA: 0.95,
  }),
});

export const RIG_DEFAULTS: Readonly<RigConfigV3> = Object.freeze({
  spec: Object.freeze<SpecV3>({
    chassisPreset: 'modern',
    wheelbase: 3.40,
    trackFront: 1.60,
    trackRear: 1.51,
    wheelRadius: 0.355,
    tireWidthF: 0.280,
    tireWidthR: 0.375,
    dryMass: 798,
    inertiaScale: 1.00,
    maxDriveTorque: 4200,
    maxBrakeTorque: 14000,
    aeroRefClA: 3.60,
    aeroRefCdA: 1.10,
  }),
  setup: Object.freeze<SetupV3>({
    fuelMass: 0,
    frontWeightPct: 45.5,
    cgHeight: 0.30,
    cgLateral: 0.0,
    wheelRateF: 140,
    wheelRateR: 160,
    dampingF: 0.35,
    dampingR: 0.38,
    arbFront: 60,
    arbRear: 60,
    rideHeightF: 30,
    rideHeightR: 45,
    bumpStopGapF: 50,
    bumpStopGapR: 55,
    tireCompound: 'C3',
    brakeBias: 56,
    aeroLevel: 65,
    aeroBalance: 44.0,
  }),
  condition: Object.freeze<ConditionV3>({
    venue: 'rig',
    regime: 'static',
    slope: 0,
    bank: 0,
    surfaceGrip: 1.4,
    speedKph: 0,
    targetLatG: 0,
    turnRadiusM: 0,
    speedHold: false,
  }),
  input: Object.freeze<InputV3>({
    steerDeg: 0,
    steerHold: true,
    throttle: 0,
    brake: 0,
    excitationLoop: false,
    excitation: null,
  }),
  view: Object.freeze<ViewV3>({
    units: 'N',
    xray: false,
    showLoads: true,
    showTireForces: true,
    showAeroCoP: true,
    showCG: true,
    showLabels: false,
    showParts: true,
    showTires: true,
    cameraMode: 'preset',
    playbackRate: 1,
    renderBackend: 'auto',
    qualityPreset: 'balanced',
    showBrakeGlow: true,
    showSparks: true,
    showTireMarks: true,
    showAeroFlow: true,
  }),
});

export function createDefaultRigConfig(): RigConfigV3 {
  return {
    spec: { ...RIG_DEFAULTS.spec },
    setup: { ...RIG_DEFAULTS.setup },
    condition: { ...RIG_DEFAULTS.condition },
    input: { ...RIG_DEFAULTS.input, excitation: null },
    view: { ...RIG_DEFAULTS.view },
  };
}

export const MANEUVER_SETUP_PRESETS: Readonly<Partial<Record<ExcitationKind, Readonly<Partial<SetupV3>>>>> =
  Object.freeze({
    aeroHighSpeedKerb: Object.freeze({
      rideHeightF: 24,
      rideHeightR: 38,
      bumpStopGapF: 30,
      bumpStopGapR: 35,
      aeroLevel: 80,
      aeroBalance: 46,
    }),
  });

export interface ExcitationPresetMeta {
  readonly kind: ExcitationKind;
  readonly label: string;
  readonly category: 'road' | 'impulse' | 'maneuver';
  readonly loopMode: 'continuous' | 'reset';
  readonly defaultVenue: Venue | null;
  readonly defaultRegime: Regime | null;
  readonly defaultSpeedKph: number;
  readonly defaultSpeedHold: boolean;
  readonly duration: number;
  readonly params: Record<string, number | string | boolean>;
}

export const EXCITATION_PRESET_CATALOG: readonly ExcitationPresetMeta[] = Object.freeze([
  {
    kind: 'kerbStrike', label: '单侧吃路肩', category: 'road', loopMode: 'continuous',
    defaultVenue: 'rig', defaultRegime: null, defaultSpeedKph: 0, defaultSpeedHold: false,
    duration: 1.8, params: { amplitudeMm: 25, speedKph: 120, side: 'left', pulseLengthM: 2.2 },
  },
  {
    kind: 'kerbSawtooth', label: '连续锯齿路肩', category: 'road', loopMode: 'continuous',
    defaultVenue: 'rig', defaultRegime: null, defaultSpeedKph: 0, defaultSpeedHold: false,
    duration: 2.2, params: { amplitudeMm: 18, freqHz: 8, speedKph: 110, side: 'left', cycles: 6 },
  },
  {
    kind: 'heaveSweep', label: '同相升沉扫频', category: 'road', loopMode: 'continuous',
    defaultVenue: 'rig', defaultRegime: null, defaultSpeedKph: 0, defaultSpeedHold: false,
    duration: 4.0, params: { amplitudeMm: 10, fStartHz: 1.0, fEndHz: 8.0, sweepDuration: 3.2 },
  },
  {
    kind: 'rollWarp', label: '反相侧倾激励', category: 'road', loopMode: 'continuous',
    defaultVenue: 'rig', defaultRegime: null, defaultSpeedKph: 0, defaultSpeedHold: false,
    duration: 3.5, params: { amplitudeMm: 12, fStartHz: 1.0, fEndHz: 6.0, sweepDuration: 2.7 },
  },
  {
    kind: 'impulseHeave', label: '垂向脉冲', category: 'impulse', loopMode: 'continuous',
    defaultVenue: null, defaultRegime: null, defaultSpeedKph: 0, defaultSpeedHold: false,
    duration: 0.12, params: { scale: 1.0 },
  },
  {
    kind: 'impulseRoll', label: '侧倾脉冲', category: 'impulse', loopMode: 'continuous',
    defaultVenue: null, defaultRegime: null, defaultSpeedKph: 0, defaultSpeedHold: false,
    duration: 0.12, params: { scale: 1.0 },
  },
  {
    kind: 'impulsePitch', label: '俯仰脉冲', category: 'impulse', loopMode: 'continuous',
    defaultVenue: null, defaultRegime: null, defaultSpeedKph: 0, defaultSpeedHold: false,
    duration: 0.12, params: { scale: 1.0 },
  },
  {
    kind: 'launch', label: '起步加速', category: 'maneuver', loopMode: 'reset',
    defaultVenue: 'provingGround', defaultRegime: 'static', defaultSpeedKph: 0, defaultSpeedHold: false,
    duration: 3.8, params: { throttlePeak: 0.64 },
  },
  {
    kind: 'heavyBrake', label: '高速重刹', category: 'maneuver', loopMode: 'reset',
    defaultVenue: 'provingGround', defaultRegime: 'cruise', defaultSpeedKph: 200, defaultSpeedHold: false,
    duration: 4.5, params: { brakePeak: 0.345 },
  },
  {
    kind: 'trailBrake', label: '带刹入弯', category: 'maneuver', loopMode: 'reset',
    defaultVenue: 'provingGround', defaultRegime: 'cruise', defaultSpeedKph: 160, defaultSpeedHold: false,
    duration: 3.5, params: { brakePeak: 0.32, steerDeg: 3.2 },
  },
  {
    kind: 'stepSteer', label: '阶跃转向', category: 'maneuver', loopMode: 'reset',
    defaultVenue: 'provingGround', defaultRegime: 'cruise', defaultSpeedKph: 140, defaultSpeedHold: true,
    duration: 3.5, params: { steerDeg: 2.2 },
  },
  {
    kind: 'chicaneFlick', label: 'S 弯翻身', category: 'maneuver', loopMode: 'continuous',
    defaultVenue: 'provingGround', defaultRegime: 'cruise', defaultSpeedKph: 150, defaultSpeedHold: true,
    duration: 3.4, params: { steerDeg: 2.2 },
  },
  {
    kind: 'exitPower', label: '出弯给油', category: 'maneuver', loopMode: 'reset',
    defaultVenue: 'provingGround', defaultRegime: 'cruise', defaultSpeedKph: 85, defaultSpeedHold: false,
    duration: 3.2, params: { steerDeg: 3.2, throttlePeak: 0.34 },
  },
  {
    kind: 'aeroHeavyBrake', label: '300→80 高速重刹', category: 'maneuver', loopMode: 'reset',
    defaultVenue: 'provingGround', defaultRegime: 'cruise', defaultSpeedKph: 300, defaultSpeedHold: false,
    duration: 3.4, params: { brakePeak: 0.385 },
  },
  {
    kind: 'aeroHighSpeedKerb', label: '290 高速吃路肩', category: 'maneuver', loopMode: 'continuous',
    defaultVenue: 'provingGround', defaultRegime: 'cruise', defaultSpeedKph: 290, defaultSpeedHold: true,
    duration: 1.8, params: { amplitudeMm: 22, pulseLengthM: 3.0, side: 'left' },
  },
  {
    kind: 'aeroSlowSteer', label: '90 慢弯阶跃', category: 'maneuver', loopMode: 'reset',
    defaultVenue: 'provingGround', defaultRegime: 'cruise', defaultSpeedKph: 90, defaultSpeedHold: true,
    duration: 3.2, params: { steerDeg: 3.8 },
  },
  {
    kind: 'aeroFastSteer', label: '240 快弯阶跃', category: 'maneuver', loopMode: 'reset',
    defaultVenue: 'provingGround', defaultRegime: 'cruise', defaultSpeedKph: 240, defaultSpeedHold: true,
    duration: 3.2, params: { steerDeg: 1.2 },
  },
]);

export const EXCITATION_PRESET_BY_KIND: Readonly<Record<ExcitationKind, ExcitationPresetMeta>> =
  Object.freeze(Object.fromEntries(EXCITATION_PRESET_CATALOG.map((p) => [p.kind, p])) as Record<ExcitationKind, ExcitationPresetMeta>);

export const SPEC_NUMERIC_RANGES: Readonly<Record<Exclude<keyof SpecV3, 'chassisPreset'>, readonly [number, number]>> = {
  wheelbase: [3.2, 3.9],
  trackFront: [1.45, 1.75],
  trackRear: [1.4, 1.72],
  wheelRadius: [0.31, 0.39],
  tireWidthF: [0.24, 0.50],
  tireWidthR: [0.24, 0.50],
  dryMass: [580, 1000],
  inertiaScale: [0.8, 1.2],
  maxDriveTorque: [2000, 6000],
  maxBrakeTorque: [8000, 22000],
  aeroRefClA: [1.0, 6.0],
  aeroRefCdA: [0.4, 2.0],
};

export const SETUP_NUMERIC_RANGES: Readonly<Record<Exclude<keyof SetupV3, 'tireCompound'>, readonly [number, number]>> = {
  fuelMass: [0, 110],
  frontWeightPct: [40, 55],
  cgHeight: [0.15, 0.6],
  cgLateral: [-0.12, 0.12],
  wheelRateF: [50, 320],
  wheelRateR: [50, 320],
  dampingF: [0.05, 1.2],
  dampingR: [0.05, 1.2],
  arbFront: [0, 100],
  arbRear: [0, 100],
  rideHeightF: [15, 60],
  rideHeightR: [20, 80],
  bumpStopGapF: [15, 55],
  bumpStopGapR: [15, 55],
  brakeBias: [48, 68],
  aeroLevel: [0, 100],
  aeroBalance: [38, 52],
};

export const CONDITION_NUMERIC_RANGES: Readonly<Record<'slope' | 'bank' | 'surfaceGrip' | 'speedKph' | 'targetLatG' | 'turnRadiusM', readonly [number, number]>> = {
  slope: [-10, 10],
  bank: [-10, 10],
  surfaceGrip: [0.2, 1.8],
  speedKph: [0, 330],
  targetLatG: [-4.5, 4.5],
  turnRadiusM: [0, 2000],
};

export const INPUT_NUMERIC_RANGES: Readonly<Record<'steerDeg' | 'throttle' | 'brake', readonly [number, number]>> = Object.freeze({
  steerDeg: [-18, 18] as const,
  throttle: [0, 1] as const,
  brake: [0, 1] as const,
});

export type SpecNumericKey = Exclude<keyof SpecV3, 'chassisPreset'>;

export function getSpecDefaultForPreset<K extends SpecNumericKey>(
  key: K,
  chassisPreset: ChassisPreset,
): SpecV3[K] {
  const preset = chassisPreset === 'lightweight' ? CHASSIS_PRESETS.lightweight : CHASSIS_PRESETS.modern;
  return preset[key];
}

export const VALID_CHASSIS_PRESETS = new Set(['modern', 'lightweight', 'custom']);
export const VALID_TIRE_COMPOUNDS = new Set<TireCompound>(['C1', 'C3', 'C5', 'Inter']);
export const VALID_VENUES = new Set<Venue>(['rig', 'provingGround']);
export const VALID_REGIMES = new Set<Regime>(['static', 'cruise', 'corner']);
export const VALID_UNITS = new Set<LoadUnit>(['N', 'kg']);
export const VALID_CAMERA_MODES = new Set<CameraMode>(['preset', 'followOrbit', 'chase']);
export const VALID_RENDER_BACKENDS = new Set<RenderBackend>(['auto', 'webgpu', 'webgl2']);
export const VALID_QUALITY_PRESETS = new Set<QualityPreset>(['ultra', 'balanced', 'performance']);
