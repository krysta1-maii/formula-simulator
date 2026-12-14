import type { Accessor } from 'solid-js';
import type {
  BoundaryConditionV1,
  BuiltinGraphicsPresetTier,
  CameraAnchorAlignmentState,
  CameraAnchorId,
  CameraPoseSnapshotV1,
  CameraPoseV1,
  CameraProjectionMode,
  CurveSegmentV1,
  DepartureDiagnosisV1,
  DisplayPreferencesV1,
  DriverRegulatorModeV1,
  DriverRegulatorParamsV1,
  DriverSpecV1,
  EpisodeBundleV2,
  EpisodeMode,
  EpisodeSourceKind,
  EpisodeStatus,
  EpisodeTrackDataV2,
  ExcitationDomain,
  ExcitationFunctionsV1,
  FeasibilityReportV1,
  GraphicsSettingsV1,
  LoadUnit,
  ManeuverSummaryV1,
  ParameterFeasibilitySliceV1,
  PhysicsInputV1,
  PiecewiseCurveV1,
  PlaybackMode,
  PlaybackRate,
  PlaybackStateV1,
  RenderBackend,
  ReplayCompression,
  ReplayExportFormat,
  ReplayExportResult,
  SceneOverlaysV1,
  SelfTestReport,
  SetupV1,
  SimTimeSec,
  SolvedEpisodeSnapshot,
  StaticFeatures,
  SubsystemId,
  SubsystemMetadata,
  TransportMode,
  VehicleSpecV1,
  WheelDispatchMode,
} from '@fs01/protocol';
import type { PosterExportResult } from '../export/poster';
import type {
  ApplyPresetPatch,
  CameraAnchorAlignmentMap,
  PhysicsCacheStats,
  PhysicsCommitOptions,
  PhysicsCommitResult,
  PresentationLifecycleState,
  PresentationPrepareCause,
  VehicleNumericKey,
} from '../machines';
import type {
  CaliperIntervalStatsSnapshot,
  CaliperRange,
  DeltaModeConfig,
  FrictionCirclesStateSnapshot,
  GgDiagramSnapshot,
  GraphicsTelemetrySnapshot,
  KeypointFlagSnapshot,
  MultiTrackCursorReadoutSnapshot,
  OscilloscopeChannelGroupId,
  OscilloscopeLaneSnapshot,
  OscilloscopeLaneSpec,
  TimeViewportState,
  TraceLineStyle,
  ViewportPickingStats,
} from '../ports/viewport';
import type { PinnedBaselineTrack, ReplayImportResult } from '../replay/controller';
import type { SweepController } from '../sweep/controller';
import type { ExcitationPreviewEstimate } from '../machines/envelope';
import type {
  ExcitationProgramPreset,
  PresetDeleteResult,
  PresetJsonImportResult,
  PresetSaveResult,
  SubsystemFieldDiff,
  VehicleKeySummary,
  VehicleTuningPreset,
} from './preset-library';
import type {
  SketchPlateDescriptor,
  SketchPlatePlaybackState,
} from './sketch-plates';
import type {
  WorkspaceSurface,
  WorkstationPermissions,
  WorkstationSourceMode,
} from './source-mode';

export type { WorkspaceSurface, WorkstationPermissions, WorkstationSourceMode };
export type WorkstationWorkspaceMode = WorkspaceSurface;
export type BenchLeftMode = 'setup' | 'excitation';
export type ExcitationDimensionId = 'road' | 'grip' | 'aero' | 'driver';
export type OscilloscopeBottomWidgetMode = 'frictionCircles' | 'ggDiagram';

export const EXCITATION_DIMENSION_IDS: readonly ExcitationDimensionId[] = Object.freeze([
  'road',
  'grip',
  'aero',
  'driver',
] as const);

export type CurveTargetRef =
  | { readonly dimension: 'road'; readonly corner: 0 | 1 | 2 | 3 }
  | { readonly dimension: 'grip'; readonly corner: 0 | 1 | 2 | 3 }
  | { readonly dimension: 'aero'; readonly channel: 'clScale' | 'copDeltaPct' }
  | { readonly dimension: 'driver'; readonly channel: 'steerDeg' | 'throttle' | 'brake' };

