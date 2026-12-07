use fs01_math::scalar;
use fs01_physics::{
    config::{ConditionV3, InputV3, RigConfigV3, SpecV3},
    dynamics::{Evaluation, Sim, SIM_MAX_BACKLOG, SIM_MAX_FRAME_DT, SIM_MAX_SUBSTEPS},
    json_lite::{self, obj_get, JVal, JsonError, JsonWriter},
    replay::{
        ExperimentIdentity, ReplayError, ReplayRecorder, ReplaySession, ReplaySnapshot,
        RevisionToken, REPLAY_CAPACITY, REPLAY_SAMPLE_HZ,
    },
    sweep::LimitAxle,
    trim::{compute_trim, TrimInput, TrimResult},
    wire::{self, ConfigWarning},
};

use crate::{
    frame::{
        write_frame_words_into, CORE_FRAME_SCALAR_COUNT, EXTENSION_FRAME_SCALAR_COUNT,
    },
    replay_codec::{self, DecodedReplayFile},
    telemetry::{self, TELEMETRY_SAMPLE_SCALAR_COUNT},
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
    pub(crate) fn bad_config(message: impl Into<String>) -> Self {
        Self::new("E_BAD_CONFIG", message)
    }

    #[cold]
    #[inline(never)]
    fn numerics(message: impl Into<String>) -> Self {
        Self::new("E_NUMERICS", message)
    }

    #[must_use]
    pub fn is_fatal(&self) -> bool {
        matches!(
            self.code,
            "E_PROTOCOL_VERSION"
                | "E_WASM_INIT"
                | "E_BUFFER_DETACHED"
                | "E_NUMERICS"
                | "E_INTERNAL"
        )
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
        .ok_or_else(|| ApiError::new("E_BAD_SEQUENCE", "revision overflow"))?;
    if next >= MAX_SAFE_INTEGER {
        return Err(ApiError::new(
            "E_BAD_SEQUENCE",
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

const CROSS_BACKEND_SWEEP_ABS_TOL: f64 = 1e-6;

#[inline]
fn sweep_scalar_matches(stored: f64, actual: f64, cross_backend: bool) -> bool {
    if !cross_backend {
        return stored.to_bits() == actual.to_bits();
    }
    if stored.is_nan() && actual.is_nan() {
        return true;
    }
    stored.is_finite()
        && actual.is_finite()
        && (stored - actual).abs() < CROSS_BACKEND_SWEEP_ABS_TOL
}

struct CompletedSweep {
    request: fs01_physics::sweep::SweepRequest,
    result: fs01_physics::sweep::SweepResult,
    grid: fs01_physics::sweep::SweepGrid,
    cross_backend: bool,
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

#[inline(never)]
fn opt_str<'a>(obj: &'a [(String, JVal)], key: &str) -> ApiResult<Option<&'a str>> {
    match obj_get(obj, key) {
        None | Some(JVal::Null) => Ok(None),
        Some(v) => v
            .as_str()
            .map(Some)
            .ok_or_else(|| bad_field_err("invalid string for ", key)),
    }
}

#[inline(never)]
fn opt_u64(obj: &[(String, JVal)], key: &str) -> ApiResult<Option<u64>> {
    match obj_get(obj, key) {
        None | Some(JVal::Null) => Ok(None),
        Some(v) => v
            .as_u64()
            .map(Some)
            .ok_or_else(|| bad_field_err("invalid integer for ", key)),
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
                experiment_config_hash: opt_str(exp, "experimentConfigHash")?,
                _input_event_seq: opt_u64(exp, "inputEventSeq")?,
            },
        })
    }
}

struct SweepApplyPrecondition<'a> {
    revisions: fs01_physics::sweep::RevisionToken,
    physics_config_hash: &'a str,
    experiment_config_hash: Option<&'a str>,
    _input_event_seq: Option<u64>,
}

struct OpenReplayInput {
    source: String,
    session_id: String,
    replay_session_id: String,
    initial_sample_index: Option<usize>,
    expected_physics_hash: Option<String>,
    expected_experiment_hash: Option<String>,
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
            expected_physics_hash: opt_str(obj, "expectedPhysicsConfigHash")?.map(str::to_owned),
            expected_experiment_hash: opt_str(obj, "expectedExperimentConfigHash")?
                .map(str::to_owned),
        })
    }
}

enum ReplaySource {
    LiveRing {
        session: ReplaySession,
    },
    ExternalFile {
        file: Box<DecodedReplayFile>,
        before: Box<ReplaySnapshot>,
        live_was_running: bool,
        live_time: f64,
    },
}

struct ReplayState {
    backend: ReplaySource,
    session_id: String,
    replay_session_id: String,
    source: String,
    sample_index: usize,
    live_evaluation: Evaluation,
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub(crate) fn new_boxed_sim(source: fs01_physics::config::FlatStateV08) -> Box<Sim> {
    Box::new(Sim::new(source))
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub(crate) fn new_boxed_eval() -> Box<Evaluation> {
    Box::new(Evaluation::default())
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn build_experiment_sim(
    config: &RigConfigV3,
    step_hz: u32,
    seed: u64,
    revisions: RevisionToken,
    record_replay: bool,
    capture_initial: bool,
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
            config.input.clone(),
            recorder_identity,
            revisions,
        )?)
    } else {
        None
    };
    let mut sim = new_boxed_sim(source);
    sim.apply_input(config.input.clone());
    if capture_initial {
        if let Some(recorder) = recorder.as_mut() {
            recorder.capture(&mut sim)?;
        }
    }
    Ok((identity, recorder_identity, recorder, sim))
}

#[inline(never)]
fn missing_recorder_err() -> ApiError {
    ApiError::new("E_NOT_READY", "replay recorder is unavailable")
}

struct SampleRing {
    data: Box<[f64]>,
    head: usize,
    count: usize,
    dropped: u64,
}

impl SampleRing {
    fn new() -> Self {
        Self {
            data: vec![0.0; REPLAY_CAPACITY * TELEMETRY_SAMPLE_SCALAR_COUNT].into_boxed_slice(),
            head: 0,
            count: 0,
            dropped: 0,
        }
    }

    fn len(&self) -> usize {
        self.count
    }

    #[cfg(test)]
    fn capacity_samples(&self) -> usize {
        self.data.len() / TELEMETRY_SAMPLE_SCALAR_COUNT
    }

    #[cfg(test)]
    fn dropped(&self) -> u64 {
        self.dropped
    }

