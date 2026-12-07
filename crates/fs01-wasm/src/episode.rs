//! Chunked `EpisodeJob` registry, `.fs01replay -> FS02` converter, and lock-free self-test entrypoints.
//!
//! All state here is completely decoupled from `SimInstance` and its legacy `ReplayState` lock.

use std::cell::RefCell;
use std::sync::atomic::{AtomicU32, Ordering};

use fs01_math::scalar;
use fs01_physics::{
    config::{ConditionV3, InputV3, RigConfigV3},
    episode::{
        encode_episode_bundle_binary, parse_episode_solve_request_lite,
        write_episode_job_step_json, EpisodeBundle, EpisodeJob, EpisodeMode, EpisodeSourceKind,
        EpisodeTrackResult, TrackGeometrySnapshot, EPISODE_BUNDLE_SAMPLE_HZ,
    },
    frame_pack::{write_frame_pair_words_into, FRAME_PAIR_SCALAR_COUNT},
    json_lite::{self, obj_get, JVal, JsonWriter},
    replay::{
        physics_config_hash, ExperimentIdentity, ReplayRecorder, RevisionToken,
        EPISODE_REPLAY_MAX_SAMPLES, MAX_SAFE_SEED,
    },
    telemetry::{
        compute_maneuver_summary, write_self_test_report_json, write_static_features_json,
        write_telemetry_sample_into, TELEMETRY_SAMPLE_SCALAR_COUNT,
    },
    wire,
};

use crate::{
    instance::{hash_hex, new_boxed_eval, new_boxed_sim, ApiError, ApiResult, MAX_SAFE_INTEGER},
    replay_codec,
};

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

