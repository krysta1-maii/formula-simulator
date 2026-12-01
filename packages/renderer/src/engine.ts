import * as THREE from 'three/webgpu';
import type {
  FrameView,
  QualityPreset,
  RenderBackend,
  RigConfigV3,
  ViewV3,
} from '@fs01/protocol';
import { loadR2Assets } from './assets';
import { createCameraController, CameraController } from './camera';
import { countVisibleDrawCalls, createCar, type CarAssembly } from './car';
import { createStudioEnvironmentHook } from './environment';
import { createFxController } from './fx/index';
import { createLifecycleTracker, LifecycleTracker } from './lifecycle';
import { createPbrMaterialLibrary, type ExtendedPbrMaterialLibrary } from './materials';
import { createPostProcessingPipeline } from './postprocessing';
import {
  sceneProbe,
  suspensionPackagingProbe,
  type PackagingProbeOptions,
  type SceneProbeOptions,
} from './probes';
import { createVenue, type VenueHandle } from './venue';
import type {
  CarAssemblyHandle,
  FrameTelemetryInput,
  FxControllerHandle,
  FxStats,
  LoadedR2Assets,
  PbrMaterialLibrary,
  PostProcessingHandle,
  RenderFrameStats,
  RendererInitOptions,
  SceneProbeResult,
  StudioEnvSampleHook,
  SuspensionPackagingProbeResult,
} from './types';

export interface BackendResolution {
  readonly requested: RenderBackend;
  readonly selected: 'webgpu' | 'webgl2';
  readonly forceWebGL: boolean;
  readonly fallbackReason: string | null;
}

export interface RendererModules {
  readonly materials?: PbrMaterialLibrary | null;
  readonly car?: CarAssemblyHandle | null;
  readonly venue?: VenueHandle | null;
  readonly postProcessing?: PostProcessingHandle | null;
  readonly fx?: FxControllerHandle | null;
}

export const DEFAULT_RIG_CONFIG: RigConfigV3 = {
  spec: {
    chassisPreset: 'modern',
    wheelbase: 3.40,
    trackFront: 1.60,
    trackRear: 1.51,
    wheelRadius: 0.355,
    tireWidthF: 0.280,
    tireWidthR: 0.375,
    dryMass: 724,
    inertiaScale: 1.0,
    maxDriveTorque: 4200,
    maxBrakeTorque: 16000,
    aeroRefClA: 3.6,
    aeroRefCdA: 1.05,
  },
  setup: {
    fuelMass: 45,
    frontWeightPct: 46,
    cgHeight: 0.31,
    cgLateral: 0,
    wheelRateF: 185000,
    wheelRateR: 165000,
    dampingF: 7500,
    dampingR: 7000,
    arbFront: 45000,
    arbRear: 25000,
    rideHeightF: 30,
    rideHeightR: 45,
    bumpStopGapF: 18,
    bumpStopGapR: 22,
    tireCompound: 'C3',
    brakeBias: 56,
    aeroLevel: 1.0,
    aeroBalance: 44,
  },
  condition: {
    venue: 'rig',
    regime: 'static',
    slope: 0,
    bank: 0,
    surfaceGrip: 1.0,
    speedKph: 0,
    targetLatG: 0,
    turnRadiusM: 0,
    speedHold: false,
  },
  input: {
    steerDeg: 0,
    steerHold: false,
    throttle: 0,
    brake: 0,
    excitationLoop: false,
    excitation: null,
  },
  view: {
    units: 'N',
    xray: false,
    showLoads: true,
    showTireForces: true,
    showAeroCoP: true,
    showCG: true,
    showLabels: false,
    showParts: true,
    showTires: true,
    cameraMode: 'preset',
    playbackRate: 1,
    renderBackend: 'auto',
    qualityPreset: 'balanced',
    showBrakeGlow: true,
    showSparks: true,
    showTireMarks: true,
    showAeroFlow: true,
  },
};

