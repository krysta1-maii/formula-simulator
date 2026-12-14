extern crate alloc;

use alloc::{
    format,
    string::{String, ToString},
    vec,
    vec::Vec,
};

use crate::{
    config::PhysicsInputV1,
    frame_pack::{is_degraded_nan_allowed_frame_pair_slot, FRAME_PAIR_SCALAR_COUNT},
    json_lite::{self, obj_get, JVal, JsonWriter},
    replay::{
        physics_input_hash_hex, unwrap_fs01_replay_v6, wrap_fs01_replay_v6,
        FS01_REPLAY_CONTRACT_ID, FS01_REPLAY_FORMAT_MAJOR, FS01_REPLAY_FORMAT_MINOR,
        MAX_SAFE_SEED, THERMAL_MODEL_ID,
    },
    telemetry::{write_maneuver_summary_json, TELEMETRY_SAMPLE_SCALAR_COUNT},
    trim::{compute_trim, TrimInput},
    wire, PROTOCOL_VERSION,
};

use super::{
    compile_track_geometry_snapshot, encode_episode_bundle_binary, has_active_excitation,
    validate_track_feasibility, write_track_geometry_snapshot_json, EpisodeBundle, EpisodeError,
    EpisodeMode, EpisodeSourceKind, EpisodeStepper, EpisodeTerminationKind, EpisodeTrackSpec,
    DEFAULT_EPISODE_CHUNK_SAMPLES, EPISODE_BUNDLE_ALIGNMENT_BYTES, EPISODE_BUNDLE_FLAG_DYNAMIC,
    EPISODE_BUNDLE_FLAG_IMPORTED_FILE, EPISODE_BUNDLE_HEADER_BYTES, EPISODE_BUNDLE_MAGIC,
    EPISODE_BUNDLE_MAX_SAMPLES, EPISODE_BUNDLE_SAMPLE_HZ, EPISODE_BUNDLE_VERSION,
    MAX_SAFE_INTEGER,
};

