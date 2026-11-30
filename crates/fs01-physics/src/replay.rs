//! Complete replay checkpoints, a 100 Hz live ring, and isolated replay scratch.
//!
//! The display frame is deliberately not used as a checkpoint. Every mutable
//! dynamics field is copied, and seeking constructs a fresh Sim from the
//! snapshot's immutable source before restoring that state.

extern crate alloc;

use crate::{
    config::{
        ConditionV3, ExcitationParams, ExcitationSpec, FlatStateV08, InputV3, LoopMode,
        RigConfigV3, SetupV3, SpecV3,
    },
    dynamics::{
        BodyState, ContactState, DriverInput, Evaluation, Flags, PreviousVisual, Scheduler, Sim,
        TireState, TrimRuntime,
    },
    excitation::{ExcitationRuntime, ImpulseState},
    suspension::CornerSeed,
    trim::{TrimResult, TrimState},
};
use alloc::{string::String, vec::Vec};
use fs01_math::{Quat, Scalar, Vec3};
use sha2::{Digest, Sha256};

pub const REPLAY_SAMPLE_HZ: u32 = 100;
pub const REPLAY_CAPACITY: usize = 6000;
pub const MAX_SAFE_SEED: u64 = (1_u64 << 53) - 1;

fn validate_step_hz(step_hz: u32) -> Result<(), ReplayError> {
    if matches!(step_hz, 500 | 1000 | 2000) {
        Ok(())
    } else {
        Err(ReplayError::InvalidStepHz)
    }
}

pub(crate) fn cbor_len(out: &mut Vec<u8>, major: u8, length: usize) {
    let length = length as u64;
    if length <= 23 {
        out.push((major << 5) | length as u8);
    } else if length <= u8::MAX as u64 {
        out.extend_from_slice(&[(major << 5) | 24, length as u8]);
    } else if length <= u16::MAX as u64 {
        out.push((major << 5) | 25);
        out.extend_from_slice(&(length as u16).to_be_bytes());
    } else {
        out.push((major << 5) | 27);
        out.extend_from_slice(&length.to_be_bytes());
    }
}
pub(crate) fn cbor_text(out: &mut Vec<u8>, value: &str) {
    cbor_len(out, 3, value.len());
    out.extend_from_slice(value.as_bytes());
}
pub(crate) fn cbor_number(out: &mut Vec<u8>, value: Scalar) -> Result<(), ReplayError> {
    if !value.is_finite() {
        return Err(ReplayError::InvalidSnapshot);
    }
    out.push(0xfb);
    out.extend_from_slice(&value.to_bits().to_be_bytes());
    Ok(())
}
fn cbor_bool(out: &mut Vec<u8>, value: bool) {
    out.push(if value { 0xf5 } else { 0xf4 });
}

fn encode_spec(out: &mut Vec<u8>, spec: &SpecV3) -> Result<(), ReplayError> {
    cbor_len(out, 5, 13);
    cbor_text(out, "aeroRefCdA");
    cbor_number(out, spec.aero_ref_cd_a)?;
    cbor_text(out, "aeroRefClA");
    cbor_number(out, spec.aero_ref_cl_a)?;
    cbor_text(out, "chassisPreset");
    cbor_text(out, spec.chassis_preset.as_str());
    cbor_text(out, "dryMass");
    cbor_number(out, spec.dry_mass)?;
    cbor_text(out, "inertiaScale");
    cbor_number(out, spec.inertia_scale)?;
    cbor_text(out, "maxBrakeTorque");
    cbor_number(out, spec.max_brake_torque)?;
    cbor_text(out, "maxDriveTorque");
    cbor_number(out, spec.max_drive_torque)?;
    cbor_text(out, "tireWidthF");
    cbor_number(out, spec.tire_width_f)?;
    cbor_text(out, "tireWidthR");
    cbor_number(out, spec.tire_width_r)?;
    cbor_text(out, "trackFront");
    cbor_number(out, spec.track_front)?;
    cbor_text(out, "trackRear");
    cbor_number(out, spec.track_rear)?;
    cbor_text(out, "wheelRadius");
    cbor_number(out, spec.wheel_radius)?;
    cbor_text(out, "wheelbase");
    cbor_number(out, spec.wheelbase)?;
    Ok(())
}
fn encode_setup(out: &mut Vec<u8>, setup: &SetupV3) -> Result<(), ReplayError> {
    cbor_len(out, 5, 18);
    cbor_text(out, "aeroBalance");
    cbor_number(out, setup.aero_balance)?;
    cbor_text(out, "aeroLevel");
    cbor_number(out, setup.aero_level)?;
    cbor_text(out, "arbFront");
    cbor_number(out, setup.arb_front)?;
    cbor_text(out, "arbRear");
    cbor_number(out, setup.arb_rear)?;
    cbor_text(out, "brakeBias");
    cbor_number(out, setup.brake_bias)?;
    cbor_text(out, "bumpStopGapF");
    cbor_number(out, setup.bump_stop_gap_f)?;
    cbor_text(out, "bumpStopGapR");
    cbor_number(out, setup.bump_stop_gap_r)?;
    cbor_text(out, "cgHeight");
    cbor_number(out, setup.cg_height)?;
    cbor_text(out, "cgLateral");
    cbor_number(out, setup.cg_lateral)?;
    cbor_text(out, "dampingF");
    cbor_number(out, setup.damping_f)?;
    cbor_text(out, "dampingR");
    cbor_number(out, setup.damping_r)?;
    cbor_text(out, "frontWeightPct");
    cbor_number(out, setup.front_weight_pct)?;
    cbor_text(out, "fuelMass");
    cbor_number(out, setup.fuel_mass)?;
    cbor_text(out, "rideHeightF");
    cbor_number(out, setup.ride_height_f)?;
    cbor_text(out, "rideHeightR");
    cbor_number(out, setup.ride_height_r)?;
    cbor_text(out, "tireCompound");
    cbor_text(out, setup.tire_compound.as_str());
    cbor_text(out, "wheelRateF");
    cbor_number(out, setup.wheel_rate_f)?;
    cbor_text(out, "wheelRateR");
    cbor_number(out, setup.wheel_rate_r)?;
    Ok(())
}
fn encode_condition(out: &mut Vec<u8>, condition: &ConditionV3) -> Result<(), ReplayError> {
    cbor_len(out, 5, 9);
    cbor_text(out, "bank");
    cbor_number(out, condition.bank)?;
    cbor_text(out, "regime");
    cbor_text(out, condition.regime.as_str());
    cbor_text(out, "slope");
    cbor_number(out, condition.slope)?;
    cbor_text(out, "speedHold");
    cbor_bool(out, condition.speed_hold);
    cbor_text(out, "speedKph");
    cbor_number(out, condition.speed_kph)?;
    cbor_text(out, "surfaceGrip");
    cbor_number(out, condition.surface_grip)?;
    cbor_text(out, "targetLatG");
    cbor_number(out, condition.target_lat_g)?;
    cbor_text(out, "turnRadiusM");
    cbor_number(out, condition.turn_radius_m)?;
    cbor_text(out, "venue");
    cbor_text(out, condition.venue.as_str());
    Ok(())
}
fn encode_params(out: &mut Vec<u8>, params: &ExcitationParams) -> Result<(), ReplayError> {
    cbor_len(out, 5, 15);
    cbor_text(out, "amplitudeMm");
    cbor_number(out, params.amplitude_mm)?;
    cbor_text(out, "brakePeak");
    cbor_number(out, params.brake_peak)?;
    cbor_text(out, "cycles");
    cbor_number(out, params.cycles)?;
    cbor_text(out, "fEndHz");
    cbor_number(out, params.f_end_hz)?;
    cbor_text(out, "fStartHz");
    cbor_number(out, params.f_start_hz)?;
    cbor_text(out, "freqHz");
    cbor_number(out, params.freq_hz)?;
    cbor_text(out, "impulseKind");
    if let Some(kind) = params.impulse_kind {
        cbor_text(out, kind.as_str());
    } else {
        out.push(0xf6);
    }
    cbor_text(out, "pulseLengthM");
    cbor_number(out, params.pulse_length_m)?;
    cbor_text(out, "scale");
    cbor_number(out, params.scale)?;
    cbor_text(out, "side");
    cbor_text(out, params.side.as_str());
    cbor_text(out, "speedHold");
    cbor_bool(out, params.speed_hold);
    cbor_text(out, "speedKph");
    cbor_number(out, params.speed_kph)?;
    cbor_text(out, "steerDeg");
    cbor_number(out, params.steer_deg)?;
    cbor_text(out, "sweepDuration");
    cbor_number(out, params.sweep_duration)?;
    cbor_text(out, "throttlePeak");
    cbor_number(out, params.throttle_peak)?;
    Ok(())
}
fn encode_excitation(out: &mut Vec<u8>, spec: &ExcitationSpec) -> Result<(), ReplayError> {
    cbor_len(out, 5, 7);
    cbor_text(out, "cycleCount");
    cbor_number(out, spec.cycle_count as Scalar)?;
    cbor_text(out, "duration");
    cbor_number(out, spec.duration)?;
    cbor_text(out, "kind");
    cbor_text(out, spec.kind.as_str());
    cbor_text(out, "loop");
    cbor_bool(out, spec.r#loop);
    cbor_text(out, "loopMode");
    cbor_text(out, spec.loop_mode.as_str());
    cbor_text(out, "params");
    encode_params(out, &spec.params)?;
    cbor_text(out, "startTime");
    cbor_number(out, spec.start_time)?;
    Ok(())
}
pub(crate) fn encode_input(out: &mut Vec<u8>, input: &InputV3) -> Result<(), ReplayError> {
    if !input_is_valid(input) {
        return Err(ReplayError::InvalidSnapshot);
    }
    cbor_len(out, 5, 6);
    cbor_text(out, "brake");
    cbor_number(out, input.brake)?;
    cbor_text(out, "excitation");
    if let Some(spec) = input.excitation {
        encode_excitation(out, &spec)?;
    } else {
        out.push(0xf6);
    }
    cbor_text(out, "excitationLoop");
    cbor_bool(out, input.excitation_loop);
    cbor_text(out, "steerDeg");
    cbor_number(out, input.steer_deg)?;
    cbor_text(out, "steerHold");
    cbor_bool(out, input.steer_hold);
    cbor_text(out, "throttle");
    cbor_number(out, input.throttle)?;
    Ok(())
}
pub(crate) fn hash_hex(hash: [u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for byte in hash {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 15) as usize] as char);
    }
    out
}
pub(crate) fn domain_hash(domain: &[u8], encoded: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(domain);
    hasher.update([0]);
    hasher.update(encoded);
    let digest = hasher.finalize();
    let mut out = [0; 32];
    out.copy_from_slice(&digest);
    out
}

