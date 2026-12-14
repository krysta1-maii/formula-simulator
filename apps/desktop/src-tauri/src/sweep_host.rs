use std::collections::{HashMap, VecDeque};
use std::io::BufWriter;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use fs01_physics::sweep::{
    build_empty_sweep_result, encode_final_result_frame, parse_sweep_request_json,
    run_native_with_sink, write_parquet, BatchingBinarySink, CancellationToken, SweepGrid,
    SweepRequest, SweepResult, SweepRunStatus,
};
use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, State};

use crate::episode_host::{HostTaskRegistry, RegisterTaskRawOutcome};
use crate::error::DesktopError;
use crate::file_io::{
    resolve_save_path, write_file_atomic_with, FileSaveResponse, SaveFormat,
};

const MAX_ACTIVE_SWEEPS: usize = 1;
const MAX_PRE_CANCELLED_SWEEPS: usize = 64;
const MAX_RETAINED_RESULTS: usize = 4;

pub struct SweepHostState {
    registry: HostTaskRegistry<String, SweepSessionState>,
}

impl Default for SweepHostState {
    fn default() -> Self {
        Self {
            registry: HostTaskRegistry::new(MAX_PRE_CANCELLED_SWEEPS, Some(MAX_ACTIVE_SWEEPS)),
        }
    }
}

pub enum SweepBeginOutcome<'a> {
    Acquired(SweepTaskGuard<'a>),
    PreCancelled,
}

pub struct SweepTaskGuard<'a> {
    state: &'a SweepHostState,
    run_id: String,
    generation: u64,
    token: Arc<AtomicBool>,
    cancel_token: CancellationToken,
}

impl SweepTaskGuard<'_> {
    pub fn cancel_token(&self) -> &CancellationToken {
        &self.cancel_token
    }

    pub fn is_cancelled(&self) -> bool {
        self.token.load(Ordering::Acquire) || self.cancel_token.is_cancelled()
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }
}

impl Drop for SweepTaskGuard<'_> {
    fn drop(&mut self) {
        self.state
            .finish_sweep_entry(self.generation, &self.run_id, &self.token);
    }
}

pub enum OwnedSweepBeginOutcome {
    Acquired(OwnedSweepTaskGuard),
    PreCancelled,
}

pub struct OwnedSweepTaskGuard {
    state: Arc<SweepHostState>,
    run_id: String,
    generation: u64,
    token: Arc<AtomicBool>,
    cancel_token: CancellationToken,
}

impl OwnedSweepTaskGuard {
    pub fn cancel_token(&self) -> &CancellationToken {
        &self.cancel_token
    }

    pub fn is_cancelled(&self) -> bool {
        self.token.load(Ordering::Acquire) || self.cancel_token.is_cancelled()
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }
}

impl Drop for OwnedSweepTaskGuard {
    fn drop(&mut self) {
        self.state
            .finish_sweep_entry(self.generation, &self.run_id, &self.token);
    }
}

#[derive(Default)]
struct SweepSessionState {
    active_tokens: HashMap<String, CancellationToken>,
    retained: RetainedSweepStore,
}

impl SweepSessionState {
    fn insert_active_token(&mut self, run_id: String) -> CancellationToken {
        let token = CancellationToken::new();
        self.active_tokens.insert(run_id, token.clone());
        token
    }
}

impl Drop for SweepSessionState {
    fn drop(&mut self) {
        for token in self.active_tokens.values() {
            token.cancel();
        }
    }
}

#[derive(Default)]
struct RetainedSweepStore {
    order: VecDeque<String>,
    results: HashMap<String, SweepResult>,
}

impl RetainedSweepStore {
    fn insert(&mut self, run_id: String, result: SweepResult) -> bool {
        if result.status != SweepRunStatus::Completed {
            return false;
        }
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
        true
    }

    fn remove(&mut self, run_id: &str) -> bool {
        self.order.retain(|id| id != run_id);
        self.results.remove(run_id).is_some()
    }
}

impl SweepHostState {
    fn finish_sweep_entry(&self, generation: u64, run_id: &str, token: &Arc<AtomicBool>) {
        self.registry.finish_task_with_state_for_generation(
            generation,
            &run_id.to_owned(),
            token,
            |state| {
                state.active_tokens.remove(run_id);
            },
        );
    }

    fn acquire_sweep_entry(
        &self,
        run_id: &str,
        session_token: Option<&str>,
    ) -> Result<Option<(u64, Arc<AtomicBool>, CancellationToken)>, DesktopError> {
        match self.registry.acquire_task_with_state(
            run_id.to_owned(),
            session_token,
            |state, _| Some(state.insert_active_token(run_id.to_owned())),
        ) {
            RegisterTaskRawOutcome::Acquired {
                generation,
                token,
                value: cancel_token,
            } => Ok(Some((generation, token, cancel_token))),
            RegisterTaskRawOutcome::Cancelled => Ok(None),
            RegisterTaskRawOutcome::CapacityExceeded => Err(DesktopError::busy(format!(
                "another native sweep run is already active; cancel it before starting `{run_id}`"
            ))),
        }
    }

