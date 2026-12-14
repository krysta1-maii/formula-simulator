use fs01_math::{scalar, Quat, Vec3};
use fs01_physics::{
    config::{
        AxleMechanismSpecV1, PhysicsInputV1, TireCompound, VehicleSpecV1, DEG, GRAVITY, RAD,
    },
    curve::{
        CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1, DriverInputChannelV1, ExcitationDomain,
        ExcitationFunctionsV1, PiecewiseCurveV1, RoadHeightChannelV1, WheelDispatchMode,
    },
    driver::{DriverRegulator, DriverRegulatorMode, DriverRegulatorParams},
    dynamics::{
        euler_from_quat, quat_from_euler, rotate_inverse, Evaluation, Sim, StepOverride, SIM_DT,
    },
    feasibility::evaluate_feasibility_only,
    static_solver::compute_static,
    suspension::{
        derive_axle_assembly_pose, solve_corner, suspension_build_from_spec, wheel_steer,
    },
    tire::{self, compound_spec, TireStatus, TIRE_MIN_LOAD_RATIO, TIRE_N_REF, TIRE_WIDTH_REF},
    trim::{compute_trim, TrimInput},
};
use serde::Serialize;

const L2_TARGET_K_GAMMA_LOSS: f64 = 1.0;
const L2_TARGET_K_CY: f64 = 0.16;
const L2_TARGET_K_GAMMA: f64 = 0.10;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct L2CheckResult {
    pub id: String,
    pub category: String,
    pub passed: bool,
    pub metric: f64,
    pub expected: String,
    pub tolerance: f64,
    pub detail: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct L2Summary {
    pub total_checks: usize,
    pub passed_checks: usize,
    pub failed_checks: usize,
    pub asymptotic_passed: usize,
    pub asymptotic_total: usize,
    pub causal_passed: usize,
    pub causal_total: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct L2ConsistencyReport {
    pub command: &'static str,
    pub status: &'static str,
    pub summary: L2Summary,
    pub asymptotic: Vec<L2CheckResult>,
    pub causal: Vec<L2CheckResult>,
}

fn vec3_dist(a: Vec3, b: Vec3) -> f64 {
    let dx = a.x - b.x;
    let dy = a.y - b.y;
    let dz = a.z - b.z;
    (dx * dx + dy * dy + dz * dz).sqrt()
}

fn arr3_to_vec3(v: [f64; 3]) -> Vec3 {
    Vec3::new(v[0], v[1], v[2])
}

fn make_check(
    id: &str,
    category: &str,
    passed: bool,
    metric: f64,
    expected: impl Into<String>,
    tolerance: f64,
    detail: impl Into<String>,
) -> L2CheckResult {
    L2CheckResult {
        id: id.to_owned(),
        category: category.to_owned(),
        passed: passed && metric.is_finite(),
        metric: if metric.is_finite() { metric } else { f64::MAX },
        expected: expected.into(),
        tolerance,
        detail: detail.into(),
    }
}

fn max_err(a: f64, b: f64) -> f64 {
    if !a.is_finite() || !b.is_finite() {
        f64::INFINITY
    } else if a >= b {
        a
    } else {
        b
    }
}

fn max_finite(a: f64, b: f64) -> f64 {
    if !a.is_finite() || !b.is_finite() {
        f64::NAN
    } else if a >= b {
        a
    } else {
        b
    }
}

fn min_finite(a: f64, b: f64) -> f64 {
    if !a.is_finite() || !b.is_finite() {
        f64::NAN
    } else if a <= b {
        a
    } else {
        b
    }
}

fn rel_err(actual: f64, expected: f64) -> f64 {
    if !actual.is_finite() || !expected.is_finite() {
        return f64::INFINITY;
    }
    (actual - expected).abs() / expected.abs().max(1e-12)
}

fn retarget_axle_inner_pivots(
    axle: &AxleMechanismSpecV1,
    wheel_radius: f64,
    lf_delta: [f64; 3],
    lr_delta: [f64; 3],
    uf_delta: [f64; 3],
    ur_delta: [f64; 3],
    tie_delta: [f64; 3],
) -> Option<AxleMechanismSpecV1> {
    let pose = derive_axle_assembly_pose(axle, wheel_radius, 0.0, 0.0)?;
    let mut next = *axle;
    for k in 0..3 {
        next.lower_front_inner[k] += lf_delta[k];
        next.lower_rear_inner[k] += lr_delta[k];
        next.upper_front_inner[k] += uf_delta[k];
        next.upper_rear_inner[k] += ur_delta[k];
        next.tie_rod_inner[k] += tie_delta[k];
    }
    next.lower_front_len = vec3_dist(
        pose.lower_ball_joint_chassis,
        arr3_to_vec3(next.lower_front_inner),
    );
    next.lower_rear_len = vec3_dist(
        pose.lower_ball_joint_chassis,
        arr3_to_vec3(next.lower_rear_inner),
    );
    next.upper_front_len = vec3_dist(
        pose.upper_ball_joint_chassis,
        arr3_to_vec3(next.upper_front_inner),
    );
    next.upper_rear_len = vec3_dist(
        pose.upper_ball_joint_chassis,
        arr3_to_vec3(next.upper_rear_inner),
    );
    next.tie_rod_len = vec3_dist(
        pose.tie_rod_ball_joint_chassis,
        arr3_to_vec3(next.tie_rod_inner),
    );
    Some(next)
}

fn retarget_axle_upper_ball_joint(
    axle: &AxleMechanismSpecV1,
    wheel_radius: f64,
    ubj_local_delta: [f64; 3],
) -> Option<AxleMechanismSpecV1> {
    let pose = derive_axle_assembly_pose(axle, wheel_radius, 0.0, 0.0)?;
    let mut next = *axle;
    for (dst, &delta) in next.upper_ball_joint.iter_mut().zip(&ubj_local_delta) {
        *dst += delta;
    }
    let bu_new = arr3_to_vec3(next.upper_ball_joint)
        .apply_quat(pose.upright_quat)
        .add(pose.hub_center);
    next.upper_front_len = vec3_dist(bu_new, arr3_to_vec3(next.upper_front_inner));
    next.upper_rear_len = vec3_dist(bu_new, arr3_to_vec3(next.upper_rear_inner));
    Some(next)
}

fn retarget_axle_tie_rod_outer(
    axle: &AxleMechanismSpecV1,
    wheel_radius: f64,
    tbj_local_delta: [f64; 3],
    tie_inner_delta: [f64; 3],
) -> Option<AxleMechanismSpecV1> {
    let pose = derive_axle_assembly_pose(axle, wheel_radius, 0.0, 0.0)?;
    let mut next = *axle;
    for k in 0..3 {
        next.tie_rod_ball_joint[k] += tbj_local_delta[k];
        next.tie_rod_inner[k] += tie_inner_delta[k];
    }
    let bt_new = arr3_to_vec3(next.tie_rod_ball_joint)
        .apply_quat(pose.upright_quat)
        .add(pose.hub_center);
    next.tie_rod_len = vec3_dist(bt_new, arr3_to_vec3(next.tie_rod_inner));
    Some(next)
}

fn match_wheel_rates(
    input: &mut PhysicsInputV1,
    target_k_f: f64,
    target_k_r: f64,
    target_arb_f: f64,
    target_arb_r: f64,
) {
    for _ in 0..3 {
        let stat = compute_static(input);
        if !stat.assembly_ok {
            break;
        }
        if stat.spring_rates[0] > 1.0 && target_k_f > 1.0 {
            input.setup.torsion_rate_f *= target_k_f / stat.spring_rates[0];
        }
        if stat.spring_rates[2] > 1.0 && target_k_r > 1.0 {
            input.setup.torsion_rate_r *= target_k_r / stat.spring_rates[2];
        }
        if stat.arb_rate.front > 1.0 && target_arb_f > 1.0 {
            input.setup.arb_rate_f *= target_arb_f / stat.arb_rate.front;
        }
        if stat.arb_rate.rear > 1.0 && target_arb_r > 1.0 {
            input.setup.arb_rate_r *= target_arb_r / stat.arb_rate.rear;
        }
    }
}

fn estimate_kinematic_slopes_l2(
    vehicle: &VehicleSpecV1,
    setup: &fs01_physics::config::SetupV1,
    corner_idx: usize,
) -> Option<(f64, f64, f64, f64)> {
    let (geom, _) = suspension_build_from_spec(vehicle, setup)?;
    let corner = &geom.corners[corner_idx];
    let axle = if corner_idx < 2 {
        &vehicle.front_suspension
    } else {
        &vehicle.rear_suspension
    };
    let shim = if corner_idx < 2 {
        setup.camber_shim_deg_f
    } else {
        setup.camber_shim_deg_r
    };
    let sol = solve_corner(corner, Vec3::zero(), Quat::identity(), 0.0, None, true, 0.0);
    if !sol.ok {
        return None;
    }
    let sl = crate::oracle_l1::compute_kinematic_slopes_analytic(
        axle,
        corner,
        &sol,
        Quat::identity(),
        0.0,
        shim,
    )?;
    let cp_kx = sl.k_x + vehicle.wheel_radius * sl.k_phi;
    Some((sl.k_x, sl.k_z, cp_kx, sl.k_phi))
}

fn wheel_sin_gamma_road(q_body: Quat, q_wheel: Quat) -> f64 {
    let q_total = q_body.multiply(q_wheel);
    let axis_road = Vec3::new(0.0, 0.0, 1.0).apply_quat(q_total);
    -axis_road.y
}

pub fn extract_modal_omega_zeta(samples: &[(f64, f64)]) -> Option<(f64, f64)> {
    if samples.len() < 20 || samples.iter().any(|&(t, y)| !t.is_finite() || !y.is_finite()) {
        return None;
    }
    let mut zero_crossings: Vec<(usize, f64)> = Vec::new();
    for i in 0..samples.len() - 1 {
        let (t0, y0) = samples[i];
        let (t1, y1) = samples[i + 1];
        if (y0 <= 0.0 && y1 > 0.0) || (y0 >= 0.0 && y1 < 0.0) {
            let denom = y1 - y0;
            if denom.abs() > 1e-18 {
                let frac = -y0 / denom;
                zero_crossings.push((i, t0 + frac * (t1 - t0)));
            }
        }
    }
    if zero_crossings.len() < 4 {
        return None;
    }
    let mut peaks: Vec<(f64, f64)> = Vec::new();
    for w in 0..zero_crossings.len() - 1 {
        let i_start = zero_crossings[w].0 + 1;
        let i_end = zero_crossings[w + 1].0.min(samples.len() - 2);
        if i_start >= i_end {
            continue;
        }
        let mut best_idx = i_start;
        let mut best_abs = samples[i_start].1.abs();
        for (idx, &(_, y)) in samples.iter().enumerate().take(i_end + 1).skip(i_start + 1) {
            if y.abs() > best_abs {
                best_abs = y.abs();
                best_idx = idx;
            }
        }
        if best_idx == 0 || best_idx + 1 >= samples.len() {
            continue;
        }
        let (tm, ym) = samples[best_idx - 1];
        let (t0, y0) = samples[best_idx];
        let (tp, yp) = samples[best_idx + 1];
        let dt = t0 - tm;
        let denom = ym - 2.0 * y0 + yp;
        let (t_peak, y_peak) = if denom.abs() > 1e-18 && ((tp - t0) - dt).abs() < 1e-9 {
            let offset = 0.5 * (ym - yp) / denom;
            let clamped = offset.clamp(-0.5, 0.5);
            let y_fit = y0 - 0.25 * (ym - yp) * clamped;
            (t0 + clamped * dt, y_fit.abs())
        } else {
            (t0, y0.abs())
        };
        if y_peak > 1e-15 {
            peaks.push((t_peak, y_peak));
        }
    }
    if peaks.len() < 3 {
        return None;
    }
    let first_amp = peaks[0].1;
    let valid_peaks: Vec<(f64, f64)> = peaks
        .into_iter()
        .filter(|&(_, amp)| amp > first_amp * 0.015)
        .take(6)
        .collect();
    if valid_peaks.len() < 3 {
        return None;
    }
    let n_half = (valid_peaks.len().min(zero_crossings.len() - 1)).max(2);
    let mut half_period_sum = 0.0;
    for k in 0..n_half {
        half_period_sum += zero_crossings[k + 1].1 - zero_crossings[k].1;
    }
    let t_half = half_period_sum / (n_half as f64);
    if t_half <= 1e-9 {
        return None;
    }
    let omega_d = core::f64::consts::PI / t_half;

    let n = valid_peaks.len() as f64;
    let mut sum_t = 0.0;
    let mut sum_ln = 0.0;
    let mut sum_tt = 0.0;
    let mut sum_t_ln = 0.0;
    for &(t, amp) in &valid_peaks {
        let ln_a = amp.ln();
        sum_t += t;
        sum_ln += ln_a;
        sum_tt += t * t;
        sum_t_ln += t * ln_a;
    }
    let denom = n * sum_tt - sum_t * sum_t;
    if denom.abs() < 1e-18 {
        return None;
    }
    let slope = (n * sum_t_ln - sum_t * sum_ln) / denom;
    let sigma = -slope;
    if sigma < 0.0 {
        return None;
    }
    let omega_n = (omega_d * omega_d + sigma * sigma).sqrt();
    let zeta = sigma / omega_n;
    if !omega_n.is_finite() || !zeta.is_finite() {
        return None;
    }
    Some((omega_n, zeta))
}

pub fn m3_effective_cy(normal_n: f64, compound: TireCompound, tire_width: f64) -> f64 {
    if !normal_n.is_finite() || !tire_width.is_finite() {
        return f64::NAN;
    }
    let spec = compound_spec(compound);
    let width_ratio = (tire_width / TIRE_WIDTH_REF).clamp(0.70, 1.65);
    let n_ref = TIRE_N_REF * width_ratio;
    let n_ratio = normal_n.max(TIRE_MIN_LOAD_RATIO * n_ref) / n_ref;
    spec.cy * n_ratio.powf(-L2_TARGET_K_CY).clamp(0.65, 1.35)
}

pub fn m3_effective_mu_with_camber(
    normal_n: f64,
    surface_grip: f64,
    compound: TireCompound,
    tire_width: f64,
    sin_gamma: f64,
) -> f64 {
    if !normal_n.is_finite()
        || !surface_grip.is_finite()
        || !tire_width.is_finite()
        || !sin_gamma.is_finite()
    {
        return f64::NAN;
    }
    let mu0 = tire::effective_mu(normal_n, surface_grip, compound, tire_width);
    let eta = (1.0 - L2_TARGET_K_GAMMA_LOSS * sin_gamma * sin_gamma).max(0.0);
    mu0 * eta
}

#[derive(Clone, Copy, Debug)]
pub struct LinearBicycleParams {
    pub wheelbase: f64,
    pub a_front: f64,
    pub b_rear: f64,
    pub mass: f64,
    pub speed_ms: f64,
    pub lat_g: f64,
    pub c_alpha_front: f64,
    pub c_alpha_rear: f64,
    pub camber_thrust_front_n: f64,
    pub camber_thrust_rear_n: f64,
}

pub fn linear_bicycle_closed_form(p: &LinearBicycleParams) -> (f64, f64) {
    let ay = p.lat_g * GRAVITY;
    let w_front = p.mass * GRAVITY * (p.b_rear / p.wheelbase);
    let w_rear = p.mass * GRAVITY * (p.a_front / p.wheelbase);
    let k_us_rad_per_g = (w_front / p.c_alpha_front)
        - (w_rear / p.c_alpha_rear)
        - (p.camber_thrust_front_n / p.lat_g) / p.c_alpha_front
        + (p.camber_thrust_rear_n / p.lat_g) / p.c_alpha_rear;
    let sigma_y_rear = (w_rear * p.lat_g - p.camber_thrust_rear_n) / p.c_alpha_rear;
    let beta_rad = (p.b_rear * ay) / (p.speed_ms * p.speed_ms) - sigma_y_rear;
    (k_us_rad_per_g, beta_rad)
}

fn check_static_equilibrium(
    id: &str,
    slope_deg: f64,
    bank_deg: f64,
    settle_s: f64,
) -> L2CheckResult {
    let mut input = PhysicsInputV1::default();
    input.boundary.slope_deg = slope_deg;
    input.boundary.bank_deg = bank_deg;
    let stat = compute_static(&input);
    let mut sim = Sim::new(input);
    sim.run_for(settle_s, SIM_DT);
    let mut eval = Evaluation::default();
    sim.capture_committed_into(&mut eval);

    let mut max_load_diff = 0.0_f64;
    for i in 0..4 {
        max_load_diff = max_err(max_load_diff, (eval.corners[i].force - stat.loads[i]).abs());
    }
    let pitch_diff_deg = ((eval.euler.y - stat.pitch) * RAD).abs();
    let roll_diff_deg = ((eval.euler.z - stat.roll) * RAD).abs();
    let max_att_diff_deg = max_err(pitch_diff_deg, roll_diff_deg);
    let passed = stat.assembly_ok
        && sim.flags.finite
        && max_load_diff < 0.5
        && max_att_diff_deg < 0.01;
    let metric = max_err(max_load_diff / 0.5, max_att_diff_deg / 0.01);
    make_check(
        id,
        "asymptotic",
        passed,
        metric,
        "max_load_diff < 0.5 N && max_attitude_diff < 0.01 deg (normalized ratio < 1.0)",
        1.0,
        format!(
            "slope={slope_deg}deg bank={bank_deg}deg max_load_diff={max_load_diff:.4}N pitch_diff={pitch_diff_deg:.5}deg roll_diff={roll_diff_deg:.5}deg"
        ),
    )
}

fn check_free_vibration_modes() -> [L2CheckResult; 3] {
    let mut base = PhysicsInputV1::default();
    base.setup.damper_rate_f *= 0.5;
    base.setup.damper_rate_r *= 0.5;
    let stat = compute_static(&base);
    let dt = 0.0005;
    let steps = 3000_usize;

    let mut c_roll = 0.0;
    let mut c_pitch = 0.0;
    for i in 0..4 {
        let dz = stat.wheels[i].z - stat.z_cg;
        let dx = stat.wheels[i].x - stat.x_cg;
        c_roll += stat.damper_rate_wheel[i] * dz * dz;
        c_pitch += stat.damper_rate_wheel[i] * dx * dx;
    }
    let expected_omega_heave = 2.0 * core::f64::consts::PI * stat.frequencies.heave;
    let expected_zeta_heave = stat.heave_damping_ratio;
    let expected_omega_roll = 2.0 * core::f64::consts::PI * stat.frequencies.roll;
    let roll_prod = stat.stiffness.roll * stat.inertia.ixx;
    let expected_zeta_roll = if roll_prod.is_finite() {
        c_roll / (2.0 * roll_prod.max(1e-9).sqrt())
    } else {
        f64::NAN
    };
    let expected_omega_pitch = 2.0 * core::f64::consts::PI * stat.frequencies.pitch;
    let pitch_prod = stat.stiffness.pitch * stat.inertia.izz;
    let expected_zeta_pitch = if pitch_prod.is_finite() {
        c_pitch / (2.0 * pitch_prod.max(1e-9).sqrt())
    } else {
        f64::NAN
    };

    let run_mode = |mode: usize| -> Option<(f64, f64)> {
        let mut sim = Sim::new(base.clone());
        sim.run_for(0.2, SIM_DT);
        let y0 = sim.state.position.y;
        let e0 = euler_from_quat(sim.state.quaternion);
        match mode {
            0 => sim.state.velocity.y = 0.025,
            1 => sim.state.omega_body.x = 0.03,
            _ => sim.state.omega_body.z = 0.02,
        }
        let mut eval = Evaluation::default();
        let mut samples = Vec::with_capacity(steps);
        let t_start = sim.time;
        for _ in 0..steps {
            let val = match mode {
                0 => sim.state.position.y - y0,
                1 => euler_from_quat(sim.state.quaternion).z - e0.z,
                _ => euler_from_quat(sim.state.quaternion).y - e0.y,
            };
            if !sim.flags.finite || !val.is_finite() {
                return None;
            }
            samples.push((sim.time - t_start, val));
            sim.step_into(dt, &mut eval);
        }
        if !sim.flags.finite {
            return None;
        }
        extract_modal_omega_zeta(&samples)
    };

    let build_res = |id: &str, measured: Option<(f64, f64)>, exp_w: f64, exp_z: f64| {
        if let Some((w, z)) = measured {
            let ew = rel_err(w, exp_w);
            let ez = rel_err(z, exp_z);
            let max_e = max_err(ew, ez);
            make_check(
                id,
                "asymptotic",
                max_e < 0.025,
                max_e,
                "omega_n and zeta relative error < 2.5%",
                0.025,
                format!(
                    "omega_n={w:.4} vs {exp_w:.4} (rel={:.3}%), zeta={z:.5} vs {exp_z:.5} (rel={:.3}%)",
                    ew * 100.0,
                    ez * 100.0
                ),
            )
        } else {
            make_check(
                id,
                "asymptotic",
                false,
                f64::MAX,
                "omega_n and zeta relative error < 2.5%",
                0.025,
                "modal zero-crossing / envelope extraction failed",
            )
        }
    };

    [
        build_res(
            "free_vibration_heave_modal",
            run_mode(0),
            expected_omega_heave,
            expected_zeta_heave,
        ),
        build_res(
            "free_vibration_roll_modal",
            run_mode(1),
            expected_omega_roll,
            expected_zeta_roll,
        ),
        build_res(
            "free_vibration_pitch_modal",
            run_mode(2),
            expected_omega_pitch,
            expected_zeta_pitch,
        ),
    ]
}

fn check_bicycle_asymptotic() -> L2CheckResult {
    let mut input = PhysicsInputV1::default();
    input.setup.aero_level = 0.0;
    input.setup.front_weight_pct = 55.0;
    input.vehicle.tire_width_f = 0.22;
    input.vehicle.tire_width_r = 0.44;
    input.boundary.speed_kph = 162.0;
    input.boundary.target_lat_g = 0.05;

    let mut cruise_input = input.clone();
    cruise_input.boundary.target_lat_g = 0.0;
    cruise_input.boundary.speed_hold = true;
    let stat = compute_static(&cruise_input);
    let trim = compute_trim(&TrimInput::new(&input));
    if !trim.feasible || !stat.assembly_ok {
        return make_check(
            "bicycle_asymptotic_understeer_and_sideslip",
            "asymptotic",
            false,
            f64::MAX,
            "K_US and beta relative error < 3.0%",
            0.03,
            "trim infeasible at 0.05 G",
        );
    }

    let mut cruise_sim = Sim::new(cruise_input);
    let mut cruise_eval = Evaluation::default();
    cruise_sim.capture_committed_into(&mut cruise_eval);

    let mut corner_sim = Sim::new(input.clone());
    let mut corner_eval = Evaluation::default();
    corner_sim.capture_committed_into(&mut corner_eval);

    let widths = [
        input.vehicle.tire_width_f,
        input.vehicle.tire_width_f,
        input.vehicle.tire_width_r,
        input.vehicle.tire_width_r,
    ];
    let q0 = cruise_sim.state.quaternion;
    let q1 = corner_sim.state.quaternion;
    let mut c_alpha = [0.0; 4];
    let mut f_camber = [0.0; 4];
    for i in 0..4 {
        let n0 = cruise_eval.corners[i].force;
        let n1 = corner_eval.corners[i].force;
        let (Some(s0), Some(s1)) = (
            cruise_eval.corners[i].solved.filter(|s| s.ok),
            corner_eval.corners[i].solved.filter(|s| s.ok),
        ) else {
            return make_check(
                "bicycle_asymptotic_understeer_and_sideslip",
                "asymptotic",
                false,
                f64::INFINITY,
                "K_US and beta relative error < 3.0%",
                0.03,
                format!("corner {i} solve failed"),
            );
        };
        let sg0 = wheel_sin_gamma_road(q0, s0.wheel_quat);
        let sg1 = wheel_sin_gamma_road(q1, s1.wheel_quat);
        let cy0 = m3_effective_cy(n0, input.setup.tire_compound, widths[i]);
        let mu0 = m3_effective_mu_with_camber(
            n0,
            input.boundary.surface_grip,
            input.setup.tire_compound,
            widths[i],
            sg0,
        );
        let cy1 = m3_effective_cy(n1, input.setup.tire_compound, widths[i]);
        let mu1 = m3_effective_mu_with_camber(
            n1,
            input.boundary.surface_grip,
            input.setup.tire_compound,
            widths[i],
            sg1,
        );
        let s0 = cy0 * L2_TARGET_K_GAMMA * sg0;
        let th0 = scalar::tanh(s0);
        let sech2 = 1.0 - th0 * th0;
        c_alpha[i] = cy0 * mu0 * n0 * sech2;
        let fy_cam0 = mu0 * n0 * th0;
        let fy_cam1 = mu1 * n1 * scalar::tanh(cy1 * L2_TARGET_K_GAMMA * sg1);
        f_camber[i] = fy_cam1 - fy_cam0;
    }

    let l = stat.dims.l;
    let a = stat.dims.x_f - stat.x_cg;
    let b = stat.x_cg - stat.dims.x_r;
    let v = input.boundary.speed_kph / 3.6;
    let lat_g = input.boundary.target_lat_g;
    let ay = lat_g * GRAVITY;
    let (k_us_theory, beta_theory) = linear_bicycle_closed_form(&LinearBicycleParams {
        wheelbase: l,
        a_front: a,
        b_rear: b,
        mass: stat.mass,
        speed_ms: v,
        lat_g,
        c_alpha_front: c_alpha[0] + c_alpha[1],
        c_alpha_rear: c_alpha[2] + c_alpha[3],
        camber_thrust_front_n: f_camber[0] + f_camber[1],
        camber_thrust_rear_n: f_camber[2] + f_camber[3],
    });

    let delta_right_rad = -trim.u0.steer_deg * DEG;
    let k_us_actual = (delta_right_rad - (l * ay) / (v * v)) / lat_g;
    let beta_actual = trim.x0.beta_rad;

    let err_k = rel_err(k_us_actual, k_us_theory);
    let err_b = rel_err(beta_actual, beta_theory);
    let max_e = max_err(err_k, err_b);
    make_check(
        "bicycle_asymptotic_understeer_and_sideslip",
        "asymptotic",
        cruise_sim.flags.finite && corner_sim.flags.finite && max_e < 0.03,
        max_e,
        "K_US and beta relative error < 3.0% vs M3 tire tangent bicycle closed form",
        0.03,
        format!(
            "K_US={:.5} vs {:.5} rad/g (rel={:.2}%), beta={:.6} vs {:.6} rad (rel={:.2}%)",
            k_us_actual,
            k_us_theory,
            err_k * 100.0,
            beta_actual,
            beta_theory,
            err_b * 100.0
        ),
    )
}

fn check_trim_to_sim_initial_consistency() -> L2CheckResult {
    let mut input = PhysicsInputV1::default();
    input.setup.camber_shim_deg_f = -2.0;
    input.setup.camber_shim_deg_r = -1.2;
    input.boundary.speed_kph = 220.0;
    input.boundary.target_lat_g = 2.0;
    let mut sim = Sim::new(input);
    let Some(trim_res) = sim.trim_result.filter(|t| t.feasible) else {
        return make_check(
            "trim_to_sim_cambered_corner_drift",
            "asymptotic",
            false,
            f64::INFINITY,
            "0.5 s steady cambered corner drift < 1e-4",
            1e-4,
            "trim_result missing or infeasible",
        );
    };
    let v0 = scalar::js_hypot2(sim.state.velocity.x, sim.state.velocity.z);
    let h0 = sim.reference_point().y;
    let yaw_rate0 = trim_res.x0.yaw_rate;
    sim.run_for(0.5, SIM_DT);
    let v1 = scalar::js_hypot2(sim.state.velocity.x, sim.state.velocity.z);
    let h1 = sim.reference_point().y;
    let mut eval = Evaluation::default();
    sim.capture_committed_into(&mut eval);
    let dv_rel = if v0.is_finite() && v1.is_finite() {
        (v1 - v0).abs() / v0.max(1.0)
    } else {
        f64::INFINITY
    };
    let dh = if h0.is_finite() && h1.is_finite() {
        (h1 - h0).abs()
    } else {
        f64::INFINITY
    };
    let dr_rel = if yaw_rate0.is_finite() && eval.omega_road.y.is_finite() {
        (eval.omega_road.y - yaw_rate0).abs() / yaw_rate0.abs().max(1e-6)
    } else {
        f64::INFINITY
    };
    let metric = max_err(max_err(dv_rel, dh), dr_rel);
    make_check(
        "trim_to_sim_cambered_corner_drift",
        "asymptotic",
        sim.flags.finite && metric < 1e-4,
        metric,
        "0.5 s steady cambered corner drift < 1e-4",
        1e-4,
        format!("dv_rel={dv_rel:.3e} dh={dh:.3e}m dr_rel={dr_rel:.3e}"),
    )
}

fn vec3_bits_eq(a: Vec3, b: Vec3) -> bool {
    a.x.to_bits() == b.x.to_bits()
        && a.y.to_bits() == b.y.to_bits()
        && a.z.to_bits() == b.z.to_bits()
}

fn sim_states_bit_identical(a: &Sim, b: &Sim) -> bool {
    vec3_bits_eq(a.state.position, b.state.position)
        && vec3_bits_eq(a.state.velocity, b.state.velocity)
        && a.state.quaternion.w.to_bits() == b.state.quaternion.w.to_bits()
        && a.state.quaternion.x.to_bits() == b.state.quaternion.x.to_bits()
        && a.state.quaternion.y.to_bits() == b.state.quaternion.y.to_bits()
        && a.state.quaternion.z.to_bits() == b.state.quaternion.z.to_bits()
        && vec3_bits_eq(a.state.omega_body, b.state.omega_body)
        && (0..4).all(|i| {
            a.state.wheel_omega[i].to_bits() == b.state.wheel_omega[i].to_bits()
                && a.state.wheel_angle[i].to_bits() == b.state.wheel_angle[i].to_bits()
                && a.tire_state.kappa[i].to_bits() == b.tire_state.kappa[i].to_bits()
                && a.tire_state.sigma_y[i].to_bits() == b.tire_state.sigma_y[i].to_bits()
        })
        && a.rack_shift.to_bits() == b.rack_shift.to_bits()
        && a.steer_applied.to_bits() == b.steer_applied.to_bits()
}

fn check_markov_zero_excitation_dwell(
    id: &str,
    speed_kph: f64,
    target_lat_g: f64,
    slope_deg: f64,
) -> L2CheckResult {
    let mut input_none = PhysicsInputV1::default();
    input_none.boundary.speed_kph = speed_kph;
    input_none.boundary.target_lat_g = target_lat_g;
    input_none.boundary.slope_deg = slope_deg;
    input_none.boundary.bank_deg = 0.0;
    input_none.boundary.speed_hold = true;

    let trim = compute_trim(&TrimInput::new(&input_none));
    if !trim.feasible || trim.equilibrium.is_none() {
        return make_check(
            id,
            "asymptotic",
            false,
            f64::INFINITY,
            "1000-step 500 Hz zero-excitation max drift < 1e-12 and None === 0.0 bit-identical",
            1e-12,
            format!("trim infeasible at speed={speed_kph}kph lat_g={target_lat_g}G slope={slope_deg}deg"),
        );
    }

    let mut input_zero = input_none.clone();
    input_zero.excitation = Some(ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: 2.0,
        road: None,
        grip: None,
        aero: None,
        driver: Some(DriverInputChannelV1 {
            steer_deg: Some(PiecewiseCurveV1::linear(0.0, 0.0, 2.0, 0.0)),
            throttle: Some(PiecewiseCurveV1::linear(0.0, 0.0, 2.0, 0.0)),
            brake: Some(PiecewiseCurveV1::linear(0.0, 0.0, 2.0, 0.0)),
        }),
    });

    let mut sim_none = Sim::new(input_none);
    sim_none.apply_trim(&trim);
    let mut sim_zero = Sim::new(input_zero);
    sim_zero.apply_trim(&trim);

    let mut eval_none = Evaluation::default();
    let mut eval_zero = Evaluation::default();
    sim_none.capture_committed_into(&mut eval_none);
    sim_zero.capture_committed_into(&mut eval_zero);

    let y0 = sim_none.reference_point().y;
    let pos_y0 = sim_none.state.position.y;
    let euler0 = euler_from_quat(sim_none.state.quaternion);
    let v_head0 = rotate_inverse(quat_from_euler(euler0.x, 0.0, 0.0), sim_none.state.velocity);
    let speed0 = scalar::js_hypot2(sim_none.state.velocity.x, sim_none.state.velocity.z);
    let yaw_rate0 = eval_none.omega_road.y;
    let omega_body0 = sim_none.state.omega_body;
    let wheel_omega0 = sim_none.state.wheel_omega;
    let kappa0 = sim_none.tire_state.kappa;
    let sigma_y0 = sim_none.tire_state.sigma_y;

    let mut finite = sim_none.flags.finite && sim_zero.flags.finite;
    let mut bit_identical = sim_states_bit_identical(&sim_none, &sim_zero);
    let mut dy_max = 0.0_f64;
    let mut dpitch_max = 0.0_f64;
    let mut droll_max = 0.0_f64;
    let mut dvx_max = 0.0_f64;
    let mut dvz_max = 0.0_f64;
    let mut dspeed_max = 0.0_f64;
    let mut dyaw_rate_max = 0.0_f64;
    let mut dwheel_max = 0.0_f64;
    let mut dtire_max = 0.0_f64;
    let mut max_drift = 0.0_f64;

    for _ in 0..1000 {
        sim_none.step_into(SIM_DT, &mut eval_none);
        sim_zero.step_into(SIM_DT, &mut eval_zero);
        finite &= sim_none.flags.finite && sim_zero.flags.finite;
        bit_identical &= sim_states_bit_identical(&sim_none, &sim_zero);

        let euler = euler_from_quat(sim_none.state.quaternion);
        let v_head = rotate_inverse(quat_from_euler(euler.x, 0.0, 0.0), sim_none.state.velocity);
        let speed = scalar::js_hypot2(sim_none.state.velocity.x, sim_none.state.velocity.z);

        let dy = max_err(
            (sim_none.reference_point().y - y0).abs(),
            (sim_none.state.position.y - pos_y0).abs(),
        );
        let dpitch = (euler.y - euler0.y).abs();
        let droll = (euler.z - euler0.z).abs();
        let dvx = (v_head.x - v_head0.x).abs();
        let dvy = (v_head.y - v_head0.y).abs();
        let dvz = (v_head.z - v_head0.z).abs();
        let dspeed = (speed - speed0).abs();
        let dyaw_rate = max_err(
            (eval_none.omega_road.y - yaw_rate0).abs(),
            max_err(
                (sim_none.state.omega_body.x - omega_body0.x).abs(),
                max_err(
                    (sim_none.state.omega_body.y - omega_body0.y).abs(),
                    (sim_none.state.omega_body.z - omega_body0.z).abs(),
                ),
            ),
        );
        let mut dw = 0.0_f64;
        for (&w, &w0) in sim_none.state.wheel_omega.iter().zip(wheel_omega0.iter()) {
            dw = max_err(dw, (w - w0).abs());
        }
        let mut dtire = 0.0_f64;
        for (&k, &k0) in sim_none.tire_state.kappa.iter().zip(kappa0.iter()) {
            dtire = max_err(dtire, (k - k0).abs());
        }
        for (&sy, &sy0) in sim_none.tire_state.sigma_y.iter().zip(sigma_y0.iter()) {
            dtire = max_err(dtire, (sy - sy0).abs());
        }

        dy_max = max_err(dy_max, dy);
        dpitch_max = max_err(dpitch_max, dpitch);
        droll_max = max_err(droll_max, droll);
        dvx_max = max_err(dvx_max, dvx);
        dvz_max = max_err(dvz_max, dvz);
        dspeed_max = max_err(dspeed_max, dspeed);
        dyaw_rate_max = max_err(dyaw_rate_max, dyaw_rate);
        dwheel_max = max_err(dwheel_max, dw);
        dtire_max = max_err(dtire_max, dtire);

        max_drift = max_err(max_drift, dy);
        max_drift = max_err(max_drift, dpitch);
        max_drift = max_err(max_drift, droll);
        max_drift = max_err(max_drift, dvx);
        max_drift = max_err(max_drift, dvy);
        max_drift = max_err(max_drift, dvz);
        max_drift = max_err(max_drift, dspeed);
        max_drift = max_err(max_drift, dyaw_rate);
        max_drift = max_err(max_drift, dw);
        max_drift = max_err(max_drift, dtire);
    }

    let pedal_ok = if slope_deg > 0.0 {
        trim.u0.throttle > 0.0 && trim.u0.brake == 0.0
    } else if slope_deg < 0.0 {
        trim.u0.brake > 0.0 && trim.u0.throttle == 0.0
    } else {
        true
    };
    let passed = finite && bit_identical && pedal_ok && max_drift < 1e-12;
    make_check(
        id,
        "asymptotic",
        passed,
        max_drift,
        "1000-step 500 Hz zero-excitation max drift < 1e-12 and None === 0.0 bit-identical",
        1e-12,
        format!(
            "speed={speed_kph}kph lat_g={target_lat_g}G slope={slope_deg}deg u0=({:.4},{:.4}) max_drift={max_drift:.3e} bit_identical={bit_identical} dy={dy_max:.3e} dpitch={dpitch_max:.3e} droll={droll_max:.3e} dvx={dvx_max:.3e} dvz={dvz_max:.3e} dspeed={dspeed_max:.3e} dyaw={dyaw_rate_max:.3e} dwheel={dwheel_max:.3e} dtire={dtire_max:.3e}",
            trim.u0.throttle, trim.u0.brake
        ),
    )
}

fn check_driver_zero_error_dwell(
    id: &str,
    speed_kph: f64,
    target_lat_g: f64,
    mode: DriverRegulatorMode,
) -> L2CheckResult {
    let mode_label = match mode {
        DriverRegulatorMode::OpenLoopHold => "OpenLoopHold",
        DriverRegulatorMode::F1Benchmark => "F1Benchmark",
        DriverRegulatorMode::Custom(_) => "Custom",
    };
    let mut input = PhysicsInputV1::default();
    input.boundary.speed_kph = speed_kph;
    input.boundary.target_lat_g = target_lat_g;
    input.boundary.slope_deg = 0.0;
    input.boundary.bank_deg = 0.0;
    input.boundary.speed_hold = true;

    let trim = compute_trim(&TrimInput::new(&input));
    if !trim.feasible || trim.equilibrium.is_none() {
        return make_check(
            id,
            "asymptotic",
            false,
            f64::INFINITY,
            format!("{mode_label} 1000-step 500 Hz zero-error max drift < 1e-12 and correction < 1e-12"),
            1e-12,
            format!("trim infeasible at speed={speed_kph}kph lat_g={target_lat_g}G"),
        );
    }

    let mut sim = Sim::new(input);
    sim.apply_trim(&trim);
    let mut reg = DriverRegulator::from_sim(&sim, mode);
    let mut eval = Evaluation::default();
    sim.capture_committed_into(&mut eval);

    let y0 = sim.reference_point().y;
    let pos_y0 = sim.state.position.y;
    let euler0 = euler_from_quat(sim.state.quaternion);
    let v_head0 = rotate_inverse(quat_from_euler(euler0.x, 0.0, 0.0), sim.state.velocity);
    let speed0 = scalar::js_hypot2(sim.state.velocity.x, sim.state.velocity.z);
    let yaw_rate0 = eval.omega_road.y;
    let omega_body0 = sim.state.omega_body;
    let wheel_omega0 = sim.state.wheel_omega;
    let kappa0 = sim.tire_state.kappa;
    let sigma_y0 = sim.tire_state.sigma_y;

    let mut finite = sim.flags.finite;
    let mut max_drift = 0.0_f64;
    let mut max_corr = 0.0_f64;
    let mut max_lat_drift = 0.0_f64;

    for _ in 0..1000 {
        let out = reg.step(&mut sim, SIM_DT, &mut eval);
        finite &= sim.flags.finite;
        let euler = euler_from_quat(sim.state.quaternion);
        let v_head = rotate_inverse(quat_from_euler(euler.x, 0.0, 0.0), sim.state.velocity);
        let speed = scalar::js_hypot2(sim.state.velocity.x, sim.state.velocity.z);

        max_drift = max_err(max_drift, (sim.reference_point().y - y0).abs());
        max_drift = max_err(max_drift, (sim.state.position.y - pos_y0).abs());
        max_drift = max_err(max_drift, (euler.y - euler0.y).abs());
        max_drift = max_err(max_drift, (euler.z - euler0.z).abs());
        max_drift = max_err(max_drift, (v_head.x - v_head0.x).abs());
        max_drift = max_err(max_drift, (v_head.y - v_head0.y).abs());
        max_drift = max_err(max_drift, (v_head.z - v_head0.z).abs());
        max_drift = max_err(max_drift, (speed - speed0).abs());
        max_drift = max_err(max_drift, (eval.omega_road.y - yaw_rate0).abs());
        max_drift = max_err(max_drift, (sim.state.omega_body.x - omega_body0.x).abs());
        max_drift = max_err(max_drift, (sim.state.omega_body.y - omega_body0.y).abs());
        max_drift = max_err(max_drift, (sim.state.omega_body.z - omega_body0.z).abs());
        for (&w, &w0) in sim.state.wheel_omega.iter().zip(wheel_omega0.iter()) {
            max_drift = max_err(max_drift, (w - w0).abs());
        }
        for (&k, &k0) in sim.tire_state.kappa.iter().zip(kappa0.iter()) {
            max_drift = max_err(max_drift, (k - k0).abs());
        }
        for (&sy, &sy0) in sim.tire_state.sigma_y.iter().zip(sigma_y0.iter()) {
            max_drift = max_err(max_drift, (sy - sy0).abs());
        }
        max_corr = max_err(max_corr, out.steer_correction_deg.abs());
        max_corr = max_err(max_corr, out.pedal_correction.abs());
        max_lat_drift = max_err(max_lat_drift, out.passive_lateral_drift_m.abs());
    }

    let metric = max_err(max_drift, max_err(max_corr, max_lat_drift));
    let passed = finite && metric < 1e-12;
    make_check(
        id,
        "asymptotic",
        passed,
        metric,
        format!("{mode_label} 1000-step 500 Hz zero-error max drift < 1e-12 and correction < 1e-12"),
        1e-12,
        format!(
            "mode={mode_label} speed={speed_kph}kph lat_g={target_lat_g}G state_drift={max_drift:.3e} corr={max_corr:.3e} lat_drift={max_lat_drift:.3e}"
        ),
    )
}

fn check_driver_reaction_lag_monotonicity() -> L2CheckResult {
    let bump = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 8.0, y: 0.0 },
            CurveKeyframeV1 { x: 11.0, y: 0.0 },
        ],
        segments: vec![CurveSegmentV1 {
            kind: CurveSegmentKind::Bump,
            amplitude: Some(28.0),
            cycles: None,
            freq_start: None,
            freq_end: None,
        }],
        clamp_outside: Some(false),
    };
    let mut input = PhysicsInputV1::default();
    input.boundary.speed_kph = 200.0;
    input.boundary.target_lat_g = 2.4;
    input.boundary.speed_hold = true;
    input.setup.aero_balance = 54.0;
    input.setup.arb_rate_r *= 2.0;
    input.setup.damper_rate_r *= 0.60;
    input.excitation = Some(ExcitationFunctionsV1 {
        domain: ExcitationDomain::DistanceX,
        span: 25.0,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Left),
            corners: [Some(bump.clone()), None, Some(bump), None],
        }),
        grip: None,
        aero: None,
        driver: None,
    });

    let run = |lag_s: f64| -> (bool, f64, f64) {
        let mut params = DriverRegulatorParams::f1_benchmark();
        params.actuator_lag_s = lag_s;
        let mut sim = Sim::new(input.clone());
        let r_star = sim
            .equilibrium
            .map_or(0.0, |e| e.curvature_inv_m * e.speed_ms);
        let mut reg = DriverRegulator::from_sim(&sim, DriverRegulatorMode::Custom(params));
        let mut eval = Evaluation::default();
        let mut peak_drift = 0.0_f64;
        let mut yaw_energy = 0.0_f64;
        for _ in 0..1200 {
            let out = reg.step(&mut sim, SIM_DT, &mut eval);
            if !sim.flags.finite {
                return (false, f64::INFINITY, f64::INFINITY);
            }
            peak_drift = max_err(peak_drift, out.passive_lateral_drift_m.abs());
            let yr_err = eval.omega_road.y - r_star;
            yaw_energy += yr_err * yr_err * SIM_DT;
        }
        (true, peak_drift, yaw_energy)
    };

    let (ok_fast, drift_fast, energy_fast) = run(0.025);
    let (ok_slow, drift_slow, energy_slow) = run(0.120);
    let ratio = if ok_fast && energy_fast > 1e-12 {
        if ok_slow {
            energy_slow / energy_fast
        } else {
            10.0
        }
    } else {
        0.0
    };
    let passed = ok_fast && (!ok_slow || (drift_slow > drift_fast && energy_slow > energy_fast * 1.15));
    make_check(
        "causal_driver_reaction_lag_monotonicity_25ms_vs_120ms",
        "causal",
        passed,
        ratio,
        "increasing driver actuator_lag_s from 25 ms to 120 ms increases yaw oscillation or lateral drift (ratio > 1.05)",
        1.05,
        format!(
            "25ms(ok={ok_fast}, drift={drift_fast:.4}m, yaw_energy={energy_fast:.5}) vs 120ms(ok={ok_slow}, drift={drift_slow:.4}m, yaw_energy={energy_slow:.5})"
        ),
    )
}

