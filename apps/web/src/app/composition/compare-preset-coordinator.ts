import { batch, createSignal, type Accessor } from 'solid-js';
import {
  SUBSYSTEM_METADATA_LIST,
  createEmptyExcitationFunctions,
  type EpisodeBundleV2,
  type EpisodeTrackSpec,
  type SetupV1,
  type SubsystemId,
  type VehicleSpecV1,
} from '@fs01/protocol';
import { PRESET_OVERLAY_PALETTE } from '@fs01/oscilloscope';
import type { PhysicsMachine, VehicleNumericKey } from '../../domain/machines';
import { exportSetupSheetJson, type StorageLike } from '../../domain/persistence/storage';
import {
  cloneExcitationProgram,
  computeVehicleKeySummary,
  createSketchPlateFallbackState,
  deleteExcitationPreset,
  deleteVehiclePreset,
  diffModifiedSubsystems,
  diffSubsystemFields,
  exportExcitationPresetJson,
  exportVehiclePresetJson,
  getSketchPlate,
  importExcitationPresetJson,
  importVehiclePresetJson,
  markSketchPlateVideoError,
  resetSubsystemToBaseline,
  resolveTrackDepartureDiagnosis,
  saveExcitationPreset,
  saveVehiclePreset,
  type BenchLeftMode,
  type ExcitationProgramPreset,
  type ExcitationTabsController,
  type PresetComparisonTrack,
  type SetupTabsController,
  type SketchPlateDescriptor,
  type SketchPlatePlaybackState,
  type VehicleTuningPreset,
} from '../../domain/workstation';

export interface ComparePresetCoordinatorDeps {
  readonly storage: StorageLike | null;
  readonly initialVehiclePresets: readonly VehicleTuningPreset[];
  readonly initialExcitationPresets: readonly ExcitationProgramPreset[];
  readonly initialActiveSetupTab: SubsystemId | null;
  readonly sketchPlateOverrides?: Readonly<
    Partial<Record<SubsystemId, { readonly videoSrc?: string; readonly mode?: 'placeholder' | 'video-loop' }>>
  >;
  readonly physicsMachine: PhysicsMachine;
  readonly canEditSetup: () => boolean;
  readonly canManageCompare: () => boolean;
  readonly hasPinnedBaseline: () => boolean;
  readonly disableDeltaModeIfEnabled: () => void;
  readonly setLeftBenchMode: (mode: BenchLeftMode) => void;
  readonly persistUiState: () => void;
}

export interface ComparePresetCoordinator {
  readonly vehiclePresets: Accessor<readonly VehicleTuningPreset[]>;
  readonly excitationPresets: Accessor<readonly ExcitationProgramPreset[]>;
  readonly comparePresetIds: Accessor<readonly string[]>;
  readonly compareResults: Accessor<readonly PresetComparisonTrack[]>;
  readonly compareBusy: Accessor<boolean>;
  readonly compareError: Accessor<string | null>;
  readonly setupTabsController: SetupTabsController;
  readonly excitationPresetPort: {
    readonly presets: Accessor<readonly ExcitationProgramPreset[]>;
    applyPreset(presetId: string): void;
    savePreset(
      name: string,
      opts?: { readonly id?: string; readonly description?: string },
    ): ReturnType<ExcitationTabsController['savePreset']>;
    deletePreset(presetId: string): ReturnType<ExcitationTabsController['deletePreset']>;
    exportPresetJson(presetId?: string): string;
    importPresetJson(rawJson: string): ReturnType<ExcitationTabsController['importPresetJson']>;
  };
  syncCompareTracksToPhysics(presetIds: readonly string[], allowWhenSuspended?: boolean): void;
  toggleComparePreset(presetId: string): void;
  setComparePresetIds(presetIds: readonly string[]): void;
  clearPresetCompare(): void;
  handleEpisodeReadyTracks(bundle: EpisodeBundleV2, hasPinnedBaseline: boolean): void;
  handleEpisodeCancelled(): void;
  cancelPendingCompare(clearResults: boolean): void;
  clearCompareResults(): void;
}

