#[cfg(target_arch = "wasm32")]
use std::cell::RefCell;
#[cfg(not(target_arch = "wasm32"))]
use std::sync::{Mutex, OnceLock};

use fs01_physics::{
    dynamics::SweepStepScratch,
    json_lite::{self, JsonWriter},
    sweep::{self, CancellationToken, LimitAxle, SweepGrid, SweepRequest, SweepResult},
};

use crate::error::{ApiError, ApiResult};

const MAX_PENDING_CANCELS: usize = 32;
const MAX_PREPARED_GRIDS: usize = 16;

struct ActiveSweep {
    run_id: String,
    token: CancellationToken,
}

struct PreparedSweepGrid {
    request: SweepRequest,
    grid: SweepGrid,
    scratch: Box<SweepStepScratch>,
}

struct SweepState {
    entries: Vec<(String, CancellationToken)>,
    pending: Vec<(String, CancellationToken)>,
    grids: Vec<(u32, PreparedSweepGrid)>,
    next_grid: u32,
}

impl SweepState {
    const fn new() -> Self {
        Self {
            entries: Vec::new(),
            pending: Vec::new(),
            grids: Vec::new(),
            next_grid: 1,
        }
    }

    #[inline(never)]
    fn begin_run(&mut self, run_id: &str) -> ApiResult<CancellationToken> {
        if self.entries.iter().any(|(id, _)| id == run_id) {
            return Err(ApiError::msg("E_BUSY", "sweep runId is already active"));
        }
        let token = if let Some(pos) = self.pending.iter().position(|(id, _)| id == run_id) {
            self.pending.swap_remove(pos).1
        } else {
            CancellationToken::default()
        };
        self.entries.push((run_id.to_owned(), token.clone()));
        Ok(token)
    }

    #[inline(never)]
    fn drop_run(&mut self, run_id: &str) {
        self.entries.retain(|(id, _)| id != run_id);
    }

    #[inline(never)]
    fn cancel_run(&mut self, run_id: &str) -> ApiResult<bool> {
        if run_id.is_empty() {
            return Err(sw_err("runId must be a non-empty string"));
        }
        let mut hit = false;
        for (id, token) in &self.entries {
            if id == run_id {
                token.cancel();
                hit = true;
            }
        }
        if hit {
            return Ok(true);
        }
        let token = CancellationToken::new();
        token.cancel();
        if let Some(slot) = self.pending.iter_mut().find(|(id, _)| id == run_id) {
            slot.1 = token;
        } else {
            if self.pending.len() >= MAX_PENDING_CANCELS {
                self.pending.remove(0);
            }
            self.pending.push((run_id.to_owned(), token));
        }
        Ok(true)
    }

    #[inline(never)]
    fn insert_grid(&mut self, entry: PreparedSweepGrid) -> ApiResult<u32> {
        if self.grids.len() >= MAX_PREPARED_GRIDS {
            return Err(ApiError::msg("E_BUSY", "too many prepared sweep grids"));
        }
        let mut h = self.next_grid;
        if h == 0 {
            h = 1;
        }
        while self.grids.iter().any(|(existing, _)| *existing == h) {
            h = h.wrapping_add(1).max(1);
        }
        self.next_grid = h.wrapping_add(1).max(1);
        self.grids.push((h, entry));
        Ok(h)
    }

    #[inline(never)]
    fn run_cell_into(
        &mut self,
        grid_handle: u32,
        cell_index: u32,
        out: &mut [f64],
    ) -> ApiResult<u32> {
        let Some((_, entry)) = self.grids.iter_mut().find(|(h, _)| *h == grid_handle) else {
            return Err(ApiError::msg("E_NOT_READY", "unknown prepared sweep grid handle"));
        };
        let metric_count = entry.request.metrics.len();
        let needed = 4 + metric_count;
        if out.len() < needed {
            return Err(sw_err("output slice is smaller than 4 + metricCount"));
        }
        let index = cell_index as usize;
        if index >= entry.grid.len() {
            return Err(sw_err("cellIndex is outside grid length"));
        }
        let (status, trim) = sweep::execute_cell_into_slice(
            &entry.request,
            &entry.grid,
            index,
            &mut entry.scratch,
            &mut out[4..needed],
        );
        out[0] = f64::from(status as u16);
        out[1] = trim.achieved_lat_g;
        out[2] = trim.max_lat_g;
        out[3] = match trim.limit_axle {
            None => 0.0,
            Some(LimitAxle::Front) => 1.0,
            Some(LimitAxle::Rear) => 2.0,
        };
        Ok(needed as u32)
    }

    #[inline(never)]
    fn dispose_grid(&mut self, grid_handle: u32) -> bool {
        if let Some(pos) = self.grids.iter().position(|(h, _)| *h == grid_handle) {
            self.grids.swap_remove(pos);
            true
        } else {
            false
        }
    }
}

