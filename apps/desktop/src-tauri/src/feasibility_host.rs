use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use fs01_physics::feasibility::{
    evaluate_plant_feasibility_parallel, FeasibilityEvalRequest, FeasibilityReportV1,
};
use fs01_physics::json_lite;
use fs01_physics::replay::MAX_SAFE_SEED;
use fs01_physics::wire;
use serde::Serialize;
use tauri::State;

use crate::episode_host::{HostTaskRegistry, RegisterTaskRawOutcome};
use crate::error::DesktopError;

const MAX_PRE_CANCELLED_REVISIONS: usize = 64;

#[derive(Default)]
struct FeasibilitySessionState {
    latest_revision: u64,
    cancelled_up_to_task_id: u64,
    active_by_id: HashMap<u64, (u64, Arc<AtomicBool>)>,
    cancelled_revisions: VecDeque<u64>,
}

impl FeasibilitySessionState {
    fn push_cancelled_revision(&mut self, revision: u64) {
        if self.cancelled_revisions.contains(&revision) {
            return;
        }
        if self.cancelled_revisions.len() >= MAX_PRE_CANCELLED_REVISIONS {
            self.cancelled_revisions.pop_front();
        }
        self.cancelled_revisions.push_back(revision);
    }

    fn prune_stale_cancelled(&mut self, latest_revision: u64) {
        self.cancelled_revisions
            .retain(|&rev| rev >= latest_revision);
    }
}

pub struct FeasibilityHostState {
    registry: HostTaskRegistry<u64, FeasibilitySessionState>,
    next_task_id: AtomicU64,
}

impl Default for FeasibilityHostState {
    fn default() -> Self {
        Self {
            registry: HostTaskRegistry::new(0, None),
            next_task_id: AtomicU64::new(1),
        }
    }
}

pub struct FeasibilityTaskGuard<'a> {
    state: &'a FeasibilityHostState,
    task_id: u64,
    generation: u64,
    token: Arc<AtomicBool>,
}

impl FeasibilityTaskGuard<'_> {
    pub fn token(&self) -> &Arc<AtomicBool> {
        &self.token
    }

    pub fn is_cancelled(&self) -> bool {
        self.token.load(Ordering::Acquire)
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }
}

impl Drop for FeasibilityTaskGuard<'_> {
    fn drop(&mut self) {
        self.state
            .finish_revision_entry(self.generation, self.task_id, &self.token);
    }
}

pub struct OwnedFeasibilityTaskGuard {
    state: Arc<FeasibilityHostState>,
    task_id: u64,
    generation: u64,
    token: Arc<AtomicBool>,
}

impl OwnedFeasibilityTaskGuard {
    pub fn token(&self) -> &Arc<AtomicBool> {
        &self.token
    }

    pub fn is_cancelled(&self) -> bool {
        self.token.load(Ordering::Acquire)
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }
}

impl Drop for OwnedFeasibilityTaskGuard {
    fn drop(&mut self) {
        self.state
            .finish_revision_entry(self.generation, self.task_id, &self.token);
    }
}

impl FeasibilityHostState {
    fn allocate_task_id(&self) -> u64 {
        loop {
            let id = self.next_task_id.fetch_add(1, Ordering::AcqRel);
            if id != 0 {
                return id;
            }
        }
    }

    fn acquire_revision_entry(
        &self,
        revision: u64,
        session_token: Option<&str>,
    ) -> Option<(u64, u64, Arc<AtomicBool>)> {
        let task_id = self.allocate_task_id();
        match self
            .registry
            .acquire_task_with_state(task_id, session_token, |session, token| {
                if task_id <= session.cancelled_up_to_task_id {
                    return None;
                }
                if revision < session.latest_revision {
                    return None;
                }
                if session.cancelled_revisions.contains(&revision) {
                    return None;
                }
                if revision > session.latest_revision {
                    session.latest_revision = revision;
                    session.prune_stale_cancelled(revision);
                    for (active_rev, flag) in session.active_by_id.values() {
                        if *active_rev < revision {
                            flag.store(true, Ordering::Release);
                        }
                    }
                }
                session
                    .active_by_id
                    .insert(task_id, (revision, Arc::clone(token)));
                Some(())
            }) {
            RegisterTaskRawOutcome::Acquired {
                generation, token, ..
            } => Some((task_id, generation, token)),
            RegisterTaskRawOutcome::Cancelled | RegisterTaskRawOutcome::CapacityExceeded => None,
        }
    }

