//! Structural comparison of every canonical JSON document in a package.

use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JsonReport {
    pub file: String,
    pub json_path: String,
    pub expected: Option<Value>,
    pub actual: Option<Value>,
    pub reason: String,
}

pub struct JsonComparison {
    pub compared: u64,
    pub divergences: u64,
    pub errors: Vec<JsonReport>,
    pub first_divergence: Option<JsonReport>,
    pub stopped_early: bool,
}

pub fn compare(
    expected: &BTreeMap<String, Value>,
    actual: &BTreeMap<String, Value>,
    max_errors: usize,
    first_divergence: bool,
) -> JsonComparison {
    let mut result = JsonComparison {
        compared: 0,
        divergences: 0,
        errors: Vec::new(),
        first_divergence: None,
        stopped_early: false,
    };
    let files: BTreeSet<_> = expected.keys().chain(actual.keys()).collect();
    for file in files {
        if result.stopped_early {
            break;
        }
        match (expected.get(file), actual.get(file)) {
            (Some(expected), Some(actual)) => compare_value(
                &mut result,
                file,
                "",
                expected,
                actual,
                max_errors,
                first_divergence,
            ),
            (Some(_), None) => emit(
                &mut result,
                file,
                "",
                None,
                None,
                "missing_json_file",
                max_errors,
                first_divergence,
            ),
            (None, Some(_)) => emit(
                &mut result,
                file,
                "",
                None,
                None,
                "unexpected_json_file",
                max_errors,
                first_divergence,
            ),
            (None, None) => unreachable!(),
        }
    }
    result
}

fn compare_value(
    result: &mut JsonComparison,
    file: &str,
    path: &str,
    expected: &Value,
    actual: &Value,
    max_errors: usize,
    first_divergence: bool,
) {
    if result.stopped_early {
        return;
    }
    match (expected, actual) {
        (Value::Object(expected), Value::Object(actual)) => {
            let keys: BTreeSet<_> = expected.keys().chain(actual.keys()).collect();
            for key in keys {
                if result.stopped_early {
                    return;
                }
                let key_path = format!("{path}/{}", escape_pointer(key));
                match (expected.get(key), actual.get(key)) {
                    (Some(expected), Some(actual)) => compare_value(
                        result,
                        file,
                        &key_path,
                        expected,
                        actual,
                        max_errors,
                        first_divergence,
                    ),
                    (Some(expected), None) => {
                        result.compared += 1;
                        emit(
                            result,
                            file,
                            &key_path,
                            Some(expected.clone()),
                            None,
                            "missing_json_field",
                            max_errors,
                            first_divergence,
                        );
                    }
                    (None, Some(actual)) => {
                        result.compared += 1;
                        emit(
                            result,
                            file,
                            &key_path,
                            None,
                            Some(actual.clone()),
                            "unexpected_json_field",
                            max_errors,
                            first_divergence,
                        );
                    }
                    (None, None) => unreachable!(),
                }
            }
        }
        (Value::Array(expected), Value::Array(actual)) => {
            if expected.len() != actual.len() {
                result.compared += 1;
                emit(
                    result,
                    file,
                    path,
                    Some(Value::from(expected.len())),
                    Some(Value::from(actual.len())),
                    "json_array_length_mismatch",
                    max_errors,
                    first_divergence,
                );
                return;
            }
            for (index, (expected, actual)) in expected.iter().zip(actual).enumerate() {
                compare_value(
                    result,
                    file,
                    &format!("{path}/{index}"),
                    expected,
                    actual,
                    max_errors,
                    first_divergence,
                );
                if result.stopped_early {
                    return;
                }
            }
        }
        _ => {
            result.compared += 1;
            if !scalar_equal(expected, actual) {
                emit(
                    result,
                    file,
                    path,
                    Some(expected.clone()),
                    Some(actual.clone()),
                    "json_value_mismatch",
                    max_errors,
                    first_divergence,
                );
            }
        }
    }
}

fn scalar_equal(expected: &Value, actual: &Value) -> bool {
    match (expected, actual) {
        (Value::Number(expected), Value::Number(actual)) => {
            match (expected.as_f64(), actual.as_f64()) {
                (Some(expected), Some(actual)) => expected.to_bits() == actual.to_bits(),
                _ => false,
            }
        }
        _ => expected == actual,
    }
}

#[allow(clippy::too_many_arguments)]
fn emit(
    result: &mut JsonComparison,
    file: &str,
    path: &str,
    expected: Option<Value>,
    actual: Option<Value>,
    reason: &str,
    max_errors: usize,
    first_divergence: bool,
) {
    let report = JsonReport {
        file: file.to_owned(),
        json_path: path.to_owned(),
        expected,
        actual,
        reason: reason.to_owned(),
    };
    result.divergences += 1;
    if result.first_divergence.is_none() {
        result.first_divergence = Some(report.clone());
    }
    if result.errors.len() < max_errors {
        result.errors.push(report);
    }
    if first_divergence {
        result.stopped_early = true;
    }
}

fn escape_pointer(key: &str) -> String {
    key.replace('~', "~0").replace('/', "~1")
}
