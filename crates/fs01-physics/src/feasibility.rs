extern crate alloc;

use alloc::{
    format,
    string::{String, ToString},
    vec,
    vec::Vec,
};
use core::sync::atomic::{AtomicBool, Ordering};
use fs01_math::{scalar, Mat3, Quat, Scalar, Vec3};

use crate::{
    aero,
    config::{
        AxleMechanismSpecV1, BoundaryConditionV1, MotionClassification, PhysicsInputV1,
        AERO_BALANCE_PCT_CLAMP, DEFAULT_SURFACE_GRIP, DESIGN_RIDE_HEIGHT_F, DESIGN_RIDE_HEIGHT_R,
        EFFECTIVE_ZERO_SPEED_KPH, GRAVITY, MIN_SURFACE_GRIP, STRAIGHT_LINE_LAT_G_EPS,
    },
    static_solver::{
        compute_static, compute_static_with_options, dims_from_derived, StaticReference,
        BUMP_STOP_KNEE_M, BUMP_STOP_STIFFNESS_N_PER_M,
    },
    suspension::{
        body_normal, corner_jacobian_det, derive_axle_assembly_pose, rocker_reachability_margin_m,
        solve_corner_into, suspension_build_from_spec, wishbone_circle_margin, CornerGeometry,
        CornerSeed, CornerSolution, DerivedAxleAssemblyPose, DerivedVehicleDimensions,
        SuspensionGeometry, SUSP_RATIO_MAX, SUSP_RATIO_MIN,
    },
    tire,
    trim::{
        compute_trim, evaluate_trim_envelope_warm, TrimInput, TrimReason, TrimResult,
        TrimWarmStart,
    },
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
const TERNARY_STEPS: usize = 12;
const POCKET_BISECT_STEPS: usize = 8;
const TRAVEL_SAMPLES_M: [Scalar; 5] = [-0.045, -0.022, 0.0, 0.022, 0.045];
const SPRAG_MAX_DROOP_M: Scalar = 0.022;
const FRONT_SPRAG_RACK_SAMPLES_M: [Scalar; 2] = [-0.0325, 0.0325];
const EPS_SPRAG: Scalar = 0.10;

const MASK_MASS_DRY: u64 = 1 << 0;
const MASK_FUEL: u64 = 1 << 1;
const MASK_INERTIA: u64 = 1 << 2;
const MASK_WHEEL_R: u64 = 1 << 3;
const MASK_TIRE_W_F: u64 = 1 << 4;
const MASK_TIRE_W_R: u64 = 1 << 5;
const MASK_DRIVE_TORQUE: u64 = 1 << 6;
const MASK_BRAKE_TORQUE: u64 = 1 << 7;
const MASK_AERO_REF_CL: u64 = 1 << 8;
const MASK_AERO_REF_CD: u64 = 1 << 9;
const MASK_WEIGHT_PCT: u64 = 1 << 10;
const MASK_CG_H: u64 = 1 << 11;
const MASK_CG_LAT: u64 = 1 << 12;
const MASK_STIFF_F: u64 = 1 << 13;
const MASK_STIFF_R: u64 = 1 << 14;
const MASK_DAMP_F: u64 = 1 << 15;
const MASK_DAMP_R: u64 = 1 << 16;
const MASK_ARB_F: u64 = 1 << 17;
const MASK_ARB_R: u64 = 1 << 18;
const MASK_BUMP_GAP_F: u64 = 1 << 19;
const MASK_BUMP_GAP_R: u64 = 1 << 20;
const MASK_BRAKE_BIAS: u64 = 1 << 21;
const MASK_AERO_LEVEL: u64 = 1 << 22;
const MASK_AERO_BALANCE: u64 = 1 << 23;
const MASK_SPEED: u64 = 1 << 24;
const MASK_LAT_G: u64 = 1 << 25;
const MASK_SLOPE: u64 = 1 << 26;
const MASK_BANK: u64 = 1 << 27;
const MASK_GRIP: u64 = 1 << 28;
const MASK_FRONT_GEOM: u64 = 1 << 29;
const MASK_REAR_GEOM: u64 = 1 << 30;
const MASK_FRONT_ROD: u64 = 1 << 31;
const MASK_REAR_ROD: u64 = 1 << 32;
const MASK_STATIC_EQ: u64 = 1 << 33;
const MASK_TRIM: u64 = 1 << 34;
const MASK_FRONT_SPRAG: u64 = 1 << 35;
const MASK_REAR_SPRAG: u64 = 1 << 36;

const ALL_CONSTRAINTS_MASK: u64 = (1_u64 << 37) - 1;
const BOUNDARY_AND_TRIM_MASK: u64 =
    MASK_SPEED | MASK_LAT_G | MASK_SLOPE | MASK_BANK | MASK_GRIP | MASK_TRIM;
const PLANT_CONSTRAINTS_MASK: u64 = ALL_CONSTRAINTS_MASK & !BOUNDARY_AND_TRIM_MASK;
const GEOMETRY_AFFECTING_MASK: u64 =
    MASK_FRONT_GEOM | MASK_REAR_GEOM | MASK_FRONT_ROD | MASK_REAR_ROD;

#[inline]
fn is_cancelled(cancel: Option<&AtomicBool>) -> bool {
    cancel.is_some_and(|flag| flag.load(Ordering::Relaxed))
}

#[inline]
fn normalize_plant_input(input: &PhysicsInputV1) -> PhysicsInputV1 {
    PhysicsInputV1 {
        vehicle: input.vehicle,
        setup: input.setup,
        boundary: BoundaryConditionV1::f1_2026_default(),
        excitation: None,
        driver: crate::config::DriverSpecV1::f1_2026_default(),
    }
}

fn plant_path_dependency_mask(path: &str) -> u64 {
    if path.starts_with("boundary.") || path.starts_with("driver.") {
        return 0;
    }
    path_dependency_mask(path) & PLANT_CONSTRAINTS_MASK
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum GeometryChangeKind {
    Unchanged,
    RodDeltaOnly,
    FullRebuild,
}

fn plant_geometry_change_kind(path: &str, mask: u64) -> GeometryChangeKind {
    if (mask & GEOMETRY_AFFECTING_MASK) == 0 {
        GeometryChangeKind::Unchanged
    } else if path == "setup.rodLengthDeltaMmF" || path == "setup.rodLengthDeltaMmR" {
        GeometryChangeKind::RodDeltaOnly
    } else {
        GeometryChangeKind::FullRebuild
    }
}

fn path_dependency_mask(path: &str) -> u64 {
    match path {
        "vehicle.dryMass" => {
            MASK_MASS_DRY | MASK_CG_H | MASK_FRONT_SPRAG | MASK_REAR_SPRAG | MASK_STATIC_EQ | MASK_TRIM
        }
        "vehicle.inertiaScale" => MASK_INERTIA,
        "vehicle.wheelRadius" => {
            MASK_WHEEL_R
                | MASK_FRONT_GEOM
                | MASK_REAR_GEOM
                | MASK_FRONT_ROD
                | MASK_REAR_ROD
                | MASK_FRONT_SPRAG
                | MASK_REAR_SPRAG
                | MASK_STATIC_EQ
                | MASK_TRIM
        }
        "vehicle.tireWidthF" => MASK_TIRE_W_F | MASK_FRONT_SPRAG | MASK_TRIM,
        "vehicle.tireWidthR" => MASK_TIRE_W_R | MASK_REAR_SPRAG | MASK_TRIM,
        "vehicle.maxDriveTorque" => MASK_DRIVE_TORQUE | MASK_TRIM,
        "vehicle.maxBrakeTorque" => MASK_BRAKE_TORQUE,
        "vehicle.aeroRefClA" => MASK_AERO_REF_CL | MASK_TRIM,
        "vehicle.aeroRefCdA" => MASK_AERO_REF_CD | MASK_TRIM,
        "setup.fuelMass" => {
            MASK_FUEL | MASK_CG_H | MASK_FRONT_SPRAG | MASK_REAR_SPRAG | MASK_STATIC_EQ | MASK_TRIM
        }
        "setup.frontWeightPct" => {
            MASK_WEIGHT_PCT | MASK_FRONT_SPRAG | MASK_REAR_SPRAG | MASK_STATIC_EQ | MASK_TRIM
        }
        "setup.cgHeight" => MASK_CG_H | MASK_STATIC_EQ | MASK_TRIM,
        "setup.cgLateral" => MASK_CG_LAT | MASK_STATIC_EQ | MASK_TRIM,
        "setup.torsionRateF" => MASK_STIFF_F | MASK_STATIC_EQ | MASK_TRIM,
        "setup.torsionRateR" => MASK_STIFF_R | MASK_STATIC_EQ | MASK_TRIM,
        "setup.damperRateF" => MASK_DAMP_F,
        "setup.damperRateR" => MASK_DAMP_R,
        "setup.arbRateF" => MASK_ARB_F | MASK_STATIC_EQ | MASK_TRIM,
        "setup.arbRateR" => MASK_ARB_R | MASK_STATIC_EQ | MASK_TRIM,
        "setup.bumpStopGapF" => MASK_BUMP_GAP_F | MASK_STATIC_EQ | MASK_TRIM,
        "setup.bumpStopGapR" => MASK_BUMP_GAP_R | MASK_STATIC_EQ | MASK_TRIM,
        "setup.rodLengthDeltaMmF" => MASK_FRONT_ROD | MASK_FRONT_SPRAG | MASK_STATIC_EQ | MASK_TRIM,
        "setup.rodLengthDeltaMmR" => MASK_REAR_ROD | MASK_REAR_SPRAG | MASK_STATIC_EQ | MASK_TRIM,
        "setup.tieRodDeltaMmF" | "setup.camberShimDegF" => {
            MASK_FRONT_GEOM | MASK_FRONT_ROD | MASK_FRONT_SPRAG | MASK_STATIC_EQ | MASK_TRIM
        }
        "setup.tieRodDeltaMmR" | "setup.camberShimDegR" => {
            MASK_REAR_GEOM | MASK_REAR_ROD | MASK_REAR_SPRAG | MASK_STATIC_EQ | MASK_TRIM
        }
        "setup.tireCompound" => MASK_FRONT_SPRAG | MASK_REAR_SPRAG | MASK_TRIM,
        "setup.brakeBias" => MASK_BRAKE_BIAS,
        "setup.aeroLevel" => MASK_AERO_LEVEL | MASK_TRIM,
        "setup.aeroBalance" => MASK_AERO_BALANCE | MASK_TRIM,
        "boundary.speedKph" => MASK_SPEED | MASK_TRIM,
        "boundary.targetLatG" => MASK_LAT_G | MASK_TRIM,
        "boundary.slopeDeg" => MASK_SLOPE | MASK_STATIC_EQ | MASK_TRIM,
        "boundary.bankDeg" => MASK_BANK | MASK_STATIC_EQ | MASK_TRIM,
        "boundary.surfaceGrip" => MASK_GRIP | MASK_FRONT_SPRAG | MASK_REAR_SPRAG | MASK_TRIM,
        p if p.starts_with("vehicle.frontSuspension.cartridge.boxY") => {
            MASK_CG_H | MASK_FRONT_ROD | MASK_FRONT_SPRAG | MASK_STATIC_EQ | MASK_TRIM
        }
        p if p.starts_with("vehicle.rearSuspension.cartridge.boxY") => {
            MASK_CG_H | MASK_REAR_ROD | MASK_REAR_SPRAG | MASK_STATIC_EQ | MASK_TRIM
        }
        p if p.starts_with("vehicle.frontSuspension.cartridge.")
            || p == "vehicle.frontSuspension.rodLength" =>
        {
            MASK_FRONT_ROD | MASK_FRONT_SPRAG | MASK_STATIC_EQ | MASK_TRIM
        }
        p if p.starts_with("vehicle.rearSuspension.cartridge.")
            || p == "vehicle.rearSuspension.rodLength" =>
        {
            MASK_REAR_ROD | MASK_REAR_SPRAG | MASK_STATIC_EQ | MASK_TRIM
        }
        p if p.starts_with("vehicle.frontSuspension.") => {
            MASK_FRONT_GEOM | MASK_FRONT_ROD | MASK_FRONT_SPRAG | MASK_STATIC_EQ | MASK_TRIM
        }
        p if p.starts_with("vehicle.rearSuspension.") => {
            MASK_REAR_GEOM | MASK_REAR_ROD | MASK_REAR_SPRAG | MASK_STATIC_EQ | MASK_TRIM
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

fn unit_scale(unit: &str) -> Scalar {
    match unit {
        "N" | "N·m" => 500.0,
        "kN" => 0.5,
        "mm" => 5.0,
        "m" | "rad" | "det" => 0.05,
        "G" => 0.5,
        "deg" | "%" => 5.0,
        "kg" => 50.0,
        "km/h" => 20.0,
        "N·m/rad" | "N·s/m" => 100.0,
        "mu" | "ratio" => 0.2,
        "x" => 0.1,
        _ => 1.0,
    }
}

#[allow(clippy::too_many_arguments)]
fn record_constraint<F>(
    violations: &mut Vec<ConstraintViolationV1>,
    has_violation: &mut bool,
    max_margin: &mut Scalar,
    max_norm_margin: &mut Scalar,
    collect_violations: bool,
    id: &str,
    margin: Scalar,
    unit: &str,
    message: F,
    involved: &[&str],
) where
    F: FnOnce() -> String,
{
    let m = if margin.is_finite() { margin } else { 1.0 };
    let nm = m / unit_scale(unit);
    *max_margin = scalar::js_max(*max_margin, m);
    *max_norm_margin = scalar::js_max(*max_norm_margin, nm);
    if m > 0.0 {
        *has_violation = true;
        if collect_violations {
            violations.push(ConstraintViolationV1 {
                id: id.to_string(),
                margin: m,
                unit: unit.to_string(),
                message: message(),
                involved_paths: strs(involved),
            });
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn push_if_violated(
    violations: &mut Vec<ConstraintViolationV1>,
    max_margin: &mut Scalar,
    max_norm_margin: &mut Scalar,
    id: &str,
    margin: Scalar,
    unit: &str,
    message: String,
    involved: &[&str],
) {
    let mut ignored = false;
    record_constraint(
        violations,
        &mut ignored,
        max_margin,
        max_norm_margin,
        true,
        id,
        margin,
        unit,
        || message,
        involved,
    );
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct AxleSpragEnvelope {
    pub k_mag: Scalar,
    pub sin_gamma: Scalar,
    pub valid: bool,
}

impl AxleSpragEnvelope {
    pub const fn empty() -> Self {
        Self {
            k_mag: 0.0,
            sin_gamma: 0.0,
            valid: false,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct BaseGeometryCache {
    pub geometry_travel_ok: bool,
    pub front_sprag: AxleSpragEnvelope,
    pub rear_sprag: AxleSpragEnvelope,
}

#[inline]
pub(crate) fn sprag_margin_for_sample(
    k_mag: Scalar,
    sin_gamma: Scalar,
    nominal_corner_load_n: Scalar,
    surface_grip: Scalar,
    compound: crate::config::TireCompound,
    tire_width: Scalar,
) -> Scalar {
    let eff_grip = if surface_grip.is_finite() {
        scalar::js_max(0.0, surface_grip)
    } else {
        DEFAULT_SURFACE_GRIP
    };
    let mu_eff = if eff_grip > 0.0 {
        let mu_nom = tire::effective_mu_with_camber(
            nominal_corner_load_n,
            eff_grip,
            compound,
            tire_width,
            sin_gamma,
        );
        let mu_light =
            tire::effective_mu_with_camber(0.0, eff_grip, compound, tire_width, sin_gamma);
        scalar::js_max(mu_nom, mu_light)
    } else {
        0.0
    };
    let denom = 1.0 - mu_eff * k_mag;
    EPS_SPRAG - denom
}

#[derive(Clone, Copy, Debug)]
enum SpragSample {
    Valid { k_mag: Scalar, sin_gamma: Scalar },
    Unconverged,
}

#[derive(Clone, Copy, Debug)]
struct SpragSampleList {
    samples: [SpragSample; 12],
    len: usize,
}

impl SpragSampleList {
    const fn empty() -> Self {
        Self {
            samples: [SpragSample::Unconverged; 12],
            len: 0,
        }
    }

    fn push(&mut self, sample: SpragSample) {
        if self.len < self.samples.len() {
            self.samples[self.len] = sample;
            self.len += 1;
        }
    }

    fn max_margin(
        &self,
        nominal_corner_load_n: Scalar,
        surface_grip: Scalar,
        compound: crate::config::TireCompound,
        tire_width: Scalar,
    ) -> Scalar {
        let mut max_sprag_margin = Scalar::NEG_INFINITY;
        for sample in &self.samples[..self.len] {
            let sprag_m = match *sample {
                SpragSample::Valid { k_mag, sin_gamma } => sprag_margin_for_sample(
                    k_mag,
                    sin_gamma,
                    nominal_corner_load_n,
                    surface_grip,
                    compound,
                    tire_width,
                ),
                SpragSample::Unconverged => -0.1,
            };
            max_sprag_margin = scalar::js_max(max_sprag_margin, sprag_m);
        }
        max_sprag_margin
    }
}

#[derive(Clone, Copy, Debug)]
struct BaseAxleTravelCache {
    valid: bool,
    push_points: [Vec3; 5],
    seeds: [Option<CornerSeed>; 5],
    jac_m: Scalar,
    sprag: SpragSampleList,
}

impl BaseAxleTravelCache {
    const fn empty() -> Self {
        Self {
            valid: false,
            push_points: [Vec3::zero(); 5],
            seeds: [None; 5],
            jac_m: 1.0,
            sprag: SpragSampleList::empty(),
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct NominalCornerDesign {
    rocker_angle0: Scalar,
    d_theta_dy: Scalar,
    motion_ratio: Scalar,
    length0: Scalar,
}

#[derive(Clone, Copy, Debug)]
struct NominalDesignCache {
    valid: bool,
    corners: [NominalCornerDesign; 4],
}

impl NominalDesignCache {
    const fn empty() -> Self {
        Self {
            valid: false,
            corners: [NominalCornerDesign {
                rocker_angle0: 0.0,
                d_theta_dy: 9.7,
                motion_ratio: 0.5,
                length0: 0.3,
            }; 4],
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct FlatStaticWarmStart {
    valid: bool,
    heave: Scalar,
    pitch: Scalar,
    roll: Scalar,
    seeds: [Option<CornerSeed>; 4],
}

impl FlatStaticWarmStart {
    const fn empty() -> Self {
        Self {
            valid: false,
            heave: 0.0,
            pitch: 0.0,
            roll: 0.0,
            seeds: [None; 4],
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct PlantBaseCache {
    built_susp: Option<(SuspensionGeometry, DerivedVehicleDimensions)>,
    front_travel: BaseAxleTravelCache,
    rear_travel: BaseAxleTravelCache,
    nominal_design: NominalDesignCache,
    base_static_warm: FlatStaticWarmStart,
}

impl PlantBaseCache {
    const fn empty() -> Self {
        Self {
            built_susp: None,
            front_travel: BaseAxleTravelCache::empty(),
            rear_travel: BaseAxleTravelCache::empty(),
            nominal_design: NominalDesignCache::empty(),
            base_static_warm: FlatStaticWarmStart::empty(),
        }
    }
}

#[allow(clippy::too_many_arguments)]
#[inline]
fn update_sprag_envelope(
    worst: &mut AxleSpragEnvelope,
    worst_score: &mut Scalar,
    max_sprag_margin: &mut Scalar,
    sample_out: Option<&mut SpragSampleList>,
    sol: &CornerSolution,
    wheel_radius: Scalar,
    nominal_corner_load_n: Scalar,
    surface_grip: Scalar,
    compound: crate::config::TireCompound,
    tire_width: Scalar,
) {
    if sol.converged
        && sol.k_x.is_finite()
        && sol.k_z.is_finite()
        && sol.k_phi.is_finite()
    {
        let heading = tire::wheel_heading(Quat::identity(), Some(sol.wheel_quat));
        let k_free = scalar::js_hypot2(sol.k_x, sol.k_z);
        let k_brake = scalar::js_hypot2(
            sol.k_x + wheel_radius * sol.k_phi * heading.fwd_x,
            sol.k_z + wheel_radius * sol.k_phi * heading.fwd_z,
        );
        let k_mag = scalar::js_max(k_free, k_brake);
        let sg = if sol.sin_gamma.is_finite() {
            scalar::clamp(sol.sin_gamma, -1.0, 1.0)
        } else {
            0.0
        };
        if let Some(list) = sample_out {
            list.push(SpragSample::Valid {
                k_mag,
                sin_gamma: sg,
            });
        }
        let eta = scalar::js_max(0.0, 1.0 - tire::TIRE_K_GAMMA_LOSS * sg * sg);
        let score = k_mag * eta;
        if !worst.valid || score > *worst_score {
            *worst_score = score;
            *worst = AxleSpragEnvelope {
                k_mag,
                sin_gamma: sg,
                valid: true,
            };
        }
        let sprag_m = sprag_margin_for_sample(
            k_mag,
            sg,
            nominal_corner_load_n,
            surface_grip,
            compound,
            tire_width,
        );
        *max_sprag_margin = scalar::js_max(*max_sprag_margin, sprag_m);
    } else {
        if let Some(list) = sample_out {
            list.push(SpragSample::Unconverged);
        }
        *max_sprag_margin = scalar::js_max(*max_sprag_margin, -0.1);
    }
}

struct CornerTravelMargins {
    reach_m: Scalar,
    deadpoint_m: Scalar,
    jac_m: Scalar,
    ratio_m: Scalar,
    sprag_m: Scalar,
    worst_sprag: AxleSpragEnvelope,
}

fn evaluate_corner_travel_with_samples(
    corner: &CornerGeometry,
    wheel_radius: Scalar,
    nominal_corner_load_n: Scalar,
    surface_grip: Scalar,
    compound: crate::config::TireCompound,
    tire_width: Scalar,
    cancel: Option<&AtomicBool>,
) -> Option<(CornerTravelMargins, BaseAxleTravelCache)> {
    let mut max_reach_margin = Scalar::NEG_INFINITY;
    let mut max_deadpoint_margin = Scalar::NEG_INFINITY;
    let mut max_jac_margin = Scalar::NEG_INFINITY;
    let mut max_ratio_margin = Scalar::NEG_INFINITY;
    let mut max_sprag_margin = Scalar::NEG_INFINITY;
    let mut worst_sprag = AxleSpragEnvelope::empty();
    let mut worst_score = Scalar::NEG_INFINITY;
    let mut samples = SpragSampleList::empty();
    let mut push_points = [Vec3::zero(); 5];
    let mut converged_seeds: [Option<CornerSeed>; 5] = [None; 5];
    let mut all_converged = true;
    let mut first_det_sign: Option<Scalar> = None;
    let mut prev_seed = None;
    let mut base_seeds: [Option<CornerSeed>; 5] = [None; 5];
    let q_id = Quat::identity();

    for (idx, &h) in TRAVEL_SAMPLES_M.iter().enumerate() {
        if is_cancelled(cancel) {
            return None;
        }
        let (sol, det, reach_m, sin_psi) =
            corner_jacobian_det(corner, Vec3::new(0.0, h, 0.0), q_id, 0.0, prev_seed, 0.0);
        push_points[idx] = sol.push_point;
        if sol.converged {
            converged_seeds[idx] = Some(sol.seed);
        } else {
            all_converged = false;
        }
        if sol.ok {
            prev_seed = Some(sol.seed);
            base_seeds[idx] = Some(sol.seed);
        } else {
            base_seeds[idx] = prev_seed;
        }
        max_reach_margin = scalar::js_max(max_reach_margin, reach_m);
        let dp_m = 0.02 - sin_psi;
        max_deadpoint_margin = scalar::js_max(max_deadpoint_margin, dp_m);
        let det_abs = if det.is_finite() { det.abs() } else { 0.0 };
        let mut jac_m = if !sol.converged {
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
        let ratio_m = if sol.converged && sol.rocker.feasible {
            if let Some(mr) = sol.motion_ratio.filter(|v| v.is_finite()) {
                scalar::js_max(SUSP_RATIO_MIN - mr, mr - SUSP_RATIO_MAX)
            } else if !sol.motion_ratio_ok {
                0.2
            } else {
                -0.1
            }
        } else {
            -0.1
        };
        max_ratio_margin = scalar::js_max(max_ratio_margin, ratio_m);

        if h <= SPRAG_MAX_DROOP_M + 1e-12 {
            update_sprag_envelope(
                &mut worst_sprag,
                &mut worst_score,
                &mut max_sprag_margin,
                Some(&mut samples),
                &sol,
                wheel_radius,
                nominal_corner_load_n,
                surface_grip,
                compound,
                tire_width,
            );
        }
    }

    if corner.front {
        for &rack_shift in &FRONT_SPRAG_RACK_SAMPLES_M {
            let mut steer_seed: Option<CornerSeed> = None;
            for (idx, &h) in TRAVEL_SAMPLES_M.iter().enumerate() {
                if h > SPRAG_MAX_DROOP_M + 1e-12 {
                    continue;
                }
                if is_cancelled(cancel) {
                    return None;
                }
                let seed = steer_seed.or(base_seeds[idx]);
                let (sol, _, _, _) = corner_jacobian_det(
                    corner,
                    Vec3::new(0.0, h, 0.0),
                    q_id,
                    rack_shift,
                    seed,
                    0.0,
                );
                if sol.ok {
                    steer_seed = Some(sol.seed);
                }
                update_sprag_envelope(
                    &mut worst_sprag,
                    &mut worst_score,
                    &mut max_sprag_margin,
                    Some(&mut samples),
                    &sol,
                    wheel_radius,
                    nominal_corner_load_n,
                    surface_grip,
                    compound,
                    tire_width,
                );
            }
        }
    }

    Some((
        CornerTravelMargins {
            reach_m: max_reach_margin,
            deadpoint_m: max_deadpoint_margin,
            jac_m: max_jac_margin,
            ratio_m: max_ratio_margin,
            sprag_m: max_sprag_margin,
            worst_sprag,
        },
        BaseAxleTravelCache {
            valid: all_converged,
            push_points,
            seeds: converged_seeds,
            jac_m: max_jac_margin,
            sprag: samples,
        },
    ))
}

fn evaluate_rod_delta_travel_cached(
    corner: &CornerGeometry,
    base_travel: &BaseAxleTravelCache,
    nominal_corner_load_n: Scalar,
    surface_grip: Scalar,
    compound: crate::config::TireCompound,
    tire_width: Scalar,
    cancel: Option<&AtomicBool>,
) -> Option<CornerTravelMargins> {
    let mut max_reach_margin = Scalar::NEG_INFINITY;
    let mut max_deadpoint_margin = Scalar::NEG_INFINITY;
    let mut max_ratio_margin = Scalar::NEG_INFINITY;
    let mut prev_rocker_angle: Option<Scalar> = None;
    let q_id = Quat::identity();
    let nb = Vec3::new(0.0, 1.0, 0.0);
    let mut sol = CornerSolution::empty();

    for (idx, &h) in TRAVEL_SAMPLES_M.iter().enumerate() {
        if is_cancelled(cancel) {
            return None;
        }
        let (reach_m, sin_psi) = rocker_reachability_margin_m(
            corner.design.pivot,
            corner.design.push_arm,
            base_travel.push_points[idx],
            corner.design.push_len0,
        );
        max_reach_margin = scalar::js_max(max_reach_margin, reach_m);
        max_deadpoint_margin = scalar::js_max(max_deadpoint_margin, 0.02 - sin_psi);
        let ratio_m = if reach_m > 1e-5 {
            -0.1
        } else {
            let seed = base_travel.seeds[idx].map(|s| CornerSeed {
                th_l: s.th_l,
                th_u: s.th_u,
                spin: s.spin,
                rocker_angle: prev_rocker_angle.unwrap_or(Scalar::NAN),
            });
            solve_corner_into(
                corner,
                Vec3::new(0.0, h, 0.0),
                q_id,
                nb,
                0.0,
                seed,
                true,
                0.0,
                &mut sol,
            );
            if sol.ok {
                prev_rocker_angle = Some(sol.seed.rocker_angle);
            }
            if sol.converged && sol.rocker.feasible {
                if let Some(mr) = sol.motion_ratio.filter(|v| v.is_finite()) {
                    scalar::js_max(SUSP_RATIO_MIN - mr, mr - SUSP_RATIO_MAX)
                } else if !sol.motion_ratio_ok {
                    0.2
                } else {
                    -0.1
                }
            } else {
                -0.1
            }
        };
        max_ratio_margin = scalar::js_max(max_ratio_margin, ratio_m);
    }

    let sprag_m = base_travel.sprag.max_margin(
        nominal_corner_load_n,
        surface_grip,
        compound,
        tire_width,
    );

    Some(CornerTravelMargins {
        reach_m: max_reach_margin,
        deadpoint_m: max_deadpoint_margin,
        jac_m: base_travel.jac_m,
        ratio_m: max_ratio_margin,
        sprag_m,
        worst_sprag: AxleSpragEnvelope::empty(),
    })
}

fn build_nominal_design_cache(susp: &SuspensionGeometry) -> NominalDesignCache {
    let has_rod_delta = (susp.corners[0].design.push_len0
        - susp.corners[0].design.nominal_push_len0)
        .abs()
        > 1e-12
        || (susp.corners[2].design.push_len0 - susp.corners[2].design.nominal_push_len0).abs()
            > 1e-12;
    let nominal_owned;
    let nominal_susp = if has_rod_delta {
        nominal_owned = susp.with_rod_lengths([
            susp.corners[0].design.nominal_push_len0,
            susp.corners[1].design.nominal_push_len0,
            susp.corners[2].design.nominal_push_len0,
            susp.corners[3].design.nominal_push_len0,
        ]);
        &nominal_owned
    } else {
        susp
    };
    let mut corners = [NominalCornerDesign {
        rocker_angle0: 0.0,
        d_theta_dy: 9.7,
        motion_ratio: 0.5,
        length0: 0.3,
    }; 4];
    let nb = Vec3::new(0.0, 1.0, 0.0);
    let q_id = Quat::identity();
    let mut sol = CornerSolution::empty();
    for (i, slot) in corners.iter_mut().enumerate() {
        solve_corner_into(
            &nominal_susp.corners[i],
            Vec3::zero(),
            q_id,
            nb,
            0.0,
            None,
            true,
            0.0,
            &mut sol,
        );
        slot.rocker_angle0 = sol.rocker_angle;
        slot.d_theta_dy = sol
            .d_theta_dy
            .filter(|v| v.is_finite() && v.abs() > 1e-3)
            .unwrap_or(nominal_susp.corners[i].design.nominal_rocker_gain);
        slot.motion_ratio = sol
            .motion_ratio
            .filter(|v| v.is_finite() && v.abs() > 1e-3)
            .unwrap_or(0.5);
        slot.length0 = sol.coil_length;
    }
    NominalDesignCache {
        valid: true,
        corners,
    }
}

struct FlatStaticMetrics {
    force_error: Scalar,
    moment_x_error: Scalar,
    moment_z_error: Scalar,
    min_raw_load: Scalar,
    min_ride_height_mm: Scalar,
    min_bump_gap_mm: Scalar,
}

fn flat_static_metrics_from_reference(sr: &StaticReference) -> FlatStaticMetrics {
    let corner_rh_f =
        DESIGN_RIDE_HEIGHT_F + scalar::js_min(sr.corner_y[0], sr.corner_y[1]) * 1000.0;
    let corner_rh_r =
        DESIGN_RIDE_HEIGHT_R + scalar::js_min(sr.corner_y[2], sr.corner_y[3]) * 1000.0;
    let min_ride_height_mm = scalar::js_min(
        scalar::js_min(sr.ride_height_static_mm.front, sr.ride_height_static_mm.rear),
        scalar::js_min(corner_rh_f, corner_rh_r),
    );
    let mut min_bump_gap_mm = Scalar::INFINITY;
    for i in 0..4 {
        let gap_mm = sr.spring_design[i].bump_stop_gap * 1000.0
            - (sr.spring_design[i].design_corner_y - sr.corner_y[i]) * 1000.0;
        min_bump_gap_mm = scalar::js_min(min_bump_gap_mm, gap_mm);
    }
    FlatStaticMetrics {
        force_error: sr.force_error,
        moment_x_error: sr.moment_x_error,
        moment_z_error: sr.moment_z_error,
        min_raw_load: sr.min_raw_load,
        min_ride_height_mm,
        min_bump_gap_mm,
    }
}

#[allow(clippy::too_many_arguments)]
#[cfg_attr(target_arch = "wasm32", inline(never))]
fn evaluate_flat_static_plant_fast(
    input: &PhysicsInputV1,
    susp: &SuspensionGeometry,
    derived: &DerivedVehicleDimensions,
    nominal_design: &NominalDesignCache,
    warm_pose: Option<&mut FlatStaticWarmStart>,
    cancel: Option<&AtomicBool>,
) -> Option<FlatStaticMetrics> {
    if is_cancelled(cancel) {
        return None;
    }
    let dims = dims_from_derived(input, derived);
    let wheels: [_; 4] = core::array::from_fn(|i| susp.corners[i].wheel);
    let mass = scalar::js_max(1e-6, input.total_mass());
    let total_weight = mass * GRAVITY;
    let x_cg = dims.x_cg;
    let z_cg = input.setup.cg_lateral;
    let h_cg = input.effective_cg_height();
    let cg_body = Vec3::new(x_cg, h_cg, z_cg);

    let front_pct = input.setup.front_weight_pct / 100.0;
    let front_axle = total_weight * front_pct;
    let rear_axle = total_weight - front_axle;
    let right_share_f = scalar::clamp(0.5 + z_cg / dims.tf, 0.02, 0.98);
    let right_share_r = scalar::clamp(0.5 + z_cg / dims.tr, 0.02, 0.98);
    let base_loads = [
        front_axle * (1.0 - right_share_f),
        front_axle * right_share_f,
        rear_axle * (1.0 - right_share_r),
        rear_axle * right_share_r,
    ];

    let bump_gap_f = if input.setup.bump_stop_gap_f.is_finite() {
        scalar::js_max(0.0, input.setup.bump_stop_gap_f) / 1000.0
    } else {
        0.05
    };
    let bump_gap_r = if input.setup.bump_stop_gap_r.is_finite() {
        scalar::js_max(0.0, input.setup.bump_stop_gap_r) / 1000.0
    } else {
        0.055
    };
    let bump_stop_gap = [bump_gap_f, bump_gap_f, bump_gap_r, bump_gap_r];

    let k_tb_f = scalar::js_max(1e-3, input.setup.torsion_rate_f);
    let k_tb_r = scalar::js_max(1e-3, input.setup.torsion_rate_r);
    let torsion_rate = [k_tb_f, k_tb_f, k_tb_r, k_tb_r];
    let ref_angle: [Scalar; 4] = core::array::from_fn(|i| {
        nominal_design.corners[i].rocker_angle0
            + base_loads[i] / (torsion_rate[i] * nominal_design.corners[i].d_theta_dy)
    });
    let arb_f = scalar::js_max(0.0, input.setup.arb_rate_f);
    let arb_r = scalar::js_max(0.0, input.setup.arb_rate_r);

    let has_rod_delta = (susp.corners[0].design.push_len0
        - susp.corners[0].design.nominal_push_len0)
        .abs()
        > 1e-12
        || (susp.corners[2].design.push_len0 - susp.corners[2].design.nominal_push_len0).abs()
            > 1e-12;
    let with_bump_stop = !has_rod_delta;

    let mut heave = 0.0;
    let mut pitch = 0.0;
    let mut roll = 0.0;
    let mut seeds: [Option<CornerSeed>; 4] = [None; 4];
    if let Some(ws) = warm_pose.as_deref() {
        if ws.valid {
            heave = ws.heave;
            pitch = ws.pitch;
            roll = if z_cg == 0.0 { 0.0 } else { ws.roll };
            seeds = ws.seeds;
        }
    }

    if z_cg == 0.0 {
        let eval_2d = |h: Scalar, p: Scalar, s_arr: &mut [Option<CornerSeed>; 4]| {
            let quat = Quat::from_axis_angle(Vec3::new(0.0, 0.0, 1.0), p);
            let body_pos = Vec3::new(0.0, h, 0.0);
            let cg_road = body_pos.add(cg_body.apply_quat(quat));
            let nb = body_normal(quat);
            let mut sol = CornerSolution::empty();
            let mut raw = [0.0; 2];
            let mut contact_x = [0.0; 2];
            let mut corner_y = [0.0; 2];
            let mut all_ok = true;
            for (slot, &ci) in [1_usize, 3_usize].iter().enumerate() {
                corner_y[slot] = h + wheels[ci].x * p;
                solve_corner_into(
                    &susp.corners[ci],
                    body_pos,
                    quat,
                    nb,
                    0.0,
                    s_arr[ci],
                    true,
                    0.0,
                    &mut sol,
                );
                all_ok &= sol.converged && sol.rocker.feasible;
                s_arr[ci] = Some(sol.seed);
                let s_th = sol
                    .d_theta_dy
                    .filter(|v| v.is_finite())
                    .unwrap_or(nominal_design.corners[ci].d_theta_dy);
                let mut f = -torsion_rate[ci] * (sol.rocker_angle - ref_angle[ci]) * s_th;
                if with_bump_stop {
                    let mr0_raw = nominal_design.corners[ci].motion_ratio;
                    let mr0 = if mr0_raw.is_finite() && mr0_raw.abs() > 1e-6 {
                        mr0_raw.abs()
                    } else {
                        0.5
                    };
                    let mr_inst = sol
                        .motion_ratio
                        .filter(|v| v.is_finite() && *v > 1e-6)
                        .unwrap_or(mr0);
                    let compression = if sol.coil_length.is_finite() {
                        scalar::js_max(0.0, (nominal_design.corners[ci].length0 - sol.coil_length) / mr0)
                    } else {
                        scalar::js_max(0.0, -corner_y[slot])
                    };
                    let remaining = bump_stop_gap[ci] - compression;
                    if remaining < 0.0 {
                        let pen = -remaining;
                        let bump_ratio = pen / (pen + BUMP_STOP_KNEE_M);
                        f += BUMP_STOP_STIFFNESS_N_PER_M * pen * bump_ratio * (mr_inst / mr0);
                    }
                }
                raw[slot] = f;
                contact_x[slot] = sol.contact_road.x;
            }
            let cf = scalar::js_max(0.0, raw[0]);
            let cr = scalar::js_max(0.0, raw[1]);
            let sum = 2.0 * (cf + cr);
            let mx = 2.0 * (cf * contact_x[0] + cr * contact_x[1]);
            let res_f = sum - total_weight;
            let res_mx = mx - cg_road.x * sum;
            (res_f, res_mx, raw, corner_y, all_ok)
        };

        let mut cur = eval_2d(heave, pitch, &mut seeds);
        let mut converged = false;
        for _ in 0..14 {
            if is_cancelled(cancel) {
                return None;
            }
            let res_max = scalar::js_max(cur.0.abs(), cur.1.abs());
            if !res_max.is_finite() {
                break;
            }
            if res_max < 1e-9 {
                converged = true;
                break;
            }
            let cur_merit = cur.0 * cur.0 + cur.1 * cur.1;
            let h_step = 1e-5;
            let a_step = 1e-6;
            let base_seeds = seeds;
            let mut probe_seeds = base_seeds;
            let ev_h = eval_2d(heave + h_step, pitch, &mut probe_seeds);
            probe_seeds = base_seeds;
            let ev_p = eval_2d(heave, pitch + a_step, &mut probe_seeds);
            let j00 = (ev_h.0 - cur.0) / h_step;
            let j10 = (ev_h.1 - cur.1) / h_step;
            let j01 = (ev_p.0 - cur.0) / a_step;
            let j11 = (ev_p.1 - cur.1) / a_step;
            let det = j00 * j11 - j01 * j10;
            if !det.is_finite() || det.abs() < 1e-18 {
                break;
            }
            let dh = (-cur.0 * j11 + cur.1 * j01) / det;
            let dp = (-j00 * cur.1 + j10 * cur.0) / det;
            if !dh.is_finite() || !dp.is_finite() {
                break;
            }
            let mut scale = 1.0;
            if dh.abs() > 0.04 {
                scale = scalar::js_min(scale, 0.04 / dh.abs());
            }
            if dp.abs() > 0.02 {
                scale = scalar::js_min(scale, 0.02 / dp.abs());
            }
            let step_h = dh * scale;
            let step_p = dp * scale;
            let mut accepted = false;
            for alpha in [1.0, 0.5, 0.25, 0.125, 0.0625] {
                let th = heave + alpha * step_h;
                let tp = pitch + alpha * step_p;
                let mut trial_seeds = base_seeds;
                let trial = eval_2d(th, tp, &mut trial_seeds);
                let trial_merit = trial.0 * trial.0 + trial.1 * trial.1;
                if trial_merit.is_finite() && trial_merit < cur_merit {
                    heave = th;
                    pitch = tp;
                    seeds = trial_seeds;
                    cur = trial;
                    accepted = true;
                    break;
                }
            }
            if !accepted {
                break;
            }
        }
        if !converged {
            let res_max = scalar::js_max(cur.0.abs(), cur.1.abs());
            if res_max.is_finite() && res_max < 1e-8 {
                converged = true;
            }
        }
        if converged && cur.4 {
            if let Some(ws) = warm_pose {
                ws.valid = true;
                ws.heave = heave;
                ws.pitch = pitch;
                ws.roll = 0.0;
                ws.seeds = seeds;
            }
            let corner_rh_f = DESIGN_RIDE_HEIGHT_F + cur.3[0] * 1000.0;
            let corner_rh_r = DESIGN_RIDE_HEIGHT_R + cur.3[1] * 1000.0;
            let min_ride_height_mm = if has_rod_delta {
                scalar::js_min(corner_rh_f, corner_rh_r)
            } else {
                scalar::js_min(
                    scalar::js_min(DESIGN_RIDE_HEIGHT_F, DESIGN_RIDE_HEIGHT_R),
                    scalar::js_min(corner_rh_f, corner_rh_r),
                )
            };
            let min_bump_gap_mm = if has_rod_delta {
                scalar::js_min(bump_stop_gap[1], bump_stop_gap[3]) * 1000.0
            } else {
                scalar::js_min(bump_stop_gap[1] + cur.3[0], bump_stop_gap[3] + cur.3[1]) * 1000.0
            };
            return Some(FlatStaticMetrics {
                force_error: cur.0.abs(),
                moment_x_error: cur.1.abs(),
                moment_z_error: 0.0,
                min_raw_load: scalar::js_min(cur.2[0], cur.2[1]),
                min_ride_height_mm,
                min_bump_gap_mm,
            });
        }
    } else {
        let eval_3d = |h: Scalar, p: Scalar, r: Scalar, s_arr: &mut [Option<CornerSeed>; 4]| {
            let quat = Quat::from_axis_angle(Vec3::new(0.0, 0.0, 1.0), p)
                .multiply(Quat::from_axis_angle(Vec3::new(1.0, 0.0, 0.0), r));
            let body_pos = Vec3::new(0.0, h, 0.0);
            let cg_road = body_pos.add(cg_body.apply_quat(quat));
            let nb = body_normal(quat);
            let mut sol = CornerSolution::empty();
            let mut rocker_angles = [0.0; 4];
            let mut s_theta = [0.0; 4];
            let mut contact_x = [0.0; 4];
            let mut contact_z = [0.0; 4];
            let mut corner_y = [0.0; 4];
            let mut spring = [0.0; 4];
            let mut bump = [0.0; 4];
            let mut all_ok = true;
            for i in 0..4 {
                corner_y[i] = h + wheels[i].x * p - wheels[i].z * r;
                solve_corner_into(
                    &susp.corners[i],
                    body_pos,
                    quat,
                    nb,
                    0.0,
                    s_arr[i],
                    true,
                    0.0,
                    &mut sol,
                );
                all_ok &= sol.converged && sol.rocker.feasible;
                s_arr[i] = Some(sol.seed);
                rocker_angles[i] = sol.rocker_angle;
                let s_th = sol
                    .d_theta_dy
                    .filter(|v| v.is_finite())
                    .unwrap_or(nominal_design.corners[i].d_theta_dy);
                s_theta[i] = s_th;
                contact_x[i] = sol.contact_road.x;
                contact_z[i] = sol.contact_road.z;
                spring[i] = -torsion_rate[i] * (sol.rocker_angle - ref_angle[i]) * s_th;
                if with_bump_stop {
                    let mr0_raw = nominal_design.corners[i].motion_ratio;
                    let mr0 = if mr0_raw.is_finite() && mr0_raw.abs() > 1e-6 {
                        mr0_raw.abs()
                    } else {
                        0.5
                    };
                    let mr_inst = sol
                        .motion_ratio
                        .filter(|v| v.is_finite() && *v > 1e-6)
                        .unwrap_or(mr0);
                    let compression = if sol.coil_length.is_finite() {
                        scalar::js_max(0.0, (nominal_design.corners[i].length0 - sol.coil_length) / mr0)
                    } else {
                        scalar::js_max(0.0, -corner_y[i])
                    };
                    let remaining = bump_stop_gap[i] - compression;
                    if remaining < 0.0 {
                        let pen = -remaining;
                        let bump_ratio = pen / (pen + BUMP_STOP_KNEE_M);
                        bump[i] = BUMP_STOP_STIFFNESS_N_PER_M * pen * bump_ratio * (mr_inst / mr0);
                    }
                }
            }
            let df = rocker_angles[0] - rocker_angles[1];
            let dr = rocker_angles[2] - rocker_angles[3];
            let arb = [
                -arb_f * df * s_theta[0],
                arb_f * df * s_theta[1],
                -arb_r * dr * s_theta[2],
                arb_r * dr * s_theta[3],
            ];
            let raw = [
                spring[0] + arb[0] + bump[0],
                spring[1] + arb[1] + bump[1],
                spring[2] + arb[2] + bump[2],
                spring[3] + arb[3] + bump[3],
            ];
            let clamped = [
                scalar::js_max(0.0, raw[0]),
                scalar::js_max(0.0, raw[1]),
                scalar::js_max(0.0, raw[2]),
                scalar::js_max(0.0, raw[3]),
            ];
            let sum = (clamped[0] + clamped[1]) + (clamped[2] + clamped[3]);
            let mx = (clamped[0] * contact_x[0] + clamped[1] * contact_x[1])
                + (clamped[2] * contact_x[2] + clamped[3] * contact_x[3]);
            let mz = (clamped[0] * contact_z[0] + clamped[1] * contact_z[1])
                + (clamped[2] * contact_z[2] + clamped[3] * contact_z[3]);
            let res_f = sum - total_weight;
            let res_mx = mx - cg_road.x * sum;
            let res_mz = mz - cg_road.z * sum;
            (res_f, res_mx, res_mz, raw, corner_y, all_ok)
        };

        let mut cur = eval_3d(heave, pitch, roll, &mut seeds);
        let mut converged = false;
        for _ in 0..14 {
            if is_cancelled(cancel) {
                return None;
            }
            let res_max = scalar::js_max(scalar::js_max(cur.0.abs(), cur.1.abs()), cur.2.abs());
            if !res_max.is_finite() {
                break;
            }
            if res_max < 1e-9 {
                converged = true;
                break;
            }
            let cur_merit = cur.0 * cur.0 + cur.1 * cur.1 + cur.2 * cur.2;
            let h_step = 1e-5;
            let a_step = 1e-6;
            let base_seeds = seeds;
            let mut probe_seeds = base_seeds;
            let ev_h = eval_3d(heave + h_step, pitch, roll, &mut probe_seeds);
            probe_seeds = base_seeds;
            let ev_p = eval_3d(heave, pitch + a_step, roll, &mut probe_seeds);
            probe_seeds = base_seeds;
            let ev_r = eval_3d(heave, pitch, roll + a_step, &mut probe_seeds);
            let j = Mat3::new([
                [
                    (ev_h.0 - cur.0) / h_step,
                    (ev_p.0 - cur.0) / a_step,
                    (ev_r.0 - cur.0) / a_step,
                ],
                [
                    (ev_h.1 - cur.1) / h_step,
                    (ev_p.1 - cur.1) / a_step,
                    (ev_r.1 - cur.1) / a_step,
                ],
                [
                    (ev_h.2 - cur.2) / h_step,
                    (ev_p.2 - cur.2) / a_step,
                    (ev_r.2 - cur.2) / a_step,
                ],
            ]);
            let Some(delta) = j.solve_gaussian([-cur.0, -cur.1, -cur.2]) else {
                break;
            };
            if !delta[0].is_finite() || !delta[1].is_finite() || !delta[2].is_finite() {
                break;
            }
            let mut scale = 1.0;
            if delta[0].abs() > 0.04 {
                scale = scalar::js_min(scale, 0.04 / delta[0].abs());
            }
            if delta[1].abs() > 0.02 {
                scale = scalar::js_min(scale, 0.02 / delta[1].abs());
            }
            if delta[2].abs() > 0.02 {
                scale = scalar::js_min(scale, 0.02 / delta[2].abs());
            }
            let step_h = delta[0] * scale;
            let step_p = delta[1] * scale;
            let step_r = delta[2] * scale;
            let mut accepted = false;
            for alpha in [1.0, 0.5, 0.25, 0.125, 0.0625] {
                let th = heave + alpha * step_h;
                let tp = pitch + alpha * step_p;
                let tr = roll + alpha * step_r;
                let mut trial_seeds = base_seeds;
                let trial = eval_3d(th, tp, tr, &mut trial_seeds);
                let trial_merit = trial.0 * trial.0 + trial.1 * trial.1 + trial.2 * trial.2;
                if trial_merit.is_finite() && trial_merit < cur_merit {
                    heave = th;
                    pitch = tp;
                    roll = tr;
                    seeds = trial_seeds;
                    cur = trial;
                    accepted = true;
                    break;
                }
            }
            if !accepted {
                break;
            }
        }
        if !converged {
            let res_max = scalar::js_max(scalar::js_max(cur.0.abs(), cur.1.abs()), cur.2.abs());
            if res_max.is_finite() && res_max < 1e-8 {
                converged = true;
            }
        }
        if converged && cur.5 {
            if let Some(ws) = warm_pose {
                ws.valid = true;
                ws.heave = heave;
                ws.pitch = pitch;
                ws.roll = roll;
                ws.seeds = seeds;
            }
            let min_raw_load = scalar::js_min(
                scalar::js_min(cur.3[0], cur.3[1]),
                scalar::js_min(cur.3[2], cur.3[3]),
            );
            let corner_rh_f = DESIGN_RIDE_HEIGHT_F + scalar::js_min(cur.4[0], cur.4[1]) * 1000.0;
            let corner_rh_r = DESIGN_RIDE_HEIGHT_R + scalar::js_min(cur.4[2], cur.4[3]) * 1000.0;
            let min_ride_height_mm = if has_rod_delta {
                let avg_rh_f = DESIGN_RIDE_HEIGHT_F + 0.5 * (cur.4[0] + cur.4[1]) * 1000.0;
                let avg_rh_r = DESIGN_RIDE_HEIGHT_R + 0.5 * (cur.4[2] + cur.4[3]) * 1000.0;
                scalar::js_min(
                    scalar::js_min(avg_rh_f, avg_rh_r),
                    scalar::js_min(corner_rh_f, corner_rh_r),
                )
            } else {
                scalar::js_min(
                    scalar::js_min(DESIGN_RIDE_HEIGHT_F, DESIGN_RIDE_HEIGHT_R),
                    scalar::js_min(corner_rh_f, corner_rh_r),
                )
            };
            let min_bump_gap_mm = if has_rod_delta {
                scalar::js_min(bump_stop_gap[0], bump_stop_gap[2]) * 1000.0
            } else {
                let mut mg = Scalar::INFINITY;
                for i in 0..4 {
                    mg = scalar::js_min(mg, (bump_stop_gap[i] + cur.4[i]) * 1000.0);
                }
                mg
            };
            return Some(FlatStaticMetrics {
                force_error: cur.0.abs(),
                moment_x_error: cur.1.abs(),
                moment_z_error: cur.2.abs(),
                min_raw_load,
                min_ride_height_mm,
                min_bump_gap_mm,
            });
        }
    }

    let sr = compute_static_with_options(input, Some((*susp, dims)), None);
    Some(flat_static_metrics_from_reference(&sr))
}

fn evaluate_corner_travel(
    corner: &CornerGeometry,
    wheel_radius: Scalar,
    nominal_corner_load_n: Scalar,
    surface_grip: Scalar,
    compound: crate::config::TireCompound,
    tire_width: Scalar,
) -> CornerTravelMargins {
    match evaluate_corner_travel_with_samples(
        corner,
        wheel_radius,
        nominal_corner_load_n,
        surface_grip,
        compound,
        tire_width,
        None,
    ) {
        Some((tm, _)) => tm,
        None => CornerTravelMargins {
            reach_m: 1.0,
            deadpoint_m: 1.0,
            jac_m: 1.0,
            ratio_m: 1.0,
            sprag_m: 1.0,
            worst_sprag: AxleSpragEnvelope::empty(),
        },
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
#[must_use]
pub(crate) fn evaluate_base_geometry_cache(
    input: &PhysicsInputV1,
    susp: &SuspensionGeometry,
) -> BaseGeometryCache {
    let v = &input.vehicle;
    let s = &input.setup;
    let b = &input.boundary;
    let mut violations = Vec::new();
    let mut max_margin = Scalar::NEG_INFINITY;
    let mut max_norm_margin = Scalar::NEG_INFINITY;

    let front_ok = evaluate_axle_geometry_constraints(
        &v.front_suspension,
        "vehicle.frontSuspension",
        v.wheel_radius,
        s.tie_rod_delta_mm_f,
        s.camber_shim_deg_f,
        s.rod_length_delta_mm_f,
        true,
        true,
        &mut violations,
        &mut max_margin,
        &mut max_norm_margin,
    );
    let rear_ok = evaluate_axle_geometry_constraints(
        &v.rear_suspension,
        "vehicle.rearSuspension",
        v.wheel_radius,
        s.tie_rod_delta_mm_r,
        s.camber_shim_deg_r,
        s.rod_length_delta_mm_r,
        true,
        true,
        &mut violations,
        &mut max_margin,
        &mut max_norm_margin,
    );
    let dims_ok = match suspension_build_from_spec(v, s) {
        Some((_, derived)) => {
            derived.wheelbase.is_finite()
                && derived.wheelbase >= 0.5
                && derived.track_front.is_finite()
                && derived.track_front >= 0.3
                && derived.track_rear.is_finite()
                && derived.track_rear >= 0.3
        }
        None => false,
    };

    let total_weight_nom = scalar::js_max(1.0, input.total_mass()) * GRAVITY;
    let f_share_nom = scalar::clamp(s.front_weight_pct / 100.0, 0.05, 0.95);
    let n_front_nom = 0.5 * total_weight_nom * f_share_nom;
    let n_rear_nom = 0.5 * total_weight_nom * (1.0 - f_share_nom);

    let tm_front = evaluate_corner_travel(
        &susp.corners[1],
        v.wheel_radius,
        n_front_nom,
        b.surface_grip,
        s.tire_compound,
        v.tire_width_f,
    );
    let tm_rear = evaluate_corner_travel(
        &susp.corners[3],
        v.wheel_radius,
        n_rear_nom,
        b.surface_grip,
        s.tire_compound,
        v.tire_width_r,
    );

    let travel_ok = |tm: &CornerTravelMargins| -> bool {
        tm.reach_m.is_finite()
            && tm.reach_m <= 0.0
            && tm.deadpoint_m.is_finite()
            && tm.deadpoint_m <= 0.0
            && tm.jac_m.is_finite()
            && tm.jac_m <= 0.0
            && tm.ratio_m.is_finite()
            && tm.ratio_m <= 0.0
    };

    BaseGeometryCache {
        geometry_travel_ok: front_ok
            && rear_ok
            && violations.is_empty()
            && dims_ok
            && travel_ok(&tm_front)
            && travel_ok(&tm_rear),
        front_sprag: tm_front.worst_sprag,
        rear_sprag: tm_rear.worst_sprag,
    }
}

fn analytic_corner_lat_g_upper_bound(input: &PhysicsInputV1, wheelbase: Scalar) -> Scalar {
    let mass = scalar::js_max(1e-6, input.total_mass());
    let v0 = scalar::js_max(0.0, input.boundary.speed_kph) / 3.6;
    let aero_cfg = aero::config_from_input(input, wheelbase);
    let q = 0.5 * aero_cfg.rho * v0 * v0;
    let downforce = q * aero_cfg.cl_a;
    let f_share = scalar::clamp(input.setup.front_weight_pct / 100.0, 0.05, 0.95);
    let a_share = scalar::clamp(
        aero_cfg.aero_balance_pct,
        AERO_BALANCE_PCT_CLAMP.0,
        AERO_BALANCE_PCT_CLAMP.1,
    ) / 100.0;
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
fn evaluate_axle_geometry_constraints_inner(
    axle: &AxleMechanismSpecV1,
    prefix: &str,
    wheel_radius: Scalar,
    tie_delta_mm: Scalar,
    camber_shim_deg: Scalar,
    rod_delta_mm: Scalar,
    check_outer: bool,
    check_rod: bool,
    cached_pose: Option<&DerivedAxleAssemblyPose>,
    collect_violations: bool,
    violations: &mut Vec<ConstraintViolationV1>,
    has_violation: &mut bool,
    max_margin: &mut Scalar,
    max_norm_margin: &mut Scalar,
) -> bool {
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
    let mut derived_pose: Option<Option<DerivedAxleAssemblyPose>> = cached_pose.copied().map(Some);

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
        let m = if lower_m.is_finite() { lower_m } else { 1.0 };
        let nm = m / unit_scale("m");
        *max_margin = scalar::js_max(*max_margin, m);
        *max_norm_margin = scalar::js_max(*max_norm_margin, nm);
        if m > 0.0 {
            *has_violation = true;
            if collect_violations {
                violations.push(ConstraintViolationV1 {
                    id: format!("{prefix}.lower_wishbone_closure"),
                    margin: m,
                    unit: "m".to_string(),
                    message: format!("{prefix} 下叉臂球面无法相交 (余量 {:.4} m)", lower_m),
                    involved_paths: vec![
                        format!("{prefix}.lowerFrontInner"),
                        format!("{prefix}.lowerRearInner"),
                        format!("{prefix}.lowerFrontLen"),
                        format!("{prefix}.lowerRearLen"),
                    ],
                });
            }
        }

        let upper_m = wishbone_circle_margin(
            axle.upper_front_inner,
            axle.upper_rear_inner,
            axle.upper_front_len,
            axle.upper_rear_len,
        );
        if upper_m > 0.0 {
            outer_ok = false;
        }
        let m = if upper_m.is_finite() { upper_m } else { 1.0 };
        let nm = m / unit_scale("m");
        *max_margin = scalar::js_max(*max_margin, m);
        *max_norm_margin = scalar::js_max(*max_norm_margin, nm);
        if m > 0.0 {
            *has_violation = true;
            if collect_violations {
                violations.push(ConstraintViolationV1 {
                    id: format!("{prefix}.upper_wishbone_closure"),
                    margin: m,
                    unit: "m".to_string(),
                    message: format!("{prefix} 上叉臂球面无法相交 (余量 {:.4} m)", upper_m),
                    involved_paths: vec![
                        format!("{prefix}.upperFrontInner"),
                        format!("{prefix}.upperRearInner"),
                        format!("{prefix}.upperFrontLen"),
                        format!("{prefix}.upperRearLen"),
                    ],
                });
            }
        }

        let tie_eff = axle.tie_rod_len + tie_delta_mm * 0.001;
        let tie_m = 0.05 - tie_eff;
        if tie_m > 0.0 {
            outer_ok = false;
        }
        let m = if tie_m.is_finite() { tie_m } else { 1.0 };
        let nm = m / unit_scale("m");
        *max_margin = scalar::js_max(*max_margin, m);
        *max_norm_margin = scalar::js_max(*max_norm_margin, nm);
        if m > 0.0 {
            *has_violation = true;
            if collect_violations {
                violations.push(ConstraintViolationV1 {
                    id: format!("{prefix}.tie_rod_positive"),
                    margin: m,
                    unit: "m".to_string(),
                    message: format!("{prefix} 转向拉杆有效长度过短 ({:.4} m)", tie_eff),
                    involved_paths: vec![
                        format!("{prefix}.tieRodLen"),
                        tie_delta_path.to_string(),
                    ],
                });
            }
        }

        if outer_ok {
            let pose = match derived_pose {
                Some(p) => p,
                None => {
                    let p = derive_axle_assembly_pose(axle, wheel_radius, tie_delta_mm, camber_shim_deg);
                    derived_pose = Some(p);
                    p
                }
            };
            let asm_m: Scalar = if pose.is_some() { -0.01 } else { 0.15 };
            if pose.is_none() {
                outer_ok = false;
            }
            let m = if asm_m.is_finite() { asm_m } else { 1.0 };
            let nm = m / unit_scale("m");
            *max_margin = scalar::js_max(*max_margin, m);
            *max_norm_margin = scalar::js_max(*max_norm_margin, nm);
            if m > 0.0 {
                *has_violation = true;
                if collect_violations {
                    violations.push(ConstraintViolationV1 {
                        id: format!("{prefix}.outer_assembly"),
                        margin: m,
                        unit: "m".to_string(),
                        message: format!("{prefix} 外侧五杆导向机构无法在当前轮径下装配闭合"),
                        involved_paths: vec![
                            format!("{prefix}.lowerFrontLen"),
                            format!("{prefix}.lowerRearLen"),
                            format!("{prefix}.upperFrontLen"),
                            format!("{prefix}.upperRearLen"),
                            format!("{prefix}.tieRodInner"),
                            format!("{prefix}.tieRodLen"),
                            tie_delta_path.to_string(),
                            "vehicle.wheelRadius".to_string(),
                        ],
                    });
                }
            }
        }
    }

    if check_rod {
        let rod_eff = axle.rod_length + rod_delta_mm * 0.001;
        let rod_pos_m = 0.05 - rod_eff;
        let m = if rod_pos_m.is_finite() { rod_pos_m } else { 1.0 };
        let nm = m / unit_scale("m");
        *max_margin = scalar::js_max(*max_margin, m);
        *max_norm_margin = scalar::js_max(*max_norm_margin, nm);
        if m > 0.0 {
            *has_violation = true;
            if collect_violations {
                violations.push(ConstraintViolationV1 {
                    id: format!("{prefix}.rod_length_positive"),
                    margin: m,
                    unit: "m".to_string(),
                    message: format!("{prefix} 推/拉杆有效长度过短 ({:.4} m)", rod_eff),
                    involved_paths: vec![
                        format!("{prefix}.rodLength"),
                        rod_delta_path.to_string(),
                    ],
                });
            }
        }
        if rod_pos_m <= 0.0 && outer_ok {
            let pose = match derived_pose {
                Some(p) => p,
                None => derive_axle_assembly_pose(axle, wheel_radius, tie_delta_mm, camber_shim_deg),
            };
            if let Some(pose) = pose {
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
                let m = if reach_m.is_finite() { reach_m } else { 1.0 };
                let nm = m / unit_scale("m");
                *max_margin = scalar::js_max(*max_margin, m);
                *max_norm_margin = scalar::js_max(*max_norm_margin, nm);
                if m > 0.0 {
                    *has_violation = true;
                    if collect_violations {
                        violations.push(ConstraintViolationV1 {
                            id: format!("{prefix}.rod_reachability"),
                            margin: m,
                            unit: "m".to_string(),
                            message: format!(
                                "{prefix} 推/拉杆无法触及车内弹减黑盒耳片 (偏差 {:.4} m)",
                                reach_m
                            ),
                            involved_paths: vec![
                                format!("{prefix}.rodLength"),
                                rod_delta_path.to_string(),
                                format!("{prefix}.cartridge.boxX"),
                                format!("{prefix}.cartridge.boxY"),
                                format!("{prefix}.cartridge.boxZ"),
                            ],
                        });
                    }
                }
                if reach_m <= 0.0 {
                    let dp_m = 0.02 - sin_psi;
                    let m = if dp_m.is_finite() { dp_m } else { 1.0 };
                    let nm = m / unit_scale("rad");
                    *max_margin = scalar::js_max(*max_margin, m);
                    *max_norm_margin = scalar::js_max(*max_norm_margin, nm);
                    if m > 0.0 {
                        *has_violation = true;
                        if collect_violations {
                            violations.push(ConstraintViolationV1 {
                                id: format!("{prefix}.rocker_deadpoint"),
                                margin: m,
                                unit: "rad".to_string(),
                                message: format!(
                                    "{prefix} 摇臂推/拉杆传动角逼近死点 (sinψ={:.3})",
                                    sin_psi
                                ),
                                involved_paths: vec![
                                    format!("{prefix}.rodLength"),
                                    rod_delta_path.to_string(),
                                    format!("{prefix}.cartridge.boxX"),
                                    format!("{prefix}.cartridge.boxY"),
                                    format!("{prefix}.cartridge.boxZ"),
                                ],
                            });
                        }
                    }
                }
            }
        }
    }

    outer_ok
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
    max_norm_margin: &mut Scalar,
) -> bool {
    let mut ignored = false;
    evaluate_axle_geometry_constraints_inner(
        axle,
        prefix,
        wheel_radius,
        tie_delta_mm,
        camber_shim_deg,
        rod_delta_mm,
        check_outer,
        check_rod,
        None,
        true,
        violations,
        &mut ignored,
        max_margin,
        max_norm_margin,
    )
}

#[allow(clippy::too_many_arguments)]
fn evaluate_plant_scalar_checks(
    input: &PhysicsInputV1,
    mask: u64,
    collect_violations: bool,
    violations: &mut Vec<ConstraintViolationV1>,
    has_violation: &mut bool,
    max_margin: &mut Scalar,
    max_norm_margin: &mut Scalar,
) {
    let v = &input.vehicle;
    let s = &input.setup;

    if (mask & MASK_MASS_DRY) != 0 {
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "vehicle.dry_mass_positive",
            1.0 - v.dry_mass,
            "kg",
            || format!("干重必须大于 1 kg (当前 {:.2} kg)", v.dry_mass),
            &["vehicle.dryMass"],
        );
    }
    if (mask & MASK_FUEL) != 0 {
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "setup.fuel_nonnegative",
            -s.fuel_mass,
            "kg",
            || format!("油量不能为负 (当前 {:.2} kg)", s.fuel_mass),
            &["setup.fuelMass"],
        );
    }
    if (mask & (MASK_MASS_DRY | MASK_FUEL)) != 0 {
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "vehicle.total_mass_positive",
            1.0 - input.total_mass(),
            "kg",
            || format!("整车质量必须为正 (当前 {:.2} kg)", input.total_mass()),
            &["vehicle.dryMass", "setup.fuelMass"],
        );
    }

    if (mask & MASK_INERTIA) != 0 {
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "vehicle.inertia_positive",
            0.05 - v.inertia_scale,
            "x",
            || format!("转动惯量缩放必须为正 (当前 {:.3})", v.inertia_scale),
            &["vehicle.inertiaScale"],
        );
    }

    if (mask & MASK_WHEEL_R) != 0 {
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "vehicle.wheel_radius_positive",
            0.05 - v.wheel_radius,
            "m",
            || format!("车轮半径必须大于 0.05 m (当前 {:.3} m)", v.wheel_radius),
            &["vehicle.wheelRadius"],
        );
    }

    if (mask & MASK_TIRE_W_F) != 0 {
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "vehicle.tire_width_f_positive",
            0.05 - v.tire_width_f,
            "m",
            || "前胎宽必须大于 0.05 m".to_string(),
            &["vehicle.tireWidthF"],
        );
    }
    if (mask & MASK_TIRE_W_R) != 0 {
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "vehicle.tire_width_r_positive",
            0.05 - v.tire_width_r,
            "m",
            || "后胎宽必须大于 0.05 m".to_string(),
            &["vehicle.tireWidthR"],
        );
    }

    if (mask & MASK_DRIVE_TORQUE) != 0 {
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "vehicle.drive_torque_nonnegative",
            -v.max_drive_torque,
            "N·m",
            || "驱动峰值扭矩不能为负".to_string(),
            &["vehicle.maxDriveTorque"],
        );
    }
    if (mask & MASK_BRAKE_TORQUE) != 0 {
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "vehicle.brake_torque_nonnegative",
            -v.max_brake_torque,
            "N·m",
            || "制动峰值扭矩不能为负".to_string(),
            &["vehicle.maxBrakeTorque"],
        );
    }

    if (mask & MASK_AERO_REF_CL) != 0 {
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "vehicle.aero_ref_cl_nonnegative",
            -v.aero_ref_cl_a,
            "m²",
            || "基准气动下压力面积不能为负".to_string(),
            &["vehicle.aeroRefClA"],
        );
    }
    if (mask & MASK_AERO_REF_CD) != 0 {
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "vehicle.aero_ref_cd_nonnegative",
            -v.aero_ref_cd_a,
            "m²",
            || "基准气动阻力面积不能为负".to_string(),
            &["vehicle.aeroRefCdA"],
        );
    }

    if (mask & MASK_WEIGHT_PCT) != 0 {
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "setup.weight_balance_bounds",
            scalar::js_max(5.0 - s.front_weight_pct, s.front_weight_pct - 95.0),
            "%",
            || format!("前轴静态配重需位于 [5%, 95%] (当前 {:.1}%)", s.front_weight_pct),
            &["setup.frontWeightPct"],
        );
    }

    if (mask & MASK_CG_H) != 0 {
        let h_eff = input.effective_cg_height();
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "setup.cg_height_positive",
            0.02 - h_eff,
            "m",
            || format!("有效质心高度必须大于 0.02 m (当前 {:.3} m)", h_eff),
            &[
                "setup.cgHeight",
                "vehicle.frontSuspension.cartridge.boxY",
                "vehicle.rearSuspension.cartridge.boxY",
            ],
        );
    }

    if (mask & MASK_STIFF_F) != 0 {
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "setup.torsion_rate_f_positive",
            1.0 - s.torsion_rate_f,
            "N·m/rad",
            || "前扭杆刚度必须为正".to_string(),
            &["setup.torsionRateF"],
        );
    }
    if (mask & MASK_STIFF_R) != 0 {
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "setup.torsion_rate_r_positive",
            1.0 - s.torsion_rate_r,
            "N·m/rad",
            || "后扭杆刚度必须为正".to_string(),
            &["setup.torsionRateR"],
        );
    }

    if (mask & MASK_DAMP_F) != 0 {
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "setup.damper_rate_f_nonnegative",
            -s.damper_rate_f,
            "N·s/m",
            || "前减振器阻尼不能为负".to_string(),
            &["setup.damperRateF"],
        );
    }
    if (mask & MASK_DAMP_R) != 0 {
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "setup.damper_rate_r_nonnegative",
            -s.damper_rate_r,
            "N·s/m",
            || "后减振器阻尼不能为负".to_string(),
            &["setup.damperRateR"],
        );
    }

    if (mask & MASK_ARB_F) != 0 {
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "setup.arb_rate_f_nonnegative",
            -s.arb_rate_f,
            "N·m/rad",
            || "前防倾杆刚度不能为负".to_string(),
            &["setup.arbRateF"],
        );
    }
    if (mask & MASK_ARB_R) != 0 {
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "setup.arb_rate_r_nonnegative",
            -s.arb_rate_r,
            "N·m/rad",
            || "后防倾杆刚度不能为负".to_string(),
            &["setup.arbRateR"],
        );
    }

    if (mask & MASK_BUMP_GAP_F) != 0 {
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "setup.bump_stop_gap_f_nonnegative",
            -s.bump_stop_gap_f,
            "mm",
            || "前缓冲块余隙不能为负".to_string(),
            &["setup.bumpStopGapF"],
        );
    }
    if (mask & MASK_BUMP_GAP_R) != 0 {
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "setup.bump_stop_gap_r_nonnegative",
            -s.bump_stop_gap_r,
            "mm",
            || "后缓冲块余隙不能为负".to_string(),
            &["setup.bumpStopGapR"],
        );
    }

    if (mask & MASK_BRAKE_BIAS) != 0 {
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "setup.brake_bias_bounds",
            scalar::js_max(-s.brake_bias, s.brake_bias - 100.0),
            "%",
            || "制动分配须位于 [0%, 100%]".to_string(),
            &["setup.brakeBias"],
        );
    }

    if (mask & MASK_AERO_LEVEL) != 0 {
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "setup.aero_level_bounds",
            scalar::js_max(-s.aero_level, s.aero_level - 100.0),
            "%",
            || "气动挡位须位于 [0%, 100%]".to_string(),
            &["setup.aeroLevel"],
        );
    }
    if (mask & MASK_AERO_BALANCE) != 0 {
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "setup.aero_balance_bounds",
            scalar::js_max(
                AERO_BALANCE_PCT_CLAMP.0 - s.aero_balance,
                s.aero_balance - AERO_BALANCE_PCT_CLAMP.1,
            ),
            "%",
            || "气动平衡须位于 [5%, 95%]".to_string(),
            &["setup.aeroBalance"],
        );
    }

    if (mask & MASK_CG_LAT) != 0 && !s.cg_lateral.is_finite() {
        record_constraint(
            violations,
            has_violation,
            max_margin,
            max_norm_margin,
            collect_violations,
            "setup.cg_lateral_within_track",
            1.0,
            "m",
            || "质心横向偏置必须为有限数值".to_string(),
            &["setup.cgLateral"],
        );
    }
}

