use core::mem::{align_of, size_of};

use fs01_physics::{Scalar, AXLE_COUNT, CORNER_COUNT};

/// Number of binary64 scalars in one core frame.
pub const CORE_FRAME_SCALAR_COUNT: usize = 144;
/// Size of one core frame in bytes.
pub const CORE_FRAME_BYTES: usize = 1152;
/// Number of binary64 scalars in one extension frame.
pub const EXTENSION_FRAME_SCALAR_COUNT: usize = 30;
/// Size of one extension frame in bytes.
pub const EXTENSION_FRAME_BYTES: usize = 240;
/// Combined size of a matching core and extension frame.
pub const FRAME_PAIR_BYTES: usize = CORE_FRAME_BYTES + EXTENSION_FRAME_BYTES;

/// Core real-time frame in the exact field order frozen by contract v5.
///
/// Sequence numbers, revisions, flags, and tire states are encoded as f64 at
/// the transport boundary. Their checked integer conversions are not part of
/// this layout-only stage.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FrameTransportBuffer {
    pub frame_seq: Scalar,
    pub sim_time: Scalar,
    pub geometry_revision: Scalar,
    pub setup_revision: Scalar,
    pub solver_flags: Scalar,
    pub body_pos: [Scalar; 3],
    pub body_quat: [Scalar; 4],
    pub vel_road: [Scalar; 3],
    pub omega_body: [Scalar; 3],
    pub accel_g: [Scalar; 2],
    pub ride_height_mm: [Scalar; AXLE_COUNT],
    pub wheel_pos: [Scalar; CORNER_COUNT * 3],
    pub wheel_quat: [Scalar; CORNER_COUNT * 4],
    pub wheel_angle: [Scalar; CORNER_COUNT],
    pub wheel_omega: [Scalar; CORNER_COUNT],
    pub contact_road: [Scalar; CORNER_COUNT * 3],
    pub rocker_angle: [Scalar; CORNER_COUNT],
    pub torsion_twist_deg: [Scalar; CORNER_COUNT],
    pub torsion_torque_nm: [Scalar; CORNER_COUNT],
    pub damper_len_m: [Scalar; CORNER_COUNT],
    pub motion_ratio: [Scalar; CORNER_COUNT],
    pub spring_f: [Scalar; CORNER_COUNT],
    pub damp_f: [Scalar; CORNER_COUNT],
    pub bump_f: [Scalar; CORNER_COUNT],
    pub arb_f: [Scalar; CORNER_COUNT],
    pub normal_load: [Scalar; CORNER_COUNT],
    pub rem_gap_mm: [Scalar; CORNER_COUNT],
    pub arb_twist_deg: [Scalar; AXLE_COUNT],
    pub arb_torque_nm: [Scalar; AXLE_COUNT],
    pub tire_fx: [Scalar; CORNER_COUNT],
    pub tire_fy: [Scalar; CORNER_COUNT],
    pub tire_fmax: [Scalar; CORNER_COUNT],
    pub tire_usage: [Scalar; CORNER_COUNT],
    pub tire_status_code: [Scalar; CORNER_COUNT],
    pub brake_disc_temp_c: [Scalar; CORNER_COUNT],
    pub aero_downforce_n: Scalar,
    pub aero_drag_n: Scalar,
}

impl FrameTransportBuffer {
    /// Creates an all-zero value without unsafe initialization.
    #[must_use]
    pub const fn zeroed() -> Self {
        Self {
            frame_seq: 0.0,
            sim_time: 0.0,
            geometry_revision: 0.0,
            setup_revision: 0.0,
            solver_flags: 0.0,
            body_pos: [0.0; 3],
            body_quat: [0.0; 4],
            vel_road: [0.0; 3],
            omega_body: [0.0; 3],
            accel_g: [0.0; 2],
            ride_height_mm: [0.0; AXLE_COUNT],
            wheel_pos: [0.0; CORNER_COUNT * 3],
            wheel_quat: [0.0; CORNER_COUNT * 4],
            wheel_angle: [0.0; CORNER_COUNT],
            wheel_omega: [0.0; CORNER_COUNT],
            contact_road: [0.0; CORNER_COUNT * 3],
            rocker_angle: [0.0; CORNER_COUNT],
            torsion_twist_deg: [0.0; CORNER_COUNT],
            torsion_torque_nm: [0.0; CORNER_COUNT],
            damper_len_m: [0.0; CORNER_COUNT],
            motion_ratio: [0.0; CORNER_COUNT],
            spring_f: [0.0; CORNER_COUNT],
            damp_f: [0.0; CORNER_COUNT],
            bump_f: [0.0; CORNER_COUNT],
            arb_f: [0.0; CORNER_COUNT],
            normal_load: [0.0; CORNER_COUNT],
            rem_gap_mm: [0.0; CORNER_COUNT],
            arb_twist_deg: [0.0; AXLE_COUNT],
            arb_torque_nm: [0.0; AXLE_COUNT],
            tire_fx: [0.0; CORNER_COUNT],
            tire_fy: [0.0; CORNER_COUNT],
            tire_fmax: [0.0; CORNER_COUNT],
            tire_usage: [0.0; CORNER_COUNT],
            tire_status_code: [0.0; CORNER_COUNT],
            brake_disc_temp_c: [0.0; CORNER_COUNT],
            aero_downforce_n: 0.0,
            aero_drag_n: 0.0,
        }
    }
}

