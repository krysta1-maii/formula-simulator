use fs01_math::{Quat, Vec3};
use fs01_physics::{
    config::{
        ActuationMode, BoundaryConditionV1, DriverModeV1, DriverSpecV1, PhysicsInputV1, SetupV1,
        VehicleSpecV1, RAD,
    },
    curve::{
        CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1, DriverInputChannelV1, ExcitationDomain,
        ExcitationFunctionsV1, PiecewiseCurveV1, RoadHeightChannelV1, WheelDispatchMode,
    },
    driver::DriverRegulatorParams,
    dynamics::{Evaluation, Sim, SIM_DT},
    episode::{
        decode_replay_v6_to_episode_bundle, encode_episode_bundle_binary,
        export_episode_replay_v6, solve_episode_bundle, solve_episode_bundle_parallel,
        EpisodeSolveRequest, EpisodeTerminationKind, EpisodeTrackSpec,
        EPISODE_BUNDLE_FLAG_IMPORTED_FILE, EPISODE_BUNDLE_MAGIC, EPISODE_BUNDLE_VERSION,
    },
    feasibility::{
        evaluate_feasibility_and_slices, evaluate_feasibility_only, FeasibilityEvalRequest,
        ParameterRangeSpecV1,
    },
    replay::{
        physics_input_hash_hex, unwrap_fs01_replay_v6, wrap_fs01_replay_v6, FS01_REPLAY_MAGIC,
    },
    static_solver::{compute_static, try_compute_static},
    suspension::{
        derive_axle_assembly_pose, solve_corner, suspension_build_from_spec, wheel_steer,
    },
    telemetry::TELEMETRY_SAMPLE_SCALAR_COUNT,
};
use serde::Serialize;
use sha2::{Digest, Sha256};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct V11CanonicalVerifyReport {
    pub command: &'static str,
    pub status: &'static str,
    pub checks_passed: usize,
    pub suspension_modes_checked: usize,
    pub camber_shim_max_err_m: f64,
    pub tie_rod_toe_shift_deg: f64,
    pub unassemblable_rejected: bool,
    pub curve_kinds_checked: usize,
    pub distance_x_early_stop_latched: bool,
    pub feasibility_invariants_passed: usize,
    pub steady_corner_settling_s: f64,
    pub multi_track_aligned_samples: usize,
    pub replay_v6_roundtrip_samples: usize,
    pub replay_malformed_cases_rejected: usize,
    pub cross_run_bit_exact: bool,
    pub canonical_digest_sha256: String,
}

fn require(condition: bool, message: impl Into<String>) -> Result<(), String> {
    if condition {
        Ok(())
    } else {
        Err(message.into())
    }
}

fn vec3_dist(a: Vec3, b: Vec3) -> f64 {
    let dx = a.x - b.x;
    let dy = a.y - b.y;
    let dz = a.z - b.z;
    (dx * dx + dy * dy + dz * dz).sqrt()
}

