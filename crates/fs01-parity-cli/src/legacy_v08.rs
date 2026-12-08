use fs01_math::{scalar, Mat3, Quat, Scalar, Vec3};
use fs01_physics::{
    config::{
        BoundaryConditionV1, MotionClassification, PhysicsInputV1, SetupV1, TireCompound,
        VehicleSpecV1, DEG, DESIGN_RIDE_HEIGHT_F, DESIGN_RIDE_HEIGHT_R, GRAVITY, RAD,
    },
    dynamics::{
        cg_from_body_point, quat_from_euler, ContactState, DriverInput, Evaluation,
        ExternalImpulse, Sim, StepOverride, SIM_DT,
    },
    static_solver::{
        compute_static_with_options, effective_torsion_rate, make_wheels, Dims, Frequencies, Pair,
        SpringDesign, StaticReference, Stiffness, Wheel, ARB_MAX_RATE_FRONT, ARB_MAX_RATE_REAR,
    },
    suspension::{solve_corner, suspension_build, CornerSeed, SuspensionGeometry},
    trim::{compute_trim, TrimInput},
};

pub const SIM_IMPULSE_SECONDS: Scalar = 0.12;

macro_rules! legacy_enum {
    ($name:ident { $($variant:ident => $text:literal),+ $(,)? }) => {
        #[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize, serde::Deserialize)]
        pub enum $name {
            $(#[serde(rename = $text)] $variant),+
        }
        impl $name {
            #[allow(dead_code)]
            pub const fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $text),+ }
            }
            #[allow(clippy::should_implement_trait, dead_code)]
            pub fn from_str(value: &str) -> Option<Self> {
                match value { $($text => Some(Self::$variant),)+ _ => None }
            }
        }
    };
}

legacy_enum!(ChassisPreset { Modern => "modern", Lightweight => "lightweight", Custom => "custom" });
legacy_enum!(Venue { Rig => "rig", ProvingGround => "provingGround" });
legacy_enum!(Regime { Static => "static", Cruise => "cruise", Corner => "corner" });
legacy_enum!(LoadUnit { N => "N", Kg => "kg" });
legacy_enum!(CameraMode { Preset => "preset", FollowOrbit => "followOrbit", Chase => "chase" });
legacy_enum!(ExcitationSide { Left => "left", Right => "right" });
legacy_enum!(LoopMode { Continuous => "continuous", Reset => "reset" });
legacy_enum!(ImpulseKind { Heave => "heave", Roll => "roll", Pitch => "pitch" });
legacy_enum!(ExcitationKind {
    KerbStrike => "kerbStrike", KerbSawtooth => "kerbSawtooth",
    HeaveSweep => "heaveSweep", RollWarp => "rollWarp",
    ImpulseHeave => "impulseHeave", ImpulseRoll => "impulseRoll", ImpulsePitch => "impulsePitch",
    Launch => "launch", HeavyBrake => "heavyBrake", TrailBrake => "trailBrake",
    StepSteer => "stepSteer", ChicaneFlick => "chicaneFlick", ExitPower => "exitPower",
    AeroHeavyBrake => "aeroHeavyBrake", AeroHighSpeedKerb => "aeroHighSpeedKerb",
    AeroSlowSteer => "aeroSlowSteer", AeroFastSteer => "aeroFastSteer"
});

