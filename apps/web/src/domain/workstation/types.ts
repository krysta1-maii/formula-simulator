import type { Accessor } from 'solid-js';
import type {
  BackendReady,
  BuiltinGraphicsPresetTier,
  ConditionV3,
  ConfigWarning,
  CurveSegmentV1,
  DepartureDiagnosisV1,
  ExcitationDomain,
  ExcitationProgramV1,
  GraphicsSettingsV1,
  LoadUnit,
  ManeuverSummaryV1,
  PiecewiseCurveV1,
  PlaybackRate,
  RenderBackend,
  ReplayCompression,
  ReplayExportFormat,
  ReplayExportResult,
  ReplaySessionInfo,
  RevisionToken,
  SelfTestReport,
  SetupV3,
  SpecV3,
  StaticFeatures,
  SubsystemId,
  SubsystemMetadata,
  TransportMode,
  WheelDispatchMode,
} from '@fs01/protocol';
import type {
  CaliperIntervalStats,
  CaliperRange,
  DeltaModeConfig,
  FrictionCirclesStateSnapshot,
  GgDiagramSnapshot,
  KeypointAnchor,
  OscilloscopeChannelGroupId,
  OscilloscopeLaneSnapshot,
  OscilloscopeLaneSpec,
  OscilloscopeSeries,
  PresetLineStyle,
  SeriesSummary,
  TimeViewportState,
} from '@fs01/oscilloscope';
import type {
  CameraPresetName,
  CameraProjection,
  ForceVisualizationLayers,
  GraphicsTelemetryStats,
  PickingStats,
  RendererOverlayVisibility,
} from '@fs01/renderer';
import type { PosterExportResult } from '../export/poster';
import type { PinnedBaselineA, ReplayImportResult } from '../replay/controller';
import type { SweepController } from '../sweep/controller';
import type { ExcitationPreviewEstimate } from './premapper-preview';
import type {
  ExcitationProgramPreset,
  PresetJsonImportResult,
  SubsystemFieldDiff,
  VehicleKeySummary,
  VehicleTuningPreset,
} from './preset-library';
import type {
  SketchPlateDescriptor,
  SketchPlatePlaybackState,
} from './sketch-plates';

export type WorkstationWorkspaceMode = 'rig' | 'sweep';
export type BenchLeftMode = 'setup' | 'excitation';
export type ExcitationDimensionId = 'road' | 'grip' | 'aero' | 'driver';
export type OscilloscopeBottomWidgetMode = 'frictionCircles' | 'ggDiagram';

export const EXCITATION_DIMENSION_IDS: readonly ExcitationDimensionId[] = Object.freeze([
  'road',
  'grip',
  'aero',
  'driver',
] as const);

