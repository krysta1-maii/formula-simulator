use fs01_math::{scalar, Quat, Scalar};

use crate::{
    config::{DEG, RAD},
    driveline::DRIVELINE_POWER_KNEE_RAD,
    dynamics::{rotate, Sim, StepOverride, SweepStepScratch},
    suspension::{self, SUSP_RACK_SCAN_RANGE},
    telemetry::DriverTelemetrySample,
    trim::{ActuatorCommand, InitialOperatingMode},
};

pub const DRIVER_PREVIEW_TIME_MIN_S: Scalar = 0.05;
pub const DRIVER_PREVIEW_TIME_MAX_S: Scalar = 1.50;
pub const DRIVER_PREVIEW_TIME_DEFAULT_S: Scalar = 0.25;

pub const DRIVER_YAW_DAMPING_MIN: Scalar = 0.20;
pub const DRIVER_YAW_DAMPING_MAX: Scalar = 2.50;
pub const DRIVER_YAW_DAMPING_DEFAULT: Scalar = 0.85;

pub const DRIVER_ACTUATOR_LAG_MIN_S: Scalar = 0.005;
pub const DRIVER_ACTUATOR_LAG_MAX_S: Scalar = 0.300;
pub const DRIVER_ACTUATOR_LAG_DEFAULT_S: Scalar = 0.025;

pub const DRIVER_MAX_STEER_RATE_MIN_DEG_S: Scalar = 120.0;
pub const DRIVER_MAX_STEER_RATE_MAX_DEG_S: Scalar = 1800.0;
pub const DRIVER_MAX_STEER_RATE_DEFAULT_DEG_S: Scalar = 800.0;

pub const DRIVER_SPEED_TIME_CONSTANT_MIN_S: Scalar = 0.15;
pub const DRIVER_SPEED_TIME_CONSTANT_MAX_S: Scalar = 4.00;
pub const DRIVER_SPEED_TIME_CONSTANT_DEFAULT_S: Scalar = 0.60;

pub const DRIVER_STEERING_WHEEL_RATIO: Scalar = 10.0;

