use crate::Scalar;

pub const PI: Scalar = core::f64::consts::PI;

#[cfg_attr(not(target_arch = "wasm32"), inline(always))]
#[allow(clippy::excessive_precision)]
fn v8_kernel_sin(x: Scalar, y: Scalar, iy: i32) -> Scalar {
    const S1: Scalar = -1.66666666666666324348e-01;
    const S2: Scalar = 8.33333333332248946124e-03;
    const S3: Scalar = -1.98412698298579493134e-04;
    const S4: Scalar = 2.75573137070700676789e-06;
    const S5: Scalar = -2.50507602534068634195e-08;
    const S6: Scalar = 1.58969099521155010221e-10;
    let high = pow_high_word(x) & 0x7fff_ffff;
    if high < 0x3e40_0000 {
        return x;
    }
    let z = x * x;
    let v = z * x;
    let r = S2 + z * (S3 + z * (S4 + z * (S5 + z * S6)));
    if iy == 0 {
        x + v * (S1 + z * r)
    } else {
        x - ((z * (0.5 * y - v * r) - y) - v * S1)
    }
}

#[cfg_attr(not(target_arch = "wasm32"), inline(always))]
#[allow(clippy::excessive_precision)]
fn v8_kernel_cos(x: Scalar, y: Scalar) -> Scalar {
    const C1: Scalar = 4.16666666666666019037e-02;
    const C2: Scalar = -1.38888888888741095749e-03;
    const C3: Scalar = 2.48015872894767294178e-05;
    const C4: Scalar = -2.75573143513906633035e-07;
    const C5: Scalar = 2.08757232129817482790e-09;
    const C6: Scalar = -1.13596475577881948265e-11;
    let high = pow_high_word(x) & 0x7fff_ffff;
    if high < 0x3e40_0000 && x == 0.0 {
        return 1.0;
    }
    let z = x * x;
    let r = z * (C1 + z * (C2 + z * (C3 + z * (C4 + z * (C5 + z * C6)))));
    if high < 0x3fd3_3333 {
        return 1.0 - (0.5 * z - (z * r - x * y));
    }
    let qx = if high > 0x3fe9_0000 {
        0.28125
    } else {
        pow_with_high_word(0.0, (high - 0x0020_0000) as u32)
    };
    let iz = 0.5 * z - qx;
    let a = 1.0 - qx;
    a - (iz - (z * r - x * y))
}

/// ECMAScript Math.sin using the Node 22 / V8 12.4 ieee754 fdlibm kernels.
#[cfg_attr(not(target_arch = "wasm32"), inline(always))]
pub fn sin(value: Scalar) -> Scalar {
    let high = pow_high_word(value) & 0x7fff_ffff;
    if high <= 0x3fe9_21fb {
        return v8_kernel_sin(value, 0.0, 0);
    }
    sin_slow(value, high)
}

