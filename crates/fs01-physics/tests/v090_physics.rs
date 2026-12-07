use std::sync::Arc;

use fs01_physics::{
    config::{ConditionV3, InputV3, Regime, RigConfigV3, Venue},
    curve::{
        AeroDisturbanceChannelV1, CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1,
        DecoupledGripChannelV1, DriverInputChannelV1, ExcitationDomain, ExcitationProgramV1,
        PiecewiseCurveV1, RoadHeightChannelV1, WheelDispatchMode,
    },
    dynamics::{Evaluation, Sim, SIM_DT},
    json_lite,
    preset_compare::{
        encode_preset_comparison_binary, parse_preset_comparison_request_lite,
        run_preset_comparison, run_preset_comparison_parallel, PresetCompareEntry,
        PresetCompareRequest, PRESET_COMPARE_MAGIC,
    },
    telemetry::{
        compute_maneuver_summary, write_telemetry_sample_into, DepartureKind,
        TELEMETRY_SAMPLE_SCALAR_COUNT,
    },
};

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
    let cfg = RigConfigV3 {
        // Use Venue::Rig with Cruise regime + ExcitationProgramV1 -> tests Venue dual-track full-speed isolation!
        condition: ConditionV3 {
            venue: Venue::Rig,
            regime: Regime::Cruise,
            speed_kph: 180.0,
            speed_hold: false,
            surface_grip: 1.4,
            ..ConditionV3::default()
        },
        ..RigConfigV3::default()
    };

    let right_ice = PiecewiseCurveV1::linear(0.0, 0.20, 4.0, 0.20);
    let left_dry = PiecewiseCurveV1::linear(0.0, 1.0, 4.0, 1.0);
    let program = Arc::new(ExcitationProgramV1 {
        version: 1,
        domain: ExcitationDomain::TimeT,
        start_time: Some(0.05),
        span: 1.5,
        tail_duration_s: 0.2,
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
    });

    let mut sim = Sim::new(cfg.to_flat_v08());
    sim.apply_input(InputV3 {
        program: Some(program),
        ..InputV3::default()
    });

    let mut eval = Evaluation::default();
    let mut rec = [0.0_f64; TELEMETRY_SAMPLE_SCALAR_COUNT];
    let mut max_abs_yaw_rate_deg = 0.0_f64;
    let mut saw_grip_split = false;

    for step in 0..500 {
        sim.step_into(SIM_DT, &mut eval);
        if step % 5 == 0 {
            write_telemetry_sample_into(&sim, &eval, (step / 5 + 1) as u64, 0, &mut rec);
            max_abs_yaw_rate_deg = max_abs_yaw_rate_deg.max(rec[51].abs());
            if sim.time >= 0.1 && sim.time <= 1.0 {
                assert!((rec[78] - 1.0).abs() < 1e-6);
                assert!((rec[79] - 0.20).abs() < 1e-6);
                assert!((rec[80] - 1.0).abs() < 1e-6);
                assert!((rec[81] - 0.20).abs() < 1e-6);
                saw_grip_split = true;
            }
        }
    }

    assert!(saw_grip_split);
    // Must travel well beyond legacy 4.2 m Rig bound without clamping.
    assert!(
        sim.state.position.x > 25.0,
        "full-speed Rig must exceed 4.2m bound, got {}m",
        sim.state.position.x
    );
    assert!(!sim.flags.boundary);
    assert!(
        max_abs_yaw_rate_deg > 1.5,
        "mu-split braking must induce clear yaw rate, got {max_abs_yaw_rate_deg} deg/s"
    );
}

#[test]
fn aero_cop_and_cl_disturbance_activates_only_after_t_start_without_polluting_trim() {
    let cfg = RigConfigV3 {
        condition: ConditionV3 {
            venue: Venue::Rig,
            regime: Regime::Cruise,
            speed_kph: 260.0,
            speed_hold: true,
            ..ConditionV3::default()
        },
        ..RigConfigV3::default()
    };

    let t_start = 0.20;
    let program = Arc::new(ExcitationProgramV1 {
        version: 1,
        domain: ExcitationDomain::TimeT,
        start_time: Some(t_start),
        span: 1.0,
        tail_duration_s: 0.2,
        road: None,
        grip: None,
        aero: Some(AeroDisturbanceChannelV1 {
            cl_scale: Some(PiecewiseCurveV1::linear(0.0, 0.55, 1.0, 0.55)),
            cop_delta_pct: Some(PiecewiseCurveV1::linear(0.0, 12.0, 1.0, 12.0)),
        }),
        driver: None,
    });

    let mut base_sim = Sim::new(cfg.to_flat_v08());
    let mut dist_sim = Sim::new(cfg.to_flat_v08());
    dist_sim.apply_input(InputV3 {
        program: Some(program),
        ..InputV3::default()
    });

    // At t = 0 and before t_start (t = 0.10 s), aero must be untouched (zero trim pollution).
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

    // Step to t = 0.10 s (< t_start = 0.20 s): still identical aero balance & downforce.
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

    // Step past t_start to t = 0.50 s: downforce drops ~45%, aero balance shifts +12 pct, CoP moves forward!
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
    assert!((ev_d.aero.aero_balance_pct - (cfg.setup.aero_balance + 12.0)).abs() < 1e-6);
    assert!((rec[83] - (cfg.setup.aero_balance + 12.0)).abs() < 1e-6);
    assert!(ev_d.aero.x_cop > ev_b.aero.x_cop + 0.3);
}

