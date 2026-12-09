use std::collections::{HashMap, VecDeque};
use std::io::BufWriter;
use std::path::Path;
use std::sync::{Arc, Mutex};

use fs01_physics::json_lite;
use fs01_physics::sweep::{
    parse_sweep_request_lite, run_native_with_sink, write_parquet, CancellationToken, LimitAxle,
    NumericSetupPath, SweepCellEvent, SweepEventSink, SweepGrid, SweepMetric, SweepProgressEvent,
    SweepRequest, SweepResult, SweepRunStatus,
};
use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, State};

use crate::error::DesktopError;
use crate::file_io::{
    resolve_save_path, write_file_atomic_with, FileSaveResponse, SaveFormat,
};

pub const SWEEP_FRAME_CELL_BATCH: u8 = 0x01;
pub const SWEEP_FRAME_FINAL_RESULT: u8 = 0x02;
pub const SWEEP_FINAL_FRAME_VERSION: u16 = 2;

const MAX_ACTIVE_SWEEPS: usize = 1;
const MAX_RETAINED_RESULTS: usize = 4;
const CELL_BATCH_FLUSH_SIZE: usize = 16;

#[derive(Default)]
pub struct SweepHostState {
    active: Mutex<HashMap<String, CancellationToken>>,
    retained: Mutex<RetainedSweepStore>,
}

#[derive(Default)]
struct RetainedSweepStore {
    order: VecDeque<String>,
    results: HashMap<String, SweepResult>,
}

impl RetainedSweepStore {
    fn insert(&mut self, run_id: String, result: SweepResult) {
        if self.results.contains_key(&run_id) {
            self.order.retain(|id| id != &run_id);
        }
        self.order.push_back(run_id.clone());
        self.results.insert(run_id, result);
        while self.order.len() > MAX_RETAINED_RESULTS {
            if let Some(evicted) = self.order.pop_front() {
                self.results.remove(&evicted);
            }
        }
    }

    fn remove(&mut self, run_id: &str) -> bool {
        self.order.retain(|id| id != run_id);
        self.results.remove(run_id).is_some()
    }
}

impl SweepHostState {
    pub fn cancel(&self, run_id: &str) -> bool {
        let guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(token) = guard.get(run_id) {
            token.cancel();
            true
        } else {
            false
        }
    }

    pub fn cancel_all(&self) -> usize {
        let guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        let mut count = 0;
        for token in guard.values() {
            token.cancel();
            count += 1;
        }
        count
    }

    pub fn release(&self, run_id: &str) -> bool {
        let mut guard = self.retained.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(run_id)
    }

    pub fn get_retained(&self, run_id: &str) -> Option<SweepResult> {
        let guard = self.retained.lock().unwrap_or_else(|e| e.into_inner());
        guard.results.get(run_id).cloned()
    }

    pub fn get_completed_retained(&self, run_id: &str) -> Result<SweepResult, DesktopError> {
        let result = self.get_retained(run_id).ok_or_else(|| {
            DesktopError::sweep_invalid(format!(
                "no completed native sweep result found for runId `{run_id}`"
            ))
        })?;
        if result.status != SweepRunStatus::Completed {
            return Err(DesktopError::sweep_invalid(format!(
                "cannot export native sweep `{run_id}` with status `{:?}`; only completed results may be exported to Parquet",
                result.status
            )));
        }
        Ok(result)
    }

    pub fn store_retained(&self, run_id: String, result: SweepResult) {
        let mut guard = self.retained.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(run_id, result);
    }

    pub fn register_active(
        &self,
        run_id: &str,
        token: CancellationToken,
    ) -> Result<(), DesktopError> {
        let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if guard.contains_key(run_id) {
            return Err(DesktopError::busy(format!(
                "sweep run `{run_id}` is already running"
            )));
        }
        if guard.len() >= MAX_ACTIVE_SWEEPS {
            let existing = guard.keys().next().map(String::as_str).unwrap_or("unknown");
            return Err(DesktopError::busy(format!(
                "another native sweep run `{existing}` is already running; cancel it before starting `{run_id}`"
            )));
        }
        guard.insert(run_id.to_owned(), token);
        Ok(())
    }

