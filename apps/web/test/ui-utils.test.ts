import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRoot } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  deltaClass,
  fmtCompact,
  fmtSigned,
  formatOptionalMetric,
  formatSigned,
  formatSignedLoad,
  isSummaryDeltaBetter,
} from '../src/ui/components/format';
import {
  resolveCarpetColorbarBounds,
  resolveCarpetOutcomeSummaryFromViewport,
} from '../src/ui/components/CarpetSweepWorkspace';
import {
  FOCUSABLE_SELECTOR,
  createFocusTrapController,
  useFocusTrap,
} from '../src/ui/hooks/useFocusTrap';

const HERE = dirname(fileURLToPath(import.meta.url));
const STYLES_DIR = resolve(HERE, '../src/ui/styles');

function flushMicrotasks(): Promise<void> {
  return new Promise((resolvePromise) => {
    queueMicrotask(() => queueMicrotask(resolvePromise));
  });
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

describe('W1-1 unified number formatting (format.ts)', () => {
  it('enforces a consistent signless-zero policy across formatSigned, fmtSigned, and formatSignedLoad', () => {
    expect(formatSigned(0)).toBe('0.0');
    expect(formatSigned(-0)).toBe('0.0');
    expect(formatSigned(0.04, 1)).toBe('0.0');
    expect(formatSigned(-0.04, 1)).toBe('0.0');
    expect(formatSigned(0.004, 2)).toBe('0.00');
    expect(formatSigned(-0.004, 2)).toBe('0.00');
    expect(formatSigned(0.4, 0)).toBe('0');
    expect(formatSigned(-0.4, 0)).toBe('0');

    expect(fmtSigned(0)).toBe('0.0');
    expect(fmtSigned(-0)).toBe('0.0');
    expect(fmtSigned(0.04, 1)).toBe('0.0');
    expect(fmtSigned(-0.04, 1)).toBe('0.0');
    expect(fmtSigned(0.004, 2)).toBe('0.00');
    expect(fmtSigned(-0.004, 2)).toBe('0.00');
    expect(fmtSigned(0.4, 0)).toBe('0');
    expect(fmtSigned(-0.4, 0)).toBe('0');

    expect(formatSignedLoad(0, 'N')).toBe('0');
    expect(formatSignedLoad(-0.1, 'N')).toBe('0');
    expect(formatSignedLoad(0, 'kg')).toBe('0.0');
    expect(formatSignedLoad(-0.01, 'kg')).toBe('0.0');
  });

  it('formats positive, negative (Unicode minus), compact, and non-finite values correctly', () => {
    expect(formatSigned(0.05, 1)).toBe('+0.1');
    expect(formatSigned(-0.05, 1)).toBe('\u22120.1');
    expect(formatSigned(12.34, 1)).toBe('+12.3');
    expect(formatSigned(-12.34, 1)).toBe('\u221212.3');
    expect(formatSigned(1234.56, 1)).toBe('+1234.6');
    expect(formatSigned(-1234.56, 1)).toBe('\u22121234.6');

    expect(fmtCompact(0, 1)).toBe('0.0');
    expect(fmtCompact(-0, 1)).toBe('0.0');
    expect(fmtCompact(-0.04, 1)).toBe('0.0');
    expect(fmtCompact(12.34, 1)).toBe('12.3');
    expect(fmtCompact(-12.34, 1)).toBe('-12.3');
    expect(fmtCompact(125.4, 1)).toBe('125');
    expect(fmtCompact(-125.4, 1)).toBe('-125');
    expect(fmtCompact(1250.6, 1)).toBe('1251');
    expect(fmtCompact(-1250.6, 1)).toBe('-1251');

    expect(fmtSigned(12.34, 1)).toBe('+12.3');
    expect(fmtSigned(-12.34, 1)).toBe('\u221212.3');
    expect(fmtSigned(125.4, 1)).toBe('+125');
    expect(fmtSigned(-125.4, 1)).toBe('\u2212125');
    expect(fmtSigned(1250.6, 1)).toBe('+1251');
    expect(fmtSigned(-1250.6, 1)).toBe('\u22121251');

    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(formatSigned(bad)).toBe('—');
      expect(fmtCompact(bad)).toBe('—');
      expect(fmtSigned(bad)).toBe('—');
      expect(formatSignedLoad(bad, 'N')).toBe('—');
    }
  });

  it('maps summary deltas to semantic KPI classes via deltaClass', () => {
    expect(deltaClass('cplvN', undefined)).toBe('osc-kpi-delta');
    expect(deltaClass('cplvN', null)).toBe('osc-kpi-delta');
    expect(deltaClass('cplvN', Number.NaN)).toBe('osc-kpi-delta');
    expect(deltaClass('cplvN', Number.POSITIVE_INFINITY)).toBe('osc-kpi-delta');
    expect(deltaClass('cplvN', 0)).toBe('osc-kpi-delta');
    expect(deltaClass('cplvN', 1e-5)).toBe('osc-kpi-delta');

    expect(deltaClass('cplvN', -12)).toBe('osc-kpi-delta is-better');
    expect(deltaClass('cplvN', 12)).toBe('osc-kpi-delta is-worse');
    expect(deltaClass('brakingDistM', -0.8)).toBe('osc-kpi-delta is-better');
    expect(deltaClass('brakingDistM', 0.8)).toBe('osc-kpi-delta is-worse');

    expect(deltaClass('minRhFrontMm', 2.5)).toBe('osc-kpi-delta is-better');
    expect(deltaClass('minRhFrontMm', -2.5)).toBe('osc-kpi-delta is-worse');
    expect(deltaClass('peakDecelG', 0.3)).toBe('osc-kpi-delta is-better');
    expect(deltaClass('peakDecelG', -0.3)).toBe('osc-kpi-delta is-worse');

    expect(deltaClass('durationSec', 5)).toBe('osc-kpi-delta');
    expect(deltaClass('settlingTimeS', -0.25)).toBe('osc-kpi-delta is-better');
    expect(deltaClass('settlingTimeS', 0.25)).toBe('osc-kpi-delta is-worse');
    expect(deltaClass('brakingDistM', null)).toBe('osc-kpi-delta');
    expect(isSummaryDeltaBetter('brakingDistM', null)).toBeNull();
    expect(isSummaryDeltaBetter('peakSteerCorrectionDeg', -1.5)).toBe(true);
    expect(isSummaryDeltaBetter('peakSteerCorrectionDeg', 1.5)).toBe(false);
    expect(isSummaryDeltaBetter('peakSteerCorrectionDeg', 0)).toBeNull();
    expect(deltaClass('peakSteerCorrectionDeg', -1.5)).toBe('osc-kpi-delta is-better');
    expect(deltaClass('peakSteerCorrectionDeg', 1.5)).toBe('osc-kpi-delta is-worse');
    expect(deltaClass('peakSteerCorrectionDeg', 0)).toBe('osc-kpi-delta');
    expect(deltaClass('peakLateralDriftM', -0.4)).toBe('osc-kpi-delta is-better');
    expect(deltaClass('peakLateralDriftM', 0.4)).toBe('osc-kpi-delta is-worse');
    expect(formatOptionalMetric(null, 1, 'm')).toBe('—');
    expect(formatOptionalMetric(undefined, 1, 'm')).toBe('—');
    expect(formatOptionalMetric(42.36, 1, 'm')).toBe('42.4 m');
  });

  it('SWEEP-02 & SWEEP-03: renders em-dash colorbar bounds when validCount === 0 and computes fallback rates over executed cells', () => {
    expect(
      resolveCarpetColorbarBounds(
        { validCount: 0, minVal: 0, maxVal: 1 },
        null,
        2,
      ),
    ).toEqual({ minText: '—', maxText: '—' });

    expect(
      resolveCarpetColorbarBounds(
        { validCount: 0, minVal: Number.NaN, maxVal: Number.NaN },
        { metricValidCount: 0, metricMin: null, metricMax: null },
        2,
      ),
    ).toEqual({ minText: '—', maxText: '—' });

    expect(
      resolveCarpetColorbarBounds(
        null,
        { metricValidCount: 0, metricMin: 0, metricMax: 1 },
        2,
      ),
    ).toEqual({ minText: '—', maxText: '—' });

    expect(
      resolveCarpetColorbarBounds(
        { validCount: 16, minVal: 0.48, maxVal: 1.85 },
        null,
        2,
      ),
    ).toEqual({ minText: '0.48', maxText: '1.85' });

    expect(
      resolveCarpetColorbarBounds(
        { validCount: 16, minVal: 0, maxVal: 1 },
        null,
        2,
      ),
    ).toEqual({ minText: '0.00', maxText: '1.00' });

    const cancelledSummary = resolveCarpetOutcomeSummaryFromViewport({
      width: 640,
      height: 480,
      nx: 2,
      ny: 2,
      metricId: 'settlingTimeS',
      colormap: 'viridis',
      minVal: 0,
      maxVal: 1,
      validCount: 0,
      completedCount: 4,
      totalCount: 4,
      convergedCount: 0,
      unsettledCount: 1,
      departedCount: 1,
      trimUnreachableCount: 0,
      plantInfeasibleCount: 0,
      numericsDivergedCount: 0,
      metricMean: Number.NaN,
      bestCell: null,
    })!;
    expect(cancelledSummary.departedRate).toBeCloseTo(0.5, 9);
    expect(cancelledSummary.unsettledRate).toBeCloseTo(0.5, 9);
    expect(cancelledSummary.convergedRate).toBe(0);
    expect(cancelledSummary.metricMin).toBeNull();
    expect(cancelledSummary.metricMax).toBeNull();
    expect(cancelledSummary.metricMean).toBeNull();
  });
});

