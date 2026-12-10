use crate::{
    aero,
    config::{
        MotionClassification, PhysicsInputV1, DEFAULT_SURFACE_GRIP, DESIGN_RIDE_HEIGHT_F,
        DESIGN_RIDE_HEIGHT_R, EFFECTIVE_ZERO_SPEED_KPH, GRAVITY, RAD, STRAIGHT_LINE_LAT_G_EPS,
    },
    driveline::{
        compute_torques, TorqueParams, DRIVELINE_LSD_DEADBAND_RAD, DRIVELINE_LSD_MAX_SHARE,
        DRIVELINE_LSD_VISCOUS, DRIVELINE_POWER_KNEE_RAD, DRIVELINE_ROLL_RESIST,
        DRIVELINE_SPIN_DAMP, WHEEL_INERTIA,
    },
    dynamics::{solve_coupled_corner_contact, CoupledContactInput},
    static_solver::{compute_static, Pair, StaticReference},
    suspension::{
        body_normal, rocker_angle_for_coil, wheel_steer, CornerSeed,
        CornerSolution as SuspensionSolution, SUSP_INSTANT_RATIO_MIN, SUSP_RATIO_MAX,
    },
    tire::{
        camber_slip_offset_at_speed, compound_spec, effective_cy, peak_force_with_camber,
        wheel_heading, TireResult, TIRE_V_EPS,
    },
    Axle,
};
#[cfg(feature = "std")]
use core::fmt::{self, Write as _};
use fs01_math::{scalar, Quat, Scalar, Vec3};

pub const TRIM_MAX_RACK_M: Scalar = 0.0335;
pub const TRIM_MAX_KAPPA: Scalar = 0.32;
pub const TRIM_MAX_USAGE: Scalar = 0.992;
const SIM_DT: Scalar = 1.0 / 500.0;
const SIM_BUMP_STIFFNESS: Scalar = 420000.0;
const SIM_BUMP_REF: Scalar = 0.012;
const SIM_BUMP_DAMPING: Scalar = 4500.0;

#[derive(Clone, Copy, Debug)]
pub struct TrimInput<'a> {
    pub input: &'a PhysicsInputV1,
    pub reference: Option<&'a StaticReference>,
    pub max_iter: usize,
}

impl<'a> TrimInput<'a> {
    #[must_use]
    pub const fn new(input: &'a PhysicsInputV1) -> Self {
        Self {
            input,
            reference: None,
            max_iter: 16,
        }
    }

    #[must_use]
    pub const fn with_reference(mut self, reference: &'a StaticReference) -> Self {
        self.reference = Some(reference);
        self
    }

