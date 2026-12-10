import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  createEmptyExcitationFunctions,
  type EpisodeSolveRequest,
} from '@fs01/protocol';
import { makePhysicsInput } from '../../../packages/protocol/test/fixtures';
import { createWorkstationEpisodeSolverHost } from '../src/app/composition/platform-ports';
import { instantiateWasmBindings } from '../src/runtime/wasm/adapter';

const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm',
  import.meta.url,
)));
const bindingsPromise = instantiateWasmBindings(wasmBytes);

function makeDynamicSolveRequest(episodeEpoch: number): EpisodeSolveRequest {
  const input = makePhysicsInput();
  input.boundary.speedKph = 160;
  input.boundary.speedHold = true;
  const exc = createEmptyExcitationFunctions('time_t', 1.2);
  const bump = {
    keyframes: [{ x: 0.1, y: 0 }, { x: 0.4, y: 0 }],
    segments: [{ kind: 'bump' as const, amplitude: 20 }],
    clampOutside: false,
  };
  exc.road = { dispatchMode: 'left', corners: [bump, null, bump, null] };
  return {
    episodeEpoch,
    tracks: [
      { id: 'base', label: 'Base', vehicle: input.vehicle, setup: input.setup },
    ],
    boundary: input.boundary,
    excitation: exc,
    stepHz: 500,
    seed: 0,
    chunkSamples: 10,
  };
}

describe('Direct WASM EpisodeSolverHost epoch preemption, cancellation, and inputHash integrity', () => {
  it('preempts superseded episodeEpoch, honors pre-cancellation, and computes deterministic inputHash', async () => {
    const bindings = await bindingsPromise;
    const host = createWorkstationEpisodeSolverHost({
      preferBackend: 'wasm',
      bindings,
    });
    expect(host.backendKind).toBe('wasm');

    try {
      const firstPromise = host.solve(makeDynamicSolveRequest(1));
      const secondPromise = host.solve(makeDynamicSolveRequest(2));
      const [first, second] = await Promise.all([firstPromise, secondPromise]);

      expect(first.cancelled).toBe(true);
      expect(second.cancelled).toBe(false);
      if (!second.cancelled) {
        expect(second.episodeEpoch).toBe(2);
        expect(second.bundle.mode).toBe('dynamic');
      }

      const stale = await host.solve(makeDynamicSolveRequest(1));
      expect(stale).toEqual({ episodeEpoch: 1, cancelled: true });

      const preCancel = await host.cancel(5);
      expect(preCancel).toEqual({ episodeEpoch: 5, cancelled: true });
      const cancelledEpoch5 = await host.solve(makeDynamicSolveRequest(5));
      expect(cancelledEpoch5).toEqual({ episodeEpoch: 5, cancelled: true });

      const validHash = host.computeInputHashSync?.(makePhysicsInput());
      expect(validHash).toMatch(/^[0-9a-f]{64}$/);
      expect(host.computeInputHashSync?.(makePhysicsInput())).toBe(validHash);
    } finally {
      await host.dispose?.();
    }

    await expect(host.solve(makeDynamicSolveRequest(6))).rejects.toMatchObject({
      code: 'E_DISPOSED',
    });
  }, 30_000);
});
