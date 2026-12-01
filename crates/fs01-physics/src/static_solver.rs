use crate::{
    config::{FlatStateV08, DEG, DESIGN_RIDE_HEIGHT_F, DESIGN_RIDE_HEIGHT_R, GRAVITY, RAD},
    road::{compute_road_frame, RoadFrame},
    suspension::{suspension_build, CornerSeed, CornerSolution, SuspensionGeometry},
};
use fs01_math::{scalar, Mat3, Quat, Scalar, Vec3};

pub const ARB_MAX_RATE_FRONT: Scalar = 70000.0;
pub const ARB_MAX_RATE_REAR: Scalar = 90000.0;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Dims {
    pub l: Scalar,
    pub tf: Scalar,
    pub tr: Scalar,
    pub r: Scalar,
    pub w_f: Scalar,
    pub w_r: Scalar,
    pub x_f: Scalar,
    pub x_r: Scalar,
    pub z_f: Scalar,
    pub z_r: Scalar,
    pub x_cg: Scalar,
}
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Wheel {
    pub index: usize,
    pub front: bool,
    pub x: Scalar,
    pub z: Scalar,
    pub z_sign: Scalar,
}
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Pair {
    pub front: Scalar,
    pub rear: Scalar,
}
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct BodyInertia {
    pub ixx: Scalar,
    pub iyy: Scalar,
    pub izz: Scalar,
}
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Frequencies {
    pub heave: Scalar,
    pub roll: Scalar,
    pub pitch: Scalar,
}
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Stiffness {
    pub heave: Scalar,
    pub roll_spring: Scalar,
    pub roll: Scalar,
    pub pitch: Scalar,
    pub roll_front: Scalar,
    pub roll_rear: Scalar,
}
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct SpringDesign {
    pub length0: Scalar,
    pub ref_length: Scalar,
    pub motion_ratio: Scalar,
    pub d_ld_delta: Scalar,
    pub rocker_angle0: Scalar,
    pub d_theta_dy: Scalar,
    pub d2_theta_dy2: Scalar,
    pub ref_angle: Scalar,
    pub torsion_rate: Scalar,
    pub torsion_rate_deg: Scalar,
    pub coil_rate: Scalar,
    pub coil_damping: Scalar,
    pub design_corner_y: Scalar,
    pub bump_stop_gap: Scalar,
}
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Projection {
    pub x: Scalar,
    pub z: Scalar,
    pub dx: Scalar,
    pub dz: Scalar,
}
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct DesignPose {
    pub heave: Scalar,
    pub pitch: Scalar,
    pub roll: Scalar,
}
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
pub struct StaticFeatures {
    pub front_weight_pct: Scalar,
    pub front_roll_stiffness_pct: Scalar,
    pub aero_balance_pct: Scalar,
    pub aero_level: Scalar,
    pub aero_cl_a: Scalar,
    pub aero_cd_a: Scalar,
    pub downforce_at300_n: Scalar,
    pub drag_at300_n: Scalar,
    pub frequencies: Frequencies,
    pub heave_damping_ratio: Scalar,
    pub damping_ratio: Pair,
    pub ride_height_static_mm: Pair,
    pub bump_stop_gap_mm: Pair,
}
#[derive(Clone, Copy, Debug)]
pub struct StaticReference {
    pub source: FlatStateV08,
    pub dims: Dims,
    pub frame: RoadFrame,
    pub mass: Scalar,
    pub total_weight: Scalar,
    pub total_normal: Scalar,
    pub x_cg: Scalar,
    pub z_cg: Scalar,
    pub h_cg: Scalar,
    pub px: Scalar,
    pub pz: Scalar,
    pub projection: Projection,
    pub wheels: [Wheel; 4],
    pub base_loads: [Scalar; 4],
    pub level_loads: [Scalar; 4],
    pub spring_rates: [Scalar; 4],
    pub corner_mass: [Scalar; 4],
    pub damping_ratio: Pair,
    pub critical_damping: [Scalar; 4],
    pub damper_rate_wheel: [Scalar; 4],
    pub damper_rate_shaft: [Scalar; 4],
    pub spring_rate_coil: [Scalar; 4],
    pub motion_ratio: Pair,
    pub torsion_ratio: Pair,
    pub torsion_bar_rate: [Scalar; 4],
    pub torsion_bar_rate_deg: [Scalar; 4],
    pub torsion_twist_deg: [Scalar; 4],
    pub suspension: SuspensionGeometry,
    pub spring_design: [SpringDesign; 4],
    pub final_seeds: [CornerSeed; 4],
    pub inertia: BodyInertia,
    pub stiffness: Stiffness,
    pub front_roll_stiffness_pct: Scalar,
    pub ride_height_static_mm: Pair,
    pub bump_stop_gap_mm: Pair,
    pub design_pose: DesignPose,
    pub design_corner_y: [Scalar; 4],
    pub frequencies: Frequencies,
    pub heave_damping_ratio: Scalar,
    pub arb_rate: Pair,
    pub arb_roll_stiffness: Scalar,
    pub arb_moment: Scalar,
    pub arb_force: [Scalar; 4],
    pub arb_blade_angle_deg: Pair,
    pub heave: Scalar,
    pub pitch: Scalar,
    pub roll: Scalar,
    pub reference_point: Vec3,
    pub pose_deg: Pair,
    pub corner_y: [Scalar; 4],
    pub travel_mm: [Scalar; 4],
    pub raw_loads: [Scalar; 4],
    pub loads: [Scalar; 4],
    pub lifted_count: usize,
    pub min_raw_load: Scalar,
    pub sum_loads: Scalar,
    pub front_load: Scalar,
    pub rear_load: Scalar,
    pub left_load: Scalar,
    pub right_load: Scalar,
    pub max_load: Scalar,
    pub min_load: Scalar,
    pub front_share: Scalar,
    pub rear_share: Scalar,
    pub left_share: Scalar,
    pub right_share: Scalar,
    pub normal_moment_x: Scalar,
    pub normal_moment_z: Scalar,
    pub force_error: Scalar,
    pub moment_x_error: Scalar,
    pub moment_z_error: Scalar,
    pub friction_ok: bool,
    pub friction_demand: Scalar,
    pub friction_capacity: Scalar,
    pub equilibrium_ok: bool,
    pub contact_ok: bool,
    pub cg_body: Vec3,
    pub aero: AeroConfig,
    pub contact_points: [Vec3; 4],
    pub wheel_centers: [Vec3; 4],
    pub static_features: StaticFeatures,
}

