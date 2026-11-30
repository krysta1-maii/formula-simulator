//! Real sweep consistency checks and the frozen 1024 x 3000 workload.

use core::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

use fs01_physics::{
    config::{Regime, RigConfigV3, Venue},
    sweep::{
        self, CancellationToken, CellStatus, NumericSetupPath, SweepAxis, SweepBase,
        SweepCellEvent, SweepEventSink, SweepGrid, SweepMetric, SweepProgressEvent, SweepRequest,
        SweepResult, SweepRunStatus, TailPolicy,
    },
};
use serde::Serialize;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SweepVerifyReport {
    pub status: &'static str,
    pub numeric_setup_paths: usize,
    pub cells: usize,
    pub total_steps: usize,
    pub sample_count: usize,
    pub sequential_repeat_bit_identical: bool,
    pub native_sequential_bit_identical: bool,
    pub cancellation_completed_count: usize,
    pub trim_failure_status: u16,
    pub parquet_rows: usize,
    pub parquet_columns: usize,
    pub sweep_request_hash: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SweepBenchmarkReport {
    pub status: &'static str,
    pub profile: &'static str,
    pub x_count: usize,
    pub y_count: usize,
    pub cells: usize,
    pub duration_s: f64,
    pub step_hz: u32,
    pub total_steps: usize,
    pub active_steps: usize,
    pub tail_steps: usize,
    pub sample_stride: usize,
    pub sample_count: usize,
    pub integration_steps: usize,
    pub threads: usize,
    pub available_parallelism: usize,
    pub elapsed_ms: f64,
    pub target_ms: f64,
    pub target_met: bool,
    pub completed_count: usize,
    pub non_finite_cells: usize,
    pub metric_checksum: f64,
    pub sweep_request_hash: String,
}

fn request(run_id: &str, duration_s: f64) -> SweepRequest {
    let config = RigConfigV3::default();
    SweepRequest {
        run_id: run_id.to_owned(),
        base: SweepBase {
            spec: config.spec,
            setup: config.setup,
            condition: config.condition,
            input: config.input,
        },
        base_revisions: Default::default(),
        base_input_event_seq: 0,
        axes: [
            SweepAxis {
                path: NumericSetupPath::WheelRateF,
                start: 100.0,
                end: 180.0,
                count: 16,
            },
            SweepAxis {
                path: NumericSetupPath::WheelRateR,
                start: 120.0,
                end: 200.0,
                count: 16,
            },
        ],
        metrics: SweepMetric::ALL.to_vec(),
        duration_s,
        step_hz: 500,
        seed: 0x5eed,
        tail_policy: TailPolicy::Preset,
    }
}

/// Public request used by the real performance command.
#[must_use]
pub fn benchmark_request() -> SweepRequest {
    let mut request = request("sweep-benchmark-1024x3000", 6.0);
    request.axes[0].count = 32;
    request.axes[1].count = 32;
    request
}

fn require(condition: bool, message: &str) -> Result<(), String> {
    if condition {
        Ok(())
    } else {
        Err(message.to_owned())
    }
}

fn compare_bitwise(left: &SweepResult, right: &SweepResult) -> Result<(), String> {
    require(left.status == right.status, "sweep status differs")?;
    require(left.cell_status == right.cell_status, "cell status differs")?;
    require(
        left.completed_count == right.completed_count,
        "completed count differs",
    )?;
    require(
        left.sweep_request_hash == right.sweep_request_hash,
        "request hash differs",
    )?;
    for (left_series, right_series) in left.metrics.iter().zip(&right.metrics) {
        require(
            left_series.metric == right_series.metric,
            "metric order differs",
        )?;
        for (index, (a, b)) in left_series
            .values
            .iter()
            .zip(&right_series.values)
            .enumerate()
        {
            if a.to_bits() != b.to_bits() {
                return Err(format!(
                    "metric {} differs at cell {index}: {a:?} vs {b:?}",
                    left_series.metric.as_str()
                ));
            }
        }
    }
    for (index, (a, b)) in left.cell_trim.iter().zip(&right.cell_trim).enumerate() {
        require(
            a.achieved_lat_g.to_bits() == b.achieved_lat_g.to_bits()
                && a.max_lat_g.to_bits() == b.max_lat_g.to_bits()
                && a.limit_axle == b.limit_axle,
            &format!("trim payload differs at cell {index}"),
        )?;
    }
    Ok(())
}

struct CancelAfterFirst {
    token: CancellationToken,
    cells: AtomicUsize,
}

impl SweepEventSink for CancelAfterFirst {
    fn on_progress(&self, _event: SweepProgressEvent) {}
    fn on_cell(&self, _event: SweepCellEvent) {
        if self.cells.fetch_add(1, Ordering::AcqRel) == 0 {
            self.token.cancel();
        }
    }
}

/// Exercise every allowed axis and a real 16 x 16 dynamics grid.
pub fn verify() -> Result<SweepVerifyReport, String> {
    for path in NumericSetupPath::ALL {
        let (minimum, maximum) = path.range();
        let midpoint = (minimum + maximum) * 0.5;
        let mut axis_request = request("axis-validation", 0.1);
        axis_request.axes[0] = SweepAxis {
            path,
            start: midpoint,
            end: midpoint,
            count: 16,
        };
        axis_request.axes[1].path = if path == NumericSetupPath::WheelRateF {
            NumericSetupPath::WheelRateR
        } else {
            NumericSetupPath::WheelRateF
        };
        let grid = SweepGrid::new(&axis_request)
            .map_err(|error| format!("{}: {}", path.as_str(), error.message))?;
        let config =
            sweep::config_for_cell(&axis_request, &grid, 0).map_err(|error| error.message)?;
        require(
            path.get(&config.setup).to_bits() == midpoint.to_bits(),
            "axis value was not applied exactly",
        )?;
    }

    let small = request("sweep-parity-16x16", 0.1);
    let grid = SweepGrid::new(&small).map_err(|error| error.message)?;
    let token = CancellationToken::new();
    let sequential = sweep::run_sequential(&small, &token).map_err(|error| error.message)?;
    let repeated = sweep::run_sequential(&small, &token).map_err(|error| error.message)?;
    compare_bitwise(&sequential, &repeated)?;
    require(
        sequential.status == SweepRunStatus::Completed,
        "small sweep did not complete",
    )?;
    require(
        sequential.completed_count == 256,
        "small sweep missed cells",
    )?;
    require(
        sequential
            .metrics
            .iter()
            .all(|series| series.values.iter().all(|value| value.is_finite())),
        "small sweep returned non-finite metrics",
    )?;
    let native = sweep::run_native(&small, &token).map_err(|error| error.message)?;
    compare_bitwise(&sequential, &native)?;

    let cancel_token = CancellationToken::new();
    let sink = CancelAfterFirst {
        token: cancel_token.clone(),
        cells: AtomicUsize::new(0),
    };
    let cancelled = sweep::run_sequential_with_sink(&small, &cancel_token, &sink)
        .map_err(|error| error.message)?;
    require(
        cancelled.status == SweepRunStatus::Cancelled,
        "cancel status missing",
    )?;
    require(
        cancelled.completed_count == 1,
        "cancel did not stop at a cell boundary",
    )?;
    require(
        cancelled.cell_status[1..]
            .iter()
            .all(|status| *status == CellStatus::Cancelled as u16),
        "cancelled cells were not left pending",
    )?;

    let mut infeasible = request("trim-failure", 0.1);
    infeasible.base.condition.regime = Regime::Corner;
    infeasible.base.condition.venue = Venue::ProvingGround;
    infeasible.base.condition.speed_kph = 220.0;
    infeasible.base.condition.target_lat_g = 4.5;
    let failed_grid = SweepGrid::new(&infeasible).map_err(|error| error.message)?;
    let failed_cell = sweep::execute_cell(&infeasible, &failed_grid, 0);
    require(
        failed_cell.status == CellStatus::Trim,
        "infeasible trim was not reported",
    )?;
    require(
        failed_cell.metrics.iter().all(|value| value.is_nan()),
        "trim failure used zero metrics",
    )?;

    let batch = sweep::parquet_batch(&sequential).map_err(|error| error.message)?;
    let mut parquet_file = std::io::Cursor::new(Vec::new());
    sweep::write_parquet(&mut parquet_file, &sequential).map_err(|error| error.message)?;
    let bytes = parquet_file.into_inner();
    require(
        bytes.starts_with(b"PAR1") && bytes.ends_with(b"PAR1"),
        "invalid Parquet envelope",
    )?;

    Ok(SweepVerifyReport {
        status: "pass",
        numeric_setup_paths: NumericSetupPath::ALL.len(),
        cells: sequential.completed_count,
        total_steps: sequential.total_steps,
        sample_count: grid.sample_count,
        sequential_repeat_bit_identical: true,
        native_sequential_bit_identical: true,
        cancellation_completed_count: cancelled.completed_count,
        trim_failure_status: failed_cell.status as u16,
        parquet_rows: batch.num_rows(),
        parquet_columns: batch.num_columns(),
        sweep_request_hash: sequential.sweep_request_hash,
    })
}

/// Run the frozen workload on an explicit eight-thread native pool.
/// No Parquet writing or report serialization is included in the timed region.
pub fn benchmark() -> Result<SweepBenchmarkReport, String> {
    benchmark_with_threads(8)
}

pub fn benchmark_with_threads(threads: usize) -> Result<SweepBenchmarkReport, String> {
    require(threads > 0, "benchmark threads must be positive")?;
    let request = benchmark_request();
    let grid = SweepGrid::new(&request).map_err(|error| error.message)?;
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(threads)
        .build()
        .map_err(|error| format!("cannot build benchmark thread pool: {error}"))?;
    let token = CancellationToken::new();
    let started = Instant::now();
    let result = pool.install(|| sweep::run_native(&request, &token));
    let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
    let result = result.map_err(|error| error.message)?;
    std::hint::black_box(&result);
    let metric_checksum = result
        .metrics
        .iter()
        .flat_map(|series| series.values.iter())
        .filter(|value| value.is_finite())
        .sum();
    let non_finite_cells = result
        .cell_status
        .iter()
        .filter(|status| **status != CellStatus::Ok as u16)
        .count();
    let available_parallelism = std::thread::available_parallelism().map_or(0, usize::from);
    let target_ms = if available_parallelism >= 16 {
        750.0
    } else {
        850.0
    };
    let release_build = !cfg!(debug_assertions);
    let target_met = release_build
        && result.status == SweepRunStatus::Completed
        && non_finite_cells == 0
        && result.completed_count == grid.len()
        && elapsed_ms <= target_ms;
    Ok(SweepBenchmarkReport {
        status: if result.status == SweepRunStatus::Completed {
            "completed"
        } else {
            "failed"
        },
        profile: if release_build { "release" } else { "debug" },
        x_count: result.axes[0].count,
        y_count: result.axes[1].count,
        cells: grid.len(),
        duration_s: result.duration_s,
        step_hz: result.step_hz,
        total_steps: result.total_steps,
        active_steps: result.active_steps,
        tail_steps: result.tail_steps,
        sample_stride: result.sample_stride,
        sample_count: grid.sample_count,
        integration_steps: grid.len() * result.total_steps,
        threads,
        available_parallelism,
        elapsed_ms,
        target_ms,
        target_met,
        completed_count: result.completed_count,
        non_finite_cells,
        metric_checksum,
        sweep_request_hash: result.sweep_request_hash,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verify_uses_real_sequential_native_and_parquet_work() {
        let report = verify().expect("sweep verification");
        assert_eq!(report.status, "pass");
        assert_eq!(report.numeric_setup_paths, 17);
        assert_eq!(report.cells, 256);
    }

    #[test]
    fn benchmark_request_has_exact_frozen_workload() {
        let request = benchmark_request();
        let grid = SweepGrid::new(&request).unwrap();
        assert_eq!(grid.len(), 1024);
        assert_eq!(grid.total_steps, 3000);
        assert_eq!(grid.sample_stride, 5);
        assert_eq!(grid.sample_count, 600);
    }

    #[test]
    #[ignore = "runs 3,072,000 real integration steps"]
    fn benchmark_runs_full_workload() {
        let report = benchmark().expect("full sweep benchmark");
        assert_eq!(report.integration_steps, 3_072_000);
        assert_eq!(report.completed_count, 1024);
        println!("{}", serde_json::to_string(&report).unwrap());
    }
}
