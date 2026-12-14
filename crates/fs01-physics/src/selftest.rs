extern crate alloc;

use alloc::vec;
use fs01_math::{scalar, Scalar, Vec3};

use crate::{
    config::{BoundaryConditionV1, PhysicsInputV1, TireCompound, DEFAULT_SURFACE_GRIP, RAD},
    curve::{
        CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1, DriverInputChannelV1, ExcitationDomain,
        ExcitationFunctionsV1, PiecewiseCurveV1, RoadHeightChannelV1, WheelDispatchMode,
    },
    dynamics::{
        euler_from_quat, quat_from_euler, rotate_inverse, Evaluation, ExternalImpulse, Sim,
        StepOverride, SIM_DT,
    },
    static_solver::{run_self_tests, SelfTest},
    tire::{self, TireStatus, TIRE_N_REF},
    trim::{compute_trim, TrimInput},
};

#[derive(Clone, Copy, Debug)]
pub struct SelfTestReport {
    pub static_tests: [SelfTest; 14],
    pub dynamic_tests: [SelfTest; 17],
}

impl SelfTestReport {
    pub const fn total(&self) -> usize {
        31
    }
    pub fn passed(&self) -> usize {
        self.static_tests
            .iter()
            .chain(self.dynamic_tests.iter())
            .filter(|test| test.ok)
            .count()
    }
    pub fn all_pass(&self) -> bool {
        self.passed() == self.total()
    }
}

pub fn run_all(input: &PhysicsInputV1) -> SelfTestReport {
    SelfTestReport {
        static_tests: run_self_tests(input),
        dynamic_tests: run_dynamic_self_tests(input),
    }
}

