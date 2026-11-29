//! Deterministic steady-state trim for static, straight cruise, and cornering.
//!
//! Candidate evaluation uses the same road-frame force buckets as the dynamics
//! core, but owns a separate scratch state. Static spring reference lengths are
//! immutable inputs. No golden result is embedded in this module.

use crate::{
    aero,
    config::{FlatStateV08, Regime, DESIGN_RIDE_HEIGHT_F, DESIGN_RIDE_HEIGHT_R, GRAVITY, RAD},
    driveline::{
        compute_torques, TorqueParams, DRIVELINE_LSD_DEADBAND_RAD, DRIVELINE_LSD_MAX_SHARE,
        DRIVELINE_LSD_VISCOUS, DRIVELINE_POWER_KNEE_RAD, DRIVELINE_ROLL_RESIST,
        DRIVELINE_SPIN_DAMP,
    },
    static_solver::{compute_static, Pair, StaticReference},
    suspension::{
        rocker_angle_for_coil, solve_corner, wheel_steer, CornerSeed,
        CornerSolution as SuspensionSolution, InstantRatioFilter,
    },
    tire::{
        compound_spec, evaluate_corner, peak_force, wheel_heading, TireParams, TireResult,
        TIRE_V_EPS,
    },
    Axle,
};
use core::fmt::{self, Write as _};
use fs01_math::{scalar, Quat, Scalar, Vec3};

pub const TRIM_MAX_RACK_M: Scalar = 0.0335;
pub const TRIM_MAX_KAPPA: Scalar = 0.32;
pub const TRIM_MAX_USAGE: Scalar = 0.992;
const SIM_DT: Scalar = 1.0 / 500.0;
const SIM_BUMP_STIFFNESS: Scalar = 420000.0;
const SIM_BUMP_REF: Scalar = 0.012;
const SIM_BUMP_DAMPING: Scalar = 4500.0;

mod v8 {
    // Long decimal thresholds are normative fdlibm constants.
    #![allow(clippy::excessive_precision)]

    use fs01_math::Scalar;

    const LN2_HI: Scalar = 6.931_471_803_691_238_164_90e-01;
    const LN2_LO: Scalar = 1.908_214_929_270_587_700_02e-10;
    const INV_LN2: Scalar = core::f64::consts::LOG2_E;

    fn two_p1023() -> Scalar {
        f64::from_bits(0x7fe0_0000_0000_0000)
    }

    fn expm1(mut x: Scalar) -> Scalar {
        const O_THRESHOLD: Scalar = 7.097_827_128_933_839_730_96e2;
        const Q1: Scalar = -3.333_333_333_333_313_164_28e-02;
        const Q2: Scalar = 1.587_301_587_254_814_601_65e-03;
        const Q3: Scalar = -7.936_507_578_674_879_424_73e-05;
        const Q4: Scalar = 4.008_217_827_329_362_395_52e-06;
        const Q5: Scalar = -2.010_992_181_836_243_713_26e-07;

        let hi: Scalar;
        let lo: Scalar;
        let k: i32;
        let c: Scalar;
        let mut ui = x.to_bits();
        let hx = ((ui >> 32) & 0x7fff_ffff) as u32;
        let sign = (ui >> 63) as i32;

        if hx >= 0x4043_687a {
            if x.is_nan() {
                return x;
            }
            if sign != 0 {
                return -1.0;
            }
            if x > O_THRESHOLD {
                x *= two_p1023();
                return x;
            }
        }

        if hx > 0x3fd6_2e42 {
            if hx < 0x3ff0_a2b2 {
                if sign == 0 {
                    hi = x - LN2_HI;
                    lo = LN2_LO;
                    k = 1;
                } else {
                    hi = x + LN2_HI;
                    lo = -LN2_LO;
                    k = -1;
                }
            } else {
                k = (INV_LN2 * x + if sign != 0 { -0.5 } else { 0.5 }) as i32;
                let t = k as Scalar;
                hi = x - t * LN2_HI;
                lo = t * LN2_LO;
            }
            x = hi - lo;
            c = (hi - x) - lo;
        } else if hx < 0x3c90_0000 {
            return x;
        } else {
            c = 0.0;
            k = 0;
        }

        let hfx = 0.5 * x;
        let hxs = x * hfx;
        let r1 = 1.0 + hxs * (Q1 + hxs * (Q2 + hxs * (Q3 + hxs * (Q4 + hxs * Q5))));
        let t = 3.0 - r1 * hfx;
        let mut e = hxs * ((r1 - t) / (6.0 - x * t));
        if k == 0 {
            return x - (x * e - hxs);
        }
        e = x * (e - c) - c;
        e -= hxs;
        if k == -1 {
            return 0.5 * (x - e) - 0.5;
        }
        if k == 1 {
            if x < -0.25 {
                return -2.0 * (e - (x + 0.5));
            }
            return 1.0 + 2.0 * (x - e);
        }

        ui = ((0x3ff + k) as u64) << 52;
        let twopk = f64::from_bits(ui);
        let mut y;
        if !(0..=56).contains(&k) {
            y = x - e + 1.0;
            if k == 1024 {
                y = y * 2.0 * two_p1023();
            } else {
                y *= twopk;
            }
            return y - 1.0;
        }
        ui = ((0x3ff - k) as u64) << 52;
        let uf = f64::from_bits(ui);
        if k < 20 {
            (x - e + (1.0 - uf)) * twopk
        } else {
            (x - (e + uf) + 1.0) * twopk
        }
    }

