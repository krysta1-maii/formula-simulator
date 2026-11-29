use core::mem::{align_of, size_of};

use fs01_physics::{Scalar, AXLE_COUNT, CORNER_COUNT};

/// Number of binary64 scalars in one core frame.
pub const CORE_FRAME_SCALAR_COUNT: usize = 144;
/// Size of one core frame in bytes.
pub const CORE_FRAME_BYTES: usize = 1152;
/// Number of binary64 scalars in one extension frame.
pub const EXTENSION_FRAME_SCALAR_COUNT: usize = 30;
/// Size of one extension frame in bytes.
pub const EXTENSION_FRAME_BYTES: usize = 240;
/// Combined size of a matching core and extension frame.
pub const FRAME_PAIR_BYTES: usize = CORE_FRAME_BYTES + EXTENSION_FRAME_BYTES;

/// Core real-time frame in the exact field order frozen by contract v5.
///
/// Sequence numbers, revisions, flags, and tire states are encoded as f64 at
/// the transport boundary. Their checked integer conversions are not part of
/// this layout-only stage.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FrameTransportBuffer {
    pub frame_seq: Scalar,
    pub sim_time: Scalar,
    pub geometry_revision: Scalar,
    pub setup_revision: Scalar,
    pub solver_flags: Scalar,
    pub body_pos: [Scalar; 3],
    pub body_quat: [Scalar; 4],
    pub vel_road: [Scalar; 3],
    pub omega_body: [Scalar; 3],
    pub accel_g: [Scalar; 2],
    pub ride_height_mm: [Scalar; AXLE_COUNT],
    pub wheel_pos: [Scalar; CORNER_COUNT * 3],
    pub wheel_quat: [Scalar; CORNER_COUNT * 4],
    pub wheel_angle: [Scalar; CORNER_COUNT],
    pub wheel_omega: [Scalar; CORNER_COUNT],
    pub contact_road: [Scalar; CORNER_COUNT * 3],
    pub rocker_angle: [Scalar; CORNER_COUNT],
    pub torsion_twist_deg: [Scalar; CORNER_COUNT],
    pub torsion_torque_nm: [Scalar; CORNER_COUNT],
    pub damper_len_m: [Scalar; CORNER_COUNT],
    pub motion_ratio: [Scalar; CORNER_COUNT],
    pub spring_f: [Scalar; CORNER_COUNT],
    pub damp_f: [Scalar; CORNER_COUNT],
    pub bump_f: [Scalar; CORNER_COUNT],
    pub arb_f: [Scalar; CORNER_COUNT],
    pub normal_load: [Scalar; CORNER_COUNT],
    pub rem_gap_mm: [Scalar; CORNER_COUNT],
    pub arb_twist_deg: [Scalar; AXLE_COUNT],
    pub arb_torque_nm: [Scalar; AXLE_COUNT],
    pub tire_fx: [Scalar; CORNER_COUNT],
    pub tire_fy: [Scalar; CORNER_COUNT],
    pub tire_fmax: [Scalar; CORNER_COUNT],
    pub tire_usage: [Scalar; CORNER_COUNT],
    pub tire_status_code: [Scalar; CORNER_COUNT],
    pub brake_disc_temp_c: [Scalar; CORNER_COUNT],
    pub aero_downforce_n: Scalar,
    pub aero_drag_n: Scalar,
}

impl FrameTransportBuffer {
    /// Creates an all-zero value without unsafe initialization.
    #[must_use]
    pub const fn zeroed() -> Self {
        Self {
            frame_seq: 0.0,
            sim_time: 0.0,
            geometry_revision: 0.0,
            setup_revision: 0.0,
            solver_flags: 0.0,
            body_pos: [0.0; 3],
            body_quat: [0.0; 4],
            vel_road: [0.0; 3],
            omega_body: [0.0; 3],
            accel_g: [0.0; 2],
            ride_height_mm: [0.0; AXLE_COUNT],
            wheel_pos: [0.0; CORNER_COUNT * 3],
            wheel_quat: [0.0; CORNER_COUNT * 4],
            wheel_angle: [0.0; CORNER_COUNT],
            wheel_omega: [0.0; CORNER_COUNT],
            contact_road: [0.0; CORNER_COUNT * 3],
            rocker_angle: [0.0; CORNER_COUNT],
            torsion_twist_deg: [0.0; CORNER_COUNT],
            torsion_torque_nm: [0.0; CORNER_COUNT],
            damper_len_m: [0.0; CORNER_COUNT],
            motion_ratio: [0.0; CORNER_COUNT],
            spring_f: [0.0; CORNER_COUNT],
            damp_f: [0.0; CORNER_COUNT],
            bump_f: [0.0; CORNER_COUNT],
            arb_f: [0.0; CORNER_COUNT],
            normal_load: [0.0; CORNER_COUNT],
            rem_gap_mm: [0.0; CORNER_COUNT],
            arb_twist_deg: [0.0; AXLE_COUNT],
            arb_torque_nm: [0.0; AXLE_COUNT],
            tire_fx: [0.0; CORNER_COUNT],
            tire_fy: [0.0; CORNER_COUNT],
            tire_fmax: [0.0; CORNER_COUNT],
            tire_usage: [0.0; CORNER_COUNT],
            tire_status_code: [0.0; CORNER_COUNT],
            brake_disc_temp_c: [0.0; CORNER_COUNT],
            aero_downforce_n: 0.0,
            aero_drag_n: 0.0,
        }
    }
}

