extern crate alloc;

use alloc::{
    format,
    string::{String, ToString},
    vec,
    vec::Vec,
};
use fs01_math::{scalar, Quat, Scalar, Vec3};

use crate::{
    aero,
    config::{
        AxleMechanismSpecV1, MotionClassification, PhysicsInputV1, DESIGN_RIDE_HEIGHT_F,
        DESIGN_RIDE_HEIGHT_R, GRAVITY,
    },
    static_solver::{compute_static, StaticReference},
    suspension::{
        corner_jacobian_det, derive_axle_assembly_pose, rocker_reachability_margin_m,
        suspension_build_from_spec, wishbone_circle_margin, CornerGeometry, SuspensionGeometry,
    },
    tire,
    trim::{compute_trim, evaluate_trim_envelope_warm, TrimInput, TrimResult, TrimWarmStart},
};

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct ConstraintViolationV1 {
    pub id: String,
    pub margin: Scalar,
    pub unit: String,
    pub message: String,
    pub involved_paths: Vec<String>,
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct ParameterFeasibilitySliceV1 {
    pub path: String,
    pub intervals: Vec<[Scalar; 2]>,
    pub best_approach_value: Scalar,
    pub min_violation_margin: Scalar,
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct FeasibilityReportV1 {
    pub feasible: bool,
    pub violations: Vec<ConstraintViolationV1>,
    pub slices: Vec<ParameterFeasibilitySliceV1>,
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct ParameterRangeSpecV1 {
    pub path: String,
    pub min: Scalar,
    pub max: Scalar,
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct FeasibilityEvalRequest {
    pub input: PhysicsInputV1,
    pub parameter_ranges: Vec<ParameterRangeSpecV1>,
}

const COARSE_POINTS: usize = 17;
const BISECT_STEPS: usize = 4;
const TRAVEL_SAMPLES_M: [Scalar; 5] = [-0.045, -0.022, 0.0, 0.022, 0.045];

const MASK_MASS_DRY: u32 = 1 << 0;
const MASK_FUEL: u32 = 1 << 1;
const MASK_INERTIA: u32 = 1 << 2;
const MASK_WHEEL_R: u32 = 1 << 3;
const MASK_TIRE_W: u32 = 1 << 4;
const MASK_TORQUE: u32 = 1 << 5;
const MASK_AERO_REF: u32 = 1 << 6;
const MASK_WEIGHT_PCT: u32 = 1 << 7;
const MASK_CG_H: u32 = 1 << 8;
const MASK_CG_LAT: u32 = 1 << 9;
const MASK_STIFF: u32 = 1 << 10;
const MASK_DAMP: u32 = 1 << 11;
const MASK_ARB: u32 = 1 << 12;
const MASK_BUMP_GAP: u32 = 1 << 13;
const MASK_BRAKE_BIAS: u32 = 1 << 14;
const MASK_AERO_SETUP: u32 = 1 << 15;
const MASK_SPEED: u32 = 1 << 16;
const MASK_LAT_G: u32 = 1 << 17;
const MASK_SLOPE_BANK: u32 = 1 << 18;
const MASK_GRIP: u32 = 1 << 19;
const MASK_FRONT_GEOM: u32 = 1 << 20;
const MASK_REAR_GEOM: u32 = 1 << 21;
const MASK_FRONT_ROD: u32 = 1 << 22;
const MASK_REAR_ROD: u32 = 1 << 23;
const MASK_STATIC_EQ: u32 = 1 << 24;
const MASK_TRIM: u32 = 1 << 25;

const ALL_CONSTRAINTS_MASK: u32 = (1 << 26) - 1;

fn path_dependency_mask(path: &str) -> u32 {
    match path {
        "vehicle.dryMass" => MASK_MASS_DRY | MASK_CG_H | MASK_STATIC_EQ | MASK_TRIM,
        "vehicle.inertiaScale" => MASK_INERTIA,
        "vehicle.wheelRadius" => {
            MASK_WHEEL_R | MASK_FRONT_GEOM | MASK_REAR_GEOM | MASK_FRONT_ROD | MASK_REAR_ROD | MASK_STATIC_EQ | MASK_TRIM
        }
        "vehicle.tireWidthF" | "vehicle.tireWidthR" => MASK_TIRE_W | MASK_TRIM,
        "vehicle.maxDriveTorque" | "vehicle.maxBrakeTorque" => MASK_TORQUE | MASK_TRIM,
        "vehicle.aeroRefClA" | "vehicle.aeroRefCdA" => MASK_AERO_REF | MASK_TRIM,
        "setup.fuelMass" => MASK_FUEL | MASK_MASS_DRY | MASK_CG_H | MASK_STATIC_EQ | MASK_TRIM,
        "setup.frontWeightPct" => MASK_WEIGHT_PCT | MASK_STATIC_EQ | MASK_TRIM,
        "setup.cgHeight" => MASK_CG_H | MASK_STATIC_EQ | MASK_TRIM,
        "setup.cgLateral" => MASK_CG_LAT | MASK_STATIC_EQ | MASK_TRIM,
        "setup.torsionRateF" | "setup.torsionRateR" => MASK_STIFF | MASK_STATIC_EQ | MASK_TRIM,
        "setup.damperRateF" | "setup.damperRateR" => MASK_DAMP,
        "setup.arbRateF" | "setup.arbRateR" => MASK_ARB | MASK_STATIC_EQ | MASK_TRIM,
        "setup.bumpStopGapF" | "setup.bumpStopGapR" => MASK_BUMP_GAP | MASK_STATIC_EQ | MASK_TRIM,
        "setup.rodLengthDeltaMmF" => MASK_FRONT_ROD | MASK_STATIC_EQ | MASK_TRIM,
        "setup.rodLengthDeltaMmR" => MASK_REAR_ROD | MASK_STATIC_EQ | MASK_TRIM,
        "setup.tieRodDeltaMmF" | "setup.camberShimDegF" => MASK_FRONT_GEOM | MASK_FRONT_ROD,
        "setup.tieRodDeltaMmR" | "setup.camberShimDegR" => MASK_REAR_GEOM | MASK_REAR_ROD,
        "setup.brakeBias" => MASK_BRAKE_BIAS,
        "setup.aeroLevel" | "setup.aeroBalance" => MASK_AERO_SETUP | MASK_TRIM,
        "boundary.speedKph" => MASK_SPEED | MASK_TRIM,
        "boundary.targetLatG" => MASK_LAT_G | MASK_TRIM,
        "boundary.slopeDeg" | "boundary.bankDeg" => MASK_SLOPE_BANK | MASK_STATIC_EQ | MASK_TRIM,
        "boundary.surfaceGrip" => MASK_GRIP | MASK_TRIM,
        p if p.starts_with("vehicle.frontSuspension.cartridge.boxY") => {
            MASK_CG_H | MASK_FRONT_ROD | MASK_STATIC_EQ | MASK_TRIM
        }
        p if p.starts_with("vehicle.rearSuspension.cartridge.boxY") => {
            MASK_CG_H | MASK_REAR_ROD | MASK_STATIC_EQ | MASK_TRIM
        }
        p if p.starts_with("vehicle.frontSuspension.cartridge.")
            || p == "vehicle.frontSuspension.rodLength" =>
        {
            MASK_FRONT_ROD | MASK_STATIC_EQ
        }
        p if p.starts_with("vehicle.rearSuspension.cartridge.")
            || p == "vehicle.rearSuspension.rodLength" =>
        {
            MASK_REAR_ROD | MASK_STATIC_EQ
        }
        p if p.starts_with("vehicle.frontSuspension.") => {
            MASK_FRONT_GEOM | MASK_FRONT_ROD | MASK_STATIC_EQ
        }
        p if p.starts_with("vehicle.rearSuspension.") => {
            MASK_REAR_GEOM | MASK_REAR_ROD | MASK_STATIC_EQ
        }
        _ => 0,
    }
}

fn parse_vec3_component(suffix: &str) -> Option<usize> {
    match suffix {
        "[0]" | ".0" | ".x" => Some(0),
        "[1]" | ".1" | ".y" => Some(1),
        "[2]" | ".2" | ".z" => Some(2),
        _ => None,
    }
}

fn axle_field_mut<'a>(axle: &'a mut AxleMechanismSpecV1, field: &str) -> Option<&'a mut Scalar> {
    match field {
        "lowerFrontLen" => return Some(&mut axle.lower_front_len),
        "lowerRearLen" => return Some(&mut axle.lower_rear_len),
        "upperFrontLen" => return Some(&mut axle.upper_front_len),
        "upperRearLen" => return Some(&mut axle.upper_rear_len),
        "tieRodLen" => return Some(&mut axle.tie_rod_len),
        "rodLength" => return Some(&mut axle.rod_length),
        "cartridge.boxX" => return Some(&mut axle.cartridge.box_x),
        "cartridge.boxY" => return Some(&mut axle.cartridge.box_y),
        "cartridge.boxZ" => return Some(&mut axle.cartridge.box_z),
        _ => {}
    }
    let vec_fields: [(&str, &mut [Scalar; 3]); 9] = [
        ("lowerFrontInner", &mut axle.lower_front_inner),
        ("lowerRearInner", &mut axle.lower_rear_inner),
        ("upperFrontInner", &mut axle.upper_front_inner),
        ("upperRearInner", &mut axle.upper_rear_inner),
        ("tieRodInner", &mut axle.tie_rod_inner),
        ("lowerBallJoint", &mut axle.lower_ball_joint),
        ("upperBallJoint", &mut axle.upper_ball_joint),
        ("tieRodBallJoint", &mut axle.tie_rod_ball_joint),
        ("rodOuterMount", &mut axle.rod_outer_mount),
    ];
    for (name, arr) in vec_fields {
        if let Some(rest) = field.strip_prefix(name) {
            if let Some(idx) = parse_vec3_component(rest) {
                return Some(&mut arr[idx]);
            }
        }
    }
    None
}

fn input_field_mut<'a>(input: &'a mut PhysicsInputV1, path: &str) -> Option<&'a mut Scalar> {
    if let Some(rest) = path.strip_prefix("vehicle.frontSuspension.") {
        return axle_field_mut(&mut input.vehicle.front_suspension, rest);
    }
    if let Some(rest) = path.strip_prefix("vehicle.rearSuspension.") {
        return axle_field_mut(&mut input.vehicle.rear_suspension, rest);
    }
    match path {
        "vehicle.dryMass" => Some(&mut input.vehicle.dry_mass),
        "vehicle.inertiaScale" => Some(&mut input.vehicle.inertia_scale),
        "vehicle.wheelRadius" => Some(&mut input.vehicle.wheel_radius),
        "vehicle.tireWidthF" => Some(&mut input.vehicle.tire_width_f),
        "vehicle.tireWidthR" => Some(&mut input.vehicle.tire_width_r),
        "vehicle.maxDriveTorque" => Some(&mut input.vehicle.max_drive_torque),
        "vehicle.maxBrakeTorque" => Some(&mut input.vehicle.max_brake_torque),
        "vehicle.aeroRefClA" => Some(&mut input.vehicle.aero_ref_cl_a),
        "vehicle.aeroRefCdA" => Some(&mut input.vehicle.aero_ref_cd_a),
        "setup.fuelMass" => Some(&mut input.setup.fuel_mass),
        "setup.frontWeightPct" => Some(&mut input.setup.front_weight_pct),
        "setup.cgHeight" => Some(&mut input.setup.cg_height),
        "setup.cgLateral" => Some(&mut input.setup.cg_lateral),
        "setup.torsionRateF" => Some(&mut input.setup.torsion_rate_f),
        "setup.torsionRateR" => Some(&mut input.setup.torsion_rate_r),
        "setup.damperRateF" => Some(&mut input.setup.damper_rate_f),
        "setup.damperRateR" => Some(&mut input.setup.damper_rate_r),
        "setup.arbRateF" => Some(&mut input.setup.arb_rate_f),
        "setup.arbRateR" => Some(&mut input.setup.arb_rate_r),
        "setup.bumpStopGapF" => Some(&mut input.setup.bump_stop_gap_f),
        "setup.bumpStopGapR" => Some(&mut input.setup.bump_stop_gap_r),
        "setup.rodLengthDeltaMmF" => Some(&mut input.setup.rod_length_delta_mm_f),
        "setup.rodLengthDeltaMmR" => Some(&mut input.setup.rod_length_delta_mm_r),
        "setup.tieRodDeltaMmF" => Some(&mut input.setup.tie_rod_delta_mm_f),
        "setup.tieRodDeltaMmR" => Some(&mut input.setup.tie_rod_delta_mm_r),
        "setup.camberShimDegF" => Some(&mut input.setup.camber_shim_deg_f),
        "setup.camberShimDegR" => Some(&mut input.setup.camber_shim_deg_r),
        "setup.brakeBias" => Some(&mut input.setup.brake_bias),
        "setup.aeroLevel" => Some(&mut input.setup.aero_level),
        "setup.aeroBalance" => Some(&mut input.setup.aero_balance),
        "boundary.speedKph" => Some(&mut input.boundary.speed_kph),
        "boundary.targetLatG" => Some(&mut input.boundary.target_lat_g),
        "boundary.slopeDeg" => Some(&mut input.boundary.slope_deg),
        "boundary.bankDeg" => Some(&mut input.boundary.bank_deg),
        "boundary.surfaceGrip" => Some(&mut input.boundary.surface_grip),
        _ => None,
    }
}

