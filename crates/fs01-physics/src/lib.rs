#![no_std]

#[cfg(any(feature = "wire", feature = "std", test))]
extern crate std;

pub use fs01_math::Scalar;
pub mod aero;
pub mod config;
pub mod curve;
pub mod driveline;
pub mod driver;
pub mod dynamics;
pub mod episode;
pub mod feasibility;
pub mod frame_pack;
#[cfg(feature = "wire")]
pub mod json_lite;
pub mod premapper;
pub mod preset_compare;
pub mod replay;
pub mod road;
pub mod selftest;
pub mod static_solver;
pub mod suspension;
pub mod sweep;
pub mod telemetry;
pub mod tire;
pub mod trim;
#[cfg(feature = "wire")]
pub mod wire;

pub use driver::{
    DriverRegulator, DriverRegulatorMode, DriverRegulatorParams, DriverRegulatorState,
};
pub use premapper::{
    evaluate_excitation_preview, DistanceMapTermination, ExcitationPreviewResult,
    ExcitationPreviewSample,
};
#[cfg(feature = "wire")]
pub use premapper::evaluate_excitation_preview_from_json;
pub use trim::{
    ActuatorCommand, InitialEquilibrium, InitialOperatingMode, LimitingAxle, TrimLimitExceeded,
};

pub const PROTOCOL_VERSION: u32 = 6;
pub const CORNER_COUNT: usize = 4;
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub enum Corner {
    FrontLeft = 0,
    FrontRight = 1,
    RearLeft = 2,
    RearRight = 3,
}
impl Corner {
    pub const ALL: [Self; CORNER_COUNT] = [
        Self::FrontLeft,
        Self::FrontRight,
        Self::RearLeft,
        Self::RearRight,
    ];
    #[must_use]
    pub const fn index(self) -> usize {
        self as usize
    }
}
pub const AXLE_COUNT: usize = 2;
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub enum Axle {
    Front = 0,
    Rear = 1,
}
impl Axle {
    pub const ALL: [Self; AXLE_COUNT] = [Self::Front, Self::Rear];
    #[must_use]
    pub const fn index(self) -> usize {
        self as usize
    }
}

#[cfg(test)]
mod tests {
    use super::{Axle, Corner};
    #[test]
    fn frozen_orders_are_stable() {
        assert_eq!(Corner::ALL.map(Corner::index), [0, 1, 2, 3]);
        assert_eq!(Axle::ALL.map(Axle::index), [0, 1]);
    }
}
