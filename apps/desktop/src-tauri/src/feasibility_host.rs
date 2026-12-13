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

use crate::episode_host::{HostTaskGuard, HostTaskRegistry, RegisterTaskOutcome};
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
    guard: HostTaskGuard<'a, u64, FeasibilitySessionState>,
}

impl FeasibilityTaskGuard<'_> {
    pub fn token(&self) -> &Arc<AtomicBool> {
        self.guard.token()
    }

    pub fn is_cancelled(&self) -> bool {
        self.guard.is_cancelled()
    }

    pub fn generation(&self) -> u64 {
        self.guard.generation()
    }
}

impl Drop for FeasibilityTaskGuard<'_> {
    fn drop(&mut self) {
        let generation = self.guard.generation();
        let task_id = self.task_id;
        let _ = self
            .state
            .registry
            .with_state_mut_for_generation(generation, |session| {
                session.active_by_id.remove(&task_id);
            });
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

    pub fn begin_revision(&self, revision: u64) -> Option<FeasibilityTaskGuard<'_>> {
        self.begin_revision_for_session(revision, None)
    }

    pub fn begin_revision_for_session(
        &self,
        revision: u64,
        session_token: Option<&str>,
    ) -> Option<FeasibilityTaskGuard<'_>> {
        let task_id = self.allocate_task_id();
        let guard = match self.registry.begin_task(task_id, session_token) {
            RegisterTaskOutcome::Acquired(guard) => guard,
            RegisterTaskOutcome::Cancelled | RegisterTaskOutcome::CapacityExceeded => return None,
        };
        let generation = guard.generation();
        let token = Arc::clone(guard.token());
        let accepted = self
            .registry
            .with_state_mut_for_generation(generation, |session| {
                if guard.is_cancelled() || task_id <= session.cancelled_up_to_task_id {
                    token.store(true, Ordering::Release);
                    return false;
                }
                if revision < session.latest_revision {
                    token.store(true, Ordering::Release);
                    return false;
                }
                if session.cancelled_revisions.contains(&revision) {
                    token.store(true, Ordering::Release);
                    return false;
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
                    .insert(task_id, (revision, Arc::clone(&token)));
                true
            })
            .unwrap_or(false);
        if !accepted {
            drop(guard);
            return None;
        }
        Some(FeasibilityTaskGuard {
            state: self,
            task_id,
            guard,
        })
    }

    pub fn supersede_older_for_session(
        &self,
        revision: u64,
        session_token: Option<&str>,
    ) -> bool {
        let probe_id = self.allocate_task_id();
        let probe_guard = match self.registry.begin_task(probe_id, session_token) {
            RegisterTaskOutcome::Acquired(guard) => guard,
            RegisterTaskOutcome::Cancelled | RegisterTaskOutcome::CapacityExceeded => return false,
        };
        let generation = probe_guard.generation();
        let allowed = self
            .registry
            .with_state_mut_for_generation(generation, |session| {
                if probe_guard.is_cancelled() || probe_id <= session.cancelled_up_to_task_id {
                    return false;
                }
                if revision < session.latest_revision {
                    return false;
                }
                if session.cancelled_revisions.contains(&revision) {
                    return false;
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
                true
            })
            .unwrap_or(false);
        drop(probe_guard);
        allowed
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
        let probe_id = self.allocate_task_id();
        let probe_guard = match self.registry.begin_task(probe_id, session_token) {
            RegisterTaskOutcome::Acquired(guard) => guard,
            RegisterTaskOutcome::Cancelled | RegisterTaskOutcome::CapacityExceeded => return false,
        };
        let generation = probe_guard.generation();
        let cancelled_any = self
            .registry
            .with_state_mut_for_generation(generation, |session| match revision {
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
                        session.cancelled_up_to_task_id.max(probe_id);
                    let mut hit = false;
                    for (_, flag) in session.active_by_id.values() {
                        flag.store(true, Ordering::Release);
                        hit = true;
                    }
                    hit
                }
            })
            .unwrap_or(false);
        drop(probe_guard);
        cancelled_any
    }

    pub fn cancel_all(&self) -> usize {
        self.registry.cancel_all()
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
    if !state.supersede_older_for_session(revision, session_token.as_deref()) {
        return Ok(PlantFeasibilityResponse {
            cancelled: true,
            revision,
            report: None,
        });
    }
    let state_clone = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        evaluate_plant_feasibility_request_with_session(
            revision,
            &request,
            &state_clone,
            session_token.as_deref(),
        )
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

        assert!(!state.supersede_older_for_session(5, Some("sess-a")));
        assert!(state.supersede_older_for_session(7, Some("sess-a")));
        assert!(guard_6.is_cancelled());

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
}