export interface PresetComparisonTrack {
  readonly presetId: string;
  readonly label: string;
  readonly color: string;
  readonly lineStyle: TraceLineStyle;
  readonly sampleCount: number;
  readonly durationS: number;
  readonly settlingTimeS: number | null;
  readonly summary: ManeuverSummaryV1 | null;
  readonly departure: DepartureDiagnosisV1;
}

export interface WorkstationCapabilities {
  readonly nativeFileDialog: boolean;
  readonly nativeSweep: boolean;
  readonly nativeParquetExport: boolean;
}

export interface PhysicsController {
  readonly input: Accessor<PhysicsInputV1>;
  readonly vehicle: Accessor<VehicleSpecV1>;
  readonly setup: Accessor<SetupV1>;
  readonly boundary: Accessor<BoundaryConditionV1>;
  readonly excitation: Accessor<ExcitationFunctionsV1 | null>;
  readonly driver: Accessor<DriverSpecV1>;
  readonly feasibilityReport: Accessor<FeasibilityReportV1>;
  readonly suspended: Accessor<boolean>;
  readonly mode: Accessor<EpisodeMode>;
  readonly status: Accessor<EpisodeStatus>;
  readonly progress: Accessor<number>;
  readonly solvedSampleCount: Accessor<number>;
  readonly totalSampleCount: Accessor<number>;
  readonly episodeEpoch: Accessor<number>;
  readonly failureReason: Accessor<string | null>;
  readonly solvedSnapshot: Accessor<SolvedEpisodeSnapshot | null>;
  readonly tracks: Accessor<readonly EpisodeTrackDataV2[]>;
  readonly bundle: Accessor<EpisodeBundleV2 | null>;
  readonly staticFeatures: Accessor<StaticFeatures | null>;
  readonly sourceKind: Accessor<EpisodeSourceKind>;
  readonly importedFileName: Accessor<string | null>;
  readonly alignedSetupPresetId: Accessor<string | null>;
  readonly alignedExcitationPresetId: Accessor<string | null>;
  readonly cacheStats: Accessor<PhysicsCacheStats>;
  readonly compareTrackCount?: Accessor<number>;
  readonly lastCommittedInput?: Accessor<PhysicsInputV1 | null>;
  readonly isFeasibilityScanning?: Accessor<boolean>;

  getSliceForPath(path: string): ParameterFeasibilitySliceV1 | null;
  setPrioritySlicePaths?(paths: readonly string[]): void;
  commitInput(input: PhysicsInputV1, options?: PhysicsCommitOptions): PhysicsCommitResult;
  patchVehicle(
    patch: Partial<Pick<VehicleSpecV1, VehicleNumericKey>>,
    options?: PhysicsCommitOptions,
  ): PhysicsCommitResult;
  patchSetup(patch: Partial<SetupV1>, options?: PhysicsCommitOptions): PhysicsCommitResult;
  patchBoundary(
    patch: Partial<BoundaryConditionV1>,
    options?: PhysicsCommitOptions,
  ): PhysicsCommitResult;
  patchExcitation(
    excitation: ExcitationFunctionsV1 | null,
    options?: PhysicsCommitOptions,
  ): PhysicsCommitResult;
  patchDriver(
    patch: Partial<DriverSpecV1>,
    options?: PhysicsCommitOptions,
  ): PhysicsCommitResult;
  setDriverMode(
    mode: DriverRegulatorModeV1,
    options?: PhysicsCommitOptions,
  ): PhysicsCommitResult;
  patchDriverParams(
    patch: Partial<DriverRegulatorParamsV1>,
    options?: PhysicsCommitOptions,
  ): PhysicsCommitResult;
  applyPreset(preset: ApplyPresetPatch, options?: PhysicsCommitOptions): PhysicsCommitResult;
  cancelSolve(): Promise<void>;
  cloneImportedToEditable(): PhysicsCommitResult | null;
  exitImportedFile(): PhysicsCommitResult;
}

