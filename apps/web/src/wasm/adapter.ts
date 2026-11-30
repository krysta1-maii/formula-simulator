import {
  CORE_FRAME_BYTE_LENGTH, FRAME_EXTENSION_BYTE_LENGTH, PROTOCOL_ERROR_CODES, ProtocolException,
  validateInputPatch, validateOpenReplayRequest, validateRevisionToken, validateSweepCellApplyRequest,
  validateSweepRequest,
  type BackendCommand, type BackendReady, type CommandAck, type ConfigAck, type ConfigWarning,
  type InputAck, type PhysicsInit, type ProtocolErrorCode, type ReplaySessionInfo,
  type RevisionToken, type RigConfigV3,
  type SweepRequestV1, type SweepResultV1, type TelemetrySnapshotV1, type TrimResponse, type WorkerRequest,
} from '@fs01/protocol';
import type { PhysicsWorkerAdapter } from '../worker-runtime';
// wasm-bindgen 0.2.130 exposes the internal setter only from this generated module.
// @ts-expect-error The generated internal JavaScript module has no declaration file.
import * as generatedBindings from '../../../../crates/fs01-wasm/pkg/fs01_wasm_bg.js';

const GENERATED_WASM_URL = new URL(
  '../../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm', import.meta.url,
);
const GENERATED_IMPORT_MODULE = './fs01_wasm_bg.js';

export interface WasmBindings {
  readonly memory: WebAssembly.Memory;
  init(): number;
  create_instance(configJson: string, stepHz: number, seed: number, recordReplay?: boolean): number;
  instance_info(handle: number): string;
  configure(handle: number, patchJson: string, geometryRevision: number, setupRevision: number): string;
  set_input(handle: number, patchJson: string): string;
  step(handle: number, substeps: number): number;
  plan_step(handle: number, frameDtSeconds: number): number;
  export_frame(handle: number, core: Float64Array, extension: Float64Array): number;
  trim(handle: number): string;
  capture_snapshot(handle: number): string;
  open_replay(handle: number, requestJson: string): string;
  seek_replay(handle: number, replaySessionId: string, sampleIndex: number): string;
  step_forward(handle: number, replaySessionId: string): string;
  step_backward(handle: number, replaySessionId: string): string;
  close_replay(handle: number, replaySessionId: string): string;
  reset(handle: number): string;
  resetDynamics(handle: number): string;
  sweep_apply(handle: number, applyJson: string): string;
  run_sweep(handle: number, requestJson: string): string;
  run_sweep_cell(handle: number, requestJson: string, cellIndex: number): string;
  sweep_template(handle: number, requestJson: string): string;
  sweep_template_detached(requestJson: string, physicsHash: string, experimentHash: string): string;
  run_sweep_cell_detached(
    requestJson: string, cellIndex: number, physicsHash: string, experimentHash: string,
  ): string;
  prepare_sweep_cell(handle: number, requestJson: string): boolean;
  prepare_sweep_cell_detached(requestJson: string, physicsHash: string, experimentHash: string): boolean;
  prepare_sweep_grid_detached(requestJson: string, physicsHash: string, experimentHash: string): number;
  run_sweep_cell_into(gridHandle: number, cellIndex: number, out: Float64Array): number;
  dispose_sweep_grid(gridHandle: number): boolean;
  register_sweep_result(
    handle: number, requestJson: string, runId: string,
    statusCode: number, completedCount: number, packedWords: Float64Array,
  ): boolean;
  cancel(runId: string): boolean;
  dispose(handle: number): boolean;
}

interface GeneratedBindings extends WasmBindings {
  __wbg_set_wasm(exports: WebAssembly.Exports): void;
}

interface WasmAck {
  effectiveStep: number;
  inputEventSeq: number;
  frameSeq: number;
  revisions: RevisionToken;
  physicsConfigHash: string;
  experimentConfigHash: string;
}

interface InstanceInfo {
  protocolVersion: number;
  handle: number;
  config: RigConfigV3;
  stepHz: number;
  seed: number;
  ack: WasmAck;
  warnings: ConfigWarning[];
}

export interface WasmPhysicsAdapterOptions {
  /** Test and non-browser hosts may supply bytes or an already initialized binding module. */
  loadBindings?: () => Promise<WasmBindings>;
}

export interface WasmSweepIdentity {
  readonly physicsConfigHash: string;
  readonly experimentConfigHash: string;
}

export interface WasmPhysicsAdapter extends PhysicsWorkerAdapter {
  /** Runs bounded wall-clock scheduling without JSON or frame allocation. */
  advance(frameDtSeconds: number): number;
  /** Returns genuine grid/hash/pending-cell metadata without executing a cell. */
  sweepTemplate(request: SweepRequestV1): SweepResultV1;
  sweepTemplateDetached(request: SweepRequestV1, physicsHash: string, experimentHash: string): SweepResultV1;
  /** Captures the live experiment identity without validating it against a later grid request. */
  getSweepIdentity(): WasmSweepIdentity;
  /** Atomically retains a completed aggregate after the live base preconditions pass. */
  registerSweepResult(request: SweepRequestV1, result: SweepResultV1): void;
  /** Sets the active cooperative sweep's cancellation token immediately. */
  requestSweepCancellation(runId: string): void;
  dispose(): void;
}

const generated = generatedBindings as unknown as GeneratedBindings;
let productionBindings: Promise<WasmBindings> | null = null;
let precompiledWasmModule: WebAssembly.Module | null = null;
let compiledModulePromise: Promise<WebAssembly.Module> | null = null;

