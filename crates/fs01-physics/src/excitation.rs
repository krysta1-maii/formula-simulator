//! Deterministic road, impulse and maneuver excitation generators.

use crate::config::{
    ExcitationKind, ExcitationParams, ExcitationSide, ExcitationSpec, ImpulseKind, LoopMode,
};
use fs01_math::{scalar, Scalar};

pub const SIM_IMPULSE_SECONDS: Scalar = 0.12;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ExcitationCategory {
    Road,
    Impulse,
    Maneuver,
}

pub const fn category(kind: ExcitationKind) -> ExcitationCategory {
    match kind {
        ExcitationKind::KerbStrike
        | ExcitationKind::KerbSawtooth
        | ExcitationKind::HeaveSweep
        | ExcitationKind::RollWarp => ExcitationCategory::Road,
        ExcitationKind::ImpulseHeave
        | ExcitationKind::ImpulseRoll
        | ExcitationKind::ImpulsePitch => ExcitationCategory::Impulse,
        _ => ExcitationCategory::Maneuver,
    }
}

pub const fn tail_duration(kind: ExcitationKind) -> Scalar {
    match category(kind) {
        ExcitationCategory::Road => 0.6,
        ExcitationCategory::Maneuver => 0.4,
        ExcitationCategory::Impulse => 1.4,
    }
}

pub const fn preset_duration(kind: ExcitationKind) -> Scalar {
    match kind {
        ExcitationKind::KerbStrike => 1.8,
        ExcitationKind::KerbSawtooth => 2.2,
        ExcitationKind::HeaveSweep => 4.0,
        ExcitationKind::RollWarp => 3.5,
        ExcitationKind::ImpulseHeave
        | ExcitationKind::ImpulseRoll
        | ExcitationKind::ImpulsePitch => SIM_IMPULSE_SECONDS,
        ExcitationKind::Launch => 3.8,
        ExcitationKind::HeavyBrake => 4.5,
        ExcitationKind::TrailBrake | ExcitationKind::StepSteer => 3.5,
        ExcitationKind::ChicaneFlick | ExcitationKind::AeroHeavyBrake => 3.4,
        ExcitationKind::ExitPower
        | ExcitationKind::AeroSlowSteer
        | ExcitationKind::AeroFastSteer => 3.2,
        ExcitationKind::AeroHighSpeedKerb => 1.8,
    }
}

pub const fn preset_loop_mode(kind: ExcitationKind) -> LoopMode {
    match kind {
        ExcitationKind::KerbStrike
        | ExcitationKind::KerbSawtooth
        | ExcitationKind::HeaveSweep
        | ExcitationKind::RollWarp
        | ExcitationKind::ImpulseHeave
        | ExcitationKind::ImpulseRoll
        | ExcitationKind::ImpulsePitch
        | ExcitationKind::ChicaneFlick
        | ExcitationKind::AeroHighSpeedKerb => LoopMode::Continuous,
        _ => LoopMode::Reset,
    }
}

