use fs01_parity_cli::sweep_parity;
use fs01_physics::sweep::SweepGrid;

#[test]
fn public_verify_runs_real_sequential_native_and_parquet_work() {
    let report = sweep_parity::verify().expect("sweep verification");
    assert_eq!(report.status, "pass");
    assert_eq!(report.numeric_setup_paths, 21);
    assert_eq!(report.cells, 256);
}

#[test]
fn public_benchmark_request_has_exact_frozen_workload() {
    let request = sweep_parity::benchmark_request();
    let grid = SweepGrid::new(&request).unwrap();
    assert_eq!(grid.len(), 1024);
    assert_eq!(grid.sample_stride, 5);
    assert!(grid.has_active_excitation);
}

#[test]
#[ignore = "runs full 1024-cell sweep benchmark"]
fn public_benchmark_runs_full_workload() {
    let report = sweep_parity::benchmark().expect("full sweep benchmark");
    assert_eq!(report.completed_count, 1024);
    println!("{}", serde_json::to_string(&report).unwrap());
}