export function createComparePresetCoordinator(
  deps: ComparePresetCoordinatorDeps,
): ComparePresetCoordinator {
  const {
    storage,
    physicsMachine,
    canEditSetup,
    canManageCompare,
    hasPinnedBaseline,
    disableDeltaModeIfEnabled,
    setLeftBenchMode,
    persistUiState,
  } = deps;

  const [vehiclePresets, setVehiclePresets] = createSignal<readonly VehicleTuningPreset[]>(
    deps.initialVehiclePresets,
  );
  const [excitationPresets, setExcitationPresets] = createSignal<readonly ExcitationProgramPreset[]>(
    deps.initialExcitationPresets,
  );
  const [openSetupTabs, setOpenSetupTabs] = createSignal<readonly SubsystemId[]>(
    deps.initialActiveSetupTab ? [deps.initialActiveSetupTab] : [],
  );
  const [activeSetupTab, setActiveSetupTab] = createSignal<SubsystemId | null>(
    deps.initialActiveSetupTab,
  );
  const [comparePresetIds, setComparePresetIdsSignal] = createSignal<readonly string[]>([]);
  const [compareResults, setCompareResults] = createSignal<readonly PresetComparisonTrack[]>([]);
  const [compareBusy, setCompareBusy] = createSignal(false);
  const [compareError, setCompareError] = createSignal<string | null>(null);

  let compareSyncGen = 0;

  const baselineVehicle = (): VehicleSpecV1 => deps.initialVehiclePresets[0]!.vehicle;
  const baselineSetup = (): SetupV1 => deps.initialVehiclePresets[0]!.setup;

  const resolveSketchPlateDescriptor = (subsystemId: SubsystemId): SketchPlateDescriptor => {
    const base = getSketchPlate(subsystemId);
    const override = deps.sketchPlateOverrides?.[subsystemId];
    if (!override) return base;
    const videoSrc = override.videoSrc ?? base.videoSrc;
    const mode = override.mode ?? (videoSrc ? 'video-loop' : base.mode);
    return {
      ...base,
      mode,
      ...(videoSrc ? { videoSrc } : {}),
    };
  };

  const sketchStates = new Map<SubsystemId, SketchPlatePlaybackState>();
  const [sketchVersion, setSketchVersion] = createSignal(0);

  const getOrCreateSketchState = (subsystemId: SubsystemId): SketchPlatePlaybackState => {
    let state = sketchStates.get(subsystemId);
    if (!state) {
      state = createSketchPlateFallbackState(resolveSketchPlateDescriptor(subsystemId));
      sketchStates.set(subsystemId, state);
    }
    return state;
  };

  const syncCompareTracksToPhysics = (
    presetIds: readonly string[],
    allowWhenSuspended = false,
  ): void => {
    if (physicsMachine.sourceKind() === 'imported-file') return;
    if (!allowWhenSuspended && !canManageCompare()) return;
    const gen = ++compareSyncGen;
    const unique = [...new Set(presetIds)].slice(0, 4);
    setComparePresetIdsSignal(unique);
    const catalog = vehiclePresets();
    const extraTracks: EpisodeTrackSpec[] = [];
    for (const id of unique) {
      const preset = catalog.find((p) => p.id === id);
      if (!preset) continue;
      extraTracks.push({
        id: preset.id,
        label: preset.name,
        vehicle: preset.vehicle,
        setup: preset.setup,
      });
    }
    if (extraTracks.length < 2) {
      setCompareResults([]);
      setCompareError(null);
      setCompareBusy(false);
      if (!hasPinnedBaseline()) {
        disableDeltaModeIfEnabled();
      }
      physicsMachine.setCompareTracks(extraTracks);
      return;
    }
    setCompareBusy(true);
    setCompareError(null);
    let res: ReturnType<typeof physicsMachine.setCompareTracks>;
    try {
      res = physicsMachine.setCompareTracks(extraTracks);
    } catch (error) {
      if (gen === compareSyncGen) {
        const message = error instanceof Error ? error.message : String(error);
        setCompareError(message);
        setCompareBusy(false);
      }
      return;
    }
    if (!res.feasible) {
      if (gen === compareSyncGen) {
        setCompareError(res.report.violations[0]?.message ?? '预设对比工况不可行');
        setCompareBusy(false);
      }
      return;
    }
    if (res.solvePromise) {
      void res.solvePromise
        .then((solvedBundle) => {
          if (gen !== compareSyncGen) return;
          if (!solvedBundle && physicsMachine.status() === 'error') {
            setCompareError(physicsMachine.failureReason() ?? '预设对比求解失败');
          } else if (solvedBundle) {
            setCompareError(null);
          }
        })
        .catch((error: unknown) => {
          if (gen !== compareSyncGen) return;
          const message = error instanceof Error ? error.message : String(error);
          setCompareError(message);
        })
        .finally(() => {
          if (gen === compareSyncGen) {
            setCompareBusy(false);
          }
        });
    } else if (gen === compareSyncGen) {
      setCompareBusy(false);
    }
  };

  const setupTabsController: SetupTabsController = {
    vehicle: physicsMachine.vehicle,
    setup: physicsMachine.setup,
    baselineVehicle,
    baselineSetup,
    openTabs: openSetupTabs,
    activeTab: activeSetupTab,
    modifiedSubsystems: () =>
      diffModifiedSubsystems(
        { vehicle: physicsMachine.vehicle(), setup: physicsMachine.setup() },
        { vehicle: baselineVehicle(), setup: baselineSetup() },
      ),
    availableSubsystems: SUBSYSTEM_METADATA_LIST,
    activeSketchPlate: () => {
      const id = activeSetupTab();
      return id ? resolveSketchPlateDescriptor(id) : null;
    },
    activeSketchState: () => {
      sketchVersion();
      const id = activeSetupTab();
      return id ? getOrCreateSketchState(id) : null;
    },
    vehicleSummary: () =>
      computeVehicleKeySummary(
        { vehicle: physicsMachine.vehicle(), setup: physicsMachine.setup() },
        physicsMachine.staticFeatures(),
        { vehicle: baselineVehicle(), setup: baselineSetup() },
      ),
    presets: vehiclePresets,
    alignedPresetId: physicsMachine.alignedSetupPresetId,

    openTab(subsystemId: SubsystemId): void {
      batch(() => {
        setOpenSetupTabs((prev) => (prev.includes(subsystemId) ? prev : [...prev, subsystemId]));
        setActiveSetupTab(subsystemId);
        setLeftBenchMode('setup');
      });
      persistUiState();
    },

    activateTab(subsystemId: SubsystemId | null): void {
      if (subsystemId !== null && !openSetupTabs().includes(subsystemId)) {
        setOpenSetupTabs((prev) => [...prev, subsystemId]);
      }
      setActiveSetupTab(subsystemId);
      persistUiState();
    },

    closeTab(subsystemId: SubsystemId): void {
      const next = openSetupTabs().filter((id) => id !== subsystemId);
      batch(() => {
        setOpenSetupTabs(next);
        if (activeSetupTab() === subsystemId) {
          setActiveSetupTab(next[next.length - 1] ?? null);
        }
      });
      if (canEditSetup()) {
        const nextSlice = resetSubsystemToBaseline(
          subsystemId,
          { vehicle: physicsMachine.vehicle(), setup: physicsMachine.setup() },
          { vehicle: baselineVehicle(), setup: baselineSetup() },
        );
        physicsMachine.applyPreset({ vehicle: nextSlice.vehicle, setup: nextSlice.setup });
      }
      persistUiState();
    },

    updateVehicleField<K extends VehicleNumericKey>(key: K, value: VehicleSpecV1[K]): void {
      physicsMachine.patchVehicle({ [key]: value } as Partial<Pick<VehicleSpecV1, VehicleNumericKey>>);
    },

    updateSetupField<K extends keyof SetupV1>(key: K, value: SetupV1[K]): void {
      physicsMachine.patchSetup({ [key]: value } as Partial<SetupV1>);
    },

    patchSubsystem(
      _subsystemId: SubsystemId,
      patch: {
        readonly vehicle?: Partial<Pick<VehicleSpecV1, VehicleNumericKey>>;
        readonly setup?: Partial<SetupV1>;
      },
    ): void {
      if (patch.vehicle) physicsMachine.patchVehicle(patch.vehicle);
      if (patch.setup) physicsMachine.patchSetup(patch.setup);
    },

    resetSubsystem(subsystemId: SubsystemId): void {
      const nextSlice = resetSubsystemToBaseline(
        subsystemId,
        { vehicle: physicsMachine.vehicle(), setup: physicsMachine.setup() },
        { vehicle: baselineVehicle(), setup: baselineSetup() },
      );
      physicsMachine.applyPreset({ vehicle: nextSlice.vehicle, setup: nextSlice.setup });
    },

    resetAllToBaseline(): void {
      physicsMachine.applyPreset({ vehicle: baselineVehicle(), setup: baselineSetup() });
    },

    getSketchPlate(subsystemId: SubsystemId): SketchPlateDescriptor {
      return resolveSketchPlateDescriptor(subsystemId);
    },

    getSketchState(subsystemId: SubsystemId): SketchPlatePlaybackState {
      sketchVersion();
      return getOrCreateSketchState(subsystemId);
    },

    reportSketchVideoError(subsystemId: SubsystemId, reason?: string): void {
      const current = getOrCreateSketchState(subsystemId);
      sketchStates.set(subsystemId, markSketchPlateVideoError(current, reason));
      setSketchVersion((v) => v + 1);
    },

    getSubsystemDiffs(subsystemId: SubsystemId) {
      return diffSubsystemFields(
        subsystemId,
        { vehicle: physicsMachine.vehicle(), setup: physicsMachine.setup() },
        { vehicle: baselineVehicle(), setup: baselineSetup() },
      );
    },

    applyPreset(presetId: string): void {
      const preset = vehiclePresets().find((p) => p.id === presetId);
      if (!preset) return;
      physicsMachine.applyPreset({ vehicle: preset.vehicle, setup: preset.setup });
    },

    savePreset(name: string, opts?: { readonly id?: string; readonly description?: string }) {
      const saved = saveVehiclePreset(
        vehiclePresets(),
        {
          name,
          ...(opts?.id ? { id: opts.id } : {}),
          ...(opts?.description ? { description: opts.description } : {}),
          vehicle: physicsMachine.vehicle(),
          setup: physicsMachine.setup(),
        },
        storage,
      );
      setVehiclePresets(saved.presets);
      physicsMachine.setPresetCatalogs({ setupPresets: saved.presets });
      return saved.result;
    },

    deletePreset(presetId: string) {
      const removed = deleteVehiclePreset(vehiclePresets(), presetId, storage);
      setVehiclePresets(removed.presets);
      physicsMachine.setPresetCatalogs({ setupPresets: removed.presets });
      if (removed.result.deleted && comparePresetIds().includes(presetId)) {
        syncCompareTracksToPhysics(
          comparePresetIds().filter((id) => id !== presetId),
          true,
        );
      }
      return removed.result;
    },

    exportPresetJson(presetId?: string): string {
      const preset = presetId
        ? vehiclePresets().find((p) => p.id === presetId)
        : undefined;
      if (preset) return exportVehiclePresetJson(preset);
      return exportSetupSheetJson(physicsMachine.input());
    },

    importPresetJson(rawJson: string) {
      const imported = importVehiclePresetJson(vehiclePresets(), rawJson, storage);
      setVehiclePresets(imported.presets);
      physicsMachine.setPresetCatalogs({ setupPresets: imported.presets });
      return imported.result;
    },
  };

  const excitationPresetPort: ComparePresetCoordinator['excitationPresetPort'] = {
    presets: excitationPresets,

    applyPreset(presetId: string): void {
      const preset = excitationPresets().find((p) => p.id === presetId);
      if (!preset) return;
      physicsMachine.applyPreset(
        { boundary: preset.boundary, excitation: preset.excitation },
        { resetCursor: true, autoPlay: true },
      );
    },

    savePreset(name: string, opts?: { readonly id?: string; readonly description?: string }) {
      const existing = physicsMachine.excitation();
      const exc = existing ? cloneExcitationProgram(existing) : createEmptyExcitationFunctions('time_t', 2.5);
      const saved = saveExcitationPreset(
        excitationPresets(),
        {
          name,
          ...(opts?.id ? { id: opts.id } : {}),
          ...(opts?.description ? { description: opts.description } : {}),
          boundary: physicsMachine.boundary(),
          excitation: exc,
        },
        storage,
      );
      setExcitationPresets(saved.presets);
      physicsMachine.setPresetCatalogs({ excitationPresets: saved.presets });
      return saved.result;
    },

    deletePreset(presetId: string) {
      const removed = deleteExcitationPreset(excitationPresets(), presetId, storage);
      setExcitationPresets(removed.presets);
      physicsMachine.setPresetCatalogs({ excitationPresets: removed.presets });
      return removed.result;
    },

    exportPresetJson(presetId?: string): string {
      const preset = presetId
        ? excitationPresets().find((p) => p.id === presetId)
        : excitationPresets()[0];
      if (!preset) {
        return JSON.stringify({ boundary: physicsMachine.boundary(), excitation: physicsMachine.excitation() });
      }
      return exportExcitationPresetJson(preset);
    },

    importPresetJson(rawJson: string) {
      const imported = importExcitationPresetJson(excitationPresets(), rawJson, storage);
      setExcitationPresets(imported.presets);
      physicsMachine.setPresetCatalogs({ excitationPresets: imported.presets });
      return imported.result;
    },
  };

  return {
    vehiclePresets,
    excitationPresets,
    comparePresetIds,
    compareResults,
    compareBusy,
    compareError,
    setupTabsController,
    excitationPresetPort,
    syncCompareTracksToPhysics,

    toggleComparePreset(presetId: string): void {
      const cur = comparePresetIds();
      const next = cur.includes(presetId)
        ? cur.filter((id) => id !== presetId)
        : [...cur, presetId].slice(0, 4);
      syncCompareTracksToPhysics(next);
    },

    setComparePresetIds(presetIds: readonly string[]): void {
      syncCompareTracksToPhysics(presetIds);
    },

    clearPresetCompare(): void {
      syncCompareTracksToPhysics([], physicsMachine.isCompareActive());
    },

    handleEpisodeReadyTracks(bundle: EpisodeBundleV2, pinnedBaseline: boolean): void {
      if (bundle.tracks.length > 1) {
        setCompareResults(
          bundle.tracks.map((tr, idx) => ({
            presetId: tr.id,
            label: tr.label,
            color: PRESET_OVERLAY_PALETTE[idx % PRESET_OVERLAY_PALETTE.length]!.color,
            lineStyle: idx === 0 ? 'solid' : idx === 1 ? 'dashed' : 'dotted',
            sampleCount: tr.sampleCount,
            durationS: tr.totalDurationS,
            settlingTimeS: tr.settlingTimeS,
            summary: tr.summary,
            departure: resolveTrackDepartureDiagnosis({
              status: physicsMachine.status(),
              focusedTrack: tr,
              sampleHz: bundle.sampleHz,
            }),
          })),
        );
      } else {
        setCompareResults([]);
        if (!pinnedBaseline) {
          disableDeltaModeIfEnabled();
        }
      }
    },

    handleEpisodeCancelled(): void {
      if (comparePresetIds().length >= 2 && physicsMachine.compareTrackCount() === 0) {
        compareSyncGen += 1;
        setComparePresetIdsSignal([]);
        setCompareResults([]);
        setCompareBusy(false);
        setCompareError(null);
      }
    },

    cancelPendingCompare(clearResults: boolean): void {
      compareSyncGen += 1;
      setComparePresetIdsSignal([]);
      if (clearResults) {
        setCompareResults([]);
      }
      setCompareBusy(false);
      setCompareError(null);
    },

    clearCompareResults(): void {
      setCompareResults([]);
    },
  };
}