/** Supplies a precompiled WebAssembly.Module received from the main thread. */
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

/** Instantiates generated bundler bindings from a shared precompiled WebAssembly.Module. */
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

/** Initializes the generated bundler bindings without native Wasm ESM imports. */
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
      // Fallback when local static servers serve .wasm without application/wasm MIME.
    }
  }
  return await WebAssembly.compile(await response.arrayBuffer());
}

/** Compiles the production WASM module once per document so Workers avoid re-downloading it. */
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

function getProductionBindings(): Promise<WasmBindings> {
  if (!productionBindings) {
    productionBindings = loadProductionBindings();
    void productionBindings.catch(() => {
      productionBindings = null;
    });
  }
  return productionBindings;
}

export function createWasmPhysicsAdapter(options: WasmPhysicsAdapterOptions = {}): WasmPhysicsAdapter {
  return new RealWasmPhysicsAdapter(options.loadBindings ?? getProductionBindings);
}

class RealWasmPhysicsAdapter implements WasmPhysicsAdapter {
  private readonly loadBindings: () => Promise<WasmBindings>;
  private bindings: WasmBindings | null = null;
  private handle: number | null = null;
  private initData: PhysicsInit | null = null;
  private info: InstanceInfo | null = null;
  private memory: WebAssembly.Memory | null = null;
  private memoryBuffer: ArrayBuffer | null = null;
  private memoryView: Uint8Array | null = null;
  private initializing = false;
  private running = true;
  private replaySessionId: string | null = null;
  private replayWasRunning = false;
  private replaySequence = 0;
  private activeSweep: { runId: string; controller: AbortController } | null = null;
  private readonly cooperativeCancellations = new Set<string>();
  private readonly pendingSweepCancellations = new Set<string>();
  private readonly preparedSweepRequests = new Set<string>();
  private readonly preparedGridHandles = new Map<string, number>();
  private gridSequence = 0;
  private cellScratch: Float64Array | null = null;

  constructor(loadBindings: () => Promise<WasmBindings>) {
    this.loadBindings = loadBindings;
  }

  async initialize(init: PhysicsInit): Promise<BackendReady> {
    if (this.initializing || this.handle !== null) {
      throw new ProtocolException('E_BUSY', 'WASM adapter is already initialized');
    }
    this.initializing = true;
    let createdHandle: number | null = null;
    let loadedBindings: WasmBindings | null = null;
    try {
      const bindings = await this.loadBindings();
      loadedBindings = bindings;
      this.trackMemory(bindings, 'init', false);
      const protocolVersion = this.call(bindings, 'init', false, () => bindings.init());
      if (protocolVersion !== 5 || init.protocolVersion !== protocolVersion) {
        throw new ProtocolException('E_PROTOCOL_VERSION',
          `WASM protocol ${protocolVersion} does not match Worker protocol 5`);
      }
      createdHandle = this.call(bindings, 'create_instance', false,
        () => bindings.create_instance(JSON.stringify(init.config), init.stepHz, init.seed, init.recordReplay));
      const info = parseJson<InstanceInfo>(this.call(bindings, 'instance_info', false,
        () => bindings.instance_info(createdHandle!)));
      if (info.ack.effectiveStep !== 0 || info.ack.inputEventSeq !== 0) {
        throw new ProtocolException('E_INTERNAL', 'New WASM instance has non-zero initial counters');
      }
      this.bindings = bindings;
      this.handle = createdHandle;
      this.initData = init;
      this.info = info;
      this.running = true;
      return {
        protocolVersion: 5,
        sessionId: init.sessionId,
        epoch: init.epoch,
        backend: 'wasm-worker',
        transport: init.transport.mode,
        capabilities: {
          sharedTransport: typeof SharedArrayBuffer !== 'undefined',
          transferableTransport: true,
          nativeSweep: false,
          workerPoolSweep: true,
          maxSweepWorkers: 4,
        },
        config: info.config,
        revisions: cloneRevisions(info.ack.revisions),
        physicsConfigHash: info.ack.physicsConfigHash,
        experimentConfigHash: info.ack.experimentConfigHash,
        effectiveStep: 0,
        inputEventSeq: 0,
        warnings: info.warnings,
      };
    } catch (error) {
      if (createdHandle !== null) loadedBindings?.dispose(createdHandle);
      this.bindings = null;
      this.handle = null;
      this.initData = null;
      this.info = null;
      this.clearMemoryTracking();
      throw toProtocolException(error, 'E_WASM_INIT', 'initialize', init.sessionId);
    } finally {
      this.initializing = false;
    }
  }

  requestSweepCancellation(runId: string): void {
    if (this.activeSweep?.runId !== runId) return;
    this.activeSweep.controller.abort();
    this.cooperativeCancellations.add(runId);
  }

  sweepTemplate(request: SweepRequestV1): SweepResultV1 {
    const context = this.context();
    const sweepRequest = validateSweepRequest(request);
    return this.decodeSweepResult(this.call(context.bindings, 'sweep_template', false,
      () => context.bindings.sweep_template(context.handle, JSON.stringify(sweepRequest))));
  }

  sweepTemplateDetached(
    request: SweepRequestV1, physicsHash: string, experimentHash: string,
  ): SweepResultV1 {
    const context = this.context();
    const sweepRequest = validateSweepRequest(request);
    return this.decodeSweepResult(this.call(context.bindings, 'sweep_template_detached', false,
      () => context.bindings.sweep_template_detached(
        JSON.stringify(sweepRequest), physicsHash, experimentHash)));
  }