function mergeRigConfig(partial?: Partial<RigConfigV3>): RigConfigV3 {
  if (!partial) return DEFAULT_RIG_CONFIG;
  return {
    spec: { ...DEFAULT_RIG_CONFIG.spec, ...partial.spec },
    setup: { ...DEFAULT_RIG_CONFIG.setup, ...partial.setup },
    condition: { ...DEFAULT_RIG_CONFIG.condition, ...partial.condition },
    input: { ...DEFAULT_RIG_CONFIG.input, ...partial.input },
    view: { ...DEFAULT_RIG_CONFIG.view, ...partial.view },
  };
}

const DEFAULT_FX_STATS: FxStats = {
  activePassCount: 0,
  activeDrawCalls: 0,
  brakeGlowIntensities: [0, 0, 0, 0],
  activeSparks: 0,
  activeTireMarks: 0,
  activeSmokePuffs: 0,
  activeStreamlines: 0,
};

/**
 * Resolves WebGPU vs WebGL2 backend selection without touching any DOM or GPU device.
 */
export function resolveBackendSelection(
  requested: RenderBackend = 'auto',
  hasWebGpuSupport: boolean = typeof navigator !== 'undefined' &&
    'gpu' in navigator &&
    Boolean((navigator as { gpu?: unknown }).gpu),
): BackendResolution {
  if (requested === 'webgl2') {
    return {
      requested,
      selected: 'webgl2',
      forceWebGL: true,
      fallbackReason: null,
    };
  }
  if (requested === 'webgpu') {
    if (hasWebGpuSupport) {
      return {
        requested,
        selected: 'webgpu',
        forceWebGL: false,
        fallbackReason: null,
      };
    }
    return {
      requested,
      selected: 'webgl2',
      forceWebGL: true,
      fallbackReason: 'WebGPU requested but navigator.gpu is unavailable; falling back to WebGL2',
    };
  }
  if (hasWebGpuSupport) {
    return {
      requested,
      selected: 'webgpu',
      forceWebGL: false,
      fallbackReason: null,
    };
  }
  return {
    requested,
    selected: 'webgl2',
    forceWebGL: true,
    fallbackReason: 'navigator.gpu unavailable; falling back to WebGL2',
  };
}

export interface WebGPURendererFactory {
  create(params: Record<string, unknown>): any;
}

const defaultRendererFactory: WebGPURendererFactory = {
  create: (params) => new THREE.WebGPURenderer(params),
};

export function getQualityDprCap(preset: QualityPreset): number {
  switch (preset) {
    case 'ultra':
      return 2.0;
    case 'performance':
      return 1.0;
    case 'balanced':
    default:
      return 1.5;
  }
}

export interface RendererEngineCreateOptions extends RendererInitOptions {
  readonly rendererFactory?: WebGPURendererFactory;
  readonly autoAssemble?: boolean;
}

export class RendererEngine {
  readonly lifecycle: LifecycleTracker;
  readonly scene: any;
  readonly roadGroup: any;
  readonly cameraController: CameraController;
  readonly assets: LoadedR2Assets;
  readonly studioEnv: StudioEnvSampleHook;

  private readonly container: HTMLElement;
  private readonly rendererFactory: WebGPURendererFactory;
  private renderer: any;
  private activeBackend: 'webgpu' | 'webgl2';
  private requestedBackend: RenderBackend;
  private qualityPreset: QualityPreset;
  private width: number;
  private height: number;
  private baseDpr: number;
  private currentConfig: RigConfigV3;

  private materials: PbrMaterialLibrary | null = null;
  private car: CarAssemblyHandle | null = null;
  private venue: VenueHandle | null = null;
  private postProcessing: PostProcessingHandle | null = null;
  private fx: FxControllerHandle | null = null;

  private lastFrameSeq: number | null = null;
  private lastSimTime: number | null = null;
  private lastStats: RenderFrameStats;
  private disposed = false;

