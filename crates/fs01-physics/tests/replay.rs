use fs01_physics::{
    config::{ExcitationKind, FlatStateV08, InputV3, LoopMode},
    dynamics::{Sim, SIM_DT},
    replay::{
        ExperimentIdentity, ReplayError, ReplayRecorder, ReplaySession, ReplaySnapshot,
        RevisionToken,
    },
};

fn expected_hash(text: &str) -> [u8; 32] {
    assert_eq!(text.len(), 64);
    let mut out = [0; 32];
    for (index, slot) in out.iter_mut().enumerate() {
        *slot = u8::from_str_radix(&text[index * 2..index * 2 + 2], 16).expect("hex");
    }
    out
}

#[test]
fn identity_uses_real_hashes_and_separates_physics_input_view_and_seed() {
    let source = FlatStateV08::default();
    let input = InputV3::default();
    let identity = ExperimentIdentity::new(&source, &input, 500).expect("identity");
    assert_eq!(
        identity.physics_config_hash,
        expected_hash("1e44a06ddf9790d161ddfe34d6fc79a1e9af2d6f3a12b2f2298068596d33e4ce")
    );
    assert_eq!(
        identity.experiment_config_hash,
        expected_hash("b46058f9a9e89b7ae74821e1daa73a3fc8ed316c6174baf1485d75d94d4bcf9c")
    );
    assert_ne!(identity.physics_config_hash, [0; 32]);
    assert_ne!(identity.experiment_config_hash, [0; 32]);
    assert_eq!(
        identity,
        ExperimentIdentity::new(&source, &input, 500).expect("same identity")
    );

    let mut view_and_source_input = source;
    view_and_source_input.xray = !source.xray;
    view_and_source_input.show_labels = !source.show_labels;
    view_and_source_input.throttle = 0.75;
    view_and_source_input.steer_deg = 4.0;
    assert_eq!(
        identity,
        ExperimentIdentity::new(&view_and_source_input, &input, 500)
            .expect("view and source input are outside physics identity")
    );

    let changed_input = InputV3 {
        throttle: 0.25,
        excitation: Some(fs01_physics::excitation::preset(
            ExcitationKind::ImpulseHeave,
            0.0,
        )),
        ..input.clone()
    };
    let input_identity = ExperimentIdentity::new(&source, &changed_input, 500).expect("input hash");
    assert_eq!(
        identity.physics_config_hash,
        input_identity.physics_config_hash
    );
    assert_ne!(
        identity.experiment_config_hash,
        input_identity.experiment_config_hash
    );

    let mut heavier = source;
    heavier.mass += 17.0;
    let heavier_identity = ExperimentIdentity::new(&heavier, &input, 500).expect("mass hash");
    assert_ne!(
        identity.physics_config_hash,
        heavier_identity.physics_config_hash
    );
    assert_ne!(
        identity.experiment_config_hash,
        heavier_identity.experiment_config_hash
    );

    let mut friction_only = source;
    friction_only.friction = 1.1;
    let friction_identity =
        ExperimentIdentity::new(&friction_only, &input, 500).expect("friction hash");
    assert_ne!(
        identity.physics_config_hash,
        friction_identity.physics_config_hash
    );
    assert_ne!(
        identity.experiment_config_hash,
        friction_identity.experiment_config_hash
    );

    let mut equivalent_split = source;
    equivalent_split.dry_mass = 123.0;
    equivalent_split.fuel_mass = 45.0;
    equivalent_split.surface_grip = 0.9;
    assert_eq!(
        identity,
        ExperimentIdentity::new(&equivalent_split, &input, 500)
            .expect("effective mass and friction overrides normalize to the same identity")
    );

    let faster_clock = ExperimentIdentity::new(&source, &input, 1000).expect("step hash");
    assert_ne!(
        identity.physics_config_hash,
        faster_clock.physics_config_hash
    );
    assert_ne!(
        identity.experiment_config_hash,
        faster_clock.experiment_config_hash
    );

    let seeded = ExperimentIdentity::new_with_seed(&source, &input, 500, 1).expect("seed hash");
    assert_eq!(identity.physics_config_hash, seeded.physics_config_hash);
    assert_ne!(
        identity.experiment_config_hash,
        seeded.experiment_config_hash
    );
}