fn check_five_link_suspension() -> Result<(usize, f64, f64, bool), String> {
    let modes = [
        (ActuationMode::Pushrod, ActuationMode::Pullrod),
        (ActuationMode::Pullrod, ActuationMode::Pullrod),
        (ActuationMode::Pushrod, ActuationMode::Pushrod),
        (ActuationMode::Pullrod, ActuationMode::Pushrod),
    ];
    let travel_samples = [-0.045, -0.022, 0.0, 0.022, 0.045];
    let default_setup = SetupV1::f1_2026_default();

    for (front_mode, rear_mode) in modes {
        let mut vehicle = VehicleSpecV1::f1_2026_default();
        vehicle.front_suspension.cartridge.actuation_mode = front_mode;
        vehicle.rear_suspension.cartridge.actuation_mode = rear_mode;

        let (geom, derived) = suspension_build_from_spec(&vehicle, &default_setup).ok_or_else(
            || {
                format!(
                    "suspension_build_from_spec failed for ({front_mode:?}, {rear_mode:?})"
                )
            },
        )?;
        require(
            derived.wheelbase > 3.0 && derived.track_front > 1.4 && derived.track_rear > 1.4,
            "derived chassis dimensions out of range",
        )?;

        for corner_idx in [0_usize, 2_usize] {
            let corner = &geom.corners[corner_idx];
            for &h in &travel_samples {
                let sol = solve_corner(
                    corner,
                    Vec3::new(0.0, h, 0.0),
                    Quat::identity(),
                    0.0,
                    None,
                    true,
                    0.0,
                );
                require(
                    sol.ok && sol.converged && sol.motion_ratio_ok,
                    format!(
                        "corner {corner_idx} travel {h} failed for ({front_mode:?}, {rear_mode:?})"
                    ),
                )?;
                let mr = sol.motion_ratio.ok_or_else(|| "missing motion ratio".to_owned())?;
                require(
                    mr > 0.1 && mr.is_finite(),
                    format!("non-positive motion ratio {mr} for ({front_mode:?}, {rear_mode:?})"),
                )?;
            }
        }

        let mut input = PhysicsInputV1::f1_2026_default();
        input.vehicle = vehicle;
        let (feasible, violations) = evaluate_feasibility_only(&input);
        require(
            feasible,
            format!(
                "actuation mode ({front_mode:?}, {rear_mode:?}) not feasible: {:?}",
                violations
            ),
        )?;
    }

    let vehicle = VehicleSpecV1::f1_2026_default();
    let base_setup = SetupV1::f1_2026_default();
    let mut shimmed_setup = base_setup;
    shimmed_setup.camber_shim_deg_f = -2.5;
    shimmed_setup.camber_shim_deg_r = -1.5;

    let (base_geom, _) = suspension_build_from_spec(&vehicle, &base_setup)
        .ok_or_else(|| "base suspension failed to build".to_owned())?;
    let (shim_geom, _) = suspension_build_from_spec(&vehicle, &shimmed_setup)
        .ok_or_else(|| "shimmed suspension failed to build".to_owned())?;
    let base_pose = derive_axle_assembly_pose(&vehicle.front_suspension, vehicle.wheel_radius, 0.0, 0.0)
        .ok_or_else(|| "base pose failed".to_owned())?;
    let shim_pose =
        derive_axle_assembly_pose(&vehicle.front_suspension, vehicle.wheel_radius, 0.0, -2.5)
            .ok_or_else(|| "shimmed pose failed".to_owned())?;

    let base_cos = (1.0 - base_pose.wheel_axis.y * base_pose.wheel_axis.y).max(0.0).sqrt();
    let shim_cos = (1.0 - shim_pose.wheel_axis.y * shim_pose.wheel_axis.y).max(0.0).sqrt();
    let mut max_err = (base_pose.hub_center.y - vehicle.wheel_radius * base_cos)
        .abs()
        .max((shim_pose.hub_center.y - vehicle.wheel_radius * shim_cos).abs())
        .max(
            (vec3_dist(
                base_pose.lower_ball_joint_chassis,
                base_pose.upper_ball_joint_chassis,
            ) - vec3_dist(
                shim_pose.lower_ball_joint_chassis,
                shim_pose.upper_ball_joint_chassis,
            ))
            .abs(),
        )
        .max(
            (vec3_dist(
                base_pose.lower_ball_joint_chassis,
                base_pose.rod_outer_mount_chassis,
            ) - vec3_dist(
                shim_pose.lower_ball_joint_chassis,
                shim_pose.rod_outer_mount_chassis,
            ))
            .abs(),
        )
        .max(
            (vec3_dist(
                base_pose.lower_ball_joint_chassis,
                base_pose.tie_rod_ball_joint_chassis,
            ) - vec3_dist(
                shim_pose.lower_ball_joint_chassis,
                shim_pose.tie_rod_ball_joint_chassis,
            ))
            .abs(),
        );
    for idx in 0..4 {
        let a = &base_geom.corners[idx];
        let b = &shim_geom.corners[idx];
        max_err = max_err
            .max((a.design.tie0 - b.design.tie0).abs())
            .max((a.design.push_len0 - b.design.push_len0).abs());
        let sol = solve_corner(b, Vec3::zero(), Quat::identity(), 0.0, None, true, 0.0);
        require(
            sol.ok
                && sol.converged
                && sol.error < 1e-12
                && sol.th_l.abs().max(sol.th_u.abs()).max(sol.spin.abs()) < 1e-12
                && sol.contact_road.y.abs() < 1e-12,
            format!("shimmed zero-travel closure failed at corner {idx}"),
        )?;
    }
    require(
        max_err <= 1e-12,
        format!("camber shim distorted rigid upright or tilted-disk geometry by {max_err} m"),
    )?;
    let camber_delta_deg =
        (shim_geom.corners[1].static_camber_rad - base_geom.corners[1].static_camber_rad) * RAD;
    require(
        (camber_delta_deg.abs() - 2.5).abs() < 0.15,
        format!("expected ~2.5 deg camber delta, got {camber_delta_deg}"),
    )?;

    let mut tie_setup = base_setup;
    tie_setup.tie_rod_delta_mm_f = 3.0;
    let (tie_geom, _) = suspension_build_from_spec(&vehicle, &tie_setup)
        .ok_or_else(|| "tie-rod delta suspension failed".to_owned())?;
    let base_sol = solve_corner(
        &base_geom.corners[1],
        Vec3::zero(),
        Quat::identity(),
        0.0,
        None,
        true,
        0.0,
    );
    let tie_sol = solve_corner(
        &tie_geom.corners[1],
        Vec3::zero(),
        Quat::identity(),
        0.0,
        None,
        true,
        0.0,
    );
    require(base_sol.ok && tie_sol.ok, "tie-rod corner solve failed")?;
    let toe_shift_deg = (wheel_steer(tie_sol.wheel_quat) - wheel_steer(base_sol.wheel_quat)) * RAD;
    require(
        toe_shift_deg.abs() > 0.05,
        format!("tie-rod turnbuckle produced insufficient toe shift: {toe_shift_deg} deg"),
    )?;

    let mut bad_triangle = PhysicsInputV1::f1_2026_default();
    bad_triangle.vehicle.front_suspension.lower_front_len = 0.05;
    require(
        suspension_build_from_spec(&bad_triangle.vehicle, &bad_triangle.setup).is_none(),
        "impossible wishbone triangle must return None",
    )?;
    require(
        try_compute_static(&bad_triangle).is_none(),
        "try_compute_static must return None for impossible wishbone",
    )?;
    require(
        !compute_static(&bad_triangle).assembly_ok,
        "compute_static must set assembly_ok=false for impossible wishbone",
    )?;

    let mut bad_rod = PhysicsInputV1::f1_2026_default();
    bad_rod.vehicle.front_suspension.rod_length = 0.05;
    require(
        suspension_build_from_spec(&bad_rod.vehicle, &bad_rod.setup).is_none(),
        "unreachable rod_length must fail rocker angle closure explicitly",
    )?;

    Ok((modes.len(), max_err, toe_shift_deg.abs(), true))
}