fn eval_steady_corner(input: &PhysicsInputV1) -> Option<(fs01_physics::trim::TrimResult, Evaluation)> {
    let trim = compute_trim(&TrimInput::new(input));
    if !trim.feasible {
        return None;
    }
    let mut sim = Sim::new(input.clone());
    let mut eval = Evaluation::default();
    sim.capture_committed_into(&mut eval);
    if !sim.flags.finite {
        return None;
    }
    Some((trim, eval))
}

fn check_rc_height_trio() -> [L2CheckResult; 3] {
    let base_ref = compute_static(&PhysicsInputV1::default());
    let mut low_rc = PhysicsInputV1::default();
    low_rc.boundary.speed_kph = 180.0;
    low_rc.boundary.target_lat_g = 1.4;
    low_rc.setup.aero_level = 65.0;

    let mut high_rc = low_rc.clone();
    let rw = low_rc.vehicle.wheel_radius;
    if let (Some(fl), Some(rl), Some(fh), Some(rh)) = (
        retarget_axle_inner_pivots(
            &low_rc.vehicle.front_suspension,
            rw,
            [0.0, -0.045, 0.0],
            [0.0, -0.045, 0.0],
            [0.0, -0.045, 0.0],
            [0.0, -0.045, 0.0],
            [0.0, -0.045, 0.0],
        ),
        retarget_axle_inner_pivots(
            &low_rc.vehicle.rear_suspension,
            rw,
            [0.0, -0.045, 0.0],
            [0.0, -0.045, 0.0],
            [0.0, -0.045, 0.0],
            [0.0, -0.045, 0.0],
            [0.0, -0.045, 0.0],
        ),
        retarget_axle_inner_pivots(
            &high_rc.vehicle.front_suspension,
            rw,
            [0.0, 0.045, 0.0],
            [0.0, 0.045, 0.0],
            [0.0, 0.045, 0.0],
            [0.0, 0.045, 0.0],
            [0.0, 0.045, 0.0],
        ),
        retarget_axle_inner_pivots(
            &high_rc.vehicle.rear_suspension,
            rw,
            [0.0, 0.045, 0.0],
            [0.0, 0.045, 0.0],
            [0.0, 0.045, 0.0],
            [0.0, 0.045, 0.0],
            [0.0, 0.045, 0.0],
        ),
    ) {
        low_rc.vehicle.front_suspension = fl;
        low_rc.vehicle.rear_suspension = rl;
        high_rc.vehicle.front_suspension = fh;
        high_rc.vehicle.rear_suspension = rh;
    }
    match_wheel_rates(
        &mut low_rc,
        base_ref.spring_rates[0],
        base_ref.spring_rates[2],
        base_ref.arb_rate.front,
        base_ref.arb_rate.rear,
    );
    match_wheel_rates(
        &mut high_rc,
        base_ref.spring_rates[0],
        base_ref.spring_rates[2],
        base_ref.arb_rate.front,
        base_ref.arb_rate.rear,
    );

    let mut low_cruise = low_rc.clone();
    low_cruise.boundary.target_lat_g = 0.0;
    low_cruise.boundary.speed_hold = true;
    let mut high_cruise = high_rc.clone();
    high_cruise.boundary.target_lat_g = 0.0;
    high_cruise.boundary.speed_hold = true;
    let tc_lo = compute_trim(&TrimInput::new(&low_cruise));
    let tc_hi = compute_trim(&TrimInput::new(&high_cruise));

    let low_res = eval_steady_corner(&low_rc);
    let high_res = eval_steady_corner(&high_rc);
    let (Some((t_lo, e_lo)), Some((t_hi, e_hi))) = (low_res, high_res) else {
        return [
            make_check(
                "causal_rc_height_reduces_roll",
                "causal",
                false,
                f64::MAX,
                "|roll_high_rc| < |roll_low_rc|",
                0.0,
                "trim failed for RC height pair",
            ),
            make_check(
                "causal_rc_height_geometric_lt_share",
                "causal",
                false,
                f64::MAX,
                "geom_lt_share_high_rc > geom_lt_share_low_rc",
                0.0,
                "trim failed for RC height pair",
            ),
            make_check(
                "causal_rc_height_jacking_heave",
                "causal",
                false,
                f64::MAX,
                "jacking_heave_high_rc > jacking_heave_low_rc",
                0.0,
                "trim failed for RC height pair",
            ),
        ];
    };

    let roll_drop_deg = (t_lo.x0.roll.abs() - t_hi.x0.roll.abs()) * RAD;
    let c1 = make_check(
        "causal_rc_height_reduces_roll",
        "causal",
        roll_drop_deg > 0.03,
        roll_drop_deg,
        "raising inner wishbone pivots at matched wheel rate reduces cornering roll angle (> 0.03 deg drop)",
        0.03,
        format!(
            "|roll_low_rc|={:.4}deg |roll_high_rc|={:.4}deg drop={roll_drop_deg:.4}deg",
            t_lo.x0.roll.abs() * RAD,
            t_hi.x0.roll.abs() * RAD
        ),
    );

    let geom_share = |ev: &Evaluation| -> f64 {
        let total_lt = (ev.corners[0].force - ev.corners[1].force)
            + (ev.corners[2].force - ev.corners[3].force);
        let elastic_lt = ((ev.corners[0].spring_force + ev.corners[0].arb_force)
            - (ev.corners[1].spring_force + ev.corners[1].arb_force))
            + ((ev.corners[2].spring_force + ev.corners[2].arb_force)
                - (ev.corners[3].spring_force + ev.corners[3].arb_force));
        if total_lt.abs() > 1e-6 {
            (total_lt - elastic_lt) / total_lt
        } else {
            0.0
        }
    };
    let share_lo = geom_share(&e_lo);
    let share_hi = geom_share(&e_hi);
    let share_delta = share_hi - share_lo;
    let c2 = make_check(
        "causal_rc_height_geometric_lt_share",
        "causal",
        share_delta > 0.05 && share_hi > 0.10,
        share_delta,
        "raising RC increases rigid-link geometric lateral load transfer share (> +0.05)",
        0.05,
        format!(
            "geom_share_low={share_lo:.4} geom_share_high={share_hi:.4} delta={share_delta:.4}"
        ),
    );

    let jack_lo_mm = (t_lo.x0.heave - tc_lo.x0.heave) * 1000.0;
    let jack_hi_mm = (t_hi.x0.heave - tc_hi.x0.heave) * 1000.0;
    let heave_gain_mm = jack_hi_mm - jack_lo_mm;
    let c3 = make_check(
        "causal_rc_height_jacking_heave",
        "causal",
        heave_gain_mm > 0.25 && jack_hi_mm > 0.20,
        heave_gain_mm,
        "higher positive RC increases pure cornering jacking heave relative to cruise (> +0.25 mm)",
        0.25,
        format!(
            "jack_low={jack_lo_mm:.4}mm jack_high={jack_hi_mm:.4}mm gain={heave_gain_mm:.4}mm"
        ),
    );
    [c1, c2, c3]
}

