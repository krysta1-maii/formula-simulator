use fs01_parity_cli::{dynamics_parity::verify_dynamics, physics_parity::StaticVerifyOptions};

fn options(suite: &str) -> StaticVerifyOptions {
    StaticVerifyOptions {
        golden: concat!(env!("CARGO_MANIFEST_DIR"), "/golden/v0.8.0").to_owned(),
        suite: suite.to_owned(),
        first_divergence: false,
        max_errors: 20,
    }
}

#[test]
fn directed_dynamic_golden_suites_are_real_physics_parity() {
    let report = verify_dynamics(&options("dynamics")).expect("dynamic golden package");
    println!("{}", serde_json::to_string_pretty(&report).expect("report"));
    assert_eq!(report.directed_cases, 15);
    assert_eq!(report.event_suites.len(), 15);
    assert_eq!(report.random_cases, 0);
    assert_eq!(report.status, "pass");
}

#[test]
#[ignore = "three million physics steps; run explicitly or use verify-dynamics --suite random"]
fn thousand_random_dynamic_cases_match_checkpoints_finals_and_events() {
    let report = verify_dynamics(&options("random")).expect("random golden package");
    println!("{}", serde_json::to_string_pretty(&report).expect("report"));
    assert_eq!(report.random_cases, 1000);
    assert_eq!(report.checkpoint_rows, 7000);
    assert_eq!(report.directed_cases, 0);
    assert_eq!(report.status, "pass");
}
