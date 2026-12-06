//! The frozen 14 static + 16 dynamic built-in physics self-checks.

use crate::{
    config::{ExcitationKind, FlatStateV08, Regime, TireCompound, Venue, RAD},
    dynamics::{euler_from_quat, Evaluation, Sim, SIM_DT},
    excitation,
    static_solver::{run_self_tests, SelfTest},
    tire::{self, TireStatus},
    trim::{compute_trim, TrimInput},
};
use fs01_math::{scalar, Scalar};

#[derive(Clone, Copy, Debug)]
pub struct SelfTestReport {
    pub static_tests: [SelfTest; 14],
    pub dynamic_tests: [SelfTest; 16],
}

impl SelfTestReport {
    pub const fn total(&self) -> usize {
        30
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

pub fn run_all(source: &FlatStateV08) -> SelfTestReport {
    SelfTestReport {
        static_tests: run_self_tests(source),
        dynamic_tests: run_dynamic_self_tests(source),
    }
}

fn record(tests: &mut [SelfTest; 16], index: &mut usize, name: &'static str, ok: bool) {
    tests[*index] = SelfTest { name, ok };
    *index += 1;
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn start_with(
    sim: &mut Sim,
    kind: ExcitationKind,
    update: fn(&mut crate::config::ExcitationSpec),
) {
    let mut spec = excitation::preset(kind, sim.time);
    update(&mut spec);
    sim.start_excitation_spec(spec);
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn settled_sim(source: &FlatStateV08, seconds: Scalar) -> Sim {
    let mut sim = Sim::new(*source);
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

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn first_lock_at_bias(base_default: &FlatStateV08, bias: Scalar, eval: &mut Evaluation) -> (Option<usize>, Scalar, bool) {
    let mut source = *base_default;
    source.venue = Venue::ProvingGround;
    source.regime = Regime::Cruise;
    source.speed_kph = 160.0;
    source.brake_bias = bias;
    let mut sim = Sim::new(source);
    start_with(&mut sim, ExcitationKind::HeavyBrake, |spec| {
        spec.params.brake_peak = 0.72;
        spec.duration = 2.0;
    });
    let mut first = None;
    let mut min_omega = Scalar::INFINITY;
    for _ in 0..450 {
        sim.step_into(SIM_DT, eval);
        for index in 0..4 {
            min_omega = scalar::js_min(min_omega, sim.state.wheel_omega[index]);
            if first.is_none() && eval.corners[index].tire.status == TireStatus::Lock {
                first = Some(index);
            }
        }
    }
    (first, min_omega, sim.flags.finite)
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn run_dynamic_self_tests(source: &FlatStateV08) -> [SelfTest; 16] {
    let mut tests = [SelfTest {
        name: "",
        ok: false,
    }; 16];
    let mut n = 0;
    let mut eval = Evaluation::default();
    let base_default = FlatStateV08::default();

    let mut level_source = *source;
    level_source.slope = 0.0;
    level_source.bank = 0.0;
    let mut level_sim = settled_sim(&level_source, 2.5);
    level_sim.capture_committed_into(&mut eval);
    let level_error = max_load_error(&eval, &level_sim.reference.loads);
    let level_pose = (eval.euler.y.abs() + eval.euler.z.abs()) * RAD;
    let level_nonneg = eval
        .corners
        .iter()
        .all(|corner| corner.force >= 0.0 && corner.force.is_finite());
    record(
        &mut tests,
        &mut n,
        "动态水平稳态",
        level_error < 1.0 && level_pose < 0.02 && level_sim.flags.finite,
    );

    let mut tilted_source = *source;
    tilted_source.slope = 8.0;
    tilted_source.bank = 7.0;
    let mut tilted_sim = settled_sim(&tilted_source, 4.0);
    let tilted_target = crate::static_solver::compute_static(&tilted_source);
    tilted_sim.capture_committed_into(&mut eval);
    let tilted_error = max_load_error(&eval, &tilted_target.loads);
    record(
        &mut tests,
        &mut n,
        "倾斜路面动态收敛",
        tilted_error < 3.0 && tilted_sim.flags.finite,
    );

    let mut heave_sim = settled_sim(source, 1.5);
    heave_sim.start_excitation(ExcitationKind::ImpulseHeave);
    let mut heave_peak = 0.0;
    for _ in 0..600 {
        heave_sim.step_into(SIM_DT, &mut eval);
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

    let mut soft_source = *source;
    soft_source.arb_front = 0.0;
    soft_source.arb_rear = 0.0;
    let mut hard_source = *source;
    hard_source.arb_front = 100.0;
    hard_source.arb_rear = 100.0;
    let mut roll_soft = settled_sim(&soft_source, 1.2);
    let mut roll_hard = settled_sim(&hard_source, 1.2);
    roll_soft.start_excitation(ExcitationKind::ImpulseRoll);
    roll_hard.start_excitation(ExcitationKind::ImpulseRoll);
    let mut soft_roll = 0.0;
    let mut hard_roll = 0.0;
    for _ in 0..450 {
        roll_soft.step_into(SIM_DT, &mut eval);
        roll_hard.step_into(SIM_DT, &mut eval);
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
        hard_roll < soft_roll && soft_roll > 1e-5,
    );

    let mut det_a = settled_sim(source, 0.4);
    let mut det_b = settled_sim(source, 0.4);
    det_a.start_excitation(ExcitationKind::ImpulsePitch);
    det_b.start_excitation(ExcitationKind::ImpulsePitch);
    det_a.run_for(0.5, SIM_DT);
    det_b.run_for(0.5, SIM_DT);
    let det_delta = (det_a.reference_point().y - det_b.reference_point().y).abs()
        + (det_a.state.quaternion.x - det_b.state.quaternion.x).abs()
        + (det_a.state.quaternion.z - det_b.state.quaternion.z).abs();
    record(&mut tests, &mut n, "固定步长可重复", det_delta < 1e-12);

    let mut frame_sim = settled_sim(source, 0.4);
    frame_sim.start_excitation(ExcitationKind::ImpulseRoll);
    let mut frame_steps = 0;
    for _ in 0..90 {
        frame_steps += frame_sim.advance(1.0 / 60.0);
    }
    let mut fixed_sim = settled_sim(source, 0.4);
    fixed_sim.start_excitation(ExcitationKind::ImpulseRoll);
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

    let mut slide_source = *source;
    slide_source.slope = 10.0;
    slide_source.bank = 10.0;
    slide_source.friction = 0.2;
    let slide_sim = settled_sim(&slide_source, 2.0);
    let slide_distance = scalar::js_hypot2(slide_sim.state.position.x, slide_sim.state.position.z);
    record(
        &mut tests,
        &mut n,
        "低附着六自由度滑移",
        slide_distance > 0.05 && slide_sim.flags.finite,
    );

    record(&mut tests, &mut n, "动态法向载荷非负", level_nonneg);

    let mut hold_sim = settled_sim(&level_source, 0.5);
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

    let mut stop_sim = settled_sim(&level_source, 0.5);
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

    let mut sweep_source = level_source;
    sweep_source.arb_front = 100.0;
    sweep_source.arb_rear = 100.0;
    let mut sweep_sim = settled_sim(&sweep_source, 0.2);
    start_with(&mut sweep_sim, ExcitationKind::HeaveSweep, |spec| {
        spec.params.amplitude_mm = 10.0;
        spec.params.f_start_hz = 2.0;
        spec.params.f_end_hz = 5.0;
        spec.params.sweep_duration = 0.6;
        spec.duration = 0.7;
    });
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

    let mut bump_source = level_source;
    bump_source.wheel_rate_f = 80.0;
    bump_source.wheel_rate_r = 90.0;
    bump_source.damping_f = 0.25;
    bump_source.damping_r = 0.25;
    bump_source.bump_stop_gap_f = 15.0;
    bump_source.bump_stop_gap_r = 15.0;
    let mut bump_sim = settled_sim(&bump_source, 0.2);
    start_with(&mut bump_sim, ExcitationKind::ImpulseHeave, |spec| {
        spec.params.scale = 2.0
    });
    let mut max_bump = 0.0;
    let mut min_bump = Scalar::INFINITY;
    for _ in 0..200 {
        bump_sim.step_into(SIM_DT, &mut eval);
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

    let lock_f = first_lock_at_bias(&base_default, 66.0, &mut eval);
    let lock_r = first_lock_at_bias(&base_default, 48.0, &mut eval);
    record(
        &mut tests,
        &mut n,
        "制动分配切换前后先抱死",
        lock_f.2
            && lock_r.2
            && lock_f.1 >= 0.0
            && lock_r.1 >= 0.0
            && lock_f.0.is_some_and(|index| index < 2)
            && lock_r.0.is_some_and(|index| index >= 2),
    );

    let width = base_default.tire_width_f;
    let f_even = tire::peak_force(2000.0, 1.4, TireCompound::C3, width) * 2.0;
    let f_transfer = tire::peak_force(3200.0, 1.4, TireCompound::C3, width)
        + tire::peak_force(800.0, 1.4, TireCompound::C3, width);
    let mut corner_source = base_default;
    corner_source.venue = Venue::ProvingGround;
    corner_source.regime = Regime::Cruise;
    corner_source.speed_kph = 140.0;
    corner_source.speed_hold = true;
    let mut corner_sim = Sim::new(corner_source);
    start_with(&mut corner_sim, ExcitationKind::StepSteer, |spec| {
        spec.params.steer_deg = 6.0;
        spec.duration = 1.2;
    });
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
            && max_usage <= 1.0 + 1e-6
            && eval.accel_lat_g.abs() > 0.5,
    );

    let mut aero_source = base_default;
    aero_source.venue = Venue::ProvingGround;
    aero_source.regime = Regime::Static;
    aero_source.aero_level = 80.0;
    aero_source.aero_balance = 40.0;
    let mut aero_40 = Sim::new(aero_source);
    aero_source.aero_balance = 50.0;
    let mut aero_50 = Sim::new(aero_source);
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
    let ratio = if d40 > 1.0 { df40 / d40 } else { 0.0 };
    record(
        &mut tests,
        &mut n,
        "气动下压力平方律与平衡隔离",
        d0 == 0.0
            && (ratio - 4.0).abs() < 1e-9
            && (df40 - df50).abs() < 1e-6
            && mz50 < mz40 - 1000.0
            && (sn40 - aero_40.reference.total_weight).abs() < 1.0,
    );

    let mut cruise_source = base_default;
    cruise_source.venue = Venue::ProvingGround;
    cruise_source.regime = Regime::Cruise;
    cruise_source.speed_kph = 260.0;
    let mut cruise = Sim::new(cruise_source);
    let cruise_v0 = planar_speed(&cruise);
    let cruise_h0 = cruise.reference_point().y;
    cruise.run_for(0.5, SIM_DT);
    let cruise_dv = (planar_speed(&cruise) - cruise_v0).abs() / scalar::js_max(cruise_v0, 1.0);
    let cruise_dh = (cruise.reference_point().y - cruise_h0).abs();
    let mut trim_corner_source = base_default;
    trim_corner_source.venue = Venue::ProvingGround;
    trim_corner_source.regime = Regime::Corner;
    trim_corner_source.speed_kph = 220.0;
    trim_corner_source.target_lat_g = 2.0;
    let mut trim_corner = Sim::new(trim_corner_source);
    let corner_v0 = planar_speed(&trim_corner);
    trim_corner.run_for(0.5, SIM_DT);
    let corner_dv = (planar_speed(&trim_corner) - corner_v0).abs() / scalar::js_max(corner_v0, 1.0);
    let mut over_source = base_default;
    over_source.venue = Venue::ProvingGround;
    over_source.regime = Regime::Corner;
    over_source.speed_kph = 140.0;
    over_source.target_lat_g = 4.2;
    over_source.tire_compound = TireCompound::C1;
    let over = compute_trim(&TrimInput::new(&over_source));
    record(
        &mut tests,
        &mut n,
        "高速稳态巡航与定弯配平",
        cruise.flags.finite
            && trim_corner.flags.finite
            && cruise.trim_result.is_some_and(|trim| trim.feasible)
            && trim_corner.trim_result.is_some_and(|trim| trim.feasible)
            && cruise_dv < 1e-3
            && cruise_dh < 1e-3
            && corner_dv < 1e-3
            && !over.feasible
            && over.limit_axle.is_some(),
    );

    debug_assert_eq!(n, 16);
    tests
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::InputV3;

    #[test]
    fn thirty_real_checks_pass_and_keep_frozen_partition() {
        let report = run_all(&FlatStateV08::default());
        assert_eq!(report.static_tests.len(), 14);
        assert_eq!(report.dynamic_tests.len(), 16);
        assert_eq!(report.total(), 30);
        for test in report
            .static_tests
            .iter()
            .chain(report.dynamic_tests.iter())
        {
            if !test.ok {
                std::eprintln!("selftest failed: {}", test.name);
            }
        }
        assert!(report.all_pass(), "passed {}/30", report.passed());
    }

    #[test]
    fn custom_excitation_input_remains_copyable_for_replay() {
        let input = InputV3 {
            excitation: Some(excitation::preset(ExcitationKind::ImpulseHeave, 0.0)),
            ..InputV3::default()
        };
        let copy = input.clone();
        assert_eq!(input, copy);
    }
}