const REAR_SLIP_LIFT_START_RAD: Scalar = 4.0 * DEG;
const REAR_SLIP_LIFT_FULL_RAD: Scalar = 14.0 * DEG;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum DriverRegulatorMode {
    OpenLoopHold,
    F1Benchmark,
    Custom(DriverRegulatorParams),
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct DriverRegulatorParams {
    pub preview_time_s: Scalar,
    pub yaw_damping_ratio: Scalar,
    pub actuator_lag_s: Scalar,
    pub max_steer_rate_deg_s: Scalar,
    pub speed_time_constant_s: Scalar,
}

impl DriverRegulatorParams {
    #[must_use]
    pub const fn f1_benchmark() -> Self {
        Self {
            preview_time_s: DRIVER_PREVIEW_TIME_DEFAULT_S,
            yaw_damping_ratio: DRIVER_YAW_DAMPING_DEFAULT,
            actuator_lag_s: DRIVER_ACTUATOR_LAG_DEFAULT_S,
            max_steer_rate_deg_s: DRIVER_MAX_STEER_RATE_DEFAULT_DEG_S,
            speed_time_constant_s: DRIVER_SPEED_TIME_CONSTANT_DEFAULT_S,
        }
    }

    #[must_use]
    pub fn is_valid(&self) -> bool {
        self.preview_time_s.is_finite()
            && (DRIVER_PREVIEW_TIME_MIN_S..=DRIVER_PREVIEW_TIME_MAX_S)
                .contains(&self.preview_time_s)
            && self.yaw_damping_ratio.is_finite()
            && (DRIVER_YAW_DAMPING_MIN..=DRIVER_YAW_DAMPING_MAX).contains(&self.yaw_damping_ratio)
            && self.actuator_lag_s.is_finite()
            && (DRIVER_ACTUATOR_LAG_MIN_S..=DRIVER_ACTUATOR_LAG_MAX_S)
                .contains(&self.actuator_lag_s)
            && self.max_steer_rate_deg_s.is_finite()
            && (DRIVER_MAX_STEER_RATE_MIN_DEG_S..=DRIVER_MAX_STEER_RATE_MAX_DEG_S)
                .contains(&self.max_steer_rate_deg_s)
            && self.speed_time_constant_s.is_finite()
            && (DRIVER_SPEED_TIME_CONSTANT_MIN_S..=DRIVER_SPEED_TIME_CONSTANT_MAX_S)
                .contains(&self.speed_time_constant_s)
    }

    #[must_use]
    pub fn clamped(self) -> Self {
        let clamp_or = |v: Scalar, lo: Scalar, hi: Scalar, fallback: Scalar| -> Scalar {
            if v.is_finite() {
                scalar::clamp(v, lo, hi)
            } else {
                fallback
            }
        };
        Self {
            preview_time_s: clamp_or(
                self.preview_time_s,
                DRIVER_PREVIEW_TIME_MIN_S,
                DRIVER_PREVIEW_TIME_MAX_S,
                DRIVER_PREVIEW_TIME_DEFAULT_S,
            ),
            yaw_damping_ratio: clamp_or(
                self.yaw_damping_ratio,
                DRIVER_YAW_DAMPING_MIN,
                DRIVER_YAW_DAMPING_MAX,
                DRIVER_YAW_DAMPING_DEFAULT,
            ),
            actuator_lag_s: clamp_or(
                self.actuator_lag_s,
                DRIVER_ACTUATOR_LAG_MIN_S,
                DRIVER_ACTUATOR_LAG_MAX_S,
                DRIVER_ACTUATOR_LAG_DEFAULT_S,
            ),
            max_steer_rate_deg_s: clamp_or(
                self.max_steer_rate_deg_s,
                DRIVER_MAX_STEER_RATE_MIN_DEG_S,
                DRIVER_MAX_STEER_RATE_MAX_DEG_S,
                DRIVER_MAX_STEER_RATE_DEFAULT_DEG_S,
            ),
            speed_time_constant_s: clamp_or(
                self.speed_time_constant_s,
                DRIVER_SPEED_TIME_CONSTANT_MIN_S,
                DRIVER_SPEED_TIME_CONSTANT_MAX_S,
                DRIVER_SPEED_TIME_CONSTANT_DEFAULT_S,
            ),
        }
    }
}

impl Default for DriverRegulatorParams {
    fn default() -> Self {
        Self::f1_benchmark()
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DriverRegulatorState {
    pub rack_shift_m: Scalar,
    pub pedal_cmd: Scalar,
    pub passive_lateral_drift_m: Scalar,
}

impl Default for DriverRegulatorState {
    fn default() -> Self {
        Self {
            rack_shift_m: 0.0,
            pedal_cmd: 0.0,
            passive_lateral_drift_m: 0.0,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct DriverExogenousDelta {
    pub steer_deg: Scalar,
    pub throttle: Scalar,
    pub brake: Scalar,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct DriverStepOutput {
    pub actuator: ActuatorCommand,
    pub steer_applied_deg: Scalar,
    pub steer_correction_deg: Scalar,
    pub pedal_correction: Scalar,
    pub passive_lateral_drift_m: Scalar,
}

#[inline]
fn canonical_zero(v: Scalar) -> Scalar {
    if v == 0.0 || !v.is_finite() {
        0.0
    } else {
        v
    }
}

#[inline]
fn wrap_pi(mut angle: Scalar) -> Scalar {
    let two_pi = 2.0 * scalar::PI;
    while angle > scalar::PI {
        angle -= two_pi;
    }
    while angle <= -scalar::PI {
        angle += two_pi;
    }
    angle
}

#[inline]
fn body_planar_axes(q: Quat) -> ([Scalar; 2], [Scalar; 2]) {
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
    ([fwd_x, fwd_z], [-fwd_z, fwd_x])
}

#[derive(Clone, Copy, Debug)]
pub struct DriverRegulator {
    mode: DriverRegulatorMode,
    params: DriverRegulatorParams,
    state: DriverRegulatorState,
    u0: ActuatorCommand,
    base_steer_deg: Scalar,
    v_star: Scalar,
    kappa_star: Scalar,
    r_star: Scalar,
    beta0: Scalar,
    yaw_rate_per_rack: Scalar,
    rack_slope: Scalar,
    mass: Scalar,
    wheel_radius: Scalar,
    max_drive_torque: Scalar,
    max_brake_torque: Scalar,
    hold_speed_target: bool,
    heading_error_rad: Scalar,
    prev_vx: Scalar,
    prev_vz: Scalar,
    prev_speed: Scalar,
    last_chi_dot: Scalar,
    has_prev_vel: bool,
    last_steer_correction_deg: Scalar,
    last_pedal_correction: Scalar,
    last_actuator: ActuatorCommand,
}

impl DriverRegulator {
    #[must_use]
    pub fn from_sim(sim: &Sim, mode: DriverRegulatorMode) -> Self {
        let params = match mode {
            DriverRegulatorMode::OpenLoopHold | DriverRegulatorMode::F1Benchmark => {
                DriverRegulatorParams::f1_benchmark()
            }
            DriverRegulatorMode::Custom(p) => p.clamped(),
        };
        let boundary = sim.reference.input.boundary.normalized();
        let op_mode = InitialOperatingMode::from_boundary(&boundary);
        let hold_speed_target = matches!(
            op_mode,
            InitialOperatingMode::FlatSteadyCorner { .. }
                | InitialOperatingMode::Straight {
                    hold_cruise_pedal: true,
                    ..
                }
        );
        let u0 = ActuatorCommand {
            rack_shift_m: canonical_zero(sim.u0.rack_shift_m),
            throttle: scalar::clamp(canonical_zero(sim.u0.throttle), 0.0, 1.0),
            brake: scalar::clamp(canonical_zero(sim.u0.brake), 0.0, 1.0),
        };
        let base_steer_deg = canonical_zero(sim.base_steer_deg);
        let rack_slope = sim
            .rack_slope
            .filter(|v| v.is_finite() && v.abs() > 0.03 && v.abs() < 0.35)
            .unwrap_or_else(|| suspension::nominal_rack_slope(&sim.reference.suspension.corners));
        let wheelbase = if sim.reference.dims.l.is_finite() && sim.reference.dims.l > 0.5 {
            sim.reference.dims.l
        } else {
            3.4
        };
        let (v_star, kappa_star, beta0, raw_yaw_gain) = if let Some(eq) = sim.equilibrium {
            (
                if eq.speed_ms.is_finite() && eq.speed_ms > 0.0 {
                    eq.speed_ms
                } else {
                    0.0
                },
                canonical_zero(eq.curvature_inv_m),
                canonical_zero(eq.x0.beta_rad),
                eq.yaw_rate_per_rack_rad_s_m,
            )
        } else {
            let v = scalar::js_hypot2(sim.state.velocity.x, sim.state.velocity.z);
            (canonical_zero(v), 0.0, 0.0, 0.0)
        };
        let r_star = kappa_star * v_star;
        let sign_kr = if rack_slope >= 0.0 { 1.0 } else { -1.0 };
        let v_gain = scalar::js_max(v_star, 10.0);
        let kr_nom_abs = scalar::js_max(
            5.0,
            v_gain / scalar::js_max(wheelbase * rack_slope.abs(), 1e-4),
        );
        let yaw_rate_per_rack = if raw_yaw_gain.is_finite() && raw_yaw_gain * sign_kr > 0.0 {
            sign_kr
                * scalar::clamp(
                    raw_yaw_gain.abs(),
                    scalar::js_max(5.0, 0.30 * kr_nom_abs),
                    3.0 * kr_nom_abs,
                )
        } else {
            sign_kr * kr_nom_abs
        };
        let mass = if sim.reference.mass.is_finite() && sim.reference.mass > 50.0 {
            sim.reference.mass
        } else {
            798.0
        };
        let wheel_radius = if sim.reference.dims.r.is_finite() && sim.reference.dims.r > 0.05 {
            sim.reference.dims.r
        } else {
            0.355
        };
        let max_drive_torque = if sim.reference.input.vehicle.max_drive_torque.is_finite()
            && sim.reference.input.vehicle.max_drive_torque > 100.0
        {
            sim.reference.input.vehicle.max_drive_torque
        } else {
            4200.0
        };
        let max_brake_torque = if sim.reference.input.vehicle.max_brake_torque.is_finite()
            && sim.reference.input.vehicle.max_brake_torque > 100.0
        {
            sim.reference.input.vehicle.max_brake_torque
        } else {
            14000.0
        };
        let vx0 = canonical_zero(sim.state.velocity.x);
        let vz0 = canonical_zero(sim.state.velocity.z);
        let speed0 = scalar::js_hypot2(vx0, vz0);
        let pedal0 = u0.throttle - u0.brake;
        Self {
            mode,
            params,
            state: DriverRegulatorState {
                rack_shift_m: u0.rack_shift_m,
                pedal_cmd: pedal0,
                passive_lateral_drift_m: 0.0,
            },
            u0,
            base_steer_deg,
            v_star,
            kappa_star,
            r_star,
            beta0,
            yaw_rate_per_rack,
            rack_slope,
            mass,
            wheel_radius,
            max_drive_torque,
            max_brake_torque,
            hold_speed_target,
            heading_error_rad: 0.0,
            prev_vx: vx0,
            prev_vz: vz0,
            prev_speed: speed0,
            last_chi_dot: r_star,
            has_prev_vel: false,
            last_steer_correction_deg: 0.0,
            last_pedal_correction: 0.0,
            last_actuator: u0,
        }
    }

    #[must_use]
    pub const fn mode(&self) -> DriverRegulatorMode {
        self.mode
    }

    #[must_use]
    pub const fn is_open_loop(&self) -> bool {
        matches!(self.mode, DriverRegulatorMode::OpenLoopHold)
    }

    #[must_use]
    pub const fn state(&self) -> DriverRegulatorState {
        self.state
    }

    #[must_use]
    pub const fn last_actuator(&self) -> ActuatorCommand {
        self.last_actuator
    }

    #[must_use]
    pub const fn telemetry_sample(&self) -> DriverTelemetrySample {
        DriverTelemetrySample {
            steer_correction_deg: self.last_steer_correction_deg,
            pedal_correction: self.last_pedal_correction,
            passive_lateral_drift_m: self.state.passive_lateral_drift_m,
        }
    }

    #[must_use]
    pub fn sample_exogenous_delta(sim: &Sim) -> DriverExogenousDelta {
        let prog_sample = sim
            .program
            .as_ref()
            .map(|runtime| runtime.evaluate(sim.time, sim.reference.dims.l));
        let steer_deg = canonical_zero(
            prog_sample
                .and_then(|ps| ps.steer_deg)
                .unwrap_or(sim.manual_steer_deg),
        );
        let throttle = canonical_zero(
            prog_sample
                .and_then(|ps| ps.throttle)
                .unwrap_or(0.0)
                + canonical_zero(sim.driver_input.throttle),
        );
        let brake = canonical_zero(
            prog_sample
                .and_then(|ps| ps.brake)
                .unwrap_or(0.0)
                + canonical_zero(sim.driver_input.brake),
        );
        DriverExogenousDelta {
            steer_deg,
            throttle,
            brake,
        }
    }

    #[inline]
    pub fn compute_command(
        &mut self,
        sim: &Sim,
        delta_u: DriverExogenousDelta,
        dt: Scalar,
    ) -> DriverStepOutput {
        let exc_steer_deg = scalar::clamp(canonical_zero(delta_u.steer_deg), -18.0, 18.0);
        let exc_throttle = canonical_zero(delta_u.throttle);
        let exc_brake = canonical_zero(delta_u.brake);
        let delta_rack_exc = exc_steer_deg * DEG * self.rack_slope;
        let open_rack = scalar::clamp(
            self.u0.rack_shift_m + delta_rack_exc,
            -SUSP_RACK_SCAN_RANGE,
            SUSP_RACK_SCAN_RANGE,
        );
        let open_throttle = scalar::clamp(self.u0.throttle + exc_throttle, 0.0, 1.0);
        let open_brake = scalar::clamp(self.u0.brake + exc_brake, 0.0, 1.0);
        let open_pedal = open_throttle - open_brake;

        if self.is_open_loop() {
            let act = ActuatorCommand {
                rack_shift_m: open_rack,
                throttle: open_throttle,
                brake: open_brake,
            };
            self.state.rack_shift_m = open_rack;
            self.state.pedal_cmd = open_pedal;
            self.last_steer_correction_deg = 0.0;
            self.last_pedal_correction = 0.0;
            self.last_actuator = act;
            return DriverStepOutput {
                actuator: act,
                steer_applied_deg: self.base_steer_deg + exc_steer_deg,
                steer_correction_deg: 0.0,
                pedal_correction: 0.0,
                passive_lateral_drift_m: self.state.passive_lateral_drift_m,
            };
        }

        let vx = sim.state.velocity.x;
        let vz = sim.state.velocity.z;
        let v = scalar::js_hypot2(vx, vz);
        let omega_road = rotate(sim.state.quaternion, sim.state.omega_body);
        let r = omega_road.y;
        let (fwd, right) = body_planar_axes(sim.state.quaternion);
        let v_fwd = vx * fwd[0] + vz * fwd[1];
        let v_right = vx * right[0] + vz * right[1];
        let beta = if v > 0.5 {
            scalar::atan2(v_right, v_fwd)
        } else {
            0.0
        };
        let chi_dot = if self.has_prev_vel {
            self.last_chi_dot
        } else {
            r
        };

        let e_v = v - self.v_star;
        let e_chi_dot = chi_dot - self.kappa_star * v;
        let e_r = r - self.r_star;
        let e_beta = beta - self.beta0;

        let speed_blend = if v > 0.5 {
            scalar::clamp((v - 0.5) / 2.5, 0.0, 1.0)
        } else {
            0.0
        };
        let k_chi_dot = 0.15 / self.params.preview_time_s;
        let k_r = 1.60 * self.params.yaw_damping_ratio;
        let k_beta = (1.60 * self.params.yaw_damping_ratio) / self.params.preview_time_s;
        let delta_r_fb = -(k_chi_dot * e_chi_dot + k_r * e_r + k_beta * e_beta) * speed_blend;
        let delta_rack_fb = delta_r_fb / self.yaw_rate_per_rack;
        let target_rack = scalar::clamp(
            open_rack + delta_rack_fb,
            -SUSP_RACK_SCAN_RANGE,
            SUSP_RACK_SCAN_RANGE,
        );

        let delta_pedal_fb = if self.hold_speed_target && self.v_star > 0.5 {
            let a_x_fb = -e_v / self.params.speed_time_constant_s;
            let omega_est = v / self.wheel_radius;
            let pf = if omega_est > DRIVELINE_POWER_KNEE_RAD {
                DRIVELINE_POWER_KNEE_RAD / omega_est
            } else {
                1.0
            };
            let a_drive = scalar::js_max(
                1.0,
                (self.max_drive_torque * pf) / (self.mass * self.wheel_radius),
            );
            let a_brake = scalar::js_max(
                2.0,
                self.max_brake_torque / (self.mass * self.wheel_radius),
            );
            if a_x_fb >= 0.0 {
                a_x_fb / a_drive
            } else if open_pedal > 0.0 {
                let lift_needed = (-a_x_fb) / a_drive;
                if lift_needed <= open_pedal {
                    -lift_needed
                } else {
                    let rem_decel = (-a_x_fb) - open_pedal * a_drive;
                    -open_pedal - rem_decel / a_brake
                }
            } else {
                a_x_fb / a_brake
            }
        } else {
            0.0
        };

        let beta_excess = e_beta.abs();
        let lift_factor = if beta_excess > REAR_SLIP_LIFT_START_RAD {
            1.0 - scalar::clamp(
                (beta_excess - REAR_SLIP_LIFT_START_RAD)
                    / (REAR_SLIP_LIFT_FULL_RAD - REAR_SLIP_LIFT_START_RAD),
                0.0,
                1.0,
            )
        } else {
            1.0
        };
        let mut target_pedal = scalar::clamp(open_pedal + delta_pedal_fb, -1.0, 1.0);
        if target_pedal > 0.0 && lift_factor < 1.0 {
            target_pedal *= lift_factor;
        }

        let alpha_act = if dt.is_finite() && dt > 0.0 && self.params.actuator_lag_s > 1e-6 {
            1.0 - scalar::exp(-dt / self.params.actuator_lag_s)
        } else {
            1.0
        };
        let rack_lagged = self.state.rack_shift_m + alpha_act * (target_rack - self.state.rack_shift_m);
        let max_rack_rate =
            (self.params.max_steer_rate_deg_s / DRIVER_STEERING_WHEEL_RATIO) * DEG * self.rack_slope.abs();
        let max_rack_step = if dt.is_finite() && dt > 0.0 {
            max_rack_rate * dt
        } else {
            SUSP_RACK_SCAN_RANGE
        };
        let rack_next = scalar::clamp(
            self.state.rack_shift_m
                + scalar::clamp(
                    rack_lagged - self.state.rack_shift_m,
                    -max_rack_step,
                    max_rack_step,
                ),
            -SUSP_RACK_SCAN_RANGE,
            SUSP_RACK_SCAN_RANGE,
        );
        let pedal_next = scalar::clamp(
            self.state.pedal_cmd + alpha_act * (target_pedal - self.state.pedal_cmd),
            -1.0,
            1.0,
        );
        self.state.rack_shift_m = rack_next;
        self.state.pedal_cmd = pedal_next;

        let (throttle, brake) = if pedal_next >= 0.0 {
            (pedal_next, 0.0)
        } else {
            (0.0, -pedal_next)
        };
        let act = ActuatorCommand {
            rack_shift_m: rack_next,
            throttle,
            brake,
        };
        let steer_correction_deg = canonical_zero(((rack_next - open_rack) / self.rack_slope) * RAD);
        let pedal_correction = canonical_zero(scalar::clamp(pedal_next - open_pedal, -1.0, 1.0));
        let steer_applied_deg = self.base_steer_deg + exc_steer_deg + steer_correction_deg;
        self.last_steer_correction_deg = steer_correction_deg;
        self.last_pedal_correction = pedal_correction;
        self.last_actuator = act;

        DriverStepOutput {
            actuator: act,
            steer_applied_deg,
            steer_correction_deg,
            pedal_correction,
            passive_lateral_drift_m: self.state.passive_lateral_drift_m,
        }
    }

    #[inline]
    pub fn observe_post_step(&mut self, sim: &Sim, dt: Scalar) {
        let vx = sim.state.velocity.x;
        let vz = sim.state.velocity.z;
        let speed = scalar::js_hypot2(vx, vz);
        if dt.is_finite() && dt > 1e-9 && speed > 0.25 && self.prev_speed > 0.25 {
            let cross = self.prev_vz * vx - self.prev_vx * vz;
            let dot = self.prev_vx * vx + self.prev_vz * vz;
            let d_chi = scalar::atan2(cross, dot);
            self.last_chi_dot = d_chi / dt;
            let v_avg = 0.5 * (self.prev_speed + speed);
            let prev_err = self.heading_error_rad;
            let next_err = wrap_pi(prev_err + d_chi - self.kappa_star * v_avg * dt);
            self.heading_error_rad = next_err;
            let dy_prev = self.prev_speed * scalar::sin(prev_err);
            let dy_next = speed * scalar::sin(next_err);
            self.state.passive_lateral_drift_m += 0.5 * (dy_prev + dy_next) * dt;
            self.has_prev_vel = true;
        } else {
            self.last_chi_dot = 0.0;
            self.has_prev_vel = false;
        }
        self.prev_vx = vx;
        self.prev_vz = vz;
        self.prev_speed = speed;
    }

    #[inline]
    pub fn step(&mut self, sim: &mut Sim, dt: Scalar, eval: &mut crate::dynamics::Evaluation) -> DriverStepOutput {
        if self.is_open_loop() {
            sim.step_into(dt, eval);
            self.observe_post_step(sim, dt);
            let open_act = ActuatorCommand {
                rack_shift_m: sim.rack_shift,
                throttle: eval.throttle_eff,
                brake: eval.brake_eff,
            };
            self.state.rack_shift_m = open_act.rack_shift_m;
            self.state.pedal_cmd = open_act.throttle - open_act.brake;
            self.last_steer_correction_deg = 0.0;
            self.last_pedal_correction = 0.0;
            self.last_actuator = open_act;
            return DriverStepOutput {
                actuator: open_act,
                steer_applied_deg: sim.steer_applied,
                steer_correction_deg: 0.0,
                pedal_correction: 0.0,
                passive_lateral_drift_m: self.state.passive_lateral_drift_m,
            };
        }
        let delta_u = Self::sample_exogenous_delta(sim);
        let mut out = self.compute_command(sim, delta_u, dt);
        sim.step_override = Some(StepOverride {
            actuator: Some(out.actuator),
            ..StepOverride::default()
        });
        sim.steer_applied = out.steer_applied_deg;
        sim.step_into(dt, eval);
        sim.steer_applied = out.steer_applied_deg;
        self.observe_post_step(sim, dt);
        out.passive_lateral_drift_m = self.state.passive_lateral_drift_m;
        out
    }

    #[inline]
    pub fn step_fast(
        &mut self,
        sim: &mut Sim,
        dt: Scalar,
        scratch: &mut SweepStepScratch,
        last_captured_actuator: ActuatorCommand,
    ) -> DriverStepOutput {
        if self.is_open_loop() {
            sim.step_fast(dt, scratch);
            return DriverStepOutput {
                actuator: self.last_actuator,
                steer_applied_deg: sim.steer_applied,
                steer_correction_deg: 0.0,
                pedal_correction: 0.0,
                passive_lateral_drift_m: self.state.passive_lateral_drift_m,
            };
        }
        let delta_u = Self::sample_exogenous_delta(sim);
        let mut out = self.compute_command(sim, delta_u, dt);
        if scratch.has_cached
            && (out.actuator.rack_shift_m.to_bits() != last_captured_actuator.rack_shift_m.to_bits()
                || out.actuator.throttle.to_bits() != last_captured_actuator.throttle.to_bits()
                || out.actuator.brake.to_bits() != last_captured_actuator.brake.to_bits())
        {
            scratch.has_cached = false;
        }
        sim.step_override = Some(StepOverride {
            actuator: Some(out.actuator),
            ..StepOverride::default()
        });
        sim.steer_applied = out.steer_applied_deg;
        sim.step_fast(dt, scratch);
        sim.steer_applied = out.steer_applied_deg;
        self.observe_post_step(sim, dt);
        out.passive_lateral_drift_m = self.state.passive_lateral_drift_m;
        out
    }
}

#[cfg(test)]
mod tests {
    extern crate alloc;

    use alloc::vec;
    use fs01_math::{scalar, Vec3};

    use super::*;
    use crate::{
        config::PhysicsInputV1,
        curve::{
            CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1, ExcitationDomain,
            ExcitationFunctionsV1, PiecewiseCurveV1, RoadHeightChannelV1, WheelDispatchMode,
        },
        dynamics::{euler_from_quat, quat_from_euler, quat_mul, rotate, rotate_inverse, Evaluation, SIM_DT},
        trim::{compute_trim, TrimInput},
    };

    fn make_kerb_excitation(height_mm: Scalar, distance_m: Scalar) -> ExcitationFunctionsV1 {
        let bump = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 8.0, y: 0.0 },
                CurveKeyframeV1 { x: 11.0, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(height_mm),
                cycles: None,
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        };
        ExcitationFunctionsV1 {
            domain: ExcitationDomain::DistanceX,
            span: distance_m,
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::Left),
                corners: [Some(bump.clone()), None, Some(bump), None],
            }),
            grip: None,
            aero: None,
            driver: None,
        }
    }

    fn run_zero_error_dwell(speed_kph: Scalar, target_lat_g: Scalar, mode: DriverRegulatorMode) {
        let mut input = PhysicsInputV1::default();
        input.boundary.speed_kph = speed_kph;
        input.boundary.target_lat_g = target_lat_g;
        input.boundary.speed_hold = true;
        let trim = compute_trim(&TrimInput::new(&input));
        assert!(trim.feasible, "trim must be feasible");
        let mut sim = Sim::new(input);
        sim.apply_trim(&trim);
        let mut reg = DriverRegulator::from_sim(&sim, mode);
        let mut eval = Evaluation::default();
        sim.capture_committed_into(&mut eval);

        let y0 = sim.reference_point().y;
        let euler0 = euler_from_quat(sim.state.quaternion);
        let v_head0 = rotate_inverse(quat_from_euler(euler0.x, 0.0, 0.0), sim.state.velocity);
        let speed0 = scalar::js_hypot2(sim.state.velocity.x, sim.state.velocity.z);
        let yaw_rate0 = eval.omega_road.y;

        let mut max_state_drift = 0.0_f64;
        let mut max_steer_corr = 0.0_f64;
        let mut max_pedal_corr = 0.0_f64;
        let mut max_lat_drift = 0.0_f64;

        for _ in 0..1000 {
            let out = reg.step(&mut sim, SIM_DT, &mut eval);
            assert!(sim.flags.finite);
            let euler = euler_from_quat(sim.state.quaternion);
            let v_head = rotate_inverse(quat_from_euler(euler.x, 0.0, 0.0), sim.state.velocity);
            let speed = scalar::js_hypot2(sim.state.velocity.x, sim.state.velocity.z);
            max_state_drift = scalar::js_max(max_state_drift, (sim.reference_point().y - y0).abs());
            max_state_drift = scalar::js_max(max_state_drift, (euler.y - euler0.y).abs());
            max_state_drift = scalar::js_max(max_state_drift, (euler.z - euler0.z).abs());
            max_state_drift = scalar::js_max(max_state_drift, (v_head.x - v_head0.x).abs());
            max_state_drift = scalar::js_max(max_state_drift, (v_head.z - v_head0.z).abs());
            max_state_drift = scalar::js_max(max_state_drift, (speed - speed0).abs());
            max_state_drift = scalar::js_max(max_state_drift, (eval.omega_road.y - yaw_rate0).abs());
            max_steer_corr = scalar::js_max(max_steer_corr, out.steer_correction_deg.abs());
            max_pedal_corr = scalar::js_max(max_pedal_corr, out.pedal_correction.abs());
            max_lat_drift = scalar::js_max(max_lat_drift, out.passive_lateral_drift_m.abs());
        }

        assert!(
            max_state_drift < 1e-12,
            "state drift {max_state_drift:.3e} >= 1e-12 for speed={speed_kph} lat_g={target_lat_g} mode={mode:?}"
        );
        assert!(
            max_steer_corr < 1e-12,
            "steer correction {max_steer_corr:.3e} >= 1e-12 for mode={mode:?}"
        );
        assert!(
            max_pedal_corr < 1e-12,
            "pedal correction {max_pedal_corr:.3e} >= 1e-12 for mode={mode:?}"
        );
        assert!(
            max_lat_drift < 1e-11,
            "passive lateral drift {max_lat_drift:.3e} >= 1e-11 for mode={mode:?}"
        );
    }

    #[test]
    fn zero_error_dwell_straight_and_corner_under_open_loop_and_f1_benchmark() {
        run_zero_error_dwell(200.0, 0.0, DriverRegulatorMode::OpenLoopHold);
        run_zero_error_dwell(200.0, 0.0, DriverRegulatorMode::F1Benchmark);
        run_zero_error_dwell(200.0, 1.8, DriverRegulatorMode::OpenLoopHold);
        run_zero_error_dwell(200.0, 1.8, DriverRegulatorMode::F1Benchmark);
    }

    #[test]
    fn se2_translation_and_rotation_invariance() {
        let mut input = PhysicsInputV1::default();
        input.boundary.speed_kph = 200.0;
        input.boundary.target_lat_g = 1.8;
        input.boundary.speed_hold = true;
        input.excitation = Some(make_kerb_excitation(25.0, 35.0));

        let mut sim_a = Sim::new(input.clone());
        let mut sim_b = Sim::new(input);
        let yaw_rot = quat_from_euler(1.2345, 0.0, 0.0);
        sim_b.state.position = sim_b.state.position.add(Vec3::new(37.5, 0.0, -91.25));
        sim_b.state.velocity = rotate(yaw_rot, sim_b.state.velocity);
        sim_b.state.quaternion = quat_mul(yaw_rot, sim_b.state.quaternion);

        let mut reg_a = DriverRegulator::from_sim(&sim_a, DriverRegulatorMode::F1Benchmark);
        let mut reg_b = DriverRegulator::from_sim(&sim_b, DriverRegulatorMode::F1Benchmark);
        let mut eval_a = Evaluation::default();
        let mut eval_b = Evaluation::default();

        let mut max_steer_diff = 0.0_f64;
        let mut max_pedal_diff = 0.0_f64;
        let mut max_drift_diff = 0.0_f64;
        for _ in 0..400 {
            let oa = reg_a.step(&mut sim_a, SIM_DT, &mut eval_a);
            let ob = reg_b.step(&mut sim_b, SIM_DT, &mut eval_b);
            max_steer_diff = scalar::js_max(
                max_steer_diff,
                (oa.steer_correction_deg - ob.steer_correction_deg).abs(),
            );
            max_pedal_diff = scalar::js_max(
                max_pedal_diff,
                (oa.pedal_correction - ob.pedal_correction).abs(),
            );
            max_drift_diff = scalar::js_max(
                max_drift_diff,
                (oa.passive_lateral_drift_m - ob.passive_lateral_drift_m).abs(),
            );
        }
        assert!(
            max_steer_diff < 1e-9,
            "SE(2) steer correction diff too large: {max_steer_diff:.3e}"
        );
        assert!(
            max_pedal_diff < 1e-9,
            "SE(2) pedal correction diff too large: {max_pedal_diff:.3e}"
        );
        assert!(
            max_drift_diff < 1e-9,
            "SE(2) passive drift diff too large: {max_drift_diff:.3e}"
        );
    }

    #[test]
    fn corner_kerb_strike_f1_benchmark_recovers_speed_and_curvature_with_bounded_drift() {
        let mut input = PhysicsInputV1::default();
        input.boundary.speed_kph = 200.0;
        input.boundary.target_lat_g = 1.8;
        input.boundary.speed_hold = true;
        input.excitation = Some(make_kerb_excitation(25.0, 25.0));

        let mut sim_f1 = Sim::new(input.clone());
        let eq = sim_f1.equilibrium.expect("corner equilibrium");
        let mut reg_f1 = DriverRegulator::from_sim(&sim_f1, DriverRegulatorMode::F1Benchmark);
        let mut eval_f1 = Evaluation::default();

        let mut sim_ol = Sim::new(input);
        let mut reg_ol = DriverRegulator::from_sim(&sim_ol, DriverRegulatorMode::OpenLoopHold);
        let mut eval_ol = Evaluation::default();

        let mut peak_steer_corr = 0.0_f64;
        let mut peak_drift_f1 = 0.0_f64;
        let mut peak_drift_ol = 0.0_f64;
        for _ in 0..1500 {
            let of1 = reg_f1.step(&mut sim_f1, SIM_DT, &mut eval_f1);
            let ool = reg_ol.step(&mut sim_ol, SIM_DT, &mut eval_ol);
            assert!(sim_f1.flags.finite);
            assert!(sim_ol.flags.finite);
            peak_steer_corr = scalar::js_max(peak_steer_corr, of1.steer_correction_deg.abs());
            peak_drift_f1 = scalar::js_max(peak_drift_f1, of1.passive_lateral_drift_m.abs());
            peak_drift_ol = scalar::js_max(peak_drift_ol, ool.passive_lateral_drift_m.abs());
        }
        let end_speed = scalar::js_hypot2(sim_f1.state.velocity.x, sim_f1.state.velocity.z);
        let end_yaw_rate = eval_f1.omega_road.y;
        let target_yaw_rate = eq.curvature_inv_m * eq.speed_ms;
        assert!(
            peak_steer_corr > 0.05,
            "F1 driver should actively counter-steer on 25 mm kerb strike, got {peak_steer_corr:.4} deg"
        );
        assert!(
            (end_speed - eq.speed_ms).abs() < 0.35,
            "F1 driver should recover speed: end={end_speed:.3} target={:.3}",
            eq.speed_ms
        );
        assert!(
            (end_yaw_rate - target_yaw_rate).abs() < 0.03,
            "F1 driver should recover yaw rate: end={end_yaw_rate:.4} target={target_yaw_rate:.4}"
        );
        assert!(
            peak_drift_f1 < 3.0 && peak_drift_f1 < peak_drift_ol,
            "F1 driver drift ({peak_drift_f1:.3} m) should be bounded and tighter than open-loop ({peak_drift_ol:.3} m)"
        );
    }

    #[test]
    fn reaction_lag_monotonicity_25ms_vs_120ms_on_borderline_setup() {
        let mut input = PhysicsInputV1::default();
        input.boundary.speed_kph = 200.0;
        input.boundary.target_lat_g = 2.4;
        input.boundary.speed_hold = true;
        input.setup.aero_balance = 54.0;
        input.setup.arb_rate_r *= 2.0;
        input.setup.damper_rate_r *= 0.60;
        input.excitation = Some(make_kerb_excitation(28.0, 25.0));

        let run_with_lag = |lag_s: Scalar| -> (Scalar, Scalar, Scalar) {
            let mut params = DriverRegulatorParams::f1_benchmark();
            params.actuator_lag_s = lag_s;
            let mut sim = Sim::new(input.clone());
            let mut reg = DriverRegulator::from_sim(&sim, DriverRegulatorMode::Custom(params));
            let mut eval = Evaluation::default();
            let mut peak_drift = 0.0_f64;
            let mut peak_yaw_err = 0.0_f64;
            let mut yaw_osc_energy = 0.0_f64;
            let r_star = sim.equilibrium.map_or(0.0, |e| e.curvature_inv_m * e.speed_ms);
            for _ in 0..1200 {
                let out = reg.step(&mut sim, SIM_DT, &mut eval);
                if !sim.flags.finite {
                    return (Scalar::INFINITY, Scalar::INFINITY, Scalar::INFINITY);
                }
                peak_drift = scalar::js_max(peak_drift, out.passive_lateral_drift_m.abs());
                let yr_err = (eval.omega_road.y - r_star).abs();
                peak_yaw_err = scalar::js_max(peak_yaw_err, yr_err);
                yaw_osc_energy += yr_err * yr_err * SIM_DT;
            }
            (peak_drift, peak_yaw_err, yaw_osc_energy)
        };

        let (drift_fast, yaw_fast, energy_fast) = run_with_lag(0.025);
        let (drift_slow, yaw_slow, energy_slow) = run_with_lag(0.120);
        assert!(drift_fast.is_finite() && yaw_fast.is_finite());
        assert!(
            drift_slow > drift_fast && energy_slow > energy_fast * 1.15,
            "120 ms lag must degrade stability vs 25 ms: fast=({drift_fast:.4}, {yaw_fast:.4}, {energy_fast:.5}) slow=({drift_slow:.4}, {yaw_slow:.4}, {energy_slow:.5})"
        );
    }
}
