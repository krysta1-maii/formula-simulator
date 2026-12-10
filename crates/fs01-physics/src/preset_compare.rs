extern crate alloc;

use alloc::{string::String, vec::Vec};
use core::sync::atomic::{AtomicBool, Ordering};
use fs01_math::{scalar, Scalar};

#[cfg(feature = "rayon")]
use rayon::prelude::*;

use crate::{
    config::{BoundaryConditionV1, PhysicsInputV1},
    curve::ExcitationFunctionsV1,
    dynamics::{Evaluation, Sim},
    episode::{
        has_active_excitation, EndogenousDetector, EpisodeTerminationKind,
        EPISODE_BUNDLE_MAX_SAMPLES,
    },
    telemetry::{
        compute_maneuver_summary, write_telemetry_sample_into, ManeuverSummary,
        TELEMETRY_SAMPLE_SCALAR_COUNT,
    },
};

#[cfg(feature = "wire")]
use crate::{
    json_lite::{obj_get, JVal, JsonWriter},
    telemetry::write_maneuver_summary_json,
    wire,
};

pub const PRESET_COMPARE_MAGIC: [u8; 4] = *b"FS01";
pub const PRESET_COMPARE_VERSION: u32 = 2;
pub const PRESET_COMPARE_MAX_PRESETS: usize = 4;
pub const PRESET_COMPARE_MAX_SAMPLES: usize = EPISODE_BUNDLE_MAX_SAMPLES;
const MAX_SAFE_SEED: u64 = (1_u64 << 53) - 1;

#[derive(Clone, Debug)]
pub struct PresetCompareEntry {
    pub id: String,
    pub label: String,
    pub input: PhysicsInputV1,
}

#[derive(Clone, Debug)]
pub struct PresetCompareRequest {
    pub presets: Vec<PresetCompareEntry>,
    pub boundary: Option<BoundaryConditionV1>,
    pub excitation: Option<ExcitationFunctionsV1>,
    pub duration_s: Option<Scalar>,
    pub step_hz: u32,
    pub seed: u64,
}

#[derive(Clone, Debug)]
pub struct PresetCompareItem {
    pub id: String,
    pub label: String,
    pub sample_count: usize,
    pub duration_s: Scalar,
    pub termination_kind: EpisodeTerminationKind,
    pub settling_time_s: Option<Scalar>,
    pub truncated_by_stop: bool,
    pub total_distance_m: Scalar,
    pub summary: Option<ManeuverSummary>,
    pub words: Vec<f64>,
}

#[derive(Clone, Debug)]
pub struct PresetCompareResult {
    pub stride: usize,
    pub sample_hz: u32,
    pub step_hz: u32,
    pub items: Vec<PresetCompareItem>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PresetCompareError {
    pub code: &'static str,
    pub message: String,
}

impl PresetCompareError {
    fn bad_config(msg: impl Into<String>) -> Self {
        Self {
            code: "E_BAD_CONFIG",
            message: msg.into(),
        }
    }
}

fn validate_request(req: &PresetCompareRequest) -> Result<u32, PresetCompareError> {
    if req.presets.is_empty() || req.presets.len() > PRESET_COMPARE_MAX_PRESETS {
        return Err(PresetCompareError::bad_config(
            "run_preset_comparison requires between 1 and 4 presets",
        ));
    }
    if !matches!(req.step_hz, 500 | 1000 | 2000) {
        return Err(PresetCompareError::bad_config(
            "stepHz must be 500, 1000, or 2000",
        ));
    }
    if req.seed > MAX_SAFE_SEED {
        return Err(PresetCompareError::bad_config(
            "seed must be an integer in [0, 2^53-1]",
        ));
    }
    if let Some(d) = req.duration_s {
        if !d.is_finite() || !(0.05..=60.0).contains(&d) {
            return Err(PresetCompareError::bad_config(
                "durationS must be finite and within [0.05, 60.0]",
            ));
        }
    }
    if let Some(exc) = &req.excitation {
        if !exc.is_valid() {
            return Err(PresetCompareError::bad_config(
                "excitation failed L1 validation",
            ));
        }
    }
    Ok(req.step_hz)
}

struct PresetRunState {
    id: String,
    label: String,
    sim: Sim,
    eval: Evaluation,
    detector: EndogenousDetector,
    words: Vec<Scalar>,
    prev_x: Scalar,
    prev_z: Scalar,
    traj_dist: Scalar,
    sample_count: usize,
    termination_kind: EpisodeTerminationKind,
    settling_time_s: Option<Scalar>,
    active: bool,
    active_duration: Scalar,
    initial_speed_kph: Scalar,
    truncated_by_stop: bool,
    map_distance: Scalar,
    dt: Scalar,
    substeps_per_sample: usize,
}

impl PresetRunState {
    fn extend_to_aligned_samples(&mut self, target_samples: usize) {
        let _ = self.extend_to_aligned_samples_cancellable(target_samples, None);
    }

