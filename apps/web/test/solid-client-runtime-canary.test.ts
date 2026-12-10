import { createEffect, createMemo, createRoot, createSignal } from 'solid-js';
import { isServer } from 'solid-js/web';
import { describe, expect, it } from 'vitest';

describe('SolidJS client-reactive Vitest runtime canary', () => {
  it('loads the client SolidJS bundle and recomputes createMemo and createEffect on signal updates', () => {
    expect(isServer).toBe(false);

    const seenEffects: number[] = [];
    let setCount!: (next: number) => void;
    let doubled!: () => number;
    let disposeRoot!: () => void;

    createRoot((dispose) => {
      disposeRoot = dispose;
      const [count, updateCount] = createSignal(2);
      setCount = updateCount;
      doubled = createMemo(() => count() * 2);
      createEffect(() => {
        seenEffects.push(doubled());
      });
    });

    try {
      expect(doubled()).toBe(4);
      expect(seenEffects).toEqual([4]);

      setCount(5);
      expect(doubled()).toBe(10);
      expect(seenEffects).toEqual([4, 10]);

      setCount(9);
      expect(doubled()).toBe(18);
      expect(seenEffects).toEqual([4, 10, 18]);
    } finally {
      disposeRoot();
    }

    setCount(20);
    expect(seenEffects).toEqual([4, 10, 18]);
  });
});
