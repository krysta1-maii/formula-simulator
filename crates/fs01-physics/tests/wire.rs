use fs01_physics::{
    config::{
        ActuationMode, BoundaryConditionV1, MotionClassification, PhysicsInputV1, SetupV1,
        TireCompound, VehicleSpecV1, DEFAULT_SURFACE_GRIP,
    },
    curve::{
        CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1, ExcitationDomain,
        ExcitationFunctionsV1, PiecewiseCurveV1, RoadHeightChannelV1, WheelDispatchMode,
    },
    feasibility::{evaluate_feasibility_and_slices, FeasibilityEvalRequest, ParameterRangeSpecV1},
    json_lite::{self, JsonWriter},
    sweep::{
        parse_sweep_request_lite, run_sequential, write_sweep_result_json, CancellationToken,
        NumericSetupPath, SweepAxis, SweepMetric, SweepRequest,
    },
    trim::{compute_trim, TrimInput},
    wire::{
        parse_feasibility_eval_request_lite, parse_physics_input_lite, parse_physics_input_strict,
        write_feasibility_report_json, write_physics_input_json, write_trim_result_json,
        WireErrorCode,
    },
};
use serde_json::{json, Value};

#[test]
fn physics_input_v1_serde_and_json_lite_roundtrip_match_m0_camelcase() {
    let mut input = PhysicsInputV1::default();
    input.setup.fuel_mass = 35.0;
    input.setup.tire_compound = TireCompound::C5;
    input.setup.rod_length_delta_mm_f = 1.5;
    input.boundary.speed_kph = 180.0;
    input.boundary.target_lat_g = 1.8;
    input.boundary.speed_hold = true;
    input.excitation = Some(ExcitationFunctionsV1 {
        domain: ExcitationDomain::DistanceX,
        span: 25.0,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Left),
            corners: [
                Some(PiecewiseCurveV1 {
                    keyframes: vec![
                        CurveKeyframeV1 { x: 4.0, y: 0.0 },
                        CurveKeyframeV1 { x: 7.0, y: 0.0 },
                    ],
                    segments: vec![CurveSegmentV1 {
                        kind: CurveSegmentKind::Bump,
                        amplitude: Some(20.0),
                        cycles: None,
                        freq_start: None,
                        freq_end: None,
                    }],
                    clamp_outside: Some(false),
                }),
                None,
                None,
                None,
            ],
        }),
        grip: None,
        aero: None,
        driver: None,
    });

    let serde_text = serde_json::to_string(&input).expect("serde serialize");
    let serde_val: Value = serde_json::from_str(&serde_text).expect("serde parse");
    assert!(serde_val.get("vehicle").is_some());
    assert!(serde_val.get("setup").is_some());
    assert!(serde_val.get("boundary").is_some());
    assert!(serde_val.get("excitation").is_some());
    assert!(serde_val.get("view").is_none());
    assert_eq!(
        serde_val["vehicle"]["frontSuspension"]["cartridge"]["actuationMode"],
        "pushrod"
    );
    assert_eq!(
        serde_val["vehicle"]["rearSuspension"]["cartridge"]["actuationMode"],
        "pullrod"
    );
    assert_eq!(serde_val["setup"]["tireCompound"], "C5");
    assert!(serde_val["boundary"].get("venue").is_none());
    assert!(serde_val["boundary"].get("regime").is_none());
    assert!(serde_val["boundary"].get("turnRadiusM").is_none());
    assert!(serde_val["excitation"].get("tailDurationS").is_none());

    let parsed_serde: PhysicsInputV1 = serde_json::from_str(&serde_text).expect("serde roundtrip");
    assert_eq!(parsed_serde, input);

    let mut w = JsonWriter::with_capacity(4096);
    write_physics_input_json(&mut w, &input);
    let lite_text = w.finish();
    let lite_jval = json_lite::parse(&lite_text).expect("json_lite parse");
    let parsed_strict = parse_physics_input_strict(&lite_jval, "").expect("strict parse");
    assert_eq!(parsed_strict, input);
    let parsed_lite = parse_physics_input_lite(&lite_jval, "").expect("lite parse");
    assert_eq!(parsed_lite, input);
}

