import type { SetupV3, SpecV3 } from './schema';

export type SubsystemId =
  | 'chassisAndDrivetrain'
  | 'frontTorsion'
  | 'rearTorsion'
  | 'frontArb'
  | 'rearArb'
  | 'frontDamper'
  | 'rearDamper'
  | 'rideAndBumpStop'
  | 'aeroWings'
  | 'massAndCg'
  | 'brakesAndTires';

export type SubsystemCategory = 'chassis' | 'suspension' | 'aero' | 'mass' | 'brakesAndTires';
export type SpecFieldPath = `spec.${keyof SpecV3}`;
export type SetupFieldPath = `setup.${keyof SetupV3}`;
export type SubsystemFieldPath = SpecFieldPath | SetupFieldPath;

export interface SubsystemMetadata {
  readonly id: SubsystemId;
  readonly code: string;
  readonly category: SubsystemCategory;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly shortLabelZh: string;
  readonly specFields: readonly (keyof SpecV3)[];
  readonly setupFields: readonly (keyof SetupV3)[];
  readonly fieldPaths: readonly SubsystemFieldPath[];
}

export const SUBSYSTEM_IDS = Object.freeze([
  'chassisAndDrivetrain',
  'frontTorsion',
  'rearTorsion',
  'frontArb',
  'rearArb',
  'frontDamper',
  'rearDamper',
  'rideAndBumpStop',
  'aeroWings',
  'massAndCg',
  'brakesAndTires',
] as const satisfies readonly SubsystemId[]);

function defineSubsystem(
  meta: Omit<SubsystemMetadata, 'fieldPaths'>,
): SubsystemMetadata {
  const fieldPaths: SubsystemFieldPath[] = [
    ...meta.specFields.map((field): SpecFieldPath => `spec.${field}`),
    ...meta.setupFields.map((field): SetupFieldPath => `setup.${field}`),
  ];
  return Object.freeze({
    ...meta,
    specFields: Object.freeze([...meta.specFields]),
    setupFields: Object.freeze([...meta.setupFields]),
    fieldPaths: Object.freeze(fieldPaths),
  });
}

export const SUBSYSTEM_REGISTRY: Readonly<Record<SubsystemId, SubsystemMetadata>> = Object.freeze({
  chassisAndDrivetrain: defineSubsystem({
    id: 'chassisAndDrivetrain',
    code: 'S01',
    category: 'chassis',
    labelZh: '底盘与传动',
    labelEn: 'Chassis & Drivetrain',
    shortLabelZh: '底盘传动',
    specFields: ['chassisPreset', 'wheelbase', 'trackFront', 'trackRear', 'inertiaScale', 'maxDriveTorque'],
    setupFields: [],
  }),
  frontTorsion: defineSubsystem({
    id: 'frontTorsion',
    code: 'S02',
    category: 'suspension',
    labelZh: '前同轴扭杆',
    labelEn: 'Front Torsion Bar',
    shortLabelZh: '前扭杆',
    specFields: [],
    setupFields: ['wheelRateF'],
  }),
  rearTorsion: defineSubsystem({
    id: 'rearTorsion',
    code: 'S03',
    category: 'suspension',
    labelZh: '后同轴扭杆',
    labelEn: 'Rear Torsion Bar',
    shortLabelZh: '后扭杆',
    specFields: [],
    setupFields: ['wheelRateR'],
  }),
  frontArb: defineSubsystem({
    id: 'frontArb',
    code: 'S04',
    category: 'suspension',
    labelZh: '前防倾杆',
    labelEn: 'Front Anti-Roll Bar',
    shortLabelZh: '前防倾',
    specFields: [],
    setupFields: ['arbFront'],
  }),
  rearArb: defineSubsystem({
    id: 'rearArb',
    code: 'S05',
    category: 'suspension',
    labelZh: '后防倾杆',
    labelEn: 'Rear Anti-Roll Bar',
    shortLabelZh: '后防倾',
    specFields: [],
    setupFields: ['arbRear'],
  }),
  frontDamper: defineSubsystem({
    id: 'frontDamper',
    code: 'S06',
    category: 'suspension',
    labelZh: '前液压减振',
    labelEn: 'Front Damper',
    shortLabelZh: '前减振',
    specFields: [],
    setupFields: ['dampingF'],
  }),
  rearDamper: defineSubsystem({
    id: 'rearDamper',
    code: 'S07',
    category: 'suspension',
    labelZh: '后液压减振',
    labelEn: 'Rear Damper',
    shortLabelZh: '后减振',
    specFields: [],
    setupFields: ['dampingR'],
  }),
  rideAndBumpStop: defineSubsystem({
    id: 'rideAndBumpStop',
    code: 'S08',
    category: 'suspension',
    labelZh: '静态车高与限位块',
    labelEn: 'Ride Height & Bump Stop',
    shortLabelZh: '车高限位',
    specFields: [],
    setupFields: ['rideHeightF', 'rideHeightR', 'bumpStopGapF', 'bumpStopGapR'],
  }),
  aeroWings: defineSubsystem({
    id: 'aeroWings',
    code: 'S09',
    category: 'aero',
    labelZh: '气动翼片与压力中心',
    labelEn: 'Aero Wings & CoP',
    shortLabelZh: '气动翼片',
    specFields: ['aeroRefClA', 'aeroRefCdA'],
    setupFields: ['aeroLevel', 'aeroBalance'],
  }),
  massAndCg: defineSubsystem({
    id: 'massAndCg',
    code: 'S10',
    category: 'mass',
    labelZh: '质量与质心布局',
    labelEn: 'Mass & CG Layout',
    shortLabelZh: '质量质心',
    specFields: ['dryMass'],
    setupFields: ['fuelMass', 'frontWeightPct', 'cgHeight', 'cgLateral'],
  }),
  brakesAndTires: defineSubsystem({
    id: 'brakesAndTires',
    code: 'S11',
    category: 'brakesAndTires',
    labelZh: '制动与轮胎',
    labelEn: 'Brakes & Tires',
    shortLabelZh: '制动轮胎',
    specFields: ['wheelRadius', 'tireWidthF', 'tireWidthR', 'maxBrakeTorque'],
    setupFields: ['tireCompound', 'brakeBias'],
  }),
});

export const SUBSYSTEM_METADATA_LIST: readonly SubsystemMetadata[] = Object.freeze(
  SUBSYSTEM_IDS.map((id) => SUBSYSTEM_REGISTRY[id]),
);

const fieldToSubsystemEntries: Array<[SubsystemFieldPath, SubsystemId]> = [];
for (const meta of SUBSYSTEM_METADATA_LIST) {
  for (const fieldPath of meta.fieldPaths) {
    fieldToSubsystemEntries.push([fieldPath, meta.id]);
  }
}

export const FIELD_PATH_TO_SUBSYSTEM: Readonly<Record<SubsystemFieldPath, SubsystemId>> = Object.freeze(
  Object.fromEntries(fieldToSubsystemEntries) as Record<SubsystemFieldPath, SubsystemId>,
);

const SUBSYSTEM_ID_SET: ReadonlySet<string> = new Set(SUBSYSTEM_IDS);

export function isSubsystemId(value: unknown): value is SubsystemId {
  return typeof value === 'string' && SUBSYSTEM_ID_SET.has(value);
}

export function getSubsystemForField(path: SubsystemFieldPath): SubsystemId {
  return FIELD_PATH_TO_SUBSYSTEM[path];
}