fn check_curves_and_distance_x_early_stop() -> Result<(usize, bool), String> {
    let curves = [
        PiecewiseCurveV1::linear(0.0, 0.0, 1.0, 10.0),
        PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.0, y: 0.0 },
                CurveKeyframeV1 { x: 1.0, y: 5.0 },
            ],
            segments: vec![CurveSegmentV1::new(CurveSegmentKind::Smooth)],
            clamp_outside: Some(true),
        },
        PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.0, y: 0.0 },
                CurveKeyframeV1 { x: 1.0, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(15.0),
                cycles: None,
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        },
        PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.0, y: 0.0 },
                CurveKeyframeV1 { x: 1.0, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Sawtooth,
                amplitude: Some(8.0),
                cycles: Some(2.0),
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        },
        PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.0, y: 0.0 },
                CurveKeyframeV1 { x: 1.0, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Chirp,
                amplitude: Some(6.0),
                cycles: None,
                freq_start: Some(1.0),
                freq_end: Some(4.0),
            }],
            clamp_outside: Some(false),
        },
    ];
    let eps = 1e-6;
    for (idx, curve) in curves.iter().enumerate() {
        require(curve.is_valid_l1(), format!("canonical curve {idx} invalid"))?;
        let x = 0.37;
        let ev = curve.evaluate(x);
        require(
            ev.y.is_finite() && ev.dy.is_finite(),
            format!("curve {idx} non-finite"),
        )?;
        let ym = curve.evaluate(x - eps).y;
        let yp = curve.evaluate(x + eps).y;
        let fd = (yp - ym) / (2.0 * eps);
        require(
            (ev.dy - fd).abs() < 1e-3,
            format!("curve {idx} derivative mismatch: analytic={} fd={fd}", ev.dy),
        )?;
    }

    let road_ramp = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.0, y: 0.0 },
            CurveKeyframeV1 { x: 150.0, y: 30.0 },
        ],
        segments: vec![CurveSegmentV1::new(CurveSegmentKind::Linear)],
        clamp_outside: Some(true),
    };
    let brake_hold = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.0, y: 0.9 },
            CurveKeyframeV1 { x: 150.0, y: 0.9 },
        ],
        segments: vec![CurveSegmentV1::new(CurveSegmentKind::Linear)],
        clamp_outside: Some(true),
    };
    let steer_pulse = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.0, y: 4.0 },
            CurveKeyframeV1 { x: 150.0, y: 4.0 },
        ],
        segments: vec![CurveSegmentV1::new(CurveSegmentKind::Linear)],
        clamp_outside: Some(false),
    };

    let mut input = PhysicsInputV1::f1_2026_default();
    input.boundary = BoundaryConditionV1 {
        speed_kph: 90.0,
        speed_hold: false,
        ..BoundaryConditionV1::default()
    };
    input.excitation = Some(ExcitationFunctionsV1 {
        domain: ExcitationDomain::DistanceX,
        span: 150.0,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::All),
            corners: [
                Some(road_ramp.clone()),
                Some(road_ramp.clone()),
                Some(road_ramp.clone()),
                Some(road_ramp.clone()),
            ],
        }),
        grip: None,
        aero: None,
        driver: Some(DriverInputChannelV1 {
            steer_deg: Some(steer_pulse),
            throttle: Some(PiecewiseCurveV1::linear(0.0, 0.0, 150.0, 0.0)),
            brake: Some(brake_hold),
        }),
    });

    let mut sim = Sim::new(input);
    let (active_dur, x_stop) = {
        let prog = sim
            .program
            .as_ref()
            .ok_or_else(|| "DistanceX program missing".to_owned())?;
        let map = prog
            .distance_map
            .as_ref()
            .ok_or_else(|| "DistanceX map missing".to_owned())?;
        require(
            map.is_truncated() && map.total_distance_m < 80.0,
            format!("expected early stop truncation, got {}", map.total_distance_m),
        )?;
        (prog.active_duration_s, map.total_distance_m)
    };
    let expected_stop_road_m = road_ramp.evaluate(x_stop).y * 0.001;
    let steps = ((active_dur + 0.35) / SIM_DT).ceil() as usize;
    let mut eval = Evaluation::default();
    for _ in 0..steps {
        sim.step_into(SIM_DT, &mut eval);
    }
    sim.capture_committed_with_dt_into(SIM_DT, &mut eval);
    require(
        (eval.corners[0].road_y - expected_stop_road_m).abs() < 0.0025
            && (eval.corners[0].road_y - 0.030).abs() > 0.008,
        format!(
            "early-stop road elevation did not latch at x_stop={x_stop}: got {} m vs expected {} m",
            eval.corners[0].road_y, expected_stop_road_m
        ),
    )?;
    require(
        eval.corners[0].road_vel_y.abs() <= 1e-12,
        format!("early-stop road_vel_y not zero: {}", eval.corners[0].road_vel_y),
    )?;
    require(
        sim.steer_applied.abs() <= 1e-12,
        format!(
            "non-held steer channel did not zero after stop: {}",
            sim.steer_applied
        ),
    )?;
    Ok((curves.len(), true))
}

