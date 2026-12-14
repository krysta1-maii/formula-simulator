import { For, Show, Suspense, createEffect, createMemo, createSignal, lazy, onCleanup } from 'solid-js';
import {
  DEFAULT_F1_BENCHMARK_DRIVER_PARAMS,
  DRIVER_REGULATOR_PARAM_RANGES,
  SUBSYSTEM_REGISTRY,
  TIRE_COMPOUNDS,
  classifyBoundaryCondition,
  createDefaultDriverSpecV1,
  deriveVehicleDimensions,
  type DriverRegulatorModeV1,
  type MotionClassification,
  type SetupV1,
  type SubsystemId,
  type TireCompound,
} from '@fs01/protocol';
import {
  BOUNDARY_NUMERIC_RANGES,
  SETUP_NUMERIC_RANGES,
  VEHICLE_NUMERIC_RANGES,
  type SetupNumericKey,
  type VehicleNumericKey,
} from '../../domain/machines';
import {
  isEffectivelyZeroSpeedKph,
  resolveMotionPresetPatch,
  resolveSpeedInputPatch,
  resolveTargetLatGInputPatch,
} from '../../domain/rules';
import {
  EXCITATION_DIMENSION_IDS,
  resolveStorePermissions,
  resolveStoreSourceMode,
  useExcitationTabs,
  usePhysics,
  useSetupTabs,
  useWorkstation,
  type ExcitationDimensionId,
} from '../../domain/workstation';
import {
  DEFAULT_NUMERIC_CHANGE_TOLERANCE,
  createControlledNumericInputSync,
  formatNumericValue,
  isChanged as isNumericValueChanged,
  syncInputElementValue,
} from '../hooks/numeric-input-sync';
import { FanCurveEditor } from './FanCurveEditor';
import { LoadingSpinner } from './LoadingSpinner';
import {
  NumericScrubber,
  extractConflictInfo,
} from './NumericScrubber';
import { resolveStaticParamReadout } from './panel-readouts';
import {
  PARAM_SLIDER_BY_ID,
  getParameterDisplayLabel,
  highlightedParamPath,
  jumpToParameterPath,
} from './param-metadata';
import { resolveConflictJumpPaths } from './viewport-labels';

const SketchPlateViewer = lazy(() =>
  import('./SketchPlateViewer').then((mod) => ({
    default: mod.SketchPlateViewer,
  })),
);

const VEHICLE_NUMERIC_KEY_SET: ReadonlySet<string> = new Set(Object.keys(VEHICLE_NUMERIC_RANGES));
const SETUP_NUMERIC_KEY_SET: ReadonlySet<string> = new Set(Object.keys(SETUP_NUMERIC_RANGES));

const EXC_DIM_META: Readonly<Record<ExcitationDimensionId, { label: string; code: string; desc: string }>> = {
  road: { label: '路面高程 z(x)', code: 'E01', desc: '路肩凸包、锯齿与四轮垂向扫频' },
  grip: { label: '路面附着 μ(x)', code: 'E02', desc: '局部湿斑、μ-Split 非对称附着' },
  aero: { label: '气动扰动 Cl/CoP', code: 'E03', desc: '前车脏空气下压力骤降与侧风' },
  driver: { label: '车手操作', code: 'E04', desc: '制动、油门与方向盘阶跃曲线' },
};

const MOTION_CLASS_LABELS: Readonly<Record<MotionClassification, string>> = {
  static: '原地静态',
  cruise: '直道巡航',
  corner: '平路定弯',
};

const OPERATING_MODE_ITEMS: readonly {
  readonly id: string;
  readonly mode: MotionClassification;
  readonly label: string;
  readonly title: string;
}[] = Object.freeze([
  { id: 'btnModeStatic', mode: 'static', label: '静止', title: '原地静态配平（允许纵坡与横坡，v0=0，ay0=0）' },
  { id: 'btnModeStraight', mode: 'cruise', label: '直线', title: '直道行驶配平（允许纵坡与定速巡航，ay0=0，倾角归零）' },
  { id: 'btnModeFlatCorner', mode: 'corner', label: '平路定弯', title: '平路稳态定弯配平（坡度与倾角归零）' },
]);

const DRIVER_MODE_PILLS: readonly {
  readonly id: string;
  readonly mode: DriverRegulatorModeV1;
  readonly label: string;
  readonly title: string;
}[] = Object.freeze([
  {
    id: 'btnDriverOpenLoop',
    mode: 'open_loop_hold',
    label: '锁死把位 · 纯开环',
    title: '纯开环直通：反馈增益全零，保留底盘原初静态/动态响应',
  },
  {
    id: 'btnDriverF1Benchmark',
    mode: 'f1_benchmark',
    label: 'F1 强试车手 · 闭环',
    title: '局部旋量闭环调节：默认 τp=0.25s · τact=25ms · δ̇max=800°/s · τv=0.60s',
  },
  {
    id: 'btnDriverCustom',
    mode: 'custom',
    label: '自定义试车手',
    title: '展开物理量纲闭环参数，调节预瞄、生理滞后、手速与定速时间常数',
  },
]);

interface BoundaryNumericInputProps {
  readonly id: string;
  readonly ariaLabel: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly decimals: number;
  readonly widthPx?: number;
  readonly disabled?: boolean;
  readonly title?: string;
  readonly onCommit: (next: number) => void;
}

export interface BoundaryNumericControllerOptions {
  readonly getValue: () => number;
  readonly getMin: () => number;
  readonly getMax: () => number;
  readonly getStep: () => number;
  readonly getDecimals: () => number;
  readonly isDisabled: () => boolean;
  readonly onCommit: (next: number) => void;
  readonly getInputEl?: () => HTMLInputElement | undefined;
  readonly getFocused: () => boolean;
  readonly setFocused: (next: boolean) => void;
  readonly getDirty: () => boolean;
  readonly setDirty: (next: boolean) => void;
  readonly getDraft: () => string;
  readonly setDraft: (next: string) => void;
}

export interface BoundaryNumericController {
  readonly commit: () => void;
  readonly revert: () => void;
  readonly handleFocus: (e: FocusEvent & { currentTarget: HTMLInputElement }) => void;
  readonly handleInput: (raw: string) => void;
  readonly handleBlur: (e?: { currentTarget?: HTMLInputElement | null }) => void;
  readonly handleKeyDown: (e: KeyboardEvent & { currentTarget: HTMLInputElement }) => void;
}

export function createBoundaryNumericController(
  options: BoundaryNumericControllerOptions,
): BoundaryNumericController {
  const inputSync = createControlledNumericInputSync({
    getValue: options.getValue,
    getMin: options.getMin,
    getMax: options.getMax,
    getStep: options.getStep,
    getDecimals: options.getDecimals,
    isDisabled: options.isDisabled,
    onCommit: options.onCommit,
    ...(options.getInputEl ? { getInputEl: options.getInputEl } : {}),
    getFocused: options.getFocused,
    setFocused: options.setFocused,
    getDraft: options.getDraft,
    setDraft: options.setDraft,
    getDirty: options.getDirty,
    setDirty: options.setDirty,
  });

  return {
    commit: () => {
      inputSync.commitInputDraft();
    },
    revert: () => {
      inputSync.revertInputDraft();
    },
    handleFocus: (e) => {
      inputSync.handleInputFocus(e);
    },
    handleInput: (raw) => {
      inputSync.handleInputChange(raw);
    },
    handleBlur: (e) => {
      inputSync.handleInputBlur(e);
    },
    handleKeyDown: (e) => {
      inputSync.handleInputKeyDown(e);
    },
  };
}

