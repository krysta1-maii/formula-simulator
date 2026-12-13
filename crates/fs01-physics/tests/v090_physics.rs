use std::sync::Arc;

use fs01_physics::{
    config::{BoundaryConditionV1, PhysicsInputV1, DEFAULT_SURFACE_GRIP},
    curve::{
        AeroDisturbanceChannelV1, CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1,
        DecoupledGripChannelV1, DriverInputChannelV1, ExcitationDomain, ExcitationFunctionsV1,
        PiecewiseCurveV1, RoadHeightChannelV1, WheelDispatchMode,
    },
    dynamics::{Evaluation, Sim, SIM_DT},
    episode::EpisodeTerminationKind,
    preset_compare::{
        run_preset_comparison, PresetCompareEntry, PresetCompareRequest,
    },
    telemetry::{
        compute_maneuver_summary, write_telemetry_sample_into, DepartureKind,
        TELEMETRY_SAMPLE_SCALAR_COUNT,
    },
};

#[cfg(feature = "wire")]
use fs01_physics::{
    json_lite,
    preset_compare::{
        encode_preset_comparison_binary, parse_preset_comparison_request_lite,
        PRESET_COMPARE_MAGIC, PRESET_COMPARE_VERSION,
    },
};

#[cfg(feature = "rayon")]
use fs01_physics::preset_compare::run_preset_comparison_parallel;

fn make_bump_curve(x0: f64, x1: f64, amp_mm: f64) -> PiecewiseCurveV1 {
    PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: x0, y: 0.0 },
            CurveKeyframeV1 { x: x1, y: 0.0 },
        ],
        segments: vec![CurveSegmentV1 {
            kind: CurveSegmentKind::Bump,
            amplitude: Some(amp_mm),
            cycles: None,
            freq_start: None,
            freq_end: None,
        }],
        clamp_outside: Some(false),
    }
}

#[test]
fn mu_split_braking_induces_asymmetric_yaw_and_records_84_f64_telemetry() {
    let right_ice = PiecewiseCurveV1::linear(0.0, 0.20, 4.0, 0.20);
    let left_dry = PiecewiseCurveV1::linear(0.0, 1.0, 4.0, 1.0);
    let exc = ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: 1.5,
        road: None,
        grip: Some(DecoupledGripChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Independent),
            corners: [
                Some(left_dry.clone()),
                Some(right_ice.clone()),
                Some(left_dry),
                Some(right_ice),
            ],
        }),
        aero: None,
        driver: Some(DriverInputChannelV1 {
            steer_deg: None,
            throttle: None,
            brake: Some(PiecewiseCurveV1::linear(0.0, 0.55, 1.5, 0.55)),
        }),
    };

    let input = PhysicsInputV1 {
        boundary: BoundaryConditionV1 {
            speed_kph: 180.0,
            speed_hold: false,
            surface_grip: DEFAULT_SURFACE_GRIP,
            ..BoundaryConditionV1::default()
        },
        excitation: Some(exc),
        ..PhysicsInputV1::default()
    };

    let mut sim = Sim::new(input);
    let mut eval = Evaluation::default();
    let mut rec = [0.0_f64; TELEMETRY_SAMPLE_SCALAR_COUNT];
    let mut max_abs_yaw_rate_deg = 0.0_f64;
    let mut saw_grip_split = false;

    for step in 0..500 {
        sim.step_into(SIM_DT, &mut eval);
        if step % 5 == 0 {
            write_telemetry_sample_into(&sim, &eval, (step / 5 + 1) as u64, 0, &mut rec);
            max_abs_yaw_rate_deg = max_abs_yaw_rate_deg.max(rec[51].abs());
            if sim.time >= 0.05 && sim.time <= 1.0 {
                assert!((rec[78] - 1.0).abs() < 1e-6);
                assert!((rec[79] - 0.20).abs() < 1e-6);
                assert!((rec[80] - 1.0).abs() < 1e-6);
                assert!((rec[81] - 0.20).abs() < 1e-6);
                saw_grip_split = true;
            }
        }
    }

    assert!(saw_grip_split);
    assert!(
        sim.state.position.x > 25.0,
        "vehicle must travel freely past legacy rig bound, got {}m",
        sim.state.position.x
    );
    assert!(!sim.flags.boundary);
    assert!(
        max_abs_yaw_rate_deg > 1.5,
        "mu-split braking must induce clear yaw rate, got {max_abs_yaw_rate_deg} deg/s"
    );
}

