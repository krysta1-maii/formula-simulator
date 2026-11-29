//! Real Rust excitation and driveline golden-vector verification.

use crate::{
    actual, canonical,
    physics_parity::{compare_suite, FieldError, StaticVerifyOptions, SuiteReport},
    table::Table,
};
use fs01_physics::{
    config::{ExcitationSpec, FlatStateV08},
    driveline::{self, TorqueParams, WheelStepInput},
    excitation,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::{fs, path::Path};

fn table_at(root: &str, path: &str) -> Result<Table, String> {
    let bytes = fs::read(Path::new(root).join(path)).map_err(|error| format!("{path}: {error}"))?;
    crate::table::decode(path, &bytes)
}

fn json_at(root: &str, path: &str) -> Result<Value, String> {
    let bytes = fs::read(Path::new(root).join(path)).map_err(|error| format!("{path}: {error}"))?;
    canonical::parse_document(&bytes)
}

fn numbers(values: &[f64]) -> Value {
    Value::Array(values.iter().map(|value| actual::number(*value)).collect())
}

fn road_envelopes(root: &str) -> Result<Vec<Value>, String> {
    let document = json_at(root, "excitation/cases.json")?;
    let cases = document
        .get("cases")
        .and_then(Value::as_array)
        .ok_or_else(|| "excitation cases: missing cases".to_owned())?;
    let wheelbase = FlatStateV08::default().wheelbase;
    let mut rows = Vec::new();
    for case in cases {
        let spec: ExcitationSpec = serde_json::from_value(
            case.get("excitation")
                .cloned()
                .ok_or_else(|| "excitation case: missing excitation".to_owned())?,
        )
        .map_err(|error| format!("invalid excitation case: {error}"))?;
        let road_index = case
            .get("roadIndex")
            .and_then(Value::as_i64)
            .ok_or_else(|| "excitation case: missing roadIndex".to_owned())?;
        let row_count = case
            .get("rowCount")
            .and_then(Value::as_u64)
            .ok_or_else(|| "excitation case: missing rowCount".to_owned())?;
        if row_count == 0 {
            return Err("excitation case: empty rowCount".to_owned());
        }
        for step in 0..row_count {
            let time = step as f64 * 0.002;
            let result = excitation::evaluate(Some(&spec), time, wheelbase);
            rows.push(json!({
                "roadIndex":actual::number(road_index as f64),
                "step":step,
                "time":actual::number(time),
                "active":result.active,
                "done":result.done,
                "progress":actual::number(result.progress),
                "hasRoad":result.has_road,
                "roadY":numbers(&result.road_y),
                "roadVelY":numbers(&result.road_vel_y),
            }));
        }
    }
    Ok(rows)
}

fn torque_params_json(params: &TorqueParams) -> Value {
    json!({
        "maxDriveTorque":actual::number(params.max_drive_torque),
        "maxBrakeTorque":actual::number(params.max_brake_torque),
        "brakeBias":actual::number(params.brake_bias),
        "throttle":actual::number(params.throttle),
        "brake":actual::number(params.brake),
        "speedHold":params.speed_hold,
        "targetSpeedMs":actual::number(params.target_speed_ms),
        "planarSpeed":actual::number(params.planar_speed),
        "bodyForwardSpeed":actual::number(params.body_forward_speed),
        "trimThrottle":actual::number(params.trim_throttle),
        "rearLateralSlip":actual::number(params.rear_lateral_slip),
        "wheelRadius":actual::number(params.wheel_radius),
        "wheelOmega":numbers(&params.wheel_omega),
    })
}

fn torque_envelopes() -> Vec<Value> {
    let mut rows = Vec::new();
    for throttle in [0.0, 0.5, 1.0] {
        for brake in [0.0, 0.5, 1.0] {
            for brake_bias in [48.0, 56.0, 68.0] {
                for speed_hold in [false, true] {
                    for wheel_omega in [[20.0, 20.0, 20.0, 20.0], [20.0, 20.0, 170.0, 190.0]] {
                        let params = TorqueParams {
                            max_drive_torque: 4200.0,
                            max_brake_torque: 14000.0,
                            brake_bias,
                            throttle,
                            brake,
                            speed_hold,
                            target_speed_ms: 60.0,
                            planar_speed: 30.0,
                            body_forward_speed: 30.0,
                            trim_throttle: 0.08,
                            rear_lateral_slip: 0.02,
                            wheel_radius: 0.36,
                            wheel_omega,
                        };
                        let result = driveline::compute_torques(&params);
                        rows.push(json!({
                            "params":torque_params_json(&params),
                            "result":{
                                "throttleEff":actual::number(result.throttle_eff),
                                "brakeEff":actual::number(result.brake_eff),
                                "drive":numbers(&result.drive),
                                "brakeCap":numbers(&result.brake_cap),
                            }
                        }));
                    }
                }
            }
        }
    }
    rows
}

fn step_envelopes() -> Vec<Value> {
    let mut rows = Vec::new();
    for omega in [-2.0, -0.01, 0.0, 0.01, 2.0, 100.0] {
        for brake_torque_cap in [0.0, 1000.0, 22000.0] {
            for drive_torque in [0.0, 4200.0] {
                let input = WheelStepInput {
                    omega,
                    drive_torque,
                    brake_torque_cap,
                    tire_fx: -1000.0,
                    normal_n: 2500.0,
                    wheel_radius: 0.36,
                    wheel_inertia: 1.25,
                    d_fx_domega: 100.0,
                    v_long: 0.0,
                    dt: 0.002,
                };
                let result = driveline::step_wheel(&input);
                rows.push(json!({
                    "omega":actual::number(input.omega),
                    "driveTorque":actual::number(input.drive_torque),
                    "brakeTorqueCap":actual::number(input.brake_torque_cap),
                    "tireFx":actual::number(input.tire_fx),
                    "normalN":actual::number(input.normal_n),
                    "wheelRadius":actual::number(input.wheel_radius),
                    "wheelInertia":actual::number(input.wheel_inertia),
                    "dFxDomega":actual::number(input.d_fx_domega),
                    "vLong":actual::number(input.v_long),
                    "dt":actual::number(input.dt),
                    "result":{
                        "omega":actual::number(result.omega),
                        "appliedBrake":actual::number(result.applied_brake),
                    }
                }));
            }
        }
    }
    rows
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcitationDrivelineVerifyReport {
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

/// Verify all selected suites. Suite names: all, road, torques, step.
pub fn verify_excitation_driveline(
    options: &StaticVerifyOptions,
) -> Result<ExcitationDrivelineVerifyReport, String> {
    let all = options.suite == "all";
    let mut suites = Vec::new();
    if all || options.suite == "road" || options.suite == "excitation" {
        let table = table_at(&options.golden, "excitation/road.fsgv")?;
        suites.push(compare_suite(
            "excitationRoad",
            &table,
            "/road",
            &road_envelopes(&options.golden)?,
            options,
        )?);
    }
    if all || options.suite == "torques" || options.suite == "driveline" {
        let table = table_at(&options.golden, "unit/driveline-torques.fsgv")?;
        suites.push(compare_suite(
            "drivelineTorques",
            &table,
            "/drivelineTorques",
            &torque_envelopes(),
            options,
        )?);
    }
    if all || options.suite == "step" || options.suite == "driveline" {
        let table = table_at(&options.golden, "unit/driveline-step.fsgv")?;
        suites.push(compare_suite(
            "drivelineStep",
            &table,
            "/drivelineStep",
            &step_envelopes(),
            options,
        )?);
    }
    if suites.is_empty() {
        return Err(format!(
            "unknown excitation/driveline suite {:?}",
            options.suite
        ));
    }
    let compared = suites.iter().map(|suite| suite.summary().0).sum();
    let divergences = suites.iter().map(|suite| suite.summary().1).sum::<u64>();
    let max_abs = suites
        .iter()
        .filter_map(|suite| suite.summary().2)
        .fold(None, |old: Option<f64>, value| {
            Some(old.map_or(value, |v| v.max(value)))
        });
    let max_rel = suites
        .iter()
        .filter_map(|suite| suite.summary().3)
        .fold(None, |old: Option<f64>, value| {
            Some(old.map_or(value, |v| v.max(value)))
        });
    let first_divergence = suites.iter().find_map(|suite| suite.first());
    let pass = compared > 0 && divergences == 0;
    Ok(ExcitationDrivelineVerifyReport {
        command: "verify-excitation-driveline",
        status: if pass { "pass" } else { "fail" },
        physics_parity: if pass { "pass" } else { "fail" },
        compared,
        divergences,
        max_abs,
        max_rel,
        first_divergence,
        suites,
        complete: !options.first_divergence || divergences == 0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options(suite: &str) -> StaticVerifyOptions {
        StaticVerifyOptions {
            golden: concat!(env!("CARGO_MANIFEST_DIR"), "/golden/v0.8.0").to_owned(),
            suite: suite.to_owned(),
            first_divergence: false,
            max_errors: 4,
        }
    }

    fn verify(suite: &str, compared: u64) {
        let report =
            verify_excitation_driveline(&options(suite)).expect("real golden verification");
        assert_eq!(report.compared, compared);
        assert_eq!(report.divergences, 0, "{report:#?}");
        assert_eq!(report.status, "pass");
        assert_eq!(report.physics_parity, "pass");
        assert!(report.max_abs.is_some_and(|value| value <= 1e-12));
        println!(
            "{suite}: compared={} maxAbs={:?} maxRel={:?}",
            report.compared, report.max_abs, report.max_rel
        );
    }

    #[test]
    fn all_golden_suites_are_complete() {
        verify("all", 183300);
    }

    #[test]
    fn road_golden_is_real_rust_physics() {
        verify("road", 12004 * 15);
    }

    #[test]
    fn driveline_torque_golden_is_real_rust_physics() {
        verify("torques", 108 * 26);
    }

    #[test]
    fn driveline_step_golden_is_real_rust_physics() {
        verify("step", 36 * 12);
    }
}