    pub fn begin_sweep(&self, run_id: &str) -> Result<SweepBeginOutcome<'_>, DesktopError> {
        self.begin_sweep_for_session(run_id, None)
    }

    pub fn begin_sweep_for_session(
        &self,
        run_id: &str,
        session_token: Option<&str>,
    ) -> Result<SweepBeginOutcome<'_>, DesktopError> {
        match self.acquire_sweep_entry(run_id, session_token)? {
            Some((generation, token, cancel_token)) => Ok(SweepBeginOutcome::Acquired(
                SweepTaskGuard {
                    state: self,
                    run_id: run_id.to_owned(),
                    generation,
                    token,
                    cancel_token,
                },
            )),
            None => Ok(SweepBeginOutcome::PreCancelled),
        }
    }

    pub fn begin_sweep_owned(
        self: &Arc<Self>,
        run_id: &str,
        session_token: Option<&str>,
    ) -> Result<OwnedSweepBeginOutcome, DesktopError> {
        match self.acquire_sweep_entry(run_id, session_token)? {
            Some((generation, token, cancel_token)) => Ok(OwnedSweepBeginOutcome::Acquired(
                OwnedSweepTaskGuard {
                    state: Arc::clone(self),
                    run_id: run_id.to_owned(),
                    generation,
                    token,
                    cancel_token,
                },
            )),
            None => Ok(OwnedSweepBeginOutcome::PreCancelled),
        }
    }

    pub fn cancel(&self, run_id: &str) -> bool {
        self.cancel_for_session(run_id, None)
    }

    pub fn cancel_for_session(&self, run_id: &str, session_token: Option<&str>) -> bool {
        self.registry
            .cancel_task_with_state(run_id.to_owned(), session_token, |state, key| {
                if let Some(token) = state.active_tokens.get(key) {
                    token.cancel();
                }
            })
    }

    pub fn cancel_all(&self) -> usize {
        self.registry.cancel_all_with_state(|state| {
            for token in state.active_tokens.values() {
                token.cancel();
            }
        })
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

    pub fn active_count(&self) -> usize {
        self.registry.active_count()
    }

    pub fn generation(&self) -> u64 {
        self.registry.generation()
    }

    pub fn release(&self, run_id: &str) -> bool {
        self.registry
            .with_state_mut(|state| state.retained.remove(run_id))
    }

    pub fn get_retained(&self, run_id: &str) -> Option<SweepResult> {
        self.registry
            .with_state(|state| state.retained.results.get(run_id).cloned())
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

    #[cfg(test)]
    pub fn store_retained(&self, run_id: String, result: SweepResult) {
        self.registry
            .with_state_mut(|state| state.retained.insert(run_id, result));
    }

    pub fn store_retained_for_generation(
        &self,
        expected_generation: u64,
        run_id: String,
        result: SweepResult,
    ) -> bool {
        self.registry
            .with_state_mut_for_generation(expected_generation, |state| {
                state.retained.insert(run_id, result)
            })
            .unwrap_or(false)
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

pub fn parse_sweep_request_str(raw_json: &str) -> Result<SweepRequest, DesktopError> {
    parse_sweep_request_json(raw_json).map_err(DesktopError::from)
}

#[cfg(feature = "desktop-smoke")]
fn log_sweep_acquire_err(run_id: &str, err: &DesktopError) {
    crate::smoke_log(&format!(
        "sweep_start acquire err run_id={run_id} code={} msg={}",
        err.code, err.message
    ));
}

#[cfg(not(feature = "desktop-smoke"))]
#[inline]
fn log_sweep_acquire_err(_run_id: &str, _err: &DesktopError) {}

#[cfg(feature = "desktop-smoke")]
fn log_sweep_final_send(
    run_id: &str,
    status: &str,
    byte_len: usize,
    send_res: &tauri::Result<()>,
) {
    match send_res {
        Ok(()) => crate::smoke_log(&format!(
            "sweep_start final send ok run_id={run_id} status={status} bytes={byte_len}"
        )),
        Err(err) => crate::smoke_log(&format!(
            "sweep_start final send err run_id={run_id} status={status} err={err}"
        )),
    }
}

#[cfg(not(feature = "desktop-smoke"))]
#[inline]
fn log_sweep_final_send(
    _run_id: &str,
    _status: &str,
    _byte_len: usize,
    _send_res: &tauri::Result<()>,
) {
}

#[cfg(feature = "desktop-smoke")]
fn log_parquet_export_err(run_id: &str, err: &DesktopError) {
    crate::smoke_log(&format!(
        "sweep_export_parquet err run_id={run_id} code={} msg={}",
        err.code, err.message
    ));
}

#[cfg(not(feature = "desktop-smoke"))]
#[inline]
fn log_parquet_export_err(_run_id: &str, _err: &DesktopError) {}

#[cfg(feature = "desktop-smoke")]
fn log_parquet_export_outcome(run_id: &str, outcome: &Result<FileSaveResponse, DesktopError>) {
    match outcome {
        Ok(response) => crate::smoke_log(&format!(
            "sweep_export_parquet done run_id={run_id} saved={} bytes={}",
            response.saved, response.byte_length
        )),
        Err(err) => log_parquet_export_err(run_id, err),
    }
}

#[cfg(not(feature = "desktop-smoke"))]
#[inline]
fn log_parquet_export_outcome(_run_id: &str, _outcome: &Result<FileSaveResponse, DesktopError>) {}

#[tauri::command]
pub async fn fs01_sweep_start(
    request_json: String,
    on_event: Channel<InvokeResponseBody>,
    session_token: Option<String>,
    state: State<'_, Arc<SweepHostState>>,
) -> Result<SweepStartAck, DesktopError> {
    #[cfg(feature = "desktop-smoke")]
    crate::smoke_log(&format!(
        "sweep_start entry json_bytes={}",
        request_json.len()
    ));
    let request = parse_sweep_request_str(&request_json)?;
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

    let state_clone = Arc::clone(state.inner());
    let task_guard = match state_clone
        .begin_sweep_owned(&run_id, session_token.as_deref())
        .inspect_err(|err| log_sweep_acquire_err(&run_id, err))?
    {
        OwnedSweepBeginOutcome::Acquired(guard) => {
            #[cfg(feature = "desktop-smoke")]
            crate::smoke_log(&format!(
                "sweep_start session acquired run_id={run_id} total_cells={total_cells} generation={}",
                guard.generation()
            ));
            guard
        }
        OwnedSweepBeginOutcome::PreCancelled => {
            #[cfg(feature = "desktop-smoke")]
            crate::smoke_log(&format!("sweep_start pre_cancelled run_id={run_id}"));
            tauri::async_runtime::spawn_blocking(move || {
                let cancelled = build_empty_sweep_result(
                    run_id,
                    &request,
                    grid,
                    SweepRunStatus::Cancelled,
                    None,
                );
                if let Ok(bytes) = encode_final_result_frame(&cancelled) {
                    let final_byte_len = bytes.len();
                    let send_res = on_event.send(InvokeResponseBody::Raw(bytes));
                    log_sweep_final_send(
                        &cancelled.run_id,
                        SweepRunStatus::Cancelled.as_str(),
                        final_byte_len,
                        &send_res,
                    );
                }
            });
            return Ok(ack);
        }
    };

    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(feature = "desktop-smoke")]
        crate::smoke_log(&format!(
            "sweep_start worker start run_id={run_id} total_cells={total_cells}"
        ));
        let cancel_token = task_guard.cancel_token().clone();
        let sink_channel = on_event.clone();
        let sink_cancel_token = cancel_token.clone();
        #[cfg(feature = "desktop-smoke")]
        let sink_run_id = run_id.clone();
        let sink = BatchingBinarySink::new(
            move |frame| {
                if sink_cancel_token.is_cancelled() {
                    return;
                }
                if let Err(err) = sink_channel.send(InvokeResponseBody::Raw(frame)) {
                    #[cfg(feature = "desktop-smoke")]
                    crate::smoke_log(&format!(
                        "sweep_start cell_batch send err run_id={sink_run_id} err={err}"
                    ));
                    #[cfg(not(feature = "desktop-smoke"))]
                    let _ = err;
                    sink_cancel_token.cancel();
                }
            },
            total_cells,
            metric_count,
        );
        let run_res = run_native_with_sink(&request, &cancel_token, &sink);
        let flush_res = sink.flush();

        let (final_status, final_bytes) = match (run_res, flush_res) {
            (Ok(result), Ok(())) => {
                let status = result.status.as_str();
                let final_frame = encode_final_result_frame(&result).ok();
                if result.status == SweepRunStatus::Completed {
                    state_clone.store_retained_for_generation(
                        task_guard.generation(),
                        run_id,
                        result,
                    );
                }
                (status, final_frame)
            }
            (Ok(_), Err(err)) | (Err(err), _) => {
                let empty = build_empty_sweep_result(
                    run_id,
                    &request,
                    grid,
                    SweepRunStatus::Failed,
                    Some(err),
                );
                (
                    SweepRunStatus::Failed.as_str(),
                    encode_final_result_frame(&empty).ok(),
                )
            }
        };
        drop(task_guard);
        if let Some(bytes) = final_bytes {
            let final_byte_len = bytes.len();
            let send_res = on_event.send(InvokeResponseBody::Raw(bytes));
            if send_res.is_err() {
                cancel_token.cancel();
            }
            log_sweep_final_send(&request.run_id, final_status, final_byte_len, &send_res);
        } else {
            cancel_token.cancel();
            #[cfg(feature = "desktop-smoke")]
            crate::smoke_log(&format!(
                "sweep_start final encode err run_id={} status={final_status}",
                request.run_id
            ));
        }
    });

    Ok(ack)
}

