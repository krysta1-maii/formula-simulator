extern crate alloc;

use alloc::sync::Arc;
use fs01_math::Scalar;

use crate::curve::ExcitationProgramV1;

pub const GRAVITY: Scalar = 9.80665;
pub const DEG: Scalar = core::f64::consts::PI / 180.0;
pub const RAD: Scalar = 180.0 / core::f64::consts::PI;
pub const DESIGN_RIDE_HEIGHT_F: Scalar = 30.0;
pub const DESIGN_RIDE_HEIGHT_R: Scalar = 45.0;
pub const STORAGE_SCHEMA_VERSION: u32 = 3;

macro_rules! string_enum {
    ($name:ident { $($variant:ident => $text:literal),+ $(,)? }) => {
        #[derive(Clone, Copy, Debug, Eq, PartialEq)]
        #[repr(u8)]
        #[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
        pub enum $name {
            $(#[cfg_attr(feature = "std", serde(rename = $text))] $variant),+
        }
        impl $name {
            pub const VARIANTS: &'static [Self] = &[$(Self::$variant),+];
            pub const fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $text),+ }
            }
            // Inherent enum-string parser used by the no_std wire boundary.
            #[allow(clippy::should_implement_trait)]
            pub fn from_str(value: &str) -> Option<Self> {
                match value { $($text => Some(Self::$variant),)+ _ => None }
            }
            #[must_use]
            pub fn parse_idx(value: &str) -> Option<usize> {
                Self::from_str(value).map(|v| v as usize)
            }
        }
    };
}

string_enum!(ChassisPreset { Modern => "modern", Lightweight => "lightweight", Custom => "custom" });
string_enum!(TireCompound { C1 => "C1", C3 => "C3", C5 => "C5", Inter => "Inter" });
string_enum!(Venue { Rig => "rig", ProvingGround => "provingGround" });
string_enum!(Regime { Static => "static", Cruise => "cruise", Corner => "corner" });
string_enum!(CameraMode { Preset => "preset", FollowOrbit => "followOrbit", Chase => "chase" });
string_enum!(LoadUnit { N => "N", Kg => "kg" });
string_enum!(RenderBackend { Auto => "auto", Webgpu => "webgpu", Webgl2 => "webgl2" });
string_enum!(QualityPreset { Ultra => "ultra", Balanced => "balanced", Performance => "performance" });
string_enum!(ExcitationSide { Left => "left", Right => "right" });
string_enum!(LoopMode { Continuous => "continuous", Reset => "reset" });
string_enum!(ImpulseKind { Heave => "heave", Roll => "roll", Pitch => "pitch" });
string_enum!(ExcitationKind {
    KerbStrike => "kerbStrike", KerbSawtooth => "kerbSawtooth",
    HeaveSweep => "heaveSweep", RollWarp => "rollWarp",
    ImpulseHeave => "impulseHeave", ImpulseRoll => "impulseRoll", ImpulsePitch => "impulsePitch",
    Launch => "launch", HeavyBrake => "heavyBrake", TrailBrake => "trailBrake",
    StepSteer => "stepSteer", ChicaneFlick => "chicaneFlick", ExitPower => "exitPower",
    AeroHeavyBrake => "aeroHeavyBrake", AeroHighSpeedKerb => "aeroHighSpeedKerb",
    AeroSlowSteer => "aeroSlowSteer", AeroFastSteer => "aeroFastSteer"
});

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum PlaybackRate {
    R005,
    R01,
    R025,
    R05,
    R1,
    R2,
}
impl PlaybackRate {
    pub const ALL: [Self; 6] = [
        Self::R005,
        Self::R01,
        Self::R025,
        Self::R05,
        Self::R1,
        Self::R2,
    ];
    pub const fn value(self) -> Scalar {
        match self {
            Self::R005 => 0.05,
            Self::R01 => 0.1,
            Self::R025 => 0.25,
            Self::R05 => 0.5,
            Self::R1 => 1.0,
            Self::R2 => 2.0,
        }
    }
    #[must_use]
    pub fn from_exact(value: Scalar) -> Option<Self> {
        if !value.is_finite() {
            return None;
        }
        Self::ALL
            .into_iter()
            .find(|candidate| candidate.value() == value)
    }
    pub fn nearest(value: Scalar) -> Self {
        let mut best = Self::R1;
        let mut best_diff = Scalar::INFINITY;
        for candidate in Self::ALL {
            let diff = (value - candidate.value()).abs();
            if diff < best_diff {
                best_diff = diff;
                best = candidate;
            }
        }
        best
    }
}

