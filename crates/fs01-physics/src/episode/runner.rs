extern crate alloc;

#[cfg(feature = "wire")]
use alloc::format;
use alloc::{boxed::Box, string::String, vec::Vec};
use core::sync::atomic::{AtomicBool, Ordering};
use fs01_math::{scalar, Scalar};

#[cfg(feature = "rayon")]
use rayon::prelude::*;

use crate::{
    config::{BoundaryConditionV1, DriverSpecV1, PhysicsInputV1},
    curve::ExcitationFunctionsV1,
    driver::DriverRegulator,
    dynamics::{Evaluation, Sim},
    frame_pack::{write_frame_pair_words_into, FRAME_PAIR_SCALAR_COUNT},
    replay::{physics_input_hash_hex, RevisionToken},
    telemetry::{
        active_brake_state, compute_maneuver_summary_with_brake_states,
        write_telemetry_sample_with_driver_into, DepartureKind, TELEMETRY_SAMPLE_SCALAR_COUNT,
    },
    trim::{compute_trim, TrimInput, TrimResult},
    PROTOCOL_VERSION,
};

#[cfg(feature = "wire")]
use crate::{
    config::{SetupV1, VehicleSpecV1},
    json_lite::{self, obj_get, JVal, JsonWriter},
    replay::MAX_SAFE_SEED,
    telemetry::{write_maneuver_summary_json, write_static_features_json},
    wire,
};

use super::{
    compile_track_geometry_snapshot, has_active_excitation, validate_episode_request,
    validate_track_feasibility, EndogenousDetector, EpisodeBundle, EpisodeError, EpisodeJobStep,
    EpisodeMode, EpisodeSolveRequest, EpisodeSourceKind, EpisodeStepChunk,
    EpisodeTerminationKind, EpisodeTrackResult, EpisodeTrackSpec, TrackGeometrySnapshot,
    DEFAULT_EPISODE_CHUNK_SAMPLES, EPISODE_BUNDLE_MAX_SAMPLES, EPISODE_BUNDLE_SAMPLE_HZ,
    GLOBAL_MAX_DURATION_S, MAX_DECAY_TAIL_S,
};

#[cfg(feature = "wire")]
use super::{
    write_track_geometry_snapshot_json, EPISODE_BUNDLE_ALIGNMENT_BYTES,
    EPISODE_BUNDLE_FLAG_DYNAMIC, EPISODE_BUNDLE_FLAG_IMPORTED_FILE, EPISODE_BUNDLE_HEADER_BYTES,
    EPISODE_BUNDLE_MAGIC, EPISODE_BUNDLE_MAX_TRACKS, EPISODE_BUNDLE_VERSION, MAX_SAFE_INTEGER,
};

#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
fn serialize_static_features_json(sim: &Sim) -> String {
    let mut w = JsonWriter::with_capacity(2048);
    write_static_features_json(&mut w, sim);
    w.finish()
}

pub struct EpisodeStepper {
    id: String,
    label: String,
    mode: EpisodeMode,
    pub(super) sim: Box<Sim>,
    driver: DriverRegulator,
    pub(super) eval: Box<Evaluation>,
    dt: Scalar,
    substeps_per_sample: usize,
    estimated_max_samples: usize,
    align_target_samples: Option<usize>,
    solved_samples: usize,
    active_excitation_duration_s: Scalar,
    initial_speed_kph: Scalar,
    truncated_by_stop: bool,
    truncated_distance_m: Option<Scalar>,
    termination_kind: EpisodeTerminationKind,
    settling_time_s: Option<Scalar>,
    detector: EndogenousDetector,
    diverged_at_sample: Option<usize>,
    failure_reason: Option<String>,
    done: bool,
    input_hash: Option<String>,
    initial_trim: Option<TrimResult>,
    geometry_snapshot: TrackGeometrySnapshot,
    static_features_json: Option<String>,
    frames_f64: Vec<f64>,
    telemetry_f64: Vec<f64>,
    brake_states: Vec<(bool, bool)>,
}

