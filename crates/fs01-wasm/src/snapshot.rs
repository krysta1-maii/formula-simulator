use fs01_physics::{
    config::LoopMode,
    dynamics::{ContactBranch, ContactMode, Evaluation, TrimRuntime},
    excitation::{self, ExcitationRuntime, ImpulseState},
    json_lite::{hash_hex, obj_get, JVal, JsonWriter},
    replay::ReplaySnapshot,
    trim::TrimResult,
    wire, Axle,
};

use crate::frame::{CORE_FRAME_SCALAR_COUNT, EXTENSION_FRAME_SCALAR_COUNT};

#[inline(never)]
pub(crate) fn write_trim_json(w: &mut JsonWriter, trim: &TrimResult) {
    let limit_axle = trim.limit_axle.map(|axle| match axle {
        Axle::Front => "front",
        Axle::Rear => "rear",
    });
    w.begin_obj();
    w.field_str("regime", trim.regime.as_str());
    w.field_bool("feasible", trim.feasible);
    w.field_opt_str("reason", trim.reason.map(|reason| reason.as_str()));
    w.field_opt_str("limitAxle", limit_axle);
    w.field_str("limitLabel", trim.limit_label.as_str());
    w.fields_f64(
        "speedKph,targetLatG,achievedLatG,maxLatG,turnRadiusM",
        &[
            trim.speed_kph,
            trim.target_lat_g,
            trim.achieved_lat_g,
            trim.max_lat_g,
            trim.turn_radius_m,
        ],
    );
    w.key("u0");
    w.begin_obj();
    w.fields_f64(
        "steerDeg,throttle,brake,rackShift",
        &[
            trim.u0.steer_deg,
            trim.u0.throttle,
            trim.u0.brake,
            trim.u0.rack_shift,
        ],
    );
    w.end_obj();
    w.key("x0");
    w.begin_obj();
    w.fields_f64(
        "heave,pitch,roll,betaRad,betaDeg,yawRate",
        &[
            trim.x0.heave,
            trim.x0.pitch,
            trim.x0.roll,
            trim.x0.beta_rad,
            trim.x0.beta_deg,
            trim.x0.yaw_rate,
        ],
    );
    w.key("wheelOmega");
    w.f64_slice(&trim.x0.wheel_omega);
    w.key("kappa");
    w.f64_slice(&trim.x0.kappa);
    w.key("sigmaY");
    w.f64_slice(&trim.x0.sigma_y);
    w.end_obj();
    w.key("aero");
    w.begin_obj();
    w.fields_f64(
        "downforceN,dragN,downforceFrontEqN,downforceRearEqN,xCoP",
        &[
            trim.aero.downforce_n,
            trim.aero.drag_n,
            trim.aero.downforce_front_eq_n,
            trim.aero.downforce_rear_eq_n,
            trim.aero.x_co_p,
        ],
    );
    w.end_obj();
    w.key("rideHeightMm");
    w.begin_obj();
    w.field_f64("front", trim.ride_height_mm.front);
    w.field_f64("rear", trim.ride_height_mm.rear);
    w.end_obj();
    w.field_bool("bottomed", trim.bottomed);
    w.key("residual");
    if trim.residual.is_finite() {
        w.f64(trim.residual);
    } else {
        w.tagged_f64(trim.residual);
    }
    w.field_u32("iterations", trim.iterations);
    w.end_obj();
}

fn write_trim_runtime_json(w: &mut JsonWriter, runtime: Option<TrimRuntime>) {
    match runtime {
        None => w.null(),
        Some(runtime) => {
            w.begin_obj();
            w.field_f64("baseSteerDeg", runtime.base_steer_deg);
            w.field_f64("throttle", runtime.throttle);
            w.field_f64("targetSpeedMs", runtime.target_speed_ms);
            w.field_bool("active", runtime.active);
            w.end_obj();
        }
    }
}

fn write_impulse_json(w: &mut JsonWriter, impulse: Option<ImpulseState>) {
    match impulse {
        None => w.null(),
        Some(impulse) => {
            w.begin_obj();
            w.field_str("kind", impulse.kind.as_str());
            w.field_str("label", impulse.kind.as_str());
            w.key("forceRoad");
            w.f64_slice(&impulse.force_road);
            w.field_bool("atCg", impulse.at_cg);
            w.key("offset");
            w.f64_slice(&impulse.offset);
            w.field_f64("until", impulse.until);
            w.end_obj();
        }
    }
}