export interface PlaybackController {
  readonly state: Accessor<PlaybackStateV1>;
  readonly mode: Accessor<PlaybackMode>;
  readonly cursorTimeS: Accessor<number>;
  readonly cursorSampleIndex: Accessor<number>;
  readonly durationS: Accessor<number>;
  readonly activeExcitationDurationS: Accessor<number>;
  readonly sampleCount: Accessor<number>;
  readonly loop: Accessor<boolean>;
  readonly rate: Accessor<PlaybackRate>;
  readonly focusTrackId: Accessor<string | null>;
  readonly focusedTrackDurationS: Accessor<number>;
  readonly focusedTrackActiveDurationS: Accessor<number>;
  readonly focusedTrackSampleCount: Accessor<number>;
  readonly isCursorPastFocusedTrackEnd: Accessor<boolean>;
  readonly suspended: Accessor<boolean>;

  isStartAligned(): boolean;
  isFlagAligned(flagTimeS: SimTimeSec, toleranceS?: number): boolean;
  play(): boolean;
  pause(): void;
  togglePlay(): void;
  resetToStart(): void;
  step(deltaSamples: number): void;
  seekTime(tSec: SimTimeSec, options?: { readonly snap?: boolean }): void;
  seekSample(sampleIndex: number): void;
  seekAndPause(flagTimeS: SimTimeSec): void;
  setLoop(enabled: boolean): void;
  setRate(rate: PlaybackRate): void;
  setFocusTrack(trackId: string | null): void;
}

export interface CameraController {
  readonly poseSnapshot: Accessor<CameraPoseSnapshotV1>;
  readonly projection: Accessor<CameraProjectionMode>;
  readonly goalProjection: Accessor<CameraProjectionMode>;
  readonly anchorStates: Accessor<CameraAnchorAlignmentMap>;
  readonly alignedAnchorId: Accessor<CameraAnchorId | null>;
  readonly transitioningAnchorId: Accessor<CameraAnchorId | null>;
  readonly dragging: Accessor<boolean>;
  readonly transitioning: Accessor<boolean>;

  getAnchorState(anchorId: CameraAnchorId): CameraAnchorAlignmentState;
  resolveAnchorPose(anchorId: CameraAnchorId): CameraPoseV1;
  driveToAnchor(anchorId: CameraAnchorId, options?: { readonly immediate?: boolean }): void;
  setProjection(mode: CameraProjectionMode): void;
  reset(immediate?: boolean): void;
}

export interface SceneOverlaysController {
  readonly overlays: Accessor<SceneOverlaysV1>;
  setOverlay<K extends keyof SceneOverlaysV1>(key: K, value: boolean): SceneOverlaysV1;
  toggleOverlay<K extends keyof SceneOverlaysV1>(key: K): SceneOverlaysV1;
  patchOverlays(patch: Partial<SceneOverlaysV1>): SceneOverlaysV1;
  resetOverlays(): SceneOverlaysV1;
}

export interface ViewportController {
  readonly camera: CameraController;
  readonly overlays: SceneOverlaysController;
  readonly displayPreferences: Accessor<DisplayPreferencesV1>;
  readonly graphics: Accessor<GraphicsSettingsV1>;
  readonly graphicsTelemetry: Accessor<GraphicsTelemetrySnapshot>;
  readonly graphicsPanelOpen: Accessor<boolean>;
  readonly graphicsBusy?: Accessor<boolean>;
  readonly exportingPoster?: Accessor<boolean>;
  readonly activeBackend: Accessor<'webgpu' | 'webgl2' | 'initializing'>;
  readonly mounted: Accessor<boolean>;
  readonly presentationState?: Accessor<PresentationLifecycleState>;
  readonly presentationCause?: Accessor<PresentationPrepareCause | null>;
  readonly presentationUnveiling?: Accessor<boolean>;
  readonly presenting?: Accessor<boolean>;
  readonly suspended: Accessor<boolean>;
  readonly hoveredSubsystem: Accessor<SubsystemId | null>;
  readonly selectedSubsystem: Accessor<SubsystemId | null>;
  readonly vehicleSummaryOpen: Accessor<boolean>;
  readonly layersPopoverOpen: Accessor<boolean>;
  readonly pickingStats: Accessor<ViewportPickingStats>;

