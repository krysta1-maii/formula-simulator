import type {
  AntiAliasingMode,
  CameraMode,
  FpsCapMode,
  FrameView,
  GeometryTier,
  GraphicsSettingsV1,
  GtaoTier,
  QualityPreset,
  RenderBackend,
  RigConfigV3,
  ShadowResolution,
  SpecV3,
  SubsystemId,
  TrackGeometrySnapshot,
  TrackSetupRenderSnapshot,
  Venue,
  ViewportCameraPreset,
  ViewportCameraProjection,
  ViewportObserverState,
  ViewV3,
} from '@fs01/protocol';

export type {
  TrackGeometrySnapshot,
  TrackSetupRenderSnapshot,
  ViewportCameraPreset,
  ViewportCameraProjection,
  ViewportObserverState,
};

/** Exact 19 KTX2 texture names frozen in packages/asset-pipeline/assets/manifest.v1.json (v0.9.0 M2: provingGround removed). */
export type TextureName =
  | 'asphalt'
  | 'carbon'
  | 'carbonBump'
  | 'rubber'
  | 'rubberBump'
  | 'brakeRotor'
  | 'tyreSidewall'
  | 'tyreSidewallSub'
  | 'floor'
  | 'floorGlow'
  | 'shadow'
  | 'baseGauge'
  | 'torsionStripe'
  | 'vernierDial'
  | 'steeringOled'
  | 'radiatorCore'
  | 'decalAtlas'
  | 'carbonNormal'
  | 'carbonPbr';

export interface ForceVisualizationLayers {
  /** Layer 1: Elastic & Damping storage layer (torsion bars, ARBs, dampers, bump stops). */
  readonly elasticLayer: boolean;
  /** Layer 2: 6-rod statically determinate suspension linkage load-path layer (compression red / tension blue). */
  readonly linkageLayer: boolean;
}

export interface RendererOverlayVisibility extends ForceVisualizationLayers {
  /** Whether the outer body shell renders opaque (`true`) or translucent X-ray cutaway (`false`). */
  readonly opaqueBody: boolean;
  readonly showLabels: boolean;
  readonly showLoads: boolean;
  readonly showTireForces: boolean;
  readonly showCG: boolean;
  readonly showAeroCoP: boolean;
  readonly showAeroFlow: boolean;
}

export interface GraphicsTelemetryStats {
  readonly backend: Exclude<RenderBackend, 'auto'>;
  readonly adapterName: string;
  readonly adapterVendor: string;
  readonly adapterArchitecture: string;
  readonly maxTextureDimension2D: number;
  readonly effectiveRenderWidth: number;
  readonly effectiveRenderHeight: number;
  readonly effectiveRenderScalePct: number;
  readonly clampedByHardwareLimit: boolean;
  readonly shadowResolution: ShadowResolution;
  readonly geometryTier: GeometryTier;
  readonly antiAliasing: AntiAliasingMode;
  readonly gtaoTier: GtaoTier;
  readonly bloomIntensity: number;
  readonly fpsCap: FpsCapMode;
  readonly targetFrameIntervalMs: number;
  readonly fps: number;
  readonly cpuFrameMs: number;
  readonly gpuFrameMs: number | null;
}

export type PickedSubsystem = SubsystemId | null;

export type PrimitiveRole = 'closedShell' | 'decalPatch' | 'detailMesh';
export type TextureWrapMode = 'repeat' | 'clamp-to-edge' | 'mirrored-repeat';

export interface ManifestUvQuantization {
  readonly scale: readonly [number, number];
  readonly offset: readonly [number, number];
}

export interface ManifestAtlasRegion {
  readonly name: string;
  readonly source: string;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly gutterPx: number;
  readonly maxSafeMipLevel: number;
  readonly uvTopLeft: readonly [number, number];
  readonly uvSize: readonly [number, number];
  readonly uvClamp: readonly [number, number, number, number];
  readonly uvTransform: string;
}

export interface ManifestAtlasBinding {
  readonly flipY: boolean;
  readonly gutterPx: number;
  readonly maxSafeMipLevel: number;
  readonly region: string;
  readonly sRGB: boolean;
  readonly texelOrigin: 'top-left';
  readonly texture: string;
  readonly uvClamp: readonly [number, number, number, number];
  readonly uvSize: readonly [number, number];
  readonly uvTopLeft: readonly [number, number];
  readonly uvTransform: string;
}

