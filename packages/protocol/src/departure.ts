export type DepartureKind =
  | 'none'
  | 'wheel_lockup'
  | 'rear_oversteer_spin'
  | 'front_understeer_plough'
  | 'bottoming_instability';

export interface DepartureDiagnosisV1 {
  kind: DepartureKind;
  triggerTimeS: number | null;
  triggerDistanceM: number | null;
  wheel: 'FL' | 'FR' | 'RL' | 'RR' | null;
  reason: string;
  detail: string | null;
}

export const DEPARTURE_KINDS = Object.freeze([
  'none',
  'wheel_lockup',
  'rear_oversteer_spin',
  'front_understeer_plough',
  'bottoming_instability',
] as const satisfies readonly DepartureKind[]);

export const DEPARTURE_KIND_TO_CODE: Readonly<Record<DepartureKind, 0 | 1 | 2 | 3 | 4>> = Object.freeze({
  none: 0,
  wheel_lockup: 1,
  rear_oversteer_spin: 2,
  front_understeer_plough: 3,
  bottoming_instability: 4,
});

export const DEPARTURE_CODE_TO_KIND: readonly DepartureKind[] = Object.freeze([
  'none',
  'wheel_lockup',
  'rear_oversteer_spin',
  'front_understeer_plough',
  'bottoming_instability',
]);

const DEPARTURE_KIND_SET: ReadonlySet<string> = new Set(DEPARTURE_KINDS);

export function isDepartureKind(value: unknown): value is DepartureKind {
  return typeof value === 'string' && DEPARTURE_KIND_SET.has(value);
}

export function createNoDepartureDiagnosis(): DepartureDiagnosisV1 {
  return {
    kind: 'none',
    triggerTimeS: null,
    triggerDistanceM: null,
    wheel: null,
    reason: '',
    detail: null,
  };
}

export const DEFAULT_DEPARTURE_DIAGNOSIS: Readonly<DepartureDiagnosisV1> = Object.freeze(
  createNoDepartureDiagnosis(),
);
