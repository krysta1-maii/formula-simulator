use fs01_physics::config::{
    ChassisPreset, ExcitationKind, ExcitationSpec, InputV3, PlaybackRate, RigConfigV3, SpecV3,
};
use fs01_physics::wire::{
    apply_config_patch, apply_input_patch, config_to_value, import_replay_excitation,
    load_config_v3, load_experiment_input, migrate_storage, normalize_excitation,
    ConfigWarningCode, WireErrorCode, STORAGE_KEY_CONDITION_V2, STORAGE_KEY_CONDITION_V3,
    STORAGE_KEY_SETUP_V2, STORAGE_KEY_SETUP_V3, STORAGE_KEY_V1, STORAGE_KEY_VIEW_V2,
    STORAGE_KEY_VIEW_V3,
};
use serde_json::{json, Map, Value};

fn storage(entries: &[(&str, Value)]) -> Value {
    let mut map = Map::new();
    for (key, value) in entries {
        map.insert((*key).to_owned(), Value::String(value.to_string()));
    }
    Value::Object(map)
}

fn setup_v2(dry_mass: f64) -> Value {
    json!({
        "schemaVersion": 2,
        "appVersion": "0.8.0",
        "spec": {"dryMass": dry_mass},
        "setup": {}
    })
}

fn setup_v3(dry_mass: f64) -> Value {
    json!({
        "schemaVersion": 3,
        "appVersion": "5.0.0",
        "spec": {"dryMass": dry_mass},
        "setup": {}
    })
}

fn condition_v2(slope: f64) -> Value {
    json!({"slope": slope})
}

fn condition_v3(slope: f64) -> Value {
    json!({"schemaVersion": 3, "condition": {"slope": slope}})
}

fn view_v2(units: &str) -> Value {
    json!({"units": units})
}

fn view_v3(units: &str) -> Value {
    json!({"schemaVersion": 3, "view": {"units": units}})
}

fn warning(
    outcome: &fs01_physics::wire::ConfigOutcome,
    path: &str,
    code: ConfigWarningCode,
) -> bool {
    outcome
        .warnings
        .iter()
        .any(|item| item.path == path && item.code == code)
}

fn canonical_numbers(value: &Value) -> Value {
    match value {
        Value::Number(number) => Value::Number(
            serde_json::Number::from_f64(number.as_f64().expect("finite golden number"))
                .expect("float number"),
        ),
        Value::Array(array) => Value::Array(array.iter().map(canonical_numbers).collect()),
        Value::Object(object) => Value::Object(
            object
                .iter()
                .map(|(key, value)| (key.clone(), canonical_numbers(value)))
                .collect(),
        ),
        _ => value.clone(),
    }
}

fn normalized_typed(kind: &str, looping: bool) -> ExcitationSpec {
    let value = normalize_excitation(&json!({"kind": kind, "loop": looping}), false, 2.0)
        .expect("normalize test excitation")
        .excitation;
    serde_json::from_value(value).expect("typed ExcitationSpec")
}

#[test]
fn complete_v3_round_trip_preserves_explicit_input_and_numeric_rate() {
    let defaults = RigConfigV3::default();
    let mut input = config_to_value(&defaults);
    input["input"]["steerDeg"] = json!(7.5);
    input["input"]["steerHold"] = json!(false);
    input["input"]["throttle"] = json!(0.4);
    input["view"]["playbackRate"] = json!(0.25);

    let outcome = load_config_v3(&input).expect("complete v3 load");
    assert_eq!(outcome.config["input"]["steerDeg"], json!(7.5));
    assert_eq!(outcome.config["input"]["steerHold"], json!(false));
    assert_eq!(outcome.config["input"]["throttle"], json!(0.4));
    assert_eq!(outcome.config["view"]["playbackRate"], json!(0.25));
    assert!(!outcome
        .warnings
        .iter()
        .any(|item| item.code == ConfigWarningCode::Missing));
}

#[test]
fn patch_retains_each_base_field_clamps_and_reports_precise_paths() {
    let mut base = RigConfigV3::default();
    base.spec.dry_mass = 812.0;
    base.setup.tire_compound = fs01_physics::config::TireCompound::C5;
    base.condition.speed_kph = 120.0;
    base.view.playback_rate = PlaybackRate::R025;
    let outcome = apply_config_patch(
        &base,
        &json!({
            "spec": {"dryMass": "812", "wheelbase": 99, "unknownSpec": 1},
            "setup": {"tireCompound": "unknown"},
            "condition": {"speedKph": false},
            "view": {"units": "bad", "playbackRate": 0.7}
        }),
    )
    .expect("clean patch");
    assert_eq!(outcome.config["spec"]["dryMass"], json!(812.0));
    assert_eq!(outcome.config["spec"]["wheelbase"], json!(3.9));
    assert_eq!(outcome.config["setup"]["tireCompound"], json!("C5"));
    assert_eq!(outcome.config["condition"]["speedKph"], json!(120.0));
    assert_eq!(outcome.config["view"]["units"], json!("N"));
    assert_eq!(outcome.config["view"]["playbackRate"], json!(0.5));
    assert!(warning(
        &outcome,
        "spec.dryMass",
        ConfigWarningCode::InvalidType
    ));
    assert!(warning(
        &outcome,
        "spec.wheelbase",
        ConfigWarningCode::Clamped
    ));
    assert!(warning(
        &outcome,
        "spec.unknownSpec",
        ConfigWarningCode::UnknownField
    ));
    assert!(warning(
        &outcome,
        "setup.tireCompound",
        ConfigWarningCode::InvalidEnum
    ));
    assert!(warning(
        &outcome,
        "condition.speedKph",
        ConfigWarningCode::InvalidType
    ));
    assert!(warning(
        &outcome,
        "view.units",
        ConfigWarningCode::InvalidEnum
    ));
}

