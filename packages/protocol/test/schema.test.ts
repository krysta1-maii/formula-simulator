import { describe, expectTypeOf, it } from 'vitest';
import type { PhysicsBackend } from '../src/backend';
import { PHYSICS_BACKEND_METHODS } from '../src/backend';
import type {
  ConditionV3,
  InputV3,
  RigConfigV3,
  SetupV3,
  SpecV3,
  ViewV3,
} from '../src/schema';
import {
  CONDITION_V3_FIELDS,
  INPUT_V3_FIELDS,
  RIG_CONFIG_V3_FIELDS,
  SETUP_V3_FIELDS,
  SPEC_V3_FIELDS,
  VIEW_V3_FIELDS,
} from '../src/schema';

describe('public protocol type coverage', () => {
  it('keeps every five-layer key represented by its runtime field list', () => {
    expectTypeOf<keyof SpecV3>().toEqualTypeOf<(typeof SPEC_V3_FIELDS)[number]>();
    expectTypeOf<keyof SetupV3>().toEqualTypeOf<(typeof SETUP_V3_FIELDS)[number]>();
    expectTypeOf<keyof ConditionV3>().toEqualTypeOf<(typeof CONDITION_V3_FIELDS)[number]>();
    expectTypeOf<keyof InputV3>().toEqualTypeOf<(typeof INPUT_V3_FIELDS)[number]>();
    expectTypeOf<keyof ViewV3>().toEqualTypeOf<(typeof VIEW_V3_FIELDS)[number]>();
    expectTypeOf<keyof RigConfigV3>().toEqualTypeOf<(typeof RIG_CONFIG_V3_FIELDS)[number]>();
  });

  it('keeps PhysicsBackend method keys aligned with the public method manifest', () => {
    expectTypeOf<keyof PhysicsBackend>()
      .toEqualTypeOf<(typeof PHYSICS_BACKEND_METHODS)[number]>();
  });
});