fn check_feasibility_invariants() -> Result<usize, String> {
    let mut passed = 0_usize;

    let default_input = PhysicsInputV1::f1_2026_default();
    let default_rod = default_input.vehicle.front_suspension.rod_length;
    let rep = evaluate_feasibility_and_slices(&FeasibilityEvalRequest {
        input: default_input.clone(),
        parameter_ranges: vec![
            ParameterRangeSpecV1 {
                path: "setup.torsionRateF".to_owned(),
                min: 600.0,
                max: 3000.0,
            },
            ParameterRangeSpecV1 {
                path: "boundary.speedKph".to_owned(),
                min: 0.0,
                max: 330.0,
            },
        ],
    });
    require(
        rep.feasible && rep.violations.is_empty() && rep.slices.iter().all(|s| !s.intervals.is_empty()),
        "default canonical input must be feasible with non-empty slices",
    )?;
    passed += 1;

    let mut bad_wb = default_input.clone();
    for p in [
        &mut bad_wb.vehicle.rear_suspension.lower_front_inner,
        &mut bad_wb.vehicle.rear_suspension.lower_rear_inner,
        &mut bad_wb.vehicle.rear_suspension.upper_front_inner,
        &mut bad_wb.vehicle.rear_suspension.upper_rear_inner,
        &mut bad_wb.vehicle.rear_suspension.tie_rod_inner,
    ] {
        p[0] += 3.5;
    }
    bad_wb.vehicle.rear_suspension.cartridge.box_x += 3.5;
    let (wb_ok, wb_viols) = evaluate_feasibility_only(&bad_wb);
    require(
        !wb_ok
            && wb_viols
                .iter()
                .any(|v| v.id == "susp.chassis_dimensions" || v.id == "susp.assembly_closure"),
        "non-positive wheelbase must fail explicitly without false feasible",
    )?;
    passed += 1;

    let mut broken_spring = default_input.clone();
    broken_spring.setup.torsion_rate_f = 0.0;
    let spring_rep = evaluate_feasibility_and_slices(&FeasibilityEvalRequest {
        input: broken_spring,
        parameter_ranges: vec![
            ParameterRangeSpecV1 {
                path: "boundary.targetLatG".to_owned(),
                min: -4.5,
                max: 4.5,
            },
            ParameterRangeSpecV1 {
                path: "boundary.speedKph".to_owned(),
                min: 0.0,
                max: 330.0,
            },
            ParameterRangeSpecV1 {
                path: "setup.damperRateF".to_owned(),
                min: 500.0,
                max: 8000.0,
            },
        ],
    });
    require(
        !spring_rep.feasible
            && spring_rep.slices[0].intervals.is_empty()
            && spring_rep.slices[0].min_violation_margin > 0.0
            && spring_rep.slices[1].intervals.is_empty()
            && spring_rep.slices[1].min_violation_margin > 0.0
            && spring_rep.slices[2].intervals == vec![[500.0, 8000.0]],
        "broken basic physics must block false-green trim slices while isolating unrelated unary sliders",
    )?;
    passed += 1;

    let mut off_rod = default_input.clone();
    off_rod.vehicle.front_suspension.rod_length = 0.05;
    let pocket_rep = evaluate_feasibility_and_slices(&FeasibilityEvalRequest {
        input: off_rod,
        parameter_ranges: vec![
            ParameterRangeSpecV1 {
                path: "vehicle.frontSuspension.rodLength".to_owned(),
                min: 0.05,
                max: 20.0,
            },
            ParameterRangeSpecV1 {
                path: "setup.unknownPath".to_owned(),
                min: 0.0,
                max: 10.0,
            },
        ],
    });
    require(
        !pocket_rep.feasible
            && !pocket_rep.slices[0].intervals.is_empty()
            && pocket_rep.slices[0].min_violation_margin == 0.0
            && pocket_rep.slices[0]
                .intervals
                .iter()
                .any(|&[lo, hi]| default_rod >= lo && default_rod <= hi),
        "ternary pocket search must return refined feasible interval covering default rod length",
    )?;
    require(
        pocket_rep.slices[1].intervals.is_empty()
            && pocket_rep.slices[1].min_violation_margin > 0.0,
        "unknown path must not return full green",
    )?;
    passed += 1;

    let mut low_grip = default_input;
    low_grip.boundary.speed_kph = 260.0;
    low_grip.boundary.target_lat_g = 0.0;
    low_grip.boundary.surface_grip = 0.06;
    low_grip.boundary.speed_hold = true;
    low_grip.vehicle.max_drive_torque = 12000.0;
    let (lg_ok, lg_viols) = evaluate_feasibility_only(&low_grip);
    require(
        !lg_ok && lg_viols.iter().any(|v| v.id == "trim.cruise_traction_envelope"),
        "low-grip cruise failure must emit trim.cruise_traction_envelope",
    )?;
    passed += 1;

    Ok(passed)
}

fn kerb_bump_excitation(span_s: f64, amplitude_mm: f64) -> ExcitationFunctionsV1 {
    let bump = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.05, y: 0.0 },
            CurveKeyframeV1 { x: 0.25, y: 0.0 },
        ],
        segments: vec![CurveSegmentV1 {
            kind: CurveSegmentKind::Bump,
            amplitude: Some(amplitude_mm),
            cycles: None,
            freq_start: None,
            freq_end: None,
        }],
        clamp_outside: Some(false),
    };
    ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: span_s,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::All),
            corners: [
                Some(bump.clone()),
                Some(bump.clone()),
                Some(bump.clone()),
                Some(bump),
            ],
        }),
        grip: None,
        aero: None,
        driver: None,
    }
}

