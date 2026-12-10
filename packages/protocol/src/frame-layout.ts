export const F64_BYTES = 8 as const;
export const FRAME_ALIGNMENT_BYTES = F64_BYTES;

export interface FrameFieldOptions {
  readonly allowDegradedNaN?: boolean;
}

export type FrameFieldSpec =
  | readonly [name: string, length: number]
  | readonly [name: string, length: number, options: FrameFieldOptions];

export interface FrameField<Name extends string = string> {
  readonly name: Name;
  readonly index: number;
  readonly length: number;
  readonly byteOffset: number;
  readonly byteEnd: number;
  readonly allowDegradedNaN: boolean;
}

export interface FrameLayout<Name extends string = string> {
  readonly entries: readonly FrameField<Name>[];
  readonly fields: Readonly<Record<Name, FrameField<Name>>>;
  readonly offsets: Readonly<Record<Name, number>>;
  readonly lengths: Readonly<Record<Name, number>>;
  readonly wordCount: number;
  readonly byteLength: number;
  readonly alignment: typeof FRAME_ALIGNMENT_BYTES;
}

function defineFrameLayout<const Specs extends readonly FrameFieldSpec[]>(
  specs: Specs,
  expectedWordCount: number,
): FrameLayout<Specs[number][0]> {
  type Name = Specs[number][0];

  let index = 0;
  const names = new Set<string>();
  const entries = specs.map(([name, length, options]) => {
    if (!Number.isSafeInteger(length) || length < 1) {
      throw new Error(`Invalid f64 field length for ${name}: ${length}`);
    }
    if (names.has(name)) {
      throw new Error(`Duplicate f64 field: ${name}`);
    }
    names.add(name);

    const byteOffset = index * F64_BYTES;
    const entry: FrameField = Object.freeze({
      name,
      index,
      length,
      byteOffset,
      byteEnd: byteOffset + length * F64_BYTES - 1,
      allowDegradedNaN: options?.allowDegradedNaN === true,
    });
    index += length;
    return entry;
  });

  if (index !== expectedWordCount) {
    throw new Error(`Frame has ${index} f64 words; frozen contract requires ${expectedWordCount}`);
  }

  const fields = Object.fromEntries(entries.map((entry) => [entry.name, entry]));
  const offsets = Object.fromEntries(entries.map((entry) => [entry.name, entry.index]));
  const lengths = Object.fromEntries(entries.map((entry) => [entry.name, entry.length]));

  return Object.freeze({
    entries: Object.freeze(entries),
    fields: Object.freeze(fields),
    offsets: Object.freeze(offsets),
    lengths: Object.freeze(lengths),
    wordCount: index,
    byteLength: index * F64_BYTES,
    alignment: FRAME_ALIGNMENT_BYTES,
  }) as FrameLayout<Name>;
}

export const CORE_FRAME_LAYOUT = defineFrameLayout([
  ['frame_seq', 1],
  ['sim_time', 1],
  ['geometry_revision', 1],
  ['setup_revision', 1],
  ['solver_flags', 1],
  ['body_pos', 3],
  ['body_quat', 4],
  ['vel_road', 3],
  ['omega_body', 3],
  ['accel_g', 2],
  ['ride_height_mm', 2],
  ['wheel_pos', 12],
  ['wheel_quat', 16],
  ['wheel_angle', 4],
  ['wheel_omega', 4],
  ['contact_road', 12],
  ['rocker_angle', 4],
  ['torsion_twist_deg', 4],
  ['torsion_torque_nm', 4],
  ['damper_len_m', 4],
  ['motion_ratio', 4, { allowDegradedNaN: true }],
  ['spring_f', 4],
  ['damp_f', 4],
  ['bump_f', 4],
  ['arb_f', 4],
  ['normal_load', 4],
  ['rem_gap_mm', 4],
  ['arb_twist_deg', 2],
  ['arb_torque_nm', 2],
  ['tire_fx', 4],
  ['tire_fy', 4],
  ['tire_fmax', 4],
  ['tire_usage', 4],
  ['tire_status_code', 4],
  ['brake_disc_temp_c', 4],
  ['aero_downforce_n', 1],
  ['aero_drag_n', 1],
] as const, 144);

