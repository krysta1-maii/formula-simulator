//! Universal deterministic episode solver, chunked `EpisodeStepper`, and `FS02` binary encoder.
//!
//! Shared by both Web WASM Worker (chunked stepping with `episodeEpoch` preemption) and
//! Tauri native `rayon` multi-preset host (`solve_episode_bundle_parallel`), emitting
//! contiguous `174-f64` 3D render frames + `84-f64` 100 Hz telemetry rows packed into
//! the frozen 8-byte-aligned little-endian `FS02` v1 container format.

extern crate alloc;

use alloc::{boxed::Box, string::String, sync::Arc, vec, vec::Vec};
use core::sync::atomic::{AtomicBool, Ordering};
use fs01_math::{scalar, Scalar};

#[cfg(feature = "rayon")]
use rayon::prelude::*;

use crate::{
    config::{ConditionV3, InputV3, RigConfigV3, SetupV3, SpecV3, TireCompound, Venue, ViewV3},
    curve::ExcitationProgramV1,
    dynamics::{Evaluation, Sim},
    frame_pack::{
        write_frame_pair_words_into, FRAME_PAIR_SCALAR_COUNT,
    },
    replay::{RevisionToken, MAX_SAFE_SEED},
    telemetry::{
        active_brake_state, compute_maneuver_summary_with_brake_states,
        write_telemetry_sample_into, ManeuverSummary, TELEMETRY_SAMPLE_SCALAR_COUNT,
    },
};

#[cfg(feature = "wire")]
use crate::{
    json_lite::{JVal, JsonWriter},
    telemetry::{write_maneuver_summary_json, write_static_features_json},
    wire,
};

/// ASCII `"FS02"` magic identifying a v0.10.0 `EpisodeBundleV1` binary container.
pub const EPISODE_BUNDLE_MAGIC: [u8; 4] = *b"FS02";
/// Frozen `FS02` binary container version.
pub const EPISODE_BUNDLE_VERSION: u32 = 1;
/// Fixed little-endian binary header size in bytes (12 × u32 = 48 B, 8-byte aligned).
pub const EPISODE_BUNDLE_HEADER_BYTES: usize = 48;
/// Required alignment of numeric `f64` payload section in bytes.
pub const EPISODE_BUNDLE_ALIGNMENT_BYTES: usize = 8;
/// Maximum number of vehicle tracks in one `EpisodeBundleV1`.
pub const EPISODE_BUNDLE_MAX_TRACKS: usize = 4;
/// Maximum 100 Hz samples for a 60.00 s episode inclusive of both endpoints (`[0, 60.00]`).
pub const EPISODE_BUNDLE_MAX_SAMPLES: usize = 6_001;
/// Fixed 100 Hz sampling rate.
pub const EPISODE_BUNDLE_SAMPLE_HZ: u32 = 100;
/// Binary header `flags` bit 0: `0` = `steady_trim`, `1` = `dynamic`.
pub const EPISODE_BUNDLE_FLAG_DYNAMIC: u32 = 1;
/// Binary header `flags` bit 1: `0` = `live-experiment`, `1` = `imported-file`.
pub const EPISODE_BUNDLE_FLAG_IMPORTED_FILE: u32 = 2;
/// Default chunk size (100 Hz samples per cooperative yield step).
pub const DEFAULT_EPISODE_CHUNK_SAMPLES: usize = 64;

const MAX_SAFE_INTEGER: u64 = 1_u64 << 53;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EpisodeMode {
    SteadyTrim,
    Dynamic,
}

impl EpisodeMode {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SteadyTrim => "steady_trim",
            Self::Dynamic => "dynamic",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EpisodeSourceKind {
    LiveExperiment,
    ImportedFile,
}

impl EpisodeSourceKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::LiveExperiment => "live-experiment",
            Self::ImportedFile => "imported-file",
        }
    }
}

/// Returns `true` iff `program` defines at least one active (non-`None`) leaf curve
/// across any of the four boundary excitation dimensions (`road`, `grip`, `aero`, `driver`).
/// Matches `hasActiveExcitation` in `packages/protocol/src/excitation-program.ts`.
#[must_use]
pub fn has_active_excitation(program: Option<&ExcitationProgramV1>) -> bool {
    let Some(program) = program else {
        return false;
    };
    if let Some(road) = &program.road {
        if road.corners.iter().any(Option::is_some) {
            return true;
        }
    }
    if let Some(grip) = &program.grip {
        if grip.corners.iter().any(Option::is_some) {
            return true;
        }
    }
    if let Some(aero) = &program.aero {
        if aero.cl_scale.is_some() || aero.cop_delta_pct.is_some() {
            return true;
        }
    }
    if let Some(driver) = &program.driver {
        if driver.steer_deg.is_some()
            || driver.throttle.is_some()
            || driver.brake.is_some()
        {
            return true;
        }
    }
    false
}

/// Exact 7-field subset of `SetupV3` read by State Machine B (`@fs01/renderer`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TrackSetupRenderSnapshot {
    pub fuel_mass: Scalar,
    pub front_weight_pct: Scalar,
    pub cg_height: Scalar,
    pub cg_lateral: Scalar,
    pub arb_front: Scalar,
    pub arb_rear: Scalar,
    pub tire_compound: TireCompound,
}

impl TrackSetupRenderSnapshot {
    #[must_use]
    pub const fn from_setup(setup: &SetupV3) -> Self {
        Self {
            fuel_mass: setup.fuel_mass,
            front_weight_pct: setup.front_weight_pct,
            cg_height: setup.cg_height,
            cg_lateral: setup.cg_lateral,
            arb_front: setup.arb_front,
            arb_rear: setup.arb_rear,
            tire_compound: setup.tire_compound,
        }
    }
}

/// Optional immutable full config snapshot attached for imported-file clone-to-editable flows.
#[derive(Clone, Debug, PartialEq)]
pub struct EpisodeTrackConfigSnapshot {
    pub spec: SpecV3,
    pub setup: SetupV3,
    pub condition: ConditionV3,
    pub input: Option<InputV3>,
}

/// Immutable solved-track geometry and environment snapshot bound to an episode track.
#[derive(Clone, Debug, PartialEq)]
pub struct TrackGeometrySnapshot {
    pub spec: SpecV3,
    pub setup: TrackSetupRenderSnapshot,
    pub slope: Scalar,
    pub bank: Scalar,
    pub venue: Venue,
    pub config_snapshot: Option<EpisodeTrackConfigSnapshot>,
}

impl TrackGeometrySnapshot {
    #[must_use]
    pub fn from_config(
        spec: SpecV3,
        setup: SetupV3,
        condition: ConditionV3,
        input: Option<InputV3>,
        include_config_snapshot: bool,
    ) -> Self {
        Self {
            spec,
            setup: TrackSetupRenderSnapshot::from_setup(&setup),
            slope: condition.slope,
            bank: condition.bank,
            venue: condition.venue,
            config_snapshot: if include_config_snapshot {
                Some(EpisodeTrackConfigSnapshot {
                    spec,
                    setup,
                    condition,
                    input,
                })
            } else {
                None
            },
        }
    }
}

/// Per-track vehicle specification submitted in an `EpisodeSolveRequest`.
#[derive(Clone, Debug, PartialEq)]
pub struct EpisodeTrackSpec {
    pub id: String,
    pub label: String,
    pub spec: SpecV3,
    pub setup: SetupV3,
}

/// Deterministic episode solve request (1..=4 vehicle tracks sharing condition and excitation).
#[derive(Clone, Debug)]
pub struct EpisodeSolveRequest {
    pub episode_epoch: u64,
    pub tracks: Vec<EpisodeTrackSpec>,
    pub condition: ConditionV3,
    pub program: Option<ExcitationProgramV1>,
    pub input: Option<InputV3>,
    pub duration_s: Option<Scalar>,
    pub step_hz: u32,
    pub seed: u64,
    pub chunk_samples: usize,
}

/// Solved output for a single vehicle track inside an `EpisodeBundle`.
#[derive(Clone, Debug)]
pub struct EpisodeTrackResult {
    pub id: String,
    pub label: String,
    pub sample_count: usize,
    pub active_duration_s: Scalar,
    pub total_duration_s: Scalar,
    pub truncated_by_stop: bool,
    pub truncated_distance_m: Option<Scalar>,
    pub diverged_at_sample: Option<usize>,
    pub failure_reason: Option<String>,
    pub geometry_snapshot: TrackGeometrySnapshot,
    /// Pre-serialized `StaticFeatures` JSON object matching `telemetry::write_static_features_json`.
    pub static_features_json: Option<String>,
    pub summary: Option<ManeuverSummary>,
    /// Contiguous `sample_count * 174` render frame scalars (`Core 144 + Extension 30`).
    pub frames_f64: Vec<f64>,
    /// Contiguous `sample_count * 84` 100 Hz telemetry scalars (`TELEMETRY_SAMPLE_V6_LAYOUT`).
    pub telemetry_f64: Vec<f64>,
}

/// Complete solved multi-track `FS02` episode bundle.
#[derive(Clone, Debug)]
pub struct EpisodeBundle {
    pub episode_epoch: u64,
    pub mode: EpisodeMode,
    pub source_kind: EpisodeSourceKind,
    pub step_hz: u32,
    pub sample_hz: u32,
    pub tracks: Vec<EpisodeTrackResult>,
}

impl EpisodeBundle {
    /// Returns `true` if any track experienced numerical divergence truncation.
    #[must_use]
    pub fn any_diverged(&self) -> bool {
        self.tracks.iter().any(|t| t.diverged_at_sample.is_some())
    }
}

/// Incremental progress returned by one `EpisodeStepper::step_samples` call.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EpisodeStepChunk {
    pub start_sample_index: usize,
    pub chunk_sample_count: usize,
    pub solved_sample_count: usize,
    pub total_sample_count: usize,
    pub done: bool,
    pub diverged: bool,
}

/// Multi-track incremental progress returned by one `EpisodeJob::step_chunk` call.
#[derive(Clone, Debug, PartialEq)]
pub struct EpisodeJobStep {
    pub episode_epoch: u64,
    pub track_index: usize,
    pub track_id: String,
    pub start_sample_index: usize,
    pub chunk_sample_count: usize,
    pub solved_sample_count: usize,
    pub total_sample_count: usize,
    pub progress: Scalar,
    pub done: bool,
    pub diverged: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EpisodeError {
    pub code: &'static str,
    pub message: String,
}

impl EpisodeError {
    #[cold]
    #[inline(never)]
    pub fn bad_config(message: impl Into<String>) -> Self {
        Self {
            code: "E_BAD_CONFIG",
            message: message.into(),
        }
    }

