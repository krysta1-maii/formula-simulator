import { createRoot, createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConstraintViolationV1, ParameterFeasibilitySliceV1, SubsystemId } from '@fs01/protocol';
import {
  NumericScrubber,
  clampDirectNumericValue,
  computeFeasibilityBandSegments,
  createNumericScrubberController,
  extractConflictInfo,
  formatScrubberValue,
  inferScrubberDecimals,
  parseNumericInputText,
  snapScrubberValue,
  stepScrubberValue,
  valueToPercent,
} from '../src/ui/components/NumericScrubber';
import { createBoundaryNumericController } from '../src/ui/components/BottomLeftBench';
import { resolveSpeedInputPatch } from '../src/domain/rules';
import {
  clearHighlightedParamPath,
  getParameterDisplayLabel,
  highlightedParamPath,
  jumpToParameterPath,
  resolveParameterNavigationTarget,
} from '../src/ui/components/param-metadata';

type TestDomChild = TestDomNode | string | (() => unknown);

interface TestDomNode {
  readonly tag: string;
  readonly props: Record<string, unknown>;
  readonly children: Array<TestDomChild>;
  value: string;
  disabled: boolean;
  inert: boolean;
  tabIndex: number | undefined;
  blurCalls: number;
  focusCalls: number;
  selectCalls: number;
  capturedPointers: number[];
  releasedPointers: number[];
  rect: { left: number; top: number; width: number; height: number };
  blur: () => void;
  focus: () => void;
  select: () => void;
  setPointerCapture: (id: number) => void;
  releasePointerCapture: (id: number) => void;
  hasPointerCapture: (id: number) => boolean;
  getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
}