function BoundaryNumericInput(props: BoundaryNumericInputProps) {
  const [focused, setFocused] = createSignal(false);
  const [dirty, setDirty] = createSignal(false);
  const [draft, setDraft] = createSignal(
    formatNumericValue(props.value, props.decimals, props.min, props.max),
  );
  let inputRef: HTMLInputElement | undefined;

  createEffect(() => {
    const formatted = formatNumericValue(props.value, props.decimals, props.min, props.max);
    if (!focused() || !dirty()) {
      setDraft(formatted);
      syncInputElementValue(inputRef, formatted);
    }
  });

  const controller = createBoundaryNumericController({
    getValue: () => props.value,
    getMin: () => props.min,
    getMax: () => props.max,
    getStep: () => props.step,
    getDecimals: () => props.decimals,
    isDisabled: () => Boolean(props.disabled),
    onCommit: (next) => props.onCommit(next),
    getInputEl: () => inputRef,
    getFocused: focused,
    setFocused,
    getDirty: dirty,
    setDirty,
    getDraft: draft,
    setDraft,
  });

  return (
    <input
      ref={(el) => {
        inputRef = el;
      }}
      id={props.id}
      type="text"
      inputMode="decimal"
      class="cond-num"
      aria-label={props.ariaLabel}
      style={props.widthPx ? { width: `${props.widthPx}px` } : undefined}
      disabled={props.disabled}
      aria-disabled={props.disabled ? 'true' : undefined}
      title={props.title}
      value={draft()}
      onFocus={controller.handleFocus}
      onInput={(e) => controller.handleInput(e.currentTarget.value)}
      onBlur={controller.handleBlur}
      onKeyDown={controller.handleKeyDown}
    />
  );
}

export function isLockedSuspensionPath(path: string | null): boolean {
  return Boolean(
    path && (path.startsWith('vehicle.frontSuspension') || path.startsWith('vehicle.rearSuspension')),
  );
}

export function shouldSurfaceFieldUnderFilter(
  onlyChanged: boolean,
  isChanged: boolean,
  fieldPath: string,
  highlightedPath: string | null,
): boolean {
  return !onlyChanged || isChanged || highlightedPath === fieldPath;
}

export function shouldRevealLockedSuspensionCard(
  hasLockedGeometry: boolean,
  onlyChanged: boolean,
  highlightedPath: string | null,
): boolean {
  return hasLockedGeometry && (!onlyChanged || isLockedSuspensionPath(highlightedPath));
}

function areStringListsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function BottomLeftBench() {
  const store = useWorkstation();
  const physics = usePhysics();
  const setupTabs = useSetupTabs();
  const excTabs = useExcitationTabs();

  const [addMenuOpen, setAddMenuOpen] = createSignal(false);
  const [saveOpen, setSaveOpen] = createSignal(false);
  const [presetNameDraft, setPresetNameDraft] = createSignal('');
  const [saveStorageError, setSaveStorageError] = createSignal<string | null>(null);
  const [onlyChanged, setOnlyChanged] = createSignal(false);
  let addWrapRef: HTMLDivElement | undefined;

  createEffect(() => {
    if (store.workspaceMode() !== 'rig') {
      if (addMenuOpen()) setAddMenuOpen(false);
      if (saveOpen()) setSaveOpen(false);
    }
  });

  createEffect(() => {
    if (!addMenuOpen() || store.workspaceMode() !== 'rig') return;
    const onDown = (e: PointerEvent) => {
      if (addWrapRef && !addWrapRef.contains(e.target as Node)) {
        setAddMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        setAddMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    onCleanup(() => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    });
  });

  const isSetup = () => store.leftBenchMode() === 'setup';
  const permissions = () => resolveStorePermissions(store);
  const sourceMode = () => resolveStoreSourceMode(store);
  const isImportedReadonly = () => sourceMode() === 'imported-readonly' || !permissions().canEditSetup;
  const isSuspended = () => sourceMode() === 'live-suspended';

  const activeSubMeta = createMemo(() => {
    const id = setupTabs.activeTab();
    return id ? SUBSYSTEM_REGISTRY[id] : null;
  });

  const modifiedSet = createMemo(() => new Set(setupTabs.modifiedSubsystems()));

  const editableVehicleFields = createMemo<readonly VehicleNumericKey[]>(() => {
    const meta = activeSubMeta();
    if (!meta) return [];
    return meta.vehicleFields.filter((field): field is VehicleNumericKey =>
      VEHICLE_NUMERIC_KEY_SET.has(field),
    );
  });

  const hasLockedSuspensionGeometry = createMemo(() => {
    const meta = activeSubMeta();
    if (!meta) return false;
    return meta.vehicleFields.includes('frontSuspension') || meta.vehicleFields.includes('rearSuspension');
  });

  const derivedDimensions = createMemo(() => deriveVehicleDimensions(setupTabs.vehicle()));

  const setupFieldList = createMemo<readonly (keyof SetupV1)[]>(() => {
    const meta = activeSubMeta();
    if (!meta) return [];
    return meta.setupFields.filter(
      (field) => field === 'tireCompound' || SETUP_NUMERIC_KEY_SET.has(field),
    );
  });

  const isVehicleFieldChanged = (field: VehicleNumericKey): boolean =>
    isNumericValueChanged(
      setupTabs.vehicle()[field],
      setupTabs.baselineVehicle()[field],
      DEFAULT_NUMERIC_CHANGE_TOLERANCE,
    );

  const isSetupFieldChanged = (field: keyof SetupV1): boolean => {
    const cur = setupTabs.setup()[field];
    const base = setupTabs.baselineSetup()[field];
    if (typeof cur === 'number' && typeof base === 'number') {
      return isNumericValueChanged(cur, base, DEFAULT_NUMERIC_CHANGE_TOLERANCE);
    }
    return cur !== base;
  };

  const isLockedSuspensionHighlighted = () => isLockedSuspensionPath(highlightedParamPath());

  createEffect(() => {
    const p = highlightedParamPath();
    if (!p || !onlyChanged()) return;
    if (isLockedSuspensionHighlighted()) {
      setOnlyChanged(false);
      return;
    }
    if (p.startsWith('vehicle.')) {
      const key = p.slice('vehicle.'.length) as VehicleNumericKey;
      if (VEHICLE_NUMERIC_KEY_SET.has(key) && !isVehicleFieldChanged(key)) {
        setOnlyChanged(false);
      }
      return;
    }
    if (p.startsWith('setup.')) {
      const key = p.slice('setup.'.length) as keyof SetupV1;
      if ((key === 'tireCompound' || SETUP_NUMERIC_KEY_SET.has(key)) && !isSetupFieldChanged(key)) {
        setOnlyChanged(false);
      }
    }
  });

  const visibleVehicleFields = createMemo(() =>
    editableVehicleFields().filter((field) =>
      shouldSurfaceFieldUnderFilter(
        onlyChanged(),
        isVehicleFieldChanged(field),
        `vehicle.${field}`,
        highlightedParamPath(),
      ),
    ),
  );
  const visibleSetupFields = createMemo(() =>
    setupFieldList().filter((field) =>
      shouldSurfaceFieldUnderFilter(
        onlyChanged(),
        isSetupFieldChanged(field),
        `setup.${field}`,
        highlightedParamPath(),
      ),
    ),
  );
  const activeTabPriorityPaths = createMemo<readonly string[]>(
    () => {
      if (!isSetup() || !activeSubMeta()) return [];
      const paths: string[] = [];
      for (const field of visibleVehicleFields()) {
        paths.push(`vehicle.${field}`);
      }
      for (const field of visibleSetupFields()) {
        if (field !== 'tireCompound' && SETUP_NUMERIC_KEY_SET.has(field)) {
          paths.push(`setup.${field}`);
        }
      }
      return paths;
    },
    [],
    { equals: areStringListsEqual },
  );

  createEffect(() => {
    physics.setPrioritySlicePaths?.(activeTabPriorityPaths());
  });

  const changedVehicleCount = createMemo(
    () => editableVehicleFields().filter(isVehicleFieldChanged).length,
  );
  const changedSetupCount = createMemo(() => setupFieldList().filter(isSetupFieldChanged).length);
  const changedTotal = createMemo(() => changedVehicleCount() + changedSetupCount());

  const handleJumpToPath = (path: string) => {
    jumpToParameterPath(store, path);
  };

  const alignedSetupPresetId = () => physics.alignedSetupPresetId();
  const alignedExcitationPresetId = () => physics.alignedExcitationPresetId();

  const allViolations = () => physics.feasibilityReport().violations;
  const isHardwareConfigurationInfeasible = createMemo(() =>
    allViolations().some((v) => {
      if (v.id.startsWith('trim') || v.id.startsWith('boundary.')) return false;
      if (v.involvedPaths.length > 0 && v.involvedPaths.every((p) => p.startsWith('boundary.'))) {
        return false;
      }
      return true;
    }),
  );
  const violatedPathSet = createMemo(() => {
    const set = new Set<string>();
    for (const v of allViolations()) {
      for (const p of v.involvedPaths) {
        set.add(p);
      }
    }
    return set;
  });

  const infeasibleJumpPaths = createMemo(() =>
    resolveConflictJumpPaths(allViolations().flatMap((v) => v.involvedPaths)),
  );

  const boundaryViolations = createMemo(() =>
    allViolations().filter((v) => v.involvedPaths.some((p) => p.startsWith('boundary.'))),
  );

  const boundaryConflictPaths = createMemo(() =>
    resolveConflictJumpPaths(boundaryViolations().flatMap((v) => v.involvedPaths)),
  );

  const renderReadoutHint = (id: VehicleNumericKey | SetupNumericKey): string | null => {
    const readout = resolveStaticParamReadout(
      id,
      physics.staticFeatures(),
      store.viewport.displayPreferences().units,
    );
    return readout ? `${readout.label}: ${readout.value}` : null;
  };

  const renderVehicleField = (field: VehicleNumericKey) => {
    const fm = PARAM_SLIDER_BY_ID[field];
    const path = `vehicle.${field}`;
    return (
      <NumericScrubber
        id={`scrubber-${field}`}
        path={path}
        label={fm.label}
        value={setupTabs.vehicle()[field]}
        baseline={setupTabs.baselineVehicle()[field]}
        min={fm.min}
        max={fm.max}
        step={fm.step}
        decimals={fm.decimals}
        unit={fm.unit}
        readoutHint={renderReadoutHint(field)}
        disabled={isImportedReadonly()}
        highlighted={highlightedParamPath() === path}
        feasibilitySlice={physics.getSliceForPath(path)}
        feasibilityPending={Boolean(physics.isFeasibilityScanning?.()) && !physics.getSliceForPath(path)}
        violations={allViolations()}
        onJumpToPath={handleJumpToPath}
        onChange={(v) => setupTabs.updateVehicleField(field, v)}
      />
    );
  };

  const renderSetupField = (field: keyof SetupV1) => {
    if (field === 'tireCompound') {
      const path = 'setup.tireCompound';
      const tireConflict = () =>
        extractConflictInfo(path, physics.getSliceForPath(path), allViolations());
      const isTireInfeasible = () => violatedPathSet().has(path) || tireConflict().hasViolation;
      const tireRowClass = () => {
        const classes = ['scrubber-row'];
        if (highlightedParamPath() === path) classes.push('is-highlighted');
        if (isTireInfeasible()) classes.push('is-infeasible');
        return classes.join(' ');
      };
      return (
        <div
          id="scrubber-tireCompound"
          tabIndex={-1}
          data-param-path={path}
          data-infeasible={isTireInfeasible() ? 'true' : undefined}
          class={tireRowClass()}
        >
          <div class="scrubber-meta">
            <span class="scrubber-name">轮胎配方 Compound</span>
            <span
              class={
                setupTabs.setup().tireCompound !== setupTabs.baselineSetup().tireCompound
                  ? 'scrubber-delta changed'
                  : 'scrubber-delta'
              }
            >
              {setupTabs.setup().tireCompound !== setupTabs.baselineSetup().tireCompound
                ? `← ${setupTabs.baselineSetup().tireCompound}`
                : '—'}
            </span>
          </div>
          <select
            id="scrubber-tireCompound-input"
            class={isTireInfeasible() ? 'scrubber-select is-infeasible' : 'scrubber-select'}
            style={isTireInfeasible() ? { 'border-color': 'var(--crimson)' } : undefined}
            disabled={isImportedReadonly()}
            aria-disabled={isImportedReadonly() ? 'true' : undefined}
            value={setupTabs.setup().tireCompound}
            onChange={(e) => {
              if (isImportedReadonly()) {
                e.currentTarget.value = setupTabs.setup().tireCompound;
                return;
              }
              setupTabs.updateSetupField('tireCompound', e.currentTarget.value as TireCompound);
            }}
          >
            <For each={TIRE_COMPOUNDS}>
              {(compound) => <option value={compound}>{compound}</option>}
            </For>
          </select>
          <Show when={isTireInfeasible()}>
            <div
              class="scrubber-conflict-hint"
              role="note"
              data-conflict-hint={path}
            >
              <div class="scrubber-conflict-head">
                <span class="scrubber-conflict-msg">
                  {tireConflict().relevantViolations[0]?.message
                    ?? '当前轮胎配方触发物理约束冲突，请降低附着需求或切换配方'}
                </span>
              </div>
              <Show when={tireConflict().siblingPaths.length > 0}>
                <div class="scrubber-conflict-siblings">
                  <span class="scrubber-conflict-cap">联动参数:</span>
                  <For each={tireConflict().siblingPaths}>
                    {(sibPath) => (
                      <button
                        type="button"
                        class="scrubber-jump-btn"
                        data-jump-path={sibPath}
                        onClick={() => handleJumpToPath(sibPath)}
                      >
                        ↗ {getParameterDisplayLabel(sibPath)}
                      </button>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </Show>
        </div>
      );
    }
    const numericField = field as SetupNumericKey;
    const fm = PARAM_SLIDER_BY_ID[numericField];
    const path = `setup.${numericField}`;
    return (
      <NumericScrubber
        id={`scrubber-${numericField}`}
        path={path}
        label={fm.label}
        value={setupTabs.setup()[numericField]}
        baseline={setupTabs.baselineSetup()[numericField]}
        min={fm.min}
        max={fm.max}
        step={fm.step}
        decimals={fm.decimals}
        unit={fm.unit}
        readoutHint={renderReadoutHint(numericField)}
        disabled={isImportedReadonly()}
        highlighted={highlightedParamPath() === path}
        feasibilitySlice={physics.getSliceForPath(path)}
        feasibilityPending={Boolean(physics.isFeasibilityScanning?.()) && !physics.getSliceForPath(path)}
        violations={allViolations()}
        onJumpToPath={handleJumpToPath}
        onChange={(v) => setupTabs.updateSetupField(numericField, v)}
      />
    );
  };

  const handleSavePresetSubmit = (e: Event) => {
    e.preventDefault();
    const trimmed = presetNameDraft().trim();
    if (!trimmed) return;
    const res = isSetup() ? setupTabs.savePreset(trimmed) : excTabs.savePreset(trimmed);
    if (res.persisted) {
      setSaveStorageError(null);
      setPresetNameDraft('');
      setSaveOpen(false);
    } else {
      setSaveStorageError('本地存储写入失败（配额不足或不可用），预设仅在本会话有效，请清理后重试');
    }
  };

  const boundary = () => excTabs.boundary();
  const isZeroSpeed = () => isEffectivelyZeroSpeedKph(boundary().speedKph);
  const motionClass = () => classifyBoundaryCondition(boundary());
  const isFlatCornerMode = () => motionClass() === 'corner';
  const isStaticMode = () => motionClass() === 'static';
  const isSlopeDisallowedForMode = () => !isZeroSpeed() && isFlatCornerMode();
  const isBankDisallowedForMode = () => !isZeroSpeed() && !isStaticMode();
  const isSlopeInputDisabled = () =>
    isImportedReadonly() || (isSlopeDisallowedForMode() && Math.abs(boundary().slopeDeg) <= 1e-9);
  const isBankInputDisabled = () =>
    isImportedReadonly() || (isBankDisallowedForMode() && Math.abs(boundary().bankDeg) <= 1e-9);
  const driverSpec = () => (typeof excTabs.driver === 'function' ? excTabs.driver() : createDefaultDriverSpecV1());
  const driverMode = (): DriverRegulatorModeV1 => driverSpec().mode;
  const driverParams = () => driverSpec().params;
  const activeDomain = () => excTabs.excitation()?.domain ?? 'time_t';
  const hasAnyExcitation = () => excTabs.openTabs().length > 0 || excTabs.isExcitationActive();

  const applyOperatingMode = (mode: MotionClassification) => {
    if (isImportedReadonly()) return;
    excTabs.updateBoundary(resolveMotionPresetPatch(mode, boundary()));
  };

  const currentAlignedPresetId = () =>
    isSetup() ? alignedSetupPresetId() : alignedExcitationPresetId();

  return (
    <section id="bottomLeftBench" class="bottom-bench" aria-label="左下按需标签调校与激励编排工作台">
      <div class="bench-header">
        <div class="mode-switch" role="tablist" aria-label="工作台模式切换">
          <button
            id="modeTuningBtn"
            type="button"
            role="tab"
            aria-selected={isSetup()}
            class={isSetup() ? 'mode-btn active' : 'mode-btn'}
            onClick={() => {
              store.setLeftBenchMode('setup');
              setAddMenuOpen(false);
            }}
          >
            车辆调校
          </button>
          <button
            id="modeExcitationBtn"
            type="button"
            role="tab"
            aria-selected={!isSetup()}
            class={!isSetup() ? 'mode-btn active' : 'mode-btn'}
            onClick={() => {
              store.setLeftBenchMode('excitation');
              setAddMenuOpen(false);
            }}
          >
            激励编排
          </button>
        </div>

        <div id="dynamicTabStrip" class="tab-strip" role="tablist">
          <Show
            when={isSetup()}
            fallback={
              <For each={excTabs.openTabs()}>
                {(dim) => (
                  <div
                    role="tab"
                    tabIndex={0}
                    data-exc-tab={dim}
                    aria-selected={excTabs.activeTab() === dim}
                    class={excTabs.activeTab() === dim ? 'dyn-tab active' : 'dyn-tab'}
                    onClick={() => excTabs.activateDimension(dim)}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        excTabs.activateDimension(dim);
                      }
                    }}
                  >
                    <span class="tab-dot" />
                    <span>{EXC_DIM_META[dim].label}</span>
                    <button
                      type="button"
                      class="tab-close"
                      disabled={isImportedReadonly()}
                      title={
                        isImportedReadonly()
                          ? '文件回放只读模式已锁定，请先克隆或退出回放'
                          : `关闭并清空 ${EXC_DIM_META[dim].label}`
                      }
                      aria-label={`关闭 ${EXC_DIM_META[dim].label}`}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.stopPropagation();
                        }
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!isImportedReadonly()) excTabs.closeDimension(dim);
                      }}
                    >
                      ×
                    </button>
                  </div>
                )}
              </For>
            }
          >
            <For each={setupTabs.openTabs()}>
              {(subId) => {
                const meta = SUBSYSTEM_REGISTRY[subId];
                return (
                  <div
                    role="tab"
                    tabIndex={0}
                    data-setup-tab={subId}
                    aria-selected={setupTabs.activeTab() === subId}
                    class={setupTabs.activeTab() === subId ? 'dyn-tab active' : 'dyn-tab'}
                    onClick={() => setupTabs.activateTab(subId)}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setupTabs.activateTab(subId);
                      }
                    }}
                  >
                    <Show when={modifiedSet().has(subId)}>
                      <span class="tab-dot" title="相对原厂基线已修改" />
                    </Show>
                    <span>{meta.shortLabelZh}</span>
                    <button
                      type="button"
                      class="tab-close"
                      disabled={isImportedReadonly()}
                      title={
                        isImportedReadonly()
                          ? '文件回放只读模式已锁定，请先克隆或退出回放'
                          : `关闭并将 ${meta.labelZh} 复位至基线`
                      }
                      aria-label={`关闭 ${meta.labelZh}`}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.stopPropagation();
                        }
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!isImportedReadonly()) setupTabs.closeTab(subId);
                      }}
                    >
                      ×
                    </button>
                  </div>
                );
              }}
            </For>
          </Show>
        </div>

        <div ref={addWrapRef} class="add-tab-wrap">
          <button
            id="btnAddTab"
            type="button"
            class="add-tab-btn"
            disabled={isImportedReadonly()}
            aria-expanded={addMenuOpen()}
            title={
              isImportedReadonly()
                ? '文件回放只读模式已锁定，请先克隆或退出回放'
                : isSetup()
                  ? '按需添加调校部件标签页'
                  : '按需添加激励维度标签页'
            }
            onClick={() => {
              if (!isImportedReadonly()) setAddMenuOpen((v) => !v);
            }}
          >
            ＋
          </button>
          <Show when={addMenuOpen()}>
            <div id="addTabMenu" class="add-menu" role="menu">
              <Show
                when={isSetup()}
                fallback={
                  <For each={EXCITATION_DIMENSION_IDS}>
                    {(dim) => {
                      const opened = () => excTabs.openTabs().includes(dim);
                      return (
                        <button
                          type="button"
                          role="menuitem"
                          data-add-exc={dim}
                          class={opened() ? 'add-menu-item opened' : 'add-menu-item'}
                          onClick={() => {
                            excTabs.openDimension(dim);
                            setAddMenuOpen(false);
                          }}
                        >
                          <span>{EXC_DIM_META[dim].label}</span>
                          <span class="add-menu-code">{EXC_DIM_META[dim].code}</span>
                        </button>
                      );
                    }}
                  </For>
                }
              >
                <For each={setupTabs.availableSubsystems}>
                  {(sub) => {
                    const opened = () => setupTabs.openTabs().includes(sub.id);
                    return (
                      <button
                        type="button"
                        role="menuitem"
                        data-add-subsystem={sub.id}
                        class={opened() ? 'add-menu-item opened' : 'add-menu-item'}
                        onClick={() => {
                          setupTabs.openTab(sub.id);
                          setAddMenuOpen(false);
                        }}
                      >
                        <span>{sub.labelZh}</span>
                        <span class="add-menu-code">{sub.code}</span>
                      </button>
                    );
                  }}
                </For>
              </Show>
            </div>
          </Show>
        </div>

        <select
          id="benchPresetSelect"
          class={currentAlignedPresetId() === null ? 'bench-preset-select is-custom' : 'bench-preset-select'}
          aria-label={isSetup() ? '当前对齐调校预设' : '当前对齐激励预设'}
          disabled={isImportedReadonly()}
          value={currentAlignedPresetId() ?? ''}
          onChange={(e) => {
            const id = e.currentTarget.value;
            if (isImportedReadonly() || !id) {
              e.currentTarget.value = currentAlignedPresetId() ?? '';
              return;
            }
            if (isSetup()) setupTabs.applyPreset(id);
            else excTabs.applyPreset(id);
          }}
        >
          <Show when={currentAlignedPresetId() === null}>
            <option value="">自定义</option>
          </Show>
          <Show
            when={isSetup()}
            fallback={
              <For each={excTabs.presets()}>
                {(preset) => <option value={preset.id}>{preset.name}</option>}
              </For>
            }
          >
            <For each={setupTabs.presets()}>
              {(preset) => <option value={preset.id}>{preset.name}</option>}
            </For>
          </Show>
        </select>

        <Show when={!isSetup()}>
          <button
            id="btnClearExcitation"
            type="button"
            class="save-preset-btn clear-exc-btn"
            disabled={isImportedReadonly() || !hasAnyExcitation()}
            title={
              isImportedReadonly()
                ? '文件回放只读模式已锁定，请先克隆或退出回放'
                : '清空全部激励维度并退回稳态配平 (T=0)'
            }
            onClick={() => excTabs.clearExcitation()}
          >
            清空激励
          </button>
        </Show>

        <button
          id="btnSavePreset"
          type="button"
          class="save-preset-btn"
          onClick={() => {
            setSaveStorageError(null);
            setPresetNameDraft(isSetup() ? '自定义调校' : '自定义激励');
            setSaveOpen((v) => !v);
          }}
        >
          保存预设
        </button>
      </div>

      <Show when={saveOpen()}>
        <form class="save-preset-inline" onSubmit={handleSavePresetSubmit}>
          <span class="mono" style={{ 'font-size': '10px', color: 'var(--amber)' }}>
            {isSetup() ? '保存调校预设' : '保存激励预设'}
          </span>
          <input
            id="savePresetNameInput"
            type="text"
            class="save-preset-input"
            placeholder="输入预设名称…"
            value={presetNameDraft()}
            onInput={(e) => {
              setPresetNameDraft(e.currentTarget.value);
              if (saveStorageError()) setSaveStorageError(null);
            }}
          />
          <button type="submit" class="btn-primary-sq">
            {saveStorageError() ? '重试保存' : '确认'}
          </button>
          <button
            type="button"
            class="reset-sub-btn"
            onClick={() => {
              setSaveStorageError(null);
              setSaveOpen(false);
            }}
          >
            取消
          </button>
        </form>
        <Show when={saveStorageError()}>
          {(err) => (
            <div id="savePresetError" class="save-preset-error mono" role="alert">
              ⚠ {err()}
            </div>
          )}
        </Show>
      </Show>

      <Show when={isImportedReadonly()}>
        <div id="importedReadonlyBanner" class="bench-status-banner readonly" role="status">
          <span class="mono">
            文件回放 (只读)：{physics.importedFileName() ?? '.fs01replay'} · 参数与激励编辑已锁定，请先克隆或退出回放
          </span>
          <div class="bench-status-actions">
            <button
              type="button"
              class="ttb-ctx-action primary"
              onClick={() => physics.cloneImportedToEditable()}
            >
              克隆为当前调校
            </button>
            <button
              type="button"
              class="ttb-ctx-action"
              onClick={() => physics.exitImportedFile()}
            >
              退出回放
            </button>
          </div>
        </div>
      </Show>

      <Show when={isSuspended() && allViolations().length > 0}>
        <div
          id="benchInfeasibleBanner"
          class="bench-status-banner infeasible"
          role="alert"
          data-infeasible-kind={isHardwareConfigurationInfeasible() ? 'hardware' : 'maneuver'}
        >
          <span
            class="mono"
            title={
              isHardwareConfigurationInfeasible()
                ? '车辆规格或调校参数违反硬件构型约束（与车速/侧向 G 等动态工况极限独立）'
                : '当前工况边界超出稳态配平包络'
            }
          >
            {isHardwareConfigurationInfeasible()
              ? `硬件构型不可行 (${allViolations().length}) · 车辆/调校硬件约束未闭合：`
              : `工况配平未闭合 (${allViolations().length})：`}
            {allViolations()[0]?.message ?? ''}
          </span>
          <div class="bench-infeasible-jumps">
            <For each={infeasibleJumpPaths().slice(0, 5)}>
              {(path) => (
                <button
                  type="button"
                  class="scrubber-jump-btn"
                  data-jump-path={path}
                  onClick={() => handleJumpToPath(path)}
                >
                  ↗ {getParameterDisplayLabel(path)}
                </button>
              )}
            </For>
          </div>
        </div>
      </Show>

      <Show when={isSetup()}>
        <Show
          when={activeSubMeta()}
          fallback={
            <div class="bench-empty">
              <div class="bench-empty-title">当前处于原厂基准状态 · 点击上方 3D 部件或「＋」按需展开调校</div>
              <div class="bench-empty-sub">
                关闭任意子系统标签即刻回退至原厂基线，避免参数墙干扰核心判断。
              </div>
              <div class="bench-empty-chips">
                <For each={['frontTorsion', 'aeroWings', 'rideAndBumpStop', 'brakesAndTires'] as SubsystemId[]}>
                  {(subId) => (
                    <button
                      type="button"
                      class="act-btn"
                      disabled={isImportedReadonly()}
                      aria-disabled={isImportedReadonly() ? 'true' : undefined}
                      title={
                        isImportedReadonly()
                          ? '文件回放只读模式已锁定，请先克隆或退出回放'
                          : undefined
                      }
                      onClick={() => {
                        if (!isImportedReadonly()) setupTabs.openTab(subId);
                      }}
                    >
                      ＋ {SUBSYSTEM_REGISTRY[subId].labelZh}
                    </button>
                  )}
                </For>
              </div>
            </div>
          }
        >
          {(meta) => {
            const plate = () => setupTabs.getSketchPlate(meta().id);
            const state = () => setupTabs.getSketchState(meta().id);
            return (
              <div id="tuningBody" class="bench-body">
                <Suspense
                  fallback={
                    <div class="sketch-well" aria-busy="true">
                      <div
                        class="fs01-sketch-suspense"
                        data-sketch-suspense="true"
                        role="status"
                      >
                        <LoadingSpinner size="sm" tone="ink" />
                        <span>正在装载工程手稿…</span>
                      </div>
                    </div>
                  }
                >
                  <SketchPlateViewer
                    plate={plate()}
                    playbackState={state()}
                    onVideoError={(reason) => setupTabs.reportSketchVideoError(meta().id, reason)}
                  />
                </Suspense>

                <div class="scrubber-pane">
                  <div class="scrubber-pane-head">
                    <span id="scrubberGroupTitle">
                      {meta().shortLabelZh}
                      <span class="scrubber-pane-sub"> · 松手提交 / 直输</span>
                    </span>
                    <div class="scrubber-pane-actions">
                      <button
                        id="btnOnlyChanged"
                        type="button"
                        class={onlyChanged() ? 'filter-chip on' : 'filter-chip'}
                        aria-pressed={onlyChanged()}
                        title="只显示相对原厂基线已修改的参数"
                        onClick={() => setOnlyChanged((v) => !v)}
                      >
                        仅已改{changedTotal() > 0 ? ` ${changedTotal()}` : ''}
                      </button>
                      <button
                        id="btnResetSub"
                        type="button"
                        class="reset-sub-btn"
                        disabled={isImportedReadonly()}
                        onClick={() => setupTabs.resetSubsystem(meta().id)}
                      >
                        恢复默认
                      </button>
                    </div>
                  </div>

                  <div id="scrubberList" class="scrubber-list">
                    <Show when={visibleVehicleFields().length > 0}>
                      <section class="scrubber-section">
                        <header class="scrubber-section-head">
                          <span class="scrubber-section-title">整车规格</span>
                          <span class="scrubber-section-count mono">
                            {changedVehicleCount() > 0 ? `已改 ${changedVehicleCount()} / ` : ''}
                            {editableVehicleFields().length} 项
                          </span>
                        </header>
                        <For each={visibleVehicleFields()}>{(field) => renderVehicleField(field)}</For>
                      </section>
                    </Show>

                    <Show when={shouldRevealLockedSuspensionCard(hasLockedSuspensionGeometry(), onlyChanged(), highlightedParamPath())}>
                      <section
                        id="lockedSuspensionGeometryCard"
                        tabIndex={-1}
                        class={isLockedSuspensionHighlighted() ? 'locked-geom-card is-highlighted' : 'locked-geom-card'}
                        aria-label="Phase 1 锁定悬挂硬点几何"
                      >
                        <div class="locked-geom-head">
                          <span>五杆导向与车内弹减黑盒</span>
                          <span class="locked-geom-badge">Phase 1 锁定 · 2026 F1</span>
                        </div>
                        <div class="locked-geom-grid">
                          <span>
                            轴距 <b>{derivedDimensions()?.wheelbase.toFixed(3) ?? '3.400'} m</b>
                          </span>
                          <span>
                            前轮距 <b>{derivedDimensions()?.trackFront.toFixed(3) ?? '1.600'} m</b>
                          </span>
                          <span>
                            后轮距 <b>{derivedDimensions()?.trackRear.toFixed(3) ?? '1.600'} m</b>
                          </span>
                        </div>
                        <div class="scrubber-readout-hint">
                          前 {setupTabs.vehicle().frontSuspension.cartridge.actuationMode === 'pushrod' ? 'Pushrod 推杆' : 'Pullrod 拉杆'} · 后{' '}
                          {setupTabs.vehicle().rearSuspension.cartridge.actuationMode === 'pullrod' ? 'Pullrod 拉杆' : 'Pushrod 推杆'} · 硬点只读
                        </div>
                      </section>
                    </Show>

                    <Show when={visibleSetupFields().length > 0}>
                      <section class="scrubber-section">
                        <header class="scrubber-section-head">
                          <span class="scrubber-section-title">车内弹减与调校</span>
                          <span class="scrubber-section-count mono">
                            {changedSetupCount() > 0 ? `已改 ${changedSetupCount()} / ` : ''}
                            {setupFieldList().length} 项
                          </span>
                        </header>
                        <For each={visibleSetupFields()}>{(field) => renderSetupField(field)}</For>
                      </section>
                    </Show>

                    <Show
                      when={
                        onlyChanged()
                        && visibleVehicleFields().length === 0
                        && visibleSetupFields().length === 0
                      }
                    >
                      <div class="scrubber-empty">
                        该子系统全部参数处于原厂基线 · 关闭「仅已改」可查看全部
                      </div>
                    </Show>
                  </div>
                </div>
              </div>
            );
          }}
        </Show>
      </Show>

      <Show when={!isSetup()}>
        <div id="excitationWrap" class="excitation-wrap">
          <div id="condBaselineBar" class="cond-baseline-bar">
            <span id="condMotionBadge" class="cond-tag" data-motion-class={motionClass()}>
              {MOTION_CLASS_LABELS[motionClass()]}
            </span>

            <div id="condOperatingModeGroup" class="op-mode-group" role="group" aria-label="初态运行模式">
              <For each={OPERATING_MODE_ITEMS}>
                {(item) => {
                  const active = () => motionClass() === item.mode;
                  return (
                    <button
                      id={item.id}
                      type="button"
                      data-operating-mode={item.mode}
                      data-active={active() ? 'true' : 'false'}
                      aria-pressed={active()}
                      disabled={isImportedReadonly()}
                      title={item.title}
                      class={active() ? 'op-mode-btn active' : 'op-mode-btn'}
                      onClick={() => applyOperatingMode(item.mode)}
                    >
                      {item.label}
                    </button>
                  );
                }}
              </For>
            </div>

            <label
              class={
                [
                  'cond-item',
                  highlightedParamPath() === 'boundary.speedKph' ? 'is-highlighted' : '',
                  violatedPathSet().has('boundary.speedKph') ? 'is-infeasible' : '',
                ]
                  .filter(Boolean)
                  .join(' ')
              }
            >
              <span>v0</span>
              <BoundaryNumericInput
                id="condSpeedInput"
                ariaLabel="初始车速 v0 (km/h)"
                value={boundary().speedKph}
                min={BOUNDARY_NUMERIC_RANGES.speedKph[0]}
                max={BOUNDARY_NUMERIC_RANGES.speedKph[1]}
                step={5}
                decimals={0}
                widthPx={48}
                disabled={isImportedReadonly()}
                onCommit={(v) => excTabs.updateBoundary(resolveSpeedInputPatch(v, boundary()))}
              />
              <span>km/h</span>
            </label>

            <label
              class={
                [
                  'cond-item',
                  highlightedParamPath() === 'boundary.targetLatG' ? 'is-highlighted' : '',
                  violatedPathSet().has('boundary.targetLatG') ? 'is-infeasible' : '',
                ]
                  .filter(Boolean)
                  .join(' ')
              }
            >
              <span>ay0</span>
              <BoundaryNumericInput
                id="condLatGInput"
                ariaLabel="目标稳态侧向加速度 ay0 (G)"
                value={isZeroSpeed() ? 0 : boundary().targetLatG}
                min={BOUNDARY_NUMERIC_RANGES.targetLatG[0]}
                max={BOUNDARY_NUMERIC_RANGES.targetLatG[1]}
                step={0.1}
                decimals={1}
                widthPx={48}
                disabled={isZeroSpeed() || isImportedReadonly()}
                title={
                  isZeroSpeed()
                    ? 'v0 = 0 时侧向加速度自动规范归零 (ay0 = 0)'
                    : '目标稳态侧向加速度 (G，正右负左)'
                }
                onCommit={(v) => excTabs.updateBoundary(resolveTargetLatGInputPatch(v, boundary()))}
              />
              <span>G</span>
            </label>

            <label
              class={
                [
                  'cond-item',
                  highlightedParamPath() === 'boundary.surfaceGrip' ? 'is-highlighted' : '',
                  violatedPathSet().has('boundary.surfaceGrip') ? 'is-infeasible' : '',
                ]
                  .filter(Boolean)
                  .join(' ')
              }
            >
              <span>μ0</span>
              <BoundaryNumericInput
                id="condGripInput"
                ariaLabel="基础路面附着系数 μ0"
                value={boundary().surfaceGrip}
                min={BOUNDARY_NUMERIC_RANGES.surfaceGrip[0]}
                max={BOUNDARY_NUMERIC_RANGES.surfaceGrip[1]}
                step={0.05}
                decimals={2}
                widthPx={48}
                disabled={isImportedReadonly()}
                onCommit={(v) => excTabs.updateBoundary({ surfaceGrip: v })}
              />
            </label>

            <span class="cond-sep" aria-hidden="true" />

            <label
              class={
                [
                  'cond-item',
                  highlightedParamPath() === 'boundary.slopeDeg' ? 'is-highlighted' : '',
                  violatedPathSet().has('boundary.slopeDeg') ? 'is-infeasible' : '',
                ]
                  .filter(Boolean)
                  .join(' ')
              }
            >
              <span>坡度</span>
              <BoundaryNumericInput
                id="condSlopeInput"
                ariaLabel="纵坡角 (°)"
                value={boundary().slopeDeg}
                min={BOUNDARY_NUMERIC_RANGES.slopeDeg[0]}
                max={BOUNDARY_NUMERIC_RANGES.slopeDeg[1]}
                step={0.5}
                decimals={1}
                widthPx={46}
                disabled={isSlopeInputDisabled()}
                title={
                  isSlopeDisallowedForMode()
                    ? Math.abs(boundary().slopeDeg) > 1e-9
                      ? '平路定弯模式要求坡度 = 0°，请手动清零当前非零坡度'
                      : '平路定弯模式固定平路 (坡度 = 0°)'
                    : '纵坡角 (°)'
                }
                onCommit={(v) => excTabs.updateBoundary({ slopeDeg: v })}
              />
              <span>°</span>
            </label>

            <label
              class={
                [
                  'cond-item',
                  highlightedParamPath() === 'boundary.bankDeg' ? 'is-highlighted' : '',
                  violatedPathSet().has('boundary.bankDeg') ? 'is-infeasible' : '',
                ]
                  .filter(Boolean)
                  .join(' ')
              }
            >
              <span>倾角</span>
              <BoundaryNumericInput
                id="condBankInput"
                ariaLabel="横坡角 (°)"
                value={boundary().bankDeg}
                min={BOUNDARY_NUMERIC_RANGES.bankDeg[0]}
                max={BOUNDARY_NUMERIC_RANGES.bankDeg[1]}
                step={0.5}
                decimals={1}
                widthPx={46}
                disabled={isBankInputDisabled()}
                title={
                  isBankDisallowedForMode()
                    ? Math.abs(boundary().bankDeg) > 1e-9
                      ? '直线与平路定弯模式要求倾角 = 0°，请手动清零当前非零倾角'
                      : '直线与平路定弯模式固定零倾角 (倾角 = 0°)'
                    : '原地静态横坡角 (°)'
                }
                onCommit={(v) => excTabs.updateBoundary({ bankDeg: v })}
              />
              <span>°</span>
            </label>

            <button
              id="condSpeedHoldBtn"
              type="button"
              disabled={isZeroSpeed() || isImportedReadonly()}
              aria-disabled={isZeroSpeed() || isImportedReadonly() ? 'true' : undefined}
              aria-pressed={!isZeroSpeed() && boundary().speedHold}
              title={
                isZeroSpeed()
                  ? 'v0 = 0 时自动规范关闭定速巡航 (speedHold = false)'
                  : '巡航定速闭环目标开关'
              }
              class={
                [
                  'cond-chip',
                  !isZeroSpeed() && boundary().speedHold ? 'on' : '',
                  highlightedParamPath() === 'boundary.speedHold' ? 'is-highlighted' : '',
                ]
                  .filter(Boolean)
                  .join(' ')
              }
              onClick={() => excTabs.updateBoundary({ speedHold: !boundary().speedHold })}
            >
              定速
            </button>

            <Show when={isZeroSpeed()}>
              <span
                id="condZeroSpeedNormBadge"
                class="cond-norm-badge"
                title="v0 = 0 km/h 时规范约束 ay0 = 0 且定速关闭"
              >
                v0=0 规范归零
              </span>
            </Show>

            <div class="seg-selector" style={{ 'margin-left': 'auto' }}>
              <button
                type="button"
                disabled={isImportedReadonly()}
                class={activeDomain() === 'distance_x' ? 'seg-btn active' : 'seg-btn'}
                onClick={() => excTabs.setDomain('distance_x')}
              >
                位置域(m)
              </button>
              <button
                type="button"
                disabled={isImportedReadonly()}
                class={activeDomain() === 'time_t' ? 'seg-btn active' : 'seg-btn'}
                onClick={() => excTabs.setDomain('time_t')}
              >
                时间域(s)
              </button>
            </div>
          </div>

          <div id="driverRegulatorBar" class="driver-regulator-bar" role="region" aria-label="试车手闭环调节模式">
            <span class="driver-reg-cap">试车手</span>
            <div id="driverModeGroup" class="driver-pill-group" role="group" aria-label="试车手模式三档切换">
              <For each={DRIVER_MODE_PILLS}>
                {(pill) => {
                  const active = () => driverMode() === pill.mode;
                  return (
                    <button
                      id={pill.id}
                      type="button"
                      data-driver-mode={pill.mode}
                      data-active={active() ? 'true' : 'false'}
                      aria-pressed={active()}
                      disabled={isImportedReadonly()}
                      title={
                        isImportedReadonly()
                          ? '文件回放只读模式已锁定，请先克隆或退出回放'
                          : pill.title
                      }
                      class={active() ? 'driver-pill active' : 'driver-pill'}
                      onClick={() => excTabs.setDriverMode?.(pill.mode)}
                    >
                      {pill.label}
                    </button>
                  );
                }}
              </For>
            </div>
            <span id="driverModeSummary" class="driver-reg-summary mono">
              {driverMode() === 'open_loop_hold'
                ? '开环直通 · 反馈增益 0'
                : driverMode() === 'f1_benchmark'
                  ? `τp ${DEFAULT_F1_BENCHMARK_DRIVER_PARAMS.previewTimeS.toFixed(2)}s · τact ${Math.round(DEFAULT_F1_BENCHMARK_DRIVER_PARAMS.actuatorLagS * 1000)}ms · δ̇ ${Math.round(DEFAULT_F1_BENCHMARK_DRIVER_PARAMS.maxSteerRateDegS)}°/s · τv ${DEFAULT_F1_BENCHMARK_DRIVER_PARAMS.speedTimeConstantS.toFixed(2)}s`
                  : `τp ${driverParams().previewTimeS.toFixed(2)}s · τact ${Math.round(driverParams().actuatorLagS * 1000)}ms · δ̇ ${Math.round(driverParams().maxSteerRateDegS)}°/s · τv ${driverParams().speedTimeConstantS.toFixed(2)}s · ζr ${driverParams().yawDampingRatio.toFixed(2)}`}
            </span>
          </div>

          <Show when={driverMode() === 'custom'}>
            <div id="driverCustomParamsPanel" class="driver-custom-panel" role="group" aria-label="自定义试车手物理量纲参数">
              <NumericScrubber
                id="scrubber-driver-previewTimeS"
                label="预瞄时间 τ_p"
                value={driverParams().previewTimeS}
                baseline={DEFAULT_F1_BENCHMARK_DRIVER_PARAMS.previewTimeS}
                min={DRIVER_REGULATOR_PARAM_RANGES.previewTimeS[0]}
                max={DRIVER_REGULATOR_PARAM_RANGES.previewTimeS[1]}
                step={0.05}
                decimals={2}
                unit="s"
                disabled={isImportedReadonly()}
                onChange={(v) => excTabs.patchDriverParams?.({ previewTimeS: v })}
              />
              <NumericScrubber
                id="scrubber-driver-actuatorLagS"
                label="反应滞后 τ_act"
                value={driverParams().actuatorLagS * 1000}
                baseline={DEFAULT_F1_BENCHMARK_DRIVER_PARAMS.actuatorLagS * 1000}
                min={DRIVER_REGULATOR_PARAM_RANGES.actuatorLagS[0] * 1000}
                max={DRIVER_REGULATOR_PARAM_RANGES.actuatorLagS[1] * 1000}
                step={5}
                decimals={0}
                unit="ms"
                disabled={isImportedReadonly()}
                onChange={(ms) => excTabs.patchDriverParams?.({ actuatorLagS: ms / 1000 })}
              />
              <NumericScrubber
                id="scrubber-driver-maxSteerRateDegS"
                label="最大手速 δ̇_max"
                value={driverParams().maxSteerRateDegS}
                baseline={DEFAULT_F1_BENCHMARK_DRIVER_PARAMS.maxSteerRateDegS}
                min={DRIVER_REGULATOR_PARAM_RANGES.maxSteerRateDegS[0]}
                max={DRIVER_REGULATOR_PARAM_RANGES.maxSteerRateDegS[1]}
                step={20}
                decimals={0}
                unit="°/s"
                disabled={isImportedReadonly()}
                onChange={(v) => excTabs.patchDriverParams?.({ maxSteerRateDegS: v })}
              />
              <NumericScrubber
                id="scrubber-driver-speedTimeConstantS"
                label="定速时间常数 τ_v"
                value={driverParams().speedTimeConstantS}
                baseline={DEFAULT_F1_BENCHMARK_DRIVER_PARAMS.speedTimeConstantS}
                min={DRIVER_REGULATOR_PARAM_RANGES.speedTimeConstantS[0]}
                max={DRIVER_REGULATOR_PARAM_RANGES.speedTimeConstantS[1]}
                step={0.05}
                decimals={2}
                unit="s"
                disabled={isImportedReadonly()}
                onChange={(v) => excTabs.patchDriverParams?.({ speedTimeConstantS: v })}
              />
              <NumericScrubber
                id="scrubber-driver-yawDampingRatio"
                label="横摆阻尼 ζ_r"
                value={driverParams().yawDampingRatio}
                baseline={DEFAULT_F1_BENCHMARK_DRIVER_PARAMS.yawDampingRatio}
                min={DRIVER_REGULATOR_PARAM_RANGES.yawDampingRatio[0]}
                max={DRIVER_REGULATOR_PARAM_RANGES.yawDampingRatio[1]}
                step={0.05}
                decimals={2}
                unit="-"
                disabled={isImportedReadonly()}
                onChange={(v) => excTabs.patchDriverParams?.({ yawDampingRatio: v })}
              />
            </div>
          </Show>

          <Show when={boundaryViolations().length > 0}>
            <div id="boundaryConflictStrip" tabIndex={-1} class="boundary-conflict-strip" role="note">
              <span class="mono">{boundaryViolations()[0]?.message ?? ''}</span>
              <div class="scrubber-conflict-siblings">
                <For each={boundaryConflictPaths()}>
                  {(path) => (
                    <button
                      type="button"
                      class="scrubber-jump-btn"
                      data-jump-path={path}
                      onClick={() => handleJumpToPath(path)}
                    >
                      ↗ {getParameterDisplayLabel(path)}
                    </button>
                  )}
                </For>
              </div>
            </div>
          </Show>

          <Show
            when={excTabs.activeTab()}
            fallback={
              <div class="bench-empty">
                <div class="bench-empty-title">
                  尚未启用激励维度 · 点击「＋」添加路面 / 附着 / 气动 / 车手曲线
                </div>
                <div class="bench-empty-sub">
                  轨迹总时长 T(u) 由准稳态驻留收敛自动判定，无需手动填写尾段时长。
                </div>
                <div class="bench-empty-chips">
                  <For each={EXCITATION_DIMENSION_IDS}>
                    {(dim) => (
                      <button
                        type="button"
                        class="act-btn"
                        disabled={isImportedReadonly()}
                        aria-disabled={isImportedReadonly() ? 'true' : undefined}
                        title={
                          isImportedReadonly()
                            ? '文件回放只读模式已锁定，请先克隆或退出回放'
                            : undefined
                        }
                        onClick={() => {
                          if (!isImportedReadonly()) excTabs.openDimension(dim);
                        }}
                      >
                        ＋ {EXC_DIM_META[dim].label}
                      </button>
                    )}
                  </For>
                </div>
              </div>
            }
          >
            {(dim) => <FanCurveEditor dimension={dim()} />}
          </Show>
        </div>
      </Show>
    </section>
  );
}
