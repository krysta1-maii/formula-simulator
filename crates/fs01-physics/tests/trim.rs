use fs01_physics::{
    aero,
    config::{MotionClassification, PhysicsInputV1, TireCompound},
    dynamics::{
        euler_from_quat, evaluate_markov_derivatives_into, quat_from_euler, rotate, rotate_inverse,
        Evaluation, MarkovDerivatives, MarkovState, Sim, StepOverride, SIM_DT,
    },
    static_solver::compute_static,
    trim::{
        compute_trim, evaluate_residual, solve_linear, ActuatorCommand, InitialOperatingMode,
        LimitingAxle, TrimInput, TrimLabel, TrimReason, TrimResult,
    },
    Axle,
};
use fs01_math::Vec3;

fn dynamic_input(speed_kph: f64, target_lat_g: f64) -> PhysicsInputV1 {
    let mut input = PhysicsInputV1::default();
    input.boundary.speed_kph = speed_kph;
    input.boundary.target_lat_g = target_lat_g;
    input.boundary.speed_hold = target_lat_g.abs() <= 1e-9;
    input
}

fn residual_at(input: &PhysicsInputV1, result: &TrimResult) -> f64 {
    let reference = compute_static(input);
    let z = [
        result.x0.heave,
        result.x0.pitch,
        result.x0.roll,
        result.x0.beta_rad,
        result.u0.rack_shift,
        result.u0.throttle,
    ];
    evaluate_residual(
        &TrimInput::new(input).with_reference(&reference),
        result.speed_kph / 3.6,
        result.x0.yaw_rate,
        z,
        result.classification == MotionClassification::Corner,
    )
    .into_iter()
    .fold(0.0, |current, value| current.max(value.abs()))
}

#[test]
fn static_trim_preserves_pose_and_reference_lengths() {
    let input = PhysicsInputV1::default();
    let reference = compute_static(&input);
    let before = reference.spring_design.map(|row| row.ref_length);
    let result = compute_trim(&TrimInput::new(&input).with_reference(&reference));
    assert!(result.feasible);
    assert_eq!(result.classification, MotionClassification::Static);
    assert_eq!(result.limit_label.as_str(), "静止平衡");
    assert_eq!(result.speed_kph, 0.0);
    assert_eq!(result.x0.heave, reference.heave);
    assert_eq!(result.x0.pitch, reference.pitch);
    assert_eq!(result.x0.roll, reference.roll);
    assert_eq!(result.x0.wheel_omega, [0.0; 4]);
    assert_eq!(reference.spring_design.map(|row| row.ref_length), before);
    let eq = result.equilibrium.expect("static equilibrium");
    assert_eq!(eq.u0, ActuatorCommand::default());
    assert_eq!(eq.speed_ms, 0.0);
    assert_eq!(eq.curvature_inv_m, 0.0);
}

#[test]
fn cruise_and_corner_results_satisfy_all_six_residuals() {
    let cruise_input = dynamic_input(150.0, 0.0);
    let cruise = compute_trim(&TrimInput::new(&cruise_input));
    assert!(cruise.feasible);
    assert_eq!(cruise.classification, MotionClassification::Cruise);
    assert_eq!(cruise.limit_label.as_str(), "稳态配平正常");
    assert!(
        (1..=8).contains(&cruise.iterations),
        "cruise iters={} res={:.3e} z={:?} feasible={}",
        cruise.iterations,
        cruise.residual,
        [cruise.x0.heave, cruise.x0.pitch, cruise.x0.roll, cruise.u0.throttle],
        cruise.feasible
    );
    assert!(residual_at(&cruise_input, &cruise) < 1e-9);
    let cruise_eq = cruise.equilibrium.expect("cruise equilibrium");
    assert!(cruise_eq.u0.throttle > 0.0);
    assert!(cruise_eq.yaw_rate_per_rack_rad_s_m > 10.0);
    assert_eq!(cruise_eq.curvature_inv_m, 0.0);

    let corner_input = dynamic_input(220.0, 2.0);
    let corner = compute_trim(&TrimInput::new(&corner_input));
    assert!(corner.feasible);
    assert_eq!(corner.classification, MotionClassification::Corner);
    assert_eq!(corner.achieved_lat_g, 2.0);
    assert_eq!(corner.max_lat_g, 2.0);
    assert!(corner.corner_radius_m.is_finite() && corner.corner_radius_m > 100.0);
    assert!(corner.iterations > cruise.iterations);
    assert!(residual_at(&corner_input, &corner) < 1e-9);
    let corner_eq = corner.equilibrium.expect("corner equilibrium");
    assert!(corner_eq.u0.throttle > 0.0);
    assert!(corner_eq.u0.rack_shift_m < 0.0);
    assert!(corner_eq.yaw_rate_per_rack_rad_s_m > 10.0);
    assert!((corner_eq.curvature_inv_m * corner_eq.speed_ms - corner.x0.yaw_rate).abs() < 1e-14);
}