fn check_front_antidive_pair() -> [L2CheckResult; 2] {
    let base_ref = compute_static(&PhysicsInputV1::default());
    let mut base = PhysicsInputV1::default();
    base.boundary.speed_kph = 180.0;
    base.setup.aero_level = 0.0;
    let rw = base.vehicle.wheel_radius;

    let mut low_ad = base.clone();
    let mut high_ad = base.clone();
    if let (Some(f_lo), Some(f_hi)) = (
        retarget_axle_inner_pivots(
            &base.vehicle.front_suspension,
            rw,
            [0.0, 0.025, 0.0],
            [0.0, -0.025, 0.0],
            [0.0, -0.040, 0.0],
            [0.0, 0.040, 0.0],
            [0.0; 3],
        ),
        retarget_axle_inner_pivots(
            &base.vehicle.front_suspension,
            rw,
            [0.0, -0.025, 0.0],
            [0.0, 0.025, 0.0],
            [0.0, 0.040, 0.0],
            [0.0, -0.040, 0.0],
            [0.0; 3],
        ),
    ) {
        low_ad.vehicle.front_suspension = f_lo;
        high_ad.vehicle.front_suspension = f_hi;
    }
    match_wheel_rates(
        &mut low_ad,
        base_ref.spring_rates[0],
        base_ref.spring_rates[2],
        base_ref.arb_rate.front,
        base_ref.arb_rate.rear,
    );
    match_wheel_rates(
        &mut high_ad,
        base_ref.spring_rates[0],
        base_ref.spring_rates[2],
        base_ref.arb_rate.front,
        base_ref.arb_rate.rear,
    );

    let run_brake = |inp: &PhysicsInputV1| -> (f64, f64, f64, f64, bool) {
        let mut sim = Sim::new(inp.clone());
        let mut eval = Evaluation::default();
        let mut finite = sim.flags.finite;
        let ov = StepOverride {
            brake: Some(0.55),
            throttle: Some(0.0),
            maneuver_active: true,
            ..StepOverride::default()
        };
        let mut min_pitch_deg = 0.0_f64;
        let mut mid_n_diff = 0.0_f64;
        let mut mid_fx = 0.0_f64;
        for step in 0..160 {
            sim.step_with_override_into(SIM_DT, Some(ov), &mut eval);
            finite &= sim.flags.finite;
            let p_deg = euler_from_quat(sim.state.quaternion).y * RAD;
            min_pitch_deg = min_finite(min_pitch_deg, p_deg);
            if step == 80 {
                let c0 = &eval.corners[0];
                let inboard = c0.spring_force + c0.damping_force + c0.bump_stop_force + c0.arb_force;
                mid_n_diff = c0.force - inboard;
                mid_fx = c0.tire.force_road_x;
            }
        }
        (min_pitch_deg, mid_n_diff, mid_fx, sim.reference_point().y, finite)
    };

    let (pitch_lo, _, _, _, finite_lo) = run_brake(&low_ad);
    let (pitch_hi, n_diff_hi, fx_hi, _, finite_hi) = run_brake(&high_ad);
    let dive_reduction_deg = pitch_lo.abs() - pitch_hi.abs();
    let c1 = make_check(
        "causal_front_antidive_reduces_braking_dive",
        "causal",
        finite_lo && finite_hi && dive_reduction_deg > 0.04,
        dive_reduction_deg,
        "higher front anti-dive reduces nose-down braking pitch (> 0.04 deg reduction)",
        0.04,
        format!(
            "pitch_low_ad={pitch_lo:.4}deg pitch_high_ad={pitch_hi:.4}deg reduction={dive_reduction_deg:.4}deg finite=({finite_lo},{finite_hi})"
        ),
    );

    let c2 = if let Some((hub_kx, _, cp_kx, k_phi)) =
        estimate_kinematic_slopes_l2(&high_ad.vehicle, &high_ad.setup, 0)
    {
        let expected_cp_shift = -fx_hi * cp_kx;
        let hub_only_shift = -fx_hi * hub_kx;
        let err_cp = (n_diff_hi - expected_cp_shift).abs();
        let err_hub = (n_diff_hi - hub_only_shift).abs();
        make_check(
            "causal_outboard_brake_uses_contact_patch_line",
            "causal",
            finite_hi && fx_hi < -500.0 && n_diff_hi > 200.0 && err_cp < err_hub * 0.35,
            n_diff_hi,
            "outboard front brake normal load shift follows contact-patch anti-dive line (not hub line)",
            200.0,
            format!(
                "fx={fx_hi:.1}N n_minus_inboard={n_diff_hi:.1}N cp_pred={expected_cp_shift:.1}N hub_pred={hub_only_shift:.1}N (kx={hub_kx:.3} cp_kx={cp_kx:.3} k_phi={k_phi:.3})"
            ),
        )
    } else {
        make_check(
            "causal_outboard_brake_uses_contact_patch_line",
            "causal",
            false,
            f64::INFINITY,
            "outboard front brake normal load shift follows contact-patch anti-dive line (not hub line)",
            200.0,
            "estimate_kinematic_slopes_l2 failed",
        )
    };
    [c1, c2]
}

