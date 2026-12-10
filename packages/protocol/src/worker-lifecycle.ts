import { ProtocolException } from './errors';

export type WorkerLifecycleState = 'idle' | 'initializing' | 'ready' | 'disposing' | 'disposed';

export interface WorkerLifecycleSendOptions {
  readonly allowNotReady?: boolean;
  readonly allowDisposing?: boolean;
}

export class WorkerSessionLifecycle {
  private readonly label: string;
  private _state: WorkerLifecycleState = 'idle';
  private _disposePromise: Promise<void> | null = null;
  private _finalized = false;

  constructor(label = 'Worker client') {
    this.label = label;
  }

  private runFinalizeOnce(onFinalize?: () => void): void {
    if (this._finalized) return;
    this._finalized = true;
    onFinalize?.();
  }

  get state(): WorkerLifecycleState {
    return this._state;
  }

  get isIdle(): boolean {
    return this._state === 'idle';
  }

  get isInitializing(): boolean {
    return this._state === 'initializing';
  }

  get isReady(): boolean {
    return this._state === 'ready';
  }

  get isDisposing(): boolean {
    return this._state === 'disposing';
  }

  get isDisposed(): boolean {
    return this._state === 'disposed';
  }

  get isClosed(): boolean {
    return this._state === 'disposing' || this._state === 'disposed';
  }

  get isActive(): boolean {
    return this._state === 'initializing' || this._state === 'ready';
  }

  get disposePromise(): Promise<void> | null {
    return this._disposePromise;
  }

  beginInit(): void {
    if (this.isClosed) {
      throw new ProtocolException('E_DISPOSED', `${this.label} is disposed`);
    }
    if (this.isActive) {
      throw new ProtocolException('E_BUSY', `${this.label} is already initialized`);
    }
    this._state = 'initializing';
  }

  markReady(): boolean {
    if (this._state === 'idle' || this._state === 'initializing') {
      this._state = 'ready';
      return true;
    }
    return false;
  }

  resetToIdle(): boolean {
    if (this.isClosed) return false;
    this._state = 'idle';
    return true;
  }

  assertCanSend(options: WorkerLifecycleSendOptions = {}): void {
    if (this._state === 'disposed') {
      throw new ProtocolException('E_DISPOSED', `${this.label} is disposed`);
    }
    if (this._state === 'disposing' && !options.allowDisposing) {
      throw new ProtocolException('E_DISPOSED', `${this.label} is disposing`);
    }
    if (this._state !== 'ready' && !options.allowNotReady && !options.allowDisposing) {
      throw new ProtocolException('E_NOT_READY', `${this.label} is not initialized`);
    }
  }

  allowsIncomingMessage(type: string): boolean {
    if (this._state === 'disposed') return false;
    if (this._state === 'disposing') {
      return type === 'disposed' || type === 'error';
    }
    return true;
  }

  beginDispose(
    runDispose?: (() => Promise<void>) | null,
    onFinalize?: () => void,
  ): Promise<void> {
    if (this._disposePromise) return this._disposePromise;
    if (this._state === 'disposed') {
      this._disposePromise = Promise.resolve();
      return this._disposePromise;
    }
    if (!runDispose || !this.isActive) {
      this._state = 'disposed';
      this.runFinalizeOnce(onFinalize);
      this._disposePromise = Promise.resolve();
      return this._disposePromise;
    }
    this._state = 'disposing';
    const task = runDispose()
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        this._state = 'disposed';
        this.runFinalizeOnce(onFinalize);
      });
    this._disposePromise = task;
    return task;
  }

  markDisposed(onFinalize?: () => void): boolean {
    if (this._state === 'disposed') return false;
    this._state = 'disposed';
    if (!this._disposePromise) {
      this._disposePromise = Promise.resolve();
    }
    this.runFinalizeOnce(onFinalize);
    return true;
  }
}
