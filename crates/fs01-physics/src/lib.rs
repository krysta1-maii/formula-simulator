#![no_std]
//! Domain boundaries for the deterministic physics core.
//!
//! This stage defines stable ordering only; it does not implement simulation,
//! configuration cleaning, trimming, or any other physics algorithm.

pub use fs01_math::Scalar;

/// Number of corners in every cross-boundary corner array.
pub const CORNER_COUNT: usize = 4;

/// A vehicle corner in the frozen FL, FR, RL, RR wire order.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub enum Corner {
    FrontLeft = 0,
    FrontRight = 1,
    RearLeft = 2,
    RearRight = 3,
}

impl Corner {
    /// All corners in their required serialization order.
    pub const ALL: [Self; CORNER_COUNT] = [
        Self::FrontLeft,
        Self::FrontRight,
        Self::RearLeft,
        Self::RearRight,
    ];

    /// Returns this corner's index in a cross-boundary array.
    #[must_use]
    pub const fn index(self) -> usize {
        self as usize
    }
}

/// Number of axles in every cross-boundary axle array.
pub const AXLE_COUNT: usize = 2;

/// A vehicle axle in the frozen front, rear wire order.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub enum Axle {
    Front = 0,
    Rear = 1,
}

impl Axle {
    /// Both axles in their required serialization order.
    pub const ALL: [Self; AXLE_COUNT] = [Self::Front, Self::Rear];

    /// Returns this axle's index in a cross-boundary array.
    #[must_use]
    pub const fn index(self) -> usize {
        self as usize
    }
}

#[cfg(test)]
mod tests {
    use super::{Axle, Corner};

    #[test]
    fn corner_order_matches_the_frozen_contract() {
        let indices: [usize; 4] = Corner::ALL.map(Corner::index);
        assert_eq!(indices, [0, 1, 2, 3]);
        assert_eq!(Corner::ALL[0], Corner::FrontLeft);
        assert_eq!(Corner::ALL[1], Corner::FrontRight);
        assert_eq!(Corner::ALL[2], Corner::RearLeft);
        assert_eq!(Corner::ALL[3], Corner::RearRight);
    }

    #[test]
    fn axle_order_matches_the_frozen_contract() {
        assert_eq!(Axle::ALL, [Axle::Front, Axle::Rear]);
        assert_eq!(Axle::ALL.map(Axle::index), [0, 1]);
    }
}