  getSweepIdentity(): WasmSweepIdentity {
    const info = this.info;
    if (!info) throw new ProtocolException('E_NOT_READY', 'WASM instance is not initialized');
    return {
      physicsConfigHash: info.ack.physicsConfigHash,
      experimentConfigHash: info.ack.experimentConfigHash,
    };
  }

  registerSweepResult(request: SweepRequestV1, result: SweepResultV1): void {
    const context = this.context();
    const sweepRequest = validateSweepRequest(request);
    const { statusCode, words } = packSweepResultWords(result);
    const registered = this.call(context.bindings, 'register_sweep_result', false,
      () => context.bindings.register_sweep_result(
        context.handle, JSON.stringify(sweepRequest), result.runId, statusCode, result.completedCount, words,
      ));
    if (!registered) {
      throw new ProtocolException('E_INTERNAL', 'WASM rejected the aggregated sweep result');
    }
  }

  advance(frameDtSeconds: number): number {
    const { bindings, handle } = this.context();
    if (!this.running) return 0;
    try {
      return this.call(bindings, 'plan_step', true, () => bindings.plan_step(handle, frameDtSeconds));
    } catch (error) {
      throw toProtocolException(error, 'E_INTERNAL', 'plan_step', this.initData?.sessionId);
    }
  }

  execute(request: WorkerRequest): unknown {
    try {
      return this.executeValid(request);
    } catch (error) {
      throw toProtocolException(error, 'E_INTERNAL', request.type,
        this.initData?.sessionId, request.requestId);
    }
  }

  exportFrame(core: Float64Array, extension: Float64Array, _suggestedFrameSeq: number): number {
    const { bindings, handle } = this.context();
    try {
      const frameSeq = this.call(bindings, 'export_frame', true,
        () => bindings.export_frame(handle, core, extension));
      if (!Number.isSafeInteger(frameSeq) || frameSeq < 1) {
        throw new ProtocolException('E_BAD_SEQUENCE', 'WASM returned an invalid frame sequence');
      }
      return frameSeq;
    } catch (error) {
      throw toProtocolException(error, 'E_INTERNAL', 'export_frame', this.initData?.sessionId);
    }
  }

  getRevisions(): RevisionToken {
    return this.info ? cloneRevisions(this.info.ack.revisions) : { geometryRevision: 0, setupRevision: 0 };
  }

  dispose(): void {
    const bindings = this.bindings;
    const handle = this.handle;
    this.bindings = null;
    this.handle = null;
    this.initData = null;
    this.info = null;
    this.running = false;
    this.replaySessionId = null;
    this.replayWasRunning = false;
    this.activeSweep?.controller.abort();
    this.activeSweep = null;
    this.cooperativeCancellations.clear();
    this.pendingSweepCancellations.clear();
    this.preparedSweepRequests.clear();
    const gridHandles = [...this.preparedGridHandles.values()];
    this.preparedGridHandles.clear();
    this.cellScratch = null;
    if (bindings) {
      for (const gridHandle of gridHandles) {
        try {
          bindings.dispose_sweep_grid(gridHandle);
        } catch {
          // Ignore grid cleanup errors during disposal.
        }
      }
    }
    if (bindings && handle !== null) {
      try {
        this.call(bindings, 'dispose', false, () => bindings.dispose(handle));
      } finally {
        this.clearMemoryTracking();
      }
    } else {
      this.clearMemoryTracking();
    }
  }

  private executeValid(request: WorkerRequest): unknown {
    const context = this.context();
    switch (request.type) {
      case 'configure':
        return this.configure(request, context);
      case 'input':
        return this.input(request, context);
      case 'control':
        return this.control(request, context);
      case 'trim':
        return this.trim(request, context);
      case 'snapshot':
        return this.snapshot(context);
      case 'sweepStart':
        return this.sweep(request, context);
      case 'sweepCancel': {
        const payload = record(request.payload, 'sweepCancel');
        const runId = payload.runId;
        if (typeof runId !== 'string' || !runId) {
          throw new ProtocolException('E_BAD_MESSAGE', 'sweepCancel.runId must be a non-empty string');
        }
        if (!this.cooperativeCancellations.delete(runId)) {
          this.pendingSweepCancellations.add(runId);
          if (this.pendingSweepCancellations.size > 64) {
            const oldest = this.pendingSweepCancellations.values().next().value;
            if (typeof oldest === 'string') this.pendingSweepCancellations.delete(oldest);
          }
        }
        return null;
      }
      case 'replayOpen':
        return this.openReplay(request, context);
      case 'replaySeek':
        return this.seekReplay(request, context);
      case 'replayClose':
        return this.closeReplay(request, context);
      case 'sweepApply':
        return this.applySweepCell(request, context);
      case 'sweepGridPrepare':
        return this.prepareSweepGridFast(request, context);
      case 'sweepCellFast':
        return this.executeSweepCellFast(request, context);
      case 'sweepGridDispose':
        return this.disposeSweepGridFast(request, context);
      default:
        throw new ProtocolException('E_BAD_MESSAGE',
          `${request.type} is handled by the Worker runtime, not the WASM adapter`);
    }
  }

  private configure(request: WorkerRequest, context: AdapterContext): ConfigAck {
    const payload = record(request.payload, 'configure');
    const patch = record(payload.patch, 'configure.patch');
    const expected = validateRevisionToken(payload.expected, 'expected');
    const result = parseJson<{ config: RigConfigV3; ack: WasmAck; warnings: ConfigWarning[] }>(
      this.call(context.bindings, 'configure', false, () => context.bindings.configure(
        context.handle, JSON.stringify(patch), expected.geometryRevision, expected.setupRevision)),
    );
    this.refreshInfo(context);
    return {
      ...this.commandAck(request, 'configure', result.warnings),
      config: result.config,
      physicsConfigHash: result.ack.physicsConfigHash,
      experimentConfigHash: result.ack.experimentConfigHash,
    };
  }

