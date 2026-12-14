use fs01_math::{scalar, Scalar};

pub const WHEEL_INERTIA: [Scalar; 4] = [1.15, 1.15, 1.45, 1.45];
pub const DRIVELINE_ROLL_RESIST: Scalar = 0.012;
pub const DRIVELINE_SPIN_DAMP: Scalar = 0.02;
pub const DRIVELINE_POWER_KNEE_RAD: Scalar = 150.0;
pub const DRIVELINE_MAX_OMEGA: Scalar = 400.0;
pub const DRIVELINE_LSD_DEADBAND_RAD: Scalar = 6.0;
pub const DRIVELINE_LSD_VISCOUS: Scalar = 55.0;
pub const DRIVELINE_LSD_MAX_SHARE: Scalar = 0.38;
pub const BRAKE_THROTTLE_CUT_FULL: Scalar = 0.05;

#[inline]
#[must_use]
pub fn compose_exogenous_pedals(
    u0_throttle: Scalar,
    u0_brake: Scalar,
    exc_throttle: Scalar,
    exc_brake: Scalar,
) -> (Scalar, Scalar, Scalar) {
    let brake_cut = scalar::clamp(1.0 - exc_brake / BRAKE_THROTTLE_CUT_FULL, 0.0, 1.0);
    let throttle_cut = scalar::clamp(1.0 - exc_throttle / BRAKE_THROTTLE_CUT_FULL, 0.0, 1.0);
    let open_throttle = scalar::clamp(u0_throttle * brake_cut + exc_throttle, 0.0, 1.0);
    let open_brake = scalar::clamp(u0_brake * throttle_cut + exc_brake, 0.0, 1.0);
    (open_throttle, open_brake, brake_cut)
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TorqueParams {
    pub max_drive_torque: Scalar,
    pub max_brake_torque: Scalar,
    pub brake_bias: Scalar,
    pub throttle: Scalar,
    pub brake: Scalar,
    pub wheel_omega: [Scalar; 4],
}

impl Default for TorqueParams {
    fn default() -> Self {
        Self {
            max_drive_torque: Scalar::NAN,
            max_brake_torque: Scalar::NAN,
            brake_bias: Scalar::NAN,
            throttle: Scalar::NAN,
            brake: Scalar::NAN,
            wheel_omega: [0.0; 4],
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct TorqueResult {
    pub throttle_eff: Scalar,
    pub brake_eff: Scalar,
    pub drive: [Scalar; 4],
    pub brake_cap: [Scalar; 4],
}

fn sign(value: Scalar) -> Scalar {
    if value > 0.0 {
        1.0
    } else if value < 0.0 {
        -1.0
    } else {
        value
    }
}

pub fn compute_torques(params: &TorqueParams) -> TorqueResult {
    let max_drive = if params.max_drive_torque.is_finite() {
        scalar::js_max(0.0, params.max_drive_torque)
    } else {
        4200.0
    };
    let max_brake = if params.max_brake_torque.is_finite() {
        scalar::js_max(0.0, params.max_brake_torque)
    } else {
        14000.0
    };
    let brake_bias = if params.brake_bias.is_finite() {
        scalar::clamp(params.brake_bias, 0.0, 100.0)
    } else {
        56.0
    };
    let throttle = scalar::clamp(
        if params.throttle.is_finite() {
            params.throttle
        } else {
            0.0
        },
        0.0,
        1.0,
    );
    let brake = scalar::clamp(
        if params.brake.is_finite() {
            params.brake
        } else {
            0.0
        },
        0.0,
        1.0,
    );
    let wheel_omega = params.wheel_omega;

    let omega_rear_avg = scalar::js_max(0.0, 0.5 * (wheel_omega[2] + wheel_omega[3]));
    let power_factor = if omega_rear_avg > DRIVELINE_POWER_KNEE_RAD {
        DRIVELINE_POWER_KNEE_RAD / omega_rear_avg
    } else {
        1.0
    };
    let drive_total = throttle * max_drive * power_factor;
    let delta_omega = wheel_omega[3] - wheel_omega[2];
    let excess_omega = if delta_omega.abs() > DRIVELINE_LSD_DEADBAND_RAD {
        sign(delta_omega) * (delta_omega.abs() - DRIVELINE_LSD_DEADBAND_RAD)
    } else {
        0.0
    };
    let lsd_cap = DRIVELINE_LSD_MAX_SHARE * drive_total;
    let lsd_bias = if drive_total > 0.0 {
        scalar::clamp(DRIVELINE_LSD_VISCOUS * excess_omega, -lsd_cap, lsd_cap)
    } else {
        0.0
    };

    let front_share = brake_bias / 100.0;
    let rear_share = 1.0 - front_share;
    let brake_total = brake * max_brake;
    let front_each = 0.5 * front_share * brake_total;
    let rear_each = 0.5 * rear_share * brake_total;
    TorqueResult {
        throttle_eff: throttle,
        brake_eff: brake,
        drive: [
            0.0,
            0.0,
            0.5 * drive_total + lsd_bias,
            0.5 * drive_total - lsd_bias,
        ],
        brake_cap: [front_each, front_each, rear_each, rear_each],
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WheelStepInput {
    pub omega: Scalar,
    pub drive_torque: Scalar,
    pub brake_torque_cap: Scalar,
    pub tire_fx: Scalar,
    pub normal_n: Scalar,
    pub wheel_radius: Scalar,
    pub wheel_inertia: Scalar,
    pub d_fx_domega: Scalar,
    pub v_long: Scalar,
    pub dt: Scalar,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct WheelStepResult {
    pub omega: Scalar,
    pub applied_brake: Scalar,
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn step_wheel(input: &WheelStepInput) -> WheelStepResult {
    let inertia = if input.wheel_inertia.is_finite() && input.wheel_inertia > 0.05 {
        input.wheel_inertia
    } else {
        1.25
    };
    let radius = if input.wheel_radius.is_finite() && input.wheel_radius > 0.05 {
        input.wheel_radius
    } else {
        0.36
    };
    let normal = scalar::js_max(
        0.0,
        if input.normal_n.is_finite() {
            input.normal_n
        } else {
            0.0
        },
    );
    let omega0 = if input.omega.is_finite() {
        input.omega
    } else {
        0.0
    };
    let drive = if input.drive_torque.is_finite() {
        input.drive_torque
    } else {
        0.0
    };
    let brake_cap = scalar::js_max(
        0.0,
        if input.brake_torque_cap.is_finite() {
            input.brake_torque_cap
        } else {
            0.0
        },
    );
    let tire_fx = if input.tire_fx.is_finite() {
        input.tire_fx
    } else {
        0.0
    };
    jacobian(
        input, inertia, radius, normal, omega0, drive, brake_cap, tire_fx,
    )
}

#[allow(clippy::too_many_arguments)]
fn jacobian(
    input: &WheelStepInput,
    inertia: Scalar,
    radius: Scalar,
    normal: Scalar,
    omega0: Scalar,
    drive: Scalar,
    brake_cap: Scalar,
    tire_fx: Scalar,
) -> WheelStepResult {
    let jacobian = scalar::js_max(
        0.0,
        if input.d_fx_domega.is_finite() {
            input.d_fx_domega
        } else {
            0.0
        },
    );
    let rolling = DRIVELINE_ROLL_RESIST * normal * radius * scalar::tanh(omega0 / 0.5);
    let spin_damp = DRIVELINE_SPIN_DAMP * omega0;
    let non_brake = drive - tire_fx * radius - rolling - spin_damp;
    let denom = inertia + (jacobian * radius + DRIVELINE_SPIN_DAMP) * input.dt;
    let mut trial = omega0 + (non_brake * input.dt) / denom;
    if brake_cap <= 0.0 && drive.abs() < 1e-9 && input.v_long.abs() < 0.05 && omega0 * trial < 0.0 {
        trial = 0.0;
    }
    let max_brake_delta = (brake_cap * input.dt) / denom;
    let (next, applied) = if trial.abs() <= max_brake_delta {
        (
            0.0,
            if input.dt > 1e-12 {
                (trial.abs() * denom) / input.dt
            } else {
                0.0
            },
        )
    } else {
        (trial - sign(trial) * max_brake_delta, brake_cap)
    };
    WheelStepResult {
        omega: scalar::clamp(next, -DRIVELINE_MAX_OMEGA, DRIVELINE_MAX_OMEGA),
        applied_brake: applied,
    }
}

pub const BRAKE_DISC_AMBIENT_C: Scalar = 20.0;
pub const BRAKE_DISC_MAX_C: Scalar = 1400.0;
pub const BRAKE_DISC_HEAT_CAPACITY_J_K: [Scalar; 4] = [900.0, 900.0, 750.0, 750.0];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ThermalError {
    NonFiniteInput,
    NonFiniteResult,
}
impl ThermalError {
    pub const fn code(self) -> &'static str {
        "E_NUMERICS"
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BrakeDiscThermal {
    pub temperature_c: [Scalar; 4],
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct ThermalStepResult {
    pub heat_power_w: [Scalar; 4],
    pub temperature_c: [Scalar; 4],
}

impl Default for BrakeDiscThermal {
    fn default() -> Self {
        Self::new()
    }
}

impl BrakeDiscThermal {
    pub const fn new() -> Self {
        Self {
            temperature_c: [BRAKE_DISC_AMBIENT_C; 4],
        }
    }
    pub fn reset(&mut self) {
        self.temperature_c = [BRAKE_DISC_AMBIENT_C; 4];
    }

    #[allow(clippy::too_many_arguments)]
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn step(
        &mut self,
        applied_brake: &[Scalar; 4],
        omega0: &[Scalar; 4],
        omega1: &[Scalar; 4],
        planar_vx: Scalar,
        planar_vz: Scalar,
        dt: Scalar,
        heat_enabled: bool,
    ) -> Result<ThermalStepResult, ThermalError> {
        let finite = planar_vx.is_finite()
            && planar_vz.is_finite()
            && dt.is_finite()
            && self.temperature_c.iter().all(|value| value.is_finite())
            && applied_brake.iter().all(|value| value.is_finite())
            && omega0.iter().all(|value| value.is_finite())
            && omega1.iter().all(|value| value.is_finite());
        if !finite {
            return Err(ThermalError::NonFiniteInput);
        }
        let air_speed = scalar::js_hypot2(planar_vx, planar_vz);
        let root_air = scalar::sqrt(air_speed);
        let cooling = [
            8.0 + 2.8 * root_air,
            8.0 + 2.8 * root_air,
            7.0 + 2.4 * root_air,
            7.0 + 2.4 * root_air,
        ];
        let mut heat = [0.0; 4];
        let mut next = self.temperature_c;
        for index in 0..4 {
            if heat_enabled && !(omega0[index] == 0.0 && omega1[index] == 0.0) {
                heat[index] = scalar::js_max(0.0, applied_brake[index])
                    * 0.5
                    * (omega0[index].abs() + omega1[index].abs());
            }
            let capacity = BRAKE_DISC_HEAT_CAPACITY_J_K[index];
            let h = cooling[index];
            next[index] = scalar::clamp(
                (self.temperature_c[index]
                    + dt * (heat[index] / capacity + h * BRAKE_DISC_AMBIENT_C / capacity))
                    / (1.0 + dt * h / capacity),
                BRAKE_DISC_AMBIENT_C,
                BRAKE_DISC_MAX_C,
            );
        }
        if !next.iter().all(|value| value.is_finite())
            || !heat.iter().all(|value| value.is_finite())
        {
            return Err(ThermalError::NonFiniteResult);
        }
        self.temperature_c = next;
        Ok(ThermalStepResult {
            heat_power_w: heat,
            temperature_c: next,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compose_exogenous_pedals_preserves_zero_bitwise_and_cuts_opposing_trim() {
        let u0_th = 0.2734375;
        let u0_br = 0.140625;
        let (th0, br0, cut0) = compose_exogenous_pedals(u0_th, 0.0, 0.0, 0.0);
        assert_eq!(th0.to_bits(), u0_th.to_bits());
        assert_eq!(br0.to_bits(), 0.0_f64.to_bits());
        assert_eq!(cut0.to_bits(), 1.0_f64.to_bits());

        let (th_dh, br_dh, cut_dh) = compose_exogenous_pedals(0.0, u0_br, 0.0, 0.0);
        assert_eq!(th_dh.to_bits(), 0.0_f64.to_bits());
        assert_eq!(br_dh.to_bits(), u0_br.to_bits());
        assert_eq!(cut_dh.to_bits(), 1.0_f64.to_bits());

        let (th_half, br_half, cut_half) =
            compose_exogenous_pedals(u0_th, 0.0, 0.0, 0.5 * BRAKE_THROTTLE_CUT_FULL);
        assert!((cut_half - 0.5).abs() < 1e-15);
        assert!((th_half - 0.5 * u0_th).abs() < 1e-15);
        assert!((br_half - 0.5 * BRAKE_THROTTLE_CUT_FULL).abs() < 1e-15);

        let (th_full, br_full, cut_full) =
            compose_exogenous_pedals(u0_th, 0.0, 0.0, BRAKE_THROTTLE_CUT_FULL);
        assert_eq!(cut_full, 0.0);
        assert_eq!(th_full, 0.0);
        assert_eq!(br_full, BRAKE_THROTTLE_CUT_FULL);

        let (th_heavy, br_heavy, cut_heavy) = compose_exogenous_pedals(u0_th, 0.0, 0.0, 0.85);
        assert_eq!(cut_heavy, 0.0);
        assert_eq!(th_heavy, 0.0);
        assert_eq!(br_heavy, 0.85);

        let (th_acc, br_acc, cut_acc) =
            compose_exogenous_pedals(0.0, u0_br, BRAKE_THROTTLE_CUT_FULL, 0.0);
        assert_eq!(cut_acc, 1.0);
        assert_eq!(th_acc, BRAKE_THROTTLE_CUT_FULL);
        assert_eq!(br_acc, 0.0);
    }
}