#[test]
fn departure_diagnosis_detects_lockup_and_rear_oversteer_spin() {
    // 1. Sustained wheel lockup on low-grip full braking
    let lock_cfg = RigConfigV3 {
        condition: ConditionV3 {
            venue: Venue::Rig,
            regime: Regime::Cruise,
            speed_kph: 160.0,
            surface_grip: 0.6,
            ..ConditionV3::default()
        },
        ..RigConfigV3::default()
    };
    let lock_program = Arc::new(ExcitationProgramV1 {
        version: 1,
        domain: ExcitationDomain::TimeT,
        start_time: Some(0.05),
        span: 1.5,
        tail_duration_s: 0.2,
        road: None,
        grip: None,
        aero: None,
        driver: Some(DriverInputChannelV1 {
            steer_deg: None,
            throttle: None,
            brake: Some(PiecewiseCurveV1::linear(0.0, 1.0, 1.5, 1.0)),
        }),
    });
    let mut sim = Sim::new(lock_cfg.to_flat_v08());
    sim.apply_input(InputV3 {
        program: Some(lock_program),
        ..InputV3::default()
    });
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

    // 2. Rear oversteer spin (|beta| > 25 deg): high speed steer + rear icy patch
    let spin_cfg = RigConfigV3 {
        condition: ConditionV3 {
            venue: Venue::Rig,
            regime: Regime::Cruise,
            speed_kph: 180.0,
            speed_hold: false,
            surface_grip: 1.3,
            ..ConditionV3::default()
        },
        ..RigConfigV3::default()
    };
    let rear_ice = PiecewiseCurveV1::linear(0.0, 0.15, 2.0, 0.15);
    let spin_program = Arc::new(ExcitationProgramV1 {
        version: 1,
        domain: ExcitationDomain::TimeT,
        start_time: Some(0.05),
        span: 2.0,
        tail_duration_s: 0.2,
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
    });
    let mut spin_sim = Sim::new(spin_cfg.to_flat_v08());
    spin_sim.apply_input(InputV3 {
        program: Some(spin_program),
        ..InputV3::default()
    });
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
    assert!(saw_spin_flag, "sample flags bits 6..8 must mark rear_oversteer_spin");
    let spin_summary = compute_maneuver_summary(&spin_packed, Some(2.0)).expect("spin summary");
    assert_eq!(spin_summary.departure.kind, DepartureKind::RearOversteerSpin);
    assert!(spin_summary.departure.trigger_time_s.is_some());
}

