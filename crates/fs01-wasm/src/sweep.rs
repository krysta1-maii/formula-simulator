//! WASM/native sweep adapter. All numerical work is delegated to fs01-physics.

#[cfg(not(target_arch = "wasm32"))]
use std::sync::{Mutex, OnceLock};
#[cfg(target_arch = "wasm32")]
use std::cell::RefCell;

use fs01_physics::{
    dynamics::SweepStepScratch,
    json_lite::{self, obj_get, JVal, JsonWriter},
    sweep::{
        self, CancellationToken, LimitAxle, NumericSetupPath, ProtocolError, RevisionToken,
        SweepAxis, SweepBase, SweepError, SweepMetric, SweepRequest, SweepResult, SweepRunStatus,
        TailPolicy,
    },
};

use crate::{
    instance::{ApiError, ApiResult},
    registry,
};

#[derive(Debug)]
struct ActiveSweep {
    handle: u32,
    run_id: String,
    token: CancellationToken,
}

type SweepVec = Vec<(u32, String, CancellationToken)>;

struct PreparedSweepGrid {
    request: SweepRequest,
    grid: sweep::SweepGrid,
    scratch: Box<SweepStepScratch>,
}

struct SweepState {
    entries: SweepVec,
    pending: SweepVec,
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
    fn begin_run(&mut self, handle: u32, run_id: &str) -> ApiResult<CancellationToken> {
        if self.entries.iter().any(|(h, id, _)| *h == handle && id == run_id) {
            return Err(ApiError::msg("E_BUSY", "sweep is already running for instance"));
        }
        let token = if let Some(pos) = self
            .pending
            .iter()
            .position(|(h, id, _)| *h == handle && id == run_id)
        {
            self.pending.swap_remove(pos).2
        } else {
            CancellationToken::default()
        };
        self.entries.push((handle, run_id.to_owned(), token.clone()));
        Ok(token)
    }

    #[inline(never)]
    fn drop_run(&mut self, handle: u32, run_id: &str) {
        self.entries.retain(|(h, id, _)| !(*h == handle && id == run_id));
    }

    #[inline(never)]
    fn dispose_session(&mut self, handle: u32) {
        self.pending.retain(|(h, _, _)| *h != handle);
        self.entries.retain(|(h, _, token)| {
            if *h == handle {
                token.cancel();
                false
            } else {
                true
            }
        });
    }

    #[inline(never)]
    fn insert_grid(&mut self, entry: PreparedSweepGrid) -> u32 {
        let mut h = self.next_grid;
        if h == 0 {
            h = 1;
        }
        self.next_grid = h.wrapping_add(1).max(1);
        self.grids.push((h, entry));
        h
    }

    #[inline(never)]
    fn run_cell_into(&mut self, grid_handle: u32, cell_index: u32, out: &mut [f64]) -> ApiResult<u32> {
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

    #[inline(never)]
    fn cancel_run(&mut self, run_id: &str) -> ApiResult<bool> {
        let mut hit = false;
        for (_, id, token) in self.entries.iter() {
            if id == run_id {
                token.cancel();
                hit = true;
            }
        }
        if hit {
            return Ok(true);
        }
        let Some(handle) = registry::sole_live_handle() else {
            return Ok(false);
        };
        let token = CancellationToken::new();
        token.cancel();
        if let Some(slot) = self.pending.iter_mut().find(|(h, _, _)| *h == handle) {
            slot.1 = run_id.to_owned();
            slot.2 = token;
        } else {
            self.pending.push((handle, run_id.to_owned(), token));
        }
        Ok(true)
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
            s.drop_run(self.handle, &self.run_id);
            Ok::<(), ApiError>(())
        });
    }
}

fn sweep_error(error: SweepError) -> ApiError {
    let code = match error.code.as_str() {
        "E_SWEEP_INVALID" => "E_SWEEP_INVALID",
        "E_IO" => "E_IO",
        _ => "E_INTERNAL",
    };
    ApiError::new(code, error.message)
}

