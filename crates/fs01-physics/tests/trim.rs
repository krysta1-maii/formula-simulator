use fs01_physics::{
    config::{MotionClassification, PhysicsInputV1, TireCompound},
    dynamics::{euler_from_quat, Sim, SIM_DT},
    static_solver::compute_static,
    trim::{
        compute_trim, evaluate_residual, invert_tire_kappa, omega_from_kappa, solve_linear,
        TrimInput, TrimLabel, TrimReason, TrimResult,
    },
    Axle,
};

fn dynamic_input(speed_kph: f64, target_lat_g: f64) -> PhysicsInputV1 {
    let mut input = PhysicsInputV1::default();
    input.boundary.speed_kph = speed_kph;
    input.boundary.target_lat_g = target_lat_g;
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
}

#[test]
fn cruise_and_corner_results_satisfy_all_six_residuals() {
    let cruise_input = dynamic_input(150.0, 0.0);
    let cruise = compute_trim(&TrimInput::new(&cruise_input));
    assert!(cruise.feasible);
    assert_eq!(cruise.classification, MotionClassification::Cruise);
    assert_eq!(cruise.limit_label.as_str(), "稳态配平正常");
    assert!((1..=8).contains(&cruise.iterations));
    assert!(residual_at(&cruise_input, &cruise) < 0.5);

    let corner_input = dynamic_input(220.0, 2.0);
    let corner = compute_trim(&TrimInput::new(&corner_input));
    assert!(corner.feasible);
    assert_eq!(corner.classification, MotionClassification::Corner);
    assert_eq!(corner.achieved_lat_g, 2.0);
    assert_eq!(corner.max_lat_g, 2.0);
    assert!(corner.corner_radius_m.is_finite() && corner.corner_radius_m > 100.0);
    assert!(corner.iterations > cruise.iterations);
    assert!(residual_at(&corner_input, &corner) < 2.0);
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
fn tire_inverse_round_trips_pure_and_combined_slip() {
    for sigma_y in [0.0, 0.03, -0.04] {
        for target_ratio in [-0.8, -0.1, 0.05, 0.7] {
            let f_max = 5000.0;
            let cx = 20.5;
            let cy = 19.5;
            let inverse = invert_tire_kappa(target_ratio * f_max, f_max, cx, cy, sigma_y);
            assert!(!inverse.saturated);
            let u = cx * inverse.kappa;
            let b = cy * sigma_y;
            let s = u.hypot(b);
            let actual = (u / s) * s.tanh();
            assert!((actual - target_ratio).abs() < 1e-10);
        }
    }
    assert!(invert_tire_kappa(100.0, 0.0, 20.5, 19.5, 0.0).saturated);
}

#[test]
fn omega_inverse_covers_low_speed_denominator_branches() {
    for v_long in [0.0, -0.4, 0.4, -0.8, 0.8, -10.0, 10.0] {
        for kappa in [-0.2, -0.01, 0.01, 0.2] {
            let omega = omega_from_kappa(v_long, kappa, 0.355);
            assert!(omega.is_finite());
            let wheel_speed = omega * 0.355;
            let denominator = v_long.abs().max(wheel_speed.abs()).max(0.8);
            let actual = (wheel_speed - v_long) / denominator;
            assert!((actual - kappa).abs() <= 1e-10);
        }
    }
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

#[test]
fn cruise_trim_has_bounded_one_second_free_run_drift() {
    let input = dynamic_input(300.0, 0.0);
    let mut sim = Sim::new(input.clone());
    let trim = compute_trim(&TrimInput::new(&input).with_reference(&sim.reference));
    assert!(trim.feasible);
    sim.apply_trim(&trim);
    let speed0 = sim.state.velocity.x.hypot(sim.state.velocity.z);
    let heave0 = sim.reference_point().y;
    let attitude0 = euler_from_quat(sim.state.quaternion);
    for _ in 0..500 {
        sim.step(SIM_DT);
    }
    let speed1 = sim.state.velocity.x.hypot(sim.state.velocity.z);
    let heave1 = sim.reference_point().y;
    let attitude1 = euler_from_quat(sim.state.quaternion);
    let drift = ((speed1 - speed0).abs() / speed0.max(1.0))
        .max((heave1 - heave0).abs())
        .max((attitude1.y - attitude0.y).abs())
        .max((attitude1.z - attitude0.z).abs());
    assert!(sim.flags.finite);
    assert!(drift < 1e-4, "drift={drift}");
}
