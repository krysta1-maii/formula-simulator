import type { Accessor, Setter } from 'solid-js';
import type {
  BackendReady,
  CameraMode,
  ConditionV3,
  ConfigWarning,
  ExcitationKind,
  InputPatch,
  InputV3,
  PlaybackRate,
  QualityPreset,
  RenderBackend,
  ReplaySessionInfo,
  RevisionToken,
  RigConfigV3,
  SelfTestReport,
  SetupV3,
  SpecV3,
  StaticFeatures,
  TelemetrySnapshotV1,
  TransportMode,
  ViewV3,
} from '@fs01/protocol';
import type {
  CameraPresetName,
  CameraProjection,
  RenderFrameStats,
} from '@fs01/renderer';
import type { PosterExportResult } from '../../domain/export/poster';
import type { MigrationIssue } from '../../domain/persistence/storage';
import type { ReplayOscilloscopeController } from '../../domain/replay/controller';
import type {
  GlobalBaselineLiveScalars,
  GlobalBaselineSnapshot,
  GlobalBaselineStaticMetrics,
} from '../../domain/rules/global-baseline';
import type { SweepController } from '../../domain/sweep/controller';
import type { LayoutStore, LeftPanelTab } from './layout-store';
import type {
  CornerIndex,
  CornerTuple,
  Label3DSignal,
  LatestFrameBuffersSnapshot,
  TelemetryTimingSummary,
  WorkbenchTelemetrySignals,
} from './telemetry-store';

export type { LayoutStore, LeftPanelTab };
export type {
  GlobalBaselineLiveScalars,
  GlobalBaselineSnapshot,
  GlobalBaselineStaticMetrics,
};
export type {
  CornerIndex,
  CornerTuple,
  Label3DSignal,
  LatestFrameBuffersSnapshot,
  TelemetryTimingSummary,
  WorkbenchTelemetrySignals,
};

export interface WorkbenchCapabilities {
  readonly nativeFileDialog: boolean;
  readonly oscPopout: boolean;
  readonly nativeSweep: boolean;
}

export interface TempPresetState {
  readonly kind: ExcitationKind;
  readonly label: string;
  readonly savedSetup: Partial<SetupV3>;
}

export interface BootMilestones {
  shellReadyMs: number | null;
  appReadyMs: number | null;
  transport: TransportMode | null;
  backend: 'webgpu' | 'webgl2' | null;
  deferredNoHwGpu: boolean;
  gpuAdapterInfo: string | null;
}