pub fn preset_params(kind: ExcitationKind) -> ExcitationParams {
    let duration = preset_duration(kind);
    let mut params = ExcitationParams {
        amplitude_mm: 0.0,
        speed_kph: 120.0,
        side: ExcitationSide::Left,
        pulse_length_m: 2.2,
        freq_hz: 8.0,
        cycles: 6.0,
        f_start_hz: 1.0,
        f_end_hz: 8.0,
        sweep_duration: scalar::js_max(0.5, duration - 0.8),
        scale: 1.0,
        steer_deg: 6.0,
        throttle_peak: 1.0,
        brake_peak: 1.0,
        speed_hold: false,
        impulse_kind: kind.impulse_kind(),
    };
    match kind {
        ExcitationKind::KerbStrike => params.amplitude_mm = 25.0,
        ExcitationKind::KerbSawtooth => {
            params.amplitude_mm = 18.0;
            params.speed_kph = 110.0;
        }
        ExcitationKind::HeaveSweep => {
            params.amplitude_mm = 10.0;
            params.sweep_duration = 3.2;
        }
        ExcitationKind::RollWarp => {
            params.amplitude_mm = 12.0;
            params.f_end_hz = 6.0;
            params.sweep_duration = 2.7;
        }
        ExcitationKind::ImpulseHeave
        | ExcitationKind::ImpulseRoll
        | ExcitationKind::ImpulsePitch => {}
        ExcitationKind::Launch => params.throttle_peak = 0.64,
        ExcitationKind::HeavyBrake => {
            params.speed_kph = 200.0;
            params.brake_peak = 0.345;
        }
        ExcitationKind::TrailBrake => {
            params.speed_kph = 160.0;
            params.brake_peak = 0.32;
            params.steer_deg = 3.2;
        }
        ExcitationKind::StepSteer => {
            params.speed_kph = 140.0;
            params.steer_deg = 2.2;
            params.speed_hold = true;
        }
        ExcitationKind::ChicaneFlick => {
            params.speed_kph = 150.0;
            params.steer_deg = 2.2;
            params.speed_hold = true;
        }
        ExcitationKind::ExitPower => {
            params.speed_kph = 85.0;
            params.steer_deg = 3.2;
            params.throttle_peak = 0.34;
        }
        ExcitationKind::AeroHeavyBrake => {
            params.speed_kph = 300.0;
            params.brake_peak = 0.385;
        }
        ExcitationKind::AeroHighSpeedKerb => {
            params.amplitude_mm = 22.0;
            params.speed_kph = 290.0;
            params.pulse_length_m = 3.0;
            params.speed_hold = true;
        }
        ExcitationKind::AeroSlowSteer => {
            params.speed_kph = 90.0;
            params.steer_deg = 3.8;
            params.speed_hold = true;
        }
        ExcitationKind::AeroFastSteer => {
            params.speed_kph = 240.0;
            params.steer_deg = 1.2;
            params.speed_hold = true;
        }
    }
    params
}

pub fn preset(kind: ExcitationKind, start_time: Scalar) -> ExcitationSpec {
    ExcitationSpec {
        kind,
        start_time: if start_time.is_finite() {
            start_time
        } else {
            0.0
        },
        duration: preset_duration(kind),
        r#loop: false,
        loop_mode: preset_loop_mode(kind),
        cycle_count: 1,
        params: preset_params(kind),
    }
}