    fn finish_revision_entry(&self, generation: u64, task_id: u64, token: &Arc<AtomicBool>) {
        self.registry.finish_task_with_state_for_generation(
            generation,
            &task_id,
            token,
            |session| {
                session.active_by_id.remove(&task_id);
            },
        );
    }

    pub fn begin_revision(&self, revision: u64) -> Option<FeasibilityTaskGuard<'_>> {
        self.begin_revision_for_session(revision, None)
    }

    pub fn begin_revision_for_session(
        &self,
        revision: u64,
        session_token: Option<&str>,
    ) -> Option<FeasibilityTaskGuard<'_>> {
        let (task_id, generation, token) = self.acquire_revision_entry(revision, session_token)?;
        Some(FeasibilityTaskGuard {
            state: self,
            task_id,
            generation,
            token,
        })
    }

    pub fn begin_revision_owned(
        self: &Arc<Self>,
        revision: u64,
        session_token: Option<&str>,
    ) -> Option<OwnedFeasibilityTaskGuard> {
        let (task_id, generation, token) = self.acquire_revision_entry(revision, session_token)?;
        Some(OwnedFeasibilityTaskGuard {
            state: Arc::clone(self),
            task_id,
            generation,
            token,
        })
    }

    pub fn cancel_revision(&self, revision: Option<u64>) -> bool {
        self.cancel_revision_for_session(revision, None)
    }

    pub fn cancel_revision_for_session(
        &self,
        revision: Option<u64>,
        session_token: Option<&str>,
    ) -> bool {
        if revision.is_some_and(|rev| rev > MAX_SAFE_SEED) {
            return false;
        }
        let cutoff_id = self.allocate_task_id();
        self.registry
            .with_session_state_mut(session_token, |session| match revision {
                Some(target_rev) => {
                    let mut hit = false;
                    for (active_rev, flag) in session.active_by_id.values() {
                        if *active_rev == target_rev {
                            flag.store(true, Ordering::Release);
                            hit = true;
                        }
                    }
                    if target_rev >= session.latest_revision {
                        session.push_cancelled_revision(target_rev);
                    }
                    hit
                }
                None => {
                    session.cancelled_up_to_task_id =
                        session.cancelled_up_to_task_id.max(cutoff_id);
                    let mut hit = false;
                    for (_, flag) in session.active_by_id.values() {
                        flag.store(true, Ordering::Release);
                        hit = true;
                    }
                    hit
                }
            })
            .unwrap_or(false)
    }

    pub fn cancel_all(&self) -> usize {
        self.registry.cancel_all()
    }

    pub fn begin_shutdown(&self) -> usize {
        self.registry.begin_shutdown()
    }

    pub fn is_shutting_down(&self) -> bool {
        self.registry.is_shutting_down()
    }

    pub fn reset_session(&self) -> usize {
        self.registry.reset_session()
    }

    pub fn generation(&self) -> u64 {
        self.registry.generation()
    }

    pub fn active_count(&self) -> usize {
        self.registry
            .with_state(|session| session.active_by_id.len())
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlantFeasibilityResponse {
    pub cancelled: bool,
    pub revision: u64,
    pub report: Option<FeasibilityReportV1>,
}

pub fn parse_feasibility_request_str(
    request_json: &str,
) -> Result<FeasibilityEvalRequest, DesktopError> {
    let val = json_lite::parse(request_json)
        .map_err(|e| DesktopError::bad_message(e.message))?;
    Ok(wire::parse_feasibility_eval_request_lite(&val)?)
}

pub fn evaluate_plant_feasibility_request_with_session(
    revision: u64,
    request: &FeasibilityEvalRequest,
    state: &FeasibilityHostState,
    session_token: Option<&str>,
) -> Result<PlantFeasibilityResponse, DesktopError> {
    if revision > MAX_SAFE_SEED {
        return Err(DesktopError::bad_message(
            "revision exceeds MAX_SAFE_SEED (2^53 - 1)",
        ));
    }
    let Some(task_guard) = state.begin_revision_for_session(revision, session_token) else {
        return Ok(PlantFeasibilityResponse {
            cancelled: true,
            revision,
            report: None,
        });
    };
    let maybe_report = evaluate_plant_feasibility_parallel(request, Some(task_guard.token()));
    if task_guard.is_cancelled() {
        return Ok(PlantFeasibilityResponse {
            cancelled: true,
            revision,
            report: None,
        });
    }
    match maybe_report {
        Some(report) => Ok(PlantFeasibilityResponse {
            cancelled: false,
            revision,
            report: Some(report),
        }),
        None => Ok(PlantFeasibilityResponse {
            cancelled: true,
            revision,
            report: None,
        }),
    }
}

pub fn evaluate_plant_feasibility_with_session(
    revision: u64,
    request_json: &str,
    state: &FeasibilityHostState,
    session_token: Option<&str>,
) -> Result<PlantFeasibilityResponse, DesktopError> {
    if revision > MAX_SAFE_SEED {
        return Err(DesktopError::bad_message(
            "revision exceeds MAX_SAFE_SEED (2^53 - 1)",
        ));
    }
    let request = parse_feasibility_request_str(request_json)?;
    evaluate_plant_feasibility_request_with_session(revision, &request, state, session_token)
}

#[tauri::command]
pub async fn fs01_evaluate_plant_feasibility(
    revision: u64,
    request_json: String,
    session_token: Option<String>,
    state: State<'_, Arc<FeasibilityHostState>>,
) -> Result<PlantFeasibilityResponse, DesktopError> {
    if revision > MAX_SAFE_SEED {
        return Err(DesktopError::bad_message(
            "revision exceeds MAX_SAFE_SEED (2^53 - 1)",
        ));
    }
    let request = parse_feasibility_request_str(&request_json)?;
    let Some(task_guard) = state
        .inner()
        .begin_revision_owned(revision, session_token.as_deref())
    else {
        return Ok(PlantFeasibilityResponse {
            cancelled: true,
            revision,
            report: None,
        });
    };
    tauri::async_runtime::spawn_blocking(move || {
        let maybe_report =
            evaluate_plant_feasibility_parallel(&request, Some(task_guard.token()));
        if task_guard.is_cancelled() {
            return Ok(PlantFeasibilityResponse {
                cancelled: true,
                revision,
                report: None,
            });
        }
        match maybe_report {
            Some(report) => Ok(PlantFeasibilityResponse {
                cancelled: false,
                revision,
                report: Some(report),
            }),
            None => Ok(PlantFeasibilityResponse {
                cancelled: true,
                revision,
                report: None,
            }),
        }
    })
    .await
    .map_err(|e| DesktopError::internal(format!("plant feasibility evaluator panicked: {e}")))?
}

#[tauri::command]
pub fn fs01_cancel_plant_feasibility(
    revision: Option<u64>,
    session_token: Option<String>,
    state: State<'_, Arc<FeasibilityHostState>>,
) -> bool {
    state.cancel_revision_for_session(revision, session_token.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;
    use fs01_physics::config::PhysicsInputV1;
    use fs01_physics::feasibility::{
        evaluate_plant_feasibility_cancellable, ParameterRangeSpecV1,
    };

    fn all_30_hardware_ranges() -> Vec<ParameterRangeSpecV1> {
        let specs: [(&str, f64, f64); 30] = [
            ("vehicle.dryMass", 580.0, 1000.0),
            ("vehicle.inertiaScale", 0.8, 1.2),
            ("vehicle.wheelRadius", 0.31, 0.39),
            ("vehicle.tireWidthF", 0.24, 0.5),
            ("vehicle.tireWidthR", 0.24, 0.5),
            ("vehicle.maxDriveTorque", 2000.0, 6000.0),
            ("vehicle.maxBrakeTorque", 8000.0, 22000.0),
            ("vehicle.aeroRefClA", 1.0, 6.0),
            ("vehicle.aeroRefCdA", 0.4, 2.0),
            ("setup.fuelMass", 0.0, 110.0),
            ("setup.frontWeightPct", 40.0, 55.0),
            ("setup.cgHeight", 0.15, 0.6),
            ("setup.cgLateral", -0.12, 0.12),
            ("setup.torsionRateF", 500.0, 3600.0),
            ("setup.torsionRateR", 500.0, 3800.0),
            ("setup.damperRateF", 300.0, 10000.0),
            ("setup.damperRateR", 2000.0, 60000.0),
            ("setup.arbRateF", 0.0, 1000.0),
            ("setup.arbRateR", 0.0, 1200.0),
            ("setup.bumpStopGapF", 15.0, 55.0),
            ("setup.bumpStopGapR", 15.0, 55.0),
            ("setup.rodLengthDeltaMmF", -12.0, 12.0),
            ("setup.rodLengthDeltaMmR", -12.0, 12.0),
            ("setup.tieRodDeltaMmF", -8.0, 8.0),
            ("setup.tieRodDeltaMmR", -8.0, 8.0),
            ("setup.camberShimDegF", -5.0, 2.0),
            ("setup.camberShimDegR", -4.0, 2.0),
            ("setup.brakeBias", 48.0, 68.0),
            ("setup.aeroLevel", 0.0, 100.0),
            ("setup.aeroBalance", 38.0, 52.0),
        ];
        specs
            .into_iter()
            .map(|(path, min, max)| ParameterRangeSpecV1 {
                path: String::from(path),
                min,
                max,
            })
            .collect()
    }

    #[test]
    fn thirty_hardware_slices_parallel_equals_serial_and_is_boundary_invariant() {
        let mut static_input = PhysicsInputV1::f1_2026_default();
        static_input.setup.aero_level = 0.0;
        static_input.setup.brake_bias = 52.0;

        let mut extreme_corner = static_input.clone();
        extreme_corner.boundary.speed_kph = 200.0;
        extreme_corner.boundary.target_lat_g = 1.8;
        extreme_corner.boundary.slope_deg = 6.0;
        extreme_corner.boundary.bank_deg = -4.0;
        extreme_corner.boundary.surface_grip = 0.4;
        extreme_corner.boundary.speed_hold = true;

        let ranges = all_30_hardware_ranges();
        assert_eq!(ranges.len(), 30);

        let static_req = FeasibilityEvalRequest {
            input: static_input,
            parameter_ranges: ranges.clone(),
        };
        let corner_req = FeasibilityEvalRequest {
            input: extreme_corner,
            parameter_ranges: ranges,
        };

        let serial = evaluate_plant_feasibility_cancellable(&corner_req, None)
            .expect("serial 30-slice plant feasibility must succeed");
        let parallel = evaluate_plant_feasibility_parallel(&corner_req, None)
            .expect("parallel 30-slice plant feasibility must succeed");
        let static_parallel = evaluate_plant_feasibility_parallel(&static_req, None)
            .expect("static parallel 30-slice plant feasibility must succeed");

        assert_eq!(serial, parallel);
        assert_eq!(parallel, static_parallel);
        assert!(parallel.feasible);
        assert!(parallel.violations.is_empty());
        assert_eq!(parallel.slices.len(), 30);

        let state = FeasibilityHostState::default();
        let resp = evaluate_plant_feasibility_request_with_session(
            1,
            &corner_req,
            &state,
            Some("sess-30-slices"),
        )
        .expect("host evaluation succeeds");
        assert!(!resp.cancelled);
        assert_eq!(resp.revision, 1);
        assert_eq!(resp.report, Some(serial));
        assert_eq!(state.active_count(), 0);
    }

    #[test]
    fn superseded_revision_cancels_older_tasks_while_preserving_same_revision_peers() {
        let state = FeasibilityHostState::default();

        let guard_point_5 = state
            .begin_revision_for_session(5, Some("sess-a"))
            .expect("rev 5 point acquires");
        let guard_slices_5 = state
            .begin_revision_for_session(5, Some("sess-a"))
            .expect("rev 5 slices acquires alongside rev 5 point");
        assert_eq!(state.active_count(), 2);
        assert!(!guard_point_5.is_cancelled());
        assert!(!guard_slices_5.is_cancelled());

        let stale_4 = state.begin_revision_for_session(4, Some("sess-a"));
        assert!(stale_4.is_none());
        assert!(!guard_point_5.is_cancelled());
        assert!(!guard_slices_5.is_cancelled());

        let guard_6 = state
            .begin_revision_for_session(6, Some("sess-a"))
            .expect("rev 6 acquires and supersedes rev 5");
        assert!(guard_point_5.is_cancelled());
        assert!(guard_slices_5.is_cancelled());
        assert!(!guard_6.is_cancelled());

        drop(guard_point_5);
        drop(guard_slices_5);
        assert_eq!(state.active_count(), 1);

        let req_json = r#"{"input":{},"parameterRanges":[]}"#;
        let stale_resp =
            evaluate_plant_feasibility_with_session(5, req_json, &state, Some("sess-a"))
                .expect("stale revision resolves as cancelled");
        assert!(stale_resp.cancelled);
        assert_eq!(stale_resp.revision, 5);
        assert!(stale_resp.report.is_none());

        let state_arc = Arc::new(FeasibilityHostState::default());
        let owned_6 = state_arc
            .begin_revision_owned(6, Some("sess-a"))
            .expect("rev 6 owned acquires");
        assert!(state_arc.begin_revision_owned(5, Some("sess-a")).is_none());
        let owned_7 = state_arc
            .begin_revision_owned(7, Some("sess-a"))
            .expect("rev 7 owned supersedes rev 6");
        assert!(owned_6.is_cancelled());
        assert!(!owned_7.is_cancelled());
        drop(owned_6);
        assert_eq!(state_arc.active_count(), 1);
        drop(owned_7);
        assert_eq!(state_arc.active_count(), 0);

        drop(guard_6);
        assert_eq!(state.active_count(), 0);
    }

    #[test]
    fn explicit_cancel_handles_active_pre_cancel_all_and_retired_sessions() {
        let state = FeasibilityHostState::default();

        assert!(!state.cancel_revision_for_session(Some(10), Some("sess-a")));
        assert!(state
            .begin_revision_for_session(10, Some("sess-a"))
            .is_none());
        assert!(state
            .begin_revision_for_session(10, Some("sess-a"))
            .is_none());

        let guard_11_a = state
            .begin_revision_for_session(11, Some("sess-a"))
            .expect("rev 11 task a acquires");
        let guard_11_b = state
            .begin_revision_for_session(11, Some("sess-a"))
            .expect("rev 11 task b acquires");
        assert_eq!(state.active_count(), 2);

        assert!(state.cancel_revision_for_session(Some(11), Some("sess-a")));
        assert!(guard_11_a.is_cancelled());
        assert!(guard_11_b.is_cancelled());
        drop(guard_11_a);
        drop(guard_11_b);
        assert_eq!(state.active_count(), 0);

        let guard_12 = state
            .begin_revision_for_session(12, Some("sess-a"))
            .expect("rev 12 acquires");
        assert!(state.cancel_revision_for_session(None, Some("sess-a")));
        assert!(guard_12.is_cancelled());
        drop(guard_12);
        assert!(!state.cancel_revision_for_session(None, Some("sess-a")));

        let guard_b = state
            .begin_revision_for_session(1, Some("sess-b"))
            .expect("sess-b rotates session and resets revision space");
        assert!(!guard_b.is_cancelled());
        assert!(!state.cancel_revision_for_session(Some(1), Some("sess-a")));
        assert!(!state.cancel_revision_for_session(None, Some("sess-a")));
        assert!(!guard_b.is_cancelled());
        assert!(state
            .begin_revision_for_session(99, Some("sess-a"))
            .is_none());
        assert!(!guard_b.is_cancelled());

        assert!(state.cancel_revision_for_session(Some(1), Some("sess-b")));
        assert!(guard_b.is_cancelled());
        drop(guard_b);
        assert_eq!(state.active_count(), 0);
    }

    #[test]
    fn session_reset_cleans_up_active_tasks_generation_and_panic_raii() {
        let state = FeasibilityHostState::default();

        let guard_old = state
            .begin_revision_for_session(20, Some("page-1"))
            .expect("page-1 rev 20 acquires");
        assert_eq!(state.active_count(), 1);
        let gen_before = state.generation();

        assert_eq!(state.reset_session(), 1);
        assert!(guard_old.is_cancelled());
        assert_eq!(state.active_count(), 0);
        assert_eq!(state.generation(), gen_before + 1);

        let guard_new = state
            .begin_revision_for_session(1, Some("page-2"))
            .expect("page-2 rev 1 acquires cleanly after reset");
        assert_eq!(state.active_count(), 1);
        assert!(!guard_new.is_cancelled());
        assert_eq!(guard_new.generation(), gen_before + 1);

        drop(guard_old);
        assert_eq!(state.active_count(), 1);
        assert!(!guard_new.is_cancelled());

        assert_eq!(state.cancel_all(), 1);
        assert!(guard_new.is_cancelled());
        drop(guard_new);
        assert_eq!(state.active_count(), 0);

        let panic_res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = state
                .begin_revision_for_session(2, Some("page-2"))
                .expect("acquire before panic");
            assert_eq!(state.active_count(), 1);
            panic!("simulated feasibility evaluator panic");
        }));
        assert!(panic_res.is_err());
        assert_eq!(state.active_count(), 0);
    }

    #[test]
    fn wire_validation_rejects_malformed_requests_and_oversized_revision() {
        let state = FeasibilityHostState::default();

        let oversized_err = evaluate_plant_feasibility_with_session(
            MAX_SAFE_SEED + 1,
            r#"{"input":{},"parameterRanges":[]}"#,
            &state,
            None,
        )
        .expect_err("oversized revision must fail");
        assert_eq!(oversized_err.code, "E_BAD_MESSAGE");

        let unknown_key_err = parse_feasibility_request_str(
            r#"{"input":{},"parameterRanges":[],"extra":true}"#,
        )
        .expect_err("unknown top-level key must fail");
        assert_eq!(unknown_key_err.code, "E_BAD_CONFIG");

        let proto_err = parse_feasibility_request_str(
            r#"{"input":{"setup":{"__proto__":{}}},"parameterRanges":[]}"#,
        )
        .expect_err("prototype pollution key must fail");
        assert_eq!(proto_err.code, "E_BAD_CONFIG");

        let reversed_range_err = parse_feasibility_request_str(
            r#"{"input":{},"parameterRanges":[{"path":"setup.aeroLevel","min":100,"max":0}]}"#,
        )
        .expect_err("reversed parameter range must fail");
        assert_eq!(reversed_range_err.code, "E_BAD_CONFIG");

        let bad_json_err = parse_feasibility_request_str("{not-valid-json")
            .expect_err("malformed json must fail");
        assert_eq!(bad_json_err.code, "E_BAD_MESSAGE");
    }

    #[test]
    fn owned_guard_registered_before_spawn_blocking_is_cancelled_by_cancel_all_supersede_and_shutdown() {
        let state = Arc::new(FeasibilityHostState::default());

        for mode in 0..4_u8 {
            let revision = u64::from(mode) * 10 + 10;
            let task_guard = state
                .begin_revision_owned(revision, Some("sess-queued"))
                .expect("owned guard must register synchronously before spawn_blocking");
            assert_eq!(state.active_count(), 1);

            let worker_queued = Arc::new(std::sync::Barrier::new(2));
            let release_worker = Arc::new(std::sync::Barrier::new(2));
            let q_bg = Arc::clone(&worker_queued);
            let r_bg = Arc::clone(&release_worker);

            let handle = std::thread::spawn(move || {
                let req = FeasibilityEvalRequest {
                    input: PhysicsInputV1::f1_2026_default(),
                    parameter_ranges: Vec::new(),
                };
                q_bg.wait();
                r_bg.wait();
                let maybe_report =
                    evaluate_plant_feasibility_parallel(&req, Some(task_guard.token()));
                let cancelled = task_guard.is_cancelled() || maybe_report.is_none();
                PlantFeasibilityResponse {
                    cancelled,
                    revision,
                    report: if cancelled { None } else { maybe_report },
                }
            });

            worker_queued.wait();
            assert_eq!(state.active_count(), 1);
            let mut superseding_guard = None;
            match mode {
                0 => {
                    assert!(state.cancel_revision_for_session(None, Some("sess-queued")));
                }
                1 => {
                    assert_eq!(state.cancel_all(), 1);
                }
                2 => {
                    superseding_guard = state.begin_revision_owned(revision + 1, Some("sess-queued"));
                    assert!(superseding_guard.is_some());
                }
                _ => {
                    assert_eq!(state.begin_shutdown(), 1);
                    assert!(state.is_shutting_down());
                    assert_eq!(state.begin_shutdown(), 0);
                    assert_eq!(state.reset_session(), 0);
                    assert!(state.is_shutting_down());
                    assert!(state
                        .begin_revision_owned(revision + 5, Some("sess-after-shutdown"))
                        .is_none());
                    assert!(state
                        .begin_revision_for_session(revision + 6, Some("sess-after-shutdown"))
                        .is_none());
                }
            }
            release_worker.wait();
            let resp = handle.join().expect("worker joins");
            assert!(resp.cancelled, "queued mode {mode} must cancel before computing");
            assert!(resp.report.is_none(), "queued mode {mode} must return no report");
            drop(superseding_guard);
            assert_eq!(state.active_count(), 0);
        }

        let panic_state = Arc::new(FeasibilityHostState::default());
        let panic_res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = panic_state
                .begin_revision_owned(1, Some("sess-panic"))
                .expect("owned guard acquires before panic");
            assert_eq!(panic_state.active_count(), 1);
            panic!("simulated owned guard worker panic");
        }));
        assert!(panic_res.is_err());
        assert_eq!(panic_state.active_count(), 0);
    }
}
