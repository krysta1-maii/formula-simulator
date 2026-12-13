use crate::config::{
    ActuationMode, AxleMechanismSpecV1, BoundaryConditionV1, DriverModeV1, DriverSpecV1,
    InboardCartridgeSpecV1, PhysicsInputV1, SetupV1, TireCompound, VehicleSpecV1,
};
use crate::driver::{
    DriverRegulatorParams, DRIVER_ACTUATOR_LAG_MAX_S, DRIVER_ACTUATOR_LAG_MIN_S,
    DRIVER_MAX_STEER_RATE_MAX_DEG_S, DRIVER_MAX_STEER_RATE_MIN_DEG_S, DRIVER_PREVIEW_TIME_MAX_S,
    DRIVER_PREVIEW_TIME_MIN_S, DRIVER_SPEED_TIME_CONSTANT_MAX_S, DRIVER_SPEED_TIME_CONSTANT_MIN_S,
    DRIVER_YAW_DAMPING_MAX, DRIVER_YAW_DAMPING_MIN,
};
use crate::curve::{
    AeroDisturbanceChannelV1, CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1,
    DecoupledGripChannelV1, DriverInputChannelV1, ExcitationDomain, ExcitationFunctionsV1,
    PiecewiseCurveV1, RoadHeightChannelV1, WheelDispatchMode, MAX_CURVE_KEYFRAMES,
    MAX_SEGMENT_CYCLES, MAX_SEGMENT_FREQ,
};
use crate::feasibility::{
    FeasibilityEvalRequest, FeasibilityReportV1, ParameterRangeSpecV1,
};
use crate::json_lite::{obj_get, JVal, JsonWriter};
use crate::trim::TrimResult;
use crate::{Axle, Scalar};
use std::{borrow::ToOwned, format, string::String, vec::Vec};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize))]
pub enum WireErrorCode {
    #[cfg_attr(feature = "std", serde(rename = "E_BAD_CONFIG"))]
    BadConfig,
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize))]
pub struct WireError {
    pub code: WireErrorCode,
    pub path: String,
    pub message: String,
}

impl WireError {
    #[must_use]
    pub fn bad_config(path: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: WireErrorCode::BadConfig,
            path: path.into(),
            message: message.into(),
        }
    }
}

fn field_path(prefix: &str, key: &str) -> String {
    if prefix.is_empty() {
        key.to_owned()
    } else {
        format!("{prefix}.{key}")
    }
}

fn require_object<'a>(val: &'a JVal, path: &str) -> Result<&'a [(String, JVal)], WireError> {
    let obj = val
        .as_object()
        .ok_or_else(|| WireError::bad_config(path, "expected JSON object"))?;
    for (k, _) in obj {
        if matches!(k.as_str(), "__proto__" | "constructor" | "prototype") {
            return Err(WireError::bad_config(
                field_path(path, k),
                "forbidden key",
            ));
        }
    }
    Ok(obj)
}

fn check_allowed_keys(
    obj: &[(String, JVal)],
    allowed: &[&str],
    path: &str,
) -> Result<(), WireError> {
    for (k, _) in obj {
        if !allowed.contains(&k.as_str()) {
            return Err(WireError::bad_config(
                field_path(path, k),
                "unknown field",
            ));
        }
    }
    Ok(())
}

fn check_required_keys(
    obj: &[(String, JVal)],
    required: &[&str],
    path: &str,
) -> Result<(), WireError> {
    for &key in required {
        if obj_get(obj, key).is_none() {
            return Err(WireError::bad_config(
                field_path(path, key),
                "missing required field",
            ));
        }
    }
    Ok(())
}

fn parse_finite(val: &JVal, path: &str) -> Result<Scalar, WireError> {
    val.as_f64()
        .filter(|v| v.is_finite())
        .ok_or_else(|| WireError::bad_config(path, "finite number required"))
}

fn parse_finite_min(val: &JVal, path: &str, min: Scalar) -> Result<Scalar, WireError> {
    let n = parse_finite(val, path)?;
    if n < min {
        return Err(WireError::bad_config(
            path,
            format!("number must be >= {min}"),
        ));
    }
    Ok(n)
}

fn parse_finite_range(
    val: &JVal,
    path: &str,
    min: Scalar,
    max: Scalar,
) -> Result<Scalar, WireError> {
    let n = parse_finite(val, path)?;
    if n < min || n > max {
        return Err(WireError::bad_config(
            path,
            format!("number must be within [{min}, {max}]"),
        ));
    }
    Ok(n)
}

fn parse_positive_finite(val: &JVal, path: &str) -> Result<Scalar, WireError> {
    let n = parse_finite(val, path)?;
    if n <= 0.0 {
        return Err(WireError::bad_config(
            path,
            "strictly positive finite number required",
        ));
    }
    Ok(n)
}

fn parse_vec3(val: &JVal, path: &str) -> Result<[Scalar; 3], WireError> {
    let arr = val
        .as_array()
        .ok_or_else(|| WireError::bad_config(path, "3-element numeric array required"))?;
    if arr.len() != 3 {
        return Err(WireError::bad_config(
            path,
            "3-element numeric array required",
        ));
    }
    Ok([
        parse_finite(&arr[0], &format!("{path}[0]"))?,
        parse_finite(&arr[1], &format!("{path}[1]"))?,
        parse_finite(&arr[2], &format!("{path}[2]"))?,
    ])
}

const CARTRIDGE_KEYS: &[&str] = &["boxX", "boxY", "boxZ", "actuationMode"];

fn parse_cartridge_inner(
    val: &JVal,
    default: InboardCartridgeSpecV1,
    path: &str,
    strict_required: bool,
) -> Result<InboardCartridgeSpecV1, WireError> {
    let obj = require_object(val, path)?;
    check_allowed_keys(obj, CARTRIDGE_KEYS, path)?;
    if strict_required {
        check_required_keys(obj, CARTRIDGE_KEYS, path)?;
    }
    let mut out = default;
    if let Some(v) = obj_get(obj, "boxX") {
        out.box_x = parse_finite(v, &field_path(path, "boxX"))?;
    }
    if let Some(v) = obj_get(obj, "boxY") {
        out.box_y = parse_finite(v, &field_path(path, "boxY"))?;
    }
    if let Some(v) = obj_get(obj, "boxZ") {
        out.box_z = parse_finite_min(v, &field_path(path, "boxZ"), 0.0)?;
    }
    if let Some(v) = obj_get(obj, "actuationMode") {
        let s = v
            .as_str()
            .ok_or_else(|| WireError::bad_config(field_path(path, "actuationMode"), "string required"))?;
        out.actuation_mode = ActuationMode::from_str(s).ok_or_else(|| {
            WireError::bad_config(field_path(path, "actuationMode"), "unknown actuationMode")
        })?;
    }
    Ok(out)
}

