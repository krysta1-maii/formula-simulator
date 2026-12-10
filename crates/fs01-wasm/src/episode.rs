use std::cell::RefCell;
use std::sync::atomic::{AtomicU32, Ordering};

use fs01_physics::{
    config::PhysicsInputV1,
    episode::{
        decode_replay_v6_to_episode_bundle_with_label, encode_episode_bundle_binary,
        export_episode_replay_v6, parse_episode_solve_request_lite, write_episode_job_step_json,
        EpisodeJob,
    },
    feasibility,
    frame_pack::FRAME_PAIR_SCALAR_COUNT,
    json_lite::{self, obj_get, JVal, JsonWriter},
    preset_compare,
    replay::{physics_input_hash_hex, MAX_SAFE_SEED},
    selftest,
    telemetry::{write_self_test_report_json, TELEMETRY_SAMPLE_SCALAR_COUNT},
    wire,
};

use crate::error::{validate_seed, validate_step_hz, ApiError, ApiResult};

const MAX_EPISODE_JOBS: usize = 32;

thread_local! {
    static EPISODE_JOBS: RefCell<Vec<(u32, Box<EpisodeJob>)>> = const { RefCell::new(Vec::new()) };
}

fn allocate_job_id() -> u32 {
    static NEXT_JOB_ID: AtomicU32 = AtomicU32::new(1);
    loop {
        let id = NEXT_JOB_ID.fetch_add(1, Ordering::Relaxed);
        if id != 0 {
            return id;
        }
    }
}

#[cold]
#[inline(never)]
fn borrow_err() -> ApiError {
    ApiError::msg("E_INTERNAL", "episode job registry borrow conflict")
}

#[cold]
#[inline(never)]
fn missing_job_err() -> ApiError {
    ApiError::msg("E_NOT_READY", "episode job handle is not active")
}

#[inline(never)]
pub fn evaluate_feasibility_and_slices(request_json: &str) -> ApiResult<String> {
    let val = json_lite::parse(request_json)?;
    let req = wire::parse_feasibility_eval_request_lite(&val)?;
    let report = feasibility::evaluate_feasibility_and_slices(&req);
    let mut w = JsonWriter::with_capacity(2048);
    wire::write_feasibility_report_json(&mut w, &report);
    Ok(w.finish())
}

#[inline(never)]
pub fn compute_input_hash(input_json: &str, step_hz: u32, seed: u64) -> ApiResult<String> {
    validate_step_hz(step_hz)?;
    validate_seed(seed)?;
    let val = json_lite::parse(input_json)?;
    let input = wire::parse_physics_input_lite(&val, "input")?;
    let normalized = PhysicsInputV1 {
        boundary: input.boundary.normalized(),
        ..input
    };
    Ok(physics_input_hash_hex(&normalized, step_hz, seed)?)
}

#[inline(never)]
pub fn create_episode_job(request_json: &str) -> ApiResult<u32> {
    let val = json_lite::parse(request_json)?;
    let req = parse_episode_solve_request_lite(&val)?;
    let job = Box::new(EpisodeJob::new(req)?);
    let mut job_opt = Some(job);
    EPISODE_JOBS.with(|cell| {
        let mut jobs = cell.try_borrow_mut().map_err(|_| borrow_err())?;
        if jobs.len() >= MAX_EPISODE_JOBS {
            return Err(ApiError::msg("E_BUSY", "too many active episode jobs"));
        }
        let mut id = allocate_job_id();
        while jobs.iter().any(|(existing, _)| *existing == id) {
            id = allocate_job_id();
        }
        if let Some(j) = job_opt.take() {
            jobs.push((id, j));
        }
        Ok(id)
    })
}

