import { PROTOCOL_ERROR_CODES, ProtocolException } from '@fs01/protocol';
import {
  getTauriInternals,
  hasTauriInternals,
  isTauriDesktop,
  isTauriDesktopHost,
  type TauriInternals,
  type TauriInvokeOptions,
} from './host-probe';

export {
  getTauriInternals,
  hasTauriInternals,
  isTauriDesktop,
  isTauriDesktopHost,
  type TauriInternals,
  type TauriInvokeOptions,
};

type ProtocolErrorCode = ConstructorParameters<typeof ProtocolException>[0];

const SERIALIZE_TO_IPC_FN = '__TAURI_TO_IPC_KEY__';
const IPC_CHANNEL_PREFIX = '__CHANNEL__:';

export interface DesktopHostInfo {
  readonly version: string;
  readonly runtimeMode: 'tauri-hybrid';
  readonly os: string;
  readonly arch: string;
  readonly cpuThreads: number;
  readonly smokeMode: string | null;
  readonly smokeReportPath: string | null;
  readonly smokeTempDir: string | null;
  readonly allowDirectIo: boolean;
}

export interface DesktopMilestonePayload {
  readonly milestone:
    | 'fs01-shell-ready'
    | 'fs01-gpu-context-ready'
    | 'fs01-first-frame-fence'
    | 'fs01-app-ready'
    | 'fs01-boot-failed'
    | `smoke-${string}`;
  readonly webElapsedMs?: number | null;
  readonly transport?: string | null;
  readonly backend?: string | null;
  readonly deferredNoHwGpu?: boolean;
  readonly gpuAdapterInfo?: string | null;
}

export interface DesktopMilestoneRecord {
  readonly spawnToShellReadyMs: number | null;
  readonly spawnToGpuContextReadyMs?: number | null;
  readonly spawnToFirstFrameFenceMs?: number | null;
  readonly spawnToWindowRevealedMs?: number | null;
  readonly spawnToAppReadyMs: number | null;
  readonly webShellReadyMs: number | null;
  readonly webFirstFrameFenceMs?: number | null;
  readonly webAppReadyMs: number | null;
  readonly bootFailed?: boolean;
  readonly transport: string | null;
  readonly backend: string | null;
  readonly deferredNoHwGpu: boolean;
  readonly gpuAdapterInfo: string | null;
}

const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set<string>(PROTOCOL_ERROR_CODES);

export function mapDesktopError(err: unknown): ProtocolException {
  if (err instanceof ProtocolException) return err;
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    const rawCode = typeof rec.code === 'string' ? rec.code : '';
    const msg = typeof rec.message === 'string' ? rec.message : JSON.stringify(err);
    if (KNOWN_ERROR_CODES.has(rawCode)) {
      return new ProtocolException(rawCode as ProtocolErrorCode, msg, {
        fatal: rec.fatal === true,
      });
    }
  }
  const text = err instanceof Error ? err.message : String(err);
  for (const code of KNOWN_ERROR_CODES) {
    if (text.includes(code)) {
      return new ProtocolException(code as ProtocolErrorCode, text);
    }
  }
  return new ProtocolException('E_INTERNAL', text);
}

export interface TauriInvokeCallOptions extends TauriInvokeOptions {
  readonly timeoutMs?: number;
}

function withInvokeTimeout<T>(
  cmd: string,
  pending: Promise<T>,
  timeoutMs?: number,
): Promise<T> {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return pending;
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(
        new ProtocolException(
          'E_INTERNAL',
          `Tauri IPC command ${cmd} timed out after ${timeoutMs}ms`,
          { details: { timedOut: true, command: cmd, timeoutMs } },
        ),
      );
    }, timeoutMs);

    pending.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export async function tauriInvoke<T>(
  cmd: string,
  args?: Record<string, unknown>,
  options?: TauriInvokeCallOptions,
): Promise<T> {
  const internals = getTauriInternals();
  if (!internals) {
    throw new ProtocolException('E_UNSUPPORTED', `Tauri desktop IPC unavailable for command ${cmd}`);
  }
  const invokeOptions: TauriInvokeOptions | undefined =
    options?.headers !== undefined ? { headers: options.headers } : undefined;
  try {
    return await withInvokeTimeout(
      cmd,
      internals.invoke(cmd, args ?? {}, invokeOptions) as Promise<T>,
      options?.timeoutMs,
    );
  } catch (err) {
    throw mapDesktopError(err);
  }
}