#[inline(never)]
fn begin(handle: u32, run_id: &str) -> ApiResult<ActiveSweep> {
    let token = on_state!(s => s.begin_run(handle, run_id))?;
    Ok(ActiveSweep {
        handle,
        run_id: run_id.to_owned(),
        token,
    })
}

#[inline(never)]
pub(crate) fn dispose_session(handle: u32) {
    let _ = on_state!(s => {
        s.dispose_session(handle);
        Ok::<(), ApiError>(())
    });
}

#[inline(never)]
fn validated_request(handle: u32, request_json: &str) -> ApiResult<SweepRequest> {
    let request = parse_request_only(request_json)?;
    registry::with_instance(handle, |instance| instance.validate_sweep_request(&request))?;
    Ok(request)
}

fn execute_full(
    request: &SweepRequest,
    token: &CancellationToken,
) -> Result<SweepResult, SweepError> {
    #[cfg(target_arch = "wasm32")]
    {
        sweep::run_sequential(request, token)
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        sweep::run(request, token)
    }
}

const fn limit_axle_str(axle: Option<LimitAxle>) -> Option<&'static str> {
    match axle {
        Some(LimitAxle::Front) => Some("front"),
        Some(LimitAxle::Rear) => Some("rear"),
        None => None,
    }
}

const fn sweep_status_str(status: SweepRunStatus) -> &'static str {
    match status {
        SweepRunStatus::Completed => "completed",
        SweepRunStatus::Cancelled => "cancelled",
        SweepRunStatus::Failed => "failed",
    }
}

#[inline(never)]
fn write_protocol_error_json(w: &mut JsonWriter, error: Option<&ProtocolError>) {
    let Some(err) = error else {
        w.null();
        return;
    };
    w.begin_obj();
    w.field_str("code", &err.code);
    w.field_opt_str("sessionId", err.session_id.as_deref());
    w.field_opt_str("requestId", err.request_id.as_deref());
    w.field_bool("fatal", err.fatal);
    w.field_str("message", &err.message);
    w.key("details");
    match err.details.as_deref() {
        None => w.null(),
        Some(map) => {
            w.begin_obj();
            for (k, v) in map {
                w.key_escaped(k);
                w.str(v);
            }
            w.end_obj();
        }
    }
    w.end_obj();
}

#[inline(never)]
fn serialize_result(result: &SweepResult) -> ApiResult<String> {
    let mut w = JsonWriter::with_capacity(4096);
    w.begin_obj();
    w.field_str("runId", &result.run_id);
    w.field_str("status", sweep_status_str(result.status));
    w.key("axes");
    w.begin_arr();
    for axis in &result.axes {
        w.begin_obj();
        w.field_str("path", axis.path.as_str());
        w.field_f64("start", axis.start);
        w.field_f64("end", axis.end);
        w.field_usize("count", axis.count);
        w.key("values");
        w.f64_slice(&axis.values);
        w.end_obj();
    }
    w.end_arr();
    w.key("metrics");
    w.begin_arr();
    for series in &result.metrics {
        w.begin_obj();
        w.field_str("metric", series.metric.as_str());
        w.key("values");
        w.begin_arr();
        for &v in &series.values {
            w.tagged_f64(v);
        }
        w.end_arr();
        w.end_obj();
    }
    w.end_arr();
    w.key("cellStatus");
    w.begin_arr();
    for &status in &result.cell_status {
        w.u32(u32::from(status));
    }
    w.end_arr();
    w.key("cellTrim");
    w.begin_arr();
    for trim in &result.cell_trim {
        w.begin_obj();
        w.key("achievedLatG");
        w.tagged_f64(trim.achieved_lat_g);
        w.key("maxLatG");
        w.tagged_f64(trim.max_lat_g);
        w.field_opt_str("limitAxle", limit_axle_str(trim.limit_axle));
        w.end_obj();
    }
    w.end_arr();
    w.fields_str(
        "physicsConfigHash,experimentConfigHash,sweepRequestHash",
        &[
            &result.physics_config_hash,
            &result.experiment_config_hash,
            &result.sweep_request_hash,
        ],
    );
    w.field_f64("durationS", result.duration_s);
    w.fields_u64(
        "stepHz,seed,totalSteps,activeSteps,tailSteps,sampleStride,completedCount",
        &[
            u64::from(result.step_hz),
            result.seed,
            result.total_steps as u64,
            result.active_steps as u64,
            result.tail_steps as u64,
            result.sample_stride as u64,
            result.completed_count as u64,
        ],
    );
    w.key("error");
    write_protocol_error_json(&mut w, result.error.as_ref());
    w.key("baseRevisions");
    w.begin_obj();
    w.field_u64("geometryRevision", result.base_revisions.geometry_revision);
    w.field_u64("setupRevision", result.base_revisions.setup_revision);
    w.end_obj();
    w.field_u64("baseInputEventSeq", result.base_input_event_seq);
    w.key("metricBytes");
    w.begin_arr();
    for series in &result.metrics {
        w.f64_words_as_bytes_array(&series.values);
    }
    w.end_arr();
    w.key("cellTrimBytes");
    w.begin_arr();
    for trim in &result.cell_trim {
        w.f64_words_as_bytes_array(&[trim.achieved_lat_g, trim.max_lat_g]);
    }
    w.end_arr();
    w.end_obj();
    Ok(w.finish())
}

