use fs01_physics::{
    config::{ExcitationKind, LoopMode},
    dynamics::{ContactBranch, ContactMode, Evaluation, TrimRuntime},
    excitation::{self, ExcitationRuntime, ImpulseState},
    replay::ReplaySnapshot,
    trim::TrimResult,
    Axle,
};
use serde_json::{json, Value};

use crate::{frame::FramePair, instance::hash_hex};

pub(crate) fn trim_to_value(trim: &TrimResult) -> Value {
    json!({
        "regime": trim.regime.as_str(),
        "feasible": trim.feasible,
        "reason": trim.reason.map(|reason| reason.as_str()),
        "limitAxle": trim.limit_axle.map(|axle| match axle {
            Axle::Front => "front",
            Axle::Rear => "rear",
        }),
        "limitLabel": trim.limit_label.as_str(),
        "speedKph": trim.speed_kph,
        "targetLatG": trim.target_lat_g,
        "achievedLatG": trim.achieved_lat_g,
        "maxLatG": trim.max_lat_g,
        "turnRadiusM": trim.turn_radius_m,
        "u0": {
            "steerDeg": trim.u0.steer_deg,
            "throttle": trim.u0.throttle,
            "brake": trim.u0.brake,
            "rackShift": trim.u0.rack_shift,
        },
        "x0": {
            "heave": trim.x0.heave,
            "pitch": trim.x0.pitch,
            "roll": trim.x0.roll,
            "betaRad": trim.x0.beta_rad,
            "betaDeg": trim.x0.beta_deg,
            "yawRate": trim.x0.yaw_rate,
            "wheelOmega": trim.x0.wheel_omega,
            "kappa": trim.x0.kappa,
            "sigmaY": trim.x0.sigma_y,
        },
        "aero": {
            "downforceN": trim.aero.downforce_n,
            "dragN": trim.aero.drag_n,
            "downforceFrontEqN": trim.aero.downforce_front_eq_n,
            "downforceRearEqN": trim.aero.downforce_rear_eq_n,
            "xCoP": trim.aero.x_co_p,
        },
        "rideHeightMm": {
            "front": trim.ride_height_mm.front,
            "rear": trim.ride_height_mm.rear,
        },
        "bottomed": trim.bottomed,
        "residual": trim.residual,
        "iterations": trim.iterations,
    })
}

fn trim_runtime_to_value(runtime: Option<TrimRuntime>) -> Value {
    runtime.map_or(Value::Null, |runtime| {
        json!({
            "baseSteerDeg": runtime.base_steer_deg,
            "throttle": runtime.throttle,
            "targetSpeedMs": runtime.target_speed_ms,
            "active": runtime.active,
        })
    })
}

fn impulse_to_value(impulse: Option<ImpulseState>) -> Value {
    impulse.map_or(Value::Null, |impulse| {
        json!({
            "kind": impulse.kind.as_str(),
            "label": impulse.kind.as_str(),
            "forceRoad": impulse.force_road,
            "atCg": impulse.at_cg,
            "offset": impulse.offset,
            "until": impulse.until,
        })
    })
}

struct PresetMetadata {
    label: &'static str,
    venue: Option<&'static str>,
    regime: Option<&'static str>,
    speed_kph: f64,
    speed_hold: bool,
}

fn preset_metadata(kind: ExcitationKind) -> PresetMetadata {
    let (label, venue, regime, speed_kph, speed_hold) = match kind {
        ExcitationKind::KerbStrike => ("单侧吃路肩", None, None, 120.0, false),
        ExcitationKind::KerbSawtooth => ("连续锯齿路肩", None, None, 110.0, false),
        ExcitationKind::HeaveSweep => ("同相升沉扫频", None, None, 0.0, false),
        ExcitationKind::RollWarp => ("反相侧倾激励", None, None, 0.0, false),
        ExcitationKind::ImpulseHeave => ("垂向脉冲", None, None, 0.0, false),
        ExcitationKind::ImpulseRoll => ("侧倾脉冲", None, None, 0.0, false),
        ExcitationKind::ImpulsePitch => ("俯仰脉冲", None, None, 0.0, false),
        ExcitationKind::Launch => (
            "起步加速",
            Some("provingGround"),
            Some("static"),
            0.0,
            false,
        ),
        ExcitationKind::HeavyBrake => (
            "高速重刹",
            Some("provingGround"),
            Some("cruise"),
            200.0,
            false,
        ),
        ExcitationKind::TrailBrake => (
            "带刹入弯",
            Some("provingGround"),
            Some("cruise"),
            160.0,
            false,
        ),
        ExcitationKind::StepSteer => (
            "阶跃转向",
            Some("provingGround"),
            Some("cruise"),
            140.0,
            true,
        ),
        ExcitationKind::ChicaneFlick => (
            "S 弯翻身",
            Some("provingGround"),
            Some("cruise"),
            150.0,
            true,
        ),
        ExcitationKind::ExitPower => (
            "出弯给油",
            Some("provingGround"),
            Some("cruise"),
            85.0,
            false,
        ),
        ExcitationKind::AeroHeavyBrake => (
            "300→80 高速重刹",
            Some("provingGround"),
            Some("cruise"),
            300.0,
            false,
        ),
        ExcitationKind::AeroHighSpeedKerb => (
            "290 高速吃路肩",
            Some("provingGround"),
            Some("cruise"),
            290.0,
            true,
        ),
        ExcitationKind::AeroSlowSteer => (
            "90 慢弯阶跃",
            Some("provingGround"),
            Some("cruise"),
            90.0,
            true,
        ),
        ExcitationKind::AeroFastSteer => (
            "240 快弯阶跃",
            Some("provingGround"),
            Some("cruise"),
            240.0,
            true,
        ),
    };
    PresetMetadata {
        label,
        venue,
        regime,
        speed_kph,
        speed_hold,
    }
}

