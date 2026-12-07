use core::sync::atomic::{AtomicUsize, Ordering};
use fs01_physics::{
    config::{ExcitationKind, RigConfigV3},
    excitation,
    sweep::{
        config_for_cell, execute_cell, run_sequential, run_sequential_with_sink, CancellationToken,
        CellStatus, NumericSetupPath, SweepAxis, SweepBase, SweepCellEvent, SweepEventSink,
        SweepGrid, SweepIdentity, SweepMetric, SweepProgressEvent, SweepRequest, SweepRunStatus,
        TailPolicy,
    },
};

fn request() -> SweepRequest {
    let config = RigConfigV3::default();
    SweepRequest {
        run_id: "sweep-test".to_owned(),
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
        duration_s: 0.1,
        step_hz: 500,
        seed: 0x5eed,
        tail_policy: TailPolicy::Preset,
    }
}

fn assert_identical(
    left: &fs01_physics::sweep::SweepResult,
    right: &fs01_physics::sweep::SweepResult,
) {
    assert_eq!(left.status, right.status);
    assert_eq!(left.cell_status, right.cell_status);
    assert_eq!(left.completed_count, right.completed_count);
    assert_eq!(left.physics_config_hash, right.physics_config_hash);
    assert_eq!(left.experiment_config_hash, right.experiment_config_hash);
    assert_eq!(left.sweep_request_hash, right.sweep_request_hash);
    for (left, right) in left.metrics.iter().zip(&right.metrics) {
        assert_eq!(left.metric, right.metric);
        for (a, b) in left.values.iter().zip(&right.values) {
            assert_eq!(a.to_bits(), b.to_bits(), "metric {:?}", left.metric);
        }
    }
    for (a, b) in left.cell_trim.iter().zip(&right.cell_trim) {
        assert_eq!(a.achieved_lat_g.to_bits(), b.achieved_lat_g.to_bits());
        assert_eq!(a.max_lat_g.to_bits(), b.max_lat_g.to_bits());
        assert_eq!(a.limit_axle, b.limit_axle);
    }
}

#[test]
fn all_17_paths_validate_and_apply_without_clamping() {
    for path in NumericSetupPath::ALL {
        let (minimum, maximum) = path.range();
        let midpoint = (minimum + maximum) * 0.5;
        let other = if path == NumericSetupPath::WheelRateF {
            NumericSetupPath::WheelRateR
        } else {
            NumericSetupPath::WheelRateF
        };
        let mut request = request();
        request.axes[0] = SweepAxis {
            path,
            start: midpoint,
            end: midpoint,
            count: 16,
        };
        request.axes[1].path = other;
        let grid = SweepGrid::new(&request).unwrap_or_else(|error| {
            panic!("{}: {}", path.as_str(), error.message);
        });
        assert_eq!(grid.axes[0].values[0].to_bits(), midpoint.to_bits());
        assert_eq!(grid.axes[0].values[15].to_bits(), midpoint.to_bits());
        let config = config_for_cell(&request, &grid, 0).unwrap();
        assert_eq!(path.get(&config.setup).to_bits(), midpoint.to_bits());
    }
}

#[test]
fn row_major_endpoints_and_fixed_seed_are_stable() {
    let request = request();
    let grid = SweepGrid::new(&request).unwrap();
    assert_eq!(grid.len(), 256);
    assert_eq!(grid.total_steps, 50);
    assert_eq!(grid.sample_stride, 5);
    assert_eq!(grid.sample_count, 10);
    assert_eq!(grid.coordinates(2 * 16 + 3), (2, 3));
    let config = config_for_cell(&request, &grid, 2 * 16 + 3).unwrap();
    assert_eq!(
        config.setup.wheel_rate_f.to_bits(),
        grid.axes[0].values[2].to_bits()
    );
    assert_eq!(
        config.setup.wheel_rate_r.to_bits(),
        grid.axes[1].values[3].to_bits()
    );
    assert_eq!(grid.axes[0].values[0].to_bits(), 100.0_f64.to_bits());
    assert_eq!(grid.axes[0].values[15].to_bits(), 180.0_f64.to_bits());
    assert_eq!(grid, SweepGrid::new(&request).unwrap());
    let mut other_seed = request;
    other_seed.seed += 1;
    let other = SweepGrid::new(&other_seed).unwrap();
    assert_ne!(grid.experiment_config_hash, other.experiment_config_hash);
    assert_ne!(grid.sweep_request_hash, other.sweep_request_hash);
    assert_eq!(grid.physics_config_hash, other.physics_config_hash);
}

