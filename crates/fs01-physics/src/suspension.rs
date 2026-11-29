use crate::{
    config::DEG,
    static_solver::{Dims, Wheel},
};
use fs01_math::{scalar, Mat3, Quat, Scalar, Vec3};

pub const SUSP_RATIO_MIN: Scalar = 0.2;
pub const SUSP_RATIO_MAX: Scalar = 2.5;

#[derive(Clone, Copy, Debug)]
struct Anchors {
    lower_front: Vec3,
    lower_rear: Vec3,
    upper_front: Vec3,
    upper_rear: Vec3,
    track: Vec3,
    rocker: Vec3,
    damper: Vec3,
}
#[derive(Clone, Copy, Debug)]
struct WheelLocal {
    lower: Vec3,
    upper: Vec3,
    track: Vec3,
    push: Vec3,
}
#[derive(Clone, Copy, Debug)]
struct Rocker {
    pivot: Vec3,
    push_arm: Vec3,
    damper_arm: Vec3,
    base_angle: Scalar,
}

#[derive(Clone, Copy, Debug)]
pub struct CornerDesign {
    pub bl_off_l: Vec3,
    bu_off_u: Vec3,
    c_off_bl: Vec3,
    pub t_off_bl: Vec3,
    pub p_off_bl: Vec3,
    line0: Vec3,
    pub axis_l: Vec3,
    pub axis_l_point: Vec3,
    axis_u: Vec3,
    axis_u_point: Vec3,
    rest_quat: Quat,
    pub axle0: Vec3,
    d0: Scalar,
    pub tie0: Scalar,
    pub push_len0: Scalar,
    tire_radius: Scalar,
    pub inner_track: Vec3,
    pub pivot: Vec3,
    pub push_arm: Vec3,
    pub damper_arm: Vec3,
    pub damper: Vec3,
    pub push_arm_rho: Scalar,
    pub push_arm_phi: Scalar,
    pub damper_length0: Scalar,
}
#[derive(Clone, Copy, Debug)]
pub struct CornerGeometry {
    pub index: usize,
    pub front: bool,
    pub z_sign: Scalar,
    pub wheel: Wheel,
    anchors: Anchors,
    local: WheelLocal,
    rocker: Rocker,
    pub rest_center: Vec3,
    pub rest_quat: Quat,
    pub design: CornerDesign,
}
#[derive(Clone, Copy, Debug)]
pub struct SuspensionGeometry {
    pub corners: [CornerGeometry; 4],
}

fn rocker_point(rocker: &Rocker, arm: Vec3, angle: Scalar) -> Vec3 {
    let cos = scalar::cos(angle);
    let sin = scalar::sin(angle);
    Vec3::new(
        rocker.pivot.x + arm.x * cos - arm.y * sin,
        rocker.pivot.y + arm.x * sin + arm.y * cos,
        rocker.pivot.z + arm.z,
    )
}

fn make_design(corner: &CornerGeometry) -> CornerDesign {
    let quat = corner.rest_quat;
    let center = corner.rest_center;
    let to_body = |local: Vec3| local.apply_quat(quat).add(center);
    let anchor = &corner.anchors;
    let bl0 = to_body(corner.local.lower);
    let bu0 = to_body(corner.local.upper);
    let t0 = to_body(corner.local.track);
    let p0 = to_body(corner.local.push);
    let line0 = bu0.sub(bl0).normalized();
    let axis_l = anchor.lower_front.sub(anchor.lower_rear).normalized();
    let axis_u = anchor.upper_front.sub(anchor.upper_rear).normalized();
    let push_tip0 = rocker_point(
        &corner.rocker,
        corner.rocker.push_arm,
        corner.rocker.base_angle,
    );
    let damper_tip0 = rocker_point(
        &corner.rocker,
        corner.rocker.damper_arm,
        corner.rocker.base_angle,
    );
    let axle0 = Vec3::new(0.0, 0.0, 1.0).apply_quat(quat);
    CornerDesign {
        bl_off_l: bl0.sub(anchor.lower_front),
        bu_off_u: bu0.sub(anchor.upper_front),
        c_off_bl: center.sub(bl0),
        t_off_bl: t0.sub(bl0),
        p_off_bl: p0.sub(bl0),
        line0,
        axis_l,
        axis_l_point: anchor.lower_front,
        axis_u,
        axis_u_point: anchor.upper_front,
        rest_quat: quat,
        axle0,
        d0: bu0.distance_to(bl0),
        tie0: t0.distance_to(anchor.track),
        push_len0: push_tip0.distance_to(p0),
        tire_radius: center.y,
        inner_track: anchor.track,
        pivot: corner.rocker.pivot,
        push_arm: corner.rocker.push_arm,
        damper_arm: corner.rocker.damper_arm,
        damper: anchor.damper,
        push_arm_rho: scalar::js_hypot2(corner.rocker.push_arm.x, corner.rocker.push_arm.y),
        push_arm_phi: scalar::atan2(corner.rocker.push_arm.y, corner.rocker.push_arm.x),
        damper_length0: damper_tip0.distance_to(anchor.damper),
    }
}

