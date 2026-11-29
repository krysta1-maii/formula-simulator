mod common;

use common::{
    basic_table, infinity, nan, null, number, resign, special_table, write_json, write_package,
    write_package_with_json, TestDirectory,
};
use fs01_parity_cli::package::GoldenPackage;
use fs01_parity_cli::table::{decode, ValueClass};
use fs01_parity_cli::{canonical, run_with_status, CommandOutput};
use serde_json::{json, Value};
use std::fs;
use std::path::Path;
use std::process::Command;

fn verify(expected: &Path, actual: &Path, extra: &[&str]) -> Result<CommandOutput, String> {
    let mut args = vec![
        "verify".to_owned(),
        "--expected".to_owned(),
        expected.display().to_string(),
        "--actual".to_owned(),
        actual.display().to_string(),
    ];
    args.extend(extra.iter().map(|value| (*value).to_owned()));
    run_with_status(args)
}

fn report(output: &CommandOutput) -> Value {
    serde_json::from_str(&output.text).expect("JSON report")
}

#[test]
fn normal_package_read_and_inspect_report_coverage() {
    let root = TestDirectory::new();
    write_package(root.path(), &[basic_table(&[1.0, 2.0])]);
    let package = GoldenPackage::load(root.path()).expect("valid package");
    assert_eq!(package.tables.len(), 1);
    let table = &package.tables["static/sample.fsgv"];
    assert_eq!(table.rows, 2);
    assert_eq!(table.columns.len(), 4);
    assert_eq!(table.cell(1, 2).number(), Some(2.0));

    let output = run_with_status([
        "inspect".to_owned(),
        "--golden".to_owned(),
        root.path().display().to_string(),
    ])
    .expect("inspect");
    assert_eq!(output.exit_code, 0);
    let json = report(&output);
    assert_eq!(json["status"], "pass");
    assert_eq!(json["tables"], 1);
    assert_eq!(json["rows"], 2);
    assert_eq!(json["values"], 8);
    assert_eq!(json["manifestCoverage"]["tables"], 1);
    assert_eq!(json["suites"][0]["suite"], "static");
}

#[test]
fn hash_row_column_and_tag_corruption_are_rejected() {
    let root = TestDirectory::new();
    write_package(root.path(), &[basic_table(&[1.0])]);
    let path = root.path().join("static/sample.fsgv");
    let original = fs::read(&path).expect("table bytes");

    let mut bad_columns = original.clone();
    bad_columns[24..28].copy_from_slice(&0_u32.to_le_bytes());
    assert!(decode("static/sample.fsgv", &bad_columns)
        .expect_err("zero columns")
        .contains("no columns"));

    let mut bad_rows = original.clone();
    bad_rows[16..24].copy_from_slice(&0_u64.to_le_bytes());
    assert!(decode("static/sample.fsgv", &bad_rows)
        .expect_err("wrong rows")
        .contains("table length"));

    let special = common::encode_table(&special_table(&[nan()]));
    let mut bad_tag = special;
    let last = bad_tag.len() - 1;
    bad_tag[last] = 9;
    assert!(decode("unit/encoding.fsgv", &bad_tag)
        .expect_err("bad tag")
        .contains("unknown tag"));

    fs::write(&path, original).expect("restore table");
    let mut bytes = fs::read(&path).expect("table bytes");
    let last = bytes.len() - 1;
    bytes[last] ^= 1;
    fs::write(&path, bytes).expect("corrupt table");
    assert!(GoldenPackage::load(root.path())
        .expect_err("hash mismatch")
        .contains("SHA-256 mismatch"));
}

#[test]
fn manifest_row_count_and_noncanonical_json_are_checked_after_hashing() {
    let root = TestDirectory::new();
    write_package(root.path(), &[basic_table(&[1.0])]);
    let manifest_path = root.path().join("manifest.json");
    let mut manifest: Value = serde_json::from_slice(&fs::read(&manifest_path).expect("manifest"))
        .expect("manifest JSON");
    manifest["tables"][0]["rows"] = Value::from(2);
    fs::write(
        &manifest_path,
        format!("{}\n", canonical::stringify(&manifest).expect("canonical")),
    )
    .expect("write manifest");
    resign(root.path());
    assert!(GoldenPackage::load(root.path())
        .expect_err("row mismatch")
        .contains("row/column mismatch"));

    fs::write(&manifest_path, b"{\"format\":\"fs01-golden\"}\n").expect("replace manifest");
    resign(root.path());
    assert!(GoldenPackage::load(root.path())
        .expect_err("incomplete manifest")
        .contains("invalid manifest"));
}

