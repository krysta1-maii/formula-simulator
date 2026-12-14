use fs01_physics::{
    config::PhysicsInputV1,
    curve::{
        ExcitationDomain, ExcitationFunctionsV1, PiecewiseCurveV1, RoadHeightChannelV1,
        WheelDispatchMode,
    },
    replay::{
        hash_hex, physics_input_fingerprint, physics_input_hash, unwrap_fs01_replay_v6,
        wrap_fs01_replay_v6, ReplayError, FS01_REPLAY_MAGIC, MAX_SAFE_SEED,
    },
};

#[cfg(feature = "wire")]
use fs01_physics::{
    config::{BoundaryConditionV1, SetupV1, VehicleSpecV1},
    curve::{CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1},
    replay::physics_input_hash_hex,
};

#[test]
fn physics_input_hash_is_deterministic_normalized_and_sensitive() {
    let base = PhysicsInputV1::default();
    let h1 = physics_input_hash(&base, 500, 0).expect("hash 1");
    let h2 = physics_input_hash(&base, 500, 0).expect("hash 2");
    assert_eq!(h1, h2);
    assert_ne!(h1, [0; 32]);
    assert_eq!(hash_hex(h1).len(), 64);

    let mut neg_zero = base.clone();
    neg_zero.boundary.slope_deg = -0.0;
    neg_zero.boundary.target_lat_g = 2.0;
    neg_zero.boundary.speed_hold = true;
    assert_eq!(
        physics_input_hash(&base, 500, 0).unwrap(),
        physics_input_hash(&neg_zero, 500, 0).unwrap()
    );

    let mut heavier = base.clone();
    heavier.setup.fuel_mass += 17.0;
    assert_ne!(h1, physics_input_hash(&heavier, 500, 0).unwrap());

    let mut grip = base.clone();
    grip.boundary.surface_grip = 1.1;
    assert_ne!(h1, physics_input_hash(&grip, 500, 0).unwrap());

    assert_ne!(h1, physics_input_hash(&base, 1000, 0).unwrap());
    assert_ne!(h1, physics_input_hash(&base, 500, 1).unwrap());

    let mut exc_input = base.clone();
    exc_input.excitation = Some(ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: 1.0,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::All),
            corners: [
                Some(PiecewiseCurveV1::linear(0.0, 0.0, 1.0, 10.0)),
                None,
                None,
                None,
            ],
        }),
        grip: None,
        aero: None,
        driver: None,
    });
    assert_ne!(h1, physics_input_hash(&exc_input, 500, 0).unwrap());
    assert_ne!(
        physics_input_fingerprint(&base).unwrap(),
        physics_input_fingerprint(&exc_input).unwrap()
    );
}

#[test]
fn physics_input_hash_rejects_invalid_step_hz_seed_and_nonfinite() {
    let base = PhysicsInputV1::default();
    assert_eq!(
        physics_input_hash(&base, 750, 0),
        Err(ReplayError::InvalidStepHz)
    );
    assert_eq!(
        physics_input_hash(&base, 500, MAX_SAFE_SEED + 1),
        Err(ReplayError::InvalidSeed)
    );
    let mut bad = base;
    bad.setup.cg_height = f64::NAN;
    assert_eq!(
        physics_input_hash(&bad, 500, 0),
        Err(ReplayError::InvalidSnapshot)
    );
}

#[test]
fn fs01rpl6_container_enforces_magic_alignment_and_zero_padding() {
    let header = br#"{"formatMajor":3,"formatMinor":0}"#;
    let payload = b"FS02\x03\x00\x00\x00payload";
    let container = wrap_fs01_replay_v6(header, payload).expect("wrap");
    assert_eq!(&container[0..8], &FS01_REPLAY_MAGIC);
    let payload_off = u32::from_le_bytes(container[12..16].try_into().unwrap()) as usize;
    assert_eq!(payload_off % 8, 0);

    let (h, p) = unwrap_fs01_replay_v6(&container).expect("unwrap");
    assert_eq!(h.as_bytes(), header);
    assert_eq!(p, payload);

    let mut bad_pad = container.clone();
    let header_end = 16 + header.len();
    if payload_off > header_end {
        bad_pad[header_end] = 0xff;
        assert_eq!(
            unwrap_fs01_replay_v6(&bad_pad),
            Err(ReplayError::Incompatible)
        );
    }

    let mut bad_magic = container.clone();
    bad_magic[7] = b'5';
    assert_eq!(
        unwrap_fs01_replay_v6(&bad_magic),
        Err(ReplayError::Incompatible)
    );

    assert_eq!(
        unwrap_fs01_replay_v6(&container[..8]),
        Err(ReplayError::Truncated)
    );
    assert_eq!(
        wrap_fs01_replay_v6(&[], payload),
        Err(ReplayError::Incompatible)
    );
}