pub fn compute_dims(source: &FlatStateV08) -> Dims {
    let l = source.wheelbase;
    let tf = source.track_front;
    let tr = source.track_rear;
    Dims {
        l,
        tf,
        tr,
        r: source.wheel_radius,
        w_f: source.tire_width_f,
        w_r: source.tire_width_r,
        x_f: l / 2.0,
        x_r: -l / 2.0,
        z_f: tf / 2.0,
        z_r: tr / 2.0,
        x_cg: (source.front_weight_pct / 100.0 - 0.5) * l,
    }
}

fn js_or(value: Scalar, fallback: Scalar) -> Scalar {
    if value == 0.0 || value.is_nan() {
        fallback
    } else {
        value
    }
}
fn mass_from_source(source: &FlatStateV08) -> Scalar {
    if source.mass.is_finite() {
        source.mass
    } else {
        js_or(source.dry_mass, 798.0) + js_or(source.fuel_mass, 0.0)
    }
}

pub fn compute_body_inertia(source: &FlatStateV08, dims: &Dims) -> BodyInertia {
    let mass = mass_from_source(source);
    let scale = scalar::clamp(
        if source.inertia_scale.is_finite() {
            source.inertia_scale
        } else {
            1.0
        },
        0.8,
        1.2,
    );
    let length = dims.l + 0.7;
    let width = scalar::js_max(dims.tf, dims.tr) + 0.18;
    let height = 0.86;
    BodyInertia {
        ixx: (mass / 12.0) * (height * height + width * width) * scale,
        iyy: (mass / 12.0) * (length * length + width * width) * scale,
        izz: (mass / 12.0) * (length * length + height * height) * scale,
    }
}