#[test]
fn aero_cop_and_cl_disturbance_activates_on_schedule_without_polluting_trim() {
    let base_input = PhysicsInputV1 {
        boundary: BoundaryConditionV1 {
            speed_kph: 260.0,
            speed_hold: true,
            ..BoundaryConditionV1::default()
        },
        ..PhysicsInputV1::default()
    };

    let cl_delayed = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.0, y: 1.0 },
            CurveKeyframeV1 { x: 0.20, y: 1.0 },
            CurveKeyframeV1 { x: 0.21, y: 0.55 },
            CurveKeyframeV1 { x: 1.0, y: 0.55 },
        ],
        segments: vec![
            CurveSegmentV1::new(CurveSegmentKind::Linear),
            CurveSegmentV1::new(CurveSegmentKind::Linear),
            CurveSegmentV1::new(CurveSegmentKind::Linear),
        ],
        clamp_outside: Some(false),
    };
    let cop_delayed = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.0, y: 0.0 },
            CurveKeyframeV1 { x: 0.20, y: 0.0 },
            CurveKeyframeV1 { x: 0.21, y: 12.0 },
            CurveKeyframeV1 { x: 1.0, y: 12.0 },
        ],
        segments: vec![
            CurveSegmentV1::new(CurveSegmentKind::Linear),
            CurveSegmentV1::new(CurveSegmentKind::Linear),
            CurveSegmentV1::new(CurveSegmentKind::Linear),
        ],
        clamp_outside: Some(false),
    };
    let mut dist_input = base_input.clone();
    dist_input.excitation = Some(ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: 1.0,
        road: None,
        grip: None,
        aero: Some(AeroDisturbanceChannelV1 {
            cl_scale: Some(cl_delayed),
            cop_delta_pct: Some(cop_delayed),
        }),
        driver: None,
    });

    let mut base_sim = Sim::new(base_input.clone());
    let mut dist_sim = Sim::new(dist_input);

    let base_eval0 = base_sim.evaluate(SIM_DT);
    let dist_eval0 = dist_sim.evaluate(SIM_DT);
    assert_eq!(
        base_eval0.aero.downforce_n.to_bits(),
        dist_eval0.aero.downforce_n.to_bits()
    );
    assert_eq!(
        base_eval0.aero.aero_balance_pct.to_bits(),
        dist_eval0.aero.aero_balance_pct.to_bits()
    );
    assert_eq!(
        base_eval0.aero.cop_road.x.to_bits(),
        dist_eval0.aero.cop_road.x.to_bits()
    );

    let mut ev_b = Evaluation::default();
    let mut ev_d = Evaluation::default();
    for _ in 0..50 {
        base_sim.step_into(SIM_DT, &mut ev_b);
        dist_sim.step_into(SIM_DT, &mut ev_d);
    }
    assert_eq!(
        ev_b.aero.aero_balance_pct.to_bits(),
        ev_d.aero.aero_balance_pct.to_bits()
    );

    for _ in 0..200 {
        base_sim.step_into(SIM_DT, &mut ev_b);
        dist_sim.step_into(SIM_DT, &mut ev_d);
    }
    let mut rec = [0.0_f64; TELEMETRY_SAMPLE_SCALAR_COUNT];
    write_telemetry_sample_into(&dist_sim, &ev_d, 1, 0, &mut rec);
    assert!(
        ev_d.aero.downforce_n < ev_b.aero.downforce_n * 0.65,
        "downforce should drop: dist={} base={}",
        ev_d.aero.downforce_n,
        ev_b.aero.downforce_n
    );
    assert!(
        (ev_d.aero.aero_balance_pct - (base_input.setup.aero_balance + 12.0)).abs() < 1e-6
    );
    assert!((rec[83] - (base_input.setup.aero_balance + 12.0)).abs() < 1e-6);
    assert!(ev_d.aero.x_cop > ev_b.aero.x_cop + 0.3);
}

