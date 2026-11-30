use fs01_math::scalar;
use fs01_physics::{
    config::{InputV3, RigConfigV3, SpecV3},
    dynamics::{Evaluation, Sim, SIM_MAX_BACKLOG, SIM_MAX_FRAME_DT, SIM_MAX_SUBSTEPS},
    json_lite::{self, obj_get, JVal, JsonError, JsonWriter},
    replay::{ExperimentIdentity, ReplayError, ReplayRecorder, ReplaySession, RevisionToken},
    sweep::LimitAxle,
    trim::{compute_trim, TrimInput},
    wire::{self, ConfigWarning},
};

use crate::frame::{
    write_frame_words_into, CORE_FRAME_SCALAR_COUNT, EXTENSION_FRAME_SCALAR_COUNT,
};

pub const PROTOCOL_VERSION: u32 = 5;
pub const MAX_SAFE_INTEGER: u64 = 1_u64 << 53;
pub const MAX_SAFE_SEED: u64 = MAX_SAFE_INTEGER - 1;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ApiError {
    pub code: &'static str,
    pub message: String,
}

impl ApiError {
    #[cold]
    #[inline(never)]
    #[must_use]
    pub fn msg(code: &'static str, message: &str) -> Self {
        Self {
            code,
            message: message.to_owned(),
        }
    }

    #[must_use]
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    #[cold]
    #[inline(never)]
    fn bad_config(message: impl Into<String>) -> Self {
        Self::new("E_BAD_CONFIG", message)
    }

    #[cold]
    #[inline(never)]
    fn numerics(message: impl Into<String>) -> Self {
        Self::new("E_NUMERICS", message)
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl std::fmt::Display for ApiError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl std::error::Error for ApiError {}

impl From<ReplayError> for ApiError {
    fn from(error: ReplayError) -> Self {
        Self::new(error.code(), error.message())
    }
}

impl From<JsonError> for ApiError {
    fn from(error: JsonError) -> Self {
        Self::bad_config(error.message)
    }
}

pub type ApiResult<T> = Result<T, ApiError>;

pub(crate) fn hash_hex(hash: &[u8; 32]) -> String {
    json_lite::hash_hex(hash)
}

#[cfg(target_arch = "wasm32")]
pub fn checked_seed(value: f64) -> ApiResult<u64> {
    if !value.is_finite() || value < 0.0 || value.fract() != 0.0 || value > MAX_SAFE_SEED as f64 {
        return Err(ApiError::bad_config(
            "seed must be an integer in [0, 2^53-1]",
        ));
    }
    Ok(value as u64)
}

fn validate_seed(seed: u64) -> ApiResult<()> {
    if seed > MAX_SAFE_SEED {
        Err(ApiError::bad_config("seed must not exceed 2^53-1"))
    } else {
        Ok(())
    }
}

#[inline(never)]
fn bad_field_err(prefix: &str, key: &str) -> ApiError {
    let mut msg = String::with_capacity(prefix.len() + key.len());
    msg.push_str(prefix);
    msg.push_str(key);
    ApiError::bad_config(msg)
}

fn checked_revision(value: f64, name: &str) -> ApiResult<u64> {
    if !value.is_finite() || value < 0.0 || value.fract() != 0.0 || value > MAX_SAFE_SEED as f64 {
        let mut msg = String::from(name);
        msg.push_str(" must be an ECMAScript safe non-negative integer");
        return Err(ApiError::bad_config(msg));
    }
    Ok(value as u64)
}

fn increment_revision(value: u64) -> ApiResult<u64> {
    let next = value
        .checked_add(1)
        .ok_or_else(|| ApiError::new("E_SESSION_EXPIRED", "revision overflow"))?;
    if next >= MAX_SAFE_INTEGER {
        return Err(ApiError::new(
            "E_SESSION_EXPIRED",
            "start a new session before revision reaches 2^53-1",
        ));
    }
    Ok(next)
}

fn geometry_values(spec: &SpecV3) -> [f64; 6] {
    [
        spec.wheelbase,
        spec.track_front,
        spec.track_rear,
        spec.wheel_radius,
        spec.tire_width_f,
        spec.tire_width_r,
    ]
}

fn capture_sweep_sample_into(sim: &mut Sim, dt: f64, out: &mut Evaluation) {
    let seeds = sim.corner_seed;
    let ratios = sim.corner_ratio;
    sim.evaluate_into(dt, out);
    sim.corner_seed = seeds;
    sim.corner_ratio = ratios;
}

struct CompletedSweep {
    request: fs01_physics::sweep::SweepRequest,
    result: fs01_physics::sweep::SweepResult,
    grid: fs01_physics::sweep::SweepGrid,
    base_effective_step: usize,
}

#[inline(never)]
fn req_obj<'a>(obj: &'a [(String, JVal)], key: &str) -> ApiResult<&'a [(String, JVal)]> {
    obj_get(obj, key)
        .and_then(JVal::as_object)
        .ok_or_else(|| bad_field_err("missing or invalid object field ", key))
}

#[inline(never)]
fn req_str<'a>(obj: &'a [(String, JVal)], key: &str) -> ApiResult<&'a str> {
    obj_get(obj, key)
        .and_then(JVal::as_str)
        .ok_or_else(|| bad_field_err("missing or invalid string field ", key))
}

#[inline(never)]
fn req_u64(obj: &[(String, JVal)], key: &str) -> ApiResult<u64> {
    obj_get(obj, key)
        .and_then(JVal::as_u64)
        .ok_or_else(|| bad_field_err("missing or invalid integer field ", key))
}

#[inline(never)]
fn req_u32(obj: &[(String, JVal)], key: &str) -> ApiResult<u32> {
    let v = req_u64(obj, key)?;
    u32::try_from(v).map_err(|_| bad_field_err("integer out of u32 range for ", key))
}

#[inline(never)]
fn opt_usize(obj: &[(String, JVal)], key: &str) -> ApiResult<Option<usize>> {
    match obj_get(obj, key) {
        None | Some(JVal::Null) => Ok(None),
        Some(v) => {
            let n = v
                .as_u64()
                .ok_or_else(|| bad_field_err("invalid non-negative integer for ", key))?;
            usize::try_from(n)
                .map(Some)
                .map_err(|_| bad_field_err("integer overflow for ", key))
        }
    }
}

struct SweepApplyInput<'a> {
    run_id: &'a str,
    cell_index: u32,
    expected: SweepApplyPrecondition<'a>,
}

impl<'a> SweepApplyInput<'a> {
    fn parse(root: &'a JVal) -> ApiResult<Self> {
        let obj = root
            .as_object()
            .ok_or_else(|| ApiError::bad_config("expected sweepApply JSON object"))?;
        let exp = req_obj(obj, "expected")?;
        let rev = req_obj(exp, "revisions")?;
        Ok(Self {
            run_id: req_str(obj, "runId")?,
            cell_index: req_u32(obj, "cellIndex")?,
            expected: SweepApplyPrecondition {
                revisions: fs01_physics::sweep::RevisionToken {
                    geometry_revision: req_u64(rev, "geometryRevision")?,
                    setup_revision: req_u64(rev, "setupRevision")?,
                },
                physics_config_hash: req_str(exp, "physicsConfigHash")?,
                experiment_config_hash: req_str(exp, "experimentConfigHash")?,
                input_event_seq: req_u64(exp, "inputEventSeq")?,
            },
        })
    }
}

struct SweepApplyPrecondition<'a> {
    revisions: fs01_physics::sweep::RevisionToken,
    physics_config_hash: &'a str,
    experiment_config_hash: &'a str,
    input_event_seq: u64,
}

struct OpenReplayInput {
    source: String,
    session_id: String,
    replay_session_id: String,
    initial_sample_index: Option<usize>,
}