const AXLE_KEYS: &[&str] = &[
    "lowerFrontInner",
    "lowerRearInner",
    "upperFrontInner",
    "upperRearInner",
    "tieRodInner",
    "lowerFrontLen",
    "lowerRearLen",
    "upperFrontLen",
    "upperRearLen",
    "tieRodLen",
    "lowerBallJoint",
    "upperBallJoint",
    "tieRodBallJoint",
    "rodOuterMount",
    "rodLength",
    "cartridge",
];

fn parse_axle_inner(
    val: &JVal,
    default: AxleMechanismSpecV1,
    path: &str,
    strict_required: bool,
) -> Result<AxleMechanismSpecV1, WireError> {
    let obj = require_object(val, path)?;
    check_allowed_keys(obj, AXLE_KEYS, path)?;
    if strict_required {
        check_required_keys(obj, AXLE_KEYS, path)?;
    }
    let mut out = default;
    if let Some(v) = obj_get(obj, "lowerFrontInner") {
        out.lower_front_inner = parse_vec3(v, &field_path(path, "lowerFrontInner"))?;
    }
    if let Some(v) = obj_get(obj, "lowerRearInner") {
        out.lower_rear_inner = parse_vec3(v, &field_path(path, "lowerRearInner"))?;
    }
    if let Some(v) = obj_get(obj, "upperFrontInner") {
        out.upper_front_inner = parse_vec3(v, &field_path(path, "upperFrontInner"))?;
    }
    if let Some(v) = obj_get(obj, "upperRearInner") {
        out.upper_rear_inner = parse_vec3(v, &field_path(path, "upperRearInner"))?;
    }
    if let Some(v) = obj_get(obj, "tieRodInner") {
        out.tie_rod_inner = parse_vec3(v, &field_path(path, "tieRodInner"))?;
    }
    if let Some(v) = obj_get(obj, "lowerFrontLen") {
        out.lower_front_len = parse_positive_finite(v, &field_path(path, "lowerFrontLen"))?;
    }
    if let Some(v) = obj_get(obj, "lowerRearLen") {
        out.lower_rear_len = parse_positive_finite(v, &field_path(path, "lowerRearLen"))?;
    }
    if let Some(v) = obj_get(obj, "upperFrontLen") {
        out.upper_front_len = parse_positive_finite(v, &field_path(path, "upperFrontLen"))?;
    }
    if let Some(v) = obj_get(obj, "upperRearLen") {
        out.upper_rear_len = parse_positive_finite(v, &field_path(path, "upperRearLen"))?;
    }
    if let Some(v) = obj_get(obj, "tieRodLen") {
        out.tie_rod_len = parse_positive_finite(v, &field_path(path, "tieRodLen"))?;
    }
    if let Some(v) = obj_get(obj, "lowerBallJoint") {
        out.lower_ball_joint = parse_vec3(v, &field_path(path, "lowerBallJoint"))?;
    }
    if let Some(v) = obj_get(obj, "upperBallJoint") {
        out.upper_ball_joint = parse_vec3(v, &field_path(path, "upperBallJoint"))?;
    }
    if let Some(v) = obj_get(obj, "tieRodBallJoint") {
        out.tie_rod_ball_joint = parse_vec3(v, &field_path(path, "tieRodBallJoint"))?;
    }
    if let Some(v) = obj_get(obj, "rodOuterMount") {
        out.rod_outer_mount = parse_vec3(v, &field_path(path, "rodOuterMount"))?;
    }
    if let Some(v) = obj_get(obj, "rodLength") {
        out.rod_length = parse_positive_finite(v, &field_path(path, "rodLength"))?;
    }
    if let Some(v) = obj_get(obj, "cartridge") {
        out.cartridge =
            parse_cartridge_inner(v, out.cartridge, &field_path(path, "cartridge"), strict_required)?;
    }
    Ok(out)
}

const VEHICLE_KEYS: &[&str] = &[
    "dryMass",
    "inertiaScale",
    "wheelRadius",
    "tireWidthF",
    "tireWidthR",
    "maxDriveTorque",
    "maxBrakeTorque",
    "aeroRefClA",
    "aeroRefCdA",
    "frontSuspension",
    "rearSuspension",
];

fn parse_vehicle_inner(
    val: &JVal,
    path: &str,
    strict_required: bool,
) -> Result<VehicleSpecV1, WireError> {
    let obj = require_object(val, path)?;
    check_allowed_keys(obj, VEHICLE_KEYS, path)?;
    if strict_required {
        check_required_keys(obj, VEHICLE_KEYS, path)?;
    }
    let mut out = VehicleSpecV1::f1_2026_default();
    if let Some(v) = obj_get(obj, "dryMass") {
        out.dry_mass = parse_positive_finite(v, &field_path(path, "dryMass"))?;
    }
    if let Some(v) = obj_get(obj, "inertiaScale") {
        out.inertia_scale = parse_positive_finite(v, &field_path(path, "inertiaScale"))?;
    }
    if let Some(v) = obj_get(obj, "wheelRadius") {
        out.wheel_radius = parse_positive_finite(v, &field_path(path, "wheelRadius"))?;
    }
    if let Some(v) = obj_get(obj, "tireWidthF") {
        out.tire_width_f = parse_positive_finite(v, &field_path(path, "tireWidthF"))?;
    }
    if let Some(v) = obj_get(obj, "tireWidthR") {
        out.tire_width_r = parse_positive_finite(v, &field_path(path, "tireWidthR"))?;
    }
    if let Some(v) = obj_get(obj, "maxDriveTorque") {
        out.max_drive_torque = parse_finite_min(v, &field_path(path, "maxDriveTorque"), 0.0)?;
    }
    if let Some(v) = obj_get(obj, "maxBrakeTorque") {
        out.max_brake_torque = parse_finite_min(v, &field_path(path, "maxBrakeTorque"), 0.0)?;
    }
    if let Some(v) = obj_get(obj, "aeroRefClA") {
        out.aero_ref_cl_a = parse_finite_min(v, &field_path(path, "aeroRefClA"), 0.0)?;
    }
    if let Some(v) = obj_get(obj, "aeroRefCdA") {
        out.aero_ref_cd_a = parse_finite_min(v, &field_path(path, "aeroRefCdA"), 0.0)?;
    }
    if let Some(v) = obj_get(obj, "frontSuspension") {
        out.front_suspension = parse_axle_inner(
            v,
            out.front_suspension,
            &field_path(path, "frontSuspension"),
            strict_required,
        )?;
    }
    if let Some(v) = obj_get(obj, "rearSuspension") {
        out.rear_suspension = parse_axle_inner(
            v,
            out.rear_suspension,
            &field_path(path, "rearSuspension"),
            strict_required,
        )?;
    }
    Ok(out)
}