    fn extend_to_aligned_samples_cancellable(
        &mut self,
        target_samples: usize,
        cancel: Option<&AtomicBool>,
    ) -> bool {
        if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
            return false;
        }
        let capped = target_samples.min(PRESET_COMPARE_MAX_SAMPLES);
        if !self.active
            || self.termination_kind == EpisodeTerminationKind::Diverged
            || self.termination_kind == EpisodeTerminationKind::DepartedCutoff
            || self.sample_count >= capped
        {
            return true;
        }
        let mut rec = [0.0_f64; TELEMETRY_SAMPLE_SCALAR_COUNT];
        for sample_idx in self.sample_count..capped {
            if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
                return false;
            }
            let mut diverged = false;
            for _ in 0..self.substeps_per_sample {
                self.sim.step_into(self.dt, &mut self.eval);
                if !self.sim.flags.finite || self.sim.solver_failed {
                    diverged = true;
                    break;
                }
            }
            if diverged {
                self.termination_kind = EpisodeTerminationKind::Diverged;
                self.settling_time_s = None;
                break;
            }
            self.sim.capture_committed_with_dt_into(self.dt, &mut self.eval);
            if !self.sim.flags.finite || self.sim.solver_failed {
                self.termination_kind = EpisodeTerminationKind::Diverged;
                self.settling_time_s = None;
                break;
            }
            write_telemetry_sample_into(&self.sim, &self.eval, (sample_idx + 1) as u64, 0, &mut rec);
            self.words.extend_from_slice(&rec);
            self.sample_count += 1;

            if self.sim.state.position.x.is_finite() && self.sim.state.position.z.is_finite() {
                self.traj_dist += scalar::js_hypot2(
                    self.sim.state.position.x - self.prev_x,
                    self.sim.state.position.z - self.prev_z,
                );
                self.prev_x = self.sim.state.position.x;
                self.prev_z = self.sim.state.position.z;
            }

            if let Some((EpisodeTerminationKind::DepartedCutoff, _)) = self.detector.check_sample(
                sample_idx,
                &self.sim,
                &self.eval,
                self.active_duration,
                self.initial_speed_kph,
                self.truncated_by_stop,
            ) {
                self.termination_kind = EpisodeTerminationKind::DepartedCutoff;
                self.settling_time_s = None;
                break;
            }
        }
        !cancel.is_some_and(|c| c.load(Ordering::Acquire))
    }

    fn finish(self) -> PresetCompareItem {
        let duration_s = if self.sample_count > 1 {
            (self.sample_count - 1) as Scalar / 100.0
        } else {
            0.0
        };
        let summary =
            compute_maneuver_summary(&self.words, self.active.then_some(self.active_duration));
        let total_distance_m = if self.map_distance > 0.0 {
            self.map_distance
        } else {
            self.traj_dist
        };

        PresetCompareItem {
            id: self.id,
            label: self.label,
            sample_count: self.sample_count,
            duration_s,
            termination_kind: self.termination_kind,
            settling_time_s: self.settling_time_s,
            truncated_by_stop: self.truncated_by_stop,
            total_distance_m,
            summary,
            words: self.words,
        }
    }
}

fn run_single_preset_state(
    entry: &PresetCompareEntry,
    request: &PresetCompareRequest,
    step_hz: u32,
) -> PresetRunState {
    run_single_preset_state_cancellable(entry, request, step_hz, None, 0, &|_, _| {})
        .expect("uncancellable preset run")
}

