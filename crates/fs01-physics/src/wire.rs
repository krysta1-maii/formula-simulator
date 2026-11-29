//! Pure JSON wire cleaning, input normalization, and storage migration.
//!
//! No function in this module accesses localStorage. Migration returns data
//! and a write plan; callers own writes and read-back verification.

use crate::config::{
    detect_chassis_preset, CameraMode, ChassisPreset, ConditionV3, ExcitationKind,
    ExcitationParams, ExcitationSide, ExcitationSpec, InputV3, LoadUnit, LoopMode, PlaybackRate,
    QualityPreset, Regime, RenderBackend, RigConfigV3, SetupV3, SpecV3, TireCompound, Venue,
    ViewV3, STORAGE_SCHEMA_VERSION,
};
use crate::Scalar;
use serde::Serialize;
use serde_json::{Map, Value};
use std::{borrow::ToOwned, format, string::String, vec::Vec};

pub const STORAGE_KEY_V1: &str = "fs01.dynamic.setup.v1";
pub const STORAGE_KEY_SETUP_V2: &str = "fs01.rig.setup.v2";
pub const STORAGE_KEY_CONDITION_V2: &str = "fs01.rig.condition.v2";
pub const STORAGE_KEY_VIEW_V2: &str = "fs01.rig.view.v2";
pub const STORAGE_KEY_SETUP_V3: &str = "fs01.rig.setup.v3";
pub const STORAGE_KEY_CONDITION_V3: &str = "fs01.rig.condition.v3";
pub const STORAGE_KEY_VIEW_V3: &str = "fs01.rig.view.v3";