  private input(request: WorkerRequest, context: AdapterContext): InputAck {
    const patch = validateInputPatch(request.payload);
    const result = parseJson<{
      input: RigConfigV3['input']; effectiveLoop: boolean | null; ack: WasmAck; warnings: ConfigWarning[];
    }>(this.call(context.bindings, 'set_input', false,
      () => context.bindings.set_input(context.handle, JSON.stringify(patch))));
    this.refreshInfo(context);
    return {
      ...this.commandAck(request, 'input', result.warnings),
      input: result.input,
      effectiveLoop: result.effectiveLoop,
      inputEventSeq: result.ack.inputEventSeq,
      experimentConfigHash: result.ack.experimentConfigHash,
    };
  }

  private control(request: WorkerRequest, context: AdapterContext): CommandAck {
    const payload = record(request.payload, 'control');
    const command = payload.command;
    if (typeof command !== 'string') {
      throw new ProtocolException('E_BAD_MESSAGE', 'control.command must be a string');
    }
    let warnings = this.info?.warnings ?? [];
    if (this.replaySessionId && (command === 'stepForward' || command === 'stepBackward')) {
      return this.replayStep(request, context, command);
    }
    if (this.replaySessionId && (command === 'play' || command === 'pause' || command === 'resume')) {
      throw new ProtocolException('E_BUSY', `${command} is unavailable while replay is active`);
    }
    switch (command) {
      case 'play': case 'resume':
        this.refreshInfo(context);
        this.running = true;
        break;
      case 'pause':
        this.refreshInfo(context);
        this.running = false;
        break;
      case 'stepForward': {
        this.running = false;
        const stepHz = this.info?.stepHz;
        if (!stepHz) throw new ProtocolException('E_NOT_READY', 'WASM step rate is unavailable');
        this.call(context.bindings, 'step', true,
          () => context.bindings.step(context.handle, stepHz / 100));
        this.refreshInfo(context);
        break;
      }
      case 'stopExcitation': {
        const result = parseJson<{ warnings: ConfigWarning[] }>(this.call(
          context.bindings, 'set_input', false, () => context.bindings.set_input(
            context.handle, JSON.stringify({ excitation: null, excitationLoop: false }))));
        this.refreshInfo(context);
        warnings = result.warnings;
        break;
      }
      case 'reset': case 'resetDynamics':
        this.call(context.bindings, command, false, () => command === 'reset'
          ? context.bindings.reset(context.handle) : context.bindings.resetDynamics(context.handle));
        this.refreshInfo(context);
        break;
      case 'stepBackward':
        throw new ProtocolException('E_UNSUPPORTED', 'Live backward integration is unavailable outside replay');
      default:
        throw new ProtocolException('E_UNSUPPORTED', `Unsupported control command: ${command}`);
    }
    return this.commandAck(request, command, warnings);
  }

  private trim(request: WorkerRequest, context: AdapterContext): TrimResponse {
    const payload = record(request.payload, 'trim');
    if (payload.expected !== null) {
      const expected = validateRevisionToken(payload.expected, 'expected');
      const current = this.getRevisions();
      if (expected.geometryRevision !== current.geometryRevision
          || expected.setupRevision !== current.setupRevision) {
        throw new ProtocolException('E_STALE_REVISION', 'Trim revision precondition failed', {
          details: { expected, current },
        });
      }
    }
    const result = parseJson<{ result: TrimResponse['result']; ack: WasmAck }>(
      this.call(context.bindings, 'trim', false, () => context.bindings.trim(context.handle)),
    );
    return {
      requestId: requiredRequestId(request),
      result: result.result,
      revisions: cloneRevisions(result.ack.revisions),
      physicsConfigHash: result.ack.physicsConfigHash,
      experimentConfigHash: result.ack.experimentConfigHash,
      effectiveStep: result.ack.effectiveStep,
    };
  }

  private snapshot(context: AdapterContext): TelemetrySnapshotV1 {
    const raw = parseJson<TelemetrySnapshotV1 & {
      frame: { frameSeq: number; coreBytes: unknown; extensionBytes: unknown };
    }>(this.call(context.bindings, 'capture_snapshot', false,
      () => context.bindings.capture_snapshot(context.handle)));
    return {
      ...raw,
      frame: {
        frameSeq: raw.frame.frameSeq,
        core: binaryBytes(raw.frame.coreBytes, CORE_FRAME_BYTE_LENGTH, 'snapshot.frame.coreBytes'),
        extension: binaryBytes(raw.frame.extensionBytes, FRAME_EXTENSION_BYTE_LENGTH,
          'snapshot.frame.extensionBytes'),
      },
    };
  }

  private applySweepCell(request: WorkerRequest, context: AdapterContext): CommandAck {
    const apply = validateSweepCellApplyRequest(request.payload);
    const result = parseJson<{
      cellIndex: number;
      metrics: number[];
      trim: SweepResultV1['cellTrim'][number];
      totalSteps: number;
      activeSteps: number;
      tailSteps: number;
      sampleCount: number;
    }>(this.call(context.bindings, 'sweep_apply', false,
      () => context.bindings.sweep_apply(context.handle, JSON.stringify(apply))));
    this.refreshInfo(context);
    return {
      ...this.commandAck(request, 'sweepApply', this.info?.warnings ?? []),
      ...result,
    };
  }