impl OpenReplayInput {
    fn parse(json: &str) -> ApiResult<Self> {
        let root = json_lite::parse(json)?;
        let obj = root
            .as_object()
            .ok_or_else(|| ApiError::bad_config("expected openReplay JSON object"))?;
        Ok(Self {
            source: req_str(obj, "source")?.to_owned(),
            session_id: req_str(obj, "sessionId")?.to_owned(),
            replay_session_id: req_str(obj, "replaySessionId")?.to_owned(),
            initial_sample_index: opt_usize(obj, "initialSampleIndex")?,
        })
    }
}

struct ReplayState {
    session: ReplaySession,
    session_id: String,
    replay_session_id: String,
    source: String,
    sample_index: usize,
    live_evaluation: Evaluation,
}

#[inline(never)]
fn build_experiment_sim(
    config: &RigConfigV3,
    step_hz: u32,
    seed: u64,
    revisions: RevisionToken,
    record_replay: bool,
) -> ApiResult<(
    fs01_physics::sweep::SweepIdentity,
    ExperimentIdentity,
    Option<ReplayRecorder>,
    Box<Sim>,
)> {
    let source = config.to_flat_v08();
    let identity =
        fs01_physics::sweep::SweepIdentity::new(&source, &config.input, step_hz, seed)
            .map_err(|error| ApiError::bad_config(error.message))?;
    let recorder_identity =
        ExperimentIdentity::new_with_seed(&source, &config.input, step_hz, seed)?;
    let mut recorder = if record_replay {
        Some(ReplayRecorder::new(
            config.input,
            recorder_identity,
            revisions,
        )?)
    } else {
        None
    };
    let mut sim = Box::new(Sim::new(source));
    sim.apply_input(config.input);
    if let Some(recorder) = recorder.as_mut() {
        recorder.capture(&mut sim)?;
    }
    Ok((identity, recorder_identity, recorder, sim))
}

#[inline(never)]
fn missing_recorder_err() -> ApiError {
    ApiError::new("E_NOT_READY", "replay recorder is unavailable")
}

pub struct SimInstance {
    config: RigConfigV3,
    sim: Box<Sim>,
    recorder: Option<ReplayRecorder>,
    replay_identity: ExperimentIdentity,
    initial_input: InputV3,
    current_input: InputV3,
    input_event_seq: u64,
    segment: u32,
    revisions: RevisionToken,
    step_hz: u32,
    seed: u64,
    identity: fs01_physics::sweep::SweepIdentity,
    excitation_input: Option<JVal>,
    initial_excitation_input: Option<JVal>,
    completed_sweep: Option<CompletedSweep>,
    frame_seq: u64,
    frame_core: [f64; CORE_FRAME_SCALAR_COUNT],
    frame_ext: [f64; EXTENSION_FRAME_SCALAR_COUNT],
    last_evaluation: Box<Evaluation>,
    replay: Option<ReplayState>,
    startup_warnings: Vec<ConfigWarning>,
}

impl SimInstance {
    #[cfg(test)]
    pub fn from_json(config_json: &str, step_hz: u32, seed: u64) -> ApiResult<Self> {
        Self::from_json_with_replay(config_json, step_hz, seed, true)
    }

    #[inline(never)]
    pub fn from_json_with_replay(
        config_json: &str,
        step_hz: u32,
        seed: u64,
        record_replay: bool,
    ) -> ApiResult<Self> {
        if !matches!(step_hz, 500 | 1000 | 2000) {
            return Err(ApiError::bad_config(
                "stepHz must be one of 500, 1000, 2000",
            ));
        }
        validate_seed(seed)?;
        let input = json_lite::parse(config_json)?;
        let excitation_input = input
            .get("input")
            .and_then(JVal::as_object)
            .and_then(|input| obj_get(input, "excitation"))
            .and_then(JVal::as_object)
            .map(|object| JVal::Obj(object.to_vec()));
        let normalized = wire::load_config_v3_lite(&input)
            .map_err(|error| ApiError::bad_config(error.message))?;
        let config = normalized.config;
        let (identity, recorder_identity, recorder, mut sim) =
            build_experiment_sim(&config, step_hz, seed, RevisionToken::default(), record_replay)?;
        let last_evaluation = Box::new(sim.capture_committed());
        let mut frame_core = [0.0; CORE_FRAME_SCALAR_COUNT];
        let mut frame_ext = [0.0; EXTENSION_FRAME_SCALAR_COUNT];
        write_frame_words_into(
            &sim,
            &last_evaluation,
            1,
            RevisionToken::default(),
            false,
            &mut frame_core,
            &mut frame_ext,
        );
        Ok(Self {
            config,
            sim,
            recorder,
            replay_identity: recorder_identity,
            initial_input: config.input,
            current_input: config.input,
            input_event_seq: 0,
            segment: 0,
            revisions: RevisionToken::default(),
            step_hz,
            seed,
            identity,
            initial_excitation_input: excitation_input.clone(),
            excitation_input,
            completed_sweep: None,
            frame_seq: 1,
            frame_core,
            frame_ext,
            last_evaluation,
            replay: None,
            startup_warnings: normalized.warnings,
        })
    }

    #[must_use]
    pub const fn frame_core(&self) -> &[f64; CORE_FRAME_SCALAR_COUNT] {
        &self.frame_core
    }

    #[must_use]
    pub const fn frame_ext(&self) -> &[f64; EXTENSION_FRAME_SCALAR_COUNT] {
        &self.frame_ext
    }

    #[cfg(test)]
    #[must_use]
    pub const fn revisions(&self) -> RevisionToken {
        self.revisions
    }

    #[cfg(test)]
    #[must_use]
    pub const fn sim(&self) -> &Sim {
        &self.sim
    }

    fn sync_timeline_from_recorder(&mut self) {
        if let Some(recorder) = self.recorder.as_ref() {
            self.initial_input = recorder.initial_input;
            self.current_input = recorder.current_input;
            self.input_event_seq = recorder
                .input_events
                .last()
                .map_or(0, |event| event.event_seq);
            self.segment = recorder.segment;
        }
    }

    fn next_input_event_seq(&mut self) -> ApiResult<u64> {
        let next = self
            .input_event_seq
            .checked_add(1)
            .ok_or_else(|| ApiError::new("E_SESSION_EXPIRED", "input event overflow"))?;
        if next > MAX_SAFE_SEED {
            return Err(ApiError::new(
                "E_SESSION_EXPIRED",
                "input event sequence exceeds 2^53-1",
            ));
        }
        self.input_event_seq = next;
        Ok(next)
    }

    fn capture_snapshot_state(&mut self) -> ApiResult<fs01_physics::replay::ReplaySnapshot> {
        if let Some(recorder) = self.recorder.as_ref() {
            Ok(recorder.snapshot(&mut self.sim)?)
        } else {
            Ok(fs01_physics::replay::ReplaySnapshot::capture(
                &mut self.sim,
                self.current_input,
                self.input_event_seq,
                self.replay_identity,
                self.revisions,
            )?)
        }
    }

    fn step_fixed_into(&mut self, dt: f64, out: &mut Evaluation) -> ApiResult<()> {
        if let Some(recorder) = self.recorder.as_mut() {
            recorder.step_into(&mut self.sim, dt, out)?;
            self.sync_timeline_from_recorder();
            return Ok(());
        }

        let reset_count = self.sim.scheduler.reset_count;
        self.sim.step_into(dt, out);
        if self.sim.scheduler.reset_count > reset_count {
            self.segment = self
                .segment
                .checked_add(1)
                .ok_or_else(|| ApiError::new("E_SESSION_EXPIRED", "segment overflow"))?;
            let runtime = self.sim.excitation.ok_or(ReplayError::InvalidSnapshot)?;
            let source = self.sim.reference.source;
            self.current_input = InputV3 {
                steer_deg: self.sim.steer_applied,
                steer_hold: source.steer_hold,
                throttle: self.sim.driver_input.throttle,
                brake: self.sim.driver_input.brake,
                excitation_loop: source.excitation_loop,
                excitation: Some(runtime.spec),
            };
            self.next_input_event_seq()?;
        }
        Ok(())
    }