fn run_single_preset_state_cancellable<F>(
    entry: &PresetCompareEntry,
    request: &PresetCompareRequest,
    step_hz: u32,
    cancel: Option<&AtomicBool>,
    preset_idx: usize,
    on_sample: &F,
) -> Option<PresetRunState>
where
    F: Fn(usize, usize),
{
    if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
        return None;
    }
    let mut input = entry.input.clone();
    if let Some(b) = request.boundary {
        input.boundary = b;
    }
    if let Some(exc) = request.excitation.as_ref() {
        input.excitation = Some(exc.clone());
    }
    let duration_override = request.duration_s;
    let active = has_active_excitation(input.excitation.as_ref());
    let mut sim = Sim::new(input);
    let dt = 1.0 / f64::from(step_hz);
    let substeps_per_sample = (step_hz / 100) as usize;
    let initial_speed_kph = sim.reference.input.boundary.normalized().speed_kph;

    let (active_duration, truncated_by_stop, map_distance) = if let Some(prog) = &sim.program {
        let truncated = prog
            .distance_map
            .as_ref()
            .is_some_and(|m| m.truncated_by_stop);
        let dist = prog
            .distance_map
            .as_ref()
            .map_or(0.0, |m| m.total_distance_m);
        (
            scalar::js_max(0.0, prog.active_duration_s),
            truncated,
            dist,
        )
    } else {
        (0.0, false, 0.0)
    };

    let fixed_sample_cap = duration_override.map(|d| {
        let clamped = scalar::clamp(d, 0.05, 60.0);
        (((clamped * 100.0 + 0.5) as usize) + 1).min(PRESET_COMPARE_MAX_SAMPLES)
    });

    let mut words = Vec::with_capacity(
        fixed_sample_cap.unwrap_or(if active { 256 } else { 1 }) * TELEMETRY_SAMPLE_SCALAR_COUNT,
    );
    let mut eval = Evaluation::default();
    let mut rec = [0.0_f64; TELEMETRY_SAMPLE_SCALAR_COUNT];

    let mut prev_x = sim.state.position.x;
    let mut prev_z = sim.state.position.z;
    let mut traj_dist = 0.0_f64;
    let mut sample_count = 0_usize;
    let mut termination_kind = if active {
        EpisodeTerminationKind::GlobalTimeCap
    } else {
        EpisodeTerminationKind::SteadyPoint
    };
    let mut settling_time_s: Option<Scalar> = None;
    let mut detector = EndogenousDetector::default();

    let init_diverged = if !sim.flags.finite || sim.solver_failed || !sim.reference.assembly_ok {
        true
    } else {
        sim.capture_committed_with_dt_into(dt, &mut eval);
        !sim.flags.finite || sim.solver_failed
    };

    if init_diverged {
        termination_kind = EpisodeTerminationKind::Diverged;
    } else {
        write_telemetry_sample_into(&sim, &eval, 1, 0, &mut rec);
        words.extend_from_slice(&rec);
        sample_count = 1;

        if active || fixed_sample_cap.is_some() {
            let max_samples = fixed_sample_cap.unwrap_or(PRESET_COMPARE_MAX_SAMPLES);
            let use_endogenous = fixed_sample_cap.is_none() && active;
            if use_endogenous {
                if let Some((term, settle)) = detector.check_sample(
                    0,
                    &sim,
                    &eval,
                    active_duration,
                    initial_speed_kph,
                    truncated_by_stop,
                ) {
                    termination_kind = term;
                    settling_time_s = settle;
                }
            }
            if !use_endogenous
                || (settling_time_s.is_none()
                    && termination_kind != EpisodeTerminationKind::DepartedCutoff)
            {
                for sample_idx in 1..max_samples {
                    if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
                        return None;
                    }
                    let mut diverged = false;
                    for _ in 0..substeps_per_sample {
                        sim.step_into(dt, &mut eval);
                        if !sim.flags.finite || sim.solver_failed {
                            diverged = true;
                            break;
                        }
                    }
                    if diverged {
                        termination_kind = EpisodeTerminationKind::Diverged;
                        settling_time_s = None;
                        break;
                    }
                    sim.capture_committed_with_dt_into(dt, &mut eval);
                    if !sim.flags.finite || sim.solver_failed {
                        termination_kind = EpisodeTerminationKind::Diverged;
                        settling_time_s = None;
                        break;
                    }
                    write_telemetry_sample_into(&sim, &eval, (sample_idx + 1) as u64, 0, &mut rec);
                    words.extend_from_slice(&rec);
                    sample_count += 1;
                    on_sample(preset_idx, sample_count);

                    if sim.state.position.x.is_finite() && sim.state.position.z.is_finite() {
                        traj_dist += scalar::js_hypot2(
                            sim.state.position.x - prev_x,
                            sim.state.position.z - prev_z,
                        );
                        prev_x = sim.state.position.x;
                        prev_z = sim.state.position.z;
                    }

                    if use_endogenous {
                        if let Some((term, settle)) = detector.check_sample(
                            sample_idx,
                            &sim,
                            &eval,
                            active_duration,
                            initial_speed_kph,
                            truncated_by_stop,
                        ) {
                            termination_kind = term;
                            settling_time_s = settle;
                            break;
                        }
                    }
                }
            }
        }
    }

    if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
        return None;
    }

    Some(PresetRunState {
        id: entry.id.clone(),
        label: entry.label.clone(),
        sim,
        eval,
        detector,
        words,
        prev_x,
        prev_z,
        traj_dist,
        sample_count,
        termination_kind,
        settling_time_s,
        active,
        active_duration,
        initial_speed_kph,
        truncated_by_stop,
        map_distance,
        dt,
        substeps_per_sample,
    })
}