#[test]
fn operating_mode_straight_coasting_zeroes_u0_throttle_and_decelerates_naturally() {
    let mut coast_input = PhysicsInputV1::default();
    coast_input.boundary.speed_kph = 200.0;
    coast_input.boundary.speed_hold = false;
    assert_eq!(
        InitialOperatingMode::from_boundary(&coast_input.boundary),
        InitialOperatingMode::Straight {
            speed_kph: 200.0,
            slope_deg: 0.0,
            hold_cruise_pedal: false,
        }
    );
    let trim = compute_trim(&TrimInput::new(&coast_input));
    assert!(
        trim.feasible,
        "infeasible speed={} lat_g={} reason={:?} res={:.3e} iters={} label={} z={:?} omegas={:?}",
        trim.speed_kph,
        trim.target_lat_g,
        trim.reason,
        trim.residual,
        trim.iterations,
        trim.limit_label.as_str(),
        [trim.x0.heave, trim.x0.pitch, trim.x0.roll, trim.x0.beta_rad, trim.u0.rack_shift, trim.u0.throttle],
        trim.x0.wheel_omega
    );
    assert_eq!(trim.u0.throttle, 0.0);
    let eq = trim.equilibrium.expect("coast equilibrium");
    assert_eq!(eq.u0.throttle, 0.0);
    assert_eq!(eq.u0.brake, 0.0);
    assert_eq!(eq.u0.rack_shift_m, 0.0);

    let mut sim = Sim::new(coast_input);
    let v0 = sim.state.velocity.x;
    sim.run_for(0.5, SIM_DT);
    assert!(sim.flags.finite);
    assert!(sim.state.velocity.x < v0 - 0.5);
}

#[test]
fn over_envelope_and_unsupported_inputs_return_safe_states() {
    let mut corner = dynamic_input(140.0, 4.2);
    corner.setup.arb_rate_f = 900.0;
    corner.setup.arb_rate_r = 0.0;
    corner.setup.aero_balance = 38.0;
    corner.setup.front_weight_pct = 48.0;
    corner.setup.tire_compound = TireCompound::C1;
    let limited = compute_trim(&TrimInput::new(&corner));
    assert!(!limited.feasible);
    assert_eq!(limited.reason, Some(TrimReason::Grip));
    assert_eq!(limited.limit_axle, Some(Axle::Front));
    assert!(limited.equilibrium.is_none());
    let exc = limited.limit_exceeded.expect("structured limit exceeded");
    assert_eq!(exc.requested_lat_g, 4.2);
    assert_eq!(exc.limiting_axle, LimitingAxle::Front);
    assert!((exc.max_achievable_lat_g - limited.max_lat_g).abs() < 1e-12);
    assert!(
        limited.limit_label.as_str().starts_with("推头饱和（前轴先达抓地极限）"),
        "label={}",
        limited.limit_label.as_str()
    );
    assert!(limited.max_lat_g > 0.0 && limited.max_lat_g < corner.boundary.target_lat_g);
    assert!(limited.achieved_lat_g.abs() <= limited.max_lat_g);
    assert!(limited.residual.is_finite());

    let mut unsupported = dynamic_input(180.0, 0.0);
    unsupported.boundary.slope_deg = 5.0;
    let result = compute_trim(&TrimInput::new(&unsupported));
    assert!(!result.feasible);
    assert_eq!(result.reason, Some(TrimReason::Unsupported));
    assert_eq!(result.limit_axle, None);
    assert_eq!(
        result.limit_label.as_str(),
        "直道巡航仅支持零坡度、零横坡且横向质心居中的平路（坡度=5.000°）"
    );
    assert!(result.x0.wheel_omega.into_iter().all(f64::is_finite));

    let mut unsupported_corner = dynamic_input(180.0, 1.0);
    unsupported_corner.boundary.slope_deg = 5.0;
    assert_eq!(
        compute_trim(&TrimInput::new(&unsupported_corner))
            .limit_label
            .as_str(),
        "定弯稳态配平仅支持零坡度、零横坡的水平路面（坡度=5.000°）"
    );
}