  mountViewport(container: HTMLElement): Promise<void>;
  unmountViewport(): void;
  hoverAt(clientX: number, clientY: number): SubsystemId | null;
  pickAt(clientX: number, clientY: number): SubsystemId | null;
  clearHover(): void;

  setVehicleSummaryOpen(open: boolean): void;
  toggleVehicleSummary(): void;
  setLayersPopoverOpen(open: boolean): void;
  toggleLayersPopover(): void;
  setGraphicsPanelOpen(open: boolean): void;
  toggleGraphicsPanel(): void;

  setUnits(units: LoadUnit): void;
  updateDisplayPreferences(patch: Partial<DisplayPreferencesV1>): DisplayPreferencesV1;
  setGraphicsPreset(tier: BuiltinGraphicsPresetTier): GraphicsSettingsV1;
  updateGraphicsSettings(patch: Partial<GraphicsSettingsV1>): GraphicsSettingsV1;
  transitionGraphicsPreset?(tier: BuiltinGraphicsPresetTier): GraphicsSettingsV1;
  transitionGraphicsSettings?(patch: Partial<GraphicsSettingsV1>): GraphicsSettingsV1;
  resetGraphicsDefaults(): GraphicsSettingsV1;
  setRenderBackend(backend: RenderBackend): Promise<'webgpu' | 'webgl2'>;
  readonly retryPresentation?: () => void;
  refreshTelemetry(): GraphicsTelemetrySnapshot;
}

export interface SetupTabsController {
  readonly vehicle: Accessor<VehicleSpecV1>;
  readonly setup: Accessor<SetupV1>;
  readonly baselineVehicle: Accessor<VehicleSpecV1>;
  readonly baselineSetup: Accessor<SetupV1>;
  readonly openTabs: Accessor<readonly SubsystemId[]>;
  readonly activeTab: Accessor<SubsystemId | null>;
  readonly modifiedSubsystems: Accessor<readonly SubsystemId[]>;
  readonly availableSubsystems: readonly SubsystemMetadata[];
  readonly activeSketchPlate: Accessor<SketchPlateDescriptor | null>;
  readonly activeSketchState: Accessor<SketchPlatePlaybackState | null>;
  readonly vehicleSummary: Accessor<VehicleKeySummary>;
  readonly presets: Accessor<readonly VehicleTuningPreset[]>;
  readonly alignedPresetId: Accessor<string | null>;

  openTab(subsystemId: SubsystemId): void;
  activateTab(subsystemId: SubsystemId | null): void;
  closeTab(subsystemId: SubsystemId): void;
  updateVehicleField<K extends VehicleNumericKey>(key: K, value: VehicleSpecV1[K]): void;
  updateSetupField<K extends keyof SetupV1>(key: K, value: SetupV1[K]): void;
  patchSubsystem(
    subsystemId: SubsystemId,
    patch: {
      readonly vehicle?: Partial<Pick<VehicleSpecV1, VehicleNumericKey>>;
      readonly setup?: Partial<SetupV1>;
    },
  ): void;
  resetSubsystem(subsystemId: SubsystemId): void;
  resetAllToBaseline(): void;

  getSketchPlate(subsystemId: SubsystemId): SketchPlateDescriptor;
  getSketchState(subsystemId: SubsystemId): SketchPlatePlaybackState;
  reportSketchVideoError(subsystemId: SubsystemId, reason?: string): void;
  getSubsystemDiffs(subsystemId: SubsystemId): readonly SubsystemFieldDiff[];

  applyPreset(presetId: string): void;
  savePreset(
    name: string,
    options?: { readonly id?: string; readonly description?: string },
  ): PresetSaveResult<VehicleTuningPreset>;
  deletePreset(presetId: string): PresetDeleteResult;
  exportPresetJson(presetId?: string): string;
  importPresetJson(rawJson: string): PresetJsonImportResult<VehicleTuningPreset>;
}

export interface ExcitationTabsController {
  readonly boundary: Accessor<BoundaryConditionV1>;
  readonly excitation: Accessor<ExcitationFunctionsV1 | null>;
  readonly driver: Accessor<DriverSpecV1>;
  readonly openTabs: Accessor<readonly ExcitationDimensionId[]>;
  readonly activeTab: Accessor<ExcitationDimensionId | null>;
  readonly preview: Accessor<ExcitationPreviewEstimate | null>;
  readonly presets: Accessor<readonly ExcitationProgramPreset[]>;
  readonly alignedPresetId: Accessor<string | null>;
  readonly isExcitationActive: Accessor<boolean>;