#[inline(never)]
pub(crate) fn step_episode_job_selected<F>(
    job_id: u32,
    chunk_samples: usize,
    copy_frames: bool,
    copy_telemetry: bool,
    mut on_slices: F,
) -> ApiResult<String>
where
    F: FnMut(&[f64], &[f64]),
{
    let mut frames_buf = Vec::new();
    let mut telemetry_buf = Vec::new();
    let mut has_chunk = false;
    let step = EPISODE_JOBS.with(|cell| {
        let mut jobs = cell.try_borrow_mut().map_err(|_| borrow_err())?;
        let Some((_, job)) = jobs.iter_mut().find(|(id, _)| *id == job_id) else {
            return Err(missing_job_err());
        };
        Ok(job.step_chunk_with(chunk_samples, |frames, telemetry| {
            has_chunk = true;
            if copy_frames && !frames.is_empty() {
                frames_buf.extend_from_slice(frames);
            }
            if copy_telemetry && !telemetry.is_empty() {
                telemetry_buf.extend_from_slice(telemetry);
            }
        }))
    })?;
    if has_chunk {
        on_slices(&frames_buf, &telemetry_buf);
    }
    let mut w = JsonWriter::with_capacity(256);
    write_episode_job_step_json(&mut w, &step);
    Ok(w.finish())
}

#[inline(never)]
pub fn step_episode_job_with<F>(
    job_id: u32,
    chunk_samples: usize,
    on_slices: F,
) -> ApiResult<String>
where
    F: FnMut(&[f64], &[f64]),
{
    step_episode_job_selected(job_id, chunk_samples, true, true, on_slices)
}

#[inline(never)]
pub fn step_episode_job_into(
    job_id: u32,
    chunk_samples: usize,
    mut out_frames: Option<&mut [f64]>,
    mut out_telemetry: Option<&mut [f64]>,
) -> ApiResult<String> {
    let frames_cap = out_frames
        .as_ref()
        .map_or(usize::MAX, |s| s.len() / FRAME_PAIR_SCALAR_COUNT);
    let tel_cap = out_telemetry
        .as_ref()
        .map_or(usize::MAX, |s| s.len() / TELEMETRY_SAMPLE_SCALAR_COUNT);
    if out_frames.is_some() && frames_cap == 0 && chunk_samples > 0 {
        return Err(ApiError::bad_message(
            "out_frames buffer must hold at least one 174-f64 frame",
        ));
    }
    if out_telemetry.is_some() && tel_cap == 0 && chunk_samples > 0 {
        return Err(ApiError::bad_message(
            "out_telemetry buffer must hold at least one 84-f64 sample",
        ));
    }
    let effective = chunk_samples.min(frames_cap).min(tel_cap);
    step_episode_job_selected(
        job_id,
        effective,
        out_frames.is_some(),
        out_telemetry.is_some(),
        |frames, telemetry| {
            if let Some(dst) = out_frames.as_deref_mut() {
                dst[..frames.len()].copy_from_slice(frames);
            }
            if let Some(dst) = out_telemetry.as_deref_mut() {
                dst[..telemetry.len()].copy_from_slice(telemetry);
            }
        },
    )
}

#[inline(never)]
pub fn finish_episode_job(job_id: u32) -> ApiResult<Vec<u8>> {
    let job = EPISODE_JOBS.with(|cell| {
        let mut jobs = cell.try_borrow_mut().map_err(|_| borrow_err())?;
        let Some(pos) = jobs.iter().position(|(id, _)| *id == job_id) else {
            return Err(missing_job_err());
        };
        Ok(jobs.swap_remove(pos).1)
    })?;
    let bundle = job.finish();
    Ok(encode_episode_bundle_binary(&bundle))
}

#[inline(never)]
pub fn cancel_episode_job(job_id: u32) -> bool {
    EPISODE_JOBS.with(|cell| {
        let Ok(mut jobs) = cell.try_borrow_mut() else {
            return false;
        };
        if let Some(pos) = jobs.iter().position(|(id, _)| *id == job_id) {
            jobs.swap_remove(pos);
            true
        } else {
            false
        }
    })
}