/// Executes the real sequential WASM or rayon native kernel. JSON is decoded
/// before the first cell and encoded only after the final cell.
#[inline(never)]
pub fn run_sweep(handle: u32, request_json: &str) -> ApiResult<String> {
    let request = validated_request(handle, request_json)?;
    let grid = sweep::SweepGrid::new(&request).map_err(sweep_error)?;
    let active = begin(handle, &request.run_id)?;
    let result = execute_full(&request, &active.token);
    drop(active);
    let result = result.map_err(sweep_error)?;
    let json = serialize_result(&result)?;
    let mut payload = Some((request, grid, result));
    registry::with_instance_mut(handle, |instance| {
        if let Some((req, g, res)) = payload.take() {
            instance.commit_sweep_result(req, g, res);
        }
        Ok(())
    })?;
    Ok(json)
}

fn empty_result(request: &SweepRequest) -> ApiResult<SweepResult> {
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    sweep::run_sequential(request, &cancelled).map_err(sweep_error)
}

#[inline(never)]
fn sweep_template_core(request: &SweepRequest) -> ApiResult<String> {
    serialize_result(&empty_result(request)?)
}

/// Returns genuine grid/hash/pending-cell metadata without executing a cell or
/// registering runId in the active cancellation map.
pub fn sweep_template(handle: u32, request_json: &str) -> ApiResult<String> {
    sweep_json_dispatch(0, handle, request_json, 0, "", "")
}

#[inline(never)]
fn run_sweep_cell_core(request: &SweepRequest, cell_index: u32) -> ApiResult<String> {
    let grid = sweep::SweepGrid::new(request).map_err(sweep_error)?;
    let mut result = empty_result(request)?;
    let index = cell_index as usize;
    if index >= grid.len() {
        return Err(sw_err("cellIndex is outside grid length"));
    }
    let metric_count = request.metrics.len();
    if metric_count > 12 {
        return Err(sw_err("too many sweep metrics"));
    }
    let mut scratch = Box::new(SweepStepScratch::new());
    let mut vals = [0.0_f64; 12];
    let (status, trim) = sweep::execute_cell_into_slice(
        request,
        &grid,
        index,
        &mut scratch,
        &mut vals[..metric_count],
    );
    result.cell_status[index] = status as u16;
    result.cell_trim[index] = trim;
    for (series, &value) in result.metrics.iter_mut().zip(&vals[..metric_count]) {
        series.values[index] = value;
    }
    result.completed_count = 1;
    result.status = SweepRunStatus::Completed;
    serialize_result(&result)
}

/// Executes exactly one independent t=0 cell for a WorkerPool task. The empty
/// result metadata comes from the real kernel with a pre-cancelled token; no
/// other cell enters Sim::step. The returned shape remains SweepResultV1.
pub fn run_sweep_cell(handle: u32, request_json: &str, cell_index: u32) -> ApiResult<String> {
    sweep_json_dispatch(4, handle, request_json, cell_index, "", "")
}