export interface WorkbenchStore extends LayoutStore {
  // Layer state accessors
  readonly spec: Accessor<SpecV3>;
  readonly setup: Accessor<SetupV3>;
  readonly condition: Accessor<ConditionV3>;
  readonly input: Accessor<InputV3>;
  readonly view: Accessor<ViewV3>;
  // Defaults & catalog references
  readonly defaults: Readonly<RigConfigV3>;
  readonly playbackRates: readonly PlaybackRate[];
  // Backend metadata
  readonly capabilities: Accessor<WorkbenchCapabilities>;
  readonly revisions: Accessor<RevisionToken>;
  readonly physicsConfigHash: Accessor<string>;
  readonly experimentConfigHash: Accessor<string>;
  readonly staticFeatures: Accessor<StaticFeatures | null>;
  readonly shellReady: Accessor<boolean>;
  readonly appReady: Accessor<boolean>;
  readonly bootError: Accessor<string | null>;
  readonly activeBackend: Accessor<'webgpu' | 'webgl2' | 'initializing'>;
  readonly transportMode: Accessor<TransportMode | null>;
  // Playback & replay
  readonly running: Accessor<boolean>;
  readonly playbackRate: Accessor<PlaybackRate>;
  readonly replaySession: Accessor<ReplaySessionInfo | null>;
  readonly isFrozen: () => boolean;
  // Camera
  readonly cameraPreset: Accessor<CameraPresetName | null>;
  readonly cameraMode: Accessor<CameraMode>;
  readonly cameraProjection: Accessor<CameraProjection>;
  // Temp preset restore banner
  readonly tempPreset: Accessor<TempPresetState | null>;
  // Global A/B baseline snapshot (P4-F)
  readonly globalBaseline: Accessor<GlobalBaselineSnapshot | null>;
  readonly setGlobalBaseline: () => void;
  readonly clearGlobalBaseline: () => void;
  // Self-test modal
  readonly selfTestOpen: Accessor<boolean>;
  readonly selfTestLoading: Accessor<boolean>;
  readonly selfTestReport: Accessor<SelfTestReport | null>;
  readonly selfTestError: Accessor<string | null>;
  // R4-2 Oscilloscope & R4-3 Carpet Plot dock/modal state
  readonly oscilloscopeOpen: Accessor<boolean>;
  readonly setOscilloscopeOpen: Setter<boolean>;
  readonly toggleOscilloscope: () => void;
  readonly oscilloscopeDetached: Accessor<boolean>;
  readonly popoutOscilloscope: () => Promise<void>;
  readonly redockOscilloscope: () => Promise<void>;
  readonly oscilloscope: ReplayOscilloscopeController;
  readonly carpetPlotOpen: Accessor<boolean>;
  readonly setCarpetPlotOpen: Setter<boolean>;
  readonly toggleCarpetPlot: () => void;
  readonly sweep: SweepController;
  // Notifications & diagnostics
  readonly toastMessage: Accessor<string | null>;
  readonly showToast: (message: string, durationMs?: number) => void;
  readonly warnings: Accessor<ConfigWarning[]>;
  readonly migrationIssues: Accessor<MigrationIssue[]>;
  readonly persistenceError: Accessor<string | null>;
  // Hot 60 Hz signals & 3D floating labels
  readonly telemetry: WorkbenchTelemetrySignals;
  readonly labels3D: readonly Label3DSignal[];
  // Lifecycle & boot
  readonly bootWorker: () => Promise<BackendReady>;
  readonly mountViewport: (container: HTMLElement) => Promise<void>;
  readonly unmountViewport: (container?: HTMLElement) => void;
  readonly markShellMounted: () => void;
  readonly dispose: () => Promise<void>;
  // Controls & mutators
  readonly togglePlayPause: () => Promise<void>;
  readonly play: () => Promise<void>;
  readonly pause: () => Promise<void>;
  readonly resetSimulation: () => Promise<void>;
  readonly setPlaybackRate: (rate: number) => Promise<void>;
  readonly stepFrame: (direction: 'forward' | 'backward') => Promise<void>;
  readonly closeReplay: () => Promise<void>;
  readonly updateSpec: (patch: Partial<SpecV3>) => Promise<void>;
  readonly applyChassisPreset: (presetId: 'modern' | 'lightweight') => Promise<void>;
  readonly updateSetup: (patch: Partial<SetupV3>) => Promise<void>;
  readonly updateCondition: (patch: Partial<ConditionV3>) => Promise<void>;
  readonly updateInput: (patch: InputPatch) => Promise<void>;
  readonly triggerExcitationPreset: (kind: ExcitationKind) => Promise<void>;
  readonly stopExcitation: () => Promise<void>;
  readonly restoreTempPreset: () => Promise<void>;
  readonly resetAllDefaults: () => Promise<void>;
  readonly updateView: (patch: Partial<ViewV3>) => void;
  readonly setQualityPreset: (preset: QualityPreset) => void;
  readonly setRenderBackend: (backend: RenderBackend) => Promise<void>;
  readonly selectCameraPreset: (preset: CameraPresetName) => void;
  readonly selectCameraMode: (mode: CameraMode) => void;
  readonly toggleXray: () => void;
  readonly runSelfTests: () => Promise<SelfTestReport | null>;
  readonly closeSelfTestModal: () => void;
  readonly exportSetupJson: (triggerDownload?: boolean) => string;
  readonly importSetupJson: (jsonText: string) => Promise<void>;
  readonly importSetupJsonFromNativeDialog: (directPath?: string) => Promise<boolean>;
  readonly exportScreenshot: (triggerDownload?: boolean) => Promise<PosterExportResult>;
  // Verification / diagnostics helpers
  readonly pullLatestFrame: (forceSync?: boolean) => boolean;
  readonly syncTelemetryFromBuffers: (
    core: Float64Array,
    extension: Float64Array,
    seq: number,
    t: number,
  ) => void;
  readonly resetTelemetryTiming: () => void;
  readonly getLatestFrameBuffers: () => LatestFrameBuffersSnapshot | null;
  readonly captureSnapshot: () => Promise<TelemetrySnapshotV1 | null>;
  readonly getFullConfig: () => RigConfigV3;
  readonly getBootMilestones: () => BootMilestones;
  readonly getTelemetryTimingSummary: () => TelemetryTimingSummary;
  readonly getRendererStats: () => RenderFrameStats | null;
}
