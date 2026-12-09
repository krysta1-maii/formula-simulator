use crate::{
    actual,
    legacy_v08::{boundary_from_flat, compute_static_v08},
    package::{verify_suite_compared_count, VerifiedV080Golden, V080_EXPECTED_COMPARED_STATIC},
    table::{ColumnKind, Table},
};
use fs01_math::{Quat, Vec3};
use fs01_physics::{road::compute_road_frame, suspension::solve_corner};
use serde::Serialize;
use serde_json::{json, Value};

#[derive(Clone, Debug)]
pub struct StaticVerifyOptions {
    pub golden: String,
    pub suite: String,
    pub first_divergence: bool,
    pub max_errors: usize,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldError {
    suite: String,
    row: usize,
    path: String,
    unit: String,
    expected: Value,
    actual: Value,
    abs_error: Option<f64>,
    rel_error: Option<f64>,
    reasons: Vec<String>,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SuiteReport {
    suite: String,
    rows: usize,
    compared: u64,
    divergences: u64,
    max_abs: Option<f64>,
    max_rel: Option<f64>,
    first_divergence: Option<FieldError>,
    errors: Vec<FieldError>,
}
impl SuiteReport {
    pub(crate) fn summary(&self) -> (u64, u64, Option<f64>, Option<f64>) {
        (self.compared, self.divergences, self.max_abs, self.max_rel)
    }
    pub(crate) fn first(&self) -> Option<FieldError> {
        self.first_divergence.clone()
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StaticVerifyReport {
    command: &'static str,
    pub status: &'static str,
    pub physics_parity: &'static str,
    compared: u64,
    divergences: u64,
    max_abs: Option<f64>,
    max_rel: Option<f64>,
    first_divergence: Option<FieldError>,
    suites: Vec<SuiteReport>,
    complete: bool,
}

fn table_at(golden: &VerifiedV080Golden, path: &str) -> Result<Table, String> {
    golden.table(path)
}
fn json_at(golden: &VerifiedV080Golden, path: &str) -> Result<Value, String> {
    golden.json(path)
}
fn cases(document: &Value) -> Result<&Vec<Value>, String> {
    document
        .get("cases")
        .and_then(Value::as_array)
        .ok_or_else(|| "golden cases has no cases array".to_owned())
}
fn compare_cell(
    suite: &str,
    row: usize,
    table: &Table,
    column: usize,
    actual: Option<&Value>,
) -> (bool, Option<f64>, Option<f64>, FieldError) {
    let schema = &table.columns[column];
    let expected = table.json_value(row, column);
    let actual_value = actual
        .cloned()
        .unwrap_or_else(|| Value::String("<missing>".to_owned()));
    let mut reasons = Vec::new();
    if actual.is_none() {
        reasons.push("missing_actual".to_owned());
    }
    let mut abs = None;
    let mut rel = None;
    match schema.kind {
        ColumnKind::F64 => match (expected.as_f64(), actual_value.as_f64()) {
            (Some(want), Some(got)) => {
                let difference = (got - want).abs();
                abs = Some(difference);
                rel = if want == 0.0 {
                    if got == 0.0 {
                        Some(0.0)
                    } else {
                        None
                    }
                } else {
                    Some(difference / want.abs())
                };
                if difference > schema.absolute_tolerance() {
                    reasons.push("absolute_tolerance_exceeded".to_owned());
                }
            }
            _ => {
                if expected != actual_value {
                    reasons.push("value_class_mismatch".to_owned());
                }
            }
        },
        _ => {
            if expected != actual_value {
                reasons.push("value_mismatch".to_owned());
            }
        }
    }
    let pass = reasons.is_empty();
    let error = FieldError {
        suite: suite.to_owned(),
        row,
        path: schema.path.clone(),
        unit: schema.unit.clone(),
        expected,
        actual: actual_value,
        abs_error: abs,
        rel_error: rel,
        reasons,
    };
    (pass, abs, rel, error)
}

#[allow(clippy::needless_range_loop)]
pub(crate) fn compare_suite(
    name: &str,
    table: &Table,
    prefix: &str,
    actual_rows: &[Value],
    options: &StaticVerifyOptions,
) -> Result<SuiteReport, String> {
    if table.rows != actual_rows.len() {
        return Err(format!(
            "{name}: actual rows {} != expected {}",
            actual_rows.len(),
            table.rows
        ));
    }
    let mut compared = 0;
    let mut divergences = 0;
    let mut max_abs: Option<f64> = None;
    let mut max_rel: Option<f64> = None;
    let mut first = None;
    let mut errors = Vec::new();
    'rows: for row in 0..table.rows {
        for (column_index, column) in table.columns.iter().enumerate() {
            let suffix = column.path.strip_prefix(prefix).ok_or_else(|| {
                format!(
                    "{}: column {} is outside {prefix}",
                    table.package_path, column.path
                )
            })?;
            let actual = actual_rows[row].pointer(suffix);
            let (pass, abs, rel, error) = compare_cell(name, row, table, column_index, actual);
            compared += 1;
            if let Some(value) = abs {
                if max_abs.map_or(true, |old| value > old) {
                    max_abs = Some(value);
                }
            }
            if let Some(value) = rel {
                if max_rel.map_or(true, |old| value > old) {
                    max_rel = Some(value);
                }
            }
            if !pass {
                divergences += 1;
                if first.is_none() {
                    first = Some(error.clone());
                }
                if errors.len() < options.max_errors {
                    errors.push(error);
                }
                if options.first_divergence {
                    break 'rows;
                }
            }
        }
    }
    Ok(SuiteReport {
        suite: name.to_owned(),
        rows: table.rows,
        compared,
        divergences,
        max_abs,
        max_rel,
        first_divergence: first,
        errors,
    })
}

fn static_envelopes(golden: &VerifiedV080Golden, random: bool) -> Result<Vec<Value>, String> {
    let case_path = if random {
        "random/cases.json"
    } else {
        "static/cases.json"
    };
    let document = json_at(golden, case_path)?;
    let mut output = Vec::new();
    for (index, case) in cases(&document)?.iter().enumerate() {
        let source = case
            .get("source")
            .ok_or_else(|| format!("{case_path} case {index} has no source"))?;
        let flat = actual::parse_flat(source)?;
        let model = compute_static_v08(&flat);
        let static_value = actual::static_json(&model);
        output.push(if random {
            let case_index = case
                .get("caseIndex")
                .and_then(Value::as_u64)
                .unwrap_or(index as u64);
            json!({"caseIndex":case_index,"result":static_value})
        } else {
            static_value
        });
    }
    Ok(output)
}

fn road_envelopes(golden: &VerifiedV080Golden) -> Result<Vec<Value>, String> {
    let document = json_at(golden, "static/road-frame-cases.json")?;
    let mut output = Vec::new();
    for (index, case) in cases(&document)?.iter().enumerate() {
        let flat = actual::parse_flat(
            case.get("source")
                .ok_or_else(|| format!("road case {index} missing source"))?,
        )?;
        let boundary = boundary_from_flat(&flat);
        output.push(json!({
            "caseIndex":case.get("caseIndex").and_then(Value::as_u64).unwrap_or(index as u64),
            "slopeDeg":case.get("slopeDeg").cloned().unwrap_or(Value::Null),
            "bankDeg":case.get("bankDeg").cloned().unwrap_or(Value::Null),
            "frame":actual::road_frame_json(&compute_road_frame(&boundary)),
        }));
    }
    Ok(output)
}

fn directed_envelopes(golden: &VerifiedV080Golden) -> Result<(Vec<Value>, Vec<Value>), String> {
    let document = json_at(golden, "static/directed-cases.json")?;
    let mut curvature = Vec::new();
    let mut fallbacks = Vec::new();
    for (index, case) in cases(&document)?.iter().enumerate() {
        let kind = case.get("kind").and_then(Value::as_str).unwrap_or("");
        let flat = actual::patched_flat(
            case.get("patch")
                .ok_or_else(|| format!("directed case {index} missing patch"))?,
        )?;
        let model = compute_static_v08(&flat);
        let static_value = actual::static_json(&model);
        if kind == "curvature" {
            let case_index = case
                .get("caseIndex")
                .and_then(Value::as_u64)
                .unwrap_or(index as u64);
            let patch = case.get("patch").expect("checked patch");
            let q_design = if model.design_pose.pitch == 0.0 {
                Quat::identity()
            } else {
                Quat::from_axis_angle(Vec3::new(0.0, 0.0, 1.0), model.design_pose.pitch)
            };
            let eps = 1e-4;
            let mut tangent = Vec::new();
            for corner_index in [0usize, 2usize] {
                let corner = &model.suspension.corners[corner_index];
                let row = model.spring_design[corner_index];
                let plus = solve_corner(
                    corner,
                    Vec3::new(0.0, model.design_pose.heave + eps, 0.0),
                    q_design,
                    0.0,
                    None,
                    true,
                    0.0,
                );
                let minus = solve_corner(
                    corner,
                    Vec3::new(0.0, model.design_pose.heave - eps, 0.0),
                    q_design,
                    0.0,
                    None,
                    true,
                    0.0,
                );
                let plus_d = plus.d_theta_dy.unwrap_or(f64::NAN);
                let minus_d = minus.d_theta_dy.unwrap_or(f64::NAN);
                let f_plus = -row.torsion_rate * (plus.rocker_angle - row.ref_angle) * plus_d;
                let f_minus = -row.torsion_rate * (minus.rocker_angle - row.ref_angle) * minus_d;
                let k_eff = -(f_plus - f_minus) / (2.0 * eps);
                let error_pct = (k_eff - model.spring_rates[corner_index]).abs()
                    / model.spring_rates[corner_index]
                    * 100.0;
                tangent.push(json!({
                    "cornerIndex":corner_index,"epsilon":actual::number(eps),
                    "designWheelRate":actual::number(model.spring_rates[corner_index]),
                    "kEff":actual::number(k_eff),"errorPct":actual::number(error_pct),
                    "fPlus":actual::number(f_plus),"fMinus":actual::number(f_minus),
                }));
            }
            curvature.push(json!({
                "caseIndex":case_index,
                "rideHeightF":patch.get("rideHeightF").cloned().unwrap_or(Value::Null),
                "rideHeightR":patch.get("rideHeightR").cloned().unwrap_or(Value::Null),
                "wheelRateF":patch.get("wheelRateF").cloned().unwrap_or(Value::Null),
                "wheelRateR":patch.get("wheelRateR").cloned().unwrap_or(Value::Null),
                "fuelMass":patch.get("fuelMass").cloned().unwrap_or(Value::Null),
                "static":static_value,"tangent":tangent,
            }));
        } else if kind == "fallback" {
            let case_index = case
                .get("caseIndex")
                .and_then(Value::as_u64)
                .unwrap_or(index as u64);
            let motion: Vec<bool> = model
                .spring_design
                .iter()
                .map(|row| row.motion_ratio == 0.5)
                .collect();
            let dtheta: Vec<bool> = model
                .spring_design
                .iter()
                .enumerate()
                .map(|(i, row)| row.d_theta_dy == if i < 2 { 9.7 } else { 9.8 })
                .collect();
            let d2: Vec<bool> = model
                .spring_design
                .iter()
                .map(|row| row.d2_theta_dy2 == 0.0)
                .collect();
            let clamp: Vec<bool> = model
                .spring_design
                .iter()
                .enumerate()
                .map(|(i, row)| {
                    let lower = model.spring_rates[i] * 0.25;
                    let effective = row.torsion_rate * row.d_theta_dy * row.d_theta_dy;
                    (effective - lower).abs() <= 1e-9 * lower.abs().max(1.0)
                })
                .collect();
            fallbacks.push(json!({
                "caseIndex":case_index,"result":static_value,
                "fallbackFlags":{"motionRatio":motion,"dTheta":dtheta,"d2":d2,"curvatureClamp":clamp},
            }));
        }
    }
    Ok((curvature, fallbacks))
}

pub fn verify_static(options: &StaticVerifyOptions) -> Result<StaticVerifyReport, String> {
    let golden = VerifiedV080Golden::open(&options.golden)?;
    let mut suites = Vec::new();
    let all = options.suite == "all";
    if all || options.suite == "road" {
        let table = table_at(&golden, "static/road-frame.fsgv")?;
        suites.push(compare_suite(
            "roadFrame",
            &table,
            "/roadFrame",
            &road_envelopes(&golden)?,
            options,
        )?);
    }
    if all || options.suite == "static" {
        let table = table_at(&golden, "static/values.fsgv")?;
        suites.push(compare_suite(
            "static",
            &table,
            "/static",
            &static_envelopes(&golden, false)?,
            options,
        )?);
    }
    if all || options.suite == "curvature" {
        let table = table_at(&golden, "static/curvature.fsgv")?;
        let (rows, _) = directed_envelopes(&golden)?;
        suites.push(compare_suite(
            "curvature",
            &table,
            "/curvature",
            &rows,
            options,
        )?);
    }
    if all || options.suite == "fallback" {
        let table = table_at(&golden, "static/fallbacks.fsgv")?;
        let (_, rows) = directed_envelopes(&golden)?;
        suites.push(compare_suite(
            "staticFallback",
            &table,
            "/staticFallback",
            &rows,
            options,
        )?);
    }
    if all || options.suite == "random" {
        let table = table_at(&golden, "random/static.fsgv")?;
        suites.push(compare_suite(
            "randomStatic",
            &table,
            "/randomStatic",
            &static_envelopes(&golden, true)?,
            options,
        )?);
    }
    if suites.is_empty() {
        return Err(format!(
            "unknown or empty suite {:?}; expected all, static, random, road, curvature, fallback",
            options.suite
        ));
    }
    let compared = suites.iter().map(|suite| suite.compared).sum();
    let divergences = suites.iter().map(|suite| suite.divergences).sum::<u64>();
    if all && (!options.first_divergence || divergences == 0) {
        verify_suite_compared_count("verify-static", compared, V080_EXPECTED_COMPARED_STATIC)?;
    }
    let max_abs = suites
        .iter()
        .filter_map(|suite| suite.max_abs)
        .fold(None, |old: Option<f64>, value| {
            Some(old.map_or(value, |v| v.max(value)))
        });
    let max_rel = suites
        .iter()
        .filter_map(|suite| suite.max_rel)
        .fold(None, |old: Option<f64>, value| {
            Some(old.map_or(value, |v| v.max(value)))
        });
    let first = suites
        .iter()
        .find_map(|suite| suite.first_divergence.clone());
    let pass = compared > 0 && divergences == 0;
    Ok(StaticVerifyReport {
        command: "verify-static",
        status: if pass { "pass" } else { "fail" },
        physics_parity: if pass { "pass" } else { "fail" },
        compared,
        divergences,
        max_abs,
        max_rel,
        first_divergence: first,
        suites,
        complete: !options.first_divergence || divergences == 0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options(suite: &str, first_divergence: bool) -> StaticVerifyOptions {
        StaticVerifyOptions {
            golden: concat!(env!("CARGO_MANIFEST_DIR"), "/golden/v0.8.0").to_owned(),
            suite: suite.to_owned(),
            first_divergence,
            max_errors: 4,
        }
    }

    #[test]
    fn directed_static_suite_is_real_physics_parity() {
        let report = verify_static(&options("static", false)).expect("static golden comparison");
        assert_eq!(report.status, "pass");
        assert_eq!(report.physics_parity, "pass");
        assert_eq!(report.compared, 3892);
        assert_eq!(report.divergences, 0);
        assert!(report.complete);
    }

    #[test]
    fn canonical_v11_default_matches_v08_level_baseline() {
        let canonical = fs01_physics::static_solver::compute_static(
            &fs01_physics::config::PhysicsInputV1::f1_2026_default(),
        );
        let legacy = compute_static_v08(&crate::legacy_v08::FlatStateV08::default());
        for i in 0..4 {
            assert!((canonical.loads[i] - legacy.loads[i]).abs() <= 1e-9);
            assert!((canonical.spring_rates[i] - legacy.spring_rates[i]).abs() <= 1e-6);
            assert!(
                (canonical.torsion_bar_rate[i] - legacy.torsion_bar_rate[i]).abs() <= 1e-8
            );
            assert!(
                (canonical.damper_rate_shaft[i] - legacy.damper_rate_shaft[i]).abs() <= 1e-7
            );
        }
        assert!(
            (canonical.arb_rate.front - legacy.arb_rate.front).abs() <= 1e-2,
            "front arb diff: {} vs {}",
            canonical.arb_rate.front,
            legacy.arb_rate.front
        );
        assert!(
            (canonical.arb_rate.rear - legacy.arb_rate.rear).abs() <= 1e-2,
            "rear arb diff: {} vs {}",
            canonical.arb_rate.rear,
            legacy.arb_rate.rear
        );
    }

    #[test]
    fn first_divergence_reports_the_actual_field_and_absolute_error() {
        let golden = VerifiedV080Golden::open(&options("static", true).golden).expect("v0.8.0 golden");
        let table = table_at(&golden, "static/values.fsgv").expect("static table");
        let actual = vec![serde_json::json!({"mass": 0.0}); table.rows];
        let report = compare_suite(
            "static",
            &table,
            "/static",
            &actual,
            &options("static", true),
        )
        .expect("comparison itself is valid");
        assert_eq!(report.divergences, 1);
        let first = report.first_divergence.expect("first field divergence");
        assert_eq!(first.path, "/static/mass");
        assert_eq!(first.actual, Value::from(0.0));
        assert!(first.abs_error.expect("absolute error") > 1e-12);
    }
}