  private openReplay(request: WorkerRequest, context: AdapterContext): ReplaySessionInfo {
    const open = validateOpenReplayRequest(request.payload);
    if (open.source !== 'live-ring') {
      throw new ProtocolException('E_REPLAY_INCOMPATIBLE',
        'fs01replay file decoding is unavailable; source must be live-ring');
    }
    if (!this.initData) throw new ProtocolException('E_NOT_READY', 'WASM instance is not initialized');
    const replaySessionId = `${this.initData.sessionId}:replay:${++this.replaySequence}`;
    const info = parseJson<ReplaySessionInfo>(this.call(context.bindings, 'open_replay', false,
      () => context.bindings.open_replay(context.handle, JSON.stringify({
        source: 'live-ring',
        sessionId: this.initData!.sessionId,
        replaySessionId,
        initialSampleIndex: open.initialSampleIndex,
      }))));
    this.replayWasRunning = this.running;
    this.replaySessionId = replaySessionId;
    this.running = false;
    this.refreshInfo(context);
    return this.withReplayFrameSeq(info);
  }

  private seekReplay(request: WorkerRequest, context: AdapterContext): ReplaySessionInfo {
    const payload = record(request.payload, 'replaySeek');
    const replaySessionId = this.activeReplayId(payload.replaySessionId);
    const sampleIndex = payload.sampleIndex;
    if (!Number.isSafeInteger(sampleIndex) || (sampleIndex as number) < 0
        || (sampleIndex as number) > 0xffff_ffff) {
      throw new ProtocolException('E_BAD_MESSAGE', 'replaySeek.sampleIndex must be a uint32 index');
    }
    const info = parseJson<ReplaySessionInfo>(this.call(context.bindings, 'seek_replay', false,
      () => context.bindings.seek_replay(context.handle, replaySessionId, sampleIndex as number)));
    this.refreshInfo(context);
    return this.withReplayFrameSeq(info);
  }

  private replayStep(
    request: WorkerRequest, context: AdapterContext, command: 'stepForward' | 'stepBackward',
  ): CommandAck {
    const replaySessionId = this.replaySessionId;
    if (!replaySessionId) throw new ProtocolException('E_NOT_READY', 'No replay session is active');
    parseJson<ReplaySessionInfo>(this.call(context.bindings,
      command === 'stepForward' ? 'step_forward' : 'step_backward', false, () => command === 'stepForward'
        ? context.bindings.step_forward(context.handle, replaySessionId)
        : context.bindings.step_backward(context.handle, replaySessionId)));
    this.refreshInfo(context);
    return this.commandAck(request, command, this.info?.warnings ?? []);
  }

  private closeReplay(request: WorkerRequest, context: AdapterContext): null {
    const payload = record(request.payload, 'replayClose');
    const replaySessionId = this.activeReplayId(payload.replaySessionId);
    try {
      const result = parseJson<{ bitwiseIdentical: boolean; ack: WasmAck }>(
        this.call(context.bindings, 'close_replay', false,
          () => context.bindings.close_replay(context.handle, replaySessionId)),
      );
      this.refreshInfo(context);
      if (!result.bitwiseIdentical) {
        throw new ProtocolException('E_INTERNAL', 'Replay close did not preserve the live checkpoint');
      }
      return null;
    } finally {
      this.replaySessionId = null;
      this.running = this.replayWasRunning;
      this.replayWasRunning = false;
    }
  }

  private activeReplayId(value: unknown): string {
    if (typeof value !== 'string' || !value || value !== this.replaySessionId) {
      throw new ProtocolException('E_NOT_READY', 'replaySessionId does not match the active session');
    }
    return value;
  }

  private withReplayFrameSeq(info: ReplaySessionInfo): ReplaySessionInfo {
    const frameSeq = this.info?.ack.frameSeq;
    if (!frameSeq) throw new ProtocolException('E_INTERNAL', 'Replay frame sequence is unavailable');
    return { ...info, frameSeq } as ReplaySessionInfo;
  }

  private sweep(request: WorkerRequest, context: AdapterContext): SweepResultV1 | Promise<SweepResultV1> {
    const payload = record(request.payload, 'sweep');
    const sweepRequest = validateSweepRequest(payload);
    const cellIndex = payload.cellIndex;
    const total = sweepRequest.axes[0].count * sweepRequest.axes[1].count;
    if (cellIndex === undefined) return this.startCooperativeSweep(sweepRequest, context);
    if (!Number.isSafeInteger(cellIndex) || (cellIndex as number) < 0 || (cellIndex as number) >= total) {
      throw new ProtocolException('E_SWEEP_INVALID', `cellIndex must be an integer in [0, ${total})`);
    }
    if (this.activeSweep) throw new ProtocolException('E_BUSY', 'A cooperative sweep is active');
    const physicsHash = payload.detachedPhysicsConfigHash;
    const experimentHash = payload.detachedExperimentConfigHash;
    if (physicsHash !== undefined || experimentHash !== undefined) {
      if (typeof physicsHash !== 'string' || typeof experimentHash !== 'string') {
        throw new ProtocolException('E_SWEEP_INVALID', 'Detached sweep requires both identity hashes');
      }
      this.prepareDetachedSweepCell(sweepRequest, context, physicsHash, experimentHash);
      return this.decodeSweepResult(this.call(context.bindings, 'run_sweep_cell_detached', true,
        () => context.bindings.run_sweep_cell_detached(JSON.stringify(sweepRequest),
          cellIndex as number, physicsHash, experimentHash)));
    }
    this.prepareSingleSweepCell(sweepRequest, context);
    return this.runSingleSweepCell(sweepRequest, context, cellIndex as number);
  }

