#![no_std]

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

    fn fnv1a_update(mut digest: u64, value: Scalar) -> u64 {
        for byte in value.to_bits().to_le_bytes() {
            digest ^= u64::from(byte);
            digest = digest.wrapping_mul(0x0000_0100_0000_01b3);
        }
        digest
    }

    #[test]
    fn vector_and_quaternion_follow_threejs_conventions() {
        let q = Quat::from_axis_angle(Vec3::new(0.0, 0.0, 1.0), scalar::PI / 2.0);
        let rotated = q.rotate(Vec3::new(1.0, 0.0, 0.0));
        assert!(rotated.x.abs() < 1e-15);
        assert!((rotated.y - 1.0).abs() < 1e-15);
        assert_eq!(Quat::identity().inverse_unit(), Quat::identity());
    }

    #[test]
    fn hypot_specializations_match_reference_bits() {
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
    fn libm_cross_target_bit_digest_is_deterministic() {
        let mut state = 0x9e37_79b9_7f4a_7c15_u64;
        let mut unit = || {
            state ^= state >> 12;
            state ^= state << 25;
            state ^= state >> 27;
            state = state.wrapping_mul(0x2545_f491_4f6c_dd1d);
            (state >> 11) as f64 / ((1_u64 << 53) as f64)
        };
        let mut digest = 0xcbf2_9ce4_8422_2325_u64;
        let exponents = [-0.15, -0.11, 0.5, 1.75];
        for index in 0..512 {
            let u = unit();
            let v = unit();
            let angle = (u * 2.0 - 1.0) * 12.0;
            let s = scalar::sin(angle);
            let c = scalar::cos(angle);
            let (sc_s, sc_c) = scalar::sin_cos(angle);
            assert_eq!(sc_s.to_bits(), s.to_bits());
            assert_eq!(sc_c.to_bits(), c.to_bits());
            digest = fnv1a_update(digest, s);
            digest = fnv1a_update(digest, c);
            digest = fnv1a_update(digest, scalar::tan(angle * 0.1));
            digest = fnv1a_update(digest, scalar::tanh((u * 2.0 - 1.0) * 4.0));
            let signed_unit = u * 2.0 - 1.0;
            digest = fnv1a_update(digest, scalar::asin(signed_unit));
            digest = fnv1a_update(digest, scalar::acos(signed_unit));
            digest = fnv1a_update(digest, scalar::atan((u * 2.0 - 1.0) * 8.0));
            digest = fnv1a_update(digest, scalar::atan2(u * 2.0 - 1.0, v * 2.0 - 1.0));
            digest = fnv1a_update(digest, scalar::exp((u * 2.0 - 1.0) * 6.0));
            digest = fnv1a_update(digest, scalar::log1p(u * 5.0 - 0.9));
            let positive = 0.01 + u * 10.0;
            digest = fnv1a_update(digest, scalar::sqrt(positive));
            digest = fnv1a_update(digest, scalar::pow(positive, exponents[index % exponents.len()]));
        }
        assert_eq!(digest, 0x4e32_41c2_b54b_af7d);
    }

    #[test]
    fn libm_special_values_and_subnormals_are_guarded() {
        let pos_zero = 0.0_f64;
        let neg_zero = -0.0_f64;
        let min_pos_subnormal = f64::from_bits(1);
        let min_neg_subnormal = f64::from_bits(0x8000_0000_0000_0001);
        let max_subnormal = f64::from_bits(0x000f_ffff_ffff_ffff);

        assert_eq!(scalar::sin(pos_zero).to_bits(), pos_zero.to_bits());
        assert_eq!(scalar::sin(neg_zero).to_bits(), neg_zero.to_bits());
        assert_eq!(scalar::sin(min_pos_subnormal).to_bits(), min_pos_subnormal.to_bits());
        assert_eq!(scalar::sin(min_neg_subnormal).to_bits(), min_neg_subnormal.to_bits());
        assert!(scalar::sin(Scalar::NAN).is_nan());
        assert!(scalar::sin(Scalar::INFINITY).is_nan());
        assert!(scalar::sin(Scalar::NEG_INFINITY).is_nan());

        assert_eq!(scalar::cos(pos_zero).to_bits(), 1.0_f64.to_bits());
        assert_eq!(scalar::cos(neg_zero).to_bits(), 1.0_f64.to_bits());
        assert_eq!(scalar::cos(min_pos_subnormal).to_bits(), 1.0_f64.to_bits());
        assert_eq!(scalar::cos(max_subnormal).to_bits(), 1.0_f64.to_bits());
        assert!(scalar::cos(Scalar::NAN).is_nan());
        assert!(scalar::cos(Scalar::INFINITY).is_nan());
        assert!(scalar::cos(Scalar::NEG_INFINITY).is_nan());

        for x in [pos_zero, neg_zero, min_pos_subnormal, min_neg_subnormal, max_subnormal] {
            let (s, c) = scalar::sin_cos(x);
            assert_eq!(s.to_bits(), scalar::sin(x).to_bits());
            assert_eq!(c.to_bits(), scalar::cos(x).to_bits());
        }
        for x in [Scalar::NAN, Scalar::INFINITY, Scalar::NEG_INFINITY] {
            let (s, c) = scalar::sin_cos(x);
            assert!(s.is_nan() && c.is_nan());
        }

        assert_eq!(scalar::tan(pos_zero).to_bits(), pos_zero.to_bits());
        assert_eq!(scalar::tan(neg_zero).to_bits(), neg_zero.to_bits());
        assert_eq!(scalar::tan(min_pos_subnormal).to_bits(), min_pos_subnormal.to_bits());
        assert!(scalar::tan(Scalar::NAN).is_nan());
        assert!(scalar::tan(Scalar::INFINITY).is_nan());
        assert!(scalar::tan(Scalar::NEG_INFINITY).is_nan());

        assert_eq!(scalar::tanh(pos_zero).to_bits(), pos_zero.to_bits());
        assert_eq!(scalar::tanh(neg_zero).to_bits(), neg_zero.to_bits());
        assert_eq!(scalar::tanh(min_pos_subnormal).to_bits(), min_pos_subnormal.to_bits());
        assert_eq!(scalar::tanh(min_neg_subnormal).to_bits(), min_neg_subnormal.to_bits());
        assert_eq!(scalar::tanh(Scalar::INFINITY).to_bits(), 1.0_f64.to_bits());
        assert_eq!(scalar::tanh(Scalar::NEG_INFINITY).to_bits(), (-1.0_f64).to_bits());
        assert!(scalar::tanh(Scalar::NAN).is_nan());

        assert_eq!(scalar::asin(pos_zero).to_bits(), pos_zero.to_bits());
        assert_eq!(scalar::asin(neg_zero).to_bits(), neg_zero.to_bits());
        assert_eq!(scalar::asin(min_pos_subnormal).to_bits(), min_pos_subnormal.to_bits());
        assert!(scalar::asin(1.5).is_nan());
        assert!(scalar::asin(Scalar::NAN).is_nan());
        assert!(scalar::asin(Scalar::INFINITY).is_nan());

        assert_eq!(scalar::acos(1.0).to_bits(), pos_zero.to_bits());
        assert!(scalar::acos(1.5).is_nan());
        assert!(scalar::acos(Scalar::NAN).is_nan());
        assert!(scalar::acos(Scalar::NEG_INFINITY).is_nan());

        assert_eq!(scalar::atan(pos_zero).to_bits(), pos_zero.to_bits());
        assert_eq!(scalar::atan(neg_zero).to_bits(), neg_zero.to_bits());
        assert_eq!(scalar::atan(min_pos_subnormal).to_bits(), min_pos_subnormal.to_bits());
        assert!(scalar::atan(Scalar::NAN).is_nan());
        assert_eq!(scalar::atan(Scalar::INFINITY), scalar::PI * 0.5);
        assert_eq!(scalar::atan(Scalar::NEG_INFINITY), -scalar::PI * 0.5);

        assert_eq!(scalar::atan2(pos_zero, 1.0).to_bits(), pos_zero.to_bits());
        assert_eq!(scalar::atan2(neg_zero, 1.0).to_bits(), neg_zero.to_bits());
        assert_eq!(scalar::atan2(pos_zero, -1.0).to_bits(), scalar::PI.to_bits());
        assert_eq!(scalar::atan2(neg_zero, -1.0).to_bits(), (-scalar::PI).to_bits());
        assert!(scalar::atan2(Scalar::NAN, 1.0).is_nan());
        assert!(scalar::atan2(1.0, Scalar::NAN).is_nan());

        assert_eq!(scalar::exp(pos_zero).to_bits(), 1.0_f64.to_bits());
        assert_eq!(scalar::exp(neg_zero).to_bits(), 1.0_f64.to_bits());
        assert_eq!(scalar::exp(min_pos_subnormal).to_bits(), 1.0_f64.to_bits());
        assert_eq!(scalar::exp(Scalar::INFINITY), Scalar::INFINITY);
        assert_eq!(scalar::exp(Scalar::NEG_INFINITY).to_bits(), pos_zero.to_bits());
        assert!(scalar::exp(Scalar::NAN).is_nan());

        assert_eq!(scalar::log1p(pos_zero).to_bits(), pos_zero.to_bits());
        assert_eq!(scalar::log1p(neg_zero).to_bits(), neg_zero.to_bits());
        assert_eq!(scalar::log1p(min_pos_subnormal).to_bits(), min_pos_subnormal.to_bits());
        assert_eq!(scalar::log1p(-1.0), Scalar::NEG_INFINITY);
        assert_eq!(scalar::log1p(Scalar::INFINITY), Scalar::INFINITY);
        assert!(scalar::log1p(-2.0).is_nan());
        assert!(scalar::log1p(Scalar::NAN).is_nan());

        assert_eq!(scalar::sqrt(pos_zero).to_bits(), pos_zero.to_bits());
        assert_eq!(scalar::sqrt(neg_zero).to_bits(), neg_zero.to_bits());
        assert_eq!(scalar::sqrt(Scalar::INFINITY), Scalar::INFINITY);
        assert!(scalar::sqrt(-1.0).is_nan());
        assert!(scalar::sqrt(Scalar::NAN).is_nan());
        assert!(scalar::sqrt(min_pos_subnormal) > 0.0 && scalar::sqrt(min_pos_subnormal).is_finite());

        assert_eq!(scalar::pow(2.0, -1074.0).to_bits(), 1);
        assert_eq!(scalar::pow(2.0, -1075.0).to_bits(), 0);
        assert_eq!(scalar::pow(-0.0, 2.0).to_bits(), pos_zero.to_bits());
        assert_eq!(scalar::pow(-0.0, 3.0).to_bits(), neg_zero.to_bits());
        assert_eq!(scalar::pow(0.5, Scalar::INFINITY).to_bits(), pos_zero.to_bits());
        assert_eq!(scalar::pow(0.5, Scalar::NEG_INFINITY), Scalar::INFINITY);
        assert_eq!(scalar::pow(Scalar::NAN, 0.0), 1.0);
        assert!(scalar::pow(2.0, Scalar::NAN).is_nan());
        assert!(scalar::pow(-2.0, 0.5).is_nan());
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

    #[test]
    fn mat3_and_vec3_handle_nonfinite_and_extreme_scales() {
        let inf_pivot = Mat3::new([
            [Scalar::INFINITY, 0.0, 0.0],
            [0.0, 1.0, 0.0],
            [0.0, 0.0, 1.0],
        ]);
        assert!(inf_pivot.solve_gaussian([1.0, 1.0, 1.0]).is_none());
        assert!(inf_pivot.solve_cramer([1.0, 1.0, 1.0]).is_none());
        let nan_rhs = Mat3::new([[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]);
        assert!(nan_rhs.solve_gaussian([Scalar::NAN, 1.0, 1.0]).is_none());
        assert!(nan_rhs.solve_cramer([Scalar::INFINITY, 1.0, 1.0]).is_none());

        let tiny = Mat3::new([[1e-12, 0.0, 0.0], [0.0, 1e-12, 0.0], [0.0, 0.0, 1e-12]]);
        let g_tiny = tiny
            .solve_gaussian([2e-12, 3e-12, 4e-12])
            .expect("scaled gaussian tiny");
        assert!((g_tiny[0] - 2.0).abs() < 1e-12);
        assert!((g_tiny[1] - 3.0).abs() < 1e-12);
        assert!((g_tiny[2] - 4.0).abs() < 1e-12);
        let c_tiny = tiny
            .solve_cramer([2e-12, 3e-12, 4e-12])
            .expect("scaled cramer tiny");
        assert!((c_tiny[0] - 2.0).abs() < 1e-12);

        let huge = Mat3::new([[1e200, 0.0, 0.0], [0.0, 1e200, 0.0], [0.0, 0.0, 1e200]]);
        let g_huge = huge
            .solve_gaussian([2e200, 3e200, 4e200])
            .expect("scaled gaussian huge");
        assert!((g_huge[0] - 2.0).abs() < 1e-12);
        let c_huge = huge
            .solve_cramer([2e200, 3e200, 4e200])
            .expect("scaled cramer huge");
        assert!((c_huge[0] - 2.0).abs() < 1e-12);

        let big_v = Vec3::new(3e200, 4e200, 0.0);
        assert!((big_v.length() - 5e200).abs() < 1e186);
        let unit_big = big_v.normalized();
        assert!((unit_big.x - 0.6).abs() < 1e-15);
        assert!((unit_big.y - 0.8).abs() < 1e-15);
        let max_v = Vec3::new(1e308, 1e308, 1e308);
        let unit_max = max_v.normalized();
        assert!(unit_max.is_finite());
        assert!((unit_max.length() - 1.0).abs() < 1e-15);
        let sub_v = Vec3::new(1e-315, 0.0, 0.0);
        assert_eq!(sub_v.normalized(), Vec3::new(1.0, 0.0, 0.0));
        assert!(!Vec3::new(Scalar::INFINITY, 0.0, 0.0).normalized().is_finite());
    }
}