export const FRAME_EXTENSION_LAYOUT = defineFrameLayout([
  ['cg_world', 3],
  ['proj_world', 3],
  ['euler_deg', 3],
  ['road_u_mm', 4],
  ['rocker_residual_mm', 4, { allowDegradedNaN: true }],
  ['tire_alpha_deg', 4],
  ['tire_kappa', 4],
  ['aero_cop_road', 3],
  ['aero_flap_rad', 2],
] as const, 30);

export type CoreFrameFieldName = (typeof CORE_FRAME_LAYOUT.entries)[number]['name'];
export type FrameExtensionFieldName = (typeof FRAME_EXTENSION_LAYOUT.entries)[number]['name'];

export const CORE_FRAME_FIELDS = CORE_FRAME_LAYOUT.fields;
export const CORE_FRAME_OFFSETS = CORE_FRAME_LAYOUT.offsets;
export const CORE_FRAME_LENGTHS = CORE_FRAME_LAYOUT.lengths;
export const CORE_FRAME_WORD_COUNT = CORE_FRAME_LAYOUT.wordCount;
export const CORE_FRAME_BYTE_LENGTH = CORE_FRAME_LAYOUT.byteLength;

export const FRAME_EXTENSION_FIELDS = FRAME_EXTENSION_LAYOUT.fields;
export const FRAME_EXTENSION_OFFSETS = FRAME_EXTENSION_LAYOUT.offsets;
export const FRAME_EXTENSION_LENGTHS = FRAME_EXTENSION_LAYOUT.lengths;
export const FRAME_EXTENSION_WORD_COUNT = FRAME_EXTENSION_LAYOUT.wordCount;
export const FRAME_EXTENSION_BYTE_LENGTH = FRAME_EXTENSION_LAYOUT.byteLength;

export const FRAME_PAIR_WORD_COUNT = CORE_FRAME_WORD_COUNT + FRAME_EXTENSION_WORD_COUNT;
export const FRAME_PAIR_BYTE_LENGTH = CORE_FRAME_BYTE_LENGTH + FRAME_EXTENSION_BYTE_LENGTH;

const DEGRADED_NAN_ALLOWED_SLOT_LIST: number[] = [];
const DEGRADED_NAN_ALLOWED_SLOT_MASK = new Uint8Array(FRAME_PAIR_WORD_COUNT);
for (const entry of CORE_FRAME_LAYOUT.entries) {
  if (entry.allowDegradedNaN) {
    for (let offset = 0; offset < entry.length; offset += 1) {
      const slot = entry.index + offset;
      DEGRADED_NAN_ALLOWED_SLOT_LIST.push(slot);
      DEGRADED_NAN_ALLOWED_SLOT_MASK[slot] = 1;
    }
  }
}
for (const entry of FRAME_EXTENSION_LAYOUT.entries) {
  if (entry.allowDegradedNaN) {
    for (let offset = 0; offset < entry.length; offset += 1) {
      const slot = CORE_FRAME_WORD_COUNT + entry.index + offset;
      DEGRADED_NAN_ALLOWED_SLOT_LIST.push(slot);
      DEGRADED_NAN_ALLOWED_SLOT_MASK[slot] = 1;
    }
  }
}

export const DEGRADED_NAN_ALLOWED_FRAME_PAIR_SLOTS: readonly number[] = Object.freeze(
  DEGRADED_NAN_ALLOWED_SLOT_LIST,
);

export function isDegradedNaNAllowedFramePairSlot(slot: number): boolean {
  return Number.isInteger(slot)
    && slot >= 0
    && slot < FRAME_PAIR_WORD_COUNT
    && DEGRADED_NAN_ALLOWED_SLOT_MASK[slot] === 1;
}