#[test]
fn special_values_match_only_by_class_and_negative_zero_is_significant() {
    let expected = TestDirectory::new();
    let identical = TestDirectory::new();
    let changed = TestDirectory::new();
    let cells = [number(-0.0), nan(), infinity(true), infinity(false), null()];
    write_package(expected.path(), &[special_table(&cells)]);
    write_package(identical.path(), &[special_table(&cells)]);
    let output = verify(
        expected.path(),
        identical.path(),
        &["--transport-self-check"],
    )
    .expect("compare");
    assert_eq!(output.exit_code, 0, "{}", output.text);

    let changed_cells = [
        number(0.0),
        number(0.0),
        infinity(true),
        infinity(false),
        nan(),
    ];
    write_package(changed.path(), &[special_table(&changed_cells)]);
    let output = verify(expected.path(), changed.path(), &[]).expect("compare");
    assert_eq!(output.exit_code, 1);
    let json = report(&output);
    assert_eq!(json["fieldDivergences"], 3);
    assert_eq!(json["errors"][0]["reasons"][0], "negative_zero_mismatch");
    assert_eq!(json["errors"][0]["expectedValueClass"], "negative_zero");
    assert_eq!(json["errors"][1]["expectedValueClass"], "nan");
    assert_eq!(json["errors"][1]["actualValueClass"], "finite");
    assert_eq!(json["errors"][2]["expectedValueClass"], "null");
    assert_eq!(json["errors"][2]["actualValueClass"], "nan");
}

#[test]
fn non_finite_values_require_schema_permission() {
    let mut table = special_table(&[nan()]);
    table.columns[0]["allowNonFinite"] = Value::Bool(false);
    let bytes = common::encode_table(&table);
    assert!(decode("unit/encoding.fsgv", &bytes)
        .expect_err("forbidden NaN")
        .contains("invalid NaN"));
    assert_eq!(
        decode(
            "unit/encoding.fsgv",
            &common::encode_table(&special_table(&[number(-0.0)]))
        )
        .expect("negative zero")
        .cell(0, 0)
        .class(),
        ValueClass::NegativeZero
    );
}

#[test]
fn absolute_error_is_the_gate_and_relative_error_is_diagnostic() {
    let expected = TestDirectory::new();
    let actual = TestDirectory::new();
    write_package(expected.path(), &[basic_table(&[1e12, 2.0, 4.0])]);
    write_package(actual.path(), &[basic_table(&[1e12 + 1.0, 2.5, 5.0])]);
    let output = verify(expected.path(), actual.path(), &["--max-errors", "1"]).expect("compare");
    assert_eq!(output.exit_code, 1);
    let json = report(&output);
    assert_eq!(json["fieldDivergences"], 3);
    assert_eq!(json["errors"].as_array().expect("errors").len(), 1);
    assert_eq!(json["truncated"], true);
    assert_eq!(json["errors"][0]["absError"], 1.0);
    assert_eq!(json["errors"][0]["relError"], 1e-12);
    assert_eq!(json["errors"][0]["tolerance"]["gate"], "absolute");
    assert_eq!(
        json["errors"][0]["reasons"][0],
        "absolute_tolerance_exceeded"
    );
    let summary = json["summaries"]
        .as_array()
        .expect("summaries")
        .iter()
        .find(|summary| summary["path"] == "/sample/value")
        .expect("value summary");
    assert_eq!(summary["maxAbs"], 1.0);
    assert_eq!(summary["maxRel"], 0.25);
    assert_eq!(summary["worstAbs"]["row"], 0);
    assert_eq!(summary["worstRel"]["row"], 1);
}

