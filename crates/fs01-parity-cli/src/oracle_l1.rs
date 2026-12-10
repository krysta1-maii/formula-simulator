use fs01_math::{scalar, Quat, Vec3};
use fs01_physics::{
    config::{AxleMechanismSpecV1, PhysicsInputV1, SetupV1, VehicleSpecV1, DEG},
    curve::{
        CurveKeyframeV1, CurveSegmentKind, CurveSegmentV1, DecoupledGripChannelV1,
        DriverInputChannelV1, ExcitationDomain, ExcitationFunctionsV1, PiecewiseCurveV1,
        RoadHeightChannelV1, WheelDispatchMode,
    },
    driveline::{DRIVELINE_ROLL_RESIST, DRIVELINE_SPIN_DAMP, WHEEL_INERTIA},
    dynamics::{
        cg_from_body_point, euler_from_quat, outboard_brake_torque, quat_from_euler, rotate,
        rotate_inverse, Evaluation, ExternalImpulse, Sim, StepOverride, SIM_DT,
    },
    suspension::{
        derive_axle_assembly_pose, solve_corner, suspension_build_from_spec, wheel_steer,
        CornerGeometry, CornerSolution,
    },
    tire,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

pub const DEFAULT_ORACLE_DIR: &str = "crates/fs01-parity-cli/oracle";
const PLUCKER_REF_LEN_M: f64 = 0.25;
const BUMP_STOP_STIFFNESS: f64 = 420_000.0;
const BUMP_STOP_REF: f64 = 0.012;
const BUMP_STOP_DAMPING: f64 = 4_500.0;

#[derive(Clone, Debug)]
pub struct L1VerifyOptions {
    pub oracle_dir: String,
}

impl Default for L1VerifyOptions {
    fn default() -> Self {
        Self {
            oracle_dir: DEFAULT_ORACLE_DIR.to_owned(),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct L1CheckResult {
    pub id: String,
    pub category: String,
    pub passed: bool,
    pub metric: f64,
    pub tolerance: f64,
    pub detail: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct L1Summary {
    pub total_checks: usize,
    pub passed_checks: usize,
    pub failed_checks: usize,
    pub oracle_sha256_verified: bool,
    pub kinematics_rigs_checked: usize,
    pub kinematics_points_checked: usize,
    pub plucker_cases_checked: usize,
    pub lagrangian_trajectories_checked: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct L1TruthReport {
    pub command: &'static str,
    pub status: &'static str,
    pub oracle_dir: String,
    pub summary: L1Summary,
    pub checks: Vec<L1CheckResult>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KinematicsOracleFile {
    pub schema_version: String,
    pub generator: String,
    pub working_precision: u32,
    pub rigs: Vec<KinematicsRigOracle>,
    pub ackermann_pair_checks: Vec<AckermannPairCheckOracle>,
    pub plucker_cases: Vec<PluckerWrenchOracle>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KinematicsRigOracle {
    pub id: String,
    pub rig_family: String,
    pub front: bool,
    pub wheel_radius: f64,
    pub tie_rod_delta_mm: f64,
    pub camber_shim_deg: f64,
    pub rod_length_delta_mm: f64,
    pub axle_spec: AxleMechanismSpecV1,
    pub assembly_pose: AssemblyPoseOracle,
    pub poses: Vec<KinematicsPoseOracle>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssemblyPoseOracle {
    pub corner_index: usize,
    pub z_sign: f64,
    pub hub_center: [f64; 3],
    pub wheel_axis: [f64; 3],
    pub lower_ball_joint: [f64; 3],
    pub upper_ball_joint: [f64; 3],
    pub tie_rod_ball_joint: [f64; 3],
    pub rod_outer_mount: [f64; 3],
    pub contact_body: [f64; 3],
    pub rocker_angle_rad: f64,
    pub damper_length_m: f64,
    pub static_camber_deg: f64,
    pub static_toe_deg: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KinematicsPoseOracle {
    pub pose_id: String,
    pub corner_index: usize,
    pub z_sign: f64,
    pub heave_m: f64,
    pub roll_deg: f64,
    pub pitch_deg: f64,
    pub rack_shift_m: f64,
    #[serde(rename = "roadYM")]
    pub road_y_m: f64,
    pub body_pos: [f64; 3],
    pub body_quat_wxyz: [f64; 4],
    pub lower_ball_joint_body: [f64; 3],
    pub upper_ball_joint_body: [f64; 3],
    pub tie_rod_ball_joint_body: [f64; 3],
    pub rod_outer_mount_body: [f64; 3],
    pub hub_center_body: [f64; 3],
    pub wheel_axis_body: [f64; 3],
    pub contact_body: [f64; 3],
    pub hub_center_road: [f64; 3],
    pub wheel_axis_road: [f64; 3],
    pub contact_road: [f64; 3],
    pub rocker_angle_rad: f64,
    pub damper_length_m: f64,
    pub wheel_steer_rad: f64,
    pub sin_gamma: f64,
    pub kx: f64,
    pub kz: f64,
    #[serde(rename = "kPhi")]
    pub k_phi: f64,
    #[serde(rename = "sTheta")]
    pub s_theta: f64,
    #[serde(rename = "dThetaDyc")]
    pub d_theta_dyc: f64,
    pub motion_ratio: f64,
    #[serde(rename = "dLDyc")]
    pub d_l_dyc: f64,
    #[serde(rename = "kRackX")]
    pub k_rack_x: f64,
    #[serde(rename = "kRackZ")]
    pub k_rack_z: f64,
    #[serde(rename = "kRackPhi")]
    pub k_rack_phi: f64,
    #[serde(rename = "dThetaDRack")]
    pub d_theta_d_rack: f64,
    #[serde(rename = "dLDRack")]
    pub d_l_d_rack: f64,
    pub max_constraint_residual: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AckermannPairCheckOracle {
    pub variant: String,
    pub rack_shift_m: f64,
    pub left_steer_rad: f64,
    pub right_steer_rad: f64,
    pub inner_minus_outer_rad: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluckerWrenchOracle {
    pub case_id: String,
    pub rig_id: String,
    pub corner_index: usize,
    pub z_sign: f64,
    pub heave_m: f64,
    pub roll_deg: f64,
    pub pitch_deg: f64,
    pub rack_shift_m: f64,
    #[serde(rename = "roadYM")]
    pub road_y_m: f64,
    pub body_pos: [f64; 3],
    pub body_quat_wxyz: [f64; 4],
    #[serde(rename = "fInboardN")]
    pub f_inboard_n: f64,
    #[serde(rename = "fxRoadN")]
    pub fx_road_n: f64,
    #[serde(rename = "fzRoadN")]
    pub fz_road_n: f64,
    #[serde(rename = "tauUprightNm")]
    pub tau_upright_nm: f64,
    #[serde(rename = "normalVirtualWorkN")]
    pub normal_virtual_work_n: f64,
    pub kx: f64,
    pub kz: f64,
    #[serde(rename = "kPhi")]
    pub k_phi: f64,
    #[serde(rename = "sTheta")]
    pub s_theta: f64,
    pub rod_body_anchors: [[f64; 3]; 6],
    pub rod_upright_points: [[f64; 3]; 6],
    pub hub_center_body: [f64; 3],
    pub contact_body: [f64; 3],
    pub wheel_axis_body: [f64; 3],
    pub rocker_tip_body: [f64; 3],
    #[serde(rename = "dRockerTipDTheta")]
    pub d_rocker_tip_d_theta: [f64; 3],
    #[serde(rename = "axialForcesN")]
    pub axial_forces_n: [f64; 6],
    #[serde(rename = "tauRodToRockerNm")]
    pub tau_rod_to_rocker_nm: f64,
    #[serde(rename = "fInboardFromPluckerN")]
    pub f_inboard_from_plucker_n: f64,
    #[serde(rename = "dualityResidualN")]
    pub duality_residual_n: f64,
    pub plucker_equilibrium_residual: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LagrangianOracleFile {
    pub schema_version: String,
    pub generator: String,
    pub working_precision: u32,
    pub precision_goal: u32,
    pub accuracy_goal: u32,
    pub trajectories: Vec<LagrangianTrajectoryOracle>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LagrangianTrajectoryOracle {
    pub id: String,
    #[serde(rename = "durationS")]
    pub duration_s: f64,
    #[serde(rename = "sampleDtS")]
    pub sample_dt_s: f64,
    pub physics_input: PhysicsInputV1,
    pub derived_constants: LagrangianDerivedConstants,
    pub initial_state: LagrangianInitialState,
    pub forcing: LagrangianForcingSpec,
    pub wolfram_diagnostics: LagrangianWolframDiagnostics,
    pub samples: Vec<LagrangianSampleOracle>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LagrangianDerivedConstants {
    pub mass_kg: f64,
    pub inertia_diag: [f64; 3],
    pub cg_body: [f64; 3],
    pub gravity: f64,
    pub torsion_ref_angles_rad: [f64; 4],
    pub torsion_rates_nm_per_rad: [f64; 4],
    pub arb_rates_nm_per_rad: [f64; 2],
    pub damper_rates_ns_per_m: [f64; 2],
    pub friction_mu: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LagrangianInitialState {
    pub body_pos_init: [f64; 3],
    pub euler_init_rad: [f64; 3],
    pub cg_pos_init: [f64; 3],
    pub cg_vel_init: [f64; 3],
    pub quat_init_wxyz: [f64; 4],
    pub omega_body_init: [f64; 3],
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LagrangianForcingSpec {
    pub kind: String,
    #[serde(rename = "ampN")]
    pub amp_n: [f64; 3],
    pub freq_hz: [f64; 3],
    pub phase_rad: [f64; 3],
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LagrangianWolframDiagnostics {
    #[serde(rename = "maxEnergyDriftJ")]
    pub max_energy_drift_j: f64,
    pub max_rel_energy_drift: f64,
    #[serde(rename = "maxLedgerResidualJ")]
    pub max_ledger_residual_j: f64,
    #[serde(rename = "minNormalForceN")]
    pub min_normal_force_n: f64,
    #[serde(rename = "maxWheelTravelM")]
    pub max_wheel_travel_m: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LagrangianSampleOracle {
    #[serde(rename = "tS")]
    pub t_s: f64,
    pub cg_pos: [f64; 3],
    pub cg_vel: [f64; 3],
    pub quat_wxyz: [f64; 4],
    pub omega_body: [f64; 3],
    pub rocker_angles_rad: [f64; 4],
    #[serde(rename = "normalForcesN")]
    pub normal_forces_n: [f64; 4],
    #[serde(rename = "kineticEnergyJ")]
    pub kinetic_energy_j: f64,
    #[serde(rename = "potentialEnergyJ")]
    pub potential_energy_j: f64,
    #[serde(rename = "totalEnergyJ")]
    pub total_energy_j: f64,
    #[serde(rename = "cumulativeExternalWorkJ")]
    pub cumulative_external_work_j: f64,
    #[serde(rename = "cumulativeDamperDissipationJ")]
    pub cumulative_damper_dissipation_j: f64,
    #[serde(rename = "cumulativeFrictionDissipationJ")]
    pub cumulative_friction_dissipation_j: f64,
    #[serde(rename = "energyLedgerResidualJ")]
    pub energy_ledger_residual_j: f64,
}

#[derive(Clone, Copy, Debug)]
pub struct PluckerInput {
    pub body_points: [Vec3; 6],
    pub upright_points: [Vec3; 6],
    pub hub_body: Vec3,
    pub contact_body: Vec3,
    pub spin_axis_body: Vec3,
    pub force_body: Vec3,
    pub tau_upright: f64,
}

#[derive(Clone, Copy, Debug)]
pub struct PluckerSolution {
    pub axial_forces: [f64; 6],
    pub residual_inf: f64,
    pub rod_unit_dir: Vec3,
    pub rod_unit_dir_dd: [Dd; 3],
    pub axial_force_5_dd: Dd,
}

#[derive(Clone, Copy, Debug)]
pub struct KinematicSlopesFd4 {
    pub c_prime_road: Vec3,
    pub phi_prime_road: Vec3,
    pub k_x: f64,
    pub k_z: f64,
    pub k_phi: f64,
    pub sin_gamma: f64,
    pub envelope_y_err: f64,
    pub d_theta_dy: f64,
    pub motion_ratio: f64,
    pub d_theta_drack: f64,
    pub dl_drack: f64,
    pub k_rack_x: f64,
    pub k_rack_z: f64,
    pub k_rack_phi: f64,
}

#[derive(Clone, Copy, Debug)]
pub struct EnergyBreakdown {
    pub t_body: f64,
    pub t_wheels: f64,
    pub v_grav: f64,
    pub v_tb: f64,
    pub v_arb: f64,
    pub v_bump: f64,
    pub total: f64,
}

#[derive(Clone, Copy, Debug)]
pub struct PowerBalanceSample {
    pub de_dt_analytic: f64,
    pub p_ext: f64,
    pub d_diss: f64,
    pub residual_w: f64,
    pub p_road: f64,
    pub p_aero: f64,
    pub p_drive: f64,
    pub p_impulse: f64,
    pub p_steer: f64,
    pub d_damper: f64,
    pub d_bump: f64,
    pub d_tire: f64,
    pub d_outboard: f64,
}

fn arr3_to_vec3(v: [f64; 3]) -> Vec3 {
    Vec3::new(v[0], v[1], v[2])
}

fn arr4_to_quat(q: [f64; 4]) -> Quat {
    Quat::new(q[0], q[1], q[2], q[3])
}

fn vec3_err(a: Vec3, b: [f64; 3]) -> f64 {
    if !a.x.is_finite()
        || !a.y.is_finite()
        || !a.z.is_finite()
        || !b[0].is_finite()
        || !b[1].is_finite()
        || !b[2].is_finite()
    {
        return f64::INFINITY;
    }
    let err = scalar::js_hypot3(a.x - b[0], a.y - b[1], a.z - b[2]);
    if err.is_finite() {
        err
    } else {
        f64::INFINITY
    }
}

fn quat_angle_err(a: Quat, b: Quat) -> f64 {
    let raw = a.w * b.w + a.x * b.x + a.y * b.y + a.z * b.z;
    if !raw.is_finite() {
        return f64::INFINITY;
    }
    let dot = raw.abs().min(1.0);
    2.0 * dot.acos()
}

fn max_err(a: f64, b: f64) -> f64 {
    if !a.is_finite() || !b.is_finite() {
        f64::INFINITY
    } else if a >= b {
        a
    } else {
        b
    }
}

fn min_order(a: f64, b: f64) -> f64 {
    if !a.is_finite() || !b.is_finite() {
        f64::NEG_INFINITY
    } else if a <= b {
        a
    } else {
        b
    }
}

fn convergence_order(coarse: f64, fine: f64) -> f64 {
    if !coarse.is_finite() || !fine.is_finite() {
        f64::NEG_INFINITY
    } else {
        (coarse / fine.max(1e-18)).log2()
    }
}

fn make_check(
    id: &str,
    category: &str,
    passed: bool,
    metric: f64,
    tolerance: f64,
    detail: impl Into<String>,
) -> L1CheckResult {
    L1CheckResult {
        id: id.to_owned(),
        category: category.to_owned(),
        passed: passed && metric.is_finite(),
        metric: if metric.is_finite() { metric } else { f64::MAX },
        tolerance,
        detail: detail.into(),
    }
}

pub fn parse_sha256sums(contents: &str) -> Result<BTreeMap<String, String>, String> {
    let mut map = BTreeMap::new();
    for (idx, raw_line) in contents.lines().enumerate() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split_whitespace();
        let hash = parts
            .next()
            .ok_or_else(|| format!("SHA256SUMS line {} missing hash", idx + 1))?;
        let name = parts
            .next()
            .ok_or_else(|| format!("SHA256SUMS line {} missing filename", idx + 1))?;
        if parts.next().is_some() {
            return Err(format!("SHA256SUMS line {} has extra tokens", idx + 1));
        }
        if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(format!("SHA256SUMS line {} invalid sha256 {hash:?}", idx + 1));
        }
        let clean_name = name.trim_start_matches('*').to_owned();
        if map
            .insert(clean_name.clone(), hash.to_ascii_lowercase())
            .is_some()
        {
            return Err(format!("SHA256SUMS duplicate entry {clean_name:?}"));
        }
    }
    if map.is_empty() {
        return Err("SHA256SUMS is empty".to_owned());
    }
    Ok(map)
}

pub fn verify_oracle_sha256sums(oracle_dir: &Path) -> Result<BTreeMap<String, Vec<u8>>, String> {
    let sums_path = oracle_dir.join("SHA256SUMS");
    let sums_text = fs::read_to_string(&sums_path)
        .map_err(|e| format!("cannot read {}: {e}", sums_path.display()))?;
    let expected_map = parse_sha256sums(&sums_text)?;
    for required in ["l1_kinematics_v1.json", "l1_lagrangian_v1.json"] {
        if !expected_map.contains_key(required) {
            return Err(format!("SHA256SUMS missing required entry {required}"));
        }
    }
    let mut loaded = BTreeMap::new();
    for (name, expected_hash) in expected_map {
        let file_path = oracle_dir.join(&name);
        let bytes = fs::read(&file_path)
            .map_err(|e| format!("cannot read {}: {e}", file_path.display()))?;
        let actual_hash = hex::encode(Sha256::digest(&bytes));
        if actual_hash != expected_hash {
            return Err(format!(
                "{name}: sha256 mismatch expected={expected_hash} actual={actual_hash}"
            ));
        }
        loaded.insert(name, bytes);
    }
    Ok(loaded)
}

fn solve_linear_6x6_raw(mut a: [[f64; 6]; 6], mut b: [f64; 6]) -> Option<[f64; 6]> {
    for col in 0..6 {
        let mut pivot_row = col;
        let mut max_abs = a[col][col].abs();
        for (row, row_vals) in a.iter().enumerate().skip(col + 1) {
            let val = row_vals[col].abs();
            if val > max_abs {
                max_abs = val;
                pivot_row = row;
            }
        }
        if !max_abs.is_finite() || max_abs < 1e-12 {
            return None;
        }
        if pivot_row != col {
            a.swap(col, pivot_row);
            b.swap(col, pivot_row);
        }
        let diag = a[col][col];
        let pivot_vals = a[col];
        for row in (col + 1)..6 {
            let factor = a[row][col] / diag;
            a[row][col] = 0.0;
            for (dst, &src) in a[row][(col + 1)..]
                .iter_mut()
                .zip(&pivot_vals[(col + 1)..])
            {
                *dst -= factor * src;
            }
            b[row] -= factor * b[col];
        }
    }
    let mut x = [0.0; 6];
    for i in (0..6).rev() {
        let mut sum = b[i];
        for j in (i + 1)..6 {
            sum -= a[i][j] * x[j];
        }
        let val = sum / a[i][i];
        if !val.is_finite() {
            return None;
        }
        x[i] = val;
    }
    Some(x)
}

type Dd = (f64, f64);

fn two_sum(a: f64, b: f64) -> Dd {
    let s = a + b;
    let bb = s - a;
    let e = (a - (s - bb)) + (b - bb);
    (s, e)
}

fn split_f64(a: f64) -> (f64, f64) {
    let c = 134_217_729.0 * a;
    let hi = c - (c - a);
    let lo = a - hi;
    (hi, lo)
}

fn two_prod(a: f64, b: f64) -> Dd {
    let p = a * b;
    let (a_hi, a_lo) = split_f64(a);
    let (b_hi, b_lo) = split_f64(b);
    let e = ((a_hi * b_hi - p) + a_hi * b_lo + a_lo * b_hi) + a_lo * b_lo;
    (p, e)
}

fn dd_add(a: Dd, b: Dd) -> Dd {
    let (s, e) = two_sum(a.0, b.0);
    two_sum(s, e + a.1 + b.1)
}

fn dd_sub(a: Dd, b: Dd) -> Dd {
    dd_add(a, (-b.0, -b.1))
}

fn dd_mul(a: Dd, b: Dd) -> Dd {
    let (p, e) = two_prod(a.0, b.0);
    two_sum(p, e + a.0 * b.1 + a.1 * b.0)
}

fn dd_div(a: Dd, b: Dd) -> Dd {
    let q1 = a.0 / b.0;
    let r = dd_sub(a, dd_mul((q1, 0.0), b));
    let q2 = r.0 / b.0;
    let r2 = dd_sub(r, dd_mul((q2, 0.0), b));
    let q3 = r2.0 / b.0;
    dd_add(two_sum(q1, q2), (q3, 0.0))
}

fn dd_sqrt(a: Dd) -> Dd {
    if a.0 <= 0.0 {
        return (0.0, 0.0);
    }
    let x = a.0.sqrt();
    let ax = dd_sub(a, two_prod(x, x));
    let dx = (ax.0 + ax.1) / (2.0 * x);
    two_sum(x, dx)
}

fn dd_vec3_sub(a: Vec3, b: Vec3) -> [Dd; 3] {
    [
        two_sum(a.x, -b.x),
        two_sum(a.y, -b.y),
        two_sum(a.z, -b.z),
    ]
}

fn dd_vec3_dot(a: [Dd; 3], b: [Dd; 3]) -> Dd {
    dd_add(
        dd_add(dd_mul(a[0], b[0]), dd_mul(a[1], b[1])),
        dd_mul(a[2], b[2]),
    )
}

fn dd_vec3_cross(a: [Dd; 3], b: [Dd; 3]) -> [Dd; 3] {
    [
        dd_sub(dd_mul(a[1], b[2]), dd_mul(a[2], b[1])),
        dd_sub(dd_mul(a[2], b[0]), dd_mul(a[0], b[2])),
        dd_sub(dd_mul(a[0], b[1]), dd_mul(a[1], b[0])),
    ]
}

fn solve_linear_6x6_dd(a: [[Dd; 6]; 6], b: [Dd; 6]) -> Option<[Dd; 6]> {
    let mut a_hi = [[0.0; 6]; 6];
    let mut b_hi = [0.0; 6];
    for row in 0..6 {
        b_hi[row] = b[row].0;
        for col in 0..6 {
            a_hi[row][col] = a[row][col].0;
        }
    }
    let x0 = solve_linear_6x6_raw(a_hi, b_hi)?;
    let mut x = x0.map(|v| (v, 0.0));
    for _ in 0..4 {
        let mut r = [0.0; 6];
        for row in 0..6 {
            let mut acc = b[row];
            for col in 0..6 {
                let prod = dd_mul(a[row][col], x[col]);
                acc = dd_sub(acc, prod);
            }
            r[row] = acc.0 + acc.1;
        }
        let dx = solve_linear_6x6_raw(a_hi, r)?;
        let mut max_dx = 0.0_f64;
        for i in 0..6 {
            x[i] = dd_add(x[i], (dx[i], 0.0));
            max_dx = max_err(max_dx, dx[i].abs());
        }
        if !max_dx.is_finite() {
            return None;
        }
        if max_dx == 0.0 {
            break;
        }
    }
    Some(x)
}

fn solve_linear_6x6(a: [[f64; 6]; 6], b: [f64; 6]) -> Option<[f64; 6]> {
    let a_dd = a.map(|row| row.map(|v| (v, 0.0)));
    let b_dd = b.map(|v| (v, 0.0));
    Some(solve_linear_6x6_dd(a_dd, b_dd)?.map(|v| v.0 + v.1))
}

pub fn solve_plucker_6x6(input: &PluckerInput) -> Option<PluckerSolution> {
    let inv_l: Dd = (1.0 / PLUCKER_REF_LEN_M, 0.0);
    let mut mat = [[(0.0, 0.0); 6]; 6];
    let mut rod_dir_5 = Vec3::zero();
    let mut rod_dir_5_dd = [(0.0, 0.0); 3];
    for (k, (&bp, &up)) in input
        .body_points
        .iter()
        .zip(&input.upright_points)
        .enumerate()
    {
        let diff = dd_vec3_sub(bp, up);
        let len_sq = dd_vec3_dot(diff, diff);
        let len = dd_sqrt(len_sq);
        if !len.0.is_finite() || len.0 < 1e-12 {
            return None;
        }
        let u = [
            dd_div(diff[0], len),
            dd_div(diff[1], len),
            dd_div(diff[2], len),
        ];
        if k == 5 {
            rod_dir_5_dd = u;
            rod_dir_5 = Vec3::new(u[0].0 + u[0].1, u[1].0 + u[1].1, u[2].0 + u[2].1);
        }
        let r = dd_vec3_sub(up, input.hub_body);
        let m = dd_vec3_cross(r, u);
        mat[0][k] = u[0];
        mat[1][k] = u[1];
        mat[2][k] = u[2];
        mat[3][k] = dd_mul(m[0], inv_l);
        mat[4][k] = dd_mul(m[1], inv_l);
        mat[5][k] = dd_mul(m[2], inv_l);
    }
    let r_cp = dd_vec3_sub(input.contact_body, input.hub_body);
    let f_b = [
        (input.force_body.x, 0.0),
        (input.force_body.y, 0.0),
        (input.force_body.z, 0.0),
    ];
    let m_raw = dd_vec3_cross(r_cp, f_b);
    let spin_v = [
        (input.spin_axis_body.x, 0.0),
        (input.spin_axis_body.y, 0.0),
        (input.spin_axis_body.z, 0.0),
    ];
    let spin_len = dd_sqrt(dd_vec3_dot(spin_v, spin_v));
    if !spin_len.0.is_finite() {
        return None;
    }
    let spin_unit = if spin_len.0 > 1e-12 {
        [
            dd_div(spin_v[0], spin_len),
            dd_div(spin_v[1], spin_len),
            dd_div(spin_v[2], spin_len),
        ]
    } else {
        [(0.0, 0.0), (0.0, 0.0), (1.0, 0.0)]
    };
    let m_spin_comp = dd_vec3_dot(m_raw, spin_unit);
    let tau_dd = (input.tau_upright, 0.0);
    let m_ext = [
        dd_add(
            dd_sub(m_raw[0], dd_mul(spin_unit[0], m_spin_comp)),
            dd_mul(spin_unit[0], tau_dd),
        ),
        dd_add(
            dd_sub(m_raw[1], dd_mul(spin_unit[1], m_spin_comp)),
            dd_mul(spin_unit[1], tau_dd),
        ),
        dd_add(
            dd_sub(m_raw[2], dd_mul(spin_unit[2], m_spin_comp)),
            dd_mul(spin_unit[2], tau_dd),
        ),
    ];
    let rhs = [
        (-f_b[0].0, -f_b[0].1),
        (-f_b[1].0, -f_b[1].1),
        (-f_b[2].0, -f_b[2].1),
        dd_mul((-m_ext[0].0, -m_ext[0].1), inv_l),
        dd_mul((-m_ext[1].0, -m_ext[1].1), inv_l),
        dd_mul((-m_ext[2].0, -m_ext[2].1), inv_l),
    ];
    let axial_dd = solve_linear_6x6_dd(mat, rhs)?;
    let axial_forces = axial_dd.map(|v| v.0 + v.1);
    let mut residual_inf = 0.0_f64;
    for row in 0..6 {
        let mut diff = rhs[row];
        for col in 0..6 {
            diff = dd_sub(diff, dd_mul(mat[row][col], axial_dd[col]));
        }
        residual_inf = max_err(residual_inf, (diff.0 + diff.1).abs());
    }
    if !residual_inf.is_finite() || axial_forces.iter().any(|v| !v.is_finite()) {
        return None;
    }
    Some(PluckerSolution {
        axial_forces,
        residual_inf,
        rod_unit_dir: rod_dir_5,
        rod_unit_dir_dd: rod_dir_5_dd,
        axial_force_5_dd: axial_dd[5],
    })
}

pub fn corner_six_rod_endpoints(
    axle: &AxleMechanismSpecV1,
    corner: &CornerGeometry,
    sol: &CornerSolution,
    rack_shift: f64,
    camber_shim_deg: f64,
) -> ([Vec3; 6], [Vec3; 6], Vec3, Vec3) {
    let zs = corner.z_sign;
    let d = &corner.design;
    let (sin_r, cos_r) = scalar::sin_cos(sol.rocker_angle);
    let tip = Vec3::new(
        d.pivot.x + d.push_arm.x * cos_r - d.push_arm.y * sin_r,
        d.pivot.y + d.push_arm.x * sin_r + d.push_arm.y * cos_r,
        d.pivot.z + d.push_arm.z,
    );
    let dtip = Vec3::new(
        -d.push_arm.x * sin_r - d.push_arm.y * cos_r,
        d.push_arm.x * cos_r - d.push_arm.y * sin_r,
        0.0,
    );
    let rack_z = if corner.front { rack_shift } else { 0.0 };
    let body_points = [
        Vec3::new(
            axle.lower_front_inner[0],
            axle.lower_front_inner[1],
            zs * axle.lower_front_inner[2],
        ),
        Vec3::new(
            axle.lower_rear_inner[0],
            axle.lower_rear_inner[1],
            zs * axle.lower_rear_inner[2],
        ),
        Vec3::new(
            axle.upper_front_inner[0],
            axle.upper_front_inner[1],
            zs * axle.upper_front_inner[2],
        ),
        Vec3::new(
            axle.upper_rear_inner[0],
            axle.upper_rear_inner[1],
            zs * axle.upper_rear_inner[2],
        ),
        Vec3::new(
            axle.tie_rod_inner[0],
            axle.tie_rod_inner[1],
            zs * axle.tie_rod_inner[2] + rack_z,
        ),
        tip,
    ];
    let rodrigues = |axis: Vec3, ang: f64, v: Vec3| -> Vec3 {
        let (s, c) = scalar::sin_cos(ang);
        let omc = 1.0 - c;
        let dot = axis.x * v.x + axis.y * v.y + axis.z * v.z;
        Vec3::new(
            v.x * c + (axis.y * v.z - axis.z * v.y) * s + axis.x * dot * omc,
            v.y * c + (axis.z * v.x - axis.x * v.z) * s + axis.y * dot * omc,
            v.z * c + (axis.x * v.y - axis.y * v.x) * s + axis.z * dot * omc,
        )
    };
    let shim_undo = if camber_shim_deg.abs() > 0.0 {
        Quat::from_axis_angle(Vec3::new(1.0, 0.0, 0.0), -zs * camber_shim_deg * DEG)
    } else {
        Quat::identity()
    };
    let bl = d.axis_l_point.add(rodrigues(d.axis_l, sol.th_l, d.bl_off_l));
    let uf = body_points[2];
    let ur = body_points[3];
    let u_diff = uf.sub(ur);
    let u_len = scalar::js_hypot3(u_diff.x, u_diff.y, u_diff.z);
    let axis_u = u_diff.scale(1.0 / u_len);
    let rest_upright_quat = corner.rest_quat.multiply(shim_undo);
    let bu_rest = Vec3::new(
        axle.upper_ball_joint[0],
        axle.upper_ball_joint[1],
        zs * axle.upper_ball_joint[2],
    )
    .apply_quat(rest_upright_quat)
    .add(corner.rest_center);
    let bu = ur.add(rodrigues(axis_u, sol.th_u, bu_rest.sub(ur)));
    let qu = sol.wheel_quat.multiply(corner.rest_quat.conjugate());
    let bt = bl.add(d.t_off_bl.apply_quat(qu));
    let pu = sol.push_point;
    let upright_points = [bl, bl, bu, bu, bt, pu];
    let spin_axis_body = d.axle0.apply_quat(qu);
    (body_points, upright_points, spin_axis_body, dtip)
}

fn align_quat_hemisphere(q: Quat, reference: Quat) -> Quat {
    let dot = q.w * reference.w + q.x * reference.x + q.y * reference.y + q.z * reference.z;
    if dot < 0.0 {
        Quat::new(-q.w, -q.x, -q.y, -q.z)
    } else {
        q
    }
}

#[allow(clippy::too_many_arguments)]
fn quat_spatial_omega_fd8(
    q0: Quat,
    qm4: Quat,
    qm3: Quat,
    qm2: Quat,
    qm1: Quat,
    qp1: Quat,
    qp2: Quat,
    qp3: Quat,
    qp4: Quat,
    h: f64,
) -> Vec3 {
    let qm4 = align_quat_hemisphere(qm4, q0);
    let qm3 = align_quat_hemisphere(qm3, q0);
    let qm2 = align_quat_hemisphere(qm2, q0);
    let qm1 = align_quat_hemisphere(qm1, q0);
    let qp1 = align_quat_hemisphere(qp1, q0);
    let qp2 = align_quat_hemisphere(qp2, q0);
    let qp3 = align_quat_hemisphere(qp3, q0);
    let qp4 = align_quat_hemisphere(qp4, q0);
    let inv = 1.0 / (840.0 * h);
    let dq = Quat::new(
        (-3.0 * qp4.w + 32.0 * qp3.w - 168.0 * qp2.w + 672.0 * qp1.w - 672.0 * qm1.w
            + 168.0 * qm2.w
            - 32.0 * qm3.w
            + 3.0 * qm4.w)
            * inv,
        (-3.0 * qp4.x + 32.0 * qp3.x - 168.0 * qp2.x + 672.0 * qp1.x - 672.0 * qm1.x
            + 168.0 * qm2.x
            - 32.0 * qm3.x
            + 3.0 * qm4.x)
            * inv,
        (-3.0 * qp4.y + 32.0 * qp3.y - 168.0 * qp2.y + 672.0 * qp1.y - 672.0 * qm1.y
            + 168.0 * qm2.y
            - 32.0 * qm3.y
            + 3.0 * qm4.y)
            * inv,
        (-3.0 * qp4.z + 32.0 * qp3.z - 168.0 * qp2.z + 672.0 * qp1.z - 672.0 * qm1.z
            + 168.0 * qm2.z
            - 32.0 * qm3.z
            + 3.0 * qm4.z)
            * inv,
    );
    let prod = dq.multiply(q0.conjugate());
    Vec3::new(2.0 * prod.x, 2.0 * prod.y, 2.0 * prod.z)
}

#[allow(clippy::too_many_arguments)]
fn vec3_fd8(
    vm4: Vec3,
    vm3: Vec3,
    vm2: Vec3,
    vm1: Vec3,
    vp1: Vec3,
    vp2: Vec3,
    vp3: Vec3,
    vp4: Vec3,
    h: f64,
) -> Vec3 {
    let inv = 1.0 / (840.0 * h);
    Vec3::new(
        (-3.0 * vp4.x + 32.0 * vp3.x - 168.0 * vp2.x + 672.0 * vp1.x - 672.0 * vm1.x
            + 168.0 * vm2.x
            - 32.0 * vm3.x
            + 3.0 * vm4.x)
            * inv,
        (-3.0 * vp4.y + 32.0 * vp3.y - 168.0 * vp2.y + 672.0 * vp1.y - 672.0 * vm1.y
            + 168.0 * vm2.y
            - 32.0 * vm3.y
            + 3.0 * vm4.y)
            * inv,
        (-3.0 * vp4.z + 32.0 * vp3.z - 168.0 * vp2.z + 672.0 * vp1.z - 672.0 * vm1.z
            + 168.0 * vm2.z
            - 32.0 * vm3.z
            + 3.0 * vm4.z)
            * inv,
    )
}

#[allow(clippy::too_many_arguments)]
fn scalar_fd8(
    fm4: f64,
    fm3: f64,
    fm2: f64,
    fm1: f64,
    fp1: f64,
    fp2: f64,
    fp3: f64,
    fp4: f64,
    h: f64,
) -> f64 {
    (-3.0 * fp4 + 32.0 * fp3 - 168.0 * fp2 + 672.0 * fp1 - 672.0 * fm1 + 168.0 * fm2 - 32.0 * fm3
        + 3.0 * fm4)
        / (840.0 * h)
}

pub fn compute_kinematic_slopes_analytic(
    axle: &AxleMechanismSpecV1,
    corner: &CornerGeometry,
    sol: &CornerSolution,
    body_quat: Quat,
    rack_shift: f64,
    camber_shim_deg: f64,
) -> Option<KinematicSlopesFd4> {
    let (bp, up, spin_axis_b, dtip) =
        corner_six_rod_endpoints(axle, corner, sol, rack_shift, camber_shim_deg);
    let hub_b = sol.wheel_pos_body;
    let contact_b = sol.contact_body;
    let nb = rotate_inverse(body_quat, Vec3::new(0.0, 1.0, 0.0));
    let mut mat = [[0.0; 6]; 6];
    let mut u4_z = 0.0;
    for k in 0..5 {
        let diff = bp[k].sub(up[k]);
        let len = scalar::js_hypot3(diff.x, diff.y, diff.z);
        if !len.is_finite() || len < 1e-12 {
            return None;
        }
        let u = diff.scale(1.0 / len);
        if k == 4 {
            u4_z = u.z;
        }
        let r = up[k].sub(hub_b);
        let m = r.cross(u);
        mat[k][0] = u.x;
        mat[k][1] = u.y;
        mat[k][2] = u.z;
        mat[k][3] = m.x;
        mat[k][4] = m.y;
        mat[k][5] = m.z;
    }
    let r_cp = contact_b.sub(hub_b);
    let cp_cross_nb = r_cp.cross(nb);
    mat[5][0] = nb.x;
    mat[5][1] = nb.y;
    mat[5][2] = nb.z;
    mat[5][3] = cp_cross_nb.x;
    mat[5][4] = cp_cross_nb.y;
    mat[5][5] = cp_cross_nb.z;

    let sol_y = solve_linear_6x6(mat, [0.0, 0.0, 0.0, 0.0, 0.0, 1.0])?;
    let c_prime_b = Vec3::new(sol_y[0], sol_y[1], sol_y[2]);
    let phi_prime_b = Vec3::new(sol_y[3], sol_y[4], sol_y[5]);
    let k_phi = phi_prime_b.dot(spin_axis_b);
    let phi_perp_b = phi_prime_b.sub(spin_axis_b.scale(k_phi));
    let p_bearing_b = c_prime_b.add(phi_perp_b.cross(r_cp));
    let p_bearing_r = rotate(body_quat, p_bearing_b);
    let c_prime_road = rotate(body_quat, c_prime_b);
    let phi_prime_road = rotate(body_quat, phi_prime_b);

    let rod_diff = bp[5].sub(up[5]);
    let rod_len = scalar::js_hypot3(rod_diff.x, rod_diff.y, rod_diff.z);
    if !rod_len.is_finite() || rod_len < 1e-12 {
        return None;
    }
    let u5 = rod_diff.scale(1.0 / rod_len);
    let denom = u5.dot(dtip);
    if !denom.is_finite() || denom.abs() < 1e-12 {
        return None;
    }
    let pu_prime_b = c_prime_b.add(phi_prime_b.cross(up[5].sub(hub_b)));
    let d_theta_dyc = u5.dot(pu_prime_b) / denom;
    let d_theta_dy = -d_theta_dyc;

    let d = &corner.design;
    let (sin_r, cos_r) = scalar::sin_cos(sol.rocker_angle);
    let dmp_tip = Vec3::new(
        d.pivot.x + d.damper_arm.x * cos_r - d.damper_arm.y * sin_r,
        d.pivot.y + d.damper_arm.x * sin_r + d.damper_arm.y * cos_r,
        d.pivot.z + d.damper_arm.z,
    );
    let dmp_v = dmp_tip.sub(d.damper);
    let coil_len = scalar::js_hypot3(dmp_v.x, dmp_v.y, dmp_v.z);
    if !coil_len.is_finite() || coil_len < 1e-12 {
        return None;
    }
    let ddmp = Vec3::new(
        -d.damper_arm.x * sin_r - d.damper_arm.y * cos_r,
        d.damper_arm.x * cos_r - d.damper_arm.y * sin_r,
        0.0,
    );
    let dl_dtheta = dmp_v.dot(ddmp) / coil_len;
    let motion_ratio = dl_dtheta * d_theta_dy;

    let (d_theta_drack, dl_drack, k_rack_x, k_rack_z, k_rack_phi) = if corner.front {
        if let Some(sol_r) = solve_linear_6x6(mat, [0.0, 0.0, 0.0, 0.0, u4_z, 0.0]) {
            let c_rack_b = Vec3::new(sol_r[0], sol_r[1], sol_r[2]);
            let phi_rack_b = Vec3::new(sol_r[3], sol_r[4], sol_r[5]);
            let r_phi = phi_rack_b.dot(spin_axis_b);
            let phi_rack_perp = phi_rack_b.sub(spin_axis_b.scale(r_phi));
            let p_rack_r = rotate(body_quat, c_rack_b.add(phi_rack_perp.cross(r_cp)));
            let pu_rack_b = c_rack_b.add(phi_rack_b.cross(up[5].sub(hub_b)));
            let dth_dr = u5.dot(pu_rack_b) / denom;
            (dth_dr, dl_dtheta * dth_dr, p_rack_r.x, p_rack_r.z, r_phi)
        } else {
            (0.0, 0.0, 0.0, 0.0, 0.0)
        }
    } else {
        (0.0, 0.0, 0.0, 0.0, 0.0)
    };

    let a_road = rotate(body_quat, spin_axis_b);
    Some(KinematicSlopesFd4 {
        c_prime_road,
        phi_prime_road,
        k_x: p_bearing_r.x,
        k_z: p_bearing_r.z,
        k_phi,
        sin_gamma: -a_road.y,
        envelope_y_err: (p_bearing_r.y - 1.0).abs(),
        d_theta_dy,
        motion_ratio,
        d_theta_drack,
        dl_drack,
        k_rack_x,
        k_rack_z,
        k_rack_phi,
    })
}

pub fn extract_kinematic_slopes_fd4(
    corner: &CornerGeometry,
    body_pos: Vec3,
    body_quat: Quat,
    rack_shift: f64,
    road_y: f64,
) -> Option<KinematicSlopesFd4> {
    let h = 5e-4;
    let s0 = solve_corner(corner, body_pos, body_quat, rack_shift, None, true, road_y);
    if !s0.ok {
        return None;
    }
    let seed = Some(s0.seed);
    let sp1 = solve_corner(
        corner,
        body_pos,
        body_quat,
        rack_shift,
        seed,
        false,
        road_y + h,
    );
    let sp2 = solve_corner(
        corner,
        body_pos,
        body_quat,
        rack_shift,
        seed,
        false,
        road_y + 2.0 * h,
    );
    let sp3 = solve_corner(
        corner,
        body_pos,
        body_quat,
        rack_shift,
        seed,
        false,
        road_y + 3.0 * h,
    );
    let sp4 = solve_corner(
        corner,
        body_pos,
        body_quat,
        rack_shift,
        seed,
        false,
        road_y + 4.0 * h,
    );
    let sm1 = solve_corner(
        corner,
        body_pos,
        body_quat,
        rack_shift,
        seed,
        false,
        road_y - h,
    );
    let sm2 = solve_corner(
        corner,
        body_pos,
        body_quat,
        rack_shift,
        seed,
        false,
        road_y - 2.0 * h,
    );
    let sm3 = solve_corner(
        corner,
        body_pos,
        body_quat,
        rack_shift,
        seed,
        false,
        road_y - 3.0 * h,
    );
    let sm4 = solve_corner(
        corner,
        body_pos,
        body_quat,
        rack_shift,
        seed,
        false,
        road_y - 4.0 * h,
    );
    if !(sp1.ok && sp2.ok && sp3.ok && sp4.ok && sm1.ok && sm2.ok && sm3.ok && sm4.ok) {
        return None;
    }

    let c_prime_road = vec3_fd8(
        sm4.wheel_pos_road,
        sm3.wheel_pos_road,
        sm2.wheel_pos_road,
        sm1.wheel_pos_road,
        sp1.wheel_pos_road,
        sp2.wheel_pos_road,
        sp3.wheel_pos_road,
        sp4.wheel_pos_road,
        h,
    );
    let q0 = body_quat.multiply(s0.wheel_quat);
    let phi_prime_road = quat_spatial_omega_fd8(
        q0,
        body_quat.multiply(sm4.wheel_quat),
        body_quat.multiply(sm3.wheel_quat),
        body_quat.multiply(sm2.wheel_quat),
        body_quat.multiply(sm1.wheel_quat),
        body_quat.multiply(sp1.wheel_quat),
        body_quat.multiply(sp2.wheel_quat),
        body_quat.multiply(sp3.wheel_quat),
        body_quat.multiply(sp4.wheel_quat),
        h,
    );
    let a_road = Vec3::new(0.0, 0.0, 1.0).apply_quat(q0);
    let k_phi = phi_prime_road.dot(a_road);
    let phi_perp = phi_prime_road.sub(a_road.scale(k_phi));
    let r_cp_road = s0.contact_road.sub(s0.wheel_pos_road);
    let p_bearing_prime = c_prime_road.add(phi_perp.cross(r_cp_road));

    let d_theta_dy = -scalar_fd8(
        sm4.rocker_angle,
        sm3.rocker_angle,
        sm2.rocker_angle,
        sm1.rocker_angle,
        sp1.rocker_angle,
        sp2.rocker_angle,
        sp3.rocker_angle,
        sp4.rocker_angle,
        h,
    );
    let motion_ratio = -scalar_fd8(
        sm4.coil_length,
        sm3.coil_length,
        sm2.coil_length,
        sm1.coil_length,
        sp1.coil_length,
        sp2.coil_length,
        sp3.coil_length,
        sp4.coil_length,
        h,
    );

    let (d_theta_drack, dl_drack, k_rack_x, k_rack_z, k_rack_phi) = if corner.front {
        let rp1 = solve_corner(
            corner,
            body_pos,
            body_quat,
            rack_shift + h,
            seed,
            false,
            road_y,
        );
        let rp2 = solve_corner(
            corner,
            body_pos,
            body_quat,
            rack_shift + 2.0 * h,
            seed,
            false,
            road_y,
        );
        let rp3 = solve_corner(
            corner,
            body_pos,
            body_quat,
            rack_shift + 3.0 * h,
            seed,
            false,
            road_y,
        );
        let rp4 = solve_corner(
            corner,
            body_pos,
            body_quat,
            rack_shift + 4.0 * h,
            seed,
            false,
            road_y,
        );
        let rm1 = solve_corner(
            corner,
            body_pos,
            body_quat,
            rack_shift - h,
            seed,
            false,
            road_y,
        );
        let rm2 = solve_corner(
            corner,
            body_pos,
            body_quat,
            rack_shift - 2.0 * h,
            seed,
            false,
            road_y,
        );
        let rm3 = solve_corner(
            corner,
            body_pos,
            body_quat,
            rack_shift - 3.0 * h,
            seed,
            false,
            road_y,
        );
        let rm4 = solve_corner(
            corner,
            body_pos,
            body_quat,
            rack_shift - 4.0 * h,
            seed,
            false,
            road_y,
        );
        if rp1.ok && rp2.ok && rp3.ok && rp4.ok && rm1.ok && rm2.ok && rm3.ok && rm4.ok {
            let c_rack = vec3_fd8(
                rm4.wheel_pos_road,
                rm3.wheel_pos_road,
                rm2.wheel_pos_road,
                rm1.wheel_pos_road,
                rp1.wheel_pos_road,
                rp2.wheel_pos_road,
                rp3.wheel_pos_road,
                rp4.wheel_pos_road,
                h,
            );
            let phi_rack = quat_spatial_omega_fd8(
                q0,
                body_quat.multiply(rm4.wheel_quat),
                body_quat.multiply(rm3.wheel_quat),
                body_quat.multiply(rm2.wheel_quat),
                body_quat.multiply(rm1.wheel_quat),
                body_quat.multiply(rp1.wheel_quat),
                body_quat.multiply(rp2.wheel_quat),
                body_quat.multiply(rp3.wheel_quat),
                body_quat.multiply(rp4.wheel_quat),
                h,
            );
            let rack_phi = phi_rack.dot(a_road);
            let phi_rack_perp = phi_rack.sub(a_road.scale(rack_phi));
            let p_rack = c_rack.add(phi_rack_perp.cross(r_cp_road));
            (
                scalar_fd8(
                    rm4.rocker_angle,
                    rm3.rocker_angle,
                    rm2.rocker_angle,
                    rm1.rocker_angle,
                    rp1.rocker_angle,
                    rp2.rocker_angle,
                    rp3.rocker_angle,
                    rp4.rocker_angle,
                    h,
                ),
                scalar_fd8(
                    rm4.coil_length,
                    rm3.coil_length,
                    rm2.coil_length,
                    rm1.coil_length,
                    rp1.coil_length,
                    rp2.coil_length,
                    rp3.coil_length,
                    rp4.coil_length,
                    h,
                ),
                p_rack.x,
                p_rack.z,
                rack_phi,
            )
        } else {
            (0.0, 0.0, 0.0, 0.0, 0.0)
        }
    } else {
        (0.0, 0.0, 0.0, 0.0, 0.0)
    };

    Some(KinematicSlopesFd4 {
        c_prime_road,
        phi_prime_road,
        k_x: p_bearing_prime.x,
        k_z: p_bearing_prime.z,
        k_phi,
        sin_gamma: -a_road.y,
        envelope_y_err: (p_bearing_prime.y - 1.0).abs(),
        d_theta_dy,
        motion_ratio,
        d_theta_drack,
        dl_drack,
        k_rack_x,
        k_rack_z,
        k_rack_phi,
    })
}

fn rig_vehicle_setup(rig: &KinematicsRigOracle) -> (VehicleSpecV1, SetupV1) {
    let mut vehicle = VehicleSpecV1::f1_2026_default();
    let mut setup = SetupV1::f1_2026_default();
    vehicle.wheel_radius = rig.wheel_radius;
    if rig.front {
        vehicle.front_suspension = rig.axle_spec;
        setup.tie_rod_delta_mm_f = rig.tie_rod_delta_mm;
        setup.camber_shim_deg_f = rig.camber_shim_deg;
        setup.rod_length_delta_mm_f = rig.rod_length_delta_mm;
    } else {
        vehicle.rear_suspension = rig.axle_spec;
        setup.tie_rod_delta_mm_r = rig.tie_rod_delta_mm;
        setup.camber_shim_deg_r = rig.camber_shim_deg;
        setup.rod_length_delta_mm_r = rig.rod_length_delta_mm;
    }
    (vehicle, setup)
}

fn check_oracle_kinematics(
    kin: &KinematicsOracleFile,
) -> (Vec<L1CheckResult>, usize, usize) {
    let mut checks = Vec::new();
    let required_families = [
        "f1_2026_front_pushrod",
        "f1_2026_rear_pullrod",
        "high_caster_kpi_shim",
        "inclined_rc_antidive",
        "ackermann_trapezoid_pair",
    ];
    let present: BTreeSet<&str> = kin.rigs.iter().map(|r| r.rig_family.as_str()).collect();
    let missing: Vec<&str> = required_families
        .iter()
        .copied()
        .filter(|f| !present.contains(f))
        .collect();
    let schema_ok = kin.schema_version == "fs01.l1_kinematics.v1"
        && kin.working_precision >= 50
        && missing.is_empty()
        && kin.plucker_cases.len() == 120;
    checks.push(make_check(
        "oracle_kinematics_schema_and_coverage",
        "oracle_integrity",
        schema_ok,
        if schema_ok { 0.0 } else { 1.0 },
        0.0,
        format!(
            "schema={} precision={} rigs={} missing_families={missing:?} plucker_cases={}",
            kin.schema_version,
            kin.working_precision,
            kin.rigs.len(),
            kin.plucker_cases.len()
        ),
    ));

    let mut max_assembly_err = 0.0_f64;
    let mut worst_assembly_rig = String::new();
    let mut max_pose_err = 0.0_f64;
    let mut worst_pose_desc = String::new();
    let mut max_slope_err = 0.0_f64;
    let mut worst_slope_desc = String::new();
    let mut max_analytic_self_err = 0.0_f64;
    let mut max_fd4_self_err = 0.0_f64;
    let mut total_points = 0_usize;

    for rig in &kin.rigs {
        let (vehicle, setup) = rig_vehicle_setup(rig);
        let Some(asm_pose) = derive_axle_assembly_pose(
            &rig.axle_spec,
            rig.wheel_radius,
            rig.tie_rod_delta_mm,
            rig.camber_shim_deg,
        ) else {
            max_assembly_err = f64::INFINITY;
            worst_assembly_rig = format!("{}: derive_axle_assembly_pose returned None", rig.id);
            continue;
        };
        let Some((geom, _)) = suspension_build_from_spec(&vehicle, &setup) else {
            max_assembly_err = f64::INFINITY;
            worst_assembly_rig = format!("{}: suspension_build_from_spec returned None", rig.id);
            continue;
        };
        let ap = &rig.assembly_pose;
        let zs = ap.z_sign;
        let mirror_z = |v: Vec3| Vec3::new(v.x, v.y, zs * v.z);
        let mirror_axis = |v: Vec3| Vec3::new(zs * v.x, zs * v.y, v.z);
        let corner = &geom.corners[ap.corner_index];
        let zero_sol = solve_corner(corner, Vec3::zero(), Quat::identity(), 0.0, None, true, 0.0);
        let rig_asm_err = if !zero_sol.ok {
            f64::INFINITY
        } else {
            [
                vec3_err(mirror_z(asm_pose.hub_center), ap.hub_center),
                vec3_err(mirror_axis(asm_pose.wheel_axis), ap.wheel_axis),
                vec3_err(mirror_z(asm_pose.lower_ball_joint_chassis), ap.lower_ball_joint),
                vec3_err(mirror_z(asm_pose.upper_ball_joint_chassis), ap.upper_ball_joint),
                vec3_err(
                    mirror_z(asm_pose.tie_rod_ball_joint_chassis),
                    ap.tie_rod_ball_joint,
                ),
                vec3_err(mirror_z(asm_pose.rod_outer_mount_chassis), ap.rod_outer_mount),
                vec3_err(zero_sol.contact_body, ap.contact_body),
                (zero_sol.rocker_angle - ap.rocker_angle_rad).abs(),
                (zero_sol.coil_length - ap.damper_length_m).abs(),
                (asm_pose.static_camber_deg - ap.static_camber_deg).abs() * DEG,
                (asm_pose.static_toe_deg - ap.static_toe_deg).abs() * DEG,
                max_err(
                    max_err(zero_sol.th_l.abs(), zero_sol.th_u.abs()),
                    zero_sol.spin.abs(),
                ),
            ]
            .into_iter()
            .fold(0.0_f64, max_err)
        };
        if rig_asm_err > max_assembly_err
            || (!rig_asm_err.is_finite() && max_assembly_err.is_finite())
        {
            max_assembly_err = max_err(max_assembly_err, rig_asm_err);
            worst_assembly_rig = if !zero_sol.ok {
                format!("{}: zero_sol solve_corner not ok", rig.id)
            } else {
                format!("{} (err={rig_asm_err:.3e})", rig.id)
            };
        }

        for pose in &rig.poses {
            total_points += 1;
            let c_geom = &geom.corners[pose.corner_index];
            let body_pos = arr3_to_vec3(pose.body_pos);
            let body_quat = arr4_to_quat(pose.body_quat_wxyz);
            let sol = solve_corner(
                c_geom,
                body_pos,
                body_quat,
                pose.rack_shift_m,
                None,
                true,
                pose.road_y_m,
            );
            if !sol.ok {
                max_pose_err = f64::INFINITY;
                worst_pose_desc = format!("{}/{}: solve_corner not ok", rig.id, pose.pose_id);
                continue;
            }
            let axis_body = Vec3::new(0.0, 0.0, 1.0).apply_quat(sol.wheel_quat);
            let axis_road = Vec3::new(0.0, 0.0, 1.0).apply_quat(body_quat.multiply(sol.wheel_quat));
            let steer_rad = wheel_steer(sol.wheel_quat);
            let sin_gamma = sol.sin_gamma;
            let p_err = [
                vec3_err(sol.wheel_pos_body, pose.hub_center_body),
                vec3_err(sol.contact_body, pose.contact_body),
                vec3_err(sol.wheel_pos_road, pose.hub_center_road),
                vec3_err(sol.contact_road, pose.contact_road),
                vec3_err(sol.push_point, pose.rod_outer_mount_body),
                vec3_err(axis_body, pose.wheel_axis_body),
                vec3_err(axis_road, pose.wheel_axis_road),
                (sol.rocker_angle - pose.rocker_angle_rad).abs(),
                (sol.coil_length - pose.damper_length_m).abs(),
                (steer_rad - pose.wheel_steer_rad).abs(),
                (sin_gamma - pose.sin_gamma).abs(),
                (sin_gamma + axis_road.y).abs(),
            ]
            .into_iter()
            .fold(0.0_f64, max_err);
            if p_err > max_pose_err || (!p_err.is_finite() && max_pose_err.is_finite()) {
                max_pose_err = max_err(max_pose_err, p_err);
                worst_pose_desc = format!("{}/{} (err={p_err:.3e})", rig.id, pose.pose_id);
            }

            let Some(an) = compute_kinematic_slopes_analytic(
                &rig.axle_spec,
                c_geom,
                &sol,
                body_quat,
                pose.rack_shift_m,
                rig.camber_shim_deg,
            ) else {
                max_slope_err = f64::INFINITY;
                worst_slope_desc = format!("{}/{}: analytic slope failed", rig.id, pose.pose_id);
                continue;
            };
            let s_th_analytic = sol.d_theta_dy.unwrap_or(f64::INFINITY);
            let mr_analytic = sol.motion_ratio.unwrap_or(f64::INFINITY);
            let mut an_self = [
                (s_th_analytic - an.d_theta_dy).abs(),
                (mr_analytic - an.motion_ratio).abs(),
                (sol.k_x - an.k_x).abs(),
                (sol.k_z - an.k_z).abs(),
                (sol.k_phi - an.k_phi).abs(),
                (sol.sin_gamma - an.sin_gamma).abs(),
                an.envelope_y_err,
            ]
            .into_iter()
            .fold(0.0_f64, max_err);
            if rig.front {
                an_self = [
                    an_self,
                    (sol.k_rack_x - an.k_rack_x).abs(),
                    (sol.k_rack_z - an.k_rack_z).abs(),
                    (sol.k_rack_phi - an.k_rack_phi).abs(),
                    (sol.d_theta_d_rack - an.d_theta_drack).abs(),
                    (sol.d_l_d_rack - an.dl_drack).abs(),
                ]
                .into_iter()
                .fold(0.0_f64, max_err);
            }
            max_analytic_self_err = max_err(max_analytic_self_err, an_self);

            if let Some(fd) = extract_kinematic_slopes_fd4(
                c_geom,
                body_pos,
                body_quat,
                pose.rack_shift_m,
                pose.road_y_m,
            ) {
                let mut fd_err = [
                    (s_th_analytic - fd.d_theta_dy).abs(),
                    (mr_analytic - fd.motion_ratio).abs(),
                    (sol.k_x - fd.k_x).abs(),
                    (sol.k_z - fd.k_z).abs(),
                    (sol.k_phi - fd.k_phi).abs(),
                    fd.envelope_y_err,
                ]
                .into_iter()
                .fold(0.0_f64, max_err);
                if rig.front {
                    fd_err = [
                        fd_err,
                        (sol.k_rack_x - fd.k_rack_x).abs(),
                        (sol.k_rack_z - fd.k_rack_z).abs(),
                        (sol.k_rack_phi - fd.k_rack_phi).abs(),
                        (sol.d_theta_d_rack - fd.d_theta_drack).abs(),
                        (sol.d_l_d_rack - fd.dl_drack).abs(),
                    ]
                    .into_iter()
                    .fold(0.0_f64, max_err);
                }
                max_fd4_self_err = max_err(max_fd4_self_err, fd_err);
            } else {
                max_fd4_self_err = f64::INFINITY;
            }

            let mut sl_err = [
                (s_th_analytic - pose.s_theta).abs(),
                (-s_th_analytic - pose.d_theta_dyc).abs(),
                (mr_analytic - pose.motion_ratio).abs(),
                (-mr_analytic - pose.d_l_dyc).abs(),
                (sol.k_x - pose.kx).abs(),
                (sol.k_z - pose.kz).abs(),
                (sol.k_phi - pose.k_phi).abs(),
                (sol.sin_gamma - pose.sin_gamma).abs(),
            ]
            .into_iter()
            .fold(0.0_f64, max_err);
            if rig.front {
                sl_err = [
                    sl_err,
                    (sol.k_rack_x - pose.k_rack_x).abs(),
                    (sol.k_rack_z - pose.k_rack_z).abs(),
                    (sol.k_rack_phi - pose.k_rack_phi).abs(),
                    (sol.d_theta_d_rack - pose.d_theta_d_rack).abs(),
                    (sol.d_l_d_rack - pose.d_l_d_rack).abs(),
                ]
                .into_iter()
                .fold(0.0_f64, max_err);
            }
            if sl_err > max_slope_err || (!sl_err.is_finite() && max_slope_err.is_finite()) {
                max_slope_err = max_err(max_slope_err, sl_err);
                worst_slope_desc = format!("{}/{} (err={sl_err:.3e})", rig.id, pose.pose_id);
            }
        }
    }

    checks.push(make_check(
        "oracle_kinematics_5rig_assembly_pose",
        "kinematics",
        max_assembly_err <= 1e-11,
        max_assembly_err,
        1e-11,
        format!("rigs={} max_err={max_assembly_err:.3e} worst={worst_assembly_rig}", kin.rigs.len()),
    ));
    checks.push(make_check(
        "oracle_kinematics_5rig_3d_poses",
        "kinematics",
        max_pose_err <= 1e-11,
        max_pose_err,
        1e-11,
        format!("points={total_points} max_err={max_pose_err:.3e} worst={worst_pose_desc}"),
    ));
    checks.push(make_check(
        "oracle_kinematics_5rig_jacobian_slopes",
        "kinematics",
        max_slope_err <= 1e-10 && max_analytic_self_err <= 1e-10 && max_fd4_self_err <= 1e-10,
        max_err(max_err(max_slope_err, max_analytic_self_err), max_fd4_self_err),
        1e-10,
        format!(
            "points={total_points} max_vs_wolfram={max_slope_err:.3e} max_analytic_self={max_analytic_self_err:.3e} max_fd4_self={max_fd4_self_err:.3e} worst={worst_slope_desc}"
        ),
    ));

    let mut max_ack_err = 0.0_f64;
    let mut ack_checked = 0_usize;
    for chk in &kin.ackermann_pair_checks {
        if let Some(rig) = kin.rigs.iter().find(|r| {
            r.id.contains(&chk.variant)
                || (chk.variant == "positive" && r.id.contains("positive"))
                || (chk.variant == "anti" && r.id.contains("anti"))
        }) {
            let (vehicle, setup) = rig_vehicle_setup(rig);
            if let Some((geom, _)) = suspension_build_from_spec(&vehicle, &setup) {
                let s_l = solve_corner(
                    &geom.corners[0],
                    Vec3::zero(),
                    Quat::identity(),
                    chk.rack_shift_m,
                    None,
                    false,
                    0.0,
                );
                let s_r = solve_corner(
                    &geom.corners[1],
                    Vec3::zero(),
                    Quat::identity(),
                    chk.rack_shift_m,
                    None,
                    false,
                    0.0,
                );
                if s_l.ok && s_r.ok {
                    ack_checked += 1;
                    let left_s = wheel_steer(s_l.wheel_quat);
                    let right_s = wheel_steer(s_r.wheel_quat);
                    let err = max_err(
                        (left_s - chk.left_steer_rad).abs(),
                        (right_s - chk.right_steer_rad).abs(),
                    );
                    max_ack_err = max_err(max_ack_err, err);
                } else {
                    max_ack_err = f64::INFINITY;
                }
            } else {
                max_ack_err = f64::INFINITY;
            }
        } else {
            max_ack_err = f64::INFINITY;
        }
    }
    checks.push(make_check(
        "oracle_ackermann_trapezoid_pair",
        "kinematics",
        ack_checked == kin.ackermann_pair_checks.len() && ack_checked > 0 && max_ack_err <= 1e-11,
        max_ack_err,
        1e-11,
        format!(
            "checked={ack_checked}/{} max_steer_err={max_ack_err:.3e} rad",
            kin.ackermann_pair_checks.len()
        ),
    ));

    (checks, kin.rigs.len(), total_points)
}

fn check_oracle_plucker_120(kin: &KinematicsOracleFile) -> (Vec<L1CheckResult>, usize) {
    let mut rig_map: BTreeMap<&str, (&KinematicsRigOracle, fs01_physics::suspension::SuspensionGeometry)> =
        BTreeMap::new();
    for rig in &kin.rigs {
        let (vehicle, setup) = rig_vehicle_setup(rig);
        if let Some((geom, _)) = suspension_build_from_spec(&vehicle, &setup) {
            rig_map.insert(rig.id.as_str(), (rig, geom));
        }
    }

    let mut max_oracle_duality_err = 0.0_f64;
    let mut max_rust_duality_err = 0.0_f64;
    let mut max_rust_tau_err = 0.0_f64;
    let mut max_rust_axial_rel_err = 0.0_f64;
    let mut max_rust_geom_duality_err = 0.0_f64;
    let mut worst_case = String::new();
    let mut checked = 0_usize;

    for case in &kin.plucker_cases {
        checked += 1;
        max_oracle_duality_err = max_err(
            max_err(max_oracle_duality_err, case.duality_residual_n.abs()),
            case.plucker_equilibrium_residual.abs(),
        );

        let body_quat = arr4_to_quat(case.body_quat_wxyz);
        let f_road = Vec3::new(case.fx_road_n, case.normal_virtual_work_n, case.fz_road_n);
        let f_body = rotate_inverse(body_quat, f_road);
        let p_in = PluckerInput {
            body_points: case.rod_body_anchors.map(arr3_to_vec3),
            upright_points: case.rod_upright_points.map(arr3_to_vec3),
            hub_body: arr3_to_vec3(case.hub_center_body),
            contact_body: arr3_to_vec3(case.contact_body),
            spin_axis_body: arr3_to_vec3(case.wheel_axis_body),
            force_body: f_body,
            tau_upright: case.tau_upright_nm,
        };
        if let Some(sol) = solve_plucker_6x6(&p_in) {
            let wrench_scale = max_err(
                max_err(
                    max_err(case.normal_virtual_work_n.abs(), case.fx_road_n.abs()),
                    max_err(case.fz_road_n.abs(), case.tau_upright_nm.abs()),
                ),
                1.0,
            );
            let mut axial_rel = if wrench_scale.is_finite() {
                sol.residual_inf / wrench_scale
            } else {
                f64::INFINITY
            };
            for k in 0..6 {
                let scale = max_err(case.axial_forces_n[k].abs(), 1.0);
                let rel_k = if scale.is_finite() {
                    (sol.axial_forces[k] - case.axial_forces_n[k]).abs() / scale
                } else {
                    f64::INFINITY
                };
                axial_rel = max_err(axial_rel, rel_k);
            }
            let dtip = arr3_to_vec3(case.d_rocker_tip_d_theta);
            let tau_rod_to_rocker = -sol.axial_forces[5] * sol.rod_unit_dir.dot(dtip);
            let f_inb = -tau_rod_to_rocker * case.s_theta;
            let vw = case.normal_virtual_work_n
                + case.fx_road_n * case.kx
                + case.fz_road_n * case.kz
                + case.tau_upright_nm * case.k_phi;
            let dual_err = max_err(
                (f_inb - vw).abs(),
                (f_inb - case.f_inboard_from_plucker_n).abs(),
            );
            let tau_err = (tau_rod_to_rocker - case.tau_rod_to_rocker_nm).abs();
            max_rust_duality_err = max_err(max_rust_duality_err, dual_err);
            max_rust_tau_err = max_err(max_rust_tau_err, tau_err);
            max_rust_axial_rel_err = max_err(max_rust_axial_rel_err, axial_rel);
        } else {
            max_rust_duality_err = f64::INFINITY;
            max_rust_tau_err = f64::INFINITY;
            max_rust_axial_rel_err = f64::INFINITY;
        }

        if let Some((rig, geom)) = rig_map.get(case.rig_id.as_str()) {
            let c_geom = &geom.corners[case.corner_index];
            let body_pos = arr3_to_vec3(case.body_pos);
            let c_sol = solve_corner(
                c_geom,
                body_pos,
                body_quat,
                case.rack_shift_m,
                None,
                true,
                case.road_y_m,
            );
            if c_sol.ok {
                let (bp, up, spin_b, dtip) = corner_six_rod_endpoints(
                    &rig.axle_spec,
                    c_geom,
                    &c_sol,
                    case.rack_shift_m,
                    rig.camber_shim_deg,
                );
                if let Some(p_sol) = solve_plucker_6x6(&PluckerInput {
                    body_points: bp,
                    upright_points: up,
                    hub_body: c_sol.wheel_pos_body,
                    contact_body: c_sol.contact_body,
                    spin_axis_body: spin_b,
                    force_body: f_body,
                    tau_upright: case.tau_upright_nm,
                }) {
                    let s_th = c_sol.d_theta_dy.unwrap_or(f64::INFINITY);
                    let dtip_dd = [(dtip.x, 0.0), (dtip.y, 0.0), (dtip.z, 0.0)];
                    let u_dot_dtip = dd_vec3_dot(p_sol.rod_unit_dir_dd, dtip_dd);
                    let f_inb_dd = dd_mul(dd_mul(p_sol.axial_force_5_dd, u_dot_dtip), (s_th, 0.0));
                    let f_inb_rust = f_inb_dd.0 + f_inb_dd.1;
                    let vw_rust = case.normal_virtual_work_n
                        + case.fx_road_n * c_sol.k_x
                        + case.fz_road_n * c_sol.k_z
                        + case.tau_upright_nm * c_sol.k_phi;
                    let g_err = max_err(
                        max_err(
                            (f_inb_rust - case.f_inboard_n).abs(),
                            (vw_rust - case.f_inboard_n).abs(),
                        ),
                        (f_inb_rust - vw_rust).abs(),
                    );
                    if g_err > max_rust_geom_duality_err
                        || (!g_err.is_finite() && max_rust_geom_duality_err.is_finite())
                    {
                        max_rust_geom_duality_err = max_err(max_rust_geom_duality_err, g_err);
                        worst_case = format!("{} ({}) err={g_err:.3e}N", case.case_id, case.rig_id);
                    }
                } else {
                    if max_rust_geom_duality_err.is_finite() {
                        worst_case = format!("{} ({}) solve_plucker_6x6 returned None", case.case_id, case.rig_id);
                    }
                    max_rust_geom_duality_err = f64::INFINITY;
                }
            } else {
                if max_rust_geom_duality_err.is_finite() {
                    worst_case = format!("{} ({}) solve_corner not ok", case.case_id, case.rig_id);
                }
                max_rust_geom_duality_err = f64::INFINITY;
            }
        } else {
            if max_rust_geom_duality_err.is_finite() {
                worst_case = format!("{} ({}) rig missing from rig_map", case.case_id, case.rig_id);
            }
            max_rust_geom_duality_err = f64::INFINITY;
        }
    }

    let c1 = make_check(
        "oracle_plucker_120_algebraic_duality",
        "plucker_duality",
        checked == 120
            && max_oracle_duality_err <= 1e-11
            && max_rust_duality_err <= 1e-11
            && max_rust_tau_err <= 1e-11
            && max_rust_axial_rel_err <= 1e-11,
        max_err(
            max_err(max_oracle_duality_err, max_rust_duality_err),
            max_err(max_rust_tau_err, max_rust_axial_rel_err),
        ),
        1e-11,
        format!(
            "cases={checked} max_oracle_dual={max_oracle_duality_err:.3e}N max_rust_dual={max_rust_duality_err:.3e}N max_tau={max_rust_tau_err:.3e}Nm max_axial_rel={max_rust_axial_rel_err:.3e}"
        ),
    );
    let c2 = make_check(
        "oracle_plucker_120_rust_corner_geometry_match",
        "plucker_duality",
        checked == 120 && max_rust_geom_duality_err <= 1e-11,
        max_rust_geom_duality_err,
        1e-11,
        format!("cases={checked} max_inboard_err={max_rust_geom_duality_err:.3e}N worst={worst_case}"),
    );
    (vec![c1, c2], checked)
}

fn eval_forcing_vec(forcing: &LagrangianForcingSpec, t: f64) -> Option<ExternalImpulse> {
    if forcing.kind == "none" {
        return None;
    }
    let two_pi = 2.0 * core::f64::consts::PI;
    let fx = forcing.amp_n[0] * (two_pi * forcing.freq_hz[0] * t + forcing.phase_rad[0]).sin();
    let fy = forcing.amp_n[1] * (two_pi * forcing.freq_hz[1] * t + forcing.phase_rad[1]).sin();
    let fz = forcing.amp_n[2] * (two_pi * forcing.freq_hz[2] * t + forcing.phase_rad[2]).sin();
    Some(ExternalImpulse {
        at_cg: true,
        point_body: Vec3::zero(),
        force_road: Vec3::new(fx, fy, fz),
    })
}

fn init_sim_from_trajectory(traj: &LagrangianTrajectoryOracle) -> Sim {
    let mut sim = Sim::new(traj.physics_input.clone());
    sim.full_speed_rig = true;
    sim.force_tire_branch = false;
    sim.state.position = arr3_to_vec3(traj.initial_state.cg_pos_init);
    sim.state.velocity = arr3_to_vec3(traj.initial_state.cg_vel_init);
    sim.state.quaternion = arr4_to_quat(traj.initial_state.quat_init_wxyz);
    sim.state.omega_body = arr3_to_vec3(traj.initial_state.omega_body_init);
    sim.corner_seed = [None; 4];
    sim.corner_ratio = [None; 4];
    sim
}

fn run_trajectory_at_dt(
    traj: &LagrangianTrajectoryOracle,
    dt: f64,
) -> (f64, f64, f64) {
    let mut sim = init_sim_from_trajectory(traj);
    let mut eval = Evaluation::default();
    let steps_per_sample = (traj.sample_dt_s / dt).round() as usize;
    let total_steps = steps_per_sample * (traj.samples.len().saturating_sub(1));

    let imp0 = eval_forcing_vec(&traj.forcing, 0.0);
    sim.set_step_override(imp0.map(|impulse| StepOverride {
        impulse: Some(impulse),
        ..StepOverride::default()
    }));
    sim.capture_committed_with_dt_into(dt, &mut eval);
    let e0 = compute_mechanical_energy(&sim, &eval).total;

    let mut max_state_err = 0.0_f64;
    let mut max_energy_osc = 0.0_f64;
    let mut integrated_net_power = 0.0_f64;
    let mut power_balance_ok = true;
    let mut prev_net_power = match evaluate_instantaneous_power_balance(&mut sim, &eval) {
        Some(pb) if (pb.p_ext - pb.d_diss).is_finite() => pb.p_ext - pb.d_diss,
        _ => {
            power_balance_ok = false;
            f64::INFINITY
        }
    };

    for step in 0..total_steps {
        let t_now = step as f64 * dt;
        let ov = eval_forcing_vec(&traj.forcing, t_now).map(|impulse| StepOverride {
            impulse: Some(impulse),
            ..StepOverride::default()
        });
        sim.step_with_override_into(dt, ov, &mut eval);

        let t_next = (step + 1) as f64 * dt;
        let ov_next = eval_forcing_vec(&traj.forcing, t_next).map(|impulse| StepOverride {
            impulse: Some(impulse),
            ..StepOverride::default()
        });
        sim.set_step_override(ov_next);
        sim.capture_committed_with_dt_into(dt, &mut eval);
        let next_net_power = match evaluate_instantaneous_power_balance(&mut sim, &eval) {
            Some(pb) if (pb.p_ext - pb.d_diss).is_finite() => pb.p_ext - pb.d_diss,
            _ => {
                power_balance_ok = false;
                f64::INFINITY
            }
        };
        if power_balance_ok {
            integrated_net_power += 0.5 * (prev_net_power + next_net_power) * dt;
        }
        prev_net_power = next_net_power;

        let e_now = compute_mechanical_energy(&sim, &eval).total;
        max_energy_osc = max_err(max_energy_osc, (e_now - e0).abs());

        if (step + 1) % steps_per_sample == 0 {
            let sample_idx = (step + 1) / steps_per_sample;
            if let Some(s_ref) = traj.samples.get(sample_idx) {
                let err_pos = vec3_err(sim.state.position, s_ref.cg_pos);
                let err_vel = vec3_err(sim.state.velocity, s_ref.cg_vel);
                let err_q = quat_angle_err(sim.state.quaternion, arr4_to_quat(s_ref.quat_wxyz));
                let err_w = vec3_err(sim.state.omega_body, s_ref.omega_body);
                max_state_err = max_err(max_state_err, err_pos + err_vel + err_q + err_w);
            }
        }
    }

    let e_end = compute_mechanical_energy(&sim, &eval).total;
    let ledger_residual = if power_balance_ok
        && e0.is_finite()
        && e_end.is_finite()
        && integrated_net_power.is_finite()
    {
        ((e_end - e0) - integrated_net_power).abs()
    } else {
        f64::INFINITY
    };

    (max_state_err, max_energy_osc, ledger_residual)
}

fn check_oracle_lagrangian_trajectories(
    lag: &LagrangianOracleFile,
) -> (Vec<L1CheckResult>, usize) {
    let mut checks = Vec::new();
    let has_a = lag
        .trajectories
        .iter()
        .find(|t| t.id == "trajectory_a_dissipation_free");
    let has_b = lag
        .trajectories
        .iter()
        .find(|t| t.id == "trajectory_b_forced_dissipative");
    let schema_ok = lag.schema_version == "fs01.l1_lagrangian.v1"
        && lag.working_precision >= 35
        && has_a.is_some()
        && has_b.is_some();
    checks.push(make_check(
        "oracle_lagrangian_schema_and_precision",
        "oracle_integrity",
        schema_ok,
        if schema_ok { 0.0 } else { 1.0 },
        0.0,
        format!(
            "schema={} precision={} trajectories={}",
            lag.schema_version,
            lag.working_precision,
            lag.trajectories.len()
        ),
    ));

    let dts = [2.0e-3_f64, 1.0e-3, 0.5e-3, 0.25e-3];
    let mut checked = 0_usize;

    if let Some(traj_a) = has_a {
        checked += 1;
        let wolfram_cons_ok = traj_a.wolfram_diagnostics.max_energy_drift_j < 1e-24
            && traj_a.wolfram_diagnostics.max_rel_energy_drift < 1e-24;
        let mut errs = [0.0; 4];
        let mut oscs = [0.0; 4];
        for (i, &dt) in dts.iter().enumerate() {
            let (e_state, e_osc, _) = run_trajectory_at_dt(traj_a, dt);
            errs[i] = e_state;
            oscs[i] = e_osc;
        }
        let pe0 = convergence_order(errs[0], errs[1]);
        let pe1 = convergence_order(errs[1], errs[2]);
        let pe2 = convergence_order(errs[2], errs[3]);
        let min_traj_order = min_order(min_order(pe0, pe1), pe2);

        let po0 = convergence_order(oscs[0], oscs[1]);
        let po1 = convergence_order(oscs[1], oscs[2]);
        let po2 = convergence_order(oscs[2], oscs[3]);
        let min_osc_order = min_order(min_order(po0, po1), po2);

        let mut sim_10s = init_sim_from_trajectory(traj_a);
        let mut eval = Evaluation::default();
        sim_10s.capture_committed_with_dt_into(0.002, &mut eval);
        let e0_10s = compute_mechanical_energy(&sim_10s, &eval).total;
        let mut peak_h1 = 0.0_f64;
        let mut peak_h2 = 0.0_f64;
        for step in 1..=5000 {
            sim_10s.step_into(0.002, &mut eval);
            sim_10s.capture_committed_with_dt_into(0.002, &mut eval);
            let de = (compute_mechanical_energy(&sim_10s, &eval).total - e0_10s).abs();
            if step <= 2500 {
                peak_h1 = max_err(peak_h1, de);
            } else {
                peak_h2 = max_err(peak_h2, de);
            }
        }
        let bounded_10s = peak_h1.is_finite()
            && peak_h2.is_finite()
            && peak_h2 <= peak_h1 * 1.15 + 1e-6
            && peak_h1 < 50.0;
        let passed = wolfram_cons_ok
            && bounded_10s
            && min_traj_order >= 0.92
            && min_osc_order >= 0.92
            && errs[3] < 5e-3;
        checks.push(make_check(
            "oracle_trajectory_a_symplectic_convergence_and_10s_bound",
            "energy_ledger",
            passed,
            min_order(min_traj_order, min_osc_order),
            0.92,
            format!(
                "wolfram_drift={:.2e}J 10s_peaks=({peak_h1:.4}, {peak_h2:.4})J state_errs=[{:.3e}, {:.3e}, {:.3e}, {:.3e}] orders=[{pe0:.3}, {pe1:.3}, {pe2:.3}] osc_orders=[{po0:.3}, {po1:.3}, {po2:.3}]",
                traj_a.wolfram_diagnostics.max_energy_drift_j,
                errs[0],
                errs[1],
                errs[2],
                errs[3]
            ),
        ));
    }

    if let Some(traj_b) = has_b {
        checked += 1;
        let mut errs = [0.0; 4];
        let mut ledgers = [0.0; 4];
        for (i, &dt) in dts.iter().enumerate() {
            let (e_state, _, ledger_res) = run_trajectory_at_dt(traj_b, dt);
            errs[i] = e_state;
            ledgers[i] = ledger_res;
        }
        let pe0 = convergence_order(errs[0], errs[1]);
        let pe1 = convergence_order(errs[1], errs[2]);
        let pe2 = convergence_order(errs[2], errs[3]);
        let min_traj_order = min_order(min_order(pe0, pe1), pe2);

        let pl0 = convergence_order(ledgers[0], ledgers[1]);
        let pl1 = convergence_order(ledgers[1], ledgers[2]);
        let pl2 = convergence_order(ledgers[2], ledgers[3]);
        let min_ledger_order = min_order(min_order(pl0, pl1), pl2);
        let mono_ledger = ledgers.iter().all(|v| v.is_finite())
            && ledgers[1] < ledgers[0]
            && ledgers[2] < ledgers[1]
            && ledgers[3] < ledgers[2];
        let passed =
            mono_ledger && min_traj_order >= 0.90 && min_ledger_order >= 0.90 && errs[3] < 5e-3;
        checks.push(make_check(
            "oracle_trajectory_b_dissipative_convergence_and_ledger",
            "energy_ledger",
            passed,
            min_order(min_traj_order, min_ledger_order),
            0.90,
            format!(
                "state_errs=[{:.3e}, {:.3e}, {:.3e}, {:.3e}] orders=[{pe0:.3}, {pe1:.3}, {pe2:.3}] ledgers=[{:.3e}, {:.3e}, {:.3e}, {:.3e}]J orders=[{pl0:.3}, {pl1:.3}, {pl2:.3}]",
                errs[0], errs[1], errs[2], errs[3], ledgers[0], ledgers[1], ledgers[2], ledgers[3]
            ),
        ));
    }

    (checks, checked)
}

pub fn bump_stop_potential(penetration: f64) -> f64 {
    if penetration <= 0.0 {
        return 0.0;
    }
    BUMP_STOP_STIFFNESS
        * (0.5 * penetration * penetration
            - BUMP_STOP_REF * penetration
            + BUMP_STOP_REF * BUMP_STOP_REF * (1.0 + penetration / BUMP_STOP_REF).ln())
}

pub fn compute_mechanical_energy(sim: &Sim, eval: &Evaluation) -> EnergyBreakdown {
    let mass = sim.reference.mass;
    let inertia = sim.reference.inertia;
    let v = sim.state.velocity;
    let w = sim.state.omega_body;
    let t_body = 0.5 * mass * (v.x * v.x + v.y * v.y + v.z * v.z)
        + 0.5 * (inertia.ixx * w.x * w.x + inertia.iyy * w.y * w.y + inertia.izz * w.z * w.z);
    let mut t_wheels = 0.0;
    for (&iw, &om) in WHEEL_INERTIA.iter().zip(&sim.state.wheel_omega) {
        t_wheels += 0.5 * iw * om * om;
    }
    let g = sim.reference.frame.gravity_local;
    let cg = sim.state.position;
    let v_grav = -mass * (g.x * cg.x + g.y * cg.y + g.z * cg.z);

    let mut thetas = [0.0; 4];
    let mut v_tb = 0.0;
    let mut v_bump = 0.0;
    for (i, theta_slot) in thetas.iter_mut().enumerate() {
        let row = &sim.reference.spring_design[i];
        let theta = eval.corners[i]
            .solved
            .map_or(row.rocker_angle0, |s| s.rocker_angle);
        *theta_slot = theta;
        let dth = theta - row.ref_angle;
        v_tb += 0.5 * row.torsion_rate * dth * dth;
        let rem_m = eval.corners[i].remaining_gap_mm * 0.001;
        if rem_m < 0.0 {
            v_bump += bump_stop_potential(-rem_m);
        }
    }
    let k_arb_f = sim.reference.input.setup.arb_rate_f.max(0.0);
    let k_arb_r = sim.reference.input.setup.arb_rate_r.max(0.0);
    let d_f = thetas[0] - thetas[1];
    let d_r = thetas[2] - thetas[3];
    let v_arb = 0.5 * k_arb_f * d_f * d_f + 0.5 * k_arb_r * d_r * d_r;
    let total = t_body + t_wheels + v_grav + v_tb + v_arb + v_bump;
    EnergyBreakdown {
        t_body,
        t_wheels,
        v_grav,
        v_tb,
        v_arb,
        v_bump,
        total,
    }
}

pub fn evaluate_instantaneous_power_balance(
    sim: &mut Sim,
    eval: &Evaluation,
) -> Option<PowerBalanceSample> {
    evaluate_instantaneous_power_balance_with_dt(sim, eval, SIM_DT)
}

pub fn evaluate_instantaneous_power_balance_with_dt(
    sim: &mut Sim,
    eval: &Evaluation,
    dt: f64,
) -> Option<PowerBalanceSample> {
    let mass = sim.reference.mass;
    let g = sim.reference.frame.gravity_local;
    let cg = sim.state.position;
    let v = sim.state.velocity;
    let q = sim.state.quaternion;
    let omega_road = rotate(q, sim.state.omega_body);
    let body_point = eval.body_point;
    let rack_vel = if sim.rack_vel.is_finite() {
        sim.rack_vel
    } else {
        return None;
    };

    let mut dt_body_dd = two_prod(eval.force.x - mass * g.x, v.x);
    dt_body_dd = dd_add(dt_body_dd, two_prod(eval.force.y - mass * g.y, v.y));
    dt_body_dd = dd_add(dt_body_dd, two_prod(eval.force.z - mass * g.z, v.z));
    dt_body_dd = dd_add(dt_body_dd, two_prod(eval.moment.x, omega_road.x));
    dt_body_dd = dd_add(dt_body_dd, two_prod(eval.moment.y, omega_road.y));
    dt_body_dd = dd_add(dt_body_dd, two_prod(eval.moment.z, omega_road.z));
    let dt_body_plus_v_grav = dt_body_dd.0 + dt_body_dd.1;

    let mut slopes = [None; 4];
    for (i, slot) in slopes.iter_mut().enumerate() {
        let axle = if i < 2 {
            &sim.reference.input.vehicle.front_suspension
        } else {
            &sim.reference.input.vehicle.rear_suspension
        };
        let shim = if i < 2 {
            sim.reference.input.setup.camber_shim_deg_f
        } else {
            sim.reference.input.setup.camber_shim_deg_r
        };
        let sol = eval.corners[i].solved.unwrap_or_else(|| {
            solve_corner(
                &sim.reference.suspension.corners[i],
                body_point,
                q,
                sim.rack_shift,
                None,
                true,
                eval.corners[i].road_y,
            )
        });
        *slot = compute_kinematic_slopes_analytic(
            axle,
            &sim.reference.suspension.corners[i],
            &sol,
            q,
            sim.rack_shift,
            shim,
        );
    }
    let sl = [slopes[0]?, slopes[1]?, slopes[2]?, slopes[3]?];

    let mut theta = [0.0; 4];
    let mut theta_dot = [0.0; 4];
    let mut l_dot = [0.0; 4];
    let mut yc_dot = [0.0; 4];
    let mut v_rigid_p = [Vec3::zero(); 4];
    let mut dv_tb_dd = (0.0, 0.0);
    let mut dv_bump_dd = (0.0, 0.0);
    let mut d_damper_dd = (0.0, 0.0);
    let mut d_bump_dd = (0.0, 0.0);
    let mut p_road_dd = (0.0, 0.0);
    let mut p_steer_dd = (0.0, 0.0);

    for i in 0..4 {
        let row = &sim.reference.spring_design[i];
        let c = &eval.corners[i];
        let arm = c.contact.sub(cg);
        v_rigid_p[i] = v.add(omega_road.cross(arm));
        yc_dot[i] = c.road_vel_y - v_rigid_p[i].y;
        theta[i] = c.solved.map_or(row.rocker_angle0, |s| s.rocker_angle);
        theta_dot[i] = -sl[i].d_theta_dy * yc_dot[i] + sl[i].d_theta_drack * rack_vel;
        l_dot[i] = -sl[i].motion_ratio * yc_dot[i] + sl[i].dl_drack * rack_vel;
        let tb_torque = row.torsion_rate * (theta[i] - row.ref_angle);
        dv_tb_dd = dd_add(dv_tb_dd, two_prod(tb_torque, theta_dot[i]));
        d_damper_dd = dd_add(d_damper_dd, two_prod(row.coil_damping * l_dot[i], l_dot[i]));
        p_steer_dd = dd_add(p_steer_dd, two_prod(tb_torque, sl[i].d_theta_drack * rack_vel));
        p_steer_dd = dd_add(
            p_steer_dd,
            two_prod(row.coil_damping * l_dot[i], sl[i].dl_drack * rack_vel),
        );
        p_road_dd = dd_add(p_road_dd, two_prod(c.force, c.road_vel_y));
        let rem_m = c.remaining_gap_mm * 0.001;
        if rem_m < 0.0 {
            let pen = -rem_m;
            let mr0 = if row.motion_ratio.is_finite() && row.motion_ratio.abs() > 1e-6 {
                row.motion_ratio.abs()
            } else if row.d_ld_delta.abs() > 1e-6 {
                row.d_ld_delta.abs()
            } else {
                0.5
            };
            let pen_dot = -l_dot[i] / mr0;
            let ratio = pen / (pen + BUMP_STOP_REF);
            let f_el_eq = BUMP_STOP_STIFFNESS * pen * ratio;
            let f_visc_eq = BUMP_STOP_DAMPING * ratio * pen_dot;
            let f_bump_eq = (f_el_eq + f_visc_eq).max(0.0);
            dv_bump_dd = dd_add(dv_bump_dd, two_prod(f_el_eq, pen_dot));
            d_bump_dd = dd_add(d_bump_dd, two_prod(f_bump_eq - f_el_eq, pen_dot));
            p_steer_dd = dd_add(
                p_steer_dd,
                two_prod(-f_bump_eq, (sl[i].dl_drack / mr0) * rack_vel),
            );
        }
    }

    let k_arb_f = sim.reference.input.setup.arb_rate_f.max(0.0);
    let k_arb_r = sim.reference.input.setup.arb_rate_r.max(0.0);
    let dv_arb_dd = dd_add(
        two_prod(k_arb_f * (theta[0] - theta[1]), theta_dot[0] - theta_dot[1]),
        two_prod(k_arb_r * (theta[2] - theta[3]), theta_dot[2] - theta_dot[3]),
    );
    p_steer_dd = dd_add(
        p_steer_dd,
        two_prod(
            k_arb_f * (theta[0] - theta[1]),
            (sl[0].d_theta_drack - sl[1].d_theta_drack) * rack_vel,
        ),
    );
    p_steer_dd = dd_add(
        p_steer_dd,
        two_prod(
            k_arb_r * (theta[2] - theta[3]),
            (sl[2].d_theta_drack - sl[3].d_theta_drack) * rack_vel,
        ),
    );

    let mut p_aero_dd = (0.0, 0.0);
    if eval.aero.downforce_n > 0.0 {
        let v_cop = v.add(omega_road.cross(eval.aero.cop_road.sub(cg)));
        p_aero_dd = dd_add(p_aero_dd, two_prod(eval.aero.downforce_road.x, v_cop.x));
        p_aero_dd = dd_add(p_aero_dd, two_prod(eval.aero.downforce_road.y, v_cop.y));
        p_aero_dd = dd_add(p_aero_dd, two_prod(eval.aero.downforce_road.z, v_cop.z));
    }
    if eval.aero.drag_n > 0.0 {
        p_aero_dd = dd_add(p_aero_dd, two_prod(eval.aero.drag_road.x, v.x));
        p_aero_dd = dd_add(p_aero_dd, two_prod(eval.aero.drag_road.y, v.y));
        p_aero_dd = dd_add(p_aero_dd, two_prod(eval.aero.drag_road.z, v.z));
    }

    let mut p_impulse_dd = (0.0, 0.0);
    if let Some(imp) = eval.impulse {
        let v_imp = if imp.at_cg {
            v
        } else {
            let lever = rotate(q, imp.point_body.sub(sim.reference.cg_body));
            v.add(omega_road.cross(lever))
        };
        p_impulse_dd = dd_add(p_impulse_dd, two_prod(imp.force_road.x, v_imp.x));
        p_impulse_dd = dd_add(p_impulse_dd, two_prod(imp.force_road.y, v_imp.y));
        p_impulse_dd = dd_add(p_impulse_dd, two_prod(imp.force_road.z, v_imp.z));
    }

    let mut dt_wheels_dd = (0.0, 0.0);
    let mut p_drive_dd = (0.0, 0.0);
    let mut d_tire_dd = (0.0, 0.0);
    let mut d_outboard_dd = (0.0, 0.0);
    let radius = sim.reference.dims.r.max(0.05);

    if eval.tire_branch {
        let torques = eval.torques.unwrap_or_default();
        for i in 0..4 {
            let c = &eval.corners[i];
            let om = sim.state.wheel_omega[i];
            let heading = tire::wheel_heading(q, c.solved.map(|s| s.wheel_quat));
            let v_patch_x = v_rigid_p[i].x + sl[i].k_x * yc_dot[i] + sl[i].k_rack_x * rack_vel;
            let v_patch_z = v_rigid_p[i].z + sl[i].k_z * yc_dot[i] + sl[i].k_rack_z * rack_vel;
            let v_long_true = v_patch_x * heading.fwd_x + v_patch_z * heading.fwd_z;
            let v_lat_true = v_patch_x * heading.right_x + v_patch_z * heading.right_z;
            let rolling = DRIVELINE_ROLL_RESIST * c.force * radius * scalar::tanh(om / 0.5);
            let spin_damp = DRIVELINE_SPIN_DAMP * om;
            let brake_signed = outboard_brake_torque(
                om,
                torques.drive[i],
                torques.brake_cap[i],
                c.tire.fx,
                c.force,
                radius,
                WHEEL_INERTIA[i],
                c.tire.d_fx_domega,
                dt,
            );
            let tau_outboard = brake_signed + rolling + spin_damp;
            let tau_net = torques.drive[i] - c.tire.fx * radius - tau_outboard;
            dt_wheels_dd = dd_add(dt_wheels_dd, two_prod(om, tau_net));
            p_drive_dd = dd_add(p_drive_dd, two_prod(torques.drive[i], om));
            d_tire_dd = dd_add(d_tire_dd, two_prod(c.tire.fx, om * radius - v_long_true));
            d_tire_dd = dd_add(d_tire_dd, two_prod(-c.tire.fy, v_lat_true));
            d_outboard_dd = dd_add(
                d_outboard_dd,
                two_prod(
                    tau_outboard,
                    om + sl[i].k_phi * yc_dot[i] + sl[i].k_rack_phi * rack_vel,
                ),
            );
            p_steer_dd = dd_add(
                p_steer_dd,
                two_prod(-c.tire.force_road_x, sl[i].k_rack_x * rack_vel),
            );
            p_steer_dd = dd_add(
                p_steer_dd,
                two_prod(-c.tire.force_road_z, sl[i].k_rack_z * rack_vel),
            );
            p_steer_dd = dd_add(
                p_steer_dd,
                two_prod(tau_outboard, sl[i].k_rack_phi * rack_vel),
            );
        }
    } else {
        for i in 0..4 {
            let c = &eval.corners[i];
            let f_fric = eval.friction_forces[i];
            let heading = tire::wheel_heading(q, c.solved.map(|s| s.wheel_quat));
            let v_patch_x = v_rigid_p[i].x + sl[i].k_x * yc_dot[i] + sl[i].k_rack_x * rack_vel;
            let v_patch_z = v_rigid_p[i].z + sl[i].k_z * yc_dot[i] + sl[i].k_rack_z * rack_vel;
            let f_long = f_fric.x * heading.fwd_x + f_fric.z * heading.fwd_z;
            d_tire_dd = dd_add(d_tire_dd, two_prod(-f_fric.x, v_patch_x));
            d_tire_dd = dd_add(d_tire_dd, two_prod(-f_fric.z, v_patch_z));
            d_tire_dd = dd_add(
                d_tire_dd,
                two_prod(-f_long * radius, sl[i].k_phi * yc_dot[i]),
            );
            p_steer_dd = dd_add(p_steer_dd, two_prod(-f_fric.x, sl[i].k_rack_x * rack_vel));
            p_steer_dd = dd_add(p_steer_dd, two_prod(-f_fric.z, sl[i].k_rack_z * rack_vel));
        }
    }

    let dv_tb = dv_tb_dd.0 + dv_tb_dd.1;
    let dv_arb = dv_arb_dd.0 + dv_arb_dd.1;
    let dv_bump = dv_bump_dd.0 + dv_bump_dd.1;
    let d_damper = d_damper_dd.0 + d_damper_dd.1;
    let d_bump = d_bump_dd.0 + d_bump_dd.1;
    let p_road = p_road_dd.0 + p_road_dd.1;
    let p_aero = p_aero_dd.0 + p_aero_dd.1;
    let p_impulse = p_impulse_dd.0 + p_impulse_dd.1;
    let dt_wheels = dt_wheels_dd.0 + dt_wheels_dd.1;
    let p_drive = p_drive_dd.0 + p_drive_dd.1;
    let p_steer = p_steer_dd.0 + p_steer_dd.1;
    let d_tire = d_tire_dd.0 + d_tire_dd.1;
    let d_outboard = d_outboard_dd.0 + d_outboard_dd.1;

    let de_dt_analytic = dt_body_plus_v_grav + dt_wheels + dv_tb + dv_arb + dv_bump;
    let p_ext = p_road + p_aero + p_drive + p_impulse + p_steer;
    let d_diss = d_damper + d_bump + d_tire + d_outboard;
    let mut res_dd = dt_body_dd;
    res_dd = dd_add(res_dd, dt_wheels_dd);
    res_dd = dd_add(res_dd, dv_tb_dd);
    res_dd = dd_add(res_dd, dv_arb_dd);
    res_dd = dd_add(res_dd, dv_bump_dd);
    res_dd = dd_add(res_dd, (-p_road_dd.0, -p_road_dd.1));
    res_dd = dd_add(res_dd, (-p_aero_dd.0, -p_aero_dd.1));
    res_dd = dd_add(res_dd, (-p_drive_dd.0, -p_drive_dd.1));
    res_dd = dd_add(res_dd, (-p_impulse_dd.0, -p_impulse_dd.1));
    res_dd = dd_add(res_dd, (-p_steer_dd.0, -p_steer_dd.1));
    res_dd = dd_add(res_dd, d_damper_dd);
    res_dd = dd_add(res_dd, d_bump_dd);
    res_dd = dd_add(res_dd, d_tire_dd);
    res_dd = dd_add(res_dd, d_outboard_dd);
    let residual_w = (res_dd.0 + res_dd.1).abs();
    if !residual_w.is_finite() || !p_ext.is_finite() || !d_diss.is_finite() || !p_steer.is_finite() {
        return None;
    }

    Some(PowerBalanceSample {
        de_dt_analytic,
        p_ext,
        d_diss,
        residual_w,
        p_road,
        p_aero,
        p_drive,
        p_impulse,
        p_steer,
        d_damper,
        d_bump,
        d_tire,
        d_outboard,
    })
}

fn check_instantaneous_power_conjugacy() -> [L1CheckResult; 3] {
    let mut cons_in = PhysicsInputV1::default();
    cons_in.boundary.surface_grip = 0.0;
    cons_in.setup.damper_rate_f = 0.0;
    cons_in.setup.damper_rate_r = 0.0;
    cons_in.setup.aero_level = 0.0;
    cons_in.setup.arb_rate_f = 750.0;
    cons_in.setup.arb_rate_r = 850.0;
    let mut cons_sim = Sim::new(cons_in);
    cons_sim.full_speed_rig = true;
    let mut max_cons_res = 0.0_f64;
    let states = [
        (
            Vec3::new(0.0, -0.005, 0.0),
            (0.15, 0.003, -0.004),
            Vec3::new(1.5, -0.18, -0.8),
            Vec3::new(0.25, 0.45, -0.20),
            [0.003, -0.002, 0.0025, -0.002],
            [0.12, -0.15, 0.08, -0.09],
        ),
        (
            Vec3::new(0.0, -0.006, 0.0),
            (-0.25, -0.0035, 0.0045),
            Vec3::new(-0.9, 0.14, 1.1),
            Vec3::new(-0.30, -0.55, 0.22),
            [-0.0025, 0.003, -0.002, 0.0025],
            [-0.10, 0.14, -0.06, 0.11],
        ),
    ];
    let mut eval = Evaluation::default();
    let mut all_grounded = true;
    for (dp, (yaw, pitch, roll), vel, omega, ry, rvy) in states {
        let q = quat_from_euler(yaw, pitch, roll);
        cons_sim.state.quaternion = q;
        cons_sim.state.position = cg_from_body_point(
            Vec3::new(dp.x, cons_sim.reference.heave + dp.y, dp.z),
            q,
            cons_sim.reference.cg_body,
        );
        cons_sim.state.velocity = vel;
        cons_sim.state.omega_body = omega;
        cons_sim.set_step_override(Some(StepOverride {
            road_y: ry,
            road_vel_y: rvy,
            ..StepOverride::default()
        }));
        cons_sim.capture_committed_with_dt_into(SIM_DT, &mut eval);
        all_grounded &= eval
            .corners
            .iter()
            .all(|c| c.force > 0.0 && c.solved.is_some_and(|s| s.ok));
        if let Some(sample) = evaluate_instantaneous_power_balance(&mut cons_sim, &eval) {
            max_cons_res = max_err(max_cons_res, sample.residual_w);
        } else {
            max_cons_res = f64::INFINITY;
        }
    }
    let c1 = make_check(
        "instantaneous_power_conjugacy_conservative_3d",
        "power_conjugacy",
        all_grounded && max_cons_res <= 1e-11,
        max_cons_res,
        1e-11,
        format!("grounded={all_grounded} max |dE/dt - P_road| = {max_cons_res:.3e} W across composite 3D states"),
    );

    let mut full_in = PhysicsInputV1::default();
    full_in.boundary.speed_kph = 110.0;
    full_in.boundary.target_lat_g = 1.1;
    full_in.setup.camber_shim_deg_f = -2.0;
    full_in.setup.camber_shim_deg_r = -1.2;
    let mut full_sim = Sim::new(full_in);
    full_sim.state.velocity = full_sim.state.velocity.add(Vec3::new(0.0, -0.18, 0.4));
    full_sim.state.omega_body = full_sim.state.omega_body.add(Vec3::new(0.25, -0.05, -0.18));
    full_sim.rack_vel = 0.08;
    full_sim.set_step_override(Some(StepOverride {
        road_y: [0.006, -0.004, 0.004, -0.004],
        road_vel_y: [0.15, -0.12, 0.09, -0.11],
        throttle: Some(0.18),
        brake: Some(0.06),
        speed_hold: Some(false),
        maneuver_active: true,
        ..StepOverride::default()
    }));
    full_sim.capture_committed_with_dt_into(SIM_DT, &mut eval);
    let full_grounded = eval
        .corners
        .iter()
        .all(|c| c.force > 0.0 && c.solved.is_some_and(|s| s.ok));
    let c2 = if let Some(sample) = evaluate_instantaneous_power_balance(&mut full_sim, &eval) {
        let scale = sample
            .de_dt_analytic
            .abs()
            .max(sample.p_ext.abs())
            .max(sample.d_diss.abs());
        let tol = 1e-11_f64.max(1e-15 * scale);
        make_check(
            "instantaneous_power_conjugacy_full_dissipation_3d",
            "power_conjugacy",
            full_grounded && sample.p_steer.abs() > 1.0 && sample.residual_w <= tol,
            sample.residual_w,
            tol,
            format!(
                "grounded={full_grounded} dE/dt={:.4}W P_ext={:.4}W D_diss={:.4}W res={:.3e}W (P_road={:.1} P_aero={:.1} P_drv={:.1} P_steer={:.1} D_dmp={:.1} D_tire={:.1} D_out={:.1})",
                sample.de_dt_analytic,
                sample.p_ext,
                sample.d_diss,
                sample.residual_w,
                sample.p_road,
                sample.p_aero,
                sample.p_drive,
                sample.p_steer,
                sample.d_damper,
                sample.d_tire,
                sample.d_outboard
            ),
        )
    } else {
        make_check(
            "instantaneous_power_conjugacy_full_dissipation_3d",
            "power_conjugacy",
            false,
            f64::MAX,
            1e-11,
            "slope extraction failed at composite 3D state",
        )
    };

    let mut bs_in = PhysicsInputV1::default();
    bs_in.boundary.speed_kph = 110.0;
    bs_in.boundary.target_lat_g = 1.1;
    bs_in.setup.camber_shim_deg_f = -2.0;
    bs_in.setup.camber_shim_deg_r = -1.2;
    bs_in.setup.bump_stop_gap_f = 12.0;
    bs_in.setup.bump_stop_gap_r = 12.0;
    bs_in.setup.damper_rate_f = 1200.0;
    bs_in.setup.damper_rate_r = 2500.0;
    let mut bs_sim = Sim::new(bs_in);
    bs_sim.capture_committed_with_dt_into(SIM_DT, &mut eval);
    let rem0: [f64; 4] = core::array::from_fn(|i| eval.corners[i].remaining_gap_mm * 0.001);
    let v_base = bs_sim.state.velocity;
    let w_base = bs_sim.state.omega_body;

    bs_sim.state.velocity = v_base.add(Vec3::new(0.0, -0.25, 0.3));
    bs_sim.state.omega_body = w_base.add(Vec3::new(0.30, -0.05, -0.22));
    bs_sim.rack_vel = 0.09;
    bs_sim.set_step_override(Some(StepOverride {
        road_y: core::array::from_fn(|i| rem0[i] + 0.006),
        road_vel_y: [0.22, 0.14, 0.18, 0.12],
        throttle: Some(0.18),
        brake: Some(0.06),
        speed_hold: Some(false),
        maneuver_active: true,
        ..StepOverride::default()
    }));
    bs_sim.capture_committed_with_dt_into(SIM_DT, &mut eval);
    let comp_grounded = eval
        .corners
        .iter()
        .all(|c| c.force > 0.0 && c.solved.is_some_and(|s| s.ok));
    let comp_engaged = eval
        .corners
        .iter()
        .any(|c| c.remaining_gap_mm < 0.0 && c.bump_stop_force > 100.0);
    let comp_sample = evaluate_instantaneous_power_balance(&mut bs_sim, &eval);

    bs_sim.state.velocity = v_base;
    bs_sim.state.omega_body = w_base.add(Vec3::new(0.05, -0.04, -0.05));
    bs_sim.rack_vel = -0.06;
    bs_sim.set_step_override(Some(StepOverride {
        road_y: core::array::from_fn(|i| rem0[i] + 0.002),
        road_vel_y: [-0.35, -0.35, -0.35, -0.35],
        throttle: Some(0.10),
        brake: Some(0.04),
        speed_hold: Some(false),
        maneuver_active: true,
        ..StepOverride::default()
    }));
    bs_sim.capture_committed_with_dt_into(SIM_DT, &mut eval);
    let reb_grounded = eval
        .corners
        .iter()
        .all(|c| c.force > 0.0 && c.solved.is_some_and(|s| s.ok));
    let reb_truncated = eval
        .corners
        .iter()
        .any(|c| c.remaining_gap_mm < 0.0 && c.bump_stop_force == 0.0);
    let reb_sample = evaluate_instantaneous_power_balance(&mut bs_sim, &eval);

    let c3 = match (comp_sample, reb_sample) {
        (Some(sc), Some(sr)) => {
            let max_res = max_err(sc.residual_w, sr.residual_w);
            let scale = sc
                .de_dt_analytic
                .abs()
                .max(sc.p_ext.abs())
                .max(sc.d_diss.abs())
                .max(sr.de_dt_analytic.abs())
                .max(sr.p_ext.abs())
                .max(sr.d_diss.abs());
            let tol = 1e-11_f64.max(1e-15 * scale);
            let ok = comp_grounded
                && reb_grounded
                && comp_engaged
                && reb_truncated
                && sc.p_steer.abs() > 1.0
                && sc.d_bump > 1.0
                && sr.d_bump > 1.0
                && max_res <= tol;
            make_check(
                "instantaneous_power_conjugacy_bump_stop_12mm_3d",
                "power_conjugacy",
                ok,
                max_res,
                tol,
                format!(
                    "comp(engaged={comp_engaged} P_steer={:.1}W D_bump={:.1}W res={:.3e}W) reb(truncated={reb_truncated} P_steer={:.1}W D_bump={:.1}W res={:.3e}W)",
                    sc.p_steer, sc.d_bump, sc.residual_w, sr.p_steer, sr.d_bump, sr.residual_w
                ),
            )
        }
        _ => make_check(
            "instantaneous_power_conjugacy_bump_stop_12mm_3d",
            "power_conjugacy",
            false,
            f64::MAX,
            1e-11,
            "slope extraction failed at 12 mm bump-stop 3D state",
        ),
    };
    [c1, c2, c3]
}

fn check_runtime_plucker_coupling() -> L1CheckResult {
    let mut input = PhysicsInputV1::default();
    input.boundary.speed_kph = 180.0;
    input.boundary.target_lat_g = 1.6;
    input.setup.camber_shim_deg_f = -2.0;
    let mut sim = Sim::new(input.clone());
    let mut eval = Evaluation::default();
    sim.set_step_override(Some(StepOverride {
        brake: Some(0.35),
        throttle: Some(0.0),
        speed_hold: Some(false),
        maneuver_active: true,
        ..StepOverride::default()
    }));
    sim.capture_committed_with_dt_into(SIM_DT, &mut eval);

    let torques = eval.torques.unwrap_or_default();
    let radius = sim.reference.dims.r;
    let q = sim.state.quaternion;
    let mut max_duality_err = 0.0_f64;
    let mut max_runtime_err = 0.0_f64;

    for (i, &wheel_inertia) in WHEEL_INERTIA.iter().enumerate() {
        let c = &eval.corners[i];
        let Some(sol) = c.solved.filter(|s| s.ok) else {
            max_runtime_err = f64::INFINITY;
            continue;
        };
        let axle = if i < 2 {
            &input.vehicle.front_suspension
        } else {
            &input.vehicle.rear_suspension
        };
        let shim = if i < 2 {
            input.setup.camber_shim_deg_f
        } else {
            input.setup.camber_shim_deg_r
        };
        let Some(sl) = compute_kinematic_slopes_analytic(
            axle,
            &sim.reference.suspension.corners[i],
            &sol,
            q,
            sim.rack_shift,
            shim,
        ) else {
            max_runtime_err = f64::INFINITY;
            continue;
        };
        let om = sim.state.wheel_omega[i];
        let rolling = DRIVELINE_ROLL_RESIST * c.force * radius * scalar::tanh(om / 0.5);
        let spin_damp = DRIVELINE_SPIN_DAMP * om;
        let brake_signed = outboard_brake_torque(
            om,
            torques.drive[i],
            torques.brake_cap[i],
            c.tire.fx,
            c.force,
            radius,
            wheel_inertia,
            c.tire.d_fx_domega,
            SIM_DT,
        );
        let tau_upright = -(brake_signed + rolling + spin_damp);
        let f_inboard = c.spring_force + c.damping_force + c.bump_stop_force + c.arb_force;
        let n_virtual_work_raw = f_inboard
            - c.tire.force_road_x * sl.k_x
            - c.tire.force_road_z * sl.k_z
            - tau_upright * sl.k_phi;
        let n_virtual_work = if n_virtual_work_raw.is_finite() {
            n_virtual_work_raw.max(0.0)
        } else {
            f64::INFINITY
        };
        max_runtime_err = max_err(max_runtime_err, (c.force - n_virtual_work).abs());

        let (body_pts, up_pts, spin_axis_b, dtip) = corner_six_rod_endpoints(
            axle,
            &sim.reference.suspension.corners[i],
            &sol,
            sim.rack_shift,
            shim,
        );
        let f_road = Vec3::new(c.tire.force_road_x, n_virtual_work, c.tire.force_road_z);
        let f_body = rotate_inverse(q, f_road);
        if let Some(p_sol) = solve_plucker_6x6(&PluckerInput {
            body_points: body_pts,
            upright_points: up_pts,
            hub_body: sol.wheel_pos_body,
            contact_body: sol.contact_body,
            spin_axis_body: spin_axis_b,
            force_body: f_body,
            tau_upright,
        }) {
            let f_inb_plucker = p_sol.axial_forces[5] * p_sol.rod_unit_dir.dot(dtip) * sl.d_theta_dy;
            max_duality_err = max_err(max_duality_err, (f_inb_plucker - f_inboard).abs());
        } else {
            max_duality_err = f64::INFINITY;
        }
    }

    make_check(
        "runtime_virtual_work_plucker_duality",
        "plucker_duality",
        max_runtime_err <= 1e-11 && max_duality_err <= 1e-11,
        max_err(max_runtime_err, max_duality_err),
        1e-11,
        format!(
            "max |N_runtime - N_virtual_work| = {max_runtime_err:.3e} N, max |F_inboard_plucker - F_inboard| = {max_duality_err:.3e} N"
        ),
    )
}

fn check_full_dissipation_tire_ledger() -> L1CheckResult {
    let mut diss_in = PhysicsInputV1::default();
    diss_in.boundary.speed_kph = 110.0;
    diss_in.boundary.target_lat_g = 1.2;
    diss_in.setup.camber_shim_deg_f = -1.5;
    diss_in.setup.arb_rate_f = 950.0;
    diss_in.setup.arb_rate_r = 950.0;
    let ramp_up = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.02, y: 0.0 },
            CurveKeyframeV1 { x: 0.24, y: 18.0 },
        ],
        segments: vec![CurveSegmentV1 {
            kind: CurveSegmentKind::Smooth,
            amplitude: None,
            cycles: None,
            freq_start: None,
            freq_end: None,
        }],
        clamp_outside: Some(true),
    };
    let ramp_dn = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.02, y: 0.0 },
            CurveKeyframeV1 { x: 0.24, y: -18.0 },
        ],
        segments: vec![CurveSegmentV1 {
            kind: CurveSegmentKind::Smooth,
            amplitude: None,
            cycles: None,
            freq_start: None,
            freq_end: None,
        }],
        clamp_outside: Some(true),
    };
    let drive_pulse = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.01, y: 0.0 },
            CurveKeyframeV1 { x: 0.12, y: 0.0 },
        ],
        segments: vec![CurveSegmentV1 {
            kind: CurveSegmentKind::Bump,
            amplitude: Some(0.08),
            cycles: None,
            freq_start: None,
            freq_end: None,
        }],
        clamp_outside: Some(false),
    };
    let brake_pulse = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.13, y: 0.0 },
            CurveKeyframeV1 { x: 0.24, y: 0.0 },
        ],
        segments: vec![CurveSegmentV1 {
            kind: CurveSegmentKind::Bump,
            amplitude: Some(0.06),
            cycles: None,
            freq_start: None,
            freq_end: None,
        }],
        clamp_outside: Some(false),
    };
    diss_in.excitation = Some(ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: 0.30,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Independent),
            corners: [
                Some(ramp_dn.clone()),
                Some(ramp_up.clone()),
                Some(ramp_dn),
                Some(ramp_up),
            ],
        }),
        grip: None,
        aero: None,
        driver: Some(DriverInputChannelV1 {
            steer_deg: None,
            throttle: Some(drive_pulse),
            brake: Some(brake_pulse),
        }),
    });

    let dts = [2.0e-3_f64, 1.0e-3, 0.5e-3, 0.25e-3];
    let diss_horizon = 0.25_f64;
    let mut ledger_res = [0.0; 4];
    let mut eval = Evaluation::default();
    for (idx, &dt) in dts.iter().enumerate() {
        let n_steps = (diss_horizon / dt).round() as usize;
        let mut sim = Sim::new(diss_in.clone());
        sim.capture_committed_with_dt_into(dt, &mut eval);
        let e_start = compute_mechanical_energy(&sim, &eval).total;
        let mut power_balance_ok = true;
        let mut prev_net_power = match evaluate_instantaneous_power_balance_with_dt(&mut sim, &eval, dt) {
            Some(pb) if (pb.p_ext - pb.d_diss).is_finite() => pb.p_ext - pb.d_diss,
            _ => {
                power_balance_ok = false;
                f64::INFINITY
            }
        };
        let mut integrated_net_power = 0.0;
        for _ in 0..n_steps {
            sim.step_into(dt, &mut eval);
            sim.capture_committed_with_dt_into(dt, &mut eval);
            let next_net_power = match evaluate_instantaneous_power_balance_with_dt(&mut sim, &eval, dt) {
                Some(pb) if (pb.p_ext - pb.d_diss).is_finite() => pb.p_ext - pb.d_diss,
                _ => {
                    power_balance_ok = false;
                    f64::INFINITY
                }
            };
            if power_balance_ok {
                integrated_net_power += 0.5 * (prev_net_power + next_net_power) * dt;
            }
            prev_net_power = next_net_power;
        }
        let e_end = compute_mechanical_energy(&sim, &eval).total;
        ledger_res[idx] = if power_balance_ok
            && e_start.is_finite()
            && e_end.is_finite()
            && integrated_net_power.is_finite()
        {
            ((e_end - e_start) - integrated_net_power).abs()
        } else {
            f64::INFINITY
        };
    }
    let mono = ledger_res.iter().all(|v| v.is_finite())
        && ledger_res[1] < ledger_res[0]
        && ledger_res[2] < ledger_res[1]
        && ledger_res[3] < ledger_res[2];
    let q0 = convergence_order(ledger_res[0], ledger_res[1]);
    let q1 = convergence_order(ledger_res[1], ledger_res[2]);
    let q2 = convergence_order(ledger_res[2], ledger_res[3]);
    let min_diss_order = min_order(min_order(q0, q1), q2);
    make_check(
        "symplectic_full_dissipation_tire_aero_drive_brake_ledger",
        "energy_ledger",
        mono && min_diss_order >= 0.90,
        min_diss_order,
        0.90,
        format!(
            "residuals=[{:.3}, {:.3}, {:.3}, {:.3}]J monotonic={mono} orders=[{q0:.3}, {q1:.3}, {q2:.3}]",
            ledger_res[0], ledger_res[1], ledger_res[2], ledger_res[3]
        ),
    )
}

fn check_bump_stop_12mm_and_steer_ledger() -> L1CheckResult {
    let mut bs_in = PhysicsInputV1::default();
    bs_in.boundary.speed_kph = 200.0;
    bs_in.boundary.target_lat_g = 1.0;
    bs_in.setup.aero_level = 85.0;
    bs_in.setup.camber_shim_deg_f = -1.5;
    bs_in.setup.arb_rate_f = 600.0;
    bs_in.setup.arb_rate_r = 600.0;
    bs_in.setup.bump_stop_gap_f = 12.0;
    bs_in.setup.bump_stop_gap_r = 12.0;
    let bump_hi = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.02, y: 0.0 },
            CurveKeyframeV1 { x: 0.22, y: 0.0 },
        ],
        segments: vec![CurveSegmentV1 {
            kind: CurveSegmentKind::Bump,
            amplitude: Some(15.0),
            cycles: None,
            freq_start: None,
            freq_end: None,
        }],
        clamp_outside: Some(false),
    };
    let bump_lo = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.02, y: 0.0 },
            CurveKeyframeV1 { x: 0.22, y: 0.0 },
        ],
        segments: vec![CurveSegmentV1 {
            kind: CurveSegmentKind::Bump,
            amplitude: Some(12.0),
            cycles: None,
            freq_start: None,
            freq_end: None,
        }],
        clamp_outside: Some(false),
    };
    let steer_pulse = PiecewiseCurveV1 {
        keyframes: vec![
            CurveKeyframeV1 { x: 0.02, y: 0.0 },
            CurveKeyframeV1 { x: 0.22, y: 0.0 },
        ],
        segments: vec![CurveSegmentV1 {
            kind: CurveSegmentKind::Bump,
            amplitude: Some(2.0),
            cycles: None,
            freq_start: None,
            freq_end: None,
        }],
        clamp_outside: Some(false),
    };
    bs_in.excitation = Some(ExcitationFunctionsV1 {
        domain: ExcitationDomain::TimeT,
        span: 0.28,
        road: Some(RoadHeightChannelV1 {
            dispatch_mode: Some(WheelDispatchMode::Independent),
            corners: [
                Some(bump_hi.clone()),
                Some(bump_lo.clone()),
                Some(bump_hi),
                Some(bump_lo),
            ],
        }),
        grip: None,
        aero: None,
        driver: Some(DriverInputChannelV1 {
            steer_deg: Some(steer_pulse),
            throttle: None,
            brake: None,
        }),
    });

    let dts = [2.0e-3_f64, 1.0e-3, 0.5e-3, 0.25e-3];
    let horizon = 0.25_f64;
    let mut ledger_res = [0.0; 4];
    let mut max_bump_force = 0.0_f64;
    let mut min_rem_gap_mm = f64::INFINITY;
    let mut min_normal_n = f64::INFINITY;
    let mut max_abs_p_steer = 0.0_f64;
    let mut eval = Evaluation::default();
    for (idx, &dt) in dts.iter().enumerate() {
        let n_steps = (horizon / dt).round() as usize;
        let mut sim = Sim::new(bs_in.clone());
        sim.capture_committed_with_dt_into(dt, &mut eval);
        let e_start = compute_mechanical_energy(&sim, &eval).total;
        let mut power_balance_ok = true;
        let mut prev_net_power = match evaluate_instantaneous_power_balance_with_dt(&mut sim, &eval, dt) {
            Some(pb) if (pb.p_ext - pb.d_diss).is_finite() => {
                max_abs_p_steer = max_err(max_abs_p_steer, pb.p_steer.abs());
                pb.p_ext - pb.d_diss
            }
            _ => {
                power_balance_ok = false;
                f64::INFINITY
            }
        };
        let mut integrated_net_power = 0.0;
        for _ in 0..n_steps {
            sim.step_into(dt, &mut eval);
            sim.capture_committed_with_dt_into(dt, &mut eval);
            for c in &eval.corners {
                max_bump_force = max_err(max_bump_force, c.bump_stop_force);
                if c.remaining_gap_mm.is_finite() {
                    min_rem_gap_mm = min_rem_gap_mm.min(c.remaining_gap_mm);
                }
                if c.force.is_finite() {
                    min_normal_n = min_normal_n.min(c.force);
                }
            }
            let next_net_power =
                match evaluate_instantaneous_power_balance_with_dt(&mut sim, &eval, dt) {
                    Some(pb) if (pb.p_ext - pb.d_diss).is_finite() => {
                        max_abs_p_steer = max_err(max_abs_p_steer, pb.p_steer.abs());
                        pb.p_ext - pb.d_diss
                    }
                    _ => {
                        power_balance_ok = false;
                        f64::INFINITY
                    }
                };
            if power_balance_ok {
                integrated_net_power += 0.5 * (prev_net_power + next_net_power) * dt;
            }
            prev_net_power = next_net_power;
        }
        let e_end = compute_mechanical_energy(&sim, &eval).total;
        ledger_res[idx] = if power_balance_ok
            && sim.flags.finite
            && e_start.is_finite()
            && e_end.is_finite()
            && integrated_net_power.is_finite()
        {
            ((e_end - e_start) - integrated_net_power).abs()
        } else {
            f64::INFINITY
        };
    }
    let mono = ledger_res.iter().all(|v| v.is_finite())
        && ledger_res[1] < ledger_res[0]
        && ledger_res[2] < ledger_res[1]
        && ledger_res[3] < ledger_res[2];
    let q0 = convergence_order(ledger_res[0], ledger_res[1]);
    let q1 = convergence_order(ledger_res[1], ledger_res[2]);
    let q2 = convergence_order(ledger_res[2], ledger_res[3]);
    let min_order_val = min_order(min_order(q0, q1), q2);
    let engaged =
        max_bump_force > 100.0 && min_rem_gap_mm < 0.0 && min_normal_n > 100.0 && max_abs_p_steer > 1.0;
    make_check(
        "symplectic_bump_stop_12mm_and_steer_ledger",
        "energy_ledger",
        engaged && mono && min_order_val >= 0.90,
        min_order_val,
        0.90,
        format!(
            "residuals=[{:.3}, {:.3}, {:.3}, {:.3}]J monotonic={mono} orders=[{q0:.3}, {q1:.3}, {q2:.3}] max_bs={max_bump_force:.1}N min_gap={min_rem_gap_mm:.2}mm min_N={min_normal_n:.1}N max_|P_steer|={max_abs_p_steer:.1}W",
            ledger_res[0], ledger_res[1], ledger_res[2], ledger_res[3]
        ),
    )
}

