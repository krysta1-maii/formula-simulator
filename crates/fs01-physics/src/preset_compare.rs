//! Binary batch preset comparison runner (`run_preset_comparison`).
//!
//! Evaluates 1 shared excitation (`ExcitationProgramV1` or legacy `ExcitationSpec`) across
//! 1..=4 `RigConfigV3` tuning presets using the exact single-source 84-f64 telemetry packer
//! and `ManeuverSummary` builder. Native hosts with `feature = "rayon"` execute presets in
//! parallel via `rayon::par_iter`; both WASM and Tauri hosts serialize results into a
//! single 8-byte-aligned binary buffer (zero JSON float arrays).

extern crate alloc;

use alloc::{string::String, vec, vec::Vec};
use fs01_math::{scalar, Scalar};

#[cfg(feature = "rayon")]
use rayon::prelude::*;

use crate::{
    config::{ConditionV3, InputV3, RigConfigV3},
    dynamics::{Evaluation, Sim},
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
pub const PRESET_COMPARE_VERSION: u32 = 1;
pub const PRESET_COMPARE_MAX_PRESETS: usize = 4;
pub const PRESET_COMPARE_MAX_SAMPLES: usize = 6_000;

#[derive(Clone, Debug)]
pub struct PresetCompareEntry {
    pub id: String,
    pub label: String,
    pub config: RigConfigV3,
}

#[derive(Clone, Debug)]
pub struct PresetCompareRequest {
    pub presets: Vec<PresetCompareEntry>,
    pub condition: Option<ConditionV3>,
    pub input: InputV3,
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
    if let Some(program) = &req.input.program {
        if !program.is_valid() {
            return Err(PresetCompareError::bad_config(
                "input.program failed validation",
            ));
        }
    }
    Ok(req.step_hz)
}

fn run_single_preset(
    entry: &PresetCompareEntry,
    condition_override: Option<ConditionV3>,
    input: &InputV3,
    duration_override: Option<Scalar>,
    step_hz: u32,
) -> PresetCompareItem {
    let mut cfg = entry.config.clone();
    if let Some(cond) = condition_override {
        cfg.condition = cond;
    }
    let flat = cfg.to_flat_v08();
    // Steady-state trim at t = 0 runs cleanly BEFORE excitation/program installation.
    let mut sim = Sim::new(flat);
    sim.apply_input(input.clone());

    let (active_duration, default_total_duration, truncated_by_stop, map_distance) =
        if let Some(prog) = &sim.program {
            let truncated = prog
                .distance_map
                .as_ref()
                .is_some_and(|m| m.truncated_by_stop);
            let dist = prog
                .distance_map
                .as_ref()
                .map_or(0.0, |m| m.total_distance_m);
            (
                Some(prog.start_time + prog.active_duration_s),
                prog.start_time + prog.total_duration_s(),
                truncated,
                dist,
            )
        } else if let Some(exc) = &sim.excitation {
            (
                Some(exc.spec.start_time + exc.spec.duration),
                exc.spec.start_time
                    + exc.spec.duration
                    + crate::excitation::tail_duration(exc.spec.kind),
                false,
                0.0,
            )
        } else {
            (None, 4.0, false, 0.0)
        };

    let duration_s = scalar::clamp(
        duration_override.unwrap_or(default_total_duration),
        0.05,
        60.0,
    );
    let dt = 1.0 / f64::from(step_hz);
    let substeps_per_sample = (step_hz / 100) as usize;
    let total_intervals = ((duration_s * 100.0 + 0.5) as usize).min(PRESET_COMPARE_MAX_SAMPLES - 1);
    let sample_count = total_intervals + 1;

    let mut words = vec![0.0_f64; sample_count * TELEMETRY_SAMPLE_SCALAR_COUNT];
    let mut eval = Evaluation::default();
    let mut rec = [0.0_f64; TELEMETRY_SAMPLE_SCALAR_COUNT];

    // Capture initial sample (t = 0)
    sim.capture_committed_with_dt_into(dt, &mut eval);
    write_telemetry_sample_into(&sim, &eval, 1, 0, &mut rec);
    words[..TELEMETRY_SAMPLE_SCALAR_COUNT].copy_from_slice(&rec);

    let mut prev_x = sim.state.position.x;
    let mut prev_z = sim.state.position.z;
    let mut traj_dist = 0.0_f64;

    for sample_idx in 1..sample_count {
        for _ in 0..substeps_per_sample {
            sim.step_into(dt, &mut eval);
        }
        sim.capture_committed_with_dt_into(dt, &mut eval);
        write_telemetry_sample_into(&sim, &eval, (sample_idx + 1) as u64, 0, &mut rec);
        let off = sample_idx * TELEMETRY_SAMPLE_SCALAR_COUNT;
        words[off..off + TELEMETRY_SAMPLE_SCALAR_COUNT].copy_from_slice(&rec);

        if sim.state.position.x.is_finite() && sim.state.position.z.is_finite() {
            traj_dist +=
                scalar::js_hypot2(sim.state.position.x - prev_x, sim.state.position.z - prev_z);
            prev_x = sim.state.position.x;
            prev_z = sim.state.position.z;
        }
    }

    let summary = compute_maneuver_summary(&words, active_duration);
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
        truncated_by_stop,
        total_distance_m,
        summary,
        words,
    }
}

