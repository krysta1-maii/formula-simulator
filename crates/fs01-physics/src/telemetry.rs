//! Compact 100 Hz telemetry packing (`84 × f64 = 672 B`), departure envelope diagnosis,
//! `ManeuverSummary`, and wire JSON writers shared across WASM Worker and Tauri native hosts.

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
    json_lite::JsonWriter, replay::RevisionToken, selftest::SelfTestReport,
    suspension::kinematics_sweep,
};

/// Number of binary64 scalars in one v0.9.0 (v6) 100 Hz telemetry sample record (`672 B`).
/// Columns `0..71` are byte-for-byte identical to v0.8.0 (v5); columns `72..83` append
/// torsion/ARB torques, decoupled wheel grip scales, sideslip angle, and dynamic aero balance.
pub const TELEMETRY_SAMPLE_SCALAR_COUNT: usize = 84;
/// Byte length of one 84-f64 telemetry sample record (`84 * 8 = 672 B`).
pub const TELEMETRY_SAMPLE_BYTE_LENGTH: usize = TELEMETRY_SAMPLE_SCALAR_COUNT * 8;

/// Departure envelope classification (`contracts.v5-nextgen.md` §15.3).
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

/// Complete departure envelope diagnosis summary (`DepartureDiagnosisV1`).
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

/// Computes chassis sideslip angle `beta` (deg) from road-frame velocity and heading.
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

/// Instantaneous per-sample departure classification encoded into sample `flags` bits `6..8`.
#[inline]
fn classify_instant_departure(
    speed_kph: f64,
    sideslip_deg: f64,
    roll_deg: f64,
    pitch_deg: f64,
    understeer_deg: f64,
    steer_deg: f64,
    bottomed: bool,
    lock_code: u32,
    max_bump_f: f64,
    front_usage: f64,
    rear_usage: f64,
) -> DepartureKind {
    if speed_kph > 15.0 && sideslip_deg.abs() > 25.0 {
        return DepartureKind::RearOversteerSpin;
    }
    if bottomed
        && speed_kph > 20.0
        && (roll_deg.abs() > 4.5 || pitch_deg.abs() > 3.5 || max_bump_f > 8000.0)
    {
        return DepartureKind::BottomingInstability;
    }
    if speed_kph > 25.0
        && steer_deg.abs() > 3.0
        && understeer_deg > 8.0
        && front_usage > 0.92
        && rear_usage < 0.85
    {
        return DepartureKind::FrontUndersteerPlough;
    }
    if lock_code != 0 && speed_kph > 15.0 {
        return DepartureKind::WheelLockup;
    }
    DepartureKind::None
}

