use core::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

use fs01_physics::{
    config::{DriverModeV1, PhysicsInputV1, SetupV1},
    curve::{
        CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1, ExcitationDomain, ExcitationFunctionsV1,
        PiecewiseCurveV1, RoadHeightChannelV1, WheelDispatchMode,
    },
    sweep::{
        self, CancellationToken, CellStatus, NumericSetupPath, SweepAxis, SweepCellEvent,
        SweepCellOutcome, SweepEventSink, SweepGrid, SweepMetric, SweepProgressEvent, SweepRequest,
        SweepResult, SweepRunStatus,
    },
};
use serde::Serialize;

const BENCHMARK_WORKLOAD_ID: &str = "corner_200kph_1p8g_left_kerb_25mm_32x32";
const DEFAULT_BENCHMARK_WARMUP_RUNS: usize = 1;
const DEFAULT_BENCHMARK_MEASURE_RUNS: usize = 5;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SweepVerifyReport {
    pub status: &'static str,
    pub numeric_setup_paths: usize,
    pub cells: usize,
    pub sample_stride: usize,
    pub has_active_excitation: bool,
    pub sequential_repeat_bit_identical: bool,
    pub native_sequential_bit_identical: bool,
    pub f1_active_cells: usize,
    pub f1_native_sequential_bit_identical: bool,
    pub f1_min_peak_steer_correction_deg: f64,
    pub f1_max_peak_steer_correction_deg: f64,
    pub f1_min_peak_lateral_drift_m: f64,
    pub f1_max_peak_lateral_drift_m: f64,
    pub cancellation_completed_count: usize,
    pub trim_failure_status: u16,
    pub parquet_rows: usize,
    pub parquet_columns: usize,
    pub sweep_request_hash: String,
    pub f1_sweep_request_hash: String,
}

#[derive(Clone, Copy, Debug)]
pub struct SweepBenchmarkOptions {
    pub threads: usize,
    pub warmup_runs: usize,
    pub measure_runs: usize,
    pub max_overhead_pct: Option<f64>,
}

impl Default for SweepBenchmarkOptions {
    fn default() -> Self {
        Self {
            threads: 8,
            warmup_runs: DEFAULT_BENCHMARK_WARMUP_RUNS,
            measure_runs: DEFAULT_BENCHMARK_MEASURE_RUNS,
            max_overhead_pct: None,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SweepModeBenchmarkReport {
    pub driver_mode: &'static str,
    pub completed_count: usize,
    pub non_finite_cells: usize,
    pub total_steps: u64,
    pub wall_runs_ms: Vec<f64>,
    pub wall_median_ms: f64,
    pub wall_ns_per_step: f64,
    pub thread_ns_per_step: f64,
    pub max_peak_steer_correction_deg: f64,
    pub max_peak_lateral_drift_m: f64,
    pub metric_checksum: f64,
    pub sweep_request_hash: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SweepBenchmarkReport {
    pub status: &'static str,
    pub profile: &'static str,
    pub workload: &'static str,
    pub x_count: usize,
    pub y_count: usize,
    pub cells: usize,
    pub step_hz: u32,
    pub sample_stride: usize,
    pub threads: usize,
    pub available_parallelism: usize,
    pub warmup_runs: usize,
    pub measure_runs: usize,
    pub elapsed_ms: f64,
    pub wall_median_ms: f64,
    pub total_steps: u64,
    pub wall_ns_per_step: f64,
    pub thread_ns_per_step: f64,
    pub overhead_pct: f64,
    pub wall_overhead_pct: f64,
    pub max_overhead_pct: Option<f64>,
    pub overhead_gate_enforced: bool,
    pub overhead_gate_passed: Option<bool>,
    pub target_ms: f64,
    pub target_met: bool,
    pub completed_count: usize,
    pub non_finite_cells: usize,
    pub metric_checksum: f64,
    pub sweep_request_hash: String,
    pub open_loop: SweepModeBenchmarkReport,
    pub f1_benchmark: SweepModeBenchmarkReport,
}

#[derive(Debug)]
struct ActiveDriverParitySummary {
    cells: usize,
    min_peak_steer_correction_deg: f64,
    max_peak_steer_correction_deg: f64,
    min_peak_lateral_drift_m: f64,
    max_peak_lateral_drift_m: f64,
    sweep_request_hash: String,
}

fn short_road_excitation(span_s: f64) -> ExcitationFunctionsV1 {
    let mut seg = CurveSegmentV1::new(CurveSegmentKind::Bump);
    seg.amplitude = Some(10.0);
    let curve = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.0, y: 0.0 },
            CurveKeyframeV1 { x: span_s, y: 0.0 },
        ],
        segments: vec![seg],
        clamp_outside: Some(false),
    };
    ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: span_s,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::All),
            corners: [
                Some(curve.clone()),
                Some(curve.clone()),
                Some(curve.clone()),
                Some(curve),
            ],
        }),
        grip: None,
        aero: None,
        driver: None,
    }
}

