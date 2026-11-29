use std::fmt::Write as _;

use fs01_math::scalar;
use fs01_physics::{
    config::{InputV3, PlaybackRate, RigConfigV3, SpecV3},
    dynamics::{Evaluation, Sim, SIM_MAX_BACKLOG, SIM_MAX_FRAME_DT, SIM_MAX_SUBSTEPS},
    replay::{ExperimentIdentity, ReplayError, ReplayRecorder, ReplaySession, RevisionToken},
    trim::{compute_trim, TrimInput},
    wire::{self, ConfigWarning},
};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::frame::{write_frame, write_frame_into, FramePair};

pub const PROTOCOL_VERSION: u32 = 5;
pub const MAX_SAFE_INTEGER: u64 = 1_u64 << 53;
pub const MAX_SAFE_SEED: u64 = MAX_SAFE_INTEGER - 1;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ApiError {
    pub code: &'static str,
    pub message: String,
}

impl ApiError {
    #[must_use]
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    fn bad_config(message: impl Into<String>) -> Self {
        Self::new("E_BAD_CONFIG", message)
    }

    fn numerics(message: impl Into<String>) -> Self {
        Self::new("E_NUMERICS", message)
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for ApiError {}

impl From<ReplayError> for ApiError {
    fn from(error: ReplayError) -> Self {
        Self::new(error.code(), format!("replay operation failed: {error:?}"))
    }
}

impl From<serde_json::Error> for ApiError {
    fn from(error: serde_json::Error) -> Self {
        Self::bad_config(error.to_string())
    }
}

pub type ApiResult<T> = Result<T, ApiError>;

pub(crate) fn hash_hex(hash: &[u8; 32]) -> String {
    let mut output = String::with_capacity(64);
    for byte in hash {
        write!(&mut output, "{byte:02x}").expect("writing a String cannot fail");
    }
    output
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

fn checked_revision(value: f64, name: &str) -> ApiResult<u64> {
    if !value.is_finite() || value < 0.0 || value.fract() != 0.0 || value > MAX_SAFE_SEED as f64 {
        return Err(ApiError::bad_config(format!(
            "{name} must be an ECMAScript safe non-negative integer"
        )));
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

fn parse_config_value(mut value: Value) -> ApiResult<RigConfigV3> {
    // The public TS wire shape uses a numeric playbackRate while the Rust
    // storage enum uses its exact string representation.
    if let Some(rate) = value
        .get_mut("view")
        .and_then(Value::as_object_mut)
        .and_then(|view| view.get_mut("playbackRate"))
    {
        if let Some(number) = rate.as_f64() {
            *rate = serde_json::to_value(PlaybackRate::nearest(number))?;
        }
    }
    Ok(serde_json::from_value(value)?)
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

fn capture_sweep_sample(sim: &mut Sim, dt: f64) -> Evaluation {
    let seeds = sim.corner_seed;
    let ratios = sim.corner_ratio;
    let evaluation = sim.evaluate(dt);
    sim.corner_seed = seeds;
    sim.corner_ratio = ratios;
    evaluation
}

#[derive(Clone)]
struct CompletedSweep {
    request: fs01_physics::sweep::SweepRequest,
    result: fs01_physics::sweep::SweepResult,
    grid: fs01_physics::sweep::SweepGrid,
    base_effective_step: usize,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SweepApplyInput {
    run_id: String,
    cell_index: u32,
    expected: SweepApplyPrecondition,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SweepApplyPrecondition {
    revisions: fs01_physics::sweep::RevisionToken,
    physics_config_hash: String,
    experiment_config_hash: String,
    input_event_seq: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenReplayInput {
    source: String,
    session_id: String,
    replay_session_id: String,
    initial_sample_index: Option<usize>,
}

struct ReplayState {
    session: ReplaySession,
    session_id: String,
    replay_session_id: String,
    source: String,
    sample_index: usize,
    live_evaluation: Evaluation,
}

pub struct SimInstance {
    config: RigConfigV3,
    sim: Sim,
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
    excitation_input: Option<Value>,
    initial_excitation_input: Option<Value>,
    completed_sweep: Option<CompletedSweep>,
    frame_seq: u64,
    frame: FramePair,
    last_evaluation: Evaluation,
    replay: Option<ReplayState>,
    startup_warnings: Vec<ConfigWarning>,
}

impl SimInstance {
    #[cfg(test)]
    pub fn from_json(config_json: &str, step_hz: u32, seed: u64) -> ApiResult<Self> {
        Self::from_json_with_replay(config_json, step_hz, seed, true)
    }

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
        let input: Value = serde_json::from_str(config_json)?;
        let excitation_input = input
            .get("input")
            .and_then(Value::as_object)
            .and_then(|input| input.get("excitation"))
            .and_then(Value::as_object)
            .cloned()
            .map(Value::Object);
        let normalized = wire::load_config_v3(&input)
            .map_err(|error| ApiError::bad_config(format!("{error:?}")))?;
        let config = parse_config_value(normalized.config)?;
        let source = config.to_flat_v08();
        let identity =
            fs01_physics::sweep::SweepIdentity::new(&source, &config.input, step_hz, seed)
                .map_err(|error| ApiError::bad_config(error.message))?;
        // ReplayRecorder still has a u32 seed in its internal checkpoint type.
        // Keep that private identity independent and publish the full u64
        // SweepIdentity through every external snapshot/ack/sweep boundary.
        let recorder_identity =
            ExperimentIdentity::new_with_seed(&source, &config.input, step_hz, 0)?;
        let mut recorder = if record_replay {
            Some(ReplayRecorder::new(
                config.input,
                recorder_identity,
                RevisionToken::default(),
            )?)
        } else {
            None
        };
        let mut sim = Sim::new(source);
        sim.apply_input(config.input);
        if let Some(recorder) = recorder.as_mut() {
            recorder.capture(&mut sim)?;
        }
        let last_evaluation = sim.capture_committed();
        let frame = write_frame(&sim, &last_evaluation, 1, RevisionToken::default(), false);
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
            frame,
            last_evaluation,
            replay: None,
            startup_warnings: normalized.warnings,
        })
    }

    #[must_use]
    pub const fn frame(&self) -> &FramePair {
        &self.frame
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

    fn step_fixed(&mut self, dt: f64) -> ApiResult<Evaluation> {
        if self.recorder.is_some() {
            let evaluation = {
                let recorder = self.recorder.as_mut().expect("checked recorder");
                recorder.step(&mut self.sim, dt)?
            };
            self.sync_timeline_from_recorder();
            return Ok(evaluation);
        }

        let reset_count = self.sim.scheduler.reset_count;
        let evaluation = self.sim.step(dt);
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
        Ok(evaluation)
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

    fn publish(&mut self, evaluation: Evaluation) -> ApiResult<()> {
        let frame_seq = self.next_frame_seq()?;
        self.last_evaluation = evaluation;
        write_frame_into(
            &self.sim,
            &self.last_evaluation,
            frame_seq,
            self.revisions,
            false,
            &mut self.frame,
        );
        Ok(())
    }

    fn publish_replay(&mut self, sim: &Sim, evaluation: Evaluation) -> ApiResult<()> {
        let frame_seq = self.next_frame_seq()?;
        self.last_evaluation = evaluation;
        write_frame_into(
            sim,
            &self.last_evaluation,
            frame_seq,
            self.revisions,
            true,
            &mut self.frame,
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
        let evaluation = self.sim.capture_committed();
        self.publish(evaluation)
    }

    fn ack(&self) -> Value {
        json!({
            "effectiveStep": self.sim.step_count,
            "inputEventSeq": self.input_event_seq,
            "frameSeq": self.frame_seq,
            "revisions": {
                "geometryRevision": self.revisions.geometry_revision,
                "setupRevision": self.revisions.setup_revision,
            },
            "physicsConfigHash": hash_hex(&self.identity.physics_config_hash),
            "experimentConfigHash": hash_hex(&self.identity.experiment_config_hash),
        })
    }

    pub fn info_json(&self, handle: u32) -> String {
        json!({
            "protocolVersion": PROTOCOL_VERSION,
            "handle": handle,
            "config": wire::config_to_value(&self.config),
            "stepHz": self.step_hz,
            "seed": self.seed,
            "recordReplay": self.recorder.is_some(),
            "ack": self.ack(),
            "warnings": self.startup_warnings,
        })
        .to_string()
    }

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
                format!(
                    "expected {}/{}, current {}/{}",
                    expected.geometry_revision,
                    expected.setup_revision,
                    self.revisions.geometry_revision,
                    self.revisions.setup_revision
                ),
            ));
        }
        let patch: Value = serde_json::from_str(patch_json)?;
        let normalized = wire::apply_config_patch(&self.config, &patch)
            .map_err(|error| ApiError::bad_config(format!("{error:?}")))?;
        let mut next_config = parse_config_value(normalized.config)?;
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

            let source = next_config.to_flat_v08();
            let next_identity = fs01_physics::sweep::SweepIdentity::new(
                &source,
                &next_config.input,
                self.step_hz,
                self.seed,
            )
            .map_err(|error| ApiError::bad_config(error.message))?;
            let recorder_identity =
                ExperimentIdentity::new_with_seed(&source, &next_config.input, self.step_hz, 0)?;
            let mut next_recorder = if self.recorder.is_some() {
                Some(ReplayRecorder::new(
                    next_config.input,
                    recorder_identity,
                    next_revisions,
                )?)
            } else {
                None
            };
            let mut next_sim = Sim::new(source);
            next_sim.apply_input(next_config.input);
            if let Some(recorder) = next_recorder.as_mut() {
                recorder.capture(&mut next_sim)?;
            }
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
        Ok(json!({
            "config": wire::config_to_value(&self.config),
            "ack": self.ack(),
            "warnings": normalized.warnings,
        })
        .to_string())
    }

    pub fn set_input(&mut self, patch_json: &str) -> ApiResult<String> {
        self.ensure_live()?;
        let patch: Value = serde_json::from_str(patch_json)?;
        let normalized = wire::apply_input_patch(&self.current_input, &patch, self.sim.time)
            .map_err(|error| ApiError::bad_config(format!("{error:?}")))?;
        let input: InputV3 = serde_json::from_value(normalized.input)?;
        if self.recorder.is_some() {
            let recorder = self.recorder.as_mut().expect("checked recorder");
            recorder.input(&mut self.sim, input)?;
            self.sync_timeline_from_recorder();
        } else {
            self.sim.apply_input(input);
            self.current_input = input;
            self.next_input_event_seq()?;
        }
        self.excitation_input = if input.excitation.is_some() {
            match patch.get("excitation") {
                Some(Value::Object(object)) => Some(Value::Object(object.clone())),
                Some(Value::Null) => None,
                _ => self.excitation_input.clone(),
            }
        } else {
            None
        };
        self.config.input = input;
        self.capture_and_publish()?;
        self.completed_sweep = None;
        Ok(json!({
            "input": input,
            "effectiveLoop": normalized.effective_loop,
            "ack": self.ack(),
            "warnings": normalized.warnings,
        })
        .to_string())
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

    pub fn step(&mut self, substeps: u32) -> ApiResult<u32> {
        self.ensure_live()?;
        self.ensure_steppable()?;
        let dt = 1.0 / f64::from(self.step_hz);
        let mut evaluation = self.last_evaluation;
        for _ in 0..substeps {
            evaluation = self.step_fixed(dt)?;
        }
        if substeps > 0 {
            self.config.input = self.current_input;
            self.publish(evaluation)?;
        }
        Ok(substeps)
    }

    /// Converts wall-clock time to bounded fixed steps, executes them, and
    /// updates the same scheduler counters as Sim::advance.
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
        let mut evaluation = self.last_evaluation;
        while self.sim.scheduler.accumulator >= dt && steps < SIM_MAX_SUBSTEPS {
            evaluation = self.step_fixed(dt)?;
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
            self.config.input = self.current_input;
            self.publish(evaluation)?;
        }
        Ok(steps as u32)
    }

    pub fn sweep_identity(&self) -> fs01_physics::sweep::SweepIdentity {
        self.identity
    }

    fn command_ack(&self, command: &str) -> Value {
        let mut ack = self.ack();
        if let Some(object) = ack.as_object_mut() {
            object.insert("command".to_owned(), json!(command));
            object.insert("applied".to_owned(), json!(true));
            object.insert("warnings".to_owned(), json!([]));
        }
        ack
    }

    fn reset_with_input(&mut self, input: InputV3, full: bool) -> ApiResult<String> {
        self.ensure_live()?;
        let source = self.config.to_flat_v08();
        if self.recorder.is_some() {
            let recorder = self.recorder.as_mut().expect("checked recorder");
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
        Ok(self
            .command_ack(if full { "reset" } else { "resetDynamics" })
            .to_string())
    }

    pub fn reset(&mut self) -> ApiResult<String> {
        self.reset_with_input(self.initial_input, true)
    }

    pub fn reset_dynamics(&mut self) -> ApiResult<String> {
        self.reset_with_input(self.current_input, false)
    }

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

    pub fn register_sweep_result(
        &mut self,
        request: fs01_physics::sweep::SweepRequest,
        result: fs01_physics::sweep::SweepResult,
    ) -> ApiResult<()> {
        self.validate_sweep_request(&request)?;
        self.store_sweep_result(request, result)
    }

    pub fn sweep_apply(&mut self, request_json: &str) -> ApiResult<String> {
        self.ensure_live()?;
        let apply: SweepApplyInput = serde_json::from_str(request_json)?;
        let completed = self.completed_sweep.clone().ok_or_else(|| {
            ApiError::new(
                "E_STALE_REVISION",
                "no completed sweep is retained for this session",
            )
        })?;
        let request = &completed.request;
        let result = &completed.result;
        let current_physics = hash_hex(&self.identity.physics_config_hash);
        let current_experiment = hash_hex(&self.identity.experiment_config_hash);
        let current_matches = apply.run_id == request.run_id
            && apply.expected.revisions.geometry_revision == self.revisions.geometry_revision
            && apply.expected.revisions.setup_revision == self.revisions.setup_revision
            && request.base_revisions.geometry_revision == self.revisions.geometry_revision
            && request.base_revisions.setup_revision == self.revisions.setup_revision
            && apply.expected.physics_config_hash == current_physics
            && apply.expected.experiment_config_hash == current_experiment
            && result.physics_config_hash == current_physics
            && result.experiment_config_hash == current_experiment
            && apply.expected.input_event_seq == self.input_event_seq
            && request.base_input_event_seq == self.input_event_seq
            && self.sim.step_count == completed.base_effective_step
            && request.base.input == self.current_input
            && request.base.spec == self.config.spec
            && request.base.setup == self.config.setup
            && request.base.condition == self.config.condition;
        if !current_matches {
            return Err(ApiError::new(
                "E_STALE_REVISION",
                "sweepApply base, identity, revisions, or input timeline is stale",
            ));
        }
        let index = apply.cell_index as usize;
        if index >= completed.grid.len() {
            return Err(ApiError::new(
                "E_SWEEP_INVALID",
                "cellIndex is outside the sweep grid",
            ));
        }
        if result.cell_status.get(index).copied() != Some(0) {
            return Err(ApiError::new(
                "E_SWEEP_INVALID",
                "sweep cell is not a successful applicable cell",
            ));
        }
        // Re-execute the authoritative cell, including CellStatistics and its
        // 100 Hz sampling path, before trusting any retained aggregate values.
        let cell = fs01_physics::sweep::execute_cell(request, &completed.grid, index);
        let stored_trim = result.cell_trim[index];
        let metrics_match = result
            .metrics
            .iter()
            .zip(&cell.metrics)
            .all(|(series, value)| {
                series
                    .values
                    .get(index)
                    .is_some_and(|stored| stored.to_bits() == value.to_bits())
            });
        let trim_match = stored_trim.achieved_lat_g.to_bits() == cell.trim.achieved_lat_g.to_bits()
            && stored_trim.max_lat_g.to_bits() == cell.trim.max_lat_g.to_bits()
            && stored_trim.limit_axle == cell.trim.limit_axle;
        if cell.status != fs01_physics::sweep::CellStatus::Ok || !metrics_match || !trim_match {
            return Err(ApiError::new(
                "E_SWEEP_INVALID",
                "retained sweep cell does not match a fresh real execution",
            ));
        }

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
        let next_identity = fs01_physics::sweep::SweepIdentity::new(
            &source,
            &next_config.input,
            self.step_hz,
            self.seed,
        )
        .map_err(|error| ApiError::new("E_SWEEP_INVALID", error.message))?;
        let recorder_identity =
            ExperimentIdentity::new_with_seed(&source, &next_config.input, self.step_hz, 0)?;
        let mut next_recorder = if self.recorder.is_some() {
            Some(ReplayRecorder::new(
                next_config.input,
                recorder_identity,
                next_revisions,
            )?)
        } else {
            None
        };
        let mut next_sim = Sim::new(source);
        next_sim.apply_input(next_config.input);
        if let Some(recorder) = next_recorder.as_mut() {
            recorder.capture(&mut next_sim)?;
        }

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
            return Err(ApiError::new(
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
        if let Some(recorder) = next_recorder.as_ref() {
            next_segment = recorder.segment;
            next_input_event_seq = recorder
                .input_events
                .last()
                .map_or(0, |event| event.event_seq);
        }

        let mut evaluation = next_sim.capture_committed();
        let mut sample_count = 0_usize;
        for step in 1..=completed.grid.total_steps {
            evaluation = if let Some(recorder) = next_recorder.as_mut() {
                recorder.step(&mut next_sim, completed.grid.dt)?
            } else {
                next_sim.step(completed.grid.dt)
            };
            if next_sim.solver_failed || !next_sim.flags.finite {
                return Err(ApiError::numerics(
                    "sweepApply integration stopped after a failed/non-finite frame",
                ));
            }
            if step % completed.grid.sample_stride == 0 {
                // Match execute_cell's sample-boundary evaluation exactly. The
                // shared CellStatistics pass above remains the sole metric math.
                evaluation = capture_sweep_sample(&mut next_sim, completed.grid.dt);
                sample_count += 1;
            }
        }
        if next_sim.step_count != completed.grid.total_steps
            || sample_count != completed.grid.sample_count
        {
            return Err(ApiError::new(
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
            .ok_or_else(|| ApiError::new("E_SESSION_EXPIRED", "frame sequence overflow"))?;
        if next_frame_seq >= MAX_SAFE_INTEGER {
            return Err(ApiError::new(
                "E_SESSION_EXPIRED",
                "start a new session before frameSeq reaches 2^53-1",
            ));
        }
        let next_frame = write_frame(
            &next_sim,
            &evaluation,
            next_frame_seq,
            next_revisions,
            false,
        );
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
        self.frame = next_frame;
        self.last_evaluation = evaluation;
        let mut ack = self.command_ack("sweepApply");
        if let Some(object) = ack.as_object_mut() {
            object.insert("cellIndex".to_owned(), json!(index));
            object.insert("metrics".to_owned(), json!(cell.metrics));
            object.insert("trim".to_owned(), json!(cell.trim));
            object.insert("totalSteps".to_owned(), json!(completed.grid.total_steps));
            object.insert("activeSteps".to_owned(), json!(completed.grid.active_steps));
            object.insert("tailSteps".to_owned(), json!(completed.grid.tail_steps));
            object.insert("sampleCount".to_owned(), json!(sample_count));
        }
        Ok(ack.to_string())
    }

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

    fn replay_info(&self) -> ApiResult<String> {
        let state = self
            .replay
            .as_ref()
            .ok_or_else(|| ApiError::new("E_NOT_READY", "no replay session is open"))?;
        let sample = self
            .recorder
            .as_ref()
            .expect("replay recorder")
            .ring
            .get(state.sample_index)
            .ok_or_else(|| ApiError::new("E_BAD_SEQUENCE", "replay cursor is out of range"))?;
        let snapshot = &sample.snapshot;
        Ok(json!({
            "replaySessionId": state.replay_session_id,
            "sessionId": state.session_id,
            "source": state.source,
            "active": true,
            "sampleIndex": state.sample_index,
            "sampleCount": self.recorder.as_ref().expect("replay recorder").ring.len(),
            "segment": sample.segment,
            "t": snapshot.t,
            "liveTime": state.session.live_time,
            "stepCount": snapshot.step_count,
            "inputEventSeq": snapshot.input_event_seq,
            "revisions": {
                "geometryRevision": snapshot.revisions.geometry_revision,
                "setupRevision": snapshot.revisions.setup_revision,
            },
            "physicsConfigHash": hash_hex(&self.identity.physics_config_hash),
            "experimentConfigHash": hash_hex(&self.identity.experiment_config_hash),
        })
        .to_string())
    }

    pub fn open_replay(&mut self, request_json: &str) -> ApiResult<String> {
        self.ensure_live()?;
        if self.recorder.is_none() {
            return Err(ApiError::new(
                "E_UNSUPPORTED",
                "recordReplay=false disables the live ring",
            ));
        }
        let request: OpenReplayInput = serde_json::from_str(request_json)?;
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
        let index = request.initial_sample_index.unwrap_or_else(|| {
            self.recorder
                .as_ref()
                .expect("replay recorder")
                .ring
                .len()
                .saturating_sub(1)
        });
        if index >= self.recorder.as_ref().expect("replay recorder").ring.len() {
            return Err(ApiError::new(
                "E_BAD_SEQUENCE",
                "initialSampleIndex is outside the live ring",
            ));
        }
        let mut session = ReplaySession::open(
            self.recorder.as_mut().expect("replay recorder"),
            &mut self.sim,
        )?;
        let scratch = match session.seek(self.recorder.as_ref().expect("replay recorder"), index) {
            Ok(scratch) => scratch,
            Err(error) => {
                session.close(
                    self.recorder.as_mut().expect("replay recorder"),
                    &mut self.sim,
                )?;
                return Err(error.into());
            }
        };
        self.replay = Some(ReplayState {
            session,
            session_id: request.session_id,
            replay_session_id: request.replay_session_id,
            source: request.source,
            sample_index: index,
            live_evaluation: self.last_evaluation,
        });
        self.publish_replay(&scratch.sim, scratch.evaluation)?;
        self.replay_info()
    }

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
                self.recorder.as_ref().expect("replay recorder"),
                sample_index as usize,
            )?;
            state.sample_index = sample_index as usize;
            scratch
        };
        self.publish_replay(&scratch.sim, scratch.evaluation)?;
        self.replay_info()
    }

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
            let scratch = if forward {
                state
                    .session
                    .step_forward(self.recorder.as_ref().expect("replay recorder"))?
            } else {
                state
                    .session
                    .step_backward(self.recorder.as_ref().expect("replay recorder"))?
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

    pub fn close_replay(&mut self, replay_session_id: &str) -> ApiResult<String> {
        self.replay_state(replay_session_id)?;
        let mut state = self.replay.take().expect("checked replay state");
        let report = state.session.close(
            self.recorder.as_mut().expect("replay recorder"),
            &mut self.sim,
        )?;
        self.publish(state.live_evaluation)?;
        Ok(json!({
            "bitwiseIdentical": report.bitwise_identical,
            "ack": self.ack(),
        })
        .to_string())
    }

    pub fn trim_json(&self) -> String {
        let result = compute_trim(
            &TrimInput::new(&self.sim.reference.source).with_reference(&self.sim.reference),
        );
        json!({
            "result": crate::snapshot::trim_to_value(&result),
            "ack": self.ack(),
        })
        .to_string()
    }

    pub fn capture_snapshot_json(&mut self) -> ApiResult<String> {
        self.ensure_live()?;
        let snapshot = self.capture_snapshot_state()?;
        if snapshot.t != self.frame.core.sim_time
            || snapshot.revisions != self.revisions
            || snapshot.step_count != self.sim.step_count
        {
            return Err(ApiError::new(
                "E_INTERNAL",
                "snapshot and displayed frame belong to different instants",
            ));
        }
        Ok(crate::snapshot::telemetry_to_value(
            &snapshot,
            &self.identity,
            self.excitation_input.as_ref(),
            self.frame_seq,
            &self.frame,
            &self.last_evaluation,
        )
        .to_string())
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
        for step in 1..=grid.total_steps {
            let _ = reference.step(grid.dt);
            if step % grid.sample_stride == 0 {
                let _ = capture_sweep_sample(&mut reference, grid.dt);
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
