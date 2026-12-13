extern crate alloc;

use alloc::{boxed::Box, format, string::String, vec::Vec};
#[cfg(feature = "wire")]
use alloc::{string::ToString, vec};
use core::sync::atomic::{AtomicBool, Ordering};
use fs01_math::{scalar, Quat, Scalar, Vec3};

#[cfg(feature = "rayon")]
use rayon::prelude::*;

use crate::{
    config::{
        inboard_cartridge_template, ActuationMode, BoundaryConditionV1, DriverSpecV1,
        PhysicsInputV1, SetupV1, TireCompound, VehicleSpecV1, DEG, GRAVITY, RAD,
    },
    curve::ExcitationFunctionsV1,
    driver::DriverRegulator,
    dynamics::{Evaluation, Sim},
    feasibility::evaluate_feasibility_only,
    frame_pack::{
        write_frame_pair_words_into, FRAME_PAIR_SCALAR_COUNT,
    },
    replay::{physics_input_hash_hex, RevisionToken, MAX_SAFE_SEED},
    suspension::{derive_axle_assembly_pose, solve_nominal_rocker_angle},
    telemetry::{
        active_brake_state, compute_maneuver_summary_with_brake_states, compute_sideslip_deg,
        write_telemetry_sample_with_driver_into, DepartureKind, ManeuverSummary,
        TELEMETRY_SAMPLE_SCALAR_COUNT,
    },
    trim::{compute_trim, TrimInput, TrimResult},
    PROTOCOL_VERSION,
};

#[cfg(feature = "wire")]
use crate::{
    frame_pack::is_degraded_nan_allowed_frame_pair_slot,
    json_lite::{self, obj_get, JVal, JsonWriter},
    replay::{
        unwrap_fs01_replay_v6, wrap_fs01_replay_v6, FS01_REPLAY_CONTRACT_ID,
        FS01_REPLAY_FORMAT_MAJOR, FS01_REPLAY_FORMAT_MINOR, THERMAL_MODEL_ID,
    },
    telemetry::{write_maneuver_summary_json, write_static_features_json},
    wire,
};

pub const EPISODE_BUNDLE_MAGIC: [u8; 4] = *b"FS02";
pub const EPISODE_BUNDLE_VERSION: u32 = 2;
pub const EPISODE_BUNDLE_HEADER_BYTES: usize = 48;
pub const EPISODE_BUNDLE_ALIGNMENT_BYTES: usize = 8;
pub const EPISODE_BUNDLE_MAX_TRACKS: usize = 4;
pub const EPISODE_BUNDLE_MAX_SAMPLES: usize = 6_001;
pub const EPISODE_BUNDLE_SAMPLE_HZ: u32 = 100;
pub const EPISODE_BUNDLE_FLAG_DYNAMIC: u32 = 1;
pub const EPISODE_BUNDLE_FLAG_IMPORTED_FILE: u32 = 2;
pub const DEFAULT_EPISODE_CHUNK_SAMPLES: usize = 64;

pub const DWELL_HOLD_SAMPLES: usize = 25;
pub const DEPARTURE_OBSERVATION_SAMPLES: usize = 50;
pub const MAX_DECAY_TAIL_S: Scalar = 5.0;
pub const GLOBAL_MAX_DURATION_S: Scalar = 60.0;

const MAX_SAFE_INTEGER: u64 = MAX_SAFE_SEED;
const ARB_REST_ANGLE_RAD: Scalar = core::f64::consts::PI + 0.15;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
pub enum EpisodeMode {
    #[cfg_attr(feature = "std", serde(rename = "steady_trim"))]
    SteadyTrim,
    #[cfg_attr(feature = "std", serde(rename = "dynamic"))]
    Dynamic,
}

impl EpisodeMode {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SteadyTrim => "steady_trim",
            Self::Dynamic => "dynamic",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
pub enum EpisodeSourceKind {
    #[cfg_attr(feature = "std", serde(rename = "live-experiment"))]
    LiveExperiment,
    #[cfg_attr(feature = "std", serde(rename = "imported-file"))]
    ImportedFile,
}

impl EpisodeSourceKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::LiveExperiment => "live-experiment",
            Self::ImportedFile => "imported-file",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
pub enum EpisodeTerminationKind {
    #[cfg_attr(feature = "std", serde(rename = "steady_point"))]
    SteadyPoint,
    #[cfg_attr(feature = "std", serde(rename = "settled"))]
    Settled,
    #[cfg_attr(feature = "std", serde(rename = "stopped_and_settled"))]
    StoppedAndSettled,
    #[cfg_attr(feature = "std", serde(rename = "departed_cutoff"))]
    DepartedCutoff,
    #[cfg_attr(feature = "std", serde(rename = "unsettled_tail_cap"))]
    UnsettledTailCap,
    #[cfg_attr(feature = "std", serde(rename = "global_time_cap"))]
    GlobalTimeCap,
    #[cfg_attr(feature = "std", serde(rename = "diverged"))]
    Diverged,
}

impl EpisodeTerminationKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SteadyPoint => "steady_point",
            Self::Settled => "settled",
            Self::StoppedAndSettled => "stopped_and_settled",
            Self::DepartedCutoff => "departed_cutoff",
            Self::UnsettledTailCap => "unsettled_tail_cap",
            Self::GlobalTimeCap => "global_time_cap",
            Self::Diverged => "diverged",
        }
    }

    #[allow(clippy::should_implement_trait)]
    #[must_use]
    pub fn from_str(value: &str) -> Option<Self> {
        match value {
            "steady_point" => Some(Self::SteadyPoint),
            "settled" => Some(Self::Settled),
            "stopped_and_settled" => Some(Self::StoppedAndSettled),
            "departed_cutoff" => Some(Self::DepartedCutoff),
            "unsettled_tail_cap" => Some(Self::UnsettledTailCap),
            "global_time_cap" => Some(Self::GlobalTimeCap),
            "diverged" => Some(Self::Diverged),
            _ => None,
        }
    }
}