#[cfg(feature = "std")]
impl serde::Serialize for PlaybackRate {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_f64(self.value())
    }
}

#[cfg(feature = "std")]
impl<'de> serde::Deserialize<'de> for PlaybackRate {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        struct PlaybackRateVisitor;

        impl serde::de::Visitor<'_> for PlaybackRateVisitor {
            type Value = PlaybackRate;

            fn expecting(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
                formatter.write_str("a playback rate number (0.05, 0.1, 0.25, 0.5, 1, or 2)")
            }

            fn visit_f64<E>(self, value: f64) -> Result<Self::Value, E>
            where
                E: serde::de::Error,
            {
                PlaybackRate::from_exact(value)
                    .ok_or_else(|| E::invalid_value(serde::de::Unexpected::Float(value), &self))
            }

            fn visit_u64<E>(self, value: u64) -> Result<Self::Value, E>
            where
                E: serde::de::Error,
            {
                match value {
                    1 => Ok(PlaybackRate::R1),
                    2 => Ok(PlaybackRate::R2),
                    _ => Err(E::invalid_value(
                        serde::de::Unexpected::Unsigned(value),
                        &self,
                    )),
                }
            }

            fn visit_i64<E>(self, value: i64) -> Result<Self::Value, E>
            where
                E: serde::de::Error,
            {
                match value {
                    1 => Ok(PlaybackRate::R1),
                    2 => Ok(PlaybackRate::R2),
                    _ => Err(E::invalid_value(
                        serde::de::Unexpected::Signed(value),
                        &self,
                    )),
                }
            }
        }

        deserializer.deserialize_any(PlaybackRateVisitor)
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct SpecV3 {
    pub chassis_preset: ChassisPreset,
    pub wheelbase: Scalar,
    pub track_front: Scalar,
    pub track_rear: Scalar,
    pub wheel_radius: Scalar,
    pub tire_width_f: Scalar,
    pub tire_width_r: Scalar,
    pub dry_mass: Scalar,
    pub inertia_scale: Scalar,
    pub max_drive_torque: Scalar,
    pub max_brake_torque: Scalar,
    #[cfg_attr(feature = "std", serde(rename = "aeroRefClA"))]
    pub aero_ref_cl_a: Scalar,
    #[cfg_attr(feature = "std", serde(rename = "aeroRefCdA"))]
    pub aero_ref_cd_a: Scalar,
}
#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct SetupV3 {
    pub fuel_mass: Scalar,
    pub front_weight_pct: Scalar,
    pub cg_height: Scalar,
    pub cg_lateral: Scalar,
    pub wheel_rate_f: Scalar,
    pub wheel_rate_r: Scalar,
    pub damping_f: Scalar,
    pub damping_r: Scalar,
    pub arb_front: Scalar,
    pub arb_rear: Scalar,
    pub ride_height_f: Scalar,
    pub ride_height_r: Scalar,
    pub bump_stop_gap_f: Scalar,
    pub bump_stop_gap_r: Scalar,
    pub tire_compound: TireCompound,
    pub brake_bias: Scalar,
    pub aero_level: Scalar,
    pub aero_balance: Scalar,
}
#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct ConditionV3 {
    pub venue: Venue,
    pub regime: Regime,
    pub slope: Scalar,
    pub bank: Scalar,
    pub surface_grip: Scalar,
    pub speed_kph: Scalar,
    pub target_lat_g: Scalar,
    pub turn_radius_m: Scalar,
    pub speed_hold: bool,
}
#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct ExcitationParams {
    pub amplitude_mm: Scalar,
    pub speed_kph: Scalar,
    pub side: ExcitationSide,
    pub pulse_length_m: Scalar,
    pub freq_hz: Scalar,
    pub cycles: Scalar,
    pub f_start_hz: Scalar,
    pub f_end_hz: Scalar,
    pub sweep_duration: Scalar,
    pub scale: Scalar,
    pub steer_deg: Scalar,
    pub throttle_peak: Scalar,
    pub brake_peak: Scalar,
    pub speed_hold: bool,
    pub impulse_kind: Option<ImpulseKind>,
}
#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct ExcitationSpec {
    pub kind: ExcitationKind,
    pub start_time: Scalar,
    pub duration: Scalar,
    pub r#loop: bool,
    pub loop_mode: LoopMode,
    pub cycle_count: u32,
    pub params: ExcitationParams,
}
#[cfg(feature = "std")]
mod serde_opt_arc_program {
    use super::{Arc, ExcitationProgramV1};
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    pub fn serialize<S>(
        value: &Option<Arc<ExcitationProgramV1>>,
        serializer: S,
    ) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match value {
            Some(arc) => arc.as_ref().serialize(serializer),
            None => serializer.serialize_none(),
        }
    }

    pub fn deserialize<'de, D>(
        deserializer: D,
    ) -> Result<Option<Arc<ExcitationProgramV1>>, D::Error>
    where
        D: Deserializer<'de>,
    {
        Option::<ExcitationProgramV1>::deserialize(deserializer).map(|opt| opt.map(Arc::new))
    }
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct InputV3 {
    pub steer_deg: Scalar,
    pub steer_hold: bool,
    pub throttle: Scalar,
    pub brake: Scalar,
    pub excitation_loop: bool,
    pub excitation: Option<ExcitationSpec>,
    #[cfg_attr(
        feature = "std",
        serde(
            default,
            skip_serializing_if = "Option::is_none",
            with = "serde_opt_arc_program"
        )
    )]
    pub program: Option<Arc<ExcitationProgramV1>>,
}
#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct ViewV3 {
    pub units: LoadUnit,
    pub xray: bool,
    pub show_loads: bool,
    pub show_tire_forces: bool,
    #[cfg_attr(feature = "std", serde(rename = "showAeroCoP"))]
    pub show_aero_co_p: bool,
    #[cfg_attr(feature = "std", serde(rename = "showCG"))]
    pub show_cg: bool,
    pub show_labels: bool,
    pub show_parts: bool,
    pub show_tires: bool,
    pub camera_mode: CameraMode,
    pub playback_rate: PlaybackRate,
    pub render_backend: RenderBackend,
    pub quality_preset: QualityPreset,
    pub show_brake_glow: bool,
    pub show_sparks: bool,
    pub show_tire_marks: bool,
    pub show_aero_flow: bool,
}
#[derive(Clone, Debug, Default, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct RigConfigV3 {
    pub spec: SpecV3,
    pub setup: SetupV3,
    pub condition: ConditionV3,
    pub input: InputV3,
    pub view: ViewV3,
}

