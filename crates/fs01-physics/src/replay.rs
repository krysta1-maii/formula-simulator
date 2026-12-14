extern crate alloc;

use alloc::{string::String, vec::Vec};
use fs01_math::Scalar;

use crate::{
    config::{
        AxleMechanismSpecV1, BoundaryConditionV1, DriverModeV1, DriverSpecV1,
        InboardCartridgeSpecV1, PhysicsInputV1, SetupV1, VehicleSpecV1,
    },
    curve::{ExcitationFunctionsV1, PiecewiseCurveV1},
    driver::DriverRegulatorParams,
};

pub const REPLAY_SAMPLE_HZ: u32 = 100;
pub const EPISODE_REPLAY_MAX_SAMPLES: usize = 6001;
pub const MAX_SAFE_SEED: u64 = (1_u64 << 53) - 1;

pub const FS01_REPLAY_MAGIC: [u8; 8] = *b"FS01RPL6";
pub const FS01_REPLAY_FORMAT_MAJOR: u32 = 3;
pub const FS01_REPLAY_FORMAT_MINOR: u32 = 0;
pub const FS01_REPLAY_CONTRACT_ID: &str = "fs01.contracts.v0.14";
pub const FS01_REPLAY_HEADER_PREFIX_BYTES: usize = 16;
pub const FS01_REPLAY_MAX_UNCOMPRESSED_BYTES: usize = 64 * 1024 * 1024;
pub const THERMAL_MODEL_ID: &str = "brake-disc-v1";

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct RevisionToken {
    pub geometry_revision: u64,
    pub setup_revision: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ReplayError {
    InvalidStepHz,
    InvalidSeed,
    InvalidSnapshot,
    Incompatible,
    Truncated,
}

impl ReplayError {
    #[must_use]
    pub const fn code(self) -> &'static str {
        match self {
            Self::InvalidStepHz | Self::InvalidSeed => "E_BAD_CONFIG",
            Self::InvalidSnapshot => "E_SNAPSHOT_INVALID",
            Self::Incompatible | Self::Truncated => "E_REPLAY_INCOMPATIBLE",
        }
    }

    #[must_use]
    pub const fn message(self) -> &'static str {
        match self {
            Self::InvalidStepHz => "stepHz must be 500, 1000, or 2000",
            Self::InvalidSeed => "seed must be an integer in [0, 2^53-1]",
            Self::InvalidSnapshot => "non-finite or malformed physics input",
            Self::Incompatible => "incompatible FS01RPL6 replay header or payload",
            Self::Truncated => "truncated FS01RPL6 replay container",
        }
    }
}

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
    let normalized = if value == 0.0 { 0.0 } else { value };
    out.push(0xfb);
    out.extend_from_slice(&normalized.to_bits().to_be_bytes());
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

fn cbor_kv_vec3(out: &mut Vec<u8>, key: &str, v: &[Scalar; 3]) -> Result<(), ReplayError> {
    cbor_text(out, key);
    cbor_len(out, 4, 3);
    cbor_number(out, v[0])?;
    cbor_number(out, v[1])?;
    cbor_number(out, v[2])
}

fn encode_cartridge(out: &mut Vec<u8>, c: &InboardCartridgeSpecV1) -> Result<(), ReplayError> {
    cbor_len(out, 5, 4);
    cbor_kv_text(out, "actuationMode", c.actuation_mode.as_str());
    cbor_kv_nums(out, "boxX,boxY,boxZ", &[c.box_x, c.box_y, c.box_z])
}

