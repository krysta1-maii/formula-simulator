use crate::Scalar;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Mat3 {
    pub rows: [[Scalar; 3]; 3],
}

fn power_of_two_scale(scale: Scalar) -> Scalar {
    let exp_bits = scale.to_bits() & 0x7ff0_0000_0000_0000_u64;
    if exp_bits == 0 {
        scale
    } else {
        Scalar::from_bits(exp_bits)
    }
}

impl Mat3 {
    #[inline]
    pub const fn new(rows: [[Scalar; 3]; 3]) -> Self {
        Self { rows }
    }

    pub fn solve_cramer(self, b: [Scalar; 3]) -> Option<[Scalar; 3]> {
        let mut scale = 0.0_f64;
        for row in self.rows {
            for v in row {
                if !v.is_finite() {
                    return None;
                }
                let av = v.abs();
                if av > scale {
                    scale = av;
                }
            }
        }
        let mut b_scale = 0.0_f64;
        for v in b {
            if !v.is_finite() {
                return None;
            }
            let av = v.abs();
            if av > b_scale {
                b_scale = av;
            }
        }
        if scale == 0.0 {
            return None;
        }
        let normal_a = (1e-50..=1e50).contains(&scale);
        let normal_b = b_scale == 0.0 || (1e-50..=1e50).contains(&b_scale);
        if normal_a && normal_b {
            let j = self.rows;
            let (j00, j01, j02) = (j[0][0], j[0][1], j[0][2]);
            let (j10, j11, j12) = (j[1][0], j[1][1], j[1][2]);
            let (j20, j21, j22) = (j[2][0], j[2][1], j[2][2]);
            let c00 = j11 * j22 - j12 * j21;
            let c01 = j10 * j22 - j12 * j20;
            let c02 = j10 * j21 - j11 * j20;
            let determinant = j00 * c00 - j01 * c01 + j02 * c02;
            let det_tol = 1e-14 * scale * scale * scale;
            if !determinant.is_finite() || determinant.abs() < det_tol {
                return None;
            }
            let inverse = 1.0 / determinant;
            let x0 = (b[0] * c00
                - j01 * (b[1] * j22 - j12 * b[2])
                + j02 * (b[1] * j21 - j11 * b[2]))
                * inverse;
            let x1 = (j00 * (b[1] * j22 - j12 * b[2])
                - b[0] * c01
                + j02 * (j10 * b[2] - b[1] * j20))
                * inverse;
            let x2 = (j00 * (j11 * b[2] - b[1] * j21)
                - j01 * (j10 * b[2] - b[1] * j20)
                + b[0] * c02)
                * inverse;
            if x0.is_finite() && x1.is_finite() && x2.is_finite() {
                Some([x0, x1, x2])
            } else {
                None
            }
        } else {
            let sa = power_of_two_scale(scale);
            let scaled_max = scale / sa;
            let j00 = self.rows[0][0] / sa;
            let j01 = self.rows[0][1] / sa;
            let j02 = self.rows[0][2] / sa;
            let j10 = self.rows[1][0] / sa;
            let j11 = self.rows[1][1] / sa;
            let j12 = self.rows[1][2] / sa;
            let j20 = self.rows[2][0] / sa;
            let j21 = self.rows[2][1] / sa;
            let j22 = self.rows[2][2] / sa;
            let c00 = j11 * j22 - j12 * j21;
            let c01 = j10 * j22 - j12 * j20;
            let c02 = j10 * j21 - j11 * j20;
            let determinant = j00 * c00 - j01 * c01 + j02 * c02;
            let det_tol = 1e-14 * scaled_max * scaled_max * scaled_max;
            if !determinant.is_finite() || determinant.abs() < det_tol {
                return None;
            }
            if b_scale == 0.0 {
                return Some([0.0, 0.0, 0.0]);
            }
            let sb = power_of_two_scale(b_scale);
            let b0 = b[0] / sb;
            let b1 = b[1] / sb;
            let b2 = b[2] / sb;
            let inverse = 1.0 / determinant;
            let y0 = (b0 * c00 - j01 * (b1 * j22 - j12 * b2) + j02 * (b1 * j21 - j11 * b2))
                * inverse;
            let y1 = (j00 * (b1 * j22 - j12 * b2) - b0 * c01 + j02 * (j10 * b2 - b1 * j20))
                * inverse;
            let y2 = (j00 * (j11 * b2 - b1 * j21) - j01 * (j10 * b2 - b1 * j20) + b0 * c02)
                * inverse;
            let ratio = sb / sa;
            let x0 = if ratio.is_finite() {
                y0 * ratio
            } else {
                (y0 * sb) / sa
            };
            let x1 = if ratio.is_finite() {
                y1 * ratio
            } else {
                (y1 * sb) / sa
            };
            let x2 = if ratio.is_finite() {
                y2 * ratio
            } else {
                (y2 * sb) / sa
            };
            if x0.is_finite() && x1.is_finite() && x2.is_finite() {
                Some([x0, x1, x2])
            } else {
                None
            }
        }
    }