  private prepareSingleSweepCell(request: SweepRequestV1, context: AdapterContext): void {
    const key = sweepRequestCacheKey(request);
    if (this.preparedSweepRequests.has(key)) return;
    this.call(context.bindings, 'prepare_sweep_cell', false,
      () => context.bindings.prepare_sweep_cell(context.handle, JSON.stringify(request)));
    this.rememberPreparedSweep(key);
  }

  private prepareDetachedSweepCell(
    request: SweepRequestV1, context: AdapterContext, physicsHash: string, experimentHash: string,
  ): void {
    const key = JSON.stringify([sweepRequestCacheKey(request), physicsHash, experimentHash]);
    if (this.preparedSweepRequests.has(key)) return;
    this.call(context.bindings, 'prepare_sweep_cell_detached', false,
      () => context.bindings.prepare_sweep_cell_detached(
        JSON.stringify(request), physicsHash, experimentHash));
    this.rememberPreparedSweep(key);
  }

  private rememberPreparedSweep(key: string): void {
    this.preparedSweepRequests.add(key);
    if (this.preparedSweepRequests.size > 16) {
      const oldest = this.preparedSweepRequests.values().next().value;
      if (typeof oldest === 'string') this.preparedSweepRequests.delete(oldest);
    }
  }

  private runSingleSweepCell(
    request: SweepRequestV1, context: AdapterContext, cellIndex: number,
  ): SweepResultV1 {
    return this.decodeSweepResult(this.call(context.bindings, 'run_sweep_cell', true,
      () => context.bindings.run_sweep_cell(context.handle, JSON.stringify(request), cellIndex)));
  }

  private prepareSweepGridFast(
    request: WorkerRequest, context: AdapterContext,
  ): { gridId: string } {
    const payload = record(request.payload, 'sweepGridPrepare');
    const sweepRequest = validateSweepRequest(payload.request);
    const physicsHash = payload.physicsConfigHash;
    const experimentHash = payload.experimentConfigHash;
    if (typeof physicsHash !== 'string' || !physicsHash
        || typeof experimentHash !== 'string' || !experimentHash) {
      throw new ProtocolException('E_SWEEP_INVALID', 'Detached sweep requires both identity hashes');
    }
    const gridHandle = this.call(context.bindings, 'prepare_sweep_grid_detached', false,
      () => context.bindings.prepare_sweep_grid_detached(
        JSON.stringify(sweepRequest), physicsHash, experimentHash));
    const gridId = `grid:${++this.gridSequence}`;
    this.preparedGridHandles.set(gridId, gridHandle);
    return { gridId };
  }

  private executeSweepCellFast(
    request: WorkerRequest, context: AdapterContext,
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
    const stride = this.call(context.bindings, 'run_sweep_cell_into', true,
      () => context.bindings.run_sweep_cell_into(gridHandle, baseCell, scratch));
    if (count === 1) {
      return { cellIndex: baseCell, words: scratch.slice(0, stride).buffer };
    }
    const out = new Float64Array(count * stride);
    out.set(scratch.subarray(0, stride), 0);
    for (let offset = 1; offset < count; offset += 1) {
      const nextWritten = this.call(context.bindings, 'run_sweep_cell_into', true,
        () => context.bindings.run_sweep_cell_into(gridHandle, baseCell + offset, scratch));
      if (nextWritten !== stride) {
        throw new ProtocolException('E_INTERNAL', 'inconsistent sweep cell scalar stride across batch');
      }
      out.set(scratch.subarray(0, stride), offset * stride);
    }
    return { cellIndex: baseCell, words: out.buffer };
  }

  private disposeSweepGridFast(request: WorkerRequest, context: AdapterContext): null {
    const payload = record(request.payload, 'sweepGridDispose');
    const gridId = payload.gridId;
    if (typeof gridId !== 'string' || !gridId) {
      throw new ProtocolException('E_BAD_MESSAGE', 'sweepGridDispose.gridId must be a non-empty string');
    }
    const gridHandle = this.preparedGridHandles.get(gridId);
    if (gridHandle !== undefined) {
      this.preparedGridHandles.delete(gridId);
      this.call(context.bindings, 'dispose_sweep_grid', false,
        () => context.bindings.dispose_sweep_grid(gridHandle));
    }
    return null;
  }

  private startCooperativeSweep(
    request: SweepRequestV1, context: AdapterContext,
  ): Promise<SweepResultV1> {
    if (this.activeSweep) throw new ProtocolException('E_BUSY', 'A cooperative sweep is already active');
    const result = this.sweepTemplate(request);
    const preCancelled = this.pendingSweepCancellations.delete(request.runId);
    this.cooperativeCancellations.delete(request.runId);
    if (preCancelled) return Promise.resolve(result);
    this.call(context.bindings, 'prepare_sweep_cell', false,
      () => context.bindings.prepare_sweep_cell(context.handle, JSON.stringify(request)));
    const active = { runId: request.runId, controller: new AbortController() };
    this.activeSweep = active;
    return this.performCooperativeSweep(request, context, result, active);
  }

