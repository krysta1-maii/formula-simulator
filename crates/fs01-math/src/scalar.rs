use crate::Scalar;

pub const PI: Scalar = core::f64::consts::PI;

#[inline]
pub fn sin(value: Scalar) -> Scalar {
    libm::sin(value)
}
#[allow(clippy::excessive_precision)]
// Long decimal coefficients are normative V8/fdlibm constants; shortening
// them would change binary64 results. Rust 1.77-compatible decimal spelling.
pub fn cos(value: Scalar) -> Scalar {
    // V8/Node 22/24 use the fdlibm kernel without host-libm substitution.
    // Static and suspension inputs stay inside |x| <= pi/4; preserve that
    // kernel exactly and retain libm as the out-of-envelope fallback.
    let high = (value.to_bits() >> 32) as u32 & 0x7fff_ffff;
    if high > 0x3fe9_21fb {
        return libm::cos(value);
    }
    const C1: f64 = 4.16666666666666019037e-2;
    const C2: f64 = -1.38888888888741095749e-3;
    const C3: f64 = 2.48015872894767294178e-5;
    const C4: f64 = -2.75573143513906633035e-7;
    const C5: f64 = 2.08757232129817482790e-9;
    const C6: f64 = -1.13596475577881948265e-11;
    if high < 0x3e40_0000 && value == 0.0 {
        return 1.0;
    }
    let z = value * value;
    let r = z * (C1 + z * (C2 + z * (C3 + z * (C4 + z * (C5 + z * C6)))));
    let xy = value * 0.0;
    if high < 0x3fd3_3333 {
        return 1.0 - (0.5 * z - (z * r - xy));
    }
    let qx = if high > 0x3fe9_0000 {
        0.28125
    } else {
        f64::from_bits(u64::from(high - 0x0020_0000) << 32)
    };
    let iz = 0.5 * z - qx;
    let a = 1.0 - qx;
    a - (iz - (z * r - xy))
}
#[inline]
pub fn asin(value: Scalar) -> Scalar {
    libm::asin(value)
}

pub fn acos(value: Scalar) -> Scalar {
    libm::acos(value)
}
#[inline]
pub fn atan2(y: Scalar, x: Scalar) -> Scalar {
    libm::atan2(y, x)
}
#[inline]
pub fn atan(value: Scalar) -> Scalar {
    libm::atan(value)
}
#[inline]
pub fn tan(value: Scalar) -> Scalar {
    libm::tan(value)
}
#[inline]
pub fn tanh(value: Scalar) -> Scalar {
    libm::tanh(value)
}

#[inline]
pub fn sqrt(value: Scalar) -> Scalar {
    libm::sqrt(value)
}
#[inline]
pub fn pow(value: Scalar, exponent: Scalar) -> Scalar {
    libm::pow(value, exponent)
}

#[inline]
pub fn js_max(a: Scalar, b: Scalar) -> Scalar {
    if a.is_nan() || b.is_nan() {
        Scalar::NAN
    } else if a > b {
        a
    } else if b > a {
        b
    } else if a == 0.0 && b == 0.0 {
        if a.is_sign_positive() || b.is_sign_positive() {
            0.0
        } else {
            -0.0
        }
    } else {
        a
    }
}
#[inline]
pub fn js_min(a: Scalar, b: Scalar) -> Scalar {
    if a.is_nan() || b.is_nan() {
        Scalar::NAN
    } else if a < b {
        a
    } else if b < a {
        b
    } else if a == 0.0 && b == 0.0 {
        if a.is_sign_negative() || b.is_sign_negative() {
            -0.0
        } else {
            0.0
        }
    } else {
        a
    }
}
#[inline]
pub fn clamp(value: Scalar, lo: Scalar, hi: Scalar) -> Scalar {
    js_max(lo, js_min(hi, value))
}

pub fn js_hypot(values: &[Scalar]) -> Scalar {
    // V8 FastMathHypot: infinity wins over NaN, then the zero/one-argument
    // cases, a dedicated two-argument path, and a dedicated three-argument
    // compensated path. Four or more arguments use the normalized Kahan loop.
    if values.iter().any(|value| value.is_infinite()) {
        return Scalar::INFINITY;
    }
    if values.iter().any(|value| value.is_nan()) {
        return Scalar::NAN;
    }
    if values.is_empty() {
        return 0.0;
    }
    if values.len() == 1 {
        return values[0].abs();
    }
    let mut max = 0.0;
    for value in values {
        max = js_max(max, value.abs());
    }
    if max == 0.0 {
        return 0.0;
    }
    if values.len() == 2 {
        let a = values[0].abs() / max;
        let b = values[1].abs() / max;
        return sqrt(a * a + b * b) * max;
    }
    if values.len() == 3 {
        let power_a = {
            let ratio = values[0].abs() / max;
            ratio * ratio
        };
        let power_b = {
            let ratio = values[1].abs() / max;
            ratio * ratio
        };
        let compensation = (power_a + power_b) - power_a - power_b;
        let power_c = {
            let ratio = values[2].abs() / max;
            ratio * ratio - compensation
        };
        return sqrt(power_a + power_b + power_c) * max;
    }
    let mut sum = 0.0;
    let mut compensation = 0.0;
    for value in values {
        let n = value.abs() / max;
        let summand = n * n - compensation;
        let preliminary = sum + summand;
        compensation = (preliminary - sum) - summand;
        sum = preliminary;
    }
    sqrt(sum) * max
}

#[inline]
pub fn js_hypot2(x: Scalar, y: Scalar) -> Scalar {
    js_hypot(&[x, y])
}
#[inline]
pub fn js_hypot3(x: Scalar, y: Scalar, z: Scalar) -> Scalar {
    js_hypot(&[x, y, z])
}
#[inline]
pub fn js_hypot4(x: Scalar, y: Scalar, z: Scalar, w: Scalar) -> Scalar {
    js_hypot(&[x, y, z, w])
}