#[test]
fn strict_v3_rejects_null_boolean_and_string_numbers_without_resetting_layer() {
    let base = RigConfigV3::default();
    for value in [Value::Null, json!(true), json!("3.7"), json!([3.7])] {
        let outcome = apply_config_patch(&base, &json!({"spec": {"wheelbase": value}}))
            .expect("invalid field is cleaned, not fatal");
        assert_eq!(outcome.config["spec"]["wheelbase"], json!(3.4));
        assert_eq!(outcome.config["setup"]["aeroLevel"], json!(65.0));
        assert!(warning(
            &outcome,
            "spec.wheelbase",
            ConfigWarningCode::InvalidType
        ));
    }
}

#[test]
fn preset_expansion_precedes_explicit_override_and_final_detection() {
    let base = RigConfigV3::default();
    let lightweight = apply_config_patch(&base, &json!({"spec": {"chassisPreset": "lightweight"}}))
        .expect("lightweight preset");
    assert_eq!(
        lightweight.config["spec"]["chassisPreset"],
        json!("lightweight")
    );
    assert_eq!(lightweight.config["spec"]["wheelbase"], json!(3.3));
    assert_eq!(lightweight.config["spec"]["dryMass"], json!(660.0));
    assert_eq!(lightweight.config["spec"]["maxDriveTorque"], json!(3600.0));

    let custom = apply_config_patch(
        &base,
        &json!({"spec": {"chassisPreset": "lightweight", "wheelbase": 3.8, "dryMass": 670}}),
    )
    .expect("preset plus override");
    assert_eq!(custom.config["spec"]["chassisPreset"], json!("custom"));
    assert_eq!(custom.config["spec"]["wheelbase"], json!(3.8));
    assert_eq!(custom.config["spec"]["trackFront"], json!(1.54));
    assert_eq!(custom.config["spec"]["dryMass"], json!(670.0));
}

#[test]
fn preset_detection_uses_contract_tolerances_and_custom_is_not_applied() {
    let mut spec = SpecV3::modern();
    spec.chassis_preset = ChassisPreset::Custom;
    spec.dry_mass += 0.49;
    spec.wheelbase += 0.00009;
    let base = RigConfigV3 {
        spec,
        ..RigConfigV3::default()
    };
    let detected = apply_config_patch(&base, &json!({"spec": {"chassisPreset": "custom"}}))
        .expect("custom is detection marker");
    assert_eq!(detected.config["spec"]["chassisPreset"], json!("modern"));

    let custom = apply_config_patch(&base, &json!({"spec": {"dryMass": 798.5001}}))
        .expect("outside mass tolerance");
    assert_eq!(custom.config["spec"]["chassisPreset"], json!("custom"));
}

#[test]
fn mass_only_split_covers_both_limits_and_explicit_components_win() {
    let mut base = RigConfigV3::default();
    base.setup.fuel_mass = 20.0;

    let high =
        apply_config_patch(&base, &json!({"setup": {"mass": 5000}})).expect("high total mass");
    assert_eq!(high.config["spec"]["dryMass"], json!(1000.0));
    assert_eq!(high.config["setup"]["fuelMass"], json!(110.0));

    let low = apply_config_patch(&base, &json!({"setup": {"mass": 100}})).expect("low total mass");
    assert_eq!(low.config["spec"]["dryMass"], json!(580.0));
    assert_eq!(low.config["setup"]["fuelMass"], json!(0.0));

    let middle =
        apply_config_patch(&base, &json!({"setup": {"mass": 700}})).expect("middle total mass");
    assert_eq!(middle.config["spec"]["dryMass"], json!(680.0));
    assert_eq!(middle.config["setup"]["fuelMass"], json!(20.0));

    let explicit = apply_config_patch(
        &base,
        &json!({"spec": {"dryMass": 900}, "setup": {"fuelMass": 50, "mass": 600}}),
    )
    .expect("explicit mass components");
    assert_eq!(explicit.config["spec"]["dryMass"], json!(900.0));
    assert_eq!(explicit.config["setup"]["fuelMass"], json!(50.0));
}

#[test]
fn aliases_have_deterministic_priority_and_rate_tie_uses_lower_gear() {
    let outcome = apply_config_patch(
        &RigConfigV3::default(),
        &json!({
            "condition": {"friction": 1.7, "surfaceGrip": 0.9},
            "view": {"playbackRate": 0.75}
        }),
    )
    .expect("aliases and rate");
    assert_eq!(outcome.config["condition"]["surfaceGrip"], json!(0.9));
    assert_eq!(outcome.config["view"]["playbackRate"], json!(0.5));

    let input = apply_input_patch(
        &InputV3::default(),
        &json!({"steer": -8, "steerDeg": 12, "throttle": 2}),
        0.0,
    )
    .expect("input aliases");
    assert_eq!(input.input["steerDeg"], json!(12.0));
    assert_eq!(input.input["throttle"], json!(1.0));
}

#[test]
fn dangerous_keys_are_rejected_at_every_depth() {
    for key in ["__proto__", "constructor", "prototype"] {
        let mut patch = json!({"spec": {}});
        patch["spec"][key] = json!({"polluted": true});
        let error = apply_config_patch(&RigConfigV3::default(), &patch)
            .expect_err("prototype-related keys must fail");
        assert_eq!(error.code, WireErrorCode::BadConfig);
        assert!(error.path.ends_with(key));

        let input = json!({
            "excitation": {"kind": "impulseHeave", "params": {key: 1}}
        });
        assert!(apply_input_patch(&InputV3::default(), &input, 0.0).is_err());

        let mut raw_storage = Map::new();
        raw_storage.insert(key.to_owned(), Value::String("{}".to_owned()));
        assert!(migrate_storage(&Value::Object(raw_storage), "5.0.0").is_err());
    }
}