impl Default for FrameTransportBuffer {
    fn default() -> Self {
        Self::zeroed()
    }
}

/// Lower-frequency telemetry paired with a core frame by its frame sequence.
///
/// This independent buffer deliberately has no duplicate sequence field.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FrameExtensionBuffer {
    pub cg_world: [Scalar; 3],
    pub proj_world: [Scalar; 3],
    pub euler_deg: [Scalar; 3],
    pub road_u_mm: [Scalar; CORNER_COUNT],
    pub rocker_residual_mm: [Scalar; CORNER_COUNT],
    pub tire_alpha_deg: [Scalar; CORNER_COUNT],
    pub tire_kappa: [Scalar; CORNER_COUNT],
    pub aero_cop_road: [Scalar; 3],
    pub aero_flap_rad: [Scalar; AXLE_COUNT],
}

impl FrameExtensionBuffer {
    /// Creates an all-zero value without unsafe initialization.
    #[must_use]
    pub const fn zeroed() -> Self {
        Self {
            cg_world: [0.0; 3],
            proj_world: [0.0; 3],
            euler_deg: [0.0; 3],
            road_u_mm: [0.0; CORNER_COUNT],
            rocker_residual_mm: [0.0; CORNER_COUNT],
            tire_alpha_deg: [0.0; CORNER_COUNT],
            tire_kappa: [0.0; CORNER_COUNT],
            aero_cop_road: [0.0; 3],
            aero_flap_rad: [0.0; AXLE_COUNT],
        }
    }
}

impl Default for FrameExtensionBuffer {
    fn default() -> Self {
        Self::zeroed()
    }
}

/// A matching core/extension pair published from one committed simulation step.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct FramePair {
    pub core: FrameTransportBuffer,
    pub extension: FrameExtensionBuffer,
}

impl FrameTransportBuffer {
    /// Copies the repr(C) fields into their frozen scalar order without heap allocation.
    #[must_use]
    pub fn to_words(&self) -> [Scalar; CORE_FRAME_SCALAR_COUNT] {
        let mut words = [0.0; CORE_FRAME_SCALAR_COUNT];
        words[0] = self.frame_seq;
        words[1] = self.sim_time;
        words[2] = self.geometry_revision;
        words[3] = self.setup_revision;
        words[4] = self.solver_flags;
        words[5..8].copy_from_slice(&self.body_pos);
        words[8..12].copy_from_slice(&self.body_quat);
        words[12..15].copy_from_slice(&self.vel_road);
        words[15..18].copy_from_slice(&self.omega_body);
        words[18..20].copy_from_slice(&self.accel_g);
        words[20..22].copy_from_slice(&self.ride_height_mm);
        words[22..34].copy_from_slice(&self.wheel_pos);
        words[34..50].copy_from_slice(&self.wheel_quat);
        words[50..54].copy_from_slice(&self.wheel_angle);
        words[54..58].copy_from_slice(&self.wheel_omega);
        words[58..70].copy_from_slice(&self.contact_road);
        words[70..74].copy_from_slice(&self.rocker_angle);
        words[74..78].copy_from_slice(&self.torsion_twist_deg);
        words[78..82].copy_from_slice(&self.torsion_torque_nm);
        words[82..86].copy_from_slice(&self.damper_len_m);
        words[86..90].copy_from_slice(&self.motion_ratio);
        words[90..94].copy_from_slice(&self.spring_f);
        words[94..98].copy_from_slice(&self.damp_f);
        words[98..102].copy_from_slice(&self.bump_f);
        words[102..106].copy_from_slice(&self.arb_f);
        words[106..110].copy_from_slice(&self.normal_load);
        words[110..114].copy_from_slice(&self.rem_gap_mm);
        words[114..116].copy_from_slice(&self.arb_twist_deg);
        words[116..118].copy_from_slice(&self.arb_torque_nm);
        words[118..122].copy_from_slice(&self.tire_fx);
        words[122..126].copy_from_slice(&self.tire_fy);
        words[126..130].copy_from_slice(&self.tire_fmax);
        words[130..134].copy_from_slice(&self.tire_usage);
        words[134..138].copy_from_slice(&self.tire_status_code);
        words[138..142].copy_from_slice(&self.brake_disc_temp_c);
        words[142] = self.aero_downforce_n;
        words[143] = self.aero_drag_n;
        words
    }
}