pub fn encode_axle_mechanism(
    out: &mut Vec<u8>,
    a: &AxleMechanismSpecV1,
) -> Result<(), ReplayError> {
    cbor_len(out, 5, 16);
    cbor_text(out, "cartridge");
    encode_cartridge(out, &a.cartridge)?;
    cbor_kv_vec3(out, "lowerBallJoint", &a.lower_ball_joint)?;
    cbor_kv_vec3(out, "lowerFrontInner", &a.lower_front_inner)?;
    cbor_kv_num(out, "lowerFrontLen", a.lower_front_len)?;
    cbor_kv_vec3(out, "lowerRearInner", &a.lower_rear_inner)?;
    cbor_kv_num(out, "lowerRearLen", a.lower_rear_len)?;
    cbor_kv_num(out, "rodLength", a.rod_length)?;
    cbor_kv_vec3(out, "rodOuterMount", &a.rod_outer_mount)?;
    cbor_kv_vec3(out, "tieRodBallJoint", &a.tie_rod_ball_joint)?;
    cbor_kv_vec3(out, "tieRodInner", &a.tie_rod_inner)?;
    cbor_kv_num(out, "tieRodLen", a.tie_rod_len)?;
    cbor_kv_vec3(out, "upperBallJoint", &a.upper_ball_joint)?;
    cbor_kv_vec3(out, "upperFrontInner", &a.upper_front_inner)?;
    cbor_kv_num(out, "upperFrontLen", a.upper_front_len)?;
    cbor_kv_vec3(out, "upperRearInner", &a.upper_rear_inner)?;
    cbor_kv_num(out, "upperRearLen", a.upper_rear_len)
}

pub fn encode_vehicle_spec(out: &mut Vec<u8>, v: &VehicleSpecV1) -> Result<(), ReplayError> {
    cbor_len(out, 5, 11);
    cbor_kv_nums(
        out,
        "aeroRefCdA,aeroRefClA,dryMass",
        &[v.aero_ref_cd_a, v.aero_ref_cl_a, v.dry_mass],
    )?;
    cbor_text(out, "frontSuspension");
    encode_axle_mechanism(out, &v.front_suspension)?;
    cbor_kv_nums(
        out,
        "inertiaScale,maxBrakeTorque,maxDriveTorque",
        &[v.inertia_scale, v.max_brake_torque, v.max_drive_torque],
    )?;
    cbor_text(out, "rearSuspension");
    encode_axle_mechanism(out, &v.rear_suspension)?;
    cbor_kv_nums(
        out,
        "tireWidthF,tireWidthR,wheelRadius",
        &[v.tire_width_f, v.tire_width_r, v.wheel_radius],
    )
}

pub fn encode_setup(out: &mut Vec<u8>, s: &SetupV1) -> Result<(), ReplayError> {
    cbor_len(out, 5, 22);
    cbor_kv_nums(
        out,
        "aeroBalance,aeroLevel,arbRateF,arbRateR,brakeBias,bumpStopGapF,bumpStopGapR,camberShimDegF,camberShimDegR,cgHeight,cgLateral,damperRateF,damperRateR,frontWeightPct,fuelMass,rodLengthDeltaMmF,rodLengthDeltaMmR,tieRodDeltaMmF,tieRodDeltaMmR",
        &[
            s.aero_balance,
            s.aero_level,
            s.arb_rate_f,
            s.arb_rate_r,
            s.brake_bias,
            s.bump_stop_gap_f,
            s.bump_stop_gap_r,
            s.camber_shim_deg_f,
            s.camber_shim_deg_r,
            s.cg_height,
            s.cg_lateral,
            s.damper_rate_f,
            s.damper_rate_r,
            s.front_weight_pct,
            s.fuel_mass,
            s.rod_length_delta_mm_f,
            s.rod_length_delta_mm_r,
            s.tie_rod_delta_mm_f,
            s.tie_rod_delta_mm_r,
        ],
    )?;
    cbor_kv_text(out, "tireCompound", s.tire_compound.as_str());
    cbor_kv_nums(
        out,
        "torsionRateF,torsionRateR",
        &[s.torsion_rate_f, s.torsion_rate_r],
    )
}

pub fn encode_boundary(out: &mut Vec<u8>, b: &BoundaryConditionV1) -> Result<(), ReplayError> {
    let n = b.normalized();
    cbor_len(out, 5, 6);
    cbor_kv_nums(out, "bankDeg,slopeDeg", &[n.bank_deg, n.slope_deg])?;
    cbor_text(out, "speedHold");
    cbor_bool(out, n.speed_hold);
    cbor_kv_nums(
        out,
        "speedKph,surfaceGrip,targetLatG",
        &[n.speed_kph, n.surface_grip, n.target_lat_g],
    )
}

