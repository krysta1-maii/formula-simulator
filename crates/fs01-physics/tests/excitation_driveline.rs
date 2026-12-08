use std::sync::Arc;

use fs01_physics::{
    config::PhysicsInputV1,
    curve::{
        CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1, DriverInputChannelV1, ExcitationDomain,
        ExcitationFunctionsV1, PiecewiseCurveV1, RoadHeightChannelV1, WheelDispatchMode,
    },
    driveline::{
        compute_torques, step_wheel, BrakeDiscThermal, ThermalError, TorqueParams, WheelStepInput,
        BRAKE_DISC_AMBIENT_C,
    },
    dynamics::ProgramRuntime,
};

fn wheel_input(omega: f64) -> WheelStepInput {
    WheelStepInput {
        omega,
        drive_torque: 0.0,
        brake_torque_cap: 0.0,
        tire_fx: -1000.0,
        normal_n: 2500.0,
        wheel_radius: 0.36,
        wheel_inertia: 1.25,
        d_fx_domega: 100.0,
        v_long: 0.0,
        dt: 0.002,
    }
}

#[test]
fn excitation_functions_program_runtime_evaluates_active_and_tail_hold_cleanly() {
    let mut input = PhysicsInputV1::default();
    input.boundary.speed_kph = 144.0;
    input.boundary.speed_hold = true;

    let bump = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.1, y: 0.0 },
            CurveKeyframeV1 { x: 0.3, y: 0.0 },
        ],
        segments: vec![CurveSegmentV1 {
            kind: CurveSegmentKind::Bump,
            amplitude: Some(20.0),
            cycles: None,
            freq_start: None,
            freq_end: None,
        }],
        clamp_outside: Some(false),
    };
    let steer_hold = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.0, y: 0.0 },
            CurveKeyframeV1 { x: 0.2, y: 3.0 },
            CurveKeyframeV1 { x: 0.5, y: 3.0 },
        ],
        segments: vec![
            CurveSegmentV1::new(CurveSegmentKind::Smooth),
            CurveSegmentV1::new(CurveSegmentKind::Linear),
        ],
        clamp_outside: Some(true),
    };
    let exc = Arc::new(ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: 0.5,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Left),
            corners: [Some(bump.clone()), None, Some(bump), None],
        }),
        grip: None,
        aero: None,
        driver: Some(DriverInputChannelV1 {
            steer_deg: Some(steer_hold),
            throttle: None,
            brake: None,
        }),
    });

    assert!(exc.is_valid());
    assert!(exc.has_active_channels());
    let runtime = ProgramRuntime::new(exc, &input);
    assert!((runtime.active_duration_s - 0.5).abs() <= 1e-12);

    let peak = runtime.evaluate(0.2, 3.4);
    assert!(peak.active);
    assert!((peak.road_y[0] - 0.020).abs() <= 1e-9);
    assert_eq!(peak.road_y[1], 0.0);
    assert_eq!(peak.steer_deg, Some(3.0));

    let post = runtime.evaluate(0.75, 3.4);
    assert!(!post.active);
    assert_eq!(post.road_y, [0.0; 4]);
    assert_eq!(post.steer_deg, Some(3.0));
}

#[test]
fn drive_split_speed_hold_and_lsd_stay_bounded() {
    let base = TorqueParams {
        max_drive_torque: 4200.0,
        max_brake_torque: 14000.0,
        brake_bias: 56.0,
        throttle: 1.0,
        brake: 0.0,
        speed_hold: false,
        target_speed_ms: 60.0,
        planar_speed: 30.0,
        body_forward_speed: 30.0,
        trim_throttle: 0.08,
        rear_lateral_slip: 0.02,
        wheel_radius: 0.36,
        wheel_omega: [20.0; 4],
    };
    let equal = compute_torques(&base);
    assert_eq!(equal.drive, [0.0, 0.0, 2100.0, 2100.0]);
    assert_eq!(equal.brake_cap, [0.0; 4]);
    let lsd = compute_torques(&TorqueParams {
        wheel_omega: [20.0, 20.0, 170.0, 190.0],
        ..base
    });
    assert!(lsd.drive[2] > lsd.drive[3]);
    assert!(
        (lsd.drive[2] + lsd.drive[3] - 2.0 * 0.5 * lsd.throttle_eff * 4200.0 * (150.0 / 180.0))
            .abs()
            < 1e-12
    );
    let braking = compute_torques(&TorqueParams {
        brake: 1.0,
        speed_hold: true,
        ..base
    });
    assert_eq!(braking.throttle_eff, 1.0);
    for (actual, expected) in braking
        .brake_cap
        .into_iter()
        .zip([3920.0, 3920.0, 3080.0, 3080.0])
    {
        assert!((actual - expected).abs() < 1e-12);
    }
}