    #[must_use]
    pub const fn with_max_iter(mut self, max_iter: usize) -> Self {
        self.max_iter = max_iter;
        self
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TrimReason {
    Power,
    Traction,
    Grip,
    Steer,
    Lift,
    Speed,
    Unsupported,
    Residual,
}

impl TrimReason {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Power => "power",
            Self::Traction => "traction",
            Self::Grip => "grip",
            Self::Steer => "steer",
            Self::Lift => "lift",
            Self::Speed => "speed",
            Self::Unsupported => "unsupported",
            Self::Residual => "residual",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct TrimControl {
    pub steer_deg: Scalar,
    pub throttle: Scalar,
    pub brake: Scalar,
    pub rack_shift: Scalar,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct TrimState {
    pub heave: Scalar,
    pub pitch: Scalar,
    pub roll: Scalar,
    pub beta_rad: Scalar,
    pub beta_deg: Scalar,
    pub yaw_rate: Scalar,
    pub wheel_omega: [Scalar; 4],
    pub kappa: [Scalar; 4],
    pub sigma_y: [Scalar; 4],
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct TrimAero {
    pub downforce_n: Scalar,
    pub drag_n: Scalar,
    pub downforce_front_eq_n: Scalar,
    pub downforce_rear_eq_n: Scalar,
    pub x_co_p: Scalar,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct TrimLabel {
    bytes: [u8; 256],
    len: usize,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct TrimLabelOverflow;

#[cfg(feature = "std")]
impl fmt::Display for TrimLabelOverflow {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("trim label exceeds its 256-byte capacity")
    }
}

impl TrimLabel {
    pub const CAPACITY: usize = 256;

    #[must_use]
    pub const fn empty() -> Self {
        Self {
            bytes: [0; Self::CAPACITY],
            len: 0,
        }
    }

    #[must_use]
    pub fn from_static(value: &'static str) -> Self {
        let mut out = Self::empty();
        let _ = out.push_str(value);
        out
    }

    pub fn try_from_str(value: &str) -> Result<Self, TrimLabelOverflow> {
        let mut out = Self::empty();
        if out.push_str(value) {
            Ok(out)
        } else {
            Err(TrimLabelOverflow)
        }
    }

    #[cfg(feature = "std")]
    pub fn try_from_fmt(arguments: fmt::Arguments<'_>) -> Result<Self, TrimLabelOverflow> {
        let mut output = Self::empty();
        output.write_fmt(arguments).map_err(|_| TrimLabelOverflow)?;
        Ok(output)
    }

    #[must_use]
    pub fn as_str(&self) -> &str {
        core::str::from_utf8(&self.bytes[..self.len]).unwrap_or("")
    }

    fn push_str(&mut self, value: &str) -> bool {
        let Some(new_len) = self.len.checked_add(value.len()) else {
            return false;
        };
        if new_len > Self::CAPACITY {
            return false;
        }
        self.bytes[self.len..new_len].copy_from_slice(value.as_bytes());
        self.len = new_len;
        true
    }

    fn push_byte(&mut self, byte: u8) -> bool {
        if self.len >= Self::CAPACITY {
            return false;
        }
        self.bytes[self.len] = byte;
        self.len += 1;
        true
    }

    #[must_use]
    pub const fn len(&self) -> usize {
        self.len
    }

    #[must_use]
    pub const fn is_empty(&self) -> bool {
        self.len == 0
    }
}

impl Default for TrimLabel {
    fn default() -> Self {
        Self::empty()
    }
}

#[cfg(feature = "std")]
impl TryFrom<&str> for TrimLabel {
    type Error = TrimLabelOverflow;

    fn try_from(value: &str) -> Result<Self, Self::Error> {
        let mut output = Self::empty();
        output.write_str(value).map_err(|_| TrimLabelOverflow)?;
        Ok(output)
    }
}

#[cfg(feature = "std")]
impl fmt::Write for TrimLabel {
    fn write_str(&mut self, value: &str) -> fmt::Result {
        let new_len = self.len.checked_add(value.len()).ok_or(fmt::Error)?;
        if new_len > Self::CAPACITY {
            return Err(fmt::Error);
        }
        self.bytes[self.len..new_len].copy_from_slice(value.as_bytes());
        self.len = new_len;
        Ok(())
    }
}

#[cfg(feature = "std")]
impl fmt::Display for TrimLabel {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}

fn build_label(build: impl FnOnce(&mut TrimLabel) -> bool) -> TrimLabel {
    let mut label = TrimLabel::empty();
    let _ = build(&mut label);
    label
}

fn div_rem_u128_u32(n: u128, d: u32) -> (u128, u32) {
    let d64 = u64::from(d);
    let mut q = 0_u128;
    let mut rem = 0_u64;
    for shift in [96_u32, 64, 32, 0] {
        let limb = ((n >> shift) & 0xffff_ffff) as u64;
        let cur = (rem << 32) | limb;
        q |= u128::from(cur / d64) << shift;
        rem = cur % d64;
    }
    (q, rem as u32)
}

#[inline(never)]
fn write_js_fixed(output: &mut TrimLabel, value: Scalar, digits: u32) -> bool {
    let scale = match digits {
        2 => 100_u32,
        3 => 1000_u32,
        _ => return false,
    };
    if !value.is_finite() || value.abs() >= 1e21 {
        return false;
    }
    if value < 0.0 && !output.push_byte(b'-') {
        return false;
    }
    let bits = value.abs().to_bits();
    let encoded_exponent = ((bits >> 52) & 0x7ff) as i32;
    let fraction = bits & 0x000f_ffff_ffff_ffff;
    let mantissa = if encoded_exponent == 0 {
        fraction
    } else {
        fraction | 0x0010_0000_0000_0000
    };
    let binary_exponent = if encoded_exponent == 0 {
        -1074
    } else {
        encoded_exponent - 1023 - 52
    };
    let numerator = u128::from(mantissa) * u128::from(scale);
    let rounded = if binary_exponent >= 0 {
        let Some(factor) = 1_u128.checked_shl(binary_exponent as u32) else {
            return false;
        };
        let Some(prod) = numerator.checked_mul(factor) else {
            return false;
        };
        prod
    } else {
        let shift = (-binary_exponent) as u32;
        if shift >= 128 {
            0
        } else {
            let quotient = numerator >> shift;
            let remainder = numerator & ((1_u128 << shift) - 1);
            let halfway = 1_u128 << (shift - 1);
            quotient + u128::from(remainder >= halfway)
        }
    };
    let (mut integer, fraction) = div_rem_u128_u32(rounded, scale);
    let mut digits_buf = [0_u8; 40];
    let mut len = 0usize;
    if integer == 0 {
        digits_buf[0] = b'0';
        len = 1;
    } else {
        while integer > 0 {
            let (next_int, rem) = div_rem_u128_u32(integer, 10);
            digits_buf[len] = b'0' + rem as u8;
            integer = next_int;
            len += 1;
        }
        digits_buf[..len].reverse();
    }
    for &b in &digits_buf[..len] {
        if !output.push_byte(b) {
            return false;
        }
    }
    if !output.push_byte(b'.') {
        return false;
    }
    match digits {
        2 => {
            output.push_byte(b'0' + ((fraction / 10) % 10) as u8)
                && output.push_byte(b'0' + (fraction % 10) as u8)
        }
        3 => {
            output.push_byte(b'0' + ((fraction / 100) % 10) as u8)
                && output.push_byte(b'0' + ((fraction / 10) % 10) as u8)
                && output.push_byte(b'0' + (fraction % 10) as u8)
        }
        _ => false,
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TrimResult {
    pub classification: MotionClassification,
    pub feasible: bool,
    pub reason: Option<TrimReason>,
    pub limit_axle: Option<Axle>,
    pub limit_label: TrimLabel,
    pub speed_kph: Scalar,
    pub target_lat_g: Scalar,
    pub achieved_lat_g: Scalar,
    pub max_lat_g: Scalar,
    pub corner_radius_m: Scalar,
    pub u0: TrimControl,
    pub x0: TrimState,
    pub aero: TrimAero,
    pub ride_height_mm: Pair,
    pub bottomed: bool,
    pub residual: Scalar,
    pub iterations: u32,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TrimWarmStart {
    pub z: [Scalar; 6],
    pub wheel_omega: [Scalar; 4],
    pub kappa: [Scalar; 4],
    pub sigma_y: [Scalar; 4],
    pub corner_seed: [Option<CornerSeed>; 4],
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct TireInverse {
    pub kappa: Scalar,
    pub saturated: bool,
}

fn sign(value: Scalar) -> Scalar {
    if value > 0.0 {
        1.0
    } else if value < 0.0 {
        -1.0
    } else {
        value
    }
}

fn rotate(q: Quat, value: Vec3) -> Vec3 {
    let tx = 2.0 * (q.y * value.z - q.z * value.y);
    let ty = 2.0 * (q.z * value.x - q.x * value.z);
    let tz = 2.0 * (q.x * value.y - q.y * value.x);
    Vec3::new(
        value.x + q.w * tx + (q.y * tz - q.z * ty),
        value.y + q.w * ty + (q.z * tx - q.x * tz),
        value.z + q.w * tz + (q.x * ty - q.y * tx),
    )
}

fn quaternion_from_euler(pitch: Scalar, roll: Scalar) -> Quat {
    let cp = scalar::cos(pitch * 0.5);
    let sp = scalar::sin(pitch * 0.5);
    let cr = scalar::cos(roll * 0.5);
    let sr = scalar::sin(roll * 0.5);
    let q = Quat::identity()
        .multiply(Quat::new(cp, 0.0, 0.0, sp))
        .multiply(Quat::new(cr, sr, 0.0, 0.0));
    let length = scalar::js_hypot4(q.w, q.x, q.y, q.z);
    if length < 1e-12 {
        Quat::identity()
    } else {
        Quat::new(q.w / length, q.x / length, q.y / length, q.z / length)
    }
}

#[allow(clippy::needless_range_loop, clippy::neg_cmp_op_on_partial_ord)]
#[inline(never)]
fn solve_linear_n(n: usize, augmented: &mut [[Scalar; 6]; 6], right: &mut [Scalar; 6]) -> bool {
    for col in 0..n {
        let mut pivot = col;
        let mut best = augmented[col][col].abs();
        for (row, values) in augmented.iter().enumerate().take(n).skip(col + 1) {
            let magnitude = values[col].abs();
            if magnitude > best {
                best = magnitude;
                pivot = row;
            }
        }
        if !(best > 1e-12) || !best.is_finite() {
            return false;
        }
        if pivot != col {
            augmented.swap(pivot, col);
            right.swap(pivot, col);
        }
        let diagonal = augmented[col][col];
        for row in col + 1..n {
            let factor = augmented[row][col] / diagonal;
            if factor == 0.0 {
                continue;
            }
            for column in col..n {
                augmented[row][column] -= factor * augmented[col][column];
            }
            right[row] -= factor * right[col];
        }
    }
    for row in (0..n).rev() {
        let mut sum = right[row];
        for column in row + 1..n {
            sum -= augmented[row][column] * right[column];
        }
        let val = sum / augmented[row][row];
        if !val.is_finite() {
            return false;
        }
        right[row] = val;
    }
    true
}

#[must_use]
pub fn solve_linear<const N: usize>(
    matrix: [[Scalar; N]; N],
    rhs: [Scalar; N],
) -> Option<[Scalar; N]> {
    if N > 6 {
        return None;
    }
    let mut augmented = [[0.0; 6]; 6];
    let mut right = [0.0; 6];
    for row in 0..N {
        right[row] = rhs[row];
        for col in 0..N {
            augmented[row][col] = matrix[row][col];
        }
    }
    if !solve_linear_n(N, &mut augmented, &mut right) {
        return None;
    }
    Some(core::array::from_fn(|i| right[i]))
}

fn atanh(value: Scalar) -> Scalar {
    if value.is_nan() {
        return value;
    }
    let negative = value.is_sign_negative();
    let x = value.abs();
    if x > 1.0 {
        return Scalar::NAN;
    }
    if x == 1.0 {
        return if negative {
            Scalar::NEG_INFINITY
        } else {
            Scalar::INFINITY
        };
    }
    let high = (x.to_bits() >> 32) as u32;
    if high < 0x3e30_0000 {
        return value;
    }
    let result = if high < 0x3fe0_0000 {
        let t = x + x;
        0.5 * scalar::log1p(t + t * x / (1.0 - x))
    } else {
        0.5 * scalar::log1p((x + x) / (1.0 - x))
    };
    if negative {
        -result
    } else {
        result
    }
}

#[allow(clippy::neg_cmp_op_on_partial_ord)]
#[must_use]
pub fn invert_tire_kappa(
    fx_target: Scalar,
    f_max: Scalar,
    cx: Scalar,
    cy: Scalar,
    sigma_y: Scalar,
) -> TireInverse {
    if !(f_max > 1e-6) || !(cx > 1e-6) {
        return TireInverse {
            kappa: 0.0,
            saturated: fx_target.abs() > 1e-3,
        };
    }
    let y = fx_target / f_max;
    if y.abs() < 1e-12 {
        return TireInverse::default();
    }
    if y.abs() >= 0.995 {
        return TireInverse {
            kappa: sign(y) * TRIM_MAX_KAPPA,
            saturated: true,
        };
    }
    let b = (cy * sigma_y).abs();
    if b < 1e-12 {
        let u = atanh(scalar::clamp(y, -0.999999, 0.999999));
        let kappa = u / cx;
        return TireInverse {
            kappa: scalar::clamp(kappa, -1.5, 1.5),
            saturated: kappa.abs() > TRIM_MAX_KAPPA,
        };
    }
    let tanh_b = scalar::tanh(b);
    let mut u = y * (b / scalar::js_max(tanh_b, 1e-9));
    u = scalar::clamp(u, -cx * 1.5, cx * 1.5);
    for _ in 0..12 {
        let s = scalar::js_hypot2(u, b);
        let th = scalar::tanh(s);
        let g = (u / s) * th;
        let error = g - y;
        if error.abs() < 1e-13 {
            break;
        }
        let sech2 = 1.0 - th * th;
        let dg = (b * b * th) / (s * s * s) + (u * u * sech2) / (s * s);
        if !(dg > 1e-12) {
            break;
        }
        let step = scalar::clamp(error / dg, -3.0, 3.0);
        u -= step;
        if u.abs() > cx * 1.8 {
            u = sign(u) * cx * 1.8;
            break;
        }
    }
    let kappa = u / cx;
    let s_final = scalar::js_hypot2(u, b);
    let g_final = (u / scalar::js_max(s_final, 1e-12)) * scalar::tanh(s_final);
    TireInverse {
        kappa: scalar::clamp(kappa, -1.5, 1.5),
        saturated: kappa.abs() > TRIM_MAX_KAPPA || (g_final - y).abs() > 1e-3,
    }
}

#[must_use]
pub fn omega_from_kappa(v_long: Scalar, kappa: Scalar, wheel_radius: Scalar) -> Scalar {
    let radius = if wheel_radius > 0.05 {
        wheel_radius
    } else {
        0.355
    };
    let k = scalar::clamp(kappa, -0.95, 0.92);
    let abs_v_long = v_long.abs();
    let mut candidates = [0.0; 4];
    let mut count = 0usize;
    let mut accept = |v_wheel: Scalar| {
        if !v_wheel.is_finite() {
            return;
        }
        let denominator = scalar::js_max(scalar::js_max(abs_v_long, v_wheel.abs()), TIRE_V_EPS);
        let actual = scalar::clamp((v_wheel - v_long) / denominator, -2.0, 2.0);
        if (actual - k).abs() <= 1e-10 {
            candidates[count] = v_wheel;
            count += 1;
        }
    };
    if abs_v_long <= TIRE_V_EPS {
        let v_wheel = v_long + k * TIRE_V_EPS;
        if v_wheel.abs() <= TIRE_V_EPS {
            accept(v_wheel);
        }
    }
    if abs_v_long >= TIRE_V_EPS {
        let v_wheel = v_long + k * abs_v_long;
        if v_wheel.abs() <= abs_v_long {
            accept(v_wheel);
        }
    }
    for branch_sign in [-1.0, 1.0] {
        let denominator = 1.0 - branch_sign * k;
        if denominator.abs() <= 1e-12 {
            continue;
        }
        let v_wheel = v_long / denominator;
        if sign(v_wheel) == branch_sign && v_wheel.abs() >= scalar::js_max(abs_v_long, TIRE_V_EPS) {
            accept(v_wheel);
        }
    }
    if count == 0 {
        return Scalar::NAN;
    }
    let mut selected = candidates[0];
    for candidate in candidates.iter().take(count).skip(1) {
        if candidate.abs() < selected.abs() {
            selected = *candidate;
        }
    }
    selected / radius
}

#[derive(Clone, Copy, Debug)]
struct EvalCorner {
    corner_rel_y: Scalar,
    remaining_gap_mm: Scalar,
    raw_force: Scalar,
    force: Scalar,
    arb_force: Scalar,
    contact: Vec3,
    slip_velocity: [Scalar; 2],
    solved: SuspensionSolution,
    tire: TireResult,
}

impl EvalCorner {
    const fn empty() -> Self {
        Self {
            corner_rel_y: 0.0,
            remaining_gap_mm: 0.0,
            raw_force: 0.0,
            force: 0.0,
            arb_force: 0.0,
            contact: Vec3::zero(),
            slip_velocity: [0.0; 2],
            solved: SuspensionSolution::empty(),
            tire: TireResult::empty(),
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct Evaluation {
    force: Vec3,
    moment: Vec3,
    #[allow(dead_code)]
    moment_normal: Vec3,
    #[allow(dead_code)]
    moment_friction: Vec3,
    #[allow(dead_code)]
    moment_aero: Vec3,
    #[allow(dead_code)]
    aero: aero::AeroResult,
    corners: [EvalCorner; 4],
    solver_ok: bool,
}

impl Evaluation {
    const fn empty() -> Self {
        Self {
            force: Vec3::zero(),
            moment: Vec3::zero(),
            moment_normal: Vec3::zero(),
            moment_friction: Vec3::zero(),
            moment_aero: Vec3::zero(),
            aero: aero::AeroResult {
                enabled: false,
                speed: 0.0,
                q_bar: 0.0,
                cl_a: 0.0,
                cd_a: 0.0,
                aero_level: 0.0,
                aero_balance_pct: 44.0,
                x_cop: 0.0,
                downforce_n: 0.0,
                drag_n: 0.0,
                downforce_front_eq_n: 0.0,
                downforce_rear_eq_n: 0.0,
                cop_road: Vec3::zero(),
                downforce_road: Vec3::zero(),
                drag_road: Vec3::zero(),
            },
            corners: [EvalCorner::empty(); 4],
            solver_ok: false,
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct EvalPack {
    corner_rel_y: [Scalar; 4],
    remaining_gap_mm: [Scalar; 4],
    corner_force: [Scalar; 4],
    tire_usage: [Scalar; 4],
    tire_alpha_deg: [Scalar; 4],
    front_steer_rad: Scalar,
    solver_ok: bool,
    res6: [Scalar; 6],
    omegas: [Scalar; 4],
    kappas: [Scalar; 4],
    sigma_ys: [Scalar; 4],
    rear_traction_saturated: bool,
}

impl EvalPack {
    const fn empty() -> Self {
        Self {
            corner_rel_y: [0.0; 4],
            remaining_gap_mm: [0.0; 4],
            corner_force: [0.0; 4],
            tire_usage: [0.0; 4],
            tire_alpha_deg: [0.0; 4],
            front_steer_rad: 0.0,
            solver_ok: false,
            res6: [0.0; 6],
            omegas: [0.0; 4],
            kappas: [0.0; 4],
            sigma_ys: [0.0; 4],
            rear_traction_saturated: false,
        }
    }
}

#[derive(Debug)]
struct Scratch<'a> {
    reference: &'a StaticReference,
    wheel_omega: [Scalar; 4],
    kappa: [Scalar; 4],
    sigma_y: [Scalar; 4],
    seeds: [Option<CornerSeed>; 4],
    aero: aero::AeroConfig,
    latest_aero: aero::AeroResult,
    ev: Evaluation,
}

impl<'a> Scratch<'a> {
    fn new(reference: &'a StaticReference) -> Self {
        let aero = aero::AeroConfig {
            enabled: reference.aero.enabled,
            rho: reference.aero.rho,
            ref_cl_a: reference.aero.ref_cl_a,
            ref_cd_a: reference.aero.ref_cd_a,
            cl_a: reference.aero.cl_a,
            cd_a: reference.aero.cd_a,
            aero_level: reference.aero.aero_level,
            aero_balance_pct: reference.aero.aero_balance_pct,
            front_share: reference.aero.front_share,
            x_cop: reference.aero.x_cop,
            y_cop: reference.aero.y_cop,
            z_cop: reference.aero.z_cop,
            cop_body: reference.aero.cop_body,
        };
        Self {
            reference,
            wheel_omega: [0.0; 4],
            kappa: [0.0; 4],
            sigma_y: [0.0; 4],
            seeds: [None; 4],
            aero,
            latest_aero: aero::AeroResult::default(),
            ev: Evaluation::empty(),
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn apply_force(point: Vec3, force: Vec3, cg: Vec3, total_force: &mut Vec3, bucket: &mut Vec3) {
    let arm = point.sub(cg);
    total_force.x += force.x;
    total_force.y += force.y;
    total_force.z += force.z;
    bucket.x += arm.y * force.z - arm.z * force.y;
    bucket.y += arm.z * force.x - arm.x * force.z;
    bucket.z += arm.x * force.y - arm.y * force.x;
}

fn apply_corners_symmetric(
    points: [Vec3; 4],
    forces: [Vec3; 4],
    cg: Vec3,
    total_force: &mut Vec3,
    bucket: &mut Vec3,
) {
    let m: [Vec3; 4] = core::array::from_fn(|i| {
        let arm = points[i].sub(cg);
        let f = forces[i];
        Vec3::new(
            arm.y * f.z - arm.z * f.y,
            arm.z * f.x - arm.x * f.z,
            arm.x * f.y - arm.y * f.x,
        )
    });
    let f_tot = forces[0].add(forces[1]).add(forces[2].add(forces[3]));
    let m_tot = m[0].add(m[1]).add(m[2].add(m[3]));
    *total_force = total_force.add(f_tot);
    *bucket = bucket.add(m_tot);
}

#[allow(clippy::too_many_arguments)]
#[cfg_attr(target_arch = "wasm32", inline(never))]
fn evaluate_dynamic_into(
    scratch: &mut Scratch<'_>,
    body_point: Vec3,
    cg: Vec3,
    q: Quat,
    velocity: Vec3,
    omega_body: Vec3,
    rack_shift: Scalar,
    throttle: Scalar,
) {
    let reference = scratch.reference;
    let input = &reference.input;
    let vehicle = &input.vehicle;
    let setup = &input.setup;
    let boundary = &input.boundary;
    let mass = reference.mass;
    let omega_road = rotate(q, omega_body);
    let gravity = reference.frame.gravity_local;
    let mut force = Vec3::new(mass * gravity.x, mass * gravity.y, mass * gravity.z);
    let mut normal_moment = Vec3::zero();
    let mut friction_moment = Vec3::zero();
    let mut aero_moment = Vec3::zero();
    let wheel_radius = if reference.dims.r > 0.05 {
        reference.dims.r
    } else {
        0.355
    };
    let width_front = if reference.dims.w_f > 0.1 {
        reference.dims.w_f
    } else {
        0.280
    };
    let width_rear = if reference.dims.w_r > 0.1 {
        reference.dims.w_r
    } else {
        0.375
    };

    let nb = body_normal(q);
    scratch.ev.corners = [EvalCorner::empty(); 4];
    let mut thetas = [0.0; 4];
    let mut s_thetas = [0.0; 4];
    let mut k_xs = [0.0; 4];
    let mut k_zs = [0.0; 4];
    let mut k_phis = [0.0; 4];
    for (index, slot) in scratch.ev.corners.iter_mut().enumerate() {
        let wheel = reference.wheels[index];
        let arm = Vec3::new(
            wheel.x - reference.cg_body.x,
            -reference.cg_body.y,
            wheel.z - reference.cg_body.z,
        );
        let arm_road = rotate(q, arm);
        let corner_y = cg.y + arm_road.y;
        let corner_rel_y = corner_y;
        let row = reference.spring_design[index];
        crate::suspension::solve_corner_into(
            &reference.suspension.corners[index],
            body_point,
            q,
            nb,
            rack_shift,
            scratch.seeds[index],
            true,
            0.0,
            &mut slot.solved,
        );
        scratch.seeds[index] = Some(slot.solved.seed);
        let design_ratio = if row.d_ld_delta.abs() > 1e-6 {
            row.d_ld_delta.abs()
        } else {
            0.5
        };
        let instant_ratio = slot.solved.motion_ratio.unwrap_or(Scalar::NAN);
        let ratio_ok = instant_ratio.is_finite()
            && instant_ratio > SUSP_INSTANT_RATIO_MIN
            && instant_ratio < SUSP_RATIO_MAX
            && instant_ratio / design_ratio > 0.3
            && instant_ratio / design_ratio < 3.0;
        let ratio_value = if ratio_ok {
            instant_ratio
        } else {
            design_ratio
        };
        let local = slot.solved.contact_body;
        let tx = 2.0 * (q.y * local.z - q.z * local.y);
        let ty = 2.0 * (q.z * local.x - q.x * local.z);
        let tz = 2.0 * (q.x * local.y - q.y * local.x);
        let mut contact = Vec3::new(
            body_point.x + local.x + q.w * tx + (q.y * tz - q.z * ty),
            body_point.y + local.y + q.w * ty + (q.z * tx - q.x * tz),
            body_point.z + local.z + q.w * tz + (q.x * ty - q.y * tx),
        );
        if !slot.solved.ok && slot.solved.contact_road.is_finite() {
            contact = slot.solved.contact_road;
        }
        let contact_arm = contact.sub(cg);
        let contact_velocity = Vec3::new(
            velocity.x + (omega_road.y * contact_arm.z - omega_road.z * contact_arm.y),
            velocity.y + (omega_road.z * contact_arm.x - omega_road.x * contact_arm.z),
            velocity.z + (omega_road.x * contact_arm.y - omega_road.y * contact_arm.x),
        );
        let yc_dot = -contact_velocity.y;
        let corner_rel_vel_y = -yc_dot;
        let (spring_force, damping_force, coil_length, length_dot, mr_inst) =
            if slot.solved.ok && ratio_ok {
                let d_ld_delta = -ratio_value;
                let l_dot = d_ld_delta * yc_dot;
                let slope = slot
                    .solved
                    .d_theta_dy
                    .filter(|value| value.is_finite())
                    .unwrap_or(row.d_theta_dy);
                thetas[index] = slot.solved.rocker_angle;
                s_thetas[index] = slope;
                k_xs[index] = slot.solved.k_x;
                k_zs[index] = slot.solved.k_z;
                k_phis[index] = slot.solved.k_phi;
                (
                    -row.torsion_rate * (slot.solved.rocker_angle - row.ref_angle) * slope,
                    row.coil_damping * l_dot * d_ld_delta,
                    slot.solved.coil_length,
                    l_dot,
                    ratio_value,
                )
            } else {
                let d_ld_delta = row.d_ld_delta;
                let design_y = if row.design_corner_y.is_finite() && row.design_corner_y != 0.0 {
                    row.design_corner_y
                } else {
                    0.0
                };
                let travel = scalar::clamp(corner_rel_y - design_y, -0.08, 0.08);
                let speed = scalar::clamp(corner_rel_vel_y, -2.0, 2.0);
                let l_dot = -d_ld_delta * speed;
                slot.solved.ok = false;
                let fallback = rocker_angle_for_coil(
                    &reference.suspension.corners[index],
                    row.length0 - d_ld_delta * travel,
                    Some(slot.solved.rocker.angle),
                );
                slot.solved.rocker_angle = fallback.angle;
                slot.solved.seed.rocker_angle = fallback.angle;
                scratch.seeds[index] = Some(slot.solved.seed);
                thetas[index] = fallback.angle;
                s_thetas[index] = row.d_theta_dy;
                k_xs[index] = 0.0;
                k_zs[index] = 0.0;
                k_phis[index] = 0.0;
                (
                    scalar::clamp(
                        -row.torsion_rate * (fallback.angle - row.ref_angle) * row.d_theta_dy,
                        -20000.0,
                        20000.0,
                    ),
                    scalar::clamp(
                        row.coil_damping * l_dot * d_ld_delta,
                        -20000.0,
                        20000.0,
                    ),
                    fallback.length,
                    l_dot,
                    design_ratio,
                )
            };
        let design_y = if row.design_corner_y.is_finite() && row.design_corner_y != 0.0 {
            row.design_corner_y
        } else {
            0.0
        };
        let gap = if row.bump_stop_gap.is_finite() {
            row.bump_stop_gap
        } else {
            0.05
        };
        let mr0 = if row.motion_ratio.is_finite() && row.motion_ratio.abs() > 1e-6 {
            row.motion_ratio.abs()
        } else {
            design_ratio
        };
        let compression = if coil_length.is_finite() {
            scalar::js_max(0.0, (row.length0 - coil_length) / mr0)
        } else {
            scalar::js_max(0.0, design_y - corner_rel_y)
        };
        let remaining_gap = gap - compression;
        let mut bump_force = 0.0;
        if remaining_gap < 0.0 {
            let penetration = -remaining_gap;
            let pen_dot = -length_dot / mr0;
            let penetration_ratio = penetration / (penetration + SIM_BUMP_REF);
            let elastic = SIM_BUMP_STIFFNESS * penetration * penetration_ratio;
            let viscous = SIM_BUMP_DAMPING * penetration_ratio * pen_dot;
            bump_force = scalar::js_max(0.0, elastic + viscous) * (mr_inst / mr0);
        }
        slot.corner_rel_y = corner_rel_y;
        slot.remaining_gap_mm = remaining_gap * 1000.0;
        slot.raw_force = spring_force + damping_force + bump_force;
        slot.force = 0.0;
        slot.arb_force = 0.0;
        slot.contact = contact;
        slot.slip_velocity = [
            contact_velocity.x + k_xs[index] * yc_dot,
            contact_velocity.z + k_zs[index] * yc_dot,
        ];
    }
    let k_arb_f = scalar::js_max(0.0, setup.arb_rate_f);
    let k_arb_r = scalar::js_max(0.0, setup.arb_rate_r);
    let df = thetas[0] - thetas[1];
    let dr = thetas[2] - thetas[3];
    scratch.ev.corners[0].arb_force = -k_arb_f * df * s_thetas[0];
    scratch.ev.corners[1].arb_force = k_arb_f * df * s_thetas[1];
    scratch.ev.corners[2].arb_force = -k_arb_r * dr * s_thetas[2];
    scratch.ev.corners[3].arb_force = k_arb_r * dr * s_thetas[3];
    let mut f_inboard = [0.0; 4];
    for (i, slot) in f_inboard.iter_mut().enumerate() {
        scratch.ev.corners[i].raw_force += scratch.ev.corners[i].arb_force;
        *slot = scratch.ev.corners[i].raw_force;
    }
    let aero_result = aero::evaluate(Some(&scratch.aero), body_point, q, cg, velocity);
    scratch.latest_aero = aero_result;
    if aero_result.downforce_n > 0.0 {
        apply_force(
            aero_result.cop_road,
            aero_result.downforce_road,
            cg,
            &mut force,
            &mut aero_moment,
        );
    }
    if aero_result.drag_n > 0.0 {
        apply_force(cg, aero_result.drag_road, cg, &mut force, &mut aero_moment);
    }

    let mut body_fwd_x = 1.0 - 2.0 * (q.z * q.z + q.y * q.y);
    let mut body_fwd_z = 2.0 * (q.x * q.z - q.w * q.y);
    let body_fwd_len = scalar::js_hypot2(body_fwd_x, body_fwd_z);
    if body_fwd_len > 1e-9 {
        body_fwd_x /= body_fwd_len;
        body_fwd_z /= body_fwd_len;
    } else {
        body_fwd_x = 1.0;
        body_fwd_z = 0.0;
    }
    let body_forward_speed = velocity.x * body_fwd_x + velocity.z * body_fwd_z;
    let planar_speed = scalar::js_hypot2(velocity.x, velocity.z);
    let driver_throttle = scalar::clamp(throttle, 0.0, 1.0);
    let torques = compute_torques(&TorqueParams {
        max_drive_torque: vehicle.max_drive_torque,
        max_brake_torque: vehicle.max_brake_torque,
        brake_bias: setup.brake_bias,
        throttle: driver_throttle,
        brake: 0.0,
        speed_hold: boundary.speed_hold,
        target_speed_ms: boundary.speed_kph / 3.6,
        planar_speed,
        body_forward_speed,
        trim_throttle: 0.0,
        rear_lateral_slip: scalar::js_max(scratch.sigma_y[2].abs(), scratch.sigma_y[3].abs()),
        wheel_radius,
        wheel_omega: scratch.wheel_omega,
    });
    let mut corner_points = [Vec3::zero(); 4];
    let mut corner_normals = [Vec3::zero(); 4];
    let mut corner_frictions = [Vec3::zero(); 4];
    for (index, corner) in scratch.ev.corners.iter_mut().enumerate() {
        let heading = wheel_heading(q, Some(corner.solved.wheel_quat));
        let (coupled_n, tire_result) = solve_coupled_corner_contact(&CoupledContactInput {
            f_inboard: f_inboard[index],
            k_x: k_xs[index],
            k_z: k_zs[index],
            k_phi: k_phis[index],
            drive_torque: torques.drive[index],
            brake_cap: 0.0,
            surface_grip: boundary.surface_grip,
            compound: setup.tire_compound,
            tire_width: if index < 2 { width_front } else { width_rear },
            v_patch_x: corner.slip_velocity[0],
            v_patch_z: corner.slip_velocity[1],
            fwd_x: heading.fwd_x,
            fwd_z: heading.fwd_z,
            right_x: heading.right_x,
            right_z: heading.right_z,
            wheel_omega: scratch.wheel_omega[index],
            wheel_radius,
            wheel_inertia: WHEEL_INERTIA[index],
            prev_kappa: scratch.kappa[index],
            prev_sigma_y: scratch.sigma_y[index],
            dt: SIM_DT,
            braking: false,
            driving: torques.throttle_eff > 0.05 && index >= 2,
            sin_gamma: corner.solved.sin_gamma,
        });
        corner.force = coupled_n;
        corner.tire = tire_result;
        corner_points[index] = corner.contact;
        corner_normals[index] = Vec3::new(0.0, corner.force, 0.0);
        corner_frictions[index] = Vec3::new(corner.tire.force_road_x, 0.0, corner.tire.force_road_z);
    }
    apply_corners_symmetric(
        corner_points,
        corner_normals,
        cg,
        &mut force,
        &mut normal_moment,
    );
    apply_corners_symmetric(
        corner_points,
        corner_frictions,
        cg,
        &mut force,
        &mut friction_moment,
    );
    let moment = Vec3::new(
        normal_moment.x + friction_moment.x + aero_moment.x,
        normal_moment.y + friction_moment.y + aero_moment.y,
        normal_moment.z + friction_moment.z + aero_moment.z,
    );
    scratch.ev.force = force;
    scratch.ev.moment = moment;
    scratch.ev.moment_normal = normal_moment;
    scratch.ev.moment_friction = friction_moment;
    scratch.ev.moment_aero = aero_moment;
    scratch.ev.aero = aero_result;
    scratch.ev.solver_ok = scratch.ev.corners.iter().all(|corner| corner.solved.ok);
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn evaluate_candidate(
    scratch: &mut Scratch<'_>,
    v0: Scalar,
    r0: Scalar,
    z: [Scalar; 6],
    is_corner: bool,
) -> EvalPack {
    let mut out = EvalPack::empty();
    evaluate_candidate_into(scratch, v0, r0, z, is_corner, &mut out);
    out
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn evaluate_candidate_into(
    scratch: &mut Scratch<'_>,
    v0: Scalar,
    r0: Scalar,
    z: [Scalar; 6],
    is_corner: bool,
    out: &mut EvalPack,
) {
    let reference = scratch.reference;
    let input = &reference.input;
    let vehicle = &input.vehicle;
    let setup = &input.setup;
    let boundary = &input.boundary;
    let mass = reference.mass;
    let inertia = reference.inertia;
    let wheel_radius = if reference.dims.r > 0.05 {
        reference.dims.r
    } else {
        0.355
    };
    let width_front = if reference.dims.w_f > 0.1 {
        reference.dims.w_f
    } else {
        0.280
    };
    let width_rear = if reference.dims.w_r > 0.1 {
        reference.dims.w_r
    } else {
        0.375
    };
    let mu_surface = if boundary.surface_grip.is_finite() {
        boundary.surface_grip
    } else {
        DEFAULT_SURFACE_GRIP
    };
    let compound = compound_spec(setup.tire_compound);
    let max_drive_torque = if vehicle.max_drive_torque.is_finite() {
        vehicle.max_drive_torque
    } else {
        4200.0
    };
    let h = z[0];
    let pitch = z[1];
    let roll = z[2];
    let beta = if is_corner { z[3] } else { 0.0 };
    let rack_shift = if is_corner { z[4] } else { 0.0 };
    let throttle = z[5];
    let q = quaternion_from_euler(pitch, roll);
    let design_point = Vec3::new(0.0, h, 0.0);
    let cg = design_point.add(rotate(q, reference.cg_body));
    let body_point = cg.sub(rotate(q, reference.cg_body));
    let vx = v0 * scalar::cos(beta);
    let vz = v0 * scalar::sin(beta);
    let velocity = Vec3::new(vx, 0.0, vz);
    let omega_body = rotate(q.conjugate(), Vec3::new(0.0, r0, 0.0));
    let nominal_omega = v0 / wheel_radius;
    scratch.wheel_omega = [nominal_omega; 4];
    scratch.kappa = [0.0; 4];
    scratch.sigma_y = [0.0; 4];
    evaluate_dynamic_into(
        scratch,
        body_point,
        cg,
        q,
        velocity,
        omega_body,
        rack_shift,
        scalar::clamp(throttle, 0.0, 1.0),
    );
    let mut v_longs = [0.0; 4];
    let mut sigma_ys = [0.0; 4];
    let mut sigma_y_effs = [0.0; 4];
    let mut f_maxs = [0.0; 4];
    let mut cy_effs = [0.0; 4];
    let mut normals = [0.0; 4];
    let mut kappas = [0.0; 4];
    let mut omegas = [nominal_omega; 4];
    let throttle_eff = scalar::clamp(throttle, 0.0, 1.0);
    let mut rear_traction_saturated = false;
    for outer_pass in 0..6 {
        let prev_normals = normals;
        let prev_omegas = omegas;
        for (index, corner) in scratch.ev.corners.iter().enumerate() {
            let width = if index < 2 { width_front } else { width_rear };
            let sin_gamma = corner.solved.sin_gamma;
            normals[index] = corner.force;
            f_maxs[index] = peak_force_with_camber(
                corner.force,
                mu_surface,
                setup.tire_compound,
                width,
                sin_gamma,
            );
            cy_effs[index] = effective_cy(corner.force, setup.tire_compound, width);
            if outer_pass == 0 {
                let heading = wheel_heading(q, Some(corner.solved.wheel_quat));
                let v_long = corner.slip_velocity[0] * heading.fwd_x
                    + corner.slip_velocity[1] * heading.fwd_z;
                let v_lat = corner.slip_velocity[0] * heading.right_x
                    + corner.slip_velocity[1] * heading.right_z;
                v_longs[index] = v_long;
                sigma_ys[index] =
                    scalar::clamp(-v_lat / scalar::js_max(v_long.abs(), TIRE_V_EPS), -2.5, 2.5);
                sigma_y_effs[index] = sigma_ys[index]
                    + camber_slip_offset_at_speed(sin_gamma, v_long, v_long);
                omegas[index] = v_long / wheel_radius;
            } else {
                sigma_y_effs[index] = sigma_ys[index]
                    + camber_slip_offset_at_speed(
                        sin_gamma,
                        v_longs[index],
                        omegas[index] * wheel_radius,
                    );
            }
        }
        for index in 0..2 {
            for _ in 0..2 {
                let rolling = DRIVELINE_ROLL_RESIST
                    * normals[index]
                    * wheel_radius
                    * scalar::tanh(omegas[index] / 0.5);
                let fx_target = -(rolling + DRIVELINE_SPIN_DAMP * omegas[index]) / wheel_radius;
                let inverse = invert_tire_kappa(
                    fx_target,
                    f_maxs[index],
                    compound.cx,
                    cy_effs[index],
                    sigma_y_effs[index],
                );
                kappas[index] = inverse.kappa;
                omegas[index] = omega_from_kappa(v_longs[index], kappas[index], wheel_radius);
            }
        }
        for _ in 0..4 {
            let rear_average = scalar::js_max(0.0, 0.5 * (omegas[2] + omegas[3]));
            let power_factor = if rear_average > DRIVELINE_POWER_KNEE_RAD {
                DRIVELINE_POWER_KNEE_RAD / rear_average
            } else {
                1.0
            };
            let drive_total = throttle_eff * max_drive_torque * power_factor;
            let delta_omega = omegas[3] - omegas[2];
            let excess = if delta_omega.abs() > DRIVELINE_LSD_DEADBAND_RAD {
                sign(delta_omega) * (delta_omega.abs() - DRIVELINE_LSD_DEADBAND_RAD)
            } else {
                0.0
            };
            let lsd_cap = DRIVELINE_LSD_MAX_SHARE * drive_total;
            let lsd_bias = if drive_total > 0.0 {
                scalar::clamp(DRIVELINE_LSD_VISCOUS * excess, -lsd_cap, lsd_cap)
            } else {
                0.0
            };
            rear_traction_saturated = false;
            for index in 2..4 {
                let drive = if index == 2 {
                    0.5 * drive_total + lsd_bias
                } else {
                    0.5 * drive_total - lsd_bias
                };
                let rolling = DRIVELINE_ROLL_RESIST
                    * normals[index]
                    * wheel_radius
                    * scalar::tanh(omegas[index] / 0.5);
                let fx_target =
                    (drive - rolling - DRIVELINE_SPIN_DAMP * omegas[index]) / wheel_radius;
                let inverse = invert_tire_kappa(
                    fx_target,
                    f_maxs[index],
                    compound.cx,
                    cy_effs[index],
                    sigma_y_effs[index],
                );
                if inverse.saturated {
                    rear_traction_saturated = true;
                }
                kappas[index] = inverse.kappa;
                omegas[index] = omega_from_kappa(v_longs[index], kappas[index], wheel_radius);
            }
        }
        scratch.wheel_omega = omegas;
        scratch.kappa = kappas;
        scratch.sigma_y = sigma_ys;
        evaluate_dynamic_into(
            scratch,
            body_point,
            cg,
            q,
            velocity,
            omega_body,
            rack_shift,
            throttle_eff,
        );
        if outer_pass >= 1 {
            let mut max_dn = 0.0;
            let mut max_dw = 0.0;
            for i in 0..4 {
                max_dn = scalar::js_max(max_dn, (scratch.ev.corners[i].force - prev_normals[i]).abs());
                max_dw = scalar::js_max(max_dw, (omegas[i] - prev_omegas[i]).abs());
            }
            if max_dn < 1e-8 && max_dw < 1e-9 {
                break;
            }
        }
    }
    let a_req_x = r0 * vz;
    let a_req_z = -r0 * vx;
    let inertia_moment = Vec3::new(
        inertia.ixx * omega_body.x,
        inertia.iyy * omega_body.y,
        inertia.izz * omega_body.z,
    );
    let gyro_road = rotate(q, omega_body.cross(inertia_moment));
    let mut res6 = [
        scratch.ev.force.x - mass * a_req_x,
        scratch.ev.force.y,
        scratch.ev.force.z - mass * a_req_z,
        scratch.ev.moment.x - gyro_road.x,
        scratch.ev.moment.y - gyro_road.y,
        scratch.ev.moment.z - gyro_road.z,
    ];
    if throttle > 1.0 {
        let rear_average = scalar::js_max(1.0, 0.5 * (omegas[2] + omegas[3]));
        let power_factor = if rear_average > DRIVELINE_POWER_KNEE_RAD {
            DRIVELINE_POWER_KNEE_RAD / rear_average
        } else {
            1.0
        };
        res6[0] += ((throttle - 1.0) * max_drive_torque * power_factor) / wheel_radius;
    } else if throttle < 0.0 {
        res6[0] += (throttle * max_drive_torque) / wheel_radius;
    }
    let _ = cg;
    let corners = &scratch.ev.corners;
    for (i, corner) in corners.iter().enumerate() {
        out.corner_rel_y[i] = corner.corner_rel_y;
        out.remaining_gap_mm[i] = corner.remaining_gap_mm;
        out.corner_force[i] = corner.force;
        out.tire_usage[i] = corner.tire.usage;
        out.tire_alpha_deg[i] = corner.tire.alpha_deg;
    }
    out.front_steer_rad = if corners[0].solved.ok && corners[1].solved.ok {
        0.5 * (wheel_steer(corners[0].solved.wheel_quat)
            + wheel_steer(corners[1].solved.wheel_quat))
    } else {
        0.0
    };
    out.solver_ok = scratch.ev.solver_ok;
    out.res6 = res6;
    out.omegas = omegas;
    out.kappas = kappas;
    out.sigma_ys = sigma_ys;
    out.rear_traction_saturated = rear_traction_saturated;
}

fn residual_norm(values: &[Scalar]) -> Scalar {
    let mut result = 0.0;
    for value in values {
        if !value.is_finite() {
            return Scalar::INFINITY;
        }
        result = scalar::js_max(result, value.abs());
    }
    result
}

#[derive(Clone, Copy, Debug)]
struct CruiseSolution {
    z: [Scalar; 6],
    eval_pack: EvalPack,
    residual: Scalar,
    iterations: u32,
    base_converged: bool,
    converged: bool,
    power_limited: bool,
    solver_failed: bool,
    rear_traction_saturated: bool,
}

struct NewtonTrimSpec {
    n: usize,
    r0: Scalar,
    solve_beta: bool,
    norm_tol: Scalar,
    max_iter: usize,
    active: [usize; 6],
    res_idx: [usize; 6],
    eps: [Scalar; 6],
    max_step: [Scalar; 6],
    clamp_min: [Scalar; 6],
    clamp_max: [Scalar; 6],
}

#[inline(never)]
fn damped_newton_trim(
    scratch: &mut Scratch<'_>,
    v0: Scalar,
    mut z: [Scalar; 6],
    spec: &NewtonTrimSpec,
) -> ([Scalar; 6], EvalPack, Scalar, u32) {
    let n = spec.n;
    let mut current = evaluate_candidate(scratch, v0, spec.r0, z, spec.solve_beta);
    let mut candidate = EvalPack::empty();
    let mut residual = [0.0; 6];
    for (row, slot) in residual.iter_mut().enumerate().take(n) {
        *slot = current.res6[spec.res_idx[row]];
    }
    let mut norm = residual_norm(&residual[..n]);
    let mut iterations = 0u32;
    for iter in 0..spec.max_iter {
        if norm < spec.norm_tol {
            break;
        }
        iterations = iter as u32 + 1;
        let mut augmented = [[0.0; 6]; 6];
        let mut right = [0.0; 6];
        for row in 0..n {
            right[row] = -residual[row];
        }
        let base_seeds = scratch.seeds;
        let mut candidate_minus = EvalPack::empty();
        for (column, (&active_idx, &eps)) in spec.active.iter().zip(&spec.eps).enumerate().take(n) {
            let is_odd = matches!(active_idx, 2..=4);
            let mut perturbed_plus = z;
            perturbed_plus[active_idx] += eps;
            scratch.seeds = base_seeds;
            evaluate_candidate_into(
                scratch,
                v0,
                spec.r0,
                perturbed_plus,
                spec.solve_beta,
                &mut candidate,
            );
            if is_odd {
                let mut perturbed_minus = z;
                perturbed_minus[active_idx] -= eps;
                scratch.seeds = base_seeds;
                evaluate_candidate_into(
                    scratch,
                    v0,
                    spec.r0,
                    perturbed_minus,
                    spec.solve_beta,
                    &mut candidate_minus,
                );
                let denom = 2.0 * eps;
                for (aug_row, &ri) in augmented.iter_mut().zip(&spec.res_idx).take(n) {
                    aug_row[column] = (candidate.res6[ri] - candidate_minus.res6[ri]) / denom;
                }
            } else {
                for ((aug_row, &ri), &res_val) in
                    augmented.iter_mut().zip(&spec.res_idx).zip(&residual).take(n)
                {
                    aug_row[column] = (candidate.res6[ri] - res_val) / eps;
                }
            }
        }
        scratch.seeds = base_seeds;
        if !solve_linear_n(n, &mut augmented, &mut right) {
            break;
        }
        let mut step_scale = 1.0;
        for (column, &rhs) in right.iter().enumerate().take(n) {
            if rhs.abs() > spec.max_step[column] {
                step_scale = scalar::js_min(step_scale, spec.max_step[column] / rhs.abs());
            }
        }
        let mut accepted = false;
        for line_search in 0..6 {
            let alpha = step_scale * scalar::pow(0.5, line_search as Scalar);
            let mut trial_z = z;
            for (column, &rhs) in right.iter().enumerate().take(n) {
                let idx = spec.active[column];
                trial_z[idx] = scalar::clamp(
                    trial_z[idx] + alpha * rhs,
                    spec.clamp_min[column],
                    spec.clamp_max[column],
                );
            }
            evaluate_candidate_into(scratch, v0, spec.r0, trial_z, spec.solve_beta, &mut candidate);
            let mut trial_residual = [0.0; 6];
            for (row, slot) in trial_residual.iter_mut().enumerate().take(n) {
                *slot = candidate.res6[spec.res_idx[row]];
            }
            let trial_norm = residual_norm(&trial_residual[..n]);
            if trial_norm < norm {
                z = trial_z;
                current = candidate;
                residual = trial_residual;
                norm = trial_norm;
                accepted = true;
                break;
            }
        }
        if !accepted {
            break;
        }
    }
    (z, current, norm, iterations)
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn solve_cruise(
    scratch: &mut Scratch<'_>,
    v0: Scalar,
    initial: Option<[Scalar; 6]>,
    max_iter: usize,
) -> CruiseSolution {
    let reference = scratch.reference;
    let mut z = initial.unwrap_or([
        reference.heave,
        reference.pitch,
        reference.roll,
        0.0,
        0.0,
        0.2,
    ]);
    z[3] = 0.0;
    z[4] = 0.0;
    let aero = &reference.aero;
    let est_drag = if aero.enabled {
        0.5 * aero.rho * aero.cd_a * v0 * v0
    } else {
        0.0
    };
    let est_down = if aero.enabled {
        0.5 * aero.rho * aero.cl_a * v0 * v0
    } else {
        0.0
    };
    let est_rolling = DRIVELINE_ROLL_RESIST * (reference.total_weight + est_down);
    let wheel_radius = if reference.dims.r > 0.05 {
        reference.dims.r
    } else {
        0.355
    };
    let nominal_omega = v0 / wheel_radius;
    let power_factor = if nominal_omega > DRIVELINE_POWER_KNEE_RAD {
        DRIVELINE_POWER_KNEE_RAD / nominal_omega
    } else {
        1.0
    };
    let max_drive = if reference.input.vehicle.max_drive_torque.is_finite() {
        reference.input.vehicle.max_drive_torque
    } else {
        4200.0
    };
    if initial.is_none() {
        z[5] = scalar::clamp(
            ((est_drag + est_rolling) * wheel_radius)
                / scalar::js_max(max_drive * power_factor, 1.0),
            0.01,
            0.99,
        );
        let heave_stiffness = if reference.stiffness.heave > 1000.0 {
            reference.stiffness.heave
        } else {
            600000.0
        };
        z[0] = reference.heave - est_down / heave_stiffness;
    }
    let spec = NewtonTrimSpec {
        n: 4,
        r0: 0.0,
        solve_beta: false,
        norm_tol: 1e-5,
        max_iter,
        active: [0, 1, 2, 5, 0, 0],
        res_idx: [0, 1, 3, 5, 0, 0],
        eps: [1e-5, 1e-5, 1e-5, 1e-4, 0.0, 0.0],
        max_step: [0.018, 0.02, 0.02, 0.30, 0.0, 0.0],
        clamp_min: [-0.12, -0.18, -0.18, -0.2, 0.0, 0.0],
        clamp_max: [0.12, 0.18, 0.18, 1.8, 0.0, 0.0],
    };
    let (z, current, norm, iterations) = damped_newton_trim(scratch, v0, z, &spec);
    let power_limited = z[5] > 1.0005;
    let solver_failed = !current.solver_ok;
    let base_converged =
        norm < 0.5 && !power_limited && !current.rear_traction_saturated && !solver_failed;
    let full_residual = residual_norm(&current.res6);
    CruiseSolution {
        z,
        eval_pack: current,
        residual: full_residual,
        iterations,
        base_converged,
        converged: base_converged && full_residual < 0.5,
        power_limited,
        solver_failed,
        rear_traction_saturated: current.rear_traction_saturated,
    }
}

#[derive(Clone, Copy, Debug)]
struct CornerSolution {
    z: [Scalar; 6],
    eval_pack: EvalPack,
    residual: Scalar,
    iterations: u32,
    steer_deg: Scalar,
    #[allow(dead_code)]
    max_usage: Scalar,
    #[allow(dead_code)]
    min_load: Scalar,
    power_limited: bool,
    steer_limited: bool,
    #[allow(dead_code)]
    grip_limited: bool,
    feasible: bool,
}

impl CornerSolution {
    fn from_cruise(cruise: &CruiseSolution) -> Self {
        Self {
            z: cruise.z,
            eval_pack: cruise.eval_pack,
            residual: cruise.residual,
            iterations: cruise.iterations,
            steer_deg: 0.0,
            max_usage: 0.0,
            min_load: Scalar::INFINITY,
            power_limited: false,
            steer_limited: false,
            grip_limited: false,
            feasible: true,
        }
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn solve_corner_point(
    scratch: &mut Scratch<'_>,
    v0: Scalar,
    lat_g: Scalar,
    warm: [Scalar; 6],
    max_iter: usize,
) -> CornerSolution {
    let r0 = -(lat_g * GRAVITY) / v0;
    let z = warm;
    let spec = NewtonTrimSpec {
        n: 6,
        r0,
        solve_beta: true,
        norm_tol: 1e-4,
        max_iter,
        active: [0, 1, 2, 3, 4, 5],
        res_idx: [0, 1, 2, 3, 4, 5],
        eps: [1e-5, 1e-5, 1e-5, 1e-5, 1e-5, 1e-4],
        max_step: [0.015, 0.02, 0.03, 0.04, 0.006, 0.25],
        clamp_min: [-0.12, -0.18, -0.22, -0.35, -TRIM_MAX_RACK_M, -0.1],
        clamp_max: [0.12, 0.18, 0.22, 0.35, TRIM_MAX_RACK_M, 1.6],
    };
    let (z, current, norm, iterations) = damped_newton_trim(scratch, v0, z, &spec);
    let steer_deg = current.front_steer_rad * RAD;
    let mut max_usage = 0.0;
    let mut min_load = Scalar::INFINITY;
    for i in 0..4 {
        if current.corner_force[i] < min_load {
            min_load = current.corner_force[i];
        }
        if current.tire_usage[i] > max_usage {
            max_usage = current.tire_usage[i];
        }
    }
    let power_limited = z[5] > 1.0005;
    let steer_limited = steer_deg.abs() > 17.95 || z[4].abs() >= TRIM_MAX_RACK_M - 1e-4;
    let grip_limited = max_usage >= TRIM_MAX_USAGE || current.rear_traction_saturated;
    CornerSolution {
        z,
        eval_pack: current,
        residual: norm,
        iterations,
        steer_deg,
        max_usage,
        min_load,
        power_limited,
        steer_limited,
        grip_limited,
        feasible: norm < 2.0
            && !power_limited
            && !steer_limited
            && !grip_limited
            && current.solver_ok
            && min_load > 1.0,
    }
}

#[derive(Clone, Copy)]
struct Failure {
    reason: TrimReason,
    axle: Option<Axle>,
    label: TrimLabel,
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn classify_cruise_failure(solution: &CruiseSolution) -> Failure {
    if solution.power_limited {
        Failure {
            reason: TrimReason::Power,
            axle: Some(Axle::Rear),
            label: TrimLabel::from_static("超出后轴动力极速上限"),
        }
    } else if solution.rear_traction_saturated {
        Failure {
            reason: TrimReason::Traction,
            axle: Some(Axle::Rear),
            label: TrimLabel::from_static("超出后轮驱动附着上限"),
        }
    } else if solution.solver_failed {
        let lifted = solution
            .eval_pack
            .corner_force
            .iter()
            .any(|&force| force <= 1.0);
        Failure {
            reason: if lifted {
                TrimReason::Lift
            } else {
                TrimReason::Residual
            },
            axle: None,
            label: if lifted {
                TrimLabel::from_static("高速巡航出现车轮卸载离地")
            } else {
                TrimLabel::from_static("悬架机构触底或几何未收敛")
            },
        }
    } else {
        Failure {
            reason: TrimReason::Residual,
            axle: None,
            label: TrimLabel::from_static("巡航六分量残差未收敛"),
        }
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn classify_corner_limit(solution: &CornerSolution) -> Failure {
    if solution.power_limited {
        return Failure {
            reason: TrimReason::Power,
            axle: Some(Axle::Rear),
            label: TrimLabel::from_static("动力上限（后轴推力不足）"),
        };
    }
    if solution.steer_limited {
        return Failure {
            reason: TrimReason::Steer,
            axle: Some(Axle::Front),
            label: TrimLabel::from_static("转向满舵（前轴极限）"),
        };
    }
    let ep = &solution.eval_pack;
    let front_usage = 0.5 * (ep.tire_usage[0] + ep.tire_usage[1]);
    let rear_usage = 0.5 * (ep.tire_usage[2] + ep.tire_usage[3]);
    let front_alpha = 0.5 * (ep.tire_alpha_deg[0].abs() + ep.tire_alpha_deg[1].abs());
    let rear_alpha = 0.5 * (ep.tire_alpha_deg[2].abs() + ep.tire_alpha_deg[3].abs());
    if solution.eval_pack.rear_traction_saturated
        || rear_usage > front_usage + 0.015
        || (rear_usage >= front_usage - 0.01 && rear_alpha > front_alpha + 0.35)
    {
        Failure {
            reason: TrimReason::Grip,
            axle: Some(Axle::Rear),
            label: TrimLabel::from_static("甩尾饱和（后轴先达抓地极限）"),
        }
    } else {
        Failure {
            reason: TrimReason::Grip,
            axle: Some(Axle::Front),
            label: TrimLabel::from_static("推头饱和（前轴先达抓地极限）"),
        }
    }
}

#[allow(clippy::too_many_arguments)]
#[cfg_attr(target_arch = "wasm32", inline(never))]
fn pack_result(
    classification: MotionClassification,
    aero: aero::AeroResult,
    speed_kph: Scalar,
    target_lat_g: Scalar,
    achieved_lat_g: Scalar,
    max_lat_g: Scalar,
    feasible: bool,
    failure: Option<&Failure>,
    solution: &CornerSolution,
) -> TrimResult {
    let z = solution.z;
    let ep = &solution.eval_pack;
    let front =
        DESIGN_RIDE_HEIGHT_F + 0.5 * (ep.corner_rel_y[0] + ep.corner_rel_y[1]) * 1000.0;
    let rear =
        DESIGN_RIDE_HEIGHT_R + 0.5 * (ep.corner_rel_y[2] + ep.corner_rel_y[3]) * 1000.0;
    let bottomed =
        ep.remaining_gap_mm.iter().any(|&gap| gap <= 0.0) || front <= 0.0 || rear <= 0.0;
    let v0 = speed_kph / 3.6;
    let yaw_rate = if achieved_lat_g.abs() > 1e-6 && v0 > 0.1 {
        -(achieved_lat_g * GRAVITY) / v0
    } else {
        0.0
    };
    let corner_radius_m = if achieved_lat_g.abs() > STRAIGHT_LINE_LAT_G_EPS && v0 > 0.1 {
        (v0 * v0) / (achieved_lat_g * GRAVITY).abs()
    } else {
        0.0
    };
    let mut limit_label = if feasible {
        TrimLabel::from_static("稳态配平正常")
    } else {
        failure.map_or_else(
            || TrimLabel::from_static("超出稳态包线"),
            |failure| failure.label,
        )
    };
    if !feasible && max_lat_g > 0.0 {
        let base = limit_label;
        limit_label = build_label(|output| {
            output.push_str(base.as_str())
                && output.push_str(" · 极限 ")
                && write_js_fixed(output, max_lat_g, 2)
                && output.push_str(" G")
        });
    }
    TrimResult {
        classification,
        feasible,
        reason: if feasible {
            None
        } else {
            Some(failure.map_or(TrimReason::Grip, |f| f.reason))
        },
        limit_axle: if feasible {
            None
        } else {
            failure.and_then(|f| f.axle)
        },
        limit_label,
        speed_kph,
        target_lat_g,
        achieved_lat_g,
        max_lat_g,
        corner_radius_m,
        u0: TrimControl {
            steer_deg: solution.steer_deg,
            throttle: scalar::clamp(z[5], 0.0, 1.0),
            brake: 0.0,
            rack_shift: z[4],
        },
        x0: TrimState {
            heave: z[0],
            pitch: z[1],
            roll: z[2],
            beta_rad: z[3],
            beta_deg: z[3] * RAD,
            yaw_rate,
            wheel_omega: solution.eval_pack.omegas,
            kappa: solution.eval_pack.kappas,
            sigma_y: solution.eval_pack.sigma_ys,
        },
        aero: TrimAero {
            downforce_n: aero.downforce_n,
            drag_n: aero.drag_n,
            downforce_front_eq_n: aero.downforce_front_eq_n,
            downforce_rear_eq_n: aero.downforce_rear_eq_n,
            x_co_p: aero.x_cop,
        },
        ride_height_mm: Pair { front, rear },
        bottomed,
        residual: solution.residual,
        iterations: solution.iterations,
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn static_result(reference: &StaticReference) -> TrimResult {
    TrimResult {
        classification: MotionClassification::Static,
        feasible: true,
        reason: None,
        limit_axle: None,
        limit_label: TrimLabel::from_static("静止平衡"),
        speed_kph: 0.0,
        target_lat_g: 0.0,
        achieved_lat_g: 0.0,
        max_lat_g: 0.0,
        corner_radius_m: 0.0,
        u0: TrimControl::default(),
        x0: TrimState {
            heave: reference.heave,
            pitch: reference.pitch,
            roll: reference.roll,
            ..TrimState::default()
        },
        aero: TrimAero {
            x_co_p: reference.aero.x_cop,
            ..TrimAero::default()
        },
        ride_height_mm: reference.ride_height_static_mm,
        bottomed: false,
        residual: reference
            .force_error
            .max(reference.moment_x_error)
            .max(reference.moment_z_error),
        iterations: 0,
    }
}

#[must_use]
pub fn evaluate_residual(
    input: &TrimInput<'_>,
    v0: Scalar,
    r0: Scalar,
    z: [Scalar; 6],
    is_corner: bool,
) -> [Scalar; 6] {
    let owned;
    let reference = if let Some(reference) = input.reference {
        reference
    } else {
        owned = compute_static(input.input);
        &owned
    };
    let mut scratch = Scratch::new(reference);
    evaluate_candidate(&mut scratch, v0, r0, z, is_corner).res6
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn unassembled_trim_result(reference: &StaticReference) -> TrimResult {
    let boundary = reference.input.boundary.normalized();
    let speed_kph = if boundary.speed_kph.is_finite() {
        scalar::js_max(0.0, boundary.speed_kph)
    } else {
        0.0
    };
    let target_lat_g = if boundary.target_lat_g.is_finite() {
        boundary.target_lat_g
    } else {
        0.0
    };
    TrimResult {
        classification: boundary.classification(),
        feasible: false,
        reason: Some(TrimReason::Unsupported),
        limit_axle: None,
        limit_label: TrimLabel::from_static("悬架几何不可装配"),
        speed_kph,
        target_lat_g,
        achieved_lat_g: 0.0,
        max_lat_g: 0.0,
        corner_radius_m: 0.0,
        u0: TrimControl::default(),
        x0: TrimState::default(),
        aero: TrimAero::default(),
        ride_height_mm: Pair {
            front: 0.0,
            rear: 0.0,
        },
        bottomed: false,
        residual: Scalar::INFINITY,
        iterations: 0,
    }
}

#[must_use]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn evaluate_trim_envelope_warm(
    reference: &StaticReference,
    warm: Option<&TrimWarmStart>,
) -> (TrimResult, Option<TrimWarmStart>) {
    if !reference.assembly_ok {
        return (unassembled_trim_result(reference), None);
    }
    let boundary = reference.input.boundary.normalized();
    let speed_kph = if boundary.speed_kph.is_finite() {
        scalar::js_max(0.0, boundary.speed_kph)
    } else {
        0.0
    };
    let v0 = speed_kph / 3.6;
    if speed_kph <= EFFECTIVE_ZERO_SPEED_KPH {
        return (static_result(reference), None);
    }
    let target_lat_g = if boundary.target_lat_g.is_finite()
        && boundary.target_lat_g.abs() > STRAIGHT_LINE_LAT_G_EPS
    {
        boundary.target_lat_g
    } else {
        0.0
    };
    let is_straight = target_lat_g.abs() <= STRAIGHT_LINE_LAT_G_EPS;
    let unsupported = (boundary.slope_deg.is_finite() && boundary.slope_deg.abs() > 1e-9)
        || (boundary.bank_deg.is_finite() && boundary.bank_deg.abs() > 1e-9)
        || (is_straight
            && reference.input.setup.cg_lateral.is_finite()
            && reference.input.setup.cg_lateral.abs() > 1e-9);
    if unsupported {
        let res = compute_trim(&TrimInput::new(&reference.input).with_reference(reference));
        return (res, None);
    }
    if let Some(ws) = warm {
        let mut scratch = Scratch::new(reference);
        scratch.wheel_omega = ws.wheel_omega;
        scratch.kappa = ws.kappa;
        scratch.sigma_y = ws.sigma_y;
        scratch.seeds = ws.corner_seed;
        if is_straight {
            let cruise = solve_cruise(&mut scratch, v0, Some(ws.z), 12);
            if cruise.converged {
                let next_ws = TrimWarmStart {
                    z: cruise.z,
                    wheel_omega: cruise.eval_pack.omegas,
                    kappa: cruise.eval_pack.kappas,
                    sigma_y: cruise.eval_pack.sigma_ys,
                    corner_seed: scratch.seeds,
                };
                return (
                    pack_result(
                        MotionClassification::Cruise,
                        scratch.latest_aero,
                        speed_kph,
                        0.0,
                        0.0,
                        0.0,
                        true,
                        None,
                        &CornerSolution::from_cruise(&cruise),
                    ),
                    Some(next_ws),
                );
            }
        } else {
            let sol = solve_corner_point(&mut scratch, v0, target_lat_g, ws.z, 12);
            if sol.feasible {
                let next_ws = TrimWarmStart {
                    z: sol.z,
                    wheel_omega: sol.eval_pack.omegas,
                    kappa: sol.eval_pack.kappas,
                    sigma_y: sol.eval_pack.sigma_ys,
                    corner_seed: scratch.seeds,
                };
                return (
                    pack_result(
                        MotionClassification::Corner,
                        scratch.latest_aero,
                        speed_kph,
                        target_lat_g,
                        target_lat_g,
                        target_lat_g.abs(),
                        true,
                        None,
                        &sol,
                    ),
                    Some(next_ws),
                );
            }
        }
    }
    let res = compute_trim(&TrimInput::new(&reference.input).with_reference(reference).with_max_iter(16));
    let next_ws = if res.feasible {
        Some(TrimWarmStart {
            z: [
                res.x0.heave,
                res.x0.pitch,
                res.x0.roll,
                res.x0.beta_rad,
                res.u0.rack_shift,
                res.u0.throttle,
            ],
            wheel_omega: res.x0.wheel_omega,
            kappa: res.x0.kappa,
            sigma_y: res.x0.sigma_y,
            corner_seed: [None; 4],
        })
    } else {
        None
    };
    (res, next_ws)
}

#[must_use]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn compute_trim(input: &TrimInput<'_>) -> TrimResult {
    let owned;
    let reference = if let Some(reference) = input.reference {
        reference
    } else {
        owned = compute_static(input.input);
        &owned
    };
    if !reference.assembly_ok {
        return unassembled_trim_result(reference);
    }
    let boundary = reference.input.boundary.normalized();
    let setup = &reference.input.setup;
    let speed_kph = if boundary.speed_kph.is_finite() {
        scalar::js_max(0.0, boundary.speed_kph)
    } else {
        0.0
    };
    let v0 = speed_kph / 3.6;
    if speed_kph <= EFFECTIVE_ZERO_SPEED_KPH {
        return static_result(reference);
    }
    let max_iter = if input.max_iter == 0 {
        16
    } else {
        input.max_iter
    };
    let mut scratch = Scratch::new(reference);
    let cruise = solve_cruise(&mut scratch, v0, None, max_iter);
    let target_lat_g = if boundary.target_lat_g.is_finite()
        && boundary.target_lat_g.abs() > STRAIGHT_LINE_LAT_G_EPS
    {
        boundary.target_lat_g
    } else {
        0.0
    };
    let is_straight = target_lat_g.abs() <= STRAIGHT_LINE_LAT_G_EPS;
    let unsupported = (boundary.slope_deg.is_finite() && boundary.slope_deg.abs() > 1e-9)
        || (boundary.bank_deg.is_finite() && boundary.bank_deg.abs() > 1e-9)
        || (is_straight && setup.cg_lateral.is_finite() && setup.cg_lateral.abs() > 1e-9);
    if unsupported {
        let solution = CornerSolution::from_cruise(&cruise);
        return pack_result(
            if is_straight {
                MotionClassification::Cruise
            } else {
                MotionClassification::Corner
            },
            scratch.latest_aero,
            speed_kph,
            if is_straight { 0.0 } else { target_lat_g },
            0.0,
            0.0,
            false,
            Some(&Failure {
                reason: TrimReason::Unsupported,
                axle: None,
                label: build_label(|output| {
                    if !output.push_str(if is_straight {
                        "直道巡航仅支持零坡度、零横坡且横向质心居中的平路（"
                    } else {
                        "定弯稳态配平仅支持零坡度、零横坡的水平路面（"
                    }) {
                        return false;
                    }
                    let mut separator = "";
                    if boundary.slope_deg.is_finite() && boundary.slope_deg.abs() > 1e-9 {
                        if !output.push_str(separator)
                            || !output.push_str("坡度=")
                            || !write_js_fixed(output, boundary.slope_deg, 3)
                            || !output.push_str("°")
                        {
                            return false;
                        }
                        separator = "，";
                    }
                    if boundary.bank_deg.is_finite() && boundary.bank_deg.abs() > 1e-9 {
                        if !output.push_str(separator)
                            || !output.push_str("横坡=")
                            || !write_js_fixed(output, boundary.bank_deg, 3)
                            || !output.push_str("°")
                        {
                            return false;
                        }
                        separator = "，";
                    }
                    if is_straight
                        && setup.cg_lateral.is_finite()
                        && setup.cg_lateral.abs() > 1e-9
                        && (!output.push_str(separator)
                            || !output.push_str("横向质心偏移=")
                            || !write_js_fixed(output, setup.cg_lateral, 3)
                            || !output.push_str(" m"))
                    {
                        return false;
                    }
                    output.push_str("）")
                }),
            }),
            &solution,
        );
    }
    if (is_straight && !cruise.converged) || (!is_straight && !cruise.base_converged) {
        let failure = classify_cruise_failure(&cruise);
        let mut z = cruise.z;
        z[5] = scalar::clamp(z[5], 0.0, 1.0);
        let eval_pack = if is_straight || z[5] != cruise.z[5] {
            evaluate_candidate(&mut scratch, v0, 0.0, z, false)
        } else {
            cruise.eval_pack
        };
        let solution = CornerSolution {
            z,
            residual: residual_norm(&eval_pack.res6),
            eval_pack,
            ..CornerSolution::from_cruise(&cruise)
        };
        return pack_result(
            if is_straight {
                MotionClassification::Cruise
            } else {
                MotionClassification::Corner
            },
            scratch.latest_aero,
            speed_kph,
            if is_straight { 0.0 } else { target_lat_g },
            0.0,
            0.0,
            false,
            Some(&failure),
            &solution,
        );
    }
    if is_straight {
        return pack_result(
            MotionClassification::Cruise,
            scratch.latest_aero,
            speed_kph,
            0.0,
            0.0,
            0.0,
            true,
            None,
            &CornerSolution::from_cruise(&cruise),
        );
    }

    let direction = sign(target_lat_g);
    let target_abs = target_lat_g.abs();
    let step_g = 0.45;
    let mut last_ok_g = 0.0;
    let mut last_ok = CornerSolution::from_cruise(&cruise);
    let mut failed_g = None;
    let mut failed = CornerSolution::from_cruise(&cruise);
    let mut total_iterations = cruise.iterations;
    let quotient = target_abs / step_g;
    let truncated = quotient as usize;
    let n_steps = (if (truncated as Scalar) < quotient {
        truncated + 1
    } else {
        truncated
    })
    .max(1);
    for step in 1..=n_steps {
        let g_abs = if step == n_steps {
            target_abs
        } else {
            scalar::js_min(target_abs, step as Scalar * step_g)
        };
        let signed = direction * g_abs;
        let mut warm = last_ok.z;
        if step == 1 {
            let ackermann = -(signed * GRAVITY * reference.dims.l) / scalar::js_max(v0 * v0, 1.0);
            warm[4] = scalar::clamp(
                ackermann * 0.10,
                -TRIM_MAX_RACK_M * 0.8,
                TRIM_MAX_RACK_M * 0.8,
            );
        }
        let solution = solve_corner_point(&mut scratch, v0, signed, warm, max_iter);
        total_iterations += solution.iterations;
        if solution.feasible {
            last_ok_g = g_abs;
            last_ok = solution;
        } else {
            failed_g = Some(g_abs);
            failed = solution;
            break;
        }
    }
    let Some(failed_g) = failed_g else {
        last_ok.iterations = total_iterations;
        return pack_result(
            MotionClassification::Corner,
            scratch.latest_aero,
            speed_kph,
            target_lat_g,
            target_lat_g,
            target_abs,
            true,
            None,
            &last_ok,
        );
    };
    let mut low = last_ok_g;
    let mut high = failed_g;
    let mut best = last_ok;
    let mut limit = failed;
    for _ in 0..10 {
        let middle = 0.5 * (low + high);
        let solution = solve_corner_point(&mut scratch, v0, direction * middle, best.z, 14);
        total_iterations += solution.iterations;
        if solution.feasible {
            low = middle;
            best = solution;
        } else {
            high = middle;
            limit = solution;
        }
    }
    let max_lat_g = low;
    let failure = classify_corner_limit(&limit);
    let safe_abs = if max_lat_g > 0.15 {
        max_lat_g * 0.98
    } else {
        max_lat_g
    };
    let safe = if safe_abs > 0.05 {
        solve_corner_point(&mut scratch, v0, direction * safe_abs, best.z, 14)
    } else {
        best
    };
    let mut final_solution = if safe.feasible { safe } else { best };
    final_solution.iterations = total_iterations;
    let achieved = if safe.feasible {
        direction * safe_abs
    } else {
        direction * low
    };
    pack_result(
        MotionClassification::Corner,
        scratch.latest_aero,
        speed_kph,
        target_lat_g,
        achieved,
        max_lat_g,
        false,
        Some(&failure),
        &final_solution,
    )
}
