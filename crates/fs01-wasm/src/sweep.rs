//! WASM/native sweep adapter. All numerical work is delegated to fs01-physics.

use std::{
    collections::BTreeMap,
    sync::{Mutex, OnceLock},
};

use fs01_physics::sweep::{
    self, CancellationToken, SweepError, SweepRequest, SweepResult, SweepRunStatus,
};
use serde_json::{json, Value};

use crate::{
    instance::{ApiError, ApiResult},
    registry,
};

#[derive(Clone, Debug, Eq, Ord, PartialEq, PartialOrd)]
struct SweepKey {
    handle: u32,
    run_id: String,
}

#[derive(Debug)]
struct ActiveSweep {
    key: SweepKey,
    token: CancellationToken,
}

impl Drop for ActiveSweep {
    fn drop(&mut self) {
        if let Ok(mut entries) = entries().lock() {
            entries.remove(&self.key);
        }
    }
}

/// Only active work is retained. Completed, failed and cancelled runs leave no
/// tombstone, so runId reuse and repeated Worker/session reconstruction are bounded.
fn entries() -> &'static Mutex<BTreeMap<SweepKey, CancellationToken>> {
    static ENTRIES: OnceLock<Mutex<BTreeMap<SweepKey, CancellationToken>>> = OnceLock::new();
    ENTRIES.get_or_init(|| Mutex::new(BTreeMap::new()))
}

fn pending() -> &'static Mutex<BTreeMap<u32, (String, CancellationToken)>> {
    static PENDING: OnceLock<Mutex<BTreeMap<u32, (String, CancellationToken)>>> = OnceLock::new();
    PENDING.get_or_init(|| Mutex::new(BTreeMap::new()))
}

fn lock_entries() -> ApiResult<std::sync::MutexGuard<'static, BTreeMap<SweepKey, CancellationToken>>>
{
    entries()
        .lock()
        .map_err(|_| ApiError::new("E_INTERNAL", "sweep cancellation registry is poisoned"))
}

fn sweep_error(error: SweepError) -> ApiError {
    let code = match error.code.as_str() {
        "E_SWEEP_INVALID" => "E_SWEEP_INVALID",
        "E_IO" => "E_IO",
        _ => "E_INTERNAL",
    };
    ApiError::new(code, error.message)
}

fn begin(handle: u32, run_id: &str) -> ApiResult<ActiveSweep> {
    let key = SweepKey {
        handle,
        run_id: run_id.to_owned(),
    };
    let mut entries = lock_entries()?;
    if entries.contains_key(&key) {
        return Err(ApiError::new(
            "E_BUSY",
            format!("sweep {run_id} is already running for instance {handle}"),
        ));
    }
    let token = pending()
        .lock()
        .map_err(|_| ApiError::new("E_INTERNAL", "pending sweep registry is poisoned"))?
        .remove(&handle)
        .filter(|(pending_run_id, _)| pending_run_id == run_id)
        .map(|(_, token)| token)
        .unwrap_or_default();
    entries.insert(key.clone(), token.clone());
    Ok(ActiveSweep { key, token })
}

pub(crate) fn dispose_session(handle: u32) {
    if let Ok(mut pending) = pending().lock() {
        pending.remove(&handle);
    }
    if let Ok(mut entries) = entries().lock() {
        entries.retain(|key, token| {
            if key.handle == handle {
                token.cancel();
                false
            } else {
                true
            }
        });
    }
}

fn validated_request(
    handle: u32,
    request_json: &str,
) -> ApiResult<(SweepRequest, sweep::SweepIdentity)> {
    let request: SweepRequest = serde_json::from_str(request_json)
        .map_err(|error| ApiError::new("E_SWEEP_INVALID", error.to_string()))?;
    let identity = registry::with_instance(handle, |instance| {
        instance.validate_sweep_request(&request)?;
        Ok(instance.sweep_identity())
    })?;
    Ok((request, identity))
}

