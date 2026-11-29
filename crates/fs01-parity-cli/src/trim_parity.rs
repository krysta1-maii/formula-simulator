//! Real Rust ↔ JS golden parity for steady-state trim.
//!
//! Expected values are decoded from FS01GV01. Every actual value below is
//! produced by the Rust trim solver or integrator; no expected result is used
//! as a solver input.

use crate::{
    actual,
    physics_parity::{compare_suite, StaticVerifyOptions, SuiteReport},
    table::Table,
};
use fs01_math::{scalar, Scalar, Vec3};
use fs01_physics::{
    dynamics::{
        cg_from_body_point, euler_from_quat, quat_from_euler, rotate_inverse, ContactBranch,
        ContactMode, ContactReason, Evaluation, Sim, TrimRuntime, SIM_DT,
    },
    trim::{compute_trim, TrimInput, TrimResult},
    Axle,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::{collections::BTreeSet, fs, path::Path};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriftCaseReport {
    pub case_index: usize,
    pub id: String,
    pub rows: usize,
    pub speed_relative: Scalar,
    pub heave: Scalar,
    pub pitch: Scalar,
    pub roll: Scalar,
    pub max_drift: Scalar,
    pub final_state_max_abs: Scalar,
    pub status: &'static str,
    pub first_divergence: Option<Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrimVerifyReport {
    pub command: &'static str,
    pub status: &'static str,
    pub physics_parity: &'static str,
    pub compared: u64,
    pub divergences: u64,
    pub max_abs: Option<Scalar>,
    pub max_rel: Option<Scalar>,
    pub first_divergence: Option<Value>,
    pub suites: Vec<SuiteReport>,
    pub drift: Vec<DriftCaseReport>,
    pub complete: bool,
}

fn table_at(root: &str, path: &str) -> Result<Table, String> {
    let data = fs::read(Path::new(root).join(path)).map_err(|error| format!("{path}: {error}"))?;
    crate::table::decode(path, &data)
}

fn json_at(root: &str, path: &str) -> Result<Value, String> {
    let data = fs::read(Path::new(root).join(path)).map_err(|error| format!("{path}: {error}"))?;
    crate::canonical::parse_document(&data)
}

fn binary_u32(data: &[u8], offset: usize) -> Result<u32, String> {
    let bytes = data
        .get(offset..offset + 4)
        .ok_or_else(|| "truncated FS01GV01 u32".to_owned())?;
    Ok(u32::from_le_bytes(
        bytes.try_into().map_err(|_| "invalid u32")?,
    ))
}

fn binary_u64(data: &[u8], offset: usize) -> Result<u64, String> {
    let bytes = data
        .get(offset..offset + 8)
        .ok_or_else(|| "truncated FS01GV01 u64".to_owned())?;
    Ok(u64::from_le_bytes(
        bytes.try_into().map_err(|_| "invalid u64")?,
    ))
}

// Add the case-JSON label as a real enum column in memory. This uses the same
// cell comparator and SuiteReport aggregation as every existing table field.
fn table_with_case_labels(
    root: &str,
    table_path: &str,
    cases_path: &str,
    case_field: &str,
    label_path: &str,
) -> Result<Table, String> {
    let data = fs::read(Path::new(root).join(table_path))
        .map_err(|error| format!("{table_path}: {error}"))?;
    // Validate all source offsets and cells before rearranging the bytes.
    crate::table::decode(table_path, &data)?;
    let version = u16::from_le_bytes([data[8], data[9]]);
    let flags = u16::from_le_bytes([data[10], data[11]]);
    let header_bytes = binary_u32(&data, 12)? as usize;
    let rows_u64 = binary_u64(&data, 16)?;
    let rows = usize::try_from(rows_u64).map_err(|_| "label row count overflow")?;
    let column_count = binary_u32(&data, 24)? as usize;
    let data_offset = (32 + header_bytes).div_ceil(8) * 8;

    let header_text = std::str::from_utf8(&data[32..32 + header_bytes])
        .map_err(|error| format!("{table_path}: header UTF-8: {error}"))?;
    let mut header = crate::canonical::parse(header_text)?;
    let document = json_at(root, cases_path)?;
    let cases = case_rows(&document)?;
    if cases.len() != rows {
        return Err(format!(
            "{cases_path}: label rows {} != table rows {rows}",
            cases.len()
        ));
    }
    let mut labels = Vec::with_capacity(rows);
    for (index, case) in cases.iter().enumerate() {
        let label = case
            .get(case_field)
            .and_then(Value::as_str)
            .ok_or_else(|| format!("{cases_path} case {index} missing string {case_field}"))?;
        labels.push(label.to_owned());
    }
    let values = labels
        .iter()
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    header
        .get_mut("columns")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| format!("{table_path}: schema has no columns array"))?
        .push(json!({
            "path": label_path,
            "unit": "1",
            "kind": "enum",
            "values": values,
        }));
    let new_header = crate::canonical::stringify(&header)?.into_bytes();
    let new_header_bytes = u32::try_from(new_header.len())
        .map_err(|_| format!("{table_path}: label header overflow"))?;
    let new_columns = u32::try_from(column_count + 1)
        .map_err(|_| format!("{table_path}: label column overflow"))?;
    let has_tags = flags & 1 != 0;
    let new_tag_bytes = if has_tags {
        u32::try_from(rows * (column_count + 1))
            .map_err(|_| format!("{table_path}: label tag overflow"))?
    } else {
        0
    };

    let mut output = Vec::new();
    output.extend_from_slice(crate::table::MAGIC);
    output.extend_from_slice(&version.to_le_bytes());
    output.extend_from_slice(&flags.to_le_bytes());
    output.extend_from_slice(&new_header_bytes.to_le_bytes());
    output.extend_from_slice(&rows_u64.to_le_bytes());
    output.extend_from_slice(&new_columns.to_le_bytes());
    output.extend_from_slice(&new_tag_bytes.to_le_bytes());
    output.extend_from_slice(&new_header);
    while output.len() % 8 != 0 {
        output.push(0);
    }
    for (row, label) in labels.iter().enumerate() {
        let start = data_offset + row * column_count * 8;
        output.extend_from_slice(&data[start..start + column_count * 8]);
        let code = values
            .binary_search(label)
            .map_err(|_| "label enum index missing")? as f64;
        output.extend_from_slice(&code.to_bits().to_le_bytes());
    }
    if has_tags {
        let tag_offset = data_offset + rows * column_count * 8;
        for row in 0..rows {
            let start = tag_offset + row * column_count;
            output.extend_from_slice(&data[start..start + column_count]);
            output.push(0);
        }
    }
    crate::table::decode(table_path, &output)
}

fn case_rows(document: &Value) -> Result<&Vec<Value>, String> {
    document
        .get("cases")
        .and_then(Value::as_array)
        .ok_or_else(|| "golden cases has no cases array".to_owned())
}

fn number_slice(values: &[Scalar]) -> Value {
    Value::Array(values.iter().map(|value| actual::number(*value)).collect())
}

fn vec3_array(value: Vec3) -> Value {
    number_slice(&[value.x, value.y, value.z])
}

fn vec3_object(value: Vec3) -> Value {
    json!({"x":actual::number(value.x),"y":actual::number(value.y),"z":actual::number(value.z)})
}

pub(crate) fn trim_json(result: &TrimResult) -> Value {
    json!({
        "regime": result.regime.as_str(),
        "feasible": result.feasible,
        "reason": result.reason.map_or(Value::Null, |reason| Value::String(reason.as_str().to_owned())),
        "limitAxle": result.limit_axle.map_or(Value::Null, |axle| Value::String(match axle {
            Axle::Front => "front", Axle::Rear => "rear",
        }.to_owned())),
        "speedKph": actual::number(result.speed_kph),
        "targetLatG": actual::number(result.target_lat_g),
        "achievedLatG": actual::number(result.achieved_lat_g),
        "maxLatG": actual::number(result.max_lat_g),
        "turnRadiusM": actual::number(result.turn_radius_m),
        "u0": {
            "steerDeg": actual::number(result.u0.steer_deg),
            "throttle": actual::number(result.u0.throttle),
            "brake": actual::number(result.u0.brake),
            "rackShift": actual::number(result.u0.rack_shift),
        },
        "x0": {
            "heave": actual::number(result.x0.heave),
            "pitch": actual::number(result.x0.pitch),
            "roll": actual::number(result.x0.roll),
            "betaRad": actual::number(result.x0.beta_rad),
            "betaDeg": actual::number(result.x0.beta_deg),
            "yawRate": actual::number(result.x0.yaw_rate),
            "wheelOmega": number_slice(&result.x0.wheel_omega),
            "kappa": number_slice(&result.x0.kappa),
            "sigmaY": number_slice(&result.x0.sigma_y),
        },
        "aero": {
            "downforceN": actual::number(result.aero.downforce_n),
            "dragN": actual::number(result.aero.drag_n),
            "downforceFrontEqN": actual::number(result.aero.downforce_front_eq_n),
            "downforceRearEqN": actual::number(result.aero.downforce_rear_eq_n),
            "xCoP": actual::number(result.aero.x_co_p),
        },
        "rideHeightMm": {
            "front": actual::number(result.ride_height_mm.front),
            "rear": actual::number(result.ride_height_mm.rear),
        },
        "bottomed": result.bottomed,
        "residual": actual::number(result.residual),
        "iterations": result.iterations,
        "limitLabel": result.limit_label.as_str(),
    })
}

fn directed_rows(root: &str) -> Result<Vec<Value>, String> {
    let document = json_at(root, "trim/cases.json")?;
    let cases = case_rows(&document)?;
    let mut output = Vec::with_capacity(cases.len());
    for (index, case) in cases.iter().enumerate() {
        let source = actual::parse_flat(
            case.get("source")
                .ok_or_else(|| format!("trim case {index} missing source"))?,
        )?;
        output.push(trim_json(&compute_trim(&TrimInput::new(&source))));
    }
    Ok(output)
}

fn random_rows(root: &str) -> Result<Vec<Value>, String> {
    let document = json_at(root, "random/cases.json")?;
    let cases = case_rows(&document)?;
    let mut output = Vec::with_capacity(cases.len());
    for (index, case) in cases.iter().enumerate() {
        let source = actual::parse_flat(
            case.get("source")
                .ok_or_else(|| format!("random case {index} missing source"))?,
        )?;
        // Random golden uses sim.reference after ordinary reference initialization.
        let sim = Sim::new(source);
        let result = compute_trim(&TrimInput::new(&source).with_reference(&sim.reference));
        output.push(json!({
            "caseIndex": index,
            "limitLabel": result.limit_label.as_str(),
            "result": trim_json(&result),
        }));
    }
    Ok(output)
}

/// Apply the independent trim payload through the public dynamics state boundary.
fn apply_trim(sim: &mut Sim, trim: &TrimResult) {
    let x0 = trim.x0;
    let u0 = trim.u0;
    sim.trim = Some(TrimRuntime {
        base_steer_deg: u0.steer_deg,
        throttle: u0.throttle,
        target_speed_ms: trim.speed_kph / 3.6,
        active: true,
    });
    sim.maneuver_altered_speed = false;
    let q = quat_from_euler(0.0, x0.pitch, x0.roll);
    let v0 = trim.speed_kph / 3.6;
    sim.state.position =
        cg_from_body_point(Vec3::new(0.0, x0.heave, 0.0), q, sim.reference.cg_body);
    sim.state.velocity = Vec3::new(
        v0 * scalar::cos(x0.beta_rad),
        0.0,
        v0 * scalar::sin(x0.beta_rad),
    );
    sim.state.quaternion = q;
    sim.state.omega_body = rotate_inverse(q, Vec3::new(0.0, x0.yaw_rate, 0.0));
    sim.state.wheel_omega = x0.wheel_omega;
    sim.state.wheel_angle = [0.0; 4];
    sim.tire_state.kappa = x0.kappa;
    sim.tire_state.sigma_y = x0.sigma_y;
    sim.rack_shift = u0.rack_shift;
    sim.steer_applied = u0.steer_deg;
    sim.corner_seed = [None; 4];
    sim.corner_ratio = [None; 4];
    sim.rack_slope = None;
    sim.contact.mode = ContactMode::Slip;
    sim.contact.branch = ContactBranch::Tire;
    sim.contact.reason = Some(match trim.regime {
        fs01_physics::config::Regime::Corner => ContactReason::Corner,
        _ => ContactReason::Cruise,
    });
    sim.flags.holding = false;
    sim.flags.sliding = true;
    sim.sync_previous_visual();
}

fn free_run_json(case_index: usize, sim: &Sim, evaluation: &Evaluation) -> Value {
    let corners: Vec<Value> = evaluation.corners.iter().map(|corner| {
        json!({
            "roadY":actual::number(corner.road_y),
            "roadVelY":actual::number(corner.road_vel_y),
            "cornerRelY":actual::number(corner.corner_rel_y),
            "cornerRelVelY":actual::number(corner.corner_rel_vel_y),
            "springForce":actual::number(corner.spring_force),
            "dampingForce":actual::number(corner.damping_force),
            "bumpStopForce":actual::number(corner.bump_stop_force),
            "remainingGapMm":actual::number(corner.remaining_gap_mm),
            "arbForce":actual::number(corner.arb_force),
            "force":actual::number(corner.force),
            "coilLength":actual::number(corner.coil_length),
            "motionRatio":actual::number(corner.motion_ratio),
            "coilSource":corner.coil_source,
            "fallbackReason":corner.fallback_reason.map_or(Value::Null, |value| Value::String(value.to_owned())),
            "tire":{
                "nextKappa":actual::number(corner.tire.next_kappa),
                "nextSigmaY":actual::number(corner.tire.next_sigma_y),
                "fMax":actual::number(corner.tire.f_max),
                "fx":actual::number(corner.tire.fx),
                "fy":actual::number(corner.tire.fy),
                "usage":actual::number(corner.tire.usage),
                "status":corner.tire.status.as_str(),
            }
        })
    }).collect();
    json!({
        "caseIndex":case_index,
        "sample":{
            "step":sim.step_count,
            "time":actual::number(sim.time),
            "state":{"wheelAngle":number_slice(&sim.state.wheel_angle)},
            "ev":{
                "force":vec3_array(evaluation.force),
                "moment":vec3_array(evaluation.moment),
                "momentParts":{
                    "normal":vec3_array(evaluation.moment_parts.normal),
                    "friction":vec3_array(evaluation.moment_parts.friction),
                    "impulse":vec3_array(evaluation.moment_parts.impulse),
                    "aero":vec3_array(evaluation.moment_parts.aero),
                },
                "aero":{
                    "downforceN":actual::number(evaluation.aero.downforce_n),
                    "dragN":actual::number(evaluation.aero.drag_n),
                },
                "corners":corners,
                "refPos":vec3_object(evaluation.ref_pos),
                "euler":{
                    "yaw":actual::number(evaluation.euler.x),
                    "pitch":actual::number(evaluation.euler.y),
                    "roll":actual::number(evaluation.euler.z),
                },
                "sumNormal":actual::number(evaluation.sum_normal),
                "demand":actual::number(evaluation.demand),
                "capacity":actual::number(evaluation.capacity),
                "accelLongG":actual::number(evaluation.accel_long_g),
                "accelLatG":actual::number(evaluation.accel_lat_g),
                "throttleEff":actual::number(evaluation.throttle_eff),
                "brakeEff":actual::number(evaluation.brake_eff),
            }
        }
    })
}

fn state_json(sim: &Sim) -> Value {
    let state = &sim.state;
    json!({
        "x":actual::number(state.position.x),"y":actual::number(state.position.y),"z":actual::number(state.position.z),
        "vx":actual::number(state.velocity.x),"vy":actual::number(state.velocity.y),"vz":actual::number(state.velocity.z),
        "qw":actual::number(state.quaternion.w),"qx":actual::number(state.quaternion.x),
        "qy":actual::number(state.quaternion.y),"qz":actual::number(state.quaternion.z),
        "wx":actual::number(state.omega_body.x),"wy":actual::number(state.omega_body.y),"wz":actual::number(state.omega_body.z),
        "wheelOmega":number_slice(&state.wheel_omega),"wheelAngle":number_slice(&state.wheel_angle),
    })
}

fn final_state_difference(expected: &Value, actual: &Value, path: &str) -> (Scalar, Option<Value>) {
    match expected {
        Value::Object(object) => {
            let mut max_abs: Scalar = 0.0;
            let mut first = None;
            for (key, expected) in object {
                let child_path = format!("{path}/{key}");
                let (child_max, child_first) = final_state_difference(
                    expected,
                    actual.get(key).unwrap_or(&Value::Null),
                    &child_path,
                );
                max_abs = scalar::js_max(max_abs, child_max);
                if first.is_none() {
                    first = child_first;
                }
            }
            (max_abs, first)
        }
        Value::Array(values) => {
            let mut max_abs: Scalar = 0.0;
            let mut first = None;
            for (index, expected) in values.iter().enumerate() {
                let child_path = format!("{path}/{index}");
                let (child_max, child_first) = final_state_difference(
                    expected,
                    actual.get(index).unwrap_or(&Value::Null),
                    &child_path,
                );
                max_abs = scalar::js_max(max_abs, child_max);
                if first.is_none() {
                    first = child_first;
                }
            }
            (max_abs, first)
        }
        _ => {
            let expected_number = expected.as_f64();
            let actual_number = actual.as_f64();
            let (max_abs, pass) = match (expected_number, actual_number) {
                (Some(expected), Some(actual)) => {
                    ((actual - expected).abs(), (actual - expected).abs() <= 1e-9)
                }
                _ => (0.0, expected == actual),
            };
            (
                max_abs,
                (!pass).then(
                    || json!({"path":path,"expected":expected,"actual":actual,"absError":max_abs}),
                ),
            )
        }
    }
}

fn free_run(root: &str) -> Result<(Vec<Value>, Vec<DriftCaseReport>), String> {
    let directed = json_at(root, "trim/cases.json")?;
    let directed_cases = case_rows(&directed)?;
    let document = json_at(root, "trim/free-run-cases.json")?;
    let cases = case_rows(&document)?;
    let mut rows = Vec::with_capacity(cases.len() * 101);
    let mut reports = Vec::with_capacity(cases.len());
    for (case_index, case) in cases.iter().enumerate() {
        let id = case
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("free-run case {case_index} missing id"))?;
        let directed_case = directed_cases
            .iter()
            .find(|candidate| candidate.get("id").and_then(Value::as_str) == Some(id))
            .ok_or_else(|| format!("free-run case {id} has no directed source"))?;
        let source = actual::parse_flat(
            directed_case
                .get("source")
                .expect("checked directed source"),
        )?;
        let mut sim = Sim::new(source);
        let trim = compute_trim(&TrimInput::new(&source).with_reference(&sim.reference));
        if !trim.feasible {
            return Err(format!(
                "free-run case {id} has infeasible trim {:?}",
                trim.reason
            ));
        }
        apply_trim(&mut sim, &trim);
        let v0 = scalar::js_hypot2(sim.state.velocity.x, sim.state.velocity.z);
        let h0 = sim.reference_point().y;
        let e0 = euler_from_quat(sim.state.quaternion);
        for step in 0..=500 {
            if step % 5 == 0 {
                let evaluation = sim.capture_committed();
                rows.push(free_run_json(case_index, &sim, &evaluation));
            }
            if step < 500 {
                sim.step(SIM_DT);
            }
        }
        let v1 = scalar::js_hypot2(sim.state.velocity.x, sim.state.velocity.z);
        let h1 = sim.reference_point().y;
        let e1 = euler_from_quat(sim.state.quaternion);
        let speed_relative = (v1 - v0).abs() / scalar::js_max(v0, 1.0);
        let heave = (h1 - h0).abs();
        let pitch = (e1.y - e0.y).abs();
        let roll = (e1.z - e0.z).abs();
        let max_drift = [speed_relative, heave, pitch, roll]
            .into_iter()
            .fold(0.0, scalar::js_max);
        let actual_state = state_json(&sim);
        let expected_state = case
            .get("finalState")
            .ok_or_else(|| format!("free-run case {id} missing finalState"))?;
        let (final_state_max_abs, mut first) =
            final_state_difference(expected_state, &actual_state, "/finalState");
        let drift_pass = max_drift < 1e-4;
        if !drift_pass && first.is_none() {
            first = Some(
                json!({"path":"/drift/max","actual":actual::number(max_drift),"absoluteTolerance":1e-4}),
            );
        }
        let pass = drift_pass && final_state_max_abs <= 1e-9 && sim.flags.finite;
        reports.push(DriftCaseReport {
            case_index,
            id: id.to_owned(),
            rows: 101,
            speed_relative,
            heave,
            pitch,
            roll,
            max_drift,
            final_state_max_abs,
            status: if pass { "pass" } else { "fail" },
            first_divergence: first,
        });
    }
    if rows.len() != 303 {
        return Err(format!("free-run actual rows {} != 303", rows.len()));
    }
    Ok((rows, reports))
}

