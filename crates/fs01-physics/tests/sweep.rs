use core::sync::atomic::{AtomicUsize, Ordering};
use fs01_physics::{
    config::{BoundaryConditionV1, DriverModeV1, PhysicsInputV1, SetupV1, VehicleSpecV1},
    curve::{
        CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1, DriverInputChannelV1, ExcitationDomain,
        ExcitationFunctionsV1, PiecewiseCurveV1, RoadHeightChannelV1, WheelDispatchMode,
    },
    episode::{solve_episode_bundle, EpisodeSolveRequest, EpisodeTrackSpec},
    replay::physics_input_hash_hex,
    sweep::{
        execute_cell, input_for_cell, run_sequential, run_sequential_with_input_hash,
        run_sequential_with_sink, CancellationToken, CellStatus, NumericSetupPath, SweepAxis,
        SweepCellEvent, SweepCellOutcome, SweepEventSink, SweepGrid, SweepMetric,
        SweepParquetManifestV1, SweepProgressEvent, SweepRequest, SweepResult, SweepRunStatus,
        SWEEP_CELL_OUTCOME_PENDING, SWEEP_PARQUET_MANIFEST_KEY,
    },
    PROTOCOL_VERSION,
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
    assert_eq!(left.cell_outcome, right.cell_outcome);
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
    assert_eq!(result.cell_outcome[0], SweepCellOutcome::Settled.code());
    assert!(result.cell_status[1..]
        .iter()
        .all(|status| *status == CellStatus::Cancelled as u16));
    assert!(result.cell_outcome[1..]
        .iter()
        .all(|outcome| *outcome == SWEEP_CELL_OUTCOME_PENDING));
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
    assert_eq!(cell.outcome, SweepCellOutcome::TrimUnreachable);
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
    assert_eq!(ok_cell.outcome, SweepCellOutcome::Settled);
    assert_eq!(bad_cell.status, CellStatus::Trim);
    assert_eq!(bad_cell.outcome, SweepCellOutcome::PlantInfeasible);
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
    assert_eq!(batch.num_columns(), 12 + SweepMetric::ALL.len());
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
    assert_eq!(decoded.schema().field(10).name(), "outcome");
    assert_eq!(decoded.schema().field(11).name(), "outcome_code");
    assert_eq!(decoded.schema().field(12).name(), "cplvN");
    assert_eq!(decoded.schema().field(20).name(), "trimLatGAbs");
    assert_eq!(decoded.schema().field(23).name(), "settlingTimeS");
    assert_eq!(decoded.schema().field(24).name(), "peakSteerCorrectionDeg");
    assert_eq!(decoded.schema().field(25).name(), "peakLateralDriftM");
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

#[test]
fn modal_hammer_departed_and_unsettled_cells_report_lossless_outcome_and_nan_settling_time() {
    let hammer_bump = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.0, y: 0.0 },
            CurveKeyframeV1 { x: 0.15, y: 0.0 },
            CurveKeyframeV1 { x: 0.30, y: 0.0 },
            CurveKeyframeV1 { x: 1.50, y: 0.0 },
        ],
        segments: vec![
            CurveSegmentV1::new(CurveSegmentKind::Linear),
            CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(22.0),
                cycles: None,
                freq_start: None,
                freq_end: None,
            },
            CurveSegmentV1::new(CurveSegmentKind::Linear),
        ],
        clamp_outside: Some(true),
    };
    let hammer_exc = ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: 1.5,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::All),
            corners: [
                Some(hammer_bump.clone()),
                Some(hammer_bump.clone()),
                Some(hammer_bump.clone()),
                Some(hammer_bump),
            ],
        }),
        grip: None,
        aero: None,
        driver: None,
    };
    let mut dep_req = request();
    dep_req.run_id = "modal-hammer-departed".to_owned();
    dep_req.base.boundary = BoundaryConditionV1 {
        speed_kph: 240.0,
        target_lat_g: 2.6,
        speed_hold: true,
        ..BoundaryConditionV1::default()
    };
    dep_req.base.setup.aero_balance = 51.0;
    dep_req.base.setup.front_weight_pct = 49.0;
    dep_req.base.setup.arb_rate_r = 800.0;
    dep_req.base.setup.damper_rate_f = 400.0;
    dep_req.base.setup.damper_rate_r = 400.0;
    dep_req.base.excitation = Some(hammer_exc);
    dep_req.axes = [
        SweepAxis {
            path: NumericSetupPath::TorsionRateF,
            start: 1500.0,
            end: 1900.0,
            count: 2,
        },
        SweepAxis {
            path: NumericSetupPath::TorsionRateR,
            start: 1600.0,
            end: 2000.0,
            count: 2,
        },
    ];
    dep_req.metrics = vec![
        SweepMetric::CplvN,
        SweepMetric::TrimLatGAbs,
        SweepMetric::SettlingTimeS,
        SweepMetric::PeakSteerCorrectionDeg,
        SweepMetric::PeakLateralDriftM,
    ];
    let dep_grid = SweepGrid::new(&dep_req).unwrap();
    let dep_cell = execute_cell(&dep_req, &dep_grid, 0);
    assert_eq!(
        (dep_cell.status, dep_cell.outcome),
        (CellStatus::Ok, SweepCellOutcome::DepartedCutoff)
    );
    assert!(
        dep_cell.metrics[2].is_nan(),
        "departed cell settlingTimeS must be NaN, never 5.0; got {}",
        dep_cell.metrics[2]
    );
    assert!(dep_cell.metrics[0].is_finite());
    assert!((dep_cell.metrics[1] - 2.6).abs() < 1e-6);

    let mild_bump = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.1, y: 0.0 },
            CurveKeyframeV1 { x: 0.4, y: 0.0 },
        ],
        segments: vec![CurveSegmentV1 {
            kind: CurveSegmentKind::Bump,
            amplitude: Some(12.0),
            cycles: None,
            freq_start: None,
            freq_end: None,
        }],
        clamp_outside: Some(false),
    };
    let mut unsettled_req = request();
    unsettled_req.run_id = "modal-hammer-unsettled".to_owned();
    unsettled_req.base.setup.torsion_rate_f = 950.0;
    unsettled_req.base.setup.torsion_rate_r = 1100.0;
    unsettled_req.base.setup.damper_rate_f = 15.0;
    unsettled_req.base.setup.damper_rate_r = 18.0;
    unsettled_req.base.excitation = Some(ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: 0.5,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::All),
            corners: [
                Some(mild_bump.clone()),
                Some(mild_bump.clone()),
                Some(mild_bump.clone()),
                Some(mild_bump),
            ],
        }),
        grip: None,
        aero: None,
        driver: None,
    });
    unsettled_req.axes = [
        SweepAxis {
            path: NumericSetupPath::DamperRateF,
            start: 15.0,
            end: 15.0,
            count: 2,
        },
        SweepAxis {
            path: NumericSetupPath::DamperRateR,
            start: 18.0,
            end: 18.0,
            count: 2,
        },
    ];
    unsettled_req.metrics = vec![SweepMetric::CplvN, SweepMetric::SettlingTimeS];
    let unsettled_grid = SweepGrid::new(&unsettled_req).unwrap();
    let unsettled_cell = execute_cell(&unsettled_req, &unsettled_grid, 0);
    assert_eq!(unsettled_cell.status, CellStatus::Ok);
    assert_eq!(unsettled_cell.outcome, SweepCellOutcome::UnsettledTailCap);
    assert!(
        unsettled_cell.metrics[1].is_nan(),
        "unsettled cell settlingTimeS must be NaN, never 5.0; got {}",
        unsettled_cell.metrics[1]
    );
    assert!(unsettled_cell.metrics[0].is_finite());
}