export interface ManifestRenderHints {
  readonly alphaMode: 'BLEND' | 'OPAQUE' | 'MASK';
  readonly blendFactors?: readonly [string, string];
  readonly blendMode?: string;
  readonly depthWrite: boolean;
  readonly polygonOffset?: {
    readonly factor: number;
    readonly units: number;
  };
  readonly premultipliedAlpha?: boolean;
}

export interface ManifestActivePivot {
  readonly name: string;
  readonly role: string;
  readonly basePosition: readonly [number, number, number];
  readonly baseAngle: number;
  readonly aeroScale: number;
  readonly positionRule: string;
  readonly rotationZRule: string;
  readonly localDeformationRule: string;
  readonly rearSpanScaleRule: string;
  readonly worldFormula: string;
}

export interface ManifestDualZoneAnchor {
  readonly refX: number;
  readonly refY: number;
  readonly refAbsZ: number;
  readonly floorRefAbsZ?: number;
  readonly zInsetM?: number;
  readonly zone: string;
  readonly rule: string;
}

export interface ManifestDualZone {
  readonly mode: 'dual-anchor-sweep';
  readonly primaryZone: string;
  readonly primaryZoneId: number;
  readonly secondaryZone: string;
  readonly secondaryZoneId: number;
  readonly weightAttribute: string;
  readonly weightComponentType: number;
  readonly anchors: {
    readonly stayA: ManifestDualZoneAnchor;
    readonly stayB: ManifestDualZoneAnchor;
  };
  readonly frameRule: string;
  readonly positionFormula: string;
  readonly normalFormula: string;
  readonly tangentFormula: string;
}

export interface ManifestNode {
  readonly name: string;
  readonly nodeName: string;
  readonly parentNode: string;
  readonly primitiveRole: PrimitiveRole;
  readonly coordinateSpace: string;
  readonly deformationMode: string;
  readonly zone: string;
  readonly zoneId: number;
  readonly localPivot: readonly [number, number, number];
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly uvQuantization: ManifestUvQuantization;
  readonly uvTopDown?: boolean;
  readonly atlasBinding?: ManifestAtlasBinding | null;
  readonly renderHints?: ManifestRenderHints;
  readonly activePivot?: ManifestActivePivot;
  readonly dualZone?: ManifestDualZone;
  readonly hostShells?: readonly string[];
  readonly logicalGroupId?: string;
  readonly offsetM?: number | null;
  readonly minClearanceM?: number | null;
  readonly buriedVertices?: number;
  readonly quantizedBuriedVertices?: number;
}

export interface ManifestArtifact {
  readonly name: string;
  readonly kind: 'mesh' | 'texture' | 'environment';
  readonly url: string;
  readonly bytes: number;
  readonly gzipBytes?: number;
  readonly sha256: string;
  readonly sRGB: boolean | null;
  readonly flipY?: boolean;
  readonly texelOrigin?: 'top-left';
  readonly mipLevels: number;
  readonly alpha?: boolean;
  readonly isNormalMap?: boolean;
  readonly textureDimensions: { readonly width: number; readonly height: number } | null;
  readonly sampler?: {
    readonly repeat: readonly [number, number] | null;
    readonly wrapS: TextureWrapMode;
    readonly wrapT: TextureWrapMode;
  };
  readonly atlas?: {
    readonly width: number;
    readonly height: number;
    readonly gutterPx: number;
    readonly maxSafeMipLevel: number;
    readonly regions: readonly ManifestAtlasRegion[];
  };
  readonly pbrEncoding?: string;
  readonly normalYConvention?: string;
}

export interface ManifestV1 {
  readonly version: number | string;
  readonly stage?: string;
  readonly sourceHash: string;
  readonly activeNodes: readonly ManifestActivePivot[];
  readonly artifacts: readonly ManifestArtifact[];
  readonly nodes: readonly ManifestNode[];
  readonly environment: Record<string, unknown>;
  readonly sourceStats?: Record<string, unknown>;
}

export interface ParsedStudioEnv {
  readonly header: Record<string, unknown>;
  readonly width: number;
  readonly height: number;
  readonly cubeUvMaxMip: number;
  readonly cubeUvTexelWidth: number;
  readonly cubeUvTexelHeight: number;
  readonly cubeUvHalfFloatData: Uint16Array;
  readonly sh9Coefficients: Float32Array;
  readonly sh9Vectors: readonly (readonly [number, number, number])[];
}