function createDomRuntime() {
  let activeElement: TestDomNode | null = null;
  const eventLog: string[] = [];

  const createNode = (
    tag: string,
    props: Record<string, unknown>,
    children: Array<TestDomChild>,
  ): TestDomNode => {
    const node: TestDomNode = {
      tag,
      props,
      children,
      value: props.value !== undefined && props.value !== null ? String(props.value) : '',
      disabled: Boolean(props.disabled),
      inert: Boolean(props.inert),
      tabIndex: typeof props.tabIndex === 'number' ? props.tabIndex : undefined,
      blurCalls: 0,
      focusCalls: 0,
      selectCalls: 0,
      capturedPointers: [],
      releasedPointers: [],
      rect: { left: 0, top: 0, width: 200, height: 20 },
      blur() {
        node.blurCalls += 1;
        eventLog.push(`blur:${String(props.id ?? tag)}`);
        if (activeElement === node) {
          activeElement = null;
        }
        const onBlur = props.onBlur as ((e: unknown) => void) | undefined;
        onBlur?.({ currentTarget: node, target: node });
      },
      focus() {
        node.focusCalls += 1;
        activeElement = node;
        const onFocus = props.onFocus as ((e: unknown) => void) | undefined;
        onFocus?.({ currentTarget: node, target: node });
      },
      select() {
        node.selectCalls += 1;
      },
      setPointerCapture(id: number) {
        if (!node.capturedPointers.includes(id)) {
          node.capturedPointers.push(id);
        }
      },
      releasePointerCapture(id: number) {
        node.releasedPointers.push(id);
        const idx = node.capturedPointers.indexOf(id);
        if (idx >= 0) node.capturedPointers.splice(idx, 1);
      },
      hasPointerCapture(id: number) {
        return node.capturedPointers.includes(id);
      },
      getBoundingClientRect() {
        return node.rect;
      },
    };
    if (typeof props.ref === 'function') {
      (props.ref as (el: unknown) => void)(node);
    }
    return node;
  };

  const flatten = (raw: unknown[], out: Array<TestDomChild> = []): Array<TestDomChild> => {
    for (const item of raw) {
      if (item === null || item === undefined || item === false || item === true) continue;
      if (Array.isArray(item)) {
        flatten(item, out);
      } else if (typeof item === 'function') {
        out.push(item as () => unknown);
      } else if (typeof item === 'object' && 'tag' in (item as Record<string, unknown>)) {
        out.push(item as TestDomNode);
      } else {
        out.push(String(item));
      }
    }
    return out;
  };

  const Fragment = (p: { children?: unknown }) => p.children ?? null;

  const createElement = (
    type: string | ((p: Record<string, unknown>) => unknown),
    rawProps: Record<string, unknown> | null,
    ...rawChildren: unknown[]
  ): unknown => {
    const props = rawProps ? { ...rawProps } : {};
    if (typeof type === 'function') {
      const childrenArg = rawChildren.length === 0
        ? undefined
        : rawChildren.length === 1
          ? rawChildren[0]
          : rawChildren;
      if (childrenArg !== undefined && props.children === undefined) {
        props.children = childrenArg;
      }
      return type(props);
    }
    return createNode(type, props, flatten(rawChildren));
  };

  const install = () => {
    vi.stubGlobal('React', { createElement, Fragment });
    vi.stubGlobal('document', {
      get activeElement() {
        return activeElement;
      },
      addEventListener() {},
      removeEventListener() {},
      getElementById() {
        return null;
      },
    });
    vi.stubGlobal('window', {
      addEventListener() {},
      removeEventListener() {},
      innerWidth: 1440,
      innerHeight: 900,
      devicePixelRatio: 1,
    });
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  };

  const findAll = (root: unknown, pred: (n: TestDomNode) => boolean, out: TestDomNode[] = []): TestDomNode[] => {
    if (!root) return out;
    if (typeof root === 'function') {
      return findAll((root as () => unknown)(), pred, out);
    }
    if (Array.isArray(root)) {
      for (const item of root) findAll(item, pred, out);
      return out;
    }
    if (typeof root === 'object' && 'tag' in (root as Record<string, unknown>)) {
      const node = root as TestDomNode;
      if (pred(node)) out.push(node);
      for (const child of node.children) {
        if (typeof child !== 'string') findAll(child, pred, out);
      }
    }
    return out;
  };

  return {
    install,
    eventLog,
    getActiveElement: () => activeElement,
    setActiveElement: (el: TestDomNode | null) => {
      activeElement = el;
    },
    findAll,
    findOne: (root: unknown, pred: (n: TestDomNode) => boolean): TestDomNode => {
      const matches = findAll(root, pred);
      if (matches.length === 0) throw new Error('Expected matching DOM node');
      return matches[0]!;
    },
  };
}

