import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LABEL_HOVER_RADIUS_PX,
  pickNearestLabelAnchor,
  pickNearestLabelSignal,
  type LabelAnchorPoint,
  type LabelAnchorSignal,
} from '../src/ui/components/viewport-labels';

describe('P3-4 viewport 3D labels 2D screen-space nearest-neighbor picking', () => {
  const sampleAnchors: readonly LabelAnchorPoint<'cg' | 'cop' | 'FL' | 'FR' | 'RL' | 'RR'>[] = [
    { id: 'cg', x: 500, y: 360, visible: true },
    { id: 'cop', x: 540, y: 340, visible: true },
    { id: 'FL', x: 380, y: 420, visible: true },
    { id: 'FR', x: 620, y: 420, visible: true },
    { id: 'RL', x: 360, y: 280, visible: true },
    { id: 'RR', x: 640, y: 280, visible: true },
  ];

  it('returns null for an empty anchor list', () => {
    expect(pickNearestLabelAnchor([], 500, 360)).toBeNull();
    expect(pickNearestLabelSignal([], 500, 360)).toBeNull();
  });

  it('selects the strictly closest visible anchor within the hover radius', () => {
    expect(pickNearestLabelAnchor(sampleAnchors, 505, 358)).toBe('cg');
    expect(pickNearestLabelAnchor(sampleAnchors, 535, 342)).toBe('cop');
    expect(pickNearestLabelAnchor(sampleAnchors, 392, 415)).toBe('FL');
    expect(pickNearestLabelAnchor(sampleAnchors, 610, 418)).toBe('FR');
    expect(pickNearestLabelAnchor(sampleAnchors, 355, 290)).toBe('RL');
    expect(pickNearestLabelAnchor(sampleAnchors, 645, 275)).toBe('RR');
  });

  it('enforces the radius cutoff inclusively at boundary and rejects outside points', () => {
    const anchors: readonly LabelAnchorPoint<'cg'>[] = [{ id: 'cg', x: 100, y: 100, visible: true }];
    // Exact boundary distance (3-4-5 triangle with hypotenuse 50)
    expect(pickNearestLabelAnchor(anchors, 130, 140, 50)).toBe('cg');
    // Just outside radius
    expect(pickNearestLabelAnchor(anchors, 130, 140.1, 50)).toBeNull();
    // Default radius cutoff
    expect(pickNearestLabelAnchor(anchors, 100 + DEFAULT_LABEL_HOVER_RADIUS_PX, 100)).toBe('cg');
    expect(pickNearestLabelAnchor(anchors, 100 + DEFAULT_LABEL_HOVER_RADIUS_PX + 0.5, 100)).toBeNull();
    // Zero radius matches exact hit only
    expect(pickNearestLabelAnchor(anchors, 100, 100, 0)).toBe('cg');
    expect(pickNearestLabelAnchor(anchors, 100.1, 100, 0)).toBeNull();
  });

  it('ignores hidden/invisible anchors even when closer than a visible anchor', () => {
    const anchors: readonly LabelAnchorPoint<'cg' | 'cop'>[] = [
      { id: 'cg', x: 500, y: 360, visible: false },
      { id: 'cop', x: 540, y: 360, visible: true },
    ];
    // Pointer directly on hidden `cg`, within radius of visible `cop`
    expect(pickNearestLabelAnchor(anchors, 500, 360, 60)).toBe('cop');
    // Pointer on hidden `cg`, outside radius of visible `cop`
    expect(pickNearestLabelAnchor(anchors, 500, 360, 20)).toBeNull();
  });

  it('breaks exact distance ties deterministically in anchor array order', () => {
    const anchors: readonly LabelAnchorPoint<'FL' | 'FR'>[] = [
      { id: 'FL', x: 100, y: 200, visible: true },
      { id: 'FR', x: 200, y: 200, visible: true },
    ];
    expect(pickNearestLabelAnchor(anchors, 150, 200, 80)).toBe('FL');

    const reversed: readonly LabelAnchorPoint<'FL' | 'FR'>[] = [
      { id: 'FR', x: 200, y: 200, visible: true },
      { id: 'FL', x: 100, y: 200, visible: true },
    ];
    expect(pickNearestLabelAnchor(reversed, 150, 200, 80)).toBe('FR');
  });

  it('handles non-finite pointer, radius, and anchor coordinates safely', () => {
    const withBadAnchor: readonly LabelAnchorPoint<'bad' | 'good'>[] = [
      { id: 'bad', x: Number.NaN, y: 100, visible: true },
      { id: 'good', x: 120, y: 100, visible: true },
    ];
    expect(pickNearestLabelAnchor(withBadAnchor, 110, 100, 40)).toBe('good');
    expect(pickNearestLabelAnchor(withBadAnchor, Number.NaN, 100, 40)).toBeNull();
    expect(pickNearestLabelAnchor(withBadAnchor, 110, Number.POSITIVE_INFINITY, 40)).toBeNull();
    expect(pickNearestLabelAnchor(withBadAnchor, 110, 100, -10)).toBeNull();
    expect(pickNearestLabelAnchor(withBadAnchor, 110, 100, Number.NaN)).toBeNull();
  });

  it('supports reactive LabelAnchorSignal accessors and skips reading coordinates of invisible signals', () => {
    let invisibleCoordReads = 0;
    const signals: readonly LabelAnchorSignal<'cg' | 'cop'>[] = [
      {
        id: 'cg',
        visible: () => false,
        x: () => {
          invisibleCoordReads += 1;
          return 500;
        },
        y: () => {
          invisibleCoordReads += 1;
          return 360;
        },
      },
      {
        id: 'cop',
        visible: () => true,
        x: () => 530,
        y: () => 360,
      },
    ];

    expect(pickNearestLabelSignal(signals, 500, 360, 60)).toBe('cop');
    expect(invisibleCoordReads).toBe(0);
    expect(pickNearestLabelSignal(signals, 500, 360, 20)).toBeNull();
  });
});