#[test]
fn all_seventeen_presets_are_complete_and_match_legacy_values() {
    let expected = [
        (
            "kerbStrike",
            1.8,
            "continuous",
            None,
            25.0,
            120.0,
            6.0,
            1.0,
            1.0,
            false,
        ),
        (
            "kerbSawtooth",
            2.2,
            "continuous",
            None,
            18.0,
            110.0,
            6.0,
            1.0,
            1.0,
            false,
        ),
        (
            "heaveSweep",
            4.0,
            "continuous",
            None,
            10.0,
            120.0,
            6.0,
            1.0,
            1.0,
            false,
        ),
        (
            "rollWarp",
            3.5,
            "continuous",
            None,
            12.0,
            120.0,
            6.0,
            1.0,
            1.0,
            false,
        ),
        (
            "impulseHeave",
            0.12,
            "continuous",
            Some("heave"),
            0.0,
            120.0,
            6.0,
            1.0,
            1.0,
            false,
        ),
        (
            "impulseRoll",
            0.12,
            "continuous",
            Some("roll"),
            0.0,
            120.0,
            6.0,
            1.0,
            1.0,
            false,
        ),
        (
            "impulsePitch",
            0.12,
            "continuous",
            Some("pitch"),
            0.0,
            120.0,
            6.0,
            1.0,
            1.0,
            false,
        ),
        (
            "launch", 3.8, "reset", None, 0.0, 120.0, 6.0, 0.64, 1.0, false,
        ),
        (
            "heavyBrake",
            4.5,
            "reset",
            None,
            0.0,
            200.0,
            6.0,
            1.0,
            0.345,
            false,
        ),
        (
            "trailBrake",
            3.5,
            "reset",
            None,
            0.0,
            160.0,
            3.2,
            1.0,
            0.32,
            false,
        ),
        (
            "stepSteer",
            3.5,
            "reset",
            None,
            0.0,
            140.0,
            2.2,
            1.0,
            1.0,
            true,
        ),
        (
            "chicaneFlick",
            3.4,
            "continuous",
            None,
            0.0,
            150.0,
            2.2,
            1.0,
            1.0,
            true,
        ),
        (
            "exitPower",
            3.2,
            "reset",
            None,
            0.0,
            85.0,
            3.2,
            0.34,
            1.0,
            false,
        ),
        (
            "aeroHeavyBrake",
            3.4,
            "reset",
            None,
            0.0,
            300.0,
            6.0,
            1.0,
            0.385,
            false,
        ),
        (
            "aeroHighSpeedKerb",
            1.8,
            "continuous",
            None,
            22.0,
            290.0,
            6.0,
            1.0,
            1.0,
            true,
        ),
        (
            "aeroSlowSteer",
            3.2,
            "reset",
            None,
            0.0,
            90.0,
            3.8,
            1.0,
            1.0,
            true,
        ),
        (
            "aeroFastSteer",
            3.2,
            "reset",
            None,
            0.0,
            240.0,
            1.2,
            1.0,
            1.0,
            true,
        ),
    ];
    assert_eq!(ExcitationKind::ALL.len(), 17);
    for (kind, row) in ExcitationKind::ALL.into_iter().zip(expected) {
        assert_eq!(kind.as_str(), row.0);
        let outcome = normalize_excitation(&json!({"kind": kind.as_str()}), false, 3.0)
            .expect("normalize every kind");
        let value = outcome.excitation;
        assert_eq!(value["duration"], json!(row.1), "{}", row.0);
        assert_eq!(value["loopMode"], json!(row.2), "{}", row.0);
        assert_eq!(value["startTime"], json!(3.0));
        assert_eq!(value["cycleCount"], json!(1));
        assert_eq!(
            value["params"]["impulseKind"],
            row.3.map_or(Value::Null, |v| json!(v))
        );
        assert_eq!(value["params"]["amplitudeMm"], json!(row.4), "{}", row.0);
        assert_eq!(value["params"]["speedKph"], json!(row.5), "{}", row.0);
        assert_eq!(value["params"]["steerDeg"], json!(row.6), "{}", row.0);
        assert_eq!(value["params"]["throttlePeak"], json!(row.7), "{}", row.0);
        assert_eq!(value["params"]["brakePeak"], json!(row.8), "{}", row.0);
        assert_eq!(value["params"]["speedHold"], json!(row.9), "{}", row.0);
        assert_eq!(
            value["params"].as_object().expect("params object").len(),
            15
        );

        let replay = import_replay_excitation(&value, 99.0)
            .expect("normalized output is valid replay input");
        assert_eq!(replay.excitation, value);
    }

    let heave = normalize_excitation(&json!({"kind": "heaveSweep"}), false, 0.0).unwrap();
    assert_eq!(heave.excitation["params"]["fStartHz"], json!(1.0));
    assert_eq!(heave.excitation["params"]["fEndHz"], json!(8.0));
    assert_eq!(heave.excitation["params"]["sweepDuration"], json!(3.2));
    let roll = normalize_excitation(&json!({"kind": "rollWarp"}), false, 0.0).unwrap();
    assert_eq!(roll.excitation["params"]["fEndHz"], json!(6.0));
    assert_eq!(roll.excitation["params"]["sweepDuration"], json!(2.7));
    let kerb = normalize_excitation(&json!({"kind": "aeroHighSpeedKerb"}), false, 0.0).unwrap();
    assert_eq!(kerb.excitation["params"]["pulseLengthM"], json!(3.0));
    assert_eq!(kerb.excitation["params"]["side"], json!("left"));
}

#[test]
fn excitation_rules_round_clamp_and_resolve_null_defaults() {
    let outcome = normalize_excitation(
        &json!({
            "kind": "kerbSawtooth",
            "startTime": null,
            "duration": 0.01,
            "loop": null,
            "loopMode": null,
            "cycleCount": 2.6,
            "params": {
                "amplitudeMm": 99,
                "speedKph": 999,
                "side": "right",
                "pulseLengthM": 0.1,
                "freqHz": 0,
                "cycles": 20.2,
                "fStartHz": 0,
                "fEndHz": 99,
                "sweepDuration": 99,
                "scale": 9,
                "steerDeg": 99,
                "throttlePeak": -1,
                "brakePeak": 2,
                "speedHold": true
            }
        }),
        true,
        12.5,
    )
    .expect("custom excitation");
    let value = outcome.excitation;
    assert_eq!(value["startTime"], json!(12.5));
    assert_eq!(value["duration"], json!(0.05));
    assert_eq!(value["loop"], json!(true));
    assert_eq!(value["loopMode"], json!("continuous"));
    assert_eq!(value["cycleCount"], json!(3));
    assert_eq!(value["params"]["amplitudeMm"], json!(45.0));
    assert_eq!(value["params"]["speedKph"], json!(340.0));
    assert_eq!(value["params"]["side"], json!("right"));
    assert_eq!(value["params"]["pulseLengthM"], json!(0.6));
    assert_eq!(value["params"]["freqHz"], json!(1.0));
    assert_eq!(value["params"]["cycles"], json!(16.0));
    assert_eq!(value["params"]["fStartHz"], json!(0.5));
    assert_eq!(value["params"]["fEndHz"], json!(15.0));
    assert_eq!(value["params"]["sweepDuration"], json!(0.2));
    assert_eq!(value["params"]["scale"], json!(2.5));
    assert_eq!(value["params"]["steerDeg"], json!(18.0));
    assert_eq!(value["params"]["throttlePeak"], json!(0.0));
    assert_eq!(value["params"]["brakePeak"], json!(1.0));
    assert_eq!(value["params"]["speedHold"], json!(true));
    assert!(outcome
        .warnings
        .iter()
        .any(|item| item.path == "excitation.duration"));
    assert!(outcome
        .warnings
        .iter()
        .any(|item| item.path == "excitation.cycleCount"));
    assert!(outcome
        .warnings
        .iter()
        .any(|item| item.path == "excitation.params.cycles"));
}