    pub fn finish_active(&self, run_id: &str) {
        let mut guard = self.active.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(run_id);
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SweepStartAck {
    pub run_id: String,
    pub total_cells: usize,
    pub input_hash: String,
    pub sweep_request_hash: String,
    pub backend: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FinalResultAxisMeta {
    path: NumericSetupPath,
    start: f64,
    end: f64,
    count: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FinalResultMeta<'a> {
    run_id: &'a str,
    axes: [FinalResultAxisMeta; 2],
    metrics: Vec<SweepMetric>,
    input_hash: &'a str,
    sweep_request_hash: &'a str,
    seed: u64,
    error: &'a Option<fs01_physics::sweep::ProtocolError>,
}

fn pad_to_8(buf: &mut Vec<u8>) {
    let rem = buf.len() & 7;
    if rem != 0 {
        buf.resize(buf.len() + (8 - rem), 0);
    }
}

pub fn encode_cell_batch_frame(
    cells: &[SweepCellEvent],
    completed_count: usize,
    total_count: usize,
    metric_count: usize,
) -> Vec<u8> {
    let record_bytes = 8 + metric_count * 8;
    let mut out = Vec::with_capacity(16 + cells.len() * record_bytes);
    out.push(SWEEP_FRAME_CELL_BATCH);
    out.push(0);
    out.extend_from_slice(&(cells.len() as u16).to_le_bytes());
    out.extend_from_slice(&(completed_count as u32).to_le_bytes());
    out.extend_from_slice(&(total_count as u32).to_le_bytes());
    out.extend_from_slice(&(metric_count as u32).to_le_bytes());

    for cell in cells {
        out.extend_from_slice(&(cell.cell_index as u32).to_le_bytes());
        out.extend_from_slice(&cell.status.to_le_bytes());
        out.extend_from_slice(&0_u16.to_le_bytes());
        for i in 0..metric_count {
            let v = cell.metrics.get(i).copied().unwrap_or(f64::NAN);
            out.extend_from_slice(&v.to_bits().to_le_bytes());
        }
    }
    out
}

pub fn encode_final_result_frame(result: &SweepResult) -> Result<Vec<u8>, DesktopError> {
    let nx = result.axes[0].count;
    let ny = result.axes[1].count;
    let total = nx * ny;
    let metric_count = result.metrics.len();

    let meta = FinalResultMeta {
        run_id: &result.run_id,
        axes: [
            FinalResultAxisMeta {
                path: result.axes[0].path,
                start: result.axes[0].start,
                end: result.axes[0].end,
                count: nx,
            },
            FinalResultAxisMeta {
                path: result.axes[1].path,
                start: result.axes[1].start,
                end: result.axes[1].end,
                count: ny,
            },
        ],
        metrics: result.metrics.iter().map(|m| m.metric).collect(),
        input_hash: &result.input_hash,
        sweep_request_hash: &result.sweep_request_hash,
        seed: result.seed,
        error: &result.error,
    };
    let meta_json = serde_json::to_vec(&meta)
        .map_err(|e| DesktopError::internal(format!("serialize sweep meta failed: {e}")))?;

    let status_byte: u8 = match result.status {
        SweepRunStatus::Completed => 0,
        SweepRunStatus::Cancelled => 1,
        SweepRunStatus::Failed => 2,
    };

    let estimated = 32
        + meta_json.len()
        + 8
        + (nx + ny) * 8
        + total * 2
        + 8
        + total * 16
        + total
        + 8
        + metric_count * total * 8;
    let mut out = Vec::with_capacity(estimated);

    out.push(SWEEP_FRAME_FINAL_RESULT);
    out.push(status_byte);
    out.extend_from_slice(&SWEEP_FINAL_FRAME_VERSION.to_le_bytes());
    out.extend_from_slice(&(nx as u32).to_le_bytes());
    out.extend_from_slice(&(ny as u32).to_le_bytes());
    out.extend_from_slice(&(metric_count as u32).to_le_bytes());
    out.extend_from_slice(&(result.completed_count as u32).to_le_bytes());
    out.extend_from_slice(&result.step_hz.to_le_bytes());
    out.extend_from_slice(&(meta_json.len() as u32).to_le_bytes());
    out.extend_from_slice(&0_u32.to_le_bytes());

    out.extend_from_slice(&meta_json);
    pad_to_8(&mut out);

    for &v in &result.axes[0].values {
        out.extend_from_slice(&v.to_bits().to_le_bytes());
    }
    for &v in &result.axes[1].values {
        out.extend_from_slice(&v.to_bits().to_le_bytes());
    }
    for &st in &result.cell_status {
        out.extend_from_slice(&st.to_le_bytes());
    }
    pad_to_8(&mut out);

    for trim in &result.cell_trim {
        out.extend_from_slice(&trim.achieved_lat_g.to_bits().to_le_bytes());
    }
    for trim in &result.cell_trim {
        out.extend_from_slice(&trim.max_lat_g.to_bits().to_le_bytes());
    }
    for trim in &result.cell_trim {
        let code: u8 = match trim.limit_axle {
            None => 0,
            Some(LimitAxle::Front) => 1,
            Some(LimitAxle::Rear) => 2,
        };
        out.push(code);
    }
    pad_to_8(&mut out);

    for series in &result.metrics {
        for &v in &series.values {
            out.extend_from_slice(&v.to_bits().to_le_bytes());
        }
    }

    Ok(out)
}

struct BatchingBinarySink {
    channel: Channel<InvokeResponseBody>,
    total_count: usize,
    metric_count: usize,
    pending: Mutex<BatchBuffer>,
}

struct BatchBuffer {
    cells: Vec<SweepCellEvent>,
    completed_count: usize,
}

impl BatchingBinarySink {
    fn new(
        channel: Channel<InvokeResponseBody>,
        total_count: usize,
        metric_count: usize,
    ) -> Self {
        Self {
            channel,
            total_count,
            metric_count,
            pending: Mutex::new(BatchBuffer {
                cells: Vec::with_capacity(CELL_BATCH_FLUSH_SIZE),
                completed_count: 0,
            }),
        }
    }

    fn flush(&self) {
        let batch = {
            let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            if guard.cells.is_empty() {
                return;
            }
            let cells = core::mem::take(&mut guard.cells);
            (cells, guard.completed_count)
        };
        let frame = encode_cell_batch_frame(&batch.0, batch.1, self.total_count, self.metric_count);
        let _ = self.channel.send(InvokeResponseBody::Raw(frame));
    }
}

impl SweepEventSink for BatchingBinarySink {
    fn on_progress(&self, event: SweepProgressEvent) {
        let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        if event.completed_count > guard.completed_count {
            guard.completed_count = event.completed_count;
        }
    }

    fn on_cell(&self, event: SweepCellEvent) {
        let to_send = {
            let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            guard.cells.push(event);
            guard.completed_count = guard.completed_count.max(guard.cells.len());
            if guard.cells.len() >= CELL_BATCH_FLUSH_SIZE {
                let cells = core::mem::take(&mut guard.cells);
                Some((cells, guard.completed_count))
            } else {
                None
            }
        };
        if let Some((cells, completed)) = to_send {
            let frame =
                encode_cell_batch_frame(&cells, completed, self.total_count, self.metric_count);
            let _ = self.channel.send(InvokeResponseBody::Raw(frame));
        }
    }
}

pub fn parse_sweep_request_value(
    raw: &serde_json::Value,
) -> Result<SweepRequest, DesktopError> {
    let jval = json_lite::from_serde_value(raw);
    parse_sweep_request_lite(&jval).map_err(DesktopError::from)
}

#[tauri::command]
pub fn fs01_sweep_start(
    request: serde_json::Value,
    on_event: Channel<InvokeResponseBody>,
    state: State<'_, Arc<SweepHostState>>,
) -> Result<SweepStartAck, DesktopError> {
    let request = parse_sweep_request_value(&request)?;
    let grid = SweepGrid::new(&request)?;
    let total_cells = grid.len();
    let metric_count = request.metrics.len();
    let run_id = request.run_id.clone();

    let ack = SweepStartAck {
        run_id: run_id.clone(),
        total_cells,
        input_hash: grid.input_hash.clone(),
        sweep_request_hash: grid.sweep_request_hash.clone(),
        backend: "tauri-hybrid-rayon",
    };

    let cancel_token = CancellationToken::new();
    state.register_active(&run_id, cancel_token.clone())?;

    let state_clone = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let sink = BatchingBinarySink::new(on_event.clone(), total_cells, metric_count);
        let run_res = run_native_with_sink(&request, &cancel_token, &sink);
        sink.flush();
        state_clone.finish_active(&run_id);

        match run_res {
            Ok(result) => {
                let final_frame = encode_final_result_frame(&result);
                state_clone.store_retained(run_id, result);
                if let Ok(bytes) = final_frame {
                    let _ = on_event.send(InvokeResponseBody::Raw(bytes));
                }
            }
            Err(err) => {
                let empty = SweepResult {
                    run_id: run_id.clone(),
                    status: SweepRunStatus::Failed,
                    axes: grid.axes,
                    metrics: request
                        .metrics
                        .iter()
                        .map(|&metric| fs01_physics::sweep::SweepMetricSeries {
                            metric,
                            values: vec![f64::NAN; total_cells],
                        })
                        .collect(),
                    cell_status: vec![4; total_cells],
                    cell_trim: vec![fs01_physics::sweep::SweepTrimCell::pending(); total_cells],
                    input_hash: grid.input_hash,
                    sweep_request_hash: grid.sweep_request_hash,
                    step_hz: request.step_hz,
                    seed: request.seed,
                    completed_count: 0,
                    error: Some(err),
                };
                if let Ok(bytes) = encode_final_result_frame(&empty) {
                    let _ = on_event.send(InvokeResponseBody::Raw(bytes));
                }
            }
        }
    });

    Ok(ack)
}

#[tauri::command]
pub fn fs01_sweep_cancel(run_id: String, state: State<'_, Arc<SweepHostState>>) -> bool {
    state.cancel(&run_id)
}

#[tauri::command]
pub fn fs01_sweep_release(run_id: String, state: State<'_, Arc<SweepHostState>>) -> bool {
    state.release(&run_id)
}

pub fn write_sweep_result_to_parquet_path(
    result: &SweepResult,
    path: &Path,
) -> Result<usize, DesktopError> {
    if result.status != SweepRunStatus::Completed {
        return Err(DesktopError::sweep_invalid(format!(
            "cannot export sweep `{}` with status `{:?}`; only completed results may be exported to Parquet",
            result.run_id, result.status
        )));
    }
    write_file_atomic_with(path, |file| {
        let writer = BufWriter::new(file);
        write_parquet(writer, result)?;
        Ok(())
    })
}

#[tauri::command]
pub async fn fs01_sweep_export_parquet(
    app: AppHandle,
    run_id: String,
    suggested_name: Option<String>,
    direct_path: Option<String>,
    state: State<'_, Arc<SweepHostState>>,
) -> Result<FileSaveResponse, DesktopError> {
    let result = state.get_completed_retained(&run_id)?;

    let default_name = suggested_name.unwrap_or_else(|| format!("fs01-sweep-{run_id}.parquet"));
    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<FileSaveResponse, DesktopError> {
        let Some(path) =
            resolve_save_path(&app_clone, SaveFormat::Parquet, &default_name, direct_path)?
        else {
            return Ok(FileSaveResponse {
                saved: false,
                path: None,
                byte_length: 0,
            });
        };
        let byte_length = write_sweep_result_to_parquet_path(&result, &path)?;
        Ok(FileSaveResponse {
            saved: true,
            path: Some(path.to_string_lossy().into_owned()),
            byte_length,
        })
    })
    .await
    .map_err(|e| DesktopError::internal(format!("parquet writer task join failed: {e}")))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;
    use std::io::Write;
    use fs01_physics::config::PhysicsInputV1;
    use fs01_physics::sweep::{run_native, SweepAxis};
    use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;