fn check_allowed_keys(obj: &[(String, JVal)], allowed: &[&str], scope: &str) -> ApiResult<()> {
    for (k, _) in obj {
        if matches!(k.as_str(), "__proto__" | "constructor" | "prototype") {
            return Err(ApiError::bad_config(format!(
                "{scope}: forbidden key `{k}`"
            )));
        }
        if !allowed.contains(&k.as_str()) {
            return Err(ApiError::bad_config(format!(
                "{scope}: unknown field `{k}`"
            )));
        }
    }
    Ok(())
}

fn parse_opt_step_hz(obj: &[(String, JVal)], default: u32) -> ApiResult<u32> {
    match obj_get(obj, "stepHz") {
        None | Some(JVal::Null) => Ok(default),
        Some(v) => match v.as_u64() {
            Some(hz) if matches!(hz, 500 | 1000 | 2000) => Ok(hz as u32),
            _ => Err(ApiError::bad_config("stepHz must be 500, 1000, or 2000")),
        },
    }
}

fn parse_opt_seed(obj: &[(String, JVal)], default: u64) -> ApiResult<u64> {
    match obj_get(obj, "seed") {
        None | Some(JVal::Null) => Ok(default),
        Some(v) => v
            .as_u64()
            .filter(|&s| s <= MAX_SAFE_SEED)
            .ok_or_else(|| ApiError::bad_config("seed must be an integer in [0, 2^53-1]")),
    }
}

#[inline(never)]
pub fn export_episode_replay(request_json: &str) -> ApiResult<Vec<u8>> {
    let val = json_lite::parse(request_json)?;
    let obj = val
        .as_object()
        .ok_or_else(|| ApiError::bad_config("exportReplay request must be a JSON object"))?;
    check_allowed_keys(
        obj,
        &[
            "input",
            "stepHz",
            "seed",
            "format",
            "compression",
            "appVersion",
            "createdAt",
        ],
        "exportReplay",
    )?;
    let input_val = obj_get(obj, "input")
        .ok_or_else(|| ApiError::bad_config("exportReplay requires `input`"))?;
    let input = wire::parse_physics_input_lite(input_val, "exportReplay.input")?;
    let step_hz = parse_opt_step_hz(obj, 500)?;
    let seed = parse_opt_seed(obj, 0)?;
    if let Some(fmt_val) = obj_get(obj, "format") {
        let fmt = fmt_val
            .as_str()
            .ok_or_else(|| ApiError::bad_config("exportReplay.format must be a string"))?;
        if fmt != "fs01replay" {
            return Err(ApiError::bad_config(
                "exportReplay binary container requires format `fs01replay`",
            ));
        }
    }
    if let Some(comp_val) = obj_get(obj, "compression") {
        let comp = comp_val
            .as_str()
            .ok_or_else(|| ApiError::bad_config("exportReplay.compression must be a string"))?;
        if comp == "gzip" {
            return Err(ApiError::msg(
                "E_UNSUPPORTED",
                "WASM replay exporter emits uncompressed FS01RPL6 containers; compress with gzip in host",
            ));
        }
        if comp != "none" {
            return Err(ApiError::bad_config(
                "exportReplay.compression must be `none`",
            ));
        }
    }
    let app_version = match obj_get(obj, "appVersion") {
        None | Some(JVal::Null) => env!("CARGO_PKG_VERSION"),
        Some(v) => v
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ApiError::bad_config("exportReplay.appVersion must be non-empty"))?,
    };
    let created_at = match obj_get(obj, "createdAt") {
        None | Some(JVal::Null) => "1970-01-01T00:00:00.000Z",
        Some(v) => v
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ApiError::bad_config("exportReplay.createdAt must be non-empty"))?,
    };
    let exported = export_episode_replay_v6(&input, step_hz, seed, app_version, created_at)?;
    Ok(exported.bytes)
}

