//! Compact FS01RPL5 deterministic CBOR encoder/decoder and §9.4 validation.
//! Uses zero-drop-glue error flags (`u8`) internally to keep wasm32 binary tiny.

use std::sync::Arc;

use fs01_math::{Quat, Vec3};
use fs01_physics::{
    config::{
        ChassisPreset, ConditionV3, ExcitationKind, ExcitationParams, ExcitationSide,
        ExcitationSpec, FlatStateV08, ImpulseKind, InputV3, LoopMode, Regime, RigConfigV3, SetupV3,
        SpecV3, TireCompound, Venue, ViewV3,
    },
    curve::{program_bits_eq, ExcitationProgramV1},
    dynamics::{
        ContactBranch, ContactMode, ContactReason, DriverInput, Flags, ProgramRuntime, Scheduler,
        Sim, TrimRuntime,
    },
    excitation::{self, ExcitationCategory, ExcitationRuntime, ImpulseState},
    json_lite::JsonWriter,
    replay::{
        cbor_bool, cbor_kv_num, cbor_kv_nums, cbor_kv_text, cbor_len, cbor_number, cbor_text,
        condition_v3_is_valid, encode_condition, encode_input, encode_params, encode_setup,
        encode_spec, excitation_params_is_valid, experiment_config_hash, input_bits_eq,
        input_is_valid, physics_config_hash, setup_v3_is_valid, spec_bits_eq, spec_is_valid,
        spec_v3_is_valid, ExperimentIdentity, InputEventKind, InputTimelineEvent, ReplaySample,
        ReplaySnapshot, EPISODE_REPLAY_MAX_SAMPLES, MAX_SAFE_SEED,
    },
    suspension::CornerSeed,
    trim::{TrimAero, TrimControl, TrimLabel, TrimReason, TrimResult, TrimState},
    wire, Axle,
};

use crate::{
    frame::{
        write_frame_words_into, CORE_FRAME_BYTES, CORE_FRAME_SCALAR_COUNT, EXTENSION_FRAME_BYTES,
        EXTENSION_FRAME_SCALAR_COUNT,
    },
    instance::{new_boxed_eval, new_boxed_sim, ApiError, ApiResult},
};

pub const FS01RPL5_MAGIC: &[u8; 8] = b"FS01RPL5";
pub const FS01RPL5_MAX_UNCOMPRESSED_BYTES: usize = 64 * 1024 * 1024;
const CONTRACT_ID: &str = "fs01.contracts.v5-nextgen";
const THERMAL_MODEL: &str = "brake-disc-v1";

fn resolve_input_by_seq<'a>(
    initial_input: &'a InputV3,
    input_events: &'a [InputTimelineEvent],
    seq: u64,
) -> Option<&'a InputV3> {
    if seq == 0 {
        Some(initial_input)
    } else {
        let idx = usize::try_from(seq - 1).ok()?;
        input_events
            .get(idx)
            .filter(|ev| ev.event_seq == seq)
            .map(|ev| &ev.resulting_input)
    }
}

const ERR_NONE: u8 = 0;
const ERR_SNAP: u8 = 1;
const ERR_INCOMPAT: u8 = 2;

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn hash_hex_buf(hash: &[u8; 32]) -> [u8; 64] {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = [0_u8; 64];
    for i in 0..32 {
        out[i * 2] = HEX[(hash[i] >> 4) as usize];
        out[i * 2 + 1] = HEX[(hash[i] & 0x0f) as usize];
    }
    out
}

fn hex_str(buf: &[u8; 64]) -> &str {
    core::str::from_utf8(buf).unwrap_or("")
}

pub struct DecodedReplayFile {
    pub config: RigConfigV3,
    pub identity: ExperimentIdentity,
    pub initial_input: InputV3,
    pub initial_trim: Option<TrimResult>,
    pub input_events: Vec<InputTimelineEvent>,
    pub samples: Vec<ReplaySample>,
    pub scratch_sim: Box<Sim>,
}

#[cold]
#[inline(never)]
fn invalid_snap() -> ApiError {
    ApiError::msg("E_SNAPSHOT_INVALID", "invalid replay snapshot or CBOR payload")
}

#[cold]
#[inline(never)]
fn incompatible() -> ApiError {
    ApiError::msg("E_REPLAY_INCOMPATIBLE", "incompatible replay file header or hash")
}

const fn event_kind_str(kind: InputEventKind) -> &'static str {
    match kind {
        InputEventKind::Input => "input",
        InputEventKind::StopExcitation => "stopExcitation",
        InputEventKind::Reset => "reset",
        InputEventKind::ResetLoop => "resetLoop",
        InputEventKind::TrimApply => "trimApply",
    }
}

// ============================================================================
// Zero-Drop-Glue CBOR Encoder
// ============================================================================

struct CborEnc {
    out: Vec<u8>,
    err: bool,
}

impl CborEnc {
    fn with_capacity(cap: usize) -> Self {
        Self {
            out: Vec::with_capacity(cap),
            err: false,
        }
    }

    fn fail(&mut self) {
        self.err = true;
    }

    fn map(&mut self, n: usize) {
        cbor_len(&mut self.out, 5, n);
    }

    fn arr(&mut self, n: usize) {
        cbor_len(&mut self.out, 4, n);
    }

