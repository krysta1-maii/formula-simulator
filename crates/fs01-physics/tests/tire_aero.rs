use fs01_math::{scalar, Quat, Vec3};
use fs01_physics::{
    aero::{config_from_input, evaluate as evaluate_aero},
    config::{PhysicsInputV1, TireCompound, DEFAULT_SURFACE_GRIP},
    feasibility::evaluate_feasibility_only,
    tire::{
        effective_mu, evaluate_corner, peak_force, TireParams, TireStatus, COMPOUNDS, TIRE_N_REF,
        TIRE_V_EPS, TIRE_WIDTH_REF,
    },
};

fn params_for_slip(compound: TireCompound, normal_n: f64, kappa: f64, sigma_y: f64) -> TireParams {
    let v_long = if kappa < 0.0 {
        20.0
    } else {
        20.0 * (1.0 - kappa)
    };
    let v_wheel = if kappa < 0.0 {
        20.0 * (1.0 + kappa)
    } else {
        20.0
    };
    let v_lat = -sigma_y * scalar::js_max(v_long.abs(), 0.8);
    TireParams {
        normal_n,
        surface_grip: DEFAULT_SURFACE_GRIP,
        compound,
        tire_width: TIRE_WIDTH_REF,
        v_patch_x: v_long,
        v_patch_z: v_lat,
        wheel_omega: v_wheel / 0.36,
        wheel_radius: 0.36,
        dt: 0.0,
        braking: kappa < 0.0,
        driving: kappa > 0.0,
        ..TireParams::default()
    }
}

#[test]
fn combined_friction_ellipse_holds_for_1944_legal_states() {
    let slips = [-0.4, -0.2, -0.1, -0.05, 0.0, 0.05, 0.1, 0.2, 0.4];
    let loads = [0.0, 1e-6, 1.0, 500.0, 2000.0, 6000.0];
    let mut checked = 0_u32;
    for compound in COMPOUNDS {
        for normal_n in loads {
            for kappa in slips {
                for sigma_y in slips {
                    let params = params_for_slip(compound, normal_n, kappa, sigma_y);
                    let result = evaluate_corner(&params);
                    let magnitude = scalar::js_hypot2(result.fx, result.fy);
                    assert!(
                        magnitude <= result.f_max,
                        "ellipse exceeded: compound={compound:?} N={normal_n} kappa={kappa} sigmaY={sigma_y} magnitude={magnitude:?} fMax={:?}",
                        result.f_max
                    );
                    assert!(result.usage <= 1.0);
                    if normal_n <= 1e-6 {
                        assert_eq!((result.fx, result.fy, result.f_max), (0.0, 0.0, 0.0));
                        assert_eq!(result.status, TireStatus::Lift);
                    } else {
                        let expected_max =
                            peak_force(normal_n, params.surface_grip, compound, params.tire_width);
                        assert_eq!(result.f_max.to_bits(), expected_max.to_bits());
                    }
                    checked += 1;
                }
            }
        }
    }
    assert_eq!(checked, 1944);
}

#[test]
fn zero_load_resets_relaxation_and_all_contact_forces() {
    for normal_n in [0.0, 1e-6, -10.0, f64::NAN] {
        let result = evaluate_corner(&TireParams {
            normal_n,
            v_patch_x: 30.0,
            v_patch_z: 4.0,
            wheel_omega: 100.0,
            prev_kappa: 1.5,
            prev_sigma_y: -2.0,
            dt: 0.0,
            ..TireParams::default()
        });
        assert_eq!(result.status, TireStatus::Lift);
        assert_eq!(result.next_kappa, 0.0);
        assert_eq!(result.next_sigma_y, 0.0);
        assert_eq!(result.f_max, 0.0);
        assert_eq!((result.fx, result.fy), (0.0, 0.0));
        assert_eq!((result.force_road_x, result.force_road_z), (0.0, 0.0));
        assert_eq!(result.usage, 0.0);
        assert_eq!(result.d_fx_domega, 0.0);
    }
}

