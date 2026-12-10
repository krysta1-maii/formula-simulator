use fs01_math::{scalar, Quat, Scalar};

use crate::config::{TireCompound, DEFAULT_SURFACE_GRIP, MIN_SURFACE_GRIP, RAD};

pub const TIRE_N_REF: Scalar = 3000.0;
pub const TIRE_MU_MAX: Scalar = 2.80;
pub const TIRE_WIDTH_REF: Scalar = 0.305;
pub const TIRE_V_EPS: Scalar = 0.8;
pub const TIRE_ROLL_MIN: Scalar = 0.5;
pub const TIRE_MIN_LOAD_RATIO: Scalar = 0.25;
pub const TIRE_K_GAMMA_LOSS: Scalar = 1.0;
pub const TIRE_K_CY: Scalar = 0.16;
pub const TIRE_K_GAMMA: Scalar = 0.10;
pub const TIRE_CY_SCALE_MIN: Scalar = 0.65;
pub const TIRE_CY_SCALE_MAX: Scalar = 1.35;
pub const COMPOUNDS: [TireCompound; 4] = [
    TireCompound::C1,
    TireCompound::C3,
    TireCompound::C5,
    TireCompound::Inter,
];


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
            grip_scale: 0.94,
            k_load: 0.08,
            cx: 18.0,
            cy: 17.0,
            relax_long: 0.28,
            relax_lat: 0.32,
        },
        TireCompound::C3 => CompoundSpec {
            compound,
            grip_scale: 1.00,
            k_load: 0.09,
            cx: 20.5,
            cy: 19.5,
            relax_long: 0.26,
            relax_lat: 0.30,
        },
        TireCompound::C5 => CompoundSpec {
            compound,
            grip_scale: 1.07,
            k_load: 0.10,
            cx: 23.0,
            cy: 22.0,
            relax_long: 0.24,
            relax_lat: 0.28,
        },
        TireCompound::Inter => CompoundSpec {
            compound,
            grip_scale: 0.78,
            k_load: 0.07,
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
    pub sin_gamma: Scalar,
}

impl Default for TireParams {
    fn default() -> Self {
        Self {
            normal_n: 0.0,
            surface_grip: DEFAULT_SURFACE_GRIP,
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
            sin_gamma: 0.0,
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

impl TireResult {
    #[must_use]
    pub const fn empty() -> Self {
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

impl Default for TireResult {
    fn default() -> Self {
        Self::empty()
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
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn effective_mu(
    normal_n: Scalar,
    surface_grip: Scalar,
    compound: TireCompound,
    tire_width: Scalar,
) -> Scalar {
    let spec = compound_spec(compound);
    let mu_base = if surface_grip.is_finite() {
        scalar::js_max(MIN_SURFACE_GRIP, surface_grip)
    } else {
        DEFAULT_SURFACE_GRIP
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
        MIN_SURFACE_GRIP,
        TIRE_MU_MAX,
    )
}

#[must_use]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn effective_mu_with_camber(
    normal_n: Scalar,
    surface_grip: Scalar,
    compound: TireCompound,
    tire_width: Scalar,
    sin_gamma: Scalar,
) -> Scalar {
    let mu0 = effective_mu(normal_n, surface_grip, compound, tire_width);
    let sg = if sin_gamma.is_finite() {
        scalar::clamp(sin_gamma, -1.0, 1.0)
    } else {
        0.0
    };
    let eta = scalar::js_max(0.0, 1.0 - TIRE_K_GAMMA_LOSS * sg * sg);
    mu0 * eta
}

#[must_use]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn effective_cy(
    normal_n: Scalar,
    compound: TireCompound,
    tire_width: Scalar,
) -> Scalar {
    let spec = compound_spec(compound);
    let width_ratio = if tire_width.is_finite() && tire_width > 0.1 {
        scalar::clamp(tire_width / TIRE_WIDTH_REF, 0.70, 1.65)
    } else {
        1.0
    };
    let n_ref = TIRE_N_REF * width_ratio;
    let n_ratio = scalar::js_max(normal_n, TIRE_MIN_LOAD_RATIO * n_ref) / n_ref;
    let scale = scalar::clamp(
        scalar::pow(n_ratio, -TIRE_K_CY),
        TIRE_CY_SCALE_MIN,
        TIRE_CY_SCALE_MAX,
    );
    spec.cy * scale
}

#[must_use]
#[inline]
pub fn camber_slip_offset(sin_gamma: Scalar) -> Scalar {
    if sin_gamma.is_finite() {
        TIRE_K_GAMMA * scalar::clamp(sin_gamma, -1.0, 1.0)
    } else {
        0.0
    }
}

#[must_use]
#[inline]
pub fn camber_slip_offset_at_speed(
    sin_gamma: Scalar,
    v_long: Scalar,
    v_wheel: Scalar,
) -> Scalar {
    let base = camber_slip_offset(sin_gamma);
    if base == 0.0 {
        return 0.0;
    }
    let abs_long = if v_long.is_finite() { v_long.abs() } else { 0.0 };
    let abs_wheel = if v_wheel.is_finite() {
        v_wheel.abs()
    } else {
        0.0
    };
    let v_roll = scalar::js_max(abs_long, abs_wheel);
    if v_roll <= 0.0 {
        return 0.0;
    }
    let r = scalar::clamp(v_roll / TIRE_V_EPS, 0.0, 1.0);
    base * (r * r * (3.0 - 2.0 * r))
}

#[must_use]
#[cfg_attr(target_arch = "wasm32", inline(never))]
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
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn peak_force_with_camber(
    normal_n: Scalar,
    surface_grip: Scalar,
    compound: TireCompound,
    tire_width: Scalar,
    sin_gamma: Scalar,
) -> Scalar {
    if normal_n <= 0.0 || !normal_n.is_finite() {
        return 0.0;
    }
    effective_mu_with_camber(normal_n, surface_grip, compound, tire_width, sin_gamma) * normal_n
}

#[must_use]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn wheel_heading(q_body: Quat, q_wheel: Option<Quat>) -> WheelHeading {
    let q = q_wheel.map_or(q_body, |wheel| q_body.multiply(wheel));
    let mut fx = 1.0 - 2.0 * (q.x * q.x + q.y * q.y);
    let mut fz = -2.0 * (q.x * q.z + q.w * q.y);
    let length = scalar::js_hypot2(fx, fz);
    if length.is_finite() && length > 1e-9 {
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
        DEFAULT_SURFACE_GRIP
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
        1.0 - scalar::exp(-(v_roll * dt) / spec.relax_long)
    } else {
        1.0
    };
    let ay = if dt > 0.0 {
        1.0 - scalar::exp(-(v_roll * dt) / spec.relax_lat)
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
    let mu_eff = effective_mu_with_camber(
        normal_n,
        surface_grip,
        params.compound,
        params.tire_width,
        params.sin_gamma,
    );
    let f_max = mu_eff * normal_n;
    let cy_eff = effective_cy(normal_n, params.compound, params.tire_width);
    let sigma_y_eff = next_sigma_y + camber_slip_offset_at_speed(params.sin_gamma, v_long, v_wheel);
    let sx = spec.cx * next_kappa;
    let sy = cy_eff * sigma_y_eff;
    let s = scalar::js_hypot2(sx, sy);
    let th = scalar::tanh(s);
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
