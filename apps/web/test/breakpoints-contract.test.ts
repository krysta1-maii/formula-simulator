import { describe, expect, it } from 'vitest';
import {
  EXCLUSIVE_PANEL_MAX_WIDTH,
  MOBILE_DRAWER_MAX_WIDTH,
  NARROW_MOBILE_MAX_WIDTH,
  RESPONSIVE_MAX_WIDTH_BREAKPOINTS,
  TABLET_COMPACT_MAX_WIDTH,
  isExclusivePanelWidth,
  isMobileDrawerWidth,
} from '../src/ui/hooks/breakpoints';
import { createLineLocator, listStyleFiles, normalizeWs } from './support/style-metrics';

/**
 * P0-3 · 断点单一真源断言（零依赖单测）。
 *
 * 断点取值属冻土区（`docs/plan/ui-redesign-plan.md` §0.2）：本计划不改 1360 / 1080 / 980 / 680，
 * 此门禁只防 `responsive.css` 与 `breakpoints.ts` 手工同步时漂移。
 */

const FROZEN_BREAKPOINTS = [1360, 1080, 980, 680];
const PIXEL_PRELUDE = /^\(max-width: (\d+)px\)$/;
const ALLOWED_NON_PIXEL_PRELUDE = /^\(prefers-reduced-motion: reduce\)$/;

interface MediaPrelude {
  readonly file: string;
  readonly line: number;
  readonly prelude: string;
}

function collectMediaPreludes(): MediaPrelude[] {
  const out: MediaPrelude[] = [];
  for (const file of listStyleFiles()) {
    const locate = createLineLocator(file.stripped);
    for (const match of file.stripped.matchAll(/@media\s*([^{]+)\{/g)) {
      out.push({
        file: file.name,
        line: locate(match.index ?? 0),
        prelude: normalizeWs(match[1] ?? ''),
      });
    }
  }
  return out;
}

function maxWidthOf(prelude: string): number | null {
  const match = PIXEL_PRELUDE.exec(prelude);
  if (match === null) return null;
  const raw = match[1];
  return raw === undefined ? null : Number(raw);
}

// TODO(v0.9.0 M6): rebuild for new workstation UI (suspended under §1.3 / M0.1 transitional exemption).
describe.skip('P0-3 断点单一真源', () => {
  const preludes = collectMediaPreludes();
  const pixelPreludes = preludes.filter((entry) => maxWidthOf(entry.prelude) !== null);
  const cssMaxWidths = [...new Set(pixelPreludes.map((entry) => maxWidthOf(entry.prelude) ?? 0))];

  it('breakpoints.ts 四档取值冻结（1360 / 1080 / 980 / 680）', () => {
    expect(RESPONSIVE_MAX_WIDTH_BREAKPOINTS).toEqual(FROZEN_BREAKPOINTS);
    expect(EXCLUSIVE_PANEL_MAX_WIDTH).toBe(1360);
    expect(TABLET_COMPACT_MAX_WIDTH).toBe(1080);
    expect(MOBILE_DRAWER_MAX_WIDTH).toBe(980);
    expect(NARROW_MOBILE_MAX_WIDTH).toBe(680);
  });

  it('CSS 只允许 max-width 像素条件与 prefers-reduced-motion，取值 ⊆ breakpoints.ts', () => {
    expect(preludes.length).toBeGreaterThan(0);
    for (const entry of preludes) {
      const allowed = maxWidthOf(entry.prelude) !== null || ALLOWED_NON_PIXEL_PRELUDE.test(entry.prelude);
      expect(allowed, `${entry.file}:${entry.line} 非法 @media 条件 ${entry.prelude}`).toBe(true);
    }
    for (const value of cssMaxWidths) {
      expect(RESPONSIVE_MAX_WIDTH_BREAKPOINTS).toContain(value);
    }
  });

  it('breakpoints.ts 的每一档都在 CSS 中被消费（双向防漂移）', () => {
    expect([...cssMaxWidths].sort((a, b) => b - a)).toEqual([...RESPONSIVE_MAX_WIDTH_BREAKPOINTS]);
  });

  it('像素型断点只出现在 responsive.css（单一真源文件）', () => {
    expect([...new Set(pixelPreludes.map((entry) => entry.file))]).toEqual(['responsive.css']);
  });

  it('断点判定函数与取值一致', () => {
    expect(isMobileDrawerWidth(MOBILE_DRAWER_MAX_WIDTH)).toBe(true);
    expect(isMobileDrawerWidth(MOBILE_DRAWER_MAX_WIDTH + 1)).toBe(false);
    expect(isExclusivePanelWidth(EXCLUSIVE_PANEL_MAX_WIDTH)).toBe(true);
    expect(isExclusivePanelWidth(MOBILE_DRAWER_MAX_WIDTH)).toBe(false);
    expect(isExclusivePanelWidth(MOBILE_DRAWER_MAX_WIDTH + 1)).toBe(true);
    expect(isExclusivePanelWidth(EXCLUSIVE_PANEL_MAX_WIDTH + 1)).toBe(false);
  });
});