fn closed_loop_left_kerb_excitation() -> ExcitationFunctionsV1 {
    let bump = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 8.0, y: 0.0 },
            CurveKeyframeV1 { x: 11.0, y: 0.0 },
        ],
        segments: vec![CurveSegmentV1 {
            kind: CurveSegmentKind::Bump,
            amplitude: Some(22.0),
            cycles: None,
            freq_start: None,
            freq_end: None,
        }],
        clamp_outside: Some(false),
    };
    ExcitationFunctionsV1 {
        domain: ExcitationDomain::DistanceX,
        span: 25.0,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Left),
            corners: [Some(bump.clone()), None, Some(bump), None],
        }),
        grip: None,
        aero: None,
        driver: None,
    }
}

fn require_closed_loop_slots_nonzero(
    label: &str,
    telemetry_f64: &[f64],
    sample_count: usize,
) -> Result<(), String> {
    require(
        sample_count > 1 && telemetry_f64.len() == sample_count * TELEMETRY_SAMPLE_SCALAR_COUNT,
        format!("{label}: invalid 87-slot telemetry length"),
    )?;
    let mut max_steer = 0.0_f64;
    let mut max_pedal = 0.0_f64;
    let mut max_drift = 0.0_f64;
    for s in 0..sample_count {
        let base = s * TELEMETRY_SAMPLE_SCALAR_COUNT;
        let steer = telemetry_f64[base + 84];
        let pedal = telemetry_f64[base + 85];
        let drift = telemetry_f64[base + 86];
        require(
            steer.is_finite() && pedal.is_finite() && drift.is_finite(),
            format!("{label}: non-finite driver telemetry at sample {s}"),
        )?;
        max_steer = max_steer.max(steer.abs());
        max_pedal = max_pedal.max(pedal.abs());
        max_drift = max_drift.max(drift.abs());
    }
    require(
        max_steer > 1e-6 && max_pedal > 1e-6 && max_drift > 1e-6,
        format!(
            "{label}: expected non-zero slots 84..=86, got steer={max_steer:.3e} pedal={max_pedal:.3e} drift={max_drift:.3e}"
        ),
    )
}

fn extract_fs02_single_track_telemetry(bytes: &[u8]) -> Result<Vec<f64>, String> {
    require(
        bytes.len() >= 48
            && bytes[0..4] == EPISODE_BUNDLE_MAGIC
            && u32::from_le_bytes(bytes[4..8].try_into().unwrap()) == EPISODE_BUNDLE_VERSION,
        "invalid FS02 v3 bundle header",
    )?;
    let payload_off = u32::from_le_bytes(bytes[36..40].try_into().unwrap()) as usize;
    let total_f_words = u32::from_le_bytes(bytes[40..44].try_into().unwrap()) as usize;
    let total_t_words = u32::from_le_bytes(bytes[44..48].try_into().unwrap()) as usize;
    let tel_start = payload_off + total_f_words * 8;
    let tel_end = tel_start + total_t_words * 8;
    require(
        tel_end == bytes.len(),
        "FS02 v3 telemetry byte range mismatch",
    )?;
    let mut out = Vec::with_capacity(total_t_words);
    for chunk in bytes[tel_start..tel_end].chunks_exact(8) {
        out.push(f64::from_le_bytes(chunk.try_into().unwrap()));
    }
    Ok(out)
}

