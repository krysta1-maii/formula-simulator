import {
  FRAME_PAIR_WORD_COUNT,
  FS01_REPLAY_MAX_UNCOMPRESSED_BYTES,
  PROTOCOL_ERROR_CODES,
  PROTOCOL_VERSION,
  ProtocolException,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  decodeEpisodeBundle,
  decodeReplayContainer,
  detectReplayContainerFormat,
  hasActiveExcitation,
  validateEpisodeCancelRequest,
  validateEpisodeDecodeReplayRequest,
  validateEpisodeExportReplayRequest,
  validateEpisodeSolveRequest,
  validateFeasibilityEvalRequest,
  validateFeasibilityReport,
  validatePhysicsInput,
  validateSelfTestReport,
  validateSweepRequest,
  validateSweepResult,
  type BackendReady,
  type EpisodeCancelAck,
  type EpisodeProgressChunk,
  type EpisodeSolveComplete,
  type EpisodeSolveRequest,
  type FeasibilityEvalRequest,
  type FeasibilityReportV1,
  type PhysicsInputV1,
  type ProtocolErrorCode,
  type ReplayExportResult,
  type SelfTestReport,
  type Sha256Hex,
  type StepHz,
  type SweepCancelAck,
  type SweepCellEvent,
  type SweepEventSink,
  type SweepRequest,
  type SweepResult,
  type WorkerInitPayload,
  type WorkerRequest,
} from '@fs01/protocol';
import type { PhysicsWorkerAdapter } from '../worker-runtime';
import {
  assertReplayWithinUncompressedLimit,
  compressDeterministicGzip,
  decodeReplayContainerBytes,
  formatTelemetrySeriesCsv,
  readReplayHeaderMeta,
} from './replay-codec';
import * as generatedBindings from '../../../../../crates/fs01-wasm/pkg/fs01_wasm_bg.js';

const GENERATED_WASM_URL = new URL(
  '../../../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm',
  import.meta.url,
);
const GENERATED_IMPORT_MODULE = './fs01_wasm_bg.js';

export interface WasmBindings {
  readonly memory: WebAssembly.Memory;
  init(): number;
  evaluate_feasibility_and_slices(requestJson: string): string;
  compute_input_hash(inputJson: string, stepHz?: number | null, seed?: number | null): string;
  create_episode_job(requestJson: string): number;
  step_episode_job(
    jobId: number,
    chunkSamples: number,
    outFrames?: Float64Array | null,
    outTelemetry?: Float64Array | null,
  ): string;
  finish_episode_job(jobId: number): Uint8Array;
  cancel_episode_job(jobId: number): boolean;
  export_episode_replay(requestJson: string): Uint8Array;
  decode_replay_to_episode_bundle(
    bytes: Uint8Array | number[],
    episodeEpoch: number,
    fileName?: string | null,
  ): Uint8Array;
  run_self_tests(inputJson: string, stepHz?: number | null, seed?: number | null): string;
  run_sweep(requestJson: string): string;
  sweep_template(requestJson: string, inputHash?: string | null): string;
  prepare_sweep_grid(requestJson: string, inputHash?: string | null): number;
  run_sweep_cell_into(gridHandle: number, cellIndex: number, out: Float64Array): number;
  dispose_sweep_grid(gridHandle: number): boolean;
  cancel_sweep(runId: string): boolean;
  run_preset_comparison(requestJson: string): Uint8Array;
}

interface GeneratedBindings extends WasmBindings {
  __wbg_set_wasm(exports: WebAssembly.Exports): void;
}

export interface WasmPhysicsAdapterOptions {
  loadBindings?: () => Promise<WasmBindings>;
}

export interface WasmPhysicsAdapter extends PhysicsWorkerAdapter {
  evaluateFeasibility(request: FeasibilityEvalRequest): FeasibilityReportV1;
  computeInputHash(input: PhysicsInputV1, stepHz?: StepHz, seed?: number): Sha256Hex;
  sweepTemplate(request: SweepRequest, inputHash?: Sha256Hex | null): SweepResult;
  requestSweepCancellation(runId: string): void;
  setSweepEventSink(sink: SweepEventSink | null): void;
  isEpisodeSolving(): boolean;
  requestEpisodeCancellation(episodeEpoch: number): void;
  requestEpisodePreemption(nextEpisodeEpoch: number): void;
  setEpisodeProgressSink(sink: ((requestId: string, chunk: EpisodeProgressChunk) => void) | null): void;
  runPresetComparisonBinary(requestJson: string): ArrayBuffer;
  dispose(): void;
}

const generated = generatedBindings as unknown as GeneratedBindings;
let productionBindings: Promise<WasmBindings> | null = null;
let precompiledWasmModule: WebAssembly.Module | null = null;
let compiledModulePromise: Promise<WebAssembly.Module> | null = null;

export function setPrecompiledWasmModule(module: WebAssembly.Module): void {
  precompiledWasmModule = module;
}

async function finishInstantiate(instance: WebAssembly.Instance): Promise<WasmBindings> {
  const exports = instance.exports as WebAssembly.Exports & { __wbindgen_start(): void };
  const memory = exports.memory;
  if (!(memory instanceof WebAssembly.Memory)) {
    throw new Error('fs01-wasm does not export its WebAssembly.Memory');
  }
  generated.__wbg_set_wasm(exports);
  exports.__wbindgen_start();
  const bindings = Object.create(generated) as WasmBindings;
  Object.defineProperty(bindings, 'memory', { value: memory, enumerable: true });
  return bindings;
}

