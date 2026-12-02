import { ProtocolException } from '@fs01/protocol';

type ProtocolErrorCode = ConstructorParameters<typeof ProtocolException>[0];

const SERIALIZE_TO_IPC_FN = '__TAURI_TO_IPC_KEY__';
const IPC_CHANNEL_PREFIX = '__CHANNEL__:';

export interface TauriInvokeOptions {
  readonly headers?: Record<string, string>;
}

interface TauriInternals {
  invoke: (cmd: string, payload?: unknown, options?: TauriInvokeOptions) => Promise<unknown>;
  transformCallback: (callback: (payload: unknown) => void, once?: boolean) => number;
  unregisterCallback: (id: number) => void;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals;
  }
}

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
  readonly milestone: 'fs01-shell-ready' | 'fs01-app-ready';
  readonly webElapsedMs?: number | null;
  readonly transport?: string | null;
  readonly backend?: string | null;
  readonly deferredNoHwGpu?: boolean;
  readonly gpuAdapterInfo?: string | null;
}

export interface DesktopMilestoneRecord {
  readonly spawnToShellReadyMs: number | null;
  readonly spawnToAppReadyMs: number | null;
  readonly webShellReadyMs: number | null;
  readonly webAppReadyMs: number | null;
  readonly transport: string | null;
  readonly backend: string | null;
  readonly deferredNoHwGpu: boolean;
  readonly gpuAdapterInfo: string | null;
}

function getInternals(): TauriInternals | null {
  if (typeof window === 'undefined') return null;
  const internals = window.__TAURI_INTERNALS__;
  if (
    internals
    && typeof internals.invoke === 'function'
    && typeof internals.transformCallback === 'function'
  ) {
    return internals;
  }
  return null;
}

/** Returns true when running inside the Tauri v2 desktop WebView host. */
export function isTauriDesktop(): boolean {
  if (getInternals() !== null) return true;
  if (typeof window !== 'undefined' && window.location) {
    const proto = window.location.protocol;
    const host = window.location.hostname;
    if (proto === 'tauri:' || host === 'tauri.localhost') {
      return true;
    }
  }
  return false;
}

/** Returns true when the current window is the detached secondary oscilloscope window. */
export function isDetachedOscilloscopeWindow(): boolean {
  if (typeof window === 'undefined' || !window.location) return false;
  try {
    return new URLSearchParams(window.location.search).get('window') === 'oscilloscope';
  } catch {
    return false;
  }
}

const KNOWN_ERROR_CODES = new Set<string>([
  'E_PROTOCOL_VERSION',
  'E_BAD_MESSAGE',
  'E_BAD_CONFIG',
  'E_INVALID_CONFIG',
  'E_STALE_REVISION',
  'E_BAD_SEQUENCE',
  'E_NOT_READY',
  'E_DISPOSED',
  'E_BUSY',
  'E_UNSUPPORTED',
  'E_WASM_INIT',
  'E_SAB_UNAVAILABLE',
  'E_BUFFER_DETACHED',
  'E_NUMERICS',
  'E_SNAPSHOT_INVALID',
  'E_REPLAY_INCOMPATIBLE',
  'E_SWEEP_INVALID',
  'E_CANCELLED',
  'E_MIGRATION',
  'E_IO',
  'E_INTERNAL',
]);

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

/** Invokes a Tauri v2 Rust command with JSON arguments. */
export async function tauriInvoke<T>(
  cmd: string,
  args?: Record<string, unknown>,
  options?: TauriInvokeOptions,
): Promise<T> {
  const internals = getInternals();
  if (!internals) {
    throw new ProtocolException('E_UNSUPPORTED', `Tauri desktop IPC unavailable for command ${cmd}`);
  }
  try {
    return (await internals.invoke(cmd, args ?? {}, options)) as T;
  } catch (err) {
    throw mapDesktopError(err);
  }
}

/**
 * Invokes a Tauri v2 Rust command sending raw binary bytes (`InvokeBody::Raw`)
 * with zero JSON array serialization.
 */
export async function tauriInvokeRaw<T>(
  cmd: string,
  data: Uint8Array | ArrayBuffer,
  headers?: Record<string, string>,
): Promise<T> {
  const internals = getInternals();
  if (!internals) {
    throw new ProtocolException('E_UNSUPPORTED', `Tauri desktop IPC unavailable for command ${cmd}`);
  }
  try {
    const body = data instanceof Uint8Array
      ? (data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
        ? data
        : data.slice())
      : data;
    return (await internals.invoke(cmd, body, headers ? { headers } : undefined)) as T;
  } catch (err) {
    throw mapDesktopError(err);
  }
}

interface ChannelPacket<T> {
  readonly message?: T;
  readonly end?: boolean;
  readonly index: number;
}

/**
 * Ordered Tauri v2 `ipc::Channel` client supporting raw binary `ArrayBuffer` frames
 * without requiring `@tauri-apps/api`.
 */
export class TauriBinaryChannel<T = ArrayBuffer> {
  readonly id: number;
  onmessage: ((message: T) => void) | null = null;
  onend: (() => void) | null = null;

  private readonly pending = new Map<number, ChannelPacket<T>>();
  private nextIndex = 0;
  private closed = false;

  constructor(onmessage?: (message: T) => void, onend?: () => void) {
    const internals = getInternals();
    if (!internals) {
      throw new ProtocolException('E_UNSUPPORTED', 'Tauri desktop IPC unavailable for Channel');
    }
    if (onmessage) this.onmessage = onmessage;
    if (onend) this.onend = onend;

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
      }
    }, false);
  }

  private deliver(packet: ChannelPacket<T>): void {
    let current: ChannelPacket<T> | undefined = packet;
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
      current = this.pending.get(this.nextIndex);
      if (current) {
        this.pending.delete(this.nextIndex);
      }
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
    const internals = getInternals();
    try {
      internals?.unregisterCallback(this.id);
    } catch {
      // Ignore cleanup errors during window teardown.
    }
  }
}

export interface TauriEventEnvelope<T> {
  readonly event: string;
  readonly id: number;
  readonly payload: T;
}

/** Listens to a lightweight scalar Tauri v2 event and returns an async unlisten cleanup fn. */
export async function tauriListen<T>(
  event: string,
  handler: (payload: T) => void,
): Promise<() => Promise<void>> {
  const internals = getInternals();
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

  const eventId = await tauriInvoke<number>('plugin:event|listen', {
    event,
    target: { kind: 'Any' },
    handler: cbId,
  });

  return async () => {
    if (!active) return;
    active = false;
    try {
      await tauriInvoke('plugin:event|unlisten', { event, eventId });
    } catch {
      // Ignore unlisten errors on shutdown.
    } finally {
      try {
        internals.unregisterCallback(cbId);
      } catch {
        // Ignore.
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
): Promise<DesktopMilestoneRecord | null> {
  if (!isTauriDesktop()) return null;
  try {
    return await tauriInvoke<DesktopMilestoneRecord>('fs01_report_milestone', { payload });
  } catch {
    return null;
  }
}

export async function finishDesktopSmoke(report: unknown, exitCode = 0): Promise<void> {
  if (!isTauriDesktop()) return;
  await tauriInvoke('fs01_finish_smoke', {
    reportJson: JSON.stringify(report),
    exitCode,
  });
}
