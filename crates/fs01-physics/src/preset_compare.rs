extern crate alloc;

use alloc::{string::String, vec::Vec};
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
    json_lite::{JVal, JsonWriter},
    telemetry::write_maneuver_summary_json,
    wire,
};

pub const PRESET_COMPARE_MAGIC: [u8; 4] = *b"FS01";
pub const PRESET_COMPARE_VERSION: u32 = 2;
pub const PRESET_COMPARE_MAX_PRESETS: usize = 4;
pub const PRESET_COMPARE_MAX_SAMPLES: usize = EPISODE_BUNDLE_MAX_SAMPLES;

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

fn run_single_preset(
    entry: &PresetCompareEntry,
    boundary_override: Option<BoundaryConditionV1>,
    excitation_override: Option<&ExcitationFunctionsV1>,
    duration_override: Option<Scalar>,
    step_hz: u32,
) -> PresetCompareItem {
    let mut input = entry.input.clone();
    if let Some(b) = boundary_override {
        input.boundary = b;
    }
    if let Some(exc) = excitation_override {
        input.excitation = Some(exc.clone());
    }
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

    sim.capture_committed_with_dt_into(dt, &mut eval);
    write_telemetry_sample_into(&sim, &eval, 1, 0, &mut rec);
    words.extend_from_slice(&rec);

    let mut prev_x = sim.state.position.x;
    let mut prev_z = sim.state.position.z;
    let mut traj_dist = 0.0_f64;
    let mut sample_count = 1_usize;
    let mut termination_kind = if active {
        EpisodeTerminationKind::GlobalTimeCap
    } else {
        EpisodeTerminationKind::SteadyPoint
    };
    let mut settling_time_s: Option<Scalar> = None;

    if active || fixed_sample_cap.is_some() {
        let max_samples = fixed_sample_cap.unwrap_or(PRESET_COMPARE_MAX_SAMPLES);
        let mut detector = EndogenousDetector::default();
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
        if !use_endogenous || settling_time_s.is_none() && termination_kind != EpisodeTerminationKind::DepartedCutoff {
            for sample_idx in 1..max_samples {
                for _ in 0..substeps_per_sample {
                    sim.step_into(dt, &mut eval);
                }
                if !sim.flags.finite || sim.solver_failed {
                    termination_kind = EpisodeTerminationKind::Diverged;
                    break;
                }
                sim.capture_committed_with_dt_into(dt, &mut eval);
                write_telemetry_sample_into(&sim, &eval, (sample_idx + 1) as u64, 0, &mut rec);
                words.extend_from_slice(&rec);
                sample_count += 1;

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

    let duration_s = if sample_count > 1 {
        (sample_count - 1) as Scalar / 100.0
    } else {
        0.0
    };
    let summary = compute_maneuver_summary(&words, active.then_some(active_duration));
    let total_distance_m = if map_distance > 0.0 {
        map_distance
    } else {
        traj_dist
    };

    PresetCompareItem {
        id: entry.id.clone(),
        label: entry.label.clone(),
        sample_count,
        duration_s,
        termination_kind,
        settling_time_s,
        truncated_by_stop,
        total_distance_m,
        summary,
        words,
    }
}

pub fn run_preset_comparison(
    request: &PresetCompareRequest,
) -> Result<PresetCompareResult, PresetCompareError> {
    let step_hz = validate_request(request)?;
    let items = request
        .presets
        .iter()
        .map(|entry| {
            run_single_preset(
                entry,
                request.boundary,
                request.excitation.as_ref(),
                request.duration_s,
                step_hz,
            )
        })
        .collect();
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
    let step_hz = validate_request(request)?;
    let items: Vec<PresetCompareItem> = request
        .presets
        .par_iter()
        .map(|entry| {
            run_single_preset(
                entry,
                request.boundary,
                request.excitation.as_ref(),
                request.duration_s,
                step_hz,
            )
        })
        .collect();
    Ok(PresetCompareResult {
        stride: TELEMETRY_SAMPLE_SCALAR_COUNT,
        sample_hz: 100,
        step_hz,
        items,
    })
}

#[cfg(feature = "wire")]
pub fn parse_preset_comparison_request_lite(
    root: &JVal,
) -> Result<PresetCompareRequest, PresetCompareError> {
    let Some(presets_val) = root.get("presets").and_then(JVal::as_array) else {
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
        let id = item
            .get("id")
            .and_then(JVal::as_str)
            .map(String::from)
            .unwrap_or_else(|| alloc::format!("preset-{}", idx + 1));
        let label = item
            .get("label")
            .and_then(JVal::as_str)
            .map(String::from)
            .unwrap_or_else(|| id.clone());
        let input_val = item.get("input").unwrap_or(item);
        let input = wire::parse_physics_input_lite(input_val, "presets.input")
            .map_err(|e| PresetCompareError::bad_config(e.message))?;
        presets.push(PresetCompareEntry { id, label, input });
    }

    let boundary = match root.get("boundary") {
        None | Some(JVal::Null) => None,
        Some(v) => Some(
            wire::parse_boundary_lite(v, "boundary")
                .map_err(|e| PresetCompareError::bad_config(e.message))?,
        ),
    };

    let excitation = match root.get("excitation") {
        None | Some(JVal::Null) => None,
        Some(v) => Some(
            wire::parse_excitation_lite(v, "excitation")
                .map_err(|e| PresetCompareError::bad_config(e.message))?,
        ),
    };

    let duration_s = match root.get("durationS") {
        None | Some(JVal::Null) => None,
        Some(v) => match v.as_f64() {
            Some(d) => Some(d),
            None => {
                return Err(PresetCompareError::bad_config(
                    "durationS must be a finite number or null",
                ))
            }
        },
    };

    let step_hz = match root.get("stepHz") {
        None | Some(JVal::Null) => 500,
        Some(v) => match v.as_f64() {
            Some(hz) if hz == 500.0 || hz == 1000.0 || hz == 2000.0 => hz as u32,
            _ => {
                return Err(PresetCompareError::bad_config(
                    "stepHz must be 500, 1000, or 2000",
                ))
            }
        },
    };

    let seed = root
        .get("seed")
        .and_then(JVal::as_f64)
        .filter(|v| v.is_finite() && *v >= 0.0)
        .map_or(1_u64, |v| v as u64);

    Ok(PresetCompareRequest {
        presets,
        boundary,
        excitation,
        duration_s,
        step_hz,
        seed,
    })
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