fn encode_curve(out: &mut Vec<u8>, c: &PiecewiseCurveV1) -> Result<(), ReplayError> {
    let has_clamp = c.clamp_outside.is_some();
    cbor_len(out, 5, 2 + usize::from(has_clamp));
    if let Some(co) = c.clamp_outside {
        cbor_text(out, "clampOutside");
        cbor_bool(out, co);
    }
    cbor_text(out, "keyframes");
    cbor_len(out, 4, c.keyframes.len());
    for kf in &c.keyframes {
        cbor_len(out, 5, 2);
        cbor_kv_nums(out, "x,y", &[kf.x, kf.y])?;
    }
    cbor_text(out, "segments");
    cbor_len(out, 4, c.segments.len());
    for seg in &c.segments {
        let count = 1
            + usize::from(seg.amplitude.is_some())
            + usize::from(seg.cycles.is_some())
            + usize::from(seg.freq_end.is_some())
            + usize::from(seg.freq_start.is_some());
        cbor_len(out, 5, count);
        if let Some(a) = seg.amplitude {
            cbor_kv_num(out, "amplitude", a)?;
        }
        if let Some(cy) = seg.cycles {
            cbor_kv_num(out, "cycles", cy)?;
        }
        if let Some(fe) = seg.freq_end {
            cbor_kv_num(out, "freqEnd", fe)?;
        }
        if let Some(fs) = seg.freq_start {
            cbor_kv_num(out, "freqStart", fs)?;
        }
        cbor_kv_text(out, "kind", seg.kind.as_str());
    }
    Ok(())
}

fn encode_opt_curve(out: &mut Vec<u8>, c: Option<&PiecewiseCurveV1>) -> Result<(), ReplayError> {
    match c {
        Some(curve) => encode_curve(out, curve),
        None => {
            out.push(0xf6);
            Ok(())
        }
    }
}

pub fn encode_excitation(
    out: &mut Vec<u8>,
    exc: &ExcitationFunctionsV1,
) -> Result<(), ReplayError> {
    cbor_len(out, 5, 6);
    cbor_text(out, "aero");
    if let Some(a) = &exc.aero {
        cbor_len(out, 5, 2);
        cbor_text(out, "clScale");
        encode_opt_curve(out, a.cl_scale.as_ref())?;
        cbor_text(out, "copDeltaPct");
        encode_opt_curve(out, a.cop_delta_pct.as_ref())?;
    } else {
        out.push(0xf6);
    }
    cbor_kv_text(out, "domain", exc.domain.as_str());
    cbor_text(out, "driver");
    if let Some(d) = &exc.driver {
        cbor_len(out, 5, 3);
        cbor_text(out, "brake");
        encode_opt_curve(out, d.brake.as_ref())?;
        cbor_text(out, "steerDeg");
        encode_opt_curve(out, d.steer_deg.as_ref())?;
        cbor_text(out, "throttle");
        encode_opt_curve(out, d.throttle.as_ref())?;
    } else {
        out.push(0xf6);
    }
    cbor_text(out, "grip");
    if let Some(g) = &exc.grip {
        cbor_len(out, 5, 1 + usize::from(g.dispatch_mode.is_some()));
        cbor_text(out, "corners");
        cbor_len(out, 4, 4);
        for slot in &g.corners {
            encode_opt_curve(out, slot.as_ref())?;
        }
        if let Some(mode) = g.dispatch_mode {
            cbor_kv_text(out, "dispatchMode", mode.as_str());
        }
    } else {
        out.push(0xf6);
    }
    cbor_text(out, "road");
    if let Some(r) = &exc.road {
        cbor_len(out, 5, 1 + usize::from(r.dispatch_mode.is_some()));
        cbor_text(out, "corners");
        cbor_len(out, 4, 4);
        for slot in &r.corners {
            encode_opt_curve(out, slot.as_ref())?;
        }
        if let Some(mode) = r.dispatch_mode {
            cbor_kv_text(out, "dispatchMode", mode.as_str());
        }
    } else {
        out.push(0xf6);
    }
    cbor_kv_num(out, "span", exc.span)
}