    pub fn inverse_cramer(self) -> Option<Self> {
        let mut rows = [[0.0; 3]; 3];
        for (column, rhs) in [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]
            .into_iter()
            .enumerate()
        {
            let solved = self.solve_cramer(rhs)?;
            for row in 0..3 {
                rows[row][column] = solved[row];
            }
        }
        Some(Self::new(rows))
    }

    #[allow(clippy::needless_range_loop)]
    pub fn solve_gaussian(self, b: [Scalar; 3]) -> Option<[Scalar; 3]> {
        let mut scale = 0.0_f64;
        for row in 0..3 {
            if !b[row].is_finite() {
                return None;
            }
            for col in 0..3 {
                let v = self.rows[row][col];
                if !v.is_finite() {
                    return None;
                }
                let av = v.abs();
                if av > scale {
                    scale = av;
                }
            }
        }
        if scale == 0.0 {
            return None;
        }
        let s = power_of_two_scale(scale);
        let scaled_max = scale / s;
        let pivot_tol = 1e-10 * scaled_max;
        let mut m = [
            [
                self.rows[0][0] / s,
                self.rows[0][1] / s,
                self.rows[0][2] / s,
                b[0] / s,
            ],
            [
                self.rows[1][0] / s,
                self.rows[1][1] / s,
                self.rows[1][2] / s,
                b[1] / s,
            ],
            [
                self.rows[2][0] / s,
                self.rows[2][1] / s,
                self.rows[2][2] / s,
                b[2] / s,
            ],
        ];
        for col in 0..3 {
            let mut pivot = col;
            let mut max_abs = m[pivot][col].abs();
            if !max_abs.is_finite() {
                return None;
            }
            for row in col + 1..3 {
                let cand = m[row][col].abs();
                if !cand.is_finite() {
                    return None;
                }
                if cand > max_abs {
                    max_abs = cand;
                    pivot = row;
                }
            }
            if max_abs < pivot_tol {
                return None;
            }
            if pivot != col {
                m.swap(pivot, col);
            }
            let diag = m[col][col];
            for row in col + 1..3 {
                let factor = m[row][col] / diag;
                if !factor.is_finite() {
                    return None;
                }
                if factor == 0.0 {
                    continue;
                }
                for c in col..4 {
                    m[row][c] -= factor * m[col][c];
                }
            }
        }
        let mut x = [0.0; 3];
        for row in (0..3).rev() {
            let mut sum = m[row][3];
            for c in row + 1..3 {
                sum -= m[row][c] * x[c];
            }
            x[row] = sum / m[row][row];
        }
        if x.iter().all(|value| value.is_finite()) {
            Some(x)
        } else {
            None
        }
    }
}
