use crate::config::{FlatStateV08, DEG, GRAVITY, RAD};
use fs01_math::{scalar, Quat, Scalar, Vec3};

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RoadFrame {
    pub q_road_to_world: Quat,
    pub forward: Vec3,
    pub normal: Vec3,
    pub right: Vec3,
    pub gravity_world: Vec3,
    pub gravity_local: Vec3,
    pub beta: Scalar,
    pub beta_deg: Scalar,
    pub cos_beta: Scalar,
    pub sin_beta: Scalar,
    pub friction_demand: Scalar,
}

pub fn compute_road_frame(source: &FlatStateV08) -> RoadFrame {
    let slope = Quat::from_axis_angle(Vec3::new(0.0, 0.0, 1.0), source.slope * DEG);
    let bank = Quat::from_axis_angle(Vec3::new(1.0, 0.0, 0.0), source.bank * DEG);
    let q = slope.multiply(bank);
    let forward = Vec3::new(1.0, 0.0, 0.0).apply_quat(q);
    let normal = Vec3::new(0.0, 1.0, 0.0).apply_quat(q);
    let right = Vec3::new(0.0, 0.0, 1.0).apply_quat(q);
    let gravity_world = Vec3::new(0.0, -GRAVITY, 0.0);
    let gravity_local = gravity_world.apply_quat(q.inverse_unit());
    let beta = scalar::acos(scalar::clamp(normal.y, -1.0, 1.0));
    RoadFrame {
        q_road_to_world: q,
        forward,
        normal,
        right,
        gravity_world,
        gravity_local,
        beta,
        beta_deg: beta * RAD,
        cos_beta: scalar::cos(beta),
        sin_beta: scalar::sin(beta),
        friction_demand: scalar::tan(beta),
    }
}