#[test]
fn impulse_kind_is_output_only_but_replay_is_strictly_checked() {
    let public = json!({
        "kind": "impulseHeave",
        "params": {"impulseKind": "heave"}
    });
    let error =
        normalize_excitation(&public, false, 0.0).expect_err("even matching key is forbidden");
    assert_eq!(error.path, "excitation.params.impulseKind");

    let normalized = normalize_excitation(&json!({"kind": "impulseRoll"}), false, 0.0)
        .unwrap()
        .excitation;
    let mut wrong = normalized.clone();
    wrong["params"]["impulseKind"] = json!("pitch");
    assert!(import_replay_excitation(&wrong, 0.0).is_err());
    let mut missing = normalized.clone();
    missing["params"]
        .as_object_mut()
        .unwrap()
        .remove("impulseKind");
    assert!(import_replay_excitation(&missing, 0.0).is_err());
    assert!(import_replay_excitation(&normalized, 0.0).is_ok());

    let non_impulse = normalize_excitation(&json!({"kind": "launch"}), false, 0.0)
        .unwrap()
        .excitation;
    let mut bad_null = non_impulse;
    bad_null["params"]["impulseKind"] = json!("heave");
    assert!(import_replay_excitation(&bad_null, 0.0).is_err());
}

#[test]
fn invalid_excitation_kind_numbers_and_enums_are_rejected() {
    for input in [
        json!({"kind": "notAKind"}),
        json!({"kind": "launch", "duration": "4.5"}),
        json!({"kind": "launch", "loopMode": "sometimes"}),
        json!({"kind": "kerbStrike", "params": {"side": "both"}}),
        json!({"kind": "kerbStrike", "params": {"amplitudeMm": null}}),
    ] {
        assert_eq!(
            normalize_excitation(&input, false, 0.0)
                .expect_err("invalid public input")
                .code,
            WireErrorCode::BadConfig
        );
    }
    let too_large = json!({"kind": "launch", "cycleCount": 4294967296.0});
    assert!(normalize_excitation(&too_large, false, 0.0).is_err());
}

#[test]
fn input_loop_conflict_is_atomic_and_has_frozen_priority() {
    let mut base = InputV3 {
        excitation_loop: true,
        excitation: Some(normalized_typed("heavyBrake", true)),
        ..InputV3::default()
    };
    base.steer_deg = 4.0;

    let conflict = apply_input_patch(
        &base,
        &json!({
            "excitationLoop": false,
            "excitation": {"kind": "launch", "loop": true}
        }),
        8.0,
    )
    .expect("conflicting values have defined independent meanings");
    assert_eq!(conflict.input["excitationLoop"], json!(false));
    assert_eq!(conflict.input["excitation"]["loop"], json!(true));
    assert_eq!(conflict.effective_loop, Some(true));
    assert_eq!(conflict.input["excitation"]["startTime"], json!(8.0));

    let inherit = apply_input_patch(
        &base,
        &json!({
            "excitationLoop": false,
            "excitation": {"kind": "launch", "loop": null}
        }),
        8.0,
    )
    .expect("null loop inherits same-patch preference");
    assert_eq!(inherit.input["excitationLoop"], json!(false));
    assert_eq!(inherit.input["excitation"]["loop"], json!(false));

    let explicit_only = apply_input_patch(
        &base,
        &json!({"excitation": {"kind": "launch", "loop": false}}),
        8.0,
    )
    .expect("single activity loop does not alter preference");
    assert_eq!(explicit_only.input["excitationLoop"], json!(true));
    assert_eq!(explicit_only.input["excitation"]["loop"], json!(false));

    let preference_only = apply_input_patch(&base, &json!({"excitationLoop": false}), 2.5)
        .expect("preference also toggles existing activity");
    assert_eq!(preference_only.input["excitation"]["loop"], json!(false));
    assert_eq!(preference_only.effective_loop, Some(false));

    let expired = apply_input_patch(&base, &json!({"excitationLoop": false}), 8.0)
        .expect(" disabling an expired activity clears it");
    assert_eq!(expired.input["excitation"], Value::Null);
    assert_eq!(expired.effective_loop, None);

    let cleared = apply_input_patch(
        &base,
        &json!({"excitationLoop": false, "excitation": null}),
        8.0,
    )
    .expect("clear activity and retain next preference");
    assert_eq!(cleared.input["excitation"], Value::Null);
    assert_eq!(cleared.input["excitationLoop"], json!(false));
    assert_eq!(cleared.effective_loop, None);
}

#[test]
fn invalid_input_patch_never_partially_mutates_base() {
    let base = InputV3 {
        steer_deg: 4.0,
        throttle: 0.2,
        excitation_loop: true,
        excitation: Some(normalized_typed("launch", true)),
        ..InputV3::default()
    };
    let before = base.clone();
    let error = apply_input_patch(
        &base,
        &json!({
            "steerDeg": 17,
            "excitationLoop": false,
            "excitation": {"kind": "launch", "params": {"brakePeak": "bad"}}
        }),
        0.0,
    )
    .expect_err("whole patch rejected");
    assert_eq!(error.code, WireErrorCode::BadConfig);
    assert_eq!(base, before);
    assert!(apply_input_patch(&base, &json!({"throttle": null}), 0.0).is_err());
}

