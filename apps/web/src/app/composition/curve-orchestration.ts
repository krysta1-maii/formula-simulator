import { batch, createSignal, type Accessor } from 'solid-js';
import {
  createEmptyExcitationFunctions,
  hasActiveExcitation,
  type BoundaryConditionV1,
  type CurveSegmentV1,
  type DriverRegulatorModeV1,
  type DriverRegulatorParamsV1,
  type ExcitationDomain,
  type ExcitationFunctionsV1,
  type PiecewiseCurveV1,
  type WheelDispatchMode,
} from '@fs01/protocol';
import {
  EXCITATION_ENVELOPE_LIMITS,
  applyRoadOnlyModalHammerPulse,
  createDefaultExcitationCurve,
  createNeutralExcitationCurve,
  getExcitationTargetYRange,
  switchExcitationDomain,
  type PhysicsMachine,
} from '../../domain/machines';
import {
  addCurveKeyframe,
  applyWheelDispatch,
  cloneExcitationProgram,
  clonePiecewiseCurve,
  deleteCurveKeyframe,
  hydrateExcitationPreviewEstimate,
  invertPiecewiseCurve,
  moveCurveKeyframe,
  updateCurveSegment,
  type BenchLeftMode,
  type CurveEditLimits,
  type CurveTargetRef,
  type ExcitationDimensionId,
  type ExcitationPreviewEvaluator,
  type ExcitationProgramPreset,
  type ExcitationTabsController,
  type WorkstationSourceModeMachine,
} from '../../domain/workstation';

export function defaultCurveLimitsFor(target: CurveTargetRef, span: number): CurveEditLimits {
  const [minY, maxY] = getExcitationTargetYRange(target);
  return {
    minX: 0,
    maxX: Math.max(EXCITATION_ENVELOPE_LIMITS.minSpan, span),
    minY,
    maxY,
  };
}

export function getCurveFromExcitation(
  exc: ExcitationFunctionsV1 | null,
  target: CurveTargetRef,
): PiecewiseCurveV1 | null {
  if (!exc) return null;
  switch (target.dimension) {
    case 'road':
      return exc.road?.corners[target.corner] ?? null;
    case 'grip':
      return exc.grip?.corners[target.corner] ?? null;
    case 'aero':
      return exc.aero ? exc.aero[target.channel] : null;
    case 'driver':
      return exc.driver ? exc.driver[target.channel] : null;
  }
}