#[cfg(target_arch = "wasm32")]
#[cold]
#[inline(never)]
fn sweep_borrow_err() -> ApiError {
    ApiError::msg("E_INTERNAL", "sweep state borrow conflict")
}

#[cfg(target_arch = "wasm32")]
thread_local! {
    static STATE: RefCell<SweepState> = const { RefCell::new(SweepState::new()) };
}

#[cfg(not(target_arch = "wasm32"))]
static STATE: OnceLock<Mutex<SweepState>> = OnceLock::new();

#[cfg(target_arch = "wasm32")]
macro_rules! on_state {
    ($s:ident => $body:expr) => {
        STATE.with(|cell| match cell.try_borrow_mut() {
            Ok(mut guard) => {
                let $s = &mut *guard;
                $body
            }
            Err(_) => Err(sweep_borrow_err()),
        })
    };
}

#[cfg(not(target_arch = "wasm32"))]
macro_rules! on_state {
    ($s:ident => $body:expr) => {
        match STATE.get_or_init(|| Mutex::new(SweepState::new())).lock() {
            Ok(mut guard) => {
                let $s = &mut *guard;
                $body
            }
            Err(_) => Err(ApiError::msg("E_INTERNAL", "sweep state registry is poisoned")),
        }
    };
}

impl Drop for ActiveSweep {
    fn drop(&mut self) {
        let _ = on_state!(s => {
            s.drop_run(&self.run_id);
            Ok::<(), ApiError>(())
        });
    }
}

#[cold]
#[inline(never)]
fn sw_err(msg: &str) -> ApiError {
    ApiError::new("E_SWEEP_INVALID", msg)
}

#[inline(never)]
fn begin(run_id: &str) -> ApiResult<ActiveSweep> {
    let token = on_state!(s => s.begin_run(run_id))?;
    Ok(ActiveSweep {
        run_id: run_id.to_owned(),
        token,
    })
}

fn parse_request(request_json: &str) -> ApiResult<SweepRequest> {
    let val = json_lite::parse(request_json).map_err(|e| sw_err(&e.message))?;
    Ok(sweep::parse_sweep_request_lite(&val)?)
}

fn serialize_result(result: &SweepResult) -> String {
    let mut w = JsonWriter::with_capacity(4096);
    sweep::write_sweep_result_json(&mut w, result);
    w.finish()
}

fn normalize_opt_hash(input_hash: Option<&str>) -> Option<&str> {
    input_hash.filter(|s| !s.is_empty())
}

#[inline(never)]
pub fn run_sweep(request_json: &str) -> ApiResult<String> {
    let request = parse_request(request_json)?;
    let _ = SweepGrid::new(&request)?;
    let active = begin(&request.run_id)?;
    #[cfg(target_arch = "wasm32")]
    let result = sweep::run_sequential(&request, &active.token);
    #[cfg(not(target_arch = "wasm32"))]
    let result = sweep::run(&request, &active.token);
    drop(active);
    let result = result?;
    Ok(serialize_result(&result))
}

#[inline(never)]
pub fn sweep_template(request_json: &str, input_hash: Option<&str>) -> ApiResult<String> {
    let request = parse_request(request_json)?;
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    let result = sweep::run_sequential_with_input_hash(
        &request,
        &cancelled,
        normalize_opt_hash(input_hash),
    )?;
    Ok(serialize_result(&result))
}

#[inline(never)]
pub fn prepare_sweep_grid(request_json: &str, input_hash: Option<&str>) -> ApiResult<u32> {
    let request = parse_request(request_json)?;
    let grid = SweepGrid::new_with_input_hash(&request, normalize_opt_hash(input_hash))?;
    if request.metrics.len() > 12 {
        return Err(sw_err("too many sweep metrics"));
    }
    let entry = PreparedSweepGrid {
        request,
        grid,
        scratch: Box::new(SweepStepScratch::new()),
    };
    on_state!(s => s.insert_grid(entry))
}

#[inline(never)]
pub fn run_sweep_cell_into_slice(
    grid_handle: u32,
    cell_index: u32,
    out: &mut [f64],
) -> ApiResult<u32> {
    on_state!(s => s.run_cell_into(grid_handle, cell_index, out))
}

#[inline(never)]
pub fn dispose_sweep_grid(grid_handle: u32) -> bool {
    on_state!(s => Ok::<bool, ApiError>(s.dispose_grid(grid_handle))).unwrap_or(false)
}

#[inline(never)]
pub fn cancel_sweep(run_id: &str) -> ApiResult<bool> {
    on_state!(s => s.cancel_run(run_id))
}