impl FrameExtensionBuffer {
    /// Copies the extension fields into their frozen scalar order.
    #[must_use]
    pub fn to_words(&self) -> [Scalar; EXTENSION_FRAME_SCALAR_COUNT] {
        let mut words = [0.0; EXTENSION_FRAME_SCALAR_COUNT];
        words[0..3].copy_from_slice(&self.cg_world);
        words[3..6].copy_from_slice(&self.proj_world);
        words[6..9].copy_from_slice(&self.euler_deg);
        words[9..13].copy_from_slice(&self.road_u_mm);
        words[13..17].copy_from_slice(&self.rocker_residual_mm);
        words[17..21].copy_from_slice(&self.tire_alpha_deg);
        words[21..25].copy_from_slice(&self.tire_kappa);
        words[25..28].copy_from_slice(&self.aero_cop_road);
        words[28..30].copy_from_slice(&self.aero_flap_rad);
        words
    }
}

/// Writes every frozen telemetry field from a real Sim/Evaluation pair.
///
/// The output storage is supplied by the caller so the steady-state frame path
/// performs no allocation. frame_seq and both revisions must be ECMAScript
/// safe integers; instance owners enforce that invariant at their boundaries.
#[must_use]
pub fn write_frame(
    sim: &fs01_physics::dynamics::Sim,
    evaluation: &fs01_physics::dynamics::Evaluation,
    frame_seq: u64,
    revisions: fs01_physics::replay::RevisionToken,
    replay: bool,
) -> FramePair {
    let mut pair = FramePair::default();
    write_frame_into(sim, evaluation, frame_seq, revisions, replay, &mut pair);
    pair
}