    #[cold]
    #[inline(never)]
    pub fn bad_message(message: impl Into<String>) -> Self {
        Self {
            code: "E_BAD_MESSAGE",
            message: message.into(),
        }
    }
}

fn build_effective_input_and_mode(req: &EpisodeSolveRequest) -> (InputV3, EpisodeMode) {
    let mut effective_input = req.input.clone().unwrap_or_default();
    if let Some(prog) = &req.program {
        if has_active_excitation(Some(prog)) {
            effective_input.program = Some(Arc::new(prog.clone()));
        } else {
            effective_input.program = None;
        }
    } else {
        // Authoritative top-level `program: null` clears any stale program carried on `input`.
        effective_input.program = None;
    }

    let is_dynamic = has_active_excitation(effective_input.program.as_deref())
        || effective_input.excitation.is_some();
    let mode = if is_dynamic {
        EpisodeMode::Dynamic
    } else {
        EpisodeMode::SteadyTrim
    };
    (effective_input, mode)
}

fn validate_episode_request(req: &EpisodeSolveRequest) -> Result<(), EpisodeError> {
    if req.episode_epoch > MAX_SAFE_INTEGER {
        return Err(EpisodeError::bad_config(
            "episodeEpoch must be an ECMAScript safe non-negative integer",
        ));
    }
    if req.tracks.is_empty() || req.tracks.len() > EPISODE_BUNDLE_MAX_TRACKS {
        return Err(EpisodeError::bad_config(
            "episodeSolve requires between 1 and 4 tracks",
        ));
    }
    for (idx, track) in req.tracks.iter().enumerate() {
        if track.id.is_empty() {
            return Err(EpisodeError::bad_config(
                "episodeSolve track id must be non-empty",
            ));
        }
        if req.tracks[..idx].iter().any(|prev| prev.id == track.id) {
            return Err(EpisodeError::bad_config(
                "episodeSolve track ids must be unique",
            ));
        }
    }
    if !matches!(req.step_hz, 500 | 1000 | 2000) {
        return Err(EpisodeError::bad_config(
            "stepHz must be 500, 1000, or 2000",
        ));
    }
    if req.seed > MAX_SAFE_SEED {
        return Err(EpisodeError::bad_config(
            "seed must be an integer in [0, 2^53-1]",
        ));
    }
    if req.chunk_samples == 0 || req.chunk_samples > EPISODE_BUNDLE_MAX_SAMPLES {
        return Err(EpisodeError::bad_config(
            "chunkSamples must be within [1, 6001]",
        ));
    }
    if let Some(d) = req.duration_s {
        if !d.is_finite() || !(0.05..=60.0).contains(&d) {
            return Err(EpisodeError::bad_config(
                "durationS must be finite and within [0.05, 60.0]",
            ));
        }
    }
    if let Some(prog) = &req.program {
        if !prog.is_valid() {
            return Err(EpisodeError::bad_config(
                "episodeSolve program failed validation",
            ));
        }
    }
    if let Some(inp) = &req.input {
        if let Some(prog) = &inp.program {
            if !prog.is_valid() {
                return Err(EpisodeError::bad_config(
                    "episodeSolve input.program failed validation",
                ));
            }
        }
    }
    Ok(())
}

#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
fn serialize_static_features_json(sim: &Sim) -> String {
    let mut w = JsonWriter::with_capacity(2048);
    write_static_features_json(&mut w, sim);
    w.finish()
}

/// Chunked deterministic solver state machine for a single vehicle track.
///
/// Advances 100 Hz samples incrementally via `step_samples(chunk_samples)` while
/// simultaneously packing `174-f64` 3D render frames and `84-f64` telemetry rows.
/// Executing `step_samples` in arbitrary chunk sizes is bit-for-bit identical to
/// single-shot batch solving.
pub struct EpisodeStepper {
    id: String,
    label: String,
    mode: EpisodeMode,
    sim: Box<Sim>,
    eval: Box<Evaluation>,
    dt: Scalar,
    substeps_per_sample: usize,
    target_sample_count: usize,
    solved_samples: usize,
    active_duration_s: Scalar,
    truncated_by_stop: bool,
    truncated_distance_m: Option<Scalar>,
    diverged_at_sample: Option<usize>,
    failure_reason: Option<String>,
    done: bool,
    geometry_snapshot: TrackGeometrySnapshot,
    static_features_json: Option<String>,
    frames_f64: Vec<f64>,
    telemetry_f64: Vec<f64>,
    brake_states: Vec<(bool, bool)>,
}

impl EpisodeStepper {
    /// Initializes steady-state trim (`Sim::new`) and installs excitation/input cleanly
    /// at `t = 0` without advancing any dynamic step yet.
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    #[must_use]
    pub fn new(
        track: &EpisodeTrackSpec,
        condition: ConditionV3,
        effective_input: &InputV3,
        mode: EpisodeMode,
        duration_override: Option<Scalar>,
        step_hz: u32,
    ) -> Self {
        let cfg = RigConfigV3 {
            spec: track.spec,
            setup: track.setup,
            condition,
            input: InputV3::default(),
            view: ViewV3::default(),
        };
        let flat = cfg.to_flat_v08();
        // Steady-state trim at t = 0 runs cleanly BEFORE excitation/program installation.
        let mut sim = Box::new(Sim::new(flat));

        #[cfg(feature = "wire")]
        let static_features_json = Some(serialize_static_features_json(&sim));
        #[cfg(not(feature = "wire"))]
        let static_features_json: Option<String> = None;

        sim.apply_input(effective_input.clone());

        let (active_duration_s, target_sample_count, truncated_by_stop, truncated_distance_m) =
            match mode {
                EpisodeMode::SteadyTrim => (0.0, 1_usize, false, None),
                EpisodeMode::Dynamic => {
                    let (raw_active, default_total, truncated, trunc_dist) =
                        if let Some(prog) = &sim.program {
                            let truncated = prog
                                .distance_map
                                .as_ref()
                                .is_some_and(|m| m.truncated_by_stop);
                            let trunc_dist = prog.distance_map.as_ref().and_then(|m| {
                                if m.is_truncated() {
                                    Some(scalar::js_max(0.0, m.total_distance_m))
                                } else {
                                    None
                                }
                            });
                            (
                                scalar::js_max(0.0, prog.start_time + prog.active_duration_s),
                                prog.start_time + prog.total_duration_s(),
                                truncated,
                                trunc_dist,
                            )
                        } else if let Some(exc) = &sim.excitation {
                            (
                                scalar::js_max(0.0, exc.spec.start_time + exc.spec.duration),
                                exc.spec.start_time
                                    + exc.spec.duration
                                    + crate::excitation::tail_duration(exc.spec.kind),
                                false,
                                None,
                            )
                        } else {
                            (0.0, 0.05, false, None)
                        };

                    let clamped_total = scalar::clamp(
                        duration_override.unwrap_or(default_total),
                        0.05,
                        60.0,
                    );
                    let total_intervals = ((clamped_total * 100.0 + 0.5) as usize)
                        .min(EPISODE_BUNDLE_MAX_SAMPLES - 1);
                    let sample_count = total_intervals + 1;
                    (raw_active, sample_count, truncated, trunc_dist)
                }
            };

        let geometry_snapshot =
            TrackGeometrySnapshot::from_config(track.spec, track.setup, condition, None, false);

        Self {
            id: track.id.clone(),
            label: track.label.clone(),
            mode,
            sim,
            eval: Box::new(Evaluation::default()),
            dt: 1.0 / f64::from(step_hz),
            substeps_per_sample: (step_hz / EPISODE_BUNDLE_SAMPLE_HZ) as usize,
            target_sample_count,
            solved_samples: 0,
            active_duration_s,
            truncated_by_stop,
            truncated_distance_m,
            diverged_at_sample: None,
            failure_reason: None,
            done: false,
            geometry_snapshot,
            static_features_json,
            frames_f64: Vec::with_capacity(target_sample_count * FRAME_PAIR_SCALAR_COUNT),
            telemetry_f64: Vec::with_capacity(target_sample_count * TELEMETRY_SAMPLE_SCALAR_COUNT),
            brake_states: Vec::with_capacity(target_sample_count),
        }
    }

    #[must_use]
    pub const fn target_sample_count(&self) -> usize {
        self.target_sample_count
    }

    #[must_use]
    pub const fn solved_samples(&self) -> usize {
        self.solved_samples
    }

    #[must_use]
    pub const fn is_done(&self) -> bool {
        self.done
    }

    #[must_use]
    pub const fn is_diverged(&self) -> bool {
        self.diverged_at_sample.is_some()
    }

    #[must_use]
    pub fn track_id(&self) -> &str {
        &self.id
    }

    #[must_use]
    pub fn frames_slice(&self, start_sample: usize, count: usize) -> &[f64] {
        let start = start_sample * FRAME_PAIR_SCALAR_COUNT;
        let end = (start_sample + count) * FRAME_PAIR_SCALAR_COUNT;
        &self.frames_f64[start..end]
    }

    #[must_use]
    pub fn telemetry_slice(&self, start_sample: usize, count: usize) -> &[f64] {
        let start = start_sample * TELEMETRY_SAMPLE_SCALAR_COUNT;
        let end = (start_sample + count) * TELEMETRY_SAMPLE_SCALAR_COUNT;
        &self.telemetry_f64[start..end]
    }

    #[cfg(test)]
    pub(crate) fn sim_mut(&mut self) -> &mut Sim {
        &mut self.sim
    }

    /// Advances up to `chunk_samples` 100 Hz samples, writing both `174-f64` render frames
    /// and `84-f64` telemetry rows. On `!flags.finite || solver_failed`, immediately
    /// truncates cleanly and preserves valid samples `[0..k]`.
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn step_samples(&mut self, chunk_samples: usize) -> EpisodeStepChunk {
        let start_sample_index = self.solved_samples;
        if self.done || chunk_samples == 0 {
            return EpisodeStepChunk {
                start_sample_index,
                chunk_sample_count: 0,
                solved_sample_count: self.solved_samples,
                total_sample_count: self.target_sample_count,
                done: self.done,
                diverged: self.diverged_at_sample.is_some(),
            };
        }

        let remaining = self.target_sample_count.saturating_sub(self.solved_samples);
        let to_run = chunk_samples.min(remaining);
        let mut frame_buf = [0.0_f64; FRAME_PAIR_SCALAR_COUNT];
        let mut tel_buf = [0.0_f64; TELEMETRY_SAMPLE_SCALAR_COUNT];

        for _ in 0..to_run {
            let sample_idx = self.solved_samples;
            if sample_idx == 0 {
                if !self.sim.flags.finite || self.sim.solver_failed {
                    self.record_divergence(sample_idx);
                    break;
                }
                self.sim.capture_committed_with_dt_into(self.dt, &mut self.eval);
                if !self.sim.flags.finite || self.sim.solver_failed {
                    self.record_divergence(sample_idx);
                    break;
                }
            } else {
                let mut diverged = false;
                for _ in 0..self.substeps_per_sample {
                    self.sim.step_into(self.dt, &mut self.eval);
                    if !self.sim.flags.finite || self.sim.solver_failed {
                        diverged = true;
                        break;
                    }
                }
                if diverged {
                    self.record_divergence(sample_idx);
                    break;
                }
                self.sim.capture_committed_with_dt_into(self.dt, &mut self.eval);
                if !self.sim.flags.finite || self.sim.solver_failed {
                    self.record_divergence(sample_idx);
                    break;
                }
            }

            let frame_seq = (sample_idx + 1) as u64;
            write_frame_pair_words_into(
                &self.sim,
                &self.eval,
                frame_seq,
                RevisionToken::default(),
                false,
                &mut frame_buf,
            );
            write_telemetry_sample_into(&self.sim, &self.eval, frame_seq, 0, &mut tel_buf);
            self.frames_f64.extend_from_slice(&frame_buf);
            self.telemetry_f64.extend_from_slice(&tel_buf);
            self.brake_states
                .push(active_brake_state(&self.sim, &self.eval));
            self.solved_samples += 1;
        }

        if self.solved_samples >= self.target_sample_count {
            self.done = true;
        }

        EpisodeStepChunk {
            start_sample_index,
            chunk_sample_count: self.solved_samples - start_sample_index,
            solved_sample_count: self.solved_samples,
            total_sample_count: self.target_sample_count,
            done: self.done,
            diverged: self.diverged_at_sample.is_some(),
        }
    }