fn measure_sim_mirror_init_residual(sim_a: &Sim, sim_b: &Sim) -> (f64, &'static str) {
    let rel_parity = |a: f64, b: f64, odd: bool| -> f64 {
        if !a.is_finite() || !b.is_finite() {
            return f64::INFINITY;
        }
        let diff = if odd { (a + b).abs() } else { (a - b).abs() };
        let scale = (0.5 * (a.abs() + b.abs())).max(1.0);
        diff / scale
    };
    let ea = euler_from_quat(sim_a.state.quaternion);
    let eb = euler_from_quat(sim_b.state.quaternion);
    let mut fields = vec![
        ("init.pos.x", rel_parity(sim_a.state.position.x, sim_b.state.position.x, false)),
        ("init.pos.y", rel_parity(sim_a.state.position.y, sim_b.state.position.y, false)),
        ("init.pos.z", rel_parity(sim_a.state.position.z, sim_b.state.position.z, true)),
        ("init.vel.x", rel_parity(sim_a.state.velocity.x, sim_b.state.velocity.x, false)),
        ("init.vel.y", rel_parity(sim_a.state.velocity.y, sim_b.state.velocity.y, false)),
        ("init.vel.z", rel_parity(sim_a.state.velocity.z, sim_b.state.velocity.z, true)),
        ("init.yaw", rel_parity(ea.x, eb.x, true)),
        ("init.pitch", rel_parity(ea.y, eb.y, false)),
        ("init.roll", rel_parity(ea.z, eb.z, true)),
        ("init.wx", rel_parity(sim_a.state.omega_body.x, sim_b.state.omega_body.x, true)),
        ("init.wy", rel_parity(sim_a.state.omega_body.y, sim_b.state.omega_body.y, true)),
        ("init.wz", rel_parity(sim_a.state.omega_body.z, sim_b.state.omega_body.z, false)),
        ("init.rack", rel_parity(sim_a.rack_shift, sim_b.rack_shift, true)),
        ("init.steer", rel_parity(sim_a.steer_applied, sim_b.steer_applied, true)),
        ("init.ref.heave", rel_parity(sim_a.reference.heave, sim_b.reference.heave, false)),
        ("init.ref.pitch", rel_parity(sim_a.reference.pitch, sim_b.reference.pitch, false)),
        ("init.ref.roll", rel_parity(sim_a.reference.roll, sim_b.reference.roll, true)),
    ];
    for (i, j) in [(0, 1), (1, 0), (2, 3), (3, 2)] {
        fields.push((
            "init.wheel_omega",
            rel_parity(sim_a.state.wheel_omega[i], sim_b.state.wheel_omega[j], false),
        ));
        fields.push((
            "init.kappa",
            rel_parity(sim_a.tire_state.kappa[i], sim_b.tire_state.kappa[j], false),
        ));
        fields.push((
            "init.sigma_y",
            rel_parity(sim_a.tire_state.sigma_y[i], sim_b.tire_state.sigma_y[j], true),
        ));
    }
    match (sim_a.trim.as_ref(), sim_b.trim.as_ref()) {
        (Some(ta), Some(tb)) => {
            fields.push((
                "init.trim.steer",
                rel_parity(ta.base_steer_deg, tb.base_steer_deg, true),
            ));
            fields.push((
                "init.trim.throttle",
                rel_parity(ta.throttle, tb.throttle, false),
            ));
            fields.push((
                "init.trim.speed",
                rel_parity(ta.target_speed_ms, tb.target_speed_ms, false),
            ));
        }
        (None, None) => {}
        _ => {
            fields.push(("init.trim.presence", f64::INFINITY));
        }
    }
    let mut max_init = 0.0_f64;
    let mut worst = "none";
    for (name, err) in fields {
        if err > max_init || (!err.is_finite() && max_init.is_finite()) {
            max_init = max_err(max_init, err);
            worst = name;
        }
    }
    (max_init, worst)
}