export async function instantiateWasmModule(module: WebAssembly.Module): Promise<WasmBindings> {
  try {
    const imports = {
      [GENERATED_IMPORT_MODULE]: generated,
    } as unknown as WebAssembly.Imports;
    const instance = await WebAssembly.instantiate(module, imports);
    return await finishInstantiate(instance);
  } catch (error) {
    throw toProtocolException(error, 'E_WASM_INIT', 'instantiate');
  }
}

export async function instantiateWasmBindings(bytes: BufferSource): Promise<WasmBindings> {
  try {
    const imports = {
      [GENERATED_IMPORT_MODULE]: generated,
    } as unknown as WebAssembly.Imports;
    const { instance } = await WebAssembly.instantiate(bytes, imports);
    return await finishInstantiate(instance);
  } catch (error) {
    throw toProtocolException(error, 'E_WASM_INIT', 'instantiate');
  }
}

async function loadCompiledProductionModule(): Promise<WebAssembly.Module> {
  const response = await fetch(GENERATED_WASM_URL);
  if (!response.ok) {
    throw new Error(`WASM fetch failed with HTTP ${response.status}`);
  }
  if (typeof WebAssembly.compileStreaming === 'function') {
    try {
      return await WebAssembly.compileStreaming(response.clone());
    } catch {
    }
  }
  return await WebAssembly.compile(await response.arrayBuffer());
}

export function compileProductionWasmModule(): Promise<WebAssembly.Module> {
  if (!compiledModulePromise) {
    compiledModulePromise = loadCompiledProductionModule().catch((error) => {
      compiledModulePromise = null;
      throw toProtocolException(error, 'E_WASM_INIT', 'compile');
    });
  }
  return compiledModulePromise;
}

async function loadProductionBindings(): Promise<WasmBindings> {
  try {
    if (precompiledWasmModule) {
      return await instantiateWasmModule(precompiledWasmModule);
    }
    const module = await compileProductionWasmModule();
    return await instantiateWasmModule(module);
  } catch (error) {
    throw toProtocolException(error, 'E_WASM_INIT', 'load');
  }
}

export function getProductionBindings(): Promise<WasmBindings> {
  if (!productionBindings) {
    productionBindings = loadProductionBindings();
    void productionBindings.catch(() => {
      productionBindings = null;
    });
  }
  return productionBindings;
}

export function decodeSweepResultJson(json: string): SweepResult {
  const raw = parseJson<SweepResult & {
    metrics: Array<{ metric: SweepResult['metrics'][number]['metric']; values: unknown }>;
    cellStatus: unknown;
  }>(json);
  return validateSweepResult({
    ...raw,
    metrics: raw.metrics.map((metric, index) => ({
      metric: metric.metric,
      values: Float64Array.from(metricValues(metric.values, `sweep.metrics[${index}].values`)),
    })),
    cellStatus: Uint16Array.from(numericArray(raw.cellStatus, 'sweep.cellStatus')),
    cellTrim: raw.cellTrim.map((trim, index) => ({
      achievedLatG: losslessF64(trim.achievedLatG, `sweep.cellTrim[${index}].achievedLatG`),
      maxLatG: losslessF64(trim.maxLatG, `sweep.cellTrim[${index}].maxLatG`),
      limitAxle: trim.limitAxle,
    })),
  });
}

export function createWasmPhysicsAdapter(options: WasmPhysicsAdapterOptions = {}): WasmPhysicsAdapter {
  return new RealWasmPhysicsAdapter(options.loadBindings ?? getProductionBindings);
}

class RealWasmPhysicsAdapter implements WasmPhysicsAdapter {
  private readonly loadBindings: () => Promise<WasmBindings>;
  private bindings: WasmBindings | null = null;
  private initData: WorkerInitPayload | null = null;
  private memory: WebAssembly.Memory | null = null;
  private memoryBuffer: ArrayBuffer | null = null;
  private memoryView: Uint8Array | null = null;
  private initializing = false;
  private activeSweep: { runId: string; controller: AbortController } | null = null;
  private sweepEventSink: SweepEventSink | null = null;
  private readonly cooperativeCancellations = new Set<string>();
  private readonly pendingSweepCancellations = new Set<string>();
  private readonly queuedSweepCancellations = new Set<string>();
  private readonly preparedGridHandles = new Map<string, number>();
  private gridSequence = 0;
  private cellScratch: Float64Array | null = null;
  private episodeProgressSink: ((requestId: string, chunk: EpisodeProgressChunk) => void) | null = null;
  private activeEpisode: {
    episodeEpoch: number;
    jobId: number;
    controller: AbortController;
    consumed: boolean;
  } | null = null;
  private latestRequestedEpisodeEpoch = -1;
  private readonly preCancelledEpisodeEpochs = new Set<number>();
  private readonly abortedActiveEpisodeEpochs = new Set<number>();
  private readonly preemptedEpisodeEpochs = new Set<number>();

  constructor(loadBindings: () => Promise<WasmBindings>) {
    this.loadBindings = loadBindings;
  }

  async initialize(init: WorkerInitPayload): Promise<BackendReady> {
    if (this.initializing || this.bindings !== null) {
      throw new ProtocolException('E_BUSY', 'WASM adapter is already initialized');
    }
    this.initializing = true;
    try {
      const bindings = await this.loadBindings();
      this.trackMemory(bindings, 'init', false);
      const protocolVersion = this.call(bindings, 'init', false, () => bindings.init());
      if (protocolVersion !== PROTOCOL_VERSION || init.protocolVersion !== protocolVersion) {
        throw new ProtocolException(
          'E_PROTOCOL_VERSION',
          `WASM protocol ${protocolVersion} does not match Worker protocol ${PROTOCOL_VERSION}`,
        );
      }
      this.bindings = bindings;
      this.initData = init;
      return {
        protocolVersion: PROTOCOL_VERSION,
        sessionId: init.sessionId,
        epoch: init.epoch,
        backend: 'wasm-worker',
        capabilities: {
          sharedTransport: typeof SharedArrayBuffer !== 'undefined',
          transferableTransport: true,
          nativeSweep: false,
          workerPoolSweep: true,
          maxSweepWorkers: 4,
        },
      };
    } catch (error) {
      this.bindings = null;
      this.initData = null;
      this.clearMemoryTracking();
      throw toProtocolException(error, 'E_WASM_INIT', 'initialize', init.sessionId);
    } finally {
      this.initializing = false;
    }
  }