fn excitation_params_input(params: &fs01_physics::config::ExcitationParams) -> Value {
    let mut value = json!(params);
    if let Some(object) = value.as_object_mut() {
        // impulseKind is a derived ExcitationParams output, not an accepted
        // ExcitationParamsInput field. The kind determines it on restoration.
        object.remove("impulseKind");
    }
    value
}

fn excitation_to_value(
    excitation: Option<ExcitationRuntime>,
    original_input: Option<&Value>,
) -> Value {
    excitation.map_or(Value::Null, |runtime| {
        let spec = runtime.spec;
        let category = match excitation::category(spec.kind) {
            excitation::ExcitationCategory::Road => "road",
            excitation::ExcitationCategory::Impulse => "impulse",
            excitation::ExcitationCategory::Maneuver => "maneuver",
        };
        let metadata = preset_metadata(spec.kind);
        let original_params = original_input
            .and_then(|input| input.get("params"))
            .and_then(Value::as_object);
        let explicit_speed = original_params
            .and_then(|params| params.get("speedKph"))
            .and_then(Value::as_f64)
            .filter(|speed| speed.is_finite());
        let explicit_speed_hold = original_params
            .and_then(|params| params.get("speedHold"))
            .and_then(Value::as_bool);
        let loop_mode = match spec.loop_mode {
            LoopMode::Continuous => "continuous",
            LoopMode::Reset => "reset",
        };
        json!({
            "kind": spec.kind.as_str(),
            "label": metadata.label,
            "category": category,
            "startTime": spec.start_time,
            "duration": spec.duration,
            "tailDuration": excitation::tail_duration(spec.kind),
            "loop": spec.r#loop,
            "loopMode": loop_mode,
            "cycleCount": spec.cycle_count,
            "tailEntered": runtime.tail_entered,
            "defaultVenue": metadata.venue,
            "defaultRegime": metadata.regime,
            "defaultSpeedKph": explicit_speed.map_or(metadata.speed_kph, |speed| {
                fs01_math::scalar::clamp(speed, 0.0, 330.0)
            }),
            "defaultSpeedHold": explicit_speed_hold.unwrap_or(metadata.speed_hold),
            "params": spec.params,
            // A complete normalized ExcitationSpecInput. Reapplying these five
            // fields reproduces the current reset-loop, including cycle count.
            "initParams": {
                "duration": spec.duration,
                "loop": spec.r#loop,
                "loopMode": loop_mode,
                "cycleCount": spec.cycle_count,
                "params": excitation_params_input(&spec.params),
            },
        })
    })
}

fn frame_bytes(words: &[f64]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(words.len() * 8);
    for word in words {
        bytes.extend_from_slice(&word.to_le_bytes());
    }
    bytes
}