  updateBoundary(patch: Partial<BoundaryConditionV1>): void;
  setDriverMode(mode: DriverRegulatorModeV1): void;
  patchDriverParams(patch: Partial<DriverRegulatorParamsV1>): void;
  setDomain(domain: ExcitationDomain): void;
  setSpan(span: number): void;

  openDimension(dimension: ExcitationDimensionId): void;
  activateDimension(dimension: ExcitationDimensionId | null): void;
  closeDimension(dimension: ExcitationDimensionId): void;
  setRoadDispatchMode(mode: WheelDispatchMode): void;
  setGripDispatchMode(mode: WheelDispatchMode): void;

  getCurve(target: CurveTargetRef): PiecewiseCurveV1 | null;
  setCurve(target: CurveTargetRef, curve: PiecewiseCurveV1 | null): void;
  addKeyframe(target: CurveTargetRef, x: number, y: number): void;
  moveKeyframe(target: CurveTargetRef, index: number, x: number, y: number): void;
  deleteKeyframe(target: CurveTargetRef, index: number): void;
  setSegment(target: CurveTargetRef, segmentIndex: number, patch: Partial<CurveSegmentV1>): void;

  applyModalHammerPulse(axis?: 'heave' | 'roll' | 'pitch', amplitudeMm?: number): void;
  clearExcitation(): void;

  applyPreset(presetId: string): void;
  savePreset(
    name: string,
    options?: { readonly id?: string; readonly description?: string },
  ): PresetSaveResult<ExcitationProgramPreset>;
  deletePreset(presetId: string): PresetDeleteResult;
  exportPresetJson(presetId?: string): string;
  importPresetJson(rawJson: string): PresetJsonImportResult<ExcitationProgramPreset>;
}

export interface OscilloscopeStackController {
  readonly lanes: Accessor<readonly OscilloscopeLaneSpec[]>;
  readonly laneSnapshots: Accessor<readonly OscilloscopeLaneSnapshot[]>;
  readonly sharedViewport: Accessor<TimeViewportState>;
  readonly sampleCount: Accessor<number>;
  readonly durationSec: Accessor<number>;
  readonly suspended: Accessor<boolean>;
  readonly cursorIndex: Accessor<number | null>;
  readonly cursorTimeSec: Accessor<number | null>;
  readonly caliperRange: Accessor<CaliperRange | null>;
  readonly caliperStatsByLane: Accessor<Readonly<Record<string, CaliperIntervalStatsSnapshot | null>>>;
  readonly alignToTrigger: Accessor<boolean>;
  readonly deltaMode: Accessor<DeltaModeConfig>;
  readonly comparePresetIds: Accessor<readonly string[]>;
  readonly compareResults: Accessor<readonly PresetComparisonTrack[]>;
  readonly compareBusy: Accessor<boolean>;
  readonly compareError: Accessor<string | null>;
  readonly keypoints: Accessor<readonly KeypointFlagSnapshot[]>;
  readonly departureDiagnosis: Accessor<DepartureDiagnosisV1>;
  readonly bottomWidgetMode: Accessor<OscilloscopeBottomWidgetMode>;
  readonly frictionState: Accessor<FrictionCirclesStateSnapshot | null>;
  readonly ggSnapshot: Accessor<GgDiagramSnapshot | null>;
  readonly baselineA: Accessor<PinnedBaselineTrack | null>;
  readonly busyIo: Accessor<boolean>;
  readonly units: Accessor<LoadUnit>;
  readonly focusTrackId: Accessor<string | null>;
  readonly multiTrackReadout: Accessor<MultiTrackCursorReadoutSnapshot | null>;

  addLane(channelGroup?: OscilloscopeChannelGroupId): string | null;
  removeLane(laneId: string): boolean;
  setLaneChannelGroup(laneId: string, channelGroup: OscilloscopeChannelGroupId): boolean;
  setLaneVisibleTraceKeys(laneId: string, keys: readonly string[] | null): boolean;
  reorderLanes(orderedIds: readonly string[]): void;