  evaluateFeasibility(request: FeasibilityEvalRequest): FeasibilityReportV1 {
    const validated = validateFeasibilityEvalRequest(request);
    const bindings = this.requireBindings();
    try {
      const rawJson = this.call(bindings, 'evaluate_feasibility_and_slices', false, () =>
        bindings.evaluate_feasibility_and_slices(JSON.stringify(validated)));
      return validateFeasibilityReport(parseJson<FeasibilityReportV1>(rawJson));
    } catch (error) {
      throw toProtocolException(error, 'E_INTERNAL', 'evaluate_feasibility_and_slices', this.initData?.sessionId);
    }
  }

  computeInputHash(input: PhysicsInputV1, stepHz?: StepHz, seed?: number): Sha256Hex {
    const validated = validatePhysicsInput(input);
    const bindings = this.requireBindings();
    const effectiveStepHz = stepHz ?? this.initData?.stepHz ?? 500;
    const effectiveSeed = seed ?? this.initData?.seed ?? 0;
    try {
      return this.call(bindings, 'compute_input_hash', false, () =>
        bindings.compute_input_hash(JSON.stringify(validated), effectiveStepHz, effectiveSeed));
    } catch (error) {
      throw toProtocolException(error, 'E_INTERNAL', 'compute_input_hash', this.initData?.sessionId);
    }
  }

  sweepTemplate(request: SweepRequest, inputHash?: Sha256Hex | null): SweepResult {
    const validated = validateSweepRequest(request);
    const bindings = this.requireBindings();
    try {
      const json = this.call(bindings, 'sweep_template', false, () =>
        bindings.sweep_template(JSON.stringify(validated), inputHash ?? null));
      return decodeSweepResultJson(json);
    } catch (error) {
      throw toProtocolException(error, 'E_SWEEP_INVALID', 'sweep_template', this.initData?.sessionId);
    }
  }

  requestSweepCancellation(runId: string): void {
    if (!runId) return;
    if (this.activeSweep?.runId === runId) {
      this.activeSweep.controller.abort();
      this.rememberSweepId(this.cooperativeCancellations, runId);
      return;
    }
    this.rememberSweepId(this.pendingSweepCancellations, runId);
    this.rememberSweepId(this.queuedSweepCancellations, runId);
  }

  setSweepEventSink(sink: SweepEventSink | null): void {
    this.sweepEventSink = sink;
  }

  isEpisodeSolving(): boolean {
    return this.activeEpisode !== null;
  }

  setEpisodeProgressSink(sink: ((requestId: string, chunk: EpisodeProgressChunk) => void) | null): void {
    this.episodeProgressSink = sink;
  }

  requestEpisodeCancellation(episodeEpoch: number): void {
    if (this.activeEpisode && this.activeEpisode.episodeEpoch === episodeEpoch) {
      this.rememberEpoch(this.abortedActiveEpisodeEpochs, episodeEpoch);
      this.activeEpisode.controller.abort();
      return;
    }
    if (episodeEpoch >= this.latestRequestedEpisodeEpoch) {
      this.rememberEpoch(this.preCancelledEpisodeEpochs, episodeEpoch);
    }
  }

  requestEpisodePreemption(nextEpisodeEpoch: number): void {
    if (nextEpisodeEpoch > this.latestRequestedEpisodeEpoch) {
      this.latestRequestedEpisodeEpoch = nextEpisodeEpoch;
    }
    if (this.activeEpisode && this.activeEpisode.episodeEpoch < nextEpisodeEpoch) {
      this.rememberEpoch(this.preemptedEpisodeEpochs, this.activeEpisode.episodeEpoch);
      this.activeEpisode.controller.abort();
    }
  }

  runPresetComparisonBinary(requestJson: string): ArrayBuffer {
    const bindings = this.requireBindings();
    try {
      const raw = this.call(bindings, 'run_preset_comparison', false, () =>
        bindings.run_preset_comparison(requestJson));
      return raw.slice().buffer;
    } catch (error) {
      throw toProtocolException(error, 'E_INTERNAL', 'run_preset_comparison', this.initData?.sessionId);
    }
  }

  execute(request: WorkerRequest): unknown | Promise<unknown> {
    try {
      const result = this.executeValid(request);
      if (result instanceof Promise) {
        return result.catch((error) => {
          throw toProtocolException(error, 'E_INTERNAL', request.type, this.initData?.sessionId, request.requestId);
        });
      }
      return result;
    } catch (error) {
      throw toProtocolException(error, 'E_INTERNAL', request.type, this.initData?.sessionId, request.requestId);
    }
  }