export async function tauriInvokeRaw<T>(
  cmd: string,
  data: Uint8Array | ArrayBuffer,
  headers?: Record<string, string>,
  timeoutMs?: number,
): Promise<T> {
  const internals = getTauriInternals();
  if (!internals) {
    throw new ProtocolException('E_UNSUPPORTED', `Tauri desktop IPC unavailable for command ${cmd}`);
  }
  try {
    const body = data instanceof Uint8Array
      ? (data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
        ? data
        : data.slice())
      : data;
    return await withInvokeTimeout(
      cmd,
      internals.invoke(cmd, body, headers ? { headers } : undefined) as Promise<T>,
      timeoutMs,
    );
  } catch (err) {
    throw mapDesktopError(err);
  }
}

interface ChannelPacket<T> {
  readonly message?: T;
  readonly end?: boolean;
  readonly index: number;
}

const DEFAULT_CHANNEL_GAP_TIMEOUT_MS = 10_000;

export interface TauriBinaryChannelOptions {
  readonly onerror?: (error: ProtocolException) => void;
  readonly gapTimeoutMs?: number;
}

export class TauriBinaryChannel<T = ArrayBuffer> {
  readonly id: number;
  onmessage: ((message: T) => void) | null = null;
  onend: (() => void) | null = null;
  onerror: ((error: ProtocolException) => void) | null = null;

  private readonly pending = new Map<number, ChannelPacket<T>>();
  private readonly gapTimeoutMs: number;
  private nextIndex = 0;
  private closed = false;
  private stallError: ProtocolException | null = null;
  private gapWatchdogSignal: AbortSignal | null = null;
  private gapWatchdogHandler: (() => void) | null = null;
  private gapWatchdogMissingIndex: number | null = null;

  constructor(
    onmessage?: (message: T) => void,
    onend?: () => void,
    options?: TauriBinaryChannelOptions,
  ) {
    const internals = getTauriInternals();
    if (!internals) {
      throw new ProtocolException('E_UNSUPPORTED', 'Tauri desktop IPC unavailable for Channel');
    }
    if (onmessage) this.onmessage = onmessage;
    if (onend) this.onend = onend;
    if (options?.onerror) this.onerror = options.onerror;
    const rawGapTimeout = options?.gapTimeoutMs;
    this.gapTimeoutMs =
      typeof rawGapTimeout === 'number' && Number.isFinite(rawGapTimeout) && rawGapTimeout > 0
        ? rawGapTimeout
        : DEFAULT_CHANNEL_GAP_TIMEOUT_MS;

    this.id = internals.transformCallback((raw: unknown) => {
      if (this.closed) return;
      if (!raw || typeof raw !== 'object' || typeof (raw as ChannelPacket<T>).index !== 'number') {
        this.onmessage?.(raw as T);
        return;
      }
      const packet = raw as ChannelPacket<T>;
      if (packet.index === this.nextIndex) {
        this.deliver(packet);
      } else if (packet.index > this.nextIndex) {
        this.pending.set(packet.index, packet);
        this.syncGapWatchdog();
      }
    }, false);
  }

  get error(): ProtocolException | null {
    return this.stallError;
  }

  private clearGapWatchdog(): void {
    if (this.gapWatchdogSignal && this.gapWatchdogHandler) {
      this.gapWatchdogSignal.removeEventListener('abort', this.gapWatchdogHandler);
    }
    this.gapWatchdogSignal = null;
    this.gapWatchdogHandler = null;
    this.gapWatchdogMissingIndex = null;
  }

  private syncGapWatchdog(): void {
    if (this.closed || this.pending.size === 0) {
      this.clearGapWatchdog();
      return;
    }
    if (this.gapWatchdogMissingIndex === this.nextIndex && this.gapWatchdogSignal !== null) {
      return;
    }
    this.clearGapWatchdog();
    if (typeof AbortSignal === 'undefined' || typeof AbortSignal.timeout !== 'function') {
      return;
    }
    const missingIndex = this.nextIndex;
    const signal = AbortSignal.timeout(this.gapTimeoutMs);
    const onAbort = () => {
      if (this.closed || this.pending.size === 0 || this.nextIndex !== missingIndex) {
        return;
      }
      const pendingCount = this.pending.size;
      let hasQueuedEnd = false;
      for (const queued of this.pending.values()) {
        if (queued.end) {
          hasQueuedEnd = true;
          break;
        }
      }
      const err = new ProtocolException(
        'E_INTERNAL',
        `Tauri binary channel ${this.id} stalled waiting for packet index ${missingIndex} (${pendingCount} pending, endQueued=${hasQueuedEnd}) after ${this.gapTimeoutMs}ms`,
        {
          details: {
            stalled: true,
            channelId: this.id,
            missingIndex,
            pendingCount,
            hasQueuedEnd,
            gapTimeoutMs: this.gapTimeoutMs,
          },
        },
      );
      this.stallError = err;
      this.close();
      if (this.onerror) {
        this.onerror(err);
      } else {
        this.onend?.();
      }
    };
    this.gapWatchdogSignal = signal;
    this.gapWatchdogHandler = onAbort;
    this.gapWatchdogMissingIndex = missingIndex;
    signal.addEventListener('abort', onAbort, { once: true });
  }

