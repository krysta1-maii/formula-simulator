use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use fs01_physics::episode::{
    decode_replay_v6_to_episode_bundle, encode_episode_bundle_binary, export_episode_replay_v6,
    parse_episode_solve_request_lite, solve_episode_bundle_parallel,
    solve_episode_bundle_parallel_cancellable,
};
#[cfg(test)]
use fs01_physics::episode::solve_episode_bundle_parallel_cancellable_with_hook;
use fs01_physics::feasibility::{evaluate_feasibility_and_slices, FeasibilityReportV1};
use fs01_physics::json_lite::{self, obj_get, JVal};
use fs01_physics::replay::{FS01_REPLAY_MAX_UNCOMPRESSED_BYTES, MAX_SAFE_SEED};
use fs01_physics::wire;
use tauri::ipc::{InvokeBody, InvokeResponseBody, Request, Response};
use tauri::State;

use crate::error::DesktopError;

const MAX_PRE_CANCELLED_EPOCHS: usize = 64;

#[derive(Default)]
struct EpisodeRegistry {
    latest_epoch: u64,
    active: HashMap<u64, Arc<AtomicBool>>,
    pre_cancelled: VecDeque<u64>,
}

#[derive(Default)]
pub struct EpisodeHostState {
    inner: Mutex<EpisodeRegistry>,
}

impl EpisodeHostState {
    pub fn begin_epoch(&self, episode_epoch: u64) -> Option<Arc<AtomicBool>> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if episode_epoch < guard.latest_epoch {
            return None;
        }
        if let Some(pos) = guard.pre_cancelled.iter().position(|&e| e == episode_epoch) {
            guard.pre_cancelled.remove(pos);
            return None;
        }
        if episode_epoch > guard.latest_epoch {
            guard.latest_epoch = episode_epoch;
        }
        for (&active_epoch, flag) in &guard.active {
            if active_epoch <= episode_epoch {
                flag.store(true, Ordering::Release);
            }
        }
        let token = Arc::new(AtomicBool::new(false));
        guard.active.insert(episode_epoch, Arc::clone(&token));
        Some(token)
    }

    pub fn cancel_epoch(&self, episode_epoch: u64) -> bool {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(flag) = guard.active.get(&episode_epoch) {
            flag.store(true, Ordering::Release);
            return true;
        }
        if episode_epoch >= guard.latest_epoch && !guard.pre_cancelled.contains(&episode_epoch) {
            if guard.pre_cancelled.len() >= MAX_PRE_CANCELLED_EPOCHS {
                guard.pre_cancelled.pop_front();
            }
            guard.pre_cancelled.push_back(episode_epoch);
        }
        false
    }

    pub fn cancel_all(&self) -> usize {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut count = 0;
        for flag in guard.active.values() {
            flag.store(true, Ordering::Release);
            count += 1;
        }
        count
    }

    pub fn preempt_for_replay(&self, episode_epoch: u64) -> usize {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if episode_epoch > guard.latest_epoch {
            guard.latest_epoch = episode_epoch;
        }
        let mut count = 0;
        for (&active_epoch, flag) in &guard.active {
            if episode_epoch == 0 || active_epoch <= episode_epoch {
                flag.store(true, Ordering::Release);
                count += 1;
            }
        }
        count
    }

    pub fn finish_epoch(&self, episode_epoch: u64, token: &Arc<AtomicBool>) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard
            .active
            .get(&episode_epoch)
            .is_some_and(|current| Arc::ptr_eq(current, token))
        {
            guard.active.remove(&episode_epoch);
        }
    }

    #[cfg(test)]
    pub fn active_count(&self) -> usize {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).active.len()
    }
}

struct ActiveEpochGuard<'a> {
    state: &'a EpisodeHostState,
    episode_epoch: u64,
    token: Arc<AtomicBool>,
}

impl Drop for ActiveEpochGuard<'_> {
    fn drop(&mut self) {
        self.state.finish_epoch(self.episode_epoch, &self.token);
    }
}

pub fn solve_episode_bundle_raw_bytes(request_json: &str) -> Result<Vec<u8>, DesktopError> {
    let val = json_lite::parse(request_json)
        .map_err(|e| DesktopError::new("E_BAD_MESSAGE", e.message))?;
    let req = parse_episode_solve_request_lite(&val)
        .map_err(|e| DesktopError::new(e.code, e.message))?;
    let bundle = solve_episode_bundle_parallel(&req)
        .map_err(|e| DesktopError::new(e.code, e.message))?;
    Ok(encode_episode_bundle_binary(&bundle))
}

pub fn solve_episode_bundle_raw_bytes_with_state(
    request_json: &str,
    state: &EpisodeHostState,
) -> Result<Option<Vec<u8>>, DesktopError> {
    let val = json_lite::parse(request_json)
        .map_err(|e| DesktopError::new("E_BAD_MESSAGE", e.message))?;
    let req = parse_episode_solve_request_lite(&val)
        .map_err(|e| DesktopError::new(e.code, e.message))?;
    let Some(cancel_token) = state.begin_epoch(req.episode_epoch) else {
        return Ok(None);
    };
    let _guard = ActiveEpochGuard {
        state,
        episode_epoch: req.episode_epoch,
        token: Arc::clone(&cancel_token),
    };
    let Some(bundle) = solve_episode_bundle_parallel_cancellable(&req, &cancel_token)
        .map_err(|e| DesktopError::new(e.code, e.message))?
    else {
        return Ok(None);
    };
    if cancel_token.load(Ordering::Acquire) {
        return Ok(None);
    }
    Ok(Some(encode_episode_bundle_binary(&bundle)))
}