    #[cold]
    #[inline(never)]
    fn record_divergence(&mut self, sample_idx: usize) {
        let reason = if !self.sim.flags.finite {
            "non-finite simulation state"
        } else {
            "suspension kinematics solver failed"
        };
        self.diverged_at_sample = Some(sample_idx);
        self.failure_reason = Some(String::from(reason));
        self.done = true;
    }

    /// Consumes the stepper, computes `ManeuverSummary` over the valid `[0..sample_count]`
    /// prefix, and yields the finalized `EpisodeTrackResult`.
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    #[must_use]
    pub fn finish(mut self) -> EpisodeTrackResult {
        if !self.done {
            let remaining = self.target_sample_count.saturating_sub(self.solved_samples);
            if remaining > 0 {
                let _ = self.step_samples(remaining);
            }
        }
        let sample_count = self.solved_samples;
        let total_duration_s = if self.mode == EpisodeMode::SteadyTrim || sample_count <= 1 {
            0.0
        } else {
            (sample_count - 1) as f64 / f64::from(EPISODE_BUNDLE_SAMPLE_HZ)
        };
        let active_duration_s = if self.mode == EpisodeMode::SteadyTrim {
            0.0
        } else {
            scalar::clamp(self.active_duration_s, 0.0, total_duration_s)
        };
        let summary = if sample_count > 0 {
            compute_maneuver_summary_with_brake_states(
                &self.telemetry_f64,
                if self.mode == EpisodeMode::Dynamic {
                    Some(active_duration_s)
                } else {
                    None
                },
                Some(&self.brake_states),
            )
        } else {
            None
        };

        EpisodeTrackResult {
            id: self.id,
            label: self.label,
            sample_count,
            active_duration_s,
            total_duration_s,
            truncated_by_stop: self.truncated_by_stop,
            truncated_distance_m: self.truncated_distance_m,
            diverged_at_sample: self.diverged_at_sample,
            failure_reason: self.failure_reason,
            geometry_snapshot: self.geometry_snapshot,
            static_features_json: self.static_features_json,
            summary,
            frames_f64: self.frames_f64,
            telemetry_f64: self.telemetry_f64,
        }
    }
}

/// Multi-track chunked episode job coordinating `1..=4` `EpisodeStepper`s sequentially
/// with low peak memory (only one `Box<Sim>` live at a time).
pub struct EpisodeJob {
    episode_epoch: u64,
    mode: EpisodeMode,
    step_hz: u32,
    condition: ConditionV3,
    effective_input: InputV3,
    duration_override: Option<Scalar>,
    track_specs: Vec<EpisodeTrackSpec>,
    current_track_index: usize,
    active_stepper: Option<EpisodeStepper>,
    completed_tracks: Vec<EpisodeTrackResult>,
    any_diverged: bool,
    done: bool,
}

impl EpisodeJob {
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn new(request: EpisodeSolveRequest) -> Result<Self, EpisodeError> {
        validate_episode_request(&request)?;
        let (effective_input, mode) = build_effective_input_and_mode(&request);
        let track_count = request.tracks.len();
        Ok(Self {
            episode_epoch: request.episode_epoch,
            mode,
            step_hz: request.step_hz,
            condition: request.condition,
            effective_input,
            duration_override: request.duration_s,
            track_specs: request.tracks,
            current_track_index: 0,
            active_stepper: None,
            completed_tracks: Vec::with_capacity(track_count),
            any_diverged: false,
            done: false,
        })
    }

    #[must_use]
    pub const fn episode_epoch(&self) -> u64 {
        self.episode_epoch
    }

    #[must_use]
    pub const fn mode(&self) -> EpisodeMode {
        self.mode
    }

    #[must_use]
    pub const fn is_done(&self) -> bool {
        self.done
    }

    #[must_use]
    pub const fn any_diverged(&self) -> bool {
        self.any_diverged
    }

    /// Advances the active track by up to `max_samples` 100 Hz samples, invoking `on_slices`
    /// with the newly solved `(frames, telemetry)` slices before releasing a completed track.
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn step_chunk_with<F>(&mut self, max_samples: usize, mut on_slices: F) -> EpisodeJobStep
    where
        F: FnMut(&[f64], &[f64]),
    {
        let total_tracks = self.track_specs.len();
        if self.done || self.current_track_index >= total_tracks {
            self.done = true;
            let last_idx = total_tracks.saturating_sub(1);
            let (last_id, last_solved) = self
                .completed_tracks
                .last()
                .map_or((String::new(), 0), |t| (t.id.clone(), t.sample_count));
            return EpisodeJobStep {
                episode_epoch: self.episode_epoch,
                track_index: last_idx,
                track_id: last_id,
                start_sample_index: last_solved,
                chunk_sample_count: 0,
                solved_sample_count: last_solved,
                total_sample_count: last_solved.max(1),
                progress: 1.0,
                done: true,
                diverged: self.any_diverged,
            };
        }

        let track_index = self.current_track_index;
        if self.active_stepper.is_none() {
            let spec = &self.track_specs[track_index];
            self.active_stepper = Some(EpisodeStepper::new(
                spec,
                self.condition,
                &self.effective_input,
                self.mode,
                self.duration_override,
                self.step_hz,
            ));
        }

        let stepper = self
            .active_stepper
            .as_mut()
            .expect("active_stepper initialized");
        let track_id = String::from(stepper.track_id());
        let chunk = stepper.step_samples(max_samples);

        if chunk.chunk_sample_count > 0 {
            let frames = stepper.frames_slice(chunk.start_sample_index, chunk.chunk_sample_count);
            let telemetry =
                stepper.telemetry_slice(chunk.start_sample_index, chunk.chunk_sample_count);
            on_slices(frames, telemetry);
        }

        if chunk.diverged {
            self.any_diverged = true;
        }

        let track_done = chunk.done;
        if track_done {
            if let Some(finished_stepper) = self.active_stepper.take() {
                self.completed_tracks.push(finished_stepper.finish());
            }
            self.current_track_index += 1;
            if self.current_track_index >= total_tracks {
                self.done = true;
            }
        }

        let progress = if self.done {
            1.0
        } else {
            let completed = self.completed_tracks.len() as f64;
            let partial = if track_done || chunk.total_sample_count == 0 {
                0.0
            } else {
                chunk.solved_sample_count as f64 / chunk.total_sample_count as f64
            };
            scalar::clamp((completed + partial) / total_tracks as f64, 0.0, 1.0)
        };

        EpisodeJobStep {
            episode_epoch: self.episode_epoch,
            track_index,
            track_id,
            start_sample_index: chunk.start_sample_index,
            chunk_sample_count: chunk.chunk_sample_count,
            solved_sample_count: chunk.solved_sample_count,
            total_sample_count: chunk.total_sample_count,
            progress,
            done: self.done,
            diverged: chunk.diverged,
        }
    }

    /// Advances the active track by up to `max_samples` 100 Hz samples.
    /// When `out_frames` and/or `out_telemetry` are supplied, copies the newly solved
    /// chunk words directly into the caller's slices.
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn step_chunk(
        &mut self,
        max_samples: usize,
        mut out_frames: Option<&mut [f64]>,
        mut out_telemetry: Option<&mut [f64]>,
    ) -> EpisodeJobStep {
        let frames_cap = out_frames
            .as_ref()
            .map_or(usize::MAX, |buf| buf.len() / FRAME_PAIR_SCALAR_COUNT);
        let tel_cap = out_telemetry
            .as_ref()
            .map_or(usize::MAX, |buf| buf.len() / TELEMETRY_SAMPLE_SCALAR_COUNT);
        let effective_max = max_samples.min(frames_cap).min(tel_cap);
        self.step_chunk_with(effective_max, |frames, telemetry| {
            if let Some(dst_frames) = out_frames.as_deref_mut() {
                dst_frames[..frames.len()].copy_from_slice(frames);
            }
            if let Some(dst_tel) = out_telemetry.as_deref_mut() {
                dst_tel[..telemetry.len()].copy_from_slice(telemetry);
            }
        })
    }