#[inline(never)]
#[allow(clippy::eq_op)]
fn sin_slow(value: Scalar, high: i32) -> Scalar {
    #[cfg(target_arch = "wasm32")]
    {
        let _ = high;
        js_sys::Math::sin(value)
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        if high >= 0x7ff0_0000 {
            return value - value;
        }
        let (n, y) = v8_rem_pio2(value);
        match n & 3 {
            0 => v8_kernel_sin(y[0], y[1], 1),
            1 => v8_kernel_cos(y[0], y[1]),
            2 => -v8_kernel_sin(y[0], y[1], 1),
            _ => -v8_kernel_cos(y[0], y[1]),
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
#[allow(clippy::excessive_precision, clippy::approx_constant, clippy::eq_op)]
fn v8_rem_pio2(x: Scalar) -> (i32, [Scalar; 2]) {
    const NPIO2_HW: &[i32] = &[
        0x3FF921FB, 0x400921FB, 0x4012D97C, 0x401921FB, 0x401F6A7A, 0x4022D97C, 0x4025FDBB,
        0x402921FB, 0x402C463A, 0x402F6A7A, 0x4031475C, 0x4032D97C, 0x40346B9C, 0x4035FDBB,
        0x40378FDB, 0x403921FB, 0x403AB41B, 0x403C463A, 0x403DD85A, 0x403F6A7A, 0x40407E4C,
        0x4041475C, 0x4042106C, 0x4042D97C, 0x4043A28C, 0x40446B9C, 0x404534AC, 0x4045FDBB,
        0x4046C6CB, 0x40478FDB, 0x404858EB, 0x404921FB,
    ];
    const INV_PIO2: Scalar = 6.36619772367581382433e-01;
    const PIO2_1: Scalar = 1.57079632673412561417e+00;
    const PIO2_1T: Scalar = 6.07710050650619224932e-11;
    const PIO2_2: Scalar = 6.07710050630396597660e-11;
    const PIO2_2T: Scalar = 2.02226624879595063154e-21;

    let hx = pow_high_word(x);
    let ix = hx & 0x7fff_ffff;
    if ix <= 0x3fe9_21fb {
        return (0, [x, 0.0]);
    }
    let y0: Scalar;
    let y1: Scalar;
    if ix < 0x4002_d97c {
        if hx > 0 {
            let mut z = x - PIO2_1;
            if ix != 0x3ff9_21fb {
                y0 = z - PIO2_1T;
                y1 = (z - y0) - PIO2_1T;
            } else {
                z -= PIO2_2;
                y0 = z - PIO2_2T;
                y1 = (z - y0) - PIO2_2T;
            }
            return (1, [y0, y1]);
        }
        let mut z = x + PIO2_1;
        if ix != 0x3ff9_21fb {
            y0 = z + PIO2_1T;
            y1 = (z - y0) + PIO2_1T;
        } else {
            z += PIO2_2;
            y0 = z + PIO2_2T;
            y1 = (z - y0) + PIO2_2T;
        }
        return (-1, [y0, y1]);
    }
    if ix <= 0x4139_21fb {
        let t = x.abs();
        let n = (t * INV_PIO2 + 0.5) as i32;
        let n_float = n as Scalar;
        let mut r = t - n_float * PIO2_1;
        let mut w = n_float * PIO2_1T;
        if n < 32 && ix != NPIO2_HW[(n - 1) as usize] {
            y0 = r - w;
        } else {
            (y0, r, w) = v8_rem_pio2_medium_cancel(ix, n_float, r, w);
        }
        y1 = (r - y0) - w;
        if hx < 0 {
            return (-n, [-y0, -y1]);
        }
        return (n, [y0, y1]);
    }
    if ix >= 0x7ff0_0000 {
        let nan = x - x;
        return (0, [nan, nan]);
    }

    v8_rem_pio2_huge(x, hx, ix)
}

#[cfg(not(target_arch = "wasm32"))]
#[cold]
#[inline(never)]
#[allow(clippy::excessive_precision)]
fn v8_rem_pio2_medium_cancel(
    ix: i32,
    n_float: Scalar,
    mut r: Scalar,
    mut w: Scalar,
) -> (Scalar, Scalar, Scalar) {
    const PIO2_2: Scalar = 6.07710050630396597660e-11;
    const PIO2_2T: Scalar = 2.02226624879595063154e-21;
    const PIO2_3: Scalar = 2.02226624871116645580e-21;
    const PIO2_3T: Scalar = 8.47842766036889956997e-32;
    let j = ix >> 20;
    let mut y0 = r - w;
    let mut high = pow_high_word(y0) as u32;
    let mut i = j - ((high >> 20) & 0x7ff) as i32;
    if i > 16 {
        let t = r;
        w = n_float * PIO2_2;
        r = t - w;
        w = n_float * PIO2_2T - ((t - r) - w);
        y0 = r - w;
        high = pow_high_word(y0) as u32;
        i = j - ((high >> 20) & 0x7ff) as i32;
        if i > 49 {
            let t = r;
            w = n_float * PIO2_3;
            r = t - w;
            w = n_float * PIO2_3T - ((t - r) - w);
            y0 = r - w;
        }
    }
    (y0, r, w)
}

#[cfg(not(target_arch = "wasm32"))]
#[cold]
#[inline(never)]
#[allow(clippy::excessive_precision, clippy::approx_constant)]
fn v8_rem_pio2_huge(x: Scalar, hx: i32, ix: i32) -> (i32, [Scalar; 2]) {
    const TWO_OVER_PI: &[i32] = &[
        0xA2F983, 0x6E4E44, 0x1529FC, 0x2757D1, 0xF534DD, 0xC0DB62, 0x95993C, 0x439041, 0xFE5163,
        0xABDEBB, 0xC561B7, 0x246E3A, 0x424DD2, 0xE00649, 0x2EEA09, 0xD1921C, 0xFE1DEB, 0x1CB129,
        0xA73EE8, 0x8235F5, 0x2EBB44, 0x84E99C, 0x7026B4, 0x5F7E41, 0x3991D6, 0x398353, 0x39F49C,
        0x845F8B, 0xBDF928, 0x3B1FF8, 0x97FFDE, 0x05980F, 0xEF2F11, 0x8B5A0A, 0x6D1F6D, 0x367ECF,
        0x27CB09, 0xB74F46, 0x3F669E, 0x5FEA2D, 0x7527BA, 0xC7EBE5, 0xF17B3D, 0x0739F7, 0x8A5292,
        0xEA6BFB, 0x5FB11F, 0x8D5D08, 0x560330, 0x46FC7B, 0x6BABF0, 0xCFBC20, 0x9AF436, 0x1DA9E3,
        0x91615E, 0xE61B08, 0x659985, 0x5F14A0, 0x68408D, 0xFFD880, 0x4D7327, 0x310606, 0x1556CA,
        0x73A8C9, 0x60E27B, 0xC08C6B,
    ];
    const TWO24: Scalar = 1.67772160000000000000e+07;

    let mut y = [0.0; 3];
    let low = x.to_bits() as u32;
    let mut z = pow_with_low_word(0.0, low);
    let e0 = (ix >> 20) - 1046;
    z = pow_with_high_word(z, (ix - ((e0 as u32) << 20) as i32) as u32);
    let mut tx = [0.0; 3];
    for item in tx.iter_mut().take(2) {
        *item = (z as i32) as Scalar;
        z = (z - *item) * TWO24;
    }
    tx[2] = z;
    let mut nx = 3;
    while tx[nx - 1] == 0.0 {
        nx -= 1;
    }
    let n = v8_kernel_rem_pio2(&tx, &mut y, e0, nx, 2, TWO_OVER_PI);
    if hx < 0 {
        return (-n, [-y[0], -y[1]]);
    }
    (n, [y[0], y[1]])
}

#[cfg(not(target_arch = "wasm32"))]
#[allow(
    clippy::excessive_precision,
    clippy::needless_range_loop,
    clippy::comparison_chain,
    clippy::explicit_counter_loop
)]
fn v8_kernel_rem_pio2(
    x: &[Scalar; 3],
    y: &mut [Scalar; 3],
    e0: i32,
    nx: usize,
    prec: usize,
    ipio2: &[i32],
) -> i32 {
    const INIT_JK: [usize; 4] = [2, 3, 4, 6];
    const PIO2: [Scalar; 8] = [
        1.57079625129699707031e+00,
        7.54978941586159635335e-08,
        5.39030252995776476554e-15,
        3.28200341580791294123e-22,
        1.27065575308067607349e-29,
        1.22933308981111328932e-36,
        2.73370053816464559624e-44,
        2.16741683877804819444e-51,
    ];
    const TWO24: Scalar = 1.67772160000000000000e+07;
    const TWON24: Scalar = 5.96046447753906250000e-08;

    let jk = INIT_JK[prec];
    let jp = jk;
    let jx = nx - 1;
    let mut jv = (e0 - 3) / 24;
    if jv < 0 {
        jv = 0;
    }
    let jv = jv as usize;
    let mut q0 = e0 - 24 * (jv as i32 + 1);
    let mut iq = [0_i32; 20];
    let mut f = [0.0; 20];
    let mut fq = [0.0; 20];
    let mut q = [0.0; 20];

    let mut j = jv as i32 - jx as i32;
    let m = jx + jk;
    for item in f.iter_mut().take(m + 1) {
        *item = if j < 0 {
            0.0
        } else {
            ipio2[j as usize] as Scalar
        };
        j += 1;
    }
    for (i, item) in q.iter_mut().enumerate().take(jk + 1) {
        let mut fw = 0.0;
        for j in 0..=jx {
            fw += x[j] * f[jx + i - j];
        }
        *item = fw;
    }

    let mut jz = jk;
    let result = 'recompute: loop {
        let mut i = 0;
        let mut j = jz;
        let mut z = q[jz];
        while j > 0 {
            let fw = (TWON24 * z) as i32 as Scalar;
            iq[i] = (z - TWO24 * fw) as i32;
            z = q[j - 1] + fw;
            i += 1;
            j -= 1;
        }

        z = pow_scalbn(z, q0);
        #[cfg(feature = "std")]
        {
            z -= 8.0 * (z * 0.125).floor();
        }
        #[cfg(not(feature = "std"))]
        {
            z -= 8.0 * libm::floor(z * 0.125);
        }
        let mut n = z as i32;
        z -= n as Scalar;
        let mut ih = 0;
        if q0 > 0 {
            let i = iq[jz - 1] >> (24 - q0);
            n += i;
            iq[jz - 1] -= i << (24 - q0);
            ih = iq[jz - 1] >> (23 - q0);
        } else if q0 == 0 {
            ih = iq[jz - 1] >> 23;
        } else if z >= 0.5 {
            ih = 2;
        }

        if ih > 0 {
            n += 1;
            let mut carry = 0;
            for item in iq.iter_mut().take(jz) {
                let j = *item;
                if carry == 0 {
                    if j != 0 {
                        carry = 1;
                        *item = 0x100_0000 - j;
                    }
                } else {
                    *item = 0xff_ffff - j;
                }
            }
            if q0 > 0 {
                match q0 {
                    1 => iq[jz - 1] &= 0x7f_ffff,
                    2 => iq[jz - 1] &= 0x3f_ffff,
                    _ => {}
                }
            }
            if ih == 2 {
                z = 1.0 - z;
                if carry != 0 {
                    z -= pow_scalbn(1.0, q0);
                }
            }
        }

        if z == 0.0 {
            let mut j = 0;
            for i in (jk..jz).rev() {
                j |= iq[i];
            }
            if j == 0 {
                let mut k = 1;
                while k <= jk && iq[jk - k] == 0 {
                    k += 1;
                }
                for i in jz + 1..=jz + k {
                    f[jx + i] = ipio2[jv + i] as Scalar;
                    let mut fw = 0.0;
                    for j in 0..=jx {
                        fw += x[j] * f[jx + i - j];
                    }
                    q[i] = fw;
                }
                jz += k;
                continue 'recompute;
            }
        }

        if z == 0.0 {
            jz -= 1;
            q0 -= 24;
            while iq[jz] == 0 {
                jz -= 1;
                q0 -= 24;
            }
        } else {
            z = pow_scalbn(z, -q0);
            if z >= TWO24 {
                let fw = (TWON24 * z) as i32 as Scalar;
                iq[jz] = (z - TWO24 * fw) as i32;
                jz += 1;
                q0 += 24;
                iq[jz] = fw as i32;
            } else {
                iq[jz] = z as i32;
            }
        }

        let mut fw = pow_scalbn(1.0, q0);
        for i in (0..=jz).rev() {
            q[i] = fw * iq[i] as Scalar;
            fw *= TWON24;
        }
        for i in (0..=jz).rev() {
            let mut fw = 0.0;
            let mut k = 0;
            while k <= jp && k <= jz - i {
                fw += PIO2[k] * q[i + k];
                k += 1;
            }
            fq[jz - i] = fw;
        }

        match prec {
            0 => {
                let mut fw = 0.0;
                for i in (0..=jz).rev() {
                    fw += fq[i];
                }
                y[0] = if ih == 0 { fw } else { -fw };
            }
            1 | 2 => {
                let mut fw = 0.0;
                for i in (0..=jz).rev() {
                    fw += fq[i];
                }
                y[0] = if ih == 0 { fw } else { -fw };
                fw = fq[0] - fw;
                for item in fq.iter().take(jz + 1).skip(1) {
                    fw += *item;
                }
                y[1] = if ih == 0 { fw } else { -fw };
            }
            3 => {
                for i in (1..=jz).rev() {
                    let fw = fq[i - 1] + fq[i];
                    fq[i] += fq[i - 1] - fw;
                    fq[i - 1] = fw;
                }
                for i in (2..=jz).rev() {
                    let fw = fq[i - 1] + fq[i];
                    fq[i] += fq[i - 1] - fw;
                    fq[i - 1] = fw;
                }
                let mut fw = 0.0;
                for i in (2..=jz).rev() {
                    fw += fq[i];
                }
                if ih == 0 {
                    y[0] = fq[0];
                    y[1] = fq[1];
                    y[2] = fw;
                } else {
                    y[0] = -fq[0];
                    y[1] = -fq[1];
                    y[2] = -fw;
                }
            }
            _ => unreachable!(),
        }
        break n & 7;
    };
    result
}

