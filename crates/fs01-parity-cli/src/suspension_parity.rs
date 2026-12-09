use crate::{
    actual,
    legacy_v08::compute_static_v08,
    package::{verify_suite_compared_count, VerifiedV080Golden, V080_EXPECTED_COMPARED_SUSPENSION},
    physics_parity::{FieldError, StaticVerifyOptions, SuiteReport},
    table::Table,
};
use fs01_math::{scalar, Quat, Scalar, Vec3};
use fs01_physics::{
    static_solver::SpringDesign,
    suspension::{
        rocker_angle_for_coil, rocker_residual_for_test, solve_corner, CornerSeed, CornerSolution,
        InstantRatioFilter, RockerSolution,
    },
};
use serde::Serialize;
use serde_json::{json, Value};

fn corner_name(index: usize) -> &'static str {
    ["FL", "FR", "RL", "RR"][index]
}

fn table_at(golden: &VerifiedV080Golden, path: &str) -> Result<Table, String> {
    golden.table(path)
}
fn json_at(golden: &VerifiedV080Golden, path: &str) -> Result<Value, String> {
    golden.json(path)
}

fn grid_envelopes(golden: &VerifiedV080Golden) -> Result<Vec<Value>, String> {
    let document = json_at(golden, "suspension/groups.json")?;
    let wheelbases = document
        .get("wheelbases")
        .and_then(Value::as_array)
        .ok_or_else(|| "suspension groups: missing wheelbases".to_owned())?;
    let travels = document
        .get("travelMm")
        .and_then(Value::as_array)
        .ok_or_else(|| "suspension groups: missing travelMm".to_owned())?;
    let groups = document
        .get("groups")
        .and_then(Value::as_array)
        .ok_or_else(|| "suspension groups: missing groups".to_owned())?;
    if groups.len() != wheelbases.len() * 5 {
        return Err("suspension groups: expected five steer groups per wheelbase".to_owned());
    }
    let mut rows = Vec::new();
    for (group_index, group) in groups.iter().enumerate() {
        let wheelbase = group
            .get("wheelbase")
            .and_then(Value::as_f64)
            .ok_or_else(|| format!("suspension group {group_index}: invalid wheelbase"))?;
        let steer_deg = group
            .get("steerDeg")
            .and_then(Value::as_f64)
            .ok_or_else(|| format!("suspension group {group_index}: invalid steerDeg"))?;
        let rack_shift = group
            .get("rackShift")
            .and_then(Value::as_f64)
            .ok_or_else(|| format!("suspension group {group_index}: invalid rackShift"))?;
        let source = actual::patched_flat(&json!({"wheelbase":wheelbase}))?;
        let reference = compute_static_v08(&source);
        let corners = &reference.suspension.corners;
        let body_quat = Quat::identity();
        for seed_mode in ["cold", "warm"] {
            for corner in corners {
                let mut warm_seed: Option<CornerSeed> = None;
                for travel in travels {
                    let travel_mm = travel
                        .as_f64()
                        .ok_or_else(|| format!("suspension group {group_index}: invalid travel"))?;
                    let input_seed = warm_seed;
                    let solved = solve_corner(
                        corner,
                        Vec3::new(0.0, -travel_mm / 1000.0, 0.0),
                        body_quat,
                        rack_shift,
                        input_seed,
                        true,
                        0.0,
                    );
                    if seed_mode == "warm" {
                        warm_seed = if solved.ok { Some(solved.seed) } else { None };
                    }
                    rows.push(json!({
                        "wheelbase":actual::number(wheelbase),
                        "steerDeg":actual::number(steer_deg),
                        "travelMm":actual::number(travel_mm),
                        "rackShift":actual::number(rack_shift),
                        "corner":corner_name(corner.index),
                        "seedMode":seed_mode,
                        "inputSeed":actual::corner_seed_json(input_seed),
                        "result":actual::corner_solution_json(&solved),
                    }));
                }
            }
        }
    }
    Ok(rows)
}