impl Default for FrameTransportBuffer {
    fn default() -> Self {
        Self::zeroed()
    }
}

/// Lower-frequency telemetry paired with a core frame by its frame sequence.
///
/// This independent buffer deliberately has no duplicate sequence field.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FrameExtensionBuffer {
    pub cg_world: [Scalar; 3],
    pub proj_world: [Scalar; 3],
    pub euler_deg: [Scalar; 3],
    pub road_u_mm: [Scalar; CORNER_COUNT],
    pub rocker_residual_mm: [Scalar; CORNER_COUNT],
    pub tire_alpha_deg: [Scalar; CORNER_COUNT],
    pub tire_kappa: [Scalar; CORNER_COUNT],
    pub aero_cop_road: [Scalar; 3],
    pub aero_flap_rad: [Scalar; AXLE_COUNT],
}

impl FrameExtensionBuffer {
    /// Creates an all-zero value without unsafe initialization.
    #[must_use]
    pub const fn zeroed() -> Self {
        Self {
            cg_world: [0.0; 3],
            proj_world: [0.0; 3],
            euler_deg: [0.0; 3],
            road_u_mm: [0.0; CORNER_COUNT],
            rocker_residual_mm: [0.0; CORNER_COUNT],
            tire_alpha_deg: [0.0; CORNER_COUNT],
            tire_kappa: [0.0; CORNER_COUNT],
            aero_cop_road: [0.0; 3],
            aero_flap_rad: [0.0; AXLE_COUNT],
        }
    }
}

impl Default for FrameExtensionBuffer {
    fn default() -> Self {
        Self::zeroed()
    }
}

const _: () = assert!(size_of::<FrameTransportBuffer>() == CORE_FRAME_BYTES);
const _: () = assert!(align_of::<FrameTransportBuffer>() == 8);
const _: () = assert!(size_of::<FrameExtensionBuffer>() == EXTENSION_FRAME_BYTES);
const _: () = assert!(align_of::<FrameExtensionBuffer>() == 8);
const _: () = assert!(size_of::<Scalar>() == 8);
const _: () = assert!(FRAME_PAIR_BYTES == 1392);

#[cfg(test)]
mod tests {
    use core::mem::offset_of;

    use super::{
        FrameExtensionBuffer, FrameTransportBuffer, CORE_FRAME_BYTES, CORE_FRAME_SCALAR_COUNT,
        EXTENSION_FRAME_BYTES, EXTENSION_FRAME_SCALAR_COUNT, FRAME_PAIR_BYTES,
    };

    macro_rules! assert_scalar_offset {
        ($ty:ty, $field:ident, $index:expr) => {
            assert_eq!(
                offset_of!($ty, $field),
                $index * 8,
                concat!("incorrect offset for ", stringify!($field))
            );
        };
    }

    macro_rules! assert_array_offsets {
        ($frame:ident, $ty:ty, $field:ident, $start:expr, [$($index:literal),* $(,)?]) => {{
            let base = core::ptr::from_ref(&$frame).cast::<u8>() as usize;
            assert_eq!(
                offset_of!($ty, $field),
                $start * 8,
                concat!("incorrect start offset for ", stringify!($field))
            );
            $(
                let element = core::ptr::from_ref(&$frame.$field[$index]).cast::<u8>() as usize;
                assert_eq!(
                    element - base,
                    ($start + $index) * 8,
                    concat!(
                        "incorrect offset for ",
                        stringify!($field),
                        "[",
                        stringify!($index),
                        "]"
                    )
                );
            )*
        }};
    }