#[test]
fn low_speed_regularization_and_zero_alpha_boundaries_are_preserved() {
    let stationary = evaluate_corner(&TireParams {
        normal_n: 2000.0,
        dt: 0.0,
        ..TireParams::default()
    });
    assert_eq!(stationary.v_den_x, TIRE_V_EPS);
    assert_eq!(stationary.kappa_ss, 0.0);
    assert_eq!(stationary.sigma_y_ss, 0.0);
    assert_eq!(stationary.alpha_deg, 0.0);
    assert_eq!(stationary.status, TireStatus::Grip);

    let low_speed = evaluate_corner(&TireParams {
        normal_n: 2000.0,
        v_patch_x: 0.79,
        dt: 0.0,
        ..TireParams::default()
    });
    assert_eq!(low_speed.v_den_x, TIRE_V_EPS);
    assert_eq!(low_speed.kappa_ss, -0.79 / TIRE_V_EPS);
    assert_eq!(low_speed.next_kappa, low_speed.kappa_ss);

    let denominator_boundary = evaluate_corner(&TireParams {
        normal_n: 2000.0,
        v_patch_x: TIRE_V_EPS,
        wheel_omega: TIRE_V_EPS / 0.36,
        dt: 0.0,
        ..TireParams::default()
    });
    assert_eq!(denominator_boundary.v_den_x, TIRE_V_EPS);
    assert_eq!(denominator_boundary.kappa_ss, 0.0);
}

#[test]
fn grip_lift_lock_spin_slide_states_and_status_codes_are_directed() {
    let base = TireParams {
        normal_n: 2000.0,
        dt: 0.0,
        ..TireParams::default()
    };
    let grip = evaluate_corner(&TireParams {
        v_patch_x: 20.0,
        wheel_omega: 20.0 / 0.36,
        ..base
    });
    assert_eq!(grip.status, TireStatus::Grip);

    let lift = evaluate_corner(&TireParams {
        normal_n: 1.0,
        ..base
    });
    assert_eq!(lift.status, TireStatus::Lift);
    assert!(lift.f_max > 0.0, "N=1 uses the status-only LIFT branch");

    let lock = evaluate_corner(&TireParams {
        v_patch_x: 20.0,
        wheel_omega: 0.0,
        braking: true,
        ..base
    });
    assert_eq!(lock.status, TireStatus::Lock);

    let spin = evaluate_corner(&TireParams {
        v_patch_x: 0.0,
        wheel_omega: 20.0 / 0.36,
        driving: true,
        ..base
    });
    assert_eq!(spin.status, TireStatus::Spin);

    let slide = evaluate_corner(&TireParams {
        v_patch_x: 20.0,
        v_patch_z: -20.0,
        wheel_omega: 20.0 / 0.36,
        ..base
    });
    assert_eq!(slide.status, TireStatus::Slide);
    assert!(slide.usage >= 0.90);

    assert_eq!(
        [
            TireStatus::Grip.code(),
            TireStatus::Lift.code(),
            TireStatus::Lock.code(),
            TireStatus::Spin.code(),
            TireStatus::Slide.code(),
        ],
        [0, 1, 2, 3, 4]
    );
}

#[test]
fn all_compounds_keep_load_sensitivity_and_tire_width_reference() {
    for compound in COMPOUNDS {
        let low = effective_mu(500.0, DEFAULT_SURFACE_GRIP, compound, TIRE_WIDTH_REF);
        let high = effective_mu(6000.0, DEFAULT_SURFACE_GRIP, compound, TIRE_WIDTH_REF);
        assert!(low > high, "{compound:?} must lose mu with load");
        let reference = effective_mu(TIRE_N_REF, DEFAULT_SURFACE_GRIP, compound, TIRE_WIDTH_REF);
        let undefined_width = effective_mu(TIRE_N_REF, DEFAULT_SURFACE_GRIP, compound, f64::NAN);
        assert_eq!(reference.to_bits(), undefined_width.to_bits());
        let wide = effective_mu(TIRE_N_REF, DEFAULT_SURFACE_GRIP, compound, 0.50);
        assert!(wide > reference);
    }
}

