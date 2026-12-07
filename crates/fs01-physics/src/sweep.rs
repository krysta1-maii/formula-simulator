//! Stateless deterministic two-axis parameter sweeps.
//!
//! The sequential kernel is available on wasm32 and native targets. Native
//! rayon execution and Parquet output are opt-in features; neither JSON nor
//! structured cloning is used by the integration or sampling loop.

extern crate alloc;

#[cfg(feature = "std")]
use alloc::collections::BTreeMap;
#[cfg(feature = "parquet")]
use alloc::format;
use alloc::{boxed::Box, string::String, sync::Arc, vec, vec::Vec};
use core::sync::atomic::{AtomicBool, Ordering};
use fs01_math::scalar;

use crate::{
    config::{ConditionV3, InputV3, RigConfigV3, SetupV3, SpecV3},
    dynamics::{Evaluation, Sim, SweepStepScratch},
    replay::{cbor_len, cbor_text, domain_hash, encode_input as replay_encode_input, hash_hex},
    static_solver::build_base_suspension,
    suspension::SuspensionGeometry,
    trim::{compute_trim, TrimInput, TrimResult},
    Axle, Scalar,
};

/// Every numeric setup field frozen by contracts.v5 §10.1.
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
    #[cfg_attr(feature = "std", serde(rename = "setup.wheelRateF"))]
    WheelRateF,
    #[cfg_attr(feature = "std", serde(rename = "setup.wheelRateR"))]
    WheelRateR,
    #[cfg_attr(feature = "std", serde(rename = "setup.dampingF"))]
    DampingF,
    #[cfg_attr(feature = "std", serde(rename = "setup.dampingR"))]
    DampingR,
    #[cfg_attr(feature = "std", serde(rename = "setup.arbFront"))]
    ArbFront,
    #[cfg_attr(feature = "std", serde(rename = "setup.arbRear"))]
    ArbRear,
    #[cfg_attr(feature = "std", serde(rename = "setup.rideHeightF"))]
    RideHeightF,
    #[cfg_attr(feature = "std", serde(rename = "setup.rideHeightR"))]
    RideHeightR,
    #[cfg_attr(feature = "std", serde(rename = "setup.bumpStopGapF"))]
    BumpStopGapF,
    #[cfg_attr(feature = "std", serde(rename = "setup.bumpStopGapR"))]
    BumpStopGapR,
    #[cfg_attr(feature = "std", serde(rename = "setup.brakeBias"))]
    BrakeBias,
    #[cfg_attr(feature = "std", serde(rename = "setup.aeroLevel"))]
    AeroLevel,
    #[cfg_attr(feature = "std", serde(rename = "setup.aeroBalance"))]
    AeroBalance,
}