    pub fn log1p(value: Scalar) -> Scalar {
        const LN2_HI: Scalar = 6.931_471_803_691_238_164_90e-01;
        const LN2_LO: Scalar = 1.908_214_929_270_587_700_02e-10;
        const LP1: Scalar = 6.666_666_666_666_735_130e-01;
        const LP2: Scalar = 3.999_999_999_940_941_908e-01;
        const LP3: Scalar = 2.857_142_874_366_239_149e-01;
        const LP4: Scalar = 2.222_219_843_214_978_396e-01;
        const LP5: Scalar = 1.818_357_216_161_805_012e-01;
        const LP6: Scalar = 1.531_383_769_920_937_332e-01;
        const LP7: Scalar = 1.479_819_860_511_658_591e-01;
        let x = value;
        let hx = (x.to_bits() >> 32) as u32 as i32;
        let ax = (hx as u32) & 0x7fff_ffff;
        let mut k = 1_i32;
        let mut f = 0.0;
        let mut c = 0.0;
        let mut hu = 0_u32;
        let mut u;
        if hx < 0x3fda_827a {
            if ax >= 0x3ff0_0000 {
                if x == -1.0 {
                    return Scalar::NEG_INFINITY;
                }
                return Scalar::NAN;
            }
            if ax < 0x3e20_0000 {
                if ax < 0x3c90_0000 {
                    return x;
                }
                return x - x * x * 0.5;
            }
            if hx > 0 || hx <= 0xbfd2_bec4_u32 as i32 {
                k = 0;
                f = x;
                hu = 1;
            }
        }
        if hx >= 0x7ff0_0000 {
            return x + x;
        }
        if k != 0 {
            if hx < 0x4340_0000 {
                u = 1.0 + x;
                hu = (u.to_bits() >> 32) as u32;
                k = ((hu >> 20) as i32) - 1023;
                c = if k > 0 { 1.0 - (u - x) } else { x - (u - 1.0) };
                c /= u;
            } else {
                u = x;
                hu = (u.to_bits() >> 32) as u32;
                k = ((hu >> 20) as i32) - 1023;
                c = 0.0;
            }
            hu &= 0x000f_ffff;
            if hu < 0x6a09e {
                u = f64::from_bits((u.to_bits() & 0xffff_ffff) | ((hu | 0x3ff0_0000) as u64) << 32);
            } else {
                k += 1;
                u = f64::from_bits((u.to_bits() & 0xffff_ffff) | ((hu | 0x3fe0_0000) as u64) << 32);
                hu = (0x0010_0000 - hu) >> 2;
            }
            f = u - 1.0;
        }
        let hfsq = 0.5 * f * f;
        if hu == 0 {
            if f == 0.0 {
                if k == 0 {
                    return 0.0;
                }
                c += k as Scalar * LN2_LO;
                return k as Scalar * LN2_HI + c;
            }
            let r = hfsq * (1.0 - 0.666_666_666_666_666_66 * f);
            if k == 0 {
                return f - r;
            }
            return k as Scalar * LN2_HI - ((r - (k as Scalar * LN2_LO + c)) - f);
        }
        let s = f / (2.0 + f);
        let z = s * s;
        let r = z * (LP1 + z * (LP2 + z * (LP3 + z * (LP4 + z * (LP5 + z * (LP6 + z * LP7))))));
        if k == 0 {
            f - (hfsq - s * (hfsq + r))
        } else {
            k as Scalar * LN2_HI - ((hfsq - (s * (hfsq + r) + (k as Scalar * LN2_LO + c))) - f)
        }
    }

    pub fn tanh(value: Scalar) -> Scalar {
        let bits = value.to_bits();
        let negative = bits >> 63 != 0;
        let high = ((bits >> 32) as u32) & 0x7fff_ffff;
        if high >= 0x7ff0_0000 {
            if value.is_nan() {
                return value;
            }
            return if negative { -1.0 } else { 1.0 };
        }
        let x = f64::from_bits(bits & 0x7fff_ffff_ffff_ffff);
        if high >= 0x4036_0000 {
            return if negative { -1.0 } else { 1.0 };
        }
        if high < 0x3e30_0000 {
            return value;
        }
        let z = if high >= 0x3ff0_0000 {
            let t = expm1(2.0 * x);
            1.0 - 2.0 / (t + 2.0)
        } else {
            let t = expm1(-2.0 * x);
            -t / (t + 2.0)
        };
        if negative {
            -z
        } else {
            z
        }
    }
}

/// Independent input boundary used by dynamics and the parity executable.
#[derive(Clone, Copy, Debug)]
pub struct TrimInput<'a> {
    pub source: &'a FlatStateV08,
    pub reference: Option<&'a StaticReference>,
    pub max_iter: usize,
}