  dispose(): void {
    const bindings = this.bindings;
    this.bindings = null;
    this.initData = null;
    this.activeSweep?.controller.abort();
    this.activeSweep = null;
    this.sweepEventSink = null;
    if (this.activeEpisode) {
      const activeEp = this.activeEpisode;
      this.activeEpisode = null;
      activeEp.controller.abort();
      if (bindings && !activeEp.consumed) {
        activeEp.consumed = true;
        try {
          bindings.cancel_episode_job(activeEp.jobId);
        } catch {
        }
      }
    }
    this.latestRequestedEpisodeEpoch = -1;
    this.preCancelledEpisodeEpochs.clear();
    this.abortedActiveEpisodeEpochs.clear();
    this.preemptedEpisodeEpochs.clear();
    this.episodeProgressSink = null;
    this.cooperativeCancellations.clear();
    this.pendingSweepCancellations.clear();
    this.queuedSweepCancellations.clear();
    const gridHandles = [...this.preparedGridHandles.values()];
    this.preparedGridHandles.clear();
    this.cellScratch = null;
    if (bindings) {
      for (const gridHandle of gridHandles) {
        try {
          bindings.dispose_sweep_grid(gridHandle);
        } catch {
        }
      }
    }
    this.clearMemoryTracking();
  }

  private executeValid(request: WorkerRequest): unknown {
    const bindings = this.requireBindings();
    switch (request.type) {
      case 'evaluateFeasibility':
        return this.evaluateFeasibility(request.payload as FeasibilityEvalRequest);
      case 'episodeSolve':
        return this.solveEpisode(request, bindings);
      case 'episodeCancel':
        return this.cancelEpisode(request);
      case 'episodeDecodeReplay':
        return this.decodeReplayEpisode(request, bindings);
      case 'episodeExportReplay':
        return this.exportEpisodeReplay(request, bindings);
      case 'selfTests':
        return this.runSelfTests(request, bindings);
      case 'sweepStart':
        return this.startCooperativeSweep(request, bindings);
      case 'sweepCancel':
        return this.cancelSweepRequest(request, bindings);
      case 'sweepGridPrepare':
        return this.prepareSweepGridFast(request, bindings);
      case 'sweepCellFast':
        return this.executeSweepCellFast(request, bindings);
      case 'sweepGridDispose':
        return this.disposeSweepGridFast(request, bindings);
      default:
        throw new ProtocolException(
          'E_BAD_MESSAGE',
          `${request.type} is handled by the Worker runtime, not the WASM adapter`,
        );
    }
  }

  private runSelfTests(request: WorkerRequest, bindings: WasmBindings): SelfTestReport {
    const payload = record(request.payload, 'selfTests');
    const input = validatePhysicsInput(payload.input, 'selfTests.input');
    const stepHz = this.initData?.stepHz ?? 500;
    const seed = this.initData?.seed ?? 0;
    const started = performance.now();
    const rawJson = this.call(bindings, 'run_self_tests', false, () =>
      bindings.run_self_tests(JSON.stringify(input), stepHz, seed));
    const parsed = parseJson<SelfTestReport>(rawJson);
    const durationMs = Math.max(0, performance.now() - started);
    return validateSelfTestReport({ ...parsed, durationMs });
  }

  private solveEpisode(
    request: WorkerRequest,
    bindings: WasmBindings,
  ): Promise<EpisodeSolveComplete | EpisodeCancelAck> {
    const solveReq = validateEpisodeSolveRequest(request.payload);
    const requestId = requiredRequestId(request);
    const preCancelled = this.preCancelledEpisodeEpochs.delete(solveReq.episodeEpoch);
    if (solveReq.episodeEpoch < this.latestRequestedEpisodeEpoch || preCancelled) {
      if (preCancelled) {
        this.rememberEpoch(this.abortedActiveEpisodeEpochs, solveReq.episodeEpoch);
      }
      return Promise.resolve({ episodeEpoch: solveReq.episodeEpoch, cancelled: true });
    }
    if (solveReq.episodeEpoch > this.latestRequestedEpisodeEpoch) {
      this.latestRequestedEpisodeEpoch = solveReq.episodeEpoch;
    }
    const isDynamic = hasActiveExcitation(solveReq.excitation);
    const chunkSamples = solveReq.chunkSamples ?? 64;
    const jobId = this.call(bindings, 'create_episode_job', false, () =>
      bindings.create_episode_job(JSON.stringify(solveReq)));
    const active = {
      episodeEpoch: solveReq.episodeEpoch,
      jobId,
      controller: new AbortController(),
      consumed: false,
    };
    this.activeEpisode = active;
    return this.performEpisodeSolve(requestId, solveReq, isDynamic, chunkSamples, bindings, active);
  }