/// Packs one 100 Hz telemetry sample into the frozen 84-f64 (`672 B`) layout without heap allocation.
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn write_telemetry_sample_into(
    sim: &Sim,
    evaluation: &Evaluation,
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
    let mut max_bump_f = 0.0_f64;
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
        if bump_f > max_bump_f {
            max_bump_f = bump_f;
        }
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

        // v6 tail cols 72..75: torsion_torque_nm[4]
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

        // v6 tail cols 78..81: grip_scale[4]
        out[78 + i] = evaluation.grip_scale[i];
    }

    // v6 tail cols 76..77: arb_torque_nm[2]
    for (axle, (left, right)) in [(0_usize, 1_usize), (2_usize, 3_usize)]
        .into_iter()
        .enumerate()
    {
        let (rate, lever_m, default_r_arm, default_s_th) = if axle == 0 {
            (reference.arb_rate.front, 0.105, 0.039_446, 9.696_1)
        } else {
            (reference.arb_rate.rear, 0.135, 0.040_249, 9.762_1)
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
    let departure_kind = classify_instant_departure(
        speed_kph,
        sideslip_deg,
        roll_deg,
        pitch_deg,
        understeer_deg,
        sim.steer_applied,
        bottomed,
        lock_code,
        max_bump_f,
        front_usage,
        rear_usage,
    );

    let exc_active = sim.excitation.is_some() || sim.program_is_active();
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
    // v6 tail cols 82..83
    out[82] = sideslip_deg;
    out[83] = evaluation.aero.aero_balance_pct;
}

#[inline]
fn fin0(v: f64) -> f64 {
    if v.is_finite() { v } else { 0.0 }
}

/// Scans a packed 84-f64 100 Hz telemetry series for sustained envelope departure.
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

    let mut lock_streak = 0_usize;
    let mut lock_start_t = 0.0_f64;
    let mut lock_start_d = 0.0_f64;
    let mut lock_wheel: Option<&'static str> = None;

    let mut spin_streak = 0_usize;
    let mut spin_start_t = 0.0_f64;
    let mut spin_start_d = 0.0_f64;

    let mut plough_streak = 0_usize;
    let mut plough_start_t = 0.0_f64;
    let mut plough_start_d = 0.0_f64;

    let mut bottom_streak = 0_usize;
    let mut bottom_start_t = 0.0_f64;
    let mut bottom_start_d = 0.0_f64;

    let mut first_spin: Option<(f64, f64)> = None;
    let mut first_bottom: Option<(f64, f64)> = None;
    let mut first_plough: Option<(f64, f64)> = None;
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
        let beta_abs = fin0(s[82]).abs();
        let roll_abs = fin0(s[7]).abs();
        let pitch_abs = fin0(s[6]).abs();
        let steer_abs = fin0(s[53]).abs();
        let understeer = fin0(s[52]);
        let max_bump = scalar::js_max(
            scalar::js_max(fin0(s[40]), fin0(s[41])),
            scalar::js_max(fin0(s[42]), fin0(s[43])),
        );
        let front_usage = 0.5 * (fin0(s[68]) + fin0(s[69]));
        let rear_usage = 0.5 * (fin0(s[70]) + fin0(s[71]));

        // 1. Rear oversteer spin: |beta| > 25 deg at speed
        if spd > 15.0 && beta_abs > 25.0 {
            if spin_streak == 0 {
                spin_start_t = t_s;
                spin_start_d = dist_m;
            }
            spin_streak += 1;
            if first_spin.is_none() && (spin_streak >= 3 || beta_abs > 30.0) {
                first_spin = Some((spin_start_t, spin_start_d));
            }
        } else {
            spin_streak = 0;
        }

        // 2. Bottoming instability
        if bottomed
            && spd > 20.0
            && (roll_abs > 4.5 || pitch_abs > 3.5 || max_bump > 8000.0 || bottom_streak >= 10)
        {
            if bottom_streak == 0 {
                bottom_start_t = t_s;
                bottom_start_d = dist_m;
            }
            bottom_streak += 1;
            if first_bottom.is_none() && bottom_streak >= 10 {
                first_bottom = Some((bottom_start_t, bottom_start_d));
            }
        } else if bottomed && spd > 20.0 {
            if bottom_streak == 0 {
                bottom_start_t = t_s;
                bottom_start_d = dist_m;
            }
            bottom_streak += 1;
            if first_bottom.is_none() && bottom_streak >= 15 {
                first_bottom = Some((bottom_start_t, bottom_start_d));
            }
        } else {
            bottom_streak = 0;
        }

        // 3. Front understeer plough
        if spd > 25.0
            && steer_abs > 3.0
            && understeer > 6.0
            && front_usage > 0.90
            && rear_usage < 0.88
        {
            if plough_streak == 0 {
                plough_start_t = t_s;
                plough_start_d = dist_m;
            }
            plough_streak += 1;
            if first_plough.is_none() && plough_streak >= 10 {
                first_plough = Some((plough_start_t, plough_start_d));
            }
        } else {
            plough_streak = 0;
        }

        // 4. Sustained wheel lockup (>= 100 ms = 10 samples at 100 Hz)
        if (1..=4).contains(&lock_code) && spd > 15.0 {
            if lock_streak == 0 {
                lock_start_t = t_s;
                lock_start_d = dist_m;
                lock_wheel = Some(WHEEL_NAMES[(lock_code - 1) as usize]);
            }
            lock_streak += 1;
            if first_lock.is_none() && lock_streak >= 10 {
                first_lock = Some((lock_start_t, lock_start_d, lock_wheel));
            }
        } else {
            lock_streak = 0;
            lock_wheel = None;
        }
    }

    // Priority: rear_oversteer_spin > bottoming_instability > front_understeer_plough > wheel_lockup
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
    if let Some((t, d)) = first_plough {
        return DepartureDiagnosis {
            kind: DepartureKind::FrontUndersteerPlough,
            trigger_time_s: Some(t),
            trigger_distance_m: Some(d),
            wheel: Some("FL"),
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

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn compute_maneuver_summary(
    packed: &[f64],
    excitation_duration: Option<f64>,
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
    let mut brake_start: Option<usize> = None;
    let mut brake_dist_m = 0.0_f64;
    let mut max_yaw_rate_deg = 0.0_f64;
    let mut steer_start_t: Option<f64> = None;
    let mut understeer_sum = 0.0_f64;
    let mut understeer_count = 0_usize;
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
        if brake_start.is_none() && ax_g < -0.25 && spd > 5.0 {
            brake_start = Some(i);
        }
        if brake_start.is_some_and(|start| i > start) && spd > 0.5 {
            if s[10].is_finite() && prev_x.is_finite() && s[11].is_finite() && prev_z.is_finite() {
                brake_dist_m += scalar::js_hypot2(s[10] - prev_x, s[11] - prev_z);
            } else {
                brake_dist_m += (spd / 3.6) * 0.01;
            }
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
    let settle_cfg = excitation_duration.filter(|d| d.is_finite()).map(|end_t| {
        (
            end_t,
            scalar::js_max(0.25, peak_heave_mm * 0.1),
            scalar::js_max(0.03, peak_roll_deg * 0.1),
        )
    });
    let mut last_exceed = settle_cfg.map_or(0.0, |(end_t, _, _)| end_t);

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
        if let Some((end_t, tol_h, tol_r)) = settle_cfg {
            if t_rel >= end_t
                && ((s[5] - heave0).abs() > tol_h || (s[7] - roll0).abs() > tol_r)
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
    let settle_s =
        settle_cfg.map_or(0.0, |(end_t, _, _)| scalar::js_max(0.0, last_exceed - end_t));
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
        "yawDelayMs,steadyUndersteerDeg",
        &[s.yaw_delay_ms, s.steady_understeer_deg],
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
    revisions: RevisionToken,
    physics_hash_hex: &str,
    report: &SelfTestReport,
) {
    let passed = report.passed();
    let total = report.total();
    w.begin_obj();
    w.key("revisions");
    w.begin_obj();
    w.fields_u64(
        "geometryRevision,setupRevision",
        &[revisions.geometry_revision, revisions.setup_revision],
    );
    w.end_obj();
    w.field_str("physicsConfigHash", physics_hash_hex);
    w.fields_u64(
        "total,passed,staticCount,dynamicCount",
        &[total as u64, passed as u64, 14, 16],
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