fn check_rear_antisquat_pair() -> [L2CheckResult; 2] {
    let base_ref = compute_static(&PhysicsInputV1::default());
    let mut base = PhysicsInputV1::default();
    base.boundary.speed_kph = 70.0;
    base.setup.aero_level = 0.0;
    let rw = base.vehicle.wheel_radius;

    let mut low_as = base.clone();
    let mut high_as = base.clone();
    let mut split_svic = base.clone();
    if let (Some(r_lo), Some(r_hi), Some(r_split)) = (
        retarget_axle_inner_pivots(
            &base.vehicle.rear_suspension,
            rw,
            [0.0, -0.025, 0.0],
            [0.0, 0.025, 0.0],
            [0.0, -0.025, 0.0],
            [0.0, 0.025, 0.0],
            [0.0; 3],
        ),
        retarget_axle_inner_pivots(
            &base.vehicle.rear_suspension,
            rw,
            [0.0, 0.025, 0.0],
            [0.0, -0.025, 0.0],
            [0.0, 0.025, 0.0],
            [0.0, -0.025, 0.0],
            [0.0; 3],
        ),
        retarget_axle_inner_pivots(
            &base.vehicle.rear_suspension,
            rw,
            [0.0, 0.015, 0.0],
            [0.0, -0.015, 0.0],
            [0.0, -0.050, 0.0],
            [0.0, 0.050, 0.0],
            [0.0; 3],
        ),
    ) {
        low_as.vehicle.rear_suspension = r_lo;
        high_as.vehicle.rear_suspension = r_hi;
        split_svic.vehicle.rear_suspension = r_split;
    }
    for cfg in [&mut low_as, &mut high_as, &mut split_svic] {
        match_wheel_rates(
            cfg,
            base_ref.spring_rates[0],
            base_ref.spring_rates[2],
            base_ref.arb_rate.front,
            base_ref.arb_rate.rear,
        );
    }

    let run_launch = |inp: &PhysicsInputV1| -> (f64, f64, f64, bool) {
        let mut sim = Sim::new(inp.clone());
        let mut eval = Evaluation::default();
        let mut finite = sim.flags.finite;
        let ov = StepOverride {
            throttle: Some(0.95),
            brake: Some(0.0),
            maneuver_active: true,
            ..StepOverride::default()
        };
        let mut max_pitch_deg = -999.0_f64;
        let mut mid_n_diff = 0.0_f64;
        let mut mid_fx = 0.0_f64;
        for step in 0..160 {
            sim.step_with_override_into(SIM_DT, Some(ov), &mut eval);
            finite &= sim.flags.finite;
            let p_deg = euler_from_quat(sim.state.quaternion).y * RAD;
            max_pitch_deg = max_finite(max_pitch_deg, p_deg);
            if step == 80 {
                let c2 = &eval.corners[2];
                let inboard = c2.spring_force + c2.damping_force + c2.bump_stop_force + c2.arb_force;
                mid_n_diff = c2.force - inboard;
                mid_fx = c2.tire.force_road_x;
            }
        }
        (max_pitch_deg, mid_n_diff, mid_fx, finite)
    };

    let (pitch_lo, _, _, finite_lo) = run_launch(&low_as);
    let (pitch_hi, _, _, finite_hi) = run_launch(&high_as);
    let (_, n_diff_sp, fx_sp, finite_sp) = run_launch(&split_svic);
    let squat_reduction_deg = pitch_lo - pitch_hi;
    let c1 = make_check(
        "causal_rear_antisquat_reduces_launch_squat",
        "causal",
        finite_lo && finite_hi && squat_reduction_deg > 0.03,
        squat_reduction_deg,
        "higher rear anti-squat at matched wheel rate reduces WOT nose-up squat pitch (> 0.03 deg reduction)",
        0.03,
        format!(
            "pitch_low_as={pitch_lo:.4}deg pitch_high_as={pitch_hi:.4}deg reduction={squat_reduction_deg:.4}deg finite=({finite_lo},{finite_hi})"
        ),
    );

    let c2 = if let Some((hub_kx_sp, _, cp_kx_sp, k_phi_sp)) =
        estimate_kinematic_slopes_l2(&split_svic.vehicle, &split_svic.setup, 2)
    {
        let hub_pred = -fx_sp * hub_kx_sp;
        let cp_pred = -fx_sp * cp_kx_sp;
        let err_hub = (n_diff_sp - hub_pred).abs();
        let err_cp = (n_diff_sp - cp_pred).abs();
        make_check(
            "causal_inboard_drive_uses_hub_line",
            "causal",
            finite_sp && fx_sp > 500.0 && (hub_pred - cp_pred).abs() > 300.0 && err_hub < err_cp * 0.35 && err_hub < 120.0,
            err_hub,
            "inboard half-shaft rear drive normal load shift follows hub line (not contact-patch line)",
            120.0,
            format!(
                "fx={fx_sp:.1}N n_minus_inboard={n_diff_sp:.1}N hub_pred={hub_pred:.1}N cp_pred={cp_pred:.1}N (kx={hub_kx_sp:.3} cp_kx={cp_kx_sp:.3} k_phi={k_phi_sp:.3})"
            ),
        )
    } else {
        make_check(
            "causal_inboard_drive_uses_hub_line",
            "causal",
            false,
            f64::INFINITY,
            "inboard half-shaft rear drive normal load shift follows hub line (not contact-patch line)",
            120.0,
            "estimate_kinematic_slopes_l2 failed",
        )
    };
    [c1, c2]
}