    /// Completes any remaining work and returns the finalized `EpisodeBundle`.
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    #[must_use]
    pub fn finish(mut self) -> EpisodeBundle {
        while !self.done {
            let _ = self.step_chunk(EPISODE_BUNDLE_MAX_SAMPLES, None, None);
        }
        EpisodeBundle {
            episode_epoch: self.episode_epoch,
            mode: self.mode,
            source_kind: EpisodeSourceKind::LiveExperiment,
            step_hz: self.step_hz,
            sample_hz: EPISODE_BUNDLE_SAMPLE_HZ,
            tracks: self.completed_tracks,
        }
    }
}

fn solve_single_track(
    track: &EpisodeTrackSpec,
    condition: ConditionV3,
    effective_input: &InputV3,
    mode: EpisodeMode,
    duration_override: Option<Scalar>,
    step_hz: u32,
) -> EpisodeTrackResult {
    let mut stepper = EpisodeStepper::new(
        track,
        condition,
        effective_input,
        mode,
        duration_override,
        step_hz,
    );
    let _ = stepper.step_samples(EPISODE_BUNDLE_MAX_SAMPLES);
    stepper.finish()
}

fn solve_single_track_cancellable(
    track: &EpisodeTrackSpec,
    request: &EpisodeSolveRequest,
    effective_input: &InputV3,
    mode: EpisodeMode,
    cancel: Option<&AtomicBool>,
    mut on_chunk: impl FnMut(usize),
) -> Option<EpisodeTrackResult> {
    if cancel.is_some_and(|flag| flag.load(Ordering::Acquire)) {
        return None;
    }
    let mut stepper = EpisodeStepper::new(
        track,
        request.condition,
        effective_input,
        mode,
        request.duration_s,
        request.step_hz,
    );
    let chunk_size = if request.chunk_samples > 0 {
        request.chunk_samples
    } else {
        DEFAULT_EPISODE_CHUNK_SAMPLES
    };
    while !stepper.is_done() {
        if cancel.is_some_and(|flag| flag.load(Ordering::Acquire)) {
            return None;
        }
        let stepped = stepper.step_samples(chunk_size);
        on_chunk(stepped.chunk_sample_count);
    }
    if cancel.is_some_and(|flag| flag.load(Ordering::Acquire)) {
        return None;
    }
    Some(stepper.finish())
}

/// Sequential batch episode solver (1..=4 tracks, available on both `wasm32` and native).
pub fn solve_episode_bundle(request: &EpisodeSolveRequest) -> Result<EpisodeBundle, EpisodeError> {
    validate_episode_request(request)?;
    let (effective_input, mode) = build_effective_input_and_mode(request);
    let tracks = request
        .tracks
        .iter()
        .map(|track| {
            solve_single_track(
                track,
                request.condition,
                &effective_input,
                mode,
                request.duration_s,
                request.step_hz,
            )
        })
        .collect();
    Ok(EpisodeBundle {
        episode_epoch: request.episode_epoch,
        mode,
        source_kind: EpisodeSourceKind::LiveExperiment,
        step_hz: request.step_hz,
        sample_hz: EPISODE_BUNDLE_SAMPLE_HZ,
        tracks,
    })
}

/// Cooperative cancellation-aware sequential batch episode solver.
/// Polls `cancel` before and between every chunk iteration (`request.chunk_samples` or
/// `DEFAULT_EPISODE_CHUNK_SAMPLES`), returning `Ok(None)` immediately on cancellation.
pub fn solve_episode_bundle_cancellable(
    request: &EpisodeSolveRequest,
    cancel: &AtomicBool,
) -> Result<Option<EpisodeBundle>, EpisodeError> {
    validate_episode_request(request)?;
    if cancel.load(Ordering::Acquire) {
        return Ok(None);
    }
    let (effective_input, mode) = build_effective_input_and_mode(request);
    let mut tracks = Vec::with_capacity(request.tracks.len());
    for track in &request.tracks {
        let Some(done) =
            solve_single_track_cancellable(track, request, &effective_input, mode, Some(cancel), |_| {})
        else {
            return Ok(None);
        };
        tracks.push(done);
    }
    if cancel.load(Ordering::Acquire) {
        return Ok(None);
    }
    Ok(Some(EpisodeBundle {
        episode_epoch: request.episode_epoch,
        mode,
        source_kind: EpisodeSourceKind::LiveExperiment,
        step_hz: request.step_hz,
        sample_hz: EPISODE_BUNDLE_SAMPLE_HZ,
        tracks,
    }))
}

/// Multi-core `rayon` parallel episode solver (1..=4 tracks, Tauri desktop native host).
#[cfg(feature = "rayon")]
pub fn solve_episode_bundle_parallel(
    request: &EpisodeSolveRequest,
) -> Result<EpisodeBundle, EpisodeError> {
    validate_episode_request(request)?;
    let (effective_input, mode) = build_effective_input_and_mode(request);
    let tracks: Vec<EpisodeTrackResult> = request
        .tracks
        .par_iter()
        .map(|track| {
            solve_single_track(
                track,
                request.condition,
                &effective_input,
                mode,
                request.duration_s,
                request.step_hz,
            )
        })
        .collect();
    Ok(EpisodeBundle {
        episode_epoch: request.episode_epoch,
        mode,
        source_kind: EpisodeSourceKind::LiveExperiment,
        step_hz: request.step_hz,
        sample_hz: EPISODE_BUNDLE_SAMPLE_HZ,
        tracks,
    })
}

/// Multi-core `rayon` parallel episode solver with cooperative cancellation polled between chunks.
/// Returns `Ok(None)` immediately once `cancel` is triggered without completing remaining chunks.
#[cfg(feature = "rayon")]
pub fn solve_episode_bundle_parallel_cancellable(
    request: &EpisodeSolveRequest,
    cancel: &AtomicBool,
) -> Result<Option<EpisodeBundle>, EpisodeError> {
    solve_episode_bundle_parallel_cancellable_with_hook(request, cancel, |_, _| {})
}

/// Multi-core `rayon` parallel cancellable episode solver with a per-chunk progress callback
/// invoked after each chunk (`on_chunk(track_index, stepped_samples)`).
#[cfg(feature = "rayon")]
pub fn solve_episode_bundle_parallel_cancellable_with_hook<F>(
    request: &EpisodeSolveRequest,
    cancel: &AtomicBool,
    on_chunk: F,
) -> Result<Option<EpisodeBundle>, EpisodeError>
where
    F: Fn(usize, usize) + Sync,
{
    validate_episode_request(request)?;
    if cancel.load(Ordering::Acquire) {
        return Ok(None);
    }
    let (effective_input, mode) = build_effective_input_and_mode(request);
    let maybe_tracks: Option<Vec<EpisodeTrackResult>> = request
        .tracks
        .par_iter()
        .enumerate()
        .map(|(track_index, track)| {
            solve_single_track_cancellable(
                track,
                request,
                &effective_input,
                mode,
                Some(cancel),
                |stepped| on_chunk(track_index, stepped),
            )
        })
        .collect();
    let Some(tracks) = maybe_tracks else {
        return Ok(None);
    };
    if cancel.load(Ordering::Acquire) {
        return Ok(None);
    }
    Ok(Some(EpisodeBundle {
        episode_epoch: request.episode_epoch,
        mode,
        source_kind: EpisodeSourceKind::LiveExperiment,
        step_hz: request.step_hz,
        sample_hz: EPISODE_BUNDLE_SAMPLE_HZ,
        tracks,
    }))
}

/// Parses an `EpisodeSolveRequest` from a `json_lite::JVal` DOM without `serde`.
#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn parse_episode_solve_request_lite(root: &JVal) -> Result<EpisodeSolveRequest, EpisodeError> {
    if root.as_object().is_none() {
        return Err(EpisodeError::bad_config(
            "episodeSolve request must be a JSON object",
        ));
    }

    let episode_epoch = match root.get("episodeEpoch") {
        None | Some(JVal::Null) => 0_u64,
        Some(v) => match v.as_u64() {
            Some(n) if n <= MAX_SAFE_INTEGER => n,
            _ => {
                return Err(EpisodeError::bad_config(
                    "episodeEpoch must be a safe non-negative integer",
                ))
            }
        },
    };

    let Some(tracks_val) = root.get("tracks").and_then(JVal::as_array) else {
        return Err(EpisodeError::bad_config(
            "tracks must be an array of 1..4 track specifications",
        ));
    };
    if tracks_val.is_empty() || tracks_val.len() > EPISODE_BUNDLE_MAX_TRACKS {
        return Err(EpisodeError::bad_config(
            "tracks must contain between 1 and 4 entries",
        ));
    }

    let mut tracks = Vec::with_capacity(tracks_val.len());
    for (idx, item) in tracks_val.iter().enumerate() {
        if item.as_object().is_none() {
            return Err(EpisodeError::bad_config(
                "each track entry must be a JSON object",
            ));
        }
        let id = item
            .get("id")
            .and_then(JVal::as_str)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .ok_or_else(|| EpisodeError::bad_config("track.id must be a non-empty string"))?;
        if tracks.iter().any(|prev: &EpisodeTrackSpec| prev.id == id) {
            return Err(EpisodeError::bad_config(
                "duplicate track id in episodeSolve request",
            ));
        }
        let label = match item.get("label") {
            Some(JVal::Str(s)) => s.clone(),
            None => alloc::format!("Track {}", idx + 1),
            _ => return Err(EpisodeError::bad_config("track.label must be a string")),
        };

        let cfg_val = item.get("config").unwrap_or(item);
        let outcome = wire::load_config_v3_lite(cfg_val)
            .map_err(|e| EpisodeError::bad_config(e.message))?;
        tracks.push(EpisodeTrackSpec {
            id,
            label,
            spec: outcome.config.spec,
            setup: outcome.config.setup,
        });
    }

    let condition = match root.get("condition") {
        None | Some(JVal::Null) => ConditionV3::default(),
        Some(cond_val) => {
            if cond_val.as_object().is_none() {
                return Err(EpisodeError::bad_config(
                    "condition must be a JSON object",
                ));
            }
            let wrapper = vec![(String::from("condition"), cond_val.clone())];
            let patched =
                wire::apply_config_patch_lite(&RigConfigV3::default(), &JVal::Obj(wrapper))
                    .map_err(|e| EpisodeError::bad_config(e.message))?;
            patched.config.condition
        }
    };

    let input = match root.get("input") {
        None | Some(JVal::Null) => None,
        Some(input_val) => {
            if input_val.as_object().is_none() {
                return Err(EpisodeError::bad_config(
                    "input must be a JSON object or null",
                ));
            }
            let outcome = wire::parse_episode_input_lite(input_val)
                .map_err(|e| EpisodeError::bad_config(e.message))?;
            Some(outcome.input)
        }
    };

    let program = match root.get("program") {
        None | Some(JVal::Null) => None,
        Some(prog_val) => {
            if prog_val.as_object().is_none() {
                return Err(EpisodeError::bad_config(
                    "program must be a JSON object or null",
                ));
            }
            let wrapper = vec![(String::from("program"), prog_val.clone())];
            let outcome =
                wire::apply_input_patch_lite(&InputV3::default(), &JVal::Obj(wrapper), 0.0)
                    .map_err(|e| EpisodeError::bad_config(e.message))?;
            outcome.input.program.map(|arc| (*arc).clone())
        }
    };

    let duration_s = match root.get("durationS") {
        None | Some(JVal::Null) => None,
        Some(v) => match v.as_f64() {
            Some(d) if d.is_finite() && (0.05..=60.0).contains(&d) => Some(d),
            _ => {
                return Err(EpisodeError::bad_config(
                    "durationS must be finite and within [0.05, 60.0]",
                ))
            }
        },
    };

    let step_hz = match root.get("stepHz") {
        None | Some(JVal::Null) => 500_u32,
        Some(v) => match v.as_f64() {
            Some(hz) if hz == 500.0 || hz == 1000.0 || hz == 2000.0 => hz as u32,
            _ => {
                return Err(EpisodeError::bad_config(
                    "stepHz must be 500, 1000, or 2000",
                ))
            }
        },
    };

    let seed = match root.get("seed") {
        None | Some(JVal::Null) => 0_u64,
        Some(v) => match v.as_u64() {
            Some(s) if s <= MAX_SAFE_SEED => s,
            _ => {
                return Err(EpisodeError::bad_config(
                    "seed must be an integer in [0, 2^53-1]",
                ))
            }
        },
    };

    let chunk_samples = match root.get("chunkSamples") {
        None | Some(JVal::Null) => DEFAULT_EPISODE_CHUNK_SAMPLES,
        Some(v) => match v.as_u64() {
            Some(c) if (1..=EPISODE_BUNDLE_MAX_SAMPLES as u64).contains(&c) => c as usize,
            _ => {
                return Err(EpisodeError::bad_config(
                    "chunkSamples must be an integer in [1, 6001]",
                ))
            }
        },
    };

    let req = EpisodeSolveRequest {
        episode_epoch,
        tracks,
        condition,
        program,
        input,
        duration_s,
        step_hz,
        seed,
        chunk_samples,
    };
    validate_episode_request(&req)?;
    Ok(req)
}

#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
fn write_geometry_snapshot_json(w: &mut JsonWriter, snap: &TrackGeometrySnapshot) {
    w.begin_obj();
    w.key("spec");
    wire::write_spec_json(w, &snap.spec);
    w.key("setup");
    w.begin_obj();
    w.fields_f64(
        "fuelMass,frontWeightPct,cgHeight,cgLateral,arbFront,arbRear",
        &[
            snap.setup.fuel_mass,
            snap.setup.front_weight_pct,
            snap.setup.cg_height,
            snap.setup.cg_lateral,
            snap.setup.arb_front,
            snap.setup.arb_rear,
        ],
    );
    w.field_str("tireCompound", snap.setup.tire_compound.as_str());
    w.end_obj();
    w.fields_f64("slope,bank", &[snap.slope, snap.bank]);
    w.field_str("venue", snap.venue.as_str());
    if let Some(cfg) = &snap.config_snapshot {
        w.key("configSnapshot");
        w.begin_obj();
        w.key("spec");
        wire::write_spec_json(w, &cfg.spec);
        w.key("setup");
        wire::write_setup_json(w, &cfg.setup);
        w.key("condition");
        wire::write_condition_json(w, &cfg.condition);
        if let Some(inp) = &cfg.input {
            w.key("input");
            wire::write_input_json(w, inp);
        }
        w.end_obj();
    }
    w.end_obj();
}