  private constructor(params: {
    container: HTMLElement;
    lifecycle: LifecycleTracker;
    scene: any;
    roadGroup: any;
    cameraController: CameraController;
    assets: LoadedR2Assets;
    studioEnv: StudioEnvSampleHook;
    renderer: any;
    activeBackend: 'webgpu' | 'webgl2';
    requestedBackend: RenderBackend;
    qualityPreset: QualityPreset;
    width: number;
    height: number;
    baseDpr: number;
    rendererFactory: WebGPURendererFactory;
    config: RigConfigV3;
  }) {
    this.container = params.container;
    this.lifecycle = params.lifecycle;
    this.scene = params.scene;
    this.roadGroup = params.roadGroup;
    this.cameraController = params.cameraController;
    this.assets = params.assets;
    this.studioEnv = params.studioEnv;
    this.renderer = params.renderer;
    this.activeBackend = params.activeBackend;
    this.requestedBackend = params.requestedBackend;
    this.qualityPreset = params.qualityPreset;
    this.width = params.width;
    this.height = params.height;
    this.baseDpr = params.baseDpr;
    this.rendererFactory = params.rendererFactory;
    this.currentConfig = params.config;

    this.lastStats = {
      frameSeq: null,
      simTime: null,
      backend: this.activeBackend,
      qualityPreset: this.qualityPreset,
      drawCalls: 0,
      triangles: 0,
      gpuFrameMs: null,
      cpuFrameMs: 0,
      fxStats: DEFAULT_FX_STATS,
      lifecycle: this.lifecycle.getStats(),
    };
  }

  static async create(options: RendererEngineCreateOptions): Promise<RendererEngine> {
    const lifecycle = createLifecycleTracker();
    const config = mergeRigConfig(options.initialConfig);
    const width = Math.max(1, options.width ?? options.container.clientWidth ?? 1280);
    const height = Math.max(1, options.height ?? options.container.clientHeight ?? 720);
    const qualityPreset: QualityPreset = options.qualityPreset ?? config.view.qualityPreset;
    const requestedBackend: RenderBackend = options.renderBackend ?? config.view.renderBackend;
    const baseDpr =
      options.devicePixelRatio ??
      (typeof window !== 'undefined' && typeof window.devicePixelRatio === 'number'
        ? window.devicePixelRatio
        : 1);
    const rendererFactory = options.rendererFactory ?? defaultRendererFactory;

    const { renderer, activeBackend } = await RendererEngine.initRendererBackend(
      rendererFactory,
      requestedBackend,
      width,
      height,
      Math.min(baseDpr, getQualityDprCap(qualityPreset)),
    );

    if (
      renderer.domElement &&
      options.container &&
      typeof options.container.appendChild === 'function' &&
      renderer.domElement.parentNode !== options.container
    ) {
      options.container.appendChild(renderer.domElement);
    }

    const assets =
      options.assets ??
      (await loadR2Assets({
        ...(options.assetBaseUrl !== undefined ? { assetBaseUrl: options.assetBaseUrl } : {}),
        ...(options.basisTranscoderPath !== undefined
          ? { basisTranscoderPath: options.basisTranscoderPath }
          : {}),
        ...(options.assetFetcher !== undefined ? { fetcher: options.assetFetcher } : {}),
        renderer,
        lifecycle,
      }));

    const studioEnv = createStudioEnvironmentHook(assets.studioEnv, lifecycle);
    const scene = new THREE.Scene();

    // §12.1: NEVER set scene.environment (triggers r180 PMREMNode Y-flip); use custom environmentNode.
    scene.environment = null;
    scene.environmentNode = studioEnv.environmentNode;

    const bg = (assets.manifest.environment?.background as number[] | undefined) ?? [
      12 / 255,
      19 / 255,
      29 / 255,
    ];
    scene.background = new THREE.Color().setRGB(
      bg[0] ?? 12 / 255,
      bg[1] ?? 19 / 255,
      bg[2] ?? 29 / 255,
      THREE.LinearSRGBColorSpace,
    );

    const roadGroup = new THREE.Group();
    roadGroup.name = 'roadGroup';
    scene.add(roadGroup);

    RendererEngine.setupStudioLights(scene);

    const cameraController = createCameraController({
      width,
      height,
      ...(options.reducedMotion !== undefined ? { reducedMotion: options.reducedMotion } : {}),
      ...(options.onCameraChange !== undefined ? { onChange: options.onCameraChange } : {}),
    });

    const engine = new RendererEngine({
      container: options.container,
      lifecycle,
      scene,
      roadGroup,
      cameraController,
      assets,
      studioEnv,
      renderer,
      activeBackend,
      requestedBackend,
      qualityPreset,
      width,
      height,
      baseDpr,
      rendererFactory,
      config,
    });

    if (options.autoAssemble !== false) {
      const materials: ExtendedPbrMaterialLibrary = createPbrMaterialLibrary({
        textures: assets.textures,
        studioEnv,
        lifecycle,
      });
      const car = createCar({
        assets,
        spec: config.spec,
        materials,
        lifecycle,
        initialView: config.view,
      });
      const venue = createVenue({
        textures: assets.textures,
        lifecycle,
        initialVenue: config.condition.venue,
      });
      const fx = createFxController(config.view, {
        tracker: lifecycle,
        onBrakeGlowHookChange: (hook) => materials.setBrakeGlowHook(hook),
      });
      const postProcessing = renderer?.isWebGPURenderer
        ? createPostProcessingPipeline({
            renderer,
            scene,
            camera: cameraController.camera,
            preset: qualityPreset,
            width,
            height,
            dpr: baseDpr,
            lifecycle,
            wheelRadiusM: config.spec.wheelRadius,
            tireWidthF: config.spec.tireWidthF,
            tireWidthR: config.spec.tireWidthR,
          })
        : null;

      engine.attachModules({
        materials,
        car,
        venue,
        fx,
        postProcessing,
      });
      engine.applyConfig(config);
    }

    return engine;
  }