const LAYERED_KEYS: &[&str] = &[
    STORAGE_KEY_SETUP_V2,
    STORAGE_KEY_CONDITION_V2,
    STORAGE_KEY_VIEW_V2,
    STORAGE_KEY_SETUP_V3,
    STORAGE_KEY_CONDITION_V3,
    STORAGE_KEY_VIEW_V3,
];
const SPEC_KEYS: &[&str] = &[
    "chassisPreset",
    "wheelbase",
    "trackFront",
    "trackRear",
    "wheelRadius",
    "tireWidthF",
    "tireWidthR",
    "dryMass",
    "inertiaScale",
    "maxDriveTorque",
    "maxBrakeTorque",
    "aeroRefClA",
    "aeroRefCdA",
];
const SETUP_KEYS: &[&str] = &[
    "fuelMass",
    "frontWeightPct",
    "cgHeight",
    "cgLateral",
    "wheelRateF",
    "wheelRateR",
    "dampingF",
    "dampingR",
    "arbFront",
    "arbRear",
    "rideHeightF",
    "rideHeightR",
    "bumpStopGapF",
    "bumpStopGapR",
    "tireCompound",
    "brakeBias",
    "aeroLevel",
    "aeroBalance",
    "mass",
];
const CONDITION_KEYS: &[&str] = &[
    "venue",
    "regime",
    "slope",
    "bank",
    "surfaceGrip",
    "friction",
    "speedKph",
    "targetLatG",
    "turnRadiusM",
    "speedHold",
];
const INPUT_KEYS: &[&str] = &[
    "steer",
    "steerDeg",
    "steerHold",
    "throttle",
    "brake",
    "excitationLoop",
    "excitation",
];
const VIEW_KEYS: &[&str] = &[
    "units",
    "xray",
    "showLoads",
    "showTireForces",
    "showAeroCoP",
    "showCG",
    "showLabels",
    "showParts",
    "showTires",
    "cameraMode",
    "playbackRate",
    "renderBackend",
    "qualityPreset",
    "showBrakeGlow",
    "showSparks",
    "showTireMarks",
    "showAeroFlow",
];

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ConfigWarningCode {
    Missing,
    InvalidType,
    InvalidEnum,
    Clamped,
    UnknownField,
    UnsafeInteger,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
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

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
pub enum WireErrorCode {
    #[serde(rename = "E_BAD_CONFIG")]
    BadConfig,
    #[serde(rename = "E_MIGRATION")]
    Migration,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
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

    fn migration(path: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: WireErrorCode::Migration,
            path: path.into(),
            message: message.into(),
        }
    }

    fn into_migration(self) -> Self {
        Self {
            code: WireErrorCode::Migration,
            ..self
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ConfigOutcome {
    pub config: Value,
    pub warnings: Vec<ConfigWarning>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ExcitationOutcome {
    pub excitation: Value,
    pub warnings: Vec<ConfigWarning>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InputOutcome {
    pub input: Value,
    pub effective_loop: Option<bool>,
    pub warnings: Vec<ConfigWarning>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct StorageWrite {
    pub key: String,
    pub value: String,
}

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
pub fn load_config_v3(input: &Value) -> Result<ConfigOutcome, WireError> {
    clean_config(input, &RigConfigV3::default(), true, true)
}

/// Partial spec/setup/condition/view patch. Input uses apply_input_patch.
pub fn apply_config_patch(base: &RigConfigV3, patch: &Value) -> Result<ConfigOutcome, WireError> {
    clean_config(patch, base, false, false)
}

/// Explicit replay/sweep input restore; no automatic-storage clearing occurs.
pub fn load_experiment_input(
    input: &Value,
    current_time: Scalar,
) -> Result<InputOutcome, WireError> {
    reject_dangerous_keys(input, "input")?;
    let object = expect_object(input, "input")?;
    let mut ctx = CleanCtx::new(NumberMode::Strict, false);
    let normalized = clean_input(
        object,
        &InputV3::default(),
        &mut ctx,
        current_time,
        ExcitationMode::NormalizedReplay,
    )?;
    Ok(InputOutcome {
        input: serde_json::to_value(normalized).expect("InputV3 is JSON serializable"),
        effective_loop: normalized.excitation.map(|item| item.r#loop),
        warnings: ctx.warnings,
    })
}

pub fn normalize_excitation(
    input: &Value,
    default_loop: bool,
    current_time: Scalar,
) -> Result<ExcitationOutcome, WireError> {
    reject_dangerous_keys(input, "excitation")?;
    let mut warnings = Vec::new();
    let excitation = normalize_excitation_inner(
        input,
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

pub fn import_replay_excitation(
    input: &Value,
    current_time: Scalar,
) -> Result<ExcitationOutcome, WireError> {
    reject_dangerous_keys(input, "excitation")?;
    let mut warnings = Vec::new();
    let excitation = normalize_excitation_inner(
        input,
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
pub fn apply_input_patch(
    base: &InputV3,
    patch: &Value,
    current_time: Scalar,
) -> Result<InputOutcome, WireError> {
    reject_dangerous_keys(patch, "input")?;
    let object = expect_object(patch, "input")?;
    let mut ctx = CleanCtx::new(NumberMode::Strict, false);
    ctx.unknown(object, "input", INPUT_KEYS);
    let mut next = *base;

    if object.contains_key("steerDeg") {
        next.steer_deg = strict_optional_number(
            object,
            "steerDeg",
            "input",
            next.steer_deg,
            -18.0,
            18.0,
            &mut ctx.warnings,
        )?;
    } else if object.contains_key("steer") {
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
    if object.contains_key("steerHold") {
        next.steer_hold = strict_patch_bool(object, "steerHold", "input")?;
    }
    if object.contains_key("throttle") {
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
    if object.contains_key("brake") {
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

    let preference = if object.contains_key("excitationLoop") {
        Some(strict_patch_bool(object, "excitationLoop", "input")?)
    } else {
        None
    };
    if let Some(value) = preference {
        next.excitation_loop = value;
    }
    match object.get("excitation") {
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
        Some(Value::Null) => next.excitation = None,
        Some(value @ Value::Object(_)) => {
            let excitation = normalize_excitation_inner(
                value,
                next.excitation_loop,
                current_time,
                "input.excitation",
                ExcitationMode::PublicInput,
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
    Ok(InputOutcome {
        input: serde_json::to_value(next).expect("InputV3 is JSON serializable"),
        effective_loop: next.excitation.map(|item| item.r#loop),
        warnings: ctx.warnings,
    })
}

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
pub fn migrate_storage(storage: &Value, app_version: &str) -> Result<MigrationOutcome, WireError> {
    let object = expect_object(storage, "storage")?;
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
    Legacy,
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

    fn missing(&self, path: String) -> Option<ConfigWarning> {
        self.full.then(|| {
            ConfigWarning::new(
                path,
                ConfigWarningCode::Missing,
                "missing field; base retained",
            )
        })
    }

    fn number(
        &mut self,
        object: &Map<String, Value>,
        layer: &str,
        key: &str,
        base: Scalar,
        low: Scalar,
        high: Scalar,
    ) -> Scalar {
        let path = field_path(layer, key);
        let Some(value) = object.get(key) else {
            if let Some(warning) = self.missing(path) {
                self.warnings.push(warning);
            }
            return base;
        };
        let Some(number) = self.number_value(value) else {
            self.warnings.push(ConfigWarning::new(
                path,
                ConfigWarningCode::InvalidType,
                "expected a finite number; base retained",
            ));
            return base;
        };
        let clamped = number.clamp(low, high);
        if clamped != number {
            self.warnings.push(ConfigWarning::new(
                path,
                ConfigWarningCode::Clamped,
                format!("finite number clamped to [{low}, {high}]"),
            ));
        }
        clamped
    }

    fn number_value(&self, value: &Value) -> Option<Scalar> {
        match self.number_mode {
            NumberMode::Strict => strict_number_value(value),
            NumberMode::Legacy => legacy_number_value(value),
        }
    }

    fn boolean(&mut self, object: &Map<String, Value>, layer: &str, key: &str, base: bool) -> bool {
        let path = field_path(layer, key);
        match object.get(key) {
            None => {
                if let Some(warning) = self.missing(path) {
                    self.warnings.push(warning);
                }
                base
            }
            Some(Value::Bool(value)) => *value,
            Some(_) => {
                self.warnings.push(ConfigWarning::new(
                    path,
                    ConfigWarningCode::InvalidType,
                    "expected boolean; base retained",
                ));
                base
            }
        }
    }

    fn enumeration<T: Copy>(
        &mut self,
        object: &Map<String, Value>,
        layer: &str,
        key: &str,
        base: T,
        parse: impl Fn(&str) -> Option<T>,
    ) -> T {
        let path = field_path(layer, key);
        match object.get(key) {
            None => {
                if let Some(warning) = self.missing(path) {
                    self.warnings.push(warning);
                }
                base
            }
            Some(Value::String(value)) => parse(value).unwrap_or_else(|| {
                self.warnings.push(ConfigWarning::new(
                    path,
                    ConfigWarningCode::InvalidEnum,
                    "unknown enum; base retained",
                ));
                base
            }),
            Some(_) => {
                self.warnings.push(ConfigWarning::new(
                    path,
                    ConfigWarningCode::InvalidType,
                    "expected enum string; base retained",
                ));
                base
            }
        }
    }

    fn playback_rate(&mut self, object: &Map<String, Value>, base: PlaybackRate) -> PlaybackRate {
        let path = "view.playbackRate";
        match object.get("playbackRate") {
            None => {
                if let Some(warning) = self.missing(path.to_owned()) {
                    self.warnings.push(warning);
                }
                base
            }
            Some(value) => match self.number_value(value) {
                Some(number) => PlaybackRate::nearest(number),
                None => {
                    self.warnings.push(ConfigWarning::new(
                        path,
                        ConfigWarningCode::InvalidType,
                        "expected finite number; base playback rate retained",
                    ));
                    base
                }
            },
        }
    }

    fn unknown(&mut self, object: &Map<String, Value>, layer: &str, allowed: &[&str]) {
        for key in object.keys() {
            if !allowed.contains(&key.as_str()) {
                self.warnings.push(ConfigWarning::new(
                    field_path(layer, key),
                    ConfigWarningCode::UnknownField,
                    "unknown field ignored",
                ));
            }
        }
    }
}

fn clean_config(
    input: &Value,
    base: &RigConfigV3,
    full: bool,
    include_input: bool,
) -> Result<ConfigOutcome, WireError> {
    reject_dangerous_keys(input, "config")?;
    let object = expect_object(input, "config")?;
    let mut ctx = CleanCtx::new(NumberMode::Strict, full);
    const ROOT_WITH_INPUT: &[&str] = &["spec", "setup", "condition", "input", "view"];
    const ROOT_WITHOUT_INPUT: &[&str] = &["spec", "setup", "condition", "view"];
    ctx.unknown(
        object,
        "",
        if include_input {
            ROOT_WITH_INPUT
        } else {
            ROOT_WITHOUT_INPUT
        },
    );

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
    let view = match layer_object(object, "view", &mut ctx)? {
        Some(value) => clean_view(value, &base.view, &mut ctx),
        None => base.view,
    };
    let input = if include_input {
        match layer_object(object, "input", &mut ctx)? {
            Some(value) => clean_input(
                value,
                &base.input,
                &mut ctx,
                0.0,
                ExcitationMode::NormalizedReplay,
            )?,
            None => base.input,
        }
    } else {
        base.input
    };
    let config = RigConfigV3 {
        spec,
        setup,
        condition,
        input,
        view,
    };
    Ok(ConfigOutcome {
        config: config_to_value(&config),
        warnings: ctx.warnings,
    })
}

fn layer_object<'a>(
    root: &'a Map<String, Value>,
    layer: &str,
    ctx: &mut CleanCtx,
) -> Result<Option<&'a Map<String, Value>>, WireError> {
    match root.get(layer) {
        None => {
            if let Some(warning) = ctx.missing(layer.to_owned()) {
                ctx.warnings.push(warning);
            }
            Ok(None)
        }
        Some(Value::Object(value)) => Ok(Some(value)),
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

fn clean_spec_setup(
    spec_object: Option<&Map<String, Value>>,
    setup_object: Option<&Map<String, Value>>,
    base_spec: &SpecV3,
    base_setup: &SetupV3,
    ctx: &mut CleanCtx,
) -> (SpecV3, SetupV3) {
    let mut spec = *base_spec;
    let mut setup = *base_setup;
    if let Some(object) = spec_object {
        ctx.unknown(object, "spec", SPEC_KEYS);
        let selected = ctx.enumeration(
            object,
            "spec",
            "chassisPreset",
            spec.chassis_preset,
            ChassisPreset::from_str,
        );
        let valid_preset = matches!(
            object.get("chassisPreset"),
            Some(Value::String(value)) if ChassisPreset::from_str(value).is_some()
        );
        if valid_preset {
            match selected {
                ChassisPreset::Modern => spec = SpecV3::modern(),
                ChassisPreset::Lightweight => spec = SpecV3::lightweight(),
                ChassisPreset::Custom => {}
            }
        }
        spec.wheelbase = ctx.number(object, "spec", "wheelbase", spec.wheelbase, 3.20, 3.90);
        spec.track_front = ctx.number(object, "spec", "trackFront", spec.track_front, 1.45, 1.75);
        spec.track_rear = ctx.number(object, "spec", "trackRear", spec.track_rear, 1.40, 1.72);
        spec.wheel_radius =
            ctx.number(object, "spec", "wheelRadius", spec.wheel_radius, 0.31, 0.39);
        spec.tire_width_f = ctx.number(object, "spec", "tireWidthF", spec.tire_width_f, 0.24, 0.50);
        spec.tire_width_r = ctx.number(object, "spec", "tireWidthR", spec.tire_width_r, 0.24, 0.50);
        spec.dry_mass = ctx.number(object, "spec", "dryMass", spec.dry_mass, 580.0, 1000.0);
        spec.inertia_scale = ctx.number(
            object,
            "spec",
            "inertiaScale",
            spec.inertia_scale,
            0.80,
            1.20,
        );
        spec.max_drive_torque = ctx.number(
            object,
            "spec",
            "maxDriveTorque",
            spec.max_drive_torque,
            2000.0,
            6000.0,
        );
        spec.max_brake_torque = ctx.number(
            object,
            "spec",
            "maxBrakeTorque",
            spec.max_brake_torque,
            8000.0,
            22000.0,
        );
        spec.aero_ref_cl_a = ctx.number(object, "spec", "aeroRefClA", spec.aero_ref_cl_a, 1.0, 6.0);
        spec.aero_ref_cd_a = ctx.number(object, "spec", "aeroRefCdA", spec.aero_ref_cd_a, 0.4, 2.0);
    }
    if let Some(object) = setup_object {
        ctx.unknown(object, "setup", SETUP_KEYS);
        setup.fuel_mass = ctx.number(object, "setup", "fuelMass", setup.fuel_mass, 0.0, 110.0);
        setup.front_weight_pct = ctx.number(
            object,
            "setup",
            "frontWeightPct",
            setup.front_weight_pct,
            40.0,
            55.0,
        );
        setup.cg_height = ctx.number(object, "setup", "cgHeight", setup.cg_height, 0.15, 0.60);
        setup.cg_lateral = ctx.number(object, "setup", "cgLateral", setup.cg_lateral, -0.12, 0.12);
        setup.wheel_rate_f = ctx.number(
            object,
            "setup",
            "wheelRateF",
            setup.wheel_rate_f,
            50.0,
            320.0,
        );
        setup.wheel_rate_r = ctx.number(
            object,
            "setup",
            "wheelRateR",
            setup.wheel_rate_r,
            50.0,
            320.0,
        );
        setup.damping_f = ctx.number(object, "setup", "dampingF", setup.damping_f, 0.05, 1.20);
        setup.damping_r = ctx.number(object, "setup", "dampingR", setup.damping_r, 0.05, 1.20);
        setup.arb_front = ctx.number(object, "setup", "arbFront", setup.arb_front, 0.0, 100.0);
        setup.arb_rear = ctx.number(object, "setup", "arbRear", setup.arb_rear, 0.0, 100.0);
        setup.ride_height_f = ctx.number(
            object,
            "setup",
            "rideHeightF",
            setup.ride_height_f,
            15.0,
            60.0,
        );
        setup.ride_height_r = ctx.number(
            object,
            "setup",
            "rideHeightR",
            setup.ride_height_r,
            20.0,
            80.0,
        );
        setup.bump_stop_gap_f = ctx.number(
            object,
            "setup",
            "bumpStopGapF",
            setup.bump_stop_gap_f,
            15.0,
            55.0,
        );
        setup.bump_stop_gap_r = ctx.number(
            object,
            "setup",
            "bumpStopGapR",
            setup.bump_stop_gap_r,
            15.0,
            55.0,
        );
        setup.tire_compound = ctx.enumeration(
            object,
            "setup",
            "tireCompound",
            setup.tire_compound,
            TireCompound::from_str,
        );
        setup.brake_bias = ctx.number(object, "setup", "brakeBias", setup.brake_bias, 48.0, 68.0);
        setup.aero_level = ctx.number(object, "setup", "aeroLevel", setup.aero_level, 0.0, 100.0);
        setup.aero_balance = ctx.number(
            object,
            "setup",
            "aeroBalance",
            setup.aero_balance,
            38.0,
            52.0,
        );

        let valid_dry = spec_object
            .and_then(|value| value.get("dryMass"))
            .and_then(|value| ctx.number_value(value))
            .is_some();
        let valid_fuel = object
            .get("fuelMass")
            .and_then(|value| ctx.number_value(value))
            .is_some();
        if !valid_dry && !valid_fuel && object.contains_key("mass") {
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
                dry = dry.clamp(580.0, 1000.0);
                setup.fuel_mass = (target - dry).clamp(0.0, 110.0);
            }
            spec.dry_mass = dry;
        }
    }
    spec.chassis_preset = detect_chassis_preset(&spec);
    (spec, setup)
}

fn clean_condition(
    object: &Map<String, Value>,
    base: &ConditionV3,
    ctx: &mut CleanCtx,
) -> ConditionV3 {
    ctx.unknown(object, "condition", CONDITION_KEYS);
    let mut out = *base;
    out.venue = ctx.enumeration(object, "condition", "venue", out.venue, Venue::from_str);
    out.regime = ctx.enumeration(object, "condition", "regime", out.regime, Regime::from_str);
    out.slope = ctx.number(object, "condition", "slope", out.slope, -10.0, 10.0);
    out.bank = ctx.number(object, "condition", "bank", out.bank, -10.0, 10.0);
    out.surface_grip = if object.contains_key("surfaceGrip") {
        ctx.number(
            object,
            "condition",
            "surfaceGrip",
            out.surface_grip,
            0.20,
            1.80,
        )
    } else if object.contains_key("friction") {
        ctx.number(
            object,
            "condition",
            "friction",
            out.surface_grip,
            0.20,
            1.80,
        )
    } else {
        if let Some(warning) = ctx.missing("condition.surfaceGrip".to_owned()) {
            ctx.warnings.push(warning);
        }
        out.surface_grip
    };
    out.speed_kph = ctx.number(object, "condition", "speedKph", out.speed_kph, 0.0, 330.0);
    out.target_lat_g = ctx.number(
        object,
        "condition",
        "targetLatG",
        out.target_lat_g,
        -4.5,
        4.5,
    );
    out.turn_radius_m = ctx.number(
        object,
        "condition",
        "turnRadiusM",
        out.turn_radius_m,
        0.0,
        2000.0,
    );
    out.speed_hold = ctx.boolean(object, "condition", "speedHold", out.speed_hold);
    out
}

fn clean_view(object: &Map<String, Value>, base: &ViewV3, ctx: &mut CleanCtx) -> ViewV3 {
    ctx.unknown(object, "view", VIEW_KEYS);
    let mut out = *base;
    out.units = ctx.enumeration(object, "view", "units", out.units, LoadUnit::from_str);
    out.xray = ctx.boolean(object, "view", "xray", out.xray);
    out.show_loads = ctx.boolean(object, "view", "showLoads", out.show_loads);
    out.show_tire_forces = ctx.boolean(object, "view", "showTireForces", out.show_tire_forces);
    out.show_aero_co_p = ctx.boolean(object, "view", "showAeroCoP", out.show_aero_co_p);
    out.show_cg = ctx.boolean(object, "view", "showCG", out.show_cg);
    out.show_labels = ctx.boolean(object, "view", "showLabels", out.show_labels);
    out.show_parts = ctx.boolean(object, "view", "showParts", out.show_parts);
    out.show_tires = ctx.boolean(object, "view", "showTires", out.show_tires);
    out.camera_mode = ctx.enumeration(
        object,
        "view",
        "cameraMode",
        out.camera_mode,
        CameraMode::from_str,
    );
    out.playback_rate = ctx.playback_rate(object, out.playback_rate);
    out.render_backend = ctx.enumeration(
        object,
        "view",
        "renderBackend",
        out.render_backend,
        RenderBackend::from_str,
    );
    out.quality_preset = ctx.enumeration(
        object,
        "view",
        "qualityPreset",
        out.quality_preset,
        QualityPreset::from_str,
    );
    out.show_brake_glow = ctx.boolean(object, "view", "showBrakeGlow", out.show_brake_glow);
    out.show_sparks = ctx.boolean(object, "view", "showSparks", out.show_sparks);
    out.show_tire_marks = ctx.boolean(object, "view", "showTireMarks", out.show_tire_marks);
    out.show_aero_flow = ctx.boolean(object, "view", "showAeroFlow", out.show_aero_flow);
    out
}

fn clean_input(
    object: &Map<String, Value>,
    base: &InputV3,
    ctx: &mut CleanCtx,
    current_time: Scalar,
    excitation_mode: ExcitationMode,
) -> Result<InputV3, WireError> {
    ctx.unknown(object, "input", INPUT_KEYS);
    let mut out = *base;
    out.steer_deg = if object.contains_key("steerDeg") {
        ctx.number(object, "input", "steerDeg", out.steer_deg, -18.0, 18.0)
    } else if object.contains_key("steer") {
        ctx.number(object, "input", "steer", out.steer_deg, -18.0, 18.0)
    } else {
        if let Some(warning) = ctx.missing("input.steerDeg".to_owned()) {
            ctx.warnings.push(warning);
        }
        out.steer_deg
    };
    out.steer_hold = ctx.boolean(object, "input", "steerHold", out.steer_hold);
    out.throttle = ctx.number(object, "input", "throttle", out.throttle, 0.0, 1.0);
    out.brake = ctx.number(object, "input", "brake", out.brake, 0.0, 1.0);
    out.excitation_loop = ctx.boolean(object, "input", "excitationLoop", out.excitation_loop);
    match object.get("excitation") {
        None => {
            if let Some(warning) = ctx.missing("input.excitation".to_owned()) {
                ctx.warnings.push(warning);
            }
        }
        Some(Value::Null) => out.excitation = None,
        Some(value @ Value::Object(_)) => {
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
    Ok(out)
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum ExcitationMode {
    PublicInput,
    NormalizedReplay,
}

fn preset_duration(kind: ExcitationKind) -> Scalar {
    match kind {
        ExcitationKind::KerbStrike => 1.8,
        ExcitationKind::KerbSawtooth => 2.2,
        ExcitationKind::HeaveSweep => 4.0,
        ExcitationKind::RollWarp => 3.5,
        ExcitationKind::ImpulseHeave
        | ExcitationKind::ImpulseRoll
        | ExcitationKind::ImpulsePitch => 0.12,
        ExcitationKind::Launch => 3.8,
        ExcitationKind::HeavyBrake => 4.5,
        ExcitationKind::TrailBrake | ExcitationKind::StepSteer => 3.5,
        ExcitationKind::ChicaneFlick | ExcitationKind::AeroHeavyBrake => 3.4,
        ExcitationKind::ExitPower
        | ExcitationKind::AeroSlowSteer
        | ExcitationKind::AeroFastSteer => 3.2,
        ExcitationKind::AeroHighSpeedKerb => 1.8,
    }
}

fn preset_loop_mode(kind: ExcitationKind) -> LoopMode {
    match kind {
        ExcitationKind::KerbStrike
        | ExcitationKind::KerbSawtooth
        | ExcitationKind::HeaveSweep
        | ExcitationKind::RollWarp
        | ExcitationKind::ImpulseHeave
        | ExcitationKind::ImpulseRoll
        | ExcitationKind::ImpulsePitch
        | ExcitationKind::ChicaneFlick
        | ExcitationKind::AeroHighSpeedKerb => LoopMode::Continuous,
        _ => LoopMode::Reset,
    }
}

fn preset_for(kind: ExcitationKind, duration: Scalar) -> ExcitationSpec {
    let mut params = ExcitationParams {
        amplitude_mm: 0.0,
        speed_kph: 120.0,
        side: ExcitationSide::Left,
        pulse_length_m: 2.2,
        freq_hz: 8.0,
        cycles: 6.0,
        f_start_hz: 1.0,
        f_end_hz: 8.0,
        sweep_duration: (duration - 0.8).max(0.5),
        scale: 1.0,
        steer_deg: 6.0,
        throttle_peak: 1.0,
        brake_peak: 1.0,
        speed_hold: false,
        impulse_kind: kind.impulse_kind(),
    };
    match kind {
        ExcitationKind::KerbStrike => params.amplitude_mm = 25.0,
        ExcitationKind::KerbSawtooth => {
            params.amplitude_mm = 18.0;
            params.speed_kph = 110.0;
        }
        ExcitationKind::HeaveSweep => {
            params.amplitude_mm = 10.0;
            params.sweep_duration = 3.2;
        }
        ExcitationKind::RollWarp => {
            params.amplitude_mm = 12.0;
            params.f_end_hz = 6.0;
            params.sweep_duration = 2.7;
        }
        ExcitationKind::ImpulseHeave
        | ExcitationKind::ImpulseRoll
        | ExcitationKind::ImpulsePitch => {}
        ExcitationKind::Launch => params.throttle_peak = 0.64,
        ExcitationKind::HeavyBrake => {
            params.speed_kph = 200.0;
            params.brake_peak = 0.345;
        }
        ExcitationKind::TrailBrake => {
            params.speed_kph = 160.0;
            params.brake_peak = 0.32;
            params.steer_deg = 3.2;
        }
        ExcitationKind::StepSteer => {
            params.speed_kph = 140.0;
            params.steer_deg = 2.2;
            params.speed_hold = true;
        }
        ExcitationKind::ChicaneFlick => {
            params.speed_kph = 150.0;
            params.steer_deg = 2.2;
            params.speed_hold = true;
        }
        ExcitationKind::ExitPower => {
            params.speed_kph = 85.0;
            params.steer_deg = 3.2;
            params.throttle_peak = 0.34;
        }
        ExcitationKind::AeroHeavyBrake => {
            params.speed_kph = 300.0;
            params.brake_peak = 0.385;
        }
        ExcitationKind::AeroHighSpeedKerb => {
            params.amplitude_mm = 22.0;
            params.speed_kph = 290.0;
            params.pulse_length_m = 3.0;
            params.speed_hold = true;
        }
        ExcitationKind::AeroSlowSteer => {
            params.speed_kph = 90.0;
            params.steer_deg = 3.8;
            params.speed_hold = true;
        }
        ExcitationKind::AeroFastSteer => {
            params.speed_kph = 240.0;
            params.steer_deg = 1.2;
            params.speed_hold = true;
        }
    }
    ExcitationSpec {
        kind,
        start_time: 0.0,
        duration,
        r#loop: false,
        loop_mode: preset_loop_mode(kind),
        cycle_count: 1,
        params,
    }
}

fn normalize_excitation_inner(
    input: &Value,
    default_loop: bool,
    current_time: Scalar,
    prefix: &str,
    mode: ExcitationMode,
    warnings: &mut Vec<ConfigWarning>,
) -> Result<ExcitationSpec, WireError> {
    let object = expect_object(input, prefix)?;
    const EXCITATION_KEYS: &[&str] = &[
        "kind",
        "startTime",
        "duration",
        "loop",
        "loopMode",
        "cycleCount",
        "params",
    ];
    let mut diagnostic_ctx = CleanCtx::new(NumberMode::Strict, false);
    diagnostic_ctx.unknown(object, prefix, EXCITATION_KEYS);
    warnings.append(&mut diagnostic_ctx.warnings);

    let kind_path = field_path(prefix, "kind");
    let kind = match object.get("kind") {
        Some(Value::String(value)) => ExcitationKind::from_str(value)
            .ok_or_else(|| WireError::bad_config(&kind_path, "unknown excitation kind"))?,
        Some(_) => return Err(WireError::bad_config(&kind_path, "kind must be a string")),
        None => return Err(WireError::bad_config(&kind_path, "kind is required")),
    };
    let duration = match object.get("duration") {
        None | Some(Value::Null) => preset_duration(kind),
        Some(value) => {
            let number = required_strict_number(value, field_path(prefix, "duration"))?;
            let clamped = number.max(0.05);
            push_clamp_warning(
                warnings,
                field_path(prefix, "duration"),
                number,
                clamped,
                "duration clamped to at least 0.05 s",
            );
            clamped
        }
    };
    let mut out = preset_for(kind, duration);
    out.start_time = match object.get("startTime") {
        None | Some(Value::Null) => {
            if !current_time.is_finite() {
                return Err(WireError::bad_config(
                    field_path(prefix, "startTime"),
                    "current simulation time must be finite",
                ));
            }
            current_time
        }
        Some(value) => required_strict_number(value, field_path(prefix, "startTime"))?,
    };
    out.r#loop = match object.get("loop") {
        None | Some(Value::Null) => default_loop,
        Some(Value::Bool(value)) => *value,
        Some(_) => {
            return Err(WireError::bad_config(
                field_path(prefix, "loop"),
                "loop must be boolean or null",
            ))
        }
    };
    out.loop_mode = match object.get("loopMode") {
        None | Some(Value::Null) => preset_loop_mode(kind),
        Some(Value::String(value)) => LoopMode::from_str(value).ok_or_else(|| {
            WireError::bad_config(field_path(prefix, "loopMode"), "unknown loop mode")
        })?,
        Some(_) => {
            return Err(WireError::bad_config(
                field_path(prefix, "loopMode"),
                "loopMode must be a string or null",
            ))
        }
    };
    out.cycle_count = match object.get("cycleCount") {
        None | Some(Value::Null) => 1,
        Some(value) => {
            let number = required_strict_number(value, field_path(prefix, "cycleCount"))?;
            rounded_cycle_count(number, field_path(prefix, "cycleCount"), warnings)?
        }
    };

    let empty = Map::new();
    let params = match object.get("params") {
        None => &empty,
        Some(Value::Object(value)) => value,
        Some(_) => {
            return Err(WireError::bad_config(
                field_path(prefix, "params"),
                "params must be an object",
            ))
        }
    };
    const PARAM_KEYS: &[&str] = &[
        "amplitudeMm",
        "speedKph",
        "side",
        "pulseLengthM",
        "freqHz",
        "cycles",
        "fStartHz",
        "fEndHz",
        "sweepDuration",
        "scale",
        "steerDeg",
        "throttlePeak",
        "brakePeak",
        "speedHold",
    ];
    const NORMALIZED_PARAM_KEYS: &[&str] = &[
        "amplitudeMm",
        "speedKph",
        "side",
        "pulseLengthM",
        "freqHz",
        "cycles",
        "fStartHz",
        "fEndHz",
        "sweepDuration",
        "scale",
        "steerDeg",
        "throttlePeak",
        "brakePeak",
        "speedHold",
        "impulseKind",
    ];
    let params_prefix = field_path(prefix, "params");
    let mut diagnostic_ctx = CleanCtx::new(NumberMode::Strict, false);
    diagnostic_ctx.unknown(
        params,
        &params_prefix,
        if mode == ExcitationMode::PublicInput {
            PARAM_KEYS
        } else {
            NORMALIZED_PARAM_KEYS
        },
    );
    warnings.append(&mut diagnostic_ctx.warnings);
    let impulse_path = field_path(&params_prefix, "impulseKind");
    match mode {
        ExcitationMode::PublicInput if params.contains_key("impulseKind") => {
            return Err(WireError::bad_config(
                impulse_path,
                "impulseKind is derived and forbidden in public input",
            ));
        }
        ExcitationMode::NormalizedReplay => {
            let actual = params.get("impulseKind").ok_or_else(|| {
                WireError::bad_config(&impulse_path, "normalized replay must contain impulseKind")
            })?;
            let valid = match kind.impulse_kind() {
                None => actual.is_null(),
                Some(expected) => actual.as_str() == Some(expected.as_str()),
            };
            if !valid {
                return Err(WireError::bad_config(
                    impulse_path,
                    "impulseKind does not match the value derived from kind",
                ));
            }
        }
        _ => {}
    }

    out.params.amplitude_mm = strict_optional_number(
        params,
        "amplitudeMm",
        &params_prefix,
        out.params.amplitude_mm,
        0.0,
        45.0,
        warnings,
    )?;
    out.params.speed_kph = strict_optional_number(
        params,
        "speedKph",
        &params_prefix,
        out.params.speed_kph,
        0.0,
        340.0,
        warnings,
    )?;
    if let Some(value) = params.get("side") {
        out.params.side = match value {
            Value::String(value) => ExcitationSide::from_str(value).ok_or_else(|| {
                WireError::bad_config(
                    field_path(&params_prefix, "side"),
                    "unknown excitation side",
                )
            })?,
            _ => {
                return Err(WireError::bad_config(
                    field_path(&params_prefix, "side"),
                    "side must be a string",
                ))
            }
        };
    }
    out.params.pulse_length_m = strict_optional_number(
        params,
        "pulseLengthM",
        &params_prefix,
        out.params.pulse_length_m,
        0.6,
        8.0,
        warnings,
    )?;
    out.params.freq_hz = strict_optional_number(
        params,
        "freqHz",
        &params_prefix,
        out.params.freq_hz,
        1.0,
        20.0,
        warnings,
    )?;
    if let Some(value) = params.get("cycles") {
        let number = required_strict_number(value, field_path(&params_prefix, "cycles"))?;
        let clamped = number.round().clamp(1.0, 16.0);
        push_clamp_warning(
            warnings,
            field_path(&params_prefix, "cycles"),
            number,
            clamped,
            "cycles rounded and clamped to [1, 16]",
        );
        out.params.cycles = clamped;
    }
    out.params.f_start_hz = strict_optional_number(
        params,
        "fStartHz",
        &params_prefix,
        out.params.f_start_hz,
        0.5,
        15.0,
        warnings,
    )?;
    out.params.f_end_hz = strict_optional_number(
        params,
        "fEndHz",
        &params_prefix,
        out.params.f_end_hz,
        0.5,
        15.0,
        warnings,
    )?;
    let sweep = match params.get("sweepDuration") {
        Some(value) => required_strict_number(value, field_path(&params_prefix, "sweepDuration"))?,
        None => out.params.sweep_duration,
    };
    // Legacy clamp gives the lower bound precedence if duration is below 0.2.
    let clamped_sweep = 0.2_f64.max(duration.min(sweep));
    push_clamp_warning(
        warnings,
        field_path(&params_prefix, "sweepDuration"),
        sweep,
        clamped_sweep,
        "sweepDuration clamped against duration",
    );
    out.params.sweep_duration = clamped_sweep;
    out.params.scale = strict_optional_number(
        params,
        "scale",
        &params_prefix,
        out.params.scale,
        0.2,
        2.5,
        warnings,
    )?;
    out.params.steer_deg = strict_optional_number(
        params,
        "steerDeg",
        &params_prefix,
        out.params.steer_deg,
        -18.0,
        18.0,
        warnings,
    )?;
    out.params.throttle_peak = strict_optional_number(
        params,
        "throttlePeak",
        &params_prefix,
        out.params.throttle_peak,
        0.0,
        1.0,
        warnings,
    )?;
    out.params.brake_peak = strict_optional_number(
        params,
        "brakePeak",
        &params_prefix,
        out.params.brake_peak,
        0.0,
        1.0,
        warnings,
    )?;
    if let Some(value) = params.get("speedHold") {
        out.params.speed_hold = value.as_bool().ok_or_else(|| {
            WireError::bad_config(
                field_path(&params_prefix, "speedHold"),
                "speedHold must be boolean",
            )
        })?;
    }
    out.params.impulse_kind = kind.impulse_kind();
    Ok(out)
}

fn strict_patch_bool(
    object: &Map<String, Value>,
    key: &str,
    layer: &str,
) -> Result<bool, WireError> {
    object.get(key).and_then(Value::as_bool).ok_or_else(|| {
        WireError::bad_config(field_path(layer, key), "expected a boolean input field")
    })
}

fn strict_optional_number(
    object: &Map<String, Value>,
    key: &str,
    layer: &str,
    base: Scalar,
    low: Scalar,
    high: Scalar,
    warnings: &mut Vec<ConfigWarning>,
) -> Result<Scalar, WireError> {
    let Some(value) = object.get(key) else {
        return Ok(base);
    };
    let number = required_strict_number(value, field_path(layer, key))?;
    let clamped = number.clamp(low, high);
    push_clamp_warning(
        warnings,
        field_path(layer, key),
        number,
        clamped,
        format!("finite number clamped to [{low}, {high}]"),
    );
    Ok(clamped)
}

fn rounded_cycle_count(
    number: Scalar,
    path: String,
    warnings: &mut Vec<ConfigWarning>,
) -> Result<u32, WireError> {
    let rounded = number.round();
    if rounded > Scalar::from(u32::MAX) {
        return Err(WireError::bad_config(
            path,
            "cycleCount exceeds u32 normalized representation (unsafeInteger)",
        ));
    }
    let clamped = rounded.max(1.0);
    push_clamp_warning(
        warnings,
        path,
        number,
        clamped,
        "cycleCount rounded and clamped to at least one",
    );
    Ok(clamped as u32)
}

fn push_clamp_warning(
    warnings: &mut Vec<ConfigWarning>,
    path: String,
    original: Scalar,
    normalized: Scalar,
    message: impl Into<String>,
) {
    if original != normalized {
        warnings.push(ConfigWarning::new(
            path,
            ConfigWarningCode::Clamped,
            message,
        ));
    }
}

fn required_strict_number(value: &Value, path: String) -> Result<Scalar, WireError> {
    strict_number_value(value).ok_or_else(|| {
        WireError::bad_config(
            path,
            "expected finite JSON number; strings, booleans and null are forbidden",
        )
    })
}

fn strict_number_value(value: &Value) -> Option<Scalar> {
    value.as_f64().filter(|number| number.is_finite())
}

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
                    output.push_str(&format!("{number}"));
                }
            }
            Value::String(text) => output.push_str(text),
            Value::Array(nested) => output.push_str(&legacy_array_string(nested)),
            Value::Object(_) => output.push_str("[object Object]"),
        }
    }
    output
}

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

fn expect_object<'a>(value: &'a Value, path: &str) -> Result<&'a Map<String, Value>, WireError> {
    value
        .as_object()
        .ok_or_else(|| WireError::bad_config(path, "expected a JSON object"))
}

fn reject_dangerous_keys(value: &Value, path: &str) -> Result<(), WireError> {
    match value {
        Value::Object(object) => {
            for (key, value) in object {
                let child_path = field_path(path, key);
                if matches!(key.as_str(), "__proto__" | "constructor" | "prototype") {
                    return Err(WireError::bad_config(
                        child_path,
                        "dangerous prototype-related key is forbidden",
                    ));
                }
                reject_dangerous_keys(value, &child_path)?;
            }
        }
        Value::Array(array) => {
            for (index, value) in array.iter().enumerate() {
                reject_dangerous_keys(value, &format!("{path}[{index}]"))?;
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
        format!("{prefix}.{key}")
    }
}

fn raw_present(storage: &Map<String, Value>, key: &str) -> bool {
    matches!(storage.get(key), Some(value) if !value.is_null())
}

fn parse_raw(storage: &Map<String, Value>, key: &str) -> Result<Value, WireError> {
    let raw = storage
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| WireError::migration(key, "stored value must be a raw JSON string"))?;
    let value: Value = serde_json::from_str(raw)
        .map_err(|error| WireError::migration(key, format!("damaged JSON: {error}")))?;
    reject_dangerous_keys(&value, key).map_err(WireError::into_migration)?;
    Ok(value)
}

fn require_v3_envelope<'a>(
    value: &'a Value,
    key: &str,
    layers: &[&str],
) -> Result<&'a Map<String, Value>, WireError> {
    let root = value
        .as_object()
        .ok_or_else(|| WireError::migration(key, "v3 envelope must be an object"))?;
    if root.get("schemaVersion").and_then(strict_number_value) != Some(3.0) {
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

struct SetupGroup {
    spec: SpecV3,
    setup: SetupV3,
    warnings: Vec<ConfigWarning>,
    errors: Vec<WireError>,
    write: bool,
}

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
            let mut ctx = CleanCtx::new(NumberMode::Strict, false);
            ctx.unknown(
                root,
                "setupEnvelope",
                &["schemaVersion", "appVersion", "spec", "setup"],
            );
            let (spec, setup) = clean_spec_setup(
                root.get("spec").and_then(Value::as_object),
                root.get("setup").and_then(Value::as_object),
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

struct LayerGroup<T> {
    value: T,
    warnings: Vec<ConfigWarning>,
    errors: Vec<WireError>,
    write: bool,
}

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
            let mut ctx = CleanCtx::new(NumberMode::Strict, false);
            ctx.unknown(root, "conditionEnvelope", &["schemaVersion", "condition"]);
            let layer = root
                .get("condition")
                .and_then(Value::as_object)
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
            let mut ctx = CleanCtx::new(NumberMode::Strict, false);
            ctx.unknown(root, "viewEnvelope", &["schemaVersion", "view"]);
            let layer = root
                .get("view")
                .and_then(Value::as_object)
                .expect("validated view");
            Ok((
                clean_view(layer, &ViewV3::default(), &mut ctx),
                ctx.warnings,
            ))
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
    let mut ctx = CleanCtx::new(NumberMode::Legacy, false);
    let (spec, setup) = clean_spec_setup(
        spec_value.as_object(),
        setup_value.as_object(),
        &SpecV3::default(),
        &SetupV3::default(),
        &mut ctx,
    );
    warnings.extend(ctx.warnings);
    Ok((spec, setup, warnings))
}

fn clean_v2_condition(value: Value) -> Result<(ConditionV3, Vec<ConfigWarning>), WireError> {
    let root = value.as_object().ok_or_else(|| {
        WireError::migration(
            STORAGE_KEY_CONDITION_V2,
            "v2 condition must be a direct flat object",
        )
    })?;
    let mut warnings = Vec::new();
    warn_unknown_legacy(root, "condition", &[], &mut warnings);
    let filtered = filter_keys(root, CONDITION_KEYS);
    let mut ctx = CleanCtx::new(NumberMode::Legacy, false);
    let condition = clean_condition(&filtered, &ConditionV3::default(), &mut ctx);
    warnings.extend(ctx.warnings);
    Ok((condition, warnings))
}

fn clean_v2_view(value: Value) -> Result<(ViewV3, Vec<ConfigWarning>), WireError> {
    let root = value.as_object().ok_or_else(|| {
        WireError::migration(STORAGE_KEY_VIEW_V2, "v2 view must be a direct flat object")
    })?;
    let mut warnings = Vec::new();
    warn_unknown_legacy(root, "view", &[], &mut warnings);
    let filtered = filter_keys(root, VIEW_KEYS);
    let mut ctx = CleanCtx::new(NumberMode::Legacy, false);
    let view = clean_view(&filtered, &ViewV3::default(), &mut ctx);
    warnings.extend(ctx.warnings);
    Ok((view, warnings))
}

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
    let condition_value = filter_keys(&migrated, CONDITION_KEYS);
    let view_value = filter_keys(&migrated, VIEW_KEYS);
    let mut ctx = CleanCtx::new(NumberMode::Legacy, false);
    let (spec, setup) = clean_spec_setup(
        spec_value.as_object(),
        setup_value.as_object(),
        &SpecV3::default(),
        &SetupV3::default(),
        &mut ctx,
    );
    let condition = clean_condition(&condition_value, &ConditionV3::default(), &mut ctx);
    let view = clean_view(&view_value, &ViewV3::default(), &mut ctx);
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

fn is_legacy_key(key: &str) -> bool {
    [SPEC_KEYS, SETUP_KEYS, CONDITION_KEYS, INPUT_KEYS, VIEW_KEYS]
        .into_iter()
        .any(|keys| keys.contains(&key))
}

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

fn filter_keys(object: &Map<String, Value>, keys: &[&str]) -> Map<String, Value> {
    object
        .iter()
        .filter(|(key, _)| keys.contains(&key.as_str()))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect()
}

fn split_spec_setup(object: &Map<String, Value>) -> (Value, Value) {
    let spec = filter_keys(object, SPEC_KEYS);
    let setup = filter_keys(object, SETUP_KEYS);
    (Value::Object(spec), Value::Object(setup))
}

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
