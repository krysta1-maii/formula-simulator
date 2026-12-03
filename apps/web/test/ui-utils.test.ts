import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  deltaClass,
  fmtCompact,
  fmtSigned,
  formatSigned,
  formatSignedLoad,
} from '../src/ui/components/format';
import {
  EXCLUSIVE_PANEL_MAX_WIDTH,
  MOBILE_DRAWER_MAX_WIDTH,
  NARROW_MOBILE_MAX_WIDTH,
  RESPONSIVE_MAX_WIDTH_BREAKPOINTS,
  TABLET_COMPACT_MAX_WIDTH,
  isExclusivePanelWidth,
  isMobileDrawerWidth,
} from '../src/ui/hooks/breakpoints';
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

    // Lower is better: cplvN, bottomMs, brakingDistM
    expect(deltaClass('cplvN', -12)).toBe('osc-kpi-delta is-better');
    expect(deltaClass('cplvN', 12)).toBe('osc-kpi-delta is-worse');
    expect(deltaClass('brakingDistM', -0.8)).toBe('osc-kpi-delta is-better');
    expect(deltaClass('brakingDistM', 0.8)).toBe('osc-kpi-delta is-worse');

    // Higher is better: minRhFrontMm, peakDecelG
    expect(deltaClass('minRhFrontMm', 2.5)).toBe('osc-kpi-delta is-better');
    expect(deltaClass('minRhFrontMm', -2.5)).toBe('osc-kpi-delta is-worse');
    expect(deltaClass('peakDecelG', 0.3)).toBe('osc-kpi-delta is-better');
    expect(deltaClass('peakDecelG', -0.3)).toBe('osc-kpi-delta is-worse');

    // Neutral metric
    expect(deltaClass('durationSec', 5)).toBe('osc-kpi-delta');
  });
});