impl<'a> TrimInput<'a> {
    #[must_use]
    pub const fn new(source: &'a FlatStateV08) -> Self {
        Self {
            source,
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

/// Fixed-capacity UTF-8 label storage that keeps TrimResult Copy and no_std.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct TrimLabel {
    bytes: [u8; 256],
    len: usize,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct TrimLabelOverflow;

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
        Self::try_from(value).expect("static trim label exceeds 256-byte capacity")
    }

    pub fn try_from_fmt(arguments: fmt::Arguments<'_>) -> Result<Self, TrimLabelOverflow> {
        let mut output = Self::empty();
        output.write_fmt(arguments).map_err(|_| TrimLabelOverflow)?;
        Ok(output)
    }

    #[must_use]
    pub fn as_str(&self) -> &str {
        core::str::from_utf8(&self.bytes[..self.len]).expect("TrimLabel always contains UTF-8")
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

impl TryFrom<&str> for TrimLabel {
    type Error = TrimLabelOverflow;

    fn try_from(value: &str) -> Result<Self, Self::Error> {
        let mut output = Self::empty();
        output.write_str(value).map_err(|_| TrimLabelOverflow)?;
        Ok(output)
    }
}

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

impl fmt::Display for TrimLabel {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}

fn build_label(build: impl FnOnce(&mut TrimLabel) -> fmt::Result) -> TrimLabel {
    let mut label = TrimLabel::empty();
    build(&mut label).expect("trim label exceeds capacity or supported numeric range");
    label
}

// Number.prototype.toFixed chooses the larger integer on an exact tie. Work
// directly from the binary64 rational value instead of rounding value * 10^f.
fn write_js_fixed(output: &mut TrimLabel, value: Scalar, digits: u32) -> fmt::Result {
    let scale = match digits {
        2 => 100_u128,
        3 => 1000_u128,
        _ => return Err(fmt::Error),
    };
    if !value.is_finite() || value.abs() >= 1e21 {
        return Err(fmt::Error);
    }
    if value < 0.0 {
        output.write_str("-")?;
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
    let numerator = u128::from(mantissa) * scale;
    let rounded = if binary_exponent >= 0 {
        let factor = 1_u128
            .checked_shl(binary_exponent as u32)
            .ok_or(fmt::Error)?;
        numerator.checked_mul(factor).ok_or(fmt::Error)?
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
    let integer = rounded / scale;
    let fraction = rounded % scale;
    match digits {
        2 => write!(output, "{integer}.{fraction:02}"),
        3 => write!(output, "{integer}.{fraction:03}"),
        _ => unreachable!(),
    }
}

/// Frozen v5 TrimResult payload; arrays use FL, FR, RL, RR order.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TrimResult {
    pub regime: Regime,
    pub feasible: bool,
    pub reason: Option<TrimReason>,
    pub limit_axle: Option<Axle>,
    pub limit_label: TrimLabel,
    pub speed_kph: Scalar,
    pub target_lat_g: Scalar,
    pub achieved_lat_g: Scalar,
    pub max_lat_g: Scalar,
    pub turn_radius_m: Scalar,
    pub u0: TrimControl,
    pub x0: TrimState,
    pub aero: TrimAero,
    pub ride_height_mm: Pair,
    pub bottomed: bool,
    pub residual: Scalar,
    pub iterations: u32,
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
    // Preserve the two JS quaternion multiplications, including signed zeros.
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

/// Gaussian elimination with partial pivoting and the golden 1e-12 pivot gate.
// Indexed writes preserve the golden elimination order; negated `>` also
// rejects NaN, which is required by the singular-system guard.
#[allow(clippy::needless_range_loop, clippy::neg_cmp_op_on_partial_ord)]
#[must_use]
pub fn solve_linear<const N: usize>(
    matrix: [[Scalar; N]; N],
    rhs: [Scalar; N],
) -> Option<[Scalar; N]> {
    let mut augmented = matrix;
    let mut right = rhs;
    for col in 0..N {
        let mut pivot = col;
        let mut best = augmented[col][col].abs();
        for (row, values) in augmented.iter().enumerate().skip(col + 1) {
            let magnitude = values[col].abs();
            if magnitude > best {
                best = magnitude;
                pivot = row;
            }
        }
        if !(best > 1e-12) || !best.is_finite() {
            return None;
        }
        if pivot != col {
            augmented.swap(pivot, col);
            right.swap(pivot, col);
        }
        let diagonal = augmented[col][col];
        for row in col + 1..N {
            let factor = augmented[row][col] / diagonal;
            if factor == 0.0 {
                continue;
            }
            for column in col..N {
                augmented[row][column] -= factor * augmented[col][column];
            }
            right[row] -= factor * right[col];
        }
    }
    let mut result = [0.0; N];
    for row in (0..N).rev() {
        let mut sum = right[row];
        for column in row + 1..N {
            sum -= augmented[row][column] * result[column];
        }
        result[row] = sum / augmented[row][row];
        if !result[row].is_finite() {
            return None;
        }
    }
    Some(result)
}

// Math.atanh is not available in core. Preserve V8's fdlibm log1p path and
// expression order so the low-slip inverse remains bit-compatible with Node.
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
        0.5 * v8::log1p(t + t * x / (1.0 - x))
    } else {
        0.5 * v8::log1p((x + x) / (1.0 - x))
    };
    if negative {
        -result
    } else {
        result
    }
}

/// Invert combined-slip Fx at fixed lateral slip.
// Negated `>` deliberately treats NaN as a failed inverse, like the JS guard.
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
    let tanh_b = v8::tanh(b);
    let mut u = y * (b / scalar::js_max(tanh_b, 1e-9));
    u = scalar::clamp(u, -cx * 1.5, cx * 1.5);
    for _ in 0..12 {
        let s = scalar::js_hypot2(u, b);
        let th = v8::tanh(s);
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
    let g_final = (u / scalar::js_max(s_final, 1e-12)) * v8::tanh(s_final);
    TireInverse {
        kappa: scalar::clamp(kappa, -1.5, 1.5),
        saturated: kappa.abs() > TRIM_MAX_KAPPA || (g_final - y).abs() > 1e-3,
    }
}

/// Invert kappaSS over all max(abs(vLong), abs(vWheel), vEps) branches.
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

#[derive(Clone, Copy, Debug)]
struct Evaluation {
    force: Vec3,
    moment: Vec3,
    // Retain diagnostic buckets and candidate aero without changing packing,
    // which intentionally reads the shared latest-aero scratch.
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

#[derive(Clone, Copy, Debug)]
struct EvalPack {
    ev: Evaluation,
    res6: [Scalar; 6],
    omegas: [Scalar; 4],
    kappas: [Scalar; 4],
    sigma_ys: [Scalar; 4],
    rear_traction_saturated: bool,
}

#[derive(Debug)]
struct Scratch<'a> {
    reference: &'a StaticReference,
    wheel_omega: [Scalar; 4],
    kappa: [Scalar; 4],
    sigma_y: [Scalar; 4],
    seeds: [Option<CornerSeed>; 4],
    ratios: InstantRatioFilter,
    aero: aero::AeroConfig,
    // JS simEvaluate shares this result object across candidates. The final
    // packed telemetry observes the latest call, including a rejected trial.
    latest_aero: aero::AeroResult,
}

impl<'a> Scratch<'a> {
    fn new(reference: &'a StaticReference) -> Self {
        let source = &reference.source;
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
        let _ = source;
        Self {
            reference,
            wheel_omega: [0.0; 4],
            kappa: [0.0; 4],
            sigma_y: [0.0; 4],
            seeds: [None; 4],
            ratios: InstantRatioFilter::new(),
            aero,
            latest_aero: aero::AeroResult::default(),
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

#[allow(clippy::too_many_arguments)]
fn evaluate_dynamic(
    scratch: &mut Scratch<'_>,
    body_point: Vec3,
    cg: Vec3,
    q: Quat,
    velocity: Vec3,
    omega_body: Vec3,
    rack_shift: Scalar,
    throttle: Scalar,
) -> Evaluation {
    let reference = scratch.reference;
    let source = &reference.source;
    let mass = reference.mass;
    // The reference point is reconstructed from the CG state by simEvaluate;
    // the accumulated moment arm still uses the original CG state.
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

    let mut slots: [Option<EvalCorner>; 4] = [None, None, None, None];
    for (index, slot) in slots.iter_mut().enumerate() {
        let wheel = reference.wheels[index];
        let arm = Vec3::new(
            wheel.x - reference.cg_body.x,
            -reference.cg_body.y,
            wheel.z - reference.cg_body.z,
        );
        let arm_road = rotate(q, arm);
        let corner_y = cg.y + arm_road.y;
        let corner_velocity_y =
            velocity.y + (omega_road.z * arm_road.x - omega_road.x * arm_road.z);
        let corner_rel_y = corner_y;
        let corner_rel_vel_y = corner_velocity_y;
        let row = reference.spring_design[index];
        let mut solved = solve_corner(
            &reference.suspension.corners[index],
            body_point,
            q,
            rack_shift,
            scratch.seeds[index],
            true,
            0.0,
        );
        scratch.seeds[index] = Some(solved.seed);
        let design_ratio = if row.d_ld_delta.abs() > 1e-6 {
            row.d_ld_delta.abs()
        } else {
            0.5
        };
        let ratio = scratch
            .ratios
            .evaluate(index, solved.motion_ratio, design_ratio);
        let delta_dot = -corner_rel_vel_y;
        let (spring_force, damping_force) = if solved.ok && ratio.ok {
            let d_ld_delta = -ratio.ratio;
            let slope = solved
                .d_theta_dy
                .filter(|value| value.is_finite())
                .unwrap_or(row.d_theta_dy);
            (
                -row.torsion_rate * (solved.rocker_angle - row.ref_angle) * slope,
                row.coil_damping * (d_ld_delta * delta_dot) * d_ld_delta,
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
            let length_dot = -d_ld_delta * speed;
            solved.ok = false;
            let fallback = rocker_angle_for_coil(
                &reference.suspension.corners[index],
                row.length0 - d_ld_delta * travel,
                Some(solved.rocker.angle),
            );
            solved.rocker_angle = fallback.angle;
            solved.seed.rocker_angle = fallback.angle;
            scratch.seeds[index] = Some(solved.seed);
            (
                scalar::clamp(
                    -row.torsion_rate * (fallback.angle - row.ref_angle) * row.d_theta_dy,
                    -20000.0,
                    20000.0,
                ),
                scalar::clamp(
                    row.coil_damping * length_dot * d_ld_delta,
                    -20000.0,
                    20000.0,
                ),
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
        let compression = scalar::js_max(0.0, design_y - corner_rel_y);
        let remaining_gap = gap - compression;
        let mut bump_force = 0.0;
        if remaining_gap < 0.0 {
            let penetration = -remaining_gap;
            let penetration_ratio = penetration / (penetration + SIM_BUMP_REF);
            let compression_velocity = -corner_rel_vel_y;
            let elastic = SIM_BUMP_STIFFNESS * penetration * penetration_ratio;
            let viscous = SIM_BUMP_DAMPING * penetration_ratio * compression_velocity;
            bump_force = scalar::js_max(0.0, elastic + viscous);
        }
        // Match 03-suspension.js road-point expression order exactly. The
        // general Vec3 apply+add helper adds bodyPos last; golden adds it first.
        let local = solved.contact_body;
        let tx = 2.0 * (q.y * local.z - q.z * local.y);
        let ty = 2.0 * (q.z * local.x - q.x * local.z);
        let tz = 2.0 * (q.x * local.y - q.y * local.x);
        let mut contact = Vec3::new(
            body_point.x + local.x + q.w * tx + (q.y * tz - q.z * ty),
            body_point.y + local.y + q.w * ty + (q.z * tx - q.x * tz),
            body_point.z + local.z + q.w * tz + (q.x * ty - q.y * tx),
        );
        if !solved.ok && solved.contact_road.is_finite() {
            // The degraded solver has already projected and re-closed this exact
            // road point. Re-rotating its corrected body point changes ULPs.
            contact = solved.contact_road;
        }
        let contact_arm = contact.sub(cg);
        let slip_velocity = [
            velocity.x + omega_road.y * contact_arm.z,
            velocity.z - omega_road.y * contact_arm.x,
        ];
        *slot = Some(EvalCorner {
            corner_rel_y,
            remaining_gap_mm: remaining_gap * 1000.0,
            raw_force: spring_force + damping_force + bump_force,
            force: 0.0,
            arb_force: 0.0,
            contact,
            slip_velocity,
            solved,
            tire: TireResult::default(),
        });
    }
    let mut corners = slots.map(|slot| slot.expect("every trim corner is evaluated"));
    for pair in [[0usize, 1usize], [2usize, 3usize]] {
        let travel_delta = corners[pair[0]].corner_rel_y - corners[pair[1]].corner_rel_y;
        let rate = if pair[0] == 0 {
            reference.arb_rate.front
        } else {
            reference.arb_rate.rear
        };
        let left = -rate * travel_delta;
        let right = rate * travel_delta;
        corners[pair[0]].arb_force = left;
        corners[pair[1]].arb_force = right;
        corners[pair[0]].raw_force += left;
        corners[pair[1]].raw_force += right;
    }
    for corner in &mut corners {
        corner.force = scalar::js_max(0.0, corner.raw_force);
        apply_force(
            corner.contact,
            Vec3::new(0.0, corner.force, 0.0),
            cg,
            &mut force,
            &mut normal_moment,
        );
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
    // JS uses q[1]*q[3]-q[0]*q[2], where q=[w,x,y,z].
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
        max_drive_torque: source.max_drive_torque,
        max_brake_torque: source.max_brake_torque,
        brake_bias: source.brake_bias,
        throttle: driver_throttle,
        brake: 0.0,
        speed_hold: source.speed_hold,
        target_speed_ms: source.speed_kph / 3.6,
        planar_speed,
        body_forward_speed,
        trim_throttle: 0.0,
        rear_lateral_slip: scalar::js_max(scratch.sigma_y[2].abs(), scratch.sigma_y[3].abs()),
        wheel_radius,
        wheel_omega: scratch.wheel_omega,
    });
    for (index, corner) in corners.iter_mut().enumerate() {
        let heading = wheel_heading(q, Some(corner.solved.wheel_quat));
        let tire = evaluate_corner(&TireParams {
            normal_n: corner.force,
            surface_grip: source.friction,
            compound: source.tire_compound,
            tire_width: if index < 2 { width_front } else { width_rear },
            v_patch_x: corner.slip_velocity[0],
            v_patch_z: corner.slip_velocity[1],
            fwd_x: heading.fwd_x,
            fwd_z: heading.fwd_z,
            right_x: heading.right_x,
            right_z: heading.right_z,
            wheel_omega: scratch.wheel_omega[index],
            wheel_radius,
            prev_kappa: scratch.kappa[index],
            prev_sigma_y: scratch.sigma_y[index],
            dt: SIM_DT,
            braking: false,
            driving: torques.throttle_eff > 0.05 && index >= 2,
        });
        corner.tire = tire;
        apply_force(
            corner.contact,
            Vec3::new(tire.force_road_x, 0.0, tire.force_road_z),
            cg,
            &mut force,
            &mut friction_moment,
        );
    }
    let moment = Vec3::new(
        normal_moment.x + friction_moment.x + aero_moment.x,
        normal_moment.y + friction_moment.y + aero_moment.y,
        normal_moment.z + friction_moment.z + aero_moment.z,
    );
    Evaluation {
        force,
        moment,
        moment_normal: normal_moment,
        moment_friction: friction_moment,
        moment_aero: aero_moment,
        aero: aero_result,
        solver_ok: corners.iter().all(|corner| corner.solved.ok),
        corners,
    }
}

fn evaluate_candidate(
    scratch: &mut Scratch<'_>,
    v0: Scalar,
    r0: Scalar,
    z: [Scalar; 6],
    is_corner: bool,
) -> EvalPack {
    let reference = scratch.reference;
    let source = &reference.source;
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
    let mu_surface = if source.friction.is_finite() {
        source.friction
    } else {
        1.4
    };
    let compound = compound_spec(source.tire_compound);
    let max_drive_torque = if source.max_drive_torque.is_finite() {
        source.max_drive_torque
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
    for omega in &mut scratch.wheel_omega {
        if !omega.is_finite() || omega.abs() < 0.1 {
            *omega = nominal_omega;
        }
    }
    let geometric = evaluate_dynamic(
        scratch,
        body_point,
        cg,
        q,
        velocity,
        omega_body,
        rack_shift,
        scalar::clamp(throttle, 0.0, 1.5),
    );
    let mut v_longs = [0.0; 4];
    let mut sigma_ys = [0.0; 4];
    let mut f_maxs = [0.0; 4];
    let mut normals = [0.0; 4];
    let mut kappas = [0.0; 4];
    let mut omegas = [nominal_omega; 4];
    for (index, corner) in geometric.corners.iter().enumerate() {
        normals[index] = corner.force;
        f_maxs[index] = peak_force(
            corner.force,
            mu_surface,
            source.tire_compound,
            if index < 2 { width_front } else { width_rear },
        );
        let heading = wheel_heading(q, Some(corner.solved.wheel_quat));
        let v_long =
            corner.slip_velocity[0] * heading.fwd_x + corner.slip_velocity[1] * heading.fwd_z;
        let v_lat =
            corner.slip_velocity[0] * heading.right_x + corner.slip_velocity[1] * heading.right_z;
        v_longs[index] = v_long;
        sigma_ys[index] =
            scalar::clamp(-v_lat / scalar::js_max(v_long.abs(), TIRE_V_EPS), -2.5, 2.5);
        omegas[index] = v_long / wheel_radius;
    }
    let mut rear_traction_saturated = false;
    for index in 0..2 {
        for _ in 0..2 {
            let rolling = DRIVELINE_ROLL_RESIST
                * normals[index]
                * wheel_radius
                * v8::tanh(omegas[index] / 0.5);
            let fx_target = -(rolling + DRIVELINE_SPIN_DAMP * omegas[index]) / wheel_radius;
            let inverse = invert_tire_kappa(
                fx_target,
                f_maxs[index],
                compound.cx,
                compound.cy,
                sigma_ys[index],
            );
            kappas[index] = inverse.kappa;
            omegas[index] = omega_from_kappa(v_longs[index], kappas[index], wheel_radius);
        }
    }
    let throttle_eff = scalar::clamp(throttle, 0.0, 1.0);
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
                * v8::tanh(omegas[index] / 0.5);
            let fx_target = (drive - rolling - DRIVELINE_SPIN_DAMP * omegas[index]) / wheel_radius;
            let inverse = invert_tire_kappa(
                fx_target,
                f_maxs[index],
                compound.cx,
                compound.cy,
                sigma_ys[index],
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
    let ev = evaluate_dynamic(
        scratch,
        body_point,
        cg,
        q,
        velocity,
        omega_body,
        rack_shift,
        throttle_eff,
    );
    let a_req_x = r0 * vz;
    let a_req_z = -r0 * vx;
    let inertia_moment = Vec3::new(
        inertia.ixx * omega_body.x,
        inertia.iyy * omega_body.y,
        inertia.izz * omega_body.z,
    );
    let gyro_road = rotate(q, omega_body.cross(inertia_moment));
    let mut res6 = [
        ev.force.x - mass * a_req_x,
        ev.force.y,
        ev.force.z - mass * a_req_z,
        ev.moment.x - gyro_road.x,
        ev.moment.y - gyro_road.y,
        ev.moment.z - gyro_road.z,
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
    EvalPack {
        ev,
        res6,
        omegas,
        kappas,
        sigma_ys,
        rear_traction_saturated,
    }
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
    let max_drive = if reference.source.max_drive_torque.is_finite() {
        reference.source.max_drive_torque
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
    let active = [0usize, 1, 2, 5];
    let residual_indices = [0usize, 1, 3, 5];
    let eps = [1e-5, 1e-5, 1e-5, 1e-4];
    let max_step = [0.018, 0.02, 0.02, 0.30];
    let mut current = evaluate_candidate(scratch, v0, 0.0, z, false);
    let mut residual = residual_indices.map(|index| current.res6[index]);
    let mut norm = residual_norm(&residual);
    let mut iterations = 0u32;
    for iter in 0..max_iter {
        if norm < 1e-5 {
            break;
        }
        iterations = iter as u32 + 1;
        let mut jacobian = [[0.0; 4]; 4];
        for column in 0..4 {
            let mut perturbed_z = z;
            perturbed_z[active[column]] += eps[column];
            let perturbed = evaluate_candidate(scratch, v0, 0.0, perturbed_z, false);
            for row in 0..4 {
                jacobian[row][column] =
                    (perturbed.res6[residual_indices[row]] - residual[row]) / eps[column];
            }
        }
        let Some(delta) = solve_linear(jacobian, residual.map(|value| -value)) else {
            break;
        };
        let mut step_scale = 1.0;
        for column in 0..4 {
            if delta[column].abs() > max_step[column] {
                step_scale = scalar::js_min(step_scale, max_step[column] / delta[column].abs());
            }
        }
        let mut accepted = false;
        for line_search in 0..6 {
            let alpha = step_scale * scalar::pow(0.5, line_search as Scalar);
            let mut trial_z = z;
            for column in 0..4 {
                trial_z[active[column]] += alpha * delta[column];
            }
            trial_z[0] = scalar::clamp(trial_z[0], -0.12, 0.12);
            trial_z[1] = scalar::clamp(trial_z[1], -0.18, 0.18);
            trial_z[2] = scalar::clamp(trial_z[2], -0.18, 0.18);
            trial_z[5] = scalar::clamp(trial_z[5], -0.2, 1.8);
            let candidate = evaluate_candidate(scratch, v0, 0.0, trial_z, false);
            let trial_residual = residual_indices.map(|index| candidate.res6[index]);
            let trial_norm = residual_norm(&trial_residual);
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
    let power_limited = z[5] > 1.0005;
    let solver_failed = !current.ev.solver_ok;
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
    // Retain the complete corner diagnosis for the failure/safe-state path.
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

fn solve_corner_point(
    scratch: &mut Scratch<'_>,
    v0: Scalar,
    lat_g: Scalar,
    warm: [Scalar; 6],
    max_iter: usize,
) -> CornerSolution {
    let r0 = -(lat_g * GRAVITY) / v0;
    let mut z = warm;
    let eps = [1e-5, 1e-5, 1e-5, 1e-5, 1e-5, 1e-4];
    let max_step = [0.015, 0.02, 0.03, 0.04, 0.006, 0.25];
    let mut current = evaluate_candidate(scratch, v0, r0, z, true);
    let mut residual = current.res6;
    let mut norm = residual_norm(&residual);
    let mut iterations = 0u32;
    for iter in 0..max_iter {
        if norm < 1e-4 {
            break;
        }
        iterations = iter as u32 + 1;
        let mut jacobian = [[0.0; 6]; 6];
        for column in 0..6 {
            let mut perturbed_z = z;
            perturbed_z[column] += eps[column];
            let perturbed = evaluate_candidate(scratch, v0, r0, perturbed_z, true);
            for row in 0..6 {
                jacobian[row][column] = (perturbed.res6[row] - residual[row]) / eps[column];
            }
        }
        let Some(delta) = solve_linear(jacobian, residual.map(|value| -value)) else {
            break;
        };
        let mut step_scale = 1.0;
        for column in 0..6 {
            if delta[column].abs() > max_step[column] {
                step_scale = scalar::js_min(step_scale, max_step[column] / delta[column].abs());
            }
        }
        let mut accepted = false;
        for line_search in 0..6 {
            let alpha = step_scale * scalar::pow(0.5, line_search as Scalar);
            let mut trial_z = z;
            for column in 0..6 {
                trial_z[column] += alpha * delta[column];
            }
            trial_z[0] = scalar::clamp(trial_z[0], -0.12, 0.12);
            trial_z[1] = scalar::clamp(trial_z[1], -0.18, 0.18);
            trial_z[2] = scalar::clamp(trial_z[2], -0.22, 0.22);
            trial_z[3] = scalar::clamp(trial_z[3], -0.35, 0.35);
            trial_z[4] = scalar::clamp(trial_z[4], -TRIM_MAX_RACK_M, TRIM_MAX_RACK_M);
            trial_z[5] = scalar::clamp(trial_z[5], -0.1, 1.6);
            let candidate = evaluate_candidate(scratch, v0, r0, trial_z, true);
            let trial_norm = residual_norm(&candidate.res6);
            if trial_norm < norm {
                z = trial_z;
                current = candidate;
                residual = candidate.res6;
                norm = trial_norm;
                accepted = true;
                break;
            }
        }
        if !accepted {
            break;
        }
    }
    let front_steer = if current.ev.corners[0].solved.ok && current.ev.corners[1].solved.ok {
        0.5 * (wheel_steer(current.ev.corners[0].solved.wheel_quat)
            + wheel_steer(current.ev.corners[1].solved.wheel_quat))
    } else {
        0.0
    };
    let steer_deg = front_steer * RAD;
    let mut max_usage = 0.0;
    let mut min_load = Scalar::INFINITY;
    for corner in &current.ev.corners {
        if corner.force < min_load {
            min_load = corner.force;
        }
        if corner.tire.usage > max_usage {
            max_usage = corner.tire.usage;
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
            && current.ev.solver_ok
            && min_load > 1.0,
    }
}

#[derive(Clone, Copy)]
struct Failure {
    reason: TrimReason,
    axle: Option<Axle>,
    label: TrimLabel,
}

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
            .ev
            .corners
            .iter()
            .any(|corner| corner.force <= 1.0);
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
    let corners = &solution.eval_pack.ev.corners;
    let front_usage = 0.5 * (corners[0].tire.usage + corners[1].tire.usage);
    let rear_usage = 0.5 * (corners[2].tire.usage + corners[3].tire.usage);
    let front_alpha = 0.5 * (corners[0].tire.alpha_deg.abs() + corners[1].tire.alpha_deg.abs());
    let rear_alpha = 0.5 * (corners[2].tire.alpha_deg.abs() + corners[3].tire.alpha_deg.abs());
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
fn pack_result(
    regime: Regime,
    aero: aero::AeroResult,
    speed_kph: Scalar,
    target_lat_g: Scalar,
    achieved_lat_g: Scalar,
    max_lat_g: Scalar,
    feasible: bool,
    failure: Option<Failure>,
    solution: &CornerSolution,
) -> TrimResult {
    let z = solution.z;
    let corners = &solution.eval_pack.ev.corners;
    let front =
        DESIGN_RIDE_HEIGHT_F + 0.5 * (corners[0].corner_rel_y + corners[1].corner_rel_y) * 1000.0;
    let rear =
        DESIGN_RIDE_HEIGHT_R + 0.5 * (corners[2].corner_rel_y + corners[3].corner_rel_y) * 1000.0;
    let bottomed =
        corners.iter().any(|corner| corner.remaining_gap_mm <= 0.0) || front <= 0.0 || rear <= 0.0;
    let v0 = speed_kph / 3.6;
    let yaw_rate = if achieved_lat_g.abs() > 1e-6 && v0 > 0.1 {
        -(achieved_lat_g * GRAVITY) / v0
    } else {
        0.0
    };
    let turn_radius_m = if achieved_lat_g.abs() > 1e-4 && v0 > 0.1 {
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
            write!(output, "{base} · 极限 ")?;
            write_js_fixed(output, max_lat_g, 2)?;
            output.write_str(" G")
        });
    }
    TrimResult {
        regime,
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
        turn_radius_m,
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

fn static_result(reference: &StaticReference) -> TrimResult {
    TrimResult {
        regime: Regime::Static,
        feasible: true,
        reason: None,
        limit_axle: None,
        limit_label: TrimLabel::from_static("静止平衡"),
        speed_kph: 0.0,
        target_lat_g: 0.0,
        achieved_lat_g: 0.0,
        max_lat_g: 0.0,
        turn_radius_m: 0.0,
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

/// Evaluate the six road-frame residuals at an explicit candidate vector.
/// This diagnostic creates fresh scratch state and never modifies the reference.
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
        owned = compute_static(input.source);
        &owned
    };
    let mut scratch = Scratch::new(reference);
    evaluate_candidate(&mut scratch, v0, r0, z, is_corner).res6
}

/// Compute static, cruise, or circular-corner trim without global state.
#[must_use]
pub fn compute_trim(input: &TrimInput<'_>) -> TrimResult {
    let owned;
    let reference = if let Some(reference) = input.reference {
        reference
    } else {
        owned = compute_static(input.source);
        &owned
    };
    let source = &reference.source;
    let regime = source.regime;
    let speed_kph = if source.speed_kph.is_finite() {
        scalar::clamp(source.speed_kph, 0.0, 330.0)
    } else {
        0.0
    };
    let v0 = speed_kph / 3.6;
    if regime == Regime::Static || speed_kph <= 0.1 {
        return static_result(reference);
    }
    let max_iter = if input.max_iter == 0 {
        16
    } else {
        input.max_iter
    };
    let mut scratch = Scratch::new(reference);
    let cruise = solve_cruise(&mut scratch, v0, None, max_iter);
    let mut target_lat_g = 0.0;
    if regime == Regime::Corner {
        if source.target_lat_g.is_finite() && source.target_lat_g.abs() > 1e-4 {
            target_lat_g = scalar::clamp(source.target_lat_g, -4.5, 4.5);
        } else if source.turn_radius_m.is_finite() && source.turn_radius_m > 1.0 {
            target_lat_g = scalar::clamp((v0 * v0) / (source.turn_radius_m * GRAVITY), -4.5, 4.5);
        }
    }
    let is_straight = regime == Regime::Cruise || target_lat_g.abs() <= 1e-4;
    let unsupported = (source.slope.is_finite() && source.slope.abs() > 1e-9)
        || (source.bank.is_finite() && source.bank.abs() > 1e-9)
        || (is_straight && source.cg_lateral.is_finite() && source.cg_lateral.abs() > 1e-9);
    if unsupported {
        let solution = CornerSolution::from_cruise(&cruise);
        return pack_result(
            if is_straight {
                Regime::Cruise
            } else {
                Regime::Corner
            },
            scratch.latest_aero,
            speed_kph,
            if is_straight { 0.0 } else { target_lat_g },
            0.0,
            0.0,
            false,
            Some(Failure {
                reason: TrimReason::Unsupported,
                axle: None,
                label: build_label(|output| {
                    output.write_str(if is_straight {
                        "直道巡航仅支持零坡度、零横坡且横向质心居中的平路（"
                    } else {
                        "定弯稳态配平仅支持零坡度、零横坡的水平路面（"
                    })?;
                    let mut separator = "";
                    if source.slope.is_finite() && source.slope.abs() > 1e-9 {
                        output.write_str(separator)?;
                        output.write_str("坡度=")?;
                        write_js_fixed(output, source.slope, 3)?;
                        output.write_str("°")?;
                        separator = "，";
                    }
                    if source.bank.is_finite() && source.bank.abs() > 1e-9 {
                        output.write_str(separator)?;
                        output.write_str("横坡=")?;
                        write_js_fixed(output, source.bank, 3)?;
                        output.write_str("°")?;
                        separator = "，";
                    }
                    if is_straight
                        && source.cg_lateral.is_finite()
                        && source.cg_lateral.abs() > 1e-9
                    {
                        output.write_str(separator)?;
                        output.write_str("横向质心偏移=")?;
                        write_js_fixed(output, source.cg_lateral, 3)?;
                        output.write_str(" m")?;
                    }
                    output.write_str("）")
                }),
            }),
            &solution,
        );
    }
    if is_straight {
        if !cruise.converged {
            let failure = classify_cruise_failure(&cruise);
            let mut z = cruise.z;
            z[5] = scalar::clamp(z[5], 0.0, 1.0);
            let eval_pack = evaluate_candidate(&mut scratch, v0, 0.0, z, false);
            let solution = CornerSolution {
                z,
                eval_pack,
                residual: residual_norm(&eval_pack.res6),
                ..CornerSolution::from_cruise(&cruise)
            };
            return pack_result(
                Regime::Cruise,
                scratch.latest_aero,
                speed_kph,
                0.0,
                0.0,
                0.0,
                false,
                Some(failure),
                &solution,
            );
        }
        return pack_result(
            Regime::Cruise,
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
    if !cruise.base_converged {
        let failure = classify_cruise_failure(&cruise);
        let mut z = cruise.z;
        z[5] = scalar::clamp(z[5], 0.0, 1.0);
        let eval_pack = if z[5] != cruise.z[5] {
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
            Regime::Corner,
            scratch.latest_aero,
            speed_kph,
            target_lat_g,
            0.0,
            0.0,
            false,
            Some(failure),
            &solution,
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
            Regime::Corner,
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
    for _ in 0..6 {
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
        Regime::Corner,
        scratch.latest_aero,
        speed_kph,
        target_lat_g,
        achieved,
        max_lat_g,
        false,
        Some(failure),
        &final_solution,
    )
}
