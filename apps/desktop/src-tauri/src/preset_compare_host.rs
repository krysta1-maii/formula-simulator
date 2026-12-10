use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use fs01_physics::json_lite;
use fs01_physics::preset_compare::{
    encode_preset_comparison_binary, parse_preset_comparison_request_lite,
    run_preset_comparison_parallel, run_preset_comparison_parallel_cancellable_with_hook,
};
use tauri::ipc::{InvokeResponseBody, Response};
use tauri::State;

use crate::episode_host::{HostTaskGuard, HostTaskRegistry, RegisterTaskOutcome};
use crate::error::DesktopError;

const MAX_PRE_CANCELLED_COMPARES: usize = 64;
pub const MAX_ACTIVE_PRESET_COMPARES: usize = 2;

pub struct PresetCompareHostState {
    registry: HostTaskRegistry<String, ()>,
    next_seq: AtomicU64,
}

impl Default for PresetCompareHostState {
    fn default() -> Self {
        Self {
            registry: HostTaskRegistry::new(
                MAX_PRE_CANCELLED_COMPARES,
                Some(MAX_ACTIVE_PRESET_COMPARES),
            ),
            next_seq: AtomicU64::new(0),
        }
    }
}

impl PresetCompareHostState {
    pub fn begin_compare(
        &self,
        run_id: Option<&str>,
    ) -> Result<Option<HostTaskGuard<'_, String, ()>>, DesktopError> {
        self.begin_compare_for_session(run_id, None)
    }

    pub fn begin_compare_for_session(
        &self,
        run_id: Option<&str>,
        session_token: Option<&str>,
    ) -> Result<Option<HostTaskGuard<'_, String, ()>>, DesktopError> {
        let key = run_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| {
                let seq = self.next_seq.fetch_add(1, Ordering::Relaxed) + 1;
                format!("preset-compare-{seq}")
            });
        match self.registry.begin_task(key, session_token) {
            RegisterTaskOutcome::Acquired(guard) => Ok(Some(guard)),
            RegisterTaskOutcome::Cancelled => Ok(None),
            RegisterTaskOutcome::CapacityExceeded => Err(DesktopError::busy(
                "preset comparison concurrency limit reached; wait or cancel active comparison",
            )),
        }
    }

    pub fn cancel(&self, run_id: &str) -> bool {
        self.cancel_for_session(run_id, None)
    }

    pub fn cancel_for_session(&self, run_id: &str, session_token: Option<&str>) -> bool {
        let trimmed = run_id.trim();
        if trimmed.is_empty() {
            return false;
        }
        self.registry.cancel_task(trimmed.to_owned(), session_token)
    }

    pub fn cancel_all(&self) -> usize {
        self.registry.cancel_all()
    }

    pub fn reset_session(&self) -> usize {
        self.registry.reset_session()
    }

    pub fn active_count(&self) -> usize {
        self.registry.active_count()
    }

    pub fn generation(&self) -> u64 {
        self.registry.generation()
    }
}

pub fn run_preset_comparison_raw_bytes(request_json: &str) -> Result<Vec<u8>, DesktopError> {
    let val = json_lite::parse(request_json)
        .map_err(|e| DesktopError::bad_message(e.message))?;
    let req = parse_preset_comparison_request_lite(&val)?;
    let res = run_preset_comparison_parallel(&req)?;
    Ok(encode_preset_comparison_binary(&res))
}

pub fn run_preset_comparison_raw_bytes_with_state(
    request_json: &str,
    run_id: Option<&str>,
    state: &PresetCompareHostState,
) -> Result<Option<Vec<u8>>, DesktopError> {
    run_preset_comparison_raw_bytes_with_session(request_json, run_id, None, state)
}

fn run_preset_comparison_raw_bytes_inner<F>(
    request_json: &str,
    run_id: Option<&str>,
    session_token: Option<&str>,
    state: &PresetCompareHostState,
    on_sample: F,
) -> Result<Option<Vec<u8>>, DesktopError>
where
    F: Fn(usize, usize) + Sync,
{
    let val = json_lite::parse(request_json)
        .map_err(|e| DesktopError::bad_message(e.message))?;
    let req = parse_preset_comparison_request_lite(&val)?;
    let Some(task_guard) = state.begin_compare_for_session(run_id, session_token)? else {
        return Ok(None);
    };
    let Some(res) =
        run_preset_comparison_parallel_cancellable_with_hook(&req, task_guard.token(), on_sample)?
    else {
        return Ok(None);
    };
    if task_guard.is_cancelled() {
        return Ok(None);
    }
    Ok(Some(encode_preset_comparison_binary(&res)))
}

pub fn run_preset_comparison_raw_bytes_with_session(
    request_json: &str,
    run_id: Option<&str>,
    session_token: Option<&str>,
    state: &PresetCompareHostState,
) -> Result<Option<Vec<u8>>, DesktopError> {
    run_preset_comparison_raw_bytes_inner(request_json, run_id, session_token, state, |_, _| {})
}