const SETUP_KEYS: &[&str] = &[
    "fuelMass",
    "frontWeightPct",
    "cgHeight",
    "cgLateral",
    "torsionRateF",
    "torsionRateR",
    "damperRateF",
    "damperRateR",
    "arbRateF",
    "arbRateR",
    "bumpStopGapF",
    "bumpStopGapR",
    "rodLengthDeltaMmF",
    "rodLengthDeltaMmR",
    "tieRodDeltaMmF",
    "tieRodDeltaMmR",
    "camberShimDegF",
    "camberShimDegR",
    "tireCompound",
    "brakeBias",
    "aeroLevel",
    "aeroBalance",
];

fn parse_setup_inner(
    val: &JVal,
    path: &str,
    strict_required: bool,
) -> Result<SetupV1, WireError> {
    let obj = require_object(val, path)?;
    check_allowed_keys(obj, SETUP_KEYS, path)?;
    if strict_required {
        check_required_keys(obj, SETUP_KEYS, path)?;
    }
    let mut out = SetupV1::f1_2026_default();
    if let Some(v) = obj_get(obj, "fuelMass") {
        out.fuel_mass = parse_finite_min(v, &field_path(path, "fuelMass"), 0.0)?;
    }
    if let Some(v) = obj_get(obj, "frontWeightPct") {
        out.front_weight_pct = parse_finite(v, &field_path(path, "frontWeightPct"))?;
    }
    if let Some(v) = obj_get(obj, "cgHeight") {
        out.cg_height = parse_finite(v, &field_path(path, "cgHeight"))?;
    }
    if let Some(v) = obj_get(obj, "cgLateral") {
        out.cg_lateral = parse_finite(v, &field_path(path, "cgLateral"))?;
    }
    if let Some(v) = obj_get(obj, "torsionRateF") {
        out.torsion_rate_f = parse_finite_min(v, &field_path(path, "torsionRateF"), 0.0)?;
    }
    if let Some(v) = obj_get(obj, "torsionRateR") {
        out.torsion_rate_r = parse_finite_min(v, &field_path(path, "torsionRateR"), 0.0)?;
    }
    if let Some(v) = obj_get(obj, "damperRateF") {
        out.damper_rate_f = parse_finite_min(v, &field_path(path, "damperRateF"), 0.0)?;
    }
    if let Some(v) = obj_get(obj, "damperRateR") {
        out.damper_rate_r = parse_finite_min(v, &field_path(path, "damperRateR"), 0.0)?;
    }
    if let Some(v) = obj_get(obj, "arbRateF") {
        out.arb_rate_f = parse_finite_min(v, &field_path(path, "arbRateF"), 0.0)?;
    }
    if let Some(v) = obj_get(obj, "arbRateR") {
        out.arb_rate_r = parse_finite_min(v, &field_path(path, "arbRateR"), 0.0)?;
    }
    if let Some(v) = obj_get(obj, "bumpStopGapF") {
        out.bump_stop_gap_f = parse_finite_min(v, &field_path(path, "bumpStopGapF"), 0.0)?;
    }
    if let Some(v) = obj_get(obj, "bumpStopGapR") {
        out.bump_stop_gap_r = parse_finite_min(v, &field_path(path, "bumpStopGapR"), 0.0)?;
    }
    if let Some(v) = obj_get(obj, "rodLengthDeltaMmF") {
        out.rod_length_delta_mm_f = parse_finite(v, &field_path(path, "rodLengthDeltaMmF"))?;
    }
    if let Some(v) = obj_get(obj, "rodLengthDeltaMmR") {
        out.rod_length_delta_mm_r = parse_finite(v, &field_path(path, "rodLengthDeltaMmR"))?;
    }
    if let Some(v) = obj_get(obj, "tieRodDeltaMmF") {
        out.tie_rod_delta_mm_f = parse_finite(v, &field_path(path, "tieRodDeltaMmF"))?;
    }
    if let Some(v) = obj_get(obj, "tieRodDeltaMmR") {
        out.tie_rod_delta_mm_r = parse_finite(v, &field_path(path, "tieRodDeltaMmR"))?;
    }
    if let Some(v) = obj_get(obj, "camberShimDegF") {
        out.camber_shim_deg_f = parse_finite(v, &field_path(path, "camberShimDegF"))?;
    }
    if let Some(v) = obj_get(obj, "camberShimDegR") {
        out.camber_shim_deg_r = parse_finite(v, &field_path(path, "camberShimDegR"))?;
    }
    if let Some(v) = obj_get(obj, "tireCompound") {
        let s = v
            .as_str()
            .ok_or_else(|| WireError::bad_config(field_path(path, "tireCompound"), "string required"))?;
        out.tire_compound = TireCompound::from_str(s).ok_or_else(|| {
            WireError::bad_config(field_path(path, "tireCompound"), "unknown tireCompound")
        })?;
    }
    if let Some(v) = obj_get(obj, "brakeBias") {
        out.brake_bias = parse_finite(v, &field_path(path, "brakeBias"))?;
    }
    if let Some(v) = obj_get(obj, "aeroLevel") {
        out.aero_level = parse_finite(v, &field_path(path, "aeroLevel"))?;
    }
    if let Some(v) = obj_get(obj, "aeroBalance") {
        out.aero_balance = parse_finite(v, &field_path(path, "aeroBalance"))?;
    }
    Ok(out)
}

const BOUNDARY_KEYS: &[&str] = &[
    "speedKph",
    "targetLatG",
    "slopeDeg",
    "bankDeg",
    "surfaceGrip",
    "speedHold",
];