    fn next_frame_seq(&mut self) -> ApiResult<u64> {
        let next = self
            .frame_seq
            .checked_add(1)
            .ok_or_else(|| ApiError::new("E_SESSION_EXPIRED", "frame sequence overflow"))?;
        if next >= MAX_SAFE_INTEGER {
            return Err(ApiError::new(
                "E_SESSION_EXPIRED",
                "start a new session before frameSeq reaches 2^53-1",
            ));
        }
        self.frame_seq = next;
        Ok(next)
    }

    fn publish_current(&mut self) -> ApiResult<()> {
        let frame_seq = self.next_frame_seq()?;
        write_frame_words_into(
            &self.sim,
            &self.last_evaluation,
            frame_seq,
            self.revisions,
            false,
            &mut self.frame_core,
            &mut self.frame_ext,
        );
        Ok(())
    }

    fn publish(&mut self, evaluation: Evaluation) -> ApiResult<()> {
        *self.last_evaluation = evaluation;
        self.publish_current()
    }

    fn publish_replay(&mut self, sim: &Sim, evaluation: Evaluation) -> ApiResult<()> {
        let frame_seq = self.next_frame_seq()?;
        *self.last_evaluation = evaluation;
        write_frame_words_into(
            sim,
            &self.last_evaluation,
            frame_seq,
            self.revisions,
            true,
            &mut self.frame_core,
            &mut self.frame_ext,
        );
        Ok(())
    }

    fn ensure_live(&self) -> ApiResult<()> {
        if self.replay.is_some() {
            Err(ApiError::new(
                "E_BUSY",
                "close the active replay before modifying the live instance",
            ))
        } else {
            Ok(())
        }
    }

    fn capture_and_publish(&mut self) -> ApiResult<()> {
        let mut eval_box = Box::new(Evaluation::default());
        self.sim.capture_committed_into(&mut eval_box);
        self.last_evaluation = eval_box;
        self.publish_current()
    }

    #[inline(never)]
    fn write_ack_fields(&self, w: &mut JsonWriter) {
        w.fields_u64(
            "effectiveStep,inputEventSeq,frameSeq",
            &[
                self.sim.step_count as u64,
                self.input_event_seq,
                self.frame_seq,
            ],
        );
        w.key("revisions");
        w.begin_obj();
        w.fields_u64(
            "geometryRevision,setupRevision",
            &[
                self.revisions.geometry_revision,
                self.revisions.setup_revision,
            ],
        );
        w.end_obj();
        w.fields_str(
            "physicsConfigHash,experimentConfigHash",
            &[
                &hash_hex(&self.identity.physics_config_hash),
                &hash_hex(&self.identity.experiment_config_hash),
            ],
        );
    }

    #[inline(never)]
    fn write_ack(&self, w: &mut JsonWriter) {
        w.begin_obj();
        self.write_ack_fields(w);
        w.end_obj();
    }

    #[inline(never)]
    pub fn info_json(&self, handle: u32) -> String {
        let mut w = JsonWriter::with_capacity(2048);
        w.begin_obj();
        w.field_u32("protocolVersion", PROTOCOL_VERSION);
        w.field_u32("handle", handle);
        w.key("config");
        wire::write_rig_config_json(&mut w, &self.config);
        w.field_u32("stepHz", self.step_hz);
        w.field_u64("seed", self.seed);
        w.field_bool("recordReplay", self.recorder.is_some());
        w.key("ack");
        self.write_ack(&mut w);
        w.key("warnings");
        wire::write_warnings_json(&mut w, &self.startup_warnings);
        w.end_obj();
        w.finish()
    }