fn run_mirror_parity_case(
    check_id: &str,
    inp_a: PhysicsInputV1,
    inp_b: PhysicsInputV1,
    require_trim_feasible: bool,
) -> L1CheckResult {
    let mut sim_a = Sim::new(inp_a);
    let mut sim_b = Sim::new(inp_b);
    let trim_ok = !require_trim_feasible
        || (sim_a.trim_result.is_some_and(|t| t.feasible)
            && sim_b.trim_result.is_some_and(|t| t.feasible));
    let (raw_init_err, worst_init) = measure_sim_mirror_init_residual(&sim_a, &sim_b);
    let init_finite = sim_a.flags.finite && sim_b.flags.finite;

    sim_a.corner_seed = [None; 4];
    sim_a.corner_ratio = [None; 4];
    sim_a.rack_slope = None;
    sim_b.state.position = Vec3::new(
        sim_a.state.position.x,
        sim_a.state.position.y,
        -sim_a.state.position.z,
    );
    sim_b.state.velocity = Vec3::new(
        sim_a.state.velocity.x,
        sim_a.state.velocity.y,
        -sim_a.state.velocity.z,
    );
    sim_b.state.quaternion = Quat::new(
        sim_a.state.quaternion.w,
        -sim_a.state.quaternion.x,
        -sim_a.state.quaternion.y,
        sim_a.state.quaternion.z,
    );
    sim_b.state.omega_body = Vec3::new(
        -sim_a.state.omega_body.x,
        -sim_a.state.omega_body.y,
        sim_a.state.omega_body.z,
    );
    sim_b.state.wheel_omega = [
        sim_a.state.wheel_omega[1],
        sim_a.state.wheel_omega[0],
        sim_a.state.wheel_omega[3],
        sim_a.state.wheel_omega[2],
    ];
    sim_b.tire_state.kappa = [
        sim_a.tire_state.kappa[1],
        sim_a.tire_state.kappa[0],
        sim_a.tire_state.kappa[3],
        sim_a.tire_state.kappa[2],
    ];
    sim_b.tire_state.sigma_y = [
        -sim_a.tire_state.sigma_y[1],
        -sim_a.tire_state.sigma_y[0],
        -sim_a.tire_state.sigma_y[3],
        -sim_a.tire_state.sigma_y[2],
    ];
    sim_b.rack_shift = -sim_a.rack_shift;
    sim_b.steer_applied = -sim_a.steer_applied;
    sim_b.corner_seed = [None; 4];
    sim_b.corner_ratio = [None; 4];
    sim_b.rack_slope = None;
    if let (Some(ta), Some(tb)) = (sim_a.trim.as_ref(), sim_b.trim.as_mut()) {
        tb.base_steer_deg = -ta.base_steer_deg;
        tb.throttle = ta.throttle;
        tb.target_speed_ms = ta.target_speed_ms;
    }

    let mut eval_a = Evaluation::default();
    let mut eval_b = Evaluation::default();
    let mut max_dyn_err = 0.0_f64;
    let mut worst_dyn = "none";

    let rel_parity = |a: f64, b: f64, odd: bool| -> f64 {
        if !a.is_finite() || !b.is_finite() {
            return f64::INFINITY;
        }
        let diff = if odd { (a + b).abs() } else { (a - b).abs() };
        let scale = (0.5 * (a.abs() + b.abs())).max(1.0);
        diff / scale
    };

    for _ in 0..250 {
        sim_a.step_into(SIM_DT, &mut eval_a);
        sim_b.step_into(SIM_DT, &mut eval_b);
        let ea = euler_from_quat(sim_a.state.quaternion);
        let eb = euler_from_quat(sim_b.state.quaternion);
        let body_fields = [
            ("pos.x", rel_parity(sim_a.state.position.x, sim_b.state.position.x, false)),
            ("pos.y", rel_parity(sim_a.state.position.y, sim_b.state.position.y, false)),
            ("pos.z", rel_parity(sim_a.state.position.z, sim_b.state.position.z, true)),
            ("vel.x", rel_parity(sim_a.state.velocity.x, sim_b.state.velocity.x, false)),
            ("vel.y", rel_parity(sim_a.state.velocity.y, sim_b.state.velocity.y, false)),
            ("vel.z", rel_parity(sim_a.state.velocity.z, sim_b.state.velocity.z, true)),
            ("yaw", rel_parity(ea.x, eb.x, true)),
            ("pitch", rel_parity(ea.y, eb.y, false)),
            ("roll", rel_parity(ea.z, eb.z, true)),
            ("wx", rel_parity(sim_a.state.omega_body.x, sim_b.state.omega_body.x, true)),
            ("wy", rel_parity(sim_a.state.omega_body.y, sim_b.state.omega_body.y, true)),
            ("wz", rel_parity(sim_a.state.omega_body.z, sim_b.state.omega_body.z, false)),
            ("ax_g", rel_parity(eval_a.accel_long_g, eval_b.accel_long_g, false)),
            ("az_g", rel_parity(eval_a.accel_lat_g, eval_b.accel_lat_g, true)),
            ("rack", rel_parity(sim_a.rack_shift, sim_b.rack_shift, true)),
        ];
        for (name, err) in body_fields {
            if err > max_dyn_err || (!err.is_finite() && max_dyn_err.is_finite()) {
                max_dyn_err = max_err(max_dyn_err, err);
                worst_dyn = name;
            }
        }
        for (i, j) in [(0, 1), (1, 0), (2, 3), (3, 2)] {
            let ca = &eval_a.corners[i];
            let cb = &eval_b.corners[j];
            let corner_fields = [
                ("force", rel_parity(ca.force, cb.force, false)),
                ("contact.x", rel_parity(ca.contact.x, cb.contact.x, false)),
                ("contact.y", rel_parity(ca.contact.y, cb.contact.y, false)),
                ("contact.z", rel_parity(ca.contact.z, cb.contact.z, true)),
                ("tire.fx", rel_parity(ca.tire.fx, cb.tire.fx, false)),
                ("tire.fy", rel_parity(ca.tire.fy, cb.tire.fy, true)),
                ("arb_force", rel_parity(ca.arb_force, cb.arb_force, false)),
                (
                    "wheel_omega",
                    rel_parity(sim_a.state.wheel_omega[i], sim_b.state.wheel_omega[j], false),
                ),
            ];
            for (name, err) in corner_fields {
                if err > max_dyn_err || (!err.is_finite() && max_dyn_err.is_finite()) {
                    max_dyn_err = max_err(max_dyn_err, err);
                    worst_dyn = name;
                }
            }
        }
    }

    let overall_err = max_err(raw_init_err, max_dyn_err);
    make_check(
        check_id,
        "symmetry",
        trim_ok
            && init_finite
            && raw_init_err <= 1e-12
            && max_dyn_err <= 1e-12
            && sim_a.flags.finite
            && sim_b.flags.finite,
        overall_err,
        1e-12,
        format!(
            "raw_init={raw_init_err:.3e} (worst={worst_init}) dyn_250={max_dyn_err:.3e} (worst={worst_dyn}) trim_ok={trim_ok}"
        ),
    )
}