  private static async createWebGL2ContextWithRetry(): Promise<{ canvas: HTMLCanvasElement; context: WebGL2RenderingContext } | null> {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
      return null;
    }
    const attrs: WebGLContextAttributes = {
      alpha: false,
      antialias: false,
      preserveDrawingBuffer: false,
      depth: true,
      stencil: false,
      powerPreference: 'high-performance',
    };
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('webgl2', attrs) as WebGL2RenderingContext | null;
      if (context) {
        return { canvas, context };
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return null;
  }

  private static disposeRendererGracefully(renderer: any): void {
    if (!renderer) return;
    try {
      if ('onDeviceLost' in renderer) {
        renderer.onDeviceLost = () => {};
      }
      if (renderer.backend && 'trackTimestamp' in renderer.backend) {
        renderer.backend.trackTimestamp = false;
      }
      const gl = renderer.backend?.gl;
      renderer.dispose?.();
      // Three.js r180 RenderObjects.dispose() clears chainMaps & Nodes without detaching
      // RenderObject.onMaterialDispose listeners; guard dead _nodes.delete so later material
      // disposal on the live scene never crashes reading nodeBuilderState.usedTimes.
      if (renderer._nodes && typeof renderer._nodes.delete === 'function') {
        renderer._nodes.delete = () => null;
      }
      if (renderer._pipelines && typeof renderer._pipelines.delete === 'function') {
        renderer._pipelines.delete = () => null;
      }
      if (renderer._bindings && typeof renderer._bindings.delete === 'function') {
        renderer._bindings.delete = () => null;
      }
      gl?.getExtension?.('WEBGL_lose_context')?.loseContext?.();
    } catch {
      // Best-effort cleanup on backend teardown
    }
  }