#[test]
fn l1_wire_rejects_unknown_fields_prototype_pollution_and_bad_curves() {
    let forbidden_cases = [
        json!({ "__proto__": { "polluted": true } }),
        json!({ "setup": { "constructor": 1 } }),
        json!({ "boundary": { "prototype": {} } }),
        json!({ "vehicle": { "frontSuspension": { "cartridge": { "__proto__": {} } } } }),
    ];
    for case in forbidden_cases {
        let jv = json_lite::parse(&case.to_string()).unwrap();
        let err = parse_physics_input_lite(&jv, "").expect_err("forbidden key must fail");
        assert_eq!(err.code, WireErrorCode::BadConfig);
    }

    let unknown_legacy = [
        json!({ "view": { "xray": true } }),
        json!({ "boundary": { "venue": "rig" } }),
        json!({ "boundary": { "regime": "cruise" } }),
        json!({ "boundary": { "turnRadiusM": 120.0 } }),
        json!({ "setup": { "wheelRateF": 140.0 } }),
        json!({ "excitation": { "domain": "time_t", "span": 1.0, "tailDurationS": 0.5 } }),
    ];
    for case in unknown_legacy {
        let jv = json_lite::parse(&case.to_string()).unwrap();
        let err = parse_physics_input_lite(&jv, "").expect_err("legacy field must be rejected");
        assert_eq!(err.code, WireErrorCode::BadConfig);
    }

    let bad_speed = json!({ "boundary": { "speedKph": -5.0 } });
    let jv = json_lite::parse(&bad_speed.to_string()).unwrap();
    assert!(parse_physics_input_lite(&jv, "").is_err());

    let non_monotonic_curve = json!({
        "excitation": {
            "domain": "time_t",
            "span": 1.0,
            "road": null,
            "grip": null,
            "aero": null,
            "driver": {
                "steerDeg": {
                    "keyframes": [{ "x": 0.5, "y": 0.0 }, { "x": 0.5, "y": 1.0 }],
                    "segments": [{ "kind": "linear" }]
                },
                "throttle": null,
                "brake": null
            }
        }
    });
    let jv = json_lite::parse(&non_monotonic_curve.to_string()).unwrap();
    assert!(parse_physics_input_lite(&jv, "").is_err());

    let mismatched_segments = json!({
        "excitation": {
            "domain": "time_t",
            "span": 1.0,
            "road": null,
            "grip": null,
            "aero": null,
            "driver": {
                "steerDeg": {
                    "keyframes": [{ "x": 0.0, "y": 0.0 }, { "x": 1.0, "y": 1.0 }],
                    "segments": []
                },
                "throttle": null,
                "brake": null
            }
        }
    });
    let jv = json_lite::parse(&mismatched_segments.to_string()).unwrap();
    assert!(parse_physics_input_lite(&jv, "").is_err());

    let strict_missing = json!({ "setup": { "fuelMass": 10.0 } });
    let jv = json_lite::parse(&strict_missing.to_string()).unwrap();
    assert!(parse_physics_input_strict(&jv, "").is_err());
    let partial_ok = parse_physics_input_lite(&jv, "").expect("partial lite ok");
    assert_eq!(partial_ok.setup.fuel_mass, 10.0);
    assert_eq!(
        partial_ok.vehicle.front_suspension.cartridge.actuation_mode,
        ActuationMode::Pushrod
    );
}

#[test]
fn boundary_normalization_and_classification_follow_m0_contract() {
    let mut b = BoundaryConditionV1 {
        speed_kph: 0.0,
        target_lat_g: 2.5,
        slope_deg: 0.0,
        bank_deg: 0.0,
        surface_grip: DEFAULT_SURFACE_GRIP,
        speed_hold: true,
    };
    let norm = b.normalized();
    assert_eq!(norm.speed_kph, 0.0);
    assert_eq!(norm.target_lat_g, 0.0);
    assert!(!norm.speed_hold);
    assert_eq!(norm.classification(), MotionClassification::Static);

    b.speed_kph = 180.0;
    b.target_lat_g = 0.0;
    assert_eq!(b.classification(), MotionClassification::Cruise);

    b.target_lat_g = 1.5;
    assert_eq!(b.classification(), MotionClassification::Corner);

    let input = PhysicsInputV1 {
        vehicle: VehicleSpecV1::f1_2026_default(),
        setup: SetupV1::f1_2026_default(),
        boundary: b,
        excitation: None,
        driver: fs01_physics::config::DriverSpecV1::f1_2026_default(),
    };
    let trim = compute_trim(&TrimInput::new(&input));
    let mut w = JsonWriter::with_capacity(1024);
    write_trim_result_json(&mut w, &trim);
    let trim_val: Value = serde_json::from_str(&w.finish()).unwrap();
    assert_eq!(trim_val["classification"], "corner");
    assert!(trim_val.get("cornerRadiusM").is_some());
    assert!(trim_val.get("regime").is_none());
    assert!(trim_val.get("turnRadiusM").is_none());
}