#[test]
fn invalid_axes_metrics_steps_and_tail_are_rejected() {
    let mut invalid = request();
    invalid.axes[0].start = 49.0;
    assert_eq!(
        SweepGrid::new(&invalid).unwrap_err().code,
        "E_SWEEP_INVALID"
    );
    let mut invalid = request();
    invalid.axes[1].path = invalid.axes[0].path;
    assert_eq!(
        SweepGrid::new(&invalid).unwrap_err().code,
        "E_SWEEP_INVALID"
    );
    let mut invalid = request();
    invalid.metrics.push(invalid.metrics[0]);
    assert_eq!(
        SweepGrid::new(&invalid).unwrap_err().code,
        "E_SWEEP_INVALID"
    );
    let mut invalid = request();
    invalid.duration_s = 0.001;
    assert_eq!(
        SweepGrid::new(&invalid).unwrap_err().code,
        "E_SWEEP_INVALID"
    );
    let mut invalid = request();
    invalid.step_hz = 750;
    assert_eq!(
        SweepGrid::new(&invalid).unwrap_err().code,
        "E_SWEEP_INVALID"
    );

    let mut excitation_request = request();
    excitation_request.duration_s = 6.0;
    excitation_request.base.input.excitation =
        Some(excitation::preset(ExcitationKind::KerbStrike, 0.0));
    let grid = SweepGrid::new(&excitation_request).unwrap();
    assert_eq!(
        (
            grid.total_steps,
            grid.active_steps,
            grid.tail_steps,
            grid.sample_count
        ),
        (3000, 900, 300, 600)
    );
    let mut nonzero = excitation_request.clone();
    nonzero.base.input.excitation.as_mut().unwrap().start_time = 0.002;
    assert_eq!(
        SweepGrid::new(&nonzero).unwrap_err().code,
        "E_SWEEP_INVALID"
    );
    let mut looping = excitation_request.clone();
    looping.base.input.excitation.as_mut().unwrap().r#loop = true;
    assert_eq!(
        SweepGrid::new(&looping).unwrap_err().code,
        "E_SWEEP_INVALID"
    );
    let mut short = excitation_request;
    short.duration_s = 2.0;
    assert_eq!(SweepGrid::new(&short).unwrap_err().code, "E_SWEEP_INVALID");
}

