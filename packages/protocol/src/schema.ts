import type { ExcitationProgramV1 } from './excitation-program';

export type ChassisPreset = 'modern' | 'lightweight' | 'custom';
export type TireCompound = 'C1' | 'C3' | 'C5' | 'Inter';
export type Venue = 'rig' | 'provingGround';
export type Regime = 'static' | 'cruise' | 'corner';
export type CameraMode = 'preset' | 'followOrbit' | 'chase';
export type LoadUnit = 'N' | 'kg';
export type PlaybackRate = 0.05 | 0.1 | 0.25 | 0.5 | 1 | 2;
export type RenderBackend = 'auto' | 'webgpu' | 'webgl2';
export type QualityPreset = 'ultra' | 'balanced' | 'performance';
export type ContactBranch = 'HOLD' | 'SLIP' | 'TIRE_DYNAMIC';
export type TireStatus = 'GRIP' | 'LIFT' | 'LOCK' | 'SPIN' | 'SLIDE';

export interface SpecV3 {
  chassisPreset: ChassisPreset;
  wheelbase: number;
  trackFront: number;
  trackRear: number;
  wheelRadius: number;
  tireWidthF: number;
  tireWidthR: number;
  dryMass: number;
  inertiaScale: number;
  maxDriveTorque: number;
  maxBrakeTorque: number;
  aeroRefClA: number;
  aeroRefCdA: number;
}

export interface SetupV3 {
  fuelMass: number;
  frontWeightPct: number;
  cgHeight: number;
  cgLateral: number;
  wheelRateF: number;
  wheelRateR: number;
  dampingF: number;
  dampingR: number;
  arbFront: number;
  arbRear: number;
  rideHeightF: number;
  rideHeightR: number;
  bumpStopGapF: number;
  bumpStopGapR: number;
  tireCompound: TireCompound;
  brakeBias: number;
  aeroLevel: number;
  aeroBalance: number;
}

export interface ConditionV3 {
  venue: Venue;
  regime: Regime;
  slope: number;
  bank: number;
  surfaceGrip: number;
  speedKph: number;
  targetLatG: number;
  turnRadiusM: number;
  speedHold: boolean;
}

export type ExcitationKind =
  | 'kerbStrike'|'kerbSawtooth'|'heaveSweep'|'rollWarp'
  | 'impulseHeave'|'impulseRoll'|'impulsePitch'
  | 'launch'|'heavyBrake'|'trailBrake'|'stepSteer'
  | 'chicaneFlick'|'exitPower'|'aeroHeavyBrake'
  | 'aeroHighSpeedKerb'|'aeroSlowSteer'|'aeroFastSteer';

export interface ExcitationParamsInput {
  amplitudeMm:number;
  speedKph:number;
  side:'left'|'right';
  pulseLengthM:number;
  freqHz:number;
  cycles:number;
  fStartHz:number;
  fEndHz:number;
  sweepDuration:number;
  scale:number;
  steerDeg:number;
  throttlePeak:number;
  brakePeak:number;
  speedHold:boolean;
}

export interface ExcitationParams extends ExcitationParamsInput {
  readonly impulseKind:'heave'|'roll'|'pitch'|null;
}

export interface ExcitationSpecInput {
  kind:ExcitationKind;
  startTime:number|null;
  duration:number|null;
  loop:boolean|null;
  loopMode:'continuous'|'reset'|null;
  cycleCount:number|null;
  params:Partial<ExcitationParamsInput>;
}

export interface ExcitationSpec {
  kind:ExcitationKind;
  startTime:number;
  duration:number;
  loop:boolean;
  loopMode:'continuous'|'reset';
  cycleCount:number;
  params:ExcitationParams;
}

export interface InputV3 {
  steerDeg: number;
  steerHold: boolean;
  throttle: number;
  brake: number;
  excitationLoop: boolean;
  excitation: ExcitationSpec | null;
  program?: ExcitationProgramV1 | null;
}

export interface InputPatch {
  steerDeg?:number;
  steerHold?:boolean;
  throttle?:number;
  brake?:number;
  excitationLoop?:boolean;
  excitation?:ExcitationSpecInput|null;
  program?:ExcitationProgramV1|null;
}

export interface ViewV3 {
  units: LoadUnit;
  xray: boolean;
  showLoads: boolean;
  showTireForces: boolean;
  showAeroCoP: boolean;
  showCG: boolean;
  showLabels: boolean;
  showParts: boolean;
  showTires: boolean;
  cameraMode: CameraMode;
  playbackRate: PlaybackRate;
  renderBackend: RenderBackend;
  qualityPreset: QualityPreset;
  showBrakeGlow: boolean;
  showSparks: boolean;
  showTireMarks: boolean;
  showAeroFlow: boolean;
}

export interface RigConfigV3 {
  spec: SpecV3;
  setup: SetupV3;
  condition: ConditionV3;
  input: InputV3;
  view: ViewV3;
}

/** Runtime key lists mirror the frozen schema tables and are checked against them. */
export const SPEC_V3_FIELDS = [
  'chassisPreset', 'wheelbase', 'trackFront', 'trackRear', 'wheelRadius',
  'tireWidthF', 'tireWidthR', 'dryMass', 'inertiaScale', 'maxDriveTorque',
  'maxBrakeTorque', 'aeroRefClA', 'aeroRefCdA',
] as const;

export const SETUP_V3_FIELDS = [
  'fuelMass', 'frontWeightPct', 'cgHeight', 'cgLateral', 'wheelRateF',
  'wheelRateR', 'dampingF', 'dampingR', 'arbFront', 'arbRear', 'rideHeightF',
  'rideHeightR', 'bumpStopGapF', 'bumpStopGapR', 'tireCompound', 'brakeBias',
  'aeroLevel', 'aeroBalance',
] as const;

export const CONDITION_V3_FIELDS = [
  'venue', 'regime', 'slope', 'bank', 'surfaceGrip', 'speedKph', 'targetLatG',
  'turnRadiusM', 'speedHold',
] as const;

export const INPUT_V3_REQUIRED_FIELDS = [
  'steerDeg', 'steerHold', 'throttle', 'brake', 'excitationLoop', 'excitation',
] as const;

export const INPUT_V3_FIELDS = [
  'steerDeg', 'steerHold', 'throttle', 'brake', 'excitationLoop', 'excitation', 'program',
] as const;

export const VIEW_V3_FIELDS = [
  'units', 'xray', 'showLoads', 'showTireForces', 'showAeroCoP', 'showCG',
  'showLabels', 'showParts', 'showTires', 'cameraMode', 'playbackRate',
  'renderBackend', 'qualityPreset', 'showBrakeGlow', 'showSparks',
  'showTireMarks', 'showAeroFlow',
] as const;

export const RIG_CONFIG_V3_FIELDS = ['spec', 'setup', 'condition', 'input', 'view'] as const;