#[tauri::command]
pub fn fs01_sweep_cancel(
    run_id: String,
    session_token: Option<String>,
    state: State<'_, Arc<SweepHostState>>,
) -> bool {
    state.cancel_for_session(&run_id, session_token.as_deref())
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
    #[cfg(feature = "desktop-smoke")]
    crate::smoke_log(&format!(
        "sweep_export_parquet start run_id={run_id} direct_path={}",
        direct_path.is_some()
    ));
    let result = state
        .get_completed_retained(&run_id)
        .inspect_err(|err| log_parquet_export_err(&run_id, err))?;

    let default_name = suggested_name.unwrap_or_else(|| format!("fs01-sweep-{run_id}.parquet"));
    let app_clone = app.clone();
    let outcome =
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
        .map_err(|e| DesktopError::internal(format!("parquet writer task join failed: {e}")))?;
    log_parquet_export_outcome(&run_id, &outcome);
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;
    use std::io::Write;
    use std::sync::Mutex;
    use fs01_physics::config::PhysicsInputV1;
    use fs01_physics::sweep::{
        encode_cell_batch_frame, run_native, NumericSetupPath, SweepAxis, SweepCellEvent,
        SweepCellOutcome, SweepEventSink, SweepMetric, SweepParquetManifestV1, SweepProgressEvent,
        SWEEP_FINAL_FRAME_VERSION, SWEEP_FRAME_CELL_BATCH, SWEEP_FRAME_FINAL_RESULT,
        SWEEP_PARQUET_MANIFEST_KEY,
    };
    use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
    use parquet::file::reader::{FileReader, SerializedFileReader};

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
                outcome: SweepCellOutcome::Settled.code(),
            }],
            1,
            4,
            4,
        )
        .expect("cell batch encode");
        assert_eq!(cell_batch[0], SWEEP_FRAME_CELL_BATCH);
        assert_eq!(cell_batch.len(), 16 + 8 + 4 * 8);
        assert_eq!(cell_batch[16 + 6], SweepCellOutcome::Settled.code());
        assert_eq!(cell_batch[16 + 7], 0);
        let decoded_nan = f64::from_bits(u64::from_le_bytes(
            cell_batch[16 + 8 + 16..16 + 8 + 24].try_into().unwrap(),
        ));
        assert!(decoded_nan.is_nan());

        let dir = tempfile::tempdir().expect("tempdir");
        let parquet_path = dir.path().join("sweep.parquet");
        let written = write_sweep_result_to_parquet_path(&res, &parquet_path)
            .expect("write_parquet should succeed");
        assert!(written > 100);

        let kv_file = File::open(&parquet_path).expect("open parquet for metadata");
        let raw_reader = SerializedFileReader::new(kv_file).expect("valid parquet metadata");
        let manifest_json = raw_reader
            .metadata()
            .file_metadata()
            .key_value_metadata()
            .and_then(|kvs| {
                kvs.iter()
                    .find(|kv| kv.key == SWEEP_PARQUET_MANIFEST_KEY)
                    .and_then(|kv| kv.value.as_deref())
            })
            .expect("parquet must carry fs01.sweep_manifest.v1 metadata");
        let manifest: SweepParquetManifestV1 =
            serde_json::from_str(manifest_json).expect("manifest json parses");
        assert_eq!(manifest.schema_version, 1);
        assert_eq!(manifest.sweep_request_hash, res.sweep_request_hash);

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
                "outcome",
                "outcome_code",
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
    fn begin_sweep_enforces_concurrency_pre_cancel_raii_drop_and_session_reset() {
        let state = SweepHostState::default();

        assert!(!state.cancel("pre-cancelled-run"));
        assert!(matches!(
            state.begin_sweep("pre-cancelled-run").expect("pre-cancel outcome"),
            SweepBeginOutcome::PreCancelled
        ));
        assert_eq!(state.active_count(), 0);

        let guard1 = match state.begin_sweep("run-1").expect("run-1 starts") {
            SweepBeginOutcome::Acquired(g) => g,
            SweepBeginOutcome::PreCancelled => panic!("unexpected pre-cancel for run-1"),
        };
        assert_eq!(state.active_count(), 1);

        let dup_err = match state.begin_sweep("run-1") {
            Err(err) => err,
            Ok(_) => panic!("duplicate run_id must be rejected"),
        };
        assert_eq!(dup_err.code, "E_BUSY");

        let concurrent_err = match state.begin_sweep("run-2") {
            Err(err) => err,
            Ok(_) => panic!("second concurrent sweep must be rejected"),
        };
        assert_eq!(concurrent_err.code, "E_BUSY");

        assert!(!guard1.is_cancelled());
        assert_eq!(state.cancel_all(), 1);
        assert!(guard1.is_cancelled());
        assert!(guard1.cancel_token().is_cancelled());

        drop(guard1);
        assert_eq!(state.active_count(), 0);

        let guard2 = match state.begin_sweep("run-2").expect("run-2 starts after drop") {
            SweepBeginOutcome::Acquired(g) => g,
            SweepBeginOutcome::PreCancelled => panic!("unexpected pre-cancel for run-2"),
        };
        let gen_before = state.generation();
        assert_eq!(state.reset_session(), 1);
        assert!(guard2.is_cancelled());
        assert_eq!(state.active_count(), 0);
        assert_eq!(state.generation(), gen_before + 1);

        let guard3 = match state.begin_sweep("run-2").expect("same id allowed after reset") {
            SweepBeginOutcome::Acquired(g) => g,
            SweepBeginOutcome::PreCancelled => panic!("unexpected pre-cancel after reset"),
        };
        assert_eq!(state.active_count(), 1);
        drop(guard2);
        assert_eq!(state.active_count(), 1);
        drop(guard3);
        assert_eq!(state.active_count(), 0);

        let panic_res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = match state.begin_sweep("run-panic").expect("acquire") {
                SweepBeginOutcome::Acquired(g) => g,
                SweepBeginOutcome::PreCancelled => panic!("unexpected pre-cancel"),
            };
            assert_eq!(state.active_count(), 1);
            panic!("simulated sweep panic");
        }));
        assert!(panic_res.is_err());
        assert_eq!(state.active_count(), 0);
    }

    #[test]
    fn batching_sink_serializes_frames_monotonically_without_off_by_one() {
        let total = 64_usize;
        let emitted = Arc::new(Mutex::new(Vec::<Vec<u8>>::new()));
        let emitted_clone = Arc::clone(&emitted);
        let sink = Arc::new(BatchingBinarySink::new(
            move |frame| {
                emitted_clone
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .push(frame);
            },
            total,
            2,
        ));

        let mut handles = Vec::new();
        for worker in 0..4_usize {
            let sink_ref = Arc::clone(&sink);
            handles.push(std::thread::spawn(move || {
                for local in 0..16_usize {
                    let idx = worker * 16 + local;
                    sink_ref.on_cell(SweepCellEvent {
                        run_id: String::from("ordered-sweep"),
                        cell_index: idx,
                        metrics: vec![idx as f64, (idx * 2) as f64],
                        status: 0,
                        outcome: SweepCellOutcome::Settled.code(),
                    });
                    sink_ref.on_progress(SweepProgressEvent {
                        run_id: String::from("ordered-sweep"),
                        completed_count: idx + 1,
                        total,
                        last_cell_index: Some(idx),
                    });
                }
            }));
        }
        for handle in handles {
            handle.join().expect("worker join");
        }
        sink.flush().expect("flush");

        let frames = emitted.lock().unwrap_or_else(|e| e.into_inner());
        assert!(!frames.is_empty());
        let mut prev_completed = 0_usize;
        let mut cumulative_cells = 0_usize;
        for frame in frames.iter() {
            assert_eq!(frame[0], SWEEP_FRAME_CELL_BATCH);
            let cell_count = u16::from_le_bytes(frame[2..4].try_into().unwrap()) as usize;
            let completed = u32::from_le_bytes(frame[4..8].try_into().unwrap()) as usize;
            let frame_total = u32::from_le_bytes(frame[8..12].try_into().unwrap()) as usize;
            assert_eq!(frame_total, total);
            cumulative_cells += cell_count;
            assert!(completed >= prev_completed);
            assert!(completed >= cumulative_cells);
            assert!(completed <= total);
            prev_completed = completed;
        }
        assert_eq!(cumulative_cells, total);
        assert_eq!(prev_completed, total);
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
        for idx in 0..MAX_RETAINED_RESULTS {
            let mut item = completed.clone();
            item.run_id = format!("completed-{idx}");
            state.store_retained(item.run_id.clone(), item);
        }
        for idx in 0..(MAX_RETAINED_RESULTS + 2) {
            let mut c = cancelled.clone();
            c.run_id = format!("run-cancelled-{idx}");
            state.store_retained(c.run_id.clone(), c);
            let mut f = failed.clone();
            f.run_id = format!("run-failed-{idx}");
            state.store_retained(f.run_id.clone(), f);
        }

        for idx in 0..MAX_RETAINED_RESULTS {
            assert!(
                state.get_completed_retained(&format!("completed-{idx}")).is_ok(),
                "cancelled/failed results must never evict completed retained sweeps"
            );
        }
        assert!(state.get_retained("run-cancelled-0").is_none());
        assert_eq!(
            state
                .get_completed_retained("run-cancelled-0")
                .unwrap_err()
                .code,
            "E_SWEEP_INVALID"
        );
        assert_eq!(
            state.get_completed_retained("run-failed-0").unwrap_err().code,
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
    fn sweep_start_enforces_l1_wire_validation_on_raw_json_string() {
        let valid_req = sample_request();
        let valid_val = serde_json::to_value(&valid_req).expect("serialize sample request");
        let parsed =
            parse_sweep_request_str(&valid_val.to_string()).expect("valid request passes L1 wire");
        assert_eq!(parsed.run_id, valid_req.run_id);

        let mut unknown_top = valid_val.clone();
        unknown_top["extraField"] = serde_json::json!(123);
        assert_eq!(
            parse_sweep_request_str(&unknown_top.to_string())
                .unwrap_err()
                .code,
            "E_SWEEP_INVALID"
        );

        let mut proto_polluted = valid_val.clone();
        proto_polluted["base"]["setup"]["__proto__"] = serde_json::json!({"polluted": true});
        assert_eq!(
            parse_sweep_request_str(&proto_polluted.to_string())
                .unwrap_err()
                .code,
            "E_SWEEP_INVALID"
        );

        let dup_raw = valid_val.to_string().replacen(
            "\"runId\":\"test-native-sweep-1\"",
            "\"runId\":\"first\",\"runId\":\"test-native-sweep-1\"",
            1,
        );
        assert_eq!(
            parse_sweep_request_str(&dup_raw).unwrap_err().code,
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
            parse_sweep_request_str(&bad_curve.to_string())
                .unwrap_err()
                .code,
            "E_SWEEP_INVALID"
        );
    }

    #[test]
    fn cancel_for_session_ignores_retired_session_token_with_same_run_id() {
        let state = SweepHostState::default();
        let guard_a = match state
            .begin_sweep_for_session("shared-run", Some("sess-a"))
            .expect("sess-a begin")
        {
            SweepBeginOutcome::Acquired(g) => g,
            SweepBeginOutcome::PreCancelled => panic!("unexpected pre-cancel"),
        };
        let guard_b = match state
            .begin_sweep_for_session("shared-run", Some("sess-b"))
            .expect("sess-b rotate")
        {
            SweepBeginOutcome::Acquired(g) => g,
            SweepBeginOutcome::PreCancelled => panic!("unexpected pre-cancel"),
        };
        assert!(guard_a.is_cancelled());
        assert!(guard_a.cancel_token().is_cancelled());
        assert!(!guard_b.is_cancelled());

        assert!(!state.cancel_for_session("shared-run", Some("sess-a")));
        assert!(!guard_b.is_cancelled());
        assert!(!guard_b.cancel_token().is_cancelled());

        assert!(state.cancel_for_session("shared-run", Some("sess-b")));
        assert!(guard_b.is_cancelled());
        assert!(guard_b.cancel_token().is_cancelled());
    }

    fn tiny_completed_result(run_id: &str, seed: u64) -> SweepResult {
        let mut req = sample_request();
        req.run_id = run_id.to_owned();
        req.axes[0].count = 2;
        req.axes[1].count = 2;
        req.seed = seed;
        let token = CancellationToken::new();
        let res = run_native(&req, &token).expect("tiny sweep succeeds");
        assert_eq!(res.status, SweepRunStatus::Completed);
        res
    }

    #[test]
    fn retained_sweep_cache_isolates_sessions_on_reset_and_token_rotation() {
        let state = SweepHostState::default();
        let res_a = tiny_completed_result("run-a", 1);

        let guard_a = match state
            .begin_sweep_for_session("run-a", Some("sess-a"))
            .expect("sess-a begins")
        {
            SweepBeginOutcome::Acquired(g) => g,
            SweepBeginOutcome::PreCancelled => panic!("unexpected pre-cancel"),
        };
        assert!(state.store_retained_for_generation(
            guard_a.generation(),
            String::from("run-a"),
            res_a,
        ));
        assert_eq!(state.active_count(), 1);
        drop(guard_a);
        assert_eq!(state.active_count(), 0);
        assert_eq!(
            state.get_completed_retained("run-a").expect("present in sess-a").seed,
            1
        );

        assert_eq!(state.reset_session(), 0);
        assert!(
            state.get_retained("run-a").is_none(),
            "reset_session must clear retained sweep cache across reload"
        );
        assert_eq!(
            state.get_completed_retained("run-a").unwrap_err().code,
            "E_SWEEP_INVALID"
        );

        let res_b = tiny_completed_result("run-b", 2);
        let guard_b = match state
            .begin_sweep_for_session("run-b", Some("sess-b"))
            .expect("sess-b begins")
        {
            SweepBeginOutcome::Acquired(g) => g,
            SweepBeginOutcome::PreCancelled => panic!("unexpected pre-cancel"),
        };
        assert!(state.store_retained_for_generation(
            guard_b.generation(),
            String::from("run-b"),
            res_b,
        ));
        drop(guard_b);
        assert!(state.get_retained("run-b").is_some());

        let guard_c = match state
            .begin_sweep_for_session("run-c", Some("sess-c"))
            .expect("sess-c rotates session")
        {
            SweepBeginOutcome::Acquired(g) => g,
            SweepBeginOutcome::PreCancelled => panic!("unexpected pre-cancel"),
        };
        assert!(
            state.get_retained("run-b").is_none(),
            "session token rotation must clear prior session retained sweeps"
        );
        assert_eq!(
            state.get_completed_retained("run-b").unwrap_err().code,
            "E_SWEEP_INVALID"
        );
        drop(guard_c);
        assert_eq!(state.active_count(), 0);
    }

    #[test]
    fn store_retained_for_generation_rejects_stale_writes_and_preserves_new_session() {
        let state = SweepHostState::default();
        let res_old = tiny_completed_result("shared-run", 10);
        let res_new = tiny_completed_result("shared-run", 20);
        let mut res_cancelled = res_new.clone();
        res_cancelled.run_id = String::from("cancelled-run");
        res_cancelled.status = SweepRunStatus::Cancelled;

        let guard_old = match state
            .begin_sweep_for_session("shared-run", Some("sess-1"))
            .expect("sess-1 begins")
        {
            SweepBeginOutcome::Acquired(g) => g,
            SweepBeginOutcome::PreCancelled => panic!("unexpected pre-cancel"),
        };
        let old_gen = guard_old.generation();

        assert_eq!(state.reset_session(), 1);
        assert!(guard_old.is_cancelled());

        let guard_new = match state
            .begin_sweep_for_session("shared-run", Some("sess-2"))
            .expect("sess-2 begins")
        {
            SweepBeginOutcome::Acquired(g) => g,
            SweepBeginOutcome::PreCancelled => panic!("unexpected pre-cancel"),
        };
        let new_gen = guard_new.generation();
        assert_ne!(old_gen, new_gen);

        assert!(
            !state.store_retained_for_generation(
                old_gen,
                String::from("shared-run"),
                res_old.clone(),
            ),
            "stale generation write must be rejected"
        );
        assert!(state.get_retained("shared-run").is_none());

        assert!(
            !state.store_retained_for_generation(
                new_gen,
                String::from("cancelled-run"),
                res_cancelled,
            ),
            "non-completed result must not be stored even for current generation"
        );
        assert!(state.get_retained("cancelled-run").is_none());

        assert!(state.store_retained_for_generation(
            new_gen,
            String::from("shared-run"),
            res_new,
        ));
        assert_eq!(state.active_count(), 1);

        assert!(
            !state.store_retained_for_generation(
                old_gen,
                String::from("shared-run"),
                res_old,
            ),
            "stale generation write must never overwrite current session result"
        );
        assert_eq!(
            state
                .get_completed_retained("shared-run")
                .expect("current session result intact")
                .seed,
            20
        );

        drop(guard_old);
        assert_eq!(state.active_count(), 1);
        assert_eq!(
            state
                .get_completed_retained("shared-run")
                .expect("dropping stale guard preserves current session result")
                .seed,
            20
        );

        drop(guard_new);
        assert_eq!(state.active_count(), 0);
        assert_eq!(
            state
                .get_completed_retained("shared-run")
                .expect("current session result remains readable after guard drop")
                .seed,
            20
        );
    }

    #[test]
    fn reset_session_and_begin_sweep_never_cancel_live_next_generation_token() {
        let state = Arc::new(SweepHostState::default());
        let start_barrier = Arc::new(std::sync::Barrier::new(2));
        let done_barrier = Arc::new(std::sync::Barrier::new(2));
        let state_reset = Arc::clone(&state);
        let start_reset = Arc::clone(&start_barrier);
        let done_reset = Arc::clone(&done_barrier);

        let rounds = 4000_usize;
        let reset_handle = std::thread::spawn(move || {
            for _ in 0..rounds {
                start_reset.wait();
                let _ = state_reset.reset_session();
                done_reset.wait();
            }
        });

        for _ in 0..rounds {
            let gen_before = state.generation();
            start_barrier.wait();
            let outcome = state.begin_sweep("race-run");
            done_barrier.wait();
            let gen_after = state.generation();
            assert_eq!(gen_after, gen_before.wrapping_add(1));
            if let Ok(SweepBeginOutcome::Acquired(guard)) = outcome {
                if guard.generation() == gen_after {
                    assert!(
                        !guard.is_cancelled() && !guard.cancel_token().is_cancelled(),
                        "reset_session from generation {gen_before} cancelled live generation {gen_after} token"
                    );
                } else {
                    assert_eq!(guard.generation(), gen_before);
                    assert!(
                        guard.is_cancelled() && guard.cancel_token().is_cancelled(),
                        "reset_session failed to cancel prior generation {gen_before} token"
                    );
                }
                drop(guard);
            }
            assert_eq!(state.active_count(), 0);
        }

        reset_handle.join().expect("reset thread joins");
    }

    #[test]
    fn begin_shutdown_cancels_active_sweep_token_clears_retained_and_rejects_late_start() {
        let state = Arc::new(SweepHostState::default());
        let completed = tiny_completed_result("retained-before-shutdown", 7);
        let guard_active = match state
            .begin_sweep_for_session("active-before-shutdown", Some("sess-1"))
            .expect("active sweep starts")
        {
            SweepBeginOutcome::Acquired(g) => g,
            SweepBeginOutcome::PreCancelled => panic!("unexpected pre-cancel"),
        };
        let active_gen = guard_active.generation();
        assert!(state.store_retained_for_generation(
            active_gen,
            String::from("retained-before-shutdown"),
            completed.clone(),
        ));
        assert!(state.get_retained("retained-before-shutdown").is_some());

        let queued = Arc::new(std::sync::Barrier::new(2));
        let release = Arc::new(std::sync::Barrier::new(2));
        let state_bg = Arc::clone(&state);
        let q_bg = Arc::clone(&queued);
        let r_bg = Arc::clone(&release);
        let late_worker = std::thread::spawn(move || {
            q_bg.wait();
            r_bg.wait();
            matches!(
                state_bg
                    .begin_sweep_for_session("late-after-shutdown", Some("sess-2"))
                    .expect("shutdown returns PreCancelled"),
                SweepBeginOutcome::PreCancelled
            )
        });

        queued.wait();
        assert_eq!(state.begin_shutdown(), 1);
        assert!(state.is_shutting_down());
        assert!(guard_active.is_cancelled());
        assert!(guard_active.cancel_token().is_cancelled());
        assert_eq!(state.active_count(), 0);
        assert!(state.get_retained("retained-before-shutdown").is_none());
        assert!(!state.store_retained_for_generation(
            state.generation(),
            String::from("late-retained"),
            completed,
        ));
        assert_eq!(state.begin_shutdown(), 0);
        assert_eq!(state.reset_session(), 0);
        assert!(state.is_shutting_down());
        release.wait();

        assert!(late_worker.join().expect("late worker joins"));
        drop(guard_active);
        assert_eq!(state.active_count(), 0);
    }

    #[test]
    fn owned_sweep_guard_enforces_registration_cancellation_shutdown_and_panic_raii() {
        let state = Arc::new(SweepHostState::default());

        assert!(!state.cancel_for_session("pre-cancelled-owned", Some("sess-owned")));
        assert!(matches!(
            state
                .begin_sweep_owned("pre-cancelled-owned", Some("sess-owned"))
                .expect("pre-cancel outcome"),
            OwnedSweepBeginOutcome::PreCancelled
        ));
        assert_eq!(state.active_count(), 0);

        for mode in 0..4_u8 {
            let run_id = format!("owned-run-{mode}");
            let session = format!("sess-owned-{mode}");
            let guard = match state
                .begin_sweep_owned(&run_id, Some(session.as_str()))
                .expect("owned guard acquires before worker spawn")
            {
                OwnedSweepBeginOutcome::Acquired(g) => g,
                OwnedSweepBeginOutcome::PreCancelled => panic!("unexpected pre-cancel"),
            };
            assert_eq!(state.active_count(), 1);
            let concurrent_err = match state.begin_sweep_owned("concurrent-blocked", Some(session.as_str())) {
                Err(err) => err,
                Ok(_) => panic!("second concurrent owned sweep must be rejected"),
            };
            assert_eq!(concurrent_err.code, "E_BUSY");

            let worker_queued = Arc::new(std::sync::Barrier::new(2));
            let release_worker = Arc::new(std::sync::Barrier::new(2));
            let q_bg = Arc::clone(&worker_queued);
            let r_bg = Arc::clone(&release_worker);
            let handle = std::thread::spawn(move || {
                q_bg.wait();
                r_bg.wait();
                guard.is_cancelled() && guard.cancel_token().is_cancelled()
            });

            worker_queued.wait();
            match mode {
                0 => {
                    assert!(state.cancel_for_session(&run_id, Some(session.as_str())));
                }
                1 => {
                    assert_eq!(state.cancel_all(), 1);
                }
                2 => {
                    assert_eq!(state.reset_session(), 1);
                }
                _ => {
                    assert_eq!(state.begin_shutdown(), 1);
                    assert!(state.is_shutting_down());
                    assert!(matches!(
                        state
                            .begin_sweep_owned("after-shutdown", Some("sess-after"))
                            .expect("shutdown returns PreCancelled"),
                        OwnedSweepBeginOutcome::PreCancelled
                    ));
                }
            }
            release_worker.wait();
            assert!(
                handle.join().expect("worker joins"),
                "owned sweep guard mode {mode} must cancel before compute"
            );
            assert_eq!(state.active_count(), 0);
        }

        let panic_state = Arc::new(SweepHostState::default());
        let panic_res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = match panic_state
                .begin_sweep_owned("panic-owned", Some("sess-panic"))
                .expect("acquire owned guard")
            {
                OwnedSweepBeginOutcome::Acquired(g) => g,
                OwnedSweepBeginOutcome::PreCancelled => panic!("unexpected pre-cancel"),
            };
            assert_eq!(panic_state.active_count(), 1);
            panic!("simulated owned sweep worker panic");
        }));
        assert!(panic_res.is_err());
        assert_eq!(panic_state.active_count(), 0);
    }
}