describe('Dual-Channel NumericScrubber math, snapping, and feasibility bands', () => {
  afterEach(() => {
    clearHighlightedParamPath();
    vi.unstubAllGlobals();
  });

  it('snaps relative to zero, rounds before clamping, and preserves boundary endpoints (V-P1-12 + UI-02)', () => {
    expect(inferScrubberDecimals(10)).toBe(0);
    expect(inferScrubberDecimals(0.5)).toBe(1);
    expect(inferScrubberDecimals(0.05)).toBe(2);
    expect(inferScrubberDecimals(0.005)).toBe(3);

    expect(snapScrubberValue(1454.9, 500, 3600, 10, 0)).toBe(1450);
    expect(snapScrubberValue(4000, 500, 3600, 10, 0)).toBe(3600);
    expect(snapScrubberValue(-20, -12, 12, 0.5, 1)).toBe(-12);
    expect(Object.is(snapScrubberValue(-0.0001, -12, 12, 0.5, 1), 0)).toBe(true);

    expect(snapScrubberValue(1.0, 0.05, 2.0, 0.02, 2)).toBe(1);
    expect(snapScrubberValue(0.05, 0.05, 2.0, 0.02, 2)).toBe(0.05);
    expect(Object.is(snapScrubberValue(0, -0.975, 0.975, 0.02, 2), 0)).toBe(true);
    expect(snapScrubberValue(2.0, 0.1, 20, 0.2, 1)).toBe(2);
    expect(snapScrubberValue(0.1, 0.1, 300, 5, 0)).toBe(0.1);
    expect(snapScrubberValue(0.0, 0.1, 300, 5, 0)).toBe(0.1);
    expect(snapScrubberValue(2.0, 0.1, 300, 5, 0)).toBe(0.1);

    expect(clampDirectNumericValue(1.0, 0.05, 2.0)).toBe(1);
    expect(clampDirectNumericValue(1454, 500, 3600)).toBe(1454);
    expect(clampDirectNumericValue(1453.5, 500, 3600)).toBe(1453.5);
    expect(clampDirectNumericValue(0.1, 0.1, 300)).toBe(0.1);
    expect(formatScrubberValue(0.1, 0, 0.1, 300)).toBe('0.1');
    expect(formatScrubberValue(100, 0, 0.1, 300)).toBe('100');

    expect(stepScrubberValue(1453.9448099993863, 1, 1, 500, 3600, 10, 0)).toBe(1460);
    expect(stepScrubberValue(1453.9448099993863, -1, 1, 500, 3600, 10, 0)).toBe(1450);
    expect(stepScrubberValue(0.98, 1, 1, 0.05, 2.0, 0.02, 2)).toBe(1);
    expect(stepScrubberValue(0.05, 1, 1, 0.05, 2.0, 0.02, 2)).toBe(0.06);
    expect(stepScrubberValue(5, -1, 1, 0.1, 300, 5, 0)).toBe(0.1);

    expect(valueToPercent(500, 500, 3600)).toBe(0);
    expect(valueToPercent(3600, 500, 3600)).toBe(100);
    expect(valueToPercent(2050, 500, 3600)).toBeCloseTo(50, 5);
  });

  it('rejects empty and whitespace strings before Number() conversion (V-P1-10)', () => {
    expect(parseNumericInputText('')).toBeNull();
    expect(parseNumericInputText('   ')).toBeNull();
    expect(parseNumericInputText('\t\n')).toBeNull();
    expect(parseNumericInputText('abc')).toBeNull();
    expect(parseNumericInputText('Infinity')).toBeNull();
    expect(parseNumericInputText('0')).toBe(0);
    expect(parseNumericInputText(' 1.00 ')).toBe(1);
    expect(parseNumericInputText('-0.1')).toBe(-0.1);
  });

  it('computes feasible intervals and rejects completely out-of-range intervals before clamping (UI-P2-2)', () => {
    const empty = computeFeasibilityBandSegments(null, 0, 100);
    expect(empty.hasSlice).toBe(false);
    expect(empty.isDeepWater).toBe(false);
    expect(empty.feasibleSegments).toEqual([]);
    expect(empty.forbiddenSegments).toEqual([]);
    expect(empty.bestApproachPct).toBeNull();

    const partialSlice: ParameterFeasibilitySliceV1 = {
      path: 'setup.torsionRateF',
      intervals: [
        [20, 50],
        [70, 90],
      ],
      bestApproachValue: 35,
      minViolationMargin: 0,
    };
    const model = computeFeasibilityBandSegments(partialSlice, 0, 100);
    expect(model.hasSlice).toBe(true);
    expect(model.isDeepWater).toBe(false);
    expect(model.feasibleSegments).toHaveLength(2);
    expect(model.feasibleSegments[0]).toMatchObject({ startPct: 20, widthPct: 30 });
    expect(model.feasibleSegments[1]).toMatchObject({ startPct: 70, widthPct: 20 });
    expect(model.forbiddenSegments).toHaveLength(3);

    const aboveMaxSlice: ParameterFeasibilitySliceV1 = {
      path: 'setup.torsionRateF',
      intervals: [[4000, 4500]],
      bestApproachValue: 3600,
      minViolationMargin: 0.25,
    };
    const aboveModel = computeFeasibilityBandSegments(aboveMaxSlice, 500, 3600);
    expect(aboveModel.isDeepWater).toBe(true);
    expect(aboveModel.feasibleSegments).toEqual([]);
    expect(aboveModel.forbiddenSegments).toEqual([{ startPct: 0, widthPct: 100, lo: 500, hi: 3600 }]);
    expect(aboveModel.bestApproachValue).toBe(3600);

    const belowMinSlice: ParameterFeasibilitySliceV1 = {
      path: 'setup.torsionRateF',
      intervals: [[100, 200]],
      bestApproachValue: 500,
      minViolationMargin: 0.4,
    };
    const belowModel = computeFeasibilityBandSegments(belowMinSlice, 500, 3600);
    expect(belowModel.isDeepWater).toBe(true);
    expect(belowModel.feasibleSegments).toEqual([]);
    expect(belowModel.forbiddenSegments).toEqual([{ startPct: 0, widthPct: 100, lo: 500, hi: 3600 }]);
  });

  it('extracts sibling conflicting parameter paths and resolves nested suspension jumps', () => {
    const violations: ConstraintViolationV1[] = [
      {
        id: 'trim_grip_limit',
        margin: 0.35,
        unit: 'G',
        message: '目标侧向加速度超出当前附着与下压力包络',
        involvedPaths: ['boundary.targetLatG', 'boundary.surfaceGrip', 'setup.aeroLevel'],
      },
    ];
    const slice: ParameterFeasibilitySliceV1 = {
      path: 'setup.aeroLevel',
      intervals: [],
      bestApproachValue: 100,
      minViolationMargin: 0.12,
    };
    const info = extractConflictInfo('setup.aeroLevel', slice, violations);
    expect(info.hasViolation).toBe(true);
    expect(info.siblingPaths).toEqual(['boundary.targetLatG', 'boundary.surfaceGrip']);

    expect(getParameterDisplayLabel('setup.torsionRateF')).toBe('前扭杆刚度');
    expect(getParameterDisplayLabel('vehicle.frontSuspension.rodLength')).toBe('前悬机构几何');
    expect(resolveParameterNavigationTarget('vehicle.frontSuspension.rodLength')).toMatchObject({
      benchMode: 'setup',
      subsystemId: 'chassisAndDrivetrain',
      elementId: 'lockedSuspensionGeometryCard',
      editable: false,
    });

    const openedTabs: SubsystemId[] = [];
    const benchModes: Array<'setup' | 'excitation'> = [];
    const workspaceModes: Array<'rig' | 'sweep'> = [];
    let currentWs: 'rig' | 'sweep' = 'sweep';
    const mockStore = {
      workspaceMode: () => currentWs,
      setWorkspaceMode: vi.fn((m: 'rig' | 'sweep') => {
        currentWs = m;
        workspaceModes.push(m);
      }),
      setLeftBenchMode: vi.fn((m: 'setup' | 'excitation') => {
        benchModes.push(m);
      }),
      setupTabs: {
        openTab: vi.fn((id: SubsystemId) => {
          openedTabs.push(id);
        }),
      },
    } as unknown as Parameters<typeof jumpToParameterPath>[0];

    jumpToParameterPath(mockStore, 'setup.aeroLevel');
    expect(workspaceModes).toEqual(['rig']);
    expect(benchModes).toEqual(['setup']);
    expect(openedTabs).toEqual(['aeroWings']);
    expect(highlightedParamPath()).toBe('setup.aeroLevel');
  });
});