impl Default for SpecV3 {
    fn default() -> Self {
        Self::modern()
    }
}
impl SpecV3 {
    pub const fn modern() -> Self {
        Self {
            chassis_preset: ChassisPreset::Modern,
            wheelbase: 3.40,
            track_front: 1.60,
            track_rear: 1.51,
            wheel_radius: 0.355,
            tire_width_f: 0.280,
            tire_width_r: 0.375,
            dry_mass: 798.0,
            inertia_scale: 1.0,
            max_drive_torque: 4200.0,
            max_brake_torque: 14000.0,
            aero_ref_cl_a: 3.60,
            aero_ref_cd_a: 1.10,
        }
    }
    pub const fn lightweight() -> Self {
        Self {
            chassis_preset: ChassisPreset::Lightweight,
            wheelbase: 3.30,
            track_front: 1.54,
            track_rear: 1.50,
            wheel_radius: 0.33,
            tire_width_f: 0.285,
            tire_width_r: 0.385,
            dry_mass: 660.0,
            inertia_scale: 0.90,
            max_drive_torque: 3600.0,
            max_brake_torque: 12000.0,
            aero_ref_cl_a: 3.00,
            aero_ref_cd_a: 0.95,
        }
    }
}
impl Default for SetupV3 {
    fn default() -> Self {
        Self {
            fuel_mass: 0.0,
            front_weight_pct: 45.5,
            cg_height: 0.30,
            cg_lateral: 0.0,
            wheel_rate_f: 140.0,
            wheel_rate_r: 160.0,
            damping_f: 0.35,
            damping_r: 0.38,
            arb_front: 60.0,
            arb_rear: 60.0,
            ride_height_f: 30.0,
            ride_height_r: 45.0,
            bump_stop_gap_f: 50.0,
            bump_stop_gap_r: 55.0,
            tire_compound: TireCompound::C3,
            brake_bias: 56.0,
            aero_level: 65.0,
            aero_balance: 44.0,
        }
    }
}
impl Default for ConditionV3 {
    fn default() -> Self {
        Self {
            venue: Venue::Rig,
            regime: Regime::Static,
            slope: 0.0,
            bank: 0.0,
            surface_grip: 1.4,
            speed_kph: 0.0,
            target_lat_g: 0.0,
            turn_radius_m: 0.0,
            speed_hold: false,
        }
    }
}
impl Default for InputV3 {
    fn default() -> Self {
        Self {
            steer_deg: 0.0,
            steer_hold: true,
            throttle: 0.0,
            brake: 0.0,
            excitation_loop: false,
            excitation: None,
            program: None,
        }
    }
}
impl Default for ViewV3 {
    fn default() -> Self {
        Self {
            units: LoadUnit::N,
            xray: false,
            show_loads: true,
            show_tire_forces: true,
            show_aero_co_p: true,
            show_cg: true,
            show_labels: false,
            show_parts: true,
            show_tires: true,
            camera_mode: CameraMode::Preset,
            playback_rate: PlaybackRate::R1,
            render_backend: RenderBackend::Auto,
            quality_preset: QualityPreset::Balanced,
            show_brake_glow: true,
            show_sparks: true,
            show_tire_marks: true,
            show_aero_flow: true,
        }
    }
}