#[test]
fn departure_diagnosis_detects_lockup_and_rear_oversteer_spin() {
    let lock_input = PhysicsInputV1 {
        boundary: BoundaryConditionV1 {
            speed_kph: 160.0,
            surface_grip: 0.6,
            ..BoundaryConditionV1::default()
        },
        excitation: Some(ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 1.5,
            road: None,
            grip: None,
            aero: None,
            driver: Some(DriverInputChannelV1 {
                steer_deg: None,
                throttle: None,
                brake: Some(PiecewiseCurveV1::linear(0.0, 1.0, 1.5, 1.0)),
            }),
        }),
        ..PhysicsInputV1::default()
    };
    let mut sim = Sim::new(lock_input);
    let mut packed = Vec::new();
    let mut eval = Evaluation::default();
    let mut rec = [0.0_f64; TELEMETRY_SAMPLE_SCALAR_COUNT];
    let mut saw_lock_flag = false;
    for s in 0..120 {
        for _ in 0..5 {
            sim.step_into(SIM_DT, &mut eval);
        }
        write_telemetry_sample_into(&sim, &eval, (s + 1) as u64, 0, &mut rec);
        let dep_code = ((rec[4] as u32) >> 6) & 7;
        if dep_code == DepartureKind::WheelLockup.code() {
            saw_lock_flag = true;
        }
        packed.extend_from_slice(&rec);
    }
    assert!(saw_lock_flag, "sample flags bits 6..8 must mark wheel_lockup");
    let summary = compute_maneuver_summary(&packed, Some(1.5)).expect("summary");
    assert_eq!(summary.departure.kind, DepartureKind::WheelLockup);
    assert!(summary.departure.trigger_time_s.is_some());
    assert!(summary.departure.wheel.is_some());

    let rear_ice = PiecewiseCurveV1::linear(0.0, 0.15, 2.0, 0.15);
    let spin_input = PhysicsInputV1 {
        boundary: BoundaryConditionV1 {
            speed_kph: 180.0,
            speed_hold: false,
            surface_grip: 1.3,
            ..BoundaryConditionV1::default()
        },
        excitation: Some(ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 2.0,
            road: None,
            grip: Some(DecoupledGripChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::Independent),
                corners: [None, None, Some(rear_ice.clone()), Some(rear_ice)],
            }),
            aero: None,
            driver: Some(DriverInputChannelV1 {
                steer_deg: Some(PiecewiseCurveV1::linear(0.0, 7.0, 2.0, 7.0)),
                throttle: Some(PiecewiseCurveV1::linear(0.0, 0.6, 2.0, 0.6)),
                brake: None,
            }),
        }),
        ..PhysicsInputV1::default()
    };
    let mut spin_sim = Sim::new(spin_input);
    let mut spin_packed = Vec::new();
    let mut saw_spin_flag = false;
    for s in 0..180 {
        for _ in 0..5 {
            spin_sim.step_into(SIM_DT, &mut eval);
        }
        write_telemetry_sample_into(&spin_sim, &eval, (s + 1) as u64, 0, &mut rec);
        let dep_code = ((rec[4] as u32) >> 6) & 7;
        if dep_code == DepartureKind::RearOversteerSpin.code() {
            saw_spin_flag = true;
        }
        spin_packed.extend_from_slice(&rec);
    }
    assert!(
        saw_spin_flag,
        "sample flags bits 6..8 must mark rear_oversteer_spin"
    );
    let spin_summary = compute_maneuver_summary(&spin_packed, Some(2.0)).expect("spin summary");
    assert_eq!(
        spin_summary.departure.kind,
        DepartureKind::RearOversteerSpin
    );
    assert!(spin_summary.departure.trigger_time_s.is_some());
}