describe('Real DOM behavioral tests for NumericScrubber and BoundaryNumericInput (V-P1-10, V-P1-12, UI-P2-1, UI-P2-2)', () => {
  afterEach(() => {
    clearHighlightedParamPath();
    vi.unstubAllGlobals();
  });

  it('reverts empty draft on blur, Enter, and Arrow keys without committing 0/min (V-P1-10)', () => {
    const dom = createDomRuntime();
    dom.install();
    let currentValue = 180;
    const onChange = vi.fn((next: number) => {
      currentValue = next;
    });

    const [dragging, setDragging] = createSignal(false);
    const [preview, setPreview] = createSignal(currentValue);
    const [focused, setFocused] = createSignal(false);
    const [draft, setDraft] = createSignal('180');
    const [dirty, setDirty] = createSignal(false);

    const inputEl = {
      blur: vi.fn(),
      select: vi.fn(),
    } as unknown as HTMLInputElement;

    const ctrl = createNumericScrubberController({
      getValue: () => currentValue,
      getMin: () => 0,
      getMax: () => 330,
      getStep: () => 5,
      getDecimals: () => 0,
      isDisabled: () => false,
      onChange,
      getTrackEl: () => undefined,
      getInputEl: () => inputEl,
      getDragging: dragging,
      setDragging,
      getPreviewValue: preview,
      setPreviewValue: setPreview,
      getFocusedInput: focused,
      setFocusedInput: setFocused,
      getInputDraft: draft,
      setInputDraft: setDraft,
      getInputDirty: dirty,
      setInputDirty: setDirty,
      getActiveElement: () => dom.getActiveElement() as unknown as Element | null,
    });

    ctrl.handleInputFocus({ currentTarget: inputEl } as FocusEvent & { currentTarget: HTMLInputElement });
    ctrl.handleInputChange('');
    ctrl.handleInputBlur();
    expect(onChange).not.toHaveBeenCalled();
    expect(currentValue).toBe(180);
    expect(draft()).toBe('180');

    ctrl.handleInputFocus({ currentTarget: inputEl } as FocusEvent & { currentTarget: HTMLInputElement });
    ctrl.handleInputChange('   ');
    ctrl.handleInputKeyDown({
      key: 'Enter',
      shiftKey: false,
      preventDefault: vi.fn(),
      currentTarget: inputEl,
    } as unknown as KeyboardEvent & { currentTarget: HTMLInputElement });
    expect(onChange).not.toHaveBeenCalled();
    expect(currentValue).toBe(180);
    expect(draft()).toBe('180');

    ctrl.handleInputFocus({ currentTarget: inputEl } as FocusEvent & { currentTarget: HTMLInputElement });
    ctrl.handleInputChange('');
    ctrl.handleInputKeyDown({
      key: 'ArrowDown',
      shiftKey: false,
      preventDefault: vi.fn(),
      currentTarget: inputEl,
    } as unknown as KeyboardEvent & { currentTarget: HTMLInputElement });
    expect(onChange).not.toHaveBeenCalled();
    expect(currentValue).toBe(180);
    expect(draft()).toBe('180');

    ctrl.handleInputKeyDown({
      key: 'ArrowUp',
      shiftKey: false,
      preventDefault: vi.fn(),
      currentTarget: inputEl,
    } as unknown as KeyboardEvent & { currentTarget: HTMLInputElement });
    expect(onChange).toHaveBeenCalledWith(185);
    expect(currentValue).toBe(185);
    expect(draft()).toBe('185');
  });

  it('prevents clearing speed input from cascade-zeroing targetLatG and speedHold (V-P1-10)', () => {
    let boundary = {
      speedKph: 220,
      targetLatG: 2.8,
      slopeDeg: 0,
      bankDeg: 0,
      surfaceGrip: 1.75,
      speedHold: true,
    };
    const [focused, setFocused] = createSignal(false);
    const [dirty, setDirty] = createSignal(false);
    const [draft, setDraft] = createSignal('220');
    const onCommit = vi.fn((nextSpeed: number) => {
      boundary = { ...boundary, ...resolveSpeedInputPatch(nextSpeed, boundary) };
    });

    const inputEl = { blur: vi.fn(), select: vi.fn() } as unknown as HTMLInputElement;
    const ctrl = createBoundaryNumericController({
      getValue: () => boundary.speedKph,
      getMin: () => 0,
      getMax: () => 330,
      getStep: () => 5,
      getDecimals: () => 0,
      isDisabled: () => false,
      onCommit,
      getFocused: focused,
      setFocused,
      getDirty: dirty,
      setDirty,
      getDraft: draft,
      setDraft,
    });

    ctrl.handleFocus({ currentTarget: inputEl } as FocusEvent & { currentTarget: HTMLInputElement });
    ctrl.handleInput('');
    ctrl.handleBlur();
    expect(onCommit).not.toHaveBeenCalled();
    expect(boundary.speedKph).toBe(220);
    expect(boundary.targetLatG).toBe(2.8);
    expect(boundary.speedHold).toBe(true);
    expect(draft()).toBe('220');

    ctrl.handleFocus({ currentTarget: inputEl } as FocusEvent & { currentTarget: HTMLInputElement });
    ctrl.handleInput('');
    ctrl.handleKeyDown({
      key: 'ArrowDown',
      shiftKey: false,
      preventDefault: vi.fn(),
      currentTarget: inputEl,
    } as unknown as KeyboardEvent & { currentTarget: HTMLInputElement });
    expect(onCommit).not.toHaveBeenCalled();
    expect(boundary.targetLatG).toBe(2.8);
    expect(boundary.speedHold).toBe(true);
  });

  it('commits grip=1.00, amp=0, time_t=2.0, distance_x=0.1, and direct L2 precision via rendered NumericScrubber DOM (V-P1-12 + UI-02)', () => {
    const dom = createDomRuntime();
    dom.install();

    const cases = [
      { id: 'grip', value: 0.6, min: 0.05, max: 2.0, step: 0.02, decimals: 2, input: '1.00', expected: 1 },
      { id: 'amp', value: 0.3, min: -0.975, max: 0.975, step: 0.02, decimals: 2, input: '0', expected: 0 },
      { id: 'time', value: 1.5, min: 0.1, max: 20, step: 0.2, decimals: 1, input: '2.0', expected: 2 },
      { id: 'dist', value: 100, min: 0.1, max: 300, step: 5, decimals: 0, input: '0.1', expected: 0.1 },
      { id: 'torsion', value: 1453.9448099993863, min: 500, max: 3600, step: 10, decimals: 0, input: '1454', expected: 1454 },
    ];

    for (const tc of cases) {
      let val = tc.value;
      const onChange = vi.fn((next: number) => {
        val = next;
      });
      createRoot((dispose) => {
        const tree = NumericScrubber({
          id: `scrubber-${tc.id}`,
          label: tc.id,
          get value() {
            return val;
          },
          min: tc.min,
          max: tc.max,
          step: tc.step,
          decimals: tc.decimals,
          onChange,
        });
        const inputNode = dom.findOne(tree, (n) => n.props.id === `scrubber-${tc.id}-input`);
        const onFocus = inputNode.props.onFocus as (e: unknown) => void;
        const onInput = inputNode.props.onInput as (e: unknown) => void;
        const onKeyDown = inputNode.props.onKeyDown as (e: unknown) => void;
        onFocus({ currentTarget: inputNode });
        inputNode.value = tc.input;
        onInput({ currentTarget: inputNode });
        onKeyDown({
          key: 'Enter',
          shiftKey: false,
          preventDefault: vi.fn(),
          currentTarget: inputNode,
        });
        expect(onChange, `case ${tc.id}`).toHaveBeenCalledWith(tc.expected);
        expect(val, `case ${tc.id}`).toBe(tc.expected);
        dispose();
      });
    }
  });

  it('commits slider drag ONLY on pointerup, blurs active text input before preventDefault, and refuses optimistic arrow-key draft overwrite (UI-P2-1)', () => {
    const dom = createDomRuntime();
    dom.install();

    let val = 1000;
    let blockUpdates = false;
    const onChange = vi.fn((next: number) => {
      if (!blockUpdates) val = next;
    });

    createRoot((dispose) => {
      const tree = NumericScrubber({
        id: 'scrubber-spring',
        label: '前扭杆',
        get value() {
          return val;
        },
        min: 500,
        max: 3600,
        step: 10,
        decimals: 0,
        onChange,
      });

      const track = dom.findOne(tree, (n) => n.props['data-scrubber-track'] !== undefined);
      const input = dom.findOne(tree, (n) => n.props.id === 'scrubber-spring-input');
      track.rect = { left: 0, top: 0, width: 310, height: 18 };

      input.focus();
      (input.props.onInput as (e: unknown) => void)({ currentTarget: { value: '2999' } });
      expect(dom.getActiveElement()).toBe(input);

      let blurOccurredBeforePrevent = false;
      const preventDefault = vi.fn(() => {
        blurOccurredBeforePrevent = input.blurCalls > 0 && dom.getActiveElement() === null;
      });

      (track.props.onPointerDown as (e: unknown) => void)({
        button: 0,
        pointerId: 7,
        clientX: 100,
        currentTarget: track,
        preventDefault,
      });

      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(blurOccurredBeforePrevent).toBe(true);
      expect(onChange).not.toHaveBeenCalled();

      (track.props.onPointerMove as (e: unknown) => void)({
        button: 0,
        pointerId: 7,
        clientX: 150,
        currentTarget: track,
      });
      expect(onChange).not.toHaveBeenCalled();

      (track.props.onPointerUp as (e: unknown) => void)({
        button: 0,
        pointerId: 7,
        clientX: 150,
        currentTarget: track,
      });
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(val).toBe(2000);

      input.blur();
      expect(val).toBe(2000);
      expect(onChange).toHaveBeenCalledTimes(1);

      blockUpdates = true;
      const [dragging, setDragging] = createSignal(false);
      const [preview, setPreview] = createSignal(val);
      const [focused, setFocused] = createSignal(false);
      const [draft, setDraft] = createSignal('2000');
      const [dirty, setDirty] = createSignal(false);
      const ctrl = createNumericScrubberController({
        getValue: () => val,
        getMin: () => 500,
        getMax: () => 3600,
        getStep: () => 10,
        getDecimals: () => 0,
        isDisabled: () => false,
        onChange,
        getTrackEl: () => undefined,
        getInputEl: () => undefined,
        getDragging: dragging,
        setDragging,
        getPreviewValue: preview,
        setPreviewValue: setPreview,
        getFocusedInput: focused,
        setFocusedInput: setFocused,
        getInputDraft: draft,
        setInputDraft: setDraft,
        getInputDirty: dirty,
        setInputDirty: setDirty,
      });
      ctrl.handleInputKeyDown({
        key: 'ArrowUp',
        shiftKey: false,
        preventDefault: vi.fn(),
        currentTarget: input,
      } as unknown as KeyboardEvent & { currentTarget: HTMLInputElement });
      expect(val).toBe(2000);
      expect(draft()).toBe('2000');
      dispose();
    });
  });

  it('renders zero feasible green segments in NumericScrubber DOM when slice intervals lie entirely outside [min, max] (UI-P2-2)', () => {
    const dom = createDomRuntime();
    dom.install();

    createRoot((dispose) => {
      const tree = NumericScrubber({
        id: 'scrubber-oob',
        path: 'setup.torsionRateF',
        label: '前扭杆',
        value: 1500,
        min: 500,
        max: 3600,
        step: 10,
        decimals: 0,
        feasibilitySlice: {
          path: 'setup.torsionRateF',
          intervals: [[4000, 4200]],
          bestApproachValue: 3600,
          minViolationMargin: 0.5,
        },
        onChange: vi.fn(),
      });

      const root = dom.findOne(tree, (n) => n.props.id === 'scrubber-oob');
      expect(root.props['data-deep-water']).toBe('true');
      expect(root.props['data-infeasible']).toBe('true');
      const greenBands = dom.findAll(tree, (n) => n.props['data-feas-zone'] === 'feasible');
      const redBands = dom.findAll(tree, (n) => n.props['data-feas-zone'] === 'forbidden');
      expect(greenBands).toHaveLength(0);
      expect(redBands).toHaveLength(1);
      dispose();
    });
  });

  it('WEB-05b: distinguishes null non-pending slice (unknown band) from undefined (no hardware constraint) and pending scan', () => {
    const dom = createDomRuntime();
    dom.install();

    createRoot((dispose) => {
      const unknownTree = NumericScrubber({
        id: 'scrubber-unknown',
        path: 'setup.torsionRateF',
        label: '前扭杆',
        value: 1500,
        min: 500,
        max: 3600,
        step: 10,
        decimals: 0,
        feasibilitySlice: null,
        feasibilityPending: false,
        onChange: vi.fn(),
      });
      const unknownBand = dom.findOne(unknownTree, (n) => n.props['data-feasibility-band'] !== undefined);
      expect(unknownBand.props['data-feasibility-state']).toBe('unknown');
      expect(String(unknownBand.props.class)).toContain('is-unknown');
      const unknownZones = dom.findAll(unknownBand, (n) => n.props['data-feas-zone'] === 'unknown');
      expect(unknownZones).toHaveLength(1);
      expect(String(unknownZones[0]!.props.class)).toBe('scrubber-band-unknown');
      expect(dom.findAll(unknownBand, (n) => String(n.props.class ?? '').includes('scrubber-feas-ok'))).toHaveLength(0);
      expect(dom.findAll(unknownBand, (n) => n.props['data-feas-zone'] === 'pending')).toHaveLength(0);

      const pendingTree = NumericScrubber({
        id: 'scrubber-pending',
        path: 'setup.torsionRateF',
        label: '前扭杆',
        value: 1500,
        min: 500,
        max: 3600,
        step: 10,
        decimals: 0,
        feasibilitySlice: null,
        feasibilityPending: true,
        onChange: vi.fn(),
      });
      const pendingBand = dom.findOne(pendingTree, (n) => n.props['data-feasibility-band'] !== undefined);
      expect(pendingBand.props['data-feasibility-state']).toBe('pending');
      expect(String(pendingBand.props.class)).toContain('is-pending');
      expect(dom.findAll(pendingBand, (n) => n.props['data-feas-zone'] === 'pending')).toHaveLength(1);
      expect(dom.findAll(pendingBand, (n) => n.props['data-feas-zone'] === 'unknown')).toHaveLength(0);

      const unconstrainedTree = NumericScrubber({
        id: 'scrubber-unconstrained',
        label: '预瞄时间',
        value: 0.25,
        min: 0.1,
        max: 1.0,
        step: 0.05,
        decimals: 2,
        onChange: vi.fn(),
      });
      const unconstrainedBand = dom.findOne(unconstrainedTree, (n) => n.props['data-feasibility-band'] !== undefined);
      expect(unconstrainedBand.props['data-feasibility-state']).toBeUndefined();
      expect(String(unconstrainedBand.props.class)).toBe('scrubber-feas-band');
      expect(dom.findAll(unconstrainedBand, (n) => String(n.props.class ?? '').includes('scrubber-feas-ok'))).toHaveLength(1);
      expect(dom.findAll(unconstrainedBand, (n) => n.props['data-feas-zone'] === 'unknown')).toHaveLength(0);
      expect(dom.findAll(unconstrainedBand, (n) => n.props['data-feas-zone'] === 'pending')).toHaveLength(0);

      const readyTree = NumericScrubber({
        id: 'scrubber-ready',
        path: 'setup.torsionRateF',
        label: '前扭杆',
        value: 1500,
        min: 500,
        max: 3600,
        step: 10,
        decimals: 0,
        feasibilitySlice: {
          path: 'setup.torsionRateF',
          intervals: [[600, 3400]],
          bestApproachValue: 1500,
          minViolationMargin: 0,
        },
        feasibilityPending: true,
        onChange: vi.fn(),
      });
      const readyBand = dom.findOne(readyTree, (n) => n.props['data-feasibility-band'] !== undefined);
      expect(readyBand.props['data-feasibility-state']).toBe('ready');
      expect(dom.findAll(readyBand, (n) => n.props['data-feas-zone'] === 'feasible')).toHaveLength(1);
      expect(dom.findAll(readyBand, (n) => n.props['data-feas-zone'] === 'unknown')).toHaveLength(0);
      expect(dom.findAll(readyBand, (n) => n.props['data-feas-zone'] === 'pending')).toHaveLength(0);

      dispose();
    });
  });
});
