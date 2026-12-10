use crate::{
    config::{
        inboard_cartridge_template, ActuationMode, AxleMechanismSpecV1, SetupV1, VehicleSpecV1,
        DEG, RAD,
    },
    static_solver::Wheel,
};
use fs01_math::{scalar, Mat3, Quat, Scalar, Vec3};

pub const SUSP_RATIO_MIN: Scalar = 0.2;
pub const SUSP_INSTANT_RATIO_MIN: Scalar = 0.05;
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
    arb_arm: Vec3,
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
    pub nominal_push_len0: Scalar,
    tire_radius: Scalar,
    pub inner_track: Vec3,
    pub pivot: Vec3,
    pub push_arm: Vec3,
    pub damper_arm: Vec3,
    pub arb_arm: Vec3,
    pub damper: Vec3,
    pub push_arm_rho: Scalar,
    pub push_arm_phi: Scalar,
    pub damper_length0: Scalar,
    pub damper_arm_rho: Scalar,
    pub damper_arm_phi: Scalar,
    pub actuation_mode: ActuationMode,
    pub arb_arm_length: Scalar,
    pub arb_bar_offset_xy: [Scalar; 2],
    pub arb_arm_inset: Scalar,
    pub nominal_rocker_gain: Scalar,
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
    pub static_camber_rad: Scalar,
    pub static_toe_rad: Scalar,
    pub design: CornerDesign,
}
#[derive(Clone, Copy, Debug)]
pub struct SuspensionGeometry {
    pub corners: [CornerGeometry; 4],
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) soa: CornersSoa4,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WishboneCircle {
    pub center: Vec3,
    pub radius: Scalar,
    pub axis: Vec3,
    pub e1: Vec3,
    pub e2: Vec3,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DerivedAxleAssemblyPose {
    pub hub_center: Vec3,
    pub wheel_axis: Vec3,
    pub lower_ball_joint_chassis: Vec3,
    pub upper_ball_joint_chassis: Vec3,
    pub tie_rod_ball_joint_chassis: Vec3,
    pub rod_outer_mount_chassis: Vec3,
    pub upright_quat: Quat,
    pub wheel_quat: Quat,
    pub static_camber_deg: Scalar,
    pub static_toe_deg: Scalar,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DerivedVehicleDimensions {
    pub wheelbase: Scalar,
    pub track_front: Scalar,
    pub track_rear: Scalar,
    pub front_axle_x: Scalar,
    pub rear_axle_x: Scalar,
    pub front_hub_center: Vec3,
    pub rear_hub_center: Vec3,
    pub front_pose: DerivedAxleAssemblyPose,
    pub rear_pose: DerivedAxleAssemblyPose,
}

#[inline]
fn arr3_to_vec3(v: [Scalar; 3]) -> Vec3 {
    Vec3::new(v[0], v[1], v[2])
}

#[inline]
fn vec3_dot(a: Vec3, b: Vec3) -> Scalar {
    a.x * b.x + a.y * b.y + a.z * b.z
}

#[inline]
fn vec3_len(v: Vec3) -> Scalar {
    scalar::js_hypot3(v.x, v.y, v.z)
}

#[inline]
fn vec3_norm(v: Vec3) -> Option<Vec3> {
    let l = vec3_len(v);
    if !l.is_finite() || l < 1e-12 {
        None
    } else {
        Some(v.scale(1.0 / l))
    }
}

#[must_use]
pub fn wishbone_circle_margin(
    front_inner: [Scalar; 3],
    rear_inner: [Scalar; 3],
    front_len: Scalar,
    rear_len: Scalar,
) -> Scalar {
    if !front_len.is_finite() || !rear_len.is_finite() {
        return 1.0;
    }
    let a = arr3_to_vec3(front_inner);
    let b = arr3_to_vec3(rear_inner);
    let d = vec3_len(a.sub(b));
    if !d.is_finite() {
        return 1.0;
    }
    let min_pos_len = 1e-4;
    let m_len = scalar::js_max(min_pos_len - front_len, min_pos_len - rear_len);
    let m_sep = 1e-6 - d;
    let m_far = d - (front_len + rear_len) + 1e-5;
    let m_near = (front_len - rear_len).abs() - d + 1e-5;
    scalar::js_max(scalar::js_max(m_len, m_sep), scalar::js_max(m_far, m_near))
}

#[must_use]
pub fn build_wishbone_circle(
    front_inner: [Scalar; 3],
    rear_inner: [Scalar; 3],
    front_len: Scalar,
    rear_len: Scalar,
) -> Option<WishboneCircle> {
    if !front_len.is_finite() || !rear_len.is_finite() || front_len <= 0.0 || rear_len <= 0.0 {
        return None;
    }
    let f = arr3_to_vec3(front_inner);
    let r = arr3_to_vec3(rear_inner);
    let diff = f.sub(r);
    let d = vec3_len(diff);
    if !d.is_finite() || d < 1e-9 {
        return None;
    }
    let axis = diff.scale(1.0 / d);
    let s = (d * d + rear_len * rear_len - front_len * front_len) / (2.0 * d);
    let r_sq = rear_len * rear_len - s * s;
    if !r_sq.is_finite() || r_sq <= 1e-12 {
        return None;
    }
    let center = r.add(axis.scale(s));
    let ref_v = if axis.z.abs() < 0.9 {
        Vec3::new(0.0, 0.0, 1.0)
    } else {
        Vec3::new(0.0, 1.0, 0.0)
    };
    let e1 = vec3_norm(ref_v.sub(axis.scale(vec3_dot(ref_v, axis))))?;
    let e2 = axis.cross(e1);
    Some(WishboneCircle {
        center,
        radius: scalar::sqrt(r_sq),
        axis,
        e1,
        e2,
    })
}

fn point_on_wishbone_circle(circle: &WishboneCircle, angle: Scalar) -> Vec3 {
    let (s_ang, c_ang) = scalar::sin_cos(angle);
    let c = c_ang * circle.radius;
    let s = s_ang * circle.radius;
    Vec3::new(
        circle.center.x + circle.e1.x * c + circle.e2.x * s,
        circle.center.y + circle.e1.y * c + circle.e2.y * s,
        circle.center.z + circle.e1.z * c + circle.e2.z * s,
    )
}

fn quat_from_rotation_matrix(m: [[Scalar; 3]; 3]) -> Quat {
    let trace = m[0][0] + m[1][1] + m[2][2];
    let (w, x, y, z) = if trace > 0.0 {
        let s = 2.0 * scalar::sqrt(trace + 1.0);
        (
            0.25 * s,
            (m[2][1] - m[1][2]) / s,
            (m[0][2] - m[2][0]) / s,
            (m[1][0] - m[0][1]) / s,
        )
    } else if m[0][0] > m[1][1] && m[0][0] > m[2][2] {
        let s = 2.0 * scalar::sqrt(1.0 + m[0][0] - m[1][1] - m[2][2]);
        (
            (m[2][1] - m[1][2]) / s,
            0.25 * s,
            (m[0][1] + m[1][0]) / s,
            (m[0][2] + m[2][0]) / s,
        )
    } else if m[1][1] > m[2][2] {
        let s = 2.0 * scalar::sqrt(1.0 + m[1][1] - m[0][0] - m[2][2]);
        (
            (m[0][2] - m[2][0]) / s,
            (m[0][1] + m[1][0]) / s,
            0.25 * s,
            (m[1][2] + m[2][1]) / s,
        )
    } else {
        let s = 2.0 * scalar::sqrt(1.0 + m[2][2] - m[0][0] - m[1][1]);
        (
            (m[1][0] - m[0][1]) / s,
            (m[0][2] + m[2][0]) / s,
            (m[1][2] + m[2][1]) / s,
            0.25 * s,
        )
    };
    let len = scalar::js_hypot4(w, x, y, z);
    if len < 1e-12 {
        Quat::identity()
    } else if w < 0.0 {
        Quat::new(-w / len, -x / len, -y / len, -z / len)
    } else {
        Quat::new(w / len, x / len, y / len, z / len)
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
#[must_use]
pub fn derive_axle_assembly_pose(
    axle: &AxleMechanismSpecV1,
    wheel_radius: Scalar,
    tie_rod_delta_mm: Scalar,
    camber_shim_deg: Scalar,
) -> Option<DerivedAxleAssemblyPose> {
    if !wheel_radius.is_finite() || wheel_radius <= 0.0 || !camber_shim_deg.is_finite() {
        return None;
    }
    let tie_len_eff = axle.tie_rod_len + tie_rod_delta_mm * 0.001;
    if !tie_len_eff.is_finite() || tie_len_eff <= 0.0 {
        return None;
    }
    let circle_l = build_wishbone_circle(
        axle.lower_front_inner,
        axle.lower_rear_inner,
        axle.lower_front_len,
        axle.lower_rear_len,
    )?;
    let circle_u = build_wishbone_circle(
        axle.upper_front_inner,
        axle.upper_rear_inner,
        axle.upper_front_len,
        axle.upper_rear_len,
    )?;

    let bl_loc = arr3_to_vec3(axle.lower_ball_joint);
    let bu_loc = arr3_to_vec3(axle.upper_ball_joint);
    let bt_loc = arr3_to_vec3(axle.tie_rod_ball_joint);
    let p_loc = arr3_to_vec3(axle.rod_outer_mount);
    let tie_in = arr3_to_vec3(axle.tie_rod_inner);

    let kingpin_local = bu_loc.sub(bl_loc);
    let kingpin_len = vec3_len(kingpin_local);
    let u1 = vec3_norm(kingpin_local)?;
    if kingpin_len < 1e-9 {
        return None;
    }
    let tie_rel_local = bt_loc.sub(bl_loc);
    let tie_proj1 = vec3_dot(tie_rel_local, u1);
    let tie_perp_local = tie_rel_local.sub(u1.scale(tie_proj1));
    let tie_perp_len = vec3_len(tie_perp_local);
    let u2 = vec3_norm(tie_perp_local)?;
    if tie_perp_len < 1e-9 {
        return None;
    }
    let u3 = u1.cross(u2);

    let hub_rel_local = bl_loc.scale(-1.0);
    let hub_c0 = vec3_dot(hub_rel_local, u1);
    let hub_c1 = vec3_dot(hub_rel_local, u2);
    let hub_c2 = vec3_dot(hub_rel_local, u3);

    let p_rel_local = p_loc.sub(bl_loc);
    let p_c0 = vec3_dot(p_rel_local, u1);
    let p_c1 = vec3_dot(p_rel_local, u2);
    let p_c2 = vec3_dot(p_rel_local, u3);

    let shim_rad = camber_shim_deg * DEG;
    let (sin_shim, cos_shim) = scalar::sin_cos(shim_rad);
    let a_loc = Vec3::new(0.0, -sin_shim, cos_shim);
    let a_c0 = vec3_dot(a_loc, u1);
    let a_c1 = vec3_dot(a_loc, u2);
    let a_c2 = vec3_dot(a_loc, u3);

    let evaluate = |th_l: Scalar, th_u: Scalar, phi: Scalar| {
        let bl = point_on_wishbone_circle(&circle_l, th_l);
        let bu = point_on_wishbone_circle(&circle_u, th_u);
        let diff = bu.sub(bl);
        let seg_len = vec3_len(diff);
        let e1 = vec3_norm(diff)?;
        let ref_v = if e1.x.abs() < 0.9 {
            Vec3::new(1.0, 0.0, 0.0)
        } else {
            Vec3::new(0.0, 0.0, 1.0)
        };
        let ref_perp = vec3_norm(ref_v.sub(e1.scale(vec3_dot(ref_v, e1))))?;
        let ref2 = e1.cross(ref_perp);
        let (s_phi, c_phi) = scalar::sin_cos(phi);
        let e2 = Vec3::new(
            ref_perp.x * c_phi + ref2.x * s_phi,
            ref_perp.y * c_phi + ref2.y * s_phi,
            ref_perp.z * c_phi + ref2.z * s_phi,
        );
        let e3 = e1.cross(e2);
        let bt = Vec3::new(
            bl.x + e1.x * tie_proj1 + e2.x * tie_perp_len,
            bl.y + e1.y * tie_proj1 + e2.y * tie_perp_len,
            bl.z + e1.z * tie_proj1 + e2.z * tie_perp_len,
        );
        let hub = Vec3::new(
            bl.x + e1.x * hub_c0 + e2.x * hub_c1 + e3.x * hub_c2,
            bl.y + e1.y * hub_c0 + e2.y * hub_c1 + e3.y * hub_c2,
            bl.z + e1.z * hub_c0 + e2.z * hub_c1 + e3.z * hub_c2,
        );
        let wheel_axis_y = e1.y * a_c0 + e2.y * a_c1 + e3.y * a_c2;
        let cos_gamma0 = scalar::sqrt(scalar::js_max(0.0, 1.0 - wheel_axis_y * wheel_axis_y));
        let f = [
            seg_len - kingpin_len,
            vec3_len(bt.sub(tie_in)) - tie_len_eff,
            hub.y - wheel_radius * cos_gamma0,
        ];
        Some((f, hub, bl, bu, bt, e1, e2, e3))
    };

    let eps = 1e-7;
    for phi0 in [0.0, scalar::PI, 0.5 * scalar::PI, -0.5 * scalar::PI] {
        let mut th_l = 0.0;
        let mut th_u = 0.0;
        let mut phi = phi0;
        let mut failed = false;
        for _ in 0..36 {
            let Some((f, _, _, _, _, _, _, _)) = evaluate(th_l, th_u, phi) else {
                failed = true;
                break;
            };
            let err = scalar::js_hypot3(f[0], f[1], f[2]);
            if err < 1e-14 {
                break;
            }
            let (Some((fl, ..)), Some((fu, ..)), Some((fp, ..))) = (
                evaluate(th_l + eps, th_u, phi),
                evaluate(th_l, th_u + eps, phi),
                evaluate(th_l, th_u, phi + eps),
            ) else {
                failed = true;
                break;
            };
            let jac = Mat3::new([
                [(fl[0] - f[0]) / eps, (fu[0] - f[0]) / eps, (fp[0] - f[0]) / eps],
                [(fl[1] - f[1]) / eps, (fu[1] - f[1]) / eps, (fp[1] - f[1]) / eps],
                [(fl[2] - f[2]) / eps, (fu[2] - f[2]) / eps, (fp[2] - f[2]) / eps],
            ]);
            let Some(step) = jac.solve_gaussian([-f[0], -f[1], -f[2]]) else {
                failed = true;
                break;
            };
            let max_step = scalar::js_max(
                scalar::js_max(step[0].abs(), step[1].abs()),
                step[2].abs(),
            );
            let damp = if max_step > 0.5 { 0.5 / max_step } else { 1.0 };
            th_l += step[0] * damp;
            th_u += step[1] * damp;
            phi += step[2] * damp;
        }
        if failed {
            continue;
        }
        let Some((f, hub, bl, bu, bt, e1, e2, e3)) = evaluate(th_l, th_u, phi) else {
            continue;
        };
        let r_mat = [
            [
                e1.x * u1.x + e2.x * u2.x + e3.x * u3.x,
                e1.x * u1.y + e2.x * u2.y + e3.x * u3.y,
                e1.x * u1.z + e2.x * u2.z + e3.x * u3.z,
            ],
            [
                e1.y * u1.x + e2.y * u2.x + e3.y * u3.x,
                e1.y * u1.y + e2.y * u2.y + e3.y * u3.y,
                e1.y * u1.z + e2.y * u2.z + e3.y * u3.z,
            ],
            [
                e1.z * u1.x + e2.z * u2.x + e3.z * u3.x,
                e1.z * u1.y + e2.z * u2.y + e3.z * u3.y,
                e1.z * u1.z + e2.z * u2.z + e3.z * u3.z,
            ],
        ];
        let base_quat = quat_from_rotation_matrix(r_mat);
        let wheel_quat = if camber_shim_deg != 0.0 {
            base_quat.multiply(Quat::from_axis_angle(
                Vec3::new(1.0, 0.0, 0.0),
                camber_shim_deg * DEG,
            ))
        } else {
            base_quat
        };
        let base_wheel_axis = Vec3::new(0.0, 0.0, 1.0).apply_quat(base_quat);
        let wheel_axis = Vec3::new(0.0, 0.0, 1.0).apply_quat(wheel_quat);
        if scalar::js_hypot3(f[0], f[1], f[2]) < 1e-9
            && r_mat[0][0] > 0.5
            && r_mat[1][1] > 0.5
            && base_wheel_axis.z > 0.5
            && wheel_axis.z > 0.5
            && hub.z > circle_l.center.z
        {
            let rod_outer_mount_chassis = Vec3::new(
                bl.x + e1.x * p_c0 + e2.x * p_c1 + e3.x * p_c2,
                bl.y + e1.y * p_c0 + e2.y * p_c1 + e3.y * p_c2,
                bl.z + e1.z * p_c0 + e2.z * p_c1 + e3.z * p_c2,
            );
            let static_camber_deg = -scalar::asin(scalar::clamp(wheel_axis.y, -1.0, 1.0)) * RAD;
            let static_toe_deg = scalar::atan2(wheel_axis.x, wheel_axis.z) * RAD;
            return Some(DerivedAxleAssemblyPose {
                hub_center: hub,
                wheel_axis,
                lower_ball_joint_chassis: bl,
                upper_ball_joint_chassis: bu,
                tie_rod_ball_joint_chassis: bt,
                rod_outer_mount_chassis,
                upright_quat: base_quat,
                wheel_quat,
                static_camber_deg,
                static_toe_deg,
            });
        }
    }
    None
}

#[must_use]
pub fn derive_vehicle_dimensions_with_setup(
    spec: &VehicleSpecV1,
    setup: &SetupV1,
) -> Option<DerivedVehicleDimensions> {
    let front_pose = derive_axle_assembly_pose(
        &spec.front_suspension,
        spec.wheel_radius,
        setup.tie_rod_delta_mm_f,
        setup.camber_shim_deg_f,
    )?;
    let rear_pose = derive_axle_assembly_pose(
        &spec.rear_suspension,
        spec.wheel_radius,
        setup.tie_rod_delta_mm_r,
        setup.camber_shim_deg_r,
    )?;
    let wheelbase = front_pose.hub_center.x - rear_pose.hub_center.x;
    let track_front = front_pose.hub_center.z * 2.0;
    let track_rear = rear_pose.hub_center.z * 2.0;
    if !wheelbase.is_finite()
        || !track_front.is_finite()
        || !track_rear.is_finite()
        || wheelbase <= 0.0
        || track_front <= 0.0
        || track_rear <= 0.0
    {
        return None;
    }
    Some(DerivedVehicleDimensions {
        wheelbase,
        track_front,
        track_rear,
        front_axle_x: front_pose.hub_center.x,
        rear_axle_x: rear_pose.hub_center.x,
        front_hub_center: front_pose.hub_center,
        rear_hub_center: rear_pose.hub_center,
        front_pose,
        rear_pose,
    })
}

#[must_use]
pub fn derive_vehicle_dimensions(spec: &VehicleSpecV1) -> Option<DerivedVehicleDimensions> {
    derive_vehicle_dimensions_with_setup(spec, &SetupV1::f1_2026_default())
}

#[must_use]
pub fn rocker_reachability_margin_m(
    pivot: Vec3,
    push_arm: Vec3,
    push_point: Vec3,
    rod_length: Scalar,
) -> (Scalar, Scalar) {
    if !rod_length.is_finite() || rod_length <= 0.0 {
        return (1.0, 0.0);
    }
    let rho = scalar::js_hypot2(push_arm.x, push_arm.y);
    let ux = push_point.x - pivot.x;
    let uy = push_point.y - pivot.y;
    let uz = push_point.z - (pivot.z + push_arm.z);
    let a = scalar::js_hypot2(ux, uy);
    if !a.is_finite() || !rho.is_finite() || rho <= 1e-9 || a <= 1e-9 {
        return (1.0, 0.0);
    }
    let d_min = scalar::js_hypot2(a - rho, uz);
    let d_max = scalar::js_hypot2(a + rho, uz);
    let margin = scalar::js_max(d_min - rod_length, rod_length - d_max);
    let d2 = rod_length * rod_length - uz * uz;
    if d2 < 0.0 {
        return (margin, 0.0);
    }
    let c = (rho * rho + a * a - d2) / (2.0 * rho * a);
    let sin_psi = if c.is_finite() && c.abs() <= 1.0 {
        scalar::sqrt(scalar::js_max(0.0, 1.0 - c * c))
    } else {
        0.0
    };
    (margin, sin_psi)
}

pub(crate) fn solve_nominal_rocker_angle(
    pivot: Vec3,
    push_arm: Vec3,
    push_point: Vec3,
    rod_length: Scalar,
) -> Option<Scalar> {
    if !rod_length.is_finite() || rod_length <= 0.0 {
        return None;
    }
    let rho = scalar::js_hypot2(push_arm.x, push_arm.y);
    let phi = scalar::atan2(push_arm.y, push_arm.x);
    let ux = push_point.x - pivot.x;
    let uy = push_point.y - pivot.y;
    let uz = push_point.z - (pivot.z + push_arm.z);
    let a = scalar::js_hypot2(ux, uy);
    let d2 = rod_length * rod_length - uz * uz;
    if !a.is_finite() || !rho.is_finite() || a < 1e-12 || rho < 1e-12 || d2 < 0.0 {
        return None;
    }
    let c = (rho * rho + a * a - d2) / (2.0 * rho * a);
    if !c.is_finite() || c.abs() > 1.0 + 1e-9 {
        return None;
    }
    let alpha = scalar::atan2(uy, ux);
    let base = alpha - phi;
    let psi = scalar::acos(scalar::clamp(c, -1.0, 1.0));
    let c0 = base + psi;
    let c1 = base - psi;
    let angle = if wrapped_angle_diff(c0, 0.0) <= wrapped_angle_diff(c1, 0.0) {
        unwrap_near(c0, 0.0)
    } else {
        unwrap_near(c1, 0.0)
    };
    if !angle.is_finite() {
        return None;
    }
    if angle.abs() < 1e-12 {
        Some(0.0)
    } else {
        Some(angle)
    }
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

fn make_design_with_overrides(
    corner: &CornerGeometry,
    actuation_mode: ActuationMode,
    wheel_radius: Scalar,
    linkage_quat_override: Option<Quat>,
    rod_length_override: Option<(Scalar, Scalar)>,
    tie_length_override: Option<Scalar>,
) -> CornerDesign {
    let quat = corner.rest_quat;
    let linkage_quat = linkage_quat_override.unwrap_or(quat);
    let center = corner.rest_center;
    let to_body = |local: Vec3| local.apply_quat(linkage_quat).add(center);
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
    let geom_push_len = push_tip0.distance_to(p0);
    let (push_len0, nominal_push_len0) =
        rod_length_override.unwrap_or((geom_push_len, geom_push_len));
    let tie0 = tie_length_override.unwrap_or_else(|| t0.distance_to(anchor.track));
    let tmpl = inboard_cartridge_template(corner.front, actuation_mode);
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
        tie0,
        push_len0,
        nominal_push_len0,
        tire_radius: wheel_radius,
        inner_track: anchor.track,
        pivot: corner.rocker.pivot,
        push_arm: corner.rocker.push_arm,
        damper_arm: corner.rocker.damper_arm,
        damper: anchor.damper,
        arb_arm: corner.rocker.arb_arm,
        push_arm_rho: scalar::js_hypot2(corner.rocker.push_arm.x, corner.rocker.push_arm.y),
        push_arm_phi: scalar::atan2(corner.rocker.push_arm.y, corner.rocker.push_arm.x),
        damper_length0: damper_tip0.distance_to(anchor.damper),
        damper_arm_rho: scalar::js_hypot2(corner.rocker.damper_arm.x, corner.rocker.damper_arm.y),
        damper_arm_phi: scalar::atan2(corner.rocker.damper_arm.y, corner.rocker.damper_arm.x),
        actuation_mode,
        arb_arm_length: tmpl.arb_arm_length,
        arb_bar_offset_xy: tmpl.arb_bar_offset_xy,
        arb_arm_inset: tmpl.arb_arm_inset,
        nominal_rocker_gain: tmpl.nominal_rocker_gain_rad_per_m,
    }
}

fn empty_design(rest_quat: Quat, actuation_mode: ActuationMode) -> CornerDesign {
    CornerDesign {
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
        nominal_push_len0: 0.0,
        tire_radius: 0.0,
        inner_track: Vec3::zero(),
        pivot: Vec3::zero(),
        push_arm: Vec3::zero(),
        damper_arm: Vec3::zero(),
        damper: Vec3::zero(),
        arb_arm: Vec3::zero(),
        push_arm_rho: 0.0,
        push_arm_phi: 0.0,
        damper_length0: 0.0,
        damper_arm_rho: 0.0,
        damper_arm_phi: 0.0,
        actuation_mode,
        arb_arm_length: 0.105,
        arb_bar_offset_xy: [0.0, 0.0],
        arb_arm_inset: 0.036,
        nominal_rocker_gain: 9.7,
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
#[must_use]
pub fn suspension_build_from_spec(
    vehicle: &VehicleSpecV1,
    setup: &SetupV1,
) -> Option<(SuspensionGeometry, DerivedVehicleDimensions)> {
    let derived = derive_vehicle_dimensions_with_setup(vehicle, setup)?;
    let build_corner = |i: usize| -> Option<CornerGeometry> {
        let front = i < 2;
        let z_sign = if i % 2 == 0 { -1.0 } else { 1.0 };
        let axle = if front {
            &vehicle.front_suspension
        } else {
            &vehicle.rear_suspension
        };
        let pose = if front {
            &derived.front_pose
        } else {
            &derived.rear_pose
        };
        let tmpl = inboard_cartridge_template(front, axle.cartridge.actuation_mode);
        let rod_delta_m = if front {
            setup.rod_length_delta_mm_f
        } else {
            setup.rod_length_delta_mm_r
        } * 0.001;
        let tie_delta_m = if front {
            setup.tie_rod_delta_mm_f
        } else {
            setup.tie_rod_delta_mm_r
        } * 0.001;
        let box_x = axle.cartridge.box_x;
        let box_y = axle.cartridge.box_y;
        let box_z = axle.cartridge.box_z;

        let body = Anchors {
            lower_front: Vec3::new(
                axle.lower_front_inner[0],
                axle.lower_front_inner[1],
                z_sign * axle.lower_front_inner[2],
            ),
            lower_rear: Vec3::new(
                axle.lower_rear_inner[0],
                axle.lower_rear_inner[1],
                z_sign * axle.lower_rear_inner[2],
            ),
            upper_front: Vec3::new(
                axle.upper_front_inner[0],
                axle.upper_front_inner[1],
                z_sign * axle.upper_front_inner[2],
            ),
            upper_rear: Vec3::new(
                axle.upper_rear_inner[0],
                axle.upper_rear_inner[1],
                z_sign * axle.upper_rear_inner[2],
            ),
            track: Vec3::new(
                axle.tie_rod_inner[0],
                axle.tie_rod_inner[1],
                z_sign * axle.tie_rod_inner[2],
            ),
            rocker: Vec3::new(box_x, box_y, z_sign * box_z),
            damper: Vec3::new(
                box_x + tmpl.damper_inner_offset[0],
                box_y + tmpl.damper_inner_offset[1],
                z_sign * (box_z + tmpl.damper_inner_offset[2]),
            ),
        };
        let local = WheelLocal {
            lower: Vec3::new(
                axle.lower_ball_joint[0],
                axle.lower_ball_joint[1],
                z_sign * axle.lower_ball_joint[2],
            ),
            upper: Vec3::new(
                axle.upper_ball_joint[0],
                axle.upper_ball_joint[1],
                z_sign * axle.upper_ball_joint[2],
            ),
            track: Vec3::new(
                axle.tie_rod_ball_joint[0],
                axle.tie_rod_ball_joint[1],
                z_sign * axle.tie_rod_ball_joint[2],
            ),
            push: Vec3::new(
                axle.rod_outer_mount[0],
                axle.rod_outer_mount[1],
                z_sign * axle.rod_outer_mount[2],
            ),
        };
        let rest_center = Vec3::new(
            pose.hub_center.x,
            pose.hub_center.y,
            z_sign * pose.hub_center.z,
        );
        let mirror_q = |q: Quat| {
            if z_sign < 0.0 {
                Quat::new(q.w, -q.x, -q.y, q.z)
            } else {
                q
            }
        };
        let linkage_quat = mirror_q(pose.upright_quat);
        let rest_quat = mirror_q(pose.wheel_quat);
        let p0_body = local.push.apply_quat(linkage_quat).add(rest_center);
        let push_arm = Vec3::new(tmpl.push_arm[0], tmpl.push_arm[1], tmpl.push_arm[2]);
        let base_angle =
            solve_nominal_rocker_angle(body.rocker, push_arm, p0_body, axle.rod_length)?;
        let rocker = Rocker {
            pivot: body.rocker,
            push_arm,
            damper_arm: Vec3::new(tmpl.damper_arm[0], tmpl.damper_arm[1], tmpl.damper_arm[2]),
            arb_arm: Vec3::new(tmpl.arb_arm[0], tmpl.arb_arm[1], tmpl.arb_arm[2]),
            base_angle,
        };
        let wheel = Wheel {
            index: i,
            front,
            x: rest_center.x,
            z: rest_center.z,
            z_sign,
        };
        let eff_rod_len = axle.rod_length + rod_delta_m;
        let eff_tie_len = axle.tie_rod_len + tie_delta_m;
        if !eff_rod_len.is_finite()
            || eff_rod_len <= 1e-4
            || !eff_tie_len.is_finite()
            || eff_tie_len <= 1e-4
        {
            return None;
        }
        let mut corner = CornerGeometry {
            index: i,
            front,
            z_sign,
            wheel,
            anchors: body,
            local,
            rocker,
            rest_center,
            rest_quat,
            static_camber_rad: pose.static_camber_deg * DEG,
            static_toe_rad: pose.static_toe_deg * DEG,
            design: empty_design(rest_quat, axle.cartridge.actuation_mode),
        };
        corner.design = make_design_with_overrides(
            &corner,
            axle.cartridge.actuation_mode,
            vehicle.wheel_radius,
            Some(linkage_quat),
            Some((eff_rod_len, axle.rod_length)),
            Some(eff_tie_len),
        );
        Some(corner)
    };
    let corners = [
        build_corner(0)?,
        build_corner(1)?,
        build_corner(2)?,
        build_corner(3)?,
    ];
    #[cfg(not(target_arch = "wasm32"))]
    let soa = CornersSoa4::from_corners(&corners);
    #[cfg(not(target_arch = "wasm32"))]
    return Some((SuspensionGeometry { corners, soa }, derived));
    #[cfg(target_arch = "wasm32")]
    Some((SuspensionGeometry { corners }, derived))
}

pub(crate) fn empty_suspension_geometry() -> SuspensionGeometry {
    let corners = core::array::from_fn(|i| {
        let front = i < 2;
        let z_sign = if i % 2 == 0 { -1.0 } else { 1.0 };
        let actuation_mode = if front {
            ActuationMode::Pushrod
        } else {
            ActuationMode::Pullrod
        };
        CornerGeometry {
            index: i,
            front,
            z_sign,
            wheel: Wheel {
                index: i,
                front,
                x: 0.0,
                z: 0.0,
                z_sign,
            },
            anchors: Anchors {
                lower_front: Vec3::zero(),
                lower_rear: Vec3::zero(),
                upper_front: Vec3::zero(),
                upper_rear: Vec3::zero(),
                track: Vec3::zero(),
                rocker: Vec3::zero(),
                damper: Vec3::zero(),
            },
            local: WheelLocal {
                lower: Vec3::zero(),
                upper: Vec3::zero(),
                track: Vec3::zero(),
                push: Vec3::zero(),
            },
            rocker: Rocker {
                pivot: Vec3::zero(),
                push_arm: Vec3::zero(),
                damper_arm: Vec3::zero(),
                arb_arm: Vec3::zero(),
                base_angle: 0.0,
            },
            rest_center: Vec3::zero(),
            rest_quat: Quat::identity(),
            static_camber_rad: 0.0,
            static_toe_rad: 0.0,
            design: empty_design(Quat::identity(), actuation_mode),
        }
    });
    #[cfg(not(target_arch = "wasm32"))]
    let soa = CornersSoa4::from_corners(&corners);
    #[cfg(not(target_arch = "wasm32"))]
    return SuspensionGeometry { corners, soa };
    #[cfg(target_arch = "wasm32")]
    SuspensionGeometry { corners }
}

impl SuspensionGeometry {
    #[must_use]
    pub fn with_rod_lengths(&self, rod_lengths: [Scalar; 4]) -> Self {
        let mut corners = self.corners;
        for (i, corner) in corners.iter_mut().enumerate() {
            corner.design.push_len0 = rod_lengths[i];
        }
        #[cfg(not(target_arch = "wasm32"))]
        let soa = CornersSoa4::from_corners(&corners);
        #[cfg(not(target_arch = "wasm32"))]
        return Self { corners, soa };
        #[cfg(target_arch = "wasm32")]
        Self { corners }
    }
}

#[must_use]
pub fn corner_jacobian_det(
    corner: &CornerGeometry,
    body_pos: Vec3,
    body_quat: Quat,
    rack_shift: Scalar,
    seed: Option<CornerSeed>,
    road_y: Scalar,
) -> (CornerSolution, Scalar, Scalar, Scalar) {
    let nb = body_normal(body_quat);
    let mut e = EvalState::new();
    let mut jacobian = Mat3::new([[0.0; 3]; 3]);
    let mut kinematics = JacobianKinematics::default();
    let mut raw = solve_raw_into(
        corner,
        body_pos,
        body_quat,
        nb,
        rack_shift,
        seed,
        false,
        road_y,
        &mut e,
        &mut jacobian,
        &mut kinematics,
    );
    if !raw.converged {
        solve_raw_cold_retry(
            corner,
            body_pos,
            body_quat,
            nb,
            rack_shift,
            road_y,
            &mut raw,
            &mut e,
            &mut jacobian,
            &mut kinematics,
        );
    }
    let det = if raw.has_j {
        let r = jacobian.rows;
        r[0][0] * (r[1][1] * r[2][2] - r[1][2] * r[2][1])
            - r[0][1] * (r[1][0] * r[2][2] - r[1][2] * r[2][0])
            + r[0][2] * (r[1][0] * r[2][1] - r[1][1] * r[2][0])
    } else {
        0.0
    };
    let (reach_m, sin_psi) = rocker_reachability_margin_m(
        corner.design.pivot,
        corner.design.push_arm,
        e.p,
        corner.design.push_len0,
    );
    let mut sol = CornerSolution::empty();
    solve_corner_into(
        corner,
        body_pos,
        body_quat,
        nb,
        rack_shift,
        seed,
        true,
        road_y,
        &mut sol,
    );
    (sol, det, reach_m, sin_psi)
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

#[inline(always)]
pub(crate) fn body_normal(body_quat: Quat) -> Vec3 {
    Vec3::new(
        2.0 * (body_quat.x * body_quat.y + body_quat.w * body_quat.z),
        1.0 - 2.0 * (body_quat.x * body_quat.x + body_quat.z * body_quat.z),
        2.0 * (body_quat.y * body_quat.z - body_quat.w * body_quat.x),
    )
}

#[inline(always)]
fn compute_wheel_quat(qu: Quat, rq: Quat) -> Quat {
    Quat::new(
        qu.w * rq.w - qu.x * rq.x - qu.y * rq.y - qu.z * rq.z,
        qu.x * rq.w + qu.w * rq.x + qu.y * rq.z - qu.z * rq.y,
        qu.y * rq.w + qu.w * rq.y + qu.z * rq.x - qu.x * rq.z,
        qu.z * rq.w + qu.w * rq.z + qu.x * rq.y - qu.y * rq.x,
    )
}

#[allow(clippy::too_many_arguments)]
#[cfg_attr(not(target_arch = "wasm32"), inline(always))]
fn eval_into_state(
    corner: &CornerGeometry,
    body_y: Scalar,
    nb: Vec3,
    rack_shift: Scalar,
    th_l: Scalar,
    th_u: Scalar,
    spin: Scalar,
    road_y: Scalar,
    out: &mut EvalState,
) {
    let d = &corner.design;
    let in_tr = Vec3::new(
        d.inner_track.x,
        d.inner_track.y,
        d.inner_track.z + if corner.front { rack_shift } else { 0.0 },
    );
    let (sl, cl) = scalar::sin_cos(th_l);
    let omc_l = 1.0 - cl;
    let kl = d.axis_l;
    let vl = d.bl_off_l;
    let dot_l = kl.x * vl.x + kl.y * vl.y + kl.z * vl.z;
    let bl = Vec3::new(
        d.axis_l_point.x + vl.x * cl + (kl.y * vl.z - kl.z * vl.y) * sl + kl.x * dot_l * omc_l,
        d.axis_l_point.y + vl.y * cl + (kl.z * vl.x - kl.x * vl.z) * sl + kl.y * dot_l * omc_l,
        d.axis_l_point.z + vl.z * cl + (kl.x * vl.y - kl.y * vl.x) * sl + kl.z * dot_l * omc_l,
    );
    let (su, cu) = scalar::sin_cos(th_u);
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
    let (s_spin, c_spin) = scalar::sin_cos(half_spin);
    let qs = Quat::new(
        c_spin,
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
    let cb = road_y - body_y;
    let nb_dot_axle = nb.x * axle.x + nb.y * axle.y + nb.z * axle.z;
    let down_projection = scalar::sqrt(scalar::js_max(0.0, 1.0 - nb_dot_axle * nb_dot_axle));
    out.f0 = seg_len - d.d0;
    out.f1 = scalar::js_hypot3(t.x - in_tr.x, t.y - in_tr.y, t.z - in_tr.z) - d.tie0;
    out.f2 = nb.x * c.x + nb.y * c.y + nb.z * c.z - d.tire_radius * down_projection - cb;
    out.bl = bl;
    out.bu = bu;
    out.c = c;
    out.t = t;
    out.p = p;
    out.line = line;
    out.seg_len = seg_len;
    out.q0 = q0;
    out.qs = qs;
    out.qu = qu;
    out.axle = axle;
    out.nb = nb;
    out.cb = cb;
    out.down_projection = down_projection;
}

#[allow(clippy::too_many_arguments)]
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
    let mut out = EvalState::new();
    eval_into_state(
        corner,
        body_pos.y,
        body_normal(body_quat),
        rack_shift,
        th_l,
        th_u,
        spin,
        road_y,
        &mut out,
    );
    out.wheel_quat = compute_wheel_quat(out.qu, corner.design.rest_quat);
    out
}

#[cold]
#[inline(never)]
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

#[derive(Clone, Copy, Debug, Default)]
struct JacobianKinematics {
    dbl: Vec3,
    om_l: Vec3,
    om_u: Vec3,
    f1v_z: Scalar,
}

#[cfg_attr(not(target_arch = "wasm32"), inline(always))]
#[allow(clippy::neg_cmp_op_on_partial_ord)]
fn jacobian_analytic_into(
    corner: &CornerGeometry,
    e: &EvalState,
    rack_shift: Scalar,
    j_out: &mut Mat3,
    kin_out: &mut JacobianKinematics,
) -> bool {
    let d = &corner.design;
    let seg_len = e.seg_len;
    if !(seg_len > 1e-12) {
        return false;
    }
    let inv_seg = 1.0 / seg_len;
    let line = e.line;
    let q0 = e.q0;
    if q0.w.abs() < 1e-12 {
        return false;
    }
    let qs = e.qs;
    let qu = e.qu;
    let l0 = d.line0;
    let nrm = (1.0 + (l0.x * line.x + l0.y * line.y + l0.z * line.z)) / q0.w;
    if !nrm.is_finite() || nrm.abs() < 1e-12 {
        return false;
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
        *j_out = j;
        *kin_out = JacobianKinematics {
            dbl,
            om_l,
            om_u,
            f1v_z: f1v.z,
        };
        true
    } else {
        false
    }
}

#[derive(Clone, Copy, Debug)]
struct RawScalars {
    th_l: Scalar,
    th_u: Scalar,
    spin: Scalar,
    converged: bool,
    error: Scalar,
    has_j: bool,
    has_kinematics: bool,
}

#[allow(clippy::too_many_arguments)]
#[inline]
fn solve_raw_into(
    corner: &CornerGeometry,
    body_pos: Vec3,
    body_quat: Quat,
    nb: Vec3,
    rack_shift: Scalar,
    seed: Option<CornerSeed>,
    cold: bool,
    road_y: Scalar,
    eval: &mut EvalState,
    jacobian: &mut Mat3,
    kinematics: &mut JacobianKinematics,
) -> RawScalars {
    let start = if cold { None } else { seed };
    let mut th_l = start.map_or(0.0, |s| if s.th_l.is_finite() { s.th_l } else { 0.0 });
    let mut th_u = start.map_or(0.0, |s| if s.th_u.is_finite() { s.th_u } else { 0.0 });
    let mut spin = start.map_or(0.0, |s| if s.spin.is_finite() { s.spin } else { 0.0 });
    let mut last_j = Mat3::new([[0.0; 3]; 3]);
    let mut last_kinematics = JacobianKinematics::default();
    let mut has_last_j = false;
    let mut last_has_kin = false;
    let mut converged_final = false;
    let mut prev_norm = Scalar::INFINITY;
    for _ in 0..16 {
        eval_into_state(
            corner, body_pos.y, nb, rack_shift, th_l, th_u, spin, road_y, eval,
        );
        let norm = scalar::js_max(scalar::js_max(eval.f0.abs(), eval.f1.abs()), eval.f2.abs());
        if norm < 3e-16 || (norm < 1e-13 && norm >= prev_norm) {
            converged_final = true;
            break;
        }
        prev_norm = norm;
        let has_kin = if jacobian_analytic_into(corner, eval, rack_shift, jacobian, kinematics) {
            true
        } else {
            *jacobian = jacobian_numeric(
                corner, body_pos, body_quat, rack_shift, eval, th_l, th_u, spin, road_y,
            );
            false
        };
        last_j = *jacobian;
        last_kinematics = *kinematics;
        has_last_j = true;
        last_has_kin = has_kin;
        let Some(delta) = jacobian.solve_cramer([-eval.f0, -eval.f1, -eval.f2]) else {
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
        eval_into_state(
            corner, body_pos.y, nb, rack_shift, th_l, th_u, spin, road_y, eval,
        );
    }
    eval.wheel_quat = compute_wheel_quat(eval.qu, corner.design.rest_quat);
    let norm = scalar::js_max(scalar::js_max(eval.f0.abs(), eval.f1.abs()), eval.f2.abs());
    let converged = norm < 1e-6;
    let has_kinematics = if jacobian_analytic_into(corner, eval, rack_shift, jacobian, kinematics)
    {
        true
    } else if has_last_j {
        *jacobian = last_j;
        *kinematics = last_kinematics;
        last_has_kin
    } else {
        *jacobian = jacobian_numeric(
            corner, body_pos, body_quat, rack_shift, eval, th_l, th_u, spin, road_y,
        );
        false
    };
    RawScalars {
        th_l,
        th_u,
        spin,
        converged,
        error: norm,
        has_j: true,
        has_kinematics,
    }
}

#[cold]
#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn solve_raw_cold_retry(
    corner: &CornerGeometry,
    body_pos: Vec3,
    body_quat: Quat,
    nb: Vec3,
    rack_shift: Scalar,
    road_y: Scalar,
    raw: &mut RawScalars,
    eval: &mut EvalState,
    jacobian: &mut Mat3,
    kinematics: &mut JacobianKinematics,
) {
    let mut cold_eval = EvalState::new();
    let mut cold_j = Mat3::new([[0.0; 3]; 3]);
    let mut cold_kin = JacobianKinematics::default();
    let cold_raw = solve_raw_into(
        corner,
        body_pos,
        body_quat,
        nb,
        rack_shift,
        None,
        true,
        road_y,
        &mut cold_eval,
        &mut cold_j,
        &mut cold_kin,
    );
    if cold_raw.error.is_finite() && (!raw.error.is_finite() || cold_raw.error < raw.error) {
        *raw = cold_raw;
        *eval = cold_eval;
        *jacobian = cold_j;
        *kinematics = cold_kin;
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct CornerSeed {
    pub th_l: Scalar,
    pub th_u: Scalar,
    pub spin: Scalar,
    pub rocker_angle: Scalar,
}
#[derive(Clone, Copy, Debug, Default)]
pub struct RockerSolution {
    pub angle: Scalar,
    pub residual: Scalar,
    pub feasible: bool,
    pub branch: i32,
}

#[inline(always)]
fn two_prod(a: Scalar, b: Scalar) -> (Scalar, Scalar) {
    const SPLIT: Scalar = 134_217_729.0;
    let p = a * b;
    let ca = SPLIT * a;
    let a_hi = ca - (ca - a);
    let a_lo = a - a_hi;
    let cb = SPLIT * b;
    let b_hi = cb - (cb - b);
    let b_lo = b - b_hi;
    let err = ((a_hi * b_hi - p) + a_hi * b_lo + a_lo * b_hi) + a_lo * b_lo;
    (p, err)
}

#[inline(always)]
fn two_sum(a: Scalar, b: Scalar) -> (Scalar, Scalar) {
    let s = a + b;
    let v = s - a;
    let e = (a - (s - v)) + (b - v);
    (s, e)
}

#[inline(always)]
fn dd_dot3(a: [Scalar; 3], b: [Scalar; 3]) -> (Scalar, Scalar) {
    let (p0, e0) = two_prod(a[0], b[0]);
    let (p1, e1) = two_prod(a[1], b[1]);
    let (p2, e2) = two_prod(a[2], b[2]);
    let (s01, c01) = two_sum(p0, p1);
    let (s, c2) = two_sum(s01, p2);
    let lo = ((e0 + e1) + e2) + (c01 + c2);
    two_sum(s, lo)
}

#[inline(always)]
fn solve_cramer_refined(j: &Mat3, rhs: [Scalar; 3]) -> Option<[Scalar; 3]> {
    let mut x = j.solve_cramer(rhs)?;
    let r = j.rows;
    let mut res = [0.0; 3];
    for row in 0..3 {
        let (hi, lo) = dd_dot3(r[row], x);
        let (d_hi, d_lo) = two_sum(rhs[row], -hi);
        res[row] = d_hi + (d_lo - lo);
    }
    if let Some(dx) = j.solve_cramer(res) {
        if dx[0].is_finite() && dx[1].is_finite() && dx[2].is_finite() {
            x[0] += dx[0];
            x[1] += dx[1];
            x[2] += dx[2];
        }
    }
    Some(x)
}

#[inline(always)]
fn polish_rocker_angle(
    pivot: Vec3,
    push_arm: Vec3,
    target: Scalar,
    p: Vec3,
    mut angle: Scalar,
) -> (Scalar, Scalar, Scalar) {
    let (mut sr, mut cr) = scalar::sin_cos(angle);
    let (t2_hi, t2_lo) = two_prod(target, target);
    for _ in 0..3 {
        let rx = pivot.x + push_arm.x * cr - push_arm.y * sr - p.x;
        let ry = pivot.y + push_arm.x * sr + push_arm.y * cr - p.y;
        let rz = pivot.z + push_arm.z - p.z;
        let (r2_hi, r2_lo) = dd_dot3([rx, ry, rz], [rx, ry, rz]);
        let (d_hi, d_lo) = two_sum(r2_hi, -t2_hi);
        let err_sq = d_hi + (d_lo + (r2_lo - t2_lo));
        if !err_sq.is_finite() {
            break;
        }
        let dtx = -push_arm.x * sr - push_arm.y * cr;
        let dty = push_arm.x * cr - push_arm.y * sr;
        let (den_hi, den_lo) = dd_dot3([rx, ry, 0.0], [dtx, dty, 0.0]);
        let dg = 2.0 * (den_hi + den_lo);
        if !dg.is_finite() || dg.abs() <= 1e-9 {
            break;
        }
        let step = err_sq / dg;
        if !step.is_finite() || step.abs() > 1e-6 {
            break;
        }
        let next_angle = angle - step;
        let (nsr, ncr) = scalar::sin_cos(next_angle);
        let nrx = pivot.x + push_arm.x * ncr - push_arm.y * nsr - p.x;
        let nry = pivot.y + push_arm.x * nsr + push_arm.y * ncr - p.y;
        let (nr2_hi, nr2_lo) = dd_dot3([nrx, nry, rz], [nrx, nry, rz]);
        let (nd_hi, nd_lo) = two_sum(nr2_hi, -t2_hi);
        let nerr_sq = (nd_hi + (nd_lo + (nr2_lo - t2_lo))).abs();
        if nerr_sq < err_sq.abs() {
            angle = next_angle;
            sr = nsr;
            cr = ncr;
            if step.abs() <= 1e-16 {
                break;
            }
        } else {
            break;
        }
    }
    (angle, sr, cr)
}

fn rocker_residual_sc(d: &CornerDesign, p: Vec3, sin: Scalar, cos: Scalar) -> Scalar {
    let rx = d.pivot.x + d.push_arm.x * cos - d.push_arm.y * sin - p.x;
    let ry = d.pivot.y + d.push_arm.x * sin + d.push_arm.y * cos - p.y;
    let rz = d.pivot.z + d.push_arm.z - p.z;
    (scalar::js_hypot3(rx, ry, rz) - d.push_len0).abs()
}
fn rocker_residual(d: &CornerDesign, p: Vec3, angle: Scalar) -> Scalar {
    let (sin, cos) = scalar::sin_cos(angle);
    rocker_residual_sc(d, p, sin, cos)
}
fn wrap_signed_pi(diff: Scalar) -> Scalar {
    if !diff.is_finite() {
        return Scalar::NAN;
    }
    if diff > -scalar::PI && diff <= scalar::PI {
        return diff;
    }
    let two_pi = 2.0 * scalar::PI;
    let mut r = scalar::rem_euclid(diff, two_pi);
    if r > scalar::PI {
        r -= two_pi;
    }
    r
}
fn unwrap_near(angle: Scalar, reference: Scalar) -> Scalar {
    reference + wrap_signed_pi(angle - reference)
}
fn wrapped_angle_diff(a: Scalar, b: Scalar) -> Scalar {
    wrap_signed_pi(a - b).abs()
}
#[cfg(test)]
fn rocker_angle_scalar(corner: &CornerGeometry, p: Vec3, seed: Option<Scalar>) -> RockerSolution {
    rocker_angle_scalar_with_trig(corner, p, seed).0
}
#[cfg_attr(not(target_arch = "wasm32"), inline(always))]
fn rocker_angle_scalar_with_trig(
    corner: &CornerGeometry,
    p: Vec3,
    seed: Option<Scalar>,
) -> (RockerSolution, Scalar, Scalar) {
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
        let (sin_r, cos_r) = scalar::sin_cos(held);
        return (
            RockerSolution {
                angle: held,
                residual: rocker_residual_sc(d, p, sin_r, cos_r),
                feasible: false,
                branch: 0,
            },
            sin_r,
            cos_r,
        );
    }
    let c = (rho * rho + a * a - d2) / (2.0 * rho * a);
    if !c.is_finite() || c.abs() > 1.0 + 1e-12 {
        let held = if seed_angle.is_finite() {
            seed_angle
        } else {
            base
        };
        let (sin_r, cos_r) = scalar::sin_cos(held);
        return (
            RockerSolution {
                angle: held,
                residual: rocker_residual_sc(d, p, sin_r, cos_r),
                feasible: false,
                branch: 0,
            },
            sin_r,
            cos_r,
        );
    }
    let psi = scalar::acos(scalar::clamp(c, -1.0, 1.0));
    let c0 = base + psi;
    let c1 = base - psi;
    let use_first = wrapped_angle_diff(c0, seed_angle) <= wrapped_angle_diff(c1, seed_angle);
    let angle_init = unwrap_near(if use_first { c0 } else { c1 }, seed_angle);
    let (angle, sin_r, cos_r) =
        polish_rocker_angle(d.pivot, d.push_arm, target, p, angle_init);
    let residual = rocker_residual_sc(d, p, sin_r, cos_r);
    let degenerate = psi < 1e-9 || scalar::PI - psi < 1e-9;
    (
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
        },
        sin_r,
        cos_r,
    )
}
#[inline(always)]
fn coil_vector_and_length(d: &CornerDesign, sin: Scalar, cos: Scalar) -> (Vec3, Scalar) {
    let rx = d.pivot.x + d.damper_arm.x * cos - d.damper_arm.y * sin - d.damper.x;
    let ry = d.pivot.y + d.damper_arm.x * sin + d.damper_arm.y * cos - d.damper.y;
    let rz = d.pivot.z + d.damper_arm.z - d.damper.z;
    (Vec3::new(rx, ry, rz), scalar::js_hypot3(rx, ry, rz))
}
fn coil_length(d: &CornerDesign, angle: Scalar) -> Scalar {
    let (sin, cos) = scalar::sin_cos(angle);
    coil_vector_and_length(d, sin, cos).1
}

#[derive(Clone, Copy, Debug, Default)]
struct CornerSlopes {
    motion_ratio: Option<Scalar>,
    d_theta_dy: Option<Scalar>,
    k_x: Scalar,
    k_z: Scalar,
    k_phi: Scalar,
    k_rack_x: Scalar,
    k_rack_z: Scalar,
    k_rack_phi: Scalar,
    d_theta_d_rack: Scalar,
    d_l_d_rack: Scalar,
}

#[inline]
#[allow(clippy::too_many_arguments)]
fn compute_corner_slopes(
    corner: &CornerGeometry,
    body_quat: Quat,
    rack_shift: Scalar,
    e: &EvalState,
    r_cp: Vec3,
    j: &Mat3,
    kinematics: Option<&JacobianKinematics>,
    rocker_feasible: bool,
    sin_r: Scalar,
    cos_r: Scalar,
    dmp_v: Vec3,
    coil_len: Scalar,
) -> Option<CornerSlopes> {
    let d = &corner.design;
    let dq = solve_cramer_refined(j, [0.0, 0.0, -1.0])?;
    let (dth_l, dth_u, dspin) = (dq[0], dq[1], dq[2]);
    let line = e.line;
    let p_rel = e.p.sub(e.bl);
    let c_rel = e.c.sub(e.bl);
    let (dbl, om_l, om_u, f1v_z) = if let Some(k) = kinematics {
        (k.dbl, k.om_l, k.om_u, k.f1v_z)
    } else {
        let seg_len = e.seg_len;
        if seg_len < 1e-12 {
            return None;
        }
        let inv_seg = 1.0 / seg_len;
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
        let in_tr_z = d.inner_track.z + if corner.front { rack_shift } else { 0.0 };
        let tv = Vec3::new(
            e.t.x - d.inner_track.x,
            e.t.y - d.inner_track.y,
            e.t.z - in_tr_z,
        );
        let t_len = scalar::js_hypot3(tv.x, tv.y, tv.z);
        let f1v_z = if t_len > 1e-12 { tv.z / t_len } else { 0.0 };
        (dbl, om_l, om_u, f1v_z)
    };
    let e0 = -dth_l;
    let e1 = -dth_u;
    let e2 = -dspin;
    let phi_b = om_l.scale(e0).add(om_u.scale(e1)).add(line.scale(e2));
    let pu_b = dbl.scale(e0).add(phi_b.cross(p_rel));

    let c_b = dbl.scale(e0).add(phi_b.cross(c_rel));
    let k_phi = phi_b.dot(e.axle);
    let phi_perp_b = phi_b.sub(e.axle.scale(k_phi));
    let p_bear_b = c_b.add(phi_perp_b.cross(r_cp));
    let p_bear_r = rotate_vec_like_js(body_quat, p_bear_b);

    let (k_rack_x, k_rack_z, k_rack_phi, dp_r_opt) = if corner.front {
        if let Some(dq_r) = solve_cramer_refined(j, [0.0, f1v_z, 0.0]) {
            let phi_rb = om_l
                .scale(dq_r[0])
                .add(om_u.scale(dq_r[1]))
                .add(line.scale(dq_r[2]));
            let c_rb = dbl.scale(dq_r[0]).add(phi_rb.cross(c_rel));
            let kr_phi = phi_rb.dot(e.axle);
            let phi_r_perp_b = phi_rb.sub(e.axle.scale(kr_phi));
            let p_rack_b = c_rb.add(phi_r_perp_b.cross(r_cp));
            let p_rack_r = rotate_vec_like_js(body_quat, p_rack_b);
            let dp_r = dbl.scale(dq_r[0]).add(phi_rb.cross(p_rel));
            (p_rack_r.x, p_rack_r.z, kr_phi, Some(dp_r))
        } else {
            (0.0, 0.0, 0.0, None)
        }
    } else {
        (0.0, 0.0, 0.0, None)
    };

    if !p_bear_r.x.is_finite()
        || !p_bear_r.z.is_finite()
        || !k_phi.is_finite()
        || !k_rack_x.is_finite()
        || !k_rack_z.is_finite()
        || !k_rack_phi.is_finite()
    {
        return None;
    }

    let mut motion_ratio = None;
    let mut d_theta_dy = None;
    let mut d_theta_d_rack = 0.0;
    let mut d_l_d_rack = 0.0;
    if rocker_feasible && coil_len >= 1e-12 {
        let tip = Vec3::new(
            d.pivot.x + d.push_arm.x * cos_r - d.push_arm.y * sin_r,
            d.pivot.y + d.push_arm.x * sin_r + d.push_arm.y * cos_r,
            d.pivot.z + d.push_arm.z,
        );
        let dtip = Vec3::new(
            -d.push_arm.x * sin_r - d.push_arm.y * cos_r,
            d.push_arm.x * cos_r - d.push_arm.y * sin_r,
            0.0,
        );
        let w = tip.sub(e.p);
        let (den_hi, den_lo) = dd_dot3([w.x, w.y, 0.0], [dtip.x, dtip.y, 0.0]);
        let denom = den_hi + den_lo;
        if denom.is_finite() && denom.abs() >= 1e-12 {
            let (num_hi, num_lo) = dd_dot3([w.x, w.y, w.z], [pu_b.x, pu_b.y, pu_b.z]);
            let dtheta = -(num_hi + num_lo) / denom;
            let ddmp = Vec3::new(
                -d.damper_arm.x * sin_r - d.damper_arm.y * cos_r,
                d.damper_arm.x * cos_r - d.damper_arm.y * sin_r,
                0.0,
            );
            let dl_dtheta = (dmp_v.x * ddmp.x + dmp_v.y * ddmp.y) / coil_len;
            let ratio = dl_dtheta * dtheta;
            if dtheta.is_finite() && ratio.is_finite() {
                if let Some(dp_r) = dp_r_opt {
                    let (nr_hi, nr_lo) = dd_dot3([w.x, w.y, w.z], [dp_r.x, dp_r.y, dp_r.z]);
                    let dth_dr = (nr_hi + nr_lo) / denom;
                    let dl_dr = dl_dtheta * dth_dr;
                    if dth_dr.is_finite() && dl_dr.is_finite() {
                        d_theta_d_rack = dth_dr;
                        d_l_d_rack = dl_dr;
                        motion_ratio = Some(ratio);
                        d_theta_dy = Some(dtheta);
                    }
                } else {
                    motion_ratio = Some(ratio);
                    d_theta_dy = Some(dtheta);
                }
            }
        }
    }

    Some(CornerSlopes {
        motion_ratio,
        d_theta_dy,
        k_x: p_bear_r.x,
        k_z: p_bear_r.z,
        k_phi,
        k_rack_x,
        k_rack_z,
        k_rack_phi,
        d_theta_d_rack,
        d_l_d_rack,
    })
}

#[inline(always)]
fn rotate_vec_like_js(q: Quat, v: Vec3) -> Vec3 {
    let tx = 2.0 * (q.y * v.z - q.z * v.y);
    let ty = 2.0 * (q.z * v.x - q.x * v.z);
    let tz = 2.0 * (q.x * v.y - q.y * v.x);
    Vec3::new(
        v.x + q.w * tx + (q.y * tz - q.z * ty),
        v.y + q.w * ty + (q.z * tx - q.x * tz),
        v.z + q.w * tz + (q.x * ty - q.y * tx),
    )
}

fn rotate_and_translate_like_js(body: Vec3, q: Quat, v: Vec3) -> Vec3 {
    let tx = 2.0 * (q.y * v.z - q.z * v.y);
    let ty = 2.0 * (q.z * v.x - q.x * v.z);
    let tz = 2.0 * (q.x * v.y - q.y * v.x);
    Vec3::new(
        body.x + v.x + q.w * tx + (q.y * tz - q.z * ty),
        body.y + v.y + q.w * ty + (q.z * tx - q.x * tz),
        body.z + v.z + q.w * tz + (q.x * ty - q.y * tx),
    )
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
    pub k_x: Scalar,
    pub k_z: Scalar,
    pub k_phi: Scalar,
    pub sin_gamma: Scalar,
    pub k_rack_x: Scalar,
    pub k_rack_z: Scalar,
    pub k_rack_phi: Scalar,
    pub d_theta_d_rack: Scalar,
    pub d_l_d_rack: Scalar,
}

impl CornerSolution {
    #[must_use]
    pub(crate) const fn empty() -> Self {
        Self {
            th_l: 0.0,
            th_u: 0.0,
            spin: 0.0,
            converged: false,
            error: 0.0,
            rocker: RockerSolution {
                angle: 0.0,
                residual: 0.0,
                feasible: false,
                branch: 0,
            },
            coil_length: 0.0,
            motion_ratio: None,
            d_theta_dy: None,
            motion_ratio_ok: false,
            ok: false,
            seed: CornerSeed {
                th_l: 0.0,
                th_u: 0.0,
                spin: 0.0,
                rocker_angle: 0.0,
            },
            wheel_pos_body: Vec3::zero(),
            contact_body: Vec3::zero(),
            wheel_pos_road: Vec3::zero(),
            contact_road: Vec3::zero(),
            push_point: Vec3::zero(),
            wheel_quat: Quat::identity(),
            rocker_angle: 0.0,
            road_y: 0.0,
            k_x: 0.0,
            k_z: 0.0,
            k_phi: 0.0,
            sin_gamma: 0.0,
            k_rack_x: 0.0,
            k_rack_z: 0.0,
            k_rack_phi: 0.0,
            d_theta_d_rack: 0.0,
            d_l_d_rack: 0.0,
        }
    }
}

#[cold]
#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn solve_corner_fallback(
    corner: &CornerGeometry,
    seed_angle: Option<Scalar>,
    road_y: Scalar,
    nb: Vec3,
    wb: &mut Vec3,
    cb: &mut Vec3,
    pb: &mut Vec3,
    wr: &mut Vec3,
    cr: &mut Vec3,
    rocker: &mut RockerSolution,
    coil: &mut Scalar,
) {
    let dy = road_y - cr.y;
    cr.y += dy;
    wr.y += dy;
    let correction = nb.scale(dy);
    *wb = wb.add(correction);
    *cb = cb.add(correction);
    *pb = pb.add(correction);
    let (fallback_rocker, sin_fb, cos_fb) = rocker_angle_scalar_with_trig(corner, *pb, seed_angle);
    *rocker = fallback_rocker;
    (_, *coil) = coil_vector_and_length(&corner.design, sin_fb, cos_fb);
}

#[allow(clippy::too_many_arguments)]
#[inline(never)]
pub(crate) fn solve_corner_into(
    corner: &CornerGeometry,
    body_pos: Vec3,
    body_quat: Quat,
    nb: Vec3,
    rack_shift: Scalar,
    seed: Option<CornerSeed>,
    with_ratio: bool,
    road_y: Scalar,
    out: &mut CornerSolution,
) {
    let mut e = EvalState::new();
    let mut jacobian = Mat3::new([[0.0; 3]; 3]);
    let mut kinematics = JacobianKinematics::default();
    let mut raw = solve_raw_into(
        corner,
        body_pos,
        body_quat,
        nb,
        rack_shift,
        seed,
        false,
        road_y,
        &mut e,
        &mut jacobian,
        &mut kinematics,
    );
    if !raw.converged {
        solve_raw_cold_retry(
            corner,
            body_pos,
            body_quat,
            nb,
            rack_shift,
            road_y,
            &mut raw,
            &mut e,
            &mut jacobian,
            &mut kinematics,
        );
    }
    let seed_angle = seed.and_then(|value| {
        if value.rocker_angle.is_finite() {
            Some(value.rocker_angle)
        } else {
            None
        }
    });
    let (mut rocker, sin_r, cos_r) = rocker_angle_scalar_with_trig(corner, e.p, seed_angle);
    let (dmp_v, mut coil) = coil_vector_and_length(&corner.design, sin_r, cos_r);
    let nb_dot_axle = e.nb.x * e.axle.x + e.nb.y * e.axle.y + e.nb.z * e.axle.z;
    let sin_gamma = -nb_dot_axle;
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
    let r_cp = down.scale(corner.design.tire_radius);
    let mut ratio = None;
    let mut dtheta = None;
    let mut ratio_ok = false;
    let mut slopes = CornerSlopes::default();
    if with_ratio && raw.has_j {
        let kin_opt = if raw.has_kinematics {
            Some(&kinematics)
        } else {
            None
        };
        if let Some(s) = compute_corner_slopes(
            corner,
            body_quat,
            rack_shift,
            &e,
            r_cp,
            &jacobian,
            kin_opt,
            rocker.feasible,
            sin_r,
            cos_r,
            dmp_v,
            coil,
        ) {
            ratio = s.motion_ratio;
            dtheta = s.d_theta_dy;
            ratio_ok = rocker.feasible
                && ratio.is_some_and(|r| r > SUSP_RATIO_MIN && r < SUSP_RATIO_MAX);
            slopes = s;
        }
    }
    let ok = raw.converged && rocker.feasible && (!with_ratio || ratio_ok);
    let mut wb = e.c;
    let mut cb = wb.add(r_cp);
    let mut pb = e.p;
    let mut wr = rotate_and_translate_like_js(body_pos, body_quat, wb);
    let mut cr = rotate_and_translate_like_js(body_pos, body_quat, cb);
    if !raw.converged {
        if cr.y.is_finite() {
            solve_corner_fallback(
                corner,
                seed_angle,
                road_y,
                e.nb,
                &mut wb,
                &mut cb,
                &mut pb,
                &mut wr,
                &mut cr,
                &mut rocker,
                &mut coil,
            );
        }
        ratio = None;
        dtheta = None;
        ratio_ok = false;
        slopes = CornerSlopes::default();
    }
    out.th_l = raw.th_l;
    out.th_u = raw.th_u;
    out.spin = raw.spin;
    out.converged = raw.converged;
    out.error = raw.error;
    out.rocker = rocker;
    out.coil_length = coil;
    out.motion_ratio = ratio;
    out.d_theta_dy = dtheta;
    out.motion_ratio_ok = ratio_ok;
    out.ok = ok;
    out.seed = CornerSeed {
        th_l: raw.th_l,
        th_u: raw.th_u,
        spin: raw.spin,
        rocker_angle: rocker.angle,
    };
    out.wheel_pos_body = wb;
    out.contact_body = cb;
    out.wheel_pos_road = wr;
    out.contact_road = cr;
    out.push_point = pb;
    out.wheel_quat = e.wheel_quat;
    out.rocker_angle = rocker.angle;
    out.road_y = road_y;
    out.k_x = slopes.k_x;
    out.k_z = slopes.k_z;
    out.k_phi = slopes.k_phi;
    out.sin_gamma = sin_gamma;
    out.k_rack_x = slopes.k_rack_x;
    out.k_rack_z = slopes.k_rack_z;
    out.k_rack_phi = slopes.k_rack_phi;
    out.d_theta_d_rack = slopes.d_theta_d_rack;
    out.d_l_d_rack = slopes.d_l_d_rack;
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn solve_corner(
    corner: &CornerGeometry,
    body_pos: Vec3,
    body_quat: Quat,
    rack_shift: Scalar,
    seed: Option<CornerSeed>,
    with_ratio: bool,
    road_y: Scalar,
) -> CornerSolution {
    let mut out = CornerSolution::empty();
    solve_corner_into(
        corner,
        body_pos,
        body_quat,
        body_normal(body_quat),
        rack_shift,
        seed,
        with_ratio,
        road_y,
        &mut out,
    );
    out
}

pub fn wheel_steer(quat: Quat) -> Scalar {
    let axle_x = 2.0 * (quat.x * quat.z + quat.w * quat.y);
    let axle_z = 1.0 - 2.0 * (quat.x * quat.x + quat.y * quat.y);
    scalar::atan2(axle_x, axle_z)
}

#[must_use]
pub fn nominal_rack_slope(corners: &[CornerGeometry; 4]) -> Scalar {
    const DEFAULT_SLOPE: Scalar = 0.1035;
    let mut sum = 0.0;
    let mut count = 0_usize;
    for corner in corners {
        if !corner.front {
            continue;
        }
        let lo = corner.local.lower;
        let up = corner.local.upper;
        let tr = corner.local.track;
        let dy = up.y - lo.y;
        let kp_x = if dy.abs() > 1e-9 {
            lo.x + ((tr.y - lo.y) / dy) * (up.x - lo.x)
        } else {
            0.5 * (lo.x + up.x)
        };
        let arm_x = tr.x - kp_x;
        if arm_x.is_finite() {
            sum += -arm_x;
            count += 1;
        }
    }
    if count == 0 {
        return DEFAULT_SLOPE;
    }
    let avg = sum / count as Scalar;
    if !avg.is_finite() || avg.abs() < 1e-4 {
        return DEFAULT_SLOPE;
    }
    let mag = scalar::clamp(avg.abs(), 0.03, 0.35);
    if avg < 0.0 {
        -mag
    } else {
        mag
    }
}

pub const SUSP_RACK_SCAN_RANGE: Scalar = 0.060;
pub const SUSP_RACK_SCAN_STEPS: usize = 24;
pub const SUSP_RACK_BISECT_ROUNDS: usize = 56;
pub const SUSP_RACK_SHIFT_EPS: Scalar = 1e-15;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RackSteerResult {
    pub shift: Scalar,
    pub achieved_rad: Scalar,
    pub saturated: bool,
}

fn rack_mean_at(
    fronts: &[&CornerGeometry],
    body_pos: Vec3,
    body_quat: Quat,
    shift: Scalar,
    seeds: Option<&[Option<CornerSeed>; 4]>,
    front_road_y: [Scalar; 2],
) -> Scalar {
    let nb = body_normal(body_quat);
    let mut eval = EvalState::new();
    let mut jacobian = Mat3::new([[0.0; 3]; 3]);
    let mut kinematics = JacobianKinematics::default();
    let mut sum = 0.0;
    for (slot, corner) in fronts.iter().enumerate() {
        let seed = seeds.and_then(|rows| rows[corner.index]);
        let road_y = front_road_y.get(slot).copied().unwrap_or(0.0);
        let raw = solve_raw_into(
            corner,
            body_pos,
            body_quat,
            nb,
            shift,
            seed,
            seed.is_none(),
            road_y,
            &mut eval,
            &mut jacobian,
            &mut kinematics,
        );
        if !raw.converged {
            return Scalar::NAN;
        }
        sum += wheel_steer(eval.wheel_quat);
    }
    sum / fronts.len() as Scalar
}

#[derive(Clone, Copy)]
struct RackSample {
    shift: Scalar,
    angle: Scalar,
}

#[derive(Clone, Copy)]
struct RackBracket {
    lo: RackSample,
    hi: RackSample,
    slope: Scalar,
    agrees: bool,
}

pub fn rack_for_steer(
    corners: &[CornerGeometry; 4],
    body_pos: Vec3,
    body_quat: Quat,
    steer_rad: Scalar,
    hint_shift: Option<Scalar>,
    hint_seeds: Option<&[Option<CornerSeed>; 4]>,
) -> Scalar {
    rack_for_steer_on_road(
        corners,
        body_pos,
        body_quat,
        steer_rad,
        hint_shift,
        hint_seeds,
        [0.0, 0.0],
    )
    .shift
}

pub fn rack_for_steer_on_road(
    corners: &[CornerGeometry; 4],
    body_pos: Vec3,
    body_quat: Quat,
    steer_rad: Scalar,
    hint_shift: Option<Scalar>,
    hint_seeds: Option<&[Option<CornerSeed>; 4]>,
    front_road_y: [Scalar; 2],
) -> RackSteerResult {
    if corners.iter().filter(|corner| corner.front).count() == 0 {
        return RackSteerResult {
            shift: 0.0,
            achieved_rad: 0.0,
            saturated: false,
        };
    }
    let fronts = [&corners[0], &corners[1]];
    let target = if steer_rad.is_finite() {
        steer_rad
    } else {
        0.0
    };

    if let Some(hint) =
        hint_shift.filter(|value| value.is_finite() && value.abs() <= SUSP_RACK_SCAN_RANGE)
    {
        let nominal_slope = nominal_rack_slope(corners);
        const WARM_TOL_RAD: Scalar = 5e-15;
        const WARM_MAX_JUMP: Scalar = 0.015;
        let mut s0 = hint;
        let mut a0 = rack_mean_at(&fronts, body_pos, body_quat, s0, hint_seeds, front_road_y);
        if a0.is_finite() {
            if (a0 - target).abs() <= WARM_TOL_RAD {
                return RackSteerResult {
                    shift: s0,
                    achieved_rad: a0,
                    saturated: false,
                };
            }
            let mut s1 = scalar::clamp(
                s0 + (target - a0) * nominal_slope,
                -SUSP_RACK_SCAN_RANGE,
                SUSP_RACK_SCAN_RANGE,
            );
            if (s1 - s0).abs() < 1e-12 {
                let step_sign = if (target > a0) == (nominal_slope >= 0.0) {
                    1.0
                } else {
                    -1.0
                };
                s1 = scalar::clamp(
                    s0 + step_sign * 1e-5,
                    -SUSP_RACK_SCAN_RANGE,
                    SUSP_RACK_SCAN_RANGE,
                );
            }
            if (s1 - hint).abs() <= WARM_MAX_JUMP {
                let mut a1 =
                    rack_mean_at(&fronts, body_pos, body_quat, s1, hint_seeds, front_road_y);
                for _ in 0..16 {
                    if !a1.is_finite() {
                        break;
                    }
                    if (a1 - target).abs() <= WARM_TOL_RAD {
                        return RackSteerResult {
                            shift: s1,
                            achieved_rad: a1,
                            saturated: false,
                        };
                    }
                    let da = a1 - a0;
                    let ds = s1 - s0;
                    let inv_slope = if da.abs() > 1e-14 {
                        let raw_slope = ds / da;
                        let mag = scalar::clamp(raw_slope.abs(), 0.03, 0.35);
                        if raw_slope < 0.0 {
                            -mag
                        } else {
                            mag
                        }
                    } else {
                        nominal_slope
                    };
                    let s2 = scalar::clamp(
                        s1 + (target - a1) * inv_slope,
                        -SUSP_RACK_SCAN_RANGE,
                        SUSP_RACK_SCAN_RANGE,
                    );
                    if (s2 - hint).abs() > WARM_MAX_JUMP {
                        break;
                    }
                    s0 = s1;
                    a0 = a1;
                    s1 = s2;
                    if (s1 - s0).abs() <= SUSP_RACK_SHIFT_EPS {
                        if (a1 - target).abs() <= WARM_TOL_RAD {
                            return RackSteerResult {
                                shift: s1,
                                achieved_rad: a1,
                                saturated: false,
                            };
                        }
                        break;
                    }
                    a1 = rack_mean_at(&fronts, body_pos, body_quat, s1, hint_seeds, front_road_y);
                }
                if a1.is_finite() && (a1 - target).abs() <= WARM_TOL_RAD {
                    return RackSteerResult {
                        shift: s1,
                        achieved_rad: a1,
                        saturated: false,
                    };
                }
            }
        }
    }

    let empty = RackSample {
        shift: 0.0,
        angle: 0.0,
    };
    let mut samples = [empty; SUSP_RACK_SCAN_STEPS + 1];
    let mut sample_count = 0;
    let step = (2.0 * SUSP_RACK_SCAN_RANGE) / SUSP_RACK_SCAN_STEPS as Scalar;
    let mut direction = 0_i32;
    let mut monotonic = true;
    let mut previous: Option<RackSample> = None;
    let mut min_sample: Option<RackSample> = None;
    let mut max_sample: Option<RackSample> = None;
    let half_steps = (SUSP_RACK_SCAN_STEPS / 2) as isize;
    for index in 0..=SUSP_RACK_SCAN_STEPS {
        let shift = (index as isize - half_steps) as Scalar * step;
        let angle = rack_mean_at(&fronts, body_pos, body_quat, shift, None, front_road_y);
        if !angle.is_finite() {
            continue;
        }
        let sample = RackSample { shift, angle };
        samples[sample_count] = sample;
        sample_count += 1;
        match min_sample {
            None => min_sample = Some(sample),
            Some(min) if angle < min.angle => min_sample = Some(sample),
            _ => {}
        }
        match max_sample {
            None => max_sample = Some(sample),
            Some(max) if angle > max.angle => max_sample = Some(sample),
            _ => {}
        }
        if let Some(previous) = previous {
            let delta = angle - previous.angle;
            if delta.abs() > 1e-12 {
                let sign = if delta > 0.0 { 1 } else { -1 };
                if direction == 0 {
                    direction = sign;
                } else if sign != direction {
                    monotonic = false;
                }
            }
        }
        previous = Some(sample);
    }
    if sample_count == 0 {
        return RackSteerResult {
            shift: 0.0,
            achieved_rad: 0.0,
            saturated: true,
        };
    }
    let empty_bracket = RackBracket {
        lo: empty,
        hi: empty,
        slope: 0.0,
        agrees: false,
    };
    let mut brackets = [empty_bracket; SUSP_RACK_SCAN_STEPS];
    let mut bracket_count = 0;
    for pair in samples[..sample_count].windows(2) {
        let a = pair[0];
        let b = pair[1];
        let da = a.angle - target;
        let db = b.angle - target;
        if da == 0.0 {
            return RackSteerResult {
                shift: a.shift,
                achieved_rad: a.angle,
                saturated: false,
            };
        }
        if db == 0.0 {
            return RackSteerResult {
                shift: b.shift,
                achieved_rad: b.angle,
                saturated: false,
            };
        }
        if da * db < 0.0 {
            let slope = (b.angle - a.angle) / (b.shift - a.shift);
            let sign = if slope > 0.0 {
                1
            } else if slope < 0.0 {
                -1
            } else {
                0
            };
            brackets[bracket_count] = RackBracket {
                lo: a,
                hi: b,
                slope,
                agrees: direction == 0 || sign == direction,
            };
            bracket_count += 1;
        }
    }
    if bracket_count == 0 {
        let min = min_sample.expect("nonempty samples have a minimum");
        let max = max_sample.expect("nonempty samples have a maximum");
        if target <= min.angle {
            return RackSteerResult {
                shift: min.shift,
                achieved_rad: min.angle,
                saturated: true,
            };
        }
        if target >= max.angle {
            return RackSteerResult {
                shift: max.shift,
                achieved_rad: max.angle,
                saturated: true,
            };
        }
        return RackSteerResult {
            shift: 0.0,
            achieved_rad: 0.0,
            saturated: true,
        };
    }
    let mut bracket_index = 0;
    if !monotonic {
        bracket_index = brackets[..bracket_count]
            .iter()
            .position(|candidate| candidate.agrees)
            .unwrap_or(0);
        for (index, candidate) in brackets[..bracket_count].iter().enumerate() {
            if candidate.agrees && candidate.slope.abs() > brackets[bracket_index].slope.abs() {
                bracket_index = index;
            }
        }
    }
    let bracket = brackets[bracket_index];
    let mut lo = bracket.lo.shift;
    let mut hi = bracket.hi.shift;
    let mut lo_angle = bracket.lo.angle;
    let mut last_angle = lo_angle;
    for _ in 0..SUSP_RACK_BISECT_ROUNDS {
        if hi - lo <= SUSP_RACK_SHIFT_EPS {
            break;
        }
        let mid = 0.5 * (lo + hi);
        let angle = rack_mean_at(&fronts, body_pos, body_quat, mid, None, front_road_y);
        if !angle.is_finite() {
            break;
        }
        last_angle = angle;
        if (angle - target).abs() <= 1e-15 {
            lo = mid;
            hi = mid;
            break;
        }
        if (angle - target) * (lo_angle - target) > 0.0 {
            lo = mid;
            lo_angle = angle;
        } else {
            hi = mid;
        }
    }
    RackSteerResult {
        shift: 0.5 * (lo + hi),
        achieved_rad: last_angle,
        saturated: false,
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct VirtualWorkTorque {
    pub total: Scalar,
    pub delta: Scalar,
}

fn clean_torque(value: Scalar) -> Scalar {
    if value.abs() < 1e-12 {
        0.0
    } else {
        value
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn torsion_virtual_work_torque(
    torsion_rate: Option<Scalar>,
    rocker_angle: Option<Scalar>,
    ref_angle: Scalar,
    design_angle: Scalar,
    spring_force: Scalar,
    base_load: Scalar,
    d_theta_dy: Scalar,
) -> VirtualWorkTorque {
    if let (Some(rate), Some(angle)) = (torsion_rate, rocker_angle) {
        if rate.is_finite() && angle.is_finite() {
            return VirtualWorkTorque {
                total: clean_torque(-rate * (angle - ref_angle)),
                delta: clean_torque(-rate * (angle - design_angle)),
            };
        }
    }
    let safe = scalar::js_max(d_theta_dy.abs(), 1e-3);
    VirtualWorkTorque {
        total: clean_torque(scalar::js_max(0.0, spring_force) / safe),
        delta: clean_torque((spring_force - base_load) / safe),
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct TorsionSlopeInput {
    pub solved_ok: bool,
    pub solved: Option<Scalar>,
    pub design: Option<Scalar>,
}
impl TorsionSlopeInput {
    fn select(self, default: Scalar) -> Scalar {
        if self.solved_ok {
            if let Some(value) = self
                .solved
                .filter(|value| value.is_finite() && value.abs() > 1e-3)
            {
                return value.abs();
            }
        }
        if let Some(value) = self
            .design
            .filter(|value| value.is_finite() && value.abs() > 1e-3)
        {
            return value.abs();
        }
        default
    }
}

#[allow(clippy::too_many_arguments)]
#[allow(clippy::neg_cmp_op_on_partial_ord)]
#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn arb_virtual_work_torque(
    rate: Scalar,
    right_force: Scalar,
    lever_m: Scalar,
    arm: Option<Vec3>,
    default_r_arm: Scalar,
    left: TorsionSlopeInput,
    right: TorsionSlopeInput,
    default_s_th: Scalar,
) -> Scalar {
    let _ = left;
    let force = if right_force.is_finite() {
        right_force
    } else {
        0.0
    };
    let rate = if rate.is_finite() { rate } else { 0.0 };
    if !(rate > 0.0) || force.abs() < 1e-6 {
        return 0.0;
    }
    let r_arb = arm.map_or(default_r_arm, |value| scalar::js_hypot2(value.x, value.y));
    let s_th_right = right.select(default_s_th);
    let link_ratio = scalar::js_max(s_th_right * r_arb, 1e-4);
    clean_torque((force * lever_m) / link_ratio)
}

#[derive(Clone, Copy, Debug)]
pub struct KinematicsSample {
    pub corner: usize,
    pub bump_mm: Scalar,
    pub motion_ratio: Option<Scalar>,
    pub camber_delta_deg: Scalar,
    pub bump_steer_deg: Scalar,
    pub ok: bool,
    pub solution: CornerSolution,
}

pub struct KinematicsSweep<'a> {
    corners: &'a [CornerGeometry; 4],
    range_mm: Scalar,
    steps: usize,
    side: usize,
    step: usize,
}
impl Iterator for KinematicsSweep<'_> {
    type Item = KinematicsSample;
    fn next(&mut self) -> Option<Self::Item> {
        if self.side >= 2 {
            return None;
        }
        let mm =
            -self.range_mm + (2.0 * self.range_mm * self.step as Scalar) / self.steps as Scalar;
        let corner = &self.corners[if self.side == 0 { 0 } else { 2 }];
        let d = &corner.design;
        let rest_steer = wheel_steer(d.rest_quat);
        let rest_camber = scalar::asin(scalar::clamp(d.axle0.y, -1.0, 1.0));
        let solution = solve_corner(
            corner,
            Vec3::zero(),
            Quat::identity(),
            0.0,
            None,
            true,
            mm / 1000.0,
        );
        let q = solution.wheel_quat;
        let axle_y = 2.0 * (q.y * q.z - q.w * q.x);
        let sample = KinematicsSample {
            corner: corner.index,
            bump_mm: mm,
            motion_ratio: solution.motion_ratio.filter(|value| value.is_finite()),
            camber_delta_deg: (scalar::asin(scalar::clamp(axle_y, -1.0, 1.0)) - rest_camber)
                * RAD
                * -corner.z_sign,
            bump_steer_deg: (wheel_steer(q) - rest_steer) * RAD * corner.z_sign,
            ok: solution.ok,
            solution,
        };
        self.step += 1;
        if self.step > self.steps {
            self.step = 0;
            self.side += 1;
        }
        Some(sample)
    }
}

pub fn kinematics_sweep(
    corners: &[CornerGeometry; 4],
    range_mm: Scalar,
    steps: usize,
) -> KinematicsSweep<'_> {
    KinematicsSweep {
        corners,
        range_mm,
        steps,
        side: 0,
        step: 0,
    }
}

pub fn rocker_residual_for_test(
    corner: &CornerGeometry,
    push_point: Vec3,
    angle: Scalar,
) -> Scalar {
    rocker_residual(&corner.design, push_point, angle)
}

pub fn rocker_angle_newton(corner: &CornerGeometry, push_point: Vec3, seed: Scalar) -> Scalar {
    let d = &corner.design;
    let target = d.push_len0;
    let mut angle = if seed.is_finite() {
        seed
    } else {
        corner.rocker.base_angle
    };
    let distance = |value: Scalar| {
        let cos = scalar::cos(value);
        let sin = scalar::sin(value);
        scalar::js_hypot3(
            d.pivot.x + d.push_arm.x * cos - d.push_arm.y * sin - push_point.x,
            d.pivot.y + d.push_arm.x * sin + d.push_arm.y * cos - push_point.y,
            d.pivot.z + d.push_arm.z - push_point.z,
        )
    };
    for _ in 0..24 {
        let error = distance(angle) - target;
        if error.abs() < 1e-11 {
            break;
        }
        let h = 1e-5;
        let derivative = (distance(angle + h) - distance(angle - h)) / (2.0 * h);
        if !derivative.is_finite() || derivative.abs() < 1e-9 {
            break;
        }
        angle -= scalar::clamp(error / derivative, -0.25, 0.25);
        if !angle.is_finite() {
            angle = seed;
            break;
        }
    }
    angle
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CoilAngleSolution {
    pub angle: Scalar,
    pub length: Scalar,
    pub target: Scalar,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RatioDecision {
    pub ok: bool,
    pub ratio: Scalar,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct InstantRatioFilter {
    previous: [Option<Scalar>; 4],
}
impl InstantRatioFilter {
    pub const fn new() -> Self {
        Self {
            previous: [None, None, None, None],
        }
    }
    pub fn evaluate(
        &mut self,
        index: usize,
        instant: Option<Scalar>,
        design: Scalar,
    ) -> RatioDecision {
        let value = instant.unwrap_or(Scalar::NAN);
        let finite = value.is_finite();
        let in_range = finite && value > SUSP_INSTANT_RATIO_MIN && value < SUSP_RATIO_MAX;
        let near_design = in_range && value / design > 0.3 && value / design < 3.0;
        let previous = self.previous[index];
        let continuous = match previous {
            None => true,
            Some(previous) => {
                finite && (value - previous).abs() / scalar::js_max(previous.abs(), 1e-6) < 0.2
            }
        };
        if finite && near_design && continuous {
            self.previous[index] = Some(value);
            return RatioDecision {
                ok: true,
                ratio: value,
            };
        }
        RatioDecision {
            ok: false,
            ratio: previous.unwrap_or(design),
        }
    }
    pub const fn previous(&self, index: usize) -> Option<Scalar> {
        self.previous[index]
    }
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn rocker_angle_for_coil(
    corner: &CornerGeometry,
    requested_length: Scalar,
    seed: Option<Scalar>,
) -> CoilAngleSolution {
    let d = &corner.design;
    let rho = d.damper_arm_rho;
    let phi = d.damper_arm_phi;
    let ux = d.damper.x - d.pivot.x;
    let uy = d.damper.y - d.pivot.y;
    let uz = d.damper.z - (d.pivot.z + d.damper_arm.z);
    let a = scalar::js_hypot2(ux, uy);
    let min_length = scalar::js_hypot2(uz, (a - rho).abs());
    let max_length = scalar::js_hypot2(uz, a + rho);
    let target = scalar::clamp(
        if requested_length.is_finite() {
            requested_length
        } else {
            min_length
        },
        min_length,
        max_length,
    );
    let seed_angle = seed
        .filter(|value| value.is_finite())
        .unwrap_or(corner.rocker.base_angle);
    let d2 = target * target - uz * uz;
    let c = if a > 1e-12 && rho > 1e-12 {
        (rho * rho + a * a - d2) / (2.0 * rho * a)
    } else {
        1.0
    };
    let psi = scalar::acos(scalar::clamp(c, -1.0, 1.0));
    let base = scalar::atan2(uy, ux) - phi;
    let c0 = base + psi;
    let c1 = base - psi;
    let raw_angle = if wrapped_angle_diff(c0, seed_angle) <= wrapped_angle_diff(c1, seed_angle) {
        c0
    } else {
        c1
    };
    let angle = unwrap_near(raw_angle, seed_angle);
    CoilAngleSolution {
        angle,
        length: coil_length(d, angle),
        target,
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod simd4 {
    use super::*;

#[derive(Clone, Copy, Debug, Default)]
#[repr(align(32))]
pub(crate) struct F64x4([Scalar; 4]);

impl F64x4 {
    #[inline(always)]
    const fn splat(v: Scalar) -> Self {
        Self([v, v, v, v])
    }

    #[inline(always)]
    fn abs(self) -> Self {
        Self([
            self.0[0].abs(),
            self.0[1].abs(),
            self.0[2].abs(),
            self.0[3].abs(),
        ])
    }

    #[inline(always)]
    fn sqrt(self) -> Self {
        Self([
            scalar::sqrt(self.0[0]),
            scalar::sqrt(self.0[1]),
            scalar::sqrt(self.0[2]),
            scalar::sqrt(self.0[3]),
        ])
    }
}

impl core::ops::Add for F64x4 {
    type Output = Self;
    #[inline(always)]
    fn add(self, r: Self) -> Self {
        Self([
            self.0[0] + r.0[0],
            self.0[1] + r.0[1],
            self.0[2] + r.0[2],
            self.0[3] + r.0[3],
        ])
    }
}

impl core::ops::Sub for F64x4 {
    type Output = Self;
    #[inline(always)]
    fn sub(self, r: Self) -> Self {
        Self([
            self.0[0] - r.0[0],
            self.0[1] - r.0[1],
            self.0[2] - r.0[2],
            self.0[3] - r.0[3],
        ])
    }
}

impl core::ops::Mul for F64x4 {
    type Output = Self;
    #[inline(always)]
    fn mul(self, r: Self) -> Self {
        Self([
            self.0[0] * r.0[0],
            self.0[1] * r.0[1],
            self.0[2] * r.0[2],
            self.0[3] * r.0[3],
        ])
    }
}

impl core::ops::Div for F64x4 {
    type Output = Self;
    #[inline(always)]
    fn div(self, r: Self) -> Self {
        Self([
            self.0[0] / r.0[0],
            self.0[1] / r.0[1],
            self.0[2] / r.0[2],
            self.0[3] / r.0[3],
        ])
    }
}

impl core::ops::Neg for F64x4 {
    type Output = Self;
    #[inline(always)]
    fn neg(self) -> Self {
        Self([-self.0[0], -self.0[1], -self.0[2], -self.0[3]])
    }
}

#[derive(Clone, Copy, Debug, Default)]
struct Vec3x4 {
    x: F64x4,
    y: F64x4,
    z: F64x4,
}

impl Vec3x4 {
    #[inline(always)]
    const fn splat(v: Vec3) -> Self {
        Self {
            x: F64x4::splat(v.x),
            y: F64x4::splat(v.y),
            z: F64x4::splat(v.z),
        }
    }

    #[inline(always)]
    fn from_vecs(v: [Vec3; 4]) -> Self {
        Self {
            x: F64x4([v[0].x, v[1].x, v[2].x, v[3].x]),
            y: F64x4([v[0].y, v[1].y, v[2].y, v[3].y]),
            z: F64x4([v[0].z, v[1].z, v[2].z, v[3].z]),
        }
    }

    #[inline(always)]
    fn lane(self, i: usize) -> Vec3 {
        Vec3::new(self.x.0[i], self.y.0[i], self.z.0[i])
    }

    #[inline(always)]
    fn add(self, r: Self) -> Self {
        Self {
            x: self.x + r.x,
            y: self.y + r.y,
            z: self.z + r.z,
        }
    }

    #[inline(always)]
    fn sub(self, r: Self) -> Self {
        Self {
            x: self.x - r.x,
            y: self.y - r.y,
            z: self.z - r.z,
        }
    }

    #[inline(always)]
    fn scale(self, s: F64x4) -> Self {
        Self {
            x: self.x * s,
            y: self.y * s,
            z: self.z * s,
        }
    }

    #[inline(always)]
    fn dot(self, r: Self) -> F64x4 {
        self.x * r.x + self.y * r.y + self.z * r.z
    }

    #[inline(always)]
    fn cross(self, r: Self) -> Self {
        Self {
            x: self.y * r.z - self.z * r.y,
            y: self.z * r.x - self.x * r.z,
            z: self.x * r.y - self.y * r.x,
        }
    }
}

#[derive(Clone, Copy, Debug, Default)]
struct Quatx4 {
    w: F64x4,
    x: F64x4,
    y: F64x4,
    z: F64x4,
}

impl Quatx4 {
    #[inline(always)]
    fn from_quats(q: [Quat; 4]) -> Self {
        Self {
            w: F64x4([q[0].w, q[1].w, q[2].w, q[3].w]),
            x: F64x4([q[0].x, q[1].x, q[2].x, q[3].x]),
            y: F64x4([q[0].y, q[1].y, q[2].y, q[3].y]),
            z: F64x4([q[0].z, q[1].z, q[2].z, q[3].z]),
        }
    }

    #[inline(always)]
    fn lane(self, i: usize) -> Quat {
        Quat::new(self.w.0[i], self.x.0[i], self.y.0[i], self.z.0[i])
    }

    #[inline(always)]
    fn mul(self, r: Self) -> Self {
        Self {
            w: self.w * r.w - self.x * r.x - self.y * r.y - self.z * r.z,
            x: self.x * r.w + self.w * r.x + self.y * r.z - self.z * r.y,
            y: self.y * r.w + self.w * r.y + self.z * r.x - self.x * r.z,
            z: self.z * r.w + self.w * r.z + self.x * r.y - self.y * r.x,
        }
    }
}

#[inline(always)]
fn pos_max_4(a: F64x4, b: F64x4) -> F64x4 {
    F64x4([
        if a.0[0] > b.0[0] { a.0[0] } else { b.0[0] },
        if a.0[1] > b.0[1] { a.0[1] } else { b.0[1] },
        if a.0[2] > b.0[2] { a.0[2] } else { b.0[2] },
        if a.0[3] > b.0[3] { a.0[3] } else { b.0[3] },
    ])
}

#[inline(always)]
fn all_finite_non_zero_max_4(ax: F64x4, ay: F64x4) -> Option<F64x4> {
    const INF_BITS: u64 = 0x7ff0_0000_0000_0000;
    let fin = (ax.0[0].to_bits() < INF_BITS)
        & (ax.0[1].to_bits() < INF_BITS)
        & (ax.0[2].to_bits() < INF_BITS)
        & (ax.0[3].to_bits() < INF_BITS)
        & (ay.0[0].to_bits() < INF_BITS)
        & (ay.0[1].to_bits() < INF_BITS)
        & (ay.0[2].to_bits() < INF_BITS)
        & (ay.0[3].to_bits() < INF_BITS);
    if !fin {
        return None;
    }
    let max = pos_max_4(ax, ay);
    if (max.0[0] > 0.0) & (max.0[1] > 0.0) & (max.0[2] > 0.0) & (max.0[3] > 0.0) {
        Some(max)
    } else {
        None
    }
}

#[inline(always)]
fn hypot2_4(x: F64x4, y: F64x4) -> F64x4 {
    let ax = x.abs();
    let ay = y.abs();
    if let Some(max) = all_finite_non_zero_max_4(ax, ay) {
        let a = ax / max;
        let b = ay / max;
        (a * a + b * b).sqrt() * max
    } else {
        F64x4([
            scalar::js_hypot2(x.0[0], y.0[0]),
            scalar::js_hypot2(x.0[1], y.0[1]),
            scalar::js_hypot2(x.0[2], y.0[2]),
            scalar::js_hypot2(x.0[3], y.0[3]),
        ])
    }
}

#[inline(always)]
fn hypot3_4(x: F64x4, y: F64x4, z: F64x4) -> F64x4 {
    const INF_BITS: u64 = 0x7ff0_0000_0000_0000;
    let ax = x.abs();
    let ay = y.abs();
    let az = z.abs();
    let fin = (ax.0[0].to_bits() < INF_BITS)
        & (ax.0[1].to_bits() < INF_BITS)
        & (ax.0[2].to_bits() < INF_BITS)
        & (ax.0[3].to_bits() < INF_BITS)
        & (ay.0[0].to_bits() < INF_BITS)
        & (ay.0[1].to_bits() < INF_BITS)
        & (ay.0[2].to_bits() < INF_BITS)
        & (ay.0[3].to_bits() < INF_BITS)
        & (az.0[0].to_bits() < INF_BITS)
        & (az.0[1].to_bits() < INF_BITS)
        & (az.0[2].to_bits() < INF_BITS)
        & (az.0[3].to_bits() < INF_BITS);
    if fin {
        let max = pos_max_4(pos_max_4(ax, ay), az);
        if (max.0[0] > 0.0) & (max.0[1] > 0.0) & (max.0[2] > 0.0) & (max.0[3] > 0.0) {
            let ratio_a = ax / max;
            let power_a = ratio_a * ratio_a;
            let ratio_b = ay / max;
            let power_b = ratio_b * ratio_b;
            let compensation = (power_a + power_b) - power_a - power_b;
            let ratio_c = az / max;
            let power_c = ratio_c * ratio_c - compensation;
            return (power_a + power_b + power_c).sqrt() * max;
        }
    }
    F64x4([
        scalar::js_hypot3(x.0[0], y.0[0], z.0[0]),
        scalar::js_hypot3(x.0[1], y.0[1], z.0[1]),
        scalar::js_hypot3(x.0[2], y.0[2], z.0[2]),
        scalar::js_hypot3(x.0[3], y.0[3], z.0[3]),
    ])
}

#[inline(always)]
fn hypot4_4(x: F64x4, y: F64x4, z: F64x4, w: F64x4) -> F64x4 {
    const INF_BITS: u64 = 0x7ff0_0000_0000_0000;
    let ax = x.abs();
    let ay = y.abs();
    let az = z.abs();
    let aw = w.abs();
    let fin = (ax.0[0].to_bits() < INF_BITS)
        & (ax.0[1].to_bits() < INF_BITS)
        & (ax.0[2].to_bits() < INF_BITS)
        & (ax.0[3].to_bits() < INF_BITS)
        & (ay.0[0].to_bits() < INF_BITS)
        & (ay.0[1].to_bits() < INF_BITS)
        & (ay.0[2].to_bits() < INF_BITS)
        & (ay.0[3].to_bits() < INF_BITS)
        & (az.0[0].to_bits() < INF_BITS)
        & (az.0[1].to_bits() < INF_BITS)
        & (az.0[2].to_bits() < INF_BITS)
        & (az.0[3].to_bits() < INF_BITS)
        & (aw.0[0].to_bits() < INF_BITS)
        & (aw.0[1].to_bits() < INF_BITS)
        & (aw.0[2].to_bits() < INF_BITS)
        & (aw.0[3].to_bits() < INF_BITS);
    if fin {
        let max = pos_max_4(pos_max_4(pos_max_4(ax, ay), az), aw);
        if (max.0[0] > 0.0) & (max.0[1] > 0.0) & (max.0[2] > 0.0) & (max.0[3] > 0.0) {
            let mut sum = F64x4::splat(0.0);
            let mut compensation = F64x4::splat(0.0);
            for a in [ax, ay, az, aw] {
                let n = a / max;
                let summand = n * n - compensation;
                let preliminary = sum + summand;
                compensation = (preliminary - sum) - summand;
                sum = preliminary;
            }
            return sum.sqrt() * max;
        }
    }
    F64x4([
        scalar::js_hypot4(x.0[0], y.0[0], z.0[0], w.0[0]),
        scalar::js_hypot4(x.0[1], y.0[1], z.0[1], w.0[1]),
        scalar::js_hypot4(x.0[2], y.0[2], z.0[2], w.0[2]),
        scalar::js_hypot4(x.0[3], y.0[3], z.0[3], w.0[3]),
    ])
}

#[inline(always)]
fn sin_cos_small_4(x: F64x4) -> (F64x4, F64x4) {
    let (s0, c0) = scalar::sin_cos(x.0[0]);
    let (s1, c1) = scalar::sin_cos(x.0[1]);
    let (s2, c2) = scalar::sin_cos(x.0[2]);
    let (s3, c3) = scalar::sin_cos(x.0[3]);
    (F64x4([s0, s1, s2, s3]), F64x4([c0, c1, c2, c3]))
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct CornersSoa4 {
    bl_off_l: Vec3x4,
    bu_off_u: Vec3x4,
    c_off_bl: Vec3x4,
    t_off_bl: Vec3x4,
    p_off_bl: Vec3x4,
    line0: Vec3x4,
    axis_l: Vec3x4,
    axis_l_point: Vec3x4,
    axis_u: Vec3x4,
    axis_u_point: Vec3x4,
    rest_quat: Quatx4,
    axle0: Vec3x4,
    d0: F64x4,
    tie0: F64x4,
    push_len0: F64x4,
    tire_radius: F64x4,
    inner_track: Vec3x4,
    pivot: Vec3x4,
    push_arm: Vec3x4,
    damper_arm: Vec3x4,
    damper: Vec3x4,
    push_arm_rho: F64x4,
    push_arm_phi: F64x4,
    front_scale: F64x4,
    front_mask: [bool; 4],
}

impl CornersSoa4 {
    pub(super) fn from_corners(c: &[CornerGeometry; 4]) -> Self {
        let d = [c[0].design, c[1].design, c[2].design, c[3].design];
        Self {
            bl_off_l: Vec3x4::from_vecs([d[0].bl_off_l, d[1].bl_off_l, d[2].bl_off_l, d[3].bl_off_l]),
            bu_off_u: Vec3x4::from_vecs([d[0].bu_off_u, d[1].bu_off_u, d[2].bu_off_u, d[3].bu_off_u]),
            c_off_bl: Vec3x4::from_vecs([d[0].c_off_bl, d[1].c_off_bl, d[2].c_off_bl, d[3].c_off_bl]),
            t_off_bl: Vec3x4::from_vecs([d[0].t_off_bl, d[1].t_off_bl, d[2].t_off_bl, d[3].t_off_bl]),
            p_off_bl: Vec3x4::from_vecs([d[0].p_off_bl, d[1].p_off_bl, d[2].p_off_bl, d[3].p_off_bl]),
            line0: Vec3x4::from_vecs([d[0].line0, d[1].line0, d[2].line0, d[3].line0]),
            axis_l: Vec3x4::from_vecs([d[0].axis_l, d[1].axis_l, d[2].axis_l, d[3].axis_l]),
            axis_l_point: Vec3x4::from_vecs([
                d[0].axis_l_point,
                d[1].axis_l_point,
                d[2].axis_l_point,
                d[3].axis_l_point,
            ]),
            axis_u: Vec3x4::from_vecs([d[0].axis_u, d[1].axis_u, d[2].axis_u, d[3].axis_u]),
            axis_u_point: Vec3x4::from_vecs([
                d[0].axis_u_point,
                d[1].axis_u_point,
                d[2].axis_u_point,
                d[3].axis_u_point,
            ]),
            rest_quat: Quatx4::from_quats([
                d[0].rest_quat,
                d[1].rest_quat,
                d[2].rest_quat,
                d[3].rest_quat,
            ]),
            axle0: Vec3x4::from_vecs([d[0].axle0, d[1].axle0, d[2].axle0, d[3].axle0]),
            d0: F64x4([d[0].d0, d[1].d0, d[2].d0, d[3].d0]),
            tie0: F64x4([d[0].tie0, d[1].tie0, d[2].tie0, d[3].tie0]),
            push_len0: F64x4([d[0].push_len0, d[1].push_len0, d[2].push_len0, d[3].push_len0]),
            tire_radius: F64x4([
                d[0].tire_radius,
                d[1].tire_radius,
                d[2].tire_radius,
                d[3].tire_radius,
            ]),
            inner_track: Vec3x4::from_vecs([
                d[0].inner_track,
                d[1].inner_track,
                d[2].inner_track,
                d[3].inner_track,
            ]),
            pivot: Vec3x4::from_vecs([d[0].pivot, d[1].pivot, d[2].pivot, d[3].pivot]),
            push_arm: Vec3x4::from_vecs([d[0].push_arm, d[1].push_arm, d[2].push_arm, d[3].push_arm]),
            damper_arm: Vec3x4::from_vecs([
                d[0].damper_arm,
                d[1].damper_arm,
                d[2].damper_arm,
                d[3].damper_arm,
            ]),
            damper: Vec3x4::from_vecs([d[0].damper, d[1].damper, d[2].damper, d[3].damper]),
            push_arm_rho: F64x4([
                d[0].push_arm_rho,
                d[1].push_arm_rho,
                d[2].push_arm_rho,
                d[3].push_arm_rho,
            ]),
            push_arm_phi: F64x4([
                d[0].push_arm_phi,
                d[1].push_arm_phi,
                d[2].push_arm_phi,
                d[3].push_arm_phi,
            ]),
            front_scale: F64x4([
                if c[0].front { 1.0 } else { 0.0 },
                if c[1].front { 1.0 } else { 0.0 },
                if c[2].front { 1.0 } else { 0.0 },
                if c[3].front { 1.0 } else { 0.0 },
            ]),
            front_mask: [c[0].front, c[1].front, c[2].front, c[3].front],
        }
    }
}

#[derive(Clone, Copy, Debug, Default)]
struct EvalState4 {
    f0: F64x4,
    f1: F64x4,
    f2: F64x4,
    bl: Vec3x4,
    bu: Vec3x4,
    c: Vec3x4,
    t: Vec3x4,
    p: Vec3x4,
    line: Vec3x4,
    seg_len: F64x4,
    q0: Quatx4,
    qs: Quatx4,
    qu: Quatx4,
    axle: Vec3x4,
    down_projection: F64x4,
}

#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct FastCornerOutput {
    pub seed: CornerSeed,
    pub coil_length: Scalar,
    pub motion_ratio: Scalar,
    pub d_theta_dy: Scalar,
    pub rocker_angle: Scalar,
    pub contact_road: Vec3,
    pub wheel_pos_road: Vec3,
    pub wheel_quat: Quat,
    pub k_x: Scalar,
    pub k_z: Scalar,
    pub k_phi: Scalar,
    pub sin_gamma: Scalar,
    pub k_rack_x: Scalar,
    pub k_rack_z: Scalar,
    #[allow(dead_code)]
    pub k_rack_phi: Scalar,
    #[allow(dead_code)]
    pub d_theta_d_rack: Scalar,
    pub d_l_d_rack: Scalar,
}

#[inline(always)]
fn solve_cramer_4(j: &[[F64x4; 3]; 3], b: [F64x4; 3]) -> Option<[F64x4; 3]> {
    let mut scales = [0.0_f64; 4];
    for (lane, scale_out) in scales.iter_mut().enumerate() {
        let mut s = 0.0_f64;
        for row in j {
            for cell in row {
                let v = cell.0[lane];
                if !v.is_finite() {
                    return None;
                }
                let av = v.abs();
                if av > s {
                    s = av;
                }
            }
        }
        let mut bs = 0.0_f64;
        for bv in &b {
            let v = bv.0[lane];
            if !v.is_finite() {
                return None;
            }
            let av = v.abs();
            if av > bs {
                bs = av;
            }
        }
        if !(1e-50..=1e50).contains(&s) || (bs > 0.0 && !(1e-50..=1e50).contains(&bs)) {
            return None;
        }
        *scale_out = s;
    }
    let (j00, j01, j02) = (j[0][0], j[0][1], j[0][2]);
    let (j10, j11, j12) = (j[1][0], j[1][1], j[1][2]);
    let (j20, j21, j22) = (j[2][0], j[2][1], j[2][2]);
    let c00 = j11 * j22 - j12 * j21;
    let c01 = j10 * j22 - j12 * j20;
    let c02 = j10 * j21 - j11 * j20;
    let det = j00 * c00 - j01 * c01 + j02 * c02;
    for (lane, &d) in det.0.iter().enumerate() {
        let s = scales[lane];
        if !d.is_finite() || d.abs() < 1e-14 * s * s * s {
            return None;
        }
    }
    let inv = F64x4::splat(1.0) / det;
    let x0 = (b[0] * c00 - j01 * (b[1] * j22 - j12 * b[2]) + j02 * (b[1] * j21 - j11 * b[2])) * inv;
    let x1 = (j00 * (b[1] * j22 - j12 * b[2]) - b[0] * c01 + j02 * (j10 * b[2] - b[1] * j20)) * inv;
    let x2 = (j00 * (j11 * b[2] - b[1] * j21) - j01 * (j10 * b[2] - b[1] * j20) + b[0] * c02) * inv;
    for lane in 0..4 {
        if !(x0.0[lane].is_finite() && x1.0[lane].is_finite() && x2.0[lane].is_finite()) {
            return None;
        }
    }
    Some([x0, x1, x2])
}

#[inline(always)]
fn rotate_vec_by_quat_4(qu: Quatx4, v: Vec3x4) -> Vec3x4 {
    let two = F64x4::splat(2.0);
    let t = Vec3x4 {
        x: two * (qu.y * v.z - qu.z * v.y),
        y: two * (qu.z * v.x - qu.x * v.z),
        z: two * (qu.x * v.y - qu.y * v.x),
    };
    let c = Vec3x4 {
        x: qu.y * t.z - qu.z * t.y,
        y: qu.z * t.x - qu.x * t.z,
        z: qu.x * t.y - qu.y * t.x,
    };
    Vec3x4 {
        x: v.x + qu.w * t.x + c.x,
        y: v.y + qu.w * t.y + c.y,
        z: v.z + qu.w * t.z + c.z,
    }
}

#[inline(always)]
fn rotate_and_translate_4(base: Vec3x4, qu: Quatx4, v: Vec3x4) -> Vec3x4 {
    let two = F64x4::splat(2.0);
    let t = Vec3x4 {
        x: two * (qu.y * v.z - qu.z * v.y),
        y: two * (qu.z * v.x - qu.x * v.z),
        z: two * (qu.x * v.y - qu.y * v.x),
    };
    let c = Vec3x4 {
        x: qu.y * t.z - qu.z * t.y,
        y: qu.z * t.x - qu.x * t.z,
        z: qu.x * t.y - qu.y * t.x,
    };
    base.add(v).add(t.scale(qu.w)).add(c)
}

#[allow(clippy::too_many_arguments)]
#[inline(always)]
fn eval_into_4(
    d: &CornersSoa4,
    in_tr: Vec3x4,
    cb: F64x4,
    nb: Vec3x4,
    th_l: F64x4,
    th_u: F64x4,
    spin: F64x4,
    out: &mut EvalState4,
) -> bool {
    let (sl, cl) = sin_cos_small_4(th_l);
    let omc_l = F64x4::splat(1.0) - cl;
    let kl = d.axis_l;
    let vl = d.bl_off_l;
    let dot_l = kl.dot(vl);
    let bl = d
        .axis_l_point
        .add(vl.scale(cl))
        .add(kl.cross(vl).scale(sl))
        .add(kl.scale(dot_l).scale(omc_l));

    let (su, cu) = sin_cos_small_4(th_u);
    let omc_u = F64x4::splat(1.0) - cu;
    let ku = d.axis_u;
    let vu = d.bu_off_u;
    let dot_u = ku.dot(vu);
    let bu = d
        .axis_u_point
        .add(vu.scale(cu))
        .add(ku.cross(vu).scale(su))
        .add(ku.scale(dot_u).scale(omc_u));

    let delta = bu.sub(bl);
    let seg_len = hypot3_4(delta.x, delta.y, delta.z);
    for len in seg_len.0 {
        #[allow(clippy::neg_cmp_op_on_partial_ord)]
        if !(len > 1e-15) {
            return false;
        }
    }
    let inv_seg = F64x4::splat(1.0) / seg_len;
    let line = delta.scale(inv_seg);
    let l0 = d.line0;
    let r = l0.dot(line) + F64x4::splat(1.0);
    for val in r.0 {
        #[allow(clippy::neg_cmp_op_on_partial_ord)]
        if !(val >= 1e-6) {
            return false;
        }
    }
    let mut q0x = l0.y * line.z - l0.z * line.y;
    let mut q0y = l0.z * line.x - l0.x * line.z;
    let mut q0z = l0.x * line.y - l0.y * line.x;
    let mut q0w = r;
    let q0_len = hypot4_4(q0x, q0y, q0z, q0w);
    for len in q0_len.0 {
        #[allow(clippy::neg_cmp_op_on_partial_ord)]
        if !(len > 0.0) {
            return false;
        }
    }
    let inv_q0 = F64x4::splat(1.0) / q0_len;
    q0x = q0x * inv_q0;
    q0y = q0y * inv_q0;
    q0z = q0z * inv_q0;
    q0w = q0w * inv_q0;
    let q0 = Quatx4 {
        w: q0w,
        x: q0x,
        y: q0y,
        z: q0z,
    };
    let half_spin = spin * F64x4::splat(0.5);
    let (s_spin, c_spin) = sin_cos_small_4(half_spin);
    let qs = Quatx4 {
        w: c_spin,
        x: line.x * s_spin,
        y: line.y * s_spin,
        z: line.z * s_spin,
    };
    let qu = qs.mul(q0);
    let c = rotate_and_translate_4(bl, qu, d.c_off_bl);
    let t = rotate_and_translate_4(bl, qu, d.t_off_bl);
    let p = rotate_and_translate_4(bl, qu, d.p_off_bl);
    let axle = rotate_vec_by_quat_4(qu, d.axle0);
    let nb_dot_axle = nb.dot(axle);
    let one_m = F64x4::splat(1.0) - nb_dot_axle * nb_dot_axle;
    let clamped_one_m = F64x4([
        if one_m.0[0] > 0.0 { one_m.0[0] } else { 0.0 },
        if one_m.0[1] > 0.0 { one_m.0[1] } else { 0.0 },
        if one_m.0[2] > 0.0 { one_m.0[2] } else { 0.0 },
        if one_m.0[3] > 0.0 { one_m.0[3] } else { 0.0 },
    ]);
    let down_projection = clamped_one_m.sqrt();
    out.f0 = seg_len - d.d0;
    out.f1 = hypot3_4(t.x - in_tr.x, t.y - in_tr.y, t.z - in_tr.z) - d.tie0;
    out.f2 = nb.dot(c) - d.tire_radius * down_projection - cb;
    out.bl = bl;
    out.bu = bu;
    out.c = c;
    out.t = t;
    out.p = p;
    out.line = line;
    out.seg_len = seg_len;
    out.q0 = q0;
    out.qs = qs;
    out.qu = qu;
    out.axle = axle;
    out.down_projection = down_projection;
    true
}

#[inline(always)]
#[allow(clippy::neg_cmp_op_on_partial_ord, clippy::too_many_arguments)]
fn jacobian_analytic_4(
    d: &CornersSoa4,
    e: &EvalState4,
    in_tr: Vec3x4,
    nb: Vec3x4,
    j_out: &mut [[F64x4; 3]; 3],
    dbl_out: &mut Vec3x4,
    om_l_out: &mut Vec3x4,
    om_u_out: &mut Vec3x4,
    f1v_z_out: &mut F64x4,
) -> bool {
    let seg_len = e.seg_len;
    for len in seg_len.0 {
        if !(len > 1e-12) {
            return false;
        }
    }
    let inv_seg = F64x4::splat(1.0) / seg_len;
    let line = e.line;
    let q0 = e.q0;
    let qs = e.qs;
    let qu = e.qu;
    let l0 = d.line0;
    let nrm = (F64x4::splat(1.0) + l0.dot(line)) / q0.w;
    for lane in 0..4 {
        if q0.w.0[lane].abs() < 1e-12
            || !nrm.0[lane].is_finite()
            || nrm.0[lane].abs() < 1e-12
        {
            return false;
        }
    }
    let inv_nrm = F64x4::splat(1.0) / nrm;
    let r_l = e.bl.sub(d.axis_l_point);
    let dbl = d.axis_l.cross(r_l);
    let r_u = e.bu.sub(d.axis_u_point);
    let dbu = d.axis_u.cross(r_u);
    let l_dot_neg_bl = -line.dot(dbl);
    let dll = Vec3x4 {
        x: (-dbl.x - line.x * l_dot_neg_bl) * inv_seg,
        y: (-dbl.y - line.y * l_dot_neg_bl) * inv_seg,
        z: (-dbl.z - line.z * l_dot_neg_bl) * inv_seg,
    };
    let l_dot_bu = line.dot(dbu);
    let dlu = Vec3x4 {
        x: (dbu.x - line.x * l_dot_bu) * inv_seg,
        y: (dbu.y - line.y * l_dot_bu) * inv_seg,
        z: (dbu.z - line.z * l_dot_bu) * inv_seg,
    };
    let s_spin = line.dot(Vec3x4 {
        x: qs.x,
        y: qs.y,
        z: qs.z,
    });
    let quat_deriv = |dl: Vec3x4| {
        let axd = l0.cross(dl);
        let ad = l0.dot(dl);
        let dq0 = Quatx4 {
            w: (ad - ad * q0.w * inv_nrm) * inv_nrm,
            x: (axd.x - ad * q0.x * inv_nrm) * inv_nrm,
            y: (axd.y - ad * q0.y * inv_nrm) * inv_nrm,
            z: (axd.z - ad * q0.z * inv_nrm) * inv_nrm,
        };
        let ds = dl.scale(s_spin);
        let dqu = Quatx4 {
            w: qs.w * dq0.w
                - qs.x * dq0.x
                - qs.y * dq0.y
                - qs.z * dq0.z
                - (ds.x * q0.x + ds.y * q0.y + ds.z * q0.z),
            x: qs.x * dq0.w + qs.w * dq0.x + qs.y * dq0.z - qs.z * dq0.y
                + (ds.x * q0.w + ds.y * q0.z - ds.z * q0.y),
            y: qs.y * dq0.w + qs.w * dq0.y + qs.z * dq0.x - qs.x * dq0.z
                + (ds.y * q0.w + ds.z * q0.x - ds.x * q0.z),
            z: qs.z * dq0.w + qs.w * dq0.z + qs.x * dq0.y - qs.y * dq0.x
                + (ds.z * q0.w + ds.x * q0.y - ds.y * q0.x),
        };
        let two = F64x4::splat(2.0);
        Vec3x4 {
            x: two * (dqu.x * qu.w - dqu.w * qu.x - dqu.y * qu.z + dqu.z * qu.y),
            y: two * (dqu.y * qu.w - dqu.w * qu.y - dqu.z * qu.x + dqu.x * qu.z),
            z: two * (dqu.z * qu.w - dqu.w * qu.z - dqu.x * qu.y + dqu.y * qu.x),
        }
    };
    let om_l = quat_deriv(dll);
    let om_u = quat_deriv(dlu);
    let om_s = line;
    let tv = e.t.sub(in_tr);
    let t_len = hypot3_4(tv.x, tv.y, tv.z);
    for len in t_len.0 {
        if !(len > 1e-12) {
            return false;
        }
    }
    let f1v = tv.scale(F64x4::splat(1.0) / t_len);
    let t_rel = e.t.sub(e.bl);
    let c_rel = e.c.sub(e.bl);
    let ax = e.axle;
    let down = e.down_projection;
    for val in down.0 {
        if !(val > 1e-9) {
            return false;
        }
    }
    let nb_dot_axle = nb.dot(ax);
    let down_factor = -(d.tire_radius * nb_dot_axle) / down;
    let j00 = -line.dot(dbl);
    let dt_l = om_l.cross(t_rel).add(dbl);
    let dc_l = om_l.cross(c_rel).add(dbl);
    let da_l = om_l.cross(ax);
    let j10 = f1v.dot(dt_l);
    let j20 = nb.dot(dc_l) - down_factor * nb.dot(da_l);
    let j01 = line.dot(dbu);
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

    let rows = [
        [j00, j01, F64x4::splat(0.0)],
        [j10, j11, j12],
        [j20, j21, j22],
    ];
    for row in rows {
        for col in row {
            for val in col.0 {
                if !val.is_finite() {
                    return false;
                }
            }
        }
    }
    *j_out = rows;
    *dbl_out = dbl;
    *om_l_out = om_l;
    *om_u_out = om_u;
    *f1v_z_out = f1v.z;
    true
}

#[allow(clippy::too_many_arguments)]
#[inline(never)]
pub(crate) fn solve_four_corners_fast(
    susp: &SuspensionGeometry,
    body_pos: Vec3,
    body_quat: Quat,
    nb: Vec3,
    rack_shift: Scalar,
    seeds: &[Option<CornerSeed>; 4],
    road_y: &[Scalar; 4],
    out: &mut [FastCornerOutput; 4],
) -> bool {
    let [Some(s0), Some(s1), Some(s2), Some(s3)] = *seeds else {
        return false;
    };
    let d = &susp.soa;
    if d.front_mask != [true, true, false, false] {
        return false;
    }
    if !s0.th_l.is_finite()
        || !s0.th_u.is_finite()
        || !s0.spin.is_finite()
        || !s1.th_l.is_finite()
        || !s1.th_u.is_finite()
        || !s1.spin.is_finite()
        || !s2.th_l.is_finite()
        || !s2.th_u.is_finite()
        || !s2.spin.is_finite()
        || !s3.th_l.is_finite()
        || !s3.th_u.is_finite()
        || !s3.spin.is_finite()
        || !s0.rocker_angle.is_finite()
        || !s1.rocker_angle.is_finite()
        || !s2.rocker_angle.is_finite()
        || !s3.rocker_angle.is_finite()
    {
        return false;
    }

    let in_tr = Vec3x4 {
        x: d.inner_track.x,
        y: d.inner_track.y,
        z: d.inner_track.z + d.front_scale * F64x4::splat(rack_shift),
    };
    let cb = F64x4(*road_y) - F64x4::splat(body_pos.y);
    let nb4 = Vec3x4::splat(nb);
    let mut th_l = F64x4([s0.th_l, s1.th_l, s2.th_l, s3.th_l]);
    let mut th_u = F64x4([s0.th_u, s1.th_u, s2.th_u, s3.th_u]);
    let mut spin = F64x4([s0.spin, s1.spin, s2.spin, s3.spin]);
    let mut e = EvalState4::default();
    let mut jacobian = [[F64x4::default(); 3]; 3];
    let mut dbl = Vec3x4::default();
    let mut om_l = Vec3x4::default();
    let mut om_u = Vec3x4::default();
    let mut f1v_z = F64x4::default();
    let mut active = [true; 4];
    let mut prev_norm = [Scalar::INFINITY; 4];
    let mut all_converged = false;

    for iter in 0..12 {
        if !eval_into_4(d, in_tr, cb, nb4, th_l, th_u, spin, &mut e) {
            return false;
        }
        for (i, is_active) in active.iter_mut().enumerate() {
            if *is_active {
                let norm = scalar::js_max(
                    scalar::js_max(e.f0.0[i].abs(), e.f1.0[i].abs()),
                    e.f2.0[i].abs(),
                );
                if norm < 3e-16 || (norm < 1e-13 && norm >= prev_norm[i]) {
                    *is_active = false;
                }
                prev_norm[i] = norm;
            }
        }
        if !(active[0] | active[1] | active[2] | active[3]) {
            all_converged = true;
            break;
        }
        if iter == 11 {
            return false;
        }
        if !jacobian_analytic_4(
            d,
            &e,
            in_tr,
            nb4,
            &mut jacobian,
            &mut dbl,
            &mut om_l,
            &mut om_u,
            &mut f1v_z,
        ) {
            return false;
        }
        let Some(delta) = solve_cramer_4(&jacobian, [-e.f0, -e.f1, -e.f2]) else {
            return false;
        };
        for (i, &is_active) in active.iter().enumerate() {
            if is_active {
                let scale = scalar::js_max(
                    scalar::js_max(delta[0].0[i].abs(), delta[1].0[i].abs()),
                    delta[2].0[i].abs(),
                );
                let limiter = if scale > 0.25 { 0.25 / scale } else { 1.0 };
                th_l.0[i] += delta[0].0[i] * limiter;
                th_u.0[i] += delta[1].0[i] * limiter;
                spin.0[i] += delta[2].0[i] * limiter;
                if !th_l.0[i].is_finite() || !th_u.0[i].is_finite() || !spin.0[i].is_finite() {
                    return false;
                }
            }
        }
    }
    if !all_converged {
        return false;
    }

    if !jacobian_analytic_4(
        d,
        &e,
        in_tr,
        nb4,
        &mut jacobian,
        &mut dbl,
        &mut om_l,
        &mut om_u,
        &mut f1v_z,
    ) {
        return false;
    }
    let mut dq = [F64x4::default(); 3];
    let mut dq_r = [F64x4::default(); 3];
    for i in 0..4 {
        let jm = Mat3::new([
            [jacobian[0][0].0[i], jacobian[0][1].0[i], jacobian[0][2].0[i]],
            [jacobian[1][0].0[i], jacobian[1][1].0[i], jacobian[1][2].0[i]],
            [jacobian[2][0].0[i], jacobian[2][1].0[i], jacobian[2][2].0[i]],
        ]);
        let Some(s_y) = solve_cramer_refined(&jm, [0.0, 0.0, -1.0]) else {
            return false;
        };
        dq[0].0[i] = s_y[0];
        dq[1].0[i] = s_y[1];
        dq[2].0[i] = s_y[2];
        if d.front_mask[i] {
            let Some(s_r) = solve_cramer_refined(&jm, [0.0, f1v_z.0[i], 0.0]) else {
                return false;
            };
            dq_r[0].0[i] = s_r[0];
            dq_r[1].0[i] = s_r[1];
            dq_r[2].0[i] = s_r[2];
        }
    }

    let wheel_quat = e.qu.mul(d.rest_quat);
    let seed_angles = [
        s0.rocker_angle,
        s1.rocker_angle,
        s2.rocker_angle,
        s3.rocker_angle,
    ];
    let ux = e.p.x - d.pivot.x;
    let uy = e.p.y - d.pivot.y;
    let uz = e.p.z - (d.pivot.z + d.push_arm.z);
    let a = hypot2_4(ux, uy);
    let d2 = d.push_len0 * d.push_len0 - uz * uz;
    let c_val = (d.push_arm_rho * d.push_arm_rho + a * a - d2) / (F64x4::splat(2.0) * d.push_arm_rho * a);
    for i in 0..4 {
        if !(a.0[i] >= 1e-12 && d2.0[i] >= 0.0)
            || !c_val.0[i].is_finite()
            || c_val.0[i].abs() > 1.0 + 1e-12
        {
            return false;
        }
    }
    let mut rocker_angle = F64x4::default();
    let mut sin_r = F64x4::default();
    let mut cos_r = F64x4::default();
    for (i, &seed_angle) in seed_angles.iter().enumerate() {
        let alpha = scalar::atan2(uy.0[i], ux.0[i]);
        let base = alpha - d.push_arm_phi.0[i];
        let psi = scalar::acos(scalar::clamp(c_val.0[i], -1.0, 1.0));
        let c0 = base + psi;
        let c1 = base - psi;
        let use_first =
            wrapped_angle_diff(c0, seed_angle) <= wrapped_angle_diff(c1, seed_angle);
        let angle_init = unwrap_near(if use_first { c0 } else { c1 }, seed_angle);
        let (angle, sr, cr) = polish_rocker_angle(
            d.pivot.lane(i),
            d.push_arm.lane(i),
            d.push_len0.0[i],
            e.p.lane(i),
            angle_init,
        );
        rocker_angle.0[i] = angle;
        sin_r.0[i] = sr;
        cos_r.0[i] = cr;
    }
    let res_rx = d.pivot.x + d.push_arm.x * cos_r - d.push_arm.y * sin_r - e.p.x;
    let res_ry = d.pivot.y + d.push_arm.x * sin_r + d.push_arm.y * cos_r - e.p.y;
    let res_rz = d.pivot.z + d.push_arm.z - e.p.z;
    let residual = (hypot3_4(res_rx, res_ry, res_rz) - d.push_len0).abs();
    for res in residual.0 {
        #[allow(clippy::neg_cmp_op_on_partial_ord)]
        if !(res <= 1e-9) {
            return false;
        }
    }

    let dmp_v = Vec3x4 {
        x: d.pivot.x + d.damper_arm.x * cos_r - d.damper_arm.y * sin_r - d.damper.x,
        y: d.pivot.y + d.damper_arm.x * sin_r + d.damper_arm.y * cos_r - d.damper.y,
        z: d.pivot.z + d.damper_arm.z - d.damper.z,
    };
    let coil_len = hypot3_4(dmp_v.x, dmp_v.y, dmp_v.z);

    let p_rel = e.p.sub(e.bl);
    let e0 = -dq[0];
    let e1 = -dq[1];
    let e2 = -dq[2];
    let phi_b = om_l.scale(e0).add(om_u.scale(e1)).add(e.line.scale(e2));
    let pu_b = dbl.scale(e0).add(phi_b.cross(p_rel));
    let tip = Vec3x4 {
        x: d.pivot.x + d.push_arm.x * cos_r - d.push_arm.y * sin_r,
        y: d.pivot.y + d.push_arm.x * sin_r + d.push_arm.y * cos_r,
        z: d.pivot.z + d.push_arm.z,
    };
    let dtip = Vec3x4 {
        x: -d.push_arm.x * sin_r - d.push_arm.y * cos_r,
        y: d.push_arm.x * cos_r - d.push_arm.y * sin_r,
        z: F64x4::splat(0.0),
    };
    let w = tip.sub(e.p);
    let mut denom = F64x4::default();
    let mut dtheta = F64x4::default();
    for i in 0..4 {
        let (den_hi, den_lo) = dd_dot3([w.x.0[i], w.y.0[i], 0.0], [dtip.x.0[i], dtip.y.0[i], 0.0]);
        let den = den_hi + den_lo;
        if !den.is_finite() || den.abs() < 1e-12 || coil_len.0[i] < 1e-12 {
            return false;
        }
        denom.0[i] = den;
        let (num_hi, num_lo) = dd_dot3(
            [w.x.0[i], w.y.0[i], w.z.0[i]],
            [pu_b.x.0[i], pu_b.y.0[i], pu_b.z.0[i]],
        );
        dtheta.0[i] = -(num_hi + num_lo) / den;
    }
    let ddmp_x = -d.damper_arm.x * sin_r - d.damper_arm.y * cos_r;
    let ddmp_y = d.damper_arm.x * cos_r - d.damper_arm.y * sin_r;
    let dl_dtheta = (dmp_v.x * ddmp_x + dmp_v.y * ddmp_y) / coil_len;
    let ratio = dl_dtheta * dtheta;
    for i in 0..4 {
        if !dtheta.0[i].is_finite()
            || !ratio.0[i].is_finite()
            || !(ratio.0[i] > SUSP_RATIO_MIN && ratio.0[i] < SUSP_RATIO_MAX)
        {
            return false;
        }
    }

    let nb_dot_axle = nb4.dot(e.axle);
    let sin_gamma = -nb_dot_axle;
    let down_raw = Vec3x4 {
        x: -nb4.x + e.axle.x * nb_dot_axle,
        y: -nb4.y + e.axle.y * nb_dot_axle,
        z: -nb4.z + e.axle.z * nb_dot_axle,
    };
    let down_len_sq = down_raw.dot(down_raw);
    for sq in down_len_sq.0 {
        #[allow(clippy::neg_cmp_op_on_partial_ord)]
        if !(sq > 1e-12) {
            return false;
        }
    }
    let down = down_raw.scale(F64x4::splat(1.0) / down_len_sq.sqrt());
    let r_cp = down.scale(d.tire_radius);
    let wb = e.c;
    let cb_pos = wb.add(r_cp);
    let body_q4 = Quatx4::from_quats([body_quat, body_quat, body_quat, body_quat]);
    let body_p4 = Vec3x4::splat(body_pos);
    let wr = rotate_and_translate_4(body_p4, body_q4, wb);
    let cr = rotate_and_translate_4(body_p4, body_q4, cb_pos);

    let c_rel = e.c.sub(e.bl);
    let c_b = dbl.scale(e0).add(phi_b.cross(c_rel));
    let k_phi = phi_b.dot(e.axle);
    let phi_perp_b = phi_b.sub(e.axle.scale(k_phi));
    let p_bear_b = c_b.add(phi_perp_b.cross(r_cp));
    let p_bear_r = rotate_vec_by_quat_4(body_q4, p_bear_b);

    let phi_rb = om_l
        .scale(dq_r[0])
        .add(om_u.scale(dq_r[1]))
        .add(e.line.scale(dq_r[2]));
    let c_rb = dbl.scale(dq_r[0]).add(phi_rb.cross(c_rel));
    let k_rack_phi = phi_rb.dot(e.axle);
    let phi_r_perp_b = phi_rb.sub(e.axle.scale(k_rack_phi));
    let p_rack_b = c_rb.add(phi_r_perp_b.cross(r_cp));
    let p_rack_r = rotate_vec_by_quat_4(body_q4, p_rack_b);
    let dp_r = dbl.scale(dq_r[0]).add(phi_rb.cross(p_rel));
    let mut d_theta_d_rack = F64x4::default();
    for i in 0..4 {
        if d.front_mask[i] {
            let (nr_hi, nr_lo) = dd_dot3(
                [w.x.0[i], w.y.0[i], w.z.0[i]],
                [dp_r.x.0[i], dp_r.y.0[i], dp_r.z.0[i]],
            );
            d_theta_d_rack.0[i] = (nr_hi + nr_lo) / denom.0[i];
        }
    }
    let d_l_d_rack = dl_dtheta * d_theta_d_rack;

    for i in 0..4 {
        if !p_bear_r.x.0[i].is_finite()
            || !p_bear_r.z.0[i].is_finite()
            || !k_phi.0[i].is_finite()
            || (d.front_mask[i]
                && (!p_rack_r.x.0[i].is_finite()
                    || !p_rack_r.z.0[i].is_finite()
                    || !k_rack_phi.0[i].is_finite()
                    || !d_theta_d_rack.0[i].is_finite()
                    || !d_l_d_rack.0[i].is_finite()))
        {
            return false;
        }
    }

    for (i, slot) in out.iter_mut().enumerate() {
        let is_front = d.front_mask[i];
        *slot = FastCornerOutput {
            seed: CornerSeed {
                th_l: th_l.0[i],
                th_u: th_u.0[i],
                spin: spin.0[i],
                rocker_angle: rocker_angle.0[i],
            },
            coil_length: coil_len.0[i],
            motion_ratio: ratio.0[i],
            d_theta_dy: dtheta.0[i],
            rocker_angle: rocker_angle.0[i],
            contact_road: cr.lane(i),
            wheel_pos_road: wr.lane(i),
            wheel_quat: wheel_quat.lane(i),
            k_x: p_bear_r.x.0[i],
            k_z: p_bear_r.z.0[i],
            k_phi: k_phi.0[i],
            sin_gamma: sin_gamma.0[i],
            k_rack_x: if is_front { p_rack_r.x.0[i] } else { 0.0 },
            k_rack_z: if is_front { p_rack_r.z.0[i] } else { 0.0 },
            k_rack_phi: if is_front { k_rack_phi.0[i] } else { 0.0 },
            d_theta_d_rack: if is_front { d_theta_d_rack.0[i] } else { 0.0 },
            d_l_d_rack: if is_front { d_l_d_rack.0[i] } else { 0.0 },
        };
    }
    true
}
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) use simd4::{solve_four_corners_fast, CornersSoa4, FastCornerOutput};

#[cfg(test)]
mod r1_2_tests {
    use super::*;
    use crate::{config::PhysicsInputV1, static_solver::compute_static};

    fn reference() -> crate::static_solver::StaticReference {
        compute_static(&PhysicsInputV1::default())
    }

    #[test]
    fn rack_calibration_matches_js_cold_warm_and_saturation() {
        let model = reference();
        let corners = &model.suspension.corners;
        let cases: [(Scalar, Scalar, Scalar); 5] = [
            (0.0, 0.0, 0.0),
            (18.0, 0.03248845893124905, 0.03248845893124905),
            (-18.0, -0.03248845893124905, -0.03248845893124905),
            (5.0, 0.0091643812637608, 0.0091643812637608),
            (40.0, 0.060, 0.060),
        ];
        for (degrees, expected_cold, expected_warm) in cases {
            let target = degrees * DEG;
            let cold = rack_for_steer(corners, Vec3::zero(), Quat::identity(), target, None, None);
            let warm = rack_for_steer(
                corners,
                Vec3::zero(),
                Quat::identity(),
                target,
                Some(0.0),
                None,
            );
            assert!((cold - expected_cold).abs() < 1e-5, "cold {degrees}: {cold} vs {expected_cold}");
            assert!((warm - expected_warm).abs() < 1e-5, "warm {degrees}: {warm} vs {expected_warm}");
            assert!((cold - warm).abs() < 1e-9, "cold vs warm {degrees}: {cold} vs {warm}");
        }
        assert_eq!(
            rack_for_steer(
                corners,
                Vec3::zero(),
                Quat::identity(),
                Scalar::NAN,
                None,
                None
            ),
            0.0,
        );
    }

    #[test]
    fn ratio_filter_matches_js_first_acceptance_ranges_and_history() {
        let mut first = InstantRatioFilter::new();
        let accepted = first.evaluate(0, Some(1.0), 1.0);
        assert!(accepted.ok);
        assert_eq!(accepted.ratio, 1.0);
        assert_eq!(first.previous(0), Some(1.0));

        let mut history = InstantRatioFilter::new();
        assert!(history.evaluate(0, Some(2.3), 1.0).ok);
        let rejected = history.evaluate(0, Some(1.0), 1.0);
        assert!(!rejected.ok);
        assert_eq!(rejected.ratio, 2.3);
        assert_eq!(history.previous(0), Some(2.3));
        let continuous = history.evaluate(0, Some(2.4), 1.0);
        assert!(continuous.ok);
        assert_eq!(continuous.ratio, 2.4);
        assert_eq!(history.previous(0), Some(2.4));

        let mut lower = InstantRatioFilter::new();
        let lower_edge = lower.evaluate(0, Some(0.3), 1.0);
        assert!(!lower_edge.ok);
        assert_eq!(lower_edge.ratio, 1.0);
        assert_eq!(lower.previous(0), None);
        assert!(lower.evaluate(0, Some(0.300_000_000_000_000_04), 1.0).ok);

        let mut upper = InstantRatioFilter::new();
        let upper_edge = upper.evaluate(0, Some(1.5), 0.5);
        assert!(!upper_edge.ok);
        assert_eq!(upper_edge.ratio, 0.5);
        assert_eq!(upper.previous(0), None);
        assert!(upper.evaluate(0, Some(1.499_999_999_999_999_8), 0.5).ok);

        let mut invalid = InstantRatioFilter::new();
        assert!(!invalid.evaluate(0, Some(SUSP_INSTANT_RATIO_MIN), 1.0).ok);
        assert!(!invalid.evaluate(0, Some(SUSP_RATIO_MAX), 1.0).ok);
        assert!(!invalid.evaluate(0, Some(Scalar::INFINITY), 1.0).ok);
        assert!(!invalid.evaluate(0, None, 1.0).ok);
        assert_eq!(invalid.previous(0), None);
    }

    #[test]
    fn ratio_can_be_omitted_without_disabling_frame_and_rocker() {
        let model = reference();
        let corner = &model.suspension.corners[0];
        let body = Vec3::new(0.0, model.design_pose.heave, 0.0);
        let with = solve_corner(corner, body, Quat::identity(), 0.0, None, true, 0.0);
        let without = solve_corner(corner, body, Quat::identity(), 0.0, None, false, 0.0);
        assert!(with.ok && with.motion_ratio.is_some() && with.d_theta_dy.is_some());
        assert!(without.ok);
        assert!(!without.motion_ratio_ok);
        assert_eq!(without.motion_ratio, None);
        assert_eq!(without.d_theta_dy, None);
        assert_eq!(without.rocker_angle.to_bits(), with.rocker_angle.to_bits());
    }

    #[test]
    fn rocker_closed_form_selects_both_branches_and_unwraps_two_pi() {
        let model = reference();
        let corner = &model.suspension.corners[0];
        let base = solve_corner(
            corner,
            Vec3::new(0.0, model.design_pose.heave, 0.0),
            Quat::identity(),
            0.0,
            None,
            true,
            0.0,
        );
        let angle = base.rocker_angle;
        let push = base.push_point;
        let wrapped = rocker_angle_scalar(corner, push, Some(angle + 2.0 * scalar::PI));
        assert!(
            wrapped.feasible,
            "wrapped={wrapped:?} angle={angle} push={push:?}"
        );
        assert!(wrapped.residual < 1e-12, "wrapped={wrapped:?}");
        assert!((wrapped.angle - angle - 2.0 * scalar::PI).abs() < 1e-12);
        assert_ne!(wrapped.branch, 0);

        let d = &corner.design;
        let ux = push.x - d.pivot.x;
        let uy = push.y - d.pivot.y;
        let uz = push.z - (d.pivot.z + d.push_arm.z);
        let a = scalar::js_hypot2(ux, uy);
        let d2 = d.push_len0 * d.push_len0 - uz * uz;
        let c = (d.push_arm_rho * d.push_arm_rho + a * a - d2) / (2.0 * d.push_arm_rho * a);
        let psi = scalar::acos(scalar::clamp(c, -1.0, 1.0));
        let base_angle = scalar::atan2(uy, ux) - d.push_arm_phi;
        let plus = rocker_angle_scalar(corner, push, Some(base_angle + psi));
        let minus = rocker_angle_scalar(corner, push, Some(base_angle - psi));
        assert!(plus.feasible && minus.feasible);
        assert!((plus.angle - minus.angle).abs() > 0.05);
        assert_ne!(plus.branch, minus.branch);
        assert_eq!(unwrap_near(angle + 2.0 * scalar::PI, angle), angle);
        assert!((unwrap_near(angle + 3.0 * scalar::PI, angle) - angle - scalar::PI).abs() < 1e-12);

        let coil_angle = angle + 0.08;
        let target_length = coil_length(&corner.design, coil_angle);
        let inverse =
            rocker_angle_for_coil(corner, target_length, Some(coil_angle + 2.0 * scalar::PI));
        assert!((inverse.angle - coil_angle - 2.0 * scalar::PI).abs() < 1e-12);
        assert!((inverse.length - target_length).abs() < 1e-12);
        assert!(rocker_angle_for_coil(corner, Scalar::NAN, None)
            .length
            .is_finite());
    }

    #[test]
    fn unreachable_solution_uses_road_projection_fallback() {
        let model = reference();
        let corner = &model.suspension.corners[0];
        let mut fallback = None;
        for index in -20..=20 {
            let solved = solve_corner(
                corner,
                Vec3::new(0.0, index as Scalar * 0.02, 0.0),
                Quat::identity(),
                0.0,
                None,
                true,
                0.0,
            );
            if !solved.ok && solved.contact_road.y.is_finite() {
                fallback = Some(solved);
                break;
            }
        }
        let solved = fallback.expect("directed sweep reaches an infeasible corner");
        assert!(solved.contact_road.y.abs() < 1e-15);
        assert_eq!(solved.motion_ratio, None);
        assert_eq!(solved.d_theta_dy, None);
        assert!(solved.wheel_pos_road.y.is_finite());
    }

    #[test]
    fn virtual_work_torque_covers_mechanism_fallback_and_arb() {
        let normal =
            torsion_virtual_work_torque(Some(1000.0), Some(0.2), 0.1, 0.15, 0.0, 0.0, 10.0);
        assert_eq!(normal.total, -100.0);
        assert_eq!(normal.delta, -1000.0 * (0.2_f64 - 0.15_f64));
        let fallback = torsion_virtual_work_torque(None, None, 0.0, 0.0, 1000.0, 400.0, 10.0);
        assert_eq!(fallback.total, 100.0);
        assert_eq!(fallback.delta, 60.0);
        assert_eq!(
            torsion_virtual_work_torque(Some(1000.0), Some(1e-16), 0.0, 0.0, 0.0, 0.0, 10.0,).total,
            0.0
        );

        let left = TorsionSlopeInput {
            solved_ok: true,
            solved: Some(-9.8),
            design: Some(9.0),
        };
        let right = TorsionSlopeInput {
            solved_ok: false,
            solved: Some(8.0),
            design: Some(9.7),
        };
        let torque = arb_virtual_work_torque(
            50_000.0,
            500.0,
            0.105,
            Some(Vec3::new(-0.034, 0.020, 0.0)),
            0.039446,
            left,
            right,
            9.6961,
        );
        let expected = (500.0 * 0.105) / (9.7 * scalar::js_hypot2(-0.034, 0.020));
        assert!(torque.is_finite() && torque > 0.0);
        assert_eq!(torque.to_bits(), expected.to_bits());
        let asym_l = TorsionSlopeInput {
            solved_ok: true,
            solved: Some(10.5),
            design: Some(9.7),
        };
        let asym_r = TorsionSlopeInput {
            solved_ok: true,
            solved: Some(8.8),
            design: Some(9.7),
        };
        let t_a = arb_virtual_work_torque(
            50_000.0,
            500.0 * 8.8,
            0.105,
            Some(Vec3::new(-0.034, 0.020, 0.0)),
            0.039446,
            asym_l,
            asym_r,
            9.6961,
        );
        let t_b = arb_virtual_work_torque(
            50_000.0,
            -500.0 * 10.5,
            0.105,
            Some(Vec3::new(-0.034, 0.020, 0.0)),
            0.039446,
            asym_r,
            asym_l,
            9.6961,
        );
        assert!((t_a + t_b).abs() < 1e-12);
        assert_eq!(
            arb_virtual_work_torque(0.0, 500.0, 0.105, None, 0.039446, left, right, 9.6961),
            0.0
        );
        assert_eq!(
            arb_virtual_work_torque(50_000.0, 1e-7, 0.105, None, 0.039446, left, right, 9.6961),
            0.0
        );
    }

    #[test]
    fn garage_sweep_uses_road_height_and_only_fl_rl() {
        let model = reference();
        let samples: std::vec::Vec<_> =
            kinematics_sweep(&model.suspension.corners, 30.0, 12).collect();
        assert_eq!(samples.len(), 26);
        assert!(samples[..13].iter().all(|sample| sample.corner == 0));
        assert!(samples[13..].iter().all(|sample| sample.corner == 2));
        assert_eq!(samples[0].bump_mm, -30.0);
        assert_eq!(samples[0].solution.road_y, -0.03);
        assert_eq!(samples[12].bump_mm, 30.0);
        assert_eq!(samples[12].solution.road_y, 0.03);
        assert!(samples
            .iter()
            .all(|sample| sample.camber_delta_deg.is_finite()));
        assert!(samples
            .iter()
            .all(|sample| sample.bump_steer_deg.is_finite()));
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn four_corner_simd_fast_path_is_bitwise_identical_to_scalar_solve_corner() {
        let model = reference();
        let base_body = Vec3::new(0.0, model.design_pose.heave, 0.0);
        let mut warm = [None; 4];
        for (i, c) in model.suspension.corners.iter().enumerate() {
            warm[i] = Some(
                solve_corner(c, base_body, Quat::identity(), 0.0, None, true, 0.0).seed,
            );
        }
        let mut checked = 0;
        for step in 0..256 {
            let phase = step as Scalar * 0.097;
            let body = Vec3::new(
                0.0,
                model.design_pose.heave + 0.008 * scalar::sin(phase),
                0.0,
            );
            let q = crate::dynamics::quat_mul(
                Quat::from_axis_angle(Vec3::new(1.0, 0.0, 0.0), 0.018 * scalar::cos(phase * 0.7)),
                Quat::from_axis_angle(Vec3::new(0.0, 0.0, 1.0), 0.012 * scalar::sin(phase * 1.1)),
            );
            let rack = 0.025 * scalar::sin(phase * 0.5);
            let road_y = [
                0.006 * scalar::sin(phase),
                -0.005 * scalar::cos(phase),
                0.004 * scalar::sin(phase * 1.3),
                -0.003 * scalar::cos(phase * 0.9),
            ];
            let nb = body_normal(q);
            let mut fast = [FastCornerOutput::default(); 4];
            let ok = solve_four_corners_fast(
                &model.suspension,
                body,
                q,
                nb,
                rack,
                &warm,
                &road_y,
                &mut fast,
            );
            if !ok {
                continue;
            }
            checked += 1;
            for i in 0..4 {
                let s = solve_corner(&model.suspension.corners[i], body, q, rack, warm[i], true, road_y[i]);
                assert!(s.ok);
                assert_eq!(fast[i].seed.th_l.to_bits(), s.seed.th_l.to_bits());
                assert_eq!(fast[i].seed.th_u.to_bits(), s.seed.th_u.to_bits());
                assert_eq!(fast[i].seed.spin.to_bits(), s.seed.spin.to_bits());
                assert_eq!(fast[i].seed.rocker_angle.to_bits(), s.seed.rocker_angle.to_bits());
                assert_eq!(fast[i].coil_length.to_bits(), s.coil_length.to_bits());
                assert_eq!(fast[i].motion_ratio.to_bits(), s.motion_ratio.unwrap().to_bits());
                assert_eq!(fast[i].d_theta_dy.to_bits(), s.d_theta_dy.unwrap().to_bits());
                assert_eq!(fast[i].rocker_angle.to_bits(), s.rocker_angle.to_bits());
                assert_eq!(fast[i].contact_road.x.to_bits(), s.contact_road.x.to_bits());
                assert_eq!(fast[i].contact_road.y.to_bits(), s.contact_road.y.to_bits());
                assert_eq!(fast[i].contact_road.z.to_bits(), s.contact_road.z.to_bits());
                assert_eq!(fast[i].wheel_pos_road.x.to_bits(), s.wheel_pos_road.x.to_bits());
                assert_eq!(fast[i].wheel_pos_road.y.to_bits(), s.wheel_pos_road.y.to_bits());
                assert_eq!(fast[i].wheel_pos_road.z.to_bits(), s.wheel_pos_road.z.to_bits());
                assert_eq!(fast[i].wheel_quat.w.to_bits(), s.wheel_quat.w.to_bits());
                assert_eq!(fast[i].wheel_quat.x.to_bits(), s.wheel_quat.x.to_bits());
                assert_eq!(fast[i].wheel_quat.y.to_bits(), s.wheel_quat.y.to_bits());
                assert_eq!(fast[i].wheel_quat.z.to_bits(), s.wheel_quat.z.to_bits());
                assert_eq!(fast[i].k_x.to_bits(), s.k_x.to_bits());
                assert_eq!(fast[i].k_z.to_bits(), s.k_z.to_bits());
                assert_eq!(fast[i].k_phi.to_bits(), s.k_phi.to_bits());
                assert_eq!(fast[i].sin_gamma.to_bits(), s.sin_gamma.to_bits());
                assert_eq!(fast[i].k_rack_x.to_bits(), s.k_rack_x.to_bits());
                assert_eq!(fast[i].k_rack_z.to_bits(), s.k_rack_z.to_bits());
                assert_eq!(fast[i].k_rack_phi.to_bits(), s.k_rack_phi.to_bits());
                assert_eq!(fast[i].d_theta_d_rack.to_bits(), s.d_theta_d_rack.to_bits());
                assert_eq!(fast[i].d_l_d_rack.to_bits(), s.d_l_d_rack.to_bits());
                warm[i] = Some(fast[i].seed);
            }
        }
        assert!(checked >= 200, "expected >= 200 converged poses, got {checked}");
    }

    #[test]
    fn camber_shim_preserves_arm_lengths_tie_closure_and_rod_mount() {
        let base_v = VehicleSpecV1::f1_2026_default();
        let base_s = SetupV1::f1_2026_default();
        let (base_susp, _) = suspension_build_from_spec(&base_v, &base_s).expect("base build");

        let mut shimmed_s = base_s;
        shimmed_s.camber_shim_deg_f = -2.5;
        shimmed_s.camber_shim_deg_r = 1.5;
        let (susp, derived) = suspension_build_from_spec(&base_v, &shimmed_s).expect("shimmed build");

        for i in 0..4 {
            let c = &susp.corners[i];
            let axle = if c.front {
                &base_v.front_suspension
            } else {
                &base_v.rear_suspension
            };
            let pose = if c.front {
                &derived.front_pose
            } else {
                &derived.rear_pose
            };
            let bl0 = c.design.axis_l_point.add(c.design.bl_off_l);
            let bu0 = c.design.axis_u_point.add(c.design.bu_off_u);
            let t0 = bl0.add(c.design.t_off_bl);
            let p0 = bl0.add(c.design.p_off_bl);
            assert!((bl0.distance_to(c.anchors.lower_front) - axle.lower_front_len).abs() < 1e-11);
            assert!((bl0.distance_to(c.anchors.lower_rear) - axle.lower_rear_len).abs() < 1e-11);
            assert!((bu0.distance_to(c.anchors.upper_front) - axle.upper_front_len).abs() < 1e-11);
            assert!((bu0.distance_to(c.anchors.upper_rear) - axle.upper_rear_len).abs() < 1e-11);
            assert!((t0.distance_to(c.anchors.track) - c.design.tie0).abs() < 1e-11);
            let expected_p0 = Vec3::new(
                pose.rod_outer_mount_chassis.x,
                pose.rod_outer_mount_chassis.y,
                c.z_sign * pose.rod_outer_mount_chassis.z,
            );
            assert!(p0.distance_to(expected_p0) < 1e-11);
            let ev0 = eval_into(c, Vec3::zero(), Quat::identity(), 0.0, 0.0, 0.0, 0.0, 0.0);
            assert!(ev0.f0.abs() < 1e-12);
            assert!(ev0.f1.abs() < 1e-12);
            assert!(ev0.f2.abs() < 1e-12);
            assert!((wheel_steer(c.rest_quat) - wheel_steer(base_susp.corners[i].rest_quat)).abs() < 1e-3);
        }
        assert!((susp.corners[0].static_camber_rad - base_susp.corners[0].static_camber_rad - (-2.5 * DEG)).abs() < 0.05 * DEG);
        assert!((susp.corners[2].static_camber_rad - base_susp.corners[2].static_camber_rad - (1.5 * DEG)).abs() < 0.05 * DEG);
    }

    #[test]
    fn all_four_actuation_modes_have_positive_motion_ratio_and_feasible_travel() {
        let base = PhysicsInputV1::default();
        let modes = [
            (ActuationMode::Pushrod, ActuationMode::Pullrod, false),
            (ActuationMode::Pullrod, ActuationMode::Pullrod, false),
            (ActuationMode::Pushrod, ActuationMode::Pushrod, false),
            (ActuationMode::Pullrod, ActuationMode::Pushrod, false),
            (ActuationMode::Pullrod, ActuationMode::Pushrod, true),
        ];
        for (front_mode, rear_mode, flip_mounts) in modes {
            let mut input = base.clone();
            input.vehicle.front_suspension.cartridge.actuation_mode = front_mode;
            input.vehicle.rear_suspension.cartridge.actuation_mode = rear_mode;
            if flip_mounts {
                input.vehicle.front_suspension.cartridge.box_y = 0.22;
                input.vehicle.front_suspension.rod_outer_mount[1] = 0.175;
                let fp = derive_axle_assembly_pose(
                    &input.vehicle.front_suspension,
                    input.vehicle.wheel_radius,
                    0.0,
                    0.0,
                )
                .expect("front pose");
                let ft = inboard_cartridge_template(true, front_mode);
                let fpiv = Vec3::new(
                    input.vehicle.front_suspension.cartridge.box_x + ft.push_arm[0],
                    input.vehicle.front_suspension.cartridge.box_y + ft.push_arm[1],
                    input.vehicle.front_suspension.cartridge.box_z + ft.push_arm[2],
                );
                input.vehicle.front_suspension.rod_length =
                    fpiv.distance_to(fp.rod_outer_mount_chassis);

                input.vehicle.rear_suspension.cartridge.box_y = 0.425;
                input.vehicle.rear_suspension.rod_outer_mount[1] = -0.212;
                let rp = derive_axle_assembly_pose(
                    &input.vehicle.rear_suspension,
                    input.vehicle.wheel_radius,
                    0.0,
                    0.0,
                )
                .expect("rear pose");
                let rt = inboard_cartridge_template(false, rear_mode);
                let rpiv = Vec3::new(
                    input.vehicle.rear_suspension.cartridge.box_x + rt.push_arm[0],
                    input.vehicle.rear_suspension.cartridge.box_y + rt.push_arm[1],
                    input.vehicle.rear_suspension.cartridge.box_z + rt.push_arm[2],
                );
                input.vehicle.rear_suspension.rod_length =
                    rpiv.distance_to(rp.rod_outer_mount_chassis);
            }
            let (susp, _) =
                suspension_build_from_spec(&input.vehicle, &input.setup).expect("build spec");
            for &h in &[-0.045, -0.022, 0.0, 0.022, 0.045] {
                for corner in &susp.corners {
                    let sol = solve_corner(
                        corner,
                        Vec3::new(0.0, h, 0.0),
                        Quat::identity(),
                        0.0,
                        None,
                        true,
                        0.0,
                    );
                    assert!(
                        sol.ok && sol.motion_ratio_ok,
                        "mode=({front_mode:?},{rear_mode:?},flip={flip_mounts}) corner={} h={h} mr={:?}",
                        corner.index,
                        sol.motion_ratio
                    );
                    let mr = sol.motion_ratio.unwrap();
                    assert!(mr > SUSP_RATIO_MIN && mr < SUSP_RATIO_MAX);
                }
            }
            let (feasible, viols) = crate::feasibility::evaluate_feasibility_only(&input);
            assert!(
                feasible,
                "mode=({front_mode:?},{rear_mode:?},flip={flip_mounts}) violations={viols:?}"
            );
        }
    }

    #[test]
    fn suspension_build_from_spec_and_rocker_angle_handle_degeneracy_explicitly() {
        let v = VehicleSpecV1::f1_2026_default();
        let s = SetupV1::f1_2026_default();
        let (susp, derived) = suspension_build_from_spec(&v, &s).expect("valid default build");
        assert!((derived.wheelbase - 3.40).abs() < 1e-4);
        assert!((derived.track_front - 1.60).abs() < 1e-4);
        assert!(susp.corners[0].static_camber_rad < 0.0 && susp.corners[1].static_camber_rad < 0.0);

        assert!(solve_nominal_rocker_angle(Vec3::zero(), Vec3::zero(), Vec3::new(1.0, 0.0, 0.0), 1.0).is_none());
        assert!(solve_nominal_rocker_angle(Vec3::zero(), Vec3::new(0.02, 0.0, 0.0), Vec3::new(1.0, 0.0, 0.0), 0.1).is_none());
        assert!(solve_nominal_rocker_angle(Vec3::zero(), Vec3::new(0.02, 0.0, 0.0), Vec3::new(1.0, 0.0, 0.0), 0.0).is_none());

        let mut bad_rod = v;
        bad_rod.front_suspension.rod_length = 0.2;
        assert!(suspension_build_from_spec(&bad_rod, &s).is_none());

        let mut bad_wb = v;
        bad_wb.front_suspension.lower_front_len = 0.05;
        assert!(suspension_build_from_spec(&bad_wb, &s).is_none());
    }

    #[test]
    fn rack_calibration_respects_road_height_and_reports_saturation() {
        let model = reference();
        let corners = &model.suspension.corners;
        let flat = rack_for_steer_on_road(
            corners,
            Vec3::zero(),
            Quat::identity(),
            0.12,
            None,
            None,
            [0.0, 0.0],
        );
        let bumpy = rack_for_steer_on_road(
            corners,
            Vec3::zero(),
            Quat::identity(),
            0.12,
            None,
            None,
            [0.035, -0.025],
        );
        assert!(!flat.saturated);
        assert!((flat.shift - bumpy.shift).abs() > 1e-6);

        let sat = rack_for_steer_on_road(
            corners,
            Vec3::zero(),
            Quat::identity(),
            0.9,
            None,
            None,
            [0.0, 0.0],
        );
        assert!(sat.saturated);
        assert!(sat.achieved_rad.abs() < 0.9);
    }

    #[test]
    fn stage2b_kinematics_robustness_and_tilted_disc_heading() {
        let q_camber = Quat::from_axis_angle(Vec3::new(1.0, 0.0, 0.0), -3.5 * DEG);
        let q_pitch = Quat::from_axis_angle(Vec3::new(0.0, 0.0, 1.0), 10.0 * DEG);
        let q_yaw = Quat::from_axis_angle(Vec3::new(0.0, 1.0, 0.0), 7.5 * DEG);
        let q_disc = q_yaw.multiply(q_camber).multiply(q_pitch);
        assert!((wheel_steer(q_disc) - 7.5 * DEG).abs() < 1e-14);

        let wrapped = unwrap_near(1e18, 0.0);
        assert!(wrapped.is_finite() && wrapped.abs() <= scalar::PI + 1e-12);
        let wdiff = wrapped_angle_diff(1e18, -1e18);
        assert!(wdiff.is_finite() && wdiff <= scalar::PI + 1e-12);
        assert!(unwrap_near(Scalar::INFINITY, 0.0).is_nan());

        let v = VehicleSpecV1::f1_2026_default();
        assert!(derive_axle_assembly_pose(&v.front_suspension, v.wheel_radius, 0.0, Scalar::NAN).is_none());
        assert!(derive_axle_assembly_pose(&v.front_suspension, v.wheel_radius, 0.0, Scalar::INFINITY).is_none());

        let model = reference();
        let corner = &model.suspension.corners[0];
        let inf_seed = CornerSeed {
            th_l: Scalar::INFINITY,
            th_u: Scalar::NEG_INFINITY,
            spin: Scalar::INFINITY,
            rocker_angle: Scalar::NAN,
        };
        let sol = solve_corner(
            corner,
            Vec3::new(0.0, model.design_pose.heave, 0.0),
            Quat::identity(),
            0.0,
            Some(inf_seed),
            true,
            0.0,
        );
        assert!(sol.ok && sol.motion_ratio.is_some());

        let mut short_damper = *corner;
        short_damper.design.damper = Vec3::new(
            short_damper.design.pivot.x + 0.02,
            short_damper.design.pivot.y,
            short_damper.design.pivot.z + short_damper.design.damper_arm.z + 0.03,
        );
        let expected_min = scalar::js_hypot2(0.03, (0.02 - short_damper.design.damper_arm_rho).abs());
        let coil_sol = rocker_angle_for_coil(&short_damper, 0.0, None);
        assert!((coil_sol.target - expected_min).abs() < 1e-12);
        assert!((coil_sol.length - expected_min).abs() < 1e-12);

        let mut low_ratio_corner = *corner;
        low_ratio_corner.design.damper_arm = low_ratio_corner.design.damper_arm.scale(0.05);
        low_ratio_corner.design.damper_arm_rho *= 0.05;
        let low_mr_sol = solve_corner(
            &low_ratio_corner,
            Vec3::new(0.0, model.design_pose.heave, 0.0),
            Quat::identity(),
            0.0,
            None,
            true,
            0.0,
        );
        assert!(low_mr_sol.converged && low_mr_sol.rocker.feasible);
        assert!(!low_mr_sol.motion_ratio_ok && !low_mr_sol.ok);
        assert!(low_mr_sol.motion_ratio.is_some_and(|mr| mr > 0.0 && mr < SUSP_RATIO_MIN));
        assert!(low_mr_sol.k_z.abs() > 1e-4);

        let sweep_sample = kinematics_sweep(&model.suspension.corners, 30.0, 2)
            .next()
            .expect("sweep sample");
        let fl = &model.suspension.corners[0];
        let expected_bump_steer =
            (wheel_steer(sweep_sample.solution.wheel_quat) - wheel_steer(fl.design.rest_quat))
                * RAD
                * fl.z_sign;
        assert!((sweep_sample.bump_steer_deg - expected_bump_steer).abs() < 1e-15);

        let mut front_steer_v = v;
        front_steer_v.front_suspension.tie_rod_inner[0] = 1.82;
        front_steer_v.front_suspension.tie_rod_ball_joint[0] = 0.102;
        let (fs_susp, _) =
            suspension_build_from_spec(&front_steer_v, &SetupV1::f1_2026_default()).expect("front steer");
        assert!(nominal_rack_slope(&fs_susp.corners) < 0.0);
        let r0 = rack_for_steer_on_road(
            &fs_susp.corners,
            Vec3::zero(),
            Quat::identity(),
            0.08,
            Some(0.0),
            None,
            [0.0, 0.0],
        );
        assert!(!r0.saturated && r0.shift < 0.0 && (r0.achieved_rad - 0.08).abs() < 1e-12);
    }
}