impl NumericSetupPath {
    pub const ALL: [Self; 17] = [
        Self::FuelMass,
        Self::FrontWeightPct,
        Self::CgHeight,
        Self::CgLateral,
        Self::WheelRateF,
        Self::WheelRateR,
        Self::DampingF,
        Self::DampingR,
        Self::ArbFront,
        Self::ArbRear,
        Self::RideHeightF,
        Self::RideHeightR,
        Self::BumpStopGapF,
        Self::BumpStopGapR,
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
            Self::WheelRateF => "setup.wheelRateF",
            Self::WheelRateR => "setup.wheelRateR",
            Self::DampingF => "setup.dampingF",
            Self::DampingR => "setup.dampingR",
            Self::ArbFront => "setup.arbFront",
            Self::ArbRear => "setup.arbRear",
            Self::RideHeightF => "setup.rideHeightF",
            Self::RideHeightR => "setup.rideHeightR",
            Self::BumpStopGapF => "setup.bumpStopGapF",
            Self::BumpStopGapR => "setup.bumpStopGapR",
            Self::BrakeBias => "setup.brakeBias",
            Self::AeroLevel => "setup.aeroLevel",
            Self::AeroBalance => "setup.aeroBalance",
        }
    }

    #[must_use]
    pub const fn range(self) -> (Scalar, Scalar) {
        match self {
            Self::FuelMass => (0.0, 110.0),
            Self::FrontWeightPct => (40.0, 55.0),
            Self::CgHeight => (0.15, 0.60),
            Self::CgLateral => (-0.12, 0.12),
            Self::WheelRateF | Self::WheelRateR => (50.0, 320.0),
            Self::DampingF | Self::DampingR => (0.05, 1.20),
            Self::ArbFront | Self::ArbRear | Self::AeroLevel => (0.0, 100.0),
            Self::RideHeightF => (15.0, 60.0),
            Self::RideHeightR => (20.0, 80.0),
            Self::BumpStopGapF | Self::BumpStopGapR => (15.0, 55.0),
            Self::BrakeBias => (48.0, 68.0),
            Self::AeroBalance => (38.0, 52.0),
        }
    }

    #[must_use]
    pub const fn get(self, setup: &SetupV3) -> Scalar {
        match self {
            Self::FuelMass => setup.fuel_mass,
            Self::FrontWeightPct => setup.front_weight_pct,
            Self::CgHeight => setup.cg_height,
            Self::CgLateral => setup.cg_lateral,
            Self::WheelRateF => setup.wheel_rate_f,
            Self::WheelRateR => setup.wheel_rate_r,
            Self::DampingF => setup.damping_f,
            Self::DampingR => setup.damping_r,
            Self::ArbFront => setup.arb_front,
            Self::ArbRear => setup.arb_rear,
            Self::RideHeightF => setup.ride_height_f,
            Self::RideHeightR => setup.ride_height_r,
            Self::BumpStopGapF => setup.bump_stop_gap_f,
            Self::BumpStopGapR => setup.bump_stop_gap_r,
            Self::BrakeBias => setup.brake_bias,
            Self::AeroLevel => setup.aero_level,
            Self::AeroBalance => setup.aero_balance,
        }
    }

    pub fn set(self, setup: &mut SetupV3, value: Scalar) {
        match self {
            Self::FuelMass => setup.fuel_mass = value,
            Self::FrontWeightPct => setup.front_weight_pct = value,
            Self::CgHeight => setup.cg_height = value,
            Self::CgLateral => setup.cg_lateral = value,
            Self::WheelRateF => setup.wheel_rate_f = value,
            Self::WheelRateR => setup.wheel_rate_r = value,
            Self::DampingF => setup.damping_f = value,
            Self::DampingR => setup.damping_r = value,
            Self::ArbFront => setup.arb_front = value,
            Self::ArbRear => setup.arb_rear = value,
            Self::RideHeightF => setup.ride_height_f = value,
            Self::RideHeightR => setup.ride_height_r = value,
            Self::BumpStopGapF => setup.bump_stop_gap_f = value,
            Self::BumpStopGapR => setup.bump_stop_gap_r = value,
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
    #[cfg_attr(feature = "std", serde(rename = "maxLatG"))]
    MaxLatG,
    #[cfg_attr(feature = "std", serde(rename = "yawDelayMs"))]
    YawDelayMs,
    #[cfg_attr(feature = "std", serde(rename = "steadyUndersteerDeg"))]
    SteadyUndersteerDeg,
}

impl SweepMetric {
    pub const ALL: [Self; 11] = [
        Self::CplvN,
        Self::MinGapMm,
        Self::MinRideHeightMm,
        Self::BottomMs,
        Self::LiftMs,
        Self::BrakeDistM,
        Self::PeakDecelG,
        Self::PeakLatG,
        Self::MaxLatG,
        Self::YawDelayMs,
        Self::SteadyUndersteerDeg,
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
            Self::MaxLatG => "maxLatG",
            Self::YawDelayMs => "yawDelayMs",
            Self::SteadyUndersteerDeg => "steadyUndersteerDeg",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct RevisionToken {
    pub geometry_revision: u64,
    pub setup_revision: u64,
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
pub struct SweepBase {
    pub spec: SpecV3,
    pub setup: SetupV3,
    pub condition: ConditionV3,
    pub input: InputV3,
}

/// Captured experiment identity. Unlike base.input, this is not recomputed
/// from currentInput after input timeline events.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SweepIdentity {
    pub physics_config_hash: [u8; 32],
    pub experiment_config_hash: [u8; 32],
    pub step_hz: u32,
    pub seed: u64,
}

impl SweepIdentity {
    pub fn new(
        source: &crate::config::FlatStateV08,
        initial_input: &InputV3,
        step_hz: u32,
        seed: u64,
    ) -> Result<Self, SweepError> {
        let identity = crate::replay::ExperimentIdentity::new_with_seed(
            source,
            initial_input,
            step_hz,
            seed,
        )
        .map_err(|error| invalid_join("invalid experiment identity: ", error.message()))?;
        Ok(Self {
            physics_config_hash: identity.physics_config_hash,
            experiment_config_hash: identity.experiment_config_hash,
            step_hz: identity.step_hz,
            seed: identity.seed,
        })
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "lowercase"))]
pub enum TailPolicy {
    Preset,
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct SweepRequest {
    pub run_id: String,
    pub base: SweepBase,
    pub base_revisions: RevisionToken,
    pub base_input_event_seq: u64,
    pub axes: [SweepAxis; 2],
    pub metrics: Vec<SweepMetric>,
    pub duration_s: Scalar,
    pub step_hz: u32,
    pub seed: u64,
    pub tail_policy: TailPolicy,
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

#[derive(Clone, Debug, PartialEq)]
pub struct SweepCell {
    pub index: usize,
    pub ix: usize,
    pub iy: usize,
    pub axis_values: [Scalar; 2],
    pub metrics: Vec<Scalar>,
    pub status: CellStatus,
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
    pub cell_trim: Vec<SweepTrimCell>,
    pub physics_config_hash: String,
    pub experiment_config_hash: String,
    pub sweep_request_hash: String,
    pub duration_s: Scalar,
    pub step_hz: u32,
    pub seed: u64,
    pub total_steps: usize,
    pub active_steps: usize,
    pub tail_steps: usize,
    pub sample_stride: usize,
    pub completed_count: usize,
    pub error: Option<ProtocolError>,
    pub base_revisions: RevisionToken,
    pub base_input_event_seq: u64,
}

/// Validated work description shared unchanged by every cell.
#[derive(Clone, Debug)]
pub struct SweepGrid {
    pub axes: [ResolvedSweepAxis; 2],
    pub total_steps: usize,
    pub active_steps: usize,
    pub tail_steps: usize,
    pub sample_stride: usize,
    pub sample_count: usize,
    pub dt: Scalar,
    pub base_suspension: SuspensionGeometry,
    pub physics_config_hash: String,
    pub experiment_config_hash: String,
    pub sweep_request_hash: String,
}

impl PartialEq for SweepGrid {
    fn eq(&self, other: &Self) -> bool {
        self.axes == other.axes
            && self.total_steps == other.total_steps
            && self.active_steps == other.active_steps
            && self.tail_steps == other.tail_steps
            && self.sample_stride == other.sample_stride
            && self.sample_count == other.sample_count
            && self.dt == other.dt
            && self.physics_config_hash == other.physics_config_hash
            && self.experiment_config_hash == other.experiment_config_hash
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

    pub fn new_with_identity(
        request: &SweepRequest,
        identity: &SweepIdentity,
    ) -> Result<Self, SweepError> {
        validate_request(request, Some(identity))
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
fn integer_steps(duration: Scalar, step_hz: u32, label: &str) -> Result<usize, SweepError> {
    if !duration.is_finite() || duration < 0.0 {
        return Err(invalid_join(label, " must be finite and non-negative"));
    }
    let scaled = duration * step_hz as Scalar;
    if !scaled.is_finite() || scaled < 0.0 || scaled >= usize::MAX as Scalar {
        return Err(invalid_join(
            label,
            " does not contain an integer number of fixed steps",
        ));
    }
    let floor = scaled as usize;
    let nearest = if scaled - floor as Scalar >= 0.5 {
        floor
            .checked_add(1)
            .ok_or_else(|| invalid("step count overflow"))?
    } else {
        floor
    };
    if (scaled - nearest as Scalar).abs() > 1e-9 {
        return Err(invalid_join(
            label,
            " does not contain an integer number of fixed steps",
        ));
    }
    Ok(nearest)
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn resolve_axis(axis: SweepAxis) -> Result<ResolvedSweepAxis, SweepError> {
    if !(16..=48).contains(&axis.count) {
        return Err(invalid_join(
            axis.path.as_str(),
            " count must be an integer in [16, 48]",
        ));
    }
    let (minimum, maximum) = axis.path.range();
    if !axis.start.is_finite()
        || !axis.end.is_finite()
        || axis.start < minimum
        || axis.start > maximum
        || axis.end < minimum
        || axis.end > maximum
    {
        return Err(invalid_join(
            axis.path.as_str(),
            " endpoints must already be finite and within axis range",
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

fn base_flat(base: &SweepBase) -> crate::config::FlatStateV08 {
    RigConfigV3 {
        spec: base.spec,
        setup: base.setup,
        condition: base.condition,
        input: base.input.clone(),
        view: crate::config::ViewV3::default(),
    }
    .to_flat_v08()
}

fn validate_request(
    request: &SweepRequest,
    captured_identity: Option<&SweepIdentity>,
) -> Result<SweepGrid, SweepError> {
    if request.run_id.is_empty() {
        return Err(invalid("runId must not be empty"));
    }
    if request.seed > MAX_SAFE_INTEGER
        || request.base_input_event_seq > MAX_SAFE_INTEGER
        || request.base_revisions.geometry_revision > MAX_SAFE_INTEGER
        || request.base_revisions.setup_revision > MAX_SAFE_INTEGER
    {
        return Err(invalid(
            "seed, revisions, and input event sequence must be safe integers",
        ));
    }
    if !matches!(request.step_hz, 500 | 1000 | 2000) {
        return Err(invalid("stepHz must be 500, 1000, or 2000"));
    }
    if !request.duration_s.is_finite() || request.duration_s <= 0.0 || request.duration_s > 60.0 {
        return Err(invalid("durationS must be finite and in (0, 60]"));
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

    let sample_stride = (request.step_hz / 100) as usize;
    let total_steps = integer_steps(request.duration_s, request.step_hz, "durationS")?;
    if total_steps % sample_stride != 0 {
        return Err(invalid("durationS must end on a 100 Hz sample boundary"));
    }
    let sample_count = total_steps / sample_stride;
    if sample_count < 2 {
        return Err(invalid("sweep requires at least two 100 Hz samples"));
    }

    let mut active_steps = 0;
    let mut tail_steps = 0;
    if let Some(spec) = request.base.input.excitation {
        if spec.start_time != 0.0 {
            return Err(invalid("excitation.startTime must be exactly zero"));
        }
        if spec.r#loop || request.base.input.excitation_loop {
            return Err(invalid("looping excitation is not supported by sweep v1"));
        }
        active_steps = integer_steps(spec.duration, request.step_hz, "excitation.duration")?;
        if active_steps == 0 || active_steps % sample_stride != 0 {
            return Err(invalid("excitation.duration must end on a sample boundary"));
        }
        tail_steps = integer_steps(
            crate::excitation::tail_duration(spec.kind),
            request.step_hz,
            "preset tail",
        )?;
        if tail_steps % sample_stride != 0 {
            return Err(invalid("preset tail must end on a sample boundary"));
        }
        if total_steps < active_steps + tail_steps {
            return Err(invalid(
                "durationS does not contain excitation plus its preset tail",
            ));
        }
    }

    let axes = [
        resolve_axis(request.axes[0])?,
        resolve_axis(request.axes[1])?,
    ];
    let source = base_flat(&request.base);
    let computed_physics_hash = crate::replay::physics_config_hash(&source, request.step_hz)
        .map_err(|error| invalid_join("invalid base physics configuration: ", error.message()))?;
    let (physics_hash, experiment_hash) = if let Some(identity) = captured_identity {
        if identity.step_hz != request.step_hz || identity.seed != request.seed {
            return Err(invalid(
                "captured identity stepHz or seed differs from sweep request",
            ));
        }
        if identity.physics_config_hash != computed_physics_hash {
            return Err(invalid(
                "captured physicsConfigHash does not match sweep base",
            ));
        }
        if request.base_input_event_seq == 0 {
            let computed_experiment = crate::replay::experiment_config_hash(
                computed_physics_hash,
                &request.base.input,
                request.seed,
            )
            .map_err(|error| invalid_join("invalid sweep experiment identity: ", error.message()))?;
            if identity.experiment_config_hash != computed_experiment {
                return Err(invalid(
                    "captured experimentConfigHash does not match initial input",
                ));
            }
        }
        (
            identity.physics_config_hash,
            identity.experiment_config_hash,
        )
    } else {
        let experiment = crate::replay::experiment_config_hash(
            computed_physics_hash,
            &request.base.input,
            request.seed,
        )
        .map_err(|error| invalid_join("invalid sweep experiment identity: ", error.message()))?;
        (computed_physics_hash, experiment)
    };
    let mut grid = SweepGrid {
        axes,
        total_steps,
        active_steps,
        tail_steps,
        sample_stride,
        sample_count,
        dt: 1.0 / request.step_hz as Scalar,
        base_suspension: build_base_suspension(&source),
        physics_config_hash: hash_hex(physics_hash),
        experiment_config_hash: hash_hex(experiment_hash),
        sweep_request_hash: String::new(),
    };
    let request_hash = request_hash(request, &grid, experiment_hash)?;
    grid.sweep_request_hash = hash_hex(request_hash);
    Ok(grid)
}

fn cbor_number(out: &mut Vec<u8>, value: Scalar) -> Result<(), SweepError> {
    crate::replay::cbor_number(out, value)
        .map_err(|_| invalid("non-finite numbers cannot enter deterministic CBOR"))
}

fn encode_input(out: &mut Vec<u8>, input: &InputV3) -> Result<(), SweepError> {
    replay_encode_input(out, input)
        .map_err(|error| invalid_join("invalid input in sweep request: ", error.message()))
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
fn request_hash(
    request: &SweepRequest,
    grid: &SweepGrid,
    experiment_hash: [u8; 32],
) -> Result<[u8; 32], SweepError> {
    let mut encoded = Vec::new();
    cbor_len(&mut encoded, 5, 10);
    cbor_text(&mut encoded, "activeSteps");
    cbor_number(&mut encoded, grid.active_steps as Scalar)?;
    cbor_text(&mut encoded, "axes");
    cbor_len(&mut encoded, 4, 2);
    encode_axis(&mut encoded, &grid.axes[0])?;
    encode_axis(&mut encoded, &grid.axes[1])?;
    cbor_text(&mut encoded, "baseInput");
    encode_input(&mut encoded, &request.base.input)?;
    cbor_text(&mut encoded, "durationS");
    cbor_number(&mut encoded, request.duration_s)?;
    cbor_text(&mut encoded, "experimentConfigHash");
    cbor_text(&mut encoded, &hash_hex(experiment_hash));
    cbor_text(&mut encoded, "metrics");
    cbor_len(&mut encoded, 4, request.metrics.len());
    for metric in &request.metrics {
        cbor_text(&mut encoded, metric.as_str());
    }
    cbor_text(&mut encoded, "sampleStride");
    cbor_number(&mut encoded, grid.sample_stride as Scalar)?;
    cbor_text(&mut encoded, "tailPolicy");
    cbor_text(&mut encoded, "preset");
    cbor_text(&mut encoded, "tailSteps");
    cbor_number(&mut encoded, grid.tail_steps as Scalar)?;
    cbor_text(&mut encoded, "totalSteps");
    cbor_number(&mut encoded, grid.total_steps as Scalar)?;
    Ok(domain_hash(b"FS01-SWEEP-REQUEST-V1", &encoded))
}

/// Return the independent configuration for one row-major cell.
pub fn config_for_cell(
    request: &SweepRequest,
    grid: &SweepGrid,
    index: usize,
) -> Result<RigConfigV3, SweepError> {
    if index >= grid.len() {
        return Err(invalid("cellIndex is outside the sweep grid"));
    }
    let (ix, iy) = grid.coordinates(index);
    let mut setup = request.base.setup;
    grid.axes[0].path.set(&mut setup, grid.axes[0].values[ix]);
    grid.axes[1].path.set(&mut setup, grid.axes[1].values[iy]);
    Ok(RigConfigV3 {
        spec: request.base.spec,
        setup,
        condition: request.base.condition,
        input: request.base.input.clone(),
        view: crate::config::ViewV3::default(),
    })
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

/// Execute one complete cell. Cancellation is deliberately handled only by the
/// outer scheduler, so an already running cell always finishes at its boundary.
#[must_use]
pub fn execute_cell(request: &SweepRequest, grid: &SweepGrid, index: usize) -> SweepCell {
    let mut scratch = Box::new(SweepStepScratch::new());
    execute_cell_with_scratch(request, grid, index, &mut scratch)
}

/// Executes one sweep cell directly into a caller-supplied metric slice,
/// returning `(status, trim)` without allocating per-cell result vectors.
#[cfg_attr(target_arch = "wasm32", inline(never))]
#[must_use]
pub fn execute_cell_into_slice(
    request: &SweepRequest,
    grid: &SweepGrid,
    index: usize,
    scratch: &mut SweepStepScratch,
    metrics_out: &mut [Scalar],
) -> (CellStatus, SweepTrimCell) {
    let config = match config_for_cell(request, grid, index) {
        Ok(config) => config,
        Err(_) => {
            metrics_out.fill(Scalar::NAN);
            return (CellStatus::Invalid, SweepTrimCell::pending());
        }
    };
    let source = config.to_flat_v08();
    let mut sim = Sim::new_with_suspension(source, grid.base_suspension);
    let trim = compute_trim(&TrimInput::new(&source).with_reference(&sim.reference));
    let trim_cell = SweepTrimCell {
        achieved_lat_g: trim.achieved_lat_g,
        max_lat_g: trim.max_lat_g,
        limit_axle: trim.limit_axle.map(LimitAxle::from),
    };
    if !trim.feasible {
        metrics_out.fill(Scalar::NAN);
        return (CellStatus::Trim, trim_cell);
    }
    sim.apply_trim(&trim);
    sim.apply_input(request.base.input.clone());

    let mut statistics = CellStatistics::new(grid.sample_count);
    scratch.has_cached = false;
    for step in 1..=grid.total_steps {
        sim.step_fast(grid.dt, scratch);
        if !sim_is_finite(&sim) {
            metrics_out.fill(Scalar::NAN);
            return (CellStatus::Numerics, trim_cell);
        }
        if step % grid.sample_stride == 0 {
            sim.capture_fast_boundary_into(grid.dt, scratch);
            if !statistics.push(&sim, &scratch.boundary_eval) {
                metrics_out.fill(Scalar::NAN);
                return (CellStatus::Numerics, trim_cell);
            }
            scratch.has_cached = step < grid.total_steps;
        }
    }
    for (slot, metric) in metrics_out.iter_mut().zip(&request.metrics) {
        *slot = statistics.metric(*metric, &trim);
    }
    if metrics_out.iter().all(|value| value.is_finite()) {
        (CellStatus::Ok, trim_cell)
    } else {
        metrics_out.fill(Scalar::NAN);
        (CellStatus::Numerics, trim_cell)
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
    let mut cell = pending_cell(request, grid, index);
    let (status, trim) = execute_cell_into_slice(request, grid, index, scratch, &mut cell.metrics);
    cell.status = status;
    cell.trim = trim;
    cell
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
        }
    }

    fn push(&mut self, sim: &Sim, evaluation: &Evaluation) -> bool {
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
        let ride_front = 30.0 + 0.5 * (corners[0].corner_rel_y + corners[1].corner_rel_y) * 1000.0;
        let ride_rear = 45.0 + 0.5 * (corners[2].corner_rel_y + corners[3].corner_rel_y) * 1000.0;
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
                yaw_rate_deg,
                position[0],
                position[1],
                sim.time,
                sim.steer_applied,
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
        self.previous_position = Some(position);
        true
    }

    fn metric(&self, metric: SweepMetric, trim: &TrimResult) -> Scalar {
        match metric {
            SweepMetric::CplvN => {
                let count = self.samples.len() as Scalar;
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
            SweepMetric::MaxLatG => trim.max_lat_g,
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
        }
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
        cell_trim: vec![SweepTrimCell::pending(); cells],
        physics_config_hash: grid.physics_config_hash.clone(),
        experiment_config_hash: grid.experiment_config_hash.clone(),
        sweep_request_hash: grid.sweep_request_hash.clone(),
        duration_s: request.duration_s,
        step_hz: request.step_hz,
        seed: request.seed,
        total_steps: grid.total_steps,
        active_steps: grid.active_steps,
        tail_steps: grid.tail_steps,
        sample_stride: grid.sample_stride,
        completed_count: 0,
        error: None,
        base_revisions: request.base_revisions,
        base_input_event_seq: request.base_input_event_seq,
    }
}

fn commit_cell(result: &mut SweepResult, cell: &SweepCell) {
    if cell.status == CellStatus::Cancelled {
        return;
    }
    result.cell_status[cell.index] = cell.status as u16;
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
    });
    sink.on_progress(SweepProgressEvent {
        run_id: request.run_id.clone(),
        completed_count: count,
        total: grid.len(),
        last_cell_index: Some(cell.index),
    });
}

/// Sequential core used directly by each WASM WorkerPool member.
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

pub fn run_sequential_with_identity(
    request: &SweepRequest,
    cancellation: &CancellationToken,
    identity: &SweepIdentity,
) -> Result<SweepResult, SweepError> {
    run_sequential_impl(request, cancellation, None, Some(identity))
}

pub fn run_sequential_with_identity_and_sink(
    request: &SweepRequest,
    cancellation: &CancellationToken,
    identity: &SweepIdentity,
    sink: &dyn SweepEventSink,
) -> Result<SweepResult, SweepError> {
    run_sequential_impl(request, cancellation, Some(sink), Some(identity))
}

fn run_sequential_impl(
    request: &SweepRequest,
    cancellation: &CancellationToken,
    sink: Option<&dyn SweepEventSink>,
    identity: Option<&SweepIdentity>,
) -> Result<SweepResult, SweepError> {
    let grid = match identity {
        Some(identity) => SweepGrid::new_with_identity(request, identity)?,
        None => SweepGrid::new(request)?,
    };
    let mut result = empty_result(request, &grid);
    for index in 0..grid.len() {
        if cancellation.is_cancelled() {
            break;
        }
        let cell = execute_cell(request, &grid, index);
        commit_cell(&mut result, &cell);
        if let Some(sink) = sink {
            publish_cell(sink, request, &grid, &cell, result.completed_count);
        }
    }
    if cancellation.is_cancelled() {
        result.status = SweepRunStatus::Cancelled;
    }
    Ok(result)
}

/// Select native rayon execution when enabled, otherwise use the same sequential core.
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

/// Run with the captured experiment identity after zero or more input events.
pub fn run_with_identity(
    request: &SweepRequest,
    cancellation: &CancellationToken,
    identity: &SweepIdentity,
) -> Result<SweepResult, SweepError> {
    #[cfg(all(feature = "rayon", not(target_arch = "wasm32")))]
    {
        run_native_with_identity(request, cancellation, identity)
    }
    #[cfg(not(all(feature = "rayon", not(target_arch = "wasm32"))))]
    {
        run_sequential_with_identity(request, cancellation, identity)
    }
}

#[cfg(all(feature = "rayon", not(target_arch = "wasm32")))]
pub fn run_native(
    request: &SweepRequest,
    cancellation: &CancellationToken,
) -> Result<SweepResult, SweepError> {
    run_native_impl(request, cancellation, None, None)
}

#[cfg(all(feature = "rayon", not(target_arch = "wasm32")))]
pub fn run_native_with_sink(
    request: &SweepRequest,
    cancellation: &CancellationToken,
    sink: &dyn SweepEventSink,
) -> Result<SweepResult, SweepError> {
    run_native_impl(request, cancellation, Some(sink), None)
}

#[cfg(all(feature = "rayon", not(target_arch = "wasm32")))]
pub fn run_native_with_identity(
    request: &SweepRequest,
    cancellation: &CancellationToken,
    identity: &SweepIdentity,
) -> Result<SweepResult, SweepError> {
    run_native_impl(request, cancellation, None, Some(identity))
}

#[cfg(all(feature = "rayon", not(target_arch = "wasm32")))]
fn run_native_impl(
    request: &SweepRequest,
    cancellation: &CancellationToken,
    sink: Option<&dyn SweepEventSink>,
    identity: Option<&SweepIdentity>,
) -> Result<SweepResult, SweepError> {
    use core::sync::atomic::AtomicUsize;
    use rayon::prelude::*;

    let grid = match identity {
        Some(identity) => SweepGrid::new_with_identity(request, identity)?,
        None => SweepGrid::new(request)?,
    };
    let completed = AtomicUsize::new(0);
    let mut cells: Vec<SweepCell> = (0..grid.len())
        .map(|index| pending_cell(request, &grid, index))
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
                let cell = execute_cell_with_scratch(request, &grid, index, scratch);
                if let Some(sink) = sink {
                    let count = completed.fetch_add(1, Ordering::AcqRel) + 1;
                    publish_cell(sink, request, &grid, &cell, count);
                }
                *slot = cell;
            },
        );
    let mut result = empty_result(request, &grid);
    for cell in &cells {
        commit_cell(&mut result, cell);
    }
    if cancellation.is_cancelled() || result.completed_count != grid.len() {
        result.status = SweepRunStatus::Cancelled;
    }
    Ok(result)
}

/// Build one row-major Arrow record batch. Each row is one cell and each
/// requested metric is a separate Float64 column in request order.
#[cfg(feature = "parquet")]
pub fn parquet_batch(result: &SweepResult) -> Result<arrow_array::RecordBatch, SweepError> {
    use arrow_array::{ArrayRef, Float64Array, StringArray, UInt16Array, UInt32Array};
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
        .map(|cell| match cell.limit_axle {
            Some(LimitAxle::Front) => Some("front"),
            Some(LimitAxle::Rear) => Some("rear"),
            None => None,
        })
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
    ];
    for series in &result.metrics {
        fields.push(Field::new(series.metric.as_str(), DataType::Float64, false));
        columns.push(Arc::new(Float64Array::from(series.values.clone())));
    }
    arrow_array::RecordBatch::try_new(Arc::new(Schema::new(fields)), columns)
        .map_err(|error| ProtocolError::io(format!("cannot build Parquet record batch: {error}")))
}

/// Write a completed or partial sweep after the run; never called per frame.
#[cfg(feature = "parquet")]
pub fn write_parquet<W>(writer: W, result: &SweepResult) -> Result<(), SweepError>
where
    W: std::io::Write + std::io::Seek + Send,
{
    let batch = parquet_batch(result)?;
    let mut writer = parquet::arrow::ArrowWriter::try_new(writer, batch.schema(), None)
        .map_err(|error| ProtocolError::io(format!("cannot create Parquet writer: {error}")))?;
    writer
        .write(&batch)
        .map_err(|error| ProtocolError::io(format!("cannot write Parquet batch: {error}")))?;
    writer
        .close()
        .map_err(|error| ProtocolError::io(format!("cannot finish Parquet file: {error}")))?;
    Ok(())
}