fn sim_rotate(q: Quat, v: Vec3) -> Vec3 {
    let tx = 2.0 * (q.y * v.z - q.z * v.y);
    let ty = 2.0 * (q.z * v.x - q.x * v.z);
    let tz = 2.0 * (q.x * v.y - q.y * v.x);
    Vec3::new(
        v.x + q.w * tx + (q.y * tz - q.z * ty),
        v.y + q.w * ty + (q.z * tx - q.x * tz),
        v.z + q.w * tz + (q.x * ty - q.y * tx),
    )
}

fn required_number(value: &Value, key: &str) -> Result<Scalar, String> {
    value
        .get(key)
        .and_then(Value::as_f64)
        .ok_or_else(|| format!("degraded case: missing or invalid {key}"))
}

fn required_array4(value: &Value, key: &str) -> Result<[Scalar; 4], String> {
    let values = value
        .get(key)
        .and_then(Value::as_array)
        .ok_or_else(|| format!("degraded case: missing {key}"))?;
    if values.len() != 4 {
        return Err(format!("degraded case: {key} must contain four values"));
    }
    let mut output = [0.0; 4];
    for (index, value) in values.iter().enumerate() {
        output[index] = value
            .as_f64()
            .ok_or_else(|| format!("degraded case: invalid {key}[{index}]"))?;
    }
    Ok(output)
}

fn quat_from_state(state: &Value) -> Result<Quat, String> {
    Ok(Quat::new(
        required_number(state, "qw")?,
        required_number(state, "qx")?,
        required_number(state, "qy")?,
        required_number(state, "qz")?,
    ))
}

fn design_ratio(row: &SpringDesign) -> Scalar {
    if row.d_ld_delta.abs() > 1e-6 {
        row.d_ld_delta.abs()
    } else {
        0.5
    }
}

fn mechanism_forces(
    row: &SpringDesign,
    solved: &CornerSolution,
    accepted_ratio: Scalar,
    relative_velocity: Scalar,
) -> (Scalar, Scalar) {
    let d_ld_delta = -accepted_ratio;
    let length_dot = d_ld_delta * -relative_velocity;
    let s_th = solved
        .d_theta_dy
        .filter(|value| value.is_finite())
        .unwrap_or(row.d_theta_dy);
    (
        -row.torsion_rate * (solved.rocker_angle - row.ref_angle) * s_th,
        row.coil_damping * length_dot * d_ld_delta,
    )
}