#[test]
fn automatic_storage_clears_all_input_but_explicit_replay_preserves_it() {
    let excitation = normalize_excitation(&json!({"kind": "impulsePitch"}), true, 4.0)
        .unwrap()
        .excitation;
    let explicit = json!({
        "steerDeg": 9,
        "steerHold": false,
        "throttle": 0.7,
        "brake": 0.2,
        "excitationLoop": true,
        "excitation": excitation
    });
    let restored = load_experiment_input(&explicit, 5.0).expect("explicit experiment input");
    assert_eq!(restored.input["steerDeg"], json!(9.0));
    assert_eq!(restored.input["steerHold"], json!(false));
    assert_eq!(restored.input["throttle"], json!(0.7));
    assert_eq!(restored.input["brake"], json!(0.2));
    assert_eq!(restored.input["excitationLoop"], json!(true));
    assert_eq!(
        restored.input["excitation"]["params"]["impulseKind"],
        json!("pitch")
    );

    let archive = storage(&[(
        STORAGE_KEY_V1,
        json!({
            "schemaVersion": 2,
            "steer": 9,
            "steerDeg": 9,
            "steerHold": false,
            "throttle": 0.7,
            "brake": 0.2,
            "excitationLoop": true,
            "excitation": explicit["excitation"].clone()
        }),
    )]);
    let migrated = migrate_storage(&archive, "5.0.0").expect("automatic archive");
    assert_eq!(
        migrated.config["input"],
        config_to_value(&RigConfigV3::default())["input"]
    );
    assert_eq!(migrated.config["input"]["steerHold"], json!(true));
    assert!(migrated.flat_v08["steerHold"].as_bool().expect("bool"));
    for write in migrated.writes {
        assert!(!write.value.contains("steerHold"));
        assert!(!write.value.contains("excitation"));
        assert!(!write.value.contains("input"));
    }
}

#[test]
fn legacy_number_matches_node22_core_oracle() {
    // Oracle: /usr/bin/node v22.22.1, Number(value) followed by the current
    // 00-core.js sanitizeState clamps and invalid-value fallback.
    let cases: [(Value, Option<f64>); 33] = [
        (json!("0x10"), Some(16.0)),
        (json!("0X10"), Some(16.0)),
        (json!("0b10"), Some(2.0)),
        (json!("0o10"), Some(8.0)),
        (json!("3.8"), Some(3.8)),
        (json!("3.8e2"), Some(380.0)),
        (json!(3.8), Some(3.8)),
        (json!("Infinity"), None),
        (json!("+Infinity"), None),
        (json!("-Infinity"), None),
        (json!(""), Some(0.0)),
        (json!(" \t\n"), Some(0.0)),
        (json!("\u{00a0}\u{2003}\u{feff}3.8\u{feff}"), Some(3.8)),
        (json!("\u{0085}3.8\u{0085}"), None),
        (json!(" 0x10 "), Some(16.0)),
        (json!("+0x10"), None),
        (json!("1_0"), None),
        (json!("NaN"), None),
        (json!([]), Some(0.0)),
        (json!([3.8]), Some(3.8)),
        (json!(["3.8"]), Some(3.8)),
        (json!([null]), Some(0.0)),
        (json!([true]), None),
        (json!([[]]), Some(0.0)),
        (json!([[3.8]]), Some(3.8)),
        (json!([1, 2]), None),
        (json!([null, null]), None),
        (json!(["0x10"]), Some(16.0)),
        (json!([{}]), None),
        (json!(true), Some(1.0)),
        (json!(false), Some(0.0)),
        (Value::Null, Some(0.0)),
        (json!({}), None),
    ];
    for (value, number) in cases {
        let outcome = migrate_storage(
            &storage(&[(
                STORAGE_KEY_V1,
                json!({
                    "schemaVersion": 2,
                    "targetLatG": value,
                    "frontWeightPct": value
                }),
            )]),
            "5.0.0",
        )
        .unwrap_or_else(|error| panic!("migration failed for {value}: {error:?}"));
        let expected_lat_g = number.map_or(0.0, |number| number.clamp(-4.5, 4.5));
        let expected_weight = number.map_or(45.5, |number| number.clamp(40.0, 55.0));
        assert_eq!(
            outcome.config["condition"]["targetLatG"].as_f64(),
            Some(expected_lat_g),
            "targetLatG oracle mismatch for {value}"
        );
        assert_eq!(
            outcome.config["setup"]["frontWeightPct"].as_f64(),
            Some(expected_weight),
            "frontWeightPct oracle mismatch for {value}"
        );
    }
}

#[test]
fn legacy_schema_version_and_modern_matching_use_js_number() {
    let old_geometry = json!({
        "chassisPreset": "modern",
        "wheelbase": 3.55,
        "trackFront": 1.62,
        "trackRear": 1.58,
        "wheelRadius": 0.36,
        "tireWidthF": 0.305,
        "tireWidthR": 0.405
    });
    for version in [json!("0x2"), json!("0b10"), json!([2])] {
        let outcome = migrate_storage(
            &storage(&[(
                STORAGE_KEY_SETUP_V2,
                json!({"schemaVersion": version, "spec": old_geometry, "setup": {}}),
            )]),
            "5.0.0",
        )
        .unwrap();
        assert_eq!(
            outcome.config["spec"]["wheelbase"],
            json!(3.55),
            "{version}"
        );
    }
    for version in [json!([]), json!([1, 2])] {
        let outcome = migrate_storage(
            &storage(&[(
                STORAGE_KEY_SETUP_V2,
                json!({"schemaVersion": version, "spec": old_geometry, "setup": {}}),
            )]),
            "5.0.0",
        )
        .unwrap();
        assert_eq!(outcome.config["spec"]["wheelbase"], json!(3.4), "{version}");
    }

    let array_geometry = json!({
        "chassisPreset": "modern",
        "wheelbase": [3.55],
        "trackFront": [1.62],
        "trackRear": [1.58],
        "wheelRadius": [0.36],
        "tireWidthF": ["0.305"],
        "tireWidthR": [0.405]
    });
    let outcome = migrate_storage(
        &storage(&[(
            STORAGE_KEY_SETUP_V2,
            json!({"schemaVersion": 0, "spec": array_geometry, "setup": {}}),
        )]),
        "5.0.0",
    )
    .unwrap();
    assert_eq!(outcome.config["spec"]["wheelbase"], json!(3.4));
    assert_eq!(outcome.config["spec"]["trackFront"], json!(1.6));
    assert_eq!(outcome.config["spec"]["tireWidthF"], json!(0.28));

    let v1 = migrate_storage(
        &storage(&[(
            STORAGE_KEY_V1,
            json!({
                "schemaVersion": [2],
                "chassisPreset": "modern",
                "wheelbase": 3.55,
                "trackFront": 1.62,
                "trackRear": 1.58,
                "wheelRadius": 0.36,
                "tireWidthF": 0.305,
                "tireWidthR": 0.405
            }),
        )]),
        "5.0.0",
    )
    .unwrap();
    assert_eq!(v1.config["spec"]["wheelbase"], json!(3.55));
}

