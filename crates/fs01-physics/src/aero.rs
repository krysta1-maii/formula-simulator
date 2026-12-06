//! Road-frame aerodynamic downforce, drag, and centre of pressure.
//!
//! Direct 07-aero.js port. Equivalent axle loads are telemetry only. The
//! force-input values preserve the two later simApplyForceAt(..., "aero")
//! calls without implementing the R1-4 rigid-body accumulator.

use fs01_math::{scalar, Quat, Scalar, Vec3};

use crate::config::FlatStateV08;

pub const AERO_RHO: Scalar = 1.225;
pub const AERO_BASE_DRAG_SHARE: Scalar = 0.55;
pub const AERO_WING_DRAG_SHARE: Scalar = 0.45;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AeroConfig {
    pub enabled: bool,
    pub rho: Scalar,
    pub ref_cl_a: Scalar,
    pub ref_cd_a: Scalar,
    pub cl_a: Scalar,
    pub cd_a: Scalar,
    pub aero_level: Scalar,
    pub aero_balance_pct: Scalar,
    pub front_share: Scalar,
    pub x_cop: Scalar,
    pub y_cop: Scalar,
    pub z_cop: Scalar,
    pub cop_body: Vec3,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AeroResult {
    pub enabled: bool,
    pub speed: Scalar,
    pub q_bar: Scalar,
    pub cl_a: Scalar,
    pub cd_a: Scalar,
    pub aero_level: Scalar,
    pub aero_balance_pct: Scalar,
    pub x_cop: Scalar,
    pub downforce_n: Scalar,
    pub downforce_front_eq_n: Scalar,
    pub downforce_rear_eq_n: Scalar,
    pub drag_n: Scalar,
    pub downforce_road: Vec3,
    pub drag_road: Vec3,
    pub cop_road: Vec3,
}

impl Default for AeroResult {
    fn default() -> Self {
        Self {
            enabled: true,
            speed: 0.0,
            q_bar: 0.0,
            cl_a: 0.0,
            cd_a: 0.0,
            aero_level: 0.0,
            aero_balance_pct: 44.0,
            x_cop: 0.0,
            downforce_n: 0.0,
            downforce_front_eq_n: 0.0,
            downforce_rear_eq_n: 0.0,
            drag_n: 0.0,
            downforce_road: Vec3::zero(),
            drag_road: Vec3::zero(),
            cop_road: Vec3::zero(),
        }
    }
}

/// One road-frame force and its application point for the future aero bucket.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ForceAtPoint {
    pub point: Vec3,
    pub force: Vec3,
}

/// Inputs, not an implementation of the R1-4 force/moment accumulator.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AeroForceInputs {
    pub downforce: Option<ForceAtPoint>,
    pub drag: Option<ForceAtPoint>,
}

impl AeroResult {
    #[must_use]
    pub fn moment_bucket_inputs(&self, cg: Vec3) -> AeroForceInputs {
        AeroForceInputs {
            downforce: (self.downforce_n > 0.0).then_some(ForceAtPoint {
                point: self.cop_road,
                force: self.downforce_road,
            }),
            drag: (self.drag_n > 0.0).then_some(ForceAtPoint {
                point: cg,
                force: self.drag_road,
            }),
        }
    }
}

#[must_use]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn config_from_source(source: &FlatStateV08, wheelbase: Scalar) -> AeroConfig {
    let ref_cl_a = scalar::clamp(
        if source.aero_ref_cl_a.is_finite() {
            source.aero_ref_cl_a
        } else {
            3.60
        },
        1.0,
        6.0,
    );
    let ref_cd_a = scalar::clamp(
        if source.aero_ref_cd_a.is_finite() {
            source.aero_ref_cd_a
        } else {
            1.10
        },
        0.4,
        2.0,
    );
    let aero_level = scalar::clamp(
        if source.aero_level.is_finite() {
            source.aero_level
        } else {
            65.0
        },
        0.0,
        100.0,
    );
    let aero_balance_pct = scalar::clamp(
        if source.aero_balance.is_finite() {
            source.aero_balance
        } else {
            44.0
        },
        38.0,
        52.0,
    );
    let h_cg = if source.cg_height.is_finite() {
        source.cg_height
    } else {
        0.30
    };
    let wing = aero_level / 100.0;
    let cl_a = ref_cl_a * wing;
    let cd_a = ref_cd_a * (AERO_BASE_DRAG_SHARE + AERO_WING_DRAG_SHARE * wing);
    let front_share = aero_balance_pct / 100.0;
    let x_cop = (front_share - 0.5) * wheelbase;
    AeroConfig {
        enabled: true,
        rho: AERO_RHO,
        ref_cl_a,
        ref_cd_a,
        cl_a,
        cd_a,
        aero_level,
        aero_balance_pct,
        front_share,
        x_cop,
        y_cop: h_cg,
        z_cop: 0.0,
        cop_body: Vec3::new(x_cop, h_cg, 0.0),
    }
}

/// Time-varying aerodynamic disturbance applied only for `t >= t_start` (never at `t = 0` trim).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AeroDisturbance {
    /// Dimensionless downforce scale multiplier (default `1.0`, clamped `[0.0, 2.5]`).
    pub cl_scale: Scalar,
    /// Dynamic front aero balance (CoP) offset in percentage points (default `0.0`, clamped `[-25.0, 25.0]`).
    pub cop_delta_pct: Scalar,
    /// Vehicle wheelbase in meters for recomputing `x_cop`.
    pub wheelbase: Scalar,
}