/// ECMAScript Math.cos using the same V8 reduction and kernels as sin.
#[cfg_attr(not(target_arch = "wasm32"), inline(always))]
pub fn cos(value: Scalar) -> Scalar {
    let high = pow_high_word(value) & 0x7fff_ffff;
    if high <= 0x3fe9_21fb {
        return v8_kernel_cos(value, 0.0);
    }
    cos_slow(value, high)
}

#[inline(never)]
#[allow(clippy::eq_op)]
fn cos_slow(value: Scalar, high: i32) -> Scalar {
    #[cfg(target_arch = "wasm32")]
    {
        let _ = high;
        js_sys::Math::cos(value)
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        if high >= 0x7ff0_0000 {
            return value - value;
        }
        let (n, y) = v8_rem_pio2(value);
        match n & 3 {
            0 => v8_kernel_cos(y[0], y[1]),
            1 => -v8_kernel_sin(y[0], y[1], 1),
            2 => -v8_kernel_cos(y[0], y[1]),
            _ => v8_kernel_sin(y[0], y[1], 1),
        }
    }
}

/// Bit-exact `(sin(value), cos(value))` sharing a single range reduction.
#[cfg_attr(not(target_arch = "wasm32"), inline(always))]
pub fn sin_cos(value: Scalar) -> (Scalar, Scalar) {
    let high = pow_high_word(value) & 0x7fff_ffff;
    if high <= 0x3fe9_21fb {
        return (v8_kernel_sin(value, 0.0, 0), v8_kernel_cos(value, 0.0));
    }
    sin_cos_slow(value, high)
}