  private async performEpisodeSolve(
    requestId: string,
    solveReq: EpisodeSolveRequest,
    isDynamic: boolean,
    chunkSamples: number,
    bindings: WasmBindings,
    active: { episodeEpoch: number; jobId: number; controller: AbortController; consumed: boolean },
  ): Promise<EpisodeSolveComplete | EpisodeCancelAck> {
    const started = performance.now();
    let done = false;
    let anyDiverged = false;
    try {
      while (!done) {
        if (active.controller.signal.aborted) {
          this.cancelActiveEpisodeJob(bindings, active);
          return { episodeEpoch: solveReq.episodeEpoch, cancelled: true };
        }
        if (!isDynamic) {
          const stepJson = this.call(bindings, 'step_episode_job', false, () =>
            bindings.step_episode_job(active.jobId, 1, null, null));
          const step = parseJson<EpisodeStepJson>(stepJson);
          if (step.diverged) anyDiverged = true;
          done = step.done;
        } else {
          const sink = this.episodeProgressSink;
          const framesOut = sink ? new Float64Array(chunkSamples * FRAME_PAIR_WORD_COUNT) : null;
          const telemetryOut = sink ? new Float64Array(chunkSamples * TELEMETRY_SAMPLE_V6_WORD_COUNT) : null;
          const stepJson = this.call(bindings, 'step_episode_job', false, () =>
            bindings.step_episode_job(active.jobId, chunkSamples, framesOut, telemetryOut));
          const step = parseJson<EpisodeStepJson>(stepJson);
          if (step.diverged) anyDiverged = true;
          done = step.done;
          if (sink && step.chunkSampleCount > 0 && framesOut && telemetryOut) {
            const fullChunk = step.chunkSampleCount === chunkSamples;
            const framesBuffer = fullChunk
              ? framesOut.buffer
              : framesOut.slice(0, step.chunkSampleCount * FRAME_PAIR_WORD_COUNT).buffer;
            const telemetryBuffer = fullChunk
              ? telemetryOut.buffer
              : telemetryOut.slice(0, step.chunkSampleCount * TELEMETRY_SAMPLE_V6_WORD_COUNT).buffer;
            sink(requestId, {
              episodeEpoch: step.episodeEpoch,
              trackIndex: step.trackIndex,
              trackId: step.trackId,
              startSampleIndex: step.startSampleIndex,
              chunkSampleCount: step.chunkSampleCount,
              solvedSampleCount: step.solvedSampleCount,
              totalSampleCount: step.totalSampleCount,
              progress: step.progress,
              framesBuffer,
              telemetryBuffer,
            });
          }
          if (!done) {
            await yieldToMessageLoop();
          }
        }
      }

      if (active.controller.signal.aborted) {
        this.cancelActiveEpisodeJob(bindings, active);
        return { episodeEpoch: solveReq.episodeEpoch, cancelled: true };
      }

      active.consumed = true;
      const raw = this.call(bindings, 'finish_episode_job', false, () =>
        bindings.finish_episode_job(active.jobId));
      const bundleBuffer = raw.slice().buffer;
      return {
        episodeEpoch: solveReq.episodeEpoch,
        status: anyDiverged ? 'partial_diverged' : 'ready',
        bundleBuffer,
        solveDurationMs: Math.max(0, performance.now() - started),
      };
    } finally {
      if (!active.consumed) {
        this.cancelActiveEpisodeJob(bindings, active);
      }
      if (this.activeEpisode === active) {
        this.activeEpisode = null;
      }
      this.preemptedEpisodeEpochs.delete(solveReq.episodeEpoch);
    }
  }

  private cancelActiveEpisodeJob(
    bindings: WasmBindings,
    active: { jobId: number; consumed: boolean },
  ): void {
    if (active.consumed) return;
    active.consumed = true;
    try {
      this.call(bindings, 'cancel_episode_job', false, () => bindings.cancel_episode_job(active.jobId));
    } catch {
    }
  }

  private cancelEpisode(request: WorkerRequest): EpisodeCancelAck {
    const cancelReq = validateEpisodeCancelRequest(request.payload);
    if (this.activeEpisode && this.activeEpisode.episodeEpoch === cancelReq.episodeEpoch) {
      this.activeEpisode.controller.abort();
      this.abortedActiveEpisodeEpochs.delete(cancelReq.episodeEpoch);
      return { episodeEpoch: cancelReq.episodeEpoch, cancelled: true };
    }
    const wasAbortedActive = this.abortedActiveEpisodeEpochs.delete(cancelReq.episodeEpoch)
      || this.preemptedEpisodeEpochs.delete(cancelReq.episodeEpoch);
    if (wasAbortedActive) {
      return { episodeEpoch: cancelReq.episodeEpoch, cancelled: true };
    }
    if (cancelReq.episodeEpoch >= this.latestRequestedEpisodeEpoch) {
      this.rememberEpoch(this.preCancelledEpisodeEpochs, cancelReq.episodeEpoch);
    }
    return { episodeEpoch: cancelReq.episodeEpoch, cancelled: false };
  }

  private async decodeReplayEpisode(
    request: WorkerRequest,
    bindings: WasmBindings,
  ): Promise<EpisodeSolveComplete> {
    const req = validateEpisodeDecodeReplayRequest(request.payload);
    const started = performance.now();
    const bytes = new Uint8Array(req.data);
    const format = detectReplayContainerFormat(bytes);
    if (format === 'unknown') {
      throw new ProtocolException(
        'E_REPLAY_INCOMPATIBLE',
        'Unrecognized replay container magic (expected FS01RPL6 or RFC 1952 gzip)',
      );
    }
    let rawBytes: Uint8Array;
    if (format === 'raw') {
      if (bytes.byteLength > FS01_REPLAY_MAX_UNCOMPRESSED_BYTES) {
        throw new ProtocolException(
          'E_REPLAY_INCOMPATIBLE',
          `Raw replay payload exceeds maximum limit of ${FS01_REPLAY_MAX_UNCOMPRESSED_BYTES} bytes`,
        );
      }
      rawBytes = bytes;
    } else {
      rawBytes = await decodeReplayContainerBytes(req.data);
    }
    const fs02 = this.call(bindings, 'decode_replay_to_episode_bundle', false, () =>
      bindings.decode_replay_to_episode_bundle(rawBytes, req.episodeEpoch, req.fileName ?? null));
    const bundleBuffer = fs02.slice().buffer;
    const decoded = decodeEpisodeBundle(bundleBuffer);
    const anyDiverged = decoded.tracks.some((track) => track.divergedAtSample !== null);
    return {
      episodeEpoch: decoded.episodeEpoch,
      status: anyDiverged ? 'partial_diverged' : 'ready',
      bundleBuffer,
      solveDurationMs: Math.max(0, performance.now() - started),
    };
  }