  mountLaneCanvas(
    laneId: string,
    canvas: HTMLCanvasElement,
    options?: { readonly attachInteraction?: boolean },
  ): () => void;
  mountFrictionCanvas(canvas: HTMLCanvasElement): () => void;
  mountGgCanvas(canvas: HTMLCanvasElement): () => void;
  resizeLane?(laneId: string, width: number, height: number, dpr?: number): void;
  resizeFrictionCanvas?(width: number, height: number, dpr?: number): void;
  resizeGgCanvas?(width: number, height: number, dpr?: number): void;

  setBottomWidgetMode(mode: OscilloscopeBottomWidgetMode): void;
  toggleBottomWidgetMode(): void;
  setAlignToTrigger(enabled: boolean): void;
  setDeltaMode(
    enabled: boolean,
    options?: { readonly presetAIndex?: number; readonly presetBIndex?: number },
  ): void;
  setCaliperRange(t1: number | null, t2: number | null): void;
  clearCaliper(): void;
  scrubToIndex(sampleIndex: number): void;
  jumpToFlag(flagTimeS: SimTimeSec): void;

  toggleComparePreset(presetId: string): void;
  setComparePresetIds(presetIds: readonly string[]): void;
  clearPresetCompare(): void;

  pinBaselineA(label?: string): PinnedBaselineTrack | null;
  clearBaselineA(): void;
  renderFrame(): void;

  exportReplayFile(
    format: ReplayExportFormat,
    compression?: ReplayCompression,
    download?: boolean,
  ): Promise<ReplayExportResult>;
  importReplayFile(input: ArrayBuffer | Uint8Array | File, fileName?: string): Promise<ReplayImportResult>;
  openNativeReplayFile(directPath?: string): Promise<ReplayImportResult | null>;

  setUnits(units: LoadUnit): void;
  setFocusTrack(trackId: string): void;
  zoomIn(): void;
  zoomOut(): void;
  resetView(): void;
}

export interface WorkstationStore {
  readonly physics: PhysicsController;
  readonly playback: PlaybackController;
  readonly camera: CameraController;
  readonly overlays: SceneOverlaysController;
  readonly viewport: ViewportController;
  readonly setupTabs: SetupTabsController;
  readonly excitationTabs: ExcitationTabsController;
  readonly oscilloscopeStack: OscilloscopeStackController;
  readonly sweep: SweepController;

  readonly workspaceMode: Accessor<WorkstationWorkspaceMode>;
  readonly workspaceTransitioning?: Accessor<boolean>;
  readonly sourceMode?: Accessor<WorkstationSourceMode>;
  readonly permissions?: Accessor<WorkstationPermissions>;
  readonly leftBenchMode: Accessor<BenchLeftMode>;
  readonly staticFeatures: Accessor<StaticFeatures | null>;
  readonly shellReady: Accessor<boolean>;
  readonly appReady: Accessor<boolean>;
  readonly bootError: Accessor<string | null>;
  readonly transportMode: Accessor<TransportMode | null>;
  readonly capabilities: Accessor<WorkstationCapabilities>;

  readonly selfTestOpen: Accessor<boolean>;
  readonly selfTestLoading: Accessor<boolean>;
  readonly selfTestReport: Accessor<SelfTestReport | null>;
  readonly selfTestError: Accessor<string | null>;
  readonly toastMessage: Accessor<string | null>;

  setWorkspaceMode(mode: WorkstationWorkspaceMode): void;
  transitionWorkspaceMode?(mode: WorkstationWorkspaceMode): void;
  setLeftBenchMode(mode: BenchLeftMode): void;
  markShellMounted(): void;
  boot(): Promise<void>;
  runSelfTests(): Promise<SelfTestReport | null>;
  setSelfTestOpen(open: boolean): void;
  exportPoster(options?: { readonly download?: boolean }): Promise<PosterExportResult | null>;
  showToast(message: string, durationMs?: number): void;
  dismissToast(): void;
  dispose(): Promise<void>;
}