#[cfg(test)]
fn run_preset_comparison_raw_bytes_with_session_and_hook<F>(
    request_json: &str,
    run_id: Option<&str>,
    session_token: Option<&str>,
    state: &PresetCompareHostState,
    on_sample: F,
) -> Result<Option<Vec<u8>>, DesktopError>
where
    F: Fn(usize, usize) + Sync,
{
    run_preset_comparison_raw_bytes_inner(request_json, run_id, session_token, state, on_sample)
}

#[tauri::command]
pub async fn fs01_run_preset_comparison(
    request_json: String,
    run_id: Option<String>,
    session_token: Option<String>,
    state: State<'_, Arc<PresetCompareHostState>>,
) -> Result<Response, DesktopError> {
    let state_clone = Arc::clone(state.inner());
    let maybe_bytes = tauri::async_runtime::spawn_blocking(move || {
        run_preset_comparison_raw_bytes_with_session(
            &request_json,
            run_id.as_deref(),
            session_token.as_deref(),
            &state_clone,
        )
    })
    .await
    .map_err(|e| DesktopError::internal(format!("preset comparison worker panicked: {e}")))??;

    match maybe_bytes {
        Some(bytes) => Ok(Response::new(InvokeResponseBody::Raw(bytes))),
        None => Err(DesktopError::new(
            "E_CANCELLED",
            "preset comparison cancelled",
        )),
    }
}