#[inline(never)]
fn write_excitation_json(
    w: &mut JsonWriter,
    excitation: Option<ExcitationRuntime>,
    original_input: Option<&JVal>,
) {
    let Some(runtime) = excitation else {
        w.null();
        return;
    };
    let spec = runtime.spec;
    let category = match excitation::category(spec.kind) {
        excitation::ExcitationCategory::Road => "road",
        excitation::ExcitationCategory::Impulse => "impulse",
        excitation::ExcitationCategory::Maneuver => "maneuver",
    };
    let metadata = wire::excitation_preset_meta(spec.kind);
    let original_params = original_input
        .and_then(|input| input.get("params"))
        .and_then(JVal::as_object);
    let explicit_speed = original_params
        .and_then(|params| obj_get(params, "speedKph"))
        .and_then(JVal::as_f64)
        .filter(|speed| speed.is_finite());
    let explicit_speed_hold = original_params
        .and_then(|params| obj_get(params, "speedHold"))
        .and_then(JVal::as_bool);
    let loop_mode = match spec.loop_mode {
        LoopMode::Continuous => "continuous",
        LoopMode::Reset => "reset",
    };
    w.begin_obj();
    w.fields_str("kind,label,category", &[spec.kind.as_str(), metadata.label, category]);
    w.fields_f64(
        "startTime,duration,tailDuration",
        &[
            spec.start_time,
            spec.duration,
            excitation::tail_duration(spec.kind),
        ],
    );
    w.field_bool("loop", spec.r#loop);
    w.field_str("loopMode", loop_mode);
    w.field_u32("cycleCount", spec.cycle_count);
    w.field_bool("tailEntered", runtime.tail_entered);
    w.field_opt_str("defaultVenue", metadata.venue);
    w.field_opt_str("defaultRegime", metadata.regime);
    w.field_f64(
        "defaultSpeedKph",
        explicit_speed.map_or(metadata.speed_kph, |speed| {
            fs01_math::scalar::clamp(speed, 0.0, 330.0)
        }),
    );
    w.field_bool(
        "defaultSpeedHold",
        explicit_speed_hold.unwrap_or(metadata.speed_hold),
    );
    w.key("params");
    wire::write_excitation_params_json(w, &spec.params, true);
    w.key("initParams");
    w.begin_obj();
    w.field_f64("duration", spec.duration);
    w.field_bool("loop", spec.r#loop);
    w.field_str("loopMode", loop_mode);
    w.field_u32("cycleCount", spec.cycle_count);
    w.key("params");
    wire::write_excitation_params_json(w, &spec.params, false);
    w.end_obj();
    w.end_obj();
}

#[inline(never)]
pub(crate) fn telemetry_to_json(
    snapshot: &ReplaySnapshot,
    identity: &fs01_physics::sweep::SweepIdentity,
    original_excitation: Option<&JVal>,
    frame_seq: u64,
    core_words: &[f64; CORE_FRAME_SCALAR_COUNT],
    extension_words: &[f64; EXTENSION_FRAME_SCALAR_COUNT],
    evaluation: &Evaluation,
) -> String {
    let state = snapshot.state;
    let contact_branch = match (snapshot.contact.mode, snapshot.contact.branch) {
        (ContactMode::Hold, _) => "HOLD",
        (ContactMode::Slip, ContactBranch::Tire) => "TIRE_DYNAMIC",
        (ContactMode::Slip, ContactBranch::Parking) => "SLIP",
    };

    let mut w = JsonWriter::with_capacity(8192);
    w.begin_obj();
    w.key("replay");
    w.begin_obj();
    w.field_f64("t", snapshot.t);
    w.fields_u64(
        "stepCount,stepHz,seed,geometryRevision,setupRevision",
        &[
            snapshot.step_count as u64,
            u64::from(identity.step_hz),
            identity.seed,
            snapshot.revisions.geometry_revision,
            snapshot.revisions.setup_revision,
        ],
    );
    w.fields_str(
        "physicsConfigHash,experimentConfigHash",
        &[
            &hash_hex(&identity.physics_config_hash),
            &hash_hex(&identity.experiment_config_hash),
        ],
    );
    w.key("currentInput");
    wire::write_input_json(&mut w, &snapshot.current_input);
    w.field_u64("inputEventSeq", snapshot.input_event_seq);
    w.key("state");
    w.begin_obj();
    w.fields_f64(
        "x,y,z,vx,vy,vz,qw,qx,qy,qz,wx,wy,wz",
        &[
            state.position.x,
            state.position.y,
            state.position.z,
            state.velocity.x,
            state.velocity.y,
            state.velocity.z,
            state.quaternion.w,
            state.quaternion.x,
            state.quaternion.y,
            state.quaternion.z,
            state.omega_body.x,
            state.omega_body.y,
            state.omega_body.z,
        ],
    );
    w.key("wheelOmega");
    w.f64_slice(&state.wheel_omega);
    w.key("wheelAngle");
    w.f64_slice(&state.wheel_angle);
    w.end_obj();
    w.key("tireState");
    w.begin_obj();
    w.key("kappa");
    w.f64_slice(&snapshot.tire_state.kappa);
    w.key("sigmaY");
    w.f64_slice(&snapshot.tire_state.sigma_y);
    w.end_obj();
    w.key("driverInput");
    w.begin_obj();
    w.field_f64("throttle", snapshot.driver_input.throttle);
    w.field_f64("brake", snapshot.driver_input.brake);
    w.end_obj();
    w.field_f64("rackShift", snapshot.rack_shift);
    w.field_f64("steerApplied", snapshot.steer_applied);
    w.field_opt_f64("rackSlope", snapshot.rack_slope);
    w.key("contact");
    w.begin_obj();
    w.fields_str("mode,branch", &[snapshot.contact.mode.as_str(), contact_branch]);
    w.field_usize("dwell", snapshot.contact.dwell);
    w.field_f64("since", snapshot.contact.since);
    w.fields_u64(
        "changes,lastChangeStep",
        &[
            snapshot.contact.changes as u64,
            snapshot.contact.last_change_step as u64,
        ],
    );
    w.field_opt_str(
        "reason",
        snapshot.contact.reason.map(|reason| reason.as_str()),
    );
    w.fields_f64(
        "slipSpeed,usage",
        &[snapshot.contact.slip_speed, snapshot.contact.usage],
    );
    w.end_obj();
    w.field_bool("maneuverAlteredSpeed", snapshot.maneuver_altered_speed);
    w.key("trim");
    match snapshot.trim.as_ref() {
        Some(trim) => write_trim_json(&mut w, trim),
        None => w.null(),
    }
    w.key("trimRuntime");
    write_trim_runtime_json(&mut w, snapshot.trim_runtime);
    w.key("excitation");
    write_excitation_json(&mut w, snapshot.excitation, original_excitation);
    w.key("impulse");
    write_impulse_json(&mut w, snapshot.impulse);
    w.key("roadHeight");
    w.f64_slice(&snapshot.road_height);
    w.key("roadVel");
    w.f64_slice(&snapshot.road_vel);
    w.key("flags");
    w.begin_obj();
    w.fields_bool(
        "holding,sliding,finite,boundary,recovered",
        &[
            snapshot.flags.holding,
            snapshot.flags.sliding,
            snapshot.flags.finite,
            snapshot.flags.boundary,
            snapshot.flags.recovered,
        ],
    );
    w.end_obj();
    w.field_bool("solverDegraded", snapshot.solver_degraded);
    w.field_bool("solverFailed", snapshot.solver_failed);
    w.field_usize("solverFailureSteps", snapshot.solver_failure_steps);
    w.key("cornerSeed");
    w.begin_arr();
    for seed in snapshot.corner_seed {
        match seed {
            None => w.null(),
            Some(seed) => {
                w.begin_obj();
                w.fields_f64(
                    "thL,thU,spin,rockerAngle",
                    &[seed.th_l, seed.th_u, seed.spin, seed.rocker_angle],
                );
                w.end_obj();
            }
        }
    }
    w.end_arr();
    w.key("cornerRatio");
    w.begin_arr();
    for ratio in snapshot.corner_ratio {
        w.opt_f64(ratio);
    }
    w.end_arr();
    w.key("previousVisual");
    w.begin_obj();
    w.fields_f64(
        "x,y,z,qw,qx,qy,qz",
        &[
            snapshot.previous_visual.position.x,
            snapshot.previous_visual.position.y,
            snapshot.previous_visual.position.z,
            snapshot.previous_visual.quaternion.w,
            snapshot.previous_visual.quaternion.x,
            snapshot.previous_visual.quaternion.y,
            snapshot.previous_visual.quaternion.z,
        ],
    );
    w.key("wheelAngle");
    w.f64_slice(&snapshot.previous_visual.wheel_angle);
    w.field_f64("time", snapshot.previous_visual.time);
    w.end_obj();
    w.key("scheduler");
    w.begin_obj();
    w.field_bool("running", snapshot.scheduler.running);
    w.field_f64("accumulator", snapshot.scheduler.accumulator);
    w.field_usize("lastSubsteps", snapshot.scheduler.last_substeps);
    w.fields_f64(
        "droppedTime,lastFrameDt,lastAdvance,timeScale",
        &[
            snapshot.scheduler.dropped_time,
            snapshot.scheduler.last_frame_dt,
            snapshot.scheduler.last_advance,
            snapshot.scheduler.time_scale,
        ],
    );
    w.field_usize("resetCount", snapshot.scheduler.reset_count);
    w.field_f64("advanceCarry", snapshot.scheduler.advance_carry);
    w.end_obj();
    w.key("brakeDiscTempC");
    w.f64_slice(&snapshot.brake_disc_temp_c);
    w.end_obj();

    w.key("frame");
    w.begin_obj();
    w.field_u64("frameSeq", frame_seq);
    w.key("core");
    w.f64_slice(core_words);
    w.key("extension");
    w.f64_slice(extension_words);
    // Exact little-endian binary64 representation; unlike JSON numbers,
    // these bytes also preserve quiet NaN motion-ratio/residual slots.
    w.key("coreBytes");
    w.f64_words_as_bytes_array(core_words);
    w.key("extensionBytes");
    w.f64_words_as_bytes_array(extension_words);
    w.end_obj();

    w.key("diagnostics");
    w.begin_obj();
    w.key("fallbackReason");
    w.begin_arr();
    for corner in &evaluation.corners {
        w.opt_str(corner.fallback_reason);
    }
    w.end_arr();
    w.key("motionRatioState");
    w.begin_arr();
    for corner in &evaluation.corners {
        w.str(
            if corner.solved.is_some_and(|solved| solved.motion_ratio_ok) {
                "ok"
            } else {
                "unavailable"
            },
        );
    }
    w.end_arr();
    w.key("rockerFeasible");
    w.begin_arr();
    for corner in &evaluation.corners {
        w.bool(corner.solved.is_some_and(|solved| solved.rocker.feasible));
    }
    w.end_arr();
    w.field_bool("solverOk", evaluation.solver_ok);
    w.end_obj();

    w.field_null("summary");
    w.key("warnings");
    w.begin_arr();
    w.end_arr();
    w.end_obj();
    w.finish()
}

#[cfg(test)]
mod tests {
    use fs01_physics::json_lite::JsonWriter;
    use serde_json::{json, Value};

    use super::write_trim_json;
    use crate::instance::SimInstance;

    #[test]
    fn explicit_kerb_reset_loop_round_trips_through_init_params() {
        let mut instance = SimInstance::from_json("{}", 500, 0).unwrap();
        instance
            .set_input(
                &json!({
                    "excitationLoop": true,
                    "excitation": {
                        "kind": "kerbStrike",
                        "startTime": 0.0,
                        "duration": 1.2,
                        "loop": true,
                        "loopMode": "reset",
                        "cycleCount": 3,
                        "params": {"amplitudeMm": 31.0, "speedKph": 125.0}
                    }
                })
                .to_string(),
            )
            .unwrap();
        let snapshot: Value =
            serde_json::from_str(&instance.capture_snapshot_json().unwrap()).unwrap();
        let excitation = &snapshot["replay"]["excitation"];
        assert_eq!(excitation["label"], "单侧吃路肩");
        assert_eq!(excitation["duration"], 1.2);
        assert_eq!(excitation["loop"], true);
        assert_eq!(excitation["loopMode"], "reset");
        assert_eq!(excitation["cycleCount"], 3);
        assert_eq!(excitation["defaultSpeedKph"], 125.0);
        assert!(excitation["defaultVenue"].is_null());
        assert!(excitation["defaultRegime"].is_null());
        let init = &excitation["initParams"];
        assert_eq!(init["duration"], 1.2);
        assert_eq!(init["loop"], true);
        assert_eq!(init["loopMode"], "reset");
        assert_eq!(init["cycleCount"], 3);
        assert_eq!(init["params"]["amplitudeMm"], 31.0);
        assert!(init["params"].get("impulseKind").is_none());

        let restore = json!({
            "excitationLoop": init["loop"],
            "excitation": {
                "kind": excitation["kind"],
                "startTime": excitation["startTime"],
                "duration": init["duration"],
                "loop": init["loop"],
                "loopMode": init["loopMode"],
                "cycleCount": init["cycleCount"],
                "params": init["params"],
            }
        });
        let mut restored = SimInstance::from_json("{}", 500, 0).unwrap();
        restored.set_input(&restore.to_string()).unwrap();
        let restored_snapshot: Value =
            serde_json::from_str(&restored.capture_snapshot_json().unwrap()).unwrap();
        let restored_excitation = &restored_snapshot["replay"]["excitation"];
        for key in [
            "kind",
            "duration",
            "loop",
            "loopMode",
            "cycleCount",
            "params",
            "initParams",
        ] {
            assert_eq!(restored_excitation[key], excitation[key], "{key}");
        }
    }

    #[test]
    fn maneuver_defaults_follow_real_js_presets() {
        let mut instance = SimInstance::from_json("{}", 500, 0).unwrap();
        instance
            .set_input(r#"{"excitation":{"kind":"launch","params":{}}}"#)
            .unwrap();
        let snapshot: Value =
            serde_json::from_str(&instance.capture_snapshot_json().unwrap()).unwrap();
        let launch = &snapshot["replay"]["excitation"];
        assert_eq!(launch["defaultVenue"], "provingGround");
        assert_eq!(launch["defaultRegime"], "static");
        assert_eq!(launch["defaultSpeedKph"], 0.0);
        assert_eq!(launch["defaultSpeedHold"], false);
        assert_eq!(launch["label"], "起步加速");

        instance
            .set_input(r#"{"excitation":{"kind":"heavyBrake","params":{"speedKph":340.0}}}"#)
            .unwrap();
        let snapshot: Value =
            serde_json::from_str(&instance.capture_snapshot_json().unwrap()).unwrap();
        let brake = &snapshot["replay"]["excitation"];
        assert_eq!(brake["defaultVenue"], "provingGround");
        assert_eq!(brake["defaultRegime"], "cruise");
        assert_eq!(brake["defaultSpeedKph"], 330.0);
    }

    #[test]
    fn write_trim_json_encodes_finite_and_positive_infinity_residual() {
        use fs01_physics::{
            config::Regime,
            static_solver::Pair,
            trim::{TrimAero, TrimControl, TrimLabel, TrimReason, TrimResult, TrimState},
        };

        let mut trim = TrimResult {
            regime: Regime::Cruise,
            feasible: false,
            reason: Some(TrimReason::Residual),
            limit_axle: None,
            limit_label: TrimLabel::from_static("residual"),
            speed_kph: 200.0,
            target_lat_g: 0.0,
            achieved_lat_g: 0.0,
            max_lat_g: 0.0,
            turn_radius_m: 0.0,
            u0: TrimControl::default(),
            x0: TrimState::default(),
            aero: TrimAero::default(),
            ride_height_mm: Pair {
                front: 30.0,
                rear: 45.0,
            },
            bottomed: false,
            residual: 1.25e-6,
            iterations: 4,
        };

        let mut w_fin = JsonWriter::new();
        write_trim_json(&mut w_fin, &trim);
        let parsed_fin: Value = serde_json::from_str(&w_fin.finish()).expect("valid finite JSON");
        assert_eq!(parsed_fin["residual"], json!(1.25e-6));

        trim.residual = f64::INFINITY;
        let mut w_inf = JsonWriter::new();
        write_trim_json(&mut w_inf, &trim);
        let raw_inf = w_inf.finish();
        assert!(!raw_inf.contains(":Infinity"), "must remain strict RFC 8259 JSON");
        let parsed_inf: Value = serde_json::from_str(&raw_inf).expect("valid tagged +Infinity JSON");
        assert_eq!(parsed_inf["residual"], json!({"$f64": "+Infinity"}));
    }
}