#[test]
fn calibrated_compounds_match_f1_slick_grip_hierarchy_and_default_feasibility() {
    for &normal_n in &[2000.0, TIRE_N_REF, 5000.0] {
        let mu_inter = effective_mu(normal_n, DEFAULT_SURFACE_GRIP, TireCompound::Inter, TIRE_WIDTH_REF);
        let mu_c1 = effective_mu(normal_n, DEFAULT_SURFACE_GRIP, TireCompound::C1, TIRE_WIDTH_REF);
        let mu_c3 = effective_mu(normal_n, DEFAULT_SURFACE_GRIP, TireCompound::C3, TIRE_WIDTH_REF);
        let mu_c5 = effective_mu(normal_n, DEFAULT_SURFACE_GRIP, TireCompound::C5, TIRE_WIDTH_REF);
        assert!(
            mu_inter < mu_c1 && mu_c1 < mu_c3 && mu_c3 < mu_c5,
            "compound ordering broken at N={normal_n}: Inter={mu_inter}, C1={mu_c1}, C3={mu_c3}, C5={mu_c5}"
        );
        assert!(
            (1.50..=1.80).contains(&mu_c1)
                && (1.60..=1.90).contains(&mu_c3)
                && (1.70..=2.05).contains(&mu_c5),
            "slick effective_mu out of calibrated F1 range at N={normal_n}: C1={mu_c1}, C3={mu_c3}, C5={mu_c5}"
        );
        let ratio = mu_c5 / mu_c1;
        assert!(
            (1.12..=1.15).contains(&ratio),
            "C5/C1 grip ratio out of range at N={normal_n}: {ratio}"
        );
    }

    for compound in COMPOUNDS {
        let mut input = PhysicsInputV1::f1_2026_default();
        input.setup.tire_compound = compound;
        input.boundary.surface_grip = DEFAULT_SURFACE_GRIP;
        let (ok, violations) = evaluate_feasibility_only(&input);
        assert!(
            ok && violations.is_empty(),
            "default F1 2026 setup must remain feasible for {compound:?} at default grip: {violations:?}"
        );
    }

    let mut c5_headroom = PhysicsInputV1::f1_2026_default();
    c5_headroom.setup.tire_compound = TireCompound::C5;
    c5_headroom.boundary.surface_grip = 1.80;
    let (ok_headroom, viol_headroom) = evaluate_feasibility_only(&c5_headroom);
    assert!(
        ok_headroom && viol_headroom.is_empty(),
        "stock F1 2026 C5 must keep positive spragging headroom at surface_grip=1.80: {viol_headroom:?}"
    );

    let mut stiff_front = PhysicsInputV1::f1_2026_default();
    stiff_front.setup.torsion_rate_f = 2180.0;
    stiff_front.setup.damper_rate_f = 3300.0;
    stiff_front.setup.arb_rate_f = 685.0;
    stiff_front.setup.rod_length_delta_mm_f = 1.5;
    stiff_front.setup.bump_stop_gap_f = 44.0;
    stiff_front.setup.brake_bias = 58.5;

    let mut high_df_street = PhysicsInputV1::f1_2026_default();
    high_df_street.setup.aero_level = 95.0;
    high_df_street.setup.aero_balance = 45.5;
    high_df_street.setup.tire_compound = TireCompound::C5;
    high_df_street.setup.torsion_rate_f = 1300.0;
    high_df_street.setup.torsion_rate_r = 1570.0;
    high_df_street.setup.arb_rate_f = 335.0;
    high_df_street.setup.arb_rate_r = 453.0;
    high_df_street.setup.rod_length_delta_mm_f = 1.0;
    high_df_street.setup.rod_length_delta_mm_r = -1.5;

    let mut soft_arb_wet = PhysicsInputV1::f1_2026_default();
    soft_arb_wet.setup.tire_compound = TireCompound::Inter;
    soft_arb_wet.setup.arb_rate_f = 180.0;
    soft_arb_wet.setup.arb_rate_r = 210.0;
    soft_arb_wet.setup.torsion_rate_f = 1165.0;
    soft_arb_wet.setup.torsion_rate_r = 1385.0;
    soft_arb_wet.setup.damper_rate_f = 2070.0;
    soft_arb_wet.setup.damper_rate_r = 15100.0;
    soft_arb_wet.setup.rod_length_delta_mm_f = 3.0;
    soft_arb_wet.setup.rod_length_delta_mm_r = -3.5;
    soft_arb_wet.setup.brake_bias = 53.5;
    soft_arb_wet.setup.aero_level = 82.0;

    let mut low_drag = PhysicsInputV1::f1_2026_default();
    low_drag.vehicle.dry_mass = 760.0;
    low_drag.vehicle.inertia_scale = 0.94;
    low_drag.vehicle.aero_ref_cd_a = 0.95;
    low_drag.setup.front_weight_pct = 46.2;
    low_drag.setup.cg_height = 0.28;
    low_drag.setup.torsion_rate_f = 1820.0;
    low_drag.setup.torsion_rate_r = 2050.0;
    low_drag.setup.aero_level = 35.0;
    low_drag.setup.aero_balance = 43.0;
    low_drag.setup.rod_length_delta_mm_f = -1.5;
    low_drag.setup.rod_length_delta_mm_r = 0.2;

    for (name, preset) in [
        ("builtin-standard-2026", PhysicsInputV1::f1_2026_default()),
        ("builtin-stiff-front-antidive", stiff_front),
        ("builtin-high-df-street", high_df_street),
        ("builtin-soft-arb-wet", soft_arb_wet),
        ("builtin-low-drag-high-speed", low_drag),
    ] {
        let (ok, violations) = evaluate_feasibility_only(&preset);
        assert!(
            ok && violations.is_empty(),
            "builtin preset {name} must be feasible at default grip: {violations:?}"
        );
    }
}