impl ExcitationKind {
    pub const fn impulse_kind(self) -> Option<ImpulseKind> {
        match self {
            Self::ImpulseHeave => Some(ImpulseKind::Heave),
            Self::ImpulseRoll => Some(ImpulseKind::Roll),
            Self::ImpulsePitch => Some(ImpulseKind::Pitch),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum PlaybackRate {
    R005,
    R01,
    R025,
    R05,
    R1,
    R2,
}

impl PlaybackRate {
    pub const ALL: [Self; 6] = [
        Self::R005,
        Self::R01,
        Self::R025,
        Self::R05,
        Self::R1,
        Self::R2,
    ];

    pub const fn value(self) -> Scalar {
        match self {
            Self::R005 => 0.05,
            Self::R01 => 0.1,
            Self::R025 => 0.25,
            Self::R05 => 0.5,
            Self::R1 => 1.0,
            Self::R2 => 2.0,
        }
    }

    pub fn from_exact(value: Scalar) -> Option<Self> {
        if !value.is_finite() {
            return None;
        }
        Self::ALL
            .into_iter()
            .find(|candidate| candidate.value() == value)
    }

    pub fn nearest(value: Scalar) -> Self {
        let mut best = Self::R1;
        let mut best_diff = Scalar::INFINITY;
        for candidate in Self::ALL {
            let diff = (value - candidate.value()).abs();
            if diff < best_diff {
                best_diff = diff;
                best = candidate;
            }
        }
        best
    }
}

impl serde::Serialize for PlaybackRate {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_f64(self.value())
    }
}

impl<'de> serde::Deserialize<'de> for PlaybackRate {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        struct PlaybackRateVisitor;

        impl serde::de::Visitor<'_> for PlaybackRateVisitor {
            type Value = PlaybackRate;

            fn expecting(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
                formatter.write_str("a playback rate number (0.05, 0.1, 0.25, 0.5, 1, or 2)")
            }

            fn visit_f64<E>(self, value: f64) -> Result<Self::Value, E>
            where
                E: serde::de::Error,
            {
                PlaybackRate::from_exact(value)
                    .ok_or_else(|| E::invalid_value(serde::de::Unexpected::Float(value), &self))
            }

            fn visit_u64<E>(self, value: u64) -> Result<Self::Value, E>
            where
                E: serde::de::Error,
            {
                match value {
                    1 => Ok(PlaybackRate::R1),
                    2 => Ok(PlaybackRate::R2),
                    _ => Err(E::invalid_value(
                        serde::de::Unexpected::Unsigned(value),
                        &self,
                    )),
                }
            }

            fn visit_i64<E>(self, value: i64) -> Result<Self::Value, E>
            where
                E: serde::de::Error,
            {
                match value {
                    1 => Ok(PlaybackRate::R1),
                    2 => Ok(PlaybackRate::R2),
                    _ => Err(E::invalid_value(
                        serde::de::Unexpected::Signed(value),
                        &self,
                    )),
                }
            }
        }

        deserializer.deserialize_any(PlaybackRateVisitor)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcitationParams {
    pub amplitude_mm: Scalar,
    pub speed_kph: Scalar,
    pub side: ExcitationSide,
    pub pulse_length_m: Scalar,
    pub freq_hz: Scalar,
    pub cycles: Scalar,
    pub f_start_hz: Scalar,
    pub f_end_hz: Scalar,
    pub sweep_duration: Scalar,
    pub scale: Scalar,
    pub steer_deg: Scalar,
    pub throttle_peak: Scalar,
    pub brake_peak: Scalar,
    pub speed_hold: bool,
    pub impulse_kind: Option<ImpulseKind>,
}

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcitationSpec {
    pub kind: ExcitationKind,
    pub start_time: Scalar,
    pub duration: Scalar,
    pub r#loop: bool,
    pub loop_mode: LoopMode,
    pub cycle_count: u32,
    pub params: ExcitationParams,
}

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlatStateV08 {
    pub chassis_preset: ChassisPreset,
    pub dry_mass: Scalar,
    pub fuel_mass: Scalar,
    pub mass: Scalar,
    pub inertia_scale: Scalar,
    pub max_drive_torque: Scalar,
    pub max_brake_torque: Scalar,
    #[serde(rename = "aeroRefClA")]
    pub aero_ref_cl_a: Scalar,
    #[serde(rename = "aeroRefCdA")]
    pub aero_ref_cd_a: Scalar,
    pub front_weight_pct: Scalar,
    pub cg_height: Scalar,
    pub cg_lateral: Scalar,
    pub wheelbase: Scalar,
    pub track_front: Scalar,
    pub track_rear: Scalar,
    pub wheel_radius: Scalar,
    pub tire_width_f: Scalar,
    pub tire_width_r: Scalar,
    pub wheel_rate_f: Scalar,
    pub wheel_rate_r: Scalar,
    pub damping_f: Scalar,
    pub damping_r: Scalar,
    pub arb_front: Scalar,
    pub arb_rear: Scalar,
    pub ride_height_f: Scalar,
    pub ride_height_r: Scalar,
    pub bump_stop_gap_f: Scalar,
    pub bump_stop_gap_r: Scalar,
    pub tire_compound: TireCompound,
    pub brake_bias: Scalar,
    pub aero_level: Scalar,
    pub aero_balance: Scalar,
    pub venue: Venue,
    pub regime: Regime,
    pub slope: Scalar,
    pub bank: Scalar,
    pub speed_kph: Scalar,
    pub target_lat_g: Scalar,
    pub turn_radius_m: Scalar,
    pub speed_hold: bool,
    pub steer: Scalar,
    pub steer_deg: Scalar,
    pub steer_hold: bool,
    pub throttle: Scalar,
    pub brake: Scalar,
    pub excitation_loop: bool,
    pub friction: Scalar,
    pub surface_grip: Scalar,
    pub show_loads: bool,
    pub show_tire_forces: bool,
    #[serde(rename = "showAeroCoP")]
    pub show_aero_co_p: bool,
    #[serde(rename = "showCG")]
    pub show_cg: bool,
    pub show_labels: bool,
    pub show_parts: bool,
    pub show_tires: bool,
    pub xray: bool,
    pub units: LoadUnit,
    pub camera_mode: CameraMode,
    pub playback_rate: PlaybackRate,
}

impl Default for FlatStateV08 {
    fn default() -> Self {
        Self {
            chassis_preset: ChassisPreset::Modern,
            dry_mass: 798.0,
            fuel_mass: 0.0,
            mass: 798.0,
            inertia_scale: 1.0,
            max_drive_torque: 4200.0,
            max_brake_torque: 14000.0,
            aero_ref_cl_a: 3.60,
            aero_ref_cd_a: 1.10,
            front_weight_pct: 45.5,
            cg_height: 0.30,
            cg_lateral: 0.0,
            wheelbase: 3.40,
            track_front: 1.60,
            track_rear: 1.51,
            wheel_radius: 0.355,
            tire_width_f: 0.280,
            tire_width_r: 0.375,
            wheel_rate_f: 140.0,
            wheel_rate_r: 160.0,
            damping_f: 0.35,
            damping_r: 0.38,
            arb_front: 60.0,
            arb_rear: 60.0,
            ride_height_f: 30.0,
            ride_height_r: 45.0,
            bump_stop_gap_f: 50.0,
            bump_stop_gap_r: 55.0,
            tire_compound: TireCompound::C3,
            brake_bias: 56.0,
            aero_level: 65.0,
            aero_balance: 44.0,
            venue: Venue::Rig,
            regime: Regime::Static,
            slope: 0.0,
            bank: 0.0,
            speed_kph: 0.0,
            target_lat_g: 0.0,
            turn_radius_m: 0.0,
            speed_hold: false,
            steer: 0.0,
            steer_deg: 0.0,
            steer_hold: true,
            throttle: 0.0,
            brake: 0.0,
            excitation_loop: false,
            friction: 1.4,
            surface_grip: 1.4,
            show_loads: true,
            show_tire_forces: true,
            show_aero_co_p: true,
            show_cg: true,
            show_labels: false,
            show_parts: true,
            show_tires: true,
            xray: false,
            units: LoadUnit::N,
            camera_mode: CameraMode::Preset,
            playback_rate: PlaybackRate::R1,
        }
    }
}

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

#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Wave {
    y: Scalar,
    dy: Scalar,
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

fn kerb_pulse(t: Scalar, t0: Scalar, width: Scalar, amplitude_m: Scalar) -> Wave {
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

fn sawtooth_burst(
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

fn chirp(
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

fn smooth_ramp(t: Scalar, t0: Scalar, t1: Scalar, y0: Scalar, y1: Scalar) -> Scalar {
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

pub fn evaluate_excitation(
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

#[allow(clippy::too_many_arguments)]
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

    pub fn active_impulse(&self, time: Scalar) -> Option<&ImpulseState> {
        self.impulse.as_ref().filter(|impulse| impulse.active(time))
    }

    pub fn should_stop(&self, time: Scalar) -> bool {
        !self.spec.r#loop && time >= self.spec.start_time + self.spec.duration
    }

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
}

pub fn step_override_for(
    runtime: Option<&ExcitationRuntime>,
    time: Scalar,
    wheelbase: Scalar,
) -> Option<StepOverride> {
    let runtime = runtime?;
    let active_spec = active_excitation(Some(&runtime.spec), time);
    let exc = evaluate_excitation(active_spec, time, wheelbase);
    let impulse = runtime.active_impulse(time).map(|imp| ExternalImpulse {
        at_cg: imp.at_cg,
        point_body: Vec3::new(imp.offset[0], imp.offset[1], imp.offset[2]),
        force_road: Vec3::new(imp.force_road[0], imp.force_road[1], imp.force_road[2]),
    });
    if !exc.has_road && exc.controls.is_none() && impulse.is_none() {
        return None;
    }
    let mut ov = StepOverride {
        road_y: exc.road_y,
        road_vel_y: exc.road_vel_y,
        impulse,
        ..StepOverride::default()
    };
    if let Some(controls) = exc.controls {
        ov.maneuver_active = true;
        ov.steer_deg = Some(controls.steer_deg);
        ov.throttle = Some(controls.throttle);
        ov.brake = Some(controls.brake);
        ov.speed_hold = Some(controls.speed_hold);
    }
    Some(ov)
}

pub fn sync_step_override(sim: &mut Sim, runtime: Option<&ExcitationRuntime>) {
    let ov = step_override_for(runtime, sim.time, sim.reference.dims.l);
    sim.set_step_override(ov);
}

pub fn advance_legacy_runtime(sim: &mut Sim, runtime: &mut Option<ExcitationRuntime>) {
    if sim.flags.recovered {
        *runtime = None;
        sim.set_step_override(None);
        return;
    }
    if let Some(rt) = runtime {
        rt.on_time_advanced(sim.time);
        if rt.should_stop(sim.time) {
            let ended = rt.spec.kind;
            *runtime = None;
            if category(ended) == ExcitationCategory::Maneuver {
                sim.rack_slope = None;
                sim.calibrate_rack();
            }
        } else if rt.tail_entered
            && category(rt.spec.kind) == ExcitationCategory::Maneuver
            && sim.time >= rt.spec.start_time + rt.spec.duration
        {
            sim.rack_slope = None;
            sim.calibrate_rack();
        }
    }
    sync_step_override(sim, runtime.as_ref());
}

fn js_or(value: Scalar, fallback: Scalar) -> Scalar {
    if value == 0.0 || value.is_nan() {
        fallback
    } else {
        value
    }
}

fn mass_parts(flat: &FlatStateV08) -> (Scalar, Scalar) {
    let dry = js_or(flat.dry_mass, 798.0);
    let fuel = js_or(flat.fuel_mass, 0.0);
    if flat.mass.is_finite() {
        if (dry + fuel).to_bits() == flat.mass.to_bits() {
            (dry, fuel)
        } else {
            (flat.mass, 0.0)
        }
    } else {
        (dry, fuel)
    }
}

pub fn boundary_from_flat(flat: &FlatStateV08) -> BoundaryConditionV1 {
    let surface_grip = if flat.friction.is_finite() {
        flat.friction
    } else if flat.surface_grip.is_finite() {
        flat.surface_grip
    } else {
        1.4
    };
    if flat.regime == Regime::Static {
        return BoundaryConditionV1 {
            speed_kph: 0.0,
            target_lat_g: 0.0,
            slope_deg: flat.slope,
            bank_deg: flat.bank,
            surface_grip,
            speed_hold: false,
        };
    }
    let speed_kph = if flat.speed_kph.is_finite() {
        scalar::clamp(flat.speed_kph, 0.0, 330.0)
    } else {
        0.0
    };
    let v0 = speed_kph / 3.6;
    let target_lat_g = if flat.regime == Regime::Corner {
        if flat.target_lat_g.is_finite() && flat.target_lat_g.abs() > 1e-4 {
            scalar::clamp(flat.target_lat_g, -4.5, 4.5)
        } else if flat.turn_radius_m.is_finite() && flat.turn_radius_m > 1.0 {
            scalar::clamp((v0 * v0) / (flat.turn_radius_m * GRAVITY), -4.5, 4.5)
        } else {
            0.0
        }
    } else {
        0.0
    };
    BoundaryConditionV1 {
        speed_kph,
        target_lat_g,
        slope_deg: flat.slope,
        bank_deg: flat.bank,
        surface_grip,
        speed_hold: flat.speed_hold,
    }
}

fn dims_from_flat(flat: &FlatStateV08) -> Dims {
    let l = flat.wheelbase;
    let tf = flat.track_front;
    let tr = flat.track_rear;
    Dims {
        l,
        tf,
        tr,
        r: flat.wheel_radius,
        w_f: flat.tire_width_f,
        w_r: flat.tire_width_r,
        x_f: l / 2.0,
        x_r: -l / 2.0,
        z_f: tf / 2.0,
        z_r: tr / 2.0,
        x_cg: (flat.front_weight_pct / 100.0 - 0.5) * l,
    }
}

fn best_quotient_for_product(target: Scalar, factor: Scalar) -> Scalar {
    if !target.is_finite() || !factor.is_finite() || factor == 0.0 {
        return 0.0;
    }
    let base = target / factor;
    if !base.is_finite() || base <= 0.0 {
        return base;
    }
    let mut best = base;
    let mut best_err = (base * factor - target).abs();
    let bits = base.to_bits();
    for delta in [-2_i64, -1, 1, 2] {
        if let Some(candidate_bits) = bits.checked_add_signed(delta) {
            let candidate = Scalar::from_bits(candidate_bits);
            if candidate.is_finite() && candidate >= 0.0 {
                let err = (candidate * factor - target).abs();
                if err < best_err {
                    best_err = err;
                    best = candidate;
                }
            }
        }
    }
    best
}

struct LegacyStaticEval {
    raw: [Scalar; 4],
    arb: [Scalar; 4],
    corner_y: [Scalar; 4],
    rocker_angles: [Scalar; 4],
    sum: Scalar,
    mx: Scalar,
    mz: Scalar,
}

#[allow(clippy::too_many_arguments)]
fn evaluate_static_v08(
    h: Scalar,
    p: Scalar,
    r: Scalar,
    wheels: &[Wheel; 4],
    geometry: &SuspensionGeometry,
    design: &[SpringDesign; 4],
    arb_rate: Pair,
    seeds: &mut [Option<CornerSeed>; 4],
) -> LegacyStaticEval {
    let quat = Quat::from_axis_angle(Vec3::new(0.0, 0.0, 1.0), p)
        .multiply(Quat::from_axis_angle(Vec3::new(1.0, 0.0, 0.0), r));
    let body_pos = Vec3::new(0.0, h, 0.0);
    let mut corner_y = [0.0; 4];
    for i in 0..4 {
        corner_y[i] = h + wheels[i].x * p - wheels[i].z * r;
    }
    let mut arb = [0.0; 4];
    for pair in [[0, 1], [2, 3]] {
        let rate = if wheels[pair[0]].front {
            arb_rate.front
        } else {
            arb_rate.rear
        };
        let delta = corner_y[pair[0]] - corner_y[pair[1]];
        arb[pair[0]] = -rate * delta;
        arb[pair[1]] = rate * delta;
    }
    let mut rocker_angles = [0.0; 4];
    let mut raw = [0.0; 4];
    for (i, corner) in geometry.corners.iter().enumerate() {
        let solution = solve_corner(corner, body_pos, quat, 0.0, seeds[i], true, 0.0);
        seeds[i] = Some(solution.seed);
        rocker_angles[i] = solution.rocker_angle;
        let s_th = solution
            .d_theta_dy
            .filter(|value| value.is_finite())
            .unwrap_or(design[i].d_theta_dy);
        let spring = -design[i].torsion_rate * (solution.rocker_angle - design[i].ref_angle) * s_th;
        raw[i] = spring + arb[i];
    }
    let mut sum = 0.0;
    let mut mx = 0.0;
    let mut mz = 0.0;
    for i in 0..4 {
        sum += raw[i];
        mx += raw[i] * wheels[i].x;
        mz += raw[i] * wheels[i].z;
    }
    LegacyStaticEval {
        raw,
        arb,
        corner_y,
        rocker_angles,
        sum,
        mx,
        mz,
    }
}

pub fn compute_static_v08(flat: &FlatStateV08) -> StaticReference {
    let dims = dims_from_flat(flat);
    let wheels = make_wheels(&dims);
    let mut suspension = suspension_build(&dims, &wheels);
    for corner in &mut suspension.corners {
        corner.design.nominal_rocker_gain = if corner.front { 9.7 } else { 9.8 };
    }
    let (dry_mass, fuel_mass) = mass_parts(flat);
    let boundary = boundary_from_flat(flat);
    let ride_height_f = scalar::clamp(
        if flat.ride_height_f.is_finite() {
            flat.ride_height_f
        } else {
            DESIGN_RIDE_HEIGHT_F
        },
        15.0,
        60.0,
    );
    let ride_height_r = scalar::clamp(
        if flat.ride_height_r.is_finite() {
            flat.ride_height_r
        } else {
            DESIGN_RIDE_HEIGHT_R
        },
        20.0,
        80.0,
    );
    let dh_f = (ride_height_f - DESIGN_RIDE_HEIGHT_F) / 1000.0;
    let dh_r = (ride_height_r - DESIGN_RIDE_HEIGHT_R) / 1000.0;
    let design_heave = 0.5 * (dh_f + dh_r);
    let design_pitch = if dh_f == 0.0 && dh_r == 0.0 {
        0.0
    } else {
        scalar::atan2(dh_f - dh_r, dims.l)
    };
    let design_corner_y = [dh_f, dh_f, dh_r, dh_r];
    let bump_stop_gap_f = scalar::clamp(
        if flat.bump_stop_gap_f.is_finite() {
            flat.bump_stop_gap_f
        } else {
            50.0
        },
        15.0,
        55.0,
    );
    let bump_stop_gap_r = scalar::clamp(
        if flat.bump_stop_gap_r.is_finite() {
            flat.bump_stop_gap_r
        } else {
            55.0
        },
        15.0,
        55.0,
    );
    let mass = dry_mass + fuel_mass;
    let total_weight = mass * GRAVITY;
    let front_pct = flat.front_weight_pct / 100.0;
    let front_axle = total_weight * front_pct;
    let rear_axle = total_weight - front_axle;
    let right_share_f = scalar::clamp(0.5 + flat.cg_lateral / dims.tf, 0.02, 0.98);
    let right_share_r = scalar::clamp(0.5 + flat.cg_lateral / dims.tr, 0.02, 0.98);
    let base_loads = [
        front_axle * (1.0 - right_share_f),
        front_axle * right_share_f,
        rear_axle * (1.0 - right_share_r),
        rear_axle * right_share_r,
    ];
    let spring_rates = [
        flat.wheel_rate_f * 1000.0,
        flat.wheel_rate_f * 1000.0,
        flat.wheel_rate_r * 1000.0,
        flat.wheel_rate_r * 1000.0,
    ];
    let arb_rate = Pair {
        front: (flat.arb_front / 100.0) * ARB_MAX_RATE_FRONT,
        rear: (flat.arb_rear / 100.0) * ARB_MAX_RATE_REAR,
    };
    let damping_ratio = Pair {
        front: scalar::clamp(
            if flat.damping_f.is_finite() {
                flat.damping_f
            } else {
                0.35
            },
            0.02,
            1.5,
        ),
        rear: scalar::clamp(
            if flat.damping_r.is_finite() {
                flat.damping_r
            } else {
                0.38
            },
            0.02,
            1.5,
        ),
    };
    let corner_mass = core::array::from_fn(|i| base_loads[i] / GRAVITY);
    let mut critical_damping = [0.0; 4];
    let mut damper_rate_wheel = [0.0; 4];
    for i in 0..4 {
        critical_damping[i] =
            2.0 * scalar::sqrt(spring_rates[i] * scalar::js_max(corner_mass[i], 1e-6));
        damper_rate_wheel[i] = (if wheels[i].front {
            damping_ratio.front
        } else {
            damping_ratio.rear
        }) * critical_damping[i];
    }

    let design_quat = if design_pitch == 0.0 {
        Quat::identity()
    } else {
        Quat::from_axis_angle(Vec3::new(0.0, 0.0, 1.0), design_pitch)
    };
    let design_body_pos = Vec3::new(0.0, design_heave, 0.0);
    let design_level: [_; 4] = core::array::from_fn(|i| {
        solve_corner(
            &suspension.corners[i],
            design_body_pos,
            design_quat,
            0.0,
            None,
            true,
            0.0,
        )
    });
    let mut corner_ratio = [0.0; 4];
    let mut corner_dtheta = [0.0; 4];
    for i in 0..4 {
        let solution = &design_level[i];
        corner_ratio[i] = solution
            .motion_ratio
            .filter(|value| value.is_finite() && value.abs() > 1e-3)
            .unwrap_or(0.5);
        corner_dtheta[i] = solution
            .d_theta_dy
            .filter(|value| value.is_finite() && value.abs() > 1e-3)
            .unwrap_or(if wheels[i].front { 9.7 } else { 9.8 });
    }
    let torsion_ratio = Pair {
        front: (corner_dtheta[0].abs() + corner_dtheta[1].abs()) / 2.0,
        rear: (corner_dtheta[2].abs() + corner_dtheta[3].abs()) / 2.0,
    };
    let eps = 1e-4;
    let mut corner_d2 = [0.0; 4];
    for i in 0..4 {
        let solution = &design_level[i];
        if !solution.ok || !solution.d_theta_dy.is_some_and(|value| value.is_finite()) {
            continue;
        }
        let hi_sol = solve_corner(
            &suspension.corners[i],
            Vec3::new(0.0, design_heave + eps, 0.0),
            design_quat,
            0.0,
            Some(solution.seed),
            true,
            0.0,
        );
        let lo_sol = solve_corner(
            &suspension.corners[i],
            Vec3::new(0.0, design_heave - eps, 0.0),
            design_quat,
            0.0,
            Some(solution.seed),
            true,
            0.0,
        );
        if hi_sol.ok
            && lo_sol.ok
            && hi_sol.d_theta_dy.is_some_and(|value| value.is_finite())
            && lo_sol.d_theta_dy.is_some_and(|value| value.is_finite())
        {
            corner_d2[i] = (hi_sol.d_theta_dy.unwrap() - lo_sol.d_theta_dy.unwrap()) / (2.0 * eps);
        }
    }

    let mut spring_rate_coil = [0.0; 4];
    let mut torsion_bar_rate = [0.0; 4];
    let mut torsion_bar_rate_deg = [0.0; 4];
    let mut damper_rate_shaft = [0.0; 4];
    let mut spring_design = [SpringDesign::default(); 4];
    for i in 0..4 {
        spring_rate_coil[i] = spring_rates[i] / (corner_ratio[i] * corner_ratio[i]);
        torsion_bar_rate[i] = effective_torsion_rate(
            spring_rates[i],
            base_loads[i],
            corner_dtheta[i],
            corner_d2[i],
        );
        torsion_bar_rate_deg[i] = torsion_bar_rate[i] * DEG;
        damper_rate_shaft[i] = damper_rate_wheel[i] / (corner_ratio[i] * corner_ratio[i]);
        let solution = &design_level[i];
        let length0 = solution.coil_length;
        let ratio = if corner_ratio[i].abs() > 1e-3 {
            corner_ratio[i]
        } else {
            0.5
        };
        let ref_length = length0 + base_loads[i] / (spring_rate_coil[i] * ratio);
        let rocker_angle0 = solution.rocker_angle;
        let ref_angle = rocker_angle0 + base_loads[i] / (torsion_bar_rate[i] * corner_dtheta[i]);
        spring_design[i] = SpringDesign {
            length0,
            ref_length,
            motion_ratio: corner_ratio[i],
            d_ld_delta: -corner_ratio[i],
            rocker_angle0,
            d_theta_dy: corner_dtheta[i],
            d2_theta_dy2: corner_d2[i],
            ref_angle,
            torsion_rate: torsion_bar_rate[i],
            torsion_rate_deg: torsion_bar_rate_deg[i],
            coil_rate: spring_rate_coil[i],
            coil_damping: damper_rate_shaft[i],
            design_corner_y: design_corner_y[i],
            bump_stop_gap: (if wheels[i].front {
                bump_stop_gap_f
            } else {
                bump_stop_gap_r
            }) / 1000.0,
        };
    }

    let inertia_scale = scalar::clamp(
        if flat.inertia_scale.is_finite() {
            flat.inertia_scale
        } else {
            1.0
        },
        0.8,
        1.2,
    );
    let aero_ref_cl_a = scalar::clamp(
        if flat.aero_ref_cl_a.is_finite() {
            flat.aero_ref_cl_a
        } else {
            3.60
        },
        1.0,
        6.0,
    );
    let aero_ref_cd_a = scalar::clamp(
        if flat.aero_ref_cd_a.is_finite() {
            flat.aero_ref_cd_a
        } else {
            1.10
        },
        0.4,
        2.0,
    );
    let arb_box_f =
        best_quotient_for_product(arb_rate.front, torsion_ratio.front * torsion_ratio.front);
    let arb_box_r =
        best_quotient_for_product(arb_rate.rear, torsion_ratio.rear * torsion_ratio.rear);

    let input = PhysicsInputV1 {
        vehicle: VehicleSpecV1 {
            dry_mass,
            inertia_scale,
            wheel_radius: flat.wheel_radius,
            tire_width_f: flat.tire_width_f,
            tire_width_r: flat.tire_width_r,
            max_drive_torque: flat.max_drive_torque,
            max_brake_torque: flat.max_brake_torque,
            aero_ref_cl_a,
            aero_ref_cd_a,
            ..VehicleSpecV1::f1_2026_default()
        },
        setup: SetupV1 {
            fuel_mass,
            front_weight_pct: flat.front_weight_pct,
            cg_height: flat.cg_height,
            cg_lateral: flat.cg_lateral,
            torsion_rate_f: 0.5 * (torsion_bar_rate[0] + torsion_bar_rate[1]),
            torsion_rate_r: 0.5 * (torsion_bar_rate[2] + torsion_bar_rate[3]),
            damper_rate_f: 0.5 * (damper_rate_shaft[0] + damper_rate_shaft[1]),
            damper_rate_r: 0.5 * (damper_rate_shaft[2] + damper_rate_shaft[3]),
            arb_rate_f: arb_box_f,
            arb_rate_r: arb_box_r,
            bump_stop_gap_f,
            bump_stop_gap_r,
            rod_length_delta_mm_f: 0.0,
            rod_length_delta_mm_r: 0.0,
            tie_rod_delta_mm_f: 0.0,
            tie_rod_delta_mm_r: 0.0,
            camber_shim_deg_f: 0.0,
            camber_shim_deg_r: 0.0,
            tire_compound: flat.tire_compound,
            brake_bias: flat.brake_bias,
            aero_level: flat.aero_level,
            aero_balance: flat.aero_balance,
        },
        boundary,
        excitation: None,
    };

    let mut reference = compute_static_with_options(&input, Some((suspension, dims)), Some([dh_f, dh_r]));
    reference.aero.x_cop = (reference.aero.front_share - 0.5) * dims.l;
    reference.aero.cop_body.x = reference.aero.x_cop;

    let rates_match = (0..4).all(|i| {
        (reference.spring_rates[i] - spring_rates[i]).abs() <= 1e-13
            && (reference.torsion_bar_rate[i] - torsion_bar_rate[i]).abs() <= 1e-13
            && (reference.damper_rate_wheel[i] - damper_rate_wheel[i]).abs() <= 1e-13
            && (reference.damper_rate_shaft[i] - damper_rate_shaft[i]).abs() <= 1e-13
    }) && (reference.arb_rate.front - arb_rate.front).abs() <= 1e-13
        && (reference.arb_rate.rear - arb_rate.rear).abs() <= 1e-13
        && reference.force_error < 1e-6
        && reference.moment_x_error < 1e-6
        && reference.moment_z_error < 1e-6;

    if rates_match {
        return reference;
    }

    let arb_roll_stiffness = arb_rate.front * dims.tf * dims.tf + arb_rate.rear * dims.tr * dims.tr;
    let (mut sum_k, mut sum_kx, mut sum_kz) = (0.0, 0.0, 0.0);
    let (mut sum_kxx, mut sum_kxz, mut sum_kzz) = (0.0, 0.0, 0.0);
    for (i, wheel) in wheels.iter().enumerate() {
        let ki = spring_rates[i];
        sum_k += ki;
        sum_kx += ki * wheel.x;
        sum_kz += ki * wheel.z;
        sum_kxx += ki * wheel.x * wheel.x;
        sum_kxz += ki * wheel.x * wheel.z;
        sum_kzz += ki * wheel.z * wheel.z;
    }
    let mut sum_base = 0.0;
    let mut base_moment_x = 0.0;
    let mut base_moment_z = 0.0;
    for i in 0..4 {
        sum_base += base_loads[i];
        base_moment_x += base_loads[i] * wheels[i].x;
        base_moment_z += base_loads[i] * wheels[i].z;
    }
    let b = [
        sum_base - reference.total_normal,
        base_moment_x - reference.total_normal * reference.px,
        base_moment_z - reference.total_normal * reference.pz,
    ];
    let a = Mat3::new([
        [sum_k, sum_kx, -sum_kz],
        [sum_kx, sum_kxx, -sum_kxz],
        [sum_kz, sum_kxz, -sum_kzz - arb_roll_stiffness],
    ]);
    let solved = a.solve_gaussian(b).unwrap_or([0.0, 0.0, 0.0]);
    let mut heave = design_heave + solved[0];
    let mut pitch = design_pitch + solved[1];
    let mut roll = solved[2];
    let target = [
        reference.total_normal,
        reference.total_normal * reference.px,
        reference.total_normal * reference.pz,
    ];
    let mut seeds = [None, None, None, None];
    for _ in 0..6 {
        let evaluation = evaluate_static_v08(
            heave,
            pitch,
            roll,
            &wheels,
            &reference.suspension,
            &spring_design,
            arb_rate,
            &mut seeds,
        );
        let residual = [
            evaluation.sum - target[0],
            evaluation.mx - target[1],
            evaluation.mz - target[2],
        ];
        let residual_max = scalar::js_max(
            scalar::js_max(residual[0].abs(), residual[1].abs()),
            residual[2].abs(),
        );
        if residual_max < 1e-7 {
            break;
        }
        let h_step = 1e-4;
        let a_step = 1e-5;
        let mut cols = [[0.0; 3]; 3];
        for (col, slot) in cols.iter_mut().enumerate() {
            let (dh, dp, dr, step) = match col {
                0 => (h_step, 0.0, 0.0, h_step),
                1 => (0.0, a_step, 0.0, a_step),
                _ => (0.0, 0.0, a_step, a_step),
            };
            let ev = evaluate_static_v08(
                heave + dh,
                pitch + dp,
                roll + dr,
                &wheels,
                &reference.suspension,
                &spring_design,
                arb_rate,
                &mut seeds,
            );
            slot[0] = (ev.sum - evaluation.sum) / step;
            slot[1] = (ev.mx - evaluation.mx) / step;
            slot[2] = (ev.mz - evaluation.mz) / step;
        }
        let j = Mat3::new([
            [cols[0][0], cols[1][0], cols[2][0]],
            [cols[0][1], cols[1][1], cols[2][1]],
            [cols[0][2], cols[1][2], cols[2][2]],
        ]);
        let Some(delta) = j.solve_gaussian([-residual[0], -residual[1], -residual[2]]) else {
            break;
        };
        heave += scalar::clamp(delta[0], -0.01, 0.01);
        pitch += scalar::clamp(delta[1], -0.005, 0.005);
        roll += scalar::clamp(delta[2], -0.005, 0.005);
    }
    let static_state = evaluate_static_v08(
        heave,
        pitch,
        roll,
        &wheels,
        &reference.suspension,
        &spring_design,
        arb_rate,
        &mut seeds,
    );
    let corner_y = static_state.corner_y;
    let mut torsion_twist_deg = [0.0; 4];
    for i in 0..4 {
        torsion_twist_deg[i] =
            (static_state.rocker_angles[i] - spring_design[i].rocker_angle0) * RAD;
    }
    let arb_force = static_state.arb;
    let mut arb_moment = 0.0;
    for i in 0..4 {
        arb_moment += arb_force[i] * wheels[i].z;
    }
    let raw_loads = static_state.raw;
    let mut loads = [0.0; 4];
    let mut min_raw_load = raw_loads[0];
    let mut lifted_count = 0;
    for (i, value) in raw_loads.into_iter().enumerate() {
        loads[i] = scalar::js_max(0.0, value);
        min_raw_load = scalar::js_min(min_raw_load, value);
        if value < -1e-6 {
            lifted_count += 1;
        }
    }
    let mut sum_loads = 0.0;
    let mut max_load = loads[0];
    let mut min_load = loads[0];
    let mut normal_moment_x = 0.0;
    let mut normal_moment_z = 0.0;
    let mut raw_sum = 0.0;
    let mut raw_moment_x = 0.0;
    let mut raw_moment_z = 0.0;
    for i in 0..4 {
        sum_loads += loads[i];
        max_load = scalar::js_max(max_load, loads[i]);
        min_load = scalar::js_min(min_load, loads[i]);
        normal_moment_x += loads[i] * wheels[i].x;
        normal_moment_z += loads[i] * wheels[i].z;
        raw_sum += raw_loads[i];
        raw_moment_x += raw_loads[i] * wheels[i].x;
        raw_moment_z += raw_loads[i] * wheels[i].z;
    }
    let front_load = loads[0] + loads[1];
    let rear_load = loads[2] + loads[3];
    let left_load = loads[0] + loads[2];
    let right_load = loads[1] + loads[3];
    let force_error = (raw_sum - reference.total_normal).abs();
    let moment_x_error = (raw_moment_x - reference.total_normal * reference.px).abs();
    let moment_z_error = (raw_moment_z - reference.total_normal * reference.pz).abs();

    let inertia = reference.inertia;
    let heave_stiffness = sum_k;
    let mut roll_stiffness_spring = 0.0;
    let mut pitch_stiffness = 0.0;
    for i in 0..4 {
        let dz = wheels[i].z - reference.z_cg;
        let dx = wheels[i].x - reference.x_cg;
        roll_stiffness_spring += spring_rates[i] * (dz * dz);
        pitch_stiffness += spring_rates[i] * (dx * dx);
    }
    let roll_stiffness = roll_stiffness_spring + arb_roll_stiffness;
    let front_roll_stiffness =
        0.5 * spring_rates[0] * dims.tf * dims.tf + arb_rate.front * dims.tf * dims.tf;
    let rear_roll_stiffness =
        0.5 * spring_rates[2] * dims.tr * dims.tr + arb_rate.rear * dims.tr * dims.tr;
    let front_roll_stiffness_pct = front_roll_stiffness
        / scalar::js_max(front_roll_stiffness + rear_roll_stiffness, 1e-9)
        * 100.0;
    let critical_heave = 2.0 * scalar::sqrt(scalar::js_max(heave_stiffness * mass, 1e-9));
    let frequencies = Frequencies {
        heave: scalar::sqrt(scalar::js_max(heave_stiffness / mass, 0.0)) / (2.0 * scalar::PI),
        roll: scalar::sqrt(scalar::js_max(roll_stiffness / inertia.ixx, 0.0)) / (2.0 * scalar::PI),
        pitch: scalar::sqrt(scalar::js_max(pitch_stiffness / inertia.izz, 0.0))
            / (2.0 * scalar::PI),
    };
    let heave_damping_ratio =
        damper_rate_wheel.iter().fold(0.0, |acc, value| acc + value) / critical_heave;
    let denom = if sum_loads > 1e-9 { sum_loads } else { 1.0 };
    let front_share = front_load / denom;
    let left_share = left_load / denom;

    reference.spring_rates = spring_rates;
    reference.corner_mass = corner_mass;
    reference.damping_ratio = damping_ratio;
    reference.critical_damping = critical_damping;
    reference.damper_rate_wheel = damper_rate_wheel;
    reference.damper_rate_shaft = damper_rate_shaft;
    reference.spring_rate_coil = spring_rate_coil;
    reference.torsion_bar_rate = torsion_bar_rate;
    reference.torsion_bar_rate_deg = torsion_bar_rate_deg;
    reference.torsion_twist_deg = torsion_twist_deg;
    reference.spring_design = spring_design;
    reference.final_seeds = core::array::from_fn(|i| seeds[i].unwrap_or(design_level[i].seed));
    reference.stiffness = Stiffness {
        heave: heave_stiffness,
        roll_spring: roll_stiffness_spring,
        roll: roll_stiffness,
        pitch: pitch_stiffness,
        roll_front: front_roll_stiffness,
        roll_rear: rear_roll_stiffness,
    };
    reference.front_roll_stiffness_pct = front_roll_stiffness_pct;
    reference.frequencies = frequencies;
    reference.heave_damping_ratio = heave_damping_ratio;
    reference.arb_rate = arb_rate;
    reference.arb_roll_stiffness = arb_roll_stiffness;
    reference.arb_moment = arb_moment;
    reference.arb_force = arb_force;
    reference.arb_blade_angle_deg = Pair {
        front: scalar::acos(scalar::sqrt(scalar::clamp(
            arb_rate.front / ARB_MAX_RATE_FRONT,
            0.0,
            1.0,
        ))) * RAD,
        rear: scalar::acos(scalar::sqrt(scalar::clamp(
            arb_rate.rear / ARB_MAX_RATE_REAR,
            0.0,
            1.0,
        ))) * RAD,
    };
    reference.heave = heave;
    reference.pitch = pitch;
    reference.roll = roll;
    reference.reference_point = Vec3::new(0.0, heave, 0.0);
    reference.pose_deg = Pair {
        front: pitch * RAD,
        rear: roll * RAD,
    };
    reference.corner_y = corner_y;
    reference.travel_mm = core::array::from_fn(|i| -corner_y[i] * 1000.0);
    reference.raw_loads = raw_loads;
    reference.loads = loads;
    reference.lifted_count = lifted_count;
    reference.min_raw_load = min_raw_load;
    reference.sum_loads = sum_loads;
    reference.front_load = front_load;
    reference.rear_load = rear_load;
    reference.left_load = left_load;
    reference.right_load = right_load;
    reference.max_load = max_load;
    reference.min_load = min_load;
    reference.front_share = front_share;
    reference.rear_share = 1.0 - front_share;
    reference.left_share = left_share;
    reference.right_share = 1.0 - left_share;
    reference.normal_moment_x = normal_moment_x;
    reference.normal_moment_z = normal_moment_z;
    reference.force_error = force_error;
    reference.moment_x_error = moment_x_error;
    reference.moment_z_error = moment_z_error;
    reference.equilibrium_ok = force_error < 0.05 && moment_x_error < 0.05 && moment_z_error < 0.05;
    reference.contact_ok = lifted_count == 0 && min_load > 0.01;
    reference.static_features.front_roll_stiffness_pct = front_roll_stiffness_pct;
    reference.static_features.frequencies = frequencies;
    reference.static_features.heave_damping_ratio = heave_damping_ratio;
    reference.static_features.damping_ratio = damping_ratio;
    reference.static_features.wheel_rate_n_per_mm = Pair {
        front: 0.5 * (spring_rates[0] + spring_rates[1]) / 1000.0,
        rear: 0.5 * (spring_rates[2] + spring_rates[3]) / 1000.0,
    };
    reference.ride_height_static_mm = Pair {
        front: ride_height_f,
        rear: ride_height_r,
    };
    reference.static_features.ride_height_static_mm = reference.ride_height_static_mm;
    reference
}

fn set_initial_pose_into(
    sim: &mut Sim,
    heave: Scalar,
    pitch: Scalar,
    roll: Scalar,
    out: &mut Evaluation,
) {
    let q = quat_from_euler(0.0, pitch, roll);
    sim.state.position = cg_from_body_point(Vec3::new(0.0, heave, 0.0), q, sim.reference.cg_body);
    sim.state.velocity = Vec3::zero();
    sim.state.quaternion = q;
    sim.state.omega_body = Vec3::zero();
    sim.corner_seed = [None; 4];
    sim.corner_ratio = [None; 4];
    sim.rack_slope = None;
    sim.evaluate_into(SIM_DT, out);
}

fn sync_initial_reference(sim: &mut Sim, evaluation: &Evaluation) {
    let loads = core::array::from_fn(|i| evaluation.corners[i].force);
    let raw = core::array::from_fn(|i| evaluation.corners[i].raw_force);
    let sum = loads.iter().fold(0.0, |sum, value| sum + value);
    let front = loads[0] + loads[1];
    let left = loads[0] + loads[2];
    let denom = if sum > 1e-9 { sum } else { 1.0 };
    sim.reference.heave = evaluation.ref_pos.y;
    sim.reference.pitch = evaluation.euler.y;
    sim.reference.roll = evaluation.euler.z;
    sim.reference.reference_point = evaluation.ref_pos;
    sim.reference.pose_deg.front = sim.reference.pitch * RAD;
    sim.reference.pose_deg.rear = sim.reference.roll * RAD;
    sim.reference.corner_y = core::array::from_fn(|i| evaluation.corners[i].corner_y);
    sim.reference.travel_mm = core::array::from_fn(|i| -sim.reference.corner_y[i] * 1000.0);
    sim.reference.raw_loads = raw;
    sim.reference.loads = loads;
    sim.reference.sum_loads = sum;
    sim.reference.front_load = front;
    sim.reference.rear_load = sum - front;
    sim.reference.left_load = left;
    sim.reference.right_load = sum - left;
    sim.reference.max_load = loads
        .iter()
        .fold(Scalar::NEG_INFINITY, |a, b| scalar::js_max(a, *b));
    sim.reference.min_load = loads
        .iter()
        .fold(Scalar::INFINITY, |a, b| scalar::js_min(a, *b));
    sim.reference.min_raw_load = raw
        .iter()
        .fold(Scalar::INFINITY, |a, b| scalar::js_min(a, *b));
    sim.reference.lifted_count = raw.iter().filter(|value| **value < -1e-6).count();
    sim.reference.front_share = front / denom;
    sim.reference.rear_share = 1.0 - sim.reference.front_share;
    sim.reference.left_share = left / denom;
    sim.reference.right_share = 1.0 - sim.reference.left_share;
    sim.reference.normal_moment_x = evaluation
        .corners
        .iter()
        .fold(0.0, |sum, corner| sum + corner.force * corner.contact.x);
    sim.reference.normal_moment_z = evaluation
        .corners
        .iter()
        .fold(0.0, |sum, corner| sum + corner.force * corner.contact.z);
    sim.reference.force_error = evaluation.force.y.abs();
    sim.reference.moment_x_error = evaluation.moment.x.abs();
    sim.reference.moment_z_error = evaluation.moment.z.abs();
    sim.reference.equilibrium_ok = sim.reference.force_error < 0.05
        && sim.reference.moment_x_error < 0.05
        && sim.reference.moment_z_error < 0.05;
    sim.reference.contact_ok = sim.reference.lifted_count == 0 && sim.reference.min_load > 0.01;
    sim.reference.contact_points = core::array::from_fn(|i| {
        Vec3::new(
            evaluation.corners[i].contact.x,
            0.0,
            evaluation.corners[i].contact.z,
        )
    });
    sim.reference.wheel_centers = core::array::from_fn(|i| evaluation.corners[i].wheel_pos);
    sim.reference.arb_force = core::array::from_fn(|i| evaluation.corners[i].arb_force);
    for (index, corner) in evaluation.corners.iter().enumerate() {
        sim.reference.torsion_twist_deg[index] = corner.solved.map_or(0.0, |solved| {
            if solved.rocker_angle.is_finite() {
                (solved.rocker_angle - sim.reference.spring_design[index].rocker_angle0) * RAD
            } else {
                0.0
            }
        });
    }
    sim.initial_residual = [
        sim.reference.force_error,
        sim.reference.moment_x_error,
        sim.reference.moment_z_error,
        sim.rack_shift,
    ];
}

fn reinitialize_sim_reference(sim: &mut Sim) {
    sim.calibrate_rack();
    let mut evaluation = Evaluation::default();
    let mut probe = Evaluation::default();
    for outer in 0..2 {
        let mut h = sim.reference.heave;
        let mut p = sim.reference.pitch;
        let mut r = sim.reference.roll;
        set_initial_pose_into(sim, h, p, r, &mut evaluation);
        for _iter in 0..10 {
            let residual = [evaluation.force.y, evaluation.moment.x, evaluation.moment.z];
            if residual
                .iter()
                .fold(0.0, |max, value| scalar::js_max(max, value.abs()))
                < 1e-6
            {
                break;
            }
            let dh = 1e-5;
            let da = 1e-6;
            set_initial_pose_into(sim, h + dh, p, r, &mut probe);
            let eh = [probe.force.y, probe.moment.x, probe.moment.z];
            set_initial_pose_into(sim, h, p + da, r, &mut probe);
            let ep = [probe.force.y, probe.moment.x, probe.moment.z];
            set_initial_pose_into(sim, h, p, r + da, &mut probe);
            let er = [probe.force.y, probe.moment.x, probe.moment.z];
            let j = Mat3::new([
                [
                    (eh[0] - residual[0]) / dh,
                    (ep[0] - residual[0]) / da,
                    (er[0] - residual[0]) / da,
                ],
                [
                    (eh[1] - residual[1]) / dh,
                    (ep[1] - residual[1]) / da,
                    (er[1] - residual[1]) / da,
                ],
                [
                    (eh[2] - residual[2]) / dh,
                    (ep[2] - residual[2]) / da,
                    (er[2] - residual[2]) / da,
                ],
            ]);
            let Some(delta) = j.solve_gaussian([-residual[0], -residual[1], -residual[2]]) else {
                break;
            };
            h += scalar::clamp(delta[0], -0.02, 0.02);
            p += scalar::clamp(delta[1], -0.02, 0.02);
            r += scalar::clamp(delta[2], -0.02, 0.02);
            set_initial_pose_into(sim, h, p, r, &mut evaluation);
        }
        sync_initial_reference(sim, &evaluation);
        let previous_rack = sim.rack_shift;
        sim.calibrate_rack();
        if (sim.rack_shift - previous_rack).abs() < 1e-10 && outer == 0 {
            set_initial_pose_into(sim, h, p, r, &mut evaluation);
            sync_initial_reference(sim, &evaluation);
            break;
        }
    }
    sim.evaluate_into(SIM_DT, &mut evaluation);
    sync_initial_reference(sim, &evaluation);
    sim.solver_degraded = evaluation.degraded;
    sim.solver_failed = false;
    sim.solver_failure_steps = 0;
    sim.sync_previous_visual();
}

pub fn sim_from_flat(flat: &FlatStateV08) -> Sim {
    let reference = compute_static_v08(flat);
    let init_heave = reference.heave;
    let init_pitch = reference.pitch;
    let init_roll = reference.roll;
    let mut sim = Sim::new_from_reference(reference);
    let is_proving_ground = flat.venue == Venue::ProvingGround;
    sim.force_tire_branch = is_proving_ground;
    sim.full_speed_rig = is_proving_ground;
    let steer = if flat.steer.is_finite() {
        flat.steer
    } else {
        0.0
    };
    let throttle = scalar::clamp(
        if flat.throttle.is_finite() {
            flat.throttle
        } else {
            0.0
        },
        0.0,
        1.0,
    );
    let brake = scalar::clamp(
        if flat.brake.is_finite() {
            flat.brake
        } else {
            0.0
        },
        0.0,
        1.0,
    );
    let needs_reinit = steer != 0.0
        || throttle != 0.0
        || brake != 0.0
        || (is_proving_ground
            && sim.reference.input.boundary.normalized().classification()
                == MotionClassification::Static);
    if needs_reinit {
        let q0 = quat_from_euler(0.0, init_pitch, init_roll);
        let pos0 = cg_from_body_point(Vec3::new(0.0, init_heave, 0.0), q0, sim.reference.cg_body);
        sim.trim = None;
        sim.trim_result = None;
        sim.contact = ContactState::default();
        sim.flags.holding = true;
        sim.flags.sliding = false;
        sim.state.position = pos0;
        sim.state.quaternion = q0;
        sim.state.velocity = Vec3::zero();
        sim.state.omega_body = Vec3::zero();
        sim.manual_steer_deg = steer;
        sim.steer_applied = steer;
        sim.driver_input = DriverInput { throttle, brake };
        sim.reference.heave = init_heave;
        sim.reference.pitch = init_pitch;
        sim.reference.roll = init_roll;
        sim.reference.reference_point = Vec3::new(0.0, init_heave, 0.0);
        reinitialize_sim_reference(&mut sim);
        if sim.reference.input.boundary.normalized().speed_kph > 0.1 {
            let trim = compute_trim(
                &TrimInput::new(&sim.reference.input).with_reference(&sim.reference),
            );
            sim.apply_trim(&trim);
        }
    }
    sim
}
