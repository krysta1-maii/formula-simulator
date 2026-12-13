import {
  ProtocolException,
  validateFeasibilityEvalRequest,
  validateFeasibilityReport,
  type FeasibilityReportV1,
  type ParameterFeasibilitySliceV1,
  type ParameterRangeSpecV1,
  type PhysicsInputV1,
} from '@fs01/protocol';
import { getDesktopSessionToken, tauriInvoke } from './tauri-ipc';

export interface PlantFeasibilityIpcResponse {
  readonly cancelled: boolean;
  readonly revision: number;
  readonly report: FeasibilityReportV1 | null;
}

export interface TauriAsyncFeasibilityPort {
  checkPlantPoint(request: {
    readonly revision: number;
    readonly input: PhysicsInputV1;
    readonly signal: AbortSignal;
  }): Promise<FeasibilityReportV1>;
  scanPlantSlices(request: {
    readonly revision: number;
    readonly input: PhysicsInputV1;
    readonly ranges: readonly ParameterRangeSpecV1[];
    readonly signal: AbortSignal;
    readonly onSliceBatch?: (slices: readonly ParameterFeasibilitySliceV1[]) => void;
  }): Promise<readonly ParameterFeasibilitySliceV1[]>;
}

function createAbortError(message = 'Aborted'): Error {
  if (typeof DOMException === 'function') {
    return new DOMException(message, 'AbortError');
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function assertValidRevision(revision: number): void {
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw new ProtocolException('E_BAD_MESSAGE', 'revision must be a non-negative safe integer');
  }
}

function parsePlantFeasibilityResponse(raw: unknown): PlantFeasibilityIpcResponse {
  if (!raw || typeof raw !== 'object') {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      'Unexpected Tauri fs01_evaluate_plant_feasibility response type',
    );
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.cancelled !== 'boolean') {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      'fs01_evaluate_plant_feasibility response missing boolean cancelled field',
    );
  }
  if (typeof rec.revision !== 'number' || !Number.isSafeInteger(rec.revision) || rec.revision < 0) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      'fs01_evaluate_plant_feasibility response missing valid revision field',
    );
  }
  if (rec.cancelled) {
    return {
      cancelled: true,
      revision: rec.revision,
      report: null,
    };
  }
  if (rec.report === null || rec.report === undefined) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      'fs01_evaluate_plant_feasibility non-cancelled response missing report',
    );
  }
  return {
    cancelled: false,
    revision: rec.revision,
    report: validateFeasibilityReport(rec.report),
  };
}

export async function cancelPlantFeasibilityTauri(
  revision?: number | null,
): Promise<boolean> {
  if (revision !== undefined && revision !== null) {
    assertValidRevision(revision);
  }
  return tauriInvoke<boolean>('fs01_cancel_plant_feasibility', {
    revision: revision ?? null,
    sessionToken: getDesktopSessionToken(),
  });
}

export async function evaluatePlantFeasibilityTauri(request: {
  readonly revision: number;
  readonly input: PhysicsInputV1;
  readonly parameterRanges: readonly ParameterRangeSpecV1[];
  readonly signal: AbortSignal;
}): Promise<FeasibilityReportV1> {
  assertValidRevision(request.revision);
  if (request.signal.aborted) {
    void cancelPlantFeasibilityTauri(request.revision).catch(() => undefined);
    throw createAbortError();
  }
  const validated = validateFeasibilityEvalRequest({
    input: request.input,
    parameterRanges: [...request.parameterRanges],
  });

  let abortFired = false;
  let rejectOnAbort: ((err: Error) => void) | null = null;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectOnAbort = reject;
  });

  const onAbort = (): void => {
    abortFired = true;
    void cancelPlantFeasibilityTauri(request.revision).catch(() => undefined);
    rejectOnAbort?.(createAbortError());
  };
  request.signal.addEventListener('abort', onAbort, { once: true });

  const invokePromise = tauriInvoke<unknown>('fs01_evaluate_plant_feasibility', {
    revision: request.revision,
    requestJson: JSON.stringify(validated),
    sessionToken: getDesktopSessionToken(),
  });
  void invokePromise.catch(() => undefined);

  let rawResponse: unknown;
  try {
    rawResponse = await Promise.race([invokePromise, abortPromise]);
  } catch (err) {
    if (
      abortFired
      || request.signal.aborted
      || (err instanceof ProtocolException && err.code === 'E_CANCELLED')
    ) {
      throw createAbortError();
    }
    throw err;
  } finally {
    request.signal.removeEventListener('abort', onAbort);
    rejectOnAbort = null;
  }

  if (abortFired || request.signal.aborted) {
    throw createAbortError();
  }
  const parsed = parsePlantFeasibilityResponse(rawResponse);
  if (parsed.revision !== request.revision) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `fs01_evaluate_plant_feasibility revision mismatch: expected ${request.revision}, got ${parsed.revision}`,
    );
  }
  if (parsed.cancelled || !parsed.report) {
    throw createAbortError();
  }
  return parsed.report;
}

export function createTauriAsyncFeasibilityPort(): TauriAsyncFeasibilityPort {
  return {
    async checkPlantPoint(request) {
      return evaluatePlantFeasibilityTauri({
        revision: request.revision,
        input: request.input,
        parameterRanges: [],
        signal: request.signal,
      });
    },
    async scanPlantSlices(request) {
      assertValidRevision(request.revision);
      if (request.signal.aborted) {
        void cancelPlantFeasibilityTauri(request.revision).catch(() => undefined);
        throw createAbortError();
      }
      if (request.ranges.length === 0) {
        return [];
      }
      const report = await evaluatePlantFeasibilityTauri({
        revision: request.revision,
        input: request.input,
        parameterRanges: request.ranges,
        signal: request.signal,
      });
      if (request.signal.aborted) {
        throw createAbortError();
      }
      if (report.slices.length > 0) {
        request.onSliceBatch?.(report.slices);
      }
      return report.slices;
    },
  };
}