    fn sample_request() -> SweepRequest {
        let mut base = PhysicsInputV1::f1_2026_default();
        base.boundary.speed_kph = 0.0;
        base.excitation = None;
        SweepRequest {
            run_id: String::from("test-native-sweep-1"),
            base,
            axes: [
                SweepAxis {
                    path: NumericSetupPath::TorsionRateF,
                    start: 1200.0,
                    end: 1800.0,
                    count: 16,
                },
                SweepAxis {
                    path: NumericSetupPath::TorsionRateR,
                    start: 1400.0,
                    end: 2000.0,
                    count: 16,
                },
            ],
            metrics: vec![
                SweepMetric::CplvN,
                SweepMetric::MinRideHeightMm,
                SweepMetric::BottomMs,
                SweepMetric::SettlingTimeS,
            ],
            step_hz: 500,
            seed: 0,
        }
    }

    #[test]
    fn native_rayon_sweep_binary_encoding_and_parquet_roundtrip() {
        let req = sample_request();
        let token = CancellationToken::new();
        let res = run_native(&req, &token).expect("native rayon sweep should succeed");
        assert_eq!(res.status, SweepRunStatus::Completed);
        assert_eq!(res.completed_count, 256);

        let frame = encode_final_result_frame(&res).expect("binary encode should succeed");
        assert_eq!(frame[0], SWEEP_FRAME_FINAL_RESULT);
        assert_eq!(frame[1], 0);
        assert_eq!(
            u16::from_le_bytes(frame[2..4].try_into().unwrap()),
            SWEEP_FINAL_FRAME_VERSION
        );
        let nx = u32::from_le_bytes(frame[4..8].try_into().unwrap());
        let ny = u32::from_le_bytes(frame[8..12].try_into().unwrap());
        let metric_count = u32::from_le_bytes(frame[12..16].try_into().unwrap());
        let completed_count = u32::from_le_bytes(frame[16..20].try_into().unwrap());
        let step_hz = u32::from_le_bytes(frame[20..24].try_into().unwrap());
        let meta_len = u32::from_le_bytes(frame[24..28].try_into().unwrap()) as usize;
        assert_eq!((nx, ny, metric_count, completed_count, step_hz), (16, 16, 4, 256, 500));
        let meta: serde_json::Value =
            serde_json::from_slice(&frame[32..32 + meta_len]).expect("final meta json");
        assert_eq!(meta["runId"], req.run_id);
        assert_eq!(meta["inputHash"], res.input_hash);
        assert_eq!(meta["sweepRequestHash"], res.sweep_request_hash);

        let cell_batch = encode_cell_batch_frame(
            &[SweepCellEvent {
                run_id: req.run_id.clone(),
                cell_index: 2,
                metrics: vec![12.5, 25.0, f64::NAN, 0.0],
                status: 0,
            }],
            1,
            4,
            4,
        );
        assert_eq!(cell_batch[0], SWEEP_FRAME_CELL_BATCH);
        assert_eq!(cell_batch.len(), 16 + 8 + 4 * 8);
        let decoded_nan = f64::from_bits(u64::from_le_bytes(
            cell_batch[16 + 8 + 16..16 + 8 + 24].try_into().unwrap(),
        ));
        assert!(decoded_nan.is_nan());

        let dir = tempfile::tempdir().expect("tempdir");
        let parquet_path = dir.path().join("sweep.parquet");
        let written = write_sweep_result_to_parquet_path(&res, &parquet_path)
            .expect("write_parquet should succeed");
        assert!(written > 100);

        let file = File::open(&parquet_path).expect("open parquet");
        let builder = ParquetRecordBatchReaderBuilder::try_new(file).expect("valid parquet");
        let schema = builder.schema().clone();
        let names: Vec<&str> = schema.fields().iter().map(|f| f.name().as_str()).collect();
        assert_eq!(
            names,
            vec![
                "run_id",
                "cell_index",
                "ix",
                "iy",
                "x_value",
                "y_value",
                "status",
                "achieved_lat_g",
                "max_lat_g",
                "limit_axle",
                "cplvN",
                "minRideHeightMm",
                "bottomMs",
                "settlingTimeS",
            ]
        );
        let mut reader = builder.build().expect("reader");
        let batch = reader.next().expect("batch").expect("ok");
        assert_eq!(batch.num_rows(), 256);
    }

