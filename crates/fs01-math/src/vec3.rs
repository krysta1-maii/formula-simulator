use crate::{scalar, Quat, Scalar};

#[derive(Clone, Copy, Debug, Default, PartialEq)]
#[repr(C)]
pub struct Vec3 {
    pub x: Scalar,
    pub y: Scalar,
    pub z: Scalar,
}

impl Vec3 {
    #[inline]
    pub const fn new(x: Scalar, y: Scalar, z: Scalar) -> Self {
        Self { x, y, z }
    }
    #[inline]
    pub const fn zero() -> Self {
        Self::new(0.0, 0.0, 0.0)
    }
    #[allow(clippy::should_implement_trait)]
    #[inline]
    pub fn add(self, other: Self) -> Self {
        Self::new(self.x + other.x, self.y + other.y, self.z + other.z)
    }
    #[allow(clippy::should_implement_trait)]
    #[inline]
    pub fn sub(self, other: Self) -> Self {
        Self::new(self.x - other.x, self.y - other.y, self.z - other.z)
    }
    #[inline]
    pub fn scale(self, scale: Scalar) -> Self {
        Self::new(self.x * scale, self.y * scale, self.z * scale)
    }
    #[inline]
    pub fn dot(self, other: Self) -> Scalar {
        self.x * other.x + self.y * other.y + self.z * other.z
    }
    #[inline]
    pub fn cross(self, other: Self) -> Self {
        Self::new(
            self.y * other.z - self.z * other.y,
            self.z * other.x - self.x * other.z,
            self.x * other.y - self.y * other.x,
        )
    }
    #[inline]
    pub fn length(self) -> Scalar {
        scalar::js_hypot3(self.x, self.y, self.z)
    }
    #[inline]
    pub fn normalized(self) -> Self {
        if !self.is_finite() {
            return Self::new(Scalar::NAN, Scalar::NAN, Scalar::NAN);
        }
        let ax = self.x.abs();
        let ay = self.y.abs();
        let az = self.z.abs();
        let max = if ax > ay {
            if ax > az {
                ax
            } else {
                az
            }
        } else if ay > az {
            ay
        } else {
            az
        };
        if max == 0.0 {
            Self::zero()
        } else {
            let sx = self.x / max;
            let sy = self.y / max;
            let sz = self.z / max;
            let inv = 1.0 / scalar::sqrt(sx * sx + sy * sy + sz * sz);
            Self::new(sx * inv, sy * inv, sz * inv)
        }
    }
    #[inline]
    pub fn distance_to(self, other: Self) -> Scalar {
        self.sub(other).length()
    }
    #[inline]
    pub fn is_finite(self) -> bool {
        self.x.is_finite() && self.y.is_finite() && self.z.is_finite()
    }

    #[inline]
    pub fn apply_quat(self, q: Quat) -> Self {
        let ix = q.w * self.x + q.y * self.z - q.z * self.y;
        let iy = q.w * self.y + q.z * self.x - q.x * self.z;
        let iz = q.w * self.z + q.x * self.y - q.y * self.x;
        let iw = -q.x * self.x - q.y * self.y - q.z * self.z;
        Self::new(
            ix * q.w + iw * -q.x + iy * -q.z - iz * -q.y,
            iy * q.w + iw * -q.y + iz * -q.x - ix * -q.z,
            iz * q.w + iw * -q.z + ix * -q.y - iy * -q.x,
        )
    }
}