fn execute_full(
    request: &SweepRequest,
    token: &CancellationToken,
    identity: &sweep::SweepIdentity,
) -> Result<SweepResult, SweepError> {
    #[cfg(target_arch = "wasm32")]
    {
        sweep::run_sequential_with_identity(request, token, identity)
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        sweep::run_with_identity(request, token, identity)
    }
}

fn tagged_f64(value: f64) -> Value {
    if value == 0.0 && value.is_sign_negative() {
        json!({"$f64": "-0"})
    } else if value.is_nan() {
        json!({"$f64": "NaN"})
    } else if value == f64::INFINITY {
        json!({"$f64": "+Infinity"})
    } else if value == f64::NEG_INFINITY {
        json!({"$f64": "-Infinity"})
    } else {
        json!(value)
    }
}

fn words_bytes(values: impl IntoIterator<Item = f64>) -> Vec<u8> {
    let mut bytes = Vec::new();
    for value in values {
        bytes.extend_from_slice(&value.to_le_bytes());
    }
    bytes
}

fn result_to_value(result: &SweepResult) -> ApiResult<Value> {
    let mut value = serde_json::to_value(result)
        .map_err(|error| ApiError::new("E_INTERNAL", error.to_string()))?;
    let metrics: Vec<Value> = result
        .metrics
        .iter()
        .map(|series| {
            json!({
                "metric": series.metric,
                "values": series.values.iter().map(|value| tagged_f64(*value)).collect::<Vec<_>>(),
            })
        })
        .collect();
    let metric_bytes: Vec<Vec<u8>> = result
        .metrics
        .iter()
        .map(|series| words_bytes(series.values.iter().copied()))
        .collect();
    let cell_trim: Vec<Value> = result
        .cell_trim
        .iter()
        .map(|trim| {
            json!({
                "achievedLatG": tagged_f64(trim.achieved_lat_g),
                "maxLatG": tagged_f64(trim.max_lat_g),
                "limitAxle": trim.limit_axle,
            })
        })
        .collect();
    let cell_trim_bytes: Vec<Vec<u8>> = result
        .cell_trim
        .iter()
        .map(|trim| words_bytes([trim.achieved_lat_g, trim.max_lat_g]))
        .collect();
    let object = value
        .as_object_mut()
        .ok_or_else(|| ApiError::new("E_INTERNAL", "sweep result is not an object"))?;
    object.insert("metrics".to_owned(), Value::Array(metrics));
    object.insert("metricBytes".to_owned(), json!(metric_bytes));
    object.insert("cellTrim".to_owned(), Value::Array(cell_trim));
    object.insert("cellTrimBytes".to_owned(), json!(cell_trim_bytes));
    Ok(value)
}

fn serialize_result(result: &SweepResult) -> ApiResult<String> {
    serde_json::to_string(&result_to_value(result)?)
        .map_err(|error| ApiError::new("E_INTERNAL", error.to_string()))
}

/// Executes the real sequential WASM or rayon native kernel. JSON is decoded
/// before the first cell and encoded only after the final cell.
pub fn run_sweep(handle: u32, request_json: &str) -> ApiResult<String> {
    let (request, identity) = validated_request(handle, request_json)?;
    let active = begin(handle, &request.run_id)?;
    let result = execute_full(&request, &active.token, &identity);
    drop(active);
    let result = result.map_err(sweep_error)?;
    registry::with_instance_mut(handle, |instance| {
        instance.store_sweep_result(request.clone(), result.clone())
    })?;
    serialize_result(&result)
}

fn empty_result(request: &SweepRequest, identity: &sweep::SweepIdentity) -> ApiResult<SweepResult> {
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    sweep::run_sequential_with_identity(request, &cancelled, identity).map_err(sweep_error)
}

