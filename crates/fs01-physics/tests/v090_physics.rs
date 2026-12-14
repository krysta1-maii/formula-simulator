use std::sync::Arc;

use fs01_physics::{
    config::{
        BoundaryConditionV1, DriverSpecV1, PhysicsInputV1, SetupV1, VehicleSpecV1,
        DEFAULT_SURFACE_GRIP,
    },
    curve::{
        AeroDisturbanceChannelV1, CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1,
        DecoupledGripChannelV1, DriverInputChannelV1, ExcitationDomain, ExcitationFunctionsV1,
        PiecewiseCurveV1, RoadHeightChannelV1, WheelDispatchMode,
    },
    dynamics::{Evaluation, Sim, SIM_DT},
    episode::{
        solve_episode_bundle, EpisodeJob, EpisodeSolveRequest, EpisodeTerminationKind,
        EpisodeTrackSpec,
    },
    telemetry::{
        compute_maneuver_summary, write_telemetry_sample_into, DepartureKind,
        TELEMETRY_SAMPLE_SCALAR_COUNT,
    },
};

#[cfg(feature = "wire")]
use fs01_physics::{
    episode::{
        encode_episode_bundle_binary, parse_episode_solve_request_lite,
        EPISODE_BUNDLE_HEADER_BYTES, EPISODE_BUNDLE_MAGIC, EPISODE_BUNDLE_VERSION,
    },
    frame_pack::FRAME_PAIR_SCALAR_COUNT,
    json_lite::{self, JVal},
};