  private async exportEpisodeReplay(
    request: WorkerRequest,
    bindings: WasmBindings,
  ): Promise<ReplayExportResult> {
    const req = validateEpisodeExportReplayRequest(request.payload);
    const requestJson = JSON.stringify({
      input: req.input,
      stepHz: req.stepHz,
      seed: req.seed,
      format: 'fs01replay',
      compression: 'none',
      appVersion: req.appVersion ?? '0.12.1',
      createdAt: req.createdAt ?? new Date().toISOString(),
    });
    const rawBytes = this.call(bindings, 'export_episode_replay', false, () =>
      bindings.export_episode_replay(requestJson));
    assertReplayWithinUncompressedLimit(rawBytes);

    if (req.format === 'csv') {
      const container = decodeReplayContainer(rawBytes.slice().buffer);
      const track = container.bundle.tracks[0]!;
      const data = formatTelemetrySeriesCsv(track.telemetryF64, track.sampleCount);
      return {
        format: 'csv',
        compression: 'none',
        mimeType: 'text/csv;charset=utf-8',
        suggestedFileName: 'fs01-replay.csv',
        byteLength: data.byteLength,
        sampleCount: track.sampleCount,
        inputHash: container.header.inputHash,
        data,
      };
    }

    const header = readReplayHeaderMeta(rawBytes);
    const data = req.compression === 'gzip'
      ? await compressDeterministicGzip(rawBytes)
      : rawBytes.slice().buffer;
    return {
      format: 'fs01replay',
      compression: req.compression,
      mimeType: 'application/octet-stream',
      suggestedFileName: 'fs01-replay.fs01replay',
      byteLength: data.byteLength,
      sampleCount: header.sampleCount,
      inputHash: header.inputHash,
      data,
    };
  }

  private startCooperativeSweep(
    request: WorkerRequest,
    bindings: WasmBindings,
  ): Promise<SweepResult> {
    if (this.activeSweep) {
      throw new ProtocolException('E_BUSY', 'A cooperative sweep is already active');
    }
    const sweepReq = validateSweepRequest(request.payload);
    const requestJson = JSON.stringify(sweepReq);
    const result = decodeSweepResultJson(
      this.call(bindings, 'sweep_template', false, () => bindings.sweep_template(requestJson, null)),
    );
    const preCancelled = this.pendingSweepCancellations.delete(sweepReq.runId);
    const queuedCancelInFlight = this.queuedSweepCancellations.delete(sweepReq.runId);
    this.cooperativeCancellations.delete(sweepReq.runId);
    if (preCancelled) {
      if (queuedCancelInFlight) {
        this.rememberSweepId(this.cooperativeCancellations, sweepReq.runId);
      }
      return Promise.resolve(result);
    }
    const gridHandle = this.call(bindings, 'prepare_sweep_grid', false, () =>
      bindings.prepare_sweep_grid(requestJson, result.inputHash));
    const active = { runId: sweepReq.runId, controller: new AbortController() };
    this.activeSweep = active;
    return this.performCooperativeSweep(sweepReq, gridHandle, bindings, result, active);
  }

  private async performCooperativeSweep(
    request: SweepRequest,
    gridHandle: number,
    bindings: WasmBindings,
    result: SweepResult,
    active: { runId: string; controller: AbortController },
  ): Promise<SweepResult> {
    const total = request.axes[0].count * request.axes[1].count;
    const metricCount = request.metrics.length;
    const scratch = (this.cellScratch ??= new Float64Array(16));
    try {
      for (let cellIndex = 0; cellIndex < total; cellIndex += 1) {
        await yieldToMessageLoop();
        if (active.controller.signal.aborted) break;
        const written = this.call(bindings, 'run_sweep_cell_into', true, () =>
          bindings.run_sweep_cell_into(gridHandle, cellIndex, scratch));
        if (written < 4 + metricCount) {
          throw new ProtocolException('E_INTERNAL', `WASM cell ${cellIndex} returned insufficient scalars`);
        }
        const status = scratch[0]! as SweepCellEvent['status'];
        const achievedLatG = scratch[1]!;
        const maxLatG = scratch[2]!;
        const limitCode = scratch[3]!;
        const limitAxle = limitCode === 1 ? 'front' : limitCode === 2 ? 'rear' : null;
        result.cellStatus[cellIndex] = status;
        result.cellTrim[cellIndex] = { achievedLatG, maxLatG, limitAxle };
        const cellMetrics = new Array<number>(metricCount);
        for (let m = 0; m < metricCount; m += 1) {
          const val = scratch[4 + m]!;
          result.metrics[m]!.values[cellIndex] = val;
          cellMetrics[m] = val;
        }
        result.completedCount += 1;
        this.sweepEventSink?.onCell({
          runId: request.runId,
          cellIndex,
          metrics: cellMetrics,
          status,
        });
        this.sweepEventSink?.onProgress({
          runId: request.runId,
          completedCount: result.completedCount,
          total,
          lastCellIndex: cellIndex,
        });
      }
      result.status = active.controller.signal.aborted ? 'cancelled' : 'completed';
      result.error = null;
      return result;
    } finally {
      try {
        this.call(bindings, 'dispose_sweep_grid', false, () => bindings.dispose_sweep_grid(gridHandle));
      } catch {
      }
      if (this.activeSweep === active) this.activeSweep = null;
    }
  }

  private cancelSweepRequest(request: WorkerRequest, bindings: WasmBindings): SweepCancelAck {
    const payload = record(request.payload, 'sweepCancel');
    const runId = payload.runId;
    if (typeof runId !== 'string' || !runId) {
      throw new ProtocolException('E_BAD_MESSAGE', 'sweepCancel.runId must be a non-empty string');
    }
    this.queuedSweepCancellations.delete(runId);
    if (this.cooperativeCancellations.delete(runId)) {
      return { runId, cancelled: true };
    }
    if (this.activeSweep?.runId === runId) {
      this.activeSweep.controller.abort();
      return { runId, cancelled: true };
    }
    this.rememberSweepId(this.pendingSweepCancellations, runId);
    const cancelled = this.call(bindings, 'cancel_sweep', false, () => bindings.cancel_sweep(runId));
    return { runId, cancelled };
  }