  private static async probeWebGpuAdapter(): Promise<{
    available: boolean;
    isFallbackAdapter: boolean;
  }> {
    if (typeof navigator === 'undefined') {
      return { available: false, isFallbackAdapter: false };
    }
    const gpu = (navigator as { gpu?: { requestAdapter?: (opts?: unknown) => Promise<any> } }).gpu;
    if (!gpu || typeof gpu.requestAdapter !== 'function') {
      return { available: false, isFallbackAdapter: false };
    }
    try {
      const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter) {
        return { available: false, isFallbackAdapter: false };
      }
      return {
        available: true,
        isFallbackAdapter: Boolean(adapter.info?.isFallbackAdapter),
      };
    } catch {
      return { available: false, isFallbackAdapter: false };
    }
  }

  private static async initRendererBackend(
    factory: WebGPURendererFactory,
    requested: RenderBackend,
    width: number,
    height: number,
    dpr: number,
  ): Promise<{ renderer: any; activeBackend: 'webgpu' | 'webgl2' }> {
    const resolution = resolveBackendSelection(requested);
    let forceWebGL = resolution.forceWebGL;
    let isFallbackAdapter = false;

    if (!forceWebGL && factory === defaultRendererFactory) {
      const probe = await RendererEngine.probeWebGpuAdapter();
      if (!probe.available) {
        forceWebGL = true;
      } else {
        isFallbackAdapter = probe.isFallbackAdapter;
      }
    }

    const makeParams = async (useWebGL: boolean): Promise<Record<string, unknown>> => {
      const base: Record<string, unknown> = {
        alpha: false,
        antialias: false,
        preserveDrawingBuffer: false,
        depth: true,
        stencil: false,
        powerPreference: 'high-performance',
        trackTimestamp: useWebGL || !isFallbackAdapter,
        forceWebGL: useWebGL,
      };
      if (useWebGL && factory === defaultRendererFactory) {
        const glBundle = await RendererEngine.createWebGL2ContextWithRetry();
        if (glBundle) {
          base.canvas = glBundle.canvas;
          base.context = glBundle.context;
        }
      }
      return base;
    };

    let renderer = factory.create(await makeParams(forceWebGL));
    let activeBackend: 'webgpu' | 'webgl2' = forceWebGL ? 'webgl2' : resolution.selected;

    try {
      await renderer.init();
      if (renderer.backend?.isWebGLBackend) {
        activeBackend = 'webgl2';
      } else if (renderer.backend?.isWebGPUBackend) {
        activeBackend = 'webgpu';
      }
    } catch (err) {
      if (requested === 'webgl2' || forceWebGL) {
        RendererEngine.disposeRendererGracefully(renderer);
        throw err;
      }
      // Seamless WebGL2 fallback if WebGPU device creation / adapter request fails.
      RendererEngine.disposeRendererGracefully(renderer);
      renderer = factory.create(await makeParams(true));
      await renderer.init();
      activeBackend = 'webgl2';
    }

    renderer.setPixelRatio?.(dpr);
    renderer.setSize?.(width, height, true);
    if ('shadowMap' in renderer && renderer.shadowMap) {
      renderer.shadowMap.enabled = true;
    }

    return { renderer, activeBackend };
  }

  private static setupStudioLights(scene: any): void {
    const hemi = new THREE.HemisphereLight(0xa4bee0, 0x0c1119, 0.22);
    scene.add(hemi);

    const key = new THREE.DirectionalLight(0xfff6ec, 1.24);
    key.position.set(6.4, 9.2, 5.6);
    key.target.position.set(0, 0.3, 0);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.camera.near = 1;
    key.shadow.camera.far = 30;
    key.shadow.camera.left = -7.5;
    key.shadow.camera.right = 7.5;
    key.shadow.camera.top = 7.5;
    key.shadow.camera.bottom = -7.5;
    key.shadow.bias = -0.0002;
    key.shadow.normalBias = 0.018;
    scene.add(key);
    scene.add(key.target);

    const fill = new THREE.DirectionalLight(0x7ca6f0, 0.44);
    fill.position.set(-8.0, 4.2, -6.2);
    fill.target.position.set(0, 0.5, 0);
    scene.add(fill);
    scene.add(fill.target);

    const rim = new THREE.DirectionalLight(0xffab80, 0.40);
    rim.position.set(-4.8, 3.0, 8.2);
    rim.target.position.set(0, 0.4, 0);
    scene.add(rim);
    scene.add(rim.target);

    const overhead = new THREE.SpotLight(0xe0ecff, 0.16, 28, 0.62, 1, 1.4);
    overhead.position.set(0, 11, 0.8);
    overhead.target.position.set(0, 0, 0);
    scene.add(overhead);
    scene.add(overhead.target);
  }

  get backend(): 'webgpu' | 'webgl2' {
    return this.activeBackend;
  }

  getRenderer(): any {
    return this.renderer;
  }

  getCar(): CarAssemblyHandle | null {
    return this.car;
  }

  getVenue(): VenueHandle | null {
    return this.venue;
  }

  getMaterials(): PbrMaterialLibrary | null {
    return this.materials;
  }

  getPostProcessing(): PostProcessingHandle | null {
    return this.postProcessing;
  }

  getFx(): FxControllerHandle | null {
    return this.fx;
  }

  getVisibleDrawCallCount(): number {
    return countVisibleDrawCalls(this.scene);
  }

  runSceneProbe(options?: SceneProbeOptions): SceneProbeResult {
    if (!this.car) {
      throw new Error('Cannot run sceneProbe before car assembly is attached');
    }
    return sceneProbe(this.car as CarAssembly, options);
  }

  runSuspensionPackagingProbe(
    options?: PackagingProbeOptions,
  ): SuspensionPackagingProbeResult {
    if (!this.car) {
      throw new Error('Cannot run suspensionPackagingProbe before car assembly is attached');
    }
    return suspensionPackagingProbe(this.car as CarAssembly, options);
  }

  attachModules(modules: RendererModules): void {
    if (modules.materials !== undefined) {
      this.materials = modules.materials ?? null;
    }
    if (modules.car !== undefined) {
      if (this.car?.root && this.car.root.parent === this.roadGroup) {
        this.roadGroup.remove(this.car.root);
      }
      this.car = modules.car ?? null;
      if (this.car?.root) {
        this.roadGroup.add(this.car.root);
        this.cameraController.setMechanicsAnchors(this.car.getMechanicsPoints());
      }
    }
    if (modules.venue !== undefined) {
      if (this.venue?.root && this.venue.root.parent === this.roadGroup) {
        this.roadGroup.remove(this.venue.root);
      }
      this.venue = modules.venue ?? null;
      if (this.venue?.root) {
        this.roadGroup.add(this.venue.root);
      }
    }
    if (modules.fx !== undefined) {
      if (this.fx?.root && this.fx.root.parent === this.roadGroup) {
        this.roadGroup.remove(this.fx.root);
      }
      this.fx = modules.fx ?? null;
      if (this.fx?.root) {
        this.roadGroup.add(this.fx.root);
      }
      if (this.materials && this.fx) {
        this.materials.setBrakeGlowHook(this.fx.getBrakeGlowHook());
      }
    }
    if (modules.postProcessing !== undefined) {
      this.postProcessing = modules.postProcessing ?? null;
      this.postProcessing?.setQualityPreset(this.qualityPreset);
      this.postProcessing?.setSize(
        this.width,
        this.height,
        Math.min(this.baseDpr, getQualityDprCap(this.qualityPreset)),
      );
    }
  }

  async setRenderBackend(backend: RenderBackend): Promise<'webgpu' | 'webgl2'> {
    if (this.disposed) throw new Error('RendererEngine is disposed');
    const resolved = resolveBackendSelection(backend);
    if (backend === this.requestedBackend && resolved.selected === this.activeBackend) {
      return this.activeBackend;
    }
    this.requestedBackend = backend;

    const hadPostProcessing = Boolean(this.postProcessing);
    if (this.postProcessing) {
      this.postProcessing.dispose();
      this.postProcessing = null;
    }

    const oldRenderer = this.renderer;
    const oldDom = oldRenderer?.domElement;
    if (oldDom && oldDom.parentNode === this.container) {
      this.container.removeChild(oldDom);
    }
    RendererEngine.disposeRendererGracefully(oldRenderer);

    // Yield briefly in browser environments so Dawn/ANGLE surface teardown completes before creating the next context.
    if (typeof document !== 'undefined') {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const dpr = Math.min(this.baseDpr, getQualityDprCap(this.qualityPreset));
    const next = await RendererEngine.initRendererBackend(
      this.rendererFactory,
      backend,
      this.width,
      this.height,
      dpr,
    );
    this.renderer = next.renderer;
    this.activeBackend = next.activeBackend;
    if (
      this.renderer.domElement &&
      this.container &&
      typeof this.container.appendChild === 'function'
    ) {
      this.container.appendChild(this.renderer.domElement);
    }

    if (hadPostProcessing && this.renderer?.isWebGPURenderer) {
      this.postProcessing = createPostProcessingPipeline({
        renderer: this.renderer,
        scene: this.scene,
        camera: this.cameraController.camera,
        preset: this.qualityPreset,
        width: this.width,
        height: this.height,
        dpr: this.baseDpr,
        lifecycle: this.lifecycle,
        wheelRadiusM: this.currentConfig.spec.wheelRadius,
        tireWidthF: this.currentConfig.spec.tireWidthF,
        tireWidthR: this.currentConfig.spec.tireWidthR,
      });
    }

    return this.activeBackend;
  }

  setQualityPreset(preset: QualityPreset): void {
    this.qualityPreset = preset;
    const dpr = Math.min(this.baseDpr, getQualityDprCap(preset));
    this.renderer?.setPixelRatio?.(dpr);
    this.postProcessing?.setQualityPreset(preset);
    this.postProcessing?.setSize(this.width, this.height, dpr);
  }

  resize(width: number, height: number, dpr = this.baseDpr): void {
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.baseDpr = dpr;
    const effectiveDpr = Math.min(dpr, getQualityDprCap(this.qualityPreset));
    this.renderer?.setPixelRatio?.(effectiveDpr);
    this.renderer?.setSize?.(this.width, this.height, true);
    this.cameraController.setViewportSize(this.width, this.height);
    this.postProcessing?.setSize(this.width, this.height, effectiveDpr);
  }

  applyConfig(config: RigConfigV3): void {
    this.currentConfig = config;
    this.car?.updateDims(config.spec);
    if (this.car) {
      this.cameraController.setMechanicsAnchors(this.car.getMechanicsPoints());
    }
    this.cameraController.setVenue(config.condition.venue);
    this.venue?.applyVenue(config.condition.venue);
    this.applyView(config.view);
  }

  applyView(view: ViewV3): void {
    if (view.qualityPreset !== this.qualityPreset) {
      this.setQualityPreset(view.qualityPreset);
    }
    if (view.cameraMode !== this.cameraController.mode) {
      this.cameraController.setMode(view.cameraMode);
    }
    this.car?.applyView(view);
    this.venue?.applyView(view);
    this.fx?.applyView(view);
    if (this.materials && this.fx) {
      this.materials.setBrakeGlowHook(this.fx.getBrakeGlowHook());
    }
  }

  async renderFrame(
    frame: FrameView | FrameTelemetryInput | null,
    dtS: number,
    config: RigConfigV3,
  ): Promise<RenderFrameStats> {
    if (this.disposed) {
      throw new Error('RendererEngine is disposed');
    }

    this.currentConfig = config;
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.cameraController.setVenue(config.condition.venue);

    const applyPayload = (
      core: Float64Array,
      extension: Float64Array,
      seq: number,
      simTime: number,
    ): void => {
      this.lastFrameSeq = seq;
      this.lastSimTime = simTime;
      this.car?.applyFrame(core, extension, config);
      this.venue?.applyVenue(config.condition.venue);
      this.venue?.applyFrame(core, extension, config.spec);
      this.postProcessing?.updateContactShadows(core, config.view, config.condition.venue);

      const bx = core[5] ?? 0;
      const by = core[6] ?? 0.55;
      const bz = core[7] ?? 0;
      const qw = core[8] ?? 1;
      const qx = core[9] ?? 0;
      const qy = core[10] ?? 0;
      const qz = core[11] ?? 0;
      const sinyCosp = 2 * (qw * qy + qz * qx);
      const cosyCosp = 1 - 2 * (qy * qy + qz * qz);
      const yaw = Math.atan2(sinyCosp, cosyCosp);
      this.cameraController.setCarPose([bx, by, bz], yaw);
    };

    if (frame) {
      if ('read' in frame && typeof frame.read === 'function') {
        frame.read((core, extension) => {
          applyPayload(core, extension, frame.frameSeq, frame.simTime);
          this.fx?.update(
            { frameSeq: frame.frameSeq, simTime: frame.simTime, core, extension },
            dtS,
            config,
            this.car?.fxAnchors,
          );
        });
      } else {
        const snapshot = frame as FrameTelemetryInput;
        applyPayload(snapshot.core, snapshot.extension, snapshot.frameSeq, snapshot.simTime);
        this.fx?.update(snapshot, dtS, config, this.car?.fxAnchors);
      }
    }

    this.cameraController.update(dtS);

    if (this.postProcessing) {
      await this.postProcessing.render(this.scene, this.cameraController.camera);
    } else if (typeof this.renderer.renderAsync === 'function') {
      await this.renderer.renderAsync(this.scene, this.cameraController.camera);
    } else {
      this.renderer.render(this.scene, this.cameraController.camera);
    }

    const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const timing = this.postProcessing?.getTimingStats();
    const infoRender = this.renderer?.info?.render;

    this.lastStats = {
      frameSeq: this.lastFrameSeq,
      simTime: this.lastSimTime,
      backend: this.activeBackend,
      qualityPreset: this.qualityPreset,
      drawCalls:
        typeof infoRender?.calls === 'number'
          ? infoRender.calls
          : this.getVisibleDrawCallCount(),
      triangles: typeof infoRender?.triangles === 'number' ? infoRender.triangles : 0,
      gpuFrameMs: timing?.gpuFrameMs ?? null,
      cpuFrameMs: timing?.cpuSubmitMs ?? Math.max(0, t1 - t0),
      fxStats: this.fx?.getStats() ?? DEFAULT_FX_STATS,
      lifecycle: this.lifecycle.getStats(),
    };
    return this.lastStats;
  }

  getStats(): RenderFrameStats {
    return {
      ...this.lastStats,
      lifecycle: this.lifecycle.getStats(),
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    this.fx?.dispose();
    this.postProcessing?.dispose();
    this.venue?.dispose();
    this.car?.dispose();
    this.materials?.dispose();
    this.cameraController.dispose();
    this.studioEnv.dispose();
    this.assets.dispose();
    this.lifecycle.dispose();

    const dom = this.renderer?.domElement;
    if (dom && dom.parentNode === this.container) {
      this.container.removeChild(dom);
    }
    RendererEngine.disposeRendererGracefully(this.renderer);
  }
}

export async function createRendererEngine(
  options: RendererEngineCreateOptions,
): Promise<RendererEngine> {
  return RendererEngine.create(options);
}
