extern crate alloc;

use alloc::sync::Arc;

use crate::{
    aero::{self, AeroDisturbance, AeroResult},
    config::{
        DriverModeV1, MotionClassification, PhysicsInputV1, TireCompound, DEFAULT_SURFACE_GRIP,
        DEG, EFFECTIVE_ZERO_SPEED_KPH, GRAVITY, RAD,
    },
    curve::{
        CurveSegmentKind, ExcitationDomain, ExcitationFunctionsV1, PiecewiseCurveV1, CL_SCALE_MAX,
        CL_SCALE_MIN, COP_DELTA_PCT_MAX, COP_DELTA_PCT_MIN, GRIP_SCALE_MAX, GRIP_SCALE_MIN,
        ROAD_MM_MAX, ROAD_MM_MIN, STEER_DEG_MAX, STEER_DEG_MIN,
    },
    driveline::{self, BrakeDiscThermal, TorqueParams, TorqueResult, WheelStepInput},
    premapper::{build_program_distance_map, effective_initial_speed_kph, DistanceTimeMap},
    static_solver::{
        compute_static, compute_static_with_suspension, SpringDesign, StaticReference,
        BUMP_STOP_KNEE_M, BUMP_STOP_STIFFNESS_N_PER_M, BUMP_STOP_VISCOUS_DAMPING_N_S_PER_M,
    },
    suspension::{
        self, CornerGeometry, CornerSeed, CornerSolution, SuspensionGeometry,
        SUSP_INSTANT_RATIO_MIN, SUSP_RATIO_MAX,
    },
    tire::{self, TireResult, TireStatus},
    trim::{ActuatorCommand, InitialEquilibrium, TrimResult},
};
use fs01_math::{scalar, Mat3, Quat, Scalar, Vec3};

pub const SIM_DT: Scalar = 1.0 / 500.0;
pub const SIM_MAX_SUBSTEPS: usize = 128;
pub const SIM_MAX_FRAME_DT: Scalar = 0.5;
pub const SIM_MAX_BACKLOG: Scalar = 0.5;
pub const SIM_REST_SPEED: Scalar = 1e-4;
pub const SIM_ANGULAR_LIMIT: Scalar = 40.0;
pub const SIM_LINEAR_LIMIT: Scalar = 120.0;
pub const SIM_BOUND_X: Scalar = 4.2;
pub const SIM_BOUND_Z: Scalar = 2.6;
pub const SIM_PROVING_BOUND: Scalar = 5000.0;
pub const SIM_ARREST_SPEED: Scalar = 2e-3;
pub const SIM_ARREST_RATE: Scalar = 2e-3;
pub const SIM_ARREST_DWELL: usize = 3;
pub const SIM_HOLD_HYSTERESIS: Scalar = 0.02;
pub const SIM_SAMPLE_STRIDE: usize = 5;

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
#[repr(u8)]
pub enum SolverHealthStatus {
    #[default]
    Ok = 0,
    RatioOutOfRange = 1,
    Diverged = 2,
}