#[test]
fn feasibility_eval_request_and_report_wire_roundtrip_and_deep_water_slices() {
    let mut input = PhysicsInputV1::default();
    input.boundary.speed_kph = 160.0;
    input.boundary.target_lat_g = 4.6;
    input.boundary.surface_grip = 0.7;
    let req = FeasibilityEvalRequest {
        input,
        parameter_ranges: vec![
            ParameterRangeSpecV1 {
                path: "boundary.targetLatG".to_owned(),
                min: 0.0,
                max: 5.0,
            },
            ParameterRangeSpecV1 {
                path: "boundary.surfaceGrip".to_owned(),
                min: 0.4,
                max: 2.0,
            },
            ParameterRangeSpecV1 {
                path: "setup.aeroLevel".to_owned(),
                min: 0.0,
                max: 100.0,
            },
        ],
    };

    let req_json = serde_json::to_string(&req).expect("serde feasibility req");
    let req_jval = json_lite::parse(&req_json).unwrap();
    let parsed_req = parse_feasibility_eval_request_lite(&req_jval).expect("lite feasibility req");
    assert_eq!(parsed_req.parameter_ranges.len(), 3);

    let report = evaluate_feasibility_and_slices(&parsed_req);
    assert!(!report.feasible);
    assert!(!report.violations.is_empty());
    assert_eq!(report.slices.len(), 3);

    let mut w = JsonWriter::with_capacity(2048);
    write_feasibility_report_json(&mut w, &report);
    let report_val: Value = serde_json::from_str(&w.finish()).unwrap();
    assert_eq!(report_val["feasible"], false);
    assert!(!report_val["violations"].as_array().unwrap().is_empty());
    assert_eq!(report_val["slices"].as_array().unwrap().len(), 3);
    assert!(report_val["slices"][0]["bestApproachValue"].is_f64());
    assert!(report_val["slices"][0]["minViolationMargin"].is_f64());
}

#[test]
fn sweep_request_and_result_json_lite_roundtrip_align_with_serde() {
    let req = SweepRequest {
        run_id: "wire-sweep-1".to_owned(),
        base: PhysicsInputV1::default(),
        axes: [
            SweepAxis {
                path: NumericSetupPath::TorsionRateF,
                start: 1200.0,
                end: 1800.0,
                count: 2,
            },
            SweepAxis {
                path: NumericSetupPath::ArbRateF,
                start: 100.0,
                end: 500.0,
                count: 2,
            },
        ],
        metrics: vec![SweepMetric::CplvN, SweepMetric::SettlingTimeS],
        step_hz: 500,
        seed: 7,
    };

    let req_str = serde_json::to_string(&req).unwrap();
    let req_jv = json_lite::parse(&req_str).unwrap();
    let parsed = parse_sweep_request_lite(&req_jv).expect("parse sweep lite");
    assert_eq!(parsed, req);

    let result = run_sequential(&parsed, &CancellationToken::new()).expect("run sweep");
    let mut w = JsonWriter::with_capacity(2048);
    write_sweep_result_json(&mut w, &result);
    let out_val: Value = serde_json::from_str(&w.finish()).unwrap();
    assert_eq!(out_val["runId"], "wire-sweep-1");
    assert_eq!(out_val["status"], "completed");
    assert_eq!(out_val["completedCount"], 4);
    assert_eq!(out_val["inputHash"].as_str().unwrap().len(), 64);
    assert_eq!(out_val["sweepRequestHash"].as_str().unwrap().len(), 64);
    assert_eq!(out_val["metrics"][1]["metric"], "settlingTimeS");
}