#[test]
fn driver_c1_sweep_metrics_match_episode_summary_peaks() {
    let bump = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 8.0, y: 0.0 },
            CurveKeyframeV1 { x: 11.0, y: 0.0 },
        ],
        segments: vec![CurveSegmentV1 {
            kind: CurveSegmentKind::Bump,
            amplitude: Some(25.0),
            cycles: None,
            freq_start: None,
            freq_end: None,
        }],
        clamp_outside: Some(false),
    };
    let exc = ExcitationFunctionsV1 {
        domain: ExcitationDomain::DistanceX,
        span: 25.0,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Left),
            corners: [Some(bump.clone()), None, Some(bump), None],
        }),
        grip: None,
        aero: None,
        driver: None,
    };
    let boundary = BoundaryConditionV1 {
        speed_kph: 200.0,
        target_lat_g: 1.8,
        speed_hold: true,
        ..BoundaryConditionV1::default()
    };
    let mut req = request();
    req.base.boundary = boundary;
    req.base.excitation = Some(exc.clone());
    req.base.driver.mode = DriverModeV1::F1Benchmark;
    req.axes = [
        SweepAxis {
            path: NumericSetupPath::TorsionRateF,
            start: req.base.setup.torsion_rate_f,
            end: req.base.setup.torsion_rate_f,
            count: 2,
        },
        SweepAxis {
            path: NumericSetupPath::TorsionRateR,
            start: req.base.setup.torsion_rate_r,
            end: req.base.setup.torsion_rate_r,
            count: 2,
        },
    ];
    req.metrics = vec![
        SweepMetric::TrimLatGAbs,
        SweepMetric::PeakSteerCorrectionDeg,
        SweepMetric::PeakLateralDriftM,
    ];
    let grid = SweepGrid::new(&req).unwrap();
    let cell = execute_cell(&req, &grid, 0);
    assert_eq!(cell.status, CellStatus::Ok);
    assert_eq!(cell.outcome, SweepCellOutcome::Settled);
    assert!((cell.metrics[0] - 1.8).abs() < 1e-6);
    assert!(cell.metrics[1] > 0.05);
    assert!(cell.metrics[2] > 0.0);

    let ep = solve_episode_bundle(&EpisodeSolveRequest {
        episode_epoch: 1,
        tracks: vec![EpisodeTrackSpec {
            id: "base".to_owned(),
            label: "Base".to_owned(),
            vehicle: VehicleSpecV1::f1_2026_default(),
            setup: SetupV1::f1_2026_default(),
        }],
        boundary,
        excitation: Some(exc),
        driver: req.base.driver,
        step_hz: 500,
        seed: 0,
        chunk_samples: 64,
    })
    .unwrap();
    let summary = ep.tracks[0].summary.as_ref().unwrap();
    assert!((cell.metrics[1] - summary.peak_steer_correction_deg).abs() < 1e-6);
    assert!((cell.metrics[2] - summary.peak_lateral_drift_m).abs() < 1e-6);
}