#[test]
fn ring_ab_and_seek_reject_other_identities_and_source_bits_are_sensitive() {
    let source = FlatStateV08::default();
    let input = InputV3::default();
    let mut live_a = Sim::new(source);
    let mut recorder_a =
        ReplayRecorder::for_source(&source, input.clone(), 500).expect("recorder A");
    recorder_a.capture(&mut live_a).expect("capture A");
    let snapshot_a = recorder_a.snapshot(&mut live_a).expect("snapshot A");

    let mut source_b = source;
    source_b.mass += 1.0;
    let identity_b = ExperimentIdentity::new(&source_b, &input, 500).expect("identity B");
    let mut live_b = Sim::new(source_b);
    let snapshot_b = ReplaySnapshot::capture(
        &mut live_b,
        input.clone(),
        0,
        identity_b,
        RevisionToken::default(),
    )
    .expect("snapshot B");
    assert_eq!(
        snapshot_a.ensure_compatible(&snapshot_b),
        Err(ReplayError::Incompatible)
    );
    assert_eq!(
        recorder_a.ring.capture(snapshot_b, 0),
        Err(ReplayError::Incompatible)
    );

    let mut recorder_b =
        ReplayRecorder::for_source(&source_b, input.clone(), 500).expect("recorder B");
    recorder_b.capture(&mut live_b).expect("capture B");
    let mut session = ReplaySession::open(&mut recorder_a, &mut live_a).expect("open A");
    assert_eq!(
        session.seek(&recorder_b, 0).unwrap_err(),
        ReplayError::Incompatible
    );

    let mut friction_source = source;
    friction_source.friction = 1.1;
    let mut friction_live = Sim::new(friction_source);
    let mut friction_recorder =
        ReplayRecorder::for_source(&friction_source, input.clone(), 500).expect("friction recorder");
    friction_recorder
        .capture(&mut friction_live)
        .expect("friction capture");
    let friction_snapshot = friction_recorder
        .snapshot(&mut friction_live)
        .expect("friction snapshot");
    assert_eq!(
        snapshot_a.ensure_compatible(&friction_snapshot),
        Err(ReplayError::Incompatible)
    );
    assert_eq!(
        recorder_a.ring.capture(friction_snapshot, 0),
        Err(ReplayError::Incompatible)
    );
    assert_eq!(
        session.seek(&friction_recorder, 0).unwrap_err(),
        ReplayError::Incompatible
    );
    assert!(
        session
            .close(&mut recorder_a, &mut live_a)
            .expect("close")
            .bitwise_identical
    );

    let mut changed_mass = snapshot_a.clone();
    changed_mass.source.mass += 1.0;
    assert!(!snapshot_a.bitwise_eq(&changed_mass));
    let mut changed_input = snapshot_a.clone();
    changed_input.source.throttle = 0.1;
    assert!(!snapshot_a.bitwise_eq(&changed_input));
    changed_input = snapshot_a.clone();
    changed_input.current_input.throttle = 0.1;
    assert!(!snapshot_a.bitwise_eq(&changed_input));
    let mut negative_zero = snapshot_a.clone();
    assert_eq!(negative_zero.source.slope.to_bits(), 0.0f64.to_bits());
    negative_zero.source.slope = -0.0;
    assert!(!snapshot_a.bitwise_eq(&negative_zero));
}

#[test]
fn adjacent_stepping_arbitrary_seek_and_repeated_open_close_preserve_live() {
    let source = FlatStateV08::default();
    let input = InputV3::default();
    let mut live = Sim::new(source);
    let mut recorder = ReplayRecorder::for_source(&source, input, 500).expect("recorder");
    recorder.capture(&mut live).expect("initial");
    for _ in 0..10 {
        recorder.step(&mut live, SIM_DT).expect("recorded step");
    }
    let running = live.scheduler.running;
    let mut session = ReplaySession::open(&mut recorder, &mut live).expect("open");
    let mut repeated = ReplaySession::open(&mut recorder, &mut live).expect("idempotent open");
    assert!(!live.scheduler.running);

    let first = session.seek(&recorder, 0).expect("first");
    assert_eq!(first.snapshot.step_count, 0);
    let forward = session.step_forward(&recorder).expect("forward");
    assert_eq!(forward.snapshot.step_count, 5);
    assert!((forward.snapshot.t - 0.01).abs() <= 1e-12);
    let backward = session.step_backward(&recorder).expect("backward");
    assert!(backward.snapshot.bitwise_eq(&first.snapshot));
    let repeated_seek = session.seek(&recorder, 0).expect("same index");
    assert!(repeated_seek.snapshot.bitwise_eq(&first.snapshot));
    let last = session.seek(&recorder, 2).expect("arbitrary index");
    assert_eq!(last.snapshot.step_count, 10);
    assert_eq!(
        session.step_forward(&recorder).unwrap_err(),
        ReplayError::OutOfRange
    );
    session.seek(&recorder, 0).expect("rewind");
    assert_eq!(
        session.step_backward(&recorder).unwrap_err(),
        ReplayError::OutOfRange
    );

    let first_close = session.close(&mut recorder, &mut live).expect("close");
    assert!(first_close.bitwise_identical);
    assert_eq!(
        session
            .close(&mut recorder, &mut live)
            .expect("repeat close"),
        first_close
    );
    assert!(
        repeated
            .close(&mut recorder, &mut live)
            .expect("second handle close")
            .bitwise_identical
    );
    assert_eq!(live.scheduler.running, running);
    assert_eq!(
        session.seek(&recorder, 0).unwrap_err(),
        ReplayError::NotOpen
    );
}