fn parse_boundary_inner(
    val: &JVal,
    path: &str,
    strict_required: bool,
) -> Result<BoundaryConditionV1, WireError> {
    let obj = require_object(val, path)?;
    check_allowed_keys(obj, BOUNDARY_KEYS, path)?;
    if strict_required {
        check_required_keys(obj, BOUNDARY_KEYS, path)?;
    }
    let mut out = BoundaryConditionV1::f1_2026_default();
    if let Some(v) = obj_get(obj, "speedKph") {
        out.speed_kph = parse_finite_min(v, &field_path(path, "speedKph"), 0.0)?;
    }
    if let Some(v) = obj_get(obj, "targetLatG") {
        out.target_lat_g = parse_finite(v, &field_path(path, "targetLatG"))?;
    }
    if let Some(v) = obj_get(obj, "slopeDeg") {
        out.slope_deg = parse_finite(v, &field_path(path, "slopeDeg"))?;
    }
    if let Some(v) = obj_get(obj, "bankDeg") {
        out.bank_deg = parse_finite(v, &field_path(path, "bankDeg"))?;
    }
    if let Some(v) = obj_get(obj, "surfaceGrip") {
        out.surface_grip = parse_finite_min(v, &field_path(path, "surfaceGrip"), 0.0)?;
    }
    if let Some(v) = obj_get(obj, "speedHold") {
        out.speed_hold = v
            .as_bool()
            .ok_or_else(|| WireError::bad_config(field_path(path, "speedHold"), "boolean required"))?;
    }
    Ok(out)
}

pub fn parse_piecewise_curve_lite(val: &JVal, path: &str) -> Result<PiecewiseCurveV1, WireError> {
    let obj = require_object(val, path)?;
    check_allowed_keys(obj, &["keyframes", "segments", "clampOutside"], path)?;
    check_required_keys(obj, &["keyframes", "segments"], path)?;

    let kf_arr = obj_get(obj, "keyframes")
        .and_then(JVal::as_array)
        .ok_or_else(|| WireError::bad_config(field_path(path, "keyframes"), "array required"))?;
    if kf_arr.len() < 2 || kf_arr.len() > MAX_CURVE_KEYFRAMES {
        return Err(WireError::bad_config(
            field_path(path, "keyframes"),
            "keyframes length must be in [2, 64]",
        ));
    }
    let mut keyframes: Vec<CurveKeyframeV1> = Vec::with_capacity(kf_arr.len());
    for (idx, item) in kf_arr.iter().enumerate() {
        let kp = format!("{path}.keyframes[{idx}]");
        let ko = require_object(item, &kp)?;
        check_allowed_keys(ko, &["x", "y"], &kp)?;
        check_required_keys(ko, &["x", "y"], &kp)?;
        let x = parse_finite(obj_get(ko, "x").unwrap(), &field_path(&kp, "x"))?;
        let y = parse_finite(obj_get(ko, "y").unwrap(), &field_path(&kp, "y"))?;
        if idx > 0 && x <= keyframes[idx - 1].x {
            return Err(WireError::bad_config(
                field_path(&kp, "x"),
                "keyframe x must be strictly increasing",
            ));
        }
        keyframes.push(CurveKeyframeV1 { x, y });
    }

    let seg_arr = obj_get(obj, "segments")
        .and_then(JVal::as_array)
        .ok_or_else(|| WireError::bad_config(field_path(path, "segments"), "array required"))?;
    if seg_arr.len() + 1 != keyframes.len() {
        return Err(WireError::bad_config(
            field_path(path, "segments"),
            "segments.length must equal keyframes.length - 1",
        ));
    }
    let mut segments = Vec::with_capacity(seg_arr.len());
    for (idx, item) in seg_arr.iter().enumerate() {
        let sp = format!("{path}.segments[{idx}]");
        let so = require_object(item, &sp)?;
        check_allowed_keys(
            so,
            &["kind", "amplitude", "cycles", "freqStart", "freqEnd"],
            &sp,
        )?;
        let kind_str = obj_get(so, "kind")
            .and_then(JVal::as_str)
            .ok_or_else(|| WireError::bad_config(field_path(&sp, "kind"), "string required"))?;
        let kind = CurveSegmentKind::from_str(kind_str)
            .ok_or_else(|| WireError::bad_config(field_path(&sp, "kind"), "unknown segment kind"))?;
        let opt_num = |key: &str| -> Result<Option<Scalar>, WireError> {
            match obj_get(so, key) {
                None | Some(JVal::Null) => Ok(None),
                Some(v) => Ok(Some(parse_finite(v, &field_path(&sp, key))?)),
            }
        };
        let amplitude = opt_num("amplitude")?;
        let cycles = opt_num("cycles")?;
        let freq_start = opt_num("freqStart")?;
        let freq_end = opt_num("freqEnd")?;
        if let Some(c) = cycles {
            if c <= 0.0 || c > MAX_SEGMENT_CYCLES {
                return Err(WireError::bad_config(
                    field_path(&sp, "cycles"),
                    "cycles out of valid positive range",
                ));
            }
        }
        if let Some(f) = freq_start {
            if f < 0.0 || f > MAX_SEGMENT_FREQ {
                return Err(WireError::bad_config(
                    field_path(&sp, "freqStart"),
                    "freqStart out of range",
                ));
            }
        }
        if let Some(f) = freq_end {
            if f < 0.0 || f > MAX_SEGMENT_FREQ {
                return Err(WireError::bad_config(
                    field_path(&sp, "freqEnd"),
                    "freqEnd out of range",
                ));
            }
        }
        segments.push(CurveSegmentV1 {
            kind,
            amplitude,
            cycles,
            freq_start,
            freq_end,
        });
    }

    let clamp_outside = match obj_get(obj, "clampOutside") {
        None | Some(JVal::Null) => None,
        Some(v) => Some(
            v.as_bool()
                .ok_or_else(|| WireError::bad_config(field_path(path, "clampOutside"), "boolean required"))?,
        ),
    };

    Ok(PiecewiseCurveV1 {
        keyframes,
        segments,
        clamp_outside,
    })
}