#[must_use]
pub fn get_parameter_value(input: &PhysicsInputV1, path: &str) -> Option<Scalar> {
    let mut copy = input.clone();
    input_field_mut(&mut copy, path).copied()
}

pub fn set_parameter_value(input: &mut PhysicsInputV1, path: &str, value: Scalar) -> bool {
    if let Some(slot) = input_field_mut(input, path) {
        *slot = value;
        true
    } else {
        false
    }
}

fn strs(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_string()).collect()
}

fn push_if_violated(
    violations: &mut Vec<ConstraintViolationV1>,
    max_margin: &mut Scalar,
    id: &str,
    margin: Scalar,
    unit: &str,
    message: String,
    involved: &[&str],
) {
    let m = if margin.is_finite() { margin } else { 1.0 };
    *max_margin = scalar::js_max(*max_margin, m);
    if m > 0.0 {
        violations.push(ConstraintViolationV1 {
            id: id.to_string(),
            margin: m,
            unit: unit.to_string(),
            message,
            involved_paths: strs(involved),
        });
    }
}

fn evaluate_corner_travel(corner: &CornerGeometry) -> (Scalar, Scalar, Scalar) {
    let mut max_reach_margin = Scalar::NEG_INFINITY;
    let mut max_deadpoint_margin = Scalar::NEG_INFINITY;
    let mut max_jac_margin = Scalar::NEG_INFINITY;
    let mut first_det_sign: Option<Scalar> = None;
    let mut prev_seed = None;
    let q_id = Quat::identity();

    for &h in &TRAVEL_SAMPLES_M {
        let (sol, det, reach_m, sin_psi) =
            corner_jacobian_det(corner, Vec3::new(0.0, h, 0.0), q_id, 0.0, prev_seed, 0.0);
        if sol.ok {
            prev_seed = Some(sol.seed);
        }
        max_reach_margin = scalar::js_max(max_reach_margin, reach_m);
        let dp_m = 0.02 - sin_psi;
        max_deadpoint_margin = scalar::js_max(max_deadpoint_margin, dp_m);
        let det_abs = if det.is_finite() { det.abs() } else { 0.0 };
        let mut jac_m = if !sol.ok {
            scalar::js_max(0.05, 1e-6 - det_abs)
        } else {
            1e-7 - det_abs
        };
        if det.is_finite() && det_abs >= 1e-9 {
            let s = if det > 0.0 { 1.0 } else { -1.0 };
            if let Some(prev_s) = first_det_sign {
                if prev_s * s < 0.0 {
                    jac_m = scalar::js_max(jac_m, 0.1);
                }
            } else {
                first_det_sign = Some(s);
            }
        }
        max_jac_margin = scalar::js_max(max_jac_margin, jac_m);
    }
    (max_reach_margin, max_deadpoint_margin, max_jac_margin)
}