#[cfg(test)]
fn solve_episode_bundle_raw_bytes_with_state_and_hook<F>(
    request_json: &str,
    state: &EpisodeHostState,
    on_chunk: F,
) -> Result<Option<Vec<u8>>, DesktopError>
where
    F: Fn(usize, usize) + Sync,
{
    let val = json_lite::parse(request_json)
        .map_err(|e| DesktopError::new("E_BAD_MESSAGE", e.message))?;
    let req = parse_episode_solve_request_lite(&val)
        .map_err(|e| DesktopError::new(e.code, e.message))?;
    let Some(cancel_token) = state.begin_epoch(req.episode_epoch) else {
        return Ok(None);
    };
    let _guard = ActiveEpochGuard {
        state,
        episode_epoch: req.episode_epoch,
        token: Arc::clone(&cancel_token),
    };
    let Some(bundle) =
        solve_episode_bundle_parallel_cancellable_with_hook(&req, &cancel_token, on_chunk)
            .map_err(|e| DesktopError::new(e.code, e.message))?
    else {
        return Ok(None);
    };
    if cancel_token.load(Ordering::Acquire) {
        return Ok(None);
    }
    Ok(Some(encode_episode_bundle_binary(&bundle)))
}

#[tauri::command]
pub async fn fs01_solve_episode_bundle(
    request_json: String,
    state: State<'_, Arc<EpisodeHostState>>,
) -> Result<Response, DesktopError> {
    let state_clone = Arc::clone(state.inner());
    let maybe_bytes = tauri::async_runtime::spawn_blocking(move || {
        solve_episode_bundle_raw_bytes_with_state(&request_json, &state_clone)
    })
    .await
    .map_err(|e| DesktopError::internal(format!("episode bundle solver panicked: {e}")))??;

    match maybe_bytes {
        Some(bytes) => Ok(Response::new(InvokeResponseBody::Raw(bytes))),
        None => Err(DesktopError::new(
            "E_CANCELLED",
            "episode bundle solve cancelled",
        )),
    }
}

pub fn evaluate_feasibility_and_slices_from_json(
    request_json: &str,
) -> Result<FeasibilityReportV1, DesktopError> {
    let val = json_lite::parse(request_json)
        .map_err(|e| DesktopError::bad_message(e.message))?;
    let req = wire::parse_feasibility_eval_request_lite(&val)?;
    Ok(evaluate_feasibility_and_slices(&req))
}

#[tauri::command]
pub async fn fs01_evaluate_feasibility_and_slices(
    request_json: String,
) -> Result<FeasibilityReportV1, DesktopError> {
    tauri::async_runtime::spawn_blocking(move || {
        evaluate_feasibility_and_slices_from_json(&request_json)
    })
    .await
    .map_err(|e| DesktopError::internal(format!("feasibility evaluator panicked: {e}")))?
}

pub fn export_episode_replay_v6_raw_bytes(request_json: &str) -> Result<Vec<u8>, DesktopError> {
    let val = json_lite::parse(request_json)
        .map_err(|e| DesktopError::bad_message(e.message))?;
    let obj = val
        .as_object()
        .ok_or_else(|| DesktopError::bad_message("export replay request must be a JSON object"))?;
    for (k, _) in obj {
        if matches!(k.as_str(), "__proto__" | "constructor" | "prototype") {
            return Err(DesktopError::bad_config(format!(
                "exportReplay.{k}: forbidden key"
            )));
        }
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
            return Err(DesktopError::bad_config(format!(
                "exportReplay.{k}: unknown field"
            )));
        }
    }
    if let Some(fmt) = obj_get(obj, "format") {
        if fmt.as_str() != Some("fs01replay") {
            return Err(DesktopError::unsupported(
                "native replay exporter only emits fs01replay FS01RPL6 containers",
            ));
        }
    }
    if let Some(comp) = obj_get(obj, "compression") {
        if comp.as_str() != Some("none") {
            return Err(DesktopError::unsupported(
                "native replay exporter emits uncompressed FS01RPL6 containers",
            ));
        }
    }
    let input_val = obj_get(obj, "input")
        .ok_or_else(|| DesktopError::bad_config("exportReplay.input: missing input"))?;
    let input = wire::parse_physics_input_lite(input_val, "exportReplay.input")?;
    let step_hz = match obj_get(obj, "stepHz") {
        None => 500_u32,
        Some(v) => match v.as_u64() {
            Some(hz) if matches!(hz, 500 | 1000 | 2000) => hz as u32,
            _ => {
                return Err(DesktopError::bad_config(
                    "exportReplay.stepHz: must be 500, 1000, or 2000",
                ));
            }
        },
    };
    let seed = match obj_get(obj, "seed") {
        None => 0_u64,
        Some(v) => v
            .as_u64()
            .filter(|&s| s <= MAX_SAFE_SEED)
            .ok_or_else(|| {
                DesktopError::bad_config("exportReplay.seed: must be an integer in [0, 2^53-1]")
            })?,
    };
    let app_version = match obj_get(obj, "appVersion") {
        None | Some(JVal::Null) => env!("CARGO_PKG_VERSION"),
        Some(v) => v
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                DesktopError::bad_config("exportReplay.appVersion: non-empty string required")
            })?,
    };
    let created_at = match obj_get(obj, "createdAt") {
        None | Some(JVal::Null) => "1970-01-01T00:00:00.000Z",
        Some(v) => v
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                DesktopError::bad_config("exportReplay.createdAt: non-empty string required")
            })?,
    };
    let exported = export_episode_replay_v6(&input, step_hz, seed, app_version, created_at)?;
    Ok(exported.bytes)
}

