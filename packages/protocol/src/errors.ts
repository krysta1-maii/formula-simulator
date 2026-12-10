import type { ProtocolError, ProtocolErrorCode } from './backend';

export const PROTOCOL_ERROR_CODES = [
  'E_PROTOCOL_VERSION', 'E_BAD_MESSAGE', 'E_BAD_CONFIG', 'E_INFEASIBLE',
  'E_STALE_REVISION', 'E_BAD_SEQUENCE', 'E_NOT_READY', 'E_DISPOSED',
  'E_BUSY', 'E_UNSUPPORTED', 'E_WASM_INIT', 'E_SAB_UNAVAILABLE',
  'E_BUFFER_DETACHED', 'E_NUMERICS', 'E_SNAPSHOT_INVALID',
  'E_REPLAY_INCOMPATIBLE', 'E_SWEEP_INVALID', 'E_CANCELLED',
  'E_IO', 'E_INTERNAL',
] as const satisfies readonly ProtocolErrorCode[];

const FATAL_CODES: ReadonlySet<ProtocolErrorCode> = new Set([
  'E_PROTOCOL_VERSION', 'E_WASM_INIT', 'E_BUFFER_DETACHED', 'E_NUMERICS', 'E_INTERNAL',
]);

export interface ProtocolExceptionOptions {
  sessionId?: string | null;
  requestId?: string | null;
  fatal?: boolean;
  details?: Record<string, unknown> | null;
  cause?: unknown;
}

export class ProtocolException extends Error implements ProtocolError {
  readonly code: ProtocolErrorCode;
  readonly sessionId: string | null;
  readonly requestId: string | null;
  readonly fatal: boolean;
  readonly details: Record<string, unknown> | null;

  constructor(code: ProtocolErrorCode, message: string, options: ProtocolExceptionOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ProtocolError';
    this.code = code;
    this.sessionId = options.sessionId ?? null;
    this.requestId = options.requestId ?? null;
    this.fatal = options.fatal ?? FATAL_CODES.has(code);
    this.details = options.details ?? null;
  }

  toProtocolError(): ProtocolError {
    return {
      code: this.code,
      sessionId: this.sessionId,
      requestId: this.requestId,
      fatal: this.fatal,
      message: this.message,
      details: this.details,
    };
  }
}

export function isProtocolError(value: unknown): value is ProtocolError {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<ProtocolError>;
  return typeof candidate.code === 'string'
    && (PROTOCOL_ERROR_CODES as readonly string[]).includes(candidate.code)
    && typeof candidate.message === 'string'
    && typeof candidate.fatal === 'boolean';
}

export function asProtocolException(
  error: unknown,
  fallbackCode: ProtocolErrorCode = 'E_INTERNAL',
  options: ProtocolExceptionOptions = {},
): ProtocolException {
  if (error instanceof ProtocolException) {
    const sessionId = error.sessionId ?? options.sessionId ?? null;
    const requestId = error.requestId ?? options.requestId ?? null;
    if (sessionId === error.sessionId && requestId === error.requestId) {
      return error;
    }
    return new ProtocolException(error.code, error.message, {
      sessionId,
      requestId,
      fatal: error.fatal,
      details: error.details,
      cause: error,
    });
  }
  if (isProtocolError(error)) {
    return new ProtocolException(error.code as ProtocolErrorCode, error.message, {
      sessionId: error.sessionId ?? options.sessionId ?? null,
      requestId: error.requestId ?? options.requestId ?? null,
      fatal: error.fatal,
      details: error.details,
      cause: error,
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new ProtocolException(fallbackCode, message, { ...options, cause: error });
}