/// Construct runtime physics data from already normalized wire parameters.
pub fn create_normalized(
    kind: ExcitationKind,
    start_time: Scalar,
    params: ExcitationParams,
    duration: Scalar,
    loop_enabled: bool,
    cycle_count: u32,
) -> ExcitationSpec {
    ExcitationSpec {
        kind,
        start_time: if start_time.is_finite() {
            start_time
        } else {
            0.0
        },
        duration: scalar::js_max(
            0.05,
            if duration.is_finite() {
                duration
            } else {
                preset_duration(kind)
            },
        ),
        r#loop: loop_enabled,
        loop_mode: preset_loop_mode(kind),
        cycle_count: cycle_count.max(1),
        params,
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Wave {
    pub y: Scalar,
    pub dy: Scalar,
}

fn window(tau: Scalar, total: Scalar, ramp: Scalar) -> Wave {
    if tau <= 0.0 || tau >= total {
        return Wave::default();
    }
    let r = scalar::js_min(ramp, total * 0.45);
    if r <= 1e-9 {
        return Wave { y: 1.0, dy: 0.0 };
    }
    if tau < r {
        let a = (scalar::PI * tau) / r;
        return Wave {
            y: 0.5 * (1.0 - scalar::cos(a)),
            dy: (0.5 * scalar::PI / r) * scalar::sin(a),
        };
    }
    if tau > total - r {
        let u = total - tau;
        let a = (scalar::PI * u) / r;
        return Wave {
            y: 0.5 * (1.0 - scalar::cos(a)),
            dy: -(0.5 * scalar::PI / r) * scalar::sin(a),
        };
    }
    Wave { y: 1.0, dy: 0.0 }
}

pub fn kerb_pulse(t: Scalar, t0: Scalar, width: Scalar, amplitude_m: Scalar) -> Wave {
    let tau = t - t0;
    if tau <= 0.0 || tau >= width || width <= 1e-6 {
        return Wave::default();
    }
    let w = (2.0 * scalar::PI) / width;
    let phase = w * tau;
    Wave {
        y: 0.5 * amplitude_m * (1.0 - scalar::cos(phase)),
        dy: 0.5 * amplitude_m * w * scalar::sin(phase),
    }
}

pub fn sawtooth_burst(
    t: Scalar,
    t0: Scalar,
    burst: Scalar,
    frequency_hz: Scalar,
    amplitude_m: Scalar,
) -> Wave {
    let tau = t - t0;
    if tau <= 0.0 || tau >= burst || burst <= 1e-6 {
        return Wave::default();
    }
    let ramp = scalar::js_min(0.5 / scalar::js_max(frequency_hz, 0.5), burst * 0.25);
    let envelope = window(tau, burst, ramp);
    let omega = 2.0 * scalar::PI * frequency_hz;
    let theta = omega * tau;
    let norm = 1.0 / 1.12;
    let raw = 0.5 * (1.0 - scalar::cos(theta) + 0.24 * scalar::sin(2.0 * theta)) * norm;
    let d_raw = 0.5 * (omega * scalar::sin(theta) + 0.48 * omega * scalar::cos(2.0 * theta)) * norm;
    let y = amplitude_m * envelope.y * raw;
    if y <= 0.0 {
        return Wave::default();
    }
    Wave {
        y,
        dy: amplitude_m * (envelope.dy * raw + envelope.y * d_raw),
    }
}

pub fn chirp(
    tau: Scalar,
    sweep_duration: Scalar,
    f0: Scalar,
    f1: Scalar,
    amplitude_m: Scalar,
) -> Wave {
    if tau <= 0.0 || tau >= sweep_duration || sweep_duration <= 1e-6 {
        return Wave::default();
    }
    let ramp = scalar::js_min(0.2, sweep_duration * 0.15);
    let envelope = window(tau, sweep_duration, ramp);
    let k = (f1 - f0) / sweep_duration;
    let instantaneous = f0 + k * tau;
    let phase = 2.0 * scalar::PI * (f0 * tau + 0.5 * k * tau * tau);
    let d_phase = 2.0 * scalar::PI * instantaneous;
    let sin = scalar::sin(phase);
    let cos = scalar::cos(phase);
    Wave {
        y: amplitude_m * envelope.y * sin,
        dy: amplitude_m * (envelope.dy * sin + envelope.y * d_phase * cos),
    }
}

pub fn smooth_ramp(t: Scalar, t0: Scalar, t1: Scalar, y0: Scalar, y1: Scalar) -> Scalar {
    if t <= t0 {
        return y0;
    }
    if t >= t1 || t1 <= t0 {
        return y1;
    }
    let u = (t - t0) / (t1 - t0);
    let s = u * u * (3.0 - 2.0 * u);
    y0 + (y1 - y0) * s
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Controls {
    pub steer_deg: Scalar,
    pub throttle: Scalar,
    pub brake: Scalar,
    pub speed_hold: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ExcitationOutput {
    pub active: bool,
    pub done: bool,
    pub progress: Scalar,
    pub elapsed: Scalar,
    pub has_road: bool,
    pub road_y: [Scalar; 4],
    pub road_vel_y: [Scalar; 4],
    pub controls: Option<Controls>,
}

impl Default for ExcitationOutput {
    fn default() -> Self {
        Self {
            active: false,
            done: true,
            progress: 1.0,
            elapsed: 0.0,
            has_road: false,
            road_y: [0.0; 4],
            road_vel_y: [0.0; 4],
            controls: None,
        }
    }
}

pub fn active_excitation(spec: Option<&ExcitationSpec>, time: Scalar) -> Option<&ExcitationSpec> {
    spec.filter(|spec| {
        let elapsed = time - spec.start_time;
        elapsed >= 0.0 && elapsed < spec.duration
    })
}

pub fn evaluate(
    spec: Option<&ExcitationSpec>,
    time: Scalar,
    wheelbase: Scalar,
) -> ExcitationOutput {
    let mut out = ExcitationOutput::default();
    let Some(spec) = spec else {
        return out;
    };
    let elapsed = time - spec.start_time;
    let duration = spec.duration;
    if elapsed < 0.0 || elapsed >= duration {
        out.done = elapsed >= duration;
        out.progress = if elapsed < 0.0 { 0.0 } else { 1.0 };
        out.elapsed = scalar::js_max(0.0, elapsed);
        return out;
    }
    let p = &spec.params;
    let wheelbase = if wheelbase.is_finite() {
        wheelbase
    } else {
        3.55
    };
    let amplitude_m = if p.amplitude_mm == 0.0 || p.amplitude_mm.is_nan() {
        0.0
    } else {
        p.amplitude_mm
    } / 1000.0;
    match spec.kind {
        ExcitationKind::KerbStrike => {
            let velocity = scalar::js_max(5.0, p.speed_kph / 3.6);
            let delay = wheelbase / velocity;
            let width = p.pulse_length_m / velocity;
            let front = kerb_pulse(elapsed, 0.05, width, amplitude_m);
            let rear = kerb_pulse(elapsed, 0.05 + delay, width, amplitude_m);
            let (front_index, rear_index) = if p.side == ExcitationSide::Right {
                (1, 3)
            } else {
                (0, 2)
            };
            out.road_y[front_index] = front.y;
            out.road_vel_y[front_index] = front.dy;
            out.road_y[rear_index] = rear.y;
            out.road_vel_y[rear_index] = rear.dy;
            out.has_road = true;
        }
        ExcitationKind::KerbSawtooth => {
            let velocity = scalar::js_max(5.0, p.speed_kph / 3.6);
            let delay = wheelbase / velocity;
            let burst = p.cycles / scalar::js_max(p.freq_hz, 1.0);
            let front = sawtooth_burst(elapsed, 0.05, burst, p.freq_hz, amplitude_m);
            let rear = sawtooth_burst(elapsed, 0.05 + delay, burst, p.freq_hz, amplitude_m);
            let (front_index, rear_index) = if p.side == ExcitationSide::Right {
                (1, 3)
            } else {
                (0, 2)
            };
            out.road_y[front_index] = front.y;
            out.road_vel_y[front_index] = front.dy;
            out.road_y[rear_index] = rear.y;
            out.road_vel_y[rear_index] = rear.dy;
            out.has_road = true;
        }
        ExcitationKind::HeaveSweep => {
            let wave = chirp(
                elapsed,
                p.sweep_duration,
                p.f_start_hz,
                p.f_end_hz,
                amplitude_m,
            );
            out.road_y = [wave.y; 4];
            out.road_vel_y = [wave.dy; 4];
            out.has_road = true;
        }
        ExcitationKind::RollWarp => {
            let wave = chirp(
                elapsed,
                p.sweep_duration,
                p.f_start_hz,
                p.f_end_hz,
                amplitude_m,
            );
            out.road_y = [wave.y, -wave.y, wave.y, -wave.y];
            out.road_vel_y = [wave.dy, -wave.dy, wave.dy, -wave.dy];
            out.has_road = true;
        }
        _ if category(spec.kind) == ExcitationCategory::Maneuver => {
            let mut controls = Controls {
                speed_hold: p.speed_hold,
                ..Controls::default()
            };
            evaluate_maneuver(
                spec.kind,
                elapsed,
                duration,
                p,
                wheelbase,
                amplitude_m,
                &mut controls,
                &mut out,
            );
            out.controls = Some(controls);
        }
        _ => {}
    }
    out.active = true;
    out.done = false;
    out.progress = scalar::clamp(elapsed / duration, 0.0, 1.0);
    out.elapsed = elapsed;
    out
}

#[allow(clippy::too_many_arguments)] // Keep waveform inputs explicit and allocation-free.
fn evaluate_maneuver(
    kind: ExcitationKind,
    elapsed: Scalar,
    duration: Scalar,
    p: &ExcitationParams,
    wheelbase: Scalar,
    amplitude_m: Scalar,
    controls: &mut Controls,
    out: &mut ExcitationOutput,
) {
    match kind {
        ExcitationKind::Launch => {
            let bite = 0.86 * p.throttle_peak;
            controls.throttle = if elapsed < 0.20 {
                smooth_ramp(elapsed, 0.0, 0.20, 0.0, bite)
            } else if elapsed < duration - 0.22 {
                smooth_ramp(elapsed, 0.20, duration - 0.22, bite, p.throttle_peak)
            } else {
                smooth_ramp(elapsed, duration - 0.22, duration, p.throttle_peak, 0.0)
            };
        }
        ExcitationKind::HeavyBrake => {
            let tail = 0.77 * p.brake_peak;
            controls.brake = if elapsed < 0.10 {
                0.0
            } else if elapsed < 0.32 {
                smooth_ramp(elapsed, 0.10, 0.32, 0.0, p.brake_peak)
            } else if elapsed < 0.65 {
                p.brake_peak
            } else {
                smooth_ramp(
                    elapsed,
                    0.65,
                    scalar::js_max(1.2, duration - 0.9),
                    p.brake_peak,
                    tail,
                )
            };
        }
        ExcitationKind::AeroHeavyBrake => {
            controls.brake = if elapsed < 0.08 {
                0.0
            } else if elapsed < 0.24 {
                smooth_ramp(elapsed, 0.08, 0.24, 0.0, p.brake_peak)
            } else if elapsed < duration - 0.55 {
                p.brake_peak
            } else {
                smooth_ramp(elapsed, duration - 0.55, duration - 0.25, p.brake_peak, 0.0)
            };
        }
        ExcitationKind::AeroHighSpeedKerb => {
            let velocity = scalar::js_max(15.0, p.speed_kph / 3.6);
            let delay = wheelbase / velocity;
            let width = p.pulse_length_m / velocity;
            let front = kerb_pulse(elapsed, 0.20, width, amplitude_m);
            let rear = kerb_pulse(elapsed, 0.20 + delay, width, amplitude_m);
            let (front_index, rear_index) = if p.side == ExcitationSide::Right {
                (1, 3)
            } else {
                (0, 2)
            };
            out.road_y[front_index] = front.y;
            out.road_vel_y[front_index] = front.dy;
            out.road_y[rear_index] = rear.y;
            out.road_vel_y[rear_index] = rear.dy;
            out.has_road = true;
        }
        ExcitationKind::TrailBrake => {
            if elapsed < 0.12 {
            } else if elapsed < 0.22 {
                controls.brake = smooth_ramp(elapsed, 0.12, 0.22, 0.0, p.brake_peak);
            } else if elapsed < 0.72 {
                controls.brake = p.brake_peak;
            } else if elapsed < 1.52 {
                controls.brake = smooth_ramp(elapsed, 0.72, 1.52, p.brake_peak, 0.0);
                controls.steer_deg = smooth_ramp(elapsed, 0.72, 1.52, 0.0, p.steer_deg);
            } else if elapsed < duration - 0.3 {
                controls.steer_deg = p.steer_deg;
            } else {
                controls.steer_deg =
                    smooth_ramp(elapsed, duration - 0.3, duration, p.steer_deg, 0.0);
            }
        }
        ExcitationKind::StepSteer
        | ExcitationKind::AeroSlowSteer
        | ExcitationKind::AeroFastSteer => {
            controls.steer_deg = if elapsed < 0.25 {
                0.0
            } else if elapsed < 0.40 {
                smooth_ramp(elapsed, 0.25, 0.40, 0.0, p.steer_deg)
            } else {
                p.steer_deg
            };
        }
        ExcitationKind::ChicaneFlick => {
            controls.steer_deg = if elapsed < 0.20 {
                0.0
            } else if elapsed < 0.35 {
                smooth_ramp(elapsed, 0.20, 0.35, 0.0, p.steer_deg)
            } else if elapsed < 1.15 {
                p.steer_deg
            } else if elapsed < 1.40 {
                smooth_ramp(elapsed, 1.15, 1.40, p.steer_deg, -p.steer_deg)
            } else if elapsed < 2.45 {
                -p.steer_deg
            } else if elapsed < 2.75 {
                smooth_ramp(elapsed, 2.45, 2.75, -p.steer_deg, 0.0)
            } else {
                0.0
            };
        }
        ExcitationKind::ExitPower => {
            let maintenance = 0.14;
            if elapsed < 0.20 {
                controls.steer_deg = smooth_ramp(elapsed, 0.0, 0.20, 0.0, p.steer_deg);
                controls.throttle = maintenance;
            } else if elapsed < 0.95 {
                controls.steer_deg = p.steer_deg;
                controls.throttle = maintenance;
            } else if elapsed < 1.15 {
                controls.steer_deg =
                    smooth_ramp(elapsed, 0.95, 1.15, p.steer_deg, 0.85 * p.steer_deg);
                controls.throttle = smooth_ramp(elapsed, 0.95, 1.15, maintenance, p.throttle_peak);
            } else if elapsed < duration - 0.3 {
                controls.steer_deg = smooth_ramp(
                    elapsed,
                    1.15,
                    duration - 0.3,
                    0.85 * p.steer_deg,
                    0.30 * p.steer_deg,
                );
                controls.throttle = p.throttle_peak;
            } else {
                controls.steer_deg =
                    smooth_ramp(elapsed, duration - 0.3, duration, 0.30 * p.steer_deg, 0.0);
                controls.throttle =
                    smooth_ramp(elapsed, duration - 0.3, duration, p.throttle_peak, 0.0);
            }
        }
        _ => {}
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ImpulseState {
    pub kind: ImpulseKind,
    pub force_road: [Scalar; 3],
    pub at_cg: bool,
    pub offset: [Scalar; 3],
    pub until: Scalar,
}

impl ImpulseState {
    pub fn new(kind: ImpulseKind, scale: Scalar, time: Scalar, cg_body: [Scalar; 3]) -> Self {
        let factor = scalar::clamp(if scale.is_finite() { scale } else { 1.0 }, 0.2, 2.5);
        let (force, at_cg, offset) = match kind {
            ImpulseKind::Heave => ([0.0, -6800.0, 0.0], true, cg_body),
            ImpulseKind::Roll => ([0.0, -4200.0, 0.0], false, [0.0, 0.0, 0.90]),
            ImpulseKind::Pitch => ([0.0, -6200.0, 0.0], false, [0.95, 0.0, 0.0]),
        };
        Self {
            kind,
            force_road: [force[0] * factor, force[1] * factor, force[2] * factor],
            at_cg,
            offset,
            until: time + SIM_IMPULSE_SECONDS,
        }
    }
    pub fn active(&self, time: Scalar) -> bool {
        time < self.until
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ExcitationRuntime {
    pub spec: ExcitationSpec,
    pub impulse: Option<ImpulseState>,
    pub tail_entered: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum LoopAction {
    Continuous,
    ResetRequired,
}

impl ExcitationRuntime {
    pub fn new(spec: ExcitationSpec, time: Scalar, cg_body: [Scalar; 3]) -> Self {
        let impulse = spec
            .params
            .impulse_kind
            .map(|kind| ImpulseState::new(kind, spec.params.scale, time, cg_body));
        Self {
            spec,
            impulse,
            tail_entered: false,
        }
    }
    pub fn active_excitation(&self, time: Scalar) -> bool {
        active_excitation(Some(&self.spec), time).is_some()
    }
    pub fn active_impulse(&self, time: Scalar) -> Option<&ImpulseState> {
        self.impulse.as_ref().filter(|impulse| impulse.active(time))
    }
    pub fn clear_impulse(&mut self) {
        self.impulse = None;
    }
    pub fn should_stop(&self, time: Scalar) -> bool {
        !self.spec.r#loop && time >= self.spec.start_time + self.spec.duration
    }

    /// Apply the post-step active/tail cleanup without advancing vehicle dynamics.
    pub fn on_time_advanced(&mut self, time: Scalar) {
        if let Some(impulse) = self.impulse {
            if time >= impulse.until {
                self.impulse = None;
            }
        }
        if time >= self.spec.start_time + self.spec.duration && self.spec.r#loop {
            self.tail_entered = true;
        }
    }

    /// Advance a seamless loop, or request the owning simulator to perform a reset loop.
    pub fn advance_loop(&mut self, time: Scalar, cg_body: [Scalar; 3]) -> Option<LoopAction> {
        if !self.spec.r#loop {
            return None;
        }
        let cycle_end = self.spec.start_time + self.spec.duration + tail_duration(self.spec.kind);
        if time + 1e-9 < cycle_end {
            return None;
        }
        let next_cycle = self.spec.cycle_count.max(1).saturating_add(1);
        if self.spec.loop_mode == LoopMode::Reset {
            return Some(LoopAction::ResetRequired);
        }
        self.spec.start_time = time;
        self.spec.cycle_count = next_cycle;
        self.tail_entered = false;
        if let Some(kind) = self.spec.params.impulse_kind {
            self.impulse = Some(ImpulseState::new(
                kind,
                self.spec.params.scale,
                time,
                cg_body,
            ));
        }
        Some(LoopAction::Continuous)
    }
}

fn trunc_toward_zero(value: Scalar) -> Scalar {
    let bits = value.to_bits();
    let exponent = ((bits >> 52) & 0x7ff) as i32 - 1023;
    if exponent < 0 {
        return Scalar::from_bits(bits & (1_u64 << 63));
    }
    if exponent >= 52 {
        return value;
    }
    let mask = (1_u64 << (52 - exponent)) - 1;
    Scalar::from_bits(bits & !mask)
}

/// Planar 20 m tile translation for continuous proving-ground loops.
pub fn continuous_tile_shift(x: Scalar, z: Scalar, proving_ground: bool) -> [Scalar; 2] {
    if !proving_ground || scalar::js_hypot2(x, z) <= 2000.0 {
        return [0.0, 0.0];
    }
    [
        trunc_toward_zero(x / 20.0) * 20.0,
        trunc_toward_zero(z / 20.0) * 20.0,
    ]
}