fn parse_opt_curve(
    obj: &[(String, JVal)],
    key: &str,
    path: &str,
) -> Result<Option<PiecewiseCurveV1>, WireError> {
    match obj_get(obj, key) {
        None | Some(JVal::Null) => Ok(None),
        Some(v) => Ok(Some(parse_piecewise_curve_lite(v, &field_path(path, key))?)),
    }
}

fn parse_corner_channel(
    val: &JVal,
    path: &str,
) -> Result<(Option<WheelDispatchMode>, [Option<PiecewiseCurveV1>; 4]), WireError> {
    let obj = require_object(val, path)?;
    check_allowed_keys(obj, &["dispatchMode", "corners"], path)?;
    let dispatch_mode = match obj_get(obj, "dispatchMode") {
        None | Some(JVal::Null) => None,
        Some(v) => {
            let s = v.as_str().ok_or_else(|| {
                WireError::bad_config(field_path(path, "dispatchMode"), "string required")
            })?;
            Some(WheelDispatchMode::from_str(s).ok_or_else(|| {
                WireError::bad_config(field_path(path, "dispatchMode"), "unknown dispatchMode")
            })?)
        }
    };
    let arr = obj_get(obj, "corners")
        .and_then(JVal::as_array)
        .ok_or_else(|| WireError::bad_config(field_path(path, "corners"), "4-element array required"))?;
    if arr.len() != 4 {
        return Err(WireError::bad_config(
            field_path(path, "corners"),
            "4-element array required",
        ));
    }
    let mut corners: [Option<PiecewiseCurveV1>; 4] = [None, None, None, None];
    for (idx, item) in arr.iter().enumerate() {
        if !item.is_null() {
            corners[idx] = Some(parse_piecewise_curve_lite(
                item,
                &format!("{path}.corners[{idx}]"),
            )?);
        }
    }
    Ok((dispatch_mode, corners))
}

pub fn parse_excitation_lite(
    val: &JVal,
    path: &str,
) -> Result<ExcitationFunctionsV1, WireError> {
    let obj = require_object(val, path)?;
    check_allowed_keys(obj, &["domain", "span", "road", "grip", "aero", "driver"], path)?;
    check_required_keys(obj, &["domain", "span"], path)?;
    let domain_str = obj_get(obj, "domain")
        .and_then(JVal::as_str)
        .ok_or_else(|| WireError::bad_config(field_path(path, "domain"), "string required"))?;
    let domain = ExcitationDomain::from_str(domain_str)
        .ok_or_else(|| WireError::bad_config(field_path(path, "domain"), "unknown domain"))?;
    let span = parse_positive_finite(obj_get(obj, "span").unwrap(), &field_path(path, "span"))?;

    let road = match obj_get(obj, "road") {
        None | Some(JVal::Null) => None,
        Some(v) => {
            let (dispatch_mode, corners) = parse_corner_channel(v, &field_path(path, "road"))?;
            Some(RoadHeightChannelV1 {
                dispatch_mode,
                corners,
            })
        }
    };
    let grip = match obj_get(obj, "grip") {
        None | Some(JVal::Null) => None,
        Some(v) => {
            let (dispatch_mode, corners) = parse_corner_channel(v, &field_path(path, "grip"))?;
            Some(DecoupledGripChannelV1 {
                dispatch_mode,
                corners,
            })
        }
    };
    let aero = match obj_get(obj, "aero") {
        None | Some(JVal::Null) => None,
        Some(v) => {
            let ap = field_path(path, "aero");
            let ao = require_object(v, &ap)?;
            check_allowed_keys(ao, &["clScale", "copDeltaPct"], &ap)?;
            Some(AeroDisturbanceChannelV1 {
                cl_scale: parse_opt_curve(ao, "clScale", &ap)?,
                cop_delta_pct: parse_opt_curve(ao, "copDeltaPct", &ap)?,
            })
        }
    };
    let driver = match obj_get(obj, "driver") {
        None | Some(JVal::Null) => None,
        Some(v) => {
            let dp = field_path(path, "driver");
            let do_obj = require_object(v, &dp)?;
            check_allowed_keys(do_obj, &["steerDeg", "throttle", "brake"], &dp)?;
            Some(DriverInputChannelV1 {
                steer_deg: parse_opt_curve(do_obj, "steerDeg", &dp)?,
                throttle: parse_opt_curve(do_obj, "throttle", &dp)?,
                brake: parse_opt_curve(do_obj, "brake", &dp)?,
            })
        }
    };

    let exc = ExcitationFunctionsV1 {
        domain,
        span,
        road,
        grip,
        aero,
        driver,
    };
    if !exc.is_valid() {
        return Err(WireError::bad_config(
            path,
            "excitation failed L1 validation",
        ));
    }
    Ok(exc)
}

pub fn parse_vehicle_spec_lite(val: &JVal, path: &str) -> Result<VehicleSpecV1, WireError> {
    parse_vehicle_inner(val, path, false)
}

pub fn parse_setup_lite(val: &JVal, path: &str) -> Result<SetupV1, WireError> {
    parse_setup_inner(val, path, false)
}

pub fn parse_boundary_lite(val: &JVal, path: &str) -> Result<BoundaryConditionV1, WireError> {
    parse_boundary_inner(val, path, false)
}

const DRIVER_SPEC_KEYS: &[&str] = &["mode", "params"];
const DRIVER_PARAMS_KEYS: &[&str] = &[
    "previewTimeS",
    "yawDampingRatio",
    "actuatorLagS",
    "maxSteerRateDegS",
    "speedTimeConstantS",
];