  private async performCooperativeSweep(
    request: SweepRequestV1, context: AdapterContext, result: SweepResultV1,
    active: { runId: string; controller: AbortController },
  ): Promise<SweepResultV1> {
    const total = request.axes[0].count * request.axes[1].count;
    try {
      for (let cellIndex = 0; cellIndex < total; cellIndex += 1) {
        await yieldToMessageLoop();
        if (active.controller.signal.aborted) break;
        const single = this.runSingleSweepCell(request, context, cellIndex);
        commitSweepCell(result, single, cellIndex);
      }
      result.status = active.controller.signal.aborted ? 'cancelled' : 'completed';
      result.error = null;
      const { statusCode, words } = packSweepResultWords(result);
      const registered = this.call(context.bindings, 'register_sweep_result', false,
        () => context.bindings.register_sweep_result(
          context.handle, JSON.stringify(request), result.runId, statusCode, result.completedCount, words,
        ));
      if (!registered) throw new ProtocolException('E_INTERNAL', 'WASM rejected the aggregated sweep result');
      return result;
    } finally {
      if (this.activeSweep === active) this.activeSweep = null;
    }
  }

  private decodeSweepResult(json: string): SweepResultV1 {
    const raw = parseJson<SweepResultV1 & {
      metrics: Array<{ metric: SweepResultV1['metrics'][number]['metric']; values: unknown }>;
      cellStatus: unknown;
      metricBytes?: unknown;
      cellTrimBytes?: unknown;
    }>(json);
    const metricBytes = raw.metricBytes;
    const cellTrimBytes = raw.cellTrimBytes;
    const base = { ...raw };
    delete base.metricBytes;
    delete base.cellTrimBytes;
    return {
      ...base,
      metrics: raw.metrics.map((metric, index) => ({
        metric: metric.metric,
        values: decodeMetricSeries(metric.values,
          Array.isArray(metricBytes) ? metricBytes[index] : undefined, `sweep.metrics[${index}]`),
      })),
      cellStatus: Uint16Array.from(numericArray(raw.cellStatus, 'sweep.cellStatus')),
      cellTrim: raw.cellTrim.map((trim, index) => {
        const encoded = Array.isArray(cellTrimBytes) && cellTrimBytes[index] !== undefined
          ? f64Bytes(cellTrimBytes[index], 2, `sweep.cellTrimBytes[${index}]`) : null;
        return {
          ...trim,
          achievedLatG: encoded ? encoded[0]!
            : losslessF64(trim.achievedLatG, `sweep.cellTrim[${index}].achievedLatG`),
          maxLatG: encoded ? encoded[1]!
            : losslessF64(trim.maxLatG, `sweep.cellTrim[${index}].maxLatG`),
        };
      }),
    };
  }

  private refreshInfo(context: AdapterContext): void {
    this.info = parseJson<InstanceInfo>(this.call(context.bindings, 'instance_info', false,
      () => context.bindings.instance_info(context.handle)));
  }

  private commandAck<Command extends BackendCommand>(
    request: WorkerRequest, command: Command, warnings: ConfigWarning[],
  ): CommandAck & { command: Command } {
    if (!this.initData || !this.info) {
      throw new ProtocolException('E_NOT_READY', 'WASM instance is not initialized');
    }
    const ack = this.info.ack;
    return {
      sessionId: this.initData.sessionId,
      epoch: this.initData.epoch,
      requestId: requiredRequestId(request),
      command,
      applied: true,
      effectiveStep: ack.effectiveStep,
      inputEventSeq: ack.inputEventSeq,
      frameSeq: ack.frameSeq,
      revisions: cloneRevisions(ack.revisions),
      warnings,
    };
  }

  private call<T>(
    bindings: WasmBindings, operation: string, hotPath: boolean, invoke: () => T,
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
    // Rebuild every adapter-owned linear-memory view before any later publish.
    // Frame transport views are caller-owned and are not views into this buffer.
    this.memoryBuffer = buffer;
    this.memoryView = new Uint8Array(buffer);
    if (grew && hotPath) {
      throw new ProtocolException('E_INTERNAL',
        `WASM memory grew during hot-path ${operation}; session must stop`, {
          details: { operation, hotPath: true, byteLength: buffer.byteLength },
        });
    }
  }

  private clearMemoryTracking(): void {
    this.memory = null;
    this.memoryBuffer = null;
    this.memoryView = null;
  }

  private context(): AdapterContext {
    if (!this.bindings || this.handle === null || !this.initData || !this.info) {
      throw new ProtocolException('E_NOT_READY', 'WASM instance is not initialized');
    }
    return { bindings: this.bindings, handle: this.handle };
  }
}

interface AdapterContext {
  bindings: WasmBindings;
  handle: number;
}

function sweepRequestCacheKey(request: SweepRequestV1): string {
  return JSON.stringify({
    runId: request.runId,
    base: request.base,
    baseRevisions: request.baseRevisions,
    baseInputEventSeq: request.baseInputEventSeq,
    axes: request.axes,
    metrics: request.metrics,
    durationS: request.durationS,
    stepHz: request.stepHz,
    seed: request.seed,
    tailPolicy: request.tailPolicy,
  });
}

function requiredRequestId(request: WorkerRequest): string {
  if (!request.requestId) throw new ProtocolException('E_BAD_MESSAGE', 'Command requestId is required');
  return request.requestId;
}

