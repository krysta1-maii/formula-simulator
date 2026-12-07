//! Pure JSON wire cleaning, input normalization, and storage migration.
//!
//! No function in this module accesses localStorage. Migration returns data
//! and a write plan; callers own writes and read-back verification.

use crate::config::{
    detect_chassis_preset, CameraMode, ChassisPreset, ConditionV3, ExcitationKind,
    ExcitationParams, ExcitationSide, ExcitationSpec, InputV3, LoadUnit, LoopMode, PlaybackRate,
    QualityPreset, Regime, RenderBackend, RigConfigV3, SetupV3, SpecV3, TireCompound, Venue,
    ViewV3,
};
#[cfg(feature = "std")]
use crate::config::STORAGE_SCHEMA_VERSION;
use crate::curve::{
    AeroDisturbanceChannelV1, CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1,
    DecoupledGripChannelV1, DriverInputChannelV1, ExcitationDomain, ExcitationProgramV1,
    PiecewiseCurveV1, RoadHeightChannelV1, WheelDispatchMode, CL_SCALE_MAX, CL_SCALE_MIN,
    COP_DELTA_PCT_MAX, COP_DELTA_PCT_MIN, GRIP_SCALE_MAX, GRIP_SCALE_MIN, MAX_CURVE_KEYFRAMES,
    MAX_PROGRAM_SPAN, MAX_PROGRAM_TAIL_S, MAX_SEGMENT_CYCLES, MAX_SEGMENT_FREQ, MIN_PROGRAM_SPAN,
    ROAD_MM_MAX, ROAD_MM_MIN, STEER_DEG_MAX, STEER_DEG_MIN,
};
use crate::json_lite::{self, obj_contains_key, obj_get, JVal, JsonWriter};
use crate::Scalar;
#[cfg(feature = "std")]
use serde::Serialize;
#[cfg(feature = "std")]
use serde_json::{Map, Value};
use std::{borrow::ToOwned, string::String, sync::Arc, vec::Vec};

pub const STORAGE_KEY_V1: &str = "fs01.dynamic.setup.v1";
pub const STORAGE_KEY_SETUP_V2: &str = "fs01.rig.setup.v2";
pub const STORAGE_KEY_CONDITION_V2: &str = "fs01.rig.condition.v2";
pub const STORAGE_KEY_VIEW_V2: &str = "fs01.rig.view.v2";
pub const STORAGE_KEY_SETUP_V3: &str = "fs01.rig.setup.v3";
pub const STORAGE_KEY_CONDITION_V3: &str = "fs01.rig.condition.v3";
pub const STORAGE_KEY_VIEW_V3: &str = "fs01.rig.view.v3";

#[cfg(feature = "std")]
const LAYERED_KEYS: &[&str] = &[
    STORAGE_KEY_SETUP_V2,
    STORAGE_KEY_CONDITION_V2,
    STORAGE_KEY_VIEW_V2,
    STORAGE_KEY_SETUP_V3,
    STORAGE_KEY_CONDITION_V3,
    STORAGE_KEY_VIEW_V3,
];
pub const SPEC_NUM_CSV: &str = "wheelbase,trackFront,trackRear,wheelRadius,tireWidthF,tireWidthR,dryMass,inertiaScale,maxDriveTorque,maxBrakeTorque,aeroRefClA,aeroRefCdA";
pub const SETUP_NUM_A_CSV: &str = "fuelMass,frontWeightPct,cgHeight,cgLateral,wheelRateF,wheelRateR,dampingF,dampingR,arbFront,arbRear,rideHeightF,rideHeightR,bumpStopGapF,bumpStopGapR";
pub const SETUP_NUM_B_CSV: &str = "brakeBias,aeroLevel,aeroBalance";
pub const COND_NUM_CSV: &str = "slope,bank,surfaceGrip,speedKph,targetLatG,turnRadiusM";
pub const EXC_TAIL_NUM_CSV: &str = "pulseLengthM,freqHz,cycles,fStartHz,fEndHz,sweepDuration,scale,steerDeg,throttlePeak,brakePeak";

