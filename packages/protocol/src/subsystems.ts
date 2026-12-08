import type { SetupV1, VehicleSpecV1 } from './schema';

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
export type VehicleFieldPath = `vehicle.${keyof VehicleSpecV1}`;
export type SetupFieldPath = `setup.${keyof SetupV1}`;
export type SubsystemFieldPath = VehicleFieldPath | SetupFieldPath;

export interface SubsystemMetadata {
  readonly id: SubsystemId;
  readonly code: string;
  readonly category: SubsystemCategory;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly shortLabelZh: string;
  readonly vehicleFields: readonly (keyof VehicleSpecV1)[];
  readonly setupFields: readonly (keyof SetupV1)[];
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
    ...meta.vehicleFields.map((field): VehicleFieldPath => `vehicle.${field}`),
    ...meta.setupFields.map((field): SetupFieldPath => `setup.${field}`),
  ];
  return Object.freeze({
    ...meta,
    vehicleFields: Object.freeze([...meta.vehicleFields]),
    setupFields: Object.freeze([...meta.setupFields]),
    fieldPaths: Object.freeze(fieldPaths),
  });
}

export const SUBSYSTEM_REGISTRY: Readonly<Record<SubsystemId, SubsystemMetadata>> = Object.freeze({
  chassisAndDrivetrain: defineSubsystem({
    id: 'chassisAndDrivetrain',
    code: 'S01',
    category: 'chassis',
    labelZh: '底盘、机构几何与传动',
    labelEn: 'Chassis, Suspension Geometry & Drivetrain',
    shortLabelZh: '底盘传动',
    vehicleFields: ['inertiaScale', 'maxDriveTorque', 'frontSuspension', 'rearSuspension'],
    setupFields: [],
  }),
  frontTorsion: defineSubsystem({
    id: 'frontTorsion',
    code: 'S02',
    category: 'suspension',
    labelZh: '前同轴扭杆',
    labelEn: 'Front Torsion Bar',
    shortLabelZh: '前扭杆',
    vehicleFields: [],
    setupFields: ['torsionRateF'],
  }),
  rearTorsion: defineSubsystem({
    id: 'rearTorsion',
    code: 'S03',
    category: 'suspension',
    labelZh: '后同轴扭杆',
    labelEn: 'Rear Torsion Bar',
    shortLabelZh: '后扭杆',
    vehicleFields: [],
    setupFields: ['torsionRateR'],
  }),
  frontArb: defineSubsystem({
    id: 'frontArb',
    code: 'S04',
    category: 'suspension',
    labelZh: '前防倾杆',
    labelEn: 'Front Anti-Roll Bar',
    shortLabelZh: '前防倾',
    vehicleFields: [],
    setupFields: ['arbRateF'],
  }),
  rearArb: defineSubsystem({
    id: 'rearArb',
    code: 'S05',
    category: 'suspension',
    labelZh: '后防倾杆',
    labelEn: 'Rear Anti-Roll Bar',
    shortLabelZh: '后防倾',
    vehicleFields: [],
    setupFields: ['arbRateR'],
  }),
  frontDamper: defineSubsystem({
    id: 'frontDamper',
    code: 'S06',
    category: 'suspension',
    labelZh: '前液压减振',
    labelEn: 'Front Damper',
    shortLabelZh: '前减振',
    vehicleFields: [],
    setupFields: ['damperRateF'],
  }),
  rearDamper: defineSubsystem({
    id: 'rearDamper',
    code: 'S07',
    category: 'suspension',
    labelZh: '后液压减振',
    labelEn: 'Rear Damper',
    shortLabelZh: '后减振',
    vehicleFields: [],
    setupFields: ['damperRateR'],
  }),
  rideAndBumpStop: defineSubsystem({
    id: 'rideAndBumpStop',
    code: 'S08',
    category: 'suspension',
    labelZh: '连杆螺套定位与限位块',
    labelEn: 'Turnbuckle Alignment & Bump Stop',
    shortLabelZh: '车高限位',
    vehicleFields: [],
    setupFields: [
      'rodLengthDeltaMmF',
      'rodLengthDeltaMmR',
      'tieRodDeltaMmF',
      'tieRodDeltaMmR',
      'camberShimDegF',
      'camberShimDegR',
      'bumpStopGapF',
      'bumpStopGapR',
    ],
  }),
  aeroWings: defineSubsystem({
    id: 'aeroWings',
    code: 'S09',
    category: 'aero',
    labelZh: '气动翼片与压力中心',
    labelEn: 'Aero Wings & CoP',
    shortLabelZh: '气动翼片',
    vehicleFields: ['aeroRefClA', 'aeroRefCdA'],
    setupFields: ['aeroLevel', 'aeroBalance'],
  }),
  massAndCg: defineSubsystem({
    id: 'massAndCg',
    code: 'S10',
    category: 'mass',
    labelZh: '质量与质心布局',
    labelEn: 'Mass & CG Layout',
    shortLabelZh: '质量质心',
    vehicleFields: ['dryMass'],
    setupFields: ['fuelMass', 'frontWeightPct', 'cgHeight', 'cgLateral'],
  }),
  brakesAndTires: defineSubsystem({
    id: 'brakesAndTires',
    code: 'S11',
    category: 'brakesAndTires',
    labelZh: '制动与轮胎',
    labelEn: 'Brakes & Tires',
    shortLabelZh: '制动轮胎',
    vehicleFields: ['wheelRadius', 'tireWidthF', 'tireWidthR', 'maxBrakeTorque'],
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