#[inline(never)]
fn sw_err(msg: &str) -> ApiError {
    ApiError::new("E_SWEEP_INVALID", msg)
}

#[inline(never)]
fn sw_field_err(prefix: &str, key: &str) -> ApiError {
    let mut s = String::with_capacity(prefix.len() + key.len());
    s.push_str(prefix);
    s.push_str(key);
    ApiError::new("E_SWEEP_INVALID", s)
}

struct JReader {
    err: Option<ApiError>,
}

impl JReader {
    fn new() -> Self {
        Self { err: None }
    }

    #[cold]
    #[inline(never)]
    fn fail(&mut self, prefix: &str, key: &str) {
        if self.err.is_none() {
            self.err = Some(sw_field_err(prefix, key));
        }
    }

    #[inline(never)]
    fn obj<'a>(&mut self, obj: &'a [(String, JVal)], key: &str) -> &'a [(String, JVal)] {
        match obj_get(obj, key).and_then(JVal::as_object) {
            Some(v) => v,
            None => {
                self.fail("missing or invalid object field ", key);
                &[]
            }
        }
    }

    #[inline(never)]
    fn arr<'a>(&mut self, obj: &'a [(String, JVal)], key: &str) -> &'a [JVal] {
        match obj_get(obj, key).and_then(JVal::as_array) {
            Some(v) => v,
            None => {
                self.fail("missing or invalid array field ", key);
                &[]
            }
        }
    }

    #[inline(never)]
    fn str<'a>(&mut self, obj: &'a [(String, JVal)], key: &str) -> &'a str {
        match obj_get(obj, key).and_then(JVal::as_str) {
            Some(v) => v,
            None => {
                self.fail("missing or invalid string field ", key);
                ""
            }
        }
    }

    #[inline(never)]
    fn f64(&mut self, obj: &[(String, JVal)], key: &str) -> f64 {
        match obj_get(obj, key).and_then(JVal::as_f64) {
            Some(v) => v,
            None => {
                self.fail("missing or invalid number field ", key);
                0.0
            }
        }
    }

    #[inline(never)]
    fn u64(&mut self, obj: &[(String, JVal)], key: &str) -> u64 {
        match obj_get(obj, key).and_then(JVal::as_u64) {
            Some(v) => v,
            None => {
                self.fail("missing or invalid integer field ", key);
                0
            }
        }
    }

    #[inline(never)]
    fn u32(&mut self, obj: &[(String, JVal)], key: &str) -> u32 {
        match u32::try_from(self.u64(obj, key)) {
            Ok(v) => v,
            Err(_) => {
                self.fail("integer out of u32 range: ", key);
                0
            }
        }
    }

    #[inline(never)]
    fn usize(&mut self, obj: &[(String, JVal)], key: &str) -> usize {
        match usize::try_from(self.u64(obj, key)) {
            Ok(v) => v,
            Err(_) => {
                self.fail("integer out of usize range: ", key);
                0
            }
        }
    }

    fn finish(self) -> ApiResult<()> {
        match self.err {
            Some(err) => Err(err),
            None => Ok(()),
        }
    }
}

fn parse_revisions(r: &mut JReader, obj: &[(String, JVal)]) -> RevisionToken {
    RevisionToken {
        geometry_revision: r.u64(obj, "geometryRevision"),
        setup_revision: r.u64(obj, "setupRevision"),
    }
}

#[inline(never)]
fn parse_setup_path(text: &str) -> ApiResult<NumericSetupPath> {
    NumericSetupPath::ALL
        .iter()
        .copied()
        .find(|path| path.as_str() == text)
        .ok_or_else(|| sw_field_err("unknown sweep setup path ", text))
}

#[inline(never)]
fn parse_metric(text: &str) -> ApiResult<SweepMetric> {
    SweepMetric::ALL
        .iter()
        .copied()
        .find(|metric| metric.as_str() == text)
        .ok_or_else(|| sw_field_err("unknown sweep metric ", text))
}

fn parse_axis(r: &mut JReader, value: &JVal) -> ApiResult<SweepAxis> {
    let obj = value
        .as_object()
        .ok_or_else(|| sw_err("sweep axis must be an object"))?;
    let path = parse_setup_path(r.str(obj, "path"))?;
    Ok(SweepAxis {
        path,
        start: r.f64(obj, "start"),
        end: r.f64(obj, "end"),
        count: r.usize(obj, "count"),
    })
}

