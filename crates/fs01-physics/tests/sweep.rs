use core::sync::atomic::{AtomicUsize, Ordering};
use fs01_physics::{
    config::{BoundaryConditionV1, PhysicsInputV1, SetupV1, VehicleSpecV1},
    curve::{
        CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1, DriverInputChannelV1, ExcitationDomain,
        ExcitationFunctionsV1, PiecewiseCurveV1, RoadHeightChannelV1, WheelDispatchMode,
    },
    episode::{solve_episode_bundle, EpisodeSolveRequest, EpisodeTrackSpec},
    replay::physics_input_hash_hex,
    sweep::{
        execute_cell, input_for_cell, run_sequential, run_sequential_with_input_hash,
        run_sequential_with_sink, CancellationToken, CellStatus, NumericSetupPath, SweepAxis,
        SweepCellEvent, SweepEventSink, SweepGrid, SweepMetric, SweepProgressEvent, SweepRequest,
        SweepResult, SweepRunStatus,
    },
};

fn request() -> SweepRequest {
    SweepRequest {
        run_id: "sweep-test".to_owned(),
        base: PhysicsInputV1::default(),
        axes: [
            SweepAxis {
                path: NumericSetupPath::TorsionRateF,
                start: 1100.0,
                end: 1900.0,
                count: 4,
            },
            SweepAxis {
                path: NumericSetupPath::TorsionRateR,
                start: 1400.0,
                end: 2200.0,
                count: 4,
            },
        ],
        metrics: SweepMetric::ALL.to_vec(),
        step_hz: 500,
        seed: 0x5eed,
    }
}

fn assert_identical(left: &SweepResult, right: &SweepResult) {
    assert_eq!(left.status, right.status);
    assert_eq!(left.cell_status, right.cell_status);
    assert_eq!(left.completed_count, right.completed_count);
    assert_eq!(left.input_hash, right.input_hash);
    assert_eq!(left.sweep_request_hash, right.sweep_request_hash);
    for (l, r) in left.metrics.iter().zip(&right.metrics) {
        assert_eq!(l.metric, r.metric);
        for (a, b) in l.values.iter().zip(&r.values) {
            assert_eq!(a.to_bits(), b.to_bits(), "metric {:?}", l.metric);
        }
    }
    for (a, b) in left.cell_trim.iter().zip(&right.cell_trim) {
        assert_eq!(a.achieved_lat_g.to_bits(), b.achieved_lat_g.to_bits());
        assert_eq!(a.max_lat_g.to_bits(), b.max_lat_g.to_bits());
        assert_eq!(a.limit_axle, b.limit_axle);
    }
}

#[test]
fn all_21_numeric_setup_paths_validate_and_apply_without_clamping() {
    assert_eq!(NumericSetupPath::ALL.len(), 21);
    let default_setup = SetupV1::f1_2026_default();
    for path in NumericSetupPath::ALL {
        let base_val = path.get(&default_setup);
        let other = if path == NumericSetupPath::TorsionRateF {
            NumericSetupPath::TorsionRateR
        } else {
            NumericSetupPath::TorsionRateF
        };
        let mut req = request();
        req.axes[0] = SweepAxis {
            path,
            start: base_val,
            end: base_val,
            count: 2,
        };
        req.axes[1] = SweepAxis {
            path: other,
            start: other.get(&default_setup),
            end: other.get(&default_setup),
            count: 2,
        };
        let grid = SweepGrid::new(&req).unwrap_or_else(|error| {
            panic!("{}: {}", path.as_str(), error.message);
        });
        assert_eq!(NumericSetupPath::from_str(path.as_str()), Some(path));
        assert_eq!(grid.axes[0].values[0].to_bits(), base_val.to_bits());
        assert_eq!(grid.axes[0].values[1].to_bits(), base_val.to_bits());
        let cell_input = input_for_cell(&req, &grid, 0).unwrap();
        assert_eq!(path.get(&cell_input.setup).to_bits(), base_val.to_bits());
    }
}

