extern crate alloc;

#[cfg(feature = "wire")]
use alloc::{format, string::String};
use alloc::{vec, vec::Vec};
use fs01_math::{scalar, Scalar};

use crate::{
    aero::{self, AeroConfig},
    config::{
        BoundaryConditionV1, PhysicsInputV1, TireCompound, AERO_BALANCE_PCT_CLAMP,
        DEFAULT_SURFACE_GRIP, DEG, EFFECTIVE_ZERO_SPEED_KPH, GRAVITY, MIN_SURFACE_GRIP,
        STRAIGHT_LINE_LAT_G_EPS,
    },
    curve::{
        AeroDisturbanceChannelV1, DecoupledGripChannelV1, DriverInputChannelV1, ExcitationDomain,
        ExcitationFunctionsV1, RoadHeightChannelV1, CL_SCALE_MAX, CL_SCALE_MIN, COP_DELTA_PCT_MAX,
        COP_DELTA_PCT_MIN, GRIP_SCALE_MAX, GRIP_SCALE_MIN, ROAD_MM_MAX, ROAD_MM_MIN,
    },
    driveline::{
        compose_exogenous_pedals, DRIVELINE_POWER_KNEE_RAD, DRIVELINE_ROLL_RESIST,
        DRIVELINE_SPIN_DAMP, WHEEL_INERTIA,
    },
    suspension::derive_vehicle_dimensions_with_setup,
    tire,
};
#[cfg(feature = "wire")]
use crate::{
    episode::EpisodeError,
    json_lite::{self, obj_get, JsonWriter},
    wire,
};

pub const PREMAPPER_DT: Scalar = 1.0 / 500.0;
const TABLE_STRIDE: usize = 5;
pub const PREMAPPER_MAX_DURATION_S: Scalar = 60.0;
pub const PREMAPPER_MAX_DECAY_TAIL_S: Scalar = 5.0;
const PREVIEW_MAX_SAMPLES: usize = 129;

#[inline]
#[must_use]
pub fn effective_initial_speed_kph_parts(speed_kph: Scalar) -> Scalar {
    if !speed_kph.is_finite() || speed_kph <= EFFECTIVE_ZERO_SPEED_KPH {
        0.0
    } else {
        speed_kph
    }
}

#[inline]
#[must_use]
pub fn effective_initial_speed_kph(boundary: &BoundaryConditionV1) -> Scalar {
    effective_initial_speed_kph_parts(boundary.speed_kph)
}

#[inline]
#[must_use]
pub fn effective_speed_hold_parts(speed_kph: Scalar, speed_hold: bool) -> bool {
    speed_hold && effective_initial_speed_kph_parts(speed_kph) > EFFECTIVE_ZERO_SPEED_KPH
}

