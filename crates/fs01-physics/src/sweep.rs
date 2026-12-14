extern crate alloc;

#[cfg(feature = "std")]
use alloc::collections::{BTreeMap, VecDeque};
#[cfg(feature = "std")]
use alloc::format;
#[cfg(feature = "std")]
use std::sync::Mutex;
use alloc::{boxed::Box, string::String, sync::Arc, vec, vec::Vec};
use core::sync::atomic::{AtomicBool, Ordering};
use fs01_math::scalar;

#[cfg(feature = "std")]
use crate::{config::DriverSpecV1, PROTOCOL_VERSION};
use crate::{
    config::{
        PhysicsInputV1, SetupV1, AERO_BALANCE_PCT_CLAMP, DESIGN_RIDE_HEIGHT_F,
        DESIGN_RIDE_HEIGHT_R,
    },
    driver::DriverRegulator,
    dynamics::{Evaluation, Sim, SweepStepScratch},
    episode::{
        has_active_excitation, EndogenousDetector, EpisodeTerminationKind,
        EPISODE_BUNDLE_MAX_SAMPLES,
    },
    feasibility::{
        evaluate_base_geometry_cache, evaluate_feasibility_only,
        evaluate_non_geometry_feasibility, evaluate_plant_feasibility_only, BaseGeometryCache,
    },
    replay::{cbor_len, cbor_text, domain_hash, hash_hex, physics_input_hash_hex},
    static_solver::build_base_suspension,
    suspension::SuspensionGeometry,
    telemetry::DriverTelemetrySample,
    trim::{compute_trim, TrimInput, TrimResult},
    Axle, Scalar,
};

#[cfg(feature = "wire")]
use crate::{
    json_lite::{obj_get, JVal, JsonWriter},
    wire,
};

pub const SWEEP_MIN_AXIS_COUNT: usize = 2;
pub const SWEEP_MAX_AXIS_COUNT: usize = 64;
pub const SWEEP_FRAME_CELL_BATCH: u8 = 0x01;
pub const SWEEP_FRAME_FINAL_RESULT: u8 = 0x02;
pub const SWEEP_FINAL_FRAME_VERSION: u16 = 3;
pub const SWEEP_CELL_BATCH_FLUSH_SIZE: usize = 16;
pub const SWEEP_CELL_OUTCOME_PENDING: u8 = 0xFF;
pub const SWEEP_PARQUET_MANIFEST_KEY: &str = "fs01.sweep_manifest.v1";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
pub enum NumericSetupPath {
    #[cfg_attr(feature = "std", serde(rename = "setup.fuelMass"))]
    FuelMass,
    #[cfg_attr(feature = "std", serde(rename = "setup.frontWeightPct"))]
    FrontWeightPct,
    #[cfg_attr(feature = "std", serde(rename = "setup.cgHeight"))]
    CgHeight,
    #[cfg_attr(feature = "std", serde(rename = "setup.cgLateral"))]
    CgLateral,
    #[cfg_attr(feature = "std", serde(rename = "setup.torsionRateF"))]
    TorsionRateF,
    #[cfg_attr(feature = "std", serde(rename = "setup.torsionRateR"))]
    TorsionRateR,
    #[cfg_attr(feature = "std", serde(rename = "setup.damperRateF"))]
    DamperRateF,
    #[cfg_attr(feature = "std", serde(rename = "setup.damperRateR"))]
    DamperRateR,
    #[cfg_attr(feature = "std", serde(rename = "setup.arbRateF"))]
    ArbRateF,
    #[cfg_attr(feature = "std", serde(rename = "setup.arbRateR"))]
    ArbRateR,
    #[cfg_attr(feature = "std", serde(rename = "setup.bumpStopGapF"))]
    BumpStopGapF,
    #[cfg_attr(feature = "std", serde(rename = "setup.bumpStopGapR"))]
    BumpStopGapR,
    #[cfg_attr(feature = "std", serde(rename = "setup.rodLengthDeltaMmF"))]
    RodLengthDeltaMmF,
    #[cfg_attr(feature = "std", serde(rename = "setup.rodLengthDeltaMmR"))]
    RodLengthDeltaMmR,
    #[cfg_attr(feature = "std", serde(rename = "setup.tieRodDeltaMmF"))]
    TieRodDeltaMmF,
    #[cfg_attr(feature = "std", serde(rename = "setup.tieRodDeltaMmR"))]
    TieRodDeltaMmR,
    #[cfg_attr(feature = "std", serde(rename = "setup.camberShimDegF"))]
    CamberShimDegF,
    #[cfg_attr(feature = "std", serde(rename = "setup.camberShimDegR"))]
    CamberShimDegR,
    #[cfg_attr(feature = "std", serde(rename = "setup.brakeBias"))]
    BrakeBias,
    #[cfg_attr(feature = "std", serde(rename = "setup.aeroLevel"))]
    AeroLevel,
    #[cfg_attr(feature = "std", serde(rename = "setup.aeroBalance"))]
    AeroBalance,
}