    fn text(&mut self, s: &str) {
        cbor_text(&mut self.out, s);
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn kv_map(&mut self, k: &str, n: usize) {
        self.text(k);
        self.map(n);
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn kv_bools(&mut self, keys_csv: &str, vals: &[bool]) {
        for (&v, k) in vals.iter().zip(keys_csv.as_bytes().split(|&b| b == b',')) {
            cbor_len(&mut self.out, 3, k.len());
            self.out.extend_from_slice(k);
            cbor_bool(&mut self.out, v);
        }
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn kv_f64_le_bytes(&mut self, k: &str, words: &[f64]) {
        self.text(k);
        cbor_len(&mut self.out, 2, words.len() * 8);
        for w in words {
            self.out.extend_from_slice(&w.to_le_bytes());
        }
    }

    fn null(&mut self) {
        self.out.push(0xf6);
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn num(&mut self, v: f64) {
        if cbor_number(&mut self.out, v).is_err() {
            self.fail();
        }
    }

    fn kv_text(&mut self, k: &str, v: &str) {
        cbor_kv_text(&mut self.out, k, v);
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn kv_opt_text(&mut self, k: &str, v: Option<&str>) {
        self.text(k);
        match v {
            Some(s) => self.text(s),
            None => self.null(),
        }
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn kv_bool(&mut self, k: &str, v: bool) {
        self.text(k);
        cbor_bool(&mut self.out, v);
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn kv_num(&mut self, k: &str, v: f64) {
        if cbor_kv_num(&mut self.out, k, v).is_err() {
            self.fail();
        }
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn kv_nums(&mut self, keys_csv: &str, vals: &[f64]) {
        if cbor_kv_nums(&mut self.out, keys_csv, vals).is_err() {
            self.fail();
        }
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn kv_opt_num(&mut self, k: &str, v: Option<f64>) {
        self.text(k);
        match v {
            Some(n) => self.num(n),
            None => self.null(),
        }
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn kv_arr(&mut self, k: &str, vals: &[f64]) {
        self.text(k);
        self.arr(vals.len());
        for &v in vals {
            self.num(v);
        }
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn encode_trim(&mut self, trim: &TrimResult) {
        self.map(17);
        self.kv_num("achievedLatG", trim.achieved_lat_g);
        self.kv_map("aero", 5);
        self.kv_nums(
            "downforceFrontEqN,downforceN,downforceRearEqN,dragN,xCoP",
            &[
                trim.aero.downforce_front_eq_n,
                trim.aero.downforce_n,
                trim.aero.downforce_rear_eq_n,
                trim.aero.drag_n,
                trim.aero.x_co_p,
            ],
        );
        self.kv_bools("bottomed,feasible", &[trim.bottomed, trim.feasible]);
        self.kv_num("iterations", f64::from(trim.iterations));
        self.kv_opt_text(
            "limitAxle",
            trim.limit_axle.map(|a| match a {
                Axle::Front => "front",
                Axle::Rear => "rear",
            }),
        );
        self.kv_text("limitLabel", trim.limit_label.as_str());
        self.kv_num("maxLatG", trim.max_lat_g);
        self.kv_opt_text("reason", trim.reason.map(TrimReason::as_str));
        self.kv_text("regime", trim.regime.as_str());
        // §9.4 permits TrimResult.residual == +Infinity.
        self.text("residual");
        if trim.residual.is_nan() || trim.residual == f64::NEG_INFINITY {
            self.fail();
        } else {
            self.out.push(0xfb);
            self.out.extend_from_slice(&trim.residual.to_bits().to_be_bytes());
        }
        self.kv_map("rideHeightMm", 2);
        self.kv_nums(
            "front,rear",
            &[trim.ride_height_mm.front, trim.ride_height_mm.rear],
        );
        self.kv_nums(
            "speedKph,targetLatG,turnRadiusM",
            &[trim.speed_kph, trim.target_lat_g, trim.turn_radius_m],
        );
        self.kv_map("u0", 4);
        self.kv_nums(
            "brake,rackShift,steerDeg,throttle",
            &[
                trim.u0.brake,
                trim.u0.rack_shift,
                trim.u0.steer_deg,
                trim.u0.throttle,
            ],
        );
        self.kv_map("x0", 9);
        self.kv_nums(
            "betaDeg,betaRad,heave",
            &[trim.x0.beta_deg, trim.x0.beta_rad, trim.x0.heave],
        );
        self.kv_arr("kappa", &trim.x0.kappa);
        self.kv_nums("pitch,roll", &[trim.x0.pitch, trim.x0.roll]);
        self.kv_arr("sigmaY", &trim.x0.sigma_y);
        self.kv_arr("wheelOmega", &trim.x0.wheel_omega);
        self.kv_num("yawRate", trim.x0.yaw_rate);
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn encode_exc_runtime(&mut self, runtime: &ExcitationRuntime) {
        let spec = runtime.spec;
        let cat = match excitation::category(spec.kind) {
            ExcitationCategory::Road => "road",
            ExcitationCategory::Impulse => "impulse",
            ExcitationCategory::Maneuver => "maneuver",
        };
        let meta = wire::excitation_preset_meta(spec.kind);
        let lm = spec.loop_mode.as_str();
        self.map(16);
        self.kv_text("category", cat);
        self.kv_num("cycleCount", f64::from(spec.cycle_count));
        self.kv_opt_text("defaultRegime", meta.regime);
        self.kv_bool("defaultSpeedHold", meta.speed_hold);
        self.kv_num("defaultSpeedKph", meta.speed_kph);
        self.kv_opt_text("defaultVenue", meta.venue);
        self.kv_num("duration", spec.duration);
        self.kv_map("initParams", 5);
        self.kv_nums(
            "cycleCount,duration",
            &[f64::from(spec.cycle_count), spec.duration],
        );
        self.kv_bool("loop", spec.r#loop);
        self.kv_text("loopMode", lm);
        self.text("params");
        if encode_params(&mut self.out, &spec.params).is_err() {
            self.fail();
        }
        self.kv_text("kind", spec.kind.as_str());
        self.kv_text("label", meta.label);
        self.kv_bool("loop", spec.r#loop);
        self.kv_text("loopMode", lm);
        self.text("params");
        if encode_params(&mut self.out, &spec.params).is_err() {
            self.fail();
        }
        self.kv_nums(
            "startTime,tailDuration",
            &[spec.start_time, excitation::tail_duration(spec.kind)],
        );
        self.kv_bool("tailEntered", runtime.tail_entered);
    }

    #[cfg(test)]
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn encode_program_runtime(&mut self, runtime: &ProgramRuntime) {
        self.map(4);
        self.kv_num("activeDurationS", runtime.active_duration_s);
        self.text("program");
        if fs01_physics::replay::encode_program(&mut self.out, &runtime.program).is_err() {
            self.fail();
        }
        self.kv_nums(
            "startTime,tailDurationS",
            &[runtime.start_time, runtime.tail_duration_s],
        );
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn encode_snapshot_inner(
        &mut self,
        snap: &ReplaySnapshot,
        phys_hex: &str,
        exp_hex: &str,
        dedup_v11: bool,
    ) {
        let branch_str = match (snap.contact.mode, snap.contact.branch) {
            (ContactMode::Hold, _) => "HOLD",
            (ContactMode::Slip, ContactBranch::Tire) => "TIRE_DYNAMIC",
            (ContactMode::Slip, ContactBranch::Parking) => "SLIP",
        };
        let base_keys = if dedup_v11 { 29 } else { 30 };
        let extra_keys = usize::from(snap.full_speed_rig) + usize::from(snap.program.is_some());
        self.map(base_keys + extra_keys);
        self.kv_arr("brakeDiscTempC", &snap.brake_disc_temp_c);
        self.kv_map("contact", 9);
        self.kv_text("branch", branch_str);
        self.kv_nums(
            "changes,dwell,lastChangeStep",
            &[
                snap.contact.changes as f64,
                snap.contact.dwell as f64,
                snap.contact.last_change_step as f64,
            ],
        );
        self.kv_text("mode", snap.contact.mode.as_str());
        self.kv_opt_text("reason", snap.contact.reason.map(ContactReason::as_str));
        self.kv_nums(
            "since,slipSpeed,usage",
            &[
                snap.contact.since,
                snap.contact.slip_speed,
                snap.contact.usage,
            ],
        );
        self.text("cornerRatio");
        self.arr(4);
        for ratio in snap.corner_ratio {
            match ratio {
                Some(v) => self.num(v),
                None => self.null(),
            }
        }
        self.text("cornerSeed");
        self.arr(4);
        for seed in snap.corner_seed {
            match seed {
                None => self.null(),
                Some(s) => {
                    self.map(4);
                    self.kv_nums(
                        "rockerAngle,spin,thL,thU",
                        &[s.rocker_angle, s.spin, s.th_l, s.th_u],
                    );
                }
            }
        }
        if !dedup_v11 {
            self.text("currentInput");
            if encode_input(&mut self.out, &snap.current_input).is_err() {
                self.fail();
            }
        }
        self.kv_map("driverInput", 2);
        self.kv_nums(
            "brake,throttle",
            &[snap.driver_input.brake, snap.driver_input.throttle],
        );
        self.text("excitation");
        match snap.excitation.as_ref() {
            Some(rt) => self.encode_exc_runtime(rt),
            None => self.null(),
        }
        self.kv_text("experimentConfigHash", exp_hex);
        self.kv_map("flags", 5);
        self.kv_bools(
            "boundary,finite,holding,recovered,sliding",
            &[
                snap.flags.boundary,
                snap.flags.finite,
                snap.flags.holding,
                snap.flags.recovered,
                snap.flags.sliding,
            ],
        );
        if snap.full_speed_rig {
            self.kv_bool("fullSpeedRig", true);
        }
        self.kv_num("geometryRevision", snap.revisions.geometry_revision as f64);
        self.text("impulse");
        match snap.impulse.as_ref() {
            Some(imp) => {
                self.map(6);
                self.kv_bool("atCg", imp.at_cg);
                self.kv_arr("forceRoad", &imp.force_road);
                self.kv_text("kind", imp.kind.as_str());
                self.kv_text("label", imp.kind.as_str());
                self.kv_arr("offset", &imp.offset);
                self.kv_num("until", imp.until);
            }
            None => self.null(),
        }
        self.kv_num("inputEventSeq", snap.input_event_seq as f64);
        self.kv_bool("maneuverAlteredSpeed", snap.maneuver_altered_speed);
        self.kv_text("physicsConfigHash", phys_hex);
        self.kv_map("previousVisual", 9);
        let pv = snap.previous_visual;
        self.kv_nums(
            "qw,qx,qy,qz,time",
            &[
                pv.quaternion.w,
                pv.quaternion.x,
                pv.quaternion.y,
                pv.quaternion.z,
                pv.time,
            ],
        );
        self.kv_arr("wheelAngle", &pv.wheel_angle);
        self.kv_nums("x,y,z", &[pv.position.x, pv.position.y, pv.position.z]);
        if let Some(rt) = snap.program.as_ref() {
            if dedup_v11 {
                self.kv_map("programState", 3);
                self.kv_bool("active", true);
                self.kv_nums("cycleCount,startTime", &[1.0, rt.start_time]);
            } else {
                #[cfg(test)]
                {
                    self.text("program");
                    self.encode_program_runtime(rt);
                }
            }
        }
        self.kv_num("rackShift", snap.rack_shift);
        self.kv_opt_num("rackSlope", snap.rack_slope);
        self.kv_arr("roadHeight", &snap.road_height);
        self.kv_arr("roadVel", &snap.road_vel);
        self.kv_map("scheduler", 9);
        let sc = snap.scheduler;
        self.kv_nums(
            "accumulator,advanceCarry,droppedTime,lastAdvance,lastFrameDt,lastSubsteps,resetCount",
            &[
                sc.accumulator,
                sc.advance_carry,
                sc.dropped_time,
                sc.last_advance,
                sc.last_frame_dt,
                sc.last_substeps as f64,
                sc.reset_count as f64,
            ],
        );
        self.kv_bool("running", sc.running);
        self.kv_num("timeScale", sc.time_scale);
        self.kv_num("setupRevision", snap.revisions.setup_revision as f64);
        self.kv_bools(
            "solverDegraded,solverFailed",
            &[snap.solver_degraded, snap.solver_failed],
        );
        self.kv_num("solverFailureSteps", snap.solver_failure_steps as f64);
        self.kv_map("state", 15);
        let st = snap.state;
        self.kv_nums(
            "qw,qx,qy,qz,vx,vy,vz",
            &[
                st.quaternion.w,
                st.quaternion.x,
                st.quaternion.y,
                st.quaternion.z,
                st.velocity.x,
                st.velocity.y,
                st.velocity.z,
            ],
        );
        self.kv_arr("wheelAngle", &st.wheel_angle);
        self.kv_arr("wheelOmega", &st.wheel_omega);
        self.kv_nums(
            "wx,wy,wz,x,y,z",
            &[
                st.omega_body.x,
                st.omega_body.y,
                st.omega_body.z,
                st.position.x,
                st.position.y,
                st.position.z,
            ],
        );
        self.kv_nums(
            "steerApplied,stepCount,t",
            &[snap.steer_applied, snap.step_count as f64, snap.t],
        );
        self.kv_map("tireState", 2);
        self.kv_arr("kappa", &snap.tire_state.kappa);
        self.kv_arr("sigmaY", &snap.tire_state.sigma_y);
        self.text("trim");
        match snap.trim.as_ref() {
            Some(t) => self.encode_trim(t),
            None => self.null(),
        }
    }
}

/// Encodes any validated sample sequence (live ring, opened replay, or 6,001-frame episode archive)
/// into deterministic `FS01RPL5` v1.1 (`formatMajor = 1, formatMinor = 1`) CBOR bytes.
#[cfg_attr(target_arch = "wasm32", inline(never))]
#[allow(clippy::too_many_arguments)]
pub fn encode_replay_samples<'a>(
    config: &RigConfigV3,
    identity: ExperimentIdentity,
    initial_input: &InputV3,
    input_events: &[InputTimelineEvent],
    initial_trim: Option<&TrimResult>,
    sample_count: usize,
    get_sample: &(dyn Fn(usize) -> Option<&'a ReplaySample> + 'a),
    app_version: &str,
    created_at: &str,
) -> ApiResult<Vec<u8>> {
    encode_replay_samples_with_minor(
        config,
        identity,
        initial_input,
        input_events,
        initial_trim,
        sample_count,
        get_sample,
        app_version,
        created_at,
        1,
    )
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
#[allow(clippy::too_many_arguments)]
fn encode_replay_samples_with_minor<'a>(
    config: &RigConfigV3,
    identity: ExperimentIdentity,
    initial_input: &InputV3,
    input_events: &[InputTimelineEvent],
    initial_trim: Option<&TrimResult>,
    sample_count: usize,
    get_sample: &(dyn Fn(usize) -> Option<&'a ReplaySample> + 'a),
    app_version: &str,
    created_at: &str,
    format_minor: u32,
) -> ApiResult<Vec<u8>> {
    let dedup_v11 = format_minor == 1;
    if sample_count == 0 || sample_count > EPISODE_REPLAY_MAX_SAMPLES {
        return Err(invalid_snap());
    }
    let phys_buf = hash_hex_buf(&identity.physics_config_hash);
    let exp_buf = hash_hex_buf(&identity.experiment_config_hash);
    let phys_hex = hex_str(&phys_buf);
    let exp_hex = hex_str(&exp_buf);

    let source = config.to_flat_v08();
    let mut scratch = new_boxed_sim(source);
    let mut eval_box = new_boxed_eval();
    let mut core_words = [0.0_f64; CORE_FRAME_SCALAR_COUNT];
    let mut ext_words = [0.0_f64; EXTENSION_FRAME_SCALAR_COUNT];

    let mut e = CborEnc::with_capacity(8 + 2048 + sample_count * 2600);
    e.out.extend_from_slice(FS01RPL5_MAGIC);
    e.map(16);
    e.kv_text("appVersion", app_version);
    e.kv_map("config", 3);
    e.text("condition");
    if encode_condition(&mut e.out, &config.condition).is_err() {
        e.fail();
    }
    e.text("setup");
    if encode_setup(&mut e.out, &config.setup).is_err() {
        e.fail();
    }
    e.text("spec");
    if encode_spec(&mut e.out, &config.spec).is_err() {
        e.fail();
    }
    e.kv_text("contract", CONTRACT_ID);
    e.kv_text("createdAt", created_at);
    e.kv_text("experimentConfigHash", exp_hex);
    e.kv_nums("formatMajor,formatMinor", &[1.0, f64::from(format_minor)]);
    e.text("initialInput");
    if encode_input(&mut e.out, initial_input).is_err() {
        e.fail();
    }
    e.text("initialTrim");
    match initial_trim {
        Some(t) => e.encode_trim(t),
        None => e.null(),
    }
    e.text("inputEvents");
    e.arr(input_events.len());
    for event in input_events {
        e.map(6);
        e.kv_nums(
            "effectiveStep,eventSeq",
            &[event.effective_step as f64, event.event_seq as f64],
        );
        e.kv_text("kind", event_kind_str(event.kind));
        e.text("resultingInput");
        if encode_input(&mut e.out, &event.resulting_input).is_err() {
            e.fail();
        }
        e.kv_num("segment", f64::from(event.segment));
        e.text("trim");
        match event.trim.as_ref() {
            Some(t) => e.encode_trim(t),
            None => e.null(),
        }
    }
    e.kv_text("physicsConfigHash", phys_hex);
    e.kv_num("sampleHz", 100.0);
    let dt = 1.0 / f64::from(identity.step_hz);
    e.text("samples");
    e.arr(sample_count);
    for idx in 0..sample_count {
        let Some(sample) = get_sample(idx) else {
            return Err(invalid_snap());
        };
        if dedup_v11 {
            let Some(resolved) =
                resolve_input_by_seq(initial_input, input_events, sample.snapshot.input_event_seq)
            else {
                return Err(invalid_snap());
            };
            if !input_bits_eq(resolved, &sample.snapshot.current_input) {
                return Err(invalid_snap());
            }
            if let Some(rt) = sample.snapshot.program.as_ref() {
                let Some(ref_prog) = resolved.program.as_ref() else {
                    return Err(invalid_snap());
                };
                if !Arc::ptr_eq(&rt.program, ref_prog) && !program_bits_eq(&rt.program, ref_prog) {
                    return Err(invalid_snap());
                }
            }
        }
        sample.snapshot.restore_fields_into(&mut scratch);
        scratch.capture_committed_with_dt_into(dt, &mut eval_box);
        write_frame_words_into(
            &scratch,
            &eval_box,
            sample.frame_seq,
            sample.snapshot.revisions,
            false,
            &mut core_words,
            &mut ext_words,
        );
        e.map(6);
        e.kv_f64_le_bytes("core", &core_words);
        e.kv_f64_le_bytes("extension", &ext_words);
        e.kv_nums(
            "frameSeq,ordinal,segment",
            &[
                sample.frame_seq as f64,
                idx as f64,
                f64::from(sample.segment),
            ],
        );
        e.text("snapshot");
        e.encode_snapshot_inner(&sample.snapshot, phys_hex, exp_hex, dedup_v11);
    }
    e.kv_nums("seed,stepHz", &[identity.seed as f64, f64::from(identity.step_hz)]);
    e.kv_text("thermalModel", THERMAL_MODEL);
    if e.err {
        Err(invalid_snap())
    } else if e.out.len() > FS01RPL5_MAX_UNCOMPRESSED_BYTES {
        Err(ApiError::msg(
            "E_REPLAY_INCOMPATIBLE",
            "encoded FS01RPL5 replay exceeds 64 MiB uncompressed limit",
        ))
    } else {
        Ok(e.out)
    }
}

// ============================================================================
// Zero-Drop-Glue Deterministic CBOR Reader & §9.4 Validator
// ============================================================================

struct CborReader<'a> {
    data: &'a [u8],
    pos: usize,
    err: u8,
}

impl<'a> CborReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self {
            data,
            pos: 0,
            err: ERR_NONE,
        }
    }

    fn fail(&mut self, code: u8) {
        if self.err == ERR_NONE {
            self.err = code;
        }
    }

    fn finish(&self) -> ApiResult<()> {
        match self.err {
            ERR_NONE => Ok(()),
            ERR_INCOMPAT => Err(incompatible()),
            _ => Err(invalid_snap()),
        }
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn take(&mut self, n: usize) -> &'a [u8] {
        if self.err != ERR_NONE {
            return &[];
        }
        match self.pos.checked_add(n) {
            Some(end) if end <= self.data.len() => {
                let s = &self.data[self.pos..end];
                self.pos = end;
                s
            }
            _ => {
                self.fail(ERR_SNAP);
                &[]
            }
        }
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn is_null(&mut self) -> bool {
        if self.err != ERR_NONE {
            return true;
        }
        match self.data.get(self.pos) {
            Some(&0xf6) => {
                self.pos += 1;
                true
            }
            Some(_) => false,
            None => {
                self.fail(ERR_SNAP);
                true
            }
        }
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn read_len(&mut self, expected_major: u8) -> usize {
        let b = self.take(1);
        if b.is_empty() {
            return 0;
        }
        let major = b[0] >> 5;
        let ai = b[0] & 31;
        if major != expected_major {
            self.fail(ERR_SNAP);
            return 0;
        }
        let (len, min_len): (u64, u64) = match ai {
            0..=23 => (u64::from(ai), 0),
            24 => (self.take(1).first().map_or(0, |&v| u64::from(v)), 24),
            25 => {
                let s = self.take(2);
                (
                    if s.len() == 2 {
                        u64::from(u16::from_be_bytes([s[0], s[1]]))
                    } else {
                        0
                    },
                    u64::from(u8::MAX) + 1,
                )
            }
            26 => {
                let s = self.take(4);
                (
                    if s.len() == 4 {
                        u64::from(u32::from_be_bytes([s[0], s[1], s[2], s[3]]))
                    } else {
                        0
                    },
                    u64::from(u16::MAX) + 1,
                )
            }
            27 => {
                let s = self.take(8);
                (
                    if s.len() == 8 {
                        u64::from_be_bytes([s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]])
                    } else {
                        0
                    },
                    u64::from(u32::MAX) + 1,
                )
            }
            _ => {
                self.fail(ERR_SNAP);
                return 0;
            }
        };
        if len < min_len {
            self.fail(ERR_SNAP);
            return 0;
        }
        match usize::try_from(len) {
            Ok(v) => v,
            Err(_) => {
                self.fail(ERR_SNAP);
                0
            }
        }
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn map_len(&mut self, expected: usize) {
        if self.read_len(5) != expected {
            self.fail(ERR_SNAP);
        }
    }

    fn arr_len(&mut self) -> usize {
        self.read_len(4)
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn text(&mut self) -> &'a str {
        let len = self.read_len(3);
        let bytes = self.take(len);
        match core::str::from_utf8(bytes) {
            Ok(s) => s,
            Err(_) => {
                self.fail(ERR_SNAP);
                ""
            }
        }
    }

    fn bytes(&mut self) -> &'a [u8] {
        let len = self.read_len(2);
        self.take(len)
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn expect_key_bytes(&mut self, key: &[u8]) {
        let len = self.read_len(3);
        let got = self.take(len);
        if got != key {
            self.fail(ERR_SNAP);
        }
    }

    fn expect_key(&mut self, key: &str) {
        self.expect_key_bytes(key.as_bytes());
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn try_consume_key(&mut self, key: &str) -> bool {
        if self.err != ERR_NONE {
            return false;
        }
        let kb = key.as_bytes();
        debug_assert!(kb.len() <= 23);
        let hdr = (3_u8 << 5) | (kb.len() as u8);
        let end = self.pos.saturating_add(1 + kb.len());
        if end <= self.data.len()
            && self.data[self.pos] == hdr
            && &self.data[self.pos + 1..end] == kb
        {
            self.pos = end;
            true
        } else {
            false
        }
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn expect_map(&mut self, key: &str, expected: usize) {
        self.expect_key(key);
        self.map_len(expected);
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn bool(&mut self) -> bool {
        let b = self.take(1);
        match b.first() {
            Some(&0xf4) => false,
            Some(&0xf5) => true,
            _ => {
                self.fail(ERR_SNAP);
                false
            }
        }
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn f64_raw(&mut self, allow_pos_inf: bool) -> f64 {
        let h = self.take(1);
        if h.first() != Some(&0xfb) {
            self.fail(ERR_SNAP);
            return 0.0;
        }
        let s = self.take(8);
        if s.len() != 8 {
            return 0.0;
        }
        let v = f64::from_be_bytes([s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]]);
        if v.is_nan() || v == f64::NEG_INFINITY || (!allow_pos_inf && !v.is_finite()) {
            self.fail(ERR_SNAP);
            return 0.0;
        }
        v
    }

    fn f64(&mut self) -> f64 {
        self.f64_raw(false)
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn checked_u64(&mut self, v: f64) -> u64 {
        if v < 0.0 || v.fract() != 0.0 || v > MAX_SAFE_SEED as f64 {
            self.fail(ERR_SNAP);
            return 0;
        }
        v as u64
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn checked_u32(&mut self, v: f64) -> u32 {
        match u32::try_from(self.checked_u64(v)) {
            Ok(n) => n,
            Err(_) => {
                self.fail(ERR_SNAP);
                0
            }
        }
    }

    fn checked_usize(&mut self, v: f64) -> usize {
        self.checked_u32(v) as usize
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn kv_f64(&mut self, k: &str) -> f64 {
        self.expect_key(k);
        self.f64()
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn kv_bool(&mut self, k: &str) -> bool {
        self.expect_key(k);
        self.bool()
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn kv_text(&mut self, k: &str) -> &'a str {
        self.expect_key(k);
        self.text()
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn kv_opt_text(&mut self, k: &str) -> Option<&'a str> {
        self.expect_key(k);
        if self.is_null() {
            None
        } else {
            Some(self.text())
        }
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn kv_opt_f64(&mut self, k: &str) -> Option<f64> {
        self.expect_key(k);
        if self.is_null() {
            None
        } else {
            Some(self.f64())
        }
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn kv_f64s(&mut self, keys_csv: &str, out: &mut [f64]) {
        for (slot, k) in out.iter_mut().zip(keys_csv.as_bytes().split(|&b| b == b',')) {
            self.expect_key_bytes(k);
            *slot = self.f64();
        }
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn kv_bools(&mut self, keys_csv: &str, out: &mut [bool]) {
        for (slot, k) in out.iter_mut().zip(keys_csv.as_bytes().split(|&b| b == b',')) {
            self.expect_key_bytes(k);
            *slot = self.bool();
        }
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn kv_arr(&mut self, k: &str, out: &mut [f64]) {
        self.expect_key(k);
        if self.arr_len() != out.len() {
            self.fail(ERR_SNAP);
            return;
        }
        for slot in out {
            *slot = self.f64();
        }
    }

    #[cfg(test)]
    const MAX_SKIP_DEPTH: u8 = 32;

    #[cfg(test)]
    fn skip_val(&mut self) {
        self.skip_val_depth(0);
    }

    #[cfg(test)]
    fn skip_val_depth(&mut self, depth: u8) {
        if self.err != ERR_NONE {
            return;
        }
        if depth >= Self::MAX_SKIP_DEPTH {
            self.fail(ERR_SNAP);
            return;
        }
        let h = self.take(1);
        if h.is_empty() {
            return;
        }
        let major = h[0] >> 5;
        let ai = h[0] & 31;
        if major == 7 {
            match ai {
                20..=22 => {}
                27 => {
                    self.pos -= 1;
                    let _ = self.f64();
                }
                _ => self.fail(ERR_SNAP),
            }
            return;
        }
        self.pos -= 1;
        let n = self.read_len(major);
        if self.err != ERR_NONE {
            return;
        }
        match major {
            2 => {
                let _ = self.take(n);
            }
            3 => {
                let s = self.take(n);
                if core::str::from_utf8(s).is_err() {
                    self.fail(ERR_SNAP);
                }
            }
            4 => {
                for _ in 0..n {
                    self.skip_val_depth(depth + 1);
                    if self.err != ERR_NONE {
                        break;
                    }
                }
            }
            5 => {
                let mut prev_key: Option<&[u8]> = None;
                for _ in 0..n {
                    let klen = self.read_len(3);
                    let k = self.take(klen);
                    if self.err != ERR_NONE
                        || core::str::from_utf8(k).is_err()
                        || prev_key.is_some_and(|p| p >= k)
                    {
                        self.fail(ERR_SNAP);
                        break;
                    }
                    prev_key = Some(k);
                    self.skip_val_depth(depth + 1);
                    if self.err != ERR_NONE {
                        break;
                    }
                }
            }
            _ => self.fail(ERR_SNAP),
        }
    }

    fn parse_enum<T: Copy>(&mut self, opt: Option<T>, fallback: T) -> T {
        match opt {
            Some(v) => v,
            None => {
                self.fail(ERR_SNAP);
                fallback
            }
        }
    }
}

fn lookup_str<T: Copy>(s: &str, table: &[(&str, T)]) -> Option<T> {
    for &(k, v) in table {
        if s == k {
            return Some(v);
        }
    }
    None
}

fn parse_trim_reason(s: &str) -> Option<TrimReason> {
    lookup_str(
        s,
        &[
            ("power", TrimReason::Power),
            ("traction", TrimReason::Traction),
            ("grip", TrimReason::Grip),
            ("steer", TrimReason::Steer),
            ("lift", TrimReason::Lift),
            ("speed", TrimReason::Speed),
            ("unsupported", TrimReason::Unsupported),
            ("residual", TrimReason::Residual),
        ],
    )
}

fn parse_contact_reason(s: &str) -> Option<ContactReason> {
    lookup_str(
        s,
        &[
            ("speed", ContactReason::Speed),
            ("yaw", ContactReason::Yaw),
            ("slip", ContactReason::Slip),
            ("drive", ContactReason::Drive),
            ("wheel", ContactReason::Wheel),
            ("lift", ContactReason::Lift),
            ("demand", ContactReason::Demand),
            ("cruise", ContactReason::Cruise),
            ("corner", ContactReason::Corner),
        ],
    )
}

fn parse_event_kind(s: &str) -> Option<InputEventKind> {
    lookup_str(
        s,
        &[
            ("input", InputEventKind::Input),
            ("stopExcitation", InputEventKind::StopExcitation),
            ("reset", InputEventKind::Reset),
            ("resetLoop", InputEventKind::ResetLoop),
            ("trimApply", InputEventKind::TrimApply),
        ],
    )
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn decode_spec(r: &mut CborReader<'_>) -> SpecV3 {
    r.map_len(13);
    let mut a = [0.0; 2];
    r.kv_f64s("aeroRefCdA,aeroRefClA", &mut a);
    let cp_s = r.kv_text("chassisPreset");
    let chassis_preset = r.parse_enum(ChassisPreset::from_str(cp_s), ChassisPreset::Modern);
    let mut b = [0.0; 10];
    r.kv_f64s(
        "dryMass,inertiaScale,maxBrakeTorque,maxDriveTorque,tireWidthF,tireWidthR,trackFront,trackRear,wheelRadius,wheelbase",
        &mut b,
    );
    let spec = SpecV3 {
        chassis_preset,
        wheelbase: b[9],
        track_front: b[6],
        track_rear: b[7],
        wheel_radius: b[8],
        tire_width_f: b[4],
        tire_width_r: b[5],
        dry_mass: b[0],
        inertia_scale: b[1],
        max_drive_torque: b[3],
        max_brake_torque: b[2],
        aero_ref_cl_a: a[1],
        aero_ref_cd_a: a[0],
    };
    if !spec_v3_is_valid(&spec) {
        r.fail(ERR_SNAP);
    }
    spec
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn decode_setup(r: &mut CborReader<'_>) -> SetupV3 {
    r.map_len(18);
    let mut a = [0.0; 15];
    r.kv_f64s(
        "aeroBalance,aeroLevel,arbFront,arbRear,brakeBias,bumpStopGapF,bumpStopGapR,cgHeight,cgLateral,dampingF,dampingR,frontWeightPct,fuelMass,rideHeightF,rideHeightR",
        &mut a,
    );
    let tc_s = r.kv_text("tireCompound");
    let tire_compound = r.parse_enum(TireCompound::from_str(tc_s), TireCompound::C3);
    let mut b = [0.0; 2];
    r.kv_f64s("wheelRateF,wheelRateR", &mut b);
    let setup = SetupV3 {
        fuel_mass: a[12],
        front_weight_pct: a[11],
        cg_height: a[7],
        cg_lateral: a[8],
        wheel_rate_f: b[0],
        wheel_rate_r: b[1],
        damping_f: a[9],
        damping_r: a[10],
        arb_front: a[2],
        arb_rear: a[3],
        ride_height_f: a[13],
        ride_height_r: a[14],
        bump_stop_gap_f: a[5],
        bump_stop_gap_r: a[6],
        brake_bias: a[4],
        aero_level: a[1],
        aero_balance: a[0],
        tire_compound,
    };
    if !setup_v3_is_valid(&setup) {
        r.fail(ERR_SNAP);
    }
    setup
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn decode_condition(r: &mut CborReader<'_>) -> ConditionV3 {
    r.map_len(9);
    let bank = r.kv_f64("bank");
    let reg_s = r.kv_text("regime");
    let regime = r.parse_enum(Regime::from_str(reg_s), Regime::Static);
    let slope = r.kv_f64("slope");
    let speed_hold = r.kv_bool("speedHold");
    let mut a = [0.0; 4];
    r.kv_f64s("speedKph,surfaceGrip,targetLatG,turnRadiusM", &mut a);
    let ven_s = r.kv_text("venue");
    let venue = r.parse_enum(Venue::from_str(ven_s), Venue::Rig);
    let condition = ConditionV3 {
        venue,
        regime,
        speed_kph: a[0],
        speed_hold,
        target_lat_g: a[2],
        turn_radius_m: a[3],
        slope,
        bank,
        surface_grip: a[1],
    };
    if !condition_v3_is_valid(&condition) {
        r.fail(ERR_SNAP);
    }
    condition
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn decode_params_inner(r: &mut CborReader<'_>, require_impulse: bool) -> (ExcitationParams, bool) {
    let n = r.read_len(5);
    let has_impulse = if require_impulse {
        if n != 15 {
            r.fail(ERR_SNAP);
        }
        true
    } else {
        match n {
            15 => true,
            14 => false,
            _ => {
                r.fail(ERR_SNAP);
                true
            }
        }
    };
    let mut a = [0.0; 6];
    r.kv_f64s("amplitudeMm,brakePeak,cycles,fEndHz,fStartHz,freqHz", &mut a);
    let impulse_kind = if has_impulse {
        r.kv_opt_text("impulseKind")
            .map(|s| r.parse_enum(ImpulseKind::from_str(s), ImpulseKind::Heave))
    } else {
        None
    };
    let mut b = [0.0; 2];
    r.kv_f64s("pulseLengthM,scale", &mut b);
    let side_s = r.kv_text("side");
    let side = r.parse_enum(ExcitationSide::from_str(side_s), ExcitationSide::Left);
    let speed_hold = r.kv_bool("speedHold");
    let mut c = [0.0; 4];
    r.kv_f64s("speedKph,steerDeg,sweepDuration,throttlePeak", &mut c);
    (
        ExcitationParams {
            amplitude_mm: a[0],
            speed_kph: c[0],
            pulse_length_m: b[0],
            side,
            freq_hz: a[5],
            cycles: a[2],
            f_start_hz: a[4],
            f_end_hz: a[3],
            sweep_duration: c[2],
            impulse_kind,
            scale: b[1],
            steer_deg: c[1],
            throttle_peak: c[3],
            brake_peak: a[1],
            speed_hold,
        },
        has_impulse,
    )
}

fn decode_params(r: &mut CborReader<'_>) -> ExcitationParams {
    decode_params_inner(r, true).0
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn decode_exc_spec(r: &mut CborReader<'_>) -> ExcitationSpec {
    r.map_len(7);
    let mut cd = [0.0; 2];
    r.kv_f64s("cycleCount,duration", &mut cd);
    let cycle_count = r.checked_u32(cd[0]);
    let duration = cd[1];
    let k_s = r.kv_text("kind");
    let kind = r.parse_enum(ExcitationKind::from_str(k_s), ExcitationKind::KerbStrike);
    let r#loop = r.kv_bool("loop");
    let lm_s = r.kv_text("loopMode");
    let loop_mode = r.parse_enum(LoopMode::from_str(lm_s), LoopMode::Continuous);
    r.expect_key("params");
    let params = decode_params(r);
    let start_time = r.kv_f64("startTime");
    let spec = ExcitationSpec {
        kind,
        start_time,
        duration,
        r#loop,
        loop_mode,
        cycle_count,
        params,
    };
    if !spec_is_valid(&spec) {
        r.fail(ERR_SNAP);
    }
    spec
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn decode_curve(r: &mut CborReader<'_>) -> fs01_physics::curve::PiecewiseCurveV1 {
    use fs01_physics::curve::{
        CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1, PiecewiseCurveV1, MAX_CURVE_KEYFRAMES,
    };
    let fallback = || PiecewiseCurveV1::linear(0.0, 0.0, 1.0, 0.0);
    let n = r.read_len(5);
    if r.err != ERR_NONE || (n != 2 && n != 3) {
        r.fail(ERR_SNAP);
        return fallback();
    }
    let clamp_outside = if n == 3 {
        Some(r.kv_bool("clampOutside"))
    } else {
        None
    };
    r.expect_key("keyframes");
    let kf_len = r.arr_len();
    if r.err != ERR_NONE || !(2..=MAX_CURVE_KEYFRAMES).contains(&kf_len) {
        r.fail(ERR_SNAP);
        return fallback();
    }
    let mut keyframes = Vec::with_capacity(kf_len);
    for _ in 0..kf_len {
        r.map_len(2);
        let x = r.kv_f64("x");
        let y = r.kv_f64("y");
        if r.err != ERR_NONE {
            return fallback();
        }
        keyframes.push(CurveKeyframeV1 { x, y });
    }
    r.expect_key("segments");
    let seg_len = r.arr_len();
    if r.err != ERR_NONE || seg_len != kf_len - 1 {
        r.fail(ERR_SNAP);
        return fallback();
    }
    let mut segments = Vec::with_capacity(seg_len);
    for _ in 0..seg_len {
        let sn = r.read_len(5);
        if r.err != ERR_NONE || sn == 0 || sn > 5 {
            r.fail(ERR_SNAP);
            return fallback();
        }
        let mut kind = CurveSegmentKind::Linear;
        let mut amplitude = None;
        let mut cycles = None;
        let mut freq_start = None;
        let mut freq_end = None;
        let mut seen_kind = false;
        let mut prev_key: Option<&str> = None;
        for _ in 0..sn {
            let k = r.text();
            if r.err != ERR_NONE || prev_key.is_some_and(|p| p >= k) {
                r.fail(ERR_SNAP);
                return fallback();
            }
            prev_key = Some(k);
            match k {
                "amplitude" => amplitude = Some(r.f64()),
                "cycles" => cycles = Some(r.f64()),
                "freqEnd" => freq_end = Some(r.f64()),
                "freqStart" => freq_start = Some(r.f64()),
                "kind" => {
                    let ks = r.text();
                    kind = r.parse_enum(CurveSegmentKind::from_str(ks), CurveSegmentKind::Linear);
                    seen_kind = true;
                }
                _ => {
                    r.fail(ERR_SNAP);
                    return fallback();
                }
            }
            if r.err != ERR_NONE {
                return fallback();
            }
        }
        if !seen_kind {
            r.fail(ERR_SNAP);
            return fallback();
        }
        segments.push(CurveSegmentV1 {
            kind,
            amplitude,
            cycles,
            freq_start,
            freq_end,
        });
    }
    PiecewiseCurveV1 {
        keyframes,
        segments,
        clamp_outside,
    }
}

fn decode_opt_curve(r: &mut CborReader<'_>) -> Option<fs01_physics::curve::PiecewiseCurveV1> {
    if r.is_null() {
        None
    } else {
        Some(decode_curve(r))
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn decode_program(r: &mut CborReader<'_>) -> ExcitationProgramV1 {
    use fs01_physics::curve::{
        AeroDisturbanceChannelV1, DecoupledGripChannelV1, DriverInputChannelV1, ExcitationDomain,
        ExcitationProgramV1, RoadHeightChannelV1, WheelDispatchMode,
    };
    r.map_len(9);
    r.expect_key("aero");
    let aero = if r.is_null() {
        None
    } else {
        r.map_len(2);
        r.expect_key("clScale");
        let cl_scale = decode_opt_curve(r);
        r.expect_key("copDeltaPct");
        let cop_delta_pct = decode_opt_curve(r);
        Some(AeroDisturbanceChannelV1 {
            cl_scale,
            cop_delta_pct,
        })
    };
    let dom_s = r.kv_text("domain");
    let domain = r.parse_enum(ExcitationDomain::from_str(dom_s), ExcitationDomain::TimeT);
    r.expect_key("driver");
    let driver = if r.is_null() {
        None
    } else {
        r.map_len(3);
        r.expect_key("brake");
        let brake = decode_opt_curve(r);
        r.expect_key("steerDeg");
        let steer_deg = decode_opt_curve(r);
        r.expect_key("throttle");
        let throttle = decode_opt_curve(r);
        Some(DriverInputChannelV1 {
            steer_deg,
            throttle,
            brake,
        })
    };
    r.expect_key("grip");
    let grip = if r.is_null() {
        None
    } else {
        let gn = r.read_len(5);
        if gn != 1 && gn != 2 {
            r.fail(ERR_SNAP);
        }
        r.expect_key("corners");
        let clen = r.arr_len();
        if clen != 4 {
            r.fail(ERR_SNAP);
        }
        let corners = [
            decode_opt_curve(r),
            decode_opt_curve(r),
            decode_opt_curve(r),
            decode_opt_curve(r),
        ];
        let dispatch_mode = if gn == 2 {
            let ds = r.kv_text("dispatchMode");
            Some(r.parse_enum(WheelDispatchMode::from_str(ds), WheelDispatchMode::All))
        } else {
            None
        };
        Some(DecoupledGripChannelV1 {
            dispatch_mode,
            corners,
        })
    };
    r.expect_key("road");
    let road = if r.is_null() {
        None
    } else {
        let rn = r.read_len(5);
        if rn != 1 && rn != 2 {
            r.fail(ERR_SNAP);
        }
        r.expect_key("corners");
        let clen = r.arr_len();
        if clen != 4 {
            r.fail(ERR_SNAP);
        }
        let corners = [
            decode_opt_curve(r),
            decode_opt_curve(r),
            decode_opt_curve(r),
            decode_opt_curve(r),
        ];
        let dispatch_mode = if rn == 2 {
            let ds = r.kv_text("dispatchMode");
            Some(r.parse_enum(WheelDispatchMode::from_str(ds), WheelDispatchMode::All))
        } else {
            None
        };
        Some(RoadHeightChannelV1 {
            dispatch_mode,
            corners,
        })
    };
    let span = r.kv_f64("span");
    r.expect_key("startTime");
    let start_time = if r.is_null() { None } else { Some(r.f64()) };
    let tail_duration_s = r.kv_f64("tailDurationS");
    let version_f = r.kv_f64("version");
    let version = r.checked_u32(version_f);
    ExcitationProgramV1 {
        version,
        domain,
        start_time,
        span,
        tail_duration_s,
        road,
        grip,
        aero,
        driver,
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn decode_input(r: &mut CborReader<'_>) -> InputV3 {
    let n = r.read_len(5);
    if n != 6 && n != 7 {
        r.fail(ERR_SNAP);
        return InputV3::default();
    }
    let brake = r.kv_f64("brake");
    r.expect_key("excitation");
    let excitation = if r.is_null() {
        None
    } else {
        Some(decode_exc_spec(r))
    };
    let excitation_loop = r.kv_bool("excitationLoop");
    let program = if n == 7 {
        r.expect_key("program");
        if r.is_null() {
            None
        } else {
            Some(Arc::new(decode_program(r)))
        }
    } else {
        None
    };
    let steer_deg = r.kv_f64("steerDeg");
    let steer_hold = r.kv_bool("steerHold");
    let throttle = r.kv_f64("throttle");
    let input = InputV3 {
        steer_deg,
        steer_hold,
        throttle,
        brake,
        excitation_loop,
        excitation,
        program,
    };
    if !input_is_valid(&input) {
        r.fail(ERR_SNAP);
    }
    input
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn decode_trim(r: &mut CborReader<'_>) -> TrimResult {
    r.map_len(17);
    let achieved_lat_g = r.kv_f64("achievedLatG");
    r.expect_map("aero", 5);
    let mut aero = [0.0; 5];
    r.kv_f64s(
        "downforceFrontEqN,downforceN,downforceRearEqN,dragN,xCoP",
        &mut aero,
    );
    let mut bf = [false; 2];
    r.kv_bools("bottomed,feasible", &mut bf);
    let (bottomed, feasible) = (bf[0], bf[1]);
    let iter_f = r.kv_f64("iterations");
    let iterations = r.checked_u32(iter_f);
    let limit_axle = match r.kv_opt_text("limitAxle") {
        None => None,
        Some("front") => Some(Axle::Front),
        Some("rear") => Some(Axle::Rear),
        Some(_) => {
            r.fail(ERR_SNAP);
            None
        }
    };
    let label_s = r.kv_text("limitLabel");
    let limit_label = match TrimLabel::try_from_str(label_s) {
        Ok(l) => l,
        Err(_) => {
            r.fail(ERR_SNAP);
            TrimLabel::empty()
        }
    };
    let max_lat_g = r.kv_f64("maxLatG");
    let reason = r
        .kv_opt_text("reason")
        .map(|s| r.parse_enum(parse_trim_reason(s), TrimReason::Residual));
    let reg_s = r.kv_text("regime");
    let regime = r.parse_enum(Regime::from_str(reg_s), Regime::Static);
    r.expect_key("residual");
    let residual = r.f64_raw(true);
    r.expect_map("rideHeightMm", 2);
    let mut rh = [0.0; 2];
    r.kv_f64s("front,rear", &mut rh);
    let mut scalars = [0.0; 3];
    r.kv_f64s("speedKph,targetLatG,turnRadiusM", &mut scalars);
    r.expect_map("u0", 4);
    let mut u0 = [0.0; 4];
    r.kv_f64s("brake,rackShift,steerDeg,throttle", &mut u0);
    r.expect_map("x0", 9);
    let mut x0a = [0.0; 3];
    r.kv_f64s("betaDeg,betaRad,heave", &mut x0a);
    let mut kappa = [0.0; 4];
    r.kv_arr("kappa", &mut kappa);
    let mut x0b = [0.0; 2];
    r.kv_f64s("pitch,roll", &mut x0b);
    let mut sigma_y = [0.0; 4];
    r.kv_arr("sigmaY", &mut sigma_y);
    let mut wheel_omega = [0.0; 4];
    r.kv_arr("wheelOmega", &mut wheel_omega);
    let yaw_rate = r.kv_f64("yawRate");
    TrimResult {
        regime,
        feasible,
        reason,
        limit_axle,
        limit_label,
        speed_kph: scalars[0],
        target_lat_g: scalars[1],
        achieved_lat_g,
        max_lat_g,
        turn_radius_m: scalars[2],
        u0: TrimControl {
            steer_deg: u0[2],
            throttle: u0[3],
            brake: u0[0],
            rack_shift: u0[1],
        },
        x0: TrimState {
            heave: x0a[2],
            pitch: x0b[0],
            roll: x0b[1],
            beta_rad: x0a[1],
            beta_deg: x0a[0],
            yaw_rate,
            wheel_omega,
            kappa,
            sigma_y,
        },
        aero: TrimAero {
            downforce_n: aero[1],
            drag_n: aero[3],
            downforce_front_eq_n: aero[0],
            downforce_rear_eq_n: aero[2],
            x_co_p: aero[4],
        },
        ride_height_mm: fs01_physics::static_solver::Pair {
            front: rh[0],
            rear: rh[1],
        },
        bottomed,
        residual,
        iterations,
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn decode_excitation_runtime(r: &mut CborReader<'_>) -> ExcitationRuntime {
    r.map_len(16);
    let category = r.kv_text("category");
    let cc_f = r.kv_f64("cycleCount");
    let cycle_count = r.checked_u32(cc_f);
    if let Some(s) = r.kv_opt_text("defaultRegime") {
        let _ = r.parse_enum(Regime::from_str(s), Regime::Static);
    }
    let _ = r.kv_bool("defaultSpeedHold");
    let dsk = r.kv_f64("defaultSpeedKph");
    if !(0.0..=340.0).contains(&dsk) {
        r.fail(ERR_SNAP);
    }
    if let Some(s) = r.kv_opt_text("defaultVenue") {
        let _ = r.parse_enum(Venue::from_str(s), Venue::Rig);
    }
    let duration = r.kv_f64("duration");
    r.expect_map("initParams", 5);
    if let Some(v) = r.kv_opt_f64("cycleCount") {
        if r.checked_u32(v) < 1 {
            r.fail(ERR_SNAP);
        }
    }
    let init_dur = r.kv_opt_f64("duration");
    if init_dur.is_some_and(|d| d < 0.05) {
        r.fail(ERR_SNAP);
    }
    r.expect_key("loop");
    if !r.is_null() {
        let _ = r.bool();
    }
    if let Some(s) = r.kv_opt_text("loopMode") {
        let _ = r.parse_enum(LoopMode::from_str(s), LoopMode::Continuous);
    }
    r.expect_key("params");
    let (init_params, init_has_impulse) = decode_params_inner(r, false);
    let k_s = r.kv_text("kind");
    let kind = r.parse_enum(ExcitationKind::from_str(k_s), ExcitationKind::KerbStrike);
    let _ = r.kv_text("label");
    let r#loop = r.kv_bool("loop");
    let lm_s = r.kv_text("loopMode");
    let loop_mode = r.parse_enum(LoopMode::from_str(lm_s), LoopMode::Continuous);
    r.expect_key("params");
    let params = decode_params(r);
    let mut st_td = [0.0; 2];
    r.kv_f64s("startTime,tailDuration", &mut st_td);
    let tail_entered = r.kv_bool("tailEntered");

    let expected_cat = match excitation::category(kind) {
        ExcitationCategory::Road => "road",
        ExcitationCategory::Impulse => "impulse",
        ExcitationCategory::Maneuver => "maneuver",
    };
    let spec = ExcitationSpec {
        kind,
        start_time: st_td[0],
        duration,
        r#loop,
        loop_mode,
        cycle_count,
        params,
    };
    if category != expected_cat
        || (st_td[1] - excitation::tail_duration(kind)).abs() > 1e-12
        || !spec_is_valid(&spec)
        || !excitation_params_is_valid(&init_params, init_dur.unwrap_or(duration))
        || (init_has_impulse && init_params.impulse_kind != kind.impulse_kind())
    {
        r.fail(ERR_SNAP);
    }
    ExcitationRuntime {
        spec,
        impulse: None,
        tail_entered,
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn decode_program_runtime(
    r: &mut CborReader<'_>,
    source: &FlatStateV08,
    cache: &mut Option<ProgramRuntime>,
) -> ProgramRuntime {
    r.map_len(4);
    let active_duration_s = r.kv_f64("activeDurationS");
    r.expect_key("program");
    let program = decode_program(r);
    let mut st_td = [0.0; 2];
    r.kv_f64s("startTime,tailDurationS", &mut st_td);
    let start_time = st_td[0];
    let tail_duration_s = st_td[1];
    if r.err != ERR_NONE
        || !program.is_valid()
        || !start_time.is_finite()
        || start_time < 0.0
        || !active_duration_s.is_finite()
        || active_duration_s < 0.0
        || !tail_duration_s.is_finite()
        || tail_duration_s < 0.0
    {
        r.fail(ERR_SNAP);
        return ProgramRuntime {
            program: Arc::new(program),
            start_time: 0.0,
            active_duration_s: 0.0,
            tail_duration_s: 0.0,
            distance_map: None,
        };
    }
    let runtime = if let Some(prev) = cache
        .as_ref()
        .filter(|prev| program_bits_eq(&prev.program, &program))
    {
        ProgramRuntime {
            program: prev.program.clone(),
            start_time: prev
                .program
                .start_time
                .filter(|t| t.is_finite() && *t >= 0.0)
                .unwrap_or(start_time),
            active_duration_s: prev.active_duration_s,
            tail_duration_s: prev.tail_duration_s,
            distance_map: prev.distance_map.clone(),
        }
    } else {
        let rt = ProgramRuntime::new(Arc::new(program), source, start_time);
        *cache = Some(rt.clone());
        rt
    };
    if (runtime.start_time - start_time).abs() > 1e-12
        || (runtime.active_duration_s - active_duration_s).abs() > 1e-9
        || (runtime.tail_duration_s - tail_duration_s).abs() > 1e-12
    {
        r.fail(ERR_SNAP);
    }
    runtime
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn decode_program_state_v11(
    r: &mut CborReader<'_>,
    source: &FlatStateV08,
    input_program: Option<&Arc<ExcitationProgramV1>>,
    cache: &mut Option<ProgramRuntime>,
) -> Option<ProgramRuntime> {
    if r.is_null() {
        return None;
    }
    r.map_len(3);
    let active = r.kv_bool("active");
    let mut cs = [0.0; 2];
    r.kv_f64s("cycleCount,startTime", &mut cs);
    let _cycle_count = r.checked_u32(cs[0]);
    let start_time = cs[1];
    if r.err != ERR_NONE || !start_time.is_finite() || start_time < 0.0 {
        r.fail(ERR_SNAP);
        return None;
    }
    if !active {
        return None;
    }
    let Some(prog) = input_program else {
        r.fail(ERR_SNAP);
        return None;
    };
    if !prog.is_valid() {
        r.fail(ERR_SNAP);
        return None;
    }
    let runtime = if let Some(prev) = cache
        .as_ref()
        .filter(|prev| Arc::ptr_eq(&prev.program, prog) || program_bits_eq(&prev.program, prog))
    {
        ProgramRuntime {
            program: prev.program.clone(),
            start_time: prev
                .program
                .start_time
                .filter(|t| t.is_finite() && *t >= 0.0)
                .unwrap_or(start_time),
            active_duration_s: prev.active_duration_s,
            tail_duration_s: prev.tail_duration_s,
            distance_map: prev.distance_map.clone(),
        }
    } else {
        let rt = ProgramRuntime::new(prog.clone(), source, start_time);
        *cache = Some(rt.clone());
        rt
    };
    if (runtime.start_time - start_time).abs() > 1e-12 {
        r.fail(ERR_SNAP);
        return None;
    }
    Some(runtime)
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
#[allow(clippy::too_many_arguments)]
fn decode_snapshot_into(
    r: &mut CborReader<'_>,
    out: &mut ReplaySnapshot,
    phys_hex: &str,
    exp_hex: &str,
    format_minor: u32,
    initial_input: &InputV3,
    input_events: &[InputTimelineEvent],
    program_cache: &mut Option<ProgramRuntime>,
) {
    let dedup_v11 = format_minor == 1;
    let base_keys = if dedup_v11 { 29 } else { 30 };
    let map_len = r.read_len(5);
    if !(base_keys..=(base_keys + 2)).contains(&map_len) {
        r.fail(ERR_SNAP);
        return;
    }
    let mut optional_keys_seen = 0_usize;
    r.kv_arr("brakeDiscTempC", &mut out.brake_disc_temp_c);
    r.expect_map("contact", 9);
    let branch_str = r.kv_text("branch");
    let mut cdl = [0.0; 3];
    r.kv_f64s("changes,dwell,lastChangeStep", &mut cdl);
    out.contact.changes = r.checked_usize(cdl[0]);
    out.contact.dwell = r.checked_usize(cdl[1]);
    out.contact.last_change_step = r.checked_usize(cdl[2]);
    let mode = match r.kv_text("mode") {
        "HOLD" => ContactMode::Hold,
        "SLIP" => ContactMode::Slip,
        _ => {
            r.fail(ERR_SNAP);
            ContactMode::Hold
        }
    };
    out.contact.mode = mode;
    out.contact.branch = match (mode, branch_str) {
        (ContactMode::Hold, "HOLD") | (ContactMode::Slip, "SLIP") => ContactBranch::Parking,
        (ContactMode::Slip, "TIRE_DYNAMIC") => ContactBranch::Tire,
        _ => {
            r.fail(ERR_SNAP);
            ContactBranch::Parking
        }
    };
    out.contact.reason = r
        .kv_opt_text("reason")
        .map(|s| r.parse_enum(parse_contact_reason(s), ContactReason::Speed));
    let mut cs = [0.0; 3];
    r.kv_f64s("since,slipSpeed,usage", &mut cs);
    out.contact.since = cs[0];
    out.contact.slip_speed = cs[1];
    out.contact.usage = cs[2];

    r.expect_key("cornerRatio");
    if r.arr_len() != 4 {
        r.fail(ERR_SNAP);
    }
    for slot in &mut out.corner_ratio {
        *slot = if r.is_null() { None } else { Some(r.f64()) };
    }

    r.expect_key("cornerSeed");
    if r.arr_len() != 4 {
        r.fail(ERR_SNAP);
    }
    for slot in &mut out.corner_seed {
        *slot = if r.is_null() {
            None
        } else {
            r.map_len(4);
            let mut s = [0.0; 4];
            r.kv_f64s("rockerAngle,spin,thL,thU", &mut s);
            Some(CornerSeed {
                th_l: s[2],
                th_u: s[3],
                spin: s[1],
                rocker_angle: s[0],
            })
        };
    }

    if !dedup_v11 {
        r.expect_key("currentInput");
        out.current_input = decode_input(r);
    }
    r.expect_map("driverInput", 2);
    let mut di = [0.0; 2];
    r.kv_f64s("brake,throttle", &mut di);
    out.driver_input = DriverInput {
        throttle: di[1],
        brake: di[0],
    };

    r.expect_key("excitation");
    out.excitation = if r.is_null() {
        None
    } else {
        Some(decode_excitation_runtime(r))
    };
    if r.kv_text("experimentConfigHash") != exp_hex {
        r.fail(ERR_INCOMPAT);
    }
    r.expect_map("flags", 5);
    let mut fl = [false; 5];
    r.kv_bools("boundary,finite,holding,recovered,sliding", &mut fl);
    out.flags = Flags {
        boundary: fl[0],
        finite: fl[1],
        holding: fl[2],
        recovered: fl[3],
        sliding: fl[4],
    };
    out.full_speed_rig = if r.try_consume_key("fullSpeedRig") {
        optional_keys_seen += 1;
        r.bool()
    } else {
        false
    };
    let gr_f = r.kv_f64("geometryRevision");
    out.revisions.geometry_revision = r.checked_u64(gr_f);
    r.expect_key("impulse");
    out.impulse = if r.is_null() {
        None
    } else {
        r.map_len(6);
        let at_cg = r.kv_bool("atCg");
        let mut force_road = [0.0; 3];
        r.kv_arr("forceRoad", &mut force_road);
        let ik_s = r.kv_text("kind");
        let kind = r.parse_enum(ImpulseKind::from_str(ik_s), ImpulseKind::Heave);
        let _ = r.kv_text("label");
        let mut offset = [0.0; 3];
        r.kv_arr("offset", &mut offset);
        let until = r.kv_f64("until");
        Some(ImpulseState {
            kind,
            force_road,
            at_cg,
            offset,
            until,
        })
    };
    if let Some(rt) = out.excitation.as_mut() {
        rt.impulse = out.impulse;
    } else if out.impulse.is_some() {
        r.fail(ERR_SNAP);
    }
    let ies_f = r.kv_f64("inputEventSeq");
    out.input_event_seq = r.checked_u64(ies_f);
    if dedup_v11 {
        if let Some(resolved) =
            resolve_input_by_seq(initial_input, input_events, out.input_event_seq)
        {
            out.current_input = resolved.clone();
        } else {
            r.fail(ERR_SNAP);
        }
    }
    out.maneuver_altered_speed = r.kv_bool("maneuverAlteredSpeed");
    if r.kv_text("physicsConfigHash") != phys_hex {
        r.fail(ERR_INCOMPAT);
    }
    r.expect_map("previousVisual", 9);
    let mut pva = [0.0; 5];
    r.kv_f64s("qw,qx,qy,qz,time", &mut pva);
    r.kv_arr("wheelAngle", &mut out.previous_visual.wheel_angle);
    let mut pvb = [0.0; 3];
    r.kv_f64s("x,y,z", &mut pvb);
    out.previous_visual.position = Vec3::new(pvb[0], pvb[1], pvb[2]);
    out.previous_visual.quaternion = Quat::new(pva[0], pva[1], pva[2], pva[3]);
    out.previous_visual.time = pva[4];
    out.program = if dedup_v11 {
        if r.try_consume_key("programState") {
            optional_keys_seen += 1;
            decode_program_state_v11(
                r,
                &out.source,
                out.current_input.program.as_ref(),
                program_cache,
            )
        } else {
            None
        }
    } else if r.try_consume_key("program") {
        optional_keys_seen += 1;
        if r.is_null() {
            None
        } else {
            Some(decode_program_runtime(r, &out.source, program_cache))
        }
    } else {
        None
    };
    out.rack_shift = r.kv_f64("rackShift");
    out.rack_slope = r.kv_opt_f64("rackSlope");
    r.kv_arr("roadHeight", &mut out.road_height);
    r.kv_arr("roadVel", &mut out.road_vel);
    r.expect_map("scheduler", 9);
    let mut sca = [0.0; 7];
    r.kv_f64s(
        "accumulator,advanceCarry,droppedTime,lastAdvance,lastFrameDt,lastSubsteps,resetCount",
        &mut sca,
    );
    out.scheduler = Scheduler {
        running: r.kv_bool("running"),
        accumulator: sca[0],
        last_substeps: r.checked_usize(sca[5]),
        dropped_time: sca[2],
        last_frame_dt: sca[4],
        last_advance: sca[3],
        time_scale: r.kv_f64("timeScale"),
        reset_count: r.checked_usize(sca[6]),
        advance_carry: sca[1],
    };
    let sr_f = r.kv_f64("setupRevision");
    out.revisions.setup_revision = r.checked_u64(sr_f);
    let mut sd = [false; 2];
    r.kv_bools("solverDegraded,solverFailed", &mut sd);
    out.solver_degraded = sd[0];
    out.solver_failed = sd[1];
    let sfs_f = r.kv_f64("solverFailureSteps");
    out.solver_failure_steps = r.checked_usize(sfs_f);
    r.expect_map("state", 15);
    let mut sta = [0.0; 7];
    r.kv_f64s("qw,qx,qy,qz,vx,vy,vz", &mut sta);
    r.kv_arr("wheelAngle", &mut out.state.wheel_angle);
    r.kv_arr("wheelOmega", &mut out.state.wheel_omega);
    let mut stb = [0.0; 6];
    r.kv_f64s("wx,wy,wz,x,y,z", &mut stb);
    out.state.position = Vec3::new(stb[3], stb[4], stb[5]);
    out.state.velocity = Vec3::new(sta[4], sta[5], sta[6]);
    out.state.quaternion = Quat::new(sta[0], sta[1], sta[2], sta[3]);
    out.state.omega_body = Vec3::new(stb[0], stb[1], stb[2]);
    let mut sst = [0.0; 3];
    r.kv_f64s("steerApplied,stepCount,t", &mut sst);
    out.steer_applied = sst[0];
    out.step_count = r.checked_usize(sst[1]);
    out.t = sst[2];
    r.expect_map("tireState", 2);
    r.kv_arr("kappa", &mut out.tire_state.kappa);
    r.kv_arr("sigmaY", &mut out.tire_state.sigma_y);
    r.expect_key("trim");
    out.trim = if r.is_null() {
        None
    } else {
        Some(decode_trim(r))
    };
    out.trim_runtime = out.trim.map(|tr| TrimRuntime {
        base_steer_deg: tr.u0.steer_deg,
        throttle: tr.u0.throttle,
        target_speed_ms: tr.speed_kph / 3.6,
        active: true,
    });
    if base_keys + optional_keys_seen != map_len {
        r.fail(ERR_SNAP);
    }
}

fn read_le_f64(bytes: &[u8], word_idx: usize) -> f64 {
    let o = word_idx * 8;
    f64::from_le_bytes([
        bytes[o],
        bytes[o + 1],
        bytes[o + 2],
        bytes[o + 3],
        bytes[o + 4],
        bytes[o + 5],
        bytes[o + 6],
        bytes[o + 7],
    ])
}

fn is_finite_or_qnan(v: f64) -> bool {
    v.is_finite() || (v.is_nan() && (v.to_bits() & (1_u64 << 51)) != 0)
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn validate_frame_bytes(core: &[u8], ext: &[u8], frame_seq: u64, snap: &ReplaySnapshot) -> bool {
    if core.len() != CORE_FRAME_BYTES || ext.len() != EXTENSION_FRAME_BYTES {
        return false;
    }
    if read_le_f64(core, 0) != frame_seq as f64
        || read_le_f64(core, 1).to_bits() != snap.t.to_bits()
        || read_le_f64(core, 2) != snap.revisions.geometry_revision as f64
        || read_le_f64(core, 3) != snap.revisions.setup_revision as f64
    {
        return false;
    }
    let flags_f = read_le_f64(core, 4);
    if !flags_f.is_finite() || flags_f < 0.0 || flags_f.fract() != 0.0 || flags_f > 1023.0 {
        return false;
    }
    let flags = flags_f as u32;
    if (flags & 3) == 3 || ((flags >> 7) & 3) == 3 {
        return false;
    }
    for i in 0..4 {
        let tc = read_le_f64(core, 134 + i);
        if !tc.is_finite() || tc < 0.0 || tc.fract() != 0.0 || tc > 4.0 {
            return false;
        }
    }
    for i in 0..CORE_FRAME_SCALAR_COUNT {
        let v = read_le_f64(core, i);
        let ok = if (86..90).contains(&i) {
            is_finite_or_qnan(v)
        } else {
            v.is_finite()
        };
        if !ok {
            return false;
        }
    }
    for i in 0..EXTENSION_FRAME_SCALAR_COUNT {
        let v = read_le_f64(ext, i);
        let ok = if (13..17).contains(&i) {
            is_finite_or_qnan(v)
        } else {
            v.is_finite()
        };
        if !ok {
            return false;
        }
    }
    true
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn validate_decoded_timeline(
    identity: ExperimentIdentity,
    initial_input: &InputV3,
    input_events: &[InputTimelineEvent],
    samples: &mut [ReplaySample],
) -> ApiResult<()> {
    let stride = identity.sample_stride();
    let mut ev_seg = 0_u32;
    let mut ev_step = 0_usize;
    let mut ok = true;
    for (idx, event) in input_events.iter().enumerate() {
        let valid_seg = if event.segment == ev_seg {
            event.effective_step >= ev_step
        } else {
            event.segment == ev_seg + 1
                && event.effective_step == 0
                && matches!(event.kind, InputEventKind::Reset | InputEventKind::ResetLoop)
        };
        let needs_trim = matches!(
            event.kind,
            InputEventKind::Reset | InputEventKind::ResetLoop | InputEventKind::TrimApply
        );
        if event.event_seq != idx as u64 + 1 || !valid_seg || needs_trim != event.trim.is_some() {
            ok = false;
            break;
        }
        ev_seg = event.segment;
        ev_step = event.effective_step;
    }
    if !ok {
        return Err(invalid_snap());
    }

    let mut prev_seg: Option<u32> = None;
    let mut prev_step: Option<usize> = None;
    for sample in samples {
        sample.snapshot.identity = identity;
        if sample.snapshot.step_count % stride != 0
            || (prev_seg == Some(sample.segment)
                && prev_step
                    .is_some_and(|p| Some(sample.snapshot.step_count) != p.checked_add(stride)))
        {
            return Err(invalid_snap());
        }
        prev_seg = Some(sample.segment);
        prev_step = Some(sample.snapshot.step_count);
        sample.snapshot.validate()?;

        let (baseline_seq, mut expected_input): (u64, &InputV3) = if sample.segment == 0 {
            (0_u64, initial_input)
        } else {
            let mut found = None;
            for ev in input_events {
                if ev.segment == sample.segment
                    && ev.effective_step == 0
                    && matches!(ev.kind, InputEventKind::Reset | InputEventKind::ResetLoop)
                {
                    found = Some((ev.event_seq, &ev.resulting_input));
                    break;
                }
            }
            let Some(pair) = found else {
                return Err(invalid_snap());
            };
            pair
        };
        let mut last_seq = baseline_seq;
        for ev in input_events {
            if ev.segment == sample.segment
                && ev.effective_step <= sample.snapshot.step_count
                && ev.event_seq >= baseline_seq
                && ev.event_seq <= sample.snapshot.input_event_seq
            {
                expected_input = &ev.resulting_input;
                last_seq = ev.event_seq;
            }
        }
        if last_seq != sample.snapshot.input_event_seq
            || !input_bits_eq(expected_input, &sample.snapshot.current_input)
        {
            return Err(invalid_snap());
        }
        let reset_mode = sample
            .snapshot
            .excitation
            .map(|rt| rt.spec)
            .or(sample.snapshot.current_input.excitation)
            .is_some_and(|spec| spec.loop_mode == LoopMode::Reset);
        if reset_mode {
            let matches_spec = match (
                sample.snapshot.excitation.map(|rt| rt.spec),
                sample.snapshot.current_input.excitation,
            ) {
                (Some(rt), Some(inp)) => spec_bits_eq(&rt, &inp),
                (None, None) => true,
                (None, Some(inp)) => {
                    !inp.r#loop && sample.snapshot.t >= inp.start_time + inp.duration
                }
                _ => false,
            };
            if !matches_spec {
                return Err(invalid_snap());
            }
        }
    }
    Ok(())
}

/// Decodes and validates a complete FS01RPL5 CBOR binary according to §9.4.
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn decode_replay_file(
    bytes: &[u8],
    expected_physics_hash: Option<&str>,
    expected_experiment_hash: Option<&str>,
) -> ApiResult<DecodedReplayFile> {
    if bytes.len() < 8 || &bytes[..8] != FS01RPL5_MAGIC {
        return Err(incompatible());
    }
    let mut r = CborReader::new(&bytes[8..]);
    r.map_len(16);
    let _ = r.kv_text("appVersion");
    r.expect_map("config", 3);
    r.expect_key("condition");
    let condition = decode_condition(&mut r);
    r.expect_key("setup");
    let setup = decode_setup(&mut r);
    r.expect_key("spec");
    let spec = decode_spec(&mut r);
    if r.kv_text("contract") != CONTRACT_ID {
        r.fail(ERR_INCOMPAT);
    }
    let _ = r.kv_text("createdAt");
    let header_exp_hex = r.kv_text("experimentConfigHash");
    let mut ver = [0.0; 2];
    r.kv_f64s("formatMajor,formatMinor", &mut ver);
    let format_major = r.checked_u32(ver[0]);
    let format_minor = r.checked_u32(ver[1]);
    if format_major != 1 || format_minor > 1 {
        r.fail(ERR_INCOMPAT);
    }
    r.expect_key("initialInput");
    let initial_input = decode_input(&mut r);
    r.expect_key("initialTrim");
    let initial_trim = if r.is_null() {
        None
    } else {
        Some(decode_trim(&mut r))
    };
    r.expect_key("inputEvents");
    let event_len = r.arr_len();
    r.finish()?;
    let mut input_events = Vec::with_capacity(event_len.min(1024));
    for _ in 0..event_len {
        r.map_len(6);
        let mut ee = [0.0; 2];
        r.kv_f64s("effectiveStep,eventSeq", &mut ee);
        let effective_step = r.checked_usize(ee[0]);
        let event_seq = r.checked_u64(ee[1]);
        let k_s = r.kv_text("kind");
        let kind = r.parse_enum(parse_event_kind(k_s), InputEventKind::Input);
        r.expect_key("resultingInput");
        let resulting_input = decode_input(&mut r);
        let seg_f = r.kv_f64("segment");
        let segment = r.checked_u32(seg_f);
        r.expect_key("trim");
        let trim = if r.is_null() {
            None
        } else {
            Some(decode_trim(&mut r))
        };
        if r.err != ERR_NONE {
            break;
        }
        input_events.push(InputTimelineEvent {
            segment,
            effective_step,
            event_seq,
            kind,
            resulting_input,
            trim,
        });
    }
    let header_phys_hex = r.kv_text("physicsConfigHash");
    if expected_physics_hash.is_some_and(|h| h != header_phys_hex)
        || expected_experiment_hash.is_some_and(|h| h != header_exp_hex)
    {
        return Err(incompatible());
    }
    let shz_f = r.kv_f64("sampleHz");
    if r.checked_u32(shz_f) != 100 {
        r.fail(ERR_INCOMPAT);
    }
    r.expect_key("samples");
    let sample_count = r.arr_len();
    r.finish()?;
    if sample_count == 0 || sample_count > EPISODE_REPLAY_MAX_SAMPLES {
        return Err(invalid_snap());
    }

    let config = RigConfigV3 {
        spec,
        setup,
        condition,
        input: initial_input.clone(),
        view: ViewV3::default(),
    };
    let source = config.to_flat_v08();
    let placeholder_identity = ExperimentIdentity {
        physics_config_hash: [0; 32],
        experiment_config_hash: [0; 32],
        step_hz: 500,
        seed: 0,
    };
    let template = ReplaySnapshot::blank(source, placeholder_identity);

    let mut samples = Vec::with_capacity(sample_count);
    let mut prev_frame_seq: Option<u64> = None;
    let mut prev_segment: Option<u32> = None;
    let mut prev_step: Option<usize> = None;
    let mut program_cache: Option<ProgramRuntime> = None;

    for idx in 0..sample_count {
        r.map_len(6);
        r.expect_key("core");
        let core_bytes = r.bytes();
        r.expect_key("extension");
        let ext_bytes = r.bytes();
        let mut fos = [0.0; 3];
        r.kv_f64s("frameSeq,ordinal,segment", &mut fos);
        let frame_seq = r.checked_u64(fos[0]);
        let ordinal = r.checked_usize(fos[1]);
        let segment = r.checked_u32(fos[2]);
        r.expect_key("snapshot");
        samples.push(ReplaySample {
            ordinal: idx as u64,
            segment,
            frame_seq,
            snapshot: template.clone(),
        });
        let snap = &mut samples[idx].snapshot;
        decode_snapshot_into(
            &mut r,
            snap,
            header_phys_hex,
            header_exp_hex,
            format_minor,
            &initial_input,
            &input_events,
            &mut program_cache,
        );
        if r.err != ERR_NONE
            || ordinal != idx
            || frame_seq == 0
            || prev_frame_seq.is_some_and(|p| frame_seq <= p)
            || prev_segment.is_some_and(|p| segment < p || segment > p + 1)
            || (prev_segment == Some(segment) && prev_step.is_some_and(|p| snap.step_count <= p))
            || !validate_frame_bytes(core_bytes, ext_bytes, frame_seq, snap)
        {
            r.fail(ERR_SNAP);
            break;
        }
        prev_frame_seq = Some(frame_seq);
        prev_segment = Some(segment);
        prev_step = Some(snap.step_count);
    }

    let mut ss = [0.0; 2];
    r.kv_f64s("seed,stepHz", &mut ss);
    let seed = r.checked_u64(ss[0]);
    let step_hz = r.checked_u32(ss[1]);
    if r.kv_text("thermalModel") != THERMAL_MODEL {
        r.fail(ERR_INCOMPAT);
    }
    if r.pos != r.data.len() {
        r.fail(ERR_SNAP);
    }
    r.finish()?;

    if !matches!(step_hz, 500 | 1000 | 2000) {
        return Err(incompatible());
    }
    let phys_hash = physics_config_hash(&source, step_hz)?;
    let exp_hash = experiment_config_hash(phys_hash, &initial_input, seed)?;
    let computed_phys_buf = hash_hex_buf(&phys_hash);
    let computed_exp_buf = hash_hex_buf(&exp_hash);
    let computed_phys_hex = hex_str(&computed_phys_buf);
    let computed_exp_hex = hex_str(&computed_exp_buf);
    if computed_phys_hex != header_phys_hex
        || computed_exp_hex != header_exp_hex
        || expected_physics_hash.is_some_and(|h| h != computed_phys_hex)
        || expected_experiment_hash.is_some_and(|h| h != computed_exp_hex)
    {
        return Err(incompatible());
    }

    let identity = ExperimentIdentity {
        physics_config_hash: phys_hash,
        experiment_config_hash: exp_hash,
        step_hz,
        seed,
    };
    let scratch_sim = new_boxed_sim(source);
    let initial_residual = scratch_sim.initial_residual;
    for sample in &mut samples {
        sample.snapshot.initial_residual = initial_residual;
    }
    validate_decoded_timeline(identity, &initial_input, &input_events, &mut samples)?;

    Ok(DecodedReplayFile {
        config,
        identity,
        initial_input,
        initial_trim,
        input_events,
        samples,
        scratch_sim,
    })
}

/// Writes `InputTimelineEvent[]` as JSON for `readReplaySeries`.
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn write_input_events_json(w: &mut JsonWriter, events: &[InputTimelineEvent]) {
    w.begin_arr();
    for ev in events {
        w.begin_obj();
        w.field_u32("segment", ev.segment);
        w.field_usize("effectiveStep", ev.effective_step);
        w.field_u64("eventSeq", ev.event_seq);
        w.field_str("kind", event_kind_str(ev.kind));
        w.key("resultingInput");
        wire::write_input_json(w, &ev.resulting_input);
        w.key("trim");
        match ev.trim.as_ref() {
            Some(t) => crate::snapshot::write_trim_json(w, t),
            None => w.null(),
        }
        w.end_obj();
    }
    w.end_arr();
}

#[cfg(test)]
mod tests {
    use super::{decode_replay_file, CborReader};
    use crate::instance::SimInstance;

    #[test]
    fn non_looping_reset_maneuver_round_trips_after_completion() {
        let mut inst = SimInstance::from_json_with_replay("{}", 500, 0, true).expect("create instance");
        inst.configure(
            r#"{"condition":{"venue":"provingGround","regime":"cruise","speedKph":200,"speedHold":false,"slope":0,"bank":0}}"#,
            0.0,
            0.0,
        )
        .expect("configure cruise");
        inst.set_input(
            r#"{"steerDeg":0,"throttle":0,"brake":0,"excitationLoop":false,"excitation":{"kind":"heavyBrake","startTime":null,"duration":4.5,"loop":false,"loopMode":"reset","cycleCount":1,"params":{"brakePeak":0.345}}}"#,
        )
        .expect("set heavyBrake input");
        // Advance past duration (4.5s) + maneuver tail (0.4s) so sim.excitation clears naturally.
        inst.step(2600).expect("step past maneuver completion");
        let bytes = inst.export_replay(None).expect("export replay");
        let opened = inst
            .open_replay_bytes(
                r#"{"source":"fs01replay","sessionId":"test","replaySessionId":"hb-done","initialSampleIndex":null}"#,
                &bytes,
            )
            .expect("re-open completed non-looping reset maneuver replay");
        assert!(opened.contains(r#""sampleCount":521"#));
        let closed = inst.close_replay("hb-done").expect("close replay");
        assert!(closed.contains(r#""bitwiseIdentical":true"#));
    }

    #[test]
    fn skip_val_rejects_deep_nesting_and_non_v84_types() {
        // 30,000 nested 1-element CBOR arrays (0x81 * 30000 + 0xf6 null) must fail
        // cleanly with E_SNAPSHOT_INVALID instead of overflowing the call stack.
        let mut deep = vec![0x81_u8; 30_000];
        deep.push(0xf6);
        let mut r = CborReader::new(&deep);
        r.skip_val();
        let err = r.finish().expect_err("deep nesting must fail");
        assert_eq!(err.code, "E_SNAPSHOT_INVALID");

        // 33 nested arrays (> MAX_SKIP_DEPTH = 32) also rejected.
        let mut depth33 = vec![0x81_u8; 33];
        depth33.push(0xf6);
        let mut r33 = CborReader::new(&depth33);
        r33.skip_val();
        assert_eq!(r33.finish().unwrap_err().code, "E_SNAPSHOT_INVALID");

        // CBOR integer (major 0) violates §8.4 (numbers must be 0xfb float64).
        let mut r_int = CborReader::new(&[0x01]);
        r_int.skip_val();
        assert_eq!(r_int.finish().unwrap_err().code, "E_SNAPSHOT_INVALID");

        // Non-finite float64 (NaN) violates §8.4.
        let mut nan_bytes = vec![0xfb_u8];
        nan_bytes.extend_from_slice(&f64::NAN.to_be_bytes());
        let mut r_nan = CborReader::new(&nan_bytes);
        r_nan.skip_val();
        assert_eq!(r_nan.finish().unwrap_err().code, "E_SNAPSHOT_INVALID");

        // Unsorted map keys violate §8.4.
        // map(2): "b": null, "a": null
        let unsorted_map = [0xa2_u8, 0x61, b'b', 0xf6, 0x61, b'a', 0xf6];
        let mut r_map = CborReader::new(&unsorted_map);
        r_map.skip_val();
        assert_eq!(r_map.finish().unwrap_err().code, "E_SNAPSHOT_INVALID");

        // Valid sorted map with finite f64 passes.
        let mut valid_map = vec![0xa2_u8, 0x61, b'a', 0xfb];
        valid_map.extend_from_slice(&1.5_f64.to_be_bytes());
        valid_map.extend_from_slice(&[0x61, b'b', 0xf5]);
        let mut r_ok = CborReader::new(&valid_map);
        r_ok.skip_val();
        r_ok.finish().expect("valid §8.4 map should pass skip_val");
    }

    #[test]
    fn reexport_external_replay_preserves_initial_trim() {
        let mut inst = SimInstance::from_json_with_replay("{}", 500, 0, true).expect("create");
        inst.configure(
            r#"{"condition":{"venue":"provingGround","regime":"cruise","speedKph":160,"speedHold":true,"slope":0,"bank":0}}"#,
            0.0,
            0.0,
        )
        .expect("configure cruise");
        inst.step(20).expect("step");
        let original = inst.export_replay(None).expect("export live");
        let decoded1 = decode_replay_file(&original, None, None).expect("decode original");
        assert!(decoded1.initial_trim.is_some(), "cruise replay must carry initialTrim");

        inst.open_replay_bytes(
            r#"{"source":"fs01replay","sessionId":"test","replaySessionId":"ext-trim","initialSampleIndex":null}"#,
            &original,
        )
        .expect("open external replay");
        let reexported = inst
            .export_replay(Some(
                r#"{"source":"active-replay","replaySessionId":"ext-trim"}"#,
            ))
            .expect("re-export external replay");
        let decoded2 = decode_replay_file(&reexported, None, None).expect("decode re-exported");
        assert!(
            decoded2.initial_trim.is_some(),
            "re-exported external replay must preserve initialTrim"
        );
        inst.close_replay("ext-trim").expect("close external replay");
    }

    fn find_subslice(haystack: &[u8], needle: &[u8]) -> usize {
        haystack
            .windows(needle.len())
            .position(|w| w == needle)
            .expect("needle not found in CBOR bytes")
    }

    fn patch_cbor_kv_f64(bytes: &mut [u8], key: &str, new_val: f64) {
        let mut pat = Vec::with_capacity(key.len() + 2);
        fs01_physics::replay::cbor_text(&mut pat, key);
        pat.push(0xfb);
        let pos = find_subslice(bytes, &pat) + pat.len();
        bytes[pos..pos + 8].copy_from_slice(&new_val.to_be_bytes());
    }

    #[test]
    fn frame_bytes_validator_enforces_finite_slots_and_qnan_whitelist() {
        use super::{validate_frame_bytes, CORE_FRAME_BYTES, EXTENSION_FRAME_BYTES};
        use crate::frame::{CORE_FRAME_SCALAR_COUNT, EXTENSION_FRAME_SCALAR_COUNT};
        use fs01_physics::{
            config::{FlatStateV08, InputV3},
            replay::{ExperimentIdentity, ReplaySnapshot},
        };

        let source = FlatStateV08::default();
        let id = ExperimentIdentity::new(&source, &InputV3::default(), 500).unwrap();
        let snap = ReplaySnapshot::blank(source, id);
        let mut core_words = [0.0_f64; CORE_FRAME_SCALAR_COUNT];
        let ext_words = [0.0_f64; EXTENSION_FRAME_SCALAR_COUNT];
        core_words[0] = 1.0; // frame_seq
        core_words[1] = snap.t;

        let to_bytes = |words: &[f64]| -> Vec<u8> {
            let mut out = Vec::with_capacity(words.len() * 8);
            for w in words {
                out.extend_from_slice(&w.to_le_bytes());
            }
            out
        };

        let core_ok = to_bytes(&core_words);
        let ext_ok = to_bytes(&ext_words);
        assert_eq!(core_ok.len(), CORE_FRAME_BYTES);
        assert_eq!(ext_ok.len(), EXTENSION_FRAME_BYTES);
        assert!(validate_frame_bytes(&core_ok, &ext_ok, 1, &snap));

        // Quiet NaN allowed in motion_ratio (core[86..90]) and rocker_residual_mm (ext[13..17]).
        for idx in 86..90 {
            let mut cw = core_words;
            cw[idx] = f64::NAN;
            assert!(validate_frame_bytes(&to_bytes(&cw), &ext_ok, 1, &snap));
        }
        for idx in 13..17 {
            let mut ew = ext_words;
            ew[idx] = f64::NAN;
            assert!(validate_frame_bytes(&core_ok, &to_bytes(&ew), 1, &snap));
        }

        // ±Infinity and signaling NaN rejected even in motion_ratio / rocker_residual_mm.
        let snan = f64::from_bits(0x7ff0_0000_0000_0001);
        for bad in [f64::INFINITY, f64::NEG_INFINITY, snan] {
            let mut cw = core_words;
            cw[86] = bad;
            assert!(!validate_frame_bytes(&to_bytes(&cw), &ext_ok, 1, &snap));
            let mut ew = ext_words;
            ew[13] = bad;
            assert!(!validate_frame_bytes(&core_ok, &to_bytes(&ew), 1, &snap));
        }

        // Non-whitelisted core and ext slots strictly reject NaN and ±Infinity.
        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            let mut cw = core_words;
            cw[5] = bad;
            assert!(!validate_frame_bytes(&to_bytes(&cw), &ext_ok, 1, &snap));
            let mut cw2 = core_words;
            cw2[142] = bad;
            assert!(!validate_frame_bytes(&to_bytes(&cw2), &ext_ok, 1, &snap));
            let mut ew = ext_words;
            ew[0] = bad;
            assert!(!validate_frame_bytes(&core_ok, &to_bytes(&ew), 1, &snap));
            let mut ew2 = ext_words;
            ew2[29] = bad;
            assert!(!validate_frame_bytes(&core_ok, &to_bytes(&ew2), 1, &snap));
        }
    }

    #[test]
    fn decode_rejects_out_of_range_spec_setup_condition_and_brake_temp() {
        let mut inst = SimInstance::from_json_with_replay("{}", 500, 0, true).unwrap();
        inst.step(10).unwrap();
        let baseline = inst.export_replay(None).unwrap();
        decode_replay_file(&baseline, None, None).expect("baseline decodes");

        // Out-of-range dryMass (< 580)
        let mut bad_dry = baseline.clone();
        patch_cbor_kv_f64(&mut bad_dry, "dryMass", 100.0);
        assert_eq!(
            decode_replay_file(&bad_dry, None, None).err().unwrap().code,
            "E_SNAPSHOT_INVALID"
        );

        // Out-of-range wheelbase (> 3.90)
        let mut bad_wb = baseline.clone();
        patch_cbor_kv_f64(&mut bad_wb, "wheelbase", 9.5);
        assert_eq!(
            decode_replay_file(&bad_wb, None, None).err().unwrap().code,
            "E_SNAPSHOT_INVALID"
        );

        // Out-of-range brakeDiscTempC (< 20 and > 1400)
        let mut pat = Vec::new();
        fs01_physics::replay::cbor_text(&mut pat, "brakeDiscTempC");
        pat.push(0x84); // array(4)
        pat.push(0xfb); // float64
        for bad_temp in [5.0_f64, 1500.0_f64] {
            let mut bad_brake = baseline.clone();
            let pos = find_subslice(&bad_brake, &pat) + pat.len();
            bad_brake[pos..pos + 8].copy_from_slice(&bad_temp.to_be_bytes());
            assert_eq!(
                decode_replay_file(&bad_brake, None, None)
                    .err()
                    .unwrap()
                    .code,
                "E_SNAPSHOT_INVALID"
            );
        }
    }

    #[test]
    fn decode_rejects_invalid_excitation_runtime_metadata_and_init_params() {
        let mut inst = SimInstance::from_json_with_replay("{}", 500, 0, true).unwrap();
        inst.set_input(
            r#"{"excitation":{"kind":"kerbStrike","startTime":0,"duration":1.2,"loop":false,"loopMode":"continuous","cycleCount":1,"params":{"amplitudeMm":25}}}"#,
        )
        .unwrap();
        inst.step(5).unwrap();
        let baseline = inst.export_replay(None).unwrap();
        decode_replay_file(&baseline, None, None).expect("baseline with excitation decodes");

        // Out-of-range defaultSpeedKph (> 340)
        let mut bad_speed = baseline.clone();
        patch_cbor_kv_f64(&mut bad_speed, "defaultSpeedKph", 999.0);
        assert_eq!(
            decode_replay_file(&bad_speed, None, None)
                .err()
                .unwrap()
                .code,
            "E_SNAPSHOT_INVALID"
        );

        // Invalid defaultRegime enum value (replace null 0xf6 with "bogus")
        let mut pat = Vec::new();
        fs01_physics::replay::cbor_text(&mut pat, "defaultRegime");
        let pos = find_subslice(&baseline, &pat) + pat.len();
        assert_eq!(baseline[pos], 0xf6);
        let mut bad_regime = Vec::with_capacity(baseline.len() + 6);
        bad_regime.extend_from_slice(&baseline[..pos]);
        fs01_physics::replay::cbor_text(&mut bad_regime, "bogus");
        bad_regime.extend_from_slice(&baseline[pos + 1..]);
        assert_eq!(
            decode_replay_file(&bad_regime, None, None)
                .err()
                .unwrap()
                .code,
            "E_SNAPSHOT_INVALID"
        );
    }

    #[test]
    fn validate_decoded_timeline_rejects_step_gap_within_segment() {
        use super::validate_decoded_timeline;

        let mut inst = SimInstance::from_json_with_replay("{}", 500, 0, true).unwrap();
        inst.step(10).unwrap(); // produces samples at steps 0, 5, 10
        let baseline = inst.export_replay(None).unwrap();
        let mut decoded = decode_replay_file(&baseline, None, None).unwrap();
        assert_eq!(decoded.samples.len(), 3);

        // Drop the middle sample (step 5) so segment 0 jumps directly 0 -> 10 (stride is 5).
        let mut gapped = vec![decoded.samples[0].clone(), decoded.samples[2].clone()];
        gapped[1].ordinal = 1;
        let err = validate_decoded_timeline(
            decoded.identity,
            &decoded.initial_input,
            &decoded.input_events,
            &mut gapped,
        )
        .expect_err("step gap within segment must be rejected");
        assert_eq!(err.code, "E_SNAPSHOT_INVALID");

        // Unmodified contiguous timeline still passes.
        validate_decoded_timeline(
            decoded.identity,
            &decoded.initial_input,
            &decoded.input_events,
            &mut decoded.samples,
        )
        .expect("contiguous timeline must pass");
    }

    #[test]
    fn read_len_rejects_non_minimal_cbor_lengths_per_rfc8949() {
        // Non-minimal lengths for major type 4 (array):
        // ai=24 with len=0 or len=23 (must be >= 24)
        for bad in [
            vec![0x98, 0x00],
            vec![0x98, 23],
            // ai=25 with len=255 (must be >= 256)
            vec![0x99, 0x00, 0xff],
            // ai=26 with len=65535 (must be >= 65536)
            vec![0x9a, 0x00, 0x00, 0xff, 0xff],
            // ai=27 with len=u32::MAX (must be >= 2^32)
            vec![0x9b, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff],
            // ai=31 indefinite length
            vec![0x9f],
        ] {
            let mut r = CborReader::new(&bad);
            let _ = r.read_len(4);
            let err = r
                .finish()
                .expect_err(&format!("non-minimal CBOR length {bad:02x?} must fail"));
            assert_eq!(err.code, "E_SNAPSHOT_INVALID");
        }

        // Exact minimal boundary lengths pass:
        // ai=23 -> 23, ai=24 -> 24, ai=25 -> 256, ai=26 -> 65536
        for (bytes, expected) in [
            (vec![0x97], 23_usize),
            (vec![0x98, 24], 24_usize),
            (vec![0x99, 0x01, 0x00], 256_usize),
            (vec![0x9a, 0x00, 0x01, 0x00, 0x00], 65_536_usize),
        ] {
            let mut r = CborReader::new(&bytes);
            let got = r.read_len(4);
            r.finish().expect("minimal CBOR length must succeed");
            assert_eq!(got, expected);
        }
    }

    #[test]
    fn replay_roundtrip_preserves_active_program_runtime_and_distance_map() {
        use fs01_physics::telemetry::TELEMETRY_SAMPLE_SCALAR_COUNT;

        let init_cfg = r#"{
            "condition": {
                "venue": "rig",
                "regime": "cruise",
                "speedKph": 144,
                "speedHold": true,
                "surfaceGrip": 1.4
            }
        }"#;
        let mut inst = SimInstance::from_json_with_replay(init_cfg, 500, 1, true).unwrap();
        // Advance 5 steps (t = 0.01s) before applying program with startTime=null
        // so ProgramRuntime resolves start_time dynamically from sim.time.
        inst.step(5).unwrap();
        inst.set_input(
            r#"{
                "program": {
                    "version": 1,
                    "domain": "distance_x",
                    "startTime": null,
                    "span": 60,
                    "tailDurationS": 0.4,
                    "road": {
                        "dispatchMode": "left",
                        "corners": [
                            {
                                "keyframes": [{"x": 0, "y": 0}, {"x": 20, "y": 0}],
                                "segments": [{"kind": "bump", "amplitude": 22}],
                                "clampOutside": false
                            },
                            null,
                            {
                                "keyframes": [{"x": 0, "y": 0}, {"x": 20, "y": 0}],
                                "segments": [{"kind": "bump", "amplitude": 22}],
                                "clampOutside": false
                            },
                            null
                        ]
                    },
                    "grip": {
                        "dispatchMode": "independent",
                        "corners": [
                            {"keyframes": [{"x": 0, "y": 1.0}, {"x": 60, "y": 1.0}], "segments": [{"kind": "linear"}]},
                            {"keyframes": [{"x": 0, "y": 0.30}, {"x": 60, "y": 0.30}], "segments": [{"kind": "linear"}]},
                            {"keyframes": [{"x": 0, "y": 1.0}, {"x": 60, "y": 1.0}], "segments": [{"kind": "linear"}]},
                            {"keyframes": [{"x": 0, "y": 0.30}, {"x": 60, "y": 0.30}], "segments": [{"kind": "linear"}]}
                        ]
                    },
                    "aero": {
                        "clScale": {"keyframes": [{"x": 0, "y": 0.65}, {"x": 60, "y": 0.65}], "segments": [{"kind": "linear"}]},
                        "copDeltaPct": {"keyframes": [{"x": 0, "y": 8.0}, {"x": 60, "y": 8.0}], "segments": [{"kind": "linear"}]}
                    },
                    "driver": {
                        "steerDeg": {"keyframes": [{"x": 0, "y": 2.5}, {"x": 60, "y": 2.5}], "segments": [{"kind": "linear"}]},
                        "throttle": null,
                        "brake": null
                    }
                }
            }"#,
        )
        .unwrap();
        // Step 100 steps (20 samples at 100 Hz) while program is active.
        inst.step(100).unwrap();

        let count = inst.replay_sample_count("").unwrap() as usize;
        assert!(count >= 20);
        let mut live_words = vec![0.0_f64; count * TELEMETRY_SAMPLE_SCALAR_COUNT];
        let live_meta = inst.read_replay_series("", &mut live_words).unwrap();

        let exported = inst.export_replay(None).unwrap();
        let decoded = decode_replay_file(&exported, None, None).expect("program replay decodes");
        assert_eq!(decoded.samples.len(), count);
        // Active sample (index 10, t = 0.10 s) must carry ProgramRuntime + DistanceTimeMap + full_speed_rig.
        let active_snap = &decoded.samples[10].snapshot;
        let rt = active_snap
            .program
            .as_ref()
            .expect("decoded snapshot must retain ProgramRuntime");
        assert!((rt.start_time - 0.01).abs() < 1e-12);
        assert!(
            rt.distance_map.is_some(),
            "DistanceX program must reconstruct DistanceTimeMap on decode"
        );
        assert!(active_snap.full_speed_rig);

        // Open exported file in a fresh SimInstance and compare every 84-f64 telemetry word bit-for-bit.
        let mut viewer = SimInstance::from_json_with_replay(init_cfg, 500, 1, true).unwrap();
        let session_id = "r-program";
        let _open_info = viewer
            .open_replay_bytes(
                r#"{"sessionId":"s-program","replaySessionId":"r-program","source":"fs01replay"}"#,
                &exported,
            )
            .unwrap();
        let mut file_words = vec![0.0_f64; count * TELEMETRY_SAMPLE_SCALAR_COUNT];
        let file_meta = viewer
            .read_replay_series(session_id, &mut file_words)
            .unwrap();

        // Confirm active sample actually carries non-trivial program road/grip/aero/flags values.
        let active_off = 10 * TELEMETRY_SAMPLE_SCALAR_COUNT;
        let active_flags = file_words[active_off + 4] as u32;
        assert_ne!(active_flags & (1 << 2), 0, "EXCITATION_ACTIVE flag bit 2 must be set");
        assert!((file_words[active_off + 78] - 1.0).abs() < 1e-6);
        assert!((file_words[active_off + 79] - 0.30).abs() < 1e-6);
        let expected_aero_bal = fs01_physics::config::SetupV3::default().aero_balance + 8.0;
        assert!(
            (file_words[active_off + 83] - expected_aero_bal).abs() < 1e-6,
            "expected aero balance {expected_aero_bal}, got {}",
            file_words[active_off + 83]
        );
        assert!(
            (0..count).any(|s| file_words[s * TELEMETRY_SAMPLE_SCALAR_COUNT + 16].abs() > 1.0),
            "road height channel (FL) must reflect program bump"
        );

        for idx in 0..live_words.len() {
            assert_eq!(
                live_words[idx].to_bits(),
                file_words[idx].to_bits(),
                "telemetry mismatch at word {idx} (sample {}, col {})",
                idx / TELEMETRY_SAMPLE_SCALAR_COUNT,
                idx % TELEMETRY_SAMPLE_SCALAR_COUNT
            );
        }
        let live_summary = fs01_physics::json_lite::parse(&live_meta)
            .unwrap()
            .get("summary")
            .cloned();
        let file_summary = fs01_physics::json_lite::parse(&file_meta)
            .unwrap()
            .get("summary")
            .cloned();
        assert_eq!(live_summary, file_summary);

        // Seek to active sample and confirm seek_replay succeeds with program active.
        viewer.seek_replay(session_id, 10).unwrap();

        // v0.8.0 backward compatibility: replay without program must omit program & fullSpeedRig keys.
        let mut legacy = SimInstance::from_json_with_replay("{}", 500, 0, true).unwrap();
        legacy.step(5).unwrap();
        let legacy_bytes = legacy.export_replay(None).unwrap();
        let mut full_speed_pat = Vec::new();
        fs01_physics::replay::cbor_text(&mut full_speed_pat, "fullSpeedRig");
        let mut prog_pat = Vec::new();
        fs01_physics::replay::cbor_text(&mut prog_pat, "program");
        assert!(
            !legacy_bytes
                .windows(full_speed_pat.len())
                .any(|w| w == full_speed_pat.as_slice()),
            "v0.8.0 replay without program must omit fullSpeedRig key"
        );
        assert!(
            !legacy_bytes
                .windows(prog_pat.len())
                .any(|w| w == prog_pat.as_slice()),
            "v0.8.0 replay without program must omit program key"
        );
    }

    #[test]
    fn decode_curve_rejects_unbounded_lengths_without_oom_or_hang() {
        use super::decode_curve;
        use fs01_physics::replay::{cbor_kv_num, cbor_len, cbor_text};

        // 1. Huge kf_len = 1_000_000_000 (major 4, ai=26) -> immediate ERR_SNAP without OOM/spin.
        let mut bad_kf_huge = Vec::new();
        cbor_len(&mut bad_kf_huge, 5, 2);
        cbor_text(&mut bad_kf_huge, "keyframes");
        bad_kf_huge.push((4 << 5) | 26);
        bad_kf_huge.extend_from_slice(&1_000_000_000_u32.to_be_bytes());
        let mut r = CborReader::new(&bad_kf_huge);
        let _ = decode_curve(&mut r);
        assert_eq!(r.finish().unwrap_err().code, "E_SNAPSHOT_INVALID");

        // 2. kf_len < 2 (1) and kf_len > MAX_CURVE_KEYFRAMES (65) -> ERR_SNAP.
        for bad_len in [0_usize, 1, 65] {
            let mut buf = Vec::new();
            cbor_len(&mut buf, 5, 2);
            cbor_text(&mut buf, "keyframes");
            cbor_len(&mut buf, 4, bad_len);
            let mut r = CborReader::new(&buf);
            let _ = decode_curve(&mut r);
            assert_eq!(r.finish().unwrap_err().code, "E_SNAPSHOT_INVALID");
        }

        // Helper to emit a valid 2-keyframe prefix up to "segments".
        let make_prefix = || {
            let mut buf = Vec::new();
            cbor_len(&mut buf, 5, 2);
            cbor_text(&mut buf, "keyframes");
            cbor_len(&mut buf, 4, 2);
            for (x, y) in [(0.0, 0.0), (1.0, 1.0)] {
                cbor_len(&mut buf, 5, 2);
                cbor_kv_num(&mut buf, "x", x).unwrap();
                cbor_kv_num(&mut buf, "y", y).unwrap();
            }
            cbor_text(&mut buf, "segments");
            buf
        };

        // 3. seg_len != kf_len - 1 (both huge 1e9 and mismatch 2).
        let mut bad_seg_huge = make_prefix();
        bad_seg_huge.push((4 << 5) | 26);
        bad_seg_huge.extend_from_slice(&1_000_000_000_u32.to_be_bytes());
        let mut r = CborReader::new(&bad_seg_huge);
        let _ = decode_curve(&mut r);
        assert_eq!(r.finish().unwrap_err().code, "E_SNAPSHOT_INVALID");

        let mut bad_seg_mismatch = make_prefix();
        cbor_len(&mut bad_seg_mismatch, 4, 2);
        let mut r = CborReader::new(&bad_seg_mismatch);
        let _ = decode_curve(&mut r);
        assert_eq!(r.finish().unwrap_err().code, "E_SNAPSHOT_INVALID");

        // 4. Huge segment map length sn = 1e9, sn = 6 (> 5), and sn = 0 -> ERR_SNAP.
        let mut bad_sn_huge = make_prefix();
        cbor_len(&mut bad_sn_huge, 4, 1);
        bad_sn_huge.push((5 << 5) | 26);
        bad_sn_huge.extend_from_slice(&1_000_000_000_u32.to_be_bytes());
        let mut r = CborReader::new(&bad_sn_huge);
        let _ = decode_curve(&mut r);
        assert_eq!(r.finish().unwrap_err().code, "E_SNAPSHOT_INVALID");

        for bad_sn in [0_usize, 6] {
            let mut buf = make_prefix();
            cbor_len(&mut buf, 4, 1);
            cbor_len(&mut buf, 5, bad_sn);
            let mut r = CborReader::new(&buf);
            let _ = decode_curve(&mut r);
            assert_eq!(r.finish().unwrap_err().code, "E_SNAPSHOT_INVALID");
        }

        // 5. Truncated segment payload breaks immediately without panic/hang.
        let mut truncated = make_prefix();
        cbor_len(&mut truncated, 4, 1);
        cbor_len(&mut truncated, 5, 2);
        cbor_text(&mut truncated, "amplitude");
        // Missing f64 payload and second key.
        let mut r = CborReader::new(&truncated);
        let _ = decode_curve(&mut r);
        assert_eq!(r.finish().unwrap_err().code, "E_SNAPSHOT_INVALID");
    }

    #[test]
    fn io01_v11_dedup_20s_8x64_program_is_under_64mib_and_roundtrips_cleanly() {
        use super::FS01RPL5_MAX_UNCOMPRESSED_BYTES;
        use crate::episode::{decode_replay_to_episode_bundle, export_episode_replay};

        let make_64_kf_curve = |y_val: f64| -> String {
            let mut kfs = Vec::with_capacity(64);
            for i in 0..64 {
                let x = (i as f64) * (20.0 / 63.0);
                kfs.push(format!(r#"{{"x":{x:.12},"y":{y_val}}}"#));
            }
            let segs = vec![r#"{"kind":"linear"}"#; 63].join(",");
            format!(
                r#"{{"keyframes":[{}],"segments":[{}],"clampOutside":true}}"#,
                kfs.join(","),
                segs
            )
        };
        let road_curve = make_64_kf_curve(0.0);
        let grip_curve = make_64_kf_curve(1.0);
        let cfg_json = format!(
            r#"{{
                "condition": {{"venue":"rig","regime":"cruise","speedKph":144,"speedHold":true,"surfaceGrip":1.4}},
                "input": {{
                    "program": {{
                        "version": 1,
                        "domain": "time_t",
                        "startTime": 0,
                        "span": 20.0,
                        "tailDurationS": 0.0,
                        "road": {{"dispatchMode":"independent","corners":[{road_curve},{road_curve},{road_curve},{road_curve}]}},
                        "grip": {{"dispatchMode":"independent","corners":[{grip_curve},{grip_curve},{grip_curve},{grip_curve}]}},
                        "aero": null,
                        "driver": null
                    }}
                }}
            }}"#
        );

        let bytes = export_episode_replay(
            &cfg_json,
            500,
            0,
            2001,
            "0.10.1",
            "2026-12-07T00:00:00.000Z",
        )
        .expect("20s 8x64 v1.1 export must succeed");

        assert!(
            bytes.len() < 10 * 1024 * 1024,
            "20s 8x64 FS01RPL5 v1.1 raw bytes must be ~5 MB (<< 64 MiB), got {} B",
            bytes.len()
        );
        assert!(bytes.len() < FS01RPL5_MAX_UNCOMPRESSED_BYTES);

        // Verify v1.1 header carries formatMajor=1, formatMinor=1.
        let mut minor_pat = Vec::new();
        fs01_physics::replay::cbor_kv_num(&mut minor_pat, "formatMinor", 1.0).unwrap();
        assert!(
            bytes.windows(minor_pat.len()).any(|w| w == minor_pat.as_slice()),
            "exported FS01RPL5 must declare formatMinor=1"
        );

        let decoded = decode_replay_file(&bytes, None, None).expect("v1.1 20s 8x64 decodes");
        assert_eq!(decoded.samples.len(), 2001);
        assert_eq!(decoded.samples[0].snapshot.t, 0.0);
        assert!((decoded.samples[2000].snapshot.t - 20.0).abs() < 1e-9);
        assert!(decoded.samples[10].snapshot.program.is_some());
        assert_eq!(
            decoded.samples[10]
                .snapshot
                .program
                .as_ref()
                .unwrap()
                .program
                .road
                .as_ref()
                .unwrap()
                .corners[0]
                .as_ref()
                .unwrap()
                .keyframes
                .len(),
            64
        );

        let fs02 = decode_replay_to_episode_bundle(&bytes, 42, Some("20s-8x64.fs01replay"))
            .expect("v1.1 20s 8x64 converts to FS02 bundle");
        assert_eq!(&fs02[..4], b"FS02");
        let meta_len = u32::from_le_bytes([fs02[32], fs02[33], fs02[34], fs02[35]]) as usize;
        let meta: serde_json::Value = serde_json::from_slice(&fs02[48..48 + meta_len]).unwrap();
        assert_eq!(meta["tracks"][0]["sampleCount"], 2001);
        assert_eq!(meta["tracks"][0]["totalDurationS"], 20.0);
    }

    #[test]
    fn io01_v10_legacy_fixture_decodes_identically_to_v11_and_rejects_minor_2() {
        use super::{encode_replay_samples_with_minor, FS01RPL5_MAGIC};
        use fs01_physics::telemetry::TELEMETRY_SAMPLE_SCALAR_COUNT;

        let init_cfg = r#"{
            "condition": {
                "venue": "rig",
                "regime": "cruise",
                "speedKph": 144,
                "speedHold": true,
                "surfaceGrip": 1.4
            }
        }"#;
        let mut inst = SimInstance::from_json_with_replay(init_cfg, 500, 7, true).unwrap();
        inst.step(5).unwrap();
        inst.set_input(
            r#"{
                "program": {
                    "version": 1,
                    "domain": "distance_x",
                    "startTime": null,
                    "span": 40,
                    "tailDurationS": 0.3,
                    "road": {
                        "dispatchMode": "left",
                        "corners": [
                            {"keyframes":[{"x":0,"y":0},{"x":20,"y":0}],"segments":[{"kind":"bump","amplitude":18}],"clampOutside":false},
                            null,
                            {"keyframes":[{"x":0,"y":0},{"x":20,"y":0}],"segments":[{"kind":"bump","amplitude":18}],"clampOutside":false},
                            null
                        ]
                    },
                    "grip": null,
                    "aero": null,
                    "driver": null
                }
            }"#,
        )
        .unwrap();
        inst.step(75).unwrap();

        let v11_bytes = inst.export_replay(None).unwrap();
        let decoded_v11 = decode_replay_file(&v11_bytes, None, None).expect("v1.1 decodes");
        let count = decoded_v11.samples.len();

        // Synthesize a genuine legacy formatMajor=1, formatMinor=0 fixture from the exact same samples.
        let v10_bytes = encode_replay_samples_with_minor(
            &decoded_v11.config,
            decoded_v11.identity,
            &decoded_v11.initial_input,
            &decoded_v11.input_events,
            decoded_v11.initial_trim.as_ref(),
            count,
            &|i| decoded_v11.samples.get(i),
            "0.10.0",
            "2026-12-07T00:00:00.000Z",
            0,
        )
        .expect("v1.0 fixture encodes");
        assert_eq!(&v10_bytes[..8], FS01RPL5_MAGIC);
        assert!(
            v11_bytes.len() < v10_bytes.len(),
            "v1.1 ({}) must be strictly smaller than legacy v1.0 ({})",
            v11_bytes.len(),
            v10_bytes.len()
        );

        let decoded_v10 = decode_replay_file(&v10_bytes, None, None)
            .expect("legacy formatMinor=0 fixture must remain 100% decodable");
        assert_eq!(decoded_v10.samples.len(), count);

        // Open both v1.0 and v1.1 in isolated viewers and verify bit-identical 84-f64 telemetry.
        let mut viewer_v10 = SimInstance::from_json_with_replay(init_cfg, 500, 7, true).unwrap();
        let mut viewer_v11 = SimInstance::from_json_with_replay(init_cfg, 500, 7, true).unwrap();
        viewer_v10
            .open_replay_bytes(
                r#"{"source":"fs01replay","sessionId":"s10","replaySessionId":"r10"}"#,
                &v10_bytes,
            )
            .unwrap();
        viewer_v11
            .open_replay_bytes(
                r#"{"source":"fs01replay","sessionId":"s11","replaySessionId":"r11"}"#,
                &v11_bytes,
            )
            .unwrap();
        let mut words_v10 = vec![0.0_f64; count * TELEMETRY_SAMPLE_SCALAR_COUNT];
        let mut words_v11 = vec![0.0_f64; count * TELEMETRY_SAMPLE_SCALAR_COUNT];
        viewer_v10.read_replay_series("r10", &mut words_v10).unwrap();
        viewer_v11.read_replay_series("r11", &mut words_v11).unwrap();
        for i in 0..words_v10.len() {
            assert_eq!(
                words_v10[i].to_bits(),
                words_v11[i].to_bits(),
                "v1.0 vs v1.1 telemetry mismatch at word {i}"
            );
        }

        // Unsupported formatMinor = 2 must be rejected with E_REPLAY_INCOMPATIBLE.
        let mut bad_minor = v11_bytes.clone();
        patch_cbor_kv_f64(&mut bad_minor, "formatMinor", 2.0);
        assert_eq!(
            decode_replay_file(&bad_minor, None, None).err().unwrap().code,
            "E_REPLAY_INCOMPATIBLE"
        );
    }
}
