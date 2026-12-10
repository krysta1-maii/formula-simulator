use crate::Scalar;

pub const PI: Scalar = core::f64::consts::PI;

#[inline]
pub fn sin(value: Scalar) -> Scalar {
    libm::sin(value)
}

#[inline]
pub fn cos(value: Scalar) -> Scalar {
    libm::cos(value)
}

#[inline]
pub fn sin_cos(value: Scalar) -> (Scalar, Scalar) {
    libm::sincos(value)
}

#[inline]
pub fn asin(value: Scalar) -> Scalar {
    libm::asin(value)
}

#[inline]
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
pub fn exp(x: Scalar) -> Scalar {
    libm::exp(x)
}

#[inline]
pub fn log1p(value: Scalar) -> Scalar {
    libm::log1p(value)
}

#[inline]
pub fn sqrt(value: Scalar) -> Scalar {
    libm::sqrt(value)
}

#[inline]
pub fn pow(x: Scalar, y: Scalar) -> Scalar {
    libm::pow(x, y)
}

#[inline]
pub fn floor(value: Scalar) -> Scalar {
    libm::floor(value)
}

#[inline]
pub fn fmod(x: Scalar, y: Scalar) -> Scalar {
    libm::fmod(x, y)
}

#[inline]
pub fn rem_euclid(value: Scalar, rhs: Scalar) -> Scalar {
    let r = libm::fmod(value, rhs);
    if r < 0.0 {
        r + rhs.abs()
    } else {
        r
    }
}

#[inline(always)]
pub fn js_max(a: Scalar, b: Scalar) -> Scalar {
    if a > b {
        a
    } else if b > a {
        b
    } else if a.is_nan() || b.is_nan() {
        Scalar::NAN
    } else if a == 0.0 {
        f64::from_bits(a.to_bits() & b.to_bits())
    } else {
        a
    }
}

#[inline(always)]
pub fn js_min(a: Scalar, b: Scalar) -> Scalar {
    if a < b {
        a
    } else if b < a {
        b
    } else if a.is_nan() || b.is_nan() {
        Scalar::NAN
    } else if a == 0.0 {
        f64::from_bits(a.to_bits() | b.to_bits())
    } else {
        a
    }
}

#[inline]
pub fn clamp(value: Scalar, lo: Scalar, hi: Scalar) -> Scalar {
    js_max(lo, js_min(hi, value))
}

pub fn js_hypot(values: &[Scalar]) -> Scalar {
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

#[cold]
#[inline(never)]
fn js_hypot4_nonfinite(a: Scalar, b: Scalar, c: Scalar, d: Scalar) -> Scalar {
    if a == Scalar::INFINITY
        || b == Scalar::INFINITY
        || c == Scalar::INFINITY
        || d == Scalar::INFINITY
    {
        Scalar::INFINITY
    } else {
        Scalar::NAN
    }
}

#[inline(always)]
fn pos_max(a: Scalar, b: Scalar) -> Scalar {
    if a > b {
        a
    } else {
        b
    }
}

#[inline]
pub fn js_hypot2(x: Scalar, y: Scalar) -> Scalar {
    let ax = x.abs();
    let ay = y.abs();
    if !(ax <= Scalar::MAX && ay <= Scalar::MAX) {
        return js_hypot4_nonfinite(ax, ay, 0.0, 0.0);
    }
    let max = pos_max(ax, ay);
    if max == 0.0 {
        return 0.0;
    }
    let a = ax / max;
    let b = ay / max;
    sqrt(a * a + b * b) * max
}

#[inline]
pub fn js_hypot3(x: Scalar, y: Scalar, z: Scalar) -> Scalar {
    let ax = x.abs();
    let ay = y.abs();
    let az = z.abs();
    if !(ax <= Scalar::MAX && ay <= Scalar::MAX && az <= Scalar::MAX) {
        return js_hypot4_nonfinite(ax, ay, az, 0.0);
    }
    let max = pos_max(pos_max(ax, ay), az);
    if max == 0.0 {
        return 0.0;
    }
    let power_a = {
        let ratio = ax / max;
        ratio * ratio
    };
    let power_b = {
        let ratio = ay / max;
        ratio * ratio
    };
    let compensation = (power_a + power_b) - power_a - power_b;
    let power_c = {
        let ratio = az / max;
        ratio * ratio - compensation
    };
    sqrt(power_a + power_b + power_c) * max
}

#[inline]
pub fn js_hypot4(x: Scalar, y: Scalar, z: Scalar, w: Scalar) -> Scalar {
    let ax = x.abs();
    let ay = y.abs();
    let az = z.abs();
    let aw = w.abs();
    if !(ax <= Scalar::MAX && ay <= Scalar::MAX && az <= Scalar::MAX && aw <= Scalar::MAX) {
        return js_hypot4_nonfinite(ax, ay, az, aw);
    }
    let max = pos_max(pos_max(pos_max(ax, ay), az), aw);
    if max == 0.0 {
        return 0.0;
    }
    let mut sum = 0.0;
    let mut compensation = 0.0;
    for a in [ax, ay, az, aw] {
        let n = a / max;
        let summand = n * n - compensation;
        let preliminary = sum + summand;
        compensation = (preliminary - sum) - summand;
        sum = preliminary;
    }
    sqrt(sum) * max
}
