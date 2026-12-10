use crate::config::{BoundaryConditionV1, DEG, GRAVITY, RAD};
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

pub fn compute_road_frame_angles(slope_deg: Scalar, bank_deg: Scalar) -> RoadFrame {
    let slope = Quat::from_axis_angle(Vec3::new(0.0, 0.0, 1.0), slope_deg * DEG);
    let bank = Quat::from_axis_angle(Vec3::new(1.0, 0.0, 0.0), bank_deg * DEG);
    let q = slope.multiply(bank);
    let forward = Vec3::new(1.0, 0.0, 0.0).apply_quat(q);
    let normal = Vec3::new(0.0, 1.0, 0.0).apply_quat(q);
    let right = Vec3::new(0.0, 0.0, 1.0).apply_quat(q);
    let gravity_world = Vec3::new(0.0, -GRAVITY, 0.0);
    let gravity_local = gravity_world.apply_quat(q.inverse_unit());
    let sin_beta = scalar::js_hypot2(normal.x, normal.z);
    let cos_beta = scalar::clamp(normal.y, -1.0, 1.0);
    let beta = scalar::atan2(sin_beta, cos_beta);
    let friction_demand = if cos_beta.abs() > 0.0 {
        sin_beta / cos_beta
    } else {
        scalar::tan(beta)
    };
    RoadFrame {
        q_road_to_world: q,
        forward,
        normal,
        right,
        gravity_world,
        gravity_local,
        beta,
        beta_deg: beta * RAD,
        cos_beta,
        sin_beta,
        friction_demand,
    }
}

pub fn compute_road_frame(boundary: &BoundaryConditionV1) -> RoadFrame {
    compute_road_frame_angles(boundary.slope_deg, boundary.bank_deg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn small_slope_preserves_mantissa_precision() {
        let angle_deg = 1e-6;
        let frame = compute_road_frame_angles(angle_deg, 0.0);
        assert!((frame.beta_deg - angle_deg).abs() < 1e-18);
        assert!((frame.sin_beta - scalar::sin(angle_deg * DEG)).abs() < 1e-20);
        assert!((frame.friction_demand - scalar::tan(angle_deg * DEG)).abs() < 1e-20);
    }
}