const TELEMETRY_SAMPLE_V5_SPECS = [
  ['sample_seq', 1],
  ['t', 1],
  ['step_count', 1],
  ['segment', 1],
  ['flags', 1],
  ['heave_mm', 1],
  ['pitch_deg', 1],
  ['roll_deg', 1],
  ['rh_f_mm', 1],
  ['rh_r_mm', 1],
  ['pos_x_m', 1],
  ['pos_z_m', 1],
  ['loads', 4],
  ['road_mm', 4],
  ['travel_mm', 4],
  ['rem_gap_mm', 4],
  ['spring_f', 4],
  ['damper_f', 4],
  ['arb_f', 4],
  ['bump_f', 4],
  ['speed_kph', 1],
  ['wheel_kph', 4],
  ['accel_long_g', 1],
  ['accel_lat_g', 1],
  ['yaw_rate_deg', 1],
  ['understeer_deg', 1],
  ['steer_deg', 1],
  ['downforce_n', 1],
  ['drag_n', 1],
  ['tire_fx', 4],
  ['tire_fy', 4],
  ['tire_fmax', 4],
  ['tire_usage', 4],
] as const;

const TELEMETRY_SAMPLE_V6_TAIL_SPECS = [
  ['torsion_torque_nm', 4],
  ['arb_torque_nm', 2],
  ['grip_scale', 4],
  ['sideslip_deg', 1],
  ['aero_balance_dyn_pct', 1],
] as const;

export const TELEMETRY_SAMPLE_V5_LAYOUT = defineFrameLayout(TELEMETRY_SAMPLE_V5_SPECS, 72);

export const TELEMETRY_SAMPLE_V6_LAYOUT = defineFrameLayout([
  ...TELEMETRY_SAMPLE_V5_SPECS,
  ...TELEMETRY_SAMPLE_V6_TAIL_SPECS,
] as const, 84);

export const TELEMETRY_SAMPLE_LAYOUT = TELEMETRY_SAMPLE_V6_LAYOUT;

export type TelemetrySampleV5FieldName = (typeof TELEMETRY_SAMPLE_V5_LAYOUT.entries)[number]['name'];
export type TelemetrySampleV6FieldName = (typeof TELEMETRY_SAMPLE_V6_LAYOUT.entries)[number]['name'];
export type TelemetrySampleFieldName = (typeof TELEMETRY_SAMPLE_LAYOUT.entries)[number]['name'];
export type TelemetrySampleStride = 72 | 84;

export const TELEMETRY_SAMPLE_V5_FIELDS = TELEMETRY_SAMPLE_V5_LAYOUT.fields;
export const TELEMETRY_SAMPLE_V5_OFFSETS = TELEMETRY_SAMPLE_V5_LAYOUT.offsets;
export const TELEMETRY_SAMPLE_V5_LENGTHS = TELEMETRY_SAMPLE_V5_LAYOUT.lengths;
export const TELEMETRY_SAMPLE_V5_WORD_COUNT = TELEMETRY_SAMPLE_V5_LAYOUT.wordCount as 72;
export const TELEMETRY_SAMPLE_V5_BYTE_LENGTH = TELEMETRY_SAMPLE_V5_LAYOUT.byteLength as 576;

export const TELEMETRY_SAMPLE_V6_FIELDS = TELEMETRY_SAMPLE_V6_LAYOUT.fields;
export const TELEMETRY_SAMPLE_V6_OFFSETS = TELEMETRY_SAMPLE_V6_LAYOUT.offsets;
export const TELEMETRY_SAMPLE_V6_LENGTHS = TELEMETRY_SAMPLE_V6_LAYOUT.lengths;
export const TELEMETRY_SAMPLE_V6_WORD_COUNT = TELEMETRY_SAMPLE_V6_LAYOUT.wordCount as 84;
export const TELEMETRY_SAMPLE_V6_BYTE_LENGTH = TELEMETRY_SAMPLE_V6_LAYOUT.byteLength as 672;

export const TELEMETRY_SAMPLE_FIELDS = TELEMETRY_SAMPLE_LAYOUT.fields;
export const TELEMETRY_SAMPLE_OFFSETS = TELEMETRY_SAMPLE_LAYOUT.offsets;
export const TELEMETRY_SAMPLE_LENGTHS = TELEMETRY_SAMPLE_LAYOUT.lengths;
export const TELEMETRY_SAMPLE_WORD_COUNT = TELEMETRY_SAMPLE_LAYOUT.wordCount as TelemetrySampleStride;
export const TELEMETRY_SAMPLE_BYTE_LENGTH = TELEMETRY_SAMPLE_LAYOUT.byteLength;
