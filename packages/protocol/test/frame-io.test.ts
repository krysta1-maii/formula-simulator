import { describe, expect, it } from 'vitest';
import {
  CORE_FRAME_LAYOUT, FRAME_EXTENSION_LAYOUT, SOLVER_FLAGS_MAX, copyFramePair, createCoreFrameView,
  createFrameExtensionView, isValidSolverFlags, isValidTireStatusCode, readFrameArray,
  readFrameHeader, readFrameScalar, writeCoreFrameField, writeExtensionFrameField, writeFrameHeader,
} from '../src';

describe('144/30 frame readers and writers', () => {
  it('reads and writes scalar and corner-major array fields at frozen offsets', () => {
    const coreBuffer = new ArrayBuffer(1152);
    const extensionBuffer = new ArrayBuffer(240);
    const core = createCoreFrameView(coreBuffer);
    const extension = createFrameExtensionView(extensionBuffer);
    writeFrameHeader(core, {
      frameSeq: 9, simTime: 0.09, revisions: { geometryRevision: 2, setupRevision: 3 }, solverFlags: 1,
    });
    writeCoreFrameField(core, 'aero_drag_n', 123.5);
    writeCoreFrameField(core, 'wheel_pos', Float64Array.from({ length: 12 }, (_, index) => index + 0.5));
    writeExtensionFrameField(extension, 'cg_world', [1, 2, 3]);
    writeExtensionFrameField(extension, 'aero_flap_rad', [0.1, 0.2]);
    expect(readFrameScalar(CORE_FRAME_LAYOUT, core, 'aero_drag_n')).toBe(123.5);
    expect([...readFrameArray(CORE_FRAME_LAYOUT, core, 'wheel_pos')]).toEqual(
      Array.from({ length: 12 }, (_, index) => index + 0.5));
    expect([...readFrameArray(FRAME_EXTENSION_LAYOUT, extension, 'cg_world')]).toEqual([1, 2, 3]);
    expect(readFrameHeader(core)).toEqual({
      frameSeq: 9, simTime: 0.09, revisions: { geometryRevision: 2, setupRevision: 3 }, solverFlags: 1,
    });
    const coreCopy = new Float64Array(144);
    const extensionCopy = new Float64Array(30);
    copyFramePair(core, extension, coreCopy, extensionCopy);
    expect(coreCopy).toEqual(core);
    expect(extensionCopy).toEqual(extension);
  });

  it('rejects invalid capacities and non-finite writes', () => {
    const core = new Float64Array(144);
    expect(() => writeCoreFrameField(core, 'body_pos', [1, 2])).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
    expect(() => writeCoreFrameField(core, 'sim_time', Number.NaN)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
    expect(() => readFrameScalar(CORE_FRAME_LAYOUT, new Float64Array(143), 'sim_time')).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
  });

  it('allows quiet NaN only for motion_ratio and rocker_residual_mm and enforces solver_flags/tire_status_code (P2-5)', () => {
    const core = new Float64Array(144);
    const extension = new Float64Array(30);

    // Quiet NaN allowed for motion_ratio & rocker_residual_mm, Infinity still rejected
    writeCoreFrameField(core, 'motion_ratio', [1.1, Number.NaN, 0.9, Number.NaN]);
    expect(Number.isNaN(readFrameArray(CORE_FRAME_LAYOUT, core, 'motion_ratio')[1]!)).toBe(true);
    writeExtensionFrameField(extension, 'rocker_residual_mm', [0.01, Number.NaN, 0.02, 0.03]);
    expect(Number.isNaN(readFrameArray(FRAME_EXTENSION_LAYOUT, extension, 'rocker_residual_mm')[1]!)).toBe(true);

    for (const bad of [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => writeCoreFrameField(core, 'motion_ratio', [1, bad, 1, 1])).toThrowError(
        expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
      expect(() => writeExtensionFrameField(extension, 'rocker_residual_mm', [0, bad, 0, 0])).toThrowError(
        expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
    }
    expect(() => writeCoreFrameField(core, 'body_pos', [0, Number.NaN, 0])).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
    expect(() => writeExtensionFrameField(extension, 'cg_world', [0, Number.NaN, 0])).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }));

    // Strict solver_flags validation: bits 0..1 != 3, bits 7..8 != 3, <= 0x7ff
    const maxValidFlags = 0x77e; // solver=2(failed), bits 2..6=1, contact=2(TIRE_DYNAMIC), replay=1, configPending=1
    expect(isValidSolverFlags(0)).toBe(true);
    expect(isValidSolverFlags(64)).toBe(true);
    expect(isValidSolverFlags(maxValidFlags)).toBe(true);
    writeFrameHeader(core, {
      frameSeq: 1, simTime: 0, revisions: { geometryRevision: 0, setupRevision: 0 }, solverFlags: maxValidFlags,
    });
    expect(readFrameHeader(core).solverFlags).toBe(maxValidFlags);

    for (const badFlags of [3, 64 | 3, 3 << 7, 64 | (3 << 7), SOLVER_FLAGS_MAX + 1, 1 << 12, -1, 1.5, Number.NaN]) {
      expect(isValidSolverFlags(badFlags)).toBe(false);
      core[4] = badFlags;
      expect(() => readFrameHeader(core)).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
      expect(() => writeFrameHeader(core, {
        frameSeq: 1, simTime: 0, revisions: { geometryRevision: 0, setupRevision: 0 }, solverFlags: badFlags,
      })).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
    }

    // Tire status codes: 0..4 valid, others invalid
    for (const code of [0, 1, 2, 3, 4]) expect(isValidTireStatusCode(code)).toBe(true);
    for (const bad of [-1, 5, 6, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(isValidTireStatusCode(bad)).toBe(false);
    }
  });
});