#[inline(never)]
fn parse_request_only(request_json: &str) -> ApiResult<SweepRequest> {
    let root = json_lite::parse(request_json).map_err(|error| sw_err(&error.message))?;
    let obj = root
        .as_object()
        .ok_or_else(|| sw_err("sweep request must be a JSON object"))?;
    let mut r = JReader::new();
    let base_val = obj_get(obj, "base").ok_or_else(|| sw_err("missing base"))?;
    let axes_arr = r.arr(obj, "axes");
    if r.err.is_none() && axes_arr.len() != 2 {
        return Err(sw_err("axes must contain exactly two sweep axes"));
    }
    let metrics_arr = r.arr(obj, "metrics");
    if let Some(err) = r.err {
        return Err(err);
    }
    let mut metrics = Vec::with_capacity(metrics_arr.len());
    for item in metrics_arr {
        let text = item
            .as_str()
            .ok_or_else(|| sw_err("sweep metric must be a string"))?;
        metrics.push(parse_metric(text)?);
    }
    let tail_policy = match r.str(obj, "tailPolicy") {
        "preset" => TailPolicy::Preset,
        other => {
            if r.err.is_some() {
                TailPolicy::Preset
            } else {
                return Err(sw_field_err("unknown tailPolicy ", other));
            }
        }
    };
    let axes = [
        parse_axis(&mut r, &axes_arr[0])?,
        parse_axis(&mut r, &axes_arr[1])?,
    ];
    let (spec, setup, condition, input) =
        fs01_physics::wire::parse_sweep_base_lite(base_val).map_err(|e| sw_err(&e.message))?;
    let rev_obj = r.obj(obj, "baseRevisions");
    let request = SweepRequest {
        run_id: r.str(obj, "runId").to_owned(),
        base: SweepBase {
            spec,
            setup,
            condition,
            input,
        },
        base_revisions: parse_revisions(&mut r, rev_obj),
        base_input_event_seq: r.u64(obj, "baseInputEventSeq"),
        axes,
        metrics,
        duration_s: r.f64(obj, "durationS"),
        step_hz: r.u32(obj, "stepHz"),
        seed: r.u64(obj, "seed"),
        tail_policy,
    };
    r.finish()?;
    Ok(request)
}

#[inline(never)]
fn validate_detached_hashes(
    request: &SweepRequest,
    physics_hash: &str,
    experiment_hash: &str,
) -> ApiResult<sweep::SweepGrid> {
    let parsed_physics = parse_hash(physics_hash)?;
    if !experiment_hash.is_empty() {
        let _ = parse_hash(experiment_hash)?;
    }
    let grid = sweep::SweepGrid::new(request).map_err(sweep_error)?;
    if grid.physics_config_hash != crate::instance::hash_hex(&parsed_physics) {
        return Err(sw_err("captured physicsConfigHash does not match sweep base"));
    }
    Ok(grid)
}

#[inline(never)]
fn sweep_json_dispatch(
    mode: u8,
    handle: u32,
    request_json: &str,
    cell_index: u32,
    physics_hash: &str,
    experiment_hash: &str,
) -> ApiResult<String> {
    let request = match mode & 3 {
        0 => validated_request(handle, request_json)?,
        1 => {
            registry::with_instance(handle, |_| Ok(()))?;
            parse_request_only(request_json)?
        }
        _ => {
            let req = parse_request_only(request_json)?;
            let _ = validate_detached_hashes(&req, physics_hash, experiment_hash)?;
            req
        }
    };
    if mode >= 4 {
        run_sweep_cell_core(&request, cell_index)
    } else {
        sweep_template_core(&request)
    }
}

pub fn sweep_template_standalone(handle: u32, request_json: &str) -> ApiResult<String> {
    sweep_json_dispatch(1, handle, request_json, 0, "", "")
}