  private deliver(packet: ChannelPacket<T>): void {
    let current: ChannelPacket<T> | undefined = packet;
    try {
      while (current && !this.closed) {
        this.nextIndex += 1;
        if (current.end) {
          this.close();
          this.onend?.();
          return;
        }
        if (current.message !== undefined) {
          this.onmessage?.(current.message);
        }
        if (this.closed) {
          return;
        }
        current = this.pending.get(this.nextIndex);
        if (current) {
          this.pending.delete(this.nextIndex);
        }
      }
    } finally {
      this.syncGapWatchdog();
    }
  }

  [SERIALIZE_TO_IPC_FN](): string {
    return `${IPC_CHANNEL_PREFIX}${this.id}`;
  }

  toJSON(): string {
    return `${IPC_CHANNEL_PREFIX}${this.id}`;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.pending.clear();
    this.clearGapWatchdog();
    const internals = getTauriInternals();
    try {
      internals?.unregisterCallback(this.id);
    } catch {
    }
  }
}

export interface TauriEventEnvelope<T> {
  readonly event: string;
  readonly id: number;
  readonly payload: T;
}

export async function tauriListen<T>(
  event: string,
  handler: (payload: T) => void,
): Promise<() => Promise<void>> {
  const internals = getTauriInternals();
  if (!internals) {
    return async () => undefined;
  }
  let active = true;
  const cbId = internals.transformCallback((raw: unknown) => {
    if (!active) return;
    const envelope = raw as TauriEventEnvelope<T> | undefined;
    if (envelope && typeof envelope === 'object' && 'payload' in envelope) {
      handler(envelope.payload);
    } else {
      handler(raw as T);
    }
  }, false);

  let eventId: number;
  try {
    eventId = await tauriInvoke<number>('plugin:event|listen', {
      event,
      target: { kind: 'Any' },
      handler: cbId,
    });
  } catch (err) {
    active = false;
    try {
      internals.unregisterCallback(cbId);
    } catch {
    }
    throw err;
  }

  return async () => {
    if (!active) return;
    active = false;
    try {
      await tauriInvoke('plugin:event|unlisten', { event, eventId });
    } catch {
    } finally {
      try {
        internals.unregisterCallback(cbId);
      } catch {
      }
    }
  };
}

let cachedHostInfoPromise: Promise<DesktopHostInfo | null> | null = null;

export function getDesktopHostInfo(): Promise<DesktopHostInfo | null> {
  if (!isTauriDesktop()) return Promise.resolve(null);
  if (!cachedHostInfoPromise) {
    cachedHostInfoPromise = tauriInvoke<DesktopHostInfo>('fs01_host_info').catch(() => null);
  }
  return cachedHostInfoPromise;
}

export async function reportDesktopMilestone(
  payload: DesktopMilestonePayload,
  options?: { readonly timeoutMs?: number },
): Promise<DesktopMilestoneRecord | null> {
  if (!isTauriDesktop()) return null;
  try {
    const invokeOptions: TauriInvokeCallOptions | undefined =
      options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined;
    return await tauriInvoke<DesktopMilestoneRecord>('fs01_report_milestone', { payload }, invokeOptions);
  } catch {
    return null;
  }
}

export async function finishDesktopSmoke(report: unknown, exitCode = 0): Promise<void> {
  if (import.meta.env.VITE_FS01_DESKTOP_SMOKE !== '1') return;
  if (!isTauriDesktop()) return;
  await tauriInvoke(
    'fs01_finish_smoke',
    {
      reportJson: JSON.stringify(report),
      exitCode,
    },
    { timeoutMs: 10_000 },
  );
}

let desktopSessionTokenCounter = 0;
let activeDesktopSessionToken: string | null = null;

function createDesktopSessionToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `fs01-desktop-${crypto.randomUUID()}`;
  }
  return `fs01-desktop-${Date.now().toString(36)}-${(++desktopSessionTokenCounter).toString(36)}`;
}

export function getDesktopSessionToken(): string {
  if (!activeDesktopSessionToken) {
    activeDesktopSessionToken = createDesktopSessionToken();
  }
  return activeDesktopSessionToken;
}

export function resetDesktopSessionTokenForTests(): void {
  activeDesktopSessionToken = null;
}
