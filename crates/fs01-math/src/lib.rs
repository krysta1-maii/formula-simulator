#![no_std]
//! Deterministic binary64 primitives shared by the simulation crates.

#[cfg(feature = "std")]
extern crate std;

pub type Scalar = f64;

mod mat3;
mod quat;
pub mod scalar;
mod vec3;

pub use mat3::Mat3;
pub use quat::Quat;
pub use vec3::Vec3;

pub fn all_finite(values: &[Scalar]) -> bool {
    values.iter().all(|value| value.is_finite())
}

#[cfg(test)]
mod tests {
    use super::{scalar, Mat3, Quat, Scalar, Vec3};

    #[test]
    fn vector_and_quaternion_follow_threejs_conventions() {
        let q = Quat::from_axis_angle(Vec3::new(0.0, 0.0, 1.0), scalar::PI / 2.0);
        let rotated = q.rotate(Vec3::new(1.0, 0.0, 0.0));
        assert!(rotated.x.abs() < 1e-15);
        assert!((rotated.y - 1.0).abs() < 1e-15);
        assert_eq!(Quat::identity().inverse_unit(), Quat::identity());
    }

    #[test]
    fn v8_hypot_specializations_match_reference_bits() {
        let tie = scalar::js_hypot3(
            0.018001678877731297,
            0.02433400749888176,
            -0.603234287460184,
        );
        assert_eq!(tie.to_bits(), 0.603993220103478f64.to_bits());
        let q0 = scalar::js_hypot4(
            -0.00008103839513290065,
            -0.000004387093238738355,
            -0.00001620956697723913,
            1.999999996575391,
        );
        assert_eq!(q0.to_bits(), 1.9999999982876955f64.to_bits());
        assert_eq!(scalar::js_hypot2(3.0, 4.0), 5.0);
        assert_eq!(scalar::js_hypot(&[f64::INFINITY, f64::NAN]), f64::INFINITY);
    }

    #[test]
    fn v8_cos_kernel_matches_reference_bits() {
        let value = 0.23800345619458865f64;
        assert_eq!(
            scalar::cos(value).to_bits(),
            0.9718106222762142f64.to_bits()
        );
        assert_eq!(scalar::cos(-0.0), 1.0);
        assert_eq!(scalar::cos(0.0), 1.0);
    }

    #[test]
    fn solvers_have_independent_thresholds_and_pivoting() {
        let matrix = Mat3::new([[0.0, 2.0, 0.0], [1.0, 0.0, 0.0], [0.0, 0.0, 1.0]]);
        let x = matrix.solve_gaussian([4.0, 3.0, 2.0]).expect("pivot swap");
        assert_eq!(x, [3.0, 2.0, 2.0]);
        let cramer = matrix.solve_cramer([4.0, 3.0, 2.0]).expect("Cramer");
        assert!((cramer[0] - 3.0).abs() < 1e-15);
        assert!(
            Mat3::new([[1e-15, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]])
                .solve_cramer([1.0, 1.0, 1.0])
                .is_none()
        );
        assert!(
            Mat3::new([[1e-11, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]])
                .solve_gaussian([1.0, 1.0, 1.0])
                .is_none()
        );
    }

    #[test]
    fn js_scalar_helpers_preserve_nan_and_signed_zero() {
        assert!(scalar::js_max(Scalar::NAN, 1.0).is_nan());
        assert!(scalar::clamp(Scalar::NAN, 0.0, 1.0).is_nan());
        assert!(scalar::js_max(-0.0, 0.0).is_sign_positive());
        assert!(scalar::js_min(-0.0, 0.0).is_sign_negative());
        assert_eq!(scalar::js_hypot(&[]), 0.0);
        assert_eq!(scalar::js_hypot(&[0.0, 0.0]), 0.0);
        assert!((scalar::js_hypot3(3.0, 4.0, 12.0) - 13.0).abs() < 1e-15);
    }
}
