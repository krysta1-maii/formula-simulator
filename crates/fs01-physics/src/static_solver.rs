use crate::{
    aero::{config_from_axles, AeroConfig as CoreAeroConfig},
    config::{
        PhysicsInputV1, DEG, DESIGN_RIDE_HEIGHT_F, DESIGN_RIDE_HEIGHT_R, GRAVITY, RAD,
    },
    road::{compute_road_frame, RoadFrame},
    suspension::{
        derive_vehicle_dimensions_with_setup, empty_suspension_geometry,
        suspension_build_from_spec, CornerSeed, CornerSolution, DerivedVehicleDimensions,
        SuspensionGeometry,
    },
};
use fs01_math::{scalar, Mat3, Quat, Scalar, Vec3};

pub const ARB_MAX_RATE_FRONT: Scalar = 70000.0;
pub const ARB_MAX_RATE_REAR: Scalar = 90000.0;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Dims {
    pub l: Scalar,
    pub tf: Scalar,
    pub tr: Scalar,
    pub r: Scalar,
    pub w_f: Scalar,
    pub w_r: Scalar,
    pub x_f: Scalar,
    pub x_r: Scalar,
    pub z_f: Scalar,
    pub z_r: Scalar,
    pub x_cg: Scalar,
}
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Wheel {
    pub index: usize,
    pub front: bool,
    pub x: Scalar,
    pub z: Scalar,
    pub z_sign: Scalar,
}
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Pair {
    pub front: Scalar,
    pub rear: Scalar,
}
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct BodyInertia {
    pub ixx: Scalar,
    pub iyy: Scalar,
    pub izz: Scalar,
}
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Frequencies {
    pub heave: Scalar,
    pub roll: Scalar,
    pub pitch: Scalar,
}
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Stiffness {
    pub heave: Scalar,
    pub roll_spring: Scalar,
    pub roll: Scalar,
    pub pitch: Scalar,
    pub roll_front: Scalar,
    pub roll_rear: Scalar,
}
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct SpringDesign {
    pub length0: Scalar,
    pub ref_length: Scalar,
    pub motion_ratio: Scalar,
    pub d_ld_delta: Scalar,
    pub rocker_angle0: Scalar,
    pub d_theta_dy: Scalar,
    pub d2_theta_dy2: Scalar,
    pub ref_angle: Scalar,
    pub torsion_rate: Scalar,
    pub torsion_rate_deg: Scalar,
    pub coil_rate: Scalar,
    pub coil_damping: Scalar,
    pub design_corner_y: Scalar,
    pub bump_stop_gap: Scalar,
}
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Projection {
    pub x: Scalar,
    pub z: Scalar,
    pub dx: Scalar,
    pub dz: Scalar,
}
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct DesignPose {
    pub heave: Scalar,
    pub pitch: Scalar,
    pub roll: Scalar,
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AeroConfig {
    pub enabled: bool,
    pub rho: Scalar,
    pub ref_cl_a: Scalar,
    pub ref_cd_a: Scalar,
    pub cl_a: Scalar,
    pub cd_a: Scalar,
    pub aero_level: Scalar,
    pub aero_balance_pct: Scalar,
    pub front_share: Scalar,
    pub x_cop: Scalar,
    pub y_cop: Scalar,
    pub z_cop: Scalar,
    pub cop_body: Vec3,
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct StaticFeatures {
    pub front_weight_pct: Scalar,
    pub front_roll_stiffness_pct: Scalar,
    pub aero_balance_pct: Scalar,
    pub aero_level: Scalar,
    pub aero_cl_a: Scalar,
    pub aero_cd_a: Scalar,
    pub downforce_at300_n: Scalar,
    pub drag_at300_n: Scalar,
    pub frequencies: Frequencies,
    pub heave_damping_ratio: Scalar,
    pub damping_ratio: Pair,
    pub wheel_rate_n_per_mm: Pair,
    pub motion_ratio: Pair,
    pub ride_height_static_mm: Pair,
    pub bump_stop_gap_mm: Pair,
    pub static_camber_deg: Pair,
    pub static_toe_deg: Pair,
}
#[derive(Clone, Debug)]
pub struct StaticReference {
    pub input: PhysicsInputV1,
    pub dims: Dims,
    pub frame: RoadFrame,
    pub mass: Scalar,
    pub total_weight: Scalar,
    pub total_normal: Scalar,
    pub x_cg: Scalar,
    pub z_cg: Scalar,
    pub h_cg: Scalar,
    pub px: Scalar,
    pub pz: Scalar,
    pub projection: Projection,
    pub wheels: [Wheel; 4],
    pub base_loads: [Scalar; 4],
    pub level_loads: [Scalar; 4],
    pub spring_rates: [Scalar; 4],
    pub corner_mass: [Scalar; 4],
    pub damping_ratio: Pair,
    pub critical_damping: [Scalar; 4],
    pub damper_rate_wheel: [Scalar; 4],
    pub damper_rate_shaft: [Scalar; 4],
    pub spring_rate_coil: [Scalar; 4],
    pub motion_ratio: Pair,
    pub torsion_ratio: Pair,
    pub torsion_bar_rate: [Scalar; 4],
    pub torsion_bar_rate_deg: [Scalar; 4],
    pub torsion_twist_deg: [Scalar; 4],
    pub static_camber_deg: Pair,
    pub static_toe_deg: Pair,
    pub suspension: SuspensionGeometry,
    pub spring_design: [SpringDesign; 4],
    pub final_seeds: [CornerSeed; 4],
    pub inertia: BodyInertia,
    pub stiffness: Stiffness,
    pub front_roll_stiffness_pct: Scalar,
    pub ride_height_static_mm: Pair,
    pub bump_stop_gap_mm: Pair,
    pub design_pose: DesignPose,
    pub design_corner_y: [Scalar; 4],
    pub frequencies: Frequencies,
    pub heave_damping_ratio: Scalar,
    pub arb_rate: Pair,
    pub arb_roll_stiffness: Scalar,
    pub arb_moment: Scalar,
    pub arb_force: [Scalar; 4],
    pub arb_blade_angle_deg: Pair,
    pub heave: Scalar,
    pub pitch: Scalar,
    pub roll: Scalar,
    pub reference_point: Vec3,
    pub pose_deg: Pair,
    pub corner_y: [Scalar; 4],
    pub travel_mm: [Scalar; 4],
    pub raw_loads: [Scalar; 4],
    pub loads: [Scalar; 4],
    pub lifted_count: usize,
    pub min_raw_load: Scalar,
    pub sum_loads: Scalar,
    pub front_load: Scalar,
    pub rear_load: Scalar,
    pub left_load: Scalar,
    pub right_load: Scalar,
    pub max_load: Scalar,
    pub min_load: Scalar,
    pub front_share: Scalar,
    pub rear_share: Scalar,
    pub left_share: Scalar,
    pub right_share: Scalar,
    pub normal_moment_x: Scalar,
    pub normal_moment_z: Scalar,
    pub force_error: Scalar,
    pub moment_x_error: Scalar,
    pub moment_z_error: Scalar,
    pub friction_ok: bool,
    pub friction_demand: Scalar,
    pub friction_capacity: Scalar,
    pub assembly_ok: bool,
    pub equilibrium_ok: bool,
    pub contact_ok: bool,
    pub cg_body: Vec3,
    pub aero: AeroConfig,
    pub contact_points: [Vec3; 4],
    pub wheel_centers: [Vec3; 4],
    pub static_features: StaticFeatures,
}

#[must_use]
pub fn dims_from_derived(input: &PhysicsInputV1, derived: &DerivedVehicleDimensions) -> Dims {
    let l = derived.wheelbase;
    let tf = derived.track_front;
    let tr = derived.track_rear;
    let x_f = derived.front_axle_x;
    let x_r = derived.rear_axle_x;
    let front_frac = input.setup.front_weight_pct / 100.0;
    let x_cg_raw = x_r + front_frac * l + input.effective_cg_x_delta();
    let x_cg = if input.effective_cg_x_delta() != 0.0 {
        scalar::clamp(x_cg_raw, x_r + 0.05 * l, x_f - 0.05 * l)
    } else {
        x_r + front_frac * l
    };
    Dims {
        l,
        tf,
        tr,
        r: input.vehicle.wheel_radius,
        w_f: input.vehicle.tire_width_f,
        w_r: input.vehicle.tire_width_r,
        x_f,
        x_r,
        z_f: tf / 2.0,
        z_r: tr / 2.0,
        x_cg,
    }
}

#[must_use]
pub fn fallback_dims(input: &PhysicsInputV1) -> Dims {
    let l = 3.40;
    let tf = 1.60;
    let tr = 1.55;
    Dims {
        l,
        tf,
        tr,
        r: if input.vehicle.wheel_radius.is_finite() && input.vehicle.wheel_radius > 0.05 {
            input.vehicle.wheel_radius
        } else {
            0.355
        },
        w_f: if input.vehicle.tire_width_f.is_finite() && input.vehicle.tire_width_f > 0.05 {
            input.vehicle.tire_width_f
        } else {
            0.280
        },
        w_r: if input.vehicle.tire_width_r.is_finite() && input.vehicle.tire_width_r > 0.05 {
            input.vehicle.tire_width_r
        } else {
            0.375
        },
        x_f: l / 2.0,
        x_r: -l / 2.0,
        z_f: tf / 2.0,
        z_r: tr / 2.0,
        x_cg: (input.setup.front_weight_pct / 100.0 - 0.5) * l,
    }
}

#[must_use]
pub fn compute_dims(input: &PhysicsInputV1) -> Dims {
    if let Some(derived) = derive_vehicle_dimensions_with_setup(&input.vehicle, &input.setup) {
        dims_from_derived(input, &derived)
    } else {
        fallback_dims(input)
    }
}

#[must_use]
pub fn compute_body_inertia(input: &PhysicsInputV1, dims: &Dims) -> BodyInertia {
    let mass = scalar::js_max(1e-6, input.total_mass());
    let scale = if input.vehicle.inertia_scale.is_finite() && input.vehicle.inertia_scale > 1e-6 {
        input.vehicle.inertia_scale
    } else {
        1.0
    };
    let length = dims.l + 0.7;
    let width = scalar::js_max(dims.tf, dims.tr) + 0.18;
    let height = 0.86;
    BodyInertia {
        ixx: (mass / 12.0) * (height * height + width * width) * scale,
        iyy: (mass / 12.0) * (length * length + width * width) * scale,
        izz: (mass / 12.0) * (length * length + height * height) * scale,
    }
}

fn aero_config(input: &PhysicsInputV1, dims: &Dims, h_cg: Scalar) -> AeroConfig {
    let core: CoreAeroConfig = config_from_axles(input, dims.x_r, dims.l);
    let front_share = core.aero_balance_pct / 100.0;
    let x_cop = dims.x_r + front_share * dims.l;
    AeroConfig {
        enabled: true,
        rho: core.rho,
        ref_cl_a: core.ref_cl_a,
        ref_cd_a: core.ref_cd_a,
        cl_a: core.cl_a,
        cd_a: core.cd_a,
        aero_level: core.aero_level,
        aero_balance_pct: core.aero_balance_pct,
        front_share,
        x_cop,
        y_cop: h_cg,
        z_cop: 0.0,
        cop_body: Vec3::new(x_cop, h_cg, 0.0),
    }
}

#[derive(Clone, Copy, Debug)]
struct StaticEvaluation {
    raw: [Scalar; 4],
    arb: [Scalar; 4],
    corner_y: [Scalar; 4],
    rocker_angles: [Scalar; 4],
    s_theta: [Scalar; 4],
    contact: [Vec3; 4],
    wheel_centers: [Vec3; 4],
    cg_road: Vec3,
    res_f: Scalar,
    res_mx: Scalar,
    res_mz: Scalar,
    all_ok: bool,
}

#[allow(clippy::too_many_arguments)]
#[cfg_attr(target_arch = "wasm32", inline(never))]
fn evaluate_static(
    h: Scalar,
    p: Scalar,
    r: Scalar,
    wheels: &[Wheel; 4],
    geometry: &SuspensionGeometry,
    design: &[SpringDesign; 4],
    arb_stiffness: Pair,
    cg_body: Vec3,
    ext_tan: Vec3,
    total_normal: Scalar,
    wheel_radius: Scalar,
    with_bump_stop: bool,
    seeds: &mut [Option<CornerSeed>; 4],
) -> StaticEvaluation {
    let quat = Quat::from_axis_angle(Vec3::new(0.0, 0.0, 1.0), p)
        .multiply(Quat::from_axis_angle(Vec3::new(1.0, 0.0, 0.0), r));
    let body_pos = Vec3::new(0.0, h, 0.0);
    let cg_road = body_pos.add(cg_body.apply_quat(quat));
    let mut corner_y = [0.0; 4];
    for i in 0..4 {
        corner_y[i] = h + wheels[i].x * p - wheels[i].z * r;
    }
    let mut rocker_angles = [0.0; 4];
    let mut s_theta = [0.0; 4];
    let mut contact = [Vec3::zero(); 4];
    let mut wheel_centers = [Vec3::zero(); 4];
    let mut k_x = [0.0; 4];
    let mut k_z = [0.0; 4];
    let mut k_phi = [0.0; 4];
    let mut headings = [crate::tire::WheelHeading::default(); 4];
    let mut spring = [0.0; 4];
    let mut bump = [0.0; 4];
    let nb = crate::suspension::body_normal(quat);
    let mut solution = CornerSolution::empty();
    let mut all_ok = true;
    for (i, corner) in geometry.corners.iter().enumerate() {
        crate::suspension::solve_corner_into(
            corner, body_pos, quat, nb, 0.0, seeds[i], true, 0.0, &mut solution,
        );
        all_ok &= solution.converged && solution.rocker.feasible;
        seeds[i] = Some(solution.seed);
        rocker_angles[i] = solution.rocker_angle;
        let s_th = solution
            .d_theta_dy
            .filter(|value| value.is_finite())
            .unwrap_or(design[i].d_theta_dy);
        s_theta[i] = s_th;
        contact[i] = solution.contact_road;
        wheel_centers[i] = solution.wheel_pos_road;
        k_x[i] = if solution.ok { solution.k_x } else { 0.0 };
        k_z[i] = if solution.ok { solution.k_z } else { 0.0 };
        k_phi[i] = if solution.ok { solution.k_phi } else { 0.0 };
        headings[i] = crate::tire::wheel_heading(quat, Some(solution.wheel_quat));
        spring[i] = -design[i].torsion_rate * (solution.rocker_angle - design[i].ref_angle) * s_th;
        if with_bump_stop {
            let mr0 = if design[i].motion_ratio.is_finite() && design[i].motion_ratio.abs() > 1e-6 {
                design[i].motion_ratio.abs()
            } else {
                0.5
            };
            let mr_inst = solution
                .motion_ratio
                .filter(|value| value.is_finite() && *value > 1e-6)
                .unwrap_or(mr0);
            let compression = if solution.coil_length.is_finite() {
                scalar::js_max(0.0, (design[i].length0 - solution.coil_length) / mr0)
            } else {
                scalar::js_max(0.0, design[i].design_corner_y - corner_y[i])
            };
            let gap = if design[i].bump_stop_gap.is_finite() {
                design[i].bump_stop_gap
            } else {
                0.05
            };
            let remaining = gap - compression;
            if remaining < 0.0 {
                let pen = -remaining;
                let bump_ratio = pen / (pen + 0.012);
                bump[i] = 420000.0 * pen * bump_ratio * (mr_inst / mr0);
            }
        }
    }
    let df = rocker_angles[0] - rocker_angles[1];
    let dr = rocker_angles[2] - rocker_angles[3];
    let arb = [
        -arb_stiffness.front * df * s_theta[0],
        arb_stiffness.front * df * s_theta[1],
        -arb_stiffness.rear * dr * s_theta[2],
        arb_stiffness.rear * dr * s_theta[3],
    ];
    let f_inboard = [
        spring[0] + arb[0] + bump[0],
        spring[1] + arb[1] + bump[1],
        spring[2] + arb[2] + bump[2],
        spring[3] + arb[3] + bump[3],
    ];
    let mut raw = f_inboard;
    if ext_tan.x.abs() > 1e-15 || ext_tan.z.abs() > 1e-15 {
        let mut n: [Scalar; 4] = core::array::from_fn(|i| scalar::js_max(0.0, f_inboard[i]));
        for _ in 0..16 {
            let sum_n = (n[0] + n[1]) + (n[2] + n[3]);
            if sum_n <= 1e-9 {
                raw = f_inboard;
                break;
            }
            let mut max_diff = 0.0;
            for i in 0..4 {
                let share = n[i] / sum_n;
                let fx = -ext_tan.x * share;
                let fz = -ext_tan.z * share;
                let f_long = fx * headings[i].fwd_x + fz * headings[i].fwd_z;
                let next_raw = f_inboard[i]
                    - fx * k_x[i]
                    - fz * k_z[i]
                    - f_long * wheel_radius * k_phi[i];
                let next_n = scalar::js_max(0.0, next_raw);
                max_diff = scalar::js_max(max_diff, (next_n - n[i]).abs());
                raw[i] = next_raw;
                n[i] = next_n;
            }
            if max_diff < 1e-12 {
                break;
            }
        }
    }
    let clamped: [Scalar; 4] = core::array::from_fn(|i| scalar::js_max(0.0, raw[i]));
    let sum = (clamped[0] + clamped[1]) + (clamped[2] + clamped[3]);
    let mx = (clamped[0] * contact[0].x + clamped[1] * contact[1].x)
        + (clamped[2] * contact[2].x + clamped[3] * contact[3].x);
    let mz = (clamped[0] * contact[0].z + clamped[1] * contact[1].z)
        + (clamped[2] * contact[2].z + clamped[3] * contact[3].z);
    let res_f = sum - total_normal;
    let res_mx = (mx - cg_road.x * sum) - cg_road.y * ext_tan.x;
    let res_mz = (mz - cg_road.z * sum) - cg_road.y * ext_tan.z;
    StaticEvaluation {
        raw,
        arb,
        corner_y,
        rocker_angles,
        s_theta,
        contact,
        wheel_centers,
        cg_road,
        res_f,
        res_mx,
        res_mz,
        all_ok,
    }
}

fn residual_merit(ev: &StaticEvaluation) -> Scalar {
    ev.res_f * ev.res_f + ev.res_mx * ev.res_mx + ev.res_mz * ev.res_mz
}

#[allow(clippy::too_many_arguments)]
fn solve_equilibrium_newton(
    mut heave: Scalar,
    mut pitch: Scalar,
    mut roll: Scalar,
    wheels: &[Wheel; 4],
    suspension: &SuspensionGeometry,
    spring_design: &[SpringDesign; 4],
    arb_stiffness: Pair,
    cg_body: Vec3,
    ext_tan: Vec3,
    total_normal: Scalar,
    wheel_radius: Scalar,
    with_bump_stop: bool,
    seeds: &mut [Option<CornerSeed>; 4],
    max_iters: usize,
) -> (Scalar, Scalar, Scalar, StaticEvaluation) {
    let mut evaluation = evaluate_static(
        heave,
        pitch,
        roll,
        wheels,
        suspension,
        spring_design,
        arb_stiffness,
        cg_body,
        ext_tan,
        total_normal,
        wheel_radius,
        with_bump_stop,
        seeds,
    );
    for _ in 0..max_iters {
        let residual = [evaluation.res_f, evaluation.res_mx, evaluation.res_mz];
        let residual_max = scalar::js_max(
            scalar::js_max(residual[0].abs(), residual[1].abs()),
            residual[2].abs(),
        );
        if !residual_max.is_finite() || residual_max < 1e-11 {
            return (heave, pitch, roll, evaluation);
        }
        let current_merit = residual_merit(&evaluation);
        let h_step = 1e-5;
        let a_step = 1e-6;
        let base_seeds = *seeds;
        let mut cols = [[0.0; 3]; 3];
        for (col, slot) in cols.iter_mut().enumerate() {
            let (dh, dp, dr, step) = match col {
                0 => (h_step, 0.0, 0.0, h_step),
                1 => (0.0, a_step, 0.0, a_step),
                _ => (0.0, 0.0, a_step, a_step),
            };
            let mut probe_seeds = base_seeds;
            let ev_plus = evaluate_static(
                heave + dh,
                pitch + dp,
                roll + dr,
                wheels,
                suspension,
                spring_design,
                arb_stiffness,
                cg_body,
                ext_tan,
                total_normal,
                wheel_radius,
                with_bump_stop,
                &mut probe_seeds,
            );
            probe_seeds = base_seeds;
            let ev_minus = evaluate_static(
                heave - dh,
                pitch - dp,
                roll - dr,
                wheels,
                suspension,
                spring_design,
                arb_stiffness,
                cg_body,
                ext_tan,
                total_normal,
                wheel_radius,
                with_bump_stop,
                &mut probe_seeds,
            );
            let denom = 2.0 * step;
            slot[0] = (ev_plus.res_f - ev_minus.res_f) / denom;
            slot[1] = (ev_plus.res_mx - ev_minus.res_mx) / denom;
            slot[2] = (ev_plus.res_mz - ev_minus.res_mz) / denom;
        }
        let j = Mat3::new([
            [cols[0][0], cols[1][0], cols[2][0]],
            [cols[0][1], cols[1][1], cols[2][1]],
            [cols[0][2], cols[1][2], cols[2][2]],
        ]);
        let Some(delta) = j.solve_gaussian([-residual[0], -residual[1], -residual[2]]) else {
            break;
        };
        if !delta[0].is_finite() || !delta[1].is_finite() || !delta[2].is_finite() {
            break;
        }
        let mut scale = 1.0;
        if delta[0].abs() > 0.02 {
            scale = scalar::js_min(scale, 0.02 / delta[0].abs());
        }
        if delta[1].abs() > 0.01 {
            scale = scalar::js_min(scale, 0.01 / delta[1].abs());
        }
        if delta[2].abs() > 0.01 {
            scale = scalar::js_min(scale, 0.01 / delta[2].abs());
        }
        let step_h = delta[0] * scale;
        let step_p = delta[1] * scale;
        let step_r = delta[2] * scale;
        let mut accepted = false;
        for alpha in [1.0, 0.5, 0.25, 0.125, 0.0625] {
            let trial_h = heave + alpha * step_h;
            let trial_p = pitch + alpha * step_p;
            let trial_r = roll + alpha * step_r;
            let mut trial_seeds = base_seeds;
            let trial_eval = evaluate_static(
                trial_h,
                trial_p,
                trial_r,
                wheels,
                suspension,
                spring_design,
                arb_stiffness,
                cg_body,
                ext_tan,
                total_normal,
                wheel_radius,
                with_bump_stop,
                &mut trial_seeds,
            );
            let trial_merit = residual_merit(&trial_eval);
            if trial_merit.is_finite()
                && trial_merit < current_merit
                && (!evaluation.all_ok || trial_eval.all_ok)
            {
                heave = trial_h;
                pitch = trial_p;
                roll = trial_r;
                *seeds = trial_seeds;
                evaluation = trial_eval;
                accepted = true;
                break;
            }
        }
        if !accepted {
            break;
        }
    }
    (heave, pitch, roll, evaluation)
}

#[must_use]
pub fn effective_torsion_rate(k: Scalar, base_load: Scalar, dth: Scalar, d2: Scalar) -> Scalar {
    let curv_term = base_load * (d2 / dth);
    let effective = scalar::js_max(k * 0.25, k + curv_term);
    effective / (dth * dth)
}

#[must_use]
pub fn make_wheels(dims: &Dims) -> [Wheel; 4] {
    [
        Wheel {
            index: 0,
            front: true,
            x: dims.x_f,
            z: -dims.z_f,
            z_sign: -1.0,
        },
        Wheel {
            index: 1,
            front: true,
            x: dims.x_f,
            z: dims.z_f,
            z_sign: 1.0,
        },
        Wheel {
            index: 2,
            front: false,
            x: dims.x_r,
            z: -dims.z_r,
            z_sign: -1.0,
        },
        Wheel {
            index: 3,
            front: false,
            x: dims.x_r,
            z: dims.z_r,
            z_sign: 1.0,
        },
    ]
}

#[must_use]
pub fn build_base_suspension(input: &PhysicsInputV1) -> Option<SuspensionGeometry> {
    suspension_build_from_spec(&input.vehicle, &input.setup).map(|(geometry, _)| geometry)
}

#[must_use]
fn unassembled_static_reference(input: &PhysicsInputV1) -> StaticReference {
    let dims = fallback_dims(input);
    let wheels = make_wheels(&dims);
    let frame = compute_road_frame(&input.boundary);
    let mass = scalar::js_max(1e-6, input.total_mass());
    let total_weight = mass * GRAVITY;
    let total_normal = -mass * frame.gravity_local.y;
    let h_cg = input.effective_cg_height();
    let aero = aero_config(input, &dims, h_cg);
    let inertia = compute_body_inertia(input, &dims);
    let zero_pair = Pair {
        front: 0.0,
        rear: 0.0,
    };
    let static_features = StaticFeatures {
        front_weight_pct: input.setup.front_weight_pct,
        front_roll_stiffness_pct: 0.0,
        aero_balance_pct: aero.aero_balance_pct,
        aero_level: aero.aero_level,
        aero_cl_a: aero.cl_a,
        aero_cd_a: aero.cd_a,
        downforce_at300_n: 0.0,
        drag_at300_n: 0.0,
        frequencies: Frequencies::default(),
        heave_damping_ratio: 0.0,
        damping_ratio: zero_pair,
        wheel_rate_n_per_mm: zero_pair,
        motion_ratio: zero_pair,
        ride_height_static_mm: zero_pair,
        bump_stop_gap_mm: Pair {
            front: scalar::js_max(0.0, input.setup.bump_stop_gap_f),
            rear: scalar::js_max(0.0, input.setup.bump_stop_gap_r),
        },
        static_camber_deg: zero_pair,
        static_toe_deg: zero_pair,
    };
    StaticReference {
        input: input.clone(),
        dims,
        frame,
        mass,
        total_weight,
        total_normal,
        x_cg: dims.x_cg,
        z_cg: input.setup.cg_lateral,
        h_cg,
        px: dims.x_cg,
        pz: input.setup.cg_lateral,
        projection: Projection::default(),
        wheels,
        base_loads: [0.0; 4],
        level_loads: [0.0; 4],
        spring_rates: [0.0; 4],
        corner_mass: [0.0; 4],
        damping_ratio: zero_pair,
        critical_damping: [0.0; 4],
        damper_rate_wheel: [0.0; 4],
        damper_rate_shaft: [0.0; 4],
        spring_rate_coil: [0.0; 4],
        motion_ratio: zero_pair,
        torsion_ratio: zero_pair,
        torsion_bar_rate: [0.0; 4],
        torsion_bar_rate_deg: [0.0; 4],
        torsion_twist_deg: [0.0; 4],
        static_camber_deg: zero_pair,
        static_toe_deg: zero_pair,
        suspension: empty_suspension_geometry(),
        spring_design: [SpringDesign::default(); 4],
        final_seeds: [CornerSeed::default(); 4],
        inertia,
        stiffness: Stiffness::default(),
        front_roll_stiffness_pct: 0.0,
        ride_height_static_mm: zero_pair,
        bump_stop_gap_mm: static_features.bump_stop_gap_mm,
        design_pose: DesignPose::default(),
        design_corner_y: [0.0; 4],
        frequencies: Frequencies::default(),
        heave_damping_ratio: 0.0,
        arb_rate: zero_pair,
        arb_roll_stiffness: 0.0,
        arb_moment: 0.0,
        arb_force: [0.0; 4],
        arb_blade_angle_deg: zero_pair,
        heave: 0.0,
        pitch: 0.0,
        roll: 0.0,
        reference_point: Vec3::zero(),
        pose_deg: zero_pair,
        corner_y: [0.0; 4],
        travel_mm: [0.0; 4],
        raw_loads: [Scalar::NAN; 4],
        loads: [0.0; 4],
        lifted_count: 4,
        min_raw_load: Scalar::NAN,
        sum_loads: 0.0,
        front_load: 0.0,
        rear_load: 0.0,
        left_load: 0.0,
        right_load: 0.0,
        max_load: 0.0,
        min_load: 0.0,
        front_share: 0.0,
        rear_share: 0.0,
        left_share: 0.0,
        right_share: 0.0,
        normal_moment_x: 0.0,
        normal_moment_z: 0.0,
        force_error: Scalar::INFINITY,
        moment_x_error: Scalar::INFINITY,
        moment_z_error: Scalar::INFINITY,
        friction_ok: false,
        friction_demand: frame.friction_demand,
        friction_capacity: scalar::js_max(0.0, input.boundary.surface_grip),
        assembly_ok: false,
        equilibrium_ok: false,
        contact_ok: false,
        cg_body: Vec3::new(dims.x_cg, h_cg, input.setup.cg_lateral),
        aero,
        contact_points: [Vec3::zero(); 4],
        wheel_centers: [Vec3::zero(); 4],
        static_features,
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
#[must_use]
pub fn try_compute_static(input: &PhysicsInputV1) -> Option<StaticReference> {
    try_compute_static_with_options(input, None, None)
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
#[must_use]
pub fn compute_static(input: &PhysicsInputV1) -> StaticReference {
    compute_static_with_options(input, None, None)
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
#[must_use]
pub fn compute_static_with_suspension(
    input: &PhysicsInputV1,
    prebuilt_suspension: Option<SuspensionGeometry>,
) -> StaticReference {
    let pre = prebuilt_suspension.map(|s| {
        let l = s.corners[0].rest_center.x - s.corners[2].rest_center.x;
        let x_f = s.corners[0].rest_center.x;
        let x_r = s.corners[2].rest_center.x;
        let x_cg_base = x_r + (input.setup.front_weight_pct / 100.0) * l;
        let x_cg_delta = input.effective_cg_x_delta();
        let x_cg = if x_cg_delta != 0.0 {
            scalar::clamp(x_cg_base + x_cg_delta, x_r + 0.05 * l, x_f - 0.05 * l)
        } else {
            x_cg_base
        };
        let dims = Dims {
            l,
            tf: s.corners[1].rest_center.z * 2.0,
            tr: s.corners[3].rest_center.z * 2.0,
            r: input.vehicle.wheel_radius,
            w_f: input.vehicle.tire_width_f,
            w_r: input.vehicle.tire_width_r,
            x_f,
            x_r,
            z_f: s.corners[1].rest_center.z,
            z_r: s.corners[3].rest_center.z,
            x_cg,
        };
        (s, dims)
    });
    compute_static_with_options(input, pre, None)
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
#[must_use]
pub fn compute_static_with_options(
    input: &PhysicsInputV1,
    prebuilt_suspension: Option<(SuspensionGeometry, Dims)>,
    design_ride_height_offset_m: Option<[Scalar; 2]>,
) -> StaticReference {
    try_compute_static_with_options(input, prebuilt_suspension, design_ride_height_offset_m)
        .unwrap_or_else(|| unassembled_static_reference(input))
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
#[must_use]
pub fn try_compute_static_with_options(
    input: &PhysicsInputV1,
    prebuilt_suspension: Option<(SuspensionGeometry, Dims)>,
    design_ride_height_offset_m: Option<[Scalar; 2]>,
) -> Option<StaticReference> {
    let (suspension, dims) = match prebuilt_suspension {
        Some((s, d)) => (s, d),
        None => {
            let (s, derived) = suspension_build_from_spec(&input.vehicle, &input.setup)?;
            (s, dims_from_derived(input, &derived))
        }
    };
    let wheels = core::array::from_fn(|i| suspension.corners[i].wheel);
    let frame = compute_road_frame(&input.boundary);
    let mass = scalar::js_max(1e-6, input.total_mass());
    let surface_grip = if input.boundary.surface_grip.is_finite() {
        scalar::js_max(0.0, input.boundary.surface_grip)
    } else {
        1.4
    };
    let total_weight = mass * GRAVITY;
    let total_normal = -mass * frame.gravity_local.y;
    let x_cg = dims.x_cg;
    let z_cg = input.setup.cg_lateral;
    let h_cg = input.effective_cg_height();
    let [dh_f, dh_r] = design_ride_height_offset_m.unwrap_or([0.0, 0.0]);
    let design_heave = 0.5 * (dh_f + dh_r);
    let design_pitch = if dh_f == 0.0 && dh_r == 0.0 {
        0.0
    } else {
        scalar::atan2(dh_f - dh_r, dims.l)
    };
    let mut design_corner_y = [dh_f, dh_f, dh_r, dh_r];
    let bump_stop_gap_f = if input.setup.bump_stop_gap_f.is_finite() {
        scalar::js_max(0.0, input.setup.bump_stop_gap_f)
    } else {
        50.0
    };
    let bump_stop_gap_r = if input.setup.bump_stop_gap_r.is_finite() {
        scalar::js_max(0.0, input.setup.bump_stop_gap_r)
    } else {
        55.0
    };

    let front_pct = input.setup.front_weight_pct / 100.0;
    let front_axle = total_weight * front_pct;
    let rear_axle = total_weight - front_axle;
    let right_share_f = scalar::clamp(0.5 + z_cg / dims.tf, 0.02, 0.98);
    let right_share_r = scalar::clamp(0.5 + z_cg / dims.tr, 0.02, 0.98);
    let base_loads = [
        front_axle * (1.0 - right_share_f),
        front_axle * right_share_f,
        rear_axle * (1.0 - right_share_r),
        rear_axle * right_share_r,
    ];

    let has_rod_delta = (suspension.corners[0].design.push_len0
        - suspension.corners[0].design.nominal_push_len0)
        .abs()
        > 1e-12
        || (suspension.corners[2].design.push_len0
            - suspension.corners[2].design.nominal_push_len0)
            .abs()
            > 1e-12;
    let nominal_owned;
    let nominal_suspension = if has_rod_delta {
        nominal_owned = suspension.with_rod_lengths([
            suspension.corners[0].design.nominal_push_len0,
            suspension.corners[1].design.nominal_push_len0,
            suspension.corners[2].design.nominal_push_len0,
            suspension.corners[3].design.nominal_push_len0,
        ]);
        &nominal_owned
    } else {
        &suspension
    };

    let design_quat = if design_pitch == 0.0 {
        Quat::identity()
    } else {
        Quat::from_axis_angle(Vec3::new(0.0, 0.0, 1.0), design_pitch)
    };
    let design_body_pos = Vec3::new(0.0, design_heave, 0.0);
    let design_nb = crate::suspension::body_normal(design_quat);
    let mut design_level = [CornerSolution::empty(); 4];
    for (i, slot) in design_level.iter_mut().enumerate() {
        crate::suspension::solve_corner_into(
            &nominal_suspension.corners[i],
            design_body_pos,
            design_quat,
            design_nb,
            0.0,
            None,
            true,
            0.0,
            slot,
        );
    }
    let mut corner_ratio = [0.0; 4];
    let mut corner_dtheta = [0.0; 4];
    for i in 0..4 {
        let solution = &design_level[i];
        corner_ratio[i] = solution
            .motion_ratio
            .filter(|value| value.is_finite() && value.abs() > 1e-3)
            .unwrap_or(0.5);
        corner_dtheta[i] = solution
            .d_theta_dy
            .filter(|value| value.is_finite() && value.abs() > 1e-3)
            .unwrap_or(nominal_suspension.corners[i].design.nominal_rocker_gain);
    }
    let mut motion_ratio = Pair {
        front: (corner_ratio[0].abs() + corner_ratio[1].abs()) / 2.0,
        rear: (corner_ratio[2].abs() + corner_ratio[3].abs()) / 2.0,
    };
    let mut torsion_ratio = Pair {
        front: (corner_dtheta[0].abs() + corner_dtheta[1].abs()) / 2.0,
        rear: (corner_dtheta[2].abs() + corner_dtheta[3].abs()) / 2.0,
    };

    let eps = 1e-4;
    let mut corner_d2 = [0.0; 4];
    let mut tmp_sol = CornerSolution::empty();
    for i in 0..4 {
        let solution = &design_level[i];
        if !solution.ok || !solution.d_theta_dy.is_some_and(|value| value.is_finite()) {
            continue;
        }
        crate::suspension::solve_corner_into(
            &nominal_suspension.corners[i],
            Vec3::new(0.0, design_heave + eps, 0.0),
            design_quat,
            design_nb,
            0.0,
            Some(solution.seed),
            true,
            0.0,
            &mut tmp_sol,
        );
        let hi_ok = tmp_sol.ok;
        let hi_dtheta = tmp_sol.d_theta_dy;
        crate::suspension::solve_corner_into(
            &nominal_suspension.corners[i],
            Vec3::new(0.0, design_heave - eps, 0.0),
            design_quat,
            design_nb,
            0.0,
            Some(solution.seed),
            true,
            0.0,
            &mut tmp_sol,
        );
        if hi_ok
            && tmp_sol.ok
            && hi_dtheta.is_some_and(|value| value.is_finite())
            && tmp_sol.d_theta_dy.is_some_and(|value| value.is_finite())
        {
            corner_d2[i] = (hi_dtheta.unwrap() - tmp_sol.d_theta_dy.unwrap()) / (2.0 * eps);
        }
    }

    let corner_mass = core::array::from_fn(|i| base_loads[i] / GRAVITY);
    let mut torsion_bar_rate = [0.0; 4];
    let mut torsion_bar_rate_deg = [0.0; 4];
    let mut spring_rates = [0.0; 4];
    let mut spring_rate_coil = [0.0; 4];
    let mut damper_rate_shaft = [0.0; 4];
    let mut damper_rate_wheel = [0.0; 4];
    let mut critical_damping = [0.0; 4];
    let mut spring_design = [SpringDesign::default(); 4];
    for i in 0..4 {
        let k_tb = if wheels[i].front {
            input.setup.torsion_rate_f
        } else {
            input.setup.torsion_rate_r
        };
        let c_shaft = if wheels[i].front {
            input.setup.damper_rate_f
        } else {
            input.setup.damper_rate_r
        };
        torsion_bar_rate[i] = scalar::js_max(1e-3, k_tb);
        torsion_bar_rate_deg[i] = torsion_bar_rate[i] * DEG;
        let dth = corner_dtheta[i];
        spring_rates[i] = scalar::js_max(
            1e-3,
            torsion_bar_rate[i] * dth * dth - base_loads[i] * (corner_d2[i] / dth),
        );
        let mr2 = corner_ratio[i] * corner_ratio[i];
        spring_rate_coil[i] = spring_rates[i] / mr2;
        damper_rate_shaft[i] = scalar::js_max(0.0, c_shaft);
        damper_rate_wheel[i] = damper_rate_shaft[i] * mr2;
        critical_damping[i] =
            2.0 * scalar::sqrt(spring_rates[i] * scalar::js_max(corner_mass[i], 1e-6));

        let solution = &design_level[i];
        let length0 = solution.coil_length;
        let ratio = if corner_ratio[i].abs() > 1e-3 {
            corner_ratio[i]
        } else {
            0.5
        };
        let ref_length = length0 + base_loads[i] / (spring_rate_coil[i] * ratio);
        let rocker_angle0 = solution.rocker_angle;
        let ref_angle = rocker_angle0 + base_loads[i] / (torsion_bar_rate[i] * dth);
        spring_design[i] = SpringDesign {
            length0,
            ref_length,
            motion_ratio: corner_ratio[i],
            d_ld_delta: -corner_ratio[i],
            rocker_angle0,
            d_theta_dy: dth,
            d2_theta_dy2: corner_d2[i],
            ref_angle,
            torsion_rate: torsion_bar_rate[i],
            torsion_rate_deg: torsion_bar_rate_deg[i],
            coil_rate: spring_rate_coil[i],
            coil_damping: damper_rate_shaft[i],
            design_corner_y: design_corner_y[i],
            bump_stop_gap: (if wheels[i].front {
                bump_stop_gap_f
            } else {
                bump_stop_gap_r
            }) / 1000.0,
        };
    }

    let mut damping_ratio = Pair {
        front: 0.5
            * (damper_rate_wheel[0] / scalar::js_max(critical_damping[0], 1e-9)
                + damper_rate_wheel[1] / scalar::js_max(critical_damping[1], 1e-9)),
        rear: 0.5
            * (damper_rate_wheel[2] / scalar::js_max(critical_damping[2], 1e-9)
                + damper_rate_wheel[3] / scalar::js_max(critical_damping[3], 1e-9)),
    };

    let arb_stiffness = Pair {
        front: scalar::js_max(0.0, input.setup.arb_rate_f),
        rear: scalar::js_max(0.0, input.setup.arb_rate_r),
    };
    let mut arb_rate = Pair {
        front: arb_stiffness.front * torsion_ratio.front * torsion_ratio.front,
        rear: arb_stiffness.rear * torsion_ratio.rear * torsion_ratio.rear,
    };
    let mut arb_roll_stiffness =
        arb_rate.front * dims.tf * dims.tf + arb_rate.rear * dims.tr * dims.tr;

    let (mut sum_k, mut sum_kx, mut sum_kz) = (0.0, 0.0, 0.0);
    let (mut sum_kxx, mut sum_kxz, mut sum_kzz) = (0.0, 0.0, 0.0);
    for (i, wheel) in wheels.iter().enumerate() {
        let ki = spring_rates[i];
        sum_k += ki;
        sum_kx += ki * wheel.x;
        sum_kz += ki * wheel.z;
        sum_kxx += ki * wheel.x * wheel.x;
        sum_kxz += ki * wheel.x * wheel.z;
        sum_kzz += ki * wheel.z * wheel.z;
    }

    let cg_body = Vec3::new(x_cg, h_cg, z_cg);
    let is_level = input.boundary.slope_deg.abs() < 1e-12 && input.boundary.bank_deg.abs() < 1e-12;
    let mut seeds = [None, None, None, None];
    let mut level_heave = design_heave;
    let mut level_pitch = design_pitch;
    let mut level_roll = 0.0;

    let wheel_radius = if dims.r.is_finite() && dims.r > 0.05 {
        dims.r
    } else {
        0.355
    };
    if has_rod_delta {
        let (lh, lp, lr, lev) = solve_equilibrium_newton(
            design_heave,
            design_pitch,
            0.0,
            &wheels,
            &suspension,
            &spring_design,
            arb_stiffness,
            cg_body,
            Vec3::zero(),
            total_weight,
            wheel_radius,
            false,
            &mut seeds,
            12,
        );
        level_heave = lh;
        level_pitch = lp;
        level_roll = lr;
        design_corner_y = lev.corner_y;

        let lev_quat = Quat::from_axis_angle(Vec3::new(0.0, 0.0, 1.0), lp)
            .multiply(Quat::from_axis_angle(Vec3::new(1.0, 0.0, 0.0), lr));
        let lev_pos = Vec3::new(0.0, lh, 0.0);
        let lev_nb = crate::suspension::body_normal(lev_quat);
        let mut shifted_level = [CornerSolution::empty(); 4];
        for (i, slot) in shifted_level.iter_mut().enumerate() {
            crate::suspension::solve_corner_into(
                &suspension.corners[i],
                lev_pos,
                lev_quat,
                lev_nb,
                0.0,
                seeds[i],
                true,
                0.0,
                slot,
            );
        }
        for i in 0..4 {
            let solution = &shifted_level[i];
            if let Some(mr) = solution
                .motion_ratio
                .filter(|value| value.is_finite() && value.abs() > 1e-3)
            {
                corner_ratio[i] = mr;
            }
            if let Some(dth) = solution
                .d_theta_dy
                .filter(|value| value.is_finite() && value.abs() > 1e-3)
            {
                corner_dtheta[i] = dth;
            }
            if solution.ok && solution.d_theta_dy.is_some_and(|value| value.is_finite()) {
                crate::suspension::solve_corner_into(
                    &suspension.corners[i],
                    Vec3::new(0.0, lh + eps, 0.0),
                    lev_quat,
                    lev_nb,
                    0.0,
                    Some(solution.seed),
                    true,
                    0.0,
                    &mut tmp_sol,
                );
                let hi_ok = tmp_sol.ok;
                let hi_dtheta = tmp_sol.d_theta_dy;
                crate::suspension::solve_corner_into(
                    &suspension.corners[i],
                    Vec3::new(0.0, lh - eps, 0.0),
                    lev_quat,
                    lev_nb,
                    0.0,
                    Some(solution.seed),
                    true,
                    0.0,
                    &mut tmp_sol,
                );
                if hi_ok
                    && tmp_sol.ok
                    && hi_dtheta.is_some_and(|value| value.is_finite())
                    && tmp_sol.d_theta_dy.is_some_and(|value| value.is_finite())
                {
                    corner_d2[i] = (hi_dtheta.unwrap() - tmp_sol.d_theta_dy.unwrap()) / (2.0 * eps);
                }
            }
            let dth = corner_dtheta[i];
            spring_rates[i] = scalar::js_max(
                1e-3,
                torsion_bar_rate[i] * dth * dth - base_loads[i] * (corner_d2[i] / dth),
            );
            let mr2 = corner_ratio[i] * corner_ratio[i];
            spring_rate_coil[i] = spring_rates[i] / mr2;
            damper_rate_wheel[i] = damper_rate_shaft[i] * mr2;
            critical_damping[i] =
                2.0 * scalar::sqrt(spring_rates[i] * scalar::js_max(corner_mass[i], 1e-6));
            let length0 = if solution.coil_length.is_finite() && solution.coil_length > 1e-6 {
                solution.coil_length
            } else {
                spring_design[i].length0
            };
            let ratio = if corner_ratio[i].abs() > 1e-3 {
                corner_ratio[i]
            } else {
                0.5
            };
            let ref_length = length0 + base_loads[i] / (spring_rate_coil[i] * ratio);
            spring_design[i].length0 = length0;
            spring_design[i].ref_length = ref_length;
            spring_design[i].motion_ratio = corner_ratio[i];
            spring_design[i].d_ld_delta = -corner_ratio[i];
            spring_design[i].d_theta_dy = dth;
            spring_design[i].d2_theta_dy2 = corner_d2[i];
            spring_design[i].coil_rate = spring_rate_coil[i];
            spring_design[i].design_corner_y = lev.corner_y[i];
            spring_design[i].rocker_angle0 = lev.rocker_angles[i];
        }
        motion_ratio = Pair {
            front: (corner_ratio[0].abs() + corner_ratio[1].abs()) / 2.0,
            rear: (corner_ratio[2].abs() + corner_ratio[3].abs()) / 2.0,
        };
        torsion_ratio = Pair {
            front: (corner_dtheta[0].abs() + corner_dtheta[1].abs()) / 2.0,
            rear: (corner_dtheta[2].abs() + corner_dtheta[3].abs()) / 2.0,
        };
        damping_ratio = Pair {
            front: 0.5
                * (damper_rate_wheel[0] / scalar::js_max(critical_damping[0], 1e-9)
                    + damper_rate_wheel[1] / scalar::js_max(critical_damping[1], 1e-9)),
            rear: 0.5
                * (damper_rate_wheel[2] / scalar::js_max(critical_damping[2], 1e-9)
                    + damper_rate_wheel[3] / scalar::js_max(critical_damping[3], 1e-9)),
        };
        arb_rate = Pair {
            front: scalar::js_max(0.0, input.setup.arb_rate_f)
                * torsion_ratio.front
                * torsion_ratio.front,
            rear: scalar::js_max(0.0, input.setup.arb_rate_r)
                * torsion_ratio.rear
                * torsion_ratio.rear,
        };
        arb_roll_stiffness =
            arb_rate.front * dims.tf * dims.tf + arb_rate.rear * dims.tr * dims.tr;
        sum_k = 0.0;
        sum_kx = 0.0;
        sum_kz = 0.0;
        sum_kxx = 0.0;
        sum_kxz = 0.0;
        sum_kzz = 0.0;
        for (i, wheel) in wheels.iter().enumerate() {
            let ki = spring_rates[i];
            sum_k += ki;
            sum_kx += ki * wheel.x;
            sum_kz += ki * wheel.z;
            sum_kxx += ki * wheel.x * wheel.x;
            sum_kxz += ki * wheel.x * wheel.z;
            sum_kzz += ki * wheel.z * wheel.z;
        }
    }

    let ride_height_f =
        DESIGN_RIDE_HEIGHT_F + 0.5 * (design_corner_y[0] + design_corner_y[1]) * 1000.0;
    let ride_height_r =
        DESIGN_RIDE_HEIGHT_R + 0.5 * (design_corner_y[2] + design_corner_y[3]) * 1000.0;

    let cg_design_y = h_cg + level_heave + x_cg * scalar::sin(level_pitch);
    let t = -cg_design_y / frame.gravity_local.y;
    let px = x_cg + t * frame.gravity_local.x;
    let pz = z_cg + t * frame.gravity_local.z;

    let mut sum_base = 0.0;
    let mut base_moment_x = 0.0;
    let mut base_moment_z = 0.0;
    for i in 0..4 {
        sum_base += base_loads[i];
        base_moment_x += base_loads[i] * wheels[i].x;
        base_moment_z += base_loads[i] * wheels[i].z;
    }
    let b = [
        sum_base - total_normal,
        base_moment_x - total_normal * px,
        base_moment_z - total_normal * pz,
    ];
    let a = Mat3::new([
        [sum_k, sum_kx, -sum_kz],
        [sum_kx, sum_kxx, -sum_kxz],
        [sum_kz, sum_kxz, -sum_kzz - arb_roll_stiffness],
    ]);
    let solved = a.solve_gaussian(b).unwrap_or([0.0, 0.0, 0.0]);
    let init_heave = level_heave + solved[0];
    let init_pitch = level_pitch + solved[1];
    let init_roll = if has_rod_delta {
        level_roll + solved[2]
    } else {
        solved[2]
    };

    let ext_tan = Vec3::new(
        mass * frame.gravity_local.x,
        0.0,
        mass * frame.gravity_local.z,
    );
    if !has_rod_delta {
        seeds = [None, None, None, None];
    }
    let max_iters = if has_rod_delta && !is_level { 16 } else { 14 };
    let (heave, pitch, roll, static_state) = solve_equilibrium_newton(
        init_heave,
        init_pitch,
        init_roll,
        &wheels,
        &suspension,
        &spring_design,
        arb_stiffness,
        cg_body,
        ext_tan,
        total_normal,
        wheel_radius,
        true,
        &mut seeds,
        max_iters,
    );

    let s_eq_f = 0.5 * (static_state.s_theta[0].abs() + static_state.s_theta[1].abs());
    let s_eq_r = 0.5 * (static_state.s_theta[2].abs() + static_state.s_theta[3].abs());
    arb_rate = Pair {
        front: arb_stiffness.front * s_eq_f * s_eq_f,
        rear: arb_stiffness.rear * s_eq_r * s_eq_r,
    };
    arb_roll_stiffness = arb_rate.front * dims.tf * dims.tf + arb_rate.rear * dims.tr * dims.tr;

    let t_eq = -static_state.cg_road.y / frame.gravity_local.y;
    let px = static_state.cg_road.x + t_eq * frame.gravity_local.x;
    let pz = static_state.cg_road.z + t_eq * frame.gravity_local.z;

    let corner_y = static_state.corner_y;
    let mut torsion_twist_deg = [0.0; 4];
    for i in 0..4 {
        torsion_twist_deg[i] =
            (static_state.rocker_angles[i] - spring_design[i].rocker_angle0) * RAD;
    }
    let arb_force = static_state.arb;
    let mut arb_moment = 0.0;
    for (i, &af) in arb_force.iter().enumerate() {
        arb_moment += af * static_state.contact[i].z;
    }
    let raw_loads = static_state.raw;
    let mut loads = [0.0; 4];
    let mut min_raw_load = raw_loads[0];
    let mut lifted_count = 0;
    for (i, value) in raw_loads.into_iter().enumerate() {
        loads[i] = scalar::js_max(0.0, value);
        min_raw_load = scalar::js_min(min_raw_load, value);
        if value < -1e-6 {
            lifted_count += 1;
        }
    }
    let sum_loads = (loads[0] + loads[1]) + (loads[2] + loads[3]);
    let mut max_load = loads[0];
    let mut min_load = loads[0];
    for &load in &loads {
        max_load = scalar::js_max(max_load, load);
        min_load = scalar::js_min(min_load, load);
    }
    let normal_moment_x = (loads[0] * static_state.contact[0].x
        + loads[1] * static_state.contact[1].x)
        + (loads[2] * static_state.contact[2].x + loads[3] * static_state.contact[3].x);
    let normal_moment_z = (loads[0] * static_state.contact[0].z
        + loads[1] * static_state.contact[1].z)
        + (loads[2] * static_state.contact[2].z + loads[3] * static_state.contact[3].z);
    let front_load = loads[0] + loads[1];
    let rear_load = loads[2] + loads[3];
    let left_load = loads[0] + loads[2];
    let right_load = loads[1] + loads[3];
    let force_error = (sum_loads - total_normal).abs();
    let moment_x_error = ((normal_moment_x - static_state.cg_road.x * sum_loads)
        - static_state.cg_road.y * ext_tan.x)
        .abs();
    let moment_z_error = ((normal_moment_z - static_state.cg_road.z * sum_loads)
        - static_state.cg_road.y * ext_tan.z)
        .abs();
    let friction_ok = frame.beta <= scalar::atan(surface_grip) + 1e-9;
    let level_loads = base_loads;
    let inertia = compute_body_inertia(input, &dims);
    let heave_stiffness = sum_k;
    let mut roll_stiffness_spring = 0.0;
    let mut pitch_stiffness = 0.0;
    for i in 0..4 {
        let dz = wheels[i].z - z_cg;
        let dx = wheels[i].x - x_cg;
        roll_stiffness_spring += spring_rates[i] * (dz * dz);
        pitch_stiffness += spring_rates[i] * (dx * dx);
    }
    let roll_stiffness = roll_stiffness_spring + arb_roll_stiffness;
    let front_roll_stiffness =
        0.5 * spring_rates[0] * dims.tf * dims.tf + arb_rate.front * dims.tf * dims.tf;
    let rear_roll_stiffness =
        0.5 * spring_rates[2] * dims.tr * dims.tr + arb_rate.rear * dims.tr * dims.tr;
    let front_roll_stiffness_pct = front_roll_stiffness
        / scalar::js_max(front_roll_stiffness + rear_roll_stiffness, 1e-9)
        * 100.0;
    let critical_heave = 2.0 * scalar::sqrt(scalar::js_max(heave_stiffness * mass, 1e-9));
    let frequencies = Frequencies {
        heave: scalar::sqrt(scalar::js_max(heave_stiffness / mass, 0.0)) / (2.0 * scalar::PI),
        roll: scalar::sqrt(scalar::js_max(roll_stiffness / inertia.ixx, 0.0)) / (2.0 * scalar::PI),
        pitch: scalar::sqrt(scalar::js_max(pitch_stiffness / inertia.izz, 0.0))
            / (2.0 * scalar::PI),
    };
    let heave_damping_ratio =
        damper_rate_wheel.iter().fold(0.0, |acc, value| acc + value) / critical_heave;
    let denom = if sum_loads > 1e-9 { sum_loads } else { 1.0 };
    let front_share = front_load / denom;
    let left_share = left_load / denom;
    let aero = aero_config(input, &dims, h_cg);
    let v300 = 300.0 / 3.6;
    let q300 =
        0.5 * (if aero.rho.is_finite() {
            aero.rho
        } else {
            1.225
        }) * v300
            * v300;
    let static_camber_deg = Pair {
        front: 0.5
            * (suspension.corners[0].static_camber_rad + suspension.corners[1].static_camber_rad)
            * RAD,
        rear: 0.5
            * (suspension.corners[2].static_camber_rad + suspension.corners[3].static_camber_rad)
            * RAD,
    };
    let static_toe_deg = Pair {
        front: 0.5
            * (suspension.corners[0].static_toe_rad + suspension.corners[1].static_toe_rad)
            * RAD,
        rear: 0.5
            * (suspension.corners[2].static_toe_rad + suspension.corners[3].static_toe_rad)
            * RAD,
    };
    let wheel_rate_n_per_mm = Pair {
        front: 0.5 * (spring_rates[0] + spring_rates[1]) / 1000.0,
        rear: 0.5 * (spring_rates[2] + spring_rates[3]) / 1000.0,
    };
    let static_features = StaticFeatures {
        front_weight_pct: input.setup.front_weight_pct,
        front_roll_stiffness_pct,
        aero_balance_pct: aero.aero_balance_pct,
        aero_level: aero.aero_level,
        aero_cl_a: aero.cl_a,
        aero_cd_a: aero.cd_a,
        downforce_at300_n: q300 * aero.cl_a,
        drag_at300_n: q300 * aero.cd_a,
        frequencies,
        heave_damping_ratio,
        damping_ratio,
        wheel_rate_n_per_mm,
        motion_ratio,
        ride_height_static_mm: Pair {
            front: ride_height_f,
            rear: ride_height_r,
        },
        bump_stop_gap_mm: Pair {
            front: bump_stop_gap_f,
            rear: bump_stop_gap_r,
        },
        static_camber_deg,
        static_toe_deg,
    };
    Some(StaticReference {
        input: input.clone(),
        dims,
        frame,
        mass,
        total_weight,
        total_normal,
        x_cg,
        z_cg,
        h_cg,
        px,
        pz,
        projection: Projection {
            x: px,
            z: pz,
            dx: px - x_cg,
            dz: pz - z_cg,
        },
        wheels,
        base_loads,
        level_loads,
        spring_rates,
        corner_mass,
        damping_ratio,
        critical_damping,
        damper_rate_wheel,
        damper_rate_shaft,
        spring_rate_coil,
        motion_ratio,
        torsion_ratio,
        torsion_bar_rate,
        torsion_bar_rate_deg,
        torsion_twist_deg,
        static_camber_deg,
        static_toe_deg,
        suspension,
        spring_design,
        final_seeds: core::array::from_fn(|i| seeds[i].unwrap_or(design_level[i].seed)),
        inertia,
        stiffness: Stiffness {
            heave: heave_stiffness,
            roll_spring: roll_stiffness_spring,
            roll: roll_stiffness,
            pitch: pitch_stiffness,
            roll_front: front_roll_stiffness,
            roll_rear: rear_roll_stiffness,
        },
        front_roll_stiffness_pct,
        ride_height_static_mm: Pair {
            front: ride_height_f,
            rear: ride_height_r,
        },
        bump_stop_gap_mm: Pair {
            front: bump_stop_gap_f,
            rear: bump_stop_gap_r,
        },
        design_pose: DesignPose {
            heave: level_heave,
            pitch: level_pitch,
            roll: level_roll,
        },
        design_corner_y,
        frequencies,
        heave_damping_ratio,
        arb_rate,
        arb_roll_stiffness,
        arb_moment,
        arb_force,
        arb_blade_angle_deg: Pair {
            front: scalar::acos(scalar::sqrt(scalar::clamp(
                arb_rate.front / ARB_MAX_RATE_FRONT,
                0.0,
                1.0,
            ))) * RAD,
            rear: scalar::acos(scalar::sqrt(scalar::clamp(
                arb_rate.rear / ARB_MAX_RATE_REAR,
                0.0,
                1.0,
            ))) * RAD,
        },
        heave,
        pitch,
        roll,
        reference_point: Vec3::new(0.0, heave, 0.0),
        pose_deg: Pair {
            front: pitch * RAD,
            rear: roll * RAD,
        },
        corner_y,
        travel_mm: core::array::from_fn(|i| -corner_y[i] * 1000.0),
        raw_loads,
        loads,
        lifted_count,
        min_raw_load,
        sum_loads,
        front_load,
        rear_load,
        left_load,
        right_load,
        max_load,
        min_load,
        front_share,
        rear_share: 1.0 - front_share,
        left_share,
        right_share: 1.0 - left_share,
        normal_moment_x,
        normal_moment_z,
        force_error,
        moment_x_error,
        moment_z_error,
        friction_ok,
        friction_demand: frame.friction_demand,
        friction_capacity: surface_grip,
        assembly_ok: true,
        equilibrium_ok: force_error < 0.05 && moment_x_error < 0.05 && moment_z_error < 0.05,
        contact_ok: lifted_count == 0 && min_load > 0.01,
        cg_body,
        aero,
        contact_points: core::array::from_fn(|i| {
            Vec3::new(static_state.contact[i].x, 0.0, static_state.contact[i].z)
        }),
        wheel_centers: static_state.wheel_centers,
        static_features,
    })
}

#[must_use]
pub fn compute_level_reference(input: &PhysicsInputV1) -> StaticReference {
    let mut level = input.clone();
    level.boundary.slope_deg = 0.0;
    level.boundary.bank_deg = 0.0;
    compute_static(&level)
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SelfTest {
    pub name: &'static str,
    pub ok: bool,
}
fn record(tests: &mut [SelfTest; 14], index: &mut usize, name: &'static str, ok: bool) {
    tests[*index] = SelfTest { name, ok };
    *index += 1;
}
fn bank_arb_roll_cases(input: &PhysicsInputV1) -> (StaticReference, StaticReference) {
    let mut no_arb_input = input.clone();
    no_arb_input.boundary.slope_deg = 0.0;
    no_arb_input.boundary.bank_deg = 7.0;
    no_arb_input.setup.arb_rate_f = 0.0;
    no_arb_input.setup.arb_rate_r = 0.0;
    let mut full_arb_input = no_arb_input.clone();
    full_arb_input.setup.arb_rate_f = 744.573_106_985_505_2;
    full_arb_input.setup.arb_rate_r = 944.406_610_133_424_5;
    (
        compute_static(&no_arb_input),
        compute_static(&full_arb_input),
    )
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
#[must_use]
pub fn run_self_tests(input: &PhysicsInputV1) -> [SelfTest; 14] {
    let mut tests = [SelfTest {
        name: "",
        ok: false,
    }; 14];
    let mut n = 0;
    let mut level_input = input.clone();
    level_input.boundary.slope_deg = 0.0;
    level_input.boundary.bank_deg = 0.0;
    let level = compute_static(&level_input);
    let mut slope_input = input.clone();
    slope_input.boundary.slope_deg = 7.0;
    slope_input.boundary.bank_deg = 0.0;
    let slope = compute_static(&slope_input);
    let mut bank_input = input.clone();
    bank_input.boundary.slope_deg = 0.0;
    bank_input.boundary.bank_deg = 7.0;
    let bank = compute_static(&bank_input);
    let level_sum = level.loads.iter().fold(0.0, |a, v| a + v);
    record(
        &mut tests,
        &mut n,
        "水平总法向力 = mg",
        (level_sum - level.total_weight).abs() < 0.05,
    );
    let front_ratio = level.front_load / level.total_weight * 100.0;
    record(
        &mut tests,
        &mut n,
        "水平前轴荷比 = 质心设定",
        (front_ratio - input.setup.front_weight_pct).abs() < 0.005,
    );
    let mut lateral_input = level_input.clone();
    lateral_input.setup.cg_lateral = 0.06;
    let lateral = compute_static(&lateral_input);
    let lateral_expected = lateral.total_weight * 0.06;
    record(
        &mut tests,
        &mut n,
        "水平横向载荷跟随质心",
        (lateral.normal_moment_z - lateral_expected).abs() < 0.05
            && lateral.right_load > lateral.left_load,
    );
    record(
        &mut tests,
        &mut n,
        "倾斜总法向力 = mg cosβ",
        (slope.sum_loads - slope.total_normal).abs() < 0.05,
    );
    record(
        &mut tests,
        &mut n,
        "倾斜力矩平衡",
        slope.moment_x_error < 0.05 && slope.moment_z_error < 0.05,
    );
    record(
        &mut tests,
        &mut n,
        "上坡时载荷后移",
        slope.rear_load - level.rear_load > 0.1,
    );
    record(
        &mut tests,
        &mut n,
        "右倾时载荷右移",
        bank.right_load - level.right_load > 0.1,
    );
    let mut doubled_input = level_input.clone();
    doubled_input.vehicle.dry_mass *= 2.0;
    doubled_input.setup.fuel_mass *= 2.0;
    let doubled = compute_static(&doubled_input);
    let mut mass_delta: Scalar = 0.0;
    for i in 0..4 {
        mass_delta = scalar::js_max(mass_delta, (doubled.loads[i] - level.loads[i] * 2.0).abs());
    }
    record(
        &mut tests,
        &mut n,
        "质量缩放保持载荷比例",
        mass_delta < 1e-6,
    );
    let mut full_arb_input = level_input.clone();
    full_arb_input.setup.arb_rate_f = 744.573_106_985_505_2;
    full_arb_input.setup.arb_rate_r = 944.406_610_133_424_5;
    let full_arb = compute_static(&full_arb_input);
    let mut arb_delta: Scalar = 0.0;
    for i in 0..4 {
        arb_delta = scalar::js_max(arb_delta, (full_arb.loads[i] - level.loads[i]).abs());
        arb_delta = scalar::js_max(arb_delta, full_arb.arb_force[i].abs());
    }
    record(&mut tests, &mut n, "水平路面防倾杆无预载", arb_delta < 1e-6);
    let (bank_no_arb, bank_full_arb) = bank_arb_roll_cases(input);
    let roll_drop = bank_no_arb.pose_deg.rear.abs() - bank_full_arb.pose_deg.rear.abs();
    record(
        &mut tests,
        &mut n,
        "防倾杆降低侧倾角",
        roll_drop > 1e-4 && bank_full_arb.moment_z_error < 0.05,
    );
    let mut front_input = bank_input.clone();
    front_input.setup.arb_rate_f = 744.573_106_985_505_2;
    front_input.setup.arb_rate_r = 0.0;
    let front_only = compute_static(&front_input);
    let mut rear_input = bank_input.clone();
    rear_input.setup.arb_rate_f = 0.0;
    rear_input.setup.arb_rate_r = 944.406_610_133_424_5;
    let rear_only = compute_static(&rear_input);
    let ff = front_only.loads[1] - front_only.loads[0];
    let fr = front_only.loads[3] - front_only.loads[2];
    let rf = rear_only.loads[1] - rear_only.loads[0];
    let rr = rear_only.loads[3] - rear_only.loads[2];
    let arb_moment_ok =
        (front_only.normal_moment_z - front_only.total_normal * front_only.pz).abs() < 0.05
            && (rear_only.normal_moment_z - rear_only.total_normal * rear_only.pz).abs() < 0.05;
    record(
        &mut tests,
        &mut n,
        "防倾杆前后分配侧倾载荷转移",
        ff > rf + 5.0 && fr < rr - 5.0 && arb_moment_ok,
    );
    let mut low_input = input.clone();
    low_input.boundary.slope_deg = 10.0;
    low_input.boundary.bank_deg = 10.0;
    low_input.boundary.surface_grip = 0.2;
    let low_mu = compute_static(&low_input);
    record(
        &mut tests,
        &mut n,
        "低附着工况触发附着警告",
        !low_mu.friction_ok && low_mu.friction_demand > 0.2,
    );
    let mut lift_input = input.clone();
    lift_input.boundary.slope_deg = 35.0;
    lift_input.boundary.bank_deg = 35.0;
    lift_input.setup.cg_height = 0.9;
    lift_input.setup.cg_lateral = 0.3;
    let lift = compute_static(&lift_input);
    record(
        &mut tests,
        &mut n,
        "超包线输入触发负载荷保护",
        lift.lifted_count > 0
            && lift.raw_loads.iter().any(|v| *v < 0.0)
            && lift.loads.iter().all(|v| *v >= 0.0)
            && !lift.contact_ok,
    );
    record(
        &mut tests,
        &mut n,
        "常规工况四轮保持接地",
        level.contact_ok && slope.contact_ok && bank.contact_ok,
    );
    tests
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::suspension::solve_corner;

    #[test]
    fn default_static_reference_matches_v08_baseline() {
        let input = PhysicsInputV1::default();
        let model = compute_static(&input);
        assert!(
            (model.loads[0] - 1780.3482730892263).abs() < 1e-9,
            "{:?}",
            model.loads
        );
        assert!(
            (model.loads[2] - 2132.5050769107097).abs() < 1e-9,
            "{:?}",
            model.loads
        );
        assert!((model.loads[0] - model.loads[1]).abs() < 1e-9);
        assert!((model.loads[2] - model.loads[3]).abs() < 1e-9);
        assert!((model.loads.iter().sum::<Scalar>() - model.total_weight).abs() < 1e-9);
        assert!((model.spring_rates[0] - 140000.0).abs() < 1e-3);
        assert!((model.spring_rates[2] - 160000.0).abs() < 1e-3);
        assert!((model.damping_ratio.front - 0.35).abs() < 1e-6);
        assert!((model.damping_ratio.rear - 0.38).abs() < 1e-6);
        assert!((model.spring_design[0].motion_ratio - 1.2095478722183146).abs() < 1e-12);
        assert!((model.spring_design[0].d_theta_dy - 9.696061088773147).abs() < 1e-12);
        assert!(model.force_error < 1e-9);
        assert!(model.moment_x_error < 1e-9);
        assert!(model.moment_z_error < 1e-9);
        assert!(run_self_tests(&input).iter().all(|test| test.ok));
    }

    #[test]
    fn turnbuckle_and_cartridge_cg_shift_act_physically() {
        let base = compute_static(&PhysicsInputV1::default());
        let mut lifted = PhysicsInputV1::default();
        lifted.setup.rod_length_delta_mm_f = 2.0;
        let m_lifted = compute_static(&lifted);
        assert!(
            m_lifted.ride_height_static_mm.front > base.ride_height_static_mm.front + 10.0,
            "front pushrod +2mm must lift static ride height: {} vs {}",
            m_lifted.ride_height_static_mm.front,
            base.ride_height_static_mm.front
        );

        let mut high_box = PhysicsInputV1::default();
        high_box.vehicle.front_suspension.cartridge.box_y += 0.1;
        let m_high = compute_static(&high_box);
        assert!(m_high.h_cg > base.h_cg + 5e-4);
    }

    #[test]
    fn design_intermediates_match_default_spec() {
        let input = PhysicsInputV1::default();
        let (suspension, _) =
            suspension_build_from_spec(&input.vehicle, &input.setup).expect("default spec");
        let base = solve_corner(
            &suspension.corners[0],
            Vec3::zero(),
            Quat::identity(),
            0.0,
            None,
            true,
            0.0,
        );
        assert!((base.motion_ratio.expect("ratio") - 1.2095478722183146).abs() < 1e-12);
        assert!((base.d_theta_dy.expect("dThetaDy") - 9.696061088773147).abs() < 1e-12);
        assert!((base.rocker_angle - 0.0006933594737934534).abs() < 1e-12);
    }

    #[test]
    fn arb_self_test_uses_bank_seven_and_rejects_the_old_false_positive() {
        let (without_arb, with_arb) = bank_arb_roll_cases(&PhysicsInputV1::default());
        let roll_drop = without_arb.pose_deg.rear.abs() - with_arb.pose_deg.rear.abs();
        assert!(
            (roll_drop - 0.005261106451788759).abs() < 1e-4,
            "drop={roll_drop}"
        );
        assert!(without_arb.arb_moment.abs() < 1e-9);
        assert!(with_arb.arb_moment.abs() > 1.0);
    }

    #[test]
    fn curvature_clamp_and_fallback_are_explicit() {
        let clamped = effective_torsion_rate(100000.0, 100000.0, 10.0, -8.0);
        assert!((clamped - 250.0).abs() < 1e-12);
        let ordinary = effective_torsion_rate(
            140000.0,
            1780.3482742500003,
            9.696061088773147,
            -18.023593380744884,
        );
        assert!((ordinary - 1453.9448099993863).abs() < 1e-8);
    }

    #[test]
    fn unassembled_spec_returns_none_and_never_falls_back_to_legacy_geometry() {
        let mut bad = PhysicsInputV1::default();
        bad.vehicle.front_suspension.lower_front_len = 0.05;
        assert!(build_base_suspension(&bad).is_none());
        assert!(try_compute_static(&bad).is_none());
        let sr = compute_static(&bad);
        assert!(!sr.assembly_ok);
        assert!(!sr.equilibrium_ok);
        assert!(!sr.contact_ok);
        assert!(!sr.force_error.is_finite());

        let base = PhysicsInputV1::default();
        let (built_susp, derived) =
            suspension_build_from_spec(&base.vehicle, &base.setup).expect("default spec");
        let built_sr = compute_static_with_suspension(&base, Some(built_susp));
        assert!((built_sr.static_camber_deg.front - derived.front_pose.static_camber_deg).abs() < 1e-12);
        assert!((built_sr.static_camber_deg.rear - derived.rear_pose.static_camber_deg).abs() < 1e-12);
        assert!((built_sr.static_camber_deg.front - (-1.15)).abs() < 0.01);
        assert!((built_sr.static_camber_deg.rear - (-0.80)).abs() < 0.01);
    }

    #[test]
    fn box_x_shifts_cg_and_rod_delta_preserves_roll_and_recomputes_features() {
        let base_in = PhysicsInputV1::default();
        let base = compute_static(&base_in);

        let mut shifted_box = base_in.clone();
        shifted_box.vehicle.front_suspension.cartridge.box_x += 0.02;
        let m_box = compute_static(&shifted_box);
        assert!(m_box.assembly_ok);
        let expected_dx = (crate::config::INBOARD_CARTRIDGE_MASS_KG / base_in.total_mass()) * 0.02;
        assert!((m_box.dims.x_cg - (base.dims.x_cg + expected_dx)).abs() < 1e-12);

        let mut delta_lat = base_in.clone();
        delta_lat.setup.rod_length_delta_mm_f = 4.0;
        delta_lat.setup.cg_lateral = 0.05;
        let m_delta = compute_static(&delta_lat);
        assert!(m_delta.assembly_ok && m_delta.equilibrium_ok);
        assert!(m_delta.design_pose.roll.abs() > 1e-5);
        assert!((m_delta.spring_design[0].length0 - base.spring_design[0].length0).abs() > 1e-5);
        assert!((m_delta.spring_rates[0] - base.spring_rates[0]).abs() > 1.0);
    }
}