#[inline]
#[allow(clippy::eq_op)]
fn sin_cos_slow(value: Scalar, high: i32) -> (Scalar, Scalar) {
    #[cfg(target_arch = "wasm32")]
    {
        let _ = high;
        (js_sys::Math::sin(value), js_sys::Math::cos(value))
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        if high >= 0x7ff0_0000 {
            let nan = value - value;
            return (nan, nan);
        }
        let (n, y) = v8_rem_pio2(value);
        match n & 3 {
            0 => (v8_kernel_sin(y[0], y[1], 1), v8_kernel_cos(y[0], y[1])),
            1 => (v8_kernel_cos(y[0], y[1]), -v8_kernel_sin(y[0], y[1], 1)),
            2 => (-v8_kernel_sin(y[0], y[1], 1), -v8_kernel_cos(y[0], y[1])),
            _ => (-v8_kernel_cos(y[0], y[1]), v8_kernel_sin(y[0], y[1], 1)),
        }
    }
}
#[cfg(target_arch = "wasm32")]
#[inline(always)]
pub fn asin(value: Scalar) -> Scalar {
    js_sys::Math::asin(value)
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
pub fn asin(value: Scalar) -> Scalar {
    libm::asin(value)
}

#[cfg(target_arch = "wasm32")]
#[inline(always)]
pub fn acos(value: Scalar) -> Scalar {
    js_sys::Math::acos(value)
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
pub fn acos(value: Scalar) -> Scalar {
    libm::acos(value)
}
#[cfg(target_arch = "wasm32")]
#[inline(always)]
pub fn atan2(y: Scalar, x: Scalar) -> Scalar {
    if y == 0.0 && x > 0.0 {
        return y;
    }
    js_sys::Math::atan2(y, x)
}

#[cfg(not(target_arch = "wasm32"))]
#[inline(always)]
pub fn atan2(y: Scalar, x: Scalar) -> Scalar {
    if y == 0.0 && x > 0.0 {
        return y;
    }
    libm::atan2(y, x)
}

#[cfg(target_arch = "wasm32")]
#[inline(always)]
pub fn atan(value: Scalar) -> Scalar {
    js_sys::Math::atan(value)
}

#[cfg(not(target_arch = "wasm32"))]
#[inline]
pub fn atan(value: Scalar) -> Scalar {
    libm::atan(value)
}
#[cfg(not(target_arch = "wasm32"))]
#[allow(clippy::excessive_precision)]
fn v8_kernel_tan(mut x: Scalar, mut y: Scalar, odd: i32) -> Scalar {
    const T: [Scalar; 13] = [
        3.333_333_333_333_340_919_86e-01,
        1.333_333_333_332_012_426_99e-01,
        5.396_825_397_622_605_213_77e-02,
        2.186_948_829_485_954_245_99e-02,
        8.863_239_823_599_300_057_37e-03,
        3.592_079_107_591_312_353_56e-03,
        1.456_209_454_325_290_255_16e-03,
        5.880_412_408_202_640_968_74e-04,
        2.464_631_348_184_699_068_12e-04,
        7.817_944_429_395_570_923_00e-05,
        7.140_724_913_826_081_903_05e-05,
        -1.855_863_748_552_754_566_54e-05,
        2.590_730_518_636_337_128_84e-05,
    ];
    #[allow(clippy::approx_constant)]
    const PIO4: Scalar = 7.853_981_633_974_482_789_99e-01;
    const PIO4_LO: Scalar = 3.061_616_997_868_383_017_93e-17;
    let hx = (x.to_bits() >> 32) as u32;
    let big = (hx & 0x7fff_ffff) >= 0x3fe5_9428;
    if big {
        if (hx >> 31) != 0 {
            x = -x;
            y = -y;
        }
        x = (PIO4 - x) + (PIO4_LO - y);
        y = 0.0;
    }
    let z = x * x;
    let w = z * z;
    let r = T[1] + w * (T[3] + w * (T[5] + w * (T[7] + w * (T[9] + w * T[11]))));
    let v = z * (T[2] + w * (T[4] + w * (T[6] + w * (T[8] + w * (T[10] + w * T[12])))));
    let s = z * x;
    let r = y + z * (s * (r + v) + y) + s * T[0];
    let w = x + r;
    if big {
        let s = 1.0 - 2.0 * odd as Scalar;
        let v = s - 2.0 * (x + (r - w * w / (w + s)));
        return if (hx >> 31) != 0 { -v } else { v };
    }
    if odd == 0 {
        return w;
    }
    let w0 = pow_with_low_word(w, 0);
    let v = r - (w0 - x);
    let a = -1.0 / w;
    let a0 = pow_with_low_word(a, 0);
    a0 + a * (1.0 + a0 * w0 + a0 * v)
}

#[cfg(target_arch = "wasm32")]
#[inline(always)]
pub fn tan(value: Scalar) -> Scalar {
    js_sys::Math::tan(value)
}

#[cfg(not(target_arch = "wasm32"))]
#[allow(clippy::eq_op)]
pub fn tan(value: Scalar) -> Scalar {
    let ix = (value.to_bits() >> 32) as u32 & 0x7fff_ffff;
    if ix <= 0x3fe9_21fb {
        if ix < 0x3e40_0000 {
            return value;
        }
        return v8_kernel_tan(value, 0.0, 0);
    }
    if ix >= 0x7ff0_0000 {
        return value - value;
    }
    let (n, y) = v8_rem_pio2(value);
    v8_kernel_tan(y[0], y[1], n & 1)
}
#[cfg(not(target_arch = "wasm32"))]
#[allow(clippy::excessive_precision)]
fn v8_expm1(mut x: Scalar) -> Scalar {
    const O_THRESHOLD: Scalar = 7.097_827_128_933_839_730_96e2;
    const LN2_HI: Scalar = 6.931_471_803_691_238_164_90e-01;
    const LN2_LO: Scalar = 1.908_214_929_270_587_700_02e-10;
    const INV_LN2: Scalar = core::f64::consts::LOG2_E;
    const Q1: Scalar = -3.333_333_333_333_313_164_28e-02;
    const Q2: Scalar = 1.587_301_587_254_814_601_65e-03;
    const Q3: Scalar = -7.936_507_578_674_879_424_73e-05;
    const Q4: Scalar = 4.008_217_827_329_362_395_52e-06;
    const Q5: Scalar = -2.010_992_181_836_243_713_26e-07;

    let hi: Scalar;
    let lo: Scalar;
    let k: i32;
    let c: Scalar;
    let mut ui = x.to_bits();
    let hx = ((ui >> 32) & 0x7fff_ffff) as u32;
    let sign = (ui >> 63) as i32;
    if hx >= 0x4043_687a {
        if x.is_nan() {
            return x;
        }
        if sign != 0 {
            return -1.0;
        }
        if x > O_THRESHOLD {
            x *= f64::from_bits(0x7fe0_0000_0000_0000);
            return x;
        }
    }

    if hx > 0x3fd6_2e42 {
        if hx < 0x3ff0_a2b2 {
            if sign == 0 {
                hi = x - LN2_HI;
                lo = LN2_LO;
                k = 1;
            } else {
                hi = x + LN2_HI;
                lo = -LN2_LO;
                k = -1;
            }
        } else {
            k = (INV_LN2 * x + if sign != 0 { -0.5 } else { 0.5 }) as i32;
            let t = k as Scalar;
            hi = x - t * LN2_HI;
            lo = t * LN2_LO;
        }
        x = hi - lo;
        c = (hi - x) - lo;
    } else if hx < 0x3c90_0000 {
        return x;
    } else {
        c = 0.0;
        k = 0;
    }

    let hfx = 0.5 * x;
    let hxs = x * hfx;
    let r1 = 1.0 + hxs * (Q1 + hxs * (Q2 + hxs * (Q3 + hxs * (Q4 + hxs * Q5))));
    let t = 3.0 - r1 * hfx;
    let mut e = hxs * ((r1 - t) / (6.0 - x * t));
    if k == 0 {
        return x - (x * e - hxs);
    }
    e = x * (e - c) - c;
    e -= hxs;
    if k == -1 {
        return 0.5 * (x - e) - 0.5;
    }
    if k == 1 {
        if x < -0.25 {
            return -2.0 * (e - (x + 0.5));
        }
        return 1.0 + 2.0 * (x - e);
    }

    ui = ((0x3ff + k) as u64) << 52;
    let twopk = f64::from_bits(ui);
    if !(0..=56).contains(&k) {
        let mut y = x - e + 1.0;
        if k == 1024 {
            y = y * 2.0 * f64::from_bits(0x7fe0_0000_0000_0000);
        } else {
            y *= twopk;
        }
        return y - 1.0;
    }
    ui = ((0x3ff - k) as u64) << 52;
    let uf = f64::from_bits(ui);
    if k < 20 {
        (x - e + (1.0 - uf)) * twopk
    } else {
        (x - (e + uf) + 1.0) * twopk
    }
}

#[cfg(target_arch = "wasm32")]
#[inline(always)]
pub fn tanh(value: Scalar) -> Scalar {
    js_sys::Math::tanh(value)
}

/// ECMAScript Math.tanh using the Node 22 / V8 12.4 ieee754 kernel.
#[cfg(not(target_arch = "wasm32"))]
pub fn tanh(value: Scalar) -> Scalar {
    let bits = value.to_bits();
    let negative = bits >> 63 != 0;
    let high = ((bits >> 32) as u32) & 0x7fff_ffff;
    if high >= 0x7ff0_0000 {
        if value.is_nan() {
            return value;
        }
        return if negative { -1.0 } else { 1.0 };
    }
    let x = f64::from_bits(bits & 0x7fff_ffff_ffff_ffff);
    if high >= 0x4036_0000 {
        return if negative { -1.0 } else { 1.0 };
    }
    if high < 0x3e30_0000 {
        return value;
    }
    let z = if high >= 0x3ff0_0000 {
        let t = v8_expm1(2.0 * x);
        1.0 - 2.0 / (t + 2.0)
    } else {
        let t = v8_expm1(-2.0 * x);
        -t / (t + 2.0)
    };
    if negative {
        -z
    } else {
        z
    }
}

#[cfg(target_arch = "wasm32")]
#[inline(always)]
pub fn exp(x: Scalar) -> Scalar {
    if x == 0.0 {
        return 1.0;
    }
    js_sys::Math::exp(x)
}

/// ECMAScript Math.exp using the Node 22 / V8 12.4 ieee754 fdlibm kernel.
#[cfg(not(target_arch = "wasm32"))]
#[allow(clippy::excessive_precision)]
pub fn exp(mut x: Scalar) -> Scalar {
    const LN2_HI: Scalar = 6.931_471_803_691_238_164_90e-01;
    const LN2_LO: Scalar = 1.908_214_929_270_587_700_02e-10;
    const INV_LN2: Scalar = core::f64::consts::LOG2_E;
    const P1: Scalar = 1.666_666_666_666_660_190_37e-01;
    const P2: Scalar = -2.777_777_777_701_559_338_42e-03;
    const P3: Scalar = 6.613_756_321_437_934_361_17e-05;
    const P4: Scalar = -1.653_390_220_546_525_153_90e-06;
    const P5: Scalar = 4.138_136_797_057_238_460_39e-08;

    let hi: Scalar;
    let lo: Scalar;
    let k: i32;
    let mut hx = (x.to_bits() >> 32) as u32;
    let sign = (hx >> 31) as i32;
    hx &= 0x7fff_ffff;

    if hx >= 0x4086_232b {
        if x.is_nan() {
            return x;
        }
        if x > 709.782_712_893_383_973_096 {
            x *= f64::from_bits(0x7fe0_0000_0000_0000);
            return x;
        }
        if x < -708.396_418_532_264_106_22 {
            // V8 only forces a floating-point exception here; omitting that
            // flag does not change the returned binary64 value.
            if x < -745.133_219_101_941_108_42 {
                return 0.0;
            }
        }
    }

    if hx > 0x3fd6_2e42 {
        if hx >= 0x3ff0_a2b2 {
            k = (INV_LN2 * x + if sign == 0 { 0.5 } else { -0.5 }) as i32;
        } else {
            k = 1 - sign - sign;
        }
        hi = x - k as Scalar * LN2_HI;
        lo = k as Scalar * LN2_LO;
        x = hi - lo;
    } else if hx > 0x3e30_0000 {
        k = 0;
        hi = x;
        lo = 0.0;
    } else {
        return 1.0 + x;
    }

    let xx = x * x;
    let c = x - xx * (P1 + xx * (P2 + xx * (P3 + xx * (P4 + xx * P5))));
    let y = 1.0 + (x * c / (2.0 - c) - lo + hi);
    if k == 0 {
        y
    } else {
        pow_scalbn(y, k)
    }
}

#[cfg(target_arch = "wasm32")]
#[inline(always)]
pub fn log1p(value: Scalar) -> Scalar {
    js_sys::Math::log1p(value)
}

/// ECMAScript Math.log1p using the Node 22 / V8 12.4 ieee754 fdlibm kernel.
#[cfg(not(target_arch = "wasm32"))]
#[allow(clippy::excessive_precision)]
pub fn log1p(value: Scalar) -> Scalar {
    const LN2_HI: Scalar = 6.931_471_803_691_238_164_90e-01;
    const LN2_LO: Scalar = 1.908_214_929_270_587_700_02e-10;
    const LP1: Scalar = 6.666_666_666_666_735_130e-01;
    const LP2: Scalar = 3.999_999_999_940_941_908e-01;
    const LP3: Scalar = 2.857_142_874_366_239_149e-01;
    const LP4: Scalar = 2.222_219_843_214_978_396e-01;
    const LP5: Scalar = 1.818_357_216_161_805_012e-01;
    const LP6: Scalar = 1.531_383_769_920_937_332e-01;
    const LP7: Scalar = 1.479_819_860_511_658_591e-01;
    let x = value;
    let hx = (x.to_bits() >> 32) as u32 as i32;
    let ax = (hx as u32) & 0x7fff_ffff;
    let mut k = 1_i32;
    let mut f = 0.0;
    let mut c = 0.0;
    let mut hu = 0_u32;
    let mut u;
    if hx < 0x3fda_827a {
        if ax >= 0x3ff0_0000 {
            if x == -1.0 {
                return Scalar::NEG_INFINITY;
            }
            return Scalar::NAN;
        }
        if ax < 0x3e20_0000 {
            if ax < 0x3c90_0000 {
                return x;
            }
            return x - x * x * 0.5;
        }
        if hx > 0 || hx <= 0xbfd2_bec4_u32 as i32 {
            k = 0;
            f = x;
            hu = 1;
        }
    }
    if hx >= 0x7ff0_0000 {
        return x + x;
    }
    if k != 0 {
        if hx < 0x4340_0000 {
            u = 1.0 + x;
            hu = (u.to_bits() >> 32) as u32;
            k = ((hu >> 20) as i32) - 1023;
            c = if k > 0 { 1.0 - (u - x) } else { x - (u - 1.0) };
            c /= u;
        } else {
            u = x;
            hu = (u.to_bits() >> 32) as u32;
            k = ((hu >> 20) as i32) - 1023;
            c = 0.0;
        }
        hu &= 0x000f_ffff;
        if hu < 0x6a09e {
            u = f64::from_bits((u.to_bits() & 0xffff_ffff) | ((hu | 0x3ff0_0000) as u64) << 32);
        } else {
            k += 1;
            u = f64::from_bits((u.to_bits() & 0xffff_ffff) | ((hu | 0x3fe0_0000) as u64) << 32);
            hu = (0x0010_0000 - hu) >> 2;
        }
        f = u - 1.0;
    }
    let hfsq = 0.5 * f * f;
    if hu == 0 {
        if f == 0.0 {
            if k == 0 {
                return 0.0;
            }
            c += k as Scalar * LN2_LO;
            return k as Scalar * LN2_HI + c;
        }
        let r = hfsq * (1.0 - 0.666_666_666_666_666_66 * f);
        if k == 0 {
            return f - r;
        }
        return k as Scalar * LN2_HI - ((r - (k as Scalar * LN2_LO + c)) - f);
    }
    let s = f / (2.0 + f);
    let z = s * s;
    let r = z * (LP1 + z * (LP2 + z * (LP3 + z * (LP4 + z * (LP5 + z * (LP6 + z * LP7))))));
    if k == 0 {
        f - (hfsq - s * (hfsq + r))
    } else {
        k as Scalar * LN2_HI - ((hfsq - (s * (hfsq + r) + (k as Scalar * LN2_LO + c))) - f)
    }
}

#[inline(always)]
pub fn sqrt(value: Scalar) -> Scalar {
    #[cfg(feature = "std")]
    {
        value.sqrt()
    }
    #[cfg(all(not(feature = "std"), target_arch = "wasm32"))]
    {
        js_sys::Math::sqrt(value)
    }
    #[cfg(all(not(feature = "std"), not(target_arch = "wasm32")))]
    {
        libm::sqrt(value)
    }
}
#[cfg(not(target_arch = "wasm32"))]
#[inline]
fn pow_with_low_word(value: Scalar, low: u32) -> Scalar {
    f64::from_bits((value.to_bits() & 0xffff_ffff_0000_0000) | u64::from(low))
}

#[inline]
fn pow_with_high_word(value: Scalar, high: u32) -> Scalar {
    f64::from_bits((value.to_bits() & 0x0000_0000_ffff_ffff) | (u64::from(high) << 32))
}

#[inline]
fn pow_high_word(value: Scalar) -> i32 {
    (value.to_bits() >> 32) as i32
}

#[cfg(not(target_arch = "wasm32"))]
fn pow_scalbn(mut value: Scalar, mut exponent: i32) -> Scalar {
    const EXP_MAX: i32 = 1023;
    const EXP_MIN: i32 = -1022;
    const PRESCALE_ADD: i32 = 969;
    let two_p1023 = f64::from_bits(0x7fe0_0000_0000_0000);
    let two_p53 = f64::from_bits((1023_u64 + 53) << 52);
    let two_p_min = f64::from_bits(1_u64 << 52);
    if exponent > EXP_MAX {
        value *= two_p1023;
        exponent -= EXP_MAX;
        if exponent > EXP_MAX {
            value *= two_p1023;
            exponent -= EXP_MAX;
            if exponent > EXP_MAX {
                exponent = EXP_MAX;
            }
        }
    } else if exponent < EXP_MIN {
        let multiplier = two_p_min * two_p53;
        value *= multiplier;
        exponent += PRESCALE_ADD;
        if exponent < EXP_MIN {
            value *= multiplier;
            exponent += PRESCALE_ADD;
            if exponent < EXP_MIN {
                exponent = EXP_MIN;
            }
        }
    }
    let scale = f64::from_bits(((1023 + exponent) as u64) << 52);
    value * scale
}

#[cfg(any(target_arch = "wasm32", test))]
#[inline(always)]
fn pow_fast_path(x: Scalar, y: Scalar) -> Option<Scalar> {
    if y == 2.0 {
        return Some(x * x);
    }
    if y == 0.5 && x >= 0.0 {
        // Normalize -0.0 to +0.0 so pow(-0.0, 0.5) returns +0.0 per ECMAScript / IEEE 754.
        return Some(sqrt(x + 0.0));
    }
    None
}

#[cfg(target_arch = "wasm32")]
#[inline(always)]
pub fn pow(x: Scalar, y: Scalar) -> Scalar {
    if let Some(fast) = pow_fast_path(x, y) {
        return fast;
    }
    js_sys::Math::pow(x, y)
}

/// ECMAScript Math.pow using the Node 22 / V8 12.4 ieee754 fdlibm kernel.
// eq_op preserves the V8 infinity-NaN expression; late initialization keeps
// the two-part log2 accumulator in the reference branch order.
#[cfg(not(target_arch = "wasm32"))]
#[allow(
    clippy::excessive_precision,
    clippy::approx_constant,
    clippy::eq_op,
    clippy::needless_late_init
)]
pub fn pow(x: Scalar, y: Scalar) -> Scalar {
    const BP: [Scalar; 2] = [1.0, 1.5];
    const DP_H: [Scalar; 2] = [0.0, 5.84962487220764160156e-01];
    const DP_L: [Scalar; 2] = [0.0, 1.35003920212974897128e-08];
    const TWO53: Scalar = 9007199254740992.0;
    const HUGE: Scalar = 1.0e300;
    const TINY: Scalar = 1.0e-300;
    const L1: Scalar = 5.99999999999994648725e-01;
    const L2: Scalar = 4.28571428578550184252e-01;
    const L3: Scalar = 3.33333329818377432918e-01;
    const L4: Scalar = 2.72728123808534006489e-01;
    const L5: Scalar = 2.30660745775561754067e-01;
    const L6: Scalar = 2.06975017800338417784e-01;
    const P1: Scalar = 1.66666666666666019037e-01;
    const P2: Scalar = -2.77777777770155933842e-03;
    const P3: Scalar = 6.61375632143793436117e-05;
    const P4: Scalar = -1.65339022054652515390e-06;
    const P5: Scalar = 4.13813679705723846039e-08;
    const LG2: Scalar = 6.93147180559945286227e-01;
    const LG2_H: Scalar = 6.93147182464599609375e-01;
    const LG2_L: Scalar = -1.90465429995776804525e-09;
    const OVT: Scalar = 8.0085662595372944372e-017;
    const CP: Scalar = 9.61796693925975554329e-01;
    const CP_H: Scalar = 9.61796700954437255859e-01;
    const CP_L: Scalar = -7.02846165095275826516e-09;
    const IVLN2: Scalar = 1.44269504088896338700e+00;
    const IVLN2_H: Scalar = 1.44269502162933349609e+00;
    const IVLN2_L: Scalar = 1.92596299112661746887e-08;

    let hx = pow_high_word(x);
    let hy = pow_high_word(y);
    let lx = x.to_bits() as u32;
    let ly = y.to_bits() as u32;
    let mut ix = hx & 0x7fff_ffff;
    let iy = hy & 0x7fff_ffff;

    if (iy as u32 | ly) == 0 {
        return 1.0;
    }
    if ix > 0x7ff0_0000
        || (ix == 0x7ff0_0000 && lx != 0)
        || iy > 0x7ff0_0000
        || (iy == 0x7ff0_0000 && ly != 0)
    {
        return x + y;
    }

    let mut y_is_int = 0;
    if hx < 0 {
        if iy >= 0x4340_0000 {
            y_is_int = 2;
        } else if iy >= 0x3ff0_0000 {
            let k = (iy >> 20) - 0x3ff;
            if k > 20 {
                let j = (ly >> (52 - k)) as i32;
                if (j << (52 - k)) == ly as i32 {
                    y_is_int = 2 - (j & 1);
                }
            } else if ly == 0 {
                let j = iy >> (20 - k);
                if (j << (20 - k)) == iy {
                    y_is_int = 2 - (j & 1);
                }
            }
        }
    }

    if ly == 0 {
        if iy == 0x7ff0_0000 {
            if ((ix - 0x3ff0_0000) | lx as i32) == 0 {
                return y - y;
            } else if ix >= 0x3ff0_0000 {
                return if hy >= 0 { y } else { 0.0 };
            } else {
                return if hy < 0 { -y } else { 0.0 };
            }
        }
        if iy == 0x3ff0_0000 {
            return if hy < 0 { 1.0 / x } else { x };
        }
        if hy == 0x4000_0000 {
            return x * x;
        }
        if hy == 0x3fe0_0000 && hx >= 0 {
            return sqrt(x);
        }
    }

    let mut ax = x.abs();
    if lx == 0 && (ix == 0x7ff0_0000 || ix == 0 || ix == 0x3ff0_0000) {
        let mut z = ax;
        if hy < 0 {
            z = 1.0 / z;
        }
        if hx < 0 {
            if ((ix - 0x3ff0_0000) | y_is_int) == 0 {
                z = Scalar::NAN;
            } else if y_is_int == 1 {
                z = -z;
            }
        }
        return z;
    }

    let negative_test = (hx >> 31) + 1;
    if (negative_test | y_is_int) == 0 {
        return Scalar::NAN;
    }
    let mut sign = 1.0;
    if (negative_test | (y_is_int - 1)) == 0 {
        sign = -1.0;
    }

    let t1: Scalar;
    let t2: Scalar;
    if iy > 0x41e0_0000 {
        if iy > 0x43f0_0000 {
            if ix <= 0x3fef_ffff {
                return if hy < 0 { HUGE * HUGE } else { TINY * TINY };
            }
            if ix >= 0x3ff0_0000 {
                return if hy > 0 { HUGE * HUGE } else { TINY * TINY };
            }
        }
        if ix < 0x3fef_ffff {
            return if hy < 0 {
                sign * HUGE * HUGE
            } else {
                sign * TINY * TINY
            };
        }
        if ix > 0x3ff0_0000 {
            return if hy > 0 {
                sign * HUGE * HUGE
            } else {
                sign * TINY * TINY
            };
        }
        let t = ax - 1.0;
        let w = (t * t) * (0.5 - t * (0.3333333333333333333333 - t * 0.25));
        let u = IVLN2_H * t;
        let v = t * IVLN2_L - w * IVLN2;
        t1 = pow_with_low_word(u + v, 0);
        t2 = v - (t1 - u);
    } else {
        let mut n = 0;
        if ix < 0x0010_0000 {
            ax *= TWO53;
            n -= 53;
            ix = pow_high_word(ax);
        }
        n += (ix >> 20) - 0x3ff;
        let j = ix & 0x000f_ffff;
        ix = j | 0x3ff0_0000;
        let k;
        if j <= 0x0003_988e {
            k = 0;
        } else if j < 0x000b_b67a {
            k = 1;
        } else {
            k = 0;
            n += 1;
            ix -= 0x0010_0000;
        }
        ax = pow_with_high_word(ax, ix as u32);

        let u = ax - BP[k];
        let v = 1.0 / (ax + BP[k]);
        let ss = u * v;
        let s_h = pow_with_low_word(ss, 0);
        let t_h = pow_with_high_word(
            0.0,
            (((ix as u32) >> 1) | 0x2000_0000) + 0x0008_0000 + ((k as u32) << 18),
        );
        let t_l = ax - (t_h - BP[k]);
        let s_l = v * ((u - s_h * t_h) - s_h * t_l);

        let s2 = ss * ss;
        let mut r = s2 * s2 * (L1 + s2 * (L2 + s2 * (L3 + s2 * (L4 + s2 * (L5 + s2 * L6)))));
        r += s_l * (s_h + ss);
        let s2 = s_h * s_h;
        let t_h = pow_with_low_word(3.0 + s2 + r, 0);
        let t_l = r - ((t_h - 3.0) - s2);
        let u = s_h * t_h;
        let v = s_l * t_h + t_l * ss;
        let p_h = pow_with_low_word(u + v, 0);
        let p_l = v - (p_h - u);
        let z_h = CP_H * p_h;
        let z_l = CP_L * p_h + p_l * CP + DP_L[k];
        let t = n as Scalar;
        t1 = pow_with_low_word(((z_h + z_l) + DP_H[k]) + t, 0);
        t2 = z_l - (((t1 - t) - DP_H[k]) - z_h);
    }

    let y1 = pow_with_low_word(y, 0);
    let p_l = (y - y1) * t1 + y * t2;
    let mut p_h = y1 * t1;
    let z = p_l + p_h;
    let mut j = pow_high_word(z);
    let i = z.to_bits() as u32;
    if j >= 0x4090_0000 {
        if ((j - 0x4090_0000) | i as i32) != 0 {
            return sign * HUGE * HUGE;
        }
        if p_l + OVT > z - p_h {
            return sign * HUGE * HUGE;
        }
    } else if (j & 0x7fff_ffff) >= 0x4090_cc00 {
        if (j.wrapping_sub(0xc090_cc00_u32 as i32) | i as i32) != 0 {
            return sign * TINY * TINY;
        }
        if p_l <= z - p_h {
            return sign * TINY * TINY;
        }
    }

    let i = j & 0x7fff_ffff;
    let mut k = (i >> 20) - 0x3ff;
    let mut n = 0;
    if i > 0x3fe0_0000 {
        n = j + (0x0010_0000 >> (k + 1));
        k = ((n & 0x7fff_ffff) >> 20) - 0x3ff;
        let t = pow_with_high_word(0.0, (n & !(0x000f_ffff >> k)) as u32);
        n = ((n & 0x000f_ffff) | 0x0010_0000) >> (20 - k);
        if j < 0 {
            n = -n;
        }
        p_h -= t;
    }
    let t = pow_with_low_word(p_l + p_h, 0);
    let u = t * LG2_H;
    let v = (p_l - (t - p_h)) * LG2 + t * LG2_L;
    let mut z = u + v;
    let w = v - (z - u);
    let t = z * z;
    let t1 = z - t * (P1 + t * (P2 + t * (P3 + t * (P4 + t * P5))));
    let r = (z * t1) / ((t1 - 2.0) - (w + z * w));
    z = 1.0 - (r - z);
    j = pow_high_word(z);
    j = j.wrapping_add(((n as u32) << 20) as i32);
    if (j >> 20) <= 0 {
        z = pow_scalbn(z, n);
    } else {
        z = pow_with_high_word(z, j as u32);
    }
    sign * z
}

