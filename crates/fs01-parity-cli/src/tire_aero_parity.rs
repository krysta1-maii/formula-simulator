use crate::{
    actual,
    package::{verify_suite_compared_count, VerifiedV080Golden, V080_EXPECTED_COMPARED_TIRE_AERO},
    physics_parity::{FieldError, StaticVerifyOptions, SuiteReport},
    table::Table,
};
use fs01_math::{scalar, Quat, Scalar, Vec3};
use fs01_physics::{
    aero::{self, AeroConfig, AeroResult},
    config::{PhysicsInputV1, TireCompound},
    static_solver::compute_static,
    tire::{self, TireParams, TireResult, COMPOUNDS},
};
use serde::Serialize;
use serde_json::{json, Value};

fn table_at(golden: &VerifiedV080Golden, path: &str) -> Result<Table, String> {
    golden.table(path)
}

fn tire_params_json(params: &TireParams) -> Value {
    json!({
        "normalN":actual::number(params.normal_n),
        "surfaceGrip":actual::number(params.surface_grip),
        "compound":params.compound.as_str(),
        "tireWidth":actual::number(params.tire_width),
        "vPatchX":actual::number(params.v_patch_x),
        "vPatchZ":actual::number(params.v_patch_z),
        "fwdX":actual::number(params.fwd_x),
        "fwdZ":actual::number(params.fwd_z),
        "rightX":actual::number(params.right_x),
        "rightZ":actual::number(params.right_z),
        "wheelOmega":actual::number(params.wheel_omega),
        "wheelRadius":actual::number(params.wheel_radius),
        "prevKappa":actual::number(params.prev_kappa),
        "prevSigmaY":actual::number(params.prev_sigma_y),
        "dt":actual::number(params.dt),
        "braking":params.braking,
        "driving":params.driving,
    })
}

fn tire_result_json(result: &TireResult) -> Value {
    json!({
        "vLong":actual::number(result.v_long),
        "vLat":actual::number(result.v_lat),
        "vWheel":actual::number(result.v_wheel),
        "kappaSS":actual::number(result.kappa_ss),
        "sigmaYSS":actual::number(result.sigma_y_ss),
        "nextKappa":actual::number(result.next_kappa),
        "nextSigmaY":actual::number(result.next_sigma_y),
        "alphaDeg":actual::number(result.alpha_deg),
        "muEff":actual::number(result.mu_eff),
        "fMax":actual::number(result.f_max),
        "fx":actual::number(result.fx),
        "fy":actual::number(result.fy),
        "forceRoadX":actual::number(result.force_road_x),
        "forceRoadZ":actual::number(result.force_road_z),
        "usage":actual::number(result.usage),
        "dFxDomega":actual::number(result.d_fx_domega),
        "status":result.status.as_str(),
    })
}

fn params_for_slip(
    compound: TireCompound,
    normal_n: Scalar,
    kappa: Scalar,
    sigma_y: Scalar,
) -> TireParams {
    let v_long = if kappa < 0.0 {
        20.0
    } else {
        20.0 * (1.0 - kappa)
    };
    let v_wheel = if kappa < 0.0 {
        20.0 * (1.0 + kappa)
    } else {
        20.0
    };
    let v_lat = -sigma_y * scalar::js_max(v_long.abs(), 0.8);
    TireParams {
        normal_n,
        surface_grip: 1.4,
        compound,
        tire_width: tire::TIRE_WIDTH_REF,
        v_patch_x: v_long,
        v_patch_z: v_lat,
        fwd_x: 1.0,
        fwd_z: 0.0,
        right_x: 0.0,
        right_z: 1.0,
        wheel_omega: v_wheel / 0.36,
        wheel_radius: 0.36,
        prev_kappa: 0.0,
        prev_sigma_y: 0.0,
        dt: 0.0,
        braking: kappa < 0.0,
        driving: kappa > 0.0,
    }
}

fn ellipse_envelopes() -> Vec<Value> {
    let slips = [-0.4, -0.2, -0.1, -0.05, 0.0, 0.05, 0.1, 0.2, 0.4];
    let loads = [0.0, 1e-6, 1.0, 500.0, 2000.0, 6000.0];
    let mut rows = Vec::with_capacity(1944);
    let mut result = TireResult::default();
    for compound in COMPOUNDS {
        for normal_n in loads {
            for kappa in slips {
                for sigma_y in slips {
                    let params = params_for_slip(compound, normal_n, kappa, sigma_y);
                    tire::evaluate_corner_into(&params, &mut result);
                    rows.push(json!({
                        "compound":compound.as_str(),
                        "kappaTarget":actual::number(kappa),
                        "sigmaYTarget":actual::number(sigma_y),
                        "params":tire_params_json(&params),
                        "result":tire_result_json(&result),
                    }));
                }
            }
        }
    }
    rows
}