fn analytic_corner_lat_g_upper_bound(input: &PhysicsInputV1, wheelbase: Scalar) -> Scalar {
    let mass = scalar::js_max(1e-6, input.total_mass());
    let v0 = scalar::js_max(0.0, input.boundary.speed_kph) / 3.6;
    let aero_cfg = aero::config_from_input(input, wheelbase);
    let q = 0.5 * aero_cfg.rho * v0 * v0;
    let downforce = q * aero_cfg.cl_a;
    let f_share = scalar::clamp(input.setup.front_weight_pct / 100.0, 0.05, 0.95);
    let a_share = scalar::clamp(aero_cfg.aero_balance_pct / 100.0, 0.05, 0.95);
    let n_front = scalar::js_max(0.0, 0.5 * (mass * GRAVITY * f_share + downforce * a_share));
    let n_rear = scalar::js_max(
        0.0,
        0.5 * (mass * GRAVITY * (1.0 - f_share) + downforce * (1.0 - a_share)),
    );
    let mu = scalar::js_max(0.0, input.boundary.surface_grip);
    let f_f = tire::peak_force(n_front, mu, input.setup.tire_compound, input.vehicle.tire_width_f);
    let f_r = tire::peak_force(n_rear, mu, input.setup.tire_compound, input.vehicle.tire_width_r);
    (2.0 * (f_f + f_r)) / (mass * GRAVITY)
}

#[allow(clippy::too_many_arguments)]
fn evaluate_axle_geometry_constraints(
    axle: &AxleMechanismSpecV1,
    prefix: &str,
    wheel_radius: Scalar,
    tie_delta_mm: Scalar,
    camber_shim_deg: Scalar,
    rod_delta_mm: Scalar,
    check_outer: bool,
    check_rod: bool,
    violations: &mut Vec<ConstraintViolationV1>,
    max_margin: &mut Scalar,
) -> bool {
    let lf_in = format!("{prefix}.lowerFrontInner");
    let lr_in = format!("{prefix}.lowerRearInner");
    let lf_l = format!("{prefix}.lowerFrontLen");
    let lr_l = format!("{prefix}.lowerRearLen");
    let uf_in = format!("{prefix}.upperFrontInner");
    let ur_in = format!("{prefix}.upperRearInner");
    let uf_l = format!("{prefix}.upperFrontLen");
    let ur_l = format!("{prefix}.upperRearLen");
    let tr_in = format!("{prefix}.tieRodInner");
    let tr_l = format!("{prefix}.tieRodLen");
    let rod_l = format!("{prefix}.rodLength");
    let box_x = format!("{prefix}.cartridge.boxX");
    let box_y = format!("{prefix}.cartridge.boxY");
    let box_z = format!("{prefix}.cartridge.boxZ");
    let is_front = prefix.contains("front");
    let rod_delta_path = if is_front {
        "setup.rodLengthDeltaMmF"
    } else {
        "setup.rodLengthDeltaMmR"
    };
    let tie_delta_path = if is_front {
        "setup.tieRodDeltaMmF"
    } else {
        "setup.tieRodDeltaMmR"
    };

    let mut outer_ok = true;
    if check_outer {
        let lower_m = wishbone_circle_margin(
            axle.lower_front_inner,
            axle.lower_rear_inner,
            axle.lower_front_len,
            axle.lower_rear_len,
        );
        if lower_m > 0.0 {
            outer_ok = false;
        }
        push_if_violated(
            violations,
            max_margin,
            &format!("{prefix}.lower_wishbone_closure"),
            lower_m,
            "m",
            format!("{prefix} 下叉臂球面无法相交 (余量 {:.4} m)", lower_m),
            &[&lf_in, &lr_in, &lf_l, &lr_l],
        );

        let upper_m = wishbone_circle_margin(
            axle.upper_front_inner,
            axle.upper_rear_inner,
            axle.upper_front_len,
            axle.upper_rear_len,
        );
        if upper_m > 0.0 {
            outer_ok = false;
        }
        push_if_violated(
            violations,
            max_margin,
            &format!("{prefix}.upper_wishbone_closure"),
            upper_m,
            "m",
            format!("{prefix} 上叉臂球面无法相交 (余量 {:.4} m)", upper_m),
            &[&uf_in, &ur_in, &uf_l, &ur_l],
        );

        let tie_eff = axle.tie_rod_len + tie_delta_mm * 0.001;
        let tie_m = 0.05 - tie_eff;
        if tie_m > 0.0 {
            outer_ok = false;
        }
        push_if_violated(
            violations,
            max_margin,
            &format!("{prefix}.tie_rod_positive"),
            tie_m,
            "m",
            format!("{prefix} 转向拉杆有效长度过短 ({:.4} m)", tie_eff),
            &[&tr_l, tie_delta_path],
        );

        if outer_ok {
            let pose = derive_axle_assembly_pose(axle, wheel_radius, tie_delta_mm, camber_shim_deg);
            let asm_m = if pose.is_some() { -0.01 } else { 0.15 };
            if pose.is_none() {
                outer_ok = false;
            }
            push_if_violated(
                violations,
                max_margin,
                &format!("{prefix}.outer_assembly"),
                asm_m,
                "m",
                format!("{prefix} 外侧五杆导向机构无法在当前轮径下装配闭合"),
                &[
                    &lf_l,
                    &lr_l,
                    &uf_l,
                    &ur_l,
                    &tr_in,
                    &tr_l,
                    tie_delta_path,
                    "vehicle.wheelRadius",
                ],
            );
        }
    }

    if check_rod {
        let rod_eff = axle.rod_length + rod_delta_mm * 0.001;
        let rod_pos_m = 0.05 - rod_eff;
        push_if_violated(
            violations,
            max_margin,
            &format!("{prefix}.rod_length_positive"),
            rod_pos_m,
            "m",
            format!("{prefix} 推/拉杆有效长度过短 ({:.4} m)", rod_eff),
            &[&rod_l, rod_delta_path],
        );
        if rod_pos_m <= 0.0 && outer_ok {
            if let Some(pose) =
                derive_axle_assembly_pose(axle, wheel_radius, tie_delta_mm, camber_shim_deg)
            {
                let tmpl = crate::config::inboard_cartridge_template(
                    is_front,
                    axle.cartridge.actuation_mode,
                );
                let pivot = Vec3::new(
                    axle.cartridge.box_x,
                    axle.cartridge.box_y,
                    axle.cartridge.box_z,
                );
                let push_arm = Vec3::new(tmpl.push_arm[0], tmpl.push_arm[1], tmpl.push_arm[2]);
                let (reach_m, sin_psi) = rocker_reachability_margin_m(
                    pivot,
                    push_arm,
                    pose.rod_outer_mount_chassis,
                    rod_eff,
                );
                push_if_violated(
                    violations,
                    max_margin,
                    &format!("{prefix}.rod_reachability"),
                    reach_m,
                    "m",
                    format!(
                        "{prefix} 推/拉杆无法触及车内弹减黑盒耳片 (偏差 {:.4} m)",
                        reach_m
                    ),
                    &[&rod_l, rod_delta_path, &box_x, &box_y, &box_z],
                );
                if reach_m <= 0.0 {
                    let dp_m = 0.02 - sin_psi;
                    push_if_violated(
                        violations,
                        max_margin,
                        &format!("{prefix}.rocker_deadpoint"),
                        dp_m,
                        "rad",
                        format!("{prefix} 摇臂推/拉杆传动角逼近死点 (sinψ={:.3})", sin_psi),
                        &[&rod_l, rod_delta_path, &box_x, &box_y, &box_z],
                    );
                }
            }
        }
    }

    outer_ok
}

struct PointEval {
    margin: Scalar,
    violations: Vec<ConstraintViolationV1>,
    static_ref: Option<StaticReference>,
    trim_result: Option<TrimResult>,
    next_warm: Option<TrimWarmStart>,
}

