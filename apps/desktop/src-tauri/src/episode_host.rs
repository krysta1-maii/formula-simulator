//! Native `rayon` parallel episode bundle solver command returning pure binary `FS02`
//! via `tauri::ipc::Response` (`InvokeResponseBody::Raw`), with per-epoch cooperative
//! Rayon cancellation and automatic preemption of superseded epochs (HOST-02).

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use fs01_physics::episode::{
    encode_episode_bundle_binary, parse_episode_solve_request_lite, solve_episode_bundle_parallel,
    solve_episode_bundle_parallel_cancellable,
};
#[cfg(test)]
use fs01_physics::episode::solve_episode_bundle_parallel_cancellable_with_hook;
use fs01_physics::json_lite;
use tauri::ipc::{InvokeResponseBody, Response};
use tauri::State;

use crate::error::DesktopError;

const MAX_PRE_CANCELLED_EPOCHS: usize = 64;

#[derive(Default)]
struct EpisodeRegistry {
    latest_epoch: u64,
    active: HashMap<u64, Arc<AtomicBool>>,
    pre_cancelled: VecDeque<u64>,
}

/// Thread-safe registry of active desktop episode solves keyed by `episode_epoch`.
/// Mirrors `SweepHostState` so superseded or explicitly cancelled solves abort Rayon
/// worker threads within a single chunk and skip `FS02` binary encoding.
#[derive(Default)]
pub struct EpisodeHostState {
    inner: Mutex<EpisodeRegistry>,
}

impl EpisodeHostState {
    /// Registers an incoming episode solve epoch.
    ///
    /// - Rejects epochs already superseded by a higher epoch or pre-cancelled before arrival.
    /// - Automatically cancels all active older epochs (`epoch < episode_epoch`).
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

    /// Cancels an active episode solve matching `episode_epoch` (or remembers it if it has not
    /// entered `begin_epoch` yet). Returns `true` if an in-flight solve token was flagged.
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

    /// Cancels all in-flight episode solves (invoked on main window close/destroy).
    pub fn cancel_all(&self) -> usize {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut count = 0;
        for flag in guard.active.values() {
            flag.store(true, Ordering::Release);
            count += 1;
        }
        count
    }

    /// Unregisters a finished epoch token if it is still the active entry for that epoch.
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

/// Runs 1..=4 vehicle tracks in parallel via `rayon` and encodes the 8-byte-aligned `FS02` container.
pub fn solve_episode_bundle_raw_bytes(request_json: &str) -> Result<Vec<u8>, DesktopError> {
    let val = json_lite::parse(request_json)
        .map_err(|e| DesktopError::new("E_BAD_MESSAGE", e.message))?;
    let req = parse_episode_solve_request_lite(&val)
        .map_err(|e| DesktopError::new(e.code, e.message))?;
    let bundle = solve_episode_bundle_parallel(&req)
        .map_err(|e| DesktopError::new(e.code, e.message))?;
    Ok(encode_episode_bundle_binary(&bundle))
}

/// Runs 1..=4 vehicle tracks in parallel via `rayon` under `EpisodeHostState` epoch cancellation.
/// Returns `Ok(None)` when cancelled/preempted without allocating or encoding the `FS02` container.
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
        episode::{EPISODE_BUNDLE_HEADER_BYTES, EPISODE_BUNDLE_MAGIC},
        frame_pack::FRAME_PAIR_SCALAR_COUNT,
        telemetry::TELEMETRY_SAMPLE_SCALAR_COUNT,
    };

    fn long_four_track_request_json(episode_epoch: u64, span_s: f64) -> String {
        format!(
            r#"{{
              "episodeEpoch": {episode_epoch},
              "tracks": [
                {{ "id": "t0", "label": "T0", "spec": {{}}, "setup": {{ "wheelRateF": 100, "wheelRateR": 115 }} }},
                {{ "id": "t1", "label": "T1", "spec": {{}}, "setup": {{ "wheelRateF": 140, "wheelRateR": 155 }} }},
                {{ "id": "t2", "label": "T2", "spec": {{}}, "setup": {{ "wheelRateF": 180, "wheelRateR": 195 }} }},
                {{ "id": "t3", "label": "T3", "spec": {{}}, "setup": {{ "wheelRateF": 220, "wheelRateR": 235 }} }}
              ],
              "condition": {{ "venue": "provingGround", "regime": "cruise", "speedKph": 160, "speedHold": true }},
              "program": {{
                "version": 1,
                "domain": "time_t",
                "startTime": 0.0,
                "span": {span_s},
                "tailDurationS": 0.5,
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
    fn desktop_rayon_steady_trim_returns_valid_fs02_single_frame() {
        let req = r#"{
          "episodeEpoch": 3,
          "tracks": [
            { "id": "main", "label": "Main", "spec": {}, "setup": { "wheelRateF": 165 } }
          ],
          "condition": { "venue": "provingGround", "regime": "cruise", "speedKph": 200, "speedHold": true },
          "program": null,
          "stepHz": 500,
          "seed": 0
        }"#;

        let raw = solve_episode_bundle_raw_bytes(req).expect("steady trim FS02");
        assert_eq!(&raw[0..4], &EPISODE_BUNDLE_MAGIC);
        assert_eq!(u32::from_le_bytes(raw[4..8].try_into().unwrap()), 1);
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
    }

    #[test]
    fn desktop_rayon_dynamic_multi_track_returns_valid_fs02_binary() {
        let req = r#"{
          "episodeEpoch": 11,
          "tracks": [
            { "id": "soft", "label": "Soft", "spec": {}, "setup": { "wheelRateF": 95, "wheelRateR": 110 } },
            { "id": "stiff", "label": "Stiff", "spec": {}, "setup": { "wheelRateF": 240, "wheelRateR": 260 } }
          ],
          "condition": { "venue": "provingGround", "regime": "cruise", "speedKph": 160, "speedHold": true },
          "program": {
            "version": 1,
            "domain": "distance_x",
            "startTime": 0.0,
            "span": 30.0,
            "tailDurationS": 0.2,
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

        let raw = solve_episode_bundle_raw_bytes(req).expect("dynamic multi-track FS02");
        assert_eq!(&raw[0..4], &EPISODE_BUNDLE_MAGIC);
        assert_eq!(u32::from_le_bytes(raw[8..12].try_into().unwrap()), 2);
        assert_eq!(u32::from_le_bytes(raw[28..32].try_into().unwrap()), 1);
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

        // Wait until epoch 100 completes its very first chunk on a Rayon thread, then submit epoch 101.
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
        // Allow up to 2 chunks per track in case a concurrent thread entered chunk 2 during the barrier handoff,
        // while still proving it stopped vastly short of the full 30.5s (~48 chunks/track) solve.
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
}