const SPEC_KEYS_CSV: &str = "chassisPreset,wheelbase,trackFront,trackRear,wheelRadius,tireWidthF,tireWidthR,dryMass,inertiaScale,maxDriveTorque,maxBrakeTorque,aeroRefClA,aeroRefCdA";
const SETUP_KEYS_CSV: &str = "fuelMass,frontWeightPct,cgHeight,cgLateral,wheelRateF,wheelRateR,dampingF,dampingR,arbFront,arbRear,rideHeightF,rideHeightR,bumpStopGapF,bumpStopGapR,tireCompound,brakeBias,aeroLevel,aeroBalance,mass";
const CONDITION_KEYS_CSV: &str = "venue,regime,slope,bank,surfaceGrip,friction,speedKph,targetLatG,turnRadiusM,speedHold";
const INPUT_KEYS_CSV: &str = "steer,steerDeg,steerHold,throttle,brake,excitationLoop,excitation,program";
const VIEW_KEYS_CSV: &str = "units,xray,showLoads,showTireForces,showAeroCoP,showCG,showLabels,showParts,showTires,cameraMode,playbackRate,renderBackend,qualityPreset,showBrakeGlow,showSparks,showTireMarks,showAeroFlow";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[cfg_attr(feature = "std", derive(Serialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub enum ConfigWarningCode {
    Missing,
    InvalidType,
    InvalidEnum,
    Clamped,
    UnknownField,
    UnsafeInteger,
}

impl ConfigWarningCode {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Missing => "missing",
            Self::InvalidType => "invalidType",
            Self::InvalidEnum => "invalidEnum",
            Self::Clamped => "clamped",
            Self::UnknownField => "unknownField",
            Self::UnsafeInteger => "unsafeInteger",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(Serialize))]
pub struct ConfigWarning {
    pub path: String,
    pub code: ConfigWarningCode,
    pub message: String,
}

impl ConfigWarning {
    fn new(path: impl Into<String>, code: ConfigWarningCode, message: impl Into<String>) -> Self {
        Self {
            path: path.into(),
            code,
            message: message.into(),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[cfg_attr(feature = "std", derive(Serialize))]
pub enum WireErrorCode {
    #[cfg_attr(feature = "std", serde(rename = "E_BAD_CONFIG"))]
    BadConfig,
    #[cfg_attr(feature = "std", serde(rename = "E_MIGRATION"))]
    Migration,
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(Serialize))]
pub struct WireError {
    pub code: WireErrorCode,
    pub path: String,
    pub message: String,
}

impl WireError {
    fn bad_config(path: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: WireErrorCode::BadConfig,
            path: path.into(),
            message: message.into(),
        }
    }

    #[cfg(feature = "std")]
    fn migration(path: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: WireErrorCode::Migration,
            path: path.into(),
            message: message.into(),
        }
    }

    #[cfg(feature = "std")]
    fn into_migration(self) -> Self {
        Self {
            code: WireErrorCode::Migration,
            ..self
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ConfigLiteOutcome {
    pub config: RigConfigV3,
    pub warnings: Vec<ConfigWarning>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct InputLiteOutcome {
    pub input: InputV3,
    pub effective_loop: Option<bool>,
    pub warnings: Vec<ConfigWarning>,
}

#[cfg(feature = "std")]
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ConfigOutcome {
    pub config: Value,
    pub warnings: Vec<ConfigWarning>,
}

#[cfg(feature = "std")]
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ExcitationOutcome {
    pub excitation: Value,
    pub warnings: Vec<ConfigWarning>,
}

#[cfg(feature = "std")]
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InputOutcome {
    pub input: Value,
    pub effective_loop: Option<bool>,
    pub warnings: Vec<ConfigWarning>,
}

#[cfg(feature = "std")]
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct StorageWrite {
    pub key: String,
    pub value: String,
}

#[cfg(feature = "std")]
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationOutcome {
    pub config: Value,
    pub flat_v08: Value,
    pub writes: Vec<StorageWrite>,
    pub warnings: Vec<ConfigWarning>,
    pub errors: Vec<WireError>,
    pub read_only: bool,
}

#[inline(never)]
pub fn write_warnings_json(w: &mut JsonWriter, warnings: &[ConfigWarning]) {
    w.begin_arr();
    for item in warnings {
        w.begin_obj();
        w.field_str("path", &item.path);
        w.field_str("code", item.code.as_str());
        w.field_str("message", &item.message);
        w.end_obj();
    }
    w.end_arr();
}

#[inline(never)]
pub fn write_excitation_params_json(
    w: &mut JsonWriter,
    params: &ExcitationParams,
    include_impulse_kind: bool,
) {
    w.begin_obj();
    w.field_f64("amplitudeMm", params.amplitude_mm);
    w.field_f64("speedKph", params.speed_kph);
    w.field_str("side", params.side.as_str());
    w.fields_f64(
        EXC_TAIL_NUM_CSV,
        &[
            params.pulse_length_m,
            params.freq_hz,
            params.cycles,
            params.f_start_hz,
            params.f_end_hz,
            params.sweep_duration,
            params.scale,
            params.steer_deg,
            params.throttle_peak,
            params.brake_peak,
        ],
    );
    w.field_bool("speedHold", params.speed_hold);
    if include_impulse_kind {
        w.field_opt_str("impulseKind", params.impulse_kind.map(|k| k.as_str()));
    }
    w.end_obj();
}

#[inline(never)]
pub fn write_excitation_spec_json(w: &mut JsonWriter, spec: &ExcitationSpec) {
    w.begin_obj();
    w.field_str("kind", spec.kind.as_str());
    w.field_f64("startTime", spec.start_time);
    w.field_f64("duration", spec.duration);
    w.field_bool("loop", spec.r#loop);
    w.field_str("loopMode", spec.loop_mode.as_str());
    w.field_u32("cycleCount", spec.cycle_count);
    w.key("params");
    write_excitation_params_json(w, &spec.params, true);
    w.end_obj();
}

#[inline(never)]
pub fn write_spec_json(w: &mut JsonWriter, spec: &SpecV3) {
    w.begin_obj();
    w.field_str("chassisPreset", spec.chassis_preset.as_str());
    w.fields_f64(
        SPEC_NUM_CSV,
        &[
            spec.wheelbase,
            spec.track_front,
            spec.track_rear,
            spec.wheel_radius,
            spec.tire_width_f,
            spec.tire_width_r,
            spec.dry_mass,
            spec.inertia_scale,
            spec.max_drive_torque,
            spec.max_brake_torque,
            spec.aero_ref_cl_a,
            spec.aero_ref_cd_a,
        ],
    );
    w.end_obj();
}

#[inline(never)]
pub fn write_setup_json(w: &mut JsonWriter, setup: &SetupV3) {
    w.begin_obj();
    w.fields_f64(
        SETUP_NUM_A_CSV,
        &[
            setup.fuel_mass,
            setup.front_weight_pct,
            setup.cg_height,
            setup.cg_lateral,
            setup.wheel_rate_f,
            setup.wheel_rate_r,
            setup.damping_f,
            setup.damping_r,
            setup.arb_front,
            setup.arb_rear,
            setup.ride_height_f,
            setup.ride_height_r,
            setup.bump_stop_gap_f,
            setup.bump_stop_gap_r,
        ],
    );
    w.field_str("tireCompound", setup.tire_compound.as_str());
    w.fields_f64(
        SETUP_NUM_B_CSV,
        &[setup.brake_bias, setup.aero_level, setup.aero_balance],
    );
    w.end_obj();
}

#[inline(never)]
pub fn write_condition_json(w: &mut JsonWriter, condition: &ConditionV3) {
    w.begin_obj();
    w.field_str("venue", condition.venue.as_str());
    w.field_str("regime", condition.regime.as_str());
    w.fields_f64(
        "slope,bank,surfaceGrip,speedKph,targetLatG,turnRadiusM",
        &[
            condition.slope,
            condition.bank,
            condition.surface_grip,
            condition.speed_kph,
            condition.target_lat_g,
            condition.turn_radius_m,
        ],
    );
    w.field_bool("speedHold", condition.speed_hold);
    w.end_obj();
}

#[inline(never)]
pub fn write_curve_json(w: &mut JsonWriter, curve: &PiecewiseCurveV1) {
    w.begin_obj();
    w.key("keyframes");
    w.begin_arr();
    for kf in &curve.keyframes {
        w.begin_obj();
        w.field_f64("x", kf.x);
        w.field_f64("y", kf.y);
        w.end_obj();
    }
    w.end_arr();
    w.key("segments");
    w.begin_arr();
    for seg in &curve.segments {
        w.begin_obj();
        w.field_str("kind", seg.kind.as_str());
        if let Some(a) = seg.amplitude {
            w.field_f64("amplitude", a);
        }
        if let Some(c) = seg.cycles {
            w.field_f64("cycles", c);
        }
        if let Some(f0) = seg.freq_start {
            w.field_f64("freqStart", f0);
        }
        if let Some(f1) = seg.freq_end {
            w.field_f64("freqEnd", f1);
        }
        w.end_obj();
    }
    w.end_arr();
    if let Some(clamp) = curve.clamp_outside {
        w.field_bool("clampOutside", clamp);
    }
    w.end_obj();
}

#[inline(never)]
fn write_opt_curve_json(w: &mut JsonWriter, curve: Option<&PiecewiseCurveV1>) {
    match curve {
        Some(c) => write_curve_json(w, c),
        None => w.null(),
    }
}

#[inline(never)]
pub fn write_program_json(w: &mut JsonWriter, prog: &ExcitationProgramV1) {
    w.begin_obj();
    w.field_u64("version", u64::from(prog.version));
    w.field_str("domain", prog.domain.as_str());
    w.field_opt_f64("startTime", prog.start_time);
    w.field_f64("span", prog.span);
    w.field_f64("tailDurationS", prog.tail_duration_s);
    w.key("road");
    match &prog.road {
        None => w.null(),
        Some(road) => {
            w.begin_obj();
            if let Some(dm) = road.dispatch_mode {
                w.field_str("dispatchMode", dm.as_str());
            }
            w.key("corners");
            w.begin_arr();
            for c in &road.corners {
                write_opt_curve_json(w, c.as_ref());
            }
            w.end_arr();
            w.end_obj();
        }
    }
    w.key("grip");
    match &prog.grip {
        None => w.null(),
        Some(grip) => {
            w.begin_obj();
            if let Some(dm) = grip.dispatch_mode {
                w.field_str("dispatchMode", dm.as_str());
            }
            w.key("corners");
            w.begin_arr();
            for c in &grip.corners {
                write_opt_curve_json(w, c.as_ref());
            }
            w.end_arr();
            w.end_obj();
        }
    }
    w.key("aero");
    match &prog.aero {
        None => w.null(),
        Some(aero) => {
            w.begin_obj();
            w.key("clScale");
            write_opt_curve_json(w, aero.cl_scale.as_ref());
            w.key("copDeltaPct");
            write_opt_curve_json(w, aero.cop_delta_pct.as_ref());
            w.end_obj();
        }
    }
    w.key("driver");
    match &prog.driver {
        None => w.null(),
        Some(driver) => {
            w.begin_obj();
            w.key("steerDeg");
            write_opt_curve_json(w, driver.steer_deg.as_ref());
            w.key("throttle");
            write_opt_curve_json(w, driver.throttle.as_ref());
            w.key("brake");
            write_opt_curve_json(w, driver.brake.as_ref());
            w.end_obj();
        }
    }
    w.end_obj();
}

#[inline(never)]
pub fn write_input_json(w: &mut JsonWriter, input: &InputV3) {
    w.begin_obj();
    w.field_f64("steerDeg", input.steer_deg);
    w.field_bool("steerHold", input.steer_hold);
    w.field_f64("throttle", input.throttle);
    w.field_f64("brake", input.brake);
    w.field_bool("excitationLoop", input.excitation_loop);
    w.key("excitation");
    match input.excitation.as_ref() {
        Some(spec) => write_excitation_spec_json(w, spec),
        None => w.null(),
    }
    if let Some(prog) = input.program.as_deref() {
        w.key("program");
        write_program_json(w, prog);
    }
    w.end_obj();
}

#[inline(never)]
pub fn write_view_json(w: &mut JsonWriter, view: &ViewV3) {
    w.begin_obj();
    w.field_str("units", view.units.as_str());
    w.fields_bool(
        "xray,showLoads,showTireForces,showAeroCoP,showCG,showLabels,showParts,showTires",
        &[
            view.xray,
            view.show_loads,
            view.show_tire_forces,
            view.show_aero_co_p,
            view.show_cg,
            view.show_labels,
            view.show_parts,
            view.show_tires,
        ],
    );
    w.field_str("cameraMode", view.camera_mode.as_str());
    w.field_f64("playbackRate", view.playback_rate.value());
    w.field_str("renderBackend", view.render_backend.as_str());
    w.field_str("qualityPreset", view.quality_preset.as_str());
    w.fields_bool(
        "showBrakeGlow,showSparks,showTireMarks,showAeroFlow",
        &[
            view.show_brake_glow,
            view.show_sparks,
            view.show_tire_marks,
            view.show_aero_flow,
        ],
    );
    w.end_obj();
}

#[inline(never)]
pub fn write_rig_config_json(w: &mut JsonWriter, config: &RigConfigV3) {
    w.begin_obj();
    w.key("spec");
    write_spec_json(w, &config.spec);
    w.key("setup");
    write_setup_json(w, &config.setup);
    w.key("condition");
    write_condition_json(w, &config.condition);
    w.key("input");
    write_input_json(w, &config.input);
    w.key("view");
    write_view_json(w, &config.view);
    w.end_obj();
}

/// Full v3 load preserving explicit experiment input without serde.
pub fn load_config_v3_lite(input: &JVal) -> Result<ConfigLiteOutcome, WireError> {
    clean_config_lite(
        input,
        &RigConfigV3::default(),
        "config",
        "spec,setup,condition,input,view",
        true,
        true,
        true,
        ExcitationMode::NormalizedReplay,
    )
}

/// Partial spec/setup/condition/view patch without serde.
pub fn apply_config_patch_lite(
    base: &RigConfigV3,
    patch: &JVal,
) -> Result<ConfigLiteOutcome, WireError> {
    clean_config_lite(
        patch,
        base,
        "config",
        "spec,setup,condition,view",
        false,
        false,
        true,
        ExcitationMode::NormalizedReplay,
    )
}

/// Input patch without serde (strict public input rules: derived `impulseKind` forbidden).
pub fn apply_input_patch_lite(
    base: &InputV3,
    patch: &JVal,
    current_time: Scalar,
) -> Result<InputLiteOutcome, WireError> {
    apply_input_patch_lite_with_mode(base, patch, current_time, ExcitationMode::PublicInput)
}

/// Parses a full or patched `InputV3` carried on `EpisodeSolveRequest.input`.
/// Uses `ExcitationMode::SweepBase` so both normalized `InputV3` objects (which include
/// derived `impulseKind`, matching TS `validateInput`) and compact inputs omitting
/// `impulseKind` are accepted while still validating any supplied `impulseKind`.
pub fn parse_episode_input_lite(input: &JVal) -> Result<InputLiteOutcome, WireError> {
    apply_input_patch_lite_with_mode(&InputV3::default(), input, 0.0, ExcitationMode::SweepBase)
}

fn apply_input_patch_lite_with_mode(
    base: &InputV3,
    patch: &JVal,
    current_time: Scalar,
    excitation_mode: ExcitationMode,
) -> Result<InputLiteOutcome, WireError> {
    reject_dangerous_keys(patch, "input")?;
    let object = expect_object(patch, "input")?;
    let mut ctx = CleanCtx::new(NumberMode::Strict, false);
    ctx.unknown_csv(object, "input", INPUT_KEYS_CSV);
    let mut next = base.clone();

    if obj_contains_key(object, "steerDeg") {
        next.steer_deg = strict_optional_number(
            object,
            "steerDeg",
            "input",
            next.steer_deg,
            -18.0,
            18.0,
            &mut ctx.warnings,
        )?;
    } else if obj_contains_key(object, "steer") {
        next.steer_deg = strict_optional_number(
            object,
            "steer",
            "input",
            next.steer_deg,
            -18.0,
            18.0,
            &mut ctx.warnings,
        )?;
    }
    if obj_contains_key(object, "steerHold") {
        next.steer_hold = strict_patch_bool(object, "steerHold", "input")?;
    }
    if obj_contains_key(object, "throttle") {
        next.throttle = strict_optional_number(
            object,
            "throttle",
            "input",
            next.throttle,
            0.0,
            1.0,
            &mut ctx.warnings,
        )?;
    }
    if obj_contains_key(object, "brake") {
        next.brake = strict_optional_number(
            object,
            "brake",
            "input",
            next.brake,
            0.0,
            1.0,
            &mut ctx.warnings,
        )?;
    }

    let preference = if obj_contains_key(object, "excitationLoop") {
        Some(strict_patch_bool(object, "excitationLoop", "input")?)
    } else {
        None
    };
    if let Some(value) = preference {
        next.excitation_loop = value;
    }
    match obj_get(object, "excitation") {
        None => {
            if let Some(value) = preference {
                let expired = next.excitation.as_ref().is_some_and(|excitation| {
                    !value && current_time >= excitation.start_time + excitation.duration
                });
                if expired {
                    // The runtime owner clears its impulse at this same boundary.
                    next.excitation = None;
                } else if let Some(excitation) = next.excitation.as_mut() {
                    excitation.r#loop = value;
                }
            }
        }
        Some(JVal::Null) => next.excitation = None,
        Some(value @ JVal::Obj(_)) => {
            let excitation = normalize_excitation_inner(
                value,
                next.excitation_loop,
                current_time,
                "input.excitation",
                excitation_mode,
                &mut ctx.warnings,
            )?;
            next.excitation = Some(excitation);
        }
        Some(_) => {
            return Err(WireError::bad_config(
                "input.excitation",
                "excitation must be an object or null",
            ))
        }
    }
    match obj_get(object, "program") {
        None => {}
        Some(JVal::Null) => next.program = None,
        Some(value @ JVal::Obj(_)) => {
            let prog = parse_program_lite(value, "input.program")?;
            next.program = Some(Arc::new(prog));
        }
        Some(_) => {
            return Err(WireError::bad_config(
                "input.program",
                "program must be an object or null",
            ))
        }
    }
    Ok(InputLiteOutcome {
        input: next.clone(),
        effective_loop: next.excitation.map(|item| item.r#loop),
        warnings: ctx.warnings,
    })
}

/// Parses a `RigConfigV3` directly from an already-normalized or wire JSON object via cleaner rules.
pub fn parse_rig_config_v3_lite(input: &JVal) -> Result<RigConfigV3, WireError> {
    Ok(load_config_v3_lite(input)?.config)
}

/// Strictly parses a normalized sweep base `{ spec, setup, condition, input }` without fallbacks.
#[inline(never)]
pub fn parse_sweep_base_lite(
    base: &JVal,
) -> Result<(SpecV3, SetupV3, ConditionV3, InputV3), WireError> {
    let outcome = clean_config_lite(
        base,
        &RigConfigV3::default(),
        "base",
        "spec,setup,condition,input",
        true,
        true,
        false,
        ExcitationMode::SweepBase,
    )?;
    if let Some(warning) = outcome.warnings.first() {
        return Err(WireError::bad_config(
            warning.path.clone(),
            warning.message.clone(),
        ));
    }
    let spec_obj = expect_object(base, "base").ok().and_then(|root| match obj_get(root, "spec") {
        Some(JVal::Obj(entries)) => Some(entries.as_slice()),
        _ => None,
    });
    if let Some(so) = spec_obj {
        if obj_get(so, "chassisPreset").and_then(JVal::as_str)
            != Some(outcome.config.spec.chassis_preset.as_str())
        {
            return Err(WireError::bad_config(
                "spec.chassisPreset",
                "chassisPreset does not match numeric spec values",
            ));
        }
    }
    Ok((
        outcome.config.spec,
        outcome.config.setup,
        outcome.config.condition,
        outcome.config.input,
    ))
}

#[cfg(feature = "std")]
pub fn config_to_value(config: &RigConfigV3) -> Value {
    let mut value =
        serde_json::to_value(config).expect("normalized RigConfigV3 is JSON serializable");
    if let Some(view) = value.get_mut("view").and_then(Value::as_object_mut) {
        view.insert(
            "playbackRate".to_owned(),
            serde_json::json!(config.view.playback_rate.value()),
        );
    }
    value
}

#[cfg(feature = "std")]
pub fn flat_v08_to_value(config: &RigConfigV3) -> Value {
    let mut value =
        serde_json::to_value(config.to_flat_v08()).expect("FlatStateV08 is JSON serializable");
    if let Some(flat) = value.as_object_mut() {
        flat.insert(
            "playbackRate".to_owned(),
            serde_json::json!(config.view.playback_rate.value()),
        );
    }
    value
}

/// Full v3 load preserves explicit experiment input and checks impulseKind.
#[cfg(feature = "std")]
pub fn load_config_v3(input: &Value) -> Result<ConfigOutcome, WireError> {
    let lite = load_config_v3_lite(&json_lite::from_serde_value(input))?;
    Ok(ConfigOutcome {
        config: config_to_value(&lite.config),
        warnings: lite.warnings,
    })
}

/// Partial spec/setup/condition/view patch. Input uses apply_input_patch.
#[cfg(feature = "std")]
pub fn apply_config_patch(base: &RigConfigV3, patch: &Value) -> Result<ConfigOutcome, WireError> {
    let lite = apply_config_patch_lite(base, &json_lite::from_serde_value(patch))?;
    Ok(ConfigOutcome {
        config: config_to_value(&lite.config),
        warnings: lite.warnings,
    })
}

/// Explicit replay/sweep input restore; no automatic-storage clearing occurs.
#[cfg(feature = "std")]
pub fn load_experiment_input(
    input: &Value,
    current_time: Scalar,
) -> Result<InputOutcome, WireError> {
    let jval = json_lite::from_serde_value(input);
    reject_dangerous_keys(&jval, "input")?;
    let object = expect_object(&jval, "input")?;
    let mut ctx = CleanCtx::new(NumberMode::Strict, false);
    let normalized = clean_input(
        object,
        &InputV3::default(),
        &mut ctx,
        current_time,
        ExcitationMode::NormalizedReplay,
    )?;
    Ok(InputOutcome {
        input: serde_json::to_value(&normalized).expect("InputV3 is JSON serializable"),
        effective_loop: normalized.excitation.map(|item| item.r#loop),
        warnings: ctx.warnings,
    })
}

#[cfg(feature = "std")]
pub fn normalize_excitation(
    input: &Value,
    default_loop: bool,
    current_time: Scalar,
) -> Result<ExcitationOutcome, WireError> {
    let jval = json_lite::from_serde_value(input);
    reject_dangerous_keys(&jval, "excitation")?;
    let mut warnings = Vec::new();
    let excitation = normalize_excitation_inner(
        &jval,
        default_loop,
        current_time,
        "excitation",
        ExcitationMode::PublicInput,
        &mut warnings,
    )?;
    Ok(ExcitationOutcome {
        excitation: serde_json::to_value(excitation).expect("ExcitationSpec is JSON serializable"),
        warnings,
    })
}

#[cfg(feature = "std")]
pub fn import_replay_excitation(
    input: &Value,
    current_time: Scalar,
) -> Result<ExcitationOutcome, WireError> {
    let jval = json_lite::from_serde_value(input);
    reject_dangerous_keys(&jval, "excitation")?;
    let mut warnings = Vec::new();
    let excitation = normalize_excitation_inner(
        &jval,
        false,
        current_time,
        "excitation",
        ExcitationMode::NormalizedReplay,
        &mut warnings,
    )?;
    Ok(ExcitationOutcome {
        excitation: serde_json::to_value(excitation).expect("ExcitationSpec is JSON serializable"),
        warnings,
    })
}

/// Construct first and return a new value, so errors cannot leave half a patch.
#[cfg(feature = "std")]
pub fn apply_input_patch(
    base: &InputV3,
    patch: &Value,
    current_time: Scalar,
) -> Result<InputOutcome, WireError> {
    let lite = apply_input_patch_lite(base, &json_lite::from_serde_value(patch), current_time)?;
    Ok(InputOutcome {
        input: serde_json::to_value(lite.input).expect("InputV3 is JSON serializable"),
        effective_loop: lite.effective_loop,
        warnings: lite.warnings,
    })
}

#[cfg(feature = "std")]
pub fn storage_write_plan(config: &RigConfigV3, app_version: &str) -> Vec<StorageWrite> {
    let setup = serde_json::json!({
        "schemaVersion": STORAGE_SCHEMA_VERSION,
        "appVersion": app_version,
        "spec": config.spec,
        "setup": config.setup,
    });
    let condition = serde_json::json!({
        "schemaVersion": STORAGE_SCHEMA_VERSION,
        "condition": config.condition,
    });
    let view = serde_json::json!({
        "schemaVersion": STORAGE_SCHEMA_VERSION,
        "view": config_to_value(config).get("view").cloned().expect("serialized view"),
    });
    [
        (STORAGE_KEY_SETUP_V3, setup),
        (STORAGE_KEY_CONDITION_V3, condition),
        (STORAGE_KEY_VIEW_V3, view),
    ]
    .into_iter()
    .map(|(key, value)| StorageWrite {
        key: key.to_owned(),
        value: serde_json::to_string(&value).expect("storage plan is JSON serializable"),
    })
    .collect()
}

/// Storage is a JSON object of raw JSON strings; null means an absent key.
#[cfg(feature = "std")]
pub fn migrate_storage(storage: &Value, app_version: &str) -> Result<MigrationOutcome, WireError> {
    let object = storage
        .as_object()
        .ok_or_else(|| WireError::bad_config("storage", "expected a JSON object"))?;
    for key in object.keys() {
        if matches!(key.as_str(), "__proto__" | "constructor" | "prototype") {
            return Err(WireError::bad_config(
                field_path("storage", key),
                "dangerous prototype-related storage key is forbidden",
            ));
        }
    }
    let layered_exists = LAYERED_KEYS.iter().any(|key| raw_present(object, key));
    let mut config = RigConfigV3::default();
    let mut warnings = Vec::new();
    let mut errors = Vec::new();
    let mut wanted = [false; 3];

    if layered_exists {
        let setup = migrate_setup_group(object);
        config.spec = setup.spec;
        config.setup = setup.setup;
        warnings.extend(setup.warnings);
        errors.extend(setup.errors);
        wanted[0] = setup.write;

        let condition = migrate_condition_group(object);
        config.condition = condition.value;
        warnings.extend(condition.warnings);
        errors.extend(condition.errors);
        wanted[1] = condition.write;

        let view = migrate_view_group(object);
        config.view = view.value;
        warnings.extend(view.warnings);
        errors.extend(view.errors);
        wanted[2] = view.write;
    } else if raw_present(object, STORAGE_KEY_V1) {
        match parse_raw(object, STORAGE_KEY_V1).and_then(clean_v1) {
            Ok((cleaned, mut diagnostics)) => {
                config = cleaned;
                config.input = InputV3::default();
                warnings.append(&mut diagnostics);
                wanted = [true; 3];
            }
            Err(error) => errors.push(error),
        }
    }

    let read_only = !errors.is_empty();
    let writes = if read_only {
        Vec::new()
    } else {
        wanted
            .into_iter()
            .zip(storage_write_plan(&config, app_version))
            .filter_map(|(wanted, write)| wanted.then_some(write))
            .collect()
    };
    Ok(MigrationOutcome {
        config: config_to_value(&config),
        flat_v08: flat_v08_to_value(&config),
        writes,
        warnings,
        errors,
        read_only,
    })
}

#[derive(Clone, Copy)]
enum NumberMode {
    Strict,
    #[cfg(feature = "std")]
    Legacy,
}

#[cold]
#[inline(never)]
fn clamped_range_msg(low: Scalar, high: Scalar) -> String {
    let mut out = Vec::from(&b"finite number clamped to ["[..]);
    json_lite::push_f64_into(&mut out, low);
    out.extend_from_slice(b", ");
    json_lite::push_f64_into(&mut out, high);
    out.push(b']');
    String::from_utf8(out).unwrap_or_default()
}

#[cold]
#[inline(never)]
fn warn_at(
    warnings: &mut Vec<ConfigWarning>,
    layer: &str,
    key: &str,
    code: ConfigWarningCode,
    message: &str,
) {
    warnings.push(ConfigWarning::new(field_path(layer, key), code, message));
}

#[cold]
#[inline(never)]
fn bad_config_at(layer: &str, key: &str, message: &str) -> WireError {
    WireError::bad_config(field_path(layer, key), message)
}

struct CleanCtx {
    number_mode: NumberMode,
    full: bool,
    warnings: Vec<ConfigWarning>,
}

impl CleanCtx {
    fn new(number_mode: NumberMode, full: bool) -> Self {
        Self {
            number_mode,
            full,
            warnings: Vec::new(),
        }
    }

    #[cold]
    #[inline(never)]
    fn missing_at(&mut self, layer: &str, key: &str) {
        if self.full {
            warn_at(
                &mut self.warnings,
                layer,
                key,
                ConfigWarningCode::Missing,
                "missing field; base retained",
            );
        }
    }

    #[inline(never)]
    fn number(
        &mut self,
        object: &[(String, JVal)],
        layer: &str,
        key: &str,
        base: Scalar,
        low: Scalar,
        high: Scalar,
    ) -> Scalar {
        let Some(value) = obj_get(object, key) else {
            if self.full {
                self.missing_at(layer, key);
            }
            return base;
        };
        let Some(number) = self.number_value(value) else {
            warn_at(
                &mut self.warnings,
                layer,
                key,
                ConfigWarningCode::InvalidType,
                "expected a finite number; base retained",
            );
            return base;
        };
        let clamped = fs01_math::scalar::clamp(number, low, high);
        if clamped != number {
            self.warnings.push(ConfigWarning::new(
                field_path(layer, key),
                ConfigWarningCode::Clamped,
                clamped_range_msg(low, high),
            ));
        }
        clamped
    }

    fn number_value(&self, value: &JVal) -> Option<Scalar> {
        match self.number_mode {
            NumberMode::Strict => strict_number_value(value),
            #[cfg(feature = "std")]
            NumberMode::Legacy => {
                let sv = json_lite::to_serde_value(value);
                legacy_number_value(&sv)
            }
        }
    }

    #[inline(never)]
    fn boolean(&mut self, object: &[(String, JVal)], layer: &str, key: &str, base: bool) -> bool {
        match obj_get(object, key) {
            None => {
                if self.full {
                    self.missing_at(layer, key);
                }
                base
            }
            Some(JVal::Bool(value)) => *value,
            Some(_) => {
                warn_at(
                    &mut self.warnings,
                    layer,
                    key,
                    ConfigWarningCode::InvalidType,
                    "expected boolean; base retained",
                );
                base
            }
        }
    }

    #[inline(never)]
    fn enum_idx(
        &mut self,
        object: &[(String, JVal)],
        layer: &str,
        key: &str,
        base: usize,
        parse: fn(&str) -> Option<usize>,
    ) -> usize {
        match obj_get(object, key) {
            None => {
                if self.full {
                    self.missing_at(layer, key);
                }
                base
            }
            Some(JVal::Str(value)) => parse(value).unwrap_or_else(|| {
                warn_at(
                    &mut self.warnings,
                    layer,
                    key,
                    ConfigWarningCode::InvalidEnum,
                    "unknown enum; base retained",
                );
                base
            }),
            Some(_) => {
                warn_at(
                    &mut self.warnings,
                    layer,
                    key,
                    ConfigWarningCode::InvalidType,
                    "expected enum string; base retained",
                );
                base
            }
        }
    }

    fn playback_rate(&mut self, object: &[(String, JVal)], base: PlaybackRate) -> PlaybackRate {
        match obj_get(object, "playbackRate") {
            None => {
                if self.full {
                    self.missing_at("view", "playbackRate");
                }
                base
            }
            Some(value) => match self.number_value(value) {
                Some(number) => PlaybackRate::nearest(number),
                None => {
                    warn_at(
                        &mut self.warnings,
                        "view",
                        "playbackRate",
                        ConfigWarningCode::InvalidType,
                        "expected finite number; base playback rate retained",
                    );
                    base
                }
            },
        }
    }

    #[inline(never)]
    fn unknown_csv(&mut self, object: &[(String, JVal)], layer: &str, allowed_csv: &str) {
        unknown_fields_csv(object, layer, allowed_csv, &mut self.warnings);
    }
}

#[inline(never)]
fn unknown_fields_csv(
    object: &[(String, JVal)],
    layer: &str,
    allowed_csv: &str,
    warnings: &mut Vec<ConfigWarning>,
) {
    for (key, _) in object {
        if !allowed_csv.split(',').any(|allowed| allowed == key.as_str()) {
            warn_at(
                warnings,
                layer,
                key,
                ConfigWarningCode::UnknownField,
                "unknown field ignored",
            );
        }
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
#[allow(clippy::too_many_arguments)]
fn clean_config_lite(
    input: &JVal,
    base: &RigConfigV3,
    root_name: &str,
    allowed_root_csv: &str,
    full: bool,
    include_input: bool,
    include_view: bool,
    exc_mode: ExcitationMode,
) -> Result<ConfigLiteOutcome, WireError> {
    reject_dangerous_keys(input, root_name)?;
    let object = expect_object(input, root_name)?;
    let mut ctx = CleanCtx::new(NumberMode::Strict, full);
    let unknown_prefix = if root_name == "config" { "" } else { root_name };
    ctx.unknown_csv(object, unknown_prefix, allowed_root_csv);

    let (spec, setup) = clean_spec_setup(
        layer_object(object, "spec", &mut ctx)?,
        layer_object(object, "setup", &mut ctx)?,
        &base.spec,
        &base.setup,
        &mut ctx,
    );
    let condition = match layer_object(object, "condition", &mut ctx)? {
        Some(value) => clean_condition(value, &base.condition, &mut ctx),
        None => base.condition,
    };
    let view = if include_view {
        match layer_object(object, "view", &mut ctx)? {
            Some(value) => clean_view(value, &base.view, &mut ctx),
            None => base.view,
        }
    } else {
        base.view
    };
    let input = if include_input {
        match layer_object(object, "input", &mut ctx)? {
            Some(value) => clean_input(value, &base.input, &mut ctx, 0.0, exc_mode)?,
            None => base.input.clone(),
        }
    } else {
        base.input.clone()
    };
    Ok(ConfigLiteOutcome {
        config: RigConfigV3 {
            spec,
            setup,
            condition,
            input,
            view,
        },
        warnings: ctx.warnings,
    })
}

fn layer_object<'a>(
    root: &'a [(String, JVal)],
    layer: &str,
    ctx: &mut CleanCtx,
) -> Result<Option<&'a [(String, JVal)]>, WireError> {
    match obj_get(root, layer) {
        None => {
            if ctx.full {
                ctx.missing_at("", layer);
            }
            Ok(None)
        }
        Some(JVal::Obj(value)) => Ok(Some(value.as_slice())),
        Some(_) => {
            ctx.warnings.push(ConfigWarning::new(
                layer,
                ConfigWarningCode::InvalidType,
                "expected layer object; base layer retained",
            ));
            Ok(None)
        }
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn clean_spec_setup(
    spec_object: Option<&[(String, JVal)]>,
    setup_object: Option<&[(String, JVal)]>,
    base_spec: &SpecV3,
    base_setup: &SetupV3,
    ctx: &mut CleanCtx,
) -> (SpecV3, SetupV3) {
    let mut spec = *base_spec;
    let mut setup = *base_setup;
    if let Some(object) = spec_object {
        ctx.unknown_csv(object, "spec", SPEC_KEYS_CSV);
        let selected = ChassisPreset::VARIANTS[ctx.enum_idx(
            object,
            "spec",
            "chassisPreset",
            spec.chassis_preset as usize,
            ChassisPreset::parse_idx,
        )];
        let valid_preset = matches!(
            obj_get(object, "chassisPreset"),
            Some(JVal::Str(value)) if ChassisPreset::from_str(value).is_some()
        );
        if valid_preset {
            match selected {
                ChassisPreset::Modern => spec = SpecV3::modern(),
                ChassisPreset::Lightweight => spec = SpecV3::lightweight(),
                ChassisPreset::Custom => {}
            }
        }
        spec_numbers_clean(object, &mut spec, ctx);
    }
    if let Some(object) = setup_object {
        ctx.unknown_csv(object, "setup", SETUP_KEYS_CSV);
        setup_numbers_clean(object, &mut setup, ctx);
        setup.tire_compound = TireCompound::VARIANTS[ctx.enum_idx(
            object,
            "setup",
            "tireCompound",
            setup.tire_compound as usize,
            TireCompound::parse_idx,
        )];
        const SETUP_BOUNDS_B: [(Scalar, Scalar); 3] = [(48.0, 68.0), (0.0, 100.0), (38.0, 52.0)];
        let mut vb = [setup.brake_bias, setup.aero_level, setup.aero_balance];
        ctx.numbers_csv(object, "setup", SETUP_NUM_B_CSV, &SETUP_BOUNDS_B, &mut vb);
        setup.brake_bias = vb[0];
        setup.aero_level = vb[1];
        setup.aero_balance = vb[2];

        let valid_dry = spec_object
            .and_then(|value| obj_get(value, "dryMass"))
            .and_then(|value| ctx.number_value(value))
            .is_some();
        let valid_fuel = obj_get(object, "fuelMass")
            .and_then(|value| ctx.number_value(value))
            .is_some();
        if !valid_dry && !valid_fuel && obj_contains_key(object, "mass") {
            let target = ctx.number(
                object,
                "setup",
                "mass",
                spec.dry_mass + setup.fuel_mass,
                580.0,
                1110.0,
            );
            let mut dry = target - setup.fuel_mass;
            if !(580.0..=1000.0).contains(&dry) {
                dry = fs01_math::scalar::clamp(dry, 580.0, 1000.0);
                setup.fuel_mass = fs01_math::scalar::clamp(target - dry, 0.0, 110.0);
            }
            spec.dry_mass = dry;
        }
    }
    spec.chassis_preset = detect_chassis_preset(&spec);
    (spec, setup)
}

impl CleanCtx {
    #[inline(never)]
    fn numbers_csv(
        &mut self,
        object: &[(String, JVal)],
        section: &str,
        keys_csv: &str,
        bounds: &[(Scalar, Scalar)],
        vals: &mut [Scalar],
    ) {
        for (key, (&(low, high), val)) in keys_csv.split(',').zip(bounds.iter().zip(vals.iter_mut()))
        {
            *val = self.number(object, section, key, *val, low, high);
        }
    }

    #[inline(never)]
    fn booleans_csv(
        &mut self,
        object: &[(String, JVal)],
        section: &str,
        keys_csv: &str,
        vals: &mut [bool],
    ) {
        for (key, val) in keys_csv.split(',').zip(vals.iter_mut()) {
            *val = self.boolean(object, section, key, *val);
        }
    }
}

#[inline(never)]
fn spec_numbers_clean(object: &[(String, JVal)], spec: &mut SpecV3, ctx: &mut CleanCtx) {
    const BOUNDS: [(Scalar, Scalar); 12] = [
        (3.20, 3.90),
        (1.45, 1.75),
        (1.40, 1.72),
        (0.31, 0.39),
        (0.24, 0.50),
        (0.24, 0.50),
        (580.0, 1000.0),
        (0.80, 1.20),
        (2000.0, 6000.0),
        (8000.0, 22000.0),
        (1.0, 6.0),
        (0.4, 2.0),
    ];
    let mut vals = [
        spec.wheelbase,
        spec.track_front,
        spec.track_rear,
        spec.wheel_radius,
        spec.tire_width_f,
        spec.tire_width_r,
        spec.dry_mass,
        spec.inertia_scale,
        spec.max_drive_torque,
        spec.max_brake_torque,
        spec.aero_ref_cl_a,
        spec.aero_ref_cd_a,
    ];
    ctx.numbers_csv(object, "spec", SPEC_NUM_CSV, &BOUNDS, &mut vals);
    spec.wheelbase = vals[0];
    spec.track_front = vals[1];
    spec.track_rear = vals[2];
    spec.wheel_radius = vals[3];
    spec.tire_width_f = vals[4];
    spec.tire_width_r = vals[5];
    spec.dry_mass = vals[6];
    spec.inertia_scale = vals[7];
    spec.max_drive_torque = vals[8];
    spec.max_brake_torque = vals[9];
    spec.aero_ref_cl_a = vals[10];
    spec.aero_ref_cd_a = vals[11];
}

#[inline(never)]
fn setup_numbers_clean(object: &[(String, JVal)], setup: &mut SetupV3, ctx: &mut CleanCtx) {
    const BOUNDS: [(Scalar, Scalar); 14] = [
        (0.0, 110.0),
        (40.0, 55.0),
        (0.15, 0.60),
        (-0.12, 0.12),
        (50.0, 320.0),
        (50.0, 320.0),
        (0.05, 1.20),
        (0.05, 1.20),
        (0.0, 100.0),
        (0.0, 100.0),
        (15.0, 60.0),
        (20.0, 80.0),
        (15.0, 55.0),
        (15.0, 55.0),
    ];
    let mut vals = [
        setup.fuel_mass,
        setup.front_weight_pct,
        setup.cg_height,
        setup.cg_lateral,
        setup.wheel_rate_f,
        setup.wheel_rate_r,
        setup.damping_f,
        setup.damping_r,
        setup.arb_front,
        setup.arb_rear,
        setup.ride_height_f,
        setup.ride_height_r,
        setup.bump_stop_gap_f,
        setup.bump_stop_gap_r,
    ];
    ctx.numbers_csv(object, "setup", SETUP_NUM_A_CSV, &BOUNDS, &mut vals);
    setup.fuel_mass = vals[0];
    setup.front_weight_pct = vals[1];
    setup.cg_height = vals[2];
    setup.cg_lateral = vals[3];
    setup.wheel_rate_f = vals[4];
    setup.wheel_rate_r = vals[5];
    setup.damping_f = vals[6];
    setup.damping_r = vals[7];
    setup.arb_front = vals[8];
    setup.arb_rear = vals[9];
    setup.ride_height_f = vals[10];
    setup.ride_height_r = vals[11];
    setup.bump_stop_gap_f = vals[12];
    setup.bump_stop_gap_r = vals[13];
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn clean_condition(
    object: &[(String, JVal)],
    base: &ConditionV3,
    ctx: &mut CleanCtx,
) -> ConditionV3 {
    ctx.unknown_csv(object, "condition", CONDITION_KEYS_CSV);
    let mut out = *base;
    out.venue = Venue::VARIANTS[ctx.enum_idx(
        object,
        "condition",
        "venue",
        out.venue as usize,
        Venue::parse_idx,
    )];
    out.regime = Regime::VARIANTS[ctx.enum_idx(
        object,
        "condition",
        "regime",
        out.regime as usize,
        Regime::parse_idx,
    )];
    const COND_BOUNDS_A: [(Scalar, Scalar); 2] = [(-10.0, 10.0), (-10.0, 10.0)];
    let mut va = [out.slope, out.bank];
    ctx.numbers_csv(object, "condition", "slope,bank", &COND_BOUNDS_A, &mut va);
    out.slope = va[0];
    out.bank = va[1];
    out.surface_grip = if obj_contains_key(object, "surfaceGrip") {
        ctx.number(
            object,
            "condition",
            "surfaceGrip",
            out.surface_grip,
            0.20,
            1.80,
        )
    } else if obj_contains_key(object, "friction") {
        ctx.number(
            object,
            "condition",
            "friction",
            out.surface_grip,
            0.20,
            1.80,
        )
    } else {
        if ctx.full {
            ctx.missing_at("condition", "surfaceGrip");
        }
        out.surface_grip
    };
    const COND_BOUNDS_B: [(Scalar, Scalar); 3] = [(0.0, 330.0), (-4.5, 4.5), (0.0, 2000.0)];
    let mut vb = [out.speed_kph, out.target_lat_g, out.turn_radius_m];
    ctx.numbers_csv(
        object,
        "condition",
        "speedKph,targetLatG,turnRadiusM",
        &COND_BOUNDS_B,
        &mut vb,
    );
    out.speed_kph = vb[0];
    out.target_lat_g = vb[1];
    out.turn_radius_m = vb[2];
    out.speed_hold = ctx.boolean(object, "condition", "speedHold", out.speed_hold);
    out
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn clean_view(object: &[(String, JVal)], base: &ViewV3, ctx: &mut CleanCtx) -> ViewV3 {
    ctx.unknown_csv(object, "view", VIEW_KEYS_CSV);
    let mut out = *base;
    out.units = LoadUnit::VARIANTS[ctx.enum_idx(
        object,
        "view",
        "units",
        out.units as usize,
        LoadUnit::parse_idx,
    )];
    let mut ba = [
        out.xray,
        out.show_loads,
        out.show_tire_forces,
        out.show_aero_co_p,
        out.show_cg,
        out.show_labels,
        out.show_parts,
        out.show_tires,
    ];
    ctx.booleans_csv(
        object,
        "view",
        "xray,showLoads,showTireForces,showAeroCoP,showCG,showLabels,showParts,showTires",
        &mut ba,
    );
    out.xray = ba[0];
    out.show_loads = ba[1];
    out.show_tire_forces = ba[2];
    out.show_aero_co_p = ba[3];
    out.show_cg = ba[4];
    out.show_labels = ba[5];
    out.show_parts = ba[6];
    out.show_tires = ba[7];
    out.camera_mode = CameraMode::VARIANTS[ctx.enum_idx(
        object,
        "view",
        "cameraMode",
        out.camera_mode as usize,
        CameraMode::parse_idx,
    )];
    out.playback_rate = ctx.playback_rate(object, out.playback_rate);
    out.render_backend = RenderBackend::VARIANTS[ctx.enum_idx(
        object,
        "view",
        "renderBackend",
        out.render_backend as usize,
        RenderBackend::parse_idx,
    )];
    out.quality_preset = QualityPreset::VARIANTS[ctx.enum_idx(
        object,
        "view",
        "qualityPreset",
        out.quality_preset as usize,
        QualityPreset::parse_idx,
    )];
    let mut bb = [
        out.show_brake_glow,
        out.show_sparks,
        out.show_tire_marks,
        out.show_aero_flow,
    ];
    ctx.booleans_csv(
        object,
        "view",
        "showBrakeGlow,showSparks,showTireMarks,showAeroFlow",
        &mut bb,
    );
    out.show_brake_glow = bb[0];
    out.show_sparks = bb[1];
    out.show_tire_marks = bb[2];
    out.show_aero_flow = bb[3];
    out
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn clean_input(
    object: &[(String, JVal)],
    base: &InputV3,
    ctx: &mut CleanCtx,
    current_time: Scalar,
    excitation_mode: ExcitationMode,
) -> Result<InputV3, WireError> {
    ctx.unknown_csv(object, "input", INPUT_KEYS_CSV);
    let mut out = base.clone();
    out.steer_deg = if obj_contains_key(object, "steerDeg") {
        ctx.number(object, "input", "steerDeg", out.steer_deg, -18.0, 18.0)
    } else if obj_contains_key(object, "steer") {
        ctx.number(object, "input", "steer", out.steer_deg, -18.0, 18.0)
    } else {
        if ctx.full {
            ctx.missing_at("input", "steerDeg");
        }
        out.steer_deg
    };
    out.steer_hold = ctx.boolean(object, "input", "steerHold", out.steer_hold);
    out.throttle = ctx.number(object, "input", "throttle", out.throttle, 0.0, 1.0);
    out.brake = ctx.number(object, "input", "brake", out.brake, 0.0, 1.0);
    out.excitation_loop = ctx.boolean(object, "input", "excitationLoop", out.excitation_loop);
    match obj_get(object, "excitation") {
        None => {
            if ctx.full {
                ctx.missing_at("input", "excitation");
            }
        }
        Some(JVal::Null) => out.excitation = None,
        Some(value @ JVal::Obj(_)) => {
            out.excitation = Some(normalize_excitation_inner(
                value,
                out.excitation_loop,
                current_time,
                "input.excitation",
                excitation_mode,
                &mut ctx.warnings,
            )?);
        }
        Some(_) => {
            return Err(WireError::bad_config(
                "input.excitation",
                "expected normalized excitation object or null",
            ))
        }
    }
    match obj_get(object, "program") {
        None => {}
        Some(JVal::Null) => out.program = None,
        Some(value @ JVal::Obj(_)) => {
            let prog = parse_program_lite(value, "input.program")?;
            out.program = Some(Arc::new(prog));
        }
        Some(_) => {
            return Err(WireError::bad_config(
                "input.program",
                "expected excitation program object or null",
            ))
        }
    }
    Ok(out)
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn parse_curve_lite(
    val: &JVal,
    path: &str,
    min_y: Scalar,
    max_y: Scalar,
) -> Result<PiecewiseCurveV1, WireError> {
    let obj = expect_object(val, path)?;
    for (k, _) in obj {
        if !matches!(k.as_str(), "keyframes" | "segments" | "clampOutside") {
            return Err(WireError::bad_config(path, "unknown field on PiecewiseCurveV1"));
        }
    }
    let clamp_outside = match obj_get(obj, "clampOutside") {
        None => None,
        Some(JVal::Bool(b)) => Some(*b),
        Some(_) => return Err(WireError::bad_config(path, "clampOutside must be boolean")),
    };
    let Some(kfs_arr) = obj_get(obj, "keyframes").and_then(JVal::as_array) else {
        return Err(WireError::bad_config(path, "keyframes array required"));
    };
    if kfs_arr.len() < 2 || kfs_arr.len() > MAX_CURVE_KEYFRAMES {
        return Err(WireError::bad_config(
            path,
            "keyframes must have between 2 and 64 entries",
        ));
    }
    let mut keyframes = Vec::with_capacity(kfs_arr.len());
    let mut prev_x = Scalar::NEG_INFINITY;
    for kf_val in kfs_arr {
        let kf_obj = expect_object(kf_val, path)?;
        let Some(x) = obj_get(kf_obj, "x").and_then(JVal::as_f64) else {
            return Err(WireError::bad_config(path, "keyframe.x must be finite number"));
        };
        let Some(y) = obj_get(kf_obj, "y").and_then(JVal::as_f64) else {
            return Err(WireError::bad_config(path, "keyframe.y must be finite number"));
        };
        if !(0.0..=MAX_PROGRAM_SPAN).contains(&x) || x <= prev_x {
            return Err(WireError::bad_config(
                path,
                "keyframe.x must be strictly increasing within [0, 10000]",
            ));
        }
        if !(min_y..=max_y).contains(&y) {
            return Err(WireError::bad_config(path, "keyframe.y out of valid range"));
        }
        prev_x = x;
        keyframes.push(CurveKeyframeV1 { x, y });
    }
    let Some(segs_arr) = obj_get(obj, "segments").and_then(JVal::as_array) else {
        return Err(WireError::bad_config(path, "segments array required"));
    };
    if segs_arr.len() != keyframes.len() - 1 {
        return Err(WireError::bad_config(
            path,
            "segments length must equal keyframes.length - 1",
        ));
    }
    let amp_bound = (max_y - min_y).abs();
    let mut segments = Vec::with_capacity(segs_arr.len());
    for seg_val in segs_arr {
        let seg_obj = expect_object(seg_val, path)?;
        for (k, _) in seg_obj {
            if !matches!(k.as_str(), "kind" | "amplitude" | "cycles" | "freqStart" | "freqEnd") {
                return Err(WireError::bad_config(path, "unknown field on CurveSegmentV1"));
            }
        }
        let Some(kind_str) = obj_get(seg_obj, "kind").and_then(JVal::as_str) else {
            return Err(WireError::bad_config(path, "segment.kind string required"));
        };
        let Some(kind) = CurveSegmentKind::from_str(kind_str) else {
            return Err(WireError::bad_config(path, "invalid segment.kind"));
        };
        let amplitude = match obj_get(seg_obj, "amplitude") {
            None => None,
            Some(v) => {
                let Some(a) = v.as_f64() else {
                    return Err(WireError::bad_config(path, "segment.amplitude must be finite"));
                };
                if a < -amp_bound || a > amp_bound {
                    return Err(WireError::bad_config(path, "segment.amplitude out of range"));
                }
                Some(a)
            }
        };
        let cycles = match obj_get(seg_obj, "cycles") {
            None => None,
            Some(v) => {
                let Some(c) = v.as_f64() else {
                    return Err(WireError::bad_config(path, "segment.cycles must be finite"));
                };
                if !(0.0..=MAX_SEGMENT_CYCLES).contains(&c) {
                    return Err(WireError::bad_config(path, "segment.cycles out of range"));
                }
                Some(c)
            }
        };
        let freq_start = match obj_get(seg_obj, "freqStart") {
            None => None,
            Some(v) => {
                let Some(f) = v.as_f64() else {
                    return Err(WireError::bad_config(path, "segment.freqStart must be finite"));
                };
                if !(0.0..=MAX_SEGMENT_FREQ).contains(&f) {
                    return Err(WireError::bad_config(path, "segment.freqStart out of range"));
                }
                Some(f)
            }
        };
        let freq_end = match obj_get(seg_obj, "freqEnd") {
            None => None,
            Some(v) => {
                let Some(f) = v.as_f64() else {
                    return Err(WireError::bad_config(path, "segment.freqEnd must be finite"));
                };
                if !(0.0..=MAX_SEGMENT_FREQ).contains(&f) {
                    return Err(WireError::bad_config(path, "segment.freqEnd out of range"));
                }
                Some(f)
            }
        };
        segments.push(CurveSegmentV1 {
            kind,
            amplitude,
            cycles,
            freq_start,
            freq_end,
        });
    }
    Ok(PiecewiseCurveV1 {
        keyframes,
        segments,
        clamp_outside,
    })
}

fn parse_opt_curve_lite(
    obj: &[(String, JVal)],
    key: &str,
    path: &str,
    min_y: Scalar,
    max_y: Scalar,
) -> Result<Option<PiecewiseCurveV1>, WireError> {
    match obj_get(obj, key) {
        None | Some(JVal::Null) => Ok(None),
        Some(v) => Ok(Some(parse_curve_lite(v, path, min_y, max_y)?)),
    }
}

fn parse_corner_channel_lite(
    val: &JVal,
    path: &str,
    min_y: Scalar,
    max_y: Scalar,
) -> Result<(Option<WheelDispatchMode>, [Option<PiecewiseCurveV1>; 4]), WireError> {
    let obj = expect_object(val, path)?;
    for (k, _) in obj {
        if !matches!(k.as_str(), "dispatchMode" | "corners") {
            return Err(WireError::bad_config(path, "unknown field on corner channel"));
        }
    }
    let dispatch_mode = match obj_get(obj, "dispatchMode") {
        None => None,
        Some(v) => {
            let Some(s) = v.as_str() else {
                return Err(WireError::bad_config(path, "dispatchMode must be string"));
            };
            let Some(mode) = WheelDispatchMode::from_str(s) else {
                return Err(WireError::bad_config(path, "invalid dispatchMode"));
            };
            Some(mode)
        }
    };
    let Some(arr) = obj_get(obj, "corners").and_then(JVal::as_array) else {
        return Err(WireError::bad_config(path, "corners array of length 4 required"));
    };
    if arr.len() != 4 {
        return Err(WireError::bad_config(path, "corners must have exactly 4 entries"));
    }
    let mut corners: [Option<PiecewiseCurveV1>; 4] = [None, None, None, None];
    for (i, slot) in arr.iter().enumerate() {
        if !matches!(slot, JVal::Null) {
            corners[i] = Some(parse_curve_lite(slot, path, min_y, max_y)?);
        }
    }
    Ok((dispatch_mode, corners))
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn parse_program_lite(val: &JVal, path: &str) -> Result<ExcitationProgramV1, WireError> {
    let obj = expect_object(val, path)?;
    for (k, _) in obj {
        if !matches!(
            k.as_str(),
            "version"
                | "domain"
                | "startTime"
                | "span"
                | "tailDurationS"
                | "road"
                | "grip"
                | "aero"
                | "driver"
        ) {
            return Err(WireError::bad_config(path, "unknown field on ExcitationProgramV1"));
        }
    }
    let Some(version_f) = obj_get(obj, "version").and_then(JVal::as_f64) else {
        return Err(WireError::bad_config(path, "program.version = 1 required"));
    };
    if version_f != 1.0 {
        return Err(WireError::bad_config(path, "program.version must be 1"));
    }
    let Some(domain_str) = obj_get(obj, "domain").and_then(JVal::as_str) else {
        return Err(WireError::bad_config(path, "program.domain string required"));
    };
    let Some(domain) = ExcitationDomain::from_str(domain_str) else {
        return Err(WireError::bad_config(path, "invalid program.domain"));
    };
    let start_time = match obj_get(obj, "startTime") {
        None | Some(JVal::Null) => None,
        Some(v) => {
            let Some(t) = v.as_f64() else {
                return Err(WireError::bad_config(path, "program.startTime must be finite"));
            };
            if t < 0.0 {
                return Err(WireError::bad_config(path, "program.startTime must be >= 0"));
            }
            Some(t)
        }
    };
    let Some(span) = obj_get(obj, "span").and_then(JVal::as_f64) else {
        return Err(WireError::bad_config(path, "program.span must be finite"));
    };
    if !(MIN_PROGRAM_SPAN..=MAX_PROGRAM_SPAN).contains(&span) {
        return Err(WireError::bad_config(path, "program.span out of range"));
    }
    let Some(tail_duration_s) = obj_get(obj, "tailDurationS").and_then(JVal::as_f64) else {
        return Err(WireError::bad_config(path, "program.tailDurationS must be finite"));
    };
    if !(0.0..=MAX_PROGRAM_TAIL_S).contains(&tail_duration_s) {
        return Err(WireError::bad_config(path, "program.tailDurationS out of range"));
    }

    let road = match obj_get(obj, "road") {
        None | Some(JVal::Null) => None,
        Some(v) => {
            let (dispatch_mode, corners) =
                parse_corner_channel_lite(v, "input.program.road", ROAD_MM_MIN, ROAD_MM_MAX)?;
            Some(RoadHeightChannelV1 {
                dispatch_mode,
                corners,
            })
        }
    };
    let grip = match obj_get(obj, "grip") {
        None | Some(JVal::Null) => None,
        Some(v) => {
            let (dispatch_mode, corners) =
                parse_corner_channel_lite(v, "input.program.grip", GRIP_SCALE_MIN, GRIP_SCALE_MAX)?;
            Some(DecoupledGripChannelV1 {
                dispatch_mode,
                corners,
            })
        }
    };
    let aero = match obj_get(obj, "aero") {
        None | Some(JVal::Null) => None,
        Some(v) => {
            let aobj = expect_object(v, "input.program.aero")?;
            for (k, _) in aobj {
                if !matches!(k.as_str(), "clScale" | "copDeltaPct") {
                    return Err(WireError::bad_config(
                        "input.program.aero",
                        "unknown field on aero channel",
                    ));
                }
            }
            let cl_scale = parse_opt_curve_lite(
                aobj,
                "clScale",
                "input.program.aero.clScale",
                CL_SCALE_MIN,
                CL_SCALE_MAX,
            )?;
            let cop_delta_pct = parse_opt_curve_lite(
                aobj,
                "copDeltaPct",
                "input.program.aero.copDeltaPct",
                COP_DELTA_PCT_MIN,
                COP_DELTA_PCT_MAX,
            )?;
            Some(AeroDisturbanceChannelV1 {
                cl_scale,
                cop_delta_pct,
            })
        }
    };
    let driver = match obj_get(obj, "driver") {
        None | Some(JVal::Null) => None,
        Some(v) => {
            let dobj = expect_object(v, "input.program.driver")?;
            for (k, _) in dobj {
                if !matches!(k.as_str(), "steerDeg" | "throttle" | "brake") {
                    return Err(WireError::bad_config(
                        "input.program.driver",
                        "unknown field on driver channel",
                    ));
                }
            }
            let steer_deg = parse_opt_curve_lite(
                dobj,
                "steerDeg",
                "input.program.driver.steerDeg",
                STEER_DEG_MIN,
                STEER_DEG_MAX,
            )?;
            let throttle = parse_opt_curve_lite(
                dobj,
                "throttle",
                "input.program.driver.throttle",
                0.0,
                1.0,
            )?;
            let brake = parse_opt_curve_lite(
                dobj,
                "brake",
                "input.program.driver.brake",
                0.0,
                1.0,
            )?;
            Some(DriverInputChannelV1 {
                steer_deg,
                throttle,
                brake,
            })
        }
    };

    Ok(ExcitationProgramV1 {
        version: 1,
        domain,
        start_time,
        span,
        tail_duration_s,
        road,
        grip,
        aero,
        driver,
    })
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum ExcitationMode {
    PublicInput,
    NormalizedReplay,
    SweepBase,
}

#[derive(Clone, Copy)]
pub struct ExcitationPresetMeta {
    pub label: &'static str,
    pub venue: Option<&'static str>,
    pub regime: Option<&'static str>,
    pub speed_kph: Scalar,
    pub speed_hold: bool,
    pub duration: Scalar,
    pub continuous_loop: bool,
    param_speed_kph: Scalar,
    amplitude_mm: Scalar,
    pulse_length_m: Scalar,
    f_end_hz: Scalar,
    sweep_duration: Option<Scalar>,
    steer_deg: Scalar,
    throttle_peak: Scalar,
    brake_peak: Scalar,
}

impl ExcitationPresetMeta {
    #[allow(clippy::too_many_arguments)]
    const fn row(
        label: &'static str,
        venue: Option<&'static str>,
        regime: Option<&'static str>,
        speed_kph: Scalar,
        speed_hold: bool,
        duration: Scalar,
        continuous_loop: bool,
        param_speed_kph: Scalar,
        amplitude_mm: Scalar,
        pulse_length_m: Scalar,
        f_end_hz: Scalar,
        sweep_duration: Option<Scalar>,
        steer_deg: Scalar,
        throttle_peak: Scalar,
        brake_peak: Scalar,
    ) -> Self {
        Self {
            label,
            venue,
            regime,
            speed_kph,
            speed_hold,
            duration,
            continuous_loop,
            param_speed_kph,
            amplitude_mm,
            pulse_length_m,
            f_end_hz,
            sweep_duration,
            steer_deg,
            throttle_peak,
            brake_peak,
        }
    }
}

const PRESET_TABLE: [ExcitationPresetMeta; 17] = [
    ExcitationPresetMeta::row("单侧吃路肩", None, None, 120.0, false, 1.8, true, 120.0, 25.0, 2.2, 8.0, None, 6.0, 1.0, 1.0),
    ExcitationPresetMeta::row("连续锯齿路肩", None, None, 110.0, false, 2.2, true, 110.0, 18.0, 2.2, 8.0, None, 6.0, 1.0, 1.0),
    ExcitationPresetMeta::row("同相升沉扫频", None, None, 0.0, false, 4.0, true, 120.0, 10.0, 2.2, 8.0, Some(3.2), 6.0, 1.0, 1.0),
    ExcitationPresetMeta::row("反相侧倾激励", None, None, 0.0, false, 3.5, true, 120.0, 12.0, 2.2, 6.0, Some(2.7), 6.0, 1.0, 1.0),
    ExcitationPresetMeta::row("垂向脉冲", None, None, 0.0, false, 0.12, true, 120.0, 0.0, 2.2, 8.0, None, 6.0, 1.0, 1.0),
    ExcitationPresetMeta::row("侧倾脉冲", None, None, 0.0, false, 0.12, true, 120.0, 0.0, 2.2, 8.0, None, 6.0, 1.0, 1.0),
    ExcitationPresetMeta::row("俯仰脉冲", None, None, 0.0, false, 0.12, true, 120.0, 0.0, 2.2, 8.0, None, 6.0, 1.0, 1.0),
    ExcitationPresetMeta::row("起步加速", Some("provingGround"), Some("static"), 0.0, false, 3.8, false, 120.0, 0.0, 2.2, 8.0, None, 6.0, 0.64, 1.0),
    ExcitationPresetMeta::row("高速重刹", Some("provingGround"), Some("cruise"), 200.0, false, 4.5, false, 200.0, 0.0, 2.2, 8.0, None, 6.0, 1.0, 0.345),
    ExcitationPresetMeta::row("带刹入弯", Some("provingGround"), Some("cruise"), 160.0, false, 3.5, false, 160.0, 0.0, 2.2, 8.0, None, 3.2, 1.0, 0.32),
    ExcitationPresetMeta::row("阶跃转向", Some("provingGround"), Some("cruise"), 140.0, true, 3.5, false, 140.0, 0.0, 2.2, 8.0, None, 2.2, 1.0, 1.0),
    ExcitationPresetMeta::row("S 弯翻身", Some("provingGround"), Some("cruise"), 150.0, true, 3.4, true, 150.0, 0.0, 2.2, 8.0, None, 2.2, 1.0, 1.0),
    ExcitationPresetMeta::row("出弯给油", Some("provingGround"), Some("cruise"), 85.0, false, 3.2, false, 85.0, 0.0, 2.2, 8.0, None, 3.2, 0.34, 1.0),
    ExcitationPresetMeta::row("300→80 高速重刹", Some("provingGround"), Some("cruise"), 300.0, false, 3.4, false, 300.0, 0.0, 2.2, 8.0, None, 6.0, 1.0, 0.385),
    ExcitationPresetMeta::row("290 高速吃路肩", Some("provingGround"), Some("cruise"), 290.0, true, 1.8, true, 290.0, 22.0, 3.0, 8.0, None, 6.0, 1.0, 1.0),
    ExcitationPresetMeta::row("90 慢弯阶跃", Some("provingGround"), Some("cruise"), 90.0, true, 3.2, false, 90.0, 0.0, 2.2, 8.0, None, 3.8, 1.0, 1.0),
    ExcitationPresetMeta::row("240 快弯阶跃", Some("provingGround"), Some("cruise"), 240.0, true, 3.2, false, 240.0, 0.0, 2.2, 8.0, None, 1.2, 1.0, 1.0),
];

#[must_use]
#[inline(never)]
pub fn excitation_preset_meta(kind: ExcitationKind) -> &'static ExcitationPresetMeta {
    &PRESET_TABLE[kind as usize]
}

fn preset_duration(kind: ExcitationKind) -> Scalar {
    excitation_preset_meta(kind).duration
}

fn preset_loop_mode(kind: ExcitationKind) -> LoopMode {
    if excitation_preset_meta(kind).continuous_loop {
        LoopMode::Continuous
    } else {
        LoopMode::Reset
    }
}

#[inline(never)]
fn preset_for(kind: ExcitationKind, duration: Scalar) -> ExcitationSpec {
    let m = excitation_preset_meta(kind);
    ExcitationSpec {
        kind,
        start_time: 0.0,
        duration,
        r#loop: false,
        loop_mode: if m.continuous_loop {
            LoopMode::Continuous
        } else {
            LoopMode::Reset
        },
        cycle_count: 1,
        params: ExcitationParams {
            amplitude_mm: m.amplitude_mm,
            speed_kph: m.param_speed_kph,
            side: ExcitationSide::Left,
            pulse_length_m: m.pulse_length_m,
            freq_hz: 8.0,
            cycles: 6.0,
            f_start_hz: 1.0,
            f_end_hz: m.f_end_hz,
            sweep_duration: m.sweep_duration.unwrap_or_else(|| (duration - 0.8).max(0.5)),
            scale: 1.0,
            steer_deg: m.steer_deg,
            throttle_peak: m.throttle_peak,
            brake_peak: m.brake_peak,
            speed_hold: m.speed_hold,
            impulse_kind: kind.impulse_kind(),
        },
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn normalize_excitation_inner(
    input: &JVal,
    default_loop: bool,
    current_time: Scalar,
    prefix: &str,
    mode: ExcitationMode,
    warnings: &mut Vec<ConfigWarning>,
) -> Result<ExcitationSpec, WireError> {
    let object = expect_object(input, prefix)?;
    const EXCITATION_KEYS_CSV: &str = "kind,startTime,duration,loop,loopMode,cycleCount,params";
    unknown_fields_csv(object, prefix, EXCITATION_KEYS_CSV, warnings);

    let kind = match obj_get(object, "kind") {
        Some(JVal::Str(value)) => ExcitationKind::from_str(value)
            .ok_or_else(|| bad_config_at(prefix, "kind", "unknown excitation kind"))?,
        Some(_) => return Err(bad_config_at(prefix, "kind", "kind must be a string")),
        None => return Err(bad_config_at(prefix, "kind", "kind is required")),
    };
    let duration = match obj_get(object, "duration") {
        None | Some(JVal::Null) => preset_duration(kind),
        Some(value) => {
            let number = required_strict_number(value, prefix, "duration")?;
            let clamped = number.max(0.05);
            if number != clamped {
                warn_at(
                    warnings,
                    prefix,
                    "duration",
                    ConfigWarningCode::Clamped,
                    "duration clamped to at least 0.05 s",
                );
            }
            clamped
        }
    };
    let mut out = preset_for(kind, duration);
    out.start_time = match obj_get(object, "startTime") {
        None | Some(JVal::Null) => {
            if !current_time.is_finite() {
                return Err(bad_config_at(
                    prefix,
                    "startTime",
                    "current simulation time must be finite",
                ));
            }
            current_time
        }
        Some(value) => required_strict_number(value, prefix, "startTime")?,
    };
    out.r#loop = match obj_get(object, "loop") {
        None | Some(JVal::Null) => default_loop,
        Some(JVal::Bool(value)) => *value,
        Some(_) => {
            return Err(bad_config_at(
                prefix,
                "loop",
                "loop must be boolean or null",
            ))
        }
    };
    out.loop_mode = match obj_get(object, "loopMode") {
        None | Some(JVal::Null) => preset_loop_mode(kind),
        Some(JVal::Str(value)) => LoopMode::from_str(value)
            .ok_or_else(|| bad_config_at(prefix, "loopMode", "unknown loop mode"))?,
        Some(_) => {
            return Err(bad_config_at(
                prefix,
                "loopMode",
                "loopMode must be a string or null",
            ))
        }
    };
    out.cycle_count = match obj_get(object, "cycleCount") {
        None | Some(JVal::Null) => 1,
        Some(value) => {
            let number = required_strict_number(value, prefix, "cycleCount")?;
            rounded_cycle_count(number, prefix, "cycleCount", warnings)?
        }
    };

    let empty: &[(String, JVal)] = &[];
    let params = match obj_get(object, "params") {
        None => empty,
        Some(JVal::Obj(value)) => value.as_slice(),
        Some(_) => return Err(bad_config_at(prefix, "params", "params must be an object")),
    };
    const NORMALIZED_PARAM_KEYS_CSV: &str = "amplitudeMm,speedKph,side,pulseLengthM,freqHz,cycles,fStartHz,fEndHz,sweepDuration,scale,steerDeg,throttlePeak,brakePeak,speedHold,impulseKind";
    let public_param_keys =
        &NORMALIZED_PARAM_KEYS_CSV[..NORMALIZED_PARAM_KEYS_CSV.len() - ",impulseKind".len()];
    let params_prefix = field_path(prefix, "params");
    unknown_fields_csv(
        params,
        &params_prefix,
        if mode == ExcitationMode::PublicInput {
            public_param_keys
        } else {
            NORMALIZED_PARAM_KEYS_CSV
        },
        warnings,
    );
    match mode {
        ExcitationMode::PublicInput if obj_contains_key(params, "impulseKind") => {
            return Err(bad_config_at(
                &params_prefix,
                "impulseKind",
                "impulseKind is derived and forbidden in public input",
            ));
        }
        ExcitationMode::NormalizedReplay => {
            let actual = obj_get(params, "impulseKind").ok_or_else(|| {
                bad_config_at(
                    &params_prefix,
                    "impulseKind",
                    "normalized replay must contain impulseKind",
                )
            })?;
            let valid = match kind.impulse_kind() {
                None => actual.is_null(),
                Some(expected) => actual.as_str() == Some(expected.as_str()),
            };
            if !valid {
                return Err(bad_config_at(
                    &params_prefix,
                    "impulseKind",
                    "impulseKind does not match the value derived from kind",
                ));
            }
        }
        ExcitationMode::SweepBase => {
            if let Some(actual) = obj_get(params, "impulseKind") {
                let valid = match kind.impulse_kind() {
                    None => actual.is_null(),
                    Some(expected) => actual.as_str() == Some(expected.as_str()),
                };
                if !valid {
                    return Err(bad_config_at(
                        &params_prefix,
                        "impulseKind",
                        "impulseKind does not match the value derived from kind",
                    ));
                }
            }
        }
        _ => {}
    }

    let mut amp_speed = [out.params.amplitude_mm, out.params.speed_kph];
    strict_opt_numbers_csv(
        params,
        &params_prefix,
        warnings,
        "amplitudeMm,speedKph",
        &[(0.0, 45.0), (0.0, 340.0)],
        &mut amp_speed,
    )?;
    out.params.amplitude_mm = amp_speed[0];
    out.params.speed_kph = amp_speed[1];
    if let Some(value) = obj_get(params, "side") {
        out.params.side = match value {
            JVal::Str(value) => ExcitationSide::from_str(value).ok_or_else(|| {
                bad_config_at(&params_prefix, "side", "unknown excitation side")
            })?,
            _ => return Err(bad_config_at(&params_prefix, "side", "side must be a string")),
        };
    }
    let mut pulse_freq = [out.params.pulse_length_m, out.params.freq_hz];
    strict_opt_numbers_csv(
        params,
        &params_prefix,
        warnings,
        "pulseLengthM,freqHz",
        &[(0.6, 8.0), (1.0, 20.0)],
        &mut pulse_freq,
    )?;
    out.params.pulse_length_m = pulse_freq[0];
    out.params.freq_hz = pulse_freq[1];
    if let Some(value) = obj_get(params, "cycles") {
        let number = required_strict_number(value, &params_prefix, "cycles")?;
        let clamped = fs01_math::scalar::clamp(number.round(), 1.0, 16.0);
        if number != clamped {
            warn_at(
                warnings,
                &params_prefix,
                "cycles",
                ConfigWarningCode::Clamped,
                "cycles rounded and clamped to [1, 16]",
            );
        }
        out.params.cycles = clamped;
    }
    let mut f_band = [out.params.f_start_hz, out.params.f_end_hz];
    strict_opt_numbers_csv(
        params,
        &params_prefix,
        warnings,
        "fStartHz,fEndHz",
        &[(0.5, 15.0), (0.5, 15.0)],
        &mut f_band,
    )?;
    out.params.f_start_hz = f_band[0];
    out.params.f_end_hz = f_band[1];
    let sweep = match obj_get(params, "sweepDuration") {
        Some(value) => required_strict_number(value, &params_prefix, "sweepDuration")?,
        None => out.params.sweep_duration,
    };
    // Legacy clamp gives the lower bound precedence if duration is below 0.2.
    let clamped_sweep = 0.2_f64.max(duration.min(sweep));
    if sweep != clamped_sweep {
        warn_at(
            warnings,
            &params_prefix,
            "sweepDuration",
            ConfigWarningCode::Clamped,
            "sweepDuration clamped against duration",
        );
    }
    out.params.sweep_duration = clamped_sweep;
    let mut exc_tail = [
        out.params.scale,
        out.params.steer_deg,
        out.params.throttle_peak,
        out.params.brake_peak,
    ];
    strict_opt_numbers_csv(
        params,
        &params_prefix,
        warnings,
        "scale,steerDeg,throttlePeak,brakePeak",
        &[(0.2, 2.5), (-18.0, 18.0), (0.0, 1.0), (0.0, 1.0)],
        &mut exc_tail,
    )?;
    out.params.scale = exc_tail[0];
    out.params.steer_deg = exc_tail[1];
    out.params.throttle_peak = exc_tail[2];
    out.params.brake_peak = exc_tail[3];
    if let Some(value) = obj_get(params, "speedHold") {
        out.params.speed_hold = value.as_bool().ok_or_else(|| {
            bad_config_at(&params_prefix, "speedHold", "speedHold must be boolean")
        })?;
    }
    out.params.impulse_kind = kind.impulse_kind();
    Ok(out)
}

#[inline(never)]
fn strict_patch_bool(
    object: &[(String, JVal)],
    key: &str,
    layer: &str,
) -> Result<bool, WireError> {
    obj_get(object, key)
        .and_then(JVal::as_bool)
        .ok_or_else(|| bad_config_at(layer, key, "expected a boolean input field"))
}

#[inline(never)]
fn strict_opt_numbers_csv(
    object: &[(String, JVal)],
    prefix: &str,
    warnings: &mut Vec<ConfigWarning>,
    keys_csv: &str,
    bounds: &[(Scalar, Scalar)],
    values: &mut [Scalar],
) -> Result<(), WireError> {
    for (key, (&(low, high), val)) in keys_csv.split(',').zip(bounds.iter().zip(values.iter_mut()))
    {
        *val = strict_optional_number(object, key, prefix, *val, low, high, warnings)?;
    }
    Ok(())
}

#[inline(never)]
fn strict_optional_number(
    object: &[(String, JVal)],
    key: &str,
    layer: &str,
    base: Scalar,
    low: Scalar,
    high: Scalar,
    warnings: &mut Vec<ConfigWarning>,
) -> Result<Scalar, WireError> {
    let Some(value) = obj_get(object, key) else {
        return Ok(base);
    };
    let number = required_strict_number(value, layer, key)?;
    let clamped = fs01_math::scalar::clamp(number, low, high);
    if number != clamped {
        warnings.push(ConfigWarning::new(
            field_path(layer, key),
            ConfigWarningCode::Clamped,
            clamped_range_msg(low, high),
        ));
    }
    Ok(clamped)
}

fn rounded_cycle_count(
    number: Scalar,
    layer: &str,
    key: &str,
    warnings: &mut Vec<ConfigWarning>,
) -> Result<u32, WireError> {
    let rounded = number.round();
    if rounded > Scalar::from(u32::MAX) {
        return Err(bad_config_at(
            layer,
            key,
            "cycleCount exceeds u32 normalized representation (unsafeInteger)",
        ));
    }
    let clamped = rounded.max(1.0);
    if number != clamped {
        warn_at(
            warnings,
            layer,
            key,
            ConfigWarningCode::Clamped,
            "cycleCount rounded and clamped to at least one",
        );
    }
    Ok(clamped as u32)
}

#[inline(never)]
fn required_strict_number(value: &JVal, layer: &str, key: &str) -> Result<Scalar, WireError> {
    strict_number_value(value).ok_or_else(|| {
        bad_config_at(
            layer,
            key,
            "expected finite JSON number; strings, booleans and null are forbidden",
        )
    })
}

fn strict_number_value(value: &JVal) -> Option<Scalar> {
    value.as_f64().filter(|number| number.is_finite())
}

#[cfg(feature = "std")]
fn legacy_number_value(value: &Value) -> Option<Scalar> {
    let number = match value {
        Value::Number(_) => value.as_f64()?,
        Value::String(text) => return legacy_string_number(text),
        Value::Bool(value) => Scalar::from(u8::from(*value)),
        Value::Null => 0.0,
        Value::Array(array) => {
            // Array.prototype.toString is Array.prototype.join for JSON values.
            // In particular, [null] and [[]] become the empty string, while
            // multi-element arrays acquire commas and must not use element zero.
            return legacy_string_number(&legacy_array_string(array));
        }
        Value::Object(_) => return None,
    };
    number.is_finite().then_some(number)
}

#[cfg(feature = "std")]
fn legacy_string_number(text: &str) -> Option<Scalar> {
    let trimmed = text.trim_matches(is_ecmascript_whitespace);
    if trimmed.is_empty() {
        return Some(0.0);
    }
    let number = if let Some(digits) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        legacy_radix_number(digits, 16)
    } else if let Some(digits) = trimmed
        .strip_prefix("0b")
        .or_else(|| trimmed.strip_prefix("0B"))
    {
        legacy_radix_number(digits, 2)
    } else if let Some(digits) = trimmed
        .strip_prefix("0o")
        .or_else(|| trimmed.strip_prefix("0O"))
    {
        legacy_radix_number(digits, 8)
    } else {
        // Non-finite spellings and malformed decimal input both become None;
        // the legacy cleaner then retains its base, as Number.isFinite does.
        trimmed.parse::<Scalar>().ok()
    };
    number.filter(|number| number.is_finite())
}

#[cfg(feature = "std")]
fn legacy_radix_number(digits: &str, radix: u32) -> Option<Scalar> {
    if digits.is_empty() {
        return None;
    }
    let mut number = 0.0;
    for character in digits.chars() {
        let digit = character.to_digit(radix)?;
        number = number * Scalar::from(radix) + Scalar::from(digit);
    }
    Some(number)
}

#[cfg(feature = "std")]
fn legacy_array_string(array: &[Value]) -> String {
    let mut output = String::new();
    for (index, value) in array.iter().enumerate() {
        if index != 0 {
            output.push(',');
        }
        match value {
            Value::Null => {}
            Value::Bool(value) => output.push_str(if *value { "true" } else { "false" }),
            Value::Number(number) => {
                if number.as_f64() == Some(0.0) {
                    // JavaScript Number::toString maps negative zero to "0".
                    output.push('0');
                } else {
                    output.push_str(&std::format!("{number}"));
                }
            }
            Value::String(text) => output.push_str(text),
            Value::Array(nested) => output.push_str(&legacy_array_string(nested)),
            Value::Object(_) => output.push_str("[object Object]"),
        }
    }
    output
}

#[cfg(feature = "std")]
fn is_ecmascript_whitespace(character: char) -> bool {
    matches!(
        character,
        '\u{0009}'
            | '\u{000a}'
            | '\u{000b}'
            | '\u{000c}'
            | '\u{000d}'
            | '\u{0020}'
            | '\u{00a0}'
            | '\u{1680}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
            | '\u{2000}'..='\u{200a}'
    )
}

fn expect_object<'a>(
    value: &'a JVal,
    path: &str,
) -> Result<&'a [(String, JVal)], WireError> {
    value
        .as_object()
        .ok_or_else(|| WireError::bad_config(path, "expected a JSON object"))
}

fn reject_dangerous_keys(value: &JVal, path: &str) -> Result<(), WireError> {
    match value {
        JVal::Obj(object) => {
            for (key, value) in object {
                let child_path = field_path(path, key);
                if key == "__proto__" || key == "constructor" || key == "prototype" {
                    return Err(WireError::bad_config(
                        child_path,
                        "dangerous prototype-related key is forbidden",
                    ));
                }
                reject_dangerous_keys(value, &child_path)?;
            }
        }
        JVal::Arr(array) => {
            let mut suffix = Vec::with_capacity(24);
            for (index, value) in array.iter().enumerate() {
                suffix.clear();
                suffix.push(b'[');
                json_lite::push_u64_into(&mut suffix, index as u64);
                suffix.push(b']');
                let mut child_path = String::with_capacity(path.len() + suffix.len());
                child_path.push_str(path);
                if let Ok(s) = core::str::from_utf8(&suffix) {
                    child_path.push_str(s);
                }
                reject_dangerous_keys(value, &child_path)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn field_path(prefix: &str, key: &str) -> String {
    if prefix.is_empty() {
        key.to_owned()
    } else {
        let mut s = String::with_capacity(prefix.len() + 1 + key.len());
        s.push_str(prefix);
        s.push('.');
        s.push_str(key);
        s
    }
}

#[cfg(feature = "std")]
fn raw_present(storage: &Map<String, Value>, key: &str) -> bool {
    matches!(storage.get(key), Some(value) if !value.is_null())
}

#[cfg(feature = "std")]
fn parse_raw(storage: &Map<String, Value>, key: &str) -> Result<Value, WireError> {
    let raw = storage
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| WireError::migration(key, "stored value must be a raw JSON string"))?;
    let value: Value = serde_json::from_str(raw)
        .map_err(|error| WireError::migration(key, std::format!("damaged JSON: {error}")))?;
    reject_dangerous_keys(&json_lite::from_serde_value(&value), key)
        .map_err(WireError::into_migration)?;
    Ok(value)
}

#[cfg(feature = "std")]
fn require_v3_envelope<'a>(
    value: &'a Value,
    key: &str,
    layers: &[&str],
) -> Result<&'a Map<String, Value>, WireError> {
    let root = value
        .as_object()
        .ok_or_else(|| WireError::migration(key, "v3 envelope must be an object"))?;
    if root
        .get("schemaVersion")
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite())
        != Some(3.0)
    {
        return Err(WireError::migration(
            key,
            "v3 envelope requires numeric schemaVersion = 3",
        ));
    }
    for layer in layers {
        if !matches!(root.get(*layer), Some(Value::Object(_))) {
            return Err(WireError::migration(
                field_path(key, layer),
                "v3 envelope is missing its required object layer",
            ));
        }
    }
    let app_version_valid = root.get("appVersion").is_some_and(Value::is_string);
    if key == STORAGE_KEY_SETUP_V3 && !app_version_valid {
        return Err(WireError::migration(
            field_path(key, "appVersion"),
            "setup.v3 requires a string appVersion",
        ));
    }
    Ok(root)
}

#[cfg(feature = "std")]
struct SetupGroup {
    spec: SpecV3,
    setup: SetupV3,
    warnings: Vec<ConfigWarning>,
    errors: Vec<WireError>,
    write: bool,
}

#[cfg(feature = "std")]
fn migrate_setup_group(storage: &Map<String, Value>) -> SetupGroup {
    let mut result = SetupGroup {
        spec: SpecV3::default(),
        setup: SetupV3::default(),
        warnings: Vec::new(),
        errors: Vec::new(),
        write: false,
    };
    if raw_present(storage, STORAGE_KEY_SETUP_V3) {
        match parse_raw(storage, STORAGE_KEY_SETUP_V3).and_then(|value| {
            let root = require_v3_envelope(&value, STORAGE_KEY_SETUP_V3, &["spec", "setup"])?;
            let jroot = match json_lite::from_serde_value(&Value::Object(root.clone())) {
                JVal::Obj(o) => o,
                _ => unreachable!(),
            };
            let mut ctx = CleanCtx::new(NumberMode::Strict, false);
            ctx.unknown_csv(
                &jroot,
                "setupEnvelope",
                "schemaVersion,appVersion,spec,setup",
            );
            let (spec, setup) = clean_spec_setup(
                obj_get(&jroot, "spec").and_then(JVal::as_object),
                obj_get(&jroot, "setup").and_then(JVal::as_object),
                &SpecV3::default(),
                &SetupV3::default(),
                &mut ctx,
            );
            Ok((spec, setup, ctx.warnings))
        }) {
            Ok((spec, setup, warnings)) => {
                result.spec = spec;
                result.setup = setup;
                result.warnings = warnings;
                return result;
            }
            Err(error) => result.errors.push(error),
        }
        if raw_present(storage, STORAGE_KEY_SETUP_V2) {
            match parse_raw(storage, STORAGE_KEY_SETUP_V2).and_then(clean_v2_setup) {
                Ok((spec, setup, warnings)) => {
                    result.spec = spec;
                    result.setup = setup;
                    result.warnings.extend(warnings);
                }
                Err(error) => result.errors.push(error),
            }
        }
        return result;
    }
    if raw_present(storage, STORAGE_KEY_SETUP_V2) {
        match parse_raw(storage, STORAGE_KEY_SETUP_V2).and_then(clean_v2_setup) {
            Ok((spec, setup, warnings)) => {
                result.spec = spec;
                result.setup = setup;
                result.warnings = warnings;
                result.write = true;
            }
            Err(error) => result.errors.push(error),
        }
    } else {
        result.write = true;
    }
    result
}

#[cfg(feature = "std")]
struct LayerGroup<T> {
    value: T,
    warnings: Vec<ConfigWarning>,
    errors: Vec<WireError>,
    write: bool,
}

#[cfg(feature = "std")]
fn migrate_condition_group(storage: &Map<String, Value>) -> LayerGroup<ConditionV3> {
    let mut result = LayerGroup {
        value: ConditionV3::default(),
        warnings: Vec::new(),
        errors: Vec::new(),
        write: false,
    };
    if raw_present(storage, STORAGE_KEY_CONDITION_V3) {
        match parse_raw(storage, STORAGE_KEY_CONDITION_V3).and_then(|value| {
            let root = require_v3_envelope(&value, STORAGE_KEY_CONDITION_V3, &["condition"])?;
            let jroot = match json_lite::from_serde_value(&Value::Object(root.clone())) {
                JVal::Obj(o) => o,
                _ => unreachable!(),
            };
            let mut ctx = CleanCtx::new(NumberMode::Strict, false);
            ctx.unknown_csv(&jroot, "conditionEnvelope", "schemaVersion,condition");
            let layer = obj_get(&jroot, "condition")
                .and_then(JVal::as_object)
                .expect("validated condition");
            Ok((
                clean_condition(layer, &ConditionV3::default(), &mut ctx),
                ctx.warnings,
            ))
        }) {
            Ok((condition, warnings)) => {
                result.value = condition;
                result.warnings = warnings;
                return result;
            }
            Err(error) => result.errors.push(error),
        }
        if raw_present(storage, STORAGE_KEY_CONDITION_V2) {
            match parse_raw(storage, STORAGE_KEY_CONDITION_V2).and_then(clean_v2_condition) {
                Ok((condition, warnings)) => {
                    result.value = condition;
                    result.warnings.extend(warnings);
                }
                Err(error) => result.errors.push(error),
            }
        }
        return result;
    }
    if raw_present(storage, STORAGE_KEY_CONDITION_V2) {
        match parse_raw(storage, STORAGE_KEY_CONDITION_V2).and_then(clean_v2_condition) {
            Ok((condition, warnings)) => {
                result.value = condition;
                result.warnings = warnings;
                result.write = true;
            }
            Err(error) => result.errors.push(error),
        }
    } else {
        result.write = true;
    }
    result
}

#[cfg(feature = "std")]
fn migrate_view_group(storage: &Map<String, Value>) -> LayerGroup<ViewV3> {
    let mut result = LayerGroup {
        value: ViewV3::default(),
        warnings: Vec::new(),
        errors: Vec::new(),
        write: false,
    };
    if raw_present(storage, STORAGE_KEY_VIEW_V3) {
        match parse_raw(storage, STORAGE_KEY_VIEW_V3).and_then(|value| {
            let root = require_v3_envelope(&value, STORAGE_KEY_VIEW_V3, &["view"])?;
            let jroot = match json_lite::from_serde_value(&Value::Object(root.clone())) {
                JVal::Obj(o) => o,
                _ => unreachable!(),
            };
            let mut ctx = CleanCtx::new(NumberMode::Strict, false);
            ctx.unknown_csv(&jroot, "viewEnvelope", "schemaVersion,view");
            let layer = obj_get(&jroot, "view")
                .and_then(JVal::as_object)
                .expect("validated view");
            Ok((clean_view(layer, &ViewV3::default(), &mut ctx), ctx.warnings))
        }) {
            Ok((view, warnings)) => {
                result.value = view;
                result.warnings = warnings;
                return result;
            }
            Err(error) => result.errors.push(error),
        }
        if raw_present(storage, STORAGE_KEY_VIEW_V2) {
            match parse_raw(storage, STORAGE_KEY_VIEW_V2).and_then(clean_v2_view) {
                Ok((view, warnings)) => {
                    result.value = view;
                    result.warnings.extend(warnings);
                }
                Err(error) => result.errors.push(error),
            }
        }
        return result;
    }
    if raw_present(storage, STORAGE_KEY_VIEW_V2) {
        match parse_raw(storage, STORAGE_KEY_VIEW_V2).and_then(clean_v2_view) {
            Ok((view, warnings)) => {
                result.value = view;
                result.warnings = warnings;
                result.write = true;
            }
            Err(error) => result.errors.push(error),
        }
    } else {
        result.write = true;
    }
    result
}

#[cfg(feature = "std")]
fn clean_v2_setup(value: Value) -> Result<(SpecV3, SetupV3, Vec<ConfigWarning>), WireError> {
    let root = value.as_object().ok_or_else(|| {
        WireError::migration(STORAGE_KEY_SETUP_V2, "v2 setup envelope must be an object")
    })?;
    let version = root
        .get("schemaVersion")
        .and_then(legacy_number_value)
        .unwrap_or(0.0);
    let mut warnings = Vec::new();
    warn_unknown_legacy(
        root,
        "setupEnvelope",
        &["schemaVersion", "appVersion", "spec", "setup"],
        &mut warnings,
    );
    let mut merged = Map::new();
    if let Some(spec) = root.get("spec") {
        let spec = spec.as_object().ok_or_else(|| {
            WireError::migration("setupEnvelope.spec", "v2 spec must be an object")
        })?;
        warn_unknown_legacy(spec, "spec", &[], &mut warnings);
        merged.extend(migrate_legacy_modern(spec, version, true));
    }
    if let Some(setup) = root.get("setup") {
        let setup = setup.as_object().ok_or_else(|| {
            WireError::migration("setupEnvelope.setup", "v2 setup must be an object")
        })?;
        warn_unknown_legacy(setup, "setup", &[], &mut warnings);
        merged.extend(setup.clone());
    }
    let (spec_value, setup_value) = split_spec_setup(&merged);
    let jspec = json_lite::from_serde_value(&spec_value);
    let jsetup = json_lite::from_serde_value(&setup_value);
    let mut ctx = CleanCtx::new(NumberMode::Legacy, false);
    let (spec, setup) = clean_spec_setup(
        jspec.as_object(),
        jsetup.as_object(),
        &SpecV3::default(),
        &SetupV3::default(),
        &mut ctx,
    );
    warnings.extend(ctx.warnings);
    Ok((spec, setup, warnings))
}

#[cfg(feature = "std")]
fn filter_keys_csv(root: &Map<String, Value>, allowed_csv: &str) -> Map<String, Value> {
    let mut out = Map::new();
    for (k, v) in root {
        if allowed_csv.split(',').any(|allowed| allowed == k.as_str()) {
            out.insert(k.clone(), v.clone());
        }
    }
    out
}

#[cfg(feature = "std")]
fn clean_v2_condition(value: Value) -> Result<(ConditionV3, Vec<ConfigWarning>), WireError> {
    let root = value.as_object().ok_or_else(|| {
        WireError::migration(
            STORAGE_KEY_CONDITION_V2,
            "v2 condition must be a direct flat object",
        )
    })?;
    let mut warnings = Vec::new();
    warn_unknown_legacy(root, "condition", &[], &mut warnings);
    let filtered = Value::Object(filter_keys_csv(root, CONDITION_KEYS_CSV));
    let jfiltered = json_lite::from_serde_value(&filtered);
    let mut ctx = CleanCtx::new(NumberMode::Legacy, false);
    let condition = clean_condition(
        jfiltered.as_object().expect("object"),
        &ConditionV3::default(),
        &mut ctx,
    );
    warnings.extend(ctx.warnings);
    Ok((condition, warnings))
}

#[cfg(feature = "std")]
fn clean_v2_view(value: Value) -> Result<(ViewV3, Vec<ConfigWarning>), WireError> {
    let root = value.as_object().ok_or_else(|| {
        WireError::migration(STORAGE_KEY_VIEW_V2, "v2 view must be a direct flat object")
    })?;
    let mut warnings = Vec::new();
    warn_unknown_legacy(root, "view", &[], &mut warnings);
    let filtered = Value::Object(filter_keys_csv(root, VIEW_KEYS_CSV));
    let jfiltered = json_lite::from_serde_value(&filtered);
    let mut ctx = CleanCtx::new(NumberMode::Legacy, false);
    let view = clean_view(
        jfiltered.as_object().expect("object"),
        &ViewV3::default(),
        &mut ctx,
    );
    warnings.extend(ctx.warnings);
    Ok((view, warnings))
}

#[cfg(feature = "std")]
fn clean_v1(value: Value) -> Result<(RigConfigV3, Vec<ConfigWarning>), WireError> {
    let root = value
        .as_object()
        .ok_or_else(|| WireError::migration(STORAGE_KEY_V1, "v1 flat state must be an object"))?;
    let version = root
        .get("schemaVersion")
        .and_then(legacy_number_value)
        .unwrap_or(0.0);
    let mut warnings = Vec::new();
    warn_unknown_legacy(
        root,
        "",
        &["schemaVersion", "appVersion", "spec", "setup"],
        &mut warnings,
    );
    let migrated = migrate_legacy_modern(root, version, false);
    let (spec_value, setup_value) = split_spec_setup(&migrated);
    let condition_value = Value::Object(filter_keys_csv(&migrated, CONDITION_KEYS_CSV));
    let view_value = Value::Object(filter_keys_csv(&migrated, VIEW_KEYS_CSV));
    let jspec = json_lite::from_serde_value(&spec_value);
    let jsetup = json_lite::from_serde_value(&setup_value);
    let jcond = json_lite::from_serde_value(&condition_value);
    let jview = json_lite::from_serde_value(&view_value);
    let mut ctx = CleanCtx::new(NumberMode::Legacy, false);
    let (spec, setup) = clean_spec_setup(
        jspec.as_object(),
        jsetup.as_object(),
        &SpecV3::default(),
        &SetupV3::default(),
        &mut ctx,
    );
    let condition = clean_condition(
        jcond.as_object().expect("object"),
        &ConditionV3::default(),
        &mut ctx,
    );
    let view = clean_view(jview.as_object().expect("object"), &ViewV3::default(), &mut ctx);
    warnings.extend(ctx.warnings);
    Ok((
        RigConfigV3 {
            spec,
            setup,
            condition,
            input: InputV3::default(),
            view,
        },
        warnings,
    ))
}

#[cfg(feature = "std")]
fn is_legacy_key(key: &str) -> bool {
    [
        SPEC_KEYS_CSV,
        SETUP_KEYS_CSV,
        CONDITION_KEYS_CSV,
        INPUT_KEYS_CSV,
        VIEW_KEYS_CSV,
    ]
    .into_iter()
    .any(|csv| csv.split(',').any(|k| k == key))
}

#[cfg(feature = "std")]
fn warn_unknown_legacy(
    object: &Map<String, Value>,
    prefix: &str,
    extra_allowed: &[&str],
    warnings: &mut Vec<ConfigWarning>,
) {
    for key in object.keys() {
        if !is_legacy_key(key) && !extra_allowed.contains(&key.as_str()) {
            warnings.push(ConfigWarning::new(
                field_path(prefix, key),
                ConfigWarningCode::UnknownField,
                "unknown legacy field ignored",
            ));
        }
    }
}

#[cfg(feature = "std")]
fn split_spec_setup(object: &Map<String, Value>) -> (Value, Value) {
    let spec = filter_keys_csv(object, SPEC_KEYS_CSV);
    let setup = filter_keys_csv(object, SETUP_KEYS_CSV);
    (Value::Object(spec), Value::Object(setup))
}

#[cfg(feature = "std")]
fn migrate_legacy_modern(
    spec: &Map<String, Value>,
    version: Scalar,
    require_preset: bool,
) -> Map<String, Value> {
    let mut out = spec.clone();
    if version >= 2.0 {
        return out;
    }
    let preset_matches = match spec.get("chassisPreset") {
        Some(Value::String(value)) => value == "modern",
        None | Some(Value::Null) => !require_preset,
        Some(_) => false,
    };
    if !preset_matches {
        return out;
    }
    let geometry_matches = [
        ("wheelbase", 3.55),
        ("trackFront", 1.62),
        ("trackRear", 1.58),
        ("wheelRadius", 0.36),
    ]
    .into_iter()
    .all(|(key, expected)| {
        spec.get(key)
            .and_then(legacy_number_value)
            .is_some_and(|value| (value - expected).abs() <= 1e-4)
    });
    if !geometry_matches {
        return out;
    }
    for (key, expected) in [("tireWidthF", 0.305), ("tireWidthR", 0.405)] {
        if let Some(value) = spec.get(key).filter(|value| !value.is_null()) {
            let matches =
                legacy_number_value(value).is_some_and(|value| (value - expected).abs() <= 1e-4);
            if !matches {
                return out;
            }
        }
    }
    out.insert(
        "chassisPreset".to_owned(),
        Value::String("modern".to_owned()),
    );
    for (key, value) in [
        ("wheelbase", 3.40),
        ("trackFront", 1.60),
        ("trackRear", 1.51),
        ("wheelRadius", 0.355),
        ("tireWidthF", 0.280),
        ("tireWidthR", 0.375),
    ] {
        out.insert(key.to_owned(), serde_json::json!(value));
    }
    out
}