fn focused_envelopes() -> Vec<Value> {
    let speeds = [0.0, 0.4, 0.79, 0.8, 0.81, 1.2, -0.8];
    let mut rows = Vec::with_capacity(532);
    let mut result = TireResult::default();
    for compound in COMPOUNDS {
        for v_long in speeds {
            for v_wheel in speeds {
                let params = TireParams {
                    normal_n: 2000.0,
                    surface_grip: 1.4,
                    compound,
                    tire_width: tire::TIRE_WIDTH_REF,
                    v_patch_x: v_long,
                    v_patch_z: 0.3,
                    fwd_x: 1.0,
                    fwd_z: 0.0,
                    right_x: 0.0,
                    right_z: 1.0,
                    wheel_omega: v_wheel / 0.36,
                    wheel_radius: 0.36,
                    prev_kappa: 0.1,
                    prev_sigma_y: -0.1,
                    dt: 0.002,
                    braking: v_wheel < v_long,
                    driving: v_wheel > v_long,
                };
                tire::evaluate_corner_into(&params, &mut result);
                rows.push(json!({
                    "family":actual::number(0.0),
                    "params":tire_params_json(&params),
                    "result":tire_result_json(&result),
                }));
            }
        }
        for surface_grip in [0.2, 1.8] {
            for tire_width in [0.24, 0.5] {
                let mut params = params_for_slip(compound, 3000.0, 0.1, 0.1);
                params.surface_grip = surface_grip;
                params.tire_width = tire_width;
                params.dt = 0.002;
                tire::evaluate_corner_into(&params, &mut result);
                rows.push(json!({
                    "family":actual::number(1.0),
                    "params":tire_params_json(&params),
                    "result":tire_result_json(&result),
                }));
            }
        }
        let mut kappa = 0.0;
        let mut sigma_y = 0.0;
        for step in 0..80 {
            let params = TireParams {
                normal_n: 2000.0,
                surface_grip: 1.4,
                compound,
                tire_width: tire::TIRE_WIDTH_REF,
                v_patch_x: 25.0,
                v_patch_z: 2.0,
                fwd_x: 1.0,
                fwd_z: 0.0,
                right_x: 0.0,
                right_z: 1.0,
                wheel_omega: 27.0 / 0.36,
                wheel_radius: 0.36,
                prev_kappa: kappa,
                prev_sigma_y: sigma_y,
                dt: 0.002,
                braking: false,
                driving: true,
            };
            tire::evaluate_corner_into(&params, &mut result);
            rows.push(json!({
                "family":actual::number(2.0),
                "relaxationStep":actual::number(step as Scalar),
                "params":tire_params_json(&params),
                "result":tire_result_json(&result),
            }));
            kappa = result.next_kappa;
            sigma_y = result.next_sigma_y;
        }
    }
    rows
}

fn vec3_object(value: Vec3) -> Value {
    json!({
        "x":actual::number(value.x),
        "y":actual::number(value.y),
        "z":actual::number(value.z),
    })
}

fn vec3_array(value: Vec3) -> Value {
    Value::Array(vec![
        actual::number(value.x),
        actual::number(value.y),
        actual::number(value.z),
    ])
}

fn aero_config_json(config: &AeroConfig) -> Value {
    json!({
        "enabled":config.enabled,
        "rho":actual::number(config.rho),
        "refClA":actual::number(config.ref_cl_a),
        "refCdA":actual::number(config.ref_cd_a),
        "clA":actual::number(config.cl_a),
        "cdA":actual::number(config.cd_a),
        "aeroLevel":actual::number(config.aero_level),
        "aeroBalancePct":actual::number(config.aero_balance_pct),
        "frontShare":actual::number(config.front_share),
        "xCoP":actual::number(config.x_cop),
        "yCoP":actual::number(config.y_cop),
        "zCoP":actual::number(config.z_cop),
        "copBody":vec3_object(config.cop_body),
    })
}

fn aero_result_json(result: &AeroResult) -> Value {
    json!({
        "enabled":result.enabled,
        "speed":actual::number(result.speed),
        "qBar":actual::number(result.q_bar),
        "clA":actual::number(result.cl_a),
        "cdA":actual::number(result.cd_a),
        "aeroLevel":actual::number(result.aero_level),
        "aeroBalancePct":actual::number(result.aero_balance_pct),
        "xCoP":actual::number(result.x_cop),
        "downforceN":actual::number(result.downforce_n),
        "downforceFrontEqN":actual::number(result.downforce_front_eq_n),
        "downforceRearEqN":actual::number(result.downforce_rear_eq_n),
        "dragN":actual::number(result.drag_n),
        "downforceRoad":vec3_array(result.downforce_road),
        "dragRoad":vec3_array(result.drag_road),
        "copRoad":vec3_array(result.cop_road),
    })
}

