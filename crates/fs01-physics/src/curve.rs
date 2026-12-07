//! Deterministic piecewise curve evaluator with exact analytic first derivatives
//! and four-channel stackable boundary excitation program types (`ExcitationProgramV1`).

extern crate alloc;

use alloc::vec::Vec;
use fs01_math::{scalar, Scalar};

/// Maximum keyframes allowed in one `PiecewiseCurveV1` (matches `@fs01/protocol`).
pub const MAX_CURVE_KEYFRAMES: usize = 64;
pub const MIN_PROGRAM_SPAN: Scalar = 0.05;
pub const MAX_PROGRAM_SPAN: Scalar = 10_000.0;
pub const MAX_PROGRAM_TAIL_S: Scalar = 30.0;
pub const MAX_SEGMENT_CYCLES: Scalar = 256.0;
pub const MAX_SEGMENT_FREQ: Scalar = 100.0;

pub const ROAD_MM_MIN: Scalar = -100.0;
pub const ROAD_MM_MAX: Scalar = 100.0;
pub const GRIP_SCALE_MIN: Scalar = 0.05;
pub const GRIP_SCALE_MAX: Scalar = 2.0;
pub const CL_SCALE_MIN: Scalar = 0.0;
pub const CL_SCALE_MAX: Scalar = 2.5;
pub const COP_DELTA_PCT_MIN: Scalar = -25.0;
pub const COP_DELTA_PCT_MAX: Scalar = 25.0;
pub const STEER_DEG_MIN: Scalar = -18.0;
pub const STEER_DEG_MAX: Scalar = 18.0;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
pub enum CurveSegmentKind {
    #[cfg_attr(feature = "std", serde(rename = "smooth"))]
    Smooth = 0,
    #[cfg_attr(feature = "std", serde(rename = "linear"))]
    Linear = 1,
    #[cfg_attr(feature = "std", serde(rename = "bump"))]
    Bump = 2,
    #[cfg_attr(feature = "std", serde(rename = "sawtooth"))]
    Sawtooth = 3,
    #[cfg_attr(feature = "std", serde(rename = "chirp"))]
    Chirp = 4,
}