fn parse_driver_params_inner(
    val: &JVal,
    path: &str,
    strict_required: bool,
) -> Result<DriverRegulatorParams, WireError> {
    let obj = require_object(val, path)?;
    check_allowed_keys(obj, DRIVER_PARAMS_KEYS, path)?;
    if strict_required {
        check_required_keys(obj, DRIVER_PARAMS_KEYS, path)?;
    }
    let mut out = DriverRegulatorParams::f1_benchmark();
    if let Some(v) = obj_get(obj, "previewTimeS") {
        out.preview_time_s = parse_finite_range(
            v,
            &field_path(path, "previewTimeS"),
            DRIVER_PREVIEW_TIME_MIN_S,
            DRIVER_PREVIEW_TIME_MAX_S,
        )?;
    }
    if let Some(v) = obj_get(obj, "yawDampingRatio") {
        out.yaw_damping_ratio = parse_finite_range(
            v,
            &field_path(path, "yawDampingRatio"),
            DRIVER_YAW_DAMPING_MIN,
            DRIVER_YAW_DAMPING_MAX,
        )?;
    }
    if let Some(v) = obj_get(obj, "actuatorLagS") {
        out.actuator_lag_s = parse_finite_range(
            v,
            &field_path(path, "actuatorLagS"),
            DRIVER_ACTUATOR_LAG_MIN_S,
            DRIVER_ACTUATOR_LAG_MAX_S,
        )?;
    }
    if let Some(v) = obj_get(obj, "maxSteerRateDegS") {
        out.max_steer_rate_deg_s = parse_finite_range(
            v,
            &field_path(path, "maxSteerRateDegS"),
            DRIVER_MAX_STEER_RATE_MIN_DEG_S,
            DRIVER_MAX_STEER_RATE_MAX_DEG_S,
        )?;
    }
    if let Some(v) = obj_get(obj, "speedTimeConstantS") {
        out.speed_time_constant_s = parse_finite_range(
            v,
            &field_path(path, "speedTimeConstantS"),
            DRIVER_SPEED_TIME_CONSTANT_MIN_S,
            DRIVER_SPEED_TIME_CONSTANT_MAX_S,
        )?;
    }
    Ok(out)
}

fn parse_driver_inner(
    val: &JVal,
    path: &str,
    strict_required: bool,
) -> Result<DriverSpecV1, WireError> {
    let obj = require_object(val, path)?;
    check_allowed_keys(obj, DRIVER_SPEC_KEYS, path)?;
    if strict_required {
        check_required_keys(obj, DRIVER_SPEC_KEYS, path)?;
    }
    let mut out = DriverSpecV1::f1_2026_default();
    if let Some(v) = obj_get(obj, "mode") {
        let s = v
            .as_str()
            .ok_or_else(|| WireError::bad_config(field_path(path, "mode"), "string required"))?;
        out.mode = DriverModeV1::from_str(s)
            .ok_or_else(|| WireError::bad_config(field_path(path, "mode"), "unknown driver mode"))?;
    }
    if let Some(v) = obj_get(obj, "params") {
        if !v.is_null() {
            out.params =
                parse_driver_params_inner(v, &field_path(path, "params"), strict_required)?;
        }
    }
    Ok(out)
}

pub fn parse_driver_lite(val: &JVal, path: &str) -> Result<DriverSpecV1, WireError> {
    parse_driver_inner(val, path, false)
}

fn parse_physics_input_inner(
    val: &JVal,
    path: &str,
    strict_required: bool,
) -> Result<PhysicsInputV1, WireError> {
    let obj = require_object(val, path)?;
    check_allowed_keys(
        obj,
        &["vehicle", "setup", "boundary", "excitation", "driver"],
        path,
    )?;
    if strict_required {
        check_required_keys(obj, &["vehicle", "setup", "boundary", "excitation"], path)?;
    }
    let vehicle = match obj_get(obj, "vehicle") {
        Some(v) => parse_vehicle_inner(v, &field_path(path, "vehicle"), strict_required)?,
        None => VehicleSpecV1::f1_2026_default(),
    };
    let setup = match obj_get(obj, "setup") {
        Some(v) => parse_setup_inner(v, &field_path(path, "setup"), strict_required)?,
        None => SetupV1::f1_2026_default(),
    };
    let boundary = match obj_get(obj, "boundary") {
        Some(v) => parse_boundary_inner(v, &field_path(path, "boundary"), strict_required)?,
        None => BoundaryConditionV1::f1_2026_default(),
    };
    let excitation = match obj_get(obj, "excitation") {
        None | Some(JVal::Null) => None,
        Some(v) => Some(parse_excitation_lite(v, &field_path(path, "excitation"))?),
    };
    let driver = match obj_get(obj, "driver") {
        None | Some(JVal::Null) => DriverSpecV1::f1_2026_default(),
        Some(v) => parse_driver_inner(v, &field_path(path, "driver"), strict_required)?,
    };
    Ok(PhysicsInputV1 {
        vehicle,
        setup,
        boundary,
        excitation,
        driver,
    })
}

pub fn parse_physics_input_lite(val: &JVal, path: &str) -> Result<PhysicsInputV1, WireError> {
    parse_physics_input_inner(val, path, false)
}

pub fn parse_physics_input_strict(val: &JVal, path: &str) -> Result<PhysicsInputV1, WireError> {
    parse_physics_input_inner(val, path, true)
}

pub fn parse_feasibility_eval_request_lite(
    val: &JVal,
) -> Result<FeasibilityEvalRequest, WireError> {
    let obj = require_object(val, "feasibilityRequest")?;
    check_allowed_keys(obj, &["input", "parameterRanges"], "feasibilityRequest")?;
    let input_val = obj_get(obj, "input")
        .ok_or_else(|| WireError::bad_config("feasibilityRequest.input", "missing input"))?;
    let input = parse_physics_input_lite(input_val, "feasibilityRequest.input")?;
    let mut parameter_ranges = Vec::new();
    if let Some(arr_val) = obj_get(obj, "parameterRanges") {
        let arr = arr_val.as_array().ok_or_else(|| {
            WireError::bad_config("feasibilityRequest.parameterRanges", "array required")
        })?;
        for (idx, item) in arr.iter().enumerate() {
            let rp = format!("feasibilityRequest.parameterRanges[{idx}]");
            let ro = require_object(item, &rp)?;
            check_allowed_keys(ro, &["path", "min", "max"], &rp)?;
            check_required_keys(ro, &["path", "min", "max"], &rp)?;
            let path = obj_get(ro, "path")
                .and_then(JVal::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| WireError::bad_config(field_path(&rp, "path"), "non-empty string required"))?
                .to_owned();
            let min = parse_finite(obj_get(ro, "min").unwrap(), &field_path(&rp, "min"))?;
            let max = parse_finite(obj_get(ro, "max").unwrap(), &field_path(&rp, "max"))?;
            if max < min {
                return Err(WireError::bad_config(
                    field_path(&rp, "max"),
                    "max must be >= min",
                ));
            }
            parameter_ranges.push(ParameterRangeSpecV1 { path, min, max });
        }
    }
    Ok(FeasibilityEvalRequest {
        input,
        parameter_ranges,
    })
}

pub fn write_vec3_json(w: &mut JsonWriter, v: &[Scalar; 3]) {
    w.f64_slice(v);
}