    #[test]
    fn core_layout_matches_every_frozen_scalar_index() {
        let core = FrameTransportBuffer::zeroed();

        assert_scalar_offset!(FrameTransportBuffer, frame_seq, 0);
        assert_scalar_offset!(FrameTransportBuffer, sim_time, 1);
        assert_scalar_offset!(FrameTransportBuffer, geometry_revision, 2);
        assert_scalar_offset!(FrameTransportBuffer, setup_revision, 3);
        assert_scalar_offset!(FrameTransportBuffer, solver_flags, 4);
        assert_array_offsets!(core, FrameTransportBuffer, body_pos, 5, [0, 1, 2]);
        assert_array_offsets!(core, FrameTransportBuffer, body_quat, 8, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, vel_road, 12, [0, 1, 2]);
        assert_array_offsets!(core, FrameTransportBuffer, omega_body, 15, [0, 1, 2]);
        assert_array_offsets!(core, FrameTransportBuffer, accel_g, 18, [0, 1]);
        assert_array_offsets!(core, FrameTransportBuffer, ride_height_mm, 20, [0, 1]);
        assert_array_offsets!(
            core,
            FrameTransportBuffer,
            wheel_pos,
            22,
            [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
        );
        assert_array_offsets!(
            core,
            FrameTransportBuffer,
            wheel_quat,
            34,
            [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]
        );
        assert_array_offsets!(core, FrameTransportBuffer, wheel_angle, 50, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, wheel_omega, 54, [0, 1, 2, 3]);
        assert_array_offsets!(
            core,
            FrameTransportBuffer,
            contact_road,
            58,
            [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
        );
        assert_array_offsets!(core, FrameTransportBuffer, rocker_angle, 70, [0, 1, 2, 3]);
        assert_array_offsets!(
            core,
            FrameTransportBuffer,
            torsion_twist_deg,
            74,
            [0, 1, 2, 3]
        );
        assert_array_offsets!(
            core,
            FrameTransportBuffer,
            torsion_torque_nm,
            78,
            [0, 1, 2, 3]
        );
        assert_array_offsets!(core, FrameTransportBuffer, damper_len_m, 82, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, motion_ratio, 86, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, spring_f, 90, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, damp_f, 94, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, bump_f, 98, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, arb_f, 102, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, normal_load, 106, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, rem_gap_mm, 110, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, arb_twist_deg, 114, [0, 1]);
        assert_array_offsets!(core, FrameTransportBuffer, arb_torque_nm, 116, [0, 1]);
        assert_array_offsets!(core, FrameTransportBuffer, tire_fx, 118, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, tire_fy, 122, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, tire_fmax, 126, [0, 1, 2, 3]);
        assert_array_offsets!(core, FrameTransportBuffer, tire_usage, 130, [0, 1, 2, 3]);
        assert_array_offsets!(
            core,
            FrameTransportBuffer,
            tire_status_code,
            134,
            [0, 1, 2, 3]
        );
        assert_array_offsets!(
            core,
            FrameTransportBuffer,
            brake_disc_temp_c,
            138,
            [0, 1, 2, 3]
        );
        assert_scalar_offset!(FrameTransportBuffer, aero_downforce_n, 142);
        assert_scalar_offset!(FrameTransportBuffer, aero_drag_n, 143);
    }

    #[test]
    fn extension_layout_matches_every_frozen_scalar_index() {
        let extension = FrameExtensionBuffer::zeroed();

        assert_array_offsets!(extension, FrameExtensionBuffer, cg_world, 0, [0, 1, 2]);
        assert_array_offsets!(extension, FrameExtensionBuffer, proj_world, 3, [0, 1, 2]);
        assert_array_offsets!(extension, FrameExtensionBuffer, euler_deg, 6, [0, 1, 2]);
        assert_array_offsets!(extension, FrameExtensionBuffer, road_u_mm, 9, [0, 1, 2, 3]);
        assert_array_offsets!(
            extension,
            FrameExtensionBuffer,
            rocker_residual_mm,
            13,
            [0, 1, 2, 3]
        );
        assert_array_offsets!(
            extension,
            FrameExtensionBuffer,
            tire_alpha_deg,
            17,
            [0, 1, 2, 3]
        );
        assert_array_offsets!(
            extension,
            FrameExtensionBuffer,
            tire_kappa,
            21,
            [0, 1, 2, 3]
        );
        assert_array_offsets!(
            extension,
            FrameExtensionBuffer,
            aero_cop_road,
            25,
            [0, 1, 2]
        );
        assert_array_offsets!(extension, FrameExtensionBuffer, aero_flap_rad, 28, [0, 1]);
    }

    #[test]
    fn zeroed_defaults_and_frozen_capacities_are_consistent() {
        assert_eq!(
            FrameTransportBuffer::default(),
            FrameTransportBuffer::zeroed()
        );
        assert_eq!(
            FrameExtensionBuffer::default(),
            FrameExtensionBuffer::zeroed()
        );
        assert_eq!(CORE_FRAME_SCALAR_COUNT * 8, CORE_FRAME_BYTES);
        assert_eq!(EXTENSION_FRAME_SCALAR_COUNT * 8, EXTENSION_FRAME_BYTES);
        assert_eq!(CORE_FRAME_BYTES + EXTENSION_FRAME_BYTES, FRAME_PAIR_BYTES);
    }
}
