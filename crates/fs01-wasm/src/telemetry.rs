//! Compact 100 Hz telemetry packing, ManeuverSummaryV1, StaticFeatures, and SelfTestReport JSON writers.

use fs01_math::scalar;
use fs01_physics::{
    config::{DESIGN_RIDE_HEIGHT_F, DESIGN_RIDE_HEIGHT_R, RAD},
    dynamics::{Evaluation, Sim},
    json_lite::JsonWriter,
    replay::RevisionToken,
    selftest::SelfTestReport,
    suspension::kinematics_sweep,
    tire::TireStatus,
};

/// Number of binary64 scalars in one unified 100 Hz telemetry sample record (576 B).
pub const TELEMETRY_SAMPLE_SCALAR_COUNT: usize = 72;

#[derive(Clone, Copy, Debug)]
pub struct FirstLockup {
    pub wheel: &'static str,
    pub speed_kph: f64,
    pub t_rel: f64,
}

#[derive(Clone, Copy, Debug)]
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
}

/// Packs one 100 Hz telemetry sample into the frozen 72-f64 layout without heap allocation.
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn write_telemetry_sample_into(
    sim: &Sim,
    evaluation: &Evaluation,
    sample_seq: u64,
    segment: u32,
    out: &mut [f64; TELEMETRY_SAMPLE_SCALAR_COUNT],
) {
    let corners = &evaluation.corners;
    let rh_f =
        DESIGN_RIDE_HEIGHT_F + 0.5 * (corners[0].corner_rel_y + corners[1].corner_rel_y) * 1000.0;
    let rh_r =
        DESIGN_RIDE_HEIGHT_R + 0.5 * (corners[2].corner_rel_y + corners[3].corner_rel_y) * 1000.0;
    let wheel_r = if sim.reference.dims.r > 0.05 {
        sim.reference.dims.r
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

    let mut lifted = false;
    let mut bottomed = rh_f <= 0.0 || rh_r <= 0.0;
    let mut lock_code = 0_u32;
    for i in 0..4 {
        let c = &corners[i];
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
        out[12 + i] = load;
        out[16 + i] = c.road_y * 1000.0;
        out[20 + i] = -c.corner_rel_y * 1000.0;
        out[24 + i] = c.remaining_gap_mm;
        out[28 + i] = c.spring_force;
        out[32 + i] = c.damping_force;
        out[36 + i] = c.arb_force;
        out[40 + i] = scalar::js_max(0.0, c.bump_stop_force);
        out[45 + i] = sim.state.wheel_omega[i] * wheel_r * 3.6;
        let fx = c.tire.fx;
        let fy = c.tire.fy;
        let fmax = scalar::js_max(0.0, c.tire.f_max);
        out[56 + i] = fx;
        out[60 + i] = fy;
        out[64 + i] = fmax;
        out[68 + i] = if fmax > 1e-6 {
            scalar::js_hypot2(fx, fy) / fmax
        } else {
            0.0
        };
    }

    let exc_active = sim.excitation.is_some();
    let flags = u32::from(bottomed)
        | (u32::from(lifted) << 1)
        | (u32::from(exc_active) << 2)
        | (lock_code << 3);

    out[0] = sample_seq as f64;
    out[1] = sim.time;
    out[2] = sim.step_count as f64;
    out[3] = f64::from(segment);
    out[4] = f64::from(flags);
    out[5] = evaluation.ref_pos.y * 1000.0;
    out[6] = evaluation.euler.y * RAD;
    out[7] = evaluation.euler.z * RAD;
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
}

#[inline]
fn fin0(v: f64) -> f64 {
    if v.is_finite() { v } else { 0.0 }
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
    let settle_s = settle_cfg.map_or(0.0, |(end_t, _, _)| scalar::js_max(0.0, last_exceed - end_t));

    Some(ManeuverSummary {
        samples: n,
        cplv_n,
        min_gap_mm: if min_gap_mm.is_finite() { min_gap_mm } else { 50.0 },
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
    })
}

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
    w.end_obj();
}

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
    // kinematics_sweep yields all 13 front (corner 0) samples followed by all 13 rear (corner 2) samples.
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

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn write_test_group(
    w: &mut JsonWriter,
    group: &str,
    items: &[fs01_physics::static_solver::SelfTest],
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