export const RIG_CAMERA_PRESETS: readonly CameraPresetName[] = Object.freeze([
  'threeQuarter',
  'side',
  'front',
  'rear',
  'top',
  'inspectSteering',
  'inspectDrivetrain',
  'inspectArb',
  'inspectArbRear',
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
  readonly lineStyle: PresetLineStyle;
  readonly sampleCount: number;
  readonly durationS: number;
  readonly truncatedByStop: boolean;
  readonly totalDistanceM: number;
  readonly summary: ManeuverSummaryV1 | null;
  readonly seriesSummary: SeriesSummary | null;
  readonly departure: DepartureDiagnosisV1;
  readonly series: OscilloscopeSeries;
}

export interface WorkstationCapabilities {
  readonly nativeFileDialog: boolean;
  readonly oscPopout: boolean;
  readonly nativeSweep: boolean;
}

/**
 * 1. SetupTabsController: manages all 11 logical `SubsystemId`s covering 100% of `SpecV3 + SetupV3`,
 * on-demand `+` tuning tabs (opening = active/editable, closing `×` = reset back to baseline),
 * modified-subsystem diffing, sketch plate lookup + video fallback state, vehicle key summary,
 * and the independent Vehicle Tuning Preset Library.
 */
export interface SetupTabsController {
  readonly spec: Accessor<SpecV3>;
  readonly setup: Accessor<SetupV3>;
  readonly baselineSpec: Accessor<SpecV3>;
  readonly baselineSetup: Accessor<SetupV3>;
  readonly openTabs: Accessor<readonly SubsystemId[]>;
  readonly activeTab: Accessor<SubsystemId | null>;
  readonly modifiedSubsystems: Accessor<readonly SubsystemId[]>;
  readonly availableSubsystems: readonly SubsystemMetadata[];
  readonly activeSketchPlate: Accessor<SketchPlateDescriptor | null>;
  readonly activeSketchState: Accessor<SketchPlatePlaybackState | null>;
  readonly vehicleSummary: Accessor<VehicleKeySummary>;
  readonly presets: Accessor<readonly VehicleTuningPreset[]>;
  readonly activePresetId: Accessor<string | null>;

  openTab(subsystemId: SubsystemId): void;
  activateTab(subsystemId: SubsystemId | null): void;
  closeTab(subsystemId: SubsystemId): Promise<void>;
  updateSpecField<K extends keyof SpecV3>(key: K, value: SpecV3[K]): Promise<void>;
  updateSetupField<K extends keyof SetupV3>(key: K, value: SetupV3[K]): Promise<void>;
  patchSubsystem(
    subsystemId: SubsystemId,
    patch: { readonly spec?: Partial<SpecV3>; readonly setup?: Partial<SetupV3> },
  ): Promise<void>;
  resetSubsystem(subsystemId: SubsystemId): Promise<void>;
  resetAllToBaseline(): Promise<void>;

  getSketchPlate(subsystemId: SubsystemId): SketchPlateDescriptor;
  getSketchState(subsystemId: SubsystemId): SketchPlatePlaybackState;
  reportSketchVideoError(subsystemId: SubsystemId, reason?: string): void;
  getSubsystemDiffs(subsystemId: SubsystemId): readonly SubsystemFieldDiff[];

  applyPreset(presetId: string): Promise<void>;
  savePreset(name: string, options?: { readonly id?: string; readonly description?: string }): VehicleTuningPreset;
  deletePreset(presetId: string): boolean;
  exportPresetJson(presetId?: string): string;
  importPresetJson(rawJson: string): Promise<PresetJsonImportResult<VehicleTuningPreset>>;
}

/**
 * 2. ExcitationTabsController: manages the initial steady-state `ConditionV3` baseline bar
 * (`v0`, trim mode, baseline `mu0`, slope/bank, `speedHold`), on-demand `+` excitation dimension tabs,
 * fan-curve keypoint editing & 5-waveform segment switching, pure-TS `x -> t` preview estimator,
 * zero-speed modal hammer pulse helper, and the independent Excitation Program Preset Library.
 */
export interface ExcitationTabsController {
  readonly condition: Accessor<ConditionV3>;
  readonly program: Accessor<ExcitationProgramV1>;
  readonly openTabs: Accessor<readonly ExcitationDimensionId[]>;
  readonly activeTab: Accessor<ExcitationDimensionId | null>;
  readonly preview: Accessor<ExcitationPreviewEstimate>;
  readonly presets: Accessor<readonly ExcitationProgramPreset[]>;
  readonly activePresetId: Accessor<string | null>;
  readonly isProgramActive: Accessor<boolean>;
  readonly migratedFromProvingGround: Accessor<boolean>;

  updateCondition(patch: Partial<ConditionV3>): Promise<void>;
  setDomain(domain: ExcitationDomain): void;
  setSpan(span: number): void;
  setTailDuration(tailDurationS: number): void;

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

  applyModalHammerPulse(axis?: 'heave' | 'roll' | 'pitch', amplitudeMm?: number): Promise<void>;
  injectProgram(options?: { readonly loop?: boolean }): Promise<void>;
  clearProgram(): Promise<void>;

  applyPreset(presetId: string, options?: { readonly autoInject?: boolean }): Promise<void>;
  savePreset(name: string, options?: { readonly id?: string; readonly description?: string }): ExcitationProgramPreset;
  deletePreset(presetId: string): boolean;
  exportPresetJson(presetId?: string): string;
  importPresetJson(rawJson: string): Promise<PresetJsonImportResult<ExcitationProgramPreset>>;
}

/**
 * 3. OscilloscopeStackController: manages `1..6` vertically stacked synchronized lanes,
 * multi-tuning-preset one-click same-condition comparison (2..4 presets via binary pipeline),
 * `t = 0` excitation alignment, `Delta y(t)` (`B - A`) toggle & dual-cursor `[t1, t2]` caliper stats,
 * automatic keypoint & departure flags (`<= 5` anchors) + `jumpToFlag(flag)` freezing 3D rig and
 * highlighting dual-layer force X-ray, compact `2x2 friction circles <-> G-G envelope` toggle,
 * `.fs01replay`/`.csv`/`.parquet` import/export, and detached second-screen sync.
 */
export interface OscilloscopeStackController {
  readonly lanes: Accessor<readonly OscilloscopeLaneSpec[]>;
  readonly laneSnapshots: Accessor<readonly OscilloscopeLaneSnapshot[]>;
  readonly sharedViewport: Accessor<TimeViewportState>;
  readonly sampleCount: Accessor<number>;
  readonly durationSec: Accessor<number>;
  readonly totalDropped: Accessor<number>;
  readonly sourceMode: Accessor<'live' | 'file' | 'compare'>;
  readonly cursorIndex: Accessor<number | null>;
  readonly cursorTimeSec: Accessor<number | null>;
  readonly caliperRange: Accessor<CaliperRange | null>;
  readonly caliperStatsByLane: Accessor<Readonly<Record<string, CaliperIntervalStats | null>>>;
  readonly alignToTrigger: Accessor<boolean>;
  readonly deltaMode: Accessor<DeltaModeConfig>;
  readonly comparePresetIds: Accessor<readonly string[]>;
  readonly compareResults: Accessor<readonly PresetComparisonTrack[]>;
  readonly compareBusy: Accessor<boolean>;
  readonly compareError: Accessor<string | null>;
  readonly keypoints: Accessor<readonly KeypointAnchor[]>;
  readonly departureDiagnosis: Accessor<DepartureDiagnosisV1>;
  readonly bottomWidgetMode: Accessor<OscilloscopeBottomWidgetMode>;
  readonly frictionState: Accessor<FrictionCirclesStateSnapshot | null>;
  readonly ggSnapshot: Accessor<GgDiagramSnapshot | null>;
  readonly baselineA: Accessor<PinnedBaselineA | null>;
  readonly detached: Accessor<boolean>;
  readonly busyIo: Accessor<boolean>;
  readonly units: Accessor<LoadUnit>;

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

  setBottomWidgetMode(mode: OscilloscopeBottomWidgetMode): void;
  toggleBottomWidgetMode(): void;
  setAlignToTrigger(enabled: boolean): void;
  setDeltaMode(enabled: boolean, options?: { readonly presetAIndex?: number; readonly presetBIndex?: number }): void;
  setCaliperRange(t1: number | null, t2: number | null): void;
  clearCaliper(): void;
  scrubToIndex(sampleIndex: number, pinned?: boolean): void;
  clearCursor(): void;
  jumpToFlag(flag: KeypointAnchor): Promise<void>;

  toggleComparePreset(presetId: string): void;
  setComparePresetIds(presetIds: readonly string[]): void;
  runPresetCompare(presetIds?: readonly string[]): Promise<readonly PresetComparisonTrack[]>;
  clearPresetCompare(): void;

  pinBaselineA(label?: string): PinnedBaselineA | null;
  clearBaselineA(): void;
  drainFromBackend(): number;
  renderFrame(): void;
  returnToLive(): Promise<void>;

  exportReplayFile(
    format: ReplayExportFormat,
    compression?: ReplayCompression,
    download?: boolean,
  ): Promise<ReplayExportResult>;
  importReplayFile(input: ArrayBuffer | Uint8Array | File, fileName?: string): Promise<ReplayImportResult>;
  openNativeReplayFile(directPath?: string): Promise<ReplayImportResult | null>;
  toggleDetachedWindow(): Promise<void>;

  setUnits(units: LoadUnit): void;
  zoomIn(): void;
  zoomOut(): void;
  resetView(): void;
}

/**
 * 4. RigViewportController: manages top-left 3D rig mounting (`RendererEngine`),
 * zero-Raycaster 17-OBB `hoverSubsystem` / `pickSubsystem` (clicking opens matching `SubsystemId` tab),
 * dual top-left overlay popovers (`vehicleSummaryOpen`, `layersPopoverOpen`), independent Layer 1/2 &
 * force/label/aero visibility toggles, and compact rig camera preset selector.
 */
export interface RigViewportController {
  readonly mounted: Accessor<boolean>;
  readonly hoveredSubsystem: Accessor<SubsystemId | null>;
  readonly selectedSubsystem: Accessor<SubsystemId | null>;
  readonly vehicleSummaryOpen: Accessor<boolean>;
  readonly layersPopoverOpen: Accessor<boolean>;
  readonly forceLayers: Accessor<ForceVisualizationLayers>;
  readonly overlayVisibility: Accessor<RendererOverlayVisibility>;
  readonly cameraPreset: Accessor<CameraPresetName>;
  readonly cameraProjection: Accessor<CameraProjection>;
  readonly frozenAtFlag: Accessor<KeypointAnchor | null>;
  readonly pickingStats: Accessor<PickingStats>;

  mountViewport(container: HTMLElement): Promise<void>;
  unmountViewport(): void;
  hoverAt(clientX: number, clientY: number): SubsystemId | null;
  pickAt(clientX: number, clientY: number): SubsystemId | null;
  clearHover(): void;

  setVehicleSummaryOpen(open: boolean): void;
  toggleVehicleSummary(): void;
  setLayersPopoverOpen(open: boolean): void;
  toggleLayersPopover(): void;
  setForceLayers(patch: Partial<ForceVisualizationLayers>): void;
  setOverlayVisibility(patch: Partial<RendererOverlayVisibility>): void;
  highlightDualForceXray(enabled?: boolean): void;

  setCameraPreset(preset: CameraPresetName): void;
  setCameraProjection(projection: CameraProjection): void;
  freezeAtFlag(flag: KeypointAnchor | null): void;
}

/**
 * 5. GraphicsSettingsController: manages `GraphicsSettingsV1`, live GPU adapter/backend/FPS/frame-ms
 * telemetry, `applyGraphicsSettings` push to `RendererEngine`, and local persistence.
 */
export interface GraphicsSettingsController {
  readonly settings: Accessor<GraphicsSettingsV1>;
  readonly telemetry: Accessor<GraphicsTelemetryStats>;
  readonly panelOpen: Accessor<boolean>;
  readonly activeBackend: Accessor<'webgpu' | 'webgl2' | 'initializing'>;

  setPreset(tier: BuiltinGraphicsPresetTier): GraphicsSettingsV1;
  updateSettings(patch: Partial<GraphicsSettingsV1>): GraphicsSettingsV1;
  resetDefaults(): GraphicsSettingsV1;
  setPanelOpen(open: boolean): void;
  togglePanel(): void;
  setRenderBackend(backend: RenderBackend): Promise<'webgpu' | 'webgl2'>;
  refreshTelemetry(): GraphicsTelemetryStats;
}

/**
 * Root v0.9.0 WorkstationStore exposing the 5 orthogonal domain controllers plus
 * shared transport, session, sweep, selftest, and poster actions.
 */
export interface WorkstationStore {
  readonly setupTabs: SetupTabsController;
  readonly excitationTabs: ExcitationTabsController;
  readonly oscilloscopeStack: OscilloscopeStackController;
  readonly rigViewport: RigViewportController;
  readonly graphicsSettings: GraphicsSettingsController;
  readonly sweep: SweepController;

  readonly workspaceMode: Accessor<WorkstationWorkspaceMode>;
  readonly leftBenchMode: Accessor<BenchLeftMode>;
  readonly running: Accessor<boolean>;
  readonly playbackRate: Accessor<PlaybackRate>;
  readonly simTime: Accessor<number>;
  readonly replaySession: Accessor<ReplaySessionInfo | null>;
  readonly staticFeatures: Accessor<StaticFeatures | null>;
  readonly revisions: Accessor<RevisionToken>;
  readonly physicsConfigHash: Accessor<string>;
  readonly experimentConfigHash: Accessor<string>;
  readonly warnings: Accessor<readonly ConfigWarning[]>;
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
  setLeftBenchMode(mode: BenchLeftMode): void;
  markShellMounted(): void;
  bootWorker(): Promise<BackendReady>;
  play(): Promise<void>;
  pause(): Promise<void>;
  toggleRunning(): Promise<void>;
  stepFrame(direction: 'forward' | 'backward'): Promise<void>;
  setPlaybackRate(rate: PlaybackRate): Promise<void>;
  resetDynamics(): Promise<void>;

  runSelfTests(): Promise<SelfTestReport | null>;
  setSelfTestOpen(open: boolean): void;
  exportPoster(options?: { readonly download?: boolean }): Promise<PosterExportResult | null>;
  showToast(message: string, durationMs?: number): void;
  dismissToast(): void;
  dispose(): Promise<void>;
}
