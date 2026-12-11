import {
  DEPARTURE_CODE_TO_KIND,
  DEPARTURE_KIND_TO_CODE,
  type DepartureKind,
} from './departure';

export const TELEMETRY_RING_CAPACITY = 6000 as const;

export const TELEMETRY_SAMPLE_FLAGS = Object.freeze({
  BOTTOMED: 1,
  LIFTED: 2,
  EXCITATION_ACTIVE: 4,
  LOCK_WHEEL_SHIFT: 3,
  LOCK_WHEEL_MASK: 7 << 3,
  DEPARTURE_SHIFT: 6,
  DEPARTURE_MASK: 7 << 6,
} as const);

export type TelemetryLockWheel = 'FL' | 'FR' | 'RL' | 'RR' | null;

const LOCK_WHEEL_BY_CODE: readonly TelemetryLockWheel[] = [null, 'FL', 'FR', 'RL', 'RR'];

export function encodeTelemetrySampleFlags(options: {
  bottomed?: boolean;
  lifted?: boolean;
  excitationActive?: boolean;
  lockWheel?: TelemetryLockWheel;
  departureKind?: DepartureKind;
}): number {
  let mask = 0;
  if (options.bottomed) mask |= TELEMETRY_SAMPLE_FLAGS.BOTTOMED;
  if (options.lifted) mask |= TELEMETRY_SAMPLE_FLAGS.LIFTED;
  if (options.excitationActive) mask |= TELEMETRY_SAMPLE_FLAGS.EXCITATION_ACTIVE;
  if (options.lockWheel) {
    const code = LOCK_WHEEL_BY_CODE.indexOf(options.lockWheel);
    if (code > 0) mask |= code << TELEMETRY_SAMPLE_FLAGS.LOCK_WHEEL_SHIFT;
  }
  if (options.departureKind && options.departureKind !== 'none') {
    const code = DEPARTURE_KIND_TO_CODE[options.departureKind];
    if (code > 0) mask |= code << TELEMETRY_SAMPLE_FLAGS.DEPARTURE_SHIFT;
  }
  return mask;
}

export function decodeTelemetrySampleLockWheel(flags: number): TelemetryLockWheel {
  if (!Number.isSafeInteger(flags) || flags < 0) return null;
  const code = (flags & TELEMETRY_SAMPLE_FLAGS.LOCK_WHEEL_MASK) >> TELEMETRY_SAMPLE_FLAGS.LOCK_WHEEL_SHIFT;
  return LOCK_WHEEL_BY_CODE[code] ?? null;
}

export function decodeTelemetrySampleDepartureKind(flags: number): DepartureKind {
  if (!Number.isSafeInteger(flags) || flags < 0) return 'none';
  const code = (flags & TELEMETRY_SAMPLE_FLAGS.DEPARTURE_MASK) >> TELEMETRY_SAMPLE_FLAGS.DEPARTURE_SHIFT;
  return DEPARTURE_CODE_TO_KIND[code] ?? 'none';
}