export function setCurveInExcitation(
  exc: ExcitationFunctionsV1,
  target: CurveTargetRef,
  curve: PiecewiseCurveV1 | null,
): ExcitationFunctionsV1 {
  const next = cloneExcitationProgram(exc);
  switch (target.dimension) {
    case 'road': {
      const dispatch = next.road?.dispatchMode ?? 'all';
      if (dispatch === 'independent') {
        const corners: [
          PiecewiseCurveV1 | null,
          PiecewiseCurveV1 | null,
          PiecewiseCurveV1 | null,
          PiecewiseCurveV1 | null,
        ] = next.road
          ? [
              next.road.corners[0] ? clonePiecewiseCurve(next.road.corners[0]) : null,
              next.road.corners[1] ? clonePiecewiseCurve(next.road.corners[1]) : null,
              next.road.corners[2] ? clonePiecewiseCurve(next.road.corners[2]) : null,
              next.road.corners[3] ? clonePiecewiseCurve(next.road.corners[3]) : null,
            ]
          : [null, null, null, null];
        corners[target.corner] = curve ? clonePiecewiseCurve(curve) : null;
        next.road = { dispatchMode: dispatch, corners };
      } else if (dispatch === 'antiPhase' && curve !== null && (target.corner === 1 || target.corner === 3)) {
        const leftCurve = invertPiecewiseCurve(curve, 0, EXCITATION_ENVELOPE_LIMITS.roadMm);
        next.road = {
          dispatchMode: dispatch,
          corners: [
            clonePiecewiseCurve(leftCurve),
            clonePiecewiseCurve(curve),
            clonePiecewiseCurve(leftCurve),
            clonePiecewiseCurve(curve),
          ],
        };
      } else {
        next.road = {
          dispatchMode: dispatch,
          corners: applyWheelDispatch(curve, dispatch, 0, EXCITATION_ENVELOPE_LIMITS.roadMm),
        };
      }
      break;
    }
    case 'grip': {
      const dispatch = next.grip?.dispatchMode ?? 'all';
      if (dispatch === 'independent') {
        const corners: [
          PiecewiseCurveV1 | null,
          PiecewiseCurveV1 | null,
          PiecewiseCurveV1 | null,
          PiecewiseCurveV1 | null,
        ] = next.grip
          ? [
              next.grip.corners[0] ? clonePiecewiseCurve(next.grip.corners[0]) : null,
              next.grip.corners[1] ? clonePiecewiseCurve(next.grip.corners[1]) : null,
              next.grip.corners[2] ? clonePiecewiseCurve(next.grip.corners[2]) : null,
              next.grip.corners[3] ? clonePiecewiseCurve(next.grip.corners[3]) : null,
            ]
          : [null, null, null, null];
        corners[target.corner] = curve ? clonePiecewiseCurve(curve) : null;
        next.grip = { dispatchMode: dispatch, corners };
      } else if (dispatch === 'antiPhase' && curve !== null && (target.corner === 1 || target.corner === 3)) {
        const leftCurve = invertPiecewiseCurve(curve, 1.0, EXCITATION_ENVELOPE_LIMITS.gripScale);
        next.grip = {
          dispatchMode: dispatch,
          corners: [
            clonePiecewiseCurve(leftCurve),
            clonePiecewiseCurve(curve),
            clonePiecewiseCurve(leftCurve),
            clonePiecewiseCurve(curve),
          ],
        };
      } else {
        next.grip = {
          dispatchMode: dispatch,
          corners: applyWheelDispatch(curve, dispatch, 1.0, EXCITATION_ENVELOPE_LIMITS.gripScale),
        };
      }
      break;
    }
    case 'aero': {
      const cur = next.aero ?? { clScale: null, copDeltaPct: null };
      next.aero = {
        clScale: target.channel === 'clScale'
          ? (curve ? clonePiecewiseCurve(curve) : null)
          : (cur.clScale ? clonePiecewiseCurve(cur.clScale) : null),
        copDeltaPct: target.channel === 'copDeltaPct'
          ? (curve ? clonePiecewiseCurve(curve) : null)
          : (cur.copDeltaPct ? clonePiecewiseCurve(cur.copDeltaPct) : null),
      };
      break;
    }
    case 'driver': {
      const cur = next.driver ?? { steerDeg: null, throttle: null, brake: null };
      next.driver = {
        steerDeg: target.channel === 'steerDeg'
          ? (curve ? clonePiecewiseCurve(curve) : null)
          : (cur.steerDeg ? clonePiecewiseCurve(cur.steerDeg) : null),
        throttle: target.channel === 'throttle'
          ? (curve ? clonePiecewiseCurve(curve) : null)
          : (cur.throttle ? clonePiecewiseCurve(cur.throttle) : null),
        brake: target.channel === 'brake'
          ? (curve ? clonePiecewiseCurve(curve) : null)
          : (cur.brake ? clonePiecewiseCurve(cur.brake) : null),
      };
      break;
    }
  }
  return next;
}

export interface ExcitationPresetPort {
  readonly presets: Accessor<readonly ExcitationProgramPreset[]>;
  applyPreset(presetId: string): void;
  savePreset(
    name: string,
    opts?: { readonly id?: string; readonly description?: string },
  ): ReturnType<ExcitationTabsController['savePreset']>;
  deletePreset(presetId: string): ReturnType<ExcitationTabsController['deletePreset']>;
  exportPresetJson(presetId?: string): string;
  importPresetJson(rawJson: string): ReturnType<ExcitationTabsController['importPresetJson']>;
}