#[test]
fn driver_spec_wire_roundtrip_defaults_and_range_validation() {
    let mut input = PhysicsInputV1::default();
    input.driver.mode = fs01_physics::config::DriverModeV1::Custom;
    input.driver.params.preview_time_s = 0.40;
    input.driver.params.yaw_damping_ratio = 1.10;
    input.driver.params.actuator_lag_s = 0.080;
    input.driver.params.max_steer_rate_deg_s = 600.0;
    input.driver.params.speed_time_constant_s = 0.90;

    let mut w = JsonWriter::with_capacity(2048);
    write_physics_input_json(&mut w, &input);
    let raw = w.finish();
    let jv = json_lite::parse(&raw).expect("parse driver json");
    let parsed = parse_physics_input_strict(&jv, "").expect("strict parse with driver");
    assert_eq!(parsed, input);

    let serde_parsed: PhysicsInputV1 = serde_json::from_str(&raw).expect("serde parse driver");
    assert_eq!(serde_parsed, input);

    let omitted = json_lite::parse("{}").expect("empty object");
    let def_parsed = parse_physics_input_lite(&omitted, "").expect("omitted driver defaults");
    assert_eq!(
        def_parsed.driver.mode,
        fs01_physics::config::DriverModeV1::OpenLoopHold
    );
    assert_eq!(
        def_parsed.driver.params,
        fs01_physics::DriverRegulatorParams::f1_benchmark()
    );

    let bad_lag = json_lite::parse(r#"{"driver":{"mode":"custom","params":{"actuatorLagS":0.5}}}"#)
        .expect("bad lag json");
    assert!(parse_physics_input_lite(&bad_lag, "").is_err());
}

#[test]
fn driver_spec_wire_symmetry_rejects_null_and_missing_required_fields() {
    use fs01_physics::episode::parse_episode_solve_request_lite;
    use fs01_physics::wire::parse_driver_lite;

    let full_params = json!({
        "previewTimeS": 0.25,
        "yawDampingRatio": 0.85,
        "actuatorLagS": 0.025,
        "maxSteerRateDegS": 800.0,
        "speedTimeConstantS": 0.60
    });
    let full_driver = json!({
        "mode": "f1_benchmark",
        "params": full_params
    });

    let valid_driver_jv = json_lite::parse(&full_driver.to_string()).unwrap();
    let parsed_driver = parse_driver_lite(&valid_driver_jv, "driver").expect("complete driver ok");
    assert_eq!(parsed_driver.mode, fs01_physics::config::DriverModeV1::F1Benchmark);

    let invalid_driver_payloads = [
        json!(null),
        json!({}),
        json!({ "mode": "f1_benchmark" }),
        json!({ "params": full_params }),
        json!({ "mode": "custom", "params": null }),
        json!({ "mode": "custom", "params": {} }),
        json!({ "mode": "custom", "params": { "previewTimeS": 0.25 } }),
        json!({ "mode": "custom", "params": {
            "previewTimeS": 0.25,
            "yawDampingRatio": 0.85,
            "actuatorLagS": 0.025,
            "maxSteerRateDegS": 800.0
        }}),
    ];

    for bad_driver in &invalid_driver_payloads {
        let input_json = json!({ "driver": bad_driver }).to_string();
        let jv = json_lite::parse(&input_json).unwrap();
        let err = parse_physics_input_lite(&jv, "input")
            .expect_err(&format!("parse_physics_input_lite must reject driver={bad_driver}"));
        assert_eq!(err.code, WireErrorCode::BadConfig);

        let full_strict_json = json!({
            "vehicle": VehicleSpecV1::f1_2026_default(),
            "setup": SetupV1::f1_2026_default(),
            "boundary": BoundaryConditionV1::f1_2026_default(),
            "excitation": null,
            "driver": bad_driver
        })
        .to_string();
        let strict_jv = json_lite::parse(&full_strict_json).unwrap();
        let strict_err = parse_physics_input_strict(&strict_jv, "input")
            .expect_err(&format!("parse_physics_input_strict must reject driver={bad_driver}"));
        assert_eq!(strict_err.code, WireErrorCode::BadConfig);

        let ep_json = json!({
            "episodeEpoch": 1,
            "tracks": [{ "id": "base", "label": "Base" }],
            "boundary": BoundaryConditionV1::f1_2026_default(),
            "excitation": null,
            "driver": bad_driver,
            "stepHz": 500,
            "seed": 0
        })
        .to_string();
        let ep_jv = json_lite::parse(&ep_json).unwrap();
        let ep_err = parse_episode_solve_request_lite(&ep_jv)
            .expect_err(&format!("parse_episode_solve_request_lite must reject driver={bad_driver}"));
        assert_eq!(ep_err.code, "E_BAD_CONFIG");
    }

    let ep_omitted_json = json!({
        "episodeEpoch": 1,
        "tracks": [{ "id": "base", "label": "Base" }],
        "boundary": BoundaryConditionV1::f1_2026_default(),
        "excitation": null,
        "stepHz": 500,
        "seed": 0
    })
    .to_string();
    let ep_omitted_jv = json_lite::parse(&ep_omitted_json).unwrap();
    let ep_omitted = parse_episode_solve_request_lite(&ep_omitted_jv)
        .expect("omitted driver in episode request must default");
    assert_eq!(ep_omitted.driver, fs01_physics::config::DriverSpecV1::f1_2026_default());
}