export interface LoadedR2Assets {
  readonly manifest: ManifestV1;
  readonly manifestByNodeName: ReadonlyMap<string, ManifestNode>;
  readonly manifestByArtifactName: ReadonlyMap<string, ManifestArtifact>;
  readonly atlasRegions: ReadonlyMap<string, ManifestAtlasRegion>;
  readonly carGltf: {
    readonly scene: any;
    readonly scenes: readonly any[];
    readonly animations: readonly any[];
    readonly asset: Record<string, unknown>;
  };
  readonly textures: Readonly<Record<TextureName, any>>;
  readonly studioEnv: ParsedStudioEnv & {
    readonly texture: any;
  };
  dispose(): void;
}

export interface StudioEnvSampleHook {
  readonly envTexture: any;
  readonly sh9Coefficients: Float32Array;
  readonly sh9UniformArray: any;
  readonly environmentNode: any;
  sampleStudioEnv(worldDirNode: any, roughnessNode: any): any;
  sampleStudioIrradiance(worldNormalNode: any): any;
  verifyLuminanceUpGreaterThanDown(): {
    readonly plusY: number;
    readonly minusY: number;
    readonly ratio: number;
    readonly passed: boolean;
  };
  dispose(): void;
}

export type LifecycleResourceKind =
  | 'geometry'
  | 'material'
  | 'texture'
  | 'renderTarget'
  | 'gpuPass'
  | 'other';

export interface LifecycleStats {
  readonly geometries: number;
  readonly materials: number;
  readonly textures: number;
  readonly renderTargets: number;
  readonly gpuPasses: number;
  readonly other: number;
  readonly totalActive: number;
  readonly totalCreated: number;
  readonly totalDisposed: number;
  readonly leakCount: number;
}

export interface LifecycleTrackerLike {
  trackGeometry<T extends { dispose?: () => void }>(geometry: T, label?: string): T;
  trackMaterial<T extends { dispose?: () => void }>(material: T, label?: string): T;
  trackTexture<T extends { dispose?: () => void }>(texture: T, label?: string): T;
  trackRenderTarget<T extends { dispose?: () => void }>(target: T, label?: string): T;
  trackGpuPass<T extends { dispose?: () => void }>(pass: T, label?: string): T;
  trackOther<T extends { dispose?: () => void }>(resource: T, label?: string): T;
  trackObjectTree(root: any, labelPrefix?: string): void;
  untrack(resource: unknown): boolean;
  disposeResource(resource: unknown): boolean;
  disposeTrackedOrDirect(resource: unknown): boolean;
  getDisposeErrors?(): readonly unknown[];
  getStats(): LifecycleStats;
  dispose(): void;
}

export interface DeformUniformValues {
  wheelbase: number;
  trackFront: number;
  trackRear: number;
  wheelRadius: number;
  tireWidthF: number;
  tireWidthR: number;
  dFront: number;
  dRear: number;
  frontSpanScale: number;
  rearSpanScale: number;
  aeroFlapFrontRad: number;
  aeroFlapRearRad: number;
}

export interface DeformUniforms {
  readonly values: DeformUniformValues;
  readonly tsl: {
    readonly dFront: any;
    readonly dRear: any;
    readonly frontSpanScale: any;
    readonly rearSpanScale: any;
    readonly wheelRadius: any;
    readonly tireWidthF: any;
    readonly tireWidthR: any;
    readonly aeroFlapFrontRad: any;
    readonly aeroFlapRearRad: any;
  };
  update(spec: SpecV3, aeroFlapRad?: readonly [number, number]): void;
  getUniformCount(): number;
}

export interface DeformShaderHooks {
  readonly uniforms: DeformUniforms;
  positionNodeForNode(nodeName: string, manifestNode: ManifestNode, nodeMatrix: any): any;
  normalNodeForNode(nodeName: string, manifestNode: ManifestNode, nodeMatrix: any): any;
  tangentNodeForNode(nodeName: string, manifestNode: ManifestNode, nodeMatrix: any): any;
  uvNodeForNode(
    nodeName: string,
    manifestNode: ManifestNode,
    atlasRegion?: ManifestAtlasRegion | null,
  ): any;
  getUniformCount(): number;
}

export interface RotorAnchor {
  readonly wheelIndex: 0 | 1 | 2 | 3;
  readonly position: readonly [number, number, number];
  readonly radius: number;
  readonly mesh?: any;
}