pub fn run_preset_comparison(
    request: &PresetCompareRequest,
) -> Result<PresetCompareResult, PresetCompareError> {
    let step_hz = validate_request(request)?;
    let mut states: Vec<PresetRunState> = request
        .presets
        .iter()
        .map(|entry| run_single_preset_state(entry, request, step_hz))
        .collect();
    if request.duration_s.is_none() && states.len() >= 2 {
        let max_samples = states
            .iter()
            .filter(|s| s.active && s.termination_kind != EpisodeTerminationKind::Diverged)
            .map(|s| s.sample_count)
            .max()
            .unwrap_or(0);
        if max_samples > 1 {
            for s in &mut states {
                s.extend_to_aligned_samples(max_samples);
            }
        }
    }
    let items = states.into_iter().map(PresetRunState::finish).collect();
    Ok(PresetCompareResult {
        stride: TELEMETRY_SAMPLE_SCALAR_COUNT,
        sample_hz: 100,
        step_hz,
        items,
    })
}

#[cfg(feature = "rayon")]
pub fn run_preset_comparison_parallel(
    request: &PresetCompareRequest,
) -> Result<PresetCompareResult, PresetCompareError> {
    let never = AtomicBool::new(false);
    run_preset_comparison_parallel_cancellable(request, &never)?
        .ok_or_else(|| PresetCompareError::bad_config("preset comparison unexpectedly cancelled"))
}

#[cfg(feature = "rayon")]
pub fn run_preset_comparison_parallel_cancellable(
    request: &PresetCompareRequest,
    cancel: &AtomicBool,
) -> Result<Option<PresetCompareResult>, PresetCompareError> {
    run_preset_comparison_parallel_cancellable_with_hook(request, cancel, |_, _| {})
}