impl NumericSetupPath {
    pub const ALL: [Self; 21] = [
        Self::FuelMass,
        Self::FrontWeightPct,
        Self::CgHeight,
        Self::CgLateral,
        Self::TorsionRateF,
        Self::TorsionRateR,
        Self::DamperRateF,
        Self::DamperRateR,
        Self::ArbRateF,
        Self::ArbRateR,
        Self::BumpStopGapF,
        Self::BumpStopGapR,
        Self::RodLengthDeltaMmF,
        Self::RodLengthDeltaMmR,
        Self::TieRodDeltaMmF,
        Self::TieRodDeltaMmR,
        Self::CamberShimDegF,
        Self::CamberShimDegR,
        Self::BrakeBias,
        Self::AeroLevel,
        Self::AeroBalance,
    ];

    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::FuelMass => "setup.fuelMass",
            Self::FrontWeightPct => "setup.frontWeightPct",
            Self::CgHeight => "setup.cgHeight",
            Self::CgLateral => "setup.cgLateral",
            Self::TorsionRateF => "setup.torsionRateF",
            Self::TorsionRateR => "setup.torsionRateR",
            Self::DamperRateF => "setup.damperRateF",
            Self::DamperRateR => "setup.damperRateR",
            Self::ArbRateF => "setup.arbRateF",
            Self::ArbRateR => "setup.arbRateR",
            Self::BumpStopGapF => "setup.bumpStopGapF",
            Self::BumpStopGapR => "setup.bumpStopGapR",
            Self::RodLengthDeltaMmF => "setup.rodLengthDeltaMmF",
            Self::RodLengthDeltaMmR => "setup.rodLengthDeltaMmR",
            Self::TieRodDeltaMmF => "setup.tieRodDeltaMmF",
            Self::TieRodDeltaMmR => "setup.tieRodDeltaMmR",
            Self::CamberShimDegF => "setup.camberShimDegF",
            Self::CamberShimDegR => "setup.camberShimDegR",
            Self::BrakeBias => "setup.brakeBias",
            Self::AeroLevel => "setup.aeroLevel",
            Self::AeroBalance => "setup.aeroBalance",
        }
    }

    #[allow(clippy::should_implement_trait)]
    #[must_use]
    pub fn from_str(value: &str) -> Option<Self> {
        match value {
            "setup.fuelMass" => Some(Self::FuelMass),
            "setup.frontWeightPct" => Some(Self::FrontWeightPct),
            "setup.cgHeight" => Some(Self::CgHeight),
            "setup.cgLateral" => Some(Self::CgLateral),
            "setup.torsionRateF" => Some(Self::TorsionRateF),
            "setup.torsionRateR" => Some(Self::TorsionRateR),
            "setup.damperRateF" => Some(Self::DamperRateF),
            "setup.damperRateR" => Some(Self::DamperRateR),
            "setup.arbRateF" => Some(Self::ArbRateF),
            "setup.arbRateR" => Some(Self::ArbRateR),
            "setup.bumpStopGapF" => Some(Self::BumpStopGapF),
            "setup.bumpStopGapR" => Some(Self::BumpStopGapR),
            "setup.rodLengthDeltaMmF" => Some(Self::RodLengthDeltaMmF),
            "setup.rodLengthDeltaMmR" => Some(Self::RodLengthDeltaMmR),
            "setup.tieRodDeltaMmF" => Some(Self::TieRodDeltaMmF),
            "setup.tieRodDeltaMmR" => Some(Self::TieRodDeltaMmR),
            "setup.camberShimDegF" => Some(Self::CamberShimDegF),
            "setup.camberShimDegR" => Some(Self::CamberShimDegR),
            "setup.brakeBias" => Some(Self::BrakeBias),
            "setup.aeroLevel" => Some(Self::AeroLevel),
            "setup.aeroBalance" => Some(Self::AeroBalance),
            _ => None,
        }
    }

    #[must_use]
    pub const fn affects_suspension_geometry(self) -> bool {
        matches!(
            self,
            Self::RodLengthDeltaMmF
                | Self::RodLengthDeltaMmR
                | Self::TieRodDeltaMmF
                | Self::TieRodDeltaMmR
                | Self::CamberShimDegF
                | Self::CamberShimDegR
        )
    }

    #[must_use]
    pub const fn get(self, setup: &SetupV1) -> Scalar {
        match self {
            Self::FuelMass => setup.fuel_mass,
            Self::FrontWeightPct => setup.front_weight_pct,
            Self::CgHeight => setup.cg_height,
            Self::CgLateral => setup.cg_lateral,
            Self::TorsionRateF => setup.torsion_rate_f,
            Self::TorsionRateR => setup.torsion_rate_r,
            Self::DamperRateF => setup.damper_rate_f,
            Self::DamperRateR => setup.damper_rate_r,
            Self::ArbRateF => setup.arb_rate_f,
            Self::ArbRateR => setup.arb_rate_r,
            Self::BumpStopGapF => setup.bump_stop_gap_f,
            Self::BumpStopGapR => setup.bump_stop_gap_r,
            Self::RodLengthDeltaMmF => setup.rod_length_delta_mm_f,
            Self::RodLengthDeltaMmR => setup.rod_length_delta_mm_r,
            Self::TieRodDeltaMmF => setup.tie_rod_delta_mm_f,
            Self::TieRodDeltaMmR => setup.tie_rod_delta_mm_r,
            Self::CamberShimDegF => setup.camber_shim_deg_f,
            Self::CamberShimDegR => setup.camber_shim_deg_r,
            Self::BrakeBias => setup.brake_bias,
            Self::AeroLevel => setup.aero_level,
            Self::AeroBalance => setup.aero_balance,
        }
    }

    pub fn set(self, setup: &mut SetupV1, value: Scalar) {
        match self {
            Self::FuelMass => setup.fuel_mass = value,
            Self::FrontWeightPct => setup.front_weight_pct = value,
            Self::CgHeight => setup.cg_height = value,
            Self::CgLateral => setup.cg_lateral = value,
            Self::TorsionRateF => setup.torsion_rate_f = value,
            Self::TorsionRateR => setup.torsion_rate_r = value,
            Self::DamperRateF => setup.damper_rate_f = value,
            Self::DamperRateR => setup.damper_rate_r = value,
            Self::ArbRateF => setup.arb_rate_f = value,
            Self::ArbRateR => setup.arb_rate_r = value,
            Self::BumpStopGapF => setup.bump_stop_gap_f = value,
            Self::BumpStopGapR => setup.bump_stop_gap_r = value,
            Self::RodLengthDeltaMmF => setup.rod_length_delta_mm_f = value,
            Self::RodLengthDeltaMmR => setup.rod_length_delta_mm_r = value,
            Self::TieRodDeltaMmF => setup.tie_rod_delta_mm_f = value,
            Self::TieRodDeltaMmR => setup.tie_rod_delta_mm_r = value,
            Self::CamberShimDegF => setup.camber_shim_deg_f = value,
            Self::CamberShimDegR => setup.camber_shim_deg_r = value,
            Self::BrakeBias => setup.brake_bias = value,
            Self::AeroLevel => setup.aero_level = value,
            Self::AeroBalance => setup.aero_balance = value,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct SweepAxis {
    pub path: NumericSetupPath,
    pub start: Scalar,
    pub end: Scalar,
    pub count: usize,
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct ResolvedSweepAxis {
    pub path: NumericSetupPath,
    pub start: Scalar,
    pub end: Scalar,
    pub count: usize,
    pub values: Vec<Scalar>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
pub enum SweepMetric {
    #[cfg_attr(feature = "std", serde(rename = "cplvN"))]
    CplvN,
    #[cfg_attr(feature = "std", serde(rename = "minGapMm"))]
    MinGapMm,
    #[cfg_attr(feature = "std", serde(rename = "minRideHeightMm"))]
    MinRideHeightMm,
    #[cfg_attr(feature = "std", serde(rename = "bottomMs"))]
    BottomMs,
    #[cfg_attr(feature = "std", serde(rename = "liftMs"))]
    LiftMs,
    #[cfg_attr(feature = "std", serde(rename = "brakeDistM"))]
    BrakeDistM,
    #[cfg_attr(feature = "std", serde(rename = "peakDecelG"))]
    PeakDecelG,
    #[cfg_attr(feature = "std", serde(rename = "peakLatG"))]
    PeakLatG,
    #[cfg_attr(feature = "std", serde(rename = "trimLatGAbs"))]
    TrimLatGAbs,
    #[cfg_attr(feature = "std", serde(rename = "yawDelayMs"))]
    YawDelayMs,
    #[cfg_attr(feature = "std", serde(rename = "steadyUndersteerDeg"))]
    SteadyUndersteerDeg,
    #[cfg_attr(feature = "std", serde(rename = "settlingTimeS"))]
    SettlingTimeS,
    #[cfg_attr(feature = "std", serde(rename = "peakSteerCorrectionDeg"))]
    PeakSteerCorrectionDeg,
    #[cfg_attr(feature = "std", serde(rename = "peakLateralDriftM"))]
    PeakLateralDriftM,
}

impl SweepMetric {
    pub const ALL: [Self; 14] = [
        Self::CplvN,
        Self::MinGapMm,
        Self::MinRideHeightMm,
        Self::BottomMs,
        Self::LiftMs,
        Self::BrakeDistM,
        Self::PeakDecelG,
        Self::PeakLatG,
        Self::TrimLatGAbs,
        Self::YawDelayMs,
        Self::SteadyUndersteerDeg,
        Self::SettlingTimeS,
        Self::PeakSteerCorrectionDeg,
        Self::PeakLateralDriftM,
    ];

    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::CplvN => "cplvN",
            Self::MinGapMm => "minGapMm",
            Self::MinRideHeightMm => "minRideHeightMm",
            Self::BottomMs => "bottomMs",
            Self::LiftMs => "liftMs",
            Self::BrakeDistM => "brakeDistM",
            Self::PeakDecelG => "peakDecelG",
            Self::PeakLatG => "peakLatG",
            Self::TrimLatGAbs => "trimLatGAbs",
            Self::YawDelayMs => "yawDelayMs",
            Self::SteadyUndersteerDeg => "steadyUndersteerDeg",
            Self::SettlingTimeS => "settlingTimeS",
            Self::PeakSteerCorrectionDeg => "peakSteerCorrectionDeg",
            Self::PeakLateralDriftM => "peakLateralDriftM",
        }
    }

    #[allow(clippy::should_implement_trait)]
    #[must_use]
    pub fn from_str(value: &str) -> Option<Self> {
        match value {
            "cplvN" => Some(Self::CplvN),
            "minGapMm" => Some(Self::MinGapMm),
            "minRideHeightMm" => Some(Self::MinRideHeightMm),
            "bottomMs" => Some(Self::BottomMs),
            "liftMs" => Some(Self::LiftMs),
            "brakeDistM" => Some(Self::BrakeDistM),
            "peakDecelG" => Some(Self::PeakDecelG),
            "peakLatG" => Some(Self::PeakLatG),
            "trimLatGAbs" => Some(Self::TrimLatGAbs),
            "yawDelayMs" => Some(Self::YawDelayMs),
            "steadyUndersteerDeg" => Some(Self::SteadyUndersteerDeg),
            "settlingTimeS" => Some(Self::SettlingTimeS),
            "peakSteerCorrectionDeg" => Some(Self::PeakSteerCorrectionDeg),
            "peakLateralDriftM" => Some(Self::PeakLateralDriftM),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct SweepRequest {
    pub run_id: String,
    pub base: PhysicsInputV1,
    pub axes: [SweepAxis; 2],
    pub metrics: Vec<SweepMetric>,
    pub step_hz: u32,
    pub seed: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "lowercase"))]
pub enum LimitAxle {
    Front,
    Rear,
}

impl From<Axle> for LimitAxle {
    fn from(value: Axle) -> Self {
        match value {
            Axle::Front => Self::Front,
            Axle::Rear => Self::Rear,
        }
    }
}

impl LimitAxle {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Front => "front",
            Self::Rear => "rear",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct SweepTrimCell {
    pub achieved_lat_g: Scalar,
    pub max_lat_g: Scalar,
    pub limit_axle: Option<LimitAxle>,
}

impl SweepTrimCell {
    #[must_use]
    pub const fn pending() -> Self {
        Self {
            achieved_lat_g: Scalar::NAN,
            max_lat_g: Scalar::NAN,
            limit_axle: None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u16)]
pub enum CellStatus {
    Ok = 0,
    Trim = 1,
    Numerics = 2,
    Cancelled = 3,
    Invalid = 4,
    Internal = 5,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
pub enum SweepCellOutcome {
    #[cfg_attr(feature = "std", serde(rename = "settled"))]
    Settled = 0,
    #[cfg_attr(feature = "std", serde(rename = "stopped_and_settled"))]
    StoppedAndSettled = 1,
    #[cfg_attr(feature = "std", serde(rename = "unsettled_tail_cap"))]
    UnsettledTailCap = 2,
    #[cfg_attr(feature = "std", serde(rename = "global_time_cap"))]
    GlobalTimeCap = 3,
    #[cfg_attr(feature = "std", serde(rename = "departed_cutoff"))]
    DepartedCutoff = 4,
    #[cfg_attr(feature = "std", serde(rename = "trim_unreachable"))]
    TrimUnreachable = 5,
    #[cfg_attr(feature = "std", serde(rename = "plant_infeasible"))]
    PlantInfeasible = 6,
    #[cfg_attr(feature = "std", serde(rename = "numerics_diverged"))]
    NumericsDiverged = 7,
}

impl SweepCellOutcome {
    pub const ALL: [Self; 8] = [
        Self::Settled,
        Self::StoppedAndSettled,
        Self::UnsettledTailCap,
        Self::GlobalTimeCap,
        Self::DepartedCutoff,
        Self::TrimUnreachable,
        Self::PlantInfeasible,
        Self::NumericsDiverged,
    ];

    #[must_use]
    pub const fn code(self) -> u8 {
        self as u8
    }

    #[must_use]
    pub const fn from_code(code: u8) -> Option<Self> {
        match code {
            0 => Some(Self::Settled),
            1 => Some(Self::StoppedAndSettled),
            2 => Some(Self::UnsettledTailCap),
            3 => Some(Self::GlobalTimeCap),
            4 => Some(Self::DepartedCutoff),
            5 => Some(Self::TrimUnreachable),
            6 => Some(Self::PlantInfeasible),
            7 => Some(Self::NumericsDiverged),
            _ => None,
        }
    }

    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Settled => "settled",
            Self::StoppedAndSettled => "stopped_and_settled",
            Self::UnsettledTailCap => "unsettled_tail_cap",
            Self::GlobalTimeCap => "global_time_cap",
            Self::DepartedCutoff => "departed_cutoff",
            Self::TrimUnreachable => "trim_unreachable",
            Self::PlantInfeasible => "plant_infeasible",
            Self::NumericsDiverged => "numerics_diverged",
        }
    }

    #[allow(clippy::should_implement_trait)]
    #[must_use]
    pub fn from_str(value: &str) -> Option<Self> {
        match value {
            "settled" => Some(Self::Settled),
            "stopped_and_settled" => Some(Self::StoppedAndSettled),
            "unsettled_tail_cap" => Some(Self::UnsettledTailCap),
            "global_time_cap" => Some(Self::GlobalTimeCap),
            "departed_cutoff" => Some(Self::DepartedCutoff),
            "trim_unreachable" => Some(Self::TrimUnreachable),
            "plant_infeasible" => Some(Self::PlantInfeasible),
            "numerics_diverged" => Some(Self::NumericsDiverged),
            _ => None,
        }
    }

    #[must_use]
    pub const fn has_finite_settling_time(self) -> bool {
        matches!(self, Self::Settled | Self::StoppedAndSettled)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct SweepCell {
    pub index: usize,
    pub ix: usize,
    pub iy: usize,
    pub axis_values: [Scalar; 2],
    pub metrics: Vec<Scalar>,
    pub status: CellStatus,
    pub outcome: SweepCellOutcome,
    pub trim: SweepTrimCell,
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct SweepMetricSeries {
    pub metric: SweepMetric,
    pub values: Vec<Scalar>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "lowercase"))]
pub enum SweepRunStatus {
    Completed,
    Cancelled,
    Failed,
}

impl SweepRunStatus {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::Cancelled => "cancelled",
            Self::Failed => "failed",
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct ProtocolError {
    pub code: String,
    pub session_id: Option<String>,
    pub request_id: Option<String>,
    pub fatal: bool,
    pub message: String,
    #[cfg(feature = "std")]
    pub details: Option<Box<BTreeMap<String, String>>>,
    #[cfg(not(feature = "std"))]
    pub details: Option<Box<Vec<(String, String)>>>,
}

impl ProtocolError {
    #[must_use]
    pub fn sweep_invalid(message: impl Into<String>) -> Self {
        Self {
            code: String::from("E_SWEEP_INVALID"),
            session_id: None,
            request_id: None,
            fatal: false,
            message: message.into(),
            details: None,
        }
    }

    #[must_use]
    pub fn io(message: impl Into<String>) -> Self {
        Self {
            code: String::from("E_IO"),
            session_id: None,
            request_id: None,
            fatal: false,
            message: message.into(),
            details: None,
        }
    }

    #[must_use]
    pub fn internal(message: impl Into<String>) -> Self {
        Self {
            code: String::from("E_INTERNAL"),
            session_id: None,
            request_id: None,
            fatal: true,
            message: message.into(),
            details: None,
        }
    }
}

pub type SweepError = ProtocolError;

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct SweepResult {
    pub run_id: String,
    pub status: SweepRunStatus,
    pub axes: [ResolvedSweepAxis; 2],
    pub metrics: Vec<SweepMetricSeries>,
    pub cell_status: Vec<u16>,
    pub cell_outcome: Vec<u8>,
    pub cell_trim: Vec<SweepTrimCell>,
    pub input_hash: String,
    pub sweep_request_hash: String,
    pub step_hz: u32,
    pub seed: u64,
    pub completed_count: usize,
    #[cfg_attr(feature = "std", serde(default))]
    pub total_steps: u64,
    pub error: Option<ProtocolError>,
    #[cfg_attr(feature = "std", serde(default))]
    pub base_input: PhysicsInputV1,
}

#[derive(Clone, Debug)]
pub struct SweepGrid {
    pub axes: [ResolvedSweepAxis; 2],
    pub sample_stride: usize,
    pub dt: Scalar,
    pub has_active_excitation: bool,
    pub rebuilds_geometry: bool,
    pub base_suspension: SuspensionGeometry,
    pub(crate) base_geometry: BaseGeometryCache,
    pub input_hash: String,
    pub sweep_request_hash: String,
}

impl PartialEq for SweepGrid {
    fn eq(&self, other: &Self) -> bool {
        self.axes == other.axes
            && self.sample_stride == other.sample_stride
            && self.dt == other.dt
            && self.has_active_excitation == other.has_active_excitation
            && self.rebuilds_geometry == other.rebuilds_geometry
            && self.input_hash == other.input_hash
            && self.sweep_request_hash == other.sweep_request_hash
    }
}

impl SweepGrid {
    #[must_use]
    pub const fn len(&self) -> usize {
        self.axes[0].count * self.axes[1].count
    }

    #[must_use]
    pub const fn is_empty(&self) -> bool {
        false
    }

    #[must_use]
    pub const fn coordinates(&self, index: usize) -> (usize, usize) {
        (index / self.axes[1].count, index % self.axes[1].count)
    }

    pub fn new(request: &SweepRequest) -> Result<Self, SweepError> {
        validate_request(request, None)
    }

    pub fn new_with_input_hash(
        request: &SweepRequest,
        expected_input_hash: Option<&str>,
    ) -> Result<Self, SweepError> {
        validate_request(request, expected_input_hash)
    }
}

#[derive(Clone, Debug, Default)]
pub struct CancellationToken(Arc<AtomicBool>);

impl CancellationToken {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.0.store(true, Ordering::Release);
    }

    #[must_use]
    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::Acquire)
    }
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct SweepProgressEvent {
    pub run_id: String,
    pub completed_count: usize,
    pub total: usize,
    pub last_cell_index: Option<usize>,
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct SweepCellEvent {
    pub run_id: String,
    pub cell_index: usize,
    pub metrics: Vec<Scalar>,
    pub status: u16,
    pub outcome: u8,
}

pub trait SweepEventSink: Sync {
    fn on_progress(&self, event: SweepProgressEvent);
    fn on_cell(&self, event: SweepCellEvent);
}

#[derive(Clone, Copy, Debug, Default)]
pub struct NoopSweepSink;

impl SweepEventSink for NoopSweepSink {
    fn on_progress(&self, _event: SweepProgressEvent) {}
    fn on_cell(&self, _event: SweepCellEvent) {}
}

pub type SweepRequestV1 = SweepRequest;
pub type SweepResultV1 = SweepResult;

const MAX_SAFE_INTEGER: u64 = (1_u64 << 53) - 1;

#[cold]
#[inline(never)]
fn invalid(message: &str) -> SweepError {
    ProtocolError::sweep_invalid(message)
}

#[cold]
#[inline(never)]
fn invalid_join(a: &str, b: &str) -> SweepError {
    let mut s = String::with_capacity(a.len() + b.len());
    s.push_str(a);
    s.push_str(b);
    ProtocolError::sweep_invalid(s)
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn resolve_axis(axis: SweepAxis) -> Result<ResolvedSweepAxis, SweepError> {
    if !(SWEEP_MIN_AXIS_COUNT..=SWEEP_MAX_AXIS_COUNT).contains(&axis.count) {
        return Err(invalid_join(
            axis.path.as_str(),
            " count must be an integer in [2, 64]",
        ));
    }
    if !axis.start.is_finite() || !axis.end.is_finite() {
        return Err(invalid_join(
            axis.path.as_str(),
            " endpoints must be finite numbers",
        ));
    }
    let mut values = Vec::with_capacity(axis.count);
    let denominator = (axis.count - 1) as Scalar;
    for index in 0..axis.count {
        values.push(axis.start + (axis.end - axis.start) * index as Scalar / denominator);
    }
    values[0] = axis.start;
    values[axis.count - 1] = axis.end;
    Ok(ResolvedSweepAxis {
        path: axis.path,
        start: axis.start,
        end: axis.end,
        count: axis.count,
        values,
    })
}

fn validate_request(
    request: &SweepRequest,
    expected_input_hash: Option<&str>,
) -> Result<SweepGrid, SweepError> {
    if request.run_id.is_empty() {
        return Err(invalid("runId must not be empty"));
    }
    if request.seed > MAX_SAFE_INTEGER {
        return Err(invalid("seed must be an integer in [0, 2^53-1]"));
    }
    if !matches!(request.step_hz, 500 | 1000 | 2000) {
        return Err(invalid("stepHz must be 500, 1000, or 2000"));
    }
    if request.axes[0].path == request.axes[1].path {
        return Err(invalid("the two setup axes must be different"));
    }
    if request.metrics.is_empty() {
        return Err(invalid("at least one metric is required"));
    }
    for index in 0..request.metrics.len() {
        if request.metrics[..index].contains(&request.metrics[index]) {
            return Err(invalid("metrics must not contain duplicates"));
        }
    }
    if let Some(exc) = &request.base.excitation {
        if !exc.is_valid() {
            return Err(invalid("base.excitation failed L1 validation"));
        }
    }

    let axes = [
        resolve_axis(request.axes[0])?,
        resolve_axis(request.axes[1])?,
    ];
    let input_hash = physics_input_hash_hex(&request.base, request.step_hz, request.seed)
        .map_err(|error| invalid_join("invalid base physics input: ", error.message()))?;
    if let Some(expected) = expected_input_hash {
        if expected != input_hash {
            return Err(invalid("expected inputHash does not match sweep base"));
        }
    }
    let sample_stride = (request.step_hz / 100) as usize;
    let active = has_active_excitation(request.base.excitation.as_ref());
    let rebuilds_geometry =
        axes[0].path.affects_suspension_geometry() || axes[1].path.affects_suspension_geometry();
    let base_suspension = build_base_suspension(&request.base)
        .ok_or_else(|| invalid("base suspension mechanism cannot assemble"))?;
    let base_geometry = evaluate_base_geometry_cache(&request.base, &base_suspension);
    let mut grid = SweepGrid {
        axes,
        sample_stride,
        dt: 1.0 / request.step_hz as Scalar,
        has_active_excitation: active,
        rebuilds_geometry,
        base_suspension,
        base_geometry,
        input_hash,
        sweep_request_hash: String::new(),
    };
    let hash_bytes = request_hash(request, &grid)?;
    grid.sweep_request_hash = hash_hex(hash_bytes);
    Ok(grid)
}

fn cbor_number(out: &mut Vec<u8>, value: Scalar) -> Result<(), SweepError> {
    crate::replay::cbor_number(out, value)
        .map_err(|_| invalid("non-finite numbers cannot enter deterministic CBOR"))
}

fn encode_axis(out: &mut Vec<u8>, axis: &ResolvedSweepAxis) -> Result<(), SweepError> {
    cbor_len(out, 5, 5);
    cbor_text(out, "count");
    cbor_number(out, axis.count as Scalar)?;
    cbor_text(out, "end");
    cbor_number(out, axis.end)?;
    cbor_text(out, "path");
    cbor_text(out, axis.path.as_str());
    cbor_text(out, "start");
    cbor_number(out, axis.start)?;
    cbor_text(out, "values");
    cbor_len(out, 4, axis.values.len());
    for value in &axis.values {
        cbor_number(out, *value)?;
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn request_hash(request: &SweepRequest, grid: &SweepGrid) -> Result<[u8; 32], SweepError> {
    let mut encoded = Vec::new();
    cbor_len(&mut encoded, 5, 5);
    cbor_text(&mut encoded, "axes");
    cbor_len(&mut encoded, 4, 2);
    encode_axis(&mut encoded, &grid.axes[0])?;
    encode_axis(&mut encoded, &grid.axes[1])?;
    cbor_text(&mut encoded, "inputHash");
    cbor_text(&mut encoded, &grid.input_hash);
    cbor_text(&mut encoded, "metrics");
    cbor_len(&mut encoded, 4, request.metrics.len());
    for metric in &request.metrics {
        cbor_text(&mut encoded, metric.as_str());
    }
    cbor_text(&mut encoded, "seed");
    cbor_number(&mut encoded, request.seed as Scalar)?;
    cbor_text(&mut encoded, "stepHz");
    cbor_number(&mut encoded, Scalar::from(request.step_hz))?;
    Ok(domain_hash(b"FS01-SWEEP-REQUEST-V2", &encoded))
}

pub fn input_for_cell(
    request: &SweepRequest,
    grid: &SweepGrid,
    index: usize,
) -> Result<PhysicsInputV1, SweepError> {
    if index >= grid.len() {
        return Err(invalid("cellIndex is outside the sweep grid"));
    }
    let (ix, iy) = grid.coordinates(index);
    let mut input = request.base.clone();
    grid.axes[0]
        .path
        .set(&mut input.setup, grid.axes[0].values[ix]);
    grid.axes[1]
        .path
        .set(&mut input.setup, grid.axes[1].values[iy]);
    Ok(input)
}

fn pending_cell(request: &SweepRequest, grid: &SweepGrid, index: usize) -> SweepCell {
    let (ix, iy) = grid.coordinates(index);
    SweepCell {
        index,
        ix,
        iy,
        axis_values: [grid.axes[0].values[ix], grid.axes[1].values[iy]],
        metrics: vec![Scalar::NAN; request.metrics.len()],
        status: CellStatus::Cancelled,
        outcome: SweepCellOutcome::PlantInfeasible,
        trim: SweepTrimCell::pending(),
    }
}

fn sim_is_finite(sim: &Sim) -> bool {
    let state = sim.state;
    [
        state.position.x,
        state.position.y,
        state.position.z,
        state.velocity.x,
        state.velocity.y,
        state.velocity.z,
        state.quaternion.w,
        state.quaternion.x,
        state.quaternion.y,
        state.quaternion.z,
        state.omega_body.x,
        state.omega_body.y,
        state.omega_body.z,
    ]
    .into_iter()
    .all(Scalar::is_finite)
        && state.wheel_omega.into_iter().all(Scalar::is_finite)
        && state.wheel_angle.into_iter().all(Scalar::is_finite)
        && sim.tire_state.kappa.into_iter().all(Scalar::is_finite)
        && sim.tire_state.sigma_y.into_iter().all(Scalar::is_finite)
        && sim.thermal.temperature_c.into_iter().all(Scalar::is_finite)
        && sim.flags.finite
        && !sim.solver_failed
}

fn setup_parameters_positive(setup: &SetupV1) -> bool {
    setup.fuel_mass.is_finite()
        && setup.fuel_mass >= 0.0
        && setup.front_weight_pct.is_finite()
        && setup.front_weight_pct >= 5.0
        && setup.front_weight_pct <= 95.0
        && setup.cg_height.is_finite()
        && setup.cg_height > 0.02
        && setup.cg_lateral.is_finite()
        && setup.torsion_rate_f.is_finite()
        && setup.torsion_rate_f >= 1.0
        && setup.torsion_rate_r.is_finite()
        && setup.torsion_rate_r >= 1.0
        && setup.damper_rate_f.is_finite()
        && setup.damper_rate_f >= 0.0
        && setup.damper_rate_r.is_finite()
        && setup.damper_rate_r >= 0.0
        && setup.arb_rate_f.is_finite()
        && setup.arb_rate_f >= 0.0
        && setup.arb_rate_r.is_finite()
        && setup.arb_rate_r >= 0.0
        && setup.bump_stop_gap_f.is_finite()
        && setup.bump_stop_gap_f >= 0.0
        && setup.bump_stop_gap_r.is_finite()
        && setup.bump_stop_gap_r >= 0.0
        && setup.brake_bias.is_finite()
        && setup.brake_bias >= 0.0
        && setup.brake_bias <= 100.0
        && setup.aero_level.is_finite()
        && setup.aero_level >= 0.0
        && setup.aero_level <= 100.0
        && (AERO_BALANCE_PCT_CLAMP.0..=AERO_BALANCE_PCT_CLAMP.1).contains(&setup.aero_balance)
}

#[must_use]
pub fn execute_cell(request: &SweepRequest, grid: &SweepGrid, index: usize) -> SweepCell {
    let mut scratch = Box::new(SweepStepScratch::new());
    execute_cell_with_scratch(request, grid, index, &mut scratch)
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
#[must_use]
pub fn execute_cell_into_slice(
    request: &SweepRequest,
    grid: &SweepGrid,
    index: usize,
    scratch: &mut SweepStepScratch,
    metrics_out: &mut [Scalar],
) -> (CellStatus, SweepCellOutcome, SweepTrimCell) {
    let (status, outcome, trim, _) =
        execute_cell_into_slice_counted(request, grid, index, scratch, metrics_out);
    (status, outcome, trim)
}

#[inline]
fn classify_infeasible_cell_outcome(input: &PhysicsInputV1) -> SweepCellOutcome {
    if !evaluate_plant_feasibility_only(input).0 {
        SweepCellOutcome::PlantInfeasible
    } else {
        SweepCellOutcome::TrimUnreachable
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
#[must_use]
fn execute_cell_into_slice_counted(
    request: &SweepRequest,
    grid: &SweepGrid,
    index: usize,
    scratch: &mut SweepStepScratch,
    metrics_out: &mut [Scalar],
) -> (CellStatus, SweepCellOutcome, SweepTrimCell, u64) {
    let cell_input = match input_for_cell(request, grid, index) {
        Ok(input) => input,
        Err(_) => {
            metrics_out.fill(Scalar::NAN);
            return (
                CellStatus::Invalid,
                SweepCellOutcome::PlantInfeasible,
                SweepTrimCell::pending(),
                0,
            );
        }
    };
    if !setup_parameters_positive(&cell_input.setup) {
        metrics_out.fill(Scalar::NAN);
        return (
            CellStatus::Trim,
            SweepCellOutcome::PlantInfeasible,
            SweepTrimCell::pending(),
            0,
        );
    }
    if grid.rebuilds_geometry {
        let (feasible, _) = evaluate_feasibility_only(&cell_input);
        if !feasible {
            metrics_out.fill(Scalar::NAN);
            let outcome = classify_infeasible_cell_outcome(&cell_input);
            return (CellStatus::Trim, outcome, SweepTrimCell::pending(), 0);
        }
    }

    let mut sim = if grid.rebuilds_geometry {
        Sim::new(cell_input)
    } else {
        Sim::new_with_suspension(cell_input, grid.base_suspension)
    };
    let trim = sim.trim_result.unwrap_or_else(|| {
        compute_trim(&TrimInput::new(&sim.reference.input).with_reference(&sim.reference))
    });
    let trim_cell = SweepTrimCell {
        achieved_lat_g: trim.achieved_lat_g,
        max_lat_g: trim.max_lat_g,
        limit_axle: trim.limit_axle.map(LimitAxle::from),
    };
    if !sim.reference.assembly_ok {
        metrics_out.fill(Scalar::NAN);
        return (
            CellStatus::Trim,
            SweepCellOutcome::PlantInfeasible,
            trim_cell,
            0,
        );
    }
    if !sim_is_finite(&sim) {
        metrics_out.fill(Scalar::NAN);
        return (
            CellStatus::Numerics,
            SweepCellOutcome::NumericsDiverged,
            trim_cell,
            0,
        );
    }
    if !trim.feasible
        || (!grid.rebuilds_geometry
            && !evaluate_non_geometry_feasibility(
                &sim.reference.input,
                &sim.reference,
                &trim,
                &grid.base_geometry,
            ))
    {
        metrics_out.fill(Scalar::NAN);
        let outcome = classify_infeasible_cell_outcome(&sim.reference.input);
        return (CellStatus::Trim, outcome, trim_cell, 0);
    }

    let mut statistics = CellStatistics::new(if grid.has_active_excitation { 256 } else { 1 });
    let mut driver = DriverRegulator::from_sim(
        &sim,
        sim.reference.input.driver.to_regulator_mode(),
    );
    driver.latch_boundary(&mut sim, grid.dt);
    scratch.has_cached = false;
    sim.capture_fast_boundary_into(grid.dt, scratch);
    let init_rh_f = DESIGN_RIDE_HEIGHT_F
        + 0.5
            * (scratch.boundary_eval.corners[0].corner_rel_y
                + scratch.boundary_eval.corners[1].corner_rel_y)
            * 1000.0;
    let init_rh_r = DESIGN_RIDE_HEIGHT_R
        + 0.5
            * (scratch.boundary_eval.corners[2].corner_rel_y
                + scratch.boundary_eval.corners[3].corner_rel_y)
            * 1000.0;
    let static_bad = init_rh_f <= 0.0
        || init_rh_r <= 0.0
        || scratch
            .boundary_eval
            .corners
            .iter()
            .any(|c| c.force <= 1.0 || c.remaining_gap_mm <= 0.0);
    if static_bad {
        metrics_out.fill(Scalar::NAN);
        let outcome = classify_infeasible_cell_outcome(&sim.reference.input);
        return (CellStatus::Trim, outcome, trim_cell, 0);
    }

    if !statistics.push(&sim, &scratch.boundary_eval, driver.telemetry_sample()) {
        metrics_out.fill(Scalar::NAN);
        return (
            CellStatus::Numerics,
            SweepCellOutcome::NumericsDiverged,
            trim_cell,
            0,
        );
    }
    scratch.has_cached = true;

    let mut outcome = SweepCellOutcome::Settled;
    let mut settling_metric = 0.0;
    let mut steps_executed = 0_u64;
    if grid.has_active_excitation {
        let t_exc_s = sim
            .program
            .as_ref()
            .map_or(0.0, |p| scalar::js_max(0.0, p.active_duration_s));
        let truncated_by_stop = sim
            .program
            .as_ref()
            .and_then(|p| p.distance_map.as_ref())
            .is_some_and(|m| m.truncated_by_stop);
        let initial_speed_kph = sim.reference.input.boundary.normalized().speed_kph;
        let mut detector = EndogenousDetector::default();
        let mut termination = EpisodeTerminationKind::GlobalTimeCap;
        let mut settling_opt: Option<Scalar> = None;

        if let Some((term, settle)) = detector.check_sample(
            0,
            &sim,
            &scratch.boundary_eval,
            t_exc_s,
            initial_speed_kph,
            truncated_by_stop,
        ) {
            termination = term;
            settling_opt = settle;
        } else {
            for sample_idx in 1..EPISODE_BUNDLE_MAX_SAMPLES {
                for sub_step in 0..grid.sample_stride {
                    let _ = driver.step_fast(&mut sim, grid.dt, scratch);
                    if driver.is_open_loop() {
                        driver.observe_post_step(&sim, grid.dt);
                    }
                    if !sim_is_finite(&sim) {
                        metrics_out.fill(Scalar::NAN);
                        return (
                            CellStatus::Numerics,
                            SweepCellOutcome::NumericsDiverged,
                            trim_cell,
                            steps_executed + sub_step as u64 + 1,
                        );
                    }
                }
                steps_executed += grid.sample_stride as u64;
                driver.latch_boundary(&mut sim, grid.dt);
                sim.capture_fast_boundary_into(grid.dt, scratch);
                if !statistics.push(&sim, &scratch.boundary_eval, driver.telemetry_sample()) {
                    metrics_out.fill(Scalar::NAN);
                    return (
                        CellStatus::Numerics,
                        SweepCellOutcome::NumericsDiverged,
                        trim_cell,
                        steps_executed,
                    );
                }
                scratch.has_cached = true;
                if let Some((term, settle)) = detector.check_sample(
                    sample_idx,
                    &sim,
                    &scratch.boundary_eval,
                    t_exc_s,
                    initial_speed_kph,
                    truncated_by_stop,
                ) {
                    termination = term;
                    settling_opt = settle;
                    break;
                }
            }
        }

        let mapped = match termination {
            EpisodeTerminationKind::Settled => {
                (SweepCellOutcome::Settled, settling_opt.unwrap_or(0.0))
            }
            EpisodeTerminationKind::StoppedAndSettled => {
                (SweepCellOutcome::StoppedAndSettled, settling_opt.unwrap_or(0.0))
            }
            EpisodeTerminationKind::SteadyPoint => (SweepCellOutcome::Settled, 0.0),
            EpisodeTerminationKind::UnsettledTailCap => {
                (SweepCellOutcome::UnsettledTailCap, Scalar::NAN)
            }
            EpisodeTerminationKind::GlobalTimeCap => {
                (SweepCellOutcome::GlobalTimeCap, Scalar::NAN)
            }
            EpisodeTerminationKind::DepartedCutoff => {
                (SweepCellOutcome::DepartedCutoff, Scalar::NAN)
            }
            EpisodeTerminationKind::Diverged => {
                metrics_out.fill(Scalar::NAN);
                return (
                    CellStatus::Numerics,
                    SweepCellOutcome::NumericsDiverged,
                    trim_cell,
                    steps_executed,
                );
            }
        };
        outcome = mapped.0;
        settling_metric = mapped.1;
    }

    for (slot, metric) in metrics_out.iter_mut().zip(&request.metrics) {
        *slot = statistics.metric(*metric, &trim, settling_metric);
    }
    let all_valid = metrics_out
        .iter()
        .zip(&request.metrics)
        .all(|(value, metric)| {
            if *metric == SweepMetric::SettlingTimeS && !outcome.has_finite_settling_time() {
                true
            } else {
                value.is_finite()
            }
        });
    if all_valid {
        (CellStatus::Ok, outcome, trim_cell, steps_executed)
    } else {
        metrics_out.fill(Scalar::NAN);
        (
            CellStatus::Numerics,
            SweepCellOutcome::NumericsDiverged,
            trim_cell,
            steps_executed,
        )
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
#[must_use]
pub fn execute_cell_with_scratch(
    request: &SweepRequest,
    grid: &SweepGrid,
    index: usize,
    scratch: &mut SweepStepScratch,
) -> SweepCell {
    execute_cell_with_scratch_counted(request, grid, index, scratch).0
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
#[must_use]
fn execute_cell_with_scratch_counted(
    request: &SweepRequest,
    grid: &SweepGrid,
    index: usize,
    scratch: &mut SweepStepScratch,
) -> (SweepCell, u64) {
    let mut cell = pending_cell(request, grid, index);
    let (status, outcome, trim, steps) =
        execute_cell_into_slice_counted(request, grid, index, scratch, &mut cell.metrics);
    cell.status = status;
    cell.outcome = outcome;
    cell.trim = trim;
    (cell, steps)
}

#[derive(Clone, Copy)]
struct CellSample {
    loads: [Scalar; 4],
    time: Scalar,
    yaw_rate_deg: Scalar,
}

struct CellStatistics {
    samples: Vec<CellSample>,
    min_gap_mm: Scalar,
    min_ride_height_mm: Scalar,
    bottom_samples: usize,
    lift_samples: usize,
    braking_active: bool,
    brake_dist_m: Scalar,
    peak_decel_g: Scalar,
    peak_lat_g: Scalar,
    max_yaw_rate_deg: Scalar,
    steer_start: Option<Scalar>,
    understeer_sum: Scalar,
    understeer_count: usize,
    previous_position: Option<[Scalar; 2]>,
    peak_steer_correction_deg: Scalar,
    peak_lateral_drift_m: Scalar,
}

impl CellStatistics {
    fn new(sample_count: usize) -> Self {
        Self {
            samples: Vec::with_capacity(sample_count),
            min_gap_mm: Scalar::INFINITY,
            min_ride_height_mm: Scalar::INFINITY,
            bottom_samples: 0,
            lift_samples: 0,
            braking_active: false,
            brake_dist_m: 0.0,
            peak_decel_g: 0.0,
            peak_lat_g: 0.0,
            max_yaw_rate_deg: 0.0,
            steer_start: None,
            understeer_sum: 0.0,
            understeer_count: 0,
            previous_position: None,
            peak_steer_correction_deg: 0.0,
            peak_lateral_drift_m: 0.0,
        }
    }

    fn push(&mut self, sim: &Sim, evaluation: &Evaluation, driver: DriverTelemetrySample) -> bool {
        let corners = &evaluation.corners;
        let loads = [
            corners[0].force,
            corners[1].force,
            corners[2].force,
            corners[3].force,
        ];
        let gaps = [
            corners[0].remaining_gap_mm,
            corners[1].remaining_gap_mm,
            corners[2].remaining_gap_mm,
            corners[3].remaining_gap_mm,
        ];
        let ride_front = DESIGN_RIDE_HEIGHT_F
            + 0.5 * (corners[0].corner_rel_y + corners[1].corner_rel_y) * 1000.0;
        let ride_rear = DESIGN_RIDE_HEIGHT_R
            + 0.5 * (corners[2].corner_rel_y + corners[3].corner_rel_y) * 1000.0;
        let speed_kph = scalar::js_hypot2(sim.state.velocity.x, sim.state.velocity.z) * 3.6;
        let yaw_rate_deg = evaluation.omega_road.y * 180.0 / scalar::PI;
        let position = [sim.state.position.x, sim.state.position.z];
        let alphas = [
            corners[0].tire.alpha_deg,
            corners[1].tire.alpha_deg,
            corners[2].tire.alpha_deg,
            corners[3].tire.alpha_deg,
        ];
        #[inline(never)]
        fn all_finite(xs: &[Scalar]) -> bool {
            xs.iter().all(|v| v.is_finite())
        }
        if !all_finite(&loads)
            || !all_finite(&gaps)
            || !all_finite(&alphas)
            || !all_finite(&[
                ride_front,
                ride_rear,
                speed_kph,
                evaluation.accel_long_g,
                evaluation.accel_lat_g,
                evaluation.euler.y,
                evaluation.euler.z,
                yaw_rate_deg,
                position[0],
                position[1],
                sim.time,
                sim.steer_applied,
                driver.steer_correction_deg,
                driver.passive_lateral_drift_m,
            ])
        {
            return false;
        }

        self.samples.push(CellSample {
            loads,
            time: sim.time,
            yaw_rate_deg,
        });
        for gap in gaps {
            if gap < self.min_gap_mm {
                self.min_gap_mm = gap;
            }
        }
        let minimum_ride = if ride_front < ride_rear {
            ride_front
        } else {
            ride_rear
        };
        if minimum_ride < self.min_ride_height_mm {
            self.min_ride_height_mm = minimum_ride;
        }
        if ride_front <= 0.0 || ride_rear <= 0.0 || gaps.into_iter().any(|gap| gap <= 0.0) {
            self.bottom_samples += 1;
        }
        if loads.into_iter().any(|load| load <= 1.0) {
            self.lift_samples += 1;
        }
        if -evaluation.accel_long_g > self.peak_decel_g {
            self.peak_decel_g = -evaluation.accel_long_g;
        }
        if evaluation.accel_lat_g.abs() > self.peak_lat_g {
            self.peak_lat_g = evaluation.accel_lat_g.abs();
        }
        if yaw_rate_deg.abs() > self.max_yaw_rate_deg {
            self.max_yaw_rate_deg = yaw_rate_deg.abs();
        }
        let (brake_trigger, brake_continue) =
            crate::telemetry::active_brake_state(sim, evaluation);
        if !self.braking_active {
            if brake_trigger {
                self.braking_active = true;
            }
        } else if brake_continue {
            if let Some(previous) = self.previous_position {
                self.brake_dist_m +=
                    scalar::js_hypot2(position[0] - previous[0], position[1] - previous[1]);
            }
        } else {
            self.braking_active = false;
        }
        if self.steer_start.is_none() && sim.steer_applied.abs() > 0.5 {
            self.steer_start = Some(sim.time);
        }
        if evaluation.accel_lat_g.abs() > 0.35 {
            let alpha_front = 0.5 * (alphas[0] + alphas[1]);
            let alpha_rear = 0.5 * (alphas[2] + alphas[3]);
            let understeer =
                if speed_kph > 10.0 && scalar::js_max(alpha_front.abs(), alpha_rear.abs()) > 0.4 {
                    alpha_front.abs() - alpha_rear.abs()
                } else {
                    0.0
                };
            self.understeer_sum += understeer;
            self.understeer_count += 1;
        }
        self.peak_steer_correction_deg = scalar::js_max(
            self.peak_steer_correction_deg,
            driver.steer_correction_deg.abs(),
        );
        self.peak_lateral_drift_m = scalar::js_max(
            self.peak_lateral_drift_m,
            driver.passive_lateral_drift_m.abs(),
        );
        self.previous_position = Some(position);
        true
    }

    fn metric(&self, metric: SweepMetric, trim: &TrimResult, settling_time_s: Scalar) -> Scalar {
        match metric {
            SweepMetric::CplvN => {
                let count = self.samples.len() as Scalar;
                if count <= 0.0 {
                    return 0.0;
                }
                let mut means = [0.0; 4];
                for sample in &self.samples {
                    for (mean, load) in means.iter_mut().zip(sample.loads) {
                        *mean += load;
                    }
                }
                for mean in &mut means {
                    *mean /= count;
                }
                let mut variance_sum = 0.0;
                for sample in &self.samples {
                    for (mean, load) in means.iter().zip(sample.loads) {
                        let difference = load - *mean;
                        variance_sum += difference * difference;
                    }
                }
                scalar::sqrt(variance_sum / (4.0 * count))
            }
            SweepMetric::MinGapMm => self.min_gap_mm,
            SweepMetric::MinRideHeightMm => self.min_ride_height_mm,
            SweepMetric::BottomMs => self.bottom_samples as Scalar * 10.0,
            SweepMetric::LiftMs => self.lift_samples as Scalar * 10.0,
            SweepMetric::BrakeDistM => self.brake_dist_m,
            SweepMetric::PeakDecelG => self.peak_decel_g,
            SweepMetric::PeakLatG => self.peak_lat_g,
            SweepMetric::TrimLatGAbs => trim.achieved_lat_g.abs(),
            SweepMetric::YawDelayMs => {
                let Some(start) = self.steer_start else {
                    return 0.0;
                };
                if self.max_yaw_rate_deg <= 5.0 {
                    return 0.0;
                }
                let target = self.max_yaw_rate_deg * 0.5;
                for sample in &self.samples {
                    if sample.time >= start && sample.yaw_rate_deg.abs() >= target {
                        return scalar::js_max(0.0, (sample.time - start) * 1000.0);
                    }
                }
                0.0
            }
            SweepMetric::SteadyUndersteerDeg => {
                if self.understeer_count == 0 {
                    0.0
                } else {
                    self.understeer_sum / self.understeer_count as Scalar
                }
            }
            SweepMetric::SettlingTimeS => settling_time_s,
            SweepMetric::PeakSteerCorrectionDeg => self.peak_steer_correction_deg,
            SweepMetric::PeakLateralDriftM => self.peak_lateral_drift_m,
        }
    }
}

fn normalized_base_input(input: &PhysicsInputV1) -> PhysicsInputV1 {
    PhysicsInputV1 {
        boundary: input.boundary.normalized(),
        ..input.clone()
    }
}

fn empty_result(request: &SweepRequest, grid: &SweepGrid) -> SweepResult {
    let cells = grid.len();
    SweepResult {
        run_id: request.run_id.clone(),
        status: SweepRunStatus::Completed,
        axes: grid.axes.clone(),
        metrics: request
            .metrics
            .iter()
            .map(|metric| SweepMetricSeries {
                metric: *metric,
                values: vec![Scalar::NAN; cells],
            })
            .collect(),
        cell_status: vec![CellStatus::Cancelled as u16; cells],
        cell_outcome: vec![SWEEP_CELL_OUTCOME_PENDING; cells],
        cell_trim: vec![SweepTrimCell::pending(); cells],
        input_hash: grid.input_hash.clone(),
        sweep_request_hash: grid.sweep_request_hash.clone(),
        step_hz: request.step_hz,
        seed: request.seed,
        completed_count: 0,
        total_steps: 0,
        error: None,
        base_input: normalized_base_input(&request.base),
    }
}

fn commit_cell(result: &mut SweepResult, cell: &SweepCell) {
    if cell.status == CellStatus::Cancelled {
        return;
    }
    result.cell_status[cell.index] = cell.status as u16;
    result.cell_outcome[cell.index] = cell.outcome.code();
    result.cell_trim[cell.index] = cell.trim;
    for (series, value) in result.metrics.iter_mut().zip(&cell.metrics) {
        series.values[cell.index] = *value;
    }
    result.completed_count += 1;
}

fn publish_cell(
    sink: &dyn SweepEventSink,
    request: &SweepRequest,
    grid: &SweepGrid,
    cell: &SweepCell,
    count: usize,
) {
    sink.on_cell(SweepCellEvent {
        run_id: request.run_id.clone(),
        cell_index: cell.index,
        metrics: cell.metrics.clone(),
        status: cell.status as u16,
        outcome: cell.outcome.code(),
    });
    sink.on_progress(SweepProgressEvent {
        run_id: request.run_id.clone(),
        completed_count: count,
        total: grid.len(),
        last_cell_index: Some(cell.index),
    });
}

pub fn run_sequential(
    request: &SweepRequest,
    cancellation: &CancellationToken,
) -> Result<SweepResult, SweepError> {
    run_sequential_impl(request, cancellation, None, None)
}

pub fn run_sequential_with_sink(
    request: &SweepRequest,
    cancellation: &CancellationToken,
    sink: &dyn SweepEventSink,
) -> Result<SweepResult, SweepError> {
    run_sequential_impl(request, cancellation, Some(sink), None)
}

pub fn run_sequential_with_input_hash(
    request: &SweepRequest,
    cancellation: &CancellationToken,
    expected_input_hash: Option<&str>,
) -> Result<SweepResult, SweepError> {
    run_sequential_impl(request, cancellation, None, expected_input_hash)
}

fn run_sequential_impl(
    request: &SweepRequest,
    cancellation: &CancellationToken,
    sink: Option<&dyn SweepEventSink>,
    expected_input_hash: Option<&str>,
) -> Result<SweepResult, SweepError> {
    let grid = SweepGrid::new_with_input_hash(request, expected_input_hash)?;
    let mut result = empty_result(request, &grid);
    let mut scratch = Box::new(SweepStepScratch::new());
    for index in 0..grid.len() {
        if cancellation.is_cancelled() {
            break;
        }
        let (cell, steps) = execute_cell_with_scratch_counted(request, &grid, index, &mut scratch);
        commit_cell(&mut result, &cell);
        result.total_steps = result.total_steps.saturating_add(steps);
        if let Some(sink) = sink {
            publish_cell(sink, request, &grid, &cell, result.completed_count);
        }
    }
    if cancellation.is_cancelled() {
        result.status = SweepRunStatus::Cancelled;
    }
    Ok(result)
}

pub fn run(
    request: &SweepRequest,
    cancellation: &CancellationToken,
) -> Result<SweepResult, SweepError> {
    #[cfg(all(feature = "rayon", not(target_arch = "wasm32")))]
    {
        run_native(request, cancellation)
    }
    #[cfg(not(all(feature = "rayon", not(target_arch = "wasm32"))))]
    {
        run_sequential(request, cancellation)
    }
}

#[cfg(all(feature = "rayon", not(target_arch = "wasm32")))]
pub fn run_native(
    request: &SweepRequest,
    cancellation: &CancellationToken,
) -> Result<SweepResult, SweepError> {
    Ok(run_native_impl(request, cancellation, None, None)?.0)
}

#[cfg(all(feature = "rayon", not(target_arch = "wasm32")))]
pub fn run_native_with_step_count(
    request: &SweepRequest,
    cancellation: &CancellationToken,
) -> Result<(SweepResult, u64), SweepError> {
    run_native_impl(request, cancellation, None, None)
}

#[cfg(all(feature = "rayon", not(target_arch = "wasm32")))]
pub fn run_native_with_sink(
    request: &SweepRequest,
    cancellation: &CancellationToken,
    sink: &dyn SweepEventSink,
) -> Result<SweepResult, SweepError> {
    Ok(run_native_impl(request, cancellation, Some(sink), None)?.0)
}

#[cfg(all(feature = "rayon", not(target_arch = "wasm32")))]
fn run_native_impl(
    request: &SweepRequest,
    cancellation: &CancellationToken,
    sink: Option<&dyn SweepEventSink>,
    expected_input_hash: Option<&str>,
) -> Result<(SweepResult, u64), SweepError> {
    use core::sync::atomic::AtomicUsize;
    use rayon::prelude::*;

    let grid = SweepGrid::new_with_input_hash(request, expected_input_hash)?;
    let completed = AtomicUsize::new(0);
    let mut cells: Vec<(SweepCell, u64)> = (0..grid.len())
        .map(|index| (pending_cell(request, &grid, index), 0_u64))
        .collect();
    cells
        .par_iter_mut()
        .enumerate()
        .with_max_len(4)
        .for_each_init(
            || Box::new(SweepStepScratch::new()),
            |scratch, (index, slot)| {
                if cancellation.is_cancelled() {
                    return;
                }
                let (cell, steps) = execute_cell_with_scratch_counted(request, &grid, index, scratch);
                if let Some(sink) = sink {
                    let count = completed.fetch_add(1, Ordering::AcqRel) + 1;
                    publish_cell(sink, request, &grid, &cell, count);
                }
                *slot = (cell, steps);
            },
        );
    let mut result = empty_result(request, &grid);
    let mut total_steps = 0_u64;
    for (cell, steps) in &cells {
        commit_cell(&mut result, cell);
        total_steps = total_steps.saturating_add(*steps);
    }
    result.total_steps = total_steps;
    if cancellation.is_cancelled() || result.completed_count != grid.len() {
        result.status = SweepRunStatus::Cancelled;
    }
    Ok((result, total_steps))
}

#[cfg(feature = "wire")]
fn check_sweep_allowed_keys(
    obj: &[(String, JVal)],
    allowed: &[&str],
    scope: &str,
) -> Result<(), SweepError> {
    for (k, _) in obj {
        if matches!(k.as_str(), "__proto__" | "constructor" | "prototype") {
            return Err(invalid_join(scope, ": forbidden prototype key"));
        }
        if !allowed.contains(&k.as_str()) {
            return Err(invalid_join(scope, ": unknown field"));
        }
    }
    Ok(())
}

#[cfg(feature = "wire")]
fn parse_sweep_axis_lite(val: &JVal) -> Result<SweepAxis, SweepError> {
    let obj = val
        .as_object()
        .ok_or_else(|| invalid("sweep axis must be an object"))?;
    check_sweep_allowed_keys(obj, &["path", "start", "end", "count"], "sweepAxis")?;
    let path_str = obj_get(obj, "path")
        .and_then(JVal::as_str)
        .ok_or_else(|| invalid("sweep axis path must be a string"))?;
    let path = NumericSetupPath::from_str(path_str)
        .ok_or_else(|| invalid_join("unknown sweep axis path: ", path_str))?;
    let start = obj_get(obj, "start")
        .and_then(JVal::as_f64)
        .filter(|v| v.is_finite())
        .ok_or_else(|| invalid("sweep axis start must be a finite number"))?;
    let end = obj_get(obj, "end")
        .and_then(JVal::as_f64)
        .filter(|v| v.is_finite())
        .ok_or_else(|| invalid("sweep axis end must be a finite number"))?;
    let count_f = obj_get(obj, "count")
        .and_then(JVal::as_f64)
        .filter(|v| v.is_finite() && *v >= 0.0 && (*v - (*v as usize) as f64).abs() < 1e-9)
        .ok_or_else(|| invalid("sweep axis count must be a safe non-negative integer"))?;
    Ok(SweepAxis {
        path,
        start,
        end,
        count: count_f as usize,
    })
}

#[cfg(feature = "wire")]
pub fn parse_sweep_request_lite(val: &JVal) -> Result<SweepRequest, SweepError> {
    let obj = val
        .as_object()
        .ok_or_else(|| invalid("sweep request must be a JSON object"))?;
    check_sweep_allowed_keys(
        obj,
        &["runId", "base", "axes", "metrics", "stepHz", "seed"],
        "sweepRequest",
    )?;
    let run_id = obj_get(obj, "runId")
        .and_then(JVal::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid("runId must be a non-empty string"))?
        .into();
    let base_val = obj_get(obj, "base").ok_or_else(|| invalid("base PhysicsInputV1 is required"))?;
    let base = wire::parse_physics_input_lite(base_val, "base")
        .map_err(|e| invalid_join("invalid sweep base: ", &e.message))?;
    let axes_arr = obj_get(obj, "axes")
        .and_then(JVal::as_array)
        .ok_or_else(|| invalid("axes must be a 2-element array"))?;
    if axes_arr.len() != 2 {
        return Err(invalid("axes must contain exactly 2 axes"));
    }
    let axes = [
        parse_sweep_axis_lite(&axes_arr[0])?,
        parse_sweep_axis_lite(&axes_arr[1])?,
    ];
    let metrics_arr = obj_get(obj, "metrics")
        .and_then(JVal::as_array)
        .ok_or_else(|| invalid("metrics must be an array"))?;
    let mut metrics = Vec::with_capacity(metrics_arr.len());
    for m_val in metrics_arr {
        let s = m_val
            .as_str()
            .ok_or_else(|| invalid("metric id must be a string"))?;
        let metric = SweepMetric::from_str(s)
            .ok_or_else(|| invalid_join("unknown sweep metric: ", s))?;
        metrics.push(metric);
    }
    let step_hz = match obj_get(obj, "stepHz") {
        None | Some(JVal::Null) => 500,
        Some(v) => match v.as_f64() {
            Some(hz) if hz == 500.0 || hz == 1000.0 || hz == 2000.0 => hz as u32,
            _ => return Err(invalid("stepHz must be 500, 1000, or 2000")),
        },
    };
    let seed = match obj_get(obj, "seed") {
        None | Some(JVal::Null) => 0,
        Some(v) => match v.as_f64() {
            Some(n)
                if n.is_finite()
                    && n >= 0.0
                    && n <= MAX_SAFE_INTEGER as f64
                    && n.fract() == 0.0 =>
            {
                n as u64
            }
            _ => return Err(invalid("seed must be an integer in [0, 2^53-1]")),
        },
    };
    Ok(SweepRequest {
        run_id,
        base,
        axes,
        metrics,
        step_hz,
        seed,
    })
}

#[cfg(feature = "wire")]
pub fn parse_sweep_request_json(raw_json: &str) -> Result<SweepRequest, SweepError> {
    let trimmed = raw_json.trim();
    if trimmed.is_empty() {
        return Err(invalid("empty SweepRequest JSON"));
    }
    let jval = crate::json_lite::parse(trimmed).map_err(|err| {
        let mut msg = String::from("invalid SweepRequest JSON: ");
        msg.push_str(&err.message);
        ProtocolError::sweep_invalid(msg)
    })?;
    parse_sweep_request_lite(&jval)
}

#[must_use]
pub fn build_empty_sweep_result(
    run_id: String,
    request: &SweepRequest,
    grid: SweepGrid,
    status: SweepRunStatus,
    error: Option<ProtocolError>,
) -> SweepResult {
    let total_cells = grid.len();
    let cell_status_code: u16 = match status {
        SweepRunStatus::Cancelled => CellStatus::Cancelled as u16,
        _ => CellStatus::Invalid as u16,
    };
    SweepResult {
        run_id,
        status,
        axes: grid.axes,
        metrics: request
            .metrics
            .iter()
            .map(|&metric| SweepMetricSeries {
                metric,
                values: vec![Scalar::NAN; total_cells],
            })
            .collect(),
        cell_status: vec![cell_status_code; total_cells],
        cell_outcome: vec![SWEEP_CELL_OUTCOME_PENDING; total_cells],
        cell_trim: vec![SweepTrimCell::pending(); total_cells],
        input_hash: grid.input_hash,
        sweep_request_hash: grid.sweep_request_hash,
        step_hz: request.step_hz,
        seed: request.seed,
        completed_count: 0,
        total_steps: 0,
        error,
        base_input: normalized_base_input(&request.base),
    }
}

#[cfg(feature = "std")]
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct FinalResultAxisMeta {
    path: NumericSetupPath,
    start: Scalar,
    end: Scalar,
    count: usize,
}

#[cfg(feature = "std")]
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct FinalResultMeta<'a> {
    run_id: &'a str,
    axes: [FinalResultAxisMeta; 2],
    metrics: Vec<SweepMetric>,
    input_hash: &'a str,
    sweep_request_hash: &'a str,
    seed: u64,
    error: &'a Option<ProtocolError>,
}

#[cfg(feature = "std")]
fn pad_sweep_frame_to_8(buf: &mut Vec<u8>) {
    let rem = buf.len() & 7;
    if rem != 0 {
        buf.resize(buf.len() + (8 - rem), 0);
    }
}

#[cfg(feature = "std")]
pub fn encode_cell_batch_frame(
    cells: &[SweepCellEvent],
    completed_count: usize,
    total_count: usize,
    metric_count: usize,
) -> Result<Vec<u8>, SweepError> {
    let cell_count = u16::try_from(cells.len())
        .map_err(|_| ProtocolError::internal("sweep cell batch count exceeds u16::MAX"))?;
    let completed_u32 = u32::try_from(completed_count)
        .map_err(|_| ProtocolError::internal("sweep completed_count exceeds u32::MAX"))?;
    let total_u32 = u32::try_from(total_count)
        .map_err(|_| ProtocolError::internal("sweep total_count exceeds u32::MAX"))?;
    let metric_u32 = u32::try_from(metric_count)
        .map_err(|_| ProtocolError::internal("sweep metric_count exceeds u32::MAX"))?;
    let record_bytes = metric_count
        .checked_mul(8)
        .and_then(|n| n.checked_add(8))
        .ok_or_else(|| ProtocolError::internal("sweep cell batch record size overflow"))?;
    let cap = cells
        .len()
        .checked_mul(record_bytes)
        .and_then(|n| n.checked_add(16))
        .ok_or_else(|| ProtocolError::internal("sweep cell batch frame size overflow"))?;

    let mut out = Vec::with_capacity(cap);
    out.push(SWEEP_FRAME_CELL_BATCH);
    out.push(0);
    out.extend_from_slice(&cell_count.to_le_bytes());
    out.extend_from_slice(&completed_u32.to_le_bytes());
    out.extend_from_slice(&total_u32.to_le_bytes());
    out.extend_from_slice(&metric_u32.to_le_bytes());

    for cell in cells {
        let cell_idx = u32::try_from(cell.cell_index)
            .map_err(|_| ProtocolError::internal("sweep cell_index exceeds u32::MAX"))?;
        if SweepCellOutcome::from_code(cell.outcome).is_none() {
            return Err(ProtocolError::internal(
                "sweep cell batch outcome code out of range",
            ));
        }
        out.extend_from_slice(&cell_idx.to_le_bytes());
        out.extend_from_slice(&cell.status.to_le_bytes());
        out.push(cell.outcome);
        out.push(0);
        for i in 0..metric_count {
            let v = cell.metrics.get(i).copied().unwrap_or(f64::NAN);
            out.extend_from_slice(&v.to_bits().to_le_bytes());
        }
    }
    Ok(out)
}

#[cfg(feature = "std")]
pub fn encode_final_result_frame(result: &SweepResult) -> Result<Vec<u8>, SweepError> {
    let nx = result.axes[0].count;
    let ny = result.axes[1].count;
    let total = nx
        .checked_mul(ny)
        .ok_or_else(|| ProtocolError::internal("sweep grid dimensions overflow"))?;
    if result.cell_status.len() != total
        || result.cell_outcome.len() != total
        || result.cell_trim.len() != total
    {
        return Err(ProtocolError::internal(
            "sweep result cell arrays do not match grid dimensions",
        ));
    }
    let metric_count = result.metrics.len();
    let nx_u32 =
        u32::try_from(nx).map_err(|_| ProtocolError::internal("sweep nx exceeds u32::MAX"))?;
    let ny_u32 =
        u32::try_from(ny).map_err(|_| ProtocolError::internal("sweep ny exceeds u32::MAX"))?;
    let metric_u32 = u32::try_from(metric_count)
        .map_err(|_| ProtocolError::internal("sweep metric_count exceeds u32::MAX"))?;
    let completed_u32 = u32::try_from(result.completed_count)
        .map_err(|_| ProtocolError::internal("sweep completed_count exceeds u32::MAX"))?;

    let meta = FinalResultMeta {
        run_id: &result.run_id,
        axes: [
            FinalResultAxisMeta {
                path: result.axes[0].path,
                start: result.axes[0].start,
                end: result.axes[0].end,
                count: nx,
            },
            FinalResultAxisMeta {
                path: result.axes[1].path,
                start: result.axes[1].start,
                end: result.axes[1].end,
                count: ny,
            },
        ],
        metrics: result.metrics.iter().map(|m| m.metric).collect(),
        input_hash: &result.input_hash,
        sweep_request_hash: &result.sweep_request_hash,
        seed: result.seed,
        error: &result.error,
    };
    let meta_json = serde_json::to_vec(&meta)
        .map_err(|err| ProtocolError::internal(format!("serialize sweep meta failed: {err}")))?;
    let meta_len_u32 = u32::try_from(meta_json.len())
        .map_err(|_| ProtocolError::internal("sweep meta_json length exceeds u32::MAX"))?;

    let status_byte: u8 = match result.status {
        SweepRunStatus::Completed => 0,
        SweepRunStatus::Cancelled => 1,
        SweepRunStatus::Failed => 2,
    };

    let estimated = 32
        + meta_json.len()
        + 8
        + (nx + ny) * 8
        + total * 3
        + 8
        + total * 16
        + total
        + 8
        + metric_count * total * 8;
    let mut out = Vec::with_capacity(estimated);

    out.push(SWEEP_FRAME_FINAL_RESULT);
    out.push(status_byte);
    out.extend_from_slice(&SWEEP_FINAL_FRAME_VERSION.to_le_bytes());
    out.extend_from_slice(&nx_u32.to_le_bytes());
    out.extend_from_slice(&ny_u32.to_le_bytes());
    out.extend_from_slice(&metric_u32.to_le_bytes());
    out.extend_from_slice(&completed_u32.to_le_bytes());
    out.extend_from_slice(&result.step_hz.to_le_bytes());
    out.extend_from_slice(&meta_len_u32.to_le_bytes());
    out.extend_from_slice(&0_u32.to_le_bytes());

    out.extend_from_slice(&meta_json);
    pad_sweep_frame_to_8(&mut out);

    for &v in &result.axes[0].values {
        out.extend_from_slice(&v.to_bits().to_le_bytes());
    }
    for &v in &result.axes[1].values {
        out.extend_from_slice(&v.to_bits().to_le_bytes());
    }
    for &st in &result.cell_status {
        out.extend_from_slice(&st.to_le_bytes());
    }
    out.extend_from_slice(&result.cell_outcome);
    pad_sweep_frame_to_8(&mut out);

    for trim in &result.cell_trim {
        out.extend_from_slice(&trim.achieved_lat_g.to_bits().to_le_bytes());
    }
    for trim in &result.cell_trim {
        out.extend_from_slice(&trim.max_lat_g.to_bits().to_le_bytes());
    }
    for trim in &result.cell_trim {
        let code: u8 = match trim.limit_axle {
            None => 0,
            Some(LimitAxle::Front) => 1,
            Some(LimitAxle::Rear) => 2,
        };
        out.push(code);
    }
    pad_sweep_frame_to_8(&mut out);

    for series in &result.metrics {
        for &v in &series.values {
            out.extend_from_slice(&v.to_bits().to_le_bytes());
        }
    }

    Ok(out)
}

#[cfg(feature = "std")]
pub struct BatchingBinarySink<F: Fn(Vec<u8>) + Send + Sync> {
    emit: F,
    total_count: usize,
    metric_count: usize,
    pending: Mutex<BatchBuffer>,
}

#[cfg(feature = "std")]
struct BatchBuffer {
    cells: Vec<SweepCellEvent>,
    received_cells: usize,
    max_progress_count: usize,
    last_sent_completed: usize,
    outbound: VecDeque<Vec<u8>>,
    draining: bool,
    encode_error: Option<SweepError>,
}

#[cfg(feature = "std")]
struct DrainGuard<'a> {
    pending: &'a Mutex<BatchBuffer>,
    finished: bool,
}

#[cfg(feature = "std")]
impl Drop for DrainGuard<'_> {
    fn drop(&mut self) {
        if !self.finished {
            let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            guard.draining = false;
        }
    }
}

#[cfg(feature = "std")]
impl<F: Fn(Vec<u8>) + Send + Sync> BatchingBinarySink<F> {
    #[must_use]
    pub fn new(emit: F, total_count: usize, metric_count: usize) -> Self {
        Self {
            emit,
            total_count,
            metric_count,
            pending: Mutex::new(BatchBuffer {
                cells: Vec::with_capacity(SWEEP_CELL_BATCH_FLUSH_SIZE),
                received_cells: 0,
                max_progress_count: 0,
                last_sent_completed: 0,
                outbound: VecDeque::new(),
                draining: false,
                encode_error: None,
            }),
        }
    }

    fn enqueue_locked(&self, guard: &mut BatchBuffer) -> bool {
        if guard.cells.is_empty() || guard.encode_error.is_some() {
            return false;
        }
        let cells = core::mem::take(&mut guard.cells);
        let completed = guard
            .received_cells
            .max(guard.max_progress_count)
            .max(guard.last_sent_completed)
            .min(self.total_count);
        guard.last_sent_completed = completed;
        for chunk in cells.chunks(usize::from(u16::MAX)) {
            match encode_cell_batch_frame(chunk, completed, self.total_count, self.metric_count) {
                Ok(frame) => guard.outbound.push_back(frame),
                Err(err) => {
                    guard.encode_error = Some(err);
                    return false;
                }
            }
        }
        if !guard.draining {
            guard.draining = true;
            true
        } else {
            false
        }
    }

    fn drain_outbound(&self) {
        let mut drain_guard = DrainGuard {
            pending: &self.pending,
            finished: false,
        };
        loop {
            let next_frame = {
                let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(frame) = guard.outbound.pop_front() {
                    Some(frame)
                } else {
                    guard.draining = false;
                    drain_guard.finished = true;
                    None
                }
            };
            match next_frame {
                Some(frame) => (self.emit)(frame),
                None => break,
            }
        }
    }

    pub fn flush(&self) -> Result<(), SweepError> {
        let should_drain = {
            let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            let enqueued_drain = self.enqueue_locked(&mut guard);
            if let Some(err) = guard.encode_error.clone() {
                return Err(err);
            }
            if enqueued_drain {
                true
            } else if !guard.draining && !guard.outbound.is_empty() {
                guard.draining = true;
                true
            } else {
                false
            }
        };
        if should_drain {
            self.drain_outbound();
        }
        let guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(err) = guard.encode_error.clone() {
            return Err(err);
        }
        Ok(())
    }
}

#[cfg(feature = "std")]
impl<F: Fn(Vec<u8>) + Send + Sync> SweepEventSink for BatchingBinarySink<F> {
    fn on_progress(&self, event: SweepProgressEvent) {
        let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        if event.completed_count > guard.max_progress_count {
            guard.max_progress_count = event.completed_count;
        }
    }

    fn on_cell(&self, event: SweepCellEvent) {
        let should_drain = {
            let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            guard.received_cells += 1;
            guard.cells.push(event);
            if guard.cells.len() >= SWEEP_CELL_BATCH_FLUSH_SIZE {
                self.enqueue_locked(&mut guard)
            } else {
                false
            }
        };
        if should_drain {
            self.drain_outbound();
        }
    }
}

#[cfg(feature = "wire")]
pub fn write_sweep_result_json(w: &mut JsonWriter, result: &SweepResult) {
    w.begin_obj();
    w.field_str("runId", &result.run_id);
    w.field_str("status", result.status.as_str());
    w.key("axes");
    w.begin_arr();
    for axis in &result.axes {
        w.begin_obj();
        w.field_str("path", axis.path.as_str());
        w.fields_f64("start,end", &[axis.start, axis.end]);
        w.field_usize("count", axis.count);
        w.key("values");
        w.begin_arr();
        for &v in &axis.values {
            w.f64(v);
        }
        w.end_arr();
        w.end_obj();
    }
    w.end_arr();
    w.key("metrics");
    w.begin_arr();
    for series in &result.metrics {
        w.begin_obj();
        w.field_str("metric", series.metric.as_str());
        w.key("values");
        w.begin_arr();
        for &v in &series.values {
            if v.is_finite() {
                w.f64(v);
            } else {
                w.null();
            }
        }
        w.end_arr();
        w.end_obj();
    }
    w.end_arr();
    w.key("cellStatus");
    w.begin_arr();
    for &s in &result.cell_status {
        w.u64(u64::from(s));
    }
    w.end_arr();
    w.key("cellOutcome");
    w.begin_arr();
    for &o in &result.cell_outcome {
        w.u64(u64::from(o));
    }
    w.end_arr();
    w.key("cellTrim");
    w.begin_arr();
    for t in &result.cell_trim {
        w.begin_obj();
        w.key("achievedLatG");
        if t.achieved_lat_g.is_finite() {
            w.f64(t.achieved_lat_g);
        } else {
            w.null();
        }
        w.key("maxLatG");
        if t.max_lat_g.is_finite() {
            w.f64(t.max_lat_g);
        } else {
            w.null();
        }
        w.key("limitAxle");
        match t.limit_axle {
            Some(a) => w.str(a.as_str()),
            None => w.null(),
        }
        w.end_obj();
    }
    w.end_arr();
    w.field_str("inputHash", &result.input_hash);
    w.field_str("sweepRequestHash", &result.sweep_request_hash);
    w.field_u32("stepHz", result.step_hz);
    w.field_u64("seed", result.seed);
    w.field_usize("completedCount", result.completed_count);
    w.key("error");
    match &result.error {
        Some(err) => {
            w.begin_obj();
            w.field_str("code", &err.code);
            w.field_opt_str("sessionId", err.session_id.as_deref());
            w.field_opt_str("requestId", err.request_id.as_deref());
            w.field_bool("fatal", err.fatal);
            w.field_str("message", &err.message);
            w.key("details");
            w.null();
            w.end_obj();
        }
        None => w.null(),
    }
    w.end_obj();
}

#[cfg(feature = "std")]
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SweepParquetManifestV1 {
    pub schema_version: u32,
    pub app_version: String,
    pub protocol_version: u32,
    pub run_id: String,
    pub x_axis: SweepAxis,
    pub y_axis: SweepAxis,
    pub base_input: PhysicsInputV1,
    pub driver: DriverSpecV1,
    pub step_hz: u32,
    pub seed: u64,
    pub metrics: Vec<SweepMetric>,
    pub input_hash: String,
    pub sweep_request_hash: String,
}

#[cfg(feature = "std")]
impl SweepParquetManifestV1 {
    #[must_use]
    pub fn to_sweep_request(&self) -> SweepRequest {
        let mut base = self.base_input.clone();
        base.driver = self.driver;
        SweepRequest {
            run_id: self.run_id.clone(),
            base,
            axes: [self.x_axis, self.y_axis],
            metrics: self.metrics.clone(),
            step_hz: self.step_hz,
            seed: self.seed,
        }
    }
}

#[cfg(feature = "std")]
#[must_use]
pub fn build_parquet_manifest(result: &SweepResult) -> SweepParquetManifestV1 {
    let base_input = normalized_base_input(&result.base_input);
    let driver = base_input.driver;
    SweepParquetManifestV1 {
        schema_version: 1,
        app_version: String::from(env!("CARGO_PKG_VERSION")),
        protocol_version: PROTOCOL_VERSION,
        run_id: result.run_id.clone(),
        x_axis: SweepAxis {
            path: result.axes[0].path,
            start: result.axes[0].start,
            end: result.axes[0].end,
            count: result.axes[0].count,
        },
        y_axis: SweepAxis {
            path: result.axes[1].path,
            start: result.axes[1].start,
            end: result.axes[1].end,
            count: result.axes[1].count,
        },
        base_input,
        driver,
        step_hz: result.step_hz,
        seed: result.seed,
        metrics: result.metrics.iter().map(|s| s.metric).collect(),
        input_hash: result.input_hash.clone(),
        sweep_request_hash: result.sweep_request_hash.clone(),
    }
}

#[cfg(feature = "parquet")]
pub fn parquet_batch(result: &SweepResult) -> Result<arrow_array::RecordBatch, SweepError> {
    use arrow_array::{ArrayRef, Float64Array, StringArray, UInt16Array, UInt32Array, UInt8Array};
    use arrow_schema::{DataType, Field, Schema};

    let x_count = result.axes[0].count;
    let y_count = result.axes[1].count;
    let rows = x_count
        .checked_mul(y_count)
        .filter(|&count| u32::try_from(count).is_ok())
        .ok_or_else(|| ProtocolError::io("sweep grid dimensions overflow"))?;
    if result.axes[0].values.len() != x_count
        || result.axes[1].values.len() != y_count
        || result.cell_status.len() != rows
        || result.cell_outcome.len() != rows
        || result.cell_trim.len() != rows
        || result
            .metrics
            .iter()
            .any(|series| series.values.len() != rows)
    {
        return Err(ProtocolError::io(
            "sweep result lengths do not match its grid",
        ));
    }
    let mut fields = vec![
        Field::new("run_id", DataType::Utf8, false),
        Field::new("cell_index", DataType::UInt32, false),
        Field::new("ix", DataType::UInt32, false),
        Field::new("iy", DataType::UInt32, false),
        Field::new("x_value", DataType::Float64, false),
        Field::new("y_value", DataType::Float64, false),
        Field::new("status", DataType::UInt16, false),
        Field::new("achieved_lat_g", DataType::Float64, false),
        Field::new("max_lat_g", DataType::Float64, false),
        Field::new("limit_axle", DataType::Utf8, true),
        Field::new("outcome", DataType::Utf8, true),
        Field::new("outcome_code", DataType::UInt8, false),
    ];
    let indices: Vec<u32> = (0..rows).map(|index| index as u32).collect();
    let ix: Vec<u32> = (0..rows)
        .map(|index| (index / result.axes[1].count) as u32)
        .collect();
    let iy: Vec<u32> = (0..rows)
        .map(|index| (index % result.axes[1].count) as u32)
        .collect();
    let x_values: Vec<Scalar> = ix
        .iter()
        .map(|index| result.axes[0].values[*index as usize])
        .collect();
    let y_values: Vec<Scalar> = iy
        .iter()
        .map(|index| result.axes[1].values[*index as usize])
        .collect();
    let achieved: Vec<Scalar> = result
        .cell_trim
        .iter()
        .map(|cell| cell.achieved_lat_g)
        .collect();
    let maximum: Vec<Scalar> = result.cell_trim.iter().map(|cell| cell.max_lat_g).collect();
    let limits: Vec<Option<&str>> = result
        .cell_trim
        .iter()
        .map(|cell| cell.limit_axle.map(LimitAxle::as_str))
        .collect();
    let outcomes: Vec<Option<&str>> = result
        .cell_outcome
        .iter()
        .map(|&code| SweepCellOutcome::from_code(code).map(SweepCellOutcome::as_str))
        .collect();
    let mut columns: Vec<ArrayRef> = vec![
        Arc::new(StringArray::from(vec![result.run_id.as_str(); rows])),
        Arc::new(UInt32Array::from(indices)),
        Arc::new(UInt32Array::from(ix)),
        Arc::new(UInt32Array::from(iy)),
        Arc::new(Float64Array::from(x_values)),
        Arc::new(Float64Array::from(y_values)),
        Arc::new(UInt16Array::from(result.cell_status.clone())),
        Arc::new(Float64Array::from(achieved)),
        Arc::new(Float64Array::from(maximum)),
        Arc::new(StringArray::from(limits)),
        Arc::new(StringArray::from(outcomes)),
        Arc::new(UInt8Array::from(result.cell_outcome.clone())),
    ];
    for series in &result.metrics {
        fields.push(Field::new(series.metric.as_str(), DataType::Float64, true));
        let values: Vec<Option<Scalar>> = series
            .values
            .iter()
            .enumerate()
            .map(|(row_idx, &v)| {
                if series.metric == SweepMetric::SettlingTimeS {
                    let ok = SweepCellOutcome::from_code(result.cell_outcome[row_idx])
                        .is_some_and(SweepCellOutcome::has_finite_settling_time);
                    if ok && v.is_finite() {
                        Some(v)
                    } else {
                        None
                    }
                } else if v.is_finite() {
                    Some(v)
                } else {
                    None
                }
            })
            .collect();
        columns.push(Arc::new(Float64Array::from(values)));
    }
    arrow_array::RecordBatch::try_new(Arc::new(Schema::new(fields)), columns)
        .map_err(|error| ProtocolError::io(format!("cannot build Parquet record batch: {error}")))
}

#[cfg(feature = "parquet")]
pub fn write_parquet<W>(writer: W, result: &SweepResult) -> Result<(), SweepError>
where
    W: std::io::Write + std::io::Seek + Send,
{
    let batch = parquet_batch(result)?;
    let manifest = build_parquet_manifest(result);
    let manifest_json = serde_json::to_string(&manifest).map_err(|error| {
        ProtocolError::io(format!("cannot serialize sweep Parquet manifest: {error}"))
    })?;
    let mut writer = parquet::arrow::ArrowWriter::try_new(writer, batch.schema(), None)
        .map_err(|error| ProtocolError::io(format!("cannot create Parquet writer: {error}")))?;
    writer.append_key_value_metadata(parquet::file::metadata::KeyValue::new(
        String::from(SWEEP_PARQUET_MANIFEST_KEY),
        manifest_json,
    ));
    writer
        .write(&batch)
        .map_err(|error| ProtocolError::io(format!("cannot write Parquet batch: {error}")))?;
    writer
        .close()
        .map_err(|error| ProtocolError::io(format!("cannot finish Parquet file: {error}")))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sweep_accepts_zero_damper_and_checks_non_geometry_hypergraph() {
        let mut base = PhysicsInputV1::f1_2026_default();
        base.excitation = None;
        let damp_req = SweepRequest {
            run_id: "zero-damper-test".into(),
            base: base.clone(),
            axes: [
                SweepAxis {
                    path: NumericSetupPath::DamperRateF,
                    start: 0.0,
                    end: 2000.0,
                    count: 2,
                },
                SweepAxis {
                    path: NumericSetupPath::DamperRateR,
                    start: 0.0,
                    end: 2000.0,
                    count: 2,
                },
            ],
            metrics: vec![SweepMetric::ALL[0]],
            step_hz: 500,
            seed: 1,
        };
        let token = CancellationToken::new();
        let damp_res = run_sequential(&damp_req, &token).expect("zero damper sweep");
        assert_eq!(damp_res.status, SweepRunStatus::Completed);
        assert_eq!(
            damp_res.cell_status[0],
            CellStatus::Ok as u16,
            "damper_rate == 0 must be allowed"
        );

        let hyper_req = SweepRequest {
            run_id: "non-geom-hypergraph-test".into(),
            base,
            axes: [
                SweepAxis {
                    path: NumericSetupPath::CgLateral,
                    start: 0.0,
                    end: 0.60,
                    count: 2,
                },
                SweepAxis {
                    path: NumericSetupPath::BumpStopGapF,
                    start: 0.0,
                    end: 50.0,
                    count: 2,
                },
            ],
            metrics: vec![SweepMetric::ALL[0]],
            step_hz: 500,
            seed: 1,
        };
        let hyper_res = run_sequential(&hyper_req, &token).expect("non-geom hypergraph sweep");
        assert_eq!(hyper_res.cell_status[0], CellStatus::Trim as u16);
        assert_eq!(hyper_res.cell_status[1], CellStatus::Ok as u16);
        assert_eq!(hyper_res.cell_status[2], CellStatus::Trim as u16);
        assert_eq!(hyper_res.cell_status[3], CellStatus::Trim as u16);
    }

    #[test]
    fn non_geometry_sweep_rejects_friction_spragging_matching_feasibility() {
        let mut extreme = PhysicsInputV1::f1_2026_default();
        extreme.boundary.surface_grip = 2.0;
        extreme.setup.tire_compound = crate::config::TireCompound::C5;
        let pose = crate::suspension::derive_axle_assembly_pose(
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
        let dist = |a: fs01_math::Vec3, b: [Scalar; 3]| {
            scalar::js_hypot3(a.x - b[0], a.y - b[1], a.z - b[2])
        };
        f.lower_front_len = dist(pose.lower_ball_joint_chassis, f.lower_front_inner);
        f.lower_rear_len = dist(pose.lower_ball_joint_chassis, f.lower_rear_inner);
        f.upper_front_len = dist(pose.upper_ball_joint_chassis, f.upper_front_inner);
        f.upper_rear_len = dist(pose.upper_ball_joint_chassis, f.upper_rear_inner);
        f.tie_rod_len = dist(pose.tie_rod_ball_joint_chassis, f.tie_rod_inner);

        let (base_ok, _) = evaluate_feasibility_only(&extreme);
        assert!(!base_ok);

        let req = SweepRequest {
            run_id: "sprag-parity-test".into(),
            base: extreme,
            axes: [
                SweepAxis {
                    path: NumericSetupPath::FuelMass,
                    start: 0.0,
                    end: 100.0,
                    count: 2,
                },
                SweepAxis {
                    path: NumericSetupPath::FrontWeightPct,
                    start: 44.0,
                    end: 47.0,
                    count: 2,
                },
            ],
            metrics: vec![SweepMetric::ALL[0]],
            step_hz: 500,
            seed: 1,
        };
        let grid = SweepGrid::new(&req).expect("grid builds");
        assert!(!grid.rebuilds_geometry);
        let res = run_sequential(&req, &CancellationToken::new()).expect("sweep completes");
        assert!(
            res.cell_status
                .iter()
                .all(|&st| st == CellStatus::Trim as u16),
            "non-geometry sweep must reject spragging cells: {:?}",
            res.cell_status
        );
    }

    #[cfg(feature = "std")]
    #[test]
    fn encode_cell_batch_frame_rejects_u16_overflow_and_parse_json_rejects_duplicate_keys() {
        let oversized = vec![
            SweepCellEvent {
                run_id: String::from("overflow"),
                cell_index: 0,
                metrics: vec![],
                status: 0,
                outcome: SweepCellOutcome::Settled.code(),
            };
            usize::from(u16::MAX) + 1
        ];
        let err = encode_cell_batch_frame(&oversized, 1, oversized.len(), 0)
            .expect_err("batch exceeding u16::MAX must error instead of truncating");
        assert_eq!(err.code, "E_INTERNAL");

        let dup_json = r#"{"runId":"first","runId":"second","base":{},"axes":[{"path":"setup.torsionRateF","start":1000,"end":1800,"count":2},{"path":"setup.torsionRateR","start":1200,"end":2000,"count":2}],"metrics":["cplvN"],"stepHz":500,"seed":0}"#;
        let dup_err = parse_sweep_request_json(dup_json)
            .expect_err("duplicate key in SweepRequest JSON must fail");
        assert_eq!(dup_err.code, "E_SWEEP_INVALID");
        assert!(dup_err.message.contains("duplicate key"));
    }

    #[test]
    fn geometric_and_non_geometric_sweeps_agree_on_plant_infeasible_vs_trim_unreachable() {
        let mut valid_plant_bad_boundary = PhysicsInputV1::f1_2026_default();
        valid_plant_bad_boundary.boundary.speed_kph = 180.0;
        valid_plant_bad_boundary.boundary.surface_grip = 0.01;
        assert!(evaluate_plant_feasibility_only(&valid_plant_bad_boundary).0);

        let token = CancellationToken::new();
        let non_geom_req = SweepRequest {
            run_id: "parity-non-geom-boundary".into(),
            base: valid_plant_bad_boundary.clone(),
            axes: [
                SweepAxis {
                    path: NumericSetupPath::TorsionRateF,
                    start: valid_plant_bad_boundary.setup.torsion_rate_f,
                    end: valid_plant_bad_boundary.setup.torsion_rate_f + 100.0,
                    count: 2,
                },
                SweepAxis {
                    path: NumericSetupPath::TorsionRateR,
                    start: valid_plant_bad_boundary.setup.torsion_rate_r,
                    end: valid_plant_bad_boundary.setup.torsion_rate_r + 100.0,
                    count: 2,
                },
            ],
            metrics: vec![SweepMetric::ALL[0]],
            step_hz: 500,
            seed: 1,
        };
        let geom_req = SweepRequest {
            run_id: "parity-geom-boundary".into(),
            base: valid_plant_bad_boundary.clone(),
            axes: [
                SweepAxis {
                    path: NumericSetupPath::RodLengthDeltaMmF,
                    start: 0.0,
                    end: 2.0,
                    count: 2,
                },
                SweepAxis {
                    path: NumericSetupPath::TorsionRateR,
                    start: valid_plant_bad_boundary.setup.torsion_rate_r,
                    end: valid_plant_bad_boundary.setup.torsion_rate_r + 100.0,
                    count: 2,
                },
            ],
            metrics: vec![SweepMetric::ALL[0]],
            step_hz: 500,
            seed: 1,
        };
        assert!(!SweepGrid::new(&non_geom_req).unwrap().rebuilds_geometry);
        assert!(SweepGrid::new(&geom_req).unwrap().rebuilds_geometry);

        let non_geom_res = run_sequential(&non_geom_req, &token).expect("non-geom sweep");
        let geom_res = run_sequential(&geom_req, &token).expect("geom sweep");
        assert_eq!(non_geom_res.cell_status[0], CellStatus::Trim as u16);
        assert_eq!(geom_res.cell_status[0], CellStatus::Trim as u16);
        assert_eq!(
            non_geom_res.cell_outcome[0],
            SweepCellOutcome::TrimUnreachable.code()
        );
        assert_eq!(
            geom_res.cell_outcome[0],
            SweepCellOutcome::TrimUnreachable.code(),
            "geometric sweep must classify boundary-only failure on a feasible plant as TrimUnreachable"
        );

        let mut bad_plant = PhysicsInputV1::f1_2026_default();
        bad_plant.setup.cg_lateral = 0.60;
        assert!(!evaluate_plant_feasibility_only(&bad_plant).0);
        let bad_non_geom = SweepRequest {
            run_id: "parity-non-geom-plant".into(),
            base: bad_plant.clone(),
            axes: [
                SweepAxis {
                    path: NumericSetupPath::TorsionRateF,
                    start: bad_plant.setup.torsion_rate_f,
                    end: bad_plant.setup.torsion_rate_f + 100.0,
                    count: 2,
                },
                SweepAxis {
                    path: NumericSetupPath::TorsionRateR,
                    start: bad_plant.setup.torsion_rate_r,
                    end: bad_plant.setup.torsion_rate_r + 100.0,
                    count: 2,
                },
            ],
            metrics: vec![SweepMetric::ALL[0]],
            step_hz: 500,
            seed: 1,
        };
        let bad_geom = SweepRequest {
            run_id: "parity-geom-plant".into(),
            base: bad_plant.clone(),
            axes: [
                SweepAxis {
                    path: NumericSetupPath::RodLengthDeltaMmF,
                    start: 0.0,
                    end: 2.0,
                    count: 2,
                },
                SweepAxis {
                    path: NumericSetupPath::TorsionRateR,
                    start: bad_plant.setup.torsion_rate_r,
                    end: bad_plant.setup.torsion_rate_r + 100.0,
                    count: 2,
                },
            ],
            metrics: vec![SweepMetric::ALL[0]],
            step_hz: 500,
            seed: 1,
        };
        let bad_non_geom_res = run_sequential(&bad_non_geom, &token).expect("bad non-geom");
        let bad_geom_res = run_sequential(&bad_geom, &token).expect("bad geom");
        assert_eq!(
            bad_non_geom_res.cell_outcome[0],
            SweepCellOutcome::PlantInfeasible.code()
        );
        assert_eq!(
            bad_geom_res.cell_outcome[0],
            SweepCellOutcome::PlantInfeasible.code()
        );
    }

    #[test]
    fn sweep_result_accumulates_total_steps_consistently_across_sequential_and_native() {
        use crate::curve::{
            CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1, ExcitationDomain,
            ExcitationFunctionsV1, PiecewiseCurveV1, RoadHeightChannelV1, WheelDispatchMode,
        };

        let mut base = PhysicsInputV1::f1_2026_default();
        base.boundary.speed_kph = 200.0;
        base.boundary.target_lat_g = 1.8;
        base.boundary.speed_hold = true;
        base.driver.mode = crate::config::DriverModeV1::F1Benchmark;
        let bump = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 8.0, y: 0.0 },
                CurveKeyframeV1 { x: 11.0, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(25.0),
                cycles: None,
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        };
        base.excitation = Some(ExcitationFunctionsV1 {
            domain: ExcitationDomain::DistanceX,
            span: 25.0,
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::Left),
                corners: [Some(bump.clone()), None, Some(bump), None],
            }),
            grip: None,
            aero: None,
            driver: None,
        });
        let req = SweepRequest {
            run_id: "total-steps-parity".into(),
            base,
            axes: [
                SweepAxis {
                    path: NumericSetupPath::TorsionRateF,
                    start: 1300.0,
                    end: 1600.0,
                    count: 2,
                },
                SweepAxis {
                    path: NumericSetupPath::TorsionRateR,
                    start: 1600.0,
                    end: 1900.0,
                    count: 2,
                },
            ],
            metrics: vec![
                SweepMetric::PeakSteerCorrectionDeg,
                SweepMetric::PeakLateralDriftM,
            ],
            step_hz: 500,
            seed: 7,
        };
        let token = CancellationToken::new();
        let seq = run_sequential(&req, &token).expect("sequential sweep");
        assert_eq!(seq.completed_count, 4);
        assert!(seq.total_steps > 0);
        assert_eq!(seq.total_steps % 5, 0);

        #[cfg(all(feature = "rayon", not(target_arch = "wasm32")))]
        {
            let nat = run_native(&req, &token).expect("native sweep");
            assert_eq!(seq.total_steps, nat.total_steps);
            for (s, n) in seq.metrics.iter().zip(&nat.metrics) {
                for (&a, &b) in s.values.iter().zip(&n.values) {
                    assert_eq!(a.to_bits(), b.to_bits());
                }
            }
        }
    }
}
