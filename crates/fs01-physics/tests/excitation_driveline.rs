use fs01_physics::{
    config::{ExcitationKind, ImpulseKind},
    driveline::{
        compute_torques, step_wheel, BrakeDiscThermal, ThermalError, TorqueParams, WheelStepInput,
        BRAKE_DISC_AMBIENT_C,
    },
    excitation::{
        self, active_excitation, continuous_tile_shift, evaluate, ExcitationRuntime, ImpulseState,
        LoopAction, SIM_IMPULSE_SECONDS,
    },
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
fn every_preset_has_finite_waveforms_and_impulse_windows() {
    for kind in ExcitationKind::ALL {
        let spec = excitation::preset(kind, 0.0);
        let mut time = 0.0;
        while time <= spec.duration + 0.01 {
            let result = evaluate(Some(&spec), time, 3.4);
            assert!(
                result.road_y.iter().all(|value| value.is_finite()),
                "{kind:?}"
            );
            assert!(
                result.road_vel_y.iter().all(|value| value.is_finite()),
                "{kind:?}"
            );
            if let Some(controls) = result.controls {
                assert!(controls.steer_deg.is_finite());
                assert!(controls.throttle.is_finite());
                assert!(controls.brake.is_finite());
            }
            time += 0.01;
        }
        assert!(!active_excitation(Some(&spec), -0.001).is_some());
        assert!(!active_excitation(Some(&spec), spec.duration).is_some());
        if let Some(kind) = spec.params.impulse_kind {
            let impulse = ImpulseState::new(kind, spec.params.scale, 0.0, [-0.153, 0.3, 0.0]);
            assert!(impulse.active(0.0));
            assert!(impulse.active(SIM_IMPULSE_SECONDS - 1e-12));
            assert!(!impulse.active(SIM_IMPULSE_SECONDS));
            assert!(impulse.force_road.iter().all(|value| value.is_finite()));
        }
    }
}

#[test]
fn maneuver_and_impulse_directed_values_match_js() {
    let cases = [
        (
            ExcitationKind::Launch,
            0.3,
            0.0,
            0.5506306451322188,
            0.0,
            false,
        ),
        (
            ExcitationKind::HeavyBrake,
            1.0,
            0.0,
            0.0,
            0.34191415164159916,
            false,
        ),
        (
            ExcitationKind::TrailBrake,
            1.0,
            0.9016000000000002,
            0.0,
            0.22984,
            false,
        ),
        (
            ExcitationKind::StepSteer,
            0.3,
            0.57037037037037,
            0.0,
            0.0,
            true,
        ),
        (
            ExcitationKind::ChicaneFlick,
            1.3,
            -0.6512000000000038,
            0.0,
            0.0,
            true,
        ),
        (
            ExcitationKind::ExitPower,
            1.05,
            2.96,
            0.24000000000000016,
            0.0,
            false,
        ),
        (
            ExcitationKind::AeroHeavyBrake,
            3.0,
            0.0,
            0.0,
            0.1924999999999996,
            false,
        ),
        (ExcitationKind::AeroHighSpeedKerb, 0.23, 0.0, 0.0, 0.0, true),
        (
            ExcitationKind::AeroSlowSteer,
            0.3,
            0.9851851851851845,
            0.0,
            0.0,
            true,
        ),
        (ExcitationKind::AeroFastSteer, 0.5, 1.2, 0.0, 0.0, true),
    ];
    for (kind, time, steer, throttle, brake, speed_hold) in cases {
        let spec = excitation::preset(kind, 0.0);
        let result = evaluate(Some(&spec), time, 3.4);
        let controls = result.controls.expect("maneuver controls");
        assert!((controls.steer_deg - steer).abs() <= 1e-12, "{kind:?}");
        assert!((controls.throttle - throttle).abs() <= 1e-12, "{kind:?}");
        assert!((controls.brake - brake).abs() <= 1e-12, "{kind:?}");
        assert_eq!(controls.speed_hold, speed_hold);
        assert_eq!(result.has_road, kind == ExcitationKind::AeroHighSpeedKerb);
        if kind == ExcitationKind::AeroHighSpeedKerb {
            assert!((result.road_y[0] - 0.007237778423417649).abs() <= 1e-12);
            assert!((result.road_vel_y[0] - -1.7439443101404486).abs() <= 1e-12);
        }
    }

    let cg = [-0.153, 0.3, 0.0];
    let heave = ImpulseState::new(ImpulseKind::Heave, 1.5, 0.0, cg);
    assert_eq!(heave.force_road, [0.0, -10200.0, 0.0]);
    assert!(heave.at_cg);
    assert_eq!(heave.offset, cg);
    let roll = ImpulseState::new(ImpulseKind::Roll, 1.5, 0.0, cg);
    assert_eq!(roll.force_road, [0.0, -6300.0, 0.0]);
    assert_eq!(roll.offset, [0.0, 0.0, 0.90]);
    let pitch = ImpulseState::new(ImpulseKind::Pitch, 1.5, 0.0, cg);
    assert_eq!(pitch.force_road, [0.0, -9300.0, 0.0]);
    assert_eq!(pitch.offset, [0.95, 0.0, 0.0]);
}

#[test]
fn continuous_reset_and_impulse_loop_boundaries_match_runtime_rules() {
    let mut road = excitation::preset(ExcitationKind::KerbStrike, 0.0);
    road.r#loop = true;
    let mut runtime = ExcitationRuntime::new(road, 0.0, [0.0; 3]);
    assert_eq!(runtime.advance_loop(2.399_999, [0.0; 3]), None);
    assert_eq!(
        runtime.advance_loop(2.4, [0.0; 3]),
        Some(LoopAction::Continuous)
    );
    assert_eq!(runtime.spec.start_time, 2.4);
    assert_eq!(runtime.spec.cycle_count, 2);
    runtime.on_time_advanced(4.2);
    assert!(runtime.tail_entered);

    let mut reset = excitation::preset(ExcitationKind::HeavyBrake, 0.0);
    reset.r#loop = true;
    let mut reset_runtime = ExcitationRuntime::new(reset, 0.0, [0.0; 3]);
    assert_eq!(
        reset_runtime.advance_loop(4.9, [0.0; 3]),
        Some(LoopAction::ResetRequired)
    );
    assert_eq!(reset_runtime.spec.cycle_count, 1);
    let single = ExcitationRuntime::new(
        excitation::preset(ExcitationKind::HeavyBrake, 0.0),
        0.0,
        [0.0; 3],
    );
    assert!(!single.should_stop(4.499));
    assert!(single.should_stop(4.5));

    let mut impulse = excitation::preset(ExcitationKind::ImpulseHeave, 0.0);
    impulse.r#loop = true;
    let mut impulse_runtime = ExcitationRuntime::new(impulse, 0.0, [-0.153, 0.3, 0.0]);
    assert!(impulse_runtime.active_impulse(0.0).is_some());
    impulse_runtime.on_time_advanced(0.12);
    assert!(impulse_runtime.impulse.is_none());
    assert!(impulse_runtime.tail_entered);
    assert_eq!(
        impulse_runtime.advance_loop(1.52, [-0.153, 0.3, 0.0]),
        Some(LoopAction::Continuous)
    );
    assert_eq!(impulse_runtime.spec.cycle_count, 2);
    assert_eq!(
        impulse_runtime.impulse.expect("restarted impulse").until,
        1.52 + SIM_IMPULSE_SECONDS
    );
    assert!(!impulse_runtime.tail_entered);

    assert_eq!(continuous_tile_shift(2500.0, -37.0, true), [2500.0, -20.0]);
    assert_eq!(continuous_tile_shift(2500.0, -37.0, false), [0.0, 0.0]);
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