fn check_caster_kpi_steering_jacking() -> L2CheckResult {
    let base = PhysicsInputV1::default();
    let rw = base.vehicle.wheel_radius;
    let mut high_ck = base.clone();
    if let Some(f) = retarget_axle_upper_ball_joint(
        &base.vehicle.front_suspension,
        rw,
        [-0.045, 0.0, -0.030],
    ) {
        high_ck.vehicle.front_suspension = f;
    }

    let measure_steer_jacking = |inp: &PhysicsInputV1| -> (f64, f64, f64, bool) {
        let mut sim = Sim::new(inp.clone());
        let mut finite = sim.flags.finite;
        let mut eval0 = Evaluation::default();
        sim.run_for(0.4, SIM_DT);
        finite &= sim.flags.finite;
        sim.capture_committed_into(&mut eval0);
        let cw0 = (eval0.corners[0].force + eval0.corners[3].force)
            - (eval0.corners[1].force + eval0.corners[2].force);
        let h0 = sim.reference_point().y;
        sim.manual_steer_deg = 14.0;
        sim.calibrate_rack();
        sim.run_for(0.6, SIM_DT);
        finite &= sim.flags.finite;
        let mut eval1 = Evaluation::default();
        sim.capture_committed_into(&mut eval1);
        let cw1 = (eval1.corners[0].force + eval1.corners[3].force)
            - (eval1.corners[1].force + eval1.corners[2].force);
        let h1 = sim.reference_point().y;
        (
            (cw1 - cw0).abs(),
            (h1 - h0) * 1000.0,
            eval1.corners[0].force - eval1.corners[1].force,
            finite,
        )
    };

    let (cw_base, jack_base_mm, _, finite_base) = measure_steer_jacking(&base);
    let (cw_high, jack_high_mm, fl_minus_fr, finite_high) = measure_steer_jacking(&high_ck);
    let cw_gain = cw_high - cw_base;
    let passed = finite_base
        && finite_high
        && cw_high > cw_base + 80.0
        && jack_high_mm > jack_base_mm + 0.1;
    make_check(
        "causal_caster_kpi_steering_jacking_and_cross_weight",
        "causal",
        passed,
        cw_gain,
        "larger caster + KPI increases large-steer cross-weight wedge (> +80 N) and front jacking lift",
        80.0,
        format!(
            "cw_base={cw_base:.1}N cw_high={cw_high:.1}N jack_base={jack_base_mm:.3}mm jack_high={jack_high_mm:.3}mm fl_minus_fr={fl_minus_fr:.1}N"
        ),
    )
}

fn check_sla_roll_camber_gain() -> L2CheckResult {
    let base = PhysicsInputV1::default();
    let rw = base.vehicle.wheel_radius;
    let mut short_upper = base.clone();
    let mut long_upper = base.clone();
    if let (Some(f_short), Some(f_long)) = (
        retarget_axle_inner_pivots(
            &base.vehicle.front_suspension,
            rw,
            [0.0; 3],
            [0.0; 3],
            [0.0, 0.0, 0.12],
            [0.0, 0.0, 0.12],
            [0.0; 3],
        ),
        retarget_axle_inner_pivots(
            &base.vehicle.front_suspension,
            rw,
            [0.0; 3],
            [0.0; 3],
            [0.0, 0.0, -0.06],
            [0.0, 0.0, -0.06],
            [0.0; 3],
        ),
    ) {
        short_upper.vehicle.front_suspension = f_short;
        long_upper.vehicle.front_suspension = f_long;
    }

    let outer_camber_gain = |inp: &PhysicsInputV1| -> Option<f64> {
        let (geom, _) = suspension_build_from_spec(&inp.vehicle, &inp.setup)?;
        let c_fl = &geom.corners[0];
        let s0 = solve_corner(c_fl, Vec3::zero(), Quat::identity(), 0.0, None, true, 0.0);
        let roll = -2.0 * DEG;
        let q_roll = Quat::from_axis_angle(Vec3::new(1.0, 0.0, 0.0), roll);
        let s1 = solve_corner(c_fl, Vec3::zero(), q_roll, 0.0, Some(s0.seed), true, 0.0);
        if !(s0.ok && s1.ok) {
            return None;
        }
        let g0 = wheel_sin_gamma_road(Quat::identity(), s0.wheel_quat).asin() * RAD;
        let g1 = wheel_sin_gamma_road(q_roll, s1.wheel_quat).asin() * RAD;
        Some(g1 - g0)
    };

    let (Some(gain_short), Some(gain_long)) =
        (outer_camber_gain(&short_upper), outer_camber_gain(&long_upper))
    else {
        return make_check(
            "causal_sla_roll_camber_gain",
            "causal",
            false,
            f64::MAX,
            "shorter upper wishbone increases negative camber compensation on outer wheel under roll",
            0.0,
            "corner solve failed",
        );
    };
    let compensation_gain_deg = gain_short - gain_long;
    make_check(
        "causal_sla_roll_camber_gain",
        "causal",
        compensation_gain_deg > 0.15,
        compensation_gain_deg,
        "shorter SLA upper arm improves outer wheel camber retention under body roll (> +0.15 deg)",
        0.15,
        format!(
            "delta_sin_gamma_deg(short_upper)={gain_short:.4}deg vs (long_upper)={gain_long:.4}deg gain={compensation_gain_deg:.4}deg"
        ),
    )
}