#[inline]
#[must_use]
pub fn effective_speed_hold(boundary: &BoundaryConditionV1) -> bool {
    effective_speed_hold_parts(boundary.speed_kph, boundary.speed_hold)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DistanceMapTermination {
    ReachedTarget,
    TruncatedByStop,
    TruncatedByTimeLimit,
}

impl DistanceMapTermination {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ReachedTarget => "reached_target",
            Self::TruncatedByStop => "truncated_by_stop",
            Self::TruncatedByTimeLimit => "truncated_by_time_limit",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ExcitationPreviewSample {
    pub t: Scalar,
    pub x: Scalar,
    pub speed_kph: Scalar,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ExcitationPreviewResult {
    pub domain: ExcitationDomain,
    pub span: Scalar,
    pub target_distance_m: Scalar,
    pub active_duration_s: Scalar,
    pub max_decay_tail_s: Scalar,
    pub max_estimated_duration_s: Scalar,
    pub reached_distance_m: Scalar,
    pub covered_span_m: Scalar,
    pub uncovered_span_start_m: Option<Scalar>,
    pub termination: DistanceMapTermination,
    pub truncated_by_stop: bool,
    pub truncated_by_time_limit: bool,
    pub stop_distance_m: Option<Scalar>,
    pub stop_time_s: Option<Scalar>,
    pub start_speed_kph: Scalar,
    pub end_speed_kph: Scalar,
    pub rear_delay_at_start_s: Option<Scalar>,
    pub samples: Vec<ExcitationPreviewSample>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PremapperVehicleParams {
    pub mass: Scalar,
    pub wheelbase: Scalar,
    pub cg_height: Scalar,
    pub wheel_radius: Scalar,
    pub tire_width_f: Scalar,
    pub tire_width_r: Scalar,
    pub front_weight_pct: Scalar,
    pub max_drive_torque: Scalar,
    pub max_brake_torque: Scalar,
    pub brake_bias: Scalar,
    pub tire_compound: TireCompound,
    pub aero: AeroConfig,
}

impl PremapperVehicleParams {
    #[must_use]
    pub fn from_input(input: &PhysicsInputV1) -> Self {
        let wheelbase = derive_vehicle_dimensions_with_setup(&input.vehicle, &input.setup)
            .map_or(3.40, |d| d.wheelbase);
        let mass = if input.total_mass().is_finite() && input.total_mass() > 1e-6 {
            input.total_mass()
        } else {
            798.0
        };
        let eff_cg_h = input.effective_cg_height();
        let cg_height = if eff_cg_h.is_finite() && eff_cg_h > 0.02 {
            eff_cg_h
        } else {
            0.30
        };
        let wheel_radius =
            if input.vehicle.wheel_radius.is_finite() && input.vehicle.wheel_radius > 0.05 {
                input.vehicle.wheel_radius
            } else {
                0.355
            };
        let tire_width_f =
            if input.vehicle.tire_width_f.is_finite() && input.vehicle.tire_width_f > 0.05 {
                input.vehicle.tire_width_f
            } else {
                0.280
            };
        let tire_width_r =
            if input.vehicle.tire_width_r.is_finite() && input.vehicle.tire_width_r > 0.05 {
                input.vehicle.tire_width_r
            } else {
                0.375
            };
        let front_weight_pct = if input.setup.front_weight_pct.is_finite() {
            scalar::clamp(input.setup.front_weight_pct, 10.0, 90.0)
        } else {
            45.5
        };
        let max_drive_torque = if input.vehicle.max_drive_torque.is_finite() {
            scalar::js_max(0.0, input.vehicle.max_drive_torque)
        } else {
            4200.0
        };
        let max_brake_torque = if input.vehicle.max_brake_torque.is_finite() {
            scalar::js_max(0.0, input.vehicle.max_brake_torque)
        } else {
            14000.0
        };
        let brake_bias = if input.setup.brake_bias.is_finite() {
            scalar::clamp(input.setup.brake_bias, 0.0, 100.0)
        } else {
            56.0
        };
        Self {
            mass,
            wheelbase,
            cg_height,
            wheel_radius,
            tire_width_f,
            tire_width_r,
            front_weight_pct,
            max_drive_torque,
            max_brake_torque,
            brake_bias,
            tire_compound: input.setup.tire_compound,
            aero: aero::config_from_input(input, wheelbase),
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct LongitudinalModel {
    mass: Scalar,
    wheelbase_eff: Scalar,
    cg_h_eff: Scalar,
    wheel_radius: Scalar,
    wheel_rot_mass: [Scalar; 4],
    tire_width_f: Scalar,
    tire_width_r: Scalar,
    tire_compound: TireCompound,
    aero: AeroConfig,
    max_drive_torque: Scalar,
    max_brake_torque: Scalar,
    front_weight_share: Scalar,
    rear_weight_share: Scalar,
    front_brake_share: Scalar,
    rear_brake_share: Scalar,
    surface_grip: Scalar,
    f_grav_x: Scalar,
    static_normal_total: Scalar,
    v0_kph: Scalar,
    v0: Scalar,
    u0_throttle: Scalar,
    u0_brake: Scalar,
}

impl LongitudinalModel {
    fn new(boundary: &BoundaryConditionV1, vehicle: &PremapperVehicleParams) -> Self {
        let v0_kph = effective_initial_speed_kph(boundary);
        let v0 = v0_kph / 3.6;
        let is_corner = v0_kph > EFFECTIVE_ZERO_SPEED_KPH
            && boundary.target_lat_g.is_finite()
            && boundary.target_lat_g.abs() > STRAIGHT_LINE_LAT_G_EPS;
        let hold_cruise_pedal = effective_speed_hold(boundary) || is_corner;
        let slope_rad = if boundary.slope_deg.is_finite() {
            boundary.slope_deg * DEG
        } else {
            0.0
        };
        let bank_rad = if boundary.bank_deg.is_finite() {
            boundary.bank_deg * DEG
        } else {
            0.0
        };
        let surface_grip = if boundary.surface_grip.is_finite() {
            scalar::js_max(MIN_SURFACE_GRIP, boundary.surface_grip)
        } else {
            DEFAULT_SURFACE_GRIP
        };
        let (sin_slope, cos_slope) = scalar::sin_cos(slope_rad);
        let cos_bank = scalar::cos(bank_rad);
        let f_grav_x = -vehicle.mass * GRAVITY * sin_slope;
        let static_normal_total = scalar::js_max(0.0, vehicle.mass * GRAVITY * cos_slope * cos_bank);
        let front_weight_share = vehicle.front_weight_pct / 100.0;
        let rear_weight_share = 1.0 - front_weight_share;
        let front_brake_share = scalar::clamp(vehicle.brake_bias, 0.0, 100.0) / 100.0;
        let rear_brake_share = 1.0 - front_brake_share;
        let wheelbase_eff = scalar::js_max(0.5, vehicle.wheelbase);
        let cg_h_eff = if vehicle.cg_height.is_finite() && vehicle.cg_height > 0.02 {
            vehicle.cg_height
        } else {
            0.30
        };
        let wheel_radius = if vehicle.wheel_radius.is_finite() && vehicle.wheel_radius > 0.05 {
            vehicle.wheel_radius
        } else {
            0.355
        };
        let inv_r2 = 1.0 / (wheel_radius * wheel_radius);
        let wheel_rot_mass = [
            WHEEL_INERTIA[0] * inv_r2,
            WHEEL_INERTIA[1] * inv_r2,
            WHEEL_INERTIA[2] * inv_r2,
            WHEEL_INERTIA[3] * inv_r2,
        ];

        let (u0_throttle, u0_brake) = if hold_cruise_pedal && v0 > EFFECTIVE_ZERO_SPEED_KPH / 3.6 {
            let q_bar0 = 0.5 * vehicle.aero.rho * v0 * v0;
            let downforce0 = q_bar0 * vehicle.aero.cl_a;
            let drag0 = q_bar0 * vehicle.aero.cd_a;
            let omega0 = v0 / wheel_radius;
            let f_roll0 = DRIVELINE_ROLL_RESIST
                * (static_normal_total + downforce0)
                * scalar::tanh(omega0 / 0.5);
            let f_spin0 = (4.0 * DRIVELINE_SPIN_DAMP * omega0) / wheel_radius;
            let f_req0 = drag0 + f_roll0 + f_spin0 - f_grav_x;
            if f_req0 >= 0.0 {
                let power_factor0 = if omega0 > DRIVELINE_POWER_KNEE_RAD {
                    DRIVELINE_POWER_KNEE_RAD / omega0
                } else {
                    1.0
                };
                let max_drive_force0 = (vehicle.max_drive_torque * power_factor0) / wheel_radius;
                let th = if max_drive_force0 > 1.0 {
                    scalar::clamp(f_req0 / max_drive_force0, 0.0, 1.0)
                } else {
                    0.0
                };
                (th, 0.0)
            } else {
                let max_brake_force0 = vehicle.max_brake_torque / wheel_radius;
                let br = if max_brake_force0 > 1.0 {
                    scalar::clamp((-f_req0) / max_brake_force0, 0.0, 1.0)
                } else {
                    0.0
                };
                (0.0, br)
            }
        } else {
            (0.0, 0.0)
        };

        Self {
            mass: vehicle.mass,
            wheelbase_eff,
            cg_h_eff,
            wheel_radius,
            wheel_rot_mass,
            tire_width_f: vehicle.tire_width_f,
            tire_width_r: vehicle.tire_width_r,
            tire_compound: vehicle.tire_compound,
            aero: vehicle.aero,
            max_drive_torque: vehicle.max_drive_torque,
            max_brake_torque: vehicle.max_brake_torque,
            front_weight_share,
            rear_weight_share,
            front_brake_share,
            rear_brake_share,
            surface_grip,
            f_grav_x,
            static_normal_total,
            v0_kph,
            v0,
            u0_throttle,
            u0_brake,
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn step_accel(
        &self,
        v: Scalar,
        prev_accel: Scalar,
        throttle_cmd: Scalar,
        brake_cmd: Scalar,
        grip_scales: [Scalar; 4],
        cl_scale: Scalar,
        cop_delta_pct: Scalar,
    ) -> Scalar {
        let q_bar = 0.5 * self.aero.rho * v * v;
        let downforce = q_bar * self.aero.cl_a * cl_scale;
        let drag = q_bar * self.aero.cd_a;
        let aero_front_share = scalar::clamp(
            self.aero.aero_balance_pct + cop_delta_pct,
            AERO_BALANCE_PCT_CLAMP.0,
            AERO_BALANCE_PCT_CLAMP.1,
        ) / 100.0;
        let aero_rear_share = 1.0 - aero_front_share;

        let n_front_base = scalar::js_max(
            0.0,
            self.static_normal_total * self.front_weight_share + downforce * aero_front_share,
        );
        let n_rear_base = scalar::js_max(
            0.0,
            self.static_normal_total * self.rear_weight_share + downforce * aero_rear_share,
        );

        let omega_est = v / self.wheel_radius;
        let power_factor = if omega_est > DRIVELINE_POWER_KNEE_RAD {
            DRIVELINE_POWER_KNEE_RAD / omega_est
        } else {
            1.0
        };
        let max_drive_force = (self.max_drive_torque * power_factor) / self.wheel_radius;

        let (throttle_eff, brake_eff, _) =
            compose_exogenous_pedals(self.u0_throttle, self.u0_brake, throttle_cmd, brake_cmd);

        let f_drive_req = throttle_eff * max_drive_force;
        let f_brake_req_total = (brake_eff * self.max_brake_torque) / self.wheel_radius;
        let f_req_f = f_brake_req_total * self.front_brake_share;
        let f_req_r = f_brake_req_total * self.rear_brake_share;
        let roll_tanh = scalar::tanh(omega_est / 0.5);
        let f_spin_each = (DRIVELINE_SPIN_DAMP * omega_est) / self.wheel_radius;

        let mut accel = prev_accel;
        for _ in 0..2 {
            let delta_n_rear = scalar::clamp(
                ((self.mass * accel - self.f_grav_x) * self.cg_h_eff) / self.wheelbase_eff,
                -n_rear_base,
                n_front_base,
            );
            let n_front_each = scalar::js_max(0.0, 0.5 * (n_front_base - delta_n_rear));
            let n_rear_each = scalar::js_max(0.0, 0.5 * (n_rear_base + delta_n_rear));
            let normals = [n_front_each, n_front_each, n_rear_each, n_rear_each];

            let mut fx_total = 0.0_f64;
            let mut eff_mass = self.mass;
            for i in 0..4 {
                let width = if i < 2 {
                    self.tire_width_f
                } else {
                    self.tire_width_r
                };
                let peak_i = tire::peak_force(
                    normals[i],
                    self.surface_grip * grip_scales[i],
                    self.tire_compound,
                    width,
                );
                let drive_i = if i >= 2 { 0.5 * f_drive_req } else { 0.0 };
                let brake_i = if i < 2 { 0.5 * f_req_f } else { 0.5 * f_req_r };
                let roll_i = DRIVELINE_ROLL_RESIST * normals[i] * roll_tanh;
                let f_req_i = drive_i - brake_i - roll_i - f_spin_each;
                if f_req_i > peak_i {
                    fx_total += peak_i;
                } else if f_req_i < -peak_i {
                    fx_total -= peak_i;
                } else {
                    fx_total += f_req_i;
                    eff_mass += self.wheel_rot_mass[i];
                }
            }
            let f_net = fx_total + self.f_grav_x - drag;
            accel = f_net / eff_mass;
        }
        accel
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct DistanceTimeMap {
    pub times: Vec<Scalar>,
    pub positions: Vec<Scalar>,
    pub velocities: Vec<Scalar>,
    pub total_time_s: Scalar,
    pub total_distance_m: Scalar,
    pub target_distance_m: Scalar,
    pub span_m: Scalar,
    pub termination: DistanceMapTermination,
    pub truncated_by_stop: bool,
    pub truncated_by_time_limit: bool,
}

impl DistanceTimeMap {
    #[must_use]
    pub const fn is_truncated(&self) -> bool {
        !matches!(self.termination, DistanceMapTermination::ReachedTarget)
    }

    #[must_use]
    pub fn sample_at_time(&self, t: Scalar) -> (Scalar, Scalar) {
        if self.times.is_empty() || !t.is_finite() || t <= 0.0 {
            let v0 = self.velocities.first().copied().unwrap_or(0.0);
            return (0.0, v0);
        }
        let last = self.times.len() - 1;
        if t >= self.times[last] {
            return (self.positions[last], 0.0);
        }
        let mut lo = 0_usize;
        let mut hi = last;
        while lo + 1 < hi {
            let mid = lo + (hi - lo) / 2;
            if self.times[mid] <= t {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        let t0 = self.times[lo];
        let t1 = self.times[lo + 1];
        let span = t1 - t0;
        if span <= 1e-12 {
            return (self.positions[lo], self.velocities[lo]);
        }
        let alpha = scalar::clamp((t - t0) / span, 0.0, 1.0);
        let x = self.positions[lo] + (self.positions[lo + 1] - self.positions[lo]) * alpha;
        let v = self.velocities[lo] + (self.velocities[lo + 1] - self.velocities[lo]) * alpha;
        (x, v)
    }

    #[must_use]
    pub fn time_at_distance(&self, x: Scalar) -> Option<Scalar> {
        if self.positions.is_empty() || !x.is_finite() {
            return None;
        }
        if x <= 0.0 {
            return Some(0.0);
        }
        let last = self.positions.len() - 1;
        if x > self.positions[last] {
            return None;
        }
        let mut lo = 0_usize;
        let mut hi = last;
        while lo + 1 < hi {
            let mid = lo + (hi - lo) / 2;
            if self.positions[mid] <= x {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        let x0 = self.positions[lo];
        let x1 = self.positions[lo + 1];
        let dx = x1 - x0;
        if dx <= 1e-12 {
            return Some(self.times[lo]);
        }
        let alpha = scalar::clamp((x - x0) / dx, 0.0, 1.0);
        Some(self.times[lo] + (self.times[lo + 1] - self.times[lo]) * alpha)
    }

    #[must_use]
    pub fn sample_road_corners(
        &self,
        t: Scalar,
        wheelbase: Scalar,
        road: &RoadHeightChannelV1,
    ) -> ([Scalar; 4], [Scalar; 4]) {
        let (x_front, v_1d) = self.sample_at_time(t);
        let x_rear = x_front - wheelbase;
        let mut road_y = [0.0; 4];
        let mut road_vel_y = [0.0; 4];
        for i in 0..4 {
            let Some(curve) = &road.corners[i] else {
                continue;
            };
            let coord = if i < 2 { x_front } else { x_rear };
            if coord < 0.0 {
                continue;
            }
            let ev = curve.evaluate_clamped(coord, ROAD_MM_MIN, ROAD_MM_MAX);
            road_y[i] = ev.y * 0.001;
            road_vel_y[i] = (ev.dy * 0.001) * v_1d;
        }
        (road_y, road_vel_y)
    }

    #[must_use]
    pub fn sample_grip_corners(
        &self,
        t: Scalar,
        wheelbase: Scalar,
        grip: &DecoupledGripChannelV1,
    ) -> [Scalar; 4] {
        let (x_front, _) = self.sample_at_time(t);
        let x_rear = x_front - wheelbase;
        let mut out = [1.0; 4];
        for (i, slot) in out.iter_mut().enumerate() {
            let Some(curve) = &grip.corners[i] else {
                continue;
            };
            let coord = if i < 2 { x_front } else { x_rear };
            if coord < 0.0 {
                continue;
            }
            *slot = curve
                .evaluate_clamped_with_default(coord, GRIP_SCALE_MIN, GRIP_SCALE_MAX, 1.0)
                .y;
        }
        out
    }
}

fn eval_grip_at_x(
    grip: Option<&DecoupledGripChannelV1>,
    x_front: Scalar,
    wheelbase: Scalar,
) -> [Scalar; 4] {
    let mut scales = [1.0; 4];
    let Some(channel) = grip else {
        return scales;
    };
    let x_rear = x_front - wheelbase;
    for (i, slot) in scales.iter_mut().enumerate() {
        let Some(curve) = &channel.corners[i] else {
            continue;
        };
        let coord = if i < 2 { x_front } else { x_rear };
        if coord < 0.0 {
            continue;
        }
        *slot = curve
            .evaluate_clamped_with_default(coord, GRIP_SCALE_MIN, GRIP_SCALE_MAX, 1.0)
            .y;
    }
    scales
}

fn eval_grip_at_time(grip: Option<&DecoupledGripChannelV1>, time_s: Scalar) -> [Scalar; 4] {
    let mut scales = [1.0; 4];
    let Some(channel) = grip else {
        return scales;
    };
    for (i, slot) in scales.iter_mut().enumerate() {
        let Some(curve) = &channel.corners[i] else {
            continue;
        };
        *slot = curve
            .evaluate_clamped_with_default(time_s, GRIP_SCALE_MIN, GRIP_SCALE_MAX, 1.0)
            .y;
    }
    scales
}

fn eval_driver_and_aero(
    driver: Option<&DriverInputChannelV1>,
    aero_dist: Option<&AeroDisturbanceChannelV1>,
    coord: Scalar,
) -> (Scalar, Scalar, Scalar, Scalar) {
    let throttle_cmd = driver
        .and_then(|d| d.throttle.as_ref())
        .map_or(0.0, |c| c.evaluate_clamped(coord, 0.0, 1.0).y);
    let brake_cmd = driver
        .and_then(|d| d.brake.as_ref())
        .map_or(0.0, |c| c.evaluate_clamped(coord, 0.0, 1.0).y);
    let cl_scale = aero_dist
        .and_then(|a| a.cl_scale.as_ref())
        .map_or(1.0, |c| {
            c.evaluate_clamped_with_default(coord, CL_SCALE_MIN, CL_SCALE_MAX, 1.0)
                .y
        });
    let cop_delta_pct = aero_dist
        .and_then(|a| a.cop_delta_pct.as_ref())
        .map_or(0.0, |c| {
            c.evaluate_clamped(coord, COP_DELTA_PCT_MIN, COP_DELTA_PCT_MAX)
                .y
        });
    (throttle_cmd, brake_cmd, cl_scale, cop_delta_pct)
}

#[must_use]
pub fn build_distance_time_map(
    boundary: &BoundaryConditionV1,
    vehicle: &PremapperVehicleParams,
    driver: Option<&DriverInputChannelV1>,
    grip: Option<&DecoupledGripChannelV1>,
    aero_dist: Option<&AeroDisturbanceChannelV1>,
    span_m: Scalar,
    max_duration_s: Scalar,
) -> DistanceTimeMap {
    build_distance_time_map_inner(
        boundary,
        vehicle,
        driver,
        grip,
        aero_dist,
        span_m,
        max_duration_s,
        grip.is_some_and(|g| g.corners.iter().any(Option::is_some)),
    )
}

#[allow(clippy::too_many_arguments)]
fn build_distance_time_map_inner(
    boundary: &BoundaryConditionV1,
    vehicle: &PremapperVehicleParams,
    driver: Option<&DriverInputChannelV1>,
    grip: Option<&DecoupledGripChannelV1>,
    aero_dist: Option<&AeroDisturbanceChannelV1>,
    span_m: Scalar,
    max_duration_s: Scalar,
    extend_for_rear_axle: bool,
) -> DistanceTimeMap {
    let span = scalar::clamp(
        if span_m.is_finite() { span_m } else { 100.0 },
        0.05,
        10_000.0,
    );
    let target_distance = if extend_for_rear_axle {
        span + vehicle.wheelbase
    } else {
        span
    };
    let max_t = scalar::clamp(
        if max_duration_s.is_finite() {
            max_duration_s
        } else {
            PREMAPPER_MAX_DURATION_S
        },
        0.1,
        PREMAPPER_MAX_DURATION_S,
    );
    let model = LongitudinalModel::new(boundary, vehicle);

    let mut times = Vec::with_capacity(512);
    let mut positions = Vec::with_capacity(512);
    let mut velocities = Vec::with_capacity(512);
    times.push(0.0);
    positions.push(0.0);
    velocities.push(model.v0);

    let mut t = 0.0_f64;
    let mut x = 0.0_f64;
    let mut v = model.v0;
    let mut prev_accel = 0.0_f64;
    let mut reached_target = false;
    let mut truncated_by_stop = false;
    let max_steps = (max_t / PREMAPPER_DT + 0.5) as usize;

    for step in 1..=max_steps {
        let (throttle_cmd, brake_cmd, cl_scale, cop_delta_pct) =
            eval_driver_and_aero(driver, aero_dist, x);
        let grip_scales = eval_grip_at_x(grip, x, vehicle.wheelbase);
        let accel = model.step_accel(
            v,
            prev_accel,
            throttle_cmd,
            brake_cmd,
            grip_scales,
            cl_scale,
            cop_delta_pct,
        );
        prev_accel = accel;

        if v <= 1e-4 && accel <= 1e-4 {
            truncated_by_stop = true;
            break;
        }

        let v_next = v + accel * PREMAPPER_DT;
        if v_next <= 0.0 {
            let dt_stop = if accel < -1e-9 {
                scalar::clamp(-v / accel, 0.0, PREMAPPER_DT)
            } else {
                PREMAPPER_DT
            };
            x += 0.5 * v * dt_stop;
            t += dt_stop;
            v = 0.0;
            truncated_by_stop = true;
            if *times.last().unwrap_or(&-1.0) < t - 1e-12 {
                times.push(t);
                positions.push(x);
                velocities.push(0.0);
            }
            break;
        }

        let dx = 0.5 * (v + v_next) * PREMAPPER_DT;
        if x + dx >= target_distance {
            let rem = scalar::js_max(0.0, target_distance - x);
            let v_avg = 0.5 * (v + v_next);
            let dt_rem = if v_avg > 1e-9 {
                scalar::clamp(rem / v_avg, 0.0, PREMAPPER_DT)
            } else {
                PREMAPPER_DT
            };
            let v_cross = v + accel * dt_rem;
            t += dt_rem;
            x = target_distance;
            v = scalar::js_max(0.0, v_cross);
            reached_target = true;
            times.push(t);
            positions.push(x);
            velocities.push(v);
            break;
        }

        x += dx;
        v = v_next;
        t += PREMAPPER_DT;

        if step % TABLE_STRIDE == 0 {
            times.push(t);
            positions.push(x);
            velocities.push(v);
        }
    }

    if times.last().copied().unwrap_or(-1.0) < t - 1e-12 {
        times.push(t);
        positions.push(x);
        velocities.push(v);
    }

    let truncated_by_time_limit = !reached_target && !truncated_by_stop;
    let termination = if reached_target {
        DistanceMapTermination::ReachedTarget
    } else if truncated_by_stop {
        DistanceMapTermination::TruncatedByStop
    } else {
        DistanceMapTermination::TruncatedByTimeLimit
    };

    DistanceTimeMap {
        total_time_s: t,
        total_distance_m: x,
        target_distance_m: target_distance,
        span_m: span,
        termination,
        truncated_by_stop,
        truncated_by_time_limit,
        times,
        positions,
        velocities,
    }
}

#[must_use]
pub fn build_program_distance_map(
    input: &PhysicsInputV1,
    program: &ExcitationFunctionsV1,
) -> DistanceTimeMap {
    let vehicle = PremapperVehicleParams::from_input(input);
    let extend_for_rear_axle = program
        .road
        .as_ref()
        .is_some_and(|r| r.corners.iter().any(Option::is_some))
        || program
            .grip
            .as_ref()
            .is_some_and(|g| g.corners.iter().any(Option::is_some));
    build_distance_time_map_inner(
        &input.boundary,
        &vehicle,
        program.driver.as_ref(),
        program.grip.as_ref(),
        program.aero.as_ref(),
        program.span,
        PREMAPPER_MAX_DURATION_S,
        extend_for_rear_axle,
    )
}

fn downsample_preview_samples(
    times: &[Scalar],
    positions: &[Scalar],
    velocities: &[Scalar],
) -> Vec<ExcitationPreviewSample> {
    let n = times.len();
    if n == 0 {
        return Vec::new();
    }
    if n <= PREVIEW_MAX_SAMPLES {
        let mut out = Vec::with_capacity(n);
        for i in 0..n {
            out.push(ExcitationPreviewSample {
                t: times[i],
                x: positions[i],
                speed_kph: velocities[i] * 3.6,
            });
        }
        return out;
    }
    let last = n - 1;
    let segments = PREVIEW_MAX_SAMPLES - 1;
    let mut out = Vec::with_capacity(PREVIEW_MAX_SAMPLES);
    for k in 0..PREVIEW_MAX_SAMPLES {
        let idx = (k * last) / segments;
        out.push(ExcitationPreviewSample {
            t: times[idx],
            x: positions[idx],
            speed_kph: velocities[idx] * 3.6,
        });
    }
    out
}

fn evaluate_time_preview(
    boundary: &BoundaryConditionV1,
    vehicle: &PremapperVehicleParams,
    program: &ExcitationFunctionsV1,
) -> ExcitationPreviewResult {
    let raw_span = if program.span.is_finite() {
        scalar::js_max(0.05, program.span)
    } else {
        4.0
    };
    let active_duration_s = scalar::js_min(raw_span, PREMAPPER_MAX_DURATION_S);
    let truncated_by_time_limit = raw_span > PREMAPPER_MAX_DURATION_S;
    let max_decay_tail_s = scalar::js_min(
        PREMAPPER_MAX_DECAY_TAIL_S,
        scalar::js_max(0.0, PREMAPPER_MAX_DURATION_S - active_duration_s),
    );
    let max_estimated_duration_s =
        scalar::js_min(active_duration_s + max_decay_tail_s, PREMAPPER_MAX_DURATION_S);

    let model = LongitudinalModel::new(boundary, vehicle);
    let mut times = Vec::with_capacity(256);
    let mut positions = Vec::with_capacity(256);
    let mut velocities = Vec::with_capacity(256);
    times.push(0.0);
    positions.push(0.0);
    velocities.push(model.v0);

    let mut t = 0.0_f64;
    let mut x = 0.0_f64;
    let mut v = model.v0;
    let mut prev_accel = 0.0_f64;
    let mut step = 0_usize;

    while t < active_duration_s - 1e-12 {
        step += 1;
        let dt_step = scalar::js_min(PREMAPPER_DT, active_duration_s - t);
        let (throttle_cmd, brake_cmd, cl_scale, cop_delta_pct) =
            eval_driver_and_aero(program.driver.as_ref(), program.aero.as_ref(), t);
        let grip_scales = eval_grip_at_time(program.grip.as_ref(), t);
        let accel = model.step_accel(
            v,
            prev_accel,
            throttle_cmd,
            brake_cmd,
            grip_scales,
            cl_scale,
            cop_delta_pct,
        );
        if v <= 1e-4 && accel <= 1e-4 {
            v = 0.0;
            prev_accel = 0.0;
            t += dt_step;
        } else {
            let v_next = v + accel * dt_step;
            if v_next <= 0.0 {
                let dt_stop = if accel < -1e-9 {
                    scalar::clamp(-v / accel, 0.0, dt_step)
                } else {
                    dt_step
                };
                x += 0.5 * v * dt_stop;
                v = 0.0;
                prev_accel = 0.0;
                t += dt_step;
            } else {
                x += 0.5 * (v + v_next) * dt_step;
                v = v_next;
                prev_accel = accel;
                t += dt_step;
            }
        }
        if step % TABLE_STRIDE == 0 {
            times.push(t);
            positions.push(x);
            velocities.push(v);
        }
    }

    if times.last().copied().unwrap_or(-1.0) < active_duration_s - 1e-12 {
        times.push(active_duration_s);
        positions.push(x);
        velocities.push(v);
    }

    let termination = if truncated_by_time_limit {
        DistanceMapTermination::TruncatedByTimeLimit
    } else {
        DistanceMapTermination::ReachedTarget
    };

    ExcitationPreviewResult {
        domain: ExcitationDomain::TimeT,
        span: active_duration_s,
        target_distance_m: x,
        active_duration_s,
        max_decay_tail_s,
        max_estimated_duration_s,
        reached_distance_m: x,
        covered_span_m: x,
        uncovered_span_start_m: None,
        termination,
        truncated_by_stop: false,
        truncated_by_time_limit,
        stop_distance_m: None,
        stop_time_s: None,
        start_speed_kph: model.v0_kph,
        end_speed_kph: v * 3.6,
        rear_delay_at_start_s: if model.v0 > 0.1 {
            Some(vehicle.wheelbase / model.v0)
        } else {
            None
        },
        samples: downsample_preview_samples(&times, &positions, &velocities),
    }
}

#[must_use]
pub fn evaluate_excitation_preview(input: &PhysicsInputV1) -> ExcitationPreviewResult {
    let vehicle = PremapperVehicleParams::from_input(input);
    let v0_kph = effective_initial_speed_kph(&input.boundary);
    let v0 = v0_kph / 3.6;
    let rear_delay_at_start_s = if v0 > 0.1 {
        Some(vehicle.wheelbase / v0)
    } else {
        None
    };

    let Some(program) = input.excitation.as_ref() else {
        return ExcitationPreviewResult {
            domain: ExcitationDomain::TimeT,
            span: 0.0,
            target_distance_m: 0.0,
            active_duration_s: 0.0,
            max_decay_tail_s: 0.0,
            max_estimated_duration_s: 0.0,
            reached_distance_m: 0.0,
            covered_span_m: 0.0,
            uncovered_span_start_m: None,
            termination: DistanceMapTermination::ReachedTarget,
            truncated_by_stop: false,
            truncated_by_time_limit: false,
            stop_distance_m: None,
            stop_time_s: None,
            start_speed_kph: v0_kph,
            end_speed_kph: v0_kph,
            rear_delay_at_start_s,
            samples: vec![ExcitationPreviewSample {
                t: 0.0,
                x: 0.0,
                speed_kph: v0_kph,
            }],
        };
    };

    match program.domain {
        ExcitationDomain::TimeT => evaluate_time_preview(&input.boundary, &vehicle, program),
        ExcitationDomain::DistanceX => {
            let map = build_program_distance_map(input, program);
            let active_duration_s = scalar::js_min(map.total_time_s, PREMAPPER_MAX_DURATION_S);
            let max_decay_tail_s = scalar::js_min(
                PREMAPPER_MAX_DECAY_TAIL_S,
                scalar::js_max(0.0, PREMAPPER_MAX_DURATION_S - active_duration_s),
            );
            let max_estimated_duration_s =
                scalar::js_min(active_duration_s + max_decay_tail_s, PREMAPPER_MAX_DURATION_S);
            let covered_span_m = scalar::js_min(map.span_m, map.total_distance_m);
            let uncovered_span_start_m = if map.is_truncated() {
                Some(map.total_distance_m)
            } else {
                None
            };
            let end_speed_kph = map.velocities.last().copied().unwrap_or(0.0) * 3.6;

            ExcitationPreviewResult {
                domain: ExcitationDomain::DistanceX,
                span: map.span_m,
                target_distance_m: map.target_distance_m,
                active_duration_s,
                max_decay_tail_s,
                max_estimated_duration_s,
                reached_distance_m: map.total_distance_m,
                covered_span_m,
                uncovered_span_start_m,
                termination: map.termination,
                truncated_by_stop: map.truncated_by_stop,
                truncated_by_time_limit: map.truncated_by_time_limit,
                stop_distance_m: if map.truncated_by_stop {
                    Some(map.total_distance_m)
                } else {
                    None
                },
                stop_time_s: if map.truncated_by_stop {
                    Some(map.total_time_s)
                } else {
                    None
                },
                start_speed_kph: v0_kph,
                end_speed_kph,
                rear_delay_at_start_s,
                samples: downsample_preview_samples(&map.times, &map.positions, &map.velocities),
            }
        }
    }
}

#[cfg(feature = "wire")]
pub fn write_excitation_preview_json(w: &mut JsonWriter, preview: &ExcitationPreviewResult) {
    w.begin_obj();
    w.field_str("domain", preview.domain.as_str());
    w.field_f64("span", preview.span);
    w.field_f64("targetDistanceM", preview.target_distance_m);
    w.field_f64("activeDurationS", preview.active_duration_s);
    w.field_f64("maxDecayTailS", preview.max_decay_tail_s);
    w.field_f64("maxEstimatedDurationS", preview.max_estimated_duration_s);
    w.field_f64("reachedDistanceM", preview.reached_distance_m);
    w.field_f64("coveredSpanM", preview.covered_span_m);
    w.field_opt_f64("uncoveredSpanStartM", preview.uncovered_span_start_m);
    w.field_str("termination", preview.termination.as_str());
    w.field_bool("truncatedByStop", preview.truncated_by_stop);
    w.field_bool("truncatedByTimeLimit", preview.truncated_by_time_limit);
    w.field_opt_f64("stopDistanceM", preview.stop_distance_m);
    w.field_opt_f64("stopTimeS", preview.stop_time_s);
    w.field_f64("startSpeedKph", preview.start_speed_kph);
    w.field_f64("endSpeedKph", preview.end_speed_kph);
    w.field_opt_f64("rearDelayAtStartS", preview.rear_delay_at_start_s);
    w.key("samples");
    w.begin_arr();
    for sample in &preview.samples {
        w.begin_obj();
        w.field_f64("t", sample.t);
        w.field_f64("x", sample.x);
        w.field_f64("speedKph", sample.speed_kph);
        w.end_obj();
    }
    w.end_arr();
    w.end_obj();
}

#[cfg(feature = "wire")]
pub fn evaluate_excitation_preview_from_json(request_json: &str) -> Result<String, EpisodeError> {
    let root = json_lite::parse(request_json).map_err(|e| EpisodeError::bad_message(e.message))?;
    if json_lite::contains_forbidden_key(&root) {
        return Err(EpisodeError::bad_config(
            "excitationPreview request contains forbidden prototype key",
        ));
    }
    let obj = root.as_object().ok_or_else(|| {
        EpisodeError::bad_message("excitationPreview request must be a JSON object")
    })?;
    let input = if let Some(inner) = obj_get(obj, "input") {
        for (k, _) in obj {
            if k != "input" {
                return Err(EpisodeError::bad_config(format!(
                    "excitationPreview: unknown field `{k}`"
                )));
            }
        }
        wire::parse_physics_input_lite(inner, "excitationPreview.input")
            .map_err(|e| EpisodeError::bad_config(format!("{}: {}", e.path, e.message)))?
    } else {
        wire::parse_physics_input_lite(&root, "excitationPreview")
            .map_err(|e| EpisodeError::bad_config(format!("{}: {}", e.path, e.message)))?
    };
    let preview = evaluate_excitation_preview(&input);
    let mut w = JsonWriter::with_capacity(2048);
    write_excitation_preview_json(&mut w, &preview);
    Ok(w.finish())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::curve::{
        CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1, PiecewiseCurveV1, WheelDispatchMode,
    };
    use crate::dynamics::{Evaluation, Sim};

    fn default_vehicle() -> PremapperVehicleParams {
        PremapperVehicleParams::from_input(&PhysicsInputV1::default())
    }

    #[test]
    fn monotonic_x_t_mapping_and_roundtrip_inverse() {
        let cond = BoundaryConditionV1 {
            speed_kph: 180.0,
            speed_hold: true,
            ..BoundaryConditionV1::default()
        };
        let map = build_distance_time_map(&cond, &default_vehicle(), None, None, None, 100.0, 30.0);

        assert_eq!(map.termination, DistanceMapTermination::ReachedTarget);
        assert!(!map.truncated_by_stop);
        assert!(!map.truncated_by_time_limit);
        assert!((map.total_distance_m - 100.0).abs() < 1e-6);
        assert!((map.total_time_s - 2.0).abs() < 0.05);
        for i in 1..map.times.len() {
            assert!(map.times[i] > map.times[i - 1]);
            assert!(map.positions[i] > map.positions[i - 1]);
        }
        for target_x in [10.0, 25.0, 50.0, 75.0, 99.0] {
            let t = map.time_at_distance(target_x).expect("reachable x");
            let (x_rt, v) = map.sample_at_time(t);
            assert!((x_rt - target_x).abs() < 1e-6, "x={target_x} rt={x_rt}");
            assert!(v > 40.0);
        }
    }

    #[test]
    fn grip_clamp_limits_braking_deceleration_and_truncates_on_stop() {
        let cond = BoundaryConditionV1 {
            speed_kph: 144.0,
            surface_grip: DEFAULT_SURFACE_GRIP,
            ..BoundaryConditionV1::default()
        };
        let vehicle = default_vehicle();
        let driver = DriverInputChannelV1 {
            steer_deg: None,
            throttle: None,
            brake: Some(PiecewiseCurveV1::linear(0.0, 1.0, 300.0, 1.0)),
        };
        let high_grip_map =
            build_distance_time_map(&cond, &vehicle, Some(&driver), None, None, 300.0, 30.0);
        assert!(high_grip_map.truncated_by_stop);
        assert!(high_grip_map.total_distance_m < 100.0);
        assert_eq!(
            high_grip_map
                .sample_at_time(high_grip_map.total_time_s + 1.0)
                .1,
            0.0
        );
        assert!(high_grip_map.time_at_distance(250.0).is_none());

        let icy_curve = PiecewiseCurveV1::linear(0.0, 0.25, 300.0, 0.25);
        let low_grip = DecoupledGripChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::All),
            corners: [
                Some(icy_curve.clone()),
                Some(icy_curve.clone()),
                Some(icy_curve.clone()),
                Some(icy_curve),
            ],
        };
        let low_grip_map = build_distance_time_map(
            &cond,
            &vehicle,
            Some(&driver),
            Some(&low_grip),
            None,
            300.0,
            30.0,
        );
        assert!(low_grip_map.truncated_by_stop);
        assert!(low_grip_map.total_distance_m > high_grip_map.total_distance_m * 2.5);
    }

    #[test]
    fn rear_wheels_sample_at_wheelbase_delay_with_exact_chain_rule_velocity() {
        let cond = BoundaryConditionV1 {
            speed_kph: 108.0,
            speed_hold: true,
            ..BoundaryConditionV1::default()
        };
        let vehicle = default_vehicle();
        let map = build_distance_time_map(&cond, &vehicle, None, None, None, 60.0, 20.0);

        let bump = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 10.0, y: 0.0 },
                CurveKeyframeV1 { x: 14.0, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(30.0),
                cycles: None,
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        };
        let road = RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Left),
            corners: [Some(bump.clone()), None, Some(bump.clone()), None],
        };

        let t_front_peak = map.time_at_distance(12.0).unwrap();
        let (ry_f, rvy_f) = map.sample_road_corners(t_front_peak, vehicle.wheelbase, &road);
        assert!((ry_f[0] - 0.030).abs() < 1e-5);
        assert!(ry_f[2].abs() < 1e-9);
        assert!(rvy_f[0].abs() < 1e-4);

        let t_rear_peak = map.time_at_distance(12.0 + vehicle.wheelbase).unwrap();
        let (ry_r, _) = map.sample_road_corners(t_rear_peak, vehicle.wheelbase, &road);
        assert!(ry_r[0].abs() < 1e-9);
        assert!((ry_r[2] - 0.030).abs() < 1e-5);

        let t_flank = map.time_at_distance(11.0).unwrap();
        let (x_f, v_f) = map.sample_at_time(t_flank);
        let (_, rvy) = map.sample_road_corners(t_flank, vehicle.wheelbase, &road);
        let expected_dz_dt = (bump.evaluate(x_f).dy * 0.001) * v_f;
        assert!((rvy[0] - expected_dz_dt).abs() < 1e-9);
        assert!(rvy[0] > 0.2);
    }

    #[test]
    fn stationary_start_without_throttle_truncates_immediately_without_deadlock() {
        let cond = BoundaryConditionV1::default();
        let map = build_distance_time_map(&cond, &default_vehicle(), None, None, None, 50.0, 20.0);
        assert!(map.truncated_by_stop);
        assert_eq!(map.total_time_s, 0.0);
        assert_eq!(map.total_distance_m, 0.0);
    }

    #[test]
    fn road_or_grip_program_extends_map_by_wheelbase_and_zeroes_clamped_velocity() {
        let mut input = PhysicsInputV1::default();
        input.boundary.speed_kph = 108.0;
        input.boundary.speed_hold = true;
        let wheelbase = crate::static_solver::compute_static(&input).dims.l;
        assert!((wheelbase - 3.40).abs() < 1e-4);

        let end_bump = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 37.0, y: 0.0 },
                CurveKeyframeV1 { x: 40.0, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(24.0),
                cycles: None,
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        };
        let road = RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::All),
            corners: [
                Some(end_bump.clone()),
                Some(end_bump.clone()),
                Some(end_bump.clone()),
                Some(end_bump),
            ],
        };
        let program = ExcitationFunctionsV1 {
            domain: ExcitationDomain::DistanceX,
            span: 40.0,
            road: Some(road.clone()),
            grip: None,
            aero: None,
            driver: None,
        };
        let map = build_program_distance_map(&input, &program);
        assert!(!map.truncated_by_stop);
        assert!((map.span_m - 40.0).abs() < 1e-9);
        assert!((map.total_distance_m - (40.0 + wheelbase)).abs() < 1e-6);

        let t_rear_peak = map.time_at_distance(38.5 + wheelbase).unwrap();
        assert!(t_rear_peak < map.total_time_s);
        let (ry, _) = map.sample_road_corners(t_rear_peak, wheelbase, &road);
        assert!((ry[2] - 0.024).abs() < 1e-4);

        let (x_end, v_end) = map.sample_at_time(map.total_time_s);
        assert!((x_end - (40.0 + wheelbase)).abs() < 1e-6);
        assert_eq!(v_end, 0.0);
        let (_, v_past) = map.sample_at_time(map.total_time_s + 0.5);
        assert_eq!(v_past, 0.0);
    }

    #[test]
    fn mu_split_braking_clamps_per_wheel_not_per_axle() {
        let cond = BoundaryConditionV1 {
            speed_kph: 144.0,
            surface_grip: DEFAULT_SURFACE_GRIP,
            ..BoundaryConditionV1::default()
        };
        let vehicle = default_vehicle();
        let driver = DriverInputChannelV1 {
            steer_deg: None,
            throttle: None,
            brake: Some(PiecewiseCurveV1::linear(0.0, 0.15, 300.0, 0.15)),
        };

        let dry = PiecewiseCurveV1::linear(0.0, 1.0, 300.0, 1.0);
        let ice = PiecewiseCurveV1::linear(0.0, 0.2, 300.0, 0.2);
        let avg = PiecewiseCurveV1::linear(0.0, 0.6, 300.0, 0.6);

        let split_grip = DecoupledGripChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Independent),
            corners: [Some(dry.clone()), Some(ice.clone()), Some(dry), Some(ice)],
        };
        let uniform_avg_grip = DecoupledGripChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::All),
            corners: [
                Some(avg.clone()),
                Some(avg.clone()),
                Some(avg.clone()),
                Some(avg),
            ],
        };

        let split_map = build_distance_time_map(
            &cond,
            &vehicle,
            Some(&driver),
            Some(&split_grip),
            None,
            300.0,
            30.0,
        );
        let avg_map = build_distance_time_map(
            &cond,
            &vehicle,
            Some(&driver),
            Some(&uniform_avg_grip),
            None,
            300.0,
            30.0,
        );
        assert!(split_map.truncated_by_stop && avg_map.truncated_by_stop);
        assert!(split_map.total_distance_m > avg_map.total_distance_m + 5.0);
    }

    #[test]
    fn sim07_sixty_second_time_limit_distinguishes_truncation_and_returns_none_past_reached() {
        let slow_cond = BoundaryConditionV1 {
            speed_kph: 10.0,
            speed_hold: true,
            ..BoundaryConditionV1::default()
        };
        let vehicle = default_vehicle();
        let slow_map =
            build_distance_time_map(&slow_cond, &vehicle, None, None, None, 300.0, 60.0);

        assert_eq!(
            slow_map.termination,
            DistanceMapTermination::TruncatedByTimeLimit
        );
        assert!(!slow_map.truncated_by_stop);
        assert!(slow_map.truncated_by_time_limit);
        assert!(slow_map.is_truncated());
        assert!((slow_map.total_time_s - 60.0).abs() < 1e-6);
        assert!(slow_map.total_distance_m > 160.0 && slow_map.total_distance_m < 175.0);
        assert!(slow_map.time_at_distance(100.0).is_some());
        assert!(slow_map.time_at_distance(250.0).is_none());

        let fast_cond = BoundaryConditionV1 {
            speed_kph: 30.0,
            ..slow_cond
        };
        let fast_map =
            build_distance_time_map(&fast_cond, &vehicle, None, None, None, 300.0, 60.0);
        assert_eq!(fast_map.termination, DistanceMapTermination::ReachedTarget);
        assert!(!fast_map.is_truncated());
        assert!((fast_map.total_distance_m - 300.0).abs() < 1e-6);
        assert!(fast_map.time_at_distance(300.0).is_some());
        assert!(fast_map.time_at_distance(300.1).is_none());
    }

    #[test]
    fn straight_cruise_holds_speed_while_coast_decelerates_and_bank_cos_reduces_braking() {
        let vehicle = default_vehicle();
        let v0 = 260.0 / 3.6;

        let hold_cond = BoundaryConditionV1 {
            speed_kph: 260.0,
            speed_hold: true,
            ..BoundaryConditionV1::default()
        };
        let hold_map = build_distance_time_map(&hold_cond, &vehicle, None, None, None, 200.0, 20.0);
        assert_eq!(hold_map.termination, DistanceMapTermination::ReachedTarget);
        let (_, v_hold_mid) = hold_map.sample_at_time(hold_map.total_time_s * 0.5);
        assert!(
            (v_hold_mid - v0).abs() < 0.05,
            "expected cruise u0.throttle to hold ~{v0:.2} m/s, got {v_hold_mid:.2} m/s"
        );

        let coast_cond = BoundaryConditionV1 {
            speed_kph: 260.0,
            speed_hold: false,
            ..BoundaryConditionV1::default()
        };
        let coast_map =
            build_distance_time_map(&coast_cond, &vehicle, None, None, None, 200.0, 20.0);
        assert_eq!(coast_map.termination, DistanceMapTermination::ReachedTarget);
        let (_, v_coast_mid) = coast_map.sample_at_time(coast_map.total_time_s * 0.5);
        let v_coast_end = coast_map.velocities.last().copied().unwrap();
        assert!(
            v_coast_mid < v0 - 1.0 && v_coast_end < v_coast_mid,
            "expected coasting deceleration from {v0:.2} m/s, got mid={v_coast_mid:.2} end={v_coast_end:.2}"
        );

        let brake_driver = DriverInputChannelV1 {
            steer_deg: None,
            throttle: None,
            brake: Some(PiecewiseCurveV1::linear(0.0, 1.0, 300.0, 1.0)),
        };
        let flat_cond = BoundaryConditionV1 {
            speed_kph: 144.0,
            bank_deg: 0.0,
            ..BoundaryConditionV1::default()
        };
        let banked_cond = BoundaryConditionV1 {
            speed_kph: 144.0,
            bank_deg: 35.0,
            ..BoundaryConditionV1::default()
        };
        let flat_map = build_distance_time_map(
            &flat_cond,
            &vehicle,
            Some(&brake_driver),
            None,
            None,
            300.0,
            30.0,
        );
        let banked_map = build_distance_time_map(
            &banked_cond,
            &vehicle,
            Some(&brake_driver),
            None,
            None,
            300.0,
            30.0,
        );
        assert!(flat_map.truncated_by_stop && banked_map.truncated_by_stop);
        assert!(
            banked_map.total_distance_m > flat_map.total_distance_m + 3.0,
            "banked cos(bank) must reduce braking normal load: flat={} banked={}",
            flat_map.total_distance_m,
            banked_map.total_distance_m
        );
    }

    #[test]
    fn distance_premapper_none_vs_zero_driver_curves_are_bit_identical() {
        for speed_hold in [false, true] {
            let mut input_none = PhysicsInputV1::default();
            input_none.boundary.speed_kph = 200.0;
            input_none.boundary.speed_hold = speed_hold;
            let flat_road = PiecewiseCurveV1::linear(0.0, 0.0, 500.0, 0.0);
            input_none.excitation = Some(ExcitationFunctionsV1 {
                domain: ExcitationDomain::DistanceX,
                span: 500.0,
                road: Some(RoadHeightChannelV1 {
                    dispatch_mode: Some(WheelDispatchMode::All),
                    corners: [
                        Some(flat_road.clone()),
                        Some(flat_road.clone()),
                        Some(flat_road.clone()),
                        Some(flat_road),
                    ],
                }),
                grip: None,
                aero: None,
                driver: None,
            });

            let mut input_zero = input_none.clone();
            let zero_curve = PiecewiseCurveV1::linear(0.0, 0.0, 500.0, 0.0);
            input_zero.excitation.as_mut().unwrap().driver = Some(DriverInputChannelV1 {
                steer_deg: Some(zero_curve.clone()),
                throttle: Some(zero_curve.clone()),
                brake: Some(zero_curve),
            });

            let map_none =
                build_program_distance_map(&input_none, input_none.excitation.as_ref().unwrap());
            let map_zero =
                build_program_distance_map(&input_zero, input_zero.excitation.as_ref().unwrap());
            assert_eq!(map_none, map_zero);

            let prev_none = evaluate_excitation_preview(&input_none);
            let prev_zero = evaluate_excitation_preview(&input_zero);
            assert_eq!(prev_none, prev_zero);
        }
    }

    #[test]
    fn distance_500m_preview_matches_3d_sim_duration_within_50ms_for_coast_and_cruise() {
        for speed_hold in [false, true] {
            let mut input = PhysicsInputV1::default();
            input.boundary.speed_kph = 200.0;
            input.boundary.speed_hold = speed_hold;
            let neutral_road = PiecewiseCurveV1::linear(0.0, 0.0, 500.0, 0.0);
            input.excitation = Some(ExcitationFunctionsV1 {
                domain: ExcitationDomain::DistanceX,
                span: 500.0,
                road: Some(RoadHeightChannelV1 {
                    dispatch_mode: Some(WheelDispatchMode::All),
                    corners: [
                        Some(neutral_road.clone()),
                        Some(neutral_road.clone()),
                        Some(neutral_road.clone()),
                        Some(neutral_road),
                    ],
                }),
                grip: None,
                aero: None,
                driver: None,
            });

            let preview = evaluate_excitation_preview(&input);
            assert_eq!(preview.termination, DistanceMapTermination::ReachedTarget);
            let target_x = preview.target_distance_m;

            let mut sim = Sim::new(input);
            let mut eval = Evaluation::default();
            let x0 = sim.state.position.x;
            let dt = PREMAPPER_DT;
            let mut crossed_t = None;
            let mut prev_x = 0.0_f64;
            let mut prev_t = 0.0_f64;
            let mut speed_at_t_exc = None;
            let max_steps = ((preview.active_duration_s + 2.0) / dt) as usize;
            for _ in 0..max_steps {
                sim.step_into(dt, &mut eval);
                let cur_x = sim.state.position.x - x0;
                let cur_t = sim.time;
                if speed_at_t_exc.is_none() && cur_t >= preview.active_duration_s - 0.5 * dt {
                    let v = scalar::js_hypot2(sim.state.velocity.x, sim.state.velocity.z);
                    speed_at_t_exc = Some(v * 3.6);
                }
                if crossed_t.is_none() && cur_x >= target_x {
                    let frac = if cur_x > prev_x + 1e-12 {
                        scalar::clamp((target_x - prev_x) / (cur_x - prev_x), 0.0, 1.0)
                    } else {
                        0.0
                    };
                    crossed_t = Some(prev_t + frac * (cur_t - prev_t));
                }
                if crossed_t.is_some() && speed_at_t_exc.is_some() {
                    break;
                }
                prev_x = cur_x;
                prev_t = cur_t;
            }
            let actual_t = crossed_t.expect("3D Sim must cross target distance");
            let actual_v_kph = speed_at_t_exc.expect("3D Sim must reach active_duration_s");
            assert!(
                (preview.active_duration_s - actual_t).abs() < 0.05,
                "speed_hold={speed_hold}: preview_t={:.4}s actual_t={:.4}s diff={:.4}s",
                preview.active_duration_s,
                actual_t,
                (preview.active_duration_s - actual_t).abs()
            );
            assert!(
                (preview.end_speed_kph - actual_v_kph).abs() < 2.0,
                "speed_hold={speed_hold}: preview_v={:.2}kph actual_v={:.2}kph",
                preview.end_speed_kph,
                actual_v_kph
            );
        }
    }

    #[test]
    fn excitation_preview_covers_time_domain_throttle_brake_and_60s_cutoff() {
        let mut launch_input = PhysicsInputV1::default();
        launch_input.boundary.speed_kph = 0.0;
        launch_input.excitation = Some(ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 2.0,
            road: None,
            grip: None,
            aero: None,
            driver: Some(DriverInputChannelV1 {
                steer_deg: None,
                throttle: Some(PiecewiseCurveV1::linear(0.0, 0.8, 2.0, 0.8)),
                brake: None,
            }),
        });
        let launch_prev = evaluate_excitation_preview(&launch_input);
        assert_eq!(launch_prev.domain, ExcitationDomain::TimeT);
        assert_eq!(launch_prev.termination, DistanceMapTermination::ReachedTarget);
        assert!((launch_prev.active_duration_s - 2.0).abs() < 1e-9);
        assert!((launch_prev.max_decay_tail_s - 5.0).abs() < 1e-9);
        assert!((launch_prev.max_estimated_duration_s - 7.0).abs() < 1e-9);
        assert!(launch_prev.end_speed_kph > 60.0);
        assert!(launch_prev.reached_distance_m > 15.0);
        assert!(launch_prev.rear_delay_at_start_s.is_none());

        let mut slow_input = PhysicsInputV1::default();
        slow_input.boundary.speed_kph = 10.0;
        slow_input.boundary.speed_hold = true;
        slow_input.excitation = Some(ExcitationFunctionsV1 {
            domain: ExcitationDomain::DistanceX,
            span: 300.0,
            road: None,
            grip: None,
            aero: None,
            driver: None,
        });
        let slow_prev = evaluate_excitation_preview(&slow_input);
        assert_eq!(
            slow_prev.termination,
            DistanceMapTermination::TruncatedByTimeLimit
        );
        assert!(slow_prev.truncated_by_time_limit);
        assert!(!slow_prev.truncated_by_stop);
        assert!((slow_prev.active_duration_s - 60.0).abs() < 1e-6);
        assert!((slow_prev.max_decay_tail_s - 0.0).abs() < 1e-9);
        assert!(slow_prev.uncovered_span_start_m.is_some());
        assert!(slow_prev.samples.len() <= PREVIEW_MAX_SAMPLES);

        let mut brake_input = PhysicsInputV1::default();
        brake_input.boundary.speed_kph = 144.0;
        brake_input.boundary.speed_hold = false;
        brake_input.excitation = Some(ExcitationFunctionsV1 {
            domain: ExcitationDomain::DistanceX,
            span: 300.0,
            road: None,
            grip: None,
            aero: None,
            driver: Some(DriverInputChannelV1 {
                steer_deg: None,
                throttle: None,
                brake: Some(PiecewiseCurveV1::linear(0.0, 1.0, 300.0, 1.0)),
            }),
        });
        let brake_prev = evaluate_excitation_preview(&brake_input);
        assert_eq!(brake_prev.termination, DistanceMapTermination::TruncatedByStop);
        assert!(brake_prev.truncated_by_stop);
        assert!(brake_prev.stop_distance_m.is_some());
        assert!(brake_prev.stop_time_s.is_some());
        assert_eq!(brake_prev.end_speed_kph, 0.0);
        assert!(brake_prev.rear_delay_at_start_s.is_some());
    }

    #[cfg(feature = "wire")]
    #[test]
    fn distance_500m_preview_matches_solve_episode_bundle_and_json_errors() {
        use crate::episode::{parse_episode_solve_request_lite, solve_episode_bundle};
        use crate::frame_pack::FRAME_PAIR_SCALAR_COUNT;

        for (speed_hold, driver_mode) in [
            (false, "open_loop_hold"),
            (true, "open_loop_hold"),
            (false, "f1_benchmark"),
            (true, "f1_benchmark"),
        ] {
            let input_json = format!(
                r#"{{
                  "boundary": {{
                    "speedKph": 200.0,
                    "targetLatG": 0.0,
                    "slopeDeg": 0.0,
                    "bankDeg": 0.0,
                    "surfaceGrip": 1.75,
                    "speedHold": {speed_hold}
                  }},
                  "driver": {{
                    "mode": "{driver_mode}",
                    "params": {{
                      "previewTimeS": 0.25,
                      "yawDampingRatio": 0.85,
                      "actuatorLagS": 0.025,
                      "maxSteerRateDegS": 800.0,
                      "speedTimeConstantS": 0.60
                    }}
                  }},
                  "excitation": {{
                    "domain": "distance_x",
                    "span": 500.0,
                    "road": {{
                      "dispatchMode": "all",
                      "corners": [
                        {{ "keyframes": [{{ "x": 0.0, "y": 0.0 }}, {{ "x": 500.0, "y": 0.0 }}], "segments": [{{ "kind": "linear" }}], "clampOutside": false }},
                        {{ "keyframes": [{{ "x": 0.0, "y": 0.0 }}, {{ "x": 500.0, "y": 0.0 }}], "segments": [{{ "kind": "linear" }}], "clampOutside": false }},
                        {{ "keyframes": [{{ "x": 0.0, "y": 0.0 }}, {{ "x": 500.0, "y": 0.0 }}], "segments": [{{ "kind": "linear" }}], "clampOutside": false }},
                        {{ "keyframes": [{{ "x": 0.0, "y": 0.0 }}, {{ "x": 500.0, "y": 0.0 }}], "segments": [{{ "kind": "linear" }}], "clampOutside": false }}
                      ]
                    }},
                    "grip": null,
                    "aero": null,
                    "driver": null
                  }}
                }}"#
            );
            let preview_json = evaluate_excitation_preview_from_json(&input_json).unwrap();
            let preview_val = json_lite::parse(&preview_json).unwrap();
            let preview_obj = preview_val.as_object().unwrap();
            let preview_t_exc = obj_get(preview_obj, "activeDurationS")
                .unwrap()
                .as_f64()
                .unwrap();
            let target_dist = obj_get(preview_obj, "targetDistanceM")
                .unwrap()
                .as_f64()
                .unwrap();
            let preview_end_kph = obj_get(preview_obj, "endSpeedKph")
                .unwrap()
                .as_f64()
                .unwrap();

            let ep_json = format!(
                r#"{{
                  "episodeEpoch": 1,
                  "tracks": [{{ "id": "main", "label": "Main", "vehicle": {{}}, "setup": {{}} }}],
                  "boundary": {{
                    "speedKph": 200.0,
                    "targetLatG": 0.0,
                    "slopeDeg": 0.0,
                    "bankDeg": 0.0,
                    "surfaceGrip": 1.75,
                    "speedHold": {speed_hold}
                  }},
                  "driver": {{
                    "mode": "{driver_mode}",
                    "params": {{
                      "previewTimeS": 0.25,
                      "yawDampingRatio": 0.85,
                      "actuatorLagS": 0.025,
                      "maxSteerRateDegS": 800.0,
                      "speedTimeConstantS": 0.60
                    }}
                  }},
                  "excitation": {{
                    "domain": "distance_x",
                    "span": 500.0,
                    "road": {{
                      "dispatchMode": "all",
                      "corners": [
                        {{ "keyframes": [{{ "x": 0.0, "y": 0.0 }}, {{ "x": 500.0, "y": 0.0 }}], "segments": [{{ "kind": "linear" }}], "clampOutside": false }},
                        {{ "keyframes": [{{ "x": 0.0, "y": 0.0 }}, {{ "x": 500.0, "y": 0.0 }}], "segments": [{{ "kind": "linear" }}], "clampOutside": false }},
                        {{ "keyframes": [{{ "x": 0.0, "y": 0.0 }}, {{ "x": 500.0, "y": 0.0 }}], "segments": [{{ "kind": "linear" }}], "clampOutside": false }},
                        {{ "keyframes": [{{ "x": 0.0, "y": 0.0 }}, {{ "x": 500.0, "y": 0.0 }}], "segments": [{{ "kind": "linear" }}], "clampOutside": false }}
                      ]
                    }},
                    "grip": null,
                    "aero": null,
                    "driver": null
                  }},
                  "stepHz": 500,
                  "seed": 0
                }}"#
            );
            let ep_val = json_lite::parse(&ep_json).unwrap();
            let ep_req = parse_episode_solve_request_lite(&ep_val).unwrap();
            let bundle = solve_episode_bundle(&ep_req).unwrap();
            let track = &bundle.tracks[0];
            assert!(
                (preview_t_exc - track.active_excitation_duration_s).abs() < 1e-9,
                "single-source active_excitation_duration_s must match exactly"
            );

            let x0 = track.frames_f64[5];
            let mut crossed_t = None;
            let mut v_at_exc = None;
            for i in 1..track.sample_count {
                let prev_base = (i - 1) * FRAME_PAIR_SCALAR_COUNT;
                let cur_base = i * FRAME_PAIR_SCALAR_COUNT;
                let t0 = track.frames_f64[prev_base + 1];
                let t1 = track.frames_f64[cur_base + 1];
                let d0 = track.frames_f64[prev_base + 5] - x0;
                let d1 = track.frames_f64[cur_base + 5] - x0;
                if v_at_exc.is_none() && t1 >= preview_t_exc {
                    let vx = track.frames_f64[cur_base + 12];
                    let vz = track.frames_f64[cur_base + 14];
                    v_at_exc = Some(scalar::js_hypot2(vx, vz) * 3.6);
                }
                if crossed_t.is_none() && d1 >= target_dist {
                    let frac = if d1 > d0 + 1e-12 {
                        scalar::clamp((target_dist - d0) / (d1 - d0), 0.0, 1.0)
                    } else {
                        0.0
                    };
                    crossed_t = Some(t0 + frac * (t1 - t0));
                }
            }
            let actual_t = crossed_t.expect("episode track must cross 500m + wheelbase");
            let actual_v = v_at_exc.expect("episode track must cover preview_t_exc");
            assert!(
                (preview_t_exc - actual_t).abs() < 0.05,
                "speed_hold={speed_hold} driver={driver_mode}: preview_t={preview_t_exc:.4}s actual_t={actual_t:.4}s"
            );
            assert!(
                (preview_end_kph - actual_v).abs() < 2.0,
                "speed_hold={speed_hold} driver={driver_mode}: preview_v={preview_end_kph:.2}kph actual_v={actual_v:.2}kph"
            );
        }

        let err_syntax = evaluate_excitation_preview_from_json("{bad").unwrap_err();
        assert_eq!(err_syntax.code, "E_BAD_MESSAGE");
        let err_array = evaluate_excitation_preview_from_json("[]").unwrap_err();
        assert_eq!(err_array.code, "E_BAD_MESSAGE");
        let err_unknown = evaluate_excitation_preview_from_json(r#"{"bogus":1}"#).unwrap_err();
        assert_eq!(err_unknown.code, "E_BAD_CONFIG");
        let err_wrap_unknown =
            evaluate_excitation_preview_from_json(r#"{"input":{},"extra":1}"#).unwrap_err();
        assert_eq!(err_wrap_unknown.code, "E_BAD_CONFIG");
        let err_proto =
            evaluate_excitation_preview_from_json(r#"{"__proto__":{}}"#).unwrap_err();
        assert_eq!(err_proto.code, "E_BAD_CONFIG");
    }

    #[test]
    fn empty_road_and_grip_channels_do_not_extend_map_by_wheelbase() {
        let mut input = PhysicsInputV1::default();
        input.boundary.speed_kph = 144.0;
        input.boundary.speed_hold = true;
        let program = ExcitationFunctionsV1 {
            domain: ExcitationDomain::DistanceX,
            span: 50.0,
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::All),
                corners: [None, None, None, None],
            }),
            grip: Some(DecoupledGripChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::All),
                corners: [None, None, None, None],
            }),
            aero: None,
            driver: None,
        };
        let map = build_program_distance_map(&input, &program);
        assert_eq!(map.termination, DistanceMapTermination::ReachedTarget);
        assert!((map.target_distance_m - 50.0).abs() < 1e-9);
        assert!((map.total_distance_m - 50.0).abs() < 1e-6);

        let direct = build_distance_time_map(
            &input.boundary,
            &default_vehicle(),
            None,
            program.grip.as_ref(),
            None,
            50.0,
            20.0,
        );
        assert!((direct.target_distance_m - 50.0).abs() < 1e-9);
    }

    #[test]
    fn speed_hold_cruise_heavy_braking_cuts_trim_throttle_and_stops() {
        let vehicle = default_vehicle();
        let driver = DriverInputChannelV1 {
            steer_deg: None,
            throttle: None,
            brake: Some(PiecewiseCurveV1::linear(0.0, 0.85, 300.0, 0.85)),
        };
        let hold_cond = BoundaryConditionV1 {
            speed_kph: 200.0,
            speed_hold: true,
            ..BoundaryConditionV1::default()
        };
        let coast_cond = BoundaryConditionV1 {
            speed_kph: 200.0,
            speed_hold: false,
            ..BoundaryConditionV1::default()
        };
        let hold_map =
            build_distance_time_map(&hold_cond, &vehicle, Some(&driver), None, None, 300.0, 20.0);
        let coast_map =
            build_distance_time_map(&coast_cond, &vehicle, Some(&driver), None, None, 300.0, 20.0);
        assert!(hold_map.truncated_by_stop);
        assert!(coast_map.truncated_by_stop);
        assert_eq!(
            hold_map.total_distance_m.to_bits(),
            coast_map.total_distance_m.to_bits()
        );
    }
}