fn aero_config(source: &FlatStateV08, dims: &Dims, h_cg: Scalar) -> AeroConfig {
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
    let w = aero_level / 100.0;
    let cl_a = ref_cl_a * w;
    let cd_a = ref_cd_a * (0.55 + 0.45 * w);
    let front_share = aero_balance_pct / 100.0;
    let x_cop = (front_share - 0.5) * dims.l;
    AeroConfig {
        enabled: true,
        rho: 1.225,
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

#[derive(Clone, Copy, Debug)]
struct StaticEvaluation {
    raw: [Scalar; 4],
    arb: [Scalar; 4],
    corner_y: [Scalar; 4],
    rocker_angles: [Scalar; 4],
    sum: Scalar,
    mx: Scalar,
    mz: Scalar,
}
#[allow(clippy::too_many_arguments)]
#[cfg_attr(target_arch = "wasm32", inline(never))]
fn evaluate_static(
    h: Scalar,
    p: Scalar,
    r: Scalar,
    wheels: &[Wheel; 4],
    geometry: &SuspensionGeometry,
    design: &[SpringDesign; 4],
    arb_rate: Pair,
    seeds: &mut [Option<CornerSeed>; 4],
) -> StaticEvaluation {
    let quat = Quat::from_axis_angle(Vec3::new(0.0, 0.0, 1.0), p)
        .multiply(Quat::from_axis_angle(Vec3::new(1.0, 0.0, 0.0), r));
    let body_pos = Vec3::new(0.0, h, 0.0);
    let mut corner_y = [0.0; 4];
    for i in 0..4 {
        corner_y[i] = h + wheels[i].x * p - wheels[i].z * r;
    }
    let mut arb = [0.0; 4];
    for pair in [[0, 1], [2, 3]] {
        let rate = if wheels[pair[0]].front {
            arb_rate.front
        } else {
            arb_rate.rear
        };
        let delta = corner_y[pair[0]] - corner_y[pair[1]];
        arb[pair[0]] = -rate * delta;
        arb[pair[1]] = rate * delta;
    }
    let mut rocker_angles = [0.0; 4];
    let mut raw = [0.0; 4];
    let nb = crate::suspension::body_normal(quat);
    let mut solution = CornerSolution::empty();
    for (i, corner) in geometry.corners.iter().enumerate() {
        crate::suspension::solve_corner_into(
            corner, body_pos, quat, nb, 0.0, seeds[i], true, 0.0, &mut solution,
        );
        seeds[i] = Some(solution.seed);
        rocker_angles[i] = solution.rocker_angle;
        let s_th = solution
            .d_theta_dy
            .filter(|value| value.is_finite())
            .unwrap_or(design[i].d_theta_dy);
        let spring = -design[i].torsion_rate * (solution.rocker_angle - design[i].ref_angle) * s_th;
        raw[i] = spring + arb[i];
    }
    let mut sum = 0.0;
    let mut mx = 0.0;
    let mut mz = 0.0;
    for i in 0..4 {
        sum += raw[i];
        mx += raw[i] * wheels[i].x;
        mz += raw[i] * wheels[i].z;
    }
    StaticEvaluation {
        raw,
        arb,
        corner_y,
        rocker_angles,
        sum,
        mx,
        mz,
    }
}

pub fn effective_torsion_rate(k: Scalar, base_load: Scalar, dth: Scalar, d2: Scalar) -> Scalar {
    let curv_term = base_load * (d2 / dth);
    let effective = scalar::js_max(k * 0.25, k + curv_term);
    effective / (dth * dth)
}

fn make_wheels(dims: &Dims) -> [Wheel; 4] {
    [
        Wheel {
            index: 0,
            front: true,
            x: dims.x_f,
            z: -dims.z_f,
            z_sign: -1.0,
        },
        Wheel {
            index: 1,
            front: true,
            x: dims.x_f,
            z: dims.z_f,
            z_sign: 1.0,
        },
        Wheel {
            index: 2,
            front: false,
            x: dims.x_r,
            z: -dims.z_r,
            z_sign: -1.0,
        },
        Wheel {
            index: 3,
            front: false,
            x: dims.x_r,
            z: dims.z_r,
            z_sign: 1.0,
        },
    ]
}

#[must_use]
pub fn build_base_suspension(source: &FlatStateV08) -> SuspensionGeometry {
    let dims = compute_dims(source);
    let wheels = make_wheels(&dims);
    suspension_build(&dims, &wheels)
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn compute_static(source: &FlatStateV08) -> StaticReference {
    compute_static_with_suspension(source, None)
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn compute_static_with_suspension(
    source: &FlatStateV08,
    prebuilt_suspension: Option<SuspensionGeometry>,
) -> StaticReference {
    let dims = compute_dims(source);
    let frame = compute_road_frame(source);
    let mass = mass_from_source(source);
    let surface_grip = if source.friction.is_finite() {
        source.friction
    } else if source.surface_grip.is_finite() {
        source.surface_grip
    } else {
        1.4
    };
    let total_weight = mass * GRAVITY;
    let total_normal = -mass * frame.gravity_local.y;
    let x_cg = dims.x_cg;
    let z_cg = source.cg_lateral;
    let h_cg = source.cg_height;
    let ride_height_f = scalar::clamp(
        if source.ride_height_f.is_finite() {
            source.ride_height_f
        } else {
            DESIGN_RIDE_HEIGHT_F
        },
        15.0,
        60.0,
    );
    let ride_height_r = scalar::clamp(
        if source.ride_height_r.is_finite() {
            source.ride_height_r
        } else {
            DESIGN_RIDE_HEIGHT_R
        },
        20.0,
        80.0,
    );
    let dh_f = (ride_height_f - DESIGN_RIDE_HEIGHT_F) / 1000.0;
    let dh_r = (ride_height_r - DESIGN_RIDE_HEIGHT_R) / 1000.0;
    let design_heave = 0.5 * (dh_f + dh_r);
    let design_pitch = if dh_f == 0.0 && dh_r == 0.0 {
        0.0
    } else {
        scalar::atan2(dh_f - dh_r, dims.l)
    };
    let design_corner_y = [dh_f, dh_f, dh_r, dh_r];
    let bump_stop_gap_f = scalar::clamp(
        if source.bump_stop_gap_f.is_finite() {
            source.bump_stop_gap_f
        } else {
            50.0
        },
        15.0,
        55.0,
    );
    let bump_stop_gap_r = scalar::clamp(
        if source.bump_stop_gap_r.is_finite() {
            source.bump_stop_gap_r
        } else {
            55.0
        },
        15.0,
        55.0,
    );
    let cg_design_y = h_cg + design_heave + x_cg * scalar::sin(design_pitch);
    let t = -cg_design_y / frame.gravity_local.y;
    let px = x_cg + t * frame.gravity_local.x;
    let pz = z_cg + t * frame.gravity_local.z;
    let wheels = make_wheels(&dims);
    let front_pct = source.front_weight_pct / 100.0;
    let front_axle = total_weight * front_pct;
    let rear_axle = total_weight - front_axle;
    let right_share_f = scalar::clamp(0.5 + z_cg / dims.tf, 0.02, 0.98);
    let right_share_r = scalar::clamp(0.5 + z_cg / dims.tr, 0.02, 0.98);
    let base_loads = [
        front_axle * (1.0 - right_share_f),
        front_axle * right_share_f,
        rear_axle * (1.0 - right_share_r),
        rear_axle * right_share_r,
    ];
    let spring_rates = [
        source.wheel_rate_f * 1000.0,
        source.wheel_rate_f * 1000.0,
        source.wheel_rate_r * 1000.0,
        source.wheel_rate_r * 1000.0,
    ];
    let arb_rate = Pair {
        front: (source.arb_front / 100.0) * ARB_MAX_RATE_FRONT,
        rear: (source.arb_rear / 100.0) * ARB_MAX_RATE_REAR,
    };
    let arb_roll_stiffness = arb_rate.front * dims.tf * dims.tf + arb_rate.rear * dims.tr * dims.tr;
    let (mut sum_k, mut sum_kx, mut sum_kz) = (0.0, 0.0, 0.0);
    let (mut sum_kxx, mut sum_kxz, mut sum_kzz) = (0.0, 0.0, 0.0);
    for (i, wheel) in wheels.iter().enumerate() {
        let ki = spring_rates[i];
        sum_k += ki;
        sum_kx += ki * wheel.x;
        sum_kz += ki * wheel.z;
        sum_kxx += ki * wheel.x * wheel.x;
        sum_kxz += ki * wheel.x * wheel.z;
        sum_kzz += ki * wheel.z * wheel.z;
    }
    let mut sum_base = 0.0;
    let mut base_moment_x = 0.0;
    let mut base_moment_z = 0.0;
    for i in 0..4 {
        sum_base += base_loads[i];
        base_moment_x += base_loads[i] * wheels[i].x;
        base_moment_z += base_loads[i] * wheels[i].z;
    }
    let b = [
        sum_base - total_normal,
        base_moment_x - total_normal * px,
        base_moment_z - total_normal * pz,
    ];
    let a = Mat3::new([
        [sum_k, sum_kx, -sum_kz],
        [sum_kx, sum_kxx, -sum_kxz],
        [sum_kz, sum_kxz, -sum_kzz - arb_roll_stiffness],
    ]);
    let solved = a.solve_gaussian(b).unwrap_or([0.0, 0.0, 0.0]);
    let mut heave = design_heave + solved[0];
    let mut pitch = design_pitch + solved[1];
    let mut roll = solved[2];
    let damping_ratio = Pair {
        front: scalar::clamp(
            if source.damping_f.is_finite() {
                source.damping_f
            } else {
                0.35
            },
            0.02,
            1.5,
        ),
        rear: scalar::clamp(
            if source.damping_r.is_finite() {
                source.damping_r
            } else {
                0.38
            },
            0.02,
            1.5,
        ),
    };
    let corner_mass = core::array::from_fn(|i| base_loads[i] / GRAVITY);
    let mut critical_damping = [0.0; 4];
    let mut damper_rate_wheel = [0.0; 4];
    for i in 0..4 {
        critical_damping[i] =
            2.0 * scalar::sqrt(spring_rates[i] * scalar::js_max(corner_mass[i], 1e-6));
        damper_rate_wheel[i] = (if wheels[i].front {
            damping_ratio.front
        } else {
            damping_ratio.rear
        }) * critical_damping[i];
    }
    let suspension = prebuilt_suspension.unwrap_or_else(|| suspension_build(&dims, &wheels));
    let design_quat = if design_pitch == 0.0 {
        Quat::identity()
    } else {
        Quat::from_axis_angle(Vec3::new(0.0, 0.0, 1.0), design_pitch)
    };
    let design_body_pos = Vec3::new(0.0, design_heave, 0.0);
    let design_nb = crate::suspension::body_normal(design_quat);
    let mut design_level = [CornerSolution::empty(); 4];
    for (i, slot) in design_level.iter_mut().enumerate() {
        crate::suspension::solve_corner_into(
            &suspension.corners[i],
            design_body_pos,
            design_quat,
            design_nb,
            0.0,
            None,
            true,
            0.0,
            slot,
        );
    }
    let mut corner_ratio = [0.0; 4];
    let mut corner_dtheta = [0.0; 4];
    for i in 0..4 {
        let solution = &design_level[i];
        corner_ratio[i] = solution
            .motion_ratio
            .filter(|value| value.is_finite() && value.abs() > 1e-3)
            .unwrap_or(0.5);
        corner_dtheta[i] = solution
            .d_theta_dy
            .filter(|value| value.is_finite() && value.abs() > 1e-3)
            .unwrap_or(if wheels[i].front { 9.7 } else { 9.8 });
    }
    let motion_ratio = Pair {
        front: (corner_ratio[0].abs() + corner_ratio[1].abs()) / 2.0,
        rear: (corner_ratio[2].abs() + corner_ratio[3].abs()) / 2.0,
    };
    let torsion_ratio = Pair {
        front: (corner_dtheta[0].abs() + corner_dtheta[1].abs()) / 2.0,
        rear: (corner_dtheta[2].abs() + corner_dtheta[3].abs()) / 2.0,
    };
    let eps = 1e-4;
    let mut corner_d2 = [0.0; 4];
    let mut tmp_sol = CornerSolution::empty();
    for i in 0..4 {
        let solution = &design_level[i];
        if !solution.ok || !solution.d_theta_dy.is_some_and(|value| value.is_finite()) {
            continue;
        }
        crate::suspension::solve_corner_into(
            &suspension.corners[i],
            Vec3::new(0.0, design_heave + eps, 0.0),
            design_quat,
            design_nb,
            0.0,
            Some(solution.seed),
            true,
            0.0,
            &mut tmp_sol,
        );
        let hi_ok = tmp_sol.ok;
        let hi_dtheta = tmp_sol.d_theta_dy;
        crate::suspension::solve_corner_into(
            &suspension.corners[i],
            Vec3::new(0.0, design_heave - eps, 0.0),
            design_quat,
            design_nb,
            0.0,
            Some(solution.seed),
            true,
            0.0,
            &mut tmp_sol,
        );
        if hi_ok
            && tmp_sol.ok
            && hi_dtheta.is_some_and(|value| value.is_finite())
            && tmp_sol.d_theta_dy.is_some_and(|value| value.is_finite())
        {
            corner_d2[i] = (hi_dtheta.unwrap() - tmp_sol.d_theta_dy.unwrap()) / (2.0 * eps);
        }
    }
    let mut spring_rate_coil = [0.0; 4];
    let mut torsion_bar_rate = [0.0; 4];
    let mut torsion_bar_rate_deg = [0.0; 4];
    let mut damper_rate_shaft = [0.0; 4];
    let mut spring_design = [SpringDesign::default(); 4];
    for i in 0..4 {
        spring_rate_coil[i] = spring_rates[i] / (corner_ratio[i] * corner_ratio[i]);
        torsion_bar_rate[i] = effective_torsion_rate(
            spring_rates[i],
            base_loads[i],
            corner_dtheta[i],
            corner_d2[i],
        );
        torsion_bar_rate_deg[i] = torsion_bar_rate[i] * DEG;
        damper_rate_shaft[i] = damper_rate_wheel[i] / (corner_ratio[i] * corner_ratio[i]);
        let solution = &design_level[i];
        let length0 = solution.coil_length;
        let ratio = if corner_ratio[i].abs() > 1e-3 {
            corner_ratio[i]
        } else {
            0.5
        };
        let ref_length = length0 + base_loads[i] / (spring_rate_coil[i] * ratio);
        let rocker_angle0 = solution.rocker_angle;
        let ref_angle = rocker_angle0 + base_loads[i] / (torsion_bar_rate[i] * corner_dtheta[i]);
        spring_design[i] = SpringDesign {
            length0,
            ref_length,
            motion_ratio: corner_ratio[i],
            d_ld_delta: -corner_ratio[i],
            rocker_angle0,
            d_theta_dy: corner_dtheta[i],
            d2_theta_dy2: corner_d2[i],
            ref_angle,
            torsion_rate: torsion_bar_rate[i],
            torsion_rate_deg: torsion_bar_rate_deg[i],
            coil_rate: spring_rate_coil[i],
            coil_damping: damper_rate_shaft[i],
            design_corner_y: design_corner_y[i],
            bump_stop_gap: (if wheels[i].front {
                bump_stop_gap_f
            } else {
                bump_stop_gap_r
            }) / 1000.0,
        };
    }
    let target = [total_normal, total_normal * px, total_normal * pz];
    let mut seeds = [None, None, None, None];
    for _ in 0..6 {
        let evaluation = evaluate_static(
            heave,
            pitch,
            roll,
            &wheels,
            &suspension,
            &spring_design,
            arb_rate,
            &mut seeds,
        );
        let residual = [
            evaluation.sum - target[0],
            evaluation.mx - target[1],
            evaluation.mz - target[2],
        ];
        let residual_max = scalar::js_max(
            scalar::js_max(residual[0].abs(), residual[1].abs()),
            residual[2].abs(),
        );
        if residual_max < 1e-7 {
            break;
        }
        let h_step = 1e-4;
        let a_step = 1e-5;
        let mut cols = [[0.0; 3]; 3];
        for (col, slot) in cols.iter_mut().enumerate() {
            let (dh, dp, dr, step) = match col {
                0 => (h_step, 0.0, 0.0, h_step),
                1 => (0.0, a_step, 0.0, a_step),
                _ => (0.0, 0.0, a_step, a_step),
            };
            let ev = evaluate_static(
                heave + dh,
                pitch + dp,
                roll + dr,
                &wheels,
                &suspension,
                &spring_design,
                arb_rate,
                &mut seeds,
            );
            slot[0] = (ev.sum - evaluation.sum) / step;
            slot[1] = (ev.mx - evaluation.mx) / step;
            slot[2] = (ev.mz - evaluation.mz) / step;
        }
        let j = Mat3::new([
            [cols[0][0], cols[1][0], cols[2][0]],
            [cols[0][1], cols[1][1], cols[2][1]],
            [cols[0][2], cols[1][2], cols[2][2]],
        ]);
        let Some(delta) = j.solve_gaussian([-residual[0], -residual[1], -residual[2]]) else {
            break;
        };
        heave += scalar::clamp(delta[0], -0.01, 0.01);
        pitch += scalar::clamp(delta[1], -0.005, 0.005);
        roll += scalar::clamp(delta[2], -0.005, 0.005);
    }
    let static_state = evaluate_static(
        heave,
        pitch,
        roll,
        &wheels,
        &suspension,
        &spring_design,
        arb_rate,
        &mut seeds,
    );
    let corner_y = static_state.corner_y;
    let mut torsion_twist_deg = [0.0; 4];
    for i in 0..4 {
        torsion_twist_deg[i] =
            (static_state.rocker_angles[i] - spring_design[i].rocker_angle0) * RAD;
    }
    let arb_force = static_state.arb;
    let mut arb_moment = 0.0;
    for i in 0..4 {
        arb_moment += arb_force[i] * wheels[i].z;
    }
    let raw_loads = static_state.raw;
    let mut loads = [0.0; 4];
    let mut min_raw_load = raw_loads[0];
    let mut lifted_count = 0;
    for (i, value) in raw_loads.into_iter().enumerate() {
        loads[i] = scalar::js_max(0.0, value);
        min_raw_load = scalar::js_min(min_raw_load, value);
        if value < -1e-6 {
            lifted_count += 1;
        }
    }
    let mut sum_loads = 0.0;
    let mut max_load = loads[0];
    let mut min_load = loads[0];
    let mut normal_moment_x = 0.0;
    let mut normal_moment_z = 0.0;
    let mut raw_sum = 0.0;
    let mut raw_moment_x = 0.0;
    let mut raw_moment_z = 0.0;
    for i in 0..4 {
        sum_loads += loads[i];
        max_load = scalar::js_max(max_load, loads[i]);
        min_load = scalar::js_min(min_load, loads[i]);
        normal_moment_x += loads[i] * wheels[i].x;
        normal_moment_z += loads[i] * wheels[i].z;
        raw_sum += raw_loads[i];
        raw_moment_x += raw_loads[i] * wheels[i].x;
        raw_moment_z += raw_loads[i] * wheels[i].z;
    }
    let front_load = loads[0] + loads[1];
    let rear_load = loads[2] + loads[3];
    let left_load = loads[0] + loads[2];
    let right_load = loads[1] + loads[3];
    let force_error = (raw_sum - total_normal).abs();
    let moment_x_error = (raw_moment_x - total_normal * px).abs();
    let moment_z_error = (raw_moment_z - total_normal * pz).abs();
    let friction_ok = frame.beta <= scalar::atan(surface_grip) + 1e-9;
    let level_loads = base_loads;
    let inertia = compute_body_inertia(source, &dims);
    let heave_stiffness = sum_k;
    let mut roll_stiffness_spring = 0.0;
    let mut pitch_stiffness = 0.0;
    for i in 0..4 {
        let dz = wheels[i].z - z_cg;
        let dx = wheels[i].x - x_cg;
        roll_stiffness_spring += spring_rates[i] * (dz * dz);
        pitch_stiffness += spring_rates[i] * (dx * dx);
    }
    let roll_stiffness = roll_stiffness_spring + arb_roll_stiffness;
    let front_roll_stiffness =
        0.5 * spring_rates[0] * dims.tf * dims.tf + arb_rate.front * dims.tf * dims.tf;
    let rear_roll_stiffness =
        0.5 * spring_rates[2] * dims.tr * dims.tr + arb_rate.rear * dims.tr * dims.tr;
    let front_roll_stiffness_pct = front_roll_stiffness
        / scalar::js_max(front_roll_stiffness + rear_roll_stiffness, 1e-9)
        * 100.0;
    let critical_heave = 2.0 * scalar::sqrt(scalar::js_max(heave_stiffness * mass, 1e-9));
    let frequencies = Frequencies {
        heave: scalar::sqrt(scalar::js_max(heave_stiffness / mass, 0.0)) / (2.0 * scalar::PI),
        roll: scalar::sqrt(scalar::js_max(roll_stiffness / inertia.ixx, 0.0)) / (2.0 * scalar::PI),
        pitch: scalar::sqrt(scalar::js_max(pitch_stiffness / inertia.izz, 0.0))
            / (2.0 * scalar::PI),
    };
    let heave_damping_ratio =
        damper_rate_wheel.iter().fold(0.0, |acc, value| acc + value) / critical_heave;
    let denom = if sum_loads > 1e-9 { sum_loads } else { 1.0 };
    let front_share = front_load / denom;
    let left_share = left_load / denom;
    let aero = aero_config(source, &dims, h_cg);
    let v300 = 300.0 / 3.6;
    let q300 =
        0.5 * (if aero.rho.is_finite() {
            aero.rho
        } else {
            1.225
        }) * v300
            * v300;
    let static_features = StaticFeatures {
        front_weight_pct: source.front_weight_pct,
        front_roll_stiffness_pct,
        aero_balance_pct: aero.aero_balance_pct,
        aero_level: aero.aero_level,
        aero_cl_a: aero.cl_a,
        aero_cd_a: aero.cd_a,
        downforce_at300_n: q300 * aero.cl_a,
        drag_at300_n: q300 * aero.cd_a,
        frequencies,
        heave_damping_ratio,
        damping_ratio,
        ride_height_static_mm: Pair {
            front: ride_height_f,
            rear: ride_height_r,
        },
        bump_stop_gap_mm: Pair {
            front: bump_stop_gap_f,
            rear: bump_stop_gap_r,
        },
    };
    StaticReference {
        source: *source,
        dims,
        frame,
        mass,
        total_weight,
        total_normal,
        x_cg,
        z_cg,
        h_cg,
        px,
        pz,
        projection: Projection {
            x: px,
            z: pz,
            dx: px - x_cg,
            dz: pz - z_cg,
        },
        wheels,
        base_loads,
        level_loads,
        spring_rates,
        corner_mass,
        damping_ratio,
        critical_damping,
        damper_rate_wheel,
        damper_rate_shaft,
        spring_rate_coil,
        motion_ratio,
        torsion_ratio,
        torsion_bar_rate,
        torsion_bar_rate_deg,
        torsion_twist_deg,
        suspension,
        spring_design,
        final_seeds: core::array::from_fn(|i| seeds[i].unwrap_or(design_level[i].seed)),
        inertia,
        stiffness: Stiffness {
            heave: heave_stiffness,
            roll_spring: roll_stiffness_spring,
            roll: roll_stiffness,
            pitch: pitch_stiffness,
            roll_front: front_roll_stiffness,
            roll_rear: rear_roll_stiffness,
        },
        front_roll_stiffness_pct,
        ride_height_static_mm: Pair {
            front: ride_height_f,
            rear: ride_height_r,
        },
        bump_stop_gap_mm: Pair {
            front: bump_stop_gap_f,
            rear: bump_stop_gap_r,
        },
        design_pose: DesignPose {
            heave: design_heave,
            pitch: design_pitch,
            roll: 0.0,
        },
        design_corner_y,
        frequencies,
        heave_damping_ratio,
        arb_rate,
        arb_roll_stiffness,
        arb_moment,
        arb_force,
        arb_blade_angle_deg: Pair {
            front: scalar::acos(scalar::sqrt(scalar::clamp(
                source.arb_front / 100.0,
                0.0,
                1.0,
            ))) * RAD,
            rear: scalar::acos(scalar::sqrt(scalar::clamp(
                source.arb_rear / 100.0,
                0.0,
                1.0,
            ))) * RAD,
        },
        heave,
        pitch,
        roll,
        reference_point: Vec3::new(0.0, heave, 0.0),
        pose_deg: Pair {
            front: pitch * RAD,
            rear: roll * RAD,
        },
        corner_y,
        travel_mm: core::array::from_fn(|i| -corner_y[i] * 1000.0),
        raw_loads,
        loads,
        lifted_count,
        min_raw_load,
        sum_loads,
        front_load,
        rear_load,
        left_load,
        right_load,
        max_load,
        min_load,
        front_share,
        rear_share: 1.0 - front_share,
        left_share,
        right_share: 1.0 - left_share,
        normal_moment_x,
        normal_moment_z,
        force_error,
        moment_x_error,
        moment_z_error,
        friction_ok,
        friction_demand: frame.friction_demand,
        friction_capacity: surface_grip,
        equilibrium_ok: force_error < 0.05 && moment_x_error < 0.05 && moment_z_error < 0.05,
        contact_ok: lifted_count == 0 && min_load > 0.01,
        cg_body: Vec3::new(x_cg, h_cg, z_cg),
        aero,
        contact_points: core::array::from_fn(|i| Vec3::new(wheels[i].x, 0.0, wheels[i].z)),
        wheel_centers: core::array::from_fn(|i| Vec3::new(wheels[i].x, dims.r, wheels[i].z)),
        static_features,
    }
}

pub fn compute_level_reference(source: &FlatStateV08) -> StaticReference {
    let mut level = *source;
    level.slope = 0.0;
    level.bank = 0.0;
    compute_static(&level)
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SelfTest {
    pub name: &'static str,
    pub ok: bool,
}
fn record(tests: &mut [SelfTest; 14], index: &mut usize, name: &'static str, ok: bool) {
    tests[*index] = SelfTest { name, ok };
    *index += 1;
}
fn bank_arb_roll_cases(source: &FlatStateV08) -> (StaticReference, StaticReference) {
    let mut no_arb_source = *source;
    no_arb_source.slope = 0.0;
    no_arb_source.bank = 7.0;
    no_arb_source.arb_front = 0.0;
    no_arb_source.arb_rear = 0.0;
    let mut full_arb_source = no_arb_source;
    full_arb_source.arb_front = 100.0;
    full_arb_source.arb_rear = 100.0;
    (
        compute_static(&no_arb_source),
        compute_static(&full_arb_source),
    )
}

#[cfg_attr(target_arch = "wasm32", inline(never))]
pub fn run_self_tests(source: &FlatStateV08) -> [SelfTest; 14] {
    let mut tests = [SelfTest {
        name: "",
        ok: false,
    }; 14];
    let mut n = 0;
    let mut level_source = *source;
    level_source.slope = 0.0;
    level_source.bank = 0.0;
    let level = compute_static(&level_source);
    let mut slope_source = *source;
    slope_source.slope = 7.0;
    slope_source.bank = 0.0;
    let slope = compute_static(&slope_source);
    let mut bank_source = *source;
    bank_source.slope = 0.0;
    bank_source.bank = 7.0;
    let bank = compute_static(&bank_source);
    let level_sum = level.loads.iter().fold(0.0, |a, v| a + v);
    record(
        &mut tests,
        &mut n,
        "水平总法向力 = mg",
        (level_sum - level.total_weight).abs() < 0.05,
    );
    let front_ratio = level.front_load / level.total_weight * 100.0;
    record(
        &mut tests,
        &mut n,
        "水平前轴荷比 = 质心设定",
        (front_ratio - source.front_weight_pct).abs() < 0.005,
    );
    let mut lateral_source = level_source;
    lateral_source.cg_lateral = 0.06;
    let lateral = compute_static(&lateral_source);
    let lateral_moment = lateral
        .loads
        .iter()
        .enumerate()
        .fold(0.0, |a, (i, v)| a + v * lateral.wheels[i].z);
    let lateral_expected = lateral.total_weight * 0.06;
    record(
        &mut tests,
        &mut n,
        "水平横向载荷跟随质心",
        (lateral_moment - lateral_expected).abs() < 0.05 && lateral.right_load > lateral.left_load,
    );
    record(
        &mut tests,
        &mut n,
        "倾斜总法向力 = mg cosβ",
        (slope.sum_loads - slope.total_normal).abs() < 0.05,
    );
    record(
        &mut tests,
        &mut n,
        "倾斜力矩平衡",
        slope.moment_x_error < 0.05 && slope.moment_z_error < 0.05,
    );
    record(
        &mut tests,
        &mut n,
        "上坡时载荷后移",
        slope.rear_load - level.rear_load > 0.1,
    );
    record(
        &mut tests,
        &mut n,
        "右倾时载荷右移",
        bank.right_load - level.right_load > 0.1,
    );
    let mut doubled_source = level_source;
    doubled_source.mass = source.mass * 2.0;
    let doubled = compute_static(&doubled_source);
    let mut mass_delta: Scalar = 0.0;
    for i in 0..4 {
        mass_delta = scalar::js_max(mass_delta, (doubled.loads[i] - level.loads[i] * 2.0).abs());
    }
    record(
        &mut tests,
        &mut n,
        "质量缩放保持载荷比例",
        mass_delta < 1e-6,
    );
    let mut full_arb_source = level_source;
    full_arb_source.arb_front = 100.0;
    full_arb_source.arb_rear = 100.0;
    let full_arb = compute_static(&full_arb_source);
    let mut arb_delta: Scalar = 0.0;
    for i in 0..4 {
        arb_delta = scalar::js_max(arb_delta, (full_arb.loads[i] - level.loads[i]).abs());
    }
    record(&mut tests, &mut n, "水平路面防倾杆无预载", arb_delta < 1e-6);
    let (bank_no_arb, bank_full_arb) = bank_arb_roll_cases(source);
    let roll_drop = bank_no_arb.pose_deg.rear.abs() - bank_full_arb.pose_deg.rear.abs();
    record(
        &mut tests,
        &mut n,
        "防倾杆降低侧倾角",
        roll_drop > 1e-4 && bank_full_arb.moment_z_error < 0.05,
    );
    let mut front_source = bank_source;
    front_source.arb_front = 100.0;
    front_source.arb_rear = 0.0;
    let front_only = compute_static(&front_source);
    let mut rear_source = bank_source;
    rear_source.arb_front = 0.0;
    rear_source.arb_rear = 100.0;
    let rear_only = compute_static(&rear_source);
    let ff = front_only.loads[1] - front_only.loads[0];
    let fr = front_only.loads[3] - front_only.loads[2];
    let rf = rear_only.loads[1] - rear_only.loads[0];
    let rr = rear_only.loads[3] - rear_only.loads[2];
    let arb_moment_ok =
        (front_only.normal_moment_z - front_only.total_normal * front_only.pz).abs() < 0.05
            && (rear_only.normal_moment_z - rear_only.total_normal * rear_only.pz).abs() < 0.05;
    record(
        &mut tests,
        &mut n,
        "防倾杆前后分配侧倾载荷转移",
        ff > rf + 5.0 && fr < rr - 5.0 && arb_moment_ok,
    );
    let mut low_source = *source;
    low_source.slope = 10.0;
    low_source.bank = 10.0;
    low_source.friction = 0.2;
    let low_mu = compute_static(&low_source);
    record(
        &mut tests,
        &mut n,
        "低附着工况触发附着警告",
        !low_mu.friction_ok && low_mu.friction_demand > 0.2,
    );
    let mut lift_source = *source;
    lift_source.slope = 35.0;
    lift_source.bank = 35.0;
    lift_source.cg_height = 0.9;
    lift_source.cg_lateral = 0.3;
    lift_source.track_front = 1.2;
    lift_source.track_rear = 1.2;
    let lift = compute_static(&lift_source);
    record(
        &mut tests,
        &mut n,
        "超包线输入触发负载荷保护",
        lift.lifted_count > 0
            && lift.raw_loads.iter().any(|v| *v < 0.0)
            && lift.loads.iter().all(|v| *v >= 0.0)
            && !lift.contact_ok,
    );
    record(
        &mut tests,
        &mut n,
        "常规工况四轮保持接地",
        level.contact_ok && slope.contact_ok && bank.contact_ok,
    );
    tests
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::suspension::solve_corner;

    #[test]
    fn default_static_reference_matches_v08_baseline() {
        let model = compute_static(&FlatStateV08::default());
        assert!(
            (model.loads[0] - 1780.3482742500003).abs() < 1e-9,
            "{:?}",
            model.loads
        );
        assert!(
            (model.loads[2] - 2132.5050757500003).abs() < 1e-9,
            "{:?}",
            model.loads
        );
        assert_eq!(
            model.spring_design[0].motion_ratio.to_bits(),
            1.2095478722183146f64.to_bits()
        );
        assert_eq!(
            model.spring_design[0].d_theta_dy.to_bits(),
            9.696061088773147f64.to_bits()
        );
        assert!(model.force_error < 0.05);
        assert!(run_self_tests(&FlatStateV08::default())
            .iter()
            .all(|test| test.ok));
    }

    #[test]
    fn design_intermediates_match_v08_bits() {
        let source = FlatStateV08::default();
        let dims = compute_dims(&source);
        let suspension = suspension_build(
            &dims,
            &[
                Wheel {
                    index: 0,
                    front: true,
                    x: dims.x_f,
                    z: -dims.z_f,
                    z_sign: -1.0,
                },
                Wheel {
                    index: 1,
                    front: true,
                    x: dims.x_f,
                    z: dims.z_f,
                    z_sign: 1.0,
                },
                Wheel {
                    index: 2,
                    front: false,
                    x: dims.x_r,
                    z: -dims.z_r,
                    z_sign: -1.0,
                },
                Wheel {
                    index: 3,
                    front: false,
                    x: dims.x_r,
                    z: dims.z_r,
                    z_sign: 1.0,
                },
            ],
        );
        let base = solve_corner(
            &suspension.corners[0],
            Vec3::zero(),
            Quat::identity(),
            0.0,
            None,
            true,
            0.0,
        );
        assert_eq!(
            base.motion_ratio.expect("ratio").to_bits(),
            1.2095478722183146f64.to_bits()
        );
        assert_eq!(
            base.d_theta_dy.expect("dThetaDy").to_bits(),
            9.696061088773147f64.to_bits()
        );
        assert_eq!(
            base.rocker_angle.to_bits(),
            0.0006933594737934534f64.to_bits()
        );
    }

    #[test]
    fn arb_self_test_uses_bank_seven_and_rejects_the_old_false_positive() {
        let (without_arb, with_arb) = bank_arb_roll_cases(&FlatStateV08::default());
        let roll_drop = without_arb.pose_deg.rear.abs() - with_arb.pose_deg.rear.abs();
        assert!((roll_drop - 0.022929242197132868).abs() < 1e-15);

        let level_full_source = FlatStateV08 {
            arb_front: 100.0,
            arb_rear: 100.0,
            ..FlatStateV08::default()
        };
        let level_full = compute_static(&level_full_source);
        let old_false_positive = without_arb.pose_deg.rear.abs() - level_full.pose_deg.rear.abs();
        assert!((old_false_positive - 0.04477031339029293).abs() < 1e-15);
        assert!((roll_drop - old_false_positive).abs() > 0.02);
    }

    #[test]
    fn curvature_clamp_and_fallback_are_explicit() {
        let clamped = effective_torsion_rate(100000.0, 100000.0, 10.0, -8.0);
        assert!((clamped - 250.0).abs() < 1e-12);
        let ordinary = effective_torsion_rate(
            140000.0,
            1780.3482742500003,
            9.696061088773147,
            -18.023593380744884,
        );
        assert!((ordinary - 1453.9448099993863).abs() < 1e-8);
    }
}