pub(crate) fn telemetry_to_value(
    snapshot: &ReplaySnapshot,
    identity: &fs01_physics::sweep::SweepIdentity,
    original_excitation: Option<&Value>,
    frame_seq: u64,
    frame: &FramePair,
    evaluation: &Evaluation,
) -> Value {
    let state = snapshot.state;
    let contact_branch = match (snapshot.contact.mode, snapshot.contact.branch) {
        (ContactMode::Hold, _) => "HOLD",
        (ContactMode::Slip, ContactBranch::Tire) => "TIRE_DYNAMIC",
        (ContactMode::Slip, ContactBranch::Parking) => "SLIP",
    };
    let core_words = frame.core.to_words();
    let extension_words = frame.extension.to_words();
    let diagnostics: Vec<Value> = evaluation
        .corners
        .iter()
        .map(|corner| {
            json!({
                "fallbackReason": corner.fallback_reason,
                "motionRatioState": if corner.solved.is_some_and(|solved| solved.motion_ratio_ok) {
                    "ok"
                } else {
                    "unavailable"
                },
                "rockerFeasible": corner.solved.is_some_and(|solved| solved.rocker.feasible),
            })
        })
        .collect();

    json!({
        "replay": {
            "t": snapshot.t,
            "stepCount": snapshot.step_count,
            "stepHz": identity.step_hz,
            "seed": identity.seed,
            "geometryRevision": snapshot.revisions.geometry_revision,
            "setupRevision": snapshot.revisions.setup_revision,
            "physicsConfigHash": hash_hex(&identity.physics_config_hash),
            "experimentConfigHash": hash_hex(&identity.experiment_config_hash),
            "currentInput": snapshot.current_input,
            "inputEventSeq": snapshot.input_event_seq,
            "state": {
                "x": state.position.x,
                "y": state.position.y,
                "z": state.position.z,
                "vx": state.velocity.x,
                "vy": state.velocity.y,
                "vz": state.velocity.z,
                "qw": state.quaternion.w,
                "qx": state.quaternion.x,
                "qy": state.quaternion.y,
                "qz": state.quaternion.z,
                "wx": state.omega_body.x,
                "wy": state.omega_body.y,
                "wz": state.omega_body.z,
                "wheelOmega": state.wheel_omega,
                "wheelAngle": state.wheel_angle,
            },
            "tireState": {
                "kappa": snapshot.tire_state.kappa,
                "sigmaY": snapshot.tire_state.sigma_y,
            },
            "driverInput": {
                "throttle": snapshot.driver_input.throttle,
                "brake": snapshot.driver_input.brake,
            },
            "rackShift": snapshot.rack_shift,
            "steerApplied": snapshot.steer_applied,
            "rackSlope": snapshot.rack_slope,
            "contact": {
                "mode": snapshot.contact.mode.as_str(),
                "branch": contact_branch,
                "dwell": snapshot.contact.dwell,
                "since": snapshot.contact.since,
                "changes": snapshot.contact.changes,
                "lastChangeStep": snapshot.contact.last_change_step,
                "reason": snapshot.contact.reason.map(|reason| reason.as_str()),
                "slipSpeed": snapshot.contact.slip_speed,
                "usage": snapshot.contact.usage,
            },
            "maneuverAlteredSpeed": snapshot.maneuver_altered_speed,
            "trim": snapshot.trim.as_ref().map(trim_to_value),
            "trimRuntime": trim_runtime_to_value(snapshot.trim_runtime),
            "excitation": excitation_to_value(snapshot.excitation, original_excitation),
            "impulse": impulse_to_value(snapshot.impulse),
            "roadHeight": snapshot.road_height,
            "roadVel": snapshot.road_vel,
            "flags": {
                "holding": snapshot.flags.holding,
                "sliding": snapshot.flags.sliding,
                "finite": snapshot.flags.finite,
                "boundary": snapshot.flags.boundary,
                "recovered": snapshot.flags.recovered,
            },
            "solverDegraded": snapshot.solver_degraded,
            "solverFailed": snapshot.solver_failed,
            "solverFailureSteps": snapshot.solver_failure_steps,
            "cornerSeed": snapshot.corner_seed.map(|seed| seed.map(|seed| json!({
                "thL": seed.th_l,
                "thU": seed.th_u,
                "spin": seed.spin,
                "rockerAngle": seed.rocker_angle,
            }))),
            "cornerRatio": snapshot.corner_ratio,
            "previousVisual": {
                "x": snapshot.previous_visual.position.x,
                "y": snapshot.previous_visual.position.y,
                "z": snapshot.previous_visual.position.z,
                "qw": snapshot.previous_visual.quaternion.w,
                "qx": snapshot.previous_visual.quaternion.x,
                "qy": snapshot.previous_visual.quaternion.y,
                "qz": snapshot.previous_visual.quaternion.z,
                "wheelAngle": snapshot.previous_visual.wheel_angle,
                "time": snapshot.previous_visual.time,
            },
            "scheduler": {
                "running": snapshot.scheduler.running,
                "accumulator": snapshot.scheduler.accumulator,
                "lastSubsteps": snapshot.scheduler.last_substeps,
                "droppedTime": snapshot.scheduler.dropped_time,
                "lastFrameDt": snapshot.scheduler.last_frame_dt,
                "lastAdvance": snapshot.scheduler.last_advance,
                "timeScale": snapshot.scheduler.time_scale,
                "resetCount": snapshot.scheduler.reset_count,
                "advanceCarry": snapshot.scheduler.advance_carry,
            },
            "brakeDiscTempC": snapshot.brake_disc_temp_c,
        },
        "frame": {
            "frameSeq": frame_seq,
            "core": core_words.as_slice(),
            "extension": extension_words.as_slice(),
            // Exact little-endian binary64 representation; unlike JSON numbers,
            // these bytes also preserve quiet NaN motion-ratio/residual slots.
            "coreBytes": frame_bytes(&core_words),
            "extensionBytes": frame_bytes(&extension_words),
        },
        "diagnostics": {
            "fallbackReason": diagnostics.iter().map(|row| row["fallbackReason"].clone()).collect::<Vec<_>>(),
            "motionRatioState": diagnostics.iter().map(|row| row["motionRatioState"].clone()).collect::<Vec<_>>(),
            "rockerFeasible": diagnostics.iter().map(|row| row["rockerFeasible"].clone()).collect::<Vec<_>>(),
            "solverOk": evaluation.solver_ok,
        },
        "summary": Value::Null,
        "warnings": [],
    })
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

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
}