#[cfg(feature = "rayon")]
use fs01_physics::episode::{
    solve_episode_bundle_parallel, solve_episode_bundle_parallel_cancellable_with_hook,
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
fn episode_job_batch_comparison_runs_endogenously_and_matches_parallel() {
    let mut soft = SetupV1::f1_2026_default();
    soft.torsion_rate_f = 1050.0;
    soft.torsion_rate_r = 1250.0;

    let base = SetupV1::f1_2026_default();

    let mut stiff = SetupV1::f1_2026_default();
    stiff.torsion_rate_f = 2500.0;
    stiff.torsion_rate_r = 2800.0;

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

    let req = EpisodeSolveRequest {
        episode_epoch: 1,
        tracks: vec![
            EpisodeTrackSpec {
                id: String::from("soft"),
                label: String::from("Soft Springs"),
                vehicle: VehicleSpecV1::f1_2026_default(),
                setup: soft,
            },
            EpisodeTrackSpec {
                id: String::from("base"),
                label: String::from("Baseline"),
                vehicle: VehicleSpecV1::f1_2026_default(),
                setup: base,
            },
            EpisodeTrackSpec {
                id: String::from("stiff"),
                label: String::from("Stiff Springs"),
                vehicle: VehicleSpecV1::f1_2026_default(),
                setup: stiff,
            },
        ],
        boundary,
        excitation: Some(exc),
        driver: DriverSpecV1::f1_2026_default(),
        step_hz: 500,
        seed: 1,
        chunk_samples: 64,
    };

    let mut job = EpisodeJob::new(req.clone()).expect("episode job");
    while !job.is_done() {
        let _ = job.step_chunk_with(64, |_, _| {});
    }
    let seq = job.finish();
    assert_eq!(seq.tracks.len(), 3);
    assert_eq!(seq.tracks[0].sample_count, seq.tracks[1].sample_count);
    assert_eq!(seq.tracks[1].sample_count, seq.tracks[2].sample_count);
    assert_eq!(
        seq.tracks[0].total_duration_s.to_bits(),
        seq.tracks[2].total_duration_s.to_bits()
    );
    for track in &seq.tracks {
        assert_eq!(track.termination_kind, EpisodeTerminationKind::Settled);
        assert!(track.settling_time_s.is_some());
        assert!(track.sample_count > 50);
        assert_eq!(
            track.telemetry_f64.len(),
            track.sample_count * TELEMETRY_SAMPLE_SCALAR_COUNT
        );
    }

    let soft_cplv = seq.tracks[0].summary.as_ref().unwrap().cplv_n;
    let stiff_cplv = seq.tracks[2].summary.as_ref().unwrap().cplv_n;
    assert!((soft_cplv - stiff_cplv).abs() > 1.0);

    #[cfg(feature = "rayon")]
    {
        let par = solve_episode_bundle_parallel(&req).expect("parallel rayon batch");
        assert_eq!(par.tracks.len(), 3);
        for (a, b) in seq.tracks.iter().zip(&par.tracks) {
            assert_eq!(a.id, b.id);
            assert_eq!(a.sample_count, b.sample_count);
            assert_eq!(a.frames_f64.len(), b.frames_f64.len());
            for (fa, fb) in a.frames_f64.iter().zip(&b.frames_f64) {
                assert_eq!(fa.to_bits(), fb.to_bits());
            }
            for (ta, tb) in a.telemetry_f64.iter().zip(&b.telemetry_f64) {
                assert_eq!(ta.to_bits(), tb.to_bits());
            }
        }
    }

    #[cfg(feature = "wire")]
    {
        let bin = encode_episode_bundle_binary(&seq);
        assert_eq!(&bin[0..4], &EPISODE_BUNDLE_MAGIC);
        let version = u32::from_le_bytes(bin[4..8].try_into().unwrap());
        let track_count = u32::from_le_bytes(bin[8..12].try_into().unwrap());
        let frame_stride = u32::from_le_bytes(bin[12..16].try_into().unwrap());
        let tel_stride = u32::from_le_bytes(bin[16..20].try_into().unwrap());
        let meta_len = u32::from_le_bytes(bin[32..36].try_into().unwrap()) as usize;
        let payload_off = u32::from_le_bytes(bin[36..40].try_into().unwrap()) as usize;
        let total_f_words = u32::from_le_bytes(bin[40..44].try_into().unwrap()) as usize;
        let total_t_words = u32::from_le_bytes(bin[44..48].try_into().unwrap()) as usize;
        assert_eq!(version, EPISODE_BUNDLE_VERSION);
        assert_eq!(track_count, 3);
        assert_eq!(frame_stride, FRAME_PAIR_SCALAR_COUNT as u32);
        assert_eq!(tel_stride, TELEMETRY_SAMPLE_SCALAR_COUNT as u32);

        let expected_off = (EPISODE_BUNDLE_HEADER_BYTES + meta_len + 7) & !7;
        assert_eq!(payload_off, expected_off);
        assert_eq!(payload_off % 8, 0);
        assert_eq!(bin.len(), payload_off + (total_f_words + total_t_words) * 8);

        let meta_str = std::str::from_utf8(
            &bin[EPISODE_BUNDLE_HEADER_BYTES..EPISODE_BUNDLE_HEADER_BYTES + meta_len],
        )
        .expect("utf8 meta");
        let meta_jval = json_lite::parse(meta_str).expect("valid meta json");
        let tracks_arr = meta_jval
            .get("tracks")
            .and_then(JVal::as_array)
            .expect("tracks array");
        assert_eq!(tracks_arr.len(), 3);

        let req_json = r#"{
          "episodeEpoch": 2,
          "tracks": [
            { "id": "p1", "label": "Soft", "setup": { "torsionRateF": 1100 } },
            { "id": "p2", "label": "Stiff", "setup": { "torsionRateF": 2200 } }
          ],
          "boundary": { "speedKph": 120, "speedHold": true },
          "excitation": null,
          "stepHz": 500,
          "seed": 0
        }"#;
        let parsed_val = json_lite::parse(req_json).expect("parse req json");
        let parsed_req = parse_episode_solve_request_lite(&parsed_val).expect("parse req");
        let parsed_res = solve_episode_bundle(&parsed_req).expect("run parsed req");
        assert_eq!(parsed_res.tracks.len(), 2);
        assert_eq!(parsed_res.tracks[0].id, "p1");
        assert_eq!(parsed_res.tracks[1].id, "p2");
    }
}

#[test]
fn episode_job_aligns_stiff_vs_soft_damper_duration_and_matches_parallel() {
    let bump = make_bump_curve(0.1, 0.35, 25.0);
    let exc = ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: 0.4,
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
    };
    let mut stiff = SetupV1::f1_2026_default();
    stiff.damper_rate_f *= 1.8;
    stiff.damper_rate_r *= 1.8;
    let mut soft = SetupV1::f1_2026_default();
    soft.damper_rate_f *= 0.25;
    soft.damper_rate_r *= 0.25;

    let req = EpisodeSolveRequest {
        episode_epoch: 3,
        tracks: vec![
            EpisodeTrackSpec {
                id: String::from("stiff"),
                label: String::from("Stiff"),
                vehicle: VehicleSpecV1::f1_2026_default(),
                setup: stiff,
            },
            EpisodeTrackSpec {
                id: String::from("soft"),
                label: String::from("Soft"),
                vehicle: VehicleSpecV1::f1_2026_default(),
                setup: soft,
            },
        ],
        boundary: BoundaryConditionV1::default(),
        excitation: Some(exc),
        driver: DriverSpecV1::f1_2026_default(),
        step_hz: 500,
        seed: 0,
        chunk_samples: 64,
    };
    let seq = solve_episode_bundle(&req).expect("sequential episode bundle");
    assert_eq!(seq.tracks.len(), 2);
    assert_eq!(seq.tracks[0].sample_count, seq.tracks[1].sample_count);
    assert_eq!(
        seq.tracks[0].total_duration_s.to_bits(),
        seq.tracks[1].total_duration_s.to_bits()
    );
    assert!(
        seq.tracks[0].settling_time_s.unwrap() < seq.tracks[1].settling_time_s.unwrap()
    );
    #[cfg(feature = "rayon")]
    {
        let par = solve_episode_bundle_parallel(&req).expect("parallel episode bundle");
        assert_eq!(seq.tracks[0].sample_count, par.tracks[0].sample_count);
        assert_eq!(seq.tracks[1].sample_count, par.tracks[1].sample_count);
        for (a, b) in seq.tracks.iter().zip(&par.tracks) {
            for (ta, tb) in a.telemetry_f64.iter().zip(&b.telemetry_f64) {
                assert_eq!(ta.to_bits(), tb.to_bits());
            }
        }
    }
}

