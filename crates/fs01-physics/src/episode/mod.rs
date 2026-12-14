extern crate alloc;

#[cfg(feature = "wire")]
mod replay_v6;
mod runner;
mod termination;

#[cfg(feature = "wire")]
pub use replay_v6::{
    decode_replay_v6_to_episode_bundle, decode_replay_v6_to_episode_bundle_with_label,
    export_episode_replay_v6, export_episode_replay_v6_from_json,
    parse_episode_replay_export_request_lite, EpisodeReplayExportRequest, ExportedReplayV6,
};
#[cfg(feature = "wire")]
pub use runner::{
    encode_episode_bundle_binary, parse_episode_solve_request_lite, run_self_tests_from_json,
    write_episode_job_step_json,
};
#[cfg(feature = "rayon")]
pub use runner::{
    solve_episode_bundle_parallel, solve_episode_bundle_parallel_cancellable,
    solve_episode_bundle_parallel_cancellable_with_hook,
};
pub use runner::{solve_episode_bundle, EpisodeJob, EpisodeStepper};
pub(crate) use termination::EndogenousDetector;
pub use termination::{
    EpisodeTerminationKind, DEPARTURE_OBSERVATION_SAMPLES, DWELL_HOLD_SAMPLES,
    GLOBAL_MAX_DURATION_S, MAX_DECAY_TAIL_S,
};

use alloc::{format, string::String, vec::Vec};
use fs01_math::{scalar, Quat, Scalar, Vec3};

use crate::{
    config::{
        inboard_cartridge_template, ActuationMode, BoundaryConditionV1, DriverSpecV1,
        PhysicsInputV1, SetupV1, TireCompound, VehicleSpecV1, DEG,
    },
    curve::ExcitationFunctionsV1,
    feasibility::evaluate_feasibility_only,
    replay::MAX_SAFE_SEED,
    suspension::{derive_axle_assembly_pose, solve_nominal_rocker_angle},
    telemetry::ManeuverSummary,
    trim::TrimResult,
};

#[cfg(feature = "wire")]
use crate::{json_lite::JsonWriter, wire};

pub const EPISODE_BUNDLE_MAGIC: [u8; 4] = *b"FS02";
pub const EPISODE_BUNDLE_VERSION: u32 = 3;
pub const EPISODE_BUNDLE_HEADER_BYTES: usize = 48;
pub const EPISODE_BUNDLE_ALIGNMENT_BYTES: usize = 8;
pub const EPISODE_BUNDLE_MAX_TRACKS: usize = 4;
pub const EPISODE_BUNDLE_MAX_SAMPLES: usize = 6_001;
pub const EPISODE_BUNDLE_SAMPLE_HZ: u32 = 100;
pub const EPISODE_BUNDLE_FLAG_DYNAMIC: u32 = 1;
pub const EPISODE_BUNDLE_FLAG_IMPORTED_FILE: u32 = 2;
pub const DEFAULT_EPISODE_CHUNK_SAMPLES: usize = 64;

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
    pub fn protocol_version(message: impl Into<String>) -> Self {
        Self {
            code: "E_PROTOCOL_VERSION",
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

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::{string::ToString, vec};
    use crate::{
        config::RAD,
        curve::{
            CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1, DriverInputChannelV1,
            ExcitationDomain, PiecewiseCurveV1, RoadHeightChannelV1, WheelDispatchMode,
        },
        frame_pack::FRAME_PAIR_SCALAR_COUNT,
    };

    pub(super) fn single_track_req(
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

    pub(super) fn flat_curve(span: Scalar, value: Scalar, clamp_outside: bool) -> PiecewiseCurveV1 {
        PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.0, y: value },
                CurveKeyframeV1 { x: span, y: value },
            ],
            segments: vec![CurveSegmentV1::new(CurveSegmentKind::Linear)],
            clamp_outside: Some(clamp_outside),
        }
    }

    pub(super) fn neutral_zero_driver(span: Scalar, clamp_outside: bool) -> DriverInputChannelV1 {
        DriverInputChannelV1 {
            steer_deg: Some(flat_curve(span, 0.0, clamp_outside)),
            throttle: Some(flat_curve(span, 0.0, clamp_outside)),
            brake: Some(flat_curve(span, 0.0, clamp_outside)),
        }
    }

    pub(super) fn assert_f64_slices_bit_eq(a: &[f64], b: &[f64], label: &str) {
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
}