    #[test]
    fn register_active_limits_concurrency_to_one_and_cancel_all_cancels_active() {
        let state = SweepHostState::default();
        let token1 = CancellationToken::new();
        let token2 = CancellationToken::new();

        assert!(state.register_active("run-1", token1.clone()).is_ok());

        let dup_err = state
            .register_active("run-1", CancellationToken::new())
            .expect_err("duplicate run_id must be rejected");
        assert_eq!(dup_err.code, "E_BUSY");

        let concurrent_err = state
            .register_active("run-2", token2.clone())
            .expect_err("second concurrent sweep must be rejected");
        assert_eq!(concurrent_err.code, "E_BUSY");

        assert!(!token1.is_cancelled());
        assert_eq!(state.cancel_all(), 1);
        assert!(token1.is_cancelled());

        state.finish_active("run-1");
        assert!(state.register_active("run-2", token2).is_ok());
        assert_eq!(state.cancel_all(), 1);
    }

    #[test]
    fn parquet_export_rejects_cancelled_and_failed_results() {
        let req = sample_request();
        let token = CancellationToken::new();
        let completed = run_native(&req, &token).expect("completed sweep");

        let mut cancelled = completed.clone();
        cancelled.run_id = String::from("run-cancelled");
        cancelled.status = SweepRunStatus::Cancelled;

        let mut failed = completed.clone();
        failed.run_id = String::from("run-failed");
        failed.status = SweepRunStatus::Failed;

        let state = SweepHostState::default();
        state.store_retained(completed.run_id.clone(), completed);
        state.store_retained(cancelled.run_id.clone(), cancelled.clone());
        state.store_retained(failed.run_id.clone(), failed.clone());

        assert!(state.get_completed_retained(&req.run_id).is_ok());
        assert_eq!(
            state
                .get_completed_retained("run-cancelled")
                .unwrap_err()
                .code,
            "E_SWEEP_INVALID"
        );
        assert_eq!(
            state.get_completed_retained("run-failed").unwrap_err().code,
            "E_SWEEP_INVALID"
        );

        let dir = tempfile::tempdir().expect("tempdir");
        let bad_path = dir.path().join("cancelled.parquet");
        assert_eq!(
            write_sweep_result_to_parquet_path(&cancelled, &bad_path)
                .unwrap_err()
                .code,
            "E_SWEEP_INVALID"
        );
        assert!(!bad_path.exists());
        assert_eq!(
            write_sweep_result_to_parquet_path(&failed, &bad_path)
                .unwrap_err()
                .code,
            "E_SWEEP_INVALID"
        );
    }

