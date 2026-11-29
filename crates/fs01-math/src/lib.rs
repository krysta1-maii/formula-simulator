#![no_std]
//! Scalar primitives shared by the deterministic simulation crates.
//!
//! Vector, quaternion, matrix, and solver implementations intentionally live
//! outside this initial workspace boundary.

/// The only floating-point scalar used by physics and snapshot code.
pub type Scalar = f64;

/// Returns whether every scalar in the input is finite.
///
/// Empty slices return true. NaN and either infinity return false.
pub fn all_finite(values: &[Scalar]) -> bool {
    values.iter().all(|value| value.is_finite())
}

#[cfg(test)]
mod tests {
    use core::mem::size_of;

    use super::{all_finite, Scalar};

    #[test]
    fn scalar_is_binary64_and_finite_check_is_exact() {
        assert_eq!(size_of::<Scalar>(), 8);
        assert!(all_finite(&[]));
        assert!(all_finite(&[0.0, -0.0, 1.0, -1.0]));
        assert!(!all_finite(&[1.0, Scalar::NAN]));
        assert!(!all_finite(&[Scalar::INFINITY]));
        assert!(!all_finite(&[Scalar::NEG_INFINITY]));
    }
}