#[test]
fn binary_batch_preset_comparison_runs_endogenously_and_matches_parallel() {
    let mut soft = PhysicsInputV1::default();
    soft.setup.torsion_rate_f = 1050.0;
    soft.setup.torsion_rate_r = 1250.0;

    let base = PhysicsInputV1::default();

    let mut stiff = PhysicsInputV1::default();
    stiff.setup.torsion_rate_f = 2500.0;
    stiff.setup.torsion_rate_r = 2800.0;

    let boundary = BoundaryConditionV1 {
        speed_kph: 144.0,
        speed_hold: true,
        ..BoundaryConditionV1::default()
    };
    let bump = make_bump_curve(8.0, 11.0, 22.0);
    let exc = ExcitationFunctionsV1 {
        domain: ExcitationDomain::DistanceX,
        span: 40.0,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Left),
            corners: [Some(bump.clone()), None, Some(bump), None],
        }),
        grip: None,
        aero: None,
        driver: None,
    };

    let req = PresetCompareRequest {
        presets: vec![
            PresetCompareEntry {
                id: String::from("soft"),
                label: String::from("Soft Springs"),
                input: soft,
            },
            PresetCompareEntry {
                id: String::from("base"),
                label: String::from("Baseline"),
                input: base,
            },
            PresetCompareEntry {
                id: String::from("stiff"),
                label: String::from("Stiff Springs"),
                input: stiff,
            },
        ],
        boundary: Some(boundary),
        excitation: Some(exc),
        duration_s: None,
        step_hz: 500,
        seed: 1,
    };

    let seq = run_preset_comparison(&req).expect("sequential batch");
    assert_eq!(seq.stride, TELEMETRY_SAMPLE_SCALAR_COUNT);
    assert_eq!(seq.items.len(), 3);
    for item in &seq.items {
        assert_eq!(item.termination_kind, EpisodeTerminationKind::Settled);
        assert!(item.settling_time_s.is_some());
        assert!(item.sample_count > 50);
    }

    let soft_cplv = seq.items[0].summary.as_ref().unwrap().cplv_n;
    let stiff_cplv = seq.items[2].summary.as_ref().unwrap().cplv_n;
    assert!((soft_cplv - stiff_cplv).abs() > 1.0);

    #[cfg(feature = "rayon")]
    {
        let par = run_preset_comparison_parallel(&req).expect("parallel rayon batch");
        assert_eq!(par.items.len(), 3);
        for (a, b) in seq.items.iter().zip(&par.items) {
            assert_eq!(a.id, b.id);
            assert_eq!(a.sample_count, b.sample_count);
            for (wa, wb) in a.words.iter().zip(&b.words) {
                assert_eq!(wa.to_bits(), wb.to_bits());
            }
        }
    }

    #[cfg(feature = "wire")]
    {
        let bin = encode_preset_comparison_binary(&seq);
        assert_eq!(&bin[0..4], &PRESET_COMPARE_MAGIC);
        let version = u32::from_le_bytes(bin[4..8].try_into().unwrap());
        let preset_count = u32::from_le_bytes(bin[8..12].try_into().unwrap());
        let stride = u32::from_le_bytes(bin[12..16].try_into().unwrap());
        let meta_len = u32::from_le_bytes(bin[24..28].try_into().unwrap()) as usize;
        let total_words = u32::from_le_bytes(bin[28..32].try_into().unwrap()) as usize;
        assert_eq!(version, PRESET_COMPARE_VERSION);
        assert_eq!(preset_count, 3);
        assert_eq!(stride, TELEMETRY_SAMPLE_SCALAR_COUNT as u32);

        let data_offset = (32 + meta_len + 7) & !7;
        assert_eq!(data_offset % 8, 0);
        assert_eq!(bin.len(), data_offset + total_words * 8);

        let meta_str = std::str::from_utf8(&bin[32..32 + meta_len]).expect("utf8 meta");
        let meta_jval = json_lite::parse(meta_str).expect("valid meta json");
        let meta_arr = meta_jval.as_array().expect("meta array");
        assert_eq!(meta_arr.len(), 3);
        assert!(
            meta_len < 4096,
            "metadata JSON must stay compact, got {meta_len} B"
        );

        let req_json = r#"{
          "presets": [
            { "id": "p1", "label": "Soft", "input": { "setup": { "torsionRateF": 1100 } } },
            { "id": "p2", "label": "Stiff", "input": { "setup": { "torsionRateF": 2200 } } }
          ],
          "boundary": { "speedKph": 120, "speedHold": true },
          "excitation": null,
          "durationS": 0.5,
          "stepHz": 500
        }"#;
        let parsed_val = json_lite::parse(req_json).expect("parse req json");
        let parsed_req = parse_preset_comparison_request_lite(&parsed_val).expect("parse req");
        let parsed_res = run_preset_comparison(&parsed_req).expect("run parsed req");
        assert_eq!(parsed_res.items.len(), 2);
        assert_eq!(parsed_res.items[0].id, "p1");
        assert_eq!(parsed_res.items[1].id, "p2");
    }
}

#[test]
fn static_launch_program_coasts_freely_after_active_span() {
    let input = PhysicsInputV1 {
        excitation: Some(ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 1.5,
            road: None,
            grip: None,
            aero: None,
            driver: Some(DriverInputChannelV1 {
                steer_deg: None,
                throttle: Some(PiecewiseCurveV1 {
                    keyframes: vec![
                        CurveKeyframeV1 { x: 0.0, y: 1.0 },
                        CurveKeyframeV1 { x: 1.5, y: 1.0 },
                    ],
                    segments: vec![CurveSegmentV1::new(CurveSegmentKind::Linear)],
                    clamp_outside: Some(false),
                }),
                brake: None,
            }),
        }),
        ..PhysicsInputV1::default()
    };

    let mut sim = Sim::new(input);
    assert!(sim.full_speed_rig);

    let mut eval = Evaluation::default();
    for _ in 0..750 {
        sim.step_into(SIM_DT, &mut eval);
    }
    let x_at_end = sim.state.position.x;
    assert!(
        x_at_end > 8.0,
        "launch program should travel well past 4.2m rig bound, got {x_at_end}m"
    );

    for _ in 0..250 {
        sim.step_into(SIM_DT, &mut eval);
    }
    assert!(!sim.program_is_active());
    assert!(!sim.flags.boundary);
    assert!(sim.state.position.x > x_at_end);
    assert!(sim.state.velocity.x > 1.0 && sim.state.wheel_omega[0] > 1.0);
}