export interface CarFxAnchors {
  readonly rotors: readonly [RotorAnchor, RotorAnchor, RotorAnchor, RotorAnchor];
  readonly skidBlocks: readonly (readonly [number, number, number])[];
  readonly frontWingY: number;
  readonly rearWingY: number;
  readonly diffuserPos: readonly [number, number, number];
}

export interface BrakeGlowHook {
  readonly emissiveNode: any;
  readonly intensities: Float32Array;
  updateFromTemps(tempsC: readonly [number, number, number, number]): void;
}

export interface CarMechanicsPoints {
  readonly steeringPoint: readonly [number, number, number];
  readonly diffPoint: readonly [number, number, number];
  readonly arbFront: readonly [number, number, number];
  readonly arbRear: readonly [number, number, number];
}

export type CarFrameSetupSource =
  | TrackGeometrySnapshot
  | { readonly setup?: Partial<TrackSetupRenderSnapshot> | null | undefined }
  | null
  | undefined;

export interface CarAssemblyHandle {
  readonly root: any;
  readonly bodyPivot: any;
  readonly deformHooks: DeformShaderHooks;
  readonly fxAnchors: CarFxAnchors;
  updateDims(spec: SpecV3): void;
  setTrackGeometry?(snapshot: TrackGeometrySnapshot): void;
  applyFrame(
    core: Float64Array,
    extension: Float64Array,
    source?: CarFrameSetupSource | RigConfigV3,
  ): void;
  applyView(view: ViewV3 | ViewportObserverState): void;
  setGeometryTier?(tier: GeometryTier): void;
  getGeometryTier?(): GeometryTier;
  setForceLayers?(layers: Partial<ForceVisualizationLayers>): void;
  getForceLayers?(): ForceVisualizationLayers;
  setBodyOpaque?(opaque: boolean): void;
  getBodyOpaque?(): boolean;
  getLinkageForces?(): readonly {
    readonly cornerIndex: 0 | 1 | 2 | 3;
    readonly axialForcesN: Float64Array;
    readonly residualNorm: number;
    readonly regularized: boolean;
  }[];
  getDrawCallEstimate(): {
    readonly normal: number;
    readonly xray: number;
    readonly breakdown: Readonly<Record<string, number>>;
  };
  getMechanicsPoints(): CarMechanicsPoints;
  dispose(): void;
}

export interface PbrMaterialLibrary {
  readonly bodyPaint: any;
  readonly paintDeep: any;
  readonly carbonAnisotropic: any;
  readonly carbonMatte: any;
  readonly titanium: any;
  readonly brakeRotor: any;
  readonly xrayShell: any;
  readonly decalTextBlend: any;
  getMaterial(key: string): any;
  getMaterialCount(): number;
  createDeformedVariant(
    baseMaterialKey: string,
    hooks: DeformShaderHooks,
    nodeName: string,
    manifestNode: ManifestNode,
    atlasRegion?: ManifestAtlasRegion | null,
  ): any;
  setBrakeGlowHook(hook: BrakeGlowHook | null): void;
  dispose(): void;
}

export interface PostProcessingTimingStats {
  readonly gpuFrameMs: number | null;
  readonly cpuSubmitMs: number;
  readonly timerQuerySupported: boolean;
}

export interface ContactShadowUpdateOptions {
  readonly extension?: Float64Array | null;
  readonly spec?: SpecV3 | null;
  readonly steerRad?: number;
}

export interface PostProcessingSizeOptions {
  readonly updateStyle?: boolean;
  readonly skipRendererResize?: boolean;
}

export interface PostProcessingHandle {
  readonly preset: QualityPreset;
  setQualityPreset(preset: QualityPreset): void;
  applyGraphicsSettings?(settings: GraphicsSettingsV1, maxTextureDimension2D?: number): void;
  getMsaaSamples?(): number;
  setSize(width: number, height: number, dpr: number, options?: PostProcessingSizeOptions): void;
  setVenue?(venue: Venue): void;
  updateDims?(spec: SpecV3): void;
  markMaterialsDirty?(): void;
  updateContactShadows(
    core: Float64Array,
    view: Pick<ViewV3, 'showTires'> | { readonly showTires?: boolean },
    venue: Venue,
    options?: ContactShadowUpdateOptions,
  ): void;
  render(scene: any, camera: any): Promise<void> | void;
  getPendingTimestampPromise?(): Promise<void> | null;
  getTimingStats(): PostProcessingTimingStats;
  getPassCount?(): number;
  getPatchedMaterialCount?(): number;
  dispose(): void;
}