/// Legacy flat DEFAULTS shape used by v0.8 computeStatic and compatibility goldens.
#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct FlatStateV08 {
    pub chassis_preset: ChassisPreset,
    pub dry_mass: Scalar,
    pub fuel_mass: Scalar,
    pub mass: Scalar,
    pub inertia_scale: Scalar,
    pub max_drive_torque: Scalar,
    pub max_brake_torque: Scalar,
    #[cfg_attr(feature = "std", serde(rename = "aeroRefClA"))]
    pub aero_ref_cl_a: Scalar,
    #[cfg_attr(feature = "std", serde(rename = "aeroRefCdA"))]
    pub aero_ref_cd_a: Scalar,
    pub front_weight_pct: Scalar,
    pub cg_height: Scalar,
    pub cg_lateral: Scalar,
    pub wheelbase: Scalar,
    pub track_front: Scalar,
    pub track_rear: Scalar,
    pub wheel_radius: Scalar,
    pub tire_width_f: Scalar,
    pub tire_width_r: Scalar,
    pub wheel_rate_f: Scalar,
    pub wheel_rate_r: Scalar,
    pub damping_f: Scalar,
    pub damping_r: Scalar,
    pub arb_front: Scalar,
    pub arb_rear: Scalar,
    pub ride_height_f: Scalar,
    pub ride_height_r: Scalar,
    pub bump_stop_gap_f: Scalar,
    pub bump_stop_gap_r: Scalar,
    pub tire_compound: TireCompound,
    pub brake_bias: Scalar,
    pub aero_level: Scalar,
    pub aero_balance: Scalar,
    pub venue: Venue,
    pub regime: Regime,
    pub slope: Scalar,
    pub bank: Scalar,
    pub speed_kph: Scalar,
    pub target_lat_g: Scalar,
    pub turn_radius_m: Scalar,
    pub speed_hold: bool,
    pub steer: Scalar,
    pub steer_deg: Scalar,
    pub steer_hold: bool,
    pub throttle: Scalar,
    pub brake: Scalar,
    pub excitation_loop: bool,
    pub friction: Scalar,
    pub surface_grip: Scalar,
    pub show_loads: bool,
    pub show_tire_forces: bool,
    #[cfg_attr(feature = "std", serde(rename = "showAeroCoP"))]
    pub show_aero_co_p: bool,
    #[cfg_attr(feature = "std", serde(rename = "showCG"))]
    pub show_cg: bool,
    pub show_labels: bool,
    pub show_parts: bool,
    pub show_tires: bool,
    pub xray: bool,
    pub units: LoadUnit,
    pub camera_mode: CameraMode,
    pub playback_rate: PlaybackRate,
}
impl Default for FlatStateV08 {
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn default() -> Self {
        RigConfigV3::default().to_flat_v08()
    }
}
impl RigConfigV3 {
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn to_flat_v08(&self) -> FlatStateV08 {
        FlatStateV08 {
            chassis_preset: self.spec.chassis_preset,
            dry_mass: self.spec.dry_mass,
            fuel_mass: self.setup.fuel_mass,
            mass: self.spec.dry_mass + self.setup.fuel_mass,
            inertia_scale: self.spec.inertia_scale,
            max_drive_torque: self.spec.max_drive_torque,
            max_brake_torque: self.spec.max_brake_torque,
            aero_ref_cl_a: self.spec.aero_ref_cl_a,
            aero_ref_cd_a: self.spec.aero_ref_cd_a,
            front_weight_pct: self.setup.front_weight_pct,
            cg_height: self.setup.cg_height,
            cg_lateral: self.setup.cg_lateral,
            wheelbase: self.spec.wheelbase,
            track_front: self.spec.track_front,
            track_rear: self.spec.track_rear,
            wheel_radius: self.spec.wheel_radius,
            tire_width_f: self.spec.tire_width_f,
            tire_width_r: self.spec.tire_width_r,
            wheel_rate_f: self.setup.wheel_rate_f,
            wheel_rate_r: self.setup.wheel_rate_r,
            damping_f: self.setup.damping_f,
            damping_r: self.setup.damping_r,
            arb_front: self.setup.arb_front,
            arb_rear: self.setup.arb_rear,
            ride_height_f: self.setup.ride_height_f,
            ride_height_r: self.setup.ride_height_r,
            bump_stop_gap_f: self.setup.bump_stop_gap_f,
            bump_stop_gap_r: self.setup.bump_stop_gap_r,
            tire_compound: self.setup.tire_compound,
            brake_bias: self.setup.brake_bias,
            aero_level: self.setup.aero_level,
            aero_balance: self.setup.aero_balance,
            venue: self.condition.venue,
            regime: self.condition.regime,
            slope: self.condition.slope,
            bank: self.condition.bank,
            speed_kph: self.condition.speed_kph,
            target_lat_g: self.condition.target_lat_g,
            turn_radius_m: self.condition.turn_radius_m,
            speed_hold: self.condition.speed_hold,
            steer: self.input.steer_deg,
            steer_deg: self.input.steer_deg,
            steer_hold: self.input.steer_hold,
            throttle: self.input.throttle,
            brake: self.input.brake,
            excitation_loop: self.input.excitation_loop,
            friction: self.condition.surface_grip,
            surface_grip: self.condition.surface_grip,
            show_loads: self.view.show_loads,
            show_tire_forces: self.view.show_tire_forces,
            show_aero_co_p: self.view.show_aero_co_p,
            show_cg: self.view.show_cg,
            show_labels: self.view.show_labels,
            show_parts: self.view.show_parts,
            show_tires: self.view.show_tires,
            xray: self.view.xray,
            units: self.view.units,
            camera_mode: self.view.camera_mode,
            playback_rate: self.view.playback_rate,
        }
    }
    #[allow(clippy::field_reassign_with_default)]
    pub fn from_flat_v08(flat: FlatStateV08) -> Self {
        let mut out = Self::default();
        out.spec = SpecV3 {
            chassis_preset: flat.chassis_preset,
            wheelbase: flat.wheelbase,
            track_front: flat.track_front,
            track_rear: flat.track_rear,
            wheel_radius: flat.wheel_radius,
            tire_width_f: flat.tire_width_f,
            tire_width_r: flat.tire_width_r,
            dry_mass: flat.dry_mass,
            inertia_scale: flat.inertia_scale,
            max_drive_torque: flat.max_drive_torque,
            max_brake_torque: flat.max_brake_torque,
            aero_ref_cl_a: flat.aero_ref_cl_a,
            aero_ref_cd_a: flat.aero_ref_cd_a,
        };
        out.setup = SetupV3 {
            fuel_mass: flat.fuel_mass,
            front_weight_pct: flat.front_weight_pct,
            cg_height: flat.cg_height,
            cg_lateral: flat.cg_lateral,
            wheel_rate_f: flat.wheel_rate_f,
            wheel_rate_r: flat.wheel_rate_r,
            damping_f: flat.damping_f,
            damping_r: flat.damping_r,
            arb_front: flat.arb_front,
            arb_rear: flat.arb_rear,
            ride_height_f: flat.ride_height_f,
            ride_height_r: flat.ride_height_r,
            bump_stop_gap_f: flat.bump_stop_gap_f,
            bump_stop_gap_r: flat.bump_stop_gap_r,
            tire_compound: flat.tire_compound,
            brake_bias: flat.brake_bias,
            aero_level: flat.aero_level,
            aero_balance: flat.aero_balance,
        };
        out.condition = ConditionV3 {
            venue: flat.venue,
            regime: flat.regime,
            slope: flat.slope,
            bank: flat.bank,
            surface_grip: flat.surface_grip,
            speed_kph: flat.speed_kph,
            target_lat_g: flat.target_lat_g,
            turn_radius_m: flat.turn_radius_m,
            speed_hold: flat.speed_hold,
        };
        out.input.steer_deg = flat.steer_deg;
        out.input.steer_hold = flat.steer_hold;
        out.input.throttle = flat.throttle;
        out.input.brake = flat.brake;
        out.input.excitation_loop = flat.excitation_loop;
        out.view.units = flat.units;
        out.view.xray = flat.xray;
        out.view.show_loads = flat.show_loads;
        out.view.show_tire_forces = flat.show_tire_forces;
        out.view.show_aero_co_p = flat.show_aero_co_p;
        out.view.show_cg = flat.show_cg;
        out.view.show_labels = flat.show_labels;
        out.view.show_parts = flat.show_parts;
        out.view.show_tires = flat.show_tires;
        out.view.camera_mode = flat.camera_mode;
        out.view.playback_rate = flat.playback_rate;
        out
    }
}