#[cfg(test)]
pub(crate) fn reset_for_test() {
    let _ = on_state!(s => {
        s.pending.clear();
        s.entries.clear();
        s.grids.clear();
        Ok::<(), ApiError>(())
    });
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;
    use crate::episode::compute_input_hash;

    static TEST_LOCK: Mutex<()> = Mutex::new(());

    fn sample_request(run_id: &str) -> String {
        json!({
            "runId": run_id,
            "base": {
                "vehicle": {},
                "setup": {},
                "boundary": { "speedKph": 160.0, "targetLatG": 0.0, "slopeDeg": 0.0, "bankDeg": 0.0, "surfaceGrip": 1.4, "speedHold": true },
                "excitation": null
            },
            "axes": [
                { "path": "setup.torsionRateF", "start": 1200.0, "end": 1600.0, "count": 3 },
                { "path": "setup.damperRateR", "start": 15000.0, "end": 20000.0, "count": 3 }
            ],
            "metrics": ["cplvN", "minGapMm", "settlingTimeS"],
            "stepHz": 500,
            "seed": 0
        })
        .to_string()
    }

    #[test]
    fn sweep_run_template_grid_and_precancel_work_end_to_end() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset_for_test();

        let base_json = json!({
            "vehicle": {},
            "setup": {},
            "boundary": { "speedKph": 160.0, "targetLatG": 0.0, "slopeDeg": 0.0, "bankDeg": 0.0, "surfaceGrip": 1.4, "speedHold": true },
            "excitation": null
        })
        .to_string();
        let expected_hash = compute_input_hash(&base_json, 500, 0).unwrap();

        let req = sample_request("v11-run");
        let tpl: Value =
            serde_json::from_str(&sweep_template(&req, Some(&expected_hash)).unwrap()).unwrap();
        assert_eq!(tpl["status"], "cancelled");
        assert_eq!(tpl["completedCount"], 0);
        assert_eq!(tpl["inputHash"], expected_hash);
        assert_eq!(tpl["cellStatus"].as_array().unwrap().len(), 9);

        let full_json = run_sweep(&req).unwrap();
        let full: Value = serde_json::from_str(&full_json).unwrap();
        assert_eq!(full["status"], "completed");
        assert_eq!(full["completedCount"], 9);
        assert_eq!(full["inputHash"], expected_hash);
        assert_eq!(full["metrics"].as_array().unwrap().len(), 3);

        let grid_handle = prepare_sweep_grid(&req, Some(&expected_hash)).unwrap();
        let mut cell_buf = [0.0_f64; 16];
        let written = run_sweep_cell_into_slice(grid_handle, 4, &mut cell_buf).unwrap();
        assert_eq!(written, 7);
        assert_eq!(cell_buf[0] as u64, full["cellStatus"][4].as_u64().unwrap());
        assert_eq!(
            cell_buf[4].to_bits(),
            full["metrics"][0]["values"][4].as_f64().unwrap().to_bits()
        );
        assert_eq!(
            cell_buf[5].to_bits(),
            full["metrics"][1]["values"][4].as_f64().unwrap().to_bits()
        );
        assert!(dispose_sweep_grid(grid_handle));
        assert!(!dispose_sweep_grid(grid_handle));
        assert_eq!(
            run_sweep_cell_into_slice(grid_handle, 0, &mut cell_buf)
                .unwrap_err()
                .code,
            "E_NOT_READY"
        );

        let bad_hash = "0".repeat(64);
        assert_eq!(
            prepare_sweep_grid(&req, Some(&bad_hash)).unwrap_err().code,
            "E_SWEEP_INVALID"
        );

        assert!(cancel_sweep("precancel-v11").unwrap());
        let cancelled: Value =
            serde_json::from_str(&run_sweep(&sample_request("precancel-v11")).unwrap()).unwrap();
        assert_eq!(cancelled["status"], "cancelled");
        assert_eq!(cancelled["completedCount"], 0);
        assert!(on_state!(s => Ok::<bool, ApiError>(s.entries.is_empty())).unwrap());
        assert!(on_state!(s => Ok::<bool, ApiError>(s.pending.is_empty())).unwrap());
    }

    #[test]
    fn prepared_sweep_grid_table_is_capped() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        reset_for_test();
        let req = sample_request("grid-cap");
        let mut handles = Vec::new();
        for _ in 0..MAX_PREPARED_GRIDS {
            handles.push(prepare_sweep_grid(&req, None).unwrap());
        }
        assert_eq!(prepare_sweep_grid(&req, None).unwrap_err().code, "E_BUSY");
        assert!(dispose_sweep_grid(handles.pop().unwrap()));
        handles.push(prepare_sweep_grid(&req, None).unwrap());
        for h in handles {
            assert!(dispose_sweep_grid(h));
        }
    }
}