export interface FxStats {
  readonly activePassCount: number;
  readonly activeDrawCalls: number;
  readonly brakeGlowIntensities: readonly [number, number, number, number];
  readonly activeSparks: number;
  readonly activeTireMarks: number;
  readonly activeSmokePuffs: number;
  readonly activeStreamlines: number;
}

export interface FrameTelemetryInput {
  readonly frameSeq: number;
  readonly simTime: number;
  readonly core: Float64Array;
  readonly extension: Float64Array;
}

export type FxToggleView = Pick<
  ViewV3,
  'showBrakeGlow' | 'showSparks' | 'showTireMarks' | 'showAeroFlow'
>;

export interface FxUpdateOptions {
  /**
   * Explicit physical simulation time advance (seconds) produced by the external
   * timeline cursor for this render frame:
   * - `0` when paused/frozen;
   * - `> 0` during continuous forward playback;
   * - `< 0` or `> FX_MAX_CONTIGUOUS_STEP_S` on backward scrub or jump/seek.
   */
  readonly simAdvanceS?: number | undefined;
  /** Explicitly signals a seek/jump/loop/track discontinuity for transient history FX. */
  readonly seekDiscontinuity?: boolean | undefined;
  /** Wall-clock delta (seconds), used ONLY when `steadyTrimFlowPreview` is enabled. */
  readonly wallDtS?: number | undefined;
  /** Optional smooth visual streamline flow phase during steady-trim high-speed preview. */
  readonly steadyTrimFlowPreview?: boolean | undefined;
  /** Optional FX toggle view (e.g. `ViewportObserverState` or `ViewV3`). */
  readonly view?: FxToggleView | undefined;
}

export interface RenderFrameOptions {
  /**
   * Explicit physical simulation time advance (seconds) from the external timeline cursor.
   * Strictly `0` when paused/frozen; negative or discontinuous on seek/jump.
   * When omitted, derived conservatively from `frame.simTime - lastSimTime`.
   */
  readonly simAdvanceS?: number | undefined;
  /** Explicitly signals a timeline seek/jump/loop/track-switch discontinuity. */
  readonly seekDiscontinuity?: boolean | undefined;
  /** Enables optional smooth wind-tunnel streamline preview using `wallDtS` in SteadyTrim. */
  readonly steadyTrimFlowPreview?: boolean | undefined;
  /** Optional locked `TrackGeometrySnapshot` override for this render call. */
  readonly trackGeometry?: TrackGeometrySnapshot | undefined;
}

export interface FxControllerHandle {
  readonly root: any;
  getBrakeGlowHook(): BrakeGlowHook | null;
  applyView(view: FxToggleView): void;
  setTrackGeometry?(snapshot: TrackGeometrySnapshot): void;
  update(
    frame: FrameView | FrameTelemetryInput,
    dtS: number,
    geometryOrConfig?: TrackGeometrySnapshot | RigConfigV3 | null,
    anchors?: CarFxAnchors,
    options?: FxUpdateOptions,
  ): void;
  reset(): void;
  getActivePassCount(): number;
  getActiveDrawCalls?(): number;
  getStats(): FxStats;
  dispose(): void;
}

export type CameraPresetName =
  | 'threeQuarter'
  | 'side'
  | 'front'
  | 'rear'
  | 'top'
  | 'portrait'
  | 'inspectSteering'
  | 'inspectDrivetrain'
  | 'inspectArb'
  | 'inspectArbRear';

export type CameraProjection = 'perspective' | 'orthographic';

export interface CameraSafeAreaRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface CameraStateSnapshot {
  readonly mode: CameraMode;
  readonly preset: CameraPresetName | null;
  readonly projection: CameraProjection;
  readonly theta: number;
  readonly phi: number;
  readonly zoom: number;
  readonly target: readonly [number, number, number];
  readonly position: readonly [number, number, number];
  readonly userMoved: boolean;
  readonly headingLocked: boolean;
  readonly dragging: boolean;
}