#[inline(always)]
pub fn js_max(a: Scalar, b: Scalar) -> Scalar {
    if a > b {
        a
    } else if b > a {
        b
    } else if a.is_nan() || b.is_nan() {
        Scalar::NAN
    } else if a == 0.0 {
        f64::from_bits(a.to_bits() & b.to_bits())
    } else {
        a
    }
}
#[inline(always)]
pub fn js_min(a: Scalar, b: Scalar) -> Scalar {
    if a < b {
        a
    } else if b < a {
        b
    } else if a.is_nan() || b.is_nan() {
        Scalar::NAN
    } else if a == 0.0 {
        f64::from_bits(a.to_bits() | b.to_bits())
    } else {
        a
    }
}
#[inline]
pub fn clamp(value: Scalar, lo: Scalar, hi: Scalar) -> Scalar {
    js_max(lo, js_min(hi, value))
}

pub fn js_hypot(values: &[Scalar]) -> Scalar {
    // V8 FastMathHypot: infinity wins over NaN, then the zero/one-argument
    // cases, a dedicated two-argument path, and a dedicated three-argument
    // compensated path. Four or more arguments use the normalized Kahan loop.
    if values.iter().any(|value| value.is_infinite()) {
        return Scalar::INFINITY;
    }
    if values.iter().any(|value| value.is_nan()) {
        return Scalar::NAN;
    }
    if values.is_empty() {
        return 0.0;
    }
    if values.len() == 1 {
        return values[0].abs();
    }
    let mut max = 0.0;
    for value in values {
        max = js_max(max, value.abs());
    }
    if max == 0.0 {
        return 0.0;
    }
    if values.len() == 2 {
        let a = values[0].abs() / max;
        let b = values[1].abs() / max;
        return sqrt(a * a + b * b) * max;
    }
    if values.len() == 3 {
        let power_a = {
            let ratio = values[0].abs() / max;
            ratio * ratio
        };
        let power_b = {
            let ratio = values[1].abs() / max;
            ratio * ratio
        };
        let compensation = (power_a + power_b) - power_a - power_b;
        let power_c = {
            let ratio = values[2].abs() / max;
            ratio * ratio - compensation
        };
        return sqrt(power_a + power_b + power_c) * max;
    }
    let mut sum = 0.0;
    let mut compensation = 0.0;
    for value in values {
        let n = value.abs() / max;
        let summand = n * n - compensation;
        let preliminary = sum + summand;
        compensation = (preliminary - sum) - summand;
        sum = preliminary;
    }
    sqrt(sum) * max
}