    #[test]
    fn io05_parquet_atomic_overwrite_preserves_existing_file_on_failure_and_replaces_on_success() {
        let req = sample_request();
        let token = CancellationToken::new();
        let res1 = run_native(&req, &token).expect("completed sweep 1");

        let dir = tempfile::tempdir().expect("tempdir");
        let parquet_path = dir.path().join("sweep.parquet");
        let len1 = write_sweep_result_to_parquet_path(&res1, &parquet_path)
            .expect("initial atomic parquet write");
        assert!(len1 > 100);
        let original_bytes = std::fs::read(&parquet_path).expect("read original parquet");
        assert_eq!(original_bytes.len(), len1);

        let err = write_file_atomic_with(parquet_path.as_path(), |file| {
            file.write_all(b"PAR1-corrupt-partial")
                .map_err(|e| DesktopError::io(e.to_string()))?;
            Err(DesktopError::io("simulated parquet encoder failure"))
        })
        .expect_err("mid-write failure must error");
        assert_eq!(err.code, "E_IO");
        assert_eq!(
            std::fs::read(&parquet_path).expect("read after failure"),
            original_bytes
        );
        let file = File::open(&parquet_path).expect("reopen original parquet");
        let mut reader = ParquetRecordBatchReaderBuilder::try_new(file)
            .expect("original parquet remains valid")
            .build()
            .expect("reader");
        let batch = reader.next().expect("batch").expect("ok");
        assert_eq!(batch.num_rows(), 256);

        let mut res2 = res1.clone();
        res2.run_id = String::from("tauri-native-test-v2");
        let len2 = write_sweep_result_to_parquet_path(&res2, &parquet_path)
            .expect("atomic parquet overwrite");
        assert_eq!(std::fs::metadata(&parquet_path).unwrap().len() as usize, len2);
        let file2 = File::open(&parquet_path).expect("open overwritten parquet");
        let mut reader2 = ParquetRecordBatchReaderBuilder::try_new(file2)
            .expect("overwritten parquet valid")
            .build()
            .expect("reader2");
        let batch2 = reader2.next().expect("batch2").expect("ok");
        assert_eq!(batch2.num_rows(), 256);
    }