#[test]
fn case_filter_first_divergence_and_determinism_are_useful() {
    let expected = TestDirectory::new();
    let actual = TestDirectory::new();
    write_package(expected.path(), &[basic_table(&[1.0, 2.0, 3.0])]);
    write_package(actual.path(), &[basic_table(&[2.0, 2.5, 4.0])]);

    let output = verify(expected.path(), actual.path(), &["--case", "1"]).expect("case");
    let json = report(&output);
    assert_eq!(json["compared"], 4);
    assert_eq!(json["fieldDivergences"], 1);
    assert_eq!(json["errors"][0]["case"], "1");
    assert_eq!(json["errors"][0]["row"], 1);
    assert_eq!(json["errors"][0]["step"], 1);

    let first =
        verify(expected.path(), actual.path(), &["--first-divergence"]).expect("first divergence");
    let first_json = report(&first);
    assert_eq!(first_json["fieldDivergences"], 1);
    assert_eq!(first_json["firstDivergence"]["row"], 0);
    assert_eq!(first_json["firstDivergence"]["path"], "/sample/value");
    assert_eq!(first_json["complete"], false);
    let repeated = verify(expected.path(), actual.path(), &["--first-divergence"]).expect("repeat");
    assert_eq!(first.text, repeated.text);
}

#[test]
fn unit_and_path_mismatches_fail_even_when_bits_match() {
    let expected = TestDirectory::new();
    let wrong_unit = TestDirectory::new();
    write_package(expected.path(), &[basic_table(&[1.0])]);
    let mut unit_table = basic_table(&[1.0]);
    unit_table.columns[2]["unit"] = Value::String("mm".to_owned());
    write_package(wrong_unit.path(), &[unit_table]);
    let output = verify(expected.path(), wrong_unit.path(), &[]).expect("unit compare");
    let json = report(&output);
    assert_eq!(output.exit_code, 1);
    assert_eq!(json["errors"][0]["reasons"][0], "unit_mismatch");
    assert_eq!(json["errors"][0]["absError"], 0.0);

    let wrong_path = TestDirectory::new();
    let mut path_table = basic_table(&[1.0]);
    path_table.columns[2]["path"] = Value::String("/sample/other".to_owned());
    write_package(wrong_path.path(), &[path_table]);
    let output = verify(expected.path(), wrong_path.path(), &[]).expect("path compare");
    let json = report(&output);
    assert_eq!(output.exit_code, 1);
    assert_eq!(json["errors"][0]["reasons"][0], "missing_column");
    assert!(json["structuralErrors"][0]["reason"] == "unexpected_column");
}

#[test]
fn missing_actual_is_rejected_by_the_real_binary() {
    let expected = TestDirectory::new();
    write_package(expected.path(), &[basic_table(&[1.0])]);
    let output = Command::new(env!("CARGO_BIN_EXE_fs01-parity-cli"))
        .args([
            "verify",
            "--expected",
            expected.path().to_str().expect("path"),
        ])
        .output()
        .expect("run CLI");
    assert_eq!(output.status.code(), Some(2));
    assert!(String::from_utf8(output.stderr)
        .expect("stderr")
        .contains("explicit --actual"));
}

#[test]
fn same_golden_self_check_is_explicitly_transport_only() {
    let root = TestDirectory::new();
    write_package(root.path(), &[basic_table(&[1.0, 2.0])]);
    let path = root.path().to_str().expect("path");
    let rejected = Command::new(env!("CARGO_BIN_EXE_fs01-parity-cli"))
        .args(["verify", "--expected", path, "--actual", path])
        .output()
        .expect("run CLI");
    assert_eq!(rejected.status.code(), Some(2));
    assert!(String::from_utf8(rejected.stderr)
        .expect("stderr")
        .contains("--transport-self-check"));

    let output = verify(root.path(), root.path(), &["--transport-self-check"]).expect("self-check");
    assert_eq!(output.exit_code, 0, "{}", output.text);
    let json = report(&output);
    assert_eq!(json["mode"], "transport_self_check");
    assert_eq!(json["transportSelfCheck"], true);
    assert_eq!(json["physicsParity"], "not_evaluated");
    assert_eq!(json["status"], "pass");
    assert_eq!(json["divergences"], 0);

    let copy = TestDirectory::new();
    write_package(copy.path(), &[basic_table(&[1.0, 2.0])]);
    let copied = verify(root.path(), copy.path(), &[]).expect_err("copied golden is not physics");
    assert!(copied.contains("identical golden content"));
    let copied_check = verify(root.path(), copy.path(), &["--transport-self-check"])
        .expect("copied transport self-check");
    assert_eq!(copied_check.exit_code, 0);
    assert_eq!(report(&copied_check)["physicsParity"], "not_evaluated");
}