pub fn encode_driver(out: &mut Vec<u8>, d: &DriverSpecV1) -> Result<(), ReplayError> {
    if !d.params.actuator_lag_s.is_finite()
        || !d.params.max_steer_rate_deg_s.is_finite()
        || !d.params.preview_time_s.is_finite()
        || !d.params.speed_time_constant_s.is_finite()
        || !d.params.yaw_damping_ratio.is_finite()
    {
        return Err(ReplayError::InvalidSnapshot);
    }
    let effective = match d.mode {
        DriverModeV1::Custom => d.params,
        DriverModeV1::OpenLoopHold | DriverModeV1::F1Benchmark => {
            DriverRegulatorParams::f1_benchmark()
        }
    };
    cbor_len(out, 5, 2);
    cbor_kv_text(out, "mode", d.mode.as_str());
    cbor_text(out, "params");
    cbor_len(out, 5, 5);
    cbor_kv_nums(
        out,
        "actuatorLagS,maxSteerRateDegS,previewTimeS,speedTimeConstantS,yawDampingRatio",
        &[
            effective.actuator_lag_s,
            effective.max_steer_rate_deg_s,
            effective.preview_time_s,
            effective.speed_time_constant_s,
            effective.yaw_damping_ratio,
        ],
    )
}

pub fn encode_physics_input(out: &mut Vec<u8>, input: &PhysicsInputV1) -> Result<(), ReplayError> {
    cbor_len(out, 5, 5);
    cbor_text(out, "boundary");
    encode_boundary(out, &input.boundary)?;
    cbor_text(out, "driver");
    encode_driver(out, &input.driver)?;
    cbor_text(out, "excitation");
    match &input.excitation {
        Some(exc) => encode_excitation(out, exc)?,
        None => out.push(0xf6),
    }
    cbor_text(out, "setup");
    encode_setup(out, &input.setup)?;
    cbor_text(out, "vehicle");
    encode_vehicle_spec(out, &input.vehicle)
}