#[tauri::command]
pub async fn fs01_export_episode_replay(request_json: String) -> Result<Response, DesktopError> {
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        export_episode_replay_v6_raw_bytes(&request_json)
    })
    .await
    .map_err(|e| DesktopError::internal(format!("replay exporter panicked: {e}")))??;
    Ok(Response::new(InvokeResponseBody::Raw(bytes)))
}

pub fn validate_replay_decode_args(
    payload_len: usize,
    episode_epoch: u64,
) -> Result<(), DesktopError> {
    if episode_epoch > MAX_SAFE_SEED {
        return Err(DesktopError::bad_message(
            "episode_epoch exceeds MAX_SAFE_SEED (2^53 - 1)",
        ));
    }
    if payload_len > FS01_REPLAY_MAX_UNCOMPRESSED_BYTES {
        return Err(DesktopError::replay_incompatible(
            "replay payload exceeds 64 MiB uncompressed limit",
        ));
    }
    Ok(())
}

pub fn decode_episode_replay_v6_raw_bytes(
    bytes: &[u8],
    episode_epoch: u64,
) -> Result<Vec<u8>, DesktopError> {
    validate_replay_decode_args(bytes.len(), episode_epoch)?;
    Ok(decode_replay_v6_to_episode_bundle(bytes, episode_epoch)?)
}

pub fn decode_episode_replay_v6_raw_bytes_with_state(
    bytes: &[u8],
    episode_epoch: u64,
    state: &EpisodeHostState,
) -> Result<Vec<u8>, DesktopError> {
    validate_replay_decode_args(bytes.len(), episode_epoch)?;
    state.preempt_for_replay(episode_epoch);
    Ok(decode_replay_v6_to_episode_bundle(bytes, episode_epoch)?)
}

#[tauri::command]
pub async fn fs01_decode_episode_replay(
    request: Request<'_>,
    state: State<'_, Arc<EpisodeHostState>>,
) -> Result<Response, DesktopError> {
    let episode_epoch = match request.headers().get("x-fs01-episode-epoch") {
        None => 0_u64,
        Some(header_val) => header_val
            .to_str()
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .ok_or_else(|| DesktopError::bad_message("invalid x-fs01-episode-epoch header"))?,
    };
    let payload = match request.body() {
        InvokeBody::Raw(bytes) => {
            validate_replay_decode_args(bytes.len(), episode_epoch)?;
            bytes.clone()
        }
        InvokeBody::Json(_) => {
            return Err(DesktopError::unsupported(
                "fs01_decode_episode_replay requires InvokeBody::Raw binary payload",
            ));
        }
    };
    state.preempt_for_replay(episode_epoch);
    let bundle_bytes = tauri::async_runtime::spawn_blocking(move || {
        decode_episode_replay_v6_raw_bytes(&payload, episode_epoch)
    })
    .await
    .map_err(|e| DesktopError::internal(format!("replay decoder panicked: {e}")))??;
    Ok(Response::new(InvokeResponseBody::Raw(bundle_bytes)))
}

