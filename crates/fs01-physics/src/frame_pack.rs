use core::mem::{align_of, size_of};

use fs01_math::{scalar, Quat, Scalar, Vec3};

use crate::{
    config::{DESIGN_RIDE_HEIGHT_F, DESIGN_RIDE_HEIGHT_R, RAD},
    dynamics::{quat_mul, quat_normalize, CornerEvaluation, Evaluation, Sim},
    replay::RevisionToken,
    static_solver::SpringDesign,
    suspension::{arb_virtual_work_torque, torsion_virtual_work_torque, TorsionSlopeInput},
    tire::TireStatus,
    AXLE_COUNT, CORNER_COUNT,
};

pub const CORE_FRAME_SCALAR_COUNT: usize = 144;
pub const CORE_FRAME_BYTES: usize = 1152;
pub const EXTENSION_FRAME_SCALAR_COUNT: usize = 30;
pub const EXTENSION_FRAME_BYTES: usize = 240;
pub const FRAME_PAIR_SCALAR_COUNT: usize = CORE_FRAME_SCALAR_COUNT + EXTENSION_FRAME_SCALAR_COUNT;
pub const FRAME_PAIR_BYTES: usize = CORE_FRAME_BYTES + EXTENSION_FRAME_BYTES;
pub const CORE_MOTION_RATIO_OFFSET: usize = 86;
pub const EXTENSION_ROCKER_RESIDUAL_MM_OFFSET: usize = 13;
pub const DEGRADED_NAN_ALLOWED_FRAME_PAIR_RANGES: [(usize, usize); 2] = [
    (
        CORE_MOTION_RATIO_OFFSET,
        CORE_MOTION_RATIO_OFFSET + CORNER_COUNT,
    ),
    (
        CORE_FRAME_SCALAR_COUNT + EXTENSION_ROCKER_RESIDUAL_MM_OFFSET,
        CORE_FRAME_SCALAR_COUNT + EXTENSION_ROCKER_RESIDUAL_MM_OFFSET + CORNER_COUNT,
    ),
];