/// Run actual Rust trim calculations through the common absolute-error gate.
pub fn verify_trim(options: &StaticVerifyOptions) -> Result<TrimVerifyReport, String> {
    let root = &options.golden;
    let all = options.suite == "all";
    let mut suites = Vec::new();
    let mut drift = Vec::new();
    if all || options.suite == "trim" {
        let table = table_with_case_labels(
            root,
            "trim/values.fsgv",
            "trim/cases.json",
            "limitLabel",
            "/trim/limitLabel",
        )?;
        suites.push(compare_suite(
            "trim",
            &table,
            "/trim",
            &directed_rows(root)?,
            options,
        )?);
    }
    if all || options.suite == "drift" {
        let table = table_at(root, "trim/free-run.fsgv")?;
        let (rows, reports) = free_run(root)?;
        drift = reports;
        suites.push(compare_suite(
            "trimFreeRun",
            &table,
            "/trimFreeRun",
            &rows,
            options,
        )?);
    }
    if all || options.suite == "random" {
        let table = table_with_case_labels(
            root,
            "random/trim.fsgv",
            "random/cases.json",
            "trimLimitLabel",
            "/randomTrim/limitLabel",
        )?;
        suites.push(compare_suite(
            "randomTrim",
            &table,
            "/randomTrim",
            &random_rows(root)?,
            options,
        )?);
    }
    if suites.is_empty() {
        return Err(format!(
            "unknown or empty suite {:?}; expected all, trim, drift, random",
            options.suite
        ));
    }
    let compared = suites.iter().map(|suite| suite.summary().0).sum();
    let table_divergences = suites.iter().map(|suite| suite.summary().1).sum::<u64>();
    let drift_divergences = drift.iter().filter(|case| case.status == "fail").count() as u64;
    let divergences = table_divergences + drift_divergences;
    let max_abs = suites
        .iter()
        .filter_map(|suite| suite.summary().2)
        .reduce(Scalar::max);
    let max_rel = suites
        .iter()
        .filter_map(|suite| suite.summary().3)
        .reduce(Scalar::max);
    let first_divergence = suites
        .iter()
        .find_map(|suite| suite.first())
        .and_then(|error| serde_json::to_value(error).ok())
        .or_else(|| drift.iter().find_map(|case| case.first_divergence.clone()));
    let pass = compared > 0 && divergences == 0;
    Ok(TrimVerifyReport {
        command: "verify-trim",
        status: if pass { "pass" } else { "fail" },
        physics_parity: if pass { "pass" } else { "fail" },
        compared,
        divergences,
        max_abs,
        max_rel,
        first_divergence,
        complete: !options.first_divergence || divergences == 0,
        suites,
        drift,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn label_mismatch_is_a_real_compared_divergence() {
        let root = concat!(env!("CARGO_MANIFEST_DIR"), "/golden/v0.8.0");
        let table = table_with_case_labels(
            root,
            "trim/values.fsgv",
            "trim/cases.json",
            "limitLabel",
            "/trim/limitLabel",
        )
        .unwrap();
        let mut rows = directed_rows(root).unwrap();
        rows[7]["limitLabel"] = Value::String("deliberately wrong".to_owned());
        let options = StaticVerifyOptions {
            golden: root.to_owned(),
            suite: "trim".to_owned(),
            first_divergence: false,
            max_errors: 10,
        };
        let report = compare_suite("trim", &table, "/trim", &rows, &options).unwrap();
        assert_eq!(report.summary().0, 588);
        assert_eq!(report.summary().1, 1);
        let first = serde_json::to_value(report.first().unwrap()).unwrap();
        assert_eq!(first["row"], 7);
        assert_eq!(first["path"], "/trim/limitLabel");
        assert_eq!(
            first["expected"],
            "推头饱和（前轴先达抓地极限） · 极限 1.36 G"
        );
        assert_eq!(first["actual"], "deliberately wrong");
    }
}