    #[inline(never)]
    pub fn configure(
        &mut self,
        patch_json: &str,
        expected_geometry_revision: f64,
        expected_setup_revision: f64,
    ) -> ApiResult<String> {
        self.ensure_live()?;
        let expected = RevisionToken {
            geometry_revision: checked_revision(
                expected_geometry_revision,
                "expected.geometryRevision",
            )?,
            setup_revision: checked_revision(expected_setup_revision, "expected.setupRevision")?,
        };
        if expected != self.revisions {
            return Err(ApiError::new(
                "E_STALE_REVISION",
                "expected revision does not match current instance revisions",
            ));
        }
        let patch = json_lite::parse(patch_json)?;
        let normalized = wire::apply_config_patch_lite(&self.config, &patch)
            .map_err(|error| ApiError::bad_config(error.message))?;
        let mut next_config = normalized.config;
        next_config.input = self.current_input;
        let physical_changed = next_config.spec != self.config.spec
            || next_config.setup != self.config.setup
            || next_config.condition != self.config.condition;
        if physical_changed {
            let mut next_revisions = self.revisions;
            if geometry_values(&next_config.spec) != geometry_values(&self.config.spec) {
                next_revisions.geometry_revision =
                    increment_revision(next_revisions.geometry_revision)?;
            }
            next_revisions.setup_revision = increment_revision(next_revisions.setup_revision)?;

            let (next_identity, recorder_identity, next_recorder, next_sim) =
                build_experiment_sim(
                    &next_config,
                    self.step_hz,
                    self.seed,
                    next_revisions,
                    self.recorder.is_some(),
                )?;
            self.sim = next_sim;
            self.recorder = next_recorder;
            self.replay_identity = recorder_identity;
            self.initial_input = next_config.input;
            self.current_input = next_config.input;
            self.input_event_seq = 0;
            self.segment = 0;
            self.initial_excitation_input = self.excitation_input.clone();
            self.identity = next_identity;
            self.revisions = next_revisions;
            self.capture_and_publish()?;
        }
        self.config = next_config;
        self.completed_sweep = None;
        let mut w = JsonWriter::with_capacity(2048);
        w.begin_obj();
        w.key("config");
        wire::write_rig_config_json(&mut w, &self.config);
        w.key("ack");
        self.write_ack(&mut w);
        w.key("warnings");
        wire::write_warnings_json(&mut w, &normalized.warnings);
        w.end_obj();
        Ok(w.finish())
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn set_input(&mut self, patch_json: &str) -> ApiResult<String> {
        self.ensure_live()?;
        let patch = json_lite::parse(patch_json)?;
        let normalized = wire::apply_input_patch_lite(&self.current_input, &patch, self.sim.time)
            .map_err(|error| ApiError::bad_config(error.message))?;
        let input = normalized.input;
        if let Some(recorder) = self.recorder.as_mut() {
            recorder.input(&mut self.sim, input)?;
            self.sync_timeline_from_recorder();
        } else {
            self.sim.apply_input(input);
            self.current_input = input;
            self.next_input_event_seq()?;
        }
        self.excitation_input = if input.excitation.is_some() {
            match patch.get("excitation") {
                Some(JVal::Obj(object)) => Some(JVal::Obj(object.clone())),
                Some(JVal::Null) => None,
                _ => self.excitation_input.clone(),
            }
        } else {
            None
        };
        self.config.input = input;
        self.capture_and_publish()?;
        self.completed_sweep = None;
        let mut w = JsonWriter::with_capacity(1024);
        w.begin_obj();
        w.key("input");
        wire::write_input_json(&mut w, &input);
        w.key("effectiveLoop");
        match normalized.effective_loop {
            Some(v) => w.bool(v),
            None => w.null(),
        }
        w.key("ack");
        self.write_ack(&mut w);
        w.key("warnings");
        wire::write_warnings_json(&mut w, &normalized.warnings);
        w.end_obj();
        Ok(w.finish())
    }

    fn ensure_steppable(&self) -> ApiResult<()> {
        if self.sim.solver_failed || !self.sim.flags.finite {
            Err(ApiError::numerics(
                "integration is stopped after a failed/non-finite frame",
            ))
        } else {
            Ok(())
        }
    }

    #[inline(never)]
    pub fn step(&mut self, substeps: u32) -> ApiResult<u32> {
        self.ensure_live()?;
        self.ensure_steppable()?;
        let dt = 1.0 / f64::from(self.step_hz);
        if substeps > 0 {
            let mut eval_box = Box::new(Evaluation::default());
            for _ in 0..substeps {
                self.step_fixed_into(dt, &mut eval_box)?;
            }
            self.last_evaluation = eval_box;
            self.config.input = self.current_input;
            self.publish_current()?;
        }
        Ok(substeps)
    }

    /// Converts wall-clock time to bounded fixed steps, executes them, and
    /// updates the same scheduler counters as Sim::advance.
    #[inline(never)]
    pub fn plan_step(&mut self, frame_dt_seconds: f64) -> ApiResult<u32> {
        self.ensure_live()?;
        self.ensure_steppable()?;
        if !self.sim.scheduler.running {
            return Ok(0);
        }
        let wall = if frame_dt_seconds.is_finite() && frame_dt_seconds > 0.0 {
            frame_dt_seconds
        } else {
            0.0
        };
        let accepted = scalar::js_min(wall, SIM_MAX_FRAME_DT);
        let previous = self.sim.scheduler.accumulator;
        self.sim.scheduler.accumulator += accepted;
        let mut dropped = wall - accepted;
        if self.sim.scheduler.accumulator > SIM_MAX_BACKLOG {
            dropped += self.sim.scheduler.accumulator - SIM_MAX_BACKLOG;
            self.sim.scheduler.accumulator = SIM_MAX_BACKLOG;
        }
        let dt = 1.0 / f64::from(self.step_hz);
        let mut steps = 0_usize;
        let mut eval_box = Box::new(Evaluation::default());
        while self.sim.scheduler.accumulator >= dt && steps < SIM_MAX_SUBSTEPS {
            self.step_fixed_into(dt, &mut eval_box)?;
            self.sim.scheduler.accumulator -= dt;
            steps += 1;
        }
        self.sim.scheduler.last_substeps = steps;
        self.sim.scheduler.last_frame_dt = wall;
        self.sim.scheduler.last_advance = steps as f64 * dt;
        self.sim.scheduler.dropped_time += dropped;
        if wall > 0.0 {
            self.sim.scheduler.time_scale = if wall < dt && steps <= 1 {
                scalar::js_max(
                    0.0,
                    (self.sim.scheduler.last_advance + (self.sim.scheduler.accumulator - previous))
                        / wall,
                )
            } else {
                self.sim.scheduler.last_advance / wall
            };
        } else {
            self.sim.scheduler.time_scale = 1.0;
        }
        if steps > 0 {
            self.last_evaluation = eval_box;
            self.config.input = self.current_input;
            self.publish_current()?;
        }
        Ok(steps as u32)
    }

    pub fn sweep_identity(&self) -> fs01_physics::sweep::SweepIdentity {
        self.identity
    }

    #[inline(never)]
    fn write_command_ack_prefix(&self, w: &mut JsonWriter, command: &str) {
        self.write_ack_fields(w);
        w.field_str("command", command);
        w.field_bool("applied", true);
        w.key("warnings");
        w.begin_arr();
        w.end_arr();
    }

    #[inline(never)]
    fn reset_with_input(&mut self, input: InputV3, full: bool) -> ApiResult<String> {
        self.ensure_live()?;
        let source = self.config.to_flat_v08();
        if let Some(recorder) = self.recorder.as_mut() {
            recorder.reset(&mut self.sim, source, input, false)?;
            recorder.capture(&mut self.sim)?;
            self.sync_timeline_from_recorder();
        } else {
            self.sim.reset(source);
            self.sim.apply_input(input);
            self.segment = self
                .segment
                .checked_add(1)
                .ok_or_else(|| ApiError::new("E_SESSION_EXPIRED", "segment overflow"))?;
            self.current_input = input;
            self.next_input_event_seq()?;
        }
        self.config.input = input;
        if full {
            self.excitation_input = self.initial_excitation_input.clone();
        }
        self.completed_sweep = None;
        self.capture_and_publish()?;
        let mut w = JsonWriter::with_capacity(512);
        w.begin_obj();
        self.write_command_ack_prefix(&mut w, if full { "reset" } else { "resetDynamics" });
        w.end_obj();
        Ok(w.finish())
    }

    pub fn reset(&mut self) -> ApiResult<String> {
        self.reset_with_input(self.initial_input, true)
    }

    pub fn reset_dynamics(&mut self) -> ApiResult<String> {
        self.reset_with_input(self.current_input, false)
    }

    #[inline(never)]
    pub(crate) fn register_packed_sweep(
        &mut self,
        request: fs01_physics::sweep::SweepRequest,
        status: fs01_physics::sweep::SweepRunStatus,
        completed_count: u32,
        packed_words: &[f64],
    ) -> ApiResult<()> {
        self.validate_sweep_request(&request)?;
        let grid = fs01_physics::sweep::SweepGrid::new_with_identity(&request, &self.sweep_identity())
            .map_err(|error| ApiError::new("E_SWEEP_INVALID", error.message))?;
        let total = grid.len();
        let metric_count = request.metrics.len();
        let stride = 4 + metric_count;
        if packed_words.len() != total * stride {
            return Err(ApiError::msg("E_SWEEP_INVALID", "packed sweep word length mismatch"));
        }
        let mut cell_status = Vec::with_capacity(total);
        let mut cell_trim = Vec::with_capacity(total);
        let mut metrics: Vec<fs01_physics::sweep::SweepMetricSeries> = request
            .metrics
            .iter()
            .map(|&metric| fs01_physics::sweep::SweepMetricSeries {
                metric,
                values: Vec::with_capacity(total),
            })
            .collect();
        for i in 0..total {
            let row = &packed_words[i * stride..(i + 1) * stride];
            let code_f = row[0];
            if !code_f.is_finite()
                || code_f < 0.0
                || code_f.fract() != 0.0
                || code_f > f64::from(u16::MAX)
            {
                return Err(ApiError::msg("E_SWEEP_INVALID", "invalid cellStatus integer"));
            }
            cell_status.push(code_f as u16);
            let limit_axle = match row[3] {
                0.0 => None,
                1.0 => Some(LimitAxle::Front),
                2.0 => Some(LimitAxle::Rear),
                _ => return Err(ApiError::msg("E_SWEEP_INVALID", "invalid limitAxle code")),
            };
            cell_trim.push(fs01_physics::sweep::SweepTrimCell {
                achieved_lat_g: row[1],
                max_lat_g: row[2],
                limit_axle,
            });
            for m in 0..metric_count {
                metrics[m].values.push(row[4 + m]);
            }
        }
        let result = fs01_physics::sweep::SweepResult {
            run_id: request.run_id.clone(),
            status,
            axes: grid.axes.clone(),
            metrics,
            cell_status,
            cell_trim,
            physics_config_hash: grid.physics_config_hash.clone(),
            experiment_config_hash: grid.experiment_config_hash.clone(),
            sweep_request_hash: grid.sweep_request_hash.clone(),
            duration_s: request.duration_s,
            step_hz: request.step_hz,
            seed: request.seed,
            total_steps: grid.total_steps,
            active_steps: grid.active_steps,
            tail_steps: grid.tail_steps,
            sample_stride: grid.sample_stride,
            completed_count: completed_count as usize,
            error: None,
            base_revisions: request.base_revisions,
            base_input_event_seq: request.base_input_event_seq,
        };
        self.commit_sweep_result(request, grid, result);
        Ok(())
    }

    pub(crate) fn commit_sweep_result(
        &mut self,
        request: fs01_physics::sweep::SweepRequest,
        grid: fs01_physics::sweep::SweepGrid,
        result: fs01_physics::sweep::SweepResult,
    ) {
        self.completed_sweep = if result.status == fs01_physics::sweep::SweepRunStatus::Completed
            && result.completed_count == grid.len()
        {
            Some(CompletedSweep {
                request,
                result,
                grid,
                base_effective_step: self.sim.step_count,
            })
        } else {
            None
        };
    }

    #[cfg(test)]
    #[inline(never)]
    pub fn store_sweep_result(
        &mut self,
        request: fs01_physics::sweep::SweepRequest,
        result: fs01_physics::sweep::SweepResult,
    ) -> ApiResult<()> {
        let grid =
            fs01_physics::sweep::SweepGrid::new_with_identity(&request, &self.sweep_identity())
                .map_err(|error| ApiError::new("E_SWEEP_INVALID", error.message))?;
        let coherent = result.run_id == request.run_id
            && result.physics_config_hash == grid.physics_config_hash
            && result.experiment_config_hash == grid.experiment_config_hash
            && result.sweep_request_hash == grid.sweep_request_hash
            && result.axes == grid.axes
            && result.total_steps == grid.total_steps
            && result.active_steps == grid.active_steps
            && result.tail_steps == grid.tail_steps
            && result.sample_stride == grid.sample_stride
            && result.step_hz == request.step_hz
            && result.seed == request.seed
            && result.base_revisions == request.base_revisions
            && result.base_input_event_seq == request.base_input_event_seq
            && result.cell_status.len() == grid.len()
            && result.cell_trim.len() == grid.len()
            && result.metrics.len() == request.metrics.len()
            && result
                .metrics
                .iter()
                .all(|series| series.values.len() == grid.len());
        if !coherent {
            return Err(ApiError::new(
                "E_SWEEP_INVALID",
                "sweep result metadata does not match its request and grid",
            ));
        }
        let complete = result.status == fs01_physics::sweep::SweepRunStatus::Completed
            && result.completed_count == grid.len();
        self.completed_sweep = if complete {
            Some(CompletedSweep {
                request,
                result,
                grid,
                base_effective_step: self.sim.step_count,
            })
        } else {
            None
        };
        Ok(())
    }

    #[cfg(test)]
    pub fn register_sweep_result(
        &mut self,
        request: fs01_physics::sweep::SweepRequest,
        result: fs01_physics::sweep::SweepResult,
    ) -> ApiResult<()> {
        self.validate_sweep_request(&request)?;
        self.store_sweep_result(request, result)
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn sweep_apply(&mut self, request_json: &str) -> ApiResult<String> {
        self.ensure_live()?;
        let root = json_lite::parse(request_json)?;
        let apply = SweepApplyInput::parse(&root)?;
        let completed = self.completed_sweep.as_ref().ok_or_else(|| {
            ApiError::msg(
                "E_STALE_REVISION",
                "no completed sweep is retained for this session",
            )
        })?;
        const STALE_MSG: &str = "sweepApply base, identity, revisions, or input timeline is stale";
        let request = &completed.request;
        let result = &completed.result;
        self.validate_sweep_request(request).map_err(|err| {
            ApiError::new(
                if err.code == "E_BUSY" { "E_BUSY" } else { "E_STALE_REVISION" },
                STALE_MSG,
            )
        })?;
        let current_physics = hash_hex(&self.identity.physics_config_hash);
        let current_experiment = hash_hex(&self.identity.experiment_config_hash);
        let current_matches = apply.run_id == request.run_id
            && apply.expected.revisions.geometry_revision == self.revisions.geometry_revision
            && apply.expected.revisions.setup_revision == self.revisions.setup_revision
            && apply.expected.physics_config_hash == current_physics
            && apply.expected.experiment_config_hash == current_experiment
            && result.physics_config_hash == current_physics
            && result.experiment_config_hash == current_experiment
            && apply.expected.input_event_seq == self.input_event_seq
            && self.sim.step_count == completed.base_effective_step;
        if !current_matches {
            return Err(ApiError::msg("E_STALE_REVISION", STALE_MSG));
        }
        let index = apply.cell_index as usize;
        if index >= completed.grid.len() {
            return Err(ApiError::msg(
                "E_SWEEP_INVALID",
                "cellIndex is outside the sweep grid",
            ));
        }
        if result.cell_status.get(index).copied() != Some(0) {
            return Err(ApiError::msg(
                "E_SWEEP_INVALID",
                "sweep cell is not a successful applicable cell",
            ));
        }
        // Re-execute the authoritative cell, including CellStatistics and its
        // 100 Hz sampling path, before trusting any retained aggregate values.
        let metric_count = request.metrics.len();
        if metric_count > 12 {
            return Err(ApiError::msg("E_SWEEP_INVALID", "too many sweep metrics"));
        }
        let mut cell_scratch = Box::new(fs01_physics::dynamics::SweepStepScratch::new());
        let mut cell_metrics = [0.0_f64; 12];
        let (cell_status, cell_trim) = fs01_physics::sweep::execute_cell_into_slice(
            request,
            &completed.grid,
            index,
            &mut cell_scratch,
            &mut cell_metrics[..metric_count],
        );
        let stored_trim = result.cell_trim[index];
        let metrics_match = result
            .metrics
            .iter()
            .zip(&cell_metrics[..metric_count])
            .all(|(series, value)| {
                series
                    .values
                    .get(index)
                    .is_some_and(|stored| stored.to_bits() == value.to_bits())
            });
        let trim_match = stored_trim.achieved_lat_g.to_bits() == cell_trim.achieved_lat_g.to_bits()
            && stored_trim.max_lat_g.to_bits() == cell_trim.max_lat_g.to_bits()
            && stored_trim.limit_axle == cell_trim.limit_axle;
        if cell_status != fs01_physics::sweep::CellStatus::Ok || !metrics_match || !trim_match {
            return Err(ApiError::msg(
                "E_SWEEP_INVALID",
                "retained sweep cell does not match a fresh real execution",
            ));
        }

        let (total_steps, active_steps, tail_steps, grid_samples, grid_dt, sample_stride) = (
            completed.grid.total_steps,
            completed.grid.active_steps,
            completed.grid.tail_steps,
            completed.grid.sample_count,
            completed.grid.dt,
            completed.grid.sample_stride,
        );

        // This constructor starts from request.base and writes exactly the two
        // selected axes. View and current input are session state, not sweep axes.
        let mut next_config = fs01_physics::sweep::config_for_cell(request, &completed.grid, index)
            .map_err(|error| ApiError::new("E_SWEEP_INVALID", error.message))?;
        next_config.input = self.current_input;
        next_config.view = self.config.view;
        let mut next_revisions = self.revisions;
        next_revisions.setup_revision = increment_revision(next_revisions.setup_revision)?;

        // Build and execute every fallible candidate before committing any live
        // field. A stale cell, failed trim, recorder error or non-finite run thus
        // leaves the current car and its timeline untouched.
        let source = next_config.to_flat_v08();
        let (next_identity, recorder_identity, mut next_recorder, mut next_sim) =
            build_experiment_sim(
                &next_config,
                self.step_hz,
                self.seed,
                next_revisions,
                self.recorder.is_some(),
            )?;

        // sweepApply creates a new experiment, then performs an explicit t=0
        // reset and trimApply. Both events belong to the new timeline.
        let mut next_segment = 0_u32;
        let mut next_input_event_seq = 0_u64;
        if let Some(recorder) = next_recorder.as_mut() {
            recorder.reset(&mut next_sim, source, next_config.input, false)?;
            recorder.capture(&mut next_sim)?;
        } else {
            next_sim.reset(source);
            next_sim.apply_input(next_config.input);
            next_segment = 1;
            next_input_event_seq = 1;
        }
        let trim = compute_trim(
            &TrimInput::new(&next_sim.reference.source).with_reference(&next_sim.reference),
        );
        if !trim.feasible {
            return Err(ApiError::msg(
                "E_SWEEP_INVALID",
                "a successful sweep cell must remain trim-feasible during apply",
            ));
        }
        if let Some(recorder) = next_recorder.as_mut() {
            recorder.apply_trim(&mut next_sim, &trim)?;
        } else {
            next_sim.apply_trim(&trim);
            next_input_event_seq = 2;
        }
        next_sim.apply_input(request.base.input);

        let mut eval_box = Box::new(Evaluation::default());
        next_sim.capture_committed_into(&mut eval_box);
        let mut sample_count = 0_usize;
        for step in 1..=total_steps {
            if let Some(recorder) = next_recorder.as_mut() {
                recorder.step_into(&mut next_sim, grid_dt, &mut eval_box)?;
            } else {
                next_sim.step_into(grid_dt, &mut eval_box);
            }
            if next_sim.solver_failed || !next_sim.flags.finite {
                return Err(ApiError::numerics(
                    "sweepApply integration stopped after a failed/non-finite frame",
                ));
            }
            if step % sample_stride == 0 {
                // Match execute_cell's sample-boundary evaluation exactly. The
                // shared CellStatistics pass above remains the sole metric math.
                capture_sweep_sample_into(&mut next_sim, grid_dt, &mut eval_box);
                sample_count += 1;
            }
        }
        if next_sim.step_count != total_steps || sample_count != grid_samples {
            return Err(ApiError::msg(
                "E_INTERNAL",
                "sweepApply did not execute the captured grid steps and samples",
            ));
        }
        if let Some(recorder) = next_recorder.as_ref() {
            next_segment = recorder.segment;
            next_input_event_seq = recorder
                .input_events
                .last()
                .map_or(0, |event| event.event_seq);
        }

        let next_frame_seq = self
            .frame_seq
            .checked_add(1)
            .ok_or_else(|| ApiError::msg("E_SESSION_EXPIRED", "frame sequence overflow"))?;
        if next_frame_seq >= MAX_SAFE_INTEGER {
            return Err(ApiError::msg(
                "E_SESSION_EXPIRED",
                "start a new session before frameSeq reaches 2^53-1",
            ));
        }
        let initial_excitation_input = self.excitation_input.clone();

        self.config = next_config;
        self.sim = next_sim;
        self.recorder = next_recorder;
        self.replay_identity = recorder_identity;
        self.initial_input = next_config.input;
        self.current_input = next_config.input;
        self.input_event_seq = next_input_event_seq;
        self.segment = next_segment;
        self.initial_excitation_input = initial_excitation_input;
        self.identity = next_identity;
        self.revisions = next_revisions;
        self.completed_sweep = None;
        self.frame_seq = next_frame_seq;
        self.last_evaluation = eval_box;
        write_frame_words_into(
            &self.sim,
            &self.last_evaluation,
            next_frame_seq,
            next_revisions,
            false,
            &mut self.frame_core,
            &mut self.frame_ext,
        );
        let mut w = JsonWriter::with_capacity(1024);
        w.begin_obj();
        self.write_command_ack_prefix(&mut w, "sweepApply");
        w.field_usize("cellIndex", index);
        w.key("metrics");
        w.f64_slice(&cell_metrics[..metric_count]);
        w.key("trim");
        w.begin_obj();
        w.field_f64("achievedLatG", cell_trim.achieved_lat_g);
        w.field_f64("maxLatG", cell_trim.max_lat_g);
        w.field_opt_str(
            "limitAxle",
            cell_trim.limit_axle.map(|axle| match axle {
                LimitAxle::Front => "front",
                LimitAxle::Rear => "rear",
            }),
        );
        w.end_obj();
        w.fields_u64(
            "totalSteps,activeSteps,tailSteps,sampleCount",
            &[
                total_steps as u64,
                active_steps as u64,
                tail_steps as u64,
                sample_count as u64,
            ],
        );
        w.end_obj();
        Ok(w.finish())
    }

    #[inline(never)]
    pub fn validate_sweep_request(
        &self,
        request: &fs01_physics::sweep::SweepRequest,
    ) -> ApiResult<()> {
        self.ensure_live()?;
        let event_seq = self.input_event_seq;
        let base_matches = request.base.spec == self.config.spec
            && request.base.setup == self.config.setup
            && request.base.condition == self.config.condition
            && request.base.input == self.current_input
            && request.base_revisions.geometry_revision == self.revisions.geometry_revision
            && request.base_revisions.setup_revision == self.revisions.setup_revision
            && request.base_input_event_seq == event_seq;
        if !base_matches {
            return Err(ApiError::new(
                "E_STALE_REVISION",
                "sweep base no longer matches the live instance",
            ));
        }
        if request.step_hz != self.step_hz || request.seed != self.seed {
            return Err(ApiError::new(
                "E_STALE_REVISION",
                "sweep stepHz or seed differs from the captured experiment",
            ));
        }
        fs01_physics::sweep::SweepGrid::new_with_identity(request, &self.sweep_identity())
            .map_err(|error| ApiError::new("E_SWEEP_INVALID", error.message))?;
        Ok(())
    }

    fn replay_state(&self, replay_session_id: &str) -> ApiResult<&ReplayState> {
        let state = self
            .replay
            .as_ref()
            .ok_or_else(|| ApiError::new("E_NOT_READY", "no replay session is open"))?;
        if state.replay_session_id != replay_session_id {
            return Err(ApiError::new(
                "E_NOT_READY",
                "replaySessionId does not match the active session",
            ));
        }
        Ok(state)
    }

    #[inline(never)]
    fn replay_info(&self) -> ApiResult<String> {
        let state = self
            .replay
            .as_ref()
            .ok_or_else(|| ApiError::new("E_NOT_READY", "no replay session is open"))?;
        let recorder = self.recorder.as_ref().ok_or_else(missing_recorder_err)?;
        let sample = recorder
            .ring
            .get(state.sample_index)
            .ok_or_else(|| ApiError::new("E_BAD_SEQUENCE", "replay cursor is out of range"))?;
        let snapshot = &sample.snapshot;
        let mut w = JsonWriter::with_capacity(768);
        w.begin_obj();
        w.field_str("replaySessionId", &state.replay_session_id);
        w.field_str("sessionId", &state.session_id);
        w.field_str("source", &state.source);
        w.field_bool("active", true);
        w.field_usize("sampleIndex", state.sample_index);
        w.field_usize("sampleCount", recorder.ring.len());
        w.field_u32("segment", sample.segment);
        w.field_f64("t", snapshot.t);
        w.field_f64("liveTime", state.session.live_time);
        w.field_usize("stepCount", snapshot.step_count);
        w.field_u64("inputEventSeq", snapshot.input_event_seq);
        w.key("revisions");
        w.begin_obj();
        w.field_u64("geometryRevision", snapshot.revisions.geometry_revision);
        w.field_u64("setupRevision", snapshot.revisions.setup_revision);
        w.end_obj();
        w.field_str("physicsConfigHash", &hash_hex(&self.identity.physics_config_hash));
        w.field_str(
            "experimentConfigHash",
            &hash_hex(&self.identity.experiment_config_hash),
        );
        w.end_obj();
        Ok(w.finish())
    }

    #[inline(never)]
    pub fn open_replay(&mut self, request_json: &str) -> ApiResult<String> {
        self.ensure_live()?;
        if self.recorder.is_none() {
            return Err(ApiError::new(
                "E_UNSUPPORTED",
                "recordReplay=false disables the live ring",
            ));
        }
        let request = OpenReplayInput::parse(request_json)?;
        if request.source != "live-ring" {
            return Err(ApiError::new(
                "E_REPLAY_INCOMPATIBLE",
                "fs01replay file decoding is unavailable; source must be live-ring",
            ));
        }
        if request.session_id.is_empty() || request.replay_session_id.is_empty() {
            return Err(ApiError::bad_config(
                "sessionId and replaySessionId must be non-empty",
            ));
        }
        let ring_len = self
            .recorder
            .as_ref()
            .ok_or_else(missing_recorder_err)?
            .ring
            .len();
        let index = request
            .initial_sample_index
            .unwrap_or_else(|| ring_len.saturating_sub(1));
        if index >= ring_len {
            return Err(ApiError::new(
                "E_BAD_SEQUENCE",
                "initialSampleIndex is outside the live ring",
            ));
        }
        let recorder = self.recorder.as_mut().ok_or_else(missing_recorder_err)?;
        let mut session = ReplaySession::open(recorder, &mut self.sim)?;
        let scratch = match session.seek(recorder, index) {
            Ok(scratch) => scratch,
            Err(error) => {
                session.close(recorder, &mut self.sim)?;
                return Err(error.into());
            }
        };
        self.replay = Some(ReplayState {
            session,
            session_id: request.session_id,
            replay_session_id: request.replay_session_id,
            source: request.source,
            sample_index: index,
            live_evaluation: *self.last_evaluation,
        });
        self.publish_replay(&scratch.sim, scratch.evaluation)?;
        self.replay_info()
    }

    #[inline(never)]
    pub fn seek_replay(&mut self, replay_session_id: &str, sample_index: u32) -> ApiResult<String> {
        let scratch = {
            let state = self
                .replay
                .as_mut()
                .ok_or_else(|| ApiError::new("E_NOT_READY", "no replay session is open"))?;
            if state.replay_session_id != replay_session_id {
                return Err(ApiError::new(
                    "E_NOT_READY",
                    "replaySessionId does not match the active session",
                ));
            }
            let scratch = state.session.seek(
                self.recorder.as_ref().ok_or_else(missing_recorder_err)?,
                sample_index as usize,
            )?;
            state.sample_index = sample_index as usize;
            scratch
        };
        self.publish_replay(&scratch.sim, scratch.evaluation)?;
        self.replay_info()
    }

    #[inline(never)]
    fn step_replay(&mut self, replay_session_id: &str, forward: bool) -> ApiResult<String> {
        let scratch = {
            let state = self
                .replay
                .as_mut()
                .ok_or_else(|| ApiError::new("E_NOT_READY", "no replay session is open"))?;
            if state.replay_session_id != replay_session_id {
                return Err(ApiError::new(
                    "E_NOT_READY",
                    "replaySessionId does not match the active session",
                ));
            }
            let recorder = self.recorder.as_ref().ok_or_else(missing_recorder_err)?;
            let scratch = if forward {
                state.session.step_forward(recorder)?
            } else {
                state.session.step_backward(recorder)?
            };
            state.sample_index = if forward {
                state.sample_index.checked_add(1)
            } else {
                state.sample_index.checked_sub(1)
            }
            .ok_or_else(|| ApiError::new("E_BAD_SEQUENCE", "replay cursor overflow"))?;
            scratch
        };
        self.publish_replay(&scratch.sim, scratch.evaluation)?;
        self.replay_info()
    }

    pub fn step_forward(&mut self, replay_session_id: &str) -> ApiResult<String> {
        self.step_replay(replay_session_id, true)
    }

    pub fn step_backward(&mut self, replay_session_id: &str) -> ApiResult<String> {
        self.step_replay(replay_session_id, false)
    }

    #[inline(never)]
    pub fn close_replay(&mut self, replay_session_id: &str) -> ApiResult<String> {
        self.replay_state(replay_session_id)?;
        let recorder = self.recorder.as_mut().ok_or_else(missing_recorder_err)?;
        let mut state = self
            .replay
            .take()
            .ok_or_else(|| ApiError::new("E_NOT_READY", "no replay session is open"))?;
        let report = state.session.close(recorder, &mut self.sim)?;
        self.publish(state.live_evaluation)?;
        let mut w = JsonWriter::with_capacity(512);
        w.begin_obj();
        w.field_bool("bitwiseIdentical", report.bitwise_identical);
        w.key("ack");
        self.write_ack(&mut w);
        w.end_obj();
        Ok(w.finish())
    }

    #[inline(never)]
    pub fn trim_json(&self) -> String {
        let result = compute_trim(
            &TrimInput::new(&self.sim.reference.source).with_reference(&self.sim.reference),
        );
        let mut w = JsonWriter::with_capacity(1024);
        w.begin_obj();
        w.key("result");
        crate::snapshot::write_trim_json(&mut w, &result);
        w.key("ack");
        self.write_ack(&mut w);
        w.end_obj();
        w.finish()
    }

    #[inline(never)]
    pub fn capture_snapshot_json(&mut self) -> ApiResult<String> {
        self.ensure_live()?;
        let snapshot = self.capture_snapshot_state()?;
        if snapshot.t != self.frame_core[1]
            || snapshot.revisions != self.revisions
            || snapshot.step_count != self.sim.step_count
        {
            return Err(ApiError::new(
                "E_INTERNAL",
                "snapshot and displayed frame belong to different instants",
            ));
        }
        Ok(crate::snapshot::telemetry_to_json(
            &snapshot,
            &self.identity,
            self.excitation_input.as_ref(),
            self.frame_seq,
            &self.frame_core,
            &self.frame_ext,
            &self.last_evaluation,
        ))
    }

    #[cfg(test)]
    pub fn replay_snapshot(&mut self) -> ApiResult<fs01_physics::replay::ReplaySnapshot> {
        self.capture_snapshot_state()
    }
}

#[cfg(test)]
mod tests {
    use fs01_physics::{
        replay::{InputEventKind, ReplaySnapshot},
        sweep::{self, CancellationToken, CellStatus, SweepRequest, SweepResult, SweepRunStatus},
    };
    use serde_json::{json, Value};

    use super::*;

    fn request(instance: &SimInstance, run_id: &str, duration_s: f64) -> SweepRequest {
        let info: Value = serde_json::from_str(&instance.info_json(0)).unwrap();
        serde_json::from_value(json!({
            "runId": run_id,
            "base": {
                "spec": info["config"]["spec"],
                "setup": info["config"]["setup"],
                "condition": info["config"]["condition"],
                "input": info["config"]["input"],
            },
            "baseRevisions": info["ack"]["revisions"],
            "baseInputEventSeq": info["ack"]["inputEventSeq"],
            "axes": [
                {"path":"setup.wheelRateF","start":100.0,"end":101.0,"count":16},
                {"path":"setup.dampingR","start":0.3,"end":0.31,"count":16}
            ],
            "metrics": ["cplvN", "minGapMm"],
            "durationS": duration_s,
            "stepHz": 500,
            "seed": info["seed"],
            "tailPolicy": "preset"
        }))
        .unwrap()
    }

    fn completed_result(instance: &SimInstance, request: &SweepRequest) -> SweepResult {
        let result = sweep::run_sequential_with_identity(
            request,
            &CancellationToken::new(),
            &instance.sweep_identity(),
        )
        .unwrap();
        assert_eq!(result.status, SweepRunStatus::Completed);
        assert_eq!(result.completed_count, 256);
        result
    }

    fn apply_request(instance: &SimInstance, run_id: &str, cell_index: usize) -> String {
        let info: Value = serde_json::from_str(&instance.info_json(0)).unwrap();
        json!({
            "runId": run_id,
            "cellIndex": cell_index,
            "expected": {
                "revisions": info["ack"]["revisions"],
                "physicsConfigHash": info["ack"]["physicsConfigHash"],
                "experimentConfigHash": info["ack"]["experimentConfigHash"],
                "inputEventSeq": info["ack"]["inputEventSeq"],
            }
        })
        .to_string()
    }

    #[test]
    fn sweep_apply_runs_and_samples_the_exact_cell_in_a_new_recorded_experiment() {
        let mut instance = SimInstance::from_json("{}", 500, 0).unwrap();
        instance
            .set_input(
                r#"{"throttle":0.4,"excitation":{"kind":"stepSteer","startTime":0.0,"duration":0.05,"loop":false,"loopMode":"continuous","cycleCount":1,"params":{"steerDeg":2.0}}}"#,
            )
            .unwrap();
        let request = request(&instance, "apply-real-cell", 0.46);
        let result = completed_result(&instance, &request);
        instance
            .register_sweep_result(request.clone(), result.clone())
            .unwrap();
        let grid =
            sweep::SweepGrid::new_with_identity(&request, &instance.sweep_identity()).unwrap();
        let index = result
            .cell_status
            .iter()
            .position(|status| *status == CellStatus::Ok as u16)
            .expect("at least one successful real cell");
        let cell = sweep::execute_cell(&request, &grid, index);
        let previous_identity = instance.sweep_identity();
        let previous_revisions = instance.revisions;
        let previous_view = instance.config.view;

        let applied: Value = serde_json::from_str(
            &instance
                .sweep_apply(&apply_request(&instance, &request.run_id, index))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(applied["effectiveStep"], 230);
        assert_eq!(applied["inputEventSeq"], 2);
        assert_eq!(applied["totalSteps"], 230);
        assert_eq!(applied["activeSteps"], 25);
        assert_eq!(applied["tailSteps"], 200);
        assert_eq!(applied["sampleCount"], 46);
        assert_eq!(applied["cellIndex"], index);
        for (metric_index, value) in cell.metrics.iter().enumerate() {
            assert_eq!(
                applied["metrics"][metric_index].as_f64().unwrap().to_bits(),
                value.to_bits()
            );
            assert_eq!(
                result.metrics[metric_index].values[index].to_bits(),
                value.to_bits()
            );
        }
        assert_eq!(
            applied["trim"]["achievedLatG"].as_f64().unwrap().to_bits(),
            cell.trim.achieved_lat_g.to_bits()
        );
        assert_eq!(
            applied["trim"]["maxLatG"].as_f64().unwrap().to_bits(),
            cell.trim.max_lat_g.to_bits()
        );

        let (ix, iy) = grid.coordinates(index);
        let mut expected_setup = request.base.setup;
        request.axes[0]
            .path
            .set(&mut expected_setup, grid.axes[0].values[ix]);
        request.axes[1]
            .path
            .set(&mut expected_setup, grid.axes[1].values[iy]);
        assert_eq!(instance.config.spec, request.base.spec);
        assert_eq!(instance.config.setup, expected_setup);
        assert_eq!(instance.config.condition, request.base.condition);
        assert_eq!(instance.config.view, previous_view);
        assert_eq!(instance.current_input, request.base.input);
        assert_eq!(instance.initial_input, request.base.input);
        assert_eq!(instance.sim.step_count, grid.total_steps);
        assert_eq!(instance.sim.scheduler.reset_count, 1);
        assert_eq!(
            instance.revisions.setup_revision,
            previous_revisions.setup_revision + 1
        );
        assert_eq!(
            instance.revisions.geometry_revision,
            previous_revisions.geometry_revision
        );
        assert_ne!(
            instance.sweep_identity().experiment_config_hash,
            previous_identity.experiment_config_hash
        );
        assert!(instance.completed_sweep.is_none());

        let recorder = instance.recorder.as_ref().unwrap();
        assert_eq!(recorder.input_events.len(), 2);
        assert!(matches!(
            recorder.input_events[0].kind,
            InputEventKind::Reset
        ));
        assert!(matches!(
            recorder.input_events[1].kind,
            InputEventKind::TrimApply
        ));
        for (event_index, event) in recorder.input_events.iter().enumerate() {
            assert_eq!(event.event_seq, event_index as u64 + 1);
            assert_eq!(event.segment, 1);
            assert_eq!(event.effective_step, 0);
            assert_eq!(event.resulting_input, request.base.input);
            assert!(event.trim.is_some());
        }

        // Independent final-state oracle: the same public cell constructor,
        // trim, input, fixed steps and sample-boundary evaluations. Only the
        // intentional reset counter differs from execute_cell's fresh Sim.
        let config = sweep::config_for_cell(&request, &grid, index).unwrap();
        let source = config.to_flat_v08();
        let mut reference = Sim::new(source);
        let trim = compute_trim(&TrimInput::new(&source).with_reference(&reference.reference));
        reference.apply_trim(&trim);
        reference.apply_input(request.base.input);
        let mut tmp_eval = Evaluation::default();
        for step in 1..=grid.total_steps {
            reference.step_into(grid.dt, &mut tmp_eval);
            if step % grid.sample_stride == 0 {
                capture_sweep_sample_into(&mut reference, grid.dt, &mut tmp_eval);
            }
        }
        reference.scheduler.reset_count = 1;
        let expected_snapshot = ReplaySnapshot::capture(
            &mut reference,
            request.base.input,
            2,
            instance.replay_identity,
            instance.revisions,
        )
        .unwrap();
        let actual_snapshot = instance.replay_snapshot().unwrap();
        assert!(actual_snapshot.bitwise_eq(&expected_snapshot));

        let telemetry: Value =
            serde_json::from_str(&instance.capture_snapshot_json().unwrap()).unwrap();
        assert_eq!(telemetry["replay"]["stepCount"], 230);
        assert_eq!(telemetry["replay"]["inputEventSeq"], 2);
        assert!((telemetry["replay"]["t"].as_f64().unwrap() - 0.46).abs() < 1e-12);
    }

    #[test]
    fn sweep_apply_rejects_invalid_or_advanced_live_state_without_any_mutation() {
        let mut instance = SimInstance::from_json("{}", 500, 0).unwrap();
        instance.set_input(r#"{"throttle":0.4}"#).unwrap();
        let request = request(&instance, "apply-stale", 0.02);
        let result = completed_result(&instance, &request);
        instance
            .register_sweep_result(request.clone(), result)
            .unwrap();
        let before = instance.capture_snapshot_json().unwrap();
        let invalid = instance
            .sweep_apply(&apply_request(&instance, &request.run_id, 256))
            .unwrap_err();
        assert_eq!(invalid.code, "E_SWEEP_INVALID");
        assert_eq!(instance.capture_snapshot_json().unwrap(), before);

        // Stepping alone changes neither revision nor inputEventSeq. The
        // captured effectiveStep precondition must nevertheless reject apply.
        instance.step(5).unwrap();
        let after_step = instance.capture_snapshot_json().unwrap();
        let stale = instance
            .sweep_apply(&apply_request(&instance, &request.run_id, 0))
            .unwrap_err();
        assert_eq!(stale.code, "E_STALE_REVISION");
        assert_eq!(instance.capture_snapshot_json().unwrap(), after_step);

        instance.set_input(r#"{"throttle":0.5}"#).unwrap();
        let after_input = instance.capture_snapshot_json().unwrap();
        let stale = instance
            .sweep_apply(&apply_request(&instance, &request.run_id, 0))
            .unwrap_err();
        assert_eq!(stale.code, "E_STALE_REVISION");
        assert_eq!(instance.capture_snapshot_json().unwrap(), after_input);
    }
}
