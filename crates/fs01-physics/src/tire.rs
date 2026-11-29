//! Load-sensitive combined-slip tire model with relaxation-length filtering.
//!
//! This is a direct 04-tire.js port. Constants, branch order, and binary64
//! expression order intentionally follow the JavaScript reference.

use fs01_math::{scalar, Quat, Scalar};

use crate::config::{TireCompound, RAD};

pub const TIRE_N_REF: Scalar = 2000.0;
pub const TIRE_WIDTH_REF: Scalar = 0.305;
pub const TIRE_V_EPS: Scalar = 0.8;
pub const TIRE_ROLL_MIN: Scalar = 0.5;
pub const TIRE_MIN_LOAD_RATIO: Scalar = 0.15;
pub const COMPOUNDS: [TireCompound; 4] = [
    TireCompound::C1,
    TireCompound::C3,
    TireCompound::C5,
    TireCompound::Inter,
];

/// The fdlibm kernels used by V8, kept private so no_std builds do not need
/// host libm or std floating-point methods. Only tire.rs owns this code.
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

    fn scalbn(mut value: Scalar, mut exponent: i32) -> Scalar {
        const EXP_MAX: i32 = 1023;
        const EXP_MIN: i32 = -1022;
        const PRESCALE_ADD: i32 = 969;
        let two_p53 = f64::from_bits((1023_u64 + 53) << 52);
        let two_p_min = f64::from_bits(1_u64 << 52);
        if exponent > EXP_MAX {
            value *= two_p1023();
            exponent -= EXP_MAX;
            if exponent > EXP_MAX {
                value *= two_p1023();
                exponent -= EXP_MAX;
                if exponent > EXP_MAX {
                    exponent = EXP_MAX;
                }
            }
        } else if exponent < EXP_MIN {
            let multiplier = two_p_min * two_p53;
            value *= multiplier;
            exponent += PRESCALE_ADD;
            if exponent < EXP_MIN {
                value *= multiplier;
                exponent += PRESCALE_ADD;
                if exponent < EXP_MIN {
                    exponent = EXP_MIN;
                }
            }
        }
        let scale = f64::from_bits(((1023 + exponent) as u64) << 52);
        value * scale
    }

    pub fn exp(mut x: Scalar) -> Scalar {
        const P1: Scalar = 1.666_666_666_666_660_190_37e-01;
        const P2: Scalar = -2.777_777_777_701_559_338_42e-03;
        const P3: Scalar = 6.613_756_321_437_934_361_17e-05;
        const P4: Scalar = -1.653_390_220_546_525_153_90e-06;
        const P5: Scalar = 4.138_136_797_057_238_460_39e-08;

        let hi: Scalar;
        let lo: Scalar;
        let k: i32;
        let mut hx = (x.to_bits() >> 32) as u32;
        let sign = (hx >> 31) as i32;
        hx &= 0x7fff_ffff;

        if hx >= 0x4086_232b {
            if x.is_nan() {
                return x;
            }
            if x > 709.782_712_893_383_973_096 {
                x *= two_p1023();
                return x;
            }
            if x < -708.396_418_532_264_106_22 {
                // V8 only forces a floating-point exception here; omitting that
                // flag does not change the returned binary64 value.
                if x < -745.133_219_101_941_108_42 {
                    return 0.0;
                }
            }
        }

        if hx > 0x3fd6_2e42 {
            if hx >= 0x3ff0_a2b2 {
                k = (INV_LN2 * x + if sign == 0 { 0.5 } else { -0.5 }) as i32;
            } else {
                k = 1 - sign - sign;
            }
            hi = x - k as Scalar * LN2_HI;
            lo = k as Scalar * LN2_LO;
            x = hi - lo;
        } else if hx > 0x3e30_0000 {
            k = 0;
            hi = x;
            lo = 0.0;
        } else {
            return 1.0 + x;
        }

        let xx = x * x;
        let c = x - xx * (P1 + xx * (P2 + xx * (P3 + xx * (P4 + xx * P5))));
        let y = 1.0 + (x * c / (2.0 - c) - lo + hi);
        if k == 0 {
            y
        } else {
            scalbn(y, k)
        }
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

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CompoundSpec {
    pub compound: TireCompound,
    pub grip_scale: Scalar,
    pub k_load: Scalar,
    pub cx: Scalar,
    pub cy: Scalar,
    pub relax_long: Scalar,
    pub relax_lat: Scalar,
}

#[must_use]
pub const fn compound_spec(compound: TireCompound) -> CompoundSpec {
    match compound {
        TireCompound::C1 => CompoundSpec {
            compound,
            grip_scale: 0.88,
            k_load: 0.11,
            cx: 18.0,
            cy: 17.0,
            relax_long: 0.28,
            relax_lat: 0.32,
        },
        TireCompound::C3 => CompoundSpec {
            compound,
            grip_scale: 1.00,
            k_load: 0.13,
            cx: 20.5,
            cy: 19.5,
            relax_long: 0.26,
            relax_lat: 0.30,
        },
        TireCompound::C5 => CompoundSpec {
            compound,
            grip_scale: 1.14,
            k_load: 0.15,
            cx: 23.0,
            cy: 22.0,
            relax_long: 0.24,
            relax_lat: 0.28,
        },
        TireCompound::Inter => CompoundSpec {
            compound,
            grip_scale: 0.78,
            k_load: 0.09,
            cx: 15.0,
            cy: 14.5,
            relax_long: 0.32,
            relax_lat: 0.35,
        },
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
pub enum TireStatus {
    #[cfg_attr(feature = "std", serde(rename = "GRIP"))]
    Grip = 0,
    #[cfg_attr(feature = "std", serde(rename = "LIFT"))]
    Lift = 1,
    #[cfg_attr(feature = "std", serde(rename = "LOCK"))]
    Lock = 2,
    #[cfg_attr(feature = "std", serde(rename = "SPIN"))]
    Spin = 3,
    #[cfg_attr(feature = "std", serde(rename = "SLIDE"))]
    Slide = 4,
}

impl TireStatus {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Grip => "GRIP",
            Self::Lift => "LIFT",
            Self::Lock => "LOCK",
            Self::Spin => "SPIN",
            Self::Slide => "SLIDE",
        }
    }

    #[must_use]
    pub const fn code(self) -> u8 {
        self as u8
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TireParams {
    pub normal_n: Scalar,
    pub surface_grip: Scalar,
    pub compound: TireCompound,
    pub tire_width: Scalar,
    pub v_patch_x: Scalar,
    pub v_patch_z: Scalar,
    pub fwd_x: Scalar,
    pub fwd_z: Scalar,
    pub right_x: Scalar,
    pub right_z: Scalar,
    pub wheel_omega: Scalar,
    pub wheel_radius: Scalar,
    pub prev_kappa: Scalar,
    pub prev_sigma_y: Scalar,
    pub dt: Scalar,
    pub braking: bool,
    pub driving: bool,
}

impl Default for TireParams {
    fn default() -> Self {
        Self {
            normal_n: 0.0,
            surface_grip: 1.4,
            compound: TireCompound::C3,
            tire_width: TIRE_WIDTH_REF,
            v_patch_x: 0.0,
            v_patch_z: 0.0,
            fwd_x: 1.0,
            fwd_z: 0.0,
            right_x: 0.0,
            right_z: 1.0,
            wheel_omega: 0.0,
            wheel_radius: 0.36,
            prev_kappa: 0.0,
            prev_sigma_y: 0.0,
            dt: 0.002,
            braking: false,
            driving: false,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TireResult {
    pub v_long: Scalar,
    pub v_lat: Scalar,
    pub v_wheel: Scalar,
    pub v_den_x: Scalar,
    pub kappa_ss: Scalar,
    pub sigma_y_ss: Scalar,
    pub next_kappa: Scalar,
    pub next_sigma_y: Scalar,
    pub alpha_rad: Scalar,
    pub alpha_deg: Scalar,
    pub mu_eff: Scalar,
    pub f_max: Scalar,
    pub fx: Scalar,
    pub fy: Scalar,
    pub force_road_x: Scalar,
    pub force_road_z: Scalar,
    pub usage: Scalar,
    pub d_fx_domega: Scalar,
    pub status: TireStatus,
}

impl Default for TireResult {
    fn default() -> Self {
        Self {
            v_long: 0.0,
            v_lat: 0.0,
            v_wheel: 0.0,
            v_den_x: TIRE_V_EPS,
            kappa_ss: 0.0,
            sigma_y_ss: 0.0,
            next_kappa: 0.0,
            next_sigma_y: 0.0,
            alpha_rad: 0.0,
            alpha_deg: 0.0,
            mu_eff: 0.0,
            f_max: 0.0,
            fx: 0.0,
            fy: 0.0,
            force_road_x: 0.0,
            force_road_z: 0.0,
            usage: 0.0,
            d_fx_domega: 0.0,
            status: TireStatus::Grip,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WheelHeading {
    pub fwd_x: Scalar,
    pub fwd_z: Scalar,
    pub right_x: Scalar,
    pub right_z: Scalar,
}

impl Default for WheelHeading {
    fn default() -> Self {
        Self {
            fwd_x: 1.0,
            fwd_z: 0.0,
            right_x: 0.0,
            right_z: 1.0,
        }
    }
}

#[must_use]
pub fn effective_mu(
    normal_n: Scalar,
    surface_grip: Scalar,
    compound: TireCompound,
    tire_width: Scalar,
) -> Scalar {
    let spec = compound_spec(compound);
    let mu_base = if surface_grip.is_finite() {
        scalar::js_max(0.05, surface_grip)
    } else {
        1.4
    };
    let width_ratio = if tire_width.is_finite() && tire_width > 0.1 {
        scalar::clamp(tire_width / TIRE_WIDTH_REF, 0.70, 1.65)
    } else {
        1.0
    };
    let n_ref = TIRE_N_REF * width_ratio;
    let n_ratio = scalar::js_max(normal_n, TIRE_MIN_LOAD_RATIO * n_ref) / n_ref;
    scalar::clamp(
        mu_base * spec.grip_scale * scalar::pow(n_ratio, -spec.k_load),
        0.15,
        2.80,
    )
}

#[must_use]
pub fn peak_force(
    normal_n: Scalar,
    surface_grip: Scalar,
    compound: TireCompound,
    tire_width: Scalar,
) -> Scalar {
    if normal_n <= 0.0 || !normal_n.is_finite() {
        return 0.0;
    }
    effective_mu(normal_n, surface_grip, compound, tire_width) * normal_n
}

#[must_use]
pub fn wheel_heading(q_body: Quat, q_wheel: Option<Quat>) -> WheelHeading {
    let q = q_wheel.map_or(q_body, |wheel| q_body.multiply(wheel));
    let mut fx = 1.0 - 2.0 * (q.y * q.y + q.z * q.z);
    let mut fz = 2.0 * (q.x * q.z - q.w * q.y);
    let length = scalar::js_hypot2(fx, fz);
    if length > 1e-9 {
        fx /= length;
        fz /= length;
    } else {
        fx = 1.0;
        fz = 0.0;
    }
    WheelHeading {
        fwd_x: fx,
        fwd_z: fz,
        right_x: -fz,
        right_z: fx,
    }
}

#[must_use]
pub fn evaluate_corner(params: &TireParams) -> TireResult {
    let mut result = TireResult::default();
    evaluate_corner_into(params, &mut result);
    result
}

pub fn evaluate_corner_into(params: &TireParams, out: &mut TireResult) {
    let spec = compound_spec(params.compound);
    let normal_n = if params.normal_n.is_finite() {
        scalar::js_max(0.0, params.normal_n)
    } else {
        0.0
    };
    let surface_grip = if params.surface_grip.is_finite() {
        params.surface_grip
    } else {
        1.4
    };
    let wheel_omega = if params.wheel_omega.is_finite() {
        params.wheel_omega
    } else {
        0.0
    };
    let wheel_radius = if params.wheel_radius.is_finite() && params.wheel_radius > 0.05 {
        params.wheel_radius
    } else {
        0.36
    };
    let prev_kappa = if params.prev_kappa.is_finite() {
        params.prev_kappa
    } else {
        0.0
    };
    let prev_sigma_y = if params.prev_sigma_y.is_finite() {
        params.prev_sigma_y
    } else {
        0.0
    };
    let dt = if params.dt.is_finite() && params.dt >= 0.0 {
        params.dt
    } else {
        0.002
    };

    let v_long = params.v_patch_x * params.fwd_x + params.v_patch_z * params.fwd_z;
    let v_lat = params.v_patch_x * params.right_x + params.v_patch_z * params.right_z;
    let v_wheel = wheel_omega * wheel_radius;
    let abs_v_long = v_long.abs();
    let abs_v_wheel = v_wheel.abs();
    let v_den_x = scalar::js_max(scalar::js_max(abs_v_long, abs_v_wheel), TIRE_V_EPS);
    let v_den_y = scalar::js_max(abs_v_long, TIRE_V_EPS);
    let kappa_ss = scalar::clamp((v_wheel - v_long) / v_den_x, -2.0, 2.0);
    let sigma_y_ss = scalar::clamp(-v_lat / v_den_y, -2.5, 2.5);
    let v_roll = scalar::js_max(scalar::js_max(abs_v_long, abs_v_wheel), TIRE_ROLL_MIN);
    let ax = if dt > 0.0 {
        1.0 - v8::exp(-(v_roll * dt) / spec.relax_long)
    } else {
        1.0
    };
    let ay = if dt > 0.0 {
        1.0 - v8::exp(-(v_roll * dt) / spec.relax_lat)
    } else {
        1.0
    };
    let alpha_rad = if abs_v_long > 0.15 || v_lat.abs() > 0.05 {
        scalar::atan2(v_lat, scalar::js_max(abs_v_long, 0.5))
    } else {
        0.0
    };

    if normal_n <= 1e-6 {
        *out = TireResult {
            v_long,
            v_lat,
            v_wheel,
            v_den_x,
            kappa_ss,
            sigma_y_ss,
            next_kappa: 0.0,
            next_sigma_y: 0.0,
            alpha_rad,
            alpha_deg: alpha_rad * RAD,
            mu_eff: 0.0,
            f_max: 0.0,
            fx: 0.0,
            fy: 0.0,
            force_road_x: 0.0,
            force_road_z: 0.0,
            usage: 0.0,
            d_fx_domega: 0.0,
            status: TireStatus::Lift,
        };
        return;
    }

    let next_kappa = prev_kappa + ax * (kappa_ss - prev_kappa);
    let next_sigma_y = prev_sigma_y + ay * (sigma_y_ss - prev_sigma_y);
    let mu_eff = effective_mu(normal_n, surface_grip, params.compound, params.tire_width);
    let f_max = mu_eff * normal_n;
    let sx = spec.cx * next_kappa;
    let sy = spec.cy * next_sigma_y;
    let s = scalar::js_hypot2(sx, sy);
    let th = v8::tanh(s);
    let f_comb = f_max * th;
    let mut fx = 0.0;
    let mut fy = 0.0;
    if s > 1e-9 {
        let inv_s = 1.0 / s;
        fx = f_comb * sx * inv_s;
        fy = f_comb * sy * inv_s;
    }
    let sech2 = 1.0 - th * th;
    let d_kappa_dv_wheel = if abs_v_wheel > abs_v_long && abs_v_wheel > TIRE_V_EPS {
        scalar::js_max(abs_v_long, TIRE_V_EPS * 0.25) / (abs_v_wheel * abs_v_wheel)
    } else {
        1.0 / v_den_x
    };
    let d_fx_domega =
        f_max * spec.cx * scalar::js_max(sech2, 0.08) * ax * wheel_radius * d_kappa_dv_wheel;
    let usage = if f_max > 1e-6 {
        scalar::js_hypot2(fx, fy) / f_max
    } else {
        0.0
    };
    let same_dir = v_long * v_wheel >= 0.0;
    let signed_slip = if v_long >= 0.0 {
        next_kappa
    } else {
        -next_kappa
    };
    let lock_by_brake = params.braking
        && (((abs_v_wheel < 0.72 * abs_v_long || !same_dir) && abs_v_wheel <= abs_v_long)
            || (same_dir && signed_slip < -0.25 && abs_v_wheel < 0.78 * abs_v_long));
    let spin_by_slip = (same_dir && abs_v_wheel > abs_v_long + 1.2 && signed_slip > 0.22)
        || (params.driving
            && ((same_dir && abs_v_wheel > scalar::js_max(abs_v_long * 1.22, abs_v_long + 2.0))
                || (!same_dir && abs_v_wheel > 1.5)));
    let status = if normal_n <= 1.0 {
        TireStatus::Lift
    } else if abs_v_long > 1.5 && lock_by_brake {
        TireStatus::Lock
    } else if spin_by_slip {
        TireStatus::Spin
    } else if usage >= 0.90 {
        TireStatus::Slide
    } else {
        TireStatus::Grip
    };

    *out = TireResult {
        v_long,
        v_lat,
        v_wheel,
        v_den_x,
        kappa_ss,
        sigma_y_ss,
        next_kappa,
        next_sigma_y,
        alpha_rad,
        alpha_deg: alpha_rad * RAD,
        mu_eff,
        f_max,
        fx,
        fy,
        force_road_x: fx * params.fwd_x + fy * params.right_x,
        force_road_z: fx * params.fwd_z + fy * params.right_z,
        usage,
        d_fx_domega,
        status,
    };
}

#[cfg(test)]
mod v8_tanh_tests {
    use super::v8;

    #[test]
    fn node22_boundaries_match_math_tanh_by_bits() {
        // Node 22 / V8 12.4 Math.tanh oracle. Inputs are written as bits so
        // the tiny-value, |x|=1, saturation, and signed-zero edges are exact.
        let vectors = [
            (0x0000_0000_0000_0000, 0x0000_0000_0000_0000),
            (0x8000_0000_0000_0000, 0x8000_0000_0000_0000),
            (0x0000_0000_0000_0001, 0x0000_0000_0000_0001),
            (0x3e2f_ffff_ffff_ffff, 0x3e2f_ffff_ffff_ffff),
            (0x3e30_0000_0000_0000, 0x3e30_0000_0000_0000),
            (0x3fb9_9999_9999_999a, 0x3fb9_83d7_795f_413a),
            (0x3fd0_5879_3dd9_7f63, 0x3fcf_ff9b_3e30_a278),
            (0x3fe0_0000_0000_0000, 0x3fdd_9353_d756_8af3),
            (0x3fe1_93dd_97f6_2b6b, 0x3fdf_ffec_abe9_d854),
            (0x3fe9_9999_9999_999a, 0x3fe5_3fca_0a74_8a42),
            (0xbfe9_9999_9999_999a, 0xbfe5_3fca_0a74_8a42),
            (0x3fef_ffff_ffff_ffff, 0x3fe8_5efa_b514_f394),
            (0x3ff0_0000_0000_0000, 0x3fe8_5efa_b514_f394),
            (0xbff0_0000_0000_0000, 0xbfe8_5efa_b514_f394),
            (0x3ff1_9999_9999_999a, 0x3fe9_9db0_1fde_2405),
            (0x4034_0000_0000_0000, 0x3ff0_0000_0000_0000),
            (0x4035_0000_0000_0000, 0x3ff0_0000_0000_0000),
            (0x4036_0000_0000_0000, 0x3ff0_0000_0000_0000),
            (0xc036_0000_0000_0000, 0xbff0_0000_0000_0000),
            (0x7ff0_0000_0000_0000, 0x3ff0_0000_0000_0000),
            (0xfff0_0000_0000_0000, 0xbff0_0000_0000_0000),
            (0x7ff8_0000_0000_0000, 0x7ff8_0000_0000_0000),
        ];
        for (input, expected) in vectors {
            let actual = v8::tanh(f64::from_bits(input)).to_bits();
            assert_eq!(actual, expected, "tanh input bits {input:016x}");
        }
    }

    #[test]
    fn node22_two_thousand_random_outputs_match_digest() {
        // FNV-1a over the little-endian result bits. The expected digest is
        // from the same Node 22 Math.tanh oracle, not from this Rust module.
        let mut state = 0x9e37_79b9_7f4a_7c15_u64;
        let mut random = || {
            state ^= state >> 12;
            state ^= state << 25;
            state ^= state >> 27;
            state = state.wrapping_mul(0x2545_f491_4f6c_dd1d);
            (state >> 11) as f64 / ((1_u64 << 53) as f64)
        };
        let mut digest = 0xcbf2_9ce4_8422_2325_u64;
        for _ in 0..2000 {
            let value = (random() * 2.0 - 1.0) * 2.0;
            for byte in v8::tanh(value).to_bits().to_le_bytes() {
                digest ^= u64::from(byte);
                digest = digest.wrapping_mul(0x0000_0100_0000_01b3);
            }
        }
        assert_eq!(digest, 0xcd8f_bb95_5193_5065);
    }
}