#[tauri::command]
pub fn fs01_cancel_episode_bundle(
    episode_epoch: u64,
    state: State<'_, Arc<EpisodeHostState>>,
) -> bool {
    state.cancel_epoch(episode_epoch)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use std::sync::Barrier;

    use fs01_physics::{
        episode::{
            EPISODE_BUNDLE_FLAG_DYNAMIC, EPISODE_BUNDLE_FLAG_IMPORTED_FILE,
            EPISODE_BUNDLE_HEADER_BYTES, EPISODE_BUNDLE_MAGIC, EPISODE_BUNDLE_VERSION,
        },
        frame_pack::FRAME_PAIR_SCALAR_COUNT,
        replay::FS01_REPLAY_MAGIC,
        telemetry::TELEMETRY_SAMPLE_SCALAR_COUNT,
    };

    use crate::file_io::validate_replay_magic;

    fn long_four_track_request_json(episode_epoch: u64, span_s: f64) -> String {
        format!(
            r#"{{
              "episodeEpoch": {episode_epoch},
              "tracks": [
                {{ "id": "t0", "label": "T0", "vehicle": {{}}, "setup": {{ "torsionRateF": 1050, "torsionRateR": 1250 }} }},
                {{ "id": "t1", "label": "T1", "vehicle": {{}}, "setup": {{ "torsionRateF": 1400, "torsionRateR": 1650 }} }},
                {{ "id": "t2", "label": "T2", "vehicle": {{}}, "setup": {{ "torsionRateF": 1750, "torsionRateR": 2000 }} }},
                {{ "id": "t3", "label": "T3", "vehicle": {{}}, "setup": {{ "torsionRateF": 2150, "torsionRateR": 2400 }} }}
              ],
              "boundary": {{ "speedKph": 160, "targetLatG": 0, "slopeDeg": 0, "bankDeg": 0, "surfaceGrip": 1.4, "speedHold": true }},
              "excitation": {{
                "domain": "time_t",
                "span": {span_s},
                "road": {{
                  "dispatchMode": "all",
                  "corners": [
                    {{ "keyframes": [{{ "x": 0.5, "y": 0 }}, {{ "x": 1.2, "y": 0 }}], "segments": [{{ "kind": "bump", "amplitude": 18 }}], "clampOutside": false }},
                    {{ "keyframes": [{{ "x": 0.5, "y": 0 }}, {{ "x": 1.2, "y": 0 }}], "segments": [{{ "kind": "bump", "amplitude": 18 }}], "clampOutside": false }},
                    {{ "keyframes": [{{ "x": 0.5, "y": 0 }}, {{ "x": 1.2, "y": 0 }}], "segments": [{{ "kind": "bump", "amplitude": 18 }}], "clampOutside": false }},
                    {{ "keyframes": [{{ "x": 0.5, "y": 0 }}, {{ "x": 1.2, "y": 0 }}], "segments": [{{ "kind": "bump", "amplitude": 18 }}], "clampOutside": false }}
                  ]
                }},
                "grip": null,
                "aero": null,
                "driver": null
              }},
              "stepHz": 500,
              "seed": 0,
              "chunkSamples": 64
            }}"#
        )
    }

    #[test]
    fn desktop_rayon_steady_trim_returns_valid_fs02_v2_single_frame() {
        let req = r#"{
          "episodeEpoch": 3,
          "tracks": [
            { "id": "main", "label": "Main", "vehicle": {}, "setup": { "torsionRateF": 1650 } }
          ],
          "boundary": { "speedKph": 200, "targetLatG": 0, "slopeDeg": 0, "bankDeg": 0, "surfaceGrip": 1.4, "speedHold": true },
          "excitation": null,
          "stepHz": 500,
          "seed": 0
        }"#;

        let raw = solve_episode_bundle_raw_bytes(req).expect("steady trim FS02 v2");
        assert_eq!(&raw[0..4], &EPISODE_BUNDLE_MAGIC);
        assert_eq!(
            u32::from_le_bytes(raw[4..8].try_into().unwrap()),
            EPISODE_BUNDLE_VERSION
        );
        assert_eq!(u32::from_le_bytes(raw[8..12].try_into().unwrap()), 1);
        assert_eq!(
            u32::from_le_bytes(raw[12..16].try_into().unwrap()) as usize,
            FRAME_PAIR_SCALAR_COUNT
        );
        assert_eq!(
            u32::from_le_bytes(raw[16..20].try_into().unwrap()) as usize,
            TELEMETRY_SAMPLE_SCALAR_COUNT
        );
        assert_eq!(u32::from_le_bytes(raw[28..32].try_into().unwrap()), 0);
        let meta_len = u32::from_le_bytes(raw[32..36].try_into().unwrap()) as usize;
        let payload_off = u32::from_le_bytes(raw[36..40].try_into().unwrap()) as usize;
        let total_f = u32::from_le_bytes(raw[40..44].try_into().unwrap()) as usize;
        let total_t = u32::from_le_bytes(raw[44..48].try_into().unwrap()) as usize;
        assert_eq!(payload_off, (EPISODE_BUNDLE_HEADER_BYTES + meta_len + 7) & !7);
        assert_eq!(payload_off % 8, 0);
        assert_eq!(total_f, FRAME_PAIR_SCALAR_COUNT);
        assert_eq!(total_t, TELEMETRY_SAMPLE_SCALAR_COUNT);
        assert_eq!(raw.len(), payload_off + (total_f + total_t) * 8);

        let meta: serde_json::Value = serde_json::from_slice(
            &raw[EPISODE_BUNDLE_HEADER_BYTES..EPISODE_BUNDLE_HEADER_BYTES + meta_len],
        )
        .expect("FS02 v2 meta JSON");
        let track = &meta["tracks"][0];
        assert_eq!(track["terminationKind"], "steady_point");
        assert!(track["settlingTimeS"].is_null());
        assert_eq!(track["totalDurationS"], 0.0);
        assert_eq!(track["geometrySnapshot"]["corners"].as_array().unwrap().len(), 4);
        assert_eq!(track["geometrySnapshot"]["cartridges"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn desktop_rayon_dynamic_multi_track_returns_valid_fs02_v2_binary() {
        let req = r#"{
          "episodeEpoch": 11,
          "tracks": [
            { "id": "soft", "label": "Soft", "vehicle": {}, "setup": { "torsionRateF": 1100, "torsionRateR": 1300 } },
            { "id": "stiff", "label": "Stiff", "vehicle": {}, "setup": { "torsionRateF": 2200, "torsionRateR": 2400 } }
          ],
          "boundary": { "speedKph": 160, "targetLatG": 0, "slopeDeg": 0, "bankDeg": 0, "surfaceGrip": 1.4, "speedHold": true },
          "excitation": {
            "domain": "distance_x",
            "span": 30.0,
            "road": {
              "dispatchMode": "left",
              "corners": [
                { "keyframes": [{ "x": 5, "y": 0 }, { "x": 8, "y": 0 }], "segments": [{ "kind": "bump", "amplitude": 22 }], "clampOutside": false },
                null,
                { "keyframes": [{ "x": 5, "y": 0 }, { "x": 8, "y": 0 }], "segments": [{ "kind": "bump", "amplitude": 22 }], "clampOutside": false },
                null
              ]
            },
            "grip": null,
            "aero": null,
            "driver": null
          },
          "stepHz": 500,
          "seed": 1
        }"#;

        let raw = solve_episode_bundle_raw_bytes(req).expect("dynamic multi-track FS02 v2");
        assert_eq!(&raw[0..4], &EPISODE_BUNDLE_MAGIC);
        assert_eq!(
            u32::from_le_bytes(raw[4..8].try_into().unwrap()),
            EPISODE_BUNDLE_VERSION
        );
        assert_eq!(u32::from_le_bytes(raw[8..12].try_into().unwrap()), 2);
        assert_eq!(
            u32::from_le_bytes(raw[28..32].try_into().unwrap()),
            EPISODE_BUNDLE_FLAG_DYNAMIC
        );
        let meta_len = u32::from_le_bytes(raw[32..36].try_into().unwrap()) as usize;
        let payload_off = u32::from_le_bytes(raw[36..40].try_into().unwrap()) as usize;
        let total_f = u32::from_le_bytes(raw[40..44].try_into().unwrap()) as usize;
        let total_t = u32::from_le_bytes(raw[44..48].try_into().unwrap()) as usize;
        assert_eq!(payload_off % 8, 0);
        assert!(raw[EPISODE_BUNDLE_HEADER_BYTES + meta_len..payload_off]
            .iter()
            .all(|&b| b == 0));
        assert_eq!(raw.len(), payload_off + (total_f + total_t) * 8);
        assert!(total_f >= 150 * FRAME_PAIR_SCALAR_COUNT);
        assert!(total_t >= 150 * TELEMETRY_SAMPLE_SCALAR_COUNT);

        let meta: serde_json::Value = serde_json::from_slice(
            &raw[EPISODE_BUNDLE_HEADER_BYTES..EPISODE_BUNDLE_HEADER_BYTES + meta_len],
        )
        .expect("dynamic meta JSON");
        let tracks = meta["tracks"].as_array().unwrap();
        assert_eq!(tracks.len(), 2);
        assert_eq!(tracks[0]["sampleCount"], tracks[1]["sampleCount"]);
        assert!(tracks[0]["terminationKind"].as_str().is_some());
    }

    #[test]
    fn desktop_evaluate_feasibility_and_slices_covers_feasible_infeasible_and_l1_reject() {
        let feasible_req = r#"{
          "input": {
            "vehicle": {},
            "setup": {},
            "boundary": { "speedKph": 200, "targetLatG": 1.5, "slopeDeg": 0, "bankDeg": 0, "surfaceGrip": 1.4, "speedHold": true },
            "excitation": null
          },
          "parameterRanges": [
            { "path": "setup.torsionRateF", "min": 900, "max": 2600 },
            { "path": "boundary.targetLatG", "min": -5.0, "max": 5.0 }
          ]
        }"#;
        let report = evaluate_feasibility_and_slices_from_json(feasible_req)
            .expect("feasible request succeeds");
        assert!(report.feasible);
        assert!(report.violations.is_empty());
        assert_eq!(report.slices.len(), 2);
        assert!(!report.slices[0].intervals.is_empty());
        assert!(!report.slices[1].intervals.is_empty());

        let infeasible_req = r#"{
          "input": {
            "vehicle": {},
            "setup": {},
            "boundary": { "speedKph": 200, "targetLatG": 9.5, "slopeDeg": 0, "bankDeg": 0, "surfaceGrip": 1.4, "speedHold": true },
            "excitation": null
          },
          "parameterRanges": [
            { "path": "boundary.targetLatG", "min": 0.0, "max": 10.0 }
          ]
        }"#;
        let bad_report = evaluate_feasibility_and_slices_from_json(infeasible_req)
            .expect("infeasible request returns report");
        assert!(!bad_report.feasible);
        assert!(!bad_report.violations.is_empty());
        assert_eq!(bad_report.slices.len(), 1);
        assert!(bad_report.slices[0].best_approach_value.is_finite());

        let bad_l1 = r#"{
          "input": { "vehicle": { "dryMass": -10 } },
          "parameterRanges": []
        }"#;
        assert_eq!(
            evaluate_feasibility_and_slices_from_json(bad_l1)
                .unwrap_err()
                .code,
            "E_BAD_CONFIG"
        );

        let bad_range = r#"{
          "input": {},
          "parameterRanges": [{ "path": "setup.fuelMass", "min": 50, "max": 10 }]
        }"#;
        assert_eq!(
            evaluate_feasibility_and_slices_from_json(bad_range)
                .unwrap_err()
                .code,
            "E_BAD_CONFIG"
        );
    }

    #[test]
    fn desktop_fs01rpl6_export_decode_roundtrip_and_rejects_legacy_rpl5() {
        let export_req = r#"{
          "input": {
            "vehicle": {},
            "setup": { "torsionRateF": 1500, "torsionRateR": 1750 },
            "boundary": { "speedKph": 140, "targetLatG": 0, "slopeDeg": 0, "bankDeg": 0, "surfaceGrip": 1.4, "speedHold": true },
            "excitation": {
              "domain": "time_t",
              "span": 0.6,
              "road": {
                "dispatchMode": "all",
                "corners": [
                  { "keyframes": [{ "x": 0.1, "y": 0 }, { "x": 0.35, "y": 0 }], "segments": [{ "kind": "bump", "amplitude": 15 }], "clampOutside": false },
                  { "keyframes": [{ "x": 0.1, "y": 0 }, { "x": 0.35, "y": 0 }], "segments": [{ "kind": "bump", "amplitude": 15 }], "clampOutside": false },
                  { "keyframes": [{ "x": 0.1, "y": 0 }, { "x": 0.35, "y": 0 }], "segments": [{ "kind": "bump", "amplitude": 15 }], "clampOutside": false },
                  { "keyframes": [{ "x": 0.1, "y": 0 }, { "x": 0.35, "y": 0 }], "segments": [{ "kind": "bump", "amplitude": 15 }], "clampOutside": false }
                ]
              },
              "grip": null,
              "aero": null,
              "driver": null
            }
          },
          "stepHz": 500,
          "seed": 7,
          "format": "fs01replay",
          "compression": "none"
        }"#;

        let container = export_episode_replay_v6_raw_bytes(export_req)
            .expect("export FS01RPL6 container");
        assert_eq!(&container[0..8], &FS01_REPLAY_MAGIC);
        assert!(validate_replay_magic(&container).is_ok());

        let decoded_bundle = decode_episode_replay_v6_raw_bytes(&container, 77)
            .expect("decode FS01RPL6 container to FS02 v2");
        assert_eq!(&decoded_bundle[0..4], &EPISODE_BUNDLE_MAGIC);
        assert_eq!(
            u32::from_le_bytes(decoded_bundle[4..8].try_into().unwrap()),
            EPISODE_BUNDLE_VERSION
        );
        let flags = u32::from_le_bytes(decoded_bundle[28..32].try_into().unwrap());
        assert_ne!(flags & EPISODE_BUNDLE_FLAG_IMPORTED_FILE, 0);
        let meta_len = u32::from_le_bytes(decoded_bundle[32..36].try_into().unwrap()) as usize;
        let meta: serde_json::Value = serde_json::from_slice(
            &decoded_bundle[EPISODE_BUNDLE_HEADER_BYTES..EPISODE_BUNDLE_HEADER_BYTES + meta_len],
        )
        .expect("decoded bundle meta");
        assert_eq!(meta["episodeEpoch"].as_f64(), Some(77.0));
        assert_eq!(meta["sourceKind"], "imported-file");

        let mut legacy = container.clone();
        legacy[7] = b'5';
        assert_eq!(
            decode_episode_replay_v6_raw_bytes(&legacy, 1)
                .unwrap_err()
                .code,
            "E_REPLAY_INCOMPATIBLE"
        );
    }

    #[test]
    fn host02_multi_track_cancel_epoch_stops_rayon_within_one_chunk() {
        let state = EpisodeHostState::default();
        let req = long_four_track_request_json(21, 20.0);
        let track_chunks = [
            AtomicUsize::new(0),
            AtomicUsize::new(0),
            AtomicUsize::new(0),
            AtomicUsize::new(0),
        ];
        let cancel_invoked = AtomicBool::new(false);

        let res = solve_episode_bundle_raw_bytes_with_state_and_hook(
            &req,
            &state,
            |track_idx, _stepped| {
                track_chunks[track_idx].fetch_add(1, Ordering::Relaxed);
                if !cancel_invoked.swap(true, Ordering::AcqRel) {
                    assert!(
                        state.cancel_epoch(21),
                        "cancel_epoch must find active epoch 21"
                    );
                }
            },
        )
        .expect("cancelled solve returns Ok(None)");

        assert!(res.is_none(), "cancelled solve must not encode FS02");
        assert_eq!(state.active_count(), 0, "finished cancelled epoch must clean up registry");
        let counts: Vec<usize> = track_chunks
            .iter()
            .map(|c| c.load(Ordering::Relaxed))
            .collect();
        assert!(counts.iter().sum::<usize>() >= 1);
        for (idx, &n) in counts.iter().enumerate() {
            assert!(
                n <= 1,
                "track {idx} must stop within 1 chunk on cancel_epoch, ran {n} chunks ({counts:?})"
            );
        }
    }

    #[test]
    fn host02_higher_epoch_preempts_inflight_rayon_solve_and_commits_latest() {
        let state = Arc::new(EpisodeHostState::default());
        let first_chunk_reached = Arc::new(Barrier::new(2));
        let first_chunk_signalled = Arc::new(AtomicBool::new(false));
        let old_track_chunks = Arc::new([
            AtomicUsize::new(0),
            AtomicUsize::new(0),
            AtomicUsize::new(0),
            AtomicUsize::new(0),
        ]);

        let state_bg = Arc::clone(&state);
        let barrier_bg = Arc::clone(&first_chunk_reached);
        let signalled_bg = Arc::clone(&first_chunk_signalled);
        let chunks_bg = Arc::clone(&old_track_chunks);

        let old_handle = std::thread::spawn(move || {
            let old_req = long_four_track_request_json(100, 30.0);
            solve_episode_bundle_raw_bytes_with_state_and_hook(
                &old_req,
                &state_bg,
                |track_idx, _stepped| {
                    chunks_bg[track_idx].fetch_add(1, Ordering::Relaxed);
                    if !signalled_bg.swap(true, Ordering::AcqRel) {
                        barrier_bg.wait();
                    }
                },
            )
        });

        first_chunk_reached.wait();
        let new_req = long_four_track_request_json(101, 0.8);
        let new_bytes = solve_episode_bundle_raw_bytes_with_state(&new_req, &state)
            .expect("latest epoch 101 succeeds")
            .expect("latest epoch 101 encodes FS02");
        assert_eq!(&new_bytes[0..4], &EPISODE_BUNDLE_MAGIC);
        assert_eq!(u32::from_le_bytes(new_bytes[8..12].try_into().unwrap()), 4);

        let old_outcome = old_handle
            .join()
            .expect("old solver thread joins cleanly")
            .expect("old solver returns Ok(None)");
        assert!(
            old_outcome.is_none(),
            "superseded epoch 100 must abort without encoding FS02"
        );
        let old_counts: Vec<usize> = old_track_chunks
            .iter()
            .map(|c| c.load(Ordering::Relaxed))
            .collect();
        for (idx, &n) in old_counts.iter().enumerate() {
            assert!(
                n <= 2,
                "preempted track {idx} must stop rapidly after epoch 101 arrives, ran {n} chunks ({old_counts:?})"
            );
        }
        assert_eq!(state.active_count(), 0);
    }

    #[test]
    fn host02_pre_cancelled_epoch_aborts_before_any_chunk() {
        let state = EpisodeHostState::default();
        assert!(!state.cancel_epoch(55));
        let chunks = AtomicUsize::new(0);
        let req = long_four_track_request_json(55, 10.0);
        let res = solve_episode_bundle_raw_bytes_with_state_and_hook(&req, &state, |_, _| {
            chunks.fetch_add(1, Ordering::Relaxed);
        })
        .expect("pre-cancelled solve returns Ok(None)");
        assert!(res.is_none());
        assert_eq!(chunks.load(Ordering::Relaxed), 0);
        assert_eq!(state.active_count(), 0);
    }

    #[test]
    fn decode_replay_validates_epoch_and_size_and_preempts_active_solve() {
        assert_eq!(
            validate_replay_decode_args(16, MAX_SAFE_SEED + 1)
                .unwrap_err()
                .code,
            "E_BAD_MESSAGE"
        );
        assert_eq!(
            validate_replay_decode_args(FS01_REPLAY_MAX_UNCOMPRESSED_BYTES + 1, 1)
                .unwrap_err()
                .code,
            "E_REPLAY_INCOMPATIBLE"
        );
        assert_eq!(
            decode_episode_replay_v6_raw_bytes(b"FS01RPL6", MAX_SAFE_SEED + 1)
                .unwrap_err()
                .code,
            "E_BAD_MESSAGE"
        );

        let export_req = r#"{"input":{},"stepHz":500,"seed":0,"format":"fs01replay","compression":"none"}"#;
        let replay_bytes = export_episode_replay_v6_raw_bytes(export_req).expect("export");

        let state = Arc::new(EpisodeHostState::default());
        let first_chunk_reached = Arc::new(Barrier::new(2));
        let first_chunk_signalled = Arc::new(AtomicBool::new(false));
        let state_bg = Arc::clone(&state);
        let barrier_bg = Arc::clone(&first_chunk_reached);
        let signalled_bg = Arc::clone(&first_chunk_signalled);

        let solve_handle = std::thread::spawn(move || {
            let req = long_four_track_request_json(200, 30.0);
            solve_episode_bundle_raw_bytes_with_state_and_hook(&req, &state_bg, |_, _| {
                if !signalled_bg.swap(true, Ordering::AcqRel) {
                    barrier_bg.wait();
                }
            })
        });

        first_chunk_reached.wait();
        let decoded = decode_episode_replay_v6_raw_bytes_with_state(&replay_bytes, 201, &state)
            .expect("replay decode succeeds");
        assert_eq!(&decoded[0..4], &EPISODE_BUNDLE_MAGIC);

        let solve_outcome = solve_handle
            .join()
            .expect("solve joins")
            .expect("preempted solve returns Ok(None)");
        assert!(
            solve_outcome.is_none(),
            "active solve epoch 200 must be preempted by replay decode epoch 201"
        );
        assert_eq!(state.active_count(), 0);
    }

    fn sha256_hex(data: &[u8]) -> String {
        #[rustfmt::skip]
        const K: [u32; 64] = [
            0x428a_2f98, 0x7137_4491, 0xb5c0_fbcf, 0xe9b5_dba5, 0x3956_c25b, 0x59f1_11f1, 0x923f_82a4, 0xab1c_5ed5,
            0xd807_aa98, 0x1283_5b01, 0x2431_85be, 0x550c_7dc3, 0x72be_5d74, 0x80de_b1fe, 0x9bdc_06a7, 0xc19b_f174,
            0xe49b_69c1, 0xefbe_4786, 0x0fc1_9dc6, 0x240c_a1cc, 0x2de9_2c6f, 0x4a74_84aa, 0x5cb0_a9dc, 0x76f9_88da,
            0x983e_5152, 0xa831_c66d, 0xb003_27c8, 0xbf59_7fc7, 0xc6e0_0bf3, 0xd5a7_9147, 0x06ca_6351, 0x1429_2967,
            0x27b7_0a85, 0x2e1b_2138, 0x4d2c_6dfc, 0x5338_0d13, 0x650a_7354, 0x766a_0abb, 0x81c2_c92e, 0x9272_2c85,
            0xa2bf_e8a1, 0xa81a_664b, 0xc24b_8b70, 0xc76c_51a3, 0xd192_e819, 0xd699_0624, 0xf40e_3585, 0x106a_a070,
            0x19a4_c116, 0x1e37_6c08, 0x2748_774c, 0x34b0_bcb5, 0x391c_0cb3, 0x4ed8_aa4a, 0x5b9c_ca4f, 0x682e_6ff3,
            0x748f_82ee, 0x78a5_636f, 0x84c8_7814, 0x8cc7_0208, 0x90be_fffa, 0xa450_6ceb, 0xbef9_a3f7, 0xc671_78f2,
        ];
        fn compress(state: &mut [u32; 8], block: &[u8; 64]) {
            let mut w = [0_u32; 64];
            for (word, chunk) in w.iter_mut().take(16).zip(block.chunks_exact(4)) {
                *word = u32::from_be_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            }
            for i in 16..64 {
                let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
                let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
                w[i] = w[i - 16]
                    .wrapping_add(s0)
                    .wrapping_add(w[i - 7])
                    .wrapping_add(s1);
            }
            let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
            for i in 0..64 {
                let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
                let ch = (e & f) ^ ((!e) & g);
                let t1 = h
                    .wrapping_add(s1)
                    .wrapping_add(ch)
                    .wrapping_add(K[i])
                    .wrapping_add(w[i]);
                let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
                let maj = (a & b) ^ (a & c) ^ (b & c);
                let t2 = s0.wrapping_add(maj);
                h = g;
                g = f;
                f = e;
                e = d.wrapping_add(t1);
                d = c;
                c = b;
                b = a;
                a = t1.wrapping_add(t2);
            }
            let next = [a, b, c, d, e, f, g, h];
            for i in 0..8 {
                state[i] = state[i].wrapping_add(next[i]);
            }
        }
        let mut state: [u32; 8] = [
            0x6a09_e667,
            0xbb67_ae85,
            0x3c6e_f372,
            0xa54f_f53a,
            0x510e_527f,
            0x9b05_688c,
            0x1f83_d9ab,
            0x5be0_cd19,
        ];
        let mut buf = [0_u8; 64];
        let mut pos = 0_usize;
        for &byte in data {
            buf[pos] = byte;
            pos += 1;
            if pos == 64 {
                compress(&mut state, &buf);
                pos = 0;
            }
        }
        buf[pos] = 0x80;
        pos += 1;
        if pos > 56 {
            buf[pos..].fill(0);
            compress(&mut state, &buf);
            pos = 0;
        }
        buf[pos..56].fill(0);
        buf[56..64].copy_from_slice(&((data.len() as u64) * 8).to_be_bytes());
        compress(&mut state, &buf);
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut out = String::with_capacity(64);
        for word in state {
            for byte in word.to_be_bytes() {
                out.push(HEX[(byte >> 4) as usize] as char);
                out.push(HEX[(byte & 15) as usize] as char);
            }
        }
        out
    }

    #[test]
    fn canonical_l3_fs02_sha256_matches_manifest() {
        let canonical_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../crates/fs01-parity-cli/golden/canonical-v1");
        let cases_bytes = std::fs::read(canonical_dir.join("cases.json"))
            .expect("canonical cases.json must exist");
        let manifest_bytes = std::fs::read(canonical_dir.join("manifest.json"))
            .expect("canonical manifest.json must exist");
        let cases: serde_json::Value =
            serde_json::from_slice(&cases_bytes).expect("parse canonical cases.json");
        let manifest: serde_json::Value =
            serde_json::from_slice(&manifest_bytes).expect("parse canonical manifest.json");

        assert_eq!(
            sha256_hex(&cases_bytes),
            manifest["casesSha256"].as_str().expect("casesSha256")
        );

        let episode_cases = cases["episodeCases"]
            .as_array()
            .expect("episodeCases array");
        let manifest_cases = manifest["episodeCases"]
            .as_array()
            .expect("manifest episodeCases array");
        assert!(episode_cases.len() >= 8);
        assert_eq!(episode_cases.len(), manifest_cases.len());

        for case_entry in episode_cases {
            let id = case_entry["id"].as_str().expect("case id");
            let expected = manifest_cases
                .iter()
                .find(|m| m["id"].as_str() == Some(id))
                .unwrap_or_else(|| panic!("missing manifest entry for {id}"));
            let req_json =
                serde_json::to_string(&case_entry["request"]).expect("serialize case request");
            let raw = solve_episode_bundle_raw_bytes(&req_json)
                .unwrap_or_else(|e| panic!("canonical {id} solve failed: {} {}", e.code, e.message));
            let expected_len = expected["fs02ByteLength"]
                .as_u64()
                .expect("fs02ByteLength") as usize;
            let expected_sha = expected["fs02Sha256"].as_str().expect("fs02Sha256");
            assert_eq!(raw.len(), expected_len, "canonical {id} FS02 byte length");
            assert_eq!(sha256_hex(&raw), expected_sha, "canonical {id} FS02 SHA-256");
        }

        let replay_case = &cases["replayCase"];
        let replay_summary = &manifest["replaySummary"];
        let replay_req = serde_json::json!({
            "input": replay_case["input"],
            "stepHz": replay_case["stepHz"],
            "seed": replay_case["seed"],
            "format": "fs01replay",
            "compression": "none",
            "appVersion": replay_summary["appVersion"],
            "createdAt": replay_case["createdAt"],
        });
        let replay_bytes = export_episode_replay_v6_raw_bytes(&replay_req.to_string())
            .expect("canonical replay export");
        assert_eq!(
            replay_bytes.len(),
            replay_summary["replayByteLength"].as_u64().unwrap() as usize
        );
        assert_eq!(
            sha256_hex(&replay_bytes),
            replay_summary["replaySha256"].as_str().unwrap()
        );
        let decoded_fs02 =
            decode_episode_replay_v6_raw_bytes(&replay_bytes, 99).expect("canonical replay decode");
        assert_eq!(
            decoded_fs02.len(),
            replay_summary["decodedFs02ByteLength"].as_u64().unwrap() as usize
        );
        assert_eq!(
            sha256_hex(&decoded_fs02),
            replay_summary["decodedFs02Sha256"].as_str().unwrap()
        );
    }
}