/// Creates a chunked multi-track episode solve job from `EpisodeSolveRequest` JSON.
#[inline(never)]
pub fn create_episode_job(request_json: &str) -> ApiResult<u32> {
    let val = json_lite::parse(request_json)
        .map_err(|e| ApiError::new("E_BAD_MESSAGE", e.message))?;
    let req = parse_episode_solve_request_lite(&val)
        .map_err(|e| ApiError::new(e.code, e.message))?;
    let job = Box::new(EpisodeJob::new(req).map_err(|e| ApiError::new(e.code, e.message))?);
    let mut job_opt = Some(job);
    EPISODE_JOBS.with(|cell| {
        let mut jobs = cell.try_borrow_mut().map_err(|_| borrow_err())?;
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

/// Steps an active episode job by up to `chunk_samples` 100 Hz samples, invoking `on_slices`
/// with the newly solved `(frames, telemetry)` slices and returning compact `EpisodeJobStep` JSON.
#[inline(never)]
pub fn step_episode_job_with<F>(
    job_id: u32,
    chunk_samples: usize,
    on_slices: F,
) -> ApiResult<String>
where
    F: FnMut(&[f64], &[f64]),
{
    let step = EPISODE_JOBS.with(|cell| {
        let mut jobs = cell.try_borrow_mut().map_err(|_| borrow_err())?;
        let Some((_, job)) = jobs.iter_mut().find(|(id, _)| *id == job_id) else {
            return Err(missing_job_err());
        };
        Ok(job.step_chunk_with(chunk_samples, on_slices))
    })?;
    let mut w = JsonWriter::with_capacity(256);
    write_episode_job_step_json(&mut w, &step);
    Ok(w.finish())
}

/// Steps an active episode job into optional caller-owned frame and telemetry slices.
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
        return Err(ApiError::msg(
            "E_BAD_MESSAGE",
            "out_frames buffer must hold at least one 174-f64 frame",
        ));
    }
    if out_telemetry.is_some() && tel_cap == 0 && chunk_samples > 0 {
        return Err(ApiError::msg(
            "E_BAD_MESSAGE",
            "out_telemetry buffer must hold at least one 84-f64 sample",
        ));
    }
    let effective = chunk_samples.min(frames_cap).min(tel_cap);
    step_episode_job_with(job_id, effective, |frames, telemetry| {
        if let Some(dst) = out_frames.as_deref_mut() {
            dst[..frames.len()].copy_from_slice(frames);
        }
        if let Some(dst) = out_telemetry.as_deref_mut() {
            dst[..telemetry.len()].copy_from_slice(telemetry);
        }
    })
}

/// Consumes an episode job, finalizes any remaining samples, and returns raw `FS02` binary bytes.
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

/// Immediately drops an in-flight episode job and frees all backing buffers.
#[inline(never)]
pub fn cancel_episode_job(job_id: u32) -> bool {
    EPISODE_JOBS
        .with(|cell| {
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

/// Decodes a validated `.fs01replay` (`FS01RPL5` CBOR) payload directly into a read-only
/// `FS02` `EpisodeBundleV1` binary container with `sourceKind = "imported-file"` and
/// `geometrySnapshot.configSnapshot` populated for clone-to-editable workflows.
#[inline(never)]
pub fn decode_replay_to_episode_bundle(
    bytes: &[u8],
    episode_epoch: u64,
    file_name: Option<&str>,
) -> ApiResult<Vec<u8>> {
    if episode_epoch > MAX_SAFE_INTEGER {
        return Err(ApiError::msg(
            "E_BAD_CONFIG",
            "episodeEpoch must be an ECMAScript safe non-negative integer",
        ));
    }

    let mut file = replay_codec::decode_replay_file(bytes, None, None)?;
    let sample_count = file.samples.len();
    let dt = 1.0 / f64::from(file.identity.step_hz);

    let mut static_w = JsonWriter::with_capacity(2048);
    write_static_features_json(&mut static_w, &file.scratch_sim);
    let static_features_json = Some(static_w.finish());

    let mut frames_f64 = Vec::with_capacity(sample_count * FRAME_PAIR_SCALAR_COUNT);
    let mut telemetry_f64 = Vec::with_capacity(sample_count * TELEMETRY_SAMPLE_SCALAR_COUNT);
    let mut eval_box = new_boxed_eval();
    let mut frame_buf = [0.0_f64; FRAME_PAIR_SCALAR_COUNT];
    let mut tel_buf = [0.0_f64; TELEMETRY_SAMPLE_SCALAR_COUNT];

    let mut exc_active_dur: Option<f64> = None;
    let mut truncated_by_stop = false;
    let mut truncated_distance_m: Option<f64> = None;

    for (idx, sample) in file.samples.iter().enumerate() {
        if exc_active_dur.is_none() {
            if let Some(exc) = sample.snapshot.excitation {
                exc_active_dur = Some(scalar::js_max(0.0, exc.spec.start_time + exc.spec.duration));
            } else if let Some(prog) = sample.snapshot.program.as_ref() {
                exc_active_dur = Some(scalar::js_max(0.0, prog.start_time + prog.active_duration_s));
                if let Some(map) = prog.distance_map.as_ref() {
                    if map.truncated_by_stop {
                        truncated_by_stop = true;
                        truncated_distance_m = Some(scalar::js_max(0.0, map.total_distance_m));
                    }
                }
            }
        }
        sample.snapshot.restore_fields_into(&mut file.scratch_sim);
        file.scratch_sim.scheduler.running = false;
        file.scratch_sim
            .capture_committed_with_dt_into(dt, &mut eval_box);

        let frame_seq = (idx + 1) as u64;
        write_frame_pair_words_into(
            &file.scratch_sim,
            &eval_box,
            frame_seq,
            sample.snapshot.revisions,
            true,
            &mut frame_buf,
        );
        write_telemetry_sample_into(
            &file.scratch_sim,
            &eval_box,
            frame_seq,
            sample.segment,
            &mut tel_buf,
        );
        frames_f64.extend_from_slice(&frame_buf);
        telemetry_f64.extend_from_slice(&tel_buf);
    }

    let mode = if sample_count <= 1 {
        EpisodeMode::SteadyTrim
    } else {
        EpisodeMode::Dynamic
    };
    let total_duration_s = if sample_count <= 1 {
        0.0
    } else {
        (sample_count - 1) as f64 / f64::from(EPISODE_BUNDLE_SAMPLE_HZ)
    };
    let active_duration_s = if sample_count <= 1 {
        0.0
    } else {
        let raw_active = exc_active_dur
            .or_else(|| {
                file.initial_input
                    .excitation
                    .map(|e| scalar::js_max(0.0, e.start_time + e.duration))
            })
            .unwrap_or(total_duration_s);
        scalar::clamp(raw_active, 0.0, total_duration_s)
    };

    let summary = compute_maneuver_summary(
        &telemetry_f64,
        if sample_count > 1 {
            Some(active_duration_s)
        } else {
            None
        },
    );

    let label = file_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Imported Replay");

    let geometry_snapshot = TrackGeometrySnapshot::from_config(
        file.config.spec,
        file.config.setup,
        file.config.condition,
        Some(file.initial_input),
        true,
    );

    let bundle = EpisodeBundle {
        episode_epoch,
        mode,
        source_kind: EpisodeSourceKind::ImportedFile,
        step_hz: file.identity.step_hz,
        sample_hz: EPISODE_BUNDLE_SAMPLE_HZ,
        tracks: vec![EpisodeTrackResult {
            id: String::from("imported-replay"),
            label: String::from(label),
            sample_count,
            active_duration_s,
            total_duration_s,
            truncated_by_stop,
            truncated_distance_m,
            diverged_at_sample: None,
            failure_reason: None,
            geometry_snapshot,
            static_features_json,
            summary,
            frames_f64,
            telemetry_f64,
        }],
    };

    Ok(encode_episode_bundle_binary(&bundle))
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn export_episode_replay_config(
    config: &RigConfigV3,
    step_hz: u32,
    seed: u64,
    sample_count: usize,
    app_version: &str,
    created_at: &str,
) -> ApiResult<Vec<u8>> {
    if !matches!(step_hz, 500 | 1000 | 2000) {
        return Err(ApiError::bad_config(
            "stepHz must be one of 500, 1000, 2000",
        ));
    }
    if seed > MAX_SAFE_SEED {
        return Err(ApiError::bad_config("seed must not exceed 2^53-1"));
    }
    if sample_count == 0 || sample_count > EPISODE_REPLAY_MAX_SAMPLES {
        return Err(ApiError::bad_config(
            "sampleCount must be within [1, 6001]",
        ));
    }

    let source = config.to_flat_v08();
    let identity = ExperimentIdentity::new_with_seed(&source, &config.input, step_hz, seed)?;
    let mut recorder = ReplayRecorder::with_capacity(
        config.input.clone(),
        identity,
        RevisionToken::default(),
        sample_count,
    )?;
    let mut sim = new_boxed_sim(source);
    sim.apply_input(config.input.clone());
    let initial_trim = sim.trim_result;
    recorder.capture(&mut sim)?;

    let stride = identity.sample_stride();
    let dt = 1.0 / f64::from(step_hz);
    let mut eval_box = new_boxed_eval();
    'samples: for _ in 1..sample_count {
        for _ in 0..stride {
            if !recorder.step_into_checked(&mut sim, dt, &mut eval_box)? {
                break 'samples;
            }
        }
    }

    replay_codec::encode_replay_samples(
        config,
        identity,
        &recorder.initial_input,
        &recorder.input_events,
        initial_trim.as_ref(),
        recorder.ring.len(),
        &|i| recorder.ring.get(i),
        app_version,
        created_at,
    )
}

/// Deterministically integrates and encodes a full-episode `FS01RPL5` v1.1 archive
/// supporting up to `EPISODE_REPLAY_MAX_SAMPLES = 6,001` frames (`t = 0.00 s .. 60.00 s`
/// inclusive of both endpoints) without touching any live `SimInstance` state.
#[inline(never)]
pub fn export_episode_replay(
    config_json: &str,
    step_hz: u32,
    seed: u64,
    sample_count: usize,
    app_version: &str,
    created_at: &str,
) -> ApiResult<Vec<u8>> {
    let root = json_lite::parse(config_json)
        .map_err(|e| ApiError::new("E_BAD_CONFIG", e.message))?;
    let outcome = wire::load_config_v3_lite(&root)
        .map_err(|e| ApiError::new("E_BAD_CONFIG", e.message))?;
    export_episode_replay_config(
        &outcome.config,
        step_hz,
        seed,
        sample_count,
        app_version,
        created_at,
    )
}

fn parse_req_u64(obj: &[(String, JVal)], key: &str, default: Option<u64>) -> ApiResult<u64> {
    match obj_get(obj, key) {
        None | Some(JVal::Null) => default.ok_or_else(|| {
            ApiError::bad_config(format!("episode exportReplay requires integer field `{key}`"))
        }),
        Some(JVal::Num(n))
            if n.is_finite() && *n >= 0.0 && n.fract() == 0.0 && *n <= MAX_SAFE_SEED as f64 =>
        {
            Ok(*n as u64)
        }
        _ => Err(ApiError::bad_config(format!(
            "episode exportReplay field `{key}` must be a non-negative safe integer"
        ))),
    }
}

/// Parses `source = "episode"` options from `SimInstance::export_replay` and produces a
/// full-episode `FS01RPL5` v1.1 archive (up to 6,001 samples) without mutating the instance.
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub(crate) fn export_episode_replay_from_options(
    obj: &[(String, JVal)],
    app_version: &str,
    created_at: &str,
) -> ApiResult<Vec<u8>> {
    let cfg_val = obj_get(obj, "config")
        .filter(|v| v.as_object().is_some())
        .ok_or_else(|| {
            ApiError::bad_config("episode exportReplay requires a `config` object")
        })?;
    let outcome = wire::load_config_v3_lite(cfg_val)
        .map_err(|e| ApiError::new("E_BAD_CONFIG", e.message))?;
    let step_hz = u32::try_from(parse_req_u64(obj, "stepHz", Some(500))?)
        .map_err(|_| ApiError::bad_config("stepHz out of u32 range"))?;
    let seed = parse_req_u64(obj, "seed", Some(0))?;
    let sample_count = usize::try_from(parse_req_u64(obj, "sampleCount", None)?)
        .map_err(|_| ApiError::bad_config("sampleCount out of usize range"))?;
    export_episode_replay_config(
        &outcome.config,
        step_hz,
        seed,
        sample_count,
        app_version,
        created_at,
    )
}

/// Runs all 30 built-in physics self-tests lock-free on an explicit configuration JSON snapshot
/// without touching any `SimInstance`, episode job, or legacy replay session lock.
#[inline(never)]
pub fn run_self_tests_for_config(
    config_json: &str,
    expected_json: Option<&str>,
) -> ApiResult<String> {
    let root = json_lite::parse(config_json)
        .map_err(|e| ApiError::new("E_BAD_CONFIG", e.message))?;
    let outcome = wire::load_config_v3_lite(&root)
        .map_err(|e| ApiError::new("E_BAD_CONFIG", e.message))?;
    let step_hz = match root.get("stepHz") {
        None | Some(JVal::Null) => 500_u32,
        Some(v) => match v.as_f64() {
            Some(hz) if hz == 500.0 || hz == 1000.0 || hz == 2000.0 => hz as u32,
            _ => {
                return Err(ApiError::msg(
                    "E_BAD_CONFIG",
                    "stepHz must be 500, 1000, or 2000",
                ))
            }
        },
    };
    let flat_full = outcome.config.to_flat_v08();
    let phys_hash = physics_config_hash(&flat_full, step_hz)?;
    let current_physics = hash_hex(&phys_hash);
    let mut revisions = RevisionToken::default();

    if let Some(raw) = expected_json {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && trimmed != "null" {
            let exp_root = json_lite::parse(trimmed)?;
            let obj = exp_root.as_object().ok_or_else(|| {
                ApiError::msg("E_BAD_CONFIG", "expected selfTests precondition object")
            })?;
            if let Some(rev_val) = obj_get(obj, "revisions") {
                if !rev_val.is_null() {
                    let rev = rev_val.as_object().ok_or_else(|| {
                        ApiError::msg("E_BAD_CONFIG", "invalid revisions object")
                    })?;
                    let geo = obj_get(rev, "geometryRevision")
                        .and_then(JVal::as_u64)
                        .ok_or_else(|| {
                            ApiError::msg("E_BAD_CONFIG", "invalid geometryRevision")
                        })?;
                    let setup = obj_get(rev, "setupRevision")
                        .and_then(JVal::as_u64)
                        .ok_or_else(|| ApiError::msg("E_BAD_CONFIG", "invalid setupRevision"))?;
                    revisions = RevisionToken {
                        geometry_revision: geo,
                        setup_revision: setup,
                    };
                }
            }
            if let Some(hash_val) = obj_get(obj, "physicsConfigHash") {
                if !hash_val.is_null() {
                    let expected_hash = hash_val.as_str().ok_or_else(|| {
                        ApiError::msg("E_BAD_CONFIG", "invalid physicsConfigHash")
                    })?;
                    if expected_hash != current_physics {
                        return Err(ApiError::msg(
                            "E_STALE_REVISION",
                            "expected physicsConfigHash does not match passed config snapshot",
                        ));
                    }
                }
            }
        }
    }

    let baseline = RigConfigV3 {
        spec: outcome.config.spec,
        setup: outcome.config.setup,
        condition: ConditionV3::default(),
        input: InputV3::default(),
        view: outcome.config.view,
    }
    .to_flat_v08();
    let report = fs01_physics::selftest::run_all(&baseline);
    let mut w = JsonWriter::with_capacity(2048);
    write_self_test_report_json(&mut w, revisions, &current_physics, &report);
    Ok(w.finish())
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;
    use crate::registry;

    #[test]
    fn chunked_episode_job_cancel_and_finish_round_trip() {
        let req = json!({
            "episodeEpoch": 5,
            "tracks": [
                { "id": "soft", "label": "Soft", "spec": {}, "setup": { "wheelRateF": 110.0 } },
                { "id": "stiff", "label": "Stiff", "spec": {}, "setup": { "wheelRateF": 210.0 } }
            ],
            "condition": { "venue": "provingGround", "regime": "cruise", "speedKph": 160.0, "speedHold": true },
            "program": {
                "version": 1,
                "domain": "time_t",
                "startTime": 0.0,
                "span": 0.4,
                "tailDurationS": 0.1,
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
            "chunkSamples": 20
        })
        .to_string();

        // Cancel path frees job cleanly.
        let job_to_cancel = create_episode_job(&req).expect("create cancelable job");
        assert!(cancel_episode_job(job_to_cancel));
        assert!(!cancel_episode_job(job_to_cancel));
        assert_eq!(
            finish_episode_job(job_to_cancel).unwrap_err().code,
            "E_NOT_READY"
        );

        // Chunked solve -> FS02 binary output.
        let job_id = create_episode_job(&req).expect("create episode job");
        let mut frames = vec![0.0_f64; 20 * FRAME_PAIR_SCALAR_COUNT];
        let mut tel = vec![0.0_f64; 20 * TELEMETRY_SAMPLE_SCALAR_COUNT];
        let mut done = false;
        let mut chunks = 0_usize;
        while !done {
            let step_json =
                step_episode_job_into(job_id, 20, Some(&mut frames), Some(&mut tel))
                    .expect("step chunk");
            let step: Value = serde_json::from_str(&step_json).unwrap();
            done = step["done"].as_bool().unwrap();
            chunks += 1;
        }
        assert!(chunks >= 6);
        let bytes = finish_episode_job(job_id).expect("finish episode job");
        assert_eq!(&bytes[0..4], b"FS02");
        assert_eq!(u32::from_le_bytes(bytes[8..12].try_into().unwrap()), 2);
        assert_eq!(u32::from_le_bytes(bytes[28..32].try_into().unwrap()), 1); // dynamic | live
    }

    #[test]
    fn replay_file_converts_directly_to_imported_fs02_with_config_snapshot() {
        registry::reset_for_test();
        registry::init();
        let handle = registry::create_instance(
            r#"{"setup":{"wheelRateF":185,"arbFront":72},"condition":{"venue":"provingGround","regime":"cruise","speedKph":150,"speedHold":true}}"#,
            500,
            7,
        )
        .unwrap();
        assert_eq!(registry::step(handle, 25).unwrap(), 25); // 5 samples at 100 Hz (+ initial = 6)
        let replay_bytes = registry::export_replay(
            handle,
            Some(r#"{"appVersion":"0.10.0","createdAt":"2026-12-07T00:00:00.000Z"}"#),
        )
        .expect("export fs01replay");

        let fs02 = decode_replay_to_episode_bundle(&replay_bytes, 99, Some("lap-sample.fs01replay"))
            .expect("decode replay to FS02");
        assert_eq!(&fs02[0..4], b"FS02");
        let version = u32::from_le_bytes(fs02[4..8].try_into().unwrap());
        let tracks = u32::from_le_bytes(fs02[8..12].try_into().unwrap());
        let flags = u32::from_le_bytes(fs02[28..32].try_into().unwrap());
        let meta_len = u32::from_le_bytes(fs02[32..36].try_into().unwrap()) as usize;
        let payload_off = u32::from_le_bytes(fs02[36..40].try_into().unwrap()) as usize;
        assert_eq!(version, 1);
        assert_eq!(tracks, 1);
        assert_eq!(flags, 3); // bit 0 dynamic | bit 1 imported-file
        assert_eq!(payload_off % 8, 0);

        let meta: Value = serde_json::from_slice(&fs02[48..48 + meta_len]).unwrap();
        assert_eq!(meta["episodeEpoch"], 99);
        assert_eq!(meta["mode"], "dynamic");
        assert_eq!(meta["sourceKind"], "imported-file");
        assert_eq!(meta["tracks"][0]["label"], "lap-sample.fs01replay");
        assert_eq!(meta["tracks"][0]["sampleCount"], 6);
        assert_eq!(
            meta["tracks"][0]["geometrySnapshot"]["configSnapshot"]["setup"]["wheelRateF"],
            185.0
        );
        assert_eq!(
            meta["tracks"][0]["geometrySnapshot"]["setup"]["arbFront"],
            72.0
        );
        assert!(meta["tracks"][0]["staticFeatures"].is_object());
        assert!(meta["tracks"][0]["summary"].is_object());
        registry::dispose(handle);
    }

    #[test]
    fn self_tests_for_config_run_lock_free_alongside_replay_and_episode_job() {
        registry::reset_for_test();
        registry::init();
        let handle = registry::create_instance("{}", 500, 0).unwrap();
        let _ = registry::open_replay(
            handle,
            r#"{"source":"live-ring","sessionId":"s1","replaySessionId":"r1","initialSampleIndex":0}"#,
        )
        .unwrap();

        let report_json = run_self_tests_for_config(
            r#"{"spec":{"wheelbase":3.5},"setup":{"wheelRateF":180}}"#,
            None,
        )
        .expect("lock-free self tests");
        let report: Value = serde_json::from_str(&report_json).unwrap();
        assert_eq!(report["total"], 30);
        assert_eq!(report["passed"], 30);
        assert_eq!(report["allPass"], true);

        registry::dispose(handle);
    }

    #[test]
    fn io02_60s_and_59_99s_episode_replay_roundtrip_matches_episode_job_frame_for_frame() {
        use fs01_physics::episode::EPISODE_BUNDLE_MAX_SAMPLES;
        use fs01_physics::frame_pack::FRAME_PAIR_SCALAR_COUNT;
        use fs01_physics::telemetry::TELEMETRY_SAMPLE_SCALAR_COUNT;

        let parse_fs02_telemetry = |fs02: &[u8]| -> (Value, Vec<f64>) {
            assert_eq!(&fs02[..4], b"FS02");
            let meta_len = u32::from_le_bytes([fs02[32], fs02[33], fs02[34], fs02[35]]) as usize;
            let payload_off =
                u32::from_le_bytes([fs02[36], fs02[37], fs02[38], fs02[39]]) as usize;
            let meta: Value = serde_json::from_slice(&fs02[48..48 + meta_len]).unwrap();
            let sample_count = meta["tracks"][0]["sampleCount"].as_u64().unwrap() as usize;
            let tel_word_off =
                meta["tracks"][0]["telemetryWordOffset"].as_u64().unwrap() as usize;
            let start = payload_off + tel_word_off * 8;
            let total_words = sample_count * TELEMETRY_SAMPLE_SCALAR_COUNT;
            let mut words = Vec::with_capacity(total_words);
            for i in 0..total_words {
                let b = &fs02[start + i * 8..start + i * 8 + 8];
                words.push(f64::from_le_bytes([
                    b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
                ]));
            }
            (meta, words)
        };

        for (duration_s, expected_samples) in [(59.99_f64, 6000_usize), (60.0_f64, EPISODE_BUNDLE_MAX_SAMPLES)] {
            let program_json = r#"{
                "version": 1,
                "domain": "time_t",
                "startTime": 0,
                "span": 59.6,
                "tailDurationS": 0.4,
                "road": {
                    "dispatchMode": "all",
                    "corners": [
                        {"keyframes":[{"x":0,"y":0},{"x":59.6,"y":0}],"segments":[{"kind":"linear"}],"clampOutside":true},
                        {"keyframes":[{"x":0,"y":0},{"x":59.6,"y":0}],"segments":[{"kind":"linear"}],"clampOutside":true},
                        {"keyframes":[{"x":0,"y":0},{"x":59.6,"y":0}],"segments":[{"kind":"linear"}],"clampOutside":true},
                        {"keyframes":[{"x":0,"y":0},{"x":59.6,"y":0}],"segments":[{"kind":"linear"}],"clampOutside":true}
                    ]
                },
                "grip": null,
                "aero": null,
                "driver": null
            }"#;
            let solve_req = format!(
                r#"{{
                    "episodeEpoch": 11,
                    "tracks": [{{"id":"main","label":"Main","spec":{{}},"setup":{{}}}}],
                    "condition": {{"venue":"rig","regime":"static","speedKph":0,"speedHold":false}},
                    "program": {program_json},
                    "input": null,
                    "durationS": {duration_s},
                    "stepHz": 500,
                    "seed": 0,
                    "chunkSamples": 2000
                }}"#
            );
            let job_id = create_episode_job(&solve_req).expect("create episode job");
            loop {
                let mut f = vec![0.0_f64; 2000 * FRAME_PAIR_SCALAR_COUNT];
                let mut t = vec![0.0_f64; 2000 * TELEMETRY_SAMPLE_SCALAR_COUNT];
                let step_json =
                    step_episode_job_into(job_id, 2000, Some(&mut f), Some(&mut t)).unwrap();
                let step: Value = serde_json::from_str(&step_json).unwrap();
                if step["done"] == true {
                    break;
                }
            }
            let solved_fs02 = finish_episode_job(job_id).expect("finish episode job");
            let (solved_meta, solved_tel) = parse_fs02_telemetry(&solved_fs02);
            assert_eq!(solved_meta["tracks"][0]["sampleCount"], expected_samples);

            let cfg_json = format!(
                r#"{{
                    "condition": {{"venue":"rig","regime":"static","speedKph":0,"speedHold":false}},
                    "input": {{"program": {program_json}}}
                }}"#
            );
            let replay_bytes = export_episode_replay(
                &cfg_json,
                500,
                0,
                expected_samples,
                "0.10.1",
                "2026-12-07T00:00:00.000Z",
            )
            .expect("export full episode replay");

            // Also confirm SimInstance::export_replay(source="episode") works on record_replay=false.
            let inst = crate::instance::SimInstance::from_json_with_replay("{}", 500, 0, false).unwrap();
            let opts_json = format!(
                r#"{{"source":"episode","appVersion":"0.10.1","createdAt":"2026-12-07T00:00:00.000Z","config":{cfg_json},"stepHz":500,"seed":0,"sampleCount":{expected_samples}}}"#
            );
            let via_inst = inst.export_replay(Some(&opts_json)).expect("export via SimInstance");
            assert_eq!(replay_bytes, via_inst);

            let imported_fs02 =
                decode_replay_to_episode_bundle(&replay_bytes, 12, Some("full-episode.fs01replay"))
                    .expect("decode 6001-frame replay to FS02");
            let (imported_meta, imported_tel) = parse_fs02_telemetry(&imported_fs02);
            assert_eq!(imported_meta["tracks"][0]["sampleCount"], expected_samples);
            assert!(
                (imported_meta["tracks"][0]["totalDurationS"].as_f64().unwrap() - duration_s).abs()
                    < 1e-9
            );
            // First frame MUST be t = 0.00 s (word offset 1 in 84-f64 telemetry row) and last frame t == duration_s.
            assert_eq!(imported_tel[1], 0.0, "first frame must retain t = 0.00 s");
            let last_t = imported_tel[(expected_samples - 1) * TELEMETRY_SAMPLE_SCALAR_COUNT + 1];
            assert!(
                (last_t - duration_s).abs() < 1e-9,
                "last frame t expected {duration_s}, got {last_t}"
            );
            assert_eq!(solved_tel.len(), imported_tel.len());
            for i in 0..solved_tel.len() {
                assert_eq!(
                    solved_tel[i].to_bits(),
                    imported_tel[i].to_bits(),
                    "duration={duration_s}: telemetry mismatch at sample {}, col {}",
                    i / TELEMETRY_SAMPLE_SCALAR_COUNT,
                    i % TELEMETRY_SAMPLE_SCALAR_COUNT
                );
            }
        }
    }
}