pub fn detect_chassis_preset(spec: &SpecV3) -> ChassisPreset {
    fn nearly(a: Scalar, b: Scalar, epsilon: Scalar) -> bool {
        (a - b).abs() <= epsilon
    }
    for preset in [SpecV3::modern(), SpecV3::lightweight()] {
        if nearly(spec.wheelbase, preset.wheelbase, 1e-4)
            && nearly(spec.track_front, preset.track_front, 1e-4)
            && nearly(spec.track_rear, preset.track_rear, 1e-4)
            && nearly(spec.wheel_radius, preset.wheel_radius, 1e-4)
            && nearly(spec.tire_width_f, preset.tire_width_f, 1e-4)
            && nearly(spec.tire_width_r, preset.tire_width_r, 1e-4)
            && nearly(spec.dry_mass, preset.dry_mass, 0.5)
            && nearly(spec.inertia_scale, preset.inertia_scale, 1e-3)
            && nearly(spec.max_drive_torque, preset.max_drive_torque, 1.0)
            && nearly(spec.max_brake_torque, preset.max_brake_torque, 1.0)
            && nearly(spec.aero_ref_cl_a, preset.aero_ref_cl_a, 1e-3)
            && nearly(spec.aero_ref_cd_a, preset.aero_ref_cd_a, 1e-3)
        {
            return preset.chassis_preset;
        }
    }
    ChassisPreset::Custom
}

impl ExcitationKind {
    pub const ALL: [Self; 17] = [
        Self::KerbStrike,
        Self::KerbSawtooth,
        Self::HeaveSweep,
        Self::RollWarp,
        Self::ImpulseHeave,
        Self::ImpulseRoll,
        Self::ImpulsePitch,
        Self::Launch,
        Self::HeavyBrake,
        Self::TrailBrake,
        Self::StepSteer,
        Self::ChicaneFlick,
        Self::ExitPower,
        Self::AeroHeavyBrake,
        Self::AeroHighSpeedKerb,
        Self::AeroSlowSteer,
        Self::AeroFastSteer,
    ];
    pub const fn impulse_kind(self) -> Option<ImpulseKind> {
        match self {
            Self::ImpulseHeave => Some(ImpulseKind::Heave),
            Self::ImpulseRoll => Some(ImpulseKind::Roll),
            Self::ImpulsePitch => Some(ImpulseKind::Pitch),
            _ => None,
        }
    }
}