#[test]
fn binary_batch_preset_comparison_matches_sequential_and_parallel_bit_for_bit() {
    let mut soft = RigConfigV3::default();
    soft.setup.wheel_rate_f = 95.0;
    soft.setup.wheel_rate_r = 110.0;

    let base = RigConfigV3::default();

    let mut stiff = RigConfigV3::default();
    stiff.setup.wheel_rate_f = 240.0;
    stiff.setup.wheel_rate_r = 260.0;

    let cond = ConditionV3 {
        venue: Venue::Rig,
        regime: Regime::Cruise,
        speed_kph: 144.0,
        speed_hold: true,
        ..ConditionV3::default()
    };
    let bump = make_bump_curve(8.0, 11.0, 25.0);
    let program = Arc::new(ExcitationProgramV1 {
        version: 1,
        domain: ExcitationDomain::DistanceX,
        start_time: Some(0.0),
        span: 40.0,
        tail_duration_s: 0.4,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Left),
            corners: [Some(bump.clone()), None, Some(bump), None],
        }),
        grip: None,
        aero: None,
        driver: None,
    });

    let req = PresetCompareRequest {
        presets: vec![
            PresetCompareEntry {
                id: String::from("soft"),
                label: String::from("Soft Springs"),
                config: soft,
            },
            PresetCompareEntry {
                id: String::from("base"),
                label: String::from("Baseline"),
                config: base,
            },
            PresetCompareEntry {
                id: String::from("stiff"),
                label: String::from("Stiff Springs"),
                config: stiff,
            },
        ],
        condition: Some(cond),
        input: InputV3 {
            program: Some(program),
            ..InputV3::default()
        },
        duration_s: None,
        step_hz: 500,
        seed: 1,
    };

    let seq = run_preset_comparison(&req).expect("sequential batch");
    let par = run_preset_comparison_parallel(&req).expect("parallel rayon batch");
    assert_eq!(seq.stride, TELEMETRY_SAMPLE_SCALAR_COUNT);
    assert_eq!(seq.items.len(), 3);
    assert_eq!(par.items.len(), 3);

    for (a, b) in seq.items.iter().zip(&par.items) {
        assert_eq!(a.id, b.id);
        assert_eq!(a.sample_count, b.sample_count);
        assert!(a.sample_count > 50);
        assert_eq!(a.words.len(), a.sample_count * TELEMETRY_SAMPLE_SCALAR_COUNT);
        for (wa, wb) in a.words.iter().zip(&b.words) {
            assert_eq!(wa.to_bits(), wb.to_bits());
        }
    }

    // Soft vs Stiff must produce distinct suspension responses (peak heave / CPLV).
    let soft_cplv = seq.items[0].summary.as_ref().unwrap().cplv_n;
    let stiff_cplv = seq.items[2].summary.as_ref().unwrap().cplv_n;
    assert!((soft_cplv - stiff_cplv).abs() > 1.0);

    // Binary encoding check (magic, 8-byte alignment, exact f64 round-trip, zero JSON float arrays).
    let bin = encode_preset_comparison_binary(&par);
    assert_eq!(&bin[0..4], &PRESET_COMPARE_MAGIC);
    let version = u32::from_le_bytes(bin[4..8].try_into().unwrap());
    let preset_count = u32::from_le_bytes(bin[8..12].try_into().unwrap());
    let stride = u32::from_le_bytes(bin[12..16].try_into().unwrap());
    let meta_len = u32::from_le_bytes(bin[24..28].try_into().unwrap()) as usize;
    let total_words = u32::from_le_bytes(bin[28..32].try_into().unwrap()) as usize;
    assert_eq!(version, 1);
    assert_eq!(preset_count, 3);
    assert_eq!(stride, 84);

    let data_offset = (32 + meta_len + 7) & !7;
    assert_eq!(data_offset % 8, 0);
    assert_eq!(bin.len(), data_offset + total_words * 8);

    // Verify metadata JSON is valid and compact (no float telemetry array blobs).
    let meta_str = std::str::from_utf8(&bin[32..32 + meta_len]).expect("utf8 meta");
    let meta_jval = json_lite::parse(meta_str).expect("valid meta json");
    let meta_arr = meta_jval.as_array().expect("meta array");
    assert_eq!(meta_arr.len(), 3);
    assert!(meta_len < 4096, "metadata JSON must stay compact, got {meta_len} B");

    // Verify first and last f64 words match bit-for-bit.
    let first_f64 = f64::from_le_bytes(bin[data_offset..data_offset + 8].try_into().unwrap());
    assert_eq!(first_f64.to_bits(), par.items[0].words[0].to_bits());
    let last_word_off = bin.len() - 8;
    let last_f64 = f64::from_le_bytes(bin[last_word_off..last_word_off + 8].try_into().unwrap());
    assert_eq!(
        last_f64.to_bits(),
        par.items[2].words.last().unwrap().to_bits()
    );

    // Also verify wire JSON request parser round-trip.
    let req_json = r#"{
      "presets": [
        { "id": "p1", "label": "Soft", "config": { "setup": { "wheelRateF": 100 } } },
        { "id": "p2", "label": "Stiff", "config": { "setup": { "wheelRateF": 220 } } }
      ],
      "condition": { "venue": "rig", "regime": "cruise", "speedKph": 120, "speedHold": true },
      "input": {
        "program": {
          "version": 1,
          "domain": "time_t",
          "startTime": 0.0,
          "span": 0.5,
          "tailDurationS": 0.1,
          "road": null,
          "grip": null,
          "aero": null,
          "driver": null
        }
      },
      "stepHz": 500
    }"#;
    let parsed_val = json_lite::parse(req_json).expect("parse req json");
    let parsed_req = parse_preset_comparison_request_lite(&parsed_val).expect("parse req");
    let parsed_res = run_preset_comparison(&parsed_req).expect("run parsed req");
    assert_eq!(parsed_res.items.len(), 2);
    assert_eq!(parsed_res.items[0].id, "p1");
    assert_eq!(parsed_res.items[1].id, "p2");
}