fn check_left_right_mirror_parity() -> [L1CheckResult; 2] {
    let build_mirrored_banked = |sign: f64| -> PhysicsInputV1 {
        let mut inp = PhysicsInputV1::default();
        inp.setup.cg_lateral = 0.035 * sign;
        inp.boundary.bank_deg = 4.0 * sign;
        inp.boundary.speed_kph = 120.0;
        inp.boundary.speed_hold = false;
        let bump_f = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.05, y: 0.0 },
                CurveKeyframeV1 { x: 0.25, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(15.0),
                cycles: None,
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        };
        let bump_r = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.15, y: 0.0 },
                CurveKeyframeV1 { x: 0.35, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(10.0),
                cycles: None,
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        };
        let grip_low = PiecewiseCurveV1::linear(0.0, 0.92, 0.6, 0.92);
        let (road_corners, grip_corners) = if sign > 0.0 {
            (
                [Some(bump_f), None, Some(bump_r), None],
                [Some(grip_low), None, None, None],
            )
        } else {
            (
                [None, Some(bump_f), None, Some(bump_r)],
                [None, Some(grip_low), None, None],
            )
        };
        inp.excitation = Some(ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 0.6,
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::Independent),
                corners: road_corners,
            }),
            grip: Some(DecoupledGripChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::Independent),
                corners: grip_corners,
            }),
            aero: None,
            driver: Some(DriverInputChannelV1 {
                steer_deg: Some(PiecewiseCurveV1::linear(0.0, 0.0, 0.3, 4.0 * sign)),
                throttle: Some(PiecewiseCurveV1::linear(0.0, 0.2, 0.6, 0.2)),
                brake: None,
            }),
        });
        inp
    };

    let build_mirrored_flat_camber_tie = |sign: f64| -> PhysicsInputV1 {
        let mut inp = PhysicsInputV1::default();
        inp.setup.camber_shim_deg_f = -2.5;
        inp.setup.camber_shim_deg_r = -1.5;
        inp.setup.tie_rod_delta_mm_f = 1.5;
        inp.setup.tie_rod_delta_mm_r = -1.0;
        inp.boundary.speed_kph = 140.0;
        inp.boundary.target_lat_g = 0.0;
        inp.boundary.bank_deg = 0.0;
        inp.boundary.slope_deg = 0.0;
        inp.boundary.speed_hold = true;
        let bump_f = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.05, y: 0.0 },
                CurveKeyframeV1 { x: 0.25, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(15.0),
                cycles: None,
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        };
        let bump_r = PiecewiseCurveV1 {
            keyframes: vec![
                CurveKeyframeV1 { x: 0.15, y: 0.0 },
                CurveKeyframeV1 { x: 0.35, y: 0.0 },
            ],
            segments: vec![CurveSegmentV1 {
                kind: CurveSegmentKind::Bump,
                amplitude: Some(10.0),
                cycles: None,
                freq_start: None,
                freq_end: None,
            }],
            clamp_outside: Some(false),
        };
        let grip_low = PiecewiseCurveV1::linear(0.0, 0.90, 0.6, 0.90);
        let (road_corners, grip_corners) = if sign > 0.0 {
            (
                [Some(bump_f), None, Some(bump_r), None],
                [Some(grip_low), None, None, None],
            )
        } else {
            (
                [None, Some(bump_f), None, Some(bump_r)],
                [None, Some(grip_low), None, None],
            )
        };
        inp.excitation = Some(ExcitationFunctionsV1 {
            domain: ExcitationDomain::TimeT,
            span: 0.6,
            road: Some(RoadHeightChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::Independent),
                corners: road_corners,
            }),
            grip: Some(DecoupledGripChannelV1 {
                dispatch_mode: Some(WheelDispatchMode::Independent),
                corners: grip_corners,
            }),
            aero: None,
            driver: Some(DriverInputChannelV1 {
                steer_deg: Some(PiecewiseCurveV1::linear(0.0, 0.0, 0.3, 4.5 * sign)),
                throttle: None,
                brake: None,
            }),
        });
        inp
    };

    let c1 = run_mirror_parity_case(
        "left_right_mirror_parity_symmetry",
        build_mirrored_banked(1.0),
        build_mirrored_banked(-1.0),
        false,
    );
    let c2 = run_mirror_parity_case(
        "left_right_mirror_parity_flat_camber_tie_rod",
        build_mirrored_flat_camber_tie(1.0),
        build_mirrored_flat_camber_tie(-1.0),
        true,
    );
    [c1, c2]
}