#[test]
fn real_small_grid_is_repeatable_and_complete() {
    let request = request();
    let token = CancellationToken::new();
    let first = run_sequential(&request, &token).unwrap();
    let second = run_sequential(&request, &token).unwrap();
    assert_identical(&first, &second);
    assert_eq!(first.status, SweepRunStatus::Completed);
    assert_eq!(first.completed_count, 256);
    assert!(first
        .cell_status
        .iter()
        .all(|status| *status == CellStatus::Ok as u16));
    assert!(first
        .metrics
        .iter()
        .all(|series| series.values.iter().all(|value| value.is_finite())));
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

#[test]
fn cancellation_finishes_current_cell_and_leaves_rest_pending() {
    let token = CancellationToken::new();
    let sink = CancelAfterFirst {
        token: token.clone(),
        cells: AtomicUsize::new(0),
    };
    let result = run_sequential_with_sink(&request(), &token, &sink).unwrap();
    assert_eq!(result.status, SweepRunStatus::Cancelled);
    assert_eq!(result.completed_count, 1);
    assert_eq!(result.cell_status[0], CellStatus::Ok as u16);
    assert!(result.cell_status[1..]
        .iter()
        .all(|status| *status == CellStatus::Cancelled as u16));
    assert!(result
        .metrics
        .iter()
        .all(|series| series.values[1..].iter().all(|value| value.is_nan())));
}

#[test]
fn infeasible_trim_is_not_reported_as_zero_metrics() {
    let mut request = request();
    request.base.condition.regime = fs01_physics::config::Regime::Corner;
    request.base.condition.venue = fs01_physics::config::Venue::ProvingGround;
    request.base.condition.speed_kph = 220.0;
    request.base.condition.target_lat_g = 4.5;
    let grid = SweepGrid::new(&request).unwrap();
    let cell = execute_cell(&request, &grid, 0);
    assert_eq!(cell.status, CellStatus::Trim);
    assert!(cell.metrics.iter().all(|value| value.is_nan()));
    assert!(cell.trim.max_lat_g.is_finite());
}

#[cfg(feature = "rayon")]
#[test]
fn rayon_and_sequential_small_grid_are_bit_identical() {
    let request = request();
    let token = CancellationToken::new();
    let sequential = run_sequential(&request, &token).unwrap();
    let parallel = fs01_physics::sweep::run_native(&request, &token).unwrap();
    assert_identical(&sequential, &parallel);
}

#[cfg(feature = "parquet")]
#[test]
fn parquet_batch_and_file_keep_row_order_and_metrics() {
    let result = run_sequential(&request(), &CancellationToken::new()).unwrap();
    let batch = fs01_physics::sweep::parquet_batch(&result).unwrap();
    assert_eq!(batch.num_rows(), 256);
    assert_eq!(batch.num_columns(), 10 + SweepMetric::ALL.len());
    let mut output = std::io::Cursor::new(Vec::new());
    fs01_physics::sweep::write_parquet(&mut output, &result).unwrap();
    let bytes = output.into_inner();
    assert!(bytes.len() > 1024);
    assert_eq!(&bytes[..4], b"PAR1");
    assert_eq!(&bytes[bytes.len() - 4..], b"PAR1");
    let mut reader = parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder::try_new(
        bytes::Bytes::from(bytes),
    )
    .unwrap()
    .build()
    .unwrap();
    let decoded = reader.next().unwrap().unwrap();
    assert_eq!(decoded.num_rows(), 256);
    assert_eq!(decoded.schema().field(0).name(), "run_id");
    assert_eq!(decoded.schema().field(10).name(), "cplvN");
}

#[cfg(feature = "parquet")]
#[test]
fn parquet_batch_rejects_overflow_and_mismatched_axis_lengths_without_panicking() {
    let base = run_sequential(&request(), &CancellationToken::new()).unwrap();

    let mut overflow = base.clone();
    overflow.axes[0].count = usize::MAX;
    overflow.axes[1].count = 2;
    let err = fs01_physics::sweep::parquet_batch(&overflow).expect_err("overflow must fail");
    assert_eq!(err.code, "E_IO");

    let mut short_x = base.clone();
    short_x.axes[0].values.pop();
    let err = fs01_physics::sweep::parquet_batch(&short_x).expect_err("short x axis must fail");
    assert_eq!(err.code, "E_IO");

    let mut short_y = base.clone();
    short_y.axes[1].values.pop();
    let err = fs01_physics::sweep::parquet_batch(&short_y).expect_err("short y axis must fail");
    assert_eq!(err.code, "E_IO");
}

#[test]
fn captured_identity_survives_current_input_timeline_changes() {
    let mut request = request();
    let expected = SweepGrid::new(&request).unwrap();
    let source = RigConfigV3::default().to_flat_v08();
    let identity =
        SweepIdentity::new(&source, &request.base.input, request.step_hz, request.seed).unwrap();
    request.base.input.throttle = 0.25;
    request.base_input_event_seq = 1;
    let captured = SweepGrid::new_with_identity(&request, &identity).unwrap();
    assert_eq!(
        captured.experiment_config_hash,
        expected.experiment_config_hash
    );
    assert_ne!(captured.sweep_request_hash, expected.sweep_request_hash);
    assert_ne!(
        SweepGrid::new(&request).unwrap().experiment_config_hash,
        expected.experiment_config_hash
    );

    let token = CancellationToken::new();
    token.cancel();
    let result =
        fs01_physics::sweep::run_sequential_with_identity(&request, &token, &identity).unwrap();
    assert_eq!(result.status, SweepRunStatus::Cancelled);
    assert_eq!(
        result.experiment_config_hash,
        expected.experiment_config_hash
    );
    assert_eq!(result.completed_count, 0);
}

#[test]
fn sim04_sweep_brake_dist_excludes_coasting_tail_and_matches_telemetry_summary() {
    use fs01_physics::{
        config::{Regime, Venue},
        curve::{
            CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1, DriverInputChannelV1,
            ExcitationDomain, ExcitationProgramV1, PiecewiseCurveV1,
        },
        episode::{solve_episode_bundle, EpisodeSolveRequest, EpisodeTrackSpec},
    };
    use std::sync::Arc;

    let brake_curve = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.0, y: 0.0 },
            CurveKeyframeV1 { x: 0.06, y: 0.60 },
            CurveKeyframeV1 { x: 0.35, y: 0.60 },
            CurveKeyframeV1 { x: 0.50, y: 0.0 },
        ],
        segments: vec![
            CurveSegmentV1::new(CurveSegmentKind::Linear),
            CurveSegmentV1::new(CurveSegmentKind::Linear),
            CurveSegmentV1::new(CurveSegmentKind::Linear),
        ],
        clamp_outside: Some(false),
    };

    let mut prog = ExcitationProgramV1::empty(ExcitationDomain::TimeT, 0.50);
    prog.tail_duration_s = 0.0;
    prog.driver = Some(DriverInputChannelV1 {
        steer_deg: None,
        throttle: None,
        brake: Some(brake_curve),
    });

    let run_sweep_cell = |duration_s: f64| {
        let mut req = request();
        req.base.condition.venue = Venue::ProvingGround;
        req.base.condition.regime = Regime::Cruise;
        req.base.condition.speed_kph = 180.0;
        req.base.condition.speed_hold = false;
        req.base.input.program = Some(Arc::new(prog.clone()));
        req.axes[0].start = 140.0;
        req.axes[0].end = 140.0;
        req.axes[1].start = 160.0;
        req.axes[1].end = 160.0;
        req.metrics = vec![SweepMetric::BrakeDistM];
        req.duration_s = duration_s;
        req.tail_policy = TailPolicy::Preset;
        let grid = SweepGrid::new(&req).unwrap();
        let cell = execute_cell(&req, &grid, 0);
        assert_eq!(cell.status, CellStatus::Ok);
        cell.metrics[0]
    };

    let sweep_tail0 = run_sweep_cell(0.50);
    let sweep_tail1 = run_sweep_cell(1.50);
    assert!(
        sweep_tail0 > 18.0 && sweep_tail0 < 25.0,
        "realistic sweep brake_dist_m: {sweep_tail0}"
    );
    assert!(
        (sweep_tail1 - sweep_tail0).abs() < 1e-6,
        "sweep BrakeDistM must be invariant to post-release coasting tail: tail0={sweep_tail0} tail1={sweep_tail1}"
    );

    // Cross-check against EpisodeBundle ManeuverSummary computed from 84-f64 telemetry.
    let mut prog_ep = prog;
    prog_ep.tail_duration_s = 1.0;
    let base_cfg = RigConfigV3::default();
    let ep_bundle = solve_episode_bundle(&EpisodeSolveRequest {
        episode_epoch: 1,
        tracks: vec![EpisodeTrackSpec {
            id: "base".to_owned(),
            label: "base".to_owned(),
            spec: base_cfg.spec,
            setup: base_cfg.setup,
        }],
        condition: fs01_physics::config::ConditionV3 {
            venue: Venue::ProvingGround,
            regime: Regime::Cruise,
            speed_kph: 180.0,
            speed_hold: false,
            ..base_cfg.condition
        },
        program: Some(prog_ep),
        input: None,
        duration_s: None,
        step_hz: 500,
        seed: 0,
        chunk_samples: 64,
    })
    .unwrap();
    let ep_brake_dist = ep_bundle.tracks[0].summary.as_ref().unwrap().brake_dist_m;
    assert!(
        (sweep_tail1 - ep_brake_dist).abs() < 1e-6,
        "sweep BrakeDistM ({sweep_tail1}) and episode telemetry summary brake_dist_m ({ep_brake_dist}) must match identically"
    );
}