pub fn write_inboard_cartridge_json(w: &mut JsonWriter, c: &InboardCartridgeSpecV1) {
    w.begin_obj();
    w.fields_f64("boxX,boxY,boxZ", &[c.box_x, c.box_y, c.box_z]);
    w.field_str("actuationMode", c.actuation_mode.as_str());
    w.end_obj();
}

pub fn write_axle_mechanism_json(w: &mut JsonWriter, a: &AxleMechanismSpecV1) {
    w.begin_obj();
    w.key("lowerFrontInner");
    write_vec3_json(w, &a.lower_front_inner);
    w.key("lowerRearInner");
    write_vec3_json(w, &a.lower_rear_inner);
    w.key("upperFrontInner");
    write_vec3_json(w, &a.upper_front_inner);
    w.key("upperRearInner");
    write_vec3_json(w, &a.upper_rear_inner);
    w.key("tieRodInner");
    write_vec3_json(w, &a.tie_rod_inner);
    w.fields_f64(
        "lowerFrontLen,lowerRearLen,upperFrontLen,upperRearLen,tieRodLen",
        &[
            a.lower_front_len,
            a.lower_rear_len,
            a.upper_front_len,
            a.upper_rear_len,
            a.tie_rod_len,
        ],
    );
    w.key("lowerBallJoint");
    write_vec3_json(w, &a.lower_ball_joint);
    w.key("upperBallJoint");
    write_vec3_json(w, &a.upper_ball_joint);
    w.key("tieRodBallJoint");
    write_vec3_json(w, &a.tie_rod_ball_joint);
    w.key("rodOuterMount");
    write_vec3_json(w, &a.rod_outer_mount);
    w.field_f64("rodLength", a.rod_length);
    w.key("cartridge");
    write_inboard_cartridge_json(w, &a.cartridge);
    w.end_obj();
}

pub fn write_vehicle_spec_json(w: &mut JsonWriter, v: &VehicleSpecV1) {
    w.begin_obj();
    w.fields_f64(
        "dryMass,inertiaScale,wheelRadius,tireWidthF,tireWidthR,maxDriveTorque,maxBrakeTorque,aeroRefClA,aeroRefCdA",
        &[
            v.dry_mass,
            v.inertia_scale,
            v.wheel_radius,
            v.tire_width_f,
            v.tire_width_r,
            v.max_drive_torque,
            v.max_brake_torque,
            v.aero_ref_cl_a,
            v.aero_ref_cd_a,
        ],
    );
    w.key("frontSuspension");
    write_axle_mechanism_json(w, &v.front_suspension);
    w.key("rearSuspension");
    write_axle_mechanism_json(w, &v.rear_suspension);
    w.end_obj();
}

pub fn write_setup_json(w: &mut JsonWriter, s: &SetupV1) {
    w.begin_obj();
    w.fields_f64(
        "fuelMass,frontWeightPct,cgHeight,cgLateral,torsionRateF,torsionRateR,damperRateF,damperRateR,arbRateF,arbRateR,bumpStopGapF,bumpStopGapR,rodLengthDeltaMmF,rodLengthDeltaMmR,tieRodDeltaMmF,tieRodDeltaMmR,camberShimDegF,camberShimDegR",
        &[
            s.fuel_mass,
            s.front_weight_pct,
            s.cg_height,
            s.cg_lateral,
            s.torsion_rate_f,
            s.torsion_rate_r,
            s.damper_rate_f,
            s.damper_rate_r,
            s.arb_rate_f,
            s.arb_rate_r,
            s.bump_stop_gap_f,
            s.bump_stop_gap_r,
            s.rod_length_delta_mm_f,
            s.rod_length_delta_mm_r,
            s.tie_rod_delta_mm_f,
            s.tie_rod_delta_mm_r,
            s.camber_shim_deg_f,
            s.camber_shim_deg_r,
        ],
    );
    w.field_str("tireCompound", s.tire_compound.as_str());
    w.fields_f64(
        "brakeBias,aeroLevel,aeroBalance",
        &[s.brake_bias, s.aero_level, s.aero_balance],
    );
    w.end_obj();
}

pub fn write_boundary_json(w: &mut JsonWriter, b: &BoundaryConditionV1) {
    w.begin_obj();
    w.fields_f64(
        "speedKph,targetLatG,slopeDeg,bankDeg,surfaceGrip",
        &[
            b.speed_kph,
            b.target_lat_g,
            b.slope_deg,
            b.bank_deg,
            b.surface_grip,
        ],
    );
    w.field_bool("speedHold", b.speed_hold);
    w.end_obj();
}

pub fn write_piecewise_curve_json(w: &mut JsonWriter, c: &PiecewiseCurveV1) {
    w.begin_obj();
    w.key("keyframes");
    w.begin_arr();
    for kf in &c.keyframes {
        w.begin_obj();
        w.fields_f64("x,y", &[kf.x, kf.y]);
        w.end_obj();
    }
    w.end_arr();
    w.key("segments");
    w.begin_arr();
    for seg in &c.segments {
        w.begin_obj();
        w.field_str("kind", seg.kind.as_str());
        if let Some(a) = seg.amplitude {
            w.field_f64("amplitude", a);
        }
        if let Some(cy) = seg.cycles {
            w.field_f64("cycles", cy);
        }
        if let Some(fs) = seg.freq_start {
            w.field_f64("freqStart", fs);
        }
        if let Some(fe) = seg.freq_end {
            w.field_f64("freqEnd", fe);
        }
        w.end_obj();
    }
    w.end_arr();
    if let Some(co) = c.clamp_outside {
        w.field_bool("clampOutside", co);
    }
    w.end_obj();
}

fn write_opt_curve_json(w: &mut JsonWriter, key: &str, c: Option<&PiecewiseCurveV1>) {
    w.key(key);
    match c {
        Some(curve) => write_piecewise_curve_json(w, curve),
        None => w.null(),
    }
}

fn write_corner_channel_json(
    w: &mut JsonWriter,
    dispatch: Option<WheelDispatchMode>,
    corners: &[Option<PiecewiseCurveV1>; 4],
) {
    w.begin_obj();
    if let Some(mode) = dispatch {
        w.field_str("dispatchMode", mode.as_str());
    }
    w.key("corners");
    w.begin_arr();
    for slot in corners {
        match slot {
            Some(c) => write_piecewise_curve_json(w, c),
            None => w.null(),
        }
    }
    w.end_arr();
    w.end_obj();
}