fn aero_envelopes() -> Result<Vec<Value>, String> {
    let base_input = PhysicsInputV1::f1_2026_default();
    let reference = compute_static(&base_input);
    let mut rows = Vec::with_capacity(72);
    let mut result = AeroResult::default();
    for aero_level in [0.0, 65.0, 100.0] {
        for aero_balance in [38.0, 44.0, 52.0] {
            let mut input = base_input.clone();
            input.setup.aero_level = aero_level;
            input.setup.aero_balance = aero_balance;
            let config = aero::config_from_input(&input, reference.dims.l);
            for speed in [0.0, 30.0, 60.0, 90.0] {
                for yaw_deg in [0.0, 15.0] {
                    let half = yaw_deg * scalar::PI / 360.0;
                    let q = Quat::new(scalar::cos(half), 0.0, scalar::sin(half), 0.0);
                    let velocity = Vec3::new(speed, 0.0, 0.0);
                    aero::evaluate_into(
                        Some(&config),
                        Vec3::zero(),
                        q,
                        reference.cg_body,
                        velocity,
                        &mut result,
                    );
                    rows.push(json!({
                        "aeroLevel":actual::number(aero_level),
                        "aeroBalance":actual::number(aero_balance),
                        "yawDeg":actual::number(yaw_deg),
                        "config":aero_config_json(&config),
                        "q":vec![
                            actual::number(q.w), actual::number(q.x),
                            actual::number(q.y), actual::number(q.z)
                        ],
                        "velocity":vec3_array(velocity),
                        "result":aero_result_json(&result),
                    }));
                }
            }
        }
    }
    Ok(rows)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TireAeroVerifyReport {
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

pub fn verify_tire_aero(options: &StaticVerifyOptions) -> Result<TireAeroVerifyReport, String> {
    let golden = VerifiedV080Golden::open(&options.golden)?;
    let mut suites = Vec::new();
    let all = options.suite == "all";
    if all || options.suite == "ellipse" {
        let table = table_at(&golden, "tire/ellipse.fsgv")?;
        suites.push(crate::physics_parity::compare_suite(
            "tireEllipse",
            &table,
            "/tire",
            &ellipse_envelopes(),
            options,
        )?);
    }
    if all || options.suite == "focused" {
        let table = table_at(&golden, "tire/focused.fsgv")?;
        suites.push(crate::physics_parity::compare_suite(
            "tireFocused",
            &table,
            "/tireFocused",
            &focused_envelopes(),
            options,
        )?);
    }
    if all || options.suite == "aero" {
        let table = table_at(&golden, "unit/aero.fsgv")?;
        suites.push(crate::physics_parity::compare_suite(
            "aero",
            &table,
            "/aero",
            &aero_envelopes()?,
            options,
        )?);
    }
    if suites.is_empty() {
        return Err(format!(
            "unknown or empty tire/aero suite {:?}; expected all, ellipse, focused, aero",
            options.suite
        ));
    }
    let compared = suites.iter().map(|suite| suite.summary().0).sum();
    let divergences = suites.iter().map(|suite| suite.summary().1).sum::<u64>();
    if all && (!options.first_divergence || divergences == 0) {
        verify_suite_compared_count(
            "verify-tire-aero",
            compared,
            V080_EXPECTED_COMPARED_TIRE_AERO,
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
    Ok(TireAeroVerifyReport {
        command: "verify-tire-aero",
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

    fn options(suite: &str) -> StaticVerifyOptions {
        StaticVerifyOptions {
            golden: concat!(env!("CARGO_MANIFEST_DIR"), "/golden/v0.8.0").to_owned(),
            suite: suite.to_owned(),
            first_divergence: false,
            max_errors: 8,
        }
    }

    #[test]
    fn ellipse_is_1944_rows_of_real_rust_physics_parity() {
        let report = verify_tire_aero(&options("ellipse")).expect("ellipse parity");
        assert_eq!(report.status, "pass");
        assert_eq!(report.physics_parity, "pass");
        assert_eq!(report.divergences, 0);
        assert_eq!(report.compared, 1944 * 37);
        assert!(report.max_abs.is_some_and(|value| value <= 1e-12));
    }

    #[test]
    fn focused_is_532_rows_including_relaxation_and_state_boundaries() {
        let report = verify_tire_aero(&options("focused")).expect("focused parity");
        assert_eq!(report.status, "pass");
        assert_eq!(report.divergences, 0);
        assert_eq!(report.compared, 532 * 35);
        assert!(report.max_abs.is_some_and(|value| value <= 1e-12));
    }

    #[test]
    fn aero_is_72_rows_of_cop_drag_and_balance_parity() {
        let report = verify_tire_aero(&options("aero")).expect("aero parity");
        assert_eq!(report.status, "pass");
        assert_eq!(report.divergences, 0);
        assert_eq!(report.compared, 72 * 46);
        assert!(report.max_abs.is_some_and(|value| value <= 1e-12));
    }
}