fn check_tilted_disk_assembly_closure() -> L1CheckResult {
    let vehicle = VehicleSpecV1::f1_2026_default();
    let mut setup = SetupV1::f1_2026_default();
    setup.camber_shim_deg_f = -3.5;
    setup.camber_shim_deg_r = -2.0;
    let Some(pose_f) =
        derive_axle_assembly_pose(&vehicle.front_suspension, vehicle.wheel_radius, 0.0, -3.5)
    else {
        return make_check(
            "tilted_disk_assembly_zero_closure",
            "kinematics",
            false,
            f64::MAX,
            1e-11,
            "derive_axle_assembly_pose failed",
        );
    };
    let cos_gamma0_sq = 1.0 - pose_f.wheel_axis.y * pose_f.wheel_axis.y;
    let cos_gamma0 = if cos_gamma0_sq.is_finite() {
        cos_gamma0_sq.max(0.0).sqrt()
    } else {
        f64::INFINITY
    };
    let hub_y_err = (pose_f.hub_center.y - vehicle.wheel_radius * cos_gamma0).abs();

    let Some((geom, _)) = suspension_build_from_spec(&vehicle, &setup) else {
        return make_check(
            "tilted_disk_assembly_zero_closure",
            "kinematics",
            false,
            f64::MAX,
            1e-11,
            "suspension_build_from_spec failed",
        );
    };
    let sol = solve_corner(
        &geom.corners[1],
        Vec3::zero(),
        Quat::identity(),
        0.0,
        None,
        true,
        0.0,
    );
    let zero_travel_angle_err = max_err(max_err(sol.th_l.abs(), sol.th_u.abs()), sol.spin.abs());
    let contact_y_err = sol.contact_road.y.abs();
    let closure_err = max_err(max_err(hub_y_err, zero_travel_angle_err), contact_y_err);
    make_check(
        "tilted_disk_assembly_zero_closure",
        "kinematics",
        sol.ok && closure_err <= 1e-11,
        closure_err,
        1e-11,
        format!(
            "camber_shim=-3.5deg hub_y_vs_Rw_cos_gamma0={hub_y_err:.3e}m zero_travel_angles={zero_travel_angle_err:.3e}rad contact_y={contact_y_err:.3e}m"
        ),
    )
}