#[test]
fn linear_solver_pivots_and_rejects_singular_matrices() {
    let solved = solve_linear([[0.0, 2.0], [1.0, 3.0]], [4.0, 7.0]).unwrap();
    assert!((solved[0] - 1.0).abs() < 1e-15);
    assert!((solved[1] - 2.0).abs() < 1e-15);
    assert_eq!(solve_linear([[0.0, 0.0], [0.0, 0.0]], [1.0, 2.0]), None);
}

#[test]
fn trim_labels_preserve_utf8_and_fail_explicitly_on_overflow() {
    fn assert_copy<T: Copy>() {}
    assert_copy::<TrimResult>();
    assert_copy::<TrimLabel>();

    let maximum = format!("{}a", "测".repeat(85));
    assert_eq!(maximum.len(), TrimLabel::CAPACITY);
    let label = TrimLabel::try_from_str(maximum.as_str()).unwrap();
    assert_eq!(label.as_str(), maximum);
    assert_eq!(label.len(), TrimLabel::CAPACITY);
    assert!(!label.is_empty());

    let mut overflow = maximum.clone();
    overflow.push('a');
    assert_eq!(overflow.len(), TrimLabel::CAPACITY + 1);
    assert!(TrimLabel::try_from_str(overflow.as_str()).is_err());

    #[cfg(feature = "std")]
    {
        let label_std = TrimLabel::try_from(maximum.as_str()).unwrap();
        assert_eq!(label_std.to_string(), maximum);
        let formatted = TrimLabel::try_from_fmt(format_args!("{maximum}")).unwrap();
        assert_eq!(formatted, label_std);
        assert!(TrimLabel::try_from(overflow.as_str()).is_err());
        assert!(TrimLabel::try_from_fmt(format_args!("{overflow}")).is_err());
    }
}