#[test]
fn cases_events_and_manifest_differences_block_physics_parity() {
    let expected = TestDirectory::new();
    let cases = json!({"cases": [{"caseIndex": 0, "source": {"mass": 800}}]});
    let events = json!({"events": [{"step": 0, "mode": "HOLD"}]});
    let documents = [
        ("static/cases.json", cases.clone()),
        ("dynamics/events.json", events.clone()),
    ];
    write_package_with_json(expected.path(), &[basic_table(&[1.0, 2.0])], &documents);

    let mut changed_cases = cases;
    changed_cases["cases"][0]["source"]["mass"] = Value::from(801);
    let mut changed_events = events;
    changed_events["events"][0]["mode"] = Value::String("SLIP".to_owned());
    let mut changed_manifest: Value =
        serde_json::from_slice(&fs::read(expected.path().join("manifest.json")).expect("manifest"))
            .expect("manifest JSON");
    changed_manifest["coverage"]["tables"] = Value::from(2);

    for (file, changed, pointer) in [
        ("static/cases.json", changed_cases, "/cases/0/source/mass"),
        ("dynamics/events.json", changed_events, "/events/0/mode"),
        ("manifest.json", changed_manifest, "/coverage/tables"),
    ] {
        let actual = TestDirectory::new();
        write_package_with_json(actual.path(), &[basic_table(&[1.0, 2.0])], &documents);
        write_json(actual.path(), file, &changed);
        let output = verify(expected.path(), actual.path(), &[]).expect("compare JSON");
        assert_eq!(output.exit_code, 1);
        let json = report(&output);
        assert_eq!(json["fieldDivergences"], 0);
        assert_eq!(json["jsonDivergences"], 1);
        assert_eq!(json["physicsParity"], "fail");
        assert_eq!(json["jsonErrors"][0]["file"], file);
        assert_eq!(json["jsonErrors"][0]["jsonPath"], pointer);
        assert_eq!(json["jsonErrors"][0]["reason"], "json_value_mismatch");
    }
}

#[test]
fn missing_and_extra_json_files_are_structured_divergences() {
    let with_json = TestDirectory::new();
    let without_json = TestDirectory::new();
    let documents = [("static/cases.json", json!({"cases": [{"id": "level"}]}))];
    write_package_with_json(with_json.path(), &[basic_table(&[1.0])], &documents);
    write_package(without_json.path(), &[basic_table(&[1.0])]);

    let missing = verify(with_json.path(), without_json.path(), &[]).expect("missing JSON");
    let missing = report(&missing);
    assert_eq!(missing["status"], "fail");
    assert_eq!(missing["jsonErrors"][0]["reason"], "missing_json_file");
    assert_eq!(missing["jsonErrors"][0]["file"], "static/cases.json");

    let extra = verify(without_json.path(), with_json.path(), &[]).expect("extra JSON");
    let extra = report(&extra);
    assert_eq!(extra["status"], "fail");
    assert_eq!(extra["jsonErrors"][0]["reason"], "unexpected_json_file");
    assert_eq!(extra["jsonErrors"][0]["file"], "static/cases.json");
}