describe('W1-1 CSS architecture invariants', () => {
  it('loads the workstation and dual-channel controls stylesheets and enforces desktop min-size + drafting plate tokens', () => {
    expect(existsSync(join(STYLES_DIR, 'workbench.css'))).toBe(false);
    expect(existsSync(join(STYLES_DIR, 'workstation.css'))).toBe(true);
    expect(existsSync(join(STYLES_DIR, 'controls.css'))).toBe(true);

    const indexCss = stripCssComments(readFileSync(join(STYLES_DIR, 'index.css'), 'utf8'));
    const imports = Array.from(indexCss.matchAll(/@import\s+['"]([^'"]+)['"]\s*;/g), (m) => m[1]);
    expect(imports).toEqual(['./workstation.css', './controls.css', './transitions.css']);

    const wsCss = stripCssComments(readFileSync(join(STYLES_DIR, 'workstation.css'), 'utf8'));
    const ctrlCss = stripCssComments(readFileSync(join(STYLES_DIR, 'controls.css'), 'utf8'));
    expect(wsCss).toContain('--bg-base: #111214');
    expect(wsCss).toContain('--bg-panel: #17191C');
    expect(wsCss).toContain('--plate-bg: #FAF8F2');
    expect(wsCss).toContain('min-width: 1280px');
    expect(wsCss).toContain('min-height: 800px');
    expect(wsCss).not.toContain('mobile-scrim');
    expect(wsCss).not.toContain('mobile-drawer');
    expect(ctrlCss).toContain('repeating-linear-gradient');
    expect(ctrlCss).toContain('.scrubber-relief-marker');
    expect(ctrlCss).not.toMatch(/backdrop-filter/i);
  });
});