pub fn physics_config_hash(source: &FlatStateV08, step_hz: u32) -> Result<[u8; 32], ReplayError> {
    validate_step_hz(step_hz)?;
    let mut config = RigConfigV3::from_flat_v08(*source);
    // FlatStateV08's effective overrides take precedence in static/dynamics.
    // Collapse a valid mass override into the frozen dryMass/fuelMass schema;
    // this changes only the identity input, never the live source.
    if source.mass.is_finite() {
        config.spec.dry_mass = source.mass;
        config.setup.fuel_mass = 0.0;
    }
    if source.friction.is_finite() {
        config.condition.surface_grip = source.friction;
    }
    let mut encoded = Vec::new();
    cbor_len(&mut encoded, 5, 4);
    cbor_text(&mut encoded, "condition");
    encode_condition(&mut encoded, &config.condition)?;
    cbor_text(&mut encoded, "setup");
    encode_setup(&mut encoded, &config.setup)?;
    cbor_text(&mut encoded, "spec");
    encode_spec(&mut encoded, &config.spec)?;
    cbor_text(&mut encoded, "stepHz");
    cbor_number(&mut encoded, step_hz as Scalar)?;
    Ok(domain_hash(b"FS01-PHYSICS-CONFIG-V1", &encoded))
}
pub fn experiment_config_hash(
    physics_hash: [u8; 32],
    initial_input: &InputV3,
    seed: u64,
) -> Result<[u8; 32], ReplayError> {
    if seed > MAX_SAFE_SEED {
        return Err(ReplayError::InvalidSeed);
    }
    let mut encoded = Vec::new();
    cbor_len(&mut encoded, 5, 4);
    cbor_text(&mut encoded, "initialInput");
    encode_input(&mut encoded, initial_input)?;
    cbor_text(&mut encoded, "physicsConfigHash");
    cbor_text(&mut encoded, &hash_hex(physics_hash));
    cbor_text(&mut encoded, "seed");
    cbor_number(&mut encoded, seed as Scalar)?;
    cbor_text(&mut encoded, "thermalModel");
    cbor_text(&mut encoded, "brake-disc-v1");
    Ok(domain_hash(b"FS01-EXPERIMENT-CONFIG-V1", &encoded))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ExperimentIdentity {
    pub physics_config_hash: [u8; 32],
    pub experiment_config_hash: [u8; 32],
    pub step_hz: u32,
    pub seed: u64,
}

impl ExperimentIdentity {
    pub fn new(
        source: &FlatStateV08,
        initial_input: &InputV3,
        step_hz: u32,
    ) -> Result<Self, ReplayError> {
        Self::new_with_seed(source, initial_input, step_hz, 0)
    }
    pub fn new_with_seed(
        source: &FlatStateV08,
        initial_input: &InputV3,
        step_hz: u32,
        seed: u64,
    ) -> Result<Self, ReplayError> {
        if seed > MAX_SAFE_SEED {
            return Err(ReplayError::InvalidSeed);
        }
        let physics_config_hash = physics_config_hash(source, step_hz)?;
        let experiment_config_hash =
            experiment_config_hash(physics_config_hash, initial_input, seed)?;
        Ok(Self {
            physics_config_hash,
            experiment_config_hash,
            step_hz,
            seed,
        })
    }
    pub fn validate(
        &self,
        source: &FlatStateV08,
        initial_input: &InputV3,
    ) -> Result<(), ReplayError> {
        let expected = Self::new_with_seed(source, initial_input, self.step_hz, self.seed)?;
        if *self == expected {
            Ok(())
        } else {
            Err(ReplayError::Incompatible)
        }
    }
    pub const fn sample_stride(self) -> usize {
        (self.step_hz / REPLAY_SAMPLE_HZ) as usize
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct RevisionToken {
    pub geometry_revision: u64,
    pub setup_revision: u64,
}

#[derive(Clone, Copy, Debug)]
pub struct ReplaySnapshot {
    pub source: FlatStateV08,
    pub identity: ExperimentIdentity,
    pub revisions: RevisionToken,
    pub t: Scalar,
    pub step_count: usize,
    pub current_input: InputV3,
    pub input_event_seq: u64,
    pub state: BodyState,
    pub tire_state: TireState,
    pub driver_input: DriverInput,
    pub rack_shift: Scalar,
    pub steer_applied: Scalar,
    pub rack_slope: Option<Scalar>,
    pub contact: ContactState,
    pub maneuver_altered_speed: bool,
    pub trim: Option<TrimResult>,
    pub trim_runtime: Option<TrimRuntime>,
    pub excitation: Option<ExcitationRuntime>,
    pub impulse: Option<ImpulseState>,
    pub road_height: [Scalar; 4],
    pub road_vel: [Scalar; 4],
    pub flags: Flags,
    pub solver_degraded: bool,
    pub solver_failed: bool,
    pub solver_failure_steps: usize,
    pub corner_seed: [Option<CornerSeed>; 4],
    pub corner_ratio: [Option<Scalar>; 4],
    pub previous_visual: PreviousVisual,
    pub scheduler: Scheduler,
    pub brake_disc_temp_c: [Scalar; 4],
    pub initial_residual: [Scalar; 4],
}

impl ReplaySnapshot {
    pub fn capture(
        sim: &mut Sim,
        current_input: InputV3,
        input_event_seq: u64,
        identity: ExperimentIdentity,
        revisions: RevisionToken,
    ) -> Result<Self, ReplayError> {
        let evaluation = sim.capture_committed();
        let snapshot = Self {
            source: sim.reference.source,
            identity,
            revisions,
            t: sim.time,
            step_count: sim.step_count,
            current_input,
            input_event_seq,
            state: sim.state,
            tire_state: sim.tire_state,
            driver_input: sim.driver_input,
            rack_shift: sim.rack_shift,
            steer_applied: sim.steer_applied,
            rack_slope: sim.rack_slope,
            contact: sim.contact,
            maneuver_altered_speed: sim.maneuver_altered_speed,
            trim: sim.trim_result,
            trim_runtime: sim.trim,
            excitation: sim.excitation,
            impulse: sim.excitation.and_then(|runtime| runtime.impulse),
            road_height: evaluation.corners.map(|corner| corner.road_y),
            road_vel: evaluation.corners.map(|corner| corner.road_vel_y),
            flags: sim.flags,
            solver_degraded: sim.solver_degraded,
            solver_failed: sim.solver_failed,
            solver_failure_steps: sim.solver_failure_steps,
            corner_seed: sim.corner_seed,
            corner_ratio: sim.corner_ratio,
            previous_visual: sim.previous_visual,
            scheduler: sim.scheduler,
            brake_disc_temp_c: sim.thermal.temperature_c,
            initial_residual: sim.initial_residual,
        };
        snapshot.validate()?;
        Ok(snapshot)
    }

    pub fn validate(&self) -> Result<(), ReplayError> {
        validate_step_hz(self.identity.step_hz)?;
        if physics_config_hash(&self.source, self.identity.step_hz)?
            != self.identity.physics_config_hash
        {
            return Err(ReplayError::Incompatible);
        }
        let state = self.state;
        let finite = [
            self.t,
            state.position.x,
            state.position.y,
            state.position.z,
            state.velocity.x,
            state.velocity.y,
            state.velocity.z,
            state.quaternion.w,
            state.quaternion.x,
            state.quaternion.y,
            state.quaternion.z,
            state.omega_body.x,
            state.omega_body.y,
            state.omega_body.z,
            self.rack_shift,
            self.steer_applied,
            self.contact.since,
            self.contact.slip_speed,
            self.contact.usage,
            self.previous_visual.time,
            self.scheduler.accumulator,
            self.scheduler.dropped_time,
            self.scheduler.last_frame_dt,
            self.scheduler.last_advance,
            self.scheduler.time_scale,
            self.scheduler.advance_carry,
        ]
        .into_iter()
        .all(Scalar::is_finite);
        let arrays_finite = [
            state.wheel_omega,
            state.wheel_angle,
            self.tire_state.kappa,
            self.tire_state.sigma_y,
            self.road_height,
            self.road_vel,
            self.previous_visual.wheel_angle,
            self.brake_disc_temp_c,
            self.initial_residual,
        ]
        .into_iter()
        .flatten()
        .all(Scalar::is_finite);
        let optional_finite = self.rack_slope.map_or(true, Scalar::is_finite)
            && self
                .corner_ratio
                .into_iter()
                .flatten()
                .all(Scalar::is_finite)
            && self.corner_seed.into_iter().flatten().all(|seed| {
                [seed.th_l, seed.th_u, seed.spin, seed.rocker_angle]
                    .into_iter()
                    .all(Scalar::is_finite)
            });
        if !(finite && arrays_finite && optional_finite)
            || self.scheduler.accumulator < 0.0
            || self.scheduler.dropped_time < 0.0
            || self.scheduler.last_frame_dt < 0.0
        {
            return Err(ReplayError::InvalidSnapshot);
        }
        let expected_time = self.step_count as Scalar / self.identity.step_hz as Scalar;
        if (self.t - expected_time).abs() > 1e-9 {
            return Err(ReplayError::InvalidSnapshot);
        }
        if !input_is_valid(&self.current_input)
            || !self.excitation.map_or(true, |runtime| {
                spec_is_valid(&runtime.spec) && option_impulse_eq(runtime.impulse, self.impulse)
            })
            || !option_impulse_valid(self.impulse)
            || (self.impulse.is_some() && self.excitation.is_none())
        {
            return Err(ReplayError::InvalidSnapshot);
        }
        Ok(())
    }

    pub fn ensure_compatible(&self, other: &Self) -> Result<(), ReplayError> {
        if self.identity == other.identity {
            Ok(())
        } else {
            Err(ReplayError::Incompatible)
        }
    }

    /// Build an independent continuation. No field of the live Sim is borrowed.
    pub fn restore_scratch(&self) -> Result<Sim, ReplayError> {
        self.validate()?;
        let mut sim = Sim::new(self.source);
        sim.state = self.state;
        sim.tire_state = self.tire_state;
        sim.driver_input = self.driver_input;
        sim.time = self.t;
        sim.step_count = self.step_count;
        sim.excitation = self.excitation;
        sim.maneuver_altered_speed = self.maneuver_altered_speed;
        sim.contact = self.contact;
        sim.corner_seed = self.corner_seed;
        sim.corner_ratio = self.corner_ratio;
        sim.solver_degraded = self.solver_degraded;
        sim.solver_failed = self.solver_failed;
        sim.solver_failure_steps = self.solver_failure_steps;
        sim.rack_shift = self.rack_shift;
        sim.rack_slope = self.rack_slope;
        sim.steer_applied = self.steer_applied;
        sim.flags = self.flags;
        sim.scheduler = self.scheduler;
        sim.previous_visual = self.previous_visual;
        sim.thermal.temperature_c = self.brake_disc_temp_c;
        sim.trim = self.trim_runtime;
        sim.trim_result = self.trim;
        sim.initial_residual = self.initial_residual;
        Ok(sim)
    }

    /// Bit-sensitive comparison, including signed zero and every mutable field.
    pub fn bitwise_eq(&self, other: &Self) -> bool {
        source_bits_eq(&self.source, &other.source)
            && self.identity == other.identity
            && self.revisions == other.revisions
            && bits(self.t, other.t)
            && self.step_count == other.step_count
            && input_bits_eq(&self.current_input, &other.current_input)
            && self.input_event_seq == other.input_event_seq
            && body_bits_eq(&self.state, &other.state)
            && array_bits(&self.tire_state.kappa, &other.tire_state.kappa)
            && array_bits(&self.tire_state.sigma_y, &other.tire_state.sigma_y)
            && bits(self.driver_input.throttle, other.driver_input.throttle)
            && bits(self.driver_input.brake, other.driver_input.brake)
            && bits(self.rack_shift, other.rack_shift)
            && bits(self.steer_applied, other.steer_applied)
            && option_bits(self.rack_slope, other.rack_slope)
            && contact_bits_eq(&self.contact, &other.contact)
            && self.maneuver_altered_speed == other.maneuver_altered_speed
            && option_trim_eq(self.trim, other.trim)
            && option_trim_runtime_eq(self.trim_runtime, other.trim_runtime)
            && option_excitation_eq(self.excitation, other.excitation)
            && option_impulse_eq(self.impulse, other.impulse)
            && array_bits(&self.road_height, &other.road_height)
            && array_bits(&self.road_vel, &other.road_vel)
            && self.flags == other.flags
            && self.solver_degraded == other.solver_degraded
            && self.solver_failed == other.solver_failed
            && self.solver_failure_steps == other.solver_failure_steps
            && self
                .corner_seed
                .iter()
                .zip(other.corner_seed.iter())
                .all(|(a, b)| match (a, b) {
                    (None, None) => true,
                    (Some(a), Some(b)) => {
                        bits(a.th_l, b.th_l)
                            && bits(a.th_u, b.th_u)
                            && bits(a.spin, b.spin)
                            && bits(a.rocker_angle, b.rocker_angle)
                    }
                    _ => false,
                })
            && self
                .corner_ratio
                .iter()
                .zip(other.corner_ratio.iter())
                .all(|(a, b)| option_bits(*a, *b))
            && previous_bits_eq(&self.previous_visual, &other.previous_visual)
            && scheduler_bits_eq(&self.scheduler, &other.scheduler)
            && array_bits(&self.brake_disc_temp_c, &other.brake_disc_temp_c)
            && array_bits(&self.initial_residual, &other.initial_residual)
    }
}

fn spec_is_valid(spec: &ExcitationSpec) -> bool {
    let p = spec.params;
    spec.start_time.is_finite()
        && spec.duration.is_finite()
        && spec.duration > 0.0
        && spec.cycle_count >= 1
        && p.impulse_kind == spec.kind.impulse_kind()
        && [
            p.amplitude_mm,
            p.speed_kph,
            p.pulse_length_m,
            p.freq_hz,
            p.cycles,
            p.f_start_hz,
            p.f_end_hz,
            p.sweep_duration,
            p.scale,
            p.steer_deg,
            p.throttle_peak,
            p.brake_peak,
        ]
        .into_iter()
        .all(Scalar::is_finite)
}
fn input_is_valid(input: &InputV3) -> bool {
    input.steer_deg.is_finite()
        && input.steer_deg.abs() <= 18.0
        && input.throttle.is_finite()
        && (0.0..=1.0).contains(&input.throttle)
        && input.brake.is_finite()
        && (0.0..=1.0).contains(&input.brake)
        && input.excitation.map_or(true, |spec| spec_is_valid(&spec))
}
fn option_impulse_valid(impulse: Option<ImpulseState>) -> bool {
    impulse.map_or(true, |impulse| {
        impulse.until.is_finite()
            && impulse
                .force_road
                .into_iter()
                .chain(impulse.offset)
                .all(Scalar::is_finite)
    })
}

fn source_bits_eq(a: &FlatStateV08, b: &FlatStateV08) -> bool {
    let av = [
        a.dry_mass,
        a.fuel_mass,
        a.mass,
        a.inertia_scale,
        a.max_drive_torque,
        a.max_brake_torque,
        a.aero_ref_cl_a,
        a.aero_ref_cd_a,
        a.front_weight_pct,
        a.cg_height,
        a.cg_lateral,
        a.wheelbase,
        a.track_front,
        a.track_rear,
        a.wheel_radius,
        a.tire_width_f,
        a.tire_width_r,
        a.wheel_rate_f,
        a.wheel_rate_r,
        a.damping_f,
        a.damping_r,
        a.arb_front,
        a.arb_rear,
        a.ride_height_f,
        a.ride_height_r,
        a.bump_stop_gap_f,
        a.bump_stop_gap_r,
        a.brake_bias,
        a.aero_level,
        a.aero_balance,
        a.slope,
        a.bank,
        a.speed_kph,
        a.target_lat_g,
        a.turn_radius_m,
        a.steer,
        a.steer_deg,
        a.throttle,
        a.brake,
        a.friction,
        a.surface_grip,
    ];
    let bv = [
        b.dry_mass,
        b.fuel_mass,
        b.mass,
        b.inertia_scale,
        b.max_drive_torque,
        b.max_brake_torque,
        b.aero_ref_cl_a,
        b.aero_ref_cd_a,
        b.front_weight_pct,
        b.cg_height,
        b.cg_lateral,
        b.wheelbase,
        b.track_front,
        b.track_rear,
        b.wheel_radius,
        b.tire_width_f,
        b.tire_width_r,
        b.wheel_rate_f,
        b.wheel_rate_r,
        b.damping_f,
        b.damping_r,
        b.arb_front,
        b.arb_rear,
        b.ride_height_f,
        b.ride_height_r,
        b.bump_stop_gap_f,
        b.bump_stop_gap_r,
        b.brake_bias,
        b.aero_level,
        b.aero_balance,
        b.slope,
        b.bank,
        b.speed_kph,
        b.target_lat_g,
        b.turn_radius_m,
        b.steer,
        b.steer_deg,
        b.throttle,
        b.brake,
        b.friction,
        b.surface_grip,
    ];
    array_bits(&av, &bv)
        && a.chassis_preset == b.chassis_preset
        && a.tire_compound == b.tire_compound
        && a.venue == b.venue
        && a.regime == b.regime
        && a.units == b.units
        && a.camera_mode == b.camera_mode
        && a.playback_rate == b.playback_rate
        && a.speed_hold == b.speed_hold
        && a.steer_hold == b.steer_hold
        && a.excitation_loop == b.excitation_loop
        && a.show_loads == b.show_loads
        && a.show_tire_forces == b.show_tire_forces
        && a.show_aero_co_p == b.show_aero_co_p
        && a.show_cg == b.show_cg
        && a.show_labels == b.show_labels
        && a.show_parts == b.show_parts
        && a.show_tires == b.show_tires
        && a.xray == b.xray
}

fn bits(a: Scalar, b: Scalar) -> bool {
    a.to_bits() == b.to_bits()
}
fn array_bits<const N: usize>(a: &[Scalar; N], b: &[Scalar; N]) -> bool {
    a.iter().zip(b.iter()).all(|(a, b)| bits(*a, *b))
}
fn option_bits(a: Option<Scalar>, b: Option<Scalar>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => bits(a, b),
        _ => false,
    }
}
fn vec_bits(a: Vec3, b: Vec3) -> bool {
    bits(a.x, b.x) && bits(a.y, b.y) && bits(a.z, b.z)
}
fn quat_bits(a: Quat, b: Quat) -> bool {
    bits(a.w, b.w) && bits(a.x, b.x) && bits(a.y, b.y) && bits(a.z, b.z)
}
fn body_bits_eq(a: &BodyState, b: &BodyState) -> bool {
    vec_bits(a.position, b.position)
        && vec_bits(a.velocity, b.velocity)
        && quat_bits(a.quaternion, b.quaternion)
        && vec_bits(a.omega_body, b.omega_body)
        && array_bits(&a.wheel_omega, &b.wheel_omega)
        && array_bits(&a.wheel_angle, &b.wheel_angle)
}
fn contact_bits_eq(a: &ContactState, b: &ContactState) -> bool {
    a.mode == b.mode
        && a.branch == b.branch
        && a.dwell == b.dwell
        && bits(a.since, b.since)
        && a.changes == b.changes
        && a.last_change_step == b.last_change_step
        && a.reason == b.reason
        && bits(a.slip_speed, b.slip_speed)
        && bits(a.usage, b.usage)
}
fn previous_bits_eq(a: &PreviousVisual, b: &PreviousVisual) -> bool {
    vec_bits(a.position, b.position)
        && quat_bits(a.quaternion, b.quaternion)
        && array_bits(&a.wheel_angle, &b.wheel_angle)
        && bits(a.time, b.time)
}
fn scheduler_bits_eq(a: &Scheduler, b: &Scheduler) -> bool {
    a.running == b.running
        && bits(a.accumulator, b.accumulator)
        && a.last_substeps == b.last_substeps
        && bits(a.dropped_time, b.dropped_time)
        && bits(a.last_frame_dt, b.last_frame_dt)
        && bits(a.last_advance, b.last_advance)
        && bits(a.time_scale, b.time_scale)
        && a.reset_count == b.reset_count
        && bits(a.advance_carry, b.advance_carry)
}
fn params_bits_eq(a: &ExcitationParams, b: &ExcitationParams) -> bool {
    a.side == b.side
        && a.speed_hold == b.speed_hold
        && a.impulse_kind == b.impulse_kind
        && bits(a.amplitude_mm, b.amplitude_mm)
        && bits(a.speed_kph, b.speed_kph)
        && bits(a.pulse_length_m, b.pulse_length_m)
        && bits(a.freq_hz, b.freq_hz)
        && bits(a.cycles, b.cycles)
        && bits(a.f_start_hz, b.f_start_hz)
        && bits(a.f_end_hz, b.f_end_hz)
        && bits(a.sweep_duration, b.sweep_duration)
        && bits(a.scale, b.scale)
        && bits(a.steer_deg, b.steer_deg)
        && bits(a.throttle_peak, b.throttle_peak)
        && bits(a.brake_peak, b.brake_peak)
}
fn spec_bits_eq(a: &ExcitationSpec, b: &ExcitationSpec) -> bool {
    a.kind == b.kind
        && bits(a.start_time, b.start_time)
        && bits(a.duration, b.duration)
        && a.r#loop == b.r#loop
        && a.loop_mode == b.loop_mode
        && a.cycle_count == b.cycle_count
        && params_bits_eq(&a.params, &b.params)
}
fn input_bits_eq(a: &InputV3, b: &InputV3) -> bool {
    bits(a.steer_deg, b.steer_deg)
        && a.steer_hold == b.steer_hold
        && bits(a.throttle, b.throttle)
        && bits(a.brake, b.brake)
        && a.excitation_loop == b.excitation_loop
        && match (&a.excitation, &b.excitation) {
            (None, None) => true,
            (Some(a), Some(b)) => spec_bits_eq(a, b),
            _ => false,
        }
}
fn option_impulse_eq(a: Option<ImpulseState>, b: Option<ImpulseState>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => {
            a.kind == b.kind
                && a.at_cg == b.at_cg
                && array_bits(&a.force_road, &b.force_road)
                && array_bits(&a.offset, &b.offset)
                && bits(a.until, b.until)
        }
        _ => false,
    }
}
fn option_excitation_eq(a: Option<ExcitationRuntime>, b: Option<ExcitationRuntime>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => {
            spec_bits_eq(&a.spec, &b.spec)
                && option_impulse_eq(a.impulse, b.impulse)
                && a.tail_entered == b.tail_entered
        }
        _ => false,
    }
}
fn option_trim_runtime_eq(a: Option<TrimRuntime>, b: Option<TrimRuntime>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => {
            bits(a.base_steer_deg, b.base_steer_deg)
                && bits(a.throttle, b.throttle)
                && bits(a.target_speed_ms, b.target_speed_ms)
                && a.active == b.active
        }
        _ => false,
    }
}
fn trim_state_bits_eq(a: &TrimState, b: &TrimState) -> bool {
    bits(a.heave, b.heave)
        && bits(a.pitch, b.pitch)
        && bits(a.roll, b.roll)
        && bits(a.beta_rad, b.beta_rad)
        && bits(a.beta_deg, b.beta_deg)
        && bits(a.yaw_rate, b.yaw_rate)
        && array_bits(&a.wheel_omega, &b.wheel_omega)
        && array_bits(&a.kappa, &b.kappa)
        && array_bits(&a.sigma_y, &b.sigma_y)
}
fn option_trim_eq(a: Option<TrimResult>, b: Option<TrimResult>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => {
            a.regime == b.regime
                && a.feasible == b.feasible
                && a.reason == b.reason
                && a.limit_axle == b.limit_axle
                && a.limit_label == b.limit_label
                && bits(a.speed_kph, b.speed_kph)
                && bits(a.target_lat_g, b.target_lat_g)
                && bits(a.achieved_lat_g, b.achieved_lat_g)
                && bits(a.max_lat_g, b.max_lat_g)
                && bits(a.turn_radius_m, b.turn_radius_m)
                && bits(a.u0.steer_deg, b.u0.steer_deg)
                && bits(a.u0.throttle, b.u0.throttle)
                && bits(a.u0.brake, b.u0.brake)
                && bits(a.u0.rack_shift, b.u0.rack_shift)
                && trim_state_bits_eq(&a.x0, &b.x0)
                && bits(a.aero.downforce_n, b.aero.downforce_n)
                && bits(a.aero.drag_n, b.aero.drag_n)
                && bits(a.aero.downforce_front_eq_n, b.aero.downforce_front_eq_n)
                && bits(a.aero.downforce_rear_eq_n, b.aero.downforce_rear_eq_n)
                && bits(a.aero.x_co_p, b.aero.x_co_p)
                && bits(a.ride_height_mm.front, b.ride_height_mm.front)
                && bits(a.ride_height_mm.rear, b.ride_height_mm.rear)
                && a.bottomed == b.bottomed
                && bits(a.residual, b.residual)
                && a.iterations == b.iterations
        }
        _ => false,
    }
}