impl SolverHealthStatus {
    #[must_use]
    pub const fn code(self) -> u8 {
        self as u8
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
#[repr(u8)]
pub enum RatioStatus {
    #[default]
    Ok = 0,
    JumpClamped = 1,
    OutOfRange = 2,
    NonFinite = 3,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ContactMode {
    Hold,
    Slip,
}
impl ContactMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Hold => "HOLD",
            Self::Slip => "SLIP",
        }
    }
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ContactBranch {
    Parking,
    Tire,
}
impl ContactBranch {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Parking => "parking",
            Self::Tire => "tire",
        }
    }
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ContactReason {
    Speed,
    Yaw,
    Slip,
    Drive,
    Wheel,
    Lift,
    Demand,
    Cruise,
    Corner,
}
impl ContactReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Speed => "speed",
            Self::Yaw => "yaw",
            Self::Slip => "slip",
            Self::Drive => "drive",
            Self::Wheel => "wheel",
            Self::Lift => "lift",
            Self::Demand => "demand",
            Self::Cruise => "cruise",
            Self::Corner => "corner",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ContactState {
    pub mode: ContactMode,
    pub branch: ContactBranch,
    pub dwell: usize,
    pub since: Scalar,
    pub changes: usize,
    pub last_change_step: usize,
    pub reason: Option<ContactReason>,
    pub slip_speed: Scalar,
    pub usage: Scalar,
}
impl Default for ContactState {
    fn default() -> Self {
        Self {
            mode: ContactMode::Hold,
            branch: ContactBranch::Parking,
            dwell: 0,
            since: 0.0,
            changes: 0,
            last_change_step: 0,
            reason: None,
            slip_speed: 0.0,
            usage: 0.0,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct BodyState {
    pub position: Vec3,
    pub velocity: Vec3,
    pub quaternion: Quat,
    pub omega_body: Vec3,
    pub wheel_omega: [Scalar; 4],
    pub wheel_angle: [Scalar; 4],
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct TireState {
    pub kappa: [Scalar; 4],
    pub sigma_y: [Scalar; 4],
}
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct DriverInput {
    pub throttle: Scalar,
    pub brake: Scalar,
}
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct MomentParts {
    pub normal: Vec3,
    pub friction: Vec3,
    pub impulse: Vec3,
    pub aero: Vec3,
}
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Flags {
    pub holding: bool,
    pub sliding: bool,
    pub finite: bool,
    pub boundary: bool,
    pub recovered: bool,
}
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Scheduler {
    pub running: bool,
    pub accumulator: Scalar,
    pub last_substeps: usize,
    pub dropped_time: Scalar,
    pub last_frame_dt: Scalar,
    pub last_advance: Scalar,
    pub time_scale: Scalar,
    pub reset_count: usize,
    pub advance_carry: Scalar,
}
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct PreviousVisual {
    pub position: Vec3,
    pub quaternion: Quat,
    pub wheel_angle: [Scalar; 4],
    pub time: Scalar,
}

#[derive(Clone, Copy, Debug)]
pub struct CornerEvaluation {
    pub index: usize,
    pub corner_y: Scalar,
    pub corner_rel_y: Scalar,
    pub corner_velocity_y: Scalar,
    pub corner_rel_vel_y: Scalar,
    pub road_y: Scalar,
    pub road_vel_y: Scalar,
    pub spring_force: Scalar,
    pub damping_force: Scalar,
    pub bump_stop_force: Scalar,
    pub remaining_gap_mm: Scalar,
    pub arb_force: Scalar,
    pub raw_force: Scalar,
    pub force: Scalar,
    pub contact: Vec3,
    pub contact_velocity: Vec3,
    pub slip_velocity: [Scalar; 2],
    pub wheel_pos: Vec3,
    pub solved: Option<CornerSolution>,
    pub coil_length: Scalar,
    pub length_dot: Scalar,
    pub motion_ratio: Scalar,
    pub coil_source: &'static str,
    pub fallback_reason: Option<&'static str>,
    pub friction: Vec3,
    pub tire: TireResult,
}
impl Default for CornerEvaluation {
    fn default() -> Self {
        Self {
            index: 0,
            corner_y: 0.0,
            corner_rel_y: 0.0,
            corner_velocity_y: 0.0,
            corner_rel_vel_y: 0.0,
            road_y: 0.0,
            road_vel_y: 0.0,
            spring_force: 0.0,
            damping_force: 0.0,
            bump_stop_force: 0.0,
            remaining_gap_mm: 50.0,
            arb_force: 0.0,
            raw_force: 0.0,
            force: 0.0,
            contact: Vec3::zero(),
            contact_velocity: Vec3::zero(),
            slip_velocity: [0.0; 2],
            wheel_pos: Vec3::zero(),
            solved: None,
            coil_length: Scalar::NAN,
            length_dot: 0.0,
            motion_ratio: 1.0,
            coil_source: "none",
            fallback_reason: None,
            friction: Vec3::zero(),
            tire: TireResult::default(),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct ArrestState {
    pub planar: bool,
    pub yaw: bool,
    pub low_speed: bool,
    pub joint: bool,
    pub joint_error: Vec3,
    pub joint_scale: Scalar,
    pub k_planar: Scalar,
    pub k_yaw: Scalar,
    pub k: Scalar,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct ExternalImpulse {
    pub at_cg: bool,
    pub point_body: Vec3,
    pub force_road: Vec3,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct StepOverride {
    pub road_y: [Scalar; 4],
    pub road_vel_y: [Scalar; 4],
    pub grip_scale: Option<[Scalar; 4]>,
    pub cl_scale: Option<Scalar>,
    pub cop_delta_pct: Option<Scalar>,
    pub steer_deg: Option<Scalar>,
    pub throttle: Option<Scalar>,
    pub brake: Option<Scalar>,
    pub actuator: Option<ActuatorCommand>,
    pub maneuver_active: bool,
    pub impulse: Option<ExternalImpulse>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ProgramSample {
    pub active: bool,
    pub road_y: [Scalar; 4],
    pub road_vel_y: [Scalar; 4],
    pub grip_scale: [Scalar; 4],
    pub cl_scale: Scalar,
    pub cop_delta_pct: Scalar,
    pub steer_deg: Option<Scalar>,
    pub throttle: Option<Scalar>,
    pub brake: Option<Scalar>,
}

impl Default for ProgramSample {
    fn default() -> Self {
        Self {
            active: false,
            road_y: [0.0; 4],
            road_vel_y: [0.0; 4],
            grip_scale: [1.0; 4],
            cl_scale: 1.0,
            cop_delta_pct: 0.0,
            steer_deg: None,
            throttle: None,
            brake: None,
        }
    }
}

fn curve_has_perturbation(
    curve: &PiecewiseCurveV1,
    neutral: Scalar,
    min_y: Scalar,
    max_y: Scalar,
) -> bool {
    if curve.keyframes.is_empty() {
        return false;
    }
    if curve
        .keyframes
        .iter()
        .any(|kf| !kf.y.is_finite() || scalar::clamp(kf.y, min_y, max_y) != neutral)
    {
        return true;
    }
    curve.segments.iter().any(|seg| {
        matches!(
            seg.kind,
            CurveSegmentKind::Bump | CurveSegmentKind::Sawtooth | CurveSegmentKind::Chirp
        ) && seg.amplitude.filter(|v| v.is_finite()).unwrap_or(0.0) != 0.0
    })
}

fn excitation_has_perturbation(program: &ExcitationFunctionsV1) -> bool {
    if let Some(road) = &program.road {
        if road
            .corners
            .iter()
            .flatten()
            .any(|c| curve_has_perturbation(c, 0.0, ROAD_MM_MIN, ROAD_MM_MAX))
        {
            return true;
        }
    }
    if let Some(grip) = &program.grip {
        if grip
            .corners
            .iter()
            .flatten()
            .any(|c| curve_has_perturbation(c, 1.0, GRIP_SCALE_MIN, GRIP_SCALE_MAX))
        {
            return true;
        }
    }
    if let Some(aero) = &program.aero {
        if aero
            .cl_scale
            .as_ref()
            .is_some_and(|c| curve_has_perturbation(c, 1.0, CL_SCALE_MIN, CL_SCALE_MAX))
            || aero
                .cop_delta_pct
                .as_ref()
                .is_some_and(|c| curve_has_perturbation(c, 0.0, COP_DELTA_PCT_MIN, COP_DELTA_PCT_MAX))
        {
            return true;
        }
    }
    if let Some(driver) = &program.driver {
        if driver
            .steer_deg
            .as_ref()
            .is_some_and(|c| curve_has_perturbation(c, 0.0, STEER_DEG_MIN, STEER_DEG_MAX))
            || driver
                .throttle
                .as_ref()
                .is_some_and(|c| curve_has_perturbation(c, 0.0, 0.0, 1.0))
            || driver
                .brake
                .as_ref()
                .is_some_and(|c| curve_has_perturbation(c, 0.0, 0.0, 1.0))
        {
            return true;
        }
    }
    false
}

#[derive(Clone, Debug, PartialEq)]
pub struct ProgramRuntime {
    pub program: Arc<ExcitationFunctionsV1>,
    pub active_duration_s: Scalar,
    pub distance_map: Option<Arc<DistanceTimeMap>>,
    pub has_perturbation: bool,
}

impl ProgramRuntime {
    #[must_use]
    pub fn new(program: Arc<ExcitationFunctionsV1>, input: &PhysicsInputV1) -> Self {
        let has_perturbation = excitation_has_perturbation(&program);
        match program.domain {
            ExcitationDomain::DistanceX => {
                let map = Arc::new(build_program_distance_map(input, &program));
                let active_duration_s = map.total_time_s;
                Self {
                    program,
                    active_duration_s,
                    distance_map: Some(map),
                    has_perturbation,
                }
            }
            ExcitationDomain::TimeT => {
                let active_duration_s = if program.span.is_finite() {
                    scalar::js_max(0.0, program.span)
                } else {
                    0.0
                };
                Self {
                    program,
                    active_duration_s,
                    distance_map: None,
                    has_perturbation,
                }
            }
        }
    }

    #[must_use]
    pub fn evaluate(&self, time: Scalar, wheelbase: Scalar) -> ProgramSample {
        if !time.is_finite() || time < 0.0 {
            return ProgramSample::default();
        }
        if time >= self.active_duration_s {
            let mut out = ProgramSample::default();
            if let (Some(map), ExcitationDomain::DistanceX) =
                (&self.distance_map, self.program.domain)
            {
                if map.is_truncated() {
                    let x_stop = map.total_distance_m;
                    if let Some(road) = &self.program.road {
                        let (ry, _) =
                            map.sample_road_corners(self.active_duration_s, wheelbase, road);
                        out.road_y = ry;
                    }
                    if let Some(grip) = &self.program.grip {
                        out.grip_scale =
                            map.sample_grip_corners(self.active_duration_s, wheelbase, grip);
                    }
                    if let Some(aero) = &self.program.aero {
                        if let Some(c) = &aero.cl_scale {
                            if c.clamp_outside.unwrap_or(true) {
                                out.cl_scale = c
                                    .evaluate_clamped_with_default(
                                        x_stop,
                                        CL_SCALE_MIN,
                                        CL_SCALE_MAX,
                                        1.0,
                                    )
                                    .y;
                            }
                        }
                        if let Some(c) = &aero.cop_delta_pct {
                            if c.clamp_outside.unwrap_or(true) {
                                out.cop_delta_pct = c
                                    .evaluate_clamped(x_stop, COP_DELTA_PCT_MIN, COP_DELTA_PCT_MAX)
                                    .y;
                            }
                        }
                    }
                    if let Some(driver) = &self.program.driver {
                        if let Some(c) = &driver.steer_deg {
                            out.steer_deg = Some(if c.clamp_outside.unwrap_or(true) {
                                c.evaluate_clamped(x_stop, STEER_DEG_MIN, STEER_DEG_MAX).y
                            } else {
                                0.0
                            });
                        }
                        if let Some(c) = &driver.throttle {
                            out.throttle = Some(if c.clamp_outside.unwrap_or(true) {
                                c.evaluate_clamped(x_stop, 0.0, 1.0).y
                            } else {
                                0.0
                            });
                        }
                        if let Some(c) = &driver.brake {
                            out.brake = Some(if c.clamp_outside.unwrap_or(true) {
                                c.evaluate_clamped(x_stop, 0.0, 1.0).y
                            } else {
                                0.0
                            });
                        }
                    }
                    return out;
                }
            }
            if let Some(road) = &self.program.road {
                for i in 0..4 {
                    if let Some(c) = &road.corners[i] {
                        if let Some(y) = c.tail_hold_value() {
                            out.road_y[i] = scalar::clamp(y, ROAD_MM_MIN, ROAD_MM_MAX) * 0.001;
                        }
                    }
                }
            }
            if let Some(grip) = &self.program.grip {
                for i in 0..4 {
                    if let Some(c) = &grip.corners[i] {
                        if let Some(y) = c.tail_hold_value() {
                            out.grip_scale[i] = scalar::clamp(y, GRIP_SCALE_MIN, GRIP_SCALE_MAX);
                        }
                    }
                }
            }
            if let Some(aero) = &self.program.aero {
                if let Some(c) = &aero.cl_scale {
                    if let Some(y) = c.tail_hold_value() {
                        out.cl_scale = scalar::clamp(y, CL_SCALE_MIN, CL_SCALE_MAX);
                    }
                }
                if let Some(c) = &aero.cop_delta_pct {
                    if let Some(y) = c.tail_hold_value() {
                        out.cop_delta_pct = scalar::clamp(y, COP_DELTA_PCT_MIN, COP_DELTA_PCT_MAX);
                    }
                }
            }
            if let Some(driver) = &self.program.driver {
                if let Some(c) = &driver.steer_deg {
                    if let Some(y) = c.tail_hold_value() {
                        out.steer_deg = Some(scalar::clamp(y, STEER_DEG_MIN, STEER_DEG_MAX));
                    }
                }
                if let Some(c) = &driver.throttle {
                    if let Some(y) = c.tail_hold_value() {
                        out.throttle = Some(scalar::clamp(y, 0.0, 1.0));
                    }
                }
                if let Some(c) = &driver.brake {
                    if let Some(y) = c.tail_hold_value() {
                        out.brake = Some(scalar::clamp(y, 0.0, 1.0));
                    }
                }
            }
            return out;
        }
        let mut out = ProgramSample {
            active: true,
            ..ProgramSample::default()
        };

        let sample_coord = match (&self.distance_map, self.program.domain) {
            (Some(map), ExcitationDomain::DistanceX) => {
                if let Some(road) = &self.program.road {
                    let (ry, rvy) = map.sample_road_corners(time, wheelbase, road);
                    out.road_y = ry;
                    out.road_vel_y = rvy;
                }
                if let Some(grip) = &self.program.grip {
                    out.grip_scale = map.sample_grip_corners(time, wheelbase, grip);
                }
                map.sample_at_time(time).0
            }
            _ => {
                if let Some(road) = &self.program.road {
                    for i in 0..4 {
                        if let Some(c) = &road.corners[i] {
                            let ev = c.evaluate_clamped(time, ROAD_MM_MIN, ROAD_MM_MAX);
                            out.road_y[i] = ev.y * 0.001;
                            out.road_vel_y[i] = ev.dy * 0.001;
                        }
                    }
                }
                if let Some(grip) = &self.program.grip {
                    for i in 0..4 {
                        if let Some(c) = &grip.corners[i] {
                            out.grip_scale[i] = c
                                .evaluate_clamped_with_default(
                                    time,
                                    GRIP_SCALE_MIN,
                                    GRIP_SCALE_MAX,
                                    1.0,
                                )
                                .y;
                        }
                    }
                }
                time
            }
        };

        if let Some(aero) = &self.program.aero {
            if let Some(c) = &aero.cl_scale {
                out.cl_scale = c
                    .evaluate_clamped_with_default(sample_coord, CL_SCALE_MIN, CL_SCALE_MAX, 1.0)
                    .y;
            }
            if let Some(c) = &aero.cop_delta_pct {
                out.cop_delta_pct = c
                    .evaluate_clamped(sample_coord, COP_DELTA_PCT_MIN, COP_DELTA_PCT_MAX)
                    .y;
            }
        }

        if let Some(driver) = &self.program.driver {
            if let Some(c) = &driver.steer_deg {
                out.steer_deg = Some(
                    c.evaluate_clamped(sample_coord, STEER_DEG_MIN, STEER_DEG_MAX)
                        .y,
                );
            }
            if let Some(c) = &driver.throttle {
                out.throttle = Some(c.evaluate_clamped(sample_coord, 0.0, 1.0).y);
            }
            if let Some(c) = &driver.brake {
                out.brake = Some(c.evaluate_clamped(sample_coord, 0.0, 1.0).y);
            }
        }

        out
    }

    #[must_use]
    pub fn is_active(&self, time: Scalar) -> bool {
        time.is_finite() && time >= 0.0 && time < self.active_duration_s
    }

    #[must_use]
    pub fn truncated_by_stop(&self) -> bool {
        self.distance_map
            .as_ref()
            .is_some_and(|map| map.truncated_by_stop)
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Evaluation {
    pub force: Vec3,
    pub moment: Vec3,
    pub moment_parts: MomentParts,
    pub aero: AeroResult,
    pub grip_scale: [Scalar; 4],
    pub corners: [CornerEvaluation; 4],
    pub friction_forces: [Vec3; 4],
    pub cg: Vec3,
    pub body_point: Vec3,
    pub ref_pos: Vec3,
    pub euler: Vec3,
    pub omega_road: Vec3,
    pub velocity: Vec3,
    pub body_forward: [Scalar; 2],
    pub body_right: [Scalar; 2],
    pub body_forward_speed: Scalar,
    pub accel_long_g: Scalar,
    pub accel_lat_g: Scalar,
    pub sum_normal: Scalar,
    pub normal_moment_y: Scalar,
    pub external_tangent: Vec3,
    pub demand: Scalar,
    pub capacity: Scalar,
    pub holding: bool,
    pub sliding: bool,
    pub tire_branch: bool,
    pub throttle_eff: Scalar,
    pub brake_eff: Scalar,
    pub torques: Option<TorqueResult>,
    pub contact_next: ContactState,
    pub arrest: ArrestState,
    pub impulse: Option<ExternalImpulse>,
    pub at_rest: bool,
    pub degraded: bool,
    pub solver_ok: bool,
    pub solver_status: SolverHealthStatus,
    pub ratio_status: [RatioStatus; 4],
    pub(crate) corner_k_x: [Scalar; 4],
    pub(crate) corner_k_z: [Scalar; 4],
    pub(crate) corner_k_rack_x: [Scalar; 4],
    pub(crate) corner_k_rack_z: [Scalar; 4],
}

#[derive(Clone, Debug)]
pub struct Sim {
    pub reference: StaticReference,
    pub state: BodyState,
    pub tire_state: TireState,
    pub driver_input: DriverInput,
    pub manual_steer_deg: Scalar,
    pub time: Scalar,
    pub step_count: usize,
    pub program: Option<ProgramRuntime>,
    pub step_override: Option<StepOverride>,
    maneuver_prepassed: bool,
    pub full_speed_rig: bool,
    pub force_tire_branch: bool,
    pub contact: ContactState,
    pub corner_seed: [Option<CornerSeed>; 4],
    pub corner_ratio: [Option<Scalar>; 4],
    aero_eval: aero::AeroConfig,
    pub solver_degraded: bool,
    pub solver_failed: bool,
    pub solver_failure_steps: usize,
    pub solver_status: SolverHealthStatus,
    pub rack_shift: Scalar,
    pub rack_vel: Scalar,
    pub rack_slope: Option<Scalar>,
    pub steer_applied: Scalar,
    last_steer_delta_deg: Option<Scalar>,
    pub base_steer_deg: Scalar,
    pub u0: ActuatorCommand,
    pub equilibrium: Option<InitialEquilibrium>,
    pub flags: Flags,
    pub scheduler: Scheduler,
    pub previous_visual: PreviousVisual,
    pub thermal: BrakeDiscThermal,
    pub trim_result: Option<TrimResult>,
    pub initial_residual: [Scalar; 4],
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct MarkovState {
    pub heave: Scalar,
    pub pitch: Scalar,
    pub roll: Scalar,
    pub velocity: Vec3,
    pub omega_body: Vec3,
    pub wheel_omega: [Scalar; 4],
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct MarkovSuspensionCache {
    pub body_point: Vec3,
    pub cg: Vec3,
    pub q: Quat,
    pub rack_shift: Scalar,
    pub corners: [CornerEvaluation; 4],
    pub contact_local: [Vec3; 4],
    pub wheel_quats: [Option<Quat>; 4],
    pub f_inboard: [Scalar; 4],
    pub k_x: [Scalar; 4],
    pub k_z: [Scalar; 4],
    pub k_phi: [Scalar; 4],
    pub sin_gamma: [Scalar; 4],
    pub front_steer_rad: Scalar,
    pub solver_ok: bool,
}

impl Default for MarkovSuspensionCache {
    fn default() -> Self {
        Self {
            body_point: Vec3::zero(),
            cg: Vec3::zero(),
            q: Quat::identity(),
            rack_shift: 0.0,
            corners: [CornerEvaluation::default(); 4],
            contact_local: [Vec3::zero(); 4],
            wheel_quats: [None; 4],
            f_inboard: [0.0; 4],
            k_x: [0.0; 4],
            k_z: [0.0; 4],
            k_phi: [0.0; 4],
            sin_gamma: [0.0; 4],
            front_steer_rad: 0.0,
            solver_ok: false,
        }
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct MarkovDerivatives {
    pub accel_excess: Vec3,
    pub alpha_body: Vec3,
    pub force_residual: Vec3,
    pub moment_residual: Vec3,
    pub wheel_torque_residual: [Scalar; 4],
    pub wheel_omega_dot: [Scalar; 4],
    pub eval: Evaluation,
}

#[inline]
fn canonical_zero(value: Scalar) -> Scalar {
    if value == 0.0 || !value.is_finite() {
        0.0
    } else {
        value
    }
}

#[inline]
fn actuators_bits_eq(a: Option<ActuatorCommand>, b: Option<ActuatorCommand>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(x), Some(y)) => {
            x.rack_shift_m.to_bits() == y.rack_shift_m.to_bits()
                && x.throttle.to_bits() == y.throttle.to_bits()
                && x.brake.to_bits() == y.brake.to_bits()
        }
        _ => false,
    }
}

fn quat_exp_step(q: Quat, omega_body: Vec3, dt: Scalar) -> Quat {
    let theta = scalar::js_hypot3(omega_body.x, omega_body.y, omega_body.z) * dt;
    if theta < 1e-12 {
        let half_dt = 0.5 * dt;
        let dq = Quat::new(
            1.0,
            omega_body.x * half_dt,
            omega_body.y * half_dt,
            omega_body.z * half_dt,
        );
        quat_normalize(quat_mul(q, dq))
    } else {
        let (s, c) = scalar::sin_cos(0.5 * theta);
        let scale = (s * dt) / theta;
        let dq = Quat::new(
            c,
            omega_body.x * scale,
            omega_body.y * scale,
            omega_body.z * scale,
        );
        quat_normalize(quat_mul(q, dq))
    }
}

pub fn quat_mul(a: Quat, b: Quat) -> Quat {
    Quat::new(
        a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
        a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
        a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
        a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    )
}
pub fn quat_normalize(q: Quat) -> Quat {
    let length = scalar::js_hypot4(q.w, q.x, q.y, q.z);
    if length < 1e-12 {
        Quat::identity()
    } else {
        Quat::new(q.w / length, q.x / length, q.y / length, q.z / length)
    }
}
pub fn rotate(q: Quat, v: Vec3) -> Vec3 {
    let tx = 2.0 * (q.y * v.z - q.z * v.y);
    let ty = 2.0 * (q.z * v.x - q.x * v.z);
    let tz = 2.0 * (q.x * v.y - q.y * v.x);
    Vec3::new(
        v.x + q.w * tx + (q.y * tz - q.z * ty),
        v.y + q.w * ty + (q.z * tx - q.x * tz),
        v.z + q.w * tz + (q.x * ty - q.y * tx),
    )
}
pub fn rotate_inverse(q: Quat, v: Vec3) -> Vec3 {
    rotate(Quat::new(q.w, -q.x, -q.y, -q.z), v)
}
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn quat_from_euler(yaw: Scalar, pitch: Scalar, roll: Scalar) -> Quat {
    let (sy, cy) = scalar::sin_cos(yaw * 0.5);
    let (sp, cp) = scalar::sin_cos(pitch * 0.5);
    let (sr, cr) = scalar::sin_cos(roll * 0.5);
    quat_normalize(quat_mul(
        quat_mul(Quat::new(cy, 0.0, sy, 0.0), Quat::new(cp, 0.0, 0.0, sp)),
        Quat::new(cr, sr, 0.0, 0.0),
    ))
}
#[inline]
fn yaw_from_quat(q: Quat) -> Scalar {
    let r20 = 2.0 * (q.x * q.z - q.w * q.y);
    scalar::atan2(-r20, 1.0 - 2.0 * (q.y * q.y + q.z * q.z))
}
#[cfg_attr(not(target_arch = "wasm32"), inline)]
#[cfg_attr(target_arch = "wasm32", inline(never))]
fn pitch_roll_from_quat(q: Quat) -> (Scalar, Scalar) {
    let r10 = 2.0 * (q.x * q.y + q.w * q.z);
    let r11 = 1.0 - 2.0 * (q.x * q.x + q.z * q.z);
    let r12 = 2.0 * (q.y * q.z - q.w * q.x);
    let pitch = scalar::asin(scalar::clamp(r10, -1.0, 1.0));
    let roll = scalar::atan2(-r12, r11);
    (pitch, roll)
}
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn euler_from_quat(q: Quat) -> Vec3 {
    let (pitch, roll) = pitch_roll_from_quat(q);
    let yaw = yaw_from_quat(q);
    Vec3::new(yaw, pitch, roll)
}
pub fn quat_derivative(q: Quat, omega: Vec3) -> Quat {
    let value = quat_mul(q, Quat::new(0.0, omega.x, omega.y, omega.z));
    Quat::new(value.w * 0.5, value.x * 0.5, value.y * 0.5, value.z * 0.5)
}
pub fn body_point_from_cg(cg: Vec3, q: Quat, cg_body: Vec3) -> Vec3 {
    let arm = rotate(q, cg_body);
    cg.sub(arm)
}
pub fn cg_from_body_point(point: Vec3, q: Quat, cg_body: Vec3) -> Vec3 {
    point.add(rotate(q, cg_body))
}

impl Default for Evaluation {
    fn default() -> Self {
        Self {
            force: Vec3::zero(),
            moment: Vec3::zero(),
            moment_parts: MomentParts::default(),
            aero: AeroResult::default(),
            grip_scale: [1.0; 4],
            corners: [CornerEvaluation::default(); 4],
            friction_forces: [Vec3::zero(); 4],
            cg: Vec3::zero(),
            body_point: Vec3::zero(),
            ref_pos: Vec3::zero(),
            euler: Vec3::zero(),
            omega_road: Vec3::zero(),
            velocity: Vec3::zero(),
            body_forward: [1.0, 0.0],
            body_right: [0.0, 1.0],
            body_forward_speed: 0.0,
            accel_long_g: 0.0,
            accel_lat_g: 0.0,
            sum_normal: 0.0,
            normal_moment_y: 0.0,
            external_tangent: Vec3::zero(),
            demand: 0.0,
            capacity: 0.0,
            holding: true,
            sliding: false,
            tire_branch: false,
            throttle_eff: 0.0,
            brake_eff: 0.0,
            torques: None,
            contact_next: ContactState::default(),
            arrest: ArrestState::default(),
            impulse: None,
            at_rest: true,
            degraded: false,
            solver_ok: true,
            solver_status: SolverHealthStatus::Ok,
            ratio_status: [RatioStatus::Ok; 4],
            corner_k_x: [0.0; 4],
            corner_k_z: [0.0; 4],
            corner_k_rack_x: [0.0; 4],
            corner_k_rack_z: [0.0; 4],
        }
    }
}

impl Sim {
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn new(input: PhysicsInputV1) -> Self {
        let reference = compute_static(&input);
        Self::new_from_reference(reference)
    }

    pub fn new_with_suspension(input: PhysicsInputV1, suspension: SuspensionGeometry) -> Self {
        let reference = compute_static_with_suspension(&input, Some(suspension));
        Self::new_from_reference(reference)
    }

    pub fn new_from_reference(reference: StaticReference) -> Self {
        let q = quat_from_euler(0.0, reference.pitch, reference.roll);
        let position =
            cg_from_body_point(Vec3::new(0.0, reference.heave, 0.0), q, reference.cg_body);
        let aero_eval =
            aero::config_from_axles(&reference.input, reference.dims.x_r, reference.dims.l);
        let assembly_ok = reference.assembly_ok;
        let active_program = reference
            .input
            .excitation
            .as_ref()
            .filter(|e| e.has_active_channels())
            .map(|e| ProgramRuntime::new(Arc::new(e.clone()), &reference.input));
        let mut sim = Self {
            reference,
            state: BodyState {
                position,
                quaternion: q,
                ..BodyState::default()
            },
            tire_state: TireState::default(),
            driver_input: DriverInput::default(),
            manual_steer_deg: 0.0,
            time: 0.0,
            step_count: 0,
            program: None,
            step_override: None,
            maneuver_prepassed: false,
            full_speed_rig: false,
            force_tire_branch: false,
            contact: ContactState::default(),
            corner_seed: [None; 4],
            corner_ratio: [None; 4],
            aero_eval,
            solver_degraded: !assembly_ok,
            solver_failed: !assembly_ok,
            solver_failure_steps: 0,
            solver_status: if assembly_ok {
                SolverHealthStatus::Ok
            } else {
                SolverHealthStatus::Diverged
            },
            rack_shift: 0.0,
            rack_vel: 0.0,
            rack_slope: None,
            steer_applied: 0.0,
            last_steer_delta_deg: Some(0.0),
            base_steer_deg: 0.0,
            u0: ActuatorCommand::default(),
            equilibrium: None,
            flags: Flags {
                holding: assembly_ok,
                finite: assembly_ok,
                ..Flags::default()
            },
            scheduler: Scheduler {
                running: true,
                time_scale: 1.0,
                ..Scheduler::default()
            },
            previous_visual: PreviousVisual::default(),
            thermal: BrakeDiscThermal::new(),
            trim_result: None,
            initial_residual: [0.0; 4],
        };
        if assembly_ok {
            sim.initialize_reference();
            sim.apply_cruise_initial_condition();
        }
        if let Some(prog) = active_program {
            if prog.has_perturbation {
                sim.full_speed_rig = true;
            }
            sim.program = Some(prog);
            if assembly_ok && sim.reference.input.driver.mode == DriverModeV1::OpenLoopHold {
                sim.run_maneuver_prepass(0.0);
            }
        }
        sim.sync_previous_visual();
        sim
    }

    pub fn reference_point(&self) -> Vec3 {
        body_point_from_cg(
            self.state.position,
            self.state.quaternion,
            self.reference.cg_body,
        )
    }

    fn flat_ref_rack_for_steer_deg(&self, delta_steer_deg: Scalar) -> (Scalar, Scalar) {
        let clamped = canonical_zero(scalar::clamp(
            if delta_steer_deg.is_finite() {
                delta_steer_deg
            } else {
                0.0
            },
            -18.0,
            18.0,
        ));
        if clamped == 0.0 {
            return (0.0, 0.0);
        }
        let ref_pos = Vec3::new(0.0, self.reference.heave, 0.0);
        let ref_q = quat_from_euler(0.0, self.reference.pitch, 0.0);
        let slope = self
            .rack_slope
            .filter(|value| value.is_finite())
            .unwrap_or_else(|| suspension::nominal_rack_slope(&self.reference.suspension.corners));
        let hint = scalar::clamp(clamped * DEG * slope, -0.06, 0.06);
        let solved = suspension::rack_for_steer_on_road(
            &self.reference.suspension.corners,
            ref_pos,
            ref_q,
            clamped * DEG,
            Some(hint),
            None,
            [0.0, 0.0],
        );
        let applied_deg = if solved.saturated {
            solved.achieved_rad * RAD
        } else {
            clamped
        };
        (solved.shift, applied_deg)
    }

    fn apply_steer_delta(&mut self, delta_steer_deg: Scalar) {
        let delta = canonical_zero(scalar::clamp(
            if delta_steer_deg.is_finite() {
                delta_steer_deg
            } else {
                0.0
            },
            -18.0,
            18.0,
        ));
        if self
            .last_steer_delta_deg
            .is_some_and(|prev| prev.to_bits() == delta.to_bits())
        {
            return;
        }
        let (delta_rack, applied_delta_deg) = self.flat_ref_rack_for_steer_deg(delta);
        if delta != 0.0 && (applied_delta_deg - delta).abs() < 1e-6 {
            let estimate = delta_rack / (delta * DEG);
            if estimate.is_finite() && estimate.abs() > 0.03 && estimate.abs() < 0.35 {
                self.rack_slope = Some(estimate);
            }
        }
        let base_rack = if self.u0.rack_shift_m.is_finite() {
            self.u0.rack_shift_m
        } else {
            0.0
        };
        let base_deg = if self.base_steer_deg.is_finite() {
            self.base_steer_deg
        } else {
            0.0
        };
        self.rack_shift = scalar::clamp(
            base_rack + delta_rack,
            -suspension::SUSP_RACK_SCAN_RANGE,
            suspension::SUSP_RACK_SCAN_RANGE,
        );
        self.steer_applied = base_deg + applied_delta_deg;
        self.last_steer_delta_deg = Some(delta);
    }

    pub fn calibrate_rack(&mut self) -> Scalar {
        self.rack_vel = 0.0;
        self.last_steer_delta_deg = None;
        self.maneuver_prepassed = false;
        let delta = canonical_zero(self.manual_steer_deg);
        self.apply_steer_delta(delta);
        self.rack_shift
    }

    fn set_initial_pose_into(
        &mut self,
        heave: Scalar,
        pitch: Scalar,
        roll: Scalar,
        out: &mut Evaluation,
    ) {
        let q = quat_from_euler(0.0, pitch, roll);
        self.state.position =
            cg_from_body_point(Vec3::new(0.0, heave, 0.0), q, self.reference.cg_body);
        self.state.velocity = Vec3::zero();
        self.state.quaternion = q;
        self.state.omega_body = Vec3::zero();
        self.corner_seed = [None; 4];
        self.corner_ratio = [None; 4];
        self.rack_slope = None;
        evaluate_sim_into(self, SIM_DT, true, out);
        #[cfg(feature = "std")]
        if std::env::var_os("FS01_DEBUG_INIT").is_some() {
            let evaluation = &*out;
            std::eprintln!(
                "POSE h={heave:?} p={pitch:?} r={roll:?} pos={:?} q={:?} res={:?}",
                [
                    self.state.position.x,
                    self.state.position.y,
                    self.state.position.z
                ],
                [
                    self.state.quaternion.w,
                    self.state.quaternion.x,
                    self.state.quaternion.y,
                    self.state.quaternion.z
                ],
                [evaluation.force.y, evaluation.moment.x, evaluation.moment.z]
            );
            let values = evaluation.corners.map(|corner| {
                [
                    corner.force,
                    corner.contact.x,
                    corner.contact.z,
                    corner.spring_force,
                    corner.motion_ratio,
                ]
            });
            std::eprintln!("PC {values:?}");
            let moments = evaluation.corners.map(|corner| {
                let arm = corner.contact.sub(evaluation.cg);
                let force = Vec3::new(0.0, corner.force, 0.0);
                [
                    arm.y * force.z - arm.z * force.y,
                    arm.z * force.x - arm.x * force.z,
                    arm.x * force.y - arm.y * force.x,
                ]
            });
            std::eprintln!(
                "MOMENTS normal={:?} parts={moments:?}",
                evaluation.moment_parts.normal
            );
            let direct = suspension::solve_corner(
                &self.reference.suspension.corners[0],
                Vec3::zero(),
                q,
                0.0,
                None,
                true,
                0.0,
            );
            std::eprintln!(
                "DIRECT body={:?} q={q:?} contact={:?} ratio={:?}",
                evaluation.body_point,
                direct.contact_road,
                direct.motion_ratio
            );
        }
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn sync_initial_reference(&mut self, evaluation: &Evaluation) {
        let loads = core::array::from_fn(|i| evaluation.corners[i].force);
        let raw = core::array::from_fn(|i| evaluation.corners[i].raw_force);
        let sum = (loads[0] + loads[1]) + (loads[2] + loads[3]);
        let front = loads[0] + loads[1];
        let left = loads[0] + loads[2];
        let denom = if sum > 1e-9 { sum } else { 1.0 };
        self.reference.heave = evaluation.ref_pos.y;
        self.reference.pitch = evaluation.euler.y;
        self.reference.roll = evaluation.euler.z;
        self.reference.reference_point = evaluation.ref_pos;
        self.reference.pose_deg.front = self.reference.pitch * RAD;
        self.reference.pose_deg.rear = self.reference.roll * RAD;
        self.reference.corner_y = core::array::from_fn(|i| evaluation.corners[i].corner_y);
        self.reference.travel_mm =
            core::array::from_fn(|i| -self.reference.corner_y[i] * 1000.0);
        self.reference.raw_loads = raw;
        self.reference.loads = loads;
        self.reference.sum_loads = sum;
        self.reference.front_load = front;
        self.reference.rear_load = sum - front;
        self.reference.left_load = left;
        self.reference.right_load = sum - left;
        self.reference.max_load = loads
            .iter()
            .fold(Scalar::NEG_INFINITY, |a, b| scalar::js_max(a, *b));
        self.reference.min_load = loads
            .iter()
            .fold(Scalar::INFINITY, |a, b| scalar::js_min(a, *b));
        self.reference.min_raw_load = raw
            .iter()
            .fold(Scalar::INFINITY, |a, b| scalar::js_min(a, *b));
        self.reference.lifted_count = raw.iter().filter(|value| **value < -1e-6).count();
        self.reference.front_share = front / denom;
        self.reference.rear_share = 1.0 - self.reference.front_share;
        self.reference.left_share = left / denom;
        self.reference.right_share = 1.0 - self.reference.left_share;
        self.reference.normal_moment_x = (evaluation.corners[0].force
            * evaluation.corners[0].contact.x
            + evaluation.corners[1].force * evaluation.corners[1].contact.x)
            + (evaluation.corners[2].force * evaluation.corners[2].contact.x
                + evaluation.corners[3].force * evaluation.corners[3].contact.x);
        self.reference.normal_moment_z = (evaluation.corners[0].force
            * evaluation.corners[0].contact.z
            + evaluation.corners[1].force * evaluation.corners[1].contact.z)
            + (evaluation.corners[2].force * evaluation.corners[2].contact.z
                + evaluation.corners[3].force * evaluation.corners[3].contact.z);
        self.reference.force_error = evaluation.force.y.abs();
        self.reference.moment_x_error = evaluation.moment.x.abs();
        self.reference.moment_z_error = evaluation.moment.z.abs();
        self.reference.equilibrium_ok = self.reference.force_error < 0.05
            && self.reference.moment_x_error < 0.05
            && self.reference.moment_z_error < 0.05;
        self.reference.contact_ok =
            self.reference.lifted_count == 0 && self.reference.min_load > 0.01;
        self.reference.contact_points = core::array::from_fn(|i| {
            Vec3::new(evaluation.corners[i].contact.x, 0.0, evaluation.corners[i].contact.z)
        });
        self.reference.wheel_centers =
            core::array::from_fn(|i| evaluation.corners[i].wheel_pos);
        self.reference.arb_force = core::array::from_fn(|i| evaluation.corners[i].arb_force);
        for (index, corner) in evaluation.corners.iter().enumerate() {
            self.reference.torsion_twist_deg[index] = corner.solved.map_or(0.0, |solved| {
                if solved.rocker_angle.is_finite() {
                    (solved.rocker_angle - self.reference.spring_design[index].rocker_angle0) * RAD
                } else {
                    0.0
                }
            });
        }
        self.initial_residual = [
            self.reference.force_error,
            self.reference.moment_x_error,
            self.reference.moment_z_error,
            self.rack_shift,
        ];
    }

    fn initialize_reference(&mut self) {
        if !self.reference.assembly_ok {
            self.solver_degraded = true;
            self.solver_failed = true;
            self.solver_status = SolverHealthStatus::Diverged;
            self.flags.finite = false;
            self.flags.holding = false;
            return;
        }
        self.calibrate_rack();
        let mut evaluation = Evaluation::default();
        let mut probe_plus = Evaluation::default();
        let mut probe_minus = Evaluation::default();
        for outer in 0..2 {
            let mut h = self.reference.heave;
            let mut p = self.reference.pitch;
            let mut r = self.reference.roll;
            self.set_initial_pose_into(h, p, r, &mut evaluation);
            for _iter in 0..16 {
                let residual = [evaluation.force.y, evaluation.moment.x, evaluation.moment.z];
                #[cfg(feature = "std")]
                if std::env::var_os("FS01_DEBUG_INIT").is_some() {
                    std::eprintln!("INIT outer={outer} iter={_iter} h={h:?} p={p:?} r={r:?} y={:?} qz={:?} res={residual:?}", self.state.position.y, self.state.quaternion.z);
                }
                let max_res = residual
                    .iter()
                    .fold(0.0, |max, value| scalar::js_max(max, value.abs()));
                if !max_res.is_finite() || max_res < 1e-11 {
                    break;
                }
                let dh = 1e-5;
                let da = 1e-6;
                self.set_initial_pose_into(h + dh, p, r, &mut probe_plus);
                self.set_initial_pose_into(h - dh, p, r, &mut probe_minus);
                let jh = [
                    (probe_plus.force.y - probe_minus.force.y) / (2.0 * dh),
                    (probe_plus.moment.x - probe_minus.moment.x) / (2.0 * dh),
                    (probe_plus.moment.z - probe_minus.moment.z) / (2.0 * dh),
                ];
                self.set_initial_pose_into(h, p + da, r, &mut probe_plus);
                self.set_initial_pose_into(h, p - da, r, &mut probe_minus);
                let jp = [
                    (probe_plus.force.y - probe_minus.force.y) / (2.0 * da),
                    (probe_plus.moment.x - probe_minus.moment.x) / (2.0 * da),
                    (probe_plus.moment.z - probe_minus.moment.z) / (2.0 * da),
                ];
                self.set_initial_pose_into(h, p, r + da, &mut probe_plus);
                self.set_initial_pose_into(h, p, r - da, &mut probe_minus);
                let jr = [
                    (probe_plus.force.y - probe_minus.force.y) / (2.0 * da),
                    (probe_plus.moment.x - probe_minus.moment.x) / (2.0 * da),
                    (probe_plus.moment.z - probe_minus.moment.z) / (2.0 * da),
                ];
                let j = Mat3::new([
                    [jh[0], jp[0], jr[0]],
                    [jh[1], jp[1], jr[1]],
                    [jh[2], jp[2], jr[2]],
                ]);
                let Some(delta) = j.solve_gaussian([-residual[0], -residual[1], -residual[2]])
                else {
                    break;
                };
                #[cfg(feature = "std")]
                if std::env::var_os("FS01_DEBUG_INIT").is_some() {
                    std::eprintln!("INIT J={:?} delta={delta:?}", j.rows);
                }
                h += scalar::clamp(delta[0], -0.02, 0.02);
                p += scalar::clamp(delta[1], -0.02, 0.02);
                r += scalar::clamp(delta[2], -0.02, 0.02);
                self.set_initial_pose_into(h, p, r, &mut evaluation);
            }
            self.sync_initial_reference(&evaluation);
            let previous_rack = self.rack_shift;
            self.calibrate_rack();
            if (self.rack_shift - previous_rack).abs() < 1e-10 && outer == 0 {
                self.set_initial_pose_into(h, p, r, &mut evaluation);
                self.sync_initial_reference(&evaluation);
                break;
            }
        }
        evaluate_sim_into(self, SIM_DT, true, &mut evaluation);
        self.sync_initial_reference(&evaluation);
        self.solver_degraded = evaluation.degraded;
        self.solver_status = evaluation.solver_status;
        self.solver_failed = false;
        self.solver_failure_steps = 0;
    }

    fn apply_cruise_initial_condition(&mut self) {
        if !self.reference.assembly_ok {
            return;
        }
        if effective_initial_speed_kph(&self.reference.input.boundary) <= EFFECTIVE_ZERO_SPEED_KPH {
            return;
        }
        let trim = crate::trim::compute_trim(
            &crate::trim::TrimInput::new(&self.reference.input).with_reference(&self.reference),
        );
        self.apply_trim(&trim);
    }

    pub fn apply_trim(&mut self, trim: &TrimResult) {
        let x0 = trim.x0;
        let u0_ctrl = trim.u0;
        let eff_speed_kph = if trim.classification == MotionClassification::Static
            || !trim.speed_kph.is_finite()
            || trim.speed_kph <= EFFECTIVE_ZERO_SPEED_KPH
        {
            0.0
        } else {
            trim.speed_kph
        };
        let is_static = eff_speed_kph <= EFFECTIVE_ZERO_SPEED_KPH;
        let v0 = eff_speed_kph / 3.6;
        self.trim_result = Some(*trim);
        self.equilibrium = trim.equilibrium;
        self.u0 = if is_static {
            ActuatorCommand::default()
        } else if let Some(eq) = trim.equilibrium {
            eq.u0
        } else {
            ActuatorCommand {
                rack_shift_m: if u0_ctrl.rack_shift.is_finite() {
                    u0_ctrl.rack_shift
                } else {
                    0.0
                },
                throttle: if u0_ctrl.throttle.is_finite() {
                    scalar::clamp(u0_ctrl.throttle, 0.0, 1.0)
                } else {
                    0.0
                },
                brake: if u0_ctrl.brake.is_finite() {
                    scalar::clamp(u0_ctrl.brake, 0.0, 1.0)
                } else {
                    0.0
                },
            }
        };
        self.base_steer_deg = if is_static || !u0_ctrl.steer_deg.is_finite() {
            0.0
        } else {
            u0_ctrl.steer_deg
        };
        let q = quat_from_euler(0.0, x0.pitch, x0.roll);
        self.state.position =
            cg_from_body_point(Vec3::new(0.0, x0.heave, 0.0), q, self.reference.cg_body);
        self.state.velocity = if is_static {
            Vec3::zero()
        } else {
            Vec3::new(
                v0 * scalar::cos(x0.beta_rad),
                0.0,
                v0 * scalar::sin(x0.beta_rad),
            )
        };
        self.state.quaternion = q;
        self.state.omega_body = if is_static {
            Vec3::zero()
        } else {
            rotate_inverse(q, Vec3::new(0.0, x0.yaw_rate, 0.0))
        };
        self.state.wheel_omega = if is_static { [0.0; 4] } else { x0.wheel_omega };
        self.state.wheel_angle = [0.0; 4];
        self.tire_state.kappa = if is_static { [0.0; 4] } else { x0.kappa };
        self.tire_state.sigma_y = if is_static { [0.0; 4] } else { x0.sigma_y };
        self.rack_vel = 0.0;
        self.corner_seed = [None; 4];
        self.corner_ratio = [None; 4];
        self.rack_slope = None;
        self.last_steer_delta_deg = None;
        self.maneuver_prepassed = false;
        let manual_delta = canonical_zero(self.manual_steer_deg);
        self.apply_steer_delta(manual_delta);
        if !is_static && self.reference.assembly_ok {
            let mut cache = MarkovSuspensionCache::default();
            evaluate_markov_suspension_into(
                &self.reference,
                x0.heave,
                x0.pitch,
                x0.roll,
                self.rack_shift,
                &mut self.corner_seed,
                &mut cache,
            );
        }
        self.contact = if is_static {
            ContactState::default()
        } else {
            ContactState {
                mode: ContactMode::Slip,
                branch: ContactBranch::Tire,
                reason: Some(if trim.classification == MotionClassification::Corner {
                    ContactReason::Corner
                } else {
                    ContactReason::Cruise
                }),
                ..ContactState::default()
            }
        };
        self.flags.holding = is_static;
        self.flags.sliding = !is_static;
        self.thermal = BrakeDiscThermal::new();
        self.sync_previous_visual();
    }

    pub fn sync_previous_visual(&mut self) {
        self.previous_visual = PreviousVisual {
            position: self.state.position,
            quaternion: self.state.quaternion,
            wheel_angle: self.state.wheel_angle,
            time: self.time,
        };
    }

    pub fn set_excitation(&mut self, excitation: Option<Arc<ExcitationFunctionsV1>>) {
        self.maneuver_prepassed = false;
        if let Some(exc) = excitation.filter(|e| e.has_active_channels()) {
            let prog = ProgramRuntime::new(exc, &self.reference.input);
            if prog.has_perturbation {
                self.full_speed_rig = true;
            }
            self.program = Some(prog);
        } else {
            self.program = None;
        }
    }

    pub fn stop_excitation(&mut self) {
        self.program = None;
        self.step_override = None;
        self.rack_vel = 0.0;
        self.maneuver_prepassed = false;
    }

    pub fn set_step_override(&mut self, override_input: Option<StepOverride>) {
        self.step_override = override_input;
        self.maneuver_prepassed = false;
    }

    pub fn set_manual_controls(
        &mut self,
        steer_deg: Option<Scalar>,
        throttle: Option<Scalar>,
        brake: Option<Scalar>,
    ) {
        if let Some(s) = steer_deg.filter(|v| v.is_finite()) {
            self.manual_steer_deg = s;
            self.calibrate_rack();
        }
        if let Some(t) = throttle.filter(|v| v.is_finite()) {
            self.driver_input.throttle = scalar::clamp(t, 0.0, 1.0);
        }
        if let Some(b) = brake.filter(|v| v.is_finite()) {
            self.driver_input.brake = scalar::clamp(b, 0.0, 1.0);
        }
        self.maneuver_prepassed = false;
    }

    #[must_use]
    pub fn program_is_active(&self) -> bool {
        self.program
            .as_ref()
            .is_some_and(|runtime| runtime.is_active(self.time))
    }

    pub fn evaluate(&mut self, dt: Scalar) -> Evaluation {
        let mut out = Evaluation::default();
        evaluate_sim_into(self, dt, true, &mut out);
        out
    }

    pub fn evaluate_fast(&mut self, dt: Scalar) -> Evaluation {
        let mut out = Evaluation::default();
        evaluate_sim_into(self, dt, false, &mut out);
        out
    }

    pub fn capture_fast_boundary_into(&mut self, dt: Scalar, scratch: &mut SweepStepScratch) {
        let seeds = self.corner_seed;
        let ratios = self.corner_ratio;
        evaluate_sim_into(self, dt, false, &mut scratch.boundary_eval);
        scratch.boundary_eval.euler = euler_from_quat(self.state.quaternion);
        scratch.next_seed = self.corner_seed;
        scratch.next_ratio = self.corner_ratio;
        scratch.rack_shift = self.rack_shift;
        scratch.rack_vel = self.rack_vel;
        scratch.actuator = self.step_override.and_then(|ov| ov.actuator);
        self.corner_seed = seeds;
        self.corner_ratio = ratios;
    }
}

#[derive(Clone, Copy, Debug)]
pub struct SweepStepScratch {
    pub step_eval: Evaluation,
    pub boundary_eval: Evaluation,
    pub has_cached: bool,
    pub next_seed: [Option<CornerSeed>; 4],
    pub next_ratio: [Option<Scalar>; 4],
    pub rack_shift: Scalar,
    pub rack_vel: Scalar,
    pub actuator: Option<ActuatorCommand>,
}

impl SweepStepScratch {
    #[inline(never)]
    #[must_use]
    pub fn new() -> Self {
        Self {
            step_eval: Evaluation::default(),
            boundary_eval: Evaluation::default(),
            has_cached: false,
            next_seed: [None; 4],
            next_ratio: [None; 4],
            rack_shift: 0.0,
            rack_vel: 0.0,
            actuator: None,
        }
    }
}

impl Default for SweepStepScratch {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Clone, Copy, Debug, Default)]
struct ForceAccumulator {
    cg: Vec3,
    force: Vec3,
    parts: MomentParts,
}

impl ForceAccumulator {
    fn apply(&mut self, point: Vec3, force: Vec3, bucket: usize) {
        let arm = point.sub(self.cg);
        self.force.x += force.x;
        self.force.y += force.y;
        self.force.z += force.z;
        let part = match bucket {
            0 => &mut self.parts.normal,
            1 => &mut self.parts.friction,
            2 => &mut self.parts.impulse,
            _ => &mut self.parts.aero,
        };
        part.x += arm.y * force.z - arm.z * force.y;
        part.y += arm.z * force.x - arm.x * force.z;
        part.z += arm.x * force.y - arm.y * force.x;
    }

    fn apply_corners_symmetric(&mut self, points: [Vec3; 4], forces: [Vec3; 4], bucket: usize) {
        let mut m = [Vec3::zero(); 4];
        for i in 0..4 {
            let arm = points[i].sub(self.cg);
            let f = forces[i];
            m[i] = Vec3::new(
                arm.y * f.z - arm.z * f.y,
                arm.z * f.x - arm.x * f.z,
                arm.x * f.y - arm.y * f.x,
            );
        }
        let f_tot = forces[0].add(forces[1]).add(forces[2].add(forces[3]));
        let m_tot = m[0].add(m[1]).add(m[2].add(m[3]));
        self.force = self.force.add(f_tot);
        let part = match bucket {
            0 => &mut self.parts.normal,
            1 => &mut self.parts.friction,
            2 => &mut self.parts.impulse,
            _ => &mut self.parts.aero,
        };
        *part = part.add(m_tot);
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct CoupledContactInput {
    pub f_inboard: Scalar,
    pub k_x: Scalar,
    pub k_z: Scalar,
    pub k_phi: Scalar,
    pub drive_torque: Scalar,
    pub brake_cap: Scalar,
    pub surface_grip: Scalar,
    pub compound: TireCompound,
    pub tire_width: Scalar,
    pub v_patch_x: Scalar,
    pub v_patch_z: Scalar,
    pub fwd_x: Scalar,
    pub fwd_z: Scalar,
    pub right_x: Scalar,
    pub right_z: Scalar,
    pub wheel_omega: Scalar,
    pub wheel_radius: Scalar,
    pub wheel_inertia: Scalar,
    pub prev_kappa: Scalar,
    pub prev_sigma_y: Scalar,
    pub dt: Scalar,
    pub braking: bool,
    pub driving: bool,
    pub sin_gamma: Scalar,
}

#[allow(clippy::too_many_arguments)]
#[must_use]
pub fn outboard_brake_torque(
    wheel_omega: Scalar,
    drive_torque: Scalar,
    brake_cap: Scalar,
    tire_fx: Scalar,
    normal_n: Scalar,
    wheel_radius: Scalar,
    wheel_inertia: Scalar,
    d_fx_domega: Scalar,
    dt: Scalar,
) -> Scalar {
    let cap = if brake_cap.is_finite() {
        scalar::js_max(0.0, brake_cap)
    } else {
        0.0
    };
    if cap <= 0.0 {
        return 0.0;
    }
    let om = if wheel_omega.is_finite() {
        wheel_omega
    } else {
        0.0
    };
    let drive = if drive_torque.is_finite() {
        drive_torque
    } else {
        0.0
    };
    let fx = if tire_fx.is_finite() { tire_fx } else { 0.0 };
    let n = if normal_n.is_finite() {
        scalar::js_max(0.0, normal_n)
    } else {
        0.0
    };
    let radius = if wheel_radius.is_finite() && wheel_radius > 0.05 {
        wheel_radius
    } else {
        0.36
    };
    let inertia = if wheel_inertia.is_finite() && wheel_inertia > 0.05 {
        wheel_inertia
    } else {
        1.25
    };
    let jac = if d_fx_domega.is_finite() {
        scalar::js_max(0.0, d_fx_domega)
    } else {
        0.0
    };
    let rolling = driveline::DRIVELINE_ROLL_RESIST * n * radius * scalar::tanh(om / 0.5);
    let spin_damp = driveline::DRIVELINE_SPIN_DAMP * om;
    let non_brake = drive - fx * radius - rolling - spin_damp;
    if dt.is_finite() && dt > 1e-12 {
        let denom = inertia + (jac * radius + driveline::DRIVELINE_SPIN_DAMP) * dt;
        let needed = (om * denom) / dt + non_brake;
        scalar::clamp(needed, -cap, cap)
    } else if om.abs() > 1e-9 {
        cap.copysign(om)
    } else {
        scalar::clamp(non_brake, -cap, cap)
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub(crate) fn solve_coupled_corner_contact(input: &CoupledContactInput) -> (Scalar, TireResult) {
    let radius = if input.wheel_radius.is_finite() && input.wheel_radius > 0.05 {
        input.wheel_radius
    } else {
        0.36
    };
    let wheel_inertia = if input.wheel_inertia.is_finite() && input.wheel_inertia > 0.05 {
        input.wheel_inertia
    } else {
        1.25
    };
    let om = if input.wheel_omega.is_finite() {
        input.wheel_omega
    } else {
        0.0
    };
    let drive_torque = if input.drive_torque.is_finite() {
        input.drive_torque
    } else {
        0.0
    };
    let spin_damp = driveline::DRIVELINE_SPIN_DAMP * om;
    let roll_coeff = driveline::DRIVELINE_ROLL_RESIST * radius * scalar::tanh(om / 0.5);

    let eval_at = |normal_n: Scalar| -> (Scalar, TireResult) {
        let mut tire_res = TireResult::default();
        tire::evaluate_corner_into(
            &tire::TireParams {
                normal_n,
                surface_grip: input.surface_grip,
                compound: input.compound,
                tire_width: input.tire_width,
                v_patch_x: input.v_patch_x,
                v_patch_z: input.v_patch_z,
                fwd_x: input.fwd_x,
                fwd_z: input.fwd_z,
                right_x: input.right_x,
                right_z: input.right_z,
                wheel_omega: om,
                wheel_radius: radius,
                prev_kappa: input.prev_kappa,
                prev_sigma_y: input.prev_sigma_y,
                dt: input.dt,
                braking: input.braking,
                driving: input.driving,
                sin_gamma: input.sin_gamma,
            },
            &mut tire_res,
        );
        let brake_signed = outboard_brake_torque(
            om,
            drive_torque,
            input.brake_cap,
            tire_res.fx,
            normal_n,
            radius,
            wheel_inertia,
            tire_res.d_fx_domega,
            input.dt,
        );
        let tau_upright = -(brake_signed + roll_coeff * normal_n + spin_damp);
        let rhs = input.f_inboard
            - tire_res.force_road_x * input.k_x
            - tire_res.force_road_z * input.k_z
            - tau_upright * input.k_phi;
        (rhs, tire_res)
    };

    if input.k_x == 0.0 && input.k_z == 0.0 && input.k_phi == 0.0 {
        let n = scalar::js_max(0.0, input.f_inboard);
        let (_, res) = eval_at(n);
        return (n, res);
    }

    let brake0 = outboard_brake_torque(
        om,
        drive_torque,
        input.brake_cap,
        0.0,
        0.0,
        radius,
        wheel_inertia,
        0.0,
        input.dt,
    );
    let rhs0 = input.f_inboard + (brake0 + spin_damp) * input.k_phi;
    if !rhs0.is_finite() || rhs0 <= 0.0 {
        let (_, res) = eval_at(0.0);
        return (0.0, res);
    }

    let mut n0 = scalar::js_max(1e-3, rhs0);
    let (r0, mut res0) = eval_at(n0);
    let mut g0 = n0 - scalar::js_max(0.0, r0);
    if g0.abs() <= 1e-13 {
        return (n0, res0);
    }

    let mut n1 = scalar::js_max(0.0, r0);
    if (n1 - n0).abs() <= 1e-14 {
        let (_, res) = eval_at(n1);
        return (n1, res);
    }
    let (mut r1, mut res1) = eval_at(n1);
    let mut g1 = n1 - scalar::js_max(0.0, r1);
    if g1.abs() <= 1e-13 {
        return (n1, res1);
    }

    let mut lo = 0.0;
    let mut g_lo = -rhs0;
    let mut hi = Scalar::INFINITY;
    let mut g_hi = Scalar::INFINITY;
    for (n_c, g_c) in [(n0, g0), (n1, g1)] {
        if g_c < 0.0 && n_c > lo {
            lo = n_c;
            g_lo = g_c;
        } else if g_c > 0.0 && n_c < hi {
            hi = n_c;
            g_hi = g_c;
        }
    }

    for _ in 0..10 {
        let dg = g1 - g0;
        let mut next_n = if dg.is_finite() && dg.abs() > 1e-12 {
            n1 - g1 * ((n1 - n0) / dg)
        } else {
            scalar::js_max(0.0, r1)
        };
        if hi.is_finite() && !(next_n > lo && next_n < hi) {
            next_n = if (g_hi - g_lo).abs() > 1e-12 {
                let sec = lo - g_lo * ((hi - lo) / (g_hi - g_lo));
                if sec > lo && sec < hi {
                    0.5 * (sec + 0.5 * (lo + hi))
                } else {
                    0.5 * (lo + hi)
                }
            } else {
                0.5 * (lo + hi)
            };
        } else if !next_n.is_finite() || next_n < 0.0 {
            next_n = scalar::js_max(0.0, 0.5 * n1);
        }
        let (r_next, res_next) = eval_at(next_n);
        let g_next = next_n - scalar::js_max(0.0, r_next);
        if g_next.abs() <= 1e-13 {
            return (next_n, res_next);
        }
        if g_next < 0.0 && next_n > lo {
            lo = next_n;
            g_lo = g_next;
        } else if g_next > 0.0 && next_n < hi {
            hi = next_n;
            g_hi = g_next;
        }
        n0 = n1;
        g0 = g1;
        res0 = res1;
        n1 = next_n;
        r1 = r_next;
        g1 = g_next;
        res1 = res_next;
    }

    if g1.abs() <= g0.abs() {
        (n1, res1)
    } else {
        (n0, res0)
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn ratio_state(
    previous: &mut Option<Scalar>,
    row_d_ld_delta: Scalar,
    instant: Option<Scalar>,
) -> (RatioStatus, Scalar) {
    let design = if row_d_ld_delta.abs() > 1e-6 {
        row_d_ld_delta.abs()
    } else {
        0.5
    };
    let value = instant.unwrap_or(Scalar::NAN);
    if !value.is_finite() {
        return (RatioStatus::NonFinite, previous.unwrap_or(design));
    }
    let in_range = value > SUSP_INSTANT_RATIO_MIN && value < SUSP_RATIO_MAX;
    let near = in_range && value / design > 0.3 && value / design < 3.0;
    if !near {
        return (RatioStatus::OutOfRange, previous.unwrap_or(design));
    }
    let Some(prev) = *previous else {
        *previous = Some(value);
        return (RatioStatus::Ok, value);
    };
    let scale = scalar::js_max(prev.abs(), 1e-6);
    if (value - prev).abs() / scale < 0.2 {
        *previous = Some(value);
        (RatioStatus::Ok, value)
    } else {
        let max_delta = 0.2 * scale;
        let slewed = prev + scalar::clamp(value - prev, -max_delta, max_delta);
        *previous = Some(slewed);
        (RatioStatus::JumpClamped, slewed)
    }
}

#[allow(clippy::too_many_arguments)]
#[cfg_attr(target_arch = "wasm32", inline(never))]
fn record_friction_entry(
    index: usize,
    force: Vec3,
    tire_usage: Option<Scalar>,
    corners: &mut [CornerEvaluation; 4],
    output: &mut [Vec3; 4],
    usage: &mut Scalar,
    friction_coefficient: Scalar,
) {
    output[index] = force;
    corners[index].friction = force;
    if let Some(value) = tire_usage.filter(|value| value.is_finite()) {
        *usage = scalar::js_max(*usage, value);
    } else if corners[index].force > 1e-9 {
        *usage = scalar::js_max(
            *usage,
            scalar::js_hypot2(force.x, force.z) / (friction_coefficient * corners[index].force),
        );
    }
}

fn commit_corners_to_accum(
    corners: &[CornerEvaluation; 4],
    friction_forces: &[Vec3; 4],
    accum: &mut ForceAccumulator,
    apply_friction: bool,
) {
    let points = core::array::from_fn(|i| corners[i].contact);
    let normals = core::array::from_fn(|i| Vec3::new(0.0, corners[i].force, 0.0));
    accum.apply_corners_symmetric(points, normals, 0);
    if apply_friction {
        accum.apply_corners_symmetric(points, *friction_forces, 1);
    }
}

#[cold]
#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn corner_fallback_step(
    geom: &CornerGeometry,
    row: &SpringDesign,
    rel_y: Scalar,
    rel_vel: Scalar,
    corner: &mut CornerEvaluation,
    solved: &mut CornerSolution,
    seed_slot: &mut Option<CornerSeed>,
) {
    let d_ld_delta = row.d_ld_delta;
    let design_y = if row.design_corner_y == 0.0 {
        0.0
    } else {
        row.design_corner_y
    };
    let travel = scalar::clamp(rel_y - design_y, -0.08, 0.08);
    let speed = scalar::clamp(rel_vel, -2.0, 2.0);
    let length_dot = -d_ld_delta * speed;
    corner.length_dot = length_dot;
    corner.fallback_reason = Some(if !solved.converged {
        "frame"
    } else if !solved.rocker.feasible {
        "rocker"
    } else {
        "ratio"
    });
    solved.ok = false;
    let fallback = suspension::rocker_angle_for_coil(
        geom,
        row.length0 - d_ld_delta * travel,
        Some(solved.rocker.angle),
    );
    corner.coil_length = fallback.length;
    solved.rocker_angle = fallback.angle;
    solved.seed.rocker_angle = fallback.angle;
    *seed_slot = Some(solved.seed);
    solved.rocker = suspension::RockerSolution {
        angle: fallback.angle,
        residual: suspension::rocker_residual_for_test(
            geom,
            solved.push_point,
            fallback.angle,
        ),
        feasible: false,
        branch: 0,
    };
    corner.coil_source = "fallback";
    corner.spring_force = scalar::clamp(
        -row.torsion_rate * (fallback.angle - row.ref_angle) * row.d_theta_dy,
        -20000.0,
        20000.0,
    );
    corner.damping_force = scalar::clamp(
        row.coil_damping * length_dot * d_ld_delta,
        -20000.0,
        20000.0,
    );
}

#[cold]
#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn fill_parking_telemetry(
    out: &mut Evaluation,
    body: &BodyState,
    friction_coefficient: Scalar,
    compound: TireCompound,
    width_f: Scalar,
    width_r: Scalar,
    fwd_x: Scalar,
    fwd_z: Scalar,
    right_x: Scalar,
    right_z: Scalar,
    wheel_radius: Scalar,
    sin_gammas: [Scalar; 4],
) {
    for (index, &sin_gamma) in sin_gammas.iter().enumerate() {
        let friction = out.corners[index].friction;
        let mu_eff = tire::effective_mu_with_camber(
            out.corners[index].force,
            friction_coefficient,
            compound,
            if index < 2 { width_f } else { width_r },
            sin_gamma,
        );
        let f_max = if out.corners[index].force > 1e-6 {
            mu_eff * out.corners[index].force
        } else {
            0.0
        };
        let fx = friction.x * fwd_x + friction.z * fwd_z;
        let fy = friction.x * right_x + friction.z * right_z;
        let u = if f_max > 1e-6 {
            scalar::js_hypot2(fx, fy) / f_max
        } else {
            0.0
        };
        let mut summary = TireResult {
            fx,
            fy,
            f_max,
            mu_eff,
            usage: u,
            status: if out.corners[index].force <= 1.0 {
                TireStatus::Lift
            } else if u >= 0.90 {
                TireStatus::Slide
            } else {
                TireStatus::Grip
            },
            v_wheel: body.wheel_omega[index] * wheel_radius,
            ..TireResult::default()
        };
        summary.force_road_x = friction.x;
        summary.force_road_z = friction.z;
        out.corners[index].tire = summary;
    }
}

#[derive(Clone, Copy, Debug)]
struct SuspensionStageOutput {
    wheel_quats: [Option<Quat>; 4],
    f_inboard: [Scalar; 4],
    k_xs: [Scalar; 4],
    k_zs: [Scalar; 4],
    k_phis: [Scalar; 4],
    sin_gammas: [Scalar; 4],
    solver_ok: bool,
    degraded: bool,
    any_diverged: bool,
    any_ratio_degraded: bool,
}

#[allow(clippy::too_many_arguments, clippy::needless_range_loop)]
fn evaluate_suspension_stage_into(
    reference: &StaticReference,
    body_point_local: Vec3,
    cg_local: Vec3,
    q: Quat,
    velocity: Vec3,
    omega_road: Vec3,
    rack_shift: Scalar,
    rack_vel: Scalar,
    road_y_arr: [Scalar; 4],
    road_vel_arr: [Scalar; 4],
    full_telemetry: bool,
    corner_seed: &mut [Option<CornerSeed>; 4],
    corner_ratio: &mut [Option<Scalar>; 4],
    out: &mut Evaluation,
) -> SuspensionStageOutput {
    let setup = &reference.input.setup;
    let cg_body = reference.cg_body;
    let mut wheel_quats = [None; 4];
    let mut thetas = [0.0; 4];
    let mut s_thetas = [0.0; 4];
    let mut k_xs = [0.0; 4];
    let mut k_zs = [0.0; 4];
    let mut k_phis = [0.0; 4];
    let mut sin_gammas = [0.0; 4];
    let mut solver_ok = true;
    let mut degraded = false;
    let mut any_diverged = false;
    let mut any_ratio_degraded = false;
    out.ratio_status = [RatioStatus::Ok; 4];
    let nb = suspension::body_normal(q);
    #[cfg(not(target_arch = "wasm32"))]
    let mut fast_out = [suspension::FastCornerOutput::default(); 4];
    #[cfg(not(target_arch = "wasm32"))]
    let used_fast = !full_telemetry
        && suspension::solve_four_corners_fast(
            &reference.suspension,
            body_point_local,
            q,
            nb,
            rack_shift,
            corner_seed,
            &road_y_arr,
            &mut fast_out,
        );
    let mut solved = CornerSolution::empty();
    for index in 0..4 {
        let wheel = &reference.wheels[index];
        let row = &reference.spring_design[index];
        let arm = Vec3::new(wheel.x - cg_body.x, -cg_body.y, wheel.z - cg_body.z);
        let arm_road = rotate(q, arm);
        let corner_y = cg_local.y + arm_road.y;
        let road_y = road_y_arr[index];
        let road_vel = road_vel_arr[index];
        let rel_y = corner_y - road_y;
        let geom = &reference.suspension.corners[index];

        let prev_seed = corner_seed[index];
        #[derive(Clone, Copy)]
        struct CornerGeomStep {
            solved_ok: bool,
            converged: bool,
            rocker_feasible: bool,
            motion_ratio_ok: bool,
            motion_ratio_val: Option<Scalar>,
            d_theta_dy_opt: Option<Scalar>,
            rocker_angle: Scalar,
            coil_length: Scalar,
            contact_road: Vec3,
            wheel_pos_road: Vec3,
            wheel_quat: Quat,
            k_x: Scalar,
            k_z: Scalar,
            k_phi: Scalar,
            sin_gamma: Scalar,
            k_rack_x: Scalar,
            k_rack_z: Scalar,
            d_l_d_rack: Scalar,
        }
        let geom_step = {
            #[cfg(not(target_arch = "wasm32"))]
            let fast = if used_fast {
                let fc = &fast_out[index];
                corner_seed[index] = Some(fc.seed);
                Some(CornerGeomStep {
                    solved_ok: true,
                    converged: true,
                    rocker_feasible: true,
                    motion_ratio_ok: true,
                    motion_ratio_val: Some(fc.motion_ratio),
                    d_theta_dy_opt: Some(fc.d_theta_dy),
                    rocker_angle: fc.rocker_angle,
                    coil_length: fc.coil_length,
                    contact_road: fc.contact_road,
                    wheel_pos_road: fc.wheel_pos_road,
                    wheel_quat: fc.wheel_quat,
                    k_x: fc.k_x,
                    k_z: fc.k_z,
                    k_phi: fc.k_phi,
                    sin_gamma: fc.sin_gamma,
                    k_rack_x: fc.k_rack_x,
                    k_rack_z: fc.k_rack_z,
                    d_l_d_rack: fc.d_l_d_rack,
                })
            } else {
                None
            };
            #[cfg(target_arch = "wasm32")]
            let fast: Option<CornerGeomStep> = None;
            if let Some(res) = fast {
                res
            } else {
                suspension::solve_corner_into(
                    geom,
                    body_point_local,
                    q,
                    nb,
                    rack_shift,
                    prev_seed,
                    true,
                    road_y,
                    &mut solved,
                );
                corner_seed[index] = Some(solved.seed);
                CornerGeomStep {
                    solved_ok: solved.ok,
                    converged: solved.converged,
                    rocker_feasible: solved.rocker.feasible,
                    motion_ratio_ok: solved.motion_ratio_ok,
                    motion_ratio_val: solved.motion_ratio,
                    d_theta_dy_opt: solved.d_theta_dy,
                    rocker_angle: solved.rocker_angle,
                    coil_length: solved.coil_length,
                    contact_road: solved.contact_road,
                    wheel_pos_road: solved.wheel_pos_road,
                    wheel_quat: solved.wheel_quat,
                    k_x: solved.k_x,
                    k_z: solved.k_z,
                    k_phi: solved.k_phi,
                    sin_gamma: solved.sin_gamma,
                    k_rack_x: solved.k_rack_x,
                    k_rack_z: solved.k_rack_z,
                    d_l_d_rack: solved.d_l_d_rack,
                }
            }
        };

        let (ratio_status, ratio) = ratio_state(
            &mut corner_ratio[index],
            row.d_ld_delta,
            geom_step.motion_ratio_val,
        );
        let ratio_ok = ratio_status == RatioStatus::Ok;
        out.ratio_status[index] = ratio_status;
        if !geom_step.converged || !geom_step.rocker_feasible {
            any_diverged = true;
            degraded = true;
        } else if !ratio_ok || !geom_step.motion_ratio_ok {
            any_ratio_degraded = true;
            degraded = true;
        }
        let contact_arm = geom_step.contact_road.sub(cg_local);
        let contact_velocity = Vec3::new(
            velocity.x + (omega_road.y * contact_arm.z - omega_road.z * contact_arm.y),
            velocity.y + (omega_road.z * contact_arm.x - omega_road.x * contact_arm.z),
            velocity.z + (omega_road.x * contact_arm.y - omega_road.y * contact_arm.x),
        );
        let yc_dot = road_vel - contact_velocity.y;
        let rel_vel = -yc_dot;

        let corner = &mut out.corners[index];
        corner.index = index;
        corner.corner_y = corner_y;
        corner.corner_rel_y = rel_y;
        corner.corner_velocity_y = contact_velocity.y;
        corner.corner_rel_vel_y = rel_vel;
        corner.road_y = road_y;
        corner.road_vel_y = road_vel;
        corner.bump_stop_force = 0.0;
        corner.fallback_reason = None;
        corner.friction = Vec3::zero();

        sin_gammas[index] = geom_step.sin_gamma;
        if geom_step.solved_ok && ratio_ok {
            let d_ld_delta = -ratio;
            let length_dot = d_ld_delta * yc_dot + geom_step.d_l_d_rack * rack_vel;
            corner.coil_length = geom_step.coil_length;
            corner.length_dot = length_dot;
            corner.coil_source = "mechanism";
            let s_th = geom_step
                .d_theta_dy_opt
                .filter(|value| value.is_finite())
                .unwrap_or(row.d_theta_dy);
            thetas[index] = geom_step.rocker_angle;
            s_thetas[index] = s_th;
            k_xs[index] = geom_step.k_x;
            k_zs[index] = geom_step.k_z;
            k_phis[index] = geom_step.k_phi;
            corner.spring_force =
                -row.torsion_rate * (geom_step.rocker_angle - row.ref_angle) * s_th;
            corner.damping_force = row.coil_damping * length_dot * d_ld_delta;
        } else {
            #[cfg(not(target_arch = "wasm32"))]
            if used_fast {
                suspension::solve_corner_into(
                    geom,
                    body_point_local,
                    q,
                    nb,
                    rack_shift,
                    prev_seed,
                    true,
                    road_y,
                    &mut solved,
                );
            }
            corner_fallback_step(
                geom,
                row,
                rel_y,
                rel_vel,
                corner,
                &mut solved,
                &mut corner_seed[index],
            );
            thetas[index] = solved.rocker_angle;
            s_thetas[index] = row.d_theta_dy;
            k_xs[index] = 0.0;
            k_zs[index] = 0.0;
            k_phis[index] = 0.0;
        }
        let design_y = if row.design_corner_y == 0.0 {
            0.0
        } else {
            row.design_corner_y
        };
        let gap = if row.bump_stop_gap.is_finite() {
            row.bump_stop_gap
        } else {
            0.05
        };
        let mr0 = if row.motion_ratio.is_finite() && row.motion_ratio.abs() > 1e-6 {
            row.motion_ratio.abs()
        } else if row.d_ld_delta.abs() > 1e-6 {
            row.d_ld_delta.abs()
        } else {
            0.5
        };
        let mr_inst = if geom_step.solved_ok && ratio_ok {
            ratio
        } else {
            mr0
        };
        let compression = if corner.coil_length.is_finite() {
            scalar::js_max(0.0, (row.length0 - corner.coil_length) / mr0)
        } else {
            scalar::js_max(0.0, design_y - rel_y)
        };
        let remaining = gap - compression;
        corner.remaining_gap_mm = remaining * 1000.0;
        if remaining < 0.0 {
            let penetration = -remaining;
            let pen_dot = -corner.length_dot / mr0;
            let bump_ratio = penetration / (penetration + BUMP_STOP_KNEE_M);
            let elastic = BUMP_STOP_STIFFNESS_N_PER_M * penetration * bump_ratio;
            let viscous = BUMP_STOP_VISCOUS_DAMPING_N_S_PER_M * bump_ratio * pen_dot;
            corner.bump_stop_force = scalar::js_max(0.0, elastic + viscous) * (mr_inst / mr0);
        }
        corner.motion_ratio = ratio;
        corner.contact = geom_step.contact_road;
        corner.wheel_pos = geom_step.wheel_pos_road;
        corner.raw_force = corner.spring_force + corner.damping_force + corner.bump_stop_force;
        wheel_quats[index] = Some(geom_step.wheel_quat);
        if !geom_step.solved_ok {
            solver_ok = false;
        }
        corner.solved = if full_telemetry { Some(solved) } else { None };
        corner.contact_velocity = contact_velocity;
        let (krx, krz) = if geom_step.solved_ok && ratio_ok {
            (geom_step.k_rack_x, geom_step.k_rack_z)
        } else {
            (0.0, 0.0)
        };
        out.corner_k_x[index] = k_xs[index];
        out.corner_k_z[index] = k_zs[index];
        out.corner_k_rack_x[index] = krx;
        out.corner_k_rack_z[index] = krz;
        corner.slip_velocity = [
            contact_velocity.x + k_xs[index] * yc_dot + krx * rack_vel,
            contact_velocity.z + k_zs[index] * yc_dot + krz * rack_vel,
        ];
    }
    let k_arb_f = scalar::js_max(0.0, setup.arb_rate_f);
    let k_arb_r = scalar::js_max(0.0, setup.arb_rate_r);
    let df = thetas[0] - thetas[1];
    let dr = thetas[2] - thetas[3];
    out.corners[0].arb_force = -k_arb_f * df * s_thetas[0];
    out.corners[1].arb_force = k_arb_f * df * s_thetas[1];
    out.corners[2].arb_force = -k_arb_r * dr * s_thetas[2];
    out.corners[3].arb_force = k_arb_r * dr * s_thetas[3];
    let mut f_inboard = [0.0; 4];
    for i in 0..4 {
        out.corners[i].raw_force += out.corners[i].arb_force;
        f_inboard[i] = out.corners[i].raw_force;
        out.corners[i].force = scalar::js_max(0.0, f_inboard[i]);
    }
    SuspensionStageOutput {
        wheel_quats,
        f_inboard,
        k_xs,
        k_zs,
        k_phis,
        sin_gammas,
        solver_ok,
        degraded,
        any_diverged,
        any_ratio_degraded,
    }
}

#[allow(clippy::too_many_arguments, clippy::needless_range_loop)]
fn evaluate_tire_coupled_stage_into(
    reference: &StaticReference,
    q: Quat,
    wheel_omega: [Scalar; 4],
    tire_state: &TireState,
    grip_scale: [Scalar; 4],
    friction_coefficient: Scalar,
    driver_throttle: Scalar,
    driver_brake: Scalar,
    dt: Scalar,
    f_inboard: [Scalar; 4],
    k_xs: [Scalar; 4],
    k_zs: [Scalar; 4],
    k_phis: [Scalar; 4],
    sin_gammas: [Scalar; 4],
    wheel_quats: [Option<Quat>; 4],
    out: &mut Evaluation,
    accum: &mut ForceAccumulator,
    usage: &mut Scalar,
) -> (TorqueResult, Scalar) {
    let vehicle = &reference.input.vehicle;
    let setup = &reference.input.setup;
    let wheel_radius = if reference.dims.r > 0.05 {
        reference.dims.r
    } else {
        0.355
    };
    let width_f = if reference.dims.w_f > 0.1 {
        reference.dims.w_f
    } else {
        0.280
    };
    let width_r = if reference.dims.w_r > 0.1 {
        reference.dims.w_r
    } else {
        0.375
    };
    let compound = setup.tire_compound;
    let params = TorqueParams {
        max_drive_torque: if vehicle.max_drive_torque.is_finite() {
            vehicle.max_drive_torque
        } else {
            4200.0
        },
        max_brake_torque: if vehicle.max_brake_torque.is_finite() {
            vehicle.max_brake_torque
        } else {
            14000.0
        },
        brake_bias: if setup.brake_bias.is_finite() {
            setup.brake_bias
        } else {
            56.0
        },
        throttle: driver_throttle,
        brake: driver_brake,
        wheel_omega,
    };
    let result = driveline::compute_torques(&params);
    for index in 0..4 {
        let heading = tire::wheel_heading(q, wheel_quats[index]);
        let corner_mu = if grip_scale[index] == 1.0 {
            friction_coefficient
        } else {
            friction_coefficient * grip_scale[index]
        };
        let (coupled_n, tire_result) = solve_coupled_corner_contact(&CoupledContactInput {
            f_inboard: f_inboard[index],
            k_x: k_xs[index],
            k_z: k_zs[index],
            k_phi: k_phis[index],
            drive_torque: result.drive[index],
            brake_cap: result.brake_cap[index],
            surface_grip: corner_mu,
            compound,
            tire_width: if index < 2 { width_f } else { width_r },
            v_patch_x: out.corners[index].slip_velocity[0],
            v_patch_z: out.corners[index].slip_velocity[1],
            fwd_x: heading.fwd_x,
            fwd_z: heading.fwd_z,
            right_x: heading.right_x,
            right_z: heading.right_z,
            wheel_omega: wheel_omega[index],
            wheel_radius,
            wheel_inertia: driveline::WHEEL_INERTIA[index],
            prev_kappa: tire_state.kappa[index],
            prev_sigma_y: tire_state.sigma_y[index],
            dt,
            braking: result.brake_eff > 0.05,
            driving: result.throttle_eff > 0.05 && index >= 2,
            sin_gamma: sin_gammas[index],
        });
        out.corners[index].force = coupled_n;
        out.corners[index].tire = tire_result;
        record_friction_entry(
            index,
            Vec3::new(tire_result.force_road_x, 0.0, tire_result.force_road_z),
            Some(tire_result.usage),
            &mut out.corners,
            &mut out.friction_forces,
            usage,
            friction_coefficient,
        );
    }
    commit_corners_to_accum(&out.corners, &out.friction_forces, accum, true);
    let sum_normal = (out.corners[0].force + out.corners[1].force)
        + (out.corners[2].force + out.corners[3].force);
    (result, sum_normal)
}

#[allow(clippy::too_many_arguments)]
fn finalize_markov_derivatives(
    reference: &StaticReference,
    aero_eval: &aero::AeroConfig,
    body_point: Vec3,
    cg: Vec3,
    q: Quat,
    velocity: Vec3,
    omega_body: Vec3,
    wheel_omega: [Scalar; 4],
    u: ActuatorCommand,
    f_inboard: [Scalar; 4],
    k_xs: [Scalar; 4],
    k_zs: [Scalar; 4],
    k_phis: [Scalar; 4],
    sin_gammas: [Scalar; 4],
    wheel_quats: [Option<Quat>; 4],
    solver_ok: bool,
    out: &mut MarkovDerivatives,
) {
    let mass = reference.mass;
    let inertia = reference.inertia;
    let gravity = reference.frame.gravity_local;
    let omega_road = rotate(q, omega_body);
    let mut accum = ForceAccumulator {
        cg,
        force: Vec3::new(mass * gravity.x, mass * gravity.y, mass * gravity.z),
        parts: MomentParts::default(),
    };
    let aero = aero::evaluate_with_disturbance(
        Some(aero_eval),
        body_point,
        q,
        cg,
        velocity,
        None,
    );
    if aero.downforce_n > 0.0 {
        accum.apply(aero.cop_road, aero.downforce_road, 3);
    }
    if aero.drag_n > 0.0 {
        accum.apply(cg, aero.drag_road, 3);
    }
    let friction_coefficient = if reference.input.boundary.surface_grip.is_finite() {
        reference.input.boundary.surface_grip
    } else {
        DEFAULT_SURFACE_GRIP
    };
    let wheel_radius = if reference.dims.r > 0.05 {
        reference.dims.r
    } else {
        0.355
    };
    out.eval.friction_forces = [Vec3::zero(); 4];
    let mut usage = 0.0;
    let zero_tire_state = TireState::default();
    let (torques, sum_normal) = evaluate_tire_coupled_stage_into(
        reference,
        q,
        wheel_omega,
        &zero_tire_state,
        [1.0; 4],
        friction_coefficient,
        u.throttle,
        u.brake,
        0.0,
        f_inboard,
        k_xs,
        k_zs,
        k_phis,
        sin_gammas,
        wheel_quats,
        &mut out.eval,
        &mut accum,
        &mut usage,
    );
    let moment = Vec3::new(
        accum.parts.normal.x + accum.parts.friction.x + accum.parts.aero.x,
        accum.parts.normal.y + accum.parts.friction.y + accum.parts.aero.y,
        accum.parts.normal.z + accum.parts.friction.z + accum.parts.aero.z,
    );
    let a_req = omega_road.cross(velocity);
    let force_residual = Vec3::new(
        accum.force.x - mass * a_req.x,
        accum.force.y - mass * a_req.y,
        accum.force.z - mass * a_req.z,
    );
    let inertia_moment = Vec3::new(
        inertia.ixx * omega_body.x,
        inertia.iyy * omega_body.y,
        inertia.izz * omega_body.z,
    );
    let gyro_body = omega_body.cross(inertia_moment);
    let gyro_road = rotate(q, gyro_body);
    let moment_residual = Vec3::new(
        moment.x - gyro_road.x,
        moment.y - gyro_road.y,
        moment.z - gyro_road.z,
    );
    let moment_body = rotate_inverse(q, moment);
    let alpha_body = Vec3::new(
        (moment_body.x - gyro_body.x) / inertia.ixx,
        (moment_body.y - gyro_body.y) / inertia.iyy,
        (moment_body.z - gyro_body.z) / inertia.izz,
    );
    let mut wheel_torque_residual = [0.0; 4];
    let mut wheel_omega_dot = [0.0; 4];
    for i in 0..4 {
        let om = wheel_omega[i];
        let n = out.eval.corners[i].force;
        let fx = out.eval.corners[i].tire.fx;
        let rolling = driveline::DRIVELINE_ROLL_RESIST * n * wheel_radius * scalar::tanh(om / 0.5);
        let spin_damp = driveline::DRIVELINE_SPIN_DAMP * om;
        let brake_signed = outboard_brake_torque(
            om,
            torques.drive[i],
            torques.brake_cap[i],
            fx,
            n,
            wheel_radius,
            driveline::WHEEL_INERTIA[i],
            out.eval.corners[i].tire.d_fx_domega,
            0.0,
        );
        let tau = torques.drive[i] - fx * wheel_radius - rolling - spin_damp - brake_signed;
        wheel_torque_residual[i] = tau;
        wheel_omega_dot[i] = tau / driveline::WHEEL_INERTIA[i];
    }
    out.accel_excess = Vec3::new(
        force_residual.x / mass,
        force_residual.y / mass,
        force_residual.z / mass,
    );
    out.alpha_body = alpha_body;
    out.force_residual = force_residual;
    out.moment_residual = moment_residual;
    out.wheel_torque_residual = wheel_torque_residual;
    out.wheel_omega_dot = wheel_omega_dot;
    out.eval.force = accum.force;
    out.eval.moment = moment;
    out.eval.moment_parts = accum.parts;
    out.eval.aero = aero;
    out.eval.cg = cg;
    out.eval.body_point = body_point;
    out.eval.ref_pos = body_point;
    out.eval.omega_road = omega_road;
    out.eval.velocity = velocity;
    out.eval.sum_normal = sum_normal;
    out.eval.throttle_eff = torques.throttle_eff;
    out.eval.brake_eff = torques.brake_eff;
    out.eval.torques = Some(torques);
    out.eval.solver_ok = solver_ok;
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub(crate) fn evaluate_markov_suspension_into(
    reference: &StaticReference,
    heave: Scalar,
    pitch: Scalar,
    roll: Scalar,
    rack_shift: Scalar,
    corner_seed: &mut [Option<CornerSeed>; 4],
    out: &mut MarkovSuspensionCache,
) {
    let q = quat_from_euler(0.0, pitch, roll);
    let body_point = Vec3::new(0.0, heave, 0.0);
    let cg = cg_from_body_point(body_point, q, reference.cg_body);
    let mut temp_eval = Evaluation::default();
    let mut corner_ratio = [None; 4];
    let stage = evaluate_suspension_stage_into(
        reference,
        body_point,
        cg,
        q,
        Vec3::zero(),
        Vec3::zero(),
        rack_shift,
        0.0,
        [0.0; 4],
        [0.0; 4],
        false,
        corner_seed,
        &mut corner_ratio,
        &mut temp_eval,
    );
    out.body_point = body_point;
    out.cg = cg;
    out.q = q;
    out.rack_shift = rack_shift;
    out.corners = temp_eval.corners;
    out.contact_local = core::array::from_fn(|i| temp_eval.corners[i].contact);
    out.wheel_quats = stage.wheel_quats;
    out.f_inboard = stage.f_inboard;
    out.k_x = stage.k_xs;
    out.k_z = stage.k_zs;
    out.k_phi = stage.k_phis;
    out.sin_gamma = stage.sin_gammas;
    out.front_steer_rad = match (stage.wheel_quats[0], stage.wheel_quats[1]) {
        (Some(q0), Some(q1)) if stage.solver_ok => {
            0.5 * (suspension::wheel_steer(q0) + suspension::wheel_steer(q1))
        }
        _ => 0.0,
    };
    out.solver_ok = stage.solver_ok;
}

#[allow(clippy::too_many_arguments)]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub(crate) fn evaluate_markov_from_suspension_into(
    reference: &StaticReference,
    aero_eval: &aero::AeroConfig,
    susp: &MarkovSuspensionCache,
    velocity: Vec3,
    omega_body: Vec3,
    wheel_omega: [Scalar; 4],
    u: ActuatorCommand,
    out: &mut MarkovDerivatives,
) {
    let omega_road = rotate(susp.q, omega_body);
    debug_assert!(
        !velocity.y.is_finite() || velocity.y.abs() <= 1e-9,
        "evaluate_markov_from_suspension_into requires zero heave velocity (got velocity.y={})",
        velocity.y
    );
    debug_assert!(
        !omega_road.x.is_finite() || omega_road.x.abs() <= 1e-9,
        "evaluate_markov_from_suspension_into requires zero roll rate (got omega_road.x={})",
        omega_road.x
    );
    debug_assert!(
        !omega_road.z.is_finite() || omega_road.z.abs() <= 1e-9,
        "evaluate_markov_from_suspension_into requires zero pitch rate (got omega_road.z={})",
        omega_road.z
    );
    out.eval.corners = susp.corners;
    for i in 0..4 {
        let arm = susp.contact_local[i].sub(susp.cg);
        let contact_vel = Vec3::new(
            velocity.x + (omega_road.y * arm.z - omega_road.z * arm.y),
            velocity.y + (omega_road.z * arm.x - omega_road.x * arm.z),
            velocity.z + (omega_road.x * arm.y - omega_road.y * arm.x),
        );
        let yc_dot = -contact_vel.y;
        out.eval.corners[i].contact_velocity = contact_vel;
        out.eval.corners[i].slip_velocity = [
            contact_vel.x + susp.k_x[i] * yc_dot,
            contact_vel.z + susp.k_z[i] * yc_dot,
        ];
    }
    finalize_markov_derivatives(
        reference,
        aero_eval,
        susp.body_point,
        susp.cg,
        susp.q,
        velocity,
        omega_body,
        wheel_omega,
        u,
        susp.f_inboard,
        susp.k_x,
        susp.k_z,
        susp.k_phi,
        susp.sin_gamma,
        susp.wheel_quats,
        susp.solver_ok,
        out,
    );
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn evaluate_markov_derivatives_into(
    reference: &StaticReference,
    aero_eval: &aero::AeroConfig,
    state: &MarkovState,
    u: ActuatorCommand,
    corner_seed: &mut [Option<CornerSeed>; 4],
    out: &mut MarkovDerivatives,
) {
    let q = quat_from_euler(0.0, state.pitch, state.roll);
    let body_point = Vec3::new(0.0, state.heave, 0.0);
    let cg = cg_from_body_point(body_point, q, reference.cg_body);
    let omega_road = rotate(q, state.omega_body);
    let mut corner_ratio = [None; 4];
    let stage = evaluate_suspension_stage_into(
        reference,
        body_point,
        cg,
        q,
        state.velocity,
        omega_road,
        u.rack_shift_m,
        0.0,
        [0.0; 4],
        [0.0; 4],
        false,
        corner_seed,
        &mut corner_ratio,
        &mut out.eval,
    );
    finalize_markov_derivatives(
        reference,
        aero_eval,
        body_point,
        cg,
        q,
        state.velocity,
        state.omega_body,
        state.wheel_omega,
        u,
        stage.f_inboard,
        stage.k_xs,
        stage.k_zs,
        stage.k_phis,
        stage.sin_gammas,
        stage.wheel_quats,
        stage.solver_ok,
        out,
    );
}

#[allow(clippy::needless_range_loop)]
fn evaluate_sim_into(
    sim: &mut Sim,
    dt: Scalar,
    full_telemetry: bool,
    out: &mut Evaluation,
) {
    let Sim {
        ref reference,
        state: body,
        ref tire_state,
        ref driver_input,
        time,
        ref program,
        step_override,
        force_tire_branch,
        contact: previous_contact,
        ref mut corner_seed,
        ref mut corner_ratio,
        ref aero_eval,
        rack_shift,
        rack_vel,
        u0,
        ..
    } = *sim;
    let input = &reference.input;
    let setup = &input.setup;
    let boundary = &input.boundary;
    let mass = reference.mass;
    let q = body.quaternion;
    let cg_body = reference.cg_body;
    let cg = body.position;
    let body_point = body_point_from_cg(cg, q, cg_body);
    let origin_xz = Vec3::new(body_point.x, 0.0, body_point.z);
    let body_point_local = Vec3::new(0.0, body_point.y, 0.0);
    let cg_local = cg_from_body_point(body_point_local, q, cg_body);
    let omega_road = rotate(q, body.omega_body);
    let gravity = reference.frame.gravity_local;
    let mut accum = ForceAccumulator {
        cg: cg_local,
        force: Vec3::new(mass * gravity.x, mass * gravity.y, mass * gravity.z),
        parts: MomentParts::default(),
    };
    let prog_sample = program
        .as_ref()
        .map(|runtime| runtime.evaluate(time, reference.dims.l));
    let mut road_y_arr = [0.0; 4];
    let mut road_vel_arr = [0.0; 4];
    let mut grip_scale = [1.0; 4];
    if let Some(ps) = prog_sample {
        for i in 0..4 {
            road_y_arr[i] += ps.road_y[i];
            road_vel_arr[i] += ps.road_vel_y[i];
        }
        grip_scale = ps.grip_scale;
    }
    if let Some(ov) = step_override {
        for i in 0..4 {
            road_y_arr[i] += ov.road_y[i];
            road_vel_arr[i] += ov.road_vel_y[i];
        }
        if let Some(g) = ov.grip_scale {
            for i in 0..4 {
                grip_scale[i] *= g[i];
            }
        }
    }
    out.grip_scale = grip_scale;
    let susp = evaluate_suspension_stage_into(
        reference,
        body_point_local,
        cg_local,
        q,
        body.velocity,
        omega_road,
        rack_shift,
        rack_vel,
        road_y_arr,
        road_vel_arr,
        full_telemetry,
        corner_seed,
        corner_ratio,
        out,
    );
    let SuspensionStageOutput {
        wheel_quats,
        f_inboard,
        k_xs,
        k_zs,
        k_phis,
        sin_gammas,
        solver_ok,
        degraded,
        any_diverged,
        any_ratio_degraded,
    } = susp;
    let mut sum_normal = (out.corners[0].force + out.corners[1].force)
        + (out.corners[2].force + out.corners[3].force);
    let p_mx: [Scalar; 4] = core::array::from_fn(|i| {
        -(out.corners[i].contact.z - cg_local.z) * out.corners[i].force
    });
    let p_mz: [Scalar; 4] = core::array::from_fn(|i| {
        (out.corners[i].contact.x - cg_local.x) * out.corners[i].force
    });
    let prelim_normal_parts = Vec3::new(
        (p_mx[0] + p_mx[1]) + (p_mx[2] + p_mx[3]),
        0.0,
        (p_mz[0] + p_mz[1]) + (p_mz[2] + p_mz[3]),
    );
    let mut normal_moment_y = prelim_normal_parts.y;
    let cl_scale = step_override
        .and_then(|ov| ov.cl_scale)
        .unwrap_or_else(|| prog_sample.map_or(1.0, |ps| ps.cl_scale));
    let cop_delta_pct = step_override
        .and_then(|ov| ov.cop_delta_pct)
        .unwrap_or_else(|| prog_sample.map_or(0.0, |ps| ps.cop_delta_pct));
    let aero_dist = (cl_scale != 1.0 || cop_delta_pct != 0.0).then_some(AeroDisturbance {
        cl_scale,
        cop_delta_pct,
        wheelbase: reference.dims.l,
    });
    let mut aero = aero::evaluate_with_disturbance(
        Some(aero_eval),
        body_point_local,
        q,
        cg_local,
        body.velocity,
        aero_dist.as_ref(),
    );
    if aero.downforce_n > 0.0 {
        accum.apply(aero.cop_road, aero.downforce_road, 3);
    }
    if aero.drag_n > 0.0 {
        accum.apply(cg_local, aero.drag_road, 3);
    }
    let impulse = step_override.and_then(|ov| ov.impulse);
    let impulse_lever = impulse.map(|impulse| {
        let offset = if impulse.at_cg {
            cg_body
        } else {
            impulse.point_body
        };
        rotate(q, offset.sub(cg_body))
    });
    let impulse_force = impulse.map_or(Vec3::zero(), |value| value.force_road);
    let external_tangent = Vec3::new(
        mass * gravity.x + impulse_force.x + aero.drag_road.x,
        0.0,
        mass * gravity.z + impulse_force.z + aero.drag_road.z,
    );
    let demand = scalar::js_hypot2(external_tangent.x, external_tangent.z);
    let friction_coefficient = if boundary.surface_grip.is_finite() {
        boundary.surface_grip
    } else {
        DEFAULT_SURFACE_GRIP
    };
    let capacity = friction_coefficient * sum_normal;
    let at_rest = body.velocity.x.abs() < SIM_REST_SPEED
        && body.velocity.z.abs() < SIM_REST_SPEED
        && omega_road.y.abs() < SIM_REST_SPEED;
    let ov_maneuver = step_override.is_some_and(|ov| ov.maneuver_active);
    let (driver_throttle, driver_brake) = if let Some(cmd) =
        step_override.and_then(|ov| ov.actuator)
    {
        (
            scalar::clamp(canonical_zero(cmd.throttle), 0.0, 1.0),
            scalar::clamp(canonical_zero(cmd.brake), 0.0, 1.0),
        )
    } else {
        let delta_throttle = canonical_zero(
            step_override
                .and_then(|ov| ov.throttle)
                .or_else(|| prog_sample.and_then(|ps| ps.throttle))
                .unwrap_or(0.0),
        );
        let delta_brake = canonical_zero(
            step_override
                .and_then(|ov| ov.brake)
                .or_else(|| prog_sample.and_then(|ps| ps.brake))
                .unwrap_or(0.0),
        );
        let base_throttle = canonical_zero(u0.throttle);
        let base_brake = canonical_zero(u0.brake);
        let exc_throttle = canonical_zero(delta_throttle + canonical_zero(driver_input.throttle));
        let exc_brake = canonical_zero(delta_brake + canonical_zero(driver_input.brake));
        let (open_throttle, open_brake, _) =
            driveline::compose_exogenous_pedals(base_throttle, base_brake, exc_throttle, exc_brake);
        (open_throttle, open_brake)
    };
    let wheel_radius = if reference.dims.r > 0.05 {
        reference.dims.r
    } else {
        0.355
    };
    let width_f = if reference.dims.w_f > 0.1 {
        reference.dims.w_f
    } else {
        0.280
    };
    let width_r = if reference.dims.w_r > 0.1 {
        reference.dims.w_r
    } else {
        0.375
    };
    let wheel_max_speed = body
        .wheel_omega
        .iter()
        .fold(0.0, |max, value| scalar::js_max(max, value.abs()))
        * wheel_radius;
    let classification = boundary.normalized().classification();
    let prog_perturbed = program.as_ref().is_some_and(|rt| rt.has_perturbation);
    let use_tire = force_tire_branch
        || prog_perturbed
        || classification != MotionClassification::Static
        || ov_maneuver
        || driver_throttle > 1e-6
        || driver_brake > 1e-6
        || wheel_max_speed > 0.05;
    let compound = setup.tire_compound;
    let mut hold_capacity = capacity;
    if use_tire {
        let peaks: [Scalar; 4] = core::array::from_fn(|index| {
            let corner_mu = if grip_scale[index] == 1.0 {
                friction_coefficient
            } else {
                friction_coefficient * grip_scale[index]
            };
            tire::peak_force_with_camber(
                out.corners[index].force,
                corner_mu,
                compound,
                if index < 2 { width_f } else { width_r },
                sin_gammas[index],
            )
        });
        hold_capacity = (peaks[0] + peaks[1]) + (peaks[2] + peaks[3]);
    }
    let mut fwd_x = 1.0 - 2.0 * (q.y * q.y + q.z * q.z);
    let mut fwd_z = 2.0 * (q.x * q.z - q.w * q.y);
    let fwd_len = scalar::js_hypot2(fwd_x, fwd_z);
    if fwd_len > 1e-9 {
        fwd_x /= fwd_len;
        fwd_z /= fwd_len;
    } else {
        fwd_x = 1.0;
        fwd_z = 0.0;
    }
    let right_x = -fwd_z;
    let right_z = fwd_x;
    let body_forward_speed = body.velocity.x * fwd_x + body.velocity.z * fwd_z;
    let mut max_slip = 0.0;
    for corner in &out.corners {
        max_slip = scalar::js_max(
            max_slip,
            scalar::js_hypot2(corner.slip_velocity[0], corner.slip_velocity[1]),
        );
    }
    let planar_speed = scalar::js_hypot2(body.velocity.x, body.velocity.z);
    let lifted = out.corners.iter().any(|corner| corner.force <= 1e-6);
    let mut mode = previous_contact.mode;
    let mut reason = previous_contact.reason;
    let mut mode_changed = false;
    if mode == ContactMode::Hold {
        if planar_speed > SIM_ARREST_SPEED {
            mode = ContactMode::Slip;
            reason = Some(ContactReason::Speed);
        } else if omega_road.y.abs() > SIM_ARREST_RATE {
            mode = ContactMode::Slip;
            reason = Some(ContactReason::Yaw);
        } else if max_slip > SIM_ARREST_SPEED {
            mode = ContactMode::Slip;
            reason = Some(ContactReason::Slip);
        } else if use_tire
            && (driver_throttle > 1e-6 || ov_maneuver || wheel_max_speed > SIM_ARREST_SPEED)
        {
            mode = ContactMode::Slip;
            reason = Some(if driver_throttle > 1e-6 || ov_maneuver {
                ContactReason::Drive
            } else {
                ContactReason::Wheel
            });
        } else if sum_normal <= 1e-6 || lifted {
            mode = ContactMode::Slip;
            reason = Some(ContactReason::Lift);
        } else if demand > hold_capacity {
            mode = ContactMode::Slip;
            reason = Some(ContactReason::Demand);
        }
        mode_changed = mode == ContactMode::Slip;
    }
    out.friction_forces = [Vec3::zero(); 4];
    let mut usage = 0.0;
    out.arrest = ArrestState {
        joint_scale: 1.0,
        k_planar: 1.0,
        k_yaw: 1.0,
        k: 1.0,
        ..ArrestState::default()
    };
    let mut throttle_eff = 0.0;
    let mut brake_eff = 0.0;
    let mut torques = None;
    if use_tire && mode == ContactMode::Slip {
        let (result, coupled_sum_normal) = evaluate_tire_coupled_stage_into(
            reference,
            q,
            body.wheel_omega,
            tire_state,
            grip_scale,
            friction_coefficient,
            driver_throttle,
            driver_brake,
            dt,
            f_inboard,
            k_xs,
            k_zs,
            k_phis,
            sin_gammas,
            wheel_quats,
            out,
            &mut accum,
            &mut usage,
        );
        throttle_eff = result.throttle_eff;
        brake_eff = result.brake_eff;
        torques = Some(result);
        sum_normal = coupled_sum_normal;
        normal_moment_y = accum.parts.normal.y;
    } else {
        let headings: [tire::WheelHeading; 4] =
            core::array::from_fn(|index| tire::wheel_heading(q, wheel_quats[index]));
        if mode == ContactMode::Hold {
            let mut n = core::array::from_fn(|i| scalar::js_max(0.0, f_inboard[i]));
            if external_tangent.x.abs() > 1e-15 || external_tangent.z.abs() > 1e-15 {
                for _ in 0..16 {
                    let s_n = (n[0] + n[1]) + (n[2] + n[3]);
                    if s_n <= 1e-9 {
                        n = [0.0; 4];
                        break;
                    }
                    let mut max_diff = 0.0;
                    for i in 0..4 {
                        let share = n[i] / s_n;
                        let fx = -external_tangent.x * share;
                        let fz = -external_tangent.z * share;
                        let f_long = fx * headings[i].fwd_x + fz * headings[i].fwd_z;
                        let next_n = scalar::js_max(
                            0.0,
                            f_inboard[i]
                                - fx * k_xs[i]
                                - fz * k_zs[i]
                                - f_long * wheel_radius * k_phis[i],
                        );
                        max_diff = scalar::js_max(max_diff, (next_n - n[i]).abs());
                        n[i] = next_n;
                    }
                    if max_diff < 1e-12 {
                        break;
                    }
                }
            }
            sum_normal = (n[0] + n[1]) + (n[2] + n[3]);
            for index in 0..4 {
                out.corners[index].force = n[index];
                if sum_normal > 1e-6 {
                    let share = n[index] / sum_normal;
                    record_friction_entry(
                        index,
                        Vec3::new(
                            -external_tangent.x * share,
                            0.0,
                            -external_tangent.z * share,
                        ),
                        None,
                        &mut out.corners,
                        &mut out.friction_forces,
                        &mut usage,
                        friction_coefficient,
                    );
                }
            }
            commit_corners_to_accum(
                &out.corners,
                &out.friction_forces,
                &mut accum,
                sum_normal > 1e-6,
            );
            normal_moment_y = accum.parts.normal.y;
        } else if sum_normal > 1e-6 && friction_coefficient > 1e-15 {
            apply_sliding_parking_friction(
                reference,
                &body,
                &mut out.corners,
                &mut accum,
                &mut out.friction_forces,
                &mut usage,
                external_tangent,
                impulse,
                impulse_lever,
                prelim_normal_parts,
                normal_moment_y,
                demand,
                planar_speed,
                max_slip,
                lifted,
                dt,
                omega_road,
                f_inboard,
                k_xs,
                k_zs,
                k_phis,
                wheel_radius,
                headings,
                &mut out.arrest,
            );
            sum_normal = (out.corners[0].force + out.corners[1].force)
                + (out.corners[2].force + out.corners[3].force);
            normal_moment_y = accum.parts.normal.y;
        } else {
            for index in 0..4 {
                out.corners[index].force = scalar::js_max(0.0, f_inboard[index]);
            }
            commit_corners_to_accum(&out.corners, &out.friction_forces, &mut accum, false);
            sum_normal = (out.corners[0].force + out.corners[1].force)
                + (out.corners[2].force + out.corners[3].force);
            normal_moment_y = accum.parts.normal.y;
        }
        if full_telemetry {
            fill_parking_telemetry(
                out,
                &body,
                friction_coefficient,
                compound,
                width_f,
                width_r,
                fwd_x,
                fwd_z,
                right_x,
                right_z,
                wheel_radius,
                sin_gammas,
            );
        } else {
            for index in 0..4 {
                out.corners[index].tire.alpha_deg = 0.0;
            }
        }
    }
    if let (Some(impulse), Some(lever)) = (impulse, impulse_lever) {
        accum.apply(cg_local.add(lever), impulse.force_road, 2);
    }
    if origin_xz.x != 0.0 || origin_xz.z != 0.0 {
        for corner in &mut out.corners {
            corner.contact = corner.contact.add(origin_xz);
            corner.wheel_pos = corner.wheel_pos.add(origin_xz);
            if let Some(ref mut sol) = corner.solved {
                sol.contact_road = sol.contact_road.add(origin_xz);
                sol.wheel_pos_road = sol.wheel_pos_road.add(origin_xz);
            }
        }
        aero.cop_road = aero.cop_road.add(origin_xz);
    }
    let moment = Vec3::new(
        accum.parts.normal.x + accum.parts.friction.x + accum.parts.impulse.x + accum.parts.aero.x,
        accum.parts.normal.y + accum.parts.friction.y + accum.parts.impulse.y + accum.parts.aero.y,
        accum.parts.normal.z + accum.parts.friction.z + accum.parts.impulse.z + accum.parts.aero.z,
    );
    let step_index = (time / dt + 0.5) as usize;
    let branch = if use_tire && mode == ContactMode::Slip {
        ContactBranch::Tire
    } else {
        ContactBranch::Parking
    };
    let contact_next = ContactState {
        mode,
        branch,
        dwell: if mode_changed {
            0
        } else {
            previous_contact.dwell
        },
        since: if mode_changed {
            time
        } else {
            previous_contact.since
        },
        changes: if mode_changed {
            previous_contact.changes + 1
        } else {
            previous_contact.changes
        },
        last_change_step: if mode_changed {
            step_index
        } else {
            previous_contact.last_change_step
        },
        reason: if mode == ContactMode::Slip {
            reason
        } else {
            None
        },
        slip_speed: max_slip,
        usage,
    };
    let accel_x = if mode == ContactMode::Hold {
        0.0
    } else {
        accum.force.x / mass
    };
    let accel_z = if mode == ContactMode::Hold {
        0.0
    } else {
        accum.force.z / mass
    };
    out.force = accum.force;
    out.moment = moment;
    out.moment_parts = accum.parts;
    out.aero = aero;
    out.cg = cg;
    out.body_point = body_point;
    out.ref_pos = body_point;
    out.euler = if full_telemetry {
        euler_from_quat(q)
    } else if mode == ContactMode::Hold {
        Vec3::new(yaw_from_quat(q), 0.0, 0.0)
    } else {
        Vec3::zero()
    };
    out.omega_road = omega_road;
    out.velocity = body.velocity;
    out.body_forward = [fwd_x, fwd_z];
    out.body_right = [right_x, right_z];
    out.body_forward_speed = body_forward_speed;
    out.accel_long_g = (accel_x * fwd_x + accel_z * fwd_z) / GRAVITY;
    out.accel_lat_g = (accel_x * right_x + accel_z * right_z) / GRAVITY;
    out.sum_normal = sum_normal;
    out.normal_moment_y = normal_moment_y;
    out.external_tangent = external_tangent;
    out.demand = demand;
    out.capacity = hold_capacity;
    out.holding = mode == ContactMode::Hold;
    out.sliding = mode == ContactMode::Slip;
    out.tire_branch = branch == ContactBranch::Tire;
    out.throttle_eff = throttle_eff;
    out.brake_eff = brake_eff;
    out.torques = torques;
    out.contact_next = contact_next;
    out.impulse = impulse;
    out.at_rest = at_rest;
    out.degraded = degraded;
    out.solver_ok = solver_ok;
    out.solver_status = if any_diverged {
        SolverHealthStatus::Diverged
    } else if any_ratio_degraded {
        SolverHealthStatus::RatioOutOfRange
    } else {
        SolverHealthStatus::Ok
    };
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn road_inverse_inertia(q: Quat, reference: &StaticReference) -> [[Scalar; 3]; 3] {
    let columns = [
        rotate(q, Vec3::new(1.0, 0.0, 0.0)),
        rotate(q, Vec3::new(0.0, 1.0, 0.0)),
        rotate(q, Vec3::new(0.0, 0.0, 1.0)),
    ];
    let diagonal = [
        reference.inertia.ixx,
        reference.inertia.iyy,
        reference.inertia.izz,
    ];
    let mut inverse = [[0.0; 3]; 3];
    for row in 0..3 {
        for col in 0..3 {
            for axis in 0..3 {
                let c = [columns[axis].x, columns[axis].y, columns[axis].z];
                inverse[row][col] += c[row] * c[col] / diagonal[axis];
            }
        }
    }
    inverse
}

fn set_road_yaw_rate(state: &mut BodyState, q: Quat, target: Scalar) {
    let omega = rotate(q, state.omega_body);
    let correction = rotate_inverse(q, Vec3::new(0.0, target - omega.y, 0.0));
    state.omega_body = state.omega_body.add(correction);
}

#[derive(Clone, Copy, Debug)]
struct JointArrest {
    impulses: [Scalar; 8],
    reverse_planar: bool,
    reverse_yaw: bool,
    scale: Scalar,
}

#[inline(never)]
#[allow(
    clippy::too_many_arguments,
    clippy::needless_range_loop,
    clippy::neg_cmp_op_on_partial_ord
)]
fn joint_arrest_impulses(
    reference: &StaticReference,
    state: &BodyState,
    corners: &[CornerEvaluation; 4],
    cg: Vec3,
    external_tangent: Vec3,
    external_moment: Vec3,
    dt: Scalar,
    omega_road: Vec3,
) -> Option<JointArrest> {
    let mass = reference.mass;
    let q = state.quaternion;
    let inverse = road_inverse_inertia(q, reference);
    let inverse_yy = inverse[1][1];
    if !(inverse_yy > 0.0) || !inverse_yy.is_finite() {
        return None;
    }
    let inertia_moment = Vec3::new(
        reference.inertia.ixx * state.omega_body.x,
        reference.inertia.iyy * state.omega_body.y,
        reference.inertia.izz * state.omega_body.z,
    );
    let gyro_body = state.omega_body.cross(inertia_moment);
    let gyro_road = rotate(
        q,
        Vec3::new(
            gyro_body.x / reference.inertia.ixx,
            gyro_body.y / reference.inertia.iyy,
            gyro_body.z / reference.inertia.izz,
        ),
    );
    let external_yaw_accel = inverse[1][0] * external_moment.x
        + inverse[1][1] * external_moment.y
        + inverse[1][2] * external_moment.z
        - gyro_road.y;
    let target = [
        -(state.velocity.x + external_tangent.x * dt / mass),
        -(state.velocity.z + external_tangent.z * dt / mass),
        -(omega_road.y + external_yaw_accel * dt),
    ];
    let mut a = [[0.0; 8]; 3];
    let mut limits = [0.0; 4];
    let mu = if reference.input.boundary.surface_grip.is_finite() {
        reference.input.boundary.surface_grip
    } else {
        DEFAULT_SURFACE_GRIP
    };
    for (index, corner) in corners.iter().enumerate() {
        let arm = corner.contact.sub(cg);
        a[0][2 * index] = 1.0 / mass;
        a[1][2 * index + 1] = 1.0 / mass;
        a[2][2 * index] = inverse_yy * arm.z - inverse[1][2] * arm.y;
        a[2][2 * index + 1] = inverse[1][0] * arm.y - inverse_yy * arm.x;
        limits[index] = scalar::js_max(0.0, mu * corner.force * dt);
    }
    let mut aat = [[0.0; 3]; 3];
    for row in 0..3 {
        for col in 0..3 {
            for k in 0..8 {
                aat[row][col] += a[row][k] * a[col][k];
            }
        }
    }
    let apply = |vector: &[Scalar; 8]| {
        let mut result = [0.0; 3];
        for row in 0..3 {
            for k in 0..8 {
                result[row] += a[row][k] * vector[k];
            }
        }
        result
    };
    let lambda = Mat3::new(aat).solve_gaussian(target)?;
    let mut impulses = [0.0; 8];
    for k in 0..8 {
        impulses[k] = a[0][k] * lambda[0] + a[1][k] * lambda[1] + a[2][k] * lambda[2];
    }
    let within = |values: &[Scalar; 8]| {
        (0..4).all(|index| {
            scalar::js_hypot2(values[2 * index], values[2 * index + 1]) <= limits[index] + 1e-9
        })
    };
    let mut scale = 1.0;
    if !within(&impulses) {
        let mut direction = [0.0; 8];
        for k in 0..8 {
            direction[k] = a[0][k] * target[0] + a[1][k] * target[1] + a[2][k] * target[2];
        }
        for index in 0..4 {
            let length = scalar::js_hypot2(direction[2 * index], direction[2 * index + 1]);
            let gain = if length > 1e-15 {
                limits[index] / length
            } else {
                0.0
            };
            impulses[2 * index] = direction[2 * index] * gain;
            impulses[2 * index + 1] = direction[2 * index + 1] * gain;
        }
        let applied = apply(&impulses);
        let dissipation = target[0] * applied[0] + target[1] * applied[1] + target[2] * applied[2];
        let magnitude = applied[0] * applied[0] + applied[1] * applied[1] + applied[2] * applied[2];
        if dissipation <= 0.0 || magnitude <= 1e-30 {
            return None;
        }
        scale = scalar::js_min(1.0, dissipation / magnitude);
        for value in &mut impulses {
            *value *= scale;
        }
    }
    let applied = apply(&impulses);
    let error = [
        target[0] - applied[0],
        target[1] - applied[1],
        target[2] - applied[2],
    ];
    let reverse_planar = error[0] * target[0] < -1e-18 || error[1] * target[1] < -1e-18;
    let reverse_yaw = error[2] * target[2] < -1e-18;
    if !within(&impulses) {
        return None;
    }
    Some(JointArrest {
        impulses,
        reverse_planar,
        reverse_yaw,
        scale,
    })
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
#[allow(clippy::needless_range_loop)]
fn apply_sliding_parking_friction(
    reference: &StaticReference,
    body: &BodyState,
    corners: &mut [CornerEvaluation; 4],
    accum: &mut ForceAccumulator,
    friction_forces: &mut [Vec3; 4],
    usage: &mut Scalar,
    external_tangent: Vec3,
    impulse: Option<ExternalImpulse>,
    impulse_lever: Option<Vec3>,
    prelim_normal_parts: Vec3,
    normal_moment_y: Scalar,
    demand: Scalar,
    planar_speed: Scalar,
    max_slip: Scalar,
    lifted: bool,
    dt: Scalar,
    omega_road: Vec3,
    f_inboard: [Scalar; 4],
    k_xs: [Scalar; 4],
    k_zs: [Scalar; 4],
    k_phis: [Scalar; 4],
    wheel_radius: Scalar,
    headings: [tire::WheelHeading; 4],
    arrest: &mut ArrestState,
) {
    let impulse_force = impulse.map_or(Vec3::zero(), |value| value.force_road);
    let impulse_moment = if let (Some(lever), Some(_)) = (impulse_lever, impulse) {
        lever.cross(impulse_force)
    } else {
        Vec3::zero()
    };
    let external_moment = Vec3::new(
        prelim_normal_parts.x + impulse_moment.x + accum.parts.aero.x,
        prelim_normal_parts.y + impulse_moment.y + accum.parts.aero.y,
        prelim_normal_parts.z + impulse_moment.z + accum.parts.aero.z,
    );
    let low_kinematics = planar_speed < 0.08 && omega_road.y.abs() < 0.12 && max_slip < 0.2;
    arrest.low_speed = low_kinematics;
    let joint = if !lifted && low_kinematics {
        joint_arrest_impulses(
            reference,
            body,
            corners,
            accum.cg,
            external_tangent,
            external_moment,
            dt,
            omega_road,
        )
    } else {
        None
    };
    if let Some(joint) = joint {
        for index in 0..4 {
            let f_j = Vec3::new(
                joint.impulses[2 * index] / dt,
                0.0,
                joint.impulses[2 * index + 1] / dt,
            );
            let f_long = f_j.x * headings[index].fwd_x + f_j.z * headings[index].fwd_z;
            let coupled_n = scalar::js_max(
                0.0,
                f_inboard[index]
                    - f_j.x * k_xs[index]
                    - f_j.z * k_zs[index]
                    - f_long * wheel_radius * k_phis[index],
            );
            corners[index].force = coupled_n;
            record_friction_entry(
                index,
                f_j,
                None,
                corners,
                friction_forces,
                usage,
                reference.input.boundary.surface_grip,
            );
        }
        commit_corners_to_accum(corners, friction_forces, accum, true);
        arrest.joint = true;
        arrest.planar = joint.reverse_planar;
        arrest.yaw = joint.reverse_yaw;
        arrest.joint_scale = joint.scale;
        return;
    }
    let mut global = Vec3::zero();
    if planar_speed > 1e-9 {
        global = Vec3::new(
            -body.velocity.x / planar_speed,
            0.0,
            -body.velocity.z / planar_speed,
        );
    } else if demand > 1e-9 {
        global = Vec3::new(
            -external_tangent.x / demand,
            0.0,
            -external_tangent.z / demand,
        );
    }
    let mut raw = [Vec3::zero(); 4];
    let mut coupled_normals = [0.0; 4];
    let mut clamped_any = false;
    let inverse = road_inverse_inertia(body.quaternion, reference);
    let inertia_y = if inverse[1][1] > 1e-12 && inverse[1][1].is_finite() {
        1.0 / inverse[1][1]
    } else {
        reference.inertia.iyy
    };
    let yaw_rate = omega_road.y;
    let clamp_stop = planar_speed > 1e-9 || yaw_rate.abs() > SIM_ARREST_RATE;
    let mu = if reference.input.boundary.surface_grip.is_finite() {
        reference.input.boundary.surface_grip
    } else {
        DEFAULT_SURFACE_GRIP
    };
    for (index, corner) in corners.iter().enumerate() {
        let yc_dot = -corner.corner_rel_vel_y;
        let spin_scrub = wheel_radius * k_phis[index] * yc_dot;
        let slip = [
            corner.slip_velocity[0] + spin_scrub * headings[index].fwd_x,
            corner.slip_velocity[1] + spin_scrub * headings[index].fwd_z,
        ];
        let speed = scalar::js_hypot2(slip[0], slip[1]);
        let direction = if speed > SIM_ARREST_SPEED {
            Vec3::new(-slip[0] / speed, 0.0, -slip[1] / speed)
        } else {
            global
        };
        let dir_long = direction.x * headings[index].fwd_x + direction.z * headings[index].fwd_z;
        let denom = 1.0
            + mu * (direction.x * k_xs[index]
                + direction.z * k_zs[index]
                + dir_long * wheel_radius * k_phis[index]);
        let coupled_n = if denom > 0.05 {
            scalar::js_max(0.0, f_inboard[index] / denom)
        } else {
            scalar::js_max(0.0, f_inboard[index])
        };
        coupled_normals[index] = coupled_n;
        let mut magnitude = mu * coupled_n;
        if clamp_stop && speed > 1e-12 {
            let arm = corner.contact.sub(accum.cg);
            let rx_t = arm.z * direction.x - arm.x * direction.z;
            let effective_mass = 1.0 / (1.0 / reference.mass + (rx_t * rx_t) / inertia_y);
            let limit = speed * effective_mass / dt;
            if limit < magnitude {
                magnitude = limit;
                clamped_any = true;
            }
        }
        raw[index] = Vec3::new(magnitude * direction.x, 0.0, magnitude * direction.z);
    }
    let jx = ((raw[0].x + raw[1].x) + (raw[2].x + raw[3].x)) * dt;
    let jz = ((raw[0].z + raw[1].z) + (raw[2].z + raw[3].z)) * dt;
    let jy_c: [Scalar; 4] = core::array::from_fn(|index| {
        let arm = corners[index].contact.sub(accum.cg);
        (arm.z * raw[index].x - arm.x * raw[index].z) * dt
    });
    let jy = (jy_c[0] + jy_c[1]) + (jy_c[2] + jy_c[3]);
    let px = reference.mass * body.velocity.x + external_tangent.x * dt;
    let pz = reference.mass * body.velocity.z + external_tangent.z * dt;
    let need = scalar::js_hypot2(px, pz);
    let have = scalar::js_hypot2(jx, jz);
    let impulse_yaw = impulse_lever.map_or(0.0, |lever| {
        lever.z * impulse_force.x - lever.x * impulse_force.z
    });
    let ext_yaw = normal_moment_y + impulse_yaw;
    let yaw_now = inertia_y * yaw_rate + ext_yaw * dt;
    let mut kp = 1.0;
    if jx * px + jz * pz < -1e-12 && have > 1e-12 && need < have {
        kp = need / have;
    }
    let mut ky = 1.0;
    if yaw_rate.abs() > SIM_ARREST_RATE
        && jy * yaw_now < -1e-12
        && jy.abs() > 1e-12
        && yaw_now.abs() < jy.abs()
    {
        ky = yaw_now.abs() / jy.abs();
    }
    let k = scalar::js_min(kp, ky);
    arrest.planar = kp < 1.0;
    arrest.yaw = ky < 1.0;
    arrest.k_planar = kp;
    arrest.k_yaw = ky;
    arrest.k = k;
    for index in 0..4 {
        let f_final = raw[index].scale(k);
        let f_long = f_final.x * headings[index].fwd_x + f_final.z * headings[index].fwd_z;
        let final_n = if k < 1.0 || clamped_any {
            scalar::js_max(
                0.0,
                f_inboard[index]
                    - f_final.x * k_xs[index]
                    - f_final.z * k_zs[index]
                    - f_long * wheel_radius * k_phis[index],
            )
        } else {
            coupled_normals[index]
        };
        corners[index].force = final_n;
        record_friction_entry(
            index,
            f_final,
            None,
            corners,
            friction_forces,
            usage,
            mu,
        );
    }
    commit_corners_to_accum(corners, friction_forces, accum, true);
}

impl Sim {
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn integrate_into(&mut self, dt: Scalar, out: &mut Evaluation) {
        self.prepass_maneuver(dt);
        evaluate_sim_into(self, dt, true, out);
        out.contact_next = self.apply_eval_step(out, dt);
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn integrate(&mut self, dt: Scalar) -> Evaluation {
        let mut evaluation = Evaluation::default();
        self.integrate_into(dt, &mut evaluation);
        evaluation
    }

    #[inline]
    pub fn prepass_maneuver(&mut self, dt: Scalar) {
        if self.maneuver_prepassed {
            return;
        }
        self.run_maneuver_prepass(dt);
        self.maneuver_prepassed = true;
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn run_maneuver_prepass(&mut self, dt: Scalar) {
        let prev_rack = if self.rack_shift.is_finite() {
            self.rack_shift
        } else {
            0.0
        };
        if let Some(cmd) = self.step_override.and_then(|ov| ov.actuator) {
            self.rack_shift = scalar::clamp(
                canonical_zero(cmd.rack_shift_m),
                -suspension::SUSP_RACK_SCAN_RANGE,
                suspension::SUSP_RACK_SCAN_RANGE,
            );
            self.last_steer_delta_deg = None;
        } else {
            let prog_sample = self
                .program
                .as_ref()
                .map(|runtime| runtime.evaluate(self.time, self.reference.dims.l));
            let ov_steer = self
                .step_override
                .and_then(|ov| ov.steer_deg)
                .filter(|v| v.is_finite());
            let ps_steer = prog_sample
                .and_then(|ps| ps.steer_deg)
                .filter(|v| v.is_finite());
            let delta_steer = canonical_zero(ov_steer.or(ps_steer).unwrap_or(self.manual_steer_deg));
            self.apply_steer_delta(delta_steer);
        }
        self.rack_vel = if dt.is_finite() && dt > 1e-9 && self.rack_shift.is_finite() {
            (self.rack_shift - prev_rack) / dt
        } else {
            0.0
        };
    }

    #[allow(clippy::needless_range_loop)]
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn apply_eval_step(&mut self, evaluation: &Evaluation, dt: Scalar) -> ContactState {
        let body = self.state;
        let q = body.quaternion;
        let mass = self.reference.mass;
        let inertia = self.reference.inertia;
        let mut accel = Vec3::new(
            evaluation.force.x / mass,
            evaluation.force.y / mass,
            evaluation.force.z / mass,
        );
        let moment_body = rotate_inverse(q, evaluation.moment);
        let inertia_moment = Vec3::new(
            inertia.ixx * body.omega_body.x,
            inertia.iyy * body.omega_body.y,
            inertia.izz * body.omega_body.z,
        );
        let gyro = body.omega_body.cross(inertia_moment);
        let alpha = Vec3::new(
            (moment_body.x - gyro.x) / inertia.ixx,
            (moment_body.y - gyro.y) / inertia.iyy,
            (moment_body.z - gyro.z) / inertia.izz,
        );
        if evaluation.holding {
            accel.x = 0.0;
            accel.z = 0.0;
        }
        let vx_before = body.velocity.x;
        let vz_before = body.velocity.z;
        if evaluation.tire_branch && !evaluation.holding {
            let omega_y = evaluation.omega_road.y;
            let a_ex_x = accel.x - omega_y * body.velocity.z;
            let a_ex_z = accel.z + omega_y * body.velocity.x;
            let vx_pre = body.velocity.x + a_ex_x * dt;
            let vz_pre = body.velocity.z + a_ex_z * dt;
            let (vx_next, vz_next) = if omega_y != 0.0 {
                let dpsi = omega_y * dt;
                if dpsi.abs() < 1.0 {
                    let t = scalar::tan(0.5 * dpsi);
                    let s = scalar::sin(dpsi);
                    let x1 = vx_pre + t * vz_pre;
                    let z1 = vz_pre - s * x1;
                    let x2 = x1 + t * z1;
                    (x2, z1)
                } else {
                    let (sin_dpsi, cos_dpsi) = scalar::sin_cos(dpsi);
                    (
                        vx_pre * cos_dpsi + vz_pre * sin_dpsi,
                        -vx_pre * sin_dpsi + vz_pre * cos_dpsi,
                    )
                }
            } else {
                (vx_pre, vz_pre)
            };
            self.state.velocity = Vec3::new(vx_next, body.velocity.y + accel.y * dt, vz_next);
        } else {
            self.state.velocity = self.state.velocity.add(accel.scale(dt));
        }
        self.state.omega_body = self.state.omega_body.add(alpha.scale(dt));
        let omega0 = self.state.wheel_omega;
        let mut applied_brake = [0.0; 4];
        if evaluation.tire_branch {
            if let Some(torques) = evaluation.torques {
                let radius = if self.reference.dims.r > 0.05 {
                    self.reference.dims.r
                } else {
                    0.355
                };
                for index in 0..4 {
                    let corner = &evaluation.corners[index];
                    let step = driveline::step_wheel(&WheelStepInput {
                        omega: self.state.wheel_omega[index],
                        drive_torque: torques.drive[index],
                        brake_torque_cap: torques.brake_cap[index],
                        tire_fx: corner.tire.fx,
                        normal_n: corner.force,
                        wheel_radius: radius,
                        wheel_inertia: driveline::WHEEL_INERTIA[index],
                        d_fx_domega: corner.tire.d_fx_domega,
                        v_long: corner.tire.v_long,
                        dt,
                    });
                    self.state.wheel_omega[index] = step.omega;
                    self.state.wheel_angle[index] += step.omega * dt;
                    self.tire_state.kappa[index] = corner.tire.next_kappa;
                    self.tire_state.sigma_y[index] = corner.tire.next_sigma_y;
                    applied_brake[index] = step.applied_brake;
                }
                if evaluation.brake_eff > 0.05 && evaluation.throttle_eff <= 1e-6 {
                    let peak = evaluation.corners.iter().fold(0.0, |sum, corner| {
                        if corner.tire.f_max.is_finite() {
                            sum + corner.tire.f_max
                        } else {
                            sum
                        }
                    });
                    let can_hold = peak > 1e-6 && evaluation.demand <= peak;
                    let pre_speed = scalar::js_hypot2(vx_before, vz_before);
                    let dot = vx_before * self.state.velocity.x + vz_before * self.state.velocity.z;
                    let crossed = pre_speed > 1e-6 && dot < 0.0;
                    if pre_speed < 0.8
                        && (crossed
                            || (can_hold
                                && (dot <= 0.0
                                    || scalar::js_hypot2(
                                        self.state.velocity.x,
                                        self.state.velocity.z,
                                    ) < 0.02)))
                    {
                        self.state.velocity.x = 0.0;
                        self.state.velocity.z = 0.0;
                        if can_hold && evaluation.omega_road.y.abs() < 0.25 {
                            set_road_yaw_rate(&mut self.state, q, 0.0);
                        }
                    }
                }
            }
        } else if evaluation.holding {
            self.state.wheel_omega = [0.0; 4];
            self.tire_state = TireState::default();
        }
        if evaluation.holding {
            self.state.velocity.x = 0.0;
            self.state.velocity.z = 0.0;
            set_road_yaw_rate(&mut self.state, q, evaluation.omega_road.y);
        } else {
            if evaluation.arrest.planar {
                self.state.velocity.x = 0.0;
                self.state.velocity.z = 0.0;
            }
            if evaluation.arrest.yaw {
                set_road_yaw_rate(&mut self.state, q, 0.0);
            }
        }
        if evaluation.sliding && evaluation.arrest.low_speed {
            if evaluation.velocity.x.abs() > 1e-12
                && evaluation.velocity.x * self.state.velocity.x < 0.0
            {
                self.state.velocity.x = 0.0;
            }
            if evaluation.velocity.z.abs() > 1e-12
                && evaluation.velocity.z * self.state.velocity.z < 0.0
            {
                self.state.velocity.z = 0.0;
            }
            let omega_after = rotate(q, self.state.omega_body);
            if evaluation.omega_road.y.abs() > 1e-12
                && evaluation.omega_road.y * omega_after.y < 0.0
            {
                set_road_yaw_rate(&mut self.state, q, 0.0);
            }
        }
        let linear = scalar::js_hypot3(
            self.state.velocity.x,
            self.state.velocity.y,
            self.state.velocity.z,
        );
        if linear > SIM_LINEAR_LIMIT {
            self.state.velocity = self.state.velocity.scale(SIM_LINEAR_LIMIT / linear);
        }
        let angular = scalar::js_hypot3(
            self.state.omega_body.x,
            self.state.omega_body.y,
            self.state.omega_body.z,
        );
        if angular > SIM_ANGULAR_LIMIT {
            self.state.omega_body = self.state.omega_body.scale(SIM_ANGULAR_LIMIT / angular);
        }
        self.state.position = self.state.position.add(self.state.velocity.scale(dt));
        let mut next_q = quat_exp_step(q, self.state.omega_body, dt);
        if evaluation.holding {
            let (next_pitch, next_roll) = pitch_roll_from_quat(next_q);
            next_q = quat_from_euler(evaluation.euler.x, next_pitch, next_roll);
        }
        self.state.quaternion = next_q;
        let prog_perturbed = self.program.as_ref().is_some_and(|rt| rt.has_perturbation);
        let full_speed_bounds = prog_perturbed
            || self.full_speed_rig
            || self.reference.input.boundary.normalized().classification()
                != MotionClassification::Static;
        let bound = if full_speed_bounds {
            SIM_PROVING_BOUND
        } else {
            SIM_BOUND_X
        };
        let bound_z = if full_speed_bounds {
            SIM_PROVING_BOUND
        } else {
            SIM_BOUND_Z
        };
        let mut hit = false;
        if self.state.position.x.abs() > bound {
            self.state.position.x = if self.state.position.x > 0.0 {
                bound
            } else {
                -bound
            };
            self.state.velocity.x = 0.0;
            self.state.velocity.z = 0.0;
            hit = true;
            self.flags.boundary = true;
        }
        if self.state.position.z.abs() > bound_z {
            self.state.position.z = if self.state.position.z > 0.0 {
                bound_z
            } else {
                -bound_z
            };
            self.state.velocity.x = 0.0;
            self.state.velocity.z = 0.0;
            hit = true;
            self.flags.boundary = true;
        }
        if hit {
            let q_post = self.state.quaternion;
            set_road_yaw_rate(&mut self.state, q_post, 0.0);
            self.state.wheel_omega = [0.0; 4];
        }
        let finite = [
            self.state.position.x,
            self.state.position.y,
            self.state.position.z,
            self.state.velocity.x,
            self.state.velocity.y,
            self.state.velocity.z,
            self.state.quaternion.w,
            self.state.quaternion.x,
            self.state.quaternion.y,
            self.state.quaternion.z,
            self.state.omega_body.x,
            self.state.omega_body.y,
            self.state.omega_body.z,
        ]
        .iter()
        .all(|value| value.is_finite())
            && self.state.wheel_omega.iter().all(|value| value.is_finite());
        if !finite {
            self.flags.finite = false;
            self.flags.recovered = true;
            self.flags.holding = true;
            self.flags.sliding = false;
            let q0 = quat_from_euler(0.0, self.reference.pitch, self.reference.roll);
            self.state = BodyState {
                position: cg_from_body_point(
                    Vec3::new(0.0, self.reference.heave, 0.0),
                    q0,
                    self.reference.cg_body,
                ),
                quaternion: q0,
                ..BodyState::default()
            };
            self.tire_state = TireState::default();
            self.corner_seed = [None; 4];
            self.corner_ratio = [None; 4];
            self.contact = ContactState::default();
            self.solver_degraded = false;
            self.solver_failed = false;
            self.solver_failure_steps = 0;
            self.solver_status = SolverHealthStatus::Diverged;
            self.program = None;
            self.step_override = None;
            self.rack_vel = 0.0;
            self.time += dt;
            self.maneuver_prepassed = false;
            self.step_count += 1;
            self.sync_previous_visual();
            return ContactState::default();
        }
        if evaluation.solver_status == SolverHealthStatus::Diverged {
            self.solver_degraded = true;
            self.solver_failure_steps += 1;
            self.solver_status = SolverHealthStatus::Diverged;
            if self.solver_failure_steps >= 10 {
                self.solver_failed = true;
            }
        } else if evaluation.degraded {
            self.solver_degraded = true;
            self.solver_failure_steps = 0;
            if !self.solver_failed {
                self.solver_status = SolverHealthStatus::RatioOutOfRange;
            }
        } else {
            self.solver_degraded = false;
            self.solver_failure_steps = 0;
            if !self.solver_failed {
                self.solver_status = SolverHealthStatus::Ok;
            }
        }
        let mut contact_next = evaluation.contact_next;
        if contact_next.mode == ContactMode::Slip {
            let speed = scalar::js_hypot2(self.state.velocity.x, self.state.velocity.z);
            let q_post = self.state.quaternion;
            let omega_post = rotate(q_post, self.state.omega_body);
            let mut slip = 0.0;
            let mut slip_3d_scrub = 0.0;
            for (index, corner) in evaluation.corners.iter().enumerate() {
                let arm = corner.contact.sub(self.state.position);
                let cv_y = self.state.velocity.y + (omega_post.z * arm.x - omega_post.x * arm.z);
                let yc_dot_post = corner.road_vel_y - cv_y;
                let scrub_x = -omega_post.z * arm.y
                    + evaluation.corner_k_x[index] * yc_dot_post
                    + evaluation.corner_k_rack_x[index] * self.rack_vel;
                let scrub_z = omega_post.x * arm.y
                    + evaluation.corner_k_z[index] * yc_dot_post
                    + evaluation.corner_k_rack_z[index] * self.rack_vel;
                let vx = self.state.velocity.x + omega_post.y * arm.z + scrub_x;
                let vz = self.state.velocity.z - omega_post.y * arm.x + scrub_z;
                slip = scalar::js_max(slip, scalar::js_hypot2(vx, vz));
                slip_3d_scrub = scalar::js_max(slip_3d_scrub, scalar::js_hypot2(scrub_x, scrub_z));
            }
            contact_next.slip_speed = slip;
            let effective_capacity = if evaluation.tire_branch {
                evaluation.corners.iter().fold(0.0, |sum, corner| {
                    if corner.tire.f_max.is_finite() {
                        sum + corner.tire.f_max
                    } else {
                        sum
                    }
                })
            } else {
                evaluation.capacity
            };
            let can_park = evaluation.demand <= effective_capacity * (1.0 - SIM_HOLD_HYSTERESIS);
            let radius = if self.reference.dims.r > 0.05 {
                self.reference.dims.r
            } else {
                0.355
            };
            let wheel_speed = self
                .state
                .wheel_omega
                .iter()
                .fold(0.0, |max, value| scalar::js_max(max, value.abs()))
                * radius;
            let unpowered = evaluation.throttle_eff <= 1e-6
                && !self.step_override.is_some_and(|ov| ov.maneuver_active);
            let braked = evaluation.tire_branch
                && evaluation.brake_eff > 0.05
                && evaluation.throttle_eff <= 1e-6
                && speed <= 0.03
                && omega_post.y.abs() <= 0.03
                && slip <= 0.03
                && slip_3d_scrub <= SIM_ARREST_SPEED
                && wheel_speed <= 0.03
                && can_park;
            if (speed <= SIM_ARREST_SPEED
                && omega_post.y.abs() <= SIM_ARREST_RATE
                && slip <= SIM_ARREST_SPEED
                && wheel_speed <= SIM_ARREST_SPEED
                && can_park
                && unpowered)
                || braked
            {
                contact_next.dwell += 1;
            } else {
                contact_next.dwell = 0;
            }
            if contact_next.dwell >= SIM_ARREST_DWELL {
                contact_next.mode = ContactMode::Hold;
                contact_next.branch = ContactBranch::Parking;
                contact_next.since = self.time + dt;
                contact_next.changes += 1;
                contact_next.last_change_step = ((self.time + dt) / dt + 0.5) as usize;
                contact_next.reason = None;
                self.state.velocity.x = 0.0;
                self.state.velocity.z = 0.0;
                set_road_yaw_rate(&mut self.state, q_post, 0.0);
                self.state.wheel_omega = [0.0; 4];
                self.tire_state = TireState::default();
            }
        }
        self.flags.holding = contact_next.mode == ContactMode::Hold;
        self.flags.sliding = contact_next.mode == ContactMode::Slip;
        let omega1 = self.state.wheel_omega;
        if self
            .thermal
            .step(
                &applied_brake,
                &omega0,
                &omega1,
                self.state.velocity.x,
                self.state.velocity.z,
                dt,
                evaluation.tire_branch,
            )
            .is_err()
        {
            self.flags.finite = false;
        }
        let prev_time = self.time;
        self.time += dt;
        self.maneuver_prepassed = false;
        self.step_count += 1;
        if let Some(runtime) = &self.program {
            let steer_releases = runtime
                .program
                .driver
                .as_ref()
                .and_then(|d| d.steer_deg.as_ref())
                .is_some_and(|c| c.tail_hold_value().is_none());
            if steer_releases
                && self.step_override.and_then(|ov| ov.actuator).is_none()
                && runtime.is_active(prev_time)
                && !runtime.is_active(self.time)
            {
                let manual_delta = canonical_zero(self.manual_steer_deg);
                self.apply_steer_delta(manual_delta);
            }
        }
        contact_next
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn step_into(&mut self, dt: Scalar, out: &mut Evaluation) {
        self.sync_previous_visual();
        self.integrate_into(dt, out);
        self.contact = out.contact_next;
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn step_with_override_into(
        &mut self,
        dt: Scalar,
        override_input: Option<StepOverride>,
        out: &mut Evaluation,
    ) {
        self.step_override = override_input;
        self.maneuver_prepassed = false;
        self.step_into(dt, out);
        self.step_override = None;
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn step(&mut self, dt: Scalar) -> Evaluation {
        let mut evaluation = Evaluation::default();
        self.step_into(dt, &mut evaluation);
        evaluation
    }

    pub fn step_fast(&mut self, dt: Scalar, scratch: &mut SweepStepScratch) {
        self.prepass_maneuver(dt);
        let cur_actuator = self.step_override.and_then(|ov| ov.actuator);
        let eval_ref = if scratch.has_cached
            && scratch.rack_shift.to_bits() == self.rack_shift.to_bits()
            && scratch.rack_vel.to_bits() == self.rack_vel.to_bits()
            && actuators_bits_eq(scratch.actuator, cur_actuator)
        {
            scratch.has_cached = false;
            self.corner_seed = scratch.next_seed;
            self.corner_ratio = scratch.next_ratio;
            &scratch.boundary_eval
        } else {
            scratch.has_cached = false;
            evaluate_sim_into(self, dt, false, &mut scratch.step_eval);
            &scratch.step_eval
        };
        let contact_next = self.apply_eval_step(eval_ref, dt);
        self.contact = contact_next;
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn run_for(&mut self, seconds: Scalar, dt: Scalar) {
        let steps = if seconds <= 0.0 {
            0
        } else {
            (seconds / dt + 0.5).max(0.0) as usize
        };
        let mut eval = Evaluation::default();
        for _ in 0..steps {
            self.step_into(dt, &mut eval);
        }
    }

    pub fn advance(&mut self, frame_dt: Scalar) -> usize {
        if !self.scheduler.running {
            return 0;
        }
        let wall = if frame_dt.is_finite() && frame_dt > 0.0 {
            frame_dt
        } else {
            0.0
        };
        let accepted = scalar::js_min(wall, SIM_MAX_FRAME_DT);
        let previous = self.scheduler.accumulator;
        self.scheduler.accumulator += accepted;
        let mut dropped = wall - accepted;
        if self.scheduler.accumulator > SIM_MAX_BACKLOG {
            dropped += self.scheduler.accumulator - SIM_MAX_BACKLOG;
            self.scheduler.accumulator = SIM_MAX_BACKLOG;
        }
        let mut steps = 0;
        let mut eval = Evaluation::default();
        while self.scheduler.accumulator >= SIM_DT && steps < SIM_MAX_SUBSTEPS {
            self.step_into(SIM_DT, &mut eval);
            self.scheduler.accumulator -= SIM_DT;
            steps += 1;
        }
        self.scheduler.last_substeps = steps;
        self.scheduler.last_frame_dt = wall;
        self.scheduler.last_advance = steps as Scalar * SIM_DT;
        self.scheduler.dropped_time += dropped;
        if wall > 0.0 {
            self.scheduler.time_scale = if wall < SIM_DT && steps <= 1 {
                scalar::js_max(
                    0.0,
                    (self.scheduler.last_advance + (self.scheduler.accumulator - previous)) / wall,
                )
            } else {
                self.scheduler.last_advance / wall
            };
        } else {
            self.scheduler.time_scale = 1.0;
        }
        steps
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn reset(&mut self, input: PhysicsInputV1) {
        let count = self.scheduler.reset_count + 1;
        *self = Sim::new(input);
        self.scheduler.reset_count = count;
    }

    pub fn set_driver_input(&mut self, throttle: Option<Scalar>, brake: Option<Scalar>) {
        if let Some(value) = throttle.filter(|value| value.is_finite()) {
            self.driver_input.throttle = scalar::clamp(value, 0.0, 1.0);
        }
        if let Some(value) = brake.filter(|value| value.is_finite()) {
            self.driver_input.brake = scalar::clamp(value, 0.0, 1.0);
        }
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn retarget(&mut self, input: PhysicsInputV1) {
        let previous = self.reference.clone();
        let point = self.reference_point();
        let next = compute_static(&input);
        let q = self.state.quaternion;
        let delta_arm = rotate(q, next.cg_body.sub(previous.cg_body));
        let new_arm = rotate(q, next.cg_body);
        let omega = rotate(q, self.state.omega_body);
        let delta_velocity = omega.cross(delta_arm);
        self.state.position = point.add(new_arm);
        self.state.velocity = self.state.velocity.add(delta_velocity);
        self.aero_eval = aero::config_from_axles(&next.input, next.dims.x_r, next.dims.l);
        self.reference = next;
        let trim_stale = if self.equilibrium.is_some() || self.trim_result.is_some() {
            let old = &previous.input;
            let new = &self.reference.input;
            let equal =
                |a: Scalar, b: Scalar| a.is_finite() && b.is_finite() && (a - b).abs() <= 1e-6;
            !equal(old.boundary.speed_kph, new.boundary.speed_kph)
                || !equal(old.boundary.target_lat_g, new.boundary.target_lat_g)
                || old.boundary.speed_hold != new.boundary.speed_hold
                || !equal(old.setup.aero_level, new.setup.aero_level)
                || !equal(old.setup.aero_balance, new.setup.aero_balance)
                || !equal(old.vehicle.aero_ref_cl_a, new.vehicle.aero_ref_cl_a)
                || !equal(old.vehicle.aero_ref_cd_a, new.vehicle.aero_ref_cd_a)
                || !equal(old.total_mass(), new.total_mass())
                || !equal(old.setup.front_weight_pct, new.setup.front_weight_pct)
                || !equal(old.effective_cg_height(), new.effective_cg_height())
                || !equal(old.effective_cg_x_delta(), new.effective_cg_x_delta())
                || !equal(old.setup.cg_lateral, new.setup.cg_lateral)
                || !equal(old.boundary.slope_deg, new.boundary.slope_deg)
                || !equal(old.boundary.bank_deg, new.boundary.bank_deg)
                || !equal(old.boundary.surface_grip, new.boundary.surface_grip)
                || !equal(old.vehicle.max_drive_torque, new.vehicle.max_drive_torque)
                || old.setup.tire_compound != new.setup.tire_compound
        } else {
            false
        };
        if effective_initial_speed_kph(&self.reference.input.boundary) <= EFFECTIVE_ZERO_SPEED_KPH
            || trim_stale
        {
            self.u0 = ActuatorCommand::default();
            self.base_steer_deg = 0.0;
            self.equilibrium = None;
            self.trim_result = None;
        }
        self.corner_seed = [None; 4];
        self.corner_ratio = [None; 4];
        self.rack_slope = None;
        self.rack_vel = 0.0;
        self.maneuver_prepassed = false;
        let assembly_ok = self.reference.assembly_ok;
        self.solver_degraded = !assembly_ok;
        self.solver_failed = !assembly_ok;
        self.solver_failure_steps = 0;
        self.solver_status = if assembly_ok {
            SolverHealthStatus::Ok
        } else {
            SolverHealthStatus::Diverged
        };
        if !assembly_ok {
            self.flags.finite = false;
            self.flags.holding = false;
        } else {
            self.calibrate_rack();
        }
        self.sync_previous_visual();
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn evaluate_into(&mut self, dt: Scalar, out: &mut Evaluation) {
        evaluate_sim_into(self, dt, true, out);
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn capture_committed_with_dt_into(&mut self, dt: Scalar, out: &mut Evaluation) {
        let seeds = self.corner_seed;
        let ratios = self.corner_ratio;
        evaluate_sim_into(self, dt, true, out);
        self.corner_seed = seeds;
        self.corner_ratio = ratios;
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn capture_committed_into(&mut self, out: &mut Evaluation) {
        self.capture_committed_with_dt_into(SIM_DT, out);
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn capture_committed(&mut self) -> Evaluation {
        let mut evaluation = Evaluation::default();
        self.capture_committed_into(&mut evaluation);
        evaluation
    }
}

#[cfg(test)]
mod dynamics_tests {
    use super::*;
    use crate::{
        config::TireCompound,
        trim::{compute_trim, TrimInput},
    };

    fn cruise_input() -> PhysicsInputV1 {
        let mut input = PhysicsInputV1::default();
        input.boundary.speed_kph = 180.0;
        input.boundary.speed_hold = true;
        input
    }

    #[test]
    fn distance_x_early_stop_latches_road_at_x_stop_and_zeroes_non_held_controls() {
        use crate::curve::{
            CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1, DriverInputChannelV1,
            ExcitationDomain, ExcitationFunctionsV1, PiecewiseCurveV1, RoadHeightChannelV1,
            WheelDispatchMode,
        };
        let mut input = PhysicsInputV1::default();
        input.boundary.speed_kph = 72.0;
        input.boundary.speed_hold = false;

        let seg_lin = CurveSegmentV1 {
            kind: CurveSegmentKind::Linear,
            amplitude: None,
            cycles: None,
            freq_start: None,
            freq_end: None,
        };
        let road_curve = PiecewiseCurveV1 {
            keyframes: alloc::vec![
                CurveKeyframeV1 { x: 0.0, y: 15.0 },
                CurveKeyframeV1 { x: 30.0, y: 15.0 },
                CurveKeyframeV1 { x: 80.0, y: 50.0 },
                CurveKeyframeV1 { x: 100.0, y: 50.0 },
            ],
            segments: alloc::vec![seg_lin, seg_lin, seg_lin],
            clamp_outside: Some(true),
        };
        let brake_curve = PiecewiseCurveV1 {
            keyframes: alloc::vec![
                CurveKeyframeV1 { x: 0.0, y: 1.0 },
                CurveKeyframeV1 { x: 100.0, y: 1.0 },
            ],
            segments: alloc::vec![seg_lin],
            clamp_outside: Some(false),
        };
        let steer_curve = PiecewiseCurveV1 {
            keyframes: alloc::vec![
                CurveKeyframeV1 { x: 0.0, y: 5.0 },
                CurveKeyframeV1 { x: 100.0, y: 5.0 },
            ],
            segments: alloc::vec![seg_lin],
            clamp_outside: Some(false),
        };
        let program = Arc::new(ExcitationFunctionsV1 {
            domain: ExcitationDomain::DistanceX,
            span: 100.0,
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::All),
                corners: [
                    Some(road_curve.clone()),
                    Some(road_curve.clone()),
                    Some(road_curve.clone()),
                    Some(road_curve),
                ],
            }),
            grip: None,
            aero: None,
            driver: Some(DriverInputChannelV1 {
                steer_deg: Some(steer_curve),
                throttle: None,
                brake: Some(brake_curve),
            }),
        });
        let runtime = ProgramRuntime::new(program, &input);
        assert!(runtime.truncated_by_stop());
        let map = runtime.distance_map.as_ref().expect("distance map");
        assert!(map.total_distance_m < 30.0);

        let after_stop = runtime.evaluate(runtime.active_duration_s + 0.5, 3.4);
        assert!((after_stop.road_y[0] - 0.015).abs() < 1e-6);
        assert!((after_stop.road_y[1] - 0.015).abs() < 1e-6);
        assert_eq!(after_stop.road_vel_y, [0.0; 4]);
        assert_eq!(after_stop.brake, Some(0.0));
        assert_eq!(after_stop.steer_deg, Some(0.0));
    }

    #[test]
    fn four_force_buckets_and_total_moment_stay_distinct() {
        let mut accum = ForceAccumulator {
            cg: Vec3::new(0.2, 0.3, -0.1),
            ..ForceAccumulator::default()
        };
        let point = Vec3::new(1.1, -0.2, 0.7);
        let forces = [
            Vec3::new(2.0, 3.0, 5.0),
            Vec3::new(-7.0, 11.0, 13.0),
            Vec3::new(17.0, -19.0, 23.0),
            Vec3::new(29.0, 31.0, -37.0),
        ];
        for (bucket, force) in forces.into_iter().enumerate() {
            accum.apply(point, force, bucket);
        }
        let arm = point.sub(accum.cg);
        assert_eq!(accum.parts.normal, arm.cross(forces[0]));
        assert_eq!(accum.parts.friction, arm.cross(forces[1]));
        assert_eq!(accum.parts.impulse, arm.cross(forces[2]));
        assert_eq!(accum.parts.aero, arm.cross(forces[3]));
        assert_eq!(
            accum.force,
            forces[0].add(forces[1]).add(forces[2]).add(forces[3])
        );
    }

    #[test]
    fn retarget_preserves_unchanged_trim_and_invalidates_physical_trim() {
        let input = cruise_input();
        let mut sim = Sim::new(input.clone());
        let point = sim.reference_point();
        sim.retarget(input.clone());
        assert!(sim.equilibrium.is_some());
        assert_eq!(sim.reference_point().x.to_bits(), point.x.to_bits());
        assert_eq!(sim.reference_point().y.to_bits(), point.y.to_bits());
        assert_eq!(sim.reference_point().z.to_bits(), point.z.to_bits());

        let mut faster = input;
        faster.boundary.speed_kph += 10.0;
        sim.retarget(faster);
        assert!(sim.equilibrium.is_none());
        assert!(sim.trim_result.is_none());

        let mut compound = cruise_input();
        compound.setup.tire_compound = TireCompound::C1;
        let mut other = Sim::new(cruise_input());
        other.retarget(compound);
        assert!(other.equilibrium.is_none());
    }

    #[test]
    fn static_trim_and_reset_restore_frozen_boundaries() {
        let input = PhysicsInputV1::default();
        let mut sim = Sim::new(input.clone());
        let trim = compute_trim(&TrimInput::new(&input).with_reference(&sim.reference));
        sim.apply_trim(&trim);
        assert_eq!(sim.contact.mode, ContactMode::Hold);
        assert_eq!(sim.contact.branch, ContactBranch::Parking);
        assert_eq!(sim.state.wheel_omega, [0.0; 4]);
        assert_eq!(sim.state.velocity, Vec3::zero());
        assert!(sim.flags.holding && !sim.flags.sliding);

        sim.time = 3.0;
        sim.step_count = 1500;
        sim.thermal.temperature_c = [100.0; 4];
        sim.reset(input);
        assert_eq!(sim.time, 0.0);
        assert_eq!(sim.step_count, 0);
        assert_eq!(sim.scheduler.reset_count, 1);
        assert_eq!(
            sim.thermal.temperature_c,
            [driveline::BRAKE_DISC_AMBIENT_C; 4]
        );
    }

    #[test]
    fn capture_committed_with_dt_respects_dt_and_preserves_solver_history() {
        let input = cruise_input();
        let mut sim = Sim::new(input);
        sim.set_manual_controls(Some(4.0), None, None);
        sim.step_into(1.0 / 1000.0, &mut Evaluation::default());

        let seeds_before = sim.corner_seed;
        let ratios_before = sim.corner_ratio;

        let mut eval_500 = Evaluation::default();
        sim.capture_committed_into(&mut eval_500);
        assert_eq!(sim.corner_seed, seeds_before);
        assert_eq!(sim.corner_ratio, ratios_before);

        let mut eval_500_explicit = Evaluation::default();
        sim.capture_committed_with_dt_into(SIM_DT, &mut eval_500_explicit);
        assert_eq!(eval_500.force.x.to_bits(), eval_500_explicit.force.x.to_bits());
        assert_eq!(eval_500.force.y.to_bits(), eval_500_explicit.force.y.to_bits());
        assert_eq!(eval_500.force.z.to_bits(), eval_500_explicit.force.z.to_bits());

        let mut eval_1000 = Evaluation::default();
        sim.capture_committed_with_dt_into(1.0 / 1000.0, &mut eval_1000);
        assert_eq!(sim.corner_seed, seeds_before);
        assert_eq!(sim.corner_ratio, ratios_before);

        let mut eval_2000 = Evaluation::default();
        sim.capture_committed_with_dt_into(1.0 / 2000.0, &mut eval_2000);
        assert_eq!(sim.corner_seed, seeds_before);
        assert_eq!(sim.corner_ratio, ratios_before);

        let mut eval_direct = Evaluation::default();
        let mut direct_sim = sim.clone();
        direct_sim.evaluate_into(1.0 / 2000.0, &mut eval_direct);
        assert_eq!(eval_2000.force.x.to_bits(), eval_direct.force.x.to_bits());
        assert_eq!(eval_2000.force.y.to_bits(), eval_direct.force.y.to_bits());
        assert_eq!(eval_2000.force.z.to_bits(), eval_direct.force.z.to_bits());
        assert_ne!(
            eval_500.force.z.to_bits(),
            eval_2000.force.z.to_bits(),
            "capture_committed_with_dt_into must use the caller dt rather than hardcoded SIM_DT"
        );
    }

    #[cfg(debug_assertions)]
    #[test]
    #[should_panic(expected = "zero heave velocity")]
    fn markov_from_suspension_rejects_nonzero_vertical_velocity_in_debug() {
        let input = cruise_input();
        let sim = Sim::new(input);
        let mut seeds = [None; 4];
        let mut cache = MarkovSuspensionCache::default();
        evaluate_markov_suspension_into(&sim.reference, 0.0, 0.0, 0.0, 0.0, &mut seeds, &mut cache);
        let mut deriv = MarkovDerivatives::default();
        evaluate_markov_from_suspension_into(
            &sim.reference,
            &sim.aero_eval,
            &cache,
            Vec3::new(40.0, 0.25, 0.0),
            Vec3::zero(),
            [100.0; 4],
            ActuatorCommand::default(),
            &mut deriv,
        );
    }

    #[test]
    fn static_near_slip_slope_none_equals_zero_excitation_bitwise() {
        use crate::curve::{
            AeroDisturbanceChannelV1, DecoupledGripChannelV1, DriverInputChannelV1,
            ExcitationDomain, ExcitationFunctionsV1, PiecewiseCurveV1, RoadHeightChannelV1,
            WheelDispatchMode,
        };

        let make_zero_exc = |span: Scalar| -> ExcitationFunctionsV1 {
            let zero = PiecewiseCurveV1::linear(0.0, 0.0, span, 0.0);
            let one = PiecewiseCurveV1::linear(0.0, 1.0, span, 1.0);
            ExcitationFunctionsV1 {
                domain: ExcitationDomain::TimeT,
                span,
                road: Some(RoadHeightChannelV1 {
                    dispatch_mode: Some(WheelDispatchMode::All),
                    corners: [
                        Some(zero.clone()),
                        Some(zero.clone()),
                        Some(zero.clone()),
                        Some(zero.clone()),
                    ],
                }),
                grip: Some(DecoupledGripChannelV1 {
                    dispatch_mode: Some(WheelDispatchMode::All),
                    corners: [
                        Some(one.clone()),
                        Some(one.clone()),
                        Some(one.clone()),
                        Some(one.clone()),
                    ],
                }),
                aero: Some(AeroDisturbanceChannelV1 {
                    cl_scale: Some(one),
                    cop_delta_pct: Some(zero.clone()),
                }),
                driver: Some(DriverInputChannelV1 {
                    steer_deg: Some(zero.clone()),
                    throttle: Some(zero.clone()),
                    brake: Some(zero),
                }),
            }
        };

        let mut near_slip_none = PhysicsInputV1::default();
        near_slip_none.setup.tire_compound = TireCompound::Inter;
        near_slip_none.boundary.speed_kph = 0.0;
        near_slip_none.boundary.slope_deg = 19.5;
        near_slip_none.boundary.surface_grip = 0.40;
        let mut near_slip_zero = near_slip_none.clone();
        near_slip_zero.excitation = Some(make_zero_exc(2.0));

        let mut sim_none = Sim::new(near_slip_none);
        let mut sim_zero = Sim::new(near_slip_zero);
        assert!(sim_zero.program.is_some());
        assert!(!sim_zero.full_speed_rig);
        let mut eval_none = Evaluation::default();
        let mut eval_zero = Evaluation::default();
        for _ in 0..200 {
            sim_none.step_into(SIM_DT, &mut eval_none);
            sim_zero.step_into(SIM_DT, &mut eval_zero);
            assert_eq!(sim_none.contact.mode, ContactMode::Hold);
            assert_eq!(sim_zero.contact.mode, ContactMode::Hold);
            assert_eq!(eval_none.capacity.to_bits(), eval_zero.capacity.to_bits());
            assert_eq!(
                sim_none.state.position.x.to_bits(),
                sim_zero.state.position.x.to_bits()
            );
            assert_eq!(
                sim_none.state.velocity.x.to_bits(),
                sim_zero.state.velocity.x.to_bits()
            );
        }

        let mut slip_none = PhysicsInputV1::default();
        slip_none.setup.tire_compound = TireCompound::Inter;
        slip_none.boundary.speed_kph = 0.0;
        slip_none.boundary.slope_deg = 32.0;
        slip_none.boundary.surface_grip = 0.40;
        let mut slip_zero = slip_none.clone();
        slip_zero.excitation = Some(make_zero_exc(3.5));

        let mut sim_s_none = Sim::new(slip_none);
        let mut sim_s_zero = Sim::new(slip_zero);
        for _ in 0..1500 {
            sim_s_none.step_into(SIM_DT, &mut eval_none);
            sim_s_zero.step_into(SIM_DT, &mut eval_zero);
        }
        assert!(sim_s_none.flags.boundary);
        assert!(sim_s_zero.flags.boundary);
        assert_eq!(
            sim_s_none.state.position.x.to_bits(),
            sim_s_zero.state.position.x.to_bits()
        );
        assert_eq!(
            sim_s_none.state.velocity.x.to_bits(),
            sim_s_zero.state.velocity.x.to_bits()
        );
        assert!(sim_s_zero.state.position.x.abs() <= SIM_BOUND_X + 1e-9);
    }

    #[test]
    fn open_loop_sample0_prepass_aligns_nonzero_initial_steer_and_preserves_closed_loop() {
        use crate::curve::{
            DriverInputChannelV1, ExcitationDomain, ExcitationFunctionsV1, PiecewiseCurveV1,
        };

        let mut input = cruise_input();
        input.excitation = Some(ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 1.0,
            road: None,
            grip: None,
            aero: None,
            driver: Some(DriverInputChannelV1 {
                steer_deg: Some(PiecewiseCurveV1::linear(0.0, 5.0, 1.0, 5.0)),
                throttle: None,
                brake: None,
            }),
        });

        let mut sim_ol = Sim::new(input.clone());
        assert!((sim_ol.steer_applied - (sim_ol.base_steer_deg + 5.0)).abs() < 1e-6);
        assert!(sim_ol.rack_shift.abs() > 0.005);
        assert_eq!(sim_ol.rack_vel, 0.0);
        let rack_t0 = sim_ol.rack_shift;
        let mut eval = Evaluation::default();
        sim_ol.step_into(SIM_DT, &mut eval);
        assert_eq!(sim_ol.rack_vel, 0.0);
        assert_eq!(sim_ol.rack_shift.to_bits(), rack_t0.to_bits());

        let susp = sim_ol.reference.suspension;
        let sim_ol_ws = Sim::new_with_suspension(input.clone(), susp);
        assert_eq!(sim_ol_ws.rack_shift.to_bits(), rack_t0.to_bits());
        assert_eq!(sim_ol_ws.rack_vel, 0.0);

        let mut cl_input = input;
        cl_input.driver.mode = DriverModeV1::F1Benchmark;
        let sim_cl = Sim::new(cl_input);
        assert_eq!(sim_cl.rack_shift.to_bits(), sim_cl.u0.rack_shift_m.to_bits());
        assert_eq!(sim_cl.steer_applied.to_bits(), sim_cl.base_steer_deg.to_bits());
    }

    #[test]
    fn step_fast_invalidates_cache_when_actuator_override_changes() {
        let input = cruise_input();
        let mut sim_fast = Sim::new(input.clone());
        let mut sim_ref = Sim::new(input);
        let mut scratch = SweepStepScratch::new();

        let act_a = ActuatorCommand {
            rack_shift_m: sim_fast.u0.rack_shift_m,
            throttle: 0.1,
            brake: 0.0,
        };
        let act_b = ActuatorCommand {
            rack_shift_m: sim_fast.u0.rack_shift_m,
            throttle: 0.0,
            brake: 0.8,
        };

        sim_fast.set_step_override(Some(StepOverride {
            actuator: Some(act_a),
            ..StepOverride::default()
        }));
        sim_fast.prepass_maneuver(SIM_DT);
        sim_fast.capture_fast_boundary_into(SIM_DT, &mut scratch);
        scratch.has_cached = true;
        assert_eq!(scratch.actuator, Some(act_a));

        sim_fast.set_step_override(Some(StepOverride {
            actuator: Some(act_b),
            ..StepOverride::default()
        }));
        sim_fast.step_fast(SIM_DT, &mut scratch);

        sim_ref.set_step_override(Some(StepOverride {
            actuator: Some(act_b),
            ..StepOverride::default()
        }));
        let mut eval_ref = Evaluation::default();
        sim_ref.step_into(SIM_DT, &mut eval_ref);

        assert_eq!(
            sim_fast.state.velocity.x.to_bits(),
            sim_ref.state.velocity.x.to_bits()
        );
        assert_eq!(
            sim_fast.state.position.x.to_bits(),
            sim_ref.state.position.x.to_bits()
        );
        assert_eq!(
            sim_fast.state.wheel_omega[0].to_bits(),
            sim_ref.state.wheel_omega[0].to_bits()
        );
    }
}