/// Sequential batch preset comparison (available on both `wasm32` and native targets).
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
                request.condition,
                &request.input,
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

/// Parallel batch preset comparison via `rayon::par_iter` (Tauri desktop native host).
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
                request.condition,
                &request.input,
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

/// Parses a `PresetCompareRequest` from JSON using the zero-serde wire parser.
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
        let cfg_val = item.get("config").unwrap_or(item);
        let outcome = wire::load_config_v3_lite(cfg_val)
            .map_err(|e| PresetCompareError::bad_config(e.message))?;
        presets.push(PresetCompareEntry {
            id,
            label,
            config: outcome.config,
        });
    }

    let condition = if let Some(cond_val) = root.get("condition") {
        if matches!(cond_val, JVal::Null) {
            None
        } else {
            let wrapper = vec![(String::from("condition"), cond_val.clone())];
            let patched = wire::apply_config_patch_lite(&RigConfigV3::default(), &JVal::Obj(wrapper))
                .map_err(|e| PresetCompareError::bad_config(e.message))?;
            Some(patched.config.condition)
        }
    } else {
        None
    };

    let input = if let Some(input_val) = root.get("input") {
        let outcome = wire::apply_input_patch_lite(&InputV3::default(), input_val, 0.0)
            .map_err(|e| PresetCompareError::bad_config(e.message))?;
        outcome.input
    } else if let Some(prog_val) = root.get("program") {
        let wrapper = vec![(String::from("program"), prog_val.clone())];
        let outcome = wire::apply_input_patch_lite(&InputV3::default(), &JVal::Obj(wrapper), 0.0)
            .map_err(|e| PresetCompareError::bad_config(e.message))?;
        outcome.input
    } else {
        presets[0].config.input.clone()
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
        condition,
        input,
        duration_s,
        step_hz,
        seed,
    })
}

/// Encodes a `PresetCompareResult` into a pure 8-byte-aligned little-endian binary payload.
///
/// Header (32 B, little-endian):
/// - `[0..4]`   magic = `b"FS01"`
/// - `[4..8]`   u32 `version = 1`
/// - `[8..12]`  u32 `preset_count`
/// - `[12..16]` u32 `stride = 84`
/// - `[16..20]` u32 `sample_hz = 100`
/// - `[20..24]` u32 `step_hz`
/// - `[24..28]` u32 `meta_json_len`
/// - `[28..32]` u32 `total_f64_words`
///
/// Followed by:
/// - `[32 .. 32 + meta_json_len]`: UTF-8 metadata JSON (summaries + offsets, ZERO float arrays)
/// - `0..7` zero padding bytes to 8-byte alignment
/// - `[aligned_offset ..]`: contiguous little-endian IEEE-754 `f64` words across all presets.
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