export interface CameraControllerHandle {
  readonly camera: any;
  readonly mode: CameraMode;
  readonly preset: CameraPresetName | null;
  readonly projection: CameraProjection;
  readonly dragging: boolean;
  setMode(mode: CameraMode, opts?: { immediate?: boolean }): void;
  setPreset(name: CameraPresetName, opts?: { immediate?: boolean }): void;
  setProjection(projection: CameraProjection, opts?: { silent?: boolean }): void;
  reset(immediate?: boolean): void;
  setCarPose(
    carWorld: readonly [number, number, number],
    carYawRad: number,
    roadQuat?: readonly [number, number, number, number],
  ): void;
  setMechanicsAnchors(anchors: Partial<CarMechanicsPoints>): void;
  setVenue(venue: Venue): void;
  setSafeArea(rect: CameraSafeAreaRect): void;
  getSafeArea(): CameraSafeAreaRect;
  setViewportSize(width: number, height: number): void;
  setAutoRotate(enabled: boolean): void;
  setReducedMotion(enabled: boolean): void;
  setDragging(dragging: boolean): void;
  orbitBy(dTheta: number, dPhi: number): void;
  zoomBy(scale: number): void;
  zoomAt(viewportX: number, viewportY: number, scale: number): void;
  panBy(dx: number, dy: number): void;
  update(dtS: number, simAdvanceS?: number): void;
  isSettled(): boolean;
  getPoseRevision?(): number;
  getSnapshot(): CameraStateSnapshot;
  dispose(): void;
}

export interface SceneProbeResult {
  readonly passed: boolean;
  readonly rearBodyGapMm: number;
  readonly rearWingPylonOverlapMm: number;
  readonly floorWheelPenetrations: number;
  readonly floorStayMisses: number;
  readonly rearWingDecalMaxErrMm: number;
  readonly rearFloorStaysMaxErrMm: number;
  readonly quantizedDecalBuriedVertices: number;
  readonly bargeboardMaxAbsZ: number;
  readonly frontWingMaxAbsZ: number;
  readonly drawCallsNormal: number;
  readonly drawCallsXray: number;
  readonly notes: readonly string[];
}

export interface SuspensionPackagingViolation {
  readonly part: string;
  readonly corner: number;
  readonly clearanceMm: number;
}

export interface SuspensionPackagingProbeResult {
  readonly passed: boolean;
  readonly outside: number;
  readonly checkedPoints: number;
  readonly minClearanceMm: number;
  readonly maxViolationMm: number;
  readonly violations: readonly SuspensionPackagingViolation[];
}

export interface DrawCallBreakdown {
  readonly mainScene: number;
  readonly shadow: number;
  readonly postProcessing: number;
  readonly total: number;
}

export interface RenderFrameStats {
  readonly frameSeq: number | null;
  readonly simTime: number | null;
  readonly backend: Exclude<RenderBackend, 'auto'>;
  readonly qualityPreset: QualityPreset;
  readonly drawCalls: number;
  readonly mainSceneDrawCalls: number;
  readonly shadowDrawCalls: number;
  readonly postProcessingPasses: number;
  readonly drawCallBreakdown: DrawCallBreakdown;
  readonly triangles: number;
  readonly gpuFrameMs: number | null;
  readonly cpuFrameMs: number;
  readonly fxStats: FxStats;
  readonly lifecycle: LifecycleStats;
}

export type Vec3Tuple = readonly [number, number, number];
export type Vec3Like =
  | Vec3Tuple
  | { readonly x: number; readonly y: number; readonly z: number };

export interface ProjectedScreenPoint {
  x: number;
  y: number;
  z?: number;
  visible: boolean;
}

export interface CaptureFrameOptions {
  readonly width?: number;
  readonly height?: number;
  readonly skipRender?: boolean;
}

export interface RendererInitOptions {
  readonly container: HTMLElement;
  readonly assetBaseUrl?: string;
  readonly basisTranscoderPath?: string;
  readonly initialConfig?: Partial<RigConfigV3>;
  readonly initialTrackGeometry?: TrackGeometrySnapshot;
  readonly initialViewportState?: Partial<ViewportObserverState>;
  readonly renderBackend?: RenderBackend;
  readonly qualityPreset?: QualityPreset;
  readonly graphicsSettings?: Partial<GraphicsSettingsV1>;
  readonly devicePixelRatio?: number;
  readonly width?: number;
  readonly height?: number;
  readonly reducedMotion?: boolean;
  readonly assets?: LoadedR2Assets;
  readonly assetFetcher?: (url: string, signal?: AbortSignal) => Promise<ArrayBuffer>;
  readonly assetSignal?: AbortSignal;
  readonly ktx2Concurrency?: number;
  readonly onCameraChange?: (reason: string) => void;
}