struct PointEval {
    margin: Scalar,
    norm_margin: Scalar,
    violations: Vec<ConstraintViolationV1>,
    static_ref: Option<StaticReference>,
    trim_result: Option<TrimResult>,
    next_warm: Option<TrimWarmStart>,
}

fn evaluate_point_masked(
    input: &PhysicsInputV1,
    mask: u64,
    warm: Option<&TrimWarmStart>,
    exact_trim: bool,
) -> PointEval {
    let mut violations = Vec::new();
    let mut has_violation = false;
    let mut max_margin = Scalar::NEG_INFINITY;
    let mut max_norm_margin = Scalar::NEG_INFINITY;

    let v = &input.vehicle;
    let s = &input.setup;
    let b = &input.boundary;

    evaluate_plant_scalar_checks(
        input,
        mask,
        true,
        &mut violations,
        &mut has_violation,
        &mut max_margin,
        &mut max_norm_margin,
    );
    let _ = has_violation;

    if (mask & MASK_SPEED) != 0 {
        push_if_violated(
            &mut violations,
            &mut max_margin,
            &mut max_norm_margin,
            "boundary.speed_nonnegative",
            -b.speed_kph,
            "km/h",
            "初速不能为负".to_string(),
            &["boundary.speedKph"],
        );
    }
    if (mask & MASK_LAT_G) != 0 && !b.target_lat_g.is_finite() {
        push_if_violated(
            &mut violations,
            &mut max_margin,
            &mut max_norm_margin,
            "boundary.target_lat_g_finite",
            1.0,
            "G",
            "目标侧向加速度必须为有限数值".to_string(),
            &["boundary.targetLatG"],
        );
    }
    if (mask & (MASK_SPEED | MASK_LAT_G)) != 0
        && b.speed_kph.is_finite()
        && b.speed_kph <= EFFECTIVE_ZERO_SPEED_KPH
        && b.target_lat_g.is_finite()
        && b.target_lat_g.abs() > STRAIGHT_LINE_LAT_G_EPS
    {
        push_if_violated(
            &mut violations,
            &mut max_margin,
            &mut max_norm_margin,
            "boundary.static_zero_lat_g",
            b.target_lat_g.abs() - STRAIGHT_LINE_LAT_G_EPS,
            "G",
            format!(
                "零速工况无法建立 {:.2} G 稳态侧向加速度",
                b.target_lat_g.abs()
            ),
            &["boundary.speedKph", "boundary.targetLatG"],
        );
    }

    if (mask & MASK_GRIP) != 0 {
        push_if_violated(
            &mut violations,
            &mut max_margin,
            &mut max_norm_margin,
            "boundary.surface_grip_positive",
            MIN_SURFACE_GRIP - b.surface_grip,
            "mu",
            format!(
                "路面附着系数必须 >= {:.2} (当前 {:.2})",
                MIN_SURFACE_GRIP, b.surface_grip
            ),
            &["boundary.surfaceGrip"],
        );
    }

    if (mask & MASK_SLOPE) != 0 {
        push_if_violated(
            &mut violations,
            &mut max_margin,
            &mut max_norm_margin,
            "boundary.slope_bounds",
            b.slope_deg.abs() - 45.0,
            "deg",
            "路面纵坡绝对值不能超过 45°".to_string(),
            &["boundary.slopeDeg"],
        );
    }
    if (mask & MASK_BANK) != 0 {
        push_if_violated(
            &mut violations,
            &mut max_margin,
            &mut max_norm_margin,
            "boundary.bank_bounds",
            b.bank_deg.abs() - 45.0,
            "deg",
            "路面横坡绝对值不能超过 45°".to_string(),
            &["boundary.bankDeg"],
        );
    }

    let check_front_outer = (mask & MASK_FRONT_GEOM) != 0;
    let check_front_rod = (mask & MASK_FRONT_ROD) != 0;
    let check_rear_outer = (mask & MASK_REAR_GEOM) != 0;
    let check_rear_rod = (mask & MASK_REAR_ROD) != 0;
    let check_front_sprag = (mask & MASK_FRONT_SPRAG) != 0;
    let check_rear_sprag = (mask & MASK_REAR_SPRAG) != 0;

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
            &mut max_norm_margin,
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
            &mut max_norm_margin,
        );
        geom_ok &= ok;
    }

    let mut built_susp: Option<(SuspensionGeometry, DerivedVehicleDimensions)> = None;
    let need_full_travel = check_front_outer
        || check_front_rod
        || check_rear_outer
        || check_rear_rod
        || check_front_sprag
        || check_rear_sprag;
    let need_static = (mask & MASK_STATIC_EQ) != 0;
    let requires_vehicle_model = (mask & (MASK_STATIC_EQ | MASK_TRIM)) != 0;
    let need_trim = (mask & MASK_TRIM) != 0
        && (!b.speed_kph.is_finite() || b.speed_kph > EFFECTIVE_ZERO_SPEED_KPH);

    if (need_full_travel || requires_vehicle_model) && geom_ok && v.wheel_radius > 0.05 {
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
                    &mut max_norm_margin,
                    "susp.chassis_dimensions",
                    dim_m,
                    "m",
                    "编译轴距或轮距过小，不构成有效底盘尺寸".to_string(),
                    &[
                        "vehicle.frontSuspension.lowerFrontLen",
                        "vehicle.rearSuspension.lowerFrontLen",
                    ],
                );
                if s.cg_lateral.is_finite() {
                    let half_track = 0.5 * scalar::js_min(derived.track_front, derived.track_rear);
                    push_if_violated(
                        &mut violations,
                        &mut max_margin,
                        &mut max_norm_margin,
                        "setup.cg_lateral_within_track",
                        s.cg_lateral.abs() - 0.48 * half_track,
                        "m",
                        format!("质心横向偏置 ({:.3} m) 超出半轮距安全范围", s.cg_lateral),
                        &["setup.cgLateral"],
                    );
                }
            }

            let total_weight_nom = scalar::js_max(1.0, input.total_mass()) * GRAVITY;
            let f_share_nom = scalar::clamp(s.front_weight_pct / 100.0, 0.05, 0.95);
            let n_front_nom = 0.5 * total_weight_nom * f_share_nom;
            let n_rear_nom = 0.5 * total_weight_nom * (1.0 - f_share_nom);

            if check_front_outer || check_front_rod || check_front_sprag {
                let tm = evaluate_corner_travel(
                    &susp.corners[1],
                    v.wheel_radius,
                    n_front_nom,
                    b.surface_grip,
                    s.tire_compound,
                    v.tire_width_f,
                );
                if check_front_outer || check_front_rod {
                    push_if_violated(
                        &mut violations,
                        &mut max_margin,
                        &mut max_norm_margin,
                        "vehicle.frontSuspension.travel_rod_reachability",
                        tm.reach_m,
                        "m",
                        format!("前悬行程内推/拉杆超出黑盒摇臂可达域 (余量 {:.4} m)", tm.reach_m),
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
                        &mut max_norm_margin,
                        "vehicle.frontSuspension.travel_deadpoint",
                        tm.deadpoint_m,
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
                        &mut max_norm_margin,
                        "vehicle.frontSuspension.travel_jacobian",
                        tm.jac_m,
                        "det",
                        "前悬行程内五杆运动学 3x3 雅可比奇异或跨支翻转".to_string(),
                        &[
                            "vehicle.frontSuspension.lowerFrontLen",
                            "vehicle.frontSuspension.upperFrontLen",
                            "setup.tieRodDeltaMmF",
                        ],
                    );
                    push_if_violated(
                        &mut violations,
                        &mut max_margin,
                        &mut max_norm_margin,
                        "vehicle.frontSuspension.travel_motion_ratio",
                        tm.ratio_m,
                        "ratio",
                        "前悬行程内传动比超出有效正值区间".to_string(),
                        &[
                            "vehicle.frontSuspension.rodLength",
                            "setup.rodLengthDeltaMmF",
                            "vehicle.frontSuspension.cartridge.boxX",
                            "vehicle.frontSuspension.cartridge.boxY",
                        ],
                    );
                }
                if check_front_sprag {
                    push_if_violated(
                        &mut violations,
                        &mut max_margin,
                        &mut max_norm_margin,
                        "vehicle.frontSuspension.friction_spragging",
                        tm.sprag_m,
                        "ratio",
                        format!(
                            "前悬叉臂倾角与附着系数逼近摩擦自锁极限 (裕度违背 {:.3})",
                            tm.sprag_m
                        ),
                        &[
                            "setup.tireCompound",
                            "boundary.surfaceGrip",
                            "setup.rodLengthDeltaMmF",
                            "vehicle.frontSuspension.lowerFrontInner",
                            "vehicle.frontSuspension.lowerRearInner",
                            "vehicle.frontSuspension.upperFrontInner",
                            "vehicle.frontSuspension.upperRearInner",
                        ],
                    );
                }
            }
            if check_rear_outer || check_rear_rod || check_rear_sprag {
                let tm = evaluate_corner_travel(
                    &susp.corners[3],
                    v.wheel_radius,
                    n_rear_nom,
                    b.surface_grip,
                    s.tire_compound,
                    v.tire_width_r,
                );
                if check_rear_outer || check_rear_rod {
                    push_if_violated(
                        &mut violations,
                        &mut max_margin,
                        &mut max_norm_margin,
                        "vehicle.rearSuspension.travel_rod_reachability",
                        tm.reach_m,
                        "m",
                        format!("后悬行程内推/拉杆超出黑盒摇臂可达域 (余量 {:.4} m)", tm.reach_m),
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
                        &mut max_norm_margin,
                        "vehicle.rearSuspension.travel_deadpoint",
                        tm.deadpoint_m,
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
                        &mut max_norm_margin,
                        "vehicle.rearSuspension.travel_jacobian",
                        tm.jac_m,
                        "det",
                        "后悬行程内五杆运动学 3x3 雅可比奇异或跨支翻转".to_string(),
                        &[
                            "vehicle.rearSuspension.lowerFrontLen",
                            "vehicle.rearSuspension.upperFrontLen",
                            "setup.tieRodDeltaMmR",
                        ],
                    );
                    push_if_violated(
                        &mut violations,
                        &mut max_margin,
                        &mut max_norm_margin,
                        "vehicle.rearSuspension.travel_motion_ratio",
                        tm.ratio_m,
                        "ratio",
                        "后悬行程内传动比超出有效正值区间".to_string(),
                        &[
                            "vehicle.rearSuspension.rodLength",
                            "setup.rodLengthDeltaMmR",
                            "vehicle.rearSuspension.cartridge.boxX",
                            "vehicle.rearSuspension.cartridge.boxY",
                        ],
                    );
                }
                if check_rear_sprag {
                    push_if_violated(
                        &mut violations,
                        &mut max_margin,
                        &mut max_norm_margin,
                        "vehicle.rearSuspension.friction_spragging",
                        tm.sprag_m,
                        "ratio",
                        format!(
                            "后悬叉臂倾角与附着系数逼近摩擦自锁极限 (裕度违背 {:.3})",
                            tm.sprag_m
                        ),
                        &[
                            "setup.tireCompound",
                            "boundary.surfaceGrip",
                            "setup.rodLengthDeltaMmR",
                            "vehicle.rearSuspension.lowerFrontInner",
                            "vehicle.rearSuspension.lowerRearInner",
                            "vehicle.rearSuspension.upperFrontInner",
                            "vehicle.rearSuspension.upperRearInner",
                        ],
                    );
                }
            }
        } else {
            let fp = derive_axle_assembly_pose(
                &v.front_suspension,
                v.wheel_radius,
                s.tie_rod_delta_mm_f,
                s.camber_shim_deg_f,
            );
            let rp = derive_axle_assembly_pose(
                &v.rear_suspension,
                v.wheel_radius,
                s.tie_rod_delta_mm_r,
                s.camber_shim_deg_r,
            );
            if let (Some(front_pose), Some(rear_pose)) = (fp, rp) {
                let wb = front_pose.hub_center.x - rear_pose.hub_center.x;
                let tf = front_pose.hub_center.z * 2.0;
                let tr = rear_pose.hub_center.z * 2.0;
                if !wb.is_finite()
                    || !tf.is_finite()
                    || !tr.is_finite()
                    || wb <= 0.0
                    || tf <= 0.0
                    || tr <= 0.0
                {
                    let dim_m = if wb.is_finite() && tf.is_finite() && tr.is_finite() {
                        scalar::js_max(0.5 - wb, scalar::js_max(0.3 - tf, 0.3 - tr))
                    } else {
                        1.0
                    };
                    push_if_violated(
                        &mut violations,
                        &mut max_margin,
                        &mut max_norm_margin,
                        "susp.chassis_dimensions",
                        scalar::js_max(0.1, dim_m),
                        "m",
                        "编译轴距或轮距非正，不构成有效底盘尺寸".to_string(),
                        &[
                            "vehicle.frontSuspension.lowerFrontInner",
                            "vehicle.rearSuspension.lowerFrontInner",
                            "vehicle.frontSuspension.lowerFrontLen",
                            "vehicle.rearSuspension.lowerFrontLen",
                        ],
                    );
                } else if violations.is_empty() {
                    push_if_violated(
                        &mut violations,
                        &mut max_margin,
                        &mut max_norm_margin,
                        "susp.assembly_closure",
                        0.15,
                        "m",
                        "悬架与推/拉杆摇臂机构无法在当前配置下装配闭合".to_string(),
                        &[
                            "vehicle.frontSuspension.rodLength",
                            "vehicle.rearSuspension.rodLength",
                            "setup.rodLengthDeltaMmF",
                            "setup.rodLengthDeltaMmR",
                        ],
                    );
                }
            } else if violations.is_empty() {
                push_if_violated(
                    &mut violations,
                    &mut max_margin,
                    &mut max_norm_margin,
                    "susp.assembly_closure",
                    0.15,
                    "m",
                    "前后悬架导向机构无法装配闭合".to_string(),
                    &[
                        "vehicle.frontSuspension.lowerFrontLen",
                        "vehicle.rearSuspension.lowerFrontLen",
                        "vehicle.wheelRadius",
                    ],
                );
            }
        }
    }

    let mut static_ref: Option<StaticReference> = None;
    let mut trim_result: Option<TrimResult> = None;
    let mut next_warm: Option<TrimWarmStart> = None;

    let boundary_scalars_finite = b.speed_kph.is_finite()
        && b.target_lat_g.is_finite()
        && b.slope_deg.is_finite()
        && b.bank_deg.is_finite()
        && b.surface_grip.is_finite();
    let static_boundary_ok =
        b.slope_deg.is_finite() && b.bank_deg.is_finite() && s.cg_lateral.is_finite();
    let trim_grip_ok = b.surface_grip.is_finite() && b.surface_grip >= MIN_SURFACE_GRIP;
    let trim_boundary_ok = boundary_scalars_finite && trim_grip_ok && s.cg_lateral.is_finite();

    let basic_physics_ok = input.total_mass().is_finite()
        && input.total_mass() > 1.0
        && v.wheel_radius.is_finite()
        && v.wheel_radius > 0.05
        && s.torsion_rate_f.is_finite()
        && s.torsion_rate_f >= 1.0
        && s.torsion_rate_r.is_finite()
        && s.torsion_rate_r >= 1.0
        && input.effective_cg_height().is_finite()
        && input.effective_cg_height() > 0.02
        && built_susp.is_some()
        && (!need_static || static_boundary_ok)
        && (!need_trim || trim_boundary_ok);

    if requires_vehicle_model && !basic_physics_ok && violations.is_empty() {
        let safe_pos_deficit = |val: Scalar, min_val: Scalar| -> Scalar {
            if val.is_finite() {
                min_val - val
            } else {
                1.0
            }
        };
        let grip_deficit = if need_trim && !trim_grip_ok {
            safe_pos_deficit(b.surface_grip, MIN_SURFACE_GRIP)
        } else {
            0.0
        };
        let boundary_nan_deficit = if (need_static && !static_boundary_ok)
            || (need_trim && !trim_boundary_ok)
        {
            1.0
        } else {
            0.0
        };
        let deficit = scalar::js_max(
            scalar::js_max(
                safe_pos_deficit(input.total_mass(), 1.0),
                safe_pos_deficit(v.wheel_radius, 0.05),
            ),
            scalar::js_max(
                scalar::js_max(
                    safe_pos_deficit(s.torsion_rate_f, 1.0),
                    safe_pos_deficit(s.torsion_rate_r, 1.0),
                ),
                scalar::js_max(
                    safe_pos_deficit(input.effective_cg_height(), 0.02),
                    scalar::js_max(0.15, scalar::js_max(grip_deficit, boundary_nan_deficit)),
                ),
            ),
        );
        push_if_violated(
            &mut violations,
            &mut max_margin,
            &mut max_norm_margin,
            "physics.prerequisites_unsatisfied",
            scalar::js_max(0.05, deficit),
            "1",
            "基础物理前提（质量、刚度、质心、附着系数、边界标量或悬架装配）未满足，无法求解平衡与配平"
                .to_string(),
            &[
                "boundary.surfaceGrip",
                "vehicle.dryMass",
                "vehicle.wheelRadius",
                "setup.torsionRateF",
                "setup.torsionRateR",
                "setup.cgHeight",
            ],
        );
    }

    if (need_static || need_trim) && basic_physics_ok {
        let sr = compute_static(input);
        if need_static {
            push_if_violated(
                &mut violations,
                &mut max_margin,
                &mut max_norm_margin,
                "static.force_equilibrium",
                sr.force_error - 0.05,
                "N",
                format!("静力垂向平衡未闭合 (残差 {:.3} N)", sr.force_error),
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
            let moment_err = scalar::js_max(sr.moment_x_error, sr.moment_z_error);
            push_if_violated(
                &mut violations,
                &mut max_margin,
                &mut max_norm_margin,
                "static.moment_equilibrium",
                moment_err - 0.05,
                "N·m",
                format!("静力力矩平衡未闭合 (残差 {:.3} N·m)", moment_err),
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
                &mut max_norm_margin,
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
                &mut max_norm_margin,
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
                &mut max_norm_margin,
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

        if need_trim
            && b.surface_grip.is_finite()
            && b.surface_grip >= MIN_SURFACE_GRIP
            && b.speed_kph.is_finite()
            && b.speed_kph > EFFECTIVE_ZERO_SPEED_KPH
        {
            let norm_b = b.normalized();
            let class = norm_b.classification();
            let is_straight = class != MotionClassification::Corner;
            let slope_bank_m = if norm_b.slope_deg.is_finite() && norm_b.bank_deg.is_finite() {
                scalar::js_max(norm_b.slope_deg.abs(), norm_b.bank_deg.abs()) - 1e-6
            } else {
                1.0
            };
            if slope_bank_m > 0.0 {
                push_if_violated(
                    &mut violations,
                    &mut max_margin,
                    &mut max_norm_margin,
                    "trim.level_road_required",
                    slope_bank_m,
                    "deg",
                    "动态巡航与定弯初值配平要求零坡度、零横坡平路".to_string(),
                    &["boundary.speedKph", "boundary.slopeDeg", "boundary.bankDeg"],
                );
            } else if is_straight && (!s.cg_lateral.is_finite() || s.cg_lateral.abs() > 1e-6) {
                let cg_m = if s.cg_lateral.is_finite() {
                    s.cg_lateral.abs() - 1e-6
                } else {
                    1.0
                };
                push_if_violated(
                    &mut violations,
                    &mut max_margin,
                    &mut max_norm_margin,
                    "trim.straight_cg_centered",
                    cg_m,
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
                        &mut max_norm_margin,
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
                        let ref_max = if tr.max_lat_g > STRAIGHT_LINE_LAT_G_EPS {
                            tr.max_lat_g
                        } else {
                            scalar::js_min(upper_lat_g * 0.95, target_abs - 0.02)
                        };
                        let margin = scalar::js_max(0.01, target_abs - ref_max);
                        push_if_violated(
                            &mut violations,
                            &mut max_margin,
                            &mut max_norm_margin,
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
                            &mut max_norm_margin,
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
                        max_norm_margin =
                            scalar::js_max(max_norm_margin, -headroom / unit_scale("G"));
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
                    let aero_cfg = aero::config_from_axles(input, sr.dims.x_r, sr.dims.l);
                    let drag = 0.5 * aero_cfg.rho * aero_cfg.cd_a * v0 * v0;
                    let omega = v0 / scalar::js_max(0.05, sr.dims.r);
                    let pf = if omega > crate::driveline::DRIVELINE_POWER_KNEE_RAD {
                        crate::driveline::DRIVELINE_POWER_KNEE_RAD / omega
                    } else {
                        1.0
                    };
                    let max_drive_f = (v.max_drive_torque * pf) / scalar::js_max(0.05, sr.dims.r);
                    let (id, unit, margin, involved): (&str, &str, Scalar, &[&str]) = match tr.reason {
                        Some(TrimReason::Traction | TrimReason::Grip) => (
                            "trim.cruise_traction_envelope",
                            "kN",
                            scalar::js_max(0.05, drag / 1000.0),
                            &[
                                "boundary.speedKph",
                                "boundary.surfaceGrip",
                                "setup.aeroLevel",
                                "setup.aeroBalance",
                                "setup.frontWeightPct",
                                "vehicle.tireWidthR",
                            ],
                        ),
                        Some(TrimReason::Lift) => (
                            "trim.cruise_wheel_lift",
                            "N",
                            scalar::js_max(10.0, tr.residual),
                            &[
                                "boundary.speedKph",
                                "setup.aeroLevel",
                                "setup.aeroBalance",
                                "setup.frontWeightPct",
                                "setup.cgHeight",
                            ],
                        ),
                        Some(TrimReason::Steer) => (
                            "trim.cruise_steer_envelope",
                            "deg",
                            scalar::js_max(0.1, tr.residual),
                            &[
                                "boundary.speedKph",
                                "setup.cgLateral",
                                "setup.tieRodDeltaMmF",
                            ],
                        ),
                        Some(TrimReason::Speed) => (
                            "trim.cruise_speed_envelope",
                            "km/h",
                            scalar::js_max(1.0, norm_b.speed_kph * 0.05),
                            &["boundary.speedKph"],
                        ),
                        Some(TrimReason::Unsupported) => (
                            "trim.unsupported_condition",
                            "1",
                            1.0,
                            &[
                                "boundary.speedKph",
                                "boundary.slopeDeg",
                                "boundary.bankDeg",
                                "setup.cgLateral",
                            ],
                        ),
                        Some(TrimReason::Residual) => (
                            "trim.cruise_residual",
                            "1",
                            if tr.residual.is_finite() {
                                scalar::js_max(0.05, tr.residual)
                            } else {
                                1.0
                            },
                            &[
                                "boundary.speedKph",
                                "setup.aeroLevel",
                                "setup.torsionRateF",
                                "setup.torsionRateR",
                                "boundary.surfaceGrip",
                            ],
                        ),
                        Some(TrimReason::Power) | None => (
                            "trim.cruise_power_envelope",
                            "kN",
                            scalar::js_max(0.05, (drag - max_drive_f) / 1000.0),
                            &[
                                "boundary.speedKph",
                                "setup.aeroLevel",
                                "vehicle.aeroRefCdA",
                                "vehicle.maxDriveTorque",
                                "boundary.surfaceGrip",
                            ],
                        ),
                    };
                    push_if_violated(
                        &mut violations,
                        &mut max_margin,
                        &mut max_norm_margin,
                        id,
                        margin,
                        unit,
                        format!("直道稳态巡航不可行: {}", tr.limit_label.as_str()),
                        involved,
                    );
                } else if tr.bottomed {
                    let min_rh = scalar::js_min(tr.ride_height_mm.front, tr.ride_height_mm.rear);
                    let margin = scalar::js_max(0.5, 1.0 - min_rh);
                    push_if_violated(
                        &mut violations,
                        &mut max_margin,
                        &mut max_norm_margin,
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
                    max_norm_margin = scalar::js_max(max_norm_margin, -0.05);
                }
                trim_result = Some(tr);
            }
        }
        static_ref = Some(sr);
    }

    if !max_margin.is_finite() {
        max_margin = -1.0;
    }
    if !max_norm_margin.is_finite() {
        max_norm_margin = -1.0;
    }

    PointEval {
        margin: max_margin,
        norm_margin: max_norm_margin,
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
    let current_opt = get_parameter_value(base, &range.path);
    let fallback_approach = current_opt
        .filter(|v| v.is_finite())
        .or_else(|| {
            if lo.is_finite() && hi.is_finite() {
                Some(0.5 * (lo + hi))
            } else if lo.is_finite() {
                Some(lo)
            } else if hi.is_finite() {
                Some(hi)
            } else {
                None
            }
        })
        .unwrap_or(0.0);

    if !lo.is_finite() || !hi.is_finite() || hi < lo {
        return ParameterFeasibilitySliceV1 {
            path: range.path.clone(),
            intervals: Vec::new(),
            best_approach_value: fallback_approach,
            min_violation_margin: 1.0,
        };
    }

    let mask = path_dependency_mask(&range.path);
    let Some(current) = current_opt else {
        return ParameterFeasibilitySliceV1 {
            path: range.path.clone(),
            intervals: Vec::new(),
            best_approach_value: scalar::clamp(fallback_approach, lo, hi),
            min_violation_margin: 1.0,
        };
    };
    if mask == 0 {
        return ParameterFeasibilitySliceV1 {
            path: range.path.clone(),
            intervals: Vec::new(),
            best_approach_value: scalar::clamp(fallback_approach, lo, hi),
            min_violation_margin: 1.0,
        };
    }

    if (hi - lo).abs() <= 1e-12 {
        let mut probe = base.clone();
        let _ = set_parameter_value(&mut probe, &range.path, lo);
        let ev = evaluate_point_masked(&probe, mask, base_warm, true);
        let ok = ev.margin.is_finite() && ev.margin <= 0.0;
        return ParameterFeasibilitySliceV1 {
            path: range.path.clone(),
            intervals: if ok { vec![[lo, hi]] } else { Vec::new() },
            best_approach_value: lo,
            min_violation_margin: if ok {
                0.0
            } else if ev.margin.is_finite() {
                ev.margin
            } else {
                1.0
            },
        };
    }

    let mut xs = Vec::with_capacity(COARSE_POINTS + 1);
    for i in 0..COARSE_POINTS {
        let frac = i as Scalar / (COARSE_POINTS - 1) as Scalar;
        let x = if i == COARSE_POINTS - 1 {
            hi
        } else {
            lo + (hi - lo) * frac
        };
        xs.push(x);
    }
    let tol = 1e-12 * scalar::js_max(1.0, hi - lo);
    let mut current_idx_opt = None;
    if current.is_finite() && current >= lo - tol && current <= hi + tol {
        let clamped = scalar::clamp(current, lo, hi);
        if let Some(pos) = xs.iter().position(|&v| (v - clamped).abs() <= tol) {
            xs[pos] = clamped;
            current_idx_opt = Some(pos);
        } else {
            let ins = xs.partition_point(|&v| v < clamped);
            xs.insert(ins, clamped);
            current_idx_opt = Some(ins);
        }
    }

    let n = xs.len();
    let mut gs = vec![0.0; n];
    let mut ngs = vec![0.0; n];
    let mut warms: Vec<Option<TrimWarmStart>> = vec![None; n];
    let mut probe = base.clone();

    let pivot_idx = current_idx_opt.unwrap_or_else(|| {
        if !current.is_finite() {
            n / 2
        } else if current <= lo {
            0
        } else if current >= hi {
            n - 1
        } else {
            n / 2
        }
    });

    {
        let _ = set_parameter_value(&mut probe, &range.path, xs[pivot_idx]);
        let exact = current_idx_opt == Some(pivot_idx);
        let init_warm = if exact { base_warm } else { None };
        let ev = evaluate_point_masked(&probe, mask, init_warm, exact);
        gs[pivot_idx] = ev.margin;
        ngs[pivot_idx] = ev.norm_margin;
        warms[pivot_idx] = ev.next_warm;
    }

    let mut running_warm = warms[pivot_idx];
    for i in (pivot_idx + 1)..n {
        let _ = set_parameter_value(&mut probe, &range.path, xs[i]);
        let ev = evaluate_point_masked(&probe, mask, running_warm.as_ref(), false);
        gs[i] = ev.margin;
        ngs[i] = ev.norm_margin;
        warms[i] = ev.next_warm;
        running_warm = ev.next_warm;
    }

    let mut running_warm_lo = warms[pivot_idx];
    for i in (0..pivot_idx).rev() {
        let _ = set_parameter_value(&mut probe, &range.path, xs[i]);
        let ev = evaluate_point_masked(&probe, mask, running_warm_lo.as_ref(), false);
        gs[i] = ev.margin;
        ngs[i] = ev.norm_margin;
        warms[i] = ev.next_warm;
        running_warm_lo = ev.next_warm;
    }

    let mut eval_at = |x: Scalar, ws: Option<&TrimWarmStart>| -> (Scalar, Scalar, Option<TrimWarmStart>) {
        let _ = set_parameter_value(&mut probe, &range.path, x);
        let ev = evaluate_point_masked(&probe, mask, ws, false);
        (ev.margin, ev.norm_margin, ev.next_warm)
    };

    let mut raw_intervals: Vec<[Scalar; 2]> = Vec::new();
    let mut in_feasible = gs[0].is_finite() && gs[0] <= 0.0;
    let mut current_lo = lo;

    for i in 0..(n - 1) {
        let f0 = gs[i].is_finite() && gs[i] <= 0.0;
        let f1 = gs[i + 1].is_finite() && gs[i + 1] <= 0.0;
        if f0 != f1 {
            let mut a = xs[i];
            let mut b = xs[i + 1];
            let a_ok = f0;
            let mut ws = if a_ok { warms[i] } else { warms[i + 1] };
            for _ in 0..BISECT_STEPS {
                let mid = 0.5 * (a + b);
                let (gm, _, nws) = eval_at(mid, ws.as_ref());
                if nws.is_some() {
                    ws = nws;
                }
                if (gm.is_finite() && gm <= 0.0) == a_ok {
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
        let clamped_cur = if current.is_finite() {
            scalar::clamp(current, lo, hi)
        } else {
            0.5 * (intervals[0][0] + intervals[0][1])
        };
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

    let target_ref = if current.is_finite() {
        scalar::clamp(current, lo, hi)
    } else {
        0.5 * (lo + hi)
    };
    let mut best_idx = 0_usize;
    let mut best_ng = ngs[0];
    let mut best_g = gs[0];
    for idx in 1..n {
        let better = ngs[idx] < best_ng - 1e-12;
        let tie_closer = (ngs[idx] - best_ng).abs() <= 1e-12
            && (xs[idx] - target_ref).abs() < (xs[best_idx] - target_ref).abs();
        if better || tie_closer {
            best_ng = ngs[idx];
            best_g = gs[idx];
            best_idx = idx;
        }
    }
    let left_idx_start = best_idx.saturating_sub(1);
    let right_idx_start = (best_idx + 1).min(n - 1);
    let mut left = xs[left_idx_start];
    let mut right = xs[right_idx_start];
    let mut best_x = xs[best_idx];
    let mut best_ws = warms[best_idx];
    let mut ws = best_ws;
    let mut flat_steps = 0_usize;
    for _ in 0..TERNARY_STEPS {
        let m1 = left + (right - left) / 3.0;
        let m2 = right - (right - left) / 3.0;
        let (g1, ng1, w1) = eval_at(m1, ws.as_ref());
        let (g2, ng2, w2) = eval_at(m2, w1.as_ref().or(ws.as_ref()));
        ws = w2.or(w1);
        if ng1 < best_ng - 1e-12 || (g1.is_finite() && g1 <= 0.0 && best_g > 0.0) {
            best_ng = ng1;
            best_g = g1;
            best_x = m1;
            best_ws = w1;
        }
        if ng2 < best_ng - 1e-12 || (g2.is_finite() && g2 <= 0.0 && best_g > 0.0) {
            best_ng = ng2;
            best_g = g2;
            best_x = m2;
            best_ws = w2;
        }
        if best_g.is_finite() && best_g <= 0.0 {
            break;
        }
        if (ng1 - ng2).abs() <= 1e-12 {
            flat_steps += 1;
            if flat_steps >= 3 && (ng1 - best_ng).abs() <= 1e-12 {
                break;
            }
            left = m1;
            right = m2;
        } else if ng1 < ng2 {
            flat_steps = 0;
            right = m2;
        } else {
            flat_steps = 0;
            left = m1;
        }
    }

    if best_g.is_finite() && best_g <= 0.0 {
        let mut left_idx = left_idx_start;
        let mut a_lo = xs[left_idx];
        let mut b_lo = best_x;
        let mut ws_lo = best_ws;
        let (mut g_left, _, w_left) = eval_at(a_lo, ws_lo.as_ref());
        if w_left.is_some() {
            ws_lo = w_left;
        }
        while g_left.is_finite() && g_left <= 0.0 && left_idx > 0 {
            b_lo = a_lo;
            left_idx -= 1;
            a_lo = xs[left_idx];
            let (gl, _, wl) = eval_at(a_lo, ws_lo.as_ref());
            g_left = gl;
            if wl.is_some() {
                ws_lo = wl;
            }
        }
        let iv_lo = if g_left.is_finite() && g_left <= 0.0 {
            a_lo
        } else {
            for _ in 0..POCKET_BISECT_STEPS {
                let mid = 0.5 * (a_lo + b_lo);
                let (gm, _, nws) = eval_at(mid, ws_lo.as_ref());
                if nws.is_some() {
                    ws_lo = nws;
                }
                if gm.is_finite() && gm <= 0.0 {
                    b_lo = mid;
                } else {
                    a_lo = mid;
                }
            }
            b_lo
        };

        let mut right_idx = right_idx_start;
        let mut a_hi = best_x;
        let mut b_hi = xs[right_idx];
        let mut ws_hi = best_ws;
        let (mut g_right, _, w_right) = eval_at(b_hi, ws_hi.as_ref());
        if w_right.is_some() {
            ws_hi = w_right;
        }
        while g_right.is_finite() && g_right <= 0.0 && right_idx + 1 < n {
            a_hi = b_hi;
            right_idx += 1;
            b_hi = xs[right_idx];
            let (gr, _, wr) = eval_at(b_hi, ws_hi.as_ref());
            g_right = gr;
            if wr.is_some() {
                ws_hi = wr;
            }
        }
        let iv_hi = if g_right.is_finite() && g_right <= 0.0 {
            b_hi
        } else {
            for _ in 0..POCKET_BISECT_STEPS {
                let mid = 0.5 * (a_hi + b_hi);
                let (gm, _, nws) = eval_at(mid, ws_hi.as_ref());
                if nws.is_some() {
                    ws_hi = nws;
                }
                if gm.is_finite() && gm <= 0.0 {
                    a_hi = mid;
                } else {
                    b_hi = mid;
                }
            }
            a_hi
        };

        let iv_lo_c = scalar::clamp(iv_lo, lo, hi);
        let iv_hi_c = scalar::clamp(iv_hi, iv_lo_c, hi);
        return ParameterFeasibilitySliceV1 {
            path: range.path.clone(),
            intervals: vec![[iv_lo_c, iv_hi_c]],
            best_approach_value: scalar::clamp(best_x, iv_lo_c, iv_hi_c),
            min_violation_margin: 0.0,
        };
    }

    ParameterFeasibilitySliceV1 {
        path: range.path.clone(),
        intervals: Vec::new(),
        best_approach_value: if best_x.is_finite() {
            scalar::clamp(best_x, lo, hi)
        } else {
            scalar::clamp(target_ref, lo, hi)
        },
        min_violation_margin: if best_g.is_finite() { best_g } else { 1.0 },
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
#[must_use]
pub(crate) fn evaluate_non_geometry_feasibility(
    input: &PhysicsInputV1,
    sr: &StaticReference,
    tr: &TrimResult,
    base_geom: &BaseGeometryCache,
) -> bool {
    let v = &input.vehicle;
    let s = &input.setup;
    let b = &input.boundary;
    if !sr.assembly_ok || !base_geom.geometry_travel_ok {
        return false;
    }
    if !(v.dry_mass.is_finite()
        && v.dry_mass > 1.0
        && s.fuel_mass.is_finite()
        && s.fuel_mass >= 0.0
        && input.total_mass().is_finite()
        && input.total_mass() > 1.0
        && v.inertia_scale.is_finite()
        && v.inertia_scale >= 0.05
        && v.wheel_radius.is_finite()
        && v.wheel_radius > 0.05
        && v.tire_width_f.is_finite()
        && v.tire_width_f > 0.05
        && v.tire_width_r.is_finite()
        && v.tire_width_r > 0.05
        && v.max_drive_torque.is_finite()
        && v.max_drive_torque >= 0.0
        && v.max_brake_torque.is_finite()
        && v.max_brake_torque >= 0.0
        && v.aero_ref_cl_a.is_finite()
        && v.aero_ref_cl_a >= 0.0
        && v.aero_ref_cd_a.is_finite()
        && v.aero_ref_cd_a >= 0.0
        && (5.0..=95.0).contains(&s.front_weight_pct)
        && input.effective_cg_height().is_finite()
        && input.effective_cg_height() > 0.02
        && s.cg_lateral.is_finite()
        && s.torsion_rate_f.is_finite()
        && s.torsion_rate_f >= 1.0
        && s.torsion_rate_r.is_finite()
        && s.torsion_rate_r >= 1.0
        && s.damper_rate_f.is_finite()
        && s.damper_rate_f >= 0.0
        && s.damper_rate_r.is_finite()
        && s.damper_rate_r >= 0.0
        && s.arb_rate_f.is_finite()
        && s.arb_rate_f >= 0.0
        && s.arb_rate_r.is_finite()
        && s.arb_rate_r >= 0.0
        && s.bump_stop_gap_f.is_finite()
        && s.bump_stop_gap_f >= 0.0
        && s.bump_stop_gap_r.is_finite()
        && s.bump_stop_gap_r >= 0.0
        && (0.0..=100.0).contains(&s.brake_bias)
        && (0.0..=100.0).contains(&s.aero_level)
        && (AERO_BALANCE_PCT_CLAMP.0..=AERO_BALANCE_PCT_CLAMP.1).contains(&s.aero_balance)
        && b.speed_kph.is_finite()
        && b.speed_kph >= 0.0
        && b.target_lat_g.is_finite()
        && b.surface_grip.is_finite()
        && b.surface_grip >= MIN_SURFACE_GRIP
        && b.slope_deg.is_finite()
        && b.slope_deg.abs() <= 45.0
        && b.bank_deg.is_finite()
        && b.bank_deg.abs() <= 45.0)
    {
        return false;
    }
    if b.speed_kph <= EFFECTIVE_ZERO_SPEED_KPH && b.target_lat_g.abs() > STRAIGHT_LINE_LAT_G_EPS {
        return false;
    }
    if !(sr.dims.l.is_finite()
        && sr.dims.l >= 0.5
        && sr.dims.tf.is_finite()
        && sr.dims.tf >= 0.3
        && sr.dims.tr.is_finite()
        && sr.dims.tr >= 0.3)
    {
        return false;
    }
    let half_track = 0.5 * scalar::js_min(sr.dims.tf, sr.dims.tr);
    if !half_track.is_finite() || half_track <= 0.15 || s.cg_lateral.abs() > 0.48 * half_track {
        return false;
    }

    let total_weight_nom = scalar::js_max(1.0, input.total_mass()) * GRAVITY;
    let f_share_nom = scalar::clamp(s.front_weight_pct / 100.0, 0.05, 0.95);
    let n_front_nom = 0.5 * total_weight_nom * f_share_nom;
    let n_rear_nom = 0.5 * total_weight_nom * (1.0 - f_share_nom);
    if base_geom.front_sprag.valid {
        let fm = sprag_margin_for_sample(
            base_geom.front_sprag.k_mag,
            base_geom.front_sprag.sin_gamma,
            n_front_nom,
            b.surface_grip,
            s.tire_compound,
            v.tire_width_f,
        );
        if !fm.is_finite() || fm > 0.0 {
            return false;
        }
    }
    if base_geom.rear_sprag.valid {
        let rm = sprag_margin_for_sample(
            base_geom.rear_sprag.k_mag,
            base_geom.rear_sprag.sin_gamma,
            n_rear_nom,
            b.surface_grip,
            s.tire_compound,
            v.tire_width_r,
        );
        if !rm.is_finite() || rm > 0.0 {
            return false;
        }
    }

    if !(sr.force_error.is_finite()
        && sr.force_error < 0.05
        && sr.moment_x_error.is_finite()
        && sr.moment_x_error < 0.05
        && sr.moment_z_error.is_finite()
        && sr.moment_z_error < 0.05
        && sr.min_raw_load.is_finite()
        && sr.min_raw_load > 1.0)
    {
        return false;
    }
    let corner_rh_f =
        DESIGN_RIDE_HEIGHT_F + scalar::js_min(sr.corner_y[0], sr.corner_y[1]) * 1000.0;
    let corner_rh_r =
        DESIGN_RIDE_HEIGHT_R + scalar::js_min(sr.corner_y[2], sr.corner_y[3]) * 1000.0;
    let min_rh = scalar::js_min(
        scalar::js_min(sr.ride_height_static_mm.front, sr.ride_height_static_mm.rear),
        scalar::js_min(corner_rh_f, corner_rh_r),
    );
    if !min_rh.is_finite() || min_rh < 2.0 {
        return false;
    }
    for i in 0..4 {
        let gap_mm = sr.spring_design[i].bump_stop_gap * 1000.0
            - (sr.spring_design[i].design_corner_y - sr.corner_y[i]) * 1000.0;
        if !gap_mm.is_finite() || gap_mm < 0.5 {
            return false;
        }
    }
    if b.speed_kph > EFFECTIVE_ZERO_SPEED_KPH {
        let norm_b = b.normalized();
        let is_straight = norm_b.classification() != MotionClassification::Corner;
        if norm_b.slope_deg.abs() > 1e-6 || norm_b.bank_deg.abs() > 1e-6 {
            return false;
        }
        if is_straight && s.cg_lateral.abs() > 1e-6 {
            return false;
        }
        if !tr.feasible || tr.bottomed {
            return false;
        }
    }
    true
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

struct PlantPointEval {
    margin: Scalar,
    norm_margin: Scalar,
    violations: Vec<ConstraintViolationV1>,
    base_cache: PlantBaseCache,
}

#[allow(clippy::too_many_arguments)]
#[cfg_attr(target_arch = "wasm32", inline(never))]
fn evaluate_point_plant(
    input: &PhysicsInputV1,
    mask: u64,
    cache: Option<&PlantBaseCache>,
    geom_change: GeometryChangeKind,
    collect_violations: bool,
    early_exit_on_violation: bool,
    warm_pose: Option<&mut FlatStaticWarmStart>,
    cancel: Option<&AtomicBool>,
) -> Option<PlantPointEval> {
    if is_cancelled(cancel) {
        return None;
    }

    let mut violations = Vec::new();
    let mut has_violation = false;
    let mut max_margin = Scalar::NEG_INFINITY;
    let mut max_norm_margin = Scalar::NEG_INFINITY;
    let mut out_cache = PlantBaseCache::empty();

    let v = &input.vehicle;
    let s = &input.setup;
    let b = &input.boundary;

    evaluate_plant_scalar_checks(
        input,
        mask,
        collect_violations,
        &mut violations,
        &mut has_violation,
        &mut max_margin,
        &mut max_norm_margin,
    );
    if early_exit_on_violation && has_violation {
        return Some(PlantPointEval {
            margin: if max_margin.is_finite() { max_margin } else { 1.0 },
            norm_margin: if max_norm_margin.is_finite() {
                max_norm_margin
            } else {
                1.0
            },
            violations,
            base_cache: out_cache,
        });
    }

    let check_front_outer = (mask & MASK_FRONT_GEOM) != 0;
    let check_front_rod = (mask & MASK_FRONT_ROD) != 0;
    let check_rear_outer = (mask & MASK_REAR_GEOM) != 0;
    let check_rear_rod = (mask & MASK_REAR_ROD) != 0;
    let check_front_sprag = (mask & MASK_FRONT_SPRAG) != 0;
    let check_rear_sprag = (mask & MASK_REAR_SPRAG) != 0;

    let cached_front_pose = if geom_change == GeometryChangeKind::RodDeltaOnly {
        cache.and_then(|c| c.built_susp.as_ref().map(|(_, d)| &d.front_pose))
    } else {
        None
    };
    let cached_rear_pose = if geom_change == GeometryChangeKind::RodDeltaOnly {
        cache.and_then(|c| c.built_susp.as_ref().map(|(_, d)| &d.rear_pose))
    } else {
        None
    };

    let mut geom_ok = true;
    if check_front_outer || check_front_rod {
        let ok = evaluate_axle_geometry_constraints_inner(
            &v.front_suspension,
            "vehicle.frontSuspension",
            v.wheel_radius,
            s.tie_rod_delta_mm_f,
            s.camber_shim_deg_f,
            s.rod_length_delta_mm_f,
            check_front_outer,
            check_front_rod,
            cached_front_pose,
            collect_violations,
            &mut violations,
            &mut has_violation,
            &mut max_margin,
            &mut max_norm_margin,
        );
        geom_ok &= ok;
    }
    if check_rear_outer || check_rear_rod {
        let ok = evaluate_axle_geometry_constraints_inner(
            &v.rear_suspension,
            "vehicle.rearSuspension",
            v.wheel_radius,
            s.tie_rod_delta_mm_r,
            s.camber_shim_deg_r,
            s.rod_length_delta_mm_r,
            check_rear_outer,
            check_rear_rod,
            cached_rear_pose,
            collect_violations,
            &mut violations,
            &mut has_violation,
            &mut max_margin,
            &mut max_norm_margin,
        );
        geom_ok &= ok;
    }

    let mut built_susp: Option<(SuspensionGeometry, DerivedVehicleDimensions)> = None;
    let need_full_travel = check_front_outer
        || check_front_rod
        || check_rear_outer
        || check_rear_rod
        || check_front_sprag
        || check_rear_sprag;
    let need_static = (mask & MASK_STATIC_EQ) != 0;
    let need_cg_lat_track = (mask & MASK_CG_LAT) != 0;

    if (need_full_travel || need_static || need_cg_lat_track) && geom_ok && v.wheel_radius > 0.05 {
        if is_cancelled(cancel) {
            return None;
        }
        built_susp = match geom_change {
            GeometryChangeKind::Unchanged => match cache.and_then(|c| c.built_susp) {
                Some(cached) => Some(cached),
                None => suspension_build_from_spec(v, s),
            },
            GeometryChangeKind::RodDeltaOnly => match cache.and_then(|c| c.built_susp) {
                Some((base_susp, base_derived)) => {
                    let eff_f = v.front_suspension.rod_length + s.rod_length_delta_mm_f * 0.001;
                    let eff_r = v.rear_suspension.rod_length + s.rod_length_delta_mm_r * 0.001;
                    if eff_f.is_finite()
                        && eff_f > 1e-4
                        && eff_r.is_finite()
                        && eff_r > 1e-4
                    {
                        Some((
                            base_susp.with_rod_lengths([eff_f, eff_f, eff_r, eff_r]),
                            base_derived,
                        ))
                    } else {
                        None
                    }
                }
                None => suspension_build_from_spec(v, s),
            },
            GeometryChangeKind::FullRebuild => suspension_build_from_spec(v, s),
        };
        out_cache.built_susp = built_susp;

        if let Some((ref susp, ref derived)) = built_susp {
            if check_front_outer || check_rear_outer || need_cg_lat_track {
                let dim_m = scalar::js_max(
                    0.5 - derived.wheelbase,
                    scalar::js_max(0.3 - derived.track_front, 0.3 - derived.track_rear),
                );
                record_constraint(
                    &mut violations,
                    &mut has_violation,
                    &mut max_margin,
                    &mut max_norm_margin,
                    collect_violations,
                    "susp.chassis_dimensions",
                    dim_m,
                    "m",
                    || "编译轴距或轮距过小，不构成有效底盘尺寸".to_string(),
                    &[
                        "vehicle.frontSuspension.lowerFrontLen",
                        "vehicle.rearSuspension.lowerFrontLen",
                    ],
                );
                if s.cg_lateral.is_finite() {
                    let half_track = 0.5 * scalar::js_min(derived.track_front, derived.track_rear);
                    record_constraint(
                        &mut violations,
                        &mut has_violation,
                        &mut max_margin,
                        &mut max_norm_margin,
                        collect_violations,
                        "setup.cg_lateral_within_track",
                        s.cg_lateral.abs() - 0.48 * half_track,
                        "m",
                        || format!("质心横向偏置 ({:.3} m) 超出半轮距安全范围", s.cg_lateral),
                        &["setup.cgLateral"],
                    );
                }
            }

            let total_weight_nom = scalar::js_max(1.0, input.total_mass()) * GRAVITY;
            let f_share_nom = scalar::clamp(s.front_weight_pct / 100.0, 0.05, 0.95);
            let n_front_nom = 0.5 * total_weight_nom * f_share_nom;
            let n_rear_nom = 0.5 * total_weight_nom * (1.0 - f_share_nom);

            if check_front_outer || check_front_rod || check_front_sprag {
                let cached_sprag = if geom_change == GeometryChangeKind::Unchanged
                    && !check_front_outer
                    && !check_front_rod
                {
                    cache.filter(|c| c.built_susp.is_some() && c.front_travel.sprag.len > 0)
                } else {
                    None
                };
                if let Some(c) = cached_sprag {
                    let sprag_m = c.front_travel.sprag.max_margin(
                        n_front_nom,
                        b.surface_grip,
                        s.tire_compound,
                        v.tire_width_f,
                    );
                    record_constraint(
                        &mut violations,
                        &mut has_violation,
                        &mut max_margin,
                        &mut max_norm_margin,
                        collect_violations,
                        "vehicle.frontSuspension.friction_spragging",
                        sprag_m,
                        "ratio",
                        || {
                            format!(
                                "前悬叉臂倾角与附着系数逼近摩擦自锁极限 (裕度违背 {:.3})",
                                sprag_m
                            )
                        },
                        &[
                            "setup.tireCompound",
                            "setup.rodLengthDeltaMmF",
                            "vehicle.frontSuspension.lowerFrontInner",
                            "vehicle.frontSuspension.lowerRearInner",
                            "vehicle.frontSuspension.upperFrontInner",
                            "vehicle.frontSuspension.upperRearInner",
                        ],
                    );
                } else {
                    let rod_cached = if geom_change == GeometryChangeKind::RodDeltaOnly {
                        cache.filter(|c| c.built_susp.is_some() && c.front_travel.valid)
                    } else {
                        None
                    };
                    let tm = if let Some(c) = rod_cached {
                        evaluate_rod_delta_travel_cached(
                            &susp.corners[1],
                            &c.front_travel,
                            n_front_nom,
                            b.surface_grip,
                            s.tire_compound,
                            v.tire_width_f,
                            cancel,
                        )?
                    } else {
                        let (tm, travel_cache) = evaluate_corner_travel_with_samples(
                            &susp.corners[1],
                            v.wheel_radius,
                            n_front_nom,
                            b.surface_grip,
                            s.tire_compound,
                            v.tire_width_f,
                            cancel,
                        )?;
                        out_cache.front_travel = travel_cache;
                        tm
                    };
                    if check_front_outer || check_front_rod {
                        record_constraint(
                            &mut violations,
                            &mut has_violation,
                            &mut max_margin,
                            &mut max_norm_margin,
                            collect_violations,
                            "vehicle.frontSuspension.travel_rod_reachability",
                            tm.reach_m,
                            "m",
                            || {
                                format!(
                                    "前悬行程内推/拉杆超出黑盒摇臂可达域 (余量 {:.4} m)",
                                    tm.reach_m
                                )
                            },
                            &[
                                "vehicle.frontSuspension.rodLength",
                                "setup.rodLengthDeltaMmF",
                                "vehicle.frontSuspension.cartridge.boxX",
                                "vehicle.frontSuspension.cartridge.boxY",
                            ],
                        );
                        record_constraint(
                            &mut violations,
                            &mut has_violation,
                            &mut max_margin,
                            &mut max_norm_margin,
                            collect_violations,
                            "vehicle.frontSuspension.travel_deadpoint",
                            tm.deadpoint_m,
                            "rad",
                            || "前悬行程内摇臂出现死点奇异".to_string(),
                            &[
                                "vehicle.frontSuspension.rodLength",
                                "setup.rodLengthDeltaMmF",
                                "vehicle.frontSuspension.cartridge.boxX",
                                "vehicle.frontSuspension.cartridge.boxY",
                            ],
                        );
                        record_constraint(
                            &mut violations,
                            &mut has_violation,
                            &mut max_margin,
                            &mut max_norm_margin,
                            collect_violations,
                            "vehicle.frontSuspension.travel_jacobian",
                            tm.jac_m,
                            "det",
                            || "前悬行程内五杆运动学 3x3 雅可比奇异或跨支翻转".to_string(),
                            &[
                                "vehicle.frontSuspension.lowerFrontLen",
                                "vehicle.frontSuspension.upperFrontLen",
                                "setup.tieRodDeltaMmF",
                            ],
                        );
                        record_constraint(
                            &mut violations,
                            &mut has_violation,
                            &mut max_margin,
                            &mut max_norm_margin,
                            collect_violations,
                            "vehicle.frontSuspension.travel_motion_ratio",
                            tm.ratio_m,
                            "ratio",
                            || "前悬行程内传动比超出有效正值区间".to_string(),
                            &[
                                "vehicle.frontSuspension.rodLength",
                                "setup.rodLengthDeltaMmF",
                                "vehicle.frontSuspension.cartridge.boxX",
                                "vehicle.frontSuspension.cartridge.boxY",
                            ],
                        );
                    }
                    if check_front_sprag {
                        record_constraint(
                            &mut violations,
                            &mut has_violation,
                            &mut max_margin,
                            &mut max_norm_margin,
                            collect_violations,
                            "vehicle.frontSuspension.friction_spragging",
                            tm.sprag_m,
                            "ratio",
                            || {
                                format!(
                                    "前悬叉臂倾角与附着系数逼近摩擦自锁极限 (裕度违背 {:.3})",
                                    tm.sprag_m
                                )
                            },
                            &[
                                "setup.tireCompound",
                                "setup.rodLengthDeltaMmF",
                                "vehicle.frontSuspension.lowerFrontInner",
                                "vehicle.frontSuspension.lowerRearInner",
                                "vehicle.frontSuspension.upperFrontInner",
                                "vehicle.frontSuspension.upperRearInner",
                            ],
                        );
                    }
                }
            }

            if early_exit_on_violation && has_violation {
                return Some(PlantPointEval {
                    margin: if max_margin.is_finite() { max_margin } else { 1.0 },
                    norm_margin: if max_norm_margin.is_finite() {
                        max_norm_margin
                    } else {
                        1.0
                    },
                    violations,
                    base_cache: out_cache,
                });
            }

            if check_rear_outer || check_rear_rod || check_rear_sprag {
                let cached_sprag = if geom_change == GeometryChangeKind::Unchanged
                    && !check_rear_outer
                    && !check_rear_rod
                {
                    cache.filter(|c| c.built_susp.is_some() && c.rear_travel.sprag.len > 0)
                } else {
                    None
                };
                if let Some(c) = cached_sprag {
                    let sprag_m = c.rear_travel.sprag.max_margin(
                        n_rear_nom,
                        b.surface_grip,
                        s.tire_compound,
                        v.tire_width_r,
                    );
                    record_constraint(
                        &mut violations,
                        &mut has_violation,
                        &mut max_margin,
                        &mut max_norm_margin,
                        collect_violations,
                        "vehicle.rearSuspension.friction_spragging",
                        sprag_m,
                        "ratio",
                        || {
                            format!(
                                "后悬叉臂倾角与附着系数逼近摩擦自锁极限 (裕度违背 {:.3})",
                                sprag_m
                            )
                        },
                        &[
                            "setup.tireCompound",
                            "setup.rodLengthDeltaMmR",
                            "vehicle.rearSuspension.lowerFrontInner",
                            "vehicle.rearSuspension.lowerRearInner",
                            "vehicle.rearSuspension.upperFrontInner",
                            "vehicle.rearSuspension.upperRearInner",
                        ],
                    );
                } else {
                    let rod_cached = if geom_change == GeometryChangeKind::RodDeltaOnly {
                        cache.filter(|c| c.built_susp.is_some() && c.rear_travel.valid)
                    } else {
                        None
                    };
                    let tm = if let Some(c) = rod_cached {
                        evaluate_rod_delta_travel_cached(
                            &susp.corners[3],
                            &c.rear_travel,
                            n_rear_nom,
                            b.surface_grip,
                            s.tire_compound,
                            v.tire_width_r,
                            cancel,
                        )?
                    } else {
                        let (tm, travel_cache) = evaluate_corner_travel_with_samples(
                            &susp.corners[3],
                            v.wheel_radius,
                            n_rear_nom,
                            b.surface_grip,
                            s.tire_compound,
                            v.tire_width_r,
                            cancel,
                        )?;
                        out_cache.rear_travel = travel_cache;
                        tm
                    };
                    if check_rear_outer || check_rear_rod {
                        record_constraint(
                            &mut violations,
                            &mut has_violation,
                            &mut max_margin,
                            &mut max_norm_margin,
                            collect_violations,
                            "vehicle.rearSuspension.travel_rod_reachability",
                            tm.reach_m,
                            "m",
                            || {
                                format!(
                                    "后悬行程内推/拉杆超出黑盒摇臂可达域 (余量 {:.4} m)",
                                    tm.reach_m
                                )
                            },
                            &[
                                "vehicle.rearSuspension.rodLength",
                                "setup.rodLengthDeltaMmR",
                                "vehicle.rearSuspension.cartridge.boxX",
                                "vehicle.rearSuspension.cartridge.boxY",
                            ],
                        );
                        record_constraint(
                            &mut violations,
                            &mut has_violation,
                            &mut max_margin,
                            &mut max_norm_margin,
                            collect_violations,
                            "vehicle.rearSuspension.travel_deadpoint",
                            tm.deadpoint_m,
                            "rad",
                            || "后悬行程内摇臂出现死点奇异".to_string(),
                            &[
                                "vehicle.rearSuspension.rodLength",
                                "setup.rodLengthDeltaMmR",
                                "vehicle.rearSuspension.cartridge.boxX",
                                "vehicle.rearSuspension.cartridge.boxY",
                            ],
                        );
                        record_constraint(
                            &mut violations,
                            &mut has_violation,
                            &mut max_margin,
                            &mut max_norm_margin,
                            collect_violations,
                            "vehicle.rearSuspension.travel_jacobian",
                            tm.jac_m,
                            "det",
                            || "后悬行程内五杆运动学 3x3 雅可比奇异或跨支翻转".to_string(),
                            &[
                                "vehicle.rearSuspension.lowerFrontLen",
                                "vehicle.rearSuspension.upperFrontLen",
                                "setup.tieRodDeltaMmR",
                            ],
                        );
                        record_constraint(
                            &mut violations,
                            &mut has_violation,
                            &mut max_margin,
                            &mut max_norm_margin,
                            collect_violations,
                            "vehicle.rearSuspension.travel_motion_ratio",
                            tm.ratio_m,
                            "ratio",
                            || "后悬行程内传动比超出有效正值区间".to_string(),
                            &[
                                "vehicle.rearSuspension.rodLength",
                                "setup.rodLengthDeltaMmR",
                                "vehicle.rearSuspension.cartridge.boxX",
                                "vehicle.rearSuspension.cartridge.boxY",
                            ],
                        );
                    }
                    if check_rear_sprag {
                        record_constraint(
                            &mut violations,
                            &mut has_violation,
                            &mut max_margin,
                            &mut max_norm_margin,
                            collect_violations,
                            "vehicle.rearSuspension.friction_spragging",
                            tm.sprag_m,
                            "ratio",
                            || {
                                format!(
                                    "后悬叉臂倾角与附着系数逼近摩擦自锁极限 (裕度违背 {:.3})",
                                    tm.sprag_m
                                )
                            },
                            &[
                                "setup.tireCompound",
                                "setup.rodLengthDeltaMmR",
                                "vehicle.rearSuspension.lowerFrontInner",
                                "vehicle.rearSuspension.lowerRearInner",
                                "vehicle.rearSuspension.upperFrontInner",
                                "vehicle.rearSuspension.upperRearInner",
                            ],
                        );
                    }
                }
            }
        } else {
            let fp = derive_axle_assembly_pose(
                &v.front_suspension,
                v.wheel_radius,
                s.tie_rod_delta_mm_f,
                s.camber_shim_deg_f,
            );
            let rp = derive_axle_assembly_pose(
                &v.rear_suspension,
                v.wheel_radius,
                s.tie_rod_delta_mm_r,
                s.camber_shim_deg_r,
            );
            if let (Some(front_pose), Some(rear_pose)) = (fp, rp) {
                let wb = front_pose.hub_center.x - rear_pose.hub_center.x;
                let tf = front_pose.hub_center.z * 2.0;
                let tr = rear_pose.hub_center.z * 2.0;
                if !wb.is_finite()
                    || !tf.is_finite()
                    || !tr.is_finite()
                    || wb <= 0.0
                    || tf <= 0.0
                    || tr <= 0.0
                {
                    let dim_m = if wb.is_finite() && tf.is_finite() && tr.is_finite() {
                        scalar::js_max(0.5 - wb, scalar::js_max(0.3 - tf, 0.3 - tr))
                    } else {
                        1.0
                    };
                    record_constraint(
                        &mut violations,
                        &mut has_violation,
                        &mut max_margin,
                        &mut max_norm_margin,
                        collect_violations,
                        "susp.chassis_dimensions",
                        scalar::js_max(0.1, dim_m),
                        "m",
                        || "编译轴距或轮距非正，不构成有效底盘尺寸".to_string(),
                        &[
                            "vehicle.frontSuspension.lowerFrontInner",
                            "vehicle.rearSuspension.lowerFrontInner",
                            "vehicle.frontSuspension.lowerFrontLen",
                            "vehicle.rearSuspension.lowerFrontLen",
                        ],
                    );
                } else if !has_violation {
                    record_constraint(
                        &mut violations,
                        &mut has_violation,
                        &mut max_margin,
                        &mut max_norm_margin,
                        collect_violations,
                        "susp.assembly_closure",
                        0.15,
                        "m",
                        || "悬架与推/拉杆摇臂机构无法在当前配置下装配闭合".to_string(),
                        &[
                            "vehicle.frontSuspension.rodLength",
                            "vehicle.rearSuspension.rodLength",
                            "setup.rodLengthDeltaMmF",
                            "setup.rodLengthDeltaMmR",
                        ],
                    );
                }
            } else if !has_violation {
                record_constraint(
                    &mut violations,
                    &mut has_violation,
                    &mut max_margin,
                    &mut max_norm_margin,
                    collect_violations,
                    "susp.assembly_closure",
                    0.15,
                    "m",
                    || "前后悬架导向机构无法装配闭合".to_string(),
                    &[
                        "vehicle.frontSuspension.lowerFrontLen",
                        "vehicle.rearSuspension.lowerFrontLen",
                        "vehicle.wheelRadius",
                    ],
                );
            }
        }
    }

    if is_cancelled(cancel) {
        return None;
    }

    let basic_physics_ok = input.total_mass().is_finite()
        && input.total_mass() > 1.0
        && v.wheel_radius.is_finite()
        && v.wheel_radius > 0.05
        && s.torsion_rate_f.is_finite()
        && s.torsion_rate_f >= 1.0
        && s.torsion_rate_r.is_finite()
        && s.torsion_rate_r >= 1.0
        && input.effective_cg_height().is_finite()
        && input.effective_cg_height() > 0.02
        && s.cg_lateral.is_finite()
        && built_susp.is_some();

    if need_static && !basic_physics_ok && !has_violation {
        let safe_pos_deficit = |val: Scalar, min_val: Scalar| -> Scalar {
            if val.is_finite() {
                min_val - val
            } else {
                1.0
            }
        };
        let cg_lat_deficit = if s.cg_lateral.is_finite() { 0.0 } else { 1.0 };
        let deficit = scalar::js_max(
            scalar::js_max(
                safe_pos_deficit(input.total_mass(), 1.0),
                safe_pos_deficit(v.wheel_radius, 0.05),
            ),
            scalar::js_max(
                scalar::js_max(
                    safe_pos_deficit(s.torsion_rate_f, 1.0),
                    safe_pos_deficit(s.torsion_rate_r, 1.0),
                ),
                scalar::js_max(
                    safe_pos_deficit(input.effective_cg_height(), 0.02),
                    scalar::js_max(0.15, cg_lat_deficit),
                ),
            ),
        );
        record_constraint(
            &mut violations,
            &mut has_violation,
            &mut max_margin,
            &mut max_norm_margin,
            collect_violations,
            "physics.prerequisites_unsatisfied",
            scalar::js_max(0.05, deficit),
            "1",
            || "基础物理前提（质量、刚度、质心或悬架装配）未满足，无法求解水平静平衡".to_string(),
            &[
                "vehicle.dryMass",
                "vehicle.wheelRadius",
                "setup.torsionRateF",
                "setup.torsionRateR",
                "setup.cgHeight",
            ],
        );
    }

    if early_exit_on_violation && has_violation {
        return Some(PlantPointEval {
            margin: if max_margin.is_finite() { max_margin } else { 1.0 },
            norm_margin: if max_norm_margin.is_finite() {
                max_norm_margin
            } else {
                1.0
            },
            violations,
            base_cache: out_cache,
        });
    }

    if need_static && basic_physics_ok {
        if let Some((susp, derived)) = built_susp {
            let nominal_design = if geom_change != GeometryChangeKind::FullRebuild {
                match cache.filter(|c| c.nominal_design.valid) {
                    Some(c) => c.nominal_design,
                    None => build_nominal_design_cache(&susp),
                }
            } else {
                build_nominal_design_cache(&susp)
            };
            out_cache.nominal_design = nominal_design;
            let mut local_warm = FlatStaticWarmStart::empty();
            let metrics = match warm_pose {
                Some(ws) => evaluate_flat_static_plant_fast(
                    input,
                    &susp,
                    &derived,
                    &nominal_design,
                    Some(ws),
                    cancel,
                )?,
                None => {
                    let m = evaluate_flat_static_plant_fast(
                        input,
                        &susp,
                        &derived,
                        &nominal_design,
                        Some(&mut local_warm),
                        cancel,
                    )?;
                    out_cache.base_static_warm = local_warm;
                    m
                }
            };
            record_constraint(
                &mut violations,
                &mut has_violation,
                &mut max_margin,
                &mut max_norm_margin,
                collect_violations,
                "static.force_equilibrium",
                metrics.force_error - 0.05,
                "N",
                || format!("静力垂向平衡未闭合 (残差 {:.3} N)", metrics.force_error),
                &[
                    "setup.fuelMass",
                    "setup.frontWeightPct",
                    "setup.torsionRateF",
                    "setup.torsionRateR",
                    "setup.rodLengthDeltaMmF",
                    "setup.rodLengthDeltaMmR",
                ],
            );
            let moment_err = scalar::js_max(metrics.moment_x_error, metrics.moment_z_error);
            record_constraint(
                &mut violations,
                &mut has_violation,
                &mut max_margin,
                &mut max_norm_margin,
                collect_violations,
                "static.moment_equilibrium",
                moment_err - 0.05,
                "N·m",
                || format!("静力力矩平衡未闭合 (残差 {:.3} N·m)", moment_err),
                &[
                    "setup.fuelMass",
                    "setup.frontWeightPct",
                    "setup.torsionRateF",
                    "setup.torsionRateR",
                    "setup.rodLengthDeltaMmF",
                    "setup.rodLengthDeltaMmR",
                ],
            );

            let lift_m = 1.0 - metrics.min_raw_load;
            record_constraint(
                &mut violations,
                &mut has_violation,
                &mut max_margin,
                &mut max_norm_margin,
                collect_violations,
                "static.no_wheel_lift",
                lift_m,
                "N",
                || {
                    format!(
                        "静载下发生车轮离地/翻覆倾向 (最小法向力 {:.1} N)",
                        metrics.min_raw_load
                    )
                },
                &[
                    "setup.cgHeight",
                    "setup.cgLateral",
                    "setup.frontWeightPct",
                    "setup.arbRateF",
                    "setup.arbRateR",
                ],
            );

            record_constraint(
                &mut violations,
                &mut has_violation,
                &mut max_margin,
                &mut max_norm_margin,
                collect_violations,
                "static.ride_height_clearance",
                2.0 - metrics.min_ride_height_mm,
                "mm",
                || {
                    format!(
                        "静载压穿底盘离地间隙 (最小离地高 {:.1} mm)",
                        metrics.min_ride_height_mm
                    )
                },
                &[
                    "setup.rodLengthDeltaMmF",
                    "setup.rodLengthDeltaMmR",
                    "setup.torsionRateF",
                    "setup.torsionRateR",
                    "setup.fuelMass",
                ],
            );

            record_constraint(
                &mut violations,
                &mut has_violation,
                &mut max_margin,
                &mut max_norm_margin,
                collect_violations,
                "static.bump_stop_clearance",
                0.5 - metrics.min_bump_gap_mm,
                "mm",
                || {
                    format!(
                        "静平衡已压死缓冲块 (剩余余隙 {:.1} mm)",
                        metrics.min_bump_gap_mm
                    )
                },
                &[
                    "setup.bumpStopGapF",
                    "setup.bumpStopGapR",
                    "setup.torsionRateF",
                    "setup.torsionRateR",
                ],
            );
        }
    }

    if !max_margin.is_finite() {
        max_margin = -1.0;
    }
    if !max_norm_margin.is_finite() {
        max_norm_margin = -1.0;
    }

    Some(PlantPointEval {
        margin: max_margin,
        norm_margin: max_norm_margin,
        violations,
        base_cache: out_cache,
    })
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn scan_plant_parameter_slice(
    base: &PhysicsInputV1,
    range: &ParameterRangeSpecV1,
    base_cache: &PlantBaseCache,
    cancel: Option<&AtomicBool>,
) -> Option<ParameterFeasibilitySliceV1> {
    if is_cancelled(cancel) {
        return None;
    }

    let lo = range.min;
    let hi = range.max;
    let current_opt = get_parameter_value(base, &range.path);
    let fallback_approach = current_opt
        .filter(|v| v.is_finite())
        .or_else(|| {
            if lo.is_finite() && hi.is_finite() {
                Some(0.5 * (lo + hi))
            } else if lo.is_finite() {
                Some(lo)
            } else if hi.is_finite() {
                Some(hi)
            } else {
                None
            }
        })
        .unwrap_or(0.0);

    if !lo.is_finite() || !hi.is_finite() || hi < lo {
        return Some(ParameterFeasibilitySliceV1 {
            path: range.path.clone(),
            intervals: Vec::new(),
            best_approach_value: fallback_approach,
            min_violation_margin: 1.0,
        });
    }

    let mask = plant_path_dependency_mask(&range.path);
    let Some(current) = current_opt else {
        return Some(ParameterFeasibilitySliceV1 {
            path: range.path.clone(),
            intervals: Vec::new(),
            best_approach_value: scalar::clamp(fallback_approach, lo, hi),
            min_violation_margin: 1.0,
        });
    };
    if mask == 0 {
        return Some(ParameterFeasibilitySliceV1 {
            path: range.path.clone(),
            intervals: Vec::new(),
            best_approach_value: scalar::clamp(fallback_approach, lo, hi),
            min_violation_margin: 1.0,
        });
    }

    let geom_change = plant_geometry_change_kind(&range.path, mask);

    if (hi - lo).abs() <= 1e-12 {
        if is_cancelled(cancel) {
            return None;
        }
        let mut probe = base.clone();
        let _ = set_parameter_value(&mut probe, &range.path, lo);
        let mut ws = base_cache.base_static_warm;
        let ev = evaluate_point_plant(
            &probe,
            mask,
            Some(base_cache),
            geom_change,
            false,
            false,
            Some(&mut ws),
            cancel,
        )?;
        let ok = ev.margin.is_finite() && ev.margin <= 0.0;
        return Some(ParameterFeasibilitySliceV1 {
            path: range.path.clone(),
            intervals: if ok { vec![[lo, hi]] } else { Vec::new() },
            best_approach_value: lo,
            min_violation_margin: if ok {
                0.0
            } else if ev.margin.is_finite() {
                ev.margin
            } else {
                1.0
            },
        });
    }

    let mut xs = Vec::with_capacity(COARSE_POINTS + 1);
    for i in 0..COARSE_POINTS {
        let frac = i as Scalar / (COARSE_POINTS - 1) as Scalar;
        let x = if i == COARSE_POINTS - 1 {
            hi
        } else {
            lo + (hi - lo) * frac
        };
        xs.push(x);
    }
    let tol = 1e-12 * scalar::js_max(1.0, hi - lo);
    let mut current_idx_opt = None;
    if current.is_finite() && current >= lo - tol && current <= hi + tol {
        let clamped = scalar::clamp(current, lo, hi);
        if let Some(pos) = xs.iter().position(|&v| (v - clamped).abs() <= tol) {
            xs[pos] = clamped;
            current_idx_opt = Some(pos);
        } else {
            let ins = xs.partition_point(|&v| v < clamped);
            xs.insert(ins, clamped);
            current_idx_opt = Some(ins);
        }
    }

    let n = xs.len();
    let mut gs = vec![0.0; n];
    let mut ngs = vec![0.0; n];
    let mut warms = vec![FlatStaticWarmStart::empty(); n];
    let mut probe = base.clone();

    let pivot_idx = current_idx_opt.unwrap_or_else(|| {
        if !current.is_finite() {
            n / 2
        } else if current <= lo {
            0
        } else if current >= hi {
            n - 1
        } else {
            n / 2
        }
    });

    {
        if is_cancelled(cancel) {
            return None;
        }
        let _ = set_parameter_value(&mut probe, &range.path, xs[pivot_idx]);
        let mut ws = if current_idx_opt == Some(pivot_idx) {
            base_cache.base_static_warm
        } else {
            FlatStaticWarmStart::empty()
        };
        let ev = evaluate_point_plant(
            &probe,
            mask,
            Some(base_cache),
            geom_change,
            false,
            false,
            Some(&mut ws),
            cancel,
        )?;
        gs[pivot_idx] = ev.margin;
        ngs[pivot_idx] = ev.norm_margin;
        warms[pivot_idx] = ws;
    }

    let mut found_feasible = gs[pivot_idx].is_finite() && gs[pivot_idx] <= 0.0;

    let mut running_warm = warms[pivot_idx];
    for i in (pivot_idx + 1)..n {
        if is_cancelled(cancel) {
            return None;
        }
        let _ = set_parameter_value(&mut probe, &range.path, xs[i]);
        let ev = evaluate_point_plant(
            &probe,
            mask,
            Some(base_cache),
            geom_change,
            false,
            found_feasible,
            Some(&mut running_warm),
            cancel,
        )?;
        gs[i] = ev.margin;
        ngs[i] = ev.norm_margin;
        warms[i] = running_warm;
        if ev.margin.is_finite() && ev.margin <= 0.0 {
            found_feasible = true;
        }
    }

    let mut running_warm_lo = warms[pivot_idx];
    for i in (0..pivot_idx).rev() {
        if is_cancelled(cancel) {
            return None;
        }
        let _ = set_parameter_value(&mut probe, &range.path, xs[i]);
        let ev = evaluate_point_plant(
            &probe,
            mask,
            Some(base_cache),
            geom_change,
            false,
            found_feasible,
            Some(&mut running_warm_lo),
            cancel,
        )?;
        gs[i] = ev.margin;
        ngs[i] = ev.norm_margin;
        warms[i] = running_warm_lo;
        if ev.margin.is_finite() && ev.margin <= 0.0 {
            found_feasible = true;
        }
    }

    let mut eval_at = |x: Scalar,
                       early_exit: bool,
                       ws: &mut FlatStaticWarmStart|
     -> Option<(Scalar, Scalar)> {
        if is_cancelled(cancel) {
            return None;
        }
        let _ = set_parameter_value(&mut probe, &range.path, x);
        let ev = evaluate_point_plant(
            &probe,
            mask,
            Some(base_cache),
            geom_change,
            false,
            early_exit,
            Some(ws),
            cancel,
        )?;
        Some((ev.margin, ev.norm_margin))
    };

    let mut raw_intervals: Vec<[Scalar; 2]> = Vec::new();
    let mut in_feasible = gs[0].is_finite() && gs[0] <= 0.0;
    let mut current_lo = lo;

    for i in 0..(n - 1) {
        if is_cancelled(cancel) {
            return None;
        }
        let f0 = gs[i].is_finite() && gs[i] <= 0.0;
        let f1 = gs[i + 1].is_finite() && gs[i + 1] <= 0.0;
        if f0 != f1 {
            let mut a = xs[i];
            let mut b = xs[i + 1];
            let a_ok = f0;
            let mut ws = if a_ok { warms[i] } else { warms[i + 1] };
            for _ in 0..BISECT_STEPS {
                if is_cancelled(cancel) {
                    return None;
                }
                let mid = 0.5 * (a + b);
                let (gm, _) = eval_at(mid, true, &mut ws)?;
                if (gm.is_finite() && gm <= 0.0) == a_ok {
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
        let clamped_cur = if current.is_finite() {
            scalar::clamp(current, lo, hi)
        } else {
            0.5 * (intervals[0][0] + intervals[0][1])
        };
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
        return Some(ParameterFeasibilitySliceV1 {
            path: range.path.clone(),
            intervals,
            best_approach_value: best_val,
            min_violation_margin: 0.0,
        });
    }

    let target_ref = if current.is_finite() {
        scalar::clamp(current, lo, hi)
    } else {
        0.5 * (lo + hi)
    };
    let mut best_idx = 0_usize;
    let mut best_ng = ngs[0];
    let mut best_g = gs[0];
    for idx in 1..n {
        let better = ngs[idx] < best_ng - 1e-12;
        let tie_closer = (ngs[idx] - best_ng).abs() <= 1e-12
            && (xs[idx] - target_ref).abs() < (xs[best_idx] - target_ref).abs();
        if better || tie_closer {
            best_ng = ngs[idx];
            best_g = gs[idx];
            best_idx = idx;
        }
    }
    let left_idx_start = best_idx.saturating_sub(1);
    let right_idx_start = (best_idx + 1).min(n - 1);
    let mut left = xs[left_idx_start];
    let mut right = xs[right_idx_start];
    let mut best_x = xs[best_idx];
    let mut best_ws = warms[best_idx];
    let mut ws = best_ws;
    let mut flat_steps = 0_usize;
    for _ in 0..TERNARY_STEPS {
        if is_cancelled(cancel) {
            return None;
        }
        let m1 = left + (right - left) / 3.0;
        let m2 = right - (right - left) / 3.0;
        let (g1, ng1) = eval_at(m1, false, &mut ws)?;
        let ws1 = ws;
        let (g2, ng2) = eval_at(m2, false, &mut ws)?;
        let ws2 = ws;
        if ng1 < best_ng - 1e-12 || (g1.is_finite() && g1 <= 0.0 && best_g > 0.0) {
            best_ng = ng1;
            best_g = g1;
            best_x = m1;
            best_ws = ws1;
        }
        if ng2 < best_ng - 1e-12 || (g2.is_finite() && g2 <= 0.0 && best_g > 0.0) {
            best_ng = ng2;
            best_g = g2;
            best_x = m2;
            best_ws = ws2;
        }
        if best_g.is_finite() && best_g <= 0.0 {
            break;
        }
        if (ng1 - ng2).abs() <= 1e-12 {
            flat_steps += 1;
            if flat_steps >= 3 && (ng1 - best_ng).abs() <= 1e-12 {
                break;
            }
            left = m1;
            right = m2;
        } else if ng1 < ng2 {
            flat_steps = 0;
            right = m2;
        } else {
            flat_steps = 0;
            left = m1;
        }
    }

    if best_g.is_finite() && best_g <= 0.0 {
        let mut left_idx = left_idx_start;
        let mut a_lo = xs[left_idx];
        let mut b_lo = best_x;
        let mut ws_lo = best_ws;
        let (mut g_left, _) = eval_at(a_lo, true, &mut ws_lo)?;
        while g_left.is_finite() && g_left <= 0.0 && left_idx > 0 {
            if is_cancelled(cancel) {
                return None;
            }
            b_lo = a_lo;
            left_idx -= 1;
            a_lo = xs[left_idx];
            let (gl, _) = eval_at(a_lo, true, &mut ws_lo)?;
            g_left = gl;
        }
        let iv_lo = if g_left.is_finite() && g_left <= 0.0 {
            a_lo
        } else {
            for _ in 0..POCKET_BISECT_STEPS {
                if is_cancelled(cancel) {
                    return None;
                }
                let mid = 0.5 * (a_lo + b_lo);
                let (gm, _) = eval_at(mid, true, &mut ws_lo)?;
                if gm.is_finite() && gm <= 0.0 {
                    b_lo = mid;
                } else {
                    a_lo = mid;
                }
            }
            b_lo
        };

        let mut right_idx = right_idx_start;
        let mut a_hi = best_x;
        let mut b_hi = xs[right_idx];
        let mut ws_hi = best_ws;
        let (mut g_right, _) = eval_at(b_hi, true, &mut ws_hi)?;
        while g_right.is_finite() && g_right <= 0.0 && right_idx + 1 < n {
            if is_cancelled(cancel) {
                return None;
            }
            a_hi = b_hi;
            right_idx += 1;
            b_hi = xs[right_idx];
            let (gr, _) = eval_at(b_hi, true, &mut ws_hi)?;
            g_right = gr;
        }
        let iv_hi = if g_right.is_finite() && g_right <= 0.0 {
            b_hi
        } else {
            for _ in 0..POCKET_BISECT_STEPS {
                if is_cancelled(cancel) {
                    return None;
                }
                let mid = 0.5 * (a_hi + b_hi);
                let (gm, _) = eval_at(mid, true, &mut ws_hi)?;
                if gm.is_finite() && gm <= 0.0 {
                    a_hi = mid;
                } else {
                    b_hi = mid;
                }
            }
            a_hi
        };

        let iv_lo_c = scalar::clamp(iv_lo, lo, hi);
        let iv_hi_c = scalar::clamp(iv_hi, iv_lo_c, hi);
        return Some(ParameterFeasibilitySliceV1 {
            path: range.path.clone(),
            intervals: vec![[iv_lo_c, iv_hi_c]],
            best_approach_value: scalar::clamp(best_x, iv_lo_c, iv_hi_c),
            min_violation_margin: 0.0,
        });
    }

    Some(ParameterFeasibilitySliceV1 {
        path: range.path.clone(),
        intervals: Vec::new(),
        best_approach_value: if best_x.is_finite() {
            scalar::clamp(best_x, lo, hi)
        } else {
            scalar::clamp(target_ref, lo, hi)
        },
        min_violation_margin: if best_g.is_finite() { best_g } else { 1.0 },
    })
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
#[must_use]
pub fn evaluate_plant_feasibility_only(
    input: &PhysicsInputV1,
) -> (bool, Vec<ConstraintViolationV1>) {
    let plant_input = normalize_plant_input(input);
    match evaluate_point_plant(
        &plant_input,
        PLANT_CONSTRAINTS_MASK,
        None,
        GeometryChangeKind::FullRebuild,
        true,
        false,
        None,
        None,
    ) {
        Some(ev) => {
            let feasible = ev.violations.is_empty();
            (feasible, ev.violations)
        }
        None => (false, Vec::new()),
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
#[must_use]
pub fn evaluate_plant_feasibility_cancellable(
    request: &FeasibilityEvalRequest,
    cancel: Option<&AtomicBool>,
) -> Option<FeasibilityReportV1> {
    if is_cancelled(cancel) {
        return None;
    }
    let plant_input = normalize_plant_input(&request.input);
    let base_eval = evaluate_point_plant(
        &plant_input,
        PLANT_CONSTRAINTS_MASK,
        None,
        GeometryChangeKind::FullRebuild,
        true,
        false,
        None,
        cancel,
    )?;
    if is_cancelled(cancel) {
        return None;
    }
    let feasible = base_eval.violations.is_empty();
    let base_cache = base_eval.base_cache;
    let mut slices = Vec::with_capacity(request.parameter_ranges.len());
    for range in &request.parameter_ranges {
        if is_cancelled(cancel) {
            return None;
        }
        let slice = scan_plant_parameter_slice(&plant_input, range, &base_cache, cancel)?;
        slices.push(slice);
    }
    if is_cancelled(cancel) {
        return None;
    }
    Some(FeasibilityReportV1 {
        feasible,
        violations: base_eval.violations,
        slices,
    })
}

#[cfg(feature = "rayon")]
fn plant_feasibility_pool() -> Option<&'static rayon::ThreadPool> {
    static POOL: std::sync::OnceLock<Option<rayon::ThreadPool>> = std::sync::OnceLock::new();
    POOL.get_or_init(|| {
        let threads = std::thread::available_parallelism().map_or(4, |n| n.get().clamp(1, 8));
        rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .thread_name(|idx| format!("fs01-plant-feas-{idx}"))
            .build()
            .ok()
    })
    .as_ref()
}

#[cfg(feature = "rayon")]
#[must_use]
pub fn evaluate_plant_feasibility_parallel(
    request: &FeasibilityEvalRequest,
    cancel: Option<&AtomicBool>,
) -> Option<FeasibilityReportV1> {
    use rayon::prelude::*;

    if is_cancelled(cancel) {
        return None;
    }
    if request.parameter_ranges.len() <= 1 {
        return evaluate_plant_feasibility_cancellable(request, cancel);
    }
    let plant_input = normalize_plant_input(&request.input);
    let base_eval = evaluate_point_plant(
        &plant_input,
        PLANT_CONSTRAINTS_MASK,
        None,
        GeometryChangeKind::FullRebuild,
        true,
        false,
        None,
        cancel,
    )?;
    if is_cancelled(cancel) {
        return None;
    }
    let feasible = base_eval.violations.is_empty();
    let base_cache = base_eval.base_cache;
    let run_slices = || -> Option<Vec<ParameterFeasibilitySliceV1>> {
        let raw: Vec<Option<ParameterFeasibilitySliceV1>> = request
            .parameter_ranges
            .par_iter()
            .map(|range| scan_plant_parameter_slice(&plant_input, range, &base_cache, cancel))
            .collect();
        if is_cancelled(cancel) {
            return None;
        }
        raw.into_iter().collect()
    };
    let slices = match plant_feasibility_pool() {
        Some(pool) => pool.install(run_slices),
        None => run_slices(),
    }?;
    if is_cancelled(cancel) {
        return None;
    }
    Some(FeasibilityReportV1 {
        feasible,
        violations: base_eval.violations,
        slices,
    })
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
                    max: DEFAULT_SURFACE_GRIP,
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

    #[test]
    fn wheelbase_non_positive_emits_explicit_violation_and_infeasible() {
        let mut bad = PhysicsInputV1::default();
        for p in [
            &mut bad.vehicle.rear_suspension.lower_front_inner,
            &mut bad.vehicle.rear_suspension.lower_rear_inner,
            &mut bad.vehicle.rear_suspension.upper_front_inner,
            &mut bad.vehicle.rear_suspension.upper_rear_inner,
            &mut bad.vehicle.rear_suspension.tie_rod_inner,
        ] {
            p[0] += 3.5;
        }
        bad.vehicle.rear_suspension.cartridge.box_x += 3.5;
        let (ok, violations) = evaluate_feasibility_only(&bad);
        assert!(!ok, "non-positive wheelbase must never be feasible");
        assert!(
            violations
                .iter()
                .any(|v| (v.id == "susp.chassis_dimensions" || v.id == "susp.assembly_closure")
                    && v.margin > 0.0),
            "expected chassis_dimensions or assembly_closure violation, got {:?}",
            violations
        );
    }

    #[test]
    fn unrelated_basic_physics_failure_blocks_false_green_trim_slices() {
        let mut broken = PhysicsInputV1::default();
        broken.setup.torsion_rate_f = 0.0;
        let req = FeasibilityEvalRequest {
            input: broken,
            parameter_ranges: vec![
                ParameterRangeSpecV1 {
                    path: "boundary.targetLatG".to_string(),
                    min: -4.5,
                    max: 4.5,
                },
                ParameterRangeSpecV1 {
                    path: "boundary.speedKph".to_string(),
                    min: 0.0,
                    max: 330.0,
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
        assert!(
            report.slices[0].intervals.is_empty() && report.slices[0].min_violation_margin > 0.0,
            "targetLatG must not report false green when basic_physics_ok is false: {:?}",
            report.slices[0]
        );
        assert!(
            report.slices[1].intervals.is_empty() && report.slices[1].min_violation_margin > 0.0,
            "speedKph must not report false green when basic_physics_ok is false: {:?}",
            report.slices[1]
        );
        assert_eq!(report.slices[2].intervals, vec![[500.0, 8000.0]]);
    }

    #[test]
    fn narrow_pocket_and_current_point_yield_non_empty_refined_intervals() {
        let default_input = PhysicsInputV1::default();
        let current_rod = default_input.vehicle.front_suspension.rod_length;
        let req_current = FeasibilityEvalRequest {
            input: default_input.clone(),
            parameter_ranges: vec![ParameterRangeSpecV1 {
                path: "vehicle.frontSuspension.rodLength".to_string(),
                min: 0.05,
                max: 20.0,
            }],
        };
        let report_current = evaluate_feasibility_and_slices(&req_current);
        assert!(report_current.feasible);
        let slice_cur = &report_current.slices[0];
        assert!(
            slice_cur
                .intervals
                .iter()
                .any(|&[lo, hi]| current_rod >= lo && current_rod <= hi),
            "slice must include feasible current point {current_rod}: {:?}",
            slice_cur
        );

        let mut off_rod = default_input;
        off_rod.vehicle.front_suspension.rod_length = 0.05;
        let req_ternary = FeasibilityEvalRequest {
            input: off_rod,
            parameter_ranges: vec![ParameterRangeSpecV1 {
                path: "vehicle.frontSuspension.rodLength".to_string(),
                min: 0.05,
                max: 20.0,
            }],
        };
        let report_ternary = evaluate_feasibility_and_slices(&req_ternary);
        assert!(!report_ternary.feasible);
        let slice_t = &report_ternary.slices[0];
        assert!(
            !slice_t.intervals.is_empty() && slice_t.min_violation_margin == 0.0,
            "ternary search finding feasible pocket must return non-empty interval: {:?}",
            slice_t
        );
        let [lo, hi] = slice_t.intervals[0];
        assert!(lo >= 0.05 && hi <= 20.0 && lo <= current_rod && current_rod <= hi);
    }

    #[test]
    fn unknown_path_cruise_reason_unary_isolation_and_dependency_masks_work() {
        let base = PhysicsInputV1::default();
        let unknown_req = FeasibilityEvalRequest {
            input: base.clone(),
            parameter_ranges: vec![ParameterRangeSpecV1 {
                path: "setup.doesNotExist".to_string(),
                min: 0.0,
                max: 10.0,
            }],
        };
        let unknown_report = evaluate_feasibility_and_slices(&unknown_req);
        assert!(unknown_report.slices[0].intervals.is_empty());
        assert!(unknown_report.slices[0].min_violation_margin > 0.0);

        let mut low_grip_cruise = base.clone();
        low_grip_cruise.boundary.speed_kph = 260.0;
        low_grip_cruise.boundary.target_lat_g = 0.0;
        low_grip_cruise.boundary.speed_hold = true;
        low_grip_cruise.boundary.surface_grip = 0.06;
        low_grip_cruise.vehicle.max_drive_torque = 12000.0;
        let (ok, viols) = evaluate_feasibility_only(&low_grip_cruise);
        assert!(!ok);
        assert!(
            viols.iter().any(|v| v.id == "trim.cruise_traction_envelope"),
            "expected trim.cruise_traction_envelope, got {:?}",
            viols
        );

        let mut bad_rear_damp = base;
        bad_rear_damp.setup.damper_rate_r = -10.0;
        let damp_req = FeasibilityEvalRequest {
            input: bad_rear_damp,
            parameter_ranges: vec![
                ParameterRangeSpecV1 {
                    path: "setup.damperRateF".to_string(),
                    min: 0.0,
                    max: 8000.0,
                },
                ParameterRangeSpecV1 {
                    path: "setup.damperRateR".to_string(),
                    min: 0.0,
                    max: 8000.0,
                },
            ],
        };
        let damp_report = evaluate_feasibility_and_slices(&damp_req);
        assert!(!damp_report.feasible);
        assert_eq!(damp_report.slices[0].intervals, vec![[0.0, 8000.0]]);
        assert_eq!(damp_report.slices[1].intervals, vec![[0.0, 8000.0]]);

        assert_ne!(
            path_dependency_mask("setup.camberShimDegF") & (MASK_STATIC_EQ | MASK_TRIM),
            0
        );
        assert_ne!(
            path_dependency_mask("setup.tieRodDeltaMmF") & (MASK_STATIC_EQ | MASK_TRIM),
            0
        );
        assert_ne!(
            path_dependency_mask("vehicle.frontSuspension.lowerFrontLen") & MASK_TRIM,
            0
        );
        assert_ne!(
            path_dependency_mask("boundary.surfaceGrip") & (MASK_FRONT_SPRAG | MASK_REAR_SPRAG),
            0
        );
        assert_ne!(
            path_dependency_mask("setup.rodLengthDeltaMmF") & MASK_FRONT_SPRAG,
            0
        );
        assert_ne!(
            path_dependency_mask("setup.tireCompound") & (MASK_FRONT_SPRAG | MASK_REAR_SPRAG),
            0
        );
    }

    #[test]
    fn extreme_wishbone_inclination_triggers_friction_spragging_and_slices_boundary() {
        let mut extreme = PhysicsInputV1::default();
        extreme.boundary.surface_grip = 2.0;
        extreme.setup.tire_compound = crate::config::TireCompound::C5;
        let pose = derive_axle_assembly_pose(
            &extreme.vehicle.front_suspension,
            extreme.vehicle.wheel_radius,
            0.0,
            0.0,
        )
        .expect("default pose");
        let f = &mut extreme.vehicle.front_suspension;
        f.lower_front_inner[1] += 0.075;
        f.lower_rear_inner[1] += 0.075;
        f.upper_front_inner[1] += 0.075;
        f.upper_rear_inner[1] += 0.075;
        f.tie_rod_inner[1] += 0.075;
        let dist = |a: Vec3, b: [Scalar; 3]| {
            scalar::js_hypot3(a.x - b[0], a.y - b[1], a.z - b[2])
        };
        f.lower_front_len = dist(pose.lower_ball_joint_chassis, f.lower_front_inner);
        f.lower_rear_len = dist(pose.lower_ball_joint_chassis, f.lower_rear_inner);
        f.upper_front_len = dist(pose.upper_ball_joint_chassis, f.upper_front_inner);
        f.upper_rear_len = dist(pose.upper_ball_joint_chassis, f.upper_rear_inner);
        f.tie_rod_len = dist(pose.tie_rod_ball_joint_chassis, f.tie_rod_inner);

        let req = FeasibilityEvalRequest {
            input: extreme,
            parameter_ranges: vec![ParameterRangeSpecV1 {
                path: "boundary.surfaceGrip".to_string(),
                min: 0.2,
                max: 2.2,
            }],
        };
        let report = evaluate_feasibility_and_slices(&req);
        assert!(!report.feasible);
        let sprag = report
            .violations
            .iter()
            .find(|v| v.id == "vehicle.frontSuspension.friction_spragging" && v.margin > 0.0)
            .unwrap_or_else(|| {
                panic!(
                    "expected vehicle.frontSuspension.friction_spragging, got {:?}",
                    report.violations
                )
            });
        assert_eq!(sprag.involved_paths[0], "setup.tireCompound");
        assert_eq!(sprag.involved_paths[1], "boundary.surfaceGrip");
        assert_eq!(sprag.involved_paths[2], "setup.rodLengthDeltaMmF");
        assert!(sprag.involved_paths[3].starts_with("vehicle.frontSuspension."));
        let grip_slice = &report.slices[0];
        assert!(
            !grip_slice.intervals.is_empty(),
            "lower grip must remain feasible: {:?}",
            grip_slice
        );
        assert!(
            grip_slice.intervals[0][1] < 1.95,
            "upper grip must be capped by spragging boundary: {:?}",
            grip_slice
        );
    }

    #[test]
    fn low_grip_and_nan_boundary_scalars_block_false_green_trim_slices() {
        let mut low_grip = PhysicsInputV1::default();
        low_grip.boundary.speed_kph = 180.0;
        low_grip.boundary.surface_grip = 0.01;
        let req = FeasibilityEvalRequest {
            input: low_grip,
            parameter_ranges: vec![
                ParameterRangeSpecV1 {
                    path: "boundary.targetLatG".to_string(),
                    min: -3.0,
                    max: 3.0,
                },
                ParameterRangeSpecV1 {
                    path: "setup.aeroLevel".to_string(),
                    min: 0.0,
                    max: 100.0,
                },
            ],
        };
        let report = evaluate_feasibility_and_slices(&req);
        assert!(!report.feasible);
        assert!(report.slices[0].intervals.is_empty() && report.slices[0].min_violation_margin > 0.0);
        assert!(report.slices[1].intervals.is_empty() && report.slices[1].min_violation_margin > 0.0);

        for make_bad in [
            |inp: &mut PhysicsInputV1| inp.boundary.target_lat_g = Scalar::NAN,
            |inp: &mut PhysicsInputV1| inp.boundary.slope_deg = Scalar::NAN,
            |inp: &mut PhysicsInputV1| inp.boundary.bank_deg = Scalar::NAN,
            |inp: &mut PhysicsInputV1| inp.setup.cg_lateral = Scalar::NAN,
        ] {
            let mut bad = PhysicsInputV1::default();
            bad.boundary.speed_kph = 160.0;
            make_bad(&mut bad);
            let (ok, viols) = evaluate_feasibility_only(&bad);
            assert!(!ok, "non-finite scalar must never pass feasibility");
            assert!(!viols.is_empty());
        }

        let nan_slice_req = FeasibilityEvalRequest {
            input: PhysicsInputV1::default(),
            parameter_ranges: vec![
                ParameterRangeSpecV1 {
                    path: "setup.tireCompound".to_string(),
                    min: 0.0,
                    max: 3.0,
                },
                ParameterRangeSpecV1 {
                    path: "setup.torsionRateF".to_string(),
                    min: Scalar::NAN,
                    max: 3000.0,
                },
            ],
        };
        let nan_report = evaluate_feasibility_and_slices(&nan_slice_req);
        assert!(nan_report.slices[0].intervals.is_empty());
        assert!(nan_report.slices[0].best_approach_value.is_finite());
        assert!(nan_report.slices[1].intervals.is_empty());
        assert!(nan_report.slices[1].best_approach_value.is_finite());

        let mut stock_c5 = PhysicsInputV1::default();
        stock_c5.setup.tire_compound = crate::config::TireCompound::C5;
        stock_c5.boundary.surface_grip = DEFAULT_SURFACE_GRIP;
        let (ok_c5, viols_c5) = evaluate_feasibility_only(&stock_c5);
        assert!(ok_c5, "stock F1 C5 at default grip must be feasible: {viols_c5:?}");
        stock_c5.setup.camber_shim_deg_f = -2.0;
        stock_c5.setup.camber_shim_deg_r = -1.2;
        let (ok_c5_camber, viols_c5_camber) = evaluate_feasibility_only(&stock_c5);
        assert!(
            ok_c5_camber,
            "stock F1 C5 with camber shim at default grip must be feasible: {viols_c5_camber:?}"
        );
    }

    fn all_30_hardware_ranges() -> Vec<ParameterRangeSpecV1> {
        let specs: [(&str, Scalar, Scalar); 30] = [
            ("vehicle.dryMass", 580.0, 1000.0),
            ("vehicle.inertiaScale", 0.8, 1.2),
            ("vehicle.wheelRadius", 0.31, 0.39),
            ("vehicle.tireWidthF", 0.24, 0.5),
            ("vehicle.tireWidthR", 0.24, 0.5),
            ("vehicle.maxDriveTorque", 2000.0, 6000.0),
            ("vehicle.maxBrakeTorque", 8000.0, 22000.0),
            ("vehicle.aeroRefClA", 1.0, 6.0),
            ("vehicle.aeroRefCdA", 0.4, 2.0),
            ("setup.fuelMass", 0.0, 110.0),
            ("setup.frontWeightPct", 40.0, 55.0),
            ("setup.cgHeight", 0.15, 0.6),
            ("setup.cgLateral", -0.12, 0.12),
            ("setup.torsionRateF", 500.0, 3600.0),
            ("setup.torsionRateR", 500.0, 3800.0),
            ("setup.damperRateF", 300.0, 10000.0),
            ("setup.damperRateR", 2000.0, 60000.0),
            ("setup.arbRateF", 0.0, 1000.0),
            ("setup.arbRateR", 0.0, 1200.0),
            ("setup.bumpStopGapF", 15.0, 55.0),
            ("setup.bumpStopGapR", 15.0, 55.0),
            ("setup.rodLengthDeltaMmF", -12.0, 12.0),
            ("setup.rodLengthDeltaMmR", -12.0, 12.0),
            ("setup.tieRodDeltaMmF", -8.0, 8.0),
            ("setup.tieRodDeltaMmR", -8.0, 8.0),
            ("setup.camberShimDegF", -5.0, 2.0),
            ("setup.camberShimDegR", -4.0, 2.0),
            ("setup.brakeBias", 48.0, 68.0),
            ("setup.aeroLevel", 0.0, 100.0),
            ("setup.aeroBalance", 38.0, 52.0),
        ];
        specs
            .into_iter()
            .map(|(path, min, max)| ParameterRangeSpecV1 {
                path: path.to_string(),
                min,
                max,
            })
            .collect()
    }

    #[test]
    fn plant_feasibility_and_30_slices_are_invariant_to_boundary_changes() {
        let mut static_input = PhysicsInputV1::default();
        static_input.setup.aero_level = 0.0;
        static_input.setup.brake_bias = 52.0;
        static_input.boundary.speed_kph = 0.0;
        static_input.boundary.target_lat_g = 0.0;
        static_input.boundary.slope_deg = 0.0;
        static_input.boundary.bank_deg = 0.0;
        static_input.boundary.surface_grip = DEFAULT_SURFACE_GRIP;
        static_input.boundary.speed_hold = false;

        let mut high_speed_corner = static_input.clone();
        high_speed_corner.boundary.speed_kph = 200.0;
        high_speed_corner.boundary.target_lat_g = 1.8;
        high_speed_corner.boundary.slope_deg = 12.0;
        high_speed_corner.boundary.bank_deg = -8.0;
        high_speed_corner.boundary.surface_grip = 0.25;
        high_speed_corner.boundary.speed_hold = true;

        let mut nan_boundary = static_input.clone();
        nan_boundary.boundary.speed_kph = Scalar::NAN;
        nan_boundary.boundary.target_lat_g = Scalar::NAN;
        nan_boundary.boundary.slope_deg = Scalar::NAN;
        nan_boundary.boundary.bank_deg = Scalar::NAN;
        nan_boundary.boundary.surface_grip = Scalar::NAN;
        nan_boundary.boundary.speed_hold = true;

        let (ok_static, viols_static) = evaluate_plant_feasibility_only(&static_input);
        let (ok_corner, viols_corner) = evaluate_plant_feasibility_only(&high_speed_corner);
        let (ok_nan, viols_nan) = evaluate_plant_feasibility_only(&nan_boundary);
        assert!(ok_static && viols_static.is_empty());
        assert_eq!((ok_static, viols_static.clone()), (ok_corner, viols_corner));
        assert_eq!((ok_static, viols_static), (ok_nan, viols_nan));

        let ranges = all_30_hardware_ranges();
        assert_eq!(ranges.len(), 30);

        let report_static = evaluate_plant_feasibility_cancellable(
            &FeasibilityEvalRequest {
                input: static_input,
                parameter_ranges: ranges.clone(),
            },
            None,
        )
        .expect("static plant report");
        let report_corner = evaluate_plant_feasibility_cancellable(
            &FeasibilityEvalRequest {
                input: high_speed_corner,
                parameter_ranges: ranges.clone(),
            },
            None,
        )
        .expect("corner plant report");
        let report_nan = evaluate_plant_feasibility_cancellable(
            &FeasibilityEvalRequest {
                input: nan_boundary,
                parameter_ranges: ranges,
            },
            None,
        )
        .expect("nan-boundary plant report");

        assert!(report_static.feasible);
        assert!(report_static.violations.is_empty());
        assert_eq!(report_static.slices.len(), 30);
        for slice in &report_static.slices {
            assert!(!slice.intervals.is_empty(), "empty plant slice for {}", slice.path);
            assert_eq!(slice.min_violation_margin, 0.0);
        }
        assert_eq!(report_static, report_corner);
        assert_eq!(report_static, report_nan);

        let mut bad_hw = PhysicsInputV1::default();
        bad_hw.vehicle.front_suspension.lower_front_len = 0.05;
        bad_hw.boundary.speed_kph = 200.0;
        bad_hw.boundary.target_lat_g = 1.8;
        let (ok_bad, viols_bad) = evaluate_plant_feasibility_only(&bad_hw);
        assert!(!ok_bad);
        assert!(viols_bad
            .iter()
            .any(|v| v.id == "vehicle.frontSuspension.lower_wishbone_closure"));
        for v in &viols_bad {
            assert!(
                !v.involved_paths.iter().any(|p| p.starts_with("boundary.")),
                "plant violation must not reference boundary paths: {v:?}"
            );
        }

        let mut bad_stiff = PhysicsInputV1::default();
        bad_stiff.setup.torsion_rate_f = 0.0;
        let (ok_stiff, viols_stiff) = evaluate_plant_feasibility_only(&bad_stiff);
        assert!(!ok_stiff);
        assert!(viols_stiff
            .iter()
            .any(|v| v.id == "setup.torsion_rate_f_positive"));
        for v in &viols_stiff {
            assert!(
                !v.involved_paths.iter().any(|p| p.starts_with("boundary.")),
                "plant violation must not reference boundary paths: {v:?}"
            );
        }

        let mut shifted_rod = PhysicsInputV1::default();
        shifted_rod.setup.rod_length_delta_mm_f = 2.0;
        shifted_rod.setup.rod_length_delta_mm_r = -1.5;
        let shifted_report = evaluate_plant_feasibility_cancellable(
            &FeasibilityEvalRequest {
                input: shifted_rod,
                parameter_ranges: vec![
                    ParameterRangeSpecV1 {
                        path: "setup.rodLengthDeltaMmF".to_string(),
                        min: -12.0,
                        max: 12.0,
                    },
                    ParameterRangeSpecV1 {
                        path: "setup.rodLengthDeltaMmR".to_string(),
                        min: -12.0,
                        max: 12.0,
                    },
                    ParameterRangeSpecV1 {
                        path: "boundary.speedKph".to_string(),
                        min: 0.0,
                        max: 330.0,
                    },
                ],
            },
            None,
        )
        .expect("shifted rod report");
        assert!(shifted_report.feasible);
        assert!(!shifted_report.slices[0].intervals.is_empty());
        assert!(!shifted_report.slices[1].intervals.is_empty());
        assert!(shifted_report.slices[2].intervals.is_empty());
    }

    #[test]
    fn plant_feasibility_cancellable_honors_atomic_cancel_flag() {
        let req = FeasibilityEvalRequest {
            input: PhysicsInputV1::default(),
            parameter_ranges: all_30_hardware_ranges(),
        };
        let cancelled = AtomicBool::new(true);
        assert!(evaluate_plant_feasibility_cancellable(&req, Some(&cancelled)).is_none());

        let active = AtomicBool::new(false);
        let with_flag = evaluate_plant_feasibility_cancellable(&req, Some(&active))
            .expect("uncancelled evaluation must succeed");
        let without_flag = evaluate_plant_feasibility_cancellable(&req, None)
            .expect("none cancel evaluation must succeed");
        assert_eq!(with_flag, without_flag);

        #[cfg(feature = "rayon")]
        {
            assert!(evaluate_plant_feasibility_parallel(&req, Some(&cancelled)).is_none());
        }
    }

    #[cfg(feature = "rayon")]
    #[test]
    fn plant_feasibility_30_slices_serial_equals_rayon_parallel() {
        let ranges = all_30_hardware_ranges();

        let mut corner_input = PhysicsInputV1::default();
        corner_input.boundary.speed_kph = 200.0;
        corner_input.boundary.target_lat_g = 1.8;
        corner_input.setup.aero_level = 0.0;
        corner_input.setup.brake_bias = 52.0;
        corner_input.setup.rod_length_delta_mm_f = 2.5;
        corner_input.setup.cg_lateral = 0.03;

        let req_feasible = FeasibilityEvalRequest {
            input: corner_input,
            parameter_ranges: ranges.clone(),
        };
        let serial_ok = evaluate_plant_feasibility_cancellable(&req_feasible, None)
            .expect("serial feasible 30 slices");
        let parallel_ok = evaluate_plant_feasibility_parallel(&req_feasible, None)
            .expect("parallel feasible 30 slices");
        assert!(serial_ok.feasible);
        assert_eq!(serial_ok.slices.len(), 30);
        assert_eq!(serial_ok, parallel_ok);

        let mut broken_hw = PhysicsInputV1::default();
        broken_hw.vehicle.front_suspension.lower_front_len = 0.05;
        let req_broken = FeasibilityEvalRequest {
            input: broken_hw,
            parameter_ranges: ranges,
        };
        let serial_broken = evaluate_plant_feasibility_cancellable(&req_broken, None)
            .expect("serial broken 30 slices");
        let parallel_broken = evaluate_plant_feasibility_parallel(&req_broken, None)
            .expect("parallel broken 30 slices");
        assert!(!serial_broken.feasible);
        assert_eq!(serial_broken, parallel_broken);
    }

    #[test]
    fn cached_rod_travel_and_fast_flat_static_match_reference_solvers() {
        let base = normalize_plant_input(&PhysicsInputV1::default());
        let (base_susp, base_derived) =
            suspension_build_from_spec(&base.vehicle, &base.setup).expect("default susp");
        let nominal_design = build_nominal_design_cache(&base_susp);
        let total_w = base.total_mass() * GRAVITY;
        let f_share = base.setup.front_weight_pct / 100.0;
        let n_front = 0.5 * total_w * f_share;
        let n_rear = 0.5 * total_w * (1.0 - f_share);
        let (_, front_travel) = evaluate_corner_travel_with_samples(
            &base_susp.corners[1],
            base.vehicle.wheel_radius,
            n_front,
            base.boundary.surface_grip,
            base.setup.tire_compound,
            base.vehicle.tire_width_f,
            None,
        )
        .expect("front travel");
        let (_, rear_travel) = evaluate_corner_travel_with_samples(
            &base_susp.corners[3],
            base.vehicle.wheel_radius,
            n_rear,
            base.boundary.surface_grip,
            base.setup.tire_compound,
            base.vehicle.tire_width_r,
            None,
        )
        .expect("rear travel");

        let mut warm_f = FlatStaticWarmStart::empty();
        for delta in [-12.0, -6.0, -2.0, 0.0, 2.0, 6.0, 12.0] {
            let mut probe = base.clone();
            probe.setup.rod_length_delta_mm_f = delta;
            let (susp, derived) =
                suspension_build_from_spec(&probe.vehicle, &probe.setup).expect("rod f susp");
            let cached_tm = evaluate_rod_delta_travel_cached(
                &susp.corners[1],
                &front_travel,
                n_front,
                probe.boundary.surface_grip,
                probe.setup.tire_compound,
                probe.vehicle.tire_width_f,
                None,
            )
            .expect("cached front travel");
            let (full_tm, _) = evaluate_corner_travel_with_samples(
                &susp.corners[1],
                probe.vehicle.wheel_radius,
                n_front,
                probe.boundary.surface_grip,
                probe.setup.tire_compound,
                probe.vehicle.tire_width_f,
                None,
            )
            .expect("full front travel");
            assert!((cached_tm.reach_m - full_tm.reach_m).abs() < 1e-12);
            assert!((cached_tm.deadpoint_m - full_tm.deadpoint_m).abs() < 1e-12);
            assert!((cached_tm.jac_m - full_tm.jac_m).abs() < 1e-12);
            assert!((cached_tm.ratio_m - full_tm.ratio_m).abs() < 1e-10);
            assert!((cached_tm.sprag_m - full_tm.sprag_m).abs() < 1e-12);

            let fast = evaluate_flat_static_plant_fast(
                &probe,
                &susp,
                &derived,
                &nominal_design,
                Some(&mut warm_f),
                None,
            )
            .expect("fast static f");
            let dims = dims_from_derived(&probe, &derived);
            let sr = compute_static_with_options(&probe, Some((susp, dims)), None);
            let ref_m = flat_static_metrics_from_reference(&sr);
            assert!((fast.min_raw_load - ref_m.min_raw_load).abs() < 1e-3);
            assert!((fast.min_ride_height_mm - ref_m.min_ride_height_mm).abs() < 1e-5);
            assert!((fast.min_bump_gap_mm - ref_m.min_bump_gap_mm).abs() < 1e-5);
            assert!((fast.force_error - ref_m.force_error).abs() < 1e-3);
        }

        let mut warm_r = FlatStaticWarmStart::empty();
        for delta in [-12.0, -6.0, -2.0, 0.0, 2.0, 6.0, 12.0] {
            let mut probe = base.clone();
            probe.setup.rod_length_delta_mm_r = delta;
            let (susp, derived) =
                suspension_build_from_spec(&probe.vehicle, &probe.setup).expect("rod r susp");
            let cached_tm = evaluate_rod_delta_travel_cached(
                &susp.corners[3],
                &rear_travel,
                n_rear,
                probe.boundary.surface_grip,
                probe.setup.tire_compound,
                probe.vehicle.tire_width_r,
                None,
            )
            .expect("cached rear travel");
            let (full_tm, _) = evaluate_corner_travel_with_samples(
                &susp.corners[3],
                probe.vehicle.wheel_radius,
                n_rear,
                probe.boundary.surface_grip,
                probe.setup.tire_compound,
                probe.vehicle.tire_width_r,
                None,
            )
            .expect("full rear travel");
            assert!((cached_tm.reach_m - full_tm.reach_m).abs() < 1e-12);
            assert!((cached_tm.deadpoint_m - full_tm.deadpoint_m).abs() < 1e-12);
            assert!((cached_tm.jac_m - full_tm.jac_m).abs() < 1e-12);
            assert!((cached_tm.ratio_m - full_tm.ratio_m).abs() < 1e-10);
            assert!((cached_tm.sprag_m - full_tm.sprag_m).abs() < 1e-12);

            let fast = evaluate_flat_static_plant_fast(
                &probe,
                &susp,
                &derived,
                &nominal_design,
                Some(&mut warm_r),
                None,
            )
            .expect("fast static r");
            let dims = dims_from_derived(&probe, &derived);
            let sr = compute_static_with_options(&probe, Some((susp, dims)), None);
            let ref_m = flat_static_metrics_from_reference(&sr);
            assert!((fast.min_raw_load - ref_m.min_raw_load).abs() < 1e-3);
            assert!((fast.min_ride_height_mm - ref_m.min_ride_height_mm).abs() < 1e-5);
            assert!((fast.min_bump_gap_mm - ref_m.min_bump_gap_mm).abs() < 1e-5);
        }

        let mut warm_lat = FlatStaticWarmStart::empty();
        for cg_lat in [-0.12, -0.06, 0.0, 0.06, 0.12] {
            let mut probe = base.clone();
            probe.setup.cg_lateral = cg_lat;
            let fast = evaluate_flat_static_plant_fast(
                &probe,
                &base_susp,
                &base_derived,
                &nominal_design,
                Some(&mut warm_lat),
                None,
            )
            .expect("fast static lat");
            let dims = dims_from_derived(&probe, &base_derived);
            let sr = compute_static_with_options(&probe, Some((base_susp, dims)), None);
            let ref_m = flat_static_metrics_from_reference(&sr);
            assert!((fast.min_raw_load - ref_m.min_raw_load).abs() < 1e-3);
            assert!((fast.min_ride_height_mm - ref_m.min_ride_height_mm).abs() < 1e-5);
            assert!((fast.min_bump_gap_mm - ref_m.min_bump_gap_mm).abs() < 1e-5);
        }
    }

    #[test]
    fn plant_feasibility_evaluates_spragging_at_default_surface_grip_not_unity() {
        let mut candidate: Option<PhysicsInputV1> = None;
        for step in 1..=30 {
            let dy = 0.005 * (step as Scalar);
            let mut probe = PhysicsInputV1::default();
            probe.setup.tire_compound = crate::config::TireCompound::C5;
            let Some(pose) = derive_axle_assembly_pose(
                &probe.vehicle.front_suspension,
                probe.vehicle.wheel_radius,
                0.0,
                0.0,
            ) else {
                continue;
            };
            let f = &mut probe.vehicle.front_suspension;
            f.lower_front_inner[1] += dy;
            f.lower_rear_inner[1] += dy;
            f.upper_front_inner[1] += dy;
            f.upper_rear_inner[1] += dy;
            f.tie_rod_inner[1] += dy;
            let dist = |a: Vec3, b: [Scalar; 3]| scalar::js_hypot3(a.x - b[0], a.y - b[1], a.z - b[2]);
            f.lower_front_len = dist(pose.lower_ball_joint_chassis, f.lower_front_inner);
            f.lower_rear_len = dist(pose.lower_ball_joint_chassis, f.lower_rear_inner);
            f.upper_front_len = dist(pose.upper_ball_joint_chassis, f.upper_front_inner);
            f.upper_rear_len = dist(pose.upper_ball_joint_chassis, f.upper_rear_inner);
            f.tie_rod_len = dist(pose.tie_rod_ball_joint_chassis, f.tie_rod_inner);

            let mut at_unity = probe.clone();
            at_unity.boundary.surface_grip = 1.0;
            let (ok_unity, _) = evaluate_feasibility_only(&at_unity);

            let mut at_default = probe.clone();
            at_default.boundary.surface_grip = DEFAULT_SURFACE_GRIP;
            let (ok_default, viols_default) = evaluate_feasibility_only(&at_default);

            if ok_unity
                && !ok_default
                && viols_default
                    .iter()
                    .any(|v| v.id == "vehicle.frontSuspension.friction_spragging")
            {
                candidate = Some(at_unity);
                break;
            }
        }
        let sample = candidate.expect("must find suspension geometry feasible at mu=1.0 but spragging at DEFAULT_SURFACE_GRIP");
        let (plant_ok, plant_viols) = evaluate_plant_feasibility_only(&sample);
        assert!(
            !plant_ok,
            "evaluate_plant_feasibility_only must use DEFAULT_SURFACE_GRIP (1.75), not 1.0"
        );
        assert!(
            plant_viols
                .iter()
                .any(|v| v.id == "vehicle.frontSuspension.friction_spragging"),
            "expected friction_spragging violation at DEFAULT_SURFACE_GRIP, got {plant_viols:?}"
        );
    }
}
