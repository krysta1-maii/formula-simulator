use crate::{
    aero,
    config::{
        BoundaryConditionV1, MotionClassification, PhysicsInputV1, DESIGN_RIDE_HEIGHT_F,
        DESIGN_RIDE_HEIGHT_R, EFFECTIVE_ZERO_SPEED_KPH, GRAVITY, RAD, STRAIGHT_LINE_LAT_G_EPS,
    },
    driveline::{
        DRIVELINE_MAX_OMEGA, DRIVELINE_POWER_KNEE_RAD, DRIVELINE_ROLL_RESIST, DRIVELINE_SPIN_DAMP,
    },
    dynamics::{
        evaluate_markov_derivatives_into, evaluate_markov_from_suspension_into,
        evaluate_markov_suspension_into, quat_from_euler, rotate_inverse, MarkovDerivatives,
        MarkovState, MarkovSuspensionCache,
    },
    static_solver::{compute_static, Pair, StaticReference},
    suspension::CornerSeed,
    tire::TIRE_V_EPS,
    Axle,
};
#[cfg(feature = "std")]
use core::fmt::{self, Write as _};
use fs01_math::{scalar, Scalar, Vec3};

pub const TRIM_MAX_RACK_M: Scalar = 0.0335;
pub const TRIM_MAX_KAPPA: Scalar = 0.32;
pub const TRIM_MAX_USAGE: Scalar = 0.992;

#[inline]
fn finite_or(value: Scalar, fallback: Scalar) -> Scalar {
    if value.is_finite() {
        value
    } else {
        fallback
    }
}

