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
    curve::{program_bits_eq, ExcitationProgramV1, PiecewiseCurveV1},
    dynamics::{
        BodyState, ContactState, DriverInput, Evaluation, Flags, PreviousVisual, ProgramRuntime,
        Scheduler, Sim, TireState, TrimRuntime,
    },
    excitation::{ExcitationRuntime, ImpulseState},
    suspension::CornerSeed,
    trim::{TrimResult, TrimState},
};
use alloc::{boxed::Box, string::String, vec::Vec};
use fs01_math::{Quat, Scalar, Vec3};

pub const REPLAY_SAMPLE_HZ: u32 = 100;
pub const REPLAY_CAPACITY: usize = 6000;
/// Full-episode archive replay capacity inclusive of both endpoints (`t = 0.00 s .. 60.00 s`).
pub const EPISODE_REPLAY_MAX_SAMPLES: usize = 6001;
pub const MAX_SAFE_SEED: u64 = (1_u64 << 53) - 1;

fn validate_step_hz(step_hz: u32) -> Result<(), ReplayError> {
    if matches!(step_hz, 500 | 1000 | 2000) {
        Ok(())
    } else {
        Err(ReplayError::InvalidStepHz)
    }
}

pub fn cbor_len(out: &mut Vec<u8>, major: u8, length: usize) {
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
pub fn cbor_text(out: &mut Vec<u8>, value: &str) {
    cbor_len(out, 3, value.len());
    out.extend_from_slice(value.as_bytes());
}
pub fn cbor_number(out: &mut Vec<u8>, value: Scalar) -> Result<(), ReplayError> {
    if !value.is_finite() {
        return Err(ReplayError::InvalidSnapshot);
    }
    out.push(0xfb);
    out.extend_from_slice(&value.to_bits().to_be_bytes());
    Ok(())
}
pub fn cbor_bool(out: &mut Vec<u8>, value: bool) {
    out.push(if value { 0xf5 } else { 0xf4 });
}

#[inline(never)]
pub fn cbor_kv_num(out: &mut Vec<u8>, key: &str, value: Scalar) -> Result<(), ReplayError> {
    cbor_text(out, key);
    cbor_number(out, value)
}

#[inline(never)]
pub fn cbor_kv_text(out: &mut Vec<u8>, key: &str, value: &str) {
    cbor_text(out, key);
    cbor_text(out, value);
}

#[inline(never)]
pub fn cbor_kv_nums(out: &mut Vec<u8>, keys_csv: &str, vals: &[Scalar]) -> Result<(), ReplayError> {
    for (idx, k) in keys_csv.as_bytes().split(|&b| b == b',').enumerate() {
        cbor_len(out, 3, k.len());
        out.extend_from_slice(k);
        cbor_number(out, vals[idx])?;
    }
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn encode_spec(out: &mut Vec<u8>, spec: &SpecV3) -> Result<(), ReplayError> {
    cbor_len(out, 5, 13);
    cbor_kv_nums(out, "aeroRefCdA,aeroRefClA", &[spec.aero_ref_cd_a, spec.aero_ref_cl_a])?;
    cbor_kv_text(out, "chassisPreset", spec.chassis_preset.as_str());
    cbor_kv_nums(
        out,
        "dryMass,inertiaScale,maxBrakeTorque,maxDriveTorque,tireWidthF,tireWidthR,trackFront,trackRear,wheelRadius,wheelbase",
        &[
            spec.dry_mass,
            spec.inertia_scale,
            spec.max_brake_torque,
            spec.max_drive_torque,
            spec.tire_width_f,
            spec.tire_width_r,
            spec.track_front,
            spec.track_rear,
            spec.wheel_radius,
            spec.wheelbase,
        ],
    )
}
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn encode_setup(out: &mut Vec<u8>, setup: &SetupV3) -> Result<(), ReplayError> {
    cbor_len(out, 5, 18);
    cbor_kv_nums(
        out,
        "aeroBalance,aeroLevel,arbFront,arbRear,brakeBias,bumpStopGapF,bumpStopGapR,cgHeight,cgLateral,dampingF,dampingR,frontWeightPct,fuelMass,rideHeightF,rideHeightR",
        &[
            setup.aero_balance,
            setup.aero_level,
            setup.arb_front,
            setup.arb_rear,
            setup.brake_bias,
            setup.bump_stop_gap_f,
            setup.bump_stop_gap_r,
            setup.cg_height,
            setup.cg_lateral,
            setup.damping_f,
            setup.damping_r,
            setup.front_weight_pct,
            setup.fuel_mass,
            setup.ride_height_f,
            setup.ride_height_r,
        ],
    )?;
    cbor_kv_text(out, "tireCompound", setup.tire_compound.as_str());
    cbor_kv_nums(out, "wheelRateF,wheelRateR", &[setup.wheel_rate_f, setup.wheel_rate_r])
}
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn encode_condition(out: &mut Vec<u8>, condition: &ConditionV3) -> Result<(), ReplayError> {
    cbor_len(out, 5, 9);
    cbor_kv_num(out, "bank", condition.bank)?;
    cbor_kv_text(out, "regime", condition.regime.as_str());
    cbor_kv_num(out, "slope", condition.slope)?;
    cbor_text(out, "speedHold");
    cbor_bool(out, condition.speed_hold);
    cbor_kv_nums(
        out,
        "speedKph,surfaceGrip,targetLatG,turnRadiusM",
        &[
            condition.speed_kph,
            condition.surface_grip,
            condition.target_lat_g,
            condition.turn_radius_m,
        ],
    )?;
    cbor_kv_text(out, "venue", condition.venue.as_str());
    Ok(())
}
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn encode_params(out: &mut Vec<u8>, params: &ExcitationParams) -> Result<(), ReplayError> {
    cbor_len(out, 5, 15);
    cbor_kv_nums(
        out,
        "amplitudeMm,brakePeak,cycles,fEndHz,fStartHz,freqHz",
        &[
            params.amplitude_mm,
            params.brake_peak,
            params.cycles,
            params.f_end_hz,
            params.f_start_hz,
            params.freq_hz,
        ],
    )?;
    cbor_text(out, "impulseKind");
    if let Some(kind) = params.impulse_kind {
        cbor_text(out, kind.as_str());
    } else {
        out.push(0xf6);
    }
    cbor_kv_nums(out, "pulseLengthM,scale", &[params.pulse_length_m, params.scale])?;
    cbor_kv_text(out, "side", params.side.as_str());
    cbor_text(out, "speedHold");
    cbor_bool(out, params.speed_hold);
    cbor_kv_nums(
        out,
        "speedKph,steerDeg,sweepDuration,throttlePeak",
        &[
            params.speed_kph,
            params.steer_deg,
            params.sweep_duration,
            params.throttle_peak,
        ],
    )
}
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn encode_excitation(out: &mut Vec<u8>, spec: &ExcitationSpec) -> Result<(), ReplayError> {
    cbor_len(out, 5, 7);
    cbor_kv_num(out, "cycleCount", spec.cycle_count as Scalar)?;
    cbor_kv_num(out, "duration", spec.duration)?;
    cbor_kv_text(out, "kind", spec.kind.as_str());
    cbor_text(out, "loop");
    cbor_bool(out, spec.r#loop);
    cbor_kv_text(out, "loopMode", spec.loop_mode.as_str());
    cbor_text(out, "params");
    encode_params(out, &spec.params)?;
    cbor_kv_num(out, "startTime", spec.start_time)
}
fn encode_curve(out: &mut Vec<u8>, curve: &PiecewiseCurveV1) -> Result<(), ReplayError> {
    let entries = if curve.clamp_outside.is_some() { 3 } else { 2 };
    cbor_len(out, 5, entries);
    if let Some(clamp) = curve.clamp_outside {
        cbor_text(out, "clampOutside");
        cbor_bool(out, clamp);
    }
    cbor_text(out, "keyframes");
    cbor_len(out, 4, curve.keyframes.len());
    for kf in &curve.keyframes {
        cbor_len(out, 5, 2);
        cbor_kv_num(out, "x", kf.x)?;
        cbor_kv_num(out, "y", kf.y)?;
    }
    cbor_text(out, "segments");
    cbor_len(out, 4, curve.segments.len());
    for seg in &curve.segments {
        let mut count = 1_usize;
        if seg.amplitude.is_some() {
            count += 1;
        }
        if seg.cycles.is_some() {
            count += 1;
        }
        if seg.freq_start.is_some() {
            count += 1;
        }
        if seg.freq_end.is_some() {
            count += 1;
        }
        cbor_len(out, 5, count);
        if let Some(a) = seg.amplitude {
            cbor_kv_num(out, "amplitude", a)?;
        }
        if let Some(c) = seg.cycles {
            cbor_kv_num(out, "cycles", c)?;
        }
        if let Some(f1) = seg.freq_end {
            cbor_kv_num(out, "freqEnd", f1)?;
        }
        if let Some(f0) = seg.freq_start {
            cbor_kv_num(out, "freqStart", f0)?;
        }
        cbor_kv_text(out, "kind", seg.kind.as_str());
    }
    Ok(())
}

fn encode_opt_curve(
    out: &mut Vec<u8>,
    curve: Option<&PiecewiseCurveV1>,
) -> Result<(), ReplayError> {
    match curve {
        Some(c) => encode_curve(out, c),
        None => {
            out.push(0xf6);
            Ok(())
        }
    }
}

pub fn encode_program(out: &mut Vec<u8>, prog: &ExcitationProgramV1) -> Result<(), ReplayError> {
    cbor_len(out, 5, 9);
    cbor_text(out, "aero");
    match &prog.aero {
        None => out.push(0xf6),
        Some(a) => {
            cbor_len(out, 5, 2);
            cbor_text(out, "clScale");
            encode_opt_curve(out, a.cl_scale.as_ref())?;
            cbor_text(out, "copDeltaPct");
            encode_opt_curve(out, a.cop_delta_pct.as_ref())?;
        }
    }
    cbor_kv_text(out, "domain", prog.domain.as_str());
    cbor_text(out, "driver");
    match &prog.driver {
        None => out.push(0xf6),
        Some(d) => {
            cbor_len(out, 5, 3);
            cbor_text(out, "brake");
            encode_opt_curve(out, d.brake.as_ref())?;
            cbor_text(out, "steerDeg");
            encode_opt_curve(out, d.steer_deg.as_ref())?;
            cbor_text(out, "throttle");
            encode_opt_curve(out, d.throttle.as_ref())?;
        }
    }
    cbor_text(out, "grip");
    match &prog.grip {
        None => out.push(0xf6),
        Some(g) => {
            cbor_len(out, 5, if g.dispatch_mode.is_some() { 2 } else { 1 });
            cbor_text(out, "corners");
            cbor_len(out, 4, 4);
            for c in &g.corners {
                encode_opt_curve(out, c.as_ref())?;
            }
            if let Some(dm) = g.dispatch_mode {
                cbor_kv_text(out, "dispatchMode", dm.as_str());
            }
        }
    }
    cbor_text(out, "road");
    match &prog.road {
        None => out.push(0xf6),
        Some(r) => {
            cbor_len(out, 5, if r.dispatch_mode.is_some() { 2 } else { 1 });
            cbor_text(out, "corners");
            cbor_len(out, 4, 4);
            for c in &r.corners {
                encode_opt_curve(out, c.as_ref())?;
            }
            if let Some(dm) = r.dispatch_mode {
                cbor_kv_text(out, "dispatchMode", dm.as_str());
            }
        }
    }
    cbor_kv_num(out, "span", prog.span)?;
    cbor_text(out, "startTime");
    match prog.start_time {
        Some(t) => cbor_number(out, t)?,
        None => out.push(0xf6),
    }
    cbor_kv_num(out, "tailDurationS", prog.tail_duration_s)?;
    cbor_kv_num(out, "version", Scalar::from(prog.version))
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn encode_input(out: &mut Vec<u8>, input: &InputV3) -> Result<(), ReplayError> {
    if !input_is_valid(input) {
        return Err(ReplayError::InvalidSnapshot);
    }
    let map_len = if input.program.is_some() { 7 } else { 6 };
    cbor_len(out, 5, map_len);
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
    if let Some(prog) = input.program.as_deref() {
        cbor_text(out, "program");
        encode_program(out, prog)?;
    }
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
fn sha256_compress(state: &mut [u32; 8], block: &[u8; 64]) {
    #[rustfmt::skip]
    const K: [u32; 64] = [
        0x428a_2f98, 0x7137_4491, 0xb5c0_fbcf, 0xe9b5_dba5, 0x3956_c25b, 0x59f1_11f1, 0x923f_82a4, 0xab1c_5ed5,
        0xd807_aa98, 0x1283_5b01, 0x2431_85be, 0x550c_7dc3, 0x72be_5d74, 0x80de_b1fe, 0x9bdc_06a7, 0xc19b_f174,
        0xe49b_69c1, 0xefbe_4786, 0x0fc1_9dc6, 0x240c_a1cc, 0x2de9_2c6f, 0x4a74_84aa, 0x5cb0_a9dc, 0x76f9_88da,
        0x983e_5152, 0xa831_c66d, 0xb003_27c8, 0xbf59_7fc7, 0xc6e0_0bf3, 0xd5a7_9147, 0x06ca_6351, 0x1429_2967,
        0x27b7_0a85, 0x2e1b_2138, 0x4d2c_6dfc, 0x5338_0d13, 0x650a_7354, 0x766a_0abb, 0x81c2_c92e, 0x9272_2c85,
        0xa2bf_e8a1, 0xa81a_664b, 0xc24b_8b70, 0xc76c_51a3, 0xd192_e819, 0xd699_0624, 0xf40e_3585, 0x106a_a070,
        0x19a4_c116, 0x1e37_6c08, 0x2748_774c, 0x34b0_bcb5, 0x391c_0cb3, 0x4ed8_aa4a, 0x5b9c_ca4f, 0x682e_6ff3,
        0x748f_82ee, 0x78a5_636f, 0x84c8_7814, 0x8cc7_0208, 0x90be_fffa, 0xa450_6ceb, 0xbef9_a3f7, 0xc671_78f2,
    ];
    let mut w = [0_u32; 64];
    for (word, chunk) in w.iter_mut().take(16).zip(block.chunks_exact(4)) {
        *word = u32::from_be_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
    }
    for i in 16..64 {
        let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
        let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
        w[i] = w[i - 16]
            .wrapping_add(s0)
            .wrapping_add(w[i - 7])
            .wrapping_add(s1);
    }
    let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
    for i in 0..64 {
        let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
        let ch = (e & f) ^ ((!e) & g);
        let temp1 = h
            .wrapping_add(s1)
            .wrapping_add(ch)
            .wrapping_add(K[i])
            .wrapping_add(w[i]);
        let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
        let maj = (a & b) ^ (a & c) ^ (b & c);
        let temp2 = s0.wrapping_add(maj);
        h = g;
        g = f;
        f = e;
        e = d.wrapping_add(temp1);
        d = c;
        c = b;
        b = a;
        a = temp1.wrapping_add(temp2);
    }
    let next = [a, b, c, d, e, f, g, h];
    for i in 0..8 {
        state[i] = state[i].wrapping_add(next[i]);
    }
}

#[inline(never)]
pub(crate) fn domain_hash(domain: &[u8], encoded: &[u8]) -> [u8; 32] {
    let mut state: [u32; 8] = [
        0x6a09_e667,
        0xbb67_ae85,
        0x3c6e_f372,
        0xa54f_f53a,
        0x510e_527f,
        0x9b05_688c,
        0x1f83_d9ab,
        0x5be0_cd19,
    ];
    let mut buf = [0_u8; 64];
    let mut pos = 0_usize;
    let mut total_bytes = 0_u64;
    for part in [domain, &[0_u8][..], encoded] {
        total_bytes = total_bytes.wrapping_add(part.len() as u64);
        for &byte in part {
            buf[pos] = byte;
            pos += 1;
            if pos == 64 {
                sha256_compress(&mut state, &buf);
                pos = 0;
            }
        }
    }
    buf[pos] = 0x80;
    pos += 1;
    if pos > 56 {
        buf[pos..].fill(0);
        sha256_compress(&mut state, &buf);
        pos = 0;
    }
    buf[pos..56].fill(0);
    buf[56..64].copy_from_slice(&(total_bytes * 8).to_be_bytes());
    sha256_compress(&mut state, &buf);
    let mut out = [0_u8; 32];
    for i in 0..8 {
        out[i * 4..i * 4 + 4].copy_from_slice(&state[i].to_be_bytes());
    }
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

#[derive(Clone, Debug)]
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
    pub program: Option<ProgramRuntime>,
    pub full_speed_rig: bool,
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
    pub fn blank(source: FlatStateV08, identity: ExperimentIdentity) -> Self {
        Self {
            source,
            identity,
            revisions: RevisionToken::default(),
            t: 0.0,
            step_count: 0,
            current_input: InputV3::default(),
            input_event_seq: 0,
            state: BodyState::default(),
            tire_state: TireState::default(),
            driver_input: DriverInput::default(),
            rack_shift: 0.0,
            steer_applied: 0.0,
            rack_slope: None,
            contact: ContactState::default(),
            maneuver_altered_speed: false,
            trim: None,
            trim_runtime: None,
            excitation: None,
            program: None,
            full_speed_rig: false,
            impulse: None,
            road_height: [0.0; 4],
            road_vel: [0.0; 4],
            flags: Flags::default(),
            solver_degraded: false,
            solver_failed: false,
            solver_failure_steps: 0,
            corner_seed: [None; 4],
            corner_ratio: [None; 4],
            previous_visual: PreviousVisual::default(),
            scheduler: Scheduler::default(),
            brake_disc_temp_c: [crate::driveline::BRAKE_DISC_AMBIENT_C; 4],
            initial_residual: [0.0; 4],
        }
    }

    pub fn capture(
        sim: &mut Sim,
        current_input: InputV3,
        input_event_seq: u64,
        identity: ExperimentIdentity,
        revisions: RevisionToken,
    ) -> Result<Self, ReplayError> {
        validate_step_hz(identity.step_hz)?;
        let mut evaluation = Evaluation::default();
        sim.capture_committed_with_dt_into(1.0 / Scalar::from(identity.step_hz), &mut evaluation);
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
            program: sim.program.clone(),
            full_speed_rig: sim.full_speed_rig,
            impulse: sim.excitation.and_then(|runtime| runtime.impulse),
            road_height: [
                evaluation.corners[0].road_y,
                evaluation.corners[1].road_y,
                evaluation.corners[2].road_y,
                evaluation.corners[3].road_y,
            ],
            road_vel: [
                evaluation.corners[0].road_vel_y,
                evaluation.corners[1].road_vel_y,
                evaluation.corners[2].road_vel_y,
                evaluation.corners[3].road_vel_y,
            ],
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
        let finite = all_finite(&[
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
        ]);
        let arrays_finite = [
            &state.wheel_omega[..],
            &state.wheel_angle[..],
            &self.tire_state.kappa[..],
            &self.tire_state.sigma_y[..],
            &self.road_height[..],
            &self.road_vel[..],
            &self.previous_visual.wheel_angle[..],
            &self.brake_disc_temp_c[..],
            &self.initial_residual[..],
        ]
        .iter()
        .all(|a| all_finite(a));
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
        let cfg = RigConfigV3::from_flat_v08(self.source);
        let brake_temps_ok = self.brake_disc_temp_c.iter().all(|&t| {
            t.is_finite()
                && (crate::driveline::BRAKE_DISC_AMBIENT_C..=crate::driveline::BRAKE_DISC_MAX_C)
                    .contains(&t)
        });
        if !(finite && arrays_finite && optional_finite && brake_temps_ok)
            || !spec_v3_is_valid(&cfg.spec)
            || !setup_v3_is_valid(&cfg.setup)
            || !condition_v3_is_valid(&cfg.condition)
            || !self.driver_input.throttle.is_finite()
            || !self.driver_input.brake.is_finite()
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
            || !self.program.as_ref().map_or(true, |runtime| {
                runtime.program.is_valid()
                    && runtime.start_time.is_finite()
                    && runtime.start_time >= 0.0
                    && runtime.active_duration_s.is_finite()
                    && runtime.active_duration_s >= 0.0
                    && runtime.tail_duration_s.is_finite()
                    && runtime.tail_duration_s >= 0.0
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

    /// Copy all mutable snapshot fields onto an existing scratch Sim built from the same source.
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn restore_fields_into(&self, sim: &mut Sim) {
        sim.state = self.state;
        sim.tire_state = self.tire_state;
        sim.driver_input = self.driver_input;
        sim.time = self.t;
        sim.step_count = self.step_count;
        sim.excitation = self.excitation;
        sim.program = self.program.clone();
        sim.full_speed_rig = self.full_speed_rig;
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
    }

    /// Build an independent continuation. No field of the live Sim is borrowed.
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn restore_scratch(&self) -> Result<Sim, ReplayError> {
        self.validate()?;
        let mut sim = Sim::new(self.source);
        self.restore_fields_into(&mut sim);
        Ok(sim)
    }

    /// Bit-sensitive comparison, including signed zero and every mutable field.
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn bitwise_eq(&self, other: &Self) -> bool {
        source_bits_eq(&self.source, &other.source)
            && self.identity == other.identity
            && self.revisions == other.revisions
            && bits(self.t, other.t)
            && self.step_count == other.step_count
            && input_bits_eq(&self.current_input, &other.current_input)
            && self.input_event_seq == other.input_event_seq
            && body_bits_eq(&self.state, &other.state)
            && slice_bits(&self.tire_state.kappa, &other.tire_state.kappa)
            && slice_bits(&self.tire_state.sigma_y, &other.tire_state.sigma_y)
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
            && option_program_runtime_eq(self.program.as_ref(), other.program.as_ref())
            && self.full_speed_rig == other.full_speed_rig
            && option_impulse_eq(self.impulse, other.impulse)
            && slice_bits(&self.road_height, &other.road_height)
            && slice_bits(&self.road_vel, &other.road_vel)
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
            && slice_bits(&self.brake_disc_temp_c, &other.brake_disc_temp_c)
            && slice_bits(&self.initial_residual, &other.initial_residual)
    }
}

#[inline(never)]
fn in_ranges(vals: &[Scalar], bounds: &[(Scalar, Scalar)]) -> bool {
    vals.iter()
        .zip(bounds.iter())
        .all(|(&v, &(lo, hi))| v.is_finite() && v >= lo && v <= hi)
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn spec_v3_is_valid(s: &SpecV3) -> bool {
    const BOUNDS: [(Scalar, Scalar); 12] = [
        (3.20, 3.90),
        (1.45, 1.75),
        (1.40, 1.72),
        (0.31, 0.39),
        (0.24, 0.50),
        (0.24, 0.50),
        (580.0, 1000.0),
        (0.80, 1.20),
        (2000.0, 6000.0),
        (8000.0, 22000.0),
        (1.0, 6.0),
        (0.4, 2.0),
    ];
    in_ranges(
        &[
            s.wheelbase,
            s.track_front,
            s.track_rear,
            s.wheel_radius,
            s.tire_width_f,
            s.tire_width_r,
            s.dry_mass,
            s.inertia_scale,
            s.max_drive_torque,
            s.max_brake_torque,
            s.aero_ref_cl_a,
            s.aero_ref_cd_a,
        ],
        &BOUNDS,
    )
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn setup_v3_is_valid(s: &SetupV3) -> bool {
    const BOUNDS: [(Scalar, Scalar); 17] = [
        (0.0, 110.0),
        (40.0, 55.0),
        (0.15, 0.60),
        (-0.12, 0.12),
        (50.0, 320.0),
        (50.0, 320.0),
        (0.05, 1.20),
        (0.05, 1.20),
        (0.0, 100.0),
        (0.0, 100.0),
        (15.0, 60.0),
        (20.0, 80.0),
        (15.0, 55.0),
        (15.0, 55.0),
        (48.0, 68.0),
        (0.0, 100.0),
        (38.0, 52.0),
    ];
    in_ranges(
        &[
            s.fuel_mass,
            s.front_weight_pct,
            s.cg_height,
            s.cg_lateral,
            s.wheel_rate_f,
            s.wheel_rate_r,
            s.damping_f,
            s.damping_r,
            s.arb_front,
            s.arb_rear,
            s.ride_height_f,
            s.ride_height_r,
            s.bump_stop_gap_f,
            s.bump_stop_gap_r,
            s.brake_bias,
            s.aero_level,
            s.aero_balance,
        ],
        &BOUNDS,
    )
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn condition_v3_is_valid(c: &ConditionV3) -> bool {
    const BOUNDS: [(Scalar, Scalar); 6] = [
        (-10.0, 10.0),
        (-10.0, 10.0),
        (0.20, 1.80),
        (0.0, 330.0),
        (-4.5, 4.5),
        (0.0, 2000.0),
    ];
    in_ranges(
        &[
            c.slope,
            c.bank,
            c.surface_grip,
            c.speed_kph,
            c.target_lat_g,
            c.turn_radius_m,
        ],
        &BOUNDS,
    )
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn excitation_params_is_valid(p: &ExcitationParams, duration: Scalar) -> bool {
    const BOUNDS: [(Scalar, Scalar); 11] = [
        (0.0, 45.0),
        (0.0, 340.0),
        (0.6, 8.0),
        (1.0, 20.0),
        (1.0, 16.0),
        (0.5, 15.0),
        (0.5, 15.0),
        (0.2, 2.5),
        (-18.0, 18.0),
        (0.0, 1.0),
        (0.0, 1.0),
    ];
    let max_sweep = if p.impulse_kind.is_some() {
        duration.max(0.5)
    } else {
        duration.max(0.2)
    };
    in_ranges(
        &[
            p.amplitude_mm,
            p.speed_kph,
            p.pulse_length_m,
            p.freq_hz,
            p.cycles,
            p.f_start_hz,
            p.f_end_hz,
            p.scale,
            p.steer_deg,
            p.throttle_peak,
            p.brake_peak,
        ],
        &BOUNDS,
    ) && p.cycles.fract() == 0.0
        && p.sweep_duration.is_finite()
        && p.sweep_duration >= 0.2
        && p.sweep_duration <= max_sweep
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn spec_is_valid(spec: &ExcitationSpec) -> bool {
    spec.start_time.is_finite()
        && spec.start_time >= 0.0
        && spec.duration.is_finite()
        && spec.duration >= 0.05
        && spec.cycle_count >= 1
        && spec.params.impulse_kind == spec.kind.impulse_kind()
        && excitation_params_is_valid(&spec.params, spec.duration)
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn input_is_valid(input: &InputV3) -> bool {
    input.steer_deg.is_finite()
        && input.steer_deg.abs() <= 18.0
        && input.throttle.is_finite()
        && (0.0..=1.0).contains(&input.throttle)
        && input.brake.is_finite()
        && (0.0..=1.0).contains(&input.brake)
        && input.excitation.map_or(true, |spec| spec_is_valid(&spec))
        && input.program.as_deref().map_or(true, ExcitationProgramV1::is_valid)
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

#[inline(never)]
fn flat_scalars(a: &FlatStateV08) -> [Scalar; 41] {
    [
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
    ]
}

fn source_bits_eq(a: &FlatStateV08, b: &FlatStateV08) -> bool {
    slice_bits(&flat_scalars(a), &flat_scalars(b))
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
#[inline(never)]
fn all_finite(s: &[Scalar]) -> bool {
    s.iter().all(|v| v.is_finite())
}
fn slice_bits(a: &[Scalar], b: &[Scalar]) -> bool {
    a.len() == b.len() && a.iter().zip(b.iter()).all(|(a, b)| bits(*a, *b))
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
        && slice_bits(&a.wheel_omega, &b.wheel_omega)
        && slice_bits(&a.wheel_angle, &b.wheel_angle)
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
        && slice_bits(&a.wheel_angle, &b.wheel_angle)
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
        && slice_bits(
            &[
                a.amplitude_mm,
                a.speed_kph,
                a.pulse_length_m,
                a.freq_hz,
                a.cycles,
                a.f_start_hz,
                a.f_end_hz,
                a.sweep_duration,
                a.scale,
                a.steer_deg,
                a.throttle_peak,
                a.brake_peak,
            ],
            &[
                b.amplitude_mm,
                b.speed_kph,
                b.pulse_length_m,
                b.freq_hz,
                b.cycles,
                b.f_start_hz,
                b.f_end_hz,
                b.sweep_duration,
                b.scale,
                b.steer_deg,
                b.throttle_peak,
                b.brake_peak,
            ],
        )
}
pub fn spec_bits_eq(a: &ExcitationSpec, b: &ExcitationSpec) -> bool {
    a.kind == b.kind
        && bits(a.start_time, b.start_time)
        && bits(a.duration, b.duration)
        && a.r#loop == b.r#loop
        && a.loop_mode == b.loop_mode
        && a.cycle_count == b.cycle_count
        && params_bits_eq(&a.params, &b.params)
}
pub fn input_bits_eq(a: &InputV3, b: &InputV3) -> bool {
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
        && match (a.program.as_ref(), b.program.as_ref()) {
            (None, None) => true,
            (Some(pa), Some(pb)) => alloc::sync::Arc::ptr_eq(pa, pb) || program_bits_eq(pa, pb),
            _ => false,
        }
}
fn option_impulse_eq(a: Option<ImpulseState>, b: Option<ImpulseState>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => {
            a.kind == b.kind
                && a.at_cg == b.at_cg
                && slice_bits(&a.force_road, &b.force_road)
                && slice_bits(&a.offset, &b.offset)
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
fn option_program_runtime_eq(a: Option<&ProgramRuntime>, b: Option<&ProgramRuntime>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => {
            (alloc::sync::Arc::ptr_eq(&a.program, &b.program)
                || program_bits_eq(&a.program, &b.program))
                && bits(a.start_time, b.start_time)
                && bits(a.active_duration_s, b.active_duration_s)
                && bits(a.tail_duration_s, b.tail_duration_s)
                && a.distance_map.is_some() == b.distance_map.is_some()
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
        && slice_bits(&a.wheel_omega, &b.wheel_omega)
        && slice_bits(&a.kappa, &b.kappa)
        && slice_bits(&a.sigma_y, &b.sigma_y)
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
                && a.bottomed == b.bottomed
                && a.iterations == b.iterations
                && slice_bits(
                    &[
                        a.speed_kph,
                        a.target_lat_g,
                        a.achieved_lat_g,
                        a.max_lat_g,
                        a.turn_radius_m,
                        a.u0.steer_deg,
                        a.u0.throttle,
                        a.u0.brake,
                        a.u0.rack_shift,
                        a.aero.downforce_n,
                        a.aero.drag_n,
                        a.aero.downforce_front_eq_n,
                        a.aero.downforce_rear_eq_n,
                        a.aero.x_co_p,
                        a.ride_height_mm.front,
                        a.ride_height_mm.rear,
                        a.residual,
                    ],
                    &[
                        b.speed_kph,
                        b.target_lat_g,
                        b.achieved_lat_g,
                        b.max_lat_g,
                        b.turn_radius_m,
                        b.u0.steer_deg,
                        b.u0.throttle,
                        b.u0.brake,
                        b.u0.rack_shift,
                        b.aero.downforce_n,
                        b.aero.drag_n,
                        b.aero.downforce_front_eq_n,
                        b.aero.downforce_rear_eq_n,
                        b.aero.x_co_p,
                        b.ride_height_mm.front,
                        b.ride_height_mm.rear,
                        b.residual,
                    ],
                )
                && trim_state_bits_eq(&a.x0, &b.x0)
        }
        _ => false,
    }
}

#[derive(Clone, Debug)]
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
    capacity: usize,
    samples: Vec<ReplaySample>,
    next: usize,
    next_ordinal: u64,
    next_frame_seq: u64,
}

impl ReplayRing {
    pub fn new(identity: ExperimentIdentity) -> Result<Self, ReplayError> {
        Self::with_capacity(identity, REPLAY_CAPACITY)
    }
    pub fn with_capacity(
        identity: ExperimentIdentity,
        capacity: usize,
    ) -> Result<Self, ReplayError> {
        validate_step_hz(identity.step_hz)?;
        if capacity == 0 || capacity > EPISODE_REPLAY_MAX_SAMPLES {
            return Err(ReplayError::OutOfRange);
        }
        Ok(Self {
            identity,
            stride: identity.sample_stride(),
            capacity,
            samples: Vec::with_capacity(capacity),
            next: 0,
            next_ordinal: 0,
            next_frame_seq: 1,
        })
    }
    pub const fn capacity(&self) -> usize {
        self.capacity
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
        let first = if self.samples.len() < self.capacity {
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
        if self.samples.len() < self.capacity {
            self.samples.push(sample);
            self.next = self.samples.len() % self.capacity;
        } else {
            self.samples[self.next] = sample;
            self.next = (self.next + 1) % self.capacity;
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

#[derive(Clone, Debug)]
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
    active_snapshot: Option<Box<ReplaySnapshot>>,
}

impl ReplayRecorder {
    pub fn new(
        initial_input: InputV3,
        identity: ExperimentIdentity,
        revisions: RevisionToken,
    ) -> Result<Self, ReplayError> {
        Self::with_capacity(initial_input, identity, revisions, REPLAY_CAPACITY)
    }
    pub fn with_capacity(
        initial_input: InputV3,
        identity: ExperimentIdentity,
        revisions: RevisionToken,
        capacity: usize,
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
            current_input: initial_input.clone(),
            initial_input,
            input_events: Vec::with_capacity(64),
            ring: ReplayRing::with_capacity(identity, capacity)?,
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
                self.initial_input.clone()
            } else {
                self.input_events
                    .iter()
                    .find(|event| event.event_seq == baseline_seq)
                    .ok_or(ReplayError::InvalidSnapshot)?
                    .resulting_input
                    .clone()
            };
            let mut last_seq = baseline_seq;
            for event in self.input_events.iter().filter(|event| {
                event.segment == sample.segment
                    && event.effective_step <= snapshot.step_count
                    && event.event_seq >= baseline_seq
                    && event.event_seq <= snapshot.input_event_seq
            }) {
                input = event.resulting_input.clone();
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
                    (None, Some(input)) => {
                        !input.r#loop && snapshot.t >= input.start_time + input.duration
                    }
                    _ => false,
                };
                if !specs_match {
                    return Err(ReplayError::InvalidSnapshot);
                }
            }
        }
        Ok(())
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn snapshot(&self, sim: &mut Sim) -> Result<ReplaySnapshot, ReplayError> {
        ReplaySnapshot::capture(
            sim,
            self.current_input.clone(),
            self.input_events.last().map_or(0, |event| event.event_seq),
            self.identity,
            self.revisions,
        )
    }
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn capture(&mut self, sim: &mut Sim) -> Result<bool, ReplayError> {
        let snapshot = self.snapshot(sim)?;
        self.ring.capture(snapshot, self.segment)
    }

    /// Record one substep and stop cleanly without failing snapshot validation if integration diverges.
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn step_into_checked(
        &mut self,
        sim: &mut Sim,
        dt: Scalar,
        out: &mut Evaluation,
    ) -> Result<bool, ReplayError> {
        let reset_count = sim.scheduler.reset_count;
        sim.step_into(dt, out);
        if !sim.flags.finite || sim.solver_failed {
            return Ok(false);
        }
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
                program: sim.program.as_ref().map(|p| p.program.clone()),
            };
            let trim = sim.trim_result.or_else(|| {
                Some(crate::trim::compute_trim(
                    &crate::trim::TrimInput::new(&source).with_reference(&sim.reference),
                ))
            });
            self.append(sim, InputEventKind::ResetLoop, input, trim)?;
        }
        self.capture(sim)?;
        Ok(true)
    }

    /// Record every live substep so an automatic reset-loop cannot fall between samples.
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn step_into(
        &mut self,
        sim: &mut Sim,
        dt: Scalar,
        out: &mut Evaluation,
    ) -> Result<(), ReplayError> {
        let reset_count = sim.scheduler.reset_count;
        sim.step_into(dt, out);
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
                program: sim.program.as_ref().map(|p| p.program.clone()),
            };
            let trim = sim.trim_result.or_else(|| {
                Some(crate::trim::compute_trim(
                    &crate::trim::TrimInput::new(&source).with_reference(&sim.reference),
                ))
            });
            self.append(sim, InputEventKind::ResetLoop, input, trim)?;
        }
        self.capture(sim)?;
        Ok(())
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn step(&mut self, sim: &mut Sim, dt: Scalar) -> Result<Evaluation, ReplayError> {
        let mut evaluation = Evaluation::default();
        self.step_into(sim, dt, &mut evaluation)?;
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
        self.current_input = resulting_input.clone();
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
        sim.apply_input(input.clone());
        self.append(sim, InputEventKind::Input, input, None)
    }
    pub fn stop_excitation(&mut self, sim: &mut Sim) -> Result<u64, ReplayError> {
        sim.stop_excitation();
        let mut input = self.current_input.clone();
        input.excitation = None;
        input.program = None;
        self.append(sim, InputEventKind::StopExcitation, input, None)
    }
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn reset(
        &mut self,
        sim: &mut Sim,
        source: FlatStateV08,
        input: InputV3,
        automatic_loop: bool,
    ) -> Result<u64, ReplayError> {
        sim.reset(source);
        sim.apply_input(input.clone());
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
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn apply_trim(&mut self, sim: &mut Sim, trim: &TrimResult) -> Result<u64, ReplayError> {
        sim.apply_trim(trim);
        let input = self.current_input.clone();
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
    before: Box<ReplaySnapshot>,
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
        let before = match recorder.active_snapshot.as_ref() {
            Some(existing) => existing.clone(),
            None => Box::new(current.clone()),
        };
        if before.identity != current.identity {
            return Err(ReplayError::Incompatible);
        }
        if recorder.active_snapshot.is_none() {
            recorder.active_snapshot = Some(before.clone());
            live.scheduler.running = false;
        }
        let live_time = before.t;
        Ok(Self {
            before,
            live_time,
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
        let sample = recorder.ring.get(index).ok_or(ReplayError::OutOfRange)?.clone();
        if sample.snapshot.identity != self.before.identity {
            return Err(ReplayError::Incompatible);
        }
        let mut sim = sample.snapshot.restore_scratch()?;
        sim.scheduler.running = false;
        let mut evaluation = Evaluation::default();
        sim.capture_committed_with_dt_into(
            1.0 / Scalar::from(sample.snapshot.identity.step_hz),
            &mut evaluation,
        );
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
    #[cfg_attr(target_arch = "wasm32", inline(never))]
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

    pub const fn message(self) -> &'static str {
        match self {
            Self::AlreadyOpen => "replay stream is already open",
            Self::NotOpen => "replay stream is not open",
            Self::InvalidStepHz => "invalid replay stepHz",
            Self::InvalidSeed => "invalid replay seed",
            Self::InvalidSnapshot => "invalid replay snapshot",
            Self::Incompatible => "incompatible replay snapshot",
            Self::OutOfRange => "replay frame index out of range",
            Self::Sequence => "invalid replay sequence operation",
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
            program: sim.program.as_ref().map(|p| p.program.clone()),
        }
    }

    #[test]
    fn ring_is_fixed_100_hz_and_overwrites_without_shifting() {
        let mut sim = Sim::new(FlatStateV08::default());
        let input = input_for(&sim);
        let mut recorder = ReplayRecorder::new(
            input.clone(),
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
            initial.clone(),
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
            initial.clone(),
            ExperimentIdentity::new(&sim.reference.source, &initial, 500).expect("frequency"),
            RevisionToken::default(),
        )
        .expect("recorder");
        recorder.capture(&mut sim).expect("segment zero baseline");
        let mut changed = initial;
        changed.throttle = 0.25;
        assert_eq!(recorder.input(&mut sim, changed.clone()).expect("input"), 1);
        for _ in 0..7 {
            sim.step(SIM_DT);
        }
        recorder.stop_excitation(&mut sim).expect("stop");
        recorder
            .reset(&mut sim, FlatStateV08::default(), changed.clone(), false)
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
            initial.clone(),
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
            input.clone(),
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

    #[test]
    fn non_looping_reset_maneuver_validates_after_completion() {
        let source = FlatStateV08 {
            venue: crate::config::Venue::ProvingGround,
            regime: crate::config::Regime::Cruise,
            speed_kph: 200.0,
            speed_hold: false,
            ..FlatStateV08::default()
        };
        let mut sim = Sim::new(source);
        let initial = input_for(&sim);
        let mut recorder = ReplayRecorder::new(
            initial.clone(),
            ExperimentIdentity::new(&sim.reference.source, &initial, 500).expect("identity"),
            RevisionToken::default(),
        )
        .expect("recorder");
        recorder.capture(&mut sim).expect("initial sample");
        let mut spec = crate::excitation::preset(ExcitationKind::HeavyBrake, 0.0);
        spec.r#loop = false;
        spec.loop_mode = LoopMode::Reset;
        spec.duration = 0.25;
        spec.params.sweep_duration = 0.25;
        let input = InputV3 {
            excitation_loop: false,
            excitation: Some(spec),
            ..initial
        };
        recorder.input(&mut sim, input).expect("start non-looping reset maneuver");
        for _ in 0..200 {
            recorder.step(&mut sim, SIM_DT).expect("step past completion");
        }
        assert!(sim.excitation.is_none());
        recorder
            .validate()
            .expect("completed non-looping reset maneuver should validate");
    }

    #[test]
    fn snapshot_validate_rejects_out_of_range_params_and_brake_temp() {
        let mut sim = Sim::new(FlatStateV08::default());
        let input = input_for(&sim);
        let recorder = ReplayRecorder::new(
            input.clone(),
            ExperimentIdentity::new(&sim.reference.source, &input, 500).expect("identity"),
            RevisionToken::default(),
        )
        .expect("recorder");
        let base = recorder.snapshot(&mut sim).expect("valid baseline");

        // Out-of-range brake disc temperature (< 20 and > 1400)
        for bad_t in [19.9, 1400.1] {
            let mut s = base.clone();
            s.brake_disc_temp_c[0] = bad_t;
            assert_eq!(s.validate(), Err(ReplayError::InvalidSnapshot));
        }

        // Out-of-range dry_mass & wheelbase (with matching physics_config_hash)
        for mutate in [
            Box::new(|src: &mut FlatStateV08| src.dry_mass = 500.0) as Box<dyn Fn(&mut FlatStateV08)>,
            Box::new(|src: &mut FlatStateV08| src.wheelbase = 4.5),
            Box::new(|src: &mut FlatStateV08| src.wheel_rate_f = 10.0),
            Box::new(|src: &mut FlatStateV08| src.speed_kph = 400.0),
        ] {
            let mut s = base.clone();
            mutate(&mut s.source);
            s.identity.physics_config_hash =
                physics_config_hash(&s.source, s.identity.step_hz).unwrap();
            assert_eq!(s.validate(), Err(ReplayError::InvalidSnapshot));
        }

        // ExcitationSpec parameter range checks
        let valid_spec = crate::excitation::preset(ExcitationKind::HeaveSweep, 0.0);
        assert!(spec_is_valid(&valid_spec));

        let mut bad_sweep = valid_spec;
        bad_sweep.params.sweep_duration = bad_sweep.duration + 0.5;
        assert!(!spec_is_valid(&bad_sweep));

        let mut bad_cycles = valid_spec;
        bad_cycles.params.cycles = 2.5;
        assert!(!spec_is_valid(&bad_cycles));

        let mut bad_amp = valid_spec;
        bad_amp.params.amplitude_mm = 50.0;
        assert!(!spec_is_valid(&bad_amp));

        let mut bad_dur = valid_spec;
        bad_dur.duration = 0.01;
        assert!(!spec_is_valid(&bad_dur));
    }

    #[test]
    fn episode_archive_capacity_retains_6001_frames_with_t0_while_live_ring_stays_6000() {
        let mut sim = Sim::new(FlatStateV08::default());
        let input = input_for(&sim);
        let identity =
            ExperimentIdentity::new(&sim.reference.source, &input, 500).expect("identity");

        assert_eq!(REPLAY_CAPACITY, 6000);
        assert_eq!(EPISODE_REPLAY_MAX_SAMPLES, 6001);
        assert_eq!(
            ReplayRing::with_capacity(identity, 0).err(),
            Some(ReplayError::OutOfRange)
        );
        assert_eq!(
            ReplayRing::with_capacity(identity, EPISODE_REPLAY_MAX_SAMPLES + 1).err(),
            Some(ReplayError::OutOfRange)
        );

        let mut recorder = ReplayRecorder::with_capacity(
            input,
            identity,
            RevisionToken::default(),
            EPISODE_REPLAY_MAX_SAMPLES,
        )
        .expect("episode recorder");
        assert_eq!(recorder.ring.capacity(), EPISODE_REPLAY_MAX_SAMPLES);

        // Capture t = 0.00 s initial frame + 30,000 substeps (60.00 s at 500 Hz) = 6,001 samples.
        recorder.capture(&mut sim).expect("capture t=0");
        let mut eval = Evaluation::default();
        for _ in 0..30_000 {
            assert!(
                recorder
                    .step_into_checked(&mut sim, SIM_DT, &mut eval)
                    .expect("step_into_checked"),
                "neutral static episode must remain finite"
            );
        }

        assert_eq!(recorder.ring.len(), EPISODE_REPLAY_MAX_SAMPLES);
        let first = recorder.ring.get(0).expect("first frame");
        let last = recorder.ring.get(6000).expect("last frame");
        assert_eq!(first.ordinal, 0);
        assert_eq!(first.frame_seq, 1);
        assert_eq!(first.snapshot.step_count, 0);
        assert_eq!(first.snapshot.t, 0.0);
        assert_eq!(last.ordinal, 6000);
        assert_eq!(last.frame_seq, 6001);
        assert_eq!(last.snapshot.step_count, 30_000);
        assert!((last.snapshot.t - 60.0).abs() < 1e-9);
    }
}