#[test]
fn row_major_endpoints_and_fixed_seed_are_stable() {
    let req = request();
    let grid = SweepGrid::new(&req).unwrap();
    assert_eq!(grid.len(), 16);
    assert_eq!(grid.sample_stride, 5);
    assert!(!grid.has_active_excitation);
    assert!(!grid.rebuilds_geometry);
    assert_eq!(grid.coordinates(2 * 4 + 3), (2, 3));
    let cell_input = input_for_cell(&req, &grid, 2 * 4 + 3).unwrap();
    assert_eq!(
        cell_input.setup.torsion_rate_f.to_bits(),
        grid.axes[0].values[2].to_bits()
    );
    assert_eq!(
        cell_input.setup.torsion_rate_r.to_bits(),
        grid.axes[1].values[3].to_bits()
    );
    assert_eq!(grid.axes[0].values[0].to_bits(), 1100.0_f64.to_bits());
    assert_eq!(grid.axes[0].values[3].to_bits(), 1900.0_f64.to_bits());
    assert_eq!(grid, SweepGrid::new(&req).unwrap());

    let mut other_seed = req;
    other_seed.seed += 1;
    let other = SweepGrid::new(&other_seed).unwrap();
    assert_ne!(grid.input_hash, other.input_hash);
    assert_ne!(grid.sweep_request_hash, other.sweep_request_hash);
}

#[test]
fn invalid_axes_metrics_steps_and_excitation_are_rejected() {
    let mut invalid = request();
    invalid.axes[0].count = 1;
    assert_eq!(
        SweepGrid::new(&invalid).unwrap_err().code,
        "E_SWEEP_INVALID"
    );
    let mut invalid = request();
    invalid.axes[0].count = 65;
    assert_eq!(
        SweepGrid::new(&invalid).unwrap_err().code,
        "E_SWEEP_INVALID"
    );
    let mut invalid = request();
    invalid.axes[0].start = f64::NAN;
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
    invalid.step_hz = 750;
    assert_eq!(
        SweepGrid::new(&invalid).unwrap_err().code,
        "E_SWEEP_INVALID"
    );
    let mut invalid = request();
    invalid.base.excitation = Some(ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: -1.0,
        road: None,
        grip: None,
        aero: None,
        driver: None,
    });
    assert_eq!(
        SweepGrid::new(&invalid).unwrap_err().code,
        "E_SWEEP_INVALID"
    );
}

#[test]
fn real_small_grid_is_repeatable_and_complete_with_settling_time() {
    let mut req = request();
    let bump = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.05, y: 0.0 },
            CurveKeyframeV1 { x: 0.25, y: 0.0 },
        ],
        segments: vec![CurveSegmentV1 {
            kind: CurveSegmentKind::Bump,
            amplitude: Some(18.0),
            cycles: None,
            freq_start: None,
            freq_end: None,
        }],
        clamp_outside: Some(false),
    };
    req.base.excitation = Some(ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: 0.3,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Left),
            corners: [Some(bump.clone()), None, Some(bump), None],
        }),
        grip: None,
        aero: None,
        driver: None,
    });
    req.axes[0].count = 2;
    req.axes[1].count = 2;
    let token = CancellationToken::new();
    let first = run_sequential(&req, &token).unwrap();
    let second = run_sequential(&req, &token).unwrap();
    assert_identical(&first, &second);
    assert_eq!(first.status, SweepRunStatus::Completed);
    assert_eq!(first.completed_count, 4);
    assert!(first
        .cell_status
        .iter()
        .all(|status| *status == CellStatus::Ok as u16));
    assert!(first
        .metrics
        .iter()
        .all(|series| series.values.iter().all(|value| value.is_finite())));
    let settling_series = first
        .metrics
        .iter()
        .find(|s| s.metric == SweepMetric::SettlingTimeS)
        .expect("settlingTimeS metric");
    assert!(settling_series.values.iter().all(|&v| v > 0.0 && v <= 5.0));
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
fn infeasible_trim_and_geometry_cells_are_reported_as_trim_status() {
    let mut req = request();
    req.base.boundary.speed_kph = 220.0;
    req.base.boundary.target_lat_g = 5.5;
    let grid = SweepGrid::new(&req).unwrap();
    let cell = execute_cell(&req, &grid, 0);
    assert_eq!(cell.status, CellStatus::Trim);
    assert!(cell.metrics.iter().all(|value| value.is_nan()));
    assert!(cell.trim.max_lat_g.is_finite());

    let mut geom_req = request();
    geom_req.axes[0] = SweepAxis {
        path: NumericSetupPath::RodLengthDeltaMmF,
        start: 0.0,
        end: 250.0,
        count: 2,
    };
    geom_req.axes[1].count = 2;
    let geom_grid = SweepGrid::new(&geom_req).unwrap();
    assert!(geom_grid.rebuilds_geometry);
    let ok_cell = execute_cell(&geom_req, &geom_grid, 0);
    let bad_cell = execute_cell(&geom_req, &geom_grid, 2);
    assert_eq!(ok_cell.status, CellStatus::Ok);
    assert_eq!(bad_cell.status, CellStatus::Trim);
}