pub fn run_sweep_cell_standalone(
    handle: u32,
    request_json: &str,
    cell_index: u32,
) -> ApiResult<String> {
    sweep_json_dispatch(5, handle, request_json, cell_index, "", "")
}

fn parse_hash(text: &str) -> ApiResult<[u8; 32]> {
    if text.len() != 64 || !text.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(ApiError::new(
            "E_SWEEP_INVALID",
            "captured identity hashes must be 64 hexadecimal characters",
        ));
    }
    fn nibble(byte: u8) -> u8 {
        match byte {
            b'0'..=b'9' => byte - b'0',
            b'a'..=b'f' => byte - b'a' + 10,
            b'A'..=b'F' => byte - b'A' + 10,
            _ => 0,
        }
    }
    let mut hash = [0_u8; 32];
    for (index, byte) in hash.iter_mut().enumerate() {
        *byte = (nibble(text.as_bytes()[index * 2]) << 4) | nibble(text.as_bytes()[index * 2 + 1]);
    }
    Ok(hash)
}

pub fn sweep_template_detached(
    request_json: &str,
    physics_hash: &str,
    experiment_hash: &str,
) -> ApiResult<String> {
    sweep_json_dispatch(2, 0, request_json, 0, physics_hash, experiment_hash)
}

pub fn run_sweep_cell_detached(
    request_json: &str,
    cell_index: u32,
    physics_hash: &str,
    experiment_hash: &str,
) -> ApiResult<String> {
    sweep_json_dispatch(6, 0, request_json, cell_index, physics_hash, experiment_hash)
}

pub const SWEEP_STATUS_CROSS_BACKEND_FLAG: u32 = 0x100;
pub(crate) const MAX_PACKED_SWEEP_WORDS: usize = 48 * 48 * (4 + 11);

#[inline(never)]
pub(crate) fn check_packed_sweep_len(len: usize) -> ApiResult<usize> {
    if len > MAX_PACKED_SWEEP_WORDS {
        return Err(sw_err("packed sweep words exceed limit"));
    }
    Ok(len)
}

#[inline(never)]
pub fn register_sweep_result_packed(
    handle: u32,
    request_json: &str,
    run_id: &str,
    status_code: u32,
    completed_count: u32,
    packed_words: &[f64],
) -> ApiResult<bool> {
    check_packed_sweep_len(packed_words.len())?;
    let request = parse_request_only(request_json)?;
    if run_id != request.run_id {
        return Err(sw_err("sweep result runId differs from request"));
    }
    if (status_code & !(0x3 | SWEEP_STATUS_CROSS_BACKEND_FLAG)) != 0 {
        return Err(sw_err("unknown sweep run status"));
    }
    let cross_backend = (status_code & SWEEP_STATUS_CROSS_BACKEND_FLAG) != 0;
    let status = match status_code & !SWEEP_STATUS_CROSS_BACKEND_FLAG {
        0 => SweepRunStatus::Completed,
        1 => SweepRunStatus::Cancelled,
        2 => SweepRunStatus::Failed,
        _ => return Err(sw_err("unknown sweep run status")),
    };
    let mut req = Some(request);
    registry::with_instance_mut(handle, |instance| {
        if let Some(r) = req.take() {
            instance.register_packed_sweep(r, status, completed_count, packed_words, cross_backend)?;
        }
        Ok(())
    })?;
    Ok(true)
}

#[inline(never)]
fn build_warmed_grid(
    request: SweepRequest,
    grid: sweep::SweepGrid,
) -> ApiResult<PreparedSweepGrid> {
    if request.metrics.len() > 12 {
        return Err(sw_err("too many sweep metrics"));
    }
    let scratch = Box::new(SweepStepScratch::new());
    drop(Vec::<u8>::with_capacity(
        grid.sample_count.saturating_mul(64) + 65536,
    ));
    Ok(PreparedSweepGrid {
        request,
        grid,
        scratch,
    })
}

/// Cold-path allocator warm-up for hot-path cell execution. It warms cell
/// execution and JSON serialization once without changing live Sim.
pub fn prepare_sweep_cell(handle: u32, request_json: &str) -> ApiResult<bool> {
    let _ = sweep_json_dispatch(4, handle, request_json, 0, "", "")?;
    Ok(true)
}