    fn clear(&mut self) {
        self.head = 0;
        self.count = 0;
        self.dropped = 0;
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn push(&mut self, rec: &[f64; TELEMETRY_SAMPLE_SCALAR_COUNT]) {
        const S: usize = TELEMETRY_SAMPLE_SCALAR_COUNT;
        if self.count < REPLAY_CAPACITY {
            let tail = (self.head + self.count) % REPLAY_CAPACITY;
            self.data[tail * S..(tail + 1) * S].copy_from_slice(rec);
            self.count += 1;
        } else {
            self.data[self.head * S..(self.head + 1) * S].copy_from_slice(rec);
            self.head = (self.head + 1) % REPLAY_CAPACITY;
            self.dropped = self.dropped.saturating_add(1);
        }
    }

    /// Returns up to `max_samples` oldest samples as two contiguous f64 slices
    /// (pre-wrap and post-wrap) along with the drained sample count, without allocation.
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn peek_drain_slices(&self, max_samples: usize) -> (&[f64], &[f64], usize) {
        const S: usize = TELEMETRY_SAMPLE_SCALAR_COUNT;
        let n = self.count.min(max_samples);
        if n == 0 {
            return (&[], &[], 0);
        }
        let first_samples = n.min(REPLAY_CAPACITY - self.head);
        let second_samples = n - first_samples;
        let first = &self.data[self.head * S..(self.head + first_samples) * S];
        let second = &self.data[..second_samples * S];
        (first, second, n)
    }

    fn consume(&mut self, n: usize) {
        let n = n.min(self.count);
        self.count -= n;
        if self.count == 0 {
            self.head = 0;
            self.dropped = 0;
        } else {
            self.head = (self.head + n) % REPLAY_CAPACITY;
        }
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn drain_into(&mut self, out: &mut [f64]) -> usize {
        const S: usize = TELEMETRY_SAMPLE_SCALAR_COUNT;
        let max_samples = out.len() / S;
        let (first, second, n) = self.peek_drain_slices(max_samples);
        if n == 0 {
            return 0;
        }
        let first_len = first.len();
        out[..first_len].copy_from_slice(first);
        if !second.is_empty() {
            out[first_len..first_len + second.len()].copy_from_slice(second);
        }
        self.consume(n);
        n
    }
}

fn advance_frame_seq(frame_seq: &mut u64) -> ApiResult<u64> {
    let next = frame_seq
        .checked_add(1)
        .ok_or_else(|| ApiError::new("E_BAD_SEQUENCE", "frame sequence overflow"))?;
    if next >= MAX_SAFE_INTEGER {
        return Err(ApiError::new(
            "E_BAD_SEQUENCE",
            "start a new session before frameSeq reaches 2^53-1",
        ));
    }
    *frame_seq = next;
    Ok(next)
}

pub struct SimInstance {
    config: RigConfigV3,
    sim: Box<Sim>,
    recorder: Option<ReplayRecorder>,
    replay_identity: ExperimentIdentity,
    initial_input: InputV3,
    current_input: InputV3,
    initial_trim: Option<TrimResult>,
    input_event_seq: u64,
    segment: u32,
    revisions: RevisionToken,
    step_hz: u32,
    sample_stride: usize,
    seed: u64,
    identity: fs01_physics::sweep::SweepIdentity,
    excitation_input: Option<JVal>,
    initial_excitation_input: Option<JVal>,
    completed_sweep: Option<CompletedSweep>,
    frame_seq: u64,
    frame_core: [f64; CORE_FRAME_SCALAR_COUNT],
    frame_ext: [f64; EXTENSION_FRAME_SCALAR_COUNT],
    last_evaluation: Box<Evaluation>,
    step_evaluation: Box<Evaluation>,
    sample_evaluation: Box<Evaluation>,
    pending_samples: SampleRing,
    next_sample_seq: u64,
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
        let (identity, recorder_identity, recorder, mut sim) = build_experiment_sim(
            &config,
            step_hz,
            seed,
            RevisionToken::default(),
            record_replay,
            true,
        )?;
        let mut last_evaluation = new_boxed_eval();
        sim.capture_committed_with_dt_into(1.0 / f64::from(step_hz), &mut last_evaluation);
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
        let sample_stride = (step_hz / REPLAY_SAMPLE_HZ) as usize;
        let initial_trim = sim.trim_result;
        let mut initial_rec = [0.0_f64; TELEMETRY_SAMPLE_SCALAR_COUNT];
        telemetry::write_telemetry_sample_into(&sim, &last_evaluation, 1, 0, &mut initial_rec);
        let mut pending_samples = SampleRing::new();
        pending_samples.push(&initial_rec);
        Ok(Self {
            initial_input: config.input.clone(),
            current_input: config.input.clone(),
            config,
            sim,
            recorder,
            replay_identity: recorder_identity,
            initial_trim,
            input_event_seq: 0,
            segment: 0,
            revisions: RevisionToken::default(),
            step_hz,
            sample_stride,
            seed,
            identity,
            initial_excitation_input: excitation_input.clone(),
            excitation_input,
            completed_sweep: None,
            frame_seq: 1,
            frame_core,
            frame_ext,
            last_evaluation,
            step_evaluation: new_boxed_eval(),
            sample_evaluation: new_boxed_eval(),
            pending_samples,
            next_sample_seq: 2,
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
            self.initial_input = recorder.initial_input.clone();
            self.current_input = recorder.current_input.clone();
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
            .ok_or_else(|| ApiError::new("E_BAD_SEQUENCE", "input event overflow"))?;
        if next > MAX_SAFE_SEED {
            return Err(ApiError::new(
                "E_BAD_SEQUENCE",
                "input event sequence exceeds 2^53-1",
            ));
        }
        self.input_event_seq = next;
        Ok(next)
    }

    fn capture_snapshot_state(&mut self) -> ApiResult<ReplaySnapshot> {
        if let Some(recorder) = self.recorder.as_ref() {
            Ok(recorder.snapshot(&mut self.sim)?)
        } else {
            Ok(ReplaySnapshot::capture(
                &mut self.sim,
                self.current_input.clone(),
                self.input_event_seq,
                self.replay_identity,
                self.revisions,
            )?)
        }
    }

    fn push_last_telemetry_sample(&mut self) {
        let mut rec = [0.0_f64; TELEMETRY_SAMPLE_SCALAR_COUNT];
        telemetry::write_telemetry_sample_into(
            &self.sim,
            &self.last_evaluation,
            self.next_sample_seq,
            self.segment,
            &mut rec,
        );
        self.next_sample_seq = self.next_sample_seq.wrapping_add(1).max(1);
        self.pending_samples.push(&rec);
    }

    #[must_use]
    pub fn pending_telemetry_sample_count(&self) -> u32 {
        self.pending_samples.len() as u32
    }

    #[must_use]
    pub fn live_sample_count(&self) -> u32 {
        self.recorder
            .as_ref()
            .map_or(0, |recorder| recorder.ring.len() as u32)
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn drain_telemetry_samples(&mut self, out: &mut [f64]) -> ApiResult<u32> {
        Ok(self.pending_samples.drain_into(out) as u32)
    }

    #[cfg(any(target_arch = "wasm32", test))]
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub(crate) fn drain_telemetry_slices(
        &mut self,
        max_samples: usize,
        mut copy: impl FnMut(&[f64], &[f64]),
    ) -> u32 {
        let (first, second, n) = self.pending_samples.peek_drain_slices(max_samples);
        if n == 0 {
            return 0;
        }
        copy(first, second);
        self.pending_samples.consume(n);
        n as u32
    }

    fn step_fixed(&mut self, dt: f64) -> ApiResult<bool> {
        if let Some(recorder) = self.recorder.as_mut() {
            recorder.step_into(&mut self.sim, dt, &mut self.step_evaluation)?;
            self.sync_timeline_from_recorder();
        } else {
            let reset_count = self.sim.scheduler.reset_count;
            self.sim.step_into(dt, &mut self.step_evaluation);
            if self.sim.scheduler.reset_count > reset_count {
                self.segment = self
                    .segment
                    .checked_add(1)
                    .ok_or_else(|| ApiError::new("E_BAD_SEQUENCE", "segment overflow"))?;
                let runtime = self.sim.excitation.ok_or(ReplayError::InvalidSnapshot)?;
                let source = self.sim.reference.source;
                self.current_input = InputV3 {
                    steer_deg: self.sim.steer_applied,
                    steer_hold: source.steer_hold,
                    throttle: self.sim.driver_input.throttle,
                    brake: self.sim.driver_input.brake,
                    excitation_loop: source.excitation_loop,
                    excitation: Some(runtime.spec),
                    program: self.sim.program.as_ref().map(|p| p.program.clone()),
                };
                self.next_input_event_seq()?;
            }
        }
        let sampled = self.sim.step_count % self.sample_stride == 0;
        if sampled {
            self.sim
                .capture_committed_with_dt_into(dt, &mut self.sample_evaluation);
            let mut rec = [0.0_f64; TELEMETRY_SAMPLE_SCALAR_COUNT];
            telemetry::write_telemetry_sample_into(
                &self.sim,
                &self.sample_evaluation,
                self.next_sample_seq,
                self.segment,
                &mut rec,
            );
            self.next_sample_seq = self.next_sample_seq.wrapping_add(1).max(1);
            self.pending_samples.push(&rec);
        }
        Ok(sampled)
    }

    fn sync_post_step_evaluation(&mut self, dt: f64, sampled_last: bool) {
        if sampled_last {
            core::mem::swap(&mut self.last_evaluation, &mut self.sample_evaluation);
        } else {
            self.sim
                .capture_committed_with_dt_into(dt, &mut self.last_evaluation);
        }
    }

    fn next_frame_seq(&mut self) -> ApiResult<u64> {
        advance_frame_seq(&mut self.frame_seq)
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

    fn publish_replay_with_revisions(
        &mut self,
        sim: &Sim,
        evaluation: Evaluation,
        revisions: RevisionToken,
    ) -> ApiResult<()> {
        let frame_seq = self.next_frame_seq()?;
        *self.last_evaluation = evaluation;
        write_frame_words_into(
            sim,
            &self.last_evaluation,
            frame_seq,
            revisions,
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
        let dt = 1.0 / f64::from(self.step_hz);
        self.sim
            .capture_committed_with_dt_into(dt, &mut self.last_evaluation);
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
        let mut w = JsonWriter::with_capacity(4096);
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
        w.key("staticFeatures");
        telemetry::write_static_features_json(&mut w, &self.sim);
        w.key("warnings");
        wire::write_warnings_json(&mut w, &self.startup_warnings);
        w.end_obj();
        w.finish()
    }

    #[inline(never)]
    pub fn static_features_json(&self) -> String {
        let mut w = JsonWriter::with_capacity(2048);
        telemetry::write_static_features_json(&mut w, &self.sim);
        w.finish()
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn run_self_tests(&self, expected_json: Option<&str>) -> ApiResult<String> {
        let current_physics = hash_hex(&self.identity.physics_config_hash);
        if let Some(raw) = expected_json {
            let trimmed = raw.trim();
            if !trimmed.is_empty() && trimmed != "null" {
                let root = json_lite::parse(trimmed)?;
                let obj = root
                    .as_object()
                    .ok_or_else(|| ApiError::bad_config("expected selfTests precondition object"))?;
                if let Some(rev_val) = obj_get(obj, "revisions") {
                    if !rev_val.is_null() {
                        let rev = rev_val
                            .as_object()
                            .ok_or_else(|| ApiError::bad_config("invalid revisions object"))?;
                        let expected_rev = RevisionToken {
                            geometry_revision: req_u64(rev, "geometryRevision")?,
                            setup_revision: req_u64(rev, "setupRevision")?,
                        };
                        if expected_rev != self.revisions {
                            return Err(ApiError::msg(
                                "E_STALE_REVISION",
                                "expected revisions do not match current instance",
                            ));
                        }
                    }
                }
                if let Some(hash) = opt_str(obj, "physicsConfigHash")? {
                    if hash != current_physics {
                        return Err(ApiError::msg(
                            "E_STALE_REVISION",
                            "expected physicsConfigHash does not match current instance",
                        ));
                    }
                }
            }
        }
        let baseline = RigConfigV3 {
            spec: self.config.spec,
            setup: self.config.setup,
            condition: ConditionV3::default(),
            input: InputV3::default(),
            view: self.config.view,
        }
        .to_flat_v08();
        let report = fs01_physics::selftest::run_all(&baseline);
        let mut w = JsonWriter::with_capacity(2048);
        telemetry::write_self_test_report_json(&mut w, self.revisions, &current_physics, &report);
        Ok(w.finish())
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
        next_config.input = self.current_input.clone();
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
                    true,
                )?;
            self.initial_trim = next_sim.trim_result;
            self.sim = next_sim;
            self.recorder = next_recorder;
            self.replay_identity = recorder_identity;
            self.initial_input = next_config.input.clone();
            self.current_input = next_config.input.clone();
            self.input_event_seq = 0;
            self.segment = 0;
            self.initial_excitation_input = self.excitation_input.clone();
            self.identity = next_identity;
            self.revisions = next_revisions;
            self.completed_sweep = None;
            self.capture_and_publish()?;
            self.pending_samples.clear();
            self.next_sample_seq = 1;
            self.push_last_telemetry_sample();
        }
        self.config = next_config;
        let mut w = JsonWriter::with_capacity(4096);
        w.begin_obj();
        w.key("config");
        wire::write_rig_config_json(&mut w, &self.config);
        w.key("ack");
        self.write_ack(&mut w);
        w.key("staticFeatures");
        telemetry::write_static_features_json(&mut w, &self.sim);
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
            recorder.input(&mut self.sim, input.clone())?;
            self.sync_timeline_from_recorder();
        } else {
            self.sim.apply_input(input.clone());
            self.current_input = input.clone();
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
        self.config.input = input.clone();
        self.capture_and_publish()?;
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
        let mut executed = 0_u32;
        if substeps > 0 {
            let mut sampled_last = false;
            for _ in 0..substeps {
                sampled_last = self.step_fixed(dt)?;
                executed += 1;
                if self.sim.solver_failed || !self.sim.flags.finite {
                    break;
                }
            }
            if executed > 0 {
                self.sync_post_step_evaluation(dt, sampled_last);
                self.config.input = self.current_input.clone();
                self.publish_current()?;
            }
        }
        Ok(executed)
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
        let mut sampled_last = false;
        while self.sim.scheduler.accumulator >= dt && steps < SIM_MAX_SUBSTEPS {
            sampled_last = self.step_fixed(dt)?;
            self.sim.scheduler.accumulator -= dt;
            steps += 1;
            if self.sim.solver_failed || !self.sim.flags.finite {
                break;
            }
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
            self.sync_post_step_evaluation(dt, sampled_last);
            self.config.input = self.current_input.clone();
            self.publish_current()?;
        }
        Ok(steps as u32)
    }

    #[cfg(test)]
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
            recorder.reset(&mut self.sim, source, input.clone(), false)?;
            recorder.capture(&mut self.sim)?;
            self.sync_timeline_from_recorder();
        } else {
            self.sim.reset(source);
            self.sim.apply_input(input.clone());
            self.segment = self
                .segment
                .checked_add(1)
                .ok_or_else(|| ApiError::new("E_BAD_SEQUENCE", "segment overflow"))?;
            self.current_input = input.clone();
            self.next_input_event_seq()?;
        }
        self.config.input = input;
        if full {
            self.excitation_input = self.initial_excitation_input.clone();
        }
        self.capture_and_publish()?;
        self.push_last_telemetry_sample();
        let mut w = JsonWriter::with_capacity(512);
        w.begin_obj();
        self.write_command_ack_prefix(&mut w, if full { "reset" } else { "resetDynamics" });
        w.end_obj();
        Ok(w.finish())
    }

    pub fn reset(&mut self) -> ApiResult<String> {
        self.reset_with_input(self.initial_input.clone(), true)
    }

    pub fn reset_dynamics(&mut self) -> ApiResult<String> {
        self.reset_with_input(self.current_input.clone(), false)
    }

    #[inline(never)]
    pub(crate) fn register_packed_sweep(
        &mut self,
        request: fs01_physics::sweep::SweepRequest,
        status: fs01_physics::sweep::SweepRunStatus,
        completed_count: u32,
        packed_words: &[f64],
        cross_backend: bool,
    ) -> ApiResult<()> {
        self.validate_sweep_request(&request)?;
        let grid = fs01_physics::sweep::SweepGrid::new(&request)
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
        self.commit_sweep_result_with_origin(request, grid, result, cross_backend);
        Ok(())
    }

    pub(crate) fn commit_sweep_result(
        &mut self,
        request: fs01_physics::sweep::SweepRequest,
        grid: fs01_physics::sweep::SweepGrid,
        result: fs01_physics::sweep::SweepResult,
    ) {
        self.commit_sweep_result_with_origin(request, grid, result, false);
    }

    pub(crate) fn commit_sweep_result_with_origin(
        &mut self,
        request: fs01_physics::sweep::SweepRequest,
        grid: fs01_physics::sweep::SweepGrid,
        result: fs01_physics::sweep::SweepResult,
        cross_backend: bool,
    ) {
        self.completed_sweep = if result.status == fs01_physics::sweep::SweepRunStatus::Completed
            && result.completed_count == grid.len()
        {
            Some(CompletedSweep {
                request,
                result,
                grid,
                cross_backend,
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
        self.store_sweep_result_with_origin(request, result, false)
    }

    #[cfg(test)]
    #[inline(never)]
    pub fn store_sweep_result_with_origin(
        &mut self,
        request: fs01_physics::sweep::SweepRequest,
        result: fs01_physics::sweep::SweepResult,
        cross_backend: bool,
    ) -> ApiResult<()> {
        let grid = fs01_physics::sweep::SweepGrid::new(&request)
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
                cross_backend,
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

    #[cfg(test)]
    pub fn register_cross_backend_sweep_result(
        &mut self,
        request: fs01_physics::sweep::SweepRequest,
        result: fs01_physics::sweep::SweepResult,
    ) -> ApiResult<()> {
        self.validate_sweep_request(&request)?;
        self.store_sweep_result_with_origin(request, result, true)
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
        let experiment_matches = apply
            .expected
            .experiment_config_hash
            .map_or(true, |expected| expected == result.experiment_config_hash);
        let current_matches = apply.run_id == request.run_id
            && apply.expected.revisions.geometry_revision == self.revisions.geometry_revision
            && apply.expected.revisions.setup_revision == self.revisions.setup_revision
            && apply.expected.physics_config_hash == current_physics
            && result.physics_config_hash == current_physics
            && experiment_matches;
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
        let cross_backend = completed.cross_backend;
        let stored_trim = result.cell_trim[index];
        let metrics_match = result
            .metrics
            .iter()
            .zip(&cell_metrics[..metric_count])
            .all(|(series, value)| {
                series
                    .values
                    .get(index)
                    .is_some_and(|stored| sweep_scalar_matches(*stored, *value, cross_backend))
            });
        let trim_match = sweep_scalar_matches(
            stored_trim.achieved_lat_g,
            cell_trim.achieved_lat_g,
            cross_backend,
        ) && sweep_scalar_matches(stored_trim.max_lat_g, cell_trim.max_lat_g, cross_backend)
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
        // selected axes. View stays session state; input comes from request.base.input.
        let mut next_config = fs01_physics::sweep::config_for_cell(request, &completed.grid, index)
            .map_err(|error| ApiError::new("E_SWEEP_INVALID", error.message))?;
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
                false,
            )?;

        // sweepApply creates a new experiment, then performs an explicit t=0
        // reset and trimApply. Both events belong to the new timeline; capture
        // the sole initial t=0 ring sample only after trim and input are applied
        // so live_sample_count matches pending_telemetry_sample_count (§10.3 #4).
        let mut next_segment = 0_u32;
        let mut next_input_event_seq = 0_u64;
        if let Some(recorder) = next_recorder.as_mut() {
            recorder.reset(&mut next_sim, source, next_config.input.clone(), false)?;
        } else {
            next_sim.reset(source);
            next_sim.apply_input(next_config.input.clone());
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
        next_sim.apply_input(request.base.input.clone());
        if let Some(recorder) = next_recorder.as_mut() {
            recorder.capture(&mut next_sim)?;
        }

        let mut eval_box = new_boxed_eval();
        next_sim.capture_committed_with_dt_into(grid_dt, &mut eval_box);
        let mut next_pending = SampleRing::new();
        let mut next_sample_seq = 1_u64;
        let mut rec = [0.0_f64; TELEMETRY_SAMPLE_SCALAR_COUNT];
        let seg_now = next_recorder.as_ref().map_or(next_segment, |r| r.segment);
        telemetry::write_telemetry_sample_into(&next_sim, &eval_box, next_sample_seq, seg_now, &mut rec);
        next_sample_seq += 1;
        next_pending.push(&rec);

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
                next_sim.capture_committed_with_dt_into(grid_dt, &mut eval_box);
                let cur_seg = next_recorder.as_ref().map_or(next_segment, |r| r.segment);
                telemetry::write_telemetry_sample_into(
                    &next_sim,
                    &eval_box,
                    next_sample_seq,
                    cur_seg,
                    &mut rec,
                );
                next_sample_seq += 1;
                next_pending.push(&rec);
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
            .ok_or_else(|| ApiError::msg("E_BAD_SEQUENCE", "frame sequence overflow"))?;
        if next_frame_seq >= MAX_SAFE_INTEGER {
            return Err(ApiError::msg(
                "E_BAD_SEQUENCE",
                "start a new session before frameSeq reaches 2^53-1",
            ));
        }

        self.initial_input = next_config.input.clone();
        self.current_input = next_config.input.clone();
        self.config = next_config;
        self.sim = next_sim;
        self.recorder = next_recorder;
        self.replay_identity = recorder_identity;
        self.initial_trim = Some(trim);
        self.input_event_seq = next_input_event_seq;
        self.segment = next_segment;
        self.initial_excitation_input = None;
        self.excitation_input = None;
        self.identity = next_identity;
        self.revisions = next_revisions;
        self.completed_sweep = None;
        self.frame_seq = next_frame_seq;
        self.last_evaluation = eval_box;
        self.pending_samples = next_pending;
        self.next_sample_seq = next_sample_seq;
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
        let base_matches = request.base.spec == self.config.spec
            && request.base.setup == self.config.setup
            && request.base.condition == self.config.condition
            && request.base_revisions.geometry_revision == self.revisions.geometry_revision
            && request.base_revisions.setup_revision == self.revisions.setup_revision;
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
        let grid = fs01_physics::sweep::SweepGrid::new(request)
            .map_err(|error| ApiError::new("E_SWEEP_INVALID", error.message))?;
        if grid.physics_config_hash != hash_hex(&self.identity.physics_config_hash) {
            return Err(ApiError::new(
                "E_STALE_REVISION",
                "sweep physicsConfigHash does not match the live instance",
            ));
        }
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
        let (sample, sample_count, live_time, phys_hash, exp_hash) = match &state.backend {
            ReplaySource::LiveRing { session } => {
                let recorder = self.recorder.as_ref().ok_or_else(missing_recorder_err)?;
                let sample = recorder
                    .ring
                    .get(state.sample_index)
                    .ok_or_else(|| ApiError::new("E_BAD_SEQUENCE", "replay cursor is out of range"))?;
                (
                    sample,
                    recorder.ring.len(),
                    session.live_time,
                    self.identity.physics_config_hash,
                    self.identity.experiment_config_hash,
                )
            }
            ReplaySource::ExternalFile {
                file, live_time, ..
            } => {
                let sample = file
                    .samples
                    .get(state.sample_index)
                    .ok_or_else(|| ApiError::new("E_BAD_SEQUENCE", "replay cursor is out of range"))?;
                (
                    sample,
                    file.samples.len(),
                    *live_time,
                    file.identity.physics_config_hash,
                    file.identity.experiment_config_hash,
                )
            }
        };
        let snapshot = &sample.snapshot;
        let mut w = JsonWriter::with_capacity(768);
        w.begin_obj();
        w.field_str("replaySessionId", &state.replay_session_id);
        w.field_str("sessionId", &state.session_id);
        w.field_str("source", &state.source);
        w.field_bool("active", true);
        w.field_usize("sampleIndex", state.sample_index);
        w.field_usize("sampleCount", sample_count);
        w.field_u32("segment", sample.segment);
        w.field_f64("t", snapshot.t);
        w.field_f64("liveTime", live_time);
        w.field_usize("stepCount", snapshot.step_count);
        w.field_u64("inputEventSeq", snapshot.input_event_seq);
        w.key("revisions");
        w.begin_obj();
        w.field_u64("geometryRevision", snapshot.revisions.geometry_revision);
        w.field_u64("setupRevision", snapshot.revisions.setup_revision);
        w.end_obj();
        w.field_str("physicsConfigHash", &hash_hex(&phys_hash));
        w.field_str("experimentConfigHash", &hash_hex(&exp_hash));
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
                "use open_replay_bytes for fs01replay binary files",
            ));
        }
        if request.session_id.is_empty() || request.replay_session_id.is_empty() {
            return Err(ApiError::bad_config(
                "sessionId and replaySessionId must be non-empty",
            ));
        }
        if let Some(exp_p) = request.expected_physics_hash.as_deref() {
            if exp_p != hash_hex(&self.identity.physics_config_hash) {
                return Err(ApiError::msg(
                    "E_REPLAY_INCOMPATIBLE",
                    "expectedPhysicsConfigHash mismatch",
                ));
            }
        }
        if let Some(exp_e) = request.expected_experiment_hash.as_deref() {
            if exp_e != hash_hex(&self.identity.experiment_config_hash) {
                return Err(ApiError::msg(
                    "E_REPLAY_INCOMPATIBLE",
                    "expectedExperimentConfigHash mismatch",
                ));
            }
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
        let rev = scratch.snapshot.revisions;
        self.replay = Some(ReplayState {
            backend: ReplaySource::LiveRing { session },
            session_id: request.session_id,
            replay_session_id: request.replay_session_id,
            source: request.source,
            sample_index: index,
            live_evaluation: *self.last_evaluation,
        });
        self.publish_replay_with_revisions(&scratch.sim, scratch.evaluation, rev)?;
        self.replay_info()
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn open_replay_bytes(&mut self, request_json: &str, bytes: &[u8]) -> ApiResult<String> {
        self.ensure_live()?;
        let request = OpenReplayInput::parse(request_json)?;
        if request.source != "fs01replay" {
            return Err(ApiError::new(
                "E_REPLAY_INCOMPATIBLE",
                "open_replay_bytes requires source='fs01replay'",
            ));
        }
        if request.session_id.is_empty() || request.replay_session_id.is_empty() {
            return Err(ApiError::bad_config(
                "sessionId and replaySessionId must be non-empty",
            ));
        }
        let mut file = Box::new(replay_codec::decode_replay_file(
            bytes,
            request.expected_physics_hash.as_deref(),
            request.expected_experiment_hash.as_deref(),
        )?);
        let sample_count = file.samples.len();
        let index = request
            .initial_sample_index
            .unwrap_or_else(|| sample_count.saturating_sub(1));
        if index >= sample_count {
            return Err(ApiError::new(
                "E_BAD_SEQUENCE",
                "initialSampleIndex is outside the replay file",
            ));
        }
        let before = Box::new(self.capture_snapshot_state()?);
        let frame_seq = advance_frame_seq(&mut self.frame_seq)?;
        let live_was_running = self.sim.scheduler.running;
        let live_time = before.t;
        self.sim.scheduler.running = false;

        let rev = {
            let sample_snap = &file.samples[index].snapshot;
            sample_snap.restore_fields_into(&mut file.scratch_sim);
            file.scratch_sim.scheduler.running = false;
            sample_snap.revisions
        };
        let live_evaluation = *self.last_evaluation;
        file.scratch_sim.capture_committed_with_dt_into(
            1.0 / f64::from(file.identity.step_hz),
            &mut self.last_evaluation,
        );

        write_frame_words_into(
            &file.scratch_sim,
            &self.last_evaluation,
            frame_seq,
            rev,
            true,
            &mut self.frame_core,
            &mut self.frame_ext,
        );
        self.replay = Some(ReplayState {
            backend: ReplaySource::ExternalFile {
                file,
                before,
                live_was_running,
                live_time,
            },
            session_id: request.session_id,
            replay_session_id: request.replay_session_id,
            source: request.source,
            sample_index: index,
            live_evaluation,
        });
        self.replay_info()
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn export_replay(&self, options_json: Option<&str>) -> ApiResult<Vec<u8>> {
        let parsed = match options_json.map(str::trim) {
            Some(s) if !s.is_empty() && s != "null" => Some(json_lite::parse(s)?),
            _ => None,
        };
        let mut app_version = env!("CARGO_PKG_VERSION");
        let mut created_at = "1970-01-01T00:00:00.000Z";
        let mut source_kind = "live-ring";
        let mut replay_session_id: Option<&str> = None;
        if let Some(root) = parsed.as_ref() {
            let obj = root
                .as_object()
                .ok_or_else(|| ApiError::bad_config("exportReplay options must be an object"))?;
            if let Some(v) = opt_str(obj, "appVersion")? {
                app_version = v;
            }
            if let Some(v) = opt_str(obj, "createdAt")? {
                created_at = v;
            }
            if let Some(v) = opt_str(obj, "source")? {
                source_kind = v;
            }
            replay_session_id = opt_str(obj, "replaySessionId")?;
        }
        match source_kind {
            "active-replay" => {
                let state = self
                    .replay
                    .as_ref()
                    .ok_or_else(|| ApiError::new("E_NOT_READY", "no replay session is open"))?;
                if let Some(id) = replay_session_id {
                    if state.replay_session_id != id {
                        return Err(ApiError::new(
                            "E_NOT_READY",
                            "replaySessionId does not match the active session",
                        ));
                    }
                }
                if let ReplaySource::ExternalFile { file, .. } = &state.backend {
                    return replay_codec::encode_replay_samples(
                        &file.config,
                        file.identity,
                        &file.initial_input,
                        &file.input_events,
                        file.initial_trim.as_ref(),
                        file.samples.len(),
                        &|i| file.samples.get(i),
                        app_version,
                        created_at,
                    );
                }
            }
            "live-ring" => {}
            "episode" => {
                let obj = parsed
                    .as_ref()
                    .and_then(JVal::as_object)
                    .ok_or_else(|| ApiError::bad_config("episode exportReplay requires options object"))?;
                return crate::episode::export_episode_replay_from_options(
                    obj,
                    app_version,
                    created_at,
                );
            }
            _ => {
                return Err(ApiError::bad_config(
                    "exportReplay source must be 'live-ring', 'active-replay', or 'episode'",
                ));
            }
        }
        let recorder = self.recorder.as_ref().ok_or_else(|| {
            ApiError::new("E_UNSUPPORTED", "recordReplay=false disables the live ring")
        })?;
        replay_codec::encode_replay_samples(
            &self.config,
            recorder.identity,
            &recorder.initial_input,
            &recorder.input_events,
            self.initial_trim.as_ref(),
            recorder.ring.len(),
            &|i| recorder.ring.get(i),
            app_version,
            created_at,
        )
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn replay_sample_count(&self, replay_session_id: &str) -> ApiResult<u32> {
        if replay_session_id.is_empty() {
            return Ok(self
                .recorder
                .as_ref()
                .ok_or_else(|| {
                    ApiError::new("E_UNSUPPORTED", "recordReplay=false disables the live ring")
                })?
                .ring
                .len() as u32);
        }
        let state = self.replay_state(replay_session_id)?;
        let len = match &state.backend {
            ReplaySource::LiveRing { .. } => {
                self.recorder
                    .as_ref()
                    .ok_or_else(missing_recorder_err)?
                    .ring
                    .len()
            }
            ReplaySource::ExternalFile { file, .. } => file.samples.len(),
        };
        Ok(len as u32)
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn read_replay_series(
        &mut self,
        replay_session_id: &str,
        out_words: &mut [f64],
    ) -> ApiResult<String> {
        #[cfg_attr(target_arch = "wasm32", inline(never))]
        fn pack_series<'a>(
            scratch: &mut Sim,
            dt: f64,
            count: usize,
            get: &(dyn Fn(usize) -> Option<&'a fs01_physics::replay::ReplaySample> + 'a),
            out_words: &mut [f64],
        ) -> ApiResult<Option<f64>> {
            if out_words.len() != count * TELEMETRY_SAMPLE_SCALAR_COUNT {
                return Err(ApiError::msg(
                    "E_BAD_MESSAGE",
                    "read_replay_series buffer length mismatch",
                ));
            }
            let mut eval_box = new_boxed_eval();
            let mut rec = [0.0_f64; TELEMETRY_SAMPLE_SCALAR_COUNT];
            let mut exc_dur = None;
            for idx in 0..count {
                let Some(sample) = get(idx) else {
                    return Err(ApiError::msg("E_BAD_SEQUENCE", "replay sample missing"));
                };
                if exc_dur.is_none() {
                    exc_dur = sample
                        .snapshot
                        .excitation
                        .map(|e| e.spec.duration)
                        .or_else(|| sample.snapshot.program.as_ref().map(|p| p.active_duration_s));
                }
                sample.snapshot.restore_fields_into(scratch);
                scratch.capture_committed_with_dt_into(dt, &mut eval_box);
                telemetry::write_telemetry_sample_into(
                    scratch,
                    &eval_box,
                    (idx + 1) as u64,
                    sample.segment,
                    &mut rec,
                );
                let off = idx * TELEMETRY_SAMPLE_SCALAR_COUNT;
                out_words[off..off + TELEMETRY_SAMPLE_SCALAR_COUNT].copy_from_slice(&rec);
            }
            Ok(exc_dur)
        }

        let (session_id_out, source_out, step_hz, sample_count, phys_hash, exp_hash, initial_input, input_events_slice, exc_dur) =
            if replay_session_id.is_empty()
                || matches!(
                    self.replay_state(replay_session_id)?.backend,
                    ReplaySource::LiveRing { .. }
                )
            {
                let (sid, src) = if replay_session_id.is_empty() {
                    ("live-ring", "live-ring")
                } else {
                    let st = self.replay_state(replay_session_id)?;
                    (st.replay_session_id.as_str(), st.source.as_str())
                };
                let recorder = self.recorder.as_ref().ok_or_else(|| {
                    if replay_session_id.is_empty() {
                        ApiError::new("E_UNSUPPORTED", "recordReplay=false disables the live ring")
                    } else {
                        missing_recorder_err()
                    }
                })?;
                let count = recorder.ring.len();
                let mut scratch = new_boxed_sim(self.config.to_flat_v08());
                let dt = 1.0 / f64::from(recorder.identity.step_hz);
                let exc_dur =
                    pack_series(&mut scratch, dt, count, &|i| recorder.ring.get(i), out_words)?
                        .or_else(|| recorder.initial_input.excitation.map(|e| e.duration));
                (
                    sid,
                    src,
                    recorder.identity.step_hz,
                    count,
                    recorder.identity.physics_config_hash,
                    recorder.identity.experiment_config_hash,
                    recorder.initial_input.clone(),
                    recorder.input_events.as_slice(),
                    exc_dur,
                )
            } else {
                let state = self
                    .replay
                    .as_mut()
                    .ok_or_else(|| ApiError::new("E_NOT_READY", "no replay session is open"))?;
                let sid = state.replay_session_id.as_str();
                let src = state.source.as_str();
                let ReplaySource::ExternalFile { file, .. } = &mut state.backend else {
                    return Err(ApiError::new("E_INTERNAL", "expected external replay"));
                };
                let count = file.samples.len();
                let dt = 1.0 / f64::from(file.identity.step_hz);
                let exc_dur = pack_series(
                    &mut file.scratch_sim,
                    dt,
                    count,
                    &|i| file.samples.get(i),
                    out_words,
                )?
                .or_else(|| file.initial_input.excitation.map(|e| e.duration));
                (
                    sid,
                    src,
                    file.identity.step_hz,
                    count,
                    file.identity.physics_config_hash,
                    file.identity.experiment_config_hash,
                    file.initial_input.clone(),
                    file.input_events.as_slice(),
                    exc_dur,
                )
            };
        let summary = telemetry::compute_maneuver_summary(out_words, exc_dur);
        let mut w = JsonWriter::with_capacity(2048);
        w.begin_obj();
        w.field_str("replaySessionId", session_id_out);
        w.field_str("source", source_out);
        w.fields_u64(
            "stepHz,sampleHz,sampleCount,stride",
            &[
                u64::from(step_hz),
                100,
                sample_count as u64,
                TELEMETRY_SAMPLE_SCALAR_COUNT as u64,
            ],
        );
        w.fields_str(
            "physicsConfigHash,experimentConfigHash",
            &[&hash_hex(&phys_hash), &hash_hex(&exp_hash)],
        );
        w.key("initialInput");
        wire::write_input_json(&mut w, &initial_input);
        w.key("inputEvents");
        replay_codec::write_input_events_json(&mut w, input_events_slice);
        w.key("summary");
        telemetry::write_maneuver_summary_json(&mut w, summary.as_ref());
        w.end_obj();
        Ok(w.finish())
    }

    #[inline(never)]
    pub fn seek_replay(&mut self, replay_session_id: &str, sample_index: u32) -> ApiResult<String> {
        let index = sample_index as usize;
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
        match &mut state.backend {
            ReplaySource::LiveRing { session } => {
                let scratch = session.seek(
                    self.recorder.as_ref().ok_or_else(missing_recorder_err)?,
                    index,
                )?;
                let frame_seq = advance_frame_seq(&mut self.frame_seq)?;
                state.sample_index = index;
                *self.last_evaluation = scratch.evaluation;
                write_frame_words_into(
                    &scratch.sim,
                    &self.last_evaluation,
                    frame_seq,
                    scratch.snapshot.revisions,
                    true,
                    &mut self.frame_core,
                    &mut self.frame_ext,
                );
            }
            ReplaySource::ExternalFile { file, .. } => {
                let sample = file
                    .samples
                    .get(index)
                    .ok_or_else(|| ApiError::new("E_BAD_SEQUENCE", "replay cursor is out of range"))?;
                let snap = sample.snapshot.clone();
                let frame_seq = advance_frame_seq(&mut self.frame_seq)?;
                snap.restore_fields_into(&mut file.scratch_sim);
                file.scratch_sim.scheduler.running = false;
                file.scratch_sim.capture_committed_with_dt_into(
                    1.0 / f64::from(file.identity.step_hz),
                    &mut self.last_evaluation,
                );
                state.sample_index = index;
                write_frame_words_into(
                    &file.scratch_sim,
                    &self.last_evaluation,
                    frame_seq,
                    snap.revisions,
                    true,
                    &mut self.frame_core,
                    &mut self.frame_ext,
                );
            }
        }
        self.replay_info()
    }

    #[inline(never)]
    fn step_replay(&mut self, replay_session_id: &str, forward: bool) -> ApiResult<String> {
        let target = {
            let state = self.replay_state(replay_session_id)?;
            let next = if forward {
                state.sample_index.checked_add(1)
            } else {
                state.sample_index.checked_sub(1)
            }
            .ok_or_else(|| ApiError::new("E_BAD_SEQUENCE", "replay cursor overflow"))?;
            if let ReplaySource::ExternalFile { file, .. } = &state.backend {
                let from = file
                    .samples
                    .get(state.sample_index)
                    .ok_or_else(|| ApiError::new("E_BAD_SEQUENCE", "replay cursor out of range"))?;
                let to = file
                    .samples
                    .get(next)
                    .ok_or_else(|| ApiError::new("E_BAD_SEQUENCE", "replay cursor out of range"))?;
                let dir = if forward { 1_i64 } else { -1_i64 };
                let expected_steps = file.identity.sample_stride() as i64;
                let step_delta = to.snapshot.step_count as i64 - from.snapshot.step_count as i64;
                let expected_dt = (dir as f64) / f64::from(REPLAY_SAMPLE_HZ);
                if from.segment != to.segment
                    || step_delta != dir * expected_steps
                    || ((to.snapshot.t - from.snapshot.t) - expected_dt).abs() > 1e-9
                {
                    return Err(ApiError::new("E_BAD_SEQUENCE", "replay step crossed segment boundary"));
                }
            }
            next
        };
        let is_live = matches!(
            self.replay.as_ref().map(|s| &s.backend),
            Some(ReplaySource::LiveRing { .. })
        );
        if is_live {
            let state = self
                .replay
                .as_mut()
                .ok_or_else(|| ApiError::new("E_NOT_READY", "no replay session is open"))?;
            if let ReplaySource::LiveRing { session } = &mut state.backend {
                let recorder = self.recorder.as_ref().ok_or_else(missing_recorder_err)?;
                let scratch = if forward {
                    session.step_forward(recorder)?
                } else {
                    session.step_backward(recorder)?
                };
                let frame_seq = advance_frame_seq(&mut self.frame_seq)?;
                state.sample_index = target;
                *self.last_evaluation = scratch.evaluation;
                write_frame_words_into(
                    &scratch.sim,
                    &self.last_evaluation,
                    frame_seq,
                    scratch.snapshot.revisions,
                    true,
                    &mut self.frame_core,
                    &mut self.frame_ext,
                );
            }
            self.replay_info()
        } else {
            self.seek_replay(replay_session_id, target as u32)
        }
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
        let state = self
            .replay
            .take()
            .ok_or_else(|| ApiError::new("E_NOT_READY", "no replay session is open"))?;
        let bitwise_identical = match state.backend {
            ReplaySource::LiveRing { mut session } => {
                let recorder = self.recorder.as_mut().ok_or_else(missing_recorder_err)?;
                session.close(recorder, &mut self.sim)?.bitwise_identical
            }
            ReplaySource::ExternalFile {
                before,
                live_was_running,
                ..
            } => {
                self.sim.scheduler.running = live_was_running;
                let after = self.capture_snapshot_state()?;
                before.bitwise_eq(&after)
            }
        };
        self.publish(state.live_evaluation)?;
        let mut w = JsonWriter::with_capacity(512);
        w.begin_obj();
        w.field_bool("bitwiseIdentical", bitwise_identical);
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
    pub fn replay_snapshot(&mut self) -> ApiResult<ReplaySnapshot> {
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

    fn completed_result(_instance: &SimInstance, request: &SweepRequest) -> SweepResult {
        let result = sweep::run_sequential(request, &CancellationToken::new()).unwrap();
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
        let grid = sweep::SweepGrid::new(&request).unwrap();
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
        reference.apply_input(request.base.input.clone());
        let mut tmp_eval = Evaluation::default();
        for step in 1..=grid.total_steps {
            reference.step_into(grid.dt, &mut tmp_eval);
            if step % grid.sample_stride == 0 {
                reference.capture_committed_with_dt_into(grid.dt, &mut tmp_eval);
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
    fn sweep_apply_decouples_live_steps_and_input_but_rejects_stale_physics_config() {
        // R4-G04: live stepping and live input changes do NOT invalidate sweepApply
        // when spec/setup/condition (revisions + physicsConfigHash) remain unchanged.
        let mut instance = SimInstance::from_json("{}", 500, 0).unwrap();
        instance.step(10).unwrap();
        let info: Value = serde_json::from_str(&instance.info_json(0)).unwrap();
        // Independent sweep preset input (startTime=0, loop=false) different from live input!
        let mut sweep_input = info["config"]["input"].clone();
        sweep_input["throttle"] = json!(0.35);
        sweep_input["excitation"] = json!({
            "kind": "stepSteer",
            "startTime": 0.0,
            "duration": 0.05,
            "loop": false,
            "loopMode": "continuous",
            "cycleCount": 1,
            "params": {
                "amplitudeMm": 25.0, "speedKph": 120.0, "side": "left", "pulseLengthM": 2.0,
                "freqHz": 1.5, "cycles": 2.0, "fStartHz": 0.8, "fEndHz": 6.0, "sweepDuration": 0.2,
                "scale": 1.0, "steerDeg": 2.0, "throttlePeak": 0.8, "brakePeak": 0.8,
                "speedHold": false, "impulseKind": null
            }
        });
        let request: SweepRequest = serde_json::from_value(json!({
            "runId": "apply-decoupled",
            "base": {
                "spec": info["config"]["spec"],
                "setup": info["config"]["setup"],
                "condition": info["config"]["condition"],
                "input": sweep_input,
            },
            "baseRevisions": info["ack"]["revisions"],
            "baseInputEventSeq": info["ack"]["inputEventSeq"],
            "axes": [
                {"path":"setup.wheelRateF","start":100.0,"end":101.0,"count":16},
                {"path":"setup.dampingR","start":0.3,"end":0.31,"count":16}
            ],
            "metrics": ["cplvN", "minGapMm"],
            "durationS": 0.46,
            "stepHz": 500,
            "seed": info["seed"],
            "tailPolicy": "preset"
        }))
        .unwrap();
        let result = completed_result(&instance, &request);
        instance
            .register_sweep_result(request.clone(), result.clone())
            .unwrap();

        // Invalid cellIndex must be rejected without mutating live state.
        let before = instance.capture_snapshot_json().unwrap();
        let invalid = instance
            .sweep_apply(&apply_request(&instance, &request.run_id, 256))
            .unwrap_err();
        assert_eq!(invalid.code, "E_SWEEP_INVALID");
        assert_eq!(instance.capture_snapshot_json().unwrap(), before);

        // Advance live sim by 15 steps AND change live input: sweepApply MUST STILL SUCCEED!
        instance.step(15).unwrap();
        instance.set_input(r#"{"throttle":0.6,"steerDeg":1.5}"#).unwrap();
        let grid = sweep::SweepGrid::new(&request).unwrap();
        let cell = sweep::execute_cell(&request, &grid, 0);
        let applied: Value = serde_json::from_str(
            &instance
                .sweep_apply(&apply_request(&instance, &request.run_id, 0))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(applied["cellIndex"], 0);
        assert_eq!(
            applied["metrics"][0].as_f64().unwrap().to_bits(),
            cell.metrics[0].to_bits()
        );
        assert_eq!(
            applied["metrics"][1].as_f64().unwrap().to_bits(),
            cell.metrics[1].to_bits()
        );
        assert_eq!(instance.current_input, request.base.input);

        // Now register another sweep, mutate setup via configure, and confirm E_STALE_REVISION.
        let req2 = self::request(&instance, "apply-mutated", 0.46);
        let res2 = completed_result(&instance, &req2);
        instance
            .register_sweep_result(req2.clone(), res2)
            .unwrap();
        let pre_apply = apply_request(&instance, &req2.run_id, 0);
        let rev = instance.revisions;
        instance
            .configure(
                r#"{"setup":{"fuelMass":25.0}}"#,
                rev.geometry_revision as f64,
                rev.setup_revision as f64,
            )
            .unwrap();
        let after_cfg = instance.capture_snapshot_json().unwrap();
        let stale = instance.sweep_apply(&pre_apply).unwrap_err();
        assert_eq!(stale.code, "E_STALE_REVISION");
        assert_eq!(instance.capture_snapshot_json().unwrap(), after_cfg);
    }

    #[test]
    fn sweep_apply_enforces_zero_ulp_same_backend_and_sub_1e6_cross_backend_v54() {
        let mut instance = SimInstance::from_json("{}", 500, 0).unwrap();
        let req = request(&instance, "v54-hybrid-tol", 0.46);
        let base_res = completed_result(&instance, &req);

        // 1. Same-backend (cross_backend = false) MUST reject even a 1-ULP perturbation.
        let mut one_ulp = base_res.clone();
        let orig = one_ulp.metrics[0].values[3];
        one_ulp.metrics[0].values[3] = f64::from_bits(orig.to_bits() + 1);
        instance
            .register_sweep_result(req.clone(), one_ulp)
            .unwrap();
        let err_ulp = instance
            .sweep_apply(&apply_request(&instance, &req.run_id, 3))
            .unwrap_err();
        assert_eq!(err_ulp.code, "E_SWEEP_INVALID");

        // 2. Cross-backend (tauri-hybrid native rayon -> JSC/WebView WASM) MUST accept < 1e-6 drift.
        let mut sub_tol = base_res.clone();
        sub_tol.metrics[0].values[3] += 5.0e-7;
        sub_tol.cell_trim[3].achieved_lat_g += 2.0e-7;
        instance
            .register_cross_backend_sweep_result(req.clone(), sub_tol)
            .unwrap();
        let ack_json = instance
            .sweep_apply(&apply_request(&instance, &req.run_id, 3))
            .unwrap();
        let ack: Value = serde_json::from_str(&ack_json).unwrap();
        assert_eq!(ack["command"], "sweepApply");
        assert_eq!(ack["cellIndex"], 3);
        // Authoritative ack.metrics come from the live instance's own fresh single-cell run.
        assert_eq!(
            ack["metrics"][0].as_f64().unwrap().to_bits(),
            base_res.metrics[0].values[3].to_bits()
        );

        // 3. Cross-backend MUST still reject drift >= 1e-6 without mutating live setup.
        let mut fresh = SimInstance::from_json("{}", 500, 0).unwrap();
        let req_bad = request(&fresh, "v54-hybrid-exceed", 0.46);
        let mut over_tol = completed_result(&fresh, &req_bad);
        over_tol.metrics[0].values[3] += 1.5e-6;
        fresh
            .register_cross_backend_sweep_result(req_bad.clone(), over_tol)
            .unwrap();
        let before_snap = fresh.capture_snapshot_json().unwrap();
        let err_over = fresh
            .sweep_apply(&apply_request(&fresh, &req_bad.run_id, 3))
            .unwrap_err();
        assert_eq!(err_over.code, "E_SWEEP_INVALID");
        assert_eq!(fresh.capture_snapshot_json().unwrap(), before_snap);
    }

    #[test]
    fn self_tests_and_static_features_cover_all_30_checks_and_kinematics() {
        let instance = SimInstance::from_json("{}", 500, 0).unwrap();
        let info: Value = serde_json::from_str(&instance.info_json(0)).unwrap();
        let sf = &info["staticFeatures"];
        assert!(sf["downforceAt300N"].as_f64().unwrap() > 0.0);
        assert!(sf["frontRollStiffnessPct"].as_f64().unwrap() > 0.0);
        assert!(sf["frequencies"]["heave"].as_f64().unwrap() > 0.0);
        assert_eq!(sf["levelLoads"].as_array().unwrap().len(), 4);
        assert_eq!(sf["suspKinematicsSweep"]["front"].as_array().unwrap().len(), 13);
        assert_eq!(sf["suspKinematicsSweep"]["rear"].as_array().unwrap().len(), 13);

        let report: Value = serde_json::from_str(&instance.run_self_tests(None).unwrap()).unwrap();
        assert_eq!(report["total"], 30);
        assert_eq!(report["passed"], 30);
        assert_eq!(report["allPass"], true);
        assert_eq!(report["staticCount"], 14);
        assert_eq!(report["dynamicCount"], 16);
        let tests = report["tests"].as_array().unwrap();
        assert_eq!(tests.len(), 30);
        assert_eq!(tests[0]["id"], "static-01");
        assert_eq!(tests[0]["group"], "static");
        assert_eq!(tests[13]["id"], "static-14");
        assert_eq!(tests[14]["id"], "dynamic-01");
        assert_eq!(tests[14]["group"], "dynamic");
        assert_eq!(tests[29]["id"], "dynamic-16");

        let stale = instance
            .run_self_tests(Some(r#"{"revisions":{"geometryRevision":99,"setupRevision":0}}"#))
            .unwrap_err();
        assert_eq!(stale.code, "E_STALE_REVISION");
    }

    #[test]
    fn lossless_100hz_drain_and_fs01replay_round_trip_preserve_isolation() {
        let mut live = SimInstance::from_json("{}", 500, 42).unwrap();
        // Step at 0.05x, 1x, 2x equivalent dt chunks (total 25 steps = 5 x 100 Hz boundaries + t=0 = 6 samples)
        live.step(5).unwrap();
        live.set_input(r#"{"throttle":0.3,"steerDeg":1.5}"#).unwrap();
        live.step(10).unwrap();
        live.reset_dynamics().unwrap();
        live.step(10).unwrap();

        let pending = live.pending_telemetry_sample_count() as usize;
        // t=0 (seg0), +1 (step5), +2 (step10,15), reset t=0 (seg1), +2 (step5,10) = 7 samples
        assert_eq!(pending, 7);
        let mut drained_words = vec![0.0_f64; pending * TELEMETRY_SAMPLE_SCALAR_COUNT];
        assert_eq!(live.drain_telemetry_samples(&mut drained_words).unwrap() as usize, pending);
        assert_eq!(live.pending_telemetry_sample_count(), 0);
        for i in 0..pending {
            assert_eq!(drained_words[i * TELEMETRY_SAMPLE_SCALAR_COUNT], (i + 1) as f64);
        }

        // Export FS01RPL5 CBOR bytes
        let cbor = live
            .export_replay(Some(r#"{"appVersion":"0.8.0","createdAt":"2026-12-01T00:00:00.000Z"}"#))
            .unwrap();
        assert_eq!(&cbor[..8], b"FS01RPL5");

        // Open on a DIFFERENT live instance with a different setup to verify full isolation!
        let mut host = SimInstance::from_json(r#"{"setup":{"fuelMass":45.0}}"#, 500, 7).unwrap();
        host.step(5).unwrap();
        let host_before = host.replay_snapshot().unwrap();
        let opened: Value = serde_json::from_str(
            &host
                .open_replay_bytes(
                    r#"{"source":"fs01replay","sessionId":"host","replaySessionId":"file-1","initialSampleIndex":null}"#,
                    &cbor,
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(opened["source"], "fs01replay");
        assert_eq!(opened["sampleCount"], pending);
        assert_eq!(opened["sampleIndex"], pending - 1);

        let mut series_words = vec![0.0_f64; pending * TELEMETRY_SAMPLE_SCALAR_COUNT];
        let series_meta: Value = serde_json::from_str(
            &host.read_replay_series("file-1", &mut series_words).unwrap(),
        )
        .unwrap();
        assert_eq!(series_meta["sampleCount"], pending);
        assert_eq!(series_meta["stride"], 84);
        assert!(series_meta["summary"].is_object());
        assert_eq!(series_meta["inputEvents"].as_array().unwrap().len(), 2);
        // Every single 100 Hz drained sample must match read_replay_series bit-for-bit!
        for i in 0..drained_words.len() {
            assert_eq!(
                series_words[i].to_bits(),
                drained_words[i].to_bits(),
                "word {i} mismatch between live 100 Hz drain and FS01RPL5 replay series"
            );
        }

        // Seek & step backward/forward
        let sought: Value = serde_json::from_str(&host.seek_replay("file-1", 0).unwrap()).unwrap();
        assert_eq!(sought["sampleIndex"], 0);
        let fwd: Value = serde_json::from_str(&host.step_forward("file-1").unwrap()).unwrap();
        assert_eq!(fwd["sampleIndex"], 1);
        let back: Value = serde_json::from_str(&host.step_backward("file-1").unwrap()).unwrap();
        assert_eq!(back["sampleIndex"], 0);

        // Close replay and confirm host live instance is 100% bit-exact untouched!
        let closed: Value = serde_json::from_str(&host.close_replay("file-1").unwrap()).unwrap();
        assert_eq!(closed["bitwiseIdentical"], true);
        let host_after = host.replay_snapshot().unwrap();
        assert!(host_before.bitwise_eq(&host_after));

        // Corrupt magic -> E_REPLAY_INCOMPATIBLE
        let mut bad = cbor.clone();
        bad[0] = b'X';
        let err = host
            .open_replay_bytes(
                r#"{"source":"fs01replay","sessionId":"host","replaySessionId":"bad","initialSampleIndex":null}"#,
                &bad,
            )
            .unwrap_err();
        assert_eq!(err.code, "E_REPLAY_INCOMPATIBLE");
    }

    #[test]
    fn failed_replay_seek_and_step_never_leak_frame_seq() {
        let mut inst = SimInstance::from_json_with_replay("{}", 500, 0, true).unwrap();
        inst.step(20).unwrap();
        // Force a reset so segment 0 -> segment 1 boundary exists inside the live ring.
        inst.reset().unwrap();
        inst.step(10).unwrap();

        // Failing seek without an active replay session must not increment frame_seq.
        let seq_before_open = inst.frame_seq;
        assert_eq!(inst.seek_replay("missing", 0).unwrap_err().code, "E_NOT_READY");
        assert_eq!(inst.frame_seq, seq_before_open);

        let opened: Value = serde_json::from_str(
            &inst
                .open_replay(
                    r#"{"source":"live-ring","sessionId":"s1","replaySessionId":"r1","initialSampleIndex":null}"#,
                )
                .unwrap(),
        )
        .unwrap();
        let last_idx = opened["sampleIndex"].as_u64().unwrap() as u32;
        let seq_after_open = inst.frame_seq;
        assert_eq!(seq_after_open, seq_before_open + 1);

        // Wrong replaySessionId -> E_NOT_READY, frame_seq untouched.
        assert_eq!(inst.seek_replay("wrong-id", 0).unwrap_err().code, "E_NOT_READY");
        assert_eq!(inst.frame_seq, seq_after_open);

        // Out-of-bounds seek -> E_BAD_SEQUENCE, frame_seq untouched.
        assert_eq!(inst.seek_replay("r1", 99_999).unwrap_err().code, "E_BAD_SEQUENCE");
        assert_eq!(inst.frame_seq, seq_after_open);

        // step_forward past the end of LiveRing -> E_BAD_SEQUENCE, frame_seq untouched.
        assert_eq!(inst.step_forward("r1").unwrap_err().code, "E_BAD_SEQUENCE");
        assert_eq!(inst.frame_seq, seq_after_open);

        // Seek to start of segment 1 and attempt step_backward across segment boundary -> E_BAD_SEQUENCE, frame_seq untouched.
        let seg1_start = last_idx - 2;
        inst.seek_replay("r1", seg1_start).unwrap();
        let seq_at_seg1 = inst.frame_seq;
        assert_eq!(seq_at_seg1, seq_after_open + 1);
        assert_eq!(inst.step_backward("r1").unwrap_err().code, "E_BAD_SEQUENCE");
        assert_eq!(inst.frame_seq, seq_at_seg1);

        // Seek to 0 and attempt step_backward -> E_BAD_SEQUENCE, frame_seq untouched.
        inst.seek_replay("r1", 0).unwrap();
        let seq_at_zero = inst.frame_seq;
        assert_eq!(seq_at_zero, seq_at_seg1 + 1);
        assert_eq!(inst.step_backward("r1").unwrap_err().code, "E_BAD_SEQUENCE");
        assert_eq!(inst.frame_seq, seq_at_zero);

        // Closing replay must publish exact contiguous next frame_seq (+1).
        let closed: Value = serde_json::from_str(&inst.close_replay("r1").unwrap()).unwrap();
        assert_eq!(closed["bitwiseIdentical"], true);
        assert_eq!(inst.frame_seq, seq_at_zero + 1);
        assert_eq!(inst.frame_core()[0], (seq_at_zero + 1) as f64);
    }

    #[test]
    fn sample_ring_preallocated_tracks_dropped_and_direct_live_csv_works_during_file_replay() {
        let mut ring = SampleRing::new();
        assert_eq!(ring.capacity_samples(), REPLAY_CAPACITY);
        let rec = [1.0_f64; TELEMETRY_SAMPLE_SCALAR_COUNT];
        for _ in 0..(REPLAY_CAPACITY + 7) {
            ring.push(&rec);
        }
        assert_eq!(ring.len(), REPLAY_CAPACITY);
        assert_eq!(ring.dropped(), 7);
        let mut drained = vec![0.0_f64; REPLAY_CAPACITY * TELEMETRY_SAMPLE_SCALAR_COUNT];
        assert_eq!(ring.drain_into(&mut drained), REPLAY_CAPACITY);
        assert_eq!(ring.len(), 0);
        assert_eq!(ring.dropped(), 0);
        assert_eq!(ring.capacity_samples(), REPLAY_CAPACITY);

        // Verify direct live-ring read works even while an external replay is open,
        // and unknown export_replay source is rejected.
        let mut src = SimInstance::from_json_with_replay("{}", 500, 0, true).unwrap();
        src.step(15).unwrap();
        let cbor = src.export_replay(None).unwrap();
        assert_eq!(
            src.export_replay(Some(r#"{"source":"bogus"}"#))
                .unwrap_err()
                .code,
            "E_BAD_CONFIG"
        );

        let mut host = SimInstance::from_json_with_replay(r#"{"setup":{"fuelMass":40.0}}"#, 500, 1, true).unwrap();
        host.step(10).unwrap();
        let live_count = host.live_sample_count() as usize;
        let seq_before = host.frame_seq;
        host.open_replay_bytes(
            r#"{"source":"fs01replay","sessionId":"h","replaySessionId":"ext-1","initialSampleIndex":null}"#,
            &cbor,
        )
        .unwrap();
        assert_eq!(host.frame_seq, seq_before + 1);

        let mut words = vec![0.0_f64; live_count * TELEMETRY_SAMPLE_SCALAR_COUNT];
        let meta: Value = serde_json::from_str(&host.read_replay_series("", &mut words).unwrap()).unwrap();
        assert_eq!(meta["source"], "live-ring");
        assert_eq!(meta["sampleCount"], live_count);
        // Direct read must NOT mutate frame_seq or close active external replay.
        assert_eq!(host.frame_seq, seq_before + 1);
        host.close_replay("ext-1").unwrap();
    }

    #[test]
    fn step_and_plan_step_publish_single_phase_post_step_frame() {
        use fs01_physics::{
            config::RAD,
            dynamics::{body_point_from_cg, euler_from_quat, quat_normalize},
        };

        let cfg = r#"{
            "condition": {
                "venue": "provingGround",
                "regime": "cruise",
                "speedKph": 180.0,
                "speedHold": true
            },
            "input": {
                "steerDeg": 5.0,
                "throttle": 0.6
            }
        }"#;
        let mut inst = SimInstance::from_json(cfg, 500, 0).unwrap();
        let dt = 1.0 / 500.0;

        let verify_post_step = |inst: &SimInstance, prev_body_pos: [f64; 3], label: &str| {
            let core = inst.frame_core();
            let ext = inst.frame_ext();
            assert_eq!(core[1].to_bits(), inst.sim.time.to_bits(), "{label}: sim_time");

            let q = quat_normalize(inst.sim.state.quaternion);
            assert_eq!(core[8].to_bits(), q.w.to_bits(), "{label}: body_quat.w");
            assert_eq!(core[9].to_bits(), q.x.to_bits(), "{label}: body_quat.x");
            assert_eq!(core[10].to_bits(), q.y.to_bits(), "{label}: body_quat.y");
            assert_eq!(core[11].to_bits(), q.z.to_bits(), "{label}: body_quat.z");

            let expected_euler = euler_from_quat(q);
            assert_eq!(
                ext[6].to_bits(),
                (expected_euler.z * RAD).to_bits(),
                "{label}: roll_deg must match body_quat"
            );
            assert_eq!(
                ext[7].to_bits(),
                (expected_euler.y * RAD).to_bits(),
                "{label}: pitch_deg must match body_quat"
            );
            assert_eq!(
                ext[8].to_bits(),
                (expected_euler.x * RAD).to_bits(),
                "{label}: yaw_deg must match body_quat"
            );

            let expected_body_pos = body_point_from_cg(
                inst.sim.state.position,
                inst.sim.state.quaternion,
                inst.sim.reference.cg_body,
            );
            assert_eq!(core[5].to_bits(), expected_body_pos.x.to_bits(), "{label}: body_pos.x");
            assert_eq!(core[6].to_bits(), expected_body_pos.y.to_bits(), "{label}: body_pos.y");
            assert_eq!(core[7].to_bits(), expected_body_pos.z.to_bits(), "{label}: body_pos.z");
            assert_ne!(
                [core[5].to_bits(), core[6].to_bits(), core[7].to_bits()],
                [
                    prev_body_pos[0].to_bits(),
                    prev_body_pos[1].to_bits(),
                    prev_body_pos[2].to_bits(),
                ],
                "{label}: body_pos must advance to post-step pose"
            );

            assert_eq!(core[12].to_bits(), inst.sim.state.velocity.x.to_bits(), "{label}: vel.x");
            assert_eq!(core[13].to_bits(), inst.sim.state.velocity.y.to_bits(), "{label}: vel.y");
            assert_eq!(core[14].to_bits(), inst.sim.state.velocity.z.to_bits(), "{label}: vel.z");

            let mut oracle_sim = (*inst.sim).clone();
            let mut oracle_eval = Evaluation::default();
            oracle_sim.capture_committed_with_dt_into(dt, &mut oracle_eval);
            let mut ref_core = [0.0_f64; CORE_FRAME_SCALAR_COUNT];
            let mut ref_ext = [0.0_f64; EXTENSION_FRAME_SCALAR_COUNT];
            write_frame_words_into(
                &oracle_sim,
                &oracle_eval,
                inst.frame_seq,
                inst.revisions,
                false,
                &mut ref_core,
                &mut ref_ext,
            );
            for i in 0..CORE_FRAME_SCALAR_COUNT {
                assert_eq!(
                    core[i].to_bits(),
                    ref_core[i].to_bits(),
                    "{label}: frame_core[{i}] out of phase with committed post-step state"
                );
            }
            for i in 0..EXTENSION_FRAME_SCALAR_COUNT {
                assert_eq!(
                    ext[i].to_bits(),
                    ref_ext[i].to_bits(),
                    "{label}: frame_ext[{i}] out of phase with committed post-step state"
                );
            }
        };

        // Non-boundary step (step_count = 1, 4) and boundary step (step_count = 5, 10)
        for (count, label) in [
            (1_u32, "step(1) non-boundary"),
            (3_u32, "step(3) non-boundary"),
            (1_u32, "step(1) landing on sample boundary"),
            (5_u32, "step(5) landing on sample boundary"),
        ] {
            let prev = [inst.frame_core()[5], inst.frame_core()[6], inst.frame_core()[7]];
            assert_eq!(inst.step(count).unwrap(), count);
            verify_post_step(&inst, prev, label);
        }

        // plan_step() non-boundary (3 substeps -> step 13) and boundary (2 substeps -> step 15)
        for (wall_dt, expected_steps, label) in [
            (0.006, 3_u32, "plan_step(3) non-boundary"),
            (0.004, 2_u32, "plan_step(2) landing on sample boundary"),
        ] {
            let prev = [inst.frame_core()[5], inst.frame_core()[6], inst.frame_core()[7]];
            assert_eq!(inst.plan_step(wall_dt).unwrap(), expected_steps);
            verify_post_step(&inst, prev, label);
        }
    }

    #[test]
    fn step_and_plan_step_break_immediately_on_solver_failure_or_non_finite() {
        // 1) solver_failed mid-batch in step(): fails on substep 2 of 10
        let mut s_fail = SimInstance::from_json("{}", 500, 0).unwrap();
        s_fail.sim.state.position.y = 5.0; // unreachable suspension kinematics -> degraded
        s_fail.sim.solver_failure_steps = 8; // 9 on step 1, 10 -> solver_failed on step 2
        let executed = s_fail.step(10).unwrap();
        assert_eq!(executed, 2, "step() must break immediately on solver_failed");
        assert_eq!(s_fail.sim.step_count, 2);
        assert!(s_fail.sim.solver_failed);
        assert_eq!(s_fail.frame_core()[4] as u64 & 0b11, 2);
        assert_eq!(s_fail.frame_core()[1].to_bits(), s_fail.sim.time.to_bits());
        assert_eq!(s_fail.step(1).unwrap_err().code, "E_NUMERICS");
        assert_eq!(s_fail.sim.step_count, 2);

        // 2) solver_failed mid-batch in plan_step(): fails on substep 2 of 10
        let mut p_fail = SimInstance::from_json("{}", 500, 0).unwrap();
        p_fail.sim.state.position.y = 5.0;
        p_fail.sim.solver_failure_steps = 8;
        let executed = p_fail.plan_step(0.02).unwrap();
        assert_eq!(executed, 2, "plan_step() must break immediately on solver_failed");
        assert_eq!(p_fail.sim.step_count, 2);
        assert_eq!(p_fail.sim.scheduler.last_substeps, 2);
        assert!(p_fail.sim.solver_failed);
        assert_eq!(p_fail.frame_core()[4] as u64 & 0b11, 2);
        assert_eq!(p_fail.frame_core()[1].to_bits(), p_fail.sim.time.to_bits());
        assert_eq!(p_fail.plan_step(0.002).unwrap_err().code, "E_NUMERICS");
        assert_eq!(p_fail.sim.step_count, 2);

        // 3) non-finite state mid-batch in step(): fails on substep 1 of 10
        let mut s_nan = SimInstance::from_json("{}", 500, 0).unwrap();
        s_nan.sim.state.velocity.y = f64::NAN; // triggers !finite recovery on step 1 -> !flags.finite
        let executed = s_nan.step(10).unwrap();
        assert_eq!(executed, 1, "step() must break immediately on non-finite frame");
        assert_eq!(s_nan.sim.step_count, 1);
        assert!(!s_nan.sim.flags.finite);
        assert_eq!(s_nan.frame_core()[4] as u64 & 0b11, 2);
        assert_eq!((s_nan.frame_core()[4] as u64 >> 6) & 1, 0);
        assert_eq!(s_nan.frame_core()[1].to_bits(), s_nan.sim.time.to_bits());
        assert_eq!(s_nan.step(1).unwrap_err().code, "E_NUMERICS");
        assert_eq!(s_nan.sim.step_count, 1);

        // 4) non-finite state mid-batch in plan_step(): fails on substep 1 of 10
        let mut p_nan = SimInstance::from_json("{}", 500, 0).unwrap();
        p_nan.sim.state.velocity.y = f64::NAN;
        let executed = p_nan.plan_step(0.02).unwrap();
        assert_eq!(executed, 1, "plan_step() must break immediately on non-finite frame");
        assert_eq!(p_nan.sim.step_count, 1);
        assert_eq!(p_nan.sim.scheduler.last_substeps, 1);
        assert!(!p_nan.sim.flags.finite);
        assert_eq!(p_nan.frame_core()[4] as u64 & 0b11, 2);
        assert_eq!((p_nan.frame_core()[4] as u64 >> 6) & 1, 0);
        assert_eq!(p_nan.frame_core()[1].to_bits(), p_nan.sim.time.to_bits());
        assert_eq!(p_nan.plan_step(0.002).unwrap_err().code, "E_NUMERICS");
        assert_eq!(p_nan.sim.step_count, 1);
    }

    #[test]
    fn high_step_hz_drain_export_replay_series_and_sweep_apply_match_bitwise() {
        for step_hz in [1000_u32, 2000_u32] {
            // Cruise + stepSteer exercises dt-dependent tire relaxation across 1000 Hz and 2000 Hz.
            let cfg = r#"{
                "condition": {
                    "venue": "provingGround",
                    "regime": "cruise",
                    "speedKph": 180.0,
                    "speedHold": true
                }
            }"#;
            let mut sweep_inst = SimInstance::from_json(cfg, step_hz, 42).unwrap();
            sweep_inst
                .set_input(
                    r#"{"throttle":0.4,"excitation":{"kind":"stepSteer","startTime":0.0,"duration":0.05,"loop":false,"loopMode":"continuous","cycleCount":1,"params":{"steerDeg":3.0}}}"#,
                )
                .unwrap();
            let info: Value = serde_json::from_str(&sweep_inst.info_json(0)).unwrap();
            let sweep_req: SweepRequest = serde_json::from_value(json!({
                "runId": format!("dt-parity-{step_hz}"),
                "base": {
                    "spec": info["config"]["spec"],
                    "setup": info["config"]["setup"],
                    "condition": info["config"]["condition"],
                    "input": info["config"]["input"],
                },
                "baseRevisions": info["ack"]["revisions"],
                "baseInputEventSeq": info["ack"]["inputEventSeq"],
                "axes": [
                    {"path":"setup.wheelRateF","start":100.0,"end":100.0,"count":16},
                    {"path":"setup.dampingR","start":0.3,"end":0.3,"count":16}
                ],
                "metrics": ["cplvN", "minGapMm"],
                "durationS": 0.46,
                "stepHz": step_hz,
                "seed": 42,
                "tailPolicy": "preset"
            }))
            .unwrap();
            let grid = sweep::SweepGrid::new(&sweep_req).unwrap();
            let cell = sweep::execute_cell(&sweep_req, &grid, 0);
            assert_eq!(cell.status, CellStatus::Ok);
            let total_cells = grid.len();
            let result = SweepResult {
                run_id: sweep_req.run_id.clone(),
                status: SweepRunStatus::Completed,
                axes: grid.axes.clone(),
                metrics: sweep_req
                    .metrics
                    .iter()
                    .enumerate()
                    .map(|(m, &metric)| sweep::SweepMetricSeries {
                        metric,
                        values: vec![cell.metrics[m]; total_cells],
                    })
                    .collect(),
                cell_status: vec![CellStatus::Ok as u16; total_cells],
                cell_trim: vec![cell.trim; total_cells],
                physics_config_hash: grid.physics_config_hash.clone(),
                experiment_config_hash: grid.experiment_config_hash.clone(),
                sweep_request_hash: grid.sweep_request_hash.clone(),
                duration_s: sweep_req.duration_s,
                step_hz,
                seed: 42,
                total_steps: grid.total_steps,
                active_steps: grid.active_steps,
                tail_steps: grid.tail_steps,
                sample_stride: grid.sample_stride,
                completed_count: total_cells,
                error: None,
                base_revisions: sweep_req.base_revisions,
                base_input_event_seq: sweep_req.base_input_event_seq,
            };
            sweep_inst
                .register_sweep_result(sweep_req.clone(), result)
                .unwrap();
            sweep_inst
                .sweep_apply(&apply_request(&sweep_inst, &sweep_req.run_id, 0))
                .unwrap();

            let sample_count = sweep_inst.pending_telemetry_sample_count() as usize;
            assert_eq!(sample_count, grid.sample_count + 1);
            let mut sweep_drained = vec![0.0_f64; sample_count * TELEMETRY_SAMPLE_SCALAR_COUNT];
            assert_eq!(
                sweep_inst.drain_telemetry_samples(&mut sweep_drained).unwrap() as usize,
                sample_count
            );

            // Live ring captures the sole post-trim t=0 sample + grid.sample_count stepped samples,
            // strictly matching pending_telemetry_sample_count (§10.3 #4).
            let ring_count = sweep_inst.live_sample_count() as usize;
            assert_eq!(ring_count, sample_count);
            sweep_inst
                .recorder
                .as_ref()
                .expect("recorder active")
                .validate()
                .expect("sweep_apply recorder timeline must remain valid");
            let mut live_series = vec![0.0_f64; ring_count * TELEMETRY_SAMPLE_SCALAR_COUNT];
            let live_meta: Value = serde_json::from_str(
                &sweep_inst.read_replay_series("", &mut live_series).unwrap(),
            )
            .unwrap();
            assert_eq!(live_meta["stepHz"], step_hz);

            // Export FS01RPL5 CBOR and re-open on an isolated host instance
            let cbor = sweep_inst.export_replay(None).unwrap();
            let mut host = SimInstance::from_json("{}", 500, 0).unwrap();
            host.open_replay_bytes(
                r#"{"source":"fs01replay","sessionId":"h","replaySessionId":"ext","initialSampleIndex":0}"#,
                &cbor,
            )
            .unwrap();
            let mut ext_series = vec![0.0_f64; ring_count * TELEMETRY_SAMPLE_SCALAR_COUNT];
            let ext_meta: Value = serde_json::from_str(
                &host.read_replay_series("ext", &mut ext_series).unwrap(),
            )
            .unwrap();
            assert_eq!(ext_meta["stepHz"], step_hz);
            // Live-ring read_replay_series and exported FS01RPL5 read_replay_series must match bit-for-bit.
            for i in 0..live_series.len() {
                assert_eq!(
                    ext_series[i].to_bits(),
                    live_series[i].to_bits(),
                    "stepHz={step_hz}: word {i} mismatch between live-ring and exported FS01RPL5 series"
                );
            }
            // Every sample (0..sample_count, including post-trim t=0) must match bit-for-bit
            // between sweep_drained and live_series across all 72 telemetry words.
            for s in 0..sample_count {
                let base = s * TELEMETRY_SAMPLE_SCALAR_COUNT;
                for f in 0..TELEMETRY_SAMPLE_SCALAR_COUNT {
                    assert_eq!(
                        live_series[base + f].to_bits(),
                        sweep_drained[base + f].to_bits(),
                        "stepHz={step_hz} sample={s} field={f}: sweep_apply drain vs replay series mismatch"
                    );
                }
            }

            // Compare live-ring seek_replay frames against external FS01RPL5 seek_replay frames
            sweep_inst
                .open_replay(
                    r#"{"source":"live-ring","sessionId":"s","replaySessionId":"live","initialSampleIndex":0}"#,
                )
                .unwrap();
            for idx in 0..ring_count as u32 {
                sweep_inst.seek_replay("live", idx).unwrap();
                host.seek_replay("ext", idx).unwrap();
                let lc = sweep_inst.frame_core();
                let ec = host.frame_core();
                // Skip word 0 (frame_seq differs between instances)
                for w in 1..CORE_FRAME_SCALAR_COUNT {
                    assert_eq!(
                        lc[w].to_bits(),
                        ec[w].to_bits(),
                        "stepHz={step_hz} sample={idx}: frame_core[{w}] mismatch between live-ring seek and FS01RPL5 seek"
                    );
                }
                let le = sweep_inst.frame_ext();
                let ee = host.frame_ext();
                for w in 0..EXTENSION_FRAME_SCALAR_COUNT {
                    assert_eq!(
                        le[w].to_bits(),
                        ee[w].to_bits(),
                        "stepHz={step_hz} sample={idx}: frame_ext[{w}] mismatch between live-ring seek and FS01RPL5 seek"
                    );
                }
            }
            sweep_inst.close_replay("live").unwrap();
            host.close_replay("ext").unwrap();

            // Compare against a live SimInstance stepped in mixed non-boundary chunks at the same step_hz
            let cell_cfg = sweep::config_for_cell(&sweep_req, &grid, 0).unwrap();
            let cell_json = serde_json::to_string(&cell_cfg).unwrap();
            let mut live_step = SimInstance::from_json(&cell_json, step_hz, 42).unwrap();
            let mut remaining = grid.total_steps as u32;
            let chunk_pattern = [3_u32, 7, 11, 5];
            let mut p = 0;
            while remaining > 0 {
                let n = chunk_pattern[p % chunk_pattern.len()].min(remaining);
                assert_eq!(live_step.step(n).unwrap(), n);
                remaining -= n;
                p += 1;
            }
            let live_count = live_step.pending_telemetry_sample_count() as usize;
            assert_eq!(live_count, sample_count);
            assert_eq!(live_step.live_sample_count() as usize, sample_count);
            let mut live_drained = vec![0.0_f64; live_count * TELEMETRY_SAMPLE_SCALAR_COUNT];
            assert_eq!(
                live_step.drain_telemetry_samples(&mut live_drained).unwrap() as usize,
                live_count
            );
            // Live drain must match live read_replay_series and exported FS01RPL5 bit-for-bit.
            let mut live_step_series = vec![0.0_f64; live_count * TELEMETRY_SAMPLE_SCALAR_COUNT];
            live_step.read_replay_series("", &mut live_step_series).unwrap();
            let live_cbor = live_step.export_replay(None).unwrap();
            host.open_replay_bytes(
                r#"{"source":"fs01replay","sessionId":"h","replaySessionId":"ext-live","initialSampleIndex":0}"#,
                &live_cbor,
            )
            .unwrap();
            let mut live_ext_series = vec![0.0_f64; live_count * TELEMETRY_SAMPLE_SCALAR_COUNT];
            host.read_replay_series("ext-live", &mut live_ext_series).unwrap();
            host.close_replay("ext-live").unwrap();
            for i in 0..live_drained.len() {
                assert_eq!(
                    live_step_series[i].to_bits(),
                    live_drained[i].to_bits(),
                    "stepHz={step_hz}: word {i} mismatch between live drain and live read_replay_series"
                );
                assert_eq!(
                    live_ext_series[i].to_bits(),
                    live_drained[i].to_bits(),
                    "stepHz={step_hz}: word {i} mismatch between live drain and exported FS01RPL5"
                );
            }
            // And live stepped samples must match sweep_apply drained samples bit-for-bit
            // (skipping word 3 = segment, since sweep_apply resets into segment 1).
            for s in 0..sample_count {
                let base = s * TELEMETRY_SAMPLE_SCALAR_COUNT;
                for f in 0..TELEMETRY_SAMPLE_SCALAR_COUNT {
                    if f == 3 {
                        continue;
                    }
                    assert_eq!(
                        live_drained[base + f].to_bits(),
                        sweep_drained[base + f].to_bits(),
                        "stepHz={step_hz} sample={s} field={f}: live drain vs sweep_apply drain mismatch"
                    );
                }
            }
        }
    }

    #[test]
    fn error_code_fatal_bits_and_frozen_codes_align_contract() {
        for fatal_code in [
            "E_PROTOCOL_VERSION",
            "E_WASM_INIT",
            "E_BUFFER_DETACHED",
            "E_NUMERICS",
            "E_INTERNAL",
        ] {
            assert!(
                ApiError::msg(fatal_code, "test").is_fatal(),
                "{fatal_code} must be fatal per §8.5"
            );
        }
        for non_fatal_code in [
            "E_BAD_MESSAGE",
            "E_BAD_CONFIG",
            "E_STALE_REVISION",
            "E_BAD_SEQUENCE",
            "E_NOT_READY",
            "E_DISPOSED",
            "E_BUSY",
            "E_UNSUPPORTED",
            "E_SAB_UNAVAILABLE",
            "E_SNAPSHOT_INVALID",
            "E_REPLAY_INCOMPATIBLE",
            "E_SWEEP_INVALID",
            "E_CANCELLED",
            "E_MIGRATION",
            "E_IO",
        ] {
            assert!(
                !ApiError::msg(non_fatal_code, "test").is_fatal(),
                "{non_fatal_code} must be non-fatal per §8.5"
            );
        }

        // Sequence/revision overflows map to frozen E_BAD_SEQUENCE.
        assert_eq!(increment_revision(MAX_SAFE_SEED).unwrap_err().code, "E_BAD_SEQUENCE");
        let mut seq = MAX_SAFE_SEED;
        assert_eq!(advance_frame_seq(&mut seq).unwrap_err().code, "E_BAD_SEQUENCE");

        // Mismatched read_replay_series buffer maps to frozen E_BAD_MESSAGE.
        let mut inst = SimInstance::from_json("{}", 500, 0).unwrap();
        let mut wrong_len = vec![0.0_f64; 10];
        let err = inst.read_replay_series("", &mut wrong_len).unwrap_err();
        assert_eq!(err.code, "E_BAD_MESSAGE");
        assert!(!err.is_fatal());
    }

    #[test]
    fn sweep_apply_records_single_post_trim_t0_sample_aligned_with_pending_ring() {
        let cfg = r#"{
            "condition": {
                "venue": "provingGround",
                "regime": "cruise",
                "speedKph": 160.0,
                "speedHold": true
            }
        }"#;
        let mut inst = SimInstance::from_json(cfg, 500, 11).unwrap();
        let req = request(&inst, "p2-2-single-t0", 0.20);
        let grid = sweep::SweepGrid::new(&req).unwrap();
        let cell = sweep::execute_cell(&req, &grid, 0);
        assert_eq!(cell.status, CellStatus::Ok);
        let total_cells = grid.len();
        let res = SweepResult {
            run_id: req.run_id.clone(),
            status: SweepRunStatus::Completed,
            axes: grid.axes.clone(),
            metrics: req
                .metrics
                .iter()
                .enumerate()
                .map(|(m, &metric)| sweep::SweepMetricSeries {
                    metric,
                    values: vec![cell.metrics[m]; total_cells],
                })
                .collect(),
            cell_status: vec![CellStatus::Ok as u16; total_cells],
            cell_trim: vec![cell.trim; total_cells],
            physics_config_hash: grid.physics_config_hash.clone(),
            experiment_config_hash: grid.experiment_config_hash.clone(),
            sweep_request_hash: grid.sweep_request_hash.clone(),
            duration_s: req.duration_s,
            step_hz: 500,
            seed: 11,
            total_steps: grid.total_steps,
            active_steps: grid.active_steps,
            tail_steps: grid.tail_steps,
            sample_stride: grid.sample_stride,
            completed_count: total_cells,
            error: None,
            base_revisions: req.base_revisions,
            base_input_event_seq: req.base_input_event_seq,
        };
        inst.register_sweep_result(req.clone(), res).unwrap();
        inst.sweep_apply(&apply_request(&inst, &req.run_id, 0)).unwrap();

        assert_eq!(inst.live_sample_count() as usize, grid.sample_count + 1);
        assert_eq!(
            inst.pending_telemetry_sample_count(),
            inst.live_sample_count(),
            "live_sample_count and pending_telemetry_sample_count must align after sweep_apply"
        );
        let recorder = inst.recorder.as_ref().unwrap();
        recorder.validate().expect("recorder timeline valid");
        let first = recorder.ring.get(0).expect("initial post-trim sample");
        assert_eq!(first.segment, 1);
        assert_eq!(first.snapshot.step_count, 0);
        assert_eq!(first.snapshot.input_event_seq, 2);
        assert!(first.snapshot.trim.is_some());
        assert_eq!(first.snapshot.t, 0.0);
        let second = recorder.ring.get(1).expect("first stepped sample");
        assert_eq!(second.snapshot.step_count, grid.sample_stride);
    }

    #[test]
    fn sample_ring_two_segment_slice_drain_handles_wrap_and_partial_drains() {
        const S: usize = TELEMETRY_SAMPLE_SCALAR_COUNT;
        let mut ring = SampleRing::new();
        let total_pushed = REPLAY_CAPACITY + 13;
        for seq in 1..=total_pushed {
            let mut rec = [0.0_f64; S];
            rec[0] = seq as f64;
            rec[S - 1] = (seq as f64) * 0.5;
            ring.push(&rec);
        }
        assert_eq!(ring.len(), REPLAY_CAPACITY);
        assert_eq!(ring.dropped(), 13);

        // Drain first 20 samples: crosses the wrap boundary (head == 13, tail wraps at 6000)
        // Wait: head == 13, so remaining before end is REPLAY_CAPACITY - 13 = 5987.
        // Drain 5980 first so head advances to 5993, leaving 20 samples that span the wrap (7 before + 13 after)!
        let mut collected = Vec::with_capacity(REPLAY_CAPACITY * S);
        let (f1, s1, n1) = ring.peek_drain_slices(REPLAY_CAPACITY - 20);
        assert_eq!(n1, REPLAY_CAPACITY - 20);
        assert_eq!(f1.len(), (REPLAY_CAPACITY - 20) * S);
        assert!(s1.is_empty());
        collected.extend_from_slice(f1);
        ring.consume(n1);
        assert_eq!(ring.len(), 20);

        let (f2, s2, n2) = ring.peek_drain_slices(20);
        assert_eq!(n2, 20);
        assert_eq!(f2.len(), 7 * S, "7 samples before ring end");
        assert_eq!(s2.len(), 13 * S, "13 wrapped samples from ring start");
        collected.extend_from_slice(f2);
        collected.extend_from_slice(s2);
        ring.consume(n2);
        assert_eq!(ring.len(), 0);
        assert_eq!(ring.dropped(), 0);

        for i in 0..REPLAY_CAPACITY {
            let expected_seq = (14 + i) as f64;
            assert_eq!(collected[i * S], expected_seq);
            assert_eq!(collected[i * S + S - 1], expected_seq * 0.5);
        }

        // Also exercise SimInstance::drain_telemetry_slices directly.
        let mut inst = SimInstance::from_json("{}", 500, 0).unwrap();
        inst.step(15).unwrap(); // t=0 + 3 stepped samples = 4 samples
        let mut out = Vec::new();
        let drained = inst.drain_telemetry_slices(2, |a, b| {
            out.extend_from_slice(a);
            out.extend_from_slice(b);
        });
        assert_eq!(drained, 2);
        assert_eq!(out.len(), 2 * S);
        assert_eq!(out[0], 1.0);
        assert_eq!(out[S], 2.0);
        assert_eq!(inst.pending_telemetry_sample_count(), 2);
    }
}