fn evaluate_point_masked(
    input: &PhysicsInputV1,
    mask: u32,
    warm: Option<&TrimWarmStart>,
    exact_trim: bool,
) -> PointEval {
    let mut violations = Vec::new();
    let mut max_margin = Scalar::NEG_INFINITY;

    let v = &input.vehicle;
    let s = &input.setup;
    let b = &input.boundary;

    if (mask & (MASK_MASS_DRY | MASK_FUEL)) != 0 {
        push_if_violated(
            &mut violations,
            &mut max_margin,
            "vehicle.dry_mass_positive",
            1.0 - v.dry_mass,
            "kg",
            format!("干重必须大于 1 kg (当前 {:.2} kg)", v.dry_mass),
            &["vehicle.dryMass"],
        );
        push_if_violated(
            &mut violations,
            &mut max_margin,
            "setup.fuel_nonnegative",
            -s.fuel_mass,
            "kg",
            format!("油量不能为负 (当前 {:.2} kg)", s.fuel_mass),
            &["setup.fuelMass"],
        );
        push_if_violated(
            &mut violations,
            &mut max_margin,
            "vehicle.total_mass_positive",
            1.0 - input.total_mass(),
            "kg",
            format!("整车质量必须为正 (当前 {:.2} kg)", input.total_mass()),
            &["vehicle.dryMass", "setup.fuelMass"],
        );
    }

    if (mask & MASK_INERTIA) != 0 {
        push_if_violated(
            &mut violations,
            &mut max_margin,
            "vehicle.inertia_positive",
            0.05 - v.inertia_scale,
            "x",
            format!("转动惯量缩放必须为正 (当前 {:.3})", v.inertia_scale),
            &["vehicle.inertiaScale"],
        );
    }

    if (mask & MASK_WHEEL_R) != 0 {
        push_if_violated(
            &mut violations,
            &mut max_margin,
            "vehicle.wheel_radius_positive",
            0.05 - v.wheel_radius,
            "m",
            format!("车轮半径必须大于 0.05 m (当前 {:.3} m)", v.wheel_radius),
            &["vehicle.wheelRadius"],
        );
    }

    if (mask & MASK_TIRE_W) != 0 {
        push_if_violated(
            &mut violations,
            &mut max_margin,
            "vehicle.tire_width_positive",
            scalar::js_max(0.05 - v.tire_width_f, 0.05 - v.tire_width_r),
            "m",
            "前后胎宽必须大于 0.05 m".to_string(),
            &["vehicle.tireWidthF", "vehicle.tireWidthR"],
        );
    }

    if (mask & MASK_TORQUE) != 0 {
        push_if_violated(
            &mut violations,
            &mut max_margin,
            "vehicle.torque_nonnegative",
            scalar::js_max(-v.max_drive_torque, -v.max_brake_torque),
            "N·m",
            "驱动与制动峰值扭矩不能为负".to_string(),
            &["vehicle.maxDriveTorque", "vehicle.maxBrakeTorque"],
        );
    }

    if (mask & MASK_AERO_REF) != 0 {
        push_if_violated(
            &mut violations,
            &mut max_margin,
            "vehicle.aero_ref_nonnegative",
            scalar::js_max(-v.aero_ref_cl_a, -v.aero_ref_cd_a),
            "m²",
            "基准气动下压力/阻力面积不能为负".to_string(),
            &["vehicle.aeroRefClA", "vehicle.aeroRefCdA"],
        );
    }

    if (mask & MASK_WEIGHT_PCT) != 0 {
        push_if_violated(
            &mut violations,
            &mut max_margin,
            "setup.weight_balance_bounds",
            scalar::js_max(5.0 - s.front_weight_pct, s.front_weight_pct - 95.0),
            "%",
            format!("前轴静态配重需位于 [5%, 95%] (当前 {:.1}%)", s.front_weight_pct),
            &["setup.frontWeightPct"],
        );
    }

    if (mask & MASK_CG_H) != 0 {
        let h_eff = input.effective_cg_height();
        push_if_violated(
            &mut violations,
            &mut max_margin,
            "setup.cg_height_positive",
            0.02 - h_eff,
            "m",
            format!("有效质心高度必须大于 0.02 m (当前 {:.3} m)", h_eff),
            &[
                "setup.cgHeight",
                "vehicle.frontSuspension.cartridge.boxY",
                "vehicle.rearSuspension.cartridge.boxY",
            ],
        );
    }

    if (mask & MASK_STIFF) != 0 {
        push_if_violated(
            &mut violations,
            &mut max_margin,
            "setup.torsion_rate_positive",
            scalar::js_max(1.0 - s.torsion_rate_f, 1.0 - s.torsion_rate_r),
            "N·m/rad",
            "前后扭杆刚度必须为正".to_string(),
            &["setup.torsionRateF", "setup.torsionRateR"],
        );
    }

    if (mask & MASK_DAMP) != 0 {
        push_if_violated(
            &mut violations,
            &mut max_margin,
            "setup.damper_rate_nonnegative",
            scalar::js_max(-s.damper_rate_f, -s.damper_rate_r),
            "N·s/m",
            "前后减振器阻尼不能为负".to_string(),
            &["setup.damperRateF", "setup.damperRateR"],
        );
    }

    if (mask & MASK_ARB) != 0 {
        push_if_violated(
            &mut violations,
            &mut max_margin,
            "setup.arb_rate_nonnegative",
            scalar::js_max(-s.arb_rate_f, -s.arb_rate_r),
            "N·m/rad",
            "前后防倾杆刚度不能为负".to_string(),
            &["setup.arbRateF", "setup.arbRateR"],
        );
    }

    if (mask & MASK_BUMP_GAP) != 0 {
        push_if_violated(
            &mut violations,
            &mut max_margin,
            "setup.bump_stop_gap_nonnegative",
            scalar::js_max(-s.bump_stop_gap_f, -s.bump_stop_gap_r),
            "mm",
            "缓冲块余隙不能为负".to_string(),
            &["setup.bumpStopGapF", "setup.bumpStopGapR"],
        );
    }

    if (mask & MASK_BRAKE_BIAS) != 0 {
        push_if_violated(
            &mut violations,
            &mut max_margin,
            "setup.brake_bias_bounds",
            scalar::js_max(-s.brake_bias, s.brake_bias - 100.0),
            "%",
            "制动分配须位于 [0%, 100%]".to_string(),
            &["setup.brakeBias"],
        );
    }

    if (mask & MASK_AERO_SETUP) != 0 {
        push_if_violated(
            &mut violations,
            &mut max_margin,
            "setup.aero_level_nonnegative",
            -s.aero_level,
            "%",
            "气动挡位不能为负".to_string(),
            &["setup.aeroLevel"],
        );
        push_if_violated(
            &mut violations,
            &mut max_margin,
            "setup.aero_balance_bounds",
            scalar::js_max(5.0 - s.aero_balance, s.aero_balance - 95.0),
            "%",
            "气动平衡须位于 [5%, 95%]".to_string(),
            &["setup.aeroBalance"],
        );
    }

    if (mask & (MASK_SPEED | MASK_LAT_G)) != 0 {
        push_if_violated(
            &mut violations,
            &mut max_margin,
            "boundary.speed_nonnegative",
            -b.speed_kph,
            "km/h",
            "初速不能为负".to_string(),
            &["boundary.speedKph"],
        );
        if b.speed_kph <= 0.1 && b.target_lat_g.abs() > 1e-4 {
            push_if_violated(
                &mut violations,
                &mut max_margin,
                "boundary.static_zero_lat_g",
                b.target_lat_g.abs() - 1e-4,
                "G",
                format!(
                    "零速工况无法建立 {:.2} G 稳态侧向加速度",
                    b.target_lat_g.abs()
                ),
                &["boundary.speedKph", "boundary.targetLatG"],
            );
        }
    }

    if (mask & MASK_GRIP) != 0 {
        push_if_violated(
            &mut violations,
            &mut max_margin,
            "boundary.surface_grip_positive",
            0.05 - b.surface_grip,
            "mu",
            format!("路面附着系数必须 >= 0.05 (当前 {:.2})", b.surface_grip),
            &["boundary.surfaceGrip"],
        );
    }

    if (mask & MASK_SLOPE_BANK) != 0 {
        push_if_violated(
            &mut violations,
            &mut max_margin,
            "boundary.slope_bank_bounds",
            scalar::js_max(b.slope_deg.abs() - 45.0, b.bank_deg.abs() - 45.0),
            "deg",
            "路面纵坡与横坡绝对值不能超过 45°".to_string(),
            &["boundary.slopeDeg", "boundary.bankDeg"],
        );
    }

    let check_front_outer = (mask & MASK_FRONT_GEOM) != 0;
    let check_front_rod = (mask & MASK_FRONT_ROD) != 0;
    let check_rear_outer = (mask & MASK_REAR_GEOM) != 0;
    let check_rear_rod = (mask & MASK_REAR_ROD) != 0;

    let mut geom_ok = true;
    if check_front_outer || check_front_rod {
        let ok = evaluate_axle_geometry_constraints(
            &v.front_suspension,
            "vehicle.frontSuspension",
            v.wheel_radius,
            s.tie_rod_delta_mm_f,
            s.camber_shim_deg_f,
            s.rod_length_delta_mm_f,
            check_front_outer,
            check_front_rod,
            &mut violations,
            &mut max_margin,
        );
        geom_ok &= ok;
    }
    if check_rear_outer || check_rear_rod {
        let ok = evaluate_axle_geometry_constraints(
            &v.rear_suspension,
            "vehicle.rearSuspension",
            v.wheel_radius,
            s.tie_rod_delta_mm_r,
            s.camber_shim_deg_r,
            s.rod_length_delta_mm_r,
            check_rear_outer,
            check_rear_rod,
            &mut violations,
            &mut max_margin,
        );
        geom_ok &= ok;
    }

    let mut built_susp: Option<(SuspensionGeometry, crate::suspension::DerivedVehicleDimensions)> =
        None;
    let need_full_travel = check_front_outer || check_front_rod || check_rear_outer || check_rear_rod;
    let need_static = (mask & MASK_STATIC_EQ) != 0;
    let need_trim = (mask & MASK_TRIM) != 0 && b.speed_kph > 0.1;

    if (need_full_travel || need_static || need_trim) && geom_ok && v.wheel_radius > 0.05 {
        built_susp = suspension_build_from_spec(v, s);
        if let Some((ref susp, ref derived)) = built_susp {
            if check_front_outer || check_rear_outer || (mask & MASK_CG_LAT) != 0 {
                let dim_m = scalar::js_max(
                    0.5 - derived.wheelbase,
                    scalar::js_max(0.3 - derived.track_front, 0.3 - derived.track_rear),
                );
                push_if_violated(
                    &mut violations,
                    &mut max_margin,
                    "susp.chassis_dimensions",
                    dim_m,
                    "m",
                    "编译轴距或轮距过小，不构成有效底盘尺寸".to_string(),
                    &[
                        "vehicle.frontSuspension.lowerFrontLen",
                        "vehicle.rearSuspension.lowerFrontLen",
                    ],
                );
                let half_track = 0.5 * scalar::js_min(derived.track_front, derived.track_rear);
                push_if_violated(
                    &mut violations,
                    &mut max_margin,
                    "setup.cg_lateral_within_track",
                    s.cg_lateral.abs() - 0.48 * half_track,
                    "m",
                    format!("质心横向偏置 ({:.3} m) 超出半轮距安全范围", s.cg_lateral),
                    &["setup.cgLateral"],
                );
            }

            if check_front_outer || check_front_rod {
                let (reach_m, dp_m, jac_m) = evaluate_corner_travel(&susp.corners[1]);
                push_if_violated(
                    &mut violations,
                    &mut max_margin,
                    "vehicle.frontSuspension.travel_rod_reachability",
                    reach_m,
                    "m",
                    format!("前悬行程内推/拉杆超出黑盒摇臂可达域 (余量 {:.4} m)", reach_m),
                    &[
                        "vehicle.frontSuspension.rodLength",
                        "setup.rodLengthDeltaMmF",
                        "vehicle.frontSuspension.cartridge.boxX",
                        "vehicle.frontSuspension.cartridge.boxY",
                    ],
                );
                push_if_violated(
                    &mut violations,
                    &mut max_margin,
                    "vehicle.frontSuspension.travel_deadpoint",
                    dp_m,
                    "rad",
                    "前悬行程内摇臂出现死点奇异".to_string(),
                    &[
                        "vehicle.frontSuspension.rodLength",
                        "setup.rodLengthDeltaMmF",
                        "vehicle.frontSuspension.cartridge.boxX",
                        "vehicle.frontSuspension.cartridge.boxY",
                    ],
                );
                push_if_violated(
                    &mut violations,
                    &mut max_margin,
                    "vehicle.frontSuspension.travel_jacobian",
                    jac_m,
                    "det",
                    "前悬行程内五杆运动学 3x3 雅可比奇异或跨支翻转".to_string(),
                    &[
                        "vehicle.frontSuspension.lowerFrontLen",
                        "vehicle.frontSuspension.upperFrontLen",
                        "setup.tieRodDeltaMmF",
                    ],
                );
            }
            if check_rear_outer || check_rear_rod {
                let (reach_m, dp_m, jac_m) = evaluate_corner_travel(&susp.corners[3]);
                push_if_violated(
                    &mut violations,
                    &mut max_margin,
                    "vehicle.rearSuspension.travel_rod_reachability",
                    reach_m,
                    "m",
                    format!("后悬行程内推/拉杆超出黑盒摇臂可达域 (余量 {:.4} m)", reach_m),
                    &[
                        "vehicle.rearSuspension.rodLength",
                        "setup.rodLengthDeltaMmR",
                        "vehicle.rearSuspension.cartridge.boxX",
                        "vehicle.rearSuspension.cartridge.boxY",
                    ],
                );
                push_if_violated(
                    &mut violations,
                    &mut max_margin,
                    "vehicle.rearSuspension.travel_deadpoint",
                    dp_m,
                    "rad",
                    "后悬行程内摇臂出现死点奇异".to_string(),
                    &[
                        "vehicle.rearSuspension.rodLength",
                        "setup.rodLengthDeltaMmR",
                        "vehicle.rearSuspension.cartridge.boxX",
                        "vehicle.rearSuspension.cartridge.boxY",
                    ],
                );
                push_if_violated(
                    &mut violations,
                    &mut max_margin,
                    "vehicle.rearSuspension.travel_jacobian",
                    jac_m,
                    "det",
                    "后悬行程内五杆运动学 3x3 雅可比奇异或跨支翻转".to_string(),
                    &[
                        "vehicle.rearSuspension.lowerFrontLen",
                        "vehicle.rearSuspension.upperFrontLen",
                        "setup.tieRodDeltaMmR",
                    ],
                );
            }
        }
    }

    let mut static_ref: Option<StaticReference> = None;
    let mut trim_result: Option<TrimResult> = None;
    let mut next_warm: Option<TrimWarmStart> = None;

    let basic_physics_ok = input.total_mass() > 1.0
        && v.wheel_radius > 0.05
        && s.torsion_rate_f >= 1.0
        && s.torsion_rate_r >= 1.0
        && input.effective_cg_height() > 0.02
        && built_susp.is_some();

    if (need_static || need_trim) && basic_physics_ok {
        let sr = compute_static(input);
        if need_static {
            let eq_err = scalar::js_max(
                sr.force_error,
                scalar::js_max(sr.moment_x_error, sr.moment_z_error),
            );
            push_if_violated(
                &mut violations,
                &mut max_margin,
                "static.equilibrium_closure",
                eq_err - 2.0,
                "N",
                format!("静力平衡未闭合 (残差 {:.2} N)", eq_err),
                &[
                    "setup.fuelMass",
                    "setup.frontWeightPct",
                    "setup.torsionRateF",
                    "setup.torsionRateR",
                    "setup.rodLengthDeltaMmF",
                    "setup.rodLengthDeltaMmR",
                    "boundary.slopeDeg",
                    "boundary.bankDeg",
                ],
            );

            let lift_m = 1.0 - sr.min_raw_load;
            push_if_violated(
                &mut violations,
                &mut max_margin,
                "static.no_wheel_lift",
                lift_m,
                "N",
                format!("静载下发生车轮离地/翻覆倾向 (最小法向力 {:.1} N)", sr.min_raw_load),
                &[
                    "setup.cgHeight",
                    "setup.cgLateral",
                    "setup.frontWeightPct",
                    "setup.arbRateF",
                    "setup.arbRateR",
                    "boundary.slopeDeg",
                    "boundary.bankDeg",
                ],
            );

            let corner_rh_f = DESIGN_RIDE_HEIGHT_F
                + scalar::js_min(sr.corner_y[0], sr.corner_y[1]) * 1000.0;
            let corner_rh_r = DESIGN_RIDE_HEIGHT_R
                + scalar::js_min(sr.corner_y[2], sr.corner_y[3]) * 1000.0;
            let min_rh = scalar::js_min(
                scalar::js_min(sr.ride_height_static_mm.front, sr.ride_height_static_mm.rear),
                scalar::js_min(corner_rh_f, corner_rh_r),
            );
            push_if_violated(
                &mut violations,
                &mut max_margin,
                "static.ride_height_clearance",
                2.0 - min_rh,
                "mm",
                format!("静载压穿底盘离地间隙 (最小离地高 {:.1} mm)", min_rh),
                &[
                    "setup.rodLengthDeltaMmF",
                    "setup.rodLengthDeltaMmR",
                    "setup.torsionRateF",
                    "setup.torsionRateR",
                    "setup.fuelMass",
                    "boundary.slopeDeg",
                    "boundary.bankDeg",
                ],
            );

            let mut min_gap = Scalar::INFINITY;
            for i in 0..4 {
                let gap_mm = sr.spring_design[i].bump_stop_gap * 1000.0
                    - (sr.spring_design[i].design_corner_y - sr.corner_y[i]) * 1000.0;
                min_gap = scalar::js_min(min_gap, gap_mm);
            }
            push_if_violated(
                &mut violations,
                &mut max_margin,
                "static.bump_stop_clearance",
                0.5 - min_gap,
                "mm",
                format!("静平衡已压死缓冲块 (剩余余隙 {:.1} mm)", min_gap),
                &[
                    "setup.bumpStopGapF",
                    "setup.bumpStopGapR",
                    "setup.torsionRateF",
                    "setup.torsionRateR",
                    "boundary.slopeDeg",
                    "boundary.bankDeg",
                ],
            );
        }

        if need_trim && b.surface_grip >= 0.05 && b.speed_kph > 0.1 {
            let norm_b = b.normalized();
            let class = norm_b.classification();
            let is_straight = class != MotionClassification::Corner;
            let slope_bank_m = scalar::js_max(norm_b.slope_deg.abs(), norm_b.bank_deg.abs()) - 1e-6;
            if slope_bank_m > 0.0 {
                push_if_violated(
                    &mut violations,
                    &mut max_margin,
                    "trim.level_road_required",
                    slope_bank_m,
                    "deg",
                    "动态巡航与定弯初值配平要求零坡度、零横坡平路".to_string(),
                    &["boundary.speedKph", "boundary.slopeDeg", "boundary.bankDeg"],
                );
            } else if is_straight && s.cg_lateral.abs() > 1e-6 {
                push_if_violated(
                    &mut violations,
                    &mut max_margin,
                    "trim.straight_cg_centered",
                    s.cg_lateral.abs() - 1e-6,
                    "m",
                    "直道稳态巡航要求横向质心居中 (cgLateral = 0)".to_string(),
                    &["boundary.speedKph", "boundary.targetLatG", "setup.cgLateral"],
                );
            } else if !is_straight {
                let target_abs = norm_b.target_lat_g.abs();
                let upper_lat_g = analytic_corner_lat_g_upper_bound(input, sr.dims.l);
                if !exact_trim && target_abs > upper_lat_g * 1.08 {
                    let margin = scalar::js_max(0.02, target_abs - upper_lat_g * 0.95);
                    push_if_violated(
                        &mut violations,
                        &mut max_margin,
                        "trim.corner_grip_envelope",
                        margin,
                        "G",
                        format!(
                            "目标侧向加速度 {:.2} G 超出当前轮胎与气动附着极限 (上界 {:.2} G)",
                            target_abs, upper_lat_g
                        ),
                        &[
                            "boundary.speedKph",
                            "boundary.targetLatG",
                            "boundary.surfaceGrip",
                            "setup.aeroLevel",
                            "setup.aeroBalance",
                            "setup.fuelMass",
                            "setup.frontWeightPct",
                            "setup.cgHeight",
                            "setup.torsionRateF",
                            "setup.torsionRateR",
                            "setup.arbRateF",
                            "setup.arbRateR",
                            "setup.rodLengthDeltaMmF",
                            "setup.rodLengthDeltaMmR",
                            "setup.bumpStopGapF",
                            "setup.bumpStopGapR",
                        ],
                    );
                } else {
                    let (tr, ws_out) = if exact_trim {
                        let t = compute_trim(&TrimInput::new(input).with_reference(&sr));
                        let ws = if t.feasible {
                            Some(TrimWarmStart {
                                z: [
                                    t.x0.heave,
                                    t.x0.pitch,
                                    t.x0.roll,
                                    t.x0.beta_rad,
                                    t.u0.rack_shift,
                                    t.u0.throttle,
                                ],
                                wheel_omega: t.x0.wheel_omega,
                                kappa: t.x0.kappa,
                                sigma_y: t.x0.sigma_y,
                                corner_seed: [None; 4],
                            })
                        } else {
                            None
                        };
                        (t, ws)
                    } else {
                        evaluate_trim_envelope_warm(&sr, warm)
                    };
                    next_warm = ws_out;
                    if !tr.feasible {
                        let ref_max = if tr.max_lat_g > 1e-4 {
                            tr.max_lat_g
                        } else {
                            scalar::js_min(upper_lat_g * 0.95, target_abs - 0.02)
                        };
                        let margin = scalar::js_max(0.01, target_abs - ref_max);
                        push_if_violated(
                            &mut violations,
                            &mut max_margin,
                            "trim.corner_grip_envelope",
                            margin,
                            "G",
                            format!(
                                "定弯配平不可行: {} (需求 {:.2} G / 极限 {:.2} G)",
                                tr.limit_label.as_str(),
                                target_abs,
                                tr.max_lat_g
                            ),
                            &[
                                "boundary.speedKph",
                                "boundary.targetLatG",
                                "boundary.surfaceGrip",
                                "setup.aeroLevel",
                                "setup.aeroBalance",
                                "setup.fuelMass",
                                "setup.frontWeightPct",
                                "setup.cgHeight",
                                "setup.torsionRateF",
                                "setup.torsionRateR",
                                "setup.arbRateF",
                                "setup.arbRateR",
                                "setup.rodLengthDeltaMmF",
                                "setup.rodLengthDeltaMmR",
                                "setup.bumpStopGapF",
                                "setup.bumpStopGapR",
                            ],
                        );
                    } else if tr.bottomed {
                        let min_rh = scalar::js_min(tr.ride_height_mm.front, tr.ride_height_mm.rear);
                        let margin = scalar::js_max(0.5, 1.0 - min_rh);
                        push_if_violated(
                            &mut violations,
                            &mut max_margin,
                            "trim.bottoming_clearance",
                            margin,
                            "mm",
                            format!("稳态定弯压缩触底 (最小离地高 {:.1} mm)", min_rh),
                            &[
                                "boundary.speedKph",
                                "boundary.targetLatG",
                                "setup.aeroLevel",
                                "setup.torsionRateF",
                                "setup.torsionRateR",
                                "setup.rodLengthDeltaMmF",
                                "setup.rodLengthDeltaMmR",
                                "setup.bumpStopGapF",
                                "setup.bumpStopGapR",
                            ],
                        );
                    } else {
                        let headroom = scalar::js_max(0.01, upper_lat_g - target_abs);
                        max_margin = scalar::js_max(max_margin, -headroom);
                    }
                    trim_result = Some(tr);
                }
            } else {
                let (tr, ws_out) = if exact_trim {
                    let t = compute_trim(&TrimInput::new(input).with_reference(&sr));
                    let ws = if t.feasible {
                        Some(TrimWarmStart {
                            z: [
                                t.x0.heave,
                                t.x0.pitch,
                                t.x0.roll,
                                t.x0.beta_rad,
                                t.u0.rack_shift,
                                t.u0.throttle,
                            ],
                            wheel_omega: t.x0.wheel_omega,
                            kappa: t.x0.kappa,
                            sigma_y: t.x0.sigma_y,
                            corner_seed: [None; 4],
                        })
                    } else {
                        None
                    };
                    (t, ws)
                } else {
                    evaluate_trim_envelope_warm(&sr, warm)
                };
                next_warm = ws_out;
                if !tr.feasible {
                    let v0 = norm_b.speed_kph / 3.6;
                    let aero_cfg = aero::config_from_input(input, sr.dims.l);
                    let drag = 0.5 * aero_cfg.rho * aero_cfg.cd_a * v0 * v0;
                    let omega = v0 / scalar::js_max(0.05, sr.dims.r);
                    let pf = if omega > crate::driveline::DRIVELINE_POWER_KNEE_RAD {
                        crate::driveline::DRIVELINE_POWER_KNEE_RAD / omega
                    } else {
                        1.0
                    };
                    let max_drive_f = (v.max_drive_torque * pf) / scalar::js_max(0.05, sr.dims.r);
                    let margin = scalar::js_max(0.05, (drag - max_drive_f) / 1000.0);
                    push_if_violated(
                        &mut violations,
                        &mut max_margin,
                        "trim.cruise_power_envelope",
                        margin,
                        "kN",
                        format!("直道稳态巡航不可行: {}", tr.limit_label.as_str()),
                        &[
                            "boundary.speedKph",
                            "setup.aeroLevel",
                            "vehicle.aeroRefCdA",
                            "vehicle.maxDriveTorque",
                            "boundary.surfaceGrip",
                        ],
                    );
                } else if tr.bottomed {
                    let min_rh = scalar::js_min(tr.ride_height_mm.front, tr.ride_height_mm.rear);
                    let margin = scalar::js_max(0.5, 1.0 - min_rh);
                    push_if_violated(
                        &mut violations,
                        &mut max_margin,
                        "trim.bottoming_clearance",
                        margin,
                        "mm",
                        format!("高速巡航下压力压穿底盘 (最小离地高 {:.1} mm)", min_rh),
                        &[
                            "boundary.speedKph",
                            "setup.aeroLevel",
                            "setup.torsionRateF",
                            "setup.torsionRateR",
                            "setup.rodLengthDeltaMmF",
                            "setup.rodLengthDeltaMmR",
                            "setup.bumpStopGapF",
                            "setup.bumpStopGapR",
                        ],
                    );
                } else {
                    max_margin = scalar::js_max(max_margin, -0.05);
                }
                trim_result = Some(tr);
            }
        }
        static_ref = Some(sr);
    }

    if !max_margin.is_finite() {
        max_margin = -1.0;
    }

    PointEval {
        margin: max_margin,
        violations,
        static_ref,
        trim_result,
        next_warm,
    }
}