#[inline(never)]
pub fn decode_replay_to_episode_bundle(
    bytes: &[u8],
    episode_epoch: u64,
    file_name: Option<&str>,
) -> ApiResult<Vec<u8>> {
    validate_seed(episode_epoch)?;
    Ok(decode_replay_v6_to_episode_bundle_with_label(
        bytes,
        episode_epoch,
        file_name,
    )?)
}

#[inline(never)]
pub fn run_self_tests(input_json: &str, step_hz: u32, seed: u64) -> ApiResult<String> {
    validate_step_hz(step_hz)?;
    validate_seed(seed)?;
    let root = json_lite::parse(input_json)?;
    let (input, eff_step_hz, eff_seed) = if let Some(obj) = root.as_object() {
        if let Some(inner) = obj_get(obj, "input") {
            check_allowed_keys(obj, &["input", "stepHz", "seed"], "selfTests")?;
            let hz = parse_opt_step_hz(obj, step_hz)?;
            let s = parse_opt_seed(obj, seed)?;
            (wire::parse_physics_input_lite(inner, "selfTests.input")?, hz, s)
        } else {
            (wire::parse_physics_input_lite(&root, "input")?, step_hz, seed)
        }
    } else {
        return Err(ApiError::bad_config("selfTests input must be a JSON object"));
    };
    let normalized = PhysicsInputV1 {
        boundary: input.boundary.normalized(),
        ..input
    };
    let input_hash = physics_input_hash_hex(&normalized, eff_step_hz, eff_seed)?;
    let report = selftest::run_all(&normalized);
    let mut w = JsonWriter::with_capacity(2048);
    write_self_test_report_json(&mut w, &input_hash, &report);
    Ok(w.finish())
}

