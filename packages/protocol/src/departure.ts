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

export const DEPARTURE_CODE_TO_KIND: readonly DepartureKind[] = Object.freeze([
  'none',
  'wheel_lockup',
  'rear_oversteer_spin',
  'front_understeer_plough',
  'bottoming_instability',
]);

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