interface FakeElement {
  readonly id: string;
  offsetParent: unknown;
  isConnected: boolean;
  hidden: boolean;
  focusCount: number;
  focus: () => void;
  hasAttribute: (name: string) => boolean;
}

function createFakeDom(initialFocusedId = 'triggerBtn') {
  const state: { activeElement: FakeElement | null } = { activeElement: null };

  const makeEl = (id: string, opts: { visible?: boolean; connected?: boolean; hidden?: boolean } = {}): FakeElement => {
    const el: FakeElement = {
      id,
      offsetParent: opts.visible === false ? null : {},
      isConnected: opts.connected ?? true,
      hidden: opts.hidden ?? false,
      focusCount: 0,
      focus() {
        el.focusCount += 1;
        state.activeElement = el;
      },
      hasAttribute(name: string) {
        return name === 'hidden' && el.hidden;
      },
    };
    return el;
  };

  const trigger = makeEl(initialFocusedId);
  state.activeElement = trigger;

  const doc = {
    get activeElement() {
      return state.activeElement;
    },
    set activeElement(v: FakeElement | null) {
      state.activeElement = v;
    },
  };

  vi.stubGlobal('document', doc);

  const makeContainer = (elements: FakeElement[]) => {
    let lastSelector = '';
    const container = {
      querySelectorAll(selector: string) {
        lastSelector = selector;
        return elements;
      },
      contains(target: unknown) {
        return elements.includes(target as FakeElement);
      },
      get lastSelector() {
        return lastSelector;
      },
    };
    return container as unknown as HTMLElement & { readonly lastSelector: string };
  };

  return { state, trigger, makeEl, makeContainer };
}

