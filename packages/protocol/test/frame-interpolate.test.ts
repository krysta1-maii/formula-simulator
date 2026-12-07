import { describe, expect, it } from 'vitest';
import {
  CORE_FRAME_DISCRETE_OFFSETS,
  CORE_FRAME_OFFSETS,
  CORE_FRAME_QUAT_OFFSETS,
  CORE_FRAME_WORD_COUNT,
  FRAME_EXTENSION_ANGLE_DEG_OFFSETS,
  FRAME_EXTENSION_OFFSETS,
  FRAME_EXTENSION_WORD_COUNT,
  FRAME_PAIR_WORD_COUNT,
  evaluateEpisodeFrameAtTime,
  readFrameHeader,
} from '../src';

function axisAngleQuat(ax: number, ay: number, az: number, angleRad: number): [number, number, number, number] {
  const len = Math.hypot(ax, ay, az);
  const half = angleRad * 0.5;
  const s = Math.sin(half) / len;
  return [Math.cos(half), ax * s, ay * s, az * s];
}

function writeSample(
  frames: Float64Array,
  sampleIndex: number,
  coreValues: Partial<Record<number, number>>,
  extValues: Partial<Record<number, number>> = {},
): void {
  const base = sampleIndex * FRAME_PAIR_WORD_COUNT;
  // Valid identity defaults
  frames[base + CORE_FRAME_OFFSETS.frame_seq] = sampleIndex + 1;
  frames[base + CORE_FRAME_OFFSETS.sim_time] = sampleIndex * 0.01;
  frames[base + CORE_FRAME_OFFSETS.geometry_revision] = 1;
  frames[base + CORE_FRAME_OFFSETS.setup_revision] = 1;
  frames[base + CORE_FRAME_OFFSETS.solver_flags] = 0x40; // finite=1
  frames[base + CORE_FRAME_OFFSETS.body_quat] = 1;
  for (let corner = 0; corner < 4; corner += 1) {
    frames[base + CORE_FRAME_OFFSETS.wheel_quat + corner * 4] = 1;
  }

  for (const [k, v] of Object.entries(coreValues)) {
    if (v !== undefined) frames[base + Number(k)] = v;
  }
  const extBase = base + CORE_FRAME_WORD_COUNT;
  for (const [k, v] of Object.entries(extValues)) {
    if (v !== undefined) frames[extBase + Number(k)] = v;
  }
}