#[cfg(feature = "rayon")]
#[test]
fn rayon_and_sequential_small_grid_are_bit_identical() {
    let req = request();
    let token = CancellationToken::new();
    let sequential = run_sequential(&req, &token).unwrap();
    let parallel = fs01_physics::sweep::run_native(&req, &token).unwrap();
    assert_identical(&sequential, &parallel);
}

#[cfg(feature = "parquet")]
#[test]
fn parquet_batch_and_file_keep_row_order_and_metrics() {
    let result = run_sequential(&request(), &CancellationToken::new()).unwrap();
    let batch = fs01_physics::sweep::parquet_batch(&result).unwrap();
    assert_eq!(batch.num_rows(), 16);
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
    assert_eq!(decoded.num_rows(), 16);
    assert_eq!(decoded.schema().field(0).name(), "run_id");
    assert_eq!(decoded.schema().field(10).name(), "cplvN");
    assert_eq!(decoded.schema().field(21).name(), "settlingTimeS");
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
fn expected_input_hash_guard_accepts_match_and_rejects_mismatch() {
    let req = request();
    let expected = physics_input_hash_hex(&req.base, req.step_hz, req.seed).unwrap();
    let token = CancellationToken::new();
    token.cancel();
    let ok = run_sequential_with_input_hash(&req, &token, Some(&expected)).unwrap();
    assert_eq!(ok.status, SweepRunStatus::Cancelled);
    assert_eq!(ok.input_hash, expected);
    assert_eq!(ok.completed_count, 0);

    let err = SweepGrid::new_with_input_hash(&req, Some(&"0".repeat(64))).unwrap_err();
    assert_eq!(err.code, "E_SWEEP_INVALID");
}

#[test]
fn sim04_sweep_brake_dist_excludes_coasting_tail_and_matches_telemetry_summary() {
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

    let exc = ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: 0.50,
        road: None,
        grip: None,
        aero: None,
        driver: Some(DriverInputChannelV1 {
            steer_deg: None,
            throttle: None,
            brake: Some(brake_curve),
        }),
    };

    let boundary = BoundaryConditionV1 {
        speed_kph: 180.0,
        speed_hold: false,
        ..BoundaryConditionV1::default()
    };

    let mut req = request();
    req.base.boundary = boundary;
    req.base.excitation = Some(exc.clone());
    req.axes[0] = SweepAxis {
        path: NumericSetupPath::TorsionRateF,
        start: req.base.setup.torsion_rate_f,
        end: req.base.setup.torsion_rate_f,
        count: 2,
    };
    req.axes[1] = SweepAxis {
        path: NumericSetupPath::TorsionRateR,
        start: req.base.setup.torsion_rate_r,
        end: req.base.setup.torsion_rate_r,
        count: 2,
    };
    req.metrics = vec![SweepMetric::BrakeDistM];
    let grid = SweepGrid::new(&req).unwrap();
    let cell = execute_cell(&req, &grid, 0);
    assert_eq!(cell.status, CellStatus::Ok);
    let sweep_brake_dist = cell.metrics[0];
    assert!(
        sweep_brake_dist > 18.0 && sweep_brake_dist < 26.0,
        "realistic sweep brake_dist_m: {sweep_brake_dist}"
    );

    let ep_bundle = solve_episode_bundle(&EpisodeSolveRequest {
        episode_epoch: 1,
        tracks: vec![EpisodeTrackSpec {
            id: "base".to_owned(),
            label: "base".to_owned(),
            vehicle: VehicleSpecV1::f1_2026_default(),
            setup: SetupV1::f1_2026_default(),
        }],
        boundary,
        excitation: Some(exc),
        driver: fs01_physics::config::DriverSpecV1::f1_2026_default(),
        step_hz: 500,
        seed: 0,
        chunk_samples: 64,
    })
    .unwrap();
    let ep_brake_dist = ep_bundle.tracks[0].summary.as_ref().unwrap().brake_dist_m;
    assert!(
        (sweep_brake_dist - ep_brake_dist).abs() < 1e-6,
        "sweep BrakeDistM ({sweep_brake_dist}) and episode summary ({ep_brake_dist}) must match"
    );
}