function makeTabEvent(opts: { key?: string; shiftKey?: boolean; ctrlKey?: boolean } = {}) {
  let prevented = false;
  const event = {
    key: opts.key ?? 'Tab',
    shiftKey: opts.shiftKey ?? false,
    altKey: false,
    ctrlKey: opts.ctrlKey ?? false,
    metaKey: false,
    preventDefault() {
      prevented = true;
    },
  } as unknown as KeyboardEvent;
  return {
    event,
    get prevented() {
      return prevented;
    },
  };
}

describe('W1-1 useFocusTrap & createFocusTrapController', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses unified focusable selector containing a[href] without bare [href]', () => {
    expect(FOCUSABLE_SELECTOR).toContain('a[href]');
    expect(FOCUSABLE_SELECTOR).not.toMatch(/(^|,\s*)\[href\]/);
    expect(FOCUSABLE_SELECTOR).toContain('button:not([disabled])');
    expect(FOCUSABLE_SELECTOR).toContain('input:not([disabled])');
    expect(FOCUSABLE_SELECTOR).toContain('select:not([disabled])');
    expect(FOCUSABLE_SELECTOR).toContain('textarea:not([disabled])');
    expect(FOCUSABLE_SELECTOR).toContain('[tabindex]:not([tabindex="-1"])');
  });

  it('performs single initial focus without double-focusing and restores focus on close', async () => {
    const { state, trigger, makeEl, makeContainer } = createFakeDom();
    const rerunBtn = makeEl('rerunBtn');
    const closeBtn = makeEl('closeBtn');
    const container = makeContainer([rerunBtn, closeBtn]);

    const trap = createFocusTrapController({
      getContainer: () => container,
      getInitialFocus: () => closeBtn as unknown as HTMLElement,
    });

    trap.syncOpen(true);
    trap.syncOpen(true);
    await flushMicrotasks();

    expect(closeBtn.focusCount).toBe(1);
    expect(state.activeElement).toBe(closeBtn);

    trap.syncOpen(false);
    trap.syncOpen(false);
    await flushMicrotasks();

    expect(trigger.focusCount).toBe(1);
    expect(state.activeElement).toBe(trigger);
  });

  it('cancels pending initial focus if closed before the microtask runs and restores on dispose()', async () => {
    const { state, trigger, makeEl, makeContainer } = createFakeDom();
    const closeBtn = makeEl('closeBtn');
    const container = makeContainer([closeBtn]);

    const trap = createFocusTrapController({
      getContainer: () => container,
      getInitialFocus: () => closeBtn as unknown as HTMLElement,
    });

    trap.syncOpen(true);
    trap.syncOpen(false);
    await flushMicrotasks();
    expect(closeBtn.focusCount).toBe(0);
    expect(state.activeElement).toBe(trigger);

    trap.syncOpen(true);
    await flushMicrotasks();
    expect(closeBtn.focusCount).toBe(1);
    expect(state.activeElement).toBe(closeBtn);

    trap.dispose();
    await flushMicrotasks();
    expect(state.activeElement).toBe(trigger);
  });

  it('skips focus restoration when the previous element is disconnected', async () => {
    const { state, trigger, makeEl, makeContainer } = createFakeDom();
    const firstBtn = makeEl('firstBtn');
    const container = makeContainer([firstBtn]);

    const trap = createFocusTrapController({
      getContainer: () => container,
    });

    trap.syncOpen(true);
    await flushMicrotasks();
    expect(firstBtn.focusCount).toBe(1);
    expect(state.activeElement).toBe(firstBtn);

    trigger.isConnected = false;
    trap.syncOpen(false);
    await flushMicrotasks();
    expect(trigger.focusCount).toBe(0);
  });

  it('wraps Tab and Shift+Tab across visible focusables, skips hidden ones, and recaptures outside focus', () => {
    const { state, trigger, makeEl, makeContainer } = createFakeDom();
    const first = makeEl('first');
    const hiddenMid = makeEl('hiddenMid', { visible: false });
    const middle = makeEl('middle');
    const attrHidden = makeEl('attrHidden', { hidden: true });
    const last = makeEl('last');
    const container = makeContainer([first, hiddenMid, middle, attrHidden, last]);

    const trap = createFocusTrapController({
      getContainer: () => container,
    });

    state.activeElement = trigger;
    const fromOutsideFwd = makeTabEvent();
    trap.handleKeyDown(fromOutsideFwd.event);
    expect(fromOutsideFwd.prevented).toBe(true);
    expect(state.activeElement).toBe(first);
    expect(container.lastSelector).toBe(FOCUSABLE_SELECTOR);

    const shiftFromFirst = makeTabEvent({ shiftKey: true });
    trap.handleKeyDown(shiftFromFirst.event);
    expect(shiftFromFirst.prevented).toBe(true);
    expect(state.activeElement).toBe(last);

    const fwdFromLast = makeTabEvent();
    trap.handleKeyDown(fwdFromLast.event);
    expect(fwdFromLast.prevented).toBe(true);
    expect(state.activeElement).toBe(first);

    state.activeElement = middle;
    const fwdFromMiddle = makeTabEvent();
    trap.handleKeyDown(fwdFromMiddle.event);
    expect(fwdFromMiddle.prevented).toBe(false);
    expect(state.activeElement).toBe(middle);

    state.activeElement = trigger;
    const fromOutsideBack = makeTabEvent({ shiftKey: true });
    trap.handleKeyDown(fromOutsideBack.event);
    expect(fromOutsideBack.prevented).toBe(true);
    expect(state.activeElement).toBe(last);

    const enterEv = makeTabEvent({ key: 'Enter' });
    trap.handleKeyDown(enterEv.event);
    expect(enterEv.prevented).toBe(false);
    const ctrlTab = makeTabEvent({ ctrlKey: true });
    trap.handleKeyDown(ctrlTab.event);
    expect(ctrlTab.prevented).toBe(false);
  });

  it('prevents default Tab when container has zero focusables and respects isOpen guard in useFocusTrap', () => {
    const { state, makeEl, makeContainer } = createFakeDom();
    const emptyContainer = makeContainer([]);
    const emptyTrap = createFocusTrapController({
      getContainer: () => emptyContainer,
    });
    const evEmpty = makeTabEvent();
    emptyTrap.handleKeyDown(evEmpty.event);
    expect(evEmpty.prevented).toBe(true);

    let open = false;
    const a = makeEl('a');
    const b = makeEl('b');
    const modalContainer = makeContainer([a, b]);
    createRoot((dispose) => {
      try {
        const handle = useFocusTrap({
          isOpen: () => open,
          getContainer: () => modalContainer,
        });

        state.activeElement = b;
        const evClosed = makeTabEvent();
        handle.handleKeyDown(evClosed.event);
        expect(evClosed.prevented).toBe(false);

        open = true;
        const evOpen = makeTabEvent();
        handle.handleKeyDown(evOpen.event);
        expect(evOpen.prevented).toBe(true);
        expect(state.activeElement).toBe(a);
      } finally {
        dispose();
      }
    });
  });
});
