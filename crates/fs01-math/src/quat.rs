use crate::{scalar, Scalar, Vec3};

#[derive(Clone, Copy, Debug, PartialEq)]
#[repr(C)]
pub struct Quat {
    pub w: Scalar,
    pub x: Scalar,
    pub y: Scalar,
    pub z: Scalar,
}

impl Default for Quat {
    fn default() -> Self {
        Self::identity()
    }
}

impl Quat {
    #[inline]
    pub const fn identity() -> Self {
        Self::new(1.0, 0.0, 0.0, 0.0)
    }
    #[inline]
    pub const fn new(w: Scalar, x: Scalar, y: Scalar, z: Scalar) -> Self {
        Self { w, x, y, z }
    }
    #[inline]
    pub fn from_xyzw(x: Scalar, y: Scalar, z: Scalar, w: Scalar) -> Self {
        Self { w, x, y, z }
    }
    #[cfg_attr(not(target_arch = "wasm32"), inline)]
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn from_axis_angle(axis: Vec3, angle: Scalar) -> Self {
        let half = angle / 2.0;
        let s = scalar::sin(half);
        Self::new(scalar::cos(half), axis.x * s, axis.y * s, axis.z * s)
    }
    #[inline]
    pub fn conjugate(self) -> Self {
        Self::new(self.w, -self.x, -self.y, -self.z)
    }
    #[inline]
    pub fn inverse_unit(self) -> Self {
        self.conjugate()
    }
    #[cfg_attr(not(target_arch = "wasm32"), inline)]
    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn multiply(self, other: Self) -> Self {
        Self::new(
            self.w * other.w - self.x * other.x - self.y * other.y - self.z * other.z,
            self.x * other.w + self.w * other.x + self.y * other.z - self.z * other.y,
            self.y * other.w + self.w * other.y + self.z * other.x - self.x * other.z,
            self.z * other.w + self.w * other.z + self.x * other.y - self.y * other.x,
        )
    }
    #[inline]
    pub fn rotate(self, value: Vec3) -> Vec3 {
        value.apply_quat(self)
    }
    #[inline]
    pub fn is_finite(self) -> bool {
        self.w.is_finite() && self.x.is_finite() && self.y.is_finite() && self.z.is_finite()
    }
}