#[cfg(feature = "parquet")]
#[test]
fn parquet_manifest_enables_standalone_three_cell_recomputation() {
    use arrow_array::{Array, Float64Array, StringArray, UInt16Array, UInt8Array};
    use parquet::arrow::arrow_reader::ParquetRecordBatchReaderBuilder;
    use parquet::file::reader::{FileReader, SerializedFileReader};

    let bump = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.05, y: 0.0 },
            CurveKeyframeV1 { x: 0.25, y: 0.0 },
        ],
        segments: vec![CurveSegmentV1 {
            kind: CurveSegmentKind::Bump,
            amplitude: Some(16.0),
            cycles: None,
            freq_start: None,
            freq_end: None,
        }],
        clamp_outside: Some(false),
    };
    let mut base = PhysicsInputV1::f1_2026_default();
    base.boundary = BoundaryConditionV1 {
        speed_kph: 160.0,
        target_lat_g: 1.2,
        speed_hold: true,
        ..BoundaryConditionV1::default()
    };
    base.driver.mode = DriverModeV1::F1Benchmark;
    base.excitation = Some(ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: 0.35,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Left),
            corners: [Some(bump.clone()), None, Some(bump), None],
        }),
        grip: None,
        aero: None,
        driver: None,
    });
    let original_req = SweepRequest {
        run_id: "standalone-parquet-recompute".to_owned(),
        base,
        axes: [
            SweepAxis {
                path: NumericSetupPath::DamperRateF,
                start: 15.0,
                end: 4500.0,
                count: 3,
            },
            SweepAxis {
                path: NumericSetupPath::TorsionRateR,
                start: 1200.0,
                end: 2400.0,
                count: 3,
            },
        ],
        metrics: SweepMetric::ALL.to_vec(),
        step_hz: 500,
        seed: 98765,
    };
    let exported_bytes = {
        let result = run_sequential(&original_req, &CancellationToken::new()).unwrap();
        assert_eq!(result.status, SweepRunStatus::Completed);
        let mut cursor = std::io::Cursor::new(Vec::new());
        fs01_physics::sweep::write_parquet(&mut cursor, &result).unwrap();
        cursor.into_inner()
    };

    let raw_bytes = bytes::Bytes::from(exported_bytes);
    let file_reader = SerializedFileReader::new(raw_bytes.clone()).unwrap();
    let kv_list = file_reader
        .metadata()
        .file_metadata()
        .key_value_metadata()
        .expect("parquet key_value_metadata must exist");
    let manifest_raw = kv_list
        .iter()
        .find(|kv| kv.key == SWEEP_PARQUET_MANIFEST_KEY)
        .and_then(|kv| kv.value.as_deref())
        .expect("fs01.sweep_manifest.v1 metadata key must exist");
    let manifest: SweepParquetManifestV1 =
        serde_json::from_str(manifest_raw).expect("manifest json parses");
    assert_eq!(manifest.schema_version, 1);
    assert_eq!(manifest.app_version, env!("CARGO_PKG_VERSION"));
    assert_eq!(manifest.protocol_version, PROTOCOL_VERSION);
    assert_eq!(manifest.driver, manifest.base_input.driver);
    assert_eq!(manifest.metrics, SweepMetric::ALL.to_vec());

    let reconstructed_req = manifest.to_sweep_request();
    let reconstructed_grid =
        SweepGrid::new_with_input_hash(&reconstructed_req, Some(&manifest.input_hash)).unwrap();
    assert_eq!(
        reconstructed_grid.sweep_request_hash,
        manifest.sweep_request_hash
    );

    let mut batch_reader = ParquetRecordBatchReaderBuilder::try_new(raw_bytes)
        .unwrap()
        .build()
        .unwrap();
    let batch = batch_reader.next().unwrap().unwrap();
    let status_col = batch
        .column_by_name("status")
        .unwrap()
        .as_any()
        .downcast_ref::<UInt16Array>()
        .unwrap();
    let outcome_col = batch
        .column_by_name("outcome")
        .unwrap()
        .as_any()
        .downcast_ref::<StringArray>()
        .unwrap();
    let outcome_code_col = batch
        .column_by_name("outcome_code")
        .unwrap()
        .as_any()
        .downcast_ref::<UInt8Array>()
        .unwrap();

    let nx = manifest.x_axis.count;
    let ny = manifest.y_axis.count;
    let probe_cells = [
        0_usize,
        (nx / 2) * ny + (ny / 2),
        (nx - 1) * ny + (ny - 1),
    ];
    for cell_idx in probe_cells {
        let recomputed = execute_cell(&reconstructed_req, &reconstructed_grid, cell_idx);
        assert_eq!(status_col.value(cell_idx), recomputed.status as u16);
        assert_eq!(outcome_code_col.value(cell_idx), recomputed.outcome.code());
        assert_eq!(outcome_col.value(cell_idx), recomputed.outcome.as_str());
        for (m_idx, metric) in manifest.metrics.iter().enumerate() {
            let col = batch
                .column_by_name(metric.as_str())
                .unwrap()
                .as_any()
                .downcast_ref::<Float64Array>()
                .unwrap();
            let expected = recomputed.metrics[m_idx];
            if expected.is_finite() {
                assert!(!col.is_null(cell_idx));
                assert_eq!(
                    col.value(cell_idx).to_bits(),
                    expected.to_bits(),
                    "cell {cell_idx} metric {} mismatch",
                    metric.as_str()
                );
            } else {
                assert!(
                    col.is_null(cell_idx),
                    "non-finite cell {cell_idx} metric {} must be NULL in Parquet",
                    metric.as_str()
                );
            }
        }
    }
}
