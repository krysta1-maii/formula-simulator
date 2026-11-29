import { describe, expect, it } from 'vitest';
import {
  createTransferableBufferPairs, validateInputPatch, validatePhysicsInit,
  validateSweepRequest, validateWorkerEnvelope,
} from '../src';
import { makeInit, makeSweepRequest } from './fixtures';

describe('protocol runtime validation', () => {
  it('validates complete init and rejects epoch/version drift', () => {
    const pairs = createTransferableBufferPairs();
    const init = makeInit({ mode: 'transferable', core: pairs.core, extension: pairs.extension });
    expect(validatePhysicsInit(init)).toBe(init);
    expect(() => validatePhysicsInit({ ...init, protocolVersion: 4 })).toThrowError(
      expect.objectContaining({ code: 'E_PROTOCOL_VERSION' }));
    expect(() => validatePhysicsInit({ ...init, epoch: 0 })).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
    expect(() => validateWorkerEnvelope({
      protocol: 'fs01.worker.v5', sessionId: 's', epoch: 1, seq: 0, requestId: null,
    })).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
  });

  it('forbids clients from supplying derived impulseKind', () => {
    expect(() => validateInputPatch({
      excitation: {
        kind: 'impulseHeave', params: { impulseKind: 'roll' },
      },
    })).toThrowError(expect.objectContaining({ code: 'E_BAD_CONFIG' }));
  });

  it('accepts descending sweep axes but rejects clamping and fractional sample steps', () => {
    const request = makeSweepRequest();
    request.axes[0].start = 115;
    request.axes[0].end = 100;
    expect(validateSweepRequest(request)).toBe(request);
    expect(() => validateSweepRequest({
      ...request, axes: [{ ...request.axes[0], start: 1 }, request.axes[1]],
    })).toThrowError(expect.objectContaining({ code: 'E_SWEEP_INVALID' }));
    expect(() => validateSweepRequest({ ...request, durationS: 0.021 })).toThrowError(
      expect.objectContaining({ code: 'E_SWEEP_INVALID' }));
  });
});