#[test]
fn first_kerb_reset_loop_exposes_real_new_segment_input_and_next_step() {
    let source = FlatStateV08::default();
    let initial = InputV3::default();
    let mut sim = Sim::new(source);
    let mut recorder = ReplayRecorder::for_source(&source, initial, 500).expect("recorder");
    recorder.capture(&mut sim).expect("initial sample");
    let mut spec = fs01_physics::excitation::preset(ExcitationKind::KerbStrike, 0.0);
    spec.r#loop = true;
    spec.loop_mode = LoopMode::Reset;
    let input = InputV3 {
        steer_deg: 4.0,
        steer_hold: false,
        throttle: 0.37,
        brake: 0.05,
        excitation_loop: true,
        excitation: Some(spec),
        program: None,
    };
    recorder.input(&mut sim, input).expect("start excitation");
    for _ in 0..1200 {
        recorder.step(&mut sim, SIM_DT).expect("recorded substep");
    }
    assert_eq!(sim.step_count, 0);
    assert_eq!(recorder.input_events.len(), 2);
    let event = recorder.input_events[1].clone();
    assert_eq!(event.segment, 1);
    assert_eq!(event.effective_step, 0);
    let new_input = event.resulting_input;
    assert!(new_input.excitation_loop);
    assert_eq!(new_input.throttle.to_bits(), 0.37f64.to_bits());
    assert_eq!(new_input.brake.to_bits(), 0.05f64.to_bits());
    assert_eq!(new_input.steer_deg.to_bits(), 4.0f64.to_bits());
    assert!(!new_input.steer_hold);
    let new_spec = new_input.excitation.expect("new runtime spec");
    assert_eq!(new_spec.cycle_count, 2);
    assert_eq!(new_spec.start_time.to_bits(), 0.0f64.to_bits());
    assert!(new_spec.r#loop);
    assert_eq!(sim.excitation.expect("runtime").spec.cycle_count, 2);
    assert_eq!(
        recorder
            .current_input
            .excitation
            .expect("current spec")
            .cycle_count,
        2
    );
    assert_eq!(
        recorder
            .ring
            .latest()
            .expect("new segment snapshot")
            .snapshot
            .current_input
            .excitation
            .expect("snapshot spec")
            .cycle_count,
        2
    );
    recorder.validate().expect("new segment timeline");

    recorder.step(&mut sim, SIM_DT).expect("next substep");
    assert_eq!(sim.step_count, 1);
    assert_eq!(recorder.input_events.len(), 2);
    assert_eq!(sim.excitation.expect("runtime").spec.cycle_count, 2);
    assert_eq!(
        recorder
            .current_input
            .excitation
            .expect("current spec")
            .cycle_count,
        2
    );
    recorder.validate().expect("next substep baseline");
}

#[test]
fn reset_spec_loop_is_independent_of_global_loop_preference() {
    let source = FlatStateV08::default();
    let initial = InputV3::default();
    let mut sim = Sim::new(source);
    let mut recorder =
        ReplayRecorder::for_source(&source, initial.clone(), 500).expect("recorder");
    recorder.capture(&mut sim).expect("initial sample");
    let mut spec = fs01_physics::excitation::preset(ExcitationKind::KerbStrike, 0.0);
    spec.r#loop = true;
    spec.loop_mode = LoopMode::Reset;
    let input = InputV3 {
        excitation_loop: false,
        excitation: Some(spec),
        ..initial
    };
    recorder.input(&mut sim, input).expect("start excitation");
    for _ in 0..5 {
        recorder.step(&mut sim, SIM_DT).expect("pre-reset substep");
    }
    recorder
        .validate()
        .expect("independent loop settings before reset");
    for _ in 5..1200 {
        recorder.step(&mut sim, SIM_DT).expect("recorded substep");
    }
    assert_eq!(sim.step_count, 0);
    assert_eq!(recorder.input_events.len(), 2);
    let event = &recorder.input_events[1];
    assert!(!event.resulting_input.excitation_loop);
    let new_spec = event.resulting_input.excitation.expect("new segment spec");
    assert!(new_spec.r#loop);
    assert_eq!(new_spec.cycle_count, 2);
    assert_eq!(new_spec.start_time, 0.0);
    assert_eq!(sim.excitation.expect("runtime").spec.cycle_count, 2);
    recorder
        .validate()
        .expect("reset timeline with independent preference");
    recorder.step(&mut sim, SIM_DT).expect("next substep");
    assert_eq!(sim.step_count, 1);
    assert_eq!(recorder.input_events.len(), 2);
    assert_eq!(sim.excitation.expect("runtime").spec.cycle_count, 2);
    recorder
        .validate()
        .expect("next substep with independent preference");
}