#[derive(Clone, Copy, Debug)]
pub struct ReplaySample {
    pub ordinal: u64,
    pub segment: u32,
    pub frame_seq: u64,
    pub snapshot: ReplaySnapshot,
}

#[derive(Clone, Debug)]
pub struct ReplayRing {
    identity: ExperimentIdentity,
    stride: usize,
    samples: Vec<ReplaySample>,
    next: usize,
    next_ordinal: u64,
    next_frame_seq: u64,
}

impl ReplayRing {
    pub fn new(identity: ExperimentIdentity) -> Result<Self, ReplayError> {
        validate_step_hz(identity.step_hz)?;
        Ok(Self {
            identity,
            stride: identity.sample_stride(),
            samples: Vec::with_capacity(REPLAY_CAPACITY),
            next: 0,
            next_ordinal: 0,
            next_frame_seq: 1,
        })
    }
    pub const fn capacity(&self) -> usize {
        REPLAY_CAPACITY
    }
    pub const fn stride(&self) -> usize {
        self.stride
    }
    pub fn len(&self) -> usize {
        self.samples.len()
    }
    pub fn is_empty(&self) -> bool {
        self.samples.is_empty()
    }
    pub fn clear(&mut self) {
        self.samples.clear();
        self.next = 0;
    }
    pub fn latest(&self) -> Option<&ReplaySample> {
        if self.samples.is_empty() {
            None
        } else {
            Some(&self.samples[(self.next + self.samples.len() - 1) % self.samples.len()])
        }
    }
    pub fn get(&self, index: usize) -> Option<&ReplaySample> {
        if index >= self.samples.len() {
            return None;
        }
        let first = if self.samples.len() < REPLAY_CAPACITY {
            0
        } else {
            self.next
        };
        self.samples.get((first + index) % self.samples.len())
    }
    pub fn iter(&self) -> impl Iterator<Item = &ReplaySample> {
        (0..self.len()).filter_map(|index| self.get(index))
    }
    pub fn capture(&mut self, snapshot: ReplaySnapshot, segment: u32) -> Result<bool, ReplayError> {
        if snapshot.identity != self.identity {
            return Err(ReplayError::Incompatible);
        }
        if snapshot.step_count % self.stride != 0 {
            return Ok(false);
        }
        snapshot.validate()?;
        if let Some(previous) = self.latest() {
            if segment < previous.segment
                || segment > previous.segment + 1
                || (segment == previous.segment
                    && snapshot.step_count <= previous.snapshot.step_count)
            {
                return Err(ReplayError::Sequence);
            }
        }
        let sample = ReplaySample {
            ordinal: self.next_ordinal,
            segment,
            frame_seq: self.next_frame_seq,
            snapshot,
        };
        self.next_ordinal = self
            .next_ordinal
            .checked_add(1)
            .ok_or(ReplayError::Sequence)?;
        self.next_frame_seq = self
            .next_frame_seq
            .checked_add(1)
            .ok_or(ReplayError::Sequence)?;
        if self.samples.len() < REPLAY_CAPACITY {
            self.samples.push(sample);
            self.next = self.samples.len() % REPLAY_CAPACITY;
        } else {
            self.samples[self.next] = sample;
            self.next = (self.next + 1) % REPLAY_CAPACITY;
        }
        Ok(true)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum InputEventKind {
    Input,
    StopExcitation,
    Reset,
    ResetLoop,
    TrimApply,
}

#[derive(Clone, Copy, Debug)]
pub struct InputTimelineEvent {
    pub segment: u32,
    pub effective_step: usize,
    pub event_seq: u64,
    pub kind: InputEventKind,
    pub resulting_input: InputV3,
    pub trim: Option<TrimResult>,
}

#[derive(Clone, Debug)]
pub struct ReplayRecorder {
    pub identity: ExperimentIdentity,
    pub revisions: RevisionToken,
    pub initial_input: InputV3,
    pub current_input: InputV3,
    pub input_events: Vec<InputTimelineEvent>,
    pub ring: ReplayRing,
    pub segment: u32,
    active_snapshot: Option<ReplaySnapshot>,
}

impl ReplayRecorder {
    pub fn new(
        initial_input: InputV3,
        identity: ExperimentIdentity,
        revisions: RevisionToken,
    ) -> Result<Self, ReplayError> {
        if !input_is_valid(&initial_input) {
            return Err(ReplayError::InvalidSnapshot);
        }
        if experiment_config_hash(identity.physics_config_hash, &initial_input, identity.seed)?
            != identity.experiment_config_hash
        {
            return Err(ReplayError::Incompatible);
        }
        Ok(Self {
            identity,
            revisions,
            initial_input,
            current_input: initial_input,
            input_events: Vec::new(),
            ring: ReplayRing::new(identity)?,
            segment: 0,
            active_snapshot: None,
        })
    }
    pub fn for_source(
        source: &FlatStateV08,
        initial_input: InputV3,
        step_hz: u32,
    ) -> Result<Self, ReplayError> {
        let identity = ExperimentIdentity::new(source, &initial_input, step_hz)?;
        Self::new(initial_input, identity, RevisionToken::default())
    }
    pub fn for_source_with_seed(
        source: &FlatStateV08,
        initial_input: InputV3,
        step_hz: u32,
        seed: u64,
    ) -> Result<Self, ReplayError> {
        let identity = ExperimentIdentity::new_with_seed(source, &initial_input, step_hz, seed)?;
        Self::new(initial_input, identity, RevisionToken::default())
    }

    /// Validate the retained timeline and every retained sample against it.
    pub fn validate(&self) -> Result<(), ReplayError> {
        let mut segment = 0;
        let mut step = 0;
        for (index, event) in self.input_events.iter().enumerate() {
            if event.event_seq != index as u64 + 1 {
                return Err(ReplayError::Sequence);
            }
            if event.segment == segment {
                if event.effective_step < step {
                    return Err(ReplayError::Sequence);
                }
            } else if event.segment == segment + 1
                && event.effective_step == 0
                && matches!(
                    event.kind,
                    InputEventKind::Reset | InputEventKind::ResetLoop
                )
            {
                segment = event.segment;
            } else {
                return Err(ReplayError::Sequence);
            }
            let needs_trim = matches!(
                event.kind,
                InputEventKind::Reset | InputEventKind::ResetLoop | InputEventKind::TrimApply
            );
            if needs_trim != event.trim.is_some() {
                return Err(ReplayError::InvalidSnapshot);
            }
            step = event.effective_step;
        }
        for sample in self.ring.iter() {
            let snapshot = &sample.snapshot;
            snapshot.validate()?;
            let baseline_seq = if sample.segment == 0 {
                0
            } else {
                self.input_events
                    .iter()
                    .find(|event| {
                        event.segment == sample.segment
                            && event.effective_step == 0
                            && matches!(
                                event.kind,
                                InputEventKind::Reset | InputEventKind::ResetLoop
                            )
                    })
                    .map_or(Err(ReplayError::InvalidSnapshot), |event| {
                        Ok(event.event_seq)
                    })?
            };
            let mut input = if sample.segment == 0 {
                self.initial_input
            } else {
                self.input_events
                    .iter()
                    .find(|event| event.event_seq == baseline_seq)
                    .expect("checked baseline")
                    .resulting_input
            };
            let mut last_seq = baseline_seq;
            for event in self.input_events.iter().filter(|event| {
                event.segment == sample.segment
                    && event.effective_step <= snapshot.step_count
                    && event.event_seq >= baseline_seq
                    && event.event_seq <= snapshot.input_event_seq
            }) {
                input = event.resulting_input;
                last_seq = event.event_seq;
            }
            if last_seq != snapshot.input_event_seq
                || !input_bits_eq(&input, &snapshot.current_input)
            {
                return Err(ReplayError::InvalidSnapshot);
            }
            let reset_mode = snapshot
                .excitation
                .map(|runtime| runtime.spec)
                .or(snapshot.current_input.excitation)
                .is_some_and(|spec| spec.loop_mode == LoopMode::Reset);
            if reset_mode {
                let specs_match = match (
                    snapshot.excitation.map(|runtime| runtime.spec),
                    snapshot.current_input.excitation,
                ) {
                    // The explicit spec loop and the global preference are independent.
                    (Some(runtime), Some(input)) => spec_bits_eq(&runtime, &input),
                    (None, None) => true,
                    _ => false,
                };
                if !specs_match {
                    return Err(ReplayError::InvalidSnapshot);
                }
            }
        }
        Ok(())
    }

    pub fn snapshot(&self, sim: &mut Sim) -> Result<ReplaySnapshot, ReplayError> {
        ReplaySnapshot::capture(
            sim,
            self.current_input,
            self.input_events.last().map_or(0, |event| event.event_seq),
            self.identity,
            self.revisions,
        )
    }
    pub fn capture(&mut self, sim: &mut Sim) -> Result<bool, ReplayError> {
        let snapshot = self.snapshot(sim)?;
        self.ring.capture(snapshot, self.segment)
    }

    /// Record every live substep so an automatic reset-loop cannot fall between samples.
    pub fn step(&mut self, sim: &mut Sim, dt: Scalar) -> Result<Evaluation, ReplayError> {
        let reset_count = sim.scheduler.reset_count;
        let evaluation = sim.step(dt);
        if sim.scheduler.reset_count > reset_count {
            self.segment = self.segment.checked_add(1).ok_or(ReplayError::Sequence)?;
            let runtime = sim.excitation.ok_or(ReplayError::InvalidSnapshot)?;
            let source = sim.reference.source;
            let input = InputV3 {
                steer_deg: sim.steer_applied,
                steer_hold: source.steer_hold,
                throttle: sim.driver_input.throttle,
                brake: sim.driver_input.brake,
                excitation_loop: source.excitation_loop,
                excitation: Some(runtime.spec),
            };
            let trim = sim.trim_result.or_else(|| {
                Some(crate::trim::compute_trim(
                    &crate::trim::TrimInput::new(&source).with_reference(&sim.reference),
                ))
            });
            self.append(sim, InputEventKind::ResetLoop, input, trim)?;
        }
        self.capture(sim)?;
        Ok(evaluation)
    }

    fn append(
        &mut self,
        sim: &Sim,
        kind: InputEventKind,
        resulting_input: InputV3,
        trim: Option<TrimResult>,
    ) -> Result<u64, ReplayError> {
        let event_seq = self
            .input_events
            .last()
            .map_or(0, |event| event.event_seq)
            .checked_add(1)
            .ok_or(ReplayError::Sequence)?;
        if self
            .input_events
            .last()
            .is_some_and(|event| event.event_seq >= event_seq)
        {
            return Err(ReplayError::Sequence);
        }
        self.current_input = resulting_input;
        self.input_events.push(InputTimelineEvent {
            segment: self.segment,
            effective_step: sim.step_count,
            event_seq,
            kind,
            resulting_input,
            trim,
        });
        Ok(event_seq)
    }
    pub fn input(&mut self, sim: &mut Sim, input: InputV3) -> Result<u64, ReplayError> {
        sim.apply_input(input);
        self.append(sim, InputEventKind::Input, input, None)
    }
    pub fn stop_excitation(&mut self, sim: &mut Sim) -> Result<u64, ReplayError> {
        sim.stop_excitation();
        let mut input = self.current_input;
        input.excitation = None;
        self.append(sim, InputEventKind::StopExcitation, input, None)
    }
    pub fn reset(
        &mut self,
        sim: &mut Sim,
        source: FlatStateV08,
        input: InputV3,
        automatic_loop: bool,
    ) -> Result<u64, ReplayError> {
        sim.reset(source);
        sim.apply_input(input);
        self.segment = self.segment.checked_add(1).ok_or(ReplayError::Sequence)?;
        let trim = sim.trim_result.or_else(|| {
            Some(crate::trim::compute_trim(
                &crate::trim::TrimInput::new(&source).with_reference(&sim.reference),
            ))
        });
        self.append(
            sim,
            if automatic_loop {
                InputEventKind::ResetLoop
            } else {
                InputEventKind::Reset
            },
            input,
            trim,
        )
    }
    pub fn apply_trim(&mut self, sim: &mut Sim, trim: &TrimResult) -> Result<u64, ReplayError> {
        sim.apply_trim(trim);
        let input = self.current_input;
        self.append(sim, InputEventKind::TrimApply, input, Some(*trim))
    }
}

#[derive(Clone, Debug)]
pub struct ReplayScratch {
    pub snapshot: ReplaySnapshot,
    pub sim: Sim,
    pub evaluation: Evaluation,
    pub replay: bool,
}

#[derive(Clone, Debug)]
pub struct ReplaySession {
    before: ReplaySnapshot,
    pub live_time: Scalar,
    cursor: Option<usize>,
    closed: Option<ReplayIsolationReport>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ReplayIsolationReport {
    pub bitwise_identical: bool,
}

impl ReplaySession {
    pub fn open(recorder: &mut ReplayRecorder, live: &mut Sim) -> Result<Self, ReplayError> {
        let current = recorder.snapshot(live)?;
        let before = recorder.active_snapshot.unwrap_or(current);
        if before.identity != current.identity {
            return Err(ReplayError::Incompatible);
        }
        if recorder.active_snapshot.is_none() {
            recorder.active_snapshot = Some(before);
            live.scheduler.running = false;
        }
        Ok(Self {
            before,
            live_time: before.t,
            cursor: recorder.ring.len().checked_sub(1),
            closed: None,
        })
    }
    pub fn seek(
        &mut self,
        recorder: &ReplayRecorder,
        index: usize,
    ) -> Result<ReplayScratch, ReplayError> {
        if self.closed.is_some() {
            return Err(ReplayError::NotOpen);
        }
        let sample = *recorder.ring.get(index).ok_or(ReplayError::OutOfRange)?;
        if sample.snapshot.identity != self.before.identity {
            return Err(ReplayError::Incompatible);
        }
        let mut sim = sample.snapshot.restore_scratch()?;
        sim.scheduler.running = false;
        let evaluation = sim.capture_committed();
        self.cursor = Some(index);
        Ok(ReplayScratch {
            snapshot: sample.snapshot,
            sim,
            evaluation,
            replay: true,
        })
    }
    fn step_to(
        &mut self,
        recorder: &ReplayRecorder,
        next: usize,
        direction: Scalar,
    ) -> Result<ReplayScratch, ReplayError> {
        let current = self.cursor.ok_or(ReplayError::OutOfRange)?;
        let from = recorder.ring.get(current).ok_or(ReplayError::OutOfRange)?;
        let to = recorder.ring.get(next).ok_or(ReplayError::OutOfRange)?;
        let expected_steps = recorder.ring.stride;
        let step_delta = to.snapshot.step_count as i64 - from.snapshot.step_count as i64;
        let expected_dt = direction / REPLAY_SAMPLE_HZ as Scalar;
        if from.segment != to.segment
            || step_delta != direction as i64 * expected_steps as i64
            || ((to.snapshot.t - from.snapshot.t) - expected_dt).abs() > 1e-9
        {
            return Err(ReplayError::OutOfRange);
        }
        self.seek(recorder, next)
    }
    pub fn step_forward(
        &mut self,
        recorder: &ReplayRecorder,
    ) -> Result<ReplayScratch, ReplayError> {
        let next = self
            .cursor
            .and_then(|index| index.checked_add(1))
            .ok_or(ReplayError::OutOfRange)?;
        self.step_to(recorder, next, 1.0)
    }
    pub fn step_backward(
        &mut self,
        recorder: &ReplayRecorder,
    ) -> Result<ReplayScratch, ReplayError> {
        let previous = self
            .cursor
            .and_then(|index| index.checked_sub(1))
            .ok_or(ReplayError::OutOfRange)?;
        self.step_to(recorder, previous, -1.0)
    }
    pub fn close(
        &mut self,
        recorder: &mut ReplayRecorder,
        live: &mut Sim,
    ) -> Result<ReplayIsolationReport, ReplayError> {
        if let Some(report) = self.closed {
            return Ok(report);
        }
        live.scheduler.running = self.before.scheduler.running;
        let after = recorder.snapshot(live)?;
        recorder.active_snapshot = None;
        let report = ReplayIsolationReport {
            bitwise_identical: self.before.bitwise_eq(&after),
        };
        self.closed = Some(report);
        Ok(report)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ReplayError {
    AlreadyOpen,
    NotOpen,
    InvalidStepHz,
    InvalidSeed,
    InvalidSnapshot,
    Incompatible,
    OutOfRange,
    Sequence,
}

impl ReplayError {
    pub const fn code(self) -> &'static str {
        match self {
            Self::InvalidStepHz | Self::InvalidSnapshot => "E_SNAPSHOT_INVALID",
            Self::InvalidSeed => "E_BAD_CONFIG",
            Self::Incompatible => "E_REPLAY_INCOMPATIBLE",
            Self::OutOfRange | Self::Sequence => "E_BAD_SEQUENCE",
            Self::AlreadyOpen => "E_BUSY",
            Self::NotOpen => "E_NOT_READY",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{config::ExcitationKind, dynamics::SIM_DT};

    fn input_for(sim: &Sim) -> InputV3 {
        InputV3 {
            steer_deg: sim.reference.source.steer,
            steer_hold: sim.reference.source.steer_hold,
            throttle: sim.driver_input.throttle,
            brake: sim.driver_input.brake,
            excitation_loop: sim.reference.source.excitation_loop,
            excitation: sim.excitation.map(|runtime| runtime.spec),
        }
    }

    #[test]
    fn ring_is_fixed_100_hz_and_overwrites_without_shifting() {
        let mut sim = Sim::new(FlatStateV08::default());
        let input = input_for(&sim);
        let mut recorder = ReplayRecorder::new(
            input,
            ExperimentIdentity::new(&sim.reference.source, &input, 500).expect("frequency"),
            RevisionToken::default(),
        )
        .expect("recorder");
        for _ in 0..30_050 {
            sim.step(SIM_DT);
            recorder.capture(&mut sim).expect("capture");
        }
        assert_eq!(recorder.ring.len(), 6000);
        assert_eq!(recorder.ring.samples.capacity(), 6000);
        assert_eq!(recorder.ring.get(0).expect("first").snapshot.step_count, 55);
        assert_eq!(
            recorder.ring.latest().expect("last").snapshot.step_count,
            30050
        );
        for frequency in [1000, 2000] {
            assert_eq!(
                ReplayRing::new(
                    ExperimentIdentity::new(
                        &FlatStateV08::default(),
                        &InputV3::default(),
                        frequency
                    )
                    .expect("identity"),
                )
                .expect("frequency")
                .stride(),
                frequency as usize / 100
            );
        }
    }

    #[test]
    fn snapshot_continuation_is_bitwise_and_seek_never_touches_live() {
        let source = FlatStateV08 {
            venue: crate::config::Venue::ProvingGround,
            regime: crate::config::Regime::Cruise,
            speed_kph: 200.0,
            speed_hold: true,
            ..FlatStateV08::default()
        };
        let mut live = Sim::new(source);
        let mut initial = input_for(&live);
        initial.excitation = Some(crate::excitation::preset(ExcitationKind::HeavyBrake, 0.0));
        let mut recorder = ReplayRecorder::new(
            initial,
            ExperimentIdentity::new(&live.reference.source, &initial, 500).expect("frequency"),
            RevisionToken::default(),
        )
        .expect("recorder");
        live.apply_input(initial);
        for _ in 0..240 {
            live.step(SIM_DT);
            recorder.capture(&mut live).expect("capture");
        }
        let mut session = ReplaySession::open(&mut recorder, &mut live).expect("open");
        let expected_advance = live.advance(0.1);
        assert_eq!(expected_advance, 0);
        for index in [0, 47, 3, 47, 0] {
            let scratch = session.seek(&recorder, index).expect("seek");
            assert!(scratch.replay);
            assert!(!scratch.sim.scheduler.running);
            assert_eq!(
                scratch.snapshot.road_height,
                scratch.evaluation.corners.map(|c| c.road_y)
            );
        }
        let isolation = session.close(&mut recorder, &mut live).expect("close");
        assert!(isolation.bitwise_identical);

        let checkpoint = recorder.snapshot(&mut live).expect("checkpoint");
        let mut reference = live.clone();
        let mut continued = checkpoint.restore_scratch().expect("restore");
        for _ in 0..25 {
            continued.step(SIM_DT);
            reference.step(SIM_DT);
        }
        let a = recorder
            .snapshot(&mut continued)
            .expect("continued snapshot");
        let b = recorder
            .snapshot(&mut reference)
            .expect("reference snapshot");
        assert!(a.bitwise_eq(&b));
    }

    #[test]
    fn input_reset_and_trim_events_keep_global_order_and_new_segment_baseline() {
        let mut sim = Sim::new(FlatStateV08::default());
        let initial = input_for(&sim);
        let mut recorder = ReplayRecorder::new(
            initial,
            ExperimentIdentity::new(&sim.reference.source, &initial, 500).expect("frequency"),
            RevisionToken::default(),
        )
        .expect("recorder");
        recorder.capture(&mut sim).expect("segment zero baseline");
        let mut changed = initial;
        changed.throttle = 0.25;
        assert_eq!(recorder.input(&mut sim, changed).expect("input"), 1);
        for _ in 0..7 {
            sim.step(SIM_DT);
        }
        recorder.stop_excitation(&mut sim).expect("stop");
        recorder
            .reset(&mut sim, FlatStateV08::default(), changed, false)
            .expect("reset");
        let reset = recorder.input_events.last().expect("reset event");
        assert_eq!(reset.event_seq, 3);
        assert_eq!(reset.segment, 1);
        assert_eq!(reset.effective_step, 0);
        assert!(reset.trim.is_some());
        assert_eq!(recorder.current_input, changed);
        recorder.capture(&mut sim).expect("segment one baseline");
        let snapshot = recorder.snapshot(&mut sim).expect("snapshot");
        assert_eq!(snapshot.input_event_seq, 3);
        assert_eq!(snapshot.current_input, changed);
        assert!(recorder
            .snapshot(&mut sim)
            .expect("snapshot")
            .bitwise_eq(&snapshot));
        recorder.validate().expect("timeline and samples");
    }

    #[test]
    fn automatic_reset_loop_is_an_event_and_a_new_sample_segment() {
        let mut sim = Sim::new(FlatStateV08::default());
        let initial = input_for(&sim);
        let mut recorder = ReplayRecorder::new(
            initial,
            ExperimentIdentity::new(&sim.reference.source, &initial, 500).expect("frequency"),
            RevisionToken::default(),
        )
        .expect("recorder");
        recorder.capture(&mut sim).expect("initial sample");
        let mut spec = crate::excitation::preset(ExcitationKind::KerbStrike, 0.0);
        spec.r#loop = true;
        spec.loop_mode = LoopMode::Reset;
        let input = InputV3 {
            excitation_loop: true,
            excitation: Some(spec),
            ..initial
        };
        recorder.input(&mut sim, input).expect("start input");
        for _ in 0..1210 {
            recorder.step(&mut sim, SIM_DT).expect("recorded step");
        }
        let event = recorder
            .input_events
            .iter()
            .find(|event| event.kind == InputEventKind::ResetLoop)
            .expect("reset-loop event");
        assert_eq!(event.event_seq, 2);
        assert_eq!(event.segment, 1);
        assert_eq!(event.effective_step, 0);
        assert!(event.resulting_input.excitation_loop);
        let spec = event.resulting_input.excitation.expect("new runtime spec");
        assert!(spec.r#loop);
        assert_eq!(spec.cycle_count, 2);
        assert_eq!(spec.start_time, 0.0);
        assert!(event.trim.is_some());
        assert_eq!(recorder.segment, 1);
        assert_eq!(sim.step_count, 10);
        let events = recorder.input_events.len();
        recorder.step(&mut sim, SIM_DT).expect("next segment step");
        assert_eq!(recorder.input_events.len(), events);
        assert_eq!(sim.excitation.expect("runtime").spec.cycle_count, 2);
        recorder.validate().expect("automatic reset timeline");
    }

    #[test]
    fn invalid_frequency_duplicate_step_and_changed_timeline_are_rejected() {
        assert_eq!(
            ReplayRing::new({
                let mut identity =
                    ExperimentIdentity::new(&FlatStateV08::default(), &InputV3::default(), 500)
                        .expect("identity");
                identity.step_hz = 250;
                identity
            })
            .expect_err("bad frequency")
            .code(),
            "E_SNAPSHOT_INVALID"
        );
        let mut sim = Sim::new(FlatStateV08::default());
        let input = input_for(&sim);
        let mut recorder = ReplayRecorder::new(
            input,
            ExperimentIdentity::new(&sim.reference.source, &input, 500).expect("frequency"),
            RevisionToken::default(),
        )
        .expect("recorder");
        recorder.capture(&mut sim).expect("initial sample");
        assert_eq!(recorder.capture(&mut sim), Err(ReplayError::Sequence));
        let mut invalid = recorder.snapshot(&mut sim).expect("valid baseline");
        invalid.current_input.throttle = Scalar::NAN;
        assert_eq!(invalid.validate(), Err(ReplayError::InvalidSnapshot));
        recorder.input_events.push(InputTimelineEvent {
            segment: 0,
            effective_step: 0,
            event_seq: 2,
            kind: InputEventKind::Input,
            resulting_input: input,
            trim: None,
        });
        assert_eq!(recorder.validate(), Err(ReplayError::Sequence));
    }
}