describe('evaluateEpisodeFrameAtTime zero-allocation frame interpolator', () => {
  it('exports exact frozen discrete, quaternion, and angle-deg offsets', () => {
    expect([...CORE_FRAME_DISCRETE_OFFSETS]).toEqual([0, 2, 3, 4, 134, 135, 136, 137]);
    expect([...CORE_FRAME_QUAT_OFFSETS]).toEqual([8, 34, 38, 42, 46]);
    expect([...FRAME_EXTENSION_ANGLE_DEG_OFFSETS]).toEqual([6, 7, 8]);
  });

  it('copies the nearest clamped sample verbatim when snapToSample = true', () => {
    const sampleCount = 5;
    const frames = new Float64Array(sampleCount * FRAME_PAIR_WORD_COUNT);
    for (let k = 0; k < sampleCount; k += 1) {
      writeSample(
        frames,
        k,
        {
          [CORE_FRAME_OFFSETS.frame_seq]: 100 + k,
          [CORE_FRAME_OFFSETS.sim_time]: k * 0.01,
          [CORE_FRAME_OFFSETS.body_pos]: k * 1.5,
          [CORE_FRAME_OFFSETS.normal_load]: 1500 + k * 250,
          [CORE_FRAME_OFFSETS.tire_status_code]: k % 5,
          [CORE_FRAME_OFFSETS.motion_ratio]: k === 2 ? Number.NaN : 1.0 + k * 0.1,
        },
        {
          [FRAME_EXTENSION_OFFSETS.cg_world]: k * 2.0,
          [FRAME_EXTENSION_OFFSETS.rocker_residual_mm]: k === 2 ? Number.NaN : k * 0.05,
        },
      );
    }

    const outCore = new Float64Array(CORE_FRAME_WORD_COUNT);
    const outExt = new Float64Array(FRAME_EXTENSION_WORD_COUNT);

    expect(evaluateEpisodeFrameAtTime(frames, sampleCount, 100, 0.014, true, outCore, outExt)).toBe(1);
    expect(outCore[CORE_FRAME_OFFSETS.frame_seq]).toBe(101);
    expect(outCore[CORE_FRAME_OFFSETS.body_pos]).toBe(1.5);
    expect(outExt[FRAME_EXTENSION_OFFSETS.cg_world]).toBe(2.0);

    expect(evaluateEpisodeFrameAtTime(frames, sampleCount, 100, 0.016, true, outCore, outExt)).toBe(2);
    expect(outCore[CORE_FRAME_OFFSETS.frame_seq]).toBe(102);
    expect(outCore[CORE_FRAME_OFFSETS.tire_status_code]).toBe(2);
    expect(outCore[CORE_FRAME_OFFSETS.motion_ratio]).toBeNaN();
    expect(outExt[FRAME_EXTENSION_OFFSETS.rocker_residual_mm]).toBeNaN();
  });

  it('linearly interpolates continuous scalars/vectors while keeping all discrete fields at left endpoint', () => {
    const frames = new Float64Array(2 * FRAME_PAIR_WORD_COUNT);
    writeSample(
      frames,
      0,
      {
        [CORE_FRAME_OFFSETS.frame_seq]: 10,
        [CORE_FRAME_OFFSETS.sim_time]: 0.0,
        [CORE_FRAME_OFFSETS.geometry_revision]: 3,
        [CORE_FRAME_OFFSETS.setup_revision]: 7,
        [CORE_FRAME_OFFSETS.solver_flags]: 0x44, // finite + bottomed
        [CORE_FRAME_OFFSETS.body_pos]: 1.0,
        [CORE_FRAME_OFFSETS.body_pos + 1]: 0.3,
        [CORE_FRAME_OFFSETS.body_pos + 2]: -0.2,
        [CORE_FRAME_OFFSETS.vel_road]: 40.0,
        [CORE_FRAME_OFFSETS.wheel_angle]: 10.0,
        [CORE_FRAME_OFFSETS.normal_load]: 1800.0,
        [CORE_FRAME_OFFSETS.tire_status_code]: 0, // GRIP
        [CORE_FRAME_OFFSETS.tire_status_code + 1]: 1, // LIFT
        [CORE_FRAME_OFFSETS.tire_status_code + 2]: 2, // LOCK
        [CORE_FRAME_OFFSETS.tire_status_code + 3]: 3, // SPIN
        [CORE_FRAME_OFFSETS.aero_downforce_n]: 4000.0,
        [CORE_FRAME_OFFSETS.aero_drag_n]: 1200.0,
      },
      {
        [FRAME_EXTENSION_OFFSETS.cg_world]: 1.2,
        [FRAME_EXTENSION_OFFSETS.road_u_mm]: 0.0,
        [FRAME_EXTENSION_OFFSETS.aero_flap_rad]: -0.3,
      },
    );
    writeSample(
      frames,
      1,
      {
        [CORE_FRAME_OFFSETS.frame_seq]: 11,
        [CORE_FRAME_OFFSETS.sim_time]: 0.01,
        [CORE_FRAME_OFFSETS.geometry_revision]: 4,
        [CORE_FRAME_OFFSETS.setup_revision]: 9,
        [CORE_FRAME_OFFSETS.solver_flags]: 0x148, // finite + lifted + TIRE_DYNAMIC
        [CORE_FRAME_OFFSETS.body_pos]: 3.0,
        [CORE_FRAME_OFFSETS.body_pos + 1]: 0.5,
        [CORE_FRAME_OFFSETS.body_pos + 2]: 0.2,
        [CORE_FRAME_OFFSETS.vel_road]: 44.0,
        [CORE_FRAME_OFFSETS.wheel_angle]: 14.0,
        [CORE_FRAME_OFFSETS.normal_load]: 2200.0,
        [CORE_FRAME_OFFSETS.tire_status_code]: 4, // SLIDE
        [CORE_FRAME_OFFSETS.tire_status_code + 1]: 0,
        [CORE_FRAME_OFFSETS.tire_status_code + 2]: 4,
        [CORE_FRAME_OFFSETS.tire_status_code + 3]: 4,
        [CORE_FRAME_OFFSETS.aero_downforce_n]: 5000.0,
        [CORE_FRAME_OFFSETS.aero_drag_n]: 1400.0,
      },
      {
        [FRAME_EXTENSION_OFFSETS.cg_world]: 3.2,
        [FRAME_EXTENSION_OFFSETS.road_u_mm]: 20.0,
        [FRAME_EXTENSION_OFFSETS.aero_flap_rad]: -0.1,
      },
    );

    const outCore = new Float64Array(CORE_FRAME_WORD_COUNT);
    const outExt = new Float64Array(FRAME_EXTENSION_WORD_COUNT);

    const idx = evaluateEpisodeFrameAtTime(frames, 2, 100, 0.005, false, outCore, outExt);
    expect(idx).toBe(0);

    // Continuous scalars linearly interpolated at alpha = 0.5
    expect(outCore[CORE_FRAME_OFFSETS.sim_time]).toBeCloseTo(0.005, 12);
    expect(outCore[CORE_FRAME_OFFSETS.body_pos]).toBeCloseTo(2.0, 12);
    expect(outCore[CORE_FRAME_OFFSETS.body_pos + 1]).toBeCloseTo(0.4, 12);
    expect(outCore[CORE_FRAME_OFFSETS.body_pos + 2]).toBeCloseTo(0.0, 12);
    expect(outCore[CORE_FRAME_OFFSETS.vel_road]).toBeCloseTo(42.0, 12);
    expect(outCore[CORE_FRAME_OFFSETS.wheel_angle]).toBeCloseTo(12.0, 12);
    expect(outCore[CORE_FRAME_OFFSETS.normal_load]).toBeCloseTo(2000.0, 12);
    expect(outCore[CORE_FRAME_OFFSETS.aero_downforce_n]).toBeCloseTo(4500.0, 12);
    expect(outCore[CORE_FRAME_OFFSETS.aero_drag_n]).toBeCloseTo(1300.0, 12);
    expect(outExt[FRAME_EXTENSION_OFFSETS.cg_world]).toBeCloseTo(2.2, 12);
    expect(outExt[FRAME_EXTENSION_OFFSETS.road_u_mm]).toBeCloseTo(10.0, 12);
    expect(outExt[FRAME_EXTENSION_OFFSETS.aero_flap_rad]).toBeCloseTo(-0.2, 12);

    // Every single discrete field strictly preserved from left endpoint (sample 0)
    expect(outCore[CORE_FRAME_OFFSETS.frame_seq]).toBe(10);
    expect(outCore[CORE_FRAME_OFFSETS.geometry_revision]).toBe(3);
    expect(outCore[CORE_FRAME_OFFSETS.setup_revision]).toBe(7);
    expect(outCore[CORE_FRAME_OFFSETS.solver_flags]).toBe(0x44);
    expect(outCore[CORE_FRAME_OFFSETS.tire_status_code]).toBe(0);
    expect(outCore[CORE_FRAME_OFFSETS.tire_status_code + 1]).toBe(1);
    expect(outCore[CORE_FRAME_OFFSETS.tire_status_code + 2]).toBe(2);
    expect(outCore[CORE_FRAME_OFFSETS.tire_status_code + 3]).toBe(3);

    // Validated header read succeeds without throwing on fractional seq/flags
    expect(readFrameHeader(outCore)).toEqual({
      frameSeq: 10,
      simTime: 0.005,
      solverFlags: 0x44,
      revisions: { geometryRevision: 3, setupRevision: 7 },
    });
  });

  it('performs shortest-arc normalized quaternion nlerp across hemispheres for body_quat and all 4 wheel_quat', () => {
    const frames = new Float64Array(2 * FRAME_PAIR_WORD_COUNT);
    const angles0 = [0.0, 0.1, -0.2, 0.3, -0.15];
    const angles1 = [0.4, 0.5, 0.2, 0.7, 0.25];
    const axes: ReadonlyArray<readonly [number, number, number]> = [
      [0, 1, 0],
      [0, 1, 0],
      [0, 0, 1],
      [1, 0, 0],
      [0, 1, 1],
    ];

    const c0: Record<number, number> = {};
    const c1: Record<number, number> = {};
    for (let qi = 0; qi < CORE_FRAME_QUAT_OFFSETS.length; qi += 1) {
      const off = CORE_FRAME_QUAT_OFFSETS[qi]!;
      const [ax, ay, az] = axes[qi]!;
      const q0 = axisAngleQuat(ax, ay, az, angles0[qi]!);
      const q1 = axisAngleQuat(ax, ay, az, angles1[qi]!);
      // Negate q1 so dot(q0, -q1) < 0, forcing cross-hemisphere sign flip!
      const q1Neg: [number, number, number, number] = [-q1[0], -q1[1], -q1[2], -q1[3]];
      const dot = q0[0] * q1Neg[0] + q0[1] * q1Neg[1] + q0[2] * q1Neg[2] + q0[3] * q1Neg[3];
      expect(dot).toBeLessThan(0);

      for (let c = 0; c < 4; c += 1) {
        c0[off + c] = q0[c]!;
        c1[off + c] = q1Neg[c]!;
      }
    }

    writeSample(frames, 0, c0);
    writeSample(frames, 1, c1);

    const outCore = new Float64Array(CORE_FRAME_WORD_COUNT);
    const outExt = new Float64Array(FRAME_EXTENSION_WORD_COUNT);
    evaluateEpisodeFrameAtTime(frames, 2, 100, 0.005, false, outCore, outExt);

    for (let qi = 0; qi < CORE_FRAME_QUAT_OFFSETS.length; qi += 1) {
      const off = CORE_FRAME_QUAT_OFFSETS[qi]!;
      const [ax, ay, az] = axes[qi]!;
      const w = outCore[off]!;
      const x = outCore[off + 1]!;
      const y = outCore[off + 2]!;
      const z = outCore[off + 3]!;
      expect(Math.hypot(w, x, y, z)).toBeCloseTo(1.0, 12);

      // Exact midpoint of same-axis rotations equals axisAngle at average angle
      const expected = axisAngleQuat(ax, ay, az, 0.5 * (angles0[qi]! + angles1[qi]!));
      const alignment = Math.abs(
        w * expected[0] + x * expected[1] + y * expected[2] + z * expected[3],
      );
      expect(alignment).toBeCloseTo(1.0, 12);
    }

    // Exact antipodal identical rotation (q1 = -q0, dot = -1) stays equivalent to q0
    const qSame = axisAngleQuat(0, 1, 0, 0.6);
    writeSample(frames, 0, {
      [CORE_FRAME_OFFSETS.body_quat]: qSame[0],
      [CORE_FRAME_OFFSETS.body_quat + 1]: qSame[1],
      [CORE_FRAME_OFFSETS.body_quat + 2]: qSame[2],
      [CORE_FRAME_OFFSETS.body_quat + 3]: qSame[3],
    });
    writeSample(frames, 1, {
      [CORE_FRAME_OFFSETS.body_quat]: -qSame[0],
      [CORE_FRAME_OFFSETS.body_quat + 1]: -qSame[1],
      [CORE_FRAME_OFFSETS.body_quat + 2]: -qSame[2],
      [CORE_FRAME_OFFSETS.body_quat + 3]: -qSame[3],
    });
    evaluateEpisodeFrameAtTime(frames, 2, 100, 0.005, false, outCore, outExt);
    const sameAlign = Math.abs(
      outCore[8]! * qSame[0] + outCore[9]! * qSame[1] + outCore[10]! * qSame[2] + outCore[11]! * qSame[3],
    );
    expect(sameAlign).toBeCloseTo(1.0, 12);
  });

  it('interpolates euler_deg across ±180° wrap, preserves NaN safely, and snaps exact IEEE-754 sample times', () => {
    const sampleCount = 35;
    const frames = new Float64Array(sampleCount * FRAME_PAIR_WORD_COUNT);
    for (let k = 0; k < sampleCount; k += 1) {
      writeSample(
        frames,
        k,
        {
          [CORE_FRAME_OFFSETS.frame_seq]: k + 1,
          [CORE_FRAME_OFFSETS.solver_flags]: k === 29 ? 0x44 : 0x40,
          [CORE_FRAME_OFFSETS.motion_ratio]: k === 1 ? Number.NaN : 1.05,
        },
        {
          [FRAME_EXTENSION_OFFSETS.euler_deg]: k === 0 ? -1.0 : 1.0,
          [FRAME_EXTENSION_OFFSETS.euler_deg + 1]: k === 0 ? 0.5 : -0.5,
          [FRAME_EXTENSION_OFFSETS.euler_deg + 2]: k === 0 ? 178.0 : -178.0,
          [FRAME_EXTENSION_OFFSETS.rocker_residual_mm]: k === 0 ? Number.NaN : 0.2,
        },
      );
    }

    const outCore = new Float64Array(CORE_FRAME_WORD_COUNT);
    const outExt = new Float64Array(FRAME_EXTENSION_WORD_COUNT);

    // Midpoint across yaw wrap 178° -> -178° must cross ±180°, not 0°
    evaluateEpisodeFrameAtTime(frames, sampleCount, 100, 0.005, false, outCore, outExt);
    expect(Math.abs(outExt[FRAME_EXTENSION_OFFSETS.euler_deg + 2]!)).toBeCloseTo(180.0, 12);
    expect(outExt[FRAME_EXTENSION_OFFSETS.euler_deg]).toBeCloseTo(0.0, 12);
    expect(outExt[FRAME_EXTENSION_OFFSETS.euler_deg + 1]).toBeCloseTo(0.0, 12);

    // Finite-to-NaN preserves left finite value; NaN-to-finite stays NaN
    expect(outCore[CORE_FRAME_OFFSETS.motion_ratio]).toBe(1.05);
    expect(outExt[FRAME_EXTENSION_OFFSETS.rocker_residual_mm]).toBeNaN();

    // IEEE-754 edge case: 0.29 * 100 === 28.999999999999996 must still resolve cleanly to sample 29
    const resolved = evaluateEpisodeFrameAtTime(frames, sampleCount, 100, 0.29, false, outCore, outExt);
    expect(resolved).toBe(29);
    expect(outCore[CORE_FRAME_OFFSETS.frame_seq]).toBe(30);
    expect(outCore[CORE_FRAME_OFFSETS.solver_flags]).toBe(0x44);
  });

  it('safely clamps sampleCount === 1, tSec <= 0, tSec >= T, and non-finite tSec, and validates buffers', () => {
    const single = new Float64Array(FRAME_PAIR_WORD_COUNT);
    writeSample(single, 0, { [CORE_FRAME_OFFSETS.frame_seq]: 7, [CORE_FRAME_OFFSETS.body_pos]: 4.2 });

    const outCore = new Float64Array(CORE_FRAME_WORD_COUNT);
    const outExt = new Float64Array(FRAME_EXTENSION_WORD_COUNT);

    for (const t of [-10, 0, 0.5, 99, Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]) {
      expect(evaluateEpisodeFrameAtTime(single, 1, 100, t, false, outCore, outExt)).toBe(0);
      expect(outCore[CORE_FRAME_OFFSETS.frame_seq]).toBe(7);
      expect(outCore[CORE_FRAME_OFFSETS.body_pos]).toBe(4.2);
    }

    const multi = new Float64Array(3 * FRAME_PAIR_WORD_COUNT);
    writeSample(multi, 0, { [CORE_FRAME_OFFSETS.frame_seq]: 1 });
    writeSample(multi, 1, { [CORE_FRAME_OFFSETS.frame_seq]: 2 });
    writeSample(multi, 2, { [CORE_FRAME_OFFSETS.frame_seq]: 3 });

    for (const t of [-1, 0, Number.NaN, Number.NEGATIVE_INFINITY]) {
      expect(evaluateEpisodeFrameAtTime(multi, 3, 100, t, false, outCore, outExt)).toBe(0);
      expect(outCore[CORE_FRAME_OFFSETS.frame_seq]).toBe(1);
    }
    for (const t of [0.02, 5.0, Number.POSITIVE_INFINITY]) {
      expect(evaluateEpisodeFrameAtTime(multi, 3, 100, t, false, outCore, outExt)).toBe(2);
      expect(outCore[CORE_FRAME_OFFSETS.frame_seq]).toBe(3);
    }

    // Invalid output buffer sizes / sampleCount / sampleHz
    expect(() => evaluateEpisodeFrameAtTime(multi, 3, 100, 0, false, new Float64Array(10), outExt))
      .toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
    expect(() => evaluateEpisodeFrameAtTime(multi, 3, 100, 0, false, outCore, new Float64Array(10)))
      .toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
    expect(() => evaluateEpisodeFrameAtTime(multi, 0, 100, 0, false, outCore, outExt))
      .toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
    expect(() => evaluateEpisodeFrameAtTime(multi, 4, 100, 0, false, outCore, outExt))
      .toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
    expect(() => evaluateEpisodeFrameAtTime(multi, 3, 0, 0, false, outCore, outExt))
      .toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
  });
});
