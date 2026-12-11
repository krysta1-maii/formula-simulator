import type { IncomingMessage, ServerResponse } from 'node:http';

export const DEFAULT_DEV_SWEEP_PREFIX: string;

export interface ResolveDevSweepCliBinOptions {
  readonly root?: string;
  readonly binPath?: string | null;
}

export function resolveDevSweepCliBin(options?: ResolveDevSweepCliBinOptions): string;

export interface DevSweepBridgeStderrEvent {
  readonly runId: string;
  readonly code: number | null;
  readonly signal: string | null;
  readonly stderr: string;
}

export interface CreateDevSweepBridgeOptions {
  readonly root?: string;
  readonly binPath?: string | null;
  readonly prefix?: string;
  readonly threads?: number | null;
  readonly requireBin?: boolean;
  readonly onStderrError?: ((event: DevSweepBridgeStderrEvent) => void) | null;
}

export interface DevSweepBridgeRequestContext {
  readonly url: URL;
  readonly method: string;
  readonly isolationHeaders?: Readonly<Record<string, string>>;
}

export interface DevSweepBridge {
  readonly prefix: string;
  readonly binPath: string;
  handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    ctx: DevSweepBridgeRequestContext,
  ): Promise<boolean>;
  buildInitScript(): string;
  close(): Promise<void>;
}

export function createDevSweepBridge(options?: CreateDevSweepBridgeOptions): DevSweepBridge;