fn active_corner_kerb_excitation() -> ExcitationFunctionsV1 {
    let mut seg = CurveSegmentV1::new(CurveSegmentKind::Bump);
    seg.amplitude = Some(25.0);
    let bump = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 8.0, y: 0.0 },
            CurveKeyframeV1 { x: 11.0, y: 0.0 },
        ],
        segments: vec![seg],
        clamp_outside: Some(false),
    };
    ExcitationFunctionsV1 {
        domain: ExcitationDomain::DistanceX,
        span: 25.0,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Left),
            corners: [Some(bump.clone()), None, Some(bump), None],
        }),
        grip: None,
        aero: None,
        driver: None,
    }
}

fn request(run_id: &str, excitation: Option<ExcitationFunctionsV1>) -> SweepRequest {
    let mut base = PhysicsInputV1::f1_2026_default();
    base.excitation = excitation;
    SweepRequest {
        run_id: run_id.to_owned(),
        base,
        axes: [
            SweepAxis {
                path: NumericSetupPath::TorsionRateF,
                start: 1000.0,
                end: 2000.0,
                count: 16,
            },
            SweepAxis {
                path: NumericSetupPath::TorsionRateR,
                start: 1200.0,
                end: 2400.0,
                count: 16,
            },
        ],
        metrics: SweepMetric::ALL.to_vec(),
        step_hz: 500,
        seed: 0x5eed,
    }
}

fn active_corner_request(run_id: &str, count: usize, mode: DriverModeV1) -> SweepRequest {
    let mut req = request(run_id, Some(active_corner_kerb_excitation()));
    req.base.boundary.speed_kph = 200.0;
    req.base.boundary.target_lat_g = 1.8;
    req.base.boundary.speed_hold = true;
    req.base.driver.mode = mode;
    req.axes[0].count = count;
    req.axes[1].count = count;
    req
}

#[must_use]
pub fn benchmark_request() -> SweepRequest {
    active_corner_request("sweep-benchmark-open-loop-1024", 32, DriverModeV1::OpenLoopHold)
}

#[must_use]
pub fn benchmark_request_f1_benchmark() -> SweepRequest {
    active_corner_request("sweep-benchmark-f1-1024", 32, DriverModeV1::F1Benchmark)
}

fn require(condition: bool, message: &str) -> Result<(), String> {
    if condition {
        Ok(())
    } else {
        Err(message.to_owned())
    }
}

fn metric_series(result: &SweepResult, metric: SweepMetric) -> Result<&[f64], String> {
    result
        .metrics
        .iter()
        .find(|series| series.metric == metric)
        .map(|series| series.values.as_slice())
        .ok_or_else(|| format!("missing metric series {}", metric.as_str()))
}

fn min_max_finite(values: &[f64]) -> Result<(f64, f64), String> {
    require(!values.is_empty(), "metric series is empty")?;
    let mut min_v = f64::INFINITY;
    let mut max_v = f64::NEG_INFINITY;
    for &v in values {
        require(v.is_finite(), "metric series contains non-finite value")?;
        if v < min_v {
            min_v = v;
        }
        if v > max_v {
            max_v = v;
        }
    }
    Ok((min_v, max_v))
}