#[cold]
#[inline(never)]
fn js_hypot4_nonfinite(a: Scalar, b: Scalar, c: Scalar, d: Scalar) -> Scalar {
    if a == Scalar::INFINITY
        || b == Scalar::INFINITY
        || c == Scalar::INFINITY
        || d == Scalar::INFINITY
    {
        Scalar::INFINITY
    } else {
        Scalar::NAN
    }
}

#[inline(always)]
fn pos_max(a: Scalar, b: Scalar) -> Scalar {
    if a > b {
        a
    } else {
        b
    }
}

#[cfg_attr(not(target_arch = "wasm32"), inline(always))]
pub fn js_hypot2(x: Scalar, y: Scalar) -> Scalar {
    let ax = x.abs();
    let ay = y.abs();
    if !(ax <= Scalar::MAX && ay <= Scalar::MAX) {
        return js_hypot4_nonfinite(ax, ay, 0.0, 0.0);
    }
    let max = pos_max(ax, ay);
    if max == 0.0 {
        return 0.0;
    }
    let a = ax / max;
    let b = ay / max;
    sqrt(a * a + b * b) * max
}

#[cfg_attr(not(target_arch = "wasm32"), inline(always))]
pub fn js_hypot3(x: Scalar, y: Scalar, z: Scalar) -> Scalar {
    let ax = x.abs();
    let ay = y.abs();
    let az = z.abs();
    if !(ax <= Scalar::MAX && ay <= Scalar::MAX && az <= Scalar::MAX) {
        return js_hypot4_nonfinite(ax, ay, az, 0.0);
    }
    let max = pos_max(pos_max(ax, ay), az);
    if max == 0.0 {
        return 0.0;
    }
    let power_a = {
        let ratio = ax / max;
        ratio * ratio
    };
    let power_b = {
        let ratio = ay / max;
        ratio * ratio
    };
    let compensation = (power_a + power_b) - power_a - power_b;
    let power_c = {
        let ratio = az / max;
        ratio * ratio - compensation
    };
    sqrt(power_a + power_b + power_c) * max
}