#[test]
fn program_steering_respects_clamp_outside_release_and_hold_semantics() {
    let input = PhysicsInputV1 {
        boundary: BoundaryConditionV1 {
            speed_kph: 144.0,
            speed_hold: true,
            ..BoundaryConditionV1::default()
        },
        ..PhysicsInputV1::default()
    };

    let release_steer = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.0, y: 6.0 },
            CurveKeyframeV1 { x: 0.4, y: 6.0 },
        ],
        segments: vec![CurveSegmentV1::new(CurveSegmentKind::Linear)],
        clamp_outside: Some(false),
    };
    let mut release_input = input.clone();
    release_input.excitation = Some(ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: 0.4,
        road: None,
        grip: None,
        aero: None,
        driver: Some(DriverInputChannelV1 {
            steer_deg: Some(release_steer),
            throttle: None,
            brake: None,
        }),
    });

    let mut sim = Sim::new(release_input);
    let mut eval = Evaluation::default();
    for _ in 0..100 {
        sim.step_into(SIM_DT, &mut eval);
    }
    assert!(sim.program_is_active());
    assert!((sim.steer_applied - 6.0).abs() < 1e-6);
    assert!(eval.accel_lat_g < -0.1);
    assert!(eval.corners[1].force > eval.corners[0].force);

    for _ in 0..120 {
        sim.step_into(SIM_DT, &mut eval);
    }
    assert!(!sim.program_is_active());
    assert!(sim.steer_applied.abs() < 1e-6);
    assert!(sim.rack_shift.abs() < 1e-9);

    let hold_steer = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.0, y: 0.0 },
            CurveKeyframeV1 { x: 0.2, y: 3.0 },
            CurveKeyframeV1 { x: 0.4, y: 3.0 },
        ],
        segments: vec![
            CurveSegmentV1::new(CurveSegmentKind::Smooth),
            CurveSegmentV1::new(CurveSegmentKind::Linear),
        ],
        clamp_outside: Some(true),
    };
    let mut hold_input = input;
    hold_input.excitation = Some(ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: 0.4,
        road: None,
        grip: None,
        aero: None,
        driver: Some(DriverInputChannelV1 {
            steer_deg: Some(hold_steer),
            throttle: None,
            brake: None,
        }),
    });
    let mut hold_sim = Sim::new(hold_input);
    for _ in 0..250 {
        hold_sim.step_into(SIM_DT, &mut eval);
    }
    assert!(!hold_sim.program_is_active());
    assert!((hold_sim.steer_applied - 3.0).abs() < 1e-6);
}

#[test]
fn distance_program_rear_axle_completes_full_span_before_active_ends() {
    let bump = make_bump_curve(27.0, 29.5, 25.0);
    let exc = Arc::new(ExcitationFunctionsV1 {
        domain: ExcitationDomain::DistanceX,
        span: 30.0,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Left),
            corners: [Some(bump.clone()), None, Some(bump), None],
        }),
        grip: None,
        aero: None,
        driver: None,
    });
    let input = PhysicsInputV1 {
        boundary: BoundaryConditionV1 {
            speed_kph: 108.0,
            speed_hold: true,
            ..BoundaryConditionV1::default()
        },
        ..PhysicsInputV1::default()
    };
    let mut sim = Sim::new(input);
    sim.set_excitation(Some(exc));

    let mut eval = Evaluation::default();
    let mut max_fl_road_mm = 0.0_f64;
    let mut max_rl_road_mm = 0.0_f64;
    for _ in 0..650 {
        sim.step_into(SIM_DT, &mut eval);
        if sim.program_is_active() {
            max_fl_road_mm = max_fl_road_mm.max(eval.corners[0].road_y * 1000.0);
            max_rl_road_mm = max_rl_road_mm.max(eval.corners[2].road_y * 1000.0);
        }
    }
    assert!(
        max_fl_road_mm > 23.0,
        "FL should hit end bump peak, got {max_fl_road_mm} mm"
    );
    assert!(
        max_rl_road_mm > 23.0,
        "RL must also hit end bump peak before active_duration_s ends, got {max_rl_road_mm} mm"
    );
}