/// Serializes an `EpisodeJobStep` to compact camelCase JSON for WASM boundary transport.
#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn write_episode_job_step_json(w: &mut JsonWriter, step: &EpisodeJobStep) {
    w.begin_obj();
    w.field_u64("episodeEpoch", step.episode_epoch);
    w.field_usize("trackIndex", step.track_index);
    w.field_str("trackId", &step.track_id);
    w.field_usize("startSampleIndex", step.start_sample_index);
    w.field_usize("chunkSampleCount", step.chunk_sample_count);
    w.field_usize("solvedSampleCount", step.solved_sample_count);
    w.field_usize("totalSampleCount", step.total_sample_count);
    w.field_f64("progress", step.progress);
    w.field_bool("done", step.done);
    w.field_bool("diverged", step.diverged);
    w.end_obj();
}

/// Encodes an `EpisodeBundle` into the canonical 8-byte-aligned little-endian `FS02` v1 container.
///
/// Matches `encodeEpisodeBundle` / `decodeEpisodeBundle` in `packages/protocol/src/episode-bundle.ts`
/// and `docs/plan/contracts.v5-nextgen.md` §16.1 byte-for-byte.
#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
#[must_use]
pub fn encode_episode_bundle_binary(bundle: &EpisodeBundle) -> Vec<u8> {
    let mut w = JsonWriter::with_capacity(4096);
    w.begin_obj();
    w.field_u64("episodeEpoch", bundle.episode_epoch);
    w.field_str("mode", bundle.mode.as_str());
    w.field_str("sourceKind", bundle.source_kind.as_str());
    w.field_u32("stepHz", bundle.step_hz);
    w.field_u32("sampleHz", bundle.sample_hz);
    w.key("tracks");
    w.begin_arr();

    let mut cursor_words: usize = 0;
    let mut total_frame_words: usize = 0;
    let mut total_telemetry_words: usize = 0;

    for track in &bundle.tracks {
        let frame_word_len = track.sample_count * FRAME_PAIR_SCALAR_COUNT;
        let telemetry_word_len = track.sample_count * TELEMETRY_SAMPLE_SCALAR_COUNT;
        debug_assert_eq!(track.frames_f64.len(), frame_word_len);
        debug_assert_eq!(track.telemetry_f64.len(), telemetry_word_len);

        let frame_word_offset = cursor_words;
        cursor_words += frame_word_len;
        let telemetry_word_offset = cursor_words;
        cursor_words += telemetry_word_len;

        total_frame_words += frame_word_len;
        total_telemetry_words += telemetry_word_len;

        w.begin_obj();
        w.field_str("id", &track.id);
        w.field_str("label", &track.label);
        w.field_usize("sampleCount", track.sample_count);
        w.field_usize("frameWordOffset", frame_word_offset);
        w.field_usize("telemetryWordOffset", telemetry_word_offset);
        w.field_f64("activeDurationS", track.active_duration_s);
        w.field_f64("totalDurationS", track.total_duration_s);
        w.field_bool("truncatedByStop", track.truncated_by_stop);
        w.field_opt_f64("truncatedDistanceM", track.truncated_distance_m);
        w.key("divergedAtSample");
        match track.diverged_at_sample {
            Some(k) => w.usize(k),
            None => w.null(),
        }
        w.field_opt_str("failureReason", track.failure_reason.as_deref());
        w.key("geometrySnapshot");
        write_geometry_snapshot_json(&mut w, &track.geometry_snapshot);
        w.key("staticFeatures");
        match track.static_features_json.as_deref() {
            Some(raw) => w.raw_json(raw),
            None => w.null(),
        }
        w.key("summary");
        write_maneuver_summary_json(&mut w, track.summary.as_ref());
        w.end_obj();
    }

    w.end_arr();
    w.end_obj();

    let meta_json = w.finish();
    let meta_bytes = meta_json.as_bytes();
    let header_and_meta = EPISODE_BUNDLE_HEADER_BYTES + meta_bytes.len();
    let payload_byte_offset = (header_and_meta + 7) & !7;
    let total_bytes = payload_byte_offset + (total_frame_words + total_telemetry_words) * 8;

    let mut flags = 0_u32;
    if bundle.mode == EpisodeMode::Dynamic {
        flags |= EPISODE_BUNDLE_FLAG_DYNAMIC;
    }
    if bundle.source_kind == EpisodeSourceKind::ImportedFile {
        flags |= EPISODE_BUNDLE_FLAG_IMPORTED_FILE;
    }

    let mut out = Vec::with_capacity(total_bytes);
    out.extend_from_slice(&EPISODE_BUNDLE_MAGIC);
    out.extend_from_slice(&EPISODE_BUNDLE_VERSION.to_le_bytes());
    out.extend_from_slice(&(bundle.tracks.len() as u32).to_le_bytes());
    out.extend_from_slice(&(FRAME_PAIR_SCALAR_COUNT as u32).to_le_bytes());
    out.extend_from_slice(&(TELEMETRY_SAMPLE_SCALAR_COUNT as u32).to_le_bytes());
    out.extend_from_slice(&bundle.sample_hz.to_le_bytes());
    out.extend_from_slice(&bundle.step_hz.to_le_bytes());
    out.extend_from_slice(&flags.to_le_bytes());
    out.extend_from_slice(&(meta_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(&(payload_byte_offset as u32).to_le_bytes());
    out.extend_from_slice(&(total_frame_words as u32).to_le_bytes());
    out.extend_from_slice(&(total_telemetry_words as u32).to_le_bytes());
    out.extend_from_slice(meta_bytes);
    out.resize(payload_byte_offset, 0);

    for track in &bundle.tracks {
        for &word in &track.frames_f64 {
            out.extend_from_slice(&word.to_le_bytes());
        }
        for &word in &track.telemetry_f64 {
            out.extend_from_slice(&word.to_le_bytes());
        }
    }

    debug_assert_eq!(out.len(), total_bytes);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        config::{Regime, Venue},
        curve::{
            AeroDisturbanceChannelV1, CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1,
            DecoupledGripChannelV1, DriverInputChannelV1, ExcitationDomain, PiecewiseCurveV1,
            RoadHeightChannelV1, WheelDispatchMode,
        },
    };

    fn make_bump_curve(x0: f64, x1: f64, amp: f64) -> PiecewiseCurveV1 {
        PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: x0, y: 0.0 },
                CurveKeyframeV1 { x: x1, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(amp),
                cycles: None,
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        }
    }

    fn make_linear_curve(x0: f64, y0: f64, x1: f64, y1: f64) -> PiecewiseCurveV1 {
        PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: x0, y: y0 },
                CurveKeyframeV1 { x: x1, y: y1 },
            ],
            segments: vec![CurveSegmentV1::new(CurveSegmentKind::Linear)],
            clamp_outside: Some(true),
        }
    }

    fn default_track(id: &str, wheel_rate_f: f64) -> EpisodeTrackSpec {
        let setup = SetupV3 {
            wheel_rate_f,
            ..SetupV3::default()
        };
        EpisodeTrackSpec {
            id: String::from(id),
            label: String::from(id),
            spec: SpecV3::default(),
            setup,
        }
    }

    #[test]
    fn has_active_excitation_matches_protocol_rules() {
        assert!(!has_active_excitation(None));

        let empty = ExcitationProgramV1::empty(ExcitationDomain::TimeT, 2.0);
        assert!(!has_active_excitation(Some(&empty)));

        let empty_wrappers = ExcitationProgramV1 {
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::All),
                corners: [None, None, None, None],
            }),
            grip: Some(DecoupledGripChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::All),
                corners: [None, None, None, None],
            }),
            aero: Some(AeroDisturbanceChannelV1 {
                cl_scale: None,
                cop_delta_pct: None,
            }),
            driver: Some(DriverInputChannelV1 {
                steer_deg: None,
                throttle: None,
                brake: None,
            }),
            ..empty.clone()
        };
        assert!(!has_active_excitation(Some(&empty_wrappers)));

        let mut with_road = empty_wrappers.clone();
        with_road.road.as_mut().unwrap().corners[2] = Some(make_bump_curve(0.2, 0.6, 15.0));
        assert!(has_active_excitation(Some(&with_road)));

        let mut with_grip = empty_wrappers.clone();
        with_grip.grip.as_mut().unwrap().corners[0] = Some(make_linear_curve(0.0, 1.0, 1.0, 0.5));
        assert!(has_active_excitation(Some(&with_grip)));

        let mut with_aero = empty_wrappers.clone();
        with_aero.aero.as_mut().unwrap().cl_scale = Some(make_linear_curve(0.0, 1.0, 1.0, 1.2));
        assert!(has_active_excitation(Some(&with_aero)));

        let mut with_driver = empty_wrappers;
        with_driver.driver.as_mut().unwrap().brake = Some(make_linear_curve(0.0, 0.0, 1.0, 0.8));
        assert!(has_active_excitation(Some(&with_driver)));
    }

    #[test]
    fn steady_trim_fast_path_emits_single_sample_and_valid_fs02() {
        let req = EpisodeSolveRequest {
            episode_epoch: 7,
            tracks: vec![default_track("baseline", 160.0)],
            condition: ConditionV3 {
                venue: Venue::ProvingGround,
                regime: Regime::Cruise,
                speed_kph: 180.0,
                speed_hold: true,
                ..ConditionV3::default()
            },
            program: Some(ExcitationProgramV1::empty(ExcitationDomain::TimeT, 4.0)),
            input: None,
            duration_s: None,
            step_hz: 500,
            seed: 42,
            chunk_samples: 64,
        };

        let bundle = solve_episode_bundle(&req).expect("steady trim solve");
        assert_eq!(bundle.mode, EpisodeMode::SteadyTrim);
        assert_eq!(bundle.source_kind, EpisodeSourceKind::LiveExperiment);
        assert_eq!(bundle.tracks.len(), 1);
        let tr = &bundle.tracks[0];
        assert_eq!(tr.sample_count, 1);
        assert_eq!(tr.active_duration_s, 0.0);
        assert_eq!(tr.total_duration_s, 0.0);
        assert!(!tr.truncated_by_stop);
        assert_eq!(tr.truncated_distance_m, None);
        assert_eq!(tr.diverged_at_sample, None);
        assert_eq!(tr.failure_reason, None);
        assert_eq!(tr.frames_f64.len(), FRAME_PAIR_SCALAR_COUNT);
        assert_eq!(tr.telemetry_f64.len(), TELEMETRY_SAMPLE_SCALAR_COUNT);
        assert_eq!(tr.frames_f64[0], 1.0); // frame_seq >= 1
        assert_eq!(tr.frames_f64[1], 0.0); // sim_time == 0
        assert!(tr.summary.is_some());
        assert_eq!(tr.summary.as_ref().unwrap().samples, 1);

        #[cfg(feature = "wire")]
        {
            assert!(tr.static_features_json.is_some());
            let bytes = encode_episode_bundle_binary(&bundle);
            assert_eq!(&bytes[0..4], b"FS02");
            assert_eq!(u32::from_le_bytes(bytes[4..8].try_into().unwrap()), 1);
            assert_eq!(u32::from_le_bytes(bytes[8..12].try_into().unwrap()), 1);
            assert_eq!(u32::from_le_bytes(bytes[12..16].try_into().unwrap()), 174);
            assert_eq!(u32::from_le_bytes(bytes[16..20].try_into().unwrap()), 84);
            assert_eq!(u32::from_le_bytes(bytes[20..24].try_into().unwrap()), 100);
            assert_eq!(u32::from_le_bytes(bytes[24..28].try_into().unwrap()), 500);
            assert_eq!(u32::from_le_bytes(bytes[28..32].try_into().unwrap()), 0);
            let meta_len = u32::from_le_bytes(bytes[32..36].try_into().unwrap()) as usize;
            let payload_off = u32::from_le_bytes(bytes[36..40].try_into().unwrap()) as usize;
            let total_f = u32::from_le_bytes(bytes[40..44].try_into().unwrap()) as usize;
            let total_t = u32::from_le_bytes(bytes[44..48].try_into().unwrap()) as usize;
            assert_eq!(payload_off % 8, 0);
            assert_eq!(payload_off, (48 + meta_len + 7) & !7);
            assert!(bytes[48 + meta_len..payload_off].iter().all(|&b| b == 0));
            assert_eq!(total_f, 174);
            assert_eq!(total_t, 84);
            assert_eq!(bytes.len(), payload_off + (174 + 84) * 8);
        }
    }

    #[test]
    fn chunked_stepper_equals_batch_and_parallel_bit_for_bit() {
        let mut prog = ExcitationProgramV1::empty(ExcitationDomain::TimeT, 0.8);
        prog.tail_duration_s = 0.2;
        prog.road = Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Left),
            corners: [
                Some(make_bump_curve(0.1, 0.4, 24.0)),
                None,
                Some(make_bump_curve(0.15, 0.45, 24.0)),
                None,
            ],
        });

        let req = EpisodeSolveRequest {
            episode_epoch: 12,
            tracks: vec![
                default_track("soft", 105.0),
                default_track("stiff", 220.0),
            ],
            condition: ConditionV3 {
                venue: Venue::ProvingGround,
                regime: Regime::Cruise,
                speed_kph: 140.0,
                speed_hold: true,
                ..ConditionV3::default()
            },
            program: Some(prog),
            input: None,
            duration_s: None,
            step_hz: 500,
            seed: 9,
            chunk_samples: 23,
        };

        let batch = solve_episode_bundle(&req).expect("batch solve");
        assert_eq!(batch.mode, EpisodeMode::Dynamic);
        assert_eq!(batch.tracks.len(), 2);
        assert_eq!(batch.tracks[0].sample_count, 101);
        assert!((batch.tracks[0].active_duration_s - 0.8).abs() < 1e-12);
        assert!((batch.tracks[0].total_duration_s - 1.0).abs() < 1e-12);

        let mut job = EpisodeJob::new(req.clone()).expect("chunked job");
        let mut collected_frames = [Vec::<f64>::new(), Vec::<f64>::new()];
        let mut collected_tel = [Vec::<f64>::new(), Vec::<f64>::new()];
        let mut frame_scratch = vec![0.0_f64; 23 * FRAME_PAIR_SCALAR_COUNT];
        let mut tel_scratch = vec![0.0_f64; 23 * TELEMETRY_SAMPLE_SCALAR_COUNT];
        let mut prev_progress = 0.0_f64;
        let mut step_calls = 0_usize;
        while !job.is_done() {
            let st = job.step_chunk(23, Some(&mut frame_scratch), Some(&mut tel_scratch));
            step_calls += 1;
            assert!(st.progress >= prev_progress);
            assert!(st.progress <= 1.0);
            prev_progress = st.progress;
            let f_words = st.chunk_sample_count * FRAME_PAIR_SCALAR_COUNT;
            let t_words = st.chunk_sample_count * TELEMETRY_SAMPLE_SCALAR_COUNT;
            collected_frames[st.track_index].extend_from_slice(&frame_scratch[..f_words]);
            collected_tel[st.track_index].extend_from_slice(&tel_scratch[..t_words]);
        }
        assert!(step_calls >= 8);
        assert_eq!(prev_progress, 1.0);

        let chunked = job.finish();
        for i in 0..2 {
            assert_eq!(chunked.tracks[i].sample_count, batch.tracks[i].sample_count);
            assert_eq!(chunked.tracks[i].frames_f64.len(), batch.tracks[i].frames_f64.len());
            assert_eq!(collected_frames[i].len(), batch.tracks[i].frames_f64.len());
            assert_eq!(collected_tel[i].len(), batch.tracks[i].telemetry_f64.len());
            for (a, b) in chunked.tracks[i]
                .frames_f64
                .iter()
                .zip(batch.tracks[i].frames_f64.iter())
            {
                assert_eq!(a.to_bits(), b.to_bits());
            }
            for (a, b) in collected_frames[i]
                .iter()
                .zip(batch.tracks[i].frames_f64.iter())
            {
                assert_eq!(a.to_bits(), b.to_bits());
            }
            for (a, b) in chunked.tracks[i]
                .telemetry_f64
                .iter()
                .zip(batch.tracks[i].telemetry_f64.iter())
            {
                assert_eq!(a.to_bits(), b.to_bits());
            }
            for (a, b) in collected_tel[i]
                .iter()
                .zip(batch.tracks[i].telemetry_f64.iter())
            {
                assert_eq!(a.to_bits(), b.to_bits());
            }
        }

        #[cfg(feature = "rayon")]
        {
            let parallel = solve_episode_bundle_parallel(&req).expect("parallel solve");
            for i in 0..2 {
                assert_eq!(parallel.tracks[i].sample_count, batch.tracks[i].sample_count);
                for (a, b) in parallel.tracks[i]
                    .frames_f64
                    .iter()
                    .zip(batch.tracks[i].frames_f64.iter())
                {
                    assert_eq!(a.to_bits(), b.to_bits());
                }
                for (a, b) in parallel.tracks[i]
                    .telemetry_f64
                    .iter()
                    .zip(batch.tracks[i].telemetry_f64.iter())
                {
                    assert_eq!(a.to_bits(), b.to_bits());
                }
            }
        }
    }

    #[test]
    fn divergence_truncates_safely_and_preserves_valid_prefix() {
        let mut prog = ExcitationProgramV1::empty(ExcitationDomain::TimeT, 1.5);
        prog.tail_duration_s = 0.5;
        prog.road = Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::All),
            corners: [
                Some(make_bump_curve(0.2, 0.6, 20.0)),
                Some(make_bump_curve(0.2, 0.6, 20.0)),
                Some(make_bump_curve(0.2, 0.6, 20.0)),
                Some(make_bump_curve(0.2, 0.6, 20.0)),
            ],
        });
        let track = default_track("div-test", 160.0);
        let cond = ConditionV3::default();
        let inp = InputV3 {
            program: Some(Arc::new(prog)),
            ..InputV3::default()
        };
        let mut stepper = EpisodeStepper::new(
            &track,
            cond,
            &inp,
            EpisodeMode::Dynamic,
            None,
            500,
        );
        let c1 = stepper.step_samples(35);
        assert_eq!(c1.solved_sample_count, 35);
        assert!(!c1.done);
        assert!(!c1.diverged);

        // Inject non-finite vertical position right before sample 35 so step_into trips !flags.finite.
        stepper.sim_mut().state.position.y = f64::NAN;
        let c2 = stepper.step_samples(50);
        assert!(c2.done);
        assert!(c2.diverged);
        assert_eq!(c2.chunk_sample_count, 0);
        assert_eq!(c2.solved_sample_count, 35);

        let result = stepper.finish();
        assert_eq!(result.sample_count, 35);
        assert_eq!(result.diverged_at_sample, Some(35));
        assert!(result.failure_reason.is_some());
        assert_eq!(result.frames_f64.len(), 35 * FRAME_PAIR_SCALAR_COUNT);
        assert_eq!(result.telemetry_f64.len(), 35 * TELEMETRY_SAMPLE_SCALAR_COUNT);
        assert!((result.total_duration_s - 0.34).abs() < 1e-12);
        assert!(result.summary.is_some());
        assert_eq!(result.summary.as_ref().unwrap().samples, 35);
        // Every preserved sample has finite sim_time and frame_seq.
        for k in 0..35 {
            assert_eq!(result.frames_f64[k * FRAME_PAIR_SCALAR_COUNT], (k + 1) as f64);
            assert!(result.frames_f64[k * FRAME_PAIR_SCALAR_COUNT + 1].is_finite());
        }

        // Also verify solver_failed truncation preserves [0..k].
        let mut stepper2 = EpisodeStepper::new(
            &track,
            cond,
            &inp,
            EpisodeMode::Dynamic,
            None,
            500,
        );
        let s1 = stepper2.step_samples(12);
        assert_eq!(s1.solved_sample_count, 12);
        stepper2.sim_mut().solver_failed = true;
        let s2 = stepper2.step_samples(20);
        assert!(s2.done && s2.diverged);
        let res2 = stepper2.finish();
        assert_eq!(res2.sample_count, 12);
        assert_eq!(res2.diverged_at_sample, Some(12));
        assert_eq!(
            res2.failure_reason.as_deref(),
            Some("suspension kinematics solver failed")
        );
        assert_eq!(res2.summary.as_ref().unwrap().samples, 12);
    }

    #[test]
    fn distance_domain_braking_records_truncated_by_stop_and_distance() {
        let mut prog = ExcitationProgramV1::empty(ExcitationDomain::DistanceX, 500.0);
        prog.tail_duration_s = 0.2;
        prog.driver = Some(DriverInputChannelV1 {
            steer_deg: None,
            throttle: None,
            brake: Some(make_linear_curve(0.0, 0.9, 500.0, 0.9)),
        });

        let req = EpisodeSolveRequest {
            episode_epoch: 3,
            tracks: vec![default_track("braking", 160.0)],
            condition: ConditionV3 {
                venue: Venue::ProvingGround,
                regime: Regime::Cruise,
                speed_kph: 100.0,
                speed_hold: false,
                ..ConditionV3::default()
            },
            program: Some(prog),
            input: None,
            duration_s: None,
            step_hz: 500,
            seed: 0,
            chunk_samples: 64,
        };

        let bundle = solve_episode_bundle(&req).expect("braking solve");
        let tr = &bundle.tracks[0];
        assert!(tr.truncated_by_stop, "heavy brake from 100kph over 500m must stop early");
        let dist = tr.truncated_distance_m.expect("truncatedDistanceM populated");
        assert!(dist > 1.0 && dist < 500.0, "realistic stopping distance: {dist}");
        assert!(tr.total_duration_s < 10.0);
        assert!(tr.active_duration_s <= tr.total_duration_s + 1e-12);
    }

    #[test]
    fn sim01_static_regime_with_residual_speed_handles_no_throttle_and_throttle_launch() {
        // Exact SIM-01 regression: 108 km/h switched to Static with stale speed_kph=108 & speed_hold=true.
        // 4/6/8 m kerb (0 -> 10 mm -> 0) on all 4 wheels.
        let kerb = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 4.0, y: 0.0 },
                CurveKeyframeV1 { x: 6.0, y: 10.0 },
                CurveKeyframeV1 { x: 8.0, y: 0.0 },
            ],
            segments: vec![
                CurveSegmentV1::new(CurveSegmentKind::Linear),
                CurveSegmentV1::new(CurveSegmentKind::Linear),
            ],
            clamp_outside: Some(false),
        };
        let mut no_throttle_prog = ExcitationProgramV1::empty(ExcitationDomain::DistanceX, 20.0);
        no_throttle_prog.tail_duration_s = 0.4;
        no_throttle_prog.road = Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::All),
            corners: [
                Some(kerb.clone()),
                Some(kerb.clone()),
                Some(kerb.clone()),
                Some(kerb),
            ],
        });

        let stale_static = ConditionV3 {
            venue: Venue::Rig,
            regime: Regime::Static,
            speed_kph: 108.0,
            speed_hold: true,
            ..ConditionV3::default()
        };

        let req_static = EpisodeSolveRequest {
            episode_epoch: 101,
            tracks: vec![default_track("static-no-throttle", 140.0)],
            condition: stale_static,
            program: Some(no_throttle_prog),
            input: None,
            duration_s: None,
            step_hz: 500,
            seed: 0,
            chunk_samples: 64,
        };
        let bundle_static = solve_episode_bundle(&req_static).expect("static no-throttle solve");
        let tr = &bundle_static.tracks[0];
        assert!(tr.truncated_by_stop);
        assert_eq!(tr.truncated_distance_m, Some(0.0));
        let x0 = tr.telemetry_f64[10];
        for k in 0..tr.sample_count {
            let base = k * TELEMETRY_SAMPLE_SCALAR_COUNT;
            let pos_x = tr.telemetry_f64[base + 10];
            let spd = tr.telemetry_f64[base + 44];
            assert!(
                (pos_x - x0).abs() < 1e-3,
                "stationary car moved at sample {k}: dx={}",
                pos_x - x0
            );
            assert!(spd < 0.1, "stationary car gained speed at sample {k}: spd={spd}");
            for c in 0..4 {
                let road_mm = tr.telemetry_f64[base + 16 + c];
                assert!(
                    road_mm.abs() < 1e-6,
                    "stationary car must not hit 4..8m kerb at sample {k} corner {c}: road_mm={road_mm}"
                );
            }
        }

        // Now launch from Static (still with stale speed_kph=108 & speed_hold=true) using throttle = 0.6.
        let launch_kerb = make_bump_curve(8.0, 12.0, 12.0);
        let mut launch_prog = ExcitationProgramV1::empty(ExcitationDomain::DistanceX, 20.0);
        launch_prog.tail_duration_s = 0.2;
        launch_prog.road = Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::All),
            corners: [
                Some(launch_kerb.clone()),
                Some(launch_kerb.clone()),
                Some(launch_kerb.clone()),
                Some(launch_kerb),
            ],
        });
        launch_prog.driver = Some(DriverInputChannelV1 {
            steer_deg: None,
            throttle: Some(make_linear_curve(0.0, 0.6, 20.0, 0.6)),
            brake: None,
        });
        let req_launch = EpisodeSolveRequest {
            episode_epoch: 102,
            tracks: vec![default_track("static-throttle-launch", 140.0)],
            condition: stale_static,
            program: Some(launch_prog),
            input: None,
            duration_s: None,
            step_hz: 500,
            seed: 0,
            chunk_samples: 64,
        };
        let bundle_launch = solve_episode_bundle(&req_launch).expect("static throttle launch solve");
        let tr_l = &bundle_launch.tracks[0];
        assert!(!tr_l.truncated_by_stop);
        // Must start from rest (v0 == 0 km/h), not stale 108 km/h.
        assert!(tr_l.telemetry_f64[44] < 0.1, "initial speed must be 0 km/h");
        let mut front_peak_t = None;
        let mut front_peak_mm = 0.0_f64;
        let mut rear_peak_t = None;
        let mut rear_peak_mm = 0.0_f64;
        for k in 0..tr_l.sample_count {
            let base = k * TELEMETRY_SAMPLE_SCALAR_COUNT;
            let t_s = tr_l.telemetry_f64[base + 1];
            let fl_mm = tr_l.telemetry_f64[base + 16];
            let rl_mm = tr_l.telemetry_f64[base + 18];
            if fl_mm > front_peak_mm {
                front_peak_mm = fl_mm;
                front_peak_t = Some(t_s);
            }
            if rl_mm > rear_peak_mm {
                rear_peak_mm = rl_mm;
                rear_peak_t = Some(t_s);
            }
        }
        assert!(front_peak_mm > 10.0, "front axle must traverse kerb: {front_peak_mm}");
        assert!(rear_peak_mm > 10.0, "rear axle must traverse kerb: {rear_peak_mm}");
        let tf = front_peak_t.unwrap();
        let tr_time = rear_peak_t.unwrap();
        assert!(
            tf > 1.0,
            "launching from rest to 10 m peak must take > 1.0 s (not 0.33 s at 30 m/s), got {tf}s"
        );
        assert!(
            tr_time > tf + 0.10,
            "rear axle must hit kerb after front axle by wheelbase delay: tf={tf} tr={tr_time}"
        );
    }

    #[test]
    fn sim04_braking_distance_excludes_post_release_coasting_and_handles_rebraking() {
        // Exact SIM-04 scenario: 180 km/h cruise, brake ramps 0 -> 0.60 at 0.06 s, holds to 0.35 s,
        // releases linearly to 0.0 at 0.50 s. Comparing tail = 0.0 s vs tail = 1.0 s must give identical brake_dist_m.
        let brake_curve = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.0, y: 0.0 },
                CurveKeyframeV1 { x: 0.06, y: 0.60 },
                CurveKeyframeV1 { x: 0.35, y: 0.60 },
                CurveKeyframeV1 { x: 0.50, y: 0.0 },
            ],
            segments: vec![
                CurveSegmentV1::new(CurveSegmentKind::Linear),
                CurveSegmentV1::new(CurveSegmentKind::Linear),
                CurveSegmentV1::new(CurveSegmentKind::Linear),
            ],
            clamp_outside: Some(false),
        };
        let cond = ConditionV3 {
            venue: Venue::ProvingGround,
            regime: Regime::Cruise,
            speed_kph: 180.0,
            speed_hold: false,
            ..ConditionV3::default()
        };

        let solve_with_tail = |tail_s: f64| {
            let mut prog = ExcitationProgramV1::empty(ExcitationDomain::TimeT, 0.50);
            prog.tail_duration_s = tail_s;
            prog.driver = Some(DriverInputChannelV1 {
                steer_deg: None,
                throttle: None,
                brake: Some(brake_curve.clone()),
            });
            let req = EpisodeSolveRequest {
                episode_epoch: 200,
                tracks: vec![default_track("brake-release", 140.0)],
                condition: cond,
                program: Some(prog),
                input: None,
                duration_s: None,
                step_hz: 500,
                seed: 0,
                chunk_samples: 64,
            };
            solve_episode_bundle(&req).expect("brake solve")
        };

        let b0 = solve_with_tail(0.0);
        let b1 = solve_with_tail(1.0);
        let d0 = b0.tracks[0].summary.as_ref().unwrap().brake_dist_m;
        let d1 = b1.tracks[0].summary.as_ref().unwrap().brake_dist_m;
        let release_x = b0.tracks[0].telemetry_f64[(b0.tracks[0].sample_count - 1) * TELEMETRY_SAMPLE_SCALAR_COUNT + 10];
        let final_x_tail1 = b1.tracks[0].telemetry_f64[(b1.tracks[0].sample_count - 1) * TELEMETRY_SAMPLE_SCALAR_COUNT + 10];
        assert!(final_x_tail1 > release_x + 30.0, "1s coasting tail must travel > 30m further");
        assert!(
            d0 > 18.0 && d0 < 25.0,
            "realistic braking distance during 0..0.50s window, got {d0}m"
        );
        assert!(
            (d1 - d0).abs() < 1e-6,
            "post-release coasting tail must not change brake_dist_m: tail0={d0}m tail1={d1}m"
        );

        // Two braking pulses separated by a 0.50 s free-coasting gap: both braking windows counted, gap excluded.
        let double_brake_curve = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.0, y: 0.0 },
                CurveKeyframeV1 { x: 0.06, y: 0.60 },
                CurveKeyframeV1 { x: 0.35, y: 0.60 },
                CurveKeyframeV1 { x: 0.50, y: 0.0 },
                CurveKeyframeV1 { x: 1.00, y: 0.0 },
                CurveKeyframeV1 { x: 1.06, y: 0.50 },
                CurveKeyframeV1 { x: 1.25, y: 0.50 },
                CurveKeyframeV1 { x: 1.35, y: 0.0 },
            ],
            segments: vec![
                CurveSegmentV1::new(CurveSegmentKind::Linear),
                CurveSegmentV1::new(CurveSegmentKind::Linear),
                CurveSegmentV1::new(CurveSegmentKind::Linear),
                CurveSegmentV1::new(CurveSegmentKind::Linear),
                CurveSegmentV1::new(CurveSegmentKind::Linear),
                CurveSegmentV1::new(CurveSegmentKind::Linear),
                CurveSegmentV1::new(CurveSegmentKind::Linear),
            ],
            clamp_outside: Some(false),
        };
        let mut prog2 = ExcitationProgramV1::empty(ExcitationDomain::TimeT, 1.35);
        prog2.tail_duration_s = 0.50;
        prog2.driver = Some(DriverInputChannelV1 {
            steer_deg: None,
            throttle: None,
            brake: Some(double_brake_curve),
        });
        let b2 = solve_episode_bundle(&EpisodeSolveRequest {
            episode_epoch: 201,
            tracks: vec![default_track("double-brake", 140.0)],
            condition: cond,
            program: Some(prog2),
            input: None,
            duration_s: None,
            step_hz: 500,
            seed: 0,
            chunk_samples: 64,
        })
        .expect("double brake solve");
        let d2 = b2.tracks[0].summary.as_ref().unwrap().brake_dist_m;
        let total_x2 = b2.tracks[0].telemetry_f64[(b2.tracks[0].sample_count - 1) * TELEMETRY_SAMPLE_SCALAR_COUNT + 10];
        assert!(
            d2 > d0 + 8.0 && d2 < total_x2 - 25.0,
            "second braking event must accumulate while coasting gaps stay excluded: d0={d0} d2={d2} total_x2={total_x2}"
        );

        // Pure 300 km/h high-aero lift-and-coast (throttle = 0, brake = 0, aero drag > 0.35 g)
        // must report brake_dist_m == 0.0 in BOTH EpisodeStepper and pure-telemetry compute_maneuver_summary.
        let mut coast_prog = ExcitationProgramV1::empty(ExcitationDomain::TimeT, 0.8);
        coast_prog.tail_duration_s = 0.2;
        coast_prog.driver = Some(DriverInputChannelV1 {
            steer_deg: None,
            throttle: Some(make_linear_curve(0.0, 0.0, 0.8, 0.0)),
            brake: None,
        });
        let b_coast = solve_episode_bundle(&EpisodeSolveRequest {
            episode_epoch: 202,
            tracks: vec![default_track("high-aero-coast", 140.0)],
            condition: ConditionV3 {
                venue: Venue::ProvingGround,
                regime: Regime::Cruise,
                speed_kph: 300.0,
                speed_hold: false,
                ..ConditionV3::default()
            },
            program: Some(coast_prog),
            input: None,
            duration_s: None,
            step_hz: 500,
            seed: 0,
            chunk_samples: 64,
        })
        .expect("high aero coast solve");
        let coast_sum = b_coast.tracks[0].summary.as_ref().unwrap();
        assert!(
            coast_sum.peak_decel_g > 0.35,
            "300 kph aero drag should exceed 0.35 g, got {}",
            coast_sum.peak_decel_g
        );
        assert_eq!(
            coast_sum.brake_dist_m, 0.0,
            "pure aero coasting without brake application must report 0 braking distance"
        );
        let raw_coast_sum =
            crate::telemetry::compute_maneuver_summary(&b_coast.tracks[0].telemetry_f64, Some(0.8))
                .expect("raw summary");
        assert_eq!(
            raw_coast_sum.brake_dist_m, 0.0,
            "pure-telemetry summary must also report 0 braking distance during 300 kph aero coasting"
        );
    }

    #[test]
    fn sim07_sixty_second_time_limit_episode_caps_duration_and_skips_unreachable_kerb() {
        let unreachable_kerb = make_bump_curve(240.0, 260.0, 20.0);
        let mut prog = ExcitationProgramV1::empty(ExcitationDomain::DistanceX, 300.0);
        prog.tail_duration_s = 0.6;
        prog.road = Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::All),
            corners: [
                Some(unreachable_kerb.clone()),
                Some(unreachable_kerb.clone()),
                Some(unreachable_kerb.clone()),
                Some(unreachable_kerb),
            ],
        });
        let req = EpisodeSolveRequest {
            episode_epoch: 300,
            tracks: vec![default_track("slow-300m", 140.0)],
            condition: ConditionV3 {
                venue: Venue::ProvingGround,
                regime: Regime::Cruise,
                speed_kph: 10.0,
                speed_hold: true,
                ..ConditionV3::default()
            },
            program: Some(prog),
            input: None,
            duration_s: None,
            step_hz: 500,
            seed: 0,
            chunk_samples: 500,
        };
        // Only check EpisodeStepper metadata and verify unreachable kerb is never sampled at t = 60 s.
        let (effective_input, mode) = build_effective_input_and_mode(&req);
        let stepper = EpisodeStepper::new(
            &req.tracks[0],
            req.condition,
            &effective_input,
            mode,
            req.duration_s,
            req.step_hz,
        );
        assert_eq!(stepper.target_sample_count(), EPISODE_BUNDLE_MAX_SAMPLES);
        assert!(!stepper.truncated_by_stop);
        let covered = stepper
            .truncated_distance_m
            .expect("time-limit truncation must expose covered distance");
        assert!(covered > 160.0 && covered < 175.0, "covered={covered}");
        let rt = stepper.sim.program.as_ref().expect("program installed");
        let map = rt.distance_map.as_ref().expect("distance map");
        assert!(map.truncated_by_time_limit);
        assert!(map.time_at_distance(250.0).is_none());
        // Sample near end of 60 s window: unreachable 240..260 m kerb must remain 0.
        let ps = rt.evaluate(59.99, req.tracks[0].spec.wheelbase);
        assert!(ps.active);
        for ry in ps.road_y {
            assert!(ry.abs() < 1e-9, "unreachable kerb must not fire near 60 s: {ry}");
        }
    }

    #[cfg(feature = "wire")]
    #[test]
    fn parse_episode_solve_request_accepts_normalized_input_with_impulse_kind_and_preserves_public_patch_guard() {
        use crate::config::ExcitationKind;

        let base_cfg = RigConfigV3::default();
        let mut cfg_w = JsonWriter::with_capacity(4096);
        wire::write_rig_config_json(&mut cfg_w, &base_cfg);
        let cfg_json = cfg_w.finish();

        // 1. Full normalized InputV3 with kerbStrike + derived impulseKind: null (matches TS validateInput)
        let req_kerb_json = alloc::format!(
            r#"{{"episodeEpoch":7,"tracks":[{{"id":"live","label":"Live","config":{cfg_json}}}],"condition":{{"venue":"rig","regime":"cruise","speedKph":120,"targetLatG":0,"speedHold":false,"surface":"dry"}},"program":null,"input":{{"steerDeg":0,"steerHold":true,"throttle":0,"brake":0,"excitationLoop":false,"excitation":{{"kind":"kerbStrike","startTime":0,"duration":1.2,"loop":false,"loopMode":"continuous","cycleCount":1,"params":{{"amplitudeMm":25,"speedKph":120,"side":"left","pulseLengthM":2.2,"freqHz":6,"cycles":4,"fStartHz":1,"fEndHz":8,"sweepDuration":1.2,"scale":1,"steerDeg":0,"throttlePeak":0,"brakePeak":0,"speedHold":false,"impulseKind":null}}}},"program":null}},"durationS":1.8,"stepHz":500,"seed":0,"chunkSamples":64}}"#
        );
        let val = crate::json_lite::parse(&req_kerb_json).expect("valid kerb JSON");
        let parsed = parse_episode_solve_request_lite(&val).expect("parse kerbStrike EpisodeSolveRequest");
        assert_eq!(parsed.duration_s, Some(1.8));
        assert_eq!(
            parsed.input.as_ref().and_then(|i| i.excitation.map(|e| e.kind)),
            Some(ExcitationKind::KerbStrike)
        );
        let bundle = solve_episode_bundle(&parsed).expect("solve kerbStrike episode");
        assert_eq!(bundle.mode, EpisodeMode::Dynamic);
        assert_eq!(bundle.tracks[0].sample_count, 181);
        let max_road_fl = (0..bundle.tracks[0].sample_count)
            .map(|i| bundle.tracks[0].telemetry_f64[i * TELEMETRY_SAMPLE_SCALAR_COUNT + 16])
            .fold(0.0_f64, f64::max);
        assert!(max_road_fl > 20.0, "25mm kerb strike must appear on FL road channel, got {max_road_fl}");

        // 2. Derived non-null impulseKind ("heave") on impulseHeave is accepted
        let req_imp_json = alloc::format!(
            r#"{{"episodeEpoch":8,"tracks":[{{"id":"live","label":"Live","config":{cfg_json}}}],"program":null,"input":{{"steerDeg":0,"steerHold":true,"throttle":0,"brake":0,"excitationLoop":false,"excitation":{{"kind":"impulseHeave","startTime":0,"duration":0.8,"loop":false,"loopMode":"continuous","cycleCount":1,"params":{{"scale":1.0,"impulseKind":"heave"}}}},"program":null}},"stepHz":500,"seed":0}}"#
        );
        let imp_val = crate::json_lite::parse(&req_imp_json).expect("valid impulse JSON");
        let imp_parsed = parse_episode_solve_request_lite(&imp_val).expect("parse impulseHeave with derived impulseKind");
        assert_eq!(
            imp_parsed.input.as_ref().and_then(|i| i.excitation.map(|e| e.kind)),
            Some(ExcitationKind::ImpulseHeave)
        );

        // 3. Omitting impulseKind is also accepted on EpisodeSolveRequest.input
        let req_omit_json = alloc::format!(
            r#"{{"episodeEpoch":9,"tracks":[{{"id":"live","label":"Live","config":{cfg_json}}}],"program":null,"input":{{"steerDeg":0,"steerHold":true,"throttle":0,"brake":0,"excitationLoop":false,"excitation":{{"kind":"kerbStrike","startTime":0,"duration":1.2,"loop":false,"loopMode":"continuous","cycleCount":1,"params":{{"amplitudeMm":20,"side":"left"}}}},"program":null}},"stepHz":500,"seed":0}}"#
        );
        let omit_val = crate::json_lite::parse(&req_omit_json).expect("valid omit JSON");
        assert!(parse_episode_solve_request_lite(&omit_val).is_ok());

        // 4. Mismatched derived impulseKind MUST still be rejected with E_BAD_CONFIG
        let req_bad_json = alloc::format!(
            r#"{{"episodeEpoch":10,"tracks":[{{"id":"live","label":"Live","config":{cfg_json}}}],"program":null,"input":{{"steerDeg":0,"steerHold":true,"throttle":0,"brake":0,"excitationLoop":false,"excitation":{{"kind":"kerbStrike","startTime":0,"duration":1.2,"loop":false,"loopMode":"continuous","cycleCount":1,"params":{{"impulseKind":"heave"}}}},"program":null}},"stepHz":500,"seed":0}}"#
        );
        let bad_val = crate::json_lite::parse(&req_bad_json).expect("valid bad JSON");
        let bad_err = parse_episode_solve_request_lite(&bad_val).expect_err("mismatched impulseKind must fail");
        assert_eq!(bad_err.code, "E_BAD_CONFIG");

        // 5. Public set_input patch contract (`apply_input_patch_lite`) remains unchanged and forbids impulseKind
        let patch_val = crate::json_lite::parse(
            r#"{"excitation":{"kind":"kerbStrike","duration":1.2,"params":{"impulseKind":null}}}"#,
        )
        .expect("valid patch JSON");
        assert!(
            wire::apply_input_patch_lite(&InputV3::default(), &patch_val, 0.0).is_err(),
            "public input patch must continue rejecting derived impulseKind"
        );
    }

    #[cfg(feature = "rayon")]
    #[test]
    fn host02_parallel_cancellable_stops_multi_track_within_one_chunk() {
        use core::sync::atomic::AtomicUsize;

        let mut program = ExcitationProgramV1::empty(ExcitationDomain::TimeT, 20.0);
        program.tail_duration_s = 0.5;
        program.road = Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::All),
            corners: [
                Some(make_bump_curve(1.0, 2.0, 18.0)),
                Some(make_bump_curve(1.0, 2.0, 18.0)),
                Some(make_bump_curve(1.0, 2.0, 18.0)),
                Some(make_bump_curve(1.0, 2.0, 18.0)),
            ],
        });
        let req = EpisodeSolveRequest {
            episode_epoch: 42,
            tracks: vec![
                default_track("t0", 120.0),
                default_track("t1", 150.0),
                default_track("t2", 180.0),
                default_track("t3", 210.0),
            ],
            condition: ConditionV3 {
                venue: Venue::ProvingGround,
                regime: Regime::Cruise,
                speed_kph: 160.0,
                speed_hold: true,
                ..ConditionV3::default()
            },
            program: Some(program),
            input: None,
            duration_s: None,
            step_hz: 500,
            seed: 0,
            chunk_samples: 64,
        };

        let cancel = AtomicBool::new(false);
        let track_chunks = [
            AtomicUsize::new(0),
            AtomicUsize::new(0),
            AtomicUsize::new(0),
            AtomicUsize::new(0),
        ];
        let total_samples = AtomicUsize::new(0);

        let result = solve_episode_bundle_parallel_cancellable_with_hook(
            &req,
            &cancel,
            |track_idx, stepped| {
                track_chunks[track_idx].fetch_add(1, Ordering::Relaxed);
                total_samples.fetch_add(stepped, Ordering::Relaxed);
                // Cancel as soon as ANY track finishes its very first chunk.
                cancel.store(true, Ordering::Release);
            },
        )
        .expect("cancellable solve must not error");

        assert!(result.is_none(), "cancelled parallel solve must return Ok(None)");
        let per_track: Vec<usize> = track_chunks
            .iter()
            .map(|c| c.load(Ordering::Relaxed))
            .collect();
        let total_chunks: usize = per_track.iter().sum();
        assert!(total_chunks >= 1, "at least one chunk must have executed before cancel");
        for (idx, &chunks) in per_track.iter().enumerate() {
            assert!(
                chunks <= 1,
                "track {idx} must stop within 1 chunk after cancel trigger, ran {chunks} chunks ({per_track:?})"
            );
        }
        assert!(
            total_samples.load(Ordering::Relaxed) <= 4 * 64,
            "cancelled 4-track solve must step at most 1 chunk (64 samples) per track"
        );

        // Verify uncancelled cancellable solve matches solve_episode_bundle_parallel bit-for-bit.
        let short_req = EpisodeSolveRequest {
            duration_s: Some(1.0),
            ..req
        };
        let uncancelled = AtomicBool::new(false);
        let b_cancel = solve_episode_bundle_parallel_cancellable(&short_req, &uncancelled)
            .expect("uncancelled solve succeeds")
            .expect("uncancelled solve produces bundle");
        let b_plain = solve_episode_bundle_parallel(&short_req).expect("plain solve succeeds");
        assert_eq!(
            encode_episode_bundle_binary(&b_cancel),
            encode_episode_bundle_binary(&b_plain),
            "uncancelled parallel cancellable solve must be bit-for-bit identical"
        );
    }
}