#[test]
fn static_rig_program_latches_full_speed_bounds_after_program_ends_and_resets_cleanly() {
    let cfg = RigConfigV3 {
        condition: ConditionV3 {
            venue: Venue::Rig,
            regime: Regime::Static,
            speed_kph: 0.0,
            speed_hold: false,
            ..ConditionV3::default()
        },
        ..RigConfigV3::default()
    };

    let launch_program = Arc::new(ExcitationProgramV1 {
        version: 1,
        domain: ExcitationDomain::TimeT,
        start_time: Some(0.0),
        span: 1.5,
        tail_duration_s: 0.2,
        road: None,
        grip: None,
        aero: None,
        driver: Some(DriverInputChannelV1 {
            steer_deg: None,
            throttle: Some(PiecewiseCurveV1::linear(0.0, 1.0, 1.5, 1.0)),
            brake: None,
        }),
    });

    let flat = cfg.to_flat_v08();
    let mut sim = Sim::new(flat);
    assert!(!sim.full_speed_rig);
    sim.apply_input(InputV3 {
        program: Some(launch_program),
        ..InputV3::default()
    });
    assert!(sim.full_speed_rig);

    let mut eval = Evaluation::default();
    // Run to t = 1.60 s (still in tail before should_stop at 1.70 s).
    for _ in 0..800 {
        sim.step_into(SIM_DT, &mut eval);
    }
    assert!(sim.program.is_some());
    let x_before_end = sim.state.position.x;
    assert!(
        x_before_end > 10.0,
        "launch program should travel well past 4.2m rig bound, got {x_before_end}m"
    );

    // Step past program completion (t = 1.70 s) out to t = 2.40 s.
    for _ in 0..400 {
        sim.step_into(SIM_DT, &mut eval);
    }
    assert!(
        sim.program.is_none(),
        "program should have terminated after active + tail duration"
    );
    assert!(sim.full_speed_rig, "full_speed_rig latch must remain sticky");
    assert!(
        !sim.flags.boundary,
        "post-program static Rig vehicle must not collapse into 4.2m boundary"
    );
    assert!(
        sim.state.position.x > x_before_end,
        "vehicle must keep coasting forward past {x_before_end}m, got {}m",
        sim.state.position.x
    );
    assert!(
        sim.state.velocity.x > 1.0 && sim.state.wheel_omega[0] > 1.0,
        "velocity/wheel_omega must not be zeroed after program ends"
    );

    // Reset must clear full_speed_rig and restore legacy 4.2m Rig bound when no program is applied.
    sim.reset(flat);
    assert!(!sim.full_speed_rig);
    sim.apply_input(InputV3 {
        throttle: 1.0,
        ..InputV3::default()
    });
    assert!(!sim.full_speed_rig);
    for _ in 0..1000 {
        sim.step_into(SIM_DT, &mut eval);
    }
    assert!(
        sim.flags.boundary,
        "without ExcitationProgramV1, Venue::Rig + Regime::Static must preserve legacy 4.2m bound"
    );
    assert!(
        sim.state.position.x <= 4.2 + 1e-9,
        "legacy 4.2m clamp must remain intact when program is None, got {}m",
        sim.state.position.x
    );
}