#[inline(never)]
pub fn run_preset_comparison(request_json: &str) -> ApiResult<Vec<u8>> {
    let val = json_lite::parse(request_json)?;
    let req = preset_compare::parse_preset_comparison_request_lite(&val)?;
    #[cfg(target_arch = "wasm32")]
    let res = preset_compare::run_preset_comparison(&req)?;
    #[cfg(not(target_arch = "wasm32"))]
    let res = preset_compare::run_preset_comparison_parallel(&req)?;
    Ok(preset_compare::encode_preset_comparison_binary(&res))
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;

    fn parse_fs02_meta_and_telemetry(fs02: &[u8]) -> (Value, Vec<f64>) {
        assert_eq!(&fs02[..4], b"FS02");
        assert_eq!(u32::from_le_bytes(fs02[4..8].try_into().unwrap()), 2);
        let meta_len = u32::from_le_bytes(fs02[32..36].try_into().unwrap()) as usize;
        let payload_off = u32::from_le_bytes(fs02[36..40].try_into().unwrap()) as usize;
        assert_eq!(payload_off % 8, 0);
        let meta: Value = serde_json::from_slice(&fs02[48..48 + meta_len]).unwrap();
        let sample_count = meta["tracks"][0]["sampleCount"].as_u64().unwrap() as usize;
        let tel_word_off = meta["tracks"][0]["telemetryWordOffset"].as_u64().unwrap() as usize;
        let start = payload_off + tel_word_off * 8;
        let total_words = sample_count * TELEMETRY_SAMPLE_SCALAR_COUNT;
        let mut words = Vec::with_capacity(total_words);
        for i in 0..total_words {
            let b = &fs02[start + i * 8..start + i * 8 + 8];
            words.push(f64::from_le_bytes(b.try_into().unwrap()));
        }
        (meta, words)
    }

    #[test]
    fn feasibility_and_slices_reports_feasible_and_malformed_geometry() {
        let ok_req = json!({
            "input": {},
            "parameterRanges": [
                { "path": "setup.torsionRateF", "min": 600.0, "max": 3200.0 },
                { "path": "boundary.speedKph", "min": 0.0, "max": 320.0 }
            ]
        })
        .to_string();
        let ok_val: Value =
            serde_json::from_str(&evaluate_feasibility_and_slices(&ok_req).unwrap()).unwrap();
        assert_eq!(ok_val["feasible"], true);
        assert_eq!(ok_val["violations"].as_array().unwrap().len(), 0);
        assert_eq!(ok_val["slices"].as_array().unwrap().len(), 2);
        assert!(!ok_val["slices"][0]["intervals"].as_array().unwrap().is_empty());

        let bad_req = json!({
            "input": {
                "vehicle": {
                    "frontSuspension": { "lowerFrontLen": 0.05 }
                }
            },
            "parameterRanges": [
                { "path": "vehicle.frontSuspension.lowerFrontLen", "min": 0.05, "max": 0.90 }
            ]
        })
        .to_string();
        let bad_val: Value =
            serde_json::from_str(&evaluate_feasibility_and_slices(&bad_req).unwrap()).unwrap();
        assert_eq!(bad_val["feasible"], false);
        assert!(!bad_val["violations"].as_array().unwrap().is_empty());
        assert_eq!(bad_val["slices"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn chunked_multi_track_episode_and_cancel_emit_fs02_v2() {
        let req = json!({
            "episodeEpoch": 5,
            "tracks": [
                { "id": "soft", "label": "Soft", "vehicle": {}, "setup": { "torsionRateF": 1100.0 } },
                { "id": "stiff", "label": "Stiff", "vehicle": {}, "setup": { "torsionRateF": 2000.0 } }
            ],
            "boundary": { "speedKph": 160.0, "targetLatG": 0.0, "slopeDeg": 0.0, "bankDeg": 0.0, "surfaceGrip": 1.4, "speedHold": true },
            "excitation": {
                "domain": "time_t",
                "span": 0.35,
                "road": {
                    "dispatchMode": "all",
                    "corners": [
                        { "keyframes": [{ "x": 0.05, "y": 0.0 }, { "x": 0.25, "y": 0.0 }], "segments": [{ "kind": "bump", "amplitude": 18.0 }], "clampOutside": false },
                        { "keyframes": [{ "x": 0.05, "y": 0.0 }, { "x": 0.25, "y": 0.0 }], "segments": [{ "kind": "bump", "amplitude": 18.0 }], "clampOutside": false },
                        { "keyframes": [{ "x": 0.05, "y": 0.0 }, { "x": 0.25, "y": 0.0 }], "segments": [{ "kind": "bump", "amplitude": 18.0 }], "clampOutside": false },
                        { "keyframes": [{ "x": 0.05, "y": 0.0 }, { "x": 0.25, "y": 0.0 }], "segments": [{ "kind": "bump", "amplitude": 18.0 }], "clampOutside": false }
                    ]
                },
                "grip": null,
                "aero": null,
                "driver": null
            },
            "stepHz": 500,
            "seed": 0,
            "chunkSamples": 24
        })
        .to_string();

        let job_to_cancel = create_episode_job(&req).unwrap();
        assert!(cancel_episode_job(job_to_cancel));
        assert!(!cancel_episode_job(job_to_cancel));
        assert_eq!(finish_episode_job(job_to_cancel).unwrap_err().code, "E_NOT_READY");

        let job_id = create_episode_job(&req).unwrap();
        let mut frames = vec![0.0_f64; 24 * FRAME_PAIR_SCALAR_COUNT];
        let mut tel = vec![0.0_f64; 24 * TELEMETRY_SAMPLE_SCALAR_COUNT];
        let mut done = false;
        while !done {
            let step_json =
                step_episode_job_into(job_id, 24, Some(&mut frames), Some(&mut tel)).unwrap();
            let step: Value = serde_json::from_str(&step_json).unwrap();
            done = step["done"].as_bool().unwrap();
        }
        let bytes = finish_episode_job(job_id).unwrap();
        assert_eq!(&bytes[0..4], b"FS02");
        assert_eq!(u32::from_le_bytes(bytes[4..8].try_into().unwrap()), 2);
        assert_eq!(u32::from_le_bytes(bytes[8..12].try_into().unwrap()), 2);
        assert_eq!(u32::from_le_bytes(bytes[28..32].try_into().unwrap()), 1);
        let (meta, _) = parse_fs02_meta_and_telemetry(&bytes);
        assert_eq!(meta["tracks"][0]["sampleCount"], meta["tracks"][1]["sampleCount"]);
        assert!(meta["tracks"][0]["geometrySnapshot"]["corners"].as_array().unwrap().len() == 4);
        assert!(meta["tracks"][0]["terminationKind"].is_string());
    }

    #[test]
    fn replay_v6_export_and_decode_roundtrip_matches_episode_job_bitwise() {
        let input_json = json!({
            "vehicle": {},
            "setup": { "torsionRateF": 1650.0, "arbRateF": 520.0 },
            "boundary": { "speedKph": 150.0, "targetLatG": 0.0, "slopeDeg": 0.0, "bankDeg": 0.0, "surfaceGrip": 1.4, "speedHold": true },
            "excitation": {
                "domain": "time_t",
                "span": 0.3,
                "road": {
                    "dispatchMode": "all",
                    "corners": [
                        { "keyframes": [{ "x": 0.05, "y": 0.0 }, { "x": 0.25, "y": 0.0 }], "segments": [{ "kind": "bump", "amplitude": 16.0 }], "clampOutside": false },
                        { "keyframes": [{ "x": 0.05, "y": 0.0 }, { "x": 0.25, "y": 0.0 }], "segments": [{ "kind": "bump", "amplitude": 16.0 }], "clampOutside": false },
                        { "keyframes": [{ "x": 0.05, "y": 0.0 }, { "x": 0.25, "y": 0.0 }], "segments": [{ "kind": "bump", "amplitude": 16.0 }], "clampOutside": false },
                        { "keyframes": [{ "x": 0.05, "y": 0.0 }, { "x": 0.25, "y": 0.0 }], "segments": [{ "kind": "bump", "amplitude": 16.0 }], "clampOutside": false }
                    ]
                },
                "grip": null,
                "aero": null,
                "driver": null
            }
        });

        let solve_req = json!({
            "episodeEpoch": 1,
            "tracks": [{ "id": "main", "label": "Main", "vehicle": input_json["vehicle"], "setup": input_json["setup"] }],
            "boundary": input_json["boundary"],
            "excitation": input_json["excitation"],
            "stepHz": 500,
            "seed": 7,
            "chunkSamples": 64
        })
        .to_string();
        let job_id = create_episode_job(&solve_req).unwrap();
        let solved_fs02 = finish_episode_job(job_id).unwrap();
        let (solved_meta, solved_tel) = parse_fs02_meta_and_telemetry(&solved_fs02);

        let export_req = json!({
            "input": input_json,
            "stepHz": 500,
            "seed": 7,
            "format": "fs01replay",
            "compression": "none",
            "appVersion": "0.11.0",
            "createdAt": "2026-12-09T00:00:00.000Z"
        })
        .to_string();
        let replay_bytes = export_episode_replay(&export_req).unwrap();
        assert_eq!(&replay_bytes[..8], b"FS01RPL6");

        let imported_fs02 =
            decode_replay_to_episode_bundle(&replay_bytes, 99, Some("lap-v11.fs01replay"))
                .unwrap();
        let (imported_meta, imported_tel) = parse_fs02_meta_and_telemetry(&imported_fs02);
        assert_eq!(imported_meta["episodeEpoch"], 99);
        assert_eq!(imported_meta["sourceKind"], "imported-file");
        assert_eq!(imported_meta["tracks"][0]["label"], "lap-v11.fs01replay");
        assert_eq!(
            imported_meta["tracks"][0]["sampleCount"],
            solved_meta["tracks"][0]["sampleCount"]
        );
        assert_eq!(
            imported_meta["tracks"][0]["terminationKind"],
            solved_meta["tracks"][0]["terminationKind"]
        );
        assert_eq!(
            imported_meta["tracks"][0]["geometrySnapshot"]["inputSnapshot"]["setup"]["torsionRateF"],
            1650.0
        );
        assert_eq!(solved_tel.len(), imported_tel.len());
        for (idx, (a, b)) in solved_tel.iter().zip(imported_tel.iter()).enumerate() {
            assert_eq!(a.to_bits(), b.to_bits(), "telemetry word mismatch at {idx}");
        }
    }

    #[test]
    fn self_tests_and_input_hash_match_v011_contract() {
        let hash_a = compute_input_hash("{}", 500, 0).unwrap();
        let hash_b = compute_input_hash("{}", 500, 0).unwrap();
        assert_eq!(hash_a, hash_b);
        assert_eq!(hash_a.len(), 64);

        let direct: Value =
            serde_json::from_str(&run_self_tests("{}", 500, 0).unwrap()).unwrap();
        assert_eq!(direct["inputHash"], hash_a);
        assert_eq!(direct["total"], 30);
        assert_eq!(direct["passed"], 30);
        assert_eq!(direct["allPass"], true);

        let wrapped: Value =
            serde_json::from_str(&run_self_tests(r#"{"input":{}}"#, 500, 0).unwrap()).unwrap();
        assert_eq!(wrapped["inputHash"], hash_a);
        assert_eq!(wrapped["allPass"], true);
    }

    #[test]
    fn preset_comparison_emits_fs01_v2_binary() {
        let req = json!({
            "presets": [
                { "id": "soft", "label": "Soft", "input": { "setup": { "torsionRateF": 1100.0 } } },
                { "id": "stiff", "label": "Stiff", "input": { "setup": { "torsionRateF": 2000.0 } } }
            ],
            "boundary": { "speedKph": 140.0, "speedHold": true },
            "excitation": {
                "domain": "time_t",
                "span": 0.25,
                "road": null,
                "grip": null,
                "aero": null,
                "driver": null
            },
            "stepHz": 500,
            "seed": 0
        })
        .to_string();
        let bytes = run_preset_comparison(&req).unwrap();
        assert_eq!(&bytes[0..4], b"FS01");
        assert_eq!(u32::from_le_bytes(bytes[4..8].try_into().unwrap()), 2);
        assert_eq!(u32::from_le_bytes(bytes[8..12].try_into().unwrap()), 2);
        assert_eq!(u32::from_le_bytes(bytes[12..16].try_into().unwrap()), 84);
    }

    #[test]
    fn export_replay_rejects_gzip_and_episode_jobs_table_is_capped() {
        let gzip_req = json!({
            "input": {},
            "stepHz": 500,
            "seed": 0,
            "format": "fs01replay",
            "compression": "gzip"
        })
        .to_string();
        assert_eq!(
            export_episode_replay(&gzip_req).unwrap_err().code,
            "E_UNSUPPORTED"
        );

        let job_req = json!({
            "episodeEpoch": 1,
            "tracks": [{ "id": "main", "label": "Main", "vehicle": {}, "setup": {} }],
            "boundary": { "speedKph": 120.0, "targetLatG": 0.0, "slopeDeg": 0.0, "bankDeg": 0.0, "surfaceGrip": 1.4, "speedHold": true },
            "excitation": null,
            "stepHz": 500,
            "seed": 0,
            "chunkSamples": 64
        })
        .to_string();
        let mut ids = Vec::new();
        for _ in 0..MAX_EPISODE_JOBS {
            ids.push(create_episode_job(&job_req).unwrap());
        }
        assert_eq!(create_episode_job(&job_req).unwrap_err().code, "E_BUSY");
        assert!(cancel_episode_job(ids.pop().unwrap()));
        ids.push(create_episode_job(&job_req).unwrap());
        for id in ids {
            assert!(cancel_episode_job(id));
        }

        let tricky = JVal::Obj(vec![("k\"1\\2\n".to_owned(), JVal::Uint(7))]);
        let mut w = JsonWriter::new();
        w.val(&tricky);
        let parsed = json_lite::parse(&w.finish()).unwrap();
        assert_eq!(parsed, tricky);
    }

    #[test]
    fn step_episode_job_decouples_refcell_borrow_and_validates_safe_integers() {
        use crate::error::{
            checked_opt_step_hz, checked_safe_u32, MAX_SAFE_INTEGER, MAX_SAFE_SEED,
        };

        assert_eq!(MAX_SAFE_INTEGER, (1_u64 << 53) - 1);
        assert_eq!(MAX_SAFE_INTEGER, 9_007_199_254_740_991);
        assert_eq!(MAX_SAFE_SEED, MAX_SAFE_INTEGER);

        assert_eq!(checked_opt_step_hz(None).unwrap(), 500);
        assert_eq!(checked_opt_step_hz(Some(1000.0)).unwrap(), 1000);
        assert_eq!(checked_opt_step_hz(Some(2000.0)).unwrap(), 2000);
        assert_eq!(checked_opt_step_hz(Some(500.5)).unwrap_err().code, "E_BAD_CONFIG");
        assert_eq!(checked_opt_step_hz(Some(f64::NAN)).unwrap_err().code, "E_BAD_CONFIG");
        assert_eq!(checked_opt_step_hz(Some(-500.0)).unwrap_err().code, "E_BAD_CONFIG");
        assert_eq!(
            checked_opt_step_hz(Some(((1_u64 << 32) + 500) as f64))
                .unwrap_err()
                .code,
            "E_BAD_CONFIG"
        );
        assert_eq!(
            checked_opt_step_hz(Some((1_u64 << 53) as f64))
                .unwrap_err()
                .code,
            "E_BAD_CONFIG"
        );

        assert_eq!(checked_safe_u32(0.0, "chunkSamples").unwrap(), 0);
        assert_eq!(checked_safe_u32(64.0, "chunkSamples").unwrap(), 64);
        assert_eq!(
            checked_safe_u32(-1.0, "chunkSamples").unwrap_err().code,
            "E_BAD_CONFIG"
        );
        assert_eq!(
            checked_safe_u32(1.5, "chunkSamples").unwrap_err().code,
            "E_BAD_CONFIG"
        );
        assert_eq!(
            checked_safe_u32(f64::NAN, "chunkSamples").unwrap_err().code,
            "E_BAD_CONFIG"
        );
        assert_eq!(
            checked_safe_u32((u64::from(u32::MAX) + 1) as f64, "chunkSamples")
                .unwrap_err()
                .code,
            "E_BAD_CONFIG"
        );
        assert_eq!(
            checked_safe_u32((1_u64 << 53) as f64, "chunkSamples")
                .unwrap_err()
                .code,
            "E_BAD_CONFIG"
        );

        let job_req = json!({
            "episodeEpoch": 11,
            "tracks": [{ "id": "main", "label": "Main", "vehicle": {}, "setup": {} }],
            "boundary": { "speedKph": 120.0, "targetLatG": 0.0, "slopeDeg": 0.0, "bankDeg": 0.0, "surfaceGrip": 1.4, "speedHold": true },
            "excitation": null,
            "stepHz": 500,
            "seed": 0,
            "chunkSamples": 1
        })
        .to_string();

        let reentrant_job = create_episode_job(&job_req).unwrap();
        let mut saw_slices = false;
        let mut reentered_cancel = false;
        let _ = step_episode_job_with(reentrant_job, 1, |frames, telemetry| {
            saw_slices = !frames.is_empty() && !telemetry.is_empty();
            reentered_cancel = cancel_episode_job(reentrant_job);
        })
        .unwrap();
        assert!(saw_slices);
        assert!(reentered_cancel);

        let panicking_job = create_episode_job(&job_req).unwrap();
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _ = step_episode_job_with(panicking_job, 1, |_, _| {
                panic!("simulated js callback failure");
            });
        }));
        assert!(panicked.is_err());
        assert!(cancel_episode_job(panicking_job));
    }
}