fn record(tests: &mut [SelfTest; 17], index: &mut usize, name: &'static str, ok: bool) {
    tests[*index] = SelfTest { name, ok };
    *index += 1;
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn settled_sim(input: &PhysicsInputV1, seconds: Scalar) -> Sim {
    let mut sim = Sim::new(input.clone());
    if seconds > 0.0 {
        sim.run_for(seconds, SIM_DT);
    }
    sim
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn max_load_error(eval: &Evaluation, target: &[Scalar; 4]) -> Scalar {
    let mut error = 0.0;
    for (corner, &expected) in eval.corners.iter().zip(target.iter()) {
        error = scalar::js_max(error, (corner.force - expected).abs());
    }
    error
}

fn planar_speed(sim: &Sim) -> Scalar {
    scalar::js_hypot2(sim.state.velocity.x, sim.state.velocity.z)
}

fn max_drift_abs(acc: Scalar, value: Scalar, base: Scalar) -> Scalar {
    if !acc.is_finite() || !value.is_finite() || !base.is_finite() {
        Scalar::INFINITY
    } else {
        let diff = (value - base).abs();
        if diff > acc {
            diff
        } else {
            acc
        }
    }
}

fn vec3_bits_eq(a: Vec3, b: Vec3) -> bool {
    a.x.to_bits() == b.x.to_bits()
        && a.y.to_bits() == b.y.to_bits()
        && a.z.to_bits() == b.z.to_bits()
}

fn sim_states_bit_identical(a: &Sim, b: &Sim) -> bool {
    vec3_bits_eq(a.state.position, b.state.position)
        && vec3_bits_eq(a.state.velocity, b.state.velocity)
        && a.state.quaternion.w.to_bits() == b.state.quaternion.w.to_bits()
        && a.state.quaternion.x.to_bits() == b.state.quaternion.x.to_bits()
        && a.state.quaternion.y.to_bits() == b.state.quaternion.y.to_bits()
        && a.state.quaternion.z.to_bits() == b.state.quaternion.z.to_bits()
        && vec3_bits_eq(a.state.omega_body, b.state.omega_body)
        && (0..4).all(|i| {
            a.state.wheel_omega[i].to_bits() == b.state.wheel_omega[i].to_bits()
                && a.state.wheel_angle[i].to_bits() == b.state.wheel_angle[i].to_bits()
                && a.tire_state.kappa[i].to_bits() == b.tire_state.kappa[i].to_bits()
                && a.tire_state.sigma_y[i].to_bits() == b.tire_state.sigma_y[i].to_bits()
        })
        && a.rack_shift.to_bits() == b.rack_shift.to_bits()
        && a.steer_applied.to_bits() == b.steer_applied.to_bits()
}

#[derive(Clone, Copy, Debug)]
struct MarkovDwellOutcome {
    feasible: bool,
    finite: bool,
    max_drift: Scalar,
    bit_identical: bool,
    max_lat_g: Scalar,
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn evaluate_markov_zero_excitation_dwell(
    clean_base: &PhysicsInputV1,
    speed_kph: Scalar,
    target_lat_g: Scalar,
    eval_none: &mut Evaluation,
    eval_zero: &mut Evaluation,
) -> MarkovDwellOutcome {
    let mut input_none = clean_base.clone();
    input_none.excitation = None;
    if target_lat_g.abs() <= 1e-9 {
        input_none.setup.cg_lateral = 0.0;
    }
    input_none.boundary = BoundaryConditionV1::f1_2026_default();
    input_none.boundary.speed_kph = speed_kph;
    input_none.boundary.target_lat_g = target_lat_g;
    input_none.boundary.speed_hold = true;

    let trim = compute_trim(&TrimInput::new(&input_none));
    if !trim.feasible || trim.equilibrium.is_none() {
        return MarkovDwellOutcome {
            feasible: false,
            finite: false,
            max_drift: Scalar::INFINITY,
            bit_identical: false,
            max_lat_g: trim.max_lat_g,
        };
    }

    let mut input_zero = input_none.clone();
    input_zero.excitation = Some(ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: 2.0,
        road: None,
        grip: None,
        aero: None,
        driver: Some(DriverInputChannelV1 {
            steer_deg: Some(PiecewiseCurveV1::linear(0.0, 0.0, 2.0, 0.0)),
            throttle: Some(PiecewiseCurveV1::linear(0.0, 0.0, 2.0, 0.0)),
            brake: Some(PiecewiseCurveV1::linear(0.0, 0.0, 2.0, 0.0)),
        }),
    });

    let mut sim_none = Sim::new(input_none);
    sim_none.apply_trim(&trim);
    let mut sim_zero = Sim::new(input_zero);
    sim_zero.apply_trim(&trim);

    sim_none.capture_committed_into(eval_none);
    sim_zero.capture_committed_into(eval_zero);

    let y0 = sim_none.reference_point().y;
    let pos_y0 = sim_none.state.position.y;
    let euler0 = euler_from_quat(sim_none.state.quaternion);
    let v_head0 = rotate_inverse(quat_from_euler(euler0.x, 0.0, 0.0), sim_none.state.velocity);
    let speed0 = planar_speed(&sim_none);
    let yaw_rate0 = eval_none.omega_road.y;
    let omega_body0 = sim_none.state.omega_body;
    let wheel_omega0 = sim_none.state.wheel_omega;
    let kappa0 = sim_none.tire_state.kappa;
    let sigma_y0 = sim_none.tire_state.sigma_y;

    let mut finite = sim_none.flags.finite && sim_zero.flags.finite;
    let mut bit_identical = sim_states_bit_identical(&sim_none, &sim_zero);
    let mut max_drift = 0.0;

    for _ in 0..1000 {
        sim_none.step_into(SIM_DT, eval_none);
        sim_zero.step_into(SIM_DT, eval_zero);
        finite &= sim_none.flags.finite && sim_zero.flags.finite;
        bit_identical &= sim_states_bit_identical(&sim_none, &sim_zero);

        let euler = euler_from_quat(sim_none.state.quaternion);
        let v_head = rotate_inverse(quat_from_euler(euler.x, 0.0, 0.0), sim_none.state.velocity);
        let speed = planar_speed(&sim_none);

        max_drift = max_drift_abs(max_drift, sim_none.reference_point().y, y0);
        max_drift = max_drift_abs(max_drift, sim_none.state.position.y, pos_y0);
        max_drift = max_drift_abs(max_drift, euler.y, euler0.y);
        max_drift = max_drift_abs(max_drift, euler.z, euler0.z);
        max_drift = max_drift_abs(max_drift, v_head.x, v_head0.x);
        max_drift = max_drift_abs(max_drift, v_head.y, v_head0.y);
        max_drift = max_drift_abs(max_drift, v_head.z, v_head0.z);
        max_drift = max_drift_abs(max_drift, speed, speed0);
        max_drift = max_drift_abs(max_drift, eval_none.omega_road.y, yaw_rate0);
        max_drift = max_drift_abs(max_drift, sim_none.state.omega_body.x, omega_body0.x);
        max_drift = max_drift_abs(max_drift, sim_none.state.omega_body.y, omega_body0.y);
        max_drift = max_drift_abs(max_drift, sim_none.state.omega_body.z, omega_body0.z);
        for (&w, &w0) in sim_none.state.wheel_omega.iter().zip(wheel_omega0.iter()) {
            max_drift = max_drift_abs(max_drift, w, w0);
        }
        for (&k, &k0) in sim_none.tire_state.kappa.iter().zip(kappa0.iter()) {
            max_drift = max_drift_abs(max_drift, k, k0);
        }
        for (&sy, &sy0) in sim_none.tire_state.sigma_y.iter().zip(sigma_y0.iter()) {
            max_drift = max_drift_abs(max_drift, sy, sy0);
        }
    }

    MarkovDwellOutcome {
        feasible: true,
        finite,
        max_drift,
        bit_identical,
        max_lat_g: trim.max_lat_g,
    }
}

fn step_with_half_sine_impulse(
    sim: &mut Sim,
    t0: Scalar,
    duration: Scalar,
    at_cg: bool,
    point_body: Vec3,
    peak_force: Vec3,
    eval: &mut Evaluation,
) {
    let elapsed = sim.time - t0;
    let ov = if elapsed >= 0.0 && elapsed < duration {
        let s = scalar::sin(scalar::PI * elapsed / duration);
        Some(StepOverride {
            impulse: Some(ExternalImpulse {
                at_cg,
                point_body,
                force_road: peak_force.scale(s),
            }),
            ..StepOverride::default()
        })
    } else {
        None
    };
    sim.step_with_override_into(SIM_DT, ov, eval);
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn first_lock_at_bias(
    clean_base: &PhysicsInputV1,
    bias: Scalar,
    eval: &mut Evaluation,
) -> (Option<usize>, Scalar, Scalar, bool) {
    let mut input = clean_base.clone();
    input.setup.cg_lateral = 0.0;
    input.boundary.speed_kph = 160.0;
    input.setup.brake_bias = bias;
    let brake_curve = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.0, y: 0.0 },
            CurveKeyframeV1 { x: 0.12, y: 0.72 },
            CurveKeyframeV1 { x: 2.0, y: 0.72 },
        ],
        segments: vec![
            CurveSegmentV1::new(CurveSegmentKind::Smooth),
            CurveSegmentV1::new(CurveSegmentKind::Linear),
        ],
        clamp_outside: Some(true),
    };
    input.excitation = Some(ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: 2.0,
        road: None,
        grip: None,
        aero: None,
        driver: Some(DriverInputChannelV1 {
            steer_deg: None,
            throttle: Some(PiecewiseCurveV1::linear(0.0, 0.0, 2.0, 0.0)),
            brake: Some(brake_curve),
        }),
    });
    let mut sim = Sim::new(input);
    let mut first = None;
    let mut min_omega = Scalar::INFINITY;
    let mut min_pitch_deg = Scalar::INFINITY;
    for _ in 0..450 {
        sim.step_into(SIM_DT, eval);
        min_pitch_deg = scalar::js_min(min_pitch_deg, euler_from_quat(sim.state.quaternion).y * RAD);
        for index in 0..4 {
            min_omega = scalar::js_min(min_omega, sim.state.wheel_omega[index]);
            if first.is_none() && eval.corners[index].tire.status == TireStatus::Lock {
                first = Some(index);
            }
        }
    }
    (first, min_omega, min_pitch_deg, sim.flags.finite)
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn run_dynamic_self_tests(input: &PhysicsInputV1) -> [SelfTest; 17] {
    let mut tests = [SelfTest {
        name: "",
        ok: false,
    }; 17];
    let mut n = 0;
    let mut eval = Evaluation::default();
    let mut clean_base = input.clone();
    clean_base.excitation = None;
    clean_base.boundary = BoundaryConditionV1::f1_2026_default();

    let level_input = clean_base.clone();
    let mut level_sim = settled_sim(&level_input, 2.5);
    level_sim.capture_committed_into(&mut eval);
    let level_error = max_load_error(&eval, &level_sim.reference.loads);
    let level_pose = (eval.euler.y.abs() + eval.euler.z.abs()) * RAD;
    record(
        &mut tests,
        &mut n,
        "动态水平稳态",
        level_error < 1.0 && level_pose < 0.02 && level_sim.flags.finite,
    );

    let mut tilted_input = clean_base.clone();
    tilted_input.boundary.slope_deg = 8.0;
    tilted_input.boundary.bank_deg = 7.0;
    let mut tilted_sim = settled_sim(&tilted_input, 4.0);
    let tilted_target = crate::static_solver::compute_static(&tilted_input);
    tilted_sim.capture_committed_into(&mut eval);
    let tilted_error = max_load_error(&eval, &tilted_target.loads);
    record(
        &mut tests,
        &mut n,
        "倾斜路面动态收敛",
        tilted_error < 3.0 && tilted_sim.flags.finite,
    );

    let mut heave_sim = settled_sim(&clean_base, 1.5);
    let t0_heave = heave_sim.time;
    let mut heave_peak = 0.0;
    for _ in 0..600 {
        step_with_half_sine_impulse(
            &mut heave_sim,
            t0_heave,
            0.14,
            true,
            Vec3::zero(),
            Vec3::new(0.0, -4500.0, 0.0),
            &mut eval,
        );
        heave_peak = scalar::js_max(
            heave_peak,
            (heave_sim.reference_point().y - heave_sim.reference.heave).abs(),
        );
    }
    heave_sim.run_for(2.0, SIM_DT);
    let heave_tail = (heave_sim.reference_point().y - heave_sim.reference.heave).abs();
    record(
        &mut tests,
        &mut n,
        "垂向脉冲衰减",
        heave_peak > 0.005 && heave_tail < heave_peak * 0.2 && heave_sim.flags.finite,
    );

    let mut soft_input = clean_base.clone();
    soft_input.setup.arb_rate_f = 0.0;
    soft_input.setup.arb_rate_r = 0.0;
    let mut hard_input = clean_base.clone();
    hard_input.setup.arb_rate_f = 744.573_106_985_505_2;
    hard_input.setup.arb_rate_r = 944.406_610_133_424_5;
    let mut roll_soft = settled_sim(&soft_input, 1.2);
    let mut roll_hard = settled_sim(&hard_input, 1.2);
    let t0_roll = roll_soft.time;
    let roll_pt = Vec3::new(
        roll_soft.reference.cg_body.x,
        roll_soft.reference.cg_body.y,
        roll_soft.reference.cg_body.z + 0.70,
    );
    let mut soft_roll = 0.0;
    let mut hard_roll = 0.0;
    let mut max_arb_hard = 0.0;
    for _ in 0..450 {
        step_with_half_sine_impulse(
            &mut roll_soft,
            t0_roll,
            0.16,
            false,
            roll_pt,
            Vec3::new(0.0, -3200.0, 0.0),
            &mut eval,
        );
        step_with_half_sine_impulse(
            &mut roll_hard,
            t0_roll,
            0.16,
            false,
            roll_pt,
            Vec3::new(0.0, -3200.0, 0.0),
            &mut eval,
        );
        for corner in &eval.corners {
            max_arb_hard = scalar::js_max(max_arb_hard, corner.arb_force.abs());
        }
        soft_roll = scalar::js_max(
            soft_roll,
            euler_from_quat(roll_soft.state.quaternion).z.abs(),
        );
        hard_roll = scalar::js_max(
            hard_roll,
            euler_from_quat(roll_hard.state.quaternion).z.abs(),
        );
    }
    record(
        &mut tests,
        &mut n,
        "防倾杆抑制侧倾",
        hard_roll < soft_roll && soft_roll > 1e-5 && max_arb_hard > 100.0,
    );

    let mut det_a = settled_sim(&clean_base, 0.4);
    let mut det_b = settled_sim(&clean_base, 0.4);
    let t0_det = det_a.time;
    let pitch_pt = Vec3::new(
        det_a.reference.cg_body.x + 1.2,
        det_a.reference.cg_body.y,
        det_a.reference.cg_body.z,
    );
    for _ in 0..250 {
        step_with_half_sine_impulse(
            &mut det_a,
            t0_det,
            0.15,
            false,
            pitch_pt,
            Vec3::new(0.0, -3000.0, 0.0),
            &mut eval,
        );
        step_with_half_sine_impulse(
            &mut det_b,
            t0_det,
            0.15,
            false,
            pitch_pt,
            Vec3::new(0.0, -3000.0, 0.0),
            &mut eval,
        );
    }
    let det_delta = (det_a.reference_point().y - det_b.reference_point().y).abs()
        + (det_a.state.quaternion.x - det_b.state.quaternion.x).abs()
        + (det_a.state.quaternion.z - det_b.state.quaternion.z).abs();
    record(&mut tests, &mut n, "固定步长可重复", det_delta < 1e-12);

    let bump = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.4, y: 0.0 },
            CurveKeyframeV1 { x: 0.7, y: 0.0 },
        ],
        segments: vec![CurveSegmentV1 {
            kind: CurveSegmentKind::Bump,
            amplitude: Some(20.0),
            cycles: None,
            freq_start: None,
            freq_end: None,
        }],
        clamp_outside: Some(false),
    };
    let mut frame_input = clean_base.clone();
    frame_input.excitation = Some(ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: 1.0,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Left),
            corners: [Some(bump.clone()), None, Some(bump), None],
        }),
        grip: None,
        aero: None,
        driver: None,
    });
    let mut frame_sim = settled_sim(&frame_input, 0.4);
    let mut frame_steps = 0;
    for _ in 0..90 {
        frame_steps += frame_sim.advance(1.0 / 60.0);
    }
    let mut fixed_sim = settled_sim(&frame_input, 0.4);
    fixed_sim.run_for(frame_steps as Scalar * SIM_DT, SIM_DT);
    let frame_delta = (frame_sim.reference_point().y - fixed_sim.reference_point().y).abs()
        + (frame_sim.state.quaternion.x - fixed_sim.state.quaternion.x).abs()
        + (frame_sim.state.omega_body.x - fixed_sim.state.omega_body.x).abs();
    record(
        &mut tests,
        &mut n,
        "渲染帧率不影响物理",
        frame_delta < 1e-9 && frame_sim.scheduler.last_substeps > 0,
    );

    let mut slide_input = clean_base.clone();
    slide_input.boundary.slope_deg = 10.0;
    slide_input.boundary.bank_deg = 10.0;
    slide_input.boundary.surface_grip = 0.2;
    let slide_sim = settled_sim(&slide_input, 2.0);
    let slide_distance = scalar::js_hypot2(slide_sim.state.position.x, slide_sim.state.position.z);
    record(
        &mut tests,
        &mut n,
        "低附着六自由度滑移",
        slide_distance > 0.05 && slide_sim.flags.finite,
    );

    let dyn_curb = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.06, y: 0.0 },
            CurveKeyframeV1 { x: 0.24, y: 0.0 },
        ],
        segments: vec![CurveSegmentV1 {
            kind: CurveSegmentKind::Bump,
            amplitude: Some(32.0),
            cycles: None,
            freq_start: None,
            freq_end: None,
        }],
        clamp_outside: Some(false),
    };
    let dyn_brake = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.0, y: 0.0 },
            CurveKeyframeV1 { x: 0.08, y: 0.75 },
            CurveKeyframeV1 { x: 0.5, y: 0.75 },
        ],
        segments: vec![
            CurveSegmentV1::new(CurveSegmentKind::Smooth),
            CurveSegmentV1::new(CurveSegmentKind::Linear),
        ],
        clamp_outside: Some(true),
    };
    let mut dyn_load_input = clean_base.clone();
    dyn_load_input.setup.cg_lateral = 0.0;
    dyn_load_input.boundary.speed_kph = 140.0;
    dyn_load_input.excitation = Some(ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: 0.5,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Left),
            corners: [Some(dyn_curb.clone()), None, Some(dyn_curb), None],
        }),
        grip: None,
        aero: None,
        driver: Some(DriverInputChannelV1 {
            steer_deg: None,
            throttle: Some(PiecewiseCurveV1::linear(0.0, 0.0, 0.5, 0.0)),
            brake: Some(dyn_brake),
        }),
    });
    let mut dyn_load_sim = Sim::new(dyn_load_input);
    let mut dyn_nonneg = true;
    let mut dyn_min_load = Scalar::INFINITY;
    let mut dyn_max_load = 0.0;
    for _ in 0..250 {
        dyn_load_sim.step_into(SIM_DT, &mut eval);
        for corner in &eval.corners {
            if !corner.force.is_finite() || corner.force < 0.0 {
                dyn_nonneg = false;
            }
            dyn_min_load = scalar::js_min(dyn_min_load, corner.force);
            dyn_max_load = scalar::js_max(dyn_max_load, corner.force);
        }
    }
    record(
        &mut tests,
        &mut n,
        "动态法向载荷非负",
        dyn_load_sim.flags.finite && dyn_nonneg && (dyn_max_load - dyn_min_load) > 1000.0,
    );

    let mut hold_sim = settled_sim(&level_input, 0.5);
    hold_sim.state.velocity.x = 0.0005;
    for _ in 0..4 {
        hold_sim.step_into(SIM_DT, &mut eval);
    }
    record(
        &mut tests,
        &mut n,
        "低速驻车",
        hold_sim.state.velocity.x.abs() < 1e-12
            && hold_sim.contact.mode == crate::dynamics::ContactMode::Hold,
    );

    let mut stop_sim = settled_sim(&level_input, 0.5);
    let stop_x = stop_sim.state.position.x;
    stop_sim.state.velocity.x = 0.01;
    stop_sim.step_into(SIM_DT, &mut eval);
    let stop_dx = stop_sim.state.position.x - stop_x;
    record(
        &mut tests,
        &mut n,
        "滑移不反向",
        (0.0..1e-6).contains(&stop_sim.state.velocity.x) && (0.0..1e-4).contains(&stop_dx),
    );

    let chirp = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.2, y: 0.0 },
            CurveKeyframeV1 { x: 0.8, y: 0.0 },
        ],
        segments: vec![CurveSegmentV1 {
            kind: CurveSegmentKind::Chirp,
            amplitude: Some(10.0),
            cycles: None,
            freq_start: Some(2.0),
            freq_end: Some(5.0),
        }],
        clamp_outside: Some(false),
    };
    let mut sweep_input = level_input.clone();
    sweep_input.setup.arb_rate_f = 744.573_106_985_505_2;
    sweep_input.setup.arb_rate_r = 944.406_610_133_424_5;
    sweep_input.excitation = Some(ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: 0.9,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::All),
            corners: [
                Some(chirp.clone()),
                Some(chirp.clone()),
                Some(chirp.clone()),
                Some(chirp),
            ],
        }),
        grip: None,
        aero: None,
        driver: None,
    });
    let mut sweep_sim = settled_sim(&sweep_input, 0.2);
    let sweep_h0 = sweep_sim.reference.heave;
    let mut sweep_heave_peak = 0.0;
    let mut sweep_max_arb = 0.0;
    for _ in 0..300 {
        sweep_sim.step_into(SIM_DT, &mut eval);
        sweep_heave_peak = scalar::js_max(
            sweep_heave_peak,
            (eval.ref_pos.y - sweep_h0).abs() * 1000.0,
        );
        for corner in &eval.corners {
            sweep_max_arb = scalar::js_max(sweep_max_arb, corner.arb_force.abs());
        }
    }
    record(
        &mut tests,
        &mut n,
        "七柱同相扫频零防倾杆力",
        sweep_sim.flags.finite && sweep_heave_peak > 1.0 && sweep_max_arb < 1e-4,
    );

    let mut bump_input = level_input.clone();
    bump_input.setup.torsion_rate_f = 820.0;
    bump_input.setup.torsion_rate_r = 940.0;
    bump_input.setup.damper_rate_f = 1300.0;
    bump_input.setup.damper_rate_r = 9000.0;
    bump_input.setup.bump_stop_gap_f = 15.0;
    bump_input.setup.bump_stop_gap_r = 15.0;
    let mut bump_sim = settled_sim(&bump_input, 0.2);
    let t0_bump = bump_sim.time;
    let mut max_bump = 0.0;
    let mut min_bump = Scalar::INFINITY;
    for _ in 0..200 {
        step_with_half_sine_impulse(
            &mut bump_sim,
            t0_bump,
            0.14,
            true,
            Vec3::zero(),
            Vec3::new(0.0, -9000.0, 0.0),
            &mut eval,
        );
        for corner in &eval.corners {
            max_bump = scalar::js_max(max_bump, corner.bump_stop_force);
            min_bump = scalar::js_min(min_bump, corner.bump_stop_force);
        }
    }
    record(
        &mut tests,
        &mut n,
        "触底限位非负耗散",
        bump_sim.flags.finite && max_bump > 500.0 && min_bump >= 0.0,
    );

    let lock_f = first_lock_at_bias(&clean_base, 66.0, &mut eval);
    let lock_r = first_lock_at_bias(&clean_base, 48.0, &mut eval);
    record(
        &mut tests,
        &mut n,
        "制动分配切换前后先抱死",
        lock_f.3
            && lock_r.3
            && lock_f.1 >= 0.0
            && lock_r.1 >= 0.0
            && lock_f.2 < -0.02
            && lock_f.0.is_some_and(|index| index < 2)
            && lock_r.0.is_some_and(|index| index >= 2),
    );

    let width = clean_base.vehicle.tire_width_f;
    let compound = clean_base.setup.tire_compound;
    let f_even = tire::peak_force(TIRE_N_REF, DEFAULT_SURFACE_GRIP, compound, width) * 2.0;
    let f_transfer = tire::peak_force(TIRE_N_REF * 1.6, DEFAULT_SURFACE_GRIP, compound, width)
        + tire::peak_force(TIRE_N_REF * 0.4, DEFAULT_SURFACE_GRIP, compound, width);
    let mu_flat = tire::effective_mu_with_camber(TIRE_N_REF, DEFAULT_SURFACE_GRIP, compound, width, 0.0);
    let mu_camber = tire::effective_mu_with_camber(TIRE_N_REF, DEFAULT_SURFACE_GRIP, compound, width, 0.05);
    let cy_light = tire::effective_cy(900.0, compound, width);
    let cy_heavy = tire::effective_cy(3400.0, compound, width);
    let camber_thrust_ok = mu_camber < mu_flat
        && cy_light > cy_heavy
        && tire::camber_slip_offset(0.05) > 0.0;
    let mut corner_input = clean_base.clone();
    corner_input.setup.cg_lateral = 0.0;
    corner_input.setup.camber_shim_deg_f = -2.0;
    corner_input.boundary.speed_kph = 140.0;
    corner_input.boundary.speed_hold = true;
    corner_input.excitation = Some(ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: 1.2,
        road: None,
        grip: None,
        aero: None,
        driver: Some(DriverInputChannelV1 {
            steer_deg: Some(PiecewiseCurveV1 {
                keyframes: vec![
                    CurveKeyframeV1 { x: 0.0, y: 0.0 },
                    CurveKeyframeV1 { x: 0.15, y: 6.0 },
                    CurveKeyframeV1 { x: 1.2, y: 6.0 },
                ],
                segments: vec![
                    CurveSegmentV1::new(CurveSegmentKind::Smooth),
                    CurveSegmentV1::new(CurveSegmentKind::Linear),
                ],
                clamp_outside: Some(true),
            }),
            throttle: None,
            brake: None,
        }),
    });
    let mut corner_sim = Sim::new(corner_input);
    let mut max_usage = 0.0;
    for _ in 0..400 {
        corner_sim.step_into(SIM_DT, &mut eval);
        for corner in &eval.corners {
            max_usage = scalar::js_max(max_usage, corner.tire.usage);
        }
    }
    corner_sim.capture_committed_into(&mut eval);
    record(
        &mut tests,
        &mut n,
        "轮胎载荷敏感与摩擦椭圆有界",
        corner_sim.flags.finite
            && f_even > f_transfer + 50.0
            && camber_thrust_ok
            && max_usage <= 1.0 + 1e-6
            && eval.accel_lat_g.abs() > 0.5,
    );

    let mut aero_input = clean_base.clone();
    aero_input.boundary.surface_grip = 0.0;
    aero_input.setup.aero_level = 80.0;
    aero_input.setup.aero_balance = 40.0;
    let mut aero_40 = Sim::new(aero_input.clone());
    aero_input.setup.aero_balance = 50.0;
    let mut aero_50 = Sim::new(aero_input);
    aero_40.capture_committed_into(&mut eval);
    let d0 = eval.aero.downforce_n;
    aero_40.state.velocity.x = 40.0;
    aero_40.capture_committed_into(&mut eval);
    let d40 = eval.aero.downforce_n;
    aero_40.state.velocity.x = 80.0;
    aero_40.capture_committed_into(&mut eval);
    let df40 = eval.aero.downforce_n;
    let mz40 = eval.moment_parts.aero.z;
    let sn40 = eval.sum_normal;
    aero_50.state.velocity.x = 80.0;
    aero_50.capture_committed_into(&mut eval);
    let df50 = eval.aero.downforce_n;
    let mz50 = eval.moment_parts.aero.z;
    let sn50 = eval.sum_normal;
    let ratio = if d40 > 1.0 { df40 / d40 } else { 0.0 };
    record(
        &mut tests,
        &mut n,
        "气动下压力平方律与平衡隔离",
        d0 == 0.0
            && (ratio - 4.0).abs() < 1e-9
            && (df40 - df50).abs() < 1e-6
            && (sn40 - sn50).abs() < 1e-6
            && mz50 < mz40 - 1000.0
            && (sn40 - aero_40.reference.total_weight).abs() < 1.0,
    );

    let mut cruise_input = clean_base.clone();
    cruise_input.setup.cg_lateral = 0.0;
    cruise_input.boundary.speed_kph = 260.0;
    cruise_input.boundary.speed_hold = true;
    let mut cruise = Sim::new(cruise_input);
    let cruise_v0 = planar_speed(&cruise);
    let cruise_h0 = cruise.reference_point().y;
    cruise.run_for(0.5, SIM_DT);
    let cruise_dv = (planar_speed(&cruise) - cruise_v0).abs() / scalar::js_max(cruise_v0, 1.0);
    let cruise_dh = (cruise.reference_point().y - cruise_h0).abs();

    let mut trim_corner_input = clean_base.clone();
    trim_corner_input.setup.camber_shim_deg_f = -2.0;
    trim_corner_input.setup.camber_shim_deg_r = -1.2;
    trim_corner_input.boundary.speed_kph = 220.0;
    trim_corner_input.boundary.target_lat_g = 2.0;
    let mut trim_corner = Sim::new(trim_corner_input.clone());
    let mut corner_target_g = trim_corner_input.boundary.target_lat_g;
    if let Some(probe) = trim_corner
        .trim_result
        .filter(|p| !p.feasible && p.max_lat_g.is_finite() && p.max_lat_g > 0.6)
    {
        corner_target_g = scalar::js_min(2.0, probe.max_lat_g * 0.85);
        trim_corner_input.boundary.target_lat_g = corner_target_g;
        trim_corner = Sim::new(trim_corner_input);
    }
    let corner_v0 = planar_speed(&trim_corner);
    trim_corner.run_for(0.5, SIM_DT);
    let corner_dv = (planar_speed(&trim_corner) - corner_v0).abs() / scalar::js_max(corner_v0, 1.0);

    let mut over_input = clean_base.clone();
    over_input.boundary.speed_kph = 140.0;
    over_input.boundary.target_lat_g = 4.2;
    over_input.setup.tire_compound = TireCompound::C1;
    let over = compute_trim(&TrimInput::new(&over_input));
    record(
        &mut tests,
        &mut n,
        "高速稳态巡航与定弯配平",
        cruise.flags.finite
            && trim_corner.flags.finite
            && cruise.trim_result.is_some_and(|trim| trim.feasible)
            && corner_target_g >= 0.5
            && trim_corner.trim_result.is_some_and(|trim| trim.feasible)
            && cruise_dv < 1e-3
            && cruise_dh < 1e-3
            && corner_dv < 1e-3
            && !over.feasible
            && over.limit_axle.is_some(),
    );

    let mut eval_zero = Evaluation::default();
    let dwell_straight =
        evaluate_markov_zero_excitation_dwell(&clean_base, 200.0, 0.0, &mut eval, &mut eval_zero);
    let mut dwell_corner_lat_g = 1.8;
    let mut dwell_corner = evaluate_markov_zero_excitation_dwell(
        &clean_base,
        200.0,
        dwell_corner_lat_g,
        &mut eval,
        &mut eval_zero,
    );
    if !dwell_corner.feasible
        && dwell_corner.max_lat_g.is_finite()
        && dwell_corner.max_lat_g > 0.6
    {
        dwell_corner_lat_g = scalar::js_min(1.8, dwell_corner.max_lat_g * 0.85);
        dwell_corner = evaluate_markov_zero_excitation_dwell(
            &clean_base,
            200.0,
            dwell_corner_lat_g,
            &mut eval,
            &mut eval_zero,
        );
    }
    record(
        &mut tests,
        &mut n,
        "同源零激励驻留律",
        dwell_straight.feasible
            && dwell_straight.finite
            && dwell_straight.bit_identical
            && dwell_straight.max_drift < 1e-12
            && dwell_corner_lat_g >= 0.5
            && dwell_corner.feasible
            && dwell_corner.finite
            && dwell_corner.bit_identical
            && dwell_corner.max_drift < 1e-12,
    );

    debug_assert_eq!(n, 17);
    tests
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_all_31_pass(label: &str, input: &PhysicsInputV1) {
        let report = run_all(input);
        assert_eq!(report.static_tests.len(), 14);
        assert_eq!(report.dynamic_tests.len(), 17);
        assert_eq!(report.total(), 31);
        for test in report
            .static_tests
            .iter()
            .chain(report.dynamic_tests.iter())
        {
            if !test.ok {
                std::eprintln!("selftest failed ({label}): {}", test.name);
            }
        }
        assert!(report.all_pass(), "{label}: passed {}/31", report.passed());
    }

    #[test]
    fn thirty_one_real_checks_pass_and_keep_frozen_partition() {
        assert_all_31_pass("default", &PhysicsInputV1::default());
    }

    #[test]
    fn low_aero_and_wet_tire_configs_pass_all_31_self_tests() {
        let mut low_aero = PhysicsInputV1::default();
        low_aero.setup.aero_level = 0.0;
        assert_all_31_pass("aero_level=0.0", &low_aero);

        let mut wet_tire = PhysicsInputV1::default();
        wet_tire.setup.tire_compound = TireCompound::Inter;
        assert_all_31_pass("tire_compound=Inter", &wet_tire);

        let mut low_aero_wet = PhysicsInputV1::default();
        low_aero_wet.setup.aero_level = 0.0;
        low_aero_wet.setup.tire_compound = TireCompound::Inter;
        assert_all_31_pass("aero_level=0.0+Inter", &low_aero_wet);
    }

    #[test]
    fn markov_zero_excitation_dwell_holds_below_1e_12_and_none_matches_zero_bitwise() {
        let base = PhysicsInputV1::default();
        let mut eval_none = Evaluation::default();
        let mut eval_zero = Evaluation::default();

        let straight =
            evaluate_markov_zero_excitation_dwell(&base, 200.0, 0.0, &mut eval_none, &mut eval_zero);
        assert!(straight.feasible, "200 km/h straight cruise trim must be feasible");
        assert!(straight.finite, "200 km/h straight cruise must stay finite");
        assert!(
            straight.bit_identical,
            "200 km/h straight cruise None vs 0.0 trajectories must be bit-identical"
        );
        assert!(
            straight.max_drift < 1e-12,
            "200 km/h straight cruise drift {} >= 1e-12",
            straight.max_drift
        );

        let corner =
            evaluate_markov_zero_excitation_dwell(&base, 200.0, 1.8, &mut eval_none, &mut eval_zero);
        assert!(corner.feasible, "200 km/h 1.8 G corner trim must be feasible");
        assert!(corner.finite, "200 km/h 1.8 G corner must stay finite");
        assert!(
            corner.bit_identical,
            "200 km/h 1.8 G corner None vs 0.0 trajectories must be bit-identical"
        );
        assert!(
            corner.max_drift < 1e-12,
            "200 km/h 1.8 G corner drift {} >= 1e-12",
            corner.max_drift
        );
    }
}