#[must_use]
pub fn has_active_excitation(excitation: Option<&ExcitationFunctionsV1>) -> bool {
    excitation.is_some_and(ExcitationFunctionsV1::has_active_channels)
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct CompiledChassisDimsV1 {
    pub wheelbase: Scalar,
    pub track_front: Scalar,
    pub track_rear: Scalar,
    pub front_axle_x: Scalar,
    pub rear_axle_x: Scalar,
    pub wheel_radius: Scalar,
    pub tire_width_f: Scalar,
    pub tire_width_r: Scalar,
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct CompiledCornerHardpointsV1 {
    pub key: &'static str,
    pub front: bool,
    pub z_sign: i8,
    pub lower_front_inner: [Scalar; 3],
    pub lower_rear_inner: [Scalar; 3],
    pub upper_front_inner: [Scalar; 3],
    pub upper_rear_inner: [Scalar; 3],
    pub tie_rod_inner: [Scalar; 3],
    pub rocker_pivot: [Scalar; 3],
    pub damper_inner: [Scalar; 3],
    pub diff_inner: [Scalar; 3],
    pub lower_ball_joint: [Scalar; 3],
    pub upper_ball_joint: [Scalar; 3],
    pub tie_rod_ball_joint: [Scalar; 3],
    pub rod_outer_mount: [Scalar; 3],
    pub drive_outer_mount: [Scalar; 3],
    pub rocker_push_arm: [Scalar; 3],
    pub rocker_damper_arm: [Scalar; 3],
    pub rocker_arb_arm: [Scalar; 3],
    pub rocker_base_angle_rad: Scalar,
    pub rocker_gain_rad_per_m: Scalar,
    pub rest_hub_center: [Scalar; 3],
    pub static_camber_rad: Scalar,
    pub camber_shim_rad: Scalar,
    pub static_toe_rad: Scalar,
    pub rod_length: Scalar,
    pub tie_rod_length: Scalar,
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct CompiledInboardCartridgeV1 {
    pub axle: &'static str,
    pub actuation_mode: ActuationMode,
    pub box_center: [Scalar; 3],
    pub box_half_width_z: Scalar,
    pub arb_bar_center: [Scalar; 3],
    pub arb_arm_z: Scalar,
    pub arb_arm_length: Scalar,
    pub arb_planar_link_length: Scalar,
    pub arb_link_z_span: Scalar,
    pub damper_midpoint_left: [Scalar; 3],
    pub damper_midpoint_right: [Scalar; 3],
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct TrackSetupRenderSnapshot {
    pub fuel_mass: Scalar,
    pub front_weight_pct: Scalar,
    pub cg_height: Scalar,
    pub cg_lateral: Scalar,
    pub arb_rate_f: Scalar,
    pub arb_rate_r: Scalar,
    pub tire_compound: TireCompound,
    pub aero_level: Scalar,
    pub aero_balance: Scalar,
}

impl TrackSetupRenderSnapshot {
    #[must_use]
    pub const fn from_setup(setup: &SetupV1) -> Self {
        Self {
            fuel_mass: setup.fuel_mass,
            front_weight_pct: setup.front_weight_pct,
            cg_height: setup.cg_height,
            cg_lateral: setup.cg_lateral,
            arb_rate_f: setup.arb_rate_f,
            arb_rate_r: setup.arb_rate_r,
            tire_compound: setup.tire_compound,
            aero_level: setup.aero_level,
            aero_balance: setup.aero_balance,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct TrackGeometrySnapshot {
    pub dims: CompiledChassisDimsV1,
    pub corners: [CompiledCornerHardpointsV1; 4],
    pub cartridges: [CompiledInboardCartridgeV1; 2],
    pub setup: TrackSetupRenderSnapshot,
    pub slope_deg: Scalar,
    pub bank_deg: Scalar,
    #[cfg_attr(feature = "std", serde(default, skip_serializing_if = "Option::is_none"))]
    pub input_snapshot: Option<PhysicsInputV1>,
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn compile_track_geometry_snapshot(
    input: &PhysicsInputV1,
    include_input_snapshot: bool,
) -> Result<TrackGeometrySnapshot, EpisodeError> {
    let front_pose = derive_axle_assembly_pose(
        &input.vehicle.front_suspension,
        input.vehicle.wheel_radius,
        input.setup.tie_rod_delta_mm_f,
        input.setup.camber_shim_deg_f,
    )
    .ok_or_else(|| {
        EpisodeError::infeasible("front suspension mechanism cannot assemble at wheelRadius")
    })?;
    let rear_pose = derive_axle_assembly_pose(
        &input.vehicle.rear_suspension,
        input.vehicle.wheel_radius,
        input.setup.tie_rod_delta_mm_r,
        input.setup.camber_shim_deg_r,
    )
    .ok_or_else(|| {
        EpisodeError::infeasible("rear suspension mechanism cannot assemble at wheelRadius")
    })?;

    let wheelbase = front_pose.hub_center.x - rear_pose.hub_center.x;
    let track_front = front_pose.hub_center.z * 2.0;
    let track_rear = rear_pose.hub_center.z * 2.0;
    if !wheelbase.is_finite()
        || !track_front.is_finite()
        || !track_rear.is_finite()
        || wheelbase <= 0.0
        || track_front <= 0.0
        || track_rear <= 0.0
    {
        return Err(EpisodeError::infeasible(
            "assembled suspension produces non-positive wheelbase or track",
        ));
    }

    let dims = CompiledChassisDimsV1 {
        wheelbase,
        track_front,
        track_rear,
        front_axle_x: front_pose.hub_center.x,
        rear_axle_x: rear_pose.hub_center.x,
        wheel_radius: input.vehicle.wheel_radius,
        tire_width_f: input.vehicle.tire_width_f,
        tire_width_r: input.vehicle.tire_width_r,
    };

    let build_corner = |key: &'static str,
                        front: bool,
                        z_sign_i: i8|
     -> Result<CompiledCornerHardpointsV1, EpisodeError> {
        let z_sign = Scalar::from(z_sign_i);
        let axle_spec = if front {
            &input.vehicle.front_suspension
        } else {
            &input.vehicle.rear_suspension
        };
        let pose = if front { &front_pose } else { &rear_pose };
        let tmpl = inboard_cartridge_template(front, axle_spec.cartridge.actuation_mode);
        let box_x = axle_spec.cartridge.box_x;
        let box_y = axle_spec.cartridge.box_y;
        let box_z = axle_spec.cartridge.box_z;
        let rod_delta_m = (if front {
            input.setup.rod_length_delta_mm_f
        } else {
            input.setup.rod_length_delta_mm_r
        }) * 0.001;
        let tie_delta_m = (if front {
            input.setup.tie_rod_delta_mm_f
        } else {
            input.setup.tie_rod_delta_mm_r
        }) * 0.001;
        let rod_length = axle_spec.rod_length + rod_delta_m;
        let tie_rod_length = axle_spec.tie_rod_len + tie_delta_m;
        if !rod_length.is_finite()
            || rod_length <= 0.0
            || !tie_rod_length.is_finite()
            || tie_rod_length <= 0.0
        {
            return Err(EpisodeError::infeasible(
                "turnbuckle adjustment produces non-positive rodLength or tieRodLength",
            ));
        }

        let mirror = |v: [Scalar; 3]| [v[0], v[1], z_sign * v[2]];
        let rest_center = Vec3::new(
            pose.hub_center.x,
            pose.hub_center.y,
            z_sign * pose.hub_center.z,
        );
        let q = pose.upright_quat;
        let rest_quat = if z_sign < 0.0 {
            Quat::new(q.w, -q.x, -q.y, q.z)
        } else {
            q
        };
        let local_push = Vec3::new(
            axle_spec.rod_outer_mount[0],
            axle_spec.rod_outer_mount[1],
            z_sign * axle_spec.rod_outer_mount[2],
        );
        let p0_body = local_push.apply_quat(rest_quat).add(rest_center);
        let rocker_pivot = Vec3::new(box_x, box_y, z_sign * box_z);
        let push_arm = Vec3::new(tmpl.push_arm[0], tmpl.push_arm[1], tmpl.push_arm[2]);
        let rocker_base_angle_rad =
            solve_nominal_rocker_angle(rocker_pivot, push_arm, p0_body, axle_spec.rod_length)
                .ok_or_else(|| {
                    EpisodeError::infeasible(
                        "rocker cannot assemble for specified rodLength and cartridge position",
                    )
                })?;

        let camber_shim_deg = if front {
            input.setup.camber_shim_deg_f
        } else {
            input.setup.camber_shim_deg_r
        };
        if !camber_shim_deg.is_finite() {
            return Err(EpisodeError::infeasible(
                "camberShimDeg must be finite",
            ));
        }
        let raw_camber_shim_rad = z_sign * camber_shim_deg * DEG;
        let camber_shim_rad = if raw_camber_shim_rad == 0.0 {
            0.0
        } else {
            raw_camber_shim_rad
        };

        Ok(CompiledCornerHardpointsV1 {
            key,
            front,
            z_sign: z_sign_i,
            lower_front_inner: mirror(axle_spec.lower_front_inner),
            lower_rear_inner: mirror(axle_spec.lower_rear_inner),
            upper_front_inner: mirror(axle_spec.upper_front_inner),
            upper_rear_inner: mirror(axle_spec.upper_rear_inner),
            tie_rod_inner: mirror(axle_spec.tie_rod_inner),
            rocker_pivot: [box_x, box_y, z_sign * box_z],
            damper_inner: [
                box_x + tmpl.damper_inner_offset[0],
                box_y + tmpl.damper_inner_offset[1],
                z_sign * (box_z + tmpl.damper_inner_offset[2]),
            ],
            diff_inner: [pose.hub_center.x + 0.06, 0.275, z_sign * 0.098],
            lower_ball_joint: mirror(axle_spec.lower_ball_joint),
            upper_ball_joint: mirror(axle_spec.upper_ball_joint),
            tie_rod_ball_joint: mirror(axle_spec.tie_rod_ball_joint),
            rod_outer_mount: mirror(axle_spec.rod_outer_mount),
            drive_outer_mount: [0.0, 0.0, -z_sign * 0.06],
            rocker_push_arm: tmpl.push_arm,
            rocker_damper_arm: tmpl.damper_arm,
            rocker_arb_arm: tmpl.arb_arm,
            rocker_base_angle_rad,
            rocker_gain_rad_per_m: tmpl.nominal_rocker_gain_rad_per_m,
            rest_hub_center: [
                pose.hub_center.x,
                pose.hub_center.y,
                z_sign * pose.hub_center.z,
            ],
            static_camber_rad: z_sign * pose.static_camber_deg * DEG,
            camber_shim_rad,
            static_toe_rad: z_sign * pose.static_toe_deg * DEG,
            rod_length,
            tie_rod_length,
        })
    };

    let corners = [
        build_corner("FL", true, -1)?,
        build_corner("FR", true, 1)?,
        build_corner("RL", false, -1)?,
        build_corner("RR", false, 1)?,
    ];

    let build_cartridge = |front: bool| -> CompiledInboardCartridgeV1 {
        let axle = if front { "front" } else { "rear" };
        let axle_spec = if front {
            &input.vehicle.front_suspension
        } else {
            &input.vehicle.rear_suspension
        };
        let tmpl = inboard_cartridge_template(front, axle_spec.cartridge.actuation_mode);
        let left_c = if front { &corners[0] } else { &corners[2] };
        let right_c = if front { &corners[1] } else { &corners[3] };
        let box_x = axle_spec.cartridge.box_x;
        let box_y = axle_spec.cartridge.box_y;
        let box_z = axle_spec.cartridge.box_z;
        let arb_bar_x = box_x + tmpl.arb_bar_offset_xy[0];
        let arb_bar_y = box_y + tmpl.arb_bar_offset_xy[1];
        let arb_arm_z = scalar::js_min(box_z, scalar::js_max(0.035, box_z - tmpl.arb_arm_inset));
        let arb_link_z_span = box_z - arb_arm_z;
        let (s_base, c_base) = scalar::sin_cos(left_c.rocker_base_angle_rad);
        let rocker_arb_tip_x = box_x + tmpl.arb_arm[0] * c_base - tmpl.arb_arm[1] * s_base;
        let rocker_arb_tip_y = box_y + tmpl.arb_arm[0] * s_base + tmpl.arb_arm[1] * c_base;
        let (s_arb, c_arb) = scalar::sin_cos(ARB_REST_ANGLE_RAD);
        let blade_tip_x = arb_bar_x + c_arb * tmpl.arb_arm_length;
        let blade_tip_y = arb_bar_y + s_arb * tmpl.arb_arm_length;
        let arb_planar_link_length =
            scalar::js_hypot2(rocker_arb_tip_x - blade_tip_x, rocker_arb_tip_y - blade_tip_y);
        let mid = |c: &CompiledCornerHardpointsV1| -> [Scalar; 3] {
            let (sb, cb) = scalar::sin_cos(c.rocker_base_angle_rad);
            let dam_x = c.rocker_damper_arm[0] * cb - c.rocker_damper_arm[1] * sb;
            let dam_y = c.rocker_damper_arm[0] * sb + c.rocker_damper_arm[1] * cb;
            [
                0.5 * (c.damper_inner[0] + c.rocker_pivot[0] + dam_x),
                0.5 * (c.damper_inner[1] + c.rocker_pivot[1] + dam_y),
                0.5 * (c.damper_inner[2] + c.rocker_pivot[2] + c.rocker_damper_arm[2]),
            ]
        };
        CompiledInboardCartridgeV1 {
            axle,
            actuation_mode: axle_spec.cartridge.actuation_mode,
            box_center: [box_x, box_y, 0.0],
            box_half_width_z: box_z,
            arb_bar_center: [arb_bar_x, arb_bar_y, 0.0],
            arb_arm_z,
            arb_arm_length: tmpl.arb_arm_length,
            arb_planar_link_length,
            arb_link_z_span,
            damper_midpoint_left: mid(left_c),
            damper_midpoint_right: mid(right_c),
        }
    };

    Ok(TrackGeometrySnapshot {
        dims,
        corners,
        cartridges: [build_cartridge(true), build_cartridge(false)],
        setup: TrackSetupRenderSnapshot::from_setup(&input.setup),
        slope_deg: input.boundary.slope_deg,
        bank_deg: input.boundary.bank_deg,
        input_snapshot: include_input_snapshot.then(|| input.clone()),
    })
}

#[derive(Clone, Debug, PartialEq)]
pub struct EpisodeTrackSpec {
    pub id: String,
    pub label: String,
    pub vehicle: VehicleSpecV1,
    pub setup: SetupV1,
}

#[derive(Clone, Debug)]
pub struct EpisodeSolveRequest {
    pub episode_epoch: u64,
    pub tracks: Vec<EpisodeTrackSpec>,
    pub boundary: BoundaryConditionV1,
    pub excitation: Option<ExcitationFunctionsV1>,
    pub driver: DriverSpecV1,
    pub step_hz: u32,
    pub seed: u64,
    pub chunk_samples: usize,
}

#[derive(Clone, Debug)]
pub struct EpisodeTrackResult {
    pub id: String,
    pub label: String,
    pub sample_count: usize,
    pub termination_kind: EpisodeTerminationKind,
    pub settling_time_s: Option<Scalar>,
    pub active_excitation_duration_s: Scalar,
    pub total_duration_s: Scalar,
    pub truncated_distance_m: Option<Scalar>,
    pub diverged_at_sample: Option<usize>,
    pub failure_reason: Option<String>,
    pub departure_reason: Option<String>,
    pub input_hash: Option<String>,
    pub initial_trim: Option<TrimResult>,
    pub geometry_snapshot: TrackGeometrySnapshot,
    pub static_features_json: Option<String>,
    pub summary: Option<ManeuverSummary>,
    pub frames_f64: Vec<f64>,
    pub telemetry_f64: Vec<f64>,
}

#[derive(Clone, Debug)]
pub struct EpisodeBundle {
    pub episode_epoch: u64,
    pub mode: EpisodeMode,
    pub source_kind: EpisodeSourceKind,
    pub step_hz: u32,
    pub sample_hz: u32,
    pub seed: u64,
    pub app_version: String,
    pub protocol_version: u32,
    pub tracks: Vec<EpisodeTrackResult>,
}

impl EpisodeBundle {
    #[must_use]
    pub fn any_diverged(&self) -> bool {
        self.tracks.iter().any(|t| t.diverged_at_sample.is_some())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EpisodeStepChunk {
    pub start_sample_index: usize,
    pub chunk_sample_count: usize,
    pub solved_sample_count: usize,
    pub total_sample_count: usize,
    pub done: bool,
    pub diverged: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct EpisodeJobStep {
    pub episode_epoch: u64,
    pub track_index: usize,
    pub track_id: String,
    pub start_sample_index: usize,
    pub chunk_sample_count: usize,
    pub solved_sample_count: usize,
    pub total_sample_count: usize,
    pub progress: Scalar,
    pub done: bool,
    pub diverged: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EpisodeError {
    pub code: &'static str,
    pub message: String,
}

impl EpisodeError {
    #[cold]
    #[inline(never)]
    pub fn bad_config(message: impl Into<String>) -> Self {
        Self {
            code: "E_BAD_CONFIG",
            message: message.into(),
        }
    }

    #[cold]
    #[inline(never)]
    pub fn bad_message(message: impl Into<String>) -> Self {
        Self {
            code: "E_BAD_MESSAGE",
            message: message.into(),
        }
    }

    #[cold]
    #[inline(never)]
    pub fn infeasible(message: impl Into<String>) -> Self {
        Self {
            code: "E_INFEASIBLE",
            message: message.into(),
        }
    }

    #[cold]
    #[inline(never)]
    pub fn replay_incompatible(message: impl Into<String>) -> Self {
        Self {
            code: "E_REPLAY_INCOMPATIBLE",
            message: message.into(),
        }
    }

    #[cold]
    #[inline(never)]
    pub fn unsupported(message: impl Into<String>) -> Self {
        Self {
            code: "E_UNSUPPORTED",
            message: message.into(),
        }
    }
}

fn validate_episode_request(req: &EpisodeSolveRequest) -> Result<(), EpisodeError> {
    if req.episode_epoch > MAX_SAFE_INTEGER {
        return Err(EpisodeError::bad_config(
            "episodeEpoch must be an ECMAScript safe non-negative integer",
        ));
    }
    if req.tracks.is_empty() || req.tracks.len() > EPISODE_BUNDLE_MAX_TRACKS {
        return Err(EpisodeError::bad_config(
            "episodeSolve requires between 1 and 4 tracks",
        ));
    }
    for (idx, track) in req.tracks.iter().enumerate() {
        if track.id.is_empty() {
            return Err(EpisodeError::bad_config(
                "episodeSolve track id must be non-empty",
            ));
        }
        if req.tracks[..idx].iter().any(|prev| prev.id == track.id) {
            return Err(EpisodeError::bad_config(
                "episodeSolve track ids must be unique",
            ));
        }
    }
    if !matches!(req.step_hz, 500 | 1000 | 2000) {
        return Err(EpisodeError::bad_config(
            "stepHz must be 500, 1000, or 2000",
        ));
    }
    if req.seed > MAX_SAFE_SEED {
        return Err(EpisodeError::bad_config(
            "seed must be an integer in [0, 2^53-1]",
        ));
    }
    if req.chunk_samples == 0 || req.chunk_samples > EPISODE_BUNDLE_MAX_SAMPLES {
        return Err(EpisodeError::bad_config(
            "chunkSamples must be within [1, 6001]",
        ));
    }
    if let Some(exc) = &req.excitation {
        if !exc.is_valid() {
            return Err(EpisodeError::bad_config(
                "episodeSolve excitation failed L1 validation",
            ));
        }
    }
    Ok(())
}

fn validate_track_feasibility(
    input: &PhysicsInputV1,
    track_id: &str,
) -> Result<(), EpisodeError> {
    let (feasible, violations) = evaluate_feasibility_only(input);
    if !feasible {
        let detail = violations.first().map_or_else(
            || String::from("configuration failed feasibility checks"),
            |v| format!("{}: {}", v.id, v.message),
        );
        return Err(EpisodeError::infeasible(format!(
            "track `{track_id}` is physically infeasible ({detail})"
        )));
    }
    Ok(())
}

#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
fn serialize_static_features_json(sim: &Sim) -> String {
    let mut w = JsonWriter::with_capacity(2048);
    write_static_features_json(&mut w, sim);
    w.finish()
}

#[derive(Clone, Copy, Debug)]
struct DwellPrevSample {
    loads: [Scalar; 4],
    beta_rad: Scalar,
    omega_body: [Scalar; 3],
    kappa: [Scalar; 4],
    sigma_y: [Scalar; 4],
}

#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct EndogenousDetector {
    prev: Option<DwellPrevSample>,
    dwell_streak: usize,
    spin_streak: usize,
    airborne_streak: usize,
    attitude_streak: usize,
    departed_at_sample: Option<usize>,
    departure_reason: Option<&'static str>,
    settled_at_sample: Option<usize>,
}

impl EndogenousDetector {
    pub(crate) const fn departure_reason(&self) -> Option<&'static str> {
        self.departure_reason
    }

    pub(crate) fn check_sample(
        &mut self,
        sample_idx: usize,
        sim: &Sim,
        eval: &Evaluation,
        t_exc_s: Scalar,
        initial_speed_kph: Scalar,
        truncated_by_stop: bool,
    ) -> Option<(EpisodeTerminationKind, Option<Scalar>)> {
        let dt_s = 1.0 / f64::from(EPISODE_BUNDLE_SAMPLE_HZ);
        let t_s = sample_idx as Scalar * dt_s;
        let speed_ms = scalar::js_hypot2(sim.state.velocity.x, sim.state.velocity.z);
        let speed_kph = speed_ms * 3.6;
        let beta_deg = compute_sideslip_deg(eval);
        let beta_rad = beta_deg * DEG;
        let pitch_deg = eval.euler.y * RAD;
        let roll_deg = eval.euler.z * RAD;
        let all_airborne = eval.corners.iter().all(|c| c.force <= 1.0);

        if speed_kph > 15.0 && beta_deg.abs() > 60.0 {
            self.spin_streak += 1;
        } else {
            self.spin_streak = 0;
        }
        if all_airborne {
            self.airborne_streak += 1;
        } else {
            self.airborne_streak = 0;
        }
        if pitch_deg.abs() > 45.0 || roll_deg.abs() > 45.0 {
            self.attitude_streak += 1;
        } else {
            self.attitude_streak = 0;
        }

        if self.departed_at_sample.is_none() {
            let reason = if self.spin_streak >= 3 {
                Some("spin")
            } else if self.airborne_streak >= 10 {
                Some("airborne")
            } else if self.attitude_streak >= 3 {
                Some("attitude")
            } else if sim.flags.boundary {
                Some("boundary")
            } else {
                None
            };
            if let Some(reason) = reason {
                self.departed_at_sample = Some(sample_idx);
                self.departure_reason = Some(reason);
            }
        }

        let cur = DwellPrevSample {
            loads: [
                eval.corners[0].force,
                eval.corners[1].force,
                eval.corners[2].force,
                eval.corners[3].force,
            ],
            beta_rad,
            omega_body: [
                sim.state.omega_body.x,
                sim.state.omega_body.y,
                sim.state.omega_body.z,
            ],
            kappa: sim.tire_state.kappa,
            sigma_y: sim.tire_state.sigma_y,
        };

        let mut outcome: Option<(EpisodeTerminationKind, Option<Scalar>)> = None;

        if let Some(dep_idx) = self.departed_at_sample {
            if sample_idx >= dep_idx + DEPARTURE_OBSERVATION_SAMPLES {
                outcome = Some((EpisodeTerminationKind::DepartedCutoff, None));
            }
        } else if t_s - dt_s >= t_exc_s - 1e-9 {
            if let Some(prev) = self.prev {
                let mut max_corner_vel = 0.0;
                for c in &eval.corners {
                    max_corner_vel = scalar::js_max(max_corner_vel, c.corner_rel_vel_y.abs());
                }

                let df_aero_dt = if eval.aero.downforce_n > 1.0 && speed_ms > 5.0 {
                    let (sin_beta, cos_beta) = scalar::sin_cos(beta_rad);
                    let a_tan_ms2 =
                        (eval.accel_long_g * cos_beta + eval.accel_lat_g * sin_beta) * GRAVITY;
                    2.0 * eval.aero.downforce_n * (a_tan_ms2 / speed_ms)
                } else {
                    0.0
                };
                let aero_f = scalar::clamp(eval.aero.aero_balance_pct / 100.0, 0.1, 0.9);
                let secular_rate = [
                    0.5 * df_aero_dt * aero_f,
                    0.5 * df_aero_dt * aero_f,
                    0.5 * df_aero_dt * (1.0 - aero_f),
                    0.5 * df_aero_dt * (1.0 - aero_f),
                ];

                let mut max_load_rate = 0.0;
                for (i, &secular) in secular_rate.iter().enumerate() {
                    let raw_rate = (cur.loads[i] - prev.loads[i]) / dt_s;
                    let osc_rate = (raw_rate - secular).abs();
                    max_load_rate = scalar::js_max(max_load_rate, osc_rate);
                }

                let (sin_phi, cos_phi) = scalar::sin_cos(eval.euler.z);
                let (sin_theta, cos_theta) = scalar::sin_cos(eval.euler.y);
                let omega_pitch =
                    (sin_phi * sim.state.omega_body.y + cos_phi * sim.state.omega_body.z).abs();
                let omega_roll = if cos_theta.abs() > 1e-3 {
                    let cos_theta_psi_dot =
                        cos_phi * sim.state.omega_body.y - sin_phi * sim.state.omega_body.z;
                    (sim.state.omega_body.x - (sin_theta / cos_theta) * cos_theta_psi_dot).abs()
                } else {
                    sim.state.omega_body.x.abs()
                };
                let beta_dot = if speed_ms > 1.0 {
                    ((cur.beta_rad - prev.beta_rad) / dt_s).abs()
                } else {
                    0.0
                };
                let d_ox = (cur.omega_body[0] - prev.omega_body[0]) / dt_s;
                let d_oy = (cur.omega_body[1] - prev.omega_body[1]) / dt_s;
                let d_oz = (cur.omega_body[2] - prev.omega_body[2]) / dt_s;
                let omega_dot_norm = scalar::js_hypot3(d_ox, d_oy, d_oz);

                let mut max_slip_dot = 0.0;
                for i in 0..4 {
                    let dk = ((cur.kappa[i] - prev.kappa[i]) / dt_s).abs();
                    let ds = ((cur.sigma_y[i] - prev.sigma_y[i]) / dt_s).abs();
                    max_slip_dot = scalar::js_max(max_slip_dot, scalar::js_max(dk, ds));
                }

                let quasi_steady = max_corner_vel <= 0.015
                    && max_load_rate <= 180.0
                    && omega_pitch <= 0.02
                    && omega_roll <= 0.02
                    && beta_dot <= 0.03
                    && omega_dot_norm <= 0.25
                    && max_slip_dot <= 0.12;

                if quasi_steady {
                    self.dwell_streak += 1;
                    if self.dwell_streak >= DWELL_HOLD_SAMPLES {
                        self.settled_at_sample = Some(sample_idx);
                        let settling_s = scalar::js_max(0.0, t_s - t_exc_s);
                        let stopped =
                            truncated_by_stop || (initial_speed_kph > 5.0 && speed_kph < 0.5);
                        let kind = if stopped {
                            EpisodeTerminationKind::StoppedAndSettled
                        } else {
                            EpisodeTerminationKind::Settled
                        };
                        outcome = Some((kind, Some(settling_s)));
                    }
                } else {
                    self.dwell_streak = 0;
                }
            }
        }

        self.prev = Some(cur);

        if outcome.is_none() {
            if sample_idx + 1 >= EPISODE_BUNDLE_MAX_SAMPLES || t_s >= GLOBAL_MAX_DURATION_S - 1e-9 {
                outcome = Some((EpisodeTerminationKind::GlobalTimeCap, None));
            } else if t_s >= t_exc_s + MAX_DECAY_TAIL_S - 1e-9 {
                outcome = Some((EpisodeTerminationKind::UnsettledTailCap, None));
            }
        }

        outcome
    }
}

pub struct EpisodeStepper {
    id: String,
    label: String,
    mode: EpisodeMode,
    sim: Box<Sim>,
    driver: DriverRegulator,
    eval: Box<Evaluation>,
    dt: Scalar,
    substeps_per_sample: usize,
    estimated_max_samples: usize,
    align_target_samples: Option<usize>,
    solved_samples: usize,
    active_excitation_duration_s: Scalar,
    initial_speed_kph: Scalar,
    truncated_by_stop: bool,
    truncated_distance_m: Option<Scalar>,
    termination_kind: EpisodeTerminationKind,
    settling_time_s: Option<Scalar>,
    detector: EndogenousDetector,
    diverged_at_sample: Option<usize>,
    failure_reason: Option<String>,
    done: bool,
    input_hash: Option<String>,
    initial_trim: Option<TrimResult>,
    geometry_snapshot: TrackGeometrySnapshot,
    static_features_json: Option<String>,
    frames_f64: Vec<f64>,
    telemetry_f64: Vec<f64>,
    brake_states: Vec<(bool, bool)>,
}

impl EpisodeStepper {
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn new(
        track: &EpisodeTrackSpec,
        boundary: BoundaryConditionV1,
        excitation: Option<&ExcitationFunctionsV1>,
        mode: EpisodeMode,
        step_hz: u32,
        include_input_snapshot: bool,
    ) -> Result<Self, EpisodeError> {
        Self::new_with_driver_and_seed(
            track,
            boundary,
            excitation,
            DriverSpecV1::f1_2026_default(),
            mode,
            step_hz,
            0,
            include_input_snapshot,
        )
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn new_with_driver(
        track: &EpisodeTrackSpec,
        boundary: BoundaryConditionV1,
        excitation: Option<&ExcitationFunctionsV1>,
        driver_spec: DriverSpecV1,
        mode: EpisodeMode,
        step_hz: u32,
        include_input_snapshot: bool,
    ) -> Result<Self, EpisodeError> {
        Self::new_with_driver_and_seed(
            track,
            boundary,
            excitation,
            driver_spec,
            mode,
            step_hz,
            0,
            include_input_snapshot,
        )
    }

    #[allow(clippy::too_many_arguments)]
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn new_with_driver_and_seed(
        track: &EpisodeTrackSpec,
        boundary: BoundaryConditionV1,
        excitation: Option<&ExcitationFunctionsV1>,
        driver_spec: DriverSpecV1,
        mode: EpisodeMode,
        step_hz: u32,
        seed: u64,
        include_input_snapshot: bool,
    ) -> Result<Self, EpisodeError> {
        let input = PhysicsInputV1 {
            vehicle: track.vehicle,
            setup: track.setup,
            boundary: boundary.normalized(),
            excitation: if mode == EpisodeMode::Dynamic {
                excitation.cloned()
            } else {
                None
            },
            driver: driver_spec,
        };
        let input_hash = physics_input_hash_hex(&input, step_hz, seed).ok();
        let geometry_snapshot = compile_track_geometry_snapshot(&input, include_input_snapshot)?;
        let sim = Box::new(Sim::new(input));
        let initial_trim = Some(sim.trim_result.unwrap_or_else(|| {
            compute_trim(&TrimInput::new(&sim.reference.input).with_reference(&sim.reference))
        }));
        let driver = DriverRegulator::from_sim(&sim, driver_spec.to_regulator_mode());

        #[cfg(feature = "wire")]
        let static_features_json = Some(serialize_static_features_json(&sim));
        #[cfg(not(feature = "wire"))]
        let static_features_json: Option<String> = None;

        let (active_excitation_duration_s, estimated_max_samples, truncated_by_stop, truncated_distance_m) =
            match mode {
                EpisodeMode::SteadyTrim => (0.0, 1_usize, false, None),
                EpisodeMode::Dynamic => {
                    let (raw_active, truncated, trunc_dist) = if let Some(prog) = &sim.program {
                        let truncated = prog.truncated_by_stop();
                        let trunc_dist = prog.distance_map.as_ref().and_then(|m| {
                            if m.is_truncated() {
                                Some(scalar::js_max(0.0, m.total_distance_m))
                            } else {
                                None
                            }
                        });
                        (
                            scalar::clamp(prog.active_duration_s, 0.0, GLOBAL_MAX_DURATION_S),
                            truncated,
                            trunc_dist,
                        )
                    } else {
                        (0.0, false, None)
                    };
                    let max_t = scalar::js_min(GLOBAL_MAX_DURATION_S, raw_active + MAX_DECAY_TAIL_S);
                    let est = ((max_t * f64::from(EPISODE_BUNDLE_SAMPLE_HZ) + 0.5) as usize + 1)
                        .clamp(2, EPISODE_BUNDLE_MAX_SAMPLES);
                    (raw_active, est, truncated, trunc_dist)
                }
            };

        let initial_cap = estimated_max_samples.min(1024);
        Ok(Self {
            id: track.id.clone(),
            label: track.label.clone(),
            mode,
            sim,
            driver,
            eval: Box::new(Evaluation::default()),
            dt: 1.0 / f64::from(step_hz),
            substeps_per_sample: (step_hz / EPISODE_BUNDLE_SAMPLE_HZ) as usize,
            estimated_max_samples,
            align_target_samples: None,
            solved_samples: 0,
            active_excitation_duration_s,
            initial_speed_kph: boundary.normalized().speed_kph,
            truncated_by_stop,
            truncated_distance_m,
            termination_kind: if mode == EpisodeMode::SteadyTrim {
                EpisodeTerminationKind::SteadyPoint
            } else {
                EpisodeTerminationKind::Settled
            },
            settling_time_s: None,
            detector: EndogenousDetector::default(),
            diverged_at_sample: None,
            failure_reason: None,
            done: false,
            input_hash,
            initial_trim,
            geometry_snapshot,
            static_features_json,
            frames_f64: Vec::with_capacity(initial_cap * FRAME_PAIR_SCALAR_COUNT),
            telemetry_f64: Vec::with_capacity(initial_cap * TELEMETRY_SAMPLE_SCALAR_COUNT),
            brake_states: Vec::with_capacity(initial_cap),
        })
    }

    #[must_use]
    pub const fn estimated_max_samples(&self) -> usize {
        self.estimated_max_samples
    }

    #[must_use]
    pub const fn solved_samples(&self) -> usize {
        self.solved_samples
    }

    #[must_use]
    pub const fn is_done(&self) -> bool {
        self.done
    }

    #[must_use]
    pub const fn is_diverged(&self) -> bool {
        self.diverged_at_sample.is_some()
    }

    #[must_use]
    pub const fn termination_kind(&self) -> EpisodeTerminationKind {
        self.termination_kind
    }

    #[must_use]
    pub fn track_id(&self) -> &str {
        &self.id
    }

    #[must_use]
    pub fn frames_slice(&self, start_sample: usize, count: usize) -> &[f64] {
        let start = start_sample * FRAME_PAIR_SCALAR_COUNT;
        let end = (start_sample + count) * FRAME_PAIR_SCALAR_COUNT;
        &self.frames_f64[start..end]
    }

    #[must_use]
    pub fn telemetry_slice(&self, start_sample: usize, count: usize) -> &[f64] {
        let start = start_sample * TELEMETRY_SAMPLE_SCALAR_COUNT;
        let end = (start_sample + count) * TELEMETRY_SAMPLE_SCALAR_COUNT;
        &self.telemetry_f64[start..end]
    }

    pub(crate) fn needs_alignment_extension(&self, target_samples: usize) -> bool {
        let capped = target_samples.min(EPISODE_BUNDLE_MAX_SAMPLES);
        self.mode == EpisodeMode::Dynamic
            && !self.is_diverged()
            && self.termination_kind != EpisodeTerminationKind::DepartedCutoff
            && self.solved_samples < capped
    }

    pub(crate) fn begin_alignment_extension(&mut self, target_samples: usize) -> bool {
        let capped = target_samples.min(EPISODE_BUNDLE_MAX_SAMPLES);
        if !self.needs_alignment_extension(capped) {
            return false;
        }
        self.align_target_samples = Some(capped);
        self.done = false;
        true
    }

    pub fn extend_to_aligned_samples(&mut self, target_samples: usize) {
        let _ = self.extend_to_aligned_samples_cancellable(target_samples, None);
    }

    pub fn extend_to_aligned_samples_cancellable(
        &mut self,
        target_samples: usize,
        cancel: Option<&AtomicBool>,
    ) -> bool {
        if !self.begin_alignment_extension(target_samples) {
            return true;
        }
        while !self.done {
            if cancel.is_some_and(|c| c.load(Ordering::Acquire)) {
                return false;
            }
            let _ = self.step_samples(DEFAULT_EPISODE_CHUNK_SAMPLES);
        }
        true
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn step_samples(&mut self, chunk_samples: usize) -> EpisodeStepChunk {
        let start_sample_index = self.solved_samples;
        let display_total = self
            .align_target_samples
            .unwrap_or(self.estimated_max_samples)
            .max(self.solved_samples);
        if self.done || chunk_samples == 0 {
            return EpisodeStepChunk {
                start_sample_index,
                chunk_sample_count: 0,
                solved_sample_count: self.solved_samples,
                total_sample_count: display_total,
                done: self.done,
                diverged: self.diverged_at_sample.is_some(),
            };
        }

        let hard_cap = self
            .align_target_samples
            .unwrap_or(EPISODE_BUNDLE_MAX_SAMPLES)
            .min(EPISODE_BUNDLE_MAX_SAMPLES);
        let remaining = hard_cap.saturating_sub(self.solved_samples);
        let to_run = chunk_samples.min(remaining);
        let mut frame_buf = [0.0_f64; FRAME_PAIR_SCALAR_COUNT];
        let mut tel_buf = [0.0_f64; TELEMETRY_SAMPLE_SCALAR_COUNT];

        for _ in 0..to_run {
            let sample_idx = self.solved_samples;
            if sample_idx == 0 {
                if !self.sim.flags.finite || self.sim.solver_failed {
                    self.record_divergence(sample_idx);
                    break;
                }
                self.sim
                    .capture_committed_with_dt_into(self.dt, &mut self.eval);
                if !self.sim.flags.finite || self.sim.solver_failed {
                    self.record_divergence(sample_idx);
                    break;
                }
            } else {
                let mut diverged = false;
                for _ in 0..self.substeps_per_sample {
                    let _ = self.driver.step(&mut self.sim, self.dt, &mut self.eval);
                    if !self.sim.flags.finite || self.sim.solver_failed {
                        diverged = true;
                        break;
                    }
                }
                if diverged {
                    self.record_divergence(sample_idx);
                    break;
                }
                self.sim
                    .capture_committed_with_dt_into(self.dt, &mut self.eval);
                if !self.sim.flags.finite || self.sim.solver_failed {
                    self.record_divergence(sample_idx);
                    break;
                }
            }

            let frame_seq = (sample_idx + 1) as u64;
            write_frame_pair_words_into(
                &self.sim,
                &self.eval,
                frame_seq,
                RevisionToken::default(),
                false,
                &mut frame_buf,
            );
            write_telemetry_sample_with_driver_into(
                &self.sim,
                &self.eval,
                self.driver.telemetry_sample(),
                frame_seq,
                0,
                &mut tel_buf,
            );
            self.frames_f64.extend_from_slice(&frame_buf);
            self.telemetry_f64.extend_from_slice(&tel_buf);
            self.brake_states
                .push(active_brake_state(&self.sim, &self.eval));
            self.solved_samples += 1;

            if self.mode == EpisodeMode::SteadyTrim {
                self.termination_kind = EpisodeTerminationKind::SteadyPoint;
                self.settling_time_s = None;
                self.done = true;
                break;
            }

            if let Some(target) = self.align_target_samples {
                if let Some((EpisodeTerminationKind::DepartedCutoff, _)) =
                    self.detector.check_sample(
                        sample_idx,
                        &self.sim,
                        &self.eval,
                        self.active_excitation_duration_s,
                        self.initial_speed_kph,
                        self.truncated_by_stop,
                    )
                {
                    self.termination_kind = EpisodeTerminationKind::DepartedCutoff;
                    self.settling_time_s = None;
                    self.done = true;
                    break;
                }
                if self.solved_samples >= target {
                    self.done = true;
                    break;
                }
            } else if let Some((kind, settling_s)) = self.detector.check_sample(
                sample_idx,
                &self.sim,
                &self.eval,
                self.active_excitation_duration_s,
                self.initial_speed_kph,
                self.truncated_by_stop,
            ) {
                self.termination_kind = kind;
                self.settling_time_s = settling_s;
                self.done = true;
                break;
            }
        }

        if self.solved_samples >= hard_cap && !self.done {
            if self.align_target_samples.is_none() {
                self.termination_kind = EpisodeTerminationKind::GlobalTimeCap;
                self.settling_time_s = None;
            }
            self.done = true;
        }

        let total_out = if self.done {
            self.solved_samples
        } else {
            self.align_target_samples
                .unwrap_or(self.estimated_max_samples)
                .max(self.solved_samples)
        };

        EpisodeStepChunk {
            start_sample_index,
            chunk_sample_count: self.solved_samples - start_sample_index,
            solved_sample_count: self.solved_samples,
            total_sample_count: total_out,
            done: self.done,
            diverged: self.diverged_at_sample.is_some(),
        }
    }

    #[cold]
    #[inline(never)]
    fn record_divergence(&mut self, sample_idx: usize) {
        let reason = if !self.sim.flags.finite {
            "non-finite simulation state"
        } else {
            "suspension kinematics solver failed"
        };
        self.diverged_at_sample = Some(sample_idx);
        self.failure_reason = Some(String::from(reason));
        self.termination_kind = EpisodeTerminationKind::Diverged;
        self.settling_time_s = None;
        self.done = true;
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    #[must_use]
    pub fn finish(mut self) -> EpisodeTrackResult {
        while !self.done {
            let _ = self.step_samples(DEFAULT_EPISODE_CHUNK_SAMPLES);
        }
        let sample_count = self.solved_samples;
        let total_duration_s = if self.mode == EpisodeMode::SteadyTrim || sample_count <= 1 {
            0.0
        } else {
            (sample_count - 1) as f64 / f64::from(EPISODE_BUNDLE_SAMPLE_HZ)
        };
        let active_excitation_duration_s = if self.mode == EpisodeMode::SteadyTrim {
            0.0
        } else {
            scalar::clamp(self.active_excitation_duration_s, 0.0, total_duration_s)
        };
        let summary = if sample_count > 0 {
            compute_maneuver_summary_with_brake_states(
                &self.telemetry_f64,
                if self.mode == EpisodeMode::Dynamic {
                    Some(active_excitation_duration_s)
                } else {
                    None
                },
                Some(&self.brake_states),
            )
        } else {
            None
        };

        let departure_reason = summary
            .as_ref()
            .and_then(|s| {
                if s.departure.kind != DepartureKind::None && !s.departure.reason.is_empty() {
                    Some(s.departure.reason.clone())
                } else {
                    None
                }
            })
            .or_else(|| {
                if self.termination_kind == EpisodeTerminationKind::DepartedCutoff {
                    self.detector.departure_reason().map(String::from)
                } else {
                    None
                }
            });

        EpisodeTrackResult {
            id: self.id,
            label: self.label,
            sample_count,
            termination_kind: self.termination_kind,
            settling_time_s: self.settling_time_s,
            active_excitation_duration_s,
            total_duration_s,
            truncated_distance_m: self.truncated_distance_m,
            diverged_at_sample: self.diverged_at_sample,
            failure_reason: self.failure_reason,
            departure_reason,
            input_hash: self.input_hash,
            initial_trim: self.initial_trim,
            geometry_snapshot: self.geometry_snapshot,
            static_features_json: self.static_features_json,
            summary,
            frames_f64: self.frames_f64,
            telemetry_f64: self.telemetry_f64,
        }
    }
}

pub struct EpisodeJob {
    episode_epoch: u64,
    mode: EpisodeMode,
    step_hz: u32,
    seed: u64,
    boundary: BoundaryConditionV1,
    excitation: Option<ExcitationFunctionsV1>,
    driver: DriverSpecV1,
    track_specs: Vec<EpisodeTrackSpec>,
    current_track_index: usize,
    active_stepper: Option<EpisodeStepper>,
    finished_steppers: Vec<EpisodeStepper>,
    align_target_samples: Option<usize>,
    align_track_index: usize,
    align_initial_remaining: usize,
    align_completed_samples: usize,
    any_diverged: bool,
    done: bool,
}

impl EpisodeJob {
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn new(request: EpisodeSolveRequest) -> Result<Self, EpisodeError> {
        validate_episode_request(&request)?;
        let mode = if has_active_excitation(request.excitation.as_ref()) {
            EpisodeMode::Dynamic
        } else {
            EpisodeMode::SteadyTrim
        };
        let track_count = request.tracks.len();
        let normalized_boundary = request.boundary.normalized();
        for track in &request.tracks {
            let probe = PhysicsInputV1 {
                vehicle: track.vehicle,
                setup: track.setup,
                boundary: normalized_boundary,
                excitation: None,
                driver: request.driver,
            };
            validate_track_feasibility(&probe, &track.id)?;
            let _ = compile_track_geometry_snapshot(&probe, false)?;
        }
        Ok(Self {
            episode_epoch: request.episode_epoch,
            mode,
            step_hz: request.step_hz,
            seed: request.seed,
            boundary: normalized_boundary,
            excitation: request.excitation,
            driver: request.driver,
            track_specs: request.tracks,
            current_track_index: 0,
            active_stepper: None,
            finished_steppers: Vec::with_capacity(track_count),
            align_target_samples: None,
            align_track_index: 0,
            align_initial_remaining: 0,
            align_completed_samples: 0,
            any_diverged: false,
            done: false,
        })
    }

    #[must_use]
    pub const fn episode_epoch(&self) -> u64 {
        self.episode_epoch
    }

    #[must_use]
    pub const fn mode(&self) -> EpisodeMode {
        self.mode
    }

    #[must_use]
    pub const fn is_done(&self) -> bool {
        self.done
    }

    #[must_use]
    pub const fn any_diverged(&self) -> bool {
        self.any_diverged
    }

    fn finished_step(&self, total_tracks: usize) -> EpisodeJobStep {
        let last_idx = total_tracks.saturating_sub(1);
        let (last_id, last_solved) = self
            .finished_steppers
            .last()
            .map_or((String::new(), 0), |s| (String::from(s.track_id()), s.solved_samples()));
        EpisodeJobStep {
            episode_epoch: self.episode_epoch,
            track_index: last_idx,
            track_id: last_id,
            start_sample_index: last_solved,
            chunk_sample_count: 0,
            solved_sample_count: last_solved,
            total_sample_count: last_solved.max(1),
            progress: 1.0,
            done: true,
            diverged: self.any_diverged,
        }
    }

    fn enter_alignment_phase_or_finish(&mut self, total_tracks: usize) {
        if total_tracks < 2 || self.mode != EpisodeMode::Dynamic {
            self.done = true;
            return;
        }
        let max_samples = self
            .finished_steppers
            .iter()
            .filter(|s| !s.is_diverged())
            .map(EpisodeStepper::solved_samples)
            .max()
            .unwrap_or(0)
            .min(EPISODE_BUNDLE_MAX_SAMPLES);
        if max_samples <= 1 {
            self.done = true;
            return;
        }
        let Some(first_idx) = self
            .finished_steppers
            .iter()
            .position(|s| s.needs_alignment_extension(max_samples))
        else {
            self.done = true;
            return;
        };
        let total_remaining: usize = self
            .finished_steppers
            .iter()
            .filter(|s| s.needs_alignment_extension(max_samples))
            .map(|s| max_samples - s.solved_samples())
            .sum();
        self.align_target_samples = Some(max_samples);
        self.align_track_index = first_idx;
        self.align_initial_remaining = total_remaining.max(1);
        self.align_completed_samples = 0;
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn step_chunk_with<F>(&mut self, max_samples: usize, mut on_slices: F) -> EpisodeJobStep
    where
        F: FnMut(&[f64], &[f64]),
    {
        let total_tracks = self.track_specs.len();
        if self.done {
            return self.finished_step(total_tracks);
        }

        if self.current_track_index >= total_tracks {
            let Some(target) = self.align_target_samples else {
                self.done = true;
                return self.finished_step(total_tracks);
            };
            while self.align_track_index < self.finished_steppers.len()
                && !self.finished_steppers[self.align_track_index]
                    .needs_alignment_extension(target)
            {
                self.align_track_index += 1;
            }
            if self.align_track_index >= self.finished_steppers.len() {
                self.done = true;
                return self.finished_step(total_tracks);
            }

            let track_index = self.align_track_index;
            let stepper = &mut self.finished_steppers[track_index];
            if stepper.align_target_samples != Some(target) {
                let _ = stepper.begin_alignment_extension(target);
            }
            let track_id = String::from(stepper.track_id());
            let chunk = stepper.step_samples(max_samples);
            if chunk.chunk_sample_count > 0 {
                let frames = stepper.frames_slice(chunk.start_sample_index, chunk.chunk_sample_count);
                let telemetry =
                    stepper.telemetry_slice(chunk.start_sample_index, chunk.chunk_sample_count);
                on_slices(frames, telemetry);
            }
            if chunk.diverged {
                self.any_diverged = true;
            }
            self.align_completed_samples = self
                .align_completed_samples
                .saturating_add(chunk.chunk_sample_count);

            if chunk.done {
                self.align_track_index += 1;
                while self.align_track_index < self.finished_steppers.len()
                    && !self.finished_steppers[self.align_track_index]
                        .needs_alignment_extension(target)
                {
                    self.align_track_index += 1;
                }
                if self.align_track_index >= self.finished_steppers.len() {
                    self.done = true;
                }
            }

            let align_progress = scalar::clamp(
                self.align_completed_samples as Scalar / self.align_initial_remaining.max(1) as Scalar,
                0.0,
                1.0,
            );
            let progress = if self.done {
                1.0
            } else {
                scalar::clamp(0.9 + 0.1 * align_progress, 0.9, 0.999)
            };

            return EpisodeJobStep {
                episode_epoch: self.episode_epoch,
                track_index,
                track_id,
                start_sample_index: chunk.start_sample_index,
                chunk_sample_count: chunk.chunk_sample_count,
                solved_sample_count: chunk.solved_sample_count,
                total_sample_count: chunk.total_sample_count,
                progress,
                done: self.done,
                diverged: chunk.diverged,
            };
        }

        let track_index = self.current_track_index;
        if self.active_stepper.is_none() {
            let spec = &self.track_specs[track_index];
            let stepper = EpisodeStepper::new_with_driver_and_seed(
                spec,
                self.boundary,
                self.excitation.as_ref(),
                self.driver,
                self.mode,
                self.step_hz,
                self.seed,
                true,
            )
            .expect("track geometry validated in EpisodeJob::new");
            self.active_stepper = Some(stepper);
        }

        let stepper = self
            .active_stepper
            .as_mut()
            .expect("active_stepper initialized");
        let track_id = String::from(stepper.track_id());
        let chunk = stepper.step_samples(max_samples);
        if chunk.chunk_sample_count > 0 {
            let frames = stepper.frames_slice(chunk.start_sample_index, chunk.chunk_sample_count);
            let telemetry =
                stepper.telemetry_slice(chunk.start_sample_index, chunk.chunk_sample_count);
            on_slices(frames, telemetry);
        }
        if chunk.diverged {
            self.any_diverged = true;
        }

        let track_progress = if chunk.done {
            1.0
        } else {
            scalar::clamp(
                chunk.solved_sample_count as Scalar / chunk.total_sample_count.max(1) as Scalar,
                0.0,
                1.0,
            )
        };
        let overall_progress = scalar::clamp(
            (track_index as Scalar + track_progress) / total_tracks as Scalar,
            0.0,
            1.0,
        );

        if chunk.done {
            let finished = self
                .active_stepper
                .take()
                .expect("active_stepper present on done");
            self.finished_steppers.push(finished);
            self.current_track_index += 1;
            if self.current_track_index >= total_tracks {
                self.enter_alignment_phase_or_finish(total_tracks);
            }
        }

        let progress = if self.done {
            1.0
        } else if total_tracks >= 2 && self.mode == EpisodeMode::Dynamic {
            overall_progress * 0.9
        } else {
            overall_progress
        };

        EpisodeJobStep {
            episode_epoch: self.episode_epoch,
            track_index,
            track_id,
            start_sample_index: chunk.start_sample_index,
            chunk_sample_count: chunk.chunk_sample_count,
            solved_sample_count: chunk.solved_sample_count,
            total_sample_count: chunk.total_sample_count,
            progress,
            done: self.done,
            diverged: chunk.diverged,
        }
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    #[must_use]
    pub fn finish(mut self) -> EpisodeBundle {
        while !self.done {
            let _ = self.step_chunk_with(DEFAULT_EPISODE_CHUNK_SAMPLES, |_, _| {});
        }
        let tracks = self
            .finished_steppers
            .into_iter()
            .map(EpisodeStepper::finish)
            .collect();
        EpisodeBundle {
            episode_epoch: self.episode_epoch,
            mode: self.mode,
            source_kind: EpisodeSourceKind::LiveExperiment,
            step_hz: self.step_hz,
            sample_hz: EPISODE_BUNDLE_SAMPLE_HZ,
            seed: self.seed,
            app_version: String::from(env!("CARGO_PKG_VERSION")),
            protocol_version: PROTOCOL_VERSION,
            tracks,
        }
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn solve_episode_bundle(request: &EpisodeSolveRequest) -> Result<EpisodeBundle, EpisodeError> {
    let mut job = EpisodeJob::new(request.clone())?;
    while !job.is_done() {
        let _ = job.step_chunk_with(request.chunk_samples, |_, _| {});
    }
    Ok(job.finish())
}

#[cfg(feature = "rayon")]
pub fn solve_episode_bundle_parallel(
    request: &EpisodeSolveRequest,
) -> Result<EpisodeBundle, EpisodeError> {
    let never = AtomicBool::new(false);
    solve_episode_bundle_parallel_cancellable(request, &never)?
        .ok_or_else(|| EpisodeError::bad_config("episode solve unexpectedly cancelled"))
}

#[cfg(feature = "rayon")]
pub fn solve_episode_bundle_parallel_cancellable(
    request: &EpisodeSolveRequest,
    cancel: &AtomicBool,
) -> Result<Option<EpisodeBundle>, EpisodeError> {
    solve_episode_bundle_parallel_cancellable_with_hook(request, cancel, |_, _| {})
}

#[cfg(feature = "rayon")]
pub fn solve_episode_bundle_parallel_cancellable_with_hook<F>(
    request: &EpisodeSolveRequest,
    cancel: &AtomicBool,
    on_chunk: F,
) -> Result<Option<EpisodeBundle>, EpisodeError>
where
    F: Fn(usize, usize) + Sync,
{
    validate_episode_request(request)?;
    if cancel.load(Ordering::Acquire) {
        return Ok(None);
    }
    let mode = if has_active_excitation(request.excitation.as_ref()) {
        EpisodeMode::Dynamic
    } else {
        EpisodeMode::SteadyTrim
    };
    let step_hz = request.step_hz;
    let boundary = request.boundary.normalized();
    for track in &request.tracks {
        let probe = PhysicsInputV1 {
            vehicle: track.vehicle,
            setup: track.setup,
            boundary,
            excitation: None,
            driver: request.driver,
        };
        validate_track_feasibility(&probe, &track.id)?;
    }
    let chunk_samples = request.chunk_samples.max(1);

    let steppers_res: Result<Vec<Option<EpisodeStepper>>, EpisodeError> = request
        .tracks
        .par_iter()
        .enumerate()
        .map(|(track_idx, track)| {
            if cancel.load(Ordering::Acquire) {
                return Ok(None);
            }
            let mut stepper = EpisodeStepper::new_with_driver_and_seed(
                track,
                boundary,
                request.excitation.as_ref(),
                request.driver,
                mode,
                step_hz,
                request.seed,
                true,
            )?;
            while !stepper.is_done() {
                if cancel.load(Ordering::Acquire) {
                    return Ok(None);
                }
                let chunk = stepper.step_samples(chunk_samples);
                on_chunk(track_idx, chunk.chunk_sample_count);
            }
            if cancel.load(Ordering::Acquire) {
                return Ok(None);
            }
            Ok(Some(stepper))
        })
        .collect();

    let mut steppers = Vec::with_capacity(request.tracks.len());
    for opt in steppers_res? {
        let Some(s) = opt else {
            return Ok(None);
        };
        steppers.push(s);
    }
    if cancel.load(Ordering::Acquire) {
        return Ok(None);
    }

    if steppers.len() >= 2 && mode == EpisodeMode::Dynamic {
        let max_samples = steppers
            .iter()
            .filter(|s| !s.is_diverged())
            .map(EpisodeStepper::solved_samples)
            .max()
            .unwrap_or(0);
        if max_samples > 1 {
            steppers.par_iter_mut().for_each(|s| {
                let _ = s.extend_to_aligned_samples_cancellable(max_samples, Some(cancel));
            });
        }
    }
    if cancel.load(Ordering::Acquire) {
        return Ok(None);
    }

    let tracks = steppers.into_iter().map(EpisodeStepper::finish).collect();
    Ok(Some(EpisodeBundle {
        episode_epoch: request.episode_epoch,
        mode,
        source_kind: EpisodeSourceKind::LiveExperiment,
        step_hz: request.step_hz,
        sample_hz: EPISODE_BUNDLE_SAMPLE_HZ,
        seed: request.seed,
        app_version: String::from(env!("CARGO_PKG_VERSION")),
        protocol_version: PROTOCOL_VERSION,
        tracks,
    }))
}

#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn write_track_geometry_snapshot_json(w: &mut JsonWriter, snap: &TrackGeometrySnapshot) {
    w.begin_obj();
    w.key("dims");
    w.begin_obj();
    w.fields_f64(
        "wheelbase,trackFront,trackRear,frontAxleX,rearAxleX,wheelRadius,tireWidthF,tireWidthR",
        &[
            snap.dims.wheelbase,
            snap.dims.track_front,
            snap.dims.track_rear,
            snap.dims.front_axle_x,
            snap.dims.rear_axle_x,
            snap.dims.wheel_radius,
            snap.dims.tire_width_f,
            snap.dims.tire_width_r,
        ],
    );
    w.end_obj();

    w.key("corners");
    w.begin_arr();
    for c in &snap.corners {
        w.begin_obj();
        w.field_str("key", c.key);
        w.field_bool("front", c.front);
        w.field_i64("zSign", i64::from(c.z_sign));
        w.key("lowerFrontInner");
        w.f64_slice(&c.lower_front_inner);
        w.key("lowerRearInner");
        w.f64_slice(&c.lower_rear_inner);
        w.key("upperFrontInner");
        w.f64_slice(&c.upper_front_inner);
        w.key("upperRearInner");
        w.f64_slice(&c.upper_rear_inner);
        w.key("tieRodInner");
        w.f64_slice(&c.tie_rod_inner);
        w.key("rockerPivot");
        w.f64_slice(&c.rocker_pivot);
        w.key("damperInner");
        w.f64_slice(&c.damper_inner);
        w.key("diffInner");
        w.f64_slice(&c.diff_inner);
        w.key("lowerBallJoint");
        w.f64_slice(&c.lower_ball_joint);
        w.key("upperBallJoint");
        w.f64_slice(&c.upper_ball_joint);
        w.key("tieRodBallJoint");
        w.f64_slice(&c.tie_rod_ball_joint);
        w.key("rodOuterMount");
        w.f64_slice(&c.rod_outer_mount);
        w.key("driveOuterMount");
        w.f64_slice(&c.drive_outer_mount);
        w.key("rockerPushArm");
        w.f64_slice(&c.rocker_push_arm);
        w.key("rockerDamperArm");
        w.f64_slice(&c.rocker_damper_arm);
        w.key("rockerArbArm");
        w.f64_slice(&c.rocker_arb_arm);
        w.fields_f64(
            "rockerBaseAngleRad,rockerGainRadPerM",
            &[c.rocker_base_angle_rad, c.rocker_gain_rad_per_m],
        );
        w.key("restHubCenter");
        w.f64_slice(&c.rest_hub_center);
        w.fields_f64(
            "staticCamberRad,camberShimRad,staticToeRad,rodLength,tieRodLength",
            &[
                c.static_camber_rad,
                c.camber_shim_rad,
                c.static_toe_rad,
                c.rod_length,
                c.tie_rod_length,
            ],
        );
        w.end_obj();
    }
    w.end_arr();

    w.key("cartridges");
    w.begin_arr();
    for k in &snap.cartridges {
        w.begin_obj();
        w.field_str("axle", k.axle);
        w.field_str("actuationMode", k.actuation_mode.as_str());
        w.key("boxCenter");
        w.f64_slice(&k.box_center);
        w.field_f64("boxHalfWidthZ", k.box_half_width_z);
        w.key("arbBarCenter");
        w.f64_slice(&k.arb_bar_center);
        w.fields_f64(
            "arbArmZ,arbArmLength,arbPlanarLinkLength,arbLinkZSpan",
            &[
                k.arb_arm_z,
                k.arb_arm_length,
                k.arb_planar_link_length,
                k.arb_link_z_span,
            ],
        );
        w.key("damperMidpointLeft");
        w.f64_slice(&k.damper_midpoint_left);
        w.key("damperMidpointRight");
        w.f64_slice(&k.damper_midpoint_right);
        w.end_obj();
    }
    w.end_arr();

    w.key("setup");
    w.begin_obj();
    w.fields_f64(
        "fuelMass,frontWeightPct,cgHeight,cgLateral,arbRateF,arbRateR",
        &[
            snap.setup.fuel_mass,
            snap.setup.front_weight_pct,
            snap.setup.cg_height,
            snap.setup.cg_lateral,
            snap.setup.arb_rate_f,
            snap.setup.arb_rate_r,
        ],
    );
    w.field_str("tireCompound", snap.setup.tire_compound.as_str());
    w.fields_f64(
        "aeroLevel,aeroBalance",
        &[snap.setup.aero_level, snap.setup.aero_balance],
    );
    w.end_obj();

    w.fields_f64("slopeDeg,bankDeg", &[snap.slope_deg, snap.bank_deg]);
    if let Some(inp) = &snap.input_snapshot {
        w.key("inputSnapshot");
        wire::write_physics_input_json(w, inp);
    }
    w.end_obj();
}

#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn encode_episode_bundle_binary(bundle: &EpisodeBundle) -> Vec<u8> {
    let mut cursor_words = 0_usize;
    let mut total_frame_words = 0_usize;
    let mut total_telemetry_words = 0_usize;
    let mut offsets: Vec<(usize, usize)> = Vec::with_capacity(bundle.tracks.len());

    for track in &bundle.tracks {
        let f_words = track.sample_count * FRAME_PAIR_SCALAR_COUNT;
        let t_words = track.sample_count * TELEMETRY_SAMPLE_SCALAR_COUNT;
        let frame_off = cursor_words;
        cursor_words += f_words;
        let tel_off = cursor_words;
        cursor_words += t_words;
        total_frame_words += f_words;
        total_telemetry_words += t_words;
        offsets.push((frame_off, tel_off));
    }

    let mut w = JsonWriter::with_capacity(4096 * bundle.tracks.len().max(1));
    w.begin_obj();
    w.field_u64("episodeEpoch", bundle.episode_epoch);
    w.field_str("mode", bundle.mode.as_str());
    w.field_str("sourceKind", bundle.source_kind.as_str());
    w.field_u64("stepHz", u64::from(bundle.step_hz));
    w.field_u64("sampleHz", u64::from(bundle.sample_hz));
    w.field_str("appVersion", &bundle.app_version);
    w.field_u64("protocolVersion", u64::from(bundle.protocol_version));
    w.field_u64("seed", bundle.seed);
    w.field_usize("frameStride", FRAME_PAIR_SCALAR_COUNT);
    w.field_usize("telemetryStride", TELEMETRY_SAMPLE_SCALAR_COUNT);
    w.key("tracks");
    w.begin_arr();
    for (idx, track) in bundle.tracks.iter().enumerate() {
        let (frame_word_offset, telemetry_word_offset) = offsets[idx];
        w.begin_obj();
        w.field_str("id", &track.id);
        w.field_str("label", &track.label);
        w.field_usize("sampleCount", track.sample_count);
        w.field_usize("frameWordOffset", frame_word_offset);
        w.field_usize("telemetryWordOffset", telemetry_word_offset);
        w.field_str("terminationKind", track.termination_kind.as_str());
        w.field_opt_f64("settlingTimeS", track.settling_time_s);
        w.fields_f64(
            "activeExcitationDurationS,totalDurationS",
            &[track.active_excitation_duration_s, track.total_duration_s],
        );
        w.field_opt_f64("truncatedDistanceM", track.truncated_distance_m);
        w.key("divergedAtSample");
        match track.diverged_at_sample {
            Some(s) => w.usize(s),
            None => w.null(),
        }
        w.field_opt_str("failureReason", track.failure_reason.as_deref());
        w.field_opt_str("departureReason", track.departure_reason.as_deref());
        w.field_opt_str("inputHash", track.input_hash.as_deref());
        w.key("initialTrim");
        match &track.initial_trim {
            Some(trim) => wire::write_trim_result_json(&mut w, trim),
            None => w.null(),
        }
        w.key("geometrySnapshot");
        write_track_geometry_snapshot_json(&mut w, &track.geometry_snapshot);
        w.key("staticFeatures");
        match &track.static_features_json {
            Some(raw) => w.raw_json(raw),
            None => w.null(),
        }
        w.key("summary");
        write_maneuver_summary_json(&mut w, track.summary.as_ref());
        w.end_obj();
    }
    w.end_arr();
    w.end_obj();

    let meta_json = w.finish();
    let meta_bytes = meta_json.as_bytes();
    let header_and_meta = EPISODE_BUNDLE_HEADER_BYTES + meta_bytes.len();
    let payload_byte_offset =
        (header_and_meta + (EPISODE_BUNDLE_ALIGNMENT_BYTES - 1)) & !(EPISODE_BUNDLE_ALIGNMENT_BYTES - 1);
    let total_bytes = payload_byte_offset + (total_frame_words + total_telemetry_words) * 8;

    let mut out = Vec::with_capacity(total_bytes);
    let flags = if bundle.mode == EpisodeMode::Dynamic {
        EPISODE_BUNDLE_FLAG_DYNAMIC
    } else {
        0
    } | if bundle.source_kind == EpisodeSourceKind::ImportedFile {
        EPISODE_BUNDLE_FLAG_IMPORTED_FILE
    } else {
        0
    };

    out.extend_from_slice(&EPISODE_BUNDLE_MAGIC);
    out.extend_from_slice(&EPISODE_BUNDLE_VERSION.to_le_bytes());
    out.extend_from_slice(&(bundle.tracks.len() as u32).to_le_bytes());
    out.extend_from_slice(&(FRAME_PAIR_SCALAR_COUNT as u32).to_le_bytes());
    out.extend_from_slice(&(TELEMETRY_SAMPLE_SCALAR_COUNT as u32).to_le_bytes());
    out.extend_from_slice(&bundle.sample_hz.to_le_bytes());
    out.extend_from_slice(&bundle.step_hz.to_le_bytes());
    out.extend_from_slice(&flags.to_le_bytes());
    out.extend_from_slice(&(meta_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(&(payload_byte_offset as u32).to_le_bytes());
    out.extend_from_slice(&(total_frame_words as u32).to_le_bytes());
    out.extend_from_slice(&(total_telemetry_words as u32).to_le_bytes());
    out.extend_from_slice(meta_bytes);
    out.resize(payload_byte_offset, 0);

    for track in &bundle.tracks {
        let f_words = track.sample_count * FRAME_PAIR_SCALAR_COUNT;
        let t_words = track.sample_count * TELEMETRY_SAMPLE_SCALAR_COUNT;
        for &word in &track.frames_f64[..f_words] {
            out.extend_from_slice(&word.to_le_bytes());
        }
        for &word in &track.telemetry_f64[..t_words] {
            out.extend_from_slice(&word.to_le_bytes());
        }
    }
    out
}

#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn write_episode_job_step_json(w: &mut JsonWriter, step: &EpisodeJobStep) {
    w.begin_obj();
    w.field_u64("episodeEpoch", step.episode_epoch);
    w.field_usize("trackIndex", step.track_index);
    w.field_str("trackId", &step.track_id);
    w.field_usize("startSampleIndex", step.start_sample_index);
    w.field_usize("chunkSampleCount", step.chunk_sample_count);
    w.field_usize("solvedSampleCount", step.solved_sample_count);
    w.field_usize("totalSampleCount", step.total_sample_count);
    w.field_f64("progress", step.progress);
    w.field_bool("done", step.done);
    w.field_bool("diverged", step.diverged);
    w.end_obj();
}

#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn parse_episode_solve_request_lite(val: &JVal) -> Result<EpisodeSolveRequest, EpisodeError> {
    if json_lite::contains_forbidden_key(val) {
        return Err(EpisodeError::bad_config(
            "episode solve request contains forbidden prototype key",
        ));
    }
    let obj = val
        .as_object()
        .ok_or_else(|| EpisodeError::bad_message("episode solve request must be a JSON object"))?;

    let episode_epoch = obj_get(obj, "episodeEpoch")
        .and_then(JVal::as_u64)
        .filter(|&v| v <= MAX_SAFE_INTEGER)
        .ok_or_else(|| EpisodeError::bad_config("episodeEpoch must be a safe non-negative integer"))?;

    let tracks_arr = obj_get(obj, "tracks")
        .and_then(JVal::as_array)
        .ok_or_else(|| EpisodeError::bad_config("tracks must be a non-empty array"))?;
    if tracks_arr.is_empty() || tracks_arr.len() > EPISODE_BUNDLE_MAX_TRACKS {
        return Err(EpisodeError::bad_config(
            "tracks must contain between 1 and 4 entries",
        ));
    }

    let mut tracks = Vec::with_capacity(tracks_arr.len());
    for (idx, item) in tracks_arr.iter().enumerate() {
        let t_obj = item
            .as_object()
            .ok_or_else(|| EpisodeError::bad_config("each track must be a JSON object"))?;
        let id = obj_get(t_obj, "id")
            .and_then(JVal::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| EpisodeError::bad_config("track.id must be a non-empty string"))?;
        let label = match obj_get(t_obj, "label") {
            None | Some(JVal::Null) => id,
            Some(v) => v
                .as_str()
                .ok_or_else(|| EpisodeError::bad_config("track.label must be a string"))?,
        };
        let vehicle = match obj_get(t_obj, "vehicle") {
            Some(v) => wire::parse_vehicle_spec_lite(v, &format!("tracks[{idx}].vehicle"))
                .map_err(|e| EpisodeError::bad_config(e.message))?,
            None => VehicleSpecV1::f1_2026_default(),
        };
        let setup = match obj_get(t_obj, "setup") {
            Some(s) => wire::parse_setup_lite(s, &format!("tracks[{idx}].setup"))
                .map_err(|e| EpisodeError::bad_config(e.message))?,
            None => SetupV1::f1_2026_default(),
        };
        tracks.push(EpisodeTrackSpec {
            id: String::from(id),
            label: String::from(label),
            vehicle,
            setup,
        });
    }

    let boundary = match obj_get(obj, "boundary") {
        Some(b) => wire::parse_boundary_lite(b, "boundary")
            .map_err(|e| EpisodeError::bad_config(e.message))?,
        None => BoundaryConditionV1::f1_2026_default(),
    };

    let excitation = match obj_get(obj, "excitation") {
        None | Some(JVal::Null) => None,
        Some(v) => Some(
            wire::parse_excitation_lite(v, "excitation")
                .map_err(|e| EpisodeError::bad_config(e.message))?,
        ),
    };

    let driver = match obj_get(obj, "driver") {
        None | Some(JVal::Null) => DriverSpecV1::f1_2026_default(),
        Some(v) => wire::parse_driver_lite(v, "driver")
            .map_err(|e| EpisodeError::bad_config(e.message))?,
    };

    let step_hz = match obj_get(obj, "stepHz") {
        None => 500,
        Some(v) => match v.as_u64() {
            Some(hz) if matches!(hz, 500 | 1000 | 2000) => hz as u32,
            _ => {
                return Err(EpisodeError::bad_config(
                    "stepHz must be 500, 1000, or 2000",
                ));
            }
        },
    };

    let seed = match obj_get(obj, "seed") {
        None => 0,
        Some(v) => v
            .as_u64()
            .filter(|&s| s <= MAX_SAFE_SEED)
            .ok_or_else(|| EpisodeError::bad_config("seed must be an integer in [0, 2^53-1]"))?,
    };

    let chunk_samples = match obj_get(obj, "chunkSamples") {
        None => DEFAULT_EPISODE_CHUNK_SAMPLES,
        Some(v) => {
            let n = v
                .as_u64()
                .ok_or_else(|| EpisodeError::bad_config("chunkSamples must be a positive integer"))?;
            if n == 0 || n > EPISODE_BUNDLE_MAX_SAMPLES as u64 {
                return Err(EpisodeError::bad_config(
                    "chunkSamples must be within [1, 6001]",
                ));
            }
            n as usize
        }
    };

    let req = EpisodeSolveRequest {
        episode_epoch,
        tracks,
        boundary,
        excitation,
        driver,
        step_hz,
        seed,
        chunk_samples,
    };
    validate_episode_request(&req)?;
    Ok(req)
}

#[cfg(feature = "wire")]
#[derive(Clone, Debug)]
pub struct EpisodeReplayExportRequest {
    pub input: PhysicsInputV1,
    pub step_hz: u32,
    pub seed: u64,
    pub app_version: String,
    pub created_at: String,
}

#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn parse_episode_replay_export_request_lite(
    val: &JVal,
) -> Result<EpisodeReplayExportRequest, EpisodeError> {
    let obj = val
        .as_object()
        .ok_or_else(|| EpisodeError::bad_message("exportReplay request must be a JSON object"))?;
    if json_lite::contains_forbidden_key(val) {
        return Err(EpisodeError::bad_config(
            "exportReplay request contains forbidden prototype key",
        ));
    }
    for (k, _) in obj {
        if !matches!(
            k.as_str(),
            "input"
                | "stepHz"
                | "seed"
                | "format"
                | "compression"
                | "appVersion"
                | "createdAt"
        ) {
            return Err(EpisodeError::bad_config(format!(
                "exportReplay.{k}: unknown field"
            )));
        }
    }
    if let Some(fmt_val) = obj_get(obj, "format") {
        if !fmt_val.is_null() {
            let fmt = fmt_val
                .as_str()
                .ok_or_else(|| EpisodeError::bad_config("exportReplay.format: must be a string"))?;
            if fmt != "fs01replay" {
                return Err(EpisodeError::unsupported(
                    "replay exporter only emits fs01replay FS01RPL6 containers",
                ));
            }
        }
    }
    if let Some(comp_val) = obj_get(obj, "compression") {
        if !comp_val.is_null() {
            let comp = comp_val.as_str().ok_or_else(|| {
                EpisodeError::bad_config("exportReplay.compression: must be a string")
            })?;
            if comp == "gzip" {
                return Err(EpisodeError::unsupported(
                    "replay exporter emits uncompressed FS01RPL6 containers; compress with gzip in host",
                ));
            }
            if comp != "none" {
                return Err(EpisodeError::bad_config(
                    "exportReplay.compression: must be `none`",
                ));
            }
        }
    }
    let input_val = obj_get(obj, "input")
        .ok_or_else(|| EpisodeError::bad_config("exportReplay.input: missing input"))?;
    let input = wire::parse_physics_input_lite(input_val, "exportReplay.input")
        .map_err(|e| EpisodeError::bad_config(format!("{}: {}", e.path, e.message)))?;
    let step_hz = match obj_get(obj, "stepHz") {
        None | Some(JVal::Null) => 500_u32,
        Some(v) => match v.as_u64() {
            Some(hz) if matches!(hz, 500 | 1000 | 2000) => hz as u32,
            _ => {
                return Err(EpisodeError::bad_config(
                    "exportReplay.stepHz: must be 500, 1000, or 2000",
                ));
            }
        },
    };
    let seed = match obj_get(obj, "seed") {
        None | Some(JVal::Null) => 0_u64,
        Some(v) => v
            .as_u64()
            .filter(|&s| s <= MAX_SAFE_SEED)
            .ok_or_else(|| {
                EpisodeError::bad_config("exportReplay.seed: must be an integer in [0, 2^53-1]")
            })?,
    };
    let app_version = match obj_get(obj, "appVersion") {
        None | Some(JVal::Null) => String::from(env!("CARGO_PKG_VERSION")),
        Some(v) => v
            .as_str()
            .filter(|s| !s.is_empty())
            .map(String::from)
            .ok_or_else(|| {
                EpisodeError::bad_config("exportReplay.appVersion: non-empty string required")
            })?,
    };
    let created_at = match obj_get(obj, "createdAt") {
        None | Some(JVal::Null) => String::from("1970-01-01T00:00:00.000Z"),
        Some(v) => v
            .as_str()
            .filter(|s| !s.is_empty())
            .map(String::from)
            .ok_or_else(|| {
                EpisodeError::bad_config("exportReplay.createdAt: non-empty string required")
            })?,
    };
    Ok(EpisodeReplayExportRequest {
        input,
        step_hz,
        seed,
        app_version,
        created_at,
    })
}

#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn export_episode_replay_v6_from_json(
    request_json: &str,
) -> Result<ExportedReplayV6, EpisodeError> {
    let val = json_lite::parse(request_json).map_err(|e| EpisodeError::bad_message(e.message))?;
    let parsed = parse_episode_replay_export_request_lite(&val)?;
    export_episode_replay_v6(
        &parsed.input,
        parsed.step_hz,
        parsed.seed,
        &parsed.app_version,
        &parsed.created_at,
    )
}

#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn run_self_tests_from_json(
    input_json: &str,
    default_step_hz: u32,
    default_seed: u64,
) -> Result<String, EpisodeError> {
    if !matches!(default_step_hz, 500 | 1000 | 2000) {
        return Err(EpisodeError::bad_config("stepHz must be 500, 1000, or 2000"));
    }
    if default_seed > MAX_SAFE_SEED {
        return Err(EpisodeError::bad_config(
            "seed must be an integer in [0, 2^53-1]",
        ));
    }
    let root = json_lite::parse(input_json).map_err(|e| EpisodeError::bad_message(e.message))?;
    if json_lite::contains_forbidden_key(&root) {
        return Err(EpisodeError::bad_config(
            "selfTests request contains forbidden prototype key",
        ));
    }
    let (input, eff_step_hz, eff_seed) = if let Some(obj) = root.as_object() {
        if let Some(inner) = obj_get(obj, "input") {
            for (k, _) in obj {
                if !matches!(k.as_str(), "input" | "stepHz" | "seed") {
                    return Err(EpisodeError::bad_config(format!(
                        "selfTests: unknown field `{k}`"
                    )));
                }
            }
            let hz = match obj_get(obj, "stepHz") {
                None | Some(JVal::Null) => default_step_hz,
                Some(v) => match v.as_u64() {
                    Some(hz) if matches!(hz, 500 | 1000 | 2000) => hz as u32,
                    _ => {
                        return Err(EpisodeError::bad_config(
                            "stepHz must be 500, 1000, or 2000",
                        ));
                    }
                },
            };
            let s = match obj_get(obj, "seed") {
                None | Some(JVal::Null) => default_seed,
                Some(v) => v.as_u64().filter(|&s| s <= MAX_SAFE_SEED).ok_or_else(|| {
                    EpisodeError::bad_config("seed must be an integer in [0, 2^53-1]")
                })?,
            };
            let parsed_input = wire::parse_physics_input_lite(inner, "selfTests.input")
                .map_err(|e| EpisodeError::bad_config(format!("{}: {}", e.path, e.message)))?;
            (parsed_input, hz, s)
        } else {
            let parsed_input = wire::parse_physics_input_lite(&root, "input")
                .map_err(|e| EpisodeError::bad_config(format!("{}: {}", e.path, e.message)))?;
            (parsed_input, default_step_hz, default_seed)
        }
    } else {
        return Err(EpisodeError::bad_config(
            "selfTests input must be a JSON object",
        ));
    };
    let normalized = PhysicsInputV1 {
        boundary: input.boundary.normalized(),
        ..input
    };
    let input_hash = physics_input_hash_hex(&normalized, eff_step_hz, eff_seed)
        .map_err(|e| EpisodeError::bad_config(e.message()))?;
    let report = crate::selftest::run_all(&normalized);
    let mut w = JsonWriter::with_capacity(2048);
    crate::telemetry::write_self_test_report_json(&mut w, &input_hash, &report);
    Ok(w.finish())
}

#[cfg(feature = "wire")]
#[derive(Clone, Debug)]
pub struct ExportedReplayV6 {
    pub bytes: Vec<u8>,
    pub sample_count: usize,
    pub input_hash: String,
}

#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn export_episode_replay_v6(
    input: &PhysicsInputV1,
    step_hz: u32,
    seed: u64,
    app_version: &str,
    created_at: &str,
) -> Result<ExportedReplayV6, EpisodeError> {
    if !matches!(step_hz, 500 | 1000 | 2000) {
        return Err(EpisodeError::bad_config("stepHz must be 500, 1000, or 2000"));
    }
    if seed > MAX_SAFE_SEED {
        return Err(EpisodeError::bad_config("seed must be in [0, 2^53-1]"));
    }
    let normalized_input = PhysicsInputV1 {
        boundary: input.boundary.normalized(),
        ..input.clone()
    };
    validate_track_feasibility(&normalized_input, "main")?;
    let input_hash = physics_input_hash_hex(&normalized_input, step_hz, seed)
        .map_err(|e| EpisodeError::bad_config(e.message()))?;

    let mode = if has_active_excitation(normalized_input.excitation.as_ref()) {
        EpisodeMode::Dynamic
    } else {
        EpisodeMode::SteadyTrim
    };
    let track_spec = EpisodeTrackSpec {
        id: String::from("main"),
        label: String::from("Main"),
        vehicle: normalized_input.vehicle,
        setup: normalized_input.setup,
    };
    let mut stepper = EpisodeStepper::new_with_driver_and_seed(
        &track_spec,
        normalized_input.boundary,
        normalized_input.excitation.as_ref(),
        normalized_input.driver,
        mode,
        step_hz,
        seed,
        true,
    )?;
    while !stepper.is_done() {
        let _ = stepper.step_samples(DEFAULT_EPISODE_CHUNK_SAMPLES);
    }
    let mut track = stepper.finish();
    track.input_hash = Some(input_hash.clone());
    let initial_trim = track
        .initial_trim
        .unwrap_or_else(|| compute_trim(&TrimInput::new(&normalized_input)));
    let sample_count = track.sample_count;
    let termination_kind = track.termination_kind;
    let active_dur = track.active_excitation_duration_s;
    let total_dur = track.total_duration_s;
    let settling_s = track.settling_time_s;
    let static_features_json = track.static_features_json.clone();
    let summary = track.summary.clone();

    let bundle = EpisodeBundle {
        episode_epoch: 0,
        mode,
        source_kind: EpisodeSourceKind::LiveExperiment,
        step_hz,
        sample_hz: EPISODE_BUNDLE_SAMPLE_HZ,
        seed,
        app_version: String::from(app_version),
        protocol_version: PROTOCOL_VERSION,
        tracks: vec![track],
    };
    let bundle_bytes = encode_episode_bundle_binary(&bundle);

    let mut hw = JsonWriter::with_capacity(4096);
    hw.begin_obj();
    hw.field_u64("formatMajor", u64::from(FS01_REPLAY_FORMAT_MAJOR));
    hw.field_u64("formatMinor", u64::from(FS01_REPLAY_FORMAT_MINOR));
    hw.field_str("contract", FS01_REPLAY_CONTRACT_ID);
    hw.field_str("appVersion", app_version);
    hw.field_str("createdAt", created_at);
    hw.field_u64("stepHz", u64::from(step_hz));
    hw.field_u64("sampleHz", u64::from(EPISODE_BUNDLE_SAMPLE_HZ));
    hw.field_u64("seed", seed);
    hw.key("input");
    wire::write_physics_input_json(&mut hw, &normalized_input);
    hw.field_str("inputHash", &input_hash);
    hw.field_str("terminationKind", termination_kind.as_str());
    hw.fields_f64(
        "activeExcitationDurationS,totalDurationS",
        &[active_dur, total_dur],
    );
    hw.field_opt_f64("settlingTimeS", settling_s);
    hw.field_usize("sampleCount", sample_count);
    hw.field_str("thermalModel", THERMAL_MODEL_ID);
    hw.key("initialTrim");
    wire::write_trim_result_json(&mut hw, &initial_trim);
    hw.key("staticFeatures");
    match &static_features_json {
        Some(raw) => hw.raw_json(raw),
        None => hw.null(),
    }
    hw.key("summary");
    write_maneuver_summary_json(&mut hw, summary.as_ref());
    hw.end_obj();
    let header_json = hw.finish();

    let bytes = wrap_fs01_replay_v6(header_json.as_bytes(), &bundle_bytes)
        .map_err(|e| EpisodeError::replay_incompatible(e.message()))?;

    Ok(ExportedReplayV6 {
        bytes,
        sample_count,
        input_hash,
    })
}

#[cfg(feature = "wire")]
fn validate_replay_duration(sample_count: usize, total_duration_s: f64) -> Result<(), EpisodeError> {
    if sample_count == 0
        || sample_count > EPISODE_BUNDLE_MAX_SAMPLES
        || !total_duration_s.is_finite()
        || total_duration_s < 0.0
    {
        return Err(EpisodeError::replay_incompatible(
            "replay totalDurationS does not match sampleCount timebase",
        ));
    }
    let expected_duration_s = (sample_count - 1) as f64 / f64::from(EPISODE_BUNDLE_SAMPLE_HZ);
    if (total_duration_s - expected_duration_s).abs() > 1e-9 {
        return Err(EpisodeError::replay_incompatible(
            "replay totalDurationS does not match sampleCount timebase",
        ));
    }
    Ok(())
}

#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn decode_replay_v6_to_episode_bundle(
    bytes: &[u8],
    episode_epoch: u64,
) -> Result<Vec<u8>, EpisodeError> {
    decode_replay_v6_to_episode_bundle_with_label(bytes, episode_epoch, None)
}

#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn decode_replay_v6_to_episode_bundle_with_label(
    bytes: &[u8],
    episode_epoch: u64,
    label_override: Option<&str>,
) -> Result<Vec<u8>, EpisodeError> {
    if episode_epoch > MAX_SAFE_INTEGER {
        return Err(EpisodeError::bad_config(
            "episodeEpoch must be a safe non-negative integer",
        ));
    }
    let (header_str, bundle_slice) = unwrap_fs01_replay_v6(bytes)
        .map_err(|e| EpisodeError::replay_incompatible(e.message()))?;
    let hdr_val = json_lite::parse(header_str)
        .map_err(|_| EpisodeError::replay_incompatible("invalid replay header JSON"))?;
    if json_lite::contains_forbidden_key(&hdr_val) {
        return Err(EpisodeError::replay_incompatible(
            "replay header contains forbidden prototype key",
        ));
    }
    let hdr_obj = hdr_val
        .as_object()
        .ok_or_else(|| EpisodeError::replay_incompatible("replay header must be an object"))?;
    let major = obj_get(hdr_obj, "formatMajor").and_then(JVal::as_u64);
    let minor = obj_get(hdr_obj, "formatMinor").and_then(JVal::as_u64);
    if major != Some(u64::from(FS01_REPLAY_FORMAT_MAJOR))
        || minor != Some(u64::from(FS01_REPLAY_FORMAT_MINOR))
    {
        return Err(EpisodeError::replay_incompatible(
            "unsupported replay format version",
        ));
    }
    if obj_get(hdr_obj, "contract").and_then(JVal::as_str) != Some(FS01_REPLAY_CONTRACT_ID) {
        return Err(EpisodeError::replay_incompatible(
            "incompatible replay contract id",
        ));
    }
    if obj_get(hdr_obj, "thermalModel").and_then(JVal::as_str) != Some(THERMAL_MODEL_ID) {
        return Err(EpisodeError::replay_incompatible(
            "incompatible replay thermalModel",
        ));
    }
    let hdr_app_version = obj_get(hdr_obj, "appVersion")
        .and_then(JVal::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            EpisodeError::replay_incompatible(
                "replay header appVersion and createdAt must be non-empty strings",
            )
        })?;
    let created_at_ok = obj_get(hdr_obj, "createdAt")
        .and_then(JVal::as_str)
        .is_some_and(|s| !s.is_empty());
    if !created_at_ok {
        return Err(EpisodeError::replay_incompatible(
            "replay header appVersion and createdAt must be non-empty strings",
        ));
    }
    let hdr_sample_hz = obj_get(hdr_obj, "sampleHz")
        .and_then(JVal::as_u64)
        .and_then(|v| u32::try_from(v).ok());
    if hdr_sample_hz != Some(EPISODE_BUNDLE_SAMPLE_HZ) {
        return Err(EpisodeError::replay_incompatible(
            "replay header sampleHz must be 100",
        ));
    }
    let hdr_sample_count = obj_get(hdr_obj, "sampleCount")
        .and_then(JVal::as_u64)
        .and_then(|v| usize::try_from(v).ok())
        .filter(|&v| (1..=EPISODE_BUNDLE_MAX_SAMPLES).contains(&v))
        .ok_or_else(|| EpisodeError::replay_incompatible("invalid replay header sampleCount"))?;
    let hdr_termination = obj_get(hdr_obj, "terminationKind")
        .and_then(JVal::as_str)
        .and_then(EpisodeTerminationKind::from_str)
        .ok_or_else(|| {
            EpisodeError::replay_incompatible("invalid replay header terminationKind")
        })?;
    let hdr_active_dur = obj_get(hdr_obj, "activeExcitationDurationS")
        .and_then(JVal::as_f64)
        .filter(|v| v.is_finite() && *v >= 0.0)
        .ok_or_else(|| {
            EpisodeError::replay_incompatible("invalid replay header activeExcitationDurationS")
        })?;
    let hdr_total_dur = obj_get(hdr_obj, "totalDurationS")
        .and_then(JVal::as_f64)
        .filter(|v| v.is_finite() && *v >= 0.0)
        .ok_or_else(|| {
            EpisodeError::replay_incompatible("invalid replay header totalDurationS")
        })?;
    validate_replay_duration(hdr_sample_count, hdr_total_dur)?;
    let hdr_settling_s = match obj_get(hdr_obj, "settlingTimeS") {
        Some(JVal::Null) => None,
        Some(v) => Some(
            v.as_f64()
                .filter(|n| n.is_finite() && *n >= 0.0)
                .ok_or_else(|| {
                    EpisodeError::replay_incompatible("invalid replay header settlingTimeS")
                })?,
        ),
        None => {
            return Err(EpisodeError::replay_incompatible(
                "missing replay header settlingTimeS",
            ));
        }
    };
    let input_val = obj_get(hdr_obj, "input")
        .ok_or_else(|| EpisodeError::replay_incompatible("missing replay header input"))?;
    let header_input = wire::parse_physics_input_lite(input_val, "replayHeader.input")
        .map_err(|e| EpisodeError::replay_incompatible(e.message))?;
    let hdr_step_hz = obj_get(hdr_obj, "stepHz")
        .and_then(JVal::as_u64)
        .and_then(|v| u32::try_from(v).ok())
        .filter(|v| matches!(*v, 500 | 1000 | 2000))
        .ok_or_else(|| EpisodeError::replay_incompatible("invalid replay header stepHz"))?;
    let hdr_seed = obj_get(hdr_obj, "seed")
        .and_then(JVal::as_u64)
        .filter(|v| *v <= MAX_SAFE_SEED)
        .ok_or_else(|| EpisodeError::replay_incompatible("invalid replay header seed"))?;
    let hdr_input_hash = obj_get(hdr_obj, "inputHash")
        .and_then(JVal::as_str)
        .ok_or_else(|| EpisodeError::replay_incompatible("missing replay header inputHash"))?;
    let expected_input_hash = physics_input_hash_hex(&header_input, hdr_step_hz, hdr_seed)
        .map_err(|e| EpisodeError::replay_incompatible(e.message()))?;
    if hdr_input_hash != expected_input_hash {
        return Err(EpisodeError::replay_incompatible(
            "replay header inputHash mismatch",
        ));
    }

    if bundle_slice.len() < EPISODE_BUNDLE_HEADER_BYTES {
        return Err(EpisodeError::replay_incompatible(
            "embedded FS02 bundle truncated",
        ));
    }
    if bundle_slice[0..4] != EPISODE_BUNDLE_MAGIC {
        return Err(EpisodeError::replay_incompatible(
            "embedded bundle magic must be FS02",
        ));
    }
    let version = u32::from_le_bytes(bundle_slice[4..8].try_into().unwrap());
    if version != EPISODE_BUNDLE_VERSION {
        return Err(EpisodeError::replay_incompatible(
            "embedded FS02 bundle must be version 2",
        ));
    }
    let track_count = u32::from_le_bytes(bundle_slice[8..12].try_into().unwrap());
    if track_count != 1 {
        return Err(EpisodeError::replay_incompatible(
            "replay container must embed exactly 1 track",
        ));
    }
    let frame_stride = u32::from_le_bytes(bundle_slice[12..16].try_into().unwrap()) as usize;
    let tel_stride = u32::from_le_bytes(bundle_slice[16..20].try_into().unwrap()) as usize;
    let sample_hz = u32::from_le_bytes(bundle_slice[20..24].try_into().unwrap());
    let step_hz = u32::from_le_bytes(bundle_slice[24..28].try_into().unwrap());
    let orig_flags = u32::from_le_bytes(bundle_slice[28..32].try_into().unwrap());
    let meta_len = u32::from_le_bytes(bundle_slice[32..36].try_into().unwrap()) as usize;
    let payload_off = u32::from_le_bytes(bundle_slice[36..40].try_into().unwrap()) as usize;
    let total_f_words = u32::from_le_bytes(bundle_slice[40..44].try_into().unwrap()) as usize;
    let total_t_words = u32::from_le_bytes(bundle_slice[44..48].try_into().unwrap()) as usize;

    let known_flags = EPISODE_BUNDLE_FLAG_DYNAMIC | EPISODE_BUNDLE_FLAG_IMPORTED_FILE;
    if (orig_flags & !known_flags) != 0 {
        return Err(EpisodeError::replay_incompatible(
            "embedded FS02 header carries unknown reserved flag bits",
        ));
    }
    let expected_f_words = hdr_sample_count
        .checked_mul(FRAME_PAIR_SCALAR_COUNT)
        .ok_or_else(|| EpisodeError::replay_incompatible("FS02 frame word count overflow"))?;
    let expected_t_words = hdr_sample_count
        .checked_mul(TELEMETRY_SAMPLE_SCALAR_COUNT)
        .ok_or_else(|| EpisodeError::replay_incompatible("FS02 telemetry word count overflow"))?;
    if frame_stride != FRAME_PAIR_SCALAR_COUNT
        || tel_stride != TELEMETRY_SAMPLE_SCALAR_COUNT
        || sample_hz != EPISODE_BUNDLE_SAMPLE_HZ
        || step_hz != hdr_step_hz
        || total_f_words != expected_f_words
        || total_t_words != expected_t_words
        || !matches!(step_hz, 500 | 1000 | 2000)
    {
        return Err(EpisodeError::replay_incompatible(
            "embedded FS02 header dimensions invalid",
        ));
    }
    let meta_end = EPISODE_BUNDLE_HEADER_BYTES
        .checked_add(meta_len)
        .ok_or_else(|| EpisodeError::replay_incompatible("FS02 metadata length overflow"))?;
    let expected_off = meta_end
        .checked_add(EPISODE_BUNDLE_ALIGNMENT_BYTES - 1)
        .map(|n| n & !(EPISODE_BUNDLE_ALIGNMENT_BYTES - 1))
        .ok_or_else(|| EpisodeError::replay_incompatible("FS02 payload offset overflow"))?;
    let total_words = total_f_words
        .checked_add(total_t_words)
        .ok_or_else(|| EpisodeError::replay_incompatible("FS02 word count overflow"))?;
    let payload_bytes = total_words
        .checked_mul(8)
        .ok_or_else(|| EpisodeError::replay_incompatible("FS02 payload byte overflow"))?;
    let expected_len = payload_off
        .checked_add(payload_bytes)
        .ok_or_else(|| EpisodeError::replay_incompatible("FS02 size overflow"))?;
    if payload_off != expected_off
        || meta_end > payload_off
        || payload_off > bundle_slice.len()
        || bundle_slice.len() != expected_len
        || bundle_slice[meta_end..payload_off].iter().any(|&b| b != 0)
    {
        return Err(EpisodeError::replay_incompatible(
            "embedded FS02 payload layout mismatch",
        ));
    }

    let payload_slice = &bundle_slice[payload_off..];
    let frames_byte_len = total_f_words
        .checked_mul(8)
        .ok_or_else(|| EpisodeError::replay_incompatible("FS02 frame byte overflow"))?;
    if frames_byte_len > payload_slice.len() {
        return Err(EpisodeError::replay_incompatible(
            "embedded FS02 frame payload bounds invalid",
        ));
    }
    for (idx, chunk) in payload_slice[..frames_byte_len].chunks_exact(8).enumerate() {
        let v = f64::from_le_bytes([
            chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
        ]);
        let slot = idx % FRAME_PAIR_SCALAR_COUNT;
        if v.is_infinite() || (v.is_nan() && !is_degraded_nan_allowed_frame_pair_slot(slot)) {
            return Err(EpisodeError::replay_incompatible(
                "embedded FS02 frame payload contains non-finite float",
            ));
        }
    }
    for chunk in payload_slice[frames_byte_len..].chunks_exact(8) {
        let v = f64::from_le_bytes([
            chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
        ]);
        if !v.is_finite() {
            return Err(EpisodeError::replay_incompatible(
                "embedded FS02 telemetry payload contains non-finite float",
            ));
        }
    }

    let meta_str = core::str::from_utf8(&bundle_slice[EPISODE_BUNDLE_HEADER_BYTES..meta_end])
        .map_err(|_| EpisodeError::replay_incompatible("invalid FS02 metadata UTF-8"))?;
    let mut meta_val = json_lite::parse(meta_str)
        .map_err(|_| EpisodeError::replay_incompatible("invalid FS02 metadata JSON"))?;
    if json_lite::contains_forbidden_key(&meta_val) {
        return Err(EpisodeError::replay_incompatible(
            "FS02 metadata contains forbidden prototype key",
        ));
    }
    let meta_obj = meta_val
        .as_object_mut()
        .ok_or_else(|| EpisodeError::replay_incompatible("FS02 metadata must be object"))?;

    let expected_mode = if (orig_flags & EPISODE_BUNDLE_FLAG_DYNAMIC) != 0 {
        EpisodeMode::Dynamic
    } else {
        EpisodeMode::SteadyTrim
    };
    let expected_source_kind = if (orig_flags & EPISODE_BUNDLE_FLAG_IMPORTED_FILE) != 0 {
        EpisodeSourceKind::ImportedFile
    } else {
        EpisodeSourceKind::LiveExperiment
    };
    if obj_get(meta_obj, "episodeEpoch")
        .and_then(JVal::as_u64)
        .is_none_or(|v| v > MAX_SAFE_INTEGER)
    {
        return Err(EpisodeError::replay_incompatible(
            "FS02 metadata episodeEpoch must be a safe non-negative integer",
        ));
    }
    if obj_get(meta_obj, "mode").and_then(JVal::as_str) != Some(expected_mode.as_str()) {
        return Err(EpisodeError::replay_incompatible(
            "FS02 metadata mode does not match binary header flags",
        ));
    }
    if obj_get(meta_obj, "sourceKind").and_then(JVal::as_str)
        != Some(expected_source_kind.as_str())
    {
        return Err(EpisodeError::replay_incompatible(
            "FS02 metadata sourceKind does not match binary header flags",
        ));
    }
    if obj_get(meta_obj, "stepHz").and_then(JVal::as_u64) != Some(u64::from(step_hz)) {
        return Err(EpisodeError::replay_incompatible(
            "FS02 metadata stepHz does not match binary header",
        ));
    }
    if obj_get(meta_obj, "sampleHz").and_then(JVal::as_u64)
        != Some(u64::from(EPISODE_BUNDLE_SAMPLE_HZ))
    {
        return Err(EpisodeError::replay_incompatible(
            "FS02 metadata sampleHz must be 100",
        ));
    }
    if let Some(v) = obj_get(meta_obj, "frameStride") {
        if v.as_u64() != Some(FRAME_PAIR_SCALAR_COUNT as u64) {
            return Err(EpisodeError::replay_incompatible(
                "FS02 metadata frameStride does not match binary header",
            ));
        }
    }
    if let Some(v) = obj_get(meta_obj, "telemetryStride") {
        if v.as_u64() != Some(TELEMETRY_SAMPLE_SCALAR_COUNT as u64) {
            return Err(EpisodeError::replay_incompatible(
                "FS02 metadata telemetryStride does not match binary header",
            ));
        }
    }
    if let Some(v) = obj_get(meta_obj, "protocolVersion") {
        if v.as_u64() != Some(u64::from(PROTOCOL_VERSION)) {
            return Err(EpisodeError::replay_incompatible(
                "FS02 metadata protocolVersion mismatch",
            ));
        }
    }
    if let Some(v) = obj_get(meta_obj, "seed") {
        if v.as_u64() != Some(hdr_seed) {
            return Err(EpisodeError::replay_incompatible(
                "FS02 metadata seed does not match replay header",
            ));
        }
    }

    let mut snap_w = JsonWriter::with_capacity(2048);
    let compiled_snap = compile_track_geometry_snapshot(&header_input, true)?;
    write_track_geometry_snapshot_json(&mut snap_w, &compiled_snap);
    let snap_val = json_lite::parse(&snap_w.finish())
        .map_err(|_| EpisodeError::replay_incompatible("failed to encode geometry snapshot"))?;
    {
        let tracks_arr = json_lite::obj_get_mut(meta_obj, "tracks")
            .and_then(JVal::as_array_mut)
            .ok_or_else(|| {
                EpisodeError::replay_incompatible("FS02 metadata tracks must be a 1-element array")
            })?;
        if tracks_arr.len() != 1 {
            return Err(EpisodeError::replay_incompatible(
                "FS02 metadata tracks must contain exactly 1 track",
            ));
        }
        let first = tracks_arr[0].as_object_mut().ok_or_else(|| {
            EpisodeError::replay_incompatible("FS02 metadata track entry must be an object")
        })?;
        let trk_id_ok = obj_get(first, "id")
            .and_then(JVal::as_str)
            .is_some_and(|s| !s.is_empty());
        let trk_label_ok = obj_get(first, "label")
            .and_then(JVal::as_str)
            .is_some_and(|s| !s.is_empty());
        if !trk_id_ok || !trk_label_ok {
            return Err(EpisodeError::replay_incompatible(
                "embedded FS02 track id and label must be non-empty strings",
            ));
        }
        if obj_get(first, "frameWordOffset").and_then(JVal::as_u64) != Some(0) {
            return Err(EpisodeError::replay_incompatible(
                "embedded FS02 track frameWordOffset must be 0",
            ));
        }
        if obj_get(first, "telemetryWordOffset").and_then(JVal::as_u64)
            != Some(total_f_words as u64)
        {
            return Err(EpisodeError::replay_incompatible(
                "embedded FS02 track telemetryWordOffset mismatch",
            ));
        }
        match obj_get(first, "divergedAtSample") {
            Some(JVal::Null) => {}
            Some(v) => {
                let Some(idx) = v.as_u64().and_then(|n| usize::try_from(n).ok()) else {
                    return Err(EpisodeError::replay_incompatible(
                        "invalid embedded track divergedAtSample",
                    ));
                };
                if idx > hdr_sample_count {
                    return Err(EpisodeError::replay_incompatible(
                        "embedded track divergedAtSample exceeds sampleCount",
                    ));
                }
            }
            None => {
                return Err(EpisodeError::replay_incompatible(
                    "missing embedded track divergedAtSample",
                ));
            }
        }
        let failure_reason_is_null = match obj_get(first, "failureReason") {
            Some(JVal::Null) => true,
            Some(JVal::Str(_)) => false,
            _ => {
                return Err(EpisodeError::replay_incompatible(
                    "invalid embedded track failureReason",
                ));
            }
        };
        match obj_get(first, "truncatedDistanceM") {
            None | Some(JVal::Null) => {}
            Some(trunc) if trunc.as_f64().is_some_and(|n| n.is_finite() && n >= 0.0) => {}
            Some(_) => {
                return Err(EpisodeError::replay_incompatible(
                    "invalid embedded track truncatedDistanceM",
                ));
            }
        }
        if !matches!(
            obj_get(first, "staticFeatures"),
            Some(JVal::Null | JVal::Obj(_))
        ) {
            return Err(EpisodeError::replay_incompatible(
                "invalid embedded track staticFeatures",
            ));
        }
        if !matches!(obj_get(first, "summary"), Some(JVal::Null | JVal::Obj(_))) {
            return Err(EpisodeError::replay_incompatible(
                "invalid embedded track summary",
            ));
        }
        let trk_sample_count = obj_get(first, "sampleCount")
            .and_then(JVal::as_u64)
            .and_then(|v| usize::try_from(v).ok());
        let trk_term = obj_get(first, "terminationKind")
            .and_then(JVal::as_str)
            .and_then(EpisodeTerminationKind::from_str);
        let trk_active_dur = obj_get(first, "activeExcitationDurationS").and_then(JVal::as_f64);
        let trk_total_dur = obj_get(first, "totalDurationS").and_then(JVal::as_f64);
        let trk_settling_s = match obj_get(first, "settlingTimeS") {
            Some(JVal::Null) => Ok(None),
            Some(v) => v
                .as_f64()
                .filter(|n| n.is_finite() && *n >= 0.0)
                .map(Some)
                .ok_or_else(|| {
                    EpisodeError::replay_incompatible("invalid embedded track settlingTimeS")
                }),
            None => Err(EpisodeError::replay_incompatible(
                "missing embedded track settlingTimeS",
            )),
        }?;
        let settle_matches = match (hdr_settling_s, trk_settling_s) {
            (None, None) => true,
            (Some(a), Some(b)) => (a - b).abs() <= 1e-9,
            _ => false,
        };
        let active_matches = trk_active_dur.is_some_and(|d| (d - hdr_active_dur).abs() <= 1e-9);
        let total_matches = trk_total_dur.is_some_and(|d| {
            validate_replay_duration(hdr_sample_count, d).is_ok()
                && (d - hdr_total_dur).abs() <= 1e-9
        });
        if trk_sample_count != Some(hdr_sample_count)
            || trk_term != Some(hdr_termination)
            || !active_matches
            || !total_matches
            || !settle_matches
        {
            return Err(EpisodeError::replay_incompatible(
                "replay header metadata does not match embedded FS02 track",
            ));
        }
        if expected_mode == EpisodeMode::SteadyTrim
            && failure_reason_is_null
            && (hdr_sample_count != 1 || hdr_termination != EpisodeTerminationKind::SteadyPoint)
        {
            return Err(EpisodeError::replay_incompatible(
                "steady_trim replay track must have sampleCount == 1 and steady_point termination",
            ));
        }
        json_lite::obj_insert(first, "geometrySnapshot", snap_val);
        json_lite::obj_insert(first, "inputHash", JVal::Str(hdr_input_hash.to_string()));
        let hdr_initial_trim = obj_get(hdr_obj, "initialTrim")
            .cloned()
            .unwrap_or(JVal::Null);
        json_lite::obj_insert(first, "initialTrim", hdr_initial_trim);
        if obj_get(first, "departureReason").is_none() {
            let derived_dep = obj_get(first, "summary")
                .and_then(|s| s.get("departure"))
                .and_then(|d| {
                    let kind = d.get("kind").and_then(JVal::as_str)?;
                    let reason = d.get("reason").and_then(JVal::as_str)?;
                    if kind != "none" && !reason.is_empty() {
                        Some(JVal::Str(reason.to_string()))
                    } else {
                        None
                    }
                })
                .unwrap_or(JVal::Null);
            json_lite::obj_insert(first, "departureReason", derived_dep);
        }
        if let Some(label) = label_override.map(str::trim).filter(|s| !s.is_empty()) {
            json_lite::obj_insert(first, "label", JVal::Str(label.to_string()));
        }
    }
    json_lite::obj_insert(meta_obj, "episodeEpoch", JVal::Uint(episode_epoch));
    json_lite::obj_insert(
        meta_obj,
        "sourceKind",
        JVal::Str(EpisodeSourceKind::ImportedFile.as_str().to_string()),
    );
    json_lite::obj_insert(meta_obj, "appVersion", JVal::Str(hdr_app_version.to_string()));
    json_lite::obj_insert(
        meta_obj,
        "protocolVersion",
        JVal::Uint(u64::from(PROTOCOL_VERSION)),
    );
    json_lite::obj_insert(meta_obj, "seed", JVal::Uint(hdr_seed));
    json_lite::obj_insert(
        meta_obj,
        "frameStride",
        JVal::Uint(FRAME_PAIR_SCALAR_COUNT as u64),
    );
    json_lite::obj_insert(
        meta_obj,
        "telemetryStride",
        JVal::Uint(TELEMETRY_SAMPLE_SCALAR_COUNT as u64),
    );

    let mut w = JsonWriter::with_capacity(meta_len + 2048);
    w.val(&meta_val);
    let patched_meta = w.finish();
    let patched_meta_bytes = patched_meta.as_bytes();
    let new_header_and_meta = EPISODE_BUNDLE_HEADER_BYTES
        .checked_add(patched_meta_bytes.len())
        .ok_or_else(|| EpisodeError::replay_incompatible("patched FS02 metadata overflow"))?;
    let new_payload_off = new_header_and_meta
        .checked_add(EPISODE_BUNDLE_ALIGNMENT_BYTES - 1)
        .map(|n| n & !(EPISODE_BUNDLE_ALIGNMENT_BYTES - 1))
        .ok_or_else(|| EpisodeError::replay_incompatible("patched FS02 offset overflow"))?;
    let patched_meta_len_u32 = u32::try_from(patched_meta_bytes.len())
        .map_err(|_| EpisodeError::replay_incompatible("patched FS02 metadata exceeds u32"))?;
    let new_payload_off_u32 = u32::try_from(new_payload_off)
        .map_err(|_| EpisodeError::replay_incompatible("patched FS02 offset exceeds u32"))?;
    let total_out_len = new_payload_off
        .checked_add(payload_slice.len())
        .ok_or_else(|| EpisodeError::replay_incompatible("patched FS02 output size overflow"))?;
    let mut out = Vec::with_capacity(total_out_len);
    let new_flags = orig_flags | EPISODE_BUNDLE_FLAG_IMPORTED_FILE;

    out.extend_from_slice(&EPISODE_BUNDLE_MAGIC);
    out.extend_from_slice(&EPISODE_BUNDLE_VERSION.to_le_bytes());
    out.extend_from_slice(&1_u32.to_le_bytes());
    out.extend_from_slice(&(FRAME_PAIR_SCALAR_COUNT as u32).to_le_bytes());
    out.extend_from_slice(&(TELEMETRY_SAMPLE_SCALAR_COUNT as u32).to_le_bytes());
    out.extend_from_slice(&sample_hz.to_le_bytes());
    out.extend_from_slice(&step_hz.to_le_bytes());
    out.extend_from_slice(&new_flags.to_le_bytes());
    out.extend_from_slice(&patched_meta_len_u32.to_le_bytes());
    out.extend_from_slice(&new_payload_off_u32.to_le_bytes());
    out.extend_from_slice(&(total_f_words as u32).to_le_bytes());
    out.extend_from_slice(&(total_t_words as u32).to_le_bytes());
    out.extend_from_slice(patched_meta_bytes);
    out.resize(new_payload_off, 0);
    out.extend_from_slice(payload_slice);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::{string::ToString, vec};
    use crate::curve::{
        AeroDisturbanceChannelV1, CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1,
        DecoupledGripChannelV1, DriverInputChannelV1, ExcitationDomain, PiecewiseCurveV1,
        RoadHeightChannelV1, WheelDispatchMode,
    };

    fn single_track_req(
        boundary: BoundaryConditionV1,
        setup: SetupV1,
        excitation: Option<ExcitationFunctionsV1>,
    ) -> EpisodeSolveRequest {
        EpisodeSolveRequest {
            episode_epoch: 1,
            tracks: vec![EpisodeTrackSpec {
                id: "main".to_string(),
                label: "Main".to_string(),
                vehicle: VehicleSpecV1::f1_2026_default(),
                setup,
            }],
            boundary,
            excitation,
            driver: DriverSpecV1::f1_2026_default(),
            step_hz: 500,
            seed: 0,
            chunk_samples: 64,
        }
    }

    #[test]
    fn no_active_excitation_solves_steady_point_single_frame() {
        let req = single_track_req(
            BoundaryConditionV1 {
                speed_kph: 180.0,
                speed_hold: true,
                ..BoundaryConditionV1::default()
            },
            SetupV1::f1_2026_default(),
            None,
        );
        let bundle = solve_episode_bundle(&req).unwrap();
        assert_eq!(bundle.mode, EpisodeMode::SteadyTrim);
        assert_eq!(bundle.tracks.len(), 1);
        let t = &bundle.tracks[0];
        assert_eq!(t.sample_count, 1);
        assert_eq!(t.termination_kind, EpisodeTerminationKind::SteadyPoint);
        assert_eq!(t.settling_time_s, None);
        assert_eq!(t.total_duration_s, 0.0);
    }

    #[test]
    fn scenario_1_kerb_strike_settles_endogenously() {
        let bump = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 8.0, y: 0.0 },
                CurveKeyframeV1 { x: 11.0, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(28.0),
                cycles: None,
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        };
        let exc = ExcitationFunctionsV1 {
            domain: ExcitationDomain::DistanceX,
            span: 20.0,
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::Left),
                corners: [Some(bump.clone()), None, Some(bump), None],
            }),
            grip: None,
            aero: None,
            driver: None,
        };
        let req = single_track_req(
            BoundaryConditionV1 {
                speed_kph: 144.0,
                speed_hold: true,
                ..BoundaryConditionV1::default()
            },
            SetupV1::f1_2026_default(),
            Some(exc),
        );
        let bundle = solve_episode_bundle(&req).unwrap();
        let t = &bundle.tracks[0];
        assert_eq!(t.termination_kind, EpisodeTerminationKind::Settled);
        let settle = t.settling_time_s.expect("settling_time_s recorded");
        assert!(
            (0.25..MAX_DECAY_TAIL_S).contains(&settle),
            "settle={settle}"
        );
        assert!(t.total_duration_s > t.active_excitation_duration_s);
    }

    #[test]
    fn scenario_2_step_steer_hold_settles_in_steady_corner() {
        let steer = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.0, y: 0.0 },
                CurveKeyframeV1 { x: 0.25, y: 3.0 },
                CurveKeyframeV1 { x: 1.0, y: 3.0 },
            ],
            segments: vec![
                CurveSegmentV1::new(CurveSegmentKind::Smooth),
                CurveSegmentV1::new(CurveSegmentKind::Linear),
            ],
            clamp_outside: Some(true),
        };
        let exc = ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 1.0,
            road: None,
            grip: None,
            aero: None,
            driver: Some(DriverInputChannelV1 {
                steer_deg: Some(steer),
                throttle: None,
                brake: None,
            }),
        };
        let req = single_track_req(
            BoundaryConditionV1 {
                speed_kph: 140.0,
                speed_hold: true,
                ..BoundaryConditionV1::default()
            },
            SetupV1::f1_2026_default(),
            Some(exc),
        );
        let bundle = solve_episode_bundle(&req).unwrap();
        let t = &bundle.tracks[0];
        assert_eq!(t.termination_kind, EpisodeTerminationKind::Settled);
        let settle = t.settling_time_s.expect("step steer settles");
        assert!(
            (0.25..MAX_DECAY_TAIL_S).contains(&settle),
            "settle={settle}"
        );
        let last_off = (t.sample_count - 1) * TELEMETRY_SAMPLE_SCALAR_COUNT;
        let final_ay_g = t.telemetry_f64[last_off + 50].abs();
        assert!(final_ay_g > 0.5, "steady turn must stay held: ay={final_ay_g}");
    }

    #[test]
    fn scenario_3_high_speed_liftoff_coast_settles_despite_aero_decay() {
        let throttle = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.0, y: 0.6 },
                CurveKeyframeV1 { x: 0.15, y: 0.0 },
                CurveKeyframeV1 { x: 0.8, y: 0.0 },
            ],
            segments: vec![
                CurveSegmentV1::new(CurveSegmentKind::Smooth),
                CurveSegmentV1::new(CurveSegmentKind::Linear),
            ],
            clamp_outside: Some(true),
        };
        let exc = ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 0.8,
            road: None,
            grip: None,
            aero: None,
            driver: Some(DriverInputChannelV1 {
                steer_deg: None,
                throttle: Some(throttle),
                brake: None,
            }),
        };
        let req = single_track_req(
            BoundaryConditionV1 {
                speed_kph: 260.0,
                speed_hold: false,
                ..BoundaryConditionV1::default()
            },
            SetupV1::f1_2026_default(),
            Some(exc),
        );
        let bundle = solve_episode_bundle(&req).unwrap();
        let t = &bundle.tracks[0];
        assert_eq!(t.termination_kind, EpisodeTerminationKind::Settled);
        let settle = t.settling_time_s.expect("coast settles");
        assert!(
            (0.25..MAX_DECAY_TAIL_S).contains(&settle),
            "settle={settle}"
        );
    }

    #[test]
    fn scenario_4_heavy_brake_to_stop_rebound_terminates_stopped_and_settled() {
        let brake = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.0, y: 0.85 },
                CurveKeyframeV1 { x: 200.0, y: 0.85 },
            ],
            segments: vec![CurveSegmentV1::new(CurveSegmentKind::Linear)],
            clamp_outside: Some(true),
        };
        let exc = ExcitationFunctionsV1 {
            domain: ExcitationDomain::DistanceX,
            span: 200.0,
            road: None,
            grip: None,
            aero: None,
            driver: Some(DriverInputChannelV1 {
                steer_deg: None,
                throttle: Some(PiecewiseCurveV1::linear(0.0, 0.0, 200.0, 0.0)),
                brake: Some(brake),
            }),
        };
        let req = single_track_req(
            BoundaryConditionV1 {
                speed_kph: 108.0,
                speed_hold: false,
                ..BoundaryConditionV1::default()
            },
            SetupV1::f1_2026_default(),
            Some(exc),
        );
        let bundle = solve_episode_bundle(&req).unwrap();
        let t = &bundle.tracks[0];
        assert_eq!(
            t.termination_kind,
            EpisodeTerminationKind::StoppedAndSettled
        );
        let settle = t.settling_time_s.expect("brake rebound settles");
        assert!(
            (0.25..MAX_DECAY_TAIL_S).contains(&settle),
            "settle={settle}"
        );
        assert!(t.truncated_distance_m.is_some_and(|d| d < 100.0));
    }

    #[test]
    fn scenario_5_ultra_soft_underdamped_hits_unsettled_tail_cap() {
        let bump = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.1, y: 0.0 },
                CurveKeyframeV1 { x: 0.4, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(12.0),
                cycles: None,
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        };
        let exc = ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 0.5,
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::All),
                corners: [
                    Some(bump.clone()),
                    Some(bump.clone()),
                    Some(bump.clone()),
                    Some(bump),
                ],
            }),
            grip: None,
            aero: None,
            driver: None,
        };
        let mut setup = SetupV1::f1_2026_default();
        setup.torsion_rate_f = 950.0;
        setup.torsion_rate_r = 1100.0;
        setup.damper_rate_f = 15.0;
        setup.damper_rate_r = 18.0;

        let req = single_track_req(BoundaryConditionV1::default(), setup, Some(exc));
        let bundle = solve_episode_bundle(&req).unwrap();
        let t = &bundle.tracks[0];
        assert_eq!(
            t.termination_kind,
            EpisodeTerminationKind::UnsettledTailCap,
            "reason={:?}, dur={}",
            t.failure_reason,
            t.total_duration_s
        );
        assert_eq!(t.settling_time_s, None);
        assert!((t.total_duration_s - (0.5 + MAX_DECAY_TAIL_S)).abs() <= 0.02);
    }

    #[test]
    fn multi_track_aligns_total_duration_to_slowest_track() {
        let bump = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.1, y: 0.0 },
                CurveKeyframeV1 { x: 0.35, y: 0.0 },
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
        let exc = ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 0.4,
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::All),
                corners: [
                    Some(bump.clone()),
                    Some(bump.clone()),
                    Some(bump.clone()),
                    Some(bump),
                ],
            }),
            grip: None,
            aero: None,
            driver: None,
        };
        let mut stiff = SetupV1::f1_2026_default();
        stiff.damper_rate_f *= 1.8;
        stiff.damper_rate_r *= 1.8;
        let mut soft = SetupV1::f1_2026_default();
        soft.damper_rate_f *= 0.25;
        soft.damper_rate_r *= 0.25;

        let req = EpisodeSolveRequest {
            episode_epoch: 7,
            tracks: vec![
                EpisodeTrackSpec {
                    id: "stiff".to_string(),
                    label: "Stiff".to_string(),
                    vehicle: VehicleSpecV1::f1_2026_default(),
                    setup: stiff,
                },
                EpisodeTrackSpec {
                    id: "soft".to_string(),
                    label: "Soft".to_string(),
                    vehicle: VehicleSpecV1::f1_2026_default(),
                    setup: soft,
                },
            ],
            boundary: BoundaryConditionV1::default(),
            excitation: Some(exc),
            driver: DriverSpecV1::f1_2026_default(),
            step_hz: 500,
            seed: 0,
            chunk_samples: 64,
        };
        let bundle = solve_episode_bundle(&req).unwrap();
        assert_eq!(bundle.tracks.len(), 2);
        assert_eq!(bundle.tracks[0].sample_count, bundle.tracks[1].sample_count);
        assert!(
            bundle.tracks[0].settling_time_s.unwrap() < bundle.tracks[1].settling_time_s.unwrap()
        );
    }

    #[cfg(feature = "wire")]
    #[test]
    fn fs02_v2_and_fs01rpl6_roundtrip_work_end_to_end() {
        let mut input = PhysicsInputV1::default();
        input.boundary.speed_kph = 150.0;
        input.boundary.speed_hold = true;
        let exported = export_episode_replay_v6(
            &input,
            500,
            42,
            "0.11.0",
            "2026-12-09T00:00:00Z",
        )
        .unwrap();
        assert_eq!(&exported.bytes[0..8], b"FS01RPL6");
        assert_eq!(exported.sample_count, 1);
        assert_eq!(exported.input_hash.len(), 64);

        let decoded_fs02 = decode_replay_v6_to_episode_bundle(&exported.bytes, 99).unwrap();
        assert_eq!(&decoded_fs02[0..4], b"FS02");
        assert_eq!(u32::from_le_bytes(decoded_fs02[4..8].try_into().unwrap()), 2);
        assert_eq!(u32::from_le_bytes(decoded_fs02[28..32].try_into().unwrap()) & 2, 2);
    }

    #[test]
    fn high_speed_high_g_steady_cornering_settles_without_unsettled_tail_cap() {
        let bump = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.05, y: 0.0 },
                CurveKeyframeV1 { x: 0.25, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(8.0),
                cycles: None,
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        };
        let exc = ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 0.35,
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::All),
                corners: [
                    Some(bump.clone()),
                    Some(bump.clone()),
                    Some(bump.clone()),
                    Some(bump),
                ],
            }),
            grip: None,
            aero: None,
            driver: None,
        };
        let boundary = BoundaryConditionV1 {
            speed_kph: 200.0,
            target_lat_g: 1.5,
            speed_hold: true,
            ..BoundaryConditionV1::default()
        };
        let req = single_track_req(boundary, SetupV1::f1_2026_default(), Some(exc));
        let bundle = solve_episode_bundle(&req).unwrap();
        let t = &bundle.tracks[0];
        assert_eq!(
            t.termination_kind,
            EpisodeTerminationKind::Settled,
            "high-G cornering must settle naturally instead of hitting UnsettledTailCap: dur={}, reason={:?}",
            t.total_duration_s,
            t.failure_reason
        );
        let settle = t.settling_time_s.expect("settling time present");
        assert!(
            settle < 2.5,
            "expected rapid cornering settle, got {settle}s"
        );
    }

    #[test]
    fn alignment_extension_respects_cancel_and_detects_departure() {
        let bump = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.05, y: 0.0 },
                CurveKeyframeV1 { x: 0.25, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(12.0),
                cycles: None,
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        };
        let exc = ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 0.3,
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::All),
                corners: [
                    Some(bump.clone()),
                    Some(bump.clone()),
                    Some(bump.clone()),
                    Some(bump),
                ],
            }),
            grip: None,
            aero: None,
            driver: None,
        };
        let spec = EpisodeTrackSpec {
            id: "main".to_string(),
            label: "Main".to_string(),
            vehicle: VehicleSpecV1::f1_2026_default(),
            setup: SetupV1::f1_2026_default(),
        };
        let mut stepper = EpisodeStepper::new(
            &spec,
            BoundaryConditionV1::default(),
            Some(&exc),
            EpisodeMode::Dynamic,
            500,
            false,
        )
        .unwrap();
        while !stepper.is_done() {
            let _ = stepper.step_samples(64);
        }
        let settled_samples = stepper.solved_samples();
        let cancel = AtomicBool::new(true);
        let completed = stepper.extend_to_aligned_samples_cancellable(
            settled_samples + 400,
            Some(&cancel),
        );
        assert!(!completed);
        assert_eq!(stepper.solved_samples(), settled_samples);

        stepper.sim.flags.boundary = true;
        let completed_dep = stepper.extend_to_aligned_samples_cancellable(
            settled_samples + 400,
            None,
        );
        assert!(completed_dep);
        let track = stepper.finish();
        assert_eq!(track.termination_kind, EpisodeTerminationKind::DepartedCutoff);
        assert_eq!(track.settling_time_s, None);
        assert!(track.sample_count < settled_samples + 400);
    }

    #[cfg(feature = "wire")]
    #[test]
    fn decode_replay_v6_rejects_crafted_meta_len_and_non_finite_payload_and_escapes_keys() {
        let mut input = PhysicsInputV1::default();
        input.boundary.speed_kph = 150.0;
        input.boundary.speed_hold = true;
        let exported = export_episode_replay_v6(
            &input,
            500,
            42,
            "0.11.0",
            "2026-12-09T00:00:00Z",
        )
        .unwrap();

        let (hdr_str, bundle_slice) = unwrap_fs01_replay_v6(&exported.bytes).unwrap();
        for crafted_meta_len in [0xFFFF_FFC9_u32, 0xFFFF_FFD0_u32, u32::MAX] {
            let mut bad_bundle = bundle_slice.to_vec();
            bad_bundle[32..36].copy_from_slice(&crafted_meta_len.to_le_bytes());
            let wrapped = wrap_fs01_replay_v6(hdr_str.as_bytes(), &bad_bundle).unwrap();
            let err = decode_replay_v6_to_episode_bundle(&wrapped, 1).unwrap_err();
            assert_eq!(err.code, "E_REPLAY_INCOMPATIBLE");
        }

        let payload_off = u32::from_le_bytes(bundle_slice[36..40].try_into().unwrap()) as usize;
        let mut nan_frame_bundle = bundle_slice.to_vec();
        nan_frame_bundle[payload_off..payload_off + 8].copy_from_slice(&f64::NAN.to_le_bytes());
        let wrapped_nan = wrap_fs01_replay_v6(hdr_str.as_bytes(), &nan_frame_bundle).unwrap();
        assert_eq!(
            decode_replay_v6_to_episode_bundle(&wrapped_nan, 1)
                .unwrap_err()
                .code,
            "E_REPLAY_INCOMPATIBLE"
        );

        let total_f_words = u32::from_le_bytes(bundle_slice[40..44].try_into().unwrap()) as usize;
        let tel_off = payload_off + total_f_words * 8;
        let mut inf_tel_bundle = bundle_slice.to_vec();
        inf_tel_bundle[tel_off..tel_off + 8].copy_from_slice(&f64::INFINITY.to_le_bytes());
        let wrapped_inf = wrap_fs01_replay_v6(hdr_str.as_bytes(), &inf_tel_bundle).unwrap();
        assert_eq!(
            decode_replay_v6_to_episode_bundle(&wrapped_inf, 1)
                .unwrap_err()
                .code,
            "E_REPLAY_INCOMPATIBLE"
        );

        let tricky = JVal::Obj(vec![(
            "bad\"key\\with\nctrl".to_string(),
            JVal::Str("val\"ok".to_string()),
        )]);
        let mut w = JsonWriter::new();
        w.val(&tricky);
        let reparsed = json_lite::parse(&w.finish()).expect("escaped key must produce valid json");
        assert_eq!(reparsed, tricky);
    }

    #[cfg(feature = "wire")]
    #[test]
    fn decode_replay_v6_allows_degraded_nan_slots_hardens_metadata_and_overrides_label() {
        let mut input = PhysicsInputV1::default();
        input.boundary.speed_kph = 150.0;
        input.boundary.speed_hold = true;
        input.setup.camber_shim_deg_f = -2.5;
        input.setup.camber_shim_deg_r = 1.5;
        let exported = export_episode_replay_v6(
            &input,
            500,
            42,
            "0.12.0",
            "2026-12-10T00:00:00Z",
        )
        .unwrap();

        let (hdr_str, bundle_slice) = unwrap_fs01_replay_v6(&exported.bytes).unwrap();
        let payload_off = u32::from_le_bytes(bundle_slice[36..40].try_into().unwrap()) as usize;

        let mut degraded_bundle = bundle_slice.to_vec();
        for slot in [86_usize, 89, 157, 160] {
            let off = payload_off + slot * 8;
            degraded_bundle[off..off + 8].copy_from_slice(&f64::NAN.to_le_bytes());
        }
        let wrapped_degraded = wrap_fs01_replay_v6(hdr_str.as_bytes(), &degraded_bundle).unwrap();
        let decoded = decode_replay_v6_to_episode_bundle_with_label(
            &wrapped_degraded,
            99,
            Some("  lap-shimmed.fs01replay  "),
        )
        .expect("degraded motion_ratio and rocker_residual_mm NaNs must decode cleanly");

        let dec_meta_len = u32::from_le_bytes(decoded[32..36].try_into().unwrap()) as usize;
        let dec_meta_str =
            core::str::from_utf8(&decoded[EPISODE_BUNDLE_HEADER_BYTES..EPISODE_BUNDLE_HEADER_BYTES + dec_meta_len])
                .unwrap();
        assert!(dec_meta_str.contains("\"episodeEpoch\":99,"));
        assert!(dec_meta_str.contains("\"stepHz\":500,"));
        assert!(dec_meta_str.contains("\"sampleHz\":100,"));
        assert!(dec_meta_str.contains("\"label\":\"lap-shimmed.fs01replay\""));
        let dec_meta = json_lite::parse(dec_meta_str).unwrap();
        assert_eq!(dec_meta.get("episodeEpoch"), Some(&JVal::Uint(99)));
        assert_eq!(dec_meta.get("stepHz"), Some(&JVal::Uint(500)));
        let corners = dec_meta
            .get("tracks")
            .and_then(JVal::as_array)
            .unwrap()[0]
            .get("geometrySnapshot")
            .and_then(|g| g.get("corners"))
            .and_then(JVal::as_array)
            .unwrap();
        assert!(
            (corners[0].get("camberShimRad").and_then(JVal::as_f64).unwrap() - 2.5 * DEG).abs()
                < 1e-12
        );
        assert!(
            (corners[1].get("camberShimRad").and_then(JVal::as_f64).unwrap() - (-2.5 * DEG)).abs()
                < 1e-12
        );
        assert!(
            (corners[2].get("camberShimRad").and_then(JVal::as_f64).unwrap() - (-1.5 * DEG)).abs()
                < 1e-12
        );
        assert!(
            (corners[3].get("camberShimRad").and_then(JVal::as_f64).unwrap() - 1.5 * DEG).abs()
                < 1e-12
        );

        let mut inf_allowed = bundle_slice.to_vec();
        let inf_off = payload_off + 157 * 8;
        inf_allowed[inf_off..inf_off + 8].copy_from_slice(&f64::INFINITY.to_le_bytes());
        let wrapped_inf = wrap_fs01_replay_v6(hdr_str.as_bytes(), &inf_allowed).unwrap();
        assert_eq!(
            decode_replay_v6_to_episode_bundle(&wrapped_inf, 1)
                .unwrap_err()
                .code,
            "E_REPLAY_INCOMPATIBLE"
        );

        let orig_meta_len = u32::from_le_bytes(bundle_slice[32..36].try_into().unwrap()) as usize;
        let orig_meta_str =
            core::str::from_utf8(&bundle_slice[EPISODE_BUNDLE_HEADER_BYTES..EPISODE_BUNDLE_HEADER_BYTES + orig_meta_len])
                .unwrap();
        let rebuild_with_meta = |mutated_meta: &str| -> Vec<u8> {
            let mb = mutated_meta.as_bytes();
            let new_off = (EPISODE_BUNDLE_HEADER_BYTES + mb.len() + 7) & !7;
            let mut b = Vec::with_capacity(new_off + (bundle_slice.len() - payload_off));
            b.extend_from_slice(&bundle_slice[0..32]);
            b.extend_from_slice(&(mb.len() as u32).to_le_bytes());
            b.extend_from_slice(&(new_off as u32).to_le_bytes());
            b.extend_from_slice(&bundle_slice[40..48]);
            b.extend_from_slice(mb);
            b.resize(new_off, 0);
            b.extend_from_slice(&bundle_slice[payload_off..]);
            wrap_fs01_replay_v6(hdr_str.as_bytes(), &b).unwrap()
        };

        for bad_meta in [
            orig_meta_str.replacen("\"frameWordOffset\":0", "\"frameWordOffset\":1", 1),
            orig_meta_str.replacen("\"telemetryWordOffset\":174", "\"telemetryWordOffset\":175", 1),
            orig_meta_str.replacen("\"id\":\"main\"", "\"id\":\"\"", 1),
            orig_meta_str.replacen("\"label\":\"Main\"", "\"label\":\"\"", 1),
            orig_meta_str.replacen("\"mode\":\"steady_trim\"", "\"mode\":\"dynamic\"", 1),
            orig_meta_str.replacen("\"stepHz\":500", "\"stepHz\":1000", 1),
            orig_meta_str.replacen("\"divergedAtSample\":null", "\"divergedAtSample\":999", 1),
            orig_meta_str.replacen("{", "{\"__proto__\":{},", 1),
        ] {
            let wrapped_bad = rebuild_with_meta(&bad_meta);
            assert_eq!(
                decode_replay_v6_to_episode_bundle(&wrapped_bad, 1)
                    .unwrap_err()
                    .code,
                "E_REPLAY_INCOMPATIBLE",
                "expected rejection for tampered meta: {bad_meta}"
            );
        }

        let bad_step_hz = json_lite::parse(
            r#"{"episodeEpoch":1,"tracks":[{"id":"main","label":"Main","vehicle":{},"setup":{}}],"stepHz":"bad","seed":0}"#,
        )
        .unwrap();
        assert_eq!(
            parse_episode_solve_request_lite(&bad_step_hz)
                .unwrap_err()
                .code,
            "E_BAD_CONFIG"
        );
        let proto_req = json_lite::parse(
            r#"{"episodeEpoch":1,"__proto__":{},"tracks":[{"id":"main","label":"Main","vehicle":{},"setup":{}}],"stepHz":500,"seed":0}"#,
        )
        .unwrap();
        assert_eq!(
            parse_episode_solve_request_lite(&proto_req)
                .unwrap_err()
                .code,
            "E_BAD_CONFIG"
        );

        let mut infeasible_input = PhysicsInputV1::default();
        infeasible_input.boundary.speed_kph = 200.0;
        infeasible_input.boundary.target_lat_g = 9.5;
        assert_eq!(
            export_episode_replay_v6(&infeasible_input, 500, 0, "0.12.0", "2026-12-10T00:00:00Z")
                .unwrap_err()
                .code,
            "E_INFEASIBLE"
        );
        let infeasible_req = single_track_req(
            infeasible_input.boundary,
            SetupV1::f1_2026_default(),
            None,
        );
        assert_eq!(EpisodeJob::new(infeasible_req).err().unwrap().code, "E_INFEASIBLE");
    }

    #[cfg(feature = "wire")]
    #[test]
    fn decode_replay_v6_enforces_duration_timebase_invariant() {
        assert!(validate_replay_duration(1, 0.0).is_ok());
        assert!(validate_replay_duration(15, 0.14).is_ok());
        assert!(validate_replay_duration(15, 0.14 + 5e-10).is_ok());
        assert!(validate_replay_duration(EPISODE_BUNDLE_MAX_SAMPLES, 60.0).is_ok());
        assert_eq!(
            validate_replay_duration(0, 0.0).unwrap_err().code,
            "E_REPLAY_INCOMPATIBLE"
        );
        assert_eq!(
            validate_replay_duration(EPISODE_BUNDLE_MAX_SAMPLES + 1, 60.01)
                .unwrap_err()
                .code,
            "E_REPLAY_INCOMPATIBLE"
        );
        assert_eq!(
            validate_replay_duration(1, -1e-12).unwrap_err().code,
            "E_REPLAY_INCOMPATIBLE"
        );
        assert_eq!(
            validate_replay_duration(15, f64::NAN).unwrap_err().code,
            "E_REPLAY_INCOMPATIBLE"
        );
        assert_eq!(
            validate_replay_duration(15, f64::INFINITY).unwrap_err().code,
            "E_REPLAY_INCOMPATIBLE"
        );
        assert_eq!(
            validate_replay_duration(15, 0.14 + 2e-9).unwrap_err().code,
            "E_REPLAY_INCOMPATIBLE"
        );

        let rewrite_durations = |exported_bytes: &[u8], hdr_dur: f64, trk_dur: f64| -> Vec<u8> {
            let (hdr_str, bundle_slice) = unwrap_fs01_replay_v6(exported_bytes).unwrap();
            let mut hdr_val = json_lite::parse(hdr_str).unwrap();
            json_lite::obj_insert(
                hdr_val.as_object_mut().unwrap(),
                "totalDurationS",
                JVal::Num(hdr_dur),
            );
            let mut hw = JsonWriter::with_capacity(hdr_str.len() + 32);
            hw.val(&hdr_val);
            let patched_hdr = hw.finish();

            let orig_meta_len = u32::from_le_bytes(bundle_slice[32..36].try_into().unwrap()) as usize;
            let orig_payload_off = u32::from_le_bytes(bundle_slice[36..40].try_into().unwrap()) as usize;
            let orig_meta_str = core::str::from_utf8(
                &bundle_slice[EPISODE_BUNDLE_HEADER_BYTES..EPISODE_BUNDLE_HEADER_BYTES + orig_meta_len],
            )
            .unwrap();
            let mut meta_val = json_lite::parse(orig_meta_str).unwrap();
            let first = meta_val
                .get_mut("tracks")
                .and_then(JVal::as_array_mut)
                .unwrap()[0]
                .as_object_mut()
                .unwrap();
            json_lite::obj_insert(first, "totalDurationS", JVal::Num(trk_dur));
            let mut mw = JsonWriter::with_capacity(orig_meta_len + 32);
            mw.val(&meta_val);
            let patched_meta = mw.finish();
            let mb = patched_meta.as_bytes();
            let new_off = (EPISODE_BUNDLE_HEADER_BYTES + mb.len() + 7) & !7;
            let mut b = Vec::with_capacity(new_off + (bundle_slice.len() - orig_payload_off));
            b.extend_from_slice(&bundle_slice[0..32]);
            b.extend_from_slice(&(mb.len() as u32).to_le_bytes());
            b.extend_from_slice(&(new_off as u32).to_le_bytes());
            b.extend_from_slice(&bundle_slice[40..48]);
            b.extend_from_slice(mb);
            b.resize(new_off, 0);
            b.extend_from_slice(&bundle_slice[orig_payload_off..]);
            wrap_fs01_replay_v6(patched_hdr.as_bytes(), &b).unwrap()
        };

        let mut steady_input = PhysicsInputV1::default();
        steady_input.boundary.speed_kph = 150.0;
        steady_input.boundary.speed_hold = true;
        let steady_exported = export_episode_replay_v6(
            &steady_input,
            500,
            7,
            "0.13.1",
            "2026-12-13T00:00:00Z",
        )
        .unwrap();
        let bad_steady = rewrite_durations(&steady_exported.bytes, 0.01, 0.01);
        assert_eq!(
            decode_replay_v6_to_episode_bundle_with_label(&bad_steady, 1, None)
                .unwrap_err()
                .code,
            "E_REPLAY_INCOMPATIBLE"
        );

        let bump = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.05, y: 0.0 },
                CurveKeyframeV1 { x: 0.2, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(15.0),
                cycles: None,
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        };
        let mut dyn_input = PhysicsInputV1::default();
        dyn_input.boundary.speed_kph = 120.0;
        dyn_input.boundary.speed_hold = true;
        dyn_input.excitation = Some(ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 0.25,
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::All),
                corners: [
                    Some(bump.clone()),
                    Some(bump.clone()),
                    Some(bump.clone()),
                    Some(bump),
                ],
            }),
            grip: None,
            aero: None,
            driver: None,
        });
        let dyn_exported = export_episode_replay_v6(
            &dyn_input,
            500,
            7,
            "0.13.1",
            "2026-12-13T00:00:00Z",
        )
        .unwrap();
        assert!(dyn_exported.sample_count > 1);
        let expected_dur =
            (dyn_exported.sample_count - 1) as f64 / f64::from(EPISODE_BUNDLE_SAMPLE_HZ);

        let within_tol = rewrite_durations(
            &dyn_exported.bytes,
            expected_dur + 5e-10,
            expected_dur + 5e-10,
        );
        assert!(decode_replay_v6_to_episode_bundle_with_label(&within_tol, 2, None).is_ok());

        for (hdr_dur, trk_dur) in [
            (expected_dur + 2e-9, expected_dur + 2e-9),
            (expected_dur + 0.01, expected_dur + 0.01),
            (expected_dur + 8e-10, expected_dur + 1.6e-9),
        ] {
            let tampered = rewrite_durations(&dyn_exported.bytes, hdr_dur, trk_dur);
            assert_eq!(
                decode_replay_v6_to_episode_bundle_with_label(&tampered, 3, None)
                    .unwrap_err()
                    .code,
                "E_REPLAY_INCOMPATIBLE"
            );
        }
    }

    #[test]
    fn multi_track_episode_job_steps_alignment_in_chunks_before_finish() {
        let bump = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.1, y: 0.0 },
                CurveKeyframeV1 { x: 0.35, y: 0.0 },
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
        let exc = ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 0.4,
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::All),
                corners: [
                    Some(bump.clone()),
                    Some(bump.clone()),
                    Some(bump.clone()),
                    Some(bump),
                ],
            }),
            grip: None,
            aero: None,
            driver: None,
        };
        let mut stiff = SetupV1::f1_2026_default();
        stiff.damper_rate_f *= 1.8;
        stiff.damper_rate_r *= 1.8;
        let mut soft = SetupV1::f1_2026_default();
        soft.damper_rate_f *= 0.25;
        soft.damper_rate_r *= 0.25;

        let req = EpisodeSolveRequest {
            episode_epoch: 17,
            tracks: vec![
                EpisodeTrackSpec {
                    id: "stiff".to_string(),
                    label: "Stiff".to_string(),
                    vehicle: VehicleSpecV1::f1_2026_default(),
                    setup: stiff,
                },
                EpisodeTrackSpec {
                    id: "soft".to_string(),
                    label: "Soft".to_string(),
                    vehicle: VehicleSpecV1::f1_2026_default(),
                    setup: soft,
                },
            ],
            boundary: BoundaryConditionV1::default(),
            excitation: Some(exc),
            driver: DriverSpecV1::f1_2026_default(),
            step_hz: 500,
            seed: 0,
            chunk_samples: 32,
        };

        let mut job = EpisodeJob::new(req.clone()).unwrap();
        let mut prev_progress = 0.0_f64;
        let mut saw_track0_alignment_chunk = false;
        let mut saw_track1 = false;
        while !job.is_done() {
            let step = job.step_chunk_with(32, |_, _| {});
            assert!(step.progress >= prev_progress - 1e-12);
            prev_progress = step.progress;
            if step.track_index == 1 {
                saw_track1 = true;
            } else if saw_track1 && step.track_index == 0 && step.chunk_sample_count > 0 {
                saw_track0_alignment_chunk = true;
            }
        }
        assert!(saw_track0_alignment_chunk);
        assert_eq!(prev_progress, 1.0);
        let chunked = job.finish();
        let direct = solve_episode_bundle(&req).unwrap();
        assert_eq!(chunked.tracks[0].sample_count, chunked.tracks[1].sample_count);
        for track_idx in 0..2 {
            assert_eq!(
                chunked.tracks[track_idx].frames_f64.len(),
                direct.tracks[track_idx].frames_f64.len()
            );
            for (a, b) in chunked.tracks[track_idx]
                .frames_f64
                .iter()
                .zip(direct.tracks[track_idx].frames_f64.iter())
            {
                assert_eq!(a.to_bits(), b.to_bits());
            }
            for (a, b) in chunked.tracks[track_idx]
                .telemetry_f64
                .iter()
                .zip(direct.tracks[track_idx].telemetry_f64.iter())
            {
                assert_eq!(a.to_bits(), b.to_bits());
            }
        }
    }

    fn flat_curve(span: Scalar, value: Scalar, clamp_outside: bool) -> PiecewiseCurveV1 {
        PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.0, y: value },
                CurveKeyframeV1 { x: span, y: value },
            ],
            segments: vec![CurveSegmentV1::new(CurveSegmentKind::Linear)],
            clamp_outside: Some(clamp_outside),
        }
    }

    fn neutral_zero_driver(span: Scalar, clamp_outside: bool) -> DriverInputChannelV1 {
        DriverInputChannelV1 {
            steer_deg: Some(flat_curve(span, 0.0, clamp_outside)),
            throttle: Some(flat_curve(span, 0.0, clamp_outside)),
            brake: Some(flat_curve(span, 0.0, clamp_outside)),
        }
    }

    fn assert_f64_slices_bit_eq(a: &[f64], b: &[f64], label: &str) {
        assert_eq!(a.len(), b.len(), "{label}: length mismatch");
        for (idx, (x, y)) in a.iter().zip(b.iter()).enumerate() {
            assert_eq!(
                x.to_bits(),
                y.to_bits(),
                "{label}[{idx}]: {x:?} != {y:?}"
            );
        }
    }

    fn wheel_local_steer_deg_from_frame(
        frames_f64: &[f64],
        sample_idx: usize,
        corner_idx: usize,
    ) -> Scalar {
        let off = sample_idx * FRAME_PAIR_SCALAR_COUNT;
        let bq = Quat::new(
            frames_f64[off + 8],
            frames_f64[off + 9],
            frames_f64[off + 10],
            frames_f64[off + 11],
        );
        let w_off = off + 34 + corner_idx * 4;
        let wq = Quat::new(
            frames_f64[w_off],
            frames_f64[w_off + 1],
            frames_f64[w_off + 2],
            frames_f64[w_off + 3],
        );
        let bq_conj = Quat::new(bq.w, -bq.x, -bq.y, -bq.z);
        let local_q = crate::dynamics::quat_mul(bq_conj, wq);
        crate::suspension::wheel_steer(local_q) * RAD
    }

    #[test]
    fn neutral_one_second_excitation_settles_at_exact_0_250s_and_126_frames() {
        let flat_1s = flat_curve(1.0, 0.0, false);
        let exc_1s = ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 1.0,
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::All),
                corners: [
                    Some(flat_1s.clone()),
                    Some(flat_1s.clone()),
                    Some(flat_1s.clone()),
                    Some(flat_1s),
                ],
            }),
            grip: None,
            aero: None,
            driver: None,
        };

        let boundaries = [
            BoundaryConditionV1::default(),
            BoundaryConditionV1 {
                speed_kph: 200.0,
                speed_hold: true,
                ..BoundaryConditionV1::default()
            },
            BoundaryConditionV1 {
                speed_kph: 200.0,
                target_lat_g: 1.8,
                speed_hold: true,
                ..BoundaryConditionV1::default()
            },
        ];

        for boundary in boundaries {
            let req = single_track_req(boundary, SetupV1::f1_2026_default(), Some(exc_1s.clone()));
            let bundle = solve_episode_bundle(&req).unwrap();
            let t = &bundle.tracks[0];
            assert_eq!(t.termination_kind, EpisodeTerminationKind::Settled);
            assert_eq!(
                t.sample_count, 126,
                "1.00 s neutral excitation must require 126 frames (speed={}, lat_g={})",
                boundary.speed_kph, boundary.target_lat_g
            );
            assert!((t.active_excitation_duration_s - 1.0).abs() <= 1e-12);
            assert!((t.total_duration_s - 1.25).abs() <= 1e-12);
            let settle = t.settling_time_s.expect("settling_time_s present");
            assert!(
                settle >= 0.25 && (settle - 0.25).abs() <= 1e-12,
                "expected exact 0.250 s post-excitation dwell, got {settle}"
            );
        }

        let flat_unaligned = flat_curve(0.354, 0.0, false);
        let exc_unaligned = ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 0.354,
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::All),
                corners: [
                    Some(flat_unaligned.clone()),
                    Some(flat_unaligned.clone()),
                    Some(flat_unaligned.clone()),
                    Some(flat_unaligned),
                ],
            }),
            grip: None,
            aero: None,
            driver: None,
        };
        let req_unaligned = single_track_req(
            BoundaryConditionV1::default(),
            SetupV1::f1_2026_default(),
            Some(exc_unaligned),
        );
        let bundle_unaligned = solve_episode_bundle(&req_unaligned).unwrap();
        let tu = &bundle_unaligned.tracks[0];
        assert_eq!(tu.termination_kind, EpisodeTerminationKind::Settled);
        assert_eq!(tu.sample_count, 62);
        let settle_u = tu.settling_time_s.expect("unaligned settling_time_s present");
        assert!(
            settle_u >= 0.25,
            "post-excitation dwell must never be < 0.250 s, got {settle_u}"
        );
    }

    #[test]
    fn kerb_strike_none_vs_zero_driver_is_bit_identical_and_exhibits_natural_bump_steer() {
        let time_bump = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.15, y: 0.0 },
                CurveKeyframeV1 { x: 0.35, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(28.0),
                cycles: None,
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        };
        let time_road = RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Left),
            corners: [Some(time_bump.clone()), None, Some(time_bump), None],
        };

        let dist_bump = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 8.0, y: 0.0 },
                CurveKeyframeV1 { x: 11.0, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(28.0),
                cycles: None,
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        };
        let dist_road = RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Left),
            corners: [Some(dist_bump.clone()), None, Some(dist_bump), None],
        };

        let cases = [
            (
                "time_straight_clamped",
                BoundaryConditionV1 {
                    speed_kph: 144.0,
                    speed_hold: true,
                    ..BoundaryConditionV1::default()
                },
                ExcitationDomain::TimeT,
                0.60,
                time_road.clone(),
                true,
            ),
            (
                "time_straight_unclamped",
                BoundaryConditionV1 {
                    speed_kph: 144.0,
                    speed_hold: true,
                    ..BoundaryConditionV1::default()
                },
                ExcitationDomain::TimeT,
                0.60,
                time_road.clone(),
                false,
            ),
            (
                "time_corner_clamped",
                BoundaryConditionV1 {
                    speed_kph: 200.0,
                    target_lat_g: 1.5,
                    speed_hold: true,
                    ..BoundaryConditionV1::default()
                },
                ExcitationDomain::TimeT,
                0.60,
                time_road.clone(),
                true,
            ),
            (
                "time_corner_unclamped",
                BoundaryConditionV1 {
                    speed_kph: 200.0,
                    target_lat_g: 1.5,
                    speed_hold: true,
                    ..BoundaryConditionV1::default()
                },
                ExcitationDomain::TimeT,
                0.60,
                time_road,
                false,
            ),
            (
                "distance_straight_clamped",
                BoundaryConditionV1 {
                    speed_kph: 144.0,
                    speed_hold: true,
                    ..BoundaryConditionV1::default()
                },
                ExcitationDomain::DistanceX,
                20.0,
                dist_road,
                true,
            ),
        ];

        for (label, boundary, domain, span, road, clamp_outside) in cases {
            let exc_none = ExcitationFunctionsV1 {
                domain,
                span,
                road: Some(road.clone()),
                grip: None,
                aero: None,
                driver: None,
            };
            let exc_zero = ExcitationFunctionsV1 {
                domain,
                span,
                road: Some(road),
                grip: None,
                aero: None,
                driver: Some(neutral_zero_driver(span, clamp_outside)),
            };

            let b_none = solve_episode_bundle(&single_track_req(
                boundary,
                SetupV1::f1_2026_default(),
                Some(exc_none),
            ))
            .unwrap();
            let b_zero = solve_episode_bundle(&single_track_req(
                boundary,
                SetupV1::f1_2026_default(),
                Some(exc_zero),
            ))
            .unwrap();

            let t_none = &b_none.tracks[0];
            let t_zero = &b_zero.tracks[0];
            assert_eq!(t_none.sample_count, t_zero.sample_count, "{label}: sample_count");
            assert_eq!(
                t_none.termination_kind, t_zero.termination_kind,
                "{label}: termination_kind"
            );
            assert_eq!(
                t_none.settling_time_s.map(f64::to_bits),
                t_zero.settling_time_s.map(f64::to_bits),
                "{label}: settling_time_s"
            );
            assert_f64_slices_bit_eq(&t_none.frames_f64, &t_zero.frames_f64, label);
            assert_f64_slices_bit_eq(&t_none.telemetry_f64, &t_zero.telemetry_f64, label);

            #[cfg(feature = "wire")]
            {
                let fs02_none = encode_episode_bundle_binary(&b_none);
                let fs02_zero = encode_episode_bundle_binary(&b_zero);
                let off_none = u32::from_le_bytes(fs02_none[36..40].try_into().unwrap()) as usize;
                let off_zero = u32::from_le_bytes(fs02_zero[36..40].try_into().unwrap()) as usize;
                assert_eq!(&fs02_none[0..32], &fs02_zero[0..32], "{label}: FS02 header must match");
                assert_eq!(&fs02_none[40..48], &fs02_zero[40..48], "{label}: FS02 word counts must match");
                assert_eq!(
                    &fs02_none[off_none..],
                    &fs02_zero[off_zero..],
                    "{label}: FS02 binary payload must be bit-identical"
                );
            }

            let toe0 = wheel_local_steer_deg_from_frame(&t_none.frames_f64, 0, 0);
            let max_bump_steer_deg = (1..t_none.sample_count)
                .map(|s| (wheel_local_steer_deg_from_frame(&t_none.frames_f64, s, 0) - toe0).abs())
                .fold(0.0_f64, f64::max);
            assert!(
                max_bump_steer_deg > 1e-3,
                "{label}: expected non-zero natural bump-steer over 28 mm kerb, got {max_bump_steer_deg} deg"
            );
        }
    }

    #[test]
    fn open_loop_zero_excitation_equivalence_and_sub_1e12_internal_state_drift() {
        let regimes = [
            (
                "straight_200kph",
                BoundaryConditionV1 {
                    speed_kph: 200.0,
                    target_lat_g: 0.0,
                    speed_hold: true,
                    ..BoundaryConditionV1::default()
                },
            ),
            (
                "corner_200kph_1p8g",
                BoundaryConditionV1 {
                    speed_kph: 200.0,
                    target_lat_g: 1.8,
                    speed_hold: true,
                    ..BoundaryConditionV1::default()
                },
            ),
        ];

        for (label, boundary) in regimes {
            let flat_road_1s = flat_curve(1.0, 0.0, true);
            let flat_grip_1s = flat_curve(1.0, 1.0, true);
            let exc_driver_none = ExcitationFunctionsV1 {
                domain: ExcitationDomain::TimeT,
                span: 1.0,
                road: Some(RoadHeightChannelV1 {
                    dispatch_mode: Some(WheelDispatchMode::All),
                    corners: [
                        Some(flat_road_1s.clone()),
                        Some(flat_road_1s.clone()),
                        Some(flat_road_1s.clone()),
                        Some(flat_road_1s.clone()),
                    ],
                }),
                grip: None,
                aero: None,
                driver: None,
            };
            let exc_all_zero = ExcitationFunctionsV1 {
                domain: ExcitationDomain::TimeT,
                span: 1.0,
                road: Some(RoadHeightChannelV1 {
                    dispatch_mode: Some(WheelDispatchMode::All),
                    corners: [
                        Some(flat_road_1s.clone()),
                        Some(flat_road_1s.clone()),
                        Some(flat_road_1s.clone()),
                        Some(flat_road_1s),
                    ],
                }),
                grip: Some(DecoupledGripChannelV1 {
                    dispatch_mode: Some(WheelDispatchMode::All),
                    corners: [
                        Some(flat_grip_1s.clone()),
                        Some(flat_grip_1s.clone()),
                        Some(flat_grip_1s.clone()),
                        Some(flat_grip_1s),
                    ],
                }),
                aero: Some(AeroDisturbanceChannelV1 {
                    cl_scale: Some(flat_curve(1.0, 1.0, true)),
                    cop_delta_pct: Some(flat_curve(1.0, 0.0, true)),
                }),
                driver: Some(neutral_zero_driver(1.0, true)),
            };

            let b_none = solve_episode_bundle(&single_track_req(
                boundary,
                SetupV1::f1_2026_default(),
                Some(exc_driver_none),
            ))
            .unwrap();
            let b_zero = solve_episode_bundle(&single_track_req(
                boundary,
                SetupV1::f1_2026_default(),
                Some(exc_all_zero),
            ))
            .unwrap();

            assert_eq!(b_none.tracks[0].sample_count, 126, "{label}: sample_count");
            assert_eq!(b_zero.tracks[0].sample_count, 126, "{label}: sample_count");
            assert_eq!(b_none.tracks[0].termination_kind, EpisodeTerminationKind::Settled);
            assert_eq!(b_zero.tracks[0].termination_kind, EpisodeTerminationKind::Settled);
            assert_f64_slices_bit_eq(
                &b_none.tracks[0].frames_f64,
                &b_zero.tracks[0].frames_f64,
                label,
            );
            assert_f64_slices_bit_eq(
                &b_none.tracks[0].telemetry_f64,
                &b_zero.tracks[0].telemetry_f64,
                label,
            );
            #[cfg(feature = "wire")]
            {
                let fs02_none = encode_episode_bundle_binary(&b_none);
                let fs02_zero = encode_episode_bundle_binary(&b_zero);
                let off_none = u32::from_le_bytes(fs02_none[36..40].try_into().unwrap()) as usize;
                let off_zero = u32::from_le_bytes(fs02_zero[36..40].try_into().unwrap()) as usize;
                assert_eq!(&fs02_none[0..32], &fs02_zero[0..32], "{label}: FS02 header must match");
                assert_eq!(&fs02_none[40..48], &fs02_zero[40..48], "{label}: FS02 word counts must match");
                assert_eq!(
                    &fs02_none[off_none..],
                    &fs02_zero[off_zero..],
                    "{label}: FS02 binary payload must be bit-identical"
                );
            }

            let spec = EpisodeTrackSpec {
                id: "main".to_string(),
                label: "Main".to_string(),
                vehicle: VehicleSpecV1::f1_2026_default(),
                setup: SetupV1::f1_2026_default(),
            };
            let exc_zero_2s = ExcitationFunctionsV1 {
                domain: ExcitationDomain::TimeT,
                span: 2.0,
                road: None,
                grip: None,
                aero: None,
                driver: Some(neutral_zero_driver(2.0, true)),
            };

            let mut stepper_none = EpisodeStepper::new(
                &spec,
                boundary,
                None,
                EpisodeMode::Dynamic,
                500,
                false,
            )
            .unwrap();
            let mut stepper_zero = EpisodeStepper::new(
                &spec,
                boundary,
                Some(&exc_zero_2s),
                EpisodeMode::Dynamic,
                500,
                false,
            )
            .unwrap();
            assert!(stepper_none.begin_alignment_extension(201));
            assert!(stepper_zero.begin_alignment_extension(201));

            let _ = stepper_none.step_samples(1);
            let _ = stepper_zero.step_samples(1);
            let y0 = stepper_none.sim.state.position.y;
            let euler0 = crate::dynamics::euler_from_quat(stepper_none.sim.state.quaternion);
            let omega0 = stepper_none.sim.state.omega_body;
            let wheel_omega0 = stepper_none.sim.state.wheel_omega;
            let kappa0 = stepper_none.sim.tire_state.kappa;
            let sigma_y0 = stepper_none.sim.tire_state.sigma_y;
            let speed0 = scalar::js_hypot2(
                stepper_none.sim.state.velocity.x,
                stepper_none.sim.state.velocity.z,
            );
            let vx0 = stepper_none.sim.state.velocity.x;
            let vz0 = stepper_none.sim.state.velocity.z;
            let v_fwd0 = stepper_none.eval.body_forward_speed;
            let v_lat0 = stepper_none.eval.velocity.x * stepper_none.eval.body_right[0]
                + stepper_none.eval.velocity.z * stepper_none.eval.body_right[1];
            let beta0_rad = compute_sideslip_deg(&stepper_none.eval) * DEG;
            let yaw_rate0 = stepper_none.eval.omega_road.y;

            let mut max_drift = 0.0_f64;
            for _ in 1..201 {
                let _ = stepper_none.step_samples(1);
                let _ = stepper_zero.step_samples(1);
                for st in [&stepper_none, &stepper_zero] {
                    let e = crate::dynamics::euler_from_quat(st.sim.state.quaternion);
                    let speed =
                        scalar::js_hypot2(st.sim.state.velocity.x, st.sim.state.velocity.z);
                    let v_lat = st.eval.velocity.x * st.eval.body_right[0]
                        + st.eval.velocity.z * st.eval.body_right[1];
                    let beta_rad = compute_sideslip_deg(&st.eval) * DEG;
                    let mut d = (st.sim.state.position.y - y0).abs();
                    d = d.max((e.y - euler0.y).abs());
                    d = d.max((e.z - euler0.z).abs());
                    d = d.max((st.sim.state.omega_body.x - omega0.x).abs());
                    d = d.max((st.sim.state.omega_body.y - omega0.y).abs());
                    d = d.max((st.sim.state.omega_body.z - omega0.z).abs());
                    d = d.max((st.eval.omega_road.y - yaw_rate0).abs());
                    d = d.max((speed - speed0).abs());
                    d = d.max((st.eval.body_forward_speed - v_fwd0).abs());
                    d = d.max((v_lat - v_lat0).abs());
                    d = d.max((beta_rad - beta0_rad).abs());
                    if boundary.target_lat_g.abs() <= 1e-12 {
                        d = d.max((st.sim.state.velocity.x - vx0).abs());
                        d = d.max((st.sim.state.velocity.z - vz0).abs());
                    }
                    for i in 0..4 {
                        d = d.max((st.sim.state.wheel_omega[i] - wheel_omega0[i]).abs());
                        d = d.max((st.sim.tire_state.kappa[i] - kappa0[i]).abs());
                        d = d.max((st.sim.tire_state.sigma_y[i] - sigma_y0[i]).abs());
                    }
                    max_drift = max_drift.max(d);
                }
            }
            assert!(
                max_drift < 1e-12,
                "{label}: internal state drift over 2.0 s exceeded 1e-12: max_drift={max_drift:.3e}"
            );

            let t_none = stepper_none.finish();
            let t_zero = stepper_zero.finish();
            assert_eq!(t_none.sample_count, 201);
            assert_eq!(t_zero.sample_count, 201);
            assert_f64_slices_bit_eq(&t_none.frames_f64, &t_zero.frames_f64, label);
            assert_eq!(t_none.telemetry_f64.len(), t_zero.telemetry_f64.len());
            for (idx, (a, b)) in t_none
                .telemetry_f64
                .iter()
                .zip(t_zero.telemetry_f64.iter())
                .enumerate()
            {
                if idx % TELEMETRY_SAMPLE_SCALAR_COUNT == 4 {
                    let fa = *a as u32;
                    let fb = *b as u32;
                    assert_eq!(fa & !4, fb & !4, "{label}: flags mismatch at slot {idx}");
                } else {
                    assert_eq!(
                        a.to_bits(),
                        b.to_bits(),
                        "{label}: telemetry[{idx}] mismatch ({a:?} != {b:?})"
                    );
                }
            }
        }
    }

    #[test]
    fn episode_driver_f1_benchmark_writes_words_84_to_86_and_summary_peaks() {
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
        let exc = ExcitationFunctionsV1 {
            domain: ExcitationDomain::DistanceX,
            span: 25.0,
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::Left),
                corners: [Some(bump.clone()), None, Some(bump), None],
            }),
            grip: None,
            aero: None,
            driver: None,
        };
        let boundary = BoundaryConditionV1 {
            speed_kph: 200.0,
            target_lat_g: 1.8,
            speed_hold: true,
            ..BoundaryConditionV1::default()
        };
        let req_open = single_track_req(boundary, SetupV1::f1_2026_default(), Some(exc.clone()));
        let mut req_f1 = single_track_req(boundary, SetupV1::f1_2026_default(), Some(exc));
        req_f1.driver.mode = crate::config::DriverModeV1::F1Benchmark;

        let b_open = solve_episode_bundle(&req_open).unwrap();
        let b_f1 = solve_episode_bundle(&req_f1).unwrap();
        let t_open = &b_open.tracks[0];
        let t_f1 = &b_f1.tracks[0];
        assert_eq!(t_open.telemetry_f64.len(), t_open.sample_count * 87);
        assert_eq!(t_f1.telemetry_f64.len(), t_f1.sample_count * 87);
        for chunk in t_open.telemetry_f64.chunks_exact(87) {
            assert_eq!(chunk[84], 0.0);
            assert_eq!(chunk[85], 0.0);
        }
        let s_open = t_open.summary.as_ref().expect("open summary");
        let s_f1 = t_f1.summary.as_ref().expect("f1 summary");
        assert_eq!(s_open.peak_steer_correction_deg, 0.0);
        assert!(s_f1.peak_steer_correction_deg > 0.05);
        assert!(s_f1.peak_lateral_drift_m > 0.0);
        assert!(s_f1.peak_lateral_drift_m < s_open.peak_lateral_drift_m);
    }

    #[cfg(feature = "wire")]
    #[test]
    fn fs02_solved_compare_bundle_carries_complete_per_track_replay_metadata() {
        let bump = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.05, y: 0.0 },
                CurveKeyframeV1 { x: 0.25, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(20.0),
                cycles: None,
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        };
        let exc = ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 0.35,
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::All),
                corners: [
                    Some(bump.clone()),
                    Some(bump.clone()),
                    Some(bump.clone()),
                    Some(bump),
                ],
            }),
            grip: None,
            aero: None,
            driver: None,
        };
        let mut stiff = SetupV1::f1_2026_default();
        stiff.damper_rate_f *= 1.6;
        stiff.damper_rate_r *= 1.6;
        let mut soft = SetupV1::f1_2026_default();
        soft.damper_rate_f *= 0.35;
        soft.damper_rate_r *= 0.35;
        let req = EpisodeSolveRequest {
            episode_epoch: 42,
            tracks: vec![
                EpisodeTrackSpec {
                    id: "stiff".to_string(),
                    label: "Stiff".to_string(),
                    vehicle: VehicleSpecV1::f1_2026_default(),
                    setup: stiff,
                },
                EpisodeTrackSpec {
                    id: "soft".to_string(),
                    label: "Soft".to_string(),
                    vehicle: VehicleSpecV1::f1_2026_default(),
                    setup: soft,
                },
            ],
            boundary: BoundaryConditionV1 {
                speed_kph: 160.0,
                speed_hold: true,
                ..BoundaryConditionV1::default()
            },
            excitation: Some(exc.clone()),
            driver: DriverSpecV1::f1_2026_default(),
            step_hz: 500,
            seed: 12345,
            chunk_samples: 64,
        };
        let bundle = solve_episode_bundle(&req).unwrap();
        let bytes = encode_episode_bundle_binary(&bundle);
        let meta_len = u32::from_le_bytes(bytes[32..36].try_into().unwrap()) as usize;
        let meta_str = core::str::from_utf8(
            &bytes[EPISODE_BUNDLE_HEADER_BYTES..EPISODE_BUNDLE_HEADER_BYTES + meta_len],
        )
        .unwrap();
        let meta = json_lite::parse(meta_str).unwrap();
        assert_eq!(meta.get("appVersion").and_then(JVal::as_str), Some(env!("CARGO_PKG_VERSION")));
        assert_eq!(meta.get("protocolVersion").and_then(JVal::as_u64), Some(u64::from(PROTOCOL_VERSION)));
        assert_eq!(meta.get("seed").and_then(JVal::as_u64), Some(12345));
        assert_eq!(meta.get("stepHz").and_then(JVal::as_u64), Some(500));
        assert_eq!(meta.get("sampleHz").and_then(JVal::as_u64), Some(100));
        assert_eq!(meta.get("frameStride").and_then(JVal::as_u64), Some(FRAME_PAIR_SCALAR_COUNT as u64));
        assert_eq!(
            meta.get("telemetryStride").and_then(JVal::as_u64),
            Some(TELEMETRY_SAMPLE_SCALAR_COUNT as u64)
        );
        let tracks = meta.get("tracks").and_then(JVal::as_array).unwrap();
        assert_eq!(tracks.len(), 2);
        let mut hashes = Vec::new();
        for (idx, tr) in tracks.iter().enumerate() {
            let snap_val = tr
                .get("geometrySnapshot")
                .and_then(|g| g.get("inputSnapshot"))
                .expect("every solved track must carry inputSnapshot");
            let parsed_input = wire::parse_physics_input_lite(snap_val, "inputSnapshot").unwrap();
            let expected_hash = physics_input_hash_hex(&parsed_input, 500, 12345).unwrap();
            let actual_hash = tr.get("inputHash").and_then(JVal::as_str).unwrap();
            assert_eq!(actual_hash, expected_hash);
            assert!(tr.get("initialTrim").and_then(JVal::as_object).is_some());
            assert!(tr.get("departureReason").is_some());
            assert!(tr.get("summary").and_then(JVal::as_object).is_some());
            let sc = tr.get("sampleCount").and_then(JVal::as_u64).unwrap() as usize;
            let dur = tr.get("totalDurationS").and_then(JVal::as_f64).unwrap();
            validate_replay_duration(sc, dur).unwrap();
            assert_eq!(parsed_input.setup.damper_rate_f, req.tracks[idx].setup.damper_rate_f);
            hashes.push(actual_hash.to_string());
        }
        assert_ne!(hashes[0], hashes[1]);
    }
}