#[test]
fn episode_job_rejects_unassembled_suspension_input() {
    let mut broken = VehicleSpecV1::f1_2026_default();
    broken.front_suspension.lower_front_len = 0.05;
    let req = EpisodeSolveRequest {
        episode_epoch: 4,
        tracks: vec![EpisodeTrackSpec {
            id: String::from("broken"),
            label: String::from("Broken"),
            vehicle: broken,
            setup: SetupV1::f1_2026_default(),
        }],
        boundary: BoundaryConditionV1::default(),
        excitation: None,
        driver: DriverSpecV1::f1_2026_default(),
        step_hz: 500,
        seed: 0,
        chunk_samples: 64,
    };
    let err = EpisodeJob::new(req).err().expect("unassembled input must fail");
    assert_eq!(err.code, "E_INFEASIBLE");
}

#[cfg(feature = "wire")]
#[test]
fn episode_solve_parser_rejects_invalid_seed_step_hz_and_proto_keys() {
    for bad in [
        r#"{"episodeEpoch":1,"tracks":[{"id":"a"}],"seed":-1}"#,
        r#"{"episodeEpoch":1,"tracks":[{"id":"a"}],"seed":1.5}"#,
        r#"{"episodeEpoch":1,"tracks":[{"id":"a"}],"seed":"abc"}"#,
        r#"{"episodeEpoch":1,"tracks":[{"id":"a"}],"stepHz":750}"#,
        r#"{"episodeEpoch":1,"tracks":[{"id":"a"}],"__proto__":{}}"#,
        r#"{"episodeEpoch":1,"tracks":[{"id":""}]}"#,
    ] {
        let val = json_lite::parse(bad).unwrap();
        let Err(err) = parse_episode_solve_request_lite(&val) else {
            panic!("expected rejection for {bad}");
        };
        assert_eq!(err.code, "E_BAD_CONFIG", "unexpected error code for {bad}");
    }
}

#[cfg(feature = "rayon")]
#[test]
fn episode_bundle_parallel_cancellable_aborts_mid_solve() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    let bump = make_bump_curve(0.1, 2.0, 20.0);
    let exc = ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: 4.0,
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
    };
    let req = EpisodeSolveRequest {
        episode_epoch: 5,
        tracks: vec![
            EpisodeTrackSpec {
                id: String::from("p1"),
                label: String::from("P1"),
                vehicle: VehicleSpecV1::f1_2026_default(),
                setup: SetupV1::f1_2026_default(),
            },
            EpisodeTrackSpec {
                id: String::from("p2"),
                label: String::from("P2"),
                vehicle: VehicleSpecV1::f1_2026_default(),
                setup: SetupV1::f1_2026_default(),
            },
        ],
        boundary: BoundaryConditionV1::default(),
        excitation: Some(exc),
        driver: DriverSpecV1::f1_2026_default(),
        step_hz: 500,
        seed: 0,
        chunk_samples: 8,
    };
    let cancel = AtomicBool::new(false);
    let samples_seen = AtomicUsize::new(0);
    let res = solve_episode_bundle_parallel_cancellable_with_hook(
        &req,
        &cancel,
        |_track_idx, chunk_samples| {
            if samples_seen.fetch_add(chunk_samples, Ordering::AcqRel) >= 16 {
                cancel.store(true, Ordering::Release);
            }
        },
    )
    .unwrap();
    assert!(res.is_none());
    assert!(samples_seen.load(Ordering::Acquire) < 200);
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
