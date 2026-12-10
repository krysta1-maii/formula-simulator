extern crate alloc;

use alloc::vec::Vec;
use fs01_math::{scalar, Scalar};

use crate::{
    aero::{self, AeroConfig},
    config::{
        BoundaryConditionV1, PhysicsInputV1, TireCompound, AERO_BALANCE_PCT_CLAMP,
        DEFAULT_SURFACE_GRIP, DEG, EFFECTIVE_ZERO_SPEED_KPH, GRAVITY, MIN_SURFACE_GRIP,
    },
    curve::{
        AeroDisturbanceChannelV1, DecoupledGripChannelV1, DriverInputChannelV1,
        ExcitationFunctionsV1, RoadHeightChannelV1, CL_SCALE_MAX, CL_SCALE_MIN, COP_DELTA_PCT_MAX,
        COP_DELTA_PCT_MIN, GRIP_SCALE_MAX, GRIP_SCALE_MIN, ROAD_MM_MAX, ROAD_MM_MIN,
    },
    driveline::{DRIVELINE_POWER_KNEE_RAD, DRIVELINE_ROLL_RESIST},
    suspension::derive_vehicle_dimensions_with_setup,
    tire,
};

pub const PREMAPPER_DT: Scalar = 1.0 / 500.0;
const TABLE_STRIDE: usize = 5;
pub const PREMAPPER_MAX_DURATION_S: Scalar = 60.0;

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
        grip.is_some(),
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
    let v0 = effective_initial_speed_kph(boundary) / 3.6;
    let speed_hold_enabled = effective_speed_hold(boundary);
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

    let has_driver_throttle = driver.and_then(|d| d.throttle.as_ref()).is_some();
    let has_driver_brake = driver.and_then(|d| d.brake.as_ref()).is_some();
    let trim_throttle = if v0 > EFFECTIVE_ZERO_SPEED_KPH / 3.6
        && slope_rad.abs() <= 1e-6
        && bank_rad.abs() <= 1e-6
    {
        let q_bar0 = 0.5 * vehicle.aero.rho * v0 * v0;
        let downforce0 = q_bar0 * vehicle.aero.cl_a;
        let drag0 = q_bar0 * vehicle.aero.cd_a;
        let f_roll0 = if v0 > 0.05 {
            DRIVELINE_ROLL_RESIST * (static_normal_total + downforce0)
        } else {
            0.0
        };
        let omega0 = v0 / vehicle.wheel_radius;
        let power_factor0 = if omega0 > DRIVELINE_POWER_KNEE_RAD {
            DRIVELINE_POWER_KNEE_RAD / omega0
        } else {
            1.0
        };
        let max_drive_force0 = (vehicle.max_drive_torque * power_factor0) / vehicle.wheel_radius;
        if max_drive_force0 > 1.0 {
            scalar::clamp((drag0 + f_roll0) / max_drive_force0, 0.0, 1.0)
        } else {
            0.0
        }
    } else {
        0.0
    };

    let mut times = Vec::with_capacity(512);
    let mut positions = Vec::with_capacity(512);
    let mut velocities = Vec::with_capacity(512);
    times.push(0.0);
    positions.push(0.0);
    velocities.push(v0);

    let mut t = 0.0_f64;
    let mut x = 0.0_f64;
    let mut v = v0;
    let mut prev_accel = 0.0_f64;
    let mut reached_target = false;
    let mut truncated_by_stop = false;
    let max_steps = (max_t / PREMAPPER_DT + 0.5) as usize;

    for step in 1..=max_steps {
        let throttle_cmd = driver
            .and_then(|d| d.throttle.as_ref())
            .map_or(0.0, |c| c.evaluate_clamped(x, 0.0, 1.0).y);
        let brake_cmd = driver
            .and_then(|d| d.brake.as_ref())
            .map_or(0.0, |c| c.evaluate_clamped(x, 0.0, 1.0).y);
        let grip_scales = eval_grip_at_x(grip, x, vehicle.wheelbase);
        let cl_scale = aero_dist
            .and_then(|a| a.cl_scale.as_ref())
            .map_or(1.0, |c| {
                c.evaluate_clamped_with_default(x, CL_SCALE_MIN, CL_SCALE_MAX, 1.0)
                    .y
            });
        let cop_delta_pct = aero_dist
            .and_then(|a| a.cop_delta_pct.as_ref())
            .map_or(0.0, |c| {
                c.evaluate_clamped(x, COP_DELTA_PCT_MIN, COP_DELTA_PCT_MAX).y
            });

        let q_bar = 0.5 * vehicle.aero.rho * v * v;
        let downforce = q_bar * vehicle.aero.cl_a * cl_scale;
        let drag = q_bar * vehicle.aero.cd_a;
        let aero_front_share = scalar::clamp(
            vehicle.aero.aero_balance_pct + cop_delta_pct,
            AERO_BALANCE_PCT_CLAMP.0,
            AERO_BALANCE_PCT_CLAMP.1,
        ) / 100.0;
        let aero_rear_share = 1.0 - aero_front_share;

        let n_front_base =
            scalar::js_max(0.0, static_normal_total * front_weight_share + downforce * aero_front_share);
        let n_rear_base =
            scalar::js_max(0.0, static_normal_total * rear_weight_share + downforce * aero_rear_share);

        let f_norm_total = static_normal_total + downforce;
        let f_roll = if v > 0.05 {
            DRIVELINE_ROLL_RESIST * f_norm_total
        } else {
            0.0
        };

        let omega_est = v / vehicle.wheel_radius;
        let power_factor = if omega_est > DRIVELINE_POWER_KNEE_RAD {
            DRIVELINE_POWER_KNEE_RAD / omega_est
        } else {
            1.0
        };
        let max_drive_force = (vehicle.max_drive_torque * power_factor) / vehicle.wheel_radius;

        let use_trim = !has_driver_throttle
            && !has_driver_brake
            && trim_throttle > 0.0
            && brake_cmd <= 1e-3;
        let mut throttle_eff = if has_driver_throttle {
            throttle_cmd
        } else if use_trim {
            trim_throttle
        } else {
            0.0
        };
        if speed_hold_enabled && brake_cmd <= 1e-3 && v0 > 1.0 && max_drive_force > 1.0 {
            let f_trim = scalar::js_max(0.0, drag + f_roll - f_grav_x);
            let f_corr = vehicle.mass * 2.0 * (v0 - v);
            let throttle_hold = scalar::clamp((f_trim + f_corr) / max_drive_force, 0.0, 1.0);
            throttle_eff = scalar::js_max(throttle_eff, throttle_hold);
        }

        let f_drive_req = throttle_eff * max_drive_force;
        let f_brake_req_total = (brake_cmd * vehicle.max_brake_torque) / vehicle.wheel_radius;
        let f_req_f = f_brake_req_total * front_brake_share;
        let f_req_r = f_brake_req_total * rear_brake_share;

        let mut accel = prev_accel;
        for _ in 0..2 {
            let delta_n_rear = scalar::clamp(
                ((vehicle.mass * accel - f_grav_x) * cg_h_eff) / wheelbase_eff,
                -n_rear_base,
                n_front_base,
            );
            let n_front_each = scalar::js_max(0.0, 0.5 * (n_front_base - delta_n_rear));
            let n_rear_each = scalar::js_max(0.0, 0.5 * (n_rear_base + delta_n_rear));
            let normals = [n_front_each, n_front_each, n_rear_each, n_rear_each];

            let mut peak = [0.0_f64; 4];
            for i in 0..4 {
                let width = if i < 2 {
                    vehicle.tire_width_f
                } else {
                    vehicle.tire_width_r
                };
                peak[i] = tire::peak_force(
                    normals[i],
                    surface_grip * grip_scales[i],
                    vehicle.tire_compound,
                    width,
                );
            }
            let f_peak_rear = peak[2] + peak[3];
            let f_drive = scalar::js_min(f_drive_req, f_peak_rear);
            let f_brake_f =
                scalar::js_min(0.5 * f_req_f, peak[0]) + scalar::js_min(0.5 * f_req_f, peak[1]);
            let f_brake_r =
                scalar::js_min(0.5 * f_req_r, peak[2]) + scalar::js_min(0.5 * f_req_r, peak[3]);
            let f_brake = f_brake_f + f_brake_r;

            let f_net = f_drive + f_grav_x - drag - f_brake - f_roll;
            accel = f_net / vehicle.mass;
        }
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
    let extend_for_rear_axle = program.road.is_some() || program.grip.is_some();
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::curve::{
        CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1, ExcitationDomain, PiecewiseCurveV1,
        WheelDispatchMode,
    };
    use alloc::vec;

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
    fn high_speed_cruise_without_speed_hold_uses_trim_throttle_and_bank_cos_reduces_braking() {
        let cruise_cond = BoundaryConditionV1 {
            speed_kph: 260.0,
            speed_hold: false,
            ..BoundaryConditionV1::default()
        };
        let vehicle = default_vehicle();
        let cruise_map =
            build_distance_time_map(&cruise_cond, &vehicle, None, None, None, 200.0, 20.0);
        assert_eq!(cruise_map.termination, DistanceMapTermination::ReachedTarget);
        let v0 = 260.0 / 3.6;
        let (_, v_mid) = cruise_map.sample_at_time(cruise_map.total_time_s * 0.5);
        assert!(
            (v_mid - v0).abs() < 0.5,
            "expected cruise trim_throttle to hold ~{v0:.2} m/s, got {v_mid:.2} m/s"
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
}