#[test]
fn legacy_number_coercion_is_limited_to_v1_and_v2_migration() {
    let outcome = migrate_storage(
        &storage(&[(
            STORAGE_KEY_V1,
            json!({
                "schemaVersion": 2,
                "dryMass": "700",
                "fuelMass": null,
                "wheelbase": true,
                "playbackRate": "0.25"
            }),
        )]),
        "5.0.0",
    )
    .expect("legacy Number conversion");
    assert_eq!(outcome.config["spec"]["dryMass"], json!(700.0));
    assert_eq!(outcome.config["setup"]["fuelMass"], json!(0.0));
    assert_eq!(outcome.config["spec"]["wheelbase"], json!(3.2));
    assert_eq!(outcome.config["view"]["playbackRate"], json!(0.25));
}

#[test]
fn valid_legacy_golden_cases_match_real_flat_v08_projection() {
    let golden: Value = serde_json::from_str(include_str!(
        "../../fs01-parity-cli/golden/v0.8.0/legacy/v0.8-compat.json"
    ))
    .expect("legacy golden JSON");
    let mut compared = 0;
    for case in golden["cases"].as_array().expect("golden cases") {
        let Some(expected) = case["output"].as_object() else {
            continue;
        };
        assert!(!expected.is_empty());
        let outcome = migrate_storage(&case["storage"], "5.0.0")
            .unwrap_or_else(|error| panic!("{}: {error:?}", case["id"]));
        assert_eq!(
            canonical_numbers(&outcome.flat_v08),
            canonical_numbers(&case["output"]),
            "legacy projection mismatch for {}",
            case["id"]
        );
        compared += 1;
    }
    assert_eq!(compared, 6, "all real v0.8 projection cases are checked");
}

