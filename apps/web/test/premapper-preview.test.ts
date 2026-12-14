import { readFileSync } from 'node:fs';
import { createEffect, createRoot } from 'solid-js';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_BOUNDARY_CONDITION_V1,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  createDefaultPhysicsInputV1,
  createEmptyExcitationFunctions,
  type ExcitationFunctionsV1,
  type PhysicsInputV1,
} from '@fs01/protocol';
import { createWorkstationEpisodeSolverHost } from '../src/app/composition/platform-ports';
import { createWorkstationStore } from '../src/app/composition/workstation';
import type { EpisodeSolverHost } from '../src/domain/ports/episode-solver';
import {
  hydrateExcitationPreviewEstimate,
  type ExcitationPreviewEstimate,
} from '../src/domain/machines/envelope';
import {
  evaluateExcitationPreviewSyncWasm,
  solveEpisodeBundleWasm,
} from '../src/runtime/episode-client';
import { instantiateWasmBindings } from '../src/runtime/wasm/adapter';

const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm',
  import.meta.url,
)));
const bindingsPromise = instantiateWasmBindings(wasmBytes);

function makeLinearCurve(x0: number, y0: number, x1: number, y1: number) {
  return {
    keyframes: [
      { x: x0, y: y0 },
      { x: x1, y: y1 },
    ],
    segments: [{ kind: 'linear' as const }],
    clampOutside: true,
  };
}

function makeBumpCurve(x0: number, x1: number, amplitudeMm: number) {
  return {
    keyframes: [
      { x: x0, y: 0 },
      { x: x1, y: 0 },
    ],
    segments: [{ kind: 'bump' as const, amplitude: amplitudeMm }],
    clampOutside: false,
  };
}

async function evalPreview(input: PhysicsInputV1): Promise<ExcitationPreviewEstimate> {
  const bindings = await bindingsPromise;
  return hydrateExcitationPreviewEstimate(evaluateExcitationPreviewSyncWasm(input, bindings));
}