#[tauri::command]
pub fn fs01_cancel_preset_comparison(
    run_id: String,
    session_token: Option<String>,
    state: State<'_, Arc<PresetCompareHostState>>,
) -> bool {
    state.cancel_for_session(&run_id, session_token.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;
    use fs01_physics::preset_compare::{PRESET_COMPARE_MAGIC, PRESET_COMPARE_VERSION};
    use fs01_physics::telemetry::TELEMETRY_SAMPLE_SCALAR_COUNT;

    #[test]
    fn desktop_rayon_preset_comparison_returns_valid_84_f64_raw_binary() {
        let req = r#"{
          "presets": [
            { "id": "soft", "label": "Soft", "input": { "setup": { "torsionRateF": 1100, "torsionRateR": 1300 } } },
            { "id": "stiff", "label": "Stiff", "input": { "setup": { "torsionRateF": 2200, "torsionRateR": 2400 } } }
          ],
          "boundary": { "speedKph": 160, "targetLatG": 0, "slopeDeg": 0, "bankDeg": 0, "surfaceGrip": 1.75, "speedHold": true },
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
          "stepHz": 500
        }"#;

        let raw = run_preset_comparison_raw_bytes(req).expect("raw binary preset comparison");
        assert!(raw.len() > 64);
        assert_eq!(&raw[0..4], &PRESET_COMPARE_MAGIC);
        let version = u32::from_le_bytes(raw[4..8].try_into().unwrap());
        let preset_count = u32::from_le_bytes(raw[8..12].try_into().unwrap());
        let stride = u32::from_le_bytes(raw[12..16].try_into().unwrap());
        let meta_len = u32::from_le_bytes(raw[24..28].try_into().unwrap()) as usize;
        let total_words = u32::from_le_bytes(raw[28..32].try_into().unwrap()) as usize;
        assert_eq!(version, PRESET_COMPARE_VERSION);
        assert_eq!(preset_count, 2);
        assert_eq!(stride as usize, TELEMETRY_SAMPLE_SCALAR_COUNT);
        let data_offset = (32 + meta_len + 7) & !7;
        assert_eq!(data_offset % 8, 0);
        assert_eq!(raw.len(), data_offset + total_words * 8);
        assert!(total_words >= 100 * TELEMETRY_SAMPLE_SCALAR_COUNT);
        let meta_json: serde_json::Value =
            serde_json::from_slice(&raw[32..32 + meta_len]).expect("meta json");
        let items = meta_json.as_array().expect("meta array");
        assert_eq!(items.len(), 2);
        assert!(items[0].get("terminationKind").is_some());
        assert!(items[1].get("terminationKind").is_some());
    }

    #[test]
    fn preset_compare_host_enforces_concurrency_cap_pre_cancel_raii_drop_and_session_reset() {
        let state = PresetCompareHostState::default();

        assert!(!state.cancel("pre-cancelled-compare"));
        assert!(
            state
                .begin_compare(Some("pre-cancelled-compare"))
                .expect("pre-cancel outcome")
                .is_none()
        );
        assert_eq!(state.active_count(), 0);

        let g1 = state
            .begin_compare(Some("cmp-1"))
            .expect("slot 1")
            .expect("acquired 1");
        let g2 = state
            .begin_compare(Some("cmp-2"))
            .expect("slot 2")
            .expect("acquired 2");
        assert_eq!(state.active_count(), 2);

        let busy = state
            .begin_compare(Some("cmp-3"))
            .err()
            .expect("3rd concurrent compare must fail with E_BUSY");
        assert_eq!(busy.code, "E_BUSY");

        assert!(state.cancel("cmp-1"));
        assert!(g1.is_cancelled());
        assert!(!g2.is_cancelled());

        let gen_before = state.generation();
        assert_eq!(state.reset_session(), 2);
        assert!(g2.is_cancelled());
        assert_eq!(state.active_count(), 0);
        assert_eq!(state.generation(), gen_before + 1);

        let g3 = state
            .begin_compare(Some("cmp-after-reset"))
            .expect("post-reset slot")
            .expect("acquired post-reset");
        assert_eq!(state.active_count(), 1);
        drop(g1);
        drop(g2);
        assert_eq!(state.active_count(), 1);
        drop(g3);
        assert_eq!(state.active_count(), 0);

        let panic_res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = state
                .begin_compare(Some("cmp-panic"))
                .expect("acquire")
                .expect("guard");
            assert_eq!(state.active_count(), 1);
            panic!("simulated worker panic");
        }));
        assert!(panic_res.is_err());
        assert_eq!(state.active_count(), 0);
    }

    #[test]
    fn preset_compare_host_cancels_mid_rayon_solve_and_releases_slot() {
        use std::sync::atomic::{AtomicBool, AtomicUsize};
        use std::sync::Barrier;

        let req = r#"{
          "presets": [
            { "id": "p1", "label": "P1", "input": { "setup": { "torsionRateF": 1100, "torsionRateR": 1300 } } },
            { "id": "p2", "label": "P2", "input": { "setup": { "torsionRateF": 1500, "torsionRateR": 1700 } } },
            { "id": "p3", "label": "P3", "input": { "setup": { "torsionRateF": 1900, "torsionRateR": 2100 } } },
            { "id": "p4", "label": "P4", "input": { "setup": { "torsionRateF": 2300, "torsionRateR": 2500 } } }
          ],
          "boundary": { "speedKph": 160, "targetLatG": 0, "slopeDeg": 0, "bankDeg": 0, "surfaceGrip": 1.75, "speedHold": true },
          "excitation": {
            "domain": "time_t",
            "span": 6.0,
            "road": {
              "dispatchMode": "all",
              "corners": [
                { "keyframes": [{ "x": 0.2, "y": 0 }, { "x": 3.0, "y": 0 }], "segments": [{ "kind": "bump", "amplitude": 20 }], "clampOutside": false },
                { "keyframes": [{ "x": 0.2, "y": 0 }, { "x": 3.0, "y": 0 }], "segments": [{ "kind": "bump", "amplitude": 20 }], "clampOutside": false },
                { "keyframes": [{ "x": 0.2, "y": 0 }, { "x": 3.0, "y": 0 }], "segments": [{ "kind": "bump", "amplitude": 20 }], "clampOutside": false },
                { "keyframes": [{ "x": 0.2, "y": 0 }, { "x": 3.0, "y": 0 }], "segments": [{ "kind": "bump", "amplitude": 20 }], "clampOutside": false }
              ]
            },
            "grip": null,
            "aero": null,
            "driver": null
          },
          "durationS": 6.0,
          "stepHz": 500
        }"#;

        let state = Arc::new(PresetCompareHostState::default());
        let entered = Arc::new(Barrier::new(2));
        let proceed = Arc::new(Barrier::new(2));
        let synced = Arc::new(AtomicBool::new(false));
        let steps_seen = Arc::new(AtomicUsize::new(0));

        let state_bg = Arc::clone(&state);
        let entered_bg = Arc::clone(&entered);
        let proceed_bg = Arc::clone(&proceed);
        let synced_bg = Arc::clone(&synced);
        let steps_bg = Arc::clone(&steps_seen);
        let req_bg = req.to_string();

        let handle = std::thread::spawn(move || {
            run_preset_comparison_raw_bytes_with_session_and_hook(
                &req_bg,
                Some("mid-cancel"),
                Some("sess-a"),
                &state_bg,
                |_preset_idx, _sample_count| {
                    steps_bg.fetch_add(1, Ordering::AcqRel);
                    if !synced_bg.swap(true, Ordering::AcqRel) {
                        entered_bg.wait();
                        proceed_bg.wait();
                    }
                },
            )
        });

        entered.wait();
        assert_eq!(state.active_count(), 1);
        assert!(state.cancel_for_session("mid-cancel", Some("sess-a")));
        proceed.wait();

        let outcome = handle.join().expect("worker thread joined").expect("no error");
        assert!(outcome.is_none());
        assert_eq!(state.active_count(), 0);
        assert!(steps_seen.load(Ordering::Acquire) < 400);

        let gen_before = state.generation();
        let next_guard = state
            .begin_compare_for_session(Some("after-cancel"), Some("sess-b"))
            .expect("new session accepted")
            .expect("slot acquired");
        assert_eq!(state.generation(), gen_before + 1);
        assert!(
            state
                .begin_compare_for_session(Some("stale-run"), Some("sess-a"))
                .expect("retired session outcome")
                .is_none()
        );
        drop(next_guard);
        assert_eq!(state.active_count(), 0);
    }
}
