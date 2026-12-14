extern crate alloc;

use alloc::string::String;
use fs01_math::scalar;

use crate::{
    config::{DESIGN_RIDE_HEIGHT_F, DESIGN_RIDE_HEIGHT_R, RAD},
    dynamics::{CornerEvaluation, Evaluation, Sim},
    static_solver::SpringDesign,
    suspension::{arb_virtual_work_torque, torsion_virtual_work_torque, TorsionSlopeInput},
    tire::TireStatus,
};

#[cfg(feature = "wire")]
use crate::{
    json_lite::JsonWriter, selftest::SelfTestReport,
    suspension::kinematics_sweep,
};

pub const TELEMETRY_SAMPLE_SCALAR_COUNT: usize = 87;
pub const TELEMETRY_SAMPLE_BYTE_LENGTH: usize = TELEMETRY_SAMPLE_SCALAR_COUNT * 8;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct DriverTelemetrySample {
    pub steer_correction_deg: f64,
    pub pedal_correction: f64,
    pub passive_lateral_drift_m: f64,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
#[repr(u8)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
pub enum DepartureKind {
    #[default]
    #[cfg_attr(feature = "std", serde(rename = "none"))]
    None = 0,
    #[cfg_attr(feature = "std", serde(rename = "wheel_lockup"))]
    WheelLockup = 1,
    #[cfg_attr(feature = "std", serde(rename = "rear_oversteer_spin"))]
    RearOversteerSpin = 2,
    #[cfg_attr(feature = "std", serde(rename = "front_understeer_plough"))]
    FrontUndersteerPlough = 3,
    #[cfg_attr(feature = "std", serde(rename = "bottoming_instability"))]
    BottomingInstability = 4,
}

impl DepartureKind {
    #[must_use]
    pub const fn code(self) -> u32 {
        self as u32
    }

    #[must_use]
    pub const fn from_code(code: u32) -> Self {
        match code {
            1 => Self::WheelLockup,
            2 => Self::RearOversteerSpin,
            3 => Self::FrontUndersteerPlough,
            4 => Self::BottomingInstability,
            _ => Self::None,
        }
    }

    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::WheelLockup => "wheel_lockup",
            Self::RearOversteerSpin => "rear_oversteer_spin",
            Self::FrontUndersteerPlough => "front_understeer_plough",
            Self::BottomingInstability => "bottoming_instability",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct DepartureDiagnosis {
    pub kind: DepartureKind,
    pub trigger_time_s: Option<f64>,
    pub trigger_distance_m: Option<f64>,
    pub wheel: Option<&'static str>,
    pub reason: String,
    pub detail: Option<String>,
}

impl Default for DepartureDiagnosis {
    fn default() -> Self {
        Self::none()
    }
}

impl DepartureDiagnosis {
    #[must_use]
    pub fn none() -> Self {
        Self {
            kind: DepartureKind::None,
            trigger_time_s: None,
            trigger_distance_m: None,
            wheel: None,
            reason: String::new(),
            detail: None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct FirstLockup {
    pub wheel: &'static str,
    pub speed_kph: f64,
    pub t_rel: f64,
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct ManeuverSummary {
    pub samples: usize,
    pub cplv_n: f64,
    pub min_gap_mm: f64,
    pub min_ride_height_mm: f64,
    pub bottom_ms: f64,
    pub lift_ms: f64,
    pub peak_heave_mm: f64,
    pub peak_roll_deg: f64,
    pub peak_pitch_deg: f64,
    pub settle_s: f64,
    pub brake_dist_m: f64,
    pub peak_decel_g: f64,
    pub peak_lat_g: f64,
    pub first_lockup: Option<FirstLockup>,
    pub yaw_delay_ms: f64,
    pub steady_understeer_deg: f64,
    pub peak_steer_correction_deg: f64,
    pub peak_lateral_drift_m: f64,
    pub departure: DepartureDiagnosis,
}

#[inline]
fn slope_input(corner: &CornerEvaluation, design: &SpringDesign) -> TorsionSlopeInput {
    TorsionSlopeInput {
        solved_ok: corner.solved.is_some_and(|solved| solved.ok),
        solved: corner.solved.and_then(|solved| solved.d_theta_dy),
        design: Some(design.d_theta_dy),
    }
}

#[inline]
#[must_use]
pub fn compute_sideslip_deg(evaluation: &Evaluation) -> f64 {
    let vx = evaluation.velocity.x;
    let vz = evaluation.velocity.z;
    let planar_speed = scalar::js_hypot2(vx, vz);
    if !planar_speed.is_finite() || planar_speed <= 0.5 {
        return 0.0;
    }
    let v_fwd = vx * evaluation.body_forward[0] + vz * evaluation.body_forward[1];
    let v_right = vx * evaluation.body_right[0] + vz * evaluation.body_right[1];
    scalar::atan2(v_right, v_fwd) * RAD
}

const SPIN_MIN_SPEED_KPH: f64 = 15.0;
const SPIN_MIN_BETA_DEG: f64 = 25.0;
const SPIN_INSTANT_BETA_DEG: f64 = 30.0;
const SPIN_MIN_STREAK: usize = 3;

const BOTTOM_MIN_SPEED_KPH: f64 = 20.0;
const BOTTOM_SEVERE_ROLL_DEG: f64 = 4.5;
const BOTTOM_SEVERE_PITCH_DEG: f64 = 3.5;
const BOTTOM_SEVERE_BUMP_N: f64 = 8000.0;
const BOTTOM_SEVERE_MIN_STREAK: usize = 10;
const BOTTOM_MILD_MIN_STREAK: usize = 15;

const PLOUGH_MIN_SPEED_KPH: f64 = 25.0;
const PLOUGH_MIN_STEER_DEG: f64 = 3.0;
const PLOUGH_MIN_UNDERSTEER_DEG: f64 = 6.0;
const PLOUGH_MIN_FRONT_USAGE: f64 = 0.90;
const PLOUGH_MAX_REAR_USAGE: f64 = 0.88;
const PLOUGH_MIN_STREAK: usize = 10;

const LOCK_MIN_SPEED_KPH: f64 = 15.0;
const LOCK_MIN_STREAK: usize = 10;

#[inline]
fn is_rear_oversteer_spin(speed_kph: f64, beta_abs: f64) -> bool {
    speed_kph > SPIN_MIN_SPEED_KPH && beta_abs > SPIN_MIN_BETA_DEG
}

#[inline]
fn is_bottoming_at_speed(bottomed: bool, speed_kph: f64) -> bool {
    bottomed && speed_kph > BOTTOM_MIN_SPEED_KPH
}

#[inline]
fn is_severe_bottoming(
    bottomed: bool,
    speed_kph: f64,
    roll_abs: f64,
    pitch_abs: f64,
    max_bump: f64,
) -> bool {
    is_bottoming_at_speed(bottomed, speed_kph)
        && (roll_abs > BOTTOM_SEVERE_ROLL_DEG
            || pitch_abs > BOTTOM_SEVERE_PITCH_DEG
            || max_bump > BOTTOM_SEVERE_BUMP_N)
}

#[inline]
fn is_front_understeer_plough(
    speed_kph: f64,
    steer_abs: f64,
    understeer_deg: f64,
    front_usage: f64,
    rear_usage: f64,
) -> bool {
    speed_kph > PLOUGH_MIN_SPEED_KPH
        && steer_abs > PLOUGH_MIN_STEER_DEG
        && understeer_deg > PLOUGH_MIN_UNDERSTEER_DEG
        && front_usage > PLOUGH_MIN_FRONT_USAGE
        && rear_usage < PLOUGH_MAX_REAR_USAGE
}

#[inline]
fn is_wheel_lockup(lock_code: u32, speed_kph: f64) -> bool {
    (1..=4).contains(&lock_code) && speed_kph > LOCK_MIN_SPEED_KPH
}

#[inline]
fn outside_front_wheel(ay_g: f64, steer_deg: f64) -> Option<&'static str> {
    if ay_g.abs() > 0.05 {
        Some(if ay_g > 0.0 { "FL" } else { "FR" })
    } else if steer_deg.abs() > 0.1 {
        Some(if steer_deg > 0.0 { "FR" } else { "FL" })
    } else {
        None
    }
}

struct InstantDepartureInput {
    speed_kph: f64,
    sideslip_deg: f64,
    understeer_deg: f64,
    steer_deg: f64,
    bottomed: bool,
    lock_code: u32,
    front_usage: f64,
    rear_usage: f64,
}

#[inline]
fn classify_instant_departure(input: InstantDepartureInput) -> DepartureKind {
    if is_rear_oversteer_spin(input.speed_kph, input.sideslip_deg.abs()) {
        return DepartureKind::RearOversteerSpin;
    }
    if is_bottoming_at_speed(input.bottomed, input.speed_kph) {
        return DepartureKind::BottomingInstability;
    }
    if is_front_understeer_plough(
        input.speed_kph,
        input.steer_deg.abs(),
        input.understeer_deg,
        input.front_usage,
        input.rear_usage,
    ) {
        return DepartureKind::FrontUndersteerPlough;
    }
    if is_wheel_lockup(input.lock_code, input.speed_kph) {
        return DepartureKind::WheelLockup;
    }
    DepartureKind::None
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn write_telemetry_sample_into(
    sim: &Sim,
    evaluation: &Evaluation,
    sample_seq: u64,
    segment: u32,
    out: &mut [f64; TELEMETRY_SAMPLE_SCALAR_COUNT],
) {
    write_telemetry_sample_with_driver_into(
        sim,
        evaluation,
        DriverTelemetrySample::default(),
        sample_seq,
        segment,
        out,
    );
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn write_telemetry_sample_with_driver_into(
    sim: &Sim,
    evaluation: &Evaluation,
    driver: DriverTelemetrySample,
    sample_seq: u64,
    segment: u32,
    out: &mut [f64; TELEMETRY_SAMPLE_SCALAR_COUNT],
) {
    let corners = &evaluation.corners;
    let reference = &sim.reference;
    let rh_f =
        DESIGN_RIDE_HEIGHT_F + 0.5 * (corners[0].corner_rel_y + corners[1].corner_rel_y) * 1000.0;
    let rh_r =
        DESIGN_RIDE_HEIGHT_R + 0.5 * (corners[2].corner_rel_y + corners[3].corner_rel_y) * 1000.0;
    let wheel_r = if reference.dims.r > 0.05 {
        reference.dims.r
    } else {
        0.355
    };
    let speed_kph = scalar::js_hypot2(sim.state.velocity.x, sim.state.velocity.z) * 3.6;
    let alpha_f = 0.5 * (corners[0].tire.alpha_deg + corners[1].tire.alpha_deg);
    let alpha_r = 0.5 * (corners[2].tire.alpha_deg + corners[3].tire.alpha_deg);
    let understeer_deg =
        if speed_kph > 10.0 && scalar::js_max(alpha_f.abs(), alpha_r.abs()) > 0.4 {
            alpha_f.abs() - alpha_r.abs()
        } else {
            0.0
        };
    let sideslip_deg = compute_sideslip_deg(evaluation);
    let pitch_deg = evaluation.euler.y * RAD;
    let roll_deg = evaluation.euler.z * RAD;

    let mut lifted = false;
    let mut bottomed = rh_f <= 0.0 || rh_r <= 0.0;
    let mut lock_code = 0_u32;
    let mut usages = [0.0_f64; 4];

    for i in 0..4 {
        let c = &corners[i];
        let design = &reference.spring_design[i];
        let load = scalar::js_max(0.0, c.force);
        if load <= 1.0 {
            lifted = true;
        }
        if c.remaining_gap_mm <= 0.0 {
            bottomed = true;
        }
        if lock_code == 0 && c.tire.status == TireStatus::Lock {
            lock_code = (i as u32) + 1;
        }
        let bump_f = scalar::js_max(0.0, c.bump_stop_force);
        out[12 + i] = load;
        out[16 + i] = c.road_y * 1000.0;
        out[20 + i] = -c.corner_rel_y * 1000.0;
        out[24 + i] = c.remaining_gap_mm;
        out[28 + i] = c.spring_force;
        out[32 + i] = c.damping_force;
        out[36 + i] = c.arb_force;
        out[40 + i] = bump_f;
        out[45 + i] = sim.state.wheel_omega[i] * wheel_r * 3.6;
        let fx = c.tire.fx;
        let fy = c.tire.fy;
        let fmax = scalar::js_max(0.0, c.tire.f_max);
        let usage = if fmax > 1e-6 {
            scalar::js_hypot2(fx, fy) / fmax
        } else {
            0.0
        };
        usages[i] = usage;
        out[56 + i] = fx;
        out[60 + i] = fy;
        out[64 + i] = fmax;
        out[68 + i] = usage;

        let torsion_ratio = if i < 2 {
            reference.torsion_ratio.front
        } else {
            reference.torsion_ratio.rear
        };
        let rocker_angle = c
            .solved
            .and_then(|s| s.rocker_angle.is_finite().then_some(s.rocker_angle))
            .or_else(|| {
                sim.corner_seed[i]
                    .and_then(|s| s.rocker_angle.is_finite().then_some(s.rocker_angle))
            });
        out[72 + i] = torsion_virtual_work_torque(
            Some(design.torsion_rate),
            rocker_angle,
            design.ref_angle,
            design.rocker_angle0,
            c.spring_force,
            reference.base_loads[i],
            torsion_ratio,
        )
        .total;

        out[78 + i] = evaluation.grip_scale[i];
    }

    for (axle, (left, right)) in [(0_usize, 1_usize), (2_usize, 3_usize)]
        .into_iter()
        .enumerate()
    {
        let right_design = &reference.suspension.corners[right].design;
        let (rate, lever_m, default_r_arm, default_s_th) = if axle == 0 {
            (
                reference.arb_rate.front,
                right_design.arb_arm_length,
                0.039_446,
                right_design.nominal_rocker_gain,
            )
        } else {
            (
                reference.arb_rate.rear,
                right_design.arb_arm_length,
                0.040_249,
                right_design.nominal_rocker_gain,
            )
        };
        out[76 + axle] = arb_virtual_work_torque(
            rate,
            corners[right].arb_force,
            lever_m,
            Some(reference.suspension.corners[right].design.arb_arm),
            default_r_arm,
            slope_input(&corners[left], &reference.spring_design[left]),
            slope_input(&corners[right], &reference.spring_design[right]),
            default_s_th,
        );
    }

    let front_usage = 0.5 * (usages[0] + usages[1]);
    let rear_usage = 0.5 * (usages[2] + usages[3]);
    let departure_kind = classify_instant_departure(InstantDepartureInput {
        speed_kph,
        sideslip_deg,
        understeer_deg,
        steer_deg: sim.steer_applied,
        bottomed,
        lock_code,
        front_usage,
        rear_usage,
    });

    let exc_active = sim.program_is_active();
    let flags = u32::from(bottomed)
        | (u32::from(lifted) << 1)
        | (u32::from(exc_active) << 2)
        | (lock_code << 3)
        | (departure_kind.code() << 6);

    out[0] = sample_seq as f64;
    out[1] = sim.time;
    out[2] = sim.step_count as f64;
    out[3] = f64::from(segment);
    out[4] = f64::from(flags);
    out[5] = evaluation.ref_pos.y * 1000.0;
    out[6] = pitch_deg;
    out[7] = roll_deg;
    out[8] = rh_f;
    out[9] = rh_r;
    out[10] = sim.state.position.x;
    out[11] = sim.state.position.z;
    out[44] = speed_kph;
    out[49] = evaluation.accel_long_g;
    out[50] = evaluation.accel_lat_g;
    out[51] = evaluation.omega_road.y * RAD;
    out[52] = understeer_deg;
    out[53] = sim.steer_applied;
    out[54] = scalar::js_max(0.0, evaluation.aero.downforce_n);
    out[55] = scalar::js_max(0.0, evaluation.aero.drag_n);
    out[82] = sideslip_deg;
    out[83] = evaluation.aero.aero_balance_pct;
    out[84] = fin0(driver.steer_correction_deg);
    out[85] = scalar::clamp(fin0(driver.pedal_correction), -1.0, 1.0);
    out[86] = fin0(driver.passive_lateral_drift_m);
}

#[inline]
fn fin0(v: f64) -> f64 {
    if v.is_finite() { v } else { 0.0 }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn diagnose_departure(packed: &[f64]) -> DepartureDiagnosis {
    const WHEEL_NAMES: [&str; 4] = ["FL", "FR", "RL", "RR"];
    let n = packed.len() / TELEMETRY_SAMPLE_SCALAR_COUNT;
    if n == 0 {
        return DepartureDiagnosis::none();
    }
    let first: &[f64; TELEMETRY_SAMPLE_SCALAR_COUNT] = match packed[..TELEMETRY_SAMPLE_SCALAR_COUNT]
        .try_into()
    {
        Ok(f) => f,
        Err(_) => return DepartureDiagnosis::none(),
    };
    let mut prev_x = first[10];
    let mut prev_z = first[11];
    let mut dist_m = 0.0_f64;

    let mut lock_streaks = [0_usize; 4];
    let mut lock_starts = [(0.0_f64, 0.0_f64); 4];

    let mut spin_streak = 0_usize;
    let mut spin_start_t = 0.0_f64;
    let mut spin_start_d = 0.0_f64;

    let mut plough_streak = 0_usize;
    let mut plough_start_t = 0.0_f64;
    let mut plough_start_d = 0.0_f64;
    let mut plough_wheel: Option<&'static str> = None;

    let mut severe_bottom_streak = 0_usize;
    let mut severe_bottom_start_t = 0.0_f64;
    let mut severe_bottom_start_d = 0.0_f64;

    let mut mild_bottom_streak = 0_usize;
    let mut mild_bottom_start_t = 0.0_f64;
    let mut mild_bottom_start_d = 0.0_f64;

    let mut first_spin: Option<(f64, f64)> = None;
    let mut first_bottom: Option<(f64, f64)> = None;
    let mut first_plough: Option<(f64, f64, Option<&'static str>)> = None;
    let mut first_lock: Option<(f64, f64, Option<&'static str>)> = None;

    for (i, chunk) in packed
        .chunks_exact(TELEMETRY_SAMPLE_SCALAR_COUNT)
        .enumerate()
    {
        let Ok(s): Result<&[f64; TELEMETRY_SAMPLE_SCALAR_COUNT], _> = chunk.try_into() else {
            continue;
        };
        if i > 0 {
            if s[10].is_finite() && prev_x.is_finite() && s[11].is_finite() && prev_z.is_finite() {
                dist_m += scalar::js_hypot2(s[10] - prev_x, s[11] - prev_z);
            } else {
                dist_m += (fin0(s[44]) / 3.6) * 0.01;
            }
        }
        prev_x = s[10];
        prev_z = s[11];

        let t_s = fin0(s[1]);
        let flags = s[4] as u32;
        let bottomed = (flags & 1) != 0;
        let lock_code = (flags >> 3) & 7;
        let spd = fin0(s[44]);
        let ay_g = fin0(s[50]);
        let beta_abs = fin0(s[82]).abs();
        let roll_abs = fin0(s[7]).abs();
        let pitch_abs = fin0(s[6]).abs();
        let steer_deg = fin0(s[53]);
        let steer_abs = steer_deg.abs();
        let understeer = fin0(s[52]);
        let max_bump = scalar::js_max(
            scalar::js_max(fin0(s[40]), fin0(s[41])),
            scalar::js_max(fin0(s[42]), fin0(s[43])),
        );
        let front_usage = 0.5 * (fin0(s[68]) + fin0(s[69]));
        let rear_usage = 0.5 * (fin0(s[70]) + fin0(s[71]));

        if is_rear_oversteer_spin(spd, beta_abs) {
            if spin_streak == 0 {
                spin_start_t = t_s;
                spin_start_d = dist_m;
            }
            spin_streak += 1;
            if first_spin.is_none()
                && (spin_streak >= SPIN_MIN_STREAK || beta_abs > SPIN_INSTANT_BETA_DEG)
            {
                first_spin = Some((spin_start_t, spin_start_d));
            }
        } else {
            spin_streak = 0;
        }

        if is_severe_bottoming(bottomed, spd, roll_abs, pitch_abs, max_bump) {
            if severe_bottom_streak == 0 {
                severe_bottom_start_t = t_s;
                severe_bottom_start_d = dist_m;
            }
            severe_bottom_streak += 1;
            if first_bottom.is_none() && severe_bottom_streak >= BOTTOM_SEVERE_MIN_STREAK {
                first_bottom = Some((severe_bottom_start_t, severe_bottom_start_d));
            }
        } else {
            severe_bottom_streak = 0;
        }

        if is_bottoming_at_speed(bottomed, spd) {
            if mild_bottom_streak == 0 {
                mild_bottom_start_t = t_s;
                mild_bottom_start_d = dist_m;
            }
            mild_bottom_streak += 1;
            if first_bottom.is_none() && mild_bottom_streak >= BOTTOM_MILD_MIN_STREAK {
                first_bottom = Some((mild_bottom_start_t, mild_bottom_start_d));
            }
        } else {
            mild_bottom_streak = 0;
        }

        if is_front_understeer_plough(spd, steer_abs, understeer, front_usage, rear_usage) {
            if plough_streak == 0 {
                plough_start_t = t_s;
                plough_start_d = dist_m;
                plough_wheel = outside_front_wheel(ay_g, steer_deg);
            } else if plough_wheel.is_none() {
                plough_wheel = outside_front_wheel(ay_g, steer_deg);
            }
            plough_streak += 1;
            if first_plough.is_none() && plough_streak >= PLOUGH_MIN_STREAK {
                first_plough = Some((plough_start_t, plough_start_d, plough_wheel));
            }
        } else {
            plough_streak = 0;
            plough_wheel = None;
        }

        let active_lock_idx = if is_wheel_lockup(lock_code, spd) {
            Some((lock_code - 1) as usize)
        } else {
            None
        };
        for (w, (streak, start)) in lock_streaks
            .iter_mut()
            .zip(lock_starts.iter_mut())
            .enumerate()
        {
            if active_lock_idx == Some(w) {
                if *streak == 0 {
                    *start = (t_s, dist_m);
                }
                *streak += 1;
                if first_lock.is_none() && *streak >= LOCK_MIN_STREAK {
                    first_lock = Some((start.0, start.1, Some(WHEEL_NAMES[w])));
                }
            } else {
                *streak = 0;
            }
        }
    }

    if let Some((t, d)) = first_spin {
        return DepartureDiagnosis {
            kind: DepartureKind::RearOversteerSpin,
            trigger_time_s: Some(t),
            trigger_distance_m: Some(d),
            wheel: None,
            reason: String::from("Rear axle saturated: chassis sideslip exceeded 25 deg"),
            detail: Some(String::from("|beta| > 25 deg")),
        };
    }
    if let Some((t, d)) = first_bottom {
        return DepartureDiagnosis {
            kind: DepartureKind::BottomingInstability,
            trigger_time_s: Some(t),
            trigger_distance_m: Some(d),
            wheel: None,
            reason: String::from("Sustained plank/bump-stop bottoming instability"),
            detail: Some(String::from("remGapMm <= 0 at speed")),
        };
    }
    if let Some((t, d, wheel)) = first_plough {
        return DepartureDiagnosis {
            kind: DepartureKind::FrontUndersteerPlough,
            trigger_time_s: Some(t),
            trigger_distance_m: Some(d),
            wheel,
            reason: String::from("Front axle saturated: sustained understeer plough"),
            detail: Some(String::from("front tire usage > 90% with excess understeer")),
        };
    }
    if let Some((t, d, wheel)) = first_lock {
        return DepartureDiagnosis {
            kind: DepartureKind::WheelLockup,
            trigger_time_s: Some(t),
            trigger_distance_m: Some(d),
            wheel,
            reason: String::from("Sustained wheel lockup exceeding brake grip limit"),
            detail: Some(String::from("wheel locked >= 100 ms above 15 km/h")),
        };
    }
    DepartureDiagnosis::none()
}

#[inline]
#[must_use]
pub fn active_brake_state(sim: &Sim, evaluation: &Evaluation) -> (bool, bool) {
    let speed_kph = scalar::js_hypot2(sim.state.velocity.x, sim.state.velocity.z) * 3.6;
    let brake_eff = if evaluation.brake_eff.is_finite() {
        evaluation.brake_eff
    } else {
        0.0
    };
    let brake_cmd_raw = sim
        .step_override
        .and_then(|ov| ov.actuator.map(|a| a.brake))
        .unwrap_or_else(|| {
            sim.program
                .as_ref()
                .and_then(|rt| {
                    let ps = rt.evaluate(sim.time, sim.reference.dims.l);
                    if ps.active { ps.brake } else { None }
                })
                .unwrap_or_else(|| {
                    sim.step_override
                        .and_then(|ov| ov.brake)
                        .unwrap_or(sim.driver_input.brake)
                })
        });
    let brake_cmd = if brake_cmd_raw.is_finite() {
        brake_cmd_raw
    } else {
        0.0
    };
    let brake_applied = brake_cmd > 1e-3 || brake_eff > 1e-3;
    let trigger = speed_kph > 5.0
        && (brake_eff > 0.01
            || brake_cmd > 0.01
            || (brake_applied && evaluation.accel_long_g < -0.25));
    let active = speed_kph > 0.5 && brake_applied;
    (trigger, active)
}

#[inline]
fn sample_braking_state(
    s: &[f64; TELEMETRY_SAMPLE_SCALAR_COUNT],
    spd: f64,
    ax_g: f64,
    lock_code: u32,
) -> (bool, bool) {
    let lock_active = (1..=4).contains(&lock_code);
    let l0 = scalar::js_max(0.0, fin0(s[12]));
    let l1 = scalar::js_max(0.0, fin0(s[13]));
    let l2 = scalar::js_max(0.0, fin0(s[14]));
    let l3 = scalar::js_max(0.0, fin0(s[15]));
    let sum_loads = l0 + l1 + l2 + l3;
    let front_loads = l0 + l1;
    let fx0 = fin0(s[56]);
    let fx1 = fin0(s[57]);
    let fx2 = fin0(s[58]);
    let fx3 = fin0(s[59]);
    let sum_fx = fx0 + fx1 + fx2 + fx3;
    let front_fx = fx0 + fx1;
    let abs_fx_sum = fx0.abs() + fx1.abs() + fx2.abs() + fx3.abs();
    let downforce_n = scalar::js_max(0.0, fin0(s[54]));
    let drag_n = scalar::js_max(0.0, fin0(s[55]));

    if sum_loads > 1.0 && abs_fx_sum > 1e-6 {
        let decelerating = ax_g < -0.05 && sum_fx < 0.0;
        let trigger_force = lock_active
            || (decelerating
                && ((-sum_fx > 0.04 * sum_loads + 160.0)
                    || (-front_fx > 0.04 * front_loads + 100.0)));
        let active_force = lock_active
            || (decelerating
                && ((-sum_fx > 0.03 * sum_loads + 120.0)
                    || (-front_fx > 0.03 * front_loads + 80.0)));
        (spd > 5.0 && trigger_force, spd > 0.5 && active_force)
    } else if sum_loads > 1.0 && drag_n > 1e-6 {
        let static_weight = scalar::js_max(1000.0, sum_loads - downforce_n);
        let coast_decel_g = (drag_n + 0.015 * sum_loads) / static_weight;
        let net_brake_g = -ax_g - coast_decel_g;
        (
            spd > 5.0 && (lock_active || net_brake_g > 0.15),
            spd > 0.5 && (lock_active || net_brake_g > 0.08),
        )
    } else {
        (
            spd > 5.0 && (lock_active || ax_g < -0.25),
            spd > 0.5 && (lock_active || ax_g < -0.20),
        )
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn compute_maneuver_summary(
    packed: &[f64],
    excitation_duration: Option<f64>,
) -> Option<ManeuverSummary> {
    compute_maneuver_summary_with_brake_states(packed, excitation_duration, None)
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn compute_maneuver_summary_with_brake_states(
    packed: &[f64],
    excitation_duration: Option<f64>,
    brake_states: Option<&[(bool, bool)]>,
) -> Option<ManeuverSummary> {
    let n = packed.len() / TELEMETRY_SAMPLE_SCALAR_COUNT;
    if n == 0 {
        return None;
    }
    let chunks = packed.chunks_exact(TELEMETRY_SAMPLE_SCALAR_COUNT);
    let first: &[f64; TELEMETRY_SAMPLE_SCALAR_COUNT] = packed[..TELEMETRY_SAMPLE_SCALAR_COUNT]
        .try_into()
        .ok()?;
    let heave0 = first[5];
    let pitch0 = first[6];
    let roll0 = first[7];
    let mut mean_loads = [0.0_f64; 4];
    let mut min_gap_mm = f64::INFINITY;
    let mut min_ride_height_mm = f64::INFINITY;
    let mut bottom_count = 0_usize;
    let mut lift_count = 0_usize;
    let mut peak_heave_mm = 0.0_f64;
    let mut peak_pitch_deg = 0.0_f64;
    let mut peak_roll_deg = 0.0_f64;
    let mut peak_decel_g = 0.0_f64;
    let mut peak_lat_g = 0.0_f64;
    let mut first_lockup: Option<FirstLockup> = None;
    let mut braking_active = false;
    let mut brake_dist_m = 0.0_f64;
    let mut max_yaw_rate_deg = 0.0_f64;
    let mut steer_start_t: Option<f64> = None;
    let mut understeer_sum = 0.0_f64;
    let mut understeer_count = 0_usize;
    let mut peak_steer_correction_deg = 0.0_f64;
    let mut peak_lateral_drift_m = 0.0_f64;
    let mut prev_x = first[10];
    let mut prev_z = first[11];

    const WHEEL_NAMES: [&str; 4] = ["FL", "FR", "RL", "RR"];

    for (i, chunk) in chunks.clone().enumerate() {
        let Ok(s): Result<&[f64; TELEMETRY_SAMPLE_SCALAR_COUNT], _> = chunk.try_into() else {
            continue;
        };
        let t_rel = i as f64 * 0.01;
        for c in 0..4 {
            mean_loads[c] += s[12 + c];
            if s[24 + c] < min_gap_mm {
                min_gap_mm = s[24 + c];
            }
        }
        let min_rh = scalar::js_min(s[8], s[9]);
        if min_rh < min_ride_height_mm {
            min_ride_height_mm = min_rh;
        }
        let flags = s[4] as u32;
        if (flags & 1) != 0 {
            bottom_count += 1;
        }
        if (flags & 2) != 0 {
            lift_count += 1;
        }
        peak_heave_mm = scalar::js_max(peak_heave_mm, (s[5] - heave0).abs());
        peak_pitch_deg = scalar::js_max(peak_pitch_deg, (s[6] - pitch0).abs());
        peak_roll_deg = scalar::js_max(peak_roll_deg, (s[7] - roll0).abs());
        let spd = fin0(s[44]);
        let ax_g = fin0(s[49]);
        let ay_g = fin0(s[50]);
        let yr = fin0(s[51]).abs();
        if -ax_g > peak_decel_g {
            peak_decel_g = -ax_g;
        }
        if ay_g.abs() > peak_lat_g {
            peak_lat_g = ay_g.abs();
        }
        if yr > max_yaw_rate_deg {
            max_yaw_rate_deg = yr;
        }
        let lock_code = (flags >> 3) & 7;
        if first_lockup.is_none() && (1..=4).contains(&lock_code) {
            first_lockup = Some(FirstLockup {
                wheel: WHEEL_NAMES[(lock_code - 1) as usize],
                speed_kph: spd,
                t_rel,
            });
        }
        let (brake_trigger, brake_continue) = brake_states
            .and_then(|states| states.get(i).copied())
            .unwrap_or_else(|| sample_braking_state(s, spd, ax_g, lock_code));
        if !braking_active {
            if brake_trigger {
                braking_active = true;
            }
        } else if brake_continue {
            if s[10].is_finite() && prev_x.is_finite() && s[11].is_finite() && prev_z.is_finite() {
                brake_dist_m += scalar::js_hypot2(s[10] - prev_x, s[11] - prev_z);
            } else {
                brake_dist_m += (spd / 3.6) * 0.01;
            }
        } else {
            braking_active = false;
        }
        prev_x = s[10];
        prev_z = s[11];
        if steer_start_t.is_none() && s[53].is_finite() && s[53].abs() > 0.5 {
            steer_start_t = Some(t_rel);
        }
        if ay_g.abs() > 0.35 && s[52].is_finite() {
            understeer_sum += s[52];
            understeer_count += 1;
        }
        peak_steer_correction_deg =
            scalar::js_max(peak_steer_correction_deg, fin0(s[84]).abs());
        peak_lateral_drift_m = scalar::js_max(peak_lateral_drift_m, fin0(s[86]).abs());
    }

    let count = n as f64;
    for mean in &mut mean_loads {
        *mean /= count;
    }
    let mut var_sum = 0.0_f64;
    let yaw_target = if steer_start_t.is_some() && max_yaw_rate_deg > 5.0 {
        Some((steer_start_t.unwrap_or(0.0), max_yaw_rate_deg * 0.5))
    } else {
        None
    };
    let mut yaw_delay_ms = 0.0_f64;
    let mut yaw_found = false;
    struct SettleConfig {
        end_t: f64,
        heave_ref: f64,
        pitch_ref: f64,
        roll_ref: f64,
        tol_h: f64,
        tol_p: f64,
        tol_r: f64,
    }
    let settle_cfg = excitation_duration
        .filter(|d| d.is_finite())
        .map(|d| scalar::js_max(0.0, d))
        .and_then(|end_t| {
            let tail_start = (0..n).find(|&i| i as f64 * 0.01 >= end_t)?;
            let tail_len = n - tail_start;
            let ref_count = tail_len.min(10);
            let ref_start = n - ref_count;
            let mut sum_h = 0.0_f64;
            let mut sum_p = 0.0_f64;
            let mut sum_r = 0.0_f64;
            let mut cnt_h = 0_usize;
            let mut cnt_p = 0_usize;
            let mut cnt_r = 0_usize;
            for idx in ref_start..n {
                let base = idx * TELEMETRY_SAMPLE_SCALAR_COUNT;
                if packed[base + 5].is_finite() {
                    sum_h += packed[base + 5];
                    cnt_h += 1;
                }
                if packed[base + 6].is_finite() {
                    sum_p += packed[base + 6];
                    cnt_p += 1;
                }
                if packed[base + 7].is_finite() {
                    sum_r += packed[base + 7];
                    cnt_r += 1;
                }
            }
            let heave_ref = if cnt_h > 0 {
                sum_h / cnt_h as f64
            } else {
                heave0
            };
            let pitch_ref = if cnt_p > 0 {
                sum_p / cnt_p as f64
            } else {
                pitch0
            };
            let roll_ref = if cnt_r > 0 {
                sum_r / cnt_r as f64
            } else {
                roll0
            };
            let mut post_peak_h = 0.0_f64;
            let mut post_peak_p = 0.0_f64;
            let mut post_peak_r = 0.0_f64;
            for idx in tail_start..n {
                let base = idx * TELEMETRY_SAMPLE_SCALAR_COUNT;
                if packed[base + 5].is_finite() {
                    post_peak_h = scalar::js_max(post_peak_h, (packed[base + 5] - heave_ref).abs());
                }
                if packed[base + 6].is_finite() {
                    post_peak_p = scalar::js_max(post_peak_p, (packed[base + 6] - pitch_ref).abs());
                }
                if packed[base + 7].is_finite() {
                    post_peak_r = scalar::js_max(post_peak_r, (packed[base + 7] - roll_ref).abs());
                }
            }
            Some(SettleConfig {
                end_t,
                heave_ref,
                pitch_ref,
                roll_ref,
                tol_h: scalar::js_max(0.25, post_peak_h * 0.1),
                tol_p: scalar::js_max(0.03, post_peak_p * 0.1),
                tol_r: scalar::js_max(0.03, post_peak_r * 0.1),
            })
        });
    let mut last_exceed = settle_cfg.as_ref().map_or(0.0, |cfg| cfg.end_t);

    for (i, chunk) in chunks.enumerate() {
        let Ok(s): Result<&[f64; TELEMETRY_SAMPLE_SCALAR_COUNT], _> = chunk.try_into() else {
            continue;
        };
        for c in 0..4 {
            let diff = s[12 + c] - mean_loads[c];
            var_sum += diff * diff;
        }
        let t_rel = i as f64 * 0.01;
        if !yaw_found {
            if let Some((start, target)) = yaw_target {
                if t_rel >= start && s[51].abs() >= target {
                    yaw_delay_ms = scalar::js_max(0.0, (t_rel - start) * 1000.0);
                    yaw_found = true;
                }
            }
        }
        if let Some(cfg) = &settle_cfg {
            if t_rel >= cfg.end_t
                && ((s[5] - cfg.heave_ref).abs() > cfg.tol_h
                    || (s[6] - cfg.pitch_ref).abs() > cfg.tol_p
                    || (s[7] - cfg.roll_ref).abs() > cfg.tol_r)
            {
                last_exceed = t_rel;
            }
        }
    }
    let cplv_n = scalar::sqrt(var_sum / (4.0 * count));
    let steady_understeer_deg = if understeer_count > 0 {
        understeer_sum / understeer_count as f64
    } else {
        0.0
    };
    let settle_s = settle_cfg
        .as_ref()
        .map_or(0.0, |cfg| scalar::js_max(0.0, last_exceed - cfg.end_t));
    let departure = diagnose_departure(packed);

    Some(ManeuverSummary {
        samples: n,
        cplv_n,
        min_gap_mm: if min_gap_mm.is_finite() {
            min_gap_mm
        } else {
            50.0
        },
        min_ride_height_mm: if min_ride_height_mm.is_finite() {
            min_ride_height_mm
        } else {
            30.0
        },
        bottom_ms: bottom_count as f64 * 10.0,
        lift_ms: lift_count as f64 * 10.0,
        peak_heave_mm,
        peak_roll_deg,
        peak_pitch_deg,
        settle_s,
        brake_dist_m,
        peak_decel_g,
        peak_lat_g,
        first_lockup,
        yaw_delay_ms,
        steady_understeer_deg,
        peak_steer_correction_deg,
        peak_lateral_drift_m,
        departure,
    })
}

#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn write_departure_diagnosis_json(w: &mut JsonWriter, diag: &DepartureDiagnosis) {
    w.begin_obj();
    w.field_str("kind", diag.kind.as_str());
    w.field_opt_f64("triggerTimeS", diag.trigger_time_s);
    w.field_opt_f64("triggerDistanceM", diag.trigger_distance_m);
    w.key("wheel");
    match diag.wheel {
        Some(wheel) => w.str(wheel),
        None => w.null(),
    }
    w.field_str("reason", &diag.reason);
    w.key("detail");
    match diag.detail.as_deref() {
        Some(detail) => w.str(detail),
        None => w.null(),
    }
    w.end_obj();
}

#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn write_maneuver_summary_json(w: &mut JsonWriter, summary: Option<&ManeuverSummary>) {
    let Some(s) = summary else {
        w.null();
        return;
    };
    w.begin_obj();
    w.field_usize("samples", s.samples);
    w.fields_f64(
        "cplvN,minGapMm,minRideHeightMm,bottomMs,liftMs,peakHeaveMm,peakRollDeg,peakPitchDeg,settleS,brakeDistM,peakDecelG,peakLatG",
        &[
            s.cplv_n,
            s.min_gap_mm,
            s.min_ride_height_mm,
            s.bottom_ms,
            s.lift_ms,
            s.peak_heave_mm,
            s.peak_roll_deg,
            s.peak_pitch_deg,
            s.settle_s,
            s.brake_dist_m,
            s.peak_decel_g,
            s.peak_lat_g,
        ],
    );
    w.key("firstLockup");
    match s.first_lockup {
        None => w.null(),
        Some(lock) => {
            w.begin_obj();
            w.field_str("wheel", lock.wheel);
            w.field_f64("speedKph", lock.speed_kph);
            w.field_f64("tRel", lock.t_rel);
            w.end_obj();
        }
    }
    w.fields_f64(
        "yawDelayMs,steadyUndersteerDeg,peakSteerCorrectionDeg,peakLateralDriftM",
        &[
            s.yaw_delay_ms,
            s.steady_understeer_deg,
            s.peak_steer_correction_deg,
            s.peak_lateral_drift_m,
        ],
    );
    w.key("departure");
    write_departure_diagnosis_json(w, &s.departure);
    w.end_obj();
}

#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn write_static_features_json(w: &mut JsonWriter, sim: &Sim) {
    let reference = &sim.reference;
    let sf = &reference.static_features;
    w.begin_obj();
    w.fields_f64(
        "frontWeightPct,frontRollStiffnessPct,aeroBalancePct,aeroLevel,aeroClA,aeroCdA,downforceAt300N,dragAt300N",
        &[
            sf.front_weight_pct,
            sf.front_roll_stiffness_pct,
            sf.aero_balance_pct,
            sf.aero_level,
            sf.aero_cl_a,
            sf.aero_cd_a,
            sf.downforce_at300_n,
            sf.drag_at300_n,
        ],
    );
    w.key("frequencies");
    w.begin_obj();
    w.fields_f64(
        "heave,roll,pitch",
        &[sf.frequencies.heave, sf.frequencies.roll, sf.frequencies.pitch],
    );
    w.end_obj();
    w.field_f64("heaveDampingRatio", sf.heave_damping_ratio);
    w.key("dampingRatio");
    w.begin_obj();
    w.fields_f64("front,rear", &[sf.damping_ratio.front, sf.damping_ratio.rear]);
    w.end_obj();
    w.key("wheelRateNPerMm");
    w.begin_obj();
    w.fields_f64(
        "front,rear",
        &[sf.wheel_rate_n_per_mm.front, sf.wheel_rate_n_per_mm.rear],
    );
    w.end_obj();
    w.key("motionRatio");
    w.begin_obj();
    w.fields_f64("front,rear", &[sf.motion_ratio.front, sf.motion_ratio.rear]);
    w.end_obj();
    w.key("rideHeightStaticMm");
    w.begin_obj();
    w.fields_f64(
        "front,rear",
        &[sf.ride_height_static_mm.front, sf.ride_height_static_mm.rear],
    );
    w.end_obj();
    w.key("bumpStopGapMm");
    w.begin_obj();
    w.fields_f64(
        "front,rear",
        &[sf.bump_stop_gap_mm.front, sf.bump_stop_gap_mm.rear],
    );
    w.end_obj();
    w.key("staticCamberDeg");
    w.begin_obj();
    w.fields_f64(
        "front,rear",
        &[sf.static_camber_deg.front, sf.static_camber_deg.rear],
    );
    w.end_obj();
    w.key("staticToeDeg");
    w.begin_obj();
    w.fields_f64(
        "front,rear",
        &[sf.static_toe_deg.front, sf.static_toe_deg.rear],
    );
    w.end_obj();
    w.key("levelLoads");
    w.f64_slice(&reference.level_loads);
    w.key("suspKinematicsSweep");
    w.begin_obj();
    w.key("front");
    w.begin_arr();
    let mut in_rear = false;
    for item in kinematics_sweep(&reference.suspension.corners, 30.0, 12) {
        if !in_rear && item.corner != 0 {
            w.end_arr();
            w.key("rear");
            w.begin_arr();
            in_rear = true;
        }
        w.begin_obj();
        w.field_f64("bumpMm", item.bump_mm);
        w.field_opt_f64("motionRatio", item.motion_ratio);
        w.fields_f64(
            "camberDeltaDeg,bumpSteerDeg",
            &[item.camber_delta_deg, item.bump_steer_deg],
        );
        w.field_bool("ok", item.ok);
        w.end_obj();
    }
    if !in_rear {
        w.end_arr();
        w.key("rear");
        w.begin_arr();
    }
    w.end_arr();
    w.end_obj();
    w.end_obj();
}

#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
fn write_test_group(
    w: &mut JsonWriter,
    group: &str,
    items: &[crate::static_solver::SelfTest],
) {
    let mut buf = [0_u8; 10];
    let glen = group.len();
    buf[..glen].copy_from_slice(group.as_bytes());
    buf[glen] = b'-';
    for (idx, item) in items.iter().enumerate() {
        let num = idx + 1;
        buf[glen + 1] = b'0' + (num / 10) as u8;
        buf[glen + 2] = b'0' + (num % 10) as u8;
        let id = core::str::from_utf8(&buf[..glen + 3]).unwrap_or("");
        w.begin_obj();
        w.fields_str("id,group,name", &[id, group, item.name]);
        w.field_bool("ok", item.ok);
        w.end_obj();
    }
}

#[cfg(feature = "wire")]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn write_self_test_report_json(
    w: &mut JsonWriter,
    input_hash_hex: &str,
    report: &SelfTestReport,
) {
    let passed = report.passed();
    let total = report.total();
    w.begin_obj();
    w.field_str("inputHash", input_hash_hex);
    w.fields_u64(
        "total,passed,staticCount,dynamicCount",
        &[
            total as u64,
            passed as u64,
            report.static_tests.len() as u64,
            report.dynamic_tests.len() as u64,
        ],
    );
    w.field_bool("allPass", passed == total);
    w.field_f64("durationMs", 0.0);
    w.key("tests");
    w.begin_arr();
    write_test_group(w, "static", &report.static_tests);
    write_test_group(w, "dynamic", &report.dynamic_tests);
    w.end_arr();
    w.end_obj();
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::vec;

    struct TestSample {
        t_s: f64,
        speed_kph: f64,
        bottomed: bool,
        roll_deg: f64,
        pitch_deg: f64,
        bump_f: f64,
        ay_g: f64,
        steer_deg: f64,
        understeer_deg: f64,
        front_usage: f64,
        rear_usage: f64,
    }

    fn make_sample(p: TestSample) -> [f64; TELEMETRY_SAMPLE_SCALAR_COUNT] {
        let mut s = [0.0_f64; TELEMETRY_SAMPLE_SCALAR_COUNT];
        let kind = classify_instant_departure(InstantDepartureInput {
            speed_kph: p.speed_kph,
            sideslip_deg: 0.0,
            understeer_deg: p.understeer_deg,
            steer_deg: p.steer_deg,
            bottomed: p.bottomed,
            lock_code: 0,
            front_usage: p.front_usage,
            rear_usage: p.rear_usage,
        });
        let flags = u32::from(p.bottomed) | (kind.code() << 6);
        s[1] = p.t_s;
        s[4] = f64::from(flags);
        s[6] = p.pitch_deg;
        s[7] = p.roll_deg;
        s[40] = p.bump_f;
        s[44] = p.speed_kph;
        s[50] = p.ay_g;
        s[52] = p.understeer_deg;
        s[53] = p.steer_deg;
        s[68] = p.front_usage;
        s[69] = p.front_usage;
        s[70] = p.rear_usage;
        s[71] = p.rear_usage;
        s
    }

    #[test]
    fn bottoming_distinguishes_mild_15_vs_severe_10_and_matches_flags() {
        let mut mild_12 = vec![];
        for i in 0..12 {
            mild_12.extend_from_slice(&make_sample(TestSample {
                t_s: i as f64 * 0.01,
                speed_kph: 120.0,
                bottomed: true,
                roll_deg: 1.0,
                pitch_deg: 1.0,
                bump_f: 1000.0,
                ay_g: 0.0,
                steer_deg: 0.0,
                understeer_deg: 0.0,
                front_usage: 0.4,
                rear_usage: 0.4,
            }));
        }
        assert_eq!(diagnose_departure(&mild_12).kind, DepartureKind::None);

        let mut mild_15 = mild_12;
        for i in 12..15 {
            mild_15.extend_from_slice(&make_sample(TestSample {
                t_s: i as f64 * 0.01,
                speed_kph: 120.0,
                bottomed: true,
                roll_deg: 1.0,
                pitch_deg: 1.0,
                bump_f: 1000.0,
                ay_g: 0.0,
                steer_deg: 0.0,
                understeer_deg: 0.0,
                front_usage: 0.4,
                rear_usage: 0.4,
            }));
        }
        let diag_mild = diagnose_departure(&mild_15);
        assert_eq!(diag_mild.kind, DepartureKind::BottomingInstability);
        let flagged_mild = mild_15
            .chunks_exact(TELEMETRY_SAMPLE_SCALAR_COUNT)
            .filter(|s| (((s[4] as u32) >> 6) & 7) == DepartureKind::BottomingInstability.code())
            .count();
        assert_eq!(flagged_mild, 15);

        let mut severe_10 = vec![];
        for i in 0..10 {
            severe_10.extend_from_slice(&make_sample(TestSample {
                t_s: i as f64 * 0.01,
                speed_kph: 120.0,
                bottomed: true,
                roll_deg: 1.0,
                pitch_deg: 1.0,
                bump_f: 9500.0,
                ay_g: 0.0,
                steer_deg: 0.0,
                understeer_deg: 0.0,
                front_usage: 0.4,
                rear_usage: 0.4,
            }));
        }
        assert_eq!(
            diagnose_departure(&severe_10).kind,
            DepartureKind::BottomingInstability
        );
    }

    #[test]
    fn front_understeer_plough_matches_flags_and_picks_loaded_outside_front_wheel() {
        let mut right_turn = vec![];
        for i in 0..10 {
            right_turn.extend_from_slice(&make_sample(TestSample {
                t_s: i as f64 * 0.01,
                speed_kph: 100.0,
                bottomed: false,
                roll_deg: 0.0,
                pitch_deg: 0.0,
                bump_f: 0.0,
                ay_g: 1.2,
                steer_deg: -5.0,
                understeer_deg: 7.0,
                front_usage: 0.91,
                rear_usage: 0.86,
            }));
        }
        let diag_right = diagnose_departure(&right_turn);
        assert_eq!(diag_right.kind, DepartureKind::FrontUndersteerPlough);
        assert_eq!(diag_right.wheel, Some("FL"));
        let flagged_right = right_turn
            .chunks_exact(TELEMETRY_SAMPLE_SCALAR_COUNT)
            .filter(|s| (((s[4] as u32) >> 6) & 7) == DepartureKind::FrontUndersteerPlough.code())
            .count();
        assert_eq!(flagged_right, 10);

        let mut left_turn = vec![];
        for i in 0..10 {
            left_turn.extend_from_slice(&make_sample(TestSample {
                t_s: i as f64 * 0.01,
                speed_kph: 100.0,
                bottomed: false,
                roll_deg: 0.0,
                pitch_deg: 0.0,
                bump_f: 0.0,
                ay_g: -1.2,
                steer_deg: 5.0,
                understeer_deg: 7.0,
                front_usage: 0.91,
                rear_usage: 0.86,
            }));
        }
        let diag_left = diagnose_departure(&left_turn);
        assert_eq!(diag_left.kind, DepartureKind::FrontUndersteerPlough);
        assert_eq!(diag_left.wheel, Some("FR"));

        assert_eq!(outside_front_wheel(0.0, 0.0), None);
    }

    fn make_lock_sample(t_s: f64, pos_x: f64, speed_kph: f64, lock_code: u32) -> [f64; TELEMETRY_SAMPLE_SCALAR_COUNT] {
        let mut s = [0.0_f64; TELEMETRY_SAMPLE_SCALAR_COUNT];
        let kind = classify_instant_departure(InstantDepartureInput {
            speed_kph,
            sideslip_deg: 0.0,
            understeer_deg: 0.0,
            steer_deg: 0.0,
            bottomed: false,
            lock_code,
            front_usage: 0.5,
            rear_usage: 0.5,
        });
        let flags = (lock_code << 3) | (kind.code() << 6);
        s[1] = t_s;
        s[4] = f64::from(flags);
        s[10] = pos_x;
        s[44] = speed_kph;
        s
    }

    #[test]
    fn sim06_wheel_lockup_tracks_each_wheel_independently() {
        let mut fl_9 = vec![];
        for i in 0..9 {
            fl_9.extend_from_slice(&make_lock_sample(i as f64 * 0.01, i as f64 * 0.3, 120.0, 1));
        }
        assert_eq!(diagnose_departure(&fl_9).kind, DepartureKind::None);

        let mut fl_10 = fl_9;
        fl_10.extend_from_slice(&make_lock_sample(0.09, 2.7, 120.0, 1));
        let diag_fl = diagnose_departure(&fl_10);
        assert_eq!(diag_fl.kind, DepartureKind::WheelLockup);
        assert_eq!(diag_fl.wheel, Some("FL"));
        assert_eq!(diag_fl.trigger_time_s, Some(0.0));

        let mut alternating = vec![];
        for i in 0..20 {
            let code = if i % 2 == 0 { 1 } else { 2 };
            alternating.extend_from_slice(&make_lock_sample(i as f64 * 0.01, i as f64 * 0.3, 120.0, code));
        }
        assert_eq!(
            diagnose_departure(&alternating).kind,
            DepartureKind::None,
            "alternating FL/FR lockup must not misreport sustained single-wheel lockup"
        );

        let mut switched = vec![];
        for i in 0..5 {
            switched.extend_from_slice(&make_lock_sample(i as f64 * 0.01, i as f64 * 0.3, 120.0, 1));
        }
        for i in 5..15 {
            switched.extend_from_slice(&make_lock_sample(i as f64 * 0.01, i as f64 * 0.3, 120.0, 2));
        }
        let diag_sw = diagnose_departure(&switched);
        assert_eq!(diag_sw.kind, DepartureKind::WheelLockup);
        assert_eq!(diag_sw.wheel, Some("FR"));
        assert!((diag_sw.trigger_time_s.unwrap() - 0.05).abs() < 1e-12);
        assert!((diag_sw.trigger_distance_m.unwrap() - 1.5).abs() < 1e-12);
    }

    #[test]
    fn sim04_packed_telemetry_summary_stops_accumulating_on_release_and_excludes_aero_coast() {
        let make_row = |t: f64, pos_x: f64, spd: f64, ax_g: f64, fx_each: f64, drag_n: f64| {
            let mut s = [0.0_f64; TELEMETRY_SAMPLE_SCALAR_COUNT];
            s[1] = t;
            s[10] = pos_x;
            s[12] = 2500.0;
            s[13] = 2500.0;
            s[14] = 2500.0;
            s[15] = 2500.0;
            s[44] = spd;
            s[49] = ax_g;
            s[54] = 3000.0;
            s[55] = drag_n;
            s[56] = fx_each;
            s[57] = fx_each;
            s[58] = fx_each;
            s[59] = fx_each;
            s
        };
        let build = |coast_frames: usize| {
            let mut packed = vec![];
            let mut x = 0.0;
            packed.extend_from_slice(&make_row(0.0, x, 180.0, 0.0, -20.0, 1400.0));
            for i in 1..=30 {
                x += 0.45;
                packed.extend_from_slice(&make_row(
                    i as f64 * 0.01,
                    x,
                    180.0 - i as f64 * 1.2,
                    -2.2,
                    -4500.0,
                    1100.0,
                ));
            }
            for j in 1..=coast_frames {
                x += 0.40;
                packed.extend_from_slice(&make_row(
                    (30 + j) as f64 * 0.01,
                    x,
                    140.0 - j as f64 * 0.1,
                    -0.16,
                    -25.0,
                    950.0,
                ));
            }
            packed
        };

        let s0 = compute_maneuver_summary(&build(0), Some(0.30)).unwrap();
        let s1 = compute_maneuver_summary(&build(100), Some(0.30)).unwrap();
        assert!((s0.brake_dist_m - 29.0 * 0.45).abs() < 1e-6);
        assert!(
            (s1.brake_dist_m - s0.brake_dist_m).abs() < 1e-12,
            "coasting tail must not change packed summary brake_dist_m: {} vs {}",
            s0.brake_dist_m,
            s1.brake_dist_m
        );
    }

    #[test]
    fn maneuver_summary_settle_s_measures_against_post_excitation_equilibrium() {
        let mut packed = vec![];
        for i in 0..200 {
            let t = i as f64 * 0.01;
            let mut s = [0.0_f64; TELEMETRY_SAMPLE_SCALAR_COUNT];
            s[1] = t;
            s[12] = 2000.0;
            s[13] = 2000.0;
            s[14] = 2000.0;
            s[15] = 2000.0;
            if t < 0.30 {
                s[5] = -10.0 + (t / 0.30) * 12.0;
                s[7] = (t / 0.30) * 1.8;
            } else if t <= 0.70 {
                let rem = (0.70 - t) / 0.40;
                s[5] = 2.0 + 3.0 * rem;
                s[7] = 1.8 + 0.5 * rem;
            } else {
                s[5] = 2.0;
                s[7] = 1.8;
            }
            packed.extend_from_slice(&s);
        }
        let summary = compute_maneuver_summary(&packed, Some(0.30)).expect("summary");
        assert!(
            summary.settle_s > 0.25 && summary.settle_s < 0.50,
            "expected settling relative to post-excitation equilibrium near 0.36 s, got {}",
            summary.settle_s
        );
    }

    #[test]
    fn c6_pure_throttle_launch_with_front_drag_does_not_accumulate_braking_distance() {
        let mut launch_packed = vec![];
        let mut pos_x = 0.0_f64;
        for i in 0..120 {
            let v_ms = scalar::js_min(60.0, i as f64 * 0.45);
            pos_x += v_ms * 0.01;
            let mut s = [0.0_f64; TELEMETRY_SAMPLE_SCALAR_COUNT];
            s[1] = i as f64 * 0.01;
            s[10] = pos_x;
            s[12] = 1300.0;
            s[13] = 1300.0;
            s[14] = 3500.0;
            s[15] = 3500.0;
            s[44] = v_ms * 3.6;
            s[49] = 1.15;
            s[54] = 250.0 + i as f64 * 20.0;
            s[55] = 120.0 + i as f64 * 6.0;
            s[56] = -220.0;
            s[57] = -220.0;
            s[58] = 4800.0;
            s[59] = 4800.0;
            launch_packed.extend_from_slice(&s);
        }
        let summary = compute_maneuver_summary(&launch_packed, Some(1.20)).expect("summary");
        assert_eq!(summary.brake_dist_m, 0.0);

        let mut mild_row = [0.0_f64; TELEMETRY_SAMPLE_SCALAR_COUNT];
        mild_row[12] = 2000.0;
        mild_row[13] = 2000.0;
        mild_row[14] = 2000.0;
        mild_row[15] = 2000.0;
        mild_row[56] = -400.0;
        mild_row[57] = -400.0;
        mild_row[58] = -200.0;
        mild_row[59] = -200.0;
        assert_eq!(sample_braking_state(&mild_row, 80.0, -0.04, 0), (false, false));
        assert_eq!(sample_braking_state(&mild_row, 80.0, -0.50, 0), (true, true));

        let mut net_drive_row = mild_row;
        net_drive_row[58] = 500.0;
        net_drive_row[59] = 500.0;
        assert_eq!(
            sample_braking_state(&net_drive_row, 80.0, -0.20, 0),
            (false, false)
        );
    }
}
