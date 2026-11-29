use crate::Scalar;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Mat3 {
    pub rows: [[Scalar; 3]; 3],
}

impl Mat3 {
    #[inline]
    pub const fn new(rows: [[Scalar; 3]; 3]) -> Self {
        Self { rows }
    }

    /// The suspension Cramer path. Its arithmetic and 1e-14 determinant guard
    /// intentionally remain separate from static Gaussian elimination.
    pub fn solve_cramer(self, b: [Scalar; 3]) -> Option<[Scalar; 3]> {
        let j = self.rows;
        let (j00, j01, j02) = (j[0][0], j[0][1], j[0][2]);
        let (j10, j11, j12) = (j[1][0], j[1][1], j[1][2]);
        let (j20, j21, j22) = (j[2][0], j[2][1], j[2][2]);
        let c00 = j11 * j22 - j12 * j21;
        let c01 = j10 * j22 - j12 * j20;
        let c02 = j10 * j21 - j11 * j20;
        let determinant = j00 * c00 - j01 * c01 + j02 * c02;
        if !determinant.is_finite() || determinant.abs() < 1e-14 {
            return None;
        }
        let inverse = 1.0 / determinant;
        let x0 = (b[0] * c00 - j01 * (b[1] * j22 - j12 * b[2]) + j02 * (b[1] * j21 - j11 * b[2]))
            * inverse;
        let x1 = (j00 * (b[1] * j22 - j12 * b[2]) - b[0] * c01 + j02 * (j10 * b[2] - b[1] * j20))
            * inverse;
        let x2 = (j00 * (j11 * b[2] - b[1] * j21) - j01 * (j10 * b[2] - b[1] * j20) + b[0] * c02)
            * inverse;
        if x0.is_finite() && x1.is_finite() && x2.is_finite() {
            Some([x0, x1, x2])
        } else {
            None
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

    /// Static solver's partial-pivot Gaussian elimination with a 1e-10 guard.
    /// Indexed writes deliberately preserve the JS elimination order.
    #[allow(clippy::needless_range_loop)]
    pub fn solve_gaussian(self, b: [Scalar; 3]) -> Option<[Scalar; 3]> {
        let mut m = [
            [self.rows[0][0], self.rows[0][1], self.rows[0][2], b[0]],
            [self.rows[1][0], self.rows[1][1], self.rows[1][2], b[1]],
            [self.rows[2][0], self.rows[2][1], self.rows[2][2], b[2]],
        ];
        for col in 0..3 {
            let mut pivot = col;
            for row in col + 1..3 {
                if m[row][col].abs() > m[pivot][col].abs() {
                    pivot = row;
                }
            }
            if m[pivot][col].abs() < 1e-10 {
                return None;
            }
            if pivot != col {
                m.swap(pivot, col);
            }
            let diag = m[col][col];
            for row in col + 1..3 {
                let factor = m[row][col] / diag;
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