/// Returns genuine grid/hash/pending-cell metadata without executing a cell or
/// registering runId in the active cancellation map.
pub fn sweep_template(handle: u32, request_json: &str) -> ApiResult<String> {
    let (request, identity) = validated_request(handle, request_json)?;
    serialize_result(&empty_result(&request, &identity)?)
}

fn execute_one(
    request: &SweepRequest,
    grid: &sweep::SweepGrid,
    mut result: SweepResult,
    cell_index: u32,
) -> ApiResult<String> {
    let index = cell_index as usize;
    if index >= grid.len() {
        return Err(ApiError::new(
            "E_SWEEP_INVALID",
            format!("cellIndex {index} is outside grid length {}", grid.len()),
        ));
    }
    let cell = sweep::execute_cell(request, grid, index);
    result.cell_status[index] = cell.status as u16;
    result.cell_trim[index] = cell.trim;
    for (series, value) in result.metrics.iter_mut().zip(&cell.metrics) {
        series.values[index] = *value;
    }
    result.completed_count = 1;
    result.status = SweepRunStatus::Completed;
    serialize_result(&result)
}

/// Executes exactly one independent t=0 cell for a WorkerPool task. The empty
/// result metadata comes from the real kernel with a pre-cancelled token; no
/// other cell enters Sim::step. The returned shape remains SweepResultV1.
pub fn run_sweep_cell(handle: u32, request_json: &str, cell_index: u32) -> ApiResult<String> {
    let (request, identity) = validated_request(handle, request_json)?;
    let grid = sweep::SweepGrid::new_with_identity(&request, &identity).map_err(sweep_error)?;
    let empty = empty_result(&request, &identity)?;
    execute_one(&request, &grid, empty, cell_index)
}

fn parse_request_only(request_json: &str) -> ApiResult<SweepRequest> {
    serde_json::from_str(request_json)
        .map_err(|error| ApiError::new("E_SWEEP_INVALID", error.to_string()))
}

fn standalone_empty(request: &SweepRequest) -> ApiResult<SweepResult> {
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    sweep::run_sequential(request, &cancelled).map_err(sweep_error)
}

pub fn sweep_template_standalone(handle: u32, request_json: &str) -> ApiResult<String> {
    registry::with_instance(handle, |_| Ok(()))?;
    let request = parse_request_only(request_json)?;
    serialize_result(&standalone_empty(&request)?)
}

pub fn run_sweep_cell_standalone(
    handle: u32,
    request_json: &str,
    cell_index: u32,
) -> ApiResult<String> {
    registry::with_instance(handle, |_| Ok(()))?;
    let request = parse_request_only(request_json)?;
    let grid = sweep::SweepGrid::new(&request).map_err(sweep_error)?;
    let empty = standalone_empty(&request)?;
    execute_one(&request, &grid, empty, cell_index)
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

fn detached_identity(
    request: &SweepRequest,
    physics_hash: &str,
    experiment_hash: &str,
) -> ApiResult<sweep::SweepIdentity> {
    Ok(sweep::SweepIdentity {
        physics_config_hash: parse_hash(physics_hash)?,
        experiment_config_hash: parse_hash(experiment_hash)?,
        step_hz: request.step_hz,
        seed: request.seed,
    })
}

pub fn sweep_template_detached(
    request_json: &str,
    physics_hash: &str,
    experiment_hash: &str,
) -> ApiResult<String> {
    let request = parse_request_only(request_json)?;
    let identity = detached_identity(&request, physics_hash, experiment_hash)?;
    serialize_result(&empty_result(&request, &identity)?)
}

pub fn run_sweep_cell_detached(
    request_json: &str,
    cell_index: u32,
    physics_hash: &str,
    experiment_hash: &str,
) -> ApiResult<String> {
    let request = parse_request_only(request_json)?;
    let identity = detached_identity(&request, physics_hash, experiment_hash)?;
    let grid = sweep::SweepGrid::new_with_identity(&request, &identity).map_err(sweep_error)?;
    let empty = empty_result(&request, &identity)?;
    execute_one(&request, &grid, empty, cell_index)
}

fn parse_tagged_number(value: &Value) -> ApiResult<f64> {
    if let Some(number) = value.as_f64() {
        return Ok(number);
    }
    if value.is_null() {
        return Ok(f64::NAN);
    }
    let tag = value
        .get("$f64")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::new("E_SWEEP_INVALID", "invalid sweep f64 value"))?;
    Ok(match tag {
        "-0" => -0.0,
        "NaN" => f64::NAN,
        "+Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        _ => return Err(ApiError::new("E_SWEEP_INVALID", "unknown $f64 tag")),
    })
}