#[test]
fn program_steering_recalibrates_on_tail_entry_instead_of_staying_stuck() {
    let cfg = RigConfigV3 {
        condition: ConditionV3 {
            venue: Venue::Rig,
            regime: Regime::Cruise,
            speed_kph: 144.0,
            speed_hold: true,
            ..ConditionV3::default()
        },
        ..RigConfigV3::default()
    };

    let program = Arc::new(ExcitationProgramV1 {
        version: 1,
        domain: ExcitationDomain::TimeT,
        start_time: Some(0.0),
        span: 0.4,
        tail_duration_s: 0.4,
        road: None,
        grip: None,
        aero: None,
        driver: Some(DriverInputChannelV1 {
            steer_deg: Some(PiecewiseCurveV1::linear(0.0, 6.0, 0.4, 6.0)),
            throttle: None,
            brake: None,
        }),
    });

    let mut sim = Sim::new(cfg.to_flat_v08());
    sim.apply_input(InputV3 {
        program: Some(program),
        ..InputV3::default()
    });

    let mut eval = Evaluation::default();
    // Step into active window (t = 0.20 s, 100 steps at 500 Hz).
    for _ in 0..100 {
        sim.step_into(SIM_DT, &mut eval);
    }
    assert!(sim.program_is_active());
    assert!(
        (sim.steer_applied - 6.0).abs() < 1e-6,
        "expected active steer 6 deg, got {}",
        sim.steer_applied
    );
    // Positive steer_deg turns left (-Z): lateral accel must be negative and outside front FR carries higher load than FL.
    assert!(
        eval.accel_lat_g < -0.1,
        "positive steer should produce negative accel_lat_g (left turn), got {}",
        eval.accel_lat_g
    );
    assert!(
        eval.corners[1].force > eval.corners[0].force,
        "left turn should load outside front FR ({}) more than FL ({})",
        eval.corners[1].force,
        eval.corners[0].force
    );

    // Step across active_duration_s = 0.40 s into tail (t = 0.44 s, +120 steps -> total 220 steps).
    for _ in 0..120 {
        sim.step_into(SIM_DT, &mut eval);
    }
    assert!(sim.program.is_some(), "program should still be in tail");
    assert!(!sim.program_is_active(), "program should no longer be active");
    assert!(
        sim.steer_applied.abs() < 1e-6,
        "steering must return to baseline upon entering tail, got {}",
        sim.steer_applied
    );
    assert!(
        sim.rack_shift.abs() < 1e-9,
        "rack_shift must recalibrate on tail entry, got {}",
        sim.rack_shift
    );
}

#[test]
fn distance_program_rear_axle_completes_full_span_before_active_ends() {
    let cfg = RigConfigV3 {
        condition: ConditionV3 {
            venue: Venue::Rig,
            regime: Regime::Cruise,
            speed_kph: 108.0, // 30 m/s
            speed_hold: true,
            ..ConditionV3::default()
        },
        ..RigConfigV3::default()
    };

    // Place a 25 mm kerb bump at the end of a 30 m span: [27.0, 29.5].
    let bump = make_bump_curve(27.0, 29.5, 25.0);
    let program = Arc::new(ExcitationProgramV1 {
        version: 1,
        domain: ExcitationDomain::DistanceX,
        start_time: Some(0.0),
        span: 30.0,
        tail_duration_s: 0.2,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Left),
            corners: [Some(bump.clone()), None, Some(bump), None],
        }),
        grip: None,
        aero: None,
        driver: None,
    });

    let mut sim = Sim::new(cfg.to_flat_v08());
    sim.apply_input(InputV3 {
        program: Some(program),
        ..InputV3::default()
    });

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

#[test]
fn preset_compare_respects_program_start_time_for_duration_and_settle_window() {
    let cfg = RigConfigV3 {
        condition: ConditionV3 {
            venue: Venue::Rig,
            regime: Regime::Cruise,
            speed_kph: 144.0,
            speed_hold: true,
            ..ConditionV3::default()
        },
        ..RigConfigV3::default()
    };

    // Delayed program starting at t = 0.50 s, active for 0.40 s (ends at 0.90 s), tail 0.50 s (total 1.40 s).
    let bump = make_bump_curve(0.0, 0.4, 30.0);
    let program = Arc::new(ExcitationProgramV1 {
        version: 1,
        domain: ExcitationDomain::TimeT,
        start_time: Some(0.50),
        span: 0.40,
        tail_duration_s: 0.50,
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
    });

    let req = PresetCompareRequest {
        presets: vec![PresetCompareEntry {
            id: String::from("delayed"),
            label: String::from("Delayed"),
            config: cfg,
        }],
        condition: None,
        input: InputV3 {
            program: Some(program),
            ..InputV3::default()
        },
        duration_s: None,
        step_hz: 500,
        seed: 1,
    };

    let res = run_preset_comparison(&req).expect("delayed preset compare");
    let item = &res.items[0];
    assert!(
        (item.duration_s - 1.40).abs() < 1e-6,
        "default duration must include start_time (0.50 + 0.40 + 0.50 = 1.40 s), got {}",
        item.duration_s
    );
    let summary = item.summary.as_ref().expect("summary");
    // settle_s must be measured after start_time + active_duration_s = 0.90 s (so <= 0.50 s tail).
    assert!(
        summary.settle_s <= 0.50 + 1e-6,
        "settle_s must be measured from start_time + active_duration_s (0.90s), got {}s",
        summary.settle_s
    );
}