pub fn write_excitation_json(w: &mut JsonWriter, exc: &ExcitationFunctionsV1) {
    w.begin_obj();
    w.field_str("domain", exc.domain.as_str());
    w.field_f64("span", exc.span);
    w.key("road");
    match &exc.road {
        Some(r) => write_corner_channel_json(w, r.dispatch_mode, &r.corners),
        None => w.null(),
    }
    w.key("grip");
    match &exc.grip {
        Some(g) => write_corner_channel_json(w, g.dispatch_mode, &g.corners),
        None => w.null(),
    }
    w.key("aero");
    match &exc.aero {
        Some(a) => {
            w.begin_obj();
            write_opt_curve_json(w, "clScale", a.cl_scale.as_ref());
            write_opt_curve_json(w, "copDeltaPct", a.cop_delta_pct.as_ref());
            w.end_obj();
        }
        None => w.null(),
    }
    w.key("driver");
    match &exc.driver {
        Some(d) => {
            w.begin_obj();
            write_opt_curve_json(w, "steerDeg", d.steer_deg.as_ref());
            write_opt_curve_json(w, "throttle", d.throttle.as_ref());
            write_opt_curve_json(w, "brake", d.brake.as_ref());
            w.end_obj();
        }
        None => w.null(),
    }
    w.end_obj();
}

pub fn write_driver_json(w: &mut JsonWriter, d: &DriverSpecV1) {
    w.begin_obj();
    w.field_str("mode", d.mode.as_str());
    w.key("params");
    w.begin_obj();
    w.fields_f64(
        "previewTimeS,yawDampingRatio,actuatorLagS,maxSteerRateDegS,speedTimeConstantS",
        &[
            d.params.preview_time_s,
            d.params.yaw_damping_ratio,
            d.params.actuator_lag_s,
            d.params.max_steer_rate_deg_s,
            d.params.speed_time_constant_s,
        ],
    );
    w.end_obj();
    w.end_obj();
}

pub fn write_physics_input_json(w: &mut JsonWriter, input: &PhysicsInputV1) {
    w.begin_obj();
    w.key("vehicle");
    write_vehicle_spec_json(w, &input.vehicle);
    w.key("setup");
    write_setup_json(w, &input.setup);
    w.key("boundary");
    write_boundary_json(w, &input.boundary);
    w.key("excitation");
    match &input.excitation {
        Some(exc) => write_excitation_json(w, exc),
        None => w.null(),
    }
    w.key("driver");
    write_driver_json(w, &input.driver);
    w.end_obj();
}

pub fn write_feasibility_report_json(w: &mut JsonWriter, report: &FeasibilityReportV1) {
    w.begin_obj();
    w.field_bool("feasible", report.feasible);
    w.key("violations");
    w.begin_arr();
    for v in &report.violations {
        w.begin_obj();
        w.field_str("id", &v.id);
        w.field_f64("margin", v.margin);
        w.field_str("unit", &v.unit);
        w.field_str("message", &v.message);
        w.key("involvedPaths");
        w.begin_arr();
        for p in &v.involved_paths {
            w.str(p);
        }
        w.end_arr();
        w.end_obj();
    }
    w.end_arr();
    w.key("slices");
    w.begin_arr();
    for s in &report.slices {
        w.begin_obj();
        w.field_str("path", &s.path);
        w.key("intervals");
        w.begin_arr();
        for [lo, hi] in &s.intervals {
            w.f64_slice(&[*lo, *hi]);
        }
        w.end_arr();
        w.fields_f64(
            "bestApproachValue,minViolationMargin",
            &[s.best_approach_value, s.min_violation_margin],
        );
        w.end_obj();
    }
    w.end_arr();
    w.end_obj();
}

pub fn write_trim_result_json(w: &mut JsonWriter, trim: &TrimResult) {
    w.begin_obj();
    w.field_str("classification", trim.classification.as_str());
    w.field_bool("feasible", trim.feasible);
    w.field_opt_str("reason", trim.reason.map(|r| r.as_str()));
    w.field_opt_str(
        "limitAxle",
        trim.limit_axle.map(|a| match a {
            Axle::Front => "front",
            Axle::Rear => "rear",
        }),
    );
    w.field_str("limitLabel", trim.limit_label.as_str());
    w.fields_f64(
        "speedKph,targetLatG,achievedLatG,maxLatG,cornerRadiusM",
        &[
            trim.speed_kph,
            trim.target_lat_g,
            trim.achieved_lat_g,
            trim.max_lat_g,
            trim.corner_radius_m,
        ],
    );
    w.key("u0");
    w.begin_obj();
    w.fields_f64(
        "steerDeg,throttle,brake,rackShift",
        &[
            trim.u0.steer_deg,
            trim.u0.throttle,
            trim.u0.brake,
            trim.u0.rack_shift,
        ],
    );
    w.end_obj();
    w.key("x0");
    w.begin_obj();
    w.fields_f64(
        "heave,pitch,roll,betaRad,betaDeg,yawRate",
        &[
            trim.x0.heave,
            trim.x0.pitch,
            trim.x0.roll,
            trim.x0.beta_rad,
            trim.x0.beta_deg,
            trim.x0.yaw_rate,
        ],
    );
    w.key("wheelOmega");
    w.f64_slice(&trim.x0.wheel_omega);
    w.key("kappa");
    w.f64_slice(&trim.x0.kappa);
    w.key("sigmaY");
    w.f64_slice(&trim.x0.sigma_y);
    w.end_obj();
    w.key("aero");
    w.begin_obj();
    w.fields_f64(
        "downforceN,dragN,downforceFrontEqN,downforceRearEqN,xCoP",
        &[
            trim.aero.downforce_n,
            trim.aero.drag_n,
            trim.aero.downforce_front_eq_n,
            trim.aero.downforce_rear_eq_n,
            trim.aero.x_co_p,
        ],
    );
    w.end_obj();
    w.key("rideHeightMm");
    w.begin_obj();
    w.fields_f64("front,rear", &[trim.ride_height_mm.front, trim.ride_height_mm.rear]);
    w.end_obj();
    w.field_bool("bottomed", trim.bottomed);
    w.field_f64("residual", trim.residual);
    w.field_u64("iterations", u64::from(trim.iterations));
    w.end_obj();
}