function cloneRevisions(revisions: RevisionToken): RevisionToken {
  return { geometryRevision: revisions.geometryRevision, setupRevision: revisions.setupRevision };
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
      if (typeof value !== 'object' || value === null || Array.isArray(value)
          || !Object.prototype.hasOwnProperty.call(value, '$f64')) return value;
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

function packSweepResultWords(result: SweepResultV1): { statusCode: number; words: Float64Array } {
  const statusCode = result.status === 'completed' ? 0 : result.status === 'cancelled' ? 1 : 2;
  const total = result.cellStatus.length;
  const metricCount = result.metrics.length;
  const stride = 4 + metricCount;
  const words = new Float64Array(total * stride);
  for (let i = 0; i < total; i += 1) {
    const offset = i * stride;
    const trim = result.cellTrim[i]!;
    words[offset] = result.cellStatus[i]!;
    words[offset + 1] = trim.achievedLatG;
    words[offset + 2] = trim.maxLatG;
    words[offset + 3] = trim.limitAxle === 'front' ? 1 : trim.limitAxle === 'rear' ? 2 : 0;
    for (let m = 0; m < metricCount; m += 1) {
      words[offset + 4 + m] = result.metrics[m]!.values[i]!;
    }
  }
  return { statusCode, words };
}

function commitSweepCell(target: SweepResultV1, single: SweepResultV1, cellIndex: number): void {
  const status = single.cellStatus[cellIndex];
  const trim = single.cellTrim[cellIndex];
  if (status === undefined || !trim) {
    throw new ProtocolException('E_BAD_MESSAGE', `WASM omitted sweep cell ${cellIndex}`);
  }
  if (status === 3) return;
  target.cellStatus[cellIndex] = status;
  target.cellTrim[cellIndex] = { ...trim };
  for (let metricIndex = 0; metricIndex < target.metrics.length; metricIndex += 1) {
    const value = single.metrics[metricIndex]?.values[cellIndex];
    const series = target.metrics[metricIndex];
    if (value === undefined || !series) {
      throw new ProtocolException('E_BAD_MESSAGE', `WASM omitted metric ${metricIndex} for cell ${cellIndex}`);
    }
    series.values[cellIndex] = value;
  }
  target.completedCount += 1;
}

function yieldToMessageLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function decodeMetricSeries(value: unknown, bytes: unknown, path: string): Float64Array {
  if (!Array.isArray(value)) throw new ProtocolException('E_BAD_MESSAGE', `${path}.values must be an array`);
  if (bytes !== undefined) return f64Bytes(bytes, value.length, `${path}Bytes`);
  return Float64Array.from(metricValues(value, `${path}.values`));
}

function f64Bytes(value: unknown, count: number, path: string): Float64Array {
  const buffer = binaryBytes(value, count * 8, path, 'E_BAD_MESSAGE');
  const view = new DataView(buffer);
  const output = new Float64Array(count);
  for (let index = 0; index < count; index += 1) output[index] = view.getFloat64(index * 8, true);
  return output;
}

function metricValues(value: unknown, path: string): number[] {
  if (!Array.isArray(value)) {
    throw new ProtocolException('E_BAD_MESSAGE', `${path} must be an array`);
  }
  return value.map((item, index) => losslessF64(item, `${path}[${index}]`));
}

function losslessF64(value: unknown, path: string): number {
  if (typeof value === 'number') return value;
  // Compatibility with pre-tag fs01-wasm JSON: serde_json used null for every
  // non-finite value. New tagged output removes that ambiguity, including -0/Inf.
  if (value === null) return Number.NaN;
  throw new ProtocolException('E_BAD_MESSAGE', `${path} must be a number, null, or $f64 tag`);
}

function binaryBytes(
  value: unknown, expectedLength: number, path: string, code: ProtocolErrorCode = 'E_SNAPSHOT_INVALID',
): ArrayBuffer {
  if (!Array.isArray(value) || value.length !== expectedLength) {
    throw new ProtocolException(code,
      `${path} must contain ${expectedLength} bytes`);
  }
  const output = new Uint8Array(expectedLength);
  for (const [index, byte] of value.entries()) {
    if (!Number.isInteger(byte) || byte < 0 || byte > 255) {
      throw new ProtocolException(code, `${path}[${index}] is not a byte`);
    }
    output[index] = byte;
  }
  return output.buffer;
}

function toProtocolException(
  error: unknown, fallbackCode: ProtocolErrorCode, operation: string,
  sessionId?: string | null, requestId?: string | null,
): ProtocolException {
  if (error instanceof ProtocolException) {
    if ((error.sessionId ?? sessionId) === error.sessionId
        && (error.requestId ?? requestId) === error.requestId) return error;
    return new ProtocolException(error.code, error.message, {
      sessionId: error.sessionId ?? sessionId ?? null,
      requestId: error.requestId ?? requestId ?? null,
      fatal: error.fatal,
      details: error.details,
      cause: error,
    });
  }
  const candidate = typeof error === 'object' && error !== null
    ? error as { code?: unknown; message?: unknown; fatal?: unknown; details?: unknown }
    : null;
  const wasmCode = typeof candidate?.code === 'string' ? candidate.code : null;
  const supported = wasmCode
    && (PROTOCOL_ERROR_CODES as readonly string[]).includes(wasmCode);
  const code = supported ? wasmCode as ProtocolErrorCode : fallbackCode;
  const message = typeof candidate?.message === 'string' ? candidate.message
    : error instanceof Error ? error.message : String(error);
  const suppliedDetails = typeof candidate?.details === 'object' && candidate.details !== null
    && !Array.isArray(candidate.details) ? candidate.details as Record<string, unknown> : {};
  return new ProtocolException(code, message, {
    sessionId: sessionId ?? null,
    requestId: requestId ?? null,
    ...(typeof candidate?.fatal === 'boolean' && supported ? { fatal: candidate.fatal } : {}),
    details: { ...suppliedDetails, operation, ...(wasmCode ? { wasmCode } : {}) },
    cause: error,
  });
}