fn decode_byte_words(value: &Value) -> ApiResult<Vec<f64>> {
    let bytes = value
        .as_array()
        .ok_or_else(|| ApiError::new("E_SWEEP_INVALID", "binary64 bytes must be an array"))?;
    if bytes.len() % 8 != 0 {
        return Err(ApiError::new(
            "E_SWEEP_INVALID",
            "binary64 byte length is not divisible by 8",
        ));
    }
    let mut words = Vec::with_capacity(bytes.len() / 8);
    for chunk in bytes.chunks(8) {
        let mut word = [0_u8; 8];
        for (index, value) in chunk.iter().enumerate() {
            let number = value
                .as_u64()
                .filter(|number| *number <= 255)
                .ok_or_else(|| ApiError::new("E_SWEEP_INVALID", "invalid binary64 byte"))?;
            word[index] = number as u8;
        }
        words.push(f64::from_le_bytes(word));
    }
    Ok(words)
}

fn parse_registered_result(result_json: &str) -> ApiResult<SweepResult> {
    let mut value: Value = serde_json::from_str(result_json)
        .map_err(|error| ApiError::new("E_SWEEP_INVALID", error.to_string()))?;
    let original_metrics = value["metrics"].clone();
    let original_trim = value["cellTrim"].clone();
    let metric_bytes = value["metricBytes"].clone();
    let trim_bytes = value["cellTrimBytes"].clone();
    if let Some(metrics) = value["metrics"].as_array_mut() {
        for series in metrics {
            if let Some(values) = series["values"].as_array_mut() {
                for number in values {
                    if !number.is_number() {
                        *number = json!(0.0);
                    }
                }
            }
        }
    }
    if let Some(trims) = value["cellTrim"].as_array_mut() {
        for trim in trims {
            for key in ["achievedLatG", "maxLatG"] {
                if !trim[key].is_number() {
                    trim[key] = json!(0.0);
                }
            }
        }
    }
    let mut result: SweepResult = serde_json::from_value(value)
        .map_err(|error| ApiError::new("E_SWEEP_INVALID", error.to_string()))?;
    for (index, series) in result.metrics.iter_mut().enumerate() {
        if !metric_bytes.is_null() {
            series.values = decode_byte_words(&metric_bytes[index])?;
        } else {
            series.values = original_metrics[index]["values"]
                .as_array()
                .ok_or_else(|| ApiError::new("E_SWEEP_INVALID", "metric values must be an array"))?
                .iter()
                .map(parse_tagged_number)
                .collect::<ApiResult<Vec<_>>>()?;
        }
    }
    for (index, trim) in result.cell_trim.iter_mut().enumerate() {
        if !trim_bytes.is_null() {
            let words = decode_byte_words(&trim_bytes[index])?;
            if words.len() != 2 {
                return Err(ApiError::new(
                    "E_SWEEP_INVALID",
                    "cellTrimBytes must contain two f64 values",
                ));
            }
            trim.achieved_lat_g = words[0];
            trim.max_lat_g = words[1];
        } else {
            trim.achieved_lat_g = parse_tagged_number(&original_trim[index]["achievedLatG"])?;
            trim.max_lat_g = parse_tagged_number(&original_trim[index]["maxLatG"])?;
        }
    }
    Ok(result)
}