/// Overwrites a previously allocated frame pair without retaining stale fields.
pub fn write_frame_into(
    sim: &fs01_physics::dynamics::Sim,
    evaluation: &fs01_physics::dynamics::Evaluation,
    frame_seq: u64,
    revisions: fs01_physics::replay::RevisionToken,
    replay: bool,
    pair: &mut FramePair,
) {
    use fs01_math::{scalar, Quat, Vec3};
    use fs01_physics::{
        config::{DESIGN_RIDE_HEIGHT_F, DESIGN_RIDE_HEIGHT_R, RAD},
        dynamics::{quat_mul, quat_normalize},
        suspension::{arb_virtual_work_torque, torsion_virtual_work_torque, TorsionSlopeInput},
        tire::TireStatus,
    };

    fn integer_word(value: u64) -> Scalar {
        const MAX_SAFE_INTEGER: u64 = 1_u64 << 53;
        assert!(value <= MAX_SAFE_INTEGER, "frame integer exceeds 2^53");
        value as Scalar
    }

    fn vec(value: Vec3) -> [Scalar; 3] {
        [value.x, value.y, value.z]
    }

    fn quat(value: Quat) -> [Scalar; 4] {
        [value.w, value.x, value.y, value.z]
    }

    fn slope(
        corner: &fs01_physics::dynamics::CornerEvaluation,
        design: &fs01_physics::static_solver::SpringDesign,
    ) -> TorsionSlopeInput {
        TorsionSlopeInput {
            solved_ok: corner.solved.is_some_and(|solved| solved.ok),
            solved: corner.solved.and_then(|solved| solved.d_theta_dy),
            design: Some(design.d_theta_dy),
        }
    }

    *pair = FramePair::default();
    let core = &mut pair.core;
    let extension = &mut pair.extension;
    let reference = &sim.reference;
    let body_quat = quat_normalize(sim.state.quaternion);

    core.frame_seq = integer_word(frame_seq);
    core.sim_time = sim.time;
    core.geometry_revision = integer_word(revisions.geometry_revision);
    core.setup_revision = integer_word(revisions.setup_revision);
    core.body_pos = vec(evaluation.body_point);
    core.body_quat = quat(body_quat);
    core.vel_road = vec(evaluation.velocity);
    core.omega_body = vec(sim.state.omega_body);
    core.accel_g = [evaluation.accel_long_g, evaluation.accel_lat_g];
    core.ride_height_mm = [
        DESIGN_RIDE_HEIGHT_F
            + 0.5
                * (evaluation.corners[0].corner_rel_y + evaluation.corners[1].corner_rel_y)
                * 1000.0,
        DESIGN_RIDE_HEIGHT_R
            + 0.5
                * (evaluation.corners[2].corner_rel_y + evaluation.corners[3].corner_rel_y)
                * 1000.0,
    ];
    core.wheel_angle = sim.state.wheel_angle;
    core.wheel_omega = sim.state.wheel_omega;
    core.brake_disc_temp_c = sim.thermal.temperature_c;
    core.aero_downforce_n = scalar::js_max(0.0, evaluation.aero.downforce_n);
    core.aero_drag_n = scalar::js_max(0.0, evaluation.aero.drag_n);

    extension.cg_world = vec(evaluation.cg);
    let gravity = reference.frame.gravity_local;
    let gravity_len = scalar::js_hypot3(gravity.x, gravity.y, gravity.z);
    let down = if gravity_len > 0.0 {
        gravity.scale(1.0 / gravity_len)
    } else {
        Vec3::new(0.0, -1.0, 0.0)
    };
    let projection_t = if down.y.abs() > 1e-9 {
        -evaluation.cg.y / down.y
    } else {
        0.0
    };
    extension.proj_world = [
        evaluation.cg.x + projection_t * down.x,
        0.0,
        evaluation.cg.z + projection_t * down.z,
    ];
    // dynamics::euler_from_quat returns [yaw, pitch, roll].
    extension.euler_deg = [
        evaluation.euler.z * RAD,
        evaluation.euler.y * RAD,
        evaluation.euler.x * RAD,
    ];
    extension.aero_cop_road = vec(evaluation.aero.cop_road);

    for index in 0..CORNER_COUNT {
        let corner = &evaluation.corners[index];
        let solved = corner.solved;
        let design = &reference.spring_design[index];
        let rest_quat = reference.suspension.corners[index].rest_quat;
        let wheel_quat = quat_normalize(quat_mul(
            body_quat,
            solved.map_or(rest_quat, |solution| solution.wheel_quat),
        ));
        let rocker_angle = solved.map_or_else(
            || {
                sim.corner_seed[index].map_or(reference.final_seeds[index].rocker_angle, |seed| {
                    seed.rocker_angle
                })
            },
            |solution| solution.rocker_angle,
        );
        let torsion_ratio = if index < 2 {
            reference.torsion_ratio.front
        } else {
            reference.torsion_ratio.rear
        };

        core.wheel_pos[index * 3..index * 3 + 3].copy_from_slice(&vec(corner.wheel_pos));
        core.wheel_quat[index * 4..index * 4 + 4].copy_from_slice(&quat(wheel_quat));
        core.contact_road[index * 3..index * 3 + 3].copy_from_slice(&vec(corner.contact));
        core.rocker_angle[index] = rocker_angle;
        core.torsion_twist_deg[index] =
            if let Some(solution) = solved.filter(|solution| solution.rocker_angle.is_finite()) {
                (solution.rocker_angle - design.rocker_angle0) * RAD
            } else if design.d_theta_dy.is_finite() {
                corner.corner_rel_y * design.d_theta_dy * RAD
            } else {
                0.0
            };
        core.torsion_torque_nm[index] = torsion_virtual_work_torque(
            Some(design.torsion_rate),
            solved.and_then(|solution| {
                solution
                    .rocker_angle
                    .is_finite()
                    .then_some(solution.rocker_angle)
            }),
            design.ref_angle,
            design.rocker_angle0,
            corner.spring_force,
            reference.base_loads[index],
            torsion_ratio,
        )
        .total;
        core.damper_len_m[index] = corner.coil_length;
        core.motion_ratio[index] = solved
            .and_then(|solution| solution.motion_ratio)
            .unwrap_or(Scalar::NAN);
        core.spring_f[index] = corner.spring_force;
        core.damp_f[index] = corner.damping_force;
        core.bump_f[index] = scalar::js_max(0.0, corner.bump_stop_force);
        core.arb_f[index] = corner.arb_force;
        core.normal_load[index] = scalar::js_max(0.0, corner.force);
        core.rem_gap_mm[index] = corner.remaining_gap_mm;
        core.tire_fx[index] = corner.tire.fx;
        core.tire_fy[index] = corner.tire.fy;
        core.tire_fmax[index] = scalar::js_max(0.0, corner.tire.f_max);
        core.tire_usage[index] = if corner.tire.f_max > 1e-6 {
            scalar::js_hypot2(corner.tire.fx, corner.tire.fy) / corner.tire.f_max
        } else {
            0.0
        };
        core.tire_status_code[index] = Scalar::from(corner.tire.status.code());

        extension.road_u_mm[index] = corner.road_y * 1000.0;
        extension.rocker_residual_mm[index] =
            solved.map_or(Scalar::NAN, |solution| solution.rocker.residual * 1000.0);
        extension.tire_alpha_deg[index] = corner.tire.alpha_deg;
        // Report committed relaxation, not speculative next_kappa from capture.
        extension.tire_kappa[index] = sim.tire_state.kappa[index];
    }

    for (axle, (left, right)) in [(0_usize, 1_usize), (2_usize, 3_usize)]
        .into_iter()
        .enumerate()
    {
        let (rate, lever_m, default_r_arm, default_s_th) = if axle == 0 {
            (reference.arb_rate.front, 0.105, 0.039_446, 9.696_1)
        } else {
            (reference.arb_rate.rear, 0.135, 0.040_249, 9.762_1)
        };
        core.arb_twist_deg[axle] = (core.rocker_angle[right] - core.rocker_angle[left]) * RAD;
        core.arb_torque_nm[axle] = arb_virtual_work_torque(
            rate,
            evaluation.corners[right].arb_force,
            lever_m,
            Some(reference.suspension.corners[right].design.arb_arm),
            default_r_arm,
            slope(&evaluation.corners[left], &reference.spring_design[left]),
            slope(&evaluation.corners[right], &reference.spring_design[right]),
            default_s_th,
        );
    }

    // Match the renderer's selected physical flap elements (front flap 2 and
    // rear flap 1). These are display-only values derived from live setup.
    let level = (scalar::clamp(reference.source.aero_level, 0.0, 100.0) - 65.0) / 100.0;
    let balance = (scalar::clamp(reference.source.aero_balance, 38.0, 52.0) - 44.0) / 100.0;
    extension.aero_flap_rad = [
        -0.32 - (level * 0.24 + balance * 0.35),
        -0.25 + 0.70 * (-level * 0.30 + balance * 0.35),
    ];

    let failed = sim.solver_failed || !sim.flags.finite;
    let degraded = !failed && (sim.solver_degraded || evaluation.degraded || !evaluation.solver_ok);
    let bottomed = evaluation
        .corners
        .iter()
        .any(|corner| corner.remaining_gap_mm <= 0.0)
        || core.ride_height_mm.iter().any(|height| *height <= 0.0);
    let lifted = evaluation
        .corners
        .iter()
        .any(|corner| corner.raw_force < -1e-6 || corner.tire.status == TireStatus::Lift);
    let branch = if evaluation.holding {
        0_u64
    } else if evaluation.sliding && evaluation.tire_branch {
        2_u64
    } else {
        1_u64
    };
    let mut flags = if failed {
        2_u64
    } else if degraded {
        1_u64
    } else {
        0_u64
    };
    flags |= u64::from(bottomed) << 2;
    flags |= u64::from(lifted) << 3;
    flags |= u64::from(sim.flags.boundary) << 4;
    flags |= u64::from(sim.flags.recovered) << 5;
    flags |= u64::from(sim.flags.finite) << 6;
    flags |= branch << 7;
    flags |= u64::from(replay) << 9;
    core.solver_flags = integer_word(flags);
}