fn degraded_envelopes(golden: &VerifiedV080Golden) -> Result<Vec<Value>, String> {
    let document = json_at(golden, "suspension/degraded-cases.json")?;
    let cases = document
        .get("cases")
        .and_then(Value::as_array)
        .ok_or_else(|| "degraded cases: missing cases".to_owned())?;
    let mut output = Vec::new();
    for case in cases {
        let source = case
            .get("source")
            .ok_or_else(|| "degraded case: missing source".to_owned())?;
        let reference = compute_static_v08(&actual::parse_flat(source)?);
        let state = case
            .get("evaluationState")
            .ok_or_else(|| "degraded case: missing evaluationState".to_owned())?;
        let cg = Vec3::new(
            required_number(state, "x")?,
            required_number(state, "y")?,
            required_number(state, "z")?,
        );
        let q = quat_from_state(state)?;
        let velocity = Vec3::new(
            required_number(state, "vx")?,
            required_number(state, "vy")?,
            required_number(state, "vz")?,
        );
        let omega_body = Vec3::new(
            required_number(state, "wx")?,
            required_number(state, "wy")?,
            required_number(state, "wz")?,
        );
        let omega_road = sim_rotate(q, omega_body);
        let cg_body = reference.cg_body;
        let body_pos = cg.sub(sim_rotate(q, cg_body));
        let rack_shift = required_number(case, "rackShift")?;
        let road_y = required_array4(case, "roadY")?;
        let road_velocity = required_array4(case, "roadVelY")?;
        let seed_rows = case
            .get("cornerSeed")
            .and_then(Value::as_array)
            .ok_or_else(|| "degraded case: missing cornerSeed".to_owned())?;
        let ratio_rows = case
            .get("cornerRatio")
            .and_then(Value::as_array)
            .ok_or_else(|| "degraded case: missing cornerRatio".to_owned())?;
        if seed_rows.len() != 4 || ratio_rows.len() != 4 {
            return Err(
                "degraded case: cornerSeed/cornerRatio must contain four entries".to_owned(),
            );
        }
        let mut seeds = [None, None, None, None];
        let mut ratio_filter = InstantRatioFilter::new();
        for index in 0..4 {
            let seed = &seed_rows[index];
            if !seed.is_null() {
                seeds[index] = Some(CornerSeed {
                    th_l: required_number(seed, "thL")?,
                    th_u: required_number(seed, "thU")?,
                    spin: required_number(seed, "spin")?,
                    rocker_angle: required_number(seed, "rockerAngle")?,
                });
            }
            let previous = match &ratio_rows[index] {
                Value::Null => None,
                Value::Number(number) => Some(
                    number
                        .as_f64()
                        .ok_or_else(|| format!("degraded case: invalid cornerRatio[{index}]"))?,
                ),
                _ => return Err(format!("degraded case: invalid cornerRatio[{index}]")),
            };
            ratio_filter.evaluate(
                index,
                previous,
                design_ratio(&reference.spring_design[index]),
            );
        }

        let mut solutions: Vec<CornerSolution> = Vec::new();
        let mut spring_force = [0.0; 4];
        let mut damping_force = [0.0; 4];
        let mut bump_force = [0.0; 4];
        let mut rel_y = [0.0; 4];
        let mut coil_source = ["none"; 4];
        let mut fallback_reason = [None; 4];
        for (index, corner) in reference.suspension.corners.iter().enumerate() {
            let wheel = corner.wheel;
            let row = reference.spring_design[index];
            let arm = Vec3::new(wheel.x - cg_body.x, -cg_body.y, wheel.z - cg_body.z);
            let arm_road = sim_rotate(q, arm);
            let corner_y = cg.y + arm_road.y;
            let corner_velocity =
                velocity.y + (omega_road.z * arm_road.x - omega_road.x * arm_road.z);
            rel_y[index] = corner_y - road_y[index];
            let rel_vel = corner_velocity - road_velocity[index];
            let mut solved = solve_corner(
                corner,
                body_pos,
                q,
                rack_shift,
                seeds[index],
                true,
                road_y[index],
            );
            seeds[index] = Some(solved.seed);
            let ratio_check = ratio_filter.evaluate(index, solved.motion_ratio, design_ratio(&row));
            if solved.ok && ratio_check.ok {
                coil_source[index] = "mechanism";
                (spring_force[index], damping_force[index]) =
                    mechanism_forces(&row, &solved, ratio_check.ratio, rel_vel);
            } else {
                let d_ld_delta = row.d_ld_delta;
                let design_y = if row.design_corner_y == 0.0 {
                    0.0
                } else {
                    row.design_corner_y
                };
                let fallback_travel = scalar::clamp(rel_y[index] - design_y, -0.08, 0.08);
                let fallback_speed = scalar::clamp(rel_vel, -2.0, 2.0);
                let length_dot = -d_ld_delta * fallback_speed;
                fallback_reason[index] = Some(if !solved.converged {
                    "frame"
                } else if !solved.rocker.feasible {
                    "rocker"
                } else {
                    "ratio"
                });
                solved.ok = false;
                let fallback = rocker_angle_for_coil(
                    corner,
                    row.length0 - d_ld_delta * fallback_travel,
                    Some(solved.rocker.angle),
                );
                solved.rocker_angle = fallback.angle;
                solved.seed.rocker_angle = fallback.angle;
                solved.rocker = RockerSolution {
                    angle: fallback.angle,
                    residual: rocker_residual_for_test(corner, solved.push_point, fallback.angle),
                    feasible: false,
                    branch: 0,
                };
                coil_source[index] = "fallback";
                spring_force[index] = scalar::clamp(
                    -row.torsion_rate * (fallback.angle - row.ref_angle) * row.d_theta_dy,
                    -20000.0,
                    20000.0,
                );
                damping_force[index] = scalar::clamp(
                    row.coil_damping * length_dot * d_ld_delta,
                    -20000.0,
                    20000.0,
                );
            }
            let design_y = if row.design_corner_y == 0.0 {
                0.0
            } else {
                row.design_corner_y
            };
            let gap = if row.bump_stop_gap.is_finite() {
                row.bump_stop_gap
            } else {
                0.05
            };
            let comp_travel = scalar::js_max(0.0, design_y - rel_y[index]);
            let remaining_gap = gap - comp_travel;
            if remaining_gap < 0.0 {
                let penetration = -remaining_gap;
                let penetration_ratio = penetration / (penetration + 0.012);
                let elastic = 420000.0 * penetration * penetration_ratio;
                let viscous = 4500.0 * penetration_ratio * -rel_vel;
                bump_force[index] = scalar::js_max(0.0, elastic + viscous);
            }
            solutions.push(solved);
        }
        let mut arb_force = [0.0; 4];
        for pair in [[0, 1], [2, 3]] {
            let rate = if pair[0] < 2 {
                reference.arb_rate.front
            } else {
                reference.arb_rate.rear
            };
            let delta = rel_y[pair[0]] - rel_y[pair[1]];
            arb_force[pair[0]] = -rate * delta;
            arb_force[pair[1]] = rate * delta;
        }
        for (index, solved) in solutions.iter().enumerate() {
            let raw =
                spring_force[index] + damping_force[index] + bump_force[index] + arb_force[index];
            let force = scalar::js_max(0.0, raw);
            output.push(json!({
                "case":case.get("id").cloned().unwrap_or(Value::Null),
                "corner":corner_name(index),
                "coilSource":coil_source[index],
                "fallbackReason":fallback_reason[index],
                "springForce":actual::number(spring_force[index]),
                "dampingForce":actual::number(damping_force[index]),
                "force":actual::number(force),
                "contact":actual::contact_array(solved.contact_road),
                "solved":actual::corner_solution_json(solved),
            }));
        }
    }
    Ok(output)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SuspensionVerifyReport {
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

pub fn verify_suspension(options: &StaticVerifyOptions) -> Result<SuspensionVerifyReport, String> {
    let golden = VerifiedV080Golden::open(&options.golden)?;
    let mut suites = Vec::new();
    let all = options.suite == "all";
    if all || options.suite == "grid" {
        let table = table_at(&golden, "suspension/grid.fsgv")?;
        suites.push(crate::physics_parity::compare_suite(
            "suspensionGrid",
            &table,
            "/suspension",
            &grid_envelopes(&golden)?,
            options,
        )?);
    }
    if all || options.suite == "degraded" {
        let table = table_at(&golden, "suspension/degraded.fsgv")?;
        suites.push(crate::physics_parity::compare_suite(
            "suspensionDegraded",
            &table,
            "/degraded",
            &degraded_envelopes(&golden)?,
            options,
        )?);
    }
    if suites.is_empty() {
        return Err(format!(
            "unknown or empty suspension suite {:?}; expected all, grid, degraded",
            options.suite
        ));
    }
    let compared = suites.iter().map(|suite| suite.summary().0).sum();
    let divergences = suites.iter().map(|suite| suite.summary().1).sum::<u64>();
    if all && (!options.first_divergence || divergences == 0) {
        verify_suite_compared_count(
            "verify-suspension",
            compared,
            V080_EXPECTED_COMPARED_SUSPENSION,
        )?;
    }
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
    let first = suites.iter().find_map(|suite| suite.first());
    let pass = compared > 0 && divergences == 0;
    Ok(SuspensionVerifyReport {
        command: "verify-suspension",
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

    #[test]
    fn grid_suite_is_real_physics_parity() {
        let report = verify_suspension(&StaticVerifyOptions {
            golden: concat!(env!("CARGO_MANIFEST_DIR"), "/golden/v0.8.0").to_owned(),
            suite: "grid".to_owned(),
            first_divergence: false,
            max_errors: 4,
        })
        .expect("suspension grid");
        assert_eq!(report.status, "pass");
        assert_eq!(report.physics_parity, "pass");
        assert_eq!(report.divergences, 0);
        assert_eq!(report.suites[0].summary().0, 2200 * 57);
    }

    #[test]
    fn degraded_suite_uses_fixture_inputs_and_real_force_chain() {
        let report = verify_suspension(&StaticVerifyOptions {
            golden: concat!(env!("CARGO_MANIFEST_DIR"), "/golden/v0.8.0").to_owned(),
            suite: "degraded".to_owned(),
            first_divergence: false,
            max_errors: 4,
        })
        .expect("suspension degraded");
        assert_eq!(report.status, "pass");
        assert_eq!(report.physics_parity, "pass");
        assert_eq!(report.divergences, 0);
        assert_eq!(report.suites[0].summary().0, 4 * 56);
        assert!(report.suites[0]
            .summary()
            .2
            .is_some_and(|value| value <= 1e-12));
    }

    #[test]
    fn first_valid_ratio_enters_mechanism_force_chain() {
        let model = fs01_physics::static_solver::compute_static(
            &fs01_physics::config::PhysicsInputV1::f1_2026_default(),
        );
        let row = model.spring_design[0];
        let solved = solve_corner(
            &model.suspension.corners[0],
            Vec3::new(0.0, model.design_pose.heave, 0.0),
            Quat::identity(),
            0.0,
            None,
            true,
            0.0,
        );
        let mut ratios = InstantRatioFilter::new();
        assert_eq!(ratios.previous(0), None);
        let accepted = ratios.evaluate(0, solved.motion_ratio, design_ratio(&row));
        assert!(
            solved.ok && accepted.ok,
            "first valid ratio must enter mechanism path"
        );
        let coil_source = if solved.ok && accepted.ok {
            "mechanism"
        } else {
            "fallback"
        };
        assert_eq!(coil_source, "mechanism");
        let (spring, damping) = mechanism_forces(&row, &solved, accepted.ratio, 0.0);
        assert!((spring - model.base_loads[0]).abs() <= 1e-12);
        assert_eq!(damping, 0.0);
        assert_eq!(ratios.previous(0), solved.motion_ratio);
    }

    #[test]
    fn grid_covers_both_seed_modes_and_rocker_branches() {
        let golden =
            VerifiedV080Golden::open(concat!(env!("CARGO_MANIFEST_DIR"), "/golden/v0.8.0"))
                .expect("v0.8.0 golden");
        let rows = grid_envelopes(&golden).expect("grid envelopes");
        let mut cold = 0;
        let mut warm = 0;
        let mut positive_branch = false;
        let mut negative_branch = false;
        for row in rows {
            match row.get("seedMode").and_then(Value::as_str) {
                Some("cold") => cold += 1,
                Some("warm") => warm += 1,
                other => panic!("invalid seed mode {other:?}"),
            }
            match row.pointer("/result/rocker/branch").and_then(Value::as_i64) {
                Some(1) => positive_branch = true,
                Some(-1) => negative_branch = true,
                _ => {}
            }
        }
        assert_eq!((cold, warm), (1100, 1100));
        assert!(positive_branch && negative_branch);
    }
}