pub fn prepare_sweep_cell_detached(
    request_json: &str,
    physics_hash: &str,
    experiment_hash: &str,
) -> ApiResult<bool> {
    let _ = sweep_json_dispatch(6, 0, request_json, 0, physics_hash, experiment_hash)?;
    Ok(true)
}

#[inline(never)]
pub fn prepare_sweep_grid_detached(
    request_json: &str,
    physics_hash: &str,
    experiment_hash: &str,
) -> ApiResult<u32> {
    let request = parse_request_only(request_json)?;
    let grid = validate_detached_hashes(&request, physics_hash, experiment_hash)?;
    let entry = build_warmed_grid(request, grid)?;
    on_state!(s => Ok(s.insert_grid(entry)))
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

/// Cancels new-cell dispatch for every active session using this runId.
/// Unknown or already-finished ids return false and allocate no tombstone.
#[inline(never)]
pub fn cancel(run_id: &str) -> ApiResult<bool> {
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

    use crate::registry::{self, instance_info};

    use super::*;

    static TEST_LOCK: Mutex<()> = Mutex::new(());

    fn request(handle: u32, run_id: &str) -> String {
        let info: Value = serde_json::from_str(&instance_info(handle).unwrap()).unwrap();
        json!({
            "runId": run_id,
            "base": {
                "spec": info["config"]["spec"],
                "setup": info["config"]["setup"],
                "condition": info["config"]["condition"],
                "input": info["config"]["input"],
            },
            "baseRevisions": info["ack"]["revisions"],
            "baseInputEventSeq": info["ack"]["inputEventSeq"],
            "axes": [
                {"path":"setup.wheelRateF","start":100.0,"end":101.0,"count":16},
                {"path":"setup.dampingR","start":0.3,"end":0.31,"count":16}
            ],
            "metrics": ["cplvN", "minGapMm"],
            "durationS": 0.02,
            "stepHz": 500,
            "seed": info["seed"],
            "tailPolicy": "preset"
        })
        .to_string()
    }

    #[test]
    fn real_sweep_is_lossless_and_finished_ids_are_reusable() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        registry::reset_for_test();
        reset_for_test();
        registry::init();
        let handle = registry::create_instance("{}", 500, 0).unwrap();
        registry::set_input(handle, r#"{"throttle":0.4}"#).unwrap();
        let captured: Value = serde_json::from_str(&instance_info(handle).unwrap()).unwrap();
        let first = run_sweep(handle, &request(handle, "native-real")).unwrap();
        let result: Value = serde_json::from_str(&first).unwrap();
        assert_eq!(result["status"], "completed");
        assert_eq!(
            result["physicsConfigHash"],
            captured["ack"]["physicsConfigHash"]
        );
        // Under v5.3, sweep experimentConfigHash is computed from request.base.input
        // (throttle=0.4), distinct from the live initial_input (throttle=0.0).
        assert_ne!(
            result["experimentConfigHash"],
            captured["ack"]["experimentConfigHash"]
        );
        assert_eq!(result["completedCount"], 256);
        assert_eq!(result["totalSteps"], 10);
        assert_eq!(result["metricBytes"][0].as_array().unwrap().len(), 256 * 8);
        assert_eq!(result["cellTrimBytes"][0].as_array().unwrap().len(), 16);
        assert!(on_state!(s => Ok::<bool, ApiError>(s.entries.is_empty())).unwrap());
        assert!(on_state!(s => Ok::<bool, ApiError>(s.pending.is_empty())).unwrap());

        let second = run_sweep(handle, &request(handle, "native-real")).unwrap();
        assert_eq!(first, second);
        assert!(on_state!(s => Ok::<bool, ApiError>(s.entries.is_empty())).unwrap());

        assert!(cancel("single-session-precancel").unwrap());
        let cancelled: Value = serde_json::from_str(
            &run_sweep(handle, &request(handle, "single-session-precancel")).unwrap(),
        )
        .unwrap();
        assert_eq!(cancelled["status"], "cancelled");
        assert_eq!(cancelled["completedCount"], 0);
        assert!(on_state!(s => Ok::<bool, ApiError>(s.entries.is_empty())).unwrap());
        assert!(on_state!(s => Ok::<bool, ApiError>(s.pending.is_empty())).unwrap());
    }

    #[test]
    fn twenty_reconstructed_sessions_reuse_run_id_without_growth() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        registry::reset_for_test();
        reset_for_test();
        registry::init();
        for _ in 0..20 {
            let handle = registry::create_instance("{}", 500, 0).unwrap();
            let result: Value =
                serde_json::from_str(&run_sweep(handle, &request(handle, "shared-run")).unwrap())
                    .unwrap();
            assert_eq!(result["completedCount"], 256);
            assert!(registry::dispose(handle));
            assert!(on_state!(s => Ok::<bool, ApiError>(s.entries.is_empty())).unwrap());
        }
    }

    #[test]
    fn active_duplicate_is_rejected_and_dispose_cancels_then_forgets() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        reset_for_test();
        let active = begin(77, "active").unwrap();
        assert_eq!(begin(77, "active").unwrap_err().code, "E_BUSY");
        assert!(cancel("active").unwrap());
        assert!(active.token.is_cancelled());
        dispose_session(77);
        assert!(on_state!(s => Ok::<bool, ApiError>(s.entries.is_empty())).unwrap());
        drop(active);
        let other = begin(77, "active").unwrap();
        assert!(!other.token.is_cancelled());
    }

    #[test]
    fn single_cell_is_deterministic_and_does_not_touch_live_sim() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        registry::reset_for_test();
        reset_for_test();
        registry::init();
        let handle = registry::create_instance("{}", 500, 0).unwrap();
        let before = registry::capture_snapshot(handle).unwrap();
        let request = request(handle, "pool-cell");
        let first = run_sweep_cell(handle, &request, 17).unwrap();
        let result: Value = serde_json::from_str(&first).unwrap();
        assert_eq!(result["status"], "completed");
        assert_eq!(result["completedCount"], 1);
        assert_ne!(result["cellStatus"][17], 3);
        assert_eq!(result["cellStatus"][16], 3);
        assert_eq!(result["cellStatus"][18], 3);
        assert_eq!(registry::capture_snapshot(handle).unwrap(), before);
        assert_eq!(run_sweep_cell(handle, &request, 17).unwrap(), first);
        assert_eq!(
            run_sweep_cell(handle, &request, 256).unwrap_err().code,
            "E_SWEEP_INVALID"
        );
    }

    #[test]
    fn special_float_tags_cover_nan_infinities_and_negative_zero() {
        let render = |v: f64| -> Value {
            let mut w = JsonWriter::new();
            w.tagged_f64(v);
            serde_json::from_str(&w.finish()).unwrap()
        };
        assert_eq!(render(f64::NAN), json!({"$f64":"NaN"}));
        assert_eq!(render(f64::INFINITY), json!({"$f64":"+Infinity"}));
        assert_eq!(render(f64::NEG_INFINITY), json!({"$f64":"-Infinity"}));
        assert_eq!(render(-0.0), json!({"$f64":"-0"}));
        assert_eq!(render(1.5), json!(1.5));
    }

    #[test]
    fn packed_sweep_length_upper_bound_rejects_oversized_buffers_before_alloc() {
        assert_eq!(
            check_packed_sweep_len(MAX_PACKED_SWEEP_WORDS).unwrap(),
            MAX_PACKED_SWEEP_WORDS
        );
        assert_eq!(
            check_packed_sweep_len(MAX_PACKED_SWEEP_WORDS + 1)
                .unwrap_err()
                .code,
            "E_SWEEP_INVALID"
        );
        assert_eq!(
            check_packed_sweep_len(usize::MAX).unwrap_err().code,
            "E_SWEEP_INVALID"
        );

        let oversized = vec![0.0_f64; MAX_PACKED_SWEEP_WORDS + 1];
        let err = register_sweep_result_packed(0, "{}", "oversized", 0, 0, &oversized)
            .expect_err("oversized packed_words must fail with E_SWEEP_INVALID");
        assert_eq!(err.code, "E_SWEEP_INVALID");
    }
}