#[inline]
fn pedal_to_throttle_brake(pedal: Scalar) -> (Scalar, Scalar) {
    if pedal > 0.0 {
        (scalar::clamp(pedal, 0.0, 1.0), 0.0)
    } else if pedal < 0.0 {
        (0.0, scalar::clamp(-pedal, 0.0, 1.0))
    } else {
        (0.0, 0.0)
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct ActuatorCommand {
    pub rack_shift_m: Scalar,
    pub throttle: Scalar,
    pub brake: Scalar,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct InitialEquilibrium {
    pub x0: TrimState,
    pub u0: ActuatorCommand,
    pub yaw_rate_per_rack_rad_s_m: Scalar,
    pub speed_ms: Scalar,
    pub curvature_inv_m: Scalar,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum InitialOperatingMode {
    Static {
        slope_deg: Scalar,
        bank_deg: Scalar,
    },
    Straight {
        speed_kph: Scalar,
        slope_deg: Scalar,
        hold_cruise_pedal: bool,
    },
    FlatSteadyCorner {
        speed_kph: Scalar,
        target_lat_g: Scalar,
    },
}

impl InitialOperatingMode {
    #[must_use]
    pub fn from_boundary(boundary: &BoundaryConditionV1) -> Self {
        let b = boundary.normalized();
        let speed_kph = scalar::js_max(0.0, finite_or(b.speed_kph, 0.0));
        let slope_deg = finite_or(b.slope_deg, 0.0);
        let bank_deg = finite_or(b.bank_deg, 0.0);
        if speed_kph <= EFFECTIVE_ZERO_SPEED_KPH {
            Self::Static {
                slope_deg,
                bank_deg,
            }
        } else if b.target_lat_g.is_finite() && b.target_lat_g.abs() > STRAIGHT_LINE_LAT_G_EPS {
            Self::FlatSteadyCorner {
                speed_kph,
                target_lat_g: b.target_lat_g,
            }
        } else {
            Self::Straight {
                speed_kph,
                slope_deg,
                hold_cruise_pedal: b.speed_hold,
            }
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum LimitingAxle {
    Front,
    Rear,
}

impl LimitingAxle {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Front => "front",
            Self::Rear => "rear",
        }
    }

    #[must_use]
    pub const fn to_axle(self) -> Axle {
        match self {
            Self::Front => Axle::Front,
            Self::Rear => Axle::Rear,
        }
    }
}

impl From<Axle> for LimitingAxle {
    fn from(axle: Axle) -> Self {
        match axle {
            Axle::Front => Self::Front,
            Axle::Rear => Self::Rear,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TrimLimitExceeded {
    pub requested_lat_g_abs: Scalar,
    pub max_achievable_lat_g_abs: Scalar,
    pub limiting_axle: Option<LimitingAxle>,
}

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
        Self::try_from_str(value)
    }
}

#[cfg(feature = "std")]
impl fmt::Write for TrimLabel {
    fn write_str(&mut self, value: &str) -> fmt::Result {
        if self.push_str(value) {
            Ok(())
        } else {
            Err(fmt::Error)
        }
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

fn write_js_fixed(output: &mut TrimLabel, value: Scalar, digits: u32) -> bool {
    let scale = match digits {
        2 => 100_u64,
        3 => 1000_u64,
        _ => return false,
    };
    if !value.is_finite() || value.abs() >= 1e15 || (value < 0.0 && !output.push_byte(b'-')) {
        return false;
    }
    let rounded = scalar::floor(value.abs() * (scale as Scalar) + 0.5) as u64;
    let (mut integer, frac) = (rounded / scale, rounded % scale);
    let mut buf = [b'0'; 24];
    let mut len = usize::from(integer == 0);
    while integer > 0 {
        buf[len] = b'0' + (integer % 10) as u8;
        integer /= 10;
        len += 1;
    }
    buf[..len].reverse();
    if !buf[..len].iter().all(|&b| output.push_byte(b)) || !output.push_byte(b'.') {
        return false;
    }
    let mut div = scale / 10;
    while div > 0 {
        if !output.push_byte(b'0' + ((frac / div) % 10) as u8) {
            return false;
        }
        div /= 10;
    }
    true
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
    pub equilibrium: Option<InitialEquilibrium>,
    pub limit_exceeded: Option<TrimLimitExceeded>,
    pub aero: TrimAero,
    pub ride_height_mm: Pair,
    pub bottomed: bool,
    pub residual: Scalar,
    pub iterations: u32,
}

impl Default for TrimResult {
    fn default() -> Self {
        Self {
            classification: MotionClassification::Static,
            feasible: false,
            reason: None,
            limit_axle: None,
            limit_label: TrimLabel::empty(),
            speed_kph: 0.0,
            target_lat_g: 0.0,
            achieved_lat_g: 0.0,
            max_lat_g: 0.0,
            corner_radius_m: 0.0,
            u0: TrimControl::default(),
            x0: TrimState::default(),
            equilibrium: None,
            limit_exceeded: None,
            aero: TrimAero::default(),
            ride_height_mm: Pair {
                front: 0.0,
                rear: 0.0,
            },
            bottomed: false,
            residual: 0.0,
            iterations: 0,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TrimWarmStart {
    pub z: [Scalar; 6],
    pub wheel_omega: [Scalar; 4],
    pub kappa: [Scalar; 4],
    pub sigma_y: [Scalar; 4],
    pub corner_seed: [Option<CornerSeed>; 4],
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

#[allow(clippy::needless_range_loop, clippy::neg_cmp_op_on_partial_ord)]
#[inline(never)]
fn solve_linear_n(n: usize, a: &mut [[Scalar; 6]; 6], b: &mut [Scalar; 6]) -> bool {
    for col in 0..n {
        let mut pivot = col;
        let mut best = a[col][col].abs();
        for (row, vals) in a.iter().enumerate().take(n).skip(col + 1) {
            if vals[col].abs() > best {
                best = vals[col].abs();
                pivot = row;
            }
        }
        if !(best > 1e-12) || !best.is_finite() {
            return false;
        }
        if pivot != col {
            a.swap(pivot, col);
            b.swap(pivot, col);
        }
        let diag = a[col][col];
        for row in col + 1..n {
            let factor = a[row][col] / diag;
            if factor != 0.0 {
                for c in col..n {
                    a[row][c] -= factor * a[col][c];
                }
                b[row] -= factor * b[col];
            }
        }
    }
    for row in (0..n).rev() {
        let mut sum = b[row];
        for c in row + 1..n {
            sum -= a[row][c] * b[c];
        }
        let val = sum / a[row][row];
        if !val.is_finite() {
            return false;
        }
        b[row] = val;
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
    let (mut a, mut b) = ([[0.0; 6]; 6], [0.0; 6]);
    for r in 0..N {
        b[r] = rhs[r];
        a[r][..N].copy_from_slice(&matrix[r]);
    }
    solve_linear_n(N, &mut a, &mut b).then(|| core::array::from_fn(|i| b[i]))
}

#[derive(Clone, Copy, Debug, Default)]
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
    front_brake_saturated: bool,
    aero: aero::AeroResult,
}

struct SolverContext<'a> {
    reference: &'a StaticReference,
    aero: aero::AeroConfig,
    seeds: [Option<CornerSeed>; 4],
    wheel_omega: [Scalar; 4],
    susp: MarkovSuspensionCache,
    deriv: MarkovDerivatives,
}

impl<'a> SolverContext<'a> {
    fn new(reference: &'a StaticReference) -> Self {
        Self {
            reference,
            aero: aero::config_from_axles(&reference.input, reference.dims.x_r, reference.dims.l),
            seeds: [None; 4],
            wheel_omega: [0.0; 4],
            susp: MarkovSuspensionCache::default(),
            deriv: MarkovDerivatives::default(),
        }
    }

    fn wheel_radius(&self) -> Scalar {
        if self.reference.dims.r > 0.05 {
            self.reference.dims.r
        } else {
            0.355
        }
    }

    fn max_drive_torque(&self) -> Scalar {
        finite_or(self.reference.input.vehicle.max_drive_torque, 4200.0)
    }

    fn max_brake_torque(&self) -> Scalar {
        scalar::js_max(0.0, finite_or(self.reference.input.vehicle.max_brake_torque, 14000.0))
    }

    fn eval_wheels_step(
        &mut self,
        susp: &MarkovSuspensionCache,
        vel: Vec3,
        omega_body: Vec3,
        u: ActuatorCommand,
    ) {
        evaluate_markov_from_suspension_into(
            self.reference,
            &self.aero,
            susp,
            vel,
            omega_body,
            self.wheel_omega,
            u,
            &mut self.deriv,
        );
    }

    #[allow(clippy::too_many_arguments)]
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn solve_wheels_on(
        &mut self,
        susp: &MarkovSuspensionCache,
        v0: Scalar,
        r0: Scalar,
        beta: Scalar,
        pedal: Scalar,
        tight: bool,
        out: &mut EvalPack,
    ) {
        let wheel_radius = self.wheel_radius();
        let max_drive = self.max_drive_torque();
        let vel = Vec3::new(v0 * scalar::cos(beta), 0.0, v0 * scalar::sin(beta));
        let omega_body = rotate_inverse(susp.q, Vec3::new(0.0, r0, 0.0));
        let (throttle_cmd, brake_cmd) = pedal_to_throttle_brake(pedal);
        let u = ActuatorCommand {
            rack_shift_m: susp.rack_shift,
            throttle: throttle_cmd,
            brake: brake_cmd,
        };
        let nominal = v0 / wheel_radius;
        for w in &mut self.wheel_omega {
            if !w.is_finite() || *w <= 0.0 {
                *w = nominal;
            }
        }
        self.eval_wheels_step(susp, vel, omega_body, u);

        let (mut w_lo, mut w_hi) = ([0.0; 4], [0.0; 4]);
        for i in 0..4 {
            let vl = self.deriv.eval.corners[i].tire.v_long;
            let hi_v = scalar::js_max(vl / (1.0 - TRIM_MAX_KAPPA), vl + TRIM_MAX_KAPPA * TIRE_V_EPS);
            let lo_v = scalar::js_min(vl * (1.0 - TRIM_MAX_KAPPA), vl - TRIM_MAX_KAPPA * TIRE_V_EPS);
            w_hi[i] = scalar::clamp(hi_v / wheel_radius, -DRIVELINE_MAX_OMEGA, DRIVELINE_MAX_OMEGA);
            w_lo[i] = scalar::clamp(lo_v / wheel_radius, -DRIVELINE_MAX_OMEGA, DRIVELINE_MAX_OMEGA);
            if w_lo[i] > w_hi[i] {
                let mid = scalar::clamp(vl / wheel_radius, -DRIVELINE_MAX_OMEGA, DRIVELINE_MAX_OMEGA);
                w_lo[i] = mid;
                w_hi[i] = mid;
            }
            self.wheel_omega[i] = scalar::clamp(self.wheel_omega[i], w_lo[i], w_hi[i]);
        }

        let (mut lo, mut hi) = (w_lo, w_hi);
        let (mut has_lo, mut has_hi) = ([false; 4], [false; 4]);
        let (mut prev_w, mut prev_tau) = (self.wheel_omega, self.deriv.wheel_torque_residual);
        let (tau_tol, max_w_iter) = if tight { (1e-13, 16) } else { (1e-5, 6) };
        for iter in 0..max_w_iter {
            let mut all_settled = true;
            let mut next_w = self.wheel_omega;
            for i in 0..4 {
                let corner = &self.deriv.eval.corners[i];
                let cur = self.wheel_omega[i];
                if corner.force <= 1e-6 {
                    let wf = scalar::clamp(corner.tire.v_long / wheel_radius, w_lo[i], w_hi[i]);
                    if (wf - cur).abs() > 1e-12 {
                        next_w[i] = wf;
                        all_settled = false;
                    }
                    continue;
                }
                let tau = self.deriv.wheel_torque_residual[i];
                if tau.abs() <= tau_tol
                    || (tau > 0.0 && (cur - w_hi[i]).abs() <= 1e-12)
                    || (tau < 0.0 && (cur - w_lo[i]).abs() <= 1e-12)
                {
                    continue;
                }
                if tau > 0.0 {
                    if !has_lo[i] || cur > lo[i] {
                        lo[i] = cur;
                        has_lo[i] = true;
                    }
                } else if !has_hi[i] || cur < hi[i] {
                    hi[i] = cur;
                    has_hi[i] = true;
                }
                if has_lo[i] && has_hi[i] {
                    let mid = 0.5 * (lo[i] + hi[i]);
                    if mid <= lo[i] || mid >= hi[i] {
                        continue;
                    }
                }
                let analytic = -(corner.tire.d_fx_domega * wheel_radius + DRIVELINE_SPIN_DAMP);
                let dw = cur - prev_w[i];
                let slope = if iter > 0 && dw.abs() > 1e-12 {
                    let sec = (tau - prev_tau[i]) / dw;
                    if sec.is_finite() && sec < -1e-6 {
                        sec
                    } else {
                        analytic
                    }
                } else {
                    analytic
                };
                let denom = if slope.is_finite() && slope < -1e-6 {
                    slope
                } else {
                    -1.0
                };
                let mut cand = cur + scalar::clamp(-tau / denom, -25.0, 25.0);
                if cand == cur {
                    continue;
                }
                if !cand.is_finite() || cand <= lo[i] || cand >= hi[i] {
                    cand = if has_lo[i] && has_hi[i] {
                        0.5 * (lo[i] + hi[i])
                    } else if tau > 0.0 {
                        w_hi[i]
                    } else {
                        w_lo[i]
                    };
                }
                let clamped = scalar::clamp(cand, w_lo[i], w_hi[i]);
                if clamped != cur {
                    next_w[i] = clamped;
                    all_settled = false;
                }
            }
            if all_settled {
                break;
            }
            prev_w = self.wheel_omega;
            prev_tau = self.deriv.wheel_torque_residual;
            self.wheel_omega = next_w;
            self.eval_wheels_step(susp, vel, omega_body, u);
        }

        let rear_sat = (2..4).any(|i| {
            let c = &self.deriv.eval.corners[i];
            (c.force > 1e-6 && self.deriv.wheel_torque_residual[i].abs() > 1e-2)
                || c.tire.kappa_ss.abs() > TRIM_MAX_KAPPA - 1e-6
                || !self.wheel_omega[i].is_finite()
        });
        let front_sat = brake_cmd > 0.0
            && (0..2).any(|i| {
                let c = &self.deriv.eval.corners[i];
                (c.force > 1e-6 && self.deriv.wheel_torque_residual[i].abs() > 1e-2)
                    || c.tire.kappa_ss.abs() > TRIM_MAX_KAPPA - 1e-6
                    || !self.wheel_omega[i].is_finite()
            });
        let mut res6 = [
            self.deriv.force_residual.x,
            self.deriv.force_residual.y,
            self.deriv.force_residual.z,
            self.deriv.moment_residual.x,
            self.deriv.moment_residual.y,
            self.deriv.moment_residual.z,
        ];
        if pedal > 1.0 {
            let avg = scalar::js_max(1.0, 0.5 * (self.wheel_omega[2] + self.wheel_omega[3]));
            let pf = if avg > DRIVELINE_POWER_KNEE_RAD {
                DRIVELINE_POWER_KNEE_RAD / avg
            } else {
                1.0
            };
            res6[0] += ((pedal - 1.0) * max_drive * pf) / wheel_radius;
        } else if pedal < -1.0 {
            res6[0] += ((pedal + 1.0) * scalar::js_max(self.max_brake_torque(), 1.0)) / wheel_radius;
        }
        for (i, c) in self.deriv.eval.corners.iter().enumerate() {
            out.corner_rel_y[i] = c.corner_rel_y;
            out.remaining_gap_mm[i] = c.remaining_gap_mm;
            out.corner_force[i] = c.force;
            out.tire_usage[i] = c.tire.usage;
            out.tire_alpha_deg[i] = c.tire.alpha_deg;
            out.kappas[i] = c.tire.kappa_ss;
            out.sigma_ys[i] = c.tire.sigma_y_ss;
        }
        out.front_steer_rad = susp.front_steer_rad;
        out.solver_ok = susp.solver_ok;
        out.res6 = res6;
        out.omegas = self.wheel_omega;
        out.rear_traction_saturated = rear_sat;
        out.front_brake_saturated = front_sat;
        out.aero = self.deriv.eval.aero;
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn eval_full(
        &mut self,
        v0: Scalar,
        r0: Scalar,
        z: [Scalar; 6],
        is_corner: bool,
        tight: bool,
        out: &mut EvalPack,
    ) {
        let beta = if is_corner { z[3] } else { 0.0 };
        let rack = if is_corner { z[4] } else { 0.0 };
        evaluate_markov_suspension_into(
            self.reference,
            z[0],
            z[1],
            z[2],
            rack,
            &mut self.seeds,
            &mut self.susp,
        );
        let susp = self.susp;
        self.solve_wheels_on(&susp, v0, r0, beta, z[5], tight, out);
    }
}

fn residual_norm(values: &[Scalar]) -> Scalar {
    let mut out = 0.0;
    for &v in values {
        if !v.is_finite() {
            return Scalar::INFINITY;
        }
        out = scalar::js_max(out, v.abs());
    }
    out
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
    central_odd: bool,
}

type Jac6 = [[Scalar; 6]; 6];

struct NewtonOutcome {
    z: [Scalar; 6],
    eval: EvalPack,
    norm: Scalar,
    iterations: u32,
    jacobian: Option<Jac6>,
}

#[inline(never)]
fn damped_newton_trim(
    ctx: &mut SolverContext<'_>,
    v0: Scalar,
    mut z: [Scalar; 6],
    spec: &NewtonTrimSpec,
) -> NewtonOutcome {
    let n = spec.n;
    let tight = spec.norm_tol < 1e-6;
    let (mut current, mut cand, mut cand_m) =
        (EvalPack::default(), EvalPack::default(), EvalPack::default());
    ctx.eval_full(v0, spec.r0, z, spec.solve_beta, tight, &mut current);
    let mut residual = [0.0; 6];
    for row in 0..n {
        residual[row] = current.res6[spec.res_idx[row]];
    }
    let mut norm = residual_norm(&residual[..n]);
    let mut iterations = 0u32;
    let mut last_jacobian = None;

    for iter in 0..spec.max_iter {
        if norm < spec.norm_tol {
            break;
        }
        iterations = iter as u32 + 1;
        let (base_seeds, base_omegas, base_susp) = (ctx.seeds, ctx.wheel_omega, ctx.susp);
        let mut jacobian = [[0.0; 6]; 6];
        let mut right = core::array::from_fn(|r| if r < n { -residual[r] } else { 0.0 });
        let use_polish = tight && norm < 1e-6;
        let eval_col = |ctx: &mut SolverContext<'_>, idx: usize, delta: Scalar, out: &mut EvalPack| {
            let mut zp = z;
            zp[idx] += delta;
            ctx.wheel_omega = base_omegas;
            if matches!(idx, 3 | 5) {
                let beta = if spec.solve_beta { zp[3] } else { 0.0 };
                ctx.solve_wheels_on(&base_susp, v0, spec.r0, beta, zp[5], tight, out);
            } else {
                ctx.seeds = base_seeds;
                ctx.eval_full(v0, spec.r0, zp, spec.solve_beta, tight, out);
            }
        };

        for col in 0..n {
            let (idx, eps) = (spec.active[col], spec.eps[col]);
            let use_central = (spec.central_odd && matches!(idx, 2..=4)) || use_polish;
            eval_col(ctx, idx, eps, &mut cand);
            if use_central {
                eval_col(ctx, idx, -eps, &mut cand_m);
                let inv = 0.5 / eps;
                for row in 0..n {
                    let ri = spec.res_idx[row];
                    jacobian[row][col] = (cand.res6[ri] - cand_m.res6[ri]) * inv;
                }
            } else {
                for row in 0..n {
                    jacobian[row][col] = (cand.res6[spec.res_idx[row]] - residual[row]) / eps;
                }
            }
        }
        (ctx.seeds, ctx.wheel_omega, ctx.susp) = (base_seeds, base_omegas, base_susp);
        last_jacobian = Some(jacobian);

        let mut aug = jacobian;
        if !solve_linear_n(n, &mut aug, &mut right) {
            break;
        }
        let mut step_tiny = norm < 1e-10;
        let mut step_scale = 1.0;
        for (col, &rhs) in right.iter().enumerate().take(n) {
            if rhs.abs() > 4.0 * Scalar::EPSILON * scalar::js_max(1e-6, z[spec.active[col]].abs()) {
                step_tiny = false;
            }
            if rhs.abs() > spec.max_step[col] {
                step_scale = scalar::js_min(step_scale, spec.max_step[col] / rhs.abs());
            }
        }
        if step_tiny {
            break;
        }
        let mut accepted = false;
        let cur_l2: Scalar = residual[..n].iter().map(|v| v * v).sum();
        let max_ls = if tight { 6 } else { 4 };
        for ls in 0..max_ls {
            let alpha = step_scale * scalar::pow(0.5, ls as Scalar);
            let mut trial_z = z;
            for (col, &rhs) in right.iter().enumerate().take(n) {
                let idx = spec.active[col];
                trial_z[idx] = scalar::clamp(
                    trial_z[idx] + alpha * rhs,
                    spec.clamp_min[col],
                    spec.clamp_max[col],
                );
            }
            ctx.seeds = base_seeds;
            ctx.wheel_omega = base_omegas;
            ctx.eval_full(v0, spec.r0, trial_z, spec.solve_beta, tight, &mut cand);
            let mut trial_res = [0.0; 6];
            for row in 0..n {
                trial_res[row] = cand.res6[spec.res_idx[row]];
            }
            let trial_norm = residual_norm(&trial_res[..n]);
            let trial_l2: Scalar = trial_res[..n].iter().map(|v| v * v).sum();
            let improved = if norm < 1e-9 {
                trial_norm < 0.75 * norm || (use_polish && trial_l2 < 0.56 * cur_l2)
            } else {
                trial_norm < norm || (use_polish && trial_l2 < cur_l2)
            };
            if improved {
                (z, current, residual, norm, accepted) =
                    (trial_z, cand, trial_res, trial_norm, true);
                break;
            }
        }
        if !accepted {
            (ctx.seeds, ctx.wheel_omega, ctx.susp) = (base_seeds, base_omegas, base_susp);
            break;
        }
    }
    NewtonOutcome {
        z,
        eval: current,
        norm,
        iterations,
        jacobian: last_jacobian,
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn compute_yaw_rate_per_rack(
    ctx: &mut SolverContext<'_>,
    v0: Scalar,
    r0: Scalar,
    z: [Scalar; 6],
    is_corner: bool,
    jacobian_6x6: Option<Jac6>,
) -> Scalar {
    if !v0.is_finite() || v0 <= 0.1 {
        return 0.0;
    }
    let eps = 1e-5;
    let (base_seeds, base_omegas, base_susp) = (ctx.seeds, ctx.wheel_omega, ctx.susp);
    let beta0 = if is_corner { z[3] } else { 0.0 };
    let pedal0 = scalar::clamp(z[5], -1.0, 1.0);
    let (mut rp, mut rm) = (EvalPack::default(), EvalPack::default());
    ctx.wheel_omega = base_omegas;
    ctx.solve_wheels_on(&base_susp, v0, r0 + eps, beta0, pedal0, false, &mut rp);
    ctx.wheel_omega = base_omegas;
    ctx.solve_wheels_on(&base_susp, v0, r0 - eps, beta0, pedal0, false, &mut rm);
    if let Some(mut aug) = jacobian_6x6 {
        let mut rhs = core::array::from_fn(|i| -(rp.res6[i] - rm.res6[i]) / (2.0 * eps));
        ctx.wheel_omega = base_omegas;
        if solve_linear_n(6, &mut aug, &mut rhs) && rhs[4].is_finite() && rhs[4].abs() > 1e-9 {
            return 1.0 / rhs[4];
        }
    }

    let (mut bp, mut bm, mut sp, mut sm) = (
        EvalPack::default(),
        EvalPack::default(),
        EvalPack::default(),
        EvalPack::default(),
    );
    ctx.wheel_omega = base_omegas;
    ctx.solve_wheels_on(&base_susp, v0, r0, beta0 + eps, pedal0, false, &mut bp);
    ctx.wheel_omega = base_omegas;
    ctx.solve_wheels_on(&base_susp, v0, r0, beta0 - eps, pedal0, false, &mut bm);
    let mut zs = z;
    zs[3] = beta0;
    let s0 = if is_corner { z[4] } else { 0.0 };
    for (delta, slot) in [(eps, &mut sp), (-eps, &mut sm)] {
        zs[4] = s0 + delta;
        ctx.seeds = base_seeds;
        ctx.wheel_omega = base_omegas;
        ctx.eval_full(v0, r0, zs, true, false, slot);
    }
    (ctx.seeds, ctx.wheel_omega, ctx.susp) = (base_seeds, base_omegas, base_susp);

    let inv = 0.5 / eps;
    let (a11, a12) = ((bp.res6[2] - bm.res6[2]) * inv, (rp.res6[2] - rm.res6[2]) * inv);
    let (a21, a22) = ((bp.res6[4] - bm.res6[4]) * inv, (rp.res6[4] - rm.res6[4]) * inv);
    let (b1, b2) = (-(sp.res6[2] - sm.res6[2]) * inv, -(sp.res6[4] - sm.res6[4]) * inv);
    let det = a11 * a22 - a12 * a21;
    if det.is_finite() && det.abs() > 1e-12 {
        let dr_ds = (a11 * b2 - a21 * b1) / det;
        if dr_ds.is_finite() {
            return dr_ds;
        }
    }
    0.0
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
    brake_limited: bool,
    solver_failed: bool,
    rear_traction_saturated: bool,
    front_brake_saturated: bool,
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn solve_straight(
    ctx: &mut SolverContext<'_>,
    v0: Scalar,
    hold_cruise_pedal: bool,
    initial: Option<[Scalar; 6]>,
    max_iter: usize,
    norm_tol: Scalar,
) -> CruiseSolution {
    let reference = ctx.reference;
    let mut z = initial.unwrap_or([reference.heave, reference.pitch, reference.roll, 0.0, 0.0, 0.0]);
    (z[3], z[4]) = (0.0, 0.0);
    let r = ctx.wheel_radius();
    if initial.is_none() {
        let aero = &reference.aero;
        let q_bar = if aero.enabled { 0.5 * aero.rho * v0 * v0 } else { 0.0 };
        let est_down = q_bar * aero.cl_a;
        let heave_k = if reference.stiffness.heave > 1000.0 {
            reference.stiffness.heave
        } else {
            600000.0
        };
        z[0] = reference.heave - est_down / heave_k;
        z[5] = if hold_cruise_pedal {
            let est_drag = q_bar * aero.cd_a;
            let grav_x = reference.mass * reference.frame.gravity_local.x;
            if grav_x == 0.0 {
                let est_roll = DRIVELINE_ROLL_RESIST * (reference.total_weight + est_down);
                let nom_w = v0 / r;
                let pf = if nom_w > DRIVELINE_POWER_KNEE_RAD {
                    DRIVELINE_POWER_KNEE_RAD / nom_w
                } else {
                    1.0
                };
                scalar::clamp(
                    ((est_drag + est_roll) * r) / scalar::js_max(ctx.max_drive_torque() * pf, 1.0),
                    0.01,
                    0.99,
                )
            } else {
                let est_roll = DRIVELINE_ROLL_RESIST * (reference.total_normal + est_down);
                let req_fx = est_drag + est_roll - grav_x;
                if req_fx >= 0.0 {
                    let nom_w = v0 / r;
                    let pf = if nom_w > DRIVELINE_POWER_KNEE_RAD {
                        DRIVELINE_POWER_KNEE_RAD / nom_w
                    } else {
                        1.0
                    };
                    scalar::clamp(
                        (req_fx * r) / scalar::js_max(ctx.max_drive_torque() * pf, 1.0),
                        0.005,
                        0.99,
                    )
                } else {
                    -scalar::clamp(
                        (-req_fx * r) / scalar::js_max(ctx.max_brake_torque(), 1.0),
                        0.005,
                        0.99,
                    )
                }
            }
        } else {
            0.0
        };
        ctx.wheel_omega = [v0 / r; 4];
    } else if !hold_cruise_pedal {
        z[5] = 0.0;
    }

    let spec = NewtonTrimSpec {
        n: if hold_cruise_pedal { 4 } else { 3 },
        r0: 0.0,
        solve_beta: false,
        norm_tol,
        max_iter,
        active: if hold_cruise_pedal { [0, 1, 2, 5, 0, 0] } else { [0, 1, 2, 0, 0, 0] },
        res_idx: if hold_cruise_pedal { [0, 1, 3, 5, 0, 0] } else { [1, 3, 5, 0, 0, 0] },
        eps: [1e-5, 1e-5, 1e-5, 1e-5, 0.0, 0.0],
        max_step: [0.018, 0.02, 0.02, 0.30, 0.0, 0.0],
        clamp_min: [-0.12, -0.18, -0.18, -1.8, 0.0, 0.0],
        clamp_max: [0.12, 0.18, 0.18, 1.8, 0.0, 0.0],
        central_odd: true,
    };
    let NewtonOutcome {
        z,
        eval: current,
        norm,
        iterations,
        ..
    } = damped_newton_trim(ctx, v0, z, &spec);
    let power_limited = hold_cruise_pedal && z[5] > 1.0005;
    let brake_limited = hold_cruise_pedal && z[5] < -1.0005;
    let solver_failed = !current.solver_ok;
    let rear_sat = hold_cruise_pedal && current.rear_traction_saturated;
    let front_sat = hold_cruise_pedal && current.front_brake_saturated;
    let base_converged =
        norm < 0.5 && !power_limited && !brake_limited && !rear_sat && !front_sat && !solver_failed;
    let full_residual = if hold_cruise_pedal {
        residual_norm(&current.res6)
    } else {
        norm
    };
    CruiseSolution {
        z,
        eval_pack: current,
        residual: full_residual,
        iterations,
        base_converged,
        converged: base_converged && full_residual < 0.5,
        power_limited,
        brake_limited,
        solver_failed,
        rear_traction_saturated: rear_sat,
        front_brake_saturated: front_sat,
    }
}

#[derive(Clone, Copy, Debug)]
struct CornerSolution {
    z: [Scalar; 6],
    eval_pack: EvalPack,
    residual: Scalar,
    iterations: u32,
    steer_deg: Scalar,
    power_limited: bool,
    steer_limited: bool,
    feasible: bool,
    jacobian: Option<Jac6>,
}

impl CornerSolution {
    fn from_cruise(c: &CruiseSolution) -> Self {
        Self {
            z: c.z,
            eval_pack: c.eval_pack,
            residual: c.residual,
            iterations: c.iterations,
            steer_deg: 0.0,
            power_limited: false,
            steer_limited: false,
            feasible: true,
            jacobian: None,
        }
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn solve_corner_point(
    ctx: &mut SolverContext<'_>,
    v0: Scalar,
    lat_g: Scalar,
    warm: [Scalar; 6],
    max_iter: usize,
    norm_tol: Scalar,
) -> CornerSolution {
    let spec = NewtonTrimSpec {
        n: 6,
        r0: -(lat_g * GRAVITY) / v0,
        solve_beta: true,
        norm_tol,
        max_iter,
        active: [0, 1, 2, 3, 4, 5],
        res_idx: [0, 1, 2, 3, 4, 5],
        eps: [1e-5, 1e-5, 1e-5, 1e-5, 1e-6, 1e-5],
        max_step: [0.015, 0.02, 0.03, 0.04, 0.006, 0.25],
        clamp_min: [-0.12, -0.18, -0.22, -0.35, -TRIM_MAX_RACK_M, -0.1],
        clamp_max: [0.12, 0.18, 0.22, 0.35, TRIM_MAX_RACK_M, 1.6],
        central_odd: false,
    };
    let NewtonOutcome {
        z,
        eval: current,
        norm,
        iterations,
        jacobian,
    } = damped_newton_trim(ctx, v0, warm, &spec);
    let steer_deg = current.front_steer_rad * RAD;
    let max_usage = current.tire_usage.iter().copied().fold(0.0, scalar::js_max);
    let min_load = current
        .corner_force
        .iter()
        .copied()
        .fold(Scalar::INFINITY, scalar::js_min);
    let power_limited = z[5] > 1.0005;
    let steer_limited = steer_deg.abs() > 17.95 || z[4].abs() >= TRIM_MAX_RACK_M - 1e-4;
    let grip_limited = max_usage >= TRIM_MAX_USAGE || current.rear_traction_saturated;
    let feasible_norm_limit = if norm_tol < 1e-6 { 1e-7 } else { 5e-2 };
    CornerSolution {
        z,
        eval_pack: current,
        residual: norm,
        iterations,
        steer_deg,
        power_limited,
        steer_limited,
        feasible: norm < feasible_norm_limit
            && !power_limited
            && !steer_limited
            && !grip_limited
            && current.solver_ok
            && min_load > 1.0,
        jacobian,
    }
}

#[derive(Clone, Copy)]
struct Failure {
    reason: TrimReason,
    axle: Option<Axle>,
    label: TrimLabel,
}

impl Failure {
    fn new(reason: TrimReason, axle: Option<Axle>, text: &'static str) -> Self {
        Self {
            reason,
            axle,
            label: TrimLabel::from_static(text),
        }
    }
}

fn classify_cruise_failure(sol: &CruiseSolution) -> Failure {
    if sol.power_limited {
        Failure::new(TrimReason::Power, Some(Axle::Rear), "超出后轴动力极速上限")
    } else if sol.brake_limited {
        Failure::new(TrimReason::Power, None, "超出整车制动扭矩上限")
    } else if sol.front_brake_saturated {
        Failure::new(
            TrimReason::Traction,
            Some(Axle::Front),
            "超出前轮制动附着上限",
        )
    } else if sol.rear_traction_saturated {
        if sol.z[5] < 0.0 {
            Failure::new(
                TrimReason::Traction,
                Some(Axle::Rear),
                "超出后轮制动附着上限",
            )
        } else {
            Failure::new(
                TrimReason::Traction,
                Some(Axle::Rear),
                "超出后轮驱动附着上限",
            )
        }
    } else if sol.solver_failed {
        if sol.eval_pack.corner_force.iter().any(|&f| f <= 1.0) {
            Failure::new(TrimReason::Lift, None, "高速巡航出现车轮卸载离地")
        } else {
            Failure::new(TrimReason::Residual, None, "悬架机构触底或几何未收敛")
        }
    } else {
        Failure::new(TrimReason::Residual, None, "巡航六分量残差未收敛")
    }
}

fn classify_corner_limit(sol: &CornerSolution) -> Failure {
    if sol.power_limited {
        return Failure::new(TrimReason::Power, Some(Axle::Rear), "动力上限（后轴推力不足）");
    }
    if sol.steer_limited {
        return Failure::new(TrimReason::Steer, Some(Axle::Front), "转向满舵（前轴极限）");
    }
    let ep = &sol.eval_pack;
    let f_use = 0.5 * (ep.tire_usage[0] + ep.tire_usage[1]);
    let r_use = 0.5 * (ep.tire_usage[2] + ep.tire_usage[3]);
    let f_alpha = 0.5 * (ep.tire_alpha_deg[0].abs() + ep.tire_alpha_deg[1].abs());
    let r_alpha = 0.5 * (ep.tire_alpha_deg[2].abs() + ep.tire_alpha_deg[3].abs());
    if ep.rear_traction_saturated
        || r_use > f_use + 0.015
        || (r_use >= f_use - 0.01 && r_alpha > f_alpha + 0.35)
    {
        Failure::new(TrimReason::Grip, Some(Axle::Rear), "甩尾饱和（后轴先达抓地极限）")
    } else {
        Failure::new(TrimReason::Grip, Some(Axle::Front), "推头饱和（前轴先达抓地极限）")
    }
}

fn unsupported_failure(
    boundary: &BoundaryConditionV1,
    cg_lateral: Scalar,
    is_straight: bool,
) -> Option<Failure> {
    let has_slope =
        !is_straight && boundary.slope_deg.is_finite() && boundary.slope_deg.abs() > 1e-9;
    let has_bank = boundary.bank_deg.is_finite() && boundary.bank_deg.abs() > 1e-9;
    let has_lat_cg = is_straight && cg_lateral.is_finite() && cg_lateral.abs() > 1e-9;
    if !(has_slope || has_bank || has_lat_cg) {
        return None;
    }
    let label = build_label(|out| {
        let prefix = if is_straight {
            "直道巡航仅支持零横坡且横向质心居中的路面（"
        } else {
            "定弯稳态配平仅支持零坡度、零横坡的水平路面（"
        };
        if !out.push_str(prefix) {
            return false;
        }
        let mut sep = "";
        let mut push_item = |name: &str, val: Scalar, unit: &str| {
            let ok = out.push_str(sep)
                && out.push_str(name)
                && write_js_fixed(out, val, 3)
                && out.push_str(unit);
            sep = "，";
            ok
        };
        (!has_slope || push_item("坡度=", boundary.slope_deg, "°"))
            && (!has_bank || push_item("横坡=", boundary.bank_deg, "°"))
            && (!has_lat_cg || push_item("横向质心偏移=", cg_lateral, " m"))
            && out.push_str("）")
    });
    Some(Failure {
        reason: TrimReason::Unsupported,
        axle: None,
        label,
    })
}

struct PackTarget {
    cls: MotionClassification,
    speed_kph: Scalar,
    target_lat_g: Scalar,
    achieved_lat_g: Scalar,
    max_lat_g: Scalar,
    feasible: bool,
    yaw_gain: Scalar,
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
fn pack_result(
    t: PackTarget,
    sol: &CornerSolution,
    failure: Option<&Failure>,
    limit_exceeded: Option<TrimLimitExceeded>,
) -> TrimResult {
    let (z, ep) = (sol.z, &sol.eval_pack);
    let front = DESIGN_RIDE_HEIGHT_F + 0.5 * (ep.corner_rel_y[0] + ep.corner_rel_y[1]) * 1000.0;
    let rear = DESIGN_RIDE_HEIGHT_R + 0.5 * (ep.corner_rel_y[2] + ep.corner_rel_y[3]) * 1000.0;
    let bottomed = ep.remaining_gap_mm.iter().any(|&g| g <= 0.0) || front <= 0.0 || rear <= 0.0;
    let v0 = t.speed_kph / 3.6;
    let yaw_rate = if t.achieved_lat_g.abs() > 1e-6 && v0 > 0.1 {
        -(t.achieved_lat_g * GRAVITY) / v0
    } else {
        0.0
    };
    let corner_radius_m = if t.achieved_lat_g.abs() > STRAIGHT_LINE_LAT_G_EPS && v0 > 0.1 {
        (v0 * v0) / (t.achieved_lat_g * GRAVITY).abs()
    } else {
        0.0
    };
    let mut limit_label = if t.feasible {
        TrimLabel::from_static("稳态配平正常")
    } else {
        failure.map_or_else(|| TrimLabel::from_static("超出稳态包线"), |f| f.label)
    };
    if !t.feasible && t.max_lat_g > 0.0 {
        let base = limit_label;
        limit_label = build_label(|out| {
            out.push_str(base.as_str())
                && out.push_str(" · 极限 ")
                && write_js_fixed(out, t.max_lat_g, 2)
                && out.push_str(" G")
        });
    }
    let (throttle, brake) = pedal_to_throttle_brake(z[5]);
    let x0 = TrimState {
        heave: z[0],
        pitch: z[1],
        roll: z[2],
        beta_rad: z[3],
        beta_deg: z[3] * RAD,
        yaw_rate,
        wheel_omega: ep.omegas,
        kappa: ep.kappas,
        sigma_y: ep.sigma_ys,
    };
    let u0_act = ActuatorCommand {
        rack_shift_m: z[4],
        throttle,
        brake,
    };
    TrimResult {
        classification: t.cls,
        feasible: t.feasible,
        reason: (!t.feasible).then(|| failure.map_or(TrimReason::Grip, |f| f.reason)),
        limit_axle: (!t.feasible).then(|| failure.and_then(|f| f.axle)).flatten(),
        limit_label,
        speed_kph: t.speed_kph,
        target_lat_g: t.target_lat_g,
        achieved_lat_g: t.achieved_lat_g,
        max_lat_g: t.max_lat_g,
        corner_radius_m,
        u0: TrimControl {
            steer_deg: sol.steer_deg,
            throttle,
            brake,
            rack_shift: z[4],
        },
        x0,
        equilibrium: t.feasible.then_some(InitialEquilibrium {
            x0,
            u0: u0_act,
            yaw_rate_per_rack_rad_s_m: t.yaw_gain,
            speed_ms: v0,
            curvature_inv_m: if v0 > 0.1 { yaw_rate / v0 } else { 0.0 },
        }),
        limit_exceeded,
        aero: TrimAero {
            downforce_n: ep.aero.downforce_n,
            drag_n: ep.aero.drag_n,
            downforce_front_eq_n: ep.aero.downforce_front_eq_n,
            downforce_rear_eq_n: ep.aero.downforce_rear_eq_n,
            x_co_p: ep.aero.x_cop,
        },
        ride_height_mm: Pair { front, rear },
        bottomed,
        residual: sol.residual,
        iterations: sol.iterations,
    }
}

fn static_result(r: &StaticReference) -> TrimResult {
    let x0 = TrimState {
        heave: r.heave,
        pitch: r.pitch,
        roll: r.roll,
        ..TrimState::default()
    };
    TrimResult {
        feasible: true,
        limit_label: TrimLabel::from_static("静止平衡"),
        x0,
        equilibrium: Some(InitialEquilibrium {
            x0,
            u0: ActuatorCommand::default(),
            yaw_rate_per_rack_rad_s_m: 0.0,
            speed_ms: 0.0,
            curvature_inv_m: 0.0,
        }),
        aero: TrimAero {
            x_co_p: r.aero.x_cop,
            ..TrimAero::default()
        },
        ride_height_mm: r.ride_height_static_mm,
        residual: r.force_error.max(r.moment_x_error).max(r.moment_z_error),
        ..TrimResult::default()
    }
}

fn unassembled_trim_result(r: &StaticReference) -> TrimResult {
    let b = r.input.boundary.normalized();
    TrimResult {
        classification: b.classification(),
        reason: Some(TrimReason::Unsupported),
        limit_label: TrimLabel::from_static("悬架几何不可装配"),
        speed_kph: scalar::js_max(0.0, finite_or(b.speed_kph, 0.0)),
        target_lat_g: finite_or(b.target_lat_g, 0.0),
        residual: Scalar::INFINITY,
        ..TrimResult::default()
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
    let reference = match input.reference {
        Some(r) => r,
        None => {
            owned = compute_static(input.input);
            &owned
        }
    };
    let mut ctx = SolverContext::new(reference);
    let mut pack = EvalPack::default();
    ctx.eval_full(v0, r0, z, is_corner, true, &mut pack);
    let q = quat_from_euler(0.0, z[1], z[2]);
    let beta = if is_corner { z[3] } else { 0.0 };
    let state = MarkovState {
        heave: z[0],
        pitch: z[1],
        roll: z[2],
        velocity: Vec3::new(v0 * scalar::cos(beta), 0.0, v0 * scalar::sin(beta)),
        omega_body: rotate_inverse(q, Vec3::new(0.0, r0, 0.0)),
        wheel_omega: pack.omegas,
    };
    let (throttle, brake) = pedal_to_throttle_brake(z[5]);
    let u = ActuatorCommand {
        rack_shift_m: if is_corner { z[4] } else { 0.0 },
        throttle,
        brake,
    };
    let (mut deriv, mut seeds) = (MarkovDerivatives::default(), [None; 4]);
    evaluate_markov_derivatives_into(reference, &ctx.aero, &state, u, &mut seeds, &mut deriv);
    [
        deriv.force_residual.x,
        deriv.force_residual.y,
        deriv.force_residual.z,
        deriv.moment_residual.x,
        deriv.moment_residual.y,
        deriv.moment_residual.z,
    ]
}

fn unpack_dynamic_mode(mode: InitialOperatingMode) -> Option<(Scalar, Scalar, bool, bool)> {
    match mode {
        InitialOperatingMode::Static { .. } => None,
        InitialOperatingMode::Straight {
            speed_kph,
            hold_cruise_pedal,
            ..
        } => Some((speed_kph, 0.0, true, hold_cruise_pedal)),
        InitialOperatingMode::FlatSteadyCorner {
            speed_kph,
            target_lat_g,
        } => Some((speed_kph, target_lat_g, false, true)),
    }
}

fn warm_from_solution(sol: &CornerSolution, corner_seed: [Option<CornerSeed>; 4]) -> TrimWarmStart {
    TrimWarmStart {
        z: sol.z,
        wheel_omega: sol.eval_pack.omegas,
        kappa: sol.eval_pack.kappas,
        sigma_y: sol.eval_pack.sigma_ys,
        corner_seed,
    }
}

fn warm_from_result(res: &TrimResult) -> Option<TrimWarmStart> {
    res.feasible.then_some(TrimWarmStart {
        z: [
            res.x0.heave,
            res.x0.pitch,
            res.x0.roll,
            res.x0.beta_rad,
            res.u0.rack_shift,
            res.u0.throttle - res.u0.brake,
        ],
        wheel_omega: res.x0.wheel_omega,
        kappa: res.x0.kappa,
        sigma_y: res.x0.sigma_y,
        corner_seed: [None; 4],
    })
}

fn finish_feasible(
    cls: MotionClassification,
    speed_kph: Scalar,
    target_lat_g: Scalar,
    sol: &CornerSolution,
    yaw_gain: Scalar,
) -> TrimResult {
    pack_result(
        PackTarget {
            cls,
            speed_kph,
            target_lat_g,
            achieved_lat_g: target_lat_g,
            max_lat_g: target_lat_g.abs(),
            feasible: true,
            yaw_gain,
        },
        sol,
        None,
        None,
    )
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
    let Some((speed_kph, target_lat_g, is_straight, hold_cruise_pedal)) =
        unpack_dynamic_mode(InitialOperatingMode::from_boundary(&boundary))
    else {
        return (static_result(reference), None);
    };
    if unsupported_failure(&boundary, reference.input.setup.cg_lateral, is_straight).is_some() {
        return (
            compute_trim(&TrimInput::new(&reference.input).with_reference(reference)),
            None,
        );
    }
    let v0 = speed_kph / 3.6;
    if let Some(ws) = warm {
        let mut ctx = SolverContext::new(reference);
        (ctx.wheel_omega, ctx.seeds) = (ws.wheel_omega, ws.corner_seed);
        if is_straight {
            let cruise = solve_straight(&mut ctx, v0, hold_cruise_pedal, Some(ws.z), 12, 9e-11);
            if cruise.converged {
                let gain = compute_yaw_rate_per_rack(&mut ctx, v0, 0.0, cruise.z, false, None);
                let sol = CornerSolution::from_cruise(&cruise);
                return (
                    finish_feasible(MotionClassification::Cruise, speed_kph, 0.0, &sol, gain),
                    Some(warm_from_solution(&sol, ctx.seeds)),
                );
            }
        } else {
            let sol = solve_corner_point(&mut ctx, v0, target_lat_g, ws.z, 12, 5e-11);
            if sol.feasible {
                let r0 = -(target_lat_g * GRAVITY) / v0;
                let gain = compute_yaw_rate_per_rack(&mut ctx, v0, r0, sol.z, true, sol.jacobian);
                return (
                    finish_feasible(
                        MotionClassification::Corner,
                        speed_kph,
                        target_lat_g,
                        &sol,
                        gain,
                    ),
                    Some(warm_from_solution(&sol, ctx.seeds)),
                );
            }
        }
    }
    let res = compute_trim(
        &TrimInput::new(&reference.input)
            .with_reference(reference)
            .with_max_iter(16),
    );
    let next_ws = warm_from_result(&res);
    (res, next_ws)
}

#[must_use]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn compute_trim(input: &TrimInput<'_>) -> TrimResult {
    let owned;
    let reference = match input.reference {
        Some(r) => r,
        None => {
            owned = compute_static(input.input);
            &owned
        }
    };
    if !reference.assembly_ok {
        return unassembled_trim_result(reference);
    }
    let boundary = reference.input.boundary.normalized();
    let Some((speed_kph, target_lat_g, is_straight, hold_cruise_pedal)) =
        unpack_dynamic_mode(InitialOperatingMode::from_boundary(&boundary))
    else {
        return static_result(reference);
    };
    let cls = if is_straight {
        MotionClassification::Cruise
    } else {
        MotionClassification::Corner
    };
    let v0 = speed_kph / 3.6;
    let max_iter = if input.max_iter == 0 { 16 } else { input.max_iter };
    let mut ctx = SolverContext::new(reference);
    let cruise_tol = if is_straight { 9e-11 } else { 1e-5 };
    let cruise = solve_straight(&mut ctx, v0, hold_cruise_pedal, None, max_iter, cruise_tol);
    let base_target = PackTarget {
        cls,
        speed_kph,
        target_lat_g,
        achieved_lat_g: 0.0,
        max_lat_g: 0.0,
        feasible: false,
        yaw_gain: 0.0,
    };
    if let Some(failure) = unsupported_failure(&boundary, reference.input.setup.cg_lateral, is_straight)
    {
        return pack_result(
            base_target,
            &CornerSolution::from_cruise(&cruise),
            Some(&failure),
            None,
        );
    }
    if (is_straight && !cruise.converged) || (!is_straight && !cruise.base_converged) {
        let failure = classify_cruise_failure(&cruise);
        let mut z = cruise.z;
        z[5] = scalar::clamp(z[5], -1.0, 1.0);
        let mut eval_pack = cruise.eval_pack;
        if is_straight || z[5] != cruise.z[5] {
            ctx.eval_full(v0, 0.0, z, false, true, &mut eval_pack);
        }
        let sol = CornerSolution {
            z,
            residual: residual_norm(&eval_pack.res6),
            eval_pack,
            ..CornerSolution::from_cruise(&cruise)
        };
        let exc = (!is_straight).then(|| TrimLimitExceeded {
            requested_lat_g_abs: target_lat_g.abs(),
            max_achievable_lat_g_abs: 0.0,
            limiting_axle: failure.axle.map(LimitingAxle::from),
        });
        return pack_result(base_target, &sol, Some(&failure), exc);
    }
    if is_straight {
        let gain = compute_yaw_rate_per_rack(&mut ctx, v0, 0.0, cruise.z, false, None);
        return finish_feasible(cls, speed_kph, 0.0, &CornerSolution::from_cruise(&cruise), gain);
    }

    let (direction, target_abs, step_g) = (sign(target_lat_g), target_lat_g.abs(), 0.65);
    let (mut last_ok_g, mut prev_ok_g, mut prev_ok_z) = (0.0, None::<Scalar>, cruise.z);
    let mut last_ok = CornerSolution::from_cruise(&cruise);
    let mut prev_ok = last_ok;
    let (mut last_ok_seeds, mut last_ok_omegas) = (ctx.seeds, ctx.wheel_omega);
    let (mut prev_ok_seeds, mut prev_ok_omegas) = (last_ok_seeds, last_ok_omegas);
    let (mut failed_g, mut failed, mut total_iterations) = (None, last_ok, cruise.iterations);
    let n_steps = ((-scalar::floor(-(target_abs / step_g))) as usize).max(1);

    for step in 1..=n_steps {
        let g_abs = if step == n_steps {
            target_abs
        } else {
            scalar::js_min(target_abs, step as Scalar * step_g)
        };
        let signed = direction * g_abs;
        let mut warm = last_ok.z;
        if let Some(pg) = prev_ok_g {
            let dg = last_ok_g - pg;
            if dg > 1e-6 {
                let ratio = scalar::clamp((g_abs - last_ok_g) / dg, 0.0, 1.25);
                for k in 0..6 {
                    warm[k] = last_ok.z[k] + (last_ok.z[k] - prev_ok_z[k]) * ratio;
                }
                warm[4] = scalar::clamp(warm[4], -TRIM_MAX_RACK_M * 0.95, TRIM_MAX_RACK_M * 0.95);
                warm[5] = scalar::clamp(warm[5], 0.0, 1.2);
            }
        } else {
            let ack = -(signed * GRAVITY * reference.dims.l) / scalar::js_max(v0 * v0, 1.0);
            warm[4] = scalar::clamp(ack * 0.10, -TRIM_MAX_RACK_M * 0.8, TRIM_MAX_RACK_M * 0.8);
        }
        (ctx.seeds, ctx.wheel_omega) = (last_ok_seeds, last_ok_omegas);
        let sol = solve_corner_point(&mut ctx, v0, signed, warm, max_iter.min(6), 1e-3);
        total_iterations += sol.iterations;
        if sol.feasible {
            (
                prev_ok_g,
                prev_ok_z,
                prev_ok,
                prev_ok_seeds,
                prev_ok_omegas,
                last_ok_g,
                last_ok,
                last_ok_seeds,
                last_ok_omegas,
            ) = (
                Some(last_ok_g),
                last_ok.z,
                last_ok,
                last_ok_seeds,
                last_ok_omegas,
                g_abs,
                sol,
                ctx.seeds,
                ctx.wheel_omega,
            );
        } else {
            (failed_g, failed) = (Some(g_abs), sol);
            break;
        }
    }

    if failed_g.is_none() {
        if last_ok.residual > 5e-11 {
            (ctx.seeds, ctx.wheel_omega) = (last_ok_seeds, last_ok_omegas);
            let polished = solve_corner_point(&mut ctx, v0, target_lat_g, last_ok.z, 8, 5e-11);
            total_iterations += polished.iterations;
            if polished.feasible
                && (polished.residual <= last_ok.residual || last_ok.residual >= 1e-7)
            {
                last_ok = polished;
            } else if !polished.feasible {
                failed_g = Some(target_abs);
                failed = polished;
                last_ok_g = prev_ok_g.unwrap_or(0.0);
                last_ok = prev_ok;
                (last_ok_seeds, last_ok_omegas) = (prev_ok_seeds, prev_ok_omegas);
            }
        }
        if failed_g.is_none() {
            last_ok.iterations = total_iterations;
            let r0 = -(target_lat_g * GRAVITY) / v0;
            let gain =
                compute_yaw_rate_per_rack(&mut ctx, v0, r0, last_ok.z, true, last_ok.jacobian);
            return finish_feasible(cls, speed_kph, target_lat_g, &last_ok, gain);
        }
    }
    let failed_g = failed_g.unwrap();

    let (mut low, mut high) = (last_ok_g, failed_g);
    let (mut best, mut best_seeds, mut best_omegas) = (last_ok, last_ok_seeds, last_ok_omegas);
    let mut limit = failed;
    for _ in 0..9 {
        let mid = 0.5 * (low + high);
        (ctx.seeds, ctx.wheel_omega) = (best_seeds, best_omegas);
        let sol = solve_corner_point(&mut ctx, v0, direction * mid, best.z, 6, 1e-3);
        total_iterations += sol.iterations;
        if sol.feasible {
            (low, best, best_seeds, best_omegas) = (mid, sol, ctx.seeds, ctx.wheel_omega);
        } else {
            (high, limit) = (mid, sol);
        }
    }
    let failure = classify_corner_limit(&limit);
    let safe_abs = if low > 0.15 { low * 0.98 } else { low };
    let safe = if safe_abs > 0.05 {
        (ctx.seeds, ctx.wheel_omega) = (best_seeds, best_omegas);
        solve_corner_point(&mut ctx, v0, direction * safe_abs, best.z, 4, 1e-3)
    } else {
        best
    };
    let mut final_sol = if safe.feasible { safe } else { best };
    final_sol.iterations = total_iterations;
    let achieved = direction * if safe.feasible { safe_abs } else { low };
    let exc = TrimLimitExceeded {
        requested_lat_g_abs: target_abs,
        max_achievable_lat_g_abs: low,
        limiting_axle: failure.axle.map(LimitingAxle::from),
    };
    pack_result(
        PackTarget {
            achieved_lat_g: achieved,
            max_lat_g: low,
            ..base_target
        },
        &final_sol,
        Some(&failure),
        Some(exc),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pedal_to_throttle_brake_maps_signed_pedal_cleanly() {
        assert_eq!(pedal_to_throttle_brake(0.0), (0.0, 0.0));
        assert_eq!(pedal_to_throttle_brake(-0.0), (0.0, 0.0));
        assert_eq!(pedal_to_throttle_brake(0.4), (0.4, 0.0));
        assert_eq!(pedal_to_throttle_brake(1.5), (1.0, 0.0));
        assert_eq!(pedal_to_throttle_brake(-0.35), (0.0, 0.35));
        assert_eq!(pedal_to_throttle_brake(-1.5), (0.0, 1.0));
    }

    #[test]
    fn corner_solution_feasible_enforces_probe_and_polish_residual_bounds() {
        let mut input = PhysicsInputV1::default();
        input.boundary.speed_kph = 200.0;
        input.boundary.target_lat_g = 1.5;
        let reference = compute_static(&input);
        let trim = compute_trim(&TrimInput::new(&input).with_reference(&reference));
        assert!(trim.feasible);
        let base_z = [
            trim.x0.heave,
            trim.x0.pitch,
            trim.x0.roll,
            trim.x0.beta_rad,
            trim.u0.rack_shift,
            trim.u0.throttle - trim.u0.brake,
        ];
        let v0 = 200.0 / 3.6;

        let mut ctx = SolverContext::new(&reference);
        ctx.wheel_omega = trim.x0.wheel_omega;
        let mut z_coarse_bad = base_z;
        z_coarse_bad[0] += 5e-7;
        let probe_reject = solve_corner_point(&mut ctx, v0, 1.5, z_coarse_bad, 0, 1e-3);
        assert!(
            probe_reject.residual >= 5e-2 && probe_reject.residual < 2.0,
            "expected residual in [5e-2, 2.0), got {:.3e}",
            probe_reject.residual
        );
        assert!(!probe_reject.feasible);

        let mut z_mid = base_z;
        z_mid[0] += 1e-9;
        ctx.wheel_omega = trim.x0.wheel_omega;
        let probe_accept = solve_corner_point(&mut ctx, v0, 1.5, z_mid, 0, 1e-3);
        assert!(
            probe_accept.residual >= 1e-7 && probe_accept.residual < 5e-2,
            "expected residual in [1e-7, 5e-2), got {:.3e}",
            probe_accept.residual
        );
        assert!(probe_accept.feasible);

        ctx.wheel_omega = trim.x0.wheel_omega;
        let polish_reject = solve_corner_point(&mut ctx, v0, 1.5, z_mid, 0, 5e-11);
        assert!(polish_reject.residual >= 1e-7);
        assert!(!polish_reject.feasible);

        ctx.wheel_omega = trim.x0.wheel_omega;
        let polish_accept = solve_corner_point(&mut ctx, v0, 1.5, base_z, 0, 5e-11);
        assert!(polish_accept.residual < 1e-7);
        assert!(polish_accept.feasible);
    }
}