fn check_camber_shim_cornering_and_braking() -> [L2CheckResult; 2] {
    let mut pos_camber = PhysicsInputV1::default();
    let rw = pos_camber.vehicle.wheel_radius;
    if let (Some(fl), Some(rl)) = (
        retarget_axle_inner_pivots(
            &pos_camber.vehicle.front_suspension,
            rw,
            [0.0, -0.045, 0.0],
            [0.0, -0.045, 0.0],
            [0.0, -0.045, 0.0],
            [0.0, -0.045, 0.0],
            [0.0, -0.045, 0.0],
        ),
        retarget_axle_inner_pivots(
            &pos_camber.vehicle.rear_suspension,
            rw,
            [0.0, -0.045, 0.0],
            [0.0, -0.045, 0.0],
            [0.0, -0.045, 0.0],
            [0.0, -0.045, 0.0],
            [0.0, -0.045, 0.0],
        ),
    ) {
        pos_camber.vehicle.front_suspension = fl;
        pos_camber.vehicle.rear_suspension = rl;
    }
    pos_camber.setup.cg_height = 0.42;
    pos_camber.setup.torsion_rate_f *= 0.45;
    pos_camber.setup.torsion_rate_r *= 0.45;
    pos_camber.setup.arb_rate_f = 60.0;
    pos_camber.setup.arb_rate_r = 60.0;
    pos_camber.boundary.speed_kph = 180.0;
    pos_camber.boundary.target_lat_g = 4.0;
    pos_camber.setup.camber_shim_deg_f = 1.5;
    pos_camber.setup.camber_shim_deg_r = 1.5;

    let mut neg_camber = pos_camber.clone();
    neg_camber.setup.camber_shim_deg_f = -2.0;
    neg_camber.setup.camber_shim_deg_r = -1.5;

    let t_pos = compute_trim(&TrimInput::new(&pos_camber));
    let t_neg = compute_trim(&TrimInput::new(&neg_camber));
    let lat_g_gain = t_neg.max_lat_g - t_pos.max_lat_g;
    let c1 = make_check(
        "causal_camber_shim_cornering_limit_gain",
        "causal",
        t_pos.max_lat_g.is_finite() && t_neg.max_lat_g.is_finite() && lat_g_gain > 0.03,
        lat_g_gain,
        "moderate negative camberShimDeg increases peak cornering max_lat_g (> +0.03 G)",
        0.03,
        format!(
            "max_lat_g(+1.5deg)={:.4}G max_lat_g(-2.0deg)={:.4}G gain={lat_g_gain:.4}G",
            t_pos.max_lat_g, t_neg.max_lat_g
        ),
    );

    let braking_dist = |shim_deg: f64| -> (f64, f64, bool) {
        let mut inp = PhysicsInputV1::default();
        inp.boundary.speed_kph = 180.0;
        inp.setup.aero_level = 0.0;
        inp.setup.camber_shim_deg_f = shim_deg;
        inp.setup.camber_shim_deg_r = shim_deg;
        let mut sim = Sim::new(inp);
        let mut eval = Evaluation::default();
        let mut finite = sim.flags.finite;
        let x0 = sim.state.position.x;
        let ov = StepOverride {
            brake: Some(0.95),
            throttle: Some(0.0),
            maneuver_active: true,
            ..StepOverride::default()
        };
        let mut peak_decel = 0.0_f64;
        for _ in 0..2500 {
            sim.step_with_override_into(SIM_DT, Some(ov), &mut eval);
            finite &= sim.flags.finite;
            peak_decel = max_finite(peak_decel, -eval.accel_long_g);
            if sim.state.velocity.x <= 10.0 {
                break;
            }
        }
        (sim.state.position.x - x0, peak_decel, finite)
    };

    let (dist_neutral, decel_neutral, finite_neutral) = braking_dist(0.0);
    let (dist_excessive, decel_excessive, finite_excessive) = braking_dist(-6.0);
    let dist_penalty_m = dist_excessive - dist_neutral;
    let c2 = make_check(
        "causal_excessive_camber_straight_braking_penalty",
        "causal",
        finite_neutral
            && finite_excessive
            && dist_neutral.is_finite()
            && dist_excessive.is_finite()
            && decel_neutral.is_finite()
            && decel_excessive.is_finite()
            && dist_penalty_m > 0.3
            && decel_excessive < decel_neutral - 0.01,
        dist_penalty_m,
        "excessive negative camber (-6 deg) lengthens straight braking distance (> +0.3 m)",
        0.3,
        format!(
            "dist(0deg)={dist_neutral:.3}m dist(-6deg)={dist_excessive:.3}m penalty={dist_penalty_m:.3}m decel={decel_neutral:.4}G->{decel_excessive:.4}G"
        ),
    );
    [c1, c2]
}

fn check_ackermann_tradeoff_pair() -> [L2CheckResult; 2] {
    let base = PhysicsInputV1::default();
    let rw = base.vehicle.wheel_radius;
    let mut pos_ack = base.clone();
    let mut anti_ack = base.clone();
    if let (Some(f_pos), Some(f_anti)) = (
        retarget_axle_tie_rod_outer(
            &base.vehicle.front_suspension,
            rw,
            [0.0, 0.0, -0.055],
            [0.0, 0.0, 0.020],
        ),
        retarget_axle_tie_rod_outer(
            &base.vehicle.front_suspension,
            rw,
            [0.0, 0.0, 0.055],
            [0.0, 0.0, -0.020],
        ),
    ) {
        pos_ack.vehicle.front_suspension = f_pos;
        anti_ack.vehicle.front_suspension = f_anti;
    }

    let ackermann_split_deg = |inp: &PhysicsInputV1| -> Option<f64> {
        let (geom, _) = suspension_build_from_spec(&inp.vehicle, &inp.setup)?;
        let rack = fs01_physics::suspension::rack_for_steer(
            &geom.corners,
            Vec3::zero(),
            Quat::identity(),
            10.0 * DEG,
            None,
            None,
        );
        let s_fl = solve_corner(&geom.corners[0], Vec3::zero(), Quat::identity(), rack, None, false, 0.0);
        let s_fr = solve_corner(&geom.corners[1], Vec3::zero(), Quat::identity(), rack, None, false, 0.0);
        if !(s_fl.ok && s_fr.ok) {
            return None;
        }
        let inner = wheel_steer(s_fl.wheel_quat).abs() * RAD;
        let outer = wheel_steer(s_fr.wheel_quat).abs() * RAD;
        Some(inner - outer)
    };

    let (Some(split_pos), Some(split_anti)) =
        (ackermann_split_deg(&pos_ack), ackermann_split_deg(&anti_ack))
    else {
        return [
            make_check(
                "causal_ackermann_low_speed_scrub_advantage",
                "causal",
                false,
                f64::INFINITY,
                "positive Ackermann reduces low-speed tight-corner front tire scrub dissipation vs anti-Ackermann",
                50.0,
                "ackermann_split_deg failed",
            ),
            make_check(
                "causal_ackermann_high_speed_load_transfer_tradeoff",
                "causal",
                false,
                f64::INFINITY,
                "anti-Ackermann increases high-speed high-load-transfer front cornering lateral acceleration vs positive Ackermann",
                0.003,
                "ackermann_split_deg failed",
            ),
        ];
    };

    let low_speed_scrub = |inp: &PhysicsInputV1| -> (f64, bool) {
        let mut cfg = inp.clone();
        cfg.boundary.speed_kph = 45.0;
        cfg.boundary.speed_hold = false;
        cfg.setup.aero_level = 0.0;
        let mut sim = Sim::new(cfg);
        let mut eval = Evaluation::default();
        let mut finite = sim.flags.finite;
        let ov = StepOverride {
            steer_deg: Some(12.0),
            throttle: Some(0.0),
            brake: Some(0.0),
            maneuver_active: true,
            ..StepOverride::default()
        };
        let mut scrub_power_sum = 0.0;
        for step in 0..180 {
            sim.step_with_override_into(SIM_DT, Some(ov), &mut eval);
            finite &= sim.flags.finite;
            if step >= 80 {
                for c in eval.corners.iter().take(2) {
                    let v_lat = c.tire.v_lat;
                    scrub_power_sum += (c.tire.fy * v_lat).abs();
                }
            }
        }
        (scrub_power_sum / 100.0, finite)
    };
    let (scrub_pos, finite_scrub_pos) = low_speed_scrub(&pos_ack);
    let (scrub_anti, finite_scrub_anti) = low_speed_scrub(&anti_ack);
    let scrub_saved = scrub_anti - scrub_pos;
    let c1 = make_check(
        "causal_ackermann_low_speed_scrub_advantage",
        "causal",
        finite_scrub_pos && finite_scrub_anti && split_pos > 0.3 && split_anti < -0.3 && scrub_saved > 50.0,
        scrub_saved,
        "positive Ackermann reduces low-speed tight-corner front tire scrub dissipation vs anti-Ackermann",
        50.0,
        format!(
            "split_pos={split_pos:.3}deg split_anti={split_anti:.3}deg scrub_pos={scrub_pos:.1}W scrub_anti={scrub_anti:.1}W saved={scrub_saved:.1}W"
        ),
    );

    let high_speed_front_peak_ay = |inp: &PhysicsInputV1| -> (f64, bool) {
        let mut cfg = inp.clone();
        cfg.boundary.speed_kph = 200.0;
        cfg.boundary.speed_hold = true;
        cfg.setup.front_weight_pct = 54.0;
        cfg.setup.arb_rate_f = 950.0;
        cfg.setup.arb_rate_r = 150.0;
        let mut sim = Sim::new(cfg);
        let mut eval = Evaluation::default();
        let mut finite = sim.flags.finite;
        let ov = StepOverride {
            steer_deg: Some(2.6),
            maneuver_active: true,
            ..StepOverride::default()
        };
        let mut sum_lat = 0.0;
        for step in 0..320 {
            sim.step_with_override_into(SIM_DT, Some(ov), &mut eval);
            finite &= sim.flags.finite;
            if step >= 220 {
                sum_lat += eval.accel_lat_g.abs();
            }
        }
        (sum_lat / 100.0, finite)
    };
    let (ay_pos, finite_ay_pos) = high_speed_front_peak_ay(&pos_ack);
    let (ay_anti, finite_ay_anti) = high_speed_front_peak_ay(&anti_ack);
    let ay_gain = ay_anti - ay_pos;
    let c2 = make_check(
        "causal_ackermann_high_speed_load_transfer_tradeoff",
        "causal",
        finite_ay_pos && finite_ay_anti && split_pos > 0.3 && split_anti < -0.3 && ay_gain > 0.003,
        ay_gain,
        "anti-Ackermann increases high-speed high-load-transfer front cornering lateral acceleration vs positive Ackermann",
        0.003,
        format!(
            "ay_pos={ay_pos:.4}G ay_anti={ay_anti:.4}G gain={ay_gain:.4}G (splits: +{split_pos:.2}deg / {split_anti:.2}deg)"
        ),
    );
    [c1, c2]
}