#[must_use]
pub fn hash_hex(hash: [u8; 32]) -> String {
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

pub fn physics_input_fingerprint(input: &PhysicsInputV1) -> Result<[u8; 32], ReplayError> {
    let mut encoded = Vec::with_capacity(512);
    encode_physics_input(&mut encoded, input)?;
    Ok(domain_hash(b"FS01-PHYSICS-INPUT-V1", &encoded))
}

pub fn physics_input_hash(
    input: &PhysicsInputV1,
    step_hz: u32,
    seed: u64,
) -> Result<[u8; 32], ReplayError> {
    validate_step_hz(step_hz)?;
    if seed > MAX_SAFE_SEED {
        return Err(ReplayError::InvalidSeed);
    }
    let mut encoded = Vec::with_capacity(512);
    cbor_len(&mut encoded, 5, 4);
    cbor_text(&mut encoded, "input");
    encode_physics_input(&mut encoded, input)?;
    cbor_kv_num(&mut encoded, "seed", seed as Scalar)?;
    cbor_kv_num(&mut encoded, "stepHz", f64::from(step_hz))?;
    cbor_kv_text(&mut encoded, "thermalModel", THERMAL_MODEL_ID);
    Ok(domain_hash(b"FS01-EXPERIMENT-V2", &encoded))
}

pub fn physics_input_hash_hex(
    input: &PhysicsInputV1,
    step_hz: u32,
    seed: u64,
) -> Result<String, ReplayError> {
    Ok(hash_hex(physics_input_hash(input, step_hz, seed)?))
}

fn align_up8_checked(n: usize) -> Option<usize> {
    n.checked_add(7).map(|v| v & !7)
}

pub fn wrap_fs01_replay_v6(
    header_json_bytes: &[u8],
    bundle_bytes: &[u8],
) -> Result<Vec<u8>, ReplayError> {
    if header_json_bytes.is_empty() || bundle_bytes.is_empty() {
        return Err(ReplayError::Incompatible);
    }
    let prefix_and_header = FS01_REPLAY_HEADER_PREFIX_BYTES
        .checked_add(header_json_bytes.len())
        .ok_or(ReplayError::Incompatible)?;
    let payload_offset = align_up8_checked(prefix_and_header).ok_or(ReplayError::Incompatible)?;
    let total_bytes = payload_offset
        .checked_add(bundle_bytes.len())
        .ok_or(ReplayError::Incompatible)?;
    if total_bytes > FS01_REPLAY_MAX_UNCOMPRESSED_BYTES {
        return Err(ReplayError::Incompatible);
    }
    let header_len_u32 =
        u32::try_from(header_json_bytes.len()).map_err(|_| ReplayError::Incompatible)?;
    let payload_off_u32 =
        u32::try_from(payload_offset).map_err(|_| ReplayError::Incompatible)?;
    let mut out = Vec::with_capacity(total_bytes);
    out.extend_from_slice(&FS01_REPLAY_MAGIC);
    out.extend_from_slice(&header_len_u32.to_le_bytes());
    out.extend_from_slice(&payload_off_u32.to_le_bytes());
    out.extend_from_slice(header_json_bytes);
    out.resize(payload_offset, 0);
    out.extend_from_slice(bundle_bytes);
    Ok(out)
}

pub fn unwrap_fs01_replay_v6(bytes: &[u8]) -> Result<(&str, &[u8]), ReplayError> {
    if bytes.len() < FS01_REPLAY_HEADER_PREFIX_BYTES {
        return Err(ReplayError::Truncated);
    }
    if bytes.len() > FS01_REPLAY_MAX_UNCOMPRESSED_BYTES {
        return Err(ReplayError::Incompatible);
    }
    if bytes[0..8] != FS01_REPLAY_MAGIC {
        return Err(ReplayError::Incompatible);
    }
    let header_len = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]) as usize;
    let payload_off = u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]) as usize;
    if header_len == 0 {
        return Err(ReplayError::Incompatible);
    }
    let prefix_and_header = FS01_REPLAY_HEADER_PREFIX_BYTES
        .checked_add(header_len)
        .ok_or(ReplayError::Incompatible)?;
    let expected_off = align_up8_checked(prefix_and_header).ok_or(ReplayError::Incompatible)?;
    if prefix_and_header > bytes.len()
        || payload_off != expected_off
        || payload_off >= bytes.len()
    {
        return Err(ReplayError::Incompatible);
    }
    if bytes[prefix_and_header..payload_off].iter().any(|&b| b != 0) {
        return Err(ReplayError::Incompatible);
    }
    let header_str = core::str::from_utf8(&bytes[FS01_REPLAY_HEADER_PREFIX_BYTES..prefix_and_header])
        .map_err(|_| ReplayError::Incompatible)?;
    Ok((header_str, &bytes[payload_off..]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_input_hash_is_deterministic_and_sensitive() {
        let a = PhysicsInputV1::default();
        let h1 = physics_input_hash(&a, 500, 0).unwrap();
        let h2 = physics_input_hash(&a, 500, 0).unwrap();
        assert_eq!(h1, h2);
        assert_eq!(hash_hex(h1).len(), 64);

        let mut b = a.clone();
        b.setup.fuel_mass = 25.0;
        let h3 = physics_input_hash(&b, 500, 0).unwrap();
        assert_ne!(h1, h3);

        let h4 = physics_input_hash(&a, 1000, 0).unwrap();
        assert_ne!(h1, h4);

        let mut c = a.clone();
        c.driver.mode = DriverModeV1::F1Benchmark;
        let h5 = physics_input_hash(&c, 500, 0).unwrap();
        assert_ne!(h1, h5);

        let mut d = c.clone();
        d.driver.mode = DriverModeV1::Custom;
        d.driver.params.actuator_lag_s = 0.12;
        let h6 = physics_input_hash(&d, 500, 0).unwrap();
        assert_ne!(h5, h6);
    }

    #[test]
    fn encode_driver_normalizes_non_custom_dirty_params_and_validates_finiteness() {
        let dirty_params = DriverRegulatorParams {
            preview_time_s: 0.42,
            yaw_damping_ratio: 1.35,
            actuator_lag_s: 0.12,
            max_steer_rate_deg_s: 520.0,
            speed_time_constant_s: 1.15,
        };

        let open_clean = PhysicsInputV1::default();
        let mut open_dirty = open_clean.clone();
        open_dirty.driver.params = dirty_params;
        assert_eq!(
            physics_input_hash(&open_clean, 500, 0).unwrap(),
            physics_input_hash(&open_dirty, 500, 0).unwrap()
        );
        assert_eq!(
            physics_input_fingerprint(&open_clean).unwrap(),
            physics_input_fingerprint(&open_dirty).unwrap()
        );

        let mut f1_clean = open_clean.clone();
        f1_clean.driver.mode = DriverModeV1::F1Benchmark;
        let mut f1_dirty = f1_clean.clone();
        f1_dirty.driver.params = dirty_params;
        assert_eq!(
            physics_input_hash(&f1_clean, 500, 0).unwrap(),
            physics_input_hash(&f1_dirty, 500, 0).unwrap()
        );
        assert_eq!(
            physics_input_fingerprint(&f1_clean).unwrap(),
            physics_input_fingerprint(&f1_dirty).unwrap()
        );

        let mut custom_default = open_clean.clone();
        custom_default.driver.mode = DriverModeV1::Custom;
        let mut custom_dirty = custom_default.clone();
        custom_dirty.driver.params = dirty_params;
        let h_open = physics_input_hash(&open_clean, 500, 0).unwrap();
        let h_f1 = physics_input_hash(&f1_clean, 500, 0).unwrap();
        let h_custom_default = physics_input_hash(&custom_default, 500, 0).unwrap();
        let h_custom_dirty = physics_input_hash(&custom_dirty, 500, 0).unwrap();
        assert_ne!(h_open, h_f1);
        assert_ne!(h_f1, h_custom_default);
        assert_ne!(h_open, h_custom_default);
        assert_ne!(h_custom_default, h_custom_dirty);

        for mode in [
            DriverModeV1::OpenLoopHold,
            DriverModeV1::F1Benchmark,
            DriverModeV1::Custom,
        ] {
            for bad_val in [Scalar::NAN, Scalar::INFINITY, Scalar::NEG_INFINITY] {
                let mut bad = open_clean.clone();
                bad.driver.mode = mode;
                bad.driver.params.actuator_lag_s = bad_val;
                assert_eq!(
                    physics_input_hash(&bad, 500, 0),
                    Err(ReplayError::InvalidSnapshot)
                );
            }
        }
    }

    #[test]
    fn fs01rpl6_wrap_and_unwrap_roundtrip_strictly() {
        let hdr = br#"{"formatMajor":3}"#;
        let payload = b"FS02payload";
        let container = wrap_fs01_replay_v6(hdr, payload).unwrap();
        assert_eq!(&container[0..8], b"FS01RPL6");
        let (h_out, p_out) = unwrap_fs01_replay_v6(&container).unwrap();
        assert_eq!(h_out.as_bytes(), hdr);
        assert_eq!(p_out, payload);

        let mut bad_magic = container.clone();
        bad_magic[7] = b'5';
        assert_eq!(unwrap_fs01_replay_v6(&bad_magic), Err(ReplayError::Incompatible));

        for crafted_len in [u32::MAX, u32::MAX - 10, u32::MAX - 16] {
            let mut crafted = [0_u8; 32];
            crafted[0..8].copy_from_slice(&FS01_REPLAY_MAGIC);
            crafted[8..12].copy_from_slice(&crafted_len.to_le_bytes());
            crafted[12..16].copy_from_slice(&24_u32.to_le_bytes());
            assert_eq!(unwrap_fs01_replay_v6(&crafted), Err(ReplayError::Incompatible));
        }
    }
}