#[test]
fn low_speed_and_brake_arrest_never_reverse_either_sign() {
    let positive = step_wheel(&WheelStepInput {
        omega: 0.01,
        tire_fx: 1000.0,
        ..wheel_input(0.01)
    });
    assert_eq!(positive.omega, 0.0);
    assert!(positive.applied_brake >= 0.0);
    let negative = step_wheel(&WheelStepInput {
        omega: -0.01,
        tire_fx: -1000.0,
        ..wheel_input(-0.01)
    });
    assert_eq!(negative.omega, 0.0);

    for sign in [-1.0, 1.0] {
        let result = step_wheel(&WheelStepInput {
            omega: sign * 0.01,
            tire_fx: 0.0,
            brake_torque_cap: 1000.0,
            ..wheel_input(sign * 0.01)
        });
        assert_eq!(result.omega, 0.0);
        assert!(result.applied_brake >= 0.0 && result.applied_brake < 1000.0);
    }
    let clamped = step_wheel(&WheelStepInput {
        omega: 1000.0,
        drive_torque: 4200.0,
        ..wheel_input(1000.0)
    });
    assert_eq!(clamped.omega, 400.0);
}

#[test]
fn brake_heat_uses_actual_applied_torque_and_is_one_way() {
    let wheel = step_wheel(&WheelStepInput {
        omega: 10.0,
        tire_fx: 0.0,
        brake_torque_cap: 22000.0,
        ..wheel_input(10.0)
    });
    assert!(wheel.applied_brake > 0.0 && wheel.applied_brake <= 22000.0);
    let torque_before = compute_torques(&TorqueParams::default());
    let mut thermal = BrakeDiscThermal::new();
    let applied = [wheel.applied_brake, 0.0, 0.0, 0.0];
    let before = [10.0, 0.0, 0.0, 0.0];
    let after = [wheel.omega, 0.0, 0.0, 0.0];
    let result = thermal
        .step(&applied, &before, &after, 3.0, 4.0, 0.002, true)
        .expect("finite thermal step");
    let expected_power = wheel.applied_brake * 0.5 * (10.0 + wheel.omega.abs());
    assert_eq!(result.heat_power_w[0], expected_power);
    assert_eq!(result.heat_power_w[1], 0.0);
    let h = 8.0 + 2.8 * 5.0_f64.sqrt();
    let expected =
        (20.0 + 0.002 * (expected_power / 900.0 + h * 20.0 / 900.0)) / (1.0 + 0.002 * h / 900.0);
    assert_eq!(result.temperature_c[0].to_bits(), expected.to_bits());
    assert_eq!(compute_torques(&TorqueParams::default()), torque_before);

    let disabled = thermal
        .step(&applied, &before, &after, 3.0, 4.0, 0.002, false)
        .expect("cooling-only step");
    assert_eq!(disabled.heat_power_w, [0.0; 4]);
    thermal.reset();
    let rear = thermal
        .step(
            &[0.0, 0.0, 80.0, 0.0],
            &[0.0, 0.0, -20.0, 0.0],
            &[0.0, 0.0, -10.0, 0.0],
            0.0,
            16.0,
            0.002,
            true,
        )
        .expect("rear thermal step");
    assert_eq!(rear.heat_power_w[2], 1200.0);
    let rear_h = 7.0 + 2.4 * 4.0;
    let rear_expected: f64 =
        (20.0 + 0.002 * (1200.0 / 750.0 + rear_h * 20.0 / 750.0)) / (1.0 + 0.002 * rear_h / 750.0);
    assert_eq!(rear.temperature_c[2].to_bits(), rear_expected.to_bits());
    thermal.reset();
    let locked = thermal
        .step(&[100.0; 4], &[0.0; 4], &[0.0; 4], 0.0, 0.0, 0.002, true)
        .expect("locked wheels only cool");
    assert_eq!(locked.heat_power_w, [0.0; 4]);
    thermal.reset();
    assert_eq!(thermal.temperature_c, [BRAKE_DISC_AMBIENT_C; 4]);
}

#[test]
fn thermal_rejects_nonfinite_without_mutation_and_saturates() {
    let mut thermal = BrakeDiscThermal::new();
    let before = thermal.temperature_c;
    let error = thermal.step(
        &[f64::NAN, 0.0, 0.0, 0.0],
        &[0.0; 4],
        &[0.0; 4],
        0.0,
        0.0,
        0.002,
        true,
    );
    assert_eq!(error, Err(ThermalError::NonFiniteInput));
    assert_eq!(error.expect_err("nonfinite must fail").code(), "E_NUMERICS");
    assert_eq!(thermal.temperature_c, before);

    thermal.temperature_c = [1399.0; 4];
    let saturated = thermal
        .step(&[1e9; 4], &[100.0; 4], &[100.0; 4], 0.0, 0.0, 0.5, true)
        .expect("saturating finite step");
    assert_eq!(saturated.temperature_c, [1400.0; 4]);
    assert!(saturated.heat_power_w.iter().all(|value| value.is_finite()));
    thermal.reset();
    assert_eq!(thermal.temperature_c, [20.0; 4]);
}