impl EpisodeStepper {
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn new(
        track: &EpisodeTrackSpec,
        boundary: BoundaryConditionV1,
        excitation: Option<&ExcitationFunctionsV1>,
        mode: EpisodeMode,
        step_hz: u32,
        include_input_snapshot: bool,
    ) -> Result<Self, EpisodeError> {
        Self::new_with_driver_and_seed(
            track,
            boundary,
            excitation,
            DriverSpecV1::f1_2026_default(),
            mode,
            step_hz,
            0,
            include_input_snapshot,
        )
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn new_with_driver(
        track: &EpisodeTrackSpec,
        boundary: BoundaryConditionV1,
        excitation: Option<&ExcitationFunctionsV1>,
        driver_spec: DriverSpecV1,
        mode: EpisodeMode,
        step_hz: u32,
        include_input_snapshot: bool,
    ) -> Result<Self, EpisodeError> {
        Self::new_with_driver_and_seed(
            track,
            boundary,
            excitation,
            driver_spec,
            mode,
            step_hz,
            0,
            include_input_snapshot,
        )
    }

    #[allow(clippy::too_many_arguments)]
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn new_with_driver_and_seed(
        track: &EpisodeTrackSpec,
        boundary: BoundaryConditionV1,
        excitation: Option<&ExcitationFunctionsV1>,
        driver_spec: DriverSpecV1,
        mode: EpisodeMode,
        step_hz: u32,
        seed: u64,
        include_input_snapshot: bool,
    ) -> Result<Self, EpisodeError> {
        let input = PhysicsInputV1 {
            vehicle: track.vehicle,
            setup: track.setup,
            boundary: boundary.normalized(),
            excitation: if mode == EpisodeMode::Dynamic {
                excitation.cloned()
            } else {
                None
            },
            driver: driver_spec,
        };
        let input_hash = physics_input_hash_hex(&input, step_hz, seed).ok();
        let geometry_snapshot = compile_track_geometry_snapshot(&input, include_input_snapshot)?;
        let sim = Box::new(Sim::new(input));
        let initial_trim = Some(sim.trim_result.unwrap_or_else(|| {
            compute_trim(&TrimInput::new(&sim.reference.input).with_reference(&sim.reference))
        }));
        let driver = DriverRegulator::from_sim(&sim, driver_spec.to_regulator_mode());

        #[cfg(feature = "wire")]
        let static_features_json = Some(serialize_static_features_json(&sim));
        #[cfg(not(feature = "wire"))]
        let static_features_json: Option<String> = None;

        let (active_excitation_duration_s, estimated_max_samples, truncated_by_stop, truncated_distance_m) =
            match mode {
                EpisodeMode::SteadyTrim => (0.0, 1_usize, false, None),
                EpisodeMode::Dynamic => {
                    let (raw_active, truncated, trunc_dist) = if let Some(prog) = &sim.program {
                        let truncated = prog.truncated_by_stop();
                        let trunc_dist = prog.distance_map.as_ref().and_then(|m| {
                            if m.is_truncated() {
                                Some(scalar::js_max(0.0, m.total_distance_m))
                            } else {
                                None
                            }
                        });
                        (
                            scalar::clamp(prog.active_duration_s, 0.0, GLOBAL_MAX_DURATION_S),
                            truncated,
                            trunc_dist,
                        )
                    } else {
                        (0.0, false, None)
                    };
                    let max_t = scalar::js_min(GLOBAL_MAX_DURATION_S, raw_active + MAX_DECAY_TAIL_S);
                    let est = ((max_t * f64::from(EPISODE_BUNDLE_SAMPLE_HZ) + 0.5) as usize + 1)
                        .clamp(2, EPISODE_BUNDLE_MAX_SAMPLES);
                    (raw_active, est, truncated, trunc_dist)
                }
            };

        let initial_cap = estimated_max_samples.min(1024);
        Ok(Self {
            id: track.id.clone(),
            label: track.label.clone(),
            mode,
            sim,
            driver,
            eval: Box::new(Evaluation::default()),
            dt: 1.0 / f64::from(step_hz),
            substeps_per_sample: (step_hz / EPISODE_BUNDLE_SAMPLE_HZ) as usize,
            estimated_max_samples,
            align_target_samples: None,
            solved_samples: 0,
            active_excitation_duration_s,
            initial_speed_kph: boundary.normalized().speed_kph,
            truncated_by_stop,
            truncated_distance_m,
            termination_kind: if mode == EpisodeMode::SteadyTrim {
                EpisodeTerminationKind::SteadyPoint
            } else {
                EpisodeTerminationKind::Settled
            },
            settling_time_s: None,
            detector: EndogenousDetector::default(),
            diverged_at_sample: None,
            failure_reason: None,
            done: false,
            input_hash,
            initial_trim,
            geometry_snapshot,
            static_features_json,
            frames_f64: Vec::with_capacity(initial_cap * FRAME_PAIR_SCALAR_COUNT),
            telemetry_f64: Vec::with_capacity(initial_cap * TELEMETRY_SAMPLE_SCALAR_COUNT),
            brake_states: Vec::with_capacity(initial_cap),
        })
    }

    #[must_use]
    pub const fn estimated_max_samples(&self) -> usize {
        self.estimated_max_samples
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
    pub const fn termination_kind(&self) -> EpisodeTerminationKind {
        self.termination_kind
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

    pub(crate) fn needs_alignment_extension(&self, target_samples: usize) -> bool {
        let capped = target_samples.min(EPISODE_BUNDLE_MAX_SAMPLES);
        self.mode == EpisodeMode::Dynamic
            && !self.is_diverged()
            && self.termination_kind != EpisodeTerminationKind::DepartedCutoff
            && self.solved_samples < capped
    }

    pub(crate) fn begin_alignment_extension(&mut self, target_samples: usize) -> bool {
        let capped = target_samples.min(EPISODE_BUNDLE_MAX_SAMPLES);
        if !self.needs_alignment_extension(capped) {
            return false;
        }
        self.align_target_samples = Some(capped);
        self.done = false;
        true
    }

    pub fn extend_to_aligned_samples(&mut self, target_samples: usize) {
        let _ = self.extend_to_aligned_samples_cancellable(target_samples, None);
    }

    pub fn extend_to_aligned_samples_cancellable(
        &mut self,
        target_samples: usize,
        cancel: Option<&AtomicBool>,
    ) -> bool {
        if !self.begin_alignment_extension(target_samples) {
            return true;
        }
        while !self.done {
            if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
                return false;
            }
            let _ = self.step_samples(DEFAULT_EPISODE_CHUNK_SAMPLES);
        }
        true
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn step_samples(&mut self, chunk_samples: usize) -> EpisodeStepChunk {
        let start_sample_index = self.solved_samples;
        let display_total = self
            .align_target_samples
            .unwrap_or(self.estimated_max_samples)
            .max(self.solved_samples);
        if self.done || chunk_samples == 0 {
            return EpisodeStepChunk {
                start_sample_index,
                chunk_sample_count: 0,
                solved_sample_count: self.solved_samples,
                total_sample_count: display_total,
                done: self.done,
                diverged: self.diverged_at_sample.is_some(),
            };
        }

        let hard_cap = self
            .align_target_samples
            .unwrap_or(EPISODE_BUNDLE_MAX_SAMPLES)
            .min(EPISODE_BUNDLE_MAX_SAMPLES);
        let remaining = hard_cap.saturating_sub(self.solved_samples);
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
                self.driver.latch_boundary(&mut self.sim, self.dt);
                self.sim
                    .capture_committed_with_dt_into(self.dt, &mut self.eval);
                if !self.sim.flags.finite || self.sim.solver_failed {
                    self.record_divergence(sample_idx);
                    break;
                }
            } else {
                let mut diverged = false;
                for _ in 0..self.substeps_per_sample {
                    let _ = self.driver.step(&mut self.sim, self.dt, &mut self.eval);
                    if !self.sim.flags.finite || self.sim.solver_failed {
                        diverged = true;
                        break;
                    }
                }
                if diverged {
                    self.record_divergence(sample_idx);
                    break;
                }
                self.driver.latch_boundary(&mut self.sim, self.dt);
                self.sim
                    .capture_committed_with_dt_into(self.dt, &mut self.eval);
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
            write_telemetry_sample_with_driver_into(
                &self.sim,
                &self.eval,
                self.driver.telemetry_sample(),
                frame_seq,
                0,
                &mut tel_buf,
            );
            self.frames_f64.extend_from_slice(&frame_buf);
            self.telemetry_f64.extend_from_slice(&tel_buf);
            self.brake_states
                .push(active_brake_state(&self.sim, &self.eval));
            self.solved_samples += 1;

            if self.mode == EpisodeMode::SteadyTrim {
                self.termination_kind = EpisodeTerminationKind::SteadyPoint;
                self.settling_time_s = None;
                self.done = true;
                break;
            }

            if let Some(target) = self.align_target_samples {
                if let Some((EpisodeTerminationKind::DepartedCutoff, _)) =
                    self.detector.check_sample(
                        sample_idx,
                        &self.sim,
                        &self.eval,
                        self.active_excitation_duration_s,
                        self.initial_speed_kph,
                        self.truncated_by_stop,
                    )
                {
                    self.termination_kind = EpisodeTerminationKind::DepartedCutoff;
                    self.settling_time_s = None;
                    self.done = true;
                    break;
                }
                if self.solved_samples >= target {
                    self.done = true;
                    break;
                }
            } else if let Some((kind, settling_s)) = self.detector.check_sample(
                sample_idx,
                &self.sim,
                &self.eval,
                self.active_excitation_duration_s,
                self.initial_speed_kph,
                self.truncated_by_stop,
            ) {
                self.termination_kind = kind;
                self.settling_time_s = settling_s;
                self.done = true;
                break;
            }
        }

        if self.solved_samples >= hard_cap && !self.done {
            if self.align_target_samples.is_none() {
                self.termination_kind = EpisodeTerminationKind::GlobalTimeCap;
                self.settling_time_s = None;
            }
            self.done = true;
        }

        let total_out = if self.done {
            self.solved_samples
        } else {
            self.align_target_samples
                .unwrap_or(self.estimated_max_samples)
                .max(self.solved_samples)
        };

        EpisodeStepChunk {
            start_sample_index,
            chunk_sample_count: self.solved_samples - start_sample_index,
            solved_sample_count: self.solved_samples,
            total_sample_count: total_out,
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
        self.termination_kind = EpisodeTerminationKind::Diverged;
        self.settling_time_s = None;
        self.done = true;
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    #[must_use]
    pub fn finish(mut self) -> EpisodeTrackResult {
        while !self.done {
            let _ = self.step_samples(DEFAULT_EPISODE_CHUNK_SAMPLES);
        }
        let sample_count = self.solved_samples;
        let total_duration_s = if self.mode == EpisodeMode::SteadyTrim || sample_count <= 1 {
            0.0
        } else {
            (sample_count - 1) as f64 / f64::from(EPISODE_BUNDLE_SAMPLE_HZ)
        };
        let active_excitation_duration_s = if self.mode == EpisodeMode::SteadyTrim {
            0.0
        } else {
            scalar::clamp(self.active_excitation_duration_s, 0.0, total_duration_s)
        };
        let summary = if sample_count > 0 {
            compute_maneuver_summary_with_brake_states(
                &self.telemetry_f64,
                if self.mode == EpisodeMode::Dynamic {
                    Some(active_excitation_duration_s)
                } else {
                    None
                },
                Some(&self.brake_states),
            )
        } else {
            None
        };

        let departure_reason = summary
            .as_ref()
            .and_then(|s| {
                if s.departure.kind != DepartureKind::None && !s.departure.reason.is_empty() {
                    Some(s.departure.reason.clone())
                } else {
                    None
                }
            })
            .or_else(|| {
                if self.termination_kind == EpisodeTerminationKind::DepartedCutoff {
                    self.detector.departure_reason().map(String::from)
                } else {
                    None
                }
            });

        EpisodeTrackResult {
            id: self.id,
            label: self.label,
            sample_count,
            termination_kind: self.termination_kind,
            settling_time_s: self.settling_time_s,
            active_excitation_duration_s,
            total_duration_s,
            truncated_distance_m: self.truncated_distance_m,
            diverged_at_sample: self.diverged_at_sample,
            failure_reason: self.failure_reason,
            departure_reason,
            input_hash: self.input_hash,
            initial_trim: self.initial_trim,
            geometry_snapshot: self.geometry_snapshot,
            static_features_json: self.static_features_json,
            summary,
            frames_f64: self.frames_f64,
            telemetry_f64: self.telemetry_f64,
        }
    }
}

pub struct EpisodeJob {
    episode_epoch: u64,
    mode: EpisodeMode,
    step_hz: u32,
    seed: u64,
    boundary: BoundaryConditionV1,
    excitation: Option<ExcitationFunctionsV1>,
    driver: DriverSpecV1,
    track_specs: Vec<EpisodeTrackSpec>,
    current_track_index: usize,
    active_stepper: Option<EpisodeStepper>,
    finished_steppers: Vec<EpisodeStepper>,
    align_target_samples: Option<usize>,
    align_track_index: usize,
    align_initial_remaining: usize,
    align_completed_samples: usize,
    any_diverged: bool,
    done: bool,
}

impl EpisodeJob {
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn new(request: EpisodeSolveRequest) -> Result<Self, EpisodeError> {
        validate_episode_request(&request)?;
        let mode = if has_active_excitation(request.excitation.as_ref()) {
            EpisodeMode::Dynamic
        } else {
            EpisodeMode::SteadyTrim
        };
        let track_count = request.tracks.len();
        let normalized_boundary = request.boundary.normalized();
        for track in &request.tracks {
            let probe = PhysicsInputV1 {
                vehicle: track.vehicle,
                setup: track.setup,
                boundary: normalized_boundary,
                excitation: None,
                driver: request.driver,
            };
            validate_track_feasibility(&probe, &track.id)?;
            let _ = compile_track_geometry_snapshot(&probe, false)?;
        }
        Ok(Self {
            episode_epoch: request.episode_epoch,
            mode,
            step_hz: request.step_hz,
            seed: request.seed,
            boundary: normalized_boundary,
            excitation: request.excitation,
            driver: request.driver,
            track_specs: request.tracks,
            current_track_index: 0,
            active_stepper: None,
            finished_steppers: Vec::with_capacity(track_count),
            align_target_samples: None,
            align_track_index: 0,
            align_initial_remaining: 0,
            align_completed_samples: 0,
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

    fn finished_step(&self, total_tracks: usize) -> EpisodeJobStep {
        let last_idx = total_tracks.saturating_sub(1);
        let (last_id, last_solved) = self
            .finished_steppers
            .last()
            .map_or((String::new(), 0), |s| (String::from(s.track_id()), s.solved_samples()));
        EpisodeJobStep {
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
        }
    }

    fn enter_alignment_phase_or_finish(&mut self, total_tracks: usize) {
        if total_tracks < 2 || self.mode != EpisodeMode::Dynamic {
            self.done = true;
            return;
        }
        let max_samples = self
            .finished_steppers
            .iter()
            .filter(|s| !s.is_diverged())
            .map(EpisodeStepper::solved_samples)
            .max()
            .unwrap_or(0)
            .min(EPISODE_BUNDLE_MAX_SAMPLES);
        if max_samples <= 1 {
            self.done = true;
            return;
        }
        let Some(first_idx) = self
            .finished_steppers
            .iter()
            .position(|s| s.needs_alignment_extension(max_samples))
        else {
            self.done = true;
            return;
        };
        let total_remaining: usize = self
            .finished_steppers
            .iter()
            .filter(|s| s.needs_alignment_extension(max_samples))
            .map(|s| max_samples - s.solved_samples())
            .sum();
        self.align_target_samples = Some(max_samples);
        self.align_track_index = first_idx;
        self.align_initial_remaining = total_remaining.max(1);
        self.align_completed_samples = 0;
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn step_chunk_with<F>(&mut self, max_samples: usize, mut on_slices: F) -> EpisodeJobStep
    where
        F: FnMut(&[f64], &[f64]),
    {
        let total_tracks = self.track_specs.len();
        if self.done {
            return self.finished_step(total_tracks);
        }

        if self.current_track_index >= total_tracks {
            let Some(target) = self.align_target_samples else {
                self.done = true;
                return self.finished_step(total_tracks);
            };
            while self.align_track_index < self.finished_steppers.len()
                && !self.finished_steppers[self.align_track_index]
                    .needs_alignment_extension(target)
            {
                self.align_track_index += 1;
            }
            if self.align_track_index >= self.finished_steppers.len() {
                self.done = true;
                return self.finished_step(total_tracks);
            }

            let track_index = self.align_track_index;
            let stepper = &mut self.finished_steppers[track_index];
            if stepper.align_target_samples != Some(target) {
                let _ = stepper.begin_alignment_extension(target);
            }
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
            self.align_completed_samples = self
                .align_completed_samples
                .saturating_add(chunk.chunk_sample_count);

            if chunk.done {
                self.align_track_index += 1;
                while self.align_track_index < self.finished_steppers.len()
                    && !self.finished_steppers[self.align_track_index]
                        .needs_alignment_extension(target)
                {
                    self.align_track_index += 1;
                }
                if self.align_track_index >= self.finished_steppers.len() {
                    self.done = true;
                }
            }

            let align_progress = scalar::clamp(
                self.align_completed_samples as Scalar / self.align_initial_remaining.max(1) as Scalar,
                0.0,
                1.0,
            );
            let progress = if self.done {
                1.0
            } else {
                scalar::clamp(0.9 + 0.1 * align_progress, 0.9, 0.999)
            };

            return EpisodeJobStep {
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
            };
        }

        let track_index = self.current_track_index;
        if self.active_stepper.is_none() {
            let spec = &self.track_specs[track_index];
            let stepper = EpisodeStepper::new_with_driver_and_seed(
                spec,
                self.boundary,
                self.excitation.as_ref(),
                self.driver,
                self.mode,
                self.step_hz,
                self.seed,
                true,
            )
            .expect("track geometry validated in EpisodeJob::new");
            self.active_stepper = Some(stepper);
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

        let track_progress = if chunk.done {
            1.0
        } else {
            scalar::clamp(
                chunk.solved_sample_count as Scalar / chunk.total_sample_count.max(1) as Scalar,
                0.0,
                1.0,
            )
        };
        let overall_progress = scalar::clamp(
            (track_index as Scalar + track_progress) / total_tracks as Scalar,
            0.0,
            1.0,
        );

        if chunk.done {
            let finished = self
                .active_stepper
                .take()
                .expect("active_stepper present on done");
            self.finished_steppers.push(finished);
            self.current_track_index += 1;
            if self.current_track_index >= total_tracks {
                self.enter_alignment_phase_or_finish(total_tracks);
            }
        }

        let progress = if self.done {
            1.0
        } else if total_tracks >= 2 && self.mode == EpisodeMode::Dynamic {
            overall_progress * 0.9
        } else {
            overall_progress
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

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    #[must_use]
    pub fn finish(mut self) -> EpisodeBundle {
        while !self.done {
            let _ = self.step_chunk_with(DEFAULT_EPISODE_CHUNK_SAMPLES, |_, _| {});
        }
        let tracks = self
            .finished_steppers
            .into_iter()
            .map(EpisodeStepper::finish)
            .collect();
        EpisodeBundle {
            episode_epoch: self.episode_epoch,
            mode: self.mode,
            source_kind: EpisodeSourceKind::LiveExperiment,
            step_hz: self.step_hz,
            sample_hz: EPISODE_BUNDLE_SAMPLE_HZ,
            seed: self.seed,
            app_version: String::from(env!("CARGO_PKG_VERSION")),
            protocol_version: PROTOCOL_VERSION,
            tracks,
        }
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn solve_episode_bundle(request: &EpisodeSolveRequest) -> Result<EpisodeBundle, EpisodeError> {
    let mut job = EpisodeJob::new(request.clone())?;
    while !job.is_done() {
        let _ = job.step_chunk_with(request.chunk_samples, |_, _| {});
    }
    Ok(job.finish())
}

#[cfg(feature = "rayon")]
pub fn solve_episode_bundle_parallel(
    request: &EpisodeSolveRequest,
) -> Result<EpisodeBundle, EpisodeError> {
    let never = AtomicBool::new(false);
    solve_episode_bundle_parallel_cancellable(request, &never)?
        .ok_or_else(|| EpisodeError::bad_config("episode solve unexpectedly cancelled"))
}

#[cfg(feature = "rayon")]
pub fn solve_episode_bundle_parallel_cancellable(
    request: &EpisodeSolveRequest,
    cancel: &AtomicBool,
) -> Result<Option<EpisodeBundle>, EpisodeError> {
    solve_episode_bundle_parallel_cancellable_with_hook(request, cancel, |_, _| {})
}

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
    let mode = if has_active_excitation(request.excitation.as_ref()) {
        EpisodeMode::Dynamic
    } else {
        EpisodeMode::SteadyTrim
    };
    let step_hz = request.step_hz;
    let boundary = request.boundary.normalized();
    for track in &request.tracks {
        let probe = PhysicsInputV1 {
            vehicle: track.vehicle,
            setup: track.setup,
            boundary,
            excitation: None,
            driver: request.driver,
        };
        validate_track_feasibility(&probe, &track.id)?;
    }
    let chunk_samples = request.chunk_samples.max(1);

    let steppers_res: Result<Vec<Option<EpisodeStepper>>, EpisodeError> = request
        .tracks
        .par_iter()
        .enumerate()
        .map(|(track_idx, track)| {
            if cancel.load(Ordering::Acquire) {
                return Ok(None);
            }
            let mut stepper = EpisodeStepper::new_with_driver_and_seed(
                track,
                boundary,
                request.excitation.as_ref(),
                request.driver,
                mode,
                step_hz,
                request.seed,
                true,
            )?;
            while !stepper.is_done() {
                if cancel.load(Ordering::Acquire) {
                    return Ok(None);
                }
                let chunk = stepper.step_samples(chunk_samples);
                on_chunk(track_idx, chunk.chunk_sample_count);
            }
            if cancel.load(Ordering::Acquire) {
                return Ok(None);
            }
            Ok(Some(stepper))
        })
        .collect();

    let mut steppers = Vec::with_capacity(request.tracks.len());
    for opt in steppers_res? {
        let Some(s) = opt else {
            return Ok(None);
        };
        steppers.push(s);
    }
    if cancel.load(Ordering::Acquire) {
        return Ok(None);
    }

    if steppers.len() >= 2 && mode == EpisodeMode::Dynamic {
        let max_samples = steppers
            .iter()
            .filter(|s| !s.is_diverged())
            .map(EpisodeStepper::solved_samples)
            .max()
            .unwrap_or(0);
        if max_samples > 1 {
            steppers.par_iter_mut().for_each(|s| {
                let _ = s.extend_to_aligned_samples_cancellable(max_samples, Some(cancel));
            });
        }
    }
    if cancel.load(Ordering::Acquire) {
        return Ok(None);
    }

    let tracks = steppers.into_iter().map(EpisodeStepper::finish).collect();
    Ok(Some(EpisodeBundle {
        episode_epoch: request.episode_epoch,
        mode,
        source_kind: EpisodeSourceKind::LiveExperiment,
        step_hz: request.step_hz,
        sample_hz: EPISODE_BUNDLE_SAMPLE_HZ,
        seed: request.seed,
        app_version: String::from(env!("CARGO_PKG_VERSION")),
        protocol_version: PROTOCOL_VERSION,
        tracks,
    }))
}

#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn encode_episode_bundle_binary(bundle: &EpisodeBundle) -> Vec<u8> {
    let mut cursor_words = 0_usize;
    let mut total_frame_words = 0_usize;
    let mut total_telemetry_words = 0_usize;
    let mut offsets: Vec<(usize, usize)> = Vec::with_capacity(bundle.tracks.len());

    for track in &bundle.tracks {
        let f_words = track.sample_count * FRAME_PAIR_SCALAR_COUNT;
        let t_words = track.sample_count * TELEMETRY_SAMPLE_SCALAR_COUNT;
        let frame_off = cursor_words;
        cursor_words += f_words;
        let tel_off = cursor_words;
        cursor_words += t_words;
        total_frame_words += f_words;
        total_telemetry_words += t_words;
        offsets.push((frame_off, tel_off));
    }

    let mut w = JsonWriter::with_capacity(4096 * bundle.tracks.len().max(1));
    w.begin_obj();
    w.field_u64("episodeEpoch", bundle.episode_epoch);
    w.field_str("mode", bundle.mode.as_str());
    w.field_str("sourceKind", bundle.source_kind.as_str());
    w.field_u64("stepHz", u64::from(bundle.step_hz));
    w.field_u64("sampleHz", u64::from(bundle.sample_hz));
    w.field_str("appVersion", &bundle.app_version);
    w.field_u64("protocolVersion", u64::from(bundle.protocol_version));
    w.field_u64("seed", bundle.seed);
    w.field_usize("frameStride", FRAME_PAIR_SCALAR_COUNT);
    w.field_usize("telemetryStride", TELEMETRY_SAMPLE_SCALAR_COUNT);
    w.key("tracks");
    w.begin_arr();
    for (idx, track) in bundle.tracks.iter().enumerate() {
        let (frame_word_offset, telemetry_word_offset) = offsets[idx];
        w.begin_obj();
        w.field_str("id", &track.id);
        w.field_str("label", &track.label);
        w.field_usize("sampleCount", track.sample_count);
        w.field_usize("frameWordOffset", frame_word_offset);
        w.field_usize("telemetryWordOffset", telemetry_word_offset);
        w.field_str("terminationKind", track.termination_kind.as_str());
        w.field_opt_f64("settlingTimeS", track.settling_time_s);
        w.fields_f64(
            "activeExcitationDurationS,totalDurationS",
            &[track.active_excitation_duration_s, track.total_duration_s],
        );
        w.field_opt_f64("truncatedDistanceM", track.truncated_distance_m);
        w.key("divergedAtSample");
        match track.diverged_at_sample {
            Some(s) => w.usize(s),
            None => w.null(),
        }
        w.field_opt_str("failureReason", track.failure_reason.as_deref());
        w.field_opt_str("departureReason", track.departure_reason.as_deref());
        w.field_opt_str("inputHash", track.input_hash.as_deref());
        w.key("initialTrim");
        match &track.initial_trim {
            Some(trim) => wire::write_trim_result_json(&mut w, trim),
            None => w.null(),
        }
        w.key("geometrySnapshot");
        write_track_geometry_snapshot_json(&mut w, &track.geometry_snapshot);
        w.key("staticFeatures");
        match &track.static_features_json {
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
    let payload_byte_offset =
        (header_and_meta + (EPISODE_BUNDLE_ALIGNMENT_BYTES - 1)) & !(EPISODE_BUNDLE_ALIGNMENT_BYTES - 1);
    let total_bytes = payload_byte_offset + (total_frame_words + total_telemetry_words) * 8;

    let mut out = Vec::with_capacity(total_bytes);
    let flags = if bundle.mode == EpisodeMode::Dynamic {
        EPISODE_BUNDLE_FLAG_DYNAMIC
    } else {
        0
    } | if bundle.source_kind == EpisodeSourceKind::ImportedFile {
        EPISODE_BUNDLE_FLAG_IMPORTED_FILE
    } else {
        0
    };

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
        let f_words = track.sample_count * FRAME_PAIR_SCALAR_COUNT;
        let t_words = track.sample_count * TELEMETRY_SAMPLE_SCALAR_COUNT;
        for &word in &track.frames_f64[..f_words] {
            out.extend_from_slice(&word.to_le_bytes());
        }
        for &word in &track.telemetry_f64[..t_words] {
            out.extend_from_slice(&word.to_le_bytes());
        }
    }
    out
}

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

#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn parse_episode_solve_request_lite(val: &JVal) -> Result<EpisodeSolveRequest, EpisodeError> {
    if json_lite::contains_forbidden_key(val) {
        return Err(EpisodeError::bad_config(
            "episode solve request contains forbidden prototype key",
        ));
    }
    let obj = val
        .as_object()
        .ok_or_else(|| EpisodeError::bad_message("episode solve request must be a JSON object"))?;

    let episode_epoch = obj_get(obj, "episodeEpoch")
        .and_then(JVal::as_u64)
        .filter(|&v| v <= MAX_SAFE_INTEGER)
        .ok_or_else(|| EpisodeError::bad_config("episodeEpoch must be a safe non-negative integer"))?;

    let tracks_arr = obj_get(obj, "tracks")
        .and_then(JVal::as_array)
        .ok_or_else(|| EpisodeError::bad_config("tracks must be a non-empty array"))?;
    if tracks_arr.is_empty() || tracks_arr.len() > EPISODE_BUNDLE_MAX_TRACKS {
        return Err(EpisodeError::bad_config(
            "tracks must contain between 1 and 4 entries",
        ));
    }

    let mut tracks = Vec::with_capacity(tracks_arr.len());
    for (idx, item) in tracks_arr.iter().enumerate() {
        let t_obj = item
            .as_object()
            .ok_or_else(|| EpisodeError::bad_config("each track must be a JSON object"))?;
        let id = obj_get(t_obj, "id")
            .and_then(JVal::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| EpisodeError::bad_config("track.id must be a non-empty string"))?;
        let label = match obj_get(t_obj, "label") {
            None | Some(JVal::Null) => id,
            Some(v) => v
                .as_str()
                .ok_or_else(|| EpisodeError::bad_config("track.label must be a string"))?,
        };
        let vehicle = match obj_get(t_obj, "vehicle") {
            Some(v) => wire::parse_vehicle_spec_lite(v, &format!("tracks[{idx}].vehicle"))
                .map_err(|e| EpisodeError::bad_config(e.message))?,
            None => VehicleSpecV1::f1_2026_default(),
        };
        let setup = match obj_get(t_obj, "setup") {
            Some(s) => wire::parse_setup_lite(s, &format!("tracks[{idx}].setup"))
                .map_err(|e| EpisodeError::bad_config(e.message))?,
            None => SetupV1::f1_2026_default(),
        };
        tracks.push(EpisodeTrackSpec {
            id: String::from(id),
            label: String::from(label),
            vehicle,
            setup,
        });
    }

    let boundary = match obj_get(obj, "boundary") {
        Some(b) => wire::parse_boundary_lite(b, "boundary")
            .map_err(|e| EpisodeError::bad_config(e.message))?,
        None => BoundaryConditionV1::f1_2026_default(),
    };

    let excitation = match obj_get(obj, "excitation") {
        None | Some(JVal::Null) => None,
        Some(v) => Some(
            wire::parse_excitation_lite(v, "excitation")
                .map_err(|e| EpisodeError::bad_config(e.message))?,
        ),
    };

    let driver = match obj_get(obj, "driver") {
        None => DriverSpecV1::f1_2026_default(),
        Some(v) => wire::parse_driver_lite(v, "driver")
            .map_err(|e| EpisodeError::bad_config(e.message))?,
    };

    let step_hz = match obj_get(obj, "stepHz") {
        None => 500,
        Some(v) => match v.as_u64() {
            Some(hz) if matches!(hz, 500 | 1000 | 2000) => hz as u32,
            _ => {
                return Err(EpisodeError::bad_config(
                    "stepHz must be 500, 1000, or 2000",
                ));
            }
        },
    };

    let seed = match obj_get(obj, "seed") {
        None => 0,
        Some(v) => v
            .as_u64()
            .filter(|&s| s <= MAX_SAFE_SEED)
            .ok_or_else(|| EpisodeError::bad_config("seed must be an integer in [0, 2^53-1]"))?,
    };

    let chunk_samples = match obj_get(obj, "chunkSamples") {
        None => DEFAULT_EPISODE_CHUNK_SAMPLES,
        Some(v) => {
            let n = v
                .as_u64()
                .ok_or_else(|| EpisodeError::bad_config("chunkSamples must be a positive integer"))?;
            if n == 0 || n > EPISODE_BUNDLE_MAX_SAMPLES as u64 {
                return Err(EpisodeError::bad_config(
                    "chunkSamples must be within [1, 6001]",
                ));
            }
            n as usize
        }
    };

    let req = EpisodeSolveRequest {
        episode_epoch,
        tracks,
        boundary,
        excitation,
        driver,
        step_hz,
        seed,
        chunk_samples,
    };
    validate_episode_request(&req)?;
    Ok(req)
}

#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn run_self_tests_from_json(
    input_json: &str,
    default_step_hz: u32,
    default_seed: u64,
) -> Result<String, EpisodeError> {
    if !matches!(default_step_hz, 500 | 1000 | 2000) {
        return Err(EpisodeError::bad_config("stepHz must be 500, 1000, or 2000"));
    }
    if default_seed > MAX_SAFE_SEED {
        return Err(EpisodeError::bad_config(
            "seed must be an integer in [0, 2^53-1]",
        ));
    }
    let root = json_lite::parse(input_json).map_err(|e| EpisodeError::bad_message(e.message))?;
    if json_lite::contains_forbidden_key(&root) {
        return Err(EpisodeError::bad_config(
            "selfTests request contains forbidden prototype key",
        ));
    }
    let (input, eff_step_hz, eff_seed) = if let Some(obj) = root.as_object() {
        if let Some(inner) = obj_get(obj, "input") {
            for (k, _) in obj {
                if !matches!(k.as_str(), "input" | "stepHz" | "seed") {
                    return Err(EpisodeError::bad_config(format!(
                        "selfTests: unknown field `{k}`"
                    )));
                }
            }
            let hz = match obj_get(obj, "stepHz") {
                None | Some(JVal::Null) => default_step_hz,
                Some(v) => match v.as_u64() {
                    Some(hz) if matches!(hz, 500 | 1000 | 2000) => hz as u32,
                    _ => {
                        return Err(EpisodeError::bad_config(
                            "stepHz must be 500, 1000, or 2000",
                        ));
                    }
                },
            };
            let s = match obj_get(obj, "seed") {
                None | Some(JVal::Null) => default_seed,
                Some(v) => v.as_u64().filter(|&s| s <= MAX_SAFE_SEED).ok_or_else(|| {
                    EpisodeError::bad_config("seed must be an integer in [0, 2^53-1]")
                })?,
            };
            let parsed_input = wire::parse_physics_input_lite(inner, "selfTests.input")
                .map_err(|e| EpisodeError::bad_config(format!("{}: {}", e.path, e.message)))?;
            (parsed_input, hz, s)
        } else {
            let parsed_input = wire::parse_physics_input_lite(&root, "input")
                .map_err(|e| EpisodeError::bad_config(format!("{}: {}", e.path, e.message)))?;
            (parsed_input, default_step_hz, default_seed)
        }
    } else {
        return Err(EpisodeError::bad_config(
            "selfTests input must be a JSON object",
        ));
    };
    let normalized = PhysicsInputV1 {
        boundary: input.boundary.normalized(),
        ..input
    };
    let input_hash = physics_input_hash_hex(&normalized, eff_step_hz, eff_seed)
        .map_err(|e| EpisodeError::bad_config(e.message()))?;
    let report = crate::selftest::run_all(&normalized);
    let mut w = JsonWriter::with_capacity(2048);
    crate::telemetry::write_self_test_report_json(&mut w, &input_hash, &report);
    Ok(w.finish())
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::{string::ToString, vec};
    use crate::{
        config::{SetupV1, VehicleSpecV1},
        curve::{
            CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1, ExcitationDomain, PiecewiseCurveV1,
            RoadHeightChannelV1, WheelDispatchMode,
        },
    };

    #[test]
    fn alignment_extension_respects_cancel_and_detects_departure() {
        let bump = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.05, y: 0.0 },
                CurveKeyframeV1 { x: 0.25, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(12.0),
                cycles: None,
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        };
        let exc = ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 0.3,
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::All),
                corners: [
                    Some(bump.clone()),
                    Some(bump.clone()),
                    Some(bump.clone()),
                    Some(bump),
                ],
            }),
            grip: None,
            aero: None,
            driver: None,
        };
        let spec = EpisodeTrackSpec {
            id: "main".to_string(),
            label: "Main".to_string(),
            vehicle: VehicleSpecV1::f1_2026_default(),
            setup: SetupV1::f1_2026_default(),
        };
        let mut stepper = EpisodeStepper::new(
            &spec,
            BoundaryConditionV1::default(),
            Some(&exc),
            EpisodeMode::Dynamic,
            500,
            false,
        )
        .unwrap();
        while !stepper.is_done() {
            let _ = stepper.step_samples(64);
        }
        let settled_samples = stepper.solved_samples();
        let cancel = AtomicBool::new(true);
        let completed = stepper.extend_to_aligned_samples_cancellable(
            settled_samples + 400,
            Some(&cancel),
        );
        assert!(!completed);
        assert_eq!(stepper.solved_samples(), settled_samples);

        stepper.sim.flags.boundary = true;
        let completed_dep = stepper.extend_to_aligned_samples_cancellable(
            settled_samples + 400,
            None,
        );
        assert!(completed_dep);
        let track = stepper.finish();
        assert_eq!(track.termination_kind, EpisodeTerminationKind::DepartedCutoff);
        assert_eq!(track.settling_time_s, None);
        assert!(track.sample_count < settled_samples + 400);
    }

    #[test]
    fn extend_to_aligned_samples_closed_loop_is_bit_exact_with_continuous_run() {
        use crate::{
            config::{DriverModeV1, DriverSpecV1},
            driver::DriverRegulatorParams,
        };

        let bump = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 8.0, y: 0.0 },
                CurveKeyframeV1 { x: 11.0, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(25.0),
                cycles: None,
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        };
        let exc = ExcitationFunctionsV1 {
            domain: ExcitationDomain::DistanceX,
            span: 25.0,
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::Left),
                corners: [Some(bump.clone()), None, Some(bump), None],
            }),
            grip: None,
            aero: None,
            driver: None,
        };
        let boundary = BoundaryConditionV1 {
            speed_kph: 200.0,
            target_lat_g: 1.8,
            speed_hold: true,
            ..BoundaryConditionV1::default()
        };
        let spec = EpisodeTrackSpec {
            id: "main".to_string(),
            label: "Main".to_string(),
            vehicle: VehicleSpecV1::f1_2026_default(),
            setup: SetupV1::f1_2026_default(),
        };
        let custom_spec = DriverSpecV1 {
            mode: DriverModeV1::Custom,
            params: DriverRegulatorParams {
                preview_time_s: 0.35,
                yaw_damping_ratio: 1.05,
                actuator_lag_s: 0.045,
                max_steer_rate_deg_s: 650.0,
                speed_time_constant_s: 0.75,
            },
        };
        let f1_spec = DriverSpecV1 {
            mode: DriverModeV1::F1Benchmark,
            params: DriverRegulatorParams::f1_benchmark(),
        };

        for driver_spec in [f1_spec, custom_spec] {
            let mut extended = EpisodeStepper::new_with_driver_and_seed(
                &spec,
                boundary,
                Some(&exc),
                driver_spec,
                EpisodeMode::Dynamic,
                500,
                0,
                false,
            )
            .unwrap();
            while !extended.is_done() {
                let _ = extended.step_samples(32);
            }
            let settled_samples = extended.solved_samples();
            let target_samples = settled_samples + 40;
            extended.extend_to_aligned_samples(target_samples);
            let track_ext = extended.finish();

            let mut continuous = EpisodeStepper::new_with_driver_and_seed(
                &spec,
                boundary,
                Some(&exc),
                driver_spec,
                EpisodeMode::Dynamic,
                500,
                0,
                false,
            )
            .unwrap();
            assert!(continuous.begin_alignment_extension(target_samples));
            while !continuous.is_done() {
                let _ = continuous.step_samples(17);
            }
            let track_cont = continuous.finish();

            assert_eq!(track_ext.sample_count, target_samples);
            assert_eq!(track_cont.sample_count, target_samples);
            assert_eq!(track_ext.frames_f64.len(), track_cont.frames_f64.len());
            assert_eq!(
                track_ext.telemetry_f64.len(),
                track_cont.telemetry_f64.len()
            );
            for (idx, (&a, &b)) in track_ext
                .frames_f64
                .iter()
                .zip(&track_cont.frames_f64)
                .enumerate()
            {
                assert_eq!(
                    a.to_bits(),
                    b.to_bits(),
                    "frame word {idx} diverged after extend_to_aligned_samples for {:?}",
                    driver_spec.mode
                );
            }
            for (idx, (&a, &b)) in track_ext
                .telemetry_f64
                .iter()
                .zip(&track_cont.telemetry_f64)
                .enumerate()
            {
                assert_eq!(
                    a.to_bits(),
                    b.to_bits(),
                    "telemetry word {idx} diverged after extend_to_aligned_samples for {:?}",
                    driver_spec.mode
                );
            }
            let summary = track_ext.summary.as_ref().expect("summary");
            assert!(summary.peak_steer_correction_deg > 0.05);
        }
    }
}
