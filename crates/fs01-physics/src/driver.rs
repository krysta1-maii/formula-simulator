use fs01_math::{scalar, Quat, Scalar, Vec3};

use crate::{
    config::{DEG, RAD},
    driveline::{compose_exogenous_pedals, DRIVELINE_POWER_KNEE_RAD},
    dynamics::{quat_from_euler, rotate, ContactMode, Sim, StepOverride, SweepStepScratch},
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
fn wrap_pi(angle: Scalar) -> Scalar {
    if !angle.is_finite() {
        return 0.0;
    }
    if angle > -scalar::PI && angle <= scalar::PI {
        return angle;
    }
    let two_pi = 2.0 * scalar::PI;
    let r = scalar::rem_euclid(angle, two_pi);
    if r > scalar::PI {
        r - two_pi
    } else {
        r
    }
}

fn kinematic_rack_slope_at(sim: &Sim, rack_shift_m: Scalar) -> Option<Scalar> {
    const EPS_M: Scalar = 0.00025;
    let (heave, pitch, roll) = if let Some(eq) = sim.equilibrium {
        (eq.x0.heave, eq.x0.pitch, eq.x0.roll)
    } else {
        (sim.reference.heave, sim.reference.pitch, sim.reference.roll)
    };
    if !heave.is_finite() || !pitch.is_finite() || !roll.is_finite() {
        return None;
    }
    let body_pos = Vec3::new(0.0, heave, 0.0);
    let body_quat = quat_from_euler(0.0, pitch, roll);
    let r0 = scalar::clamp(rack_shift_m, -SUSP_RACK_SCAN_RANGE, SUSP_RACK_SCAN_RANGE);
    let r_plus = scalar::clamp(r0 + EPS_M, -SUSP_RACK_SCAN_RANGE, SUSP_RACK_SCAN_RANGE);
    let r_minus = scalar::clamp(r0 - EPS_M, -SUSP_RACK_SCAN_RANGE, SUSP_RACK_SCAN_RANGE);
    let dr = r_plus - r_minus;
    if dr <= 1e-9 {
        return None;
    }
    let mut steer_plus = 0.0;
    let mut steer_minus = 0.0;
    let mut count = 0_usize;
    for corner in &sim.reference.suspension.corners {
        if !corner.front {
            continue;
        }
        let seed = sim.corner_seed[corner.index];
        let sol_p = suspension::solve_corner(corner, body_pos, body_quat, r_plus, seed, false, 0.0);
        let sol_m =
            suspension::solve_corner(corner, body_pos, body_quat, r_minus, seed, false, 0.0);
        if !sol_p.converged || !sol_m.converged {
            return None;
        }
        let a_p = suspension::wheel_steer(sol_p.wheel_quat);
        let a_m = suspension::wheel_steer(sol_m.wheel_quat);
        if !a_p.is_finite() || !a_m.is_finite() {
            return None;
        }
        steer_plus += a_p;
        steer_minus += a_m;
        count += 1;
    }
    if count == 0 {
        return None;
    }
    let d_steer = (steer_plus - steer_minus) / count as Scalar;
    if !d_steer.is_finite() || d_steer.abs() <= 1e-12 {
        return None;
    }
    let slope = dr / d_steer;
    if slope.is_finite() && slope.abs() > 0.03 && slope.abs() < 0.35 {
        Some(slope)
    } else {
        None
    }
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
    max_rack_rate: Scalar,
    cached_dt_bits: u64,
    cached_alpha_act: Scalar,
    latched_output: Option<DriverStepOutput>,
    mass: Scalar,
    wheel_radius: Scalar,
    max_drive_torque: Scalar,
    max_brake_torque: Scalar,
    hold_speed_target: bool,
    brake_latched: bool,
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
        let rack_slope = kinematic_rack_slope_at(sim, u0.rack_shift_m)
            .or_else(|| {
                sim.rack_slope
                    .filter(|v| v.is_finite() && v.abs() > 0.03 && v.abs() < 0.35)
            })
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
        let max_rack_rate =
            (params.max_steer_rate_deg_s / DRIVER_STEERING_WHEEL_RATIO) * DEG * rack_slope.abs();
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
            max_rack_rate,
            cached_dt_bits: 0,
            cached_alpha_act: 1.0,
            latched_output: None,
            mass,
            wheel_radius,
            max_drive_torque,
            max_brake_torque,
            hold_speed_target,
            brake_latched: false,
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
            .filter(|runtime| runtime.program.driver.is_some())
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
        let (open_throttle, open_brake, brake_cut) = compose_exogenous_pedals(
            self.u0.throttle,
            self.u0.brake,
            exc_throttle,
            exc_brake,
        );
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

        if sim.contact.mode == ContactMode::Hold {
            self.v_star = 0.0;
            self.r_star = 0.0;
            if self.hold_speed_target {
                self.brake_latched = true;
            }
        } else if exc_brake > 1e-6 {
            self.v_star = scalar::js_min(self.v_star, v);
            self.r_star = self.kappa_star * self.v_star;
            self.brake_latched = true;
        }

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

        let mut delta_pedal_fb = if self.hold_speed_target && self.v_star > 0.5 {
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
        } else if self.hold_speed_target
            && self.brake_latched
            && open_pedal > 0.0
            && exc_throttle <= 1e-6
        {
            -open_pedal
        } else {
            0.0
        };
        if delta_pedal_fb > 0.0 {
            delta_pedal_fb *= brake_cut;
        }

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

        let dt_bits = dt.to_bits();
        let alpha_act = if dt_bits == self.cached_dt_bits {
            self.cached_alpha_act
        } else {
            let computed = if dt.is_finite() && dt > 0.0 && self.params.actuator_lag_s > 1e-6 {
                1.0 - scalar::exp(-dt / self.params.actuator_lag_s)
            } else {
                1.0
            };
            self.cached_dt_bits = dt_bits;
            self.cached_alpha_act = computed;
            computed
        };
        let rack_lagged = self.state.rack_shift_m + alpha_act * (target_rack - self.state.rack_shift_m);
        let max_rack_step = if dt.is_finite() && dt > 0.0 {
            self.max_rack_rate * dt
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
        if sim.contact.mode == ContactMode::Hold {
            self.v_star = 0.0;
            self.r_star = 0.0;
            if self.hold_speed_target {
                self.brake_latched = true;
            }
        }
        self.prev_vx = vx;
        self.prev_vz = vz;
        self.prev_speed = speed;
    }

    #[inline]
    pub fn latch_boundary(&mut self, sim: &mut Sim, dt: Scalar) {
        if self.is_open_loop() || self.latched_output.is_some() {
            return;
        }
        let delta_u = Self::sample_exogenous_delta(sim);
        let out = self.compute_command(sim, delta_u, dt);
        sim.step_override = Some(StepOverride {
            actuator: Some(out.actuator),
            ..StepOverride::default()
        });
        sim.steer_applied = out.steer_applied_deg;
        sim.prepass_maneuver(dt);
        self.latched_output = Some(out);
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
        let mut out = if let Some(latched) = self.latched_output.take() {
            latched
        } else {
            let delta_u = Self::sample_exogenous_delta(sim);
            self.compute_command(sim, delta_u, dt)
        };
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
        let mut out = if let Some(latched) = self.latched_output.take() {
            latched
        } else {
            let delta_u = Self::sample_exogenous_delta(sim);
            self.compute_command(sim, delta_u, dt)
        };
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
        config::{DriverModeV1, PhysicsInputV1},
        curve::{
            CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1, DriverInputChannelV1,
            ExcitationDomain, ExcitationFunctionsV1, PiecewiseCurveV1, RoadHeightChannelV1,
            WheelDispatchMode,
        },
        dynamics::{euler_from_quat, quat_mul, rotate_inverse, Evaluation, SIM_DT},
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
        let kappa0 = sim.tire_state.kappa;
        let sigma_y0 = sim.tire_state.sigma_y;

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
            for i in 0..4 {
                max_state_drift = scalar::js_max(
                    max_state_drift,
                    (sim.tire_state.kappa[i] - kappa0[i]).abs(),
                );
                max_state_drift = scalar::js_max(
                    max_state_drift,
                    (sim.tire_state.sigma_y[i] - sigma_y0[i]).abs(),
                );
            }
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
        let custom_params = DriverRegulatorParams {
            preview_time_s: 0.40,
            yaw_damping_ratio: 1.15,
            actuator_lag_s: 0.060,
            max_steer_rate_deg_s: 600.0,
            speed_time_constant_s: 0.90,
        };
        run_zero_error_dwell(200.0, 0.0, DriverRegulatorMode::OpenLoopHold);
        run_zero_error_dwell(200.0, 0.0, DriverRegulatorMode::F1Benchmark);
        run_zero_error_dwell(200.0, 0.0, DriverRegulatorMode::Custom(custom_params));
        run_zero_error_dwell(200.0, 1.8, DriverRegulatorMode::OpenLoopHold);
        run_zero_error_dwell(200.0, 1.8, DriverRegulatorMode::F1Benchmark);
        run_zero_error_dwell(200.0, 1.8, DriverRegulatorMode::Custom(custom_params));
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

    #[test]
    fn wrap_pi_handles_non_finite_and_extreme_angles_without_looping() {
        assert_eq!(wrap_pi(Scalar::INFINITY), 0.0);
        assert_eq!(wrap_pi(Scalar::NEG_INFINITY), 0.0);
        assert_eq!(wrap_pi(Scalar::NAN), 0.0);
        assert_eq!(wrap_pi(0.0), 0.0);
        assert_eq!(wrap_pi(scalar::PI), scalar::PI);
        assert!((wrap_pi(-scalar::PI) - scalar::PI).abs() < 1e-15);
        assert!((wrap_pi(3.0 * scalar::PI) - scalar::PI).abs() < 1e-15);
        assert!((wrap_pi(-3.0 * scalar::PI) - scalar::PI).abs() < 1e-15);
        assert!((wrap_pi(2.0 * scalar::PI + 0.5) - 0.5).abs() < 1e-14);
        assert!((wrap_pi(-2.0 * scalar::PI - 0.5) + 0.5).abs() < 1e-14);
        let huge = wrap_pi(1.0e12);
        assert!(huge.is_finite() && huge > -scalar::PI && huge <= scalar::PI);
        let max_val = wrap_pi(Scalar::MAX);
        assert!(max_val.is_finite() && max_val > -scalar::PI && max_val <= scalar::PI);
    }

    #[test]
    fn heavy_braking_cuts_trim_throttle_and_reaches_hold_straight_and_corner() {
        let brake_curve = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.0, y: 0.0 },
                CurveKeyframeV1 { x: 0.15, y: 0.82 },
                CurveKeyframeV1 { x: 7.0, y: 0.82 },
            ],
            segments: vec![
                CurveSegmentV1::new(CurveSegmentKind::Smooth),
                CurveSegmentV1::new(CurveSegmentKind::Linear),
            ],
            clamp_outside: Some(true),
        };
        let exc = ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 7.0,
            road: None,
            grip: None,
            aero: None,
            driver: Some(DriverInputChannelV1 {
                steer_deg: None,
                throttle: None,
                brake: Some(brake_curve),
            }),
        };

        for (speed_kph, target_lat_g) in [(200.0, 0.0), (180.0, 1.5)] {
            for (driver_mode, reg_mode) in [
                (DriverModeV1::OpenLoopHold, DriverRegulatorMode::OpenLoopHold),
                (DriverModeV1::F1Benchmark, DriverRegulatorMode::F1Benchmark),
            ] {
                let mut input = PhysicsInputV1::default();
                input.boundary.speed_kph = speed_kph;
                input.boundary.target_lat_g = target_lat_g;
                input.boundary.speed_hold = true;
                input.driver.mode = driver_mode;
                input.excitation = Some(exc.clone());

                let mut sim = Sim::new(input);
                assert!(
                    sim.u0.throttle > 0.05,
                    "expected nonzero cruise trim throttle for speed={speed_kph} lat_g={target_lat_g}"
                );
                let mut reg = DriverRegulator::from_sim(&sim, reg_mode);
                let mut eval = Evaluation::default();
                let mut hold_streak = 0_usize;
                let mut max_throttle_during_brake = 0.0_f64;

                for step in 0..3500 {
                    let _ = reg.step(&mut sim, SIM_DT, &mut eval);
                    assert!(sim.flags.finite);
                    if step >= 150 {
                        max_throttle_during_brake =
                            scalar::js_max(max_throttle_during_brake, eval.throttle_eff);
                    }
                    if sim.contact.mode == ContactMode::Hold {
                        hold_streak += 1;
                        if hold_streak >= 100 {
                            break;
                        }
                    } else {
                        hold_streak = 0;
                    }
                }

                assert!(
                    max_throttle_during_brake <= 1e-6,
                    "throttle was not cut during heavy braking: {max_throttle_during_brake:.3e} for speed={speed_kph} lat_g={target_lat_g} mode={reg_mode:?}"
                );
                assert!(
                    hold_streak >= 100,
                    "failed to reach sustained ContactMode::Hold for speed={speed_kph} lat_g={target_lat_g} mode={reg_mode:?}, hold_streak={hold_streak}, final v={:.3}",
                    scalar::js_hypot2(sim.state.velocity.x, sim.state.velocity.z)
                );
                assert_eq!(sim.contact.mode, ContactMode::Hold);
                assert_eq!(
                    scalar::js_hypot2(sim.state.velocity.x, sim.state.velocity.z),
                    0.0
                );
                if matches!(reg_mode, DriverRegulatorMode::F1Benchmark) {
                    assert_eq!(reg.v_star, 0.0);
                }
            }
        }
    }

    #[test]
    fn partial_brake_release_holds_reduced_speed_without_surging_back() {
        let mut input = PhysicsInputV1::default();
        input.boundary.speed_kph = 200.0;
        input.boundary.speed_hold = true;
        input.driver.mode = DriverModeV1::F1Benchmark;
        input.excitation = Some(ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 3.5,
            road: None,
            grip: None,
            aero: None,
            driver: Some(DriverInputChannelV1 {
                steer_deg: None,
                throttle: None,
                brake: Some(PiecewiseCurveV1 {
                    keyframes: vec![
                        CurveKeyframeV1 { x: 0.0, y: 0.0 },
                        CurveKeyframeV1 { x: 0.05, y: 0.55 },
                        CurveKeyframeV1 { x: 0.75, y: 0.55 },
                        CurveKeyframeV1 { x: 0.85, y: 0.0 },
                        CurveKeyframeV1 { x: 3.5, y: 0.0 },
                    ],
                    segments: vec![
                        CurveSegmentV1::new(CurveSegmentKind::Linear),
                        CurveSegmentV1::new(CurveSegmentKind::Linear),
                        CurveSegmentV1::new(CurveSegmentKind::Linear),
                        CurveSegmentV1::new(CurveSegmentKind::Linear),
                    ],
                    clamp_outside: Some(true),
                }),
            }),
        });

        let mut sim = Sim::new(input);
        let v0 = scalar::js_hypot2(sim.state.velocity.x, sim.state.velocity.z);
        let mut reg = DriverRegulator::from_sim(&sim, DriverRegulatorMode::F1Benchmark);
        let mut eval = Evaluation::default();
        let mut v_after_release = 0.0_f64;

        for step in 0..1750 {
            let _ = reg.step(&mut sim, SIM_DT, &mut eval);
            assert!(sim.flags.finite);
            if (100..350).contains(&step) {
                assert!(
                    eval.throttle_eff <= 1e-6,
                    "throttle must be cut during partial braking, got {}",
                    eval.throttle_eff
                );
            }
            if step == 425 {
                v_after_release = scalar::js_hypot2(sim.state.velocity.x, sim.state.velocity.z);
            }
        }
        let v_final = scalar::js_hypot2(sim.state.velocity.x, sim.state.velocity.z);
        assert!(
            v_after_release < v0 - 10.0 && v_after_release > 10.0,
            "expected partial braking to drop speed substantially: v0={v0:.2} v_rel={v_after_release:.2}"
        );
        assert!(
            reg.v_star <= v_after_release + 0.5 && reg.v_star < v0 - 10.0,
            "v_star must latch downward during braking: v_star={:.2} v_rel={v_after_release:.2}",
            reg.v_star
        );
        assert!(
            (v_final - v_after_release).abs() < 3.5 && v_final < v0 - 10.0,
            "post-release speed must hold reduced target without surging back: v0={v0:.2} v_rel={v_after_release:.2} v_final={v_final:.2}"
        );
    }

    #[test]
    fn steer_releases_does_not_snap_closed_loop_rack_and_still_releases_open_loop() {
        let steer_curve = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.0, y: 0.0 },
                CurveKeyframeV1 { x: 0.10, y: 0.0 },
                CurveKeyframeV1 { x: 0.20, y: 8.0 },
                CurveKeyframeV1 { x: 0.25, y: 8.0 },
            ],
            segments: vec![
                CurveSegmentV1::new(CurveSegmentKind::Linear),
                CurveSegmentV1::new(CurveSegmentKind::Linear),
                CurveSegmentV1::new(CurveSegmentKind::Linear),
            ],
            clamp_outside: Some(false),
        };
        let exc = ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 0.25,
            road: None,
            grip: None,
            aero: None,
            driver: Some(DriverInputChannelV1 {
                steer_deg: Some(steer_curve),
                throttle: None,
                brake: None,
            }),
        };

        let mut cl_input = PhysicsInputV1::default();
        cl_input.boundary.speed_kph = 140.0;
        cl_input.boundary.speed_hold = true;
        cl_input.driver.mode = DriverModeV1::F1Benchmark;
        cl_input.excitation = Some(exc.clone());

        let mut sim_cl = Sim::new(cl_input);
        let mut reg_cl = DriverRegulator::from_sim(&sim_cl, DriverRegulatorMode::F1Benchmark);
        let max_rack_rate =
            (reg_cl.params.max_steer_rate_deg_s / DRIVER_STEERING_WHEEL_RATIO) * DEG * reg_cl.rack_slope.abs();
        let mut eval = Evaluation::default();

        for step in 0..200 {
            let out = reg_cl.step(&mut sim_cl, SIM_DT, &mut eval);
            assert!(sim_cl.flags.finite);
            assert!(
                (sim_cl.rack_shift - out.actuator.rack_shift_m).abs() < 1e-12,
                "closed-loop rack snapped at step {step}: sim={} driver={}",
                sim_cl.rack_shift,
                out.actuator.rack_shift_m
            );
            assert!(
                sim_cl.rack_vel.abs() <= max_rack_rate + 1e-6,
                "closed-loop rack_vel exceeded rate limit at step {step}: {} > {max_rack_rate}",
                sim_cl.rack_vel.abs()
            );
            if step == 124 {
                assert!(
                    sim_cl.rack_shift.abs() > 1e-3,
                    "closed-loop rack should remain steered on release boundary step"
                );
            }
        }

        let mut ol_input = PhysicsInputV1::default();
        ol_input.boundary.speed_kph = 140.0;
        ol_input.boundary.speed_hold = true;
        ol_input.driver.mode = DriverModeV1::OpenLoopHold;
        ol_input.excitation = Some(exc);

        let mut sim_ol = Sim::new(ol_input);
        let mut reg_ol = DriverRegulator::from_sim(&sim_ol, DriverRegulatorMode::OpenLoopHold);
        for _ in 0..125 {
            let _ = reg_ol.step(&mut sim_ol, SIM_DT, &mut eval);
        }
        assert!(
            (sim_ol.rack_shift - sim_ol.u0.rack_shift_m).abs() < 1e-12,
            "open-loop steer_releases must release rack back to u0 at end of span"
        );
    }

    #[test]
    fn from_sim_uses_3d_kinematic_central_difference_rack_slope() {
        for (speed_kph, target_lat_g) in [(200.0, 0.0), (200.0, 1.8)] {
            let mut input = PhysicsInputV1::default();
            input.boundary.speed_kph = speed_kph;
            input.boundary.target_lat_g = target_lat_g;
            input.boundary.speed_hold = true;
            let sim = Sim::new(input);
            let reg = DriverRegulator::from_sim(&sim, DriverRegulatorMode::F1Benchmark);
            let expected = kinematic_rack_slope_at(&sim, sim.u0.rack_shift_m)
                .expect("3D central-difference rack slope must succeed");
            let nominal = suspension::nominal_rack_slope(&sim.reference.suspension.corners);
            assert!((reg.rack_slope - expected).abs() < 1e-12);
            assert!(
                ((reg.rack_slope - nominal).abs() / nominal.abs()) > 1e-4,
                "3D rack slope ({}) should refine nominal slope ({nominal})",
                reg.rack_slope
            );
        }
    }

    #[test]
    fn step_fast_matches_step_into_bit_exact_across_all_three_modes() {
        let custom_params = DriverRegulatorParams {
            preview_time_s: 0.35,
            yaw_damping_ratio: 1.05,
            actuator_lag_s: 0.045,
            max_steer_rate_deg_s: 650.0,
            speed_time_constant_s: 0.75,
        };
        let cases = [
            (
                DriverModeV1::OpenLoopHold,
                DriverRegulatorParams::f1_benchmark(),
                DriverRegulatorMode::OpenLoopHold,
            ),
            (
                DriverModeV1::F1Benchmark,
                DriverRegulatorParams::f1_benchmark(),
                DriverRegulatorMode::F1Benchmark,
            ),
            (
                DriverModeV1::Custom,
                custom_params,
                DriverRegulatorMode::Custom(custom_params),
            ),
        ];

        for (driver_mode, params, reg_mode) in cases {
            let mut input = PhysicsInputV1::default();
            input.boundary.speed_kph = 200.0;
            input.boundary.target_lat_g = 1.8;
            input.boundary.speed_hold = true;
            input.driver.mode = driver_mode;
            input.driver.params = params;
            input.excitation = Some(make_kerb_excitation(25.0, 25.0));

            let mut sim_ref = Sim::new(input.clone());
            let mut reg_ref = DriverRegulator::from_sim(&sim_ref, reg_mode);
            let mut eval_ref = Evaluation::default();

            let mut sim_fast = Sim::new(input);
            let mut reg_fast = DriverRegulator::from_sim(&sim_fast, reg_mode);
            let mut scratch = SweepStepScratch::new();

            reg_ref.latch_boundary(&mut sim_ref, SIM_DT);
            sim_ref.capture_committed_with_dt_into(SIM_DT, &mut eval_ref);

            reg_fast.latch_boundary(&mut sim_fast, SIM_DT);
            sim_fast.capture_fast_boundary_into(SIM_DT, &mut scratch);
            scratch.has_cached = true;

            assert_eq!(
                eval_ref.accel_long_g.to_bits(),
                scratch.boundary_eval.accel_long_g.to_bits()
            );
            assert_eq!(
                eval_ref.accel_lat_g.to_bits(),
                scratch.boundary_eval.accel_lat_g.to_bits()
            );

            for sample in 1..=60 {
                for sub_step in 0..5 {
                    let _ = reg_ref.step(&mut sim_ref, SIM_DT, &mut eval_ref);
                    let _ = reg_fast.step_fast(&mut sim_fast, SIM_DT, &mut scratch);
                    if reg_fast.is_open_loop() {
                        reg_fast.observe_post_step(&sim_fast, SIM_DT);
                    }
                    if sub_step == 0 {
                        assert!(!scratch.has_cached);
                    }
                }
                reg_ref.latch_boundary(&mut sim_ref, SIM_DT);
                sim_ref.capture_committed_with_dt_into(SIM_DT, &mut eval_ref);

                reg_fast.latch_boundary(&mut sim_fast, SIM_DT);
                sim_fast.capture_fast_boundary_into(SIM_DT, &mut scratch);
                scratch.has_cached = true;

                assert_eq!(
                    sim_ref.state.position.x.to_bits(),
                    sim_fast.state.position.x.to_bits(),
                    "position.x mismatch at sample {sample} mode={reg_mode:?}"
                );
                assert_eq!(
                    sim_ref.state.position.y.to_bits(),
                    sim_fast.state.position.y.to_bits(),
                    "position.y mismatch at sample {sample} mode={reg_mode:?}"
                );
                assert_eq!(
                    sim_ref.state.position.z.to_bits(),
                    sim_fast.state.position.z.to_bits(),
                    "position.z mismatch at sample {sample} mode={reg_mode:?}"
                );
                assert_eq!(
                    sim_ref.state.velocity.x.to_bits(),
                    sim_fast.state.velocity.x.to_bits(),
                    "velocity.x mismatch at sample {sample} mode={reg_mode:?}"
                );
                assert_eq!(
                    sim_ref.state.velocity.z.to_bits(),
                    sim_fast.state.velocity.z.to_bits(),
                    "velocity.z mismatch at sample {sample} mode={reg_mode:?}"
                );
                assert_eq!(
                    sim_ref.state.quaternion.w.to_bits(),
                    sim_fast.state.quaternion.w.to_bits()
                );
                assert_eq!(
                    sim_ref.state.quaternion.y.to_bits(),
                    sim_fast.state.quaternion.y.to_bits()
                );
                assert_eq!(
                    sim_ref.rack_shift.to_bits(),
                    sim_fast.rack_shift.to_bits(),
                    "rack_shift mismatch at sample {sample} mode={reg_mode:?}"
                );
                assert_eq!(
                    sim_ref.rack_vel.to_bits(),
                    sim_fast.rack_vel.to_bits(),
                    "rack_vel mismatch at sample {sample} mode={reg_mode:?}"
                );
                assert_eq!(
                    eval_ref.accel_long_g.to_bits(),
                    scratch.boundary_eval.accel_long_g.to_bits()
                );
                assert_eq!(
                    eval_ref.accel_lat_g.to_bits(),
                    scratch.boundary_eval.accel_lat_g.to_bits()
                );
                let tel_ref = reg_ref.telemetry_sample();
                let tel_fast = reg_fast.telemetry_sample();
                assert_eq!(
                    tel_ref.steer_correction_deg.to_bits(),
                    tel_fast.steer_correction_deg.to_bits()
                );
                assert_eq!(
                    tel_ref.pedal_correction.to_bits(),
                    tel_fast.pedal_correction.to_bits()
                );
                assert_eq!(
                    tel_ref.passive_lateral_drift_m.to_bits(),
                    tel_fast.passive_lateral_drift_m.to_bits()
                );
            }
            if !reg_fast.is_open_loop() {
                assert_eq!(reg_fast.cached_dt_bits, SIM_DT.to_bits());
                assert!(reg_fast.telemetry_sample().passive_lateral_drift_m.abs() > 0.0);
            }
        }
    }
}