fn scan_parameter_slice(
    base: &PhysicsInputV1,
    range: &ParameterRangeSpecV1,
    base_warm: Option<&TrimWarmStart>,
) -> ParameterFeasibilitySliceV1 {
    let lo = range.min;
    let hi = range.max;
    let current = get_parameter_value(base, &range.path).unwrap_or(0.5 * (lo + hi));
    if !lo.is_finite() || !hi.is_finite() || hi < lo {
        return ParameterFeasibilitySliceV1 {
            path: range.path.clone(),
            intervals: Vec::new(),
            best_approach_value: current,
            min_violation_margin: 1.0,
        };
    }

    let mask = path_dependency_mask(&range.path);
    if mask == 0 {
        return ParameterFeasibilitySliceV1 {
            path: range.path.clone(),
            intervals: vec![[lo, hi]],
            best_approach_value: scalar::clamp(current, lo, hi),
            min_violation_margin: 0.0,
        };
    }

    if (hi - lo).abs() <= 1e-12 {
        let mut probe = base.clone();
        let _ = set_parameter_value(&mut probe, &range.path, lo);
        let ev = evaluate_point_masked(&probe, mask, base_warm, false);
        let ok = ev.margin <= 0.0;
        return ParameterFeasibilitySliceV1 {
            path: range.path.clone(),
            intervals: if ok { vec![[lo, hi]] } else { Vec::new() },
            best_approach_value: lo,
            min_violation_margin: if ok { 0.0 } else { ev.margin },
        };
    }

    let mut xs = [0.0; COARSE_POINTS];
    let mut gs = [0.0; COARSE_POINTS];
    let mut warms: [Option<TrimWarmStart>; COARSE_POINTS] = [None; COARSE_POINTS];
    let mut probe = base.clone();
    let mut running_warm = base_warm.copied();

    for i in 0..COARSE_POINTS {
        let frac = i as Scalar / (COARSE_POINTS - 1) as Scalar;
        let x = if i == COARSE_POINTS - 1 {
            hi
        } else {
            lo + (hi - lo) * frac
        };
        xs[i] = x;
        let _ = set_parameter_value(&mut probe, &range.path, x);
        let ev = evaluate_point_masked(&probe, mask, running_warm.as_ref(), false);
        gs[i] = ev.margin;
        warms[i] = ev.next_warm;
        if ev.next_warm.is_some() {
            running_warm = ev.next_warm;
        }
    }

    let mut eval_at = |x: Scalar, ws: Option<&TrimWarmStart>| -> (Scalar, Option<TrimWarmStart>) {
        let _ = set_parameter_value(&mut probe, &range.path, x);
        let ev = evaluate_point_masked(&probe, mask, ws, false);
        (ev.margin, ev.next_warm)
    };

    let mut raw_intervals: Vec<[Scalar; 2]> = Vec::new();
    let mut in_feasible = gs[0] <= 0.0;
    let mut current_lo = lo;

    for i in 0..(COARSE_POINTS - 1) {
        let f0 = gs[i] <= 0.0;
        let f1 = gs[i + 1] <= 0.0;
        if f0 != f1 {
            let mut a = xs[i];
            let mut b = xs[i + 1];
            let a_ok = f0;
            let mut ws = if a_ok { warms[i] } else { warms[i + 1] };
            for _ in 0..BISECT_STEPS {
                let mid = 0.5 * (a + b);
                let (gm, nws) = eval_at(mid, ws.as_ref());
                if nws.is_some() {
                    ws = nws;
                }
                if (gm <= 0.0) == a_ok {
                    a = mid;
                } else {
                    b = mid;
                }
            }
            let crossing = if a_ok { a } else { b };
            if !in_feasible && f1 {
                current_lo = crossing;
                in_feasible = true;
            } else if in_feasible && !f1 {
                raw_intervals.push([current_lo, crossing]);
                in_feasible = false;
            }
        }
    }
    if in_feasible {
        raw_intervals.push([current_lo, hi]);
    }

    let mut intervals: Vec<[Scalar; 2]> = Vec::new();
    for [a, b] in raw_intervals {
        let a_c = scalar::clamp(a, lo, hi);
        let b_c = scalar::clamp(b, a_c, hi);
        if let Some(last) = intervals.last_mut() {
            if a_c <= last[1] + 1e-9 {
                last[1] = scalar::js_max(last[1], b_c);
                continue;
            }
        }
        intervals.push([a_c, b_c]);
    }

    if !intervals.is_empty() {
        let clamped_cur = scalar::clamp(current, lo, hi);
        let mut best_val = clamped_cur;
        let mut inside = false;
        let mut best_dist = Scalar::INFINITY;
        for &[a, b] in &intervals {
            if clamped_cur >= a - 1e-9 && clamped_cur <= b + 1e-9 {
                inside = true;
                best_val = clamped_cur;
                break;
            }
            let near = scalar::clamp(clamped_cur, a, b);
            let d = (near - clamped_cur).abs();
            if d < best_dist {
                best_dist = d;
                best_val = near;
            }
        }
        if !inside && !best_val.is_finite() {
            best_val = 0.5 * (intervals[0][0] + intervals[0][1]);
        }
        return ParameterFeasibilitySliceV1 {
            path: range.path.clone(),
            intervals,
            best_approach_value: best_val,
            min_violation_margin: 0.0,
        };
    }

    let mut best_idx = 0_usize;
    let mut best_g = gs[0];
    for (idx, &g) in gs.iter().enumerate().skip(1) {
        if g < best_g {
            best_g = g;
            best_idx = idx;
        }
    }
    let mut left = if best_idx > 0 { xs[best_idx - 1] } else { lo };
    let mut right = if best_idx + 1 < COARSE_POINTS {
        xs[best_idx + 1]
    } else {
        hi
    };
    let mut best_x = xs[best_idx];
    let mut ws = warms[best_idx];
    for _ in 0..BISECT_STEPS {
        let m1 = left + (right - left) / 3.0;
        let m2 = right - (right - left) / 3.0;
        let (g1, w1) = eval_at(m1, ws.as_ref());
        if w1.is_some() {
            ws = w1;
        }
        let (g2, w2) = eval_at(m2, ws.as_ref());
        if w2.is_some() {
            ws = w2;
        }
        if g1 < best_g {
            best_g = g1;
            best_x = m1;
        }
        if g2 < best_g {
            best_g = g2;
            best_x = m2;
        }
        if g1 <= g2 {
            right = m2;
        } else {
            left = m1;
        }
    }

    ParameterFeasibilitySliceV1 {
        path: range.path.clone(),
        intervals: Vec::new(),
        best_approach_value: scalar::clamp(best_x, lo, hi),
        min_violation_margin: scalar::js_max(0.0, best_g),
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
#[must_use]
pub fn evaluate_feasibility_only(input: &PhysicsInputV1) -> (bool, Vec<ConstraintViolationV1>) {
    let ev = evaluate_point_masked(input, ALL_CONSTRAINTS_MASK, None, true);
    let feasible = ev.violations.is_empty();
    (feasible, ev.violations)
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
#[must_use]
pub fn evaluate_feasibility_and_slices(request: &FeasibilityEvalRequest) -> FeasibilityReportV1 {
    let base_eval = evaluate_point_masked(&request.input, ALL_CONSTRAINTS_MASK, None, true);
    let feasible = base_eval.violations.is_empty();
    let _ = (&base_eval.static_ref, &base_eval.trim_result);
    let base_warm = base_eval.next_warm.as_ref();
    let mut slices = Vec::with_capacity(request.parameter_ranges.len());
    for range in &request.parameter_ranges {
        slices.push(scan_parameter_slice(&request.input, range, base_warm));
    }
    FeasibilityReportV1 {
        feasible,
        violations: base_eval.violations,
        slices,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn f1_2026_default_is_globally_feasible_with_non_empty_slices() {
        let req = FeasibilityEvalRequest {
            input: PhysicsInputV1::default(),
            parameter_ranges: vec![
                ParameterRangeSpecV1 {
                    path: "setup.fuelMass".to_string(),
                    min: 0.0,
                    max: 110.0,
                },
                ParameterRangeSpecV1 {
                    path: "setup.torsionRateF".to_string(),
                    min: 600.0,
                    max: 3000.0,
                },
                ParameterRangeSpecV1 {
                    path: "setup.rodLengthDeltaMmF".to_string(),
                    min: -8.0,
                    max: 8.0,
                },
                ParameterRangeSpecV1 {
                    path: "boundary.speedKph".to_string(),
                    min: 0.0,
                    max: 330.0,
                },
            ],
        };
        let report = evaluate_feasibility_and_slices(&req);
        assert!(report.feasible, "violations: {:?}", report.violations);
        assert!(report.violations.is_empty());
        assert_eq!(report.slices.len(), 4);
        for slice in &report.slices {
            assert!(!slice.intervals.is_empty(), "empty slice for {}", slice.path);
            assert_eq!(slice.min_violation_margin, 0.0);
        }
    }

    #[test]
    fn malformed_wishbone_and_unreachable_pushrod_are_caught_with_margins() {
        let mut bad_wb = PhysicsInputV1::default();
        bad_wb.vehicle.front_suspension.lower_front_len = 0.1;
        bad_wb.vehicle.front_suspension.lower_rear_len = 0.1;
        let (ok, viols) = evaluate_feasibility_only(&bad_wb);
        assert!(!ok);
        assert!(viols
            .iter()
            .any(|v| v.id.contains("lower_wishbone_closure") && v.margin > 0.0));

        let mut bad_rod = PhysicsInputV1::default();
        bad_rod.vehicle.front_suspension.rod_length = 0.30;
        let req = FeasibilityEvalRequest {
            input: bad_rod,
            parameter_ranges: vec![
                ParameterRangeSpecV1 {
                    path: "vehicle.frontSuspension.rodLength".to_string(),
                    min: 0.30,
                    max: 0.85,
                },
                ParameterRangeSpecV1 {
                    path: "setup.damperRateF".to_string(),
                    min: 500.0,
                    max: 8000.0,
                },
            ],
        };
        let report = evaluate_feasibility_and_slices(&req);
        assert!(!report.feasible);
        assert!(report
            .violations
            .iter()
            .any(|v| v.id.contains("rod_reachability") && v.margin > 0.0));
        let rod_slice = &report.slices[0];
        assert!(
            !rod_slice.intervals.is_empty(),
            "rodLength slice must expose reachable interval around 0.707 m"
        );
        let damper_slice = &report.slices[1];
        assert_eq!(
            damper_slice.intervals,
            vec![[500.0, 8000.0]],
            "unrelated damper slider must not be painted infeasible by front rod violation"
        );
    }

    #[test]
    fn deep_water_multi_coupled_cornering_yields_empty_intervals_and_approach_anchor() {
        let mut deep = PhysicsInputV1::default();
        deep.boundary.speed_kph = 120.0;
        deep.boundary.target_lat_g = 4.2;
        deep.boundary.surface_grip = 0.5;
        deep.setup.aero_level = 10.0;

        let req = FeasibilityEvalRequest {
            input: deep,
            parameter_ranges: vec![
                ParameterRangeSpecV1 {
                    path: "boundary.surfaceGrip".to_string(),
                    min: 0.2,
                    max: 1.4,
                },
                ParameterRangeSpecV1 {
                    path: "boundary.targetLatG".to_string(),
                    min: -4.5,
                    max: 4.5,
                },
                ParameterRangeSpecV1 {
                    path: "setup.aeroLevel".to_string(),
                    min: 0.0,
                    max: 100.0,
                },
                ParameterRangeSpecV1 {
                    path: "setup.brakeBias".to_string(),
                    min: 48.0,
                    max: 68.0,
                },
            ],
        };
        let report = evaluate_feasibility_and_slices(&req);
        assert!(!report.feasible);
        assert!(report
            .violations
            .iter()
            .any(|v| v.id == "trim.corner_grip_envelope" && v.margin > 0.5));

        let grip_slice = &report.slices[0];
        assert!(grip_slice.intervals.is_empty());
        assert!(grip_slice.best_approach_value > 1.25);
        assert!(grip_slice.min_violation_margin > 0.0);

        let lat_g_slice = &report.slices[1];
        assert!(!lat_g_slice.intervals.is_empty());
        let [lo, hi] = lat_g_slice.intervals[0];
        assert!(lo < 0.0 && hi > 0.0 && hi < 2.0);

        let aero_slice = &report.slices[2];
        assert!(aero_slice.intervals.is_empty());
        assert!(aero_slice.best_approach_value > 85.0);

        let brake_slice = &report.slices[3];
        assert_eq!(brake_slice.intervals, vec![[48.0, 68.0]]);
    }
}
