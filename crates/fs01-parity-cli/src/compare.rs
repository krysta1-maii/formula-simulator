//! Deterministic field-by-field golden package comparison.

use crate::json_compare::JsonReport;
use crate::package::{suite_of, GoldenPackage};
use crate::table::{Column, ColumnKind, Table, ValueClass};
use serde::Serialize;
use serde_json::{Number, Value};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug)]
pub struct CompareOptions {
    pub cases: Vec<String>,
    pub first_divergence: bool,
    pub max_errors: usize,
    pub transport_self_check: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToleranceReport {
    pub abs: f64,
    pub rel: f64,
    pub gate: &'static str,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Location {
    pub suite: String,
    pub case: String,
    pub row: usize,
    pub step: Option<i64>,
    pub path: String,
    pub unit: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldReport {
    pub suite: String,
    pub case: String,
    pub row: usize,
    pub step: Option<i64>,
    pub path: String,
    pub unit: String,
    pub kind: ColumnKind,
    pub expected: Value,
    pub actual: Value,
    pub value_class: ValueClass,
    pub expected_value_class: ValueClass,
    pub actual_value_class: ValueClass,
    pub abs_error: Value,
    pub rel_error: Value,
    pub tolerance: ToleranceReport,
    pub pass: bool,
    pub reasons: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuralError {
    pub suite: String,
    pub table: String,
    pub reason: String,
    pub expected: String,
    pub actual: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaseSelectionReport {
    pub selector: String,
    pub matched: bool,
    pub matched_tables: usize,
    pub matched_rows: usize,
}

#[derive(Debug)]
struct Summary {
    suite: String,
    path: String,
    unit: String,
    compared: u64,
    divergences: u64,
    max_abs: Option<f64>,
    max_rel: Option<f64>,
    worst_abs: Option<Location>,
    worst_rel: Option<Location>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SummaryReport {
    suite: String,
    path: String,
    unit: String,
    compared: u64,
    divergences: u64,
    max_abs: Value,
    max_rel: Value,
    worst_abs: Option<Location>,
    worst_rel: Option<Location>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComparisonReport {
    pub command: &'static str,
    pub status: &'static str,
    pub mode: &'static str,
    pub transport_self_check: bool,
    pub physics_parity: &'static str,
    pub expected_baseline_commit: Option<String>,
    pub actual_baseline_commit: Option<String>,
    pub expected_package_sha256: String,
    pub actual_package_sha256: String,
    pub cases: Vec<String>,
    pub case_selections: Vec<CaseSelectionReport>,
    pub invalid_selectors: Vec<String>,
    pub first_divergence_only: bool,
    pub max_errors: usize,
    pub compared: u64,
    pub json_compared: u64,
    pub divergences: u64,
    pub field_divergences: u64,
    pub json_divergences: u64,
    pub structural_divergences: u64,
    pub errors: Vec<FieldReport>,
    pub first_divergence: Option<FieldReport>,
    pub json_errors: Vec<JsonReport>,
    pub first_json_divergence: Option<JsonReport>,
    pub structural_errors: Vec<StructuralError>,
    pub first_structural_error: Option<StructuralError>,
    pub summaries: Vec<SummaryReport>,
    pub truncated: bool,
    pub complete: bool,
}

struct Builder {
    options: CompareOptions,
    compared: u64,
    field_divergences: u64,
    structural_divergences: u64,
    errors: Vec<FieldReport>,
    first_divergence: Option<FieldReport>,
    structural_errors: Vec<StructuralError>,
    first_structural_error: Option<StructuralError>,
    summaries: BTreeMap<(String, String), Summary>,
    stopped_early: bool,
}

/// Compares every selected table cell. Only absolute error is a numeric gate;
/// relative error is always diagnostic and never relaxes the absolute bound.
pub fn compare(
    expected: &GoldenPackage,
    actual: &GoldenPackage,
    options: CompareOptions,
) -> ComparisonReport {
    let case_selections = case_selection_reports(expected, &options.cases);
    let invalid_selectors: Vec<String> = case_selections
        .iter()
        .filter(|selection| !selection.matched)
        .map(|selection| selection.selector.clone())
        .collect();
    let mut builder = Builder {
        options: options.clone(),
        compared: 0,
        field_divergences: 0,
        structural_divergences: 0,
        errors: Vec::new(),
        first_divergence: None,
        structural_errors: Vec::new(),
        first_structural_error: None,
        summaries: BTreeMap::new(),
        stopped_early: false,
    };
    for (path, expected_table) in &expected.tables {
        if builder.stopped_early {
            break;
        }
        let Some(actual_table) = actual.tables.get(path) else {
            builder.structural(path, "missing_table", "present", "missing");
            continue;
        };
        compare_table(&mut builder, expected_table, actual_table);
    }
    for path in actual.tables.keys() {
        if builder.stopped_early {
            break;
        }
        if !expected.tables.contains_key(path) {
            builder.structural(path, "unexpected_table", "missing", "present");
        }
    }
    for selector in &invalid_selectors {
        if builder.stopped_early {
            break;
        }
        builder.structural(
            "case-selection",
            "case_selector_no_match",
            selector,
            "0 selected rows",
        );
    }
    if builder.compared == 0 && !builder.stopped_early {
        builder.structural("comparison", "empty_comparison", "> 0 fields", "0 fields");
    }
    compare_other_files(&mut builder, expected, actual);

    let mut json = crate::json_compare::JsonComparison {
        compared: 0,
        divergences: 0,
        errors: Vec::new(),
        first_divergence: None,
        stopped_early: false,
    };
    if !builder.stopped_early {
        json = crate::json_compare::compare(
            &expected.json_documents,
            &actual.json_documents,
            options.max_errors.saturating_sub(builder.errors.len()),
            options.first_divergence,
        );
        builder.stopped_early |= json.stopped_early;
    }

    let divergences = builder.field_divergences + json.divergences + builder.structural_divergences;
    let passed = builder.compared > 0 && divergences == 0;
    let truncated = builder.field_divergences as usize > builder.errors.len()
        || json.divergences as usize > json.errors.len()
        || builder.stopped_early;
    let summaries = builder
        .summaries
        .into_values()
        .map(|summary| SummaryReport {
            suite: summary.suite,
            path: summary.path,
            unit: summary.unit,
            compared: summary.compared,
            divergences: summary.divergences,
            max_abs: metric_json(summary.max_abs),
            max_rel: metric_json(summary.max_rel),
            worst_abs: summary.worst_abs,
            worst_rel: summary.worst_rel,
        })
        .collect();
    ComparisonReport {
        command: "verify",
        status: if passed { "pass" } else { "fail" },
        mode: if options.transport_self_check {
            "transport_self_check"
        } else {
            "expected_actual"
        },
        transport_self_check: options.transport_self_check,
        physics_parity: if options.transport_self_check {
            "not_evaluated"
        } else if passed {
            "pass"
        } else {
            "fail"
        },
        expected_baseline_commit: expected.manifest.baseline_commit.clone(),
        actual_baseline_commit: actual.manifest.baseline_commit.clone(),
        expected_package_sha256: expected.package_sha256.clone(),
        actual_package_sha256: actual.package_sha256.clone(),
        cases: options.cases,
        case_selections,
        invalid_selectors,
        first_divergence_only: options.first_divergence,
        max_errors: options.max_errors,
        compared: builder.compared,
        json_compared: json.compared,
        divergences,
        field_divergences: builder.field_divergences,
        json_divergences: json.divergences,
        structural_divergences: builder.structural_divergences,
        errors: builder.errors,
        first_divergence: builder.first_divergence,
        json_errors: json.errors,
        first_json_divergence: json.first_divergence,
        structural_errors: builder.structural_errors,
        first_structural_error: builder.first_structural_error,
        summaries,
        truncated,
        complete: !builder.stopped_early,
    }
}

fn compare_other_files(builder: &mut Builder, expected: &GoldenPackage, actual: &GoldenPackage) {
    let files: BTreeSet<_> = expected
        .file_sha256
        .keys()
        .chain(actual.file_sha256.keys())
        .collect();
    for path in files {
        if builder.stopped_early {
            return;
        }
        if path.ends_with(".json") || path.ends_with(".fsgv") {
            continue;
        }
        match (expected.file_sha256.get(path), actual.file_sha256.get(path)) {
            (Some(expected), Some(actual)) if expected != actual => {
                builder.structural(path, "file_hash_mismatch", expected, actual);
            }
            (Some(_), None) => {
                builder.structural(path, "missing_file", "present", "missing");
            }
            (None, Some(_)) => {
                builder.structural(path, "unexpected_file", "missing", "present");
            }
            _ => {}
        }
    }
}

impl Builder {
    fn structural(&mut self, table: &str, reason: &str, expected: &str, actual: &str) {
        let error = StructuralError {
            suite: suite_of(table).to_owned(),
            table: table.to_owned(),
            reason: reason.to_owned(),
            expected: expected.to_owned(),
            actual: actual.to_owned(),
        };
        self.structural_divergences += 1;
        if self.first_structural_error.is_none() {
            self.first_structural_error = Some(error.clone());
        }
        self.structural_errors.push(error);
        if self.options.first_divergence {
            self.stopped_early = true;
        }
    }

    fn summary(&mut self, suite: &str, path: &str, unit: &str) -> &mut Summary {
        self.summaries
            .entry((suite.to_owned(), path.to_owned()))
            .or_insert_with(|| Summary {
                suite: suite.to_owned(),
                path: path.to_owned(),
                unit: unit.to_owned(),
                compared: 0,
                divergences: 0,
                max_abs: None,
                max_rel: None,
                worst_abs: None,
                worst_rel: None,
            })
    }

    fn field(
        &mut self,
        report: FieldReport,
        location: Location,
        abs: Option<f64>,
        rel: Option<f64>,
    ) {
        self.compared += 1;
        let summary = self.summary(&report.suite, &report.path, &report.unit);
        summary.compared += 1;
        if !report.pass {
            summary.divergences += 1;
        }
        if let Some(abs) = abs {
            if summary.max_abs.map_or(true, |current| abs > current) {
                summary.max_abs = Some(abs);
                summary.worst_abs = Some(location.clone());
            }
        }
        if let Some(rel) = rel {
            if summary.max_rel.map_or(true, |current| rel > current) {
                summary.max_rel = Some(rel);
                summary.worst_rel = Some(location);
            }
        }
        if !report.pass {
            self.field_divergences += 1;
            if self.first_divergence.is_none() {
                self.first_divergence = Some(report.clone());
            }
            if self.errors.len() < self.options.max_errors {
                self.errors.push(report);
            }
            if self.options.first_divergence {
                self.stopped_early = true;
            }
        }
    }
}

fn compare_table(builder: &mut Builder, expected: &Table, actual: &Table) {
    let path = &expected.package_path;
    if expected.name != actual.name {
        builder.structural(path, "table_name_mismatch", &expected.name, &actual.name);
        if builder.stopped_early {
            return;
        }
    }
    if expected.rows != actual.rows {
        builder.structural(
            path,
            "row_count_mismatch",
            &expected.rows.to_string(),
            &actual.rows.to_string(),
        );
        if builder.stopped_early {
            return;
        }
    }
    if expected.columns.len() != actual.columns.len() {
        builder.structural(
            path,
            "column_count_mismatch",
            &expected.columns.len().to_string(),
            &actual.columns.len().to_string(),
        );
        if builder.stopped_early {
            return;
        }
    }

    let expected_paths: BTreeSet<_> = expected.columns.iter().map(|column| &column.path).collect();
    let actual_columns: BTreeMap<_, _> = actual
        .columns
        .iter()
        .enumerate()
        .map(|(index, column)| (column.path.as_str(), index))
        .collect();
    for column in &actual.columns {
        if !expected_paths.contains(&column.path) {
            builder.structural(path, "unexpected_column", "missing", &column.path);
            if builder.stopped_early {
                return;
            }
        }
    }
    let expected_context = ContextIndices::new(expected);
    for row in 0..expected.rows.min(actual.rows) {
        if !selected(expected, &expected_context, row, &builder.options.cases) {
            continue;
        }
        for (expected_index, expected_column) in expected.columns.iter().enumerate() {
            if builder.stopped_early {
                return;
            }
            let Some(actual_index) = actual_columns.get(expected_column.path.as_str()).copied()
            else {
                missing_column(builder, expected, &expected_context, row, expected_index);
                continue;
            };
            compare_field(
                builder,
                expected,
                actual,
                &expected_context,
                row,
                expected_index,
                actual_index,
            );
        }
    }
}

fn compare_field(
    builder: &mut Builder,
    expected: &Table,
    actual: &Table,
    context: &ContextIndices,
    row: usize,
    expected_index: usize,
    actual_index: usize,
) {
    let column = &expected.columns[expected_index];
    let actual_column = &actual.columns[actual_index];
    let expected_cell = expected.cell(row, expected_index);
    let actual_cell = actual.cell(row, actual_index);
    let expected_class = expected_cell.class();
    let actual_class = actual_cell.class();
    let expected_value = expected.json_value(row, expected_index);
    let actual_value = actual.json_value(row, actual_index);
    let case = row_case(expected, context, row);
    let step = row_step(expected, context, row);
    let location = Location {
        suite: suite_of(&expected.package_path).to_owned(),
        case: case.clone(),
        row,
        step,
        path: column.path.clone(),
        unit: column.unit.clone(),
    };
    let mut reasons = Vec::new();
    if column.kind != actual_column.kind {
        reasons.push("kind_mismatch".to_owned());
    }
    if column.unit != actual_column.unit {
        reasons.push("unit_mismatch".to_owned());
    }
    if column.allow_null != actual_column.allow_null {
        reasons.push("allow_null_mismatch".to_owned());
    }
    if column.allow_non_finite != actual_column.allow_non_finite {
        reasons.push("allow_non_finite_mismatch".to_owned());
    }
    if column.absolute_tolerance() != actual_column.absolute_tolerance() {
        reasons.push("absolute_tolerance_mismatch".to_owned());
    }
    if column.relative_tolerance() != actual_column.relative_tolerance() {
        reasons.push("relative_tolerance_mismatch".to_owned());
    }
    if column.values != actual_column.values {
        reasons.push("enum_schema_mismatch".to_owned());
    }
    let mut abs = None;
    let mut rel = None;
    if expected_class != actual_class {
        reasons.push(
            if expected_class == ValueClass::NegativeZero
                || actual_class == ValueClass::NegativeZero
            {
                "negative_zero_mismatch".to_owned()
            } else {
                "value_class_mismatch".to_owned()
            },
        );
    } else {
        match expected_class {
            ValueClass::NegativeZero
            | ValueClass::Null
            | ValueClass::NaN
            | ValueClass::PositiveInfinity
            | ValueClass::NegativeInfinity => {}
            ValueClass::Missing => reasons.push("missing_actual".to_owned()),
            ValueClass::Finite => match column.kind {
                ColumnKind::F64 if actual_column.kind == ColumnKind::F64 => {
                    let expected_number = expected_cell.number().unwrap_or(0.0);
                    let actual_number = actual_cell.number().unwrap_or(0.0);
                    let absolute = (actual_number - expected_number).abs();
                    let relative = if expected_number != 0.0 {
                        Some(absolute / expected_number.abs())
                    } else if absolute == 0.0 {
                        Some(0.0)
                    } else {
                        None
                    };
                    abs = Some(absolute);
                    rel = relative;
                    if absolute > column.absolute_tolerance() {
                        reasons.push("absolute_tolerance_exceeded".to_owned());
                    }
                }
                ColumnKind::Bool | ColumnKind::I32 => {
                    if expected_cell.bits != actual_cell.bits {
                        reasons.push("exact_value_mismatch".to_owned());
                    }
                }
                ColumnKind::Enum if expected_cell.bits != actual_cell.bits => {
                    reasons.push("enum_mismatch".to_owned());
                }
                ColumnKind::Enum => {}
                _ => {}
            },
        }
    }
    let report = FieldReport {
        suite: location.suite.clone(),
        case,
        row,
        step,
        path: column.path.clone(),
        unit: column.unit.clone(),
        kind: column.kind,
        expected: expected_value,
        actual: actual_value,
        value_class: expected_class,
        expected_value_class: expected_class,
        actual_value_class: actual_class,
        abs_error: metric_json(abs),
        rel_error: metric_json(rel),
        tolerance: ToleranceReport {
            abs: column.absolute_tolerance(),
            rel: column.relative_tolerance(),
            gate: "absolute",
        },
        pass: reasons.is_empty(),
        reasons,
    };
    builder.field(report, location, abs, rel);
}

fn missing_column(
    builder: &mut Builder,
    expected: &Table,
    context: &ContextIndices,
    row: usize,
    column_index: usize,
) {
    let column = &expected.columns[column_index];
    let cell = expected.cell(row, column_index);
    let case = row_case(expected, context, row);
    let location = Location {
        suite: suite_of(&expected.package_path).to_owned(),
        case: case.clone(),
        row,
        step: row_step(expected, context, row),
        path: column.path.clone(),
        unit: column.unit.clone(),
    };
    let report = FieldReport {
        suite: location.suite.clone(),
        case,
        row,
        step: location.step,
        path: column.path.clone(),
        unit: column.unit.clone(),
        kind: column.kind,
        expected: expected.json_value(row, column_index),
        actual: Value::Null,
        value_class: cell.class(),
        expected_value_class: cell.class(),
        actual_value_class: ValueClass::Missing,
        abs_error: Value::Null,
        rel_error: Value::Null,
        tolerance: tolerance(column),
        pass: false,
        reasons: vec!["missing_column".to_owned()],
    };
    builder.field(report, location, None, None);
}

fn tolerance(column: &Column) -> ToleranceReport {
    ToleranceReport {
        abs: column.absolute_tolerance(),
        rel: column.relative_tolerance(),
        gate: "absolute",
    }
}

struct ContextIndices {
    case: Option<usize>,
    step: Option<usize>,
}

impl ContextIndices {
    fn new(table: &Table) -> Self {
        let case = table
            .columns
            .iter()
            .position(|column| column.path.ends_with("/caseIndex"));
        let step = table.columns.iter().position(|column| {
            column.path.ends_with("/step") || column.path.ends_with("/sampleStep")
        });
        Self { case, step }
    }
}

fn row_case(table: &Table, context: &ContextIndices, row: usize) -> String {
    if let Some(column) = context.case {
        if let Some(value) = table.cell(row, column).number() {
            return format!("{}", value as i64);
        }
    }
    let file = table
        .package_path
        .rsplit('/')
        .next()
        .unwrap_or(&table.package_path);
    let stem = file.strip_suffix(".fsgv").unwrap_or(file);
    if stem.contains('.') {
        stem.split('.').next().unwrap_or(stem).to_owned()
    } else {
        row.to_string()
    }
}

fn row_step(table: &Table, context: &ContextIndices, row: usize) -> Option<i64> {
    context
        .step
        .and_then(|column| table.cell(row, column).number())
        .map(|value| value as i64)
}

fn case_selection_reports(
    package: &GoldenPackage,
    selectors: &[String],
) -> Vec<CaseSelectionReport> {
    selectors
        .iter()
        .map(|selector| {
            let mut matched_tables = 0;
            let mut matched_rows = 0;
            for table in package.tables.values() {
                let context = ContextIndices::new(table);
                let table_match = table_matches(table, selector);
                let mut table_rows = 0;
                for row in 0..table.rows {
                    if table_match || row_case(table, &context, row) == *selector {
                        table_rows += 1;
                    }
                }
                if table_rows != 0 {
                    matched_tables += 1;
                    matched_rows += table_rows;
                }
            }
            CaseSelectionReport {
                selector: selector.clone(),
                matched: matched_rows != 0,
                matched_tables,
                matched_rows,
            }
        })
        .collect()
}

fn selected(table: &Table, context: &ContextIndices, row: usize, cases: &[String]) -> bool {
    if cases.is_empty() {
        return true;
    }
    if cases.iter().any(|case| table_matches(table, case)) {
        return true;
    }
    let row_case = row_case(table, context, row);
    cases.contains(&row_case)
}

fn table_matches(table: &Table, case: &str) -> bool {
    let without_extension = table
        .package_path
        .strip_suffix(".fsgv")
        .unwrap_or(&table.package_path);
    let file = table
        .package_path
        .rsplit('/')
        .next()
        .unwrap_or(&table.package_path);
    let stem = file.strip_suffix(".fsgv").unwrap_or(file);
    let base = stem.split('.').next().unwrap_or(stem);
    case == table.package_path
        || case == without_extension
        || case == table.name
        || case == file
        || case == stem
        || case == base
}

fn metric_json(value: Option<f64>) -> Value {
    match value {
        None => Value::Null,
        Some(value) if value.is_nan() => tagged_metric("NaN"),
        Some(value) if value == f64::INFINITY => tagged_metric("+Infinity"),
        Some(value) if value == f64::NEG_INFINITY => tagged_metric("-Infinity"),
        Some(value) => Number::from_f64(value).map_or(Value::Null, Value::Number),
    }
}

fn tagged_metric(tag: &str) -> Value {
    let mut value = serde_json::Map::new();
    value.insert("$f64".to_owned(), Value::String(tag.to_owned()));
    Value::Object(value)
}