const _: () = assert!(size_of::<FrameTransportBuffer>() == CORE_FRAME_BYTES);
const _: () = assert!(align_of::<FrameTransportBuffer>() == 8);
const _: () = assert!(size_of::<FrameExtensionBuffer>() == EXTENSION_FRAME_BYTES);
const _: () = assert!(align_of::<FrameExtensionBuffer>() == 8);
const _: () = assert!(size_of::<Scalar>() == 8);
const _: () = assert!(FRAME_PAIR_BYTES == 1392);
const _: () = assert!(size_of::<FramePair>() == FRAME_PAIR_BYTES);

#[cfg(test)]
mod tests {
    use core::mem::offset_of;

    use super::{
        FrameExtensionBuffer, FrameTransportBuffer, CORE_FRAME_BYTES, CORE_FRAME_SCALAR_COUNT,
        EXTENSION_FRAME_BYTES, EXTENSION_FRAME_SCALAR_COUNT, FRAME_PAIR_BYTES,
    };

    macro_rules! assert_scalar_offset {
        ($ty:ty, $field:ident, $index:expr) => {
            assert_eq!(
                offset_of!($ty, $field),
                $index * 8,
                concat!("incorrect offset for ", stringify!($field))
            );
        };
    }

    macro_rules! assert_array_offsets {
        ($frame:ident, $ty:ty, $field:ident, $start:expr, [$($index:literal),* $(,)?]) => {{
            let base = core::ptr::from_ref(&$frame).cast::<u8>() as usize;
            assert_eq!(
                offset_of!($ty, $field),
                $start * 8,
                concat!("incorrect start offset for ", stringify!($field))
            );
            $(
                let element = core::ptr::from_ref(&$frame.$field[$index]).cast::<u8>() as usize;
                assert_eq!(
                    element - base,
                    ($start + $index) * 8,
                    concat!(
                        "incorrect offset for ",
                        stringify!($field),
                        "[",
                        stringify!($index),
                        "]"
                    )
                );
            )*
        }};
    }