#[test]
fn invalid_legacy_json_reports_migration_error_instead_of_fake_v3_success() {
    let golden: Value = serde_json::from_str(include_str!(
        "../../fs01-parity-cli/golden/v0.8.0/legacy/v0.8-compat.json"
    ))
    .unwrap();
    let case = golden["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|case| case["id"] == "invalid-json-returns-null")
        .expect("invalid JSON case");
    let outcome = migrate_storage(&case["storage"], "5.0.0").expect("recovery outcome");
    assert!(outcome.read_only);
    assert!(outcome.writes.is_empty());
    assert_eq!(outcome.errors[0].code, WireErrorCode::Migration);
    assert_eq!(outcome.config["spec"]["dryMass"], json!(798.0));
}

#[test]
fn old_modern_upgrades_only_six_dimensions_and_schema_two_is_not_reupgraded() {
    let old_geometry = json!({
        "chassisPreset": "modern",
        "wheelbase": 3.55,
        "trackFront": 1.62,
        "trackRear": 1.58,
        "wheelRadius": 0.36,
        "tireWidthF": 0.305,
        "tireWidthR": 0.405,
        "dryMass": 798
    });
    for version in [0, 1] {
        let value = storage(&[(
            STORAGE_KEY_SETUP_V2,
            json!({"schemaVersion": version, "spec": old_geometry, "setup": {}}),
        )]);
        let outcome = migrate_storage(&value, "5.0.0").unwrap();
        assert_eq!(outcome.config["spec"]["wheelbase"], json!(3.4));
        assert_eq!(outcome.config["spec"]["trackFront"], json!(1.6));
        assert_eq!(outcome.config["spec"]["trackRear"], json!(1.51));
        assert_eq!(outcome.config["spec"]["wheelRadius"], json!(0.355));
        assert_eq!(outcome.config["spec"]["tireWidthF"], json!(0.28));
        assert_eq!(outcome.config["spec"]["tireWidthR"], json!(0.375));
        assert_eq!(outcome.config["spec"]["chassisPreset"], json!("modern"));
    }

    let current = storage(&[(
        STORAGE_KEY_SETUP_V2,
        json!({"schemaVersion": 2, "spec": old_geometry, "setup": {}}),
    )]);
    let outcome = migrate_storage(&current, "5.0.0").unwrap();
    assert_eq!(outcome.config["spec"]["wheelbase"], json!(3.55));
    assert_eq!(outcome.config["spec"]["trackFront"], json!(1.62));
    assert_eq!(outcome.config["spec"]["trackRear"], json!(1.58));
    assert_eq!(outcome.config["spec"]["wheelRadius"], json!(0.36));
    assert_eq!(outcome.config["spec"]["tireWidthF"], json!(0.305));
    assert_eq!(outcome.config["spec"]["tireWidthR"], json!(0.405));
    assert_eq!(outcome.config["spec"]["chassisPreset"], json!("custom"));
}

#[test]
fn custom_and_lightweight_old_geometry_are_not_rewritten() {
    for preset in ["custom", "lightweight"] {
        let source = storage(&[(
            STORAGE_KEY_SETUP_V2,
            json!({
                "schemaVersion": 0,
                "spec": {
                    "chassisPreset": preset,
                    "wheelbase": 3.55,
                    "trackFront": 1.62,
                    "trackRear": 1.58,
                    "wheelRadius": 0.36,
                    "tireWidthF": 0.305,
                    "tireWidthR": 0.405
                },
                "setup": {}
            }),
        )]);
        let outcome = migrate_storage(&source, "5.0.0").unwrap();
        assert_eq!(outcome.config["spec"]["wheelbase"], json!(3.55));
        assert_eq!(outcome.config["spec"]["tireWidthR"], json!(0.405));
        assert_eq!(outcome.config["spec"]["chassisPreset"], json!("custom"));
    }
}

#[test]
fn all_eight_mixed_version_combinations_choose_v3_per_group() {
    for mask in 0_u8..8 {
        let mut entries = vec![
            (STORAGE_KEY_SETUP_V2, setup_v2(700.0)),
            (STORAGE_KEY_CONDITION_V2, condition_v2(2.0)),
            (STORAGE_KEY_VIEW_V2, view_v2("N")),
        ];
        if mask & 1 != 0 {
            entries.push((STORAGE_KEY_SETUP_V3, setup_v3(840.0)));
        }
        if mask & 2 != 0 {
            entries.push((STORAGE_KEY_CONDITION_V3, condition_v3(4.0)));
        }
        if mask & 4 != 0 {
            entries.push((STORAGE_KEY_VIEW_V3, view_v3("kg")));
        }
        let outcome = migrate_storage(&storage(&entries), "5.0.0").expect("mixed versions");
        assert!(
            outcome.errors.is_empty(),
            "mask {mask}: {:?}",
            outcome.errors
        );
        assert_eq!(
            outcome.config["spec"]["dryMass"],
            json!(if mask & 1 != 0 { 840.0 } else { 700.0 })
        );
        assert_eq!(
            outcome.config["condition"]["slope"],
            json!(if mask & 2 != 0 { 4.0 } else { 2.0 })
        );
        assert_eq!(
            outcome.config["view"]["units"],
            json!(if mask & 4 != 0 { "kg" } else { "N" })
        );
        assert_eq!(
            outcome.writes.len(),
            3 - mask.count_ones() as usize,
            "mask {mask}"
        );
    }
}

#[test]
fn valid_v3_never_reparses_or_overwrites_from_damaged_v2() {
    let mut source = storage(&[
        (STORAGE_KEY_SETUP_V3, setup_v3(840.0)),
        (STORAGE_KEY_CONDITION_V3, condition_v3(4.0)),
        (STORAGE_KEY_VIEW_V3, view_v3("kg")),
    ]);
    source[STORAGE_KEY_SETUP_V2] = Value::String("{".to_owned());
    source[STORAGE_KEY_CONDITION_V2] = Value::String("not json".to_owned());
    let outcome = migrate_storage(&source, "5.0.0").unwrap();
    assert!(!outcome.read_only);
    assert!(outcome.errors.is_empty());
    assert!(outcome.writes.is_empty());
    assert_eq!(outcome.config["spec"]["dryMass"], json!(840.0));
    assert_eq!(outcome.config["condition"]["slope"], json!(4.0));
}

#[test]
fn damaged_setup_v3_recovers_v2_read_only_without_overwrite() {
    let mut source = storage(&[
        (STORAGE_KEY_SETUP_V2, setup_v2(701.0)),
        (STORAGE_KEY_CONDITION_V3, condition_v3(4.0)),
        (STORAGE_KEY_VIEW_V3, view_v3("kg")),
    ]);
    source[STORAGE_KEY_SETUP_V3] = Value::String("{".to_owned());
    let before = source.clone();
    let outcome = migrate_storage(&source, "5.0.0").unwrap();
    assert_eq!(outcome.config["spec"]["dryMass"], json!(701.0));
    assert_eq!(outcome.config["condition"]["slope"], json!(4.0));
    assert_eq!(outcome.config["view"]["units"], json!("kg"));
    assert!(outcome.read_only);
    assert!(outcome.writes.is_empty());
    assert_eq!(outcome.errors[0].code, WireErrorCode::Migration);
    assert_eq!(source, before, "pure API cannot mutate storage input");
}

#[test]
fn damaged_condition_and_view_v3_each_fall_back_without_writes() {
    for (v3_key, v2_key, fallback) in [
        (
            STORAGE_KEY_CONDITION_V3,
            STORAGE_KEY_CONDITION_V2,
            condition_v2(2.5),
        ),
        (STORAGE_KEY_VIEW_V3, STORAGE_KEY_VIEW_V2, view_v2("kg")),
    ] {
        let mut source = storage(&[
            (STORAGE_KEY_SETUP_V3, setup_v3(802.0)),
            (STORAGE_KEY_CONDITION_V3, condition_v3(4.0)),
            (STORAGE_KEY_VIEW_V3, view_v3("N")),
            (v2_key, fallback),
        ]);
        source[v3_key] = Value::String(json!({"schemaVersion": 2}).to_string());
        let outcome = migrate_storage(&source, "5.0.0").unwrap();
        assert!(outcome.read_only);
        assert!(outcome.writes.is_empty());
        assert!(!outcome.errors.is_empty());
        if v3_key == STORAGE_KEY_CONDITION_V3 {
            assert_eq!(outcome.config["condition"]["slope"], json!(2.5));
            assert_eq!(outcome.config["view"]["units"], json!("N"));
        } else {
            assert_eq!(outcome.config["condition"]["slope"], json!(4.0));
            assert_eq!(outcome.config["view"]["units"], json!("kg"));
        }
    }
}

#[test]
fn missing_or_wrong_v3_layers_are_damage_not_successful_migration() {
    for damaged in [
        json!({"schemaVersion": 3, "spec": {}}),
        json!({"schemaVersion": "3", "spec": {}, "setup": {}}),
        json!({"schemaVersion": 3, "spec": null, "setup": {}}),
        json!({"schemaVersion": 3, "spec": {}, "setup": {}}),
    ] {
        let source = storage(&[
            (STORAGE_KEY_SETUP_V3, damaged),
            (STORAGE_KEY_SETUP_V2, setup_v2(733.0)),
        ]);
        let outcome = migrate_storage(&source, "5.0.0").unwrap();
        assert!(outcome.read_only);
        assert!(outcome.writes.is_empty());
        assert_eq!(outcome.config["spec"]["dryMass"], json!(733.0));
    }
}

#[test]
fn v1_fallback_requires_all_six_layered_keys_to_be_absent() {
    let v1 = json!({
        "schemaVersion": 2,
        "dryMass": 600,
        "fuelMass": 50,
        "surfaceGrip": 0.7
    });
    let only_v1 = migrate_storage(&storage(&[(STORAGE_KEY_V1, v1.clone())]), "5.0.0").unwrap();
    assert_eq!(only_v1.config["spec"]["dryMass"], json!(600.0));
    assert_eq!(only_v1.config["setup"]["fuelMass"], json!(50.0));
    assert_eq!(only_v1.config["condition"]["surfaceGrip"], json!(0.7));

    let layered = migrate_storage(
        &storage(&[
            (STORAGE_KEY_V1, v1),
            (STORAGE_KEY_CONDITION_V2, json!({"surfaceGrip": 1.1})),
        ]),
        "5.0.0",
    )
    .unwrap();
    assert_eq!(layered.config["spec"]["dryMass"], json!(798.0));
    assert_eq!(layered.config["setup"]["fuelMass"], json!(0.0));
    assert_eq!(layered.config["condition"]["surfaceGrip"], json!(1.1));
}

#[test]
fn partial_write_recovery_plans_only_missing_groups() {
    let source = storage(&[
        (STORAGE_KEY_SETUP_V3, setup_v3(812.0)),
        (STORAGE_KEY_CONDITION_V2, condition_v2(3.0)),
    ]);
    let outcome = migrate_storage(&source, "5.0.0").unwrap();
    let keys: Vec<_> = outcome
        .writes
        .iter()
        .map(|write| write.key.as_str())
        .collect();
    assert_eq!(keys, [STORAGE_KEY_CONDITION_V3, STORAGE_KEY_VIEW_V3]);
    assert_eq!(outcome.config["spec"]["dryMass"], json!(812.0));
    assert_eq!(outcome.config["condition"]["slope"], json!(3.0));
}

#[test]
fn migration_write_plan_is_idempotent_and_retains_old_keys() {
    let source = storage(&[
        (STORAGE_KEY_SETUP_V2, setup_v2(805.0)),
        (STORAGE_KEY_CONDITION_V2, condition_v2(2.0)),
        (STORAGE_KEY_VIEW_V2, view_v2("kg")),
    ]);
    let first = migrate_storage(&source, "5.0.0").unwrap();
    assert_eq!(first.writes.len(), 3);
    let mut upgraded = source.as_object().cloned().unwrap();
    for write in &first.writes {
        upgraded.insert(write.key.clone(), Value::String(write.value.clone()));
    }
    assert!(upgraded.contains_key(STORAGE_KEY_SETUP_V2));
    assert!(upgraded.contains_key(STORAGE_KEY_CONDITION_V2));
    assert!(upgraded.contains_key(STORAGE_KEY_VIEW_V2));

    let second = migrate_storage(&Value::Object(upgraded), "5.0.0").unwrap();
    assert!(second.errors.is_empty());
    assert!(second.writes.is_empty());
    assert!(!second.read_only);
    assert_eq!(second.config, first.config);
    assert_eq!(second.flat_v08, first.flat_v08);
}

#[test]
fn v5_view_fields_are_cleaned_without_touching_physics() {
    let outcome = apply_config_patch(
        &RigConfigV3::default(),
        &json!({
            "view": {
                "renderBackend": "webgpu",
                "qualityPreset": "ultra",
                "showBrakeGlow": false,
                "showSparks": false,
                "showTireMarks": false,
                "showAeroFlow": false,
                "showCG": false,
                "showAeroCoP": false
            }
        }),
    )
    .unwrap();
    assert_eq!(outcome.config["view"]["renderBackend"], json!("webgpu"));
    assert_eq!(outcome.config["view"]["qualityPreset"], json!("ultra"));
    assert_eq!(outcome.config["view"]["showBrakeGlow"], json!(false));
    assert_eq!(outcome.config["view"]["showSparks"], json!(false));
    assert_eq!(outcome.config["view"]["showTireMarks"], json!(false));
    assert_eq!(outcome.config["view"]["showAeroFlow"], json!(false));
    assert_eq!(outcome.config["view"]["showCG"], json!(false));
    assert_eq!(outcome.config["view"]["showAeroCoP"], json!(false));
    assert_eq!(
        outcome.config["spec"],
        config_to_value(&RigConfigV3::default())["spec"]
    );
}

#[test]
fn playback_rate_serde_uses_json_numbers_per_contract() {
    for rate in PlaybackRate::ALL {
        let serialized = serde_json::to_value(rate).expect("serialize PlaybackRate");
        assert!(serialized.is_number(), "expected JSON number, got {serialized}");
        assert_eq!(serialized.as_f64(), Some(rate.value()));
        let round_trip: PlaybackRate =
            serde_json::from_value(serialized).expect("deserialize numeric PlaybackRate");
        assert_eq!(round_trip, rate);
    }
    assert_eq!(
        serde_json::from_value::<PlaybackRate>(json!(1)).unwrap(),
        PlaybackRate::R1
    );
    assert_eq!(
        serde_json::from_value::<PlaybackRate>(json!(2)).unwrap(),
        PlaybackRate::R2
    );
    assert!(serde_json::from_value::<PlaybackRate>(json!("1")).is_err());
    assert!(serde_json::from_value::<PlaybackRate>(json!(0.3)).is_err());

    let cfg = RigConfigV3::default();
    let cfg_json = serde_json::to_value(cfg).expect("serialize RigConfigV3");
    assert_eq!(cfg_json["view"]["playbackRate"], json!(1.0));
    let decoded: RigConfigV3 = serde_json::from_value(cfg_json).expect("deserialize RigConfigV3");
    assert_eq!(decoded.view.playback_rate, PlaybackRate::R1);
}