fn check_arb_suite() -> [L2CheckResult; 4] {
    let mut soft = PhysicsInputV1::default();
    soft.setup.cg_height = 0.40;
    soft.boundary.speed_kph = 180.0;
    soft.boundary.target_lat_g = 1.6;
    soft.setup.arb_rate_f = 0.0;
    soft.setup.arb_rate_r = 0.0;

    let mut stiff = soft.clone();
    stiff.setup.arb_rate_f = 800.0;
    stiff.setup.arb_rate_r = 800.0;

    let t_soft = compute_trim(&TrimInput::new(&soft));
    let t_stiff = compute_trim(&TrimInput::new(&stiff));
    let roll_drop_deg = (t_soft.x0.roll.abs() - t_stiff.x0.roll.abs()) * RAD;
    let c1 = make_check(
        "causal_arb_stiffness_reduces_roll",
        "causal",
        t_soft.feasible && t_stiff.feasible && roll_drop_deg > 0.15,
        roll_drop_deg,
        "stiffer ARBs reduce cornering roll angle (> 0.15 deg drop)",
        0.15,
        format!(
            "|roll_soft|={:.4}deg |roll_stiff|={:.4}deg drop={roll_drop_deg:.4}deg",
            t_soft.x0.roll.abs() * RAD,
            t_stiff.x0.roll.abs() * RAD
        ),
    );

    let mut front_arb = soft.clone();
    front_arb.setup.arb_rate_f = 950.0;
    front_arb.setup.arb_rate_r = 100.0;
    let mut rear_arb = soft;
    rear_arb.setup.arb_rate_f = 100.0;
    rear_arb.setup.arb_rate_r = 950.0;

    let (Some((tf, ef)), Some((tr, er))) =
        (eval_steady_corner(&front_arb), eval_steady_corner(&rear_arb))
    else {
        return [
            c1,
            make_check(
                "causal_arb_balance_shifts_lt_and_understeer",
                "causal",
                false,
                f64::MAX,
                "stiffer front ARB shifts lateral LT forward and increases understeer",
                0.0,
                "trim failed",
            ),
            make_check(
                "causal_nonlinear_rocker_arb_law",
                "causal",
                false,
                f64::MAX,
                "|arb_force_L + K_arb*(theta_L - theta_R)*dtheta_dy_L| < 1e-6 N",
                1e-6,
                "skipped",
            ),
            make_check(
                "causal_nonlinear_rear_rocker_arb_law",
                "causal",
                false,
                f64::MAX,
                "|arb_force_RL + K_arb_r*(theta_RL - theta_RR)*dtheta_dy_RL| < 1e-6 N",
                1e-6,
                "skipped",
            ),
        ];
    };
    let flt_front = ef.corners[0].force - ef.corners[1].force;
    let flt_rear = er.corners[0].force - er.corners[1].force;
    let rlt_front = ef.corners[2].force - ef.corners[3].force;
    let rlt_rear = er.corners[2].force - er.corners[3].force;
    let steer_inc_deg = tf.u0.steer_deg.abs() - tr.u0.steer_deg.abs();
    let c2 = make_check(
        "causal_arb_balance_shifts_lt_and_understeer",
        "causal",
        flt_front > flt_rear + 400.0 && rlt_rear > rlt_front + 300.0 && steer_inc_deg > 0.02,
        steer_inc_deg,
        "front-biased ARB increases front lateral LT (> +400 N), rear-biased ARB increases rear LT (> +300 N), and increases understeer steer angle (> +0.02 deg)",
        0.02,
        format!(
            "front_LT(front_arb)={flt_front:.1}N vs (rear_arb)={flt_rear:.1}N rear_LT(rear_arb)={rlt_rear:.1}N vs (front_arb)={rlt_front:.1}N steer_inc={steer_inc_deg:.4}deg"
        ),
    );

    let mut arb_inp = PhysicsInputV1::default();
    arb_inp.setup.arb_rate_f = 900.0;
    arb_inp.setup.arb_rate_r = 900.0;
    let check_axle_arb_law = |id: &str,
                              road_y: [f64; 4],
                              left_idx: usize,
                              right_idx: usize,
                              k_arb: f64|
     -> L2CheckResult {
        let mut arb_sim = Sim::new(arb_inp.clone());
        let mut arb_eval = Evaluation::default();
        let ov = StepOverride {
            road_y,
            ..StepOverride::default()
        };
        arb_sim.set_step_override(Some(ov));
        arb_sim.capture_committed_into(&mut arb_eval);
        let (s_l, s_r) = (arb_eval.corners[left_idx].solved, arb_eval.corners[right_idx].solved);
        if let (Some(sl), Some(sr)) = (s_l.filter(|s| s.ok), s_r.filter(|s| s.ok)) {
            let expected_l = match sl.d_theta_dy {
                Some(d) => -k_arb * (sl.rocker_angle - sr.rocker_angle) * d,
                None => f64::INFINITY,
            };
            let expected_r = match sr.d_theta_dy {
                Some(d) => k_arb * (sl.rocker_angle - sr.rocker_angle) * d,
                None => f64::INFINITY,
            };
            let err_l = (arb_eval.corners[left_idx].arb_force - expected_l).abs();
            let err_r = (arb_eval.corners[right_idx].arb_force - expected_r).abs();
            let err = max_err(err_l, err_r);
            let non_trivial = expected_l.abs() > 100.0 && expected_r.abs() > 100.0;
            make_check(
                id,
                "causal",
                arb_sim.flags.finite && non_trivial && err < 1e-6,
                err,
                "ARB force equals nonlinear rocker torque law +-K_arb*(theta_L - theta_R)*dtheta_dy (< 1e-6 N)",
                1e-6,
                format!(
                    "actual=({:.2}, {:.2})N expected_nonlinear=({expected_l:.2}, {expected_r:.2})N max_err={err:.4}N finite={}",
                    arb_eval.corners[left_idx].arb_force,
                    arb_eval.corners[right_idx].arb_force,
                    arb_sim.flags.finite
                ),
            )
        } else {
            make_check(
                id,
                "causal",
                false,
                f64::MAX,
                "ARB force equals nonlinear rocker torque law",
                1e-6,
                "missing corner solution",
            )
        }
    };
    let c3 = check_axle_arb_law(
        "causal_nonlinear_rocker_arb_law",
        [0.028, -0.028, 0.0, 0.0],
        0,
        1,
        arb_inp.setup.arb_rate_f,
    );
    let c4 = check_axle_arb_law(
        "causal_nonlinear_rear_rocker_arb_law",
        [0.0, 0.0, 0.015, -0.015],
        2,
        3,
        arb_inp.setup.arb_rate_r,
    );
    [c1, c2, c3, c4]
}

fn check_coilover_and_toe() -> [L2CheckResult; 2] {
    let mut low = PhysicsInputV1::default();
    low.setup.rod_length_delta_mm_f = -2.5;
    let mut high = PhysicsInputV1::default();
    high.setup.rod_length_delta_mm_f = 2.5;
    let s_low = compute_static(&low);
    let s_high = compute_static(&high);
    let rh_gain_mm = s_high.ride_height_static_mm.front - s_low.ride_height_static_mm.front;
    let c1 = make_check(
        "causal_rod_length_delta_ride_height",
        "causal",
        s_low.assembly_ok && s_high.assembly_ok && rh_gain_mm > 15.0,
        rh_gain_mm,
        "lengthening front pushrod by +5 mm raises static front ride height (> +15 mm)",
        15.0,
        format!(
            "rh(-2.5mm)={:.2}mm rh(+2.5mm)={:.2}mm gain={rh_gain_mm:.2}mm",
            s_low.ride_height_static_mm.front, s_high.ride_height_static_mm.front
        ),
    );

    let mut toe_neg = PhysicsInputV1::default();
    toe_neg.setup.tie_rod_delta_mm_f = -2.0;
    let mut toe_pos = PhysicsInputV1::default();
    toe_pos.setup.tie_rod_delta_mm_f = 2.0;
    let st_neg = compute_static(&toe_neg);
    let st_pos = compute_static(&toe_pos);
    let toe_shift = (st_pos.static_toe_deg.front - st_neg.static_toe_deg.front).abs();
    let monotonic = st_pos.static_toe_deg.front > st_neg.static_toe_deg.front + 0.5;
    let c2 = make_check(
        "causal_tie_rod_delta_static_toe",
        "causal",
        st_neg.assembly_ok && st_pos.assembly_ok && monotonic,
        toe_shift,
        "lengthening rear-steer front tie-rod monotonically shifts static toe (> +0.5 deg)",
        0.5,
        format!(
            "toe(-2mm)={:.4}deg toe(+2mm)={:.4}deg delta={:.4}deg",
            st_neg.static_toe_deg.front,
            st_pos.static_toe_deg.front,
            st_pos.static_toe_deg.front - st_neg.static_toe_deg.front
        ),
    );
    [c1, c2]
}

fn check_brake_bias_lockup_order() -> L2CheckResult {
    let first_lock = |bias: f64| -> Option<usize> {
        let mut inp = PhysicsInputV1::default();
        inp.boundary.speed_kph = 160.0;
        inp.setup.brake_bias = bias;
        let brake_curve = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.0, y: 0.0 },
                CurveKeyframeV1 { x: 0.12, y: 0.72 },
                CurveKeyframeV1 { x: 2.0, y: 0.72 },
            ],
            segments: vec![
                CurveSegmentV1::new(CurveSegmentKind::Smooth),
                CurveSegmentV1::new(CurveSegmentKind::Linear),
            ],
            clamp_outside: Some(true),
        };
        inp.excitation = Some(ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 2.0,
            road: None,
            grip: None,
            aero: None,
            driver: Some(DriverInputChannelV1 {
                steer_deg: None,
                throttle: Some(PiecewiseCurveV1::linear(0.0, 0.0, 2.0, 0.0)),
                brake: Some(brake_curve),
            }),
        });
        let mut sim = Sim::new(inp);
        if !sim.flags.finite {
            return None;
        }
        let mut eval = Evaluation::default();
        for _ in 0..450 {
            sim.step_into(SIM_DT, &mut eval);
            if !sim.flags.finite {
                return None;
            }
            for (i, c) in eval.corners.iter().enumerate() {
                if c.tire.status == TireStatus::Lock {
                    return Some(i);
                }
            }
        }
        None
    };

    let lf = first_lock(66.0);
    let lr = first_lock(48.0);
    let passed = lf.is_some_and(|i| i < 2) && lr.is_some_and(|i| i >= 2);
    make_check(
        "causal_brake_bias_lockup_order",
        "causal",
        passed,
        if passed { 1.0 } else { 0.0 },
        "front brake bias (66%) locks front axle first; rear bias (48%) locks rear axle first",
        1.0,
        format!("first_lock(66%)={lf:?} first_lock(48%)={lr:?}"),
    )
}

fn check_aero_level_and_cop() -> [L2CheckResult; 2] {
    let mut low_df = PhysicsInputV1::default();
    low_df.boundary.speed_kph = 240.0;
    low_df.boundary.target_lat_g = 4.5;
    low_df.setup.aero_level = 20.0;

    let mut high_df = low_df.clone();
    high_df.setup.aero_level = 95.0;

    let t_lo = compute_trim(&TrimInput::new(&low_df));
    let t_hi = compute_trim(&TrimInput::new(&high_df));
    let mut low_cruise = low_df.clone();
    low_cruise.boundary.target_lat_g = 0.0;
    low_cruise.boundary.speed_hold = true;
    let mut high_cruise = high_df.clone();
    high_cruise.boundary.target_lat_g = 0.0;
    high_cruise.boundary.speed_hold = true;
    let tc_lo = compute_trim(&TrimInput::new(&low_cruise));
    let tc_hi = compute_trim(&TrimInput::new(&high_cruise));
    let df_gain = tc_hi.aero.downforce_n - tc_lo.aero.downforce_n;
    let lat_gain = t_hi.max_lat_g - t_lo.max_lat_g;
    let c1 = make_check(
        "causal_aero_level_downforce_and_cornering_limit",
        "causal",
        df_gain > 5000.0 && lat_gain > 0.5 && tc_hi.x0.heave < tc_lo.x0.heave - 0.005,
        lat_gain,
        "higher aero_level increases downforce (> +5 kN), compresses ride height, and boosts max_lat_g (> +0.5 G)",
        0.5,
        format!(
            "df={:.0}N->{:.0}N max_lat_g={:.3}G->{:.3}G heave={:.2}mm->{:.2}mm",
            tc_lo.aero.downforce_n,
            tc_hi.aero.downforce_n,
            t_lo.max_lat_g,
            t_hi.max_lat_g,
            tc_lo.x0.heave * 1000.0,
            tc_hi.x0.heave * 1000.0
        ),
    );

    let mut rear_cop = PhysicsInputV1::default();
    rear_cop.boundary.speed_kph = 240.0;
    rear_cop.boundary.target_lat_g = 1.8;
    rear_cop.setup.aero_level = 85.0;
    rear_cop.setup.aero_balance = 38.0;

    let mut front_cop = rear_cop.clone();
    front_cop.setup.aero_balance = 48.0;

    let tr = compute_trim(&TrimInput::new(&rear_cop));
    let tf = compute_trim(&TrimInput::new(&front_cop));
    let pitch_shift_deg = (tr.x0.pitch - tf.x0.pitch) * RAD;
    let steer_drop_deg = tr.u0.steer_deg.abs() - tf.u0.steer_deg.abs();
    let c2 = make_check(
        "causal_aero_balance_cop_pitch_and_understeer",
        "causal",
        tr.feasible && tf.feasible && pitch_shift_deg > 0.03 && steer_drop_deg > 0.02,
        steer_drop_deg,
        "forward aero CoP increases nose-down pitch (> 0.03 deg) and reduces understeer (> 0.02 deg less steer)",
        0.02,
        format!(
            "pitch(38%)={:.4}deg pitch(48%)={:.4}deg steer_abs(38%)={:.4}deg steer_abs(48%)={:.4}deg",
            tr.x0.pitch * RAD,
            tf.x0.pitch * RAD,
            tr.u0.steer_deg.abs(),
            tf.u0.steer_deg.abs()
        ),
    );
    [c1, c2]
}

fn check_spring_stiffness_and_cg_height() -> [L2CheckResult; 2] {
    let mut soft = PhysicsInputV1::default();
    soft.setup.torsion_rate_f *= 0.7;
    soft.setup.torsion_rate_r *= 0.7;
    soft.boundary.speed_kph = 240.0;
    soft.boundary.speed_hold = true;

    let mut stiff = PhysicsInputV1::default();
    stiff.setup.torsion_rate_f *= 1.5;
    stiff.setup.torsion_rate_r *= 1.5;
    stiff.boundary.speed_kph = 240.0;
    stiff.boundary.speed_hold = true;

    let s_soft = compute_static(&soft);
    let s_stiff = compute_static(&stiff);
    let t_soft = compute_trim(&TrimInput::new(&soft));
    let t_stiff = compute_trim(&TrimInput::new(&stiff));
    let freq_gain = s_stiff.frequencies.heave - s_soft.frequencies.heave;
    let drop_soft = (s_soft.heave - t_soft.x0.heave) * 1000.0;
    let drop_stiff = (s_stiff.heave - t_stiff.x0.heave) * 1000.0;
    let c1 = make_check(
        "causal_spring_stiffness_frequency_and_aero_drop",
        "causal",
        freq_gain > 1.0 && drop_stiff < drop_soft - 3.0,
        freq_gain,
        "higher torsion bar rate increases heave frequency (> +1 Hz) and reduces aero compression (> 3 mm less drop)",
        1.0,
        format!(
            "f_heave={:.3}Hz->{:.3}Hz aero_drop={drop_soft:.2}mm->{drop_stiff:.2}mm",
            s_soft.frequencies.heave, s_stiff.frequencies.heave
        ),
    );

    let mut low_cg = PhysicsInputV1::default();
    low_cg.setup.cg_height = 0.22;
    low_cg.boundary.speed_kph = 160.0;
    low_cg.boundary.target_lat_g = 1.5;

    let mut high_cg = low_cg.clone();
    high_cg.setup.cg_height = 0.42;

    let (Some((tl, el)), Some((th, eh))) =
        (eval_steady_corner(&low_cg), eval_steady_corner(&high_cg))
    else {
        return [
            c1,
            make_check(
                "causal_cg_height_lateral_load_transfer",
                "causal",
                false,
                f64::MAX,
                "higher cg_height increases total lateral load transfer and body roll",
                0.0,
                "trim failed",
            ),
        ];
    };
    let lt_lo = (el.corners[0].force + el.corners[2].force)
        - (el.corners[1].force + el.corners[3].force);
    let lt_hi = (eh.corners[0].force + eh.corners[2].force)
        - (eh.corners[1].force + eh.corners[3].force);
    let lt_gain = lt_hi - lt_lo;
    let roll_gain_deg = (th.x0.roll.abs() - tl.x0.roll.abs()) * RAD;
    let c2 = make_check(
        "causal_cg_height_lateral_load_transfer",
        "causal",
        lt_gain > 800.0 && roll_gain_deg > 0.1,
        lt_gain,
        "higher cg_height increases cornering lateral load transfer (> +800 N) and body roll (> +0.1 deg)",
        800.0,
        format!(
            "LT(0.22m)={lt_lo:.1}N LT(0.42m)={lt_hi:.1}N gain={lt_gain:.1}N roll_gain={roll_gain_deg:.4}deg"
        ),
    );
    [c1, c2]
}