#[cfg_attr(not(target_arch = "wasm32"), inline(always))]
pub fn js_hypot4(x: Scalar, y: Scalar, z: Scalar, w: Scalar) -> Scalar {
    let ax = x.abs();
    let ay = y.abs();
    let az = z.abs();
    let aw = w.abs();
    if !(ax <= Scalar::MAX && ay <= Scalar::MAX && az <= Scalar::MAX && aw <= Scalar::MAX) {
        return js_hypot4_nonfinite(ax, ay, az, aw);
    }
    let max = pos_max(pos_max(pos_max(ax, ay), az), aw);
    if max == 0.0 {
        return 0.0;
    }
    let mut sum = 0.0;
    let mut compensation = 0.0;
    for a in [ax, ay, az, aw] {
        let n = a / max;
        let summand = n * n - compensation;
        let preliminary = sum + summand;
        compensation = (preliminary - sum) - summand;
        sum = preliminary;
    }
    sqrt(sum) * max
}

#[cfg(test)]
mod pow_tests {
    use super::pow;

    fn assert_bits(base: f64, exponent: f64, expected: u64) {
        assert_eq!(
            pow(base, exponent).to_bits(),
            expected,
            "Math.pow({base:?}, {exponent:?})"
        );
    }

    #[test]
    fn node22_pow_directed_special_values_and_ulp_boundaries() {
        // The known libm one-ulp divergence, plus V8 branches that differ
        // from C pow at NaN, infinity, signed zero, and subnormal outputs.
        assert_eq!(
            pow(4.975938477892142, -0.15).to_bits(),
            0x3fe9_2798_d8ce_98cf
        );
        assert_bits(2.0, -1074.0, 1);
        assert_bits(2.0, -1075.0, 0);
        assert_bits(2.0, 0.5, 0x3ff6_a09e_667f_3bcd);
        assert_bits(10.0, 400.0, f64::INFINITY.to_bits());
        assert_bits(-0.0, 2.0, 0);
        assert_bits(-0.0, 3.0, (-0.0_f64).to_bits());
        assert_bits(-0.0, -2.0, f64::INFINITY.to_bits());
        assert_bits(-0.0, -3.0, f64::NEG_INFINITY.to_bits());
        assert_bits(-2.0, 2.0, 4.0_f64.to_bits());
        assert_bits(-2.0, 3.0, (-8.0_f64).to_bits());
        assert_bits(0.5, f64::INFINITY, 0);
        assert_bits(0.5, f64::NEG_INFINITY, f64::INFINITY.to_bits());
        assert_eq!(pow(f64::NAN, 0.0), 1.0);
        assert!(pow(1.0, f64::NAN).is_nan());
        assert!(pow(-1.0, f64::INFINITY).is_nan());
        assert!(pow(-1.0, f64::NEG_INFINITY).is_nan());
        assert!(pow(-2.0, 0.5).is_nan());
    }

    #[test]
    fn node22_pow_two_thousand_random_outputs_match_oracle_digest() {
        // FNV-1a over Math.pow output bits. Bases cover 0.01..5.01 and the
        // four tire load exponents. The digest is independent Node 22 oracle
        // data; no expected value is generated by this Rust implementation.
        let exponents = [-0.09, -0.11, -0.13, -0.15];
        let mut state = 0x9e37_79b9_7f4a_7c15_u64;
        let mut random = || {
            state ^= state >> 12;
            state ^= state << 25;
            state ^= state >> 27;
            state = state.wrapping_mul(0x2545_f491_4f6c_dd1d);
            (state >> 11) as f64 / ((1_u64 << 53) as f64)
        };
        let mut digest = 0xcbf2_9ce4_8422_2325_u64;
        for index in 0..2000 {
            let base = 0.01 + random() * 5.0;
            let result = pow(base, exponents[index % exponents.len()]).to_bits();
            for byte in result.to_le_bytes() {
                digest ^= u64::from(byte);
                digest = digest.wrapping_mul(0x0000_0100_0000_01b3);
            }
        }
        assert_eq!(digest, 0xb15c_a9f1_750b_6d2d);
    }
}