fn check_episodes_replay_and_determinism() -> Result<(f64, usize, usize, usize, bool, String), String>
{
    let corner_req = EpisodeSolveRequest {
        episode_epoch: 11,
        tracks: vec![EpisodeTrackSpec {
            id: "main".to_owned(),
            label: "Main".to_owned(),
            vehicle: VehicleSpecV1::f1_2026_default(),
            setup: SetupV1::f1_2026_default(),
        }],
        boundary: BoundaryConditionV1 {
            speed_kph: 220.0,
            target_lat_g: 1.8,
            speed_hold: true,
            ..BoundaryConditionV1::default()
        },
        excitation: Some(kerb_bump_excitation(0.35, 8.0)),
        driver: DriverSpecV1::f1_2026_default(),
        step_hz: 500,
        seed: 7,
        chunk_samples: 64,
    };
    let corner_bundle =
        solve_episode_bundle(&corner_req).map_err(|e| format!("corner solve failed: {}", e.message))?;
    let corner_track = &corner_bundle.tracks[0];
    require(
        corner_track.termination_kind == EpisodeTerminationKind::Settled,
        format!(
            "high-G steady cornering must settle naturally, got {:?}",
            corner_track.termination_kind
        ),
    )?;
    let steady_corner_settling_s = corner_track
        .settling_time_s
        .ok_or_else(|| "missing steady corner settling time".to_owned())?;
    require(
        steady_corner_settling_s < 2.5,
        format!("high-G steady cornering settling too slow: {steady_corner_settling_s}s"),
    )?;

    let mut stiff = SetupV1::f1_2026_default();
    stiff.damper_rate_f *= 1.6;
    stiff.damper_rate_r *= 1.6;
    let mut soft = SetupV1::f1_2026_default();
    soft.damper_rate_f *= 0.35;
    soft.damper_rate_r *= 0.35;
    let multi_req = EpisodeSolveRequest {
        episode_epoch: 12,
        tracks: vec![
            EpisodeTrackSpec {
                id: "stiff".to_owned(),
                label: "Stiff".to_owned(),
                vehicle: VehicleSpecV1::f1_2026_default(),
                setup: stiff,
            },
            EpisodeTrackSpec {
                id: "soft".to_owned(),
                label: "Soft".to_owned(),
                vehicle: VehicleSpecV1::f1_2026_default(),
                setup: soft,
            },
        ],
        boundary: BoundaryConditionV1::default(),
        excitation: Some(kerb_bump_excitation(0.35, 18.0)),
        driver: DriverSpecV1::f1_2026_default(),
        step_hz: 500,
        seed: 13,
        chunk_samples: 64,
    };
    let seq_a = solve_episode_bundle(&multi_req)
        .map_err(|e| format!("multi seq A failed: {}", e.message))?;
    let seq_b = solve_episode_bundle(&multi_req)
        .map_err(|e| format!("multi seq B failed: {}", e.message))?;
    let par = solve_episode_bundle_parallel(&multi_req)
        .map_err(|e| format!("multi par failed: {}", e.message))?;
    require(
        seq_a.tracks[0].sample_count == seq_a.tracks[1].sample_count
            && seq_a.tracks[0].sample_count > 1,
        "multi-track alignment mismatch",
    )?;
    let bytes_a = encode_episode_bundle_binary(&seq_a);
    let bytes_b = encode_episode_bundle_binary(&seq_b);
    let bytes_par = encode_episode_bundle_binary(&par);
    require(
        bytes_a == bytes_b && bytes_a == bytes_par,
        "canonical multi-track episode binary is not bit-exact across repeated/parallel runs",
    )?;
    let multi_track_aligned_samples = seq_a.tracks[0].sample_count;

    let mut replay_input = PhysicsInputV1::f1_2026_default();
    replay_input.boundary.speed_kph = 160.0;
    replay_input.boundary.speed_hold = true;
    replay_input.excitation = Some(kerb_bump_excitation(0.3, 14.0));
    let exported = export_episode_replay_v6(
        &replay_input,
        500,
        42,
        env!("CARGO_PKG_VERSION"),
        "2026-12-09T00:00:00Z",
    )
    .map_err(|e| format!("export_episode_replay_v6 failed: {}", e.message))?;
    require(
        exported.bytes.starts_with(&FS01_REPLAY_MAGIC) && exported.sample_count > 1,
        "exported FS01RPL6 replay header or sample count invalid",
    )?;
    let decoded = decode_replay_v6_to_episode_bundle(&exported.bytes, 99)
        .map_err(|e| format!("decode_replay_v6_to_episode_bundle failed: {}", e.message))?;
    require(
        decoded.len() >= 48
            && decoded[0..4] == EPISODE_BUNDLE_MAGIC
            && u32::from_le_bytes(decoded[4..8].try_into().unwrap()) == EPISODE_BUNDLE_VERSION
            && (u32::from_le_bytes(decoded[28..32].try_into().unwrap())
                & EPISODE_BUNDLE_FLAG_IMPORTED_FILE)
                != 0,
        "decoded FS02 v3 bundle header invalid",
    )?;

    let (hdr_str, bundle_slice) =
        unwrap_fs01_replay_v6(&exported.bytes).map_err(|e| format!("unwrap failed: {e:?}"))?;
    let mut malformed_rejected = 0_usize;

    let legacy_hdr = hdr_str
        .replacen("\"formatMajor\":3", "\"formatMajor\":2", 1)
        .replacen("\"fs01.contracts.v0.14\"", "\"fs01.contracts.v0.11\"", 1);
    let mut legacy_bundle = bundle_slice.to_vec();
    legacy_bundle[4..8].copy_from_slice(&2_u32.to_le_bytes());
    legacy_bundle[16..20].copy_from_slice(&84_u32.to_le_bytes());
    let wrapped_legacy_v2 = wrap_fs01_replay_v6(legacy_hdr.as_bytes(), &legacy_bundle)
        .map_err(|e| format!("wrap legacy v2: {e:?}"))?;
    let err_legacy_v2 = decode_replay_v6_to_episode_bundle(&wrapped_legacy_v2, 1)
        .expect_err("legacy v2.0 replay must be rejected");
    require(
        err_legacy_v2.code == "E_PROTOCOL_VERSION",
        format!(
            "legacy v2.0 replay expected E_PROTOCOL_VERSION, got {}",
            err_legacy_v2.code
        ),
    )?;
    malformed_rejected += 1;

    let wrapped_legacy_fs02 = wrap_fs01_replay_v6(hdr_str.as_bytes(), &legacy_bundle)
        .map_err(|e| format!("wrap legacy fs02: {e:?}"))?;
    let err_legacy_fs02 = decode_replay_v6_to_episode_bundle(&wrapped_legacy_fs02, 1)
        .expect_err("legacy embedded FS02 v2 must be rejected");
    require(
        err_legacy_fs02.code == "E_PROTOCOL_VERSION",
        format!(
            "legacy embedded FS02 v2 expected E_PROTOCOL_VERSION, got {}",
            err_legacy_fs02.code
        ),
    )?;
    malformed_rejected += 1;

    for crafted_meta_len in [0xFFFF_FFC9_u32, 0xFFFF_FFD0_u32, u32::MAX] {
        let mut bad = bundle_slice.to_vec();
        bad[32..36].copy_from_slice(&crafted_meta_len.to_le_bytes());
        let wrapped =
            wrap_fs01_replay_v6(hdr_str.as_bytes(), &bad).map_err(|e| format!("wrap: {e:?}"))?;
        let err = decode_replay_v6_to_episode_bundle(&wrapped, 1)
            .expect_err("crafted meta_len overflow must be rejected");
        require(
            err.code == "E_REPLAY_INCOMPATIBLE",
            format!("unexpected error code for crafted meta_len: {}", err.code),
        )?;
        malformed_rejected += 1;
    }

    let payload_off = u32::from_le_bytes(bundle_slice[36..40].try_into().unwrap()) as usize;
    let total_f_words = u32::from_le_bytes(bundle_slice[40..44].try_into().unwrap()) as usize;
    let mut nan_frame = bundle_slice.to_vec();
    nan_frame[payload_off..payload_off + 8].copy_from_slice(&f64::NAN.to_le_bytes());
    let wrapped_nan = wrap_fs01_replay_v6(hdr_str.as_bytes(), &nan_frame)
        .map_err(|e| format!("wrap nan: {e:?}"))?;
    require(
        decode_replay_v6_to_episode_bundle(&wrapped_nan, 1).is_err(),
        "NaN frame payload must be rejected",
    )?;
    malformed_rejected += 1;

    let tel_off = payload_off + total_f_words * 8;
    let mut inf_tel = bundle_slice.to_vec();
    inf_tel[tel_off..tel_off + 8].copy_from_slice(&f64::INFINITY.to_le_bytes());
    let wrapped_inf = wrap_fs01_replay_v6(hdr_str.as_bytes(), &inf_tel)
        .map_err(|e| format!("wrap inf: {e:?}"))?;
    require(
        decode_replay_v6_to_episode_bundle(&wrapped_inf, 1).is_err(),
        "Inf telemetry payload must be rejected",
    )?;
    malformed_rejected += 1;

    let mut hasher = Sha256::new();
    hasher.update(&bytes_a);
    hasher.update(&decoded);

    let custom_params = DriverRegulatorParams {
        preview_time_s: 0.35,
        yaw_damping_ratio: 1.05,
        actuator_lag_s: 0.045,
        max_steer_rate_deg_s: 650.0,
        speed_time_constant_s: 0.75,
    };
    let closed_loop_boundary = BoundaryConditionV1 {
        speed_kph: 200.0,
        target_lat_g: 1.8,
        speed_hold: true,
        ..BoundaryConditionV1::default()
    };
    let closed_loop_exc = closed_loop_left_kerb_excitation();
    let f1_driver = DriverSpecV1 {
        mode: DriverModeV1::F1Benchmark,
        params: DriverRegulatorParams::f1_benchmark(),
    };
    let custom_driver = DriverSpecV1 {
        mode: DriverModeV1::Custom,
        params: custom_params,
    };

    let mut closed_loop_hashes = Vec::new();
    let mut closed_loop_bundles = Vec::new();
    for (idx, (label, driver_spec)) in [
        ("f1_benchmark", f1_driver),
        ("custom", custom_driver),
    ]
    .into_iter()
    .enumerate()
    {
        let req = EpisodeSolveRequest {
            episode_epoch: 20 + idx as u64,
            tracks: vec![EpisodeTrackSpec {
                id: "main".to_owned(),
                label: "Main".to_owned(),
                vehicle: VehicleSpecV1::f1_2026_default(),
                setup: SetupV1::f1_2026_default(),
            }],
            boundary: closed_loop_boundary,
            excitation: Some(closed_loop_exc.clone()),
            driver: driver_spec,
            step_hz: 500,
            seed: 42,
            chunk_samples: 64,
        };
        let seq_cl = solve_episode_bundle(&req)
            .map_err(|e| format!("{label} seq solve failed: {}", e.message))?;
        let par_cl = solve_episode_bundle_parallel(&req)
            .map_err(|e| format!("{label} par solve failed: {}", e.message))?;
        let seq_cl_bytes = encode_episode_bundle_binary(&seq_cl);
        let par_cl_bytes = encode_episode_bundle_binary(&par_cl);
        require(
            seq_cl_bytes == par_cl_bytes,
            format!("{label}: closed-loop sequential != parallel FS02"),
        )?;
        let tr = &seq_cl.tracks[0];
        require(
            tr.termination_kind == EpisodeTerminationKind::Settled,
            format!("{label}: expected Settled, got {:?}", tr.termination_kind),
        )?;
        require_closed_loop_slots_nonzero(label, &tr.telemetry_f64, tr.sample_count)?;

        let mut cl_input = PhysicsInputV1::f1_2026_default();
        cl_input.boundary = closed_loop_boundary;
        cl_input.excitation = Some(closed_loop_exc.clone());
        cl_input.driver = driver_spec;
        let cl_exported = export_episode_replay_v6(
            &cl_input,
            500,
            42,
            env!("CARGO_PKG_VERSION"),
            "2026-12-14T00:00:00Z",
        )
        .map_err(|e| format!("{label} replay export failed: {}", e.message))?;
        let cl_decoded = decode_replay_v6_to_episode_bundle(&cl_exported.bytes, 100 + idx as u64)
            .map_err(|e| format!("{label} replay decode failed: {}", e.message))?;
        let decoded_tel = extract_fs02_single_track_telemetry(&cl_decoded)?;
        require(
            decoded_tel.len() == tr.telemetry_f64.len()
                && decoded_tel
                    .iter()
                    .zip(&tr.telemetry_f64)
                    .all(|(a, b)| a.to_bits() == b.to_bits()),
            format!("{label}: replay roundtrip telemetry mismatch"),
        )?;
        hasher.update(&seq_cl_bytes);
        closed_loop_hashes.push(cl_exported.input_hash);
        closed_loop_bundles.push(seq_cl_bytes);
    }
    require(
        closed_loop_hashes[0] != closed_loop_hashes[1]
            && closed_loop_bundles[0] != closed_loop_bundles[1],
        "f1_benchmark and custom closed-loop runs must discriminate hash and trajectory",
    )?;

    let mut open_clean = PhysicsInputV1::f1_2026_default();
    open_clean.boundary = closed_loop_boundary;
    let mut open_dirty = open_clean.clone();
    open_dirty.driver.params = custom_params;
    let h_open_clean = physics_input_hash_hex(&open_clean, 500, 42)
        .map_err(|e| format!("open clean hash: {}", e.message()))?;
    let h_open_dirty = physics_input_hash_hex(&open_dirty, 500, 42)
        .map_err(|e| format!("open dirty hash: {}", e.message()))?;
    require(
        h_open_clean == h_open_dirty,
        "non-custom OpenLoopHold dirty params must hash identically to default params",
    )?;

    let mut f1_clean = open_clean.clone();
    f1_clean.driver.mode = DriverModeV1::F1Benchmark;
    let mut f1_dirty = f1_clean.clone();
    f1_dirty.driver.params = custom_params;
    let h_f1_clean = physics_input_hash_hex(&f1_clean, 500, 42)
        .map_err(|e| format!("f1 clean hash: {}", e.message()))?;
    let h_f1_dirty = physics_input_hash_hex(&f1_dirty, 500, 42)
        .map_err(|e| format!("f1 dirty hash: {}", e.message()))?;
    require(
        h_f1_clean == h_f1_dirty && h_f1_clean != h_open_clean,
        "non-custom F1Benchmark dirty params must normalize to canonical f1_benchmark hash",
    )?;

    let mut custom_default = open_clean.clone();
    custom_default.driver.mode = DriverModeV1::Custom;
    let mut custom_mod = custom_default.clone();
    custom_mod.driver.params = custom_params;
    let h_custom_default = physics_input_hash_hex(&custom_default, 500, 42)
        .map_err(|e| format!("custom default hash: {}", e.message()))?;
    let h_custom_mod = physics_input_hash_hex(&custom_mod, 500, 42)
        .map_err(|e| format!("custom mod hash: {}", e.message()))?;
    require(
        h_custom_default != h_f1_clean && h_custom_default != h_custom_mod,
        "Custom driver params must discriminate inputHash",
    )?;

    let digest = hex::encode(hasher.finalize());

    Ok((
        steady_corner_settling_s,
        multi_track_aligned_samples,
        exported.sample_count,
        malformed_rejected,
        true,
        digest,
    ))
}