    #[test]
    fn core_layout_matches_every_frozen_scalar_index() {
        let core = FrameTransportBuffer::zeroed();

        assert_scalar_offset!(FrameTransportBuffer, frame_seq, 0);
        assert_scalar_offset!(FrameTransportBuffer, sim_time, 1);
        assert_scalar_offset!(FrameTransportBuffer, geometry_revision, 2);
        assert_scalar_offset!(FrameTransportBuffer, setup_revision, 3);
        assert_scalar_offset!(FrameTransportBuffer, solver_flags, 4);
        assert_array_offsets!(core, FrameTransportBuffer, body_pos, 5, [0, 1, 2]);
        assert_array_offsets!(core, FrameTransportBuffer, body_quat, 8, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, vel_road, 12, [0, 1, 2]);
        assert_array_offsets!(core, FrameTransportBuffer, omega_body, 15, [0, 1, 2]);
        assert_array_offsets!(core, FrameTransportBuffer, accel_g, 18, [0, 1]);
        assert_array_offsets!(core, FrameTransportBuffer, ride_height_mm, 20, [0, 1]);
        assert_array_offsets!(
            core,
            FrameTransportBuffer,
            wheel_pos,
            22,
            [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
        );
        assert_array_offsets!(
            core,
            FrameTransportBuffer,
            wheel_quat,
            34,
            [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]
        );
        assert_array_offsets!(core, FrameTransportBuffer, wheel_angle, 50, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, wheel_omega, 54, [0, 1, 2, 3]);
        assert_array_offsets!(
            core,
            FrameTransportBuffer,
            contact_road,
            58,
            [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
        );
        assert_array_offsets!(core, FrameTransportBuffer, rocker_angle, 70, [0, 1, 2, 3]);
        assert_array_offsets!(
            core,
            FrameTransportBuffer,
            torsion_twist_deg,
            74,
            [0, 1, 2, 3]
        );
        assert_array_offsets!(
            core,
            FrameTransportBuffer,
            torsion_torque_nm,
            78,
            [0, 1, 2, 3]
        );
        assert_array_offsets!(core, FrameTransportBuffer, damper_len_m, 82, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, motion_ratio, 86, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, spring_f, 90, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, damp_f, 94, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, bump_f, 98, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, arb_f, 102, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, normal_load, 106, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, rem_gap_mm, 110, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, arb_twist_deg, 114, [0, 1]);
        assert_array_offsets!(core, FrameTransportBuffer, arb_torque_nm, 116, [0, 1]);
        assert_array_offsets!(core, FrameTransportBuffer, tire_fx, 118, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, tire_fy, 122, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, tire_fmax, 126, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, tire_usage, 130, [0, 1, 2, 3]);
        assert_array_offsets!(
            core,
            FrameTransportBuffer,
            tire_status_code,
            134,
            [0, 1, 2, 3]
        );
        assert_array_offsets!(
            core,
            FrameTransportBuffer,
            brake_disc_temp_c,
            138,
            [0, 1, 2, 3]
        );
        assert_scalar_offset!(FrameTransportBuffer, aero_downforce_n, 142);
        assert_scalar_offset!(FrameTransportBuffer, aero_drag_n, 143);
    }

    #[test]
    fn extension_layout_matches_every_frozen_scalar_index() {
        let extension = FrameExtensionBuffer::zeroed();

        assert_array_offsets!(extension, FrameExtensionBuffer, cg_world, 0, [0, 1, 2]);
        assert_array_offsets!(extension, FrameExtensionBuffer, proj_world, 3, [0, 1, 2]);
        assert_array_offsets!(extension, FrameExtensionBuffer, euler_deg, 6, [0, 1, 2]);
        assert_array_offsets!(extension, FrameExtensionBuffer, road_u_mm, 9, [0, 1, 2, 3]);
        assert_array_offsets!(
            extension,
            FrameExtensionBuffer,
            rocker_residual_mm,
            13,
            [0, 1, 2, 3]
        );
        assert_array_offsets!(
            extension,
            FrameExtensionBuffer,
            tire_alpha_deg,
            17,
            [0, 1, 2, 3]
        );
        assert_array_offsets!(
            extension,
            FrameExtensionBuffer,
            tire_kappa,
            21,
            [0, 1, 2, 3]
        );
        assert_array_offsets!(
            extension,
            FrameExtensionBuffer,
            aero_cop_road,
            25,
            [0, 1, 2]
        );
        assert_array_offsets!(extension, FrameExtensionBuffer, aero_flap_rad, 28, [0, 1]);
    }

    #[test]
    fn zeroed_defaults_and_frozen_capacities_are_consistent() {
        assert_eq!(
            FrameTransportBuffer::default(),
            FrameTransportBuffer::zeroed()
        );
        assert_eq!(
            FrameExtensionBuffer::default(),
            FrameExtensionBuffer::zeroed()
        );
        assert_eq!(CORE_FRAME_SCALAR_COUNT * 8, CORE_FRAME_BYTES);
        assert_eq!(EXTENSION_FRAME_SCALAR_COUNT * 8, EXTENSION_FRAME_BYTES);
        assert_eq!(CORE_FRAME_BYTES + EXTENSION_FRAME_BYTES, FRAME_PAIR_BYTES);
    }

    #[test]
    fn real_sim_evaluation_drives_header_body_and_every_corner() {
        use fs01_physics::{config::RigConfigV3, dynamics::Sim, replay::RevisionToken};

        use super::write_frame;

        let mut sim = Sim::new(RigConfigV3::default().to_flat_v08());
        let evaluation = sim.capture_committed();
        let revisions = RevisionToken {
            geometry_revision: 7,
            setup_revision: 11,
        };
        let pair = write_frame(&sim, &evaluation, 23, revisions, false);
        let core = &pair.core;
        let extension = &pair.extension;

        assert_eq!(core.frame_seq, 23.0);
        assert_eq!(core.sim_time, sim.time);
        assert_eq!(core.geometry_revision, 7.0);
        assert_eq!(core.setup_revision, 11.0);
        assert_eq!(
            core.body_pos,
            [
                evaluation.body_point.x,
                evaluation.body_point.y,
                evaluation.body_point.z
            ]
        );
        assert_eq!(
            core.vel_road,
            [
                evaluation.velocity.x,
                evaluation.velocity.y,
                evaluation.velocity.z
            ]
        );
        assert_eq!(
            core.omega_body,
            [
                sim.state.omega_body.x,
                sim.state.omega_body.y,
                sim.state.omega_body.z
            ]
        );
        assert_eq!(
            core.accel_g,
            [evaluation.accel_long_g, evaluation.accel_lat_g]
        );
        assert_eq!(core.wheel_angle, sim.state.wheel_angle);
        assert_eq!(core.wheel_omega, sim.state.wheel_omega);
        assert_eq!(core.brake_disc_temp_c, sim.thermal.temperature_c);
        assert_eq!(core.aero_downforce_n, evaluation.aero.downforce_n);
        assert_eq!(core.aero_drag_n, evaluation.aero.drag_n);
        assert_eq!(
            extension.cg_world,
            [evaluation.cg.x, evaluation.cg.y, evaluation.cg.z]
        );
        assert_eq!(extension.proj_world[1], 0.0);
        assert_eq!(
            extension.aero_cop_road,
            [
                evaluation.aero.cop_road.x,
                evaluation.aero.cop_road.y,
                evaluation.aero.cop_road.z
            ]
        );

        for index in 0..4 {
            let corner = &evaluation.corners[index];
            let solved = corner.solved.expect("default static corners are solved");
            assert_eq!(
                &core.wheel_pos[index * 3..index * 3 + 3],
                &[corner.wheel_pos.x, corner.wheel_pos.y, corner.wheel_pos.z]
            );
            assert_eq!(
                &core.contact_road[index * 3..index * 3 + 3],
                &[corner.contact.x, corner.contact.y, corner.contact.z]
            );
            assert_eq!(core.rocker_angle[index], solved.rocker_angle);
            assert_eq!(core.damper_len_m[index], corner.coil_length);
            assert_eq!(core.motion_ratio[index], solved.motion_ratio.unwrap());
            assert_eq!(core.spring_f[index], corner.spring_force);
            assert_eq!(core.damp_f[index], corner.damping_force);
            assert_eq!(core.bump_f[index], corner.bump_stop_force);
            assert_eq!(core.arb_f[index], corner.arb_force);
            assert_eq!(core.normal_load[index], corner.force);
            assert_eq!(core.rem_gap_mm[index], corner.remaining_gap_mm);
            assert_eq!(core.tire_fx[index], corner.tire.fx);
            assert_eq!(core.tire_fy[index], corner.tire.fy);
            assert_eq!(core.tire_fmax[index], corner.tire.f_max);
            assert_eq!(core.tire_usage[index], corner.tire.usage);
            assert_eq!(
                core.tire_status_code[index],
                f64::from(corner.tire.status.code())
            );
            assert_eq!(extension.road_u_mm[index], corner.road_y * 1000.0);
            assert_eq!(
                extension.rocker_residual_mm[index],
                solved.rocker.residual * 1000.0
            );
            assert_eq!(extension.tire_alpha_deg[index], corner.tire.alpha_deg);
            assert_eq!(extension.tire_kappa[index], sim.tire_state.kappa[index]);
        }

        let flags = core.solver_flags as u64;
        assert_ne!(flags & (1 << 6), 0, "finite bit must be published");
        assert_eq!(flags & (1 << 9), 0, "live frame is not replay");
        assert_eq!(flags >> 11, 0, "reserved solver bits stay zero");
    }

    #[test]
    fn stepped_frame_uses_committed_state_and_overwrites_reused_storage() {
        use fs01_physics::{
            config::{Regime, RigConfigV3, Venue},
            dynamics::{Sim, SIM_DT},
            replay::RevisionToken,
        };

        use super::{write_frame, write_frame_into, FramePair};

        let mut config = RigConfigV3::default();
        config.condition.venue = Venue::ProvingGround;
        config.condition.regime = Regime::Cruise;
        config.condition.speed_kph = 180.0;
        config.condition.speed_hold = true;
        config.input.steer_deg = 3.0;
        config.input.throttle = 0.4;
        let mut sim = Sim::new(config.to_flat_v08());
        sim.apply_input(config.input);
        let evaluation = sim.step(SIM_DT);
        let initial = write_frame(&sim, &evaluation, 1, RevisionToken::default(), true);
        let mut reused = FramePair::default();
        write_frame_into(
            &sim,
            &evaluation,
            1,
            RevisionToken::default(),
            true,
            &mut reused,
        );

        assert_eq!(reused, initial);
        assert_eq!(reused.core.frame_seq, 1.0);
        assert_eq!(reused.core.sim_time, SIM_DT);
        assert_eq!(reused.core.wheel_angle, sim.state.wheel_angle);
        assert_eq!(reused.core.wheel_omega, sim.state.wheel_omega);
        assert_eq!(reused.extension.tire_kappa, sim.tire_state.kappa);
        assert_ne!(reused.core.solver_flags as u64 & (1 << 9), 0);
        assert!(reused.core.body_quat.iter().all(|value| value.is_finite()));
        assert!(reused.core.wheel_quat.iter().all(|value| value.is_finite()));
        assert!(reused
            .core
            .brake_disc_temp_c
            .iter()
            .all(|value| *value >= 20.0));
    }

    #[test]
    fn flap_feedback_is_derived_from_the_active_setup() {
        use fs01_physics::{config::RigConfigV3, dynamics::Sim, replay::RevisionToken};

        use super::write_frame;

        let mut config = RigConfigV3::default();
        let baseline = {
            let mut sim = Sim::new(config.to_flat_v08());
            let evaluation = sim.capture_committed();
            write_frame(&sim, &evaluation, 0, RevisionToken::default(), false)
        };
        config.setup.aero_level = 90.0;
        config.setup.aero_balance = 50.0;
        let changed = {
            let mut sim = Sim::new(config.to_flat_v08());
            let evaluation = sim.capture_committed();
            write_frame(&sim, &evaluation, 0, RevisionToken::default(), false)
        };

        let level = 0.25;
        let balance = 0.06;
        assert_eq!(
            changed.extension.aero_flap_rad,
            [
                -0.32 - (level * 0.24 + balance * 0.35),
                -0.25 + 0.70 * (-level * 0.30 + balance * 0.35)
            ]
        );
        assert_ne!(
            baseline.extension.aero_flap_rad,
            changed.extension.aero_flap_rad
        );
    }
}