#[cfg(feature = "rayon")]
pub fn run_preset_comparison_parallel_cancellable_with_hook<F>(
    request: &PresetCompareRequest,
    cancel: &AtomicBool,
    on_sample: F,
) -> Result<Option<PresetCompareResult>, PresetCompareError>
where
    F: Fn(usize, usize) + Sync,
{
    let step_hz = validate_request(request)?;
    if cancel.load(Ordering::Acquire) {
        return Ok(None);
    }
    let maybe_states: Vec<Option<PresetRunState>> = request
        .presets
        .par_iter()
        .enumerate()
        .map(|(preset_idx, entry)| {
            run_single_preset_state_cancellable(
                entry,
                request,
                step_hz,
                Some(cancel),
                preset_idx,
                &on_sample,
            )
        })
        .collect();
    let mut states = Vec::with_capacity(request.presets.len());
    for opt in maybe_states {
        let Some(state) = opt else {
            return Ok(None);
        };
        states.push(state);
    }
    if cancel.load(Ordering::Acquire) {
        return Ok(None);
    }
    if request.duration_s.is_none() && states.len() >= 2 {
        let max_samples = states
            .iter()
            .filter(|s| s.active && s.termination_kind != EpisodeTerminationKind::Diverged)
            .map(|s| s.sample_count)
            .max()
            .unwrap_or(0);
        if max_samples > 1 {
            states.par_iter_mut().for_each(|s| {
                let _ = s.extend_to_aligned_samples_cancellable(max_samples, Some(cancel));
            });
        }
    }
    if cancel.load(Ordering::Acquire) {
        return Ok(None);
    }
    let items = states.into_iter().map(PresetRunState::finish).collect();
    Ok(Some(PresetCompareResult {
        stride: TELEMETRY_SAMPLE_SCALAR_COUNT,
        sample_hz: 100,
        step_hz,
        items,
    }))
}

#[cfg(feature = "wire")]
fn require_object_no_proto<'a>(
    val: &'a JVal,
    msg: &str,
) -> Result<&'a [(String, JVal)], PresetCompareError> {
    let obj = val
        .as_object()
        .ok_or_else(|| PresetCompareError::bad_config(msg))?;
    for (k, _) in obj {
        if matches!(k.as_str(), "__proto__" | "constructor" | "prototype") {
            return Err(PresetCompareError::bad_config("forbidden key"));
        }
    }
    Ok(obj)
}

#[cfg(feature = "wire")]
pub fn parse_preset_comparison_request_lite(
    root: &JVal,
) -> Result<PresetCompareRequest, PresetCompareError> {
    let root_obj = require_object_no_proto(root, "preset comparison request must be a JSON object")?;
    let Some(presets_val) = obj_get(root_obj, "presets").and_then(JVal::as_array) else {
        return Err(PresetCompareError::bad_config(
            "presets must be an array of 1..4 preset objects",
        ));
    };
    if presets_val.is_empty() || presets_val.len() > PRESET_COMPARE_MAX_PRESETS {
        return Err(PresetCompareError::bad_config(
            "presets must contain between 1 and 4 entries",
        ));
    }

    let mut presets = Vec::with_capacity(presets_val.len());
    for (idx, item) in presets_val.iter().enumerate() {
        let item_obj = require_object_no_proto(item, "each preset entry must be a JSON object")?;
        let id = match obj_get(item_obj, "id") {
            None | Some(JVal::Null) => alloc::format!("preset-{}", idx + 1),
            Some(v) => v
                .as_str()
                .filter(|s| !s.is_empty())
                .map(String::from)
                .ok_or_else(|| PresetCompareError::bad_config("preset.id must be a non-empty string"))?,
        };
        let label = match obj_get(item_obj, "label") {
            None | Some(JVal::Null) => id.clone(),
            Some(v) => v
                .as_str()
                .map(String::from)
                .ok_or_else(|| PresetCompareError::bad_config("preset.label must be a string"))?,
        };
        let input_val = obj_get(item_obj, "input").unwrap_or(item);
        let input = wire::parse_physics_input_lite(input_val, "presets.input")
            .map_err(|e| PresetCompareError::bad_config(e.message))?;
        presets.push(PresetCompareEntry { id, label, input });
    }

    let boundary = match obj_get(root_obj, "boundary") {
        None | Some(JVal::Null) => None,
        Some(v) => Some(
            wire::parse_boundary_lite(v, "boundary")
                .map_err(|e| PresetCompareError::bad_config(e.message))?,
        ),
    };

    let excitation = match obj_get(root_obj, "excitation") {
        None | Some(JVal::Null) => None,
        Some(v) => Some(
            wire::parse_excitation_lite(v, "excitation")
                .map_err(|e| PresetCompareError::bad_config(e.message))?,
        ),
    };

    let duration_s = match obj_get(root_obj, "durationS") {
        None | Some(JVal::Null) => None,
        Some(v) => match v.as_f64().filter(|d| d.is_finite()) {
            Some(d) => Some(d),
            None => {
                return Err(PresetCompareError::bad_config(
                    "durationS must be a finite number or null",
                ))
            }
        },
    };

    let step_hz = match obj_get(root_obj, "stepHz") {
        None | Some(JVal::Null) => 500,
        Some(v) => match v.as_u64() {
            Some(hz) if matches!(hz, 500 | 1000 | 2000) => hz as u32,
            _ => {
                return Err(PresetCompareError::bad_config(
                    "stepHz must be 500, 1000, or 2000",
                ))
            }
        },
    };

    let seed = match obj_get(root_obj, "seed") {
        None | Some(JVal::Null) => 1_u64,
        Some(v) => v
            .as_u64()
            .filter(|&s| s <= MAX_SAFE_SEED)
            .ok_or_else(|| PresetCompareError::bad_config("seed must be an integer in [0, 2^53-1]"))?,
    };

    let req = PresetCompareRequest {
        presets,
        boundary,
        excitation,
        duration_s,
        step_hz,
        seed,
    };
    validate_request(&req)?;
    Ok(req)
}