impl Default for AeroDisturbance {
    fn default() -> Self {
        Self {
            cl_scale: 1.0,
            cop_delta_pct: 0.0,
            wheelbase: 3.40,
        }
    }
}

#[must_use]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn evaluate(
    config: Option<&AeroConfig>,
    body_pos: Vec3,
    q: Quat,
    cg: Vec3,
    velocity: Vec3,
) -> AeroResult {
    let mut result = AeroResult::default();
    evaluate_into(config, body_pos, q, cg, velocity, &mut result);
    result
}

#[must_use]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn evaluate_with_disturbance(
    config: Option<&AeroConfig>,
    body_pos: Vec3,
    q: Quat,
    cg: Vec3,
    velocity: Vec3,
    disturbance: Option<&AeroDisturbance>,
) -> AeroResult {
    let mut result = AeroResult::default();
    evaluate_with_disturbance_into(config, body_pos, q, cg, velocity, disturbance, &mut result);
    result
}

pub fn evaluate_with_disturbance_into(
    config: Option<&AeroConfig>,
    body_pos: Vec3,
    q: Quat,
    cg: Vec3,
    velocity: Vec3,
    disturbance: Option<&AeroDisturbance>,
    out: &mut AeroResult,
) {
    let Some(dist) = disturbance else {
        evaluate_into(config, body_pos, q, cg, velocity, out);
        return;
    };
    let cl_scale = if dist.cl_scale.is_finite() {
        scalar::clamp(dist.cl_scale, 0.0, 2.5)
    } else {
        1.0
    };
    let cop_delta_pct = if dist.cop_delta_pct.is_finite() {
        scalar::clamp(dist.cop_delta_pct, -25.0, 25.0)
    } else {
        0.0
    };
    if cl_scale == 1.0 && cop_delta_pct == 0.0 {
        evaluate_into(config, body_pos, q, cg, velocity, out);
        return;
    }
    let Some(base) = config.filter(|c| c.enabled) else {
        *out = AeroResult {
            enabled: false,
            cop_road: cg,
            ..AeroResult::default()
        };
        return;
    };
    let wheelbase = if dist.wheelbase.is_finite() && dist.wheelbase > 0.5 {
        dist.wheelbase
    } else {
        3.40
    };
    let balance_eff = scalar::clamp(base.aero_balance_pct + cop_delta_pct, 15.0, 85.0);
    let front_share = balance_eff / 100.0;
    let x_cop = (front_share - 0.5) * wheelbase;
    let perturbed = AeroConfig {
        cl_a: base.cl_a * cl_scale,
        aero_level: scalar::clamp(base.aero_level * cl_scale, 0.0, 250.0),
        aero_balance_pct: balance_eff,
        front_share,
        x_cop,
        cop_body: Vec3::new(x_cop, base.y_cop, base.z_cop),
        ..*base
    };
    evaluate_into(Some(&perturbed), body_pos, q, cg, velocity, out);
}

pub fn evaluate_into(
    config: Option<&AeroConfig>,
    body_pos: Vec3,
    q: Quat,
    cg: Vec3,
    velocity: Vec3,
    out: &mut AeroResult,
) {
    let Some(config) = config.filter(|config| config.enabled) else {
        *out = AeroResult {
            enabled: false,
            cop_road: cg,
            ..AeroResult::default()
        };
        return;
    };

    let local = config.cop_body;
    let tx = 2.0 * (q.y * local.z - q.z * local.y);
    let ty = 2.0 * (q.z * local.x - q.x * local.z);
    let tz = 2.0 * (q.x * local.y - q.y * local.x);
    let rx = local.x + q.w * tx + (q.y * tz - q.z * ty);
    let ry = local.y + q.w * ty + (q.z * tx - q.x * tz);
    let rz = local.z + q.w * tz + (q.x * ty - q.y * tx);
    let cop_road = Vec3::new(body_pos.x + rx, body_pos.y + ry, body_pos.z + rz);

    let vx = velocity.x;
    let vz = velocity.z;
    let v_sq = vx * vx + vz * vz;
    let speed = scalar::sqrt(v_sq);
    let rho = if config.rho.is_finite() {
        config.rho
    } else {
        AERO_RHO
    };
    let q_bar = 0.5 * rho * v_sq;
    let downforce_n = q_bar * config.cl_a;
    let drag_n = q_bar * config.cd_a;
    let drag_coeff = -0.5 * rho * config.cd_a * speed;
    let drag_road = Vec3::new(
        if speed > 1e-12 { drag_coeff * vx } else { 0.0 },
        0.0,
        if speed > 1e-12 { drag_coeff * vz } else { 0.0 },
    );

    *out = AeroResult {
        enabled: true,
        speed,
        q_bar,
        cl_a: config.cl_a,
        cd_a: config.cd_a,
        aero_level: config.aero_level,
        aero_balance_pct: config.aero_balance_pct,
        x_cop: config.x_cop,
        downforce_n,
        downforce_front_eq_n: config.front_share * downforce_n,
        downforce_rear_eq_n: (1.0 - config.front_share) * downforce_n,
        drag_n,
        downforce_road: Vec3::new(0.0, -downforce_n, 0.0),
        drag_road,
        cop_road,
    };
}