impl CurveSegmentKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Smooth => "smooth",
            Self::Linear => "linear",
            Self::Bump => "bump",
            Self::Sawtooth => "sawtooth",
            Self::Chirp => "chirp",
        }
    }

    #[allow(clippy::should_implement_trait)]
    pub fn from_str(value: &str) -> Option<Self> {
        match value {
            "smooth" => Some(Self::Smooth),
            "linear" => Some(Self::Linear),
            "bump" => Some(Self::Bump),
            "sawtooth" => Some(Self::Sawtooth),
            "chirp" => Some(Self::Chirp),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
pub enum ExcitationDomain {
    #[cfg_attr(feature = "std", serde(rename = "distance_x"))]
    DistanceX = 0,
    #[cfg_attr(feature = "std", serde(rename = "time_t"))]
    TimeT = 1,
}

impl ExcitationDomain {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DistanceX => "distance_x",
            Self::TimeT => "time_t",
        }
    }

    #[allow(clippy::should_implement_trait)]
    pub fn from_str(value: &str) -> Option<Self> {
        match value {
            "distance_x" => Some(Self::DistanceX),
            "time_t" => Some(Self::TimeT),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
pub enum WheelDispatchMode {
    #[cfg_attr(feature = "std", serde(rename = "all"))]
    All = 0,
    #[cfg_attr(feature = "std", serde(rename = "left"))]
    Left = 1,
    #[cfg_attr(feature = "std", serde(rename = "right"))]
    Right = 2,
    #[cfg_attr(feature = "std", serde(rename = "antiPhase"))]
    AntiPhase = 3,
    #[cfg_attr(feature = "std", serde(rename = "independent"))]
    Independent = 4,
}

impl WheelDispatchMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Left => "left",
            Self::Right => "right",
            Self::AntiPhase => "antiPhase",
            Self::Independent => "independent",
        }
    }

    #[allow(clippy::should_implement_trait)]
    pub fn from_str(value: &str) -> Option<Self> {
        match value {
            "all" => Some(Self::All),
            "left" => Some(Self::Left),
            "right" => Some(Self::Right),
            "antiPhase" => Some(Self::AntiPhase),
            "independent" => Some(Self::Independent),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
pub struct CurveKeyframeV1 {
    pub x: Scalar,
    pub y: Scalar,
}

#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct CurveSegmentV1 {
    pub kind: CurveSegmentKind,
    #[cfg_attr(feature = "std", serde(default, skip_serializing_if = "Option::is_none"))]
    pub amplitude: Option<Scalar>,
    #[cfg_attr(feature = "std", serde(default, skip_serializing_if = "Option::is_none"))]
    pub cycles: Option<Scalar>,
    #[cfg_attr(feature = "std", serde(default, skip_serializing_if = "Option::is_none"))]
    pub freq_start: Option<Scalar>,
    #[cfg_attr(feature = "std", serde(default, skip_serializing_if = "Option::is_none"))]
    pub freq_end: Option<Scalar>,
}

impl CurveSegmentV1 {
    #[must_use]
    pub const fn new(kind: CurveSegmentKind) -> Self {
        Self {
            kind,
            amplitude: None,
            cycles: None,
            freq_start: None,
            freq_end: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct PiecewiseCurveV1 {
    pub keyframes: Vec<CurveKeyframeV1>,
    pub segments: Vec<CurveSegmentV1>,
    #[cfg_attr(feature = "std", serde(default, skip_serializing_if = "Option::is_none"))]
    pub clamp_outside: Option<bool>,
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct RoadHeightChannelV1 {
    #[cfg_attr(feature = "std", serde(default, skip_serializing_if = "Option::is_none"))]
    pub dispatch_mode: Option<WheelDispatchMode>,
    pub corners: [Option<PiecewiseCurveV1>; 4],
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct DecoupledGripChannelV1 {
    #[cfg_attr(feature = "std", serde(default, skip_serializing_if = "Option::is_none"))]
    pub dispatch_mode: Option<WheelDispatchMode>,
    pub corners: [Option<PiecewiseCurveV1>; 4],
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct AeroDisturbanceChannelV1 {
    pub cl_scale: Option<PiecewiseCurveV1>,
    pub cop_delta_pct: Option<PiecewiseCurveV1>,
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct DriverInputChannelV1 {
    pub steer_deg: Option<PiecewiseCurveV1>,
    pub throttle: Option<PiecewiseCurveV1>,
    pub brake: Option<PiecewiseCurveV1>,
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "std", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "std", serde(rename_all = "camelCase"))]
pub struct ExcitationProgramV1 {
    pub version: u32,
    pub domain: ExcitationDomain,
    pub start_time: Option<Scalar>,
    pub span: Scalar,
    pub tail_duration_s: Scalar,
    pub road: Option<RoadHeightChannelV1>,
    pub grip: Option<DecoupledGripChannelV1>,
    pub aero: Option<AeroDisturbanceChannelV1>,
    pub driver: Option<DriverInputChannelV1>,
}

impl ExcitationProgramV1 {
    #[must_use]
    pub fn empty(domain: ExcitationDomain, span: Scalar) -> Self {
        Self {
            version: 1,
            domain,
            start_time: None,
            span,
            tail_duration_s: 0.6,
            road: None,
            grip: None,
            aero: None,
            driver: None,
        }
    }

    #[must_use]
    pub fn is_valid(&self) -> bool {
        if self.version != 1 {
            return false;
        }
        if let Some(t) = self.start_time {
            if !t.is_finite() || t < 0.0 {
                return false;
            }
        }
        if !self.span.is_finite() || self.span < MIN_PROGRAM_SPAN || self.span > MAX_PROGRAM_SPAN {
            return false;
        }
        if !self.tail_duration_s.is_finite()
            || self.tail_duration_s < 0.0
            || self.tail_duration_s > MAX_PROGRAM_TAIL_S
        {
            return false;
        }
        if let Some(road) = &self.road {
            for curve in road.corners.iter().flatten() {
                if !curve.is_valid(ROAD_MM_MIN, ROAD_MM_MAX) {
                    return false;
                }
            }
        }
        if let Some(grip) = &self.grip {
            for curve in grip.corners.iter().flatten() {
                if !curve.is_valid(GRIP_SCALE_MIN, GRIP_SCALE_MAX) {
                    return false;
                }
            }
        }
        if let Some(aero) = &self.aero {
            if let Some(c) = &aero.cl_scale {
                if !c.is_valid(CL_SCALE_MIN, CL_SCALE_MAX) {
                    return false;
                }
            }
            if let Some(c) = &aero.cop_delta_pct {
                if !c.is_valid(COP_DELTA_PCT_MIN, COP_DELTA_PCT_MAX) {
                    return false;
                }
            }
        }
        if let Some(driver) = &self.driver {
            if let Some(c) = &driver.steer_deg {
                if !c.is_valid(STEER_DEG_MIN, STEER_DEG_MAX) {
                    return false;
                }
            }
            if let Some(c) = &driver.throttle {
                if !c.is_valid(0.0, 1.0) {
                    return false;
                }
            }
            if let Some(c) = &driver.brake {
                if !c.is_valid(0.0, 1.0) {
                    return false;
                }
            }
        }
        true
    }
}

/// Evaluated value and exact analytic first derivative `dy/dx` at coordinate `x`.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct CurveEval {
    pub y: Scalar,
    pub dy: Scalar,
}

/// Raised-cosine taper window on `[0, total]` with ramp width `ramp`, returning `(w, dw/dtau)`.
#[inline]
fn taper_window(tau: Scalar, total: Scalar, ramp: Scalar) -> CurveEval {
    if tau <= 0.0 || tau >= total || total <= 1e-12 {
        return CurveEval::default();
    }
    let r = scalar::js_min(ramp, total * 0.45);
    if r <= 1e-9 {
        return CurveEval { y: 1.0, dy: 0.0 };
    }
    if tau < r {
        let a = (scalar::PI * tau) / r;
        return CurveEval {
            y: 0.5 * (1.0 - scalar::cos(a)),
            dy: (0.5 * scalar::PI / r) * scalar::sin(a),
        };
    }
    if tau > total - r {
        let u = total - tau;
        let a = (scalar::PI * u) / r;
        return CurveEval {
            y: 0.5 * (1.0 - scalar::cos(a)),
            dy: -(0.5 * scalar::PI / r) * scalar::sin(a),
        };
    }
    CurveEval { y: 1.0, dy: 0.0 }
}

/// Evaluates a single segment `[x0, x1]` with endpoint values `[y0, y1]` at `x in [x0, x1]`.
/// Returns exact deterministic value `y(x)` and exact analytic first derivative `dy/dx`.
#[must_use]
pub fn evaluate_segment(
    x: Scalar,
    x0: Scalar,
    y0: Scalar,
    x1: Scalar,
    y1: Scalar,
    segment: &CurveSegmentV1,
) -> CurveEval {
    let span = x1 - x0;
    if !span.is_finite() || span <= 1e-12 {
        return CurveEval { y: y1, dy: 0.0 };
    }
    let tau = scalar::clamp(x - x0, 0.0, span);
    let u = tau / span;
    let delta_y = y1 - y0;

    match segment.kind {
        CurveSegmentKind::Linear => CurveEval {
            y: y0 + delta_y * u,
            dy: delta_y / span,
        },
        CurveSegmentKind::Smooth => {
            let s = u * u * (3.0 - 2.0 * u);
            let ds_du = 6.0 * u * (1.0 - u);
            CurveEval {
                y: y0 + delta_y * s,
                dy: (delta_y * ds_du) / span,
            }
        }
        CurveSegmentKind::Bump => {
            let s = u * u * (3.0 - 2.0 * u);
            let ds_du = 6.0 * u * (1.0 - u);
            let amp = segment.amplitude.filter(|v| v.is_finite()).unwrap_or(0.0);
            let phase = 2.0 * scalar::PI * u;
            let bump_y = 0.5 * amp * (1.0 - scalar::cos(phase));
            let bump_dy = (amp * scalar::PI / span) * scalar::sin(phase);
            CurveEval {
                y: y0 + delta_y * s + bump_y,
                dy: (delta_y * ds_du) / span + bump_dy,
            }
        }
        CurveSegmentKind::Sawtooth => {
            let s = u * u * (3.0 - 2.0 * u);
            let ds_du = 6.0 * u * (1.0 - u);
            let base_y = y0 + delta_y * s;
            let base_dy = (delta_y * ds_du) / span;
            let amp = segment.amplitude.filter(|v| v.is_finite()).unwrap_or(0.0);
            if amp == 0.0 || tau <= 0.0 || tau >= span {
                return CurveEval {
                    y: base_y,
                    dy: base_dy,
                };
            }
            let cycles = scalar::clamp(
                segment.cycles.filter(|v| v.is_finite()).unwrap_or(4.0),
                0.5,
                MAX_SEGMENT_CYCLES,
            );
            let freq = cycles / span;
            let ramp = scalar::js_min(0.5 / scalar::js_max(freq, 0.5 / span), span * 0.25);
            let env = taper_window(tau, span, ramp);
            let omega = 2.0 * scalar::PI * freq;
            let theta = omega * tau;
            let norm = 1.0 / 1.12;
            let raw = 0.5 * (1.0 - scalar::cos(theta) + 0.24 * scalar::sin(2.0 * theta)) * norm;
            let d_raw =
                0.5 * (omega * scalar::sin(theta) + 0.48 * omega * scalar::cos(2.0 * theta)) * norm;
            CurveEval {
                y: base_y + amp * env.y * raw,
                dy: base_dy + amp * (env.dy * raw + env.y * d_raw),
            }
        }
        CurveSegmentKind::Chirp => {
            let s = u * u * (3.0 - 2.0 * u);
            let ds_du = 6.0 * u * (1.0 - u);
            let base_y = y0 + delta_y * s;
            let base_dy = (delta_y * ds_du) / span;
            let amp = segment.amplitude.filter(|v| v.is_finite()).unwrap_or(0.0);
            if amp == 0.0 || tau <= 0.0 || tau >= span {
                return CurveEval {
                    y: base_y,
                    dy: base_dy,
                };
            }
            let f0 = scalar::clamp(
                segment.freq_start.filter(|v| v.is_finite()).unwrap_or(1.0),
                0.0,
                MAX_SEGMENT_FREQ,
            );
            let f1 = scalar::clamp(
                segment.freq_end.filter(|v| v.is_finite()).unwrap_or(8.0),
                0.0,
                MAX_SEGMENT_FREQ,
            );
            let ramp = scalar::js_min(0.2, span * 0.15);
            let env = taper_window(tau, span, ramp);
            let k = (f1 - f0) / span;
            let inst_f = f0 + k * tau;
            let phase = 2.0 * scalar::PI * (f0 * tau + 0.5 * k * tau * tau);
            let d_phase = 2.0 * scalar::PI * inst_f;
            let (sin_p, cos_p) = scalar::sin_cos(phase);
            CurveEval {
                y: base_y + amp * env.y * sin_p,
                dy: base_dy + amp * (env.dy * sin_p + env.y * d_phase * cos_p),
            }
        }
    }
}

impl PiecewiseCurveV1 {
    #[must_use]
    pub fn linear(start_x: Scalar, start_y: Scalar, end_x: Scalar, end_y: Scalar) -> Self {
        Self {
            keyframes: alloc::vec![
                CurveKeyframeV1 { x: start_x, y: start_y },
                CurveKeyframeV1 { x: end_x, y: end_y },
            ],
            segments: alloc::vec![CurveSegmentV1::new(CurveSegmentKind::Linear)],
            clamp_outside: Some(true),
        }
    }

    #[must_use]
    pub fn is_valid(&self, min_y: Scalar, max_y: Scalar) -> bool {
        if self.keyframes.len() < 2 || self.keyframes.len() > MAX_CURVE_KEYFRAMES {
            return false;
        }
        if self.segments.len() != self.keyframes.len() - 1 {
            return false;
        }
        let mut prev_x = Scalar::NEG_INFINITY;
        for kf in &self.keyframes {
            if !kf.x.is_finite() || kf.x < 0.0 || kf.x > MAX_PROGRAM_SPAN || kf.x <= prev_x {
                return false;
            }
            if !kf.y.is_finite() || kf.y < min_y || kf.y > max_y {
                return false;
            }
            prev_x = kf.x;
        }
        let amp_bound = (max_y - min_y).abs();
        for seg in &self.segments {
            if let Some(a) = seg.amplitude {
                if !a.is_finite() || a < -amp_bound || a > amp_bound {
                    return false;
                }
            }
            if let Some(c) = seg.cycles {
                if !c.is_finite() || !(0.0..=MAX_SEGMENT_CYCLES).contains(&c) {
                    return false;
                }
            }
            if let Some(f) = seg.freq_start {
                if !f.is_finite() || !(0.0..=MAX_SEGMENT_FREQ).contains(&f) {
                    return false;
                }
            }
            if let Some(f) = seg.freq_end {
                if !f.is_finite() || !(0.0..=MAX_SEGMENT_FREQ).contains(&f) {
                    return false;
                }
            }
        }
        true
    }

    /// Evaluates `(y(x), dy/dx)` deterministically at coordinate `x`.
    #[must_use]
    pub fn evaluate(&self, x: Scalar) -> CurveEval {
        if !x.is_finite() || self.keyframes.is_empty() {
            return CurveEval::default();
        }
        let clamp_outside = self.clamp_outside.unwrap_or(true);
        let first = self.keyframes[0];
        if self.keyframes.len() == 1 || self.segments.is_empty() {
            return CurveEval {
                y: if clamp_outside { first.y } else { 0.0 },
                dy: 0.0,
            };
        }
        if x < first.x {
            return CurveEval {
                y: if clamp_outside { first.y } else { 0.0 },
                dy: 0.0,
            };
        }
        let last_idx = self.keyframes.len() - 1;
        let last = self.keyframes[last_idx];
        if x > last.x {
            return CurveEval {
                y: if clamp_outside { last.y } else { 0.0 },
                dy: 0.0,
            };
        }
        if x == last.x {
            return CurveEval {
                y: last.y,
                dy: 0.0,
            };
        }

        // Binary search for segment `idx` such that `keyframes[idx].x <= x < keyframes[idx + 1].x`.
        let mut lo = 0_usize;
        let mut hi = last_idx - 1;
        while lo < hi {
            let mid = lo + (hi - lo).div_ceil(2);
            if self.keyframes[mid].x <= x {
                lo = mid;
            } else {
                hi = mid - 1;
            }
        }
        let k0 = self.keyframes[lo];
        let k1 = self.keyframes[lo + 1];
        let seg = &self.segments[lo];
        evaluate_segment(x, k0.x, k0.y, k1.x, k1.y, seg)
    }

    /// Evaluates `y(x)` clamped to `[min_y, max_y]`, returning `CurveEval` with zeroed derivative if clamped.
    #[must_use]
    pub fn evaluate_clamped(&self, x: Scalar, min_y: Scalar, max_y: Scalar) -> CurveEval {
        let raw = self.evaluate(x);
        if raw.y <= min_y {
            CurveEval { y: min_y, dy: 0.0 }
        } else if raw.y >= max_y {
            CurveEval { y: max_y, dy: 0.0 }
        } else {
            raw
        }
    }
}

/// Bitwise equality helper for `PiecewiseCurveV1` (used by replay snapshot audits).
#[must_use]
pub fn curve_bits_eq(a: &PiecewiseCurveV1, b: &PiecewiseCurveV1) -> bool {
    a.clamp_outside == b.clamp_outside
        && a.keyframes.len() == b.keyframes.len()
        && a.segments.len() == b.segments.len()
        && a.keyframes
            .iter()
            .zip(&b.keyframes)
            .all(|(ka, kb)| ka.x.to_bits() == kb.x.to_bits() && ka.y.to_bits() == kb.y.to_bits())
        && a.segments.iter().zip(&b.segments).all(|(sa, sb)| {
            sa.kind == sb.kind
                && sa.amplitude.map(Scalar::to_bits) == sb.amplitude.map(Scalar::to_bits)
                && sa.cycles.map(Scalar::to_bits) == sb.cycles.map(Scalar::to_bits)
                && sa.freq_start.map(Scalar::to_bits) == sb.freq_start.map(Scalar::to_bits)
                && sa.freq_end.map(Scalar::to_bits) == sb.freq_end.map(Scalar::to_bits)
        })
}

fn opt_curve_bits_eq(a: Option<&PiecewiseCurveV1>, b: Option<&PiecewiseCurveV1>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(ca), Some(cb)) => curve_bits_eq(ca, cb),
        _ => false,
    }
}

/// Bitwise equality helper for `ExcitationProgramV1`.
#[must_use]
pub fn program_bits_eq(a: &ExcitationProgramV1, b: &ExcitationProgramV1) -> bool {
    if a.version != b.version
        || a.domain != b.domain
        || a.start_time.map(Scalar::to_bits) != b.start_time.map(Scalar::to_bits)
        || a.span.to_bits() != b.span.to_bits()
        || a.tail_duration_s.to_bits() != b.tail_duration_s.to_bits()
    {
        return false;
    }
    let road_ok = match (&a.road, &b.road) {
        (None, None) => true,
        (Some(ra), Some(rb)) => {
            ra.dispatch_mode == rb.dispatch_mode
                && (0..4).all(|i| opt_curve_bits_eq(ra.corners[i].as_ref(), rb.corners[i].as_ref()))
        }
        _ => false,
    };
    let grip_ok = match (&a.grip, &b.grip) {
        (None, None) => true,
        (Some(ga), Some(gb)) => {
            ga.dispatch_mode == gb.dispatch_mode
                && (0..4).all(|i| opt_curve_bits_eq(ga.corners[i].as_ref(), gb.corners[i].as_ref()))
        }
        _ => false,
    };
    let aero_ok = match (&a.aero, &b.aero) {
        (None, None) => true,
        (Some(aa), Some(ab)) => {
            opt_curve_bits_eq(aa.cl_scale.as_ref(), ab.cl_scale.as_ref())
                && opt_curve_bits_eq(aa.cop_delta_pct.as_ref(), ab.cop_delta_pct.as_ref())
        }
        _ => false,
    };
    let driver_ok = match (&a.driver, &b.driver) {
        (None, None) => true,
        (Some(da), Some(db)) => {
            opt_curve_bits_eq(da.steer_deg.as_ref(), db.steer_deg.as_ref())
                && opt_curve_bits_eq(da.throttle.as_ref(), db.throttle.as_ref())
                && opt_curve_bits_eq(da.brake.as_ref(), db.brake.as_ref())
        }
        _ => false,
    };
    road_ok && grip_ok && aero_ok && driver_ok
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::vec;

    #[test]
    fn analytic_derivatives_match_central_finite_differences_for_all_five_kinds() {
        let segments = [
            CurveSegmentV1::new(CurveSegmentKind::Linear),
            CurveSegmentV1::new(CurveSegmentKind::Smooth),
            CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(25.0),
                cycles: None,
                freq_start: None,
                freq_end: None,
            },
            CurveSegmentV1 {
                kind: CurveSegmentKind::Sawtooth,
                amplitude: Some(18.0),
                cycles: Some(6.0),
                freq_start: None,
                freq_end: None,
            },
            CurveSegmentV1 {
                kind: CurveSegmentKind::Chirp,
                amplitude: Some(12.0),
                cycles: None,
                freq_start: Some(1.0),
                freq_end: Some(7.0),
            },
        ];

        let h = 1e-6;
        for seg in segments {
            let curve = PiecewiseCurveV1 {
                keyframes: vec![
                    CurveKeyframeV1 { x: 1.0, y: 2.0 },
                    CurveKeyframeV1 { x: 4.0, y: 10.0 },
                ],
                segments: vec![seg],
                clamp_outside: Some(true),
            };
            for step in 1..100 {
                let x = 1.0 + 3.0 * (step as f64 / 100.0);
                // Avoid exact ramp corner kinks of sawtooth/chirp where second derivative jumps
                let eval = curve.evaluate(x);
                let yp = curve.evaluate(x + h).y;
                let ym = curve.evaluate(x - h).y;
                let fd = (yp - ym) / (2.0 * h);
                let tol = 1e-4 * (1.0 + eval.dy.abs());
                assert!(
                    (eval.dy - fd).abs() <= tol,
                    "kind={:?} x={x} analytic={} fd={} diff={}",
                    seg.kind,
                    eval.dy,
                    fd,
                    (eval.dy - fd).abs()
                );
            }
        }
    }

    #[test]
    fn clamp_outside_and_multi_segment_dispatch() {
        let curve = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 2.0, y: 5.0 },
                CurveKeyframeV1 { x: 4.0, y: 15.0 },
                CurveKeyframeV1 { x: 8.0, y: 7.0 },
            ],
            segments: vec![
                CurveSegmentV1::new(CurveSegmentKind::Linear),
                CurveSegmentV1::new(CurveSegmentKind::Smooth),
            ],
            clamp_outside: Some(true),
        };
        assert_eq!(curve.evaluate(0.0), CurveEval { y: 5.0, dy: 0.0 });
        assert_eq!(curve.evaluate(3.0), CurveEval { y: 10.0, dy: 5.0 });
        let mid = curve.evaluate(6.0);
        assert!((mid.y - 11.0).abs() < 1e-12);
        assert!((mid.dy - (-3.0)).abs() < 1e-12);
        assert_eq!(curve.evaluate(10.0), CurveEval { y: 7.0, dy: 0.0 });

        let mut unclamped = curve;
        unclamped.clamp_outside = Some(false);
        assert_eq!(unclamped.evaluate(0.0), CurveEval { y: 0.0, dy: 0.0 });
        assert_eq!(unclamped.evaluate(10.0), CurveEval { y: 0.0, dy: 0.0 });
        // Exact domain endpoints must stay continuous when clamp_outside == Some(false) (P3-1).
        assert_eq!(unclamped.evaluate(2.0), CurveEval { y: 5.0, dy: 5.0 });
        assert_eq!(unclamped.evaluate(8.0), CurveEval { y: 7.0, dy: 0.0 });
        assert_eq!(unclamped.evaluate(f64::NAN), CurveEval::default());
        // Exact clamp boundary must zero dy.
        assert_eq!(
            unclamped.evaluate_clamped(2.0, 5.0, 20.0),
            CurveEval { y: 5.0, dy: 0.0 }
        );
    }
}