#[cfg(feature = "wire")]
#[test]
fn export_and_decode_replay_v6_roundtrip_and_reject_tampering() {
    use fs01_physics::{
        episode::{
            decode_replay_v6_to_episode_bundle, export_episode_replay_v6, EPISODE_BUNDLE_VERSION,
        },
        replay::FS01_REPLAY_FORMAT_MAJOR,
    };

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
    let exc = ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: 0.4,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Left),
            corners: [Some(bump.clone()), None, Some(bump), None],
        }),
        grip: None,
        aero: None,
        driver: None,
    };
    let boundary = BoundaryConditionV1 {
        speed_kph: 140.0,
        speed_hold: true,
        ..BoundaryConditionV1::default()
    };
    let input = PhysicsInputV1 {
        vehicle: VehicleSpecV1::f1_2026_default(),
        setup: SetupV1::f1_2026_default(),
        boundary,
        excitation: Some(exc),
        driver: fs01_physics::config::DriverSpecV1::f1_2026_default(),
    };
    let expected_hash = physics_input_hash_hex(&input, 500, 42).unwrap();

    let exported = export_episode_replay_v6(&input, 500, 42, "0.11.0-test", "2026-12-09T00:00:00Z")
        .expect("export");
    assert_eq!(exported.input_hash, expected_hash);
    assert!(exported.sample_count > 40);
    let (header_json, raw_bundle) = unwrap_fs01_replay_v6(&exported.bytes).expect("unwrap");
    assert!(header_json.contains(&expected_hash));

    let decoded_bundle =
        decode_replay_v6_to_episode_bundle(&exported.bytes, 99).expect("decode replay");
    assert_eq!(&decoded_bundle[0..4], b"FS02");
    assert_eq!(
        u32::from_le_bytes(decoded_bundle[4..8].try_into().unwrap()),
        EPISODE_BUNDLE_VERSION
    );
    let flags = u32::from_le_bytes(decoded_bundle[28..32].try_into().unwrap());
    assert_ne!(flags & 2, 0);

    let bad_hash_header = header_json.replace(&expected_hash, &"0".repeat(64));
    let bad_replay = wrap_fs01_replay_v6(bad_hash_header.as_bytes(), raw_bundle).unwrap();
    assert!(decode_replay_v6_to_episode_bundle(&bad_replay, 100).is_err());

    let major_needle = format!("\"formatMajor\":{FS01_REPLAY_FORMAT_MAJOR}");
    assert!(header_json.contains(&major_needle));
    for rejected_major in [2_u32, 1_u32] {
        let bad_major_header =
            header_json.replace(&major_needle, &format!("\"formatMajor\":{rejected_major}"));
        let bad_major = wrap_fs01_replay_v6(bad_major_header.as_bytes(), raw_bundle).unwrap();
        let err = decode_replay_v6_to_episode_bundle(&bad_major, 101)
            .expect_err("legacy major must reject");
        assert_eq!(err.code, "E_PROTOCOL_VERSION");
    }

    let mut bad_flags_bundle = raw_bundle.to_vec();
    let orig_flags = u32::from_le_bytes(bad_flags_bundle[28..32].try_into().unwrap());
    bad_flags_bundle[28..32].copy_from_slice(&(orig_flags | 0x80).to_le_bytes());
    let bad_flags = wrap_fs01_replay_v6(header_json.as_bytes(), &bad_flags_bundle).unwrap();
    assert!(decode_replay_v6_to_episode_bundle(&bad_flags, 102).is_err());

    let bad_term_header = header_json.replace("\"terminationKind\":\"settled\"", "\"terminationKind\":\"diverged\"");
    let bad_term = wrap_fs01_replay_v6(bad_term_header.as_bytes(), raw_bundle).unwrap();
    assert!(decode_replay_v6_to_episode_bundle(&bad_term, 103).is_err());

    let bad_sample_hz_header = header_json.replace("\"sampleHz\":100", "\"sampleHz\":50");
    let bad_shz = wrap_fs01_replay_v6(bad_sample_hz_header.as_bytes(), raw_bundle).unwrap();
    assert!(decode_replay_v6_to_episode_bundle(&bad_shz, 104).is_err());

    let bad_thermal_header = header_json.replace("\"brake-disc-v1\"", "\"unknown-thermal\"");
    let bad_thermal = wrap_fs01_replay_v6(bad_thermal_header.as_bytes(), raw_bundle).unwrap();
    assert!(decode_replay_v6_to_episode_bundle(&bad_thermal, 105).is_err());

    let bad_count_header = header_json.replace(
        &format!("\"sampleCount\":{}", exported.sample_count),
        &format!("\"sampleCount\":{}", exported.sample_count + 1),
    );
    let bad_count = wrap_fs01_replay_v6(bad_count_header.as_bytes(), raw_bundle).unwrap();
    assert!(decode_replay_v6_to_episode_bundle(&bad_count, 106).is_err());
}

#[test]
fn track_geometry_snapshot_propagates_non_zero_rocker_base_angle_on_shifted_cartridge() {
    use fs01_physics::episode::compile_track_geometry_snapshot;

    let default_input = PhysicsInputV1::default();
    let default_snap = compile_track_geometry_snapshot(&default_input, false).expect("default snap");
    assert!(default_snap.corners[0].rocker_base_angle_rad.abs() < 1e-3);
    assert!(default_snap.corners[2].rocker_base_angle_rad.abs() < 1e-3);
    assert_eq!(
        default_snap.corners[0].rocker_base_angle_rad.to_bits(),
        default_snap.corners[1].rocker_base_angle_rad.to_bits()
    );

    let mut shifted = default_input;
    shifted.vehicle.front_suspension.cartridge.box_y -= 0.02;
    let shifted_snap = compile_track_geometry_snapshot(&shifted, false).expect("shifted snap");
    assert!(
        (shifted_snap.corners[0].rocker_base_angle_rad
            - default_snap.corners[0].rocker_base_angle_rad)
            .abs()
            > 1e-3
    );
    assert_eq!(
        shifted_snap.corners[0].rocker_base_angle_rad.to_bits(),
        shifted_snap.corners[1].rocker_base_angle_rad.to_bits()
    );
    assert!(
        (shifted_snap.cartridges[0].arb_planar_link_length
            - default_snap.cartridges[0].arb_planar_link_length)
            .abs()
            > 1e-4
    );
}