describe('premapper-preview: single-source Rust evaluate_excitation_preview parity', () => {
  it('handles static zero-speed road-only stop and throttle launch cleanly', async () => {
    const base = createDefaultPhysicsInputV1();
    const kerb = makeBumpCurve(4, 8, 10);
    const roadOnly: ExcitationFunctionsV1 = {
      domain: 'distance_x',
      span: 30,
      road: { dispatchMode: 'all', corners: [kerb, kerb, kerb, kerb] },
      grip: null,
      aero: null,
      driver: null,
    };

    const noThrottle = await evalPreview({
      ...base,
      boundary: { ...base.boundary, speedKph: 0, speedHold: true },
      excitation: roadOnly,
    });
    expect(noThrottle.startSpeedKph).toBe(0);
    expect(noThrottle.endSpeedKph).toBe(0);
    expect(noThrottle.termination).toBe('truncated_by_stop');
    expect(noThrottle.truncatedByStop).toBe(true);
    expect(noThrottle.activeDurationS).toBe(0);
    expect(noThrottle.timeAtDistance(4)).toBeNull();

    const withThrottle = await evalPreview({
      ...base,
      boundary: { ...base.boundary, speedKph: 0, speedHold: false },
      excitation: {
        ...roadOnly,
        driver: {
          steerDeg: null,
          throttle: makeLinearCurve(0, 0.6, 30, 0.6),
          brake: null,
        },
      },
    });
    expect(withThrottle.termination).toBe('reached_target');
    expect(withThrottle.uncoveredSpanStartM).toBeNull();
    expect(withThrottle.timeAtDistance(10)).toBeGreaterThan(1.0);
    expect(withThrottle.endSpeedKph).toBeGreaterThan(40);
  });

  it('caps distance-domain preview at 60s and reports endogenous 5s decay tail budget', async () => {
    const base = createDefaultPhysicsInputV1();
    const distance300m: ExcitationFunctionsV1 = {
      domain: 'distance_x',
      span: 300,
      road: null,
      grip: null,
      aero: null,
      driver: null,
    };

    const slowEst = await evalPreview({
      ...base,
      boundary: { ...base.boundary, speedKph: 10, speedHold: true },
      excitation: distance300m,
    });
    expect(slowEst.termination).toBe('truncated_by_time_limit');
    expect(slowEst.truncatedByTimeLimit).toBe(true);
    expect(slowEst.activeDurationS).toBeCloseTo(60, 4);
    expect(slowEst.maxDecayTailS).toBeCloseTo(0, 6);
    expect(slowEst.maxEstimatedDurationS).toBeCloseTo(60, 6);
    expect(slowEst.timeAtDistance(250)).toBeNull();

    const fastEst = await evalPreview({
      ...base,
      boundary: { ...base.boundary, speedKph: 30, speedHold: true },
      excitation: distance300m,
    });
    expect(fastEst.termination).toBe('reached_target');
    expect(fastEst.reachedDistanceM).toBeCloseTo(300, 4);
    expect(fastEst.maxDecayTailS).toBeCloseTo(5.0, 6);
    expect(fastEst.maxEstimatedDurationS).toBeCloseTo(fastEst.activeDurationS + 5.0, 6);
    expect(fastEst.timeAtDistance(250)).toBeGreaterThan(28);
  });

  it('uses calibrated F1 compound grip ordering and surfaceGrip sensitivity in Rust premapper', async () => {
    const base = createDefaultPhysicsInputV1();
    const brakingExcitation: ExcitationFunctionsV1 = {
      domain: 'distance_x',
      span: 40,
      road: null,
      grip: null,
      aero: null,
      driver: {
        steerDeg: null,
        throttle: null,
        brake: makeLinearCurve(0, 1.0, 40, 1.0),
      },
    };
    expect(base.boundary.surfaceGrip).toBe(DEFAULT_BOUNDARY_CONDITION_V1.surfaceGrip);

    const lowGripBoundary = { ...base.boundary, speedKph: 120, surfaceGrip: 0.4, speedHold: false };
    const estInter = await evalPreview({
      ...base,
      setup: { ...base.setup, tireCompound: 'Inter' },
      boundary: lowGripBoundary,
      excitation: brakingExcitation,
    });
    const estC1 = await evalPreview({
      ...base,
      setup: { ...base.setup, tireCompound: 'C1' },
      boundary: lowGripBoundary,
      excitation: brakingExcitation,
    });
    const estC3 = await evalPreview({
      ...base,
      setup: { ...base.setup, tireCompound: 'C3' },
      boundary: lowGripBoundary,
      excitation: brakingExcitation,
    });
    const estC5 = await evalPreview({
      ...base,
      setup: { ...base.setup, tireCompound: 'C5' },
      boundary: lowGripBoundary,
      excitation: brakingExcitation,
    });
    expect(estC5.endSpeedKph).toBeLessThan(estC3.endSpeedKph);
    expect(estC3.endSpeedKph).toBeLessThan(estC1.endSpeedKph);
    expect(estC1.endSpeedKph).toBeLessThan(estInter.endSpeedKph);

    const estIce008 = await evalPreview({
      ...base,
      boundary: { ...base.boundary, speedKph: 100, surfaceGrip: 0.08, speedHold: false },
      excitation: brakingExcitation,
    });
    const estIce015 = await evalPreview({
      ...base,
      boundary: { ...base.boundary, speedKph: 100, surfaceGrip: 0.15, speedHold: false },
      excitation: brakingExcitation,
    });
    expect(estIce008.endSpeedKph).toBeGreaterThan(estIce015.endSpeedKph);
  });

  it('matches real solved episode active duration within 0.05 s on 500 m distance-domain run without driver override', async () => {
    const bindings = await bindingsPromise;
    const base = createDefaultPhysicsInputV1();
    const exc = createEmptyExcitationFunctions('distance_x', 500);
    const gentleBump = makeBumpCurve(20, 30, 10);
    exc.road = { dispatchMode: 'all', corners: [gentleBump, gentleBump, gentleBump, gentleBump] };

    const input: PhysicsInputV1 = {
      ...base,
      boundary: {
        ...base.boundary,
        speedKph: 200,
        speedHold: false,
      },
      excitation: exc,
    };

    const preview = hydrateExcitationPreviewEstimate(
      evaluateExcitationPreviewSyncWasm(input, bindings),
    );
    const bundle = await solveEpisodeBundleWasm(
      {
        episodeEpoch: 1,
        tracks: [{ id: 'primary', label: 'Primary', vehicle: input.vehicle, setup: input.setup }],
        boundary: input.boundary,
        excitation: input.excitation,
        ...(input.driver ? { driver: input.driver } : {}),
        stepHz: 500,
        seed: 0,
      },
      bindings,
    );

    const track = bundle.tracks[0]!;
    expect(preview.domain).toBe('distance_x');
    expect(preview.termination).toBe('reached_target');
    expect(Math.abs(preview.activeDurationS - track.activeExcitationDurationS)).toBeLessThan(0.05);

    const activeSampleIdx = Math.min(
      track.sampleCount - 1,
      Math.max(0, Math.round(track.activeExcitationDurationS * bundle.sampleHz)),
    );
    const solvedSpeedAtActiveEndKph =
      track.telemetryF64[activeSampleIdx * bundle.telemetryStride + TELEMETRY_SAMPLE_V6_OFFSETS.speed_kph]!;
    expect(Math.abs(preview.endSpeedKph - solvedSpeedAtActiveEndKph)).toBeLessThan(3.0);
  });

  it('WEB-08: lazily warms Tauri episodeSolver preview on excitation entry and updates reactively with parity against direct WASM', async () => {
    const bindings = await bindingsPromise;
    let resolveLoad!: (b: typeof bindings) => void;
    const loadSpy = vi.fn(
      () =>
        new Promise<typeof bindings>((resolve) => {
          resolveLoad = resolve;
        }),
    );
    const baseHost = createWorkstationEpisodeSolverHost({
      preferBackend: 'tauri',
      loadBindings: loadSpy,
    });
    const tauriStyleHost: EpisodeSolverHost = {
      ...baseHost,
      solve: () => new Promise(() => {}),
      cancel: async (episodeEpoch) => ({ episodeEpoch, cancelled: true }),
    };
    const store = createWorkstationStore({
      storage: null,
      episodeSolver: tauriStyleHost,
      evaluateFeasibility: () => ({ feasible: true, violations: [], slices: [] }),
      autoStart: false,
    });
    const disposers: Array<() => void> = [];
    try {
      const exc = createEmptyExcitationFunctions('distance_x', 200);
      const bump = makeBumpCurve(20, 30, 10);
      exc.road = { dispatchMode: 'all', corners: [bump, bump, bump, bump] };
      store.physics.patchBoundary({ speedKph: 180, speedHold: true });
      store.physics.patchExcitation(exc);

      expect(loadSpy).toHaveBeenCalledTimes(0);

      const observedDurations: Array<number | null> = [];
      createRoot((dispose) => {
        disposers.push(dispose);
        createEffect(() => {
          observedDurations.push(store.excitationTabs.preview()?.activeDurationS ?? null);
        });
      });

      expect(observedDurations).toEqual([null]);
      expect(loadSpy).toHaveBeenCalledTimes(1);

      resolveLoad(bindings);
      await vi.waitFor(() => {
        expect(observedDurations.length).toBeGreaterThanOrEqual(2);
        expect(observedDurations[observedDurations.length - 1]).not.toBeNull();
      });

      const direct = evaluateExcitationPreviewSyncWasm(store.physics.input(), bindings);
      expect(store.excitationTabs.preview()?.activeDurationS).toBeCloseTo(
        direct.activeDurationS,
        9,
      );
    } finally {
      for (const dispose of disposers) {
        dispose();
      }
      await store.dispose();
      await baseHost.dispose?.();
    }
  });
});