pub fn register_sweep_result(
    handle: u32,
    request_json: &str,
    result_json: &str,
) -> ApiResult<bool> {
    let request = parse_request_only(request_json)?;
    let result = parse_registered_result(result_json)?;
    registry::with_instance_mut(handle, |instance| {
        instance.register_sweep_result(request, result)
    })?;
    Ok(true)
}

/// Cold-path allocator warm-up for hot-path cell execution. It computes and
/// serializes cell zero once without changing live Sim or retaining the result.
pub fn prepare_sweep_cell(handle: u32, request_json: &str) -> ApiResult<bool> {
    let _ = run_sweep_cell(handle, request_json, 0)?;
    Ok(true)
}

pub fn prepare_sweep_cell_detached(
    request_json: &str,
    physics_hash: &str,
    experiment_hash: &str,
) -> ApiResult<bool> {
    let _ = run_sweep_cell_detached(request_json, 0, physics_hash, experiment_hash)?;
    Ok(true)
}

/// Cancels new-cell dispatch for every active session using this runId.
/// Unknown or already-finished ids return false and allocate no tombstone.
pub fn cancel(run_id: &str) -> ApiResult<bool> {
    let entries = lock_entries()?;
    let mut found = false;
    for (key, token) in entries.iter() {
        if key.run_id == run_id {
            token.cancel();
            found = true;
        }
    }
    if found {
        return Ok(true);
    }
    drop(entries);
    // One pending id per live instance bounds pre-cancellation state. It is
    // consumed by begin and removed by dispose; unknown global ids are inert.
    let Some(handle) = registry::sole_live_handle() else {
        return Ok(false);
    };
    let token = CancellationToken::new();
    token.cancel();
    pending()
        .lock()
        .map_err(|_| ApiError::new("E_INTERNAL", "pending sweep registry is poisoned"))?
        .insert(handle, (run_id.to_owned(), token));
    Ok(true)
}

#[cfg(test)]
pub(crate) fn reset_for_test() {
    if let Ok(mut pending) = pending().lock() {
        pending.clear();
    }
    if let Ok(mut entries) = entries().lock() {
        entries.clear();
    }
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
            result["experimentConfigHash"],
            captured["ack"]["experimentConfigHash"]
        );
        assert_eq!(result["completedCount"], 256);
        assert_eq!(result["totalSteps"], 10);
        assert_eq!(result["metricBytes"][0].as_array().unwrap().len(), 256 * 8);
        assert_eq!(result["cellTrimBytes"][0].as_array().unwrap().len(), 16);
        assert!(entries().lock().unwrap().is_empty());
        assert!(pending().lock().unwrap().is_empty());

        let second = run_sweep(handle, &request(handle, "native-real")).unwrap();
        assert_eq!(first, second);
        assert!(entries().lock().unwrap().is_empty());

        assert!(cancel("single-session-precancel").unwrap());
        let cancelled: Value = serde_json::from_str(
            &run_sweep(handle, &request(handle, "single-session-precancel")).unwrap(),
        )
        .unwrap();
        assert_eq!(cancelled["status"], "cancelled");
        assert_eq!(cancelled["completedCount"], 0);
        assert!(entries().lock().unwrap().is_empty());
        assert!(pending().lock().unwrap().is_empty());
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
            assert!(entries().lock().unwrap().is_empty());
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
        assert!(entries().lock().unwrap().is_empty());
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
        assert_eq!(tagged_f64(f64::NAN), json!({"$f64":"NaN"}));
        assert_eq!(tagged_f64(f64::INFINITY), json!({"$f64":"+Infinity"}));
        assert_eq!(tagged_f64(f64::NEG_INFINITY), json!({"$f64":"-Infinity"}));
        assert_eq!(tagged_f64(-0.0), json!({"$f64":"-0"}));
        assert_eq!(tagged_f64(1.5), json!(1.5));
    }
}