#[test]
fn every_case_selector_must_match_and_zero_comparison_fails() {
    let expected = TestDirectory::new();
    let actual = TestDirectory::new();
    write_package(expected.path(), &[basic_table(&[1.0, 2.0])]);
    write_package(actual.path(), &[basic_table(&[1.0, 3.0])]);

    let missing = verify(expected.path(), actual.path(), &["--case", "absent"])
        .expect("unmatched selector report");
    assert_eq!(missing.exit_code, 1);
    let missing = report(&missing);
    assert_eq!(missing["compared"], 0);
    assert_eq!(missing["status"], "fail");
    assert_eq!(missing["physicsParity"], "fail");
    assert_eq!(missing["invalidSelectors"], json!(["absent"]));
    assert_eq!(missing["caseSelections"][0]["matched"], false);
    assert_eq!(missing["caseSelections"][0]["matchedRows"], 0);

    let partial = verify(
        expected.path(),
        actual.path(),
        &["--case", "0", "--case", "absent"],
    )
    .expect("partial selector report");
    assert_eq!(partial.exit_code, 1);
    let partial = report(&partial);
    assert_eq!(partial["compared"], 4);
    assert_eq!(partial["caseSelections"][0]["matched"], true);
    assert_eq!(partial["caseSelections"][0]["matchedRows"], 1);
    assert_eq!(partial["caseSelections"][1]["matched"], false);
    assert_eq!(partial["invalidSelectors"], json!(["absent"]));
}

#[test]
fn empty_table_cannot_pass_without_or_with_a_selector() {
    let expected = TestDirectory::new();
    let actual = TestDirectory::new();
    write_package(expected.path(), &[basic_table(&[])]);
    write_package(actual.path(), &[basic_table(&[])]);
    let mut manifest: Value =
        serde_json::from_slice(&fs::read(actual.path().join("manifest.json")).expect("manifest"))
            .expect("manifest JSON");
    manifest["appVersion"] = Value::String("different-actual".to_owned());
    write_json(actual.path(), "manifest.json", &manifest);

    for selectors in [vec![], vec!["--case", "sample"]] {
        let output = verify(expected.path(), actual.path(), &selectors).expect("empty report");
        assert_eq!(output.exit_code, 1);
        let json = report(&output);
        assert_eq!(json["compared"], 0);
        assert_eq!(json["physicsParity"], "fail");
        assert!(json["structuralErrors"]
            .as_array()
            .expect("structural")
            .iter()
            .any(|error| error["reason"] == "empty_comparison"));
        if !selectors.is_empty() {
            assert_eq!(json["invalidSelectors"], json!(["sample"]));
        }
    }
}

#[test]
fn non_finite_whitelist_rejects_unauthorized_schema_and_actual_tag() {
    for cells in [vec![number(1.0)], vec![nan()]] {
        let root = TestDirectory::new();
        write_package(root.path(), &[special_table(&cells)]);
        GoldenPackage::load(root.path()).expect("whitelisted fixture");
        let mut manifest: Value =
            serde_json::from_slice(&fs::read(root.path().join("manifest.json")).expect("manifest"))
                .expect("manifest JSON");
        manifest["nonFinitePolicy"]["allowedTables"] = json!([]);
        write_json(root.path(), "manifest.json", &manifest);
        let error = GoldenPackage::load(root.path()).expect_err("unauthorized non-finite schema");
        assert!(error.contains("allowNonFinite without nonFinitePolicy"));
    }
}

#[test]
fn distinct_actual_passes_physics_only_with_full_json_and_nonempty_table_comparison() {
    let expected = TestDirectory::new();
    let actual = TestDirectory::new();
    write_package(expected.path(), &[basic_table(&[1.0])]);
    write_package(actual.path(), &[basic_table(&[1.0 + 5e-13])]);
    let output = verify(expected.path(), actual.path(), &[]).expect("in-tolerance comparison");
    assert_eq!(output.exit_code, 0, "{}", output.text);
    let json = report(&output);
    assert_eq!(json["mode"], "expected_actual");
    assert_eq!(json["transportSelfCheck"], false);
    assert_eq!(json["physicsParity"], "pass");
    assert_eq!(json["compared"], 4);
    assert!(json["jsonCompared"].as_u64().expect("JSON comparisons") > 0);
    assert_eq!(json["divergences"], 0);
    assert_ne!(
        json["expectedPackageSha256"]
            .as_str()
            .expect("expected hash"),
        json["actualPackageSha256"].as_str().expect("actual hash")
    );
}