#[derive(Clone, Debug)]
pub struct EpisodeReplayExportRequest {
    pub input: PhysicsInputV1,
    pub step_hz: u32,
    pub seed: u64,
    pub app_version: String,
    pub created_at: String,
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn parse_episode_replay_export_request_lite(
    val: &JVal,
) -> Result<EpisodeReplayExportRequest, EpisodeError> {
    let obj = val
        .as_object()
        .ok_or_else(|| EpisodeError::bad_message("exportReplay request must be a JSON object"))?;
    if json_lite::contains_forbidden_key(val) {
        return Err(EpisodeError::bad_config(
            "exportReplay request contains forbidden prototype key",
        ));
    }
    for (k, _) in obj {
        if !matches!(
            k.as_str(),
            "input"
                | "stepHz"
                | "seed"
                | "format"
                | "compression"
                | "appVersion"
                | "createdAt"
        ) {
            return Err(EpisodeError::bad_config(format!(
                "exportReplay.{k}: unknown field"
            )));
        }
    }
    if let Some(fmt_val) = obj_get(obj, "format") {
        if !fmt_val.is_null() {
            let fmt = fmt_val
                .as_str()
                .ok_or_else(|| EpisodeError::bad_config("exportReplay.format: must be a string"))?;
            if fmt != "fs01replay" {
                return Err(EpisodeError::unsupported(
                    "replay exporter only emits fs01replay FS01RPL6 containers",
                ));
            }
        }
    }
    if let Some(comp_val) = obj_get(obj, "compression") {
        if !comp_val.is_null() {
            let comp = comp_val.as_str().ok_or_else(|| {
                EpisodeError::bad_config("exportReplay.compression: must be a string")
            })?;
            if comp == "gzip" {
                return Err(EpisodeError::unsupported(
                    "replay exporter emits uncompressed FS01RPL6 containers; compress with gzip in host",
                ));
            }
            if comp != "none" {
                return Err(EpisodeError::bad_config(
                    "exportReplay.compression: must be `none`",
                ));
            }
        }
    }
    let input_val = obj_get(obj, "input")
        .ok_or_else(|| EpisodeError::bad_config("exportReplay.input: missing input"))?;
    let input = wire::parse_physics_input_lite(input_val, "exportReplay.input")
        .map_err(|e| EpisodeError::bad_config(format!("{}: {}", e.path, e.message)))?;
    let step_hz = match obj_get(obj, "stepHz") {
        None | Some(JVal::Null) => 500_u32,
        Some(v) => match v.as_u64() {
            Some(hz) if matches!(hz, 500 | 1000 | 2000) => hz as u32,
            _ => {
                return Err(EpisodeError::bad_config(
                    "exportReplay.stepHz: must be 500, 1000, or 2000",
                ));
            }
        },
    };
    let seed = match obj_get(obj, "seed") {
        None | Some(JVal::Null) => 0_u64,
        Some(v) => v
            .as_u64()
            .filter(|&s| s <= MAX_SAFE_SEED)
            .ok_or_else(|| {
                EpisodeError::bad_config("exportReplay.seed: must be an integer in [0, 2^53-1]")
            })?,
    };
    let app_version = match obj_get(obj, "appVersion") {
        None | Some(JVal::Null) => String::from(env!("CARGO_PKG_VERSION")),
        Some(v) => v
            .as_str()
            .filter(|s| !s.is_empty())
            .map(String::from)
            .ok_or_else(|| {
                EpisodeError::bad_config("exportReplay.appVersion: non-empty string required")
            })?,
    };
    let created_at = match obj_get(obj, "createdAt") {
        None | Some(JVal::Null) => String::from("1970-01-01T00:00:00.000Z"),
        Some(v) => v
            .as_str()
            .filter(|s| !s.is_empty())
            .map(String::from)
            .ok_or_else(|| {
                EpisodeError::bad_config("exportReplay.createdAt: non-empty string required")
            })?,
    };
    Ok(EpisodeReplayExportRequest {
        input,
        step_hz,
        seed,
        app_version,
        created_at,
    })
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn export_episode_replay_v6_from_json(
    request_json: &str,
) -> Result<ExportedReplayV6, EpisodeError> {
    let val = json_lite::parse(request_json).map_err(|e| EpisodeError::bad_message(e.message))?;
    let parsed = parse_episode_replay_export_request_lite(&val)?;
    export_episode_replay_v6(
        &parsed.input,
        parsed.step_hz,
        parsed.seed,
        &parsed.app_version,
        &parsed.created_at,
    )
}

#[derive(Clone, Debug)]
pub struct ExportedReplayV6 {
    pub bytes: Vec<u8>,
    pub sample_count: usize,
    pub input_hash: String,
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn export_episode_replay_v6(
    input: &PhysicsInputV1,
    step_hz: u32,
    seed: u64,
    app_version: &str,
    created_at: &str,
) -> Result<ExportedReplayV6, EpisodeError> {
    if !matches!(step_hz, 500 | 1000 | 2000) {
        return Err(EpisodeError::bad_config("stepHz must be 500, 1000, or 2000"));
    }
    if seed > MAX_SAFE_SEED {
        return Err(EpisodeError::bad_config("seed must be in [0, 2^53-1]"));
    }
    let normalized_input = PhysicsInputV1 {
        boundary: input.boundary.normalized(),
        ..input.clone()
    };
    validate_track_feasibility(&normalized_input, "main")?;
    let input_hash = physics_input_hash_hex(&normalized_input, step_hz, seed)
        .map_err(|e| EpisodeError::bad_config(e.message()))?;

    let mode = if has_active_excitation(normalized_input.excitation.as_ref()) {
        EpisodeMode::Dynamic
    } else {
        EpisodeMode::SteadyTrim
    };
    let track_spec = EpisodeTrackSpec {
        id: String::from("main"),
        label: String::from("Main"),
        vehicle: normalized_input.vehicle,
        setup: normalized_input.setup,
    };
    let mut stepper = EpisodeStepper::new_with_driver_and_seed(
        &track_spec,
        normalized_input.boundary,
        normalized_input.excitation.as_ref(),
        normalized_input.driver,
        mode,
        step_hz,
        seed,
        true,
    )?;
    while !stepper.is_done() {
        let _ = stepper.step_samples(DEFAULT_EPISODE_CHUNK_SAMPLES);
    }
    let mut track = stepper.finish();
    track.input_hash = Some(input_hash.clone());
    let initial_trim = track
        .initial_trim
        .unwrap_or_else(|| compute_trim(&TrimInput::new(&normalized_input)));
    let sample_count = track.sample_count;
    let termination_kind = track.termination_kind;
    let active_dur = track.active_excitation_duration_s;
    let total_dur = track.total_duration_s;
    let settling_s = track.settling_time_s;
    let static_features_json = track.static_features_json.clone();
    let summary = track.summary.clone();

    let bundle = EpisodeBundle {
        episode_epoch: 0,
        mode,
        source_kind: EpisodeSourceKind::LiveExperiment,
        step_hz,
        sample_hz: EPISODE_BUNDLE_SAMPLE_HZ,
        seed,
        app_version: String::from(app_version),
        protocol_version: PROTOCOL_VERSION,
        tracks: vec![track],
    };
    let bundle_bytes = encode_episode_bundle_binary(&bundle);

    let mut hw = JsonWriter::with_capacity(4096);
    hw.begin_obj();
    hw.field_u64("formatMajor", u64::from(FS01_REPLAY_FORMAT_MAJOR));
    hw.field_u64("formatMinor", u64::from(FS01_REPLAY_FORMAT_MINOR));
    hw.field_str("contract", FS01_REPLAY_CONTRACT_ID);
    hw.field_str("appVersion", app_version);
    hw.field_str("createdAt", created_at);
    hw.field_u64("stepHz", u64::from(step_hz));
    hw.field_u64("sampleHz", u64::from(EPISODE_BUNDLE_SAMPLE_HZ));
    hw.field_u64("seed", seed);
    hw.key("input");
    wire::write_physics_input_json(&mut hw, &normalized_input);
    hw.field_str("inputHash", &input_hash);
    hw.field_str("terminationKind", termination_kind.as_str());
    hw.fields_f64(
        "activeExcitationDurationS,totalDurationS",
        &[active_dur, total_dur],
    );
    hw.field_opt_f64("settlingTimeS", settling_s);
    hw.field_usize("sampleCount", sample_count);
    hw.field_str("thermalModel", THERMAL_MODEL_ID);
    hw.key("initialTrim");
    wire::write_trim_result_json(&mut hw, &initial_trim);
    hw.key("staticFeatures");
    match &static_features_json {
        Some(raw) => hw.raw_json(raw),
        None => hw.null(),
    }
    hw.key("summary");
    write_maneuver_summary_json(&mut hw, summary.as_ref());
    hw.end_obj();
    let header_json = hw.finish();

    let bytes = wrap_fs01_replay_v6(header_json.as_bytes(), &bundle_bytes)
        .map_err(|e| EpisodeError::replay_incompatible(e.message()))?;

    Ok(ExportedReplayV6 {
        bytes,
        sample_count,
        input_hash,
    })
}

fn validate_replay_duration(sample_count: usize, total_duration_s: f64) -> Result<(), EpisodeError> {
    if sample_count == 0
        || sample_count > EPISODE_BUNDLE_MAX_SAMPLES
        || !total_duration_s.is_finite()
        || total_duration_s < 0.0
    {
        return Err(EpisodeError::replay_incompatible(
            "replay totalDurationS does not match sampleCount timebase",
        ));
    }
    let expected_duration_s = (sample_count - 1) as f64 / f64::from(EPISODE_BUNDLE_SAMPLE_HZ);
    if (total_duration_s - expected_duration_s).abs() > 1e-9 {
        return Err(EpisodeError::replay_incompatible(
            "replay totalDurationS does not match sampleCount timebase",
        ));
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn decode_replay_v6_to_episode_bundle(
    bytes: &[u8],
    episode_epoch: u64,
) -> Result<Vec<u8>, EpisodeError> {
    decode_replay_v6_to_episode_bundle_with_label(bytes, episode_epoch, None)
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn decode_replay_v6_to_episode_bundle_with_label(
    bytes: &[u8],
    episode_epoch: u64,
    label_override: Option<&str>,
) -> Result<Vec<u8>, EpisodeError> {
    if episode_epoch > MAX_SAFE_INTEGER {
        return Err(EpisodeError::bad_config(
            "episodeEpoch must be a safe non-negative integer",
        ));
    }
    let (header_str, bundle_slice) = unwrap_fs01_replay_v6(bytes)
        .map_err(|e| EpisodeError::replay_incompatible(e.message()))?;
    let hdr_val = json_lite::parse(header_str)
        .map_err(|_| EpisodeError::replay_incompatible("invalid replay header JSON"))?;
    if json_lite::contains_forbidden_key(&hdr_val) {
        return Err(EpisodeError::replay_incompatible(
            "replay header contains forbidden prototype key",
        ));
    }
    let hdr_obj = hdr_val
        .as_object()
        .ok_or_else(|| EpisodeError::replay_incompatible("replay header must be an object"))?;
    let major = obj_get(hdr_obj, "formatMajor").and_then(JVal::as_u64);
    let minor = obj_get(hdr_obj, "formatMinor").and_then(JVal::as_u64);
    if major != Some(u64::from(FS01_REPLAY_FORMAT_MAJOR))
        || minor != Some(u64::from(FS01_REPLAY_FORMAT_MINOR))
    {
        return Err(EpisodeError::protocol_version(
            "unsupported replay format version",
        ));
    }
    if obj_get(hdr_obj, "contract").and_then(JVal::as_str) != Some(FS01_REPLAY_CONTRACT_ID) {
        return Err(EpisodeError::replay_incompatible(
            "incompatible replay contract id",
        ));
    }
    if obj_get(hdr_obj, "thermalModel").and_then(JVal::as_str) != Some(THERMAL_MODEL_ID) {
        return Err(EpisodeError::replay_incompatible(
            "incompatible replay thermalModel",
        ));
    }
    let hdr_app_version = obj_get(hdr_obj, "appVersion")
        .and_then(JVal::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            EpisodeError::replay_incompatible(
                "replay header appVersion and createdAt must be non-empty strings",
            )
        })?;
    let created_at_ok = obj_get(hdr_obj, "createdAt")
        .and_then(JVal::as_str)
        .is_some_and(|s| !s.is_empty());
    if !created_at_ok {
        return Err(EpisodeError::replay_incompatible(
            "replay header appVersion and createdAt must be non-empty strings",
        ));
    }
    let hdr_sample_hz = obj_get(hdr_obj, "sampleHz")
        .and_then(JVal::as_u64)
        .and_then(|v| u32::try_from(v).ok());
    if hdr_sample_hz != Some(EPISODE_BUNDLE_SAMPLE_HZ) {
        return Err(EpisodeError::replay_incompatible(
            "replay header sampleHz must be 100",
        ));
    }
    let hdr_sample_count = obj_get(hdr_obj, "sampleCount")
        .and_then(JVal::as_u64)
        .and_then(|v| usize::try_from(v).ok())
        .filter(|&v| (1..=EPISODE_BUNDLE_MAX_SAMPLES).contains(&v))
        .ok_or_else(|| EpisodeError::replay_incompatible("invalid replay header sampleCount"))?;
    let hdr_termination = obj_get(hdr_obj, "terminationKind")
        .and_then(JVal::as_str)
        .and_then(EpisodeTerminationKind::from_str)
        .ok_or_else(|| {
            EpisodeError::replay_incompatible("invalid replay header terminationKind")
        })?;
    let hdr_active_dur = obj_get(hdr_obj, "activeExcitationDurationS")
        .and_then(JVal::as_f64)
        .filter(|v| v.is_finite() && *v >= 0.0)
        .ok_or_else(|| {
            EpisodeError::replay_incompatible("invalid replay header activeExcitationDurationS")
        })?;
    let hdr_total_dur = obj_get(hdr_obj, "totalDurationS")
        .and_then(JVal::as_f64)
        .filter(|v| v.is_finite() && *v >= 0.0)
        .ok_or_else(|| {
            EpisodeError::replay_incompatible("invalid replay header totalDurationS")
        })?;
    validate_replay_duration(hdr_sample_count, hdr_total_dur)?;
    let hdr_settling_s = match obj_get(hdr_obj, "settlingTimeS") {
        Some(JVal::Null) => None,
        Some(v) => Some(
            v.as_f64()
                .filter(|n| n.is_finite() && *n >= 0.0)
                .ok_or_else(|| {
                    EpisodeError::replay_incompatible("invalid replay header settlingTimeS")
                })?,
        ),
        None => {
            return Err(EpisodeError::replay_incompatible(
                "missing replay header settlingTimeS",
            ));
        }
    };
    let input_val = obj_get(hdr_obj, "input")
        .ok_or_else(|| EpisodeError::replay_incompatible("missing replay header input"))?;
    let header_input = wire::parse_physics_input_lite(input_val, "replayHeader.input")
        .map_err(|e| EpisodeError::replay_incompatible(e.message))?;
    let hdr_step_hz = obj_get(hdr_obj, "stepHz")
        .and_then(JVal::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .filter(|v| matches!(*v, 500 | 1000 | 2000))
        .ok_or_else(|| EpisodeError::replay_incompatible("invalid replay header stepHz"))?;
    let hdr_seed = obj_get(hdr_obj, "seed")
        .and_then(JVal::as_u64)
        .filter(|v| *v <= MAX_SAFE_SEED)
        .ok_or_else(|| EpisodeError::replay_incompatible("invalid replay header seed"))?;
    let hdr_input_hash = obj_get(hdr_obj, "inputHash")
        .and_then(JVal::as_str)
        .ok_or_else(|| EpisodeError::replay_incompatible("missing replay header inputHash"))?;
    let expected_input_hash = physics_input_hash_hex(&header_input, hdr_step_hz, hdr_seed)
        .map_err(|e| EpisodeError::replay_incompatible(e.message()))?;
    if hdr_input_hash != expected_input_hash {
        return Err(EpisodeError::replay_incompatible(
            "replay header inputHash mismatch",
        ));
    }

    if bundle_slice.len() < EPISODE_BUNDLE_HEADER_BYTES {
        return Err(EpisodeError::replay_incompatible(
            "embedded FS02 bundle truncated",
        ));
    }
    if bundle_slice[0..4] != EPISODE_BUNDLE_MAGIC {
        return Err(EpisodeError::replay_incompatible(
            "embedded bundle magic must be FS02",
        ));
    }
    let version = u32::from_le_bytes(bundle_slice[4..8].try_into().unwrap());
    if version != EPISODE_BUNDLE_VERSION {
        return Err(EpisodeError::protocol_version(
            "embedded FS02 bundle must be version 3",
        ));
    }
    let track_count = u32::from_le_bytes(bundle_slice[8..12].try_into().unwrap());
    if track_count != 1 {
        return Err(EpisodeError::replay_incompatible(
            "replay container must embed exactly 1 track",
        ));
    }
    let frame_stride = u32::from_le_bytes(bundle_slice[12..16].try_into().unwrap()) as usize;
    let tel_stride = u32::from_le_bytes(bundle_slice[16..20].try_into().unwrap()) as usize;
    let sample_hz = u32::from_le_bytes(bundle_slice[20..24].try_into().unwrap());
    let step_hz = u32::from_le_bytes(bundle_slice[24..28].try_into().unwrap());
    let orig_flags = u32::from_le_bytes(bundle_slice[28..32].try_into().unwrap());
    let meta_len = u32::from_le_bytes(bundle_slice[32..36].try_into().unwrap()) as usize;
    let payload_off = u32::from_le_bytes(bundle_slice[36..40].try_into().unwrap()) as usize;
    let total_f_words = u32::from_le_bytes(bundle_slice[40..44].try_into().unwrap()) as usize;
    let total_t_words = u32::from_le_bytes(bundle_slice[44..48].try_into().unwrap()) as usize;

    let known_flags = EPISODE_BUNDLE_FLAG_DYNAMIC | EPISODE_BUNDLE_FLAG_IMPORTED_FILE;
    if (orig_flags & !known_flags) != 0 {
        return Err(EpisodeError::replay_incompatible(
            "embedded FS02 header carries unknown reserved flag bits",
        ));
    }
    let expected_f_words = hdr_sample_count
        .checked_mul(FRAME_PAIR_SCALAR_COUNT)
        .ok_or_else(|| EpisodeError::replay_incompatible("FS02 frame word count overflow"))?;
    let expected_t_words = hdr_sample_count
        .checked_mul(TELEMETRY_SAMPLE_SCALAR_COUNT)
        .ok_or_else(|| EpisodeError::replay_incompatible("FS02 telemetry word count overflow"))?;
    if frame_stride != FRAME_PAIR_SCALAR_COUNT
        || tel_stride != TELEMETRY_SAMPLE_SCALAR_COUNT
        || sample_hz != EPISODE_BUNDLE_SAMPLE_HZ
        || step_hz != hdr_step_hz
        || total_f_words != expected_f_words
        || total_t_words != expected_t_words
        || !matches!(step_hz, 500 | 1000 | 2000)
    {
        return Err(EpisodeError::replay_incompatible(
            "embedded FS02 header dimensions invalid",
        ));
    }
    let meta_end = EPISODE_BUNDLE_HEADER_BYTES
        .checked_add(meta_len)
        .ok_or_else(|| EpisodeError::replay_incompatible("FS02 metadata length overflow"))?;
    let expected_off = meta_end
        .checked_add(EPISODE_BUNDLE_ALIGNMENT_BYTES - 1)
        .map(|n| n & !(EPISODE_BUNDLE_ALIGNMENT_BYTES - 1))
        .ok_or_else(|| EpisodeError::replay_incompatible("FS02 payload offset overflow"))?;
    let total_words = total_f_words
        .checked_add(total_t_words)
        .ok_or_else(|| EpisodeError::replay_incompatible("FS02 word count overflow"))?;
    let payload_bytes = total_words
        .checked_mul(8)
        .ok_or_else(|| EpisodeError::replay_incompatible("FS02 payload byte overflow"))?;
    let expected_len = payload_off
        .checked_add(payload_bytes)
        .ok_or_else(|| EpisodeError::replay_incompatible("FS02 size overflow"))?;
    if payload_off != expected_off
        || meta_end > payload_off
        || payload_off > bundle_slice.len()
        || bundle_slice.len() != expected_len
        || bundle_slice[meta_end..payload_off].iter().any(|&b| b != 0)
    {
        return Err(EpisodeError::replay_incompatible(
            "embedded FS02 payload layout mismatch",
        ));
    }

    let payload_slice = &bundle_slice[payload_off..];
    let frames_byte_len = total_f_words
        .checked_mul(8)
        .ok_or_else(|| EpisodeError::replay_incompatible("FS02 frame byte overflow"))?;
    if frames_byte_len > payload_slice.len() {
        return Err(EpisodeError::replay_incompatible(
            "embedded FS02 frame payload bounds invalid",
        ));
    }
    for (idx, chunk) in payload_slice[..frames_byte_len].chunks_exact(8).enumerate() {
        let v = f64::from_le_bytes([
            chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
        ]);
        let slot = idx % FRAME_PAIR_SCALAR_COUNT;
        if v.is_infinite() || (v.is_nan() && !is_degraded_nan_allowed_frame_pair_slot(slot)) {
            return Err(EpisodeError::replay_incompatible(
                "embedded FS02 frame payload contains non-finite float",
            ));
        }
    }
    for chunk in payload_slice[frames_byte_len..].chunks_exact(8) {
        let v = f64::from_le_bytes([
            chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
        ]);
        if !v.is_finite() {
            return Err(EpisodeError::replay_incompatible(
                "embedded FS02 telemetry payload contains non-finite float",
            ));
        }
    }

    let meta_str = core::str::from_utf8(&bundle_slice[EPISODE_BUNDLE_HEADER_BYTES..meta_end])
        .map_err(|_| EpisodeError::replay_incompatible("invalid FS02 metadata UTF-8"))?;
    let mut meta_val = json_lite::parse(meta_str)
        .map_err(|_| EpisodeError::replay_incompatible("invalid FS02 metadata JSON"))?;
    if json_lite::contains_forbidden_key(&meta_val) {
        return Err(EpisodeError::replay_incompatible(
            "FS02 metadata contains forbidden prototype key",
        ));
    }
    let meta_obj = meta_val
        .as_object_mut()
        .ok_or_else(|| EpisodeError::replay_incompatible("FS02 metadata must be object"))?;

    let expected_mode = if (orig_flags & EPISODE_BUNDLE_FLAG_DYNAMIC) != 0 {
        EpisodeMode::Dynamic
    } else {
        EpisodeMode::SteadyTrim
    };
    let expected_source_kind = if (orig_flags & EPISODE_BUNDLE_FLAG_IMPORTED_FILE) != 0 {
        EpisodeSourceKind::ImportedFile
    } else {
        EpisodeSourceKind::LiveExperiment
    };
    if obj_get(meta_obj, "episodeEpoch")
        .and_then(JVal::as_u64)
        .is_none_or(|v| v > MAX_SAFE_INTEGER)
    {
        return Err(EpisodeError::replay_incompatible(
            "FS02 metadata episodeEpoch must be a safe non-negative integer",
        ));
    }
    if obj_get(meta_obj, "mode").and_then(JVal::as_str) != Some(expected_mode.as_str()) {
        return Err(EpisodeError::replay_incompatible(
            "FS02 metadata mode does not match binary header flags",
        ));
    }
    if obj_get(meta_obj, "sourceKind").and_then(JVal::as_str)
        != Some(expected_source_kind.as_str())
    {
        return Err(EpisodeError::replay_incompatible(
            "FS02 metadata sourceKind does not match binary header flags",
        ));
    }
    if obj_get(meta_obj, "stepHz").and_then(JVal::as_u64) != Some(u64::from(step_hz)) {
        return Err(EpisodeError::replay_incompatible(
            "FS02 metadata stepHz does not match binary header",
        ));
    }
    if obj_get(meta_obj, "sampleHz").and_then(JVal::as_u64)
        != Some(u64::from(EPISODE_BUNDLE_SAMPLE_HZ))
    {
        return Err(EpisodeError::replay_incompatible(
            "FS02 metadata sampleHz must be 100",
        ));
    }
    if let Some(v) = obj_get(meta_obj, "frameStride") {
        if v.as_u64() != Some(FRAME_PAIR_SCALAR_COUNT as u64) {
            return Err(EpisodeError::replay_incompatible(
                "FS02 metadata frameStride does not match binary header",
            ));
        }
    }
    if let Some(v) = obj_get(meta_obj, "telemetryStride") {
        if v.as_u64() != Some(TELEMETRY_SAMPLE_SCALAR_COUNT as u64) {
            return Err(EpisodeError::replay_incompatible(
                "FS02 metadata telemetryStride does not match binary header",
            ));
        }
    }
    if let Some(v) = obj_get(meta_obj, "protocolVersion") {
        if v.as_u64() != Some(u64::from(PROTOCOL_VERSION)) {
            return Err(EpisodeError::protocol_version(
                "FS02 metadata protocolVersion mismatch",
            ));
        }
    }
    if let Some(v) = obj_get(meta_obj, "seed") {
        if v.as_u64() != Some(hdr_seed) {
            return Err(EpisodeError::replay_incompatible(
                "FS02 metadata seed does not match replay header",
            ));
        }
    }

    let mut snap_w = JsonWriter::with_capacity(2048);
    let compiled_snap = compile_track_geometry_snapshot(&header_input, true)?;
    write_track_geometry_snapshot_json(&mut snap_w, &compiled_snap);
    let snap_val = json_lite::parse(&snap_w.finish())
        .map_err(|_| EpisodeError::replay_incompatible("failed to encode geometry snapshot"))?;
    {
        let tracks_arr = json_lite::obj_get_mut(meta_obj, "tracks")
            .and_then(JVal::as_array_mut)
            .ok_or_else(|| {
                EpisodeError::replay_incompatible("FS02 metadata tracks must be a 1-element array")
            })?;
        if tracks_arr.len() != 1 {
            return Err(EpisodeError::replay_incompatible(
                "FS02 metadata tracks must contain exactly 1 track",
            ));
        }
        let first = tracks_arr[0].as_object_mut().ok_or_else(|| {
            EpisodeError::replay_incompatible("FS02 metadata track entry must be an object")
        })?;
        let trk_id_ok = obj_get(first, "id")
            .and_then(JVal::as_str)
            .is_some_and(|s| !s.is_empty());
        let trk_label_ok = obj_get(first, "label")
            .and_then(JVal::as_str)
            .is_some_and(|s| !s.is_empty());
        if !trk_id_ok || !trk_label_ok {
            return Err(EpisodeError::replay_incompatible(
                "embedded FS02 track id and label must be non-empty strings",
            ));
        }
        if obj_get(first, "frameWordOffset").and_then(JVal::as_u64) != Some(0) {
            return Err(EpisodeError::replay_incompatible(
                "embedded FS02 track frameWordOffset must be 0",
            ));
        }
        if obj_get(first, "telemetryWordOffset").and_then(JVal::as_u64)
            != Some(total_f_words as u64)
        {
            return Err(EpisodeError::replay_incompatible(
                "embedded FS02 track telemetryWordOffset mismatch",
            ));
        }
        match obj_get(first, "divergedAtSample") {
            Some(JVal::Null) => {}
            Some(v) => {
                let Some(idx) = v.as_u64().and_then(|n| usize::try_from(n).ok()) else {
                    return Err(EpisodeError::replay_incompatible(
                        "invalid embedded track divergedAtSample",
                    ));
                };
                if idx > hdr_sample_count {
                    return Err(EpisodeError::replay_incompatible(
                        "embedded track divergedAtSample exceeds sampleCount",
                    ));
                }
            }
            None => {
                return Err(EpisodeError::replay_incompatible(
                    "missing embedded track divergedAtSample",
                ));
            }
        }
        let failure_reason_is_null = match obj_get(first, "failureReason") {
            Some(JVal::Null) => true,
            Some(JVal::Str(_)) => false,
            _ => {
                return Err(EpisodeError::replay_incompatible(
                    "invalid embedded track failureReason",
                ));
            }
        };
        match obj_get(first, "truncatedDistanceM") {
            None | Some(JVal::Null) => {}
            Some(trunc) if trunc.as_f64().is_some_and(|n| n.is_finite() && n >= 0.0) => {}
            Some(_) => {
                return Err(EpisodeError::replay_incompatible(
                    "invalid embedded track truncatedDistanceM",
                ));
            }
        }
        if !matches!(
            obj_get(first, "staticFeatures"),
            Some(JVal::Null | JVal::Obj(_))
        ) {
            return Err(EpisodeError::replay_incompatible(
                "invalid embedded track staticFeatures",
            ));
        }
        if !matches!(obj_get(first, "summary"), Some(JVal::Null | JVal::Obj(_))) {
            return Err(EpisodeError::replay_incompatible(
                "invalid embedded track summary",
            ));
        }
        let trk_sample_count = obj_get(first, "sampleCount")
            .and_then(JVal::as_u64)
            .and_then(|v| usize::try_from(v).ok());
        let trk_term = obj_get(first, "terminationKind")
            .and_then(JVal::as_str)
            .and_then(EpisodeTerminationKind::from_str);
        let trk_active_dur = obj_get(first, "activeExcitationDurationS").and_then(JVal::as_f64);
        let trk_total_dur = obj_get(first, "totalDurationS").and_then(JVal::as_f64);
        let trk_settling_s = match obj_get(first, "settlingTimeS") {
            Some(JVal::Null) => Ok(None),
            Some(v) => v
                .as_f64()
                .filter(|n| n.is_finite() && *n >= 0.0)
                .map(Some)
                .ok_or_else(|| {
                    EpisodeError::replay_incompatible("invalid embedded track settlingTimeS")
                }),
            None => Err(EpisodeError::replay_incompatible(
                "missing embedded track settlingTimeS",
            )),
        }?;
        let settle_matches = match (hdr_settling_s, trk_settling_s) {
            (None, None) => true,
            (Some(a), Some(b)) => (a - b).abs() <= 1e-9,
            _ => false,
        };
        let active_matches = trk_active_dur.is_some_and(|d| (d - hdr_active_dur).abs() <= 1e-9);
        let total_matches = trk_total_dur.is_some_and(|d| {
            validate_replay_duration(hdr_sample_count, d).is_ok()
                && (d - hdr_total_dur).abs() <= 1e-9
        });
        if trk_sample_count != Some(hdr_sample_count)
            || trk_term != Some(hdr_termination)
            || !active_matches
            || !total_matches
            || !settle_matches
        {
            return Err(EpisodeError::replay_incompatible(
                "replay header metadata does not match embedded FS02 track",
            ));
        }
        if expected_mode == EpisodeMode::SteadyTrim
            && failure_reason_is_null
            && (hdr_sample_count != 1 || hdr_termination != EpisodeTerminationKind::SteadyPoint)
        {
            return Err(EpisodeError::replay_incompatible(
                "steady_trim replay track must have sampleCount == 1 and steady_point termination",
            ));
        }
        json_lite::obj_insert(first, "geometrySnapshot", snap_val);
        json_lite::obj_insert(first, "inputHash", JVal::Str(hdr_input_hash.to_string()));
        let hdr_initial_trim = obj_get(hdr_obj, "initialTrim")
            .cloned()
            .unwrap_or(JVal::Null);
        json_lite::obj_insert(first, "initialTrim", hdr_initial_trim);
        if obj_get(first, "departureReason").is_none() {
            let derived_dep = obj_get(first, "summary")
                .and_then(|s| s.get("departure"))
                .and_then(|d| {
                    let kind = d.get("kind").and_then(JVal::as_str)?;
                    let reason = d.get("reason").and_then(JVal::as_str)?;
                    if kind != "none" && !reason.is_empty() {
                        Some(JVal::Str(reason.to_string()))
                    } else {
                        None
                    }
                })
                .unwrap_or(JVal::Null);
            json_lite::obj_insert(first, "departureReason", derived_dep);
        }
        if let Some(label) = label_override.map(str::trim).filter(|s| !s.is_empty()) {
            json_lite::obj_insert(first, "label", JVal::Str(label.to_string()));
        }
    }
    json_lite::obj_insert(meta_obj, "episodeEpoch", JVal::Uint(episode_epoch));
    json_lite::obj_insert(
        meta_obj,
        "sourceKind",
        JVal::Str(EpisodeSourceKind::ImportedFile.as_str().to_string()),
    );
    json_lite::obj_insert(meta_obj, "appVersion", JVal::Str(hdr_app_version.to_string()));
    json_lite::obj_insert(
        meta_obj,
        "protocolVersion",
        JVal::Uint(u64::from(PROTOCOL_VERSION)),
    );
    json_lite::obj_insert(meta_obj, "seed", JVal::Uint(hdr_seed));
    json_lite::obj_insert(
        meta_obj,
        "frameStride",
        JVal::Uint(FRAME_PAIR_SCALAR_COUNT as u64),
    );
    json_lite::obj_insert(
        meta_obj,
        "telemetryStride",
        JVal::Uint(TELEMETRY_SAMPLE_SCALAR_COUNT as u64),
    );

    let mut w = JsonWriter::with_capacity(meta_len + 2048);
    w.val(&meta_val);
    let patched_meta = w.finish();
    let patched_meta_bytes = patched_meta.as_bytes();
    let new_header_and_meta = EPISODE_BUNDLE_HEADER_BYTES
        .checked_add(patched_meta_bytes.len())
        .ok_or_else(|| EpisodeError::replay_incompatible("patched FS02 metadata overflow"))?;
    let new_payload_off = new_header_and_meta
        .checked_add(EPISODE_BUNDLE_ALIGNMENT_BYTES - 1)
        .map(|n| n & !(EPISODE_BUNDLE_ALIGNMENT_BYTES - 1))
        .ok_or_else(|| EpisodeError::replay_incompatible("patched FS02 offset overflow"))?;
    let patched_meta_len_u32 = u32::try_from(patched_meta_bytes.len())
        .map_err(|_| EpisodeError::replay_incompatible("patched FS02 metadata exceeds u32"))?;
    let new_payload_off_u32 = u32::try_from(new_payload_off)
        .map_err(|_| EpisodeError::replay_incompatible("patched FS02 offset exceeds u32"))?;
    let total_out_len = new_payload_off
        .checked_add(payload_slice.len())
        .ok_or_else(|| EpisodeError::replay_incompatible("patched FS02 output size overflow"))?;
    let mut out = Vec::with_capacity(total_out_len);
    let new_flags = orig_flags | EPISODE_BUNDLE_FLAG_IMPORTED_FILE;

    out.extend_from_slice(&EPISODE_BUNDLE_MAGIC);
    out.extend_from_slice(&EPISODE_BUNDLE_VERSION.to_le_bytes());
    out.extend_from_slice(&1_u32.to_le_bytes());
    out.extend_from_slice(&(FRAME_PAIR_SCALAR_COUNT as u32).to_le_bytes());
    out.extend_from_slice(&(TELEMETRY_SAMPLE_SCALAR_COUNT as u32).to_le_bytes());
    out.extend_from_slice(&sample_hz.to_le_bytes());
    out.extend_from_slice(&step_hz.to_le_bytes());
    out.extend_from_slice(&new_flags.to_le_bytes());
    out.extend_from_slice(&patched_meta_len_u32.to_le_bytes());
    out.extend_from_slice(&new_payload_off_u32.to_le_bytes());
    out.extend_from_slice(&(total_f_words as u32).to_le_bytes());
    out.extend_from_slice(&(total_t_words as u32).to_le_bytes());
    out.extend_from_slice(patched_meta_bytes);
    out.resize(new_payload_off, 0);
    out.extend_from_slice(payload_slice);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::tests::single_track_req;
    use super::super::{
        parse_episode_solve_request_lite, solve_episode_bundle, EpisodeJob, EpisodeSolveRequest,
    };
    use crate::{
        config::{BoundaryConditionV1, DriverSpecV1, SetupV1, VehicleSpecV1, DEG},
        curve::{
            CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1, ExcitationDomain,
            ExcitationFunctionsV1, PiecewiseCurveV1, RoadHeightChannelV1, WheelDispatchMode,
        },
    };

    #[test]
    fn fs02_v3_and_fs01rpl6_roundtrip_work_end_to_end() {
        let mut input = PhysicsInputV1::default();
        input.boundary.speed_kph = 150.0;
        input.boundary.speed_hold = true;
        let exported = export_episode_replay_v6(
            &input,
            500,
            42,
            "0.14.0",
            "2026-12-14T00:00:00Z",
        )
        .unwrap();
        assert_eq!(&exported.bytes[0..8], b"FS01RPL6");
        assert_eq!(exported.sample_count, 1);
        assert_eq!(exported.input_hash.len(), 64);

        let (hdr_str, bundle_slice) = unwrap_fs01_replay_v6(&exported.bytes).unwrap();
        assert!(hdr_str.contains("\"formatMajor\":3"));
        assert!(hdr_str.contains("\"formatMinor\":0"));
        assert!(hdr_str.contains("\"contract\":\"fs01.contracts.v0.14\""));

        let decoded_fs02 = decode_replay_v6_to_episode_bundle(&exported.bytes, 99).unwrap();
        assert_eq!(&decoded_fs02[0..4], b"FS02");
        assert_eq!(
            u32::from_le_bytes(decoded_fs02[4..8].try_into().unwrap()),
            EPISODE_BUNDLE_VERSION
        );
        assert_eq!(u32::from_le_bytes(decoded_fs02[28..32].try_into().unwrap()) & 2, 2);

        let legacy_hdr = hdr_str
            .replacen("\"formatMajor\":3", "\"formatMajor\":2", 1)
            .replacen("\"fs01.contracts.v0.14\"", "\"fs01.contracts.v0.11\"", 1);
        let mut legacy_bundle = bundle_slice.to_vec();
        legacy_bundle[4..8].copy_from_slice(&2_u32.to_le_bytes());
        legacy_bundle[16..20].copy_from_slice(&84_u32.to_le_bytes());
        let legacy_replay = wrap_fs01_replay_v6(legacy_hdr.as_bytes(), &legacy_bundle).unwrap();
        assert_eq!(
            decode_replay_v6_to_episode_bundle(&legacy_replay, 1)
                .unwrap_err()
                .code,
            "E_PROTOCOL_VERSION"
        );

        let bad_minor_hdr = hdr_str.replacen("\"formatMinor\":0", "\"formatMinor\":1", 1);
        let bad_minor = wrap_fs01_replay_v6(bad_minor_hdr.as_bytes(), bundle_slice).unwrap();
        assert_eq!(
            decode_replay_v6_to_episode_bundle(&bad_minor, 1)
                .unwrap_err()
                .code,
            "E_PROTOCOL_VERSION"
        );

        let legacy_embedded_only = wrap_fs01_replay_v6(hdr_str.as_bytes(), &legacy_bundle).unwrap();
        assert_eq!(
            decode_replay_v6_to_episode_bundle(&legacy_embedded_only, 1)
                .unwrap_err()
                .code,
            "E_PROTOCOL_VERSION"
        );

        let orig_meta_len = u32::from_le_bytes(bundle_slice[32..36].try_into().unwrap()) as usize;
        let orig_payload_off = u32::from_le_bytes(bundle_slice[36..40].try_into().unwrap()) as usize;
        let orig_meta_str = core::str::from_utf8(
            &bundle_slice[EPISODE_BUNDLE_HEADER_BYTES..EPISODE_BUNDLE_HEADER_BYTES + orig_meta_len],
        )
        .unwrap();
        let bad_proto_meta = orig_meta_str.replacen(
            &format!("\"protocolVersion\":{PROTOCOL_VERSION}"),
            "\"protocolVersion\":5",
            1,
        );
        let mb = bad_proto_meta.as_bytes();
        let new_off = (EPISODE_BUNDLE_HEADER_BYTES + mb.len() + 7) & !7;
        let mut bad_proto_bundle =
            Vec::with_capacity(new_off + (bundle_slice.len() - orig_payload_off));
        bad_proto_bundle.extend_from_slice(&bundle_slice[0..32]);
        bad_proto_bundle.extend_from_slice(&(mb.len() as u32).to_le_bytes());
        bad_proto_bundle.extend_from_slice(&(new_off as u32).to_le_bytes());
        bad_proto_bundle.extend_from_slice(&bundle_slice[40..48]);
        bad_proto_bundle.extend_from_slice(mb);
        bad_proto_bundle.resize(new_off, 0);
        bad_proto_bundle.extend_from_slice(&bundle_slice[orig_payload_off..]);
        let bad_proto_replay = wrap_fs01_replay_v6(hdr_str.as_bytes(), &bad_proto_bundle).unwrap();
        assert_eq!(
            decode_replay_v6_to_episode_bundle(&bad_proto_replay, 1)
                .unwrap_err()
                .code,
            "E_PROTOCOL_VERSION"
        );

        let bad_contract_hdr =
            hdr_str.replacen("\"fs01.contracts.v0.14\"", "\"fs01.contracts.v0.11\"", 1);
        let bad_contract = wrap_fs01_replay_v6(bad_contract_hdr.as_bytes(), bundle_slice).unwrap();
        assert_eq!(
            decode_replay_v6_to_episode_bundle(&bad_contract, 1)
                .unwrap_err()
                .code,
            "E_REPLAY_INCOMPATIBLE"
        );
    }

    #[test]
    fn decode_replay_v6_rejects_crafted_meta_len_and_non_finite_payload_and_escapes_keys() {
        let mut input = PhysicsInputV1::default();
        input.boundary.speed_kph = 150.0;
        input.boundary.speed_hold = true;
        let exported = export_episode_replay_v6(
            &input,
            500,
            42,
            "0.11.0",
            "2026-12-09T00:00:00Z",
        )
        .unwrap();

        let (hdr_str, bundle_slice) = unwrap_fs01_replay_v6(&exported.bytes).unwrap();
        for crafted_meta_len in [0xFFFF_FFC9_u32, 0xFFFF_FFD0_u32, u32::MAX] {
            let mut bad_bundle = bundle_slice.to_vec();
            bad_bundle[32..36].copy_from_slice(&crafted_meta_len.to_le_bytes());
            let wrapped = wrap_fs01_replay_v6(hdr_str.as_bytes(), &bad_bundle).unwrap();
            let err = decode_replay_v6_to_episode_bundle(&wrapped, 1).unwrap_err();
            assert_eq!(err.code, "E_REPLAY_INCOMPATIBLE");
        }

        let payload_off = u32::from_le_bytes(bundle_slice[36..40].try_into().unwrap()) as usize;
        let mut nan_frame_bundle = bundle_slice.to_vec();
        nan_frame_bundle[payload_off..payload_off + 8].copy_from_slice(&f64::NAN.to_le_bytes());
        let wrapped_nan = wrap_fs01_replay_v6(hdr_str.as_bytes(), &nan_frame_bundle).unwrap();
        assert_eq!(
            decode_replay_v6_to_episode_bundle(&wrapped_nan, 1)
                .unwrap_err()
                .code,
            "E_REPLAY_INCOMPATIBLE"
        );

        let total_f_words = u32::from_le_bytes(bundle_slice[40..44].try_into().unwrap()) as usize;
        let tel_off = payload_off + total_f_words * 8;
        let mut inf_tel_bundle = bundle_slice.to_vec();
        inf_tel_bundle[tel_off..tel_off + 8].copy_from_slice(&f64::INFINITY.to_le_bytes());
        let wrapped_inf = wrap_fs01_replay_v6(hdr_str.as_bytes(), &inf_tel_bundle).unwrap();
        assert_eq!(
            decode_replay_v6_to_episode_bundle(&wrapped_inf, 1)
                .unwrap_err()
                .code,
            "E_REPLAY_INCOMPATIBLE"
        );

        let tricky = JVal::Obj(vec![(
            "bad\"key\\with\nctrl".to_string(),
            JVal::Str("val\"ok".to_string()),
        )]);
        let mut w = JsonWriter::new();
        w.val(&tricky);
        let reparsed = json_lite::parse(&w.finish()).expect("escaped key must produce valid json");
        assert_eq!(reparsed, tricky);
    }

    #[test]
    fn decode_replay_v6_allows_degraded_nan_slots_hardens_metadata_and_overrides_label() {
        let mut input = PhysicsInputV1::default();
        input.boundary.speed_kph = 150.0;
        input.boundary.speed_hold = true;
        input.setup.camber_shim_deg_f = -2.5;
        input.setup.camber_shim_deg_r = 1.5;
        let exported = export_episode_replay_v6(
            &input,
            500,
            42,
            "0.12.0",
            "2026-12-10T00:00:00Z",
        )
        .unwrap();

        let (hdr_str, bundle_slice) = unwrap_fs01_replay_v6(&exported.bytes).unwrap();
        let payload_off = u32::from_le_bytes(bundle_slice[36..40].try_into().unwrap()) as usize;

        let mut degraded_bundle = bundle_slice.to_vec();
        for slot in [86_usize, 89, 157, 160] {
            let off = payload_off + slot * 8;
            degraded_bundle[off..off + 8].copy_from_slice(&f64::NAN.to_le_bytes());
        }
        let wrapped_degraded = wrap_fs01_replay_v6(hdr_str.as_bytes(), &degraded_bundle).unwrap();
        let decoded = decode_replay_v6_to_episode_bundle_with_label(
            &wrapped_degraded,
            99,
            Some("  lap-shimmed.fs01replay  "),
        )
        .expect("degraded motion_ratio and rocker_residual_mm NaNs must decode cleanly");

        let dec_meta_len = u32::from_le_bytes(decoded[32..36].try_into().unwrap()) as usize;
        let dec_meta_str =
            core::str::from_utf8(&decoded[EPISODE_BUNDLE_HEADER_BYTES..EPISODE_BUNDLE_HEADER_BYTES + dec_meta_len])
                .unwrap();
        assert!(dec_meta_str.contains("\"episodeEpoch\":99,"));
        assert!(dec_meta_str.contains("\"stepHz\":500,"));
        assert!(dec_meta_str.contains("\"sampleHz\":100,"));
        assert!(dec_meta_str.contains("\"label\":\"lap-shimmed.fs01replay\""));
        let dec_meta = json_lite::parse(dec_meta_str).unwrap();
        assert_eq!(dec_meta.get("episodeEpoch"), Some(&JVal::Uint(99)));
        assert_eq!(dec_meta.get("stepHz"), Some(&JVal::Uint(500)));
        let corners = dec_meta
            .get("tracks")
            .and_then(JVal::as_array)
            .unwrap()[0]
            .get("geometrySnapshot")
            .and_then(|g| g.get("corners"))
            .and_then(JVal::as_array)
            .unwrap();
        assert!(
            (corners[0].get("camberShimRad").and_then(JVal::as_f64).unwrap() - 2.5 * DEG).abs()
                < 1e-12
        );
        assert!(
            (corners[1].get("camberShimRad").and_then(JVal::as_f64).unwrap() - (-2.5 * DEG)).abs()
                < 1e-12
        );
        assert!(
            (corners[2].get("camberShimRad").and_then(JVal::as_f64).unwrap() - (-1.5 * DEG)).abs()
                < 1e-12
        );
        assert!(
            (corners[3].get("camberShimRad").and_then(JVal::as_f64).unwrap() - 1.5 * DEG).abs()
                < 1e-12
        );

        let mut inf_allowed = bundle_slice.to_vec();
        let inf_off = payload_off + 157 * 8;
        inf_allowed[inf_off..inf_off + 8].copy_from_slice(&f64::INFINITY.to_le_bytes());
        let wrapped_inf = wrap_fs01_replay_v6(hdr_str.as_bytes(), &inf_allowed).unwrap();
        assert_eq!(
            decode_replay_v6_to_episode_bundle(&wrapped_inf, 1)
                .unwrap_err()
                .code,
            "E_REPLAY_INCOMPATIBLE"
        );

        let orig_meta_len = u32::from_le_bytes(bundle_slice[32..36].try_into().unwrap()) as usize;
        let orig_meta_str =
            core::str::from_utf8(&bundle_slice[EPISODE_BUNDLE_HEADER_BYTES..EPISODE_BUNDLE_HEADER_BYTES + orig_meta_len])
                .unwrap();
        let rebuild_with_meta = |mutated_meta: &str| -> Vec<u8> {
            let mb = mutated_meta.as_bytes();
            let new_off = (EPISODE_BUNDLE_HEADER_BYTES + mb.len() + 7) & !7;
            let mut b = Vec::with_capacity(new_off + (bundle_slice.len() - payload_off));
            b.extend_from_slice(&bundle_slice[0..32]);
            b.extend_from_slice(&(mb.len() as u32).to_le_bytes());
            b.extend_from_slice(&(new_off as u32).to_le_bytes());
            b.extend_from_slice(&bundle_slice[40..48]);
            b.extend_from_slice(mb);
            b.resize(new_off, 0);
            b.extend_from_slice(&bundle_slice[payload_off..]);
            wrap_fs01_replay_v6(hdr_str.as_bytes(), &b).unwrap()
        };

        for bad_meta in [
            orig_meta_str.replacen("\"frameWordOffset\":0", "\"frameWordOffset\":1", 1),
            orig_meta_str.replacen("\"telemetryWordOffset\":174", "\"telemetryWordOffset\":175", 1),
            orig_meta_str.replacen("\"id\":\"main\"", "\"id\":\"\"", 1),
            orig_meta_str.replacen("\"label\":\"Main\"", "\"label\":\"\"", 1),
            orig_meta_str.replacen("\"mode\":\"steady_trim\"", "\"mode\":\"dynamic\"", 1),
            orig_meta_str.replacen("\"stepHz\":500", "\"stepHz\":1000", 1),
            orig_meta_str.replacen("\"divergedAtSample\":null", "\"divergedAtSample\":999", 1),
            orig_meta_str.replacen("{", "{\"__proto__\":{},", 1),
        ] {
            let wrapped_bad = rebuild_with_meta(&bad_meta);
            assert_eq!(
                decode_replay_v6_to_episode_bundle(&wrapped_bad, 1)
                    .unwrap_err()
                    .code,
                "E_REPLAY_INCOMPATIBLE",
                "expected rejection for tampered meta: {bad_meta}"
            );
        }

        let bad_step_hz = json_lite::parse(
            r#"{"episodeEpoch":1,"tracks":[{"id":"main","label":"Main","vehicle":{},"setup":{}}],"stepHz":"bad","seed":0}"#,
        )
        .unwrap();
        assert_eq!(
            parse_episode_solve_request_lite(&bad_step_hz)
                .unwrap_err()
                .code,
            "E_BAD_CONFIG"
        );
        let proto_req = json_lite::parse(
            r#"{"episodeEpoch":1,"__proto__":{},"tracks":[{"id":"main","label":"Main","vehicle":{},"setup":{}}],"stepHz":500,"seed":0}"#,
        )
        .unwrap();
        assert_eq!(
            parse_episode_solve_request_lite(&proto_req)
                .unwrap_err()
                .code,
            "E_BAD_CONFIG"
        );

        let mut infeasible_input = PhysicsInputV1::default();
        infeasible_input.boundary.speed_kph = 200.0;
        infeasible_input.boundary.target_lat_g = 9.5;
        assert_eq!(
            export_episode_replay_v6(&infeasible_input, 500, 0, "0.12.0", "2026-12-10T00:00:00Z")
                .unwrap_err()
                .code,
            "E_INFEASIBLE"
        );
        let infeasible_req = single_track_req(
            infeasible_input.boundary,
            SetupV1::f1_2026_default(),
            None,
        );
        assert_eq!(EpisodeJob::new(infeasible_req).err().unwrap().code, "E_INFEASIBLE");
    }

    #[test]
    fn decode_replay_v6_enforces_duration_timebase_invariant() {
        assert!(validate_replay_duration(1, 0.0).is_ok());
        assert!(validate_replay_duration(15, 0.14).is_ok());
        assert!(validate_replay_duration(15, 0.14 + 5e-10).is_ok());
        assert!(validate_replay_duration(EPISODE_BUNDLE_MAX_SAMPLES, 60.0).is_ok());
        assert_eq!(
            validate_replay_duration(0, 0.0).unwrap_err().code,
            "E_REPLAY_INCOMPATIBLE"
        );
        assert_eq!(
            validate_replay_duration(EPISODE_BUNDLE_MAX_SAMPLES + 1, 60.01)
                .unwrap_err()
                .code,
            "E_REPLAY_INCOMPATIBLE"
        );
        assert_eq!(
            validate_replay_duration(1, -1e-12).unwrap_err().code,
            "E_REPLAY_INCOMPATIBLE"
        );
        assert_eq!(
            validate_replay_duration(15, f64::NAN).unwrap_err().code,
            "E_REPLAY_INCOMPATIBLE"
        );
        assert_eq!(
            validate_replay_duration(15, f64::INFINITY).unwrap_err().code,
            "E_REPLAY_INCOMPATIBLE"
        );
        assert_eq!(
            validate_replay_duration(15, 0.14 + 2e-9).unwrap_err().code,
            "E_REPLAY_INCOMPATIBLE"
        );

        let rewrite_durations = |exported_bytes: &[u8], hdr_dur: f64, trk_dur: f64| -> Vec<u8> {
            let (hdr_str, bundle_slice) = unwrap_fs01_replay_v6(exported_bytes).unwrap();
            let mut hdr_val = json_lite::parse(hdr_str).unwrap();
            json_lite::obj_insert(
                hdr_val.as_object_mut().unwrap(),
                "totalDurationS",
                JVal::Num(hdr_dur),
            );
            let mut hw = JsonWriter::with_capacity(hdr_str.len() + 32);
            hw.val(&hdr_val);
            let patched_hdr = hw.finish();

            let orig_meta_len = u32::from_le_bytes(bundle_slice[32..36].try_into().unwrap()) as usize;
            let orig_payload_off = u32::from_le_bytes(bundle_slice[36..40].try_into().unwrap()) as usize;
            let orig_meta_str = core::str::from_utf8(
                &bundle_slice[EPISODE_BUNDLE_HEADER_BYTES..EPISODE_BUNDLE_HEADER_BYTES + orig_meta_len],
            )
            .unwrap();
            let mut meta_val = json_lite::parse(orig_meta_str).unwrap();
            let first = meta_val
                .get_mut("tracks")
                .and_then(JVal::as_array_mut)
                .unwrap()[0]
                .as_object_mut()
                .unwrap();
            json_lite::obj_insert(first, "totalDurationS", JVal::Num(trk_dur));
            let mut mw = JsonWriter::with_capacity(orig_meta_len + 32);
            mw.val(&meta_val);
            let patched_meta = mw.finish();
            let mb = patched_meta.as_bytes();
            let new_off = (EPISODE_BUNDLE_HEADER_BYTES + mb.len() + 7) & !7;
            let mut b = Vec::with_capacity(new_off + (bundle_slice.len() - orig_payload_off));
            b.extend_from_slice(&bundle_slice[0..32]);
            b.extend_from_slice(&(mb.len() as u32).to_le_bytes());
            b.extend_from_slice(&(new_off as u32).to_le_bytes());
            b.extend_from_slice(&bundle_slice[40..48]);
            b.extend_from_slice(mb);
            b.resize(new_off, 0);
            b.extend_from_slice(&bundle_slice[orig_payload_off..]);
            wrap_fs01_replay_v6(patched_hdr.as_bytes(), &b).unwrap()
        };

        let mut steady_input = PhysicsInputV1::default();
        steady_input.boundary.speed_kph = 150.0;
        steady_input.boundary.speed_hold = true;
        let steady_exported = export_episode_replay_v6(
            &steady_input,
            500,
            7,
            "0.13.1",
            "2026-12-13T00:00:00Z",
        )
        .unwrap();
        let bad_steady = rewrite_durations(&steady_exported.bytes, 0.01, 0.01);
        assert_eq!(
            decode_replay_v6_to_episode_bundle_with_label(&bad_steady, 1, None)
                .unwrap_err()
                .code,
            "E_REPLAY_INCOMPATIBLE"
        );

        let bump = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.05, y: 0.0 },
                CurveKeyframeV1 { x: 0.2, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(15.0),
                cycles: None,
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        };
        let mut dyn_input = PhysicsInputV1::default();
        dyn_input.boundary.speed_kph = 120.0;
        dyn_input.boundary.speed_hold = true;
        dyn_input.excitation = Some(ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 0.25,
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
        });
        let dyn_exported = export_episode_replay_v6(
            &dyn_input,
            500,
            7,
            "0.13.1",
            "2026-12-13T00:00:00Z",
        )
        .unwrap();
        assert!(dyn_exported.sample_count > 1);
        let expected_dur =
            (dyn_exported.sample_count - 1) as f64 / f64::from(EPISODE_BUNDLE_SAMPLE_HZ);

        let within_tol = rewrite_durations(
            &dyn_exported.bytes,
            expected_dur + 5e-10,
            expected_dur + 5e-10,
        );
        assert!(decode_replay_v6_to_episode_bundle_with_label(&within_tol, 2, None).is_ok());

        for (hdr_dur, trk_dur) in [
            (expected_dur + 2e-9, expected_dur + 2e-9),
            (expected_dur + 0.01, expected_dur + 0.01),
            (expected_dur + 8e-10, expected_dur + 1.6e-9),
        ] {
            let tampered = rewrite_durations(&dyn_exported.bytes, hdr_dur, trk_dur);
            assert_eq!(
                decode_replay_v6_to_episode_bundle_with_label(&tampered, 3, None)
                    .unwrap_err()
                    .code,
                "E_REPLAY_INCOMPATIBLE"
            );
        }
    }

    #[test]
    fn fs02_solved_compare_bundle_carries_complete_per_track_replay_metadata() {
        let bump = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.05, y: 0.0 },
                CurveKeyframeV1 { x: 0.25, y: 0.0 },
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
            span: 0.35,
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
        let mut stiff = SetupV1::f1_2026_default();
        stiff.damper_rate_f *= 1.6;
        stiff.damper_rate_r *= 1.6;
        let mut soft = SetupV1::f1_2026_default();
        soft.damper_rate_f *= 0.35;
        soft.damper_rate_r *= 0.35;
        let req = EpisodeSolveRequest {
            episode_epoch: 42,
            tracks: vec![
                EpisodeTrackSpec {
                    id: "stiff".to_string(),
                    label: "Stiff".to_string(),
                    vehicle: VehicleSpecV1::f1_2026_default(),
                    setup: stiff,
                },
                EpisodeTrackSpec {
                    id: "soft".to_string(),
                    label: "Soft".to_string(),
                    vehicle: VehicleSpecV1::f1_2026_default(),
                    setup: soft,
                },
            ],
            boundary: BoundaryConditionV1 {
                speed_kph: 160.0,
                speed_hold: true,
                ..BoundaryConditionV1::default()
            },
            excitation: Some(exc.clone()),
            driver: DriverSpecV1::f1_2026_default(),
            step_hz: 500,
            seed: 12345,
            chunk_samples: 64,
        };
        let bundle = solve_episode_bundle(&req).unwrap();
        let bytes = encode_episode_bundle_binary(&bundle);
        let meta_len = u32::from_le_bytes(bytes[32..36].try_into().unwrap()) as usize;
        let meta_str = core::str::from_utf8(
            &bytes[EPISODE_BUNDLE_HEADER_BYTES..EPISODE_BUNDLE_HEADER_BYTES + meta_len],
        )
        .unwrap();
        let meta = json_lite::parse(meta_str).unwrap();
        assert_eq!(meta.get("appVersion").and_then(JVal::as_str), Some(env!("CARGO_PKG_VERSION")));
        assert_eq!(meta.get("protocolVersion").and_then(JVal::as_u64), Some(u64::from(PROTOCOL_VERSION)));
        assert_eq!(meta.get("seed").and_then(JVal::as_u64), Some(12345));
        assert_eq!(meta.get("stepHz").and_then(JVal::as_u64), Some(500));
        assert_eq!(meta.get("sampleHz").and_then(JVal::as_u64), Some(100));
        assert_eq!(meta.get("frameStride").and_then(JVal::as_u64), Some(FRAME_PAIR_SCALAR_COUNT as u64));
        assert_eq!(
            meta.get("telemetryStride").and_then(JVal::as_u64),
            Some(TELEMETRY_SAMPLE_SCALAR_COUNT as u64)
        );
        let tracks = meta.get("tracks").and_then(JVal::as_array).unwrap();
        assert_eq!(tracks.len(), 2);
        let mut hashes = Vec::new();
        for (idx, tr) in tracks.iter().enumerate() {
            let snap_val = tr
                .get("geometrySnapshot")
                .and_then(|g| g.get("inputSnapshot"))
                .expect("every solved track must carry inputSnapshot");
            let parsed_input = wire::parse_physics_input_lite(snap_val, "inputSnapshot").unwrap();
            let expected_hash = physics_input_hash_hex(&parsed_input, 500, 12345).unwrap();
            let actual_hash = tr.get("inputHash").and_then(JVal::as_str).unwrap();
            assert_eq!(actual_hash, expected_hash);
            assert!(tr.get("initialTrim").and_then(JVal::as_object).is_some());
            assert!(tr.get("departureReason").is_some());
            assert!(tr.get("summary").and_then(JVal::as_object).is_some());
            let sc = tr.get("sampleCount").and_then(JVal::as_u64).unwrap() as usize;
            let dur = tr.get("totalDurationS").and_then(JVal::as_f64).unwrap();
            validate_replay_duration(sc, dur).unwrap();
            assert_eq!(parsed_input.setup.damper_rate_f, req.tracks[idx].setup.damper_rate_f);
            hashes.push(actual_hash.to_string());
        }
        assert_ne!(hashes[0], hashes[1]);
    }
}