describe('W1-1 responsive breakpoints & CSS architecture invariants', () => {
  it('exports exact single-source breakpoint constants and layout width predicates', () => {
    expect(EXCLUSIVE_PANEL_MAX_WIDTH).toBe(1360);
    expect(TABLET_COMPACT_MAX_WIDTH).toBe(1080);
    expect(MOBILE_DRAWER_MAX_WIDTH).toBe(980);
    expect(NARROW_MOBILE_MAX_WIDTH).toBe(680);
    expect(RESPONSIVE_MAX_WIDTH_BREAKPOINTS).toEqual([1360, 1080, 980, 680]);

    expect(isMobileDrawerWidth(980)).toBe(true);
    expect(isMobileDrawerWidth(981)).toBe(false);
    expect(isExclusivePanelWidth(980)).toBe(false);
    expect(isExclusivePanelWidth(981)).toBe(true);
    expect(isExclusivePanelWidth(1360)).toBe(true);
    expect(isExclusivePanelWidth(1361)).toBe(false);
  });

  it('keeps breakpoints.ts synchronized with every @media (max-width: ...px) rule in styles/', () => {
    const responsiveCss = stripCssComments(readFileSync(join(STYLES_DIR, 'responsive.css'), 'utf8'));
    const responsiveBreakpoints = Array.from(
      responsiveCss.matchAll(/@media\s*\(\s*max-width\s*:\s*(\d+)px\s*\)/g),
      (m) => Number(m[1]),
    );
    expect(responsiveBreakpoints).toEqual([...RESPONSIVE_MAX_WIDTH_BREAKPOINTS]);

    // Ensure no untracked @media (max-width: ...) drifted into any other CSS file.
    const cssFiles = readdirSync(STYLES_DIR).filter((name) => name.endsWith('.css')).sort();
    for (const file of cssFiles) {
      if (file === 'responsive.css') continue;
      const body = stripCssComments(readFileSync(join(STYLES_DIR, file), 'utf8'));
      const stray = Array.from(body.matchAll(/@media\s*\(\s*max-width\s*:\s*(\d+)px\s*\)/g), (m) => Number(m[1]));
      expect(stray, `Unexpected max-width media query in ${file}`).toEqual([]);
    }
  });

  it('imports the 7 native CSS modules in exact cascade order, uses --z-* tokens, and excludes dead rules', () => {
    expect(existsSync(join(STYLES_DIR, 'workbench.css'))).toBe(false);

    const indexCss = stripCssComments(readFileSync(join(STYLES_DIR, 'index.css'), 'utf8'));
    const imports = Array.from(indexCss.matchAll(/@import\s+['"]([^'"]+)['"]\s*;/g), (m) => m[1]);
    expect(imports).toEqual([
      './tokens.css',
      './base.css',
      './layout.css',
      './panels.css',
      './oscilloscope.css',
      './modals.css',
      './responsive.css',
    ]);

    const tokensCss = stripCssComments(readFileSync(join(STYLES_DIR, 'tokens.css'), 'utf8'));
    const zTokens = new Map<string, number>();
    for (const m of tokensCss.matchAll(/(--z-[a-z-]+)\s*:\s*(\d+)\s*;/g)) {
      zTokens.set(m[1]!, Number(m[2]));
    }
    const zValues = [...zTokens.values()];
    expect(zValues.length).toBeGreaterThanOrEqual(12);
    for (let i = 1; i < zValues.length; i += 1) {
      expect(zValues[i]!).toBeGreaterThan(zValues[i - 1]!);
    }

    const deadClasses = [
      'is-placeholder',
      'placeholder-tag',
      'proj-label',
      'part-label',
      'tool-btn-accent',
      'panel-foot-4',
      'trim-status',
    ];
    let totalZVarUsages = 0;
    let hasDetachedPlaceholder = false;

    for (const file of readdirSync(STYLES_DIR).filter((n) => n.endsWith('.css'))) {
      const css = stripCssComments(readFileSync(join(STYLES_DIR, file), 'utf8'));
      expect(css.match(/z-index\s*:\s*\d+/g) ?? [], `Bare numeric z-index in ${file}`).toEqual([]);
      for (const m of css.matchAll(/z-index\s*:\s*var\((--z-[a-z-]+)\)/g)) {
        expect(zTokens.has(m[1]!), `Undefined z-index token ${m[1]} in ${file}`).toBe(true);
        totalZVarUsages += 1;
      }
      for (const dead of deadClasses) {
        expect(css, `Dead CSS class .${dead} found in ${file}`).not.toMatch(new RegExp(`\\.${dead}\\b`));
      }
      if (/\.osc-dock\.is-detached-placeholder\b/.test(css)) {
        hasDetachedPlaceholder = true;
      }
    }

    expect(totalZVarUsages).toBe(13);
    expect(hasDetachedPlaceholder).toBe(true);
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

    // Repeated open calls must only focus once.
    trap.syncOpen(true);
    trap.syncOpen(true);
    await flushMicrotasks();

    expect(closeBtn.focusCount).toBe(1);
    expect(state.activeElement).toBe(closeBtn);

    // Closing restores focus to the trigger element once.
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

    // Open and immediately close before microtask flush -> initial focus must not fire.
    trap.syncOpen(true);
    trap.syncOpen(false);
    await flushMicrotasks();
    expect(closeBtn.focusCount).toBe(0);
    expect(state.activeElement).toBe(trigger);

    // Re-open, let it settle, then unmount via dispose() -> restores previous focus.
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

    // Forward Tab from outside container -> wraps to first visible element.
    state.activeElement = trigger;
    const fromOutsideFwd = makeTabEvent();
    trap.handleKeyDown(fromOutsideFwd.event);
    expect(fromOutsideFwd.prevented).toBe(true);
    expect(state.activeElement).toBe(first);
    expect(container.lastSelector).toBe(FOCUSABLE_SELECTOR);

    // Shift+Tab from first -> wraps to last visible element.
    const shiftFromFirst = makeTabEvent({ shiftKey: true });
    trap.handleKeyDown(shiftFromFirst.event);
    expect(shiftFromFirst.prevented).toBe(true);
    expect(state.activeElement).toBe(last);

    // Forward Tab from last -> wraps back to first visible element.
    const fwdFromLast = makeTabEvent();
    trap.handleKeyDown(fwdFromLast.event);
    expect(fwdFromLast.prevented).toBe(true);
    expect(state.activeElement).toBe(first);

    // Middle element -> allows native Tab traversal without preventing default.
    state.activeElement = middle;
    const fwdFromMiddle = makeTabEvent();
    trap.handleKeyDown(fwdFromMiddle.event);
    expect(fwdFromMiddle.prevented).toBe(false);
    expect(state.activeElement).toBe(middle);

    // Shift+Tab from outside container -> wraps to last visible element.
    state.activeElement = trigger;
    const fromOutsideBack = makeTabEvent({ shiftKey: true });
    trap.handleKeyDown(fromOutsideBack.event);
    expect(fromOutsideBack.prevented).toBe(true);
    expect(state.activeElement).toBe(last);

    // Non-Tab or modifier+Tab is ignored.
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

    // useFocusTrap honors isOpen() accessor before intercepting Tab.
    let open = false;
    const a = makeEl('a');
    const b = makeEl('b');
    const modalContainer = makeContainer([a, b]);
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
  });
});
