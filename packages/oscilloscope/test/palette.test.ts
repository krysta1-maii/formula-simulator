import { describe, expect, it } from 'vitest';
import { OSCILLOSCOPE_PALETTE } from '../src/index';
import { FRICTION_STATE_COLORS } from '../src/frictionCircles';
import { OSCILLOSCOPE_CHANNEL_GROUPS } from '../src/series';

describe('OSCILLOSCOPE_PALETTE (P1-7 single source of truth)', () => {
  it('exports frozen canvas, trace, corner, friction, carpet, and surface colors', () => {
    expect(Object.isFrozen(OSCILLOSCOPE_PALETTE)).toBe(true);
    expect(Object.isFrozen(OSCILLOSCOPE_PALETTE.surface)).toBe(true);
    expect(Object.isFrozen(OSCILLOSCOPE_PALETTE.grid)).toBe(true);
    expect(Object.isFrozen(OSCILLOSCOPE_PALETTE.text)).toBe(true);
    expect(Object.isFrozen(OSCILLOSCOPE_PALETTE.semantic)).toBe(true);
    expect(Object.isFrozen(OSCILLOSCOPE_PALETTE.traces)).toBe(true);
    expect(Object.isFrozen(OSCILLOSCOPE_PALETTE.corners)).toBe(true);
    expect(Object.isFrozen(OSCILLOSCOPE_PALETTE.carpet)).toBe(true);
    expect(Object.isFrozen(OSCILLOSCOPE_PALETTE.carpet.viridisStops)).toBe(true);

    expect(OSCILLOSCOPE_PALETTE.canvasBg).toBe('#070c12');
    expect(OSCILLOSCOPE_PALETTE.canvasBgRgba).toEqual([7 / 255, 12 / 255, 18 / 255, 1]);
    expect(OSCILLOSCOPE_PALETTE.surface.backdropMid).toBe('#070c12');
    expect(OSCILLOSCOPE_PALETTE.frictionStates).toBe(FRICTION_STATE_COLORS);

    const loads = OSCILLOSCOPE_CHANNEL_GROUPS.loads.traces;
    expect(OSCILLOSCOPE_PALETTE.corners).toEqual({
      FL: loads[0]!.color,
      FR: loads[1]!.color,
      RL: loads[2]!.color,
      RR: loads[3]!.color,
    });
    expect(OSCILLOSCOPE_PALETTE.semantic.data).toBe('#45d9c8');
    expect(OSCILLOSCOPE_PALETTE.semantic.accent).toBe('#ff6738');
    expect(OSCILLOSCOPE_PALETTE.carpet.viridisStops).toEqual(['#440154', '#21918c', '#fde725']);
  });
});