pub fn verify() -> Result<V11CanonicalVerifyReport, String> {
    let (suspension_modes_checked, camber_shim_max_err_m, tie_rod_toe_shift_deg, unassemblable_rejected) =
        check_five_link_suspension()?;
    let (curve_kinds_checked, distance_x_early_stop_latched) =
        check_curves_and_distance_x_early_stop()?;
    let feasibility_invariants_passed = check_feasibility_invariants()?;
    let (
        steady_corner_settling_s,
        multi_track_aligned_samples,
        replay_v6_roundtrip_samples,
        replay_malformed_cases_rejected,
        cross_run_bit_exact,
        canonical_digest_sha256,
    ) = check_episodes_replay_and_determinism()?;

    let checks_passed = suspension_modes_checked
        + 3
        + curve_kinds_checked
        + 1
        + feasibility_invariants_passed
        + 3
        + replay_malformed_cases_rejected
        + 1;

    Ok(V11CanonicalVerifyReport {
        command: "verify-v11-canonical",
        status: "pass",
        checks_passed,
        suspension_modes_checked,
        camber_shim_max_err_m,
        tie_rod_toe_shift_deg,
        unassemblable_rejected,
        curve_kinds_checked,
        distance_x_early_stop_latched,
        feasibility_invariants_passed,
        steady_corner_settling_s,
        multi_track_aligned_samples,
        replay_v6_roundtrip_samples,
        replay_malformed_cases_rejected,
        cross_run_bit_exact,
        canonical_digest_sha256,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verify_v11_canonical_runs_all_pillars_deterministically() {
        let first = verify().expect("v11 canonical verify pass 1");
        let second = verify().expect("v11 canonical verify pass 2");
        assert_eq!(first.command, "verify-v11-canonical");
        assert_eq!(first.status, "pass");
        assert_eq!(first.suspension_modes_checked, 4);
        assert!(first.camber_shim_max_err_m <= 1e-12);
        assert!(first.tie_rod_toe_shift_deg > 0.05);
        assert!(first.unassemblable_rejected);
        assert_eq!(first.curve_kinds_checked, 5);
        assert!(first.distance_x_early_stop_latched);
        assert_eq!(first.feasibility_invariants_passed, 5);
        assert!(first.steady_corner_settling_s < 2.5);
        assert!(first.multi_track_aligned_samples > 1);
        assert!(first.replay_v6_roundtrip_samples > 1);
        assert_eq!(first.replay_malformed_cases_rejected, 7);
        assert!(first.cross_run_bit_exact);
        assert_eq!(first.canonical_digest_sha256.len(), 64);
        assert_eq!(first.canonical_digest_sha256, second.canonical_digest_sha256);
    }
}