#[test]
fn aero_zero_wing_level_retains_base_drag_and_heave_has_no_airspeed() {
    let mut input = PhysicsInputV1::default();
    input.setup.aero_level = 0.0;
    let config = config_from_input(&input, 3.4);
    assert_eq!(config.cl_a, 0.0);
    assert_eq!(config.cd_a, input.vehicle.aero_ref_cd_a * 0.55);
    let result = evaluate_aero(
        Some(&config),
        Vec3::zero(),
        Quat::identity(),
        Vec3::new(0.1, 0.3, 0.0),
        Vec3::new(60.0, 0.0, 0.0),
    );
    assert_eq!(result.downforce_n, 0.0);
    assert!(result.drag_n > 0.0);
    assert!(result.drag_road.x < 0.0);

    let heave = evaluate_aero(
        Some(&config),
        Vec3::zero(),
        Quat::identity(),
        Vec3::zero(),
        Vec3::new(0.0, 20.0, 0.0),
    );
    assert_eq!(heave.speed, 0.0);
    assert_eq!(heave.q_bar, 0.0);
    assert_eq!(heave.downforce_n, 0.0);
    assert_eq!(heave.drag_n, 0.0);
}

#[test]
fn aero_balance_cop_and_moment_bucket_inputs_keep_their_distinct_roles() {
    let input = PhysicsInputV1::default();
    let config = config_from_input(&input, 3.4);
    assert!((config.cl_a - 2.34).abs() <= 1e-15);
    assert_eq!(config.cd_a, input.vehicle.aero_ref_cd_a * (0.55 + 0.45 * 0.65));
    assert_eq!(config.front_share, 0.44);
    assert_eq!(config.x_cop, (0.44 - 0.5) * 3.4);

    let cg = Vec3::new(0.2, 0.35, -0.1);
    let yaw = Quat::from_axis_angle(Vec3::new(0.0, 1.0, 0.0), 0.3);
    let result = evaluate_aero(
        Some(&config),
        Vec3::new(1.0, 0.2, -0.5),
        yaw,
        cg,
        Vec3::new(60.0, 0.0, 0.0),
    );
    assert!(result.downforce_n > 0.0 && result.drag_n > 0.0);
    assert_eq!(
        result.downforce_road,
        Vec3::new(0.0, -result.downforce_n, 0.0)
    );
    assert!(
        (result.downforce_front_eq_n + result.downforce_rear_eq_n - result.downforce_n).abs()
            <= 1e-12
    );
    let inputs = result.moment_bucket_inputs(cg);
    let downforce = inputs.downforce.expect("positive downforce input");
    let drag = inputs.drag.expect("positive drag input");
    assert_eq!(downforce.point, result.cop_road);
    assert_eq!(downforce.force, result.downforce_road);
    assert_eq!(drag.point, cg);
    assert_eq!(drag.force, result.drag_road);
    assert_eq!(drag.point.sub(cg), Vec3::zero());
}

#[test]
fn disabled_aero_returns_cg_and_zero_force_inputs() {
    let cg = Vec3::new(1.0, 2.0, 3.0);
    let result = evaluate_aero(
        None,
        Vec3::zero(),
        Quat::identity(),
        cg,
        Vec3::new(80.0, 0.0, 0.0),
    );
    assert!(!result.enabled);
    assert_eq!(result.speed, 0.0);
    assert_eq!(result.downforce_n, 0.0);
    assert_eq!(result.drag_n, 0.0);
    assert_eq!(result.cop_road, cg);
    let inputs = result.moment_bucket_inputs(cg);
    assert!(inputs.downforce.is_none() && inputs.drag.is_none());
}