#[must_use]
pub const fn is_degraded_nan_allowed_frame_pair_slot(slot: usize) -> bool {
    let mut idx = 0;
    while idx < DEGRADED_NAN_ALLOWED_FRAME_PAIR_RANGES.len() {
        let (start, end) = DEGRADED_NAN_ALLOWED_FRAME_PAIR_RANGES[idx];
        if slot >= start && slot < end {
            return true;
        }
        idx += 1;
    }
    false
}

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
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn default() -> Self {
        Self::zeroed()
    }
}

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
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn default() -> Self {
        Self::zeroed()
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct FramePair {
    pub core: FrameTransportBuffer,
    pub extension: FrameExtensionBuffer,
}

impl FrameTransportBuffer {
    #[must_use]
    #[cfg_attr(target_arch = "wasm32", inline(never))]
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
        words[CORE_MOTION_RATIO_OFFSET..CORE_MOTION_RATIO_OFFSET + CORNER_COUNT]
            .copy_from_slice(&self.motion_ratio);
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
    #[must_use]
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn to_words(&self) -> [Scalar; EXTENSION_FRAME_SCALAR_COUNT] {
        let mut words = [0.0; EXTENSION_FRAME_SCALAR_COUNT];
        words[0..3].copy_from_slice(&self.cg_world);
        words[3..6].copy_from_slice(&self.proj_world);
        words[6..9].copy_from_slice(&self.euler_deg);
        words[9..13].copy_from_slice(&self.road_u_mm);
        words
            [EXTENSION_ROCKER_RESIDUAL_MM_OFFSET..EXTENSION_ROCKER_RESIDUAL_MM_OFFSET + CORNER_COUNT]
            .copy_from_slice(&self.rocker_residual_mm);
        words[17..21].copy_from_slice(&self.tire_alpha_deg);
        words[21..25].copy_from_slice(&self.tire_kappa);
        words[25..28].copy_from_slice(&self.aero_cop_road);
        words[28..30].copy_from_slice(&self.aero_flap_rad);
        words
    }
}

#[must_use]
pub fn write_frame(
    sim: &Sim,
    evaluation: &Evaluation,
    frame_seq: u64,
    revisions: RevisionToken,
    replay: bool,
) -> FramePair {
    let mut pair = FramePair::default();
    write_frame_into(sim, evaluation, frame_seq, revisions, replay, &mut pair);
    pair
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn write_frame_words_into(
    sim: &Sim,
    evaluation: &Evaluation,
    frame_seq: u64,
    revisions: RevisionToken,
    replay: bool,
    core: &mut [Scalar; CORE_FRAME_SCALAR_COUNT],
    extension: &mut [Scalar; EXTENSION_FRAME_SCALAR_COUNT],
) {
    fn integer_word(value: u64) -> Scalar {
        const MAX_SAFE_INTEGER: u64 = (1_u64 << 53) - 1;
        assert!(value <= MAX_SAFE_INTEGER, "frame integer exceeds 2^53 - 1");
        value as Scalar
    }

    fn copy_vec(dst: &mut [Scalar], value: Vec3) {
        dst[0] = value.x;
        dst[1] = value.y;
        dst[2] = value.z;
    }

    fn copy_quat(dst: &mut [Scalar], value: Quat) {
        dst[0] = value.w;
        dst[1] = value.x;
        dst[2] = value.y;
        dst[3] = value.z;
    }

    fn slope(corner: &CornerEvaluation, design: &SpringDesign) -> TorsionSlopeInput {
        TorsionSlopeInput {
            solved_ok: corner.solved.is_some_and(|solved| solved.ok),
            solved: corner.solved.and_then(|solved| solved.d_theta_dy),
            design: Some(design.d_theta_dy),
        }
    }

    core.fill(0.0);
    extension.fill(0.0);
    let reference = &sim.reference;
    let body_quat = quat_normalize(sim.state.quaternion);

    core[0] = integer_word(frame_seq);
    core[1] = sim.time;
    core[2] = integer_word(revisions.geometry_revision);
    core[3] = integer_word(revisions.setup_revision);
    copy_vec(&mut core[5..8], evaluation.body_point);
    copy_quat(&mut core[8..12], body_quat);
    copy_vec(&mut core[12..15], evaluation.velocity);
    copy_vec(&mut core[15..18], sim.state.omega_body);
    core[18] = evaluation.accel_long_g;
    core[19] = evaluation.accel_lat_g;
    core[20] = DESIGN_RIDE_HEIGHT_F
        + 0.5 * (evaluation.corners[0].corner_rel_y + evaluation.corners[1].corner_rel_y) * 1000.0;
    core[21] = DESIGN_RIDE_HEIGHT_R
        + 0.5 * (evaluation.corners[2].corner_rel_y + evaluation.corners[3].corner_rel_y) * 1000.0;
    core[142] = scalar::js_max(0.0, evaluation.aero.downforce_n);
    core[143] = scalar::js_max(0.0, evaluation.aero.drag_n);

    copy_vec(&mut extension[0..3], evaluation.cg);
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
    extension[3] = evaluation.cg.x + projection_t * down.x;
    extension[4] = 0.0;
    extension[5] = evaluation.cg.z + projection_t * down.z;
    extension[6] = evaluation.euler.z * RAD;
    extension[7] = evaluation.euler.y * RAD;
    extension[8] = evaluation.euler.x * RAD;
    copy_vec(&mut extension[25..28], evaluation.aero.cop_road);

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

        copy_vec(&mut core[22 + index * 3..25 + index * 3], corner.wheel_pos);
        copy_quat(&mut core[34 + index * 4..38 + index * 4], wheel_quat);
        core[50 + index] = sim.state.wheel_angle[index];
        core[54 + index] = sim.state.wheel_omega[index];
        copy_vec(&mut core[58 + index * 3..61 + index * 3], corner.contact);
        core[70 + index] = rocker_angle;
        core[74 + index] =
            if let Some(solution) = solved.filter(|solution| solution.rocker_angle.is_finite()) {
                (solution.rocker_angle - design.rocker_angle0) * RAD
            } else if design.d_theta_dy.is_finite() {
                corner.corner_rel_y * design.d_theta_dy * RAD
            } else {
                0.0
            };
        core[78 + index] = torsion_virtual_work_torque(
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
        core[82 + index] = corner.coil_length;
        core[CORE_MOTION_RATIO_OFFSET + index] = solved
            .and_then(|solution| solution.motion_ratio)
            .unwrap_or(Scalar::NAN);
        core[90 + index] = corner.spring_force;
        core[94 + index] = corner.damping_force;
        core[98 + index] = scalar::js_max(0.0, corner.bump_stop_force);
        core[102 + index] = corner.arb_force;
        core[106 + index] = scalar::js_max(0.0, corner.force);
        core[110 + index] = corner.remaining_gap_mm;
        core[118 + index] = corner.tire.fx;
        core[122 + index] = corner.tire.fy;
        core[126 + index] = scalar::js_max(0.0, corner.tire.f_max);
        core[130 + index] = if corner.tire.f_max > 1e-6 {
            scalar::js_hypot2(corner.tire.fx, corner.tire.fy) / corner.tire.f_max
        } else {
            0.0
        };
        core[134 + index] = Scalar::from(corner.tire.status.code());
        core[138 + index] = sim.thermal.temperature_c[index];

        extension[9 + index] = corner.road_y * 1000.0;
        extension[EXTENSION_ROCKER_RESIDUAL_MM_OFFSET + index] =
            solved.map_or(Scalar::NAN, |solution| solution.rocker.residual * 1000.0);
        extension[17 + index] = corner.tire.alpha_deg;
        extension[21 + index] = sim.tire_state.kappa[index];
    }

    for (axle, (left, right)) in [(0_usize, 1_usize), (2_usize, 3_usize)]
        .into_iter()
        .enumerate()
    {
        let right_design = &reference.suspension.corners[right].design;
        let (rate, lever_m, default_r_arm, default_s_th) = if axle == 0 {
            (
                reference.arb_rate.front,
                right_design.arb_arm_length,
                0.039_446,
                right_design.nominal_rocker_gain,
            )
        } else {
            (
                reference.arb_rate.rear,
                right_design.arb_arm_length,
                0.040_249,
                right_design.nominal_rocker_gain,
            )
        };
        core[114 + axle] = (core[70 + right] - core[70 + left]) * RAD;
        core[116 + axle] = arb_virtual_work_torque(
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

    let raw_level = if evaluation.aero.enabled && evaluation.aero.aero_level.is_finite() {
        evaluation.aero.aero_level
    } else {
        reference.input.setup.aero_level
    };
    let raw_balance = if evaluation.aero.enabled && evaluation.aero.aero_balance_pct.is_finite() {
        evaluation.aero.aero_balance_pct
    } else {
        reference.input.setup.aero_balance
    };
    let level = (scalar::clamp(raw_level, 0.0, 160.0) - 65.0) / 100.0;
    let balance = (scalar::clamp(raw_balance, 20.0, 75.0) - 44.0) / 100.0;
    extension[28] = -0.32 - (level * 0.24 + balance * 0.35);
    extension[29] = -0.25 + 0.70 * (-level * 0.30 + balance * 0.35);

    let failed = sim.solver_failed || !sim.flags.finite;
    let degraded = !failed && (sim.solver_degraded || evaluation.degraded || !evaluation.solver_ok);
    let bottomed = evaluation
        .corners
        .iter()
        .any(|corner| corner.remaining_gap_mm <= 0.0)
        || core[20..22].iter().any(|height| *height <= 0.0);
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
    core[4] = integer_word(flags);
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn write_frame_pair_words_into(
    sim: &Sim,
    evaluation: &Evaluation,
    frame_seq: u64,
    revisions: RevisionToken,
    replay: bool,
    out: &mut [Scalar; FRAME_PAIR_SCALAR_COUNT],
) {
    let (core_slice, ext_slice) = out.split_at_mut(CORE_FRAME_SCALAR_COUNT);
    let core: &mut [Scalar; CORE_FRAME_SCALAR_COUNT] = core_slice
        .try_into()
        .expect("core slice length equals CORE_FRAME_SCALAR_COUNT");
    let ext: &mut [Scalar; EXTENSION_FRAME_SCALAR_COUNT] = ext_slice
        .try_into()
        .expect("extension slice length equals EXTENSION_FRAME_SCALAR_COUNT");
    write_frame_words_into(sim, evaluation, frame_seq, revisions, replay, core, ext);
}

pub fn write_frame_into(
    sim: &Sim,
    evaluation: &Evaluation,
    frame_seq: u64,
    revisions: RevisionToken,
    replay: bool,
    pair: &mut FramePair,
) {
    let mut cw = [0.0; CORE_FRAME_SCALAR_COUNT];
    let mut ew = [0.0; EXTENSION_FRAME_SCALAR_COUNT];
    write_frame_words_into(sim, evaluation, frame_seq, revisions, replay, &mut cw, &mut ew);
    let core = &mut pair.core;
    core.frame_seq = cw[0];
    core.sim_time = cw[1];
    core.geometry_revision = cw[2];
    core.setup_revision = cw[3];
    core.solver_flags = cw[4];
    core.body_pos.copy_from_slice(&cw[5..8]);
    core.body_quat.copy_from_slice(&cw[8..12]);
    core.vel_road.copy_from_slice(&cw[12..15]);
    core.omega_body.copy_from_slice(&cw[15..18]);
    core.accel_g.copy_from_slice(&cw[18..20]);
    core.ride_height_mm.copy_from_slice(&cw[20..22]);
    core.wheel_pos.copy_from_slice(&cw[22..34]);
    core.wheel_quat.copy_from_slice(&cw[34..50]);
    core.wheel_angle.copy_from_slice(&cw[50..54]);
    core.wheel_omega.copy_from_slice(&cw[54..58]);
    core.contact_road.copy_from_slice(&cw[58..70]);
    core.rocker_angle.copy_from_slice(&cw[70..74]);
    core.torsion_twist_deg.copy_from_slice(&cw[74..78]);
    core.torsion_torque_nm.copy_from_slice(&cw[78..82]);
    core.damper_len_m.copy_from_slice(&cw[82..86]);
    core.motion_ratio
        .copy_from_slice(&cw[CORE_MOTION_RATIO_OFFSET..CORE_MOTION_RATIO_OFFSET + CORNER_COUNT]);
    core.spring_f.copy_from_slice(&cw[90..94]);
    core.damp_f.copy_from_slice(&cw[94..98]);
    core.bump_f.copy_from_slice(&cw[98..102]);
    core.arb_f.copy_from_slice(&cw[102..106]);
    core.normal_load.copy_from_slice(&cw[106..110]);
    core.rem_gap_mm.copy_from_slice(&cw[110..114]);
    core.arb_twist_deg.copy_from_slice(&cw[114..116]);
    core.arb_torque_nm.copy_from_slice(&cw[116..118]);
    core.tire_fx.copy_from_slice(&cw[118..122]);
    core.tire_fy.copy_from_slice(&cw[122..126]);
    core.tire_fmax.copy_from_slice(&cw[126..130]);
    core.tire_usage.copy_from_slice(&cw[130..134]);
    core.tire_status_code.copy_from_slice(&cw[134..138]);
    core.brake_disc_temp_c.copy_from_slice(&cw[138..142]);
    core.aero_downforce_n = cw[142];
    core.aero_drag_n = cw[143];

    let ext = &mut pair.extension;
    ext.cg_world.copy_from_slice(&ew[0..3]);
    ext.proj_world.copy_from_slice(&ew[3..6]);
    ext.euler_deg.copy_from_slice(&ew[6..9]);
    ext.road_u_mm.copy_from_slice(&ew[9..13]);
    ext.rocker_residual_mm.copy_from_slice(
        &ew[EXTENSION_ROCKER_RESIDUAL_MM_OFFSET..EXTENSION_ROCKER_RESIDUAL_MM_OFFSET + CORNER_COUNT],
    );
    ext.tire_alpha_deg.copy_from_slice(&ew[17..21]);
    ext.tire_kappa.copy_from_slice(&ew[21..25]);
    ext.aero_cop_road.copy_from_slice(&ew[25..28]);
    ext.aero_flap_rad.copy_from_slice(&ew[28..30]);
}

const _: () = assert!(size_of::<FrameTransportBuffer>() == CORE_FRAME_BYTES);
const _: () = assert!(align_of::<FrameTransportBuffer>() == 8);
const _: () = assert!(size_of::<FrameExtensionBuffer>() == EXTENSION_FRAME_BYTES);
const _: () = assert!(align_of::<FrameExtensionBuffer>() == 8);
const _: () = assert!(size_of::<Scalar>() == 8);
const _: () = assert!(FRAME_PAIR_SCALAR_COUNT == 174);
const _: () = assert!(FRAME_PAIR_BYTES == 1392);
const _: () = assert!(size_of::<FramePair>() == FRAME_PAIR_BYTES);
const _: () =
    assert!(core::mem::offset_of!(FrameTransportBuffer, motion_ratio) == CORE_MOTION_RATIO_OFFSET * 8);
const _: () = assert!(
    core::mem::offset_of!(FrameExtensionBuffer, rocker_residual_mm)
        == EXTENSION_ROCKER_RESIDUAL_MM_OFFSET * 8
);

#[cfg(test)]
mod tests {
    use core::mem::offset_of;

    use super::{
        is_degraded_nan_allowed_frame_pair_slot, write_frame, write_frame_into,
        write_frame_pair_words_into, write_frame_words_into, FrameExtensionBuffer, FramePair,
        FrameTransportBuffer, CORE_FRAME_BYTES, CORE_FRAME_SCALAR_COUNT, CORE_MOTION_RATIO_OFFSET,
        DEGRADED_NAN_ALLOWED_FRAME_PAIR_RANGES, EXTENSION_FRAME_BYTES,
        EXTENSION_FRAME_SCALAR_COUNT, EXTENSION_ROCKER_RESIDUAL_MM_OFFSET, FRAME_PAIR_BYTES,
        FRAME_PAIR_SCALAR_COUNT,
    };
    use crate::{
        dynamics::{Sim, SIM_DT},
        replay::RevisionToken,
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
        let mut sim = Sim::new(crate::config::PhysicsInputV1::default());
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
        let mut input = crate::config::PhysicsInputV1::default();
        input.boundary.speed_kph = 180.0;
        input.boundary.speed_hold = true;
        let mut sim = Sim::new(input);
        sim.set_manual_controls(Some(3.0), Some(0.4), None);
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
        let mut input = crate::config::PhysicsInputV1::default();
        let baseline = {
            let mut sim = Sim::new(input.clone());
            let evaluation = sim.capture_committed();
            write_frame(&sim, &evaluation, 0, RevisionToken::default(), false)
        };
        input.setup.aero_level = 90.0;
        input.setup.aero_balance = 50.0;
        let changed = {
            let mut sim = Sim::new(input);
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

    #[test]
    fn write_frame_words_into_matches_to_words_and_pair_words_bitwise() {
        let mut sim = Sim::new(crate::config::PhysicsInputV1::default());
        sim.set_manual_controls(Some(2.0), None, None);
        let eval = sim.step(SIM_DT);
        let revs = RevisionToken {
            geometry_revision: 3,
            setup_revision: 5,
        };
        let pair = write_frame(&sim, &eval, 7, revs, true);
        let mut cw = [0.0; CORE_FRAME_SCALAR_COUNT];
        let mut ew = [0.0; EXTENSION_FRAME_SCALAR_COUNT];
        write_frame_words_into(&sim, &eval, 7, revs, true, &mut cw, &mut ew);
        let mut combined = [0.0; FRAME_PAIR_SCALAR_COUNT];
        write_frame_pair_words_into(&sim, &eval, 7, revs, true, &mut combined);
        for (a, b) in cw.iter().zip(pair.core.to_words().iter()) {
            assert_eq!(a.to_bits(), b.to_bits());
        }
        for (a, b) in ew.iter().zip(pair.extension.to_words().iter()) {
            assert_eq!(a.to_bits(), b.to_bits());
        }
        for (a, b) in combined[..CORE_FRAME_SCALAR_COUNT].iter().zip(cw.iter()) {
            assert_eq!(a.to_bits(), b.to_bits());
        }
        for (a, b) in combined[CORE_FRAME_SCALAR_COUNT..].iter().zip(ew.iter()) {
            assert_eq!(a.to_bits(), b.to_bits());
        }
    }

    #[test]
    fn degraded_nan_allowed_slots_match_frame_offset_constants() {
        assert_eq!(
            DEGRADED_NAN_ALLOWED_FRAME_PAIR_RANGES,
            [
                (CORE_MOTION_RATIO_OFFSET, CORE_MOTION_RATIO_OFFSET + 4),
                (
                    CORE_FRAME_SCALAR_COUNT + EXTENSION_ROCKER_RESIDUAL_MM_OFFSET,
                    CORE_FRAME_SCALAR_COUNT + EXTENSION_ROCKER_RESIDUAL_MM_OFFSET + 4,
                ),
            ]
        );
        for slot in 0..FRAME_PAIR_SCALAR_COUNT + 8 {
            let expected = (86..90).contains(&slot) || (157..161).contains(&slot);
            assert_eq!(
                is_degraded_nan_allowed_frame_pair_slot(slot),
                expected,
                "unexpected degraded-NaN allowance at slot {slot}"
            );
        }
    }
}