fn assert_markov_1000_step_zero_drift(input: PhysicsInputV1) {
    let mut sim_none = Sim::new(input.clone());
    let trim = compute_trim(&TrimInput::new(&input).with_reference(&sim_none.reference));
    assert!(
        trim.feasible,
        "infeasible speed={} lat_g={} reason={:?} res={:.3e} label={}",
        trim.speed_kph,
        trim.target_lat_g,
        trim.reason,
        trim.residual,
        trim.limit_label.as_str()
    );
    let eq = trim.equilibrium.expect("feasible equilibrium");
    let aero_cfg = aero::config_from_axles(
        &sim_none.reference.input,
        sim_none.reference.dims.x_r,
        sim_none.reference.dims.l,
    );
    let q0 = quat_from_euler(0.0, eq.x0.pitch, eq.x0.roll);
    let state0 = MarkovState {
        heave: eq.x0.heave,
        pitch: eq.x0.pitch,
        roll: eq.x0.roll,
        velocity: Vec3::new(
            eq.speed_ms * eq.x0.beta_rad.cos(),
            0.0,
            eq.speed_ms * eq.x0.beta_rad.sin(),
        ),
        omega_body: rotate_inverse(q0, Vec3::new(0.0, eq.x0.yaw_rate, 0.0)),
        wheel_omega: eq.x0.wheel_omega,
    };
    let mut deriv = MarkovDerivatives::default();
    let mut seeds = [None; 4];
    evaluate_markov_derivatives_into(
        &sim_none.reference,
        &aero_cfg,
        &state0,
        eq.u0,
        &mut seeds,
        &mut deriv,
    );
    let max_chassis_d = deriv
        .accel_excess
        .x
        .abs()
        .max(deriv.accel_excess.y.abs())
        .max(deriv.accel_excess.z.abs())
        .max(deriv.alpha_body.x.abs())
        .max(deriv.alpha_body.y.abs())
        .max(deriv.alpha_body.z.abs());
    let max_wheel_d = deriv
        .wheel_omega_dot
        .iter()
        .fold(0.0_f64, |m, v| m.max(v.abs()));
    assert!(
        max_chassis_d < 1e-12 && max_wheel_d < 2e-11,
        "speed={} lat_g={} chassis_d={max_chassis_d:.3e} wheel_d={max_wheel_d:.3e} acc={:?} alpha={:?} wdot={:?}",
        input.boundary.speed_kph,
        input.boundary.target_lat_g,
        deriv.accel_excess,
        deriv.alpha_body,
        deriv.wheel_omega_dot,
    );

    sim_none.apply_trim(&trim);
    let mut sim_zero = sim_none.clone();
    let zero_ov = StepOverride {
        steer_deg: Some(0.0),
        throttle: Some(0.0),
        brake: Some(0.0),
        ..StepOverride::default()
    };

    let y0 = sim_none.reference_point().y;
    let e0 = euler_from_quat(sim_none.state.quaternion);
    let v_long0 = eq.speed_ms * eq.x0.beta_rad.cos();
    let v_lat0 = eq.speed_ms * eq.x0.beta_rad.sin();
    let r0 = eq.x0.yaw_rate;
    let om0 = sim_none.state.wheel_omega;

    let mut eval_none = Evaluation::default();
    let mut eval_zero = Evaluation::default();
    let mut max_drift = 0.0_f64;
    let mut max_which = ("", 0usize);

    for step_idx in 0..1000 {
        sim_none.step_into(SIM_DT, &mut eval_none);
        sim_zero.step_with_override_into(SIM_DT, Some(zero_ov), &mut eval_zero);

        assert_eq!(
            sim_none.state.position.y.to_bits(),
            sim_zero.state.position.y.to_bits()
        );
        assert_eq!(
            sim_none.state.velocity.x.to_bits(),
            sim_zero.state.velocity.x.to_bits()
        );
        assert_eq!(
            sim_none.state.velocity.z.to_bits(),
            sim_zero.state.velocity.z.to_bits()
        );
        assert_eq!(
            sim_none.rack_shift.to_bits(),
            sim_zero.rack_shift.to_bits()
        );
        for i in 0..4 {
            assert_eq!(
                sim_none.state.wheel_omega[i].to_bits(),
                sim_zero.state.wheel_omega[i].to_bits()
            );
        }

        let y = sim_none.reference_point().y;
        let e = euler_from_quat(sim_none.state.quaternion);
        let q = sim_none.state.quaternion;
        let omega_road = rotate(q, sim_none.state.omega_body);
        let speed = sim_none.state.velocity.x.hypot(sim_none.state.velocity.z);
        let mut fwd_x = 1.0 - 2.0 * (q.y * q.y + q.z * q.z);
        let mut fwd_z = 2.0 * (q.x * q.z - q.w * q.y);
        let fwd_len = fwd_x.hypot(fwd_z);
        fwd_x /= fwd_len;
        fwd_z /= fwd_len;
        let v_long = sim_none.state.velocity.x * fwd_x + sim_none.state.velocity.z * fwd_z;
        let v_lat = sim_none.state.velocity.x * (-fwd_z) + sim_none.state.velocity.z * fwd_x;

        let checks = [
            ("y", (y - y0).abs()),
            ("pitch", (e.y - e0.y).abs()),
            ("roll", (e.z - e0.z).abs()),
            ("v_long", (v_long - v_long0).abs()),
            ("v_lat", (v_lat - v_lat0).abs()),
            ("speed", (speed - eq.speed_ms).abs()),
            ("yaw_rate", (omega_road.y - r0).abs()),
            ("w0", (sim_none.state.wheel_omega[0] - om0[0]).abs()),
            ("w1", (sim_none.state.wheel_omega[1] - om0[1]).abs()),
            ("w2", (sim_none.state.wheel_omega[2] - om0[2]).abs()),
            ("w3", (sim_none.state.wheel_omega[3] - om0[3]).abs()),
        ];
        for (name, val) in checks {
            if val > max_drift {
                max_drift = val;
                max_which = (name, step_idx);
            }
        }
    }
    assert!(sim_none.flags.finite);
    assert!(
        max_drift < 1e-12,
        "speed={} lat_g={} 1000-step max_drift={max_drift:.3e} ({}@{}) trim_res={:.3e}",
        input.boundary.speed_kph,
        input.boundary.target_lat_g,
        max_which.0,
        max_which.1,
        trim.residual,
    );
}

#[test]
fn cruise_and_corner_trim_have_sub_1e12_1000_step_drift_and_none_zero_equivalence() {
    assert_markov_1000_step_zero_drift(dynamic_input(200.0, 0.0));
    assert_markov_1000_step_zero_drift(dynamic_input(200.0, 1.8));
    assert_markov_1000_step_zero_drift(dynamic_input(300.0, 0.0));
}