pub fn verify(options: &L1VerifyOptions) -> L1TruthReport {
    let oracle_path = PathBuf::from(&options.oracle_dir);
    let mut checks = Vec::new();
    let mut oracle_sha256_verified = false;
    let mut kinematics_rigs_checked = 0_usize;
    let mut kinematics_points_checked = 0_usize;
    let mut plucker_cases_checked = 0_usize;
    let mut lagrangian_trajectories_checked = 0_usize;

    match verify_oracle_sha256sums(&oracle_path) {
        Ok(files) => {
            oracle_sha256_verified = true;
            checks.push(make_check(
                "oracle_sha256sums_integrity",
                "oracle_integrity",
                true,
                0.0,
                0.0,
                format!("verified {} oracle files against SHA256SUMS", files.len()),
            ));
            if let Some(kin_bytes) = files.get("l1_kinematics_v1.json") {
                match serde_json::from_slice::<KinematicsOracleFile>(kin_bytes) {
                    Ok(kin) => {
                        let (k_checks, rigs_n, pts_n) = check_oracle_kinematics(&kin);
                        kinematics_rigs_checked = rigs_n;
                        kinematics_points_checked = pts_n;
                        checks.extend(k_checks);
                        let (p_checks, p_n) = check_oracle_plucker_120(&kin);
                        plucker_cases_checked = p_n;
                        checks.extend(p_checks);
                    }
                    Err(err) => {
                        checks.push(make_check(
                            "oracle_kinematics_json_parse",
                            "oracle_integrity",
                            false,
                            1.0,
                            0.0,
                            format!("failed to parse l1_kinematics_v1.json: {err}"),
                        ));
                    }
                }
            }
            if let Some(lag_bytes) = files.get("l1_lagrangian_v1.json") {
                match serde_json::from_slice::<LagrangianOracleFile>(lag_bytes) {
                    Ok(lag) => {
                        let (l_checks, traj_n) = check_oracle_lagrangian_trajectories(&lag);
                        lagrangian_trajectories_checked = traj_n;
                        checks.extend(l_checks);
                    }
                    Err(err) => {
                        checks.push(make_check(
                            "oracle_lagrangian_json_parse",
                            "oracle_integrity",
                            false,
                            1.0,
                            0.0,
                            format!("failed to parse l1_lagrangian_v1.json: {err}"),
                        ));
                    }
                }
            }
        }
        Err(err) => {
            checks.push(make_check(
                "oracle_sha256sums_integrity",
                "oracle_integrity",
                false,
                1.0,
                0.0,
                err,
            ));
        }
    }

    checks.push(check_tilted_disk_assembly_closure());
    checks.push(check_runtime_plucker_coupling());
    checks.extend(check_instantaneous_power_conjugacy());
    checks.push(check_full_dissipation_tire_ledger());
    checks.push(check_bump_stop_12mm_and_steer_ledger());
    checks.extend(check_left_right_mirror_parity());

    let total_checks = checks.len();
    let passed_checks = checks.iter().filter(|c| c.passed).count();
    let failed_checks = total_checks - passed_checks;
    let status = if failed_checks == 0 { "pass" } else { "fail" };

    L1TruthReport {
        command: "verify-l1-truth",
        status,
        oracle_dir: options.oracle_dir.clone(),
        summary: L1Summary {
            total_checks,
            passed_checks,
            failed_checks,
            oracle_sha256_verified,
            kinematics_rigs_checked,
            kinematics_points_checked,
            plucker_cases_checked,
            lagrangian_trajectories_checked,
        },
        checks,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_sha256sums_accepts_valid_and_rejects_malformed() {
        let valid = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  l1_kinematics_v1.json\n\
                     fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210  l1_lagrangian_v1.json\n";
        let map = parse_sha256sums(valid).expect("valid sums");
        assert_eq!(map.len(), 2);
        assert!(parse_sha256sums("notahash  file.json").is_err());
        assert!(parse_sha256sums("").is_err());
        let dup = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  a.json\n\
                   0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  a.json\n";
        assert!(parse_sha256sums(dup).is_err());
    }

    #[test]
    fn plucker_6x6_exact_virtual_work_duality_holds_across_3d_wrenches() {
        let vehicle = VehicleSpecV1::f1_2026_default();
        let setup = SetupV1::f1_2026_default();
        let (geom, _) = suspension_build_from_spec(&vehicle, &setup).expect("suspension");
        let poses = [
            (Vec3::new(0.0, 0.015, 0.0), Quat::identity(), 0.0, 0.0),
            (
                Vec3::new(0.0, -0.012, 0.0),
                quat_from_euler(0.0, 0.02, -0.03),
                0.015,
                0.008,
            ),
        ];
        let wrenches = [
            (1800.0, -1200.0, 950.0, -400.0),
            (2600.0, 1500.0, -1400.0, 0.0),
            (3100.0, -2500.0, 1800.0, -880.0),
        ];
        for corner_idx in [0_usize, 1, 2, 3] {
            let corner = &geom.corners[corner_idx];
            let axle = if corner_idx < 2 {
                &vehicle.front_suspension
            } else {
                &vehicle.rear_suspension
            };
            for &(body_pos, body_quat, rack, road_y) in &poses {
                let eff_rack = if corner_idx < 2 { rack } else { 0.0 };
                let sol = solve_corner(corner, body_pos, body_quat, eff_rack, None, true, road_y);
                assert!(sol.ok);
                let sl = compute_kinematic_slopes_analytic(
                    axle,
                    corner,
                    &sol,
                    body_quat,
                    eff_rack,
                    0.0,
                )
                .expect("analytic slopes");
                assert!(
                    sl.envelope_y_err < 1e-13,
                    "envelope y err {}",
                    sl.envelope_y_err
                );
                assert!(
                    (sl.d_theta_dy - sol.d_theta_dy.expect("dtheta")).abs() < 1e-8,
                    "corner {corner_idx} d_theta_dy screw={} vs sol={} diff={} err={}",
                    sl.d_theta_dy,
                    sol.d_theta_dy.expect("dtheta"),
                    (sl.d_theta_dy - sol.d_theta_dy.expect("dtheta")).abs(),
                    sol.error
                );
                assert!(
                    (sl.motion_ratio - sol.motion_ratio.expect("mr")).abs() < 1e-8,
                    "motion_ratio analytic vs screw theory"
                );
                let fd = extract_kinematic_slopes_fd4(corner, body_pos, body_quat, eff_rack, road_y)
                    .expect("fd4 slopes");
                assert!((sl.k_x - fd.k_x).abs() < 1e-6);
                assert!((sl.k_z - fd.k_z).abs() < 1e-6);
                assert!((sl.k_phi - fd.k_phi).abs() < 1e-6);
                let (body_pts, up_pts, spin_axis_b, dtip) =
                    corner_six_rod_endpoints(axle, corner, &sol, eff_rack, 0.0);
                for &(n_force, fx, fz, tau_up) in &wrenches {
                    let f_body = rotate_inverse(body_quat, Vec3::new(fx, n_force, fz));
                    let p_sol = solve_plucker_6x6(&PluckerInput {
                        body_points: body_pts,
                        upright_points: up_pts,
                        hub_body: sol.wheel_pos_body,
                        contact_body: sol.contact_body,
                        spin_axis_body: spin_axis_b,
                        force_body: f_body,
                        tau_upright: tau_up,
                    })
                    .expect("plucker 6x6");
                    assert!(
                        p_sol.residual_inf < 1e-11,
                        "plucker residual {}",
                        p_sol.residual_inf
                    );
                    let f_inb_plucker =
                        p_sol.axial_forces[5] * p_sol.rod_unit_dir.dot(dtip) * sl.d_theta_dy;
                    let f_inb_virtual = n_force + fx * sl.k_x + fz * sl.k_z + tau_up * sl.k_phi;
                    let diff = (f_inb_plucker - f_inb_virtual).abs();
                    assert!(
                        diff < 1e-11,
                        "corner {corner_idx} plucker={f_inb_plucker} vs virtual={f_inb_virtual} diff={diff}"
                    );
                }
            }
        }
    }

    #[test]
    fn bump_stop_potential_derivative_matches_elastic_force() {
        let p = 0.008;
        let h = 1e-6;
        let dv_dp = (bump_stop_potential(p + h) - bump_stop_potential(p - h)) / (2.0 * h);
        let expected_f = BUMP_STOP_STIFFNESS * p * (p / (p + BUMP_STOP_REF));
        assert!((dv_dp - expected_f).abs() < 1e-4);
    }

    #[test]
    fn suspension_corner_left_right_mirror_symmetry_is_exact() {
        let vehicle = VehicleSpecV1::f1_2026_default();
        let setup = SetupV1::f1_2026_default();
        let (geom, _) = suspension_build_from_spec(&vehicle, &setup).expect("suspension");
        let q_a = quat_from_euler(0.0, 0.015, 0.028);
        let q_b = quat_from_euler(0.0, 0.015, -0.028);
        let s_fl = solve_corner(
            &geom.corners[0],
            Vec3::new(0.0, 0.01, 0.0),
            q_a,
            0.014,
            None,
            true,
            0.007,
        );
        let s_fr = solve_corner(
            &geom.corners[1],
            Vec3::new(0.0, 0.01, 0.0),
            q_b,
            -0.014,
            None,
            true,
            0.007,
        );
        assert!(s_fl.ok && s_fr.ok);
        assert!((s_fl.rocker_angle - s_fr.rocker_angle).abs() < 1e-12);
        assert!((s_fl.coil_length - s_fr.coil_length).abs() < 1e-12);
        assert!((s_fl.contact_road.x - s_fr.contact_road.x).abs() < 1e-12);
        assert!((s_fl.contact_road.y - s_fr.contact_road.y).abs() < 1e-12);
        assert!((s_fl.contact_road.z + s_fr.contact_road.z).abs() < 1e-12);
        assert!((wheel_steer(s_fl.wheel_quat) + wheel_steer(s_fr.wheel_quat)).abs() < 1e-12);
    }

    #[test]
    fn verify_oracle_sha256sums_validates_files_and_detects_tampering() {
        let base = std::env::temp_dir().join(format!(
            "fs01_l1_sha_test_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).expect("mkdir");
        let kin_bytes = b"{\"schemaVersion\":\"fs01.l1_kinematics.v1\"}";
        let lag_bytes = b"{\"schemaVersion\":\"fs01.l1_lagrangian.v1\"}";
        fs::write(base.join("l1_kinematics_v1.json"), kin_bytes).expect("write kin");
        fs::write(base.join("l1_lagrangian_v1.json"), lag_bytes).expect("write lag");
        let h_kin = hex::encode(Sha256::digest(kin_bytes));
        let h_lag = hex::encode(Sha256::digest(lag_bytes));
        let sums = format!("{h_kin}  l1_kinematics_v1.json\n{h_lag}  l1_lagrangian_v1.json\n");
        fs::write(base.join("SHA256SUMS"), &sums).expect("write sums");

        let loaded = verify_oracle_sha256sums(&base).expect("valid sha256sums");
        assert_eq!(loaded.len(), 2);

        fs::write(base.join("l1_kinematics_v1.json"), b"tampered").expect("tamper");
        assert!(verify_oracle_sha256sums(&base).is_err());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn oracle_json_schema_deserializes_cleanly() {
        let axle_json = serde_json::to_string(&AxleMechanismSpecV1::f1_2026_front())
            .expect("serialize axle");
        let kin_json = format!(
            r#"{{
                "schemaVersion": "fs01.l1_kinematics.v1",
                "generator": "test",
                "workingPrecision": 50,
                "rigs": [{{
                    "id": "f1_2026_front_pushrod",
                    "rigFamily": "f1_2026_front_pushrod",
                    "front": true,
                    "wheelRadius": 0.355,
                    "tieRodDeltaMm": 0.0,
                    "camberShimDeg": 0.0,
                    "rodLengthDeltaMm": 0.0,
                    "axleSpec": {axle_json},
                    "assemblyPose": {{
                        "cornerIndex": 1,
                        "zSign": 1.0,
                        "hubCenter": [1.7, 0.355, 0.8],
                        "wheelAxis": [0.0, 0.0, 1.0],
                        "lowerBallJoint": [1.7, 0.14, 0.7],
                        "upperBallJoint": [1.7, 0.57, 0.7],
                        "tieRodBallJoint": [1.6, 0.34, 0.7],
                        "rodOuterMount": [1.72, 0.18, 0.7],
                        "contactBody": [1.7, 0.0, 0.8],
                        "rockerAngleRad": 0.0,
                        "damperLengthM": 0.4,
                        "staticCamberDeg": -1.15,
                        "staticToeDeg": 0.0
                    }},
                    "poses": []
                }}],
                "ackermannPairChecks": [],
                "pluckerCases": []
            }}"#
        );
        let parsed_kin: KinematicsOracleFile =
            serde_json::from_str(&kin_json).expect("parse kinematics schema");
        assert_eq!(parsed_kin.schema_version, "fs01.l1_kinematics.v1");
        assert_eq!(parsed_kin.rigs.len(), 1);

        let inp_json =
            serde_json::to_string(&PhysicsInputV1::default()).expect("serialize physics input");
        let lag_json = format!(
            r#"{{
                "schemaVersion": "fs01.l1_lagrangian.v1",
                "generator": "test",
                "workingPrecision": 35,
                "precisionGoal": 24,
                "accuracyGoal": 24,
                "trajectories": [{{
                    "id": "trajectory_a_dissipation_free",
                    "durationS": 1.0,
                    "sampleDtS": 0.02,
                    "physicsInput": {inp_json},
                    "derivedConstants": {{
                        "massKg": 798.0,
                        "inertiaDiag": [250.0, 1100.0, 1000.0],
                        "cgBody": [0.0, 0.3, 0.0],
                        "gravity": 9.80665,
                        "torsionRefAnglesRad": [0.1, 0.1, 0.1, 0.1],
                        "torsionRatesNmPerRad": [1450.0, 1450.0, 1730.0, 1730.0],
                        "arbRatesNmPerRad": [446.0, 566.0],
                        "damperRatesNsPerM": [0.0, 0.0],
                        "frictionMu": 0.0
                    }},
                    "initialState": {{
                        "bodyPosInit": [0.0, 0.0, 0.0],
                        "eulerInitRad": [0.0, 0.0, 0.0],
                        "cgPosInit": [0.0, 0.3, 0.0],
                        "cgVelInit": [0.0, 0.0, 0.0],
                        "quatInitWxyz": [1.0, 0.0, 0.0, 0.0],
                        "omegaBodyInit": [0.0, 0.0, 0.0]
                    }},
                    "forcing": {{
                        "kind": "none",
                        "ampN": [0.0, 0.0, 0.0],
                        "freqHz": [0.0, 0.0, 0.0],
                        "phaseRad": [0.0, 0.0, 0.0]
                    }},
                    "wolframDiagnostics": {{
                        "maxEnergyDriftJ": 1e-26,
                        "maxRelEnergyDrift": 1e-28,
                        "maxLedgerResidualJ": 1e-26,
                        "minNormalForceN": 1200.0,
                        "maxWheelTravelM": 0.02
                    }},
                    "samples": []
                }}]
            }}"#
        );
        let parsed_lag: LagrangianOracleFile =
            serde_json::from_str(&lag_json).expect("parse lagrangian schema");
        assert_eq!(parsed_lag.schema_version, "fs01.l1_lagrangian.v1");
        assert_eq!(parsed_lag.trajectories.len(), 1);
    }

    #[test]
    fn real_oracle_package_sha256_and_schemas_load_cleanly() {
        let oracle_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("oracle");
        let files = verify_oracle_sha256sums(&oracle_dir).expect("oracle SHA256SUMS must pass");
        let kin: KinematicsOracleFile = serde_json::from_slice(
            files
                .get("l1_kinematics_v1.json")
                .expect("kinematics json present"),
        )
        .expect("kinematics json deserializes");
        assert_eq!(kin.schema_version, "fs01.l1_kinematics.v1");
        assert!(kin.working_precision >= 50);
        assert!(kin.rigs.len() >= 5);
        assert_eq!(kin.plucker_cases.len(), 120);
        let families: BTreeSet<&str> = kin.rigs.iter().map(|r| r.rig_family.as_str()).collect();
        for required in [
            "f1_2026_front_pushrod",
            "f1_2026_rear_pullrod",
            "high_caster_kpi_shim",
            "inclined_rc_antidive",
            "ackermann_trapezoid_pair",
        ] {
            assert!(families.contains(required), "missing rig family {required}");
        }

        let lag: LagrangianOracleFile = serde_json::from_slice(
            files
                .get("l1_lagrangian_v1.json")
                .expect("lagrangian json present"),
        )
        .expect("lagrangian json deserializes");
        assert_eq!(lag.schema_version, "fs01.l1_lagrangian.v1");
        assert!(lag.working_precision >= 35);
        assert!(lag
            .trajectories
            .iter()
            .any(|t| t.id == "trajectory_a_dissipation_free"));
        assert!(lag
            .trajectories
            .iter()
            .any(|t| t.id == "trajectory_b_forced_dissipative"));
    }

    #[test]
    fn error_accumulators_propagate_non_finite_values_to_hard_fail() {
        assert_eq!(max_err(0.0, f64::NAN), f64::INFINITY);
        assert_eq!(max_err(f64::NAN, 0.0), f64::INFINITY);
        assert_eq!(max_err(0.25, f64::INFINITY), f64::INFINITY);
        assert_eq!(max_err(0.25, f64::NEG_INFINITY), f64::INFINITY);
        assert_eq!(max_err(0.25, 0.75), 0.75);

        assert_eq!(min_order(1.0, f64::NAN), f64::NEG_INFINITY);
        assert_eq!(min_order(f64::NAN, 1.0), f64::NEG_INFINITY);
        assert_eq!(min_order(1.0, f64::INFINITY), f64::NEG_INFINITY);
        assert_eq!(min_order(1.2, 0.95), 0.95);

        assert_eq!(convergence_order(1.0, f64::NAN), f64::NEG_INFINITY);
        assert_eq!(convergence_order(f64::INFINITY, 1.0), f64::NEG_INFINITY);
        assert!((convergence_order(2.0, 1.0) - 1.0).abs() < 1e-12);

        let q_nan = Quat::new(f64::NAN, 0.0, 0.0, 0.0);
        assert_eq!(quat_angle_err(q_nan, Quat::identity()), f64::INFINITY);
        assert_eq!(
            vec3_err(Vec3::new(f64::NAN, 0.0, 0.0), [0.0, 0.0, 0.0]),
            f64::INFINITY
        );
    }
}