fn median_f64(samples: &[f64]) -> f64 {
    let mut sorted = samples.to_vec();
    sorted.sort_by(f64::total_cmp);
    let mid = sorted.len() / 2;
    if sorted.len() % 2 == 1 {
        sorted[mid]
    } else {
        0.5 * (sorted[mid - 1] + sorted[mid])
    }
}

fn compare_bitwise(left: &SweepResult, right: &SweepResult) -> Result<(), String> {
    require(left.status == right.status, "sweep status differs")?;
    require(left.cell_status == right.cell_status, "cell status differs")?;
    require(left.cell_outcome == right.cell_outcome, "cell outcome differs")?;
    require(
        left.completed_count == right.completed_count,
        "completed count differs",
    )?;
    require(
        left.total_steps == right.total_steps,
        "total steps differs",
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

fn verify_active_driver_sweep(mode: DriverModeV1) -> Result<ActiveDriverParitySummary, String> {
    let active = active_corner_request("sweep-parity-f1-active-16x16", 16, mode);
    let token = CancellationToken::new();
    let sequential = sweep::run_sequential(&active, &token).map_err(|error| error.message)?;
    let native = sweep::run_native(&active, &token).map_err(|error| error.message)?;
    compare_bitwise(&sequential, &native)?;
    require(
        sequential.status == SweepRunStatus::Completed,
        "active corner driver sweep did not complete",
    )?;
    require(
        sequential.completed_count == 256,
        "active corner driver sweep missed cells",
    )?;
    require(
        sequential
            .cell_status
            .iter()
            .all(|status| *status == CellStatus::Ok as u16),
        "active corner driver sweep reported non-Ok cell status",
    )?;
    let steer_values = metric_series(&sequential, SweepMetric::PeakSteerCorrectionDeg)?;
    let drift_values = metric_series(&sequential, SweepMetric::PeakLateralDriftM)?;
    let (min_steer, max_steer) = min_max_finite(steer_values)?;
    let (min_drift, max_drift) = min_max_finite(drift_values)?;
    require(
        min_steer > 0.0 && max_steer > 0.05,
        &format!(
            "active driver sweep PeakSteerCorrectionDeg must be nonzero across all cells and > 0.05 deg peak (min={min_steer:.6}, max={max_steer:.6})"
        ),
    )?;
    require(
        min_drift > 0.0 && max_drift > 1e-4,
        &format!(
            "active driver sweep PeakLateralDriftM must be nonzero across all cells and > 1e-4 m peak (min={min_drift:.6}, max={max_drift:.6})"
        ),
    )?;
    Ok(ActiveDriverParitySummary {
        cells: sequential.completed_count,
        min_peak_steer_correction_deg: min_steer,
        max_peak_steer_correction_deg: max_steer,
        min_peak_lateral_drift_m: min_drift,
        max_peak_lateral_drift_m: max_drift,
        sweep_request_hash: sequential.sweep_request_hash,
    })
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

pub fn verify() -> Result<SweepVerifyReport, String> {
    let default_setup = SetupV1::f1_2026_default();
    for path in NumericSetupPath::ALL {
        let value = path.get(&default_setup);
        let mut axis_request = request("axis-validation", None);
        axis_request.axes[0] = SweepAxis {
            path,
            start: value,
            end: value,
            count: 16,
        };
        axis_request.axes[1].path = if path == NumericSetupPath::TorsionRateF {
            NumericSetupPath::TorsionRateR
        } else {
            NumericSetupPath::TorsionRateF
        };
        let grid = SweepGrid::new(&axis_request)
            .map_err(|error| format!("{}: {}", path.as_str(), error.message))?;
        let input =
            sweep::input_for_cell(&axis_request, &grid, 0).map_err(|error| error.message)?;
        require(
            path.get(&input.setup).to_bits() == value.to_bits(),
            "axis value was not applied exactly",
        )?;
    }

    let small = request("sweep-parity-16x16", Some(short_road_excitation(0.1)));
    let grid = SweepGrid::new(&small).map_err(|error| error.message)?;
    let token = CancellationToken::new();
    let sequential = sweep::run_sequential(&small, &token).map_err(|error| error.message)?;
    let repeated = sweep::run_sequential(&small, &token).map_err(|error| error.message)?;
    compare_bitwise(&sequential, &repeated)?;
    require(
        sequential.status == SweepRunStatus::Completed,
        "small sweep did not complete",
    )?;
    require(sequential.completed_count == 256, "small sweep missed cells")?;
    require(
        sequential
            .metrics
            .iter()
            .all(|series| series.values.iter().all(|value| value.is_finite())),
        "small sweep returned non-finite metrics",
    )?;
    let native = sweep::run_native(&small, &token).map_err(|error| error.message)?;
    compare_bitwise(&sequential, &native)?;

    let f1_active = verify_active_driver_sweep(DriverModeV1::F1Benchmark)?;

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

    let mut infeasible = request("trim-failure", None);
    infeasible.base.boundary.speed_kph = 220.0;
    infeasible.base.boundary.target_lat_g = 4.5;
    let failed_grid = SweepGrid::new(&infeasible).map_err(|error| error.message)?;
    let failed_cell = sweep::execute_cell(&infeasible, &failed_grid, 0);
    require(
        failed_cell.status == CellStatus::Trim
            && failed_cell.outcome == SweepCellOutcome::TrimUnreachable,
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
        sample_stride: grid.sample_stride,
        has_active_excitation: grid.has_active_excitation,
        sequential_repeat_bit_identical: true,
        native_sequential_bit_identical: true,
        f1_active_cells: f1_active.cells,
        f1_native_sequential_bit_identical: true,
        f1_min_peak_steer_correction_deg: f1_active.min_peak_steer_correction_deg,
        f1_max_peak_steer_correction_deg: f1_active.max_peak_steer_correction_deg,
        f1_min_peak_lateral_drift_m: f1_active.min_peak_lateral_drift_m,
        f1_max_peak_lateral_drift_m: f1_active.max_peak_lateral_drift_m,
        cancellation_completed_count: cancelled.completed_count,
        trim_failure_status: failed_cell.status as u16,
        parquet_rows: batch.num_rows(),
        parquet_columns: batch.num_columns(),
        sweep_request_hash: sequential.sweep_request_hash,
        f1_sweep_request_hash: f1_active.sweep_request_hash,
    })
}

fn measure_mode_benchmark(
    pool: &rayon::ThreadPool,
    threads: usize,
    warmup_runs: usize,
    measure_runs: usize,
    request: &SweepRequest,
) -> Result<(SweepResult, SweepModeBenchmarkReport), String> {
    let token = CancellationToken::new();
    for _ in 0..warmup_runs {
        let warmup = pool
            .install(|| sweep::run_native(request, &token))
            .map_err(|error| error.message)?;
        std::hint::black_box(&warmup);
    }

    let mut wall_runs_ms = Vec::with_capacity(measure_runs);
    let mut last_result: Option<SweepResult> = None;
    let mut total_steps = 0_u64;
    for _ in 0..measure_runs {
        let started = Instant::now();
        let result = pool
            .install(|| sweep::run_native(request, &token))
            .map_err(|error| error.message)?;
        let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
        std::hint::black_box(&result);
        wall_runs_ms.push(elapsed_ms);
        total_steps = result.total_steps;
        last_result = Some(result);
    }

    let result = last_result.ok_or_else(|| "benchmark measure_runs must be positive".to_owned())?;
    require(total_steps > 0, "benchmark executed zero physics steps")?;
    let wall_median_ms = median_f64(&wall_runs_ms);
    let wall_ns_per_step = (wall_median_ms * 1_000_000.0) / total_steps as f64;
    let thread_ns_per_step = wall_ns_per_step * threads as f64;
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
    let (_, max_peak_steer_correction_deg) =
        min_max_finite(metric_series(&result, SweepMetric::PeakSteerCorrectionDeg)?)?;
    let (_, max_peak_lateral_drift_m) =
        min_max_finite(metric_series(&result, SweepMetric::PeakLateralDriftM)?)?;
    let report = SweepModeBenchmarkReport {
        driver_mode: request.base.driver.mode.as_str(),
        completed_count: result.completed_count,
        non_finite_cells,
        total_steps,
        wall_runs_ms,
        wall_median_ms,
        wall_ns_per_step,
        thread_ns_per_step,
        max_peak_steer_correction_deg,
        max_peak_lateral_drift_m,
        metric_checksum,
        sweep_request_hash: result.sweep_request_hash.clone(),
    };
    Ok((result, report))
}

pub fn benchmark() -> Result<SweepBenchmarkReport, String> {
    benchmark_with_options(SweepBenchmarkOptions::default())
}

pub fn benchmark_with_threads(threads: usize) -> Result<SweepBenchmarkReport, String> {
    benchmark_with_options(SweepBenchmarkOptions {
        threads,
        ..SweepBenchmarkOptions::default()
    })
}

pub fn benchmark_with_options(
    options: SweepBenchmarkOptions,
) -> Result<SweepBenchmarkReport, String> {
    require(options.threads > 0, "benchmark threads must be positive")?;
    require(
        options.measure_runs > 0,
        "benchmark measure_runs must be positive",
    )?;
    if let Some(limit) = options.max_overhead_pct {
        require(
            limit.is_finite() && limit >= 0.0,
            "benchmark max_overhead_pct must be finite and non-negative",
        )?;
    }

    let open_loop_request = benchmark_request();
    let f1_request = benchmark_request_f1_benchmark();
    let grid = SweepGrid::new(&open_loop_request).map_err(|error| error.message)?;
    let f1_grid = SweepGrid::new(&f1_request).map_err(|error| error.message)?;
    require(
        grid.len() == f1_grid.len() && grid.sample_stride == f1_grid.sample_stride,
        "open-loop and F1 benchmark grids differ",
    )?;

    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(options.threads)
        .build()
        .map_err(|error| format!("cannot build benchmark thread pool: {error}"))?;

    let (ol_result, open_loop) = measure_mode_benchmark(
        &pool,
        options.threads,
        options.warmup_runs,
        options.measure_runs,
        &open_loop_request,
    )?;
    let (f1_result, f1_benchmark) = measure_mode_benchmark(
        &pool,
        options.threads,
        options.warmup_runs,
        options.measure_runs,
        &f1_request,
    )?;

    let overhead_pct =
        ((f1_benchmark.wall_ns_per_step - open_loop.wall_ns_per_step) / open_loop.wall_ns_per_step)
            * 100.0;
    let wall_overhead_pct =
        ((f1_benchmark.wall_median_ms - open_loop.wall_median_ms) / open_loop.wall_median_ms)
            * 100.0;

    let available_parallelism = std::thread::available_parallelism().map_or(0, usize::from);
    let target_ms = if available_parallelism >= 16 {
        750.0
    } else {
        850.0
    };
    let release_build = !cfg!(debug_assertions);
    let completed = ol_result.status == SweepRunStatus::Completed
        && f1_result.status == SweepRunStatus::Completed
        && open_loop.completed_count == grid.len()
        && f1_benchmark.completed_count == grid.len()
        && open_loop.non_finite_cells == 0
        && f1_benchmark.non_finite_cells == 0
        && open_loop.total_steps > 0
        && f1_benchmark.total_steps > 0
        && f1_benchmark.max_peak_steer_correction_deg > 0.05
        && f1_benchmark.max_peak_lateral_drift_m > 1e-4;
    let overhead_gate_passed = options.max_overhead_pct.map(|limit| overhead_pct <= limit);
    let target_met = release_build && completed && overhead_gate_passed.unwrap_or(true);

    Ok(SweepBenchmarkReport {
        status: if completed { "completed" } else { "failed" },
        profile: if release_build { "release" } else { "debug" },
        workload: BENCHMARK_WORKLOAD_ID,
        x_count: f1_result.axes[0].count,
        y_count: f1_result.axes[1].count,
        cells: grid.len(),
        step_hz: f1_result.step_hz,
        sample_stride: grid.sample_stride,
        threads: options.threads,
        available_parallelism,
        warmup_runs: options.warmup_runs,
        measure_runs: options.measure_runs,
        elapsed_ms: open_loop.wall_median_ms,
        wall_median_ms: f1_benchmark.wall_median_ms,
        total_steps: f1_benchmark.total_steps,
        wall_ns_per_step: f1_benchmark.wall_ns_per_step,
        thread_ns_per_step: f1_benchmark.thread_ns_per_step,
        overhead_pct,
        wall_overhead_pct,
        max_overhead_pct: options.max_overhead_pct,
        overhead_gate_enforced: options.max_overhead_pct.is_some(),
        overhead_gate_passed,
        target_ms,
        target_met,
        completed_count: f1_benchmark.completed_count,
        non_finite_cells: open_loop.non_finite_cells + f1_benchmark.non_finite_cells,
        metric_checksum: f1_benchmark.metric_checksum,
        sweep_request_hash: f1_benchmark.sweep_request_hash.clone(),
        open_loop,
        f1_benchmark,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verify_uses_real_sequential_native_and_parquet_work() {
        let report = verify().expect("sweep verification");
        assert_eq!(report.status, "pass");
        assert_eq!(report.numeric_setup_paths, 21);
        assert_eq!(report.cells, 256);
        assert_eq!(report.f1_active_cells, 256);
        assert!(report.f1_native_sequential_bit_identical);
        assert!(report.f1_min_peak_steer_correction_deg > 0.0);
        assert!(report.f1_max_peak_steer_correction_deg > 0.05);
        assert!(report.f1_min_peak_lateral_drift_m > 0.0);
        assert!(report.f1_max_peak_lateral_drift_m > 1e-4);
    }

    #[test]
    fn active_driver_verify_rejects_open_loop_zero_steer_correction() {
        let err = verify_active_driver_sweep(DriverModeV1::OpenLoopHold)
            .expect_err("open-loop mode must fail active F1Benchmark steer correction gate");
        assert!(
            err.contains("PeakSteerCorrectionDeg"),
            "unexpected error message: {err}"
        );
    }

    #[test]
    fn benchmark_request_has_exact_frozen_workload() {
        let open_loop = benchmark_request();
        let f1 = benchmark_request_f1_benchmark();
        let grid = SweepGrid::new(&open_loop).unwrap();
        let f1_grid = SweepGrid::new(&f1).unwrap();
        assert_eq!(grid.len(), 1024);
        assert_eq!(f1_grid.len(), 1024);
        assert_eq!(grid.sample_stride, 5);
        assert_eq!(f1_grid.sample_stride, 5);
        assert!(grid.has_active_excitation);
        assert!(f1_grid.has_active_excitation);
        assert_eq!(open_loop.base.boundary.speed_kph, 200.0);
        assert_eq!(open_loop.base.boundary.target_lat_g, 1.8);
        assert!(open_loop.base.boundary.speed_hold);
        assert_eq!(open_loop.base.driver.mode, DriverModeV1::OpenLoopHold);
        assert_eq!(f1.base.driver.mode, DriverModeV1::F1Benchmark);
    }

    #[test]
    #[ignore = "runs full 1024-cell sweep benchmark"]
    fn benchmark_runs_full_workload() {
        let report = benchmark().expect("full sweep benchmark");
        assert_eq!(report.completed_count, 1024);
        assert!(report.open_loop.total_steps > 0);
        assert!(report.f1_benchmark.total_steps > 0);
        assert!(report.f1_benchmark.max_peak_steer_correction_deg > 0.05);
        println!("{}", serde_json::to_string(&report).unwrap());
    }
}