  private prepareSweepGridFast(request: WorkerRequest, bindings: WasmBindings): { gridId: string } {
    const payload = record(request.payload, 'sweepGridPrepare');
    const sweepRequest = validateSweepRequest(payload.request);
    const inputHash = payload.inputHash;
    if (typeof inputHash !== 'string' || !inputHash) {
      throw new ProtocolException('E_SWEEP_INVALID', 'sweepGridPrepare requires a non-empty inputHash');
    }
    const gridHandle = this.call(bindings, 'prepare_sweep_grid', false, () =>
      bindings.prepare_sweep_grid(JSON.stringify(sweepRequest), inputHash));
    const gridId = `grid:${++this.gridSequence}`;
    this.preparedGridHandles.set(gridId, gridHandle);
    return { gridId };
  }

  private executeSweepCellFast(
    request: WorkerRequest,
    bindings: WasmBindings,
  ): { cellIndex: number; words: ArrayBuffer } {
    if (this.activeSweep) throw new ProtocolException('E_BUSY', 'A cooperative sweep is active');
    const payload = record(request.payload, 'sweepCellFast');
    const gridId = payload.gridId;
    const cellIndex = payload.cellIndex;
    if (typeof gridId !== 'string' || !gridId) {
      throw new ProtocolException('E_BAD_MESSAGE', 'sweepCellFast.gridId must be a non-empty string');
    }
    const gridHandle = this.preparedGridHandles.get(gridId);
    if (gridHandle === undefined) {
      throw new ProtocolException('E_NOT_READY', `Unknown prepared sweep grid: ${gridId}`);
    }
    if (!Number.isSafeInteger(cellIndex) || (cellIndex as number) < 0 || (cellIndex as number) > 0xffff_ffff) {
      throw new ProtocolException('E_SWEEP_INVALID', 'cellIndex must be a non-negative uint32 integer');
    }
    const cellCount = payload.cellCount === undefined ? 1 : payload.cellCount;
    if (!Number.isSafeInteger(cellCount) || (cellCount as number) < 1 || (cellCount as number) > 32) {
      throw new ProtocolException('E_SWEEP_INVALID', 'cellCount must be an integer in [1, 32]');
    }
    const count = cellCount as number;
    const baseCell = cellIndex as number;
    const scratch = (this.cellScratch ??= new Float64Array(16));
    const stride = this.call(bindings, 'run_sweep_cell_into', true, () =>
      bindings.run_sweep_cell_into(gridHandle, baseCell, scratch));
    if (count === 1) {
      return { cellIndex: baseCell, words: scratch.slice(0, stride).buffer };
    }
    const out = new Float64Array(count * stride);
    out.set(scratch.subarray(0, stride), 0);
    for (let offset = 1; offset < count; offset += 1) {
      const nextWritten = this.call(bindings, 'run_sweep_cell_into', true, () =>
        bindings.run_sweep_cell_into(gridHandle, baseCell + offset, scratch));
      if (nextWritten !== stride) {
        throw new ProtocolException('E_INTERNAL', 'inconsistent sweep cell scalar stride across batch');
      }
      out.set(scratch.subarray(0, stride), offset * stride);
    }
    return { cellIndex: baseCell, words: out.buffer };
  }

  private disposeSweepGridFast(request: WorkerRequest, bindings: WasmBindings): null {
    const payload = record(request.payload, 'sweepGridDispose');
    const gridId = payload.gridId;
    if (typeof gridId !== 'string' || !gridId) {
      throw new ProtocolException('E_BAD_MESSAGE', 'sweepGridDispose.gridId must be a non-empty string');
    }
    const gridHandle = this.preparedGridHandles.get(gridId);
    if (gridHandle !== undefined) {
      this.preparedGridHandles.delete(gridId);
      this.call(bindings, 'dispose_sweep_grid', false, () => bindings.dispose_sweep_grid(gridHandle));
    }
    return null;
  }

  private rememberEpoch(target: Set<number>, epoch: number): void {
    target.add(epoch);
    if (target.size > 64) {
      const oldest = target.values().next().value;
      if (typeof oldest === 'number') target.delete(oldest);
    }
  }

  private rememberSweepId(target: Set<string>, runId: string): void {
    target.add(runId);
    if (target.size > 64) {
      const oldest = target.values().next().value;
      if (typeof oldest === 'string') target.delete(oldest);
    }
  }

  private call<T>(
    bindings: WasmBindings,
    operation: string,
    hotPath: boolean,
    invoke: () => T,
  ): T {
    let result: T;
    try {
      result = invoke();
    } catch (error) {
      this.trackMemory(bindings, operation, hotPath);
      throw error;
    }
    this.trackMemory(bindings, operation, hotPath);
    return result;
  }

  private trackMemory(bindings: WasmBindings, operation: string, hotPath: boolean): void {
    const memory = bindings.memory;
    const buffer = memory.buffer;
    if (!this.memory || !this.memoryBuffer || !this.memoryView) {
      this.memory = memory;
      this.memoryBuffer = buffer;
      this.memoryView = new Uint8Array(buffer);
      return;
    }
    if (memory !== this.memory) {
      throw new ProtocolException('E_INTERNAL', 'WASM Memory object changed after initialization', {
        details: { operation },
      });
    }
    if (buffer === this.memoryBuffer && this.memoryView.buffer === buffer) return;
    const grew = buffer !== this.memoryBuffer;
    this.memoryBuffer = buffer;
    this.memoryView = new Uint8Array(buffer);
    if (grew && hotPath) {
      throw new ProtocolException(
        'E_INTERNAL',
        `WASM memory grew during hot-path ${operation}; session must stop`,
        { details: { operation, hotPath: true, byteLength: buffer.byteLength } },
      );
    }
  }