    #[test]
    fn sweep_start_enforces_l1_wire_validation_on_raw_json_value() {
        let valid_req = sample_request();
        let valid_val = serde_json::to_value(&valid_req).expect("serialize sample request");
        let parsed = parse_sweep_request_value(&valid_val).expect("valid request passes L1 wire");
        assert_eq!(parsed.run_id, valid_req.run_id);

        let mut unknown_top = valid_val.clone();
        unknown_top["extraField"] = serde_json::json!(123);
        assert_eq!(
            parse_sweep_request_value(&unknown_top).unwrap_err().code,
            "E_SWEEP_INVALID"
        );

        let mut proto_polluted = valid_val.clone();
        proto_polluted["base"]["setup"]["__proto__"] = serde_json::json!({"polluted": true});
        assert_eq!(
            parse_sweep_request_value(&proto_polluted).unwrap_err().code,
            "E_SWEEP_INVALID"
        );

        let mut bad_curve = valid_val;
        bad_curve["base"]["excitation"] = serde_json::json!({
            "domain": "time_t",
            "span": 1.0,
            "road": {
                "dispatchMode": "all",
                "corners": [
                    {
                        "keyframes": [{"x": 0.5, "y": 0.0}, {"x": 0.2, "y": 0.0}],
                        "segments": [{"kind": "linear"}],
                        "clampOutside": false
                    },
                    null,
                    null,
                    null
                ]
            },
            "grip": null,
            "aero": null,
            "driver": null
        });
        assert_eq!(
            parse_sweep_request_value(&bad_curve).unwrap_err().code,
            "E_SWEEP_INVALID"
        );
    }
}