#[cfg(feature = "wire")]
#[must_use]
pub fn encode_preset_comparison_binary(result: &PresetCompareResult) -> Vec<u8> {
    let mut w = JsonWriter::with_capacity(2048);
    w.begin_arr();
    let mut word_offset: usize = 0;
    for item in &result.items {
        w.begin_obj();
        w.field_str("id", &item.id);
        w.field_str("label", &item.label);
        w.field_usize("sampleCount", item.sample_count);
        w.field_usize("wordOffset", word_offset);
        w.field_f64("durationS", item.duration_s);
        w.field_str("terminationKind", item.termination_kind.as_str());
        w.field_opt_f64("settlingTimeS", item.settling_time_s);
        w.field_bool("truncatedByStop", item.truncated_by_stop);
        w.field_f64("totalDistanceM", item.total_distance_m);
        w.key("summary");
        write_maneuver_summary_json(&mut w, item.summary.as_ref());
        w.end_obj();
        word_offset += item.words.len();
    }
    w.end_arr();
    let meta_json = w.finish();
    let meta_bytes = meta_json.as_bytes();

    let total_words: usize = result.items.iter().map(|i| i.words.len()).sum();
    let header_and_meta = 32 + meta_bytes.len();
    let aligned_data_offset = (header_and_meta + 7) & !7;
    let total_bytes = aligned_data_offset + total_words * 8;

    let mut out = Vec::with_capacity(total_bytes);
    out.extend_from_slice(&PRESET_COMPARE_MAGIC);
    out.extend_from_slice(&PRESET_COMPARE_VERSION.to_le_bytes());
    out.extend_from_slice(&(result.items.len() as u32).to_le_bytes());
    out.extend_from_slice(&(result.stride as u32).to_le_bytes());
    out.extend_from_slice(&result.sample_hz.to_le_bytes());
    out.extend_from_slice(&result.step_hz.to_le_bytes());
    out.extend_from_slice(&(meta_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(&(total_words as u32).to_le_bytes());
    out.extend_from_slice(meta_bytes);
    out.resize(aligned_data_offset, 0);

    for item in &result.items {
        for &word in &item.words {
            out.extend_from_slice(&word.to_le_bytes());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use alloc::{string::ToString, vec};

    use super::*;
    use crate::curve::{
        CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1, ExcitationDomain, PiecewiseCurveV1,
        RoadHeightChannelV1, WheelDispatchMode,
    };

    #[test]
    fn preset_comparison_aligns_multi_track_duration_and_matches_parallel() {
        let bump = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.1, y: 0.0 },
                CurveKeyframeV1 { x: 0.35, y: 0.0 },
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
            domain: ExcitationDomain::TimeT,
            span: 0.4,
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
        let mut stiff = PhysicsInputV1::default();
        stiff.setup.damper_rate_f *= 1.8;
        stiff.setup.damper_rate_r *= 1.8;
        let mut soft = PhysicsInputV1::default();
        soft.setup.damper_rate_f *= 0.25;
        soft.setup.damper_rate_r *= 0.25;

        let req = PresetCompareRequest {
            presets: vec![
                PresetCompareEntry {
                    id: "stiff".to_string(),
                    label: "Stiff".to_string(),
                    input: stiff,
                },
                PresetCompareEntry {
                    id: "soft".to_string(),
                    label: "Soft".to_string(),
                    input: soft,
                },
            ],
            boundary: Some(BoundaryConditionV1::default()),
            excitation: Some(exc),
            duration_s: None,
            step_hz: 500,
            seed: 0,
        };
        let seq = run_preset_comparison(&req).unwrap();
        assert_eq!(seq.items.len(), 2);
        assert_eq!(seq.items[0].sample_count, seq.items[1].sample_count);
        assert_eq!(seq.items[0].duration_s.to_bits(), seq.items[1].duration_s.to_bits());
        assert!(
            seq.items[0].settling_time_s.unwrap() < seq.items[1].settling_time_s.unwrap()
        );
        #[cfg(feature = "rayon")]
        {
            let par = run_preset_comparison_parallel(&req).unwrap();
            assert_eq!(seq.items[0].sample_count, par.items[0].sample_count);
            assert_eq!(seq.items[1].sample_count, par.items[1].sample_count);
        }
    }

    #[test]
    fn preset_comparison_detects_zero_frame_divergence_on_unassembled_input() {
        let mut broken = PhysicsInputV1::default();
        broken.vehicle.front_suspension.lower_front_len = 0.05;
        let req = PresetCompareRequest {
            presets: vec![PresetCompareEntry {
                id: "broken".to_string(),
                label: "Broken".to_string(),
                input: broken,
            }],
            boundary: None,
            excitation: None,
            duration_s: None,
            step_hz: 500,
            seed: 0,
        };
        let res = run_preset_comparison(&req).unwrap();
        assert_eq!(res.items.len(), 1);
        assert_eq!(res.items[0].termination_kind, EpisodeTerminationKind::Diverged);
        assert_eq!(res.items[0].sample_count, 0);
        assert!(res.items[0].words.is_empty());
    }

    #[cfg(feature = "wire")]
    #[test]
    fn preset_comparison_parser_rejects_invalid_seed_step_hz_and_proto_keys() {
        for bad in [
            r#"{"presets":[{"id":"a","input":{}}],"seed":-1}"#,
            r#"{"presets":[{"id":"a","input":{}}],"seed":1.5}"#,
            r#"{"presets":[{"id":"a","input":{}}],"seed":"abc"}"#,
            r#"{"presets":[{"id":"a","input":{}}],"stepHz":750}"#,
            r#"{"presets":[{"id":"a","input":{}}],"__proto__":{}}"#,
            r#"{"presets":[{"id":"","input":{}}]}"#,
        ] {
            let val = crate::json_lite::parse(bad).unwrap();
            assert!(
                parse_preset_comparison_request_lite(&val).is_err(),
                "expected rejection for {bad}"
            );
        }
    }

    #[cfg(feature = "rayon")]
    #[test]
    fn preset_comparison_parallel_cancellable_aborts_mid_solve() {
        use core::sync::atomic::AtomicUsize;

        let bump = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.1, y: 0.0 },
                CurveKeyframeV1 { x: 2.0, y: 0.0 },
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
            span: 4.0,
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
        let req = PresetCompareRequest {
            presets: vec![
                PresetCompareEntry {
                    id: "p1".to_string(),
                    label: "P1".to_string(),
                    input: PhysicsInputV1::default(),
                },
                PresetCompareEntry {
                    id: "p2".to_string(),
                    label: "P2".to_string(),
                    input: PhysicsInputV1::default(),
                },
            ],
            boundary: Some(BoundaryConditionV1::default()),
            excitation: Some(exc),
            duration_s: Some(4.0),
            step_hz: 500,
            seed: 0,
        };
        let cancel = AtomicBool::new(false);
        let samples_seen = AtomicUsize::new(0);
        let res = run_preset_comparison_parallel_cancellable_with_hook(
            &req,
            &cancel,
            |_preset_idx, _sample_count| {
                if samples_seen.fetch_add(1, Ordering::AcqRel) >= 4 {
                    cancel.store(true, Ordering::Release);
                }
            },
        )
        .unwrap();
        assert!(res.is_none());
        assert!(samples_seen.load(Ordering::Acquire) < 200);
    }
}