fn check_friction_spragging_rejection_pair() -> [L2CheckResult; 2] {
    let check_axle = |is_front: bool,
                      check_id: &str,
                      expected_violation_id: &str,
                      corner_idx: usize|
     -> L2CheckResult {
        let mut extreme = PhysicsInputV1::default();
        extreme.boundary.surface_grip = 2.0;
        extreme.setup.tire_compound = TireCompound::C5;
        let rw = extreme.vehicle.wheel_radius;
        if is_front {
            if let Some(f) = retarget_axle_inner_pivots(
                &extreme.vehicle.front_suspension,
                rw,
                [0.0, 0.075, 0.0],
                [0.0, 0.075, 0.0],
                [0.0, 0.075, 0.0],
                [0.0, 0.075, 0.0],
                [0.0, 0.075, 0.0],
            ) {
                extreme.vehicle.front_suspension = f;
            }
        } else if let Some(r) = retarget_axle_inner_pivots(
            &extreme.vehicle.rear_suspension,
            rw,
            [0.0, 0.075, 0.0],
            [0.0, 0.075, 0.0],
            [0.0, 0.075, 0.0],
            [0.0, 0.075, 0.0],
            [0.0, 0.075, 0.0],
        ) {
            extreme.vehicle.rear_suspension = r;
        }
        let assembled = suspension_build_from_spec(&extreme.vehicle, &extreme.setup).is_some();
        let Some((_, kz_est, _, _)) =
            estimate_kinematic_slopes_l2(&extreme.vehicle, &extreme.setup, corner_idx)
        else {
            return make_check(
                check_id,
                "causal",
                false,
                f64::INFINITY,
                "extreme wishbone inclination triggers friction_spragging feasibility rejection (margin > 0.0)",
                0.0,
                "estimate_kinematic_slopes_l2 failed",
            );
        };
        let (feasible, violations) = evaluate_feasibility_only(&extreme);
        let sprag_violation = violations.iter().find(|v| v.id == expected_violation_id);
        let sprag_margin = sprag_violation.map_or(0.0, |v| v.margin);
        let has_sprag = sprag_violation.is_some_and(|v| v.margin.is_finite() && v.margin > 0.0);
        let ids: Vec<String> = violations.iter().map(|v| v.id.clone()).collect();
        make_check(
            check_id,
            "causal",
            assembled && !feasible && has_sprag,
            sprag_margin,
            "extreme wishbone inclination triggers friction_spragging feasibility rejection (margin > 0.0)",
            0.0,
            format!(
                "assembled={assembled} feasible={feasible} sprag_margin={sprag_margin:.4} |k_z|={:.4} violations={ids:?}",
                kz_est.abs()
            ),
        )
    };
    [
        check_axle(
            true,
            "causal_friction_spragging_feasibility_rejection",
            "vehicle.frontSuspension.friction_spragging",
            0,
        ),
        check_axle(
            false,
            "causal_rear_friction_spragging_feasibility_rejection",
            "vehicle.rearSuspension.friction_spragging",
            2,
        ),
    ]
}

pub fn verify() -> L2ConsistencyReport {
    let custom_driver_params = DriverRegulatorParams {
        preview_time_s: 0.40,
        yaw_damping_ratio: 1.15,
        actuator_lag_s: 0.050,
        max_steer_rate_deg_s: 540.0,
        speed_time_constant_s: 0.90,
    };
    let mut asymptotic = Vec::with_capacity(15);
    asymptotic.push(check_static_equilibrium(
        "static_level_equilibrium",
        0.0,
        0.0,
        2.5,
    ));
    asymptotic.push(check_static_equilibrium(
        "static_slope_bank_equilibrium",
        8.0,
        7.0,
        4.0,
    ));
    asymptotic.extend(check_free_vibration_modes());
    asymptotic.push(check_bicycle_asymptotic());
    asymptotic.push(check_trim_to_sim_initial_consistency());
    asymptotic.push(check_markov_zero_excitation_dwell(
        "markov_zero_excitation_dwell_straight_200kph",
        200.0,
        0.0,
        0.0,
    ));
    asymptotic.push(check_markov_zero_excitation_dwell(
        "markov_zero_excitation_dwell_uphill_straight_160kph_6deg",
        160.0,
        0.0,
        6.0,
    ));
    asymptotic.push(check_markov_zero_excitation_dwell(
        "markov_zero_excitation_dwell_downhill_straight_100kph_neg8deg",
        100.0,
        0.0,
        -8.0,
    ));
    asymptotic.push(check_markov_zero_excitation_dwell(
        "markov_zero_excitation_dwell_corner_200kph_1_8g",
        200.0,
        1.8,
        0.0,
    ));
    asymptotic.push(check_driver_zero_error_dwell(
        "driver_f1_zero_error_dwell_straight_200kph",
        200.0,
        0.0,
        DriverRegulatorMode::F1Benchmark,
    ));
    asymptotic.push(check_driver_zero_error_dwell(
        "driver_f1_zero_error_dwell_corner_200kph_1_8g",
        200.0,
        1.8,
        DriverRegulatorMode::F1Benchmark,
    ));
    asymptotic.push(check_driver_zero_error_dwell(
        "driver_custom_zero_error_dwell_straight_200kph",
        200.0,
        0.0,
        DriverRegulatorMode::Custom(custom_driver_params),
    ));
    asymptotic.push(check_driver_zero_error_dwell(
        "driver_custom_zero_error_dwell_corner_200kph_1_8g",
        200.0,
        1.8,
        DriverRegulatorMode::Custom(custom_driver_params),
    ));

    let mut causal = Vec::with_capacity(27);
    causal.extend(check_rc_height_trio());
    causal.extend(check_front_antidive_pair());
    causal.extend(check_rear_antisquat_pair());
    causal.push(check_caster_kpi_steering_jacking());
    causal.push(check_sla_roll_camber_gain());
    causal.extend(check_camber_shim_cornering_and_braking());
    causal.extend(check_ackermann_tradeoff_pair());
    causal.extend(check_arb_suite());
    causal.extend(check_coilover_and_toe());
    causal.push(check_brake_bias_lockup_order());
    causal.extend(check_aero_level_and_cop());
    causal.extend(check_spring_stiffness_and_cg_height());
    causal.extend(check_friction_spragging_rejection_pair());
    causal.push(check_driver_reaction_lag_monotonicity());

    let asymptotic_passed = asymptotic.iter().filter(|c| c.passed).count();
    let causal_passed = causal.iter().filter(|c| c.passed).count();
    let total_checks = asymptotic.len() + causal.len();
    let passed_checks = asymptotic_passed + causal_passed;
    let failed_checks = total_checks - passed_checks;
    let status = if failed_checks == 0 { "pass" } else { "fail" };

    L2ConsistencyReport {
        command: "verify-l2-consistency",
        status,
        summary: L2Summary {
            total_checks,
            passed_checks,
            failed_checks,
            asymptotic_passed,
            asymptotic_total: asymptotic.len(),
            causal_passed,
            causal_total: causal.len(),
        },
        asymptotic,
        causal,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use fs01_physics::config::DEFAULT_SURFACE_GRIP;

    #[test]
    fn modal_extractor_recovers_analytic_damped_sinusoid() {
        let omega_n = 28.5_f64;
        let zeta = 0.18_f64;
        let omega_d = omega_n * (1.0 - zeta * zeta).sqrt();
        let dt = 0.0005;
        let samples: Vec<(f64, f64)> = (0..3000)
            .map(|k| {
                let t = k as f64 * dt;
                let y = 0.002 * (-zeta * omega_n * t).exp() * (omega_d * t).sin();
                (t, y)
            })
            .collect();
        let (est_w, est_z) = extract_modal_omega_zeta(&samples).expect("modal extraction");
        assert!(
            rel_err(est_w, omega_n) < 1e-3,
            "omega_n mismatch: {est_w} vs {omega_n}"
        );
        assert!(
            rel_err(est_z, zeta) < 1e-3,
            "zeta mismatch: {est_z} vs {zeta}"
        );
    }

    #[test]
    fn linear_bicycle_formula_satisfies_exact_neutral_and_understeer_identities() {
        let l = 3.4;
        let a = 1.7;
        let b = 1.7;
        let m = 800.0;
        let v = 30.0;
        let lat_g = 0.05;
        let (k_neutral, beta_neutral) = linear_bicycle_closed_form(&LinearBicycleParams {
            wheelbase: l,
            a_front: a,
            b_rear: b,
            mass: m,
            speed_ms: v,
            lat_g,
            c_alpha_front: 100_000.0,
            c_alpha_rear: 100_000.0,
            camber_thrust_front_n: 0.0,
            camber_thrust_rear_n: 0.0,
        });
        assert!(k_neutral.abs() < 1e-15);
        let expected_beta = (b * lat_g * GRAVITY) / (v * v) - (0.5 * m * GRAVITY * lat_g) / 100_000.0;
        assert!((beta_neutral - expected_beta).abs() < 1e-15);

        let (k_us, _) = linear_bicycle_closed_form(&LinearBicycleParams {
            wheelbase: l,
            a_front: a,
            b_rear: b,
            mass: m,
            speed_ms: v,
            lat_g,
            c_alpha_front: 80_000.0,
            c_alpha_rear: 120_000.0,
            camber_thrust_front_n: 0.0,
            camber_thrust_rear_n: 0.0,
        });
        assert!(k_us > 0.0);
        let (k_os, _) = linear_bicycle_closed_form(&LinearBicycleParams {
            wheelbase: l,
            a_front: a,
            b_rear: b,
            mass: m,
            speed_ms: v,
            lat_g,
            c_alpha_front: 120_000.0,
            c_alpha_rear: 80_000.0,
            camber_thrust_front_n: 0.0,
            camber_thrust_rear_n: 0.0,
        });
        assert!((k_us + k_os).abs() < 1e-15);
    }

    #[test]
    fn m3_tire_helpers_obey_load_flattening_and_camber_efficiency() {
        let cy_light = m3_effective_cy(1000.0, TireCompound::C3, 0.305);
        let cy_heavy = m3_effective_cy(4000.0, TireCompound::C3, 0.305);
        assert!(cy_light > cy_heavy);
        let mu_zero = m3_effective_mu_with_camber(
            TIRE_N_REF,
            DEFAULT_SURFACE_GRIP,
            TireCompound::C3,
            TIRE_WIDTH_REF,
            0.0,
        );
        let mu_tilted = m3_effective_mu_with_camber(
            TIRE_N_REF,
            DEFAULT_SURFACE_GRIP,
            TireCompound::C3,
            TIRE_WIDTH_REF,
            (5.0 * DEG).sin(),
        );
        assert!(mu_zero > mu_tilted);
    }

    #[test]
    fn causal_geometry_builders_preserve_static_assembly_pose() {
        let base = VehicleSpecV1::f1_2026_default();
        let base_pose =
            derive_axle_assembly_pose(&base.front_suspension, base.wheel_radius, 0.0, 0.0)
                .expect("base pose");
        let raised = retarget_axle_inner_pivots(
            &base.front_suspension,
            base.wheel_radius,
            [0.0, 0.04, 0.0],
            [0.0, 0.04, 0.0],
            [0.0, 0.04, 0.0],
            [0.0, 0.04, 0.0],
            [0.0, 0.04, 0.0],
        )
        .expect("retarget");
        let raised_pose =
            derive_axle_assembly_pose(&raised, base.wheel_radius, 0.0, 0.0).expect("raised pose");
        assert!(vec3_dist(base_pose.hub_center, raised_pose.hub_center) < 1e-11);
        assert!((base_pose.static_camber_deg - raised_pose.static_camber_deg).abs() < 1e-9);
        assert!((base_pose.static_toe_deg - raised_pose.static_toe_deg).abs() < 1e-9);
    }

    #[test]
    fn non_finite_error_accumulators_never_swallow_nan() {
        assert_eq!(max_err(0.0, f64::NAN), f64::INFINITY);
        assert_eq!(max_err(f64::NAN, 0.0), f64::INFINITY);
        assert_eq!(max_err(0.1, f64::INFINITY), f64::INFINITY);
        assert_eq!(max_err(0.1, 0.4), 0.4);
        assert!(max_finite(1.0, f64::NAN).is_nan());
        assert!(min_finite(-1.0, f64::NAN).is_nan());
        assert!(m3_effective_cy(f64::NAN, TireCompound::C3, 0.305).is_nan());
        assert!(m3_effective_mu_with_camber(
            TIRE_N_REF,
            DEFAULT_SURFACE_GRIP,
            TireCompound::C3,
            TIRE_WIDTH_REF,
            f64::NAN
        )
        .is_nan());
    }
}