  private clearMemoryTracking(): void {
    this.memory = null;
    this.memoryBuffer = null;
    this.memoryView = null;
  }

  private requireBindings(): WasmBindings {
    if (!this.bindings || !this.initData) {
      throw new ProtocolException('E_NOT_READY', 'WASM adapter is not initialized');
    }
    return this.bindings;
  }
}

interface EpisodeStepJson {
  episodeEpoch: number;
  trackIndex: number;
  trackId: string;
  startSampleIndex: number;
  chunkSampleCount: number;
  solvedSampleCount: number;
  totalSampleCount: number;
  progress: number;
  done: boolean;
  diverged: boolean;
}

function requiredRequestId(request: WorkerRequest): string {
  if (!request.requestId) throw new ProtocolException('E_BAD_MESSAGE', 'Command requestId is required');
  return request.requestId;
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ProtocolException('E_BAD_MESSAGE', `${path} must be an object`);
  }
  return value as Record<string, unknown>;
}

function parseJson<T>(json: string): T {
  try {
    return JSON.parse(json, (_key, value: unknown) => {
      if (
        typeof value !== 'object'
        || value === null
        || Array.isArray(value)
        || !Object.prototype.hasOwnProperty.call(value, '$f64')
      ) {
        return value;
      }
      const tagged = value as Record<string, unknown>;
      if (Object.keys(tagged).length !== 1 || typeof tagged.$f64 !== 'string') {
        throw new ProtocolException('E_BAD_MESSAGE', 'Invalid WASM $f64 value');
      }
      switch (tagged.$f64) {
        case '-0': return -0;
        case 'NaN': return Number.NaN;
        case '+Infinity': return Number.POSITIVE_INFINITY;
        case '-Infinity': return Number.NEGATIVE_INFINITY;
        default: throw new ProtocolException('E_BAD_MESSAGE', `Unknown WASM $f64 tag: ${tagged.$f64}`);
      }
    }) as T;
  } catch (error) {
    if (error instanceof ProtocolException) throw error;
    throw new ProtocolException('E_INTERNAL', 'WASM returned invalid JSON', { cause: error });
  }
}

function numericArray(value: unknown, path: string): number[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'number')) {
    throw new ProtocolException('E_BAD_MESSAGE', `${path} must be a numeric array`);
  }
  return value as number[];
}

function metricValues(value: unknown, path: string): number[] {
  if (!Array.isArray(value)) {
    throw new ProtocolException('E_BAD_MESSAGE', `${path} must be an array`);
  }
  return value.map((item, index) => losslessF64(item, `${path}[${index}]`));
}

function losslessF64(value: unknown, path: string): number {
  if (typeof value === 'number') return value;
  if (value === null) return Number.NaN;
  throw new ProtocolException('E_BAD_MESSAGE', `${path} must be a number, null, or $f64 tag`);
}

function yieldToMessageLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export function formatWasmErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === 'object' && error !== null) {
    const candidate = error as { code?: unknown; message?: unknown; error?: unknown };
    if (typeof candidate.message === 'string' && candidate.message.length > 0) {
      return candidate.message;
    }
    if (typeof candidate.error === 'string' && candidate.error.length > 0) {
      return candidate.error;
    }
    if (typeof candidate.code === 'string' && candidate.code.length > 0) {
      return candidate.code;
    }
  }
  return String(error);
}

export function toWasmProtocolException(
  error: unknown,
  fallbackCode: ProtocolErrorCode,
  operation = 'wasm',
  sessionId?: string | null,
  requestId?: string | null,
): ProtocolException {
  return toProtocolException(error, fallbackCode, operation, sessionId, requestId);
}

function toProtocolException(
  error: unknown,
  fallbackCode: ProtocolErrorCode,
  operation: string,
  sessionId?: string | null,
  requestId?: string | null,
): ProtocolException {
  if (error instanceof ProtocolException) {
    if (
      (error.sessionId ?? sessionId) === error.sessionId
      && (error.requestId ?? requestId) === error.requestId
    ) {
      return error;
    }
    return new ProtocolException(error.code, error.message, {
      sessionId: error.sessionId ?? sessionId ?? null,
      requestId: error.requestId ?? requestId ?? null,
      fatal: error.fatal,
      details: error.details,
      cause: error,
    });
  }
  const candidate = typeof error === 'object' && error !== null
    ? (error as { code?: unknown; errorCode?: unknown; message?: unknown; fatal?: unknown; details?: unknown })
    : null;
  const wasmCode = typeof candidate?.code === 'string'
    ? candidate.code
    : (typeof candidate?.errorCode === 'string' ? candidate.errorCode : null);
  const supported = Boolean(
    wasmCode && (PROTOCOL_ERROR_CODES as readonly string[]).includes(wasmCode),
  );
  const code = supported ? (wasmCode as ProtocolErrorCode) : fallbackCode;
  const message = formatWasmErrorMessage(error);
  const suppliedDetails = typeof candidate?.details === 'object'
    && candidate.details !== null
    && !Array.isArray(candidate.details)
    ? (candidate.details as Record<string, unknown>)
    : {};
  return new ProtocolException(code, message, {
    sessionId: sessionId ?? null,
    requestId: requestId ?? null,
    ...(typeof candidate?.fatal === 'boolean' && supported ? { fatal: candidate.fatal } : {}),
    details: { ...suppliedDetails, operation, ...(wasmCode ? { wasmCode } : {}) },
    cause: error,
  });
}