#[cfg(test)]
mod sin_tests {
    use super::{cos, sin};

    fn digest_bits(values: impl IntoIterator<Item = u64>) -> u64 {
        let mut digest = 0xcbf2_9ce4_8422_2325_u64;
        for value in values {
            for byte in value.to_le_bytes() {
                digest ^= u64::from(byte);
                digest = digest.wrapping_mul(0x0000_0100_0000_01b3);
            }
        }
        digest
    }

    #[test]
    fn node22_sin_directed_large_angle_and_special_values() {
        // Independent Node 22.14.0 / V8 12.4.254.21-node.22 Math.sin oracle.
        let vectors = [
            (0x3feb_53f7_ced9_1688, 0x3fe8_2010_ecca_092c),
            (0x3ffa_a7ef_9db2_2d0e, 0x3fef_dae7_281f_8e70),
            (0xbfeb_53f7_ced9_1688, 0xbfe8_2010_ecca_092c),
            (0xbffa_a7ef_9db2_2d0e, 0xbfef_dae7_281f_8e70),
            (0x3ff9_21fb_5444_2d18, 0x3ff0_0000_0000_0000),
            (0x4009_21fb_5444_2d18, 0x3ca1_a626_3314_5c07),
            (0x412e_8480_0000_0000, 0xbfd6_664b_2568_d867),
            (0xc12e_8480_0000_0000, 0x3fd6_664b_2568_d867),
            (0x4415_af1d_78b5_8c40, 0xbfe4_a5e6_05fd_6450),
            (0xc415_af1d_78b5_8c40, 0x3fe4_a5e6_05fd_6450),
            (0x54b2_49ad_2594_c37d, 0xbfd8_5c5e_5b92_9359),
            (0x7e37_e43c_8800_759c, 0xbfea_2c16_b010_e385),
            (0x7fef_ffff_ffff_ffff, 0x3f74_52fc_98b3_4e97),
        ];
        for (input, expected) in vectors {
            assert_eq!(
                sin(f64::from_bits(input)).to_bits(),
                expected,
                "Math.sin input bits {input:016x}"
            );
        }
        assert_eq!(sin(0.0).to_bits(), 0);
        assert_eq!(sin(-0.0).to_bits(), (-0.0_f64).to_bits());
        assert!(sin(f64::NAN).is_nan());
        assert!(sin(f64::INFINITY).is_nan());
        assert!(sin(f64::NEG_INFINITY).is_nan());
    }

    #[test]
    fn node22_newton_quadrant_vector_covers_public_sin_and_cos() {
        let input = f64::from_bits(0xbfeb_0943_e4a7_463d);
        assert_eq!(input, -0.8448810068022748);
        assert_eq!(sin(input).to_bits(), 0xbfe7_eebb_787f_f64e);
        assert_eq!(cos(input).to_bits(), 0x3fe5_3e04_07ce_274e);
    }

    #[test]
    fn node22_sin_two_thousand_grid_points_match_digest() {
        let digest = digest_bits((0..2000).map(|index| sin(-2.0 + index as f64 * 0.002).to_bits()));
        assert_eq!(digest, 0xff8d_4dc7_ea5c_d545);
    }

    #[test]
    fn node22_sin_two_thousand_random_points_match_digest() {
        let mut state = 0x9e37_79b9_7f4a_7c15_u64;
        let mut random = || {
            state ^= state >> 12;
            state ^= state << 25;
            state ^= state >> 27;
            state = state.wrapping_mul(0x2545_f491_4f6c_dd1d);
            (state >> 11) as f64 / ((1_u64 << 53) as f64)
        };
        let digest = digest_bits((0..2000).map(|_| {
            let value = (random() * 2.0 - 1.0) * 2.0;
            sin(value).to_bits()
        }));
        assert_eq!(digest, 0x829b_26b8_296c_535e);
    }
}

#[cfg(test)]
mod tanh_tests {
    use super::tanh;

    #[test]
    fn node22_case903_and_special_values_match_by_bits() {
        let input = -0.8561271697746994;
        assert_eq!(tanh(input).to_bits(), (-0.6942569077179301_f64).to_bits());
        let vectors = [
            (0x0000_0000_0000_0000, 0x0000_0000_0000_0000),
            (0x8000_0000_0000_0000, 0x8000_0000_0000_0000),
            (0x0000_0000_0000_0001, 0x0000_0000_0000_0001),
            (0x3e2f_ffff_ffff_ffff, 0x3e2f_ffff_ffff_ffff),
            (0x3e30_0000_0000_0000, 0x3e30_0000_0000_0000),
            (0x3fb9_9999_9999_999a, 0x3fb9_83d7_795f_413a),
            (0x3fef_ffff_ffff_ffff, 0x3fe8_5efa_b514_f394),
            (0x3ff0_0000_0000_0000, 0x3fe8_5efa_b514_f394),
            (0xbff0_0000_0000_0000, 0xbfe8_5efa_b514_f394),
            (0x4036_0000_0000_0000, 0x3ff0_0000_0000_0000),
            (0xc036_0000_0000_0000, 0xbff0_0000_0000_0000),
            (0x7ff0_0000_0000_0000, 0x3ff0_0000_0000_0000),
            (0xfff0_0000_0000_0000, 0xbff0_0000_0000_0000),
            (0x7ff8_0000_0000_0000, 0x7ff8_0000_0000_0000),
        ];
        for (input, expected) in vectors {
            assert_eq!(
                tanh(f64::from_bits(input)).to_bits(),
                expected,
                "Math.tanh input bits {input:016x}"
            );
        }
    }

    #[test]
    fn node22_tanh_two_thousand_random_outputs_match_digest() {
        let mut state = 0x9e37_79b9_7f4a_7c15_u64;
        let mut random = || {
            state ^= state >> 12;
            state ^= state << 25;
            state ^= state >> 27;
            state = state.wrapping_mul(0x2545_f491_4f6c_dd1d);
            (state >> 11) as f64 / ((1_u64 << 53) as f64)
        };
        let mut digest = 0xcbf2_9ce4_8422_2325_u64;
        for _ in 0..2000 {
            let value = (random() * 2.0 - 1.0) * 2.0;
            for byte in tanh(value).to_bits().to_le_bytes() {
                digest ^= u64::from(byte);
                digest = digest.wrapping_mul(0x0000_0100_0000_01b3);
            }
        }
        assert_eq!(digest, 0xcd8f_bb95_5193_5065);
    }

    #[test]
    fn pow_half_signed_zero_matches_native_and_ecmascript() {
        use super::{pow, pow_fast_path};

        let pos_zero_bits = 0.0_f64.to_bits();
        assert_eq!(pow(-0.0, 0.5).to_bits(), pos_zero_bits);
        assert_eq!(pow(0.0, 0.5).to_bits(), pos_zero_bits);
        assert_eq!(
            pow_fast_path(-0.0, 0.5).expect("fast path for -0.0^0.5").to_bits(),
            pos_zero_bits
        );
        assert_eq!(
            pow_fast_path(0.0, 0.5).expect("fast path for +0.0^0.5").to_bits(),
            pos_zero_bits
        );
        for x in [0.25_f64, 1.0, 4.0, 9.0, f64::INFINITY] {
            assert_eq!(
                pow_fast_path(x, 0.5).expect("fast path").to_bits(),
                pow(x, 0.5).to_bits(),
                "pow({x}, 0.5)"
            );
        }
        assert!(pow_fast_path(-1.0, 0.5).is_none());
        assert!(pow_fast_path(f64::NEG_INFINITY, 0.5).is_none());
        assert!(pow_fast_path(f64::NAN, 0.5).is_none());
        assert_eq!(
            pow_fast_path(-0.0, 2.0).expect("fast path for (-0.0)^2").to_bits(),
            pos_zero_bits
        );
    }
}