#[allow(clippy::approx_constant)] // 0.318 m is a hardpoint, not FRAC_1_PI.
pub fn suspension_build(dims: &Dims, wheels: &[Wheel; 4]) -> SuspensionGeometry {
    let corners = wheels.map(|wheel| {
        let index = wheel.index;
        let front = wheel.front;
        let z_sign = wheel.z_sign;
        let body = if front {
            Anchors {
                lower_front: Vec3::new(wheel.x + 0.240, 0.266, z_sign * 0.106),
                lower_rear: Vec3::new(wheel.x - 0.300, 0.274, z_sign * 0.132),
                upper_front: Vec3::new(wheel.x + 0.100, 0.386, z_sign * 0.120),
                upper_rear: Vec3::new(wheel.x - 0.320, 0.362, z_sign * 0.156),
                track: Vec3::new(wheel.x - 0.120, 0.318, z_sign * 0.092),
                rocker: Vec3::new(wheel.x - 0.275, 0.425, z_sign * 0.112),
                damper: Vec3::new(wheel.x - 0.660, 0.305, z_sign * 0.088),
            }
        } else {
            Anchors {
                lower_front: Vec3::new(wheel.x + 0.260, 0.180, z_sign * 0.104),
                lower_rear: Vec3::new(wheel.x - 0.015, 0.205, z_sign * 0.088),
                upper_front: Vec3::new(wheel.x + 0.200, 0.348, z_sign * 0.102),
                upper_rear: Vec3::new(wheel.x - 0.180, 0.362, z_sign * 0.084),
                track: Vec3::new(wheel.x + 0.060, 0.262, z_sign * 0.102),
                rocker: Vec3::new(wheel.x + 0.240, 0.220, z_sign * 0.072),
                damper: Vec3::new(wheel.x + 0.520, 0.360, z_sign * 0.042),
            }
        };
        let local = WheelLocal {
            lower: Vec3::new(0.015, -0.215, -z_sign * 0.105),
            upper: Vec3::new(-0.010, 0.215, -z_sign * 0.105),
            track: if front {
                Vec3::new(-0.102, -0.0105, -z_sign * 0.105)
            } else {
                Vec3::new(0.065, -0.0505, -z_sign * 0.105)
            },
            push: if front {
                Vec3::new(0.020, -0.175, -z_sign * 0.097)
            } else {
                Vec3::new(0.000, 0.212, -z_sign * 0.080)
            },
        };
        let rocker = Rocker {
            pivot: body.rocker,
            push_arm: if front {
                Vec3::new(-0.0160, -0.0230, 0.0)
            } else {
                Vec3::new(-0.0268, -0.0085, 0.0)
            },
            damper_arm: if front {
                Vec3::new(0.000, -0.125, 0.0)
            } else {
                Vec3::new(-0.090, 0.026, 0.0)
            },
            base_angle: 0.0,
        };
        let camber = -z_sign * (if front { 1.15 } else { 0.8 }) * DEG;
        let rest_center = Vec3::new(wheel.x, dims.r, wheel.z);
        let rest_quat = Quat::from_axis_angle(Vec3::new(1.0, 0.0, 0.0), camber);
        let mut corner = CornerGeometry {
            index,
            front,
            z_sign,
            wheel,
            anchors: body,
            local,
            rocker,
            rest_center,
            rest_quat,
            design: CornerDesign {
                bl_off_l: Vec3::zero(),
                bu_off_u: Vec3::zero(),
                c_off_bl: Vec3::zero(),
                t_off_bl: Vec3::zero(),
                p_off_bl: Vec3::zero(),
                line0: Vec3::zero(),
                axis_l: Vec3::zero(),
                axis_l_point: Vec3::zero(),
                axis_u: Vec3::zero(),
                axis_u_point: Vec3::zero(),
                rest_quat,
                axle0: Vec3::zero(),
                d0: 0.0,
                tie0: 0.0,
                push_len0: 0.0,
                tire_radius: 0.0,
                inner_track: Vec3::zero(),
                pivot: Vec3::zero(),
                push_arm: Vec3::zero(),
                damper_arm: Vec3::zero(),
                damper: Vec3::zero(),
                push_arm_rho: 0.0,
                push_arm_phi: 0.0,
                damper_length0: 0.0,
            },
        };
        corner.design = make_design(&corner);
        corner
    });
    SuspensionGeometry { corners }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct EvalState {
    pub f0: Scalar,
    pub f1: Scalar,
    pub f2: Scalar,
    pub bl: Vec3,
    bu: Vec3,
    c: Vec3,
    pub t: Vec3,
    pub p: Vec3,
    line: Vec3,
    seg_len: Scalar,
    q0: Quat,
    qs: Quat,
    pub qu: Quat,
    pub wheel_quat: Quat,
    pub axle: Vec3,
    pub nb: Vec3,
    pub cb: Scalar,
    pub down_projection: Scalar,
}
impl EvalState {
    fn new() -> Self {
        Self {
            q0: Quat::identity(),
            qs: Quat::identity(),
            qu: Quat::identity(),
            wheel_quat: Quat::identity(),
            nb: Vec3::new(0.0, 1.0, 0.0),
            down_projection: 1.0,
            ..Self::default()
        }
    }
}

#[allow(clippy::too_many_arguments)] // Keep the JS call signature.
pub(crate) fn eval_into(
    corner: &CornerGeometry,
    body_pos: Vec3,
    body_quat: Quat,
    rack_shift: Scalar,
    th_l: Scalar,
    th_u: Scalar,
    spin: Scalar,
    road_y: Scalar,
) -> EvalState {
    let d = &corner.design;
    let in_tr = Vec3::new(
        d.inner_track.x,
        d.inner_track.y,
        d.inner_track.z + if corner.front { rack_shift } else { 0.0 },
    );
    let cl = scalar::cos(th_l);
    let sl = scalar::sin(th_l);
    let omc_l = 1.0 - cl;
    let kl = d.axis_l;
    let vl = d.bl_off_l;
    let dot_l = kl.x * vl.x + kl.y * vl.y + kl.z * vl.z;
    let bl = Vec3::new(
        d.axis_l_point.x + vl.x * cl + (kl.y * vl.z - kl.z * vl.y) * sl + kl.x * dot_l * omc_l,
        d.axis_l_point.y + vl.y * cl + (kl.z * vl.x - kl.x * vl.z) * sl + kl.y * dot_l * omc_l,
        d.axis_l_point.z + vl.z * cl + (kl.x * vl.y - kl.y * vl.x) * sl + kl.z * dot_l * omc_l,
    );
    let cu = scalar::cos(th_u);
    let su = scalar::sin(th_u);
    let omc_u = 1.0 - cu;
    let ku = d.axis_u;
    let vu = d.bu_off_u;
    let dot_u = ku.x * vu.x + ku.y * vu.y + ku.z * vu.z;
    let bu = Vec3::new(
        d.axis_u_point.x + vu.x * cu + (ku.y * vu.z - ku.z * vu.y) * su + ku.x * dot_u * omc_u,
        d.axis_u_point.y + vu.y * cu + (ku.z * vu.x - ku.x * vu.z) * su + ku.y * dot_u * omc_u,
        d.axis_u_point.z + vu.z * cu + (ku.x * vu.y - ku.y * vu.x) * su + ku.z * dot_u * omc_u,
    );
    let delta = bu.sub(bl);
    let seg_len = scalar::js_hypot3(delta.x, delta.y, delta.z);
    let inv_seg = if seg_len > 1e-15 { 1.0 / seg_len } else { 0.0 };
    let line = delta.scale(inv_seg);
    let l0 = d.line0;
    let r = l0.x * line.x + l0.y * line.y + l0.z * line.z + 1.0;
    let (mut q0x, mut q0y, mut q0z, mut q0w);
    if r < 1e-6 {
        if l0.x.abs() > l0.z.abs() {
            q0x = -l0.y;
            q0y = l0.x;
            q0z = 0.0;
            q0w = 0.0;
        } else {
            q0x = 0.0;
            q0y = -l0.z;
            q0z = l0.y;
            q0w = 0.0;
        }
    } else {
        q0x = l0.y * line.z - l0.z * line.y;
        q0y = l0.z * line.x - l0.x * line.z;
        q0z = l0.x * line.y - l0.y * line.x;
        q0w = r;
    }
    let q0_len = scalar::js_hypot4(q0x, q0y, q0z, q0w);
    if q0_len > 0.0 {
        let inv = 1.0 / q0_len;
        q0x *= inv;
        q0y *= inv;
        q0z *= inv;
        q0w *= inv;
    } else {
        q0x = 0.0;
        q0y = 0.0;
        q0z = 0.0;
        q0w = 1.0;
    }
    let q0 = Quat::new(q0w, q0x, q0y, q0z);
    let half_spin = spin * 0.5;
    let s_spin = scalar::sin(half_spin);
    let qs = Quat::new(
        scalar::cos(half_spin),
        line.x * s_spin,
        line.y * s_spin,
        line.z * s_spin,
    );
    let qu = Quat::new(
        qs.w * q0.w - qs.x * q0.x - qs.y * q0.y - qs.z * q0.z,
        qs.x * q0.w + qs.w * q0.x + qs.y * q0.z - qs.z * q0.y,
        qs.y * q0.w + qs.w * q0.y + qs.z * q0.x - qs.x * q0.z,
        qs.z * q0.w + qs.w * q0.z + qs.x * q0.y - qs.y * q0.x,
    );
    let rotate_offset = |v: Vec3| {
        let tx = 2.0 * (qu.y * v.z - qu.z * v.y);
        let ty = 2.0 * (qu.z * v.x - qu.x * v.z);
        let tz = 2.0 * (qu.x * v.y - qu.y * v.x);
        Vec3::new(
            bl.x + v.x + qu.w * tx + (qu.y * tz - qu.z * ty),
            bl.y + v.y + qu.w * ty + (qu.z * tx - qu.x * tz),
            bl.z + v.z + qu.w * tz + (qu.x * ty - qu.y * tx),
        )
    };
    let c = rotate_offset(d.c_off_bl);
    let t = rotate_offset(d.t_off_bl);
    let p = rotate_offset(d.p_off_bl);
    let axle = {
        let v = d.axle0;
        let tx = 2.0 * (qu.y * v.z - qu.z * v.y);
        let ty = 2.0 * (qu.z * v.x - qu.x * v.z);
        let tz = 2.0 * (qu.x * v.y - qu.y * v.x);
        Vec3::new(
            v.x + qu.w * tx + (qu.y * tz - qu.z * ty),
            v.y + qu.w * ty + (qu.z * tx - qu.x * tz),
            v.z + qu.w * tz + (qu.x * ty - qu.y * tx),
        )
    };
    let nb = Vec3::new(
        2.0 * (body_quat.x * body_quat.y + body_quat.w * body_quat.z),
        1.0 - 2.0 * (body_quat.x * body_quat.x + body_quat.z * body_quat.z),
        2.0 * (body_quat.y * body_quat.z - body_quat.w * body_quat.x),
    );
    let cb = road_y - body_pos.y;
    let nb_dot_axle = nb.x * axle.x + nb.y * axle.y + nb.z * axle.z;
    let down_projection = scalar::sqrt(scalar::js_max(0.0, 1.0 - nb_dot_axle * nb_dot_axle));
    let rq = d.rest_quat;
    let wheel_quat = Quat::new(
        qu.w * rq.w - qu.x * rq.x - qu.y * rq.y - qu.z * rq.z,
        qu.x * rq.w + qu.w * rq.x + qu.y * rq.z - qu.z * rq.y,
        qu.y * rq.w + qu.w * rq.y + qu.z * rq.x - qu.x * rq.z,
        qu.z * rq.w + qu.w * rq.z + qu.x * rq.y - qu.y * rq.x,
    );
    EvalState {
        f0: seg_len - d.d0,
        f1: scalar::js_hypot3(t.x - in_tr.x, t.y - in_tr.y, t.z - in_tr.z) - d.tie0,
        f2: nb.x * c.x + nb.y * c.y + nb.z * c.z - d.tire_radius * down_projection - cb,
        bl,
        bu,
        c,
        t,
        p,
        line,
        seg_len,
        q0,
        qs,
        qu,
        wheel_quat,
        axle,
        nb,
        cb,
        down_projection,
    }
}

#[allow(clippy::too_many_arguments)]
fn jacobian_numeric(
    corner: &CornerGeometry,
    body_pos: Vec3,
    body_quat: Quat,
    rack_shift: Scalar,
    e: &EvalState,
    th_l: Scalar,
    th_u: Scalar,
    spin: Scalar,
    road_y: Scalar,
) -> Mat3 {
    let eps = 1e-6;
    let (f0, f1, f2) = (e.f0, e.f1, e.f2);
    let el = eval_into(
        corner,
        body_pos,
        body_quat,
        rack_shift,
        th_l + eps,
        th_u,
        spin,
        road_y,
    );
    let eu = eval_into(
        corner,
        body_pos,
        body_quat,
        rack_shift,
        th_l,
        th_u + eps,
        spin,
        road_y,
    );
    let es = eval_into(
        corner,
        body_pos,
        body_quat,
        rack_shift,
        th_l,
        th_u,
        spin + eps,
        road_y,
    );
    Mat3::new([
        [(el.f0 - f0) / eps, (eu.f0 - f0) / eps, (es.f0 - f0) / eps],
        [(el.f1 - f1) / eps, (eu.f1 - f1) / eps, (es.f1 - f1) / eps],
        [(el.f2 - f2) / eps, (eu.f2 - f2) / eps, (es.f2 - f2) / eps],
    ])
}

#[allow(clippy::neg_cmp_op_on_partial_ord)] // !(x > eps) intentionally includes NaN.
fn jacobian_analytic(corner: &CornerGeometry, e: &EvalState, rack_shift: Scalar) -> Option<Mat3> {
    let d = &corner.design;
    let seg_len = e.seg_len;
    if !(seg_len > 1e-12) {
        return None;
    }
    let inv_seg = 1.0 / seg_len;
    let line = e.line;
    let q0 = e.q0;
    if q0.w.abs() < 1e-12 {
        return None;
    }
    let qs = e.qs;
    let qu = e.qu;
    let l0 = d.line0;
    let nrm = (1.0 + (l0.x * line.x + l0.y * line.y + l0.z * line.z)) / q0.w;
    if !nrm.is_finite() || nrm.abs() < 1e-12 {
        return None;
    }
    let inv_nrm = 1.0 / nrm;
    let r_l = e.bl.sub(d.axis_l_point);
    let dbl = d.axis_l.cross(r_l);
    let r_u = e.bu.sub(d.axis_u_point);
    let dbu = d.axis_u.cross(r_u);
    let l_dot_neg_bl = -(line.x * dbl.x + line.y * dbl.y + line.z * dbl.z);
    let dll = Vec3::new(
        (-dbl.x - line.x * l_dot_neg_bl) * inv_seg,
        (-dbl.y - line.y * l_dot_neg_bl) * inv_seg,
        (-dbl.z - line.z * l_dot_neg_bl) * inv_seg,
    );
    let l_dot_bu = line.x * dbu.x + line.y * dbu.y + line.z * dbu.z;
    let dlu = Vec3::new(
        (dbu.x - line.x * l_dot_bu) * inv_seg,
        (dbu.y - line.y * l_dot_bu) * inv_seg,
        (dbu.z - line.z * l_dot_bu) * inv_seg,
    );
    let s_spin = line.x * qs.x + line.y * qs.y + line.z * qs.z;
    let quaternion_derivative = |dl: Vec3| {
        let axd = l0.cross(dl);
        let ad = l0.x * dl.x + l0.y * dl.y + l0.z * dl.z;
        let dq0 = Quat::new(
            (ad - ad * q0.w * inv_nrm) * inv_nrm,
            (axd.x - ad * q0.x * inv_nrm) * inv_nrm,
            (axd.y - ad * q0.y * inv_nrm) * inv_nrm,
            (axd.z - ad * q0.z * inv_nrm) * inv_nrm,
        );
        let ds = dl.scale(s_spin);
        let dqu = Quat::new(
            qs.w * dq0.w
                - qs.x * dq0.x
                - qs.y * dq0.y
                - qs.z * dq0.z
                - (ds.x * q0.x + ds.y * q0.y + ds.z * q0.z),
            qs.x * dq0.w + qs.w * dq0.x + qs.y * dq0.z - qs.z * dq0.y
                + (ds.x * q0.w + ds.y * q0.z - ds.z * q0.y),
            qs.y * dq0.w + qs.w * dq0.y + qs.z * dq0.x - qs.x * dq0.z
                + (ds.y * q0.w + ds.z * q0.x - ds.x * q0.z),
            qs.z * dq0.w + qs.w * dq0.z + qs.x * dq0.y - qs.y * dq0.x
                + (ds.z * q0.w + ds.x * q0.y - ds.y * q0.x),
        );
        Vec3::new(
            2.0 * (dqu.x * qu.w - dqu.w * qu.x - dqu.y * qu.z + dqu.z * qu.y),
            2.0 * (dqu.y * qu.w - dqu.w * qu.y - dqu.z * qu.x + dqu.x * qu.z),
            2.0 * (dqu.z * qu.w - dqu.w * qu.z - dqu.x * qu.y + dqu.y * qu.x),
        )
    };
    let om_l = quaternion_derivative(dll);
    let om_u = quaternion_derivative(dlu);
    let om_s = line;
    let in_tr_z = d.inner_track.z + if corner.front { rack_shift } else { 0.0 };
    let tv = Vec3::new(
        e.t.x - d.inner_track.x,
        e.t.y - d.inner_track.y,
        e.t.z - in_tr_z,
    );
    let t_len = scalar::js_hypot3(tv.x, tv.y, tv.z);
    let inv_t = if t_len > 1e-12 { 1.0 / t_len } else { 0.0 };
    let f1v = tv.scale(inv_t);
    let t_rel = e.t.sub(e.bl);
    let c_rel = e.c.sub(e.bl);
    let ax = e.axle;
    let nb = e.nb;
    let down = e.down_projection;
    let nb_dot_axle = nb.x * ax.x + nb.y * ax.y + nb.z * ax.z;
    let down_factor = if down > 1e-9 {
        -(d.tire_radius * nb_dot_axle) / down
    } else {
        0.0
    };
    let j00 = -(line.x * dbl.x + line.y * dbl.y + line.z * dbl.z);
    let dt_l = om_l.cross(t_rel).add(dbl);
    let dc_l = om_l.cross(c_rel).add(dbl);
    let da_l = om_l.cross(ax);
    let j10 = f1v.dot(dt_l);
    let j20 = nb.dot(dc_l) - down_factor * nb.dot(da_l);
    let j01 = line.x * dbu.x + line.y * dbu.y + line.z * dbu.z;
    let dt_u = om_u.cross(t_rel);
    let dc_u = om_u.cross(c_rel);
    let da_u = om_u.cross(ax);
    let j11 = f1v.dot(dt_u);
    let j21 = nb.dot(dc_u) - down_factor * nb.dot(da_u);
    let dt_s = om_s.cross(t_rel);
    let dc_s = om_s.cross(c_rel);
    let da_s = om_s.cross(ax);
    let j12 = f1v.dot(dt_s);
    let j22 = nb.dot(dc_s) - down_factor * nb.dot(da_s);
    let j = Mat3::new([[j00, j01, 0.0], [j10, j11, j12], [j20, j21, j22]]);
    if j.rows.iter().flatten().all(|value| value.is_finite()) {
        Some(j)
    } else {
        None
    }
}

#[derive(Clone, Copy, Debug)]
struct RawSolution {
    th_l: Scalar,
    th_u: Scalar,
    spin: Scalar,
    converged: bool,
    error: Scalar,
    has_j: bool,
    eval: EvalState,
    jacobian: Mat3,
}
fn solve_raw(
    corner: &CornerGeometry,
    body_pos: Vec3,
    body_quat: Quat,
    rack_shift: Scalar,
    seed: Option<CornerSeed>,
    cold: bool,
    road_y: Scalar,
) -> RawSolution {
    let start = if cold { None } else { seed };
    let mut th_l = start.map_or(0.0, |s| if s.th_l.is_nan() { 0.0 } else { s.th_l });
    let mut th_u = start.map_or(0.0, |s| if s.th_u.is_nan() { 0.0 } else { s.th_u });
    let mut spin = start.map_or(0.0, |s| if s.spin.is_nan() { 0.0 } else { s.spin });
    let mut last_j = Mat3::new([[0.0; 3]; 3]);
    let mut has_last_j = false;
    let mut converged_final = false;
    let mut eval = EvalState::new();
    for _ in 0..12 {
        eval = eval_into(
            corner, body_pos, body_quat, rack_shift, th_l, th_u, spin, road_y,
        );
        let norm = scalar::js_max(scalar::js_max(eval.f0.abs(), eval.f1.abs()), eval.f2.abs());
        if norm < 1e-9 {
            converged_final = true;
            break;
        }
        let j = jacobian_analytic(corner, &eval, rack_shift).unwrap_or_else(|| {
            jacobian_numeric(
                corner, body_pos, body_quat, rack_shift, &eval, th_l, th_u, spin, road_y,
            )
        });
        last_j = j;
        has_last_j = true;
        let Some(delta) = j.solve_cramer([-eval.f0, -eval.f1, -eval.f2]) else {
            break;
        };
        let scale = scalar::js_max(
            scalar::js_max(delta[0].abs(), delta[1].abs()),
            delta[2].abs(),
        );
        let limiter = if scale > 0.25 { 0.25 / scale } else { 1.0 };
        th_l += delta[0] * limiter;
        th_u += delta[1] * limiter;
        spin += delta[2] * limiter;
        if !th_l.is_finite() || !th_u.is_finite() || !spin.is_finite() {
            break;
        }
    }
    if !converged_final {
        eval = eval_into(
            corner, body_pos, body_quat, rack_shift, th_l, th_u, spin, road_y,
        );
    }
    let norm = scalar::js_max(scalar::js_max(eval.f0.abs(), eval.f1.abs()), eval.f2.abs());
    let converged = norm < 1e-6;
    let mut has_j = true;
    let jacobian = match jacobian_analytic(corner, &eval, rack_shift) {
        Some(j) => j,
        None if has_last_j => last_j,
        None => {
            has_j = true;
            jacobian_numeric(
                corner, body_pos, body_quat, rack_shift, &eval, th_l, th_u, spin, road_y,
            )
        }
    };
    RawSolution {
        th_l,
        th_u,
        spin,
        converged,
        error: norm,
        has_j,
        eval,
        jacobian,
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct CornerSeed {
    pub th_l: Scalar,
    pub th_u: Scalar,
    pub spin: Scalar,
    pub rocker_angle: Scalar,
}
#[derive(Clone, Copy, Debug)]
pub struct RockerSolution {
    pub angle: Scalar,
    pub residual: Scalar,
    pub feasible: bool,
    pub branch: i32,
}

fn rocker_residual(d: &CornerDesign, p: Vec3, angle: Scalar) -> Scalar {
    let cos = scalar::cos(angle);
    let sin = scalar::sin(angle);
    let rx = d.pivot.x + d.push_arm.x * cos - d.push_arm.y * sin - p.x;
    let ry = d.pivot.y + d.push_arm.x * sin + d.push_arm.y * cos - p.y;
    let rz = d.pivot.z + d.push_arm.z - p.z;
    (scalar::js_hypot3(rx, ry, rz) - d.push_len0).abs()
}
fn unwrap_near(angle: Scalar, reference: Scalar) -> Scalar {
    let mut diff = angle - reference;
    while diff > scalar::PI {
        diff -= 2.0 * scalar::PI;
    }
    while diff <= -scalar::PI {
        diff += 2.0 * scalar::PI;
    }
    reference + diff
}
fn wrapped_angle_diff(a: Scalar, b: Scalar) -> Scalar {
    let mut diff = a - b;
    while diff > scalar::PI {
        diff -= 2.0 * scalar::PI;
    }
    while diff <= -scalar::PI {
        diff += 2.0 * scalar::PI;
    }
    diff.abs()
}
fn rocker_angle_scalar(corner: &CornerGeometry, p: Vec3, seed: Option<Scalar>) -> RockerSolution {
    let d = &corner.design;
    let target = d.push_len0;
    let rho = d.push_arm_rho;
    let phi = d.push_arm_phi;
    let ux = p.x - d.pivot.x;
    let uy = p.y - d.pivot.y;
    let uz = p.z - (d.pivot.z + d.push_arm.z);
    let a = scalar::js_hypot2(ux, uy);
    let seed_angle = seed
        .filter(|value| value.is_finite())
        .unwrap_or(corner.rocker.base_angle);
    let alpha = scalar::atan2(uy, ux);
    let base = alpha - phi;
    let d2 = target * target - uz * uz;
    if a < 1e-12 || d2 < 0.0 {
        let held = if seed_angle.is_finite() {
            seed_angle
        } else {
            base
        };
        return RockerSolution {
            angle: held,
            residual: rocker_residual(d, p, held),
            feasible: false,
            branch: 0,
        };
    }
    let c = (rho * rho + a * a - d2) / (2.0 * rho * a);
    if !c.is_finite() || c.abs() > 1.0 + 1e-12 {
        let held = if seed_angle.is_finite() {
            seed_angle
        } else {
            base
        };
        return RockerSolution {
            angle: held,
            residual: rocker_residual(d, p, held),
            feasible: false,
            branch: 0,
        };
    }
    let psi = scalar::acos(scalar::clamp(c, -1.0, 1.0));
    let c0 = base + psi;
    let c1 = base - psi;
    let use_first = wrapped_angle_diff(c0, seed_angle) <= wrapped_angle_diff(c1, seed_angle);
    let angle = unwrap_near(if use_first { c0 } else { c1 }, seed_angle);
    let residual = rocker_residual(d, p, angle);
    let degenerate = psi < 1e-9 || scalar::PI - psi < 1e-9;
    RockerSolution {
        angle,
        residual,
        feasible: residual <= 1e-9,
        branch: if degenerate {
            0
        } else if use_first {
            1
        } else {
            -1
        },
    }
}
fn coil_length(d: &CornerDesign, angle: Scalar) -> Scalar {
    let cos = scalar::cos(angle);
    let sin = scalar::sin(angle);
    let rx = d.pivot.x + d.damper_arm.x * cos - d.damper_arm.y * sin - d.damper.x;
    let ry = d.pivot.y + d.damper_arm.x * sin + d.damper_arm.y * cos - d.damper.y;
    let rz = d.pivot.z + d.damper_arm.z - d.damper.z;
    scalar::js_hypot3(rx, ry, rz)
}

fn motion_ratio(
    d: &CornerDesign,
    e: &EvalState,
    j: Mat3,
    rocker_angle: Scalar,
) -> Option<(Scalar, Scalar)> {
    let dq = j.solve_cramer([0.0, 0.0, -1.0])?;
    let (dth_l, dth_u, dspin) = (dq[0], dq[1], dq[2]);
    let seg_len = e.seg_len;
    if seg_len < 1e-12 {
        return None;
    }
    let inv_seg = 1.0 / seg_len;
    let line = e.line;
    let q0 = e.q0;
    if q0.w.abs() < 1e-12 {
        return None;
    }
    let qs = e.qs;
    let qu = e.qu;
    let l0 = d.line0;
    let nrm = (1.0 + (l0.x * line.x + l0.y * line.y + l0.z * line.z)) / q0.w;
    if !nrm.is_finite() || nrm.abs() < 1e-12 {
        return None;
    }
    let inv_nrm = 1.0 / nrm;
    let s_spin = line.x * qs.x + line.y * qs.y + line.z * qs.z;
    let p_rel = e.p.sub(e.bl);
    let dbl = d.axis_l.cross(e.bl.sub(d.axis_l_point));
    let l_dot_neg_bl = -(line.x * dbl.x + line.y * dbl.y + line.z * dbl.z);
    let dll = Vec3::new(
        (-dbl.x - line.x * l_dot_neg_bl) * inv_seg,
        (-dbl.y - line.y * l_dot_neg_bl) * inv_seg,
        (-dbl.z - line.z * l_dot_neg_bl) * inv_seg,
    );
    let derivative = |dl: Vec3| {
        let axd = l0.cross(dl);
        let ad = l0.x * dl.x + l0.y * dl.y + l0.z * dl.z;
        let dq0 = Quat::new(
            (ad - ad * q0.w * inv_nrm) * inv_nrm,
            (axd.x - ad * q0.x * inv_nrm) * inv_nrm,
            (axd.y - ad * q0.y * inv_nrm) * inv_nrm,
            (axd.z - ad * q0.z * inv_nrm) * inv_nrm,
        );
        let ds = dl.scale(s_spin);
        let dqu = Quat::new(
            qs.w * dq0.w
                - qs.x * dq0.x
                - qs.y * dq0.y
                - qs.z * dq0.z
                - (ds.x * q0.x + ds.y * q0.y + ds.z * q0.z),
            qs.x * dq0.w + qs.w * dq0.x + qs.y * dq0.z - qs.z * dq0.y
                + (ds.x * q0.w + ds.y * q0.z - ds.z * q0.y),
            qs.y * dq0.w + qs.w * dq0.y + qs.z * dq0.x - qs.x * dq0.z
                + (ds.y * q0.w + ds.z * q0.x - ds.x * q0.z),
            qs.z * dq0.w + qs.w * dq0.z + qs.x * dq0.y - qs.y * dq0.x
                + (ds.z * q0.w + ds.x * q0.y - ds.y * q0.x),
        );
        Vec3::new(
            2.0 * (dqu.x * qu.w - dqu.w * qu.x - dqu.y * qu.z + dqu.z * qu.y),
            2.0 * (dqu.y * qu.w - dqu.w * qu.y - dqu.z * qu.x + dqu.x * qu.z),
            2.0 * (dqu.z * qu.w - dqu.w * qu.z - dqu.x * qu.y + dqu.y * qu.x),
        )
    };
    let om_l = derivative(dll);
    let dbu = d.axis_u.cross(e.bu.sub(d.axis_u_point));
    let l_dot_bu = line.x * dbu.x + line.y * dbu.y + line.z * dbu.z;
    let dlu = Vec3::new(
        (dbu.x - line.x * l_dot_bu) * inv_seg,
        (dbu.y - line.y * l_dot_bu) * inv_seg,
        (dbu.z - line.z * l_dot_bu) * inv_seg,
    );
    let om_u = derivative(dlu);
    let dp_l = dbl.add(om_l.cross(p_rel));
    let dp_u = om_u.cross(p_rel);
    let dp_s = line.cross(p_rel);
    let dp = Vec3::new(
        dp_l.x * dth_l + dp_u.x * dth_u + dp_s.x * dspin,
        dp_l.y * dth_l + dp_u.y * dth_u + dp_s.y * dspin,
        dp_l.z * dth_l + dp_u.z * dth_u + dp_s.z * dspin,
    );
    let cos = scalar::cos(rocker_angle);
    let sin = scalar::sin(rocker_angle);
    let tip = Vec3::new(
        d.pivot.x + d.push_arm.x * cos - d.push_arm.y * sin,
        d.pivot.y + d.push_arm.x * sin + d.push_arm.y * cos,
        d.pivot.z + d.push_arm.z,
    );
    let dtip = Vec3::new(
        -d.push_arm.x * sin - d.push_arm.y * cos,
        d.push_arm.x * cos - d.push_arm.y * sin,
        0.0,
    );
    let w = tip.sub(e.p);
    let denom = w.x * dtip.x + w.y * dtip.y;
    if !denom.is_finite() || denom.abs() < 1e-12 {
        return None;
    }
    let dtheta = (w.x * dp.x + w.y * dp.y + w.z * dp.z) / denom;
    let dmp_tip = Vec3::new(
        d.pivot.x + d.damper_arm.x * cos - d.damper_arm.y * sin,
        d.pivot.y + d.damper_arm.x * sin + d.damper_arm.y * cos,
        d.pivot.z + d.damper_arm.z,
    );
    let ddmp = Vec3::new(
        -d.damper_arm.x * sin - d.damper_arm.y * cos,
        d.damper_arm.x * cos - d.damper_arm.y * sin,
        0.0,
    );
    let v = dmp_tip.sub(d.damper);
    let v_len = scalar::js_hypot3(v.x, v.y, v.z);
    if v_len < 1e-12 {
        return None;
    }
    let dl_dtheta = (v.x * ddmp.x + v.y * ddmp.y) / v_len;
    let ratio = dl_dtheta * dtheta;
    if !dtheta.is_finite() || !ratio.is_finite() {
        None
    } else {
        Some((ratio, dtheta))
    }
}

#[derive(Clone, Copy, Debug)]
pub struct CornerSolution {
    pub th_l: Scalar,
    pub th_u: Scalar,
    pub spin: Scalar,
    pub converged: bool,
    pub error: Scalar,
    pub rocker: RockerSolution,
    pub coil_length: Scalar,
    pub motion_ratio: Option<Scalar>,
    pub d_theta_dy: Option<Scalar>,
    pub motion_ratio_ok: bool,
    pub ok: bool,
    pub seed: CornerSeed,
    pub wheel_pos_body: Vec3,
    pub contact_body: Vec3,
    pub wheel_pos_road: Vec3,
    pub contact_road: Vec3,
    pub push_point: Vec3,
    pub wheel_quat: Quat,
    pub rocker_angle: Scalar,
    pub road_y: Scalar,
}

pub fn solve_corner(
    corner: &CornerGeometry,
    body_pos: Vec3,
    body_quat: Quat,
    rack_shift: Scalar,
    seed: Option<CornerSeed>,
    with_ratio: bool,
    road_y: Scalar,
) -> CornerSolution {
    let mut raw = solve_raw(corner, body_pos, body_quat, rack_shift, seed, false, road_y);
    if !raw.converged {
        let cold = solve_raw(corner, body_pos, body_quat, rack_shift, None, true, road_y);
        if cold.error < raw.error {
            raw = cold;
        }
    }
    let e = raw.eval;
    let seed_angle = seed.and_then(|value| {
        if value.rocker_angle.is_finite() {
            Some(value.rocker_angle)
        } else {
            None
        }
    });
    let mut rocker = rocker_angle_scalar(corner, e.p, seed_angle);
    let mut coil = coil_length(&corner.design, rocker.angle);
    let mut ratio = None;
    let mut dtheta = None;
    let mut ratio_ok = false;
    if with_ratio && raw.has_j {
        if let Some((value, derivative)) =
            motion_ratio(&corner.design, &e, raw.jacobian, rocker.angle)
        {
            ratio = Some(value);
            dtheta = if derivative.is_finite() {
                Some(derivative)
            } else {
                None
            };
            ratio_ok = value > SUSP_RATIO_MIN && value < SUSP_RATIO_MAX;
        }
    }
    let ok = raw.converged && rocker.feasible && (!with_ratio || ratio_ok);
    let nb_dot_axle = e.nb.x * e.axle.x + e.nb.y * e.axle.y + e.nb.z * e.axle.z;
    let mut down = Vec3::new(
        -e.nb.x + e.axle.x * nb_dot_axle,
        -e.nb.y + e.axle.y * nb_dot_axle,
        -e.nb.z + e.axle.z * nb_dot_axle,
    );
    let down_len_sq = down.x * down.x + down.y * down.y + down.z * down.z;
    if down_len_sq > 1e-12 {
        let inv = 1.0 / scalar::sqrt(down_len_sq);
        down.x *= inv;
        down.y *= inv;
        down.z *= inv;
    } else {
        down = Vec3::new(0.0, -1.0, 0.0);
    }
    let mut wb = e.c;
    let mut cb = wb.add(down.scale(corner.design.tire_radius));
    let mut pb = e.p;
    let mut wr = wb.apply_quat(body_quat).add(body_pos);
    let mut cr = cb.apply_quat(body_quat).add(body_pos);
    if !ok && cr.y.is_finite() {
        let dy = road_y - cr.y;
        cr.y += dy;
        wr.y += dy;
        let correction = e.nb.scale(dy);
        wb = wb.add(correction);
        cb = cb.add(correction);
        pb = pb.add(correction);
        rocker = rocker_angle_scalar(corner, pb, seed_angle);
        coil = coil_length(&corner.design, rocker.angle);
        ratio = None;
        dtheta = None;
        ratio_ok = false;
    }
    CornerSolution {
        th_l: raw.th_l,
        th_u: raw.th_u,
        spin: raw.spin,
        converged: raw.converged,
        error: raw.error,
        rocker,
        coil_length: coil,
        motion_ratio: ratio,
        d_theta_dy: dtheta,
        motion_ratio_ok: ratio_ok,
        ok,
        seed: CornerSeed {
            th_l: raw.th_l,
            th_u: raw.th_u,
            spin: raw.spin,
            rocker_angle: rocker.angle,
        },
        wheel_pos_body: wb,
        contact_body: cb,
        wheel_pos_road: wr,
        contact_road: cr,
        push_point: pb,
        wheel_quat: e.wheel_quat,
        rocker_angle: rocker.angle,
        road_y,
    }
}