export interface ExcitationTabsControllerDeps {
  readonly physicsMachine: PhysicsMachine;
  readonly sourceModeMachine: WorkstationSourceModeMachine;
  readonly initialActiveTab: ExcitationDimensionId | null;
  readonly presetPort: ExcitationPresetPort;
  readonly evaluatePreview?: ExcitationPreviewEvaluator | null;
  readonly setLeftBenchMode: (mode: BenchLeftMode) => void;
  readonly persistUiState: () => void;
}

export function createExcitationTabsController(
  deps: ExcitationTabsControllerDeps,
): ExcitationTabsController {
  const { physicsMachine, sourceModeMachine, presetPort, setLeftBenchMode, persistUiState } = deps;
  const [openExcitationTabs, setOpenExcitationTabs] = createSignal<readonly ExcitationDimensionId[]>(
    deps.initialActiveTab ? [deps.initialActiveTab] : [],
  );
  const [activeExcitationTab, setActiveExcitationTab] = createSignal<ExcitationDimensionId | null>(
    deps.initialActiveTab,
  );

  const ensureEditableExcitation = (): ExcitationFunctionsV1 => {
    const existing = physicsMachine.excitation();
    return existing ? cloneExcitationProgram(existing) : createEmptyExcitationFunctions('time_t', 2.5);
  };

  return {
    boundary: physicsMachine.boundary,
    excitation: physicsMachine.excitation,
    driver: physicsMachine.driver,
    openTabs: openExcitationTabs,
    activeTab: activeExcitationTab,
    preview: () => {
      const exc = physicsMachine.excitation();
      if (!exc || !hasActiveExcitation(exc)) return null;
      const evaluator = deps.evaluatePreview;
      if (!evaluator) return null;
      const raw = evaluator({
        vehicle: physicsMachine.vehicle(),
        setup: physicsMachine.setup(),
        boundary: physicsMachine.boundary(),
        excitation: exc,
        driver: physicsMachine.driver(),
      });
      return raw ? hydrateExcitationPreviewEstimate(raw) : null;
    },
    presets: presetPort.presets,
    alignedPresetId: physicsMachine.alignedExcitationPresetId,
    isExcitationActive: () => hasActiveExcitation(physicsMachine.excitation()),

    updateBoundary(patch: Partial<BoundaryConditionV1>): void {
      physicsMachine.patchBoundary(patch);
    },

    setDriverMode(mode: DriverRegulatorModeV1): void {
      if (!sourceModeMachine.permissions().canEditSetup) return;
      physicsMachine.setDriverMode(mode);
    },

    patchDriverParams(patch: Partial<DriverRegulatorParamsV1>): void {
      if (!sourceModeMachine.permissions().canEditSetup) return;
      physicsMachine.patchDriverParams(patch);
    },

    setDomain(domain: ExcitationDomain): void {
      if (!sourceModeMachine.permissions().canEditSetup) return;
      const existing = physicsMachine.excitation();
      if (!existing) {
        if (domain === 'time_t') return;
        physicsMachine.patchExcitation(createEmptyExcitationFunctions('distance_x', 100));
        return;
      }
      if (existing.domain === domain) return;
      physicsMachine.patchExcitation(
        switchExcitationDomain(existing, domain, physicsMachine.boundary().speedKph),
      );
    },

    setSpan(span: number): void {
      if (!sourceModeMachine.permissions().canEditSetup) return;
      const cur = ensureEditableExcitation();
      const maxSpan = cur.domain === 'distance_x'
        ? EXCITATION_ENVELOPE_LIMITS.maxDistanceSpanM
        : EXCITATION_ENVELOPE_LIMITS.maxTimeSpanS;
      cur.span = Math.max(EXCITATION_ENVELOPE_LIMITS.minSpan, Math.min(maxSpan, span));
      physicsMachine.patchExcitation(cur);
    },

    openDimension(dimension: ExcitationDimensionId): void {
      if (sourceModeMachine.permissions().canEditSetup) {
        const cur = ensureEditableExcitation();
        if (dimension === 'road' && !cur.road) {
          const c = createDefaultExcitationCurve({ dimension: 'road', corner: 0 }, cur.span);
          cur.road = { dispatchMode: 'all', corners: [c, clonePiecewiseCurve(c), clonePiecewiseCurve(c), clonePiecewiseCurve(c)] };
          physicsMachine.patchExcitation(cur);
        } else if (dimension === 'grip' && !cur.grip) {
          const c = createDefaultExcitationCurve({ dimension: 'grip', corner: 0 }, cur.span);
          cur.grip = { dispatchMode: 'all', corners: [c, clonePiecewiseCurve(c), clonePiecewiseCurve(c), clonePiecewiseCurve(c)] };
          physicsMachine.patchExcitation(cur);
        } else if (dimension === 'aero' && !cur.aero) {
          cur.aero = {
            clScale: createDefaultExcitationCurve({ dimension: 'aero', channel: 'clScale' }, cur.span),
            copDeltaPct: null,
          };
          physicsMachine.patchExcitation(cur);
        } else if (dimension === 'driver' && !cur.driver) {
          cur.driver = {
            steerDeg: createDefaultExcitationCurve({ dimension: 'driver', channel: 'steerDeg' }, cur.span),
            throttle: null,
            brake: null,
          };
          physicsMachine.patchExcitation(cur);
        }
      }
      batch(() => {
        setOpenExcitationTabs((prev) => (prev.includes(dimension) ? prev : [...prev, dimension]));
        setActiveExcitationTab(dimension);
        setLeftBenchMode('excitation');
      });
      persistUiState();
    },

    activateDimension(dimension: ExcitationDimensionId | null): void {
      if (dimension !== null && !openExcitationTabs().includes(dimension)) {
        setOpenExcitationTabs((prev) => [...prev, dimension]);
      }
      setActiveExcitationTab(dimension);
      persistUiState();
    },

    closeDimension(dimension: ExcitationDimensionId): void {
      if (sourceModeMachine.permissions().canEditSetup) {
        const cur = physicsMachine.excitation();
        if (cur) {
          const next = cloneExcitationProgram(cur);
          next[dimension] = null;
          physicsMachine.patchExcitation(hasActiveExcitation(next) ? next : null);
        }
      }
      const nextTabs = openExcitationTabs().filter((d) => d !== dimension);
      batch(() => {
        setOpenExcitationTabs(nextTabs);
        if (activeExcitationTab() === dimension) {
          setActiveExcitationTab(nextTabs[nextTabs.length - 1] ?? null);
        }
      });
      persistUiState();
    },

    setRoadDispatchMode(mode: WheelDispatchMode): void {
      if (!sourceModeMachine.permissions().canEditSetup) return;
      const cur = ensureEditableExcitation();
      const existingCorners = cur.road?.corners ?? [null, null, null, null];
      const baseCurve = existingCorners[0] ?? existingCorners.find((c) => c !== null) ?? null;
      cur.road = {
        dispatchMode: mode,
        corners:
          mode === 'independent'
            ? [
                existingCorners[0] ? clonePiecewiseCurve(existingCorners[0]) : null,
                existingCorners[1] ? clonePiecewiseCurve(existingCorners[1]) : null,
                existingCorners[2] ? clonePiecewiseCurve(existingCorners[2]) : null,
                existingCorners[3] ? clonePiecewiseCurve(existingCorners[3]) : null,
              ]
            : applyWheelDispatch(baseCurve, mode, 0, EXCITATION_ENVELOPE_LIMITS.roadMm),
      };
      physicsMachine.patchExcitation(cur);
    },

    setGripDispatchMode(mode: WheelDispatchMode): void {
      if (!sourceModeMachine.permissions().canEditSetup) return;
      const cur = ensureEditableExcitation();
      const existingCorners = cur.grip?.corners ?? [null, null, null, null];
      const baseCurve = existingCorners[0] ?? existingCorners.find((c) => c !== null) ?? null;
      cur.grip = {
        dispatchMode: mode,
        corners:
          mode === 'independent'
            ? [
                existingCorners[0] ? clonePiecewiseCurve(existingCorners[0]) : null,
                existingCorners[1] ? clonePiecewiseCurve(existingCorners[1]) : null,
                existingCorners[2] ? clonePiecewiseCurve(existingCorners[2]) : null,
                existingCorners[3] ? clonePiecewiseCurve(existingCorners[3]) : null,
              ]
            : applyWheelDispatch(baseCurve, mode, 1.0, EXCITATION_ENVELOPE_LIMITS.gripScale),
      };
      physicsMachine.patchExcitation(cur);
    },

    getCurve(target: CurveTargetRef): PiecewiseCurveV1 | null {
      return getCurveFromExcitation(physicsMachine.excitation(), target);
    },

    setCurve(target: CurveTargetRef, curve: PiecewiseCurveV1 | null): void {
      if (!sourceModeMachine.permissions().canEditSetup) return;
      const next = setCurveInExcitation(ensureEditableExcitation(), target, curve);
      physicsMachine.patchExcitation(hasActiveExcitation(next) ? next : null);
    },

    addKeyframe(target: CurveTargetRef, x: number, y: number): void {
      if (!sourceModeMachine.permissions().canEditSetup) return;
      const base = ensureEditableExcitation();
      const existing = getCurveFromExcitation(base, target) ?? createNeutralExcitationCurve(target, base.span);
      const updated = addCurveKeyframe(existing, x, y, defaultCurveLimitsFor(target, base.span));
      physicsMachine.patchExcitation(setCurveInExcitation(base, target, updated));
    },

    moveKeyframe(target: CurveTargetRef, index: number, x: number, y: number): void {
      if (!sourceModeMachine.permissions().canEditSetup) return;
      const base = ensureEditableExcitation();
      const existing = getCurveFromExcitation(base, target);
      if (!existing) return;
      const updated = moveCurveKeyframe(existing, index, x, y, defaultCurveLimitsFor(target, base.span));
      physicsMachine.patchExcitation(setCurveInExcitation(base, target, updated));
    },

    deleteKeyframe(target: CurveTargetRef, index: number): void {
      if (!sourceModeMachine.permissions().canEditSetup) return;
      const base = ensureEditableExcitation();
      const existing = getCurveFromExcitation(base, target);
      if (!existing) return;
      const updated = deleteCurveKeyframe(existing, index);
      physicsMachine.patchExcitation(setCurveInExcitation(base, target, updated));
    },

    setSegment(target: CurveTargetRef, segmentIndex: number, patch: Partial<CurveSegmentV1>): void {
      if (!sourceModeMachine.permissions().canEditSetup) return;
      const base = ensureEditableExcitation();
      const existing = getCurveFromExcitation(base, target);
      if (!existing) return;
      const updated = updateCurveSegment(existing, segmentIndex, patch);
      physicsMachine.patchExcitation(setCurveInExcitation(base, target, updated));
    },

    applyModalHammerPulse(axis: 'heave' | 'roll' | 'pitch' = 'heave', amplitudeMm = 20): void {
      if (!sourceModeMachine.permissions().canEditSetup) return;
      const next = applyRoadOnlyModalHammerPulse(physicsMachine.excitation(), axis, amplitudeMm);
      physicsMachine.patchExcitation(next, { resetCursor: true, autoPlay: true });
    },

    clearExcitation(): void {
      if (!sourceModeMachine.permissions().canEditSetup) return;
      physicsMachine.patchExcitation(null, { resetCursor: true });
      batch(() => {
        setOpenExcitationTabs([]);
        setActiveExcitationTab(null);
      });
      persistUiState();
    },

    applyPreset: (presetId) => presetPort.applyPreset(presetId),
    savePreset: (name, opts) => presetPort.savePreset(name, opts),
    deletePreset: (presetId) => presetPort.deletePreset(presetId),
    exportPresetJson: (presetId) => presetPort.exportPresetJson(presetId),
    importPresetJson: (rawJson) => presetPort.importPresetJson(rawJson),
  };
}
